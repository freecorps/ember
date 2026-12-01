/**
 * Signed Tree Heads, log leaves and identity-provider assertions of Key Transparency (docs/design/e2ee.md §10).
 *
 * - Log leaf `i` (RFC 6962 leaf data): `u64(epochSeq = i) ‖ mapRoot ‖ u64(timestamp)`, so its leaf hash is
 *   `H(0x00 ‖ epochSeq ‖ mapRoot ‖ timestamp)`: one leaf per published map root, in order.
 * - STH: `(logId, treeSize, logRoot, mapRoot, timestamp)` signed by the log's key (`sign` of `crypto/ed25519.ts`,
 *   Ed25519 or hybrid, context `"ember-e2ee:v1:kt:sth"`) over `encode("ember-e2ee:v1:kt:sth", logId ‖ treeSize ‖
 *   logRoot ‖ mapRoot ‖ timestamp ‖ keyId)`. `mapRoot` must be the map root of leaf `treeSize - 1` and `timestamp`
 *   its timestamp (the witness and the client check both). Two different STHs of one log at one `treeSize` are a
 *   signed proof of equivocation.
 * - IdP assertion (`IdpAssertion` of `sigchain.ts`, carried in a user chain's `init` / `recovery_reset`): the identity
 *   provider (the app's Better Auth, after a fresh re-authentication) signs `encode("ember-e2ee:v1:kt:idp-assertion",
 *   issuer ‖ chain ‖ entity ‖ chainGen ‖ latestSeq = 1 ‖ rootKey ‖ jti ‖ exp)` with its own key; `token` is that
 *   signature. Admission (the component's append, its batch and the witness, `ktAssertionRefusal` in `core.ts`):
 *   `ts ≤ exp` with `ts` the epoch's timestamp, and `jti` never seen (witness). History (any reader, later):
 *   `genTimestamp ≤ exp`, the time the log took the generation's first entry, never the reader's clock.
 *
 * - Witness cosignature (`WitnessCosig`): a witness's signature (its own key, context `"ember-e2ee:v1:kt:cosig"`) over
 *   `encode("ember-e2ee:v1:kt:cosig", logId ‖ treeSize ‖ logRoot ‖ mapRoot ‖ sthTimestamp ‖ logKeyId ‖ witnessId ‖
 *   cosigTimestamp)`: "at `cosigTimestamp`, by my clock, this STH was the highest I admitted for the log". A client
 *   that pinned the witness's key checks it (and its age) instead of trusting the channel alone.
 * - Witness policy (`GET /policy`): with a key, the witness signs `encode("ember-e2ee:v1:kt:policy", witnessId ‖
 *   witnessKeyId ‖ the policy's fields ‖ revision ‖ issuedAt)` (context `"ember-e2ee:v1:kt:policy"`); `revision` only
 *   grows (persisted by the witness), so a relay orders two answers by it, never by its own clock.
 *
 * Client-side and pure (no Node or Cloudflare API).
 */
import { codecGuard, decodeLabeled, encodeLabeled, idFits, signatureLength, SUITES, type Kind, type SignatureKey } from "../codec.ts";
import { concat, constantTimeEqual, hex, type Bytes } from "../crypto/bytes.ts";
import { randomBytes } from "../crypto/provider.ts";
import { sign, signingPublicKey, verify, SIGNATURE_SIZES, type SignatureSuite } from "../crypto/ed25519.ts";
import { sha256 } from "../crypto/hkdf.ts";
import { invalidInput, ktUnauthenticated } from "../errors.ts";
import { signingKeyId, type IdpAssertion, type SigchainName } from "../sigchain.ts";
import type { KtWitnessPolicy } from "./core.ts";
import { merkleLeafHash } from "./merkle.ts";

