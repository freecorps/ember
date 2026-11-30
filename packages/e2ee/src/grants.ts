/**
 * Hybrid grants (docs/design/e2ee.md §5.2). Client-side.
 *
 * The common case costs nothing: an item's DEK is wrapped in its own `_e2ee.wk` for its scope (0 extra rows). Sharing
 * it outside its scope writes ONE row in `e2ee_grants` holding the same DEK wrapped for the target:
 * - `user`: HPKE to the target's User Key (a member, or another org's user: inter-org);
 * - `scope`: AES-256-GCM under another Scope Key (a team, a mailbox);
 * - `org`: HPKE to another org's Org Key public key (inter-org, the whole org);
 * - `link`: a key that lives only in the URL fragment (`#k=…`), optionally strengthened by a password.
 *
 * ## Grant format (v1)
 * `body` = canonical encoding (`codec.ts`, label `"ember-e2ee:v1:grant"`) of `(gid, org, item = (shard, table,
 * docId), kc, target, wrap, grantor = (userId, suite, keyId), createdAt, expiresAt?, maxAccesses?, proof)`; `sig` = the
 * grantor's signature over `body` (context `"ember-e2ee:v1:grant"`) by their Master Identity Key or an active device
 * key, checked against their verified user sigchain. The wrap's AAD is the canonical `(gid, org, item, kc, target)`
 * under its own label, so a wrap cannot move to another grant, item, envelope version or target, and swapping the
 * wrapped DEK breaks the signature. The grant stores the `kc` of the envelope it opens; `openEnvelopeWithDek` then
 * checks that `kc` against the DEK (an envelope commits to one DEK), so a DEK the server substitutes fails there too.
 *
 * ## The DEK proof (`proof`, PR 7)
 * `kc` is public, so a grant naming an item proves nothing about its grantor knowing the item's DEK: any member could
 * sign a grant over a random DEK. Harmless to open (the recipient's DEK fails the `kc`), but a `rekey` re-encapsulates
 * the item's NEW DEK for every grant it keeps, so a planted grant would be laundered into a real one. Every grant made
 * here carries `proof = HMAC-SHA256(HKDF(DEK, "ember-e2ee:v1:grant-proof"), body without proof)`, which only a holder
 * of the DEK computes and which binds every other field (`grantProof`); the rekey runner checks it against the item's
 * OLD DEK and keeps only the grants that pass. A body without `proof` (made before PR 7) still parses and opens. The
 * reverse does not hold: a client (or server component) of a release before PR 7 refuses a body with `proof`
 * (`E2eeGrantInvalid { format }`), so upgrade every client and the app's `e2eeComponent` before sharing with this one
 * (the package is pre-1.0: one coordinated release, no mixed fleet).
 *
 * What a grant authenticates: HOW the caller obtained the DEK (who granted it, to whom, for which item and envelope
 * version), never who wrote the payload: anyone holding the DEK can write one that opens (`source: "dek"`). A grantee
 * must not show an item opened through a grant as "written by a member".
 *
 * ## The org binds both ends (`verifiedOrg`, required)
 * Every grant lives in an org's shard, so creating and verifying one takes that org's VERIFIED chain:
 * - the target: a user target is an active member whose User Key (kem, bytes, `keyVersion`) is exactly the one the
 *   org signed in `add_member_key` (constant time), or, with an explicit opt-in (`external`), another org's user
 *   whose key is the one of their own verified user sigchain; an `org` target's key is the other org's signed Org
 *   Key (`targetOrg`); a `scope` target is a scope and epoch of the chain. A server-supplied key never gets a DEK.
 *   An outside target (`external`, `targetOrg`) is the caller's WHOLE verification result: one verified on first
 *   contact (trust on first use: nothing pinned yet) also needs `acceptFirstContact: true`, i.e. the caller showed the
 *   fingerprint (`rootKeyId`) and the user accepted it;
 * - the grantor: a member or admin of the org, not removed, whose user sigchain (`grantor`) has the Master Identity
 *   Key the org signed for them (`add_member_key` / `add_admin`; the current one or the generation's root). A user
 *   sigchain the server forged on first contact signs nothing the org vouches for;
 * - the suite: in a `pq-hybrid` org (enforced policy) a classic signature or an X25519 wrap is refused.
 *
 * ## After the grantor's `upgrade_pq`
 * A grant is signed by its grantor's Master Identity Key or an active device of the SAME suite as that key
 * (`activeSigningKey`). `upgrade_pq` replaces the Master Identity Key and revokes the classic devices, so every grant
 * the user signed before it stops verifying (`E2eeGrantInvalid { reason: "signer" | "revoked" }`). The way to keep
 * them: for each, unwrap the item's DEK from its `wk` (nothing is re-encrypted), `createGrant` again to the same
 * target with the new signer (a new `gid`; in a `pq-hybrid` org also an X-Wing wrap), `E2ee.share` it, then
 * `E2ee.revokeGrant` the old `gid`.
 *
 * ## What the server enforces, and what only a rekey does
 * `revokedAt`, `maxAccesses` and `expiresAt` are policy: the server stops serving a revoked, exhausted or expired
 * grant, and `expiresAt` is also checked against the CLIENT's clock (`now`), which its user controls. Whoever already
 * fetched a grant (or the DEK) keeps it: the only revocation that holds against them is a `rekey` of the item (a new
 * DEK, PR 7).
 *
 * ## Links (`#k=`)
 * The link key (32 random bytes) is ONLY in the URL fragment (invariant §2.2.4): `buildLinkUrl` refuses a base that
 * already has a fragment and puts nothing secret in the path or query (the server learns the `gid` there, never the
 * key). The wrap is key-committing (requirement of PR 1, §6.1): `prk = HKDF-Extract(salt = scrypt(password) or empty,
 * ikm = fragmentKey)`, then `encKey` / `commitKey` under distinct labels, `commit = HMAC(commitKey,
 * "ember-e2ee:v1:link:commit" ‖ 0x00 ‖ AAD)` checked in constant time BEFORE decrypting, and the AAD binds the
 * purpose label, the grant's ids and the scrypt parameters in their canonical encoding (`scrypt$1$N=…$<salt>`). A
 * wrong password, a wrong key, a tampered wrap and a tampered payload all end in the same `E2eeDecryptFailed`
 * (`stage: "payload"`) after the same work (a payload decryption is attempted even when the wrap fails), so none of
 * them is an oracle for the others.
 */
