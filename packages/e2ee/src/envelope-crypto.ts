/**
 * Sealing and opening `E2eeEnvelope`s (docs/design/e2ee.md §3.2).
 *
 * Payload: a fresh 256-bit DEK per seal and a random 96-bit IV. From the DEK, HKDF-SHA256 (empty salt) derives two
 * keys with distinct labels: `encKey` ("ember-e2ee:v1:payload-key") encrypts the canonical JSON of the covered fields
 * (`encodeJsonStable`: tagged Ember JSON with sorted keys) with AES-256-GCM under AAD = `encodeAad(ctx,
 * "ember-e2ee:v1")` (the real `docId`); `commitKey` ("ember-e2ee:v1:commit-key") makes the key commitment
 * `kc = HMAC-SHA256(commitKey, "ember-e2ee:v1:commit" || 0x00 || AAD)`. Opening recomputes `kc` and compares it in
 * constant time BEFORE decrypting: AES-GCM is not key-committing, `kc` is, so an envelope opens to one plaintext only
 * whatever DEK a grant, a vault or a wrapping key yields. The DEK encrypts exactly one message, so no (key, IV) pair
 * can repeat.
 *
 * Wrapped DEK (`wk`), authenticated with its own label AND the payload it belongs to:
 * `AAD_wk = encodeAad(ctx, "ember-e2ee:v1:wk", SHA-256(iv || ct || kc))`, which is the same components under the `wk`
 * label, then `0x00` and the 32-byte digest (`encodeAad` appends both; `iv` and `kc` have fixed sizes, so
 * `iv || ct || kc` is unambiguous). `wk` is computed last, over the finished `iv`, `ct` and `kc`. All three are public,
 * so `wrapDek` can wrap the same DEK again, but only for the SAME `(scope, epoch, wkm)`: the payload's AAD and `kc`
 * bind all three, so a `wk` made for another epoch or mode unwraps and then fails the payload (stage `payload`). That
 * covers replacing the wrapping key of one epoch (a Scope Key re-issued for the same epoch); an epoch rotation, an
 * `upgrade-pq` or any change of `wkm` seals again under a NEW DEK (decrypt, then `sealEnvelope`).
 * - `scope-aes-gcm`: salt = 32 random bytes; key || iv = HKDF-SHA256(ikm = scopeKey, salt, info =
 *   "ember-e2ee:v1:wk:scope-aes-gcm", 44); `wk = salt || AES-256-GCM(key, iv, DEK)`. A fresh key per wrap: no IV
 *   budget per scope key, and the scope key itself never encrypts anything here.
 * - `hpke-x25519` / `hpke-x25519-mlkem768`: HPKE base mode (`HPKE_CLASSIC` / `HPKE_PQ_HYBRID`) to the scope's
 *   public key with info = "ember-e2ee:v1:wk:" || wkm; `wk = enc || ct`.
 *
 * Moving `_e2ee` (or only `wk`) to another document, or changing any of shard, table, docId, scope, epoch, wkm or
 * files, fails a GCM tag or the commitment. Changing `iv`, `ct` or `kc` fails `wk` (stage `wk`) even for someone who
 * recomputes a valid `kc` and `ct` under the same DEK.
 *
 * Sender authentication: a `scope-aes-gcm` envelope opened by `openEnvelope` proves its writer held the Scope Key,
 * for the payload and everything its AAD binds (shard, table, docId, scope, epoch, wkm, files; NOT `gid` nor `fv`,
 * which are unauthenticated routing hints): holding only the DEK (a grantee, a `#k=` link, a File DEK, the server
 * colluding with one) is not enough to rewrite `iv` / `ct` / `kc`, because `wk` authenticates their digest under the
 * Scope Key. An
 * `hpke-*` envelope (zero-access) proves NOTHING about its writer: anyone holding the scope's PUBLIC key, the server
 * included, can seal one (the digest binds `wk` to its payload, but anyone can make a new `wk`). So `openEnvelope`
 * accepts only `scope-aes-gcm` unless the caller lists the modes it expects (`expect.wkm`), and returns the mode it
 * opened. `openEnvelopeWithDek` checks no `wk` at all: its result says `source: "dek"` and no `wkm`, and it proves
 * nothing about who wrote the payload: anyone holding that DEK can write one that opens. A signed grant (PR 3)
 * authenticates how the caller obtained the DEK, not the writer of a payload under it.
 */
