/**
 * `@freecorps/ember-e2ee/envelope`: the `E2eeEnvelope` v1 contract (docs/design/e2ee.md §3.2, §9.1).
 *
 * Light on purpose: types, the `v.*` validator, a type guard and size constants. No cryptography (no `@noble/*`), so
 * any component, the Dashboard or the server can recognize and validate envelopes for free. Sealing and opening live
 * in the package root (`sealEnvelope` / `openEnvelope`) and, public-key only, in `@freecorps/ember-e2ee/seal`.
 *
 * The definition lives in the core (`@freecorps/ember-server/e2ee-envelope`), which checks every stored `_e2ee` with
 * it; this entry point re-exports it, so the schema hook (`.e2ee()`) and this package can never disagree.
 */
export {
  E2EE_ALG,
  E2EE_IV_LENGTH,
  E2EE_KC_LENGTH,
  E2EE_LIMITS,
  E2EE_TAG_LENGTH,
  E2EE_VERSION,
  E2EE_WK_LENGTH,
  E2EE_WKMS,
  e2eeEnvelopeValidator,
  isE2eeEnvelope,
  type E2eeEnvelope,
  type E2eeWkm,
  type PlainOrEncrypted,
} from "@freecorps/ember-server/e2ee-envelope";