const STH_LABEL = "ember-e2ee:v1:kt:sth";
const STH_CONTEXT = "ember-e2ee:v1:kt:sth";
const ASSERTION_LABEL = "ember-e2ee:v1:kt:idp-assertion";
const ASSERTION_CONTEXT = "ember-e2ee:v1:kt:idp-assertion";
const COSIG_LABEL = "ember-e2ee:v1:kt:cosig";
const COSIG_CONTEXT = "ember-e2ee:v1:kt:cosig";
const POLICY_LABEL = "ember-e2ee:v1:kt:policy";
const POLICY_CONTEXT = "ember-e2ee:v1:kt:policy";

/** The longest log id (`org:<orgId>`, `users`, `users:<userId>`), in UTF-8 bytes. */
export const MAX_LOG_ID_BYTES = 160;

const STH_BODY: Kind = {
  struct: [
    ["logId", "str"],
    ["treeSize", "u64"],
    ["logRoot", "hash"],
    ["mapRoot", "hash"],
    ["timestamp", "u64"],
    ["keyId", "hash"],
  ],
};
const ASSERTION_BODY: Kind = {
  struct: [
    ["issuer", "str"],
    ["chain", { enum: ["user", "org"] }],
    ["entity", "id"],
    ["chainGen", "u64"],
    ["latestSeq", "u64"],
    ["rootKey", "sigKey"],
    ["jti", "str"],
    ["exp", "u64"],
  ],
};

/** A Signed Tree Head as served: its fields, the log's public key and the signature. */
export type SignedSth = {
  logId: string;
  treeSize: number;
  logRoot: Bytes;
  mapRoot: Bytes;
  timestamp: number;
  logKey: SignatureKey;
  sig: Bytes;
};

/** One leaf of the log: the map root published as epoch `index`, and when. */
export type KtLogLeaf = { index: number; mapRoot: Bytes; timestamp: number };

const u64 = (n: number): Bytes => {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(n / 2 ** 32));
  dv.setUint32(4, n >>> 0);
  return b;
};
const isU64 = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isHash = (h: unknown): h is Uint8Array => h instanceof Uint8Array && h.length === 32;

/** RFC 6962 leaf data of an epoch: `u64(index) ‖ mapRoot ‖ u64(timestamp)`. */
export function ktLeafData(leaf: KtLogLeaf): Bytes {
  if (!isU64(leaf.index) || !isHash(leaf.mapRoot) || !isU64(leaf.timestamp)) throw invalidInput("sth", "format");
  return concat(u64(leaf.index), leaf.mapRoot, u64(leaf.timestamp));
}

/** The log's leaf hash of an epoch: `H(0x00 ‖ epochSeq ‖ mapRoot ‖ timestamp)`. */
export const ktLeafHash = (leaf: KtLogLeaf): Bytes => merkleLeafHash(ktLeafData(leaf));

/** Whether `id` is a log id the format carries. */
export const isLogId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && new TextEncoder().encode(id).length <= MAX_LOG_ID_BYTES;

function sthBody(s: Omit<SignedSth, "sig">): Bytes {
  if (!isLogId(s.logId) || !isU64(s.treeSize) || s.treeSize < 1 || !isHash(s.logRoot) || !isHash(s.mapRoot) || !isU64(s.timestamp)) throw invalidInput("sth", "format");
  return codecGuard(
    () => encodeLabeled(STH_LABEL, STH_BODY, { logId: s.logId, treeSize: s.treeSize, logRoot: s.logRoot, mapRoot: s.mapRoot, timestamp: s.timestamp, keyId: signingKeyId(s.logKey) }),
    () => invalidInput("sth", "format"),
  );
}

/** Signs an STH with the log's key (server side: the log in `e2eeComponent`, or a test's log). */
export function signSth(fields: { logId: string; treeSize: number; logRoot: Uint8Array; mapRoot: Uint8Array; timestamp: number }, key: { suite: SignatureSuite; secretKey: Uint8Array }): SignedSth {
  const logKey: SignatureKey = { suite: key.suite, publicKey: signingPublicKey(key.suite, key.secretKey) };
  const unsigned = { logId: fields.logId, treeSize: fields.treeSize, logRoot: new Uint8Array(fields.logRoot) as Bytes, mapRoot: new Uint8Array(fields.mapRoot) as Bytes, timestamp: fields.timestamp, logKey };
  return { ...unsigned, sig: sign(key.suite, key.secretKey, STH_CONTEXT, sthBody(unsigned)) };
}

