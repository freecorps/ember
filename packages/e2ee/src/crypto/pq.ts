/**
 * Post-quantum primitives from `@noble/post-quantum` (pure JS, no WASM: Workers, browsers, Node, Expo Go):
 * - ML-KEM-768 (FIPS 203) and ML-DSA-65 (FIPS 204);
 * - X-Wing (draft-connolly-cfrg-xwing-kem): the hybrid KEM X25519 + ML-KEM-768, combined with SHA3-256 and the
 *   label `\.//^\`. noble ships it as `ml_kem768_x25519` (checked against the draft's test vectors in
 *   test/pq.test.ts). It is the KEM of the `pq-hybrid` suite (`wkm: "hpke-x25519-mlkem768"`).
 *
 * Every size is checked before noble sees the input, and noble's errors never escape (they could quote an input).
 */
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { assertAnyBytes, assertBytes, cryptoFailed, decryptFailed, guard, invalidInput } from "../errors.ts";
import type { Bytes } from "./bytes.ts";
import { randomBytes } from "./provider.ts";

export type KemKeyPair = { publicKey: Bytes; secretKey: Bytes };

// ------------------------------------------------------------------------------------------- ML-KEM-768

export const ML_KEM_768 = Object.freeze({ publicKey: 1184, secretKey: 2400, cipherText: 1088, sharedSecret: 32, seed: 64, encapRandom: 32 });

/** ML-KEM-768 key pair; `seed` (64 bytes, `d || z`) makes it deterministic (FIPS 203 KeyGen_internal). */
export function mlKem768Keygen(seed?: Uint8Array): KemKeyPair {
  const s = seed ?? randomBytes(ML_KEM_768.seed);
  assertBytes(s, ML_KEM_768.seed, "seed");
  try {
    const { publicKey, secretKey } = guard(() => ml_kem768.keygen(s), () => cryptoFailed("kem"));
    return { publicKey: publicKey as Bytes, secretKey: secretKey as Bytes };
  } finally {
    if (!seed) s.fill(0);
  }
}

/** Encapsulates to an ML-KEM-768 public key. `randomness` (32 bytes, FIPS 203 `m`) is for test vectors only. */
export function mlKem768Encapsulate(publicKey: Uint8Array, randomness?: Uint8Array): { cipherText: Bytes; sharedSecret: Bytes } {
  assertBytes(publicKey, ML_KEM_768.publicKey, "publicKey");
  if (randomness !== undefined) assertBytes(randomness, ML_KEM_768.encapRandom, "randomness");
  // Our CSPRNG first (`E2eeCryptoUnavailable` without one), so noble never reaches for its own: a missing CSPRNG
  // must not surface as a bad public key.
  const m = randomness ?? randomBytes(ML_KEM_768.encapRandom);
  try {
    // noble runs FIPS 203's encapsulation key check (§7.2) and throws when it fails.
    const r = guard(() => ml_kem768.encapsulate(publicKey, m), () => invalidInput("publicKey", "format"));
    return { cipherText: r.cipherText as Bytes, sharedSecret: r.sharedSecret as Bytes };
  } finally {
    if (randomness === undefined) m.fill(0);
  }
}

/** Decapsulates (implicit rejection: a modified ciphertext yields an unrelated secret, never an error). */
export function mlKem768Decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Bytes {
  assertBytes(cipherText, ML_KEM_768.cipherText, "ciphertext");
  assertBytes(secretKey, ML_KEM_768.secretKey, "secretKey");
  return guard(() => ml_kem768.decapsulate(cipherText, secretKey) as Bytes, () => invalidInput("secretKey", "format"));
}

// ------------------------------------------------------------------------------------------- X-Wing

export const XWING = Object.freeze({ publicKey: 1216, secretKey: 32, cipherText: 1120, sharedSecret: 32, encapRandom: 64 });

/** X-Wing key pair: the secret key is the 32-byte seed (draft §"Key generation"); `seed` makes it deterministic. */
export function xwingKeygen(seed?: Uint8Array): KemKeyPair {
  const s = seed ?? randomBytes(XWING.secretKey);
  assertBytes(s, XWING.secretKey, "seed");
  try {
    const { publicKey, secretKey } = guard(() => ml_kem768_x25519.keygen(s), () => cryptoFailed("kem"));
    return { publicKey: publicKey as Bytes, secretKey: secretKey as Bytes };
  } finally {
    if (!seed) s.fill(0);
  }
}