import { areBodyNames } from "@freecorps/ember-server";
import { decodeJson, encodeJsonStable, v, type FileId } from "@freecorps/ember-values";
import { E2EE_ALG, E2EE_LIMITS, E2EE_WK_LENGTH, E2EE_WKMS, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { assertAnyBytes, assertBytes, decryptFailed, fail, guard, guardAsync, guardRead, invalidAad, invalidEnvelope, invalidInput, unsupported, type DecryptFailedInfo } from "./errors.ts";
import { AAD_LABEL_PAYLOAD, AAD_LABEL_WK, assertCanonicalFiles, canonicalFiles, encodeAad, type AadContext } from "./crypto/aad.ts";
import { aesGcmDecrypt, aesGcmEncrypt, AES_256_KEY_LENGTH, generateAesKey, GCM_IV_LENGTH, GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, copy, fromUtf8, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf, hkdfExpand, hkdfExtract, hmacSha256, sha256 } from "./crypto/hkdf.ts";
import { HPKE_CLASSIC, HPKE_PQ_HYBRID, hpkeOpen, hpkeSeal, type HpkeSuite } from "./crypto/hpke.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";

/** Where the envelope lives: bound in the AAD. `docId` is the real `_id` of the destination document. */
export type E2eeDocContext = { shard: string; table: string; docId: string };

/** The key that wraps the DEK when sealing. */
export type E2eeSealKey =
  | { wkm: "scope-aes-gcm"; scopeKey: Uint8Array }
  | { wkm: "hpke-x25519"; publicKey: Uint8Array }
  | { wkm: "hpke-x25519-mlkem768"; publicKey: Uint8Array };

/** The key that unwraps it when opening. */
export type E2eeOpenKey =
  | { wkm: "scope-aes-gcm"; scopeKey: Uint8Array }
  | { wkm: "hpke-x25519"; secretKey: Uint8Array }
  | { wkm: "hpke-x25519-mlkem768"; secretKey: Uint8Array };

/** What a key resolver is asked for: the envelope's (authenticated) key coordinates. */
export type E2eeKeyRef = { scope: string; epoch: number; wkm: E2eeWkm };
export type E2eeKeyResolver = (ref: E2eeKeyRef) => E2eeOpenKey | undefined | Promise<E2eeOpenKey | undefined>;

/**
 * The payload `wk` is bound to (`AAD_wk` ends with `SHA-256(iv || ct || kc)`). An `E2eeEnvelope` is one, so a rewrap
 * (same `scope`, `epoch` and `wkm`) passes the envelope it rewraps.
 */
export type E2eePayloadRef = { iv: Uint8Array; ct: Uint8Array; kc: Uint8Array };

export const DEK_LENGTH = AES_256_KEY_LENGTH;
const SCOPE_KEY_LENGTH = 32;
const WK_SALT_LENGTH = 32;
const KC_LENGTH = 32;
const WK_INFO_PREFIX = "ember-e2ee:v1:wk:";
const PAYLOAD_KEY_INFO = "ember-e2ee:v1:payload-key";
const COMMIT_KEY_INFO = "ember-e2ee:v1:commit-key";
const COMMIT_LABEL = "ember-e2ee:v1:commit";

const hpkeSuite = (wkm: "hpke-x25519" | "hpke-x25519-mlkem768"): HpkeSuite => (wkm === "hpke-x25519" ? HPKE_CLASSIC : HPKE_PQ_HYBRID);
const providerOption = (provider: CryptoProvider | undefined): { provider?: CryptoProvider } => (provider ? { provider } : {});

function assertWkm(wkm: unknown): asserts wkm is E2eeWkm {
  if (!(E2EE_WKMS as readonly unknown[]).includes(wkm)) throw unsupported("wkm");
}

function info(ctx: AadContext, stage: "wk" | "payload"): DecryptFailedInfo {
  return { stage, scope: ctx.scope, epoch: ctx.epoch, table: ctx.table, wkm: ctx.wkm };
}

/** Reads `doc` once into a plain object (the AAD and every later step use these values). */
function docOf(doc: unknown): E2eeDocContext {
  if (typeof doc !== "object" || doc === null) throw invalidInput("envelope", "type");
  return guardRead(
    () => {
      const d = doc as Record<string, unknown>;
      return { shard: d.shard, table: d.table, docId: d.docId } as E2eeDocContext;
    },
    () => invalidInput("envelope", "type"),
  );
}

/** Reads an `AadContext` once into a plain object (`files` copied). */
function ctxOf(ctx: unknown): AadContext {
  if (typeof ctx !== "object" || ctx === null) throw invalidAad("shard", "type");
  return guardRead(
    () => {
      const c = ctx as Record<string, unknown>;
      const files = c.files;
      return { shard: c.shard, table: c.table, docId: c.docId, scope: c.scope, epoch: c.epoch, wkm: c.wkm, files: Array.isArray(files) ? Array.from(files) : files } as AadContext;
    },
    () => invalidAad("shard", "type"),
  );
}

/** A key read once: its mode and its bytes, copied (zeroize `bytes` when done). */
type KeySnapshot = { wkm: E2eeWkm; bytes: Bytes };

/**
 * Reads `key` once (`wkm`, then the one byte field its mode uses) and copies the bytes. Any failure while reading (a
 * getter or proxy trap that throws, whatever it throws, one of this package's errors included) becomes `fallback()`:
 * a key that cannot be read is a missing key, and the caller's error (which could quote anything) is never kept.
 * With `mode`, a key of any other mode is `fallback()` too. The bytes read are then validated as usual.
 */
function keyOf(key: unknown, side: "seal" | "open", fallback: () => Error, mode?: E2eeWkm): KeySnapshot {
  if (typeof key !== "object" || key === null) throw invalidInput("key", "type");
  const raw = guardRead(
    () => {
      const k = key as Record<string, unknown>;
      const wkm = k.wkm;
      const field = wkm === "scope-aes-gcm" ? "scopeKey" : side === "seal" ? "publicKey" : "secretKey";
      return { wkm, bytes: k[field] };
    },
    fallback,
  );
  if (mode !== undefined && raw.wkm !== mode) throw fallback();
  assertWkm(raw.wkm);
  const wkm = raw.wkm;
  if (wkm === "scope-aes-gcm") assertBytes(raw.bytes, SCOPE_KEY_LENGTH, "scopeKey");
  else if (side === "seal") assertBytes(raw.bytes, hpkeSuite(wkm).kem.nPk, "publicKey");
  else assertBytes(raw.bytes, hpkeSuite(wkm).kem.nSk, "secretKey");
  return { wkm, bytes: copy(raw.bytes) };
}

/** Reads a payload reference once, checks its sizes and returns `SHA-256(iv || ct || kc)`. */
function payloadDigestOf(payload: unknown): Bytes {
  if (typeof payload !== "object" || payload === null) throw invalidInput("envelope", "type");
  const p = guardRead(
    () => {
      const o = payload as Record<string, unknown>;
      return { iv: o.iv, ct: o.ct, kc: o.kc };
    },
    () => invalidInput("envelope", "type"),
  );
  assertBytes(p.iv, GCM_IV_LENGTH, "iv");
  assertAnyBytes(p.ct, "ciphertext");
  if (p.ct.length < GCM_TAG_LENGTH || p.ct.length > E2EE_LIMITS.ct) throw invalidInput("ciphertext", "length");
  assertBytes(p.kc, KC_LENGTH, "envelope");
  return payloadDigest(p.iv, p.ct, p.kc);
}

/** `options.provider`, read once (a getter that throws is `E2eeInvalidInput`). */
function providerOf(options: unknown): CryptoProvider | undefined {
  if (options === undefined) return undefined;
  if (typeof options !== "object" || options === null) throw invalidInput("envelope", "type");
  return guardRead(() => (options as { provider?: CryptoProvider }).provider, () => invalidInput("envelope", "type"));
}

/** `SHA-256(iv || ct || kc)`: the payload digest that ends `AAD_wk`. */
const payloadDigest = (iv: Uint8Array, ct: Uint8Array, kc: Uint8Array): Bytes => sha256(concat(iv, ct, kc));

// ------------------------------------------------------------------------------------------- DEK wrapping

/** The wrap itself, on snapshots (`ctx` validated by the caller's `encodeAad`, `key` by `keyOf`). */
async function wrapWith(ctx: AadContext, digest: Uint8Array, dek: Uint8Array, key: KeySnapshot, provider: CryptoProvider | undefined): Promise<Bytes> {
  const aad = encodeAad(ctx, AAD_LABEL_WK, digest);
  const p = providerOption(provider);
  if (key.wkm === "scope-aes-gcm") {
    const salt = randomBytes(WK_SALT_LENGTH);
    const okm = hkdf(key.bytes, salt, utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      const ct = await aesGcmEncrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), dek, aad, p);
      return concat(salt, ct);
    } finally {
      zeroize(okm);
    }
  }
  // Only the provider is passed through: info, aad and the KEM randomness are never the caller's.
  const { enc, ct } = await hpkeSeal(hpkeSuite(key.wkm), key.bytes, dek, { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...p });
  return concat(enc, ct);
}

