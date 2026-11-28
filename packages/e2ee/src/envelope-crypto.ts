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
 * Wrapped DEK (`wk`), authenticated with its own label, `encodeAad(ctx, "ember-e2ee:v1:wk")` (same components):
 * - `scope-aes-gcm`: salt = 32 random bytes; key || iv = HKDF-SHA256(ikm = scopeKey, salt, info =
 *   "ember-e2ee:v1:wk:scope-aes-gcm", 44); `wk = salt || AES-256-GCM(key, iv, DEK)`. A fresh key per wrap: no IV
 *   budget per scope key, and the scope key itself never encrypts anything here.
 * - `hpke-x25519` / `hpke-x25519-mlkem768`: HPKE base mode (`HPKE_CLASSIC` / `HPKE_PQ_HYBRID`) to the scope's
 *   public key with info = "ember-e2ee:v1:wk:" || wkm; `wk = enc || ct`.
 *
 * Moving `_e2ee` (or only `wk`) to another document, or changing any of shard, table, docId, scope, epoch, wkm or
 * files, fails a GCM tag or the commitment.
 *
 * Sender authentication: a `scope-aes-gcm` envelope proves its writer held the Scope Key. An `hpke-*` envelope
 * (zero-access) proves NOTHING about its writer: anyone holding the scope's PUBLIC key, the server included, can seal
 * one. So `openEnvelope` accepts only `scope-aes-gcm` unless the caller lists the modes it expects (`expect.wkm`),
 * and returns the mode it opened: a table or flow that is zero-access must say so at open time.
 */
import { decodeJson, encodeJsonStable, type FileId } from "@freecorps/ember-values";
import { E2EE_ALG, E2EE_LIMITS, E2EE_WK_LENGTH, E2EE_WKMS, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { assertBytes, decryptFailed, fail, guard, guardAsync, invalidEnvelope, invalidInput, unsupported, type DecryptFailedInfo } from "./errors.ts";
import { AAD_LABEL_PAYLOAD, AAD_LABEL_WK, canonicalFiles, encodeAad, type AadContext } from "./crypto/aad.ts";
import { aesGcmDecrypt, aesGcmEncrypt, AES_256_KEY_LENGTH, generateAesKey, GCM_IV_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, copy, fromUtf8, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf, hkdfExpand, hkdfExtract, hmacSha256 } from "./crypto/hkdf.ts";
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

export const DEK_LENGTH = AES_256_KEY_LENGTH;
const SCOPE_KEY_LENGTH = 32;
const WK_SALT_LENGTH = 32;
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
  return guard(
    () => {
      const d = doc as Record<string, unknown>;
      return { shard: d.shard, table: d.table, docId: d.docId } as E2eeDocContext;
    },
    () => invalidInput("envelope", "type"),
  );
}

// ------------------------------------------------------------------------------------------- DEK wrapping

/** Wraps a 32-byte DEK for `ctx` (see the module comment for the exact construction). */
export async function wrapDek(ctx: AadContext, dek: Uint8Array, key: E2eeSealKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  assertBytes(dek, DEK_LENGTH, "dek");
  assertWkm(key.wkm);
  if (key.wkm !== ctx.wkm) throw invalidInput("key", "mismatch");
  const aad = encodeAad(ctx, AAD_LABEL_WK);
  const p = providerOption(options.provider);
  if (key.wkm === "scope-aes-gcm") {
    assertBytes(key.scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
    const salt = randomBytes(WK_SALT_LENGTH);
    const okm = hkdf(key.scopeKey, salt, utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      const ct = await aesGcmEncrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), dek, aad, p);
      return concat(salt, ct);
    } finally {
      zeroize(okm);
    }
  }
  const suite = hpkeSuite(key.wkm);
  assertBytes(key.publicKey, suite.kem.nPk, "publicKey");
  // Only the provider is passed through: info, aad and the KEM randomness are never the caller's.
  const { enc, ct } = await hpkeSeal(suite, key.publicKey, dek, { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...p });
  return concat(enc, ct);
}