import { codecGuard, decodeLabeled, encodeLabeled, HASH_LENGTH, idFits, KEM_NAMES, SUITES, type KemKey, type KemName, type Kind } from "./codec.ts";
import { GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, copy, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sign, SIGNATURE_SIZES, signingPublicKey, verify, type SignatureSuite } from "./crypto/ed25519.ts";
import { hkdf, hmacSha256 } from "./crypto/hkdf.ts";
import { hpkeOpen, hpkeSeal } from "./crypto/hpke.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { checkScryptLimits, decodeScryptParams, deriveScryptKey, encodeScryptParams, newScryptParams, SCRYPT_HARD_LIMITS, type ScryptLimitOverrides } from "./crypto/scrypt.ts";
import { DEK_LENGTH, openEnvelopeWithDek, parseEnvelope, type E2eeDocContext, type E2eeOpenedWithDek } from "./envelope-crypto.ts";
import { assertBytes, authFailureAs, decryptFailed, fail, grantInvalid, invalidInput, isOwnErrorCode } from "./errors.ts";
import { hpkeSuiteOf } from "./keys.ts";
import { symUnwrap, symWrap } from "./sym-wrap.ts";
import { commitLabels, commitOpen, commitSeal, committingKeys } from "./commit.ts";
import { activeSigningKey, signingKeyId, type LinkSigner, type UserChainState, type VerifiedOrgChain, type VerifiedUserChain } from "./sigchain.ts";

export type GrantItem = { shard: string; table: string; docId: string };

/** The recipient of a grant, as signed. */
export type GrantTarget =
  | { kind: "user"; userId: string; keyVersion: number; kem: KemName }
  | { kind: "scope"; scope: string; epoch: number }
  | { kind: "org"; orgId: string; epoch: number; kem: KemName }
  | { kind: "link"; linkId: string; scrypt?: string };

/** A grant as stored and served. */
export type SignedGrant = { body: Uint8Array; sig: Uint8Array };

export type GrantBody = {
  gid: string;
  org: string;
  item: GrantItem;
  kc: Bytes;
  target: GrantTarget;
  wrap: Bytes;
  grantor: { userId: string; suite: SignatureSuite; keyId: Bytes };
  createdAt: number;
  expiresAt?: number;
  maxAccesses?: number;
  /** HMAC of the body without it, under a key from the item's DEK (see "The DEK proof"). Absent before PR 7. */
  proof?: Bytes;
};

const GRANT_LABEL = "ember-e2ee:v1:grant";
const GRANT_SIG_CONTEXT = "ember-e2ee:v1:grant";
const WRAP_LABEL = "ember-e2ee:v1:grant-wrap";
const LINK_LABEL = "ember-e2ee:v1:link";
const HPKE_INFO = utf8("ember-e2ee:v1:grant:hpke");
const SCOPE_INFO = utf8("ember-e2ee:v1:grant:scope");
const PROOF_INFO = utf8("ember-e2ee:v1:grant-proof");
/** `ember-e2ee:v1:link:enc-key`, `…:commit-key` and the commitment's `…:commit` (the shared `commit.ts` construction). */
const LINK_COMMIT = commitLabels("ember-e2ee:v1:link");
export const LINK_KEY_LENGTH = 32;
/** `gid` (also the link id): 1..128 characters of `[A-Za-z0-9_-]`. */
const GID = /^[A-Za-z0-9_-]{1,128}$/;

const ITEM: Kind = { struct: [["shard", "str"], ["table", "str"], ["docId", "str"]] };
const TARGET: Kind = {
  struct: [
    ["kind", { enum: ["user", "scope", "org", "link"] }],
    ["id", "str"],
    ["n", "u64"],
    ["kem", { opt: { enum: KEM_NAMES } }],
    ["scrypt", { opt: "str" }],
  ],
};
/** The body without `proof`: the format before PR 7, and what the proof authenticates. */
// `org` and `grantor.userId` are ids (`id`: at most `MAX_ID_BYTES`, the bound the sigchains name them by); `id` and `str`
// share one wire encoding, so every grant made before stays readable.
const GRANT_V0_FIELDS: Array<[string, Kind]> = [
  ["gid", "str"],
  ["org", "id"],
  ["item", ITEM],
  ["kc", "hash"],
  ["target", TARGET],
  ["wrap", "bytes"],
  ["grantor", { struct: [["userId", "id"], ["suite", { enum: SUITES }], ["keyId", "hash"]] }],
  ["createdAt", "u64"],
  ["expiresAt", { opt: "u64" }],
  ["maxAccesses", { opt: "u64" }],
];
const GRANT_V0: Kind = { struct: GRANT_V0_FIELDS };
const GRANT: Kind = { struct: [...GRANT_V0_FIELDS, ["proof", "hash"]] };
const WRAP_AAD: Kind = { struct: [["gid", "str"], ["org", "id"], ["item", ITEM], ["kc", "hash"], ["target", TARGET]] };

function targetFields(t: GrantTarget): Record<string, unknown> {
  switch (t.kind) {
    case "user":
      // A user or org target names a chain: within `MAX_ID_BYTES` like the chain itself.
      if (!idFits(t.userId)) throw invalidInput("id", "length");
      return { kind: "user", id: t.userId, n: t.keyVersion, kem: t.kem };
    case "scope":
      return { kind: "scope", id: t.scope, n: t.epoch };
    case "org":
      if (!idFits(t.orgId)) throw invalidInput("id", "length");
      return { kind: "org", id: t.orgId, n: t.epoch, kem: t.kem };
    case "link":
      return { kind: "link", id: t.linkId, n: 0, ...(t.scrypt !== undefined ? { scrypt: t.scrypt } : {}) };
  }
}

