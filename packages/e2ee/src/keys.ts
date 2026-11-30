/**
 * The key tree below the sigchains (docs/design/e2ee.md §5.1): Org Keys and Scope Keys per epoch, keyboxes that
 * carry them to members, Org Admin Recovery, and the client's in-memory keyring (zeroized on sign-out). Client-side.
 *
 * ## Scope secrets
 * Every `(scope, epoch)` key, the org's own (`org:<orgId>`, epochs by `rotate_org_epoch`) included, is ONE 32-byte
 * secret from which HKDF-SHA256 derives, with an `info` that is the canonical encoding of `(orgId, chainGen, scope,
 * epoch)` under distinct labels (a secret reused for another org, generation of its chain, scope or epoch derives
 * unrelated keys; after an org `recovery_reset`, generation 2's `org:acme` epoch 1 is not generation 1's):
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
 * encoding of `(orgId, chainGen, scope, epoch, kem, recipient)`, so a keybox cannot be moved to another generation,
 * scope, epoch or recipient. Two KEMs are in play and independent: `kem` is the one the chain signed for the epoch's
 * key pair (what the opened secret is checked against), and an HPKE recipient (`user`, `recovery`) names its OWN KEM,
 * the one its key is of and the wrap is opened with (an X-Wing member of a classic org, an X25519 epoch from before an
 * org went `pq-hybrid` sealed to a member's new X-Wing key). HPKE base mode does not authenticate the sender, so anyone (the server too) can seal a keybox: opening
 * one therefore re-derives the public key from the secret and compares it, in constant time, with the public key the
 * org chain SIGNED for that `(scope, epoch)`. A forged keybox (a secret the server chose) fails there, before the
 * secret is used for anything.
 */
