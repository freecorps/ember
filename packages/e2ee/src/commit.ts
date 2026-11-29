/**
 * Key-committing wraps under a key that may come from something guessable (docs/design/e2ee.md §6.1, requirement of
 * PR 1): `prk = HKDF-Extract(salt, ikm)`, then an `encKey` and a `commitKey` under distinct labels, and a commitment
 * `HMAC-SHA256(commitKey, commitLabel ‖ 0x00 ‖ AAD)` checked in constant time BEFORE anything is decrypted. AES-GCM
 * alone is not key-committing: without the commitment a malicious server could build one ciphertext that opens under
 * several candidate passwords and learn which one is right by partitioning. Used by link grants (`grants.ts`), vault
 * slots (`custody/vault.ts`) and backups (`backup.ts`). Internal: never exported from an entry point.
 *
 * Wire layout of a wrap: `iv(12) ‖ commit(32) ‖ AES-256-GCM(encKey, iv, plaintext, AAD)`.
 */
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH, GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { hkdfExpand, hkdfExtract, hmacSha256 } from "./crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";

export const COMMIT_LENGTH = 32;

/** The labels of one purpose: HKDF infos of the two keys, and the commitment's own label. */
export type CommitLabels = { enc: Uint8Array; commit: Uint8Array; tag: Uint8Array };

/** The labels of a purpose `p`: `<p>:enc-key`, `<p>:commit-key`, `<p>:commit`. */
export const commitLabels = (purpose: string): CommitLabels => ({ enc: utf8(`${purpose}:enc-key`), commit: utf8(`${purpose}:commit-key`), tag: utf8(`${purpose}:commit`) });

export type CommitKeys = { encKey: Bytes; commitKey: Bytes };

/** `encKey` / `commitKey` from `HKDF-Extract(salt, ikm)` (zeroize both when done). */
export function committingKeys(ikm: Uint8Array, salt: Uint8Array | undefined, labels: CommitLabels): CommitKeys {
  const prk = hkdfExtract(salt, ikm);
  try {
    return { encKey: hkdfExpand(prk, labels.enc, 32), commitKey: hkdfExpand(prk, labels.commit, 32) };
  } finally {
    zeroize(prk);
  }
}

/** The commitment of `aad` under `commitKey`. */
export const commitment = (keys: Pick<CommitKeys, "commitKey">, labels: CommitLabels, aad: Uint8Array): Bytes => hmacSha256(keys.commitKey, concat(labels.tag, Uint8Array.of(0), aad));

/** `iv ‖ commit ‖ ct` (a fresh random IV: each key wraps one plaintext, see the callers). */
export async function commitSeal(keys: CommitKeys, labels: CommitLabels, plaintext: Uint8Array, aad: Uint8Array, provider?: CryptoProvider): Promise<Bytes> {
  const iv = randomBytes(GCM_IV_LENGTH);
  const ct = await aesGcmEncrypt(keys.encKey, iv, plaintext, aad, provider ? { provider } : {});
  return concat(iv, commitment(keys, labels, aad), ct);
}

/**
 * Inverse of `commitSeal`, expecting a plaintext of `length` bytes: the plaintext, or `null` on ANY failure (size,
 * commitment, tag). Never throws for an authentication failure, so callers fold it into their one indistinguishable
 * error after the same work.
 */
export async function commitOpen(keys: CommitKeys, labels: CommitLabels, wrapped: Uint8Array, aad: Uint8Array, length: number, provider?: CryptoProvider): Promise<Bytes | null> {
  if (!(wrapped instanceof Uint8Array) || wrapped.length !== GCM_IV_LENGTH + COMMIT_LENGTH + length + GCM_TAG_LENGTH) return null;
  // Commitment first, in constant time: no plaintext under a key the wrap does not commit to.
  if (!constantTimeEqual(commitment(keys, labels, aad), wrapped.subarray(GCM_IV_LENGTH, GCM_IV_LENGTH + COMMIT_LENGTH))) return null;
  try {
    const out = await aesGcmDecrypt(keys.encKey, wrapped.subarray(0, GCM_IV_LENGTH), wrapped.subarray(GCM_IV_LENGTH + COMMIT_LENGTH), aad, provider ? { provider } : {});
    if (out.length === length) return out;
    zeroize(out);
    return null;
  } catch {
    return null;
  }
}
