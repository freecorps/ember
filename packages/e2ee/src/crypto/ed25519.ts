/**
 * Signatures (docs/design/e2ee.md §3.1): sigchains, cross-signing, Key Transparency, backup manifests.
 *
 * - Raw Ed25519 (RFC 8032), verified strictly (`zip215: false`: canonical encodings only, no malleable signatures).
 * - `sign` / `verify`: the package's domain-separated scheme, with two suites:
 *   - `classic`: Ed25519;
 *   - `pq-hybrid`: Ed25519 + ML-DSA-65. Verification requires BOTH signatures to be valid; both are always checked
 *     (no short-circuit), and the result is their AND.
 *
 * What is signed (identical bytes for both components of the hybrid):
 *
 *   M' = "ember-e2ee:sig:v1" || 0x00 || suite || 0x00 || I2OSP(len(context), 2) || context || I2OSP(len(pk), 2) || pk || message
 *
 * `suite` is `"ed25519"` or `"ed25519+ml-dsa-65"` and `pk` the full (composite) public key. Binding both means a
 * component signature cannot be stripped from a hybrid one and replayed as a `classic` signature, nor moved to
 * another composite key that shares one component. `context` (1..255 bytes of UTF-8, e.g. `"sigchain:user"`)
 * separates the protocol messages from one another. ML-DSA additionally gets the FIPS 204 context
 * `"ember-e2ee:sig:v1"`.
 *
 * Key formats (`pq-hybrid`): secret key = Ed25519 seed (32) || ML-DSA-65 seed ξ (32) = 64 bytes; public key =
 * Ed25519 (32) || ML-DSA-65 (1952) = 1984 bytes; signature = Ed25519 (64) || ML-DSA-65 (3309) = 3373 bytes.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { assertAnyBytes, assertBytes, cryptoFailed, fail, guard, invalidInput } from "../errors.ts";
import { concat, i2osp, isWellFormed, utf8, zeroize, type Bytes } from "./bytes.ts";
import { ML_DSA_65, mlDsa65Keygen, mlDsa65Sign, mlDsa65Verify } from "./pq.ts";
import { randomBytes } from "./provider.ts";

export const ED25519 = Object.freeze({ publicKey: 32, secretKey: 32, signature: 64 });

// ------------------------------------------------------------------------------------------- raw Ed25519

/** Ed25519 key pair; `seed` (32 bytes, RFC 8032 secret key) makes it deterministic. */
export function ed25519Keygen(seed?: Uint8Array): { publicKey: Bytes; secretKey: Bytes } {
  const secretKey = seed ? new Uint8Array(seed) : randomBytes(ED25519.secretKey);
  assertBytes(secretKey, ED25519.secretKey, "seed");
  return { secretKey, publicKey: ed25519PublicKey(secretKey) };
}

export function ed25519PublicKey(secretKey: Uint8Array): Bytes {
  assertBytes(secretKey, ED25519.secretKey, "secretKey");
  return guard(() => ed25519.getPublicKey(secretKey) as Bytes, () => cryptoFailed("sign"));
}

/** RFC 8032 Ed25519 signature (deterministic). */
export function ed25519Sign(secretKey: Uint8Array, message: Uint8Array): Bytes {
  assertBytes(secretKey, ED25519.secretKey, "secretKey");
  assertAnyBytes(message, "message");
  return guard(() => ed25519.sign(message, secretKey) as Bytes, () => cryptoFailed("sign"));
}

/** Strict RFC 8032 verification. `false` for an invalid signature or a public key that is not a valid point. */
export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  assertBytes(publicKey, ED25519.publicKey, "publicKey");
  assertAnyBytes(message, "message");
  assertBytes(signature, ED25519.signature, "signature");
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false }) === true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------------- suites

export type SignatureSuite = "classic" | "pq-hybrid";
export type SigningKeyPair = { suite: SignatureSuite; publicKey: Bytes; secretKey: Bytes };

export const SIGNATURE_SIZES = Object.freeze({
  classic: Object.freeze({ publicKey: ED25519.publicKey, secretKey: ED25519.secretKey, signature: ED25519.signature }),
  "pq-hybrid": Object.freeze({
    publicKey: ED25519.publicKey + ML_DSA_65.publicKey,
    secretKey: ED25519.secretKey + ML_DSA_65.seed,
    signature: ED25519.signature + ML_DSA_65.signature,
  }),
});

const SIG_LABEL = "ember-e2ee:sig:v1";
const SIG_LABEL_BYTES = utf8(SIG_LABEL);
const SUITE_LABEL: Record<SignatureSuite, string> = { classic: "ed25519", "pq-hybrid": "ed25519+ml-dsa-65" };
const MAX_CONTEXT = 255;