/** Whether `s` is a well-formed STH (shape only). */
export function isSignedSth(s: unknown): s is SignedSth {
  if (typeof s !== "object" || s === null) return false;
  const x = s as Record<string, unknown>;
  const k = x.logKey as { suite?: unknown; publicKey?: unknown } | undefined;
  if (typeof k !== "object" || k === null || !(SUITES as readonly unknown[]).includes(k.suite) || !(k.publicKey instanceof Uint8Array)) return false;
  const suite = k.suite as SignatureSuite;
  return (
    isLogId(x.logId) &&
    isU64(x.treeSize) &&
    (x.treeSize as number) >= 1 &&
    isHash(x.logRoot) &&
    isHash(x.mapRoot) &&
    isU64(x.timestamp) &&
    k.publicKey.length === SIGNATURE_SIZES[suite].publicKey &&
    x.sig instanceof Uint8Array &&
    x.sig.length === signatureLength(suite)
  );
}

/** Whether `s` is well-formed and signed by its `logKey` (who that key is, the caller checks: pin or witness). */
export function verifySthSignature(s: SignedSth): boolean {
  if (!isSignedSth(s)) return false;
  try {
    return verify(s.logKey.suite, s.logKey.publicKey, STH_CONTEXT, sthBody(s), s.sig);
  } catch {
    return false;
  }
}

/** Whether two STHs are the same signed statement (same fields and key; the signature may differ if randomized). */
export function sameSth(a: SignedSth, b: SignedSth): boolean {
  return (
    a.logId === b.logId &&
    a.treeSize === b.treeSize &&
    a.timestamp === b.timestamp &&
    constantTimeEqual(a.logRoot, b.logRoot) &&
    constantTimeEqual(a.mapRoot, b.mapRoot) &&
    sameKey(a.logKey, b.logKey)
  );
}

/** Whether `k` has the shape of a signature key (a known suite, public-key bytes); `sameKey` assumes it. */
const isKeyShape = (k: unknown): k is SignatureKey => typeof k === "object" && k !== null && isSuite((k as { suite?: unknown }).suite) && (k as { publicKey?: unknown }).publicKey instanceof Uint8Array;
export const sameKey = (a: SignatureKey, b: SignatureKey): boolean => a.suite === b.suite && a.publicKey.length === b.publicKey.length && constantTimeEqual(a.publicKey, b.publicKey);

/** A copy of an STH (fresh byte arrays). */
export const copySth = (s: SignedSth): SignedSth => ({
  logId: s.logId,
  treeSize: s.treeSize,
  logRoot: new Uint8Array(s.logRoot) as Bytes,
  mapRoot: new Uint8Array(s.mapRoot) as Bytes,
  timestamp: s.timestamp,
  logKey: { suite: s.logKey.suite, publicKey: new Uint8Array(s.logKey.publicKey) },
  sig: new Uint8Array(s.sig) as Bytes,
});

// ------------------------------------------------------------------------------------------ IdP assertions

/** What an assertion binds (docs/design/e2ee.md §10): the entity, its generation, `latestSeq = 1` and the root key. */
export type IdpAssertionBinding = { chain: SigchainName; entity: string; chainGen: number; rootKey: SignatureKey };

/** The identity providers whose assertions a verifier accepts, by `issuer`. */
export type IdpKeys = Readonly<Record<string, SignatureKey>>;

function assertionBody(issuer: string, b: IdpAssertionBinding, jti: string, exp: number): Bytes {
  return codecGuard(
    () => encodeLabeled(ASSERTION_LABEL, ASSERTION_BODY, { issuer, chain: b.chain, entity: b.entity, chainGen: b.chainGen, latestSeq: 1, rootKey: b.rootKey, jti, exp }),
    () => invalidInput("assertion", "format"),
  );
}

