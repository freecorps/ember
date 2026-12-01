/**
 * `@freecorps/ember-e2ee/kt/witness`: the reference Key Transparency witness (docs/design/e2ee.md §10, item 3), to run
 * in its own Worker / account over its own storage (a Durable Object's SQLite: `sqlWitnessStorage`), served by
 * `witnessHttpHandler`.
 */
export {
  createReferenceWitness,
  entityVersion,
  httpWitness,
  isKtWitnessPolicy,
  KT_COSIG_SERVE_MAX_MS,
  KT_WITNESS_AUTH_HEADER,
  KT_WITNESS_TIMEOUT_MS,
  ktWitnessTimeoutMs,
  memoryWitnessStorage,
  quorumWitness,
  sqlWitnessStorage,
  witnessHttpHandler,
  type HttpWitnessOptions,
  type KeyTransparencyWitness,
  type KtQuorumMember,
  type KtQuorumOptions,
  type KtWitnessEntity,
  type ReferenceWitnessOptions,
  type WitnessCommit,
  type WitnessHttpOptions,
  type WitnessEntityRecord,
  type WitnessLogRecord,
  type WitnessRoot,
  type WitnessSql,
  type WitnessStorage,
} from "./witness.ts";
export { KT_COSIG_MAX_AGE_MS, ktPolicyHash, signKtPolicy, signWitnessCosig, verifyKtPolicy, verifyWitnessCosig, type KtSignedPolicy, type WitnessCosig } from "./sth.ts";
