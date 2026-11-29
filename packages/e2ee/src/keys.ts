/**
 * The key tree below the sigchains (docs/design/e2ee.md §5.1): Org Keys and Scope Keys per epoch, keyboxes that
 * carry them to members, Org Admin Recovery, and the client's in-memory keyring (zeroized on sign-out). Client-side.
 *
 * ## Scope secrets
 * Every `(scope, epoch)` key, the org's own (`org:<orgId>`, epochs by `rotate_org_epoch`) included, is ONE 32-byte
 * secret from which HKDF-SHA256 derives, under distinct labels:
 * - the symmetric Scope Key (`"ember-e2ee:v1:scope:sym"`): what `scope-aes-gcm` envelopes and symmetric keyboxes /
 *   grants are wrapped under;
 * - the HPKE key pair (`"ember-e2ee:v1:scope:hpke:<kem>"`, RFC 9180 DeriveKeyPair, X25519 or X-Wing by the org's
 *   suite): its public key is what `create_scope` / `rotate_*_epoch` publish, signed, in the org chain (zero-access
 *   sealing, §9.1).
 *
 * ## Keyboxes
 * A keybox is the scope secret wrapped for one recipient: a member's User Key or the Org Recovery Key (HPKE, info
 * `"ember-e2ee:v1:keybox"`, `wrapped = enc ‖ ct`), or another scope's key (`org`, `scope`: AES-256-GCM under
 * `HKDF(scopeKey, salt, "ember-e2ee:v1:keybox:sym") → key ‖ iv`, `wrapped = salt(32) ‖ ct`). The AAD is the canonical
 * encoding of `(orgId, scope, epoch, kem, recipient)`, so a keybox cannot be moved to another scope, epoch or
 * recipient. HPKE base mode does not authenticate the sender, so anyone (the server too) can seal a keybox: opening
 * one therefore re-derives the public key from the secret and compares it, in constant time, with the public key the
 * org chain SIGNED for that `(scope, epoch)`. A forged keybox (a secret the server chose) fails there, before the
 * secret is used for anything.
 */
import { codecGuard, encodeLabeled, KEM_NAMES, type KemKey, type KemName, type Kind } from "./codec.ts";
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, copy, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf } from "./crypto/hkdf.ts";
import { HPKE_CLASSIC, HPKE_PQ_HYBRID, hpkeOpen, hpkeSeal, type HpkeSuite } from "./crypto/hpke.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import type { SignatureSuite } from "./crypto/ed25519.ts";
import type { E2eeKeyResolver, E2eeOpenKey, E2eeSealKey } from "./envelope-crypto.ts";
import { assertBytes, decryptFailed, guardAsync, invalidInput } from "./errors.ts";
import type { OrgChainState, VerifiedOrgChain } from "./sigchain.ts";

export type { KemKey, KemName };

export const SCOPE_SECRET_LENGTH = 32;
const SYM_INFO = utf8("ember-e2ee:v1:scope:sym");
const HPKE_INFO_PREFIX = "ember-e2ee:v1:scope:hpke:";
const KEYBOX_INFO = utf8("ember-e2ee:v1:keybox");
const KEYBOX_SYM_INFO = utf8("ember-e2ee:v1:keybox:sym");
const KEYBOX_AAD_LABEL = "ember-e2ee:v1:keybox";
const SALT_LENGTH = 32;

/** The HPKE suite of a KEM. */
export const hpkeSuiteOf = (kem: KemName): HpkeSuite => (kem === "x-wing" ? HPKE_PQ_HYBRID : HPKE_CLASSIC);
/** The KEM an org's suite uses for its keys, keyboxes and grants: X-Wing for `pq-hybrid`. */
export const kemForSuite = (suite: SignatureSuite): KemName => (suite === "pq-hybrid" ? "x-wing" : "x25519");

/** A fresh scope secret (one per `(scope, epoch)`). */
export const newScopeSecret = (): Bytes => randomBytes(SCOPE_SECRET_LENGTH);

