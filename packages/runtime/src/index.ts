export { createEmberWorker, type EmberWorker, type StatusResponse } from "./worker.ts";
export { ActionRunner, ActionCallError, type ShardApi, type RunActionOptions } from "./actions.ts";
// The public `shardStub` is the native stub and counts nothing (PLAN D16): never give it a singleton name
// (`global:main`); app code reaches singletons through the runtime, which counts them (stubs.ts `singletonStub`).
export { locationHintFor, nativeShardStub as shardStub } from "./stubs.ts";
/** Singleton guard diagnostics (PLAN D16): every singleton RPC this isolate counted, for tests and tooling. */
export { singletonCallsBetween, singletonTotals, type SingletonCounts } from "./singletons.ts";
export {
  Shard,
  DEFAULT_SEARCH_DEBOUNCE_MS,
  type Attachment,
  type JobInput,
  type MutationOutcome,
  type MutationCallOptions,
  type JobRow,
  type ShardInspection,
  type ShardStatus,
  type MigrationErrorInfo,
  type RevokeMatch,
} from "./shard.ts";
export { System, type CronTickResult, type CronState } from "./system.ts";
export { authOutbox, USER_JOURNAL_TABLE, type AuthOutbox, type AuthOutboxOptions, type AuthReplicationStatus, type OutboxRow, type UserChangeEvent, type UserLoader, type UserSyncArgs } from "./auth-outbox.ts";
export { authReplicaReader, type AuthReplicaSpec, type AuthReplicaTable } from "./auth-replicas.ts";
export {
  drainReplication,
  enqueueReplica,
  ensureReplicationTables,
  nextReplicationAt,
  replicationOutbox,
  replicationTargets,
  replicationWaits,
  requestSnapshot,
  REPLICA_APPLY_FN,
  REPLICATION_DDL,
  type ReplicaChange,
  type ReplicationDrain,
  type ReplicationOptions,
  type ReplicationOutbox,
  type ReplicationTargetRow,
  type SnapshotWait,
} from "./replication.ts";
export {
  broadcastStatus,
  drainBroadcast,
  ensureBroadcastTables,
  listDirectory,
  logReplicated,
  nextBroadcastAt,
  registerShard,
  resyncAllTargets,
  syncBroadcastTargets,
  BROADCAST_LOG,
  BROADCAST_TARGETS,
  DIRECTORY_TABLE,
  type BroadcastDrain,
  type BroadcastOptions,
  type BroadcastTargetRow,
} from "./replicated.ts";
export { DoSqlDriver } from "./sql-driver.ts";
export {
  aiSearch,
  aiSearchBinding,
  aiSearchFolder,
  aiSearchItemKey,
  deliverIndexBatch,
  embedTexts,
  isIndexMessage,
  localMode,
  localSearch,
  vectorBinding,
  vectorNamespace,
  vectorSearch,
  AI_BINDING,
  INDEXING_QUEUE_BINDING,
  IndexNotConfigured,
  type AiLike,
  type AiSearchLike,
  type ExternalIndexRpc,
  type IndexMessage,
  type IndexerDeps,
  type LocalOp,
  type LocalSearch,
  type SearchDeps,
  type VectorizeLike,
} from "./ai-indexes.ts";
export {
  recordExecution,
  recordCall,
  reportShard,
  setMetricsSink,
  sampleRate,
  metricsEnabled,
  catalogDue,
  CATALOG_MIN_INTERVAL_MS,
  SHARDS_TABLE_DDL,
  type AnalyticsEngineDatasetLike,
  type Execution,
  type ExecutionKind,
  type ShardReport,
  type Timing,
  type CallMetrics,
} from "./metrics.ts";
export { browse, BROWSABLE_INTERNAL, BROWSE_MAX_LIMIT, type BrowseResult, type TableInfo } from "./admin.ts";
export { ADMIN_API_LEVEL, ADMIN_FEATURES, type AdminCapabilities, type AdminFeature } from "./admin-api.ts";
export {
  actionImages,
  actionStorage,
  confirmUpload,
  fileSignerFromEnv,
  handleR2Event,
  handleStorageRequest,
  isR2Event,
  s3ConfigFromEnv,
  s3Multipart,
  sweepOrphans,
  DEV_STORAGE_SECRET,
  ORPHAN_GRACE_MS,
  type OrphanSweepOptions,
  type OrphanSweepPage,
  type ConfirmResult,
  type FileResult,
  type FileRpc,
  type FilesConfig,
  type ImagesBindingLike,
  type R2EventMessage,
  type StorageDeps,
} from "./files.ts";
export {
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  ProtocolError,
  PROTOCOL_VERSION,
  type ClientMessage,
  type ServerMessage,
} from "./protocol.ts";
export { parseCron, cronMatches, nextCronMatch, wallClock, CronParseError, type CronExpr } from "./cron.ts";
export type {
  ActionJobMessage,
  ActionQueue,
  CronDef,
  ResolvedCron,
  EmberAuthHook,
  EmberAuthVerifyOptions,
  TokenRenewal,
  EmberConfig,
  ReplicasConfig,
  ReplicationSourceRpc,
  EmberEnv,
} from "./config.ts";
export type * from "./engine-types.ts";
export { actionBrowser, BrowserError, BrowserNotConfigured, BROWSER_BINDING, type BrowserBindingLike } from "./browser.ts";