/** Unwraps the DEK of `ctx`. Throws `E2eeDecryptFailed` (stage `wk`) when anything does not match. */
export async function unwrapDek(ctx: AadContext, wk: Uint8Array, key: E2eeOpenKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  if (typeof key !== "object" || key === null) throw invalidInput("key", "type");
  assertWkm(key.wkm);
  if (key.wkm !== ctx.wkm) throw invalidInput("key", "mismatch");
  assertBytes(wk, E2EE_WK_LENGTH[ctx.wkm], "wk");
  const aad = encodeAad(ctx, AAD_LABEL_WK);
  const p = providerOption(options.provider);
  let dek: Bytes;
  if (key.wkm === "scope-aes-gcm") {
    assertBytes(key.scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
    const okm = hkdf(key.scopeKey, wk.subarray(0, WK_SALT_LENGTH), utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      dek = await aesGcmDecrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), wk.subarray(WK_SALT_LENGTH), aad, p).catch(() => {
        throw decryptFailed(info(ctx, "wk"));
      });
    } finally {
      zeroize(okm);
    }
  } else {
    const suite = hpkeSuite(key.wkm);
    assertBytes(key.secretKey, suite.kem.nSk, "secretKey");
    dek = await hpkeOpen(suite, key.secretKey, wk.subarray(0, suite.kem.nEnc), wk.subarray(suite.kem.nEnc), { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...p }).catch(() => {
      throw decryptFailed(info(ctx, "wk"));
    });
  }
  if (dek.length !== DEK_LENGTH) {
    zeroize(dek);
    throw decryptFailed(info(ctx, "wk"));
  }
  return dek;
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

/** Checks the covered fields: a plain object, no reserved key, an Ember value throughout. */
function encodeFields(fields: unknown): Bytes {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || fields instanceof Uint8Array) throw invalidInput("fields", "type");
  const proto = Object.getPrototypeOf(fields);
  if (proto !== Object.prototype && proto !== null) throw invalidInput("fields", "type");
  for (const k of Object.keys(fields)) if (isReservedKey(k)) throw invalidInput("fields", "reserved");
  return guard(() => utf8(encodeJsonStable(fields)), () => invalidInput("fields", "format"));
}

export type SealEnvelopeOptions = {
  doc: E2eeDocContext;
  scope: string;
  epoch: number;
  key: E2eeSealKey;
  /** The covered fields, in clear. Encrypted as one canonical JSON object. No `_`-prefixed key, `constructor` nor `prototype`. */
  fields: Record<string, unknown>;
  /** FileIds referenced inside `fields` (kept in clear for refcounts, bound in the AAD). Sorted and deduplicated. */
  files?: readonly string[];
  gid?: string;
  fv?: string;
  provider?: CryptoProvider;
};