function targetOf(f: Record<string, unknown>): GrantTarget {
  const id = f.id as string;
  const n = f.n as number;
  const kem = f.kem as KemName | undefined;
  switch (f.kind) {
    case "user":
      if (!kem) throw new Error("kem");
      if (!idFits(id)) throw new Error("id");
      return { kind: "user", userId: id, keyVersion: n, kem };
    case "scope":
      if (kem) throw new Error("kem");
      return { kind: "scope", scope: id, epoch: n };
    case "org":
      if (!kem) throw new Error("kem");
      if (!idFits(id)) throw new Error("id");
      return { kind: "org", orgId: id, epoch: n, kem };
    default:
      if (kem || n !== 0) throw new Error("link");
      return { kind: "link", linkId: id, ...(f.scrypt !== undefined ? { scrypt: f.scrypt as string } : {}) };
  }
}

/** The string the server indexes a grant's target by: `user:<id>`, `scope:<scope>:<epoch>`, `org:<id>:<epoch>`, `link:<id>`. */
export function grantTargetKey(t: GrantTarget): string {
  switch (t.kind) {
    case "user":
      return `user:${t.userId}`;
    case "scope":
      return `scope:${t.scope}:${t.epoch}`;
    case "org":
      return `org:${t.orgId}:${t.epoch}`;
    case "link":
      return `link:${t.linkId}`;
  }
}

/** Decodes a grant's body (format only: authenticates nothing). Used by the server before storing it. */
export function parseGrant(grant: SignedGrant): GrantBody {
  const bad = () => grantInvalid("format");
  if (typeof grant !== "object" || grant === null) throw bad();
  let body: unknown;
  let sig: unknown;
  try {
    body = grant.body;
    sig = grant.sig;
  } catch {
    throw bad();
  }
  if (!(body instanceof Uint8Array) || !(sig instanceof Uint8Array)) throw bad();
  const b = new Uint8Array(body);
  // With its DEK proof (PR 7), or a body made before it.
  let raw: Record<string, unknown>;
  try {
    raw = codecGuard(() => decodeLabeled(GRANT_LABEL, GRANT, b) as Record<string, unknown>, bad);
  } catch {
    raw = codecGuard(() => decodeLabeled(GRANT_LABEL, GRANT_V0, b) as Record<string, unknown>, bad);
  }
  let target: GrantTarget;
  try {
    target = targetOf(raw.target as Record<string, unknown>);
  } catch {
    throw bad();
  }
  const g = raw as unknown as GrantBody;
  const out: GrantBody = { gid: g.gid, org: g.org, item: g.item, kc: g.kc, target, wrap: g.wrap, grantor: g.grantor, createdAt: g.createdAt };
  if (g.expiresAt !== undefined) out.expiresAt = g.expiresAt;
  if (g.maxAccesses !== undefined) out.maxAccesses = g.maxAccesses;
  if (g.proof !== undefined) out.proof = g.proof;
  if (!GID.test(out.gid) || (out.target.kind === "link" && out.target.linkId !== out.gid)) throw bad();
  if (out.target.kind === "link" && out.target.scrypt !== undefined) {
    // The canonical format within the HARD limits (any link `createLinkGrant` may make): whether this client will pay
    // for those parameters is its own `scryptLimits`, applied by `openLink` before deriving.
    try {
      decodeScryptParams(out.target.scrypt, SCRYPT_HARD_LIMITS);
    } catch {
      throw bad();
    }
  }
  if ((sig as Uint8Array).length !== SIGNATURE_SIZES[out.grantor.suite].signature) throw bad();
  return out;
}

function wrapAad(label: string, g: Pick<GrantBody, "gid" | "org" | "item" | "kc" | "target">): Bytes {
  return codecGuard(
    () => encodeLabeled(label, WRAP_AAD, { gid: g.gid, org: g.org, item: g.item, kc: g.kc, target: targetFields(g.target) }),
    () => invalidInput("grant", "format"),
  );
}

/** A fresh grant id (also a link's id): 22 characters of base64url (128 random bits). */
export const newGrantId = (): string => base64url(randomBytes(16));

// ------------------------------------------------------------------------------------------- creating

/** The verified org a grant lives in: its state and the policy the client enforces (`verifyOrgSigchain`). */
export type VerifiedOrgView = Pick<VerifiedOrgChain, "state" | "effectivePolicy">;

/** Who the grant is for, with the key that wraps the DEK. Take keys from VERIFIED sigchains only. */
export type GrantRecipient =
  | {
      kind: "user";
      userId: string;
      keyVersion: number;
      userKey: KemKey;
      /**
       * Inter-org opt-in: the target is NOT a member of `verifiedOrg`; this is the result of verifying their own user
       * sigchain (`verifyUserSigchain`), whose current User Key must be `userKey` (with `keyVersion = userKeyVersion`).
       * Without it a non-member is refused.
       */
      external?: Pick<VerifiedUserChain, "state" | "firstContact">;
      /** `external` was verified on first contact and the user accepted its fingerprint (see the module comment). */
      acceptFirstContact?: boolean;
    }
  | { kind: "scope"; scope: string; epoch: number; scopeKey: Uint8Array }
  | {
      kind: "org";
      orgId: string;
      epoch: number;
      publicKey: KemKey;
      /** The result of verifying the target org's chain (`verifyOrgSigchain`): `publicKey` must be its signed Org Key for `epoch`. */
      targetOrg: Pick<VerifiedOrgChain, "state" | "effectivePolicy" | "firstContact">;
      /** `targetOrg` was verified on first contact and the user accepted its fingerprint (see the module comment). */
      acceptFirstContact?: boolean;
    };

export type CreateGrantInput = {
  gid?: string;
  /** The org whose shard holds the grant. */
  org: string;
  item: GrantItem;
  /** The `kc` of the envelope this grant opens (the item's current `_e2ee.kc`). */
  kc: Uint8Array;
  /** The item's DEK (unwrapped locally from its `wk`: nothing is re-encrypted, the file in R2 included). */
  dek: Uint8Array;
  to: GrantRecipient;
  grantor: { userId: string; signer: LinkSigner };
  now: number;
  expiresAt?: number;
  maxAccesses?: number;
  /**
   * The VERIFIED org the grant lives in (`org`), required: the target's key is checked against it (see the module
   * comment), the grantor must be a member or admin, and its enforced suite applies.
   */
  verifiedOrg: VerifiedOrgView;
  provider?: CryptoProvider;
};

export type CreatedGrant = { gid: string; grant: SignedGrant; targetKey: string };