/** The unwrap itself, on snapshots. Throws `E2eeDecryptFailed` (stage `wk`) when anything does not match. */
async function unwrapWith(ctx: AadContext, digest: Uint8Array, wk: Uint8Array, key: KeySnapshot, provider: CryptoProvider | undefined): Promise<Bytes> {
  const aad = encodeAad(ctx, AAD_LABEL_WK, digest);
  const p = providerOption(provider);
  let dek: Bytes;
  if (key.wkm === "scope-aes-gcm") {
    const okm = hkdf(key.bytes, wk.subarray(0, WK_SALT_LENGTH), utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      dek = await aesGcmDecrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), wk.subarray(WK_SALT_LENGTH), aad, p).catch(() => {
        throw decryptFailed(info(ctx, "wk"));
      });
    } finally {
      zeroize(okm);
    }
  } else {
    const suite = hpkeSuite(key.wkm);
    dek = await hpkeOpen(suite, key.bytes, wk.subarray(0, suite.kem.nEnc), wk.subarray(suite.kem.nEnc), { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...p }).catch(() => {
      throw decryptFailed(info(ctx, "wk"));
    });
  }
  if (dek.length !== DEK_LENGTH) {
    zeroize(dek);
    throw decryptFailed(info(ctx, "wk"));
  }
  return dek;
}

/**
 * Wraps a 32-byte DEK for `ctx` and the payload it encrypts (`iv`, `ct`, `kc`: see the module comment for the exact
 * construction). Rewrapping an existing envelope passes it as `payload`, with the SAME `(scope, epoch, wkm)` it was
 * sealed under: its AAD and `kc` bind all three, so a `wk` for another epoch or mode fails the payload on open. An
 * epoch rotation or a change of mode (`upgrade-pq`) seals again under a new DEK instead.
 */
