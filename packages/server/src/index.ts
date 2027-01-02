export * from "./driver.ts";
export * from "./errors.ts";
export { answerCopy, answerText, argsKey, checkAnswer, MAX_ANSWER_BYTES, notEncodable, sendableError } from "./answer.ts";
export * from "./types.ts";
export * from "./schema.ts";
export type { DocValidator, ExportedTable, StoredDocValidator, SystemFieldValidators, ValidatorJSON } from "./introspect.ts";
export {
  dueBinding,
  DUE_BATCH_DEFAULT,
  DUE_BATCH_MAX,
  DUE_COALESCE_MAX_MS,
  DUE_MAX_ATTEMPTS_MAX,
  type CheckDueHandlers,
  type DueArgs,
  type DueHandlerCheck,
  type DueHandlerReference,
  type DueOptions,
  type DueResult,
  type DueSpec,
} from "./due.ts";
export { coldPrefix } from "./files.ts";
export { COLD_LIMITS, fileText, groupsOfLines, readLine, type ColdFile, type ColdGroup, type ColdLine, type ColdMark, type ColdStatus, type ColdStore, type ColdTableStatus } from "./cold.ts";
export { COLD_READ, ColdContent, ColdMiss, type ColdReader } from "./cold-read.ts";
export { readShardRows, retainRules, writeRetained, type RetainManifest, type RetainOptions, type RetainOptionsOf, type RetainRule, type RetainTime } from "./retain.ts";
export {
  GLOBAL_INDEXES_MAX,
  globalIndexId,
  type DirectoryReader,
  type GlobalIndexClaimant,
  type GlobalIndexKey,
  type GlobalIndexName,
  type GlobalIndexPage,
  type GlobalIndexSpec,
} from "./global-index.ts";
/** @internal Range routing between a Worker and its objects (#225). */
export { rangeOutcomeGeneration, rangeOutcomePlan, rangeRetryKey, rangeRetry, type RangeRetryKey, type RangeOutcome, type RangePrior, type RangeRetry } from "./range-retry.ts";
export { frozenRangeMarker, frozenRangePrior, verifyRangeHistory, rangeObserver, verifyRangeRestart, type RangeRestart, type FrozenRange, type FrozenReply } from "./range-history.ts";
export { mutationHome } from "./range-ids.ts";
export { checkInitialPoint } from "./range-groups.ts";
export { rangeArguments, rangeQueryPoint, rangeRootArguments } from "./range-arguments.ts";
export { rangeRefusal, type RangeRefusal } from "./range-refusal.ts";
export { RangeCache } from "./range-cache.ts";
export { RangePointReader, type RangePoint, type PointSource, type PointProof } from "./range-point.ts";
export { pristineRangeStorage, prepareRootStorage, queryRootStorage, mutateRootStorage } from "./range-storage.ts";
export { catalogIdentity, readCatalogRecords, ordinaryCatalogWrite } from "./range-creation.ts";
export { resumeCatalogIssue, type CatalogReply, type CatalogDecision, type CatalogTransport } from "./range-creation.ts";
export { advanceCatalogIssue, catalogIssueTarget, type CatalogIssue, type CatalogProof } from "./range-creation.ts";
export { validCatalogScope, canEnableCatalog, catalogClaim, type CatalogScope, type LegacyProbe, type CatalogRecord, type ClaimEvidence } from "./range-creation.ts";
export { advanceOwner, type InitialOwner, advanceCreation, creationJournal, type CreationKey, type CreationJournal, type CreationAck } from "./range-creation.ts";
export { RangeTable, admitsRange, type RangeMap, type RangeRoute, type RangeBinding, type RangeEntry } from "./range-map.ts";
export * from "./gidx.ts";
export * from "./projection.ts";
export * from "./projection-state.ts";
export * from "./projection-read.ts";
export * from "./projection-feed.ts";
export type { HopAnswer, HopAsk } from "./projection-hop.ts";
export * from "./projection-target.ts";
export { directoryReader, type DirectoryReaderOptions } from "./global-lookup.ts";
export { DUE_TABLE, DUE_PARKED_MAX, DUE_COUNT_MAX, DUE_DDL, DueStore, dueBindingsOf, dueKeys, dueAt, dueTimeOfKey, dueLeaseOf, sameDueFields, type DueBinding, type DueKeys, type DueEntry, type DuePolicy, type DueNext, type DueParkedRow, type DuePostCheck } from "./due-state.ts";
export {
  BLIND_INDEX_PREFIX,
  blindIndexField,
  E2EE_FIELD,
  e2eeClientManifest,
  e2eeFunctionProblem,
  e2eeQueryOverlaps,
  readsEncrypted,
  returnTables,
  storedDocument,
  type BlindIndexNormalization,
  type E2eeClientManifest,
  type E2eeClientTable,
  type E2eeManifest,
  type E2eeScope,
  type E2eeTableConfig,
} from "./e2ee.ts";
export {
  E2EE_LIMITS,
  E2EE_WKMS,
  e2eeEnvelopeValidator,
  isE2eeEnvelope,
  type E2eeEnvelope,
  type E2eeWkm,
  type PlainOrEncrypted,
} from "./e2ee-envelope.ts";
export * from "./indexKinds.ts";
export { searchIndexKind, tokenize, searchTerms, searchMatch, SEARCH_MAX_RESULTS, type SearchIndexConfig, type SearchTokenizer, type SearchIndexTypeInfo, type SearchFilter, type SearchFilterFinal, type SearchFilterBuilder } from "./search.ts";
export * from "./external.ts";
export * from "./vector.ts";
export * from "./aiSearch.ts";
export * from "./functions.ts";
export {
  authCommandResult,
  authCommandRoute,
  authIdBucket,
  authSessionEvent,
  placedBy,
  AUTH_COMMANDS_DDL,
  AUTH_COMMANDS_TABLE,
  AUTH_COMMAND_DATA_MAX_BYTES,
  AUTH_COMMAND_KEY_MAX,
  type AuthCommandModel,
  type AuthCommandModelName,
  type AuthCommandOp,
  type AuthCommandOptions,
  type AuthCommandResult,
  type AuthCommandRoute,
  type AuthCommands,
  type AuthCommandValue,
  type AuthCommandWhere,
  prepareAuthCommand,
} from "./auth-commands.ts";
export {
  authAdminCtx,
  authJobIds,
  authJobWrite,
  prepareAuthRead,
  runActionAs,
  AUTH_READ_LIMIT,
  AUTH_READ_LIMIT_MAX,
  type AuthAdmin,
  type AuthAdminFindManyOptions,
  type AuthAdminFindOptions,
  type AuthAdminHost,
  type AuthAdminModel,
  type AuthAdminReadModelName,
  type AuthAdminReads,
  type AuthAdminRow,
  type AuthAdminWriteOptions,
  type AuthReadOp,
  type AuthReadQuery,
} from "./auth-admin.ts";
export { errorCodesOf, isLazyFunction, lazyActions, loadFunction, type LazyActionMeta } from "./lazy.ts";
export * from "./crons.ts";
export {
  defineTriggers,
  isTriggersDefinition,
  resolveTriggers,
  trigger,
  TRIGGER_BIND,
  triggersOf,
  type Change,
  type DefineTriggers,
  type Trigger,
  type TriggerCtx,
  type TriggerOptions,
  type TriggersDefinition,
  type TriggersInput,
} from "./triggers.ts";
export { defineTxnState, type DefineTxnState, type TxnState, type TxnStateOptions, type TxnStateSlot } from "./txn.ts";
export * from "./components.ts";
export { deterministicSection, envDeclarationOf, isUnsetUndefined, moduleEnv, setEnvSource, unsetIsUndefined, type EnvDeclaration, type EnvSource } from "./env.ts";
export { actionRun, outsideAction, setActionScope, syncRun, syncValue, syncValues, type ActionScope, type SyncValue } from "./sync-value.ts";
export * from "./channels.ts";
export { addressKey, admitsShard, type AdmitShard, type ShardAdmission } from "./admit-shard.ts";
export type { AppOrigins, OriginProblem, OriginsInput } from "./origins.ts";
export * from "./dashboard.ts";
export * from "./http.ts";
export { MAX_HTTP_BODY_BYTES, readLimited, readLimitedText } from "./body.ts";
export { createMatchIndex, IntervalSet, type MatchIndex, type MatchResult } from "./matchIndex.ts";
export { mergeStreams, type MergedStream } from "./merge.ts";
export * from "./query.ts";
export {
  aggregateKind,
  aggregateTable,
  AGGREGATE_KIND,
  type AggregateOptions,
  type AggregateConfig,
  type AggregateSpec,
  type AggregateValue,
  type AggregateRow,
  type AggregateRangeOptions,
} from "./aggregate.ts";
export { sqlId, compileSql, tokenize as tokenizeSql, type SqlReader, type SqlTag, type SqlIdentifier, type CompiledSql } from "./sqlQuery.ts";
export { checkReadOnlySql, planTree, ALLOWED_PRAGMA_FUNCTIONS, SQL_ROWS_DEFAULT, SQL_ROWS_MAX, SQL_TEXT_MAX, SQL_PARAMS_MAX, type ReadOnlySqlCheck, type SqlPlanNode } from "./sql-readonly.ts";
export { evalExpr, filterBuilder } from "./filter.ts";
export { compileSchema, createTableDdl, indexFields, docKey, indexKey, isSparseIndex, dbIndexesOf, storedKeys, CREATION_INDEX, SYSTEM_DDL } from "./ddl.ts";
export { indexOfKeyColumn, isKeyColumn } from "./storage.ts";
export { layoutOf, tableLayout, encodeFields, decodeRow, fieldOf, MAX_USER_COLUMNS, type Layout } from "./layout.ts";
export {
  introspect,
  planMigration,
  applyMigration,
  backfillStep,
  stagedIndexes,
  shapeAccepts,
  parseE2eeAllow,
  formatE2eeAllow,
  E2EE_ALLOW_VAR,
  E2EE_ALLOW_ARM_META,
  E2EE_PLANNER_VERSION,
  isE2eeArmToken,
  E2EE_RELAXED_BY,
  type E2eeAllow,
  type E2eeRefusal,
  type MigrationPlan,
  type MigrationReport,
  type MigrationStep,
  type BackfillProgress,
  type IndexBuildBudget,
} from "./migrate.ts";
export { canonicalInteger, makeId, makeIdMicros, idMicros, MAX_ID_AGE_MS, MAX_ID_SKEW_MS, parseId, ulid, seededRandom, suppliedIdOutOfWindow } from "./ids.ts";
export { convexTableNumber, isConvexId, isForeignId, makeConvexId, foreignTableOf, parseForeignIds, mergeForeignIds, FOREIGN_IDS_META, type ForeignIds } from "./foreignIds.ts";
export { LOAD_MAX_DOCS, type ImportLoad, type ImportLoadAnswer, type ImportLoadTable, type LoadClose, type LoadTicket } from "./import-load.ts";
export { Importer, checkImportDoc, DocSetHash, docDigest, storageDigestDoc, type ImportBatchResult, type ImportInvalid, type ImportFileRow, type ImportFilesResult, type ImportFinishResult, type ImportHashPage, type ImportHashesPage, type ImportLoadSteps, type ImportExportPage, type ImportMeta, type ImportColdPage, type ImportBlobRow, type ImportBody, type ImportBodiesResult, type ImportBodiesTurn } from "./importer.ts";
export { type UpgradeEstimate, type UpgradePhase, type UpgradeState } from "./upgrade.ts";
export { hasUpgrades } from "./upgrade-state.ts";
export { countRefs, rebuildDerived, RECOUNT_MAX_ROWS, type RebuildOptions, type RebuildReport } from "./rebuild.ts";
export { IMPORT_IDLE_MS, settlesAt, type OpenImport } from "./import-window.ts";
export { defineImport, isImportConfig, type ImportConfig, type ImportDoc } from "./importConfig.ts";
export { classicTables, CLASSIC_TABLES_META } from "./migrate.ts";
export { preflightMigration, manifestProblem, unknownIndexKinds, type PreflightResult, type PreflightStep } from "./preflight.ts";
export { deepFreeze } from "./deep-freeze.ts";
export { keep, type Kept } from "./keep.ts";
export { runAll } from "./run-all.ts";
export { sha256, sha256Hex } from "./sha256.ts";
export { stableHash, partitionOf } from "./hash.ts";
export { isRuntimeFunction } from "./runtime-names.ts";
export {
  bucketOf,
  wellFormed,
  compareCodePoints,
  isDirBuckets,
  isDirIncarnation,
  parseDirLayout,
  sameDirLayout,
  negotiateDirProtocol,
  DIR_MIN_BUCKETS,
  DIR_MAX_BUCKETS,
  DIR_PROTOCOL,
  DIR_P_FLOOR,
  DIR_W_FLOOR_S,
  parseDirGen,
  dirNeed,
  dirWindowS,
  type DirGen,
  type DirLayout,
  type DirLayoutRecord,
} from "./directory.ts";
export * from "./engine.ts";
/** @internal The copy that crosses from one function to another: the runtime's, the clients' and the test harness's. */
export { answerOf, dropUndefined, handOver, runQueryAsGiven } from "./hand-over.ts";
export * from "./scheduled.ts";
export * from "./limits.ts";
export {
  runLocalQuery,
  localSchema,
  localQueryRegistry,
  assertLocalQuery,
  localTableOfId,
  localIds,
  documentsIn,
  prepareLocalDatabase,
  wipeLocalDatabase,
  emptyLocalDatabase,
  sqlLocalReader,
  sqlReplicaWriter,
  jsSearch,
  localReadSetMatches,
  OFFLINE_UNSUPPORTED,
  type LocalRowChange,
  type LocalReader,
  type LocalSchema,
  type LocalQueryOptions,
} from "./local.ts";
export { runLocalMutation, overlayReader, assertLocalMutation, type OverlayReader, type LocalMutationOptions } from "./local-mutation.ts";
export { createEngine as default } from "./engine.ts";
export { v, paginationOptsValidator, paginationResultValidator, unsafeRef } from "@freecorps/ember-values";
export type { GenericValidator, ObjectValidator, PaginationOptions as PaginationOpts, PropertyValidators, Validator } from "@freecorps/ember-values";
export type { BlobContent, BlobRef, Infer, GenericId, FileId } from "@freecorps/ember-values";
export { BLOB_GRACE_MS, refsOf, shapeHasBlobs, BLOB_KEEP_BYTES, BLOB_MAX_BYTES, blobFields, blobPlan, mapBlobs, BLOBS_DDL, BLOBS_NEW, type BlobBacklog, type BlobPlan, BLOB_BACKLOG_BYTES } from "./blobs.ts";
export * from "./blob-bodies.ts";
export * from "./files.ts";
export { isStorageId } from "./storage-ids.ts";
/** @internal The id in the header of a sealed body: the one rule of the engine and of `@freecorps/ember-e2ee/blobs`. */
export { sealedBodyId } from "./e2ee-bodies.ts";
export { areBodyNames } from "./e2ee-names.ts";
export type * from "./actionFiles.ts";
export type * from "./actionBrowser.ts";
export {
  presignUrl,
  signRequest,
  hmacSha256,
  sha256HexOf,
  uriEncode,
  encodeKeyPath,
  amzDate,
  base64 as base64Bytes,
  hexToBytes,
  hex as toHex,
  UNSIGNED_PAYLOAD,
  EMPTY_SHA256,
  type SigV4Credentials,
  type SignInput,
} from "./sigv4.ts";
export {
  tokenHash,
  tokenKeys,
  mintToken,
  verifyToken,
  actionTokens,
  equalText,
  TOKEN_PREFIX,
  MIN_TOKEN_SECRET_BYTES,
  MAX_TOKEN_GENERATION,
  type ActionTokens,
  type MintedToken,
  type TokenKeys,
  type TokenMinter,
  type TokenMintOptions,
  type TokenRefusal,
  type TokenVerifyOptions,
  type VerifiedToken,
} from "./tokens.ts";
export * from "./replica.ts";
export * from "./replica-keys.ts";
export * from "./cron-expr.ts";
