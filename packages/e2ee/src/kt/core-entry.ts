/**
 * `@freecorps/ember-e2ee/kt/core`: the Key Transparency log engine (docs/design/e2ee.md §10) over any synchronous
 * store: what `e2eeComponent` runs over its rows, here for custom logs, tests and benchmarks (`MemoryKtLog`), plus
 * the Merkle and SMT building blocks.
 */
export {
  consistencyBetween,
  directoryLogId,
  isKtLogIdShape,
  KT_BATCH_BUDGET,
  KT_LIMITS,
  KT_WITNESS_MAX_BODY_BYTES,
  ktAssertionRefusal,
  ktByteLimits,
  ktLinkBytes,
  ktPolicyMismatch,
  ktWitnessPolicy,
  logNamespace,
  MemoryKtLog,
  nextStep,
  orgLogId,
  proofBundle,
  publishBatch,
  sthAt,
  submissionFrom,
  type KtAdmissionPolicy,
  type KtBatchOptions,
  type KtBatchResult,
  type KtBlockedStep,
  type KtBlockReason,
  type KtBudget,
  type KtChainSource,
  type KtHead,
  type KtLimits,
  type KtLogState,
  type KtLogStore,
  type KtProofBundle,
  type KtStoredUpdate,
  type KtSubmission,
  type KtSubmittedEpoch,
  type KtSubmittedUpdate,
  type KtWitnessPolicy,
} from "./core.ts";
export { emptyFrontier, frontierAppend, frontierRoot, isFrontier, MemoryMerkleTree, merkleAppend, merkleConsistencyProof, merkleInclusionProof, merkleRoot, type MerkleFrontier, type MerkleNodeAccessor } from "./merkle.ts";
export { MemorySmt, smtProve, smtPut, smtStoredRoot, type SmtNode, type SmtStore } from "./smt.ts";
export { signSth } from "./sth.ts";
