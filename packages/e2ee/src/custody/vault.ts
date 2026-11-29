/**
 * The user vault (docs/design/e2ee.md §6.1): rows of `user_vaults` on the server, one per SLOT, each slot the User
 * Master Key wrapped under a key the user can produce again: a passphrase (scrypt), the Recovery Key, a passkey's PRF.
 * The server stores slots and checks their format; it never sees a key in clear and cannot open one.
 *
 * ## Slot format (v1)
 * `data` = canonical encoding (`codec.ts`, label `"ember-e2ee:v1:vault-slot"`) of `(userId, slot, kind, params, wrap,
 * createdAt)`:
 * - `params` names how the wrapping key is made, canonically: `scrypt$1$N=…,r=…,p=…,l=…$<salt>` (passphrase),
 *   `hkdf$1$<salt>` (Recovery Key: `HKDF(recoveryKey, salt, "ember-e2ee:v1:vault:recovery-kek")`),
 *   `prf$1$<credentialId>$<salt>` (passkey: `HKDF(prf output, salt, "ember-e2ee:v1:vault:passkey-prf-kek")`, the PRF
 *   evaluated on `SHA-256(encode("ember-e2ee:v1:vault:prf-input", userId, slot, salt))`);
 * - `wrap` is the shared key-committing construction (`commit.ts`, purpose `"ember-e2ee:v1:vault"`):
 *   `prk = HKDF-Extract(∅, kek)`, `encKey` / `commitKey` under distinct labels, `iv ‖ commit ‖ AES-256-GCM(encKey, iv,
 *   umk, AAD)`, `commit = HMAC(commitKey, "ember-e2ee:v1:vault:commit" ‖ 0x00 ‖ AAD)` checked in constant time first;
 * - `AAD` = canonical `("ember-e2ee:v1:vault", userId, slot, kind, params)`: the purpose, the context ids and the
 *   parameters (with their salt) in their canonical encoding. The userId and slot id in the AAD are the ones the
 *   CALLER expects (the signed-in user, the row it asked for), never the ones inside `data`: a slot moved to another
 *   user or slot id, given another kind, or other parameters (a lower scrypt cost, another salt) fails.
 *
 * ## Opening (no oracle)
 * Wrong passphrase, wrong Recovery Key, a slot the server tampered with, malformed, moved, downgraded (scrypt below
 * the floor, refused before deriving: never derived), or that opens to a Master Key that is not the one the user's
 * verified sigchain names (`expect`): all one `E2eeDecryptFailed { stage: "vault" }`, after the same work (one
 * scrypt at valid parameters for a passphrase: a slot whose parameters are refused still costs a derivation at the
 * defaults). The caller's OWN mistakes (a non-string passphrase, a Recovery Key of the wrong size) are told apart
 * before any of it, as `E2eeInvalidInput`.
 *
 * ## Rotating, removing, rollback
 * Changing a passphrase seals a new slot (same or new slot id) and replaces / removes the old row (`vault.put` with
 * `replace`, `vault.remove`). The server is trusted to really delete: a malicious one can keep an old row, so an old
 * passphrase that LEAKED still opens the Master Key it wrapped. Treat a leaked passphrase as a leaked Master Key: a new
 * generation with a new Master Key (`recovery_reset`) is what revokes it. NOTE: the component refuses a user's
 * `recovery_reset` unless the install sets `allowUserRecoveryReset` (off by default). The safe way to turn it on is
 * Key Transparency (PR 9, contracts.md "E2EE: Key Transparency"): `config.kt.idpKeys`, a witness with the same
 * `idpKeys`, clients verifying with `verifyUserWithKt`, and `recentAuth`; the reset then carries the IdP's assertion.
 * Without KT a leaked passphrase has no in-product remedy, unless the install turns the flag on (with `recentAuth`)
 * knowingly.
 */