/** What a scope secret yields. Zeroize with `zeroizeScopeKeys` when done. */
export type ScopeKeys = { kem: KemName; scopeKey: Bytes; publicKey: Bytes; secretKey: Bytes };

/** Derives the Scope Key and the HPKE key pair of a scope secret (see the module comment). */
export function deriveScopeKeys(secret: Uint8Array, kem: KemName): ScopeKeys {
  assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
  if (!(KEM_NAMES as readonly string[]).includes(kem)) throw invalidInput("keybox", "format");
  const scopeKey = hkdf(secret, undefined, SYM_INFO, 32);
  const seed = hkdf(secret, undefined, utf8(HPKE_INFO_PREFIX + kem), 32);
  try {
    const kp = hpkeSuiteOf(kem).kem.deriveKeyPair(seed);
    return { kem, scopeKey, publicKey: kp.publicKey, secretKey: kp.secretKey };
  } finally {
    zeroize(seed);
  }
}

export const zeroizeScopeKeys = (k: ScopeKeys | undefined): void => {
  if (k) zeroize(k.scopeKey, k.secretKey);
};

/** The public key a scope secret publishes (what `create_scope` / `rotate_*_epoch` sign). */
export function scopePublicKey(secret: Uint8Array, kem: KemName): KemKey {
  const k = deriveScopeKeys(secret, kem);
  try {
    return { kem, publicKey: new Uint8Array(k.publicKey) };
  } finally {
    zeroizeScopeKeys(k);
  }
}

// ---------------------------------------------------------------------------------------------- keyboxes

/** Who a keybox is for. `org` / `scope`: wrapped under that key's Scope Key; `user` / `recovery`: HPKE. */
export type KeyboxRecipient =
  | { kind: "user"; userId: string; keyVersion: number }
  | { kind: "org"; epoch: number }
  | { kind: "scope"; scope: string; epoch: number }
  | { kind: "recovery" };

const RECIPIENT: Kind = { struct: [["kind", { enum: ["user", "org", "scope", "recovery"] }], ["id", "str"], ["n", "u64"]] };
const KEYBOX_AAD: Kind = { struct: [["orgId", "str"], ["scope", "str"], ["epoch", "u64"], ["kem", { enum: KEM_NAMES }], ["recipient", RECIPIENT]] };

const recipientFields = (r: KeyboxRecipient): { kind: string; id: string; n: number } =>
  r.kind === "user" ? { kind: "user", id: r.userId, n: r.keyVersion } : r.kind === "org" ? { kind: "org", id: "", n: r.epoch } : r.kind === "scope" ? { kind: "scope", id: r.scope, n: r.epoch } : { kind: "recovery", id: "", n: 0 };

/** The string the server indexes a keybox's recipient by (`user:<id>`, `org:<epoch>`, `scope:<scope>:<epoch>`, `recovery`). */
export function recipientKey(r: KeyboxRecipient): string {
  switch (r.kind) {
    case "user":
      return `user:${r.userId}`;
    case "org":
      return `org:${r.epoch}`;
    case "scope":
      return `scope:${r.scope}:${r.epoch}`;
    case "recovery":
      return "recovery";
  }
}

export type KeyboxContext = { orgId: string; scope: string; epoch: number; kem: KemName; recipient: KeyboxRecipient };

function keyboxAad(c: KeyboxContext): Bytes {
  return codecGuard(
    () => encodeLabeled(KEYBOX_AAD_LABEL, KEYBOX_AAD, { orgId: c.orgId, scope: c.scope, epoch: c.epoch, kem: c.kem, recipient: recipientFields(c.recipient) }),
    () => invalidInput("keybox", "format"),
  );
}

/** What wraps a keybox: the recipient's HPKE public key, or (org / scope recipients) its Scope Key. */
export type KeyboxWrapKey = { publicKey: KemKey } | { scopeKey: Uint8Array };
export type KeyboxUnwrapKey = { kem: KemName; secretKey: Uint8Array } | { scopeKey: Uint8Array };

const isHpkeRecipient = (r: KeyboxRecipient) => r.kind === "user" || r.kind === "recovery";

