/**
 * Sealing and opening `E2eeEnvelope`s (docs/design/e2ee.md §3.2).
 *
 * Payload: a fresh 256-bit DEK per seal, a random 96-bit IV, AES-256-GCM over the canonical JSON of the covered fields
 * (`encodeJsonStable`: tagged Ember JSON with sorted keys), AAD = `encodeAad(ctx, "ember-e2ee:v1")` with the real
 * `docId`. The DEK encrypts exactly one message, so no (key, IV) pair can repeat.
 *
 * Wrapped DEK (`wk`), authenticated with its own label, `encodeAad(ctx, "ember-e2ee:v1:wk")` (same components):
 * - `scope-aes-gcm`: salt = 32 random bytes; key || iv = HKDF-SHA256(ikm = scopeKey, salt, info =
 *   "ember-e2ee:v1:wk:scope-aes-gcm", 44); `wk = salt || AES-256-GCM(key, iv, DEK)`. A fresh key per wrap: no IV
 *   budget per scope key, and the scope key itself never encrypts anything here.
 * - `hpke-x25519` / `hpke-x25519-mlkem768`: HPKE base mode (`HPKE_CLASSIC` / `HPKE_PQ_HYBRID`) to the scope's
 *   public key with info = "ember-e2ee:v1:wk:" || wkm; `wk = enc || ct`.
 *
 * Moving `_e2ee` (or only `wk`) to another document, or changing any of shard, table, docId, scope, epoch, wkm or
 * files, fails a GCM tag.
 */
import { decodeJson, encodeJsonStable, type FileId } from "@freecorps/ember-values";
import { E2EE_ALG, E2EE_WK_LENGTH, E2EE_WKMS, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { assertBytes, decryptFailed, fail, guard, invalidEnvelope, invalidInput, type DecryptFailedInfo } from "./errors.ts";
import { AAD_LABEL_PAYLOAD, AAD_LABEL_WK, canonicalFiles, encodeAad, type AadContext } from "./crypto/aad.ts";
import { aesGcmDecrypt, aesGcmEncrypt, AES_256_KEY_LENGTH, generateAesKey, GCM_IV_LENGTH } from "./crypto/aes.ts";
import { concat, fromUtf8, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf } from "./crypto/hkdf.ts";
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

const hpkeSuite = (wkm: "hpke-x25519" | "hpke-x25519-mlkem768"): HpkeSuite => (wkm === "hpke-x25519" ? HPKE_CLASSIC : HPKE_PQ_HYBRID);

function assertWkm(wkm: unknown): asserts wkm is E2eeWkm {
  if (!(E2EE_WKMS as readonly unknown[]).includes(wkm)) throw fail("E2eeUnsupported", { what: "wkm" });
}

function info(ctx: AadContext): DecryptFailedInfo {
  return { stage: "wk", scope: ctx.scope, epoch: ctx.epoch, table: ctx.table, wkm: ctx.wkm };
}

// ------------------------------------------------------------------------------------------- DEK wrapping

/** Wraps a 32-byte DEK for `ctx` (see the module comment for the exact construction). */
export async function wrapDek(ctx: AadContext, dek: Uint8Array, key: E2eeSealKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  assertBytes(dek, DEK_LENGTH, "dek");
  assertWkm(key.wkm);
  if (key.wkm !== ctx.wkm) throw invalidInput("key", "mismatch");
  const aad = encodeAad(ctx, AAD_LABEL_WK);
  if (key.wkm === "scope-aes-gcm") {
    assertBytes(key.scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
    const salt = randomBytes(WK_SALT_LENGTH);
    const okm = hkdf(key.scopeKey, salt, utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      const ct = await aesGcmEncrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), dek, aad, options);
      return concat(salt, ct);
    } finally {
      zeroize(okm);
    }
  }
  const suite = hpkeSuite(key.wkm);
  assertBytes(key.publicKey, suite.kem.nPk, "publicKey");
  const { enc, ct } = await hpkeSeal(suite, key.publicKey, dek, { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...options });
  return concat(enc, ct);
}