/** The proof's input: the body without `proof`, canonically encoded. */
function proofInput(b: GrantBody): Bytes {
  const { proof: _p, ...rest } = b;
  return codecGuard(
    () => encodeLabeled(GRANT_LABEL, GRANT_V0, { ...rest, target: targetFields(rest.target) }),
    () => invalidInput("grant", "format"),
  );
}

function proofOf(dek: Uint8Array, b: GrantBody): Bytes {
  const key = hkdf(dek, undefined, PROOF_INFO, 32);
  try {
    return hmacSha256(key, proofInput(b));
  } finally {
    zeroize(key);
  }
}

/**
 * Whether `grant`'s DEK proof holds for `dek` (see "The DEK proof"): `true` / `false`, or `null` for a body made
 * before PR 7 (no proof: nothing to check). Authenticates nothing else (the signature is `verifyGrant`'s).
 */
export function grantProof(grant: SignedGrant, dek: Uint8Array): boolean | null {
  const g = parseGrant(grant);
  if (g.proof === undefined) return null;
  assertBytes(dek, DEK_LENGTH, "dek");
  return constantTimeEqual(proofOf(dek, g), g.proof);
}

/**
 * Whether `grant`'s signature verifies under `key` (format checked; nothing else: who `key` belongs to, the item, the
 * target and the expiry are the caller's, e.g. the rekey runner checking a grantor's key the org chain signed).
 */
export function grantSignedBy(grant: SignedGrant, key: { suite: SignatureSuite; publicKey: Uint8Array }): boolean {
  const g = parseGrant(grant);
  return g.grantor.suite === key.suite && verify(key.suite, key.publicKey, GRANT_SIG_CONTEXT, grant.body, grant.sig);
}

/**
 * The DEK a `scope` grant wraps, unwrapped with that scope epoch's key (`E2eeDecryptFailed { grant }` otherwise).
 * Authenticates only the wrap: the rekey runner compares the result with the item's DEK. Zeroize it when done.
 */
export async function unwrapScopeGrant(grant: SignedGrant, scopeKey: Uint8Array, provider?: CryptoProvider): Promise<Bytes> {
  const g = parseGrant(grant);
  if (g.target.kind !== "scope") throw grantInvalid("target");
  return symUnwrap(scopeKey, SCOPE_INFO, g.wrap, wrapAad(WRAP_LABEL, g), DEK_LENGTH, () => decryptFailed({ stage: "grant" }), provider);
}

function signGrant(body: Omit<GrantBody, "grantor" | "proof">, grantor: { userId: string; signer: LinkSigner }, dek: Uint8Array): SignedGrant {
  const { suite, secretKey } = grantor.signer;
  const keyId = signingKeyId({ suite, publicKey: signingPublicKey(suite, secretKey) });
  const unproven: GrantBody = { ...body, grantor: { userId: grantor.userId, suite, keyId } };
  const full: GrantBody = { ...unproven, proof: proofOf(dek, unproven) };
  const bytes = codecGuard(
    () => encodeLabeled(GRANT_LABEL, GRANT, { ...full, target: targetFields(full.target) }),
    () => invalidInput("grant", "format"),
  );
  return { body: bytes, sig: sign(suite, secretKey, GRANT_SIG_CONTEXT, bytes) };
}

function checkCommon(o: { gid?: string; kc: Uint8Array; dek: Uint8Array; expiresAt?: number; maxAccesses?: number; now: number }): string {
  const gid = o.gid ?? newGrantId();
  if (typeof gid !== "string" || !GID.test(gid)) throw invalidInput("grant", "format");
  assertBytes(o.kc, HASH_LENGTH, "grant");
  assertBytes(o.dek, DEK_LENGTH, "dek");
  if (o.expiresAt !== undefined && (!Number.isSafeInteger(o.expiresAt) || o.expiresAt <= o.now)) throw invalidInput("grant", "range");
  if (o.maxAccesses !== undefined && (!Number.isSafeInteger(o.maxAccesses) || o.maxAccesses < 1)) throw invalidInput("grant", "range");
  return gid;
}

const sameKem = (a: KemKey, b: KemKey): boolean => a.kem === b.kem && a.publicKey.length === b.publicKey.length && constantTimeEqual(a.publicKey, b.publicKey);

/** The org a grant is created in: verified, the one named, and the grantor one of its members or admins. */
function checkGrantorSide(o: { org: string; grantor: { userId: string; signer: LinkSigner }; verifiedOrg: VerifiedOrgView }): void {
  const v = o.verifiedOrg;
  if (typeof v !== "object" || v === null || typeof v.state !== "object" || v.state === null) throw invalidInput("grant", "type");
  const s = v.state;
  if (s.orgId !== o.org) throw invalidInput("grant", "mismatch");
  const id = o.grantor.userId;
  if (s.removed.has(id)) throw grantInvalid("revoked");
  if (!s.members.has(id) && !s.admins.has(id)) throw grantInvalid("signer");
  if (v.effectivePolicy.suite === "pq-hybrid" && o.grantor.signer.suite !== "pq-hybrid") throw grantInvalid("suite");
}