/** Wraps the scope secret of `(scope, epoch)` for `recipient`. */
export async function sealKeybox(c: KeyboxContext, secret: Uint8Array, key: KeyboxWrapKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
  const aad = keyboxAad(c);
  if (isHpkeRecipient(c.recipient)) {
    if (!("publicKey" in key)) throw invalidInput("key", "mismatch");
    const { enc, ct } = await hpkeSeal(hpkeSuiteOf(key.publicKey.kem), key.publicKey.publicKey, secret, { info: KEYBOX_INFO, aad, ...(options.provider ? { provider: options.provider } : {}) });
    return concat(enc, ct);
  }
  if (!("scopeKey" in key)) throw invalidInput("key", "mismatch");
  return symWrap(key.scopeKey, KEYBOX_SYM_INFO, secret, aad, options.provider);
}

/**
 * Opens a keybox and checks the secret against the public key the verified org chain signed for `(scope, epoch)`
 * (`expect`): a keybox the server forged fails here (`E2eeDecryptFailed`, stage `keybox`). Returns the secret.
 */
export async function openKeybox(c: KeyboxContext, wrapped: Uint8Array, key: KeyboxUnwrapKey, expect: KemKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  const aad = keyboxAad(c);
  const failed = () => decryptFailed({ stage: "keybox", scope: c.scope, epoch: c.epoch });
  if (!(wrapped instanceof Uint8Array)) throw invalidInput("keybox", "type");
  if (expect.kem !== c.kem) throw failed();
  let secret: Bytes | undefined;
  try {
    if (isHpkeRecipient(c.recipient)) {
      if (!("secretKey" in key)) throw invalidInput("key", "mismatch");
      const suite = hpkeSuiteOf(key.kem);
      const nEnc = suite.kem.nEnc;
      if (wrapped.length !== nEnc + SCOPE_SECRET_LENGTH + 16) throw failed();
      secret = await guardAsync(() => hpkeOpen(suite, key.secretKey, wrapped.subarray(0, nEnc), wrapped.subarray(nEnc), { info: KEYBOX_INFO, aad, ...(options.provider ? { provider: options.provider } : {}) }), failed);
    } else {
      if (!("scopeKey" in key)) throw invalidInput("key", "mismatch");
      secret = await symUnwrap(key.scopeKey, KEYBOX_SYM_INFO, wrapped, aad, SCOPE_SECRET_LENGTH, failed, options.provider);
    }
    if (secret.length !== SCOPE_SECRET_LENGTH) throw failed();
    const derived = scopePublicKey(secret, c.kem);
    if (derived.publicKey.length !== expect.publicKey.length || !constantTimeEqual(derived.publicKey, expect.publicKey)) throw failed();
    return copy(secret);
  } finally {
    zeroize(secret);
  }
}

/** `salt(32) ‖ AES-256-GCM(HKDF(key, salt, info) → key ‖ iv, plaintext, aad)`: a fresh key and IV per wrap. */
export async function symWrap(wrappingKey: Uint8Array, info: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, provider?: CryptoProvider): Promise<Bytes> {
  assertBytes(wrappingKey, 32, "scopeKey");
  const salt = randomBytes(SALT_LENGTH);
  const okm = hkdf(wrappingKey, salt, info, 32 + GCM_IV_LENGTH);
  try {
    const ct = await aesGcmEncrypt(okm.subarray(0, 32), okm.subarray(32), plaintext, aad, provider ? { provider } : {});
    return concat(salt, ct);
  } finally {
    zeroize(okm);
  }
}

export async function symUnwrap(wrappingKey: Uint8Array, info: Uint8Array, wrapped: Uint8Array, aad: Uint8Array, length: number, failed: () => Error, provider?: CryptoProvider): Promise<Bytes> {
  assertBytes(wrappingKey, 32, "scopeKey");
  if (wrapped.length !== SALT_LENGTH + length + 16) throw failed();
  const okm = hkdf(wrappingKey, wrapped.subarray(0, SALT_LENGTH), info, 32 + GCM_IV_LENGTH);
  try {
    return await guardAsync(() => aesGcmDecrypt(okm.subarray(0, 32), okm.subarray(32), wrapped.subarray(SALT_LENGTH), aad, provider ? { provider } : {}), failed);
  } finally {
    zeroize(okm);
  }
}