export async function wrapDek(ctx: AadContext, payload: E2eePayloadRef, dek: Uint8Array, key: E2eeSealKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  const c = ctxOf(ctx);
  encodeAad(c, AAD_LABEL_PAYLOAD);
  const digest = payloadDigestOf(payload);
  assertBytes(dek, DEK_LENGTH, "dek");
  const provider = providerOf(options);
  const k = keyOf(key, "seal", () => invalidInput("key", "type"));
  const d = copy(dek);
  try {
    if (k.wkm !== c.wkm) throw invalidInput("key", "mismatch");
    return await wrapWith(c, digest, d, k, provider);
  } finally {
    zeroize(k.bytes, d);
  }
}

/**
 * Unwraps the DEK of an envelope's `wk` for `ctx`. `envelope` gives `wk` and the payload it is bound to (`iv`, `ct`,
 * `kc`). Throws `E2eeDecryptFailed` (stage `wk`) when anything does not match, the payload included.
 */
export async function unwrapDek(ctx: AadContext, envelope: E2eePayloadRef & { wk: Uint8Array }, key: E2eeOpenKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  const c = ctxOf(ctx);
  encodeAad(c, AAD_LABEL_PAYLOAD);
  const digest = payloadDigestOf(envelope);
  const wk = guardRead(() => (envelope as { wk: unknown }).wk, () => invalidInput("envelope", "type"));
  const provider = providerOf(options);
  const k = keyOf(key, "open", () => invalidInput("key", "type"));
  let w: Bytes | undefined;
  try {
    if (k.wkm !== c.wkm) throw invalidInput("key", "mismatch");
    assertBytes(wk, E2EE_WK_LENGTH[c.wkm], "wk");
    w = copy(wk);
    return await unwrapWith(c, digest, w, k, provider);
  } finally {
    // `wk` is ciphertext, but every copy this module makes is cleared all the same.
    zeroize(k.bytes, w);
  }
}

// ------------------------------------------------------------------------------------------- payload

/** `encKey` and `commitKey` of a DEK (HKDF-SHA256, empty salt, distinct labels). Zeroize both when done. */
function payloadKeys(dek: Uint8Array): { encKey: Bytes; commitKey: Bytes } {
  const prk = hkdfExtract(undefined, dek);
  try {
    return { encKey: hkdfExpand(prk, utf8(PAYLOAD_KEY_INFO), AES_256_KEY_LENGTH), commitKey: hkdfExpand(prk, utf8(COMMIT_KEY_INFO), 32) };
  } finally {
    zeroize(prk);
  }
}

/** `kc = HMAC-SHA256(commitKey, "ember-e2ee:v1:commit" || 0x00 || AAD)`. */
const commitment = (commitKey: Uint8Array, aad: Uint8Array): Bytes => hmacSha256(commitKey, concat(utf8(COMMIT_LABEL), Uint8Array.of(0), aad));

/** Keys no payload may hold: system fields (`_id`, `_creationTime`, `_e2ee`, `__proto__`…) and prototype names. */
const isReservedKey = (k: string): boolean => k.startsWith("_") || k === "constructor" || k === "prototype";

const EMBER_VALUE = v.any();

/**
 * Copies a value once (plain objects and arrays rebuilt, every property read once), refusing `$`-prefixed field
 * names at any depth: the encoder writes Ember's tags as `{"$bytes": …}` / `{"$int64": …}` / `{"$float": …}`, so a
 * user key spelled like one would come back as another type on open. Anything that is not a plain object, an array
 * or a leaf is kept as is for the validator to refuse.
 */