/** Unwraps the DEK of `ctx`. Throws `E2eeDecryptFailed` (stage `wk`) when anything does not match. */
export async function unwrapDek(ctx: AadContext, wk: Uint8Array, key: E2eeOpenKey, options: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  assertWkm(key.wkm);
  if (key.wkm !== ctx.wkm) throw invalidInput("key", "mismatch");
  assertBytes(wk, E2EE_WK_LENGTH[ctx.wkm], "wk");
  const aad = encodeAad(ctx, AAD_LABEL_WK);
  let dek: Bytes;
  if (key.wkm === "scope-aes-gcm") {
    assertBytes(key.scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
    const okm = hkdf(key.scopeKey, wk.subarray(0, WK_SALT_LENGTH), utf8(WK_INFO_PREFIX + key.wkm), AES_256_KEY_LENGTH + GCM_IV_LENGTH);
    try {
      dek = await aesGcmDecrypt(okm.subarray(0, AES_256_KEY_LENGTH), okm.subarray(AES_256_KEY_LENGTH), wk.subarray(WK_SALT_LENGTH), aad, options).catch(() => {
        throw decryptFailed(info(ctx));
      });
    } finally {
      zeroize(okm);
    }
  } else {
    const suite = hpkeSuite(key.wkm);
    assertBytes(key.secretKey, suite.kem.nSk, "secretKey");
    dek = await hpkeOpen(suite, key.secretKey, wk.subarray(0, suite.kem.nEnc), wk.subarray(suite.kem.nEnc), { info: utf8(WK_INFO_PREFIX + key.wkm), aad, ...options }).catch(() => {
      throw decryptFailed(info(ctx));
    });
  }
  if (dek.length !== DEK_LENGTH) {
    zeroize(dek);
    throw decryptFailed(info(ctx));
  }
  return dek;
}

// ------------------------------------------------------------------------------------------- payload

/** Checks the covered fields: a plain object, no `_`-prefixed (system) key, an Ember value throughout. */
function encodeFields(fields: unknown): Bytes {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || fields instanceof Uint8Array) throw invalidInput("fields", "type");
  const proto = Object.getPrototypeOf(fields);
  if (proto !== Object.prototype && proto !== null) throw invalidInput("fields", "type");
  for (const k of Object.keys(fields)) if (k.startsWith("_")) throw invalidInput("fields", "reserved");
  return guard(() => utf8(encodeJsonStable(fields)), () => invalidInput("fields", "format"));
}

export type SealEnvelopeOptions = {
  doc: E2eeDocContext;
  scope: string;
  epoch: number;
  key: E2eeSealKey;
  /** The covered fields, in clear. Encrypted as one canonical JSON object. */
  fields: Record<string, unknown>;
  /** FileIds referenced inside `fields` (kept in clear for refcounts, bound in the AAD). Sorted and deduplicated. */
  files?: readonly string[];
  gid?: string;
  fv?: string;
  provider?: CryptoProvider;
};

/** Seals `fields` into a new envelope for `doc` (see the module comment). */
export async function sealEnvelope(options: SealEnvelopeOptions): Promise<E2eeEnvelope> {
  const { doc, scope, epoch, key } = options;
  if (typeof doc !== "object" || doc === null) throw invalidInput("envelope", "type");
  if (typeof key !== "object" || key === null) throw invalidInput("key", "type");
  assertWkm(key.wkm);
  const files = canonicalFiles(options.files);
  const ctx: AadContext = { shard: doc.shard, table: doc.table, docId: doc.docId, scope, epoch, wkm: key.wkm, files };
  // Validates every component before any work.
  const aad = encodeAad(ctx, AAD_LABEL_PAYLOAD);
  if (options.gid !== undefined && typeof options.gid !== "string") throw invalidInput("envelope", "type");
  if (options.fv !== undefined && typeof options.fv !== "string") throw invalidInput("envelope", "type");
  const plaintext = encodeFields(options.fields);
  const dek = generateAesKey();
  const iv = randomBytes(GCM_IV_LENGTH);
  try {
    const p = options.provider ? { provider: options.provider } : {};
    const ct = await aesGcmEncrypt(dek, iv, plaintext, aad, p);
    const wk = await wrapDek(ctx, dek, key, p);
    const envelope: E2eeEnvelope = { __e2ee: 1, alg: E2EE_ALG, scope, epoch, wk, wkm: key.wkm, iv, ct };
    if (files.length > 0) envelope.files = files as FileId[];
    if (options.gid !== undefined) envelope.gid = options.gid;
    if (options.fv !== undefined) envelope.fv = options.fv;
    return envelope;
  } finally {
    zeroize(dek, plaintext);
  }
}

