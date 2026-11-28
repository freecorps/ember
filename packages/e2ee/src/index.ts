/**
 * `@freecorps/ember-e2ee`: end-to-end encryption for Ember (docs/design/e2ee.md).
 *
 * - `/envelope`: the `E2eeEnvelope` contract (types, validator, guard), with no cryptography;
 * - `/seal`: zero-access sealing to a public key (no private key handled);
 * - `/crypto`: the primitives (AES-256-GCM, HPKE classic / X-Wing, ML-KEM-768, ML-DSA-65, Ed25519 and the hybrid
 *   signature, scrypt, HKDF, the canonical AAD, blind indexes);
 * - here: all of the above plus `sealEnvelope` / `openEnvelope` and the errors.
 */
export * from "./envelope.ts";
export * from "./envelope-crypto.ts";
export { sealToPublicKey, PUBLIC_KEY_LENGTH, type E2eePublicWkm, type SealToPublicKeyOptions } from "./seal.ts";
export {
  e2eeErrors,
  E2EE_ERROR_CODES,
  isE2eeError,
  type E2eeAadComponent,
  type E2eeAadReason,
  type E2eeCryptoStage,
  type E2eeEnvelopeReason,
  type E2eeErrorCode,
  type E2eeInputLabel,
  type E2eeInputReason,
  type E2eeStage,
  type E2eeUnavailableWhat,
  type E2eeUnsupportedWhat,
} from "./errors.ts";
export * from "./crypto/index.ts";
