/**
 * AES-GCM (docs/design/e2ee.md §3.1): 256-bit keys, 96-bit IVs, 128-bit tags.
 *
 * `aesGcmSeal` draws a fresh random IV for every call; combined with a fresh 256-bit DEK per item (`sealEnvelope`),
 * a (key, IV) pair is never reused. `aesGcmEncrypt` takes an explicit IV for constructions that make IVs unique
 * themselves (HPKE's sequence-numbered nonces, the per-chunk counter of encrypted files in PR 8): its caller owns
 * that uniqueness.
 */
import { assertAnyBytes, assertBytes, decryptFailed, guardAsync, cryptoFailed, invalidInput, type E2eeInputLabel } from "../errors.ts";
import type { Bytes } from "./bytes.ts";
import { getCryptoProvider, randomBytes, type CryptoProvider } from "./provider.ts";

export const AES_256_KEY_LENGTH = 32;
export const AES_128_KEY_LENGTH = 16;
export const GCM_IV_LENGTH = 12;
export const GCM_TAG_LENGTH = 16;

function assertKey(key: unknown, allow128: boolean, what: E2eeInputLabel): asserts key is Uint8Array {
  if (!(key instanceof Uint8Array)) throw invalidInput(what, "type");
  if (key.length !== AES_256_KEY_LENGTH && !(allow128 && key.length === AES_128_KEY_LENGTH)) {
    throw invalidInput(what, "length", { expected: AES_256_KEY_LENGTH, got: key.length });
  }
}

/** A fresh random 256-bit key (a DEK). */
export const generateAesKey = (): Bytes => randomBytes(AES_256_KEY_LENGTH);

/**
 * Low-level AES-GCM encryption with an explicit IV; returns `ciphertext || tag`. `key` is 32 bytes (16 only with
 * `allowAes128`, which HPKE's RFC 9180 test suite uses). NEVER call twice with the same `(key, iv)`.
 *
 * Sizes: every key, IV and tag size is checked here, but the plaintext and AAD lengths are not bounded (AES-GCM
 * itself allows up to 2^36 − 32 bytes): the caller owns that bound. `sealEnvelope` caps the payload at
 * `E2EE_LIMITS.ct`; a direct caller of this primitive caps its own input.
 */
export async function aesGcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
  options: { provider?: CryptoProvider; allowAes128?: boolean } = {},
): Promise<Bytes> {
  assertKey(key, options.allowAes128 === true, "aesKey");
  assertBytes(iv, GCM_IV_LENGTH, "iv");
  assertAnyBytes(plaintext, "message");
  assertAnyBytes(aad, "aad");
  const provider = options.provider ?? getCryptoProvider();
  return guardAsync(() => provider.aesGcmEncrypt(key, iv, plaintext, aad), () => cryptoFailed("aead"));
}

/** Low-level AES-GCM decryption. Throws `E2eeDecryptFailed` (stage `aead`) when the tag does not verify. */
export async function aesGcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
  options: { provider?: CryptoProvider; allowAes128?: boolean } = {},
): Promise<Bytes> {
  assertKey(key, options.allowAes128 === true, "aesKey");
  assertBytes(iv, GCM_IV_LENGTH, "iv");
  assertAnyBytes(ciphertext, "ciphertext");
  if (ciphertext.length < GCM_TAG_LENGTH) throw invalidInput("ciphertext", "length", { expected: GCM_TAG_LENGTH, got: ciphertext.length });
  assertAnyBytes(aad, "aad");
  const provider = options.provider ?? getCryptoProvider();
  return guardAsync(() => provider.aesGcmDecrypt(key, iv, ciphertext, aad), () => decryptFailed({ stage: "aead" }));
}

/** AES-256-GCM with a fresh random 96-bit IV. Returns the IV and `ciphertext || tag`. */
export async function aesGcmSeal(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
  options: { provider?: CryptoProvider } = {},
): Promise<{ iv: Bytes; ct: Bytes }> {
  const iv = randomBytes(GCM_IV_LENGTH);
  const ct = await aesGcmEncrypt(key, iv, plaintext, aad, options);
  return { iv, ct };
}

/** Inverse of `aesGcmSeal`. */
export function aesGcmOpen(
  key: Uint8Array,
  iv: Uint8Array,
  ct: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
  options: { provider?: CryptoProvider } = {},
): Promise<Bytes> {
  return aesGcmDecrypt(key, iv, ct, aad, options);
}