export type OpenEnvelopeOptions = {
  doc: E2eeDocContext;
  /** The `_e2ee` value as read (validated here). */
  envelope: unknown;
  /** The unwrapping key, or a resolver asked with the envelope's `(scope, epoch, wkm)`. */
  key: E2eeOpenKey | E2eeKeyResolver;
  /** Refuse an envelope whose scope / epoch is not the one the caller expects for this document. */
  expect?: { scope?: string; epoch?: number };
  provider?: CryptoProvider;
};

/** The AAD context of an envelope found on `doc`. */
export function envelopeContext(doc: E2eeDocContext, envelope: E2eeEnvelope): AadContext {
  return { shard: doc.shard, table: doc.table, docId: doc.docId, scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm, files: envelope.files };
}

/** Validates an `_e2ee` value; throws `E2eeInvalidEnvelope` / `E2eeUnsupported`. */
export function parseEnvelope(x: unknown): E2eeEnvelope {
  if (typeof x === "object" && x !== null) {
    const e = x as { __e2ee?: unknown; alg?: unknown; wkm?: unknown };
    if (e.__e2ee !== undefined && e.__e2ee !== 1) throw fail("E2eeUnsupported", { what: "version" });
    if (e.alg !== undefined && e.alg !== E2EE_ALG) throw fail("E2eeUnsupported", { what: "alg" });
    if (e.wkm !== undefined && !(E2EE_WKMS as readonly unknown[]).includes(e.wkm)) throw fail("E2eeUnsupported", { what: "wkm" });
  }
  if (!isE2eeEnvelope(x)) throw invalidEnvelope("shape");
  return x;
}

/** Decrypts the payload with an already unwrapped DEK (grants: PR 3). */
export async function openEnvelopeWithDek(doc: E2eeDocContext, envelope: E2eeEnvelope, dek: Uint8Array, options: { provider?: CryptoProvider } = {}): Promise<Record<string, unknown>> {
  assertBytes(dek, DEK_LENGTH, "dek");
  const ctx = envelopeContext(doc, envelope);
  const aad = encodeAad(ctx, AAD_LABEL_PAYLOAD);
  const pt = await aesGcmDecrypt(dek, envelope.iv, envelope.ct, aad, options).catch(() => {
    throw decryptFailed({ stage: "payload", scope: ctx.scope, epoch: ctx.epoch, table: ctx.table, wkm: ctx.wkm });
  });
  try {
    const value = guard(() => decodeJson(fromUtf8(pt)), () => invalidEnvelope("payload"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidEnvelope("payload");
    return value as Record<string, unknown>;
  } finally {
    zeroize(pt);
  }
}

/** Opens an envelope found on `doc` and returns its fields in clear. */
export async function openEnvelope<T extends Record<string, unknown> = Record<string, unknown>>(options: OpenEnvelopeOptions): Promise<T> {
  const envelope = parseEnvelope(options.envelope);
  const { doc } = options;
  if (typeof doc !== "object" || doc === null) throw invalidInput("envelope", "type");
  if (options.expect?.scope !== undefined && options.expect.scope !== envelope.scope) throw invalidEnvelope("scope");
  if (options.expect?.epoch !== undefined && options.expect.epoch !== envelope.epoch) throw invalidEnvelope("epoch");
  const ctx = envelopeContext(doc, envelope);
  // Validates the whole AAD (files order included) before asking for a key.
  encodeAad(ctx, AAD_LABEL_PAYLOAD);
  const key = typeof options.key === "function" ? await options.key({ scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm }) : options.key;
  if (key === undefined || key === null) throw fail("E2eeKeyMissing", { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
  const p = options.provider ? { provider: options.provider } : {};
  const dek = await unwrapDek(ctx, envelope.wk, key, p);
  try {
    return (await openEnvelopeWithDek(doc, envelope, dek, p)) as T;
  } finally {
    zeroize(dek);
  }
}
