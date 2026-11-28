/** HKDF-SHA256 (RFC 5869), HMAC-SHA256 and SHA-256 / SHA3 / SHAKE, from `@noble/hashes` (synchronous, every platform). */
import { expand, extract } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { sha3_256 as nobleSha3, shake256 as nobleShake } from "@noble/hashes/sha3.js";
import { assertAnyBytes, guard, cryptoFailed, invalidInput } from "../errors.ts";
import type { Bytes } from "./bytes.ts";

export const SHA256_LENGTH = 32;
/** Largest SHAKE256 output this package hands out (far above any use here; bounds the allocation). */
export const SHAKE256_MAX_LENGTH = 1 << 20;

/** HKDF-Extract. An empty or absent salt is HashLen zero bytes (RFC 5869 §2.2). */
export function hkdfExtract(salt: Uint8Array | undefined, ikm: Uint8Array): Bytes {
  assertAnyBytes(ikm, "key");
  return guard(() => extract(nobleSha256, ikm, salt && salt.length > 0 ? salt : undefined) as Bytes, () => cryptoFailed("hkdf"));
}

/** HKDF-Expand to `length` bytes (at most 255 · 32). */
export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Bytes {
  assertAnyBytes(prk, "key");
  assertAnyBytes(info, "info");
  if (!Number.isSafeInteger(length) || length < 1 || length > 255 * SHA256_LENGTH) throw invalidInput("length", "range");
  if (prk.length < SHA256_LENGTH) throw invalidInput("key", "length", { expected: SHA256_LENGTH, got: prk.length });
  return guard(() => expand(nobleSha256, prk, info, length) as Bytes, () => cryptoFailed("hkdf"));
}

/** HKDF-SHA256 (extract then expand). */
export function hkdf(ikm: Uint8Array, salt: Uint8Array | undefined, info: Uint8Array, length: number): Bytes {
  const prk = hkdfExtract(salt, ikm);
  try {
    return hkdfExpand(prk, info, length);
  } finally {
    prk.fill(0);
  }
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Bytes {
  assertAnyBytes(key, "key");
  assertAnyBytes(data, "message");
  return guard(() => hmac(nobleSha256, key, data) as Bytes, () => cryptoFailed("hmac"));
}

export function sha256(data: Uint8Array): Bytes {
  assertAnyBytes(data, "message");
  return guard(() => nobleSha256(data) as Bytes, () => cryptoFailed("hash"));
}

export function sha3_256(data: Uint8Array): Bytes {
  assertAnyBytes(data, "message");
  return guard(() => nobleSha3(data) as Bytes, () => cryptoFailed("hash"));
}

/** SHAKE256 to `length` bytes (an integer in 1..`SHAKE256_MAX_LENGTH`). */
export function shake256(data: Uint8Array, length: number): Bytes {
  assertAnyBytes(data, "message");
  if (!Number.isSafeInteger(length) || length < 1 || length > SHAKE256_MAX_LENGTH) throw invalidInput("length", "range");
  return guard(() => nobleShake(data, { dkLen: length }) as Bytes, () => cryptoFailed("hash"));
}
