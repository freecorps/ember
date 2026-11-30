/**
 * Symmetric key wrapping under a 32-byte key (keyboxes for `org` / `scope` recipients, scope grants). Internal:
 * never exported from an entry point.
 */
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH, GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { concat, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdf } from "./crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { assertBytes, authFailureAs } from "./errors.ts";

const SALT_LENGTH = 32;

/** `salt(32) ‖ AES-256-GCM(HKDF(key, salt, info) → key ‖ iv, plaintext, aad)`: a fresh key and IV per wrap. */
export async function symWrap(wrappingKey: Uint8Array, info: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, provider?: CryptoProvider): Promise<Bytes> {
  assertBytes(wrappingKey, 32, "scopeKey");
  const salt = randomBytes(SALT_LENGTH);
  const okm = hkdf(wrappingKey, salt, info, 32 + GCM_IV_LENGTH);
  try {
    const ct = await aesGcmEncrypt(okm.subarray(0, 32), okm.subarray(32), plaintext, aad, provider ? { provider } : {});
    return concat(salt, ct);
  } finally {
    zeroize(okm);
  }
}

/** Inverse of `symWrap`: a wrong key or a tampered wrap is `failed()` (the caller's stage), never the AEAD's own. */
/** Bytes of a `symWrap` of `length` bytes (salt, ciphertext, tag): any other length never unwraps under any key. */
export const symWrapLength = (length: number): number => SALT_LENGTH + length + GCM_TAG_LENGTH;

export async function symUnwrap(wrappingKey: Uint8Array, info: Uint8Array, wrapped: Uint8Array, aad: Uint8Array, length: number, failed: () => Error, provider?: CryptoProvider): Promise<Bytes> {
  assertBytes(wrappingKey, 32, "scopeKey");
  if (wrapped.length !== SALT_LENGTH + length + GCM_TAG_LENGTH) throw failed();
  const okm = hkdf(wrappingKey, wrapped.subarray(0, SALT_LENGTH), info, 32 + GCM_IV_LENGTH);
  try {
    return await authFailureAs(() => aesGcmDecrypt(okm.subarray(0, 32), okm.subarray(32), wrapped.subarray(SALT_LENGTH), aad, provider ? { provider } : {}), failed);
  } finally {
    zeroize(okm);
  }
}
