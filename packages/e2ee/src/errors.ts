/**
 * The errors `@freecorps/ember-e2ee` throws (`defineErrors`, docs/design/dx.md §3.2).
 *
 * Invariant (docs/design/e2ee.md §2.2.2): no `message`, `data` or `cause` of these errors may hold plaintext, a
 * passphrase, a recovery key, a DEK, a private key or a `#k=` link token. So:
 * - every message is a fixed string (never built from an input);
 * - `data` carries only fixed labels (which input, which stage), and the routing metadata the server already sees
 *   in clear (`scope`, `epoch`, `table`, `wkm`);
 * - lower-level failures (WebCrypto `OperationError`, noble's `Error`s) are never attached as `cause` nor copied:
 *   `guard` / `guardAsync` replace them with one of these errors.
 */
import { defineErrors, type AppError } from "@freecorps/ember-server";
import { v } from "@freecorps/ember-values";

/** Which input was refused. A fixed label, never the value. */
export type E2eeInputLabel =
  | "aesKey"
  | "iv"
  | "ciphertext"
  | "aad"
  | "dek"
  | "scopeKey"
  | "wk"
  | "publicKey"
  | "secretKey"
  | "seed"
  | "randomness"
  | "enc"
  | "signature"
  | "context"
  | "message"
  | "fields"
  | "envelope"
  | "info"
  | "length"
  | "passphrase"
  | "salt"
  | "scryptParams"
  | "blindIndex"
  | "key";

export type E2eeInputReason = "length" | "type" | "format" | "range" | "mismatch" | "reserved";
export type E2eeAadComponent = "label" | "shard" | "table" | "docId" | "scope" | "epoch" | "wkm" | "files" | "field";
export type E2eeAadReason = "type" | "empty" | "nul" | "comma" | "colon" | "duplicate" | "order" | "malformed" | "range";
export type E2eeStage = "payload" | "wk" | "aead" | "kem" | "hpke";
export type E2eeUnsupportedWhat = "version" | "alg" | "wkm" | "suite" | "kem" | "kdf" | "aead" | "normalization";

const label = v.string();
const sizes = v.optional(v.object({ expected: v.optional(v.number()), got: v.optional(v.number()) }));

export const e2eeErrors = defineErrors({
  /** An argument has the wrong type, size or format (a key of 31 bytes, an IV of 8, an unknown option). */
  E2eeInvalidInput: {
    data: v.object({ what: label, reason: label, sizes }),
    message: "e2ee: invalid input",
  },
  /** A component of the canonical AAD (docs/design/e2ee.md §3.2) would make the encoding ambiguous or is malformed. */
  E2eeInvalidAad: {
    data: v.object({ component: label, reason: label }),
    message: "e2ee: invalid AAD component",
  },
  /** The value is not a well-formed `E2eeEnvelope` v1. */
  E2eeInvalidEnvelope: {
    data: v.object({ reason: label }),
    message: "e2ee: invalid envelope",
  },
  /**
   * Authentication failed: wrong key, or the ciphertext, IV, wrapped key or any AAD component (shard, table, docId,
   * scope, epoch, wkm, files) was changed. Deliberately says nothing about which.
   */
  E2eeDecryptFailed: {
    data: v.object({
      stage: label,
      scope: v.optional(v.string()),
      epoch: v.optional(v.number()),
      table: v.optional(v.string()),
      wkm: v.optional(v.string()),
    }),
    message: "e2ee: decryption failed",
  },
  /** A version, algorithm, key-wrapping mode or suite this build does not implement. */
  E2eeUnsupported: {
    data: v.object({ what: label }),
    message: "e2ee: unsupported algorithm or version",
  },
  /** No key was given (or resolved) for the envelope's `(scope, epoch, wkm)`. */
  E2eeKeyMissing: {
    data: v.object({ scope: v.string(), epoch: v.number(), wkm: v.string() }),
    message: "e2ee: no key for this scope and epoch",
  },
  /** A signature did not verify (`assertSignature`). For the hybrid suite: at least one of the two did not. */
  E2eeSignatureInvalid: {
    data: v.object({ suite: label }),
    message: "e2ee: signature verification failed",
  },
  /** The platform has no CSPRNG (`crypto.getRandomValues`): refuse rather than fall back to anything weaker. */
  E2eeCryptoUnavailable: {
    data: v.object({ what: label }),
    message: "e2ee: no secure random source on this platform",
  },
  /** An encryption or key operation failed for a reason other than authentication (an internal error). */
  E2eeCryptoFailed: {
    data: v.object({ stage: label }),
    message: "e2ee: cryptographic operation failed",
  },
});