// ------------------------------------------------------------------------------------------ distribution

/** A keybox ready to publish (`e2eeComponent` `keyboxes.publish`). */
export type KeyboxRow = { scope: string; epoch: number; recipient: KeyboxRecipient; recipientKey: string; wrapped: Bytes };

/**
 * Seals `(scope, epoch)`'s secret for every ACTIVE member of the verified org (forward revocation: after a
 * `remove_member` and `rotate_*_epoch`, the new epoch reaches only who is still in), or only for `userIds` (a team
 * scope; each must be an active member). With admin recovery on in the policy the client enforces and a corporate
 * scope, the Org Recovery Key gets a keybox too. The secret must derive the public key the chain signed.
 */
export async function sealForMembers(
  verified: Pick<VerifiedOrgChain, "state" | "effectivePolicy">,
  o: { scope: string; epoch: number; secret: Uint8Array; userIds?: readonly string[]; provider?: CryptoProvider },
): Promise<KeyboxRow[]> {
  const s = verified.state;
  const sc = s.scopes.get(o.scope);
  const expect = sc?.epochs.get(o.epoch);
  if (!sc || !expect) throw invalidInput("keybox", "mismatch");
  const pub = scopePublicKey(o.secret, expect.kem);
  if (!constantTimeEqual(pub.publicKey, expect.publicKey)) throw invalidInput("keybox", "mismatch");
  const ids = o.userIds ?? [...s.members.keys()];
  const out: KeyboxRow[] = [];
  for (const userId of ids) {
    const m = s.members.get(userId);
    if (!m || s.removed.has(userId)) throw invalidInput("keybox", "mismatch");
    const recipient: KeyboxRecipient = { kind: "user", userId, keyVersion: m.keyVersion };
    const wrapped = await sealKeybox({ orgId: s.orgId, scope: o.scope, epoch: o.epoch, kem: expect.kem, recipient }, o.secret, { publicKey: m.userKey }, o);
    out.push({ scope: o.scope, epoch: o.epoch, recipient, recipientKey: recipientKey(recipient), wrapped });
  }
  const p = verified.effectivePolicy;
  if (p.adminRecovery && p.recoveryKey && sc.corporate) out.push(await sealRecoveryKeybox(verified, { scope: o.scope, epoch: o.epoch, secret: o.secret, ...(o.provider ? { provider: o.provider } : {}) }));
  return out;
}

/**
 * Org Admin Recovery (docs/design/e2ee.md §6.1.5, opt-in): the extra keybox of a corporate scope for the Org
 * Recovery Key. Refused unless the policy the client enforces has `adminRecovery: true` with a recovery key and the
 * scope is corporate.
 */
export async function sealRecoveryKeybox(
  verified: Pick<VerifiedOrgChain, "state" | "effectivePolicy">,
  o: { scope: string; epoch: number; secret: Uint8Array; provider?: CryptoProvider },
): Promise<KeyboxRow> {
  const s = verified.state;
  const p = verified.effectivePolicy;
  const sc = s.scopes.get(o.scope);
  const expect = sc?.epochs.get(o.epoch);
  if (!p.adminRecovery || !p.recoveryKey || !sc || !sc.corporate || !expect) throw invalidInput("keybox", "mismatch");
  const recipient: KeyboxRecipient = { kind: "recovery" };
  const wrapped = await sealKeybox({ orgId: s.orgId, scope: o.scope, epoch: o.epoch, kem: expect.kem, recipient }, o.secret, { publicKey: p.recoveryKey }, o);
  return { scope: o.scope, epoch: o.epoch, recipient, recipientKey: recipientKey(recipient), wrapped };
}

/**
 * The admin side of Org Admin Recovery: with the Org Recovery Key's secret, opens the recovery keyboxes of the
 * corporate scopes (each checked against the signed public key) and seals them again for `userId`'s CURRENT User Key
 * (an employee who lost every device and their Recovery Key re-joins with a new User Key, `add_member_key` with a
 * new `keyVersion`). Refused unless admin recovery is on in the enforced policy and `recoverySecretKey` is the
 * signed recovery key.
 */