/**
 * Issues an assertion (the identity provider's side: an app action, right after a fresh re-authentication, with the
 * IdP's secret key from the environment). The `jti` is generated here (128 random bits): an issuer never hands two
 * generations the same one (the witness's set of `jti`s is global, a repeat would be a replay). `exp`: a short validity
 * (minutes), in ms.
 */
export function issueIdpAssertion(o: IdpAssertionBinding & { issuer: string; exp: number; key: { suite: SignatureSuite; secretKey: Uint8Array } }): IdpAssertion {
  return issueIdpAssertionWithJti({ ...o, jti: hex(randomBytes(16)) });
}

/** `issueIdpAssertion` with a given `jti` (internal: tests of a misbehaving issuer). Not exported from an entry point. */
export function issueIdpAssertionWithJti(o: IdpAssertionBinding & { issuer: string; jti: string; exp: number; key: { suite: SignatureSuite; secretKey: Uint8Array } }): IdpAssertion {
  if (typeof o.issuer !== "string" || o.issuer.length === 0 || typeof o.jti !== "string" || o.jti.length === 0 || !isU64(o.exp) || !idFits(o.entity) || !isU64(o.chainGen) || o.chainGen < 1) throw invalidInput("assertion", "format");
  const body = assertionBody(o.issuer, o, o.jti, o.exp);
  return { issuer: o.issuer, jti: o.jti, exp: o.exp, token: sign(o.key.suite, o.key.secretKey, ASSERTION_CONTEXT, body) };
}

/**
 * Checks an assertion's signature (by the key of its `issuer` in `keys`) and its binding to exactly
 * `(chain, entity, chainGen, latestSeq = 1, rootKey)`. Time is the caller's rule (admission: the epoch's `ts ≤ exp`; history:
 * `genTimestamp ≤ exp`). Throws `KtUnauthenticatedHeadError { reason: "assertion" }`.
 */
export function verifyIdpAssertion(a: IdpAssertion | undefined, binding: IdpAssertionBinding, keys: IdpKeys): void {
  const bad = () => ktUnauthenticated("assertion");
  if (typeof a !== "object" || a === null || typeof a.issuer !== "string" || typeof a.jti !== "string" || !isU64(a.exp) || !(a.token instanceof Uint8Array)) throw bad();
  if (!Object.prototype.hasOwnProperty.call(keys, a.issuer)) throw bad();
  const key = keys[a.issuer]!;
  if (a.token.length !== signatureLength(key.suite)) throw bad();
  let ok = false;
  try {
    ok = verify(key.suite, key.publicKey, ASSERTION_CONTEXT, assertionBody(a.issuer, binding, a.jti, a.exp), a.token);
  } catch {
    ok = false;
  }
  if (!ok) throw bad();
}

// ------------------------------------------------------------------------------------------ the log pin

/**
 * What a client persists per log after a verification (like the sigchain pin): the last STH it accepted. The next
 * STH must be at least as large and consistent with it, and signed by the same key.
 */
export type KtLogPin = { logId: string; sth: SignedSth };

/** A pin as plain JSON (hex bytes) for local storage, and back. */
export function ktPinToJSON(pin: KtLogPin): Record<string, unknown> {
  const s = pin.sth;
  const h = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return { logId: pin.logId, sth: { logId: s.logId, treeSize: s.treeSize, logRoot: h(s.logRoot), mapRoot: h(s.mapRoot), timestamp: s.timestamp, logKey: { suite: s.logKey.suite, publicKey: h(s.logKey.publicKey) }, sig: h(s.sig) } };
}