/** Codes of every error of this package. */
export type E2eeErrorCode = keyof typeof e2eeErrors;
export const E2EE_ERROR_CODES = Object.keys(e2eeErrors) as readonly E2eeErrorCode[];

/** Whether `e` is one of this package's errors (thrown here or received over the wire). */
export function isE2eeError(e: unknown): e is AppError<E2eeErrorCode, unknown> {
  return typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string" && (E2EE_ERROR_CODES as readonly string[]).includes((e as { code: string }).code) && (e as { kind?: unknown }).kind === "app";
}

// ------------------------------------------------------------------------------------------------ helpers

type Sizes = { expected?: number; got?: number };

export const invalidInput = (what: E2eeInputLabel, reason: E2eeInputReason, s?: Sizes): AppError => fail("E2eeInvalidInput", s ? { what, reason, sizes: s } : { what, reason });
export const invalidAad = (component: E2eeAadComponent, reason: E2eeAadReason): AppError => fail("E2eeInvalidAad", { component, reason });
export const invalidEnvelope = (reason: string): AppError => fail("E2eeInvalidEnvelope", { reason });
export const unsupported = (what: E2eeUnsupportedWhat): AppError => fail("E2eeUnsupported", { what });
export const cryptoFailed = (stage: string): AppError => fail("E2eeCryptoFailed", { stage });

export type DecryptFailedInfo = { stage: E2eeStage; scope?: string; epoch?: number; table?: string; wkm?: string };
export const decryptFailed = (info: DecryptFailedInfo): AppError => {
  const data: { stage: string; scope?: string; epoch?: number; table?: string; wkm?: string } = { stage: info.stage };
  if (info.scope !== undefined) data.scope = info.scope;
  if (info.epoch !== undefined) data.epoch = info.epoch;
  if (info.table !== undefined) data.table = info.table;
  if (info.wkm !== undefined) data.wkm = info.wkm;
  return fail("E2eeDecryptFailed", data);
};

/** Throws `E2eeInvalidInput` unless `x` is a Uint8Array of exactly `length` bytes. */
export function assertBytes(x: unknown, length: number, what: E2eeInputLabel): asserts x is Uint8Array {
  if (!(x instanceof Uint8Array)) throw invalidInput(what, "type");
  if (x.length !== length) throw invalidInput(what, "length", { expected: length, got: x.length });
}

/** Throws `E2eeInvalidInput` unless `x` is a Uint8Array. */
export function assertAnyBytes(x: unknown, what: E2eeInputLabel): asserts x is Uint8Array {
  if (!(x instanceof Uint8Array)) throw invalidInput(what, "type");
}

/**
 * Errors this package built (`fail` and the helpers below). `guard` passes only these through: an object merely shaped
 * like ours (same `code`, `kind: "app"`, even an `AppError` instance) could come from a misbehaving provider or
 * library with a secret in its message or data, so it is replaced like any other foreign error.
 */
const OWN = new WeakSet<object>();
const isOwnError = (e: unknown): boolean => typeof e === "object" && e !== null && OWN.has(e);

/** Builds (and marks as ours) one of this package's errors: `throw fail("E2eeUnsupported", { what: "wkm" })`. */
export function fail<K extends E2eeErrorCode>(code: K, ...args: Parameters<(typeof e2eeErrors)[K]>): AppError {
  const e = (e2eeErrors[code] as unknown as (...a: unknown[]) => AppError)(...args);
  OWN.add(e);
  return e;
}

/**
 * Runs `fn`; any error that is not already one of ours becomes `fallback()` with nothing of the original kept
 * (no message, no `cause`: a library error could quote an input).
 */
export function guard<T>(fn: () => T, fallback: () => Error): T {
  try {
    return fn();
  } catch (e) {
    if (isOwnError(e)) throw e;
    throw fallback();
  }
}

/** `guard` for async work. */
export async function guardAsync<T>(fn: () => Promise<T>, fallback: () => Error): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isOwnError(e)) throw e;
    throw fallback();
  }
}
