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
 * docId), kc, target, wrap, grantor = (userId, suite, keyId), createdAt, expiresAt?, maxAccesses?)`; `sig` = the
 * grantor's signature over `body` (context `"ember-e2ee:v1:grant"`) by their Master Identity Key or an active device
 * key, checked against their verified user sigchain. The wrap's AAD is the canonical `(gid, org, item, kc, target)`
 * under its own label, so a wrap cannot move to another grant, item, envelope version or target, and swapping the
 * wrapped DEK breaks the signature. The grant stores the `kc` of the envelope it opens; `openEnvelopeWithDek` then
 * checks that `kc` against the DEK (an envelope commits to one DEK), so a DEK the server substitutes fails there too.
 *
 * What a grant authenticates: HOW the caller obtained the DEK (who granted it, to whom, for which item and envelope
 * version), never who wrote the payload: anyone holding the DEK can write one that opens (`source: "dek"`). A grantee
 * must not show an item opened through a grant as "written by a member".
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
import { codecGuard, decodeLabeled, encodeLabeled, HASH_LENGTH, KEM_NAMES, SUITES, type KemKey, type KemName, type Kind } from "./codec.ts";
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, copy, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sign, SIGNATURE_SIZES, signingPublicKey, verify, type SignatureSuite } from "./crypto/ed25519.ts";
import { hkdfExpand, hkdfExtract, hmacSha256 } from "./crypto/hkdf.ts";
import { hpkeOpen, hpkeSeal } from "./crypto/hpke.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { decodeScryptParams, deriveScryptKey, encodeScryptParams, newScryptParams, type ScryptLimitOverrides } from "./crypto/scrypt.ts";
import { DEK_LENGTH, openEnvelopeWithDek, parseEnvelope, type E2eeDocContext, type E2eeOpenedWithDek } from "./envelope-crypto.ts";
import { assertBytes, decryptFailed, fail, grantInvalid, guardAsync, invalidInput } from "./errors.ts";
import { hpkeSuiteOf } from "./keys.ts";
import { symUnwrap, symWrap } from "./sym-wrap.ts";
import { activeSigningKey, signingKeyId, type LinkSigner, type OrgChainState, type UserChainState } from "./sigchain.ts";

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
};

const GRANT_LABEL = "ember-e2ee:v1:grant";
const GRANT_SIG_CONTEXT = "ember-e2ee:v1:grant";
const WRAP_LABEL = "ember-e2ee:v1:grant-wrap";
const LINK_LABEL = "ember-e2ee:v1:link";
const HPKE_INFO = utf8("ember-e2ee:v1:grant:hpke");
const SCOPE_INFO = utf8("ember-e2ee:v1:grant:scope");
const LINK_ENC_INFO = utf8("ember-e2ee:v1:link:enc-key");
const LINK_COMMIT_INFO = utf8("ember-e2ee:v1:link:commit-key");
const LINK_COMMIT_LABEL = utf8("ember-e2ee:v1:link:commit");
export const LINK_KEY_LENGTH = 32;
const COMMIT_LENGTH = 32;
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
const GRANT: Kind = {
  struct: [
    ["gid", "str"],
    ["org", "str"],
    ["item", ITEM],
    ["kc", "hash"],
    ["target", TARGET],
    ["wrap", "bytes"],
    ["grantor", { struct: [["userId", "str"], ["suite", { enum: SUITES }], ["keyId", "hash"]] }],
    ["createdAt", "u64"],
    ["expiresAt", { opt: "u64" }],
    ["maxAccesses", { opt: "u64" }],
  ],
};
const WRAP_AAD: Kind = { struct: [["gid", "str"], ["org", "str"], ["item", ITEM], ["kc", "hash"], ["target", TARGET]] };

function targetFields(t: GrantTarget): Record<string, unknown> {
  switch (t.kind) {
    case "user":
      return { kind: "user", id: t.userId, n: t.keyVersion, kem: t.kem };
    case "scope":
      return { kind: "scope", id: t.scope, n: t.epoch };
    case "org":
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
      return { kind: "user", userId: id, keyVersion: n, kem };
    case "scope":
      if (kem) throw new Error("kem");
      return { kind: "scope", scope: id, epoch: n };
    case "org":
      if (!kem) throw new Error("kem");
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
  const raw = codecGuard(() => decodeLabeled(GRANT_LABEL, GRANT, b) as Record<string, unknown>, bad);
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
  if (!GID.test(out.gid) || (out.target.kind === "link" && out.target.linkId !== out.gid)) throw bad();
  if (out.target.kind === "link" && out.target.scrypt !== undefined) {
    try {
      decodeScryptParams(out.target.scrypt);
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

/** Who the grant is for, with the key that wraps the DEK. Take keys from VERIFIED sigchains only. */
export type GrantRecipient =
  | { kind: "user"; userId: string; keyVersion: number; userKey: KemKey }
  | { kind: "scope"; scope: string; epoch: number; scopeKey: Uint8Array }
  | { kind: "org"; orgId: string; epoch: number; publicKey: KemKey };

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
   * The grantor's verified org: a target removed from it (`remove_member`) is refused (`E2eeGrantInvalid
   * revoked`), as is a user target whose key is not its current one there.
   */
  orgState?: OrgChainState;
  provider?: CryptoProvider;
};

export type CreatedGrant = { gid: string; grant: SignedGrant; targetKey: string };

function signGrant(body: Omit<GrantBody, "grantor">, grantor: { userId: string; signer: LinkSigner }): SignedGrant {
  const { suite, secretKey } = grantor.signer;
  const keyId = signingKeyId({ suite, publicKey: signingPublicKey(suite, secretKey) });
  const full: GrantBody = { ...body, grantor: { userId: grantor.userId, suite, keyId } };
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

/** Wraps the item's DEK for a user, a scope or another org and signs the grant. */
export async function createGrant(o: CreateGrantInput): Promise<CreatedGrant> {
  const gid = checkCommon(o);
  const to = o.to;
  if (o.orgState && to.kind === "user") {
    const m = o.orgState.members.get(to.userId);
    if (o.orgState.removed.has(to.userId)) throw grantInvalid("revoked");
    if (m && m.keyVersion !== to.keyVersion) throw grantInvalid("target");
  }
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
  const grant = signGrant({ ...base, wrap, createdAt: o.now, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}), ...(o.maxAccesses !== undefined ? { maxAccesses: o.maxAccesses } : {}) }, o.grantor);
  return { gid, grant, targetKey: grantTargetKey(target) };
}

export type CreateLinkInput = Omit<CreateGrantInput, "to" | "orgState"> & {
  /** Optional password (scrypt, the floor of §3.1: parameters never below 64 MiB). */
  password?: string;
  scrypt?: { N?: number; r?: number; p?: number };
  scryptLimits?: ScryptLimitOverrides;
};

/** A link grant: the DEK wrapped under a fresh fragment key (and the password, if any). */
export async function createLinkGrant(o: CreateLinkInput): Promise<CreatedGrant & { fragmentKey: Bytes }> {
  const gid = checkCommon(o);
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
  const { encKey, commitKey } = linkKeys(fragmentKey, salt);
  try {
    const iv = randomBytes(GCM_IV_LENGTH);
    const ct = await aesGcmEncrypt(encKey, iv, o.dek, aad, o.provider ? { provider: o.provider } : {});
    const commit = hmacSha256(commitKey, concat(LINK_COMMIT_LABEL, Uint8Array.of(0), aad));
    const wrap = concat(iv, commit, ct);
    const grant = signGrant({ ...base, wrap, createdAt: o.now, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}), ...(o.maxAccesses !== undefined ? { maxAccesses: o.maxAccesses } : {}) }, o.grantor);
    return { gid, grant, targetKey: grantTargetKey(target), fragmentKey };
  } finally {
    zeroize(encKey, commitKey, salt);
  }
}

/** `encKey` and `commitKey` of a link: HKDF-Extract(salt = scrypt(password) or empty, ikm = fragment key). */
function linkKeys(fragmentKey: Uint8Array, passwordKey: Uint8Array | undefined): { encKey: Bytes; commitKey: Bytes } {
  const prk = hkdfExtract(passwordKey, fragmentKey);
  try {
    return { encKey: hkdfExpand(prk, LINK_ENC_INFO, 32), commitKey: hkdfExpand(prk, LINK_COMMIT_INFO, 32) };
  } finally {
    zeroize(prk);
  }
}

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
   * The verified org the grant lives in: a grantor or user target removed there (`remove_member`) is refused
   * (`revoked`), as is a scope target whose epoch the chain does not know.
   */
  orgState?: OrgChainState;
  provider?: CryptoProvider;
};

export type OpenedGrant = { gid: string; kc: Bytes; dek: Bytes; body: GrantBody };

/** Checks a grant's signature against the grantor's sigchain (see the module comment). Returns its body. */
export function verifyGrant(grant: SignedGrant, o: Pick<OpenGrantInput, "item" | "grantor" | "now" | "orgState">): GrantBody {
  const g = parseGrant(grant);
  if (g.grantor.userId !== o.grantor.userId) throw grantInvalid("signer");
  const key = activeSigningKey(o.grantor, g.grantor.keyId);
  if (!key) {
    const revoked = [...o.grantor.devices.values()].some((d) => d.revoked && constantTimeEqual(d.keyId, g.grantor.keyId));
    throw grantInvalid(revoked ? "revoked" : "signer");
  }
  if (key.suite !== g.grantor.suite || !verify(key.suite, key.publicKey, GRANT_SIG_CONTEXT, grant.body, grant.sig)) throw grantInvalid("signature");
  if (g.item.shard !== o.item.shard || g.item.table !== o.item.table || g.item.docId !== o.item.docId) throw grantInvalid("item");
  if (o.orgState) {
    if (g.org !== o.orgState.orgId) throw grantInvalid("item");
    if (o.orgState.removed.has(g.grantor.userId)) throw grantInvalid("revoked");
    if (g.target.kind === "user" && o.orgState.removed.has(g.target.userId)) throw grantInvalid("revoked");
    if (g.target.kind === "scope" && !o.orgState.scopes.get(g.target.scope)?.epochs.has(g.target.epoch)) throw grantInvalid("target");
  }
  if (g.expiresAt !== undefined && o.now >= g.expiresAt) throw grantInvalid("expired");
  return g;
}

/** Verifies a grant and unwraps its DEK with the target's key (zeroize `dek` when done). */
export async function openGrant(o: OpenGrantInput): Promise<OpenedGrant> {
  const g = verifyGrant(o.grant, o);
  const k = o.key;
  const t = g.target;
  const matches =
    (k.kind === "user" && t.kind === "user" && k.userId === t.userId && k.keyVersion === t.keyVersion && k.kem === t.kem) ||
    (k.kind === "scope" && t.kind === "scope" && k.scope === t.scope && k.epoch === t.epoch) ||
    (k.kind === "org" && t.kind === "org" && k.orgId === t.orgId && k.epoch === t.epoch && k.kem === t.kem);
  if (!matches) throw grantInvalid("target");
  const aad = wrapAad(WRAP_LABEL, g);
  const failed = () => decryptFailed({ stage: "grant" });
  let dek: Bytes;
  if (k.kind === "scope") dek = await symUnwrap(k.scopeKey, SCOPE_INFO, g.wrap, aad, DEK_LENGTH, failed, o.provider);
  else {
    const suite = hpkeSuiteOf(k.kem);
    const nEnc = suite.kem.nEnc;
    if (g.wrap.length !== nEnc + DEK_LENGTH + 16) throw failed();
    dek = await guardAsync(() => hpkeOpen(suite, k.secretKey, g.wrap.subarray(0, nEnc), g.wrap.subarray(nEnc), { info: HPKE_INFO, aad, ...(o.provider ? { provider: o.provider } : {}) }), failed);
  }
  return { gid: g.gid, kc: g.kc, dek, body: g };
}

/** What `openSharedItem` fetches: the document's envelope and the grant, together (one query, one snapshot). */
export type SharedItemSnapshot = { doc: E2eeDocContext; envelope: unknown; grant: SignedGrant };

export type OpenSharedItemInput = Omit<OpenGrantInput, "grant" | "item"> & {
  /** Fetches envelope + grant in one query of the shard (`E2ee.itemWithGrants` on the server). */
  fetch: () => Promise<SharedItemSnapshot>;
  /** Attempts while the grant's `kc` is not the envelope's (default 3). */
  attempts?: number;
  /** Backoff before attempt n (default 50 ms · 2^(n-1)). */
  backoffMs?: (attempt: number) => number;
};

/**
 * Opens an item through a grant (docs/design/e2ee.md §5.2). When the grant's `kc` is not the envelope's, that alone
 * proves no tampering (a `rekey` may be in flight): the pair is fetched again, together, up to `attempts` times with
 * backoff; still diverging, the item is unavailable to this user (`E2eeKeyMissing`). The result is `source: "dek"`.
 */
export async function openSharedItem<T extends Record<string, unknown> = Record<string, unknown>>(o: OpenSharedItemInput): Promise<E2eeOpenedWithDek<T> & { gid: string; grantor: string }> {
  const attempts = o.attempts ?? 3;
  const backoff = o.backoffMs ?? ((n: number) => 50 * 2 ** (n - 1));
  let last: { scope: string; epoch: number; wkm: "scope-aes-gcm" | "hpke-x25519" | "hpke-x25519-mlkem768" } | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const snap = await o.fetch();
    const envelope = parseEnvelope(snap.envelope);
    last = { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm };
    const body = parseGrant(snap.grant);
    if (constantTimeEqual(body.kc, envelope.kc)) {
      const opened = await openGrant({ ...o, grant: snap.grant, item: { shard: snap.doc.shard, table: snap.doc.table, docId: snap.doc.docId } });
      try {
        const r = await openEnvelopeWithDek<T>(snap.doc, envelope, opened.dek, o.provider ? { provider: o.provider } : {});
        return { ...r, gid: opened.gid, grantor: opened.body.grantor.userId };
      } finally {
        zeroize(opened.dek);
      }
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, backoff(attempt)));
  }
  throw fail("E2eeKeyMissing", last!);
}

export type OpenLinkInput = {
  grant: SignedGrant;
  doc: E2eeDocContext;
  envelope: unknown;
  /** From the URL fragment (`parseLinkFragment(location.hash)`). */
  fragmentKey: Uint8Array;
  password?: string;
  /** Optional: the grantor's verified user chain, to also authenticate who made the link. */
  grantor?: UserChainState;
  now: number;
  scryptLimits?: ScryptLimitOverrides;
  provider?: CryptoProvider;
};

/**
 * Opens a link (`#k=`). Wrong password, wrong key, tampered wrap, tampered envelope, an envelope of another version:
 * all the same `E2eeDecryptFailed { stage: "payload" }` after the same steps (see the module comment). A caller bug
 * (a fragment key of the wrong size) is `E2eeInvalidInput`.
 */
