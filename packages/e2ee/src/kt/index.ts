/**
 * `@freecorps/ember-e2ee/kt`: Key Transparency for clients (docs/design/e2ee.md §10). Verify a user's or an org's
 * sigchain against the log's proofs and an independent witness (`verifyUserWithKt` / `verifyOrgWithKt`), keep the
 * log pin, reach a witness over HTTP, gossip STHs, and the formats (map keys, entries, proofs, STHs, IdP assertions).
 * The reference witness is `@freecorps/ember-e2ee/kt/witness`; the log engine `@freecorps/ember-e2ee/kt/core`.
 * Pure: browsers, React Native, Workers, Node.
 */
export { assertWitnessForMode, ktCovers, verifyOrgWithKt, verifyUserWithKt, verifyWithKt, type KtResult, type KtStatus, type KtVerifyOptions } from "./verify.ts";
export { directoryLogId, logNamespace, orgLogId, type KtHead, type KtProofBundle, type KtSubmission, type KtSubmittedEpoch, type KtSubmittedUpdate, type KtWitnessPolicy } from "./core.ts";
export {
  isLogId,
  isSignedSth,
  issueIdpAssertion,
  ktLeafData,
  ktLeafHash,
  ktPinFromJSON,
  ktPinToJSON,
  MAX_LOG_ID_BYTES,
  sameSth,
  verifyIdpAssertion,
  verifySthSignature,
  type IdpAssertionBinding,
  type IdpKeys,
  type KtLogLeaf,
  type KtLogPin,
  type SignedSth,
} from "./sth.ts";
export {
  decodeSmtProof,
  encodeMapEntry,
  encodeSmtProof,
  isMapEntry,
  mapEntryHash,
  mapKey,
  SMT_DEPTH,
  SMT_EMPTY,
  smtRootAfter,
  verifySmtEntry,
  verifySmtProof,
  type MapEntry,
  type SmtLookup,
  type SmtProof,
} from "./smt.ts";
export { merkleEmptyRoot, merkleLeafHash, merkleNodeHash, verifyMerkleConsistency, verifyMerkleInclusion } from "./merkle.ts";
export { compareGossip, decodeGossip, encodeGossip, httpWitness, KT_GOSSIP_CHANNEL, type KeyTransparencyWitness, type KtWitnessEntity } from "./witness.ts";
export { KT_SPLIT_VIEW_REASONS, KT_SUPERSEDED_REASONS, KT_UNAUTHENTICATED_REASONS, KT_WITNESS_REASONS } from "../errors.ts";