/** The target's key, checked against what a verified chain signed for it (see the module comment). */
function checkTarget(to: GrantRecipient, v: VerifiedOrgView): void {
  const s = v.state;
  const pqOnly = v.effectivePolicy.suite === "pq-hybrid";
  switch (to.kind) {
    case "user": {
      if (s.removed.has(to.userId)) throw grantInvalid("revoked");
      if (pqOnly && to.userKey.kem !== "x-wing") throw grantInvalid("suite");
      const m = s.members.get(to.userId);
      if (m) {
        if (m.keyVersion !== to.keyVersion || !sameKem(m.userKey, to.userKey)) throw grantInvalid("target");
        return;
      }
      // Not a member: only with the explicit inter-org opt-in, against the target's own verified chain.
      const ext = to.external?.state;
      if (!ext || typeof ext !== "object" || ext.userId !== to.userId || ext.userKeyVersion !== to.keyVersion || !sameKem(ext.userKey, to.userKey)) throw grantInvalid("target");
      if (to.external!.firstContact !== false && to.acceptFirstContact !== true) throw grantInvalid("first-contact");
      return;
    }
    case "scope": {
      const signed = s.scopes.get(to.scope)?.epochs.get(to.epoch);
      if (!signed) throw grantInvalid("target");
      // The DEK goes under that epoch's Scope Key, as safe as the keyboxes that delivered it: under a `pq-hybrid`
      // enforced policy, never to an X25519 epoch (signed before the org went pq; rotate the scope first).
      if (pqOnly && signed.kem !== "x-wing") throw grantInvalid("suite");
      return;
    }
    case "org": {
      if (pqOnly && to.publicKey.kem !== "x-wing") throw grantInvalid("suite");
      const t = to.targetOrg;
      const signed = t?.state?.orgId === to.orgId ? t.state.scopes.get(t.state.orgScope)?.epochs.get(to.epoch) : undefined;
      if (!signed || !sameKem(signed, to.publicKey)) throw grantInvalid("target");
      // The target org's own enforced suite applies to the key it is reached by.
      if (t.effectivePolicy?.suite === "pq-hybrid" && to.publicKey.kem !== "x-wing") throw grantInvalid("suite");
      if (t.firstContact !== false && to.acceptFirstContact !== true) throw grantInvalid("first-contact");
      return;
    }
  }
}

/** Wraps the item's DEK for a user, a scope or another org and signs the grant. */
export async function createGrant(o: CreateGrantInput): Promise<CreatedGrant> {
  const gid = checkCommon(o);
  const to = o.to;
  checkGrantorSide(o);
  checkTarget(to, o.verifiedOrg);
  const target: GrantTarget =
    to.kind === "user"
      ? { kind: "user", userId: to.userId, keyVersion: to.keyVersion, kem: to.userKey.kem }
      : to.kind === "scope"
        ? { kind: "scope", scope: to.scope, epoch: to.epoch }
        : { kind: "org", orgId: to.orgId, epoch: to.epoch, kem: to.publicKey.kem };
  const base = { gid, org: o.org, item: { shard: o.item.shard, table: o.item.table, docId: o.item.docId }, kc: copy(o.kc), target };
  const aad = wrapAad(WRAP_LABEL, base);
  const provider = o.provider ? { provider: o.provider } : {};
  let wrap: Bytes;
  if (to.kind === "scope") wrap = await symWrap(to.scopeKey, SCOPE_INFO, o.dek, aad, o.provider);
  else {
    const pk = to.kind === "user" ? to.userKey : to.publicKey;
    const { enc, ct } = await hpkeSeal(hpkeSuiteOf(pk.kem), pk.publicKey, o.dek, { info: HPKE_INFO, aad, ...provider });
    wrap = concat(enc, ct);
  }
  const grant = signGrant({ ...base, wrap, createdAt: o.now, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}), ...(o.maxAccesses !== undefined ? { maxAccesses: o.maxAccesses } : {}) }, o.grantor, o.dek);
  return { gid, grant, targetKey: grantTargetKey(target) };
}

export type CreateLinkInput = Omit<CreateGrantInput, "to"> & {
  /** Optional password (scrypt, the floor of §3.1: parameters never below 64 MiB). */
  password?: string;
  scrypt?: { N?: number; r?: number; p?: number };
  scryptLimits?: ScryptLimitOverrides;
};

/** A link grant: the DEK wrapped under a fresh fragment key (and the password, if any). */
export async function createLinkGrant(o: CreateLinkInput): Promise<CreatedGrant & { fragmentKey: Bytes }> {
  const gid = checkCommon(o);
  checkGrantorSide(o);
  const fragmentKey = randomBytes(LINK_KEY_LENGTH);
  let scrypt: string | undefined;
  let salt: Bytes | undefined;
  if (o.password !== undefined) {
    if (typeof o.password !== "string" || o.password.length === 0) throw invalidInput("passphrase", "type");
    const params = newScryptParams(o.scrypt ?? {}, o.scryptLimits);
    scrypt = encodeScryptParams(params, o.scryptLimits);
    salt = await deriveScryptKey(o.password, params, o.scryptLimits ? { limits: o.scryptLimits } : {});
  }
  const target: GrantTarget = { kind: "link", linkId: gid, ...(scrypt !== undefined ? { scrypt } : {}) };
  const base = { gid, org: o.org, item: { shard: o.item.shard, table: o.item.table, docId: o.item.docId }, kc: copy(o.kc), target };
  const aad = wrapAad(LINK_LABEL, base);
  const keys = linkKeys(fragmentKey, salt);
  try {
    const wrap = await commitSeal(keys, LINK_COMMIT, o.dek, aad, o.provider);
    const grant = signGrant({ ...base, wrap, createdAt: o.now, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}), ...(o.maxAccesses !== undefined ? { maxAccesses: o.maxAccesses } : {}) }, o.grantor, o.dek);
    return { gid, grant, targetKey: grantTargetKey(target), fragmentKey };
  } finally {
    zeroize(keys.encKey, keys.commitKey, salt);
  }
}

/** `encKey` and `commitKey` of a link: HKDF-Extract(salt = scrypt(password) or empty, ikm = fragment key). */
const linkKeys = (fragmentKey: Uint8Array, passwordKey: Uint8Array | undefined) => committingKeys(fragmentKey, passwordKey, LINK_COMMIT);

// ------------------------------------------------------------------------------------------- opening

/** The key the caller opens a grant with (the target side). */
export type GrantKey =
  | { kind: "user"; userId: string; keyVersion: number; kem: KemName; secretKey: Uint8Array }
  | { kind: "scope"; scope: string; epoch: number; scopeKey: Uint8Array }
  | { kind: "org"; orgId: string; epoch: number; kem: KemName; secretKey: Uint8Array };

export type OpenGrantInput = {
  grant: SignedGrant;
  /** The item the caller fetched (the grant must be for it). */
  item: GrantItem;
  /** The grantor's VERIFIED user sigchain (their Master Identity Key and devices). */
  grantor: UserChainState;
  key: GrantKey;
  /** The caller's clock (ms), against `expiresAt`. */
  now: number;
  /**
   * The VERIFIED org the grant lives in, required: the grantor must be a member or admin of it (not removed) whose
   * Master Identity Key is the one the org signed for them; a user target removed there is refused, a scope target
   * must be one of its scopes, and its enforced suite applies (see the module comment).
   */
  verifiedOrg: VerifiedOrgView;
  provider?: CryptoProvider;
};

