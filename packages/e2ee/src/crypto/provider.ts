/**
 * Where the bulk symmetric crypto and the randomness come from.
 *
 * - `webCryptoProvider`: `crypto.subtle` AES-GCM (hardware AES in browsers, Workers and Node; 0 KB of code).
 * - `nobleProvider`: `@noble/ciphers` AES-GCM in pure JS, for platforms without `crypto.subtle` (React Native / Expo
 *   Go, insecure browser contexts).
 *
 * Randomness is always `crypto.getRandomValues` (a CSPRNG; React Native gets it from `react-native-get-random-values`
 * or Expo's polyfill). When it is missing, every operation that needs randomness fails with `E2eeCryptoUnavailable`:
 * there is no weaker fallback (never `Math.random`).
 *
 * Everything else (HKDF, HMAC, SHA-2/3, X25519, Ed25519, ML-KEM, ML-DSA, scrypt) is `@noble/*` on every platform, so
 * results never depend on the host.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { cryptoUnavailable, decryptFailed, invalidInput } from "../errors.ts";
import { copy, type Bytes } from "./bytes.ts";

export interface CryptoProvider {
  readonly name: string;
  /**
   * AES-GCM with a 16-byte tag; returns `ciphertext || tag`. `key` is 16 or 32 bytes, `iv` 12. The caller guarantees
   * that `(key, iv)` is never used twice (see `aesGcmSeal`, which does it by construction).
   */
  aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes>;
  /** Inverse of `aesGcmEncrypt`; rejects when the tag does not verify. */
  aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes>;
}

type Subtle = {
  importKey(format: "raw", key: Bytes, alg: "AES-GCM", extractable: false, usages: string[]): Promise<unknown>;
  encrypt(alg: { name: "AES-GCM"; iv: Bytes; additionalData: Bytes; tagLength: 128 }, key: unknown, data: Bytes): Promise<ArrayBuffer>;
  decrypt(alg: { name: "AES-GCM"; iv: Bytes; additionalData: Bytes; tagLength: 128 }, key: unknown, data: Bytes): Promise<ArrayBuffer>;
};

const subtle = (): Subtle | undefined => (globalThis as { crypto?: { subtle?: Subtle } }).crypto?.subtle;

async function importAesKey(s: Subtle, key: Uint8Array, usage: "encrypt" | "decrypt"): Promise<unknown> {
  const raw = copy(key);
  try {
    return await s.importKey("raw", raw, "AES-GCM", false, [usage]);
  } finally {
    raw.fill(0);
  }
}

/** WebCrypto AES-GCM (the default wherever `crypto.subtle` exists). */
export const webCryptoProvider: CryptoProvider = Object.freeze({
  name: "webcrypto",
  async aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
    const s = subtle();
    if (!s) throw cryptoUnavailable("subtle");
    const k = await importAesKey(s, key, "encrypt");
    return new Uint8Array(await s.encrypt({ name: "AES-GCM", iv: copy(iv), additionalData: copy(aad), tagLength: 128 }, k, copy(plaintext)));
  },
  async aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
    const s = subtle();
    if (!s) throw cryptoUnavailable("subtle");
    const k = await importAesKey(s, key, "decrypt");
    try {
      return new Uint8Array(await s.decrypt({ name: "AES-GCM", iv: copy(iv), additionalData: copy(aad), tagLength: 128 }, k, copy(ciphertext)));
    } catch {
      // OperationError: the tag did not verify. Nothing of it is kept.
      throw decryptFailed({ stage: "aead" });
    }
  },
});

/** Pure-JS AES-GCM (`@noble/ciphers`): React Native, Expo Go, and contexts without `crypto.subtle`. */
export const nobleProvider: CryptoProvider = Object.freeze({
  name: "noble",
  async aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
    const k = copy(key);
    try {
      return gcm(k, copy(iv), copy(aad)).encrypt(copy(plaintext)) as Bytes;
    } finally {
      k.fill(0);
    }
  },
  async aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
    const k = copy(key);
    try {
      // noble compares the tag in constant time.
      return gcm(k, copy(iv), copy(aad)).decrypt(copy(ciphertext)) as Bytes;
    } catch {
      throw decryptFailed({ stage: "aead" });
    } finally {
      k.fill(0);
    }
  },
});

let override: CryptoProvider | undefined;

/**
 * Replaces the provider for this JS realm (for example a native AES-GCM on React Native). `undefined` restores the
 * automatic choice. A provider must implement standard AES-GCM with a 128-bit tag.
 */
export function setCryptoProvider(provider: CryptoProvider | undefined): void {
  override = provider;
}

/** The provider in use: an explicit `setCryptoProvider`, else WebCrypto when `crypto.subtle` exists, else noble. */
export function getCryptoProvider(): CryptoProvider {
  return override ?? (subtle() ? webCryptoProvider : nobleProvider);
}

/** Maximum bytes `crypto.getRandomValues` fills per call (the Web Crypto quota). */
const RANDOM_CHUNK = 65536;
/** Largest single request (keys, seeds, salts and nonces are tiny; this bounds a computed length gone wrong). */
export const RANDOM_MAX_LENGTH = 1 << 24;

/**
 * `length` bytes from the platform CSPRNG, filled in chunks of at most 65536 bytes (the `getRandomValues` quota).
 * `length` must be a safe integer in 0..`RANDOM_MAX_LENGTH` (`E2eeInvalidInput` otherwise). Throws
 * `E2eeCryptoUnavailable` when there is no CSPRNG or it fails: never a weaker fallback.
 */
export function randomBytes(length: number): Bytes {
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > RANDOM_MAX_LENGTH) throw invalidInput("length", "range");
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  const getRandomValues = c?.getRandomValues;
  if (typeof getRandomValues !== "function") throw cryptoUnavailable("random");
  const out = new Uint8Array(length);
  try {
    for (let i = 0; i < length; i += RANDOM_CHUNK) getRandomValues.call(c, out.subarray(i, Math.min(length, i + RANDOM_CHUNK)));
  } catch {
    // QuotaExceededError, a broken polyfill, a revoked realm: nothing of it is kept, and nothing weaker is used.
    out.fill(0);
    throw cryptoUnavailable("random");
  }
  return out;
}