/** Seals `fields` into a new envelope for `doc` (see the module comment). */
export async function sealEnvelope(options: SealEnvelopeOptions): Promise<E2eeEnvelope> {
  const { scope, epoch, key } = options;
  const doc = docOf(options.doc);
  if (typeof key !== "object" || key === null) throw invalidInput("key", "type");
  assertWkm(key.wkm);
  const files = canonicalFiles(options.files);
  if (files.length > E2EE_LIMITS.files || files.some((f) => f.length > E2EE_LIMITS.fileId)) throw invalidInput("envelope", "range");
  if (typeof scope === "string" && scope.length > E2EE_LIMITS.scope) throw invalidInput("envelope", "range");
  const ctx: AadContext = { shard: doc.shard, table: doc.table, docId: doc.docId, scope, epoch, wkm: key.wkm, files };
  // Validates every component before any work.
  const aad = encodeAad(ctx, AAD_LABEL_PAYLOAD);
  if (options.gid !== undefined && (typeof options.gid !== "string" || options.gid.length > E2EE_LIMITS.gid)) throw invalidInput("envelope", "type");
  if (options.fv !== undefined && (typeof options.fv !== "string" || options.fv.length > E2EE_LIMITS.fv)) throw invalidInput("envelope", "type");
  const plaintext = encodeFields(options.fields);
  if (plaintext.length + 16 > E2EE_LIMITS.ct) {
    zeroize(plaintext);
    throw invalidInput("fields", "length");
  }
  const dek = generateAesKey();
  let keys: { encKey: Bytes; commitKey: Bytes } | undefined;
  try {
    const iv = randomBytes(GCM_IV_LENGTH);
    keys = payloadKeys(dek);
    const { encKey, commitKey } = keys;
    const p = providerOption(options.provider);
    const ct = await aesGcmEncrypt(encKey, iv, plaintext, aad, p);
    const kc = commitment(commitKey, aad);
    const wk = await wrapDek(ctx, dek, key, p);
    const envelope: E2eeEnvelope = { __e2ee: 1, alg: E2EE_ALG, scope, epoch, wk, wkm: key.wkm, iv, ct, kc };
    if (files.length > 0) envelope.files = files as FileId[];
    if (options.gid !== undefined) envelope.gid = options.gid;
    if (options.fv !== undefined) envelope.fv = options.fv;
    return envelope;
  } finally {
    zeroize(dek, keys?.encKey, keys?.commitKey, plaintext);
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

/** An opened envelope: the fields in clear and the (authenticated) coordinates it was opened with. */
export type E2eeOpened<T extends Record<string, unknown> = Record<string, unknown>> = {
  fields: T;
  /** The wrapping mode that opened it: `scope-aes-gcm` proves a Scope Key holder wrote it; `hpke-*` does not. */
  wkm: E2eeWkm;
  scope: string;
  epoch: number;
  files: readonly string[];
};

/** The AAD context of an envelope found on `doc`. */
export function envelopeContext(doc: E2eeDocContext, envelope: E2eeEnvelope): AadContext {
  return { shard: doc.shard, table: doc.table, docId: doc.docId, scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm, files: envelope.files };
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["__e2ee", "alg", "scope", "epoch", "wk", "wkm", "gid", "iv", "ct", "kc", "files", "fv"]);

/**
 * Reads every known field of `x` once: strings as they are, byte fields and `files` copied (the caller keeps no
 * handle). `unknown` says whether `x` had any other key (refused after the version checks, so a newer envelope is
 * reported as unsupported rather than malformed).
 */
function snapshot(x: object): { out: Record<string, unknown>; unknown: boolean } {
  const src = x as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let unknown = false;
  for (const k of Object.keys(src)) {
    if (!ENVELOPE_KEYS.has(k)) {
      unknown = true;
      continue;
    }
    const value = src[k];
    if (value instanceof Uint8Array) {
      // Bounded before copying: an oversized value costs nothing but this check.
      if (value.length > E2EE_LIMITS.ct) throw invalidEnvelope("limit");
      out[k] = copy(value);
    }
    else if (k === "files" && Array.isArray(value)) {
      if (value.length > E2EE_LIMITS.files) throw invalidEnvelope("limit");
      out[k] = Array.from(value);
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
  if (typeof x !== "object" || x === null || Array.isArray(x) || x instanceof Uint8Array) throw invalidEnvelope("shape");
  const { out: e, unknown } = guard(() => snapshot(x), () => invalidEnvelope("shape"));
  if (e.__e2ee !== undefined && e.__e2ee !== 1) throw unsupported("version");
  if (e.alg !== undefined && e.alg !== E2EE_ALG) throw unsupported("alg");
  if (e.wkm !== undefined && !(E2EE_WKMS as readonly unknown[]).includes(e.wkm)) throw unsupported("wkm");
  if (unknown) throw invalidEnvelope("shape");
  const tooLong = (k: "scope" | "gid" | "fv") => typeof e[k] === "string" && (e[k] as string).length > E2EE_LIMITS[k];
  if (tooLong("scope") || tooLong("gid") || tooLong("fv")) throw invalidEnvelope("limit");
  if (e.ct instanceof Uint8Array && e.ct.length > E2EE_LIMITS.ct) throw invalidEnvelope("limit");
  if (Array.isArray(e.files) && e.files.some((f) => typeof f === "string" && f.length > E2EE_LIMITS.fileId)) throw invalidEnvelope("limit");
  if (!isE2eeEnvelope(e)) throw invalidEnvelope("shape");
  if (e.files) Object.freeze(e.files);
  return Object.freeze(e) as E2eeEnvelope;
}

/** The modes `expect.wkm` allows (default: `scope-aes-gcm` only). */
function allowedWkms(expect: E2eeOpenExpect | undefined): readonly E2eeWkm[] {
  if (expect !== undefined && (typeof expect !== "object" || expect === null)) throw invalidInput("expect", "type");
  const w = expect?.wkm;
  if (w === undefined) return ["scope-aes-gcm"];
  const list = typeof w === "string" ? [w] : w;
  if (!Array.isArray(list) || list.length === 0 || !list.every((m) => (E2EE_WKMS as readonly unknown[]).includes(m))) throw invalidInput("expect", "format");
  return list;
}

/** The `expect` checks, before any key is asked for. */
function checkExpected(envelope: E2eeEnvelope, expect: E2eeOpenExpect | undefined): void {
  const wkms = allowedWkms(expect);
  if (expect?.scope !== undefined && expect.scope !== envelope.scope) throw invalidEnvelope("scope");
  if (expect?.epoch !== undefined && expect.epoch !== envelope.epoch) throw invalidEnvelope("epoch");
  if (!wkms.includes(envelope.wkm)) throw invalidEnvelope("wkm");
}

/** Checks `kc`, decrypts and decodes. `envelope` is a `parseEnvelope` snapshot, `doc` a `docOf` one. */
async function decryptPayload<T extends Record<string, unknown>>(doc: E2eeDocContext, envelope: E2eeEnvelope, dek: Uint8Array, provider: CryptoProvider | undefined): Promise<E2eeOpened<T>> {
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
    return { fields: fields as T, wkm: envelope.wkm, scope: envelope.scope, epoch: envelope.epoch, files: envelope.files ?? [] };
  } finally {
    zeroize(encKey, commitKey, pt);
  }
}

/**
 * Decrypts the payload with an already unwrapped DEK (grants: PR 3). The envelope is validated and copied, and the
 * same `expect` rules as `openEnvelope` apply (default: `scope-aes-gcm` only). Authenticity is that of the DEK's
 * source: a DEK from an unauthenticated channel proves nothing about who wrote the envelope.
 */
export async function openEnvelopeWithDek<T extends Record<string, unknown> = Record<string, unknown>>(
  doc: E2eeDocContext,
  envelope: unknown,
  dek: Uint8Array,
  options: { provider?: CryptoProvider; expect?: E2eeOpenExpect } = {},
): Promise<E2eeOpened<T>> {
  const env = parseEnvelope(envelope);
  const d = docOf(doc);
  checkExpected(env, options.expect);
  return decryptPayload<T>(d, env, dek, options.provider);
}

/**
 * Opens an envelope found on `doc` and returns its fields in clear with the mode that opened it. Only
 * `scope-aes-gcm` is accepted unless `expect.wkm` says otherwise (see `OpenEnvelopeOptions.expect`).
 */
export async function openEnvelope<T extends Record<string, unknown> = Record<string, unknown>>(options: OpenEnvelopeOptions): Promise<E2eeOpened<T>> {
  const envelope = parseEnvelope(options.envelope);
  const doc = docOf(options.doc);
  checkExpected(envelope, options.expect);
  const ctx = envelopeContext(doc, envelope);
  // Validates the whole AAD (files order included) before asking for a key.
  encodeAad(ctx, AAD_LABEL_PAYLOAD);
  const ref: E2eeKeyRef = { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm };
  const missing = () => fail("E2eeKeyMissing", { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
  const given = options.key;
  // A resolver is caller code: its own errors (which could quote anything) are replaced, ours pass through.
  const key = typeof given === "function" ? await guardAsync(() => given(ref), missing) : given;
  if (key === undefined || key === null) throw missing();
  const dek = await unwrapDek(ctx, envelope.wk, key, providerOption(options.provider));
  try {
    return await decryptPayload<T>(doc, envelope, dek, options.provider);
  } finally {
    zeroize(dek);
  }
}
