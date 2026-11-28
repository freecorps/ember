/**
 * `@freecorps/ember-e2ee/crypto`: the primitives under the envelopes (docs/design/e2ee.md §3.1). Pure JS + WebCrypto;
 * no Node-only or Cloudflare API. Named exports only (no `export *`): a helper a module adds stays internal until it is
 * listed here (`test/exports.test.ts` pins the exact surface of every entry point).
 */
export {
  AAD_LABEL_PAYLOAD,
  AAD_LABEL_WK,
  type AadContext,
  canonicalFiles,
  encodeAad,
  encodeEpoch,
  PAYLOAD_DIGEST_LENGTH,
} from "./aad.ts";
export {
  AES_128_KEY_LENGTH,
  AES_256_KEY_LENGTH,
  aesGcmDecrypt,
  aesGcmEncrypt,
  aesGcmOpen,
  aesGcmSeal,
  GCM_IV_LENGTH,
  GCM_TAG_LENGTH,
  generateAesKey,
} from "./aes.ts";
export {
  BLIND_INDEX_LENGTH,
  blindIndex,
  blindIndexBytes,
  blindIndexEquals,
  blindIndexKey,
  type BlindIndexNormalization,
  normalizeBlindIndexValue,
} from "./blind-index.ts";
export { compareBytes, concat, constantTimeEqual, fromHex, hex, isAllZero, isWellFormed, zeroize, type Bytes } from "./bytes.ts";
export {
  assertSignature,
  ED25519,
  ed25519Keygen,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  generateSigningKeyPair,
  sign,
  SIGNATURE_SIZES,
  type SignatureSuite,
  signedMessage,
  type SigningKeyPair,
  signingPublicKey,
  verify,
} from "./ed25519.ts";
export { hkdf, hkdfExpand, hkdfExtract, hmacSha256, sha256, sha3_256, shake256 } from "./hkdf.ts";
export {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  DHKEM_X25519_HKDF_SHA256,
  generateHpkeKeyPair,
  HPKE_CLASSIC,
  HPKE_PQ_HYBRID,
  HpkeContext,
  hpkeOpen,
  hpkePublicKey,
  hpkeSeal,
  KDF_HKDF_SHA256,
  keySchedule,
  setupBaseR,
  setupBaseS,
  XWING_KEM,
  type HpkeAead,
  type HpkeKem,
  type HpkeOptions,
  type HpkeSealOptions,
  type HpkeSuite,
  type HpkeRole,
  type HpkeRecipientContext,
  type HpkeSenderContext,
  type KeySchedule,
} from "./hpke.ts";
export {
  type KemKeyPair,
  ML_DSA_65,
  ML_DSA_MAX_CONTEXT,
  ML_KEM_768,
  mlDsa65Keygen,
  mlDsa65Sign,
  mlDsa65Verify,
  type MlDsaSignOptions,
  mlKem768Decapsulate,
  mlKem768Encapsulate,
  mlKem768Keygen,
  XWING,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeygen,
  xwingPublicKey,
} from "./pq.ts";
export { getCryptoProvider, nobleProvider, randomBytes, setCryptoProvider, webCryptoProvider, type CryptoProvider } from "./provider.ts";
export {
  decodeScryptParams,
  deriveScryptKey,
  encodeScryptParams,
  newScryptParams,
  SCRYPT_DEFAULTS,
  SCRYPT_HARD_LIMITS,
  SCRYPT_LIMITS,
  type ScryptLimitOverrides,
  scryptMemory,
  type ScryptParams,
  type ScryptProgress,
  scryptRaw,
  validateScryptParams,
} from "./scrypt.ts";