export type OpenedGrant = { gid: string; kc: Bytes; dek: Bytes; body: GrantBody };

/** Whether one of the grantor chain's key ids (current Master Identity Key, the generation's root) is one the org signed for them. */
function grantorBoundToOrg(v: VerifiedOrgView, grantor: UserChainState, userId: string): boolean {
  const signed: Uint8Array[] = [];
  const m = v.state.members.get(userId);
  const a = v.state.admins.get(userId);
  if (m) signed.push(m.masterKeyId);
  if (a) signed.push(a.keyId);
  let ok = false;
  for (const id of signed) for (const mine of [grantor.masterKeyId, grantor.rootKeyId]) ok = (id.length === mine.length && constantTimeEqual(id, mine)) || ok;
  return ok;
}

/**
 * Whether `grant` is signed by a key the grantor's VERIFIED user chain holds active (a device not revoked, or the
 * Master Identity Key), that chain bound to the Master Identity Key the org signed for them, and they are still in
 * the org. Only the signer's authority: the target, the item and the expiry are the caller's (the rekey runner judges
 * an old target under the generation it was made in, after a reset too, with the DEK proof or the historical key).
 */
export function grantSignedByChain(grant: SignedGrant, grantor: UserChainState, verifiedOrg: VerifiedOrgView): boolean {
  const g = parseGrant(grant);
  const s = verifiedOrg.state;
  if (g.grantor.userId !== grantor.userId || s.removed.has(g.grantor.userId) || !grantorBoundToOrg(verifiedOrg, grantor, g.grantor.userId)) return false;
  const key = activeSigningKey(grantor, g.grantor.keyId);
  return !!key && key.suite === g.grantor.suite && verify(key.suite, key.publicKey, GRANT_SIG_CONTEXT, grant.body, grant.sig);
}

/** Checks a grant's signature against the grantor's sigchain and both ends against the org (see the module comment). Returns its body. */
export function verifyGrant(grant: SignedGrant, o: Pick<OpenGrantInput, "item" | "grantor" | "now" | "verifiedOrg">): GrantBody {
  const v = o.verifiedOrg;
  if (typeof v !== "object" || v === null || typeof v.state !== "object" || v.state === null) throw invalidInput("grant", "type");
  const g = parseGrant(grant);
  if (g.grantor.userId !== o.grantor.userId) throw grantInvalid("signer");
  const key = activeSigningKey(o.grantor, g.grantor.keyId);
  if (!key) {
    const revoked = [...o.grantor.devices.values()].some((d) => d.revoked && constantTimeEqual(d.keyId, g.grantor.keyId));
    throw grantInvalid(revoked ? "revoked" : "signer");
  }
  if (key.suite !== g.grantor.suite || !verify(key.suite, key.publicKey, GRANT_SIG_CONTEXT, grant.body, grant.sig)) throw grantInvalid("signature");
  if (g.item.shard !== o.item.shard || g.item.table !== o.item.table || g.item.docId !== o.item.docId) throw grantInvalid("item");
  const s = v.state;
  if (g.org !== s.orgId) throw grantInvalid("item");
  // The grantor: in the org, not removed, with the Master Identity Key the org signed for them.
  if (s.removed.has(g.grantor.userId)) throw grantInvalid("revoked");
  if (!s.members.has(g.grantor.userId) && !s.admins.has(g.grantor.userId)) throw grantInvalid("signer");
  if (!grantorBoundToOrg(v, o.grantor, g.grantor.userId)) throw grantInvalid("signer");
  if (v.effectivePolicy.suite === "pq-hybrid" && (g.grantor.suite !== "pq-hybrid" || ((g.target.kind === "user" || g.target.kind === "org") && g.target.kem !== "x-wing"))) throw grantInvalid("suite");
  if (g.target.kind === "user" && s.removed.has(g.target.userId)) throw grantInvalid("revoked");
  if (g.target.kind === "scope" && !s.scopes.get(g.target.scope)?.epochs.has(g.target.epoch)) throw grantInvalid("target");
  if (g.expiresAt !== undefined && o.now >= g.expiresAt) throw grantInvalid("expired");
  return g;
}

/** Whether the caller's key is the one the grant's target names (kind, id, version / epoch, KEM). */
function targetMatches(k: OpenGrantInput["key"], t: GrantTarget): boolean {
  return (
    (k.kind === "user" && t.kind === "user" && k.userId === t.userId && k.keyVersion === t.keyVersion && k.kem === t.kem) ||
    (k.kind === "scope" && t.kind === "scope" && k.scope === t.scope && k.epoch === t.epoch) ||
    (k.kind === "org" && t.kind === "org" && k.orgId === t.orgId && k.epoch === t.epoch && k.kem === t.kem)
  );
}

/** Verifies a grant and unwraps its DEK with the target's key (zeroize `dek` when done). */
export async function openGrant(o: OpenGrantInput): Promise<OpenedGrant> {
  const g = verifyGrant(o.grant, o);
  const k = o.key;
  if (!targetMatches(k, g.target)) throw grantInvalid("target");
  const aad = wrapAad(WRAP_LABEL, g);
  const failed = () => decryptFailed({ stage: "grant" });
  let dek: Bytes;
  if (k.kind === "scope") dek = await symUnwrap(k.scopeKey, SCOPE_INFO, g.wrap, aad, DEK_LENGTH, failed, o.provider);
  else {
    const suite = hpkeSuiteOf(k.kem);
    const nEnc = suite.kem.nEnc;
    if (g.wrap.length !== nEnc + DEK_LENGTH + GCM_TAG_LENGTH) throw failed();
    dek = await authFailureAs(() => hpkeOpen(suite, k.secretKey, g.wrap.subarray(0, nEnc), g.wrap.subarray(nEnc), { info: HPKE_INFO, aad, ...(o.provider ? { provider: o.provider } : {}) }), failed);
  }
  return { gid: g.gid, kc: g.kc, dek, body: g };
}

/** What `openSharedItem` fetches: the document's envelope and the grant, together (one query, one snapshot). */
export type SharedItemSnapshot = { doc: E2eeDocContext; envelope: unknown; grant: SignedGrant };

