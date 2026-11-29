/**
 * scrypt (RFC 7914) for passphrases and link passwords (docs/design/e2ee.md §3.1), from `@noble/hashes` (pure JS,
 * Web and React Native). Default `N = 2^17, r = 8, p = 1` (128 MiB), 32-byte output, 16-byte random salt.
 *
 * The parameters travel with what they protect (`encodeScryptParams`: `scrypt$1$N=131072,r=8,p=1,l=32$<salt>`), so
 * a later release can raise them and still open what older ones wrote. Stored parameters come from the server, so
 * decoding is strict and bounded both ways:
 * - a FLOOR nobody can lower: memory `128·N·r ≥ 64 MiB`, `dkLen ≥ 32`, `p ≥ 1`, `N` a power of two. A server that
 *   hands out cheap parameters would otherwise make guessing the passphrase cheap (and AES-GCM under a
 *   passphrase-derived key is not key-committing, so cheap guesses feed a partitioning oracle);
 * - a CEILING, by default 256 MiB of memory and `p ≤ 2` (what a phone, Expo Go included, survives). A caller that
 *   knows better raises it explicitly (`limits: { maxMemory, maxP }`), up to `SCRYPT_HARD_LIMITS` (1 GiB, `p ≤ 4`).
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

const MiB = 1024 * 1024;
export const SCRYPT_DEFAULTS = Object.freeze({ N: 2 ** 17, r: 8, p: 1, dkLen: 32, saltLength: 16 });
/**
 * Accepted range of parameters (`validateScryptParams`). `minMemory`, `minDkLen` and the salt bounds are fixed;
 * `maxMemory` and `maxP` are the default ceiling, which `ScryptLimitOverrides` may raise up to `SCRYPT_HARD_LIMITS`.
 */
export const SCRYPT_LIMITS = Object.freeze({ minMemory: 64 * MiB, maxMemory: 256 * MiB, maxP: 2, maxR: 16, minSalt: 16, maxSalt: 64, minDkLen: 32, maxDkLen: 64 });
/** The most an explicit override may allow. */
export const SCRYPT_HARD_LIMITS = Object.freeze({ maxMemory: 1024 * MiB, maxP: 4 });
/** An explicit, caller-chosen ceiling (never a lower floor). */
export type ScryptLimitOverrides = { maxMemory?: number; maxP?: number };

/**
 * `n` a power of two in 2..2^30. Bounded before the bitwise test, which works on 32 bits (`2^32 + 4` would pass it);
 * the memory ceiling keeps real values far below 2^30 anyway.
 */
const isPow2 = (n: number) => Number.isSafeInteger(n) && n > 1 && n <= 2 ** 30 && (n & (n - 1)) === 0;
/** scrypt's memory: `128 · N · r` bytes. */
export const scryptMemory = (params: Pick<ScryptParams, "N" | "r">): number => 128 * params.N * params.r;

/** The ceiling in force: the defaults, raised by `overrides` (each checked against `SCRYPT_HARD_LIMITS`). */
function ceiling(overrides: ScryptLimitOverrides | undefined): { maxMemory: number; maxP: number } {
  if (overrides === undefined) return { maxMemory: SCRYPT_LIMITS.maxMemory, maxP: SCRYPT_LIMITS.maxP };
  if (typeof overrides !== "object" || overrides === null) throw invalidInput("scryptParams", "type");
  const maxMemory = overrides.maxMemory ?? SCRYPT_LIMITS.maxMemory;
  const maxP = overrides.maxP ?? SCRYPT_LIMITS.maxP;
  if (!Number.isSafeInteger(maxMemory) || maxMemory < SCRYPT_LIMITS.minMemory || maxMemory > SCRYPT_HARD_LIMITS.maxMemory) throw invalidInput("scryptParams", "range");
  if (!Number.isSafeInteger(maxP) || maxP < 1 || maxP > SCRYPT_HARD_LIMITS.maxP) throw invalidInput("scryptParams", "range");
  return { maxMemory, maxP };
}

