/**
 * `@freecorps/ember-e2ee/kt`: Key Transparency for clients (docs/design/e2ee.md §10). Verify a user's or an org's
 * sigchain against the log's proofs and an independent witness (`verifyUserWithKt` / `verifyOrgWithKt`), keep the
 * log pin, reach one witness over HTTP or a quorum of them (`quorumWitness`, cosignatures checked against pinned
 * keys), gossip STHs between clients (`ktGossipChannel` on the server, `createKtGossip` on clients), and the formats (map keys, entries, proofs, STHs, IdP assertions).
 * The reference witness is `@freecorps/ember-e2ee/kt/witness`; the log engine `@freecorps/ember-e2ee/kt/core`.
 * Pure: browsers, React Native, Workers, Node.
 */
export { assertWitnessForMode, ktCovers, verifyOrgWithKt, verifyUserWithKt, verifyWithKt, type KtResult, type KtStatus, type KtVerifyOptions } from "./verify.ts";
export { directoryLogId, logNamespace, orgLogId, type KtHead, type KtProofBundle, type KtSubmission, type KtSubmittedEpoch, type KtSubmittedUpdate, type KtWitnessPolicy } from "./core.ts";
export {
  isLogId,
  isSignedSth,
  issueIdpAssertion,
  isWitnessCosig,
  isWitnessId,
  KT_COSIG_MAX_AGE_MS,
  ktLeafData,
  ktLeafHash,
  ktPinFromJSON,
  ktPinToJSON,
  MAX_LOG_ID_BYTES,
  sameSth,
  verifyIdpAssertion,
  verifyKtPolicy,
  verifySthSignature,
  verifyWitnessCosig,
  type IdpAssertionBinding,
  type IdpKeys,
  type KtLogLeaf,
  type KtLogPin,
  type KtSignedPolicy,
  type SignedSth,
  type WitnessCosig,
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
export {
  compareGossip,
  decodeGossip,
  decodeGossipCosigned,
  encodeGossip,
  httpWitness,
  KT_GOSSIP_CHANNEL,
  quorumWitness,
  type HttpWitnessOptions,
  type KeyTransparencyWitness,
  type KtQuorumMember,
  type KtQuorumOptions,
  type KtWitnessEntity,
} from "./witness.ts";
export {
  createKtGossip,
  KT_GOSSIP_INTERVAL_MS,
  KT_GOSSIP_MAX_PAYLOAD,
  ktGossipChannel,
  ktGossipChannelName,
  type KtGossip,
  type KtGossipChannelLike,
  type KtGossipHead,
  type KtGossipOptions,
  type KtGossipTransport,
} from "./gossip.ts";
export { KT_SPLIT_VIEW_REASONS, KT_SUPERSEDED_REASONS, KT_UNAUTHENTICATED_REASONS, KT_WITNESS_REASONS, KT_WITNESS_STORAGE_REASONS } from "../errors.ts";