export type OpenSharedItemInput = Omit<OpenGrantInput, "grant"> & {
  /**
   * The item the caller ASKED for (required; from its own context, never from the server's answer): the snapshot's
   * document and the grant must be this item (`E2eeGrantInvalid { reason: "item" }` otherwise, never retried).
   */
  item: GrantItem;
  /** Fetches envelope + grant in one query of the shard (`E2ee.itemWithGrants` on the server). */
  fetch: () => Promise<SharedItemSnapshot>;
  /** Attempts while the pair does not match (an integer from 1 to 3; default 3). */
  attempts?: number;
  /** Backoff before attempt n (default 50 ms · 2^(n-1)). */
  backoffMs?: (attempt: number) => number;
};

/** The most attempts `openSharedItem` makes (the documented retry cap, docs/design/e2ee.md §5.2). */
const MAX_ATTEMPTS = 3;

/**
 * Opens an item through a grant (docs/design/e2ee.md §5.2). When the grant's `kc` is not the envelope's, or the
 * snapshot is malformed (a half-written pair while a `rekey` is in flight), that alone proves no tampering: the pair
 * is fetched again, together, up to `attempts` times with backoff; still diverging, the item is unavailable to this
 * user (`E2eeKeyMissing`; a pair still malformed after the last attempt throws its own format error). A signature,
 * signer or org check that fails is never retried, nor a snapshot of another item than `item` (a server that answers
 * with another document under a legitimate grant of it). The result is `source: "dek"` and names the item opened.
 */
export async function openSharedItem<T extends Record<string, unknown> = Record<string, unknown>>(o: OpenSharedItemInput): Promise<E2eeOpenedWithDek<T> & { gid: string; grantor: string; item: GrantItem }> {
  const want = o.item;
  if (typeof want !== "object" || want === null || typeof want.shard !== "string" || typeof want.table !== "string" || typeof want.docId !== "string") throw invalidInput("grant", "type");
  const item: GrantItem = { shard: want.shard, table: want.table, docId: want.docId };
  // Required (`OpenGrantInput`): without the verified org nothing binds the grant's org, so no fetch is made.
  const org = o.verifiedOrg;
  if (typeof org !== "object" || org === null || typeof org.state !== "object" || org.state === null) throw invalidInput("grant", "type");
  const sameItem = (d: { shard: unknown; table: unknown; docId: unknown } | undefined) => typeof d === "object" && d !== null && d.shard === item.shard && d.table === item.table && d.docId === item.docId;
  const attempts = o.attempts ?? MAX_ATTEMPTS;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) throw invalidInput("attempts", "range");
  const backoff = o.backoffMs ?? ((n: number) => 50 * 2 ** (n - 1));
  let last: { scope: string; epoch: number; wkm: "scope-aes-gcm" | "hpke-x25519" | "hpke-x25519-mlkem768" } | undefined;
  let malformed: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const snap = await o.fetch();
    // The server answers for the item asked for, or the answer is tampering (not a race to retry).
    if (typeof snap !== "object" || snap === null || !sameItem(snap.doc)) throw grantInvalid("item");
    let envelope: ReturnType<typeof parseEnvelope> | undefined;
    let body: GrantBody | undefined;
    malformed = undefined;
    // Each parsed on its own: a malformed envelope never hides the grant's item check below (nor the other way round).
    // Only this package's format errors are a snapshot to fetch again; anything else is not ours to swallow.
    const parsed = <R>(fn: () => R): R | undefined => {
      try {
        return fn();
      } catch (e) {
        if (!isOwnErrorCode(e, "E2eeInvalidEnvelope") && !isOwnErrorCode(e, "E2eeInvalidInput") && !isOwnErrorCode(e, "E2eeGrantInvalid") && !isOwnErrorCode(e, "E2eeUnsupported")) throw e;
        malformed ??= e;
        return undefined;
      }
    };
    body = parsed(() => parseGrant(snap.grant));
    envelope = parsed(() => parseEnvelope(snap.envelope));
    // A grant of another item is tampering too, whatever its `kc`: refused now, before the commitment comparison
    // that would otherwise send it into the retries (and end as `E2eeKeyMissing`).
    if (body && !sameItem(body.item)) throw grantInvalid("item");
    // Likewise a grant of another org, or for another key than the caller's: no retry can change either.
    if (body && body.org !== org.state.orgId) throw grantInvalid("item");
    if (body && (typeof o.key !== "object" || o.key === null || !targetMatches(o.key, body.target))) throw grantInvalid("target");
    if (envelope && body) {
      last = { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm };
      if (constantTimeEqual(body.kc, envelope.kc)) {
        const opened = await openGrant({ ...o, grant: snap.grant, item });
        try {
          const r = await openEnvelopeWithDek<T>(item, envelope, opened.dek, o.provider ? { provider: o.provider } : {});
          return { ...r, gid: opened.gid, grantor: opened.body.grantor.userId, item: { ...item } };
        } finally {
          zeroize(opened.dek);
        }
      }
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, backoff(attempt)));
  }
  if (malformed !== undefined || last === undefined) throw malformed;
  throw fail("E2eeKeyMissing", last);
}

export type OpenLinkInput = {
  grant: SignedGrant;
  doc: E2eeDocContext;
  envelope: unknown;
  /** From the URL fragment (`parseLinkFragment(location.hash)`). */
  fragmentKey: Uint8Array;
  password?: string;
  /**
   * Optional: the grantor's verified user chain AND the verified org the link lives in, to also authenticate who
   * made the link (the same grantor checks as `verifyGrant`). Both or neither.
   */
  grantor?: UserChainState;
  verifiedOrg?: VerifiedOrgView;
  now: number;
  scryptLimits?: ScryptLimitOverrides;
  provider?: CryptoProvider;
};