export function ktPinFromJSON(x: unknown): KtLogPin {
  const bad = () => invalidInput("pin", "format");
  const unhex = (v: unknown): Bytes => {
    if (typeof v !== "string" || v.length % 2 !== 0 || !/^[0-9a-f]*$/.test(v)) throw bad();
    const out = new Uint8Array(v.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(v.slice(2 * i, 2 * i + 2), 16);
    return out;
  };
  if (typeof x !== "object" || x === null) throw bad();
  const o = x as { logId?: unknown; sth?: Record<string, unknown> };
  const s = o.sth;
  if (typeof s !== "object" || s === null) throw bad();
  const k = s.logKey as { suite?: unknown; publicKey?: unknown } | undefined;
  if (typeof k !== "object" || k === null) throw bad();
  const sth = { logId: s.logId, treeSize: s.treeSize, logRoot: unhex(s.logRoot), mapRoot: unhex(s.mapRoot), timestamp: s.timestamp, logKey: { suite: k.suite, publicKey: unhex(k.publicKey) }, sig: unhex(s.sig) };
  // A pin is the anchor the next verification compares against: a stored one that does not verify is not loaded.
  if (!isSignedSth(sth) || o.logId !== sth.logId || !verifySthSignature(sth)) throw bad();
  return { logId: sth.logId, sth };
}

/** Parses the log key's suite strictly (re-exported for decoders). */
export const isSuite = (s: unknown): s is SignatureSuite => (SUITES as readonly unknown[]).includes(s);

/** Decodes an STH body (tests: the encoding is canonical). */
export const decodeSthBody = (b: Uint8Array): unknown => decodeLabeled(STH_LABEL, STH_BODY, b);

// ------------------------------------------------------------------------------------------ witness cosignatures

/** How old a witness's cosignature a client takes by default (`httpWitness({ maxCosigAgeMs })`, `cosigMaxAgeMs`): 10 minutes. */
export const KT_COSIG_MAX_AGE_MS = 10 * 60_000;
/** How far ahead of the verifier's clock a cosignature's `timestamp` may be (`verifyWitnessCosig`'s default `maxSkewMs`). */
export const KT_COSIG_MAX_SKEW_MS = 5 * 60_000;

/** The longest witness id, in UTF-8 bytes (an id is a label the install and its clients agree on, like `"w1"`). */
export const MAX_WITNESS_ID_BYTES = 64;
/** Whether `id` is a witness id the format carries (non-empty, at most `MAX_WITNESS_ID_BYTES`). */
export const isWitnessId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && new TextEncoder().encode(id).length <= MAX_WITNESS_ID_BYTES;

/**
 * A witness's cosignature of an STH (see the module comment): who (`witnessId`, its public `key`), when (`timestamp`,
 * the witness's clock, ms) and the signature. It vouches for exactly one STH: the one whose fields it binds.
 */
export type WitnessCosig = { witnessId: string; key: SignatureKey; timestamp: number; sig: Uint8Array };

const COSIG_BODY: Kind = {
  struct: [
    ["logId", "str"],
    ["treeSize", "u64"],
    ["logRoot", "hash"],
    ["mapRoot", "hash"],
    ["sthTimestamp", "u64"],
    ["logKeyId", "hash"],
    ["witnessId", "str"],
    ["cosigTimestamp", "u64"],
  ],
};

function cosigBody(s: SignedSth, witnessId: string, timestamp: number): Bytes {
  if (!isSignedSth(s) || !isWitnessId(witnessId) || !isU64(timestamp)) throw invalidInput("sth", "format");
  return codecGuard(
    () => encodeLabeled(COSIG_LABEL, COSIG_BODY, { logId: s.logId, treeSize: s.treeSize, logRoot: s.logRoot, mapRoot: s.mapRoot, sthTimestamp: s.timestamp, logKeyId: signingKeyId(s.logKey), witnessId, cosigTimestamp: timestamp }),
    () => invalidInput("sth", "format"),
  );
}

/** Cosigns an STH (the witness's side: `createReferenceWitness({ witnessKey })` does it on admission and on read). */
export function signWitnessCosig(sth: SignedSth, o: { witnessId: string; key: { suite: SignatureSuite; secretKey: Uint8Array }; timestamp: number }): WitnessCosig {
  const key: SignatureKey = { suite: o.key.suite, publicKey: signingPublicKey(o.key.suite, o.key.secretKey) };
  return { witnessId: o.witnessId, key, timestamp: o.timestamp, sig: sign(o.key.suite, o.key.secretKey, COSIG_CONTEXT, cosigBody(sth, o.witnessId, o.timestamp)) };
}

/** Whether `c` is a well-formed cosignature (shape only). */
export function isWitnessCosig(c: unknown): c is WitnessCosig {
  if (typeof c !== "object" || c === null) return false;
  const x = c as Record<string, unknown>;
  const k = x.key as { suite?: unknown; publicKey?: unknown } | undefined;
  if (typeof k !== "object" || k === null || !isSuite(k.suite) || !(k.publicKey instanceof Uint8Array) || k.publicKey.length !== SIGNATURE_SIZES[k.suite].publicKey) return false;
  return isWitnessId(x.witnessId) && isU64(x.timestamp) && x.sig instanceof Uint8Array && x.sig.length === signatureLength(k.suite);
}

/**
 * Whether `cosig` is a valid cosignature of exactly `sth`: signed by `pinned` (the witness's key the caller pinned; the
 * cosig's own `key` must be it), by `witnessId` when given, and, with `now`, at most `maxAgeMs` old and at most
 * `maxSkewMs` ahead (default 5 minutes). Never throws.
 */
export function verifyWitnessCosig(sth: SignedSth, cosig: unknown, pinned: SignatureKey, o: { witnessId?: string; now?: number; maxAgeMs?: number; maxSkewMs?: number } = {}): cosig is WitnessCosig {
  if (!isWitnessCosig(cosig) || !isSignedSth(sth) || !isKeyShape(pinned) || !sameKey(cosig.key, pinned)) return false;
  if (o.witnessId !== undefined && cosig.witnessId !== o.witnessId) return false;
  if (o.now !== undefined) {
    if (cosig.timestamp > o.now + (o.maxSkewMs ?? KT_COSIG_MAX_SKEW_MS)) return false;
    if (o.maxAgeMs !== undefined && o.now - cosig.timestamp > o.maxAgeMs) return false;
  }
  try {
    return verify(pinned.suite, pinned.publicKey, COSIG_CONTEXT, cosigBody(sth, cosig.witnessId, cosig.timestamp), cosig.sig);
  } catch {
    return false;
  }
}

/** A copy of a cosignature (fresh byte arrays). */
export const copyCosig = (c: WitnessCosig): WitnessCosig => ({ witnessId: c.witnessId, key: { suite: c.key.suite, publicKey: new Uint8Array(c.key.publicKey) }, timestamp: c.timestamp, sig: new Uint8Array(c.sig) });

// ------------------------------------------------------------------------------------------ signed witness policy

/** A witness's policy as `GET /policy` serves it: signed when the witness has a key (`witnessKey`, `sig`). */
export type KtSignedPolicy = { policy: KtWitnessPolicy; witnessId?: string; witnessKey?: SignatureKey; sig?: Uint8Array };

const OPT_U64 = { opt: "u64" } as const;
const POLICY_BODY: Kind = {
  struct: [
    ["witnessId", { opt: "str" }],
    ["witnessKeyId", { opt: "hash" }],
    ["directoryMode", { enum: ["replicated", "sharded"] }],
    ["requireInitAssertion", "bool"],
    ["orgResetWithoutQuorum", "bool"],
    ["idpKeyIds", { list: { struct: [["issuer", "str"], ["keyId", "hash"]] } }],
    ["legacyUntil", OPT_U64],
    ["costPerSubmission", OPT_U64],
    ["maxBodyBytes", OPT_U64],
    ["epochsPerSubmission", OPT_U64],
    ["updatesPerEpoch", OPT_U64],
    ["linksPerUpdate", OPT_U64],
    ["revision", "u64"],
    ["issuedAt", OPT_U64],
  ],
};

const unhex32 = (h: string): Bytes => {
  if (!/^[0-9a-f]{64}$/.test(h)) throw invalidInput("witness", "format");
  return Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16)) as Bytes;
};