/** Checks caller-supplied limit overrides (`E2eeInvalidInput { what: "scryptParams", reason: "range" }` beyond the hard limits). */
export function checkScryptLimits(overrides: ScryptLimitOverrides): void {
  ceiling(overrides);
}

/** Throws `E2eeInvalidInput` (`scryptParams` / `salt`) unless `params` is within the floor and the ceiling. */
export function validateScryptParams(params: ScryptParams, limits?: ScryptLimitOverrides): void {
  const L = SCRYPT_LIMITS;
  const max = ceiling(limits);
  if (typeof params !== "object" || params === null || params.kdf !== "scrypt") throw invalidInput("scryptParams", "format");
  if (!isPow2(params.N)) throw invalidInput("scryptParams", "range");
  if (!Number.isSafeInteger(params.r) || params.r < 1 || params.r > L.maxR) throw invalidInput("scryptParams", "range");
  if (!Number.isSafeInteger(params.p) || params.p < 1 || params.p > max.maxP) throw invalidInput("scryptParams", "range");
  if (!Number.isSafeInteger(params.dkLen) || params.dkLen < L.minDkLen || params.dkLen > L.maxDkLen) throw invalidInput("scryptParams", "range");
  const memory = scryptMemory(params);
  if (memory < L.minMemory || memory > max.maxMemory) throw invalidInput("scryptParams", "range");
  assertAnyBytes(params.salt, "salt");
  if (params.salt.length < L.minSalt || params.salt.length > L.maxSalt) throw invalidInput("salt", "length", { expected: L.minSalt, got: params.salt.length });
}

/** New parameters with a fresh random salt (defaults: `SCRYPT_DEFAULTS`). */
export function newScryptParams(overrides: { N?: number; r?: number; p?: number; dkLen?: number } = {}, limits?: ScryptLimitOverrides): ScryptParams {
  const params: ScryptParams = {
    kdf: "scrypt",
    N: overrides.N ?? SCRYPT_DEFAULTS.N,
    r: overrides.r ?? SCRYPT_DEFAULTS.r,
    p: overrides.p ?? SCRYPT_DEFAULTS.p,
    dkLen: overrides.dkLen ?? SCRYPT_DEFAULTS.dkLen,
    salt: randomBytes(SCRYPT_DEFAULTS.saltLength),
  };
  validateScryptParams(params, limits);
  return params;
}

/** `scrypt$1$N=<N>,r=<r>,p=<p>,l=<dkLen>$<base64url salt>`. */
export function encodeScryptParams(params: ScryptParams, limits?: ScryptLimitOverrides): string {
  validateScryptParams(params, limits);
  return `scrypt$1$N=${params.N},r=${params.r},p=${params.p},l=${params.dkLen}$${bytesToBase64(params.salt, true)}`;
}

const ENCODED = /^scrypt\$1\$N=([1-9][0-9]{0,9}),r=([1-9][0-9]?),p=([1-9][0-9]?),l=([1-9][0-9]?)\$([A-Za-z0-9_-]{16,128})$/;

/** Inverse of `encodeScryptParams`; strict (canonical numbers, base64url salt) and bounded (see the module comment). */
export function decodeScryptParams(encoded: string, limits?: ScryptLimitOverrides): ScryptParams {
  if (typeof encoded !== "string") throw invalidInput("scryptParams", "type");
  const m = ENCODED.exec(encoded);
  if (!m) throw invalidInput("scryptParams", "format");
  const salt = guard(() => base64ToBytes(m[5]!), () => invalidInput("salt", "format"));
  const params: ScryptParams = { kdf: "scrypt", N: Number(m[1]), r: Number(m[2]), p: Number(m[3]), dkLen: Number(m[4]), salt };
  validateScryptParams(params, limits);
  // Canonical form only: the same parameters always have one encoding.
  if (encodeScryptParams(params, limits) !== encoded) throw invalidInput("scryptParams", "format");
  return params;
}