import { codecGuard, encodeLabeled, idFits, KEM_NAMES, type KemKey, type KemName, type Kind } from "./codec.ts";
import { concat, constantTimeEqual, copy, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf } from "./crypto/hkdf.ts";
import { HPKE_CLASSIC, HPKE_PQ_HYBRID, hpkeOpen, hpkeSeal, type HpkeSuite } from "./crypto/hpke.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import type { SignatureSuite } from "./crypto/ed25519.ts";
import type { E2eeKeyResolver, E2eeOpenKey, E2eeSealKey } from "./envelope-crypto.ts";
import { GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { assertBytes, authFailureAs, decryptFailed, invalidInput } from "./errors.ts";
import { symUnwrap, symWrap } from "./sym-wrap.ts";
import type { OrgChainState, OrgScope, VerifiedOrgChain } from "./sigchain.ts";

export type { KemKey, KemName };

export const SCOPE_SECRET_LENGTH = 32;
const SYM_INFO_LABEL = "ember-e2ee:v1:scope:sym";
const HPKE_INFO_PREFIX = "ember-e2ee:v1:scope:hpke:";
// `orgId` is an id (at most `MAX_ID_BYTES`, as the org chain names it); `id` and `str` share one wire encoding.
const SCOPE_REF: Kind = { struct: [["orgId", "id"], ["chainGen", "u64"], ["scope", "str"], ["epoch", "u64"]] };
const KEYBOX_INFO = utf8("ember-e2ee:v1:keybox");
const KEYBOX_SYM_INFO = utf8("ember-e2ee:v1:keybox:sym");
const KEYBOX_AAD_LABEL = "ember-e2ee:v1:keybox";

/** The HPKE suite of a KEM. */
export const hpkeSuiteOf = (kem: KemName): HpkeSuite => (kem === "x-wing" ? HPKE_PQ_HYBRID : HPKE_CLASSIC);
/** The KEM an org's suite uses for its keys, keyboxes and grants: X-Wing for `pq-hybrid`. */
export const kemForSuite = (suite: SignatureSuite): KemName => (suite === "pq-hybrid" ? "x-wing" : "x25519");

/** A fresh scope secret (one per `(scope, epoch)`). */
export const newScopeSecret = (): Bytes => randomBytes(SCOPE_SECRET_LENGTH);

/** What a scope secret yields. Zeroize with `zeroizeScopeKeys` when done. */
export type ScopeKeys = { kem: KemName; scopeKey: Bytes; publicKey: Bytes; secretKey: Bytes };

/**
 * Which `(scope, epoch)` of which org, in which generation of its chain (`chainGen`, from the VERIFIED org chain), a
 * secret is for: part of every key derived from it.
 */
export type ScopeRef = { orgId: string; chainGen: number; scope: string; epoch: number };

const scopeInfo = (label: string, ref: ScopeRef): Bytes => {
  if (!Number.isSafeInteger(ref.chainGen) || ref.chainGen < 1) throw invalidInput("keybox", "range");
  return codecGuard(
    () => encodeLabeled(label, SCOPE_REF, { orgId: ref.orgId, chainGen: ref.chainGen, scope: ref.scope, epoch: ref.epoch }),
    () => invalidInput("keybox", "format"),
  );
};

/** Derives the Scope Key and the HPKE key pair of a scope secret for `(orgId, chainGen, scope, epoch)` (see the module comment). */
export function deriveScopeKeys(secret: Uint8Array, kem: KemName, ref: ScopeRef): ScopeKeys {
  assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
  if (!(KEM_NAMES as readonly string[]).includes(kem)) throw invalidInput("keybox", "format");
  const symInfo = scopeInfo(SYM_INFO_LABEL, ref);
  const hpkeInfo = scopeInfo(HPKE_INFO_PREFIX + kem, ref);
  const scopeKey = hkdf(secret, undefined, symInfo, 32);
  const seed = hkdf(secret, undefined, hpkeInfo, 32);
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

/** The public key a scope secret publishes for `(orgId, chainGen, scope, epoch)` (what `create_scope` / `rotate_*_epoch` sign). */
export function scopePublicKey(secret: Uint8Array, kem: KemName, ref: ScopeRef): KemKey {
  const k = deriveScopeKeys(secret, kem, ref);
  try {
    return { kem, publicKey: new Uint8Array(k.publicKey) };
  } finally {
    zeroizeScopeKeys(k);
  }
}

// ---------------------------------------------------------------------------------------------- keyboxes

/**
 * Who a keybox is for. `org` / `scope`: wrapped under that key's Scope Key; `user` / `recovery`: HPKE to a key of
 * `kem` (the recipient's own KEM: the signed User Key's, or the signed Org Recovery Key's).
 */
export type KeyboxRecipient =
  | { kind: "user"; userId: string; keyVersion: number; kem: KemName }
  | { kind: "org"; epoch: number }
  | { kind: "scope"; scope: string; epoch: number }
  | { kind: "recovery"; kem: KemName };

const RECIPIENT: Kind = { struct: [["kind", { enum: ["user", "org", "scope", "recovery"] }], ["id", "str"], ["n", "u64"], ["kem", { opt: { enum: KEM_NAMES } }]] };
const KEYBOX_AAD: Kind = { struct: [["orgId", "id"], ["chainGen", "u64"], ["scope", "str"], ["epoch", "u64"], ["kem", { enum: KEM_NAMES }], ["recipient", RECIPIENT]] };

const recipientFields = (r: KeyboxRecipient): { kind: string; id: string; n: number; kem?: KemName } =>
  r.kind === "user"
    ? { kind: "user", id: r.userId, n: r.keyVersion, kem: r.kem }
    : r.kind === "org"
      ? { kind: "org", id: "", n: r.epoch }
      : r.kind === "scope"
        ? { kind: "scope", id: r.scope, n: r.epoch }
        : { kind: "recovery", id: "", n: 0, kem: r.kem };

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

/**
 * A keybox's context: the `(orgId, chainGen, scope, epoch)` of the secret, `kem` = the KEM the chain SIGNED for that
 * epoch's key pair (not the recipient's: see the module comment), and the recipient.
 */
export type KeyboxContext = { orgId: string; chainGen: number; scope: string; epoch: number; kem: KemName; recipient: KeyboxRecipient };

function keyboxAad(c: KeyboxContext): Bytes {
  if (!Number.isSafeInteger(c.chainGen) || c.chainGen < 1) throw invalidInput("keybox", "range");
  const r = c.recipient;
  if (isHpkeRecipient(r) ? !(KEM_NAMES as readonly unknown[]).includes((r as { kem?: unknown }).kem) : "kem" in r) throw invalidInput("keybox", "format");
  // A user recipient names a user chain: within `MAX_ID_BYTES` like the chain itself.
  if (r.kind === "user" && !idFits(r.userId)) throw invalidInput("id", "length");
  return codecGuard(
    () => encodeLabeled(KEYBOX_AAD_LABEL, KEYBOX_AAD, { orgId: c.orgId, chainGen: c.chainGen, scope: c.scope, epoch: c.epoch, kem: c.kem, recipient: recipientFields(r) }),
    () => invalidInput("keybox", "format"),
  );
}

/** A plain copy of a keybox context (each field read once; the recipient copied by its own fields). */
function snapshotContext(c: KeyboxContext): KeyboxContext {
  if (typeof c !== "object" || c === null || typeof c.recipient !== "object" || c.recipient === null) throw invalidInput("keybox", "type");
  const r = c.recipient;
  const kind = r.kind;
  // A symmetric recipient never names a KEM (`keyboxAad` refuses it; the copy below would drop it).
  if ((kind === "org" || kind === "scope") && "kem" in r) throw invalidInput("keybox", "format");
  const recipient: KeyboxRecipient =
    r.kind === "user"
      ? { kind: "user", userId: r.userId, keyVersion: r.keyVersion, kem: r.kem }
      : r.kind === "org"
        ? { kind: "org", epoch: r.epoch }
        : r.kind === "scope"
          ? { kind: "scope", scope: r.scope, epoch: r.epoch }
          : r.kind === "recovery"
            ? { kind: "recovery", kem: r.kem }
            : fail();
  function fail(): never {
    throw invalidInput("keybox", "format");
  }
  return { orgId: c.orgId, chainGen: c.chainGen, scope: c.scope, epoch: c.epoch, kem: c.kem, recipient };
}

const scopeRefOf = (c: Pick<KeyboxContext, "orgId" | "chainGen" | "scope" | "epoch">): ScopeRef => ({ orgId: c.orgId, chainGen: c.chainGen, scope: c.scope, epoch: c.epoch });

/** What wraps a keybox: the recipient's HPKE public key, or (org / scope recipients) its Scope Key. */
export type KeyboxWrapKey = { publicKey: KemKey } | { scopeKey: Uint8Array };
export type KeyboxUnwrapKey = { kem: KemName; secretKey: Uint8Array } | { scopeKey: Uint8Array };

const isHpkeRecipient = (r: KeyboxRecipient): r is Extract<KeyboxRecipient, { kind: "user" | "recovery" }> => r.kind === "user" || r.kind === "recovery";

/** Wraps the scope secret of `(scope, epoch)` for `recipient` (an HPKE recipient: to its key, of the KEM it names). */
export async function sealKeybox(c: KeyboxContext, secret: Uint8Array, key: KeyboxWrapKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
  const aad = keyboxAad(c);
  const r = c.recipient;
  if (isHpkeRecipient(r)) {
    if (!("publicKey" in key) || key.publicKey.kem !== r.kem) throw invalidInput("key", "mismatch");
    const { enc, ct } = await hpkeSeal(hpkeSuiteOf(r.kem), key.publicKey.publicKey, secret, { info: KEYBOX_INFO, aad, ...(options.provider ? { provider: options.provider } : {}) });
    return concat(enc, ct);
  }
  if (!("scopeKey" in key)) throw invalidInput("key", "mismatch");
  return symWrap(key.scopeKey, KEYBOX_SYM_INFO, secret, aad, options.provider);
}

/**
 * Opens a keybox and checks the secret against the public key the verified org chain signed for `(scope, epoch)`
 * (`expect`, of KEM `c.kem`): a keybox the server forged fails here (`E2eeDecryptFailed`, stage `keybox`). An HPKE
 * wrap is opened with the RECIPIENT's KEM (`c.recipient.kem`, which `key` must be of). Returns the secret.
 */
export async function openKeybox(context: KeyboxContext, wrapped: Uint8Array, key: KeyboxUnwrapKey, expected: KemKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  // One snapshot of the context and the expected key before the first `await`: the AAD the box is authenticated
  // with and the ref its secret is checked against are the same `(orgId, chainGen, scope, epoch, kem)`, whatever the
  // caller does to its objects while the open is pending.
  const c = snapshotContext(context);
  const expect: KemKey = { kem: expected.kem, publicKey: expected.publicKey instanceof Uint8Array ? copy(expected.publicKey) : expected.publicKey };
  const aad = keyboxAad(c);
  const failed = () => decryptFailed({ stage: "keybox", scope: c.scope, epoch: c.epoch });
  if (!(wrapped instanceof Uint8Array)) throw invalidInput("keybox", "type");
  if (!(expect.publicKey instanceof Uint8Array) || expect.kem !== c.kem) throw failed();
  let secret: Bytes | undefined;
  try {
    const r = c.recipient;
    if (isHpkeRecipient(r)) {
      if (!("secretKey" in key)) throw invalidInput("key", "mismatch");
      // The unwrap key is of the recipient's KEM, or it is not this keybox's key.
      if (key.kem !== r.kem) throw failed();
      const suite = hpkeSuiteOf(r.kem);
      const nEnc = suite.kem.nEnc;
      if (wrapped.length !== nEnc + SCOPE_SECRET_LENGTH + GCM_TAG_LENGTH) throw failed();
      // An authentication failure inside HPKE is this keybox's failure (stage `keybox`); a caller's bad key stays an input error.
      secret = await authFailureAs(() => hpkeOpen(suite, key.secretKey, wrapped.subarray(0, nEnc), wrapped.subarray(nEnc), { info: KEYBOX_INFO, aad, ...(options.provider ? { provider: options.provider } : {}) }), failed);
    } else {
      if (!("scopeKey" in key)) throw invalidInput("key", "mismatch");
      secret = await symUnwrap(key.scopeKey, KEYBOX_SYM_INFO, wrapped, aad, SCOPE_SECRET_LENGTH, failed, options.provider);
    }
    if (secret.length !== SCOPE_SECRET_LENGTH) throw failed();
    const derived = scopePublicKey(secret, c.kem, scopeRefOf(c));
    if (derived.publicKey.length !== expect.publicKey.length || !constantTimeEqual(derived.publicKey, expect.publicKey)) throw failed();
    return copy(secret);
  } finally {
    zeroize(secret);
  }
}

// ------------------------------------------------------------------------------------------ distribution

/**
 * A keybox ready to publish (`e2eeComponent` `keyboxes.publish`). `chainGen` is the generation it was sealed in (its
 * AAD names it): the server refuses a row of another generation than the chain's current one, so a batch sealed
 * before an org reset never replaces a box of the new generation.
 */
export type KeyboxRow = { chainGen: number; scope: string; epoch: number; recipient: KeyboxRecipient; recipientKey: string; wrapped: Bytes };

/** The verified org a distribution reads: its state and the policy the client enforces. */
export type VerifiedOrgView = Pick<VerifiedOrgChain, "state" | "effectivePolicy">;

/** The `ScopeRef` of `(scope, epoch)` in the verified org's generation. */
const refIn = (s: OrgChainState, scope: string, epoch: number): ScopeRef => ({ orgId: s.orgId, chainGen: s.chainGen, scope, epoch });

/** The signed public key of `(scope, epoch)`, after checking that `secret` derives it (constant time). */
function signedScopeKey(v: VerifiedOrgView, scope: string, epoch: number, secret: Uint8Array): { sc: OrgScope; expect: KemKey } {
  const sc = v.state.scopes.get(scope);
  const expect = sc?.epochs.get(epoch);
  if (!sc || !expect) throw invalidInput("keybox", "mismatch");
  const pub = scopePublicKey(secret, expect.kem, refIn(v.state, scope, epoch));
  if (!constantTimeEqual(pub.publicKey, expect.publicKey)) throw invalidInput("keybox", "mismatch");
  return { sc, expect };
}

/**
 * An X25519 epoch in an org whose enforced policy is `pq-hybrid` (signed before the org went pq): refused for new
 * keyboxes unless the caller says it is sealing HISTORY (`historic: true`, members who must read what that epoch
 * protects) AND the epoch is not the scope's current one. The current epoch is where new content is written
 * (`E2eeKeyring.sealKey`), so it must be rotated to an X-Wing epoch (`rotate_*_epoch`) before anyone gets it.
 */
function assertEpochSuite(v: VerifiedOrgView, sc: OrgScope, epoch: number, expect: KemKey, historic: boolean | undefined): void {
  if (v.effectivePolicy.suite !== "pq-hybrid" || expect.kem === "x-wing") return;
  if (historic !== true || epoch >= sc.epoch) throw invalidInput("keybox", "suite");
}

/**
 * Seals `(scope, epoch)`'s secret for every ACTIVE member of the verified org (forward revocation: after a
 * `remove_member` and `rotate_*_epoch`, the new epoch reaches only who is still in), or only for `userIds` (a team
 * scope; each must be an active member). With admin recovery on in the policy the client enforces and a corporate
 * scope, the Org Recovery Key gets a keybox too. The secret must derive the public key the chain signed. Each keybox
 * is wrapped to the member's signed User Key with ITS KEM (an X-Wing member of a classic org gets an X-Wing wrap).
 *
 * Under a `pq-hybrid` enforced policy every recipient key must be X-Wing: a member whose signed User Key is still
 * X25519 (added before the org went `pq-hybrid`) is refused (`E2eeInvalidInput { what: "keybox", reason: "suite" }`)
 * until they publish an X-Wing key (`add_member_key` with a new `keyVersion`), never sealed for classically. So is an
 * X25519 EPOCH there (one signed before the org went pq: rotate it), unless `historic: true` (sealing an old epoch so
 * a member can read what it protects).
 *
 * `keyboxes.publish` takes at most `E2EE_COMPONENT_LIMITS.keyboxesPerPublish` (500) rows per call: a larger org
 * splits the returned rows (the recovery row included) into batches of at most 500 and publishes (and retries) each
 * batch; each row replaces only its own `(recipient, scope, epoch)`, so batches are independent and idempotent.
 */
export async function sealForMembers(verified: VerifiedOrgView, o: { scope: string; epoch: number; secret: Uint8Array; userIds?: readonly string[]; historic?: boolean; provider?: CryptoProvider }): Promise<KeyboxRow[]> {
  const s = verified.state;
  // One snapshot of the inputs for the check and every row (the caller's objects may change across the awaits).
  const { scope, epoch, historic, provider } = o;
  const secret = copy(o.secret);
  try {
    assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
    const { sc, expect } = signedScopeKey(verified, scope, epoch, secret);
    assertEpochSuite(verified, sc, epoch, expect, historic);
    const pqOnly = verified.effectivePolicy.suite === "pq-hybrid";
    const ids = o.userIds ? [...o.userIds] : [...s.members.keys()].filter((id) => !s.removed.has(id));
    const members = ids.map((userId) => {
      const m = s.members.get(userId);
      if (!m || s.removed.has(userId)) throw invalidInput("keybox", "mismatch");
      if (pqOnly && m.userKey.kem !== "x-wing") throw invalidInput("keybox", "suite");
      return m;
    });
    const opts = provider ? { provider } : {};
    const out: KeyboxRow[] = [];
    for (const m of members) {
      const recipient: KeyboxRecipient = { kind: "user", userId: m.userId, keyVersion: m.keyVersion, kem: m.userKey.kem };
      const wrapped = await sealKeybox({ ...refIn(s, scope, epoch), kem: expect.kem, recipient }, secret, { publicKey: m.userKey }, opts);
      out.push({ chainGen: s.chainGen, scope, epoch, recipient, recipientKey: recipientKey(recipient), wrapped });
    }
    const p = verified.effectivePolicy;
    if (p.adminRecovery && p.recoveryKey && sc.corporate) out.push(await sealRecoveryKeybox(verified, { scope, epoch, secret, ...(historic ? { historic } : {}), ...opts }));
    return out;
  } finally {
    zeroize(secret);
  }
}

/**
 * Org Admin Recovery (docs/design/e2ee.md §6.1.5, opt-in): the extra keybox of a corporate scope for the Org
 * Recovery Key. Refused unless the policy the client enforces has `adminRecovery: true` with a recovery key, the
 * scope is corporate and the secret derives the public key the chain signed for `(scope, epoch)` (a wrong epoch's
 * secret would otherwise replace a good recovery row with one `reissueAccess` cannot use). The same epoch-suite rule
 * as `sealForMembers` (`historic`).
 */
export async function sealRecoveryKeybox(verified: VerifiedOrgView, o: { scope: string; epoch: number; secret: Uint8Array; historic?: boolean; provider?: CryptoProvider }): Promise<KeyboxRow> {
  const s = verified.state;
  const p = verified.effectivePolicy;
  const { scope, epoch, historic, provider } = o;
  const secret = copy(o.secret);
  try {
    assertBytes(secret, SCOPE_SECRET_LENGTH, "secretKey");
    const { sc, expect } = signedScopeKey(verified, scope, epoch, secret);
    if (!p.adminRecovery || !p.recoveryKey || !sc.corporate) throw invalidInput("keybox", "mismatch");
    if (p.suite === "pq-hybrid" && p.recoveryKey.kem !== "x-wing") throw invalidInput("keybox", "suite");
    assertEpochSuite(verified, sc, epoch, expect, historic);
    const recipient: KeyboxRecipient = { kind: "recovery", kem: p.recoveryKey.kem };
    const wrapped = await sealKeybox({ ...refIn(s, scope, epoch), kem: expect.kem, recipient }, secret, { publicKey: p.recoveryKey }, provider ? { provider } : {});
    return { chainGen: s.chainGen, scope, epoch, recipient, recipientKey: recipientKey(recipient), wrapped };
  } finally {
    zeroize(secret);
  }
}

/**
 * The admin side of Org Admin Recovery: with the Org Recovery Key's secret, opens the recovery keyboxes of the
 * corporate scopes (each checked against the signed public key) and seals them again for `userId`'s CURRENT User Key
 * (an employee who lost every device and their Recovery Key re-joins with a new User Key, `add_member_key` with a
 * new `keyVersion`). Refused unless admin recovery is on in the enforced policy and `recoverySecretKey` is the
 * signed recovery key. Old epochs re-issue whatever their KEM (it is access to existing content).
 */
export async function reissueAccess(
  verified: VerifiedOrgView,
  o: { userId: string; recovery: { kem: KemName; secretKey: Uint8Array }; boxes: readonly { scope: string; epoch: number; wrapped: Uint8Array }[]; provider?: CryptoProvider },
): Promise<KeyboxRow[]> {
  const s: OrgChainState = verified.state;
  const p = verified.effectivePolicy;
  const recovery = { kem: o.recovery.kem, secretKey: copy(o.recovery.secretKey) };
  const boxes = o.boxes.map((b) => ({ scope: b.scope, epoch: b.epoch, wrapped: copy(b.wrapped) }));
  const opts = o.provider ? { provider: o.provider } : {};
  try {
    if (!p.adminRecovery || !p.recoveryKey || p.recoveryKey.kem !== recovery.kem) throw invalidInput("keybox", "mismatch");
    const own = hpkeSuiteOf(recovery.kem).kem.publicKeyOf(recovery.secretKey);
    if (!constantTimeEqual(own, p.recoveryKey.publicKey)) throw invalidInput("key", "mismatch");
    const m = s.members.get(o.userId);
    if (!m || s.removed.has(o.userId)) throw invalidInput("keybox", "mismatch");
    if (p.suite === "pq-hybrid" && m.userKey.kem !== "x-wing") throw invalidInput("keybox", "suite");
    const out: KeyboxRow[] = [];
    for (const b of boxes) {
      const sc = s.scopes.get(b.scope);
      const expect = sc?.epochs.get(b.epoch);
      if (!sc || !sc.corporate || !expect) throw invalidInput("keybox", "mismatch");
      const ref = refIn(s, b.scope, b.epoch);
      const secret = await openKeybox({ ...ref, kem: expect.kem, recipient: { kind: "recovery", kem: recovery.kem } }, b.wrapped, recovery, expect, opts);
      try {
        const recipient: KeyboxRecipient = { kind: "user", userId: m.userId, keyVersion: m.keyVersion, kem: m.userKey.kem };
        const wrapped = await sealKeybox({ ...ref, kem: expect.kem, recipient }, secret, { publicKey: m.userKey }, opts);
        out.push({ chainGen: s.chainGen, scope: b.scope, epoch: b.epoch, recipient, recipientKey: recipientKey(recipient), wrapped });
      } finally {
        zeroize(secret);
      }
    }
    return out;
  } finally {
    zeroize(recovery.secretKey);
  }
}

// ----------------------------------------------------------------------------------------------- keyring

type ScopeEntry = ScopeKeys & { secret: Bytes };

/** @internal What `E2eeKeyring.exportSecrets` copies out (multiTab, in RAM only). */
export type KeyringExport = {
  scopes: { orgId: string; chainGen: number; scope: string; epoch: number; kem: KemName; secret: Bytes }[];
  userKeys: { keyVersion: number; kem: KemName; secretKey: Bytes }[];
  signers: { name: string; suite: SignatureSuite; secretKey: Bytes }[];
};


const isName = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 512;
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
/** A chain generation: 1, 2, ... (what `scopeInfo` requires). */
const isGen = (x: unknown): x is number => isCount(x) && x >= 1;
const isSecret = (x: unknown, n?: number): boolean => x instanceof Uint8Array && x.length > 0 && x.length <= 8192 && (n === undefined || x.length === n);
const SUITES: readonly unknown[] = ["classic", "pq-hybrid"];

/** The shape `exportSecrets` produces (another tab's message: checked before anything is imported). */
function isKeyringExport(x: unknown): x is KeyringExport {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Partial<Record<keyof KeyringExport, unknown>>;
  if (!Array.isArray(e.scopes) || !Array.isArray(e.userKeys) || !Array.isArray(e.signers)) return false;
  const kem = (k: unknown) => (KEM_NAMES as readonly unknown[]).includes(k);
  return (
    e.scopes.every((s: Partial<KeyringExport["scopes"][number]> | null) => !!s && idFits(s.orgId) && s.orgId.length > 0 && isGen(s.chainGen) && isName(s.scope) && isCount(s.epoch) && kem(s.kem) && isSecret(s.secret, SCOPE_SECRET_LENGTH)) &&
    e.userKeys.every((u: Partial<KeyringExport["userKeys"][number]> | null) => !!u && isCount(u.keyVersion) && kem(u.kem) && isSecret(u.secretKey)) &&
    e.signers.every((g: Partial<KeyringExport["signers"][number]> | null) => !!g && isName(g.name) && SUITES.includes(g.suite) && isSecret(g.secretKey))
  );
}

/** The keyring's index of a scope: `(orgId, chainGen, scope)`, canonically encoded (no two refs share a key). */
const scopeIndex = (r: Pick<ScopeRef, "orgId" | "chainGen" | "scope">): string => JSON.stringify([r.orgId, r.chainGen, r.scope]);

/**
 * The client's keys in memory: scope secrets per `(orgId, chainGen, scope, epoch)` (with their derived keys), User
 * Keys per version and signing keys. Two orgs with a scope of the same name, or two generations of one org's chain
 * (before and after a `recovery_reset`), never share an entry. Bytes are copied in and zeroized by `clear()`
 * (docs/design/e2ee.md §5.3: on `signOut` / `authExpired` every key goes; `clearKeysOnIdentityChange` wires that to an
 * `EmberClient`). After `clear()` the keyring is empty and usable again (a new sign-in fills it).
 */
export class E2eeKeyring {
  private readonly scopes = new Map<string, Map<number, ScopeEntry>>();
  private readonly userKeys = new Map<number, { kem: KemName; secretKey: Bytes }>();
  private readonly signers = new Map<string, { suite: SignatureSuite; secretKey: Bytes }>();
  private readonly listeners = new Set<() => void>();

  private entry(ref: ScopeRef): ScopeEntry | undefined {
    return this.scopes.get(scopeIndex(ref))?.get(ref.epoch);
  }

  /**
   * Adds the secret of `(orgId, chainGen, scope, epoch)` (copied; its keys are derived for exactly that ref). `kem` is
   * the KEM the chain SIGNED for that epoch (`state.scopes.get(scope).epochs.get(epoch).kem`).
   */
  addScope(ref: ScopeRef, secret: Uint8Array, kem: KemName): void {
    this.putScope(ref, deriveScopeKeys(secret, kem, ref), secret);
  }

  private putScope(ref: ScopeRef, k: ScopeKeys, secret: Uint8Array): void {
    const at = scopeIndex(ref);
    let m = this.scopes.get(at);
    if (!m) this.scopes.set(at, (m = new Map()));
    const prev = m.get(ref.epoch);
    if (prev) zeroize(prev.secret, prev.scopeKey, prev.secretKey);
    m.set(ref.epoch, { ...k, secret: copy(secret) });
  }

  hasScope(ref: ScopeRef): boolean {
    return this.entry(ref) !== undefined;
  }

  /** A copy of the secret of `ref` (zeroize it when done), e.g. to seal keyboxes for a new member. */
  scopeSecret(ref: ScopeRef): Bytes | undefined {
    const e = this.entry(ref);
    return e ? copy(e.secret) : undefined;
  }

  /** The epochs of `(orgId, chainGen, scope)` whose secret is held, newest first. */
  scopeEpochs(at: Pick<ScopeRef, "orgId" | "chainGen" | "scope">): number[] {
    return [...(this.scopes.get(scopeIndex(at))?.keys() ?? [])].sort((a, b) => b - a);
  }

  /** A copy of the symmetric Scope Key of `ref`. */
  scopeKey(ref: ScopeRef): Bytes | undefined {
    const e = this.entry(ref);
    return e ? copy(e.scopeKey) : undefined;
  }

  /**
   * The key `sealEnvelope` takes for `scope`'s CURRENT epoch in the VERIFIED org (its generation and the epoch its
   * state says is current: never "the highest epoch held", which after a reset or a rotation not yet seen would be a
   * superseded key). `undefined` when the keyring does not hold that epoch's secret, or holds one whose derived public
   * key is not the one the chain signed for it. Also `undefined` when the policy the client enforces is `pq-hybrid`
   * and the current epoch is still X25519 (signed before the org went pq): new content waits for an X-Wing epoch
   * (`rotate_*_epoch`) rather than being sealed under a classic key.
   */
  sealKey(verified: Pick<VerifiedOrgView, "state" | "effectivePolicy">, scope: string): { epoch: number; key: E2eeSealKey } | undefined {
    const s = verified.state;
    const sc = s.scopes.get(scope);
    if (!sc) return undefined;
    const signed = sc.epochs.get(sc.epoch);
    if (signed && verified.effectivePolicy.suite === "pq-hybrid" && signed.kem !== "x-wing") return undefined;
    const e = this.entry(refIn(s, scope, sc.epoch));
    if (!e || !signed || e.kem !== signed.kem || e.publicKey.length !== signed.publicKey.length || !constantTimeEqual(e.publicKey, signed.publicKey)) return undefined;
    return { epoch: sc.epoch, key: { wkm: "scope-aes-gcm", scopeKey: copy(e.scopeKey) } };
  }

  /**
   * A resolver for `openEnvelope` in one org and generation (an envelope names `(scope, epoch)` only): the Scope Key,
   * or (zero-access envelopes) the scope's HPKE secret key. With `fallbackOlder` (opt-in, for READING history after an
   * org reset: never for sealing, `sealKey` stays on the verified generation), a `(scope, epoch)` this generation does
   * not hold resolves to the newest OLDER generation of the org that does (secrets loaded by
   * `loadHistoricalKeyboxes`). Epochs restart at 1 in each generation, so an envelope sealed in an older generation
   * under an epoch the current one also has does not open this way: `E2eeClient`'s `historicalGenerations` retries
   * each older generation in turn, and marks what it opened as not `"member"`.
   */
  resolver(at: { orgId: string; chainGen: number; fallbackOlder?: boolean }): E2eeKeyResolver {
    const orgId = at.orgId;
    const chainGen = at.chainGen;
    const older = at.fallbackOlder === true;
    return ({ scope, epoch, wkm }): E2eeOpenKey | undefined => {
      let e = this.entry({ orgId, chainGen, scope, epoch });
      if (!e && older) for (const g of this.generations(orgId)) if (g < chainGen && (e = this.entry({ orgId, chainGen: g, scope, epoch }))) break;
      if (!e) return undefined;
      if (wkm === "scope-aes-gcm") return { wkm, scopeKey: copy(e.scopeKey) };
      if (wkm === "hpke-x25519" && e.kem === "x25519") return { wkm, secretKey: copy(e.secretKey) };
      if (wkm === "hpke-x25519-mlkem768" && e.kem === "x-wing") return { wkm, secretKey: copy(e.secretKey) };
      return undefined;
    };
  }
  /** The generations of `orgId`'s chain this keyring holds any scope secret of, newest first. */
  generations(orgId: string): number[] {
    const out = new Set<number>();
    for (const [at, m] of this.scopes) {
      if (m.size === 0) continue;
      // Keys are only made by `scopeIndex`, but the resolver's fallback runs inside every open: never throw from it.
      let parsed: unknown;
      try {
        parsed = JSON.parse(at);
      } catch {
        continue;
      }
      if (Array.isArray(parsed) && parsed[0] === orgId && Number.isSafeInteger(parsed[1])) out.add(parsed[1] as number);
    }
    return [...out].sort((a, b) => b - a);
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

  /**
   * @internal Copies of secrets held, for `@freecorps/ember-e2ee/multitab` only: another tab of the same origin and
   * identity takes them over a `BroadcastChannel`, sealed to its ephemeral key, in RAM. Never persist this. The
   * caller zeroizes the copies when done (`E2eeKeyring.zeroizeExport`). `only`: the scope secrets of that org and
   * generation, nothing else (no User Key, no signing key) unless `all`.
   */
  static exportSecrets(k: E2eeKeyring, only?: { orgId: string; chainGen: number; all?: boolean }): KeyringExport {
    const scopes: KeyringExport["scopes"] = [];
    for (const [at, m] of k.scopes) {
      const [orgId, chainGen, scope] = JSON.parse(at) as [string, number, string];
      if (only && (orgId !== only.orgId || chainGen !== only.chainGen)) continue;
      for (const [epoch, e] of m) scopes.push({ orgId, chainGen, scope, epoch, kem: e.kem, secret: copy(e.secret) });
    }
    const all = !only || only.all === true;
    return {
      scopes,
      userKeys: all ? [...k.userKeys].map(([keyVersion, u]) => ({ keyVersion, kem: u.kem, secretKey: copy(u.secretKey) })) : [],
      signers: all ? [...k.signers].map(([name, x]) => ({ name, suite: x.suite, secretKey: copy(x.secretKey) })) : [],
    };
  }

  /** @internal Zeroizes every secret of an export. */
  static zeroizeExport(x: KeyringExport): void {
    // Also on an export that failed `importSecrets`' checks (another tab's message): whatever bytes it holds.
    const z = (b: unknown) => b instanceof Uint8Array && zeroize(b);
    for (const s of x.scopes ?? []) z(s?.secret);
    for (const u of x.userKeys ?? []) z(u?.secretKey);
    for (const s of x.signers ?? []) z(s?.secretKey);
  }

  /**
   * @internal The other half of `exportSecrets` (each secret copied in; the export is left to the caller to zeroize).
   * The whole export is checked first (`E2eeInvalidInput { what: "tab" }`, nothing imported): field types, KEM and
   * suite names, secret sizes, and, with `only`, that every scope is of that org and generation.
   */
  static importSecrets(k: E2eeKeyring, x: KeyringExport, only?: { orgId: string; chainGen: number }): void {
    if (!isKeyringExport(x) || (only && x.scopes.some((s) => s.orgId !== only.orgId || s.chainGen !== only.chainGen))) throw invalidInput("tab", "format");
    // Every scope's keys derived (each ref checked) BEFORE anything is installed: a bad one imports nothing.
    const derived: ScopeKeys[] = [];
    try {
      for (const s of x.scopes) derived.push(deriveScopeKeys(s.secret, s.kem, s));
    } catch {
      for (const d of derived) zeroize(d.scopeKey, d.secretKey);
      throw invalidInput("tab", "format");
    }
    x.scopes.forEach((s, i) => k.putScope({ orgId: s.orgId, chainGen: s.chainGen, scope: s.scope, epoch: s.epoch }, derived[i]!, s.secret));
    for (const u of x.userKeys) k.addUserKey(u.keyVersion, u.kem, u.secretKey);
    for (const s of x.signers) k.addSigner(s.name, s.suite, s.secretKey);
  }

  /**
   * Called after every `clear()` (PR 5's `multiTab` tells the other tabs from here). Listeners outlive `clear()` and
   * so outlive the identity: they must be identity-agnostic (a broadcast "keys gone", never a closure over the
   * previous user's data). Unsubscribe with the returned function.
   */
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