/**
 * Opens a link (`#k=`). Wrong password, wrong key, tampered wrap, tampered envelope, an envelope of another version,
 * a grant or envelope the server malformed: all the same `E2eeDecryptFailed { stage: "payload" }` after the same steps
 * (see the module comment). The CALLER's own mistakes are told apart, before any of that work, as `E2eeInvalidInput`:
 * a fragment key of the wrong size, a non-string password, `scryptLimits` beyond the hard limits, `grantor` without
 * `verifiedOrg`.
 *
 * Anyone holding the URL (fragment included) can run an offline password search against a password-protected link:
 * the grant is public to them and each guess costs one scrypt at the link's parameters. The password only adds that
 * cost; pick a long one, or share the link and the password through different channels.
 */
export async function openLink<T extends Record<string, unknown> = Record<string, unknown>>(o: OpenLinkInput): Promise<E2eeOpenedWithDek<T> & { gid: string }> {
  // Caller errors first (distinguishable: they are the caller's own, no server data involved).
  assertBytes(o.fragmentKey, LINK_KEY_LENGTH, "link");
  if (o.password !== undefined && typeof o.password !== "string") throw invalidInput("passphrase", "type");
  if (o.scryptLimits !== undefined) checkScryptLimits(o.scryptLimits);
  if ((o.grantor === undefined) !== (o.verifiedOrg === undefined)) throw invalidInput("grant", "mismatch");
  const failure = () => fail("E2eeDecryptFailed", { stage: "payload" });
  let dek: Bytes | undefined;
  let wrapOk = false;
  let g: GrantBody | undefined;
  try {
    g = o.grantor && o.verifiedOrg ? verifyGrant(o.grant, { item: o.doc, grantor: o.grantor, now: o.now, verifiedOrg: o.verifiedOrg }) : parseGrant(o.grant);
    if (g.target.kind !== "link" || g.item.shard !== o.doc.shard || g.item.table !== o.doc.table || g.item.docId !== o.doc.docId) throw failure();
    if (g.expiresAt !== undefined && o.now >= g.expiresAt) throw failure();
    let passwordKey: Bytes | undefined;
    if (g.target.scrypt !== undefined) {
      // A password-protected link opened without one still derives (with an empty password): same work. Parameters
      // above this client's limits (server data) fail like any other link failure.
      const params = decodeScryptParams(g.target.scrypt, o.scryptLimits);
      passwordKey = await deriveScryptKey(o.password ?? "", params, o.scryptLimits ? { limits: o.scryptLimits } : {});
    }
    const aad = wrapAad(LINK_LABEL, g);
    const keys = linkKeys(o.fragmentKey, passwordKey);
    try {
      // Commitment first, in constant time (`commitOpen`): no plaintext under a key the wrap does not commit to.
      dek = (await commitOpen(keys, LINK_COMMIT, g.wrap, aad, DEK_LENGTH, o.provider)) ?? undefined;
      wrapOk = dek !== undefined;
    } finally {
      zeroize(keys.encKey, keys.commitKey, passwordKey);
    }
  } catch {
    // Any failure up to here (format, signature, wrong password) is the payload failure below, after the same work.
    wrapOk = false;
  }
  // The payload step always runs: with the real DEK, or a random one when the wrap failed (it then fails the `kc`).
  const useDek = wrapOk && dek ? dek : randomBytes(DEK_LENGTH);
  try {
    // `openEnvelopeWithDek` checks the envelope's `kc` against the DEK; the grant must name that same `kc`.
    const env = parseEnvelope(o.envelope);
    const opened = await openEnvelopeWithDek<T>(o.doc, env, useDek, o.provider ? { provider: o.provider } : {});
    if (!wrapOk || !g || !constantTimeEqual(env.kc, g.kc)) throw failure();
    return { ...opened, gid: g.gid };
  } catch {
    throw failure();
  } finally {
    zeroize(useDek, dek);
  }
}

// --------------------------------------------------------------------------------------------- link URLs

/** base64url without padding. */
export function base64url(b: Uint8Array): string {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  let i = 0;
  for (; i + 2 < b.length; i += 3) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    out += A[(n >> 18) & 63]! + A[(n >> 12) & 63]! + A[(n >> 6) & 63]! + A[n & 63]!;
  }
  if (i < b.length) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8);
    out += A[(n >> 18) & 63]! + A[(n >> 12) & 63]!;
    if (i + 1 < b.length) out += A[(n >> 6) & 63]!;
  }
  return out;
}

export function fromBase64url(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw invalidInput("url", "format");
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let j = 0;
  for (const ch of s) {
    acc = (acc << 6) | A.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (acc >> bits) & 0xff;
    }
  }
  // Canonical: the leftover bits must be zero (one string per byte sequence). For such a string `j` is exactly the
  // allocated length (`floor(6·len / 8)`), so the whole buffer is returned.
  if ((acc & ((1 << bits) - 1)) !== 0 || j !== out.length) throw invalidInput("url", "format");
  return out;
}

/** The fragment that carries a link key: `#k=<base64url>`. */
export const linkFragment = (fragmentKey: Uint8Array): string => {
  assertBytes(fragmentKey, LINK_KEY_LENGTH, "link");
  return `#k=${base64url(fragmentKey)}`;
};

/**
 * The shareable URL: `base` (which names the grant, e.g. `https://app.example/s/<gid>`) plus `#k=<key>`. The key is
 * only ever in the fragment, which browsers do not send to servers (invariant §2.2.4). A `base` that already has a
 * fragment is refused (the key could end up elsewhere).
 */
export function buildLinkUrl(base: string, fragmentKey: Uint8Array): string {
  if (typeof base !== "string" || base.includes("#") || base.length === 0) throw invalidInput("url", "format");
  return base + linkFragment(fragmentKey);
}

/**
 * The link key from a URL's fragment (`location.hash`, or a whole URL: only what follows `#` is read). Throws
 * `E2eeInvalidInput` (`url`) when there is none or it is malformed; the error never echoes the fragment.
 */
export function parseLinkFragment(hashOrUrl: string): Bytes {
  if (typeof hashOrUrl !== "string") throw invalidInput("url", "type");
  const at = hashOrUrl.indexOf("#");
  if (at < 0) throw invalidInput("url", "format");
  const params = hashOrUrl.slice(at + 1).split("&");
  const k = params.find((p) => p.startsWith("k="));
  if (k === undefined) throw invalidInput("url", "format");
  const key = fromBase64url(k.slice(2));
  if (key.length !== LINK_KEY_LENGTH) throw invalidInput("url", "format");
  return key;
}