/** Passphrases are NFKC-normalized before UTF-8, so the same text typed on different systems derives the same key. */
function passphraseBytes(passphrase: string | Uint8Array): Bytes {
  if (passphrase instanceof Uint8Array) return new Uint8Array(passphrase);
  if (typeof passphrase !== "string") throw invalidInput("passphrase", "type");
  return utf8(passphrase.normalize("NFKC"));
}

/**
 * A progress callback. It may be async: a callback that throws (anything, even one of this package's errors), or
 * returns a promise that rejects, fails the derivation with the same `E2eeCryptoFailed` (`kdf`) and its error is
 * dropped (never an unhandled rejection).
 */
export type ScryptProgress = (fraction: number) => void | Promise<void>;

/**
 * Derives a key from a passphrase with stored (or new) parameters. Async, yielding to the event loop; on the Web, run
 * it in a Worker (docs/design/e2ee.md §6.1) so the UI never stalls.
 */
export async function deriveScryptKey(
  passphrase: string | Uint8Array,
  params: ScryptParams,
  options: { onProgress?: ScryptProgress; limits?: ScryptLimitOverrides } = {},
): Promise<Bytes> {
  validateScryptParams(params, options.limits);
  const onProgress = options.onProgress;
  if (onProgress !== undefined && typeof onProgress !== "function") throw invalidInput("scryptParams", "type");
  const pw = passphraseBytes(passphrase);
  // noble's own cap, just above what was validated (its count adds `128·r·p` and a little more).
  const maxmem = scryptMemory(params) + 2 * MiB;
  // Every promise an async callback returns is observed: a rejection marks the derivation failed (the next progress
  // tick throws, which aborts noble's loop), and the derivation waits for the pending ones before returning.
  let failed = false;
  const pending = new Set<Promise<unknown>>();
  const progress = onProgress
    ? (fraction: number) => {
        if (failed) throw cryptoFailed("kdf");
        let r: unknown;
        let thenable: boolean;
        try {
          r = onProgress(fraction);
          thenable = typeof r === "object" && r !== null && typeof (r as { then?: unknown }).then === "function";
        } catch {
          // Whatever the callback (or its result's `then` getter) threw, one of this package's errors included: the
          // same error as an async failure.
          failed = true;
          throw cryptoFailed("kdf");
        }
        if (thenable) {
          const watched: Promise<unknown> = Promise.resolve(r as PromiseLike<unknown>).then(
            () => pending.delete(watched),
            () => {
              failed = true;
              pending.delete(watched);
            },
          );
          pending.add(watched);
        }
      }
    : undefined;
  let out: Bytes | undefined;
  try {
    out = (await guardAsync(
      () => scryptAsync(pw, params.salt, { N: params.N, r: params.r, p: params.p, dkLen: params.dkLen, maxmem, ...(progress ? { onProgress: progress } : {}) }),
      () => cryptoFailed("kdf"),
    )) as Bytes;
    if (pending.size > 0) await Promise.all(pending);
    if (failed) throw cryptoFailed("kdf");
    return out;
  } catch (e) {
    zeroize(out);
    throw e;
  } finally {
    zeroize(pw);
  }
}

/** Raw RFC 7914 scrypt with no bounds beyond noble's (test vectors; never with parameters read from storage). */
export function scryptRaw(password: Uint8Array, salt: Uint8Array, opts: { N: number; r: number; p: number; dkLen: number }): Bytes {
  assertAnyBytes(password, "passphrase");
  assertAnyBytes(salt, "salt");
  return guard(() => nobleScrypt(password, salt, { ...opts, maxmem: SCRYPT_HARD_LIMITS.maxMemory + 2 * MiB }) as Bytes, () => cryptoFailed("kdf"));
}