/** The public key of an X-Wing secret key (seed). */
export function xwingPublicKey(secretKey: Uint8Array): Bytes {
  assertBytes(secretKey, XWING.secretKey, "secretKey");
  return guard(() => ml_kem768_x25519.getPublicKey(secretKey) as Bytes, () => cryptoFailed("kem"));
}

/** X-Wing Encapsulate. `eseed` (64 bytes) is EncapsulateDerand's, for test vectors only. */
export function xwingEncapsulate(publicKey: Uint8Array, eseed?: Uint8Array): { cipherText: Bytes; sharedSecret: Bytes } {
  assertBytes(publicKey, XWING.publicKey, "publicKey");
  if (eseed !== undefined) assertBytes(eseed, XWING.encapRandom, "randomness");
  const e = eseed ?? randomBytes(XWING.encapRandom);
  try {
    const r = guard(() => ml_kem768_x25519.encapsulate(publicKey, e), () => invalidInput("publicKey", "format"));
    return { cipherText: r.cipherText as Bytes, sharedSecret: r.sharedSecret as Bytes };
  } finally {
    if (eseed === undefined) e.fill(0);
  }
}

/**
 * X-Wing Decapsulate. The ciphertext is untrusted (it comes from an envelope): one noble refuses (a low-order X25519
 * part) fails as `E2eeDecryptFailed` (stage `kem`), like any other tampered ciphertext.
 */
export function xwingDecapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Bytes {
  assertBytes(cipherText, XWING.cipherText, "ciphertext");
  assertBytes(secretKey, XWING.secretKey, "secretKey");
  return guard(() => ml_kem768_x25519.decapsulate(cipherText, secretKey) as Bytes, () => decryptFailed({ stage: "kem" }));
}

// ------------------------------------------------------------------------------------------- ML-DSA-65

export const ML_DSA_65 = Object.freeze({ publicKey: 1952, secretKey: 4032, signature: 3309, seed: 32 });
/** FIPS 204 limits the context string to 255 bytes. */
export const ML_DSA_MAX_CONTEXT = 255;

/** ML-DSA-65 key pair; `seed` (32 bytes, FIPS 204 ξ) makes it deterministic. */
export function mlDsa65Keygen(seed?: Uint8Array): KemKeyPair {
  const s = seed ?? randomBytes(ML_DSA_65.seed);
  assertBytes(s, ML_DSA_65.seed, "seed");
  try {
    const { publicKey, secretKey } = guard(() => ml_dsa65.keygen(s), () => cryptoFailed("sign"));
    return { publicKey: publicKey as Bytes, secretKey: secretKey as Bytes };
  } finally {
    if (!seed) s.fill(0);
  }
}

export type MlDsaSignOptions = {
  /** FIPS 204 context string (≤ 255 bytes). */
  context?: Uint8Array;
  /** Test vectors only: `false` signs deterministically. Default: hedged (fresh 32 random bytes). */
  deterministic?: boolean;
};

function assertContext(context: Uint8Array | undefined): void {
  if (context === undefined) return;
  assertAnyBytes(context, "context");
  if (context.length > ML_DSA_MAX_CONTEXT) throw invalidInput("context", "length", { expected: ML_DSA_MAX_CONTEXT, got: context.length });
}

/** ML-DSA-65 (pure, external interface) signature of `message` with the 4032-byte secret key. */
export function mlDsa65Sign(secretKey: Uint8Array, message: Uint8Array, options: MlDsaSignOptions = {}): Bytes {
  assertBytes(secretKey, ML_DSA_65.secretKey, "secretKey");
  assertAnyBytes(message, "message");
  assertContext(options.context);
  const extraEntropy = options.deterministic ? (false as const) : randomBytes(32);
  try {
    return guard(
      () => ml_dsa65.sign(message, secretKey, options.context ? { context: options.context, extraEntropy } : { extraEntropy }) as Bytes,
      () => cryptoFailed("sign"),
    );
  } finally {
    if (extraEntropy) extraEntropy.fill(0);
  }
}

/** ML-DSA-65 verification. `false` for a wrong signature (and for one noble cannot even decode). */
export function mlDsa65Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, options: { context?: Uint8Array } = {}): boolean {
  assertBytes(publicKey, ML_DSA_65.publicKey, "publicKey");
  assertAnyBytes(message, "message");
  assertBytes(signature, ML_DSA_65.signature, "signature");
  assertContext(options.context);
  try {
    return ml_dsa65.verify(signature, message, publicKey, options.context ? { context: options.context } : {}) === true;
  } catch {
    return false;
  }
}