/** The canonical bytes of a policy (and who publishes it), `revision` and `issuedAt` included unless `forHash`. */
function policyBody(p: KtWitnessPolicy, witnessId: string | undefined, witnessKey: SignatureKey | undefined, forHash: boolean): Bytes {
  if (typeof p !== "object" || p === null || typeof p.idpKeyIds !== "object" || p.idpKeyIds === null) throw invalidInput("witness", "format");
  const idpKeyIds = Object.keys(p.idpKeyIds)
    .sort()
    .map((issuer) => ({ issuer, keyId: unhex32(String(p.idpKeyIds[issuer])) }));
  const num = (n: number | null | undefined) => (n === null || n === undefined ? undefined : n);
  return codecGuard(
    () =>
      encodeLabeled(POLICY_LABEL, POLICY_BODY, {
        witnessId,
        witnessKeyId: witnessKey ? signingKeyId(witnessKey) : undefined,
        directoryMode: p.directoryMode,
        requireInitAssertion: p.requireInitAssertion,
        orgResetWithoutQuorum: p.orgResetWithoutQuorum,
        idpKeyIds,
        legacyUntil: num(p.legacyUntil),
        costPerSubmission: num(p.costPerSubmission),
        maxBodyBytes: num(p.maxBodyBytes),
        epochsPerSubmission: num(p.epochsPerSubmission),
        updatesPerEpoch: num(p.updatesPerEpoch),
        linksPerUpdate: num(p.linksPerUpdate),
        revision: forHash ? 0 : p.revision,
        issuedAt: forHash ? undefined : num(p.issuedAt),
      }),
    () => invalidInput("witness", "format"),
  );
}