function snapshotValue(x: unknown): unknown {
  if (typeof x !== "object" || x === null || x instanceof Uint8Array) return x;
  if (Array.isArray(x)) {
    const n = x.length;
    const out: unknown[] = [];
    for (let i = 0; i < n; i++) out.push(i in x ? snapshotValue(x[i]) : undefined);
    return out;
  }
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return x;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(x)) {
    if (k.startsWith("$")) throw invalidInput("fields", "reserved");
    // defineProperty: a `__proto__` key stays an own data property, never a prototype change.
    Object.defineProperty(out, k, { value: snapshotValue((x as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * Checks the covered fields and encodes them: a plain object, no reserved key at the top, no `$`-prefixed key at any
 * depth, an Ember value throughout. Read once: what is checked is what is encoded.
 */
function encodeFields(fields: unknown): Bytes {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || fields instanceof Uint8Array) throw invalidInput("fields", "type");
  const proto = guardRead(() => Object.getPrototypeOf(fields) as unknown, () => invalidInput("fields", "type"));
  if (proto !== Object.prototype && proto !== null) throw invalidInput("fields", "type");
  return guard(
    () => {
      const snap = snapshotValue(fields) as Record<string, unknown>;
      for (const k of Object.keys(snap)) if (isReservedKey(k)) throw invalidInput("fields", "reserved");
      if (!EMBER_VALUE.validate(snap).ok) throw invalidInput("fields", "format");
      return utf8(encodeJsonStable(snap));
    },
    () => invalidInput("fields", "format"),
  );
}

/**
 * `files` read once and bounded BEFORE any encoding or sorting: each id's length checked as it is read, duplicates
 * dropped during the scan, refused as soon as more than `E2EE_LIMITS.files` distinct ids are seen. Non-string items
 * are kept for `canonicalFiles` to refuse with its typed error.
 */
function boundedFiles(files: unknown): string[] | undefined {
  if (files === undefined) return undefined;
  const isArray = guardRead(() => Array.isArray(files), () => invalidAad("files", "type"));
  if (!isArray) throw invalidAad("files", "type");
  const list = files as readonly unknown[];
  const seen = new Set<string>();
  const out: string[] = [];
  // Every read of the caller's array (its length, each index: a getter or proxy trap may throw) is guarded; the
  // typed errors for malformed or over-limit ids are raised outside the guard and kept.
  const n = guardRead(() => list.length, () => invalidAad("files", "type"));
  for (let i = 0; i < n; i++) {
    const f: unknown = guardRead(() => (i in list ? list[i] : undefined), () => invalidAad("files", "type"));
    if (typeof f === "string") {
      if (f.length > E2EE_LIMITS.fileId) throw invalidInput("envelope", "range");
      if (seen.has(f)) continue;
      seen.add(f);
    }
    out.push(f as string);
    if (out.length > E2EE_LIMITS.files) throw invalidInput("envelope", "range");
  }
  return out;
}

export type SealEnvelopeOptions = {
  doc: E2eeDocContext;
  scope: string;
  epoch: number;
  key: E2eeSealKey;
  /**
   * The covered fields, in clear. Encrypted as one canonical JSON object. No `_`-prefixed key, `constructor` nor
   * `prototype` at the top, and no `$`-prefixed key at any depth (Ember's tag names).
   */
  fields: Record<string, unknown>;
  /** FileIds referenced inside `fields` (kept in clear for refcounts, bound in the AAD). Sorted and deduplicated. */
  files?: readonly string[];
  /** The sealed bodies whose descriptors are in `fields`: by field, the id in the body's header (base64url). In clear, not bound. */
  bodies?: Readonly<Record<string, string>>;
  gid?: string;
  fv?: string;
  provider?: CryptoProvider;
};

/**
 * Seals `fields` into a new envelope for `doc` (see the module comment). Every option is read once, before the first
 * `await`: what is validated is what is sealed and written.
 */
export async function sealEnvelope(options: SealEnvelopeOptions): Promise<E2eeEnvelope> {
  if (typeof options !== "object" || options === null) throw invalidInput("envelope", "type");
  const o = guardRead(
    () => ({ doc: options.doc, scope: options.scope, epoch: options.epoch, key: options.key as unknown, fields: options.fields as unknown, files: options.files as unknown, bodies: options.bodies && { ...options.bodies }, gid: options.gid as unknown, fv: options.fv as unknown, provider: options.provider }),
    () => invalidInput("envelope", "type"),
  );
  const { scope, epoch, gid, fv } = o;
  const doc = docOf(o.doc);
  const files = canonicalFiles(boundedFiles(o.files));
  if (typeof scope === "string" && scope.length > E2EE_LIMITS.scope) throw invalidInput("envelope", "range");
  if (gid !== undefined && (typeof gid !== "string" || gid.length > E2EE_LIMITS.gid)) throw invalidInput("envelope", "type");
  if (fv !== undefined && (typeof fv !== "string" || fv.length > E2EE_LIMITS.fv)) throw invalidInput("envelope", "type");
  const key = keyOf(o.key, "seal", () => invalidInput("key", "type"));
  let plaintext: Bytes | undefined;
  let dek: Bytes | undefined;
  let keys: { encKey: Bytes; commitKey: Bytes } | undefined;
  try {
    const ctx: AadContext = { shard: doc.shard, table: doc.table, docId: doc.docId, scope, epoch, wkm: key.wkm, files };
    // Validates every component before any work.
    const aad = encodeAad(ctx, AAD_LABEL_PAYLOAD);
    plaintext = encodeFields(o.fields);
    if (plaintext.length + 16 > E2EE_LIMITS.ct) throw invalidInput("fields", "length");
    dek = generateAesKey();
    const iv = randomBytes(GCM_IV_LENGTH);
    keys = payloadKeys(dek);
    const ct = await aesGcmEncrypt(keys.encKey, iv, plaintext, aad, providerOption(o.provider));
    const kc = commitment(keys.commitKey, aad);
    // Last: wk authenticates the finished payload (AAD_wk ends with SHA-256(iv || ct || kc)).
    const wk = await wrapWith(ctx, payloadDigest(iv, ct, kc), dek, key, o.provider);
    const envelope: E2eeEnvelope = { __e2ee: 1, alg: E2EE_ALG, scope, epoch, wk, wkm: key.wkm, iv, ct, kc };
    if (files.length > 0) envelope.files = files as FileId[];
    if (gid !== undefined) envelope.gid = gid as string;
    if (fv !== undefined) envelope.fv = fv as string;
    if (o.bodies) {
      if (!areBodyNames(o.bodies)) throw invalidInput("envelope", "format");
      envelope.bodies = o.bodies;
    }
    return envelope;
  } finally {
    zeroize(key.bytes, dek, keys?.encKey, keys?.commitKey, plaintext);
  }
}

/**
 * What the caller expects of the envelope found on a document. `wkm` lists the wrapping modes it accepts; absent, only
 * `scope-aes-gcm` is (an `hpke-*` envelope does not authenticate its writer, so accepting one is an explicit opt-in).
 */
export type E2eeOpenExpect = { scope?: string; epoch?: number; wkm?: E2eeWkm | readonly E2eeWkm[] };

export type OpenEnvelopeOptions = {
  doc: E2eeDocContext;
  /** The `_e2ee` value as read (validated and copied here). */
  envelope: unknown;
  /** The unwrapping key, or a resolver asked with the envelope's `(scope, epoch, wkm)`. */
  key: E2eeOpenKey | E2eeKeyResolver;
  /**
   * Refuse an envelope whose scope / epoch / wrapping mode is not the one the caller expects for this document.
   * Without `wkm`, only `scope-aes-gcm` opens: pass `wkm: "hpke-x25519-mlkem768"` (or a list) for zero-access data.
   */
  expect?: E2eeOpenExpect;
  provider?: CryptoProvider;
};

/** What every opened envelope gives: the fields in clear and its coordinates. */
type E2eeOpenedBase<T extends Record<string, unknown>> = {
  fields: T;
  scope: string;
  epoch: number;
  files: readonly string[];
};

/**
 * An envelope opened through its `wk` (`openEnvelope`): the wrap was verified, so `wkm` says who could have written
 * the payload. `scope-aes-gcm`: a Scope Key holder wrote the payload and everything its AAD binds (shard, table,
 * docId, scope, epoch, wkm, files). `gid` and `fv` are NOT authenticated: anyone can change them without failing the
 * open, so they are routing hints only. `hpke-*`: anyone holding the scope's public key could have written it.
 */
export type E2eeOpened<T extends Record<string, unknown> = Record<string, unknown>> = E2eeOpenedBase<T> & {
  source: "wk";
  wkm: E2eeWkm;
};

/**
 * An envelope opened with a DEK given by the caller (`openEnvelopeWithDek`): `wk` was NOT checked, so nothing here
 * says who wrote it (no `wkm`). Anyone holding that DEK can write a payload that opens this way. A signed grant (PR 3:
 * the grant's signature and the sigchain) authenticates how the caller obtained the DEK, not who wrote the payload.
 */
export type E2eeOpenedWithDek<T extends Record<string, unknown> = Record<string, unknown>> = E2eeOpenedBase<T> & {
  source: "dek";
};

/** The AAD context of an envelope found on `doc`. */
export function envelopeContext(doc: E2eeDocContext, envelope: E2eeEnvelope): AadContext {
  return { shard: doc.shard, table: doc.table, docId: doc.docId, scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm, files: envelope.files };
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["__e2ee", "alg", "scope", "epoch", "wk", "wkm", "gid", "iv", "ct", "kc", "files", "fv", "bodies"]);

/**
 * Reads every known field of `x` once: strings as they are, byte fields and `files` copied (the caller keeps no
 * handle). `unknown` says whether `x` had any other key (refused after the version checks, so a newer envelope is
 * reported as unsupported rather than malformed).
 */
function snapshot(x: object): { out: Record<string, unknown>; unknown: boolean } {
  const src = x as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let unknown = false;
  // Every read of the caller's object is guarded (a getter or proxy trap that throws, whatever it throws, is
  // `shape`); the limit errors are raised outside the guard and kept.
  const read = <T>(fn: () => T): T => guardRead(fn, () => invalidEnvelope("shape"));
  for (const k of read(() => Object.keys(src))) {
    if (!ENVELOPE_KEYS.has(k)) {
      unknown = true;
      continue;
    }
    const value = read(() => src[k]);
    // `instanceof` / `Array.isArray` walk proxy traps too: probed inside the guard.
    if (read(() => value instanceof Uint8Array)) {
      const bytes = value as Uint8Array;
      // Bounded before copying: an oversized value costs nothing but this check.
      if (read(() => bytes.length) > E2EE_LIMITS.ct) throw invalidEnvelope("limit");
      out[k] = read(() => copy(bytes));
    } else if (k === "files" && read(() => Array.isArray(value))) {
      const files = value as readonly unknown[];
      const count: unknown = read(() => files.length);
      // A caller-built array (or proxy) can report any `length`: a non-negative safe integer, or it is not an array.
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw invalidEnvelope("shape");
      if (count > E2EE_LIMITS.files) throw invalidEnvelope("limit");
      // Copied by index up to the bounded length, never through an iterator (which could yield more than `length`).
      // Elements other than strings are refused here, so no caller object reaches the checks below.
      const copied = read(() => {
        const items: unknown[] = [];
        for (let i = 0; i < count; i++) items.push(files[i]);
        return items;
      });
      if (copied.some((f) => typeof f !== "string")) throw invalidEnvelope("shape");
      out[k] = copied;
    } else if (k === "bodies" && typeof value === "object" && value !== null) {
      // Its values: strings of one form (`isE2eeEnvelope`), so no caller object goes on here either.
      out[k] = Object.freeze(read(() => ({ ...(value as object) })));
    } else if ((typeof value === "object" && value !== null) || typeof value === "function") {
      // Every other field is a primitive (string or number): no caller object goes past this point.
      throw invalidEnvelope("shape");
    } else out[k] = value;
  }
  return { out, unknown };
}

/**
 * Validates an `_e2ee` value and returns a frozen copy (bytes and `files` copied once, right here), so a caller that
 * mutates its object while an open is in flight cannot change what is checked against what is decrypted. Throws
 * `E2eeInvalidEnvelope` / `E2eeUnsupported`.
 */
export function parseEnvelope(x: unknown): E2eeEnvelope {
  if (typeof x !== "object" || x === null) throw invalidEnvelope("shape");
  // Probed inside the guard: `x` may be a proxy whose traps throw.
  if (guardRead(() => Array.isArray(x) || x instanceof Uint8Array, () => invalidEnvelope("shape"))) throw invalidEnvelope("shape");
  const { out: e, unknown } = snapshot(x);
  if (e.__e2ee !== undefined && e.__e2ee !== 1) throw unsupported("version");
  if (e.alg !== undefined && e.alg !== E2EE_ALG) throw unsupported("alg");
  if (e.wkm !== undefined && !(E2EE_WKMS as readonly unknown[]).includes(e.wkm)) throw unsupported("wkm");
  if (unknown) throw invalidEnvelope("shape");
  const tooLong = (k: "scope" | "gid" | "fv") => typeof e[k] === "string" && (e[k] as string).length > E2EE_LIMITS[k];
  if (tooLong("scope") || tooLong("gid") || tooLong("fv")) throw invalidEnvelope("limit");
  if (e.ct instanceof Uint8Array && e.ct.length > E2EE_LIMITS.ct) throw invalidEnvelope("limit");
  if (Array.isArray(e.files) && e.files.some((f) => typeof f === "string" && f.length > E2EE_LIMITS.fileId)) throw invalidEnvelope("limit");
  // The precise AAD error (order, duplicate, comma…) before the guard, which also requires the canonical form.
  if (Array.isArray(e.files) && e.files.every((f) => typeof f === "string")) assertCanonicalFiles(e.files as string[]);
  if (!isE2eeEnvelope(e)) throw invalidEnvelope("shape");
  if (e.files) Object.freeze(e.files);
  return Object.freeze(e) as E2eeEnvelope;
}

/**
 * `expect`, read once into a plain object (a `wkm` list copied). Any failure while reading (a getter or proxy trap
 * that throws) is `E2eeInvalidInput { what: "expect" }`.
 */
function expectOf(expect: unknown): { scope?: unknown; epoch?: unknown; wkm?: unknown } {
  if (expect === undefined) return {};
  if (typeof expect !== "object" || expect === null) throw invalidInput("expect", "type");
  return guardRead(
    () => {
      const x = expect as Record<string, unknown>;
      const w = x.wkm;
      return { scope: x.scope, epoch: x.epoch, wkm: Array.isArray(w) ? Array.from(w as readonly unknown[]) : w };
    },
    () => invalidInput("expect", "type"),
  );
}

/** The modes `expect.wkm` allows (default: `scope-aes-gcm` only). */
function allowedWkms(w: unknown): readonly E2eeWkm[] {
  if (w === undefined) return ["scope-aes-gcm"];
  const list: unknown = typeof w === "string" ? [w] : w;
  if (!Array.isArray(list) || list.length === 0 || !list.every((m) => (E2EE_WKMS as readonly unknown[]).includes(m))) throw invalidInput("expect", "format");
  return list as E2eeWkm[];
}

/** The `expect` checks (on an `expectOf` snapshot), before any key is asked for. */
function checkExpected(envelope: E2eeEnvelope, expect: { scope?: unknown; epoch?: unknown; wkm?: unknown }): void {
  const wkms = allowedWkms(expect.wkm);
  if (expect.scope !== undefined && expect.scope !== envelope.scope) throw invalidEnvelope("scope");
  if (expect.epoch !== undefined && expect.epoch !== envelope.epoch) throw invalidEnvelope("epoch");
  if (!wkms.includes(envelope.wkm)) throw invalidEnvelope("wkm");
}

/** Checks `kc`, decrypts and decodes. `envelope` is a `parseEnvelope` snapshot, `doc` a `docOf` one. */
async function decryptPayload<T extends Record<string, unknown>>(doc: E2eeDocContext, envelope: E2eeEnvelope, dek: Uint8Array, provider: CryptoProvider | undefined): Promise<E2eeOpenedBase<T>> {
  assertBytes(dek, DEK_LENGTH, "dek");
  const ctx = envelopeContext(doc, envelope);
  const aad = encodeAad(ctx, AAD_LABEL_PAYLOAD);
  const { encKey, commitKey } = payloadKeys(dek);
  let pt: Bytes | undefined;
  try {
    // Key commitment first, in constant time: no plaintext is produced under a DEK the envelope does not commit to.
    const kc = commitment(commitKey, aad);
    const committed = constantTimeEqual(kc, envelope.kc);
    zeroize(kc);
    if (!committed) throw decryptFailed(info(ctx, "payload"));
    pt = await aesGcmDecrypt(encKey, envelope.iv, envelope.ct, aad, providerOption(provider)).catch(() => {
      throw decryptFailed(info(ctx, "payload"));
    });
    const bytes = pt;
    const value = guard(() => decodeJson(fromUtf8(bytes)), () => invalidEnvelope("payload"));
    if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Uint8Array) throw invalidEnvelope("payload");
    // A payload may not carry system fields (`_id`, `_creationTime`, `_e2ee`…) nor prototype names: merged into the
    // document (`{ ...doc, ...fields }`) they would override what the server stored. Reserved keys are refused
    // before any assignment, so `out` only ever gets plain own data properties.
    const fields: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      if (isReservedKey(k)) throw invalidEnvelope("payload");
      fields[k] = (value as Record<string, unknown>)[k];
    }
    // `pt` is zeroized below; the decoded strings and objects are JS values the engine owns and cannot be cleared.
    return { fields: fields as T, scope: envelope.scope, epoch: envelope.epoch, files: envelope.files ?? [] };
  } finally {
    zeroize(encKey, commitKey, pt);
  }
}

/** What `openEnvelopeWithDek` may check: no `wkm`, which a DEK holder controls (see `E2eeOpenedWithDek`). */
export type E2eeOpenWithDekExpect = { scope?: string; epoch?: number };

/**
 * Decrypts the payload with an already unwrapped DEK (grants: PR 3). The envelope is validated and copied; `wk` is
 * NOT checked, so the result is `source: "dek"` with no `wkm`: anyone holding this DEK could have written the
 * payload. A signed grant authenticates how the caller got the DEK, never the payload's writer. `expect.wkm` is
 * refused (`E2eeInvalidInput expect`), since it could not mean anything here. Options are read once.
 */
export async function openEnvelopeWithDek<T extends Record<string, unknown> = Record<string, unknown>>(
  doc: E2eeDocContext,
  envelope: unknown,
  dek: Uint8Array,
  options: { provider?: CryptoProvider; expect?: E2eeOpenWithDekExpect } = {},
): Promise<E2eeOpenedWithDek<T>> {
  const env = parseEnvelope(envelope);
  const d = docOf(doc);
  if (typeof options !== "object" || options === null) throw invalidInput("expect", "type");
  const o = guardRead(() => ({ expect: options.expect as unknown, provider: options.provider }), () => invalidInput("expect", "type"));
  const expect = expectOf(o.expect);
  if (expect.wkm !== undefined) throw invalidInput("expect", "format");
  if (expect.scope !== undefined && expect.scope !== env.scope) throw invalidEnvelope("scope");
  if (expect.epoch !== undefined && expect.epoch !== env.epoch) throw invalidEnvelope("epoch");
  const opened = await decryptPayload<T>(d, env, dek, o.provider);
  return { ...opened, source: "dek" };
}

/**
 * Opens an envelope found on `doc` and returns its fields in clear with the mode that opened it. Only
 * `scope-aes-gcm` is accepted unless `expect.wkm` says otherwise (see `OpenEnvelopeOptions.expect`).
 *
 * Options are read once (a getter that throws is `E2eeInvalidInput`). The key (given or resolved) is read once. A key
 * of another mode than the envelope's, or one whose fields cannot be read (whatever the getter throws), is
 * `E2eeKeyMissing` (the key for this `(scope, epoch, wkm)` is not at hand); a key of the right mode but the wrong
 * size is `E2eeInvalidInput` (a caller bug).
 */
export async function openEnvelope<T extends Record<string, unknown> = Record<string, unknown>>(options: OpenEnvelopeOptions): Promise<E2eeOpened<T>> {
  if (typeof options !== "object" || options === null) throw invalidInput("envelope", "type");
  const o = guardRead(
    () => ({ doc: options.doc as unknown, envelope: options.envelope, key: options.key as unknown, expect: options.expect as unknown, provider: options.provider }),
    () => invalidInput("envelope", "type"),
  );
  const envelope = parseEnvelope(o.envelope);
  const doc = docOf(o.doc);
  checkExpected(envelope, expectOf(o.expect));
  const ctx = envelopeContext(doc, envelope);
  // Validates the whole AAD (files order included) before asking for a key.
  encodeAad(ctx, AAD_LABEL_PAYLOAD);
  const ref: E2eeKeyRef = { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm };
  const missing = () => fail("E2eeKeyMissing", { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
  const given = o.key;
  // A resolver is caller code: its own errors (which could quote anything) are replaced, ours pass through.
  const resolved: unknown = typeof given === "function" ? await guardAsync(() => (given as E2eeKeyResolver)(ref), missing) : given;
  if (resolved === undefined || resolved === null) throw missing();
  const key = keyOf(resolved, "open", missing, envelope.wkm);
  let dek: Bytes | undefined;
  try {
    dek = await unwrapWith(ctx, payloadDigest(envelope.iv, envelope.ct, envelope.kc), envelope.wk, key, o.provider);
    const opened = await decryptPayload<T>(doc, envelope, dek, o.provider);
    return { ...opened, source: "wk", wkm: envelope.wkm };
  } finally {
    zeroize(key.bytes, dek);
  }
}