function suiteOf(suite: unknown): SignatureSuite {
  if (suite !== "classic" && suite !== "pq-hybrid") throw fail("E2eeUnsupported", { what: "suite" });
  return suite;
}

function contextBytes(context: unknown): Bytes {
  if (typeof context !== "string" || !isWellFormed(context)) throw invalidInput("context", "type");
  const b = utf8(context);
  if (b.length < 1 || b.length > MAX_CONTEXT) throw invalidInput("context", "length", { expected: MAX_CONTEXT, got: b.length });
  return b;
}

/** The exact bytes both components sign (see the module comment). */
export function signedMessage(suite: SignatureSuite, context: string, publicKey: Uint8Array, message: Uint8Array): Bytes {
  const ctx = contextBytes(context);
  return concat(SIG_LABEL_BYTES, Uint8Array.of(0), utf8(SUITE_LABEL[suite]), Uint8Array.of(0), i2osp(ctx.length, 2), ctx, i2osp(publicKey.length, 2), publicKey, message);
}

/** A signing key pair for `suite`; `seed` (32 bytes classic, 64 hybrid) makes it deterministic. */
export function generateSigningKeyPair(suite: SignatureSuite, seed?: Uint8Array): SigningKeyPair {
  const s = suiteOf(suite);
  const secretKey = seed ? new Uint8Array(seed) : randomBytes(SIGNATURE_SIZES[s].secretKey);
  assertBytes(secretKey, SIGNATURE_SIZES[s].secretKey, "seed");
  return { suite: s, secretKey, publicKey: signingPublicKey(s, secretKey) };
}

/** The public key of a signing secret key. */
export function signingPublicKey(suite: SignatureSuite, secretKey: Uint8Array): Bytes {
  const s = suiteOf(suite);
  assertBytes(secretKey, SIGNATURE_SIZES[s].secretKey, "secretKey");
  if (s === "classic") return ed25519PublicKey(secretKey);
  const dsa = mlDsa65Keygen(secretKey.subarray(ED25519.secretKey));
  zeroize(dsa.secretKey);
  return concat(ed25519PublicKey(secretKey.subarray(0, ED25519.secretKey)), dsa.publicKey);
}

/** Signs `message` under `context` (see the module comment for the exact bytes). */
export function sign(suite: SignatureSuite, secretKey: Uint8Array, context: string, message: Uint8Array): Bytes {
  const s = suiteOf(suite);
  assertBytes(secretKey, SIGNATURE_SIZES[s].secretKey, "secretKey");
  assertAnyBytes(message, "message");
  if (s === "classic") return ed25519Sign(secretKey, signedMessage(s, context, ed25519PublicKey(secretKey), message));
  const edSecret = secretKey.subarray(0, ED25519.secretKey);
  // The ML-DSA secret key is expanded from its seed for this signature only.
  const dsa = mlDsa65Keygen(secretKey.subarray(ED25519.secretKey));
  try {
    const m = signedMessage(s, context, concat(ed25519PublicKey(edSecret), dsa.publicKey), message);
    const edSig = ed25519Sign(edSecret, m);
    const pqSig = mlDsa65Sign(dsa.secretKey, m, { context: SIG_LABEL_BYTES });
    return concat(edSig, pqSig);
  } finally {
    zeroize(dsa.secretKey);
  }
}

/**
 * Verifies a signature made by `sign`. For `pq-hybrid`, `true` only when the Ed25519 AND the ML-DSA-65 signatures
 * are both valid. Wrong sizes throw `E2eeInvalidInput`; a well-formed but invalid signature returns `false`.
 */
export function verify(suite: SignatureSuite, publicKey: Uint8Array, context: string, message: Uint8Array, signature: Uint8Array): boolean {
  const s = suiteOf(suite);
  const sizes = SIGNATURE_SIZES[s];
  assertBytes(publicKey, sizes.publicKey, "publicKey");
  assertAnyBytes(message, "message");
  assertBytes(signature, sizes.signature, "signature");
  const m = signedMessage(s, context, publicKey, message);
  if (s === "classic") return ed25519Verify(publicKey, m, signature);
  const edOk = ed25519Verify(publicKey.subarray(0, ED25519.publicKey), m, signature.subarray(0, ED25519.signature));
  const pqOk = mlDsa65Verify(publicKey.subarray(ED25519.publicKey), m, signature.subarray(ED25519.signature), { context: SIG_LABEL_BYTES });
  // Both are computed; neither result is skipped.
  return edOk && pqOk;
}

/** `verify`, throwing `E2eeSignatureInvalid` instead of returning `false`. */
export function assertSignature(suite: SignatureSuite, publicKey: Uint8Array, context: string, message: Uint8Array, signature: Uint8Array): void {
  if (!verify(suite, publicKey, context, message, signature)) throw fail("E2eeSignatureInvalid", { suite });
}