export async function reissueAccess(
  verified: Pick<VerifiedOrgChain, "state" | "effectivePolicy">,
  o: { userId: string; recovery: { kem: KemName; secretKey: Uint8Array }; boxes: readonly { scope: string; epoch: number; wrapped: Uint8Array }[]; provider?: CryptoProvider },
): Promise<KeyboxRow[]> {
  const s: OrgChainState = verified.state;
  const p = verified.effectivePolicy;
  if (!p.adminRecovery || !p.recoveryKey || p.recoveryKey.kem !== o.recovery.kem) throw invalidInput("keybox", "mismatch");
  const own = hpkeSuiteOf(o.recovery.kem).kem.publicKeyOf(o.recovery.secretKey);
  if (!constantTimeEqual(own, p.recoveryKey.publicKey)) throw invalidInput("key", "mismatch");
  const m = s.members.get(o.userId);
  if (!m || s.removed.has(o.userId)) throw invalidInput("keybox", "mismatch");
  const out: KeyboxRow[] = [];
  for (const b of o.boxes) {
    const sc = s.scopes.get(b.scope);
    const expect = sc?.epochs.get(b.epoch);
    if (!sc || !sc.corporate || !expect) throw invalidInput("keybox", "mismatch");
    const secret = await openKeybox({ orgId: s.orgId, scope: b.scope, epoch: b.epoch, kem: expect.kem, recipient: { kind: "recovery" } }, b.wrapped, o.recovery, expect, o);
    try {
      const recipient: KeyboxRecipient = { kind: "user", userId: o.userId, keyVersion: m.keyVersion };
      const wrapped = await sealKeybox({ orgId: s.orgId, scope: b.scope, epoch: b.epoch, kem: expect.kem, recipient }, secret, { publicKey: m.userKey }, o);
      out.push({ scope: b.scope, epoch: b.epoch, recipient, recipientKey: recipientKey(recipient), wrapped });
    } finally {
      zeroize(secret);
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------- keyring

type ScopeEntry = ScopeKeys & { secret: Bytes };

/**
 * The client's keys in memory: scope secrets per `(scope, epoch)` (with their derived keys), User Keys per version
 * and signing keys. Bytes are copied in and zeroized by `clear()` (docs/design/e2ee.md §5.3: on `signOut` /
 * `authExpired` every key goes; `clearKeysOnIdentityChange` wires that to an `EmberClient`). After `clear()` the
 * keyring is empty and usable again (a new sign-in fills it).
 */
export class E2eeKeyring {
  private readonly scopes = new Map<string, Map<number, ScopeEntry>>();
  private readonly userKeys = new Map<number, { kem: KemName; secretKey: Bytes }>();
  private readonly signers = new Map<string, { suite: SignatureSuite; secretKey: Bytes }>();
  private readonly listeners = new Set<() => void>();

  /** Adds `(scope, epoch)`'s secret (copied). */
  addScope(scope: string, epoch: number, secret: Uint8Array, kem: KemName): void {
    const k = deriveScopeKeys(secret, kem);
    let m = this.scopes.get(scope);
    if (!m) this.scopes.set(scope, (m = new Map()));
    const prev = m.get(epoch);
    if (prev) zeroize(prev.secret, prev.scopeKey, prev.secretKey);
    m.set(epoch, { ...k, secret: copy(secret) });
  }

  hasScope(scope: string, epoch: number): boolean {
    return this.scopes.get(scope)?.has(epoch) ?? false;
  }

  /** The latest epoch held for `scope`. */
  latestEpoch(scope: string): number | undefined {
    const m = this.scopes.get(scope);
    return m && m.size ? Math.max(...m.keys()) : undefined;
  }

  /** A copy of `(scope, epoch)`'s secret (zeroize it when done), e.g. to seal keyboxes for a new member. */
  scopeSecret(scope: string, epoch: number): Bytes | undefined {
    const e = this.scopes.get(scope)?.get(epoch);
    return e ? copy(e.secret) : undefined;
  }

  /** A copy of the symmetric Scope Key of `(scope, epoch)`. */
  scopeKey(scope: string, epoch: number): Bytes | undefined {
    const e = this.scopes.get(scope)?.get(epoch);
    return e ? copy(e.scopeKey) : undefined;
  }

  /** The key `sealEnvelope` takes for the latest (or the given) epoch of `scope`. */
  sealKey(scope: string, epoch = this.latestEpoch(scope)): { epoch: number; key: E2eeSealKey } | undefined {
    const e = epoch === undefined ? undefined : this.scopes.get(scope)?.get(epoch);
    return e && epoch !== undefined ? { epoch, key: { wkm: "scope-aes-gcm", scopeKey: copy(e.scopeKey) } } : undefined;
  }

  /** A resolver for `openEnvelope`: the Scope Key, or (zero-access envelopes) the scope's HPKE secret key. */
  resolver(): E2eeKeyResolver {
    return ({ scope, epoch, wkm }): E2eeOpenKey | undefined => {
      const e = this.scopes.get(scope)?.get(epoch);
      if (!e) return undefined;
      if (wkm === "scope-aes-gcm") return { wkm, scopeKey: copy(e.scopeKey) };
      if (wkm === "hpke-x25519" && e.kem === "x25519") return { wkm, secretKey: copy(e.secretKey) };
      if (wkm === "hpke-x25519-mlkem768" && e.kem === "x-wing") return { wkm, secretKey: copy(e.secretKey) };
      return undefined;
    };
  }

  addUserKey(keyVersion: number, kem: KemName, secretKey: Uint8Array): void {
    const prev = this.userKeys.get(keyVersion);
    if (prev) zeroize(prev.secretKey);
    this.userKeys.set(keyVersion, { kem, secretKey: copy(secretKey) });
  }

  /** A copy of the User Key of `keyVersion` (zeroize it when done). */
  userKey(keyVersion: number): { kem: KemName; secretKey: Bytes } | undefined {
    const k = this.userKeys.get(keyVersion);
    return k ? { kem: k.kem, secretKey: copy(k.secretKey) } : undefined;
  }

  addSigner(name: string, suite: SignatureSuite, secretKey: Uint8Array): void {
    const prev = this.signers.get(name);
    if (prev) zeroize(prev.secretKey);
    this.signers.set(name, { suite, secretKey: copy(secretKey) });
  }

  signer(name: string): { suite: SignatureSuite; secretKey: Bytes } | undefined {
    const s = this.signers.get(name);
    return s ? { suite: s.suite, secretKey: copy(s.secretKey) } : undefined;
  }

  /** How many keys are held (all kinds). */
  get size(): number {
    let n = this.userKeys.size + this.signers.size;
    for (const m of this.scopes.values()) n += m.size;
    return n;
  }

  /** Zeroizes every key held (`Uint8Array.fill(0)`) and forgets them; then tells `onClear` listeners. */
  clear(): void {
    for (const m of this.scopes.values()) for (const e of m.values()) zeroize(e.secret, e.scopeKey, e.secretKey);
    for (const k of this.userKeys.values()) zeroize(k.secretKey);
    for (const s of this.signers.values()) zeroize(s.secretKey);
    this.scopes.clear();
    this.userKeys.clear();
    this.signers.clear();
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch {
        // A listener's error never stops the zeroization (nor leaks through it).
      }
    }
  }

  /** Called after every `clear()` (PR 5's `multiTab` tells the other tabs from here). */
  onClear(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

/**
 * Zeroizes `keyring` whenever the client's identity changes: `signOut`, an account switch, or an `authExpired` whose
 * refresh came back for nobody (`EmberClient.onIdentityChange`). Returns the unsubscribe function.
 */
export function clearKeysOnIdentityChange(client: { onIdentityChange(cb: () => void): () => void }, keyring: E2eeKeyring): () => void {
  return client.onIdentityChange(() => keyring.clear());
}
