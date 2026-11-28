/**
 * scrypt (RFC 7914) for passphrases and link passwords (docs/design/e2ee.md §3.1), from `@noble/hashes` (pure JS,
 * Web and React Native). Default `N = 2^17, r = 8, p = 1` (128 MiB), 32-byte output, 16-byte random salt.
 *
 * The parameters travel with what they protect (`encodeScryptParams`: `scrypt$1$N=131072,r=8,p=1,l=32$<salt>`), so
 * a later release can raise them and still open what older ones wrote. Decoding is strict and bounded: stored
 * parameters come from the server, so they may not ask for less than `2^14` nor more than 1 GiB of memory.
 */
import { scrypt as nobleScrypt, scryptAsync } from "@noble/hashes/scrypt.js";
import { bytesToBase64, base64ToBytes } from "@freecorps/ember-values";
import { assertAnyBytes, cryptoFailed, guard, guardAsync, invalidInput } from "../errors.ts";
import { utf8, zeroize, type Bytes } from "./bytes.ts";
import { randomBytes } from "./provider.ts";

export type ScryptParams = {
  readonly kdf: "scrypt";
  /** CPU/memory cost, a power of two. */
  readonly N: number;
  readonly r: number;
  readonly p: number;
  /** Output length in bytes. */
  readonly dkLen: number;
  readonly salt: Uint8Array;
};

export const SCRYPT_DEFAULTS = Object.freeze({ N: 2 ** 17, r: 8, p: 1, dkLen: 32, saltLength: 16 });
/** Accepted range of stored parameters (`validateScryptParams`). */
export const SCRYPT_LIMITS = Object.freeze({ minN: 2 ** 14, maxN: 2 ** 20, maxR: 16, maxP: 4, minSalt: 16, maxSalt: 64, minDkLen: 16, maxDkLen: 64, maxMemory: 2 ** 30 });

const isPow2 = (n: number) => Number.isInteger(n) && n > 1 && (n & (n - 1)) === 0;

/** Throws `E2eeInvalidInput` (`scryptParams`) unless `params` is within `SCRYPT_LIMITS`. */
export function validateScryptParams(params: ScryptParams): void {
  const L = SCRYPT_LIMITS;
  if (params.kdf !== "scrypt") throw invalidInput("scryptParams", "format");
  if (!isPow2(params.N) || params.N < L.minN || params.N > L.maxN) throw invalidInput("scryptParams", "range");
  if (!Number.isInteger(params.r) || params.r < 1 || params.r > L.maxR) throw invalidInput("scryptParams", "range");
  if (!Number.isInteger(params.p) || params.p < 1 || params.p > L.maxP) throw invalidInput("scryptParams", "range");
  if (!Number.isInteger(params.dkLen) || params.dkLen < L.minDkLen || params.dkLen > L.maxDkLen) throw invalidInput("scryptParams", "range");
  assertAnyBytes(params.salt, "salt");
  if (params.salt.length < L.minSalt || params.salt.length > L.maxSalt) throw invalidInput("salt", "length", { expected: L.minSalt, got: params.salt.length });
  if (128 * params.N * params.r > L.maxMemory) throw invalidInput("scryptParams", "range");
}

/** New parameters with a fresh random salt (defaults: `SCRYPT_DEFAULTS`). */
export function newScryptParams(overrides: { N?: number; r?: number; p?: number; dkLen?: number } = {}): ScryptParams {
  const params: ScryptParams = {
    kdf: "scrypt",
    N: overrides.N ?? SCRYPT_DEFAULTS.N,
    r: overrides.r ?? SCRYPT_DEFAULTS.r,
    p: overrides.p ?? SCRYPT_DEFAULTS.p,
    dkLen: overrides.dkLen ?? SCRYPT_DEFAULTS.dkLen,
    salt: randomBytes(SCRYPT_DEFAULTS.saltLength),
  };
  validateScryptParams(params);
  return params;
}

/** `scrypt$1$N=<N>,r=<r>,p=<p>,l=<dkLen>$<base64url salt>`. */
export function encodeScryptParams(params: ScryptParams): string {
  validateScryptParams(params);
  return `scrypt$1$N=${params.N},r=${params.r},p=${params.p},l=${params.dkLen}$${bytesToBase64(params.salt, true)}`;
}

const ENCODED = /^scrypt\$1\$N=([1-9][0-9]{0,9}),r=([1-9][0-9]?),p=([1-9][0-9]?),l=([1-9][0-9]?)\$([A-Za-z0-9_-]{16,128})$/;

/** Inverse of `encodeScryptParams`; strict (canonical numbers, base64url salt) and bounded. */
export function decodeScryptParams(encoded: string): ScryptParams {
  if (typeof encoded !== "string") throw invalidInput("scryptParams", "type");
  const m = ENCODED.exec(encoded);
  if (!m) throw invalidInput("scryptParams", "format");
  const salt = guard(() => base64ToBytes(m[5]!), () => invalidInput("salt", "format"));
  const params: ScryptParams = { kdf: "scrypt", N: Number(m[1]), r: Number(m[2]), p: Number(m[3]), dkLen: Number(m[4]), salt };
  validateScryptParams(params);
  // Canonical form only: the same parameters always have one encoding.
  if (encodeScryptParams(params) !== encoded) throw invalidInput("scryptParams", "format");
  return params;
}

/** Passphrases are NFKC-normalized before UTF-8, so the same text typed on different systems derives the same key. */
function passphraseBytes(passphrase: string | Uint8Array): Bytes {
  if (passphrase instanceof Uint8Array) return new Uint8Array(passphrase);
  if (typeof passphrase !== "string") throw invalidInput("passphrase", "type");
  return utf8(passphrase.normalize("NFKC"));
}

/**
 * Derives a key from a passphrase with stored (or new) parameters. Async, yielding to the event loop; on the Web, run
 * it in a Worker (docs/design/e2ee.md §6.1) so the UI never stalls.
 */
export async function deriveScryptKey(passphrase: string | Uint8Array, params: ScryptParams, options: { onProgress?: (fraction: number) => void } = {}): Promise<Bytes> {
  validateScryptParams(params);
  const pw = passphraseBytes(passphrase);
  try {
    return (await guardAsync(
      () => scryptAsync(pw, params.salt, { N: params.N, r: params.r, p: params.p, dkLen: params.dkLen, maxmem: SCRYPT_LIMITS.maxMemory + 1024 * 1024, ...(options.onProgress ? { onProgress: options.onProgress } : {}) }),
      () => cryptoFailed("kdf"),
    )) as Bytes;
  } finally {
    zeroize(pw);
  }
}

/** Raw RFC 7914 scrypt with no bounds beyond noble's (test vectors; never with parameters read from storage). */
export function scryptRaw(password: Uint8Array, salt: Uint8Array, opts: { N: number; r: number; p: number; dkLen: number }): Bytes {
  assertAnyBytes(password, "passphrase");
  assertAnyBytes(salt, "salt");
  return guard(() => nobleScrypt(password, salt, { ...opts, maxmem: SCRYPT_LIMITS.maxMemory + 1024 * 1024 }) as Bytes, () => cryptoFailed("kdf"));
}