/** The hash of what a policy STATES (its `revision` and `issuedAt` aside): a witness bumps `revision` when it changes. */
export const ktPolicyHash = (p: KtWitnessPolicy, witnessId?: string, witnessKey?: SignatureKey): string => hex(sha256(policyBody(p, witnessId, witnessKey, true)));

/** Signs a policy with the witness's key (the witness's side). */
export function signKtPolicy(policy: KtWitnessPolicy, o: { witnessId?: string; key: { suite: SignatureSuite; secretKey: Uint8Array } }): KtSignedPolicy {
  const witnessKey: SignatureKey = { suite: o.key.suite, publicKey: signingPublicKey(o.key.suite, o.key.secretKey) };
  const sig = sign(o.key.suite, o.key.secretKey, POLICY_CONTEXT, policyBody(policy, o.witnessId, witnessKey, false));
  return { policy, ...(o.witnessId !== undefined ? { witnessId: o.witnessId } : {}), witnessKey, sig };
}

/**
 * Whether a served policy is signed by `pinned` (its `witnessKey` must be it) and, with `witnessId`, published under
 * that id. Never throws.
 */
export function verifyKtPolicy(sp: KtSignedPolicy, pinned: SignatureKey, o: { witnessId?: string } = {}): boolean {
  if (typeof sp !== "object" || sp === null || !(sp.sig instanceof Uint8Array) || !isKeyShape(sp.witnessKey) || !isKeyShape(pinned) || !sameKey(sp.witnessKey, pinned)) return false;
  if (o.witnessId !== undefined && sp.witnessId !== o.witnessId) return false;
  if (sp.witnessId !== undefined && !isWitnessId(sp.witnessId)) return false;
  try {
    if (sp.sig.length !== signatureLength(pinned.suite)) return false;
    return verify(pinned.suite, pinned.publicKey, POLICY_CONTEXT, policyBody(sp.policy, sp.witnessId, pinned, false), sp.sig);
  } catch {
    return false;
  }
}
