/**
 * Passkey unlock (docs/design/e2ee.md §6.1.1): a vault slot whose wrapping key comes from the WebAuthn PRF extension
 * of a passkey, so a biometric or device PIN unlocks the Master Key with nothing typed.
 *
 * Integration with `@freecorps/ember-auth`'s `passkey` plugin (`@better-auth/passkey`): the user registers passkeys
 * through Better Auth as usual (same `rpID`); this module runs its OWN `navigator.credentials.get()` over those
 * credentials (`betterAuthPasskeyIds(await authClient.passkey.listUserPasskeys())`) to evaluate PRF, because Better
 * Auth's sign-in ceremony does not hand back extension results. The assertion is never sent anywhere: only the PRF
 * output is used, locally, and the challenge is random.
 *
 * Per slot: a random 32-byte salt (in the slot's params, bound in its AAD); the PRF is evaluated on
 * `SHA-256(encode("ember-e2ee:v1:vault:prf-input", userId, slot, salt))` (the browser hashes it once more with its
 * "WebAuthn PRF" label), and `HKDF(prfOutput, salt, "ember-e2ee:v1:vault:passkey-prf-kek")` is the KEK of the same
 * key-committing slot wrap as every other slot (`vault.ts`). A PRF output is high entropy, so no scrypt.
 *
 * An authenticator without PRF (or a browser that does not forward it) is `E2eeUnsupported { what: "prf" }`; a
 * ceremony the user cancelled, or one that failed, is `E2eeCryptoFailed { stage: "webauthn" }` (the platform's error
 * is never surfaced).
 */
import { base64ToBytes } from "@freecorps/ember-values";
import { zeroize, type Bytes } from "../crypto/bytes.ts";
import { randomBytes, type CryptoProvider } from "../crypto/provider.ts";
import { cryptoFailed, fail, guardRead, invalidInput, unsupported } from "../errors.ts";
import { base64url } from "../grants.ts";
import type { UserChainState } from "../sigchain.ts";
import { decodePrfParams, newPrfSalt, newSlotId, openVaultSlot, parseVaultSlot, prfInput, sealPrfSlot, type VaultSlotRow } from "./vault.ts";

/** The part of `navigator.credentials` this needs (a mock in tests). */
export interface WebAuthnCredentials {
  get(options: { publicKey: PrfRequestOptions; signal?: AbortSignal }): Promise<unknown>;
}

/** `PublicKeyCredentialRequestOptions` with the PRF extension, as this module builds it. */
export type PrfRequestOptions = {
  challenge: Uint8Array;
  rpId?: string;
  timeout?: number;
  userVerification: "required";
  allowCredentials: { type: "public-key"; id: Uint8Array }[];
  extensions: { prf: { evalByCredential: Record<string, { first: Uint8Array }> } };
};

export type PasskeyOptions = {
  credentials: WebAuthnCredentials;
  /** The relying party id (Better Auth's `rpID`; default: the browser's, the page's domain). */
  rpId?: string;
  timeout?: number;
  signal?: AbortSignal;
};

/** The credential ids of Better Auth's passkeys (`passkey.listUserPasskeys()`: `credentialID` is base64url). */
export function betterAuthPasskeyIds(passkeys: readonly { credentialID: string }[]): Bytes[] {
  if (!Array.isArray(passkeys)) throw invalidInput("passkey", "type");
  return passkeys.map((p) => {
    const id = guardRead(() => p.credentialID, () => invalidInput("passkey", "format"));
    if (typeof id !== "string" || id.length === 0) throw invalidInput("passkey", "format");
    return guardRead(() => base64ToBytes(id) as Bytes, () => invalidInput("passkey", "format"));
  });
}

/** A copy of an `ArrayBuffer` / view the platform returned (never kept by reference). */
const toBytes = (x: unknown): Bytes | null => (x instanceof ArrayBuffer ? new Uint8Array(x.slice(0)) : ArrayBuffer.isView(x) ? new Uint8Array(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)) : null);