export async function openLink<T extends Record<string, unknown> = Record<string, unknown>>(o: OpenLinkInput): Promise<E2eeOpenedWithDek<T> & { gid: string }> {
  assertBytes(o.fragmentKey, LINK_KEY_LENGTH, "link");
  const failure = () => fail("E2eeDecryptFailed", { stage: "payload" });
  let dek: Bytes | undefined;
  let wrapOk = false;
  let g: GrantBody | undefined;
  try {
    g = o.grantor ? verifyGrant(o.grant, { item: o.doc, grantor: o.grantor, now: o.now }) : parseGrant(o.grant);
    if (g.target.kind !== "link" || g.item.shard !== o.doc.shard || g.item.table !== o.doc.table || g.item.docId !== o.doc.docId) throw failure();
    if (g.expiresAt !== undefined && o.now >= g.expiresAt) throw failure();
    let passwordKey: Bytes | undefined;
    if (g.target.scrypt !== undefined) {
      // A password-protected link opened without one still derives (with an empty password): same work.
      const params = decodeScryptParams(g.target.scrypt, o.scryptLimits);
      passwordKey = await deriveScryptKey(o.password ?? "", params, o.scryptLimits ? { limits: o.scryptLimits } : {});
    }
    const aad = wrapAad(LINK_LABEL, g);
    const { encKey, commitKey } = linkKeys(o.fragmentKey, passwordKey);
    try {
      if (g.wrap.length === GCM_IV_LENGTH + COMMIT_LENGTH + DEK_LENGTH + 16) {
        const commit = hmacSha256(commitKey, concat(LINK_COMMIT_LABEL, Uint8Array.of(0), aad));
        // Commitment first, in constant time: no plaintext under a key the wrap does not commit to.
        if (constantTimeEqual(commit, g.wrap.subarray(GCM_IV_LENGTH, GCM_IV_LENGTH + COMMIT_LENGTH))) {
          try {
            dek = await aesGcmDecrypt(encKey, g.wrap.subarray(0, GCM_IV_LENGTH), g.wrap.subarray(GCM_IV_LENGTH + COMMIT_LENGTH), aad, o.provider ? { provider: o.provider } : {});
            wrapOk = dek.length === DEK_LENGTH;
          } catch {
            wrapOk = false;
          }
        }
      }
    } finally {
      zeroize(encKey, commitKey, passwordKey);
    }
  } catch {
    // Any failure up to here (format, signature, wrong password) is the payload failure below, after the same work.
    wrapOk = false;
  }
  // The payload step always runs: with the real DEK, or a random one when the wrap failed (it then fails the `kc`).
  const useDek = wrapOk && dek ? dek : randomBytes(DEK_LENGTH);
  try {
    const opened = await openEnvelopeWithDek<T>(o.doc, o.envelope, useDek, o.provider ? { provider: o.provider } : {});
    if (!wrapOk || !g) throw failure();
    const env = parseEnvelope(o.envelope);
    if (!constantTimeEqual(env.kc, g.kc)) throw failure();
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
  // Canonical: the leftover bits must be zero (one string per byte sequence).
  if ((acc & ((1 << bits) - 1)) !== 0) throw invalidInput("url", "format");
  return out.subarray(0, j) as Bytes;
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