import { codecGuard, decodeLabeled, encodeLabeled, type Kind } from "../codec.ts";
import { commitLabels, commitOpen, commitSeal, committingKeys } from "../commit.ts";
import { copy, utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { hkdf, sha256 } from "../crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "../crypto/provider.ts";
import { checkScryptLimits, decodeScryptParams, encodeScryptParams, newScryptParams, SCRYPT_DEFAULTS, SCRYPT_LIMITS, scryptMemory, type ScryptLimitOverrides, type ScryptParams } from "../crypto/scrypt.ts";
import { assertBytes, decryptFailed, invalidInput, isOwnErrorCode } from "../errors.ts";
import { base64url, fromBase64url, newGrantId } from "../grants.ts";
import type { UserChainState } from "../sigchain.ts";
import { umkMatchesChain, USER_MASTER_KEY_LENGTH } from "./identity.ts";
import { derivePassphraseKey, type ScryptRunner } from "./passphrase.ts";
import { RECOVERY_KEY_LENGTH } from "./recovery-key.ts";

export const VAULT_SLOT_KINDS = ["passphrase", "recovery-key", "passkey-prf"] as const;
export type VaultSlotKind = (typeof VAULT_SLOT_KINDS)[number];
/** Bounds the component enforces too: slots per user, bytes of a slot (and `VAULT_SLOT_ID`, a slot id's alphabet). */
export const VAULT_LIMITS = Object.freeze({ slotsPerUser: 16, slotBytes: 4096, minPassphrase: 8 });
/** A slot id: 1 to 64 characters of base64url's alphabet (the client and the component both check it). */
export const VAULT_SLOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SLOT_ID = VAULT_SLOT_ID;

/** A slot as the server stores and serves it (`e2eeComponent` `vault.*`). */
export type VaultSlotRow = { slot: string; kind: VaultSlotKind; data: Uint8Array; updatedAt?: number };

const SLOT: Kind = {
  struct: [
    ["userId", "id"],
    ["slot", "str"],
    ["kind", { enum: VAULT_SLOT_KINDS }],
    ["params", "str"],
    ["wrap", "bytes"],
    ["createdAt", "u64"],
  ],
};
const AAD: Kind = { struct: [["userId", "id"], ["slot", "str"], ["kind", { enum: VAULT_SLOT_KINDS }], ["params", "str"]] };
const SLOT_LABEL = "ember-e2ee:v1:vault-slot";
const AAD_LABEL = "ember-e2ee:v1:vault";
const VAULT_COMMIT = commitLabels("ember-e2ee:v1:vault");
const RECOVERY_KEK_INFO = utf8("ember-e2ee:v1:vault:recovery-kek");
const PRF_KEK_INFO = utf8("ember-e2ee:v1:vault:passkey-prf-kek");
const PRF_INPUT_LABEL = "ember-e2ee:v1:vault:prf-input";
const PRF_INPUT: Kind = { struct: [["userId", "id"], ["slot", "str"], ["salt", "hash"]] };
const SALT_LENGTH = 32;

/** The decoded body of a slot (format only: nothing here is authenticated until it opens). */
export type ParsedVaultSlot = { userId: string; slot: string; kind: VaultSlotKind; params: string; wrap: Bytes; createdAt: number };

/** Decodes a slot's `data` (strict, canonical); `E2eeInvalidInput { what: "slot" }` otherwise. The server's check too. */
export function parseVaultSlot(data: Uint8Array): ParsedVaultSlot {
  if (!(data instanceof Uint8Array) || data.length > VAULT_LIMITS.slotBytes) throw invalidInput("slot", "format");
  const p = codecGuard(
    () => decodeLabeled(SLOT_LABEL, SLOT, data) as ParsedVaultSlot,
    () => invalidInput("slot", "format"),
  );
  if (!SLOT_ID.test(p.slot)) throw invalidInput("slot", "format");
  return p;
}

/** A fresh slot id (22 characters of base64url). */
export const newSlotId = (): string => newGrantId();

const aadOf = (userId: string, slot: string, kind: VaultSlotKind, params: string): Bytes =>
  codecGuard(
    () => encodeLabeled(AAD_LABEL, AAD, { userId, slot, kind, params }),
    () => invalidInput("slot", "format"),
  );

/** Seals `umk` under `kek` into a slot row (internal to custody: the kind-specific sealers below call it). */
export async function sealSlot(o: { userId: string; slot: string; kind: VaultSlotKind; params: string; kek: Uint8Array; umk: Uint8Array; now: number; provider?: CryptoProvider }): Promise<VaultSlotRow> {
  assertBytes(o.umk, USER_MASTER_KEY_LENGTH, "key");
  if (typeof o.slot !== "string" || !SLOT_ID.test(o.slot)) throw invalidInput("slot", "format");
  if (!Number.isSafeInteger(o.now) || o.now < 0) throw invalidInput("slot", "range");
  const aad = aadOf(o.userId, o.slot, o.kind, o.params);
  const keys = committingKeys(o.kek, undefined, VAULT_COMMIT);
  try {
    const wrap = await commitSeal(keys, VAULT_COMMIT, o.umk, aad, o.provider);
    const data = codecGuard(
      () => encodeLabeled(SLOT_LABEL, SLOT, { userId: o.userId, slot: o.slot, kind: o.kind, params: o.params, wrap, createdAt: o.now }),
      () => invalidInput("slot", "format"),
    );
    if (data.length > VAULT_LIMITS.slotBytes) throw invalidInput("slot", "length");
    return { slot: o.slot, kind: o.kind, data };
  } finally {
    zeroize(keys.encKey, keys.commitKey);
  }
}

/**
 * Opens a slot with `kek` against the EXPECTED `(userId, slot)`: the Master Key, or `null` on any failure (never
 * throws for one: callers fold it into their single error after the same work).
 */
export async function openSlot(o: { userId: string; slot: string; parsed: ParsedVaultSlot | null; kek: Uint8Array; provider?: CryptoProvider }): Promise<Bytes | null> {
  const p = o.parsed;
  if (!p) return null;
  let aad: Bytes;
  try {
    aad = aadOf(o.userId, o.slot, p.kind, p.params);
  } catch {
    return null;
  }
  const keys = committingKeys(o.kek, undefined, VAULT_COMMIT);
  try {
    return await commitOpen(keys, VAULT_COMMIT, p.wrap, aad, USER_MASTER_KEY_LENGTH, o.provider);
  } finally {
    zeroize(keys.encKey, keys.commitKey);
  }
}

// ----------------------------------------------------------------------------------------------- params

const recoveryParams = (salt: Uint8Array): string => `hkdf$1$${base64url(salt)}`;
const prfParams = (credentialId: Uint8Array, salt: Uint8Array): string => `prf$1$${base64url(credentialId)}$${base64url(salt)}`;
const B64 = "[A-Za-z0-9_-]";

/** The salt of `hkdf$1$<salt>` (canonical base64url of 32 bytes), or null. */
function decodeRecoveryParams(params: string): Bytes | null {
  const m = new RegExp(`^hkdf\\$1\\$(${B64}{43})$`).exec(params);
  if (!m) return null;
  try {
    const salt = fromBase64url(m[1]!);
    return salt.length === SALT_LENGTH ? salt : null;
  } catch {
    return null;
  }
}

/** `credentialId` and `salt` of `prf$1$<credentialId>$<salt>`, or null. */
export function decodePrfParams(params: string): { credentialId: Bytes; salt: Bytes } | null {
  const m = new RegExp(`^prf\\$1\\$(${B64}{1,1366})\\$(${B64}{43})$`).exec(params);
  if (!m) return null;
  try {
    const credentialId = fromBase64url(m[1]!);
    const salt = fromBase64url(m[2]!);
    return credentialId.length >= 1 && credentialId.length <= 1023 && salt.length === SALT_LENGTH ? { credentialId, salt } : null;
  } catch {
    return null;
  }
}

/** The KEK of a Recovery Key slot. */
const recoveryKek = (recoveryKey: Uint8Array, salt: Uint8Array): Bytes => hkdf(recoveryKey, salt, RECOVERY_KEK_INFO, 32);
/** The KEK of a passkey slot from its PRF output. */
export const prfKek = (prfOutput: Uint8Array, salt: Uint8Array): Bytes => hkdf(prfOutput, salt, PRF_KEK_INFO, 32);
/** What the passkey's PRF is evaluated on for a slot (32 bytes; the browser hashes it again with "WebAuthn PRF"). */
export const prfInput = (userId: string, slot: string, salt: Uint8Array): Bytes =>
  sha256(
    codecGuard(
      () => encodeLabeled(PRF_INPUT_LABEL, PRF_INPUT, { userId, slot, salt }),
      () => invalidInput("slot", "format"),
    ),
  );

// ---------------------------------------------------------------------------------------------- sealing

export type SealPassphraseSlotInput = {
  userId: string;
  umk: Uint8Array;
  passphrase: string;
  now: number;
  /** Default: a new slot id. Pass the old one to rotate in place (`vault.put` with `replace`). */
  slot?: string;
  /** scrypt cost (default `N = 2^17, r = 8, p = 1`); never below the floor. */
  scrypt?: { N?: number; r?: number; p?: number };
  scryptLimits?: ScryptLimitOverrides;
  runner?: ScryptRunner;
  provider?: CryptoProvider;
};

/** A passphrase slot (at least `VAULT_LIMITS.minPassphrase` characters; the error never says how many were given). */
export async function sealPassphraseSlot(o: SealPassphraseSlotInput): Promise<VaultSlotRow> {
  if (typeof o.passphrase !== "string") throw invalidInput("passphrase", "type");
  if ([...o.passphrase.normalize("NFKC")].length < VAULT_LIMITS.minPassphrase) throw invalidInput("passphrase", "length");
  const params = newScryptParams(o.scrypt ?? {}, o.scryptLimits);
  const encoded = encodeScryptParams(params, o.scryptLimits);
  const kek = await derivePassphraseKey(o.passphrase, params, { ...(o.runner ? { runner: o.runner } : {}), ...(o.scryptLimits ? { limits: o.scryptLimits } : {}) });
  try {
    return await sealSlot({ userId: o.userId, slot: o.slot ?? newSlotId(), kind: "passphrase", params: encoded, kek, umk: o.umk, now: o.now, ...(o.provider ? { provider: o.provider } : {}) });
  } finally {
    zeroize(kek);
  }
}

/** A Recovery Key slot (the one every vault starts with). */
export async function sealRecoveryKeySlot(o: { userId: string; umk: Uint8Array; recoveryKey: Uint8Array; now: number; slot?: string; provider?: CryptoProvider }): Promise<VaultSlotRow> {
  assertBytes(o.recoveryKey, RECOVERY_KEY_LENGTH, "recoveryKey");
  const salt = randomBytes(SALT_LENGTH);
  const kek = recoveryKek(o.recoveryKey, salt);
  try {
    return await sealSlot({ userId: o.userId, slot: o.slot ?? newSlotId(), kind: "recovery-key", params: recoveryParams(salt), kek, umk: o.umk, now: o.now, ...(o.provider ? { provider: o.provider } : {}) });
  } finally {
    zeroize(kek);
  }
}

/** A passkey slot from an already evaluated PRF (`passkey-prf.ts` runs the ceremony). Internal to custody. */
export async function sealPrfSlot(o: { userId: string; umk: Uint8Array; slot: string; credentialId: Uint8Array; salt: Uint8Array; prfOutput: Uint8Array; now: number; provider?: CryptoProvider }): Promise<VaultSlotRow> {
  const kek = prfKek(o.prfOutput, o.salt);
  try {
    return await sealSlot({ userId: o.userId, slot: o.slot, kind: "passkey-prf", params: prfParams(o.credentialId, o.salt), kek, umk: o.umk, now: o.now, ...(o.provider ? { provider: o.provider } : {}) });
  } finally {
    zeroize(kek);
  }
}

export const newPrfSalt = (): Bytes => randomBytes(SALT_LENGTH);

// ---------------------------------------------------------------------------------------------- opening

/** What unlocks a slot: the passphrase, the Recovery Key, or a passkey PRF output (`passkey-prf.ts`). */
export type VaultUnlock = { passphrase: string } | { recoveryKey: Uint8Array } | { prfOutput: Uint8Array };

export type OpenVaultSlotInput = {
  /** The signed-in user (the slot must have been sealed for them). */
  userId: string;
  row: VaultSlotRow;
  unlock: VaultUnlock;
  /**
   * The user's VERIFIED sigchain state: the opened Master Key must derive its keys (`umkMatchesChain`). Leave it out
   * only when there is no chain yet to check against (it then trusts the slot alone).
   */
  expect?: UserChainState;
  runner?: ScryptRunner;
  scryptLimits?: ScryptLimitOverrides;
  provider?: CryptoProvider;
};

const vaultFailed = () => decryptFailed({ stage: "vault" });

/**
 * What a refused passphrase slot is derived at instead (so it costs a derivation like any slot): the defaults, or,
 * under a ceiling below their 128 MiB, the largest `N` that fits it (never below the floor, which every ceiling
 * admits). Never throws for a ceiling `checkScryptLimits` accepted.
 */
function standInParams(limits: ScryptLimitOverrides | undefined): ScryptParams {
  const max = limits?.maxMemory ?? SCRYPT_LIMITS.maxMemory;
  let N: number = SCRYPT_DEFAULTS.N;
  while (N > 2 && scryptMemory({ N, r: SCRYPT_DEFAULTS.r }) > max) N /= 2;
  return newScryptParams({ N, r: SCRYPT_DEFAULTS.r, p: SCRYPT_DEFAULTS.p }, limits);
}

/** Opens one slot: the User Master Key (zeroize it when done). See the module comment for what fails, and how. */
export async function openVaultSlot(o: OpenVaultSlotInput): Promise<Bytes> {
  // The caller's own mistakes first (no server data involved).
  const u = o.unlock as Partial<{ passphrase: unknown; recoveryKey: unknown; prfOutput: unknown }>;
  if (typeof o.unlock !== "object" || o.unlock === null) throw invalidInput("vault", "type");
  const mode = "passphrase" in u ? "passphrase" : "recoveryKey" in u ? "recoveryKey" : "prfOutput" in u ? "prfOutput" : null;
  if (mode === null) throw invalidInput("vault", "type");
  if (mode === "passphrase" && typeof u.passphrase !== "string") throw invalidInput("passphrase", "type");
  if (mode === "recoveryKey") assertBytes(u.recoveryKey, RECOVERY_KEY_LENGTH, "recoveryKey");
  if (mode === "prfOutput" && (!(u.prfOutput instanceof Uint8Array) || u.prfOutput.length < 32)) throw invalidInput("passkey", "length");
  if (o.scryptLimits !== undefined) checkScryptLimits(o.scryptLimits);
  const userId = o.userId;
  const slot = o.row?.slot;
  const opts = o.provider ? { provider: o.provider } : {};

  let parsed: ParsedVaultSlot | null = null;
  try {
    parsed = parseVaultSlot(o.row.data);
    // The row's own columns and its body agree, and name what the caller asked for (else: as if tampered).
    if (parsed.slot !== slot || parsed.kind !== o.row.kind || parsed.userId !== userId) parsed = null;
  } catch {
    parsed = null;
  }

  let kek: Bytes | undefined;
  let umk: Bytes | null = null;
  try {
    if (mode === "passphrase") {
      let params = null;
      if (parsed?.kind === "passphrase") {
        try {
          params = decodeScryptParams(parsed.params, o.scryptLimits);
        } catch {
          params = null; // below the floor, above the ceiling, malformed: refused, never derived
        }
      }
      // Always ONE derivation at valid parameters: the real ones, or a stand-in on a fresh salt.
      const derive = params ?? standInParams(o.scryptLimits);
      kek = await derivePassphraseKey(u.passphrase as string, derive, { ...(o.runner ? { runner: o.runner } : {}), ...(o.scryptLimits ? { limits: o.scryptLimits } : {}) });
      if (!params) parsed = null;
    } else if (mode === "recoveryKey") {
      const salt = parsed?.kind === "recovery-key" ? decodeRecoveryParams(parsed.params) : null;
      kek = recoveryKek(u.recoveryKey as Uint8Array, salt ?? new Uint8Array(SALT_LENGTH));
      if (!salt) parsed = null;
    } else {
      const prf = parsed?.kind === "passkey-prf" ? decodePrfParams(parsed.params) : null;
      kek = prfKek(u.prfOutput as Uint8Array, prf?.salt ?? new Uint8Array(SALT_LENGTH));
      if (!prf) parsed = null;
    }
    umk = await openSlot({ userId, slot: typeof slot === "string" ? slot : "", parsed, kek, ...opts });
    // The Master Key must be the one the verified chain names (a stale or foreign slot fails like any other). The
    // check runs whether or not the slot opened (on a random key otherwise): "right passphrase, stale slot" takes as
    // long as "wrong passphrase".
    if (o.expect) {
      const candidate = umk ?? randomBytes(USER_MASTER_KEY_LENGTH);
      const matches = umkMatchesChain(candidate, o.expect);
      if (!umk) zeroize(candidate);
      else if (!matches) {
        zeroize(umk);
        umk = null;
      }
    }
  } catch {
    zeroize(umk ?? undefined);
    throw vaultFailed();
  } finally {
    zeroize(kek);
  }
  if (!umk) throw vaultFailed();
  return umk;
}

/**
 * Unlocks the vault: tries the slots of the kind `unlock` opens (or only `slot`), in the server's order, and returns
 * the first Master Key that opens AND matches the verified chain. One error for every failure (`E2eeDecryptFailed {
 * stage: "vault" }`). Every passphrase slot is tried (each try is a full scrypt, at most `VAULT_LIMITS.slotsPerUser`):
 * pass `slot` to try only one.
 */
export async function unlockVault(o: Omit<OpenVaultSlotInput, "row" | "expect"> & { rows: readonly VaultSlotRow[]; expect: UserChainState; slot?: string }): Promise<{ umk: Bytes; slot: string }> {
  const kind: VaultSlotKind = "passphrase" in o.unlock ? "passphrase" : "recoveryKey" in o.unlock ? "recovery-key" : "passkey-prf";
  const candidates = (Array.isArray(o.rows) ? o.rows : []).filter((r) => (o.slot !== undefined ? r.slot === o.slot : r.kind === kind));
  const tries = candidates.slice(0, VAULT_LIMITS.slotsPerUser);
  // No candidate still does the work of one (a passphrase still costs one derivation).
  const list = tries.length ? tries : [{ slot: o.slot ?? "none", kind, data: new Uint8Array(0) }];
  for (const row of list) {
    // The slot id this key was opened under (the row may change while the crypto runs).
    const slot = row.slot;
    try {
      const umk = await openVaultSlot({ ...o, row: { slot, kind: row.kind, data: row.data }, expect: o.expect });
      return { umk, slot };
    } catch (e) {
      if (isOwnErrorCode(e, "E2eeInvalidInput")) throw e;
    }
  }
  throw vaultFailed();
}

/** Re-seals the Master Key of an open slot under a new passphrase, in place (same slot id: `vault.put` with `replace`). */
export async function changePassphrase(o: Omit<OpenVaultSlotInput, "unlock"> & { expect: UserChainState; old: string; next: string; now: number; scrypt?: { N?: number; r?: number; p?: number } }): Promise<VaultSlotRow> {
  const umk = await openVaultSlot({ ...o, unlock: { passphrase: o.old } });
  try {
    return await sealPassphraseSlot({ userId: o.userId, umk, passphrase: o.next, now: o.now, slot: o.row.slot, ...(o.scrypt ? { scrypt: o.scrypt } : {}), ...(o.scryptLimits ? { scryptLimits: o.scryptLimits } : {}), ...(o.runner ? { runner: o.runner } : {}), ...(o.provider ? { provider: o.provider } : {}) });
  } finally {
    zeroize(umk);
  }
}

/** A copy of a row (bytes copied), e.g. before handing it to code that may mutate it. */
export const copySlotRow = (r: VaultSlotRow): VaultSlotRow => ({ slot: r.slot, kind: r.kind, data: copy(r.data), ...(r.updatedAt !== undefined ? { updatedAt: r.updatedAt } : {}) });