/** Runs one ceremony evaluating, for each allowed credential, its own PRF input. Returns which one answered and its output. */
async function evaluate(o: PasskeyOptions, entries: readonly { credentialId: Uint8Array; input: Uint8Array }[]): Promise<{ credentialId: Bytes; output: Bytes }> {
  if (typeof o.credentials?.get !== "function") throw invalidInput("passkey", "type");
  if (entries.length === 0) throw invalidInput("passkey", "mismatch");
  const evalByCredential: Record<string, { first: Uint8Array }> = {};
  for (const e of entries) evalByCredential[base64url(e.credentialId)] = { first: new Uint8Array(e.input) };
  const publicKey: PrfRequestOptions = {
    challenge: randomBytes(32),
    ...(o.rpId !== undefined ? { rpId: o.rpId } : {}),
    ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
    userVerification: "required",
    allowCredentials: entries.map((e) => ({ type: "public-key", id: new Uint8Array(e.credentialId) })),
    extensions: { prf: { evalByCredential } },
  };
  let cred: unknown;
  try {
    cred = await o.credentials.get({ publicKey, ...(o.signal ? { signal: o.signal } : {}) });
  } catch {
    throw cryptoFailed("webauthn");
  }
  if (typeof cred !== "object" || cred === null) throw cryptoFailed("webauthn");
  const read = guardRead(
    () => {
      const c = cred as { rawId?: unknown; getClientExtensionResults?: () => unknown };
      const ext = typeof c.getClientExtensionResults === "function" ? (c.getClientExtensionResults() as { prf?: { results?: { first?: unknown } } }) : undefined;
      return { rawId: toBytes(c.rawId), first: toBytes(ext?.prf?.results?.first) };
    },
    () => cryptoFailed("webauthn"),
  );
  if (!read.rawId) throw cryptoFailed("webauthn");
  if (!read.first || read.first.length < 32) throw unsupported("prf");
  const known = entries.some((e) => e.credentialId.length === read.rawId!.length && base64url(e.credentialId) === base64url(read.rawId!));
  if (!known) throw cryptoFailed("webauthn");
  return { credentialId: read.rawId, output: read.first };
}

/**
 * Adds a passkey slot: one ceremony over `credentialIds` (the user's Better Auth passkeys), evaluating the PRF with a
 * fresh salt, then the Master Key sealed under it. Store the row with `vault.put`.
 */
export async function sealPasskeySlot(o: PasskeyOptions & { userId: string; umk: Uint8Array; credentialIds: readonly Uint8Array[]; now: number; slot?: string; provider?: CryptoProvider }): Promise<VaultSlotRow> {
  const slot = o.slot ?? newSlotId();
  const salt = newPrfSalt();
  const input = prfInput(o.userId, slot, salt);
  const { credentialId, output } = await evaluate(o, o.credentialIds.map((credentialId) => ({ credentialId, input })));
  try {
    return await sealPrfSlot({ userId: o.userId, umk: o.umk, slot, credentialId, salt, prfOutput: output, now: o.now, ...(o.provider ? { provider: o.provider } : {}) });
  } finally {
    zeroize(output);
  }
}

/**
 * Unlocks with a passkey: one ceremony over every passkey slot of `rows` (each credential with its own slot's PRF
 * input), then the slot of the credential that answered is opened and checked against the verified chain. A slot the
 * server tampered with, moved or that names another Master Key is `E2eeDecryptFailed { stage: "vault" }`.
 */
export async function unlockWithPasskey(o: PasskeyOptions & { userId: string; rows: readonly VaultSlotRow[]; expect: UserChainState; provider?: CryptoProvider }): Promise<{ umk: Bytes; slot: string }> {
  const slots: { row: VaultSlotRow; credentialId: Bytes; input: Bytes }[] = [];
  for (const row of Array.isArray(o.rows) ? o.rows : []) {
    if (row?.kind !== "passkey-prf") continue;
    try {
      const p = parseVaultSlot(row.data);
      const prf = decodePrfParams(p.params);
      if (prf && p.slot === row.slot) slots.push({ row, credentialId: prf.credentialId, input: prfInput(o.userId, row.slot, prf.salt) });
    } catch {
      // A malformed row is skipped: it could not open anyway.
    }
  }
  if (slots.length === 0) throw fail("E2eeDecryptFailed", { stage: "vault" });
  const { credentialId, output } = await evaluate(o, slots);
  try {
    const id = base64url(credentialId);
    const hit = slots.find((s) => base64url(s.credentialId) === id)!;
    const umk = await openVaultSlot({ userId: o.userId, row: hit.row, unlock: { prfOutput: output }, expect: o.expect, ...(o.provider ? { provider: o.provider } : {}) });
    return { umk, slot: hit.row.slot };
  } finally {
    zeroize(output);
  }
}
