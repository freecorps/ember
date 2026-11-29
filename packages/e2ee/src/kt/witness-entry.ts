/**
 * `@freecorps/ember-e2ee/kt/witness`: the reference Key Transparency witness (docs/design/e2ee.md §10, item 3), to run
 * in its own Worker / account over its own storage (a Durable Object's SQLite: `sqlWitnessStorage`), served by
 * `witnessHttpHandler`.
 */
export {
  createReferenceWitness,
  entityVersion,
  httpWitness,
  KT_WITNESS_AUTH_HEADER,
  memoryWitnessStorage,
  sqlWitnessStorage,
  witnessHttpHandler,
  type KeyTransparencyWitness,
  type ReferenceWitnessOptions,
  type WitnessCommit,
  type WitnessHttpOptions,
  type WitnessEntityRecord,
  type WitnessLogRecord,
  type WitnessRoot,
  type WitnessSql,
  type WitnessStorage,
} from "./witness.ts";
