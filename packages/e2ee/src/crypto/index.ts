/**
 * `@freecorps/ember-e2ee/crypto`: the primitives under the envelopes (docs/design/e2ee.md §3.1). Pure JS + WebCrypto;
 * no Node-only or Cloudflare API.
 */
export * from "./aad.ts";
export * from "./aes.ts";
export * from "./blind-index.ts";
export { compareBytes, concat, constantTimeEqual, fromHex, hex, isAllZero, isWellFormed, zeroize, type Bytes } from "./bytes.ts";
export * from "./ed25519.ts";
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
  type KeySchedule,
} from "./hpke.ts";
export * from "./pq.ts";
export { getCryptoProvider, nobleProvider, randomBytes, setCryptoProvider, webCryptoProvider, type CryptoProvider } from "./provider.ts";
export * from "./scrypt.ts";
