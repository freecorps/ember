import { DurableObject } from "cloudflare:workers";
import { ColoCache } from "./colo.ts";
import { installModuleEnv } from "./module-env.ts";
import { claimKey, encodeParts, rowDiffJson, unverifiedJwtPayload, valueDiffJson, type EncodedValue } from "@freecorps/ember-values";
import {
  createMatchIndex,
  answerCopy,
  answerText,
  checkAnswer,
  errorInfo,
  sendableError,
  argsKey,
  kindReceivesReplicated,
  forgetReplicas,
  readReplicaStatus,
  replicaTablesOf,
  replicatedGroupOf,
  replicatedGroups,
  replicatedTargets,
  replicatedWriteAdvice,
  REPLICATED_SOURCE,
  shardKindOf,
  type ReplicaApplyResult,
  newQueryProfile,
  outsideIdentity,
  ownIdentity,
  type IdentityTrack,
  type QueryProfile,
  countRefs,
  externalIndexes,
  FILES_DDL,
  FILES_TABLE,
  FileStore,
  jobFailedNotice,
  makeId,
  matchesFilter,
  outboxAck,
  outboxClaim,
  outboxDefer,
  outboxFetch,
  outboxForget,
  outboxNextAt,
  outboxStats,
  type FetchedItem,
  type DeleteFileOptions,
  type FileRow,
  type StuckPage,
  type ForeignIds,
  type OpenImport,
  settlesAt,
  type ImportBatchResult,
  type ImportBodiesTurn,
  type ImportBody,
  type ImportFileRow,
  type ImportFilesResult,
  type ImportFinishResult,
  type ImportHashPage,
  type ImportHashesPage,
  type ImportLoad,
  type ImportLoadAnswer,
  type LoadClose,
  type ImportExportPage,
  type ImportMeta,
  type FileStoreOptions,
  type GetUrlOptions,
  type IndexSpec,
  type MatchIndex,
  type MetadataValue,
  type OutboxStats,
  type UploadOptions,
  type UploadTicket,
  type Usage,
  type WireError,
  type ListScheduledOptions,
  type ScheduledFunction,
  type ScheduledFunctionStateKind,
  carryProjectionTargets,
  EmberError,
  forgetProjectionTargets,
  JOBS_TABLE,
  LIST_SCHEDULED_DEFAULT,
  LIST_SCHEDULED_MAX,
  limitWarnings,
  NestedQueryMemo,
  preflightMigration,
  PROJECTION_APPLY_FN,
  type ProjectionApplied,
  type ProjectionTargetStatus,
  usageFractions,
  E2EE_ALLOW_VAR,
  E2EE_ALLOW_ARM_META,
  isE2eeArmToken,
  parseE2eeAllow,
  type E2eeAllow,
} from "@freecorps/ember-server";
import type { DueArmAnswer, GidxArmAnswer, ShardPreflight, StorageUpgradeAnswer } from "./admin-api.ts";
import { AlarmParts, type AlarmPart } from "./alarm-parts.ts";
import { alarmTime } from "./alarm-time.ts";
import { runReadOnlySql, type SqlQueryInput, type SqlQueryOutcome } from "./admin-sql.ts";
import {
  deliverIndexBatch,
  INDEXING_QUEUE_BINDING,
  LOCAL_DDL,
  localSearch,
  type ExternalIndexRpc,
  type IndexMessage,
  type LocalHit,
  type LocalOp,
  type LocalSearch,
} from "./ai-indexes.ts";
import { ActionRunner, ephemeralJobs, actionDispatch, type ShardApi } from "./actions.ts";
import { withTimeout, type RpcBudget } from "./directory-merge.ts";
import { callerId, sameIdentityClaims, tokenId } from "./identity.ts";
import { heldBack, renewalTime, TokenChecks, unreported, type Asker, type Checked } from "./token-checks.ts";
import { invocationBudget } from "./directory-reader.ts";
import {
  ANON,
  DEFAULT_CREATE_ENGINE,
  blobGraceOf,
  compactFormatOf,
  fileRulesOf,
  filesGraceOf,
  indexBuildBudgetOf,
  SYSTEM,
  getEmberConfig,
  identityKey,
  indexEnv,
  indexOverlay,
  isValidShardName,
  type ActionJobMessage,
  type ActionQueue,
  type AppSyncRead,
  type AuditCursor,
  type AuditPage,
  type EmberAuthVerifyOptions,
  type EmberConfig,
  type EmberEnv,
  type ReplicationSourceRpc,
  type TokenRenewal,
} from "./config.ts";
import type { AuthCtx, Engine, Identity, Job, MutationBatchItem, ReadSet, RowChange } from "./engine-types.ts";
import {
  decodeClientFrame,
  encodeServerMessage,
  MAX_BATCH_MESSAGES,
  ProtocolError,
  type ClientMessage,
  type Id,
  type ServerMessage,
} from "./protocol.ts";
import { tokenKeysOf } from "./tokens.ts";
import { Backoff, BlobMover, type BlobBucket, type BlobRestores } from "./blobs.ts";
import { COLD_ACCEPTED, ColdMover, hashOfLines, type ColdBucket, type ColdEraseAnswer, type ColdEraseRequest, type ColdRestoreAnswer, type ColdRestoreRequest, type ColdStatusAnswer, type ColdVerifyAnswer, type ImportColdAnswer } from "./cold.ts";
import { COLD_FILES, ColdFiles } from "./cold-read.ts";
import { blobUrlsFromEnv, fileSignerFromEnv, IMPORT_OBJECT_MS, r2BucketOf, ORPHAN_GRACE_MS, ticketSecretFromEnv, type FileResult, type FileRpc, type StuckCollectResult } from "./files.ts";
import { DoSqlDriver, type SqlCounters } from "./sql-driver.ts";
import { guardAtBoot } from "./turn-guard.ts";
import { addSingletonCounts, currentSingletonScope, installSingletonHook, scopeEntryPoints, singletonScope, takeScopeCounts, takeSingletonCounts, type SingletonCounts } from "./singletons.ts";
import { dirStub, gidxStub, isDirectoryId, isShardId, replicasCacheScope, rootStub, shardStub, singletonStub } from "./stubs.ts";
import { LegacyCatalog, type CopyAnswer, type CopyArgs, type LegacyStatus, type OpenAnswer, type StartAnswer, type VerifyAnswer } from "./directory-legacy.ts";
import { GATE_ATTEMPT_MS, RegistrationGate, type GateOutcome } from "./directory-gate.ts";
import { REPORT_RETRY_MS, REPORT_SPREAD_MS, ShardReports } from "./directory-report.ts";
import { LEGACY_SPREAD_MS, reregAfterFailure, reregAfterShed } from "./directory-recovery.ts";
import { INDEX_BUILD_MARK } from "./index-budget.ts";
import { IndexSender, type IndexInspection } from "./index-sender.ts";
import { IndexBucket, indexBucketState, type GidxLookupArgs, type GidxManageArgs, type GidxReceiveArgs, type ProjectionReadArgs, type ProjectionReceiveArgs } from "./index-bucket.ts";
import { type ProjectionInspection, ProjectionSender } from "./projection-sender.ts";
import { PULL_FAIL_AFTER_RESTORE, PULL_FAIL_META, PullFailures, sweepFailed } from "./pull-failures.ts";
import { PROJECTION_PULLER, ProjectionPuller, type ProjectionNoticeAnswer, type ProjectionNoticeArgs, type ProjectionPullArgs } from "./projection-puller.ts";
import { directoryRoleAtBoot, dirRoleName, dirRoleText, dirGenOf, dirLayoutOf, dirNow, dirRandom, DIR_TEST_FLAG, dirTest, type DirBucketStatus, isBucketNumber, openDirectory, refuse, sameRole, DirBucket, DirRoot, type DirAnswer, type DirImportArgs, type DirOccupied, type DirOccupyArgs, type DirPageArgs, type DirRefusal, type DirRegisterArgs, type DirRegistered, type DirReportArgs, type DirReportAnswer, type DirReportData, type SentinelSink, type DirRole, type ForwardAck, type DirRootStatus, type DirShardRow, type DirOccupancyAnswer, type DirLossesArgs, type RootRegistry, type DirState, type DirSum, type LegacyDirectoryPage } from "./directory.ts";
import { bucketOf, DIR_PROTOCOL, isRuntimeFunction, dirNeed, dueLeaseOf, dirWindowS, isDirBuckets, isDirIncarnation, negotiateDirProtocol, outsideAction, stableHash, BLOB_BACKLOG_BYTES, BlobBodies, ColdMiss, retainRules, type ColdMark, type BlobUsageDates, type BlobWaiting, blobFields, parseBlobKey, restoresPrefix, type BlobBacklog, type DirLayoutRecord, type StoredBody, type UnavailableData } from "@freecorps/ember-server";
import { browse, BROWSABLE_INTERNAL, type BrowseResult } from "./admin.ts";
import {
  broadcastStatus,
  BROADCAST_MAX_ATTEMPTS,
  currentSeq,
  drainBroadcast,
  ensureBroadcastTables,
  listDirectory,
  logReplicated,
  DIRECTORY_TABLE,
  nextBroadcastAt,
  registerShard as registerInDirectory,
  replicatedSet,
  resyncAllTargets,
  resyncRestoredMain,
  resyncTarget,
  syncBroadcastTargets,
} from "./replicated.ts";
import { REPLICA_APPLY_FN } from "./replication.ts";
import { forgetLineage, GROUP_MAX_BYTES, GROUP_MAX_ROWS, layoutCommitted, layoutOf, PAUSE_RETRY_MS, Publisher, readPause, readVerified, REPLICAS_TEST_FLAG, replicasTest, replicatedTableSizes, sameTl, writePause, writeVerified, type RepPause } from "./replicated-publish.ts";
import { cacheApiLayer, headSourceFor, Puller, type HeadCacheLayer, type PullApplyOutcome } from "./replicated-pull.ts";
import { DUE_TEST_FLAG, dueFallbackMs, DueIndexes, dueTest, type DueInspection, type DueItem, type DueListed, type DueParkedPage } from "./due.ts";
import { FileChanges } from "./file-changes.ts";
import { leastOf, sameUrls, signedFrom, SocketUrls, UNKNOWN, type UrlTimes, urlTimesOf } from "./signed-urls.ts";
import { BEGAN_ONCE, beganOnce, fitsInvocation, JOB_KILLED, JOB_LOST, JOB_TEST_FLAG, JobKills, jobKey, jobKillTest, KILLED_NO_ROOM, KILLED_SQL, LATE_JOB_MS, SUBSCRIBER_KILLED, SubscriberKills, subscriberKilled, SUSPECTS_TURN_MS, wasKilled, type JobKey, type JobTurn, type SubscriberMark } from "./killed-jobs.ts";
import { ADMIN_EDITS } from "./admin-data.ts";
import { messageOf, reportFunctionError } from "./on-error.ts";
import { isLocalDev } from "./local-dev.ts";
import { catalogDue, metricsEnabled, recordExecution, reportShard, sampleExecution, share, usageMetrics, type CallMetrics, type ExecutionKind, type Timing } from "./metrics.ts";
import { routeQueue, sendRouted, type QueueRoute } from "./queue-partitions.ts";
import { parse, stableStringify, stringify } from "./wire.ts";
import { LEGACY_HAS_MAX } from "./revoke-targets.ts";
import { deflateFrame, ZFRAME_MIN_CHARS, zframeSupported } from "./zframe.ts";
import { EphemeralChannels, memberId, type EphemeralAttachment } from "./ephemeral.ts";
import { queryAdvice, ReactivityLog, reactivityReport, returnedOf, type ProfileResult, type ReactivityReport } from "./reactivity.ts";
import { CMD_KEYS_PAIR, cmdBackoff, cmdCallFailed, cmdFailedLine, cmdKeysAt, cmdNextAt, cmdPairs, cmdPending, cmdResolveKeys, cmdSendPair, cmdStuck, cmdTablesExist } from "./auth-commands.ts";
import { AUDIT_CALL_TIMEOUT_MS, auditAfterTurn, auditAlso, auditCalls, auditDue, INBOX_DDL, inboxApplied, inboxAuditOwed, inboxBookmarkMarks, inboxDefer, inboxDueUsers, inboxFailed, inboxMarks, inboxNextAt, inboxNoteBookmark, inboxPick, inboxPrune, inboxReconciled, inboxRecord, inboxRestored, inboxSkip, inboxStuck, inboxStuckCount, inboxSweep, inboxSweeping, inboxUpgrade, LINEAGE_EPOCH, STUCK_AFTER, SWEEP_PAGE, type InboxAnswer, type InboxAudit, type InboxDelivery, type InboxLineage, type InboxMarks, type InboxRow, type SkipAnswer, type StuckUser } from "./auth-inbox.ts";
import { SESSION_ASK_PAGE, SESSION_GAP_MS, SESSION_INBOX_DDL, sessionApplied, sessionAsked, sessionAskFailed, sessionBehind, sessionBookmarkMarks, sessionDefer, sessionDue, sessionEvent, sessionFailed, sessionForget, sessionHead, sessionMarks, sessionNextAt, sessionPick, sessionPrune, sessionRecord, sessionSkip, sessionStatus, sessionSweep, sessionSweeping, type ResyncReason, type SessionDelivery, type SessionEntry, type SessionSkipAnswer, type SessionStatus } from "./auth-session-inbox.ts";
import { ACCEPT_TRIAL, acceptedOf, acceptedUnusable, acceptHalfSaved, TRIAL_DUE, TRIAL_RUNNING, UPGRADE, VERIFY_SCHEMA, type AcceptAnswer, type AcceptResult, type PartialWriteAccepted } from "./accept.ts";
import { AHEAD_MARKER_KEY, aheadFinishDecision, isAheadMarker, type AheadMarker, type BookmarkRow, type RestoreCopies, type RestoreFinishInfo, type RestoreOutcome, type RestorePrepared, type RestoreRpc } from "./restore.ts";
import { settled, within } from "./slow-sends.ts";
import { BEHIND_MS, BehindWait, behindError, codeVersionOf } from "./behind.ts";

// The module-level `env` of the app's `./_generated/server` reads this isolate's env (module-env.ts).
installModuleEnv();

const HOUR = 3_600_000;
/** An alarm this old has no retry left: the platform makes 6, the last under 3 minutes after the first try (R20). */
const ALARM_RETRIES_MS = 5 * 60_000;
/** The pull layout deletes the old push targets in pages of this many rows, one per alarm turn (§7.2). */
const PUSH_ROWS_PAGE = 10_000;
/**
 * A refused shard (`refused`: a refused migration, or `RuntimeSchemaTooNew`) re-arms the alarm that woke it at least
 * this far ahead, without running anything (see `alarm`): once a fixed deploy serves the shard, the next turn runs.
 */
const REFUSED_ALARM_MS = 5 * 60_000;
/** How long `restoreFinish` waits for the index buckets to hear of the restore; the alarm goes on with the rest. */
const RESTORE_OPENINGS_MS = 10_000;
/** How long `restoreCopies` waits for the sources of this shard's copies; they arrive later all the same. */
const RESTORE_COPIES_MS = 10_000;
/** A replica source that has not answered `replicaResync` by then is asked again later. */
const COPIES_CALL_MS = 10_000;
/** A shard whose entries may be wrong, and which has no proof of an open layout, asks for it this often. */
const OPEN_INDEXES_RETRY_MS = 60_000;
/** Meta of `global:main`, beside its marker: the layout record that is open. The secret may name another one later. */
const OPEN_RECORD = "dir_open_record";
const DAY = 24 * HOUR;
export const DEDUP_RETENTION_MS = 7 * DAY;
export const MAX_ALARM_AHEAD_MS = 30 * DAY;
const BOOKMARK_RETENTION_MS = 30 * DAY;
/** #217 c5c (review A m3): stuck-user warnings logged one by one per alarm turn, then one line for the rest. */
const STUCK_WARNINGS = 10;
const MAX_JOBS_PER_ALARM = 500;
/** Default lease of an action job handed to the Queue (`scheduler.actionLeaseMs`). */
const ACTION_LEASE_MS = 5 * 60_000;
/** The shortest lease (`action({ leaseMs })` is checked against the same floor). */
const MIN_ACTION_LEASE_MS = 1000;
/**
 * Job states the alarm picks up when due: waiting to run (`pending`), or handed to the Queue / claimed past their
 * lease (`dispatched`, `claimed`).
 * The `_jobs_due (state, run_at)` index answers one state at a time in order: `state IN (…) ORDER BY run_at` sorts
 * every due row (per pick: O(N²) over an alarm turn). These ask each state for its first row and keep the earliest.
 * NEXT_JOB_AT_SQL: a column per state, null where there is none. No such job, no row read (`MIN` over a UNION reads one per state).
 */
const NEXT_JOB_AT_SQL = `SELECT ${["pending", "dispatched", "claimed", "running"].map((st) => `(SELECT run_at FROM _jobs WHERE state = '${st}' ORDER BY run_at LIMIT 1) AS ${st}`).join(", ")}`;
const nextDueJobsSql = (limit: string, columns = "*", but = "") =>
  `SELECT * FROM (${["pending", "dispatched", "claimed"].map((st) => `SELECT * FROM (SELECT ${columns} FROM _jobs WHERE state = '${st}' AND run_at <= ?1${but} ORDER BY run_at, id LIMIT ${limit})`).join(" UNION ALL ")}) ORDER BY run_at, id LIMIT ${limit}`;
const NEXT_DUE_JOB_SQL = nextDueJobsSql("1");
/** The next due jobs in order (binds: now, limit): a run of mutation jobs commits together, action jobs are sent together. */
const NEXT_DUE_JOBS_SQL = nextDueJobsSql("?2");
/** The same jobs, with the size of their arguments in place of the arguments (`Shard.dueRun`). */
const JOB_SIZES = "id, run_at, state, kind, fn, job_id, octet_length(args) AS bytes";
const NEXT_DUE_JOB_SIZES_SQL = nextDueJobsSql("?2", JOB_SIZES);
/** The same two without the suspects of a kill (killed-jobs.ts), which run alone (bind ?3: their rows, as JSON). */
const BUT_SUSPECTS = " AND id NOT IN (SELECT value FROM json_each(?3))";
const NEXT_DUE_JOBS_BUT_SQL = nextDueJobsSql("?2", "*", BUT_SUSPECTS);
const NEXT_DUE_JOB_SIZES_BUT_SQL = nextDueJobsSql("?2", JOB_SIZES, BUT_SUSPECTS);
/** The first suspect that is due (binds: now, the suspects as JSON). */
const nextSuspectSql = (and = "") =>
  `SELECT j.* FROM json_each(?2) s CROSS JOIN _jobs j ON j.id = s.value ->> 0 AND j.job_id IS s.value ->> 1 WHERE j.state = 'pending' AND j.run_at <= ?1${and} ORDER BY j.run_at, j.id LIMIT 1`;
const NEXT_SUSPECT_SQL = nextSuspectSql();
const NEXT_UNCHARGED_SUSPECT_SQL = nextSuspectSql(` AND NOT ${KILLED_SQL}`);
/** Jobs by their keys (`JobKey`, bind ?1 as JSON): a row number alone may be a newer job's. */
const jobsOfSql = (columns: string) => `SELECT ${columns} FROM json_each(?1) s CROSS JOIN _jobs j ON j.id = s.value ->> 0 AND j.job_id IS s.value ->> 1`;
/** Jobs about to run, read again after a wait (binds: their keys, now). */
const DUE_JOBS_OF_SQL = `${jobsOfSql("j.*")} WHERE j.state = 'pending' AND j.run_at <= ?2 ORDER BY j.run_at, j.id`;
/** The keys of those that are still pending (bind: the keys). */
const PENDING_KEYS_SQL = `${jobsOfSql("s.value AS k")} WHERE j.state = 'pending' ORDER BY s.key`;
/** Thrown inside `runMutationJobs`' transaction to undo a batch and commit only its first `size` jobs. */
class BatchCut extends Error {
  constructor(readonly size: number) {
    super("batch cut");
  }
}
/** The refusal of an operator's call for a due index the deployed schema does not have. */
const noDueIndex = (o: { table: string; index: string }): never => {
  throw new EmberError("NotFound", `${o.table}.${o.index} is not a .due() index of the deployed schema`);
};

/** Thrown inside `runDueBatch`'s transaction: the due handler threw (or returned an invalid lease), so it is undone. */
class DueThrown extends Error {
  constructor(readonly error: { code: string; message: string }) {
    super(error.message);
  }
}
/** Due mutation jobs run in one transaction (one change-log row, one publish), at most this many. */
const MUTATION_JOB_GROUP = 50;
/** Due action jobs handed to the Queue per `sendBatch` (the Queues limit). */
const ACTION_JOB_GROUP = 100;
/** A decoded value holds a `bigint` (an int64) somewhere. */
function holdsBigint(v: unknown): boolean {
  if (typeof v === "bigint") return true;
  if (v === null || typeof v !== "object" || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return false;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (holdsBigint(x)) return true;
  return false;
}
/**
 * A Queue message's args: as a value (what older consumers read), or, when they hold an int64 (a `bigint`, which the
 * Queue's JSON content type cannot carry), as the stored wire text in `argsJson`. The text is only walked when it
 * mentions the int64 tag at all.
 */
function queueArgs(job: Record<string, unknown>): { args?: unknown; argsJson?: string } {
  const text = job.args as string;
  const args = parse(text);
  return text.includes('"$int64"') && holdsBigint(args) ? { argsJson: text } : { args };
}
/** `sendBatch`'s total size limit (256 KB), with room to spare, and what each message adds besides its args and fn. */
const SEND_BATCH_BYTES = 240_000;
const SEND_MESSAGE_BYTES = 120_000;
const SEND_BATCH_OVERHEAD = 128;
const UTF8 = new TextEncoder();
/**
 * An action job's message size as the sends count it: the stored args text (escaped as a string when it travels as
 * `argsJson`), its fn and `SEND_BATCH_OVERHEAD`. `sent`: the message's args as built (else built here).
 */
function sendBytes(job: Record<string, unknown>, sent: { argsJson?: string } = queueArgs(job)): number {
  // The stored text, never JSON.stringify of a body holding an int64 bigint (which throws).
  const args = sent.argsJson === undefined ? (job.args as string) : JSON.stringify(sent.argsJson);
  return UTF8.encode(args).byteLength + UTF8.encode(job.fn as string).byteLength + SEND_BATCH_OVERHEAD;
}
/** Job states a job ends in: kept `scheduler.retainMs` (7 days by default) for `ctx.scheduler.get`, then deleted. */
const TERMINAL_STATES = "('success', 'failed', 'canceled')";
/** The most of a job's error its row keeps. */
const JOB_ERROR_MAX = 8_192;
export const JOB_RETENTION_MS = 7 * DAY;
/** Finished jobs deleted per maintenance turn, in chunks of `JOB_GC_CHUNK`. */
const JOB_GC_CHUNK = 1000;
const JOB_GC_MAX = 20_000;
/**
 * An action job running in this shard is given back (`pending`) if it is still `running` this long after it started:
 * the object died mid-run. Its `run_at` is set to that moment so the alarm is armed for it.
 */
const RUNNING_RECOVERY_MS = 5 * 60_000;
const MAX_ATTACHMENT_BYTES = 16_000;
/** What may wait behind a socket's renewal (`Shard.renew`): over it the socket is closed, and its client sends all of it again. */
const MAX_WAITING_FRAMES = 256;
const MAX_WAITING_BYTES = 1024 * 1024;
/**
 * What may wait behind the check of the token in a `hello` or an `auth` (`Shard.waitingOf`), for the object's memory. Far
 * more than behind a renewal: a client sends all its subscriptions behind each `hello`, so one that is over this comes back
 * and is over it again, where one closed behind a renewal comes back through a `hello`.
 */
const MAX_CHECK_FRAMES = 4096;
const MAX_CHECK_BYTES = 16 * 1024 * 1024;
/**
 * What may wait in the whole object, all sockets together. Over it, a socket behind a check is closed only once it has more
 * than `MAX_WAITING_BYTES` of its own: after a restart every client of the shard comes back at once, each with a little.
 */
const MAX_OBJECT_BYTES = 32 * 1024 * 1024;
/** A client is told that its identity does not fit in its socket (`Shard.saveAttachment`): never run with a part of it (#541). */
const IDENTITY_TOO_LARGE = { code: "unauthenticated", message: "the identity does not fit in this WebSocket: its claims and the channels the socket is in share 16 KB. Make the claims smaller, leave channels, or call over HTTP" };
/**
 * `a` with the fields that must fit at any later time, whatever else is there: `hold` (`gateSettled`), `tok`
 * (`markTokenSids`), an `exp` (`endAccess`) and a later `renew`. What an attachment is measured by, so writing one never
 * makes one too large.
 */
const reserved = (a: Attachment): Attachment => ({ ...a, tok: true, hold: Number.MAX_SAFE_INTEGER, ...(a.renew === undefined ? {} : { renew: Number.MAX_SAFE_INTEGER }), identity: a.identity && { ...a.identity, exp: Number.MAX_SAFE_INTEGER } });
/**
 * An identity as a socket keeps it: it always has the key `claims`, `undefined` when the app's hook gave none (a
 * structured clone keeps it, JSON leaves it out). A clone, since the app's `verify` may keep, and change, the one it gave;
 * a structured one, as its attachment is, so an instance of an app's class is plain data from the start and every
 * function gets a copy of it (`ownIdentity`).
 */
const kept = (identity: Identity): Identity => {
  let own: Identity;
  try {
    // `ownIdentity` first: it keeps only the bytes a view covers, where a structured clone takes the whole buffer behind it.
    own = structuredClone(ownIdentity(identity));
  } catch {
    own = ownIdentity(identity); // a function in the claims: no attachment takes it, and the client is told so
  }
  return { ...own, claims: own.claims } as Identity;
};
/**
 * An attachment whose identity lacks that key: written by a runtime that cut claims off to make room (#541), or that did
 * not say there were none. Nothing may run under it, expired or not: its client signs in again.
 */
const claimsCut = (att: Attachment | null): boolean => !!att?.identity && !("claims" in att.identity);
export const DEFAULT_SEARCH_DEBOUNCE_MS = 2_000;
/** External-index outbox: re-send unacknowledged rows after this long (queue / in-process delivery). */
const OUTBOX_RESEND_QUEUE_MS = 10 * 60_000;
const OUTBOX_RESEND_LOCAL_MS = 15_000;

/** Minimal Queue producer surface for the indexing queue. */
interface IndexQueue {
  sendBatch(messages: Array<{ body: IndexMessage }>): Promise<unknown>;
}
/** #235: Auth commands that failed without an `onComplete` (§6.1), counted for good in `_ember_rt_meta`. */
const AUTH_CMD_FAILED_META = "auth_cmd_failed";

/** Bumped when RUNTIME_DDL needs an upgrade step for shards created by an older runtime. */
const RUNTIME_SCHEMA = 5;

/**
 * `_ember_rt_meta.rt_schema` as stored, read without creating anything. Null: no marker (a new shard, one created
 * before the runtime tables were versioned, or a blank value, which no runtime writes): upgraded from 0 as before.
 */
export function storedRuntimeSchema(sql: SqlStorage): string | null {
  const v = storedMeta(sql, "rt_schema");
  return v === null || v.trim() === "" ? null : v;
}

/** `_ember_rt_meta.<k>` read without creating anything (null: no table or no row). */
function storedMeta(sql: SqlStorage, k: string): string | null {
  return allStoredMeta(sql)?.get(k) ?? null;
}

/**
 * Every `_ember_rt_meta` row in one read, without creating anything (null: no table yet). `counted`: the driver whose
 * counters take the read (it runs on the raw storage, before the driver may touch anything).
 */
function allStoredMeta(sql: SqlStorage, counted?: { counters: { select: number[] } }): Map<string, string> | null {
  let rows: Array<Record<string, SqlStorageValue>>;
  if (counted) counted.counters.select[0]!++;
  try {
    rows = sql.exec("SELECT k, v FROM _ember_rt_meta").toArray();
  } catch (e) {
    if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return null;
    throw e;
  }
  const m = new Map<string, string>();
  for (const r of rows) if (r.v !== null && r.v !== undefined) m.set(String(r.k), String(r.v));
  return m;
}

/** What a Durable Object may store. An upgrade of a table does not begin where its copy would not fit. */
const SHARD_BYTES = 10_000_000_000;

/**
 * The runtime tables were written by a newer runtime: a version greater than RUNTIME_SCHEMA, or one that is not a
 * number (no runtime writes that, so this one cannot know what the tables hold: refuse rather than guess). Compared as
 * numbers, like the storage marker (engine.ts `storageAhead`).
 */
export function runtimeSchemaAhead(stored: string | null): boolean {
  if (stored === null) return false;
  const n = /^\d+$/.test(stored) ? Number(stored) : NaN;
  return !(n <= RUNTIME_SCHEMA);
}

/**
 * The W5 marker `"<n>+catalog"` (docs/design/catalog.md §9.2), written by `migrate`'s `open`: `global:main`'s legacy catalog moved
 * into the buckets. Accepted only on `global:main` (`shard`: `nameAtBoot`) with `n` ≤ RUNTIME_SCHEMA: the runtime
 * schema to upgrade from is `n`, and the suffix is kept when the tables are upgraded. null anywhere else (no marker,
 * another shard, a newer `n`): the value is then read as today (a non-number refuses with `RuntimeSchemaTooNew`).
 */
export function catalogMarker(stored: string | null, shard: string | null | undefined): string | null {
  const m = stored === null ? null : /^(0|[1-9]\d*)\+catalog$/.exec(stored);
  return m && shard === REPLICATED_SOURCE && Number(m[1]) <= RUNTIME_SCHEMA ? m[1]! : null;
}

function runtimeSchemaTooNew(stored: string): EmberError {
  return new EmberError(
    "RuntimeSchemaTooNew",
    `This shard's runtime tables were written by a newer Ember runtime (runtime schema ${stored}; this runtime understands up to ${RUNTIME_SCHEMA}). ` +
      `Nothing was changed and the shard is read-only: deploy the newer runtime again (nothing is lost), or restore it from this ` +
      `runtime to a bookmark taken before the newer runtime first ran here (ember restore --to deploy:<version that brought the ` +
      `newer runtime> --discard-newer), which loses what was written since (the undo bookmark brings it back).`,
    { stored, supported: String(RUNTIME_SCHEMA) },
  );
}

/**
 * `dedup_key` is unique through a partial index (`_jobs_dedup`, NOT NULL keys only): most jobs have no key, and a
 * plain UNIQUE column would write an index entry for their NULL too (one billed row per job).
 */
const JOBS_COLUMNS = `
  id INTEGER PRIMARY KEY, run_at INTEGER NOT NULL, fn TEXT NOT NULL, args TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL, last_error TEXT, dedup_key TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, job_id TEXT, scheduled_at INTEGER`;
const JOBS_COPY = "id, run_at, fn, args, kind, state, attempts, max_attempts, last_error, dedup_key, created_at, updated_at, job_id";

/**
 * Mutation dedup (client retries, auth outbox keys) lives in generation tables `_ember_dedup_<n>` (n ≥ 1; the
 * legacy `_ember_dedup` is generation 0). Writes go to the newest; lookups check the newest two. Maintenance
 * starts a new generation once the newest is DEDUP_RETENTION_MS old and drops the one before it: an outcome is
 * kept between 1× and 2× the retention, and expiring it costs no row writes (DROP TABLE is free; a per-row
 * DELETE and the `at` index it needed were 2 of the ~8 rows a WebSocket insert wrote).
 */
export const dedupTable = (n: number): string => (n === 0 ? "_ember_dedup" : `_ember_dedup_${n}`);
const dedupDdl = (name: string) =>
  `CREATE TABLE IF NOT EXISTS ${name} (identity TEXT NOT NULL, client_id TEXT NOT NULL, mid TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY (identity, client_id, mid)) STRICT, WITHOUT ROWID`;

/** Change-log ring size (`changeLogVersions`, at least 1: the newest entry also carries the shard's version). */
const ringSize = (cfg: EmberConfig): number => Math.max(1, Math.floor(cfg.changeLogVersions ?? 256));

/** Default `changeLogEntryMaxBytes`: the largest `changes` a change-log row holds (UTF-8 bytes of its JSON). */
export const CHANGE_LOG_ENTRY_MAX_BYTES = 128 * 1024;
/**
 * The `changes` of a version whose changes did not fit (`changeLogEntryMaxBytes`): JSON `null`. A resume that needs
 * that version answers with a full snapshot (`changesSince` → null), as for a version the ring no longer holds.
 *
 * Rollback: runtimes before the ceiling parse every row of a resume's range as an array. So the version also gets a
 * second row, out of the ring (`slot = -version`, `oversizedSlot`): their `changesSince` then counts one row more than
 * versions in any range that holds it, the check they already make for a ring that lost a version, and answers with a
 * snapshot before parsing anything. The extra row goes once the ring slot of its version is reused (`dropOversized`);
 * until then it is outside every range a resume can ask for once that version is out of the ring.
 */
const OVERSIZED_CHANGES = "null";
const oversizedSlot = (version: number): number => -version;
/** `to.push(...from)` for any length: a commit of a large replicated group has more changes than a call takes arguments. */
const append = <T>(to: T[], from: readonly T[]): void => {
  for (const x of from) to.push(x);
};
const entryCap = (cfg: EmberConfig): number => {
  const c = cfg.changeLogEntryMaxBytes;
  return c !== undefined && Number.isFinite(c) && c >= 0 ? Math.floor(c) : CHANGE_LOG_ENTRY_MAX_BYTES;
};
/** Whether `text` (JSON) is more than `cap` UTF-8 bytes: from its length alone unless it may be either (1–3 bytes a unit). */
const overCap = (text: string, cap: number): boolean => text.length > cap || (text.length * 3 > cap && UTF8.encode(text).byteLength > cap);

const RUNTIME_DDL = `
CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS _ember_subs (
  sock TEXT NOT NULL, qid TEXT NOT NULL, fn TEXT NOT NULL, args TEXT NOT NULL,
  PRIMARY KEY (sock, qid)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS _ember_changes (
  slot INTEGER PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL, changes TEXT NOT NULL, dedup TEXT, acks TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS _jobs (${JOBS_COLUMNS}) STRICT;
CREATE INDEX IF NOT EXISTS _jobs_due ON _jobs(state, run_at);
CREATE TABLE IF NOT EXISTS _ember_revoked (k TEXT PRIMARY KEY, at INTEGER NOT NULL, until INTEGER NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS _ember_sub_ident (
  client_id TEXT NOT NULL, qid TEXT NOT NULL, identity TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (client_id, qid)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS _ember_bookmarks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, bookmark TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS _ember_migrations (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, from_version TEXT, to_version TEXT NOT NULL,
  ok INTEGER NOT NULL, code TEXT, message TEXT
) STRICT;
`;

/** Upgrades for shards whose runtime tables predate a column (CREATE IF NOT EXISTS does not add columns). */
function upgradeRuntimeTables(sql: Pick<DoSqlDriver, "exec">, from: number, ring: number): void {
  if (from < 2) {
    try {
      sql.exec("ALTER TABLE _jobs ADD COLUMN job_id TEXT");
    } catch {
      // fresh shard: the column is already in RUNTIME_DDL
    }
  }
  if (from < 3) {
    // v3: `_jobs.dedup_key` unique only when set (partial index), change log as a ring of slots (one upsert per
    // commit instead of insert + trim delete + version meta).
    const jobs = String(sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_jobs'").rows[0]?.sql ?? "");
    if (/dedup_key\s+TEXT\s+UNIQUE/i.test(jobs)) {
      sql.exec("DROP TABLE IF EXISTS _jobs_v3"); // left by an upgrade saved halfway (#493)
      sql.exec(`CREATE TABLE _jobs_v3 (${JOBS_COLUMNS}) STRICT`);
      sql.exec(`INSERT INTO _jobs_v3 (${JOBS_COPY}) SELECT ${JOBS_COPY} FROM _jobs`);
      sql.exec("DROP TABLE _jobs");
      sql.exec("ALTER TABLE _jobs_v3 RENAME TO _jobs");
      sql.exec("CREATE INDEX IF NOT EXISTS _jobs_due ON _jobs(state, run_at)");
    }
    const old = sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_changelog'").rows.length > 0;
    if (old) {
      sql.exec(
        "INSERT OR REPLACE INTO _ember_changes(slot, version, at, changes) SELECT version % ?, version, at, changes FROM _ember_changelog WHERE version > (SELECT MAX(version) FROM _ember_changelog) - ? ORDER BY version",
        ring, ring,
      );
      sql.exec("DROP TABLE _ember_changelog");
    }
  }
  if (from < 4) {
    // v4: mutation outcomes ride in the change-log row of their commit (`dedup`), with the client's acks (`acks`).
    for (const col of ["dedup", "acks"]) {
      try {
        sql.exec(`ALTER TABLE _ember_changes ADD COLUMN ${col} TEXT`);
      } catch {
        // fresh shard: the column is already in RUNTIME_DDL
      }
    }
  }
  if (from < 5) {
    // v5: `scheduled_at` (the time the job was scheduled for: `run_at` moves with leases, retries and, once the job
    // ends, to its completion time). NULL on older rows: their `run_at` stands in.
    try {
      sql.exec("ALTER TABLE _jobs ADD COLUMN scheduled_at INTEGER");
    } catch {
      // fresh shard (or rebuilt by v3): the column is already in JOBS_COLUMNS
    }
  }
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS _jobs_job_id ON _jobs(job_id)");
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS _jobs_dedup ON _jobs(dedup_key) WHERE dedup_key IS NOT NULL");
}

/** `ctx.scheduler` state kinds → `_jobs.state` values. */
const JOB_STATES_OF: Record<ScheduledFunctionStateKind, string[]> = {
  pending: ["pending", "dispatched"],
  inProgress: ["claimed", "running"],
  success: ["success"],
  failed: ["failed"],
  canceled: ["canceled"],
};

/** Per-isolate cache: DO id -> schema version already verified in this isolate. */
const verifiedInIsolate = new Map<string, string>();
/** @internal Tests only: the next boot of `id` in this isolate verifies its storage again (as a fresh isolate would). */
export function forgetVerifiedInIsolate(id: string): void {
  verifiedInIsolate.delete(id);
}

/**
 * Per isolate: DO id -> nonce of the restore of `global:main` that was scheduled and is not finished. The storage goes back as a whole, so
 * nothing in it says that it did (docs/design/projections.md §2.1).
 */
const restoredInIsolate = new Map<string, string>();

/** A batch frame to a client stays well under the 1 MiB WebSocket message limit (UTF-16 units: ≤ 768 KiB of UTF-8). */
const MAX_BATCH_BYTES = 256 * 1024;
/**
 * Mutations per group-committed transaction. With batch frames a hot shard fills 100 per commit in production; 500 gave
 * +29% throughput and a lower ack p50 there (docs/spikes/remote/perf-remote.md §4).
 */
const DEFAULT_MAX_BATCH = 500;
/**
 * A group of mutations or of scheduled ones starts no other once those that ran have read and written this many bytes
 * together (docs/design/partial-writes.md §6). A group holds 2 to 4 times what is counted, in an isolate of 128 MB
 * (scripts/bench-group-memory.ts), and one more commit is cheap at this size.
 */
const GROUP_BYTES = 8 * 1024 * 1024;
/** Dormant subscriptions run per turn after a wake (see `Shard.dormant`). */

export interface Attachment {
  sid: string;
  identity: Identity | null;
  clientId: string | null;
  hello: boolean;
  /**
   * The bearer token the identity came from: kept so `sensitive` mutations can re-check the session in the Auth DO
   * (PLAN §9). Never sent anywhere else.
   */
  token?: string;
  /** The client negotiated `features: ["rowdiff"]` (protocol v1.1): patches may carry per-row diffs. */
  rowdiff?: true;
  /** The client negotiated `features: ["vdiff"]`: patches of objects holding arrays of documents may carry value diffs. */
  vdiff?: true;
  /**
   * The client negotiated `features: ["ident"]`: snapshots carry an identity tag (`ik`) the client echoes in
   * `resume`, instead of the shard recording each snapshot's identity in `_ember_sub_ident` (one row per snap).
   */
  ident?: true;
  /**
   * This socket's subscriptions `[qidKey, fn, argsJson]`, for hibernation wake-up: the attachment survives
   * hibernation and costs no row writes. Subscriptions that do not fit in MAX_ATTACHMENT_BYTES go to `_ember_subs`.
   */
  subs?: Array<[string, string, string]>;
  /**
   * Mids (qidKey) the client acknowledged (feature "ack") since the shard's last change-log row: they survive a
   * hibernation here, and the next commit writes them into its ring row (then they are cleared).
   */
  acks?: string[];
  /**
   * One of its subscriptions has read a field of its token (`TOKEN_FIELDS`): kept because a renewal after a hibernation
   * must run them again (the others stay dormant), and nothing in memory tells then.
   */
  tok?: true;
  /** The client negotiated `features: ["batch"]`: frames to it may be JSON arrays of messages. */
  batch?: true;
  /** The client negotiated `features: ["zframe"]`: frames to it above ZFRAME_MIN_CHARS go compressed (binary). */
  zframe?: true;
  /** The client negotiated `features: ["rum"]` (a sampled RUM session): it gets this object's colo (`ready`, `colo`). */
  rum?: true;
  /**
   * The client negotiated `features: ["ack"]`: it acknowledges settled outcomes, so the effect-free ones need not stay
   * in the dedup generations (`Pending.acks`). Missing (a client without it, or a socket from an older runtime): they
   * do, as before.
   */
  ack?: true;
  /**
   * The client negotiated `features: ["ephemeral"]`: its member id and the channels it is in, with its member state
   * (ephemeral.ts). Rebuilt into the shard's rooms on wake; no row.
   */
  eph?: EphemeralAttachment;
  /**
   * The end of the registration gate's period while this socket holds mutations (catalog §5, AA3; `buckets` layout
   * only): a boot that finds it lost them to an eviction, so it cuts the socket and closes it at the period's end.
   */
  hold?: number;
  /** The version of the Worker that opened it, when it is not the shard's (behind.ts). */
  code?: string;
  /**
   * The identity's `exp` only says how long the token's answer holds (`EmberAuthHook.renews`): the shard asks about
   * `token` again from this time on (ms), when the socket has traffic. 0: it ended, and frames or patches wait for the
   * answer; a boot that finds it lost them, so it closes the socket.
   */
  renew?: number;
  /** When the signed URLs in its values end (signed-urls.ts). Missing: it holds none, or there was no room for it. */
  urls?: UrlTimes;
}

/** Options of the `mutation` RPC. */
export interface MutationCallOptions {
  /** Exactly-once effect across retries (auth outbox): a key seen before returns the stored outcome. */
  dedupKey?: string;
  /**
   * The caller records the metrics point itself (wall time around this RPC, `timing: "rpc"`): the shard writes
   * none and returns the row counts in `outcome.metrics`.
   */
  caller?: boolean;
  /** An internal call made by a system run (a scheduled action, a component hook) without identity: no claim check. */
  system?: boolean;
  /**
   * The Worker's `POST /api/mutation` path only (catalog §5 step 4, BB4): a refusal by the `buckets` layout's
   * registration gate carries `outcome.gate`, which the Worker answers with 503 + `Retry-After` and strips.
   */
  gate?: boolean;
  /** The version of the caller's code (behind.ts): of another version than the shard's, a function that is not here is `outcome.behind`. */
  codeVersion?: string;
}

/** A reply's metrics with the singleton RPCs counted in this call's scope (singletons.ts), when there were any. */
const withSingletons = (m: CallMetrics): CallMetrics => {
  const s = takeSingletonCounts();
  return s ? { ...m, singletons: s } : m;
};
/** The AuthCtx of an RPC call: a system run's internal calls without identity skip the `fromAuth` claim check. */
const callerCtx = (identity: Identity | null, system: boolean): AuthCtx => (identity === null && system ? SYSTEM : { identity });

export type MutationOutcome = (
  /**
   * Queries also carry `epoch` and `ik` (the identity tag of feature "ident", for the caller's identity): a client
   * that got its first value over HTTP subscribes with `resume { version, epoch, ik }` and gets `unchanged`.
   */
  | { ok: true; value: unknown; version: number; epoch?: string; ik?: string }
  /**
   * A query called with `resume` (the version, epoch and identity tag of a value the caller holds) that is still
   * current: no value, the caller keeps its own (`POST /api/query` with `resume`; contracts.md "HTTP-first").
   */
  | { ok: true; unchanged: true; version: number; epoch: string; ik: string; value?: undefined }
  | { ok: false; error: WireError }
) & {
  /** With `{ caller: true }`: rows and result size of this execution, for the caller's metrics point. */
  metrics?: CallMetrics;
  /** With `{ gate: true }`: the refusal is the registration gate's (catalog §5 step 4); internal, never sent to a client. */
  gate?: { retryAfterMs: number };
  /** The shard runs another version of the app than the caller, without this function (behind.ts): nothing ran. Internal, as `gate`. */
  behind?: true;
  /** With `{ until: true }`: a signed URL in the value has to be another one from then on (ms). Internal, as `gate`. */
  until?: number;
};

export interface JobInput {
  /** The id `scheduler.runAfter/runAt` returned (engine or action scheduler). Generated when omitted. */
  jobId?: string;
  fn: string;
  args?: unknown;
  kind?: "mutation" | "action";
  runAt?: number;
  dedupKey?: string;
  /** The cron and the minute this job is for: a minute the shard has scheduled, or one before it, is no second job (#1096). */
  cron?: { name: string; minute: number };
  maxAttempts?: number;
}

export interface JobRow {
  id: number;
  job_id: string | null;
  run_at: number;
  fn: string;
  kind: string;
  state: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  dedup_key: string | null;
}

export interface MigrationErrorInfo {
  at: number;
  fromVersion: string | null;
  toVersion: string;
  code: string;
  message: string;
}

/** `GET /api/_ember/status` (one entry per shard). */
export interface ShardStatus {
  shard: string;
  /** Schema version the code expects (this deploy). */
  expectedVersion: string;
  /**
   * Id of the Worker version whose code this shard runs (`EMBER_VERSION`), which right after a deploy may still be the one before it:
   * `ember deploy --wait` compares it (#1142). Absent without the binding.
   */
  codeVersion?: string;
  /** Schema version stored in the shard (null = never migrated). */
  schemaVersion: string | null;
  /** The stored version is the expected one and no index is still backfilling. */
  ready: boolean;
  /** Staged indexes still backfilling: rows `(cursor, until]` remain. */
  staged: Array<{ table: string; index: string; kind: string; cursor: number; until: number }>;
  /** Set while the latest migration attempt to `expectedVersion` was refused; requests fail until a fixed deploy. */
  migrationError: MigrationErrorInfo | null;
  /** Last recorded migration error, any version (history). */
  lastMigrationError: MigrationErrorInfo | null;
  version: number;
  databaseSize: number;
  /** Half-saved transactions whose data an operator accepted (accept.ts), oldest first; the last 20. */
  accepted?: PartialWriteAccepted[];
  /**
   * #235 (docs/design/auth-commands.md §4.3, §6.1): this shard's Auth commands, once it wrote one. `stuckAuthCommands`:
   * each pair whose head has failed for 10 minutes or more; `failed`: failures without an `onComplete` (logged as
   * `AuthCommandFailed`), counted for good.
   */
  authCommands?: {
    pending: number;
    failed: number;
    stuckAuthCommands: Array<{ target: number; since: number; head: string; error: string | null }>;
  };
  /** #217 c5c (§5.2): at N Auth shards, the users whose newest profile row keeps failing (`ember auth events skip`). */
  authInbox?: {
    /** The first 100 by user id (`uver` null: a row waiting to be reconciled through the user's home). */
    stuckProfileSync: StuckUser[];
    /** How many users are stuck (exact). */
    stuck: number;
  };
  /** #235 (docs/design/auth-commands.md §9): session events, once this shard got one (`ember auth events skip --kind session`). */
  authSessions?: SessionStatus;
  /** Bodies of `v.blob()` fields wait for their copy to R2, and take over half of what may wait: past `limit`, writes of bodies are refused. */
  blobBacklog?: BlobWaiting & { lastError: string | null };
  /** Old rows (`.retain()`) that cannot go to R2 now: what they wait for, or why the last try failed. */
  oldRows?: { waitsFor: string | null; lastError: string | null };
}

export interface ShardInspection {
  version: number;
  epoch: string;
  shard: string | null;
  stats: {
    batches: number;
    batchSizes: number[];
    booted: number;
    migrated: number;
    rebuiltSubs: number;
    backfillSteps: number;
    /** Query re-runs triggered by a commit (exact matches). */
    reruns: number;
    /** Debounced re-runs (search rank drift). */
    debouncedReruns: number;
    /** Queries that ran again because a signed URL in their value was about to end (#1155). They count in no other number. */
    signedAgain: number;
    /** Query runs that read the identity (their result cannot be shared between identities). */
    identityRuns: number;
    /** Shared entries split back into per-identity entries (a re-run started reading the identity). */
    splits: number;
    /** Nested `ctx.runQuery` calls answered from the shard version's memo (a list shared by per-user queries). */
    nestedReused: number;
    /** Runs of `authorize` checks (gates). */
    gateRuns: number;
    /** Subscriptions whose first run came from the HTTP query just before them (`warm`), not from SQLite again. */
    prefetchHits: number;
    /** Commits whose changes were over `changeLogEntryMaxBytes`: their change-log row only marks the version. */
    changeLogOversized: number;
    /** `armAlarm` calls, and the subsystem reads they made (the rest came from the in-memory cache). */
    alarmArms: number;
    alarmJobReads: number;
    alarmFileReads: number;
    alarmOutboxReads: number;
    alarmBcastReads: number;
    /** `_ember_rt_meta` reads (`next_maint`, `backfill`) by `armAlarm`. */
    alarmMetaReads: number;
    /** Due indexes' minimums read (due-indexes.md §3.1, §3.2): by an arm, a due turn or `inspect`. */
    alarmDueReads: number;
    /** Subscriptions restored by a wake (dormant) that have since run. */
    warmed: number;
    /** Pre-warms that reached this instance (`warm()`, #243). */
    prewarms: number;
    /** `_files` rows removed by GC (since boot). */
    filesCollected: number;
    /** Bodies of `v.blob()` fields whose bytes went to R2, and those deleted with the last document that held them. */
    blobsCopied: number;
    blobsCollected: number;
    /** Old rows that left the shard (`.retain()`), and the files written for them. */
    coldRows: number;
    coldFiles: number;
    /** Reads of R2 for the files of old rows that queries needed. */
    coldGets: number;
    /** External-index outbox messages delivered (sent to the queue, or indexed in-process). */
    outboxSent: number;
    /** In-process deliveries that failed (retried later). */
    outboxFailed: number;
    /** Socket `auth` frames that only renewed the token (same identity and claims): nothing re-ran or was re-sent. */
    authRenewals: number;
    /** Socket mutation outcomes with no effect (no write, or an error) kept in memory instead of a dedup row. */
    volatileOutcomes: number;
    /** Feature "zframe": frames sent compressed, and their size before (UTF-16 units) and after (bytes), since boot. */
    zframes: number;
    zframeBytesIn: number;
    zframeBytesOut: number;
    /** Commits that wrote after their change record, at two rows more each (turn-guard.ts): 0, or a fault of the runtime. */
    guardReopened: number;
  };
  /** External-index outbox (Vectorize / AI Search). */
  outbox: OutboxStats;
  files: { total: number; ready: number; pending: number; deleting: number; unreferenced: number };
  /**
   * An import whose end nobody has called yet: until then no file and no body goes for want of a reference (contracts.md "Files", "While an
   * import is open"). `settlesAt`: when the shard ends that by itself; null: never, it has too many rows, and only `import/finish` does.
   */
  openImport: (OpenImport & { settlesAt: number | null }) | null;
  /** Bodies of `v.blob()` fields that wait for their copy to R2, and why the last copy or collection failed. Null: this shard never had one. */
  blobs: (BlobWaiting & { lastError: string | null }) | null;
  /** Staged indexes are still being backfilled by the alarm. */
  backfilling: boolean;
  subs: number;
  /** Cached query results (shared + per identity). */
  queries: number;
  /** Of `queries`, the ones shared by every identity. */
  shared: number;
  /** Per-identity checks of queries with `authorize`. */
  gates: number;
  /** Subscriptions restored by a wake that have not run yet (see `Shard.dormant`). */
  dormant: number;
  /** Jobs not finished, and failed ones. */
  jobs: JobRow[];
  /** Successful and cancelled jobs kept for `ctx.scheduler.get` (`scheduler.retainMs`). */
  finishedJobs: number;
  bookmarks: number;
  alarm: number | null;
  /** SQLite rows read / written by this object instance since it started (`cursor.rowsRead/rowsWritten`, billed). */
  rows: { read: number; written: number };
  /** Ephemeral channels (feature "ephemeral"): held now, and counters since this object instance started. */
  ephemeral: { channels: number; members: number; joins: number; messages: number; delivered: number; refused: number; timedOut: number };
  /** Statements and rows by kind since this object instance started (`DoSqlDriver.counters`). */
  sql: SqlCounters;
  /** The due bindings (due-indexes.md §10): next time, entries by state, deferral, counters since the start. */
  due: DueInspection[];
  /** The global indexes: what waits for the index buckets, and what this shard is done with (docs/design/routing.md §3.9). */
  globalIndexes: IndexInspection[];
  /** The projections of this kind of shard: what is owed, and why it was not sent (docs/design/projections.md). */
  projections: ProjectionInspection[];
  /** Only in `global:main` of an app with a named target. Null: its tables are not open yet. */
  projectionTargets?: ProjectionTargetStatus[] | null;
}

/**
 * Who reads a cached result, by what its last run read (#570): `*` everyone (it did not read the identity), `i:` the
 * callers with that `callerId` (it did), `t:` those holding that very token (`tokenId`: it read a `TOKEN_FIELDS` field).
 */
type Who = "*" | `i:${string}` | `t:${string}`;
/** What a run read of its caller, as the `Who` of its result. */
const whoOf = (identity: Identity | null, r: { identityRead: boolean; tokenRead: boolean }): Who => (r.tokenRead ? `t:${tokenId(identity)}` : r.identityRead ? `i:${callerId(identity)}` : "*");
const byToken = (who: Who): boolean => who.charCodeAt(0) === 116;
/** Whether a caller reads the results of `who`. */
const reads = (who: Who, identity: Identity | null): boolean => who === "*" || who === (byToken(who) ? `t:${tokenId(identity)}` : `i:${callerId(identity)}`);
/**
 * Identity tag of a value (`ik`, feature "ident"; `_ember_sub_ident` for the clients without it): whom the value may be
 * confirmed to by `unchanged`. Not a secret: a client echoes the tag of what it holds, and one computed for another
 * identity, or for other claims of the same user, gets a full snapshot.
 */
const identTag = (identity: Identity | null, who: Who): string => (byToken(who) ? tokenId(identity) : callerId(identity));

interface QueryEntry {
  /** `${fn}\0${argsJson}\0${who}`. */
  key: string;
  who: Who;
  fn: string;
  args: unknown;
  /** Who its re-runs run as (`rerunCtx`): the identity of an own entry; anonymous for a shared one. */
  ctx: AuthCtx;
  json: string;
  /** JSON of each document when the value is an array of documents (encoded once: the value's JSON and its diffs). */
  docs: string[] | null;
  /** Each field's encoding when the value is an object holding arrays of documents (its value diffs). */
  fields: Map<string, EncodedValue> | null;
  value: unknown;
  /** null = the last run failed: matched only by the tables it (or any run of `fn`) touched. */
  readSet: ReadSet | null;
  /**
   * The last shard version at which the value changed without a commit (a debounced search re-run, an index that
   * became ready): a client holding a value "as of" that version may hold the one before, so it cannot resume.
   */
  unbumpedAt?: number;
  /** When the signed URLs in the value end, if it has any (signed-urls.ts). */
  urls?: UrlTimes | undefined;
  error: WireError | null;
  /** `${sid}\n${qidKey}` -> the subscriber (its current `Sub` is still looked up in `subs` before a delivery). */
  subs: Map<string, Sub>;
}

/** The per-identity check of a query declared with `authorize`: `\u0002${fn}\0${argsJson}\0${who}` (never shared). */
interface GateEntry {
  key: string;
  who: Who;
  fn: string;
  args: unknown;
  ctx: AuthCtx;
  /** The check refused (or failed): its subscribers hold this error and get no value. */
  error: WireError | null;
  /** When it last ran: access may end by time alone, so it runs again before a URL signed later than that goes out (`gatesBefore`). */
  at: number;
  subs: Map<string, Sub>;
}

/** A value as subscribers last received it (the base of their row diffs). */
type EntrySnapshot = { value: unknown; json: string; docs: string[] | null; fields: Map<string, EncodedValue> | null; error: WireError | null };
const snapshotOf = (e: QueryEntry): EntrySnapshot => ({ value: e.value, json: e.json, docs: e.docs, fields: e.fields, error: e.error });

/** Why entries run again, as `stats` counts it: a commit; no commit, but something they read or their rank; a signed URL that ends. */
type Rerun = "reruns" | "debouncedReruns" | "signedAgain";

type CheckOutcome = { error: WireError | null; readSet: ReadSet; touched: Set<string>; identityRead: true; tokenRead: boolean };

/**
 * Reads all of a value that is not encoded here: one that carries the caller's identity reads the token's fields only
 * then (`IdentityTrack.token`). Nothing to do for a run that did not ask who the caller is.
 */
function readWhole(value: unknown, track: IdentityTrack): void {
  if (!track.read || track.token || typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return;
  if (Array.isArray(value)) for (const x of value) readWhole(x, track);
  else for (const k of Object.keys(value)) readWhole((value as Record<string, unknown>)[k], track);
}

type RunOutcome = EntrySnapshot & {
  readSet: ReadSet | null;
  touched: Set<string>;
  identityRead: boolean;
  tokenRead: boolean;
  /** `ember dev` only (EMBER_DEV_PERF): rows read, documents returned and what the run did. */
  perf?: { read: number; returned: number; profile: QueryProfile };
};

/**
 * A query run for an HTTP caller that said a subscription follows (`warm`: the client's `httpFirst`), kept for the
 * `sub` of the same caller: its handler-phase result, the shard version, epoch and nested-memo generation it was read
 * at. Keyed by function, args and the whole verified identity (`prefetchKey`), never shared between callers.
 */
type Prefetched = { value: unknown; readSet: ReadSet; touched: Set<string>; track: IdentityTrack; version: number; epoch: string; gen: number; at: number };
/** Most prefetched runs a shard keeps (the oldest go first), and how long one waits for its `sub`. */
export const PREFETCH_MAX = 64;
export const PREFETCH_TTL_MS = 10_000;
/** Most queries one `POST /api/query/batch` (one `Shard.queryBatch` RPC) carries. */
export const MAX_QUERY_BATCH = 32;
/** One query of `Shard.queryBatch`. */
export type QueryBatchItem = { fn: string; args: unknown; resume?: { version: number; epoch: string; ik: string }; warm?: boolean };

/** Most action jobs one `claimActionJobs` / `settleActionJobs` RPC carries (a Queue batch is at most 100 messages). */
export const MAX_LEASE_BATCH = 100;
/**
 * One outcome of `Shard.settleActionJobs`: the claimed job ran (`error` null: done; else failed and retried by the
 * shard), or was `released` unstarted (the consumer ran out of lease time before reaching it). `leaseUntil`: the claim it
 * is of, as that claim's answer gave it. Without it (a consumer of the runtime before #566), of whichever claim is current.
 */
export type ActionJobOutcome = ({ jobId: string; error: { code: string; message: string } | null } | { jobId: string; released: true }) & { leaseUntil?: number };
/** What `Shard.claimActionJobs` answers per job. `checked`: this shard takes an outcome only under the claim it names. */
export type ActionJobClaim = { run: boolean; leaseMs?: number; leaseUntil?: number; checked?: true; /** Whether `beginActionJob` comes before the handler (absent: the shard has none, or was not asked). */ begin?: boolean };
/** What `Shard.settleActionJobs` answers. `final`: the shard refused that outcome (`EmberError`): sending it again is no use. */
export type SettleAnswer = { stale: string[]; failed?: Array<{ jobId: string; message: string; final?: true }> };

/** Changes of one delivery pass, per socket; `skip`: subscribers handled at the end of the pass. */
type Delivery = { perSocket: Map<string, string[]>; skip: Set<string>; broke: Map<QueryEntry, { subs: Sub[]; e: unknown }>; diffs?: Map<QueryEntry, { from: EntrySnapshot; json: string | null }> };

interface Sub {
  sid: string;
  qid: Id;
  /** `qidKey(qid)`: its key in `subs.get(sid)`. */
  qk: string;
  /** `stringify(qid)`, made once: every patch entry for it splices it. */
  qidJson: string;
  /** The entry it reads. */
  key: string;
  /** Its gate (queries with `authorize`). */
  gate?: string;
  /**
   * Its client holds other signed URLs than its entry's value has, from before a hibernation, or its entry or gate has an error of which it was
   * not told (`untold`): their times. The next value it gets is a whole one.
   */
  held?: UrlTimes | undefined;
}

/** A subscription that has not run (`Shard.dormant`): what to run. */
interface Dormant {
  sid: string;
  qid: Id;
  fn: string;
  args: string;
  told?: true;
  /** It waits for files of old rows. `key`: with whom. `json`: the value that its client holds, if it holds one that is known (`QueryEntry.json`). */
  cold?: { key: string; json?: string };
}

interface Pending {
  fn: string;
  args: unknown;
  ctx: AuthCtx;
  /** `okOnly`: remember only successful outcomes (a failed outbox delivery must be retried, not replayed). */
  dedup?: { identity: string; clientId: string; mid: string; okOnly?: boolean };
  /** WS origin: its mid is listed in the `patch` of the version that includes it. */
  origin?: { sid: string; mid: Id };
  /**
   * The socket negotiated "ack": an effect-free outcome (an error, nothing written) stays only in memory or a flagged
   * ring row, never a dedup row. Without it the client never says it is done with an outcome, and a retry after a
   * lost reply must find it for the whole dedup retention: such outcomes go where effectful ones do.
   */
  acks?: true;
  /** When it was received (Date.now() at the start of that event: the clock moves between events). */
  at: number;
  /** The caller records the metrics point (see MutationCallOptions.caller). */
  caller?: boolean;
  /** The caller asked for `outcome.gate` (see MutationCallOptions.gate). */
  gate?: true;
  /**
   * The singleton-counting scope it was queued in (singletons.ts `currentSingletonScope`; metrics on only): its point
   * takes that scope's counts, not those of the event that flushes the batch.
   */
  scope?: SingletonCounts;
  /** `encoded`: `stringify(o)` when the commit already encoded it (dedup row / ring entry), so a reply reuses it. */
  resolve: (o: MutationOutcome, encoded?: string) => void;
  /** A pull's apply (replicated-pull.ts): its failures reach `onError` once per object instance, from the puller. */
  quiet?: true;
}

const qidKey = (qid: Id) => JSON.stringify(qid);
/** Answers held at once by `denyFrame`; one more goes at once. */
const MAX_HELD_BEHIND = 1_000;
/** A refusal that a socket waits for (`Shard.denyFrame`). */
interface HeldAnswer {
  ws: WebSocket;
  sid: string;
  /** Of a mutation: what its client names it by when it sends it again. */
  dedup?: NonNullable<Pending["dedup"]>;
  frame: WireError & { t: "err"; qid: Id } | { t: "mres"; mid: Id; ok: false; error: WireError } | { t: "qres"; qid: Id; ok: false; error: WireError };
  timer: ReturnType<typeof setTimeout> | undefined;
}
/** Of `checkCallable`'s refusals, `behindError`'s. */
const isBehind = (denied: WireError) => (denied.data as Partial<UnavailableData> | undefined)?.reason === "deploying";
/** The answer to an RPC that `checkCallable` or a revocation refused. */
const notRun = (error: WireError): MutationOutcome => ({ ok: false, error, ...(isBehind(error) ? { behind: true as const } : {}) });
/** `{t:"mres", mid, ...outcome}` from the outcome's JSON (`{"ok":…}`), equal to encoding the object form. */
const mresFrame = (mid: Id, outcome: string): string => `{"t":"mres","mid":${stringify(mid)},${outcome.slice(1)}`;
/** Key of a mutation outcome: identity key, client id, qidKey(mid). */
const outcomeKey = (identity: string, clientId: string, mid: string): string => JSON.stringify([identity, clientId, mid]);
/** At most this many acked mids wait in one socket's attachment (older ones are dropped: their outcomes spill). */
const MAX_ATTACHED_ACKS = 128;

/** A mutation outcome kept for retries: `[identity, clientId, mid, resultJson]`. */
/**
 * `[identity, clientId, mid, result]`, plus `1` for an outcome with no effect (an error, or a mutation that wrote
 * nothing): running it again changes nothing, so it is never spilled to a dedup row (an older runtime reading the ring
 * ignores the flag and spills it, as before).
 */
type OutcomeEntry = [string, string, string, string] | [string, string, string, string, 1];
/** Effect-free outcomes kept in memory (`Shard.volatile`) until acknowledged or carried by a ring row. */
export const MAX_VOLATILE = 4096;
/**
 * Their total size, as the ring row writes them: the length of each entry's JSON (escapes included, a control
 * character's `\u0001` too). They all ride in one ring row's `dedup` value, which DO SQLite caps at 2 MB; a JSON unit
 * is at most 3 bytes of UTF-8 (non-ASCII is not escaped), so 256 Ki units stay under 768 KB, next to the commit's own.
 */
export const MAX_VOLATILE_UNITS = 256 * 1024;
/** An effect-free outcome larger than this is not kept in memory: it goes to the dedup generations, as before. */
export const MAX_VOLATILE_ENTRY_UNITS = 16 * 1024;
/** What the subscribers of a query get when the runtime itself failed (the log has the cause). */
const BROKE: WireError = { code: "internal", message: "internal error" };
/** What the query `fn` answered, encoded; `ResultNotEncodable` when it cannot be. */
function encodedAnswer(fn: string, value: unknown): EncodedValue {
  try {
    return encodeParts(value);
  } catch (e) {
    checkAnswer(fn, value); // (its error has the whole path)
    throw e;
  }
}
/** An entry's size in the ring row: its JSON, flagged (the longer form), plus the separating comma. */
export const entryUnits = (e: OutcomeEntry): number => stringify([e[0], e[1], e[2], e[3], 1]).length + 1;
/**
 * The most a ring row's `dedup` may hold for the effect-free outcomes in memory to ride along (same units: 512 Ki stay
 * under 1.5 MB). A commit whose own outcomes leave no room for them writes its row without them: they wait in memory
 * for a later row, so the value never grows past the limit because of them.
 */
const MAX_RING_ROW_UNITS = 512 * 1024;
/**
 * The most a commit's own outcomes put in its ring row together: the length of their JSON, 3 MiB at worst as the row holds
 * it (3 bytes a unit, or 2 for one it escapes), next to the commit's changes. One that does not fit has a dedup row of its
 * own (#520): answers that fit alone never add up to a value SQLite refuses, which would undo the whole group.
 */
const MAX_RING_OUTCOME_UNITS = 1024 * 1024;

const isExpired = (identity: Identity | null): boolean => identity?.exp !== undefined && identity.exp * 1000 <= Date.now();

/** Which identities a revocation reaches: one subject, or every identity whose claim `claim` equals `value`. */
export type RevokeMatch = { subject: string } | { claim: string; value: string | number };
/** How long a revocation is remembered at least, unless the call says (an unexpired token presented again is refused meanwhile). */
const REVOKE_MS = 10 * 60_000;
/** The longest a revocation is remembered. */
const REVOKE_MAX_MS = 24 * HOUR;
/** Past the life of a token, for clocks that differ. */
const REVOKE_MARGIN_MS = 60_000;
/** How long an upgrade may take from the Worker's check of its token to the shard: a revocation that is not remembered counts for it that long. */
const UPGRADE_MS = 60_000;
/** How long the hook has to say how long a token lives (`tokenTtl`): the sockets are cut after it. */
const TOKEN_TTL_WAIT_MS = 2_000;
/** How often a token is asked about before its socket is refused, because each answer was overtaken by a revocation. */
const TOKEN_ASKS = 3;

/**
 * How long a revocation is remembered when the call does not say: as long as a token issued before it can live
 * (`EmberAuthHook.tokenTtl`), so none is good again before it ends, and 10 minutes at least. A hook that knows no limit, or
 * fails to say in time, gets the longest there is; one without `tokenTtl` (`remoteAuth`, an app's own) the 10 minutes.
 */
export async function revokeMsOf(hook: { tokenTtl?(): number | null | Promise<number | null> } | null | undefined): Promise<number> {
  if (!hook?.tokenTtl) return REVOKE_MS;
  const ttl = await within((async () => hook.tokenTtl!())().catch(() => null), TOKEN_TTL_WAIT_MS);
  return typeof ttl === "number" && Number.isFinite(ttl) ? Math.min(REVOKE_MAX_MS, Math.max(REVOKE_MS, ttl * 1000 + REVOKE_MARGIN_MS)) : REVOKE_MAX_MS;
}

/** Whose a token was found to be, for a hook that is asked about it again. */
const whose = ({ subject, claims }: Identity): Omit<TokenRenewal, "used"> => ({ subject, ...(typeof claims?.sid === "string" ? { sid: claims.sid } : {}) });

/** When the token of `identity` was issued (ms), or null when it does not say (a session token, an API key). */
const issuedAt = (identity: Identity): number | null => {
  const iat = typeof identity.iat === "number" ? identity.iat : identity.claims?.iat;
  return typeof iat === "number" ? iat * 1000 : null;
};

/** Why `match` is not a `RevokeMatch` (null when it is). */
export function revokeMatchError(match: unknown): string | null {
  const m = match as Record<string, unknown> | null;
  const ok =
    typeof m === "object" &&
    m !== null &&
    ("subject" in m
      ? typeof m.subject === "string" && m.subject !== ""
      : typeof m.claim === "string" && m.claim !== "" && (typeof m.value === "string" || typeof m.value === "number"));
  return ok ? null : "revokeSockets: match is { subject } or { claim, value }";
}

const revokeKey = (m: RevokeMatch): string => ("subject" in m ? `sub:${m.subject}` : `claim:${m.claim}=${JSON.stringify(m.value)}`);

/** Whether `identity` is one `m` reaches. */
function revokeMatches(m: RevokeMatch, identity: Identity): boolean {
  if ("subject" in m) return identity.subject === m.subject;
  return identity.claims?.[m.claim] === m.value;
}

/** The revocation a key stands for (the inverse of `revokeKey`). */
function revokeOf(k: string): RevokeMatch | null {
  if (k.startsWith("sub:")) return { subject: k.slice(4) };
  const eq = k.indexOf("=");
  if (!k.startsWith("claim:") || eq < 0) return null;
  try {
    return { claim: k.slice(6, eq), value: JSON.parse(k.slice(eq + 1)) as string | number };
  } catch {
    return null;
  }
}

/** What a call of a revoked identity is told. `revoked` (#217 b4): the client retries with a fresh token rather than a refresh that may predate the revocation. */
const revokedError = () => ({ code: "unauthenticated", message: "access revoked: sign in again", revoked: true as const });

const errInfo = (e: unknown, fallback: string): WireError => errorInfo(e, fallback);
/** A shard registers with global:main's catalog again after this long (replicated.ts). */
const CATALOG_REREGISTER_MS = 24 * HOUR;
/** Due mutation jobs of a `.e2ee()` shard whose catalog registration failed wait this long before it is tried again. */
const CATALOG_JOB_RETRY_MS = 30_000;

/** A bucket's admission control shed a registration (`DirectoryBusy`, catalog §2 V16): retry after `retryAfterMs`. */
class DirBusy extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}
/** A bucket refused a report fence (catalog §7.1): `code` tells a retryable refusal from one that will not end. */
class DirFenceRefused extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}
/** Each pre-restore fence attempt's deadline (review A m5): "unreachable" is decided in bounded time (EE13). */
const FENCE_ATTEMPT_MS = 2_000;
/** `_ember_rt_meta` key prefix + a restore's nonce: when this database first heard of it from R2 (`BlobRestores`). */
const BLOB_RESTORED = "blob_restored:";
/** For the terminal of `ember dev`. */
const bytesText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
/** `Shard.restoring` between a `restorePrepare`'s reservation and its schedule (catalog §4.6, F6): never a nonce. */
const RESTORE_RESERVED = "\u0000reserved";

/**
 * A server frame's text without its subscription deliveries (`snap`, `patch`): null when nothing is left. For a frame
 * produced before the socket's access expired (`revokeSockets` without `close`, feature "zframe").
 */
function withoutDeliveries(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const isDelivery = (m: unknown) => typeof m === "object" && m !== null && ((m as { t?: unknown }).t === "snap" || (m as { t?: unknown }).t === "patch");
  if (!Array.isArray(parsed)) return isDelivery(parsed) ? null : text;
  const kept = parsed.filter((m) => !isDelivery(m));
  if (!kept.length) return null;
  return kept.length === parsed.length ? text : JSON.stringify(kept);
}

/** How the arm reads when a part has work: as it is, or with a failure kept to that part (`AlarmParts.read`). */
type ReadTime = (part: AlarmPart, f: () => void) => void;
const readNow: ReadTime = (_part, f) => f();
/** What the parts of an alarm turn that run jobs tell each other (`jobsTurn`, `suspectsTurn`). */
interface AlarmJobs {
  /** The platform runs this turn again. */
  readonly retry: boolean;
  /** How many ran. */
  ran: number;
  /** The rows of a kill's suspects at the turn's start, as JSON. Null: none. */
  but: string | null;
  /** The catalog registration failed in this turn (the due turn does not ask again). */
  gateFailed: boolean;
}
/** One pass over due users of the session events (`applySessionUser`). */
interface SessionPass {
  now: number;
  /** When it began (`inboxCut`). */
  from: number;
  /** The entries it may still run. */
  room: number;
  /** The resyncs to ask for at its end, by Auth object. */
  asks: Map<number, Array<{ userId: string; reason: ResyncReason }>>;
  /** Of the entries that waited for the end of the turn. */
  last: boolean;
}

/** What a call of an import wrote besides its rows: `logged` for the other shards, `touched` a version, `projected` a table of a projection. */
type ImportStep = { logged: boolean; touched: boolean; projected: boolean; settled: number | null };

export class Shard extends DurableObject<EmberEnv> implements FileRpc, ExternalIndexRpc, RestoreRpc {
  private readonly cfg: EmberConfig;
  private readonly driver: DoSqlDriver;
  /** `_files` (PLAN §7): same options as the engine's `ctx.storage`. */
  private readonly storageOpts: FileStoreOptions;
  private readonly files: FileStore;
  /** The bodies of `v.blob()` fields, and what moves them to R2 (blobs.ts). */
  private readonly bodies: BlobBodies;
  private readonly blobs: BlobMover;
  /** Old rows on their way to R2 (`.retain()`). */
  private readonly cold: ColdMover;
  /** The files of old rows that queries read. */
  private readonly oldRows: ColdFiles;
  private engine!: Engine;
  /** Due indexes (due.ts, docs/design/due-indexes.md): made at boot from the schema's bindings. */
  private due!: DueIndexes;
  /** The global indexes' changes, on their way to the index buckets (index-sender.ts, #248). */
  private gidx!: IndexSender;
  /** The rows of the app's projections, on their way to an index bucket (projection-sender.ts, #249). */
  private proj!: ProjectionSender;
  /** The named targets of projections, in `global:main` alone. */
  private pulls!: ProjectionPuller;
  private version = 0;
  private epoch = "";
  private shardName: string | null = null;

  private readonly sockets = new Map<string, WebSocket>();
  private readonly subs = new Map<string, Map<string, Sub>>();
  private readonly queries = new Map<string, QueryEntry>();
  /** Gates of queries with `authorize`, per (fn, args, identity). */
  private readonly gates = new Map<string, GateEntry>();
  private readonly chains = new Map<string, Promise<void>>();
  /**
   * Of each socket: its frames that wait for their turn, whether the one that has it is a `hello` or an `auth` whose token
   * is being checked, whether the shard closed it so that none of its frames runs any more (`over`), and whether it is
   * closed on the client's side (`gone`), after which its mutations still run and nothing is registered for it.
   */
  private readonly waiting = new WeakMap<WebSocket, { frames: number; bytes: number; check: boolean; over: boolean; gone: boolean }>();
  /** The `bytes` of all of them. */
  private waitingBytes = 0;
  /** What the opaque tokens of this shard's sockets answer now: one check per token (#651). */
  private readonly tokenChecks = new TokenChecks(async (token, renewal) => {
    const identity = await this.cfg.auth?.verify(token, { waitUntil: this.waitUntil, renewal });
    return identity ? outsideIdentity(identity) : null;
  }, () => [...this.attachments.values()].map((a) => a.token), (token, renewal) => this.cfg.auth?.shardOf?.(token, renewal));
  /** Sids whose identity still holds and is being asked about again: nothing waits for it. */
  private readonly renewingEarly = new Set<string>();
  /** Sids whose identity ended and is being asked about again (`renew`), with what came in meanwhile. */
  private readonly renewing = new Map<string, { done: Promise<void>; frames: number; bytes: number }>();
  /** Read-set index over `queries` (interval structure per (table, index); PLAN §4). */
  private index!: MatchIndex<string>;
  /** fn -> every table any run of it touched: a failing query is re-run only on commits to these. */
  private readonly knownTables = new Map<string, Set<string>>();
  /** Query keys waiting for a debounced re-run (search rank drift), and its timer. */
  private readonly debounced = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** sid -> attachment (identity / clientId), mirrored from the socket attachment. */
  private readonly attachments = new Map<string, Attachment>();
  /**
   * Sids whose attachment may carry `acks` (a superset: every path that stores acks adds the sid). A ring row that
   * lands acks rewrites only these attachments, each once, instead of walking every socket.
   */
  private readonly ackedSockets = new Set<string>();
  /**
   * sid -> qids stored as `_ember_subs` rows (did not fit in the attachment, or left by an older runtime). Each qid
   * lives in exactly one store, the attachment or the table: moving it deletes it from the other.
   */
  private readonly tableSubs = new Map<string, Set<string>>();
  /** Sockets already told `authExpired` for their current (expired) identity. */
  private readonly expiredNotified = new Set<string>();
  /** Ephemeral channels (feature "ephemeral"): in memory, rebuilt from the attachments on wake. */
  private readonly eph = new EphemeralChannels({
    socket: (sid) => this.sockets.get(sid),
    attachment: (sid) => this.attachments.get(sid),
    saveEph: (ws, eph) => {
      const att = this.attachmentOf(ws);
      const next: Attachment = { ...att, eph };
      if (this.putAttachment(ws, next)) {
        this.attachments.set(next.sid, next);
        return true;
      }
      // A channel never writes a row: a join or a state that would push the subscriptions out to `_ember_subs` (or drop
      // the token) is refused. A leave always happens.
      if (eph.ch.length >= (att.eph?.ch.length ?? 0)) return false;
      if (!this.saveAttachment(ws, next)) this.closeSignedOut(ws, next);
      return true;
    },
    send: (ws, frame) => this.send(ws, frame),
    blocked: (sid) => this.expiredSocket(sid),
    refused: (sid) => {
      const att = this.attachments.get(sid);
      if (!att || !this.frameRefused(att)) return false;
      this.expiredSocket(sid); // (tells the client, once)
      return true;
    },
    close: (ws, code, reason) => {
      const sid = this.attachmentOf(ws)?.sid;
      this.closeNow(ws, code, reason);
      if (sid) this.dropSocket(sid);
    },
    autoResponseAt: (ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0,
    shard: () => this.shardName ?? "",
    channels: () => this.cfg.app?.channels,
  });
  /** The latest migration attempt was refused: everything fails with this error until a fixed deploy. */
  private refused: { code: string; message: string } | null = null;
  /**
   * Set when the boot stopped before writing anything and the shard only reads: its runtime tables are newer than this
   * runtime (`RuntimeSchemaTooNew`), or a transaction was saved halfway (`PartialWrite`, turn-guard.ts; also
   * `TransactionGuardOff`). Nothing is recorded in the shard, and `status()` reports this instead of `_ember_migrations`.
   */
  private readOnlyStop: MigrationErrorInfo | null = null;
  /**
   * The shard catalog's directory role (docs/design/catalog.md §2.1): a bucket or the root, decided at boot (no app
   * engine then); `dirDeferred`: no `ctx.id.name` and empty storage, so the first call says which role this is.
   * `notApp` is either, read on every entry point (`static` block below).
   */
  private dir: DirBucket | DirRoot | IndexBucket | null = null;
  private dirDeferred = false;
  /** This boot's re-assertion (a bucket only; tests await it through `runInDurableObject`). */
  reasserting: Promise<void> | null = null;
  private notApp = false;
  private appBooting: Promise<void> | null = null;
  /**
   * `global:main` carries the W5 marker `"<n>+catalog"` (W5; written only by 4b2′'s `open`): it refuses
   * `shardDirectory`, `legacyPage` and `registerShard`.
   */
  private catalogMoved = false;
  /** This object instance (a restart makes a new one): tells `restoreFinish` whether the object restarted. */
  private readonly instance = crypto.randomUUID();
  /** Nonce of the restore scheduled by this instance (it applies when the object restarts). */
  private restoring: string | null = null;
  /** The data was accepted (accept.ts); this instance stays stopped until it restarts. */
  private accepting: AcceptResult | null = null;

  private pending: Pending[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  /** When `drainTimer` fires. */
  private drainAt = 0;
  private lastArmed: number | null | undefined = undefined;
  /**
   * The alarm storage holds, null for none or one already spent (`alarm`; the boot of an alarm turn cannot tell which): read once, at boot, then kept by every write of
   * it (`writeAlarm`). `lastArmed` is what this instance armed, unknown until it does; this one is known from the boot, so
   * `armAlarm` stays synchronous when it must not lose an alarm an earlier instance set (#482).
   */
  private storedAlarm: number | null = null;
  /** The boot found stored state and no alarm: `armUnarmed` looks for work once, at the first request or socket event. An alarm turn clears it: it arms by itself. */
  private unarmed = false;
  /** The alarm as it was before the arm inside the transaction now running (`armInside`). */
  private armedInside: { stored: number | null } | null = null;
  /** Last commit with changes (shard catalog `lastWrite`; persisted at report time). */
  private lastWrite: number | null = null;
  private readonly stats = { batches: 0, batchSizes: [] as number[], booted: 0, migrated: 0, rebuiltSubs: 0, backfillSteps: 0, reruns: 0, debouncedReruns: 0, signedAgain: 0, filesCollected: 0, blobsCopied: 0, blobsCollected: 0, coldRows: 0, coldFiles: 0, coldGets: 0, outboxSent: 0, outboxFailed: 0, identityRuns: 0, splits: 0, gateRuns: 0, warmed: 0, prewarms: 0, nestedReused: 0, authRenewals: 0, volatileOutcomes: 0, prefetchHits: 0, changeLogOversized: 0, zframes: 0, zframeBytesIn: 0, zframeBytesOut: 0 };
  /** The schema has external indexes (Vectorize / AI Search): commits feed the outbox. */
  private readonly hasExternal: boolean;
  /** Tables with an external index (Vectorize, AI Search): only a commit touching one may have written the outbox. */
  private readonly externalTables: ReadonlySet<string>;
  /** `.replicated()` tables (replicated.ts): in `global:main`, commits that change them feed the broadcast log. */
  private readonly replicated: ReadonlySet<string>;
  /** The `.unlogged()` tables: a commit that writes one leaves no change in the log. */
  private readonly unlogged: ReadonlySet<string>;
  /** A commit appended to the broadcast log since the alarm was last armed. */
  private bcastNew = false;
  /** The broadcast tables exist (created once per object instance). */
  private bcastReady = false;
  private bcastDraining: Promise<void> | null = null;
  /** `global:main`'s publisher of the pull layout (replicated-publish.ts): undefined until the name is known. */
  private publisherMemo: Publisher | null | undefined;
  /** A target's puller of the pull layout (replicated-pull.ts): undefined until the name is known. */
  private pullerMemo: Puller | null | undefined;
  private pullFailures: PullFailures | null = null;
  /** In the pull layout, whether `_ember_bcast_targets` still holds push rows to delete in pages (undefined: unknown). */
  private pushRowsLeft: boolean | undefined;
  /** Query functions a live subscription ran with a replicated read (`pull_fns` meta): a dormant one counts (D-55). */
  private pullFnsMemo: Set<string> | undefined;
  /** The catalog registration (replicated.ts) of this object instance, once started. */
  private registering: Promise<void> | null = null;
  /** The replica target's announcement in flight (`announcePending`, catalog §8). */
  private announcing: Promise<void> | null = null;
  private askingCopies: Promise<void> | null = null;
  /** The `buckets` layout's registration gate (catalog §5) and the persisted layout, read once. */
  private regGateMemo: RegistrationGate | undefined;
  /** The shard's reports to its bucket (catalog §7.1, slice 7a′1), over its meta. */
  private reportsMemo: ShardReports | undefined;
  /** The one report send in flight, and the one post-restore fence in flight (rule 2a). */
  private dirReporting: Promise<void> | null = null;
  private refencing: Promise<void> | null = null;
  /** The owed fence's and the due report's times as `armAlarm` last read them; dropped by a write of a `dir_re*` key. */
  private reportTimes: { fence: number | null; due: number | null } | undefined;
  private dirLayoutMemo: DirLayoutRecord | null | undefined;
  /**
   * Sockets whose mutations the gate holds (`held`), or that the boot scan found carrying `hold` (`lost`: their held
   * mutations went with an eviction): closed with 1013 at the period's end (catalog §5, AA2, BB3).
   */
  private readonly holders = new Map<WebSocket, "held" | "lost">();
  /** Sockets cut by a removal of their held entries (catalog §5, BB1): their later `mut` frames are dropped before `enqueue`. */
  private readonly cut = new WeakSet<WebSocket>();
  /** `global:main`'s side of the catalog's migration (#218 slice 2): `start`, the copy and the status. */
  private legacyMemo: LegacyCatalog | undefined;
  /** The legacy table's deletion still has rows to delete (catalog §9.2); undefined: not known yet in this instance. */
  private legacyDeleteDue: boolean | undefined;
  /**
   * #203: a schema with `.e2ee()` tables commits no mutation on a shard before that shard is in `global:main`'s catalog
   * (`ember deploy --allow-e2ee-*` checks every shard of it: a shard with encrypted data must never be missed). The
   * registration in flight that holds the mutations queued meanwhile; `catalogKnown` once the meta says it is done.
   */
  private catalogGate: Promise<void> | null = null;
  private catalogKnown = false;
  private hasE2eeTablesMemo: boolean | undefined;
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  /**
   * What `armAlarm` last read, per subsystem (undefined: unknown, read it again), so an arm re-reads only what changed.
   * Dropped by the writes that can move each: `_jobs` rows (`jobChanged`, which every write of them calls), `_files`
   * rows (`FileStore` `onWrite`, the engine's stores included), the outbox and the broadcast log (every commit, their
   * flushes, the catalog). Memory only: a new instance (eviction, restart) starts unknown, and every alarm turn, outbox
   * flush and restore reads everything again (`resetAlarmCache`).
   */
  private nextJobAt: number | null | undefined = undefined;
  private nextFilesAt: number | null | undefined = undefined;
  private nextOutboxAt: number | null | undefined = undefined;
  private nextBcastAt: number | null | undefined = undefined;
  /** #217 c5c: when the auth inbox (or its restore audit) is next due, as `armAlarm` last read it; dropped by every write of either. */
  private nextInboxAt: number | null | undefined = undefined;
  /** #217 c5c: whether this shard holds `_ember_auth_inbox` (probed once, only at N Auth shards: `cfg.auth.appSync`). */
  private inboxTables: boolean | undefined = undefined;
  /** #235: when session events (or their restore audit) are next due, and whether their tables exist here: as the two above. */
  private nextSessionAt: number | null | undefined = undefined;
  private sessionTables: boolean | undefined = undefined;
  /** What an app that no longer subscribes left waiting is gone (`forgetSessions`). */
  private sessionsForgotten = false;
  /** #235: whether this shard holds `_ember_auth_commands` (its first command creates it), probed once, set by a commit that wrote one. */
  private cmdTables: boolean | undefined = undefined;
  /** #235: when the Auth commands' first pair is next due, as `armAlarm` last read it; dropped by a commit that wrote one and by each send. */
  private nextCmdAt: number | null | undefined = undefined;
  /** #235: stuck pairs already warned about in this object's life (`stuckAuthCommands`), by target and since. */
  private cmdStuckWarned = new Set<string>();
  /** Stuck warnings in this alarm turn (`inboxFail`). */
  private stuckWarned = 0;
  /**
   * `_ember_rt_meta` `next_maint` (a time, null: none) and `backfill` (pending) as `armAlarm` last read them. Dropped by
   * `setMeta`/`deleteMeta` of that key (the only writers; a rolled back write leaves them unknown, never stale) and by
   * `resetAlarmCache`.
   */
  private nextMaintAt: number | null | undefined = undefined;
  private backfillDue: boolean | undefined = undefined;
  /** `armAlarm` calls and the subsystem reads they made (`inspect().stats`). */
  private readonly alarmStats = { alarmArms: 0, alarmJobReads: 0, alarmFileReads: 0, alarmOutboxReads: 0, alarmBcastReads: 0, alarmMetaReads: 0 };

  constructor(ctx: DurableObjectState, env: EmberEnv) {
    super(ctx, env);
    installSingletonHook();
    this.cfg = getEmberConfig();
    this.driver = new DoSqlDriver(ctx.storage);
    this.externalTables = new Set(externalIndexes(this.cfg.schema.manifest, this.cfg.schema.indexKinds).map((x) => x.table));
    this.hasExternal = this.externalTables.size > 0;
    this.replicated = replicatedSet(this.cfg.schema.manifest);
    this.unlogged = new Set(Object.entries(this.cfg.schema.manifest.tables).flatMap(([name, t]) => (t.unlogged ? [name] : [])));
    const blobBacklog: BlobBacklog = { bytes: undefined };
    const [filesGrace, blobGrace] = [filesGraceOf(this.cfg, env), blobGraceOf(this.cfg, env)];
    this.storageOpts = {
      shard: () => this.shardName,
      signer: fileSignerFromEnv(env, this.cfg.basePath),
      ...(filesGrace !== undefined ? { gcGraceMs: filesGrace } : {}),
      ...(this.cfg.files?.urlTtlSeconds !== undefined ? { urlTtlSeconds: this.cfg.files.urlTtlSeconds } : {}),
      ...fileRulesOf(this.cfg),
      onWrite: () => {
        this.nextFilesAt = undefined;
        this.blobs.changed();
      },
      // The engine's: in a mutation, whose commit is the next version, and who has that one may not have heard of the file.
      onChange: (ids) => this.filesMoved(ids, this.version + 1),
      countRefs: (id) => countRefs(this.driver, this.cfg.schema.manifest, id),
      blobBacklog,
      blobUrls: blobUrlsFromEnv(env, this.cfg.basePath),
      ...(ticketSecretFromEnv(env) ? { ticketSecret: ticketSecretFromEnv(env)! } : {}),
      ...(blobGrace !== undefined ? { blobGraceMs: blobGrace } : {}),
    };
    this.files = FileStore.ofDriver(this.driver, { ...this.storageOpts, onChange: (ids) => this.filesMoved(ids, this.version) });
    this.bodies = BlobBodies.ofDriver(this.driver, this.storageOpts);
    this.blobs = new BlobMover({
      bodies: this.bodies,
      backlog: blobBacklog,
      restores: this.blobRestores,
      bucket: () => (r2BucketOf(this.env) as BlobBucket | undefined) ?? null,
      mayWrite: () => !this.refused && !this.readOnlyStop,
      olderImport: () => this.importNow()?.older === true,
      transaction: (fn) => this.driver.transaction(fn),
      arm: () => this.armAlarm(),
      background: (p) => this.ctx.waitUntil(p),
      stats: this.stats,
      news: () => this.blobNews(),
    });
    const retained = retainRules(this.cfg.schema.manifest);
    this.cold = new ColdMover({
      shard: () => this.shardName!,
      store: () => this.engine.cold,
      rules: () => retained,
      bucket: () => (r2BucketOf(this.env) as unknown as ColdBucket | null),
      getMeta: (k) => this.getMeta(k),
      setMeta: (k, v) => this.setMeta(k, v),
      deleteMeta: (k) => this.deleteMeta(k),
      runs: () => !this.refused && !this.readOnlyStop,
      blocked: () => (this.restoring !== null ? "a restore" : !this.shardName || this.gatedOnCatalog() ? "the shard's registration in the catalog" : null),
      transaction: (fn) => this.driver.transaction(fn),
      commit: (fn) => this.commitCold(fn),
      startOver: (fn) => {
        const epoch = crypto.randomUUID();
        this.driver.transaction(() => (fn(), this.replaced(epoch)));
        this.resetSubscribers(epoch, "ember cold erase");
      },
      restoredAt: () => this.blobRestores.lastAt(),
      restoreHold: (ms) => this.blobs.restoreHold(r2BucketOf(this.env) as unknown as BlobBucket, ms),
      arm: () => this.armAlarm(),
      background: (p) => this.ctx.waitUntil(p),
      stats: this.stats,
    });
    this.oldRows = new ColdFiles({
      bucket: () => (r2BucketOf(this.env) as unknown as ColdBucket | null),
      near: () => this.replicasCache(),
      background: (p) => this.ctx.waitUntil(p),
      stats: this.stats,
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(() => this.boot());
  }

  // ------------------------------------------------------------------ boot

  private async boot(): Promise<void> {
    this.stats.booted++;
    // Before RUNTIME_DDL (which would create what a newer runtime dropped) and before any write: an older runtime
    // rolled back under a newer one must not run against tables it does not understand. Every boot (two small reads),
    // not only uncached ones.
    this.readOnlyStop = null;
    this.driver.readOnly = null;
    this.unarmed = false;
    // `_ember_rt_meta` in one read for the whole boot (`getMeta` answers from it until the boot ends).
    const stored = allStoredMeta(this.ctx.storage.sql, this.driver);
    // The shard catalog's directory roles (catalog §2.1), before anything else: a bucket or the root never runs the app
    // boot (no runtime DDL, bookmark, migration or engine, I9).
    const dir = await this.indexBucketFirst(directoryRoleAtBoot(stored, this.ctx.id.name));
    if (dir !== null) {
      this.notApp = true;
      if (dir === "deferred") this.dirDeferred = true;
      else {
        this.dir = this.openDir(dir.role, dir.persisted);
        await this.bucketBooted();
      }
      return;
    }
    await this.bootApp(stored);
  }

  /**
   * An index bucket is emptied before it takes its role when its data cannot be trusted, or when an older runtime, which
   * does not know the name, booted the empty object as an app shard (docs/design/routing.md §3.2). Its shards send it all
   * again. One that holds an app shard's data is left alone: null, and it refuses every directory call.
   */
  private async indexBucketFirst(dir: ReturnType<typeof directoryRoleAtBoot>): Promise<ReturnType<typeof directoryRoleAtBoot>> {
    if (dir === null || dir === "deferred" || dir.role.kind !== "gidx") return dir;
    const state = indexBucketState(this.driver, dir.persisted);
    if (state === "ok") return dir;
    if (state === "app") {
      console.error(`ember: ${dirRoleName(dir.role)} holds the data of an app shard: it is left as it is, and refuses every call of a global index`);
      return null;
    }
    console.error(`ember: ${dirRoleText(dir.role)} starts empty, and its shards send its entries again: ${state === "halfway" ? "a transaction of it was saved halfway" : "it had tables and no role, as a runtime without global indexes leaves it"}`);
    await this.ctx.storage.deleteAll();
    this.writeAlarm(null);
    return { ...dir, persisted: false };
  }

  /**
   * A bucket's boot (slice 6a′, DD1): the generation its secret carries starts or restarts the availability watch, and
   * a running watch keeps its alarm. Nothing on a root, nor before a bump.
   */
  private async bucketBooted(): Promise<void> {
    if (this.dir instanceof IndexBucket) await this.armDirAlarm(this.dir.nextAt());
    if (!(this.dir instanceof DirBucket)) return;
    const bucket = this.dir;
    if (DIR_TEST_FLAG && dirTest.bucketBoots) {
      const k = bucket.kinds();
      dirTest.bucketBoots.push(`${dirRoleName({ kind: "bucket", b: bucket.b })} ${k.ok && k.pairs.length > 0 ? "held" : "empty"}`);
    }
    // Re-assertion (catalog §4.5, V1): once per boot, off every ack path, in a counting scope of its own (the bucket's
    // `_dir.reassert` point carries its `root.dirOccupy`, never the scope of the call that woke the bucket: #218 slice 8,
    // D-87). `reasserting` lets a test await it.
    this.reasserting = singletonScope(() => this.reassertCounted(bucket), true, metricsEnabled(this.env));
    this.ctx.waitUntil(this.reasserting);
    await this.armDirAlarm(bucket.bootWatch(dirNeed(dirGenOf(this.env), bucket.b), dirNow()));
    // The aggregates' duty (review A M2): owed with no alarm after a reset between its commit and `setAlarm`, during its
    // write, or an alarm an older runtime consumed.
    await this.armDirAlarm(bucket.aggDue());
  }

  /**
   * The re-assertion and its `_dir.reassert` point (when it called the root): `ok`, or an error point when the root
   * refused it or adopted another layout (Mira on #390), as when it threw. Never throws.
   */
  private async reassertCounted(bucket: DirBucket): Promise<void> {
    const t0 = performance.now();
    try {
      const r = await bucket.reassert();
      if (r !== "none" && metricsEnabled(this.env)) this.recordDirectory("reassert", t0, r === "ok" ? null : "Refused");
    } catch (e) {
      console.error(`ember: bucket ${bucket.b}'s re-assertion failed`, e);
      if (metricsEnabled(this.env)) this.recordDirectory("reassert", t0, "Error");
    }
  }

  /** Arms a directory object's alarm at `at` unless one is due sooner (a call never postpones the watch's firing). */
  private async armDirAlarm(at: number | null): Promise<void> {
    if (at === null) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(alarmTime(at));
  }

  /**
   * A directory role's object; a bucket reaches the root through the counted `rootStub` (its first contacts and its
   * re-assertion), and the root reads the secret, the registry, `global:main` (its refinement only, off every
   * first-write path) and the buckets through `host` (catalog §4.5).
   */
  private openDir(role: DirRole, persisted: boolean): DirBucket | DirRoot | IndexBucket {
    if (role.kind === "gidx") return new IndexBucket(this.ctx.storage, role, persisted);
    const raw = this.env as unknown as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : "unknown");
    return openDirectory(this.ctx.storage, role, persisted, (a) => (rootStub(this.env) as unknown as Shard).dirOccupy(a), {
      layout: () => dirLayoutOf(this.env),
      gen: () => {
        const g = dirGenOf(this.env);
        return Math.max(g?.all?.[0] ?? 0, ...[...(g?.b?.values() ?? [])].map((x) => x[0]));
      },
      local: isLocalDev(raw),
      registry: raw.EMBER_REGISTRY as RootRegistry | undefined,
      project: str(raw.EMBER_PROJECT),
      env: str(raw.EMBER_ENV),
      evidence: async () => {
        const r = await (singletonStub(this.env, "global", this.cfg.schema.manifest) as unknown as Shard).dirRootEvidence();
        return { rootDoId: r.rootDoId, traces: r.traces };
      },
      kinds: (b) => (dirStub(this.env, b) as unknown as Shard).dirKinds(b),
    });
  }

  /** Today's boot of an app shard (`stored`: its `_ember_rt_meta`, null when there is none). */
  private async bootApp(stored: Map<string, string> | null): Promise<void> {
    const create = this.cfg.createEngine ?? DEFAULT_CREATE_ENGINE;
    const schemaVersion = this.cfg.schema.manifest.version;
    const idKey = this.ctx.id.toString();
    const verify = stored?.has(VERIFY_SCHEMA) === true;
    // Only while the storage says the same version: another isolate may have restored it to a time before this deploy.
    const deployId = codeVersionOf(this.env);
    const cached = !verify && verifiedInIsolate.get(idKey) === schemaVersion && (deployId === null || stored?.get("deploy_version") === deployId);
    // This boot stores the running version: a mark that it did not take would count again at the next one, whatever this one found.
    if (!cached) verifiedInIsolate.delete(idKey);
    // Before any write (docs/design/partial-writes.md §5), on every boot: a stored open guard.
    const guard = guardAtBoot(this.ctx.storage.sql, idKey);
    this.driver.counters.select[0] += guard.statements - 1;
    this.driver.counters.select[1] += guard.read;
    this.driver.rowsRead += guard.read;
    this.driver.counters.other[0]++;
    this.driver.guard.known(guard.exists);
    if (guard.stop) return this.refuseReadOnly(guard.stop, create, schemaVersion);
    // The first start with accepted data (accept.ts) did not finish.
    const trial = stored?.get(ACCEPT_TRIAL);
    if (trial !== undefined && trial !== TRIAL_DUE) return this.refuseReadOnly(acceptedUnusable(trial), create, schemaVersion);
    // Before anything here arms, and inside `blockConcurrencyWhile`: no call and no alarm runs during the read.
    this.storedAlarm = await this.ctx.storage.getAlarm();
    const rtValue = stored?.get("rt_schema") ?? null;
    const raw = rtValue === null || rtValue.trim() === "" ? null : rtValue;
    // `global:main`'s W5 marker (`open`): upgraded from its `n`, kept as a suffix.
    const moved = catalogMarker(raw, this.nameAtBoot(stored));
    this.catalogMoved = moved !== null;
    const storedRt = moved ?? raw;
    if (runtimeSchemaAhead(storedRt)) return this.refuseReadOnly(runtimeSchemaTooNew(storedRt!), create, schemaVersion);
    this.metaCache = stored ?? new Map();
    try {
      await this.bootCurrent(create, schemaVersion, idKey, cached, stored, storedRt, guard.newest, verify, trial !== undefined);
      if (trial !== undefined) await this.trialEnded();
    } catch (e) {
      if (trial !== undefined) await this.trialFailed(e);
      throw e;
    } finally {
      this.metaCache = null;
    }
    this.bornMarker(stored);
    this.indexesBoot();
  }

  private newestLogged(): number {
    return Number(this.driver.exec("SELECT MAX(version) AS v FROM _ember_changes").rows[0]?.v ?? 0);
  }
  private versionAtBoot(newest: number): number {
    return Math.max(Number(this.getMeta("version") ?? "0"), newest);
  }

  /**
   * The first start with accepted data finished, once what every later one needs was read too: its tables are made as a
   * group and looked for by one of them. One that ended early, its migration refused, has shown nothing: the next is the first.
   */
  private async trialEnded(): Promise<void> {
    if (this.refused?.code === "MigrationFailed") throw new EmberError("MigrationFailed", this.refused.message);
    this.statusNow(this.shardName ?? "");
    if (this.refused) {
      this.setMeta(ACCEPT_TRIAL, TRIAL_DUE);
      // As below: `running` would stop the shard, for a migration that the next deploy may fix.
      return this.ctx.storage.sync();
    }
    this.alarmCandidates(Date.now());
    this.resetAlarmCache();
    this.deleteMeta(ACCEPT_TRIAL);
    // Before the first answer: a restart in between would find `running`, and stop a shard whose data has just worked.
    await this.ctx.storage.sync();
    // Not before: a restore to this bookmark would find the trial unfinished.
    await this.recordBookmark("migrate");
  }

  /** It threw: the boot goes with it, and the next one stops the shard (`acceptedUnusable`), so that it can still be restored. */
  private async trialFailed(e: unknown): Promise<void> {
    const { code, message } = errInfo(e, "Error");
    console.error(`ember: the first start with accepted data failed (${code})`, message);
    try {
      this.setMeta(ACCEPT_TRIAL, `${code}: ${message}`.slice(0, 1000));
      await this.ctx.storage.sync();
    } catch {
      // `TRIAL_RUNNING` stops the next boot too.
    }
  }

  /**
   * A born-bucketed environment's `global:main` writes the W5 marker at its first boot under the layout secret (catalog
   * §9.1 "New environments", #348 N4): it never had a legacy catalog, so a later version without the secret (a rollback
   * out of the CLI, a secret deleted by hand) refuses legacy registrations loudly instead of writing legacy rows.
   */
  private bornMarker(stored: Map<string, string> | null): void {
    if (this.catalogMoved || this.refused || this.readOnlyStop) return;
    if (!dirLayoutOf(this.env)?.born || this.nameAtBoot(stored) !== REPLICATED_SOURCE) return;
    // A legacy table with rows is not a born environment's (a `born` secret set by hand): no marker, so nothing deletes
    // them; `GET /shards/migration` says the environment needs `migrate` (#351 n4).
    if (this.legacy.status().maxRowid > 0) return;
    // Its first boot: the secret is the one the environment is born with. Later the root says which record is open.
    this.markOpen(this.version === 0 ? dirLayoutOf(this.env) : null, false);
  }

  /**
   * The stored name; without one (the first call stores it, and the object may have stopped before), `global:main` if this
   * is its id. Not `ctx.id.name`: an alarm may come without it.
   */
  private nameAtBoot(stored: Map<string, string> | null): string | null {
    return stored?.get("shard") ?? (isShardId(this.env, this.ctx.id, REPLICATED_SOURCE) ? REPLICATED_SOURCE : null);
  }

  /**
   * Whether the migration may build indexes itself (#503): not if the last one to this version began to and was killed
   * (`INDEX_BUILD_MARK`). The mark is written, and waited for, only when there is an index to build.
   */
  private async indexBuild(version: string): Promise<boolean> {
    if (this.getMeta(INDEX_BUILD_MARK) === version) return false;
    try {
      if (!this.engine.buildsIndexes?.()) return true;
    } catch {
      return false; // no build then: `migrate()` says an error of the plan again, and one of the look must not stop every boot
    }
    this.setMeta(INDEX_BUILD_MARK, version);
    await this.ctx.storage.sync();
    return true;
  }

  /** The W5 marker, and the record it is of (null: not known here). */
  private markOpen(rec: DirLayoutRecord | null, keepLegacy: boolean): void {
    this.driver.transaction(() => {
      // With the marker, which older runtimes accept only under this name.
      if (!this.shardName) this.setMeta("shard", REPLICATED_SOURCE);
      this.setMeta("rt_schema", `${RUNTIME_SCHEMA}+catalog`);
      if (rec) this.setMeta(OPEN_RECORD, `${rec.n}:${rec.incarnation}`);
      if (keepLegacy) this.setMeta("keep_legacy", "1");
    });
    // Once committed: the in-memory flag and the deletion's alarm follow the stored marker, never ahead of it.
    this.catalogMoved = true;
    this.legacyDeleteDue = undefined;
    this.armAlarm();
    this.indexesOpened();
  }

  private async bootCurrent(create: NonNullable<EmberConfig["createEngine"]>, schemaVersion: string, idKey: string, cached: boolean, stored: Map<string, string> | null, storedRt: string | null, newest: number | undefined, verify: boolean, trial: boolean): Promise<void> {
    // PITR (restore.ts): the first boot under a new Worker version records the state the previous code left behind,
    // before the migration and before any request of the new code runs. The bookmark is taken here, before the
    // runtime tables are created or upgraded (its row is written with them, below): restoring
    // `deploy:<v>` must bring back runtime tables the previous runtime understands (what restoring a shard refused with
    // RuntimeSchemaTooNew from the older runtime relies on: `restorePrepare` with `discardNewer`). A brand-new shard records it too (its state "before" is
    // empty): `--to deploy:<v>` must roll back what it wrote under v. If the bookmark cannot be taken, a
    // `deploy-missed:<v>` row (no bookmark) says so, and deploy targets refuse this shard instead of silently resolving
    // past the writes made under v.
    const deployId = codeVersionOf(this.env);
    let deployMark: string | null | undefined;
    let deployInbox: InboxMarks | null = null;
    this.probeInbox();
    if (deployId && (stored?.get("deploy_version") ?? null) !== deployId) {
      try {
        deployInbox = this.inboxMarksNow();
      } catch {
        deployInbox = null; // its absence asks the audit from 0, never a missed bookmark
      }
      try {
        deployMark = await this.ctx.storage.getCurrentBookmark();
      } catch {
        deployMark = null; // no PITR here (as in recordBookmark)
      }
    }
    // Durable before the migration, and after the deploy's bookmark: restored to it, the shard has its first start again.
    if (trial) {
      this.setMeta(ACCEPT_TRIAL, TRIAL_RUNNING);
      await this.ctx.storage.sync();
    }
    // Runtime tables already at RUNTIME_SCHEMA exist (with `_files`; what is newer of it comes from `ensureTables`,
    // below): no DDL on such a wake.
    const upgrade = !cached && storedRt !== String(RUNTIME_SCHEMA);
    const deploy = deployId !== null && deployMark !== undefined ? { id: deployId, mark: deployMark, inbox: deployInbox } : null;
    // One transaction (docs/design/partial-writes.md §2): an upgrade cut between its `DROP TABLE _jobs` and the rename
    // would lose every job, and one kept without the bookmark taken before it would have the next boot record a
    // `deploy:` bookmark of tables the previous runtime refuses.
    if (upgrade || deploy) {
      this.driver.transaction(() => {
        if (upgrade) {
          const rt = Number(storedRt ?? "0");
          this.driver.exec(RUNTIME_DDL);
          for (const sql of FILES_DDL) this.driver.exec(sql);
          if (rt < RUNTIME_SCHEMA) {
            upgradeRuntimeTables(this.driver, rt, ringSize(this.cfg));
            this.setMeta("rt_schema", this.catalogMoved ? `${RUNTIME_SCHEMA}+catalog` : String(RUNTIME_SCHEMA));
          }
        }
        if (deploy) {
          const at = Date.now();
          this.driver.exec("INSERT INTO _ember_bookmarks(at, bookmark, reason) VALUES (?, ?, ?)", at, deploy.mark ?? "", deploy.mark ? `deploy:${deploy.id}` : `deploy-missed:${deploy.id}`);
          if (deploy.mark && deploy.inbox) inboxNoteBookmark(this.driver, deploy.mark, at, deploy.inbox);
          // (The upgrade may have filled the change log.)
          if (upgrade || newest === undefined) newest = this.newestLogged();
          // Before the next line, which writes to what this one reads.
          this.fileChanges.start(this.getMeta("deploy_version"), deploy.id, this.versionAtBoot(newest));
          this.setMeta("deploy_version", deploy.id);
        }
      });
      if (upgrade && !deploy) newest = undefined;
    }

    // Before a query can read them: a table as it was at the bookmark can have a tenant that was erased since. `restoreFinish` empties
    // them for good, and this is every start until then.
    if (restoredInIsolate.has(idKey)) this.driver.transaction(() => forgetProjectionTargets(this.driver));

    const indexBuildBudget = indexBuildBudgetOf(this.cfg);
    this.engine = create({
      schema: this.cfg.schema,
      functions: this.cfg.functions,
      driver: this.driver,
      now: () => Date.now(),
      random: Math.random,
      storage: this.storageOpts,
      tokens: () => tokenKeysOf(this.env as Record<string, unknown>),
      ...(this.cfg.triggers !== undefined ? { triggers: this.cfg.triggers } : {}),
      // #235: `ctx.authCommands` routes by the app's Auth shards.
      ...(this.cfg.auth?.commands?.shards !== undefined ? { authShards: this.cfg.auth.commands.shards } : {}),
      // `ctx.scheduler.get/list` read `_jobs` in the same transaction (PLAN §8).
      scheduledFunctions: { get: (id) => this.scheduledJob(id), list: (o) => this.scheduledJobs(o) },
      // `defineApp({ limits })` (PLAN §3): the project's limits; each function may set its own.
      ...(this.cfg.app?.limits ? { limits: this.cfg.app.limits } : {}),
      // #503: a new index over few rows is ready for the request that wakes the shard.
      ...(indexBuildBudget ? { indexBuildBudget } : {}),
      // `defineApp({ storage: { compactFormat } })` / `createEmberWorker({ compactFormat })`: the format of new tables.
      ...this.compactFormatOpt(),
      // The index keys of a new shard's tables leave its key out (docs/design/key-format-4.md §2).
      ...(this.ctx.id.name !== undefined ? { bornAs: this.ctx.id.name } : {}),
      // `ember deploy --allow-e2ee-migration | --allow-e2ee-downgrade` (docs/design/e2ee.md §7.1): bound to its schema.
      ...this.e2eeAllowOpt(),
    });
    this.index = createMatchIndex<string>(this.cfg.schema);
    // Known before the migration: a `.replicated()` table is the source's own data in global:main and a copy elsewhere
    // (migrate.ts); a brand-new shard learns its name with its first request, and has nothing to migrate yet. And before
    // the index sender, which asks whether this is `global:main` (`openLayout`).
    this.shardName = this.getMeta("shard");
    this.due = this.openDue();
    this.gidx = this.openIndexSender();
    this.proj = this.openProjections();
    this.refused = null;

    let migrated = false;
    const from = this.getMeta("schema_version");
    if (!cached) {
      // A runtime upgrade may have storage work for an unchanged schema (classic tables -> compact storage).
      if (from !== schemaVersion || verify || this.engine.storageBehind()) {
        const build = await this.indexBuild(schemaVersion);
        try {
          this.driver.transaction(() => {
            if (verify) this.deleteMeta(VERIFY_SCHEMA);
            const report = this.engine.migrate({ build });
            if (this.getMeta(INDEX_BUILD_MARK) !== null) this.deleteMeta(INDEX_BUILD_MARK);
            if (report.staged.length) this.setMeta("backfill", "1");
            this.setMeta("schema_version", schemaVersion);
            this.driver.exec(
              "INSERT INTO _ember_migrations(at, from_version, to_version, ok) VALUES (?, ?, ?, 1)",
              Date.now(), from, schemaVersion,
            );
            // Due bindings the deploy removed or redefined leave nothing behind (due-indexes.md §6.2), nor does state a
            // rollback left unmaintained (§5.1). With the migration: the next boot sees none, and would not do it.
            this.due.resetStore();
            this.due.migrated(from, schemaVersion, Date.now(), [...(this.metaCache?.keys() ?? [])]);
            // The same for the rows that the global indexes and the projections have sent, or were sending, of these tables.
            this.gidx.rewritten();
            this.proj.rewritten(null);
            // The bucket's report (catalog §7.1, F11): due once after each migration, at `migrated_at + hash(name) mod
            // 1 h`, and with it: nothing would report this schema after a cut between them. A brand-new shard learns its
            // name with its first request: its report is due at the spread's end, and rides on its first registration
            // (V15), which sends a due report whatever its time.
            if (this.shardName !== REPLICATED_SOURCE && this.bucketLayout() !== null) {
              this.reports.markDue(dirNow() + (this.shardName ? stableHash(`ember-report:${this.shardName}`) % REPORT_SPREAD_MS : REPORT_SPREAD_MS));
            }
          });
          migrated = true;
          this.stats.migrated++;
        } catch (e) {
          // MigrationRefused (or a failing DDL): the transaction rolled back; the shard keeps its old schema and
          // refuses work until a deploy fixes the schema. Recorded for `GET /api/_ember/status` / `deploy --wait`.
          // The boot's meta copy saw the rolled-back writes: read it again.
          this.metaCache = allStoredMeta(this.ctx.storage.sql, this.driver) ?? new Map();
          const err = errInfo(e, "MigrationFailed");
          this.refused = err;
          this.driver.exec(
            "INSERT INTO _ember_migrations(at, from_version, to_version, ok, code, message) VALUES (?, ?, ?, 0, ?, ?)",
            Date.now(), from, schemaVersion, err.code, err.message,
          );
          this.driver.exec("DELETE FROM _ember_migrations WHERE id <= (SELECT MAX(id) FROM _ember_migrations) - 100");
          console.error(`ember: migration to ${schemaVersion.slice(0, 12)} refused`, err.message);
        }
      }
      // The same schema, and an older runtime: what is Ember's own is made here, before the alarm or a file operation needs it.
      // Without them the shard still answers what it can, a restore above all; the engine's first call and the next boot try again.
      let whole = true;
      if (!migrated && !this.refused) {
        try {
          this.engine.ensureTables();
        } catch (e) {
          whole = false;
          console.error("ember: tables of this version could not be made", e);
        }
      }
      // Only once it is durable: were the commit refused (turn-guard.ts) in an isolate that lives on, the next boot would
      // skip the migration.
      if (whole && !this.refused) void this.ctx.storage.sync().then(() => verifiedInIsolate.set(idKey, schemaVersion), () => undefined);
    }

    // The newest change-log entry carries the version (meta `version` is only what runtimes before v3 wrote).
    // Read by the guard's check (`guardAtBoot`), except on the first boot under a runtime with the guard.
    newest ??= this.newestLogged();
    this.version = this.lagged = this.versionAtBoot(newest);
    if (!deploy) this.fileChanges.start(deployId, deployId, this.version);
    this.loadDedup();
    if (!cached) this.trimRing();
    this.loadOversized();
    this.ring = null;
    this.volatile.clear();
    this.volatileSizes.clear();
    this.volatileUnits = 0;
    this.spilledClients.clear();
    let epoch = this.getMeta("epoch");
    if (!epoch) {
      epoch = crypto.randomUUID();
      this.setMeta("epoch", epoch);
    }
    this.epoch = epoch;
    if (!this.refused) this.gidx.boot(migrated);
    if (!this.refused && this.shardName) this.proj.boot();

    if (migrated && !trial) await this.recordBookmark("migrate");
    if (migrated) this.ctx.waitUntil(this.reportCatalog(true));
    this.rebuildRegistry();
    this.dirBootScan();
    this.catalogBoot();
    // After a migration (possibly fixing an earlier refusal, during which the alarm stood down) re-arm for jobs too.
    // Due bindings too (§6.1): the first boot of a runtime that delivers them finds rows no alarm was ever set for, and a
    // boot after a crash finds the marker.
    if (this.refused) return;
    const backfill = this.filling();
    if (migrated) this.armEarlier(true);
    // No stored alarm: there is none, or it is the one that woke this instance, which the platform fires again if a kill
    // ends its turn. An alarm written here would take that retry's place on every such boot: with a due row's time the
    // overdue jobs would wait for it, and with `now` the kills would follow each other at once. Nothing is written: an
    // alarm turn arms as it ends, and any other instance at its first request (`unarmed`), both from every table.
    else if (this.storedAlarm !== null) {
      if (backfill || this.due.active || this.gidx.active || this.proj.active || this.pulls.active) this.armEarlier(backfill);
      else if (this.spentAlarm()) this.writeAlarm(Date.now());
    }
    // Cached or not: an isolate can outlive the kill that ended the platform's last retry (on Cloudflare 8 of 60 CPU kills
    // did not end it, #493). Most wakes of an idle shard are cached, so with nothing to arm this must stay cheap: 2 rows.
    this.unarmed = stored !== null && this.storedAlarm === null;
  }

  /**
   * The arm of an instance that has not armed yet (its boot, `dueArm`): only ever moves the stored alarm earlier. Not
   * every subsystem's next time is known yet (`pullUnknown`), nor read here: a boot for due rows reads theirs alone. An
   * alarm nobody needs any more fires once and its turn arms from the tables. `all`: every known candidate (a migration,
   * a backfill), else the due bindings' alone.
   */
  private armEarlier(all: boolean): void {
    const now = Date.now();
    const stored = this.storedAlarm;
    if (stored !== null && stored <= now) {
      // It fires at once, or the platform holds its retry, and its turn arms from every table: a due time here may be a
      // later one than what it is for (a job). Not written again either: that restarts the platform's count of 6 retries
      // and its backoff, and at the boot of an alarm that always kills the object, it would fire again within milliseconds.
      if (this.spentAlarm()) this.writeAlarm(now);
      return;
    }
    const candidates = all ? this.alarmCandidates(now) : [...this.due.candidates(now).map((at) => this.parts.after("due", at)), ...this.indexCandidate(now)];
    if (!candidates.length) return;
    const target = Math.min(Math.max(Math.min(...candidates), now), now + MAX_ALARM_AHEAD_MS);
    // `lastArmed` stays unknown: the first arm after the boot sets its own target.
    if (stored === null || stored > alarmTime(target)) this.writeAlarm(target);
  }

  /**
   * The stored alarm is so far in the past that no retry of it is left: after refused commits (turn-guard.ts) the platform
   * can keep the time of an alarm it dropped (docs/design/partial-writes.md §9).
   */
  private spentAlarm(): boolean {
    return this.storedAlarm !== null && this.storedAlarm <= Date.now() - ALARM_RETRIES_MS;
  }

  /**
   * The first request of an instance whose boot found no alarm: one is set if a table needs it (the platform dropped the
   * alarm after its last retry, a runtime before the guard was killed between a commit and its arm, or this runtime is the
   * first that delivers a due index). Not at boot: an alarm's own boot sees none either (`bootCurrent`).
   */
  private armUnarmed(): void {
    this.unarmed = false;
    if (this.storedAlarm === null && this.lastArmed === undefined && !this.refused) this.armEarlier(true);
  }

  private openDue(): DueIndexes {
    const due = new DueIndexes(
      {
        driver: this.driver,
        getMeta: (k) => this.getMeta(k),
        setMeta: (k, v) => this.setMeta(k, v),
        deleteMeta: (k) => this.deleteMeta(k),
        policy: { backoff: (n) => this.backoff(n), maxAttempts: this.cfg.scheduler?.maxAttempts ?? 5 },
        indexReady: (table, index) => this.engine.indexReady(table, index),
        jobLive: (id) => this.driver.exec(`SELECT 1 AS x FROM _jobs WHERE job_id = ? AND state NOT IN ${TERMINAL_STATES}`, id).rows.length > 0,
        inTransaction: () => this.driver.depth > 0,
        dev: () => (this.devPerf ? (line, info) => console[info ? "log" : "warn"](`ember: ${this.shardName ?? "?"}: ${line}`) : null),
      },
      this.cfg.schema.manifest,
    );
    return due;
  }

  private openIndexSender(): IndexSender {
    const gidx = new IndexSender({
      driver: this.driver,
      manifest: this.cfg.schema.manifest,
      env: this.env,
      sendsAs: () => this.sendsAs(),
      version: () => this.version,
      epoch: () => this.epoch,
      layout: () => this.openLayout(),
      getMeta: (k) => this.getMeta(k),
      setMeta: (k, v) => this.setMeta(k, v),
      deleteMeta: (k) => this.deleteMeta(k),
      armedAt: () => this.storedAlarm,
      arm: () => this.armAlarm(),
      send: (b, a) => (gidxStub(this.env, b) as unknown as Shard).gidxReceive(a),
      keepAlive: (p) => this.ctx.waitUntil(p),
    });
    this.hookRollback(this.due, gidx, this.proj);
    return gidx;
  }

  /** What a transaction that rolls back takes from the memory of those who wrote in it. */
  private hookRollback(due: DueIndexes, gidx: IndexSender, proj: ProjectionSender | undefined): void {
    const retains = Object.values(this.cfg.schema.manifest.tables).some((t) => t.retain);
    this.driver.onRollback = !due.active && !gidx.active && !proj?.active && !retains ? null : () => {
      // (Made after this is first called.)
      if (retains) this.cold?.rolledBack();
      if (due.active) due.rolledBack();
      if (gidx.active) gidx.rolledBack();
      if (proj?.active) proj.rolledBack();
    };
  }

  /** The projections of this kind of shard: opened again once a new shard has its name. */
  private openProjections(): ProjectionSender {
    const proj = new ProjectionSender({
      driver: this.driver,
      env: this.env,
      projections: this.cfg.app?.projections ?? [],
      name: () => this.shardName,
      sendsAs: () => this.sendsAs(),
      version: () => this.version,
      epoch: () => this.epoch,
      layout: () => this.openLayout(),
      getMeta: (k) => this.getMeta(k),
      setMeta: (k, v) => this.setMeta(k, v),
      deleteMeta: (k) => this.deleteMeta(k),
      armedAt: () => this.storedAlarm,
      arm: () => this.armAlarm(),
      sync: () => this.ctx.storage.sync(),
      run: (p) => this.engine.runProjection(p),
      send: (b, a) => (gidxStub(this.env, b) as unknown as Shard).projReceive(a),
      keepAlive: (p) => this.ctx.waitUntil(p),
    });
    this.hookRollback(this.due, this.gidx, proj);
    this.pulls = new ProjectionPuller({
      driver: this.driver,
      projections: this.isReplicatedSource ? (this.cfg.app?.projections ?? []) : [],
      epoch: () => this.epoch,
      deploy: codeVersionOf(this.env) ?? "",
      free: () => this.sendsAs() !== null,
      layout: () => this.openLayout(),
      ask: (b, a) => (gidxStub(this.env, b) as unknown as Shard).projPull(a),
      apply: async (args) => {
        const r = await new Promise<PullApplyOutcome>((resolve) => this.enqueue({ fn: PROJECTION_APPLY_FN, args, ctx: callerCtx(null, false), resolve, at: Date.now(), quiet: true }));
        if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message ?? ""}`);
        return r.value as ProjectionApplied;
      },
      armedAt: () => this.storedAlarm,
      arm: () => this.armAlarm(),
      keepAlive: (p) => this.ctx.waitUntil(p),
    });
    return proj;
  }

  /** The shard's name while it may tell the index buckets anything. */
  private sendsAs(): string | null {
    return this.refused || this.readOnlyStop || this.restoring !== null || this.accepting ? null : this.shardName;
  }

  /**
   * The bucket layout, once this shard has proof that it is open (docs/design/routing.md §3.2): not the Worker's secret, which
   * is there while `migrate` can still be aborted. A shard's is the acknowledgment it stored: a bucket gives none while the
   * root says `closed`, nor under a record that is not the root's. `global:main` does not register: its own is the record it
   * stored with its marker, when `open` could no longer be taken back, or at its first boot in a born environment, which was
   * never closed. Without it the root's answer counts (`askRootWhetherOpen`). A secret that names another one is no proof.
   */
  private openLayout(): DirLayoutRecord | null {
    const rec = this.bucketLayout();
    if (!rec) return null;
    if (this.isReplicatedSource) return this.getMeta(OPEN_RECORD) === `${rec.n}:${rec.incarnation}` ? rec : null;
    return this.getMeta("dir_registered") !== null ? (this.dirLayoutMemo ?? null) : null;
  }

  /** The proof is there: the shard's global indexes start, with all its rows to send, and so do its projections. */
  private indexesOpened(): void {
    if (!(this.gidx?.closed || this.proj?.active || this.pulls?.active) || this.refused || this.readOnlyStop || !this.openLayout()) return;
    if (this.proj.nextAt(Date.now()) !== null || this.pulls.nextAt(Date.now()) !== null) this.armAlarm();
    if (!this.gidx.closed) {
      this.opening?.done();
      this.opening = null;
      return;
    }
    try {
      const gidx = this.openIndexSender();
      gidx.boot(false);
      this.gidx = gidx;
      this.opening?.done();
      this.opening = null;
    } catch (e) {
      // The registration stands. The next boot starts them.
      return console.error(`ember: the global indexes of ${this.shardName} could not start`, e);
    }
    if (this.gidx.nextAt(Date.now()) === null) return;
    this.gidx.kick();
    this.armAlarm();
  }

  /** Resolves once `indexesOpened` started them. */
  private opening: { started: Promise<void>; done: () => void } | null = null;
  /** When `openIndexes` is due again. */
  private openAgainAt: number | null = null;

  /**
   * Asks for the proof now, for up to `ms`: a shard from before the migration registers anew only within 24 h by itself. It
   * waits for the start alone, not for what else follows a registration. Without an answer the alarm asks again.
   */
  private async openIndexes(ms: number): Promise<void> {
    if (!(this.gidx.closed || this.proj.mustOpen || this.pulls.mustOpen) || this.refused || this.readOnlyStop || !this.bucketLayout()) return;
    this.openAgainAt = Date.now() + OPEN_INDEXES_RETRY_MS;
    if (!this.opening) {
      let done = () => {};
      this.opening = { started: new Promise<void>((r) => (done = r)), done: () => done() };
    }
    const asked = this.isReplicatedSource ? this.askRootWhetherOpen() : this.registerInCatalog(false);
    await withTimeout(Promise.race([asked, this.opening.started]), ms, `the shard catalog, asked for ${this.shardName}'s global indexes,`).catch((e: unknown) => console.error("ember: shard catalog", e));
    if (this.mustOpen) this.armAlarm();
  }

  /** What the index buckets have of this shard may be wrong, or is late, and it does not know of an open layout. */
  private get mustOpen(): boolean {
    return this.gidx.mustOpen || this.proj.mustOpen || this.pulls.mustOpen;
  }

  /** At the end of a boot, and once a new shard has its name. Without a global index nothing asks, and no marker is written again. */
  private indexesBoot(): void {
    if (!this.shardName || this.refused || this.readOnlyStop) return;
    // A new `global:main` has just learned its name.
    if (this.isReplicatedSource) this.indexesOpened();
    if (this.mustOpen || (this.isReplicatedSource && this.gidx.closed)) this.ctx.waitUntil(this.openIndexes(GATE_ATTEMPT_MS));
  }

  /**
   * `global:main` without its record of `open`: before it, or restored to before it (catalog §4.6). One in a born
   * environment writes its own, unless it has legacy rows: that one needs `migrate`, whatever the root says.
   */
  private async askRootWhetherOpen(): Promise<void> {
    const rec = dirLayoutOf(this.env);
    if (!rec || (rec.born && !this.catalogMoved)) return;
    const r = await (rootStub(this.env) as unknown as Shard).dirRootStatus();
    if (!r.ok || this.refused || this.restoring) return;
    // A root nobody called yet takes the record of a born environment's secret with its first call.
    const open = r.root === "none" ? rec.born : r.root === "decided" && r.state === "open" && r.record?.n === rec.n && r.record.incarnation === rec.incarnation;
    // `keep_legacy` may have gone with the marker: what legacy rows came back stay until `--drop-legacy`.
    if (open) this.markOpen(rec, !this.catalogMoved && this.legacy.status().maxRowid > 0);
  }

  private indexCandidate(now: number, read = readNow): number[] {
    const at: number[] = [];
    if (this.mustOpen && this.bucketLayout()) at.push((this.openAgainAt ??= now + OPEN_INDEXES_RETRY_MS));
    for (const [part, sender] of [["indexes", this.gidx], ["projections", this.proj], ["projectionPulls", this.pulls]] as const) {
      read(part, () => {
        const next = sender.nextAt(now);
        if (next !== null) at.push(this.parts.after(part, next));
      });
    }
    return at;
  }

  /**
   * `{ e2eeAllow }` when the deploy set `EMBER_E2EE_ALLOW` (`parseE2eeAllow`), else nothing. With an arm token (#203),
   * only on a shard whose preflight recorded that same token: a shard the deploy did not check keeps its refusals.
   */
  private e2eeAllowOpt(): { e2eeAllow?: E2eeAllow & { version: string } } {
    const allow = parseE2eeAllow((this.env as unknown as Record<string, unknown>)[E2EE_ALLOW_VAR]);
    if (!allow) return {};
    if (allow.token !== undefined && this.getMeta(E2EE_ALLOW_ARM_META) !== allow.token) return {};
    const { token: _token, ...bound } = allow;
    return { e2eeAllow: bound };
  }

  /** `{ compactFormat }` when the config or the app sets one (`compactFormatOf`), else nothing (the engine's default). */
  private compactFormatOpt(): { compactFormat?: 2 | 3 | 4 } {
    const f = compactFormatOf(this.cfg);
    return f !== undefined ? { compactFormat: f } : {};
  }

  /** The boot of a shard that must not run (`readOnlyStop`): read-only from here on. */
  private refuseReadOnly(why: EmberError, create: NonNullable<EmberConfig["createEngine"]>, schemaVersion: string): void {
    const err = errInfo(why, why.code);
    // An engine is still built (no I/O): every path that runs functions checks `refused` first.
    this.engine = create({ schema: this.cfg.schema, functions: this.cfg.functions, driver: this.driver, now: () => Date.now(), random: Math.random, storage: this.storageOpts });
    this.due = this.openDue();
    this.gidx = this.openIndexSender();
    this.proj = this.openProjections();
    this.index = createMatchIndex<string>(this.cfg.schema);
    this.refused = err;
    // The choke point: from here on the driver runs single SELECTs only, so a write no check below foresaw throws this
    // error instead of reaching the tables. The non-SQL writes (alarm) are stopped in `armAlarm`/`alarm`.
    this.driver.readOnly = err;
    const known = allStoredMeta(this.ctx.storage.sql, this.driver);
    // A brand-new shard has no `_ember_rt_meta`, and nothing will create it: `getMeta` answers "none", not "no such table".
    if (known === null) this.metaCache = new Map();
    const meta = (k: string) => known?.get(k);
    const from = meta("schema_version");
    this.readOnlyStop = { at: Date.now(), fromVersion: typeof from === "string" ? from : null, toVersion: schemaVersion, code: err.code, message: err.message };
    const name = meta("shard");
    this.shardName = typeof name === "string" ? name : null;
    console.error(`ember: shard ${this.shardName ?? "?"} refused (${err.code})`, err.message);
    // Sockets still attached (hibernation) hear it the way a new socket does (`fetch`): one `err` frame. Their
    // subscriptions are not rebuilt: that reads `_ember_subs`, a table of the newer runtime.
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as Attachment | null;
        if (claimsCut(att)) this.closeSignedOut(ws, att!);
        // The mutations it held are gone, and nothing here will answer them.
        else if (att?.renew === 0) this.closeToRetry(ws, att, "ember: interrupted");
        else this.send(ws, { t: "err", code: err.code, message: err.message });
      } catch {
        // a closing socket
      }
    }
  }

  /**
   * `assertNotAhead` for the restore path: `bookmarkNow` (it would write `_ember_bookmarks`), and `restorePrepare`
   * without `discardNewer`. The same code, with a message that says what works.
   */
  private assertNotAheadForRestore(what: "bookmark" | "restore"): void {
    const a = this.readOnlyStop;
    if (a) {
      throw new EmberError(
        a.code,
        what === "bookmark"
          ? `${a.message} No bookmark is taken on a refused shard: nothing is written to it.`
          : `${a.message} Restoring it from this runtime discards everything the newer runtime wrote after the bookmark: pass ` +
              `discardNewer (ember restore --discard-newer) to accept that.`,
        (this.refused as { data?: unknown } | null)?.data,
      );
    }
  }

  /** Throws the shard's code when it only reads (`readOnlyStop`): for RPCs that must not run. */
  private assertNotAhead(): void {
    const a = this.readOnlyStop;
    if (a) throw new EmberError(a.code, a.message, (this.refused as { data?: unknown } | null)?.data);
  }

  /**
   * In-memory subscription state is lost on hibernation/eviction; rebuild it from the socket attachments (where
   * subscriptions normally live) and `_ember_subs` (the ones that did not fit). The subscriptions are registered
   * dormant, without running their queries: the boot (inside `blockConcurrencyWhile`) no longer grows with the number
   * of distinct queries. See `dormant`.
   */
  private rebuildRegistry(): void {
    const live = new Map<string, { ws: WebSocket; att: Attachment }>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.sid) continue;
      if (claimsCut(att)) this.closeSignedOut(ws, att);
      else if (att.renew === 0) this.closeToRetry(ws, att, "ember: interrupted");
      else live.set(att.sid, { ws, att });
    }
    for (const [sid, { ws, att }] of live) {
      this.sockets.set(sid, ws);
      this.attachments.set(sid, att);
      if (att.acks?.length) this.ackedSockets.add(sid);
      if (att.urls && !this.refused) this.urls.set(sid, att.urls);
      if (att.batch) this.batching.add(ws);
      if (att.zframe) this.zframes.add(ws);
      // Channel memberships (feature "ephemeral"): the rooms come back from the attachments.
      this.eph.restore(sid, att.eph);
      // Acks received before a hibernation, not yet in a ring row.
      for (const mid of att.acks ?? []) this.pendingAcks.add(outcomeKey(identityKey(att.identity), att.clientId ?? "", mid));
    }
    const restore = (s: { ws: WebSocket; att: Attachment }, qk: string, fn: string, args: string) => {
      const qid = JSON.parse(qk) as Id;
      if (this.refused) {
        this.send(s.ws, { t: "err", code: this.refused.code, message: this.refused.message, qid });
        return;
      }
      let m = this.subs.get(s.att.sid);
      if (!m) this.subs.set(s.att.sid, (m = new Map()));
      m.set(qk, { sid: s.att.sid, qid, qk, qidJson: stringify(qid), key: "" });
      this.dormant.set(`${s.att.sid}\n${qk}`, { sid: s.att.sid, qid, fn, args });
      this.stats.rebuiltSubs++;
    };
    for (const s of live.values()) for (const [qk, fn, args] of s.att.subs ?? []) restore(s, qk, fn, args);
    const rows = this.driver.exec("SELECT sock, qid, fn, args FROM _ember_subs").rows;
    const dead = new Set<string>();
    this.tableSubs.clear();
    for (const r of rows) {
      const sid = r.sock as string;
      const qk = r.qid as string;
      const s = live.get(sid);
      if (!s) {
        dead.add(sid);
        continue;
      }
      if (s.att.subs?.some((x) => x[0] === qk)) {
        // A stale duplicate (data of a runtime that kept both stores): the attachment is the current one.
        this.driver.exec("DELETE FROM _ember_subs WHERE sock = ? AND qid = ?", sid, qk);
        continue;
      }
      restore(s, qk, r.fn as string, r.args as string);
      this.tableSubsOf(sid).add(qk);
    }
    for (const sid of dead) this.driver.exec("DELETE FROM _ember_subs WHERE sock = ?", sid);
  }

  /**
   * Subscriptions restored by a wake that have not run yet (`${sid}\n${qk}` -> what to run; their `Sub.key` is "").
   * Each client holds its value as of the last commit before the hibernation, which is still the current state: nothing
   * commits while the object sleeps. They run lazily, all of them before anything can change results (a commit, a job
   * run, any `_jobs` write, a file that changes, an index becoming ready: `warmAll`), so no update is lost and the first re-run diffs from
   * the value the client holds. A socket's `sub` and an `auth` that changes its identity run its dormant ones first.
   * Nothing else runs them: a wake that only reads (`q`, HTTP query, `ack`, a close, a token renewal, an alarm turn
   * that writes nothing) leaves them dormant, and the object can hibernate again without having run them. A renewal of a
   * socket marked `tok` does run its own: one of them may hold a value of the token before.
   *
   * `told`: one that the runtime itself failed (`close`). Its client holds an error, so it gets the value once it has run. A
   * hibernation forgets it (nothing is stored for so rare a state): that client then keeps its error until a write changes
   * the result, or until it subscribes anew (another qid, another socket). A diff that comes then is from a value that it
   * does not hold: it asks for the whole one.
   *
   * `cold`: one whose run needs old rows that are not in memory (`.retain()`). A write does not wait for it, nor run it: its client gets the
   * whole value once the files are here (`warmCold`), if it is another one than it holds.
   */
  private readonly dormant = new Map<string, Dormant>();

  /**
   * Runs dormant subscriptions (at most `limit`; only `sid`'s, or those sockets', when given), each joining its entry as a new one would. `cold`: those that wait
   * for the same files, and no other; it throws `ColdMiss` when one needs more of them.
   */
  private warmDormant(limit = Infinity, sid?: string | ReadonlySet<string>, cold?: string): void {
    const due: Array<[string, Dormant]> = [];
    for (const x of this.dormant) {
      if (due.length >= limit) break;
      if (x[1].cold?.key !== cold || (sid !== undefined && (typeof sid === "string" ? x[1].sid !== sid : !sid.has(x[1].sid)))) continue;
      // It sends a value: never one that a transaction may still undo (a mutation that schedules a job warms all too).
      if (x[1].told && this.driver.depth > 0) continue;
      due.push(x);
    }
    // One run for all with the same query, arguments and identity: at each write, a fault that lasts costs one for each of
    // these, not one for each subscription.
    const failed = new Map<string, unknown>();
    let waiting = 0;
    let miss: ColdMiss | undefined;
    for (const [k, d] of due) {
      const args = parse(d.args);
      const identity = this.attachments.get(d.sid)?.identity ?? null;
      const as = () => `${this.entryBase(d.fn, args)}${tokenId(identity)}`;
      this.dormant.delete(k);
      if (d.cold) this.lagged = this.version;
      try {
        if (failed.size && failed.has(as())) throw failed.get(as());
        const { entry, gate } = this.bind(d.sid, d.qid, d.fn, args, identity);
        this.stats.warmed++;
        const news = d.told || (d.cold && (gate?.error || entry.json !== d.cold.json));
        const ws = news && !this.expiredSocket(d.sid) && this.sockets.get(d.sid);
        if (ws) this.sendSnap(ws, this.attachmentOf(ws), d.qid, entry, gate);
        else if (gate?.error || entry.error) this.untold(d.sid, d.qid);
        else if (entry.urls) this.holds(d.sid, d.qid, entry.readSet!);
      } catch (e) {
        failed.set(as(), e);
        if (e instanceof ColdMiss && cold !== undefined) {
          miss = e;
          this.dormant.set(k, d);
          continue;
        }
        if (!(e instanceof ColdMiss)) waiting++;
        this.shelve(d.sid, d.qid, d.fn, args, e, d.told);
      }
    }
    // (One line, however many there are.)
    if (waiting) console.error(`ember: ${due.length === waiting ? "" : `${waiting} of `}${due.length} subscriptions failed to run, and wait for the next write`, [...failed.values()].find((e) => !(e instanceof ColdMiss)));
    this.markTokenSids();
    if (miss) throw miss;
  }

  /** The keys (`Dormant.cold`) whose files are being fetched. `wake`: ends the pause after R2 failed. */
  private readonly warmingCold = new Map<string, { wake?: () => void }>();
  /**
   * Up to this version a client may say that it has the newest value of a query, and have an older one: while a subscription waits for old
   * rows, its client is told nothing, and takes what it has for as new as the patches that it gets. (It waited in this instance, or in one
   * before, of which nothing is known.)
   */
  private lagged = 0;
  private mayLag(version: number): boolean {
    // Any query of the shard: the run that waited may have read the archive where the one of now does not, or its check may have.
    if (!this.engine.cold.hasTables()) return false;
    return version <= this.lagged || [...this.dormant.values()].some((d) => d.cold);
  }

  /** Fetches the files that these subscriptions wait for, and runs them. While R2 fails they are told once, and it is tried again for some minutes. */
  private async warmCold(key: string, miss: ColdMiss): Promise<void> {
    const pauses = new Backoff(() => COLD_FILES.roundMs, () => 60_000);
    for (let left = COLD_FILES.rounds; ; ) {
      try {
        return await this.oldRows.read(() => {
          this.warmDormant(Infinity, undefined, key);
          // (Here, and not after an `await`: one that comes now has nobody else to wait with.)
          this.warmingCold.delete(key);
        }, miss);
      } catch (e) {
        const waiting = [...this.dormant.values()].filter((d) => d.cold?.key === key);
        left = waiting.length ? left - 1 : 0;
        for (const d of waiting) {
          const sub = d.told ? undefined : this.subs.get(d.sid)?.get(qidKey(d.qid));
          d.told = true;
          if (sub) this.deliverError(sub, errInfo(e, "Unavailable"));
          if (!left) delete d.cold;
        }
        // (Its error is told to it in the order of the patches: of what came before, it may have an older value.)
        if (waiting.length && !left) this.lagged = this.version;
        if (!left) return void this.warmingCold.delete(key);
        // Who comes during the pause was told nothing yet, and R2 may work again.
        const woken = await new Promise<boolean>((next) => {
          setTimeout(() => next(false), pauses.failed());
          this.warmingCold.set(key, { wake: () => next(true) });
        });
        this.warmingCold.set(key, {});
        if (woken) left = COLD_FILES.rounds;
      }
    }
  }

  /**
   * Before anything can change a result: every dormant subscription must hold its current value. Every write that can
   * change one calls it first: a commit, a job run and any other `_jobs` write (`ctx.scheduler.get`/`list` read them),
   * an upload that ends, a file that is deleted or collected, an index becoming ready. A no-op once nothing is dormant.
   */
  private warmAll(): void {
    if (this.dormant.size) this.warmDormant();
  }

  // ------------------------------------------------------------------ mutation dedup (generation tables)

  /** Generation tables to look up, newest first (see dedupTable). Creates generation 1 on a new shard. */
  private dedupTables: string[] = [];

  private loadDedup(): void {
    let n = Number(this.getMeta("dedup_gen") ?? "0");
    if (!n) {
      n = 1;
      this.driver.transaction(() => {
        this.driver.exec(dedupDdl(dedupTable(1)));
        this.setMeta("dedup_gen", "1");
        this.setMeta("dedup_gen_at", String(Date.now()));
      });
    }
    // From generation 2 on, `dedup_has_prev` (written by each rotation) spares a sqlite_master probe; generation 1
    // probes for the legacy `_ember_dedup` (runtime < 3), and so do shards rotated before the marker existed.
    const known = n >= 2 ? this.getMeta("dedup_has_prev") : null;
    const prev = known !== null ? known === "1" : this.driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", dedupTable(n - 1)).rows.length > 0;
    this.dedupTables = prev ? [dedupTable(n), dedupTable(n - 1)] : [dedupTable(n)];
  }

  /** Starts a new generation once the newest is DEDUP_RETENTION_MS old, dropping the previous one (free). */
  private rotateDedup(now: number): boolean {
    const n = Number(this.getMeta("dedup_gen") ?? "0");
    const at = Number(this.getMeta("dedup_gen_at") ?? "0");
    if (!n || now - at < DEDUP_RETENTION_MS) return false;
    this.driver.transaction(() => {
      for (const t of this.dedupTables.slice(1)) this.driver.exec(`DROP TABLE IF EXISTS ${t}`);
      this.driver.exec(dedupDdl(dedupTable(n + 1)));
      this.setMeta("dedup_gen", String(n + 1));
      this.setMeta("dedup_gen_at", String(now));
      this.setMeta("dedup_has_prev", "1");
    });
    this.dedupTables = [dedupTable(n + 1), dedupTable(n)];
    return true;
  }

  /**
   * Whether a client (identity + clientId) may have outcomes in the generation tables: probed once per client and
   * object lifetime, set by every spill. A client that acknowledges its outcomes (feature "ack") never has any, so its
   * mutations skip the per-mid lookups. `true` is always safe (it only means "look").
   */
  private readonly spilledClients = new Map<string, boolean>();

  private mayHaveSpilled(identity: string, clientId: string): boolean {
    const k = `${identity}\n${clientId}`;
    let known = this.spilledClients.get(k);
    if (known === undefined) {
      known = this.dedupTables.some((t) => this.driver.exec(`SELECT 1 AS x FROM ${t} WHERE identity = ? AND client_id = ? LIMIT 1`, identity, clientId).rows.length > 0);
      if (this.spilledClients.size >= 10_000) this.spilledClients.clear();
      this.spilledClients.set(k, known);
    }
    return known;
  }

  private dedupLookup(identity: string, clientId: string, mid: string): string | null {
    const k = outcomeKey(identity, clientId, mid);
    const inRing = this.ensureRing().results.get(k) ?? this.volatile.get(k);
    if (inRing !== undefined) return inRing[3];
    if (!this.mayHaveSpilled(identity, clientId)) return null;
    for (const t of this.dedupTables) {
      const row = this.driver.exec(`SELECT result FROM ${t} WHERE identity = ? AND client_id = ? AND mid = ?`, identity, clientId, mid).rows[0];
      if (row) return row.result as string;
    }
    return null;
  }

  // ------------------------------------------------------------------ outcomes in the change-log ring (feature "ack")
  //
  // A socket mutation's outcome is written into the change-log row of its commit (`_ember_changes.dedup`), a row the
  // commit writes anyway: no dedup row. The client acknowledges outcomes it has settled (`{t:"ack"}`); the acks ride
  // in a later ring row (`acks`) and, until then, in memory and the socket's attachment. When a slot is reused, the
  // outcomes of the version it held that were never acknowledged move to the dedup generation tables ("spill"): an
  // outcome is always findable (ring, then generations) until it is acknowledged, and costs a row only if it is not.

  /** Outcomes and acks of the ring rows, loaded on the first commit or lookup after a wake. */
  private ring: { bySlot: Map<number, { keys: string[]; acks: string[] }>; results: Map<string, OutcomeEntry>; acked: Set<string> } | null = null;
  /** Acks received since the last ring row: written into the next one. */
  private readonly pendingAcks = new Set<string>();
  /**
   * Outcomes of socket mutations with no effect (an error, or nothing written) from commits without a ring row: kept
   * here (no dedup row, `spilledClients` untouched) until the client acknowledges them or the next ring row carries
   * them (flagged, never spilled). Only for clients with feature "ack" (`Pending.acks`). Losing one (eviction before a
   * ring row, overflow) is safe: a retry runs again and, as the first run changed nothing, still has its effects at
   * most once. Bounded by count (MAX_VOLATILE) and size (MAX_VOLATILE_UNITS, `volatileUnits`): the oldest go first,
   * so the ring row that carries them all always fits.
   */
  private readonly volatile = new Map<string, OutcomeEntry>();
  /** Each one's `entryUnits` (computed once), and their sum. */
  private readonly volatileSizes = new Map<string, number>();
  private volatileUnits = 0;
  /** The ring update of the commit in progress, applied to `ring` once its transaction commits. */
  private ringPending: { slot: number; keys: string[]; entries: OutcomeEntry[]; acks: string[]; maint?: true; oversized?: number } | null = null;
  /** `next_maint` is known to be set (null: not known). Set once a commit that wrote or saw it is durable in memory. */
  private maintArmed: boolean | null = null;
  /** This commit set `next_maint` (the alarm must pick it up). */
  private maintNew = false;

  private ensureRing(): NonNullable<Shard["ring"]> {
    if (this.ring) return this.ring;
    const ring: NonNullable<Shard["ring"]> = { bySlot: new Map(), results: new Map(), acked: new Set() };
    for (const r of this.driver.exec("SELECT slot, dedup, acks FROM _ember_changes WHERE dedup IS NOT NULL OR acks IS NOT NULL").rows) {
      const entries = r.dedup ? (parse(r.dedup as string) as OutcomeEntry[]) : [];
      const acks = r.acks ? (parse(r.acks as string) as string[]) : [];
      const keys = entries.map((e) => outcomeKey(e[0], e[1], e[2]));
      ring.bySlot.set(Number(r.slot), { keys, acks });
      entries.forEach((e, i) => ring.results.set(keys[i]!, e));
      for (const k of acks) ring.acked.add(k);
    }
    return (this.ring = ring);
  }

  private keepVolatile(e: OutcomeEntry, units = entryUnits(e)): void {
    const k = outcomeKey(e[0], e[1], e[2]);
    this.dropVolatile(k);
    while (this.volatile.size && (this.volatile.size >= MAX_VOLATILE || this.volatileUnits + units > MAX_VOLATILE_UNITS)) this.dropVolatile(this.volatile.keys().next().value!);
    this.volatile.set(k, e);
    this.volatileSizes.set(k, units);
    this.volatileUnits += units;
    this.stats.volatileOutcomes++;
  }

  private dropVolatile(k: string): boolean {
    const e = this.volatile.get(k);
    if (!e) return false;
    this.volatile.delete(k);
    this.volatileUnits -= this.volatileSizes.get(k) ?? entryUnits(e);
    this.volatileSizes.delete(k);
    return true;
  }

  /** An outcome into the newest dedup generation (an unacknowledged one leaving the ring, or one with no ring row). */
  private spill(e: OutcomeEntry, at: number): void {
    this.spilledClients.set(`${e[0]}\n${e[1]}`, true);
    this.driver.exec(`INSERT OR IGNORE INTO ${this.dedupTables[0]}(identity, client_id, mid, at, result) VALUES (?, ?, ?, ?, ?)`, e[0], e[1], e[2], at, e[3]);
  }

  /**
   * The ring columns of version `v`'s row (inside the commit's transaction): its outcomes, the pending acks, and the
   * spill of the unacknowledged outcomes of the version the slot held.
   */
  private ringColumns(v: number, entries: OutcomeEntry[], now: number): { dedup: string | null; acks: string | null } {
    const ring = this.ensureRing();
    const slot = v % ringSize(this.cfg);
    const old = ring.bySlot.get(slot);
    if (old) {
      for (const k of old.keys) {
        if (ring.acked.has(k) || this.pendingAcks.has(k)) continue;
        const e = ring.results.get(k);
        if (e && e[4] !== 1) this.spill(e, now);
      }
    }
    // Effect-free outcomes waiting in memory ride in this row (written anyway): they survive an eviction for free.
    let dedup = entries.length ? stringify(entries) : null;
    if (this.volatile.size && (dedup?.length ?? 2) + this.volatileUnits <= MAX_RING_ROW_UNITS) {
      entries = [...entries, ...[...this.volatile.values()].map((e): OutcomeEntry => [e[0], e[1], e[2], e[3], 1])];
      dedup = stringify(entries);
    }
    const acks = [...this.pendingAcks];
    this.ringPending = { slot, keys: entries.map((e) => outcomeKey(e[0], e[1], e[2])), entries, acks };
    return { dedup, acks: acks.length ? stringify(acks) : null };
  }

  /** After the commit: the in-memory ring follows the row just written. */
  private applyRing(): void {
    const p = this.ringPending;
    this.ringPending = null;
    if (p?.maint) this.maintArmed = true;
    // The commit's changes are not in its row: no resume is answered from memory for that version either.
    if (p?.oversized !== undefined) this.parsedChanges.set(p.oversized, null);
    if (!p || !this.ring) return;
    const ring = this.ring;
    const old = ring.bySlot.get(p.slot);
    if (old) {
      for (const k of old.keys) ring.results.delete(k);
      // Acks in the old row were for older versions, whose slots were reused before this one.
      for (const k of old.acks) ring.acked.delete(k);
    }
    if (p.keys.length || p.acks.length) ring.bySlot.set(p.slot, { keys: p.keys, acks: p.acks });
    else ring.bySlot.delete(p.slot);
    p.entries.forEach((e, i) => ring.results.set(p.keys[i]!, e));
    for (const k of p.keys) this.dropVolatile(k);
    for (const k of p.acks) {
      ring.acked.add(k);
      this.pendingAcks.delete(k);
    }
    if (this.ackedSockets.size) {
      // A sid leaves the set only once its attachment no longer carries landed acks: one with no socket, or whose
      // write throws, is retried on the next ring row, with or without acks of its own (the commit already landed:
      // nothing here may fail it). Every attached ack is in `pendingAcks` until a ring row lands it (`acknowledge`,
      // `rebuildRegistry`), so "not pending" means landed, even once that row's slot was reused. Acks sent after this
      // commit are still pending and stay attached.
      for (const sid of [...this.ackedSockets]) {
        const att = this.attachments.get(sid);
        if (!att?.acks?.length) {
          this.ackedSockets.delete(sid);
          continue;
        }
        const ws = this.sockets.get(sid);
        if (!ws) continue;
        const identity = identityKey(att.identity);
        const left = att.acks.filter((mid) => this.pendingAcks.has(outcomeKey(identity, att.clientId ?? "", mid)));
        if (left.length === att.acks.length) continue;
        const { acks: _done, ...rest } = att;
        // One that could not be written stays in the set: retried on the next ring row.
        if (this.saveAttachment(ws, left.length ? { ...rest, acks: left } : rest) && !left.length) this.ackedSockets.delete(sid);
      }
    }
  }

  /** `{t:"ack"}`: outcomes the client settled; ignored for outcomes that are not (or no longer) in the ring. */
  private acknowledge(ws: WebSocket, att: Attachment, mids: Id[]): void {
    const ring = this.ensureRing();
    const identity = identityKey(att.identity);
    const clientId = att.clientId ?? "";
    const fresh: string[] = [];
    for (const mid of mids) {
      const k = outcomeKey(identity, clientId, qidKey(mid));
      // Effect-free: nothing to remember (a lost ack only costs a re-run that changes nothing).
      if (this.dropVolatile(k)) continue;
      const e = ring.results.get(k);
      if (e?.[4] === 1) {
        ring.results.delete(k);
        continue;
      }
      if (!e || ring.acked.has(k) || this.pendingAcks.has(k)) continue;
      this.pendingAcks.add(k);
      fresh.push(qidKey(mid));
    }
    if (fresh.length) this.saveAttachment(ws, { ...att, acks: [...(att.acks ?? []), ...fresh].slice(-MAX_ATTACHED_ACKS) });
  }

  /**
   * `changeLogVersions` shrank since the ring was written: slots past the end would never be reused, and the remaining
   * rows no longer sit where the new size reuses them in version order. So the ring gives up its outcomes once: every
   * unacknowledged one spills to the dedup generations, then the trimmed rows go and the others lose `dedup`/`acks`.
   * The newest row carries the shard's version, so it is never dropped: it moves to the slot the new size gives it (#512).
   * A row of version 0 only held a guard's mark (turn-guard.ts), which inserts it again when it needs one.
   */
  private trimRing(): void {
    const size = ringSize(this.cfg);
    if (!this.driver.exec("SELECT 1 AS x FROM _ember_changes WHERE slot >= ? LIMIT 1", size).rows.length) return;
    const rows = this.driver.exec("SELECT dedup, acks FROM _ember_changes WHERE dedup IS NOT NULL OR acks IS NOT NULL").rows;
    const acked = new Set<string>();
    for (const r of rows) for (const k of r.acks ? (parse(r.acks as string) as string[]) : []) acked.add(k);
    this.driver.transaction(() => {
      const now = Date.now();
      for (const r of rows) {
        for (const e of r.dedup ? (parse(r.dedup as string) as OutcomeEntry[]) : []) if (e[4] !== 1 && !acked.has(outcomeKey(e[0], e[1], e[2]))) this.spill(e, now);
      }
      const slot = this.version % size;
      this.driver.exec("DELETE FROM _ember_changes WHERE version = 0 OR (version < ? AND (slot >= ? OR slot = ?))", this.version, size, slot);
      this.driver.exec("UPDATE _ember_changes SET slot = ? WHERE version = ? AND slot >= 0", slot, this.version);
      this.driver.exec("UPDATE _ember_changes SET dedup = NULL, acks = NULL WHERE dedup IS NOT NULL OR acks IS NOT NULL");
    });
  }

  /**
   * Versions with an out-of-ring row (`OVERSIZED_CHANGES`), oldest first. Read once per load; one whose ring slot no
   * longer holds it (a ring that grew or shrank since) goes then.
   */
  private oversizedRows: number[] = [];

  private loadOversized(): void {
    const read = () => this.driver.exec("SELECT version FROM _ember_changes WHERE slot < 0 ORDER BY version").rows.map((r) => Number(r.version));
    this.oversizedRows = read();
    if (!this.oversizedRows.length) return;
    this.driver.exec("DELETE FROM _ember_changes WHERE slot < 0 AND version NOT IN (SELECT version FROM _ember_changes WHERE slot >= 0)");
    this.oversizedRows = read();
  }

  /** At the commit of version `v` (in its transaction): out-of-ring rows of versions the ring no longer holds go. */
  private dropOversized(v: number): void {
    const gone = v - ringSize(this.cfg);
    while (this.oversizedRows.length && this.oversizedRows[0]! <= gone) {
      this.driver.exec("DELETE FROM _ember_changes WHERE slot = ?", oversizedSlot(this.oversizedRows.shift()!));
    }
  }

  // ------------------------------------------------------------------ meta

  /** During `boot` only: `_ember_rt_meta` as read at its start, kept in step by `setMeta`/`deleteMeta`. */
  private metaCache: Map<string, string> | null = null;

  private getMeta(k: string): string | null {
    if (this.metaCache) return this.metaCache.get(k) ?? null;
    const r = this.driver.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", k).rows[0];
    return r ? (r.v as string) : null;
  }

  private setMeta(k: string, v: string): void {
    this.metaChanged(k);
    this.driver.exec("INSERT INTO _ember_rt_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
    this.metaCache?.set(k, v);
  }

  private deleteMeta(k: string): void {
    this.metaChanged(k);
    this.driver.exec("DELETE FROM _ember_rt_meta WHERE k = ?", k);
    this.metaCache?.delete(k);
  }

  /** A meta key `armAlarm` caches is written: the next arm reads it again. */
  private metaChanged(k: string): void {
    if (k === "next_maint") this.nextMaintAt = undefined;
    else if (k === "backfill" || k === UPGRADE) this.backfillDue = undefined;
    else if (k.startsWith("dir_re")) this.reportTimes = undefined;
  }

  private setShardName(name: string | null | undefined): void {
    if (this.unarmed) this.armUnarmed();
    if (!name || this.shardName === name) return;
    this.shardName = name;
    // A shard that only reads (`readOnlyStop`): not even the name is written.
    if (this.readOnlyStop) return;
    this.setMeta("shard", name);
    if (this.getMeta("catalog_due") !== null) this.ctx.waitUntil(this.reportCatalog(true));
    this.catalogBoot();
    if (!this.refused) {
      this.proj = this.openProjections();
      this.proj.boot();
    }
    this.indexesBoot();
  }

  // ------------------------------------------------------------------ shard catalog and `.replicated()` (replicated.ts)

  private get isReplicatedSource(): boolean {
    return this.shardName === REPLICATED_SOURCE;
  }

  /**
   * The pull layout's publisher (#220 slices 1 and 3, D-73): only in `global:main`, with `.replicated()` tables, the
   * `EMBER_REPLICAS` binding and `EMBER_REPLICAS_LAYOUT` (or the layout already committed). Null otherwise: today's push.
   * Before the layout is committed (`ember replicas migrate`'s steps 4–5) it runs beside push; once committed, push is off.
   */
  private get publisher(): Publisher | null {
    if (this.publisherMemo !== undefined) return this.publisherMemo;
    if (!this.shardName || !this.replicated.size || !this.isReplicatedSource) return null;
    const bucket = (this.env as EmberEnv).EMBER_REPLICAS;
    const t = REPLICAS_TEST_FLAG ? replicasTest : {};
    this.publisherMemo =
      bucket && (this.replicasLayout !== null || layoutCommitted(this.driver))
        ? new Publisher({ bucket, db: this.driver, manifest: () => this.cfg.schema.manifest, hourly: () => sweepFailed(bucket, Date.now()), graceMs: t.graceMs, debounceMs: t.debounceMs, maxRows: t.maxRows, beforeHeadPut: t.beforeHeadPut ? async () => t.beforeHeadPut?.() : undefined, pushRowsLeft: () => (this.pushRowsLeft ??= this.driver.exec("SELECT 1 FROM _ember_bcast_targets LIMIT 1").rows.length > 0) })
        : null;
    // The floor broken (§11.2): a committed layout deployed without the bucket publishes nothing, and push's targets are
    // gone. `ember deploy` refuses this; a Worker uploaded by other means says so on every boot of global:main.
    if (!bucket && layoutCommitted(this.driver)) console.error("ember: replicated tables: global:main committed the pull layout, but this Worker has no EMBER_REPLICAS binding: replicated writes reach no shard; deploy with `ember deploy` (the layout floor, docs/design/replicated-snapshots.md §11.2)");
    return this.publisherMemo;
  }

  private get replicasLayout(): "pull" | "migrating" | null {
    return layoutOf(this.env);
  }

  /**
   * A target that needs nothing from push (D-73): deployed with the layout (`pull`), or holding a pull copy (only a marked
   * head, hence a committed layout, gives one). Mid-migration (`migrating`) without a copy, push still delivers to it.
   */
  private get targetPullsOnly(): boolean {
    const p = this.puller;
    return p !== null && (this.replicasLayout === "pull" || p.held() !== null);
  }

  /** `global:main` in the committed pull layout (D-73): push is off, registrations create no target. */
  private get pullLayout(): boolean {
    return this.publisher?.committed ?? false;
  }

  /**
   * A target's puller (#220 slices 2 and 3): only in a shard whose kind receives a `.replicated()` table (never
   * `global:main`), with the `EMBER_REPLICAS` binding and `EMBER_REPLICAS_LAYOUT`. It acts only on marked heads (D-73).
   */
  private get puller(): Puller | null {
    if (this.pullerMemo !== undefined) return this.pullerMemo;
    if (!this.shardName || !this.replicated.size || this.isReplicatedSource) return null;
    const bucket = (this.env as EmberEnv).EMBER_REPLICAS;
    const group = this.pullGroup;
    const t = REPLICAS_TEST_FLAG ? replicasTest : {};
    const failures = (this.pullFailures = bucket
      ? new PullFailures({
          shard: this.shardName,
          code: `${codeVersionOf(this.env) ?? ""}:${this.cfg.schema.manifest.version}`,
          bucket: t.pullBucket ? t.pullBucket(bucket) : bucket,
          read: () => this.getMeta(PULL_FAIL_META),
          write: (v) => (v === null ? this.deleteMeta(PULL_FAIL_META) : this.setMeta(PULL_FAIL_META, v)),
          sync: () => this.ctx.storage.sync(),
        })
      : null);
    this.pullerMemo =
      bucket && group
        ? new Puller({
            heads: () => headSourceFor(bucket, t.pullBucket, () => this.replicasCache()),
            db: this.driver,
            group,
            apply: (pull) => new Promise((resolve) => this.enqueue({ fn: REPLICA_APPLY_FN, args: { source: REPLICATED_SOURCE, pull }, ctx: callerCtx(null, false), resolve, at: Date.now(), quiet: true })),
            keepAlive: (p) => this.ctx.waitUntil(p),
            settled: () => this.armAlarm(),
            report: (e, applier) => {
              console.error("ember: replicated tables: a pull failed (keeping the copy, retrying with backoff)", e);
              if (applier) this.reportError("mutation", REPLICA_APPLY_FN, { code: "PullFailed", message: e instanceof Error ? e.message : String(e) }, e);
            },
            // (One that refuses its schema applies nothing: that has its own report, and its own end.)
            failures: () => (this.refused ? null : failures),
            now: t.pullNow, // (the test clock of when it was made: its alarms still run after a test took the clock away)
            staleness: t.staleness,
            headTtl: t.headTtl,
            waitMs: t.waitMs,
            beforeApply: t.beforePullApply ? () => t.beforePullApply!(this.shardName ?? "") : undefined,
          })
        : null;
    return this.pullerMemo;
  }

  /** The group of `.replicated()` tables this shard pulls (null: it has no puller). */
  private get pullGroup(): ReturnType<typeof replicatedGroupOf> {
    if (!this.shardName || !this.replicated.size || this.isReplicatedSource || !(this.env as EmberEnv).EMBER_REPLICAS || this.replicasLayout === null) return null;
    return replicatedGroupOf(this.cfg.schema.manifest, shardKindOf(this.shardName));
  }

  /**
   * A live subscription needs the pull's alarm (D-55) and this instance cannot say when: no request made its puller yet
   * (`enter`), or the puller's check still runs (its end arms, `settled`). Every other time `armAlarm` takes comes from the
   * tables, `global:main`'s publisher included: naming the object schedules its boot turn for now (`catalogBoot`).
   */
  private pullUnknown(): boolean {
    const pl = this.pullerMemo;
    if (pl === null || (pl && !pl.checking)) return false;
    const group = this.pullGroup;
    return group !== null && this.pullLive(group);
  }

  /** D-r8's per-colo layer over `caches.default` (null where the runtime has none); tests may wrap or drop it. */
  private replicasCache(): HeadCacheLayer | null {
    const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    const layer = edge ? cacheApiLayer(edge, replicasCacheScope(this.env as EmberEnv)) : null;
    return REPLICAS_TEST_FLAG && replicasTest.pullCache ? replicasTest.pullCache(layer) : layer;
  }

  /** A request's entry (§6.1): what it waits for before it runs (a pull check, up to `waitMs`), or null. */
  private pullGate(): Promise<void> | null {
    return this.puller?.enter() ?? null;
  }

  /**
   * D-55: a live subscription reads a `.replicated()` table this shard receives. Exact for the subscriptions that ran
   * (their read sets); a dormant one (restored by a wake, not run yet) counts when its function ever ran such a read here.
   */
  private pullLive({ tables }: { tables: readonly string[] }): boolean {
    // Every live function is recorded (not only the first): after a hibernation each one's dormant subscriptions count.
    let live = false;
    for (const e of this.queries.values()) {
      if (!e.subs.size || !e.readSet?.some((r) => tables.includes(r.table))) continue;
      const fns = this.pullFns();
      if (!fns.has(e.fn)) {
        fns.add(e.fn);
        this.setMeta("pull_fns", JSON.stringify([...fns]));
      }
      live = true;
    }
    if (live) return true;
    if (this.dormant.size) {
      const fns = this.pullFns();
      if (fns.size) for (const d of this.dormant.values()) if (fns.has(d.fn)) return true;
    }
    return false;
  }

  private pullFns(): Set<string> {
    if (!this.pullFnsMemo) {
      const v = this.getMeta("pull_fns");
      this.pullFnsMemo = new Set(v === null ? [] : (JSON.parse(v) as string[]));
    }
    return this.pullFnsMemo;
  }

  /**
   * Once the name is known: `global:main` checks its replication targets against the deployed schema; any other
   * shard registers in the catalog (once; the hourly maintenance retries a failed attempt).
   */
  private catalogBoot(): void {
    if (!this.shardName || this.refused) return;
    if (this.isReplicatedSource) {
      if (!this.replicated.size) {
        // Turned off (or never on): forget the last version, so turning it on again resyncs every target.
        try {
          syncBroadcastTargets(this.driver, this.cfg.schema.manifest);
        } catch (e) {
          console.error("ember: replicated tables: target check failed", e);
        }
        return;
      }
      const pub = this.publisher;
      if (pub) {
        // The pull layout (§8.1): no target row to resync; the boot check and a publish run in the alarm at once. A new
        // environment's deploy says `pull`: committed here (D-73). Before a commit, push keeps its own boot work.
        pub.ensureTables();
        if (this.replicasLayout === "pull" && !pub.committed) pub.commitLayout();
        pub.schedule(Date.now());
        this.armAlarm();
        if (pub.committed) return;
      }
      try {
        if (syncBroadcastTargets(this.driver, this.cfg.schema.manifest) > 0 || nextBroadcastAt(this.driver) !== null) {
          this.bcastNew = true;
          this.nextBcastAt = undefined;
          this.armAlarm();
        }
      } catch (e) {
        console.error("ember: replicated tables: target check failed", e);
      }
      return;
    }
    if (this.registrationDue()) this.ctx.waitUntil(this.registerInCatalog(false).catch((e: unknown) => console.error(`ember: shard catalog: ${this.shardName} boot registration failed`, e)));
    else if (this.getMeta(BCAST_PENDING) !== null) this.ctx.waitUntil(this.announcePending(this.shardName));
    if (this.getMeta(COPIES_OWED) !== null) this.ctx.waitUntil(this.askForCopies(this.shardName));
    this.kickDirReports();
  }

  /**
   * Layout `global`: never registered, or not in the last day: registering again is how the catalog heals after a
   * restore of global:main (shards registered after its bookmark come back, and get their copy, within a day of
   * activity). Layout `buckets` (catalog §4.3, §9.3, slice 6a′): no 24 h path; an unregistered shard registers (the
   * gate), a registered one only at its persisted `dir_rereg_at` (`reregDue`).
   */
  private registrationDue(): boolean {
    if (this.bucketLayout()) return this.gatedOnCatalog() || this.reregDue();
    const at = Number(this.getMeta("catalog_registered") ?? -Infinity);
    return !Number.isFinite(at) || Date.now() - at > CATALOG_REREGISTER_MS;
  }

  /**
   * A registered shard's re-registration in the `buckets` layout (catalog §4.3, §9.3): due at `dir_rereg_at`. With
   * none set, it sets one (absolute, persisted, armed on the alarm) when the bucket's `need(b)` from `EMBER_DIR_GEN` is
   * above the generation it recorded (`dir_gen`: a lower one, a rollback's, is ignored), at `now + hash(name) mod W`;
   * or, for a legacy shard (`catalog_registered` and no `dir_registered`), once at `now + hash(name) mod 24 h` (the
   * fixed spread, D-53). A bump that comes while that spread still waits for longer than the bump's window sets the time
   * anew, within the window (F10, #368); the wait after a failure stays as it is (m10). The successful re-registration
   * deletes it in the same meta write (`persistDirAck`).
   */
  private reregDue(): boolean {
    const rec = this.bucketLayout();
    const name = this.shardName;
    if (!rec || !name) return false;
    const now = dirNow();
    const at = this.getMeta("dir_rereg_at");
    if (at !== null && now >= Number(at)) return true;
    const b = bucketOf(name, rec.n);
    const gen = dirGenOf(this.env);
    const window = dirNeed(gen, b) > Number(this.getMeta("dir_gen") ?? "0") ? dirWindowS(gen, b) * 1000 : null;
    if (at !== null && (window === null || Number(at) <= now + window || this.getMeta("dir_rereg_fail") !== null)) return false;
    const spread = window ?? (this.getMeta("dir_registered") === null && this.getMeta("catalog_registered") !== null ? LEGACY_SPREAD_MS : null);
    if (spread === null) return false;
    const due = now + (stableHash(`ember-rereg:${name}`) % spread);
    this.setMeta("dir_rereg_at", String(due));
    this.armAlarm();
    return now >= due;
  }

  /** `dir_rereg_at` when it is set (`armAlarm`'s candidate and the alarm's trigger, catalog §4.3). */
  private reregAt(): number | null {
    if (!this.bucketLayout() || this.gatedOnCatalog()) return null;
    const at = this.getMeta("dir_rereg_at");
    return at === null ? null : Number(at);
  }

  /** Whether the deployed schema has a `.e2ee()` table (the catalog gate applies). */
  private get hasE2eeTables(): boolean {
    return (this.hasE2eeTablesMemo ??= Object.values(this.cfg.schema.manifest.tables).some((t) => (t as { e2ee?: unknown }).e2ee !== undefined));
  }

  /**
   * Mutations wait for the catalog (#203; catalog §5's table). Layout `global`: a named shard (not `global:main`) of a
   * `.e2ee()` schema that never registered (`catalog_registered`). Layout `buckets`: every named shard
   * but `global:main`, until `dir_registered` or `catalog_registered` (a shard registered in the legacy table before
   * the migration, whose row the migration copied). Once registered, never again: the re-registration stays in the
   * background.
   */
  private gatedOnCatalog(): boolean {
    if (this.catalogKnown || !this.shardName || this.isReplicatedSource || this.refused || this.readOnlyStop) return false;
    if (this.bucketLayout()) {
      if (this.getMeta("dir_registered") === null && this.getMeta("catalog_registered") === null) return true;
      this.catalogKnown = true;
      return false;
    }
    if (!this.hasE2eeTables) return false;
    if (this.getMeta("catalog_registered") !== null) {
      this.catalogKnown = true;
      return false;
    }
    return true;
  }

  /**
   * Registers now (once at a time) and then commits what waited. Layout `global`: a registration that fails refuses
   * the mutations that waited (`Unavailable`, nothing written: fail closed), and the next mutation tries again. Layout
   * `buckets`: the gate (`gateSettled`) commits, holds or closes; it never answers a socket mutation (W1).
   */
  private openCatalogGate(): void {
    if (this.bucketLayout()) {
      if (!this.regGate.inFlight) this.ctx.waitUntil(this.regGate.run().catch((e: unknown) => console.error(`ember: shard catalog gate of ${this.shardName}`, e)));
      return;
    }
    if (this.catalogGate) return;
    const gate = (async () => {
      let ok = true;
      try {
        await this.registerInCatalog(false);
      } catch (e) {
        ok = false;
        console.error(`ember: shard catalog gate of ${this.shardName}`, e);
      } finally {
        // Cleared before anything below can throw: a gate is never left wedged (the next mutation opens a new one).
        this.catalogGate = null;
      }
      if (ok && !this.gatedOnCatalog()) {
        this.due.clearGate();
        this.drain();
        if (this.due.needsArm) this.armAlarm();
        return;
      }
      const waiting = this.pending.splice(0, this.pending.length);
      const error = { code: "Unavailable", message: `ember: ${this.shardName} is not in ${REPLICATED_SOURCE}'s shard catalog yet (its registration failed); nothing was written, retry` };
      for (const p of waiting) p.resolve({ ok: false, error });
    })().catch((e: unknown) => console.error(`ember: shard catalog gate of ${this.shardName}`, e));
    this.catalogGate = gate;
    this.ctx.waitUntil(gate);
  }

  /**
   * Whether scheduled mutations may commit (#207): not gated, or the registration this awaits (the one in flight, or
   * a new attempt) put the shard in the catalog. In the `buckets` layout the attempt obeys the gate's failure state.
   */
  private async catalogReadyForJobs(): Promise<boolean> {
    if (!this.gatedOnCatalog()) return true;
    try {
      // Registered is what counts, not the run's own outcome: a run that failed after a late ack registered.
      if (this.bucketLayout()) {
        await this.regGate.run();
        return !this.gatedOnCatalog();
      }
      await this.registerInCatalog(false);
    } catch (e) {
      console.error(`ember: shard catalog gate of ${this.shardName}`, e);
      return false;
    }
    return !this.gatedOnCatalog();
  }

  /** Every due pending mutation job waits `CATALOG_JOB_RETRY_MS` (the catalog registration failed; nothing ran). */
  private deferMutationJobs(now: number): void {
    const at = now + CATALOG_JOB_RETRY_MS;
    for (const r of this.driver.exec("UPDATE _jobs SET run_at = ?, updated_at = ? WHERE state = 'pending' AND kind != 'action' AND run_at <= ? RETURNING job_id", at, now, now).rows) {
      this.jobChanged(r.job_id as string | null);
    }
  }

  /**
   * Registers this shard (`resync`: and asks `global:main` for a full copy of the replicated tables). Layout `global`:
   * today's call to `global:main`. Layout `buckets` (catalog §4.2, §5): an unregistered shard through the gate (its
   * failure state applies to every trigger, BB2), a registered one's daily re-registration through its bucket; then
   * the re-announce of a restored replica target, still through `global:main` until slice 5b's `announceTarget`.
   */
  private registerInCatalog(resync: boolean): Promise<void> {
    const name = this.shardName;
    if (!name || name === REPLICATED_SOURCE) return Promise.resolve();
    if (this.bucketLayout()) return this.registerInBuckets(name, resync);
    if (this.registering && !resync) return this.registering;
    const run = (async () => {
      try {
        const stub = singletonStub(this.env, "global", this.cfg.schema.manifest) as unknown as Shard;
        const owed = this.getMeta(BCAST_PENDING) === "resync";
        const ack = await stub.registerShard(name, resync || owed ? { resync: true } : {});
        if (owed) this.deleteMeta(BCAST_PENDING);
        if (ack.dir) this.persistDirAck(ack.dir);
        else this.setMeta("catalog_registered", String(Date.now()));
      } catch (e) {
        console.error(`ember: shard catalog: ${name} could not register with ${REPLICATED_SOURCE} (retried hourly)`, e);
      } finally {
        this.registering = null;
      }
    })();
    this.registering = run;
    return run;
  }

  private async registerInBuckets(name: string, resync: boolean): Promise<void> {
    // A restored replica target's fresh copy is owed until `global:main` accepted the request (persisted before any
    // await: a registration that fails, or an eviction, keeps it for the next registration or boot).
    if (resync) this.setMeta(BCAST_PENDING, "resync");
    if (this.gatedOnCatalog()) {
      if (!(await this.regGate.run().catch(() => ({ ok: false }))).ok) return;
    } else if (!resync || this.registrationDue()) {
      this.registering ??= this.registerOnce(name)
        .catch((e: unknown) => this.reregFailed(name, e))
        .finally(() => (this.registering = null));
      await this.registering;
    }
    if (!this.gatedOnCatalog()) await this.announcePending(name);
  }

  /**
   * The replica target's announcement owed to `global:main` (catalog §8; `global:main.registerShard`, which creates
   * the target, until slice 5b's `announceTarget`), in the `buckets` layout: `"announce"` after a direct bucket ack of
   * a receiving kind (a forward through `global:main` creates the target itself), `"resync"`
   * after the shard's own restore. Cleared only once `global:main` accepted it; boot and the maintenance tick retry
   * it, and a failure arms that tick when nothing else did (an idle shard). Never awaited by a gated write.
   */
  private announcePending(name: string): Promise<void> {
    const pending = this.getMeta(BCAST_PENDING);
    // The pull layout (D-73): a target that pulls announces nothing; the owed request stays, sent if push comes back
    // (an aborted `ember replicas migrate` removes the layout).
    if (pending === null || this.gatedOnCatalog() || this.targetPullsOnly) return Promise.resolve();
    return (this.announcing ??= (async () => {
      try {
        const registeredAt = Number(this.getMeta("dir_registered"));
        const gm = singletonStub(this.env, "global", this.cfg.schema.manifest) as unknown as Shard;
        await gm.registerShard(name, pending === "resync" ? { resync: true } : { dir: { registeredAt } });
        // A restore that asked for a fresh copy meanwhile keeps its request.
        if (this.getMeta(BCAST_PENDING) === pending) this.deleteMeta(BCAST_PENDING);
        this.setMeta("bcast_announced", "1");
      } catch (e) {
        console.error(`ember: shard catalog: ${name} could not ${pending === "resync" ? "ask" : "announce itself to"} ${REPLICATED_SOURCE}${pending === "resync" ? " for a fresh copy" : ""} (retried at boot and hourly)`, e);
        this.armTick();
      } finally {
        this.announcing = null;
      }
    })());
  }

  /**
   * An idle shard's hourly tick stands down (no `next_maint`), and an idle shard may not boot again: a failure the tick
   * retries arms it itself, as a failed catalog report does, so the retry never waits on a write or a restart.
   */
  private armTick(): void {
    if (this.getMeta("next_maint") !== null) return;
    this.setMeta("next_maint", String(Date.now() + HOUR));
    this.maintArmed = true;
    this.armAlarm();
  }

  /** The sources of this shard's copies, but `global:main`, which `BCAST_PENDING` asks: only that knows the catalog's layouts. */
  private otherSources(): Array<[string, (env: EmberEnv) => ReplicationSourceRpc]> {
    return Object.entries(this.cfg.replicas?.sources ?? {}).filter(([source]) => source !== REPLICATED_SOURCE);
  }

  /** Those of them that copy rows into a shard of this kind (Better Auth's organizations: into an organization's shard). */
  private sourcesFor(name: string): string[] {
    const { manifest, replicaKinds } = this.cfg.schema;
    return this.otherSources()
      .map(([source]) => source)
      .filter((source) => replicaTablesOf(manifest, source).some((t) => (replicaKinds?.[t] ?? shardKindOf(name)) === shardKindOf(name)));
  }

  /** `COPIES_OWED`: each source sends its rows for this shard again, also one that had given up on it. Retried like `announcePending`. */
  private askForCopies(name: string): Promise<void> {
    return (this.askingCopies ??= (async () => {
      try {
        // Owed again while the sources were asked (a restore finished meanwhile): what they sent may be from before it.
        for (let owed = this.getMeta(COPIES_OWED); owed !== null; owed = this.getMeta(COPIES_OWED)) {
          for (const [source, of] of this.otherSources()) {
            // N Auth shards (D-95): the target's home. An answer that is not `ok` is a source with nothing for this shard.
            const family = source === "auth" ? this.cfg.auth?.appSync?.replicas : undefined;
            const asked = await within(settled(async () => (family ? family.at(this.env as EmberEnv, name) : of(this.env as EmberEnv)).replicaResync(name)), COPIES_CALL_MS);
            if (!asked) throw new Error(`${source}: no answer within ${COPIES_CALL_MS} ms`);
            if (!asked.ok) throw asked.error;
          }
          if (this.getMeta(COPIES_OWED) === owed) this.deleteMeta(COPIES_OWED);
        }
      } catch (e) {
        console.error(`ember: ${name} could not ask its replica sources for a fresh copy (retried at boot and hourly)`, e);
        this.armTick();
      } finally {
        this.askingCopies = null;
      }
    })());
  }

  /**
   * A failed re-registration (catalog §4.3, m10): a bucket that shed it (`DirectoryBusy`) moves `dir_rereg_at` to its
   * `retry-after` plus up to 50% jitter; any other failure is the k-th consecutive one (`dir_rereg_fail = k`, which
   * makes the next attempt carry `late`) and moves it to `now + min(1 h, 60 s · 2^k)` plus jitter. Armed on the alarm.
   */
  private reregFailed(name: string, e: unknown): void {
    const now = dirNow();
    const busy = e instanceof DirBusy;
    const k = busy ? null : Number(this.getMeta("dir_rereg_fail") ?? "0") + 1;
    console.error(`ember: shard catalog: ${name} could not re-register in its bucket (${busy ? "shed by its admission control" : `failure ${k}`}; retried)`, busy ? e.message : e);
    this.driver.transaction(() => {
      this.setMeta("dir_rereg_at", String(busy ? reregAfterShed(now, e.retryAfterMs, dirRandom()) : reregAfterFailure(now, k!, dirRandom())));
      if (k !== null) this.setMeta("dir_rereg_fail", String(k));
    });
    this.armAlarm();
  }

  /** The layout this shard knows (catalog §5): the persisted `dir_layout` from an ack, else the secret. */
  private bucketLayout(): DirLayoutRecord | null {
    if (this.notApp) return null;
    if (this.dirLayoutMemo === undefined) {
      const raw = this.getMeta("dir_layout");
      const rec = raw === null ? null : (parse(raw) as DirLayoutRecord);
      this.dirLayoutMemo = rec && isDirBuckets(rec.n) && isDirIncarnation(rec.incarnation) ? rec : null;
    }
    return this.dirLayoutMemo ?? dirLayoutOf(this.env);
  }

  /**
   * One pass of §4.2's path: `dirRegister` to the bucket the known layout names; on a refusal, `global:main`'s
   * forward. Its ack is persisted (`dir_registered`, `dir_layout`, `dir_gen`), or, from a `global:main`
   * answering in `global` mode, `catalog_registered` (K1). Throws when it did not register.
   */
  private async registerOnce(name: string): Promise<void> {
    if (dirTest.failRegister !== undefined) {
      dirTest.registerAttempts = (dirTest.registerAttempts ?? 0) + 1;
      if (dirTest.failRegister > 0 && dirTest.failRegister--) throw new Error("test: the bucket cannot be reached");
    }
    const rec = this.bucketLayout();
    if (rec) {
      const b = bucketOf(name, rec.n);
      // The generation it saw (§4.3): the secret's `need(b)`, never below the one it recorded (a rollback lowers neither).
      const gen = Math.max(dirNeed(dirGenOf(this.env), b), Number(this.getMeta("dir_gen") ?? "0"));
      const late = this.getMeta("dir_rereg_fail") !== null;
      // A registered shard's call is a re-registration whether or not its bucket still holds its row (review A B2); the
      // gate's first registration (neither key set) never says so (EE17).
      const rereg = this.getMeta("dir_registered") !== null || this.getMeta("catalog_registered") !== null;
      // A due report rides on the registration (catalog §7.1, V15), its `seq` persisted first; none while reserved (rule 2).
      const pair = this.reportsLive() ? this.reports.take() : null;
      const data = pair ? this.reportData() : null;
      const report = pair && data ? { report: { ...pair, ...data } } : {};
      const r = await (dirStub(this.env, b) as unknown as Shard).dirRegister({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, shard: name, ...(gen > 0 ? { gen } : {}), ...(late ? { late: true } : {}), ...(rereg ? { rereg: true } : {}), ...report });
      if (r.ok) {
        // The target a receiving kind's first registration created in `global:main` (catalog §8): owed, in the ack's own
        // transaction (nothing would ask for it before the next re-registration), and sent in the background, never on the gate's path.
        this.persistDirAck(r, this.getMeta(BCAST_PENDING) === null && this.getMeta("bcast_announced") === null && kindReceivesReplicated(this.cfg.schema.manifest, shardKindOf(name)));
        // An adoption re-sends at once: from here, or, when this registration is `dirReportTurn`'s own after an `unknown`
        // (the call below then joins that turn), from that turn's next pass, which finds the flag due now.
        if (r.report && data && this.reports.answer(r.report as DirReportAnswer, dirNow(), data.dbSize) === "resend") this.ctx.waitUntil(this.sendDirReport());
        if (this.getMeta(BCAST_PENDING) !== null) this.ctx.waitUntil(this.announcePending(name));
        return;
      }
      if (r.code === "DirectoryBusy") throw new DirBusy(`bucket ${b} shed ${name}'s registration: ${r.message}`, r.retryAfterMs ?? 1000);
      if (r.code !== "DirectoryMismatch") throw new Error(`bucket ${b} refused ${name}: ${r.code} (${r.reason}) ${r.message}`);
      console.warn(`ember: shard catalog: bucket ${b} refused ${name} (${r.reason}): ${r.message}; ${REPLICATED_SOURCE} forwards it`);
    }
    // The replica target's owed request rides on this call: either answer (a forward's, or a `global`-mode ack) creates
    // the target, or asks for a fresh copy for a restore's `resync`, in the same call (§8).
    const owed = this.getMeta(BCAST_PENDING);
    const ack = await (singletonStub(this.env, "global", this.cfg.schema.manifest) as unknown as Shard).registerShard(name, owed === "resync" ? { resync: true } : {});
    // A restore that asked for a fresh copy meanwhile keeps its request, sent in the background.
    const answered = () => {
      if (owed !== null && this.getMeta(BCAST_PENDING) === owed) this.deleteMeta(BCAST_PENDING);
      if (this.getMeta(BCAST_PENDING) === "announce") this.deleteMeta(BCAST_PENDING);
      this.setMeta("bcast_announced", "1");
      if (this.getMeta(BCAST_PENDING) !== null) this.ctx.waitUntil(this.announcePending(name));
    };
    if (ack.dir) {
      this.persistDirAck(ack.dir);
      answered();
      return;
    }
    this.setMeta("catalog_registered", String(Date.now()));
    answered();
  }

  /** A bucket's (or a forward's) ack (§4.2): the shard persists it, so the layout outlives the secret (§9.5). `announce`: with the replica target's owed announcement. */
  private persistDirAck(a: ForwardAck, announce = false): void {
    this.driver.transaction(() => {
      if (announce) this.setMeta(BCAST_PENDING, "announce");
      this.setMeta("dir_registered", String(a.registeredAt));
      this.setMeta("dir_layout", stringify({ layout: "buckets", n: a.layout.n, incarnation: a.layout.incarnation }));
      this.setMeta("dir_gen", String(Math.max(a.gen, Number(this.getMeta("dir_gen") ?? "0"))));
      this.setMeta("dir_reg_at", String(Date.now()));
      // The re-registration happened (§4.3, m10): its time and its failure count go in the same write.
      this.deleteMeta("dir_rereg_at");
      this.deleteMeta("dir_rereg_fail");
    });
    this.dirLayoutMemo = undefined;
    this.indexesOpened();
  }

  // ------------------------------------------------------------------ reports to the bucket (catalog §7.1, slice 7a′1)

  /**
   * Whether the bucket report protocol runs here: an app shard that knows its name and the `buckets` layout (the
   * persisted one, or the secret's), whose runtime tables it understands. Never in the `global` layout (row 7a′1's
   * always-on rule: a `global` environment's paths are unchanged).
   */
  private reportsLive(): boolean {
    return !this.notApp && !!this.shardName && !this.isReplicatedSource && !this.readOnlyStop && !this.refused && this.bucketLayout() !== null;
  }

  private get reports(): ShardReports {
    return (this.reportsMemo ??= new ShardReports({
      getMeta: (k) => this.getMeta(k),
      setMeta: (k, v) => this.setMeta(k, v),
      deleteMeta: (k) => this.deleteMeta(k),
      transaction: (fn) => this.driver.transaction(fn),
      reserved: () => this.restoring !== null,
    }));
  }

  /** What a report carries (catalog §7.1): the schema, the database size and the last write. */
  private reportData(): DirReportData {
    // The in-memory last write, else the one the D1 report persisted (`reportCatalog`); read, never written here.
    const lw = this.lastWrite ?? (this.getMeta("last_write") === null ? null : Number(this.getMeta("last_write")));
    return { schemaVersion: this.getMeta("schema_version"), dbSize: this.ctx.storage.sql.databaseSize, lastWrite: lw };
  }

  /** The reports' next alarm time (null: none): the owed fence's retry, the due report (`armAlarm`'s candidate). */
  private reportAlarmAt(): number | null {
    if (this.restoring !== null || !this.reportsLive()) return null;
    const t = (this.reportTimes ??= { fence: this.reports.refenceAt(), due: this.reports.dueAt() });
    const due = t.due !== null && this.gatedOnCatalog() ? null : t.due;
    return t.fence === null ? due : due === null ? t.fence : Math.min(t.fence, due);
  }

  /** Boot, a learned name, a finished restore: whatever is owed now is sent in the background, the rest armed. */
  private kickDirReports(): void {
    if (!this.reportsLive()) return;
    const now = dirNow();
    const fence = this.reports.refenceAt();
    const due = this.reports.dueAt();
    if (fence !== null && fence <= now) this.ctx.waitUntil(this.refence());
    else if (due !== null && due <= now) this.ctx.waitUntil(this.sendDirReport());
    if ((fence !== null && fence > now) || (due !== null && due > now)) this.armAlarm();
  }

  /** The alarm's turn (catalog §7.1): the owed post-restore fence, then a due report. */
  private async dirReportsAlarm(): Promise<void> {
    if (this.restoring !== null || !this.reportsLive()) return;
    const fence = this.reports.refenceAt();
    if (fence !== null && fence <= dirNow()) await this.refence();
    const due = this.reports.dueAt();
    if (due !== null && due <= dirNow()) await this.sendDirReport();
  }

  /** The one report send in flight (catalog §7.1): every trigger shares it. Never throws. */
  private sendDirReport(): Promise<void> {
    return (this.dirReporting ??= this.dirReportTurn()
      .catch((e: unknown) => console.error(`ember: shard catalog: ${this.shardName}'s report to its bucket failed (retried)`, e))
      .finally(() => {
        this.dirReporting = null;
        // A trigger that joined this send after its last check (an adoption, a fence's answer) is the alarm's.
        if (this.reportsLive() && this.reports.dueAt() !== null) this.armAlarm();
      }));
  }

  /**
   * Sends the due report (rule 1: its `seq` persisted first) and handles the answer: while the flag stays due (an
   * adoption, rule 3; an applied answer not above `due_from`, FF1) it sends again, 3 sends at most; `unknown` registers
   * again with the report attached (V15); a shed or failed send keeps the flag (EE6) and retries later. Nothing while
   * reserved (rule 2) or gated (the gate's registration carries it).
   */
  private async dirReportTurn(): Promise<void> {
    for (let turn = 0; turn < 3; turn++) {
      const name = this.shardName;
      const rec = this.bucketLayout();
      if (!name || !rec || !this.reportsLive() || this.gatedOnCatalog()) return;
      const at = this.reports.dueAt();
      if (at === null || at > dirNow()) return;
      const data = this.reportData();
      const pair = this.reports.take();
      if (!pair) return;
      const b = bucketOf(name, rec.n);
      let r: DirAnswer<DirReportAnswer>;
      try {
        if (DIR_TEST_FLAG && dirTest.failReport && dirTest.failReport-- > 0) throw new Error("test: the bucket cannot be reached");
        r = await (dirStub(this.env, b) as unknown as Shard).dirReport({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, shard: name, ...pair, report: data });
      } catch (e) {
        // The pair is spent (rule 1: never sent twice); the flag stays, so the retry sends the next one. Only an applied
        // answer above `due_from` clears the flag meanwhile (FF1), and that is a report this one need not repeat.
        this.reports.retryAt(dirNow() + REPORT_RETRY_MS);
        this.armAlarm();
        throw e;
      }
      if (DIR_TEST_FLAG && dirTest.reportAnswered) await dirTest.reportAnswered(name);
      if (!r.ok) {
        // Shed (V16): after its `retry-after` plus up to 50% jitter; any other refusal: after the retry delay.
        this.reports.retryAt(dirNow() + (r.code === "DirectoryBusy" ? Math.ceil((r.retryAfterMs ?? 1000) * (1 + dirRandom() / 2)) : REPORT_RETRY_MS));
        this.armAlarm();
        if (r.code !== "DirectoryBusy") console.error(`ember: shard catalog: bucket ${b} refused ${name}'s report: ${r.code} (${r.reason}) ${r.message}`);
        return;
      }
      if (this.reports.answer(r, dirNow(), data.dbSize) === "register" && !(await this.registerForReport())) return;
    }
  }

  /**
   * `unknown` (V15): the registration carries the due report, paced by the registration's own backoff (review A M1),
   * so a bucket refusing registrations (`DirectoryClosed` during `migrate`'s pause, an unreachable one) sees one per
   * backoff window, not one per report. While a failed re-registration waits for its `dir_rereg_at`, nothing is sent:
   * the report waits for that registration, which carries it. Otherwise the report's retry is set first, then the
   * registration runs; when it fails, its new `dir_rereg_at` paces the report. True when the flag is due now (an
   * adoption the registration's answer asked for), which the turn's next pass sends.
   */
  private async registerForReport(): Promise<boolean> {
    const paced = () => (this.getMeta("dir_rereg_fail") === null ? null : Number(this.getMeta("dir_rereg_at") ?? "0"));
    const wait = paced();
    if (wait !== null && wait > dirNow()) {
      this.reports.retryAt(wait);
      this.armAlarm();
      return false;
    }
    this.reports.retryAt(dirNow() + REPORT_RETRY_MS);
    await this.registerInCatalog(false);
    const again = paced();
    if (again !== null) this.reports.retryAt(again);
    const at = this.reports.dueAt();
    return at !== null && at <= dirNow();
  }

  /**
   * `dirReportFence` to this shard's bucket (catalog §7.1); throws unless it answered the new pair (a refusal as
   * `DirFenceRefused`). `deadlineMs`: the attempt's deadline, after which it counts as failed.
   */
  private async callFence(name: string, rec: DirLayoutRecord, gen: number, deadlineMs?: number): Promise<{ epoch: number; seq: number }> {
    if (DIR_TEST_FLAG && dirTest.failFence && dirTest.failFence-- > 0) throw new Error("test: the bucket cannot be reached");
    const b = bucketOf(name, rec.n);
    const call: Promise<DirAnswer<{ epoch: number; seq: number }>> =
      DIR_TEST_FLAG && dirTest.hangFence && dirTest.hangFence-- > 0 ? new Promise(() => {}) : (dirStub(this.env, b) as unknown as Shard).dirReportFence({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, shard: name, ...(gen > 0 ? { gen } : {}) });
    const r = deadlineMs === undefined ? await call : await withTimeout(call, (DIR_TEST_FLAG ? dirTest.fenceAttemptMs : undefined) ?? deadlineMs, `bucket ${b}'s report fence for ${name}`);
    if (!r.ok) throw new DirFenceRefused(`bucket ${b} refused ${name}'s report fence: ${r.code} (${r.reason}) ${r.message}`, r.code);
    return { epoch: r.epoch, seq: r.seq };
  }

  /**
   * Rule 2 (catalog §7.1, DD13, EE13, EE18): `restorePrepare` of an app shard that knows the `buckets` layout (its
   * refused-runtime path too) fences its reports at its bucket before the restore is scheduled, 3 attempts (50, 200 ms
   * apart), each with a deadline (`FENCE_ATTEMPT_MS`, review A m5). Unreachable after them, the restore proceeds
   * unfenced and says so through `onError` (rule 2a repairs it after `restoreFinish`). Runs inside the reservation: no
   * report goes out meanwhile.
   */
  private async fenceBeforeRestore(shard: string, bookmark: string): Promise<void> {
    const unfenced = (cause: unknown) => {
      const message = `${shard}: restore to ${bookmark}: reports not fenced; repair pending after restoreFinish (${errInfo(cause, "Error").message})`;
      console.warn(`ember: shard catalog: ${message}`);
      this.reportError("job", "_ember/restore", { code: "ReportsNotFenced", message });
    };
    // The layout: the persisted or the secret's; the secret's alone on the refused-runtime path (its meta is a newer
    // runtime's). One that cannot be read is an unfenced restore, logged, never a fence at another layout.
    let rec: DirLayoutRecord | null;
    try {
      rec = this.readOnlyStop ? dirLayoutOf(this.env) : this.bucketLayout();
    } catch (e) {
      unfenced(e);
      return;
    }
    if (!rec || this.isReplicatedSource) return;
    // The generation it saw (§4.3): the secret's `need(b)`, which needs no meta, and, unless this runtime is behind its
    // meta (the refused-runtime path), never below the one it recorded (review A m4).
    let gen = 0;
    try {
      gen = dirNeed(dirGenOf(this.env), bucketOf(shard, rec.n));
      if (!this.readOnlyStop) gen = Math.max(gen, Number(this.getMeta("dir_gen") ?? "0"));
    } catch {
      // The generation map unreadable: the floor (a re-registration's generation is advisory, §4.3).
    }
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 50 * 4 ** (i - 1)));
      try {
        await this.callFence(shard, rec, gen, FENCE_ATTEMPT_MS);
        return;
      } catch (e) {
        last = e;
      }
    }
    unfenced(last);
  }

  /**
   * Rule 2a (catalog §7.1, FF2, II2): the fence every restored shard owes, from boot, `restoreFinish` and the alarm,
   * retried with the gate's backoff until a call succeeds. Its answer is handled like a refusal; the debt is cleared
   * only outside a reservation. The restore never waits for it.
   */
  private refence(): Promise<void> {
    return (this.refencing ??= (async () => {
      const name = this.shardName;
      const rec = this.bucketLayout();
      const at = this.reports.refenceAt();
      if (!name || !rec || at === null || at > dirNow() || this.restoring !== null) return;
      try {
        const gen = Math.max(dirNeed(dirGenOf(this.env), bucketOf(name, rec.n)), Number(this.getMeta("dir_gen") ?? "0"));
        const ans = await this.callFence(name, rec, gen);
        // The adoption's report, inside this fence's promise: the alarm that paid the debt awaits it too.
        if (this.reports.fenced(ans, dirNow())) await this.sendDirReport();
      } catch (e) {
        // A refusal that will not end by itself (a `DirectoryMismatch`: another layout, a root that will not adopt) keeps
        // the debt, retried hourly (review A m1): an idle restored shard does not wake every minute, and the fence still
        // lands once the mismatch is repaired (dropping it could let a pre-restore report in later, I16).
        const lasting = e instanceof DirFenceRefused && e.code !== "DirectoryClosed" && e.code !== "DirectoryBusy";
        console.error(`ember: shard catalog: ${name}'s post-restore report fence ${lasting ? "was refused (retried hourly)" : "failed (retried)"}`, e);
        this.reports.refenceFailed(dirNow(), dirRandom(), lasting);
        this.armAlarm();
      }
    })().finally(() => (this.refencing = null)));
  }

  /** The `buckets` layout's registration gate (catalog §5): its failure state lives in this shard's meta. */
  private get regGate(): RegistrationGate {
    return (this.regGateMemo ??= new RegistrationGate({
      getMeta: (k) => this.getMeta(k),
      setMeta: (k, v) => this.setMeta(k, v),
      deleteMeta: (k) => this.deleteMeta(k),
      transaction: (fn) => this.driver.transaction(fn),
      // A hung RPC (the bucket waiting on the root, or `global:main`) is a failed attempt: held mutations still get
      // their answer within the period (I12). A late ack registers the shard after the gate counted the failure, and
      // nothing runs the gate once the shard is not gated: it settles here what waits, and clears the failure state.
      attempt: () => {
        const sent = this.registerOnce(this.shardName!);
        void sent
          .then(
            () => {
              if (!this.regGate.inFlight && !this.gatedOnCatalog()) {
                this.regGate.clear();
                this.gateSettled({ ok: true });
              }
            },
            () => {},
          )
          .catch((e: unknown) => console.error(`ember: shard catalog gate of ${this.shardName}: settling a late ack`, e));
        return sent;
      },
      timeout: (p, ms) => (DIR_TEST_FLAG && dirTest.attemptDeadline ? Promise.race([p, dirTest.attemptDeadline()]) : withTimeout(p, dirTest.attemptMs ?? ms, `${this.shardName}'s registration attempt`)),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      random: () => Math.random(),
      registered: () => !this.gatedOnCatalog(),
      // A run that failed after an earlier attempt's late ack registered the shard (its callback above skips while the
      // run is in flight): what waited commits, as for a success.
      settled: (o) => {
        if (!o.ok && !this.gatedOnCatalog()) {
          this.regGate.clear();
          return this.gateSettled({ ok: true });
        }
        this.gateSettled(o);
      },
    }));
  }

  /**
   * What a gate outcome does to the mutations that waited (catalog §5 steps 2 to 4). Registered: every held entry
   * commits in `pending` order, `hold` is cleared, and the sockets the boot scan cut are closed. Otherwise a caller
   * without a socket is answered `Unavailable` (`reason: "registration"`, the remaining period); a socket's entries are
   * held (`hold` set) until the period's end, where a failed attempt closes every holding socket with 1013, removes
   * its entries and cuts it. Nothing is ever written for a refused or closed mutation.
   */
  private gateSettled(o: GateOutcome): void {
    if (o.ok) {
      for (const [ws, how] of [...this.holders]) {
        if (how === "lost") this.closeHolder(ws);
        else {
          const { hold: _done, ...att } = this.attachmentOf(ws);
          if (_done !== undefined) this.saveAttachment(ws, att);
        }
      }
      this.holders.clear();
      this.due.clearGate();
      this.drain();
      this.armAlarm();
      return;
    }
    const retryAfterMs = Math.max(0, o.until - Date.now());
    const error: WireError = { code: "Unavailable", message: `ember: ${this.shardName} is not registered in the shard catalog yet (its bucket is unavailable); nothing was written, retry in ${Math.ceil(retryAfterMs / 1000)} s`, data: { reason: "registration", retryAfterMs } satisfies UnavailableData };
    const held: Pending[] = [];
    for (const p of this.pending.splice(0, this.pending.length)) {
      if (p.origin) held.push(p);
      else p.resolve({ ok: false, error, ...(p.gate ? { gate: { retryAfterMs } } : {}) });
    }
    if (o.kind === "failed") {
      const closing = new Set(this.holders.keys());
      for (const p of held) {
        const ws = this.sockets.get(p.origin!.sid);
        if (ws) closing.add(ws);
      }
      this.holders.clear();
      for (const ws of closing) this.closeHolder(ws);
    } else {
      this.pending.push(...held);
      for (const p of held) {
        const ws = this.sockets.get(p.origin!.sid);
        if (!ws || this.holders.has(ws)) continue;
        this.holders.set(ws, "held");
        // No room to say that it holds mutations (an older runtime's attachment): they are not held.
        if (!this.saveAttachment(ws, { ...this.attachmentOf(ws), hold: o.until })) this.closeHolder(ws);
      }
    }
    this.armAlarm();
  }

  /** The 1013 close of a holding socket (catalog §5 step 3, D-17): its entries leave `pending` and it is cut, in one turn. */
  private closeHolder(ws: WebSocket): void {
    const att = this.attachmentOf(ws);
    this.pending = this.pending.filter((p) => p.origin?.sid !== att.sid);
    this.holders.delete(ws);
    this.closeForGood(ws, att, 1013, "ember: registration pending");
  }

  /**
   * A socket closed by the client while the gate holds its mutations (catalog §5 step 3): its held entries leave
   * `pending`, and it is cut when it lost at least one. Sockets that held nothing are left as today. Decided by the
   * socket's own hold and the gate's run, never by the registration alone: an ack that arrives after its attempt's
   * deadline registers the shard while the next run is still in flight, and that run's settlement would otherwise
   * commit the closed socket's held entries.
   */
  private dropHeld(ws: WebSocket, sid: string): void {
    const held = this.holders.delete(ws);
    if (!this.pending.length || !this.bucketLayout() || (!held && !this.regGate.inFlight && !this.gatedOnCatalog())) return;
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.origin?.sid !== sid);
    if (this.pending.length < before) this.cut.add(ws);
  }

  /**
   * Every boot, before any frame (catalog §5, AA2, BB3, D-23): an attempt the last instance recorded with no outcome is
   * counted as that period's failure; each socket carrying `hold` lost its held mutations to an eviction, so it is cut,
   * and closed at the end of the current period, or at once when that period already ended (the D-23 failure, a boot
   * at or after `dir_reg_until`) or when there is no failure state (a crash between clearing it and clearing `hold`).
   */
  private dirBootScan(): void {
    if (!this.bucketLayout() || this.refused || this.readOnlyStop) return;
    const gated = this.gatedOnCatalog();
    if (!gated) this.regGate.clear();
    const counted = gated && this.regGate.boot();
    const st = gated ? this.regGate.state() : null;
    const keep = !counted && st !== null && Date.now() < st.until;
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment | null)?.hold === undefined) continue;
      this.cut.add(ws);
      if (keep) this.holders.set(ws, "lost");
      else this.closeHolder(ws);
    }
  }

  /**
   * The gate's alarm (catalog §5): at `dir_reg_until` while a socket holds mutations or carries `hold`, the period's
   * one attempt; at `dir_reg_due` (hourly with jitter after a failure), the idle retry. Both obey the failure state.
   */
  private async gateAlarm(): Promise<void> {
    if (!this.bucketLayout() || !this.gatedOnCatalog()) return;
    const st = this.regGate.state();
    const now = Date.now();
    const due = this.regGate.due();
    const atPeriodEnd = st !== null && now >= st.until && (this.holders.size > 0 || this.pending.length > 0);
    // The boot scan's cut sockets have nothing left to commit: closed at the period's end, before its attempt answers
    // (BB3; with the attempt's deadline, row 28's 90 s, D-44).
    if (atPeriodEnd) for (const [ws, how] of [...this.holders]) if (how === "lost") this.closeHolder(ws);
    if (atPeriodEnd || (due !== null && now >= due && (st === null || now >= st.until))) await this.regGate.run();
  }

  /** The gate's next alarm time (null: none): `armAlarm`'s candidate (catalog §5, AA2). */
  private gateAlarmAt(): number | null {
    if (!this.bucketLayout() || !this.gatedOnCatalog()) return null;
    const st = this.regGate.state();
    const due = this.regGate.due();
    const end = st !== null && (this.holders.size > 0 || this.pending.length > 0) ? st.until : null;
    const idle = due === null ? null : Math.max(due, st?.until ?? 0);
    return end === null ? idle : idle === null ? end : Math.min(end, idle);
  }

  /** `global:main`'s side of the catalog's migration. */
  private get legacy(): LegacyCatalog {
    return (this.legacyMemo ??= new LegacyCatalog({
      db: this.driver,
      rootStart: (a) => this.rootCall((root, id) => root.dirStartCheck({ ...a, ...id })),
      adopt: (a) => this.rootCall((root, id) => root.adopt({ ...a, ...id })),
      rootOpen: (a) => this.rootCall((root, id) => root.dirOpen({ ...a, ...id })),
      rootAbort: (a) => this.rootCall((root, id) => root.dirAbort({ ...a, ...id })),
      layout: () => dirLayoutOf(this.env),
      writeMarker: (keep) => this.markOpen(dirLayoutOf(this.env), keep),
      marker: () => ({ moved: this.catalogMoved, keepLegacy: this.getMeta("keep_legacy") !== null }),
      dropKeep: () => {
        this.deleteMeta("keep_legacy");
        this.legacyDeleteDue = undefined;
        this.armAlarm();
      },
      restoreBusy: () => this.restoreBusy(),
      hasRegistry: this.env.EMBER_REGISTRY !== undefined,
      restoreTraces: () => this.restoreTraces(),
      bucket: (b) => dirStub(this.env, b) as unknown as Shard,
    }));
  }

  /**
   * RPC (to `global:main`): `shard` exists. `resync`: it lost its copy of the replicated tables (a restore). In the
   * `buckets` layout: `dir`, the announcement of a shard registered in its bucket at `registeredAt` (§8),
   * creates its replica target only (the row is the bucket's); without `dir`, the forward (§4.2) of a shard that could
   * not register in its bucket itself: the bucket's ack is the answer's `dir`, which the shard persists. `global:main`
   * writes no legacy row in that layout: nothing reads the legacy table once the migration copied it (D-53).
   */
  async registerShard(shard: string, opts: { resync?: boolean; dir?: { registeredAt: number } } = {}): Promise<{ registered: boolean; snapshot: boolean; dir?: ForwardAck }> {
    this.setShardName(REPLICATED_SOURCE);
    // The caller (`registerInCatalog`) logs it and registers again within the hour.
    this.assertNotAhead();
    const resync = opts.resync ? { resync: true } : {};
    if (DIR_TEST_FLAG) dirTest.registerShardCalls?.push({ shard, opts });
    const layout = isValidShardName(shard) && shard !== REPLICATED_SOURCE ? dirLayoutOf(this.env) : null;
    const noRow = layout !== null || opts.dir !== undefined;
    // W5 refuses only the legacy write (#348 M2): the forward and a receiving shard's announcement (`dir`) write no
    // legacy row and are steady state of the `buckets` layout, so the marker `open` writes must not stop them.
    if (!noRow) this.assertCatalogHere();
    let dir: ForwardAck | undefined;
    if (layout && !opts.dir) {
      const b = bucketOf(shard, layout.n);
      const gen = dirNeed(dirGenOf(this.env), b);
      const r = await (dirStub(this.env, b) as unknown as Shard).dirRegister({ b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, shard, forward: true, ...(gen > 0 ? { gen } : {}) });
      if (!r.ok) throw new EmberError("Unavailable", `ember: ${REPLICATED_SOURCE} could not forward ${shard}'s registration to its bucket: ${r.code} (${r.reason}) ${r.message}; retry`, { reason: r.code === "DirectoryClosed" ? "registration" : "directory" } satisfies UnavailableData);
      dir = { registeredAt: r.registeredAt, gen: r.gen, layout: r.layout };
    }
    // The pull layout (D-73): the catalog's row only, no replica target (targets pull).
    const r = registerInDirectory(this.driver, this.cfg.schema.manifest, shard, { ...resync, ...(noRow ? { noRow: true } : {}), ...(this.pullLayout ? { noTarget: true } : {}) });
    if (r.snapshot) {
      this.bcastNew = true;
      this.nextBcastAt = undefined;
      this.armAlarm();
    }
    return dir ? { ...r, dir } : r;
  }

  /**
   * RPC (to `global:main`): a page of the legacy catalog (`ctx.shards.list` in the `global` layout). The `catalog-moved`
   * refusal (W5) is kept for slice 4b2′'s `open`, the one writer of the marker; nothing in this runtime sets it.
   */
  async shardDirectory(kind: string, opts: { cursor?: string | null; limit?: number } = {}): Promise<LegacyDirectoryPage> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    this.assertCatalogHere();
    if (kind === "global") return { shards: [{ shard: REPLICATED_SOURCE, kind: "global", key: "main", registeredAt: 0 }], next: null };
    return listDirectory(this.driver, kind, opts);
  }

  /**
   * RPC (to `global:main`) `legacyPage` (catalog §6.1): the legacy catalog across every kind, by full shard name (the
   * admin `kinds=all` stream in the `global` layout). It takes the caller's `p`: a reader without one is refused
   * (`protocol`). Like `shardDirectory`, it keeps the `catalog-moved` refusal (W5) for slice 4b2′'s `open`, the one
   * writer of the marker; nothing in this runtime sets it.
   */
  async legacyPage(o: { after?: string | null; limit?: number; p?: number } = {}): Promise<LegacyDirectoryPage> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    if (negotiateDirProtocol(o.p) === null) throw new EmberError("Unavailable", `ember: legacyPage needs the caller's directory protocol (${DIR_PROTOCOL})`, { reason: "protocol" } satisfies UnavailableData);
    this.assertCatalogHere();
    ensureBroadcastTables(this.driver);
    const limit = Math.max(1, Math.min(1000, Math.floor(o.limit ?? 100) || 1));
    const rows = this.driver.exec(`SELECT shard, kind, key, registered_at FROM ${DIRECTORY_TABLE} WHERE shard > ? ORDER BY shard LIMIT ?`, o.after ?? "", limit + 1).rows;
    const shards = rows.slice(0, limit).map((r) => ({ shard: String(r.shard), kind: String(r.kind), key: String(r.key), registeredAt: Number(r.registered_at) }));
    return { shards, next: rows.length > limit ? shards.at(-1)!.shard : null };
  }

  /**
   * RPC (to `global:main`) `legacyHas` (catalog §7.2, W22; slice 7a′2): which of `shards` (at most
   * {@link LEGACY_HAS_MAX}) the legacy catalog holds, the point lookup that lets `POST auth/revoke` cut a derived shard
   * only once it exists. Once the catalog moved (W5) it answers `{ moved: true }` as data (the caller's "holds none"),
   * not an error a caller would have to recognize by its text. `restored`: this object went back to an earlier time once, so a name that is
   * not in the answer may be a shard whose row that took (it registers again only when it boots).
   */
  async legacyHas(shards: string[]): Promise<{ shards: string[]; restored?: true } | { moved: true }> {
    if (!Array.isArray(shards) || shards.length > LEGACY_HAS_MAX || !shards.every((s) => typeof s === "string")) throw new EmberError("InvalidArgument", `legacyHas takes at most ${LEGACY_HAS_MAX} shard names`);
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    if (this.catalogMoved) return { moved: true };
    ensureBroadcastTables(this.driver);
    return { shards: this.driver.exec(`SELECT shard FROM ${DIRECTORY_TABLE} WHERE shard IN (SELECT value FROM json_each(?)) ORDER BY shard`, JSON.stringify(shards)).rows.map((r) => String(r.shard)), ...(this.restoreTraces(true) ? { restored: true as const } : {}) };
  }

  /**
   * W5 (docs/design/catalog.md §9.2): once slice 4b2′'s `open` writes the marker (`"<n>+catalog"`), `global:main`'s
   * legacy table is a partial catalog that no longer grows, so a runtime refuses to serve it or to add to it. App traffic
   * is served. Kept for that `open`; nothing in this runtime writes the marker.
   */
  private assertCatalogHere(): void {
    if (!this.catalogMoved) return;
    const data: UnavailableData = { reason: "catalog-moved" };
    throw new EmberError(
      "Unavailable",
      `ember: ${REPLICATED_SOURCE}'s shard catalog moved into the bucketed directory (migrate's open); this runtime cannot read it (deploy a runtime that reads the buckets)`,
      data,
    );
  }

  // ------------------------------------------------------------------ the shard catalog's directory (#218)

  /**
   * The directory object of `want` (catalog §2.1). A deferred boot (no `ctx.id.name`, empty storage) takes the role
   * here when this object is `want`'s by `idFromName(...).equals(ctx.id)`. An app shard, or the other role, refuses:
   * a bucket RPC never runs on the root or an app shard, and the reverse.
   */
  private dirFor(want: { kind: "bucket"; b: number }): DirBucket | DirRefusal;
  private dirFor(want: { kind: "gidx"; b: number }): IndexBucket | DirRefusal;
  private dirFor(want: { kind: "root" }): DirRoot | DirRefusal;
  private dirFor(want: DirRole): DirBucket | DirRoot | IndexBucket | DirRefusal {
    if (want.kind !== "root" && !isBucketNumber(want.b)) return refuse("DirectoryRole", "bucket", `not a bucket: ${String(want.b)}`);
    if (this.dirDeferred && !this.appBooting && isDirectoryId(this.env, this.ctx.id, want)) {
      this.dirDeferred = false;
      this.dir = this.openDir(want, false);
      this.ctx.waitUntil(this.bucketBooted());
    }
    const d = this.dir;
    if (!d) return refuse("DirectoryRole", "app", "a directory call reached an app shard");
    if (!sameRole(d.role, want)) return refuse("DirectoryRole", "role", `a ${want.kind} call reached ${dirRoleText(d.role)}`);
    return d;
  }

  /** Index bucket RPC (docs/design/routing.md §3.3): what a shard has for it, of every index. */
  async gidxReceive(a: GidxReceiveArgs): Promise<ReturnType<IndexBucket["receive"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.receive(a) : d;
  }

  /** Index bucket RPC (docs/design/routing.md §3.5): the shards that claim a key. */
  async gidxLookup(a: GidxLookupArgs): Promise<ReturnType<IndexBucket["lookup"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.lookup(a) : d;
  }

  /** Index bucket RPC (docs/design/projections.md §2): a shard's rows of the projections that are due. */
  async projReceive(a: ProjectionReceiveArgs): Promise<ReturnType<IndexBucket["receiveRows"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.receiveRows(a) : d;
  }

  /** Index bucket RPC (docs/design/projections.md §2): the rows of some shards, or a page of all of them. */
  async projRead(a: ProjectionReadArgs): Promise<ReturnType<IndexBucket["readRows"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.readRows(a) : d;
  }

  /** Index bucket RPC (docs/design/projections.md §2.1): what `global:main` has not read yet of a projection with a named target. */
  async projPull(a: ProjectionPullArgs): Promise<ReturnType<IndexBucket["pull"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.pull(a) : d;
  }

  /** RPC (docs/design/projections.md §2.1): an index bucket has something for `global:main` to read. At most one a second from each bucket, and none when nothing changed (PLAN D16). */
  async projNotice(a: ProjectionNoticeArgs): Promise<ProjectionNoticeAnswer> {
    this.setShardName(REPLICATED_SOURCE);
    if (this.refused || this.readOnlyStop) return { ok: false, message: "global:main refuses its schema" };
    return this.pulls.notice(a);
  }

  /** RPC (admin `directory/buckets`, after a `forget`): resolves once no table of `global:main` has the row of an erased shard. */
  async projErase(shard: string): Promise<{ ok: true } | { ok: false; message: string }> {
    this.setShardName(REPLICATED_SOURCE);
    try {
      this.assertNotAhead();
      await this.pulls.erase(shard);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Index bucket RPC (docs/design/routing.md §3.7, §3.8): builds, removals and `forget`. */
  async gidxManage(a: GidxManageArgs): Promise<ReturnType<IndexBucket["manage"]>> {
    const d = this.dirFor({ kind: "gidx", b: a.b });
    return d instanceof IndexBucket ? d.manage(a) : d;
  }

  /** Bucket RPC `dirRegister` (catalog §5): registers `shard` (its group occupied in the root first, §4.5). */
  async dirRegister(a: DirRegisterArgs): Promise<DirAnswer<DirRegistered>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? this.aggArmed(d, await d.register(a)) : d;
  }

  /** Bucket RPC `dirImport` (catalog §9.2): legacy rows, `origin = legacy`, never overwriting a registration. */
  async dirImport(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? this.aggArmed(d, await d.import(a)) : d;
  }

  /** Bucket RPC `dirReport` (catalog §7.1, slice 7a′1): a shard's report, ordered by its `(epoch, seq)`. */
  async dirReport(a: DirReportArgs): Promise<DirAnswer<DirReportAnswer>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? this.aggArmed(d, d.report(a)) : d;
  }

  /** Bucket RPC `dirReportFence` (catalog §7.1 rules 2 and 2a): the shard's row, its report epoch raised. */
  async dirReportFence(a: DirRegisterArgs): Promise<DirAnswer<{ epoch: number; seq: number }>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? this.aggArmed(d, await d.fence(a)) : d;
  }

  /** After a bucket call: the aggregates' write a change made due (catalog §7.1) arms the alarm, then the answer goes. */
  private async aggArmed<T>(bucket: DirBucket, answer: T): Promise<T> {
    await this.armDirAlarm(bucket.takeAggArm());
    return answer;
  }

  /** Bucket RPC `dirPage` (catalog §3): one kind's rows in order-key order. */
  async dirPage(a: DirPageArgs): Promise<DirAnswer<{ p: number; rows: DirShardRow[]; more: boolean }>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? d.page(a) : d;
  }

  /** Bucket RPC `dirGet` (catalog §3): one shard's row. */
  async dirGet(a: { b: number; shard: string }): Promise<DirAnswer<{ row: DirShardRow | null }>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    return d instanceof DirBucket ? d.get(a) : d;
  }

  /** Bucket RPC `dirSum(b)` (catalog §9.1 step 6): the verify's `DocSetHash` of its rows, and the registrations held. */
  async dirSum(b: number): Promise<DirAnswer<DirSum & { state: DirState }>> {
    const d = this.dirFor({ kind: "bucket", b });
    return d instanceof DirBucket ? d.sum() : d;
  }

  /** Bucket RPC `dirWipe(b)` (catalog §9.1 "Abort"): an aborted copy's rows dropped, once the root holds no layout. */
  async dirWipe(b: number): Promise<DirAnswer<{ wiped: number }>> {
    const d = this.dirFor({ kind: "bucket", b });
    return d instanceof DirBucket ? d.wipe() : d;
  }

  /** Bucket RPC `dirKinds(b)` (catalog §2, V7): the (namespace, group) pairs the bucket holds and the root identity it remembers (Z3). */
  async dirKinds(b: number): Promise<DirAnswer<{ pairs: Array<[string, string]>; rootDoId?: string }>> {
    const d = this.dirFor({ kind: "bucket", b });
    return d instanceof DirBucket ? d.kinds() : d;
  }

  /**
   * Bucket RPC (admin `GET /shards/buckets`, catalog §6.2, slice 6a′): the bucket's counts and shed records. Starts the
   * watch of each unacknowledged bump generation `gens` it holds no row for, and with `t0` restarts a stopped watch
   * that started before it (DD9, EE9).
   */
  async dirBucketStatus(a: { b: number; gens: number[]; t0: number | null }): Promise<DirAnswer<{ status: DirBucketStatus }>> {
    const d = this.dirFor({ kind: "bucket", b: a.b });
    if (!(d instanceof DirBucket)) return d;
    const gens = Array.isArray(a.gens) ? a.gens.filter((g) => Number.isSafeInteger(g) && g >= 1) : [];
    const r = d.status({ gens, t0: Number.isSafeInteger(a.t0) ? a.t0 : null, need: dirNeed(dirGenOf(this.env), d.b) }, dirNow());
    await this.armDirAlarm(r.alarmAt);
    return { ok: true, status: r.status };
  }

  /** Root RPC `dirOccupy` (catalog §4.5): a bucket's first contact for its groups. */
  async dirOccupy(a: DirOccupyArgs): Promise<DirOccupied> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.occupy(a) : d;
  }

  /** Root RPC `dirOccupancy` (catalog §4.5, §6.1): the occupied buckets of a namespace (and group). */
  async dirOccupancy(a: { p: number; record: DirLayoutRecord; ns: string; grp?: string; losses?: boolean }): Promise<DirOccupancyAnswer> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.occupancy(a) : d;
  }

  /** Root RPC `adopt` (catalog §9.1): the sticky layout record, in state `closed` from `start`. */
  async adopt(a: { record: DirLayoutRecord; closed?: boolean; rootDoId?: string }): Promise<DirAnswer<{ record: DirLayoutRecord; dirDoId: string; state?: DirState }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.adopt(a) : d;
  }

  /** Root RPC (catalog §9.1 step 7): `migrate`'s `open`. */
  async dirOpen(a: { incarnation: string; rootDoId?: string }): Promise<DirAnswer<{ record: DirLayoutRecord; dirDoId: string }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.open(a) : d;
  }

  /** Root RPC (catalog §9.1 "Abort" step 2): drops the `closed` record. */
  async dirAbort(a: { incarnation: string; rootDoId?: string }): Promise<DirAnswer<{ aborted: true; dirDoId: string }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.abort(a) : d;
  }

  /** The root's admin read (catalog §4.5, Y1): an empty root answers "no root" and writes nothing. */
  async dirRootStatus(): Promise<DirAnswer<DirRootStatus>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? { ok: true, ...d.status() } : d;
  }

  /**
   * Root RPC `dirLosses` (catalog §4.4, slice 5a′): a loss record or an ack, from `POST /shards/losses`. The root
   * allocates a number only when `EMBER_REGISTRY` is not bound (F8).
   */
  async dirLosses(a: DirLossesArgs): Promise<DirAnswer<{ loss?: number; since: number; acked: number }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.losses(a, this.env.EMBER_REGISTRY !== undefined) : d;
  }

  /** Root RPC (catalog §9.1 step 2): the restore records `start`'s lossy decision reads. */
  async dirStartCheck(a: { p: number; rootDoId?: string }): Promise<DirAnswer<{ p: number; restores: number; restoresLost: boolean; record: DirLayoutRecord | null; dirDoId: string }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.startCheck(a) : d;
  }

  /**
   * Root RPC `restorePrepared` (catalog §4.6, V10, V13; both layouts): `global:main` records a restore before it
   * schedules it; the root raises `bcast_floor`.
   */
  async restorePrepared(a: { nonce: string; at: number; resyncEpoch?: number; rootDoId?: string }): Promise<DirAnswer<{ inserted: boolean; bcastFloor: number; dirDoId: string }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.restorePrepared(a) : d;
  }

  /**
   * Root RPC (admin `GET /shards/buckets?check=occupancy`, catalog §4.5, V1; level 32): of each bucket's pairs, those
   * the root's occupancy lacks, inserted. Never runs the boot check.
   */
  async dirCheckOccupancy(items: Array<{ b: number; pairs: Array<[string, string]> }>): Promise<DirAnswer<{ missing: Array<[string, string, number]> }>> {
    const d = this.dirFor({ kind: "root" });
    return d instanceof DirRoot ? d.repair(items) : d;
  }

  /**
   * RPC to `global:main` (catalog §4.5 "Refinement", Z3): the root identity it remembers and its restore traces, which
   * the root's refinement of a conservative loss reads from its alarm, never on a first-write path. Read-only.
   */
  async dirRootEvidence(): Promise<{ rootDoId: string | null; traces: boolean }> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return { rootDoId: this.getMeta(ROOT_ID_META), traces: this.restoreTraces() };
  }

  /**
   * `global:main`'s root calls (catalog §4.5 rule 3, m2): each carries the root identity it remembers, and it remembers
   * the one each answer names (`dir_root_do_id`).
   */
  private async rootCall<T extends { ok: boolean; dirDoId?: string }>(call: (root: Shard, rootDoId: { rootDoId?: string }) => Promise<T>): Promise<T> {
    const known = this.getMeta(ROOT_ID_META);
    const r = await call(rootStub(this.env) as unknown as Shard, known ? { rootDoId: known } : {});
    if (r.ok && typeof r.dirDoId === "string" && r.dirDoId !== this.getMeta(ROOT_ID_META)) this.setMeta(ROOT_ID_META, r.dirDoId);
    return r;
  }

  /**
   * `global:main`'s own restore traces (F7): an outcome row of a restore, or an `undo:` bookmark one left behind. `applied`: without the
   * restores that never applied (outcome `failed`), which took no row.
   */
  private restoreTraces(applied = false): boolean {
    return (
      this.driver.exec(`SELECT 1 AS x FROM _ember_rt_meta WHERE k LIKE 'restore:%'${applied ? " AND json_extract(v, '$.stage') IS NOT 'failed'" : ""} LIMIT 1`).rows.length > 0 ||
      this.driver.exec("SELECT 1 AS x FROM _ember_bookmarks WHERE reason LIKE 'undo:%' LIMIT 1").rows.length > 0
    );
  }

  /**
   * RPC (admin `POST /shards/migration { start }`, to `global:main`; catalog §9.1 step 2): the migration's `start`.
   */
  async dirStart(a: { n: number; incarnation: string }): Promise<StartAnswer> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.start(a);
  }

  /**
   * RPC (admin `POST /shards/migration { copy }`, to `global:main`; catalog §9.2): one call of the CLI-driven copy of
   * the legacy table into the buckets.
   */
  async dirCopy(a: CopyArgs): Promise<CopyAnswer> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.copy(a);
  }

  /** RPC (admin `POST /shards/migration { open }`, to `global:main`; catalog §9.1 step 7). */
  async dirMigrateOpen(a: { incarnation: string; maxRowid: number; keepLegacy?: boolean }): Promise<OpenAnswer> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.open(a);
  }

  /** RPC (admin `POST /shards/migration { abort }`, to `global:main`; catalog §9.1 "Abort"). */
  async dirMigrateAbort(a: { incarnation: string; n: number; from?: number }): Promise<Awaited<ReturnType<LegacyCatalog["abort"]>>> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.abort(a);
  }

  /** RPC (admin `POST /shards/migration { dropLegacy }`, to `global:main`; catalog §9.2). */
  async dirDropLegacy(): Promise<ReturnType<LegacyCatalog["dropLegacy"]>> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.dropLegacy();
  }

  /** RPC (admin `GET /shards/migration/verify?side=legacy`, to `global:main`; catalog §9.1 step 6): read-only. */
  async dirVerifyLegacy(a: { after: number }): Promise<VerifyAnswer> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.verify(a);
  }

  /** RPC (admin `GET /shards/migration`, to `global:main`): the legacy table's highest rowid; writes nothing. */
  async dirMigrationStatus(): Promise<LegacyStatus> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    return this.legacy.status();
  }

  /**
   * Every other entry point is an app request (catalog §2.1): on a directory object it is refused (an alarm does
   * nothing there: no directory object arms one); on a deferred boot it runs the app boot first, once. The check is
   * one field read on the hot path.
   */
  static guardAppEntryPoints(names: readonly string[]): void {
    const proto = Shard.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of names) {
      const orig = proto[name];
      if (typeof orig !== "function") throw new Error(`guardAppEntryPoints: ${name} is not a method`);
      const guarded = function (this: Shard, ...args: unknown[]): unknown {
        return this.notApp ? this.enterApp(name).then((run) => (run ? orig.apply(this, args) : undefined)) : orig.apply(this, args);
      };
      Object.defineProperty(guarded, "name", { value: name });
      Object.defineProperty(Shard.prototype, name, { value: guarded, writable: true, configurable: true, enumerable: false });
    }
  }

  /**
   * The directory objects' executions (#218 slice 7a′1, catalog §7.1, §15 row 49): each directory RPC writes one point
   * (sampled like every execution, only with metrics on) tagged with the object's name, `_dir:<b>` or `_dir:root`, so
   * its shard kind is `_dir`, and kind `directory`; a refusal answer is an error with its code. An app shard's answer
   * to a misrouted directory call writes none. Readers leave `_dir` out of totals by default.
   */
  static recordDirectoryEntryPoints(names: readonly string[]): void {
    const proto = Shard.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of names) {
      // Once per method of this class, whatever wraps it later (the singleton scopes): a second call records nothing twice.
      if (Shard.directoryRecorded.has(name)) continue;
      Shard.directoryRecorded.add(name);
      const orig = proto[name];
      if (typeof orig !== "function") throw new Error(`recordDirectoryEntryPoints: ${name} is not a method`);
      const recorded = async function (this: Shard, ...args: unknown[]): Promise<unknown> {
        if (!metricsEnabled(this.env)) return orig.apply(this, args);
        const t0 = performance.now();
        let out: unknown;
        try {
          out = await orig.apply(this, args);
        } catch (e) {
          this.recordDirectory(name, t0, "Error");
          throw e;
        }
        const refused = out !== null && typeof out === "object" && (out as { ok?: unknown }).ok === false ? String((out as { code?: unknown }).code ?? "Error") : null;
        this.recordDirectory(name, t0, refused);
        return out;
      };
      Object.defineProperty(recorded, "name", { value: name });
      Object.defineProperty(Shard.prototype, name, { value: recorded, writable: true, configurable: true, enumerable: false });
    }
  }

  /** The methods `recordDirectoryEntryPoints` wrapped. */
  private static readonly directoryRecorded = new Set<string>();

  /** One directory execution's point (`recordDirectoryEntryPoints`), nothing on an app shard. */
  private recordDirectory(fn: string, t0: number, errorCode: string | null): void {
    const d = this.dir;
    if (!d) return;
    recordExecution(this.env, {
      fn: `_dir.${fn}`,
      kind: "directory",
      shard: dirRoleName(d.role),
      status: errorCode === null ? "ok" : "error",
      ...(errorCode === null ? {} : { errorCode }),
      durationMs: performance.now() - t0,
      timing: "wall",
    });
  }

  private async rootAlarm(root: DirRoot): Promise<void> {
    const raw = this.env as unknown as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : "unknown");
    let next: number | null = null;
    root.takeArmed();
    try {
      next = await root.alarm({ db: raw.EMBER_REGISTRY as Parameters<DirRoot["alarm"]>[0]["db"], project: str(raw.EMBER_PROJECT), env: str(raw.EMBER_ENV) });
    } catch (e) {
      console.error("ember: the directory root's alarm failed", e);
    }
    try {
      // After a decision (catalog §4.5): the owed losses, the occupancy rebuilds (a recorded `bump` loss's, slice 6a′),
      // the refinement, the identity in the registry and BB5's pull.
      const due = await root.duties();
      if (due !== null) next = next === null ? due : Math.min(next, due);
    } catch (e) {
      console.error("ember: the directory root's alarm duties failed", e);
      next = next ?? Date.now() + 60_000;
    }
    // A call that came in while this turn waited (a kind's first contact, a loss) armed the alarm for its own work: kept.
    const armed = root.takeArmed();
    if (next !== null) await this.ctx.storage.setAlarm(alarmTime(armed === null ? next : Math.min(next, armed)));
  }

  /**
   * A bucket's alarm: the availability watch's firing (slice 6a′: DD1, EE10), the next one while a watch runs; and the
   * aggregates' `shard_buckets` row once due (catalog §7.1, slice 7a′1).
   */
  private async bucketAlarm(bucket: DirBucket): Promise<void> {
    let next: number | null = null;
    const at = (t: number | null) => {
      if (t !== null) next = next === null ? t : Math.min(next, t);
    };
    try {
      at(bucket.fireWatch(dirNow(), dirWindowS(dirGenOf(this.env), bucket.b) * 1000));
    } catch (e) {
      console.error(`ember: bucket ${bucket.b}'s watch alarm failed`, e);
      at(Date.now() + 60_000);
    }
    const raw = this.env as unknown as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : "unknown");
    try {
      at(await bucket.flushAggregates({ db: raw.EMBER_REGISTRY as SentinelSink["db"], project: str(raw.EMBER_PROJECT), env: str(raw.EMBER_ENV) }, dirNow()));
    } catch (e) {
      console.error(`ember: bucket ${bucket.b}'s aggregates write failed`, e);
      at(Date.now() + 60_000);
    }
    if (next !== null) await this.ctx.storage.setAlarm(alarmTime(next));
  }

  /**
   * A turn that fails arms the next one itself: the platform drops an alarm that failed often enough. Only when that cannot
   * be saved either does the alarm fail, so that the platform repeats it.
   */
  private async indexBucketAlarm(bucket: IndexBucket): Promise<void> {
    try {
      bucket.work();
    } catch (e) {
      console.error(`ember: ${dirRoleText(bucket.role)} could not delete void entries`, e);
      await this.writeAlarm(Date.now() + 60_000);
    }
    const news = bucket.notice();
    if (!news) return;
    // Without an answer the next notice is due already.
    try {
      const main = singletonStub(this.env, "global", this.cfg.schema.manifest) as unknown as Shard;
      const r = await withTimeout(main.projNotice(news.args), PROJECTION_PULLER.timeoutMs, "global:main");
      if (r.ok) bucket.unfollowed(news.given.filter((x) => !r.follows.includes(x.proj)));
      else console.warn(`ember: ${dirRoleText(bucket.role)} has rows for global:main, which answers: ${r.message}`);
    } catch (e) {
      console.warn(`ember: ${dirRoleText(bucket.role)} has rows for global:main, and could not tell it: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The app side of `notApp`: whether to run the entry point (false: an alarm on a directory object). */
  private async enterApp(name: string): Promise<boolean> {
    if (this.dir) {
      // The root's alarm writes the registry sentinels it owes (catalog §7.3, K12) and runs the occupancy rebuilds; a
      // bucket's fires its availability watch (slice 6a′; without the flag it arms none, and one left is dropped).
      if (name === "alarm") {
        const t0 = performance.now();
        try {
          if (this.dir instanceof DirRoot) await this.rootAlarm(this.dir);
          else if (this.dir instanceof IndexBucket) await this.indexBucketAlarm(this.dir);
          else await this.bucketAlarm(this.dir);
        } catch (e) {
          // An alarm that throws is an error point, as a directory RPC's is (review A n3).
          if (metricsEnabled(this.env)) this.recordDirectory("alarm", t0, "Error");
          throw e;
        }
        if (metricsEnabled(this.env)) this.recordDirectory("alarm", t0, null);
        return false;
      }
      throw new EmberError<string>("DirectoryRole", `ember: an app request (${name}) reached ${this.dir.title}`);
    }
    this.appBooting ??= this.ctx.blockConcurrencyWhile(async () => {
      this.dirDeferred = false;
      await this.bootApp(null);
      this.notApp = false;
    });
    await this.appBooting;
    return true;
  }

  /**
   * RPC (admin `POST /api/_ember/replicas/resync`, source `global:main`): resync one target, or all (`null`). In the pull
   * layout (§8.4) with `{ all }` every target loads the next publish's snapshot whole, once (`targets: null`: not enumerable), and
   * `{ shard }` is not supported (F6).
   */
  async replicaResync(shard: string | null): Promise<{ ok: true; targets: number | null } | { ok: false; error: string }> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    if (!this.replicated.size) return { ok: false, error: "the schema has no .replicated() tables" };
    const pub = this.publisher;
    if (pub?.committed) {
      if (shard !== null) return { ok: false, error: "NotSupported: in the pull layout targets are not enumerable; resync { all: true } has each one load the whole snapshot at its next check" };
      const large = pub.resyncAll();
      if (large.length) return { ok: false, error: `above the pull layout's cap: the group${large.length > 1 ? "s" : ""} of ${large.map((t) => t.join(", ")).join("; of ")}. Nothing was done, since the shards could not load it: reduce it, or split its tables by \`to\`, and resync then` };
      this.armAlarm();
      return { ok: true, targets: null };
    }
    let targets: number;
    if (shard === null) targets = resyncAllTargets(this.driver, this.cfg.schema.manifest);
    else if (resyncTarget(this.driver, this.cfg.schema.manifest, shard)) targets = 1;
    else return { ok: false, error: `${shard} receives no .replicated() table` };
    this.bcastNew = true;
    this.nextBcastAt = undefined;
    this.armAlarm();
    return { ok: true, targets };
  }

  /**
   * `ember replicas migrate`'s pause (§11.3 step 3): inside a commit that logged a replicated change, refuse it while
   * `rep_paused` is set. The refusal is counted after the rollback (`refused`: commit attempts, a batch's retry included).
   */
  private refuseIfPaused(): void {
    if (this.pauseMaybe === false) return;
    this.pauseMaybe = this.driver.exec("SELECT 1 FROM _ember_bcast_meta WHERE k = 'rep_paused'").rows.length > 0;
    if (!this.pauseMaybe) return;
    queueMicrotask(() => {
      try {
        const p = readPause(this.driver);
        if (p) writePause(this.driver, { ...p, refused: p.refused + 1 });
      } catch (e) {
        console.error("ember: replicated tables: the pause's refusal count was not written", e);
      }
    });
    const retryAfterMs = (REPLICAS_TEST_FLAG ? replicasTest.pauseRetryMs : undefined) ?? PAUSE_RETRY_MS;
    throw new EmberError("Unavailable", "ember: replicated tables are paused for `ember replicas migrate` (a short planned pause): nothing was written, retry", { reason: "maintenance", retryAfterMs } satisfies UnavailableData);
  }

  /**
   * Whether `rep_paused` may be set (A-n1): undefined until read, true once the migration's pause wrote it, false once
   * a commit read it absent. Only this isolate sets the pause (`replicaMigration`), and a restore restarts the object,
   * so a `false` is never stale; a `true` the publisher's boot check cleared costs one read, which corrects it.
   */
  private pauseMaybe: boolean | undefined;

  /**
   * A scheduled or cron mutation job whose replicated write the pause refused (A-M1): nothing ran, so it goes back to
   * `pending` uncharged (`attempts` unchanged, as `deferMutationJobs`), due when the refusal said to retry.
   */
  private deferPausedJob(job: Record<string, unknown>, e: EmberError): void {
    const now = Date.now();
    const wait = (e.data as UnavailableData | undefined)?.retryAfterMs ?? PAUSE_RETRY_MS;
    this.driver.exec("UPDATE _jobs SET state = 'pending', run_at = ?, last_error = ?, updated_at = ? WHERE id = ?", now + wait, `${e.code}: ${e.message}`, now, job.id as number);
    this.jobChanged(job.job_id as string | null);
  }

  /** The pull layout's paged deletion of the push targets (§11.3 step 6, §7.2's pages of 10,000), one page per alarm. */
  private dropPushRows(): void {
    if (this.pushRowsLeft === false) return;
    this.driver.exec(`DELETE FROM _ember_bcast_targets WHERE rowid IN (SELECT rowid FROM _ember_bcast_targets LIMIT ${PUSH_ROWS_PAGE})`);
    this.pushRowsLeft = this.driver.exec("SELECT 1 FROM _ember_bcast_targets LIMIT 1").rows.length > 0;
  }

  /**
   * RPC (admin `/api/_ember/replicas/migration`, §11.3, D-73): `status`; `pause` (durable, idempotent); `resume` (commit
   * the layout, wait for a marked head in R2, then clear the pause; `lineage`: refused when the head's is another,
   * since the verify was of that one); `abort` (clear the pause, before a commit only); `verify` (step 5).
   */
  async replicaMigration(op: { status: true } | { pause: true } | { resume: true; lineage?: [number, string] } | { abort: true } | { verify: true }): Promise<{ ok: true; [k: string]: unknown } | { ok: false; code: string; message: string }> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    if (!this.replicated.size) return { ok: false, code: "no_replicated_tables", message: "the schema has no .replicated() tables" };
    ensureBroadcastTables(this.driver);
    const pub = this.publisher;
    // The boot check first (D-73): after a restore to before the commit, a marked head in R2 re-commits the layout, so
    // neither the status the CLI reads before an abort nor the abort itself sees "migrating" in its place.
    if (pub && !pub.isBooted) await pub.turn();
    const layout = pub?.committed ? "pull" : pub ? "migrating" : "push";
    const fail = (code: string, message: string) => ({ ok: false as const, code, message });
    // A boot check that could not read R2 leaves the layout unknown (a marked head may be there): only status answers (A-m2).
    const booted = !pub || pub.isBooted;
    if (!booted && !("status" in op)) return fail("not_booted", `global:main's boot check has not completed (${pub?.lastError ?? "R2 not read"}): the layout is unknown, retry`);
    if ("status" in op) {
      const m = this.cfg.schema.manifest;
      const sizes = replicatedTableSizes(this.driver, m);
      const groups = replicatedGroups(m).map((g) => ({ g: g.g, kinds: g.kinds, tables: g.tables, rows: g.tables.reduce((n, t) => n + sizes[t]!.rows, 0), bytes: g.tables.reduce((n, t) => n + sizes[t]!.bytes, 0) }));
      const targets = Number(this.driver.exec("SELECT COUNT(*) AS n FROM _ember_bcast_targets").rows[0]?.n ?? 0);
      return { ok: true, layout, booted, bound: !!(this.env as EmberEnv).EMBER_REPLICAS, paused: readPause(this.driver), verified: readVerified(this.driver), lineage: pub?.head?.tl ?? null, headSeq: pub?.head?.seq ?? null, seq: currentSeq(this.driver), targets, tables: sizes, groups, maxRows: pub?.cap.maxRows ?? GROUP_MAX_ROWS, maxBytes: GROUP_MAX_BYTES };
    }
    if ("pause" in op) {
      if (layout === "pull") return fail("layout_committed", "the pull layout is committed: there is nothing to migrate");
      const prev = readPause(this.driver);
      const p = prev ?? { at: Date.now(), refused: 0 };
      // A fresh pause drops the verified lineage of an earlier, aborted run (writes went on since it); a pause again
      // while paused keeps it, as it keeps the pause's own time.
      this.driver.transaction(() => {
        writePause(this.driver, p);
        if (!prev) writeVerified(this.driver, null);
      });
      this.pauseMaybe = true;
      return { ok: true, paused: p };
    }
    if ("abort" in op) {
      if (layout === "pull") return fail("layout_committed", "the pull layout is committed: a migration cannot be aborted after its commit (D-56)");
      const p = readPause(this.driver);
      this.driver.transaction(() => {
        writePause(this.driver, null);
        writeVerified(this.driver, null); // the run ended: its verify does not carry over to the next one
      });
      return { ok: true, paused: p, resumedAt: Date.now() };
    }
    if (!pub) return fail("not_bound", "global:main runs no publisher: deploy with EMBER_REPLICAS bound (ember replicas migrate's step 4) first");
    if ("verify" in op) {
      let v = await pub.verify();
      if (!v.ready) {
        await pub.turn();
        v = await pub.verify();
      }
      // The lineage a resume (or the boot, after a restore) may clear the pause on (Gitar on #370).
      if (v.ready && v.match) writeVerified(this.driver, v.lineage);
      this.armAlarm();
      return { ok: true, layout, ...v };
    }
    // The verified lineage is the one the last matching verify of this pause recorded (`rep_verified`: a fresh pause and
    // the abort delete it). The CLI's `lineage` only asserts it, never stands in for it: a CLI that crashed between a
    // pause again and saving its step resumes with the old run's lineage, and no verify covers the writes since (Gitar
    // on #370). None, or another one: refused, before the commit and after it alike.
    const rec = readVerified(this.driver);
    const want = op.lineage ?? rec;
    const unverified = (got: typeof rec) => fail("not_verified", got && want ? `the lineage to resume ${JSON.stringify(want)} is not the verified ${JSON.stringify(got)}: run POST /api/_ember/replicas/migration/verify again` : "no verified lineage is recorded for this pause: run POST /api/_ember/replicas/migration/verify first");
    if (!rec || !want || !sameTl(rec, want)) return unverified(rec);
    // The verify covers the rows only while replicated writes stay paused: a restore of global:main to before the pause
    // drops it, and writes since are in no verify. Refused before the commit: pause again, verify again, then resume.
    if (!pub.committed && !readPause(this.driver)) return fail("not_paused", "replicated writes are not paused (a restore of global:main to before the pause?): pause again, verify again, then resume");
    const lineageMoved = (head: typeof pub.head) => !(head && head.tl[0] === want[0] && head.tl[1] === want[1]);
    // After the commit the pause stays too: only a resume of a verified lineage clears it, and verify is answered in the
    // committed layout as before it (pause and abort are refused there), so the CLI verifies again and resumes (Mira).
    const moved = (head: typeof pub.head) => fail("lineage_changed", `the head's lineage is ${head ? JSON.stringify(head.tl) : "unknown"}, not the verified ${JSON.stringify(want)}${pub.committed ? " (the layout is committed: the pause stays until a resume of a verified lineage)" : ""}: verify again`);
    if (lineageMoved(pub.head)) return moved(pub.head);
    // D-73's order: the verified lineage recorded (by the verify, checked above), the commit, then a marked head in R2,
    // then the pause cleared.
    if (!pub.committed) pub.commitLayout();
    // Two turns at most: one the alarm began before the commit (`turn()` joins it) may still write an unmarked head.
    for (let k = 0; k < 2 && pub.head?.layout !== "pull"; k++) await pub.turn();
    this.armAlarm();
    if (pub.head?.layout !== "pull") return fail("not_published", `the layout is committed but no marked head is in R2 yet (${pub.lastError ?? "the turn did not publish"}): retry resume`);
    // A turn of the wait may have started a new lineage (a loss found, §5.3): the verify was of the old one (A-m3).
    if (lineageMoved(pub.head)) return moved(pub.head);
    // A verify the wait let in may have recorded another lineage: the pause is cleared only on the one recorded.
    const now = readVerified(this.driver);
    if (!sameTl(now, want)) return unverified(now);
    const p: RepPause | null = readPause(this.driver);
    writePause(this.driver, null);
    return { ok: true, layout: "pull", paused: p, resumedAt: Date.now(), lineage: pub.head.tl };
  }

  /** RPC (admin `GET /api/_ember/replicas`, source `global:main`): the log and the targets. */
  async replicaStatus(shard?: string): Promise<unknown> {
    this.setShardName(REPLICATED_SOURCE);
    this.assertNotAhead();
    if (!this.replicated.size) return { enabled: false, journal: 0, seq: 0, targets: [], next: null, outbox: { seq: 0, depth: 0, parked: 0, oldestAt: null }, maxAttempts: BROADCAST_MAX_ATTEMPTS };
    const status = broadcastStatus(this.driver, shard ? { target: shard } : {});
    const pub = this.publisher;
    // The pull layout keeps no target (§11.4 row 6): push rows still being deleted are not targets any more.
    return pub ? { ...status, ...(pub.committed ? { targets: [] } : {}), publish: pub.status() } : status;
  }

  /** `ember dev`: writes per replicated table in the last minute (the cost guard, replica.ts `replicatedWriteAdvice`). */
  private readonly replicatedWrites = new Map<string, number[]>();

  private replicatedAdvice(changes: RowChange[], now: number): void {
    const manifest = this.cfg.schema.manifest;
    let byKind: Record<string, number> | null = null;
    for (const c of changes) {
      if (!this.replicated.has(c.table)) continue;
      const times = (this.replicatedWrites.get(c.table) ?? []).filter((t) => t > now - 60_000);
      times.push(now);
      this.replicatedWrites.set(c.table, times);
      byKind ??= Object.fromEntries(this.driver.exec("SELECT kind, COUNT(*) AS n FROM _ember_shard_directory GROUP BY kind").rows.map((r) => [String(r.kind), Number(r.n)]));
      const targets = replicatedTargets(manifest, byKind).find((x) => x.table === c.table)?.targets ?? 0;
      const advice = replicatedWriteAdvice(c.table, times.length, targets);
      if (advice) this.advise(c.table, "replicated-writes", advice);
    }
  }

  /** One delivery turn of the broadcast log (alarm). One at a time. */
  private drainReplicated(): Promise<void> {
    if (this.bcastDraining) return this.bcastDraining;
    const run = (async () => {
      try {
        const manifest = this.cfg.schema.manifest;
        const { parked } = await drainBroadcast(this.driver, manifest, {
          deliver: async (target, args) => {
            if (REPLICAS_TEST_FLAG && replicasTest.pushRpcs !== undefined) replicasTest.pushRpcs++;
            const stub = shardStub(this.env, manifest, target) as unknown as Shard;
            const out = await stub.mutation(target, REPLICA_APPLY_FN, args, null, true);
            if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
            return out.value as ReplicaApplyResult;
          },
        });
        if (parked) {
          // Not awaited: this alarm turn and the next deliveries go on beside them.
          const rearm = () => {
            this.nextBcastAt = undefined;
            this.armAlarm();
          };
          this.ctx.waitUntil(parked.catch((e) => this.parts.fail("broadcast", e)).then(rearm));
        }
      } catch (e) {
        this.parts.fail("broadcast", e);
      } finally {
        this.bcastDraining = null;
        this.nextBcastAt = undefined;
      }
    })();
    this.bcastDraining = run;
    return run;
  }

  // ------------------------------------------------------------------ telemetry (metrics.ts)

  /** Row counters + clock before an engine call; `null` when no metrics output is configured. */
  private probe(): { t: number; r: number; w: number } | null {
    return metricsEnabled(this.env) ? { t: performance.now(), r: this.driver.rowsRead, w: this.driver.rowsWritten } : null;
  }

  /** `defineApp({ onError })`: tells the app's handler of an unhandled failure (on-error.ts), after the caller got it. */
  private reportError(kind: "query" | "mutation" | "job", fn: string, error: { code: string; message?: string; kind?: string }, thrown?: unknown): void {
    const onError = this.cfg.app?.onError;
    if (!onError) return;
    const done = reportFunctionError(onError, this.env as unknown as Record<string, unknown>, { fn, kind, shard: this.shardName, error, thrown });
    if (done) this.ctx.waitUntil(done);
  }

  private emit(p: { t: number; r: number; w: number } | null, kind: ExecutionKind, fn: string, error: { code: string } | null, bytesOut: (() => number) | undefined, timing: Timing, usage?: Usage): void {
    if (!p) return;
    recordExecution(this.env, {
      fn,
      kind,
      shard: this.shardName,
      status: error ? "error" : "ok",
      ...(error ? { errorCode: error.code } : {}),
      durationMs: performance.now() - p.t,
      rowsRead: this.driver.rowsRead - p.r,
      rowsWritten: this.driver.rowsWritten - p.w,
      ...usageMetrics(usage, error),
      ...(bytesOut ? { bytesOut } : {}),
      timing,
    });
  }

  /**
   * Mutation points (`timing: "commit"`): written once the batch is durable, so the duration is receipt → durable
   * commit (the DO clock advances on that storage I/O; the synchronous transaction alone would read 0 ms).
   */
  private emitAfterCommit(kind: ExecutionKind, all: Array<{ fn: string; at: number; error: { code: string } | null; rowsRead: number; rowsWritten: number; bytesOut?: () => number; usage?: Usage | undefined; singletons?: SingletonCounts | null }>): void {
    if (kind === "job") for (const it of all) if (it.error) this.reportError("job", it.fn, it.error);
    if (!all.length || !metricsEnabled(this.env)) return;
    // Singleton RPCs (singletons.ts): each queued mutation brings its own scope's; what the committing turn's scope
    // counted besides (a job's alarm turn) goes to its first point. Taken now: the points are written after the sync.
    const rest = takeSingletonCounts();
    if (rest) all[0] = { ...all[0]!, singletons: addSingletonCounts(all[0]!.singletons, rest) };
    // Sampled first: when every point is dropped, nothing waits for the commit (the object is not kept awake for it).
    const trace = this.env.EMBER_TRACE === "1";
    const items = all.map((it) => ({ it, sampled: sampleExecution(this.env, it.error !== null) })).filter((x) => x.sampled || trace);
    if (!items.length) return;
    const done = this.ctx.storage.sync().then(
      () => Date.now(),
      () => Date.now(),
    );
    this.ctx.waitUntil(
      done.then((end) => {
        for (const { it, sampled } of items) {
          recordExecution(this.env, {
            sampled,
            fn: it.fn,
            kind,
            shard: this.shardName,
            status: it.error ? "error" : "ok",
            ...(it.error ? { errorCode: it.error.code } : {}),
            durationMs: Math.max(0, end - it.at),
            rowsRead: it.rowsRead,
            rowsWritten: it.rowsWritten,
            ...usageMetrics(it.usage, it.error),
            ...(it.bytesOut ? { bytesOut: it.bytesOut } : {}),
            ...(it.singletons ? { singletons: it.singletons } : {}),
            takeScope: false,
            timing: "commit",
          });
        }
      }),
    );
  }

  /**
   * Whether this shard upserts its row into the registry's D1 `shards` table. Not in the `buckets` layout (catalog
   * §7.1, slice 7a′2: the #218 bound "D1 writes per hour ≤ N + kinds"): the bucket holds the row and its report, and
   * the bucket's hourly aggregate is the environment's only per-bucket D1 write. A `global` environment is unchanged.
   */
  private d1Catalog(): boolean {
    return !!this.env.EMBER_REGISTRY && this.bucketLayout() === null;
  }

  /** Upsert this shard into the registry catalog (after a migration, and hourly from maintenance). */
  private async reportCatalog(force: boolean): Promise<void> {
    if (!this.env.EMBER_REGISTRY) return;
    if (!this.d1Catalog()) {
      // The `buckets` layout: no D1 write. The last write is still persisted here (when it moved), which the bucket
      // report carries (`reportData`). A forced report stays owed (`catalog_due`, never cleared here): if the layout
      // goes back to `global` (`migrate --abort`) the shard reports then; nothing re-arms the tick for it meanwhile.
      if (this.lastWrite !== null && this.getMeta("last_write") !== String(this.lastWrite)) this.setMeta("last_write", String(this.lastWrite));
      if (force && this.getMeta("catalog_due") === null) this.setMeta("catalog_due", "1");
      return;
    }
    if (!this.shardName) {
      if (force) this.setMeta("catalog_due", "1");
      return;
    }
    const now = Date.now();
    const at = this.getMeta("catalog_at");
    if (!catalogDue(at === null ? null : Number(at), now, force || this.getMeta("catalog_due") !== null)) return;
    if (this.lastWrite !== null) this.setMeta("last_write", String(this.lastWrite));
    const lw = this.getMeta("last_write");
    const ok = await reportShard(this.env, {
      shard: this.shardName,
      schemaVersion: this.getMeta("schema_version"),
      dbSize: this.ctx.storage.sql.databaseSize,
      lastWrite: lw === null ? null : Number(lw),
    }, now);
    if (ok) {
      this.setMeta("catalog_at", String(now));
      this.deleteMeta("catalog_due");
    } else if (this.getMeta("catalog_due") === null) this.setMeta("catalog_due", "1"); // retried by the next tick
  }

  private async recordBookmark(reason: string): Promise<BookmarkRow | null> {
    try {
      // #217 c5c (B2): the auth inbox's marks before the bookmark (none at N = 1: nothing is read).
      const inbox = this.inboxMarksNow();
      const bookmark = await this.ctx.storage.getCurrentBookmark();
      const at = Date.now();
      const insert = () => this.driver.exec("INSERT INTO _ember_bookmarks(at, bookmark, reason) VALUES (?, ?, ?) RETURNING id", at, bookmark, reason).rows[0];
      const r = inbox
        ? this.driver.transaction(() => {
            inboxNoteBookmark(this.driver, bookmark, at, inbox);
            return insert();
          })
        : insert();
      return { id: Number(r?.id), at, bookmark, reason, ...(inbox ? { inbox } : {}) };
    } catch {
      // PITR may be unavailable (e.g. some local backends); bookmarks are best effort.
      return null;
    }
  }

  // ------------------------------------------------------------------ query cache
  //
  // An entry is one (fn, args) result, keyed by a scope (`Who`): `*` (shared) when its runs never read the identity, so
  // the value is every caller's; own when its last run read it, `i:<caller>`, or `t:<token>` when that run also read one
  // of the token's fields (its subscribers then hold that very token). A shared entry whose re-run reads the
  // identity (a data-dependent branch) is split back into own entries before anything is sent; an own entry whose
  // re-run no longer reads it becomes the shared one. Queries declared with `authorize` also have a gate per
  // (fn, args, identity): the check's outcome, with its own read set. A subscriber receives the entry's value only
  // while its gate passes; while it fails it holds the gate's error.

  /** Functions declared with `authorize` (functionInfo builds an object per call: cached per function). */
  private readonly authorizeOf = new Map<string, boolean>();

  private hasAuthorize(fn: string): boolean {
    let a = this.authorizeOf.get(fn);
    if (a === undefined) this.authorizeOf.set(fn, (a = this.engine.functionInfo(fn)?.authorize === true));
    return a;
  }

  private entryBase(fn: string, args: unknown): string {
    return `${fn}\u0000${argsKey(fn, args)}\u0000`;
  }

  /**
   * Functions that had a result by token (`t:`) on this instance: only for them is a token's id computed to look one up.
   * Never what decides who may share: that is each run's own `tokenRead`.
   */
  private readonly tokenReaders = new Set<string>();

  /** This caller's own entry (or gate) under `base`: the one of its identity, else of its token. A failing one last. */
  private ownOf<T extends { error: WireError | null }>(map: Map<string, T>, base: string, fn: string, identity: Identity | null): T | undefined {
    if (!map.size) return undefined;
    const own = map.get(`${base}i:${callerId(identity)}`);
    if ((own && !own.error) || !this.tokenReaders.has(fn)) return own;
    const token = map.get(`${base}t:${tokenId(identity)}`);
    return token && !token.error ? token : (own ?? token);
  }

  /** Sockets with a subscription that read their token, until their attachments say so (`Attachment.tok`). */
  private readonly tokenSids = new Set<string>();

  private markTokenSids(): void {
    for (const sid of this.tokenSids) {
      const ws = this.sockets.get(sid);
      const att = ws && this.attachmentOf(ws);
      // No room for it (an older runtime's attachment): a later renewal could not tell which values are the old token's.
      if (ws && att && !att.tok && !this.saveAttachment(ws, { ...att, tok: true })) this.closeSignedOut(ws, att);
    }
    this.tokenSids.clear();
  }

  /** The cached value for this caller, or undefined: own entry, else the shared one; either behind a passing check. */
  private cachedValue(fn: string, args: unknown, ctx: AuthCtx): { value: unknown; readSet: ReadSet | null; entry: QueryEntry } | undefined {
    const base = this.entryBase(fn, args);
    // A run the server started is not a signed-out caller, though neither has an identity: `fromAuth` checks no claim.
    const own = ctx.system ? undefined : this.ownOf(this.queries, base, fn, ctx.identity);
    const shared = this.queries.get(`${base}*`);
    const hit = own && this.shares(own) ? own : shared && this.shares(shared) ? shared : undefined;
    if (!hit) return undefined;
    if (this.hasAuthorize(fn)) {
      const gate = ctx.system ? undefined : this.ownOf(this.gates, `\u0002${base}`, fn, ctx.identity);
      // No live gate for this caller, or one that ran before a URL of the value was signed: run the check now (throws when it refuses).
      if (!gate || gate.error || (hit.urls && gate.at < signedFrom(hit.readSet))) this.engine.runQuery(fn, args, ctx, { phase: "authorize", cold: this.oldRows.reader });
    }
    return { value: hit.value, readSet: hit.readSet, entry: hit };
  }

  /**
   * Registers a subscriber of (fn, args) under `identity`: the entry it reads (run when missing or errored) and, for
   * a query with `authorize`, its gate.
   */
  private bind(sid: string, qid: Id, fn: string, args: unknown, identity: Identity | null): { entry: QueryEntry; gate: GateEntry | undefined } {
    const ctx: AuthCtx = { identity };
    let gate = this.hasAuthorize(fn) ? this.gateFor(fn, args, ctx) : undefined;
    let entry: QueryEntry;
    try {
      entry = this.entryFor(fn, args, ctx);
    } catch (e) {
      if (gate && !gate.subs.size) this.forgetGate(gate.key);
      throw e;
    }
    // The gate may be one that another subscription of this caller keeps open, and older than the URLs it would let through.
    if (gate && entry.urls && gate.at < signedFrom(entry.readSet)) {
      const out = this.delivery();
      const reopened = this.rerunGates([gate], out);
      this.deliverReopened(reopened, out);
      this.deliverFlush(out, this.version);
    }
    // A run that passes tells those who had an error, and a fault there closes them (`close`): with the last of them went
    // the entry, or the gate.
    if (this.queries.get(entry.key) !== entry) entry = this.entryFor(fn, args, ctx);
    if (gate && this.gates.get(gate.key) !== gate) gate = this.gateFor(fn, args, ctx);
    let m = this.subs.get(sid);
    if (!m) this.subs.set(sid, (m = new Map()));
    const qk = qidKey(qid);
    const sub: Sub = { sid, qid, qk, qidJson: stringify(qid), key: entry.key, ...(gate ? { gate: gate.key } : {}) };
    m.set(qk, sub);
    const s = `${sid}\n${qk}`;
    entry.subs.set(s, sub);
    gate?.subs.set(s, sub);
    if (byToken(entry.who) || (gate && byToken(gate.who))) this.tokenSids.add(sid);
    return { entry, gate };
  }

  /**
   * The subscriber registered now under `held`'s socket and qid (what `subs` holds, as every delivery reads it), or
   * undefined once it was detached.
   */
  private liveSub(held: Sub): Sub | undefined {
    return this.subs.get(held.sid)?.get(held.qk);
  }

  /** Whether somebody new may have the value of `entry`: not an error, nor one with a signed URL that is about to end (`signAgain` is on its way). */
  private shares(entry: QueryEntry): boolean {
    return !entry.error && !(entry.urls && entry.urls[2] <= Date.now());
  }

  /** The entry a caller reads: shared, else its own; one that is missing, or has nothing to share (`shares`), is run for it now. */
  private entryFor(fn: string, args: unknown, ctx: AuthCtx): QueryEntry {
    const base = this.entryBase(fn, args);
    const shared = this.queries.get(`${base}*`);
    if (shared && this.shares(shared)) return shared;
    const own = this.ownOf(this.queries, base, fn, ctx.identity);
    if (own && this.shares(own)) return own;
    const r = this.takePrefetched(fn, args, ctx) ?? this.run(fn, args, ctx);
    const out = this.delivery();
    // Whom the result is for is known only now, from what this run read (an errored entry is updated, and its
    // subscribers get the value).
    const who = whoOf(ctx.identity, r);
    // Those who are there get its URLs too: their access may have ended since they were asked, whoever this caller is.
    const there = [...(this.queries.get(base + who)?.subs.values() ?? []), ...(who === "*" && own ? own.subs.values() : [])];
    const reopened = signedFrom(r.readSet) ? this.rerunGates(this.gatesBefore(there, Date.now()), out) : [];
    const entry = this.queries.get(base + who) ?? this.newEntry(base, who, fn, args, who === "*" ? ANON : ctx);
    const before = snapshotOf(entry);
    this.store(entry, r);
    if (entry.subs.size && entry.json !== before.json) this.deliverChanged(out, entry, before);
    if (who === "*" && own) this.moveSubs(own, entry, snapshotOf(own), out);
    this.deliverReopened(reopened, out);
    this.deliverFlush(out, this.version);
    return entry;
  }

  /** HTTP query runs waiting for the `sub` that follows them (`Prefetched`), oldest first. */
  private readonly prefetched = new Map<string, Prefetched>();

  /**
   * With the id of the whole verified identity (`exp`/`iat` included): a run is handed only to a `sub` under the very
   * same token's identity, never to another session or claim set of the same subject.
   */
  private prefetchKey(fn: string, args: unknown, identity: Identity | null): string {
    return this.entryBase(fn, args) + tokenId(identity);
  }

  /**
   * A query for an HTTP caller whose subscription follows (`warm`): `authorize` (when declared) then the handler phase,
   * as the subscription runs them, and the handler's result kept for that `sub` (`takePrefetched`). Throws like
   * `engine.runQuery` (the caller's error).
   */
  private prefetchRun(fn: string, args: unknown, ctx: AuthCtx, track: IdentityTrack): { value: unknown; readSet: ReadSet; usage?: Usage } {
    const gated = this.hasAuthorize(fn);
    if (gated) this.engine.runQuery(fn, args, ctx, { phase: "authorize", cold: this.oldRows.reader });
    const touched = new Set<string>();
    const r = this.engine.runQuery(fn, args, ctx, { touched, identity: track, ...(gated ? { phase: "handler" as const } : {}), nested: this.nestedMemo(), cold: this.oldRows.reader });
    // Only what a later commit can be checked against (`logged`). A file that changes ends the memo generation.
    if (this.logged(r.readSet)) {
      const now = Date.now();
      for (const [k, p] of this.prefetched) {
        if (this.prefetched.size < PREFETCH_MAX && now - p.at <= PREFETCH_TTL_MS) break;
        this.prefetched.delete(k);
      }
      const key = this.prefetchKey(fn, args, ctx.identity);
      this.prefetched.delete(key);
      this.prefetched.set(key, { value: r.value, readSet: r.readSet, touched, track, version: this.version, epoch: this.epoch, gen: this.memoGen, at: now });
    }
    return r;
  }

  /**
   * The run an HTTP query of this caller left (`prefetchRun`), once, if it is still current: same epoch and memo
   * generation, under `PREFETCH_TTL_MS` old, no signed URL in it is about to end, and nothing it read changed since its version (the change
   * log covers them all). Undefined otherwise (the `sub` runs the query).
   */
  private takePrefetched(fn: string, args: unknown, ctx: AuthCtx): RunOutcome | undefined {
    if (!this.prefetched.size || ctx.system) return undefined;
    const key = this.prefetchKey(fn, args, ctx.identity);
    const p = this.prefetched.get(key);
    if (!p) return undefined;
    this.prefetched.delete(key);
    if (p.epoch !== this.epoch || p.gen !== this.memoGen || Date.now() - p.at > PREFETCH_TTL_MS || p.version > this.version) return undefined;
    if (p.readSet.some((e) => e.signed && e.signed.due <= Date.now())) return undefined;
    if (p.version !== this.version) {
      const changes = this.changesSince(p.version);
      if (changes === null || (changes.length && this.engine.matches(p.readSet, changes))) return undefined;
    }
    let parts: EncodedValue;
    try {
      parts = encodeParts(p.value);
    } catch {
      return undefined; // (it cannot be encoded: the `sub` runs it, and is told why)
    }
    this.stats.prefetchHits++;
    const { json, docs, fields } = parts;
    return { value: p.value, json, docs, fields, readSet: p.readSet, error: null, touched: p.touched, identityRead: p.track.read, tokenRead: p.track.token === true };
  }

  private newEntry(base: string, who: Who, fn: string, args: unknown, ctx: AuthCtx): QueryEntry {
    const key = base + who;
    if (byToken(who)) this.tokenReaders.add(fn);
    const entry: QueryEntry = { key, who, fn, args, ctx, value: undefined, json: "", docs: null, fields: null, readSet: null, error: null, subs: new Map() };
    this.queries.set(key, entry);
    return entry;
  }

  /** Nested query results shared by every run at one shard version (`NestedQueryMemo`); `memoGen`: dropped early. */
  private memoState: { version: number; gen: number; memo: NestedQueryMemo } | null = null;
  private memoGen = 0;

  private nestedMemo(): NestedQueryMemo {
    const m = this.memoState;
    if (m && m.version === this.version && m.gen === this.memoGen) return m.memo;
    const memo = new NestedQueryMemo();
    this.memoState = { version: this.version, gen: this.memoGen, memo };
    return memo;
  }

  /**
   * One run of (fn, args) as `ctx` (the handler phase for a query with `authorize`), without touching any entry. It throws `ColdMiss`: who
   * wanted the result waits for the file (`shelve`).
   */
  private run(fn: string, args: unknown, ctx: AuthCtx): RunOutcome {
    const touched = new Set<string>();
    const track: IdentityTrack = { read: false };
    const p = this.probe();
    const phase = this.hasAuthorize(fn) ? { phase: "handler" as const } : {};
    const profile = this.devPerf ? newQueryProfile() : undefined;
    const read0 = this.driver.rowsRead;
    const nested = this.nestedMemo();
    const hits0 = nested.hits;
    let out: RunOutcome;
    let usage: Usage | undefined;
    try {
      const r = this.engine.runQuery(fn, args, ctx, { touched, identity: track, ...phase, ...(profile ? { profile } : {}), nested, cold: this.oldRows.reader });
      const { json, docs, fields } = encodedAnswer(fn, r.value);
      this.emit(p, "subscription", fn, null, () => json.length, "none", r.usage);
      if ("usage" in r) usage = r.usage;
      this.limitAdvice(fn, usage);
      out = { value: r.value, json, docs, fields, readSet: r.readSet, error: null, touched, identityRead: track.read, tokenRead: track.token === true };
    } catch (e) {
      if (e instanceof ColdMiss) throw e;
      const error = sendableError(errInfo(e, "Error"), fn);
      this.emit(p, "subscription", fn, error, undefined, "none");
      out = { value: undefined, json: `\u0000error:${stringify(error)}`, docs: null, fields: null, readSet: null, error, touched, identityRead: track.read, tokenRead: track.token === true };
    }
    if (track.read) this.stats.identityRuns++;
    this.stats.nestedReused += nested.hits - hits0;
    if (profile) {
      out.perf = { read: this.driver.rowsRead - read0, returned: returnedOf(out.value), profile };
      this.perfAdvice(fn, out.perf, track.read, usage);
    }
    return out;
  }

  // ------------------------------------------------------------------ `ember dev` feedback (EMBER_DEV_PERF)

  /** Set by `ember dev`: per-commit re-run summaries and performance advice on the console. */
  private get devPerf(): boolean {
    return this.env.EMBER_DEV_PERF === "1";
  }
  /** Re-run counters for the dashboard's reactivity screen (reactivity.ts). */
  private readonly rx = new ReactivityLog();
  /** Advice already given, per `${fn}\0${kind}` (once per object instance). */
  private readonly advised = new Set<string>();

  private advise(fn: string, kind: string, message: string): void {
    const k = `${fn}\u0000${kind}`;
    if (this.advised.has(k)) return;
    this.advised.add(k);
    console.warn(`ember perf: ${fn}: ${message}`);
  }

  private perfAdvice(fn: string, perf: NonNullable<RunOutcome["perf"]>, identityRead: boolean, usage?: Usage): void {
    // The same rules the dashboard's reactivity screen shows (reactivity.ts).
    for (const a of queryAdvice(perf, identityRead, usage)) this.advise(fn, a.counter ? `limits:${a.counter}` : a.kind, a.message);
  }

  /** `ember dev`: a mutation (or job) that used 70% of a limit (the same text as the dashboard's). */
  private limitAdvice(fn: string, usage: Usage | undefined): void {
    if (!usage || !this.devPerf) return;
    for (const a of limitWarnings(usageFractions(usage))) this.advise(fn, `limits:${a.counter}`, a.message);
  }

  /** Per table with `v.blob()` bodies, what `ember dev` printed last. */
  private readonly blobLines = new Map<string, string>();
  private blobTimer: ReturnType<typeof setTimeout> | null = null;

  /** `ember dev`: a line for each table whose bodies are not as they were, once the writes and the copy have settled a little. */
  private blobNews(): void {
    if (!this.devPerf || this.blobTimer) return;
    this.blobTimer = setTimeout(() => {
      this.blobTimer = null;
      if (this.readOnlyStop) return;
      const seen = new Set<string>();
      const { tables, atLeast } = this.bodies.usage();
      for (const t of tables) {
        seen.add(t.table);
        const line = `${atLeast ? "at least " : ""}${t.bodies} ${t.bodies === 1 ? "body" : "bodies"}, ${bytesText(t.bytes)}${t.hereBodies ? ` (${t.hereBodies} in the shard, ${bytesText(t.hereBytes)})` : t.bodies ? " (all in R2)" : ""}${t.goneBodies ? `; ${t.goneBodies} deleted, ${bytesText(t.goneBytes)}, kept for a restore` : ""}`;
        if (this.blobLines.get(t.table) === line) continue;
        this.blobLines.set(t.table, line);
        console.log(`ember blobs: ${this.shardName} ${t.table}: ${line}; the shard has ${bytesText(this.ctx.storage.sql.databaseSize)}`);
      }
      for (const [table] of this.blobLines) {
        if (seen.has(table)) continue;
        this.blobLines.delete(table);
        console.log(`ember blobs: ${this.shardName} ${table}: no body left`);
      }
    }, 1000);
  }

  /** What waits for its copy to R2; null in a shard that never had a body. */
  private blobWaiting(): (BlobWaiting & { lastError: string | null }) | null {
    const w = this.bodies.backlogNow();
    return w && { ...w, lastError: this.blobs.lastError };
  }
  /** Only over half of what may wait. The rows are read only when what is known does not say that it is less. */
  private blobBacklogHigh(): { blobBacklog?: BlobWaiting & { lastError: string | null } } {
    const { blobBacklog, blobBacklogBytes = BLOB_BACKLOG_BYTES } = this.storageOpts;
    if ((blobBacklog?.bytes ?? Infinity) * 2 <= blobBacklogBytes || !this.bodies.isWaiting()) return {};
    const w = this.blobWaiting();
    return w && w.bytes * 2 > w.limit ? { blobBacklog: w } : {};
  }

  /** One console line per commit that re-ran queries: which entries, their cost, and the change that hit each. */
  private perfSummary(version: number, lines: Array<{ entry: QueryEntry; perf: RunOutcome["perf"] | undefined; hit: string | undefined; changed: boolean }>, ms: number, reused = 0): void {
    if (!lines.length) return;
    const shown = lines.slice(0, 6).map(({ entry, perf, hit, changed }) => {
      const args = stableStringify(entry.args);
      const scope = entry.who === "*" ? `shared by ${entry.subs.size}` : `per user (${entry.subs.size})`;
      const cost = perf ? ` read ${perf.read}/returned ${perf.returned}` : "";
      return `  ${entry.fn}(${args.length > 60 ? `${args.slice(0, 57)}...` : args}) ${scope}${cost}${changed ? "" : " unchanged"}${hit ? ` <- ${hit}` : ""}`;
    });
    if (lines.length > 6) shown.push(`  ... and ${lines.length - 6} more`);
    const nested = reused ? ` (a shared ctx.runQuery reused ${reused}×)` : "";
    console.log(`ember perf: v${version} re-ran ${lines.length} quer${lines.length === 1 ? "y" : "ies"} in ${ms.toFixed(1)} ms${nested}\n${shown.join("\n")}`);
  }

  /** The first change of a commit that falls in `entry`'s read set (`table id (index)`), for the summary. */
  private hitOf(entry: QueryEntry, changes: RowChange[] | undefined): string | undefined {
    if (!changes || !entry.readSet) return undefined;
    for (const c of changes) {
      if (!this.engine.matches(entry.readSet, [c])) continue;
      const op = !c.before ? "insert" : !c.after ? "delete" : "update";
      const idx = entry.readSet.find((e) => e.table === c.table)?.index;
      return `${op} ${c.table} ${c.id}${idx ? ` (${idx})` : ""}`;
    }
    return undefined;
  }

  /** Puts a run into `entry` and (re)registers it in the read-set index. */
  private store(entry: QueryEntry, r: RunOutcome): void {
    try {
      this.fill(entry, r);
    } catch (e) {
      // Half filled, and with nobody to close it for: the next one to ask would get it as it is (#804).
      if (!entry.subs.size) this.forget(entry.key);
      throw e;
    }
  }

  private fill(entry: QueryEntry, r: RunOutcome): void {
    if (this.unbumpedPass && r.json !== entry.json) entry.unbumpedAt = this.version;
    let known = this.knownTables.get(entry.fn);
    if (!known) this.knownTables.set(entry.fn, (known = new Set()));
    entry.value = r.value;
    entry.json = r.json;
    entry.docs = r.docs;
    entry.fields = r.fields;
    entry.readSet = r.readSet;
    // A new read set (a debounced re-run moves none of the versions): its resume answers are recomputed.
    this.resumeMemo.byEntry.delete(entry);
    entry.error = r.error;
    entry.urls = r.readSet ? urlTimesOf(r.readSet) : undefined;
    if (r.readSet) {
      for (const e of r.readSet) known.add(e.table);
      this.index.set(entry.key, r.readSet);
    } else {
      // No read set: re-run only on commits touching tables this function is known to read (what this run opened
      // before failing, plus what any earlier run of it read). Failing before any read = only re-sub / index-ready.
      this.index.set(entry.key, null, [...r.touched, ...known]);
    }
    for (const t of r.touched) known.add(t);
  }

  /** The gate of (fn, args) for `ctx`: run when missing or failing (a new subscriber re-checks). */
  private gateFor(fn: string, args: unknown, ctx: AuthCtx): GateEntry {
    const base = `\u0002${this.entryBase(fn, args)}`;
    const own = this.ownOf(this.gates, base, fn, ctx.identity);
    if (own && !own.error) return own;
    const r = this.check(fn, args, ctx);
    const gate = this.gateOf(base, whoOf(ctx.identity, r), fn, args, ctx);
    this.storeCheck(gate, r);
    return gate;
  }

  private gateOf(base: string, who: Who, fn: string, args: unknown, ctx: AuthCtx): GateEntry {
    const key = base + who;
    let gate = this.gates.get(key);
    if (!gate) this.gates.set(key, (gate = { key, who, fn, args, ctx, error: null, at: 0, subs: new Map() }));
    if (byToken(who)) this.tokenReaders.add(fn);
    return gate;
  }

  /** One run of the check of (fn, args) as `ctx`, without touching any gate. Its result is always the caller's own. */
  private check(fn: string, args: unknown, ctx: AuthCtx): CheckOutcome {
    const touched = new Set<string>();
    const readSet: ReadSet = [];
    const track: IdentityTrack = { read: false };
    let error: WireError | null = null;
    this.stats.gateRuns++;
    try {
      this.engine.runQuery(fn, args, ctx, { touched, identity: track, phase: "authorize", readSet, nested: this.nestedMemo(), cold: this.oldRows.reader });
    } catch (e) {
      if (e instanceof ColdMiss) throw e;
      error = errInfo(e, "Error");
      // Its data may carry the identity: it is read when it is encoded.
      readWhole(error.data, track);
      error = sendableError(error, fn);
    }
    return { error, readSet, touched, identityRead: true, tokenRead: track.token === true };
  }

  /**
   * A check's outcome on its gate, and its read set in the index. A refusal the app's code threw (an application error,
   * or `Unauthenticated` from `ctx.auth.require()`) keeps the reads made before it: they decided it, and user code never
   * throws in the middle of a scan. Any other failure falls back to the tables it read, as for a failing query.
   */
  private storeCheck(gate: GateEntry, { error, readSet, touched }: CheckOutcome): void {
    const knownKey = `\u0002${gate.fn}`;
    let known = this.knownTables.get(knownKey);
    if (!known) this.knownTables.set(knownKey, (known = new Set()));
    gate.error = error;
    gate.at = Date.now();
    if (!error) for (const e of readSet) known.add(e.table);
    if (!error || error.kind === "app" || error.code === "Unauthenticated") this.index.set(gate.key, readSet);
    else this.index.set(gate.key, null, [...touched, ...known]);
    for (const t of touched) known.add(t);
  }

  /**
   * Who re-runs an entry or a gate: the identity that one of its subscribers has now, not that of the first one, which
   * may be gone or have another token since. It is any of them: a re-run that reads the token's fields is not shared
   * (`split`, `splitGate`), so nobody gets what it made of another's.
   */
  private rerunCtx(e: { who: Who; ctx: AuthCtx; subs: Map<string, Sub> }): AuthCtx {
    if (e.who === "*" || byToken(e.who)) return e.ctx;
    for (const held of e.subs.values()) {
      const identity = this.attachments.get(held.sid)?.identity;
      if (identity && !isExpired(identity) && reads(e.who, identity)) return (e.ctx = { identity });
    }
    return e.ctx;
  }

  private forgetGate(key: string): void {
    this.gates.delete(key);
    this.index.delete(key);
  }

  /** Re-runs a gate after a commit: its subscribers whose check now refuses get the error, the admitted ones are `reopened`. */
  private rerunGate(gate: GateEntry, out: Delivery, reopened: Array<[string, Sub]>, done: Set<GateEntry>): void {
    const ctx = this.rerunCtx(gate);
    const was = gate.error;
    const r = this.check(gate.fn, gate.args, ctx);
    const tell = (g: GateEntry, subs: Iterable<[string, Sub]>, before: WireError | null) => {
      if (!g.error) {
        if (before) reopened.push(...subs);
      } else if (!before || before.code !== g.error.code || before.message !== g.error.message) for (const [, held] of subs) this.deliverError(held, g.error);
    };
    const base = `\u0002${this.entryBase(gate.fn, gate.args)}`;
    if (!r.tokenRead || byToken(gate.who)) {
      if (!r.tokenRead && byToken(gate.who)) this.rekeyGate(gate, base + whoOf(ctx.identity, r), whoOf(ctx.identity, r));
      this.storeCheck(gate, r);
      return tell(gate, gate.subs, was);
    }
    // It reads a field of the token now: each token has its own check.
    const groups = this.groupSubs(gate.subs, "t");
    this.forgetGate(gate.key);
    for (const [who, g] of groups) {
      const own = this.gateOf(base, who, gate.fn, gate.args, { identity: g.identity });
      const before = own.error;
      const held = [...own.subs];
      this.storeCheck(own, reads(who, ctx.identity) ? r : this.check(gate.fn, gate.args, own.ctx));
      done.add(own);
      for (const [s, sub] of g.subs) {
        own.subs.set(s, sub);
        sub.gate = own.key;
        this.tokenSids.add(sub.sid);
      }
      tell(own, held, before);
      tell(own, g.subs, was);
    }
  }

  /** A check that no longer reads the token's fields serves its caller again, whatever the token (unless one does already). */
  private rekeyGate(gate: GateEntry, key: string, who: Who): void {
    if (this.gates.has(key)) return;
    this.forgetGate(gate.key);
    gate.key = key;
    gate.who = who;
    this.gates.set(key, gate);
    for (const held of gate.subs.values()) {
      const sub = this.liveSub(held);
      if (sub) sub.gate = key;
    }
  }

  /** Live subscribers by the identity their socket has now: by caller (`i`) or by token (`t`). */
  private groupSubs(subs: Map<string, Sub>, by: "i" | "t"): Map<Who, { identity: Identity | null; subs: Array<[string, Sub]> }> {
    const groups = new Map<Who, { identity: Identity | null; subs: Array<[string, Sub]> }>();
    for (const [s, held] of subs) {
      const sub = this.liveSub(held);
      if (!sub) continue;
      const identity = this.attachments.get(held.sid)?.identity ?? null;
      const who = whoOf(identity, { identityRead: true, tokenRead: by === "t" });
      let g = groups.get(who);
      if (!g) groups.set(who, (g = { identity, subs: [] }));
      g.subs.push([s, sub]);
    }
    return groups;
  }

  /** Moves every subscriber of `from` (holding `before`) to `to`, delivering `to`'s value; `from` is forgotten. */
  private moveSubs(from: QueryEntry, to: QueryEntry, before: EntrySnapshot, out: Delivery): void {
    for (const [s, held] of from.subs) {
      const sub = this.liveSub(held);
      if (!sub) continue;
      sub.key = to.key;
      to.subs.set(s, sub);
      if (!out.skip.has(s)) this.deliverOne(out, sub, to, before);
    }
    from.subs.clear();
    this.forget(from.key);
  }

  /**
   * An entry whose re-run read more of the caller than who shares it: a shared one that read the identity, or one of a
   * caller that read a field of its token. Its value is no longer all its subscribers': each moves to the own entry of
   * its identity (of its token, when the run made for that identity reads one), run now (an existing one too, so the moved
   * subscribers and its own share one fresh value), and gets that value as a change from the one it held.
   * `ask`: runs the checks of those who get a run's value again, when they are older than its URLs (`gatesBefore`): only that run says what it signed.
   * Returns how many of the per-user runs changed the value their subscribers had (the reactivity report).
   */
  private split(entry: QueryEntry, before: EntrySnapshot, out: Delivery, done: Set<QueryEntry>, r: RunOutcome, ask: (subs: Iterable<Sub>, run: RunOutcome) => void): number {
    this.stats.splits++;
    let changed = 0;
    const base = this.entryBase(entry.fn, entry.args);
    this.forget(entry.key);
    type Held = { subs: Array<[string, Sub]>; before: EntrySnapshot };
    /** The group's subscribers read `who`'s entry, whose fresh run is `run`. */
    const place = (who: Who, identity: Identity | null, held: Held[], run: RunOutcome) => {
      ask([...(this.queries.get(base + who)?.subs.values() ?? []), ...held.flatMap((h) => h.subs.map(([, sub]) => sub))], run);
      const own = this.queries.get(base + who) ?? this.newEntry(base, who, entry.fn, entry.args, { identity });
      const ownBefore = own.subs.size ? snapshotOf(own) : null;
      // Its own entry even if this run read less (the next re-run promotes it).
      this.store(own, run);
      const differs = own.json !== (ownBefore ?? held[0]!.before).json;
      this.rx.ran(own, differs);
      if (differs) changed++;
      done.add(own);
      // Not to those of an entry that had this value already: it may have run, and told them, in this same pass.
      if (ownBefore && differs) this.deliverChanged(out, own, ownBefore);
      for (const h of held) {
        for (const [s, sub] of h.subs) {
          if (this.dormant.has(s)) continue; // (its check failed by a fault, and closed it)
          sub.key = own.key;
          own.subs.set(s, sub);
          if (byToken(who)) this.tokenSids.add(sub.sid);
          // One reopened by its gate in this pass gets the full value at the end of it, once.
          if (!out.skip.has(s)) this.deliverOne(out, sub, own, h.before);
        }
      }
      if (!own.subs.size) this.forget(own.key); // (all of them were closed)
    };
    /** Subscribers of one caller, whose run as `as` read a field of the token: one run per token. */
    const byTokens = (held: Held[], as: Identity | null, run: RunOutcome) => {
      const tokens = new Map<Who, { identity: Identity | null; held: Held[] }>();
      for (const h of held) {
        for (const [who, g] of this.groupSubs(new Map(h.subs), "t")) {
          const t = tokens.get(who);
          if (t) t.held.push({ subs: g.subs, before: h.before });
          else tokens.set(who, { identity: g.identity, held: [{ subs: g.subs, before: h.before }] });
        }
      }
      for (const [who, t] of tokens) place(who, t.identity, t.held, reads(who, as) ? run : this.run(entry.fn, entry.args, { identity: t.identity }));
    };
    // (`entry.subs` stays as it is, with those added below: when a run here throws, `rerunPass` closes who has no entry.)
    const { subs } = entry;
    if (entry.who !== "*") {
      byTokens([{ subs: [...subs], before }], entry.ctx.identity, r);
      return changed;
    }
    for (const [who, g] of this.groupSubs(subs, "i")) {
      const run = this.run(entry.fn, entry.args, { identity: g.identity });
      const held: Held[] = [{ subs: g.subs, before }];
      if (!run.tokenRead) {
        place(who, g.identity, held, run);
        continue;
      }
      // The caller's entry, if there is one, would read it too: its subscribers are split with these.
      const own = this.queries.get(base + who);
      if (own) {
        held.push({ subs: [...own.subs], before: snapshotOf(own) });
        for (const [s, sub] of own.subs) subs.set(s, sub);
        own.subs.clear();
        this.forget(own.key);
      }
      byTokens(held, g.identity, run);
    }
    return changed;
  }

  /** An own entry whose run read less of the caller than who has it serves everyone who may read it now (when nothing does). */
  private promote(entry: QueryEntry, who: Who): void {
    const key = this.entryBase(entry.fn, entry.args) + who;
    if (this.queries.has(key)) return;
    this.queries.delete(entry.key);
    this.index.delete(entry.key);
    this.debounced.delete(entry.key);
    entry.key = key;
    entry.who = who;
    if (who === "*") entry.ctx = ANON;
    this.queries.set(key, entry);
    if (entry.readSet) this.index.set(key, entry.readSet);
    else this.index.set(key, null, this.knownTables.get(entry.fn) ?? []);
    for (const held of entry.subs.values()) {
      const sub = this.liveSub(held);
      if (sub) sub.key = key;
    }
  }

  private detach(sid: string, qid: Id): boolean {
    const m = this.subs.get(sid);
    const qk = qidKey(qid);
    const sub = m?.get(qk);
    if (!m || !sub) return false;
    m.delete(qk);
    if (!m.size) this.subs.delete(sid);
    if (this.urls.get(sid)) this.urlsMoved(sid);
    const s = `${sid}\n${qk}`;
    const waited = this.dormant.get(s);
    if (waited) {
      this.dormant.delete(s);
      if (waited.cold) this.lagged = this.version;
      return true;
    }
    const entry = this.queries.get(sub.key);
    if (entry) {
      entry.subs.delete(s);
      if (!entry.subs.size) this.forget(entry.key);
    }
    const gate = sub.gate ? this.gates.get(sub.gate) : undefined;
    if (gate) {
      gate.subs.delete(s);
      if (!gate.subs.size) this.forgetGate(gate.key);
    }
    return true;
  }

  private forget(key: string): void {
    this.queries.delete(key);
    this.index.delete(key);
    this.debounced.delete(key);
  }

  /** `held`: the times in its attachment, for one that this instance never had, since its close woke the shard. */
  private dropSocket(sid: string, held: UrlTimes | undefined = this.urls.get(sid)): void {
    // `tableSubs` mirrors the socket's `_ember_subs` rows (rebuilt from them at boot): none, no DELETE.
    const hadRows = this.tableSubs.has(sid);
    for (const sub of [...(this.subs.get(sid)?.values() ?? [])]) this.detach(sid, sub.qid);
    this.dropDenied(sid);
    this.sockets.delete(sid);
    this.attachments.delete(sid);
    this.ackedSockets.delete(sid);
    this.expiredNotified.delete(sid);
    this.chains.delete(sid);
    this.tableSubs.delete(sid);
    // Out of its channels: the other members are told.
    this.eph.drop(sid);
    // A shard that only reads (`readOnlyStop`) rebuilt no subscription: nothing of this socket is in `_ember_subs`.
    if (!this.readOnlyStop && hadRows) this.driver.exec("DELETE FROM _ember_subs WHERE sock = ?", sid);
    this.urls.set(sid, undefined);
    // D-55: the last live subscription to replicated data gone (closed, broken or cut by the server), the pull alarm
    // goes with it (review A6). So does the one for the signed URLs that it alone held.
    if (this.pullerMemo || (held && (this.urls.due() ?? Infinity) > held[2])) this.armAlarm();
  }

  /**
   * Re-run the queries whose read sets `changes` may affect (read-set index, exact matches) and send one `patch`
   * per socket, listing that socket's mutations included in `version`. Loose matches (a write to a searched table
   * that cannot change the result set, only its bm25 order) are debounced. `force` re-runs only errored entries
   * and failing gates (e.g. a staged index became ready).
   */
  private publish(version: number, changes: RowChange[], mids?: Map<string, Id[]>, force = false): void {
    if (!changes.length && !force) return;
    // The commit's changes, as `changesSince` would parse them from the change log: a resume needs no read for them.
    if (changes.length && version === this.version) this.rememberChanges(version, changes);
    // Something changed without a commit (an index became ready): nested results are not reused across it.
    if (force) this.memoGen++;
    let stale: QueryEntry[];
    let gates: GateEntry[];
    if (force) {
      stale = [...this.queries.values()].filter((e) => e.error !== null);
      gates = [...this.gates.values()].filter((g) => g.error !== null);
    } else {
      const { exact, loose } = this.index.match(changes);
      stale = [];
      gates = [];
      for (const k of exact) {
        if (k.charCodeAt(0) === 2) {
          const g = this.gates.get(k);
          if (g) gates.push(g);
          else this.index.delete(k);
          continue;
        }
        const e = this.queries.get(k);
        if (e) stale.push(e);
        else this.index.delete(k);
      }
      if (loose.size) this.debounce(loose);
    }
    this.rerun(stale, version, mids, "reruns", gates, this.devPerf ? changes : undefined, force);
  }

  /** Set while a re-run changes values without a new shard version (debounced, forced): see `QueryEntry.unbumpedAt`. */
  private unbumpedPass = false;

  /**
   * Whether a value held "as of" `version` can be confirmed by the change log alone: not when the query reads an
   * index kind whose results move without commits (search rank, external vector/AI indexes), nor when the entry's
   * value changed without a commit at or after that version.
   */
  private resumable(readSet: ReadSet, version: number, entry: QueryEntry | undefined): boolean {
    if (entry?.unbumpedAt !== undefined && version <= entry.unbumpedAt) return false;
    // Nor when it holds a signed URL: that may have ended while the client was away, and its version does not say when it was signed (#1155).
    if (!this.logged(readSet) || readSet.some((e) => e.signed !== undefined)) return false;
    // What became of a file is not in the change log: `fileChanges` says from which version on its answers are those of now.
    return !readSet.some((e) => e.table === FILES_TABLE) || version > this.fileChanges.last();
  }

  /** Whether the change log (and `fileChanges`) tell when what this read set covers changed. Job state (`ctx.scheduler.get/list`) is in neither. */
  private logged(readSet: ReadSet): boolean {
    return readSet.every((e) => e.kind === "db" && e.table !== JOBS_TABLE);
  }

  /** Re-runs `gates` then `entries`, and sends the changed values (and `mids`) as one patch per socket. */
  private rerun(entries: QueryEntry[], version: number, mids?: Map<string, Id[]>, why: Rerun = "reruns", gates: GateEntry[] = [], changes?: RowChange[], forced = false): void {
    const wasUnbumped = this.unbumpedPass;
    this.unbumpedPass = why !== "reruns" || forced;
    try {
      this.rerunPass(entries, version, mids, why, gates, changes);
    } finally {
      this.unbumpedPass = wasUnbumped;
    }
  }

  private rerunPass(entries: QueryEntry[], version: number, mids: Map<string, Id[]> | undefined, why: Rerun, gates: GateEntry[], changes: RowChange[] | undefined): void {
    const out = this.delivery();
    const perf = this.devPerf ? { t0: performance.now(), lines: [] as Parameters<Shard["perfSummary"]>[1], reused0: this.stats.nestedReused } : null;
    const rx = { t0: performance.now(), changed: 0 };
    // Gates first: a subscriber whose check now refuses gets the error (and no value); one admitted again gets the
    // full value once its entry is fresh.
    const checked = new Set<GateEntry>();
    const reopened = this.rerunGates(gates, out, checked);
    const done = new Set<QueryEntry>();
    for (const entry of entries) {
      if (done.has(entry) || this.queries.get(entry.key) !== entry) continue;
      if (!entry.subs.size) {
        this.forget(entry.key);
        continue;
      }
      done.add(entry);
      try {
        // The re-run makes the result fresh, rank included.
        this.debounced.delete(entry.key);
        const before = snapshotOf(entry);
        const hit = perf ? this.hitOf(entry, changes) : undefined;
        const ctx = this.rerunCtx(entry);
        const r = this.run(entry.fn, entry.args, ctx);
        this.stats[why]++;
        const splits = entry.who === "*" ? r.identityRead : r.tokenRead && !byToken(entry.who);
        const ask = (subs: Iterable<Sub>, run: RunOutcome) => {
          if (this.hasAuthorize(entry.fn)) reopened.push(...this.rerunGates(this.gatesBefore(subs, signedFrom(run.readSet)), out, checked));
        };
        if (splits) {
          rx.changed += this.split(entry, before, out, done, r, ask);
          continue;
        }
        ask(entry.subs.values(), r);
        if (this.queries.get(entry.key) !== entry) continue; // (a fault there closed the last of them)
        this.store(entry, r);
        if (entry.who !== "*" && !(byToken(entry.who) && r.tokenRead)) {
          const who = whoOf(ctx.identity, r);
          if (who !== entry.who) this.promote(entry, who);
        }
        this.rx.ran(entry, entry.json !== before.json);
        if (entry.json !== before.json) rx.changed++;
        if (entry.json !== before.json) this.deliverChanged(out, entry, before);
        perf?.lines.push({ entry, perf: r.perf, hit, changed: entry.json !== before.json });
      } catch (e) {
        rx.changed++;
        // (Not once it was split, when some of its subscribers had another value, nor for one whom its gate shut out.)
        const json = this.queries.get(entry.key) === entry && !entry.error ? entry.json : undefined;
        const held = (s: string, sub: Sub) => (out.skip.has(s) || sub.held || (sub.gate && this.gates.get(sub.gate)?.error) ? undefined : json);
        this.forget(entry.key);
        this.close(entry, entry.subs.values(), e, (s, sub) => this.queries.get(sub.key)?.subs.has(s), held);
      }
    }
    this.deliverReopened(reopened, out);
    this.deliverFlush(out, version, mids);
    this.markTokenSids();
    this.rx.commit({ version, at: Date.now(), reran: done.size, changed: rx.changed, ms: performance.now() - rx.t0 });
    if (perf) this.perfSummary(version, perf.lines, performance.now() - perf.t0, this.stats.nestedReused - perf.reused0);
  }

  /**
   * Runs `gates` again, but those of `checked`, which are done in this pass. Who is refused now is told, and gets no value; the admitted ones
   * are returned, and skipped until they get the full value, once their entry is fresh (`deliverReopened`).
   */
  private rerunGates(gates: GateEntry[], out: Delivery, checked = new Set<GateEntry>()): Array<[string, Sub]> {
    const reopened: Array<[string, Sub]> = [];
    for (const gate of gates) {
      if (checked.has(gate) || this.gates.get(gate.key) !== gate) continue;
      checked.add(gate);
      if (!gate.subs.size) this.forgetGate(gate.key);
      else
        try {
          this.rerunGate(gate, out, reopened, checked);
        } catch (e) {
          this.forgetGate(gate.key);
          this.close(gate, gate.subs.values(), e, (s, sub) => sub.gate !== undefined && this.gates.get(sub.gate)?.subs.has(s));
        }
    }
    for (const [s] of reopened) out.skip.add(s);
    return reopened;
  }

  private deliverReopened(reopened: Array<[string, Sub]>, out: Delivery): void {
    for (const [, held] of reopened) {
      const sub = this.liveSub(held);
      const entry = sub && this.queries.get(sub.key);
      if (entry) this.deliverOne(out, sub, entry, null, true);
    }
  }

  /**
   * The gates of `subs` that last ran before `from`. No commit says that access has ended by time (a trial, a shared link), and an open gate
   * notices nothing: so before `subs` get a signed URL, those that ran before it could be signed (`signedFrom`) run again (#1155).
   */
  private gatesBefore(subs: Iterable<Sub>, from: number): GateEntry[] {
    const gates = new Set<GateEntry>();
    if (!from) return [];
    for (const held of subs) {
      const key = this.liveSub(held)?.gate;
      const gate = key === undefined ? undefined : this.gates.get(key);
      if (gate && gate.at < from) gates.add(gate);
    }
    return [...gates];
  }

  /**
   * A re-run after a commit, or a delivery, threw outside the app's function (whose own errors are its result, `run`): a
   * fault of the runtime. The commit is saved, so everyone else gets their patches and the caller its answer, and `subs`,
   * those it reached, are closed: out of their entry and their gate, told an `err`, and run again before the next write as
   * if they were new (`dormant`). `placed`: one that a `split` had moved already stays.
   */
  private close({ fn, args }: { fn: string; args: unknown }, subs: Iterable<Sub>, e: unknown, placed?: (s: string, sub: Sub) => boolean | undefined, json?: (s: string, sub: Sub) => string | undefined): void {
    this.fault(`${fn} failed after a commit`, e);
    for (const held of [...subs]) {
      const sub = this.liveSub(held);
      const s = `${held.sid}\n${held.qk}`;
      if (sub && !this.dormant.has(s) && !placed?.(s, sub)) this.shelve(sub.sid, sub.qid, fn, args, e, undefined, json?.(s, sub));
    }
  }
  /** (A query that waits for old rows is none.) */
  private fault(what: string, e: unknown): void {
    if (!(e instanceof ColdMiss)) console.error(`ember: ${what}`, e);
  }

  /**
   * The subscription waits, in no entry, to run again before the next write (`dormant`). It is told once (`told`: it was). When `e` is a
   * `ColdMiss` it waits for the files instead, and is told nothing. `json`: the value that its client holds, when that is known.
   */
  private shelve(sid: string, qid: Id, fn: string, args: unknown, e: unknown, told?: true, json?: string): void {
    this.detach(sid, qid);
    const qk = qidKey(qid);
    let m = this.subs.get(sid);
    if (!m) this.subs.set(sid, (m = new Map()));
    const sub: Sub = { sid, qid, qk, qidJson: stringify(qid), key: "" };
    m.set(qk, sub);
    const d: Dormant = { sid, qid, fn, args: stringify(args) };
    this.dormant.set(`${sid}\n${qk}`, d);
    if (e instanceof ColdMiss) {
      const key = this.entryBase(fn, args) + tokenId(this.attachments.get(sid)?.identity ?? null);
      Object.assign(d, { cold: { key, ...(json === undefined ? {} : { json }) }, ...(told ? { told } : {}) });
      const warming = this.warmingCold.get(key);
      if (warming) return warming.wake?.();
      this.warmingCold.set(key, {});
      return this.ctx.waitUntil(this.warmCold(key, e));
    }
    d.told = true;
    if (!told) this.deliverError(sub, BROKE);
  }

  // Delivery of one pass (a commit, a new subscriber's run): changes per socket, sent as one patch each at the end.

  private delivery(): Delivery {
    return { perSocket: new Map(), skip: new Set(), broke: new Map() };
  }

  /** Every subscriber of `entry` gets its new value (a row diff from `before` when it can). */
  private deliverChanged(out: Delivery, entry: QueryEntry, before: EntrySnapshot): void {
    for (const [s, held] of entry.subs) {
      if (out.skip.has(s)) continue;
      const sub = this.liveSub(held);
      if (sub) this.deliverOne(out, sub, entry, before);
    }
  }

  /**
   * One subscriber (live: `liveSub`) gets `entry`'s value: unless its socket expired or its gate refuses (it holds the
   * gate's error until the gate passes again). `before`: the value it holds (a row diff from it when the socket
   * speaks "rowdiff"); null or `full`: the whole value.
   */
  private deliverOne(out: Delivery, sub: Sub, entry: QueryEntry, before: EntrySnapshot | null, full = false): void {
    try {
      this.deliverValue(out, sub, entry, before, full);
    } catch (e) {
      // The others' go on; it is closed once they are done (`deliverFlush`), as its entry is being walked.
      const b = out.broke.get(entry);
      if (b) b.subs.push(sub);
      else out.broke.set(entry, { subs: [sub], e });
    }
  }

  private deliverValue(out: Delivery, sub: Sub, entry: QueryEntry, before: EntrySnapshot | null, full: boolean): void {
    const sid = sub.sid;
    if (this.expiredSocket(sid)) return;
    // Only ever its own entry's value, and never one whose check is gone.
    if (sub.key !== entry.key) return;
    const gate = sub.gate === undefined ? undefined : this.gates.get(sub.gate);
    if (sub.gate !== undefined && (!gate || gate.error)) return;
    if (entry.error) {
      const ws = this.sockets.get(sid);
      if (ws) this.send(ws, { t: "err", ...entry.error, qid: sub.qid });
      sub.held = undefined;
      return;
    }
    let list = out.perSocket.get(sid);
    if (!list) out.perSocket.set(sid, (list = []));
    // Row diffs are computed from the value the subscriber last received (only when that was a success); a value
    // diff likewise, for an object holding arrays of documents (feature "vdiff"). Each once per entry and base.
    if (!full && !sub.held && before && before.error === null) {
      const att = this.attachments.get(sid);
      const rows = before.docs && entry.docs && att?.rowdiff;
      if (rows || (before.fields && entry.fields && att?.vdiff)) {
        let cached = out.diffs?.get(entry);
        if (!cached || cached.from !== before) {
          const json = rows
            ? rowDiffJson(before.value as Array<Record<string, unknown>>, before.docs!, entry.value as Array<Record<string, unknown>>, entry.docs!, entry.json)
            : valueDiffJson(before.value, before, entry.value, entry);
          cached = { from: before, json };
          (out.diffs ??= new Map()).set(entry, cached);
        }
        if (cached.json !== null) {
          if (entry.urls) this.urlsMoved(sid);
          list.push(`{"qid":${sub.qidJson},"${rows ? "diff" : "vdiff"}":${cached.json}}`);
          return;
        }
      }
    }
    sub.held = undefined;
    if (entry.urls) this.urlsMoved(sid);
    // Keep the old object encoder's omission of undefined properties; all other values splice cached wire JSON.
    list.push(entry.value === undefined ? `{"qid":${sub.qidJson}}` : `{"qid":${sub.qidJson},"value":${entry.json}}`);
  }

  /** A subscriber whose gate now refuses: the error, for its qid. */
  private deliverError(held: Sub, error: WireError): void {
    const sub = this.liveSub(held);
    const sid = held.sid;
    if (!sub || this.expiredSocket(sid)) return;
    const ws = this.sockets.get(sid);
    if (ws) this.send(ws, { t: "err", ...error, qid: sub.qid });
    sub.held = undefined;
  }

  private deliverFlush(out: Delivery, version: number, mids?: Map<string, Id[]>): void {
    for (const [entry, { subs, e }] of out.broke) this.close(entry, subs, e);
    for (const [sid, list] of out.perSocket) {
      const ws = this.sockets.get(sid);
      if (!ws) continue;
      // Most sockets got no mutation outcome in this commit: the literal, not an empty array stringified per socket.
      const m = mids?.get(sid);
      this.send(ws, `{"t":"patch","version":${version},"changes":[${list.join(",")}],"mids":${m ? stringify(m) : "[]"}}`);
    }
  }

  /**
   * Search rank drift (PLAN §4): a debounced re-run within `reactivity.searchDebounceMs` (default 2 s) of the first
   * loose write, not pushed back by later ones, so a result's order is never more than that stale.
   */
  private debounce(keys: Iterable<string>): void {
    const ms = this.cfg.reactivity?.searchDebounceMs ?? DEFAULT_SEARCH_DEBOUNCE_MS;
    for (const k of keys) this.debounced.add(k);
    if (ms <= 0) return this.flushDebounced();
    if (!this.debounceTimer) this.debounceTimer = setTimeout(() => this.flushDebounced(), ms);
  }

  private flushDebounced(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    const entries = [...this.debounced].map((k) => this.queries.get(k)).filter((e): e is QueryEntry => !!e && !e.error);
    this.debounced.clear();
    if (entries.length) this.rerun(entries, this.version, undefined, "debouncedReruns");
  }

  /**
   * True when the socket's identity has expired (checked at patch time): its patches stop, and it is told
   * `authExpired` once until it sends `auth`. One that the shard renews itself (`Attachment.renew`) is told nothing: it
   * gets every value again after that.
   */
  private expiredSocket(sid: string): boolean {
    const att = this.attachments.get(sid);
    if (!att) return false;
    const revoked = this.isRevoked(att.identity);
    if (!revoked && att.renew !== undefined) {
      const ws = this.sockets.get(sid);
      const over = isExpired(att.identity);
      if (ws && over) void this.renew(ws, sid);
      else if (ws) this.renewEarly(ws, att);
      return over;
    }
    if (!revoked && !isExpired(att.identity)) return false;
    if (!this.expiredNotified.has(sid)) {
      this.expiredNotified.add(sid);
      const ws = this.sockets.get(sid);
      if (ws) this.send(ws, this.authExpiredFrame(att.identity));
    }
    return true;
  }

  private send(ws: WebSocket, m: ServerMessage | string): void {
    const frame = typeof m === "string" ? m : encodeServerMessage(m);
    if (!this.batching.has(ws)) return this.sendFrame(ws, frame);
    // Feature "batch": what this turn sends to the socket goes out as one frame, at the end of the turn.
    let q = this.outbox.get(ws);
    if (q && q.bytes + frame.length > MAX_BATCH_BYTES) {
      this.flushSocket(ws);
      q = undefined;
    }
    if (!q) {
      this.outbox.set(ws, (q = { frames: [], bytes: 2 }));
      if (!this.outboxScheduled) {
        this.outboxScheduled = true;
        queueMicrotask(() => this.flushSockets());
      }
    }
    q.frames.push(frame);
    q.bytes += frame.length + 1;
    if (q.frames.length >= MAX_BATCH_MESSAGES) this.flushSocket(ws);
  }

  private sendFrame(ws: WebSocket, frame: string): void {
    // Feature "zframe": a large frame goes compressed; one behind a compression still running waits for it (in order).
    if (this.zframes.has(ws) && (frame.length > ZFRAME_MIN_CHARS || this.zsending.has(ws))) return this.sendCompressed(ws, frame);
    try {
      ws.send(frame);
    } catch {
      // socket already closed
    }
  }

  /** Sockets that negotiated feature "zframe" (from `hello`, or their attachment after a wake). */
  private readonly zframes = new WeakSet<WebSocket>();
  /**
   * Where this object runs (RUM, colo.ts): settled by the environment, or probed when a sampled client asks (a failed
   * probe is retried after a backoff, by a later RUM socket). In memory only.
   */
  private coloCache: ColoCache | null = null;

  /** This object's colo for a RUM socket: known → returned; else probed, then sent as `{t:"colo"}` to RUM sockets. */
  private coloFor(): string | null {
    this.coloCache ??= new ColoCache(this.env as { EMBER_COLO?: unknown; EMBER_LOCAL_DEV?: unknown });
    return this.coloCache.get((c) => {
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() as Attachment | null;
        if (att?.rum) this.send(ws, { t: "colo", colo: c });
      }
    });
  }
  /** Per "zframe" socket, the last frame still being compressed (or waiting behind one): what comes after waits. */
  private readonly zsending = new Map<WebSocket, Promise<void>>();

  /**
   * Feature "zframe": `frame` as a binary message of its raw-DEFLATE bytes when it is large (as text when that is not
   * smaller), sent after every frame queued before it. The compression runs at once; the event is kept alive until the
   * frame went out (`waitUntil`), so a hibernation never drops it.
   */
  private sendCompressed(ws: WebSocket, frame: string): void {
    const bytes = frame.length > ZFRAME_MIN_CHARS ? deflateFrame(frame).catch(() => null) : null;
    const before = this.zsending.get(ws);
    const cut = this.zcut.get(ws) ?? 0;
    const sent = (before ?? Promise.resolve()).then(async () => {
      const z = bytes && (await bytes);
      // Closed meanwhile (revoked, restored): what was being compressed for it is dropped, never sent after the close.
      if (this.zclosed.has(ws)) return;
      // Its access expired meanwhile (`revokeSockets` without `close`): the subscription values in it (`snap`, `patch`)
      // were produced for the identity that just lost access and are dropped; the rest (a committed mutation's `mres`,
      // a `qres`, an `err`) still goes, as text, in its place in the order. What was queued after (`authExpired`) follows.
      if ((this.zcut.get(ws) ?? 0) !== cut) {
        const rest = withoutDeliveries(frame);
        try {
          if (rest !== null) ws.send(rest);
        } catch {
          // socket already closed
        }
        return;
      }
      try {
        if (z && z.byteLength < frame.length) {
          ws.send(z);
          this.stats.zframes++;
          this.stats.zframeBytesIn += frame.length;
          this.stats.zframeBytesOut += z.byteLength;
        } else ws.send(frame);
      } catch {
        // socket already closed
      }
    });
    this.zsending.set(ws, sent);
    void sent.finally(() => {
      if (this.zsending.get(ws) === sent) this.zsending.delete(ws);
    });
    this.ctx.waitUntil(sent);
  }

  /**
   * Closes `ws` now (access revoked, restore, import): nothing produced before the close may reach it after. What
   * waits for the end of the turn goes first, as text (never through an asynchronous compression), unless a frame
   * is still being compressed (feature "zframe"): then that one, and everything behind it, are dropped, so the order
   * is never broken either. The client resynchronizes on its next socket (subscriptions anew, mutations resent).
   */
  private closeNow(ws: WebSocket, code: number, reason: string): void {
    const q = this.outbox.get(ws);
    this.outbox.delete(ws);
    const compressing = this.zsending.has(ws);
    this.zsending.delete(ws);
    this.zclosed.add(ws);
    try {
      if (q && !compressing) ws.send(q.frames.length === 1 ? q.frames[0]! : `[${q.frames.join(",")}]`);
    } catch {
      // socket already closed
    }
    try {
      ws.close(code, reason);
    } catch {
      // already closing
    }
  }

  /** Sockets closed by the shard or by the client: a compression still running for one is never sent (`closeNow`). */
  private readonly zclosed = new WeakSet<WebSocket>();
  /**
   * Per socket, bumped when its access expires without a close (`revokeSockets`): a frame whose compression started
   * under an earlier count was produced for the identity that just lost access, and is dropped (`sendCompressed`).
   */
  private readonly zcut = new WeakMap<WebSocket, number>();

  /** Frames waiting for the end of the turn, per batching socket. */
  private readonly outbox = new Map<WebSocket, { frames: string[]; bytes: number }>();
  private outboxScheduled = false;
  /** Sockets that negotiated feature "batch" (from `hello`, or their attachment after a wake). */
  private readonly batching = new WeakSet<WebSocket>();

  private flushSockets(): void {
    this.outboxScheduled = false;
    for (const ws of [...this.outbox.keys()]) this.flushSocket(ws);
  }

  /** Sends what waits for `ws` now (before closing it, or when a batch is full). */
  private flushSocket(ws: WebSocket): void {
    const q = this.outbox.get(ws);
    if (!q) return;
    this.outbox.delete(ws);
    this.sendFrame(ws, q.frames.length === 1 ? q.frames[0]! : `[${q.frames.join(",")}]`);
  }

  // ------------------------------------------------------------------ group commit

  private enqueue(p: Pending): void {
    const scope = currentSingletonScope();
    if (scope) p.scope = scope;
    this.pending.push(p);
    if (this.gatedOnCatalog()) {
      this.openCatalogGate();
      return;
    }
    const full = this.pending.length >= (this.cfg.groupCommit?.maxBatch ?? DEFAULT_MAX_BATCH);
    this.drainIn(full ? 0 : (this.cfg.groupCommit?.windowMs ?? 0));
  }

  /** The next group runs in a turn of its own, `ms` from now or when one is already due, whichever comes first. */
  private drainIn(ms: number): void {
    const at = Date.now() + ms;
    if (this.drainTimer) {
      if (at >= this.drainAt) return;
      clearTimeout(this.drainTimer);
    }
    this.drainAt = at;
    this.drainTimer = setTimeout(() => this.drain(), ms);
  }

  /**
   * Commits one group. What is left waits for a turn of its own: the platform commits a turn's writes together, so a kill
   * in a later group would take back the ones before it (docs/design/partial-writes.md §6).
   */
  private drain(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    if (this.gatedOnCatalog()) {
      this.openCatalogGate();
      return;
    }
    if (!this.pending.length) return;
    try {
      this.commitBatch(this.pending.splice(0, this.cfg.groupCommit?.maxBatch ?? DEFAULT_MAX_BATCH));
    } finally {
      if (this.pending.length) this.drainIn(0);
    }
  }

  /**
   * `.replicated()` tables: the source's log rows commit with the write (replicated.ts), inside its transaction: a
   * commit's (`recordCommit`) and an import batch's (`importBatch`, #371). It logs one row per change to a replicated
   * table, so a `true` is exactly "this write logged one": the publisher's cap and turn need nothing else. Throws
   * `Unavailable` under `ember replicas migrate`'s pause and `LimitExceeded` past the pull layout's cap, which roll the
   * write back. `ember dev`'s write-rate advice is for app writes: an import (a one-off bulk load) passes `advise: false`.
   */
  private logReplicatedWrite(changes: readonly RowChange[], now: number, advise = true): boolean {
    if (!(this.replicated.size && this.isReplicatedSource && logReplicated(this.driver, this.replicated, changes, now) > 0)) return false;
    // `ember replicas migrate`'s pause (§11.3 step 3).
    this.refuseIfPaused();
    this.bcastNew = true;
    this.nextBcastAt = undefined;
    const pub = this.publisher;
    if (pub) {
      // The pull layout's cap (Q6).
      pub.cap.check(this.driver, this.cfg.schema.manifest, pub.groups(), changes);
      pub.schedule();
    }
    if (advise && this.devPerf && !pub?.committed) this.replicatedAdvice(changes as RowChange[], now);
    return true;
  }

  /** Runs the transaction that ends in `recordCommit`: the transaction guard sits on the change record's slot (turn-guard.ts). */
  private committing<T>(fn: () => T): T {
    // Outside of the transaction, and before each one that may delete a file: the engine notices what 0.11 left once, at its first call, and that
    // may have been in a transaction that was rolled back (an import's call, a job).
    this.importNow();
    // A commit of the same turn changed a file, and the version is about to go past the mark (file-changes.ts).
    if (this.filesUntold) this.flushMovedRows();
    return this.driver.guard.commit((this.version + 1) % ringSize(this.cfg), fn);
  }

  /**
   * Writes the scheduled and cancelled jobs, `rest` (what else the caller writes), then the version bump and change record.
   * Must run inside `committing`'s transaction, as its last write: the change record closes the transaction guard, and a
   * write after it costs two rows more.
   */
  private recordCommit(changes: RowChange[], jobs: Job[], cancelled: string[] = [], rest?: () => void, outcomes: OutcomeEntry[] = []): number {
    let v = this.version;
    const now = Date.now();
    let record: (() => void) | null = null;
    if (changes.length) {
      v++;
      // A commit may append to the outbox (external indexes) or the broadcast log (`.replicated()`).
      this.nextOutboxAt = undefined;
      this.nextBcastAt = undefined;
      this.logReplicatedWrite(changes, now);
      this.due.onChanges(changes);
      this.cold.onChanges(changes);
      this.gidx.onChanges(changes, v, now);
      this.proj.onChanges(changes, now);
      // One upsert per commit: the ring slot of version v replaces version v - ring (and carries the version, the
      // socket mutations' outcomes and the pending acks).
      const ring = this.ringColumns(v, outcomes, now);
      // Changes over `changeLogEntryMaxBytes` (a huge document) are not written: the row only marks the version, and
      // a client resuming across it gets a full snapshot (the subscription's value, read once, instead of the commit).
      // Nor are those of a commit that wrote an `.unlogged()` table, whose documents may not stay behind in the log.
      const unlogged = this.unlogged.size > 0 && changes.some((c) => this.unlogged.has(c.table));
      let text = unlogged ? OVERSIZED_CHANGES : stringify(changes);
      if (unlogged || overCap(text, entryCap(this.cfg))) {
        text = OVERSIZED_CHANGES;
        this.ringPending!.oversized = v;
        if (!unlogged) this.stats.changeLogOversized++;
        // The row that makes a runtime before the ceiling see the gap (`OVERSIZED_CHANGES`).
        this.driver.exec("INSERT OR REPLACE INTO _ember_changes(slot, version, at, changes) VALUES (?, ?, ?, ?)", oversizedSlot(v), v, now, OVERSIZED_CHANGES);
        this.oversizedRows.push(v);
      }
      this.dropOversized(v);
      record = () =>
        this.driver.execRecord(
          v % ringSize(this.cfg),
          "INSERT INTO _ember_changes(slot, version, at, changes, dedup, acks) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(slot) DO UPDATE SET version = excluded.version, at = excluded.at, changes = excluded.changes, dedup = excluded.dedup, acks = excluded.acks, open = NULL",
          v, now, text, ring.dedup, ring.acks,
        );
      // Once known set (most commits), no meta read per commit; the in-memory flag follows the commit (applyRing).
      if (this.maintArmed !== true) {
        if (this.getMeta("next_maint") === null) {
          this.setMeta("next_maint", String(now + HOUR));
          this.maintNew = true;
        }
        this.ringPending!.maint = true;
      }
    }
    for (const j of jobs) this.insertJob({ jobId: j.id, fn: j.fn, args: j.args, kind: j.kind, runAt: j.runAt });
    for (const id of cancelled) this.cancelRow(id);
    rest?.();
    record?.();
    return v;
  }

  /** Rows leave for the archive: a commit like any other, but of no function. */
  private commitCold(fn: () => RowChange[]): void {
    this.warmAll();
    let committed: { v: number; changes: RowChange[] };
    try {
      committed = this.committing(() => this.driver.transaction(() => {
        const changes = fn();
        return { v: this.recordCommit(changes, []), changes };
      }));
    } catch (e) {
      this.ringPending = null;
      throw e;
    }
    this.applyRing();
    if (!committed.changes.length) return;
    this.lastWrite = Date.now();
    this.version = committed.v;
    this.publish(committed.v, committed.changes);
    if (this.touchesExternal(committed.changes)) this.kickOutbox();
  }

  /** One group commit. Entries it had no room for (`GROUP_BYTES`) go back to the front of `pending`, in order. */
  private commitBatch(batch: Pending[]): void {
    this.warmAll();
    const outcomes: (MutationOutcome | undefined)[] = new Array(batch.length);
    /** `stringify(outcomes[i])`, when the commit encoded it for the dedup/ring: the `mres` frame reuses it. */
    const encoded: (string | undefined)[] = new Array(batch.length);
    /** Per item that ran, its answer's JSON: encoded once, in its own part of the transaction (`answer`). */
    const texts: string[] = [];
    const toRun: number[] = [];
    const firstByKey = new Map<string, number>();
    let followers: Array<[number, number]> = [];

    for (let i = 0; i < batch.length; i++) {
      const d = batch[i]!.dedup;
      if (d) {
        const k = `${d.identity}\n${d.clientId}\n${d.mid}`;
        const first = firstByKey.get(k);
        if (first !== undefined) {
          followers.push([i, first]);
          continue;
        }
        const hit = this.dedupLookup(d.identity, d.clientId, d.mid);
        if (hit !== null) {
          outcomes[i] = parse(hit) as MutationOutcome;
          continue;
        }
        firstByKey.set(k, i);
      }
      toRun.push(i);
    }

    const copying = this.replicasPending(batch);
    let changes: RowChange[] = [];
    /** Per executed item: rows (the batch's counters split evenly: one transaction) and result size. */
    let perItem: Array<{ rowsRead: number; rowsWritten: number; bytesOut?: () => number; error: { code: string } | null; usage?: Usage | undefined }> = [];
    /** How many of `toRun` the engine ran, and the entries left for the next group (with their followers). */
    let ran = toRun.length;
    const left = new Set<number>();
    const putBack = () => {
      if (ran === toRun.length) return;
      this.stats.batchSizes[this.stats.batchSizes.length - 1] = ran;
      for (const i of toRun.splice(ran)) left.add(i);
      for (const [i, first] of followers) if (left.has(first)) left.add(i);
      followers = followers.filter(([i]) => !left.has(i));
      this.pending.unshift(...batch.filter((_, i) => left.has(i)));
    };
    if (toRun.length) {
      this.stats.batches++;
      this.stats.batchSizes.push(toRun.length);
      if (this.stats.batchSizes.length > 50) this.stats.batchSizes.shift();
      try {
        const items: MutationBatchItem[] = toRun.map((i) => ({ name: batch[i]!.fn, args: batch[i]!.args, ctx: batch[i]!.ctx }));
        const r0 = this.driver.rowsRead;
        const w0 = this.driver.rowsWritten;
        this.beforeArmInside();
        // One transaction for the items and the commit's rows, no savepoint unless an item fails (engine.ts).
        const res = this.committing(() => this.engine.commitMutationBatch(items, (results) => {
          if (!results.length || results.length > items.length) throw new Error("engine returned more results than the batch has items, or none");
          ran = results.length;
          // Nothing written by the batch's runs (private `ctx.sql` tables included): a successful item without changes,
          // jobs or files had no effect at all.
          const wroteRows = this.driver.rowsWritten !== w0;
          // Group commit: the batch's rows are split evenly across its items (one transaction).
          const rr = share(this.driver.rowsRead - r0, results.length);
          const ww = share(this.driver.rowsWritten - w0, results.length);
          perItem = results.map((r, j) => ({ rowsRead: rr, rowsWritten: ww, error: r.ok ? null : r.error, ...(r.ok ? { bytesOut: () => texts[j]!.length, usage: r.usage } : {}) }));
          const all: RowChange[] = [];
          const jobs: Job[] = [];
          const cancelled: string[] = [];
          let files = false;
          let cmds = 0;
          for (const r of results) {
            if (r.ok) {
              append(all, r.changes);
              append(jobs, r.scheduled);
              append(cancelled, r.cancelled ?? []);
              if (r.files !== false) files = true;
              cmds += r.authCommands ?? 0;
            }
          }
          // The commit's version is known before its row is written: outcomes of socket mutations go in that row.
          const v = all.length ? this.version + 1 : this.version;
          const now = Date.now();
          const inRing: OutcomeEntry[] = [];
          const inTable: OutcomeEntry[] = [];
          const volatile: OutcomeEntry[] = [];
          let ringUnits = 0;
          const toRing = (e: OutcomeEntry) => {
            const fits = ringUnits + e[3].length <= MAX_RING_OUTCOME_UNITS;
            if (fits) ringUnits += e[3].length;
            (fits ? inRing : inTable).push(e);
          };
          results.forEach((r, j) => {
            const i = toRun[j]!;
            const out: MutationOutcome = r.ok ? { ok: true, value: r.value, version: v } : { ok: false, error: sendableError(r.error, batch[i]!.fn) };
            outcomes[i] = out;
            const d = batch[i]!.dedup;
            if (!d || (!out.ok && d.okOnly)) return;
            const e: OutcomeEntry = [d.identity, d.clientId, d.mid, (encoded[i] = r.ok ? `{"ok":true,"value":${texts[j]!},"version":${v}}` : stringify(out))];
            if (!batch[i]!.origin) inTable.push(e);
            else if (batch[i]!.acks && (!r.ok || (!wroteRows && !r.changes.length && !r.scheduled.length && !r.cancelled?.length && r.files === false && !r.authCommands))) {
              // No effect (an error is undone by its savepoint), for a client that acknowledges: in the ring row if
              // there is one (flagged: never spilled), else in memory (a large one in the dedup table, as before).
              if (all.length) toRing([e[0], e[1], e[2], e[3], 1]);
              else if (entryUnits(e) > MAX_VOLATILE_ENTRY_UNITS) inTable.push(e);
              else volatile.push(e);
            } else if (all.length) toRing(e);
            else inTable.push(e);
          });
          const rest = () => {
            if (this.due.active) results.forEach((r, j) => r.ok && r.changes.length && ADMIN_EDITS.has(items[j]!.name) && this.due.operatorWrote(items[j]!.args as { table: string; id: string }, r.changes));
            // #235: Auth commands written by the batch: their tables exist now, and their pair is due.
            if (cmds) this.authCommandsWritten();
            // Jobs, `_files` rows (uploads, refcounts reaching zero) whose GC the alarm must schedule, the outbox, the hourly
            // maintenance, a due time. A commit that touched none of them cannot move the alarm (5 SQL reads saved per
            // commit); the first one after a wake always arms (`lastArmed` unknown). With the rows, and before
            // `publish` re-runs subscriptions, where a kill would keep a job and lose its alarm.
            if (jobs.length + cancelled.length > 0 || files || this.touchesExternal(all) || this.maintNew || this.bcastNew || cmds > 0 || this.due.needsArm || this.gidx.needsArm || this.proj.needsArm || this.lastArmed === undefined) this.armInside();
            // Only an outcome to keep (nothing written, or an error): one write needs no guard. After the arm, which may write
            // (`armInside`): the guard is then open, and this counts for nothing.
            if (!all.length && !jobs.length && !cancelled.length && inTable.length === 1) this.driver.guard.loneWrite();
            for (const e of inTable) this.spill(e, now);
          };
          if (this.recordCommit(all, jobs, cancelled, rest, inRing) !== v) throw new Error("commit version mismatch");
          return { v, all, volatile };
        }, {
          maxBytes: GROUP_BYTES,
          // Here, not at the commit: an answer that cannot be encoded fails its own mutation, and undoes no other (#520).
          answer: (value, j) => {
            // A socket gets the text. The rest get the value over RPC, which must not refuse it once the row is stored.
            const a = batch[toRun[j]!]!.origin ? { text: answerText(value), value } : answerCopy(value);
            texts[j] = a.text;
            return a.value;
          },
        }));
        this.insideEnded(true);
        putBack();
        this.version = res.v;
        this.applyRing();
        for (const e of res.volatile) this.keepVolatile(e);
        changes = res.all;
        if (changes.length) this.lastWrite = Date.now();
        this.maintNew = false;
      } catch (e) {
        this.insideEnded(false);
        this.ringPending = null;
        this.maintNew = false;
        // What did not run did not fail either.
        putBack();
        if (toRun.length > 1 && isCapError(e)) {
          // The replicated group's cap (or the migration's pause) refused the batch's commit: each item alone, so only the
          // one past the cap (the replicated writes, under the pause) fails, with its dedup followers (they share its
          // outcome, as in the batch); a dedup hit keeps the outcome it found.
          const done = new Set([...toRun, ...followers.map(([i]) => i), ...left]);
          for (const i of toRun) this.commitBatch([batch[i]!, ...followers.filter(([, f]) => f === i).map(([j]) => batch[j]!)]);
          for (let i = 0; i < batch.length; i++) if (!done.has(i)) batch[i]!.resolve(outcomes[i] ?? { ok: false, error: { code: "internal", message: "no outcome" } }, undefined);
          return;
        }
        const err = errInfo(e, "internal");
        for (const i of toRun) {
          outcomes[i] = { ok: false, error: sendableError(err, batch[i]!.fn) };
          encoded[i] = undefined;
        }
      }
    }
    for (const [i, first] of followers) {
      outcomes[i] = outcomes[first];
      encoded[i] = encoded[first];
    }
    // Metrics: callers that measure the RPC get the rows in the outcome; the rest get a point after the commit.
    const committed: Parameters<Shard["emitAfterCommit"]>[1] = [];
    toRun.forEach((i, j) => {
      const m = perItem[j];
      const it = batch[i]!;
      if (!m) return;
      if (m.error && !it.quiet) this.reportError("mutation", it.fn, m.error);
      if (it.caller) {
        const o = outcomes[i];
        encoded[i] = undefined;
        const s = takeScopeCounts(it.scope);
        if (o) outcomes[i] = { ...o, metrics: { rowsRead: m.rowsRead, rowsWritten: m.rowsWritten, bytesOut: m.bytesOut && metricsEnabled(this.env) ? m.bytesOut() : 0, ...usageMetrics(m.usage, m.error), ...(s ? { singletons: s } : {}) } };
      } else committed.push({ fn: it.fn, at: it.at, ...m, singletons: takeScopeCounts(it.scope) });
      this.limitAdvice(it.fn, m.usage);
    });
    this.emitAfterCommit("mutation", committed);

    const mids = new Map<string, Id[]>();
    for (const i of toRun) {
      const o = batch[i]!.origin;
      if (!o || !outcomes[i]?.ok) continue;
      let l = mids.get(o.sid);
      if (!l) mids.set(o.sid, (l = []));
      l.push(o.mid);
    }
    this.publish(this.version, changes, mids);
    if (copying.length) this.replicasReady(copying);
    if (this.touchesExternal(changes)) this.kickOutbox();
    // A batch that failed whole rolled its arm back too: the first one after a wake arms all the same.
    if (this.lastArmed === undefined && toRun.length) this.armAlarm();
    for (let i = 0; i < batch.length; i++) {
      if (left.has(i)) continue;
      const o = outcomes[i];
      batch[i]!.resolve(o ?? { ok: false, error: { code: "internal", message: "no outcome" } }, o ? encoded[i] : undefined);
    }
  }

  // ------------------------------------------------------------------ scheduler

  /** The job's id (`job_id`), or null when `dedupKey` (or `jobId`) is already taken, or the cron's minute scheduled. */
  private insertJob(job: JobInput): string | null {
    this.warmAll();
    const { cron } = job;
    if (!cron) return this.insertRow(job);
    // The dedup key alone does not hold: a job that succeeds or is canceled gives it up, with `retainMs: 0` its row goes
    // too, and `System` sends a minute again whose answer it lost. The two are saved together, or neither.
    const key = `cron:${cron.name}`;
    if (Number(this.getMeta(key) ?? -Infinity) >= cron.minute) return null;
    return this.driver.transaction(() => {
      const id = this.insertRow(job);
      this.setMeta(key, String(cron.minute));
      return id;
    });
  }

  private insertRow(job: JobInput): string | null {
    const now = Date.now();
    const maxAttempts = job.maxAttempts ?? this.cfg.scheduler?.maxAttempts ?? 5;
    const jobId = job.jobId ?? makeId("job", now, Math.random);
    const runAt = job.runAt ?? now;
    const r = this.driver.exec(
      `INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, dedup_key, created_at, updated_at, job_id, scheduled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING job_id`,
      runAt, job.fn, stringify(job.args ?? {}), job.kind ?? "mutation", maxAttempts, job.dedupKey ?? null, now, now, jobId, runAt,
    ).rows[0];
    if (r) this.jobChanged(r.job_id as string);
    return r ? (r.job_id as string) : null;
  }

  // ------------------------------------------------------------------ scheduled job metadata (`ctx.scheduler.get`)

  /** How long finished jobs stay (`scheduler.retainMs`, default 7 days; 0 = success and canceled rows go at once). */
  private retainMs(): number {
    const r = this.cfg.scheduler?.retainMs;
    return r !== undefined && Number.isFinite(r) && r >= 0 ? r : JOB_RETENTION_MS;
  }

  /** Whether a finished run of `fn` keeps its `_jobs` row: `scheduler.retainMs` above 0 and not `retainMs: 0` on `fn`. */
  private retains(fn: string | undefined): boolean {
    if (this.retainMs() <= 0) return false;
    const ephemeral = ephemeralJobs(this.cfg);
    return !ephemeral.size || fn === undefined || !ephemeral.has(fn);
  }

  /** `fn` ends a job and releases the due rows it leased: one transaction (its caller's, when it has one). */
  private endJob<T>(fn: () => T): T {
    return this.due.active && this.driver.depth === 0 ? this.driver.transaction(fn) : fn();
  }

  /** A pending job (or one handed to the Queue and not claimed) is cancelled: kept as `canceled`, or deleted. */
  private cancelRow(jobId: string): boolean {
    this.warmAll();
    return this.endJob(() => this.cancelNow(jobId));
  }

  private cancelNow(jobId: string): boolean {
    const now = Date.now();
    // With functions declared `retainMs: 0`, the row's function decides (one read; none otherwise).
    const fn = this.retainMs() > 0 && ephemeralJobs(this.cfg).size
      ? (this.driver.exec("SELECT fn FROM _jobs WHERE job_id = ? AND state IN ('pending', 'dispatched')", jobId).rows[0]?.fn as string | undefined)
      : undefined;
    const r = this.retains(fn)
      ? this.driver.exec("UPDATE _jobs SET state = 'canceled', dedup_key = NULL, run_at = ?, updated_at = ? WHERE job_id = ? AND state IN ('pending', 'dispatched') RETURNING id", now, now, jobId)
      : this.driver.exec("DELETE FROM _jobs WHERE job_id = ? AND state IN ('pending', 'dispatched') RETURNING id", jobId);
    if (r.rows.length) {
      this.jobChanged(jobId);
      this.due.jobEnded(jobId, now);
    }
    return r.rows.length > 0;
  }

  /** A job ran: kept as `success` (its `run_at` becomes the completion time, which the GC ranges over), or deleted. */
  private succeedJob(job: Record<string, unknown>): void {
    this.warmAll();
    const now = Date.now();
    this.endJob(() => {
      if (this.retains(job.fn as string)) this.driver.exec("UPDATE _jobs SET state = 'success', dedup_key = NULL, run_at = ?, updated_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?", now, now, job.id as number);
      else this.driver.exec("DELETE FROM _jobs WHERE id = ?", job.id as number);
      this.jobChanged(job.job_id as string | null);
      this.due.jobEnded(job.job_id as string | null, now);
    });
  }

  /**
   * Finished jobs past their retention, a bounded number per maintenance turn (the `_jobs_due` index ranges them).
   * Called inside the maintenance transaction, after `warmGcJobs`.
   */
  private gcJobs(now: number): void {
    const before = now - this.retainMs();
    for (let n = 0; n < JOB_GC_MAX; n += JOB_GC_CHUNK) {
      const r = this.driver.exec(
        `DELETE FROM _jobs WHERE id IN (SELECT id FROM _jobs WHERE state IN ${TERMINAL_STATES} AND run_at < ? LIMIT ?) RETURNING job_id`,
        before, JOB_GC_CHUNK,
      );
      for (const row of r.rows) this.jobChanged(row.job_id as string | null);
      if (r.rows.length < JOB_GC_CHUNK) break;
    }
  }

  /**
   * Dormant subscriptions run before `gcJobs` deletes anything (a scheduler read may see it), and only then. Outside the
   * maintenance transaction: a query that throws while warming does not roll the tick's state back.
   */
  private warmGcJobs(now: number): void {
    if (this.dormant.size && this.driver.exec(`SELECT 1 AS x FROM _jobs WHERE state IN ${TERMINAL_STATES} AND run_at < ? LIMIT 1`, now - this.retainMs()).rows.length) this.warmAll();
  }

  private jobOf(r: Record<string, unknown>): ScheduledFunction {
    const state = String(r.state);
    const terminal = state === "success" || state === "failed" || state === "canceled";
    return {
      id: (r.job_id as string | null) ?? `#${r.id as number}`,
      _creationTime: r.created_at as number,
      name: r.fn as string,
      args: parse(r.args as string),
      scheduledTime: (r.scheduled_at as number | null) ?? (r.run_at as number),
      ...(terminal ? { completedTime: r.updated_at as number } : {}),
      state:
        state === "success" ? { kind: "success" }
        : state === "failed" ? { kind: "failed", error: (r.last_error as string | null) ?? "" }
        : state === "canceled" ? { kind: "canceled" }
        : state === "claimed" || state === "running" ? { kind: "inProgress" }
        : { kind: "pending" },
      attempts: r.attempts as number,
      ...(terminal || r.last_error === null || beganOnce(r) ? {} : { lastError: r.last_error as string }),
    };
  }

  private scheduledJob(id: string): ScheduledFunction | null {
    const r = this.driver.exec("SELECT * FROM _jobs WHERE job_id = ?", id).rows[0];
    return r ? this.jobOf(r) : null;
  }

  private scheduledJobs(o: { state?: ScheduledFunctionStateKind; limit: number }): ScheduledFunction[] {
    const states = o.state === undefined ? null : JOB_STATES_OF[o.state];
    const rows = states
      ? this.driver.exec(`SELECT * FROM _jobs WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY id LIMIT ?`, ...states, o.limit).rows
      : this.driver.exec("SELECT * FROM _jobs ORDER BY id LIMIT ?", o.limit).rows;
    return rows.map((r) => this.jobOf(r));
  }

  /** `ctx.scheduler.get/list` from an action (each call its own read). */
  async getScheduled(shard: string, id: string): Promise<ScheduledFunction | null> {
    this.setShardName(shard);
    this.assertNotAhead();
    if (typeof id !== "string" || !id) return null;
    return this.scheduledJob(id);
  }

  async listScheduled(shard: string, o: ListScheduledOptions = {}): Promise<ScheduledFunction[]> {
    this.setShardName(shard);
    this.assertNotAhead();
    const limit = o.limit ?? LIST_SCHEDULED_DEFAULT;
    if (o.state !== undefined && !Object.hasOwn(JOB_STATES_OF, o.state)) throw new EmberError("ValidationError", `scheduler.list(): unknown state ${JSON.stringify(o.state)}`);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_SCHEDULED_MAX) throw new EmberError("ValidationError", `scheduler.list(): limit must be an integer in 1..${LIST_SCHEDULED_MAX}`);
    return this.scheduledJobs({ ...(o.state ? { state: o.state } : {}), limit });
  }

  /** Rows of Ember's own that changed since the last flush, jobs and files (queries that read them re-run, without a new version). */
  private readonly movedRows = new Map<string, { table: string; id: string }>();

  /**
   * A job's row changed (scheduled, started, finished, cancelled, collected): the queries that read it with
   * `ctx.scheduler.get` (by id) or `list` (the whole table) re-run once the current turn is done. No version bump: job
   * state is not in the change log, so those results are never resumed from it either (`resumable`).
   */
  private jobChanged(jobId: string | null | undefined): void {
    // Any write of a `_jobs` row comes through here: the next arm reads the next job time again.
    this.nextJobAt = undefined;
    if (!jobId) return;
    this.rowMoved(JOBS_TABLE, jobId);
  }

  /** Also for a write that rolls back: the queries then run again and answer the same. */
  private rowMoved(table: string, id: string): void {
    if (!this.movedRows.size) queueMicrotask(() => this.flushMovedRows());
    this.movedRows.set(`${table} ${id}`, { table, id });
  }

  /**
   * Files changed, with no commit that says so (`FileStoreOptions.onChange`), in the transaction of that write: the queries that read them
   * run again, and `resume` is told (`FileChanges`). Whoever starts such a write calls `warmAll` before its transaction.
   */
  private filesMoved(ids: readonly string[], version: number): void {
    for (const id of ids) this.rowMoved(FILES_TABLE, id);
    if (ids.length) this.filesUntold = true;
    this.fileChanges.changed(version);
  }
  /** Files are in `movedRows`. */
  private filesUntold = false;
  private readonly fileChanges = new FileChanges({
    getMeta: (k) => this.getMeta(k),
    setMeta: (k, v) => this.setMeta(k, v),
    rule: () => this.storageOpts.deleteInUse ?? "refuse",
  });

  private flushMovedRows(): void {
    const rows = [...this.movedRows.values()];
    this.movedRows.clear();
    this.filesUntold = false;
    // (Also what a nested query read of them, which no subscription may have now.)
    if (rows.length) this.memoGen++;
    if (!rows.length || (!this.queries.size && !this.gates.size)) return;
    this.rerunWithoutCommit(rows.map(({ table, id }) => ({ table, id, before: { _id: id }, after: { _id: id } }) as unknown as RowChange));
  }

  /** Re-runs what read something that moved with no row change of its own: `changes` stand for it, at the same version. */
  private rerunWithoutCommit(changes: RowChange[]): void {
    const { exact } = this.index.match(changes);
    if (!exact.size) return;
    this.memoGen++;
    const stale: QueryEntry[] = [];
    const gates: GateEntry[] = [];
    for (const k of exact) {
      if (k.charCodeAt(0) === 2) {
        const g = this.gates.get(k);
        if (g) gates.push(g);
      } else {
        const e = this.queries.get(k);
        if (e) stale.push(e);
      }
    }
    this.rerun(stale, this.version, undefined, "debouncedReruns", gates);
  }

  // ------------------------------------------------------------------ signed URLs that end (signed-urls.ts, #1155)

  private readonly urls = new SocketUrls();
  /** Sockets whose `urls` may be others now (`saveUrls`). */
  private readonly movedUrls = new Set<string>();

  /** What the client of `sid` holds may end at another time than before: it got a value with a signed URL, or one went. */
  private urlsMoved(sid: string): void {
    if (!this.movedUrls.size) queueMicrotask(() => this.saveUrls());
    this.movedUrls.add(sid);
  }

  /** The subscription ran again after a hibernation, and its client was sent nothing: it holds the URLs of the value before, unless they are the same. */
  private holds(sid: string, qid: Id, readSet: ReadSet): void {
    const sub = this.subs.get(sid)?.get(qidKey(qid));
    const was = this.urls.get(sid) ?? UNKNOWN;
    if (sub && !sameUrls(readSet, was)) sub.held = was;
    this.urlsMoved(sid);
  }

  /**
   * The subscription is refused, or fails, in its first run after a hibernation, which tells nobody: its client may still hold a value with a
   * signed URL. It is told when that is due (`signAgain`), as it would have been by a shard that was awake.
   */
  private untold(sid: string, qid: Id): void {
    const sub = this.subs.get(sid)?.get(qidKey(qid));
    const was = this.urls.get(sid);
    if (!sub || !was) return;
    sub.held = was;
    this.urlsMoved(sid);
  }

  /** The times of what the client of `sid` holds. None for an identity that ended: it gets every value again with the next one (`takeIdentity`). */
  private urlsOf(sid: string): UrlTimes | undefined {
    const att = this.attachments.get(sid);
    if (!att || isExpired(att.identity) || this.isRevoked(att.identity)) return undefined;
    let t: UrlTimes | undefined;
    for (const sub of this.subs.get(sid)?.values() ?? []) {
      const waits = this.dormant.get(`${sid}\n${sub.qk}`);
      const entry = this.queries.get(sub.key);
      // (One that waits with an error, or for old rows, gets a whole value in the end.)
      if (waits) t = leastOf(t, waits.told || waits.cold ? undefined : this.urls.get(sid));
      else if (sub.held) t = leastOf(t, sub.held);
      else if (entry && !entry.error && !(sub.gate && this.gates.get(sub.gate)?.error)) t = leastOf(t, entry.urls);
    }
    return t;
  }

  /** Keeps the times of the sockets that moved, in their attachments too, and moves the alarm when the first is another. */
  private saveUrls(): void {
    if (!this.movedUrls.size) return;
    const sids = [...this.movedUrls];
    this.movedUrls.clear();
    if (this.readOnlyStop) return;
    const due = this.urls.due();
    for (const sid of sids) {
      const ws = this.sockets.get(sid);
      const was = this.urls.get(sid);
      const now = ws && this.urlsOf(sid);
      // (Signed later in the same window, they are the same URLs: nothing to write.)
      if (now?.[2] === was?.[2] && now?.[1] === was?.[1] && !(now && was && now[0] < was[0])) continue;
      this.urls.set(sid, now);
      if (!ws || this.cut.has(ws)) continue;
      const { urls: _was, ...rest } = this.attachmentOf(ws);
      const att: Attachment = now ? { ...rest, urls: now } : rest;
      if (!this.unflushed.has(ws)) this.saveAttachment(ws, att);
      else {
        // It is written at the end of the frame, with the subscriptions that came in it (`flushSubs`).
        this.wsAttachment.set(ws, att);
        this.attachments.set(sid, att);
      }
    }
    if (this.urls.due() !== due) this.armAlarm();
  }

  /**
   * The alarm's part: values with a signed URL that is about to end are made again, and sent. The first to need it takes along what would soon
   * (`UrlTimes`), so the subscriptions of a shard come to share their turns. After it nothing is due: a value has new URLs, or an error, or a
   * socket that gets every value again once its identity is renewed (`urlsOf`).
   */
  private signAgain(now: number): void {
    const due = this.urls.due();
    if (due === null || due > now) return;
    // Nested results have the URLs of before.
    this.memoGen++;
    const sids = this.urls.early(now);
    for (const sid of sids) this.urlsMoved(sid);
    this.warmDormant(Infinity, new Set(sids.filter((sid) => !this.expiredSocket(sid))));
    const stale = [...this.queries.values()].filter((e) => e.urls && e.urls[1] <= now);
    // Those whose entry ran just now, or for another one: they still hold what they had.
    const holding = () => sids.flatMap((sid) => [...(this.subs.get(sid)?.values() ?? [])].filter((sub) => sub.held && sub.held[1] <= now));
    // Whose access has ended by now gets no other URL.
    const gates = this.gatesBefore([...stale.flatMap((e) => [...e.subs.values()]), ...holding()], now);
    this.rerun(stale, this.version, undefined, "signedAgain", gates);
    const out = this.delivery();
    for (const sub of holding()) {
      sub.held = undefined;
      const entry = this.queries.get(sub.key);
      const refused = sub.gate === undefined ? undefined : this.gates.get(sub.gate)?.error;
      if (refused) this.deliverError(sub, refused);
      else if (entry) this.deliverOne(out, sub, entry, null, true);
    }
    this.deliverFlush(out, this.version);
    this.saveUrls();
  }

  /** Replica sources whose copy this shard has seen complete (`replicaStatus` `ready`): no read per delivery after that. */
  private readonly readyReplicas = new Set<string>();

  /**
   * The sources whose copy a batch may complete: one that is not complete here yet, and one a resync delivers a page of.
   * The latter whatever its state is now: a batch may hold the first page and the last, and so leave it as complete as
   * it was, with other rows, `seq` and `updatedAt`. Empty with no live query to tell (`replicasReady`).
   */
  private replicasPending(batch: readonly Pending[]): string[] {
    const sources = new Set<string>();
    const resynced = new Set<string>();
    for (const it of batch) {
      if (it.fn !== REPLICA_APPLY_FN) continue;
      const { source, snapshot } = it.args as { source?: unknown; snapshot?: unknown };
      if (typeof source !== "string") continue;
      sources.add(source);
      if (snapshot) resynced.add(source);
    }
    for (const source of resynced) this.readyReplicas.delete(source);
    if (!sources.size || (!this.queries.size && !this.gates.size)) return [];
    return [...sources].filter((s) => resynced.has(s) || (!this.readyReplicas.has(s) && !this.replicaReady(s)));
  }
  private replicaReady(source: string): boolean {
    if (readReplicaStatus((sql, ...params) => this.driver.exec(sql, ...params).rows, source).state !== "ready") return false;
    this.readyReplicas.add(source);
    return true;
  }
  /**
   * After the batch: a copy that is complete now changes what `ctx.db.replicaStatus` and `ctx.auth.user()` answer, also
   * for a query none of whose rows came with the delivery that completed it (its last page, or an empty copy).
   */
  private replicasReady(pending: readonly string[]): void {
    const tables = new Set(pending.filter((s) => this.replicaReady(s)).flatMap((s) => replicaTablesOf(this.cfg.schema.manifest, s)));
    if (tables.size) this.rerunWithoutCommit([...tables].map((table) => ({ table, id: "", before: { _id: "", _creationTime: 0 }, after: { _id: "", _creationTime: 0 } }) as unknown as RowChange));
  }

  /** Every subsystem is read again on the next arm (an alarm turn, an outbox flush, a restore, a boot). */
  private resetAlarmCache(): void {
    this.nextInboxAt = undefined;
    this.nextSessionAt = undefined;
    this.nextCmdAt = undefined;
    this.nextJobAt = undefined;
    this.nextFilesAt = undefined;
    this.nextOutboxAt = undefined;
    this.nextBcastAt = undefined;
    this.nextMaintAt = undefined;
    this.backfillDue = undefined;
    this.reportTimes = undefined;
    this.due.reset();
    this.blobs.changed();
    this.cold.changed();
  }

  /**
   * alarm = min(next pending job, next maintenance), never more than 30 days ahead (chained). `notBefore`: never sooner
   * than that (a refused shard, `alarm`). Each subsystem's next time comes from the in-memory cache unless a write
   * dropped it (see `nextJobAt`): an arm after a commit that scheduled a job reads `_jobs` only. `jobsOnly`: the caller
   * wrote nothing but `_jobs` (scheduler RPCs), so the outbox and the broadcast log are taken from the cache too when
   * known (other arms read them again, as they may be written without a commit: acks, the catalog). While the pull's next
   * time is unknown the stored alarm may be its own: it is only moved earlier (#482). An alarm turn's own arm is not
   * held back: the alarm that woke it is spent. `ofTurn` says that this is that arm: a part whose next time cannot be read
   * then has one of its own (`AlarmParts.read`), and the others keep theirs. Any other caller gets the error, a commit above all.
   */
  private armAlarm(notBefore?: number, jobsOnly = false, ofTurn = false): void {
    // A shard that only reads (`readOnlyStop`): nothing is read from the newer runtime's tables, no alarm is set or deleted.
    if (this.readOnlyStop) return;
    const now = Date.now();
    const candidates = this.alarmCandidates(now, jobsOnly, ofTurn);
    // A refused shard runs nothing in its alarm, so every arm keeps the floor its alarm uses: without it, a call in
    // between (a settled action, a file operation) would bring the alarm back to an overdue job for a turn that does nothing.
    const floor = notBefore ?? (this.refused ? now + REFUSED_ALARM_MS : 0);
    const target = candidates.length ? Math.max(Math.min(Math.min(...candidates), now + MAX_ALARM_AHEAD_MS), floor) : null;
    const stored = this.storedAlarm;
    if (stored !== null && (target === null || target > stored) && this.pullUnknown()) {
      if (this.spentAlarm()) this.writeAlarm(now);
      this.lastArmed = this.storedAlarm;
      return;
    }
    if (this.lastArmed === target) return;
    this.lastArmed = target;
    this.writeAlarm(target);
  }

  /**
   * `armAlarm` as the last step of the transaction now running, so that a kill cannot keep its rows and lose the alarm they
   * need (docs/design/partial-writes.md §2). The platform rolls `setAlarm` back with the transaction (measured on workerd);
   * whoever ran the transaction calls `beforeArmInside` before it and `insideEnded` after it. It may write: `pullLive` notes
   * a function that began to read a replicated table.
   */
  private armInside(): void {
    this.armedInside = { stored: this.storedAlarm };
    this.armAlarm();
  }

  /** The broadcast log's tables, which the arm reads in `global:main`: made outside the transaction, so that neither its rollback nor `publisherMemo` parts from them. */
  private beforeArmInside(): void {
    if (this.pushArms()) this.readyBroadcast();
  }

  /** The transaction that may have armed (`armInside`) ended. Rolled back: what the arm noted in memory did not happen. */
  private insideEnded(committed: boolean): void {
    const was = this.armedInside;
    if (!was) return;
    this.armedInside = null;
    if (committed) return this.due.settled(Date.now());
    this.storedAlarm = was.stored;
    this.lastArmed = undefined;
    // (The engine takes back what a mutation of its own wrote; this was the whole batch.)
    this.storageOpts.blobBacklog!.bytes = undefined;
    this.pullFnsMemo = undefined;
    this.cmdTables = undefined;
    this.resetAlarmCache();
  }

  /**
   * Before a row that needs the alarm at `at`, written in a statement of its own: cut in between, an alarm that finds
   * nothing to do arms again from the tables, while a row without one waits for the next arm.
   */
  private armFirst(at: number): void {
    const target = Math.min(at, Date.now() + MAX_ALARM_AHEAD_MS);
    if (this.storedAlarm !== null && this.storedAlarm <= alarmTime(target)) return;
    this.lastArmed = target;
    this.writeAlarm(target);
  }

  /** Every write of the app shard's alarm (null: none). Issued in program order: the last call reflects the latest table state. Resolves once it is saved. */
  private writeAlarm(at: number | null): Promise<void> {
    const time = at === null ? null : alarmTime(at);
    this.storedAlarm = time;
    return time === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(time);
  }

  /** `armAlarm`'s candidates: each subsystem's next time, of those that are known (see `armEarlier`). `ofTurn`: as there. */
  private alarmCandidates(now: number, jobsOnly = false, ofTurn = false): number[] {
    this.maintNew = false;
    this.alarmStats.alarmArms++;
    const candidates: number[] = [];
    /** `part` has work at `at`. */
    const want = (part: AlarmPart, at: number) => candidates.push(this.parts.after(part, at));
    const read: ReadTime = !ofTurn
      ? readNow
      : (part, f) => {
          const again = this.parts.read(part, f);
          if (again !== null) candidates.push(again);
        };
    // `running` rows count too: their run_at is when they are given back if the object died mid-run.
    read("jobs", () => {
      if (this.nextJobAt === undefined) {
        const at = Object.values(this.driver.exec(NEXT_JOB_AT_SQL).rows[0]!).filter((x) => x !== null).map(Number);
        this.nextJobAt = at.length ? Math.min(...at) : null;
        this.alarmStats.alarmJobReads++;
      }
      if (this.nextJobAt !== null) this.jobCandidates(this.nextJobAt, want);
    });
    read("maintenance", () => {
      if (this.nextMaintAt === undefined || this.backfillDue === undefined) {
        const maint = this.getMeta("next_maint");
        this.nextMaintAt = maint === null ? null : Number(maint);
        this.backfillDue = this.filling();
        this.alarmStats.alarmMetaReads++;
      }
      if (this.nextMaintAt !== null) want("maintenance", this.nextMaintAt);
      if (!this.backfillDue) return;
      if (!this.parts.until("backfill") && !this.parts.until("upgrade")) return void candidates.push(now);
      // One of the two waits: the other's work does not.
      if (this.getMeta("backfill") !== null) want("backfill", now);
      if (this.getMeta(UPGRADE) !== null) want("upgrade", now);
    });
    // The legacy table's batched deletion after `open` (catalog §9.2): one batch per alarm turn until it is empty.
    read("legacy", () => {
      if (this.catalogMoved && this.isReplicatedSource && (this.legacyDeleteDue ??= this.legacy.deletable())) want("legacy", now);
    });
    read("gate", () => {
      const at = this.gateAlarmAt();
      if (at !== null) want("gate", Math.max(at, now));
    });
    read("registration", () => {
      const at = this.reregAt();
      if (at !== null) want("registration", Math.max(at, now));
    });
    read("reports", () => {
      const at = this.reportAlarmAt();
      if (at !== null) want("reports", Math.max(at, now));
    });
    read("files", () => {
      if (this.nextFilesAt === undefined) {
        this.nextFilesAt = this.files.nextGcAt(this.importNow());
        this.alarmStats.alarmFileReads++;
      }
      if (this.nextFilesAt !== null) want("files", Math.max(this.nextFilesAt, now));
    });
    read("bodies", () => {
      for (const at of this.blobs.nextAt(now)) want("bodies", Math.max(at, now));
    });
    read("cold", () => {
      for (const at of this.cold.nextAt(now)) want("cold", Math.max(at, now));
    });
    // #235: the Auth commands' pairs (nothing is read on a shard that never wrote one).
    read("authCommands", () => {
      if (!this.hasAuthCommands()) return;
      if (this.nextCmdAt === undefined) this.nextCmdAt = cmdNextAt(this.driver);
      if (this.nextCmdAt !== null) want("authCommands", Math.max(this.nextCmdAt, now));
    });
    read("authEvents", () => {
      // #217 c5c: the auth inbox and its restore audit, by construction on every arm (none at N = 1: nothing is read).
      if (this.cfg.auth?.appSync) {
        if (this.nextInboxAt === undefined) this.nextInboxAt = this.inboxAlarmAt();
        if (this.nextInboxAt !== null) want("authEvents", Math.max(this.nextInboxAt, now));
      }
      // #235: session events, only where the app subscribes to them (else nothing is read).
      if (this.cfg.auth?.sessionEvents) {
        if (this.nextSessionAt === undefined) this.nextSessionAt = this.sessionAlarmAt();
        if (this.nextSessionAt !== null) want("authEvents", Math.max(this.nextSessionAt, now));
      }
    });
    read("outbox", () => {
      if (!this.hasExternal || this.flushing) return;
      if (!jobsOnly || this.nextOutboxAt === undefined) {
        // At 0, "rows pending" reads as 0 (now, below): the cached value does not depend on when it was read.
        this.nextOutboxAt = outboxNextAt(this.driver, 0, this.outboxResendMs());
        this.alarmStats.alarmOutboxReads++;
      }
      if (this.nextOutboxAt !== null) want("outbox", Math.max(this.nextOutboxAt, now));
    });
    read("broadcast", () => {
      const pub = this.replicated.size && this.isReplicatedSource ? this.publisher : null;
      if (pub) {
        this.bcastNew = false;
        const at = pub.nextAt();
        if (at !== null) want("broadcast", Math.max(at, now));
        if (pub.committed && (this.pushRowsLeft ??= this.driver.exec("SELECT 1 FROM _ember_bcast_targets LIMIT 1").rows.length > 0)) want("broadcast", now);
      }
      // Push: no publisher, or one whose layout is not committed yet, once it booted (it fenced R2 first, §5.1).
      if (this.pushArms()) {
        this.bcastNew = false;
        this.readyBroadcast();
        if (!jobsOnly || this.nextBcastAt === undefined) {
          this.nextBcastAt = nextBroadcastAt(this.driver);
          this.alarmStats.alarmBcastReads++;
        }
        if (this.nextBcastAt !== null) want("broadcast", Math.max(this.nextBcastAt, now));
      }
    });
    read("pull", () => {
      const pl = this.pullerMemo;
      const at = pl?.alarmAt(this.pullLive(pl)) ?? null;
      if (at !== null) want("pull", Math.max(at, now));
    });
    // Due indexes (due-indexes.md §3.4). On a refused migration they are not read (its tables may lack a binding's index),
    // but the shard keeps an alarm for them (§6.2): the deploy that fixes the schema wakes no shard whose bindings it
    // leaves as they were, so without one a row would wait for the next request.
    if (this.refused) {
      if (this.due.active || this.gidx.active || this.proj.active || this.pulls.active) candidates.push(now + REFUSED_ALARM_MS);
      return candidates;
    }
    // The signed URLs that clients hold (signed-urls.ts). Nobody holds one: nothing.
    read("urls", () => {
      const at = this.urls.due();
      if (at !== null) want("urls", Math.max(at, now));
    });
    read("due", () => {
      for (const at of this.due.candidates(now)) want("due", Math.max(at, now));
    });
    candidates.push(...this.indexCandidate(now, read));
    return candidates;
  }

  /**
   * The jobs' times for the alarm, the first of which is `next`. While the jobs a turn lost, or the suspects of a kill, wait after a failure of
   * their part, `next` may be one of theirs: then each kind has its own time.
   */
  private jobCandidates(next: number, want: (part: AlarmPart, at: number) => void): void {
    const lost = this.parts.until("lost") > 0;
    const held = this.parts.until("suspects") > 0;
    if (!lost && !held) return want("jobs", next);
    const running = this.driver.exec("SELECT run_at FROM _jobs WHERE state = 'running' ORDER BY run_at LIMIT 1").rows[0];
    if (running) want("lost", running.run_at as number);
    const suspects = held ? (this.jobKills.read()?.suspects ?? []) : [];
    if (suspects.length) want("suspects", next);
    const other = this.driver.exec(NEXT_DUE_JOB_SIZES_BUT_SQL, Number.MAX_SAFE_INTEGER, 1, JSON.stringify(suspects.map(([row]) => row))).rows[0];
    if (other) want("jobs", other.run_at as number);
  }

  /** Whether the push layout's broadcast log asks the alarm for a turn. */
  private pushArms(): boolean {
    if (!this.replicated.size || !this.isReplicatedSource) return false;
    const pub = this.publisher;
    if (this.bcastDraining) return false;
    return !pub || (!pub.committed && pub.isBooted);
  }

  /** The broadcast log's tables, which the arm reads. */
  private readyBroadcast(): void {
    if (this.bcastReady) return;
    ensureBroadcastTables(this.driver);
    this.bcastReady = true;
  }

  private backoff(attempts: number): number {
    const base = this.cfg.scheduler?.backoffBaseMs ?? 1000;
    const max = this.cfg.scheduler?.backoffMaxMs ?? HOUR;
    return Math.min(base * 2 ** Math.max(0, attempts - 1), max);
  }

  /**
   * `dispatchedAt`: a failed send to the Queue (awaited outside the transaction). The row changes only while it is still
   * that dispatch (`dispatched`, `updated_at` unchanged): cancelled, claimed or finished meanwhile, it is left alone.
   * `forGood` false: it keeps at least one attempt.
   */
  private failJob(job: Record<string, unknown>, error: { code: string; message: string }, dispatchedAt?: number, forGood: boolean | "ends" = true): void {
    this.warmAll();
    const attempts = forGood ? (job.attempts as number) + 1 : Math.min((job.attempts as number) + 1, (job.max_attempts as number) - 1);
    const now = Date.now();
    // (One of the runtime's own functions is refused at every try.)
    const final = forGood === "ends" || attempts >= (job.max_attempts as number) || isRuntimeFunction(job.fn as string);
    const text = `${error.code}: ${error.message}`.slice(0, JOB_ERROR_MAX);
    const values = (lastError: string | null) => [attempts, final ? "failed" : "pending", final ? now : now + this.backoff(attempts), lastError, now, job.id as number] as const;
    const write = (args: ReturnType<typeof values>) =>
      dispatchedAt === undefined
        ? this.driver.exec("UPDATE _jobs SET attempts = ?, state = ?, run_at = ?, last_error = ?, updated_at = ? WHERE id = ?", ...args)
        : this.driver.exec("UPDATE _jobs SET attempts = ?, state = ?, run_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'dispatched' AND updated_at = ? RETURNING id", ...args, dispatchedAt);
    let r: ReturnType<typeof write>;
    try {
      r = write(values(text));
    } catch (e) {
      // Arguments so close to a row's size that their error does not fit: the failure commits without it. Of a kill, a
      // mark stays: the next one asks for it.
      console.error(`ember: ${this.shardName ?? "?"}: the error of job ${String(job.job_id)} (${String(job.fn)}) is not kept (${(e as Error).message}): ${text.slice(0, 500)}`);
      r = write(values(error === JOB_KILLED ? KILLED_NO_ROOM : null));
    }
    if (dispatchedAt === undefined || r.rows.length) {
      this.jobChanged(job.job_id as string | null);
      if (final) {
        this.due.jobEnded(job.job_id as string | null, now);
        this.tellJobFailed(job.id as number, text);
      }
    }
  }

  /**
   * The component a failed job belongs to is told, in the transaction that failed it (`defineComponent({ jobFailed })`,
   * #549). A notice that cannot be written, whatever the cause (arguments that do not parse, a row over SQLite's limit),
   * goes without them: the job's failure commits all the same, or the job would come back for ever.
   */
  private tellJobFailed(row: number, error: string): void {
    if (!this.cfg.jobFailed?.size) return;
    const job = this.driver.exec("SELECT job_id, fn FROM _jobs WHERE id = ?", row).rows[0]!;
    const jobId = (job.job_id as string | null) ?? `#${row}`;
    const tell = (error: string, args: () => unknown) =>
      this.driver.transaction(() => {
        const notice = jobFailedNotice(this.cfg.jobFailed, { jobId, fn: job.fn as string, error }, args);
        if (notice) this.insertJob(notice);
      });
    try {
      tell(error, () => parse(this.driver.exec("SELECT args FROM _jobs WHERE id = ?", row).rows[0]!.args as string));
    } catch (e) {
      console.error(`ember: ${this.shardName ?? "?"}: the notice of failed job ${jobId} (${String(job.fn)}) goes without its arguments: ${(e as Error).message}`);
      tell(error.slice(0, 500), () => null);
    }
  }

  /**
   * Consecutive failed dispatches of this shard (no queue took the message, #219 D-16b): what an uncharged deferral
   * backs off by. Kept in `_ember_rt_meta` (`dispatch_failures`) so a binding that stays broken keeps backing off
   * across evictions; undefined until first read.
   */
  private dispatchFailures: number | undefined;

  /** A dispatch went through: the backoff of the next failed one starts over. */
  private dispatchOk(): void {
    if (this.dispatchFailures === 0) return;
    this.dispatchFailures ??= Number(this.getMeta("dispatch_failures") ?? 0);
    if (this.dispatchFailures) this.deleteMeta("dispatch_failures");
    this.dispatchFailures = 0;
  }

  /**
   * A dispatch that failed (`config.dispatchAction` or every queue send threw, #219 D-16b): the job never ran, so it
   * goes back to `pending` with `attempts` unchanged, due after the scheduler's backoff for this shard's consecutive
   * failed dispatches (`backoffBaseMs` doubling up to `backoffMaxMs`: 1 s .. 1 h by default). Only while it is still
   * that dispatch (`dispatched`, `updated_at` = `dispatchedAt`), as `failJob`. Once per failed send, for all its jobs.
   */
  private deferDispatch(jobs: Array<Record<string, unknown>>, error: { code: string; message: string }, dispatchedAt: number): void {
    this.warmAll();
    this.dispatchFailures ??= Number(this.getMeta("dispatch_failures") ?? 0);
    this.dispatchFailures++;
    this.setMeta("dispatch_failures", String(this.dispatchFailures));
    const now = Date.now();
    const runAt = now + this.backoff(this.dispatchFailures);
    for (const job of jobs) {
      const r = this.driver.exec(
        "UPDATE _jobs SET state = 'pending', run_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'dispatched' AND updated_at = ? RETURNING id",
        runAt, `${error.code}: ${error.message}`, now, job.id as number, dispatchedAt,
      );
      if (r.rows.length) this.jobChanged(job.job_id as string | null);
    }
  }

  /**
   * The due jobs from the head of the queue, in order, while `same` holds (the head always does), until their arguments
   * pass `GROUP_BYTES`. The arguments of the others are not read: SQLite would hold them all to sort them.
   */
  private dueRun(now: number, limit: number, same: (job: Record<string, unknown>) => boolean, but: string | null): Array<Record<string, unknown>> {
    return this.dueJobs(now, this.dueHead(now, limit, same, but).length, but);
  }

  /** The first `n` due jobs. `but`: without these rows (JSON; the suspects of a kill). */
  private dueJobs(now: number, n: number, but: string | null): Array<Record<string, unknown>> {
    if (but !== null) return this.driver.exec(NEXT_DUE_JOBS_BUT_SQL, now, n, but).rows;
    return n === 1 ? this.driver.exec(NEXT_DUE_JOB_SQL, now).rows : this.driver.exec(NEXT_DUE_JOBS_SQL, now, n).rows;
  }

  /** `dueRun`'s jobs, without their arguments. */
  private dueHead(now: number, limit: number, same: (job: Record<string, unknown>) => boolean, but: string | null): Array<Record<string, unknown>> {
    const head: Array<Record<string, unknown>> = [];
    let bytes = 0;
    for (const j of (but === null ? this.driver.exec(NEXT_DUE_JOB_SIZES_SQL, now, limit) : this.driver.exec(NEXT_DUE_JOB_SIZES_BUT_SQL, now, limit, but)).rows) {
      if (!same(j) || bytes >= GROUP_BYTES) break;
      bytes += j.bytes as number;
      head.push(j);
    }
    return head;
  }

  // ------------------------------------------------------------------ jobs whose turn is killed (#505, partial-writes.md §11)

  private readonly jobKills = new JobKills({ getMeta: (k) => this.getMeta(k), setMeta: (k, v) => this.setMeta(k, v), deleteMeta: (k) => this.deleteMeta(k), inTransaction: () => this.driver.depth > 0 });
  /** The next turn runs one suspect and nothing else. Lost with the instance: then a normal turn comes first. */
  private suspectNext: boolean | undefined;
  /** The action jobs this instance is running (their rows are `running`): any other `running` row past its time was lost. */
  private readonly runningHere = new Set<number>();

  /**
   * What this alarm turn does about jobs. A marker is a turn that died while they ran: the kill is counted, durably
   * before anything else runs, and no mutation job runs in this turn, so jobs do not cost the platform's alarm more than
   * two failures in a row (the exceptions: partial-writes.md §11.2). Then normal turns and turns of one suspect alternate: a
   * suspect pays for no one else's CPU time, and the shard's other work goes on between two of them.
   */
  private async jobTurn(retry: boolean): Promise<JobTurn> {
    const st = this.jobKills.read();
    if (!st) return "normal";
    if (st.run) {
      this.suspectNext = !st.run.alone;
      this.recordKill(st.run.jobs, st.run.alone);
      await this.ctx.storage.sync();
      return "record";
    }
    // A suspect cancelled since, collected, or run by an older runtime: SQLite may give its row number to a new job.
    const suspects = this.stillPending(st.suspects);
    if (suspects.length < st.suspects.length) this.jobKills.save({ suspects });
    if (!suspects.length) return "normal";
    // A retry, and no job was running: something else killed the last turn. One suspect goes first, or it might never run.
    if (retry && this.suspectNext === undefined) this.suspectNext = true;
    return this.suspectNext === true && !this.gatedOnCatalog() && this.nextSuspect(true) ? "suspect" : "normal";
  }

  private stillPending(keys: readonly JobKey[]): JobKey[] {
    return this.driver.exec(PENDING_KEYS_SQL, JSON.stringify(keys)).rows.map((r) => JSON.parse(r.k as string) as JobKey);
  }

  /** What a job is about to be run under, durable before it runs: a kill then leaves a trace (§11.1). */
  private async syncBeforeJobs(): Promise<void> {
    const synced = this.ctx.storage.sync();
    if (JOB_TEST_FLAG && jobKillTest.duringSync) await jobKillTest.duringSync(this.shardName ?? "");
    await synced;
  }

  /**
   * The jobs of a marker. Several: nobody is charged, and each runs alone from now on. One: the attempt counts, and may
   * be its last only if the job was alone in its turn and its attempt before was a kill too (a deploy looks the same).
   */
  private recordKill(keys: readonly JobKey[], alone: boolean): void {
    const now = Date.now();
    let charged: Record<string, unknown> | null = null;
    this.driver.transaction(() => {
      charged = null;
      const suspects = new Map((this.jobKills.read()?.suspects ?? []).map((k) => [k[0], k]));
      const live = keys.flatMap(([row, jobId]) => this.driver.exec("SELECT * FROM _jobs WHERE id = ? AND job_id IS ? AND state = 'pending'", row, jobId).rows);
      for (const job of live) suspects.set(job.id as number, jobKey(job));
      if (keys.length === 1 && live[0]) {
        charged = live[0];
        this.failJob(charged, JOB_KILLED, undefined, alone && wasKilled(charged));
      }
      // Cancelled, failed for good, or run by an older runtime meanwhile.
      const kept = this.stillPending([...suspects.values()]);
      // Nobody charged: this is the only write, so a stop here has nothing to cut in half.
      if (!charged) this.driver.guard.loneWrite();
      this.jobKills.save({ suspects: kept });
    });
    this.reportKill(charged, keys.length, now);
  }

  private reportKill(charged: Record<string, unknown> | null, jobs: number, at: number, error: { code: string; message: string } = JOB_KILLED): void {
    if (charged) {
      console.warn(`ember: ${this.shardName ?? "?"}: job ${String(charged.job_id)} (${String(charged.fn)}): ${error.message}; attempt counted`);
      this.emitAfterCommit("job", [{ fn: charged.fn as string, at, error, rowsRead: 0, rowsWritten: 0 }]);
    } else console.warn(`ember: ${this.shardName ?? "?"}: the shard stopped while ${jobs} job(s) ran (its CPU or memory limit, or a restart); none charged, each runs alone now`);
  }

  /** The first due suspect. `charged` false: only one that no kill was charged to yet, which may share a turn. */
  private nextSuspect(charged: boolean): Record<string, unknown> | undefined {
    const suspects = this.jobKills.read()?.suspects;
    if (!suspects?.length) return undefined;
    return this.driver.exec(charged ? NEXT_SUSPECT_SQL : NEXT_UNCHARGED_SUSPECT_SQL, Date.now(), JSON.stringify(suspects)).rows[0];
  }

  /**
   * Runs mutation jobs under a marker: stored and durable before they run, gone in the transaction of their outcome.
   * They are read again after the wait (one may be cancelled). Returns how many ran.
   */
  private async runMarkedJobs(marked: ReadonlyArray<Record<string, unknown>>, alone: boolean): Promise<number> {
    this.jobKills.mark(marked.map(jobKey), alone);
    await this.syncBeforeJobs();
    const jobs = this.driver.exec(DUE_JOBS_OF_SQL, JSON.stringify(marked.map(jobKey)), Date.now()).rows;
    if (jobs.length) return this.runFirstJobs(jobs, jobs.length);
    this.jobKills.done([]);
    return 0;
  }

  /**
   * Several due mutation jobs in one transaction (`runMutationBatch`: a failing one is undone alone), one change-log
   * row and one publish, as a group commit of socket mutations. Each job succeeds or fails on its own. The jobs it has
   * no room for (`GROUP_BYTES`) stay pending, and the next pass reads them again. Returns how many ran.
   */
  private runMutationJobs(jobs: Array<Record<string, unknown>>): number {
    this.warmAll();
    let committed: { v: number; changes: RowChange[] } | null = null;
    const at = Date.now();
    let points: Parameters<Shard["emitAfterCommit"]>[1] = [];
    // #235: a job wrote Auth commands. Noted once the transaction committed: a rollback takes their tables away again.
    let cmds = false;
    /** How many of the jobs ran. */
    let ran = 0;
    try {
      committed = this.committing(() => this.driver.transaction(() => {
        const r0 = this.driver.rowsRead;
        const w0 = this.driver.rowsWritten;
        const all: RowChange[] = [];
        const ids = new Map(jobs.map((j, i) => [j.job_id as string | null, i] as const));
        const lastRunAt = jobs[jobs.length - 1]!.run_at as number;
        // Each job's outcome, scheduled and cancelled jobs are written before the next job runs (`afterEach`), so it
        // sees them as on the single-job path (`ctx.scheduler.get`); a savepoint per job keeps a failing one alone.
        const results = this.engine.runMutationBatch(
          jobs.map((job) => ({ name: job.fn as string, args: parse(job.args as string), ctx: SYSTEM, job: true as const })),
          {
            maxBytes: GROUP_BYTES,
            afterEach: (r, i) => {
              ran = i + 1;
              const job = jobs[i]!;
              if (JOB_TEST_FLAG && jobKillTest.kill?.(job.fn as string, job.args as string)) this.ctx.abort("test: the isolate died in a job");
              if (!r.ok) return this.failJob(job, r.error);
              // A later job of this batch cancelled (it must not run), or a job scheduled to run no later than one
              // (it goes first in `(run_at, id)` order): undo the batch, commit up to this job, pick the rest again.
              if ((r.cancelled ?? []).some((id) => (ids.get(id) ?? -1) > i)) throw new BatchCut(i + 1);
              if (i < jobs.length - 1 && r.scheduled.some((j) => j.runAt <= lastRunAt)) throw new BatchCut(i + 1);
              this.limitAdvice(job.fn as string, r.usage);
              append(all, r.changes);
              if (r.authCommands) cmds = true;
              for (const j of r.scheduled) this.insertJob({ jobId: j.id, fn: j.fn, args: j.args, kind: j.kind, runAt: j.runAt });
              for (const id of r.cancelled ?? []) this.cancelRow(id);
              this.succeedJob(job);
            },
          },
        );
        if (!results.length || results.length > jobs.length) throw new Error("engine returned more results than the batch has items, or none");
        const rr = share(this.driver.rowsRead - r0, results.length);
        const ww = share(this.driver.rowsWritten - w0, results.length);
        results.forEach((r, i) => points.push({ fn: jobs[i]!.fn as string, at, error: r.ok ? null : r.error, rowsRead: rr, rowsWritten: ww, usage: r.ok ? r.usage : undefined }));
        this.jobKills.done(jobs.slice(0, results.length));
        const v = this.recordCommit(all, []);
        return { v, changes: all };
      }));
    } catch (e) {
      this.ringPending = null;
      points = [];
      if (ran) jobs = jobs.slice(0, ran);
      if (e instanceof BatchCut) return this.runFirstJobs(jobs, e.size);
      // The replicated cap: the batch's first half alone (halved again while it fails, down to the one job past the cap);
      // the rest stay pending and the next pass reads them again, with their current state and order, as after a
      // `BatchCut`. Draining n jobs costs O(n) job runs wherever the one past the cap is.
      if (jobs.length > 1 && isCapError(e)) return this.runFirstJobs(jobs, Math.ceil(jobs.length / 2));
      this.driver.transaction(() => {
        for (const job of jobs) isPauseError(e) ? this.deferPausedJob(job, e) : this.failJob(job, errInfo(e, "internal"));
        this.jobKills.done(isPauseError(e) ? [] : jobs);
      });
    }
    if (points.length) this.emitAfterCommit("job", points);
    if (committed) this.applyRing();
    else this.ringPending = null;
    if (committed) {
      if (cmds) this.authCommandsWritten();
      if (committed.changes.length) this.lastWrite = Date.now();
      this.version = committed.v;
      this.publish(committed.v, committed.changes);
      if (this.touchesExternal(committed.changes)) this.kickOutbox();
    }
    return committed ? ran : jobs.length;
  }

  /** The first `n` of a group's jobs, again. */
  private runFirstJobs(jobs: Array<Record<string, unknown>>, n: number): number {
    if (n > 1) return this.runMutationJobs(jobs.slice(0, n));
    this.runMutationJob(jobs[0]!);
    return 1;
  }

  private runMutationJob(job: Record<string, unknown>): void {
    this.warmAll();
    let committed: { v: number; changes: RowChange[] } | null = null;
    const at = Date.now();
    let jobPoint: Parameters<Shard["emitAfterCommit"]>[1][number] | null = null;
    let cmds = false;
    try {
      // The job, its effects and its state update share one transaction (alarm writes are never rolled back: R5).
      committed = this.committing(() => this.driver.transaction(() => {
        const r0 = this.driver.rowsRead;
        const w0 = this.driver.rowsWritten;
        const [r] = this.engine.runMutationBatch([{ name: job.fn as string, args: parse(job.args as string), ctx: SYSTEM, job: true }]);
        if (!r) throw new Error("engine returned no result");
        jobPoint = { fn: job.fn as string, at, error: r.ok ? null : r.error, rowsRead: this.driver.rowsRead - r0, rowsWritten: this.driver.rowsWritten - w0, usage: r.ok ? r.usage : undefined };
        if (JOB_TEST_FLAG && jobKillTest.kill?.(job.fn as string, job.args as string)) this.ctx.abort("test: the isolate died in a job");
        this.jobKills.done([job]);
        if (r.ok) this.limitAdvice(job.fn as string, r.usage);
        if (!r.ok) {
          this.failJob(job, r.error);
          return null;
        }
        const v = this.recordCommit(r.changes, r.scheduled, r.cancelled ?? [], () => this.succeedJob(job));
        if (r.authCommands) cmds = true;
        return { v, changes: r.changes };
      }));
    } catch (e) {
      this.ringPending = null;
      this.driver.transaction(() => {
        isPauseError(e) ? this.deferPausedJob(job, e) : this.failJob(job, errInfo(e, "internal"));
        this.jobKills.done(isPauseError(e) ? [] : [job]);
      });
    }
    if (jobPoint) this.emitAfterCommit("job", [jobPoint]);
    if (committed) this.applyRing();
    else this.ringPending = null;
    if (committed) {
      if (cmds) this.authCommandsWritten();
      if (committed.changes.length) this.lastWrite = Date.now();
      this.version = committed.v;
      this.publish(committed.v, committed.changes);
      if (this.touchesExternal(committed.changes)) this.kickOutbox();
    }
  }

  // ------------------------------------------------------------------ auth inbox (#217 c5c, auth-sharding.md §5.2)

  /**
   * The boot's probe (outside any transaction, m1 of #396's review): whether `_ember_auth_inbox` exists here (only at N
   * Auth shards), and #396's columns added to an inbox created before them (`inboxUpgrade`), before anything reads it.
   */
  private probeInbox(): void {
    if (!this.cfg.auth?.appSync || this.readOnlyStop) return;
    const found = this.driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_auth_inbox'").rows.length > 0;
    if (found) inboxUpgrade(this.driver);
    this.inboxTables = found;
  }

  /** Whether `_ember_auth_inbox` exists here: only at N Auth shards, probed once per instance (the boot's `probeInbox`). */
  private hasInbox(): boolean {
    if (!this.cfg.auth?.appSync || this.readOnlyStop) return false;
    // Not from `sqlite_master`, which reads a row per table and index of the shard (`cmdTablesExist` too).
    this.inboxTables ??= this.driver.exec("SELECT 1 AS x FROM pragma_table_info('_ember_auth_inbox') LIMIT 1").rows.length > 0;
    return this.inboxTables;
  }

  /** #235: whether `_ember_auth_commands` exists here (this shard wrote a command once), probed once per instance. */
  private hasAuthCommands(): boolean {
    if (this.readOnlyStop) return false;
    this.cmdTables ??= cmdTablesExist(this.driver);
    return this.cmdTables;
  }

  /**
   * #235: a commit wrote Auth commands (their tables exist, their pair is due): the alarm reads them again. Set inside a
   * transaction, it is unset if that rolls back: `cmdTables` would name tables that are gone.
   */
  private authCommandsWritten(): void {
    this.cmdTables = true;
    this.nextCmdAt = undefined;
  }

  /** #235 (§4.3): the backoff of a failed call or a `retry`: 1 s, doubling, capped at 5 minutes. */
  private cmdBackoff(attempts: number): number {
    return cmdBackoff(attempts, this.cfg.authCommands?.backoffBaseMs, this.cfg.authCommands?.backoffMaxMs);
  }

  /**
   * #235 (docs/design/auth-commands.md §4.3): every pair whose head is due gets one call, the pairs side by side (one
   * pair's failing Auth shard delays no other, nor its stuck warning). Never rejects: a failed call backs its pair off,
   * and so does an answer that could not be recorded (its rows are sent again, §5.4).
   */
  private async authCommandsTurn(): Promise<void> {
    try {
      let resolved = true;
      while (resolved && cmdKeysAt(this.driver) !== null) resolved = await this.resolveAuthCommands();
      if (resolved) {
        // From that check to each batch's read nothing awaits, so no row without a target was written in between.
        const now = Date.now();
        const due = cmdPairs(this.driver).filter((p) => p.dueAt <= now);
        await Promise.all(due.map((p) => this.sendAuthCommands(p.target).catch((e: unknown) => this.authCommandsFailed(p.target, e))));
      }
      for (const s of cmdStuck(this.driver, Date.now())) {
        const k = `${s.target}:${s.since}`;
        if (this.cmdStuckWarned.has(k) || this.cmdStuckWarned.size >= 64) continue;
        this.cmdStuckWarned.add(k);
        console.warn(`ember: stuckAuthCommands: the commands to Auth shard ${s.target === CMD_KEYS_PAIR ? "? (their directory shard cannot be computed)" : s.target} have been failing since ${new Date(s.since).toISOString()} (head ${s.head}; retried, never parked): ${s.error ?? "?"}`);
      }
    } catch (e) {
      this.parts.fail("authCommands", e);
    } finally {
      this.nextCmdAt = undefined;
    }
  }

  /**
   * #235 (§4.2): the directory shard of each key a command names. False when one cannot be computed (no `K_place`): backed
   * off and reported like a pair, and nothing is sent meanwhile, since the rows of any pair may be behind it.
   */
  private async resolveAuthCommands(): Promise<boolean> {
    if ((cmdKeysAt(this.driver) ?? 0) > Date.now()) return false;
    try {
      const hook = this.cfg.auth?.commands;
      if (!hook?.resolve) throw new Error("no @freecorps/ember-auth that resolves directory keys: the commands by email, slug or Stripe id wait");
      await cmdResolveKeys(this.driver, hook.shards ?? 1, (kind, key) => hook.resolve!(this.env, kind, key));
      return true;
    } catch (e) {
      this.authCommandsFailed(CMD_KEYS_PAIR, e);
      return false;
    }
  }

  /** #235: one pair's send threw (its answer could not be recorded, §4.3): backed off as a failed call. */
  private authCommandsFailed(target: number, e: unknown): void {
    console.error(`ember: the commands to Auth shard ${target === CMD_KEYS_PAIR ? "?" : target} could not be sent or recorded (retried)`, e);
    try {
      this.driver.transaction(() => cmdCallFailed(this.driver, target, errInfo(e, "internal").message, Date.now(), (a) => this.cmdBackoff(a)));
    } catch (again) {
      console.error(`ember: the backoff of Auth shard ${target}'s commands could not be written`, again);
    }
  }

  /** #235 (§4.3): one pair's call, sent by this shard's own name, and its answer recorded (`cmdSendPair`). */
  private async sendAuthCommands(target: number): Promise<void> {
    const hook = this.cfg.auth?.commands;
    const { batch, timeoutMs } = this.cfg.authCommands ?? {};
    await cmdSendPair(this.driver, target, {
      shards: hook?.shards ?? 1,
      ...(batch !== undefined ? { batch } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      apply: async (at, rows) => {
        const source = this.shardName;
        if (!hook) throw new Error("no Auth commands sender: the app has no @freecorps/ember-auth Auth DO (or one before #235), so its commands wait");
        if (!source) throw new Error("this shard does not know its name yet");
        // Auth takes the source's authority from this name (§7.1), and what is stored is what callers said it is: only the
        // name of this very object is stated.
        if (!isShardId(this.env, this.ctx.id, source)) throw new Error(`this shard is not ${source}, the name it holds`);
        return hook.apply(this.env, at, source, rows);
      },
      backoff: (a) => this.cmdBackoff(a),
      onComplete: (fn, args) => {
        this.insertJob({ fn, args, kind: "mutation", runAt: Date.now() });
      },
      failed: (row, e) => {
        this.setMeta(AUTH_CMD_FAILED_META, String(Number(this.getMeta(AUTH_CMD_FAILED_META) ?? 0) + 1));
        console.warn(cmdFailedLine(row, e));
      },
    });
  }

  /** #235: `status().authCommands`. */
  private authCommandsStatus(): NonNullable<ShardStatus["authCommands"]> {
    return { pending: cmdPending(this.driver), failed: Number(this.getMeta(AUTH_CMD_FAILED_META) ?? 0), stuckAuthCommands: cmdStuck(this.driver, Date.now()) };
  }

  /** The inbox's next due user, a lineage sweep (now), or the restore audit's next try. */
  private inboxAlarmAt(): number | null {
    const at = [this.hasInbox() ? inboxNextAt(this.driver) : null, this.hasInbox() && inboxSweeping(this.driver) ? Date.now() : null, this.auditOwed(PROFILE_AUDIT)?.at ?? null].filter((t): t is number => t !== null);
    return at.length ? Math.min(...at) : null;
  }

  /**
   * RPC from an Auth shard's outbox: a delivery recorded (no app code runs) and acknowledged with `source`'s mark.
   * `lineage` (#396; absent from an Auth shard before it): its outbox's epoch, answered `InboxAnswer` (the mark and the
   * key recorded there, or a refusal of an older epoch). Without it the answer is the mark alone, as before, and a
   * delivery the inbox cannot order (the source has an epoch here) is refused by throwing: that sender retries it.
   */
  async authInbox(shard: string, source: number, rows: InboxDelivery[], lineage?: InboxLineage): Promise<number | InboxAnswer> {
    this.setShardName(shard);
    const n = this.cfg.auth?.appSync?.shards;
    if (!n || this.readOnlyStop) throw new Error("authInbox: this deployment has no Auth shards (N = 1), or the shard refuses to run");
    if (!Number.isSafeInteger(source) || source < 0 || source >= n || !Array.isArray(rows)) throw new Error(`authInbox: source ${source} is not an Auth shard of ${n}, or no rows`);
    if (lineage !== undefined && !isLineage(lineage)) throw new Error(`authInbox: invalid lineage ${JSON.stringify(lineage)} from Auth shard ${source}`);
    const had = this.hasInbox();
    const answer = this.driver.transaction(() => {
      if (!had) for (const q of INBOX_DDL) this.driver.exec(q);
      return lineage ? inboxRecord(this.driver, source, rows, lineage, Date.now()) : inboxRecord(this.driver, source, rows, undefined, Date.now());
    });
    this.inboxTables = true;
    this.nextInboxAt = undefined;
    this.armAlarm();
    return answer;
  }

  /** RPC (`ember auth events skip --kind profile`): a stuck user's newest row skipped and recorded, or `notStuck`. */
  async authInboxSkip(shard: string, userId: string, force = false): Promise<SkipAnswer> {
    this.setShardName(shard);
    if (this.readOnlyStop) throw new Error("authInboxSkip: the shard refuses to run: nothing was skipped");
    if (!this.hasInbox()) return { notStuck: true };
    const r = this.driver.transaction(() => inboxSkip(this.driver, userId, Date.now(), force));
    this.nextInboxAt = undefined;
    this.armAlarm();
    return r;
  }

  /** A restore audit owed (profile sync's or session events'): the marks to ask from, the Auth shards left to ask, the next try. */
  private auditOwed(key: AuditKey): InboxAudit | null {
    const v = this.getMeta(key);
    return v === null ? null : (JSON.parse(v) as InboxAudit);
  }

  /** The inboxes' marks now, for a bookmark about to be taken (null before any delivery: 0 everywhere). */
  private inboxMarksNow(): InboxMarks | null {
    const marks: InboxMarks | null = this.hasInbox() ? inboxMarks(this.driver) : null;
    return this.hasSessions() ? { ...marks, s: sessionMarks(this.driver) } : marks;
  }

  /**
   * In a restore's applied transaction (or an acceptance's: from 0): the audit is owed to every Auth shard, from the marks recorded with the bookmark
   * restored (never the marks held now: a delivery since the restart may have raised them, B2), merged with an audit
   * the restored state still owes (m1).
   */
  private oweInboxAudit(info: Pick<RestoreFinishInfo, "rows" | "bookmark">): void {
    const n = this.cfg.auth?.appSync?.shards;
    if (n) this.setMeta(PROFILE_AUDIT, JSON.stringify(inboxAuditOwed(n, info.rows, info.bookmark, this.auditOwed(PROFILE_AUDIT), crypto.randomUUID())));
    const m = this.cfg.auth?.sessionEvents?.shards;
    if (m) this.setMeta(SESSION_AUDIT, JSON.stringify(inboxAuditOwed(m, sessionBookmarkMarks(info.rows), info.bookmark, this.auditOwed(SESSION_AUDIT), crypto.randomUUID())));
    this.nextInboxAt = undefined;
    this.nextSessionAt = undefined;
  }

  /**
   * One alarm turn of the inbox: a page of the restore audit owed, then the due users, each in a transaction of its own.
   * Isolated from the rest of the alarm (review A m4): a throw here is logged, and the turn is retried by the next arm.
   */
  private async authInboxTurn(): Promise<void> {
    try {
      const appSync = this.cfg.auth!.appSync!;
      // #396: with the epoch each mark belongs to (an audit owed before #396 has none: asked as before).
      await this.authAuditTurn(PROFILE_AUDIT, (k, target, mark, after, epoch) => (epoch === undefined ? appSync.audit(this.env, k, target, mark, after) : appSync.audit(this.env, k, target, mark, after, epoch)));
      if (!this.hasInbox()) return;
      const sync = this.cfg.auth!.appSync!;
      // #396: a page of a lineage sweep (the users held from an Auth shard whose outbox has a newer epoch), each its own
      // transaction; the rows it writes are reconciled below with the other due users.
      if (inboxSweeping(this.driver)) this.driver.transaction(() => inboxSweep(this.driver, SWEEP_PAGE, sync.home, Date.now()));
      const due = inboxDueUsers(this.driver, Date.now(), MAX_JOBS_PER_ALARM);
      if (!due.length) return;
      if (this.gatedOnCatalog() && !(await this.catalogReadyForJobs())) {
        // Re-check C M-C1: the registration failed and nothing ran. The due rows wait `CATALOG_JOB_RETRY_MS`, no attempt
        // counted (as `deferMutationJobs`), so the alarm neither spins nor asks the catalog again before then.
        const now = Date.now();
        this.driver.transaction(() => inboxDefer(this.driver, now, now + CATALOG_JOB_RETRY_MS));
        return;
      }
      this.stuckWarned = 0;
      // A row is applied as it is picked, with no await in between (a delivery during one could replace it; a marker's wait
      // is followed by another pick). §5.2: a row
      // older than 7 days (or one recorded to be reconciled) is reconciled through the user's home (its id's tag), never
      // applied blindly: their homes are read together after (#396: `rows`, one call per home), then each is picked again.
      const late: InboxRow[] = [];
      const from = Date.now();
      for (const userId of due) {
        if (this.inboxCut(from)) break;
        const row = await this.applyInboxUser(userId);
        if (row) late.push(row);
      }
      if (!late.length) return;
      const answers = await this.readHomes(late.map((r) => r.args.user.id));
      for (const row of late) {
        const userId = row.args.user.id;
        const answer = answers.get(userId);
        if (!answer || "error" in answer) {
          this.driver.transaction(() => this.inboxFail(row, errInfo(answer ? new Error(answer.error) : new Error("no answer from the user's home"), "internal")));
          continue;
        }
        await this.applyInboxUser(userId, () => inboxReconciled(this.driver, row, answer, Date.now()));
      }
    } catch (e) {
      this.parts.fail("authEvents", e);
    } finally {
      this.nextInboxAt = undefined;
    }
  }

  /**
   * The current state of `userIds` from their homes: one call for all (`appSync.rows`, #396), else one per user (an
   * older hook). A failure is answered to the users it concerns (`{ error }`), never thrown.
   */
  private async readHomes(userIds: string[]): Promise<Map<string, AppSyncRead | { error: string }>> {
    const sync = this.cfg.auth!.appSync!;
    const out = new Map<string, AppSyncRead | { error: string }>();
    if (sync.rows) {
      try {
        const rs = await sync.rows(this.env, userIds);
        userIds.forEach((id, i) => out.set(id, rs[i] ?? { error: "no answer for this user" }));
      } catch (e) {
        for (const id of userIds) out.set(id, { error: errInfo(e, "internal").message });
      }
      return out;
    }
    for (const id of userIds) {
      try {
        out.set(id, await sync.row(this.env, id));
      } catch (e) {
        out.set(id, { error: errInfo(e, "internal").message });
      }
    }
    return out;
  }

  /**
   * One page per Auth shard still owed of the restore audit (M2) and due (each backs off alone, review B m-C), asked at
   * once, each call timed (re-check C C-3). A page
   * commits on the Auth shard before it answers; its cursor is stored here after; an Auth shard is cleared only once
   * its last page answered (#382 M2). The answers are written back in one transaction, and only into the audit this
   * turn read (review B M-B): a `restoreFinish` that owed a new audit during the awaits keeps it whole.
   */
  private async authAuditTurn(key: AuditKey, ask: (k: number, target: string, mark: number, after?: AuditCursor, epoch?: string | null) => Promise<AuditPage>): Promise<void> {
    const audit = this.auditOwed(key);
    const now = Date.now();
    if (!audit || audit.at > now || !this.shardName) return;
    const shardName = this.shardName;
    const answers = await auditCalls(
      auditDue(audit, now),
      (k) => ask(k, shardName, audit.marks[k] ?? 0, audit.after?.[k], audit.epochs ? (audit.epochs[k] ?? null) : undefined),
      AUDIT_CALL_TIMEOUT_MS,
      (k, e) => console.error(`ember: ${key === PROFILE_AUDIT ? "auth inbox" : "session events"} audit of Auth shard ${k} failed (retried): ${errInfo(e, "internal").message}`),
    );
    this.driver.transaction(() => {
      const next = auditAfterTurn(this.auditOwed(key), audit.id, answers, Date.now(), (t) => this.backoff(t));
      if (next) this.setMeta(key, JSON.stringify(next));
      else if (next === null) this.deleteMeta(key);
    });
  }

  /**
   * A failed attempt. The warning comes once per user, as it becomes stuck (its newest row's 10th failure), and at most
   * `STUCK_WARNINGS` per alarm turn, then one line with the rest (review A m3): `status().authInbox` has them all.
   */
  private inboxFail(row: InboxRow, e: { code: string; message: string }, count = true): void {
    const attempts = inboxFailed(this.driver, row, `${e.code}: ${e.message}`, Date.now(), (a) => this.backoff(a), count);
    if (!count || attempts !== STUCK_AFTER) return;
    this.stuckWarned++;
    if (this.stuckWarned <= STUCK_WARNINGS) console.warn(`ember: stuckProfileSync: user ${row.args.user.id}'s profile row failed ${attempts} times (retried; \`ember auth events skip\`): ${e.message}`);
    else if (this.stuckWarned === STUCK_WARNINGS + 1) console.warn(`ember: stuckProfileSync: more users became stuck in this turn (status().authInbox counts them)`);
  }

  /**
   * The user's newest row, applied, or answered when it is late (to be reconciled first). `before`: in the transaction that
   * picks it. After a sign of a kill it runs under a marker, picked again once that is durable. One that killed the shard the
   * last time waits for the end of the turn (`inboxLastTurn`: `last`).
   */
  private async applyInboxUser(userId: string, before?: () => void, last = false): Promise<InboxRow | null> {
    for (let marked: string | null = null; ; before = undefined) {
      const p = this.driver.transaction(() => (before?.(), inboxPick(this.driver, userId, Date.now())));
      if (!p) return null;
      if (p.late) return p.row;
      if (!last && subscriberKilled(p.row.error)) return this.inboxLast.push({ at: p.row.nextAt, run: () => this.applyInboxUser(userId, undefined, true) }), null;
      const { key } = p.row.args;
      if (key === marked || !this.inboxCareful(p.row.nextAt, p.row.error)) return this.applyInboxRow(p.row), null;
      marked = key;
      await this.markSubscriber({ lane: "profile", userId, source: p.row.source, key });
    }
  }

  // ------------------------------------------------------------------ subscribers that kill the shard (#235; as #505's jobs)

  private readonly subscriberKills = new SubscriberKills({ getMeta: (k) => this.getMeta(k), setMeta: (k, v) => this.setMeta(k, v), deleteMeta: (k) => this.deleteMeta(k), inTransaction: () => this.driver.depth > 0 });
  /** This alarm turn's inbox entries run one by one under a marker: from its start (a sign of a kill), or since the first that did. */
  private inboxMarking = false;
  /** The turn before found a marker. Lost with the instance: then the platform's retry, or an entry's age, is the sign. */
  private inboxSuspect = false;
  /** When this instance started. */
  private readonly startedAt = Date.now();
  /** An entry may have been due before that: read until none is, since what this instance writes never is. */
  private inboxMayBeOlder = true;

  /**
   * Whether an entry was due before this instance started: the one before may have died of it. The platform says so too, by
   * running the alarm again (`retry`), but not when something set the alarm anew right after the kill, as a delivery does.
   */
  private inboxOlder(): boolean {
    if (!this.inboxMayBeOlder) return false;
    const due = [this.cfg.auth?.appSync && this.hasInbox() ? inboxNextAt(this.driver) : null, this.cfg.auth?.sessionEvents && this.hasSessions() ? sessionNextAt(this.driver) : null];
    return (this.inboxMayBeOlder = due.some((at) => at !== null && at < this.startedAt));
  }

  /**
   * The auth inboxes' part of an alarm turn: profile sync's, then session events'. A subscriber that kills the shard (a CPU
   * or memory limit) takes back everything the turn did, its own attempt included. So once there is a sign of a kill each
   * entry runs under a marker, stored and durable before it (`markSubscriber`), as is then the outcome of the one before.
   * The turn that finds a marker (`recordSubscriberKill`) runs no subscriber: the shard's other work gets that turn whole.
   * Nothing is written while there is no sign.
   */
  private async authEventsTurn(retry: boolean, started = Date.now()): Promise<void> {
    this.inboxMarking = retry || this.inboxSuspect || this.inboxOlder();
    this.inboxTurnAt = started;
    const marks = this.inboxMarks;
    this.inboxLast = [];
    if (this.cfg.auth?.appSync) await this.authInboxTurn();
    if (this.cfg.auth?.sessionEvents) await this.authSessionsTurn();
    else this.forgetSessions();
    if (this.inboxLast.length) await this.inboxLastTurn();
    this.inboxSuspect = false;
    if (this.inboxMarks === marks) return;
    // A kill in a later task must not bring the last marker back.
    this.subscriberKills.clear();
    await this.ctx.storage.sync();
  }
  /**
   * The entries of both inboxes whose subscriber killed the shard the last time, the longest due first. One may be due again
   * already: before the others it would hold those up in every turn, and in an order of their own the ones of one inbox
   * those of the other, which may be healthy (a deploy at the wrong moment looks like a kill).
   */
  private async inboxLastTurn(): Promise<void> {
    const pass: SessionPass = { now: Date.now(), from: Date.now(), room: MAX_JOBS_PER_ALARM, asks: new Map(), last: true };
    try {
      for (const { run } of this.inboxLast.sort((a, b) => a.at - b.at)) {
        if (this.inboxCut(pass.from)) break;
        await run(pass);
      }
      await this.askAll(pass);
    } catch (e) {
      this.parts.fail("authEvents", e);
    }
    this.nextInboxAt = undefined;
    this.nextSessionAt = undefined;
  }
  /** Markers written by this instance. */
  private inboxMarks = 0;
  /** This turn's entries that wait for its end, each due since `at`. */
  private inboxLast: Array<{ at: number; run: (pass: SessionPass) => Promise<unknown> }> = [];
  /** When this alarm turn began. */
  private inboxTurnAt = 0;

  /**
   * Whether an entry due since `since` runs under a marker: a sign of a kill, its own lateness or last failure included. Late
   * is counted to the turn's start: what this turn waited for (an audit's call, the entries before) is no sign.
   */
  private inboxCareful(since: number, error: string | null): boolean {
    return this.inboxMarking || this.inboxTurnAt - since > LATE_JOB_MS || subscriberKilled(error);
  }

  /**
   * Whether an inbox that began at `from` starts no further entry: each under a marker is there because one may be close to
   * the shard's limits, and many slow ones would reach them together, with the last one blamed (as a job suspect's turn).
   * What it leaves is late in the next turn, and so runs under markers too.
   */
  private inboxCut(from: number): boolean {
    return this.inboxMarking && Date.now() - from > SUSPECTS_TURN_MS;
  }

  private async markSubscriber(m: SubscriberMark): Promise<void> {
    // The next entries too: this one's outcome is durable only with the next marker, or at the turn's end.
    this.inboxMarking = true;
    this.inboxMarks++;
    this.subscriberKills.mark(m);
    await this.ctx.storage.sync();
  }

  /** Whether a marker is there: the turn that wrote it died, and its entry, if still there, has failed once more. */
  private async recordSubscriberKill(): Promise<boolean> {
    const m = this.subscriberKills.read();
    if (!m) return false;
    this.inboxSuspect = true;
    let attempts = 0;
    try {
      this.driver.transaction(() => {
        const now = Date.now();
        const error = `${SUBSCRIBER_KILLED.code}: ${SUBSCRIBER_KILLED.message}`;
        const delay = (a: number) => this.backoff(a);
        if (m.lane === "session" && this.hasSessions()) {
          const e = sessionHead(this.driver, m.userId, m.source);
          if (e?.args.key === m.key) attempts = sessionFailed(this.driver, e, error, now, delay);
        } else if (m.lane === "profile" && this.hasInbox()) {
          const p = inboxPick(this.driver, m.userId, now);
          if (p?.row.args.key === m.key) attempts = inboxFailed(this.driver, p.row, error, now, delay);
        }
        this.subscriberKills.clear();
      });
    } catch (e) {
      console.error(`ember: the subscriber that ran when the shard stopped could not be recorded: ${errInfo(e, "internal").message}`);
      this.subscriberKills.clear();
    }
    this.nextInboxAt = undefined;
    this.nextSessionAt = undefined;
    await this.ctx.storage.sync();
    if (attempts) console.warn(`ember: ${m.lane === "session" ? "session events" : "auth inbox"}: user ${m.userId}: ${SUBSCRIBER_KILLED.message}; attempt ${attempts} counted${attempts >= STUCK_AFTER ? ` (\`ember auth events skip --kind ${m.lane}\`)` : ""}`);
    return true;
  }

  /** The app's `internal.users.sync` for one row, under `_ember_auth_sync`'s check, in one transaction (as a mutation job). */
  private applyInboxRow(row: InboxRow): void {
    const { event, user, key } = row.args;
    this.applyAuthRow(row.fn, { event, user, key }, () => inboxApplied(this.driver, row, Date.now()), (e, count) => this.inboxFail(row, e, count));
  }

  /**
   * Runs the app's internal mutation `name` for a row an Auth object sent, in one transaction with `applied` (what
   * records it as such), or with `failed` when it throws (`count` false: nothing ran). Answers whether it committed.
   */
  private applyAuthRow(name: string, args: unknown, applied: () => void, failed: (e: { code: string; message: string }, count: boolean) => void): boolean {
    this.warmAll();
    let committed: { v: number; changes: RowChange[] } | null = null;
    let cmds = false;
    try {
      committed = this.committing(() => this.driver.transaction(() => {
        const [r] = this.engine.runMutationBatch([{ name, args, ctx: SYSTEM }]);
        if (!r) throw new Error("engine returned no result");
        if (!r.ok) {
          failed(r.error, true);
          return null;
        }
        const v = this.recordCommit(r.changes, r.scheduled, r.cancelled ?? [], applied);
        if (r.authCommands) cmds = true;
        return { v, changes: r.changes };
      }));
    } catch (e) {
      this.ringPending = null;
      // The replicas' pause refused the commit: nothing ran, so it is not an attempt (#370 A-M1).
      this.driver.transaction(() => failed(errInfo(e, "internal"), !isPauseError(e)));
    }
    if (committed) {
      this.applyRing();
      if (cmds) this.authCommandsWritten();
      if (committed.changes.length) this.lastWrite = Date.now();
      this.version = committed.v;
      this.publish(committed.v, committed.changes);
      if (this.touchesExternal(committed.changes)) this.kickOutbox();
    } else this.ringPending = null;
    return committed !== null;
  }

  // ------------------------------------------------------------------ session events (#235, auth-commands.md §9)

  /** Whether the session events' tables exist here (a first delivery creates them): read only where the app subscribes. */
  private hasSessions(): boolean {
    if (!this.cfg.auth?.sessionEvents || this.readOnlyStop) return false;
    this.sessionTables ??= this.driver.exec("SELECT 1 AS x FROM pragma_table_info('_ember_auth_sev') LIMIT 1").rows.length > 0;
    return this.sessionTables;
  }

  /** Once per instance, where the app does not subscribe: what it left waiting when it did goes (`sessionForget`). */
  private forgetSessions(): void {
    if (this.sessionsForgotten || this.readOnlyStop) return;
    if (this.driver.exec("SELECT 1 AS x FROM pragma_table_info('_ember_auth_sev') LIMIT 1").rows.length) this.driver.transaction(() => sessionForget(this.driver));
    this.sessionsForgotten = true;
  }

  /** The next due user, the users of an older epoch (now), or the restore audit's next try. */
  private sessionAlarmAt(): number | null {
    const has = this.hasSessions();
    const at = [has ? sessionNextAt(this.driver) : null, has && sessionSweeping(this.driver) ? Date.now() : null, this.auditOwed(SESSION_AUDIT)?.at ?? null].filter((t): t is number => t !== null);
    return at.length ? Math.min(...at) : null;
  }

  /**
   * RPC from an Auth object's session queue: a delivery recorded (no app code runs), answered as `authInbox` answers one
   * with a lineage. A queue, a mark and an epoch of its own: neither this nor `authInbox` tells the other of a restore.
   */
  async authSessionEvents(shard: string, source: number, rows: SessionDelivery[], lineage: InboxLineage): Promise<InboxAnswer> {
    this.setShardName(shard);
    const n = this.cfg.auth?.sessionEvents?.shards;
    if (!n || this.readOnlyStop) throw new Error("authSessionEvents: this deployment subscribes to no session events, or the shard refuses to run");
    if (!Number.isSafeInteger(source) || source < 0 || source >= n || !Array.isArray(rows)) throw new Error(`authSessionEvents: source ${source} is not an Auth object of ${n}, or no rows`);
    if (!isLineage(lineage)) throw new Error(`authSessionEvents: invalid lineage ${JSON.stringify(lineage)} from Auth object ${source}`);
    const had = this.hasSessions();
    const answer = this.driver.transaction(() => {
      if (!had) for (const q of SESSION_INBOX_DDL) this.driver.exec(q);
      const behind = sessionBehind(this.driver, source, rows, lineage);
      const a = sessionRecord(this.driver, source, rows, lineage, Date.now());
      if (behind !== null && !("refused" in a)) {
        console.warn(`ember: session events: rows from Auth object ${source} above ${behind} are missing here (this shard was restored, or lost them): their users are asked for`);
        this.setMeta(SESSION_AUDIT, JSON.stringify(auditAlso(this.auditOwed(SESSION_AUDIT), source, behind, lineage.epoch, crypto.randomUUID())));
      }
      return a;
    });
    this.sessionTables = true;
    this.nextSessionAt = undefined;
    this.armAlarm();
    return answer;
  }

  /** RPC (`ember auth events skip --kind session`): the event a stuck user fails on, skipped and recorded, or `notStuck`. */
  async authSessionSkip(shard: string, userId: string, force = false): Promise<SessionSkipAnswer> {
    this.setShardName(shard);
    if (this.readOnlyStop) throw new Error("authSessionSkip: the shard refuses to run: nothing was skipped");
    if (!this.hasSessions()) return { notStuck: true };
    const r = this.driver.transaction(() => sessionSkip(this.driver, userId, Date.now(), force));
    this.nextSessionAt = undefined;
    this.armAlarm();
    return r;
  }

  /**
   * One alarm turn of the session events: a page of the restore audit, a page of the users of an older epoch, then the due
   * users, each event in a transaction of its own, and last the resyncs they ask for, one call per Auth object. Isolated
   * from the rest of the alarm, as `authInboxTurn` is.
   */
  private async authSessionsTurn(): Promise<void> {
    try {
      const hook = this.cfg.auth!.sessionEvents!;
      await this.authAuditTurn(SESSION_AUDIT, (k, target, mark, after, epoch) => hook.audit(this.env, k, target, mark, after, epoch ?? null));
      if (!this.hasSessions()) return;
      const now = Date.now();
      if (sessionSweeping(this.driver)) this.driver.transaction(() => sessionSweep(this.driver, now));
      const due = sessionDue(this.driver, now, MAX_JOBS_PER_ALARM);
      if (!due.length) return;
      if (this.gatedOnCatalog() && !(await this.catalogReadyForJobs())) {
        const at = Date.now();
        this.driver.transaction(() => sessionDefer(this.driver, at, at + CATALOG_JOB_RETRY_MS));
        return;
      }
      this.stuckWarned = 0;
      const pass: SessionPass = { now, from: Date.now(), room: MAX_JOBS_PER_ALARM, asks: new Map(), last: false };
      for (const user of due) {
        if (this.inboxCut(pass.from)) break;
        await this.applySessionUser(user, pass);
      }
      await this.askAll(pass);
    } catch (e) {
      this.parts.fail("authEvents", e);
    } finally {
      this.nextSessionAt = undefined;
    }
  }

  /**
   * A user's events in a row while they apply; one that fails has backed off, and what is left past `room` is still due. One
   * that killed the shard the last time waits for the end of the turn (`inboxLastTurn`: `last`).
   */
  private async applySessionUser({ userId, source, at }: { userId: string; source: number; at: number }, pass: SessionPass): Promise<void> {
    for (let marked: string | null = null; pass.room > 0; ) {
      const t = this.driver.transaction(() => sessionPick(this.driver, userId, source, pass.now));
      if (t && "ask" in t) pass.asks.set(source, [...(pass.asks.get(source) ?? []), { userId, reason: t.ask }]);
      if (!t || "ask" in t) return;
      if (!pass.last && subscriberKilled(t.apply.state.error)) {
        return void this.inboxLast.push({ at, run: (last) => this.applySessionUser({ userId, source, at }, last) });
      }
      const { key } = t.apply.args;
      if (key !== marked && this.inboxCut(pass.from)) return;
      if (key !== marked && this.inboxCareful(at, t.apply.state.error)) {
        // Picked again after the wait: a delivery, or a skip, may have changed what comes next.
        marked = key;
        await this.markSubscriber({ lane: "session", userId, source, key });
        continue;
      }
      pass.room--;
      if (!this.applySessionEntry(t.apply)) return;
    }
  }

  private async askAll({ asks, now }: SessionPass): Promise<void> {
    await Promise.all([...asks].map(([source, users]) => this.askSessions(this.cfg.auth!.sessionEvents!, source, users, now)));
  }

  /** The resyncs `users` ask of `source`, a page per call, each bounded; the first that fails backs the source off. */
  private async askSessions(hook: NonNullable<NonNullable<EmberConfig["auth"]>["sessionEvents"]>, source: number, users: Array<{ userId: string; reason: ResyncReason }>, askedAt: number): Promise<void> {
    for (let i = 0; i < users.length; i += SESSION_ASK_PAGE) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const call = hook.resync(this.env, source, this.shardName!, users.slice(i, i + SESSION_ASK_PAGE));
        call.catch(() => {}); // an answer after the timeout is dropped: its resyncs come as any delivery
        await Promise.race([call, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${AUDIT_CALL_TIMEOUT_MS} ms`)), AUDIT_CALL_TIMEOUT_MS)))]);
      } catch (e) {
        console.error(`ember: session events: Auth object ${source} did not take a resync request (retried): ${errInfo(e, "internal").message}`);
        this.driver.transaction(() => sessionAskFailed(this.driver, source, users.slice(i).map((u) => u.userId), askedAt, Date.now(), (t) => Math.min(this.backoff(t), SESSION_GAP_MS)));
        return;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.driver.transaction(() => sessionAsked(this.driver, source));
  }

  /** One entry: the app's subscriber (nothing to run for a deleted user it knows of), recorded with it. Answers whether it applied. */
  private applySessionEntry(e: SessionEntry): boolean {
    const event = sessionEvent(e);
    if (event) return this.applyAuthRow(e.fn, event, () => sessionApplied(this.driver, e, Date.now()), (err, count) => this.sessionFail(e, err, count));
    this.driver.transaction(() => sessionApplied(this.driver, e, Date.now()));
    return true;
  }

  /** A failed attempt, warned about as `inboxFail` does: once per user, `STUCK_WARNINGS` per turn. */
  private sessionFail(e: SessionEntry, err: { code: string; message: string }, count: boolean): void {
    const attempts = sessionFailed(this.driver, e, `${err.code}: ${err.message}`, Date.now(), (a) => this.backoff(a), count);
    if (!count || attempts !== STUCK_AFTER) return;
    this.stuckWarned++;
    if (this.stuckWarned <= STUCK_WARNINGS) console.warn(`ember: stuckSessionEvents: user ${e.state.userId}'s ${e.args.kind} event failed ${attempts} times (retried; \`ember auth events skip --kind session\`): ${err.message}`);
    else if (this.stuckWarned === STUCK_WARNINGS + 1) console.warn("ember: stuckSessionEvents: more users became stuck in this turn (status().authSessions counts them)");
  }

  /**
   * The lease of an action job handed to the Queue: its `action({ leaseMs })`, else `scheduler.actionLeaseMs`, never
   * under 1 s (a lease already due would run the job here in the very turn that dispatched it).
   */
  private actionLease(fn: string): number {
    const lease = actionDispatch(this.cfg, fn).leaseMs ?? this.cfg.scheduler?.actionLeaseMs ?? ACTION_LEASE_MS;
    return Math.max(MIN_ACTION_LEASE_MS, Number.isFinite(lease) ? lease : ACTION_LEASE_MS);
  }

  /** `action({ atMostOnce: true })`: a run that began never begins again (`beganOnce`). */
  private atMostOnce(fn: string): boolean {
    return actionDispatch(this.cfg, fn).atMostOnce === true;
  }

  /**
   * Action jobs go to the `EMBER_ACTIONS` queue (or `config.dispatchAction`) and run in the Worker's queue consumer,
   * under a lease: the row stays (`dispatched`, then `claimed` by the consumer) until the consumer reports the outcome
   * (`settleActionJob`). A lease that runs out (a Queue that accepted the message and stalls, a consumer that died)
   * brings the job back here, and it runs in this alarm turn. Without a queue, or for `action({ dispatch: "shard" })`,
   * they always run here (the action reaches this shard directly, others by RPC).
   */
  /** The action job goes to the Queue now (not back from an expired lease, not `dispatch: "shard"`, has an id). */
  private queuesAction(job: Record<string, unknown>): boolean {
    if (job.state === "dispatched" || job.state === "claimed" || job.job_id === null) return false;
    if (!(this.cfg.dispatchAction || this.env.EMBER_ACTIONS)) return false;
    return actionDispatch(this.cfg, job.fn as string).dispatch !== "shard";
  }

  /**
   * Due action jobs handed to `EMBER_ACTIONS` together: one transaction leases them all, one `sendBatch` (when the
   * queue has it and no `dispatchAction` overrides the send) carries them; else one send each, as `runActionJob`.
   */
  private async dispatchActionJobs(jobs: Array<Record<string, unknown>>, route: QueueRoute): Promise<void> {
    const shard = this.shardName ?? "";
    const queue = route.producer as ActionQueue | undefined;
    if (this.cfg.dispatchAction || !queue || typeof queue.sendBatch !== "function") {
      for (const job of jobs) await this.runActionJob(job, route, false); // sent, never run here
      return;
    }
    this.warmAll();
    const now = Date.now();
    const messages = this.driver.transaction(() =>
      jobs.map((job) => {
        const fn = job.fn as string;
        this.driver.exec("UPDATE _jobs SET state = 'dispatched', run_at = ?, updated_at = ? WHERE id = ?", now + this.actionLease(fn), now, job.id as number);
        this.jobChanged(job.job_id as string | null);
        return { body: { shard, jobId: job.job_id as string, fn, ...queueArgs(job), attempt: (job.attempts as number) + 1, lease: true } satisfies ActionJobMessage };
      }),
    );
    // Queues takes at most 100 messages and 256 KB per `sendBatch`: split by size too (one too large alone fails alone).
    const groups: number[][] = [];
    const oversized = new Set<number>();
    let bytes = 0;
    messages.forEach((m, i) => {
      const size = sendBytes(jobs[i]!, m.body);
      const last = groups[groups.length - 1];
      // Over the per-message limit (128 KB): alone, so its rejection fails only it (and the next starts a group).
      if (size > SEND_MESSAGE_BYTES) {
        groups.push([i]);
        oversized.add(i);
        bytes = SEND_BATCH_BYTES;
      } else if (!last || bytes + size > SEND_BATCH_BYTES) {
        groups.push([i]);
        bytes = size;
      } else {
        last.push(i);
        bytes += size;
      }
    });
    for (const g of groups) {
      const batch = g.map((i) => messages[i]!);
      const failure = await sendRouted(this.env, "actions", shard, route, g.length, (q) => (q as ActionQueue).sendBatch!(batch));
      if (!failure) {
        this.dispatchOk();
        continue;
      }
      const error = errInfo(failure.error, "dispatch_failed");
      this.driver.transaction(() => {
        // Over the per-message limit (alone in its group): no queue ever takes it, so it is charged (`maxAttempts`
        // ends it). Any other failed send is the queue's: the jobs never ran, nothing charged.
        if (g.length === 1 && oversized.has(g[0]!)) this.failJob(jobs[g[0]!]!, error, now);
        else this.deferDispatch(g.map((i) => jobs[i]!), error, now);
      });
    }
  }

  /**
   * `route`: the shard's action route for this alarm turn (computed once per turn, `routeQueue`). `careful`: after a sign
   * of a kill, its `running` row is made durable before it runs in the shard (#505). Returns whether it ran here.
   */
  private async runActionJob(job: Record<string, unknown>, route: QueueRoute | undefined, careful: boolean): Promise<boolean> {
    const fn = job.fn as string;
    let args: unknown;
    try {
      args = parse(job.args as string);
    } catch (e) {
      // Thrown from here, it would end the turn, and every turn after it.
      this.driver.transaction(() => this.failJob(job, errInfo(e, "internal")));
      return false;
    }
    const msg: ActionJobMessage = {
      shard: this.shardName ?? "",
      jobId: (job.job_id as string | null) ?? `#${job.id as number}`,
      fn,
      args,
      attempt: (job.attempts as number) + 1,
    };
    const leaseOver = job.state === "dispatched" || job.state === "claimed";
    const queue = this.cfg.dispatchAction || this.env.EMBER_ACTIONS;
    // Its row changes below (dispatched or running): dormant subscriptions run first.
    this.warmAll();
    if (!leaseOver && queue && actionDispatch(this.cfg, fn).dispatch !== "shard" && job.job_id !== null) {
      const now = Date.now();
      // The row stays as the lease: the alarm finds it again if nobody reports back in time.
      this.driver.exec("UPDATE _jobs SET state = 'dispatched', run_at = ?, updated_at = ? WHERE id = ?", now + this.actionLease(fn), now, job.id as number);
      this.jobChanged(job.job_id as string | null);
      const leased: ActionJobMessage = { ...msg, lease: true };
      let failure: { error: unknown } | null = null;
      // `config.dispatchAction` overrides the queue (and its partitions).
      if (this.cfg.dispatchAction) {
        try {
          await this.cfg.dispatchAction(this.env, leased);
        } catch (error) {
          failure = { error };
        }
      } else {
        const { args: _parsed, ...rest } = leased;
        const body = { ...rest, ...queueArgs(job) };
        const r = route ?? routeQueue(this.env, "actions", msg.shard);
        failure = await sendRouted(this.env, "actions", msg.shard, r, 1, (q) => (q as ActionQueue).send(body));
      }
      if (!failure) {
        this.dispatchOk();
        return false;
      }
      const error = errInfo(failure.error, "dispatch_failed");
      // Over the per-message limit: charged, as in `dispatchActionJobs`; any other failed dispatch is not.
      this.driver.transaction(() => (sendBytes(job) > SEND_MESSAGE_BYTES ? this.failJob(job, error, now) : this.deferDispatch([job], error, now)));
      return false;
    }
    if (leaseOver) console.warn(`ember: action job ${msg.jobId} (${fn}) not finished by the queue within its lease; running it in the shard`);
    this.runningHere.add(job.id as number);
    const once = this.atMostOnce(fn);
    let began = false;
    let refused = false;
    /** The handler is next: from here on an `atMostOnce` run never begins again, and that is saved before it runs. */
    const begin = async (): Promise<boolean> => {
      if (once) {
        const here = "WHERE id = ? AND job_id IS ? AND state = 'running'";
        const of = [job.id as number, job.job_id as string | null] as const;
        // (Given back or deleted while its module loaded.)
        this.driver.exec(`UPDATE _jobs SET run_at = ?, last_error = ? ${here}`, Date.now() + RUNNING_RECOVERY_MS, BEGAN_ONCE, ...of);
        this.jobChanged(job.job_id as string | null);
        this.armAlarm();
        await this.syncBeforeJobs();
        refused = !this.driver.exec(`SELECT 1 AS x FROM _jobs ${here}`, ...of).rows.length;
      }
      return (began = !refused);
    };
    try {
      // Mark running first so a concurrent alarm retry (or a late claim from the queue) cannot run it twice, with the
      // moment it is given back if this object dies mid-run (the alarm stays armed for it).
      const started = Date.now();
      this.driver.exec("UPDATE _jobs SET state = 'running', run_at = ?, updated_at = ? WHERE id = ?", started + RUNNING_RECOVERY_MS, started, job.id as number);
      this.jobChanged(job.job_id as string | null);
      // If the object dies mid-run, this alarm brings the job back. Both are durable at the action's first I/O, which
      // waits for them; an action that kills before that takes them with it, so after a sign of a kill they are first.
      this.armAlarm();
      if (careful) {
        await this.syncBeforeJobs();
        // Deleted meanwhile (its row number may be another job's).
        if (!this.driver.exec("SELECT 1 AS x FROM _jobs WHERE id = ? AND job_id IS ? AND state = 'running'", job.id as number, job.job_id as string | null).rows.length) return true;
      }
      if (JOB_TEST_FLAG && jobKillTest.kill?.(fn, job.args as string)) this.ctx.abort("test: the isolate died in an action");
      const out = await this.actionRunner().run(fn, msg.args, msg.shard, null, { internal: true, system: true, begin, ...(job.job_id === null ? {} : { job: msg.jobId }) });
      if (refused) return true;
      if (!out.ok) throw Object.assign(new Error(out.error.message), { code: out.error.code });
      this.succeedJob(job);
    } catch (e) {
      this.driver.transaction(() => this.failJob(job, errInfo(e, "action_failed"), undefined, once && began ? "ends" : true));
    } finally {
      this.runningHere.delete(job.id as number);
    }
    // Its outcome is committed before anything else runs: undone by a later kill, the job would be counted as lost.
    await new Promise((next) => setTimeout(next, 0));
    return true;
  }

  /**
   * An action job still `running` past its time. One this instance runs is given back uncounted, as it always was. Any
   * other was lost with its instance (a limit, a restart): that counts an attempt, and only the second loss in a row
   * may be its last (#505). An `atMostOnce` one is waited for while this instance runs it, and a loss ends it, here or in
   * the Queue's consumer (whose run is `running` too, until its lease ends: `beginActionJob`).
   */
  private giveBackLostActions(): void {
    const now = Date.now();
    for (const job of this.driver.exec("SELECT * FROM _jobs WHERE state = 'running' AND run_at <= ?", now).rows) {
      const once = beganOnce(job);
      if (this.runningHere.has(job.id as number)) {
        // (Also one whose module still loads: given back, it would run beside itself.)
        if (once || this.atMostOnce(job.fn as string)) {
          this.driver.exec("UPDATE _jobs SET run_at = ? WHERE id = ?", now + RUNNING_RECOVERY_MS, job.id as number);
          this.jobChanged(job.job_id as string | null);
          continue;
        }
        this.driver.exec("UPDATE _jobs SET state = 'pending', run_at = ? WHERE id = ?", now, job.id as number);
        this.jobChanged(job.job_id as string | null);
        continue;
      }
      this.driver.transaction(() => (once ? this.failJob(job, JOB_LOST, undefined, "ends") : this.failJob(job, JOB_KILLED, undefined, wasKilled(job))));
      this.reportKill(job, 1, now, once ? JOB_LOST : JOB_KILLED);
    }
  }

  /**
   * The queue consumer claims a leased action job before running it: true when the job is still waiting for it
   * (`dispatched`), which then becomes `claimed` with a fresh lease. False when it was cancelled, already ran here
   * after its lease ran out, or another delivery claimed it: the consumer acks the message without running it.
   * One job: `claimActionJobs` with one id (kept for Workers of the runtime before it, mid-deploy).
   */
  async claimActionJob(shard: string, jobId: string): Promise<{ run: boolean }> {
    const [r] = await this.claimActionJobs(shard, [jobId]);
    return { run: r?.run === true };
  }

  /**
   * `claimActionJob` for every job of a Queue batch that belongs to this shard: one RPC (one DO request) for all of
   * them, each claimed or refused on its own, in order. `leaseMs`: the lease each claim got, `leaseUntil` when it ends
   * (this DO's clock, ms): the consumer leaves a job it could not start in time to the shard (see `settleActionJobs`)
   * and reports the outcomes before the lease ends. `leaseUntil` also names the claim (`settleActionJobs`).
   * `begins`: the consumer calls `beginActionJob` where the claim says `begin` (an `atMostOnce` action). For one of the
   * runtime before it, the run of such a job begins with its claim.
   */
  async claimActionJobs(shard: string, jobIds: string[], begins = false): Promise<ActionJobClaim[]> {
    this.setShardName(shard);
    if (!Array.isArray(jobIds) || jobIds.length > MAX_LEASE_BATCH || !jobIds.every((j) => typeof j === "string")) {
      throw new EmberError("InvalidArgument", `claimActionJobs: at most ${MAX_LEASE_BATCH} job ids`);
    }
    if (this.refused) {
      // Nothing runs on a refused shard (a refused migration: the old schema under the new code; RuntimeSchemaTooNew).
      // Never `run: true` here, and the message is acked: the row is left as it is (`dispatched`, its lease in
      // `run_at`), and once a fixed deploy serves the shard the lease runs out and the alarm (kept armed while refused,
      // see `alarm`) runs the job in the shard (at least once).
      console.warn(`ember: action jobs ${jobIds.join(", ")} not claimed: shard ${shard} is refused (${this.refused.code}); their lease brings them back`);
      return jobIds.map(() => ({ run: false }));
    }
    const known = this.nextJobAt;
    let sooner = false;
    let earliestOld = Infinity;
    const out = jobIds.map((jobId): ActionJobClaim => {
      const row = this.driver.exec("SELECT fn, run_at FROM _jobs WHERE job_id = ? AND state = 'dispatched'", jobId).rows[0];
      if (!row) return { run: false };
      this.warmAll();
      const now = Date.now();
      const leaseMs = this.actionLease(row.fn as string);
      const lease = now + leaseMs;
      const once = this.atMostOnce(row.fn as string);
      if (once && !begins) this.driver.exec("UPDATE _jobs SET state = 'running', run_at = ?, updated_at = ?, last_error = ? WHERE job_id = ? AND state = 'dispatched'", lease, now, BEGAN_ONCE, jobId);
      else this.driver.exec("UPDATE _jobs SET state = 'claimed', run_at = ?, updated_at = ? WHERE job_id = ? AND state = 'dispatched'", lease, now, jobId);
      this.jobChanged(jobId);
      // A lease shorter than the dispatched one (a deploy shortened `leaseMs` in between): the alarm must come sooner.
      if (lease < (row.run_at as number)) sooner = true;
      earliestOld = Math.min(earliestOld, row.run_at as number);
      return { run: true, leaseMs, leaseUntil: lease, checked: true, ...(begins ? { begin: once } : {}) };
    });
    if (sooner) this.armAlarm(undefined, true);
    // No arm: a claim moves its row's time later (its fresh lease). The alarm armed for the dispatched leases (or
    // anything sooner) stays; an early alarm finds nothing due and arms again from the tables. Another job sooner
    // than every claimed row's old lease keeps the cached next time exact (`known` is the MIN over every row, the
    // refused ones included, and a refused row's time did not move: it is never sooner than `known`).
    else if (known !== undefined && known !== null && known < earliestOld) this.nextJobAt = known;
    return out;
  }

  /**
   * The consumer is about to run the handler of an `atMostOnce` job that it claimed until `leaseUntil`: from here on the
   * job never runs again. False: the claim is over (its lease ran out and the job is the shard's), and it must not run.
   * The lease starts anew, for the run alone, and names the claim from now on. The answer leaves once the row is saved.
   */
  async beginActionJob(shard: string, jobId: string, leaseUntil: number): Promise<ActionJobClaim> {
    this.setShardName(shard);
    if (this.refused) return { run: false };
    const row = this.driver.exec("SELECT id, fn FROM _jobs WHERE job_id = ? AND state = 'claimed' AND run_at = ?", jobId, leaseUntil).rows[0];
    if (!row) return { run: false };
    this.warmAll();
    const known = this.nextJobAt;
    const now = Date.now();
    const leaseMs = this.actionLease(row.fn as string);
    // Later than the claim's, so that a report of the claim is never one of the run; no alarm has to come sooner.
    const lease = Math.max(now + leaseMs, leaseUntil + 1);
    this.driver.exec("UPDATE _jobs SET state = 'running', run_at = ?, updated_at = ?, last_error = ? WHERE id = ?", lease, now, BEGAN_ONCE, row.id as number);
    this.jobChanged(jobId);
    if (known !== undefined && known !== null && known < leaseUntil) this.nextJobAt = known;
    return { run: true, leaseMs, leaseUntil: lease, checked: true };
  }

  /**
   * The outcome of a claimed action job: done (the row goes), or failed (retried here with backoff, or `failed` after
   * `maxAttempts`, like any job). A job no longer claimed (its lease ran out and it ran here) is left alone.
   * One job: `settleActionJobs` with one outcome (kept for Workers of the runtime before it, mid-deploy).
   */
  async settleActionJob(shard: string, jobId: string, error: { code: string; message: string } | null): Promise<void> {
    await this.settleActionJobs(shard, [{ jobId, error }]);
  }

  /**
   * `settleActionJob` for the outcomes of a Queue batch on this shard, in one RPC, each settled on its own and in
   * order (one alarm arm at most for all). `released`: the consumer claimed the job but did not start it before half
   * its lease was gone (a long batch); its lease ends now, and the alarm runs it in the shard (as when the lease runs
   * out, without waiting for it), with no attempt counted.
   *
   * An outcome that names its claim (`leaseUntil`) is taken only while that claim is the job's current one, so a report
   * sent again after its answer was lost never settles a later claim (#566). The claim is the row's `run_at`: while a job
   * is `claimed`, only the claim and `released` write it (and `beginActionJob`, which makes it `running`, with the lease
   * that names it from then on). A later claim's lease ends at another time: after the earlier
   * lease, or, when that claim was `released`, maybe before it (a deploy shortened `leaseMs`). `stale`: the jobs whose
   * outcome named a claim that is over. `failed`: those whose outcome could not be written, which does not hold
   * back the others; a consumer that names no claim is told by a throw, at the end.
   */
  async settleActionJobs(shard: string, outcomes: ActionJobOutcome[]): Promise<SettleAnswer> {
    this.setShardName(shard);
    // The consumer logs it and acks: the jobs are still `claimed`, and run again when their lease runs out (at least once).
    this.assertNotAhead();
    if (!Array.isArray(outcomes) || outcomes.length > MAX_LEASE_BATCH) throw new EmberError("InvalidArgument", `settleActionJobs: at most ${MAX_LEASE_BATCH} outcomes`);
    const known = this.nextJobAt;
    const cached = known !== undefined && known !== null && this.lastArmed !== undefined;
    let settled = false;
    let arm = false;
    const stale: string[] = [];
    const failed: NonNullable<SettleAnswer["failed"]> = [];
    let thrown: unknown;
    const settle = (o: ActionJobOutcome) => {
      const found = this.driver.exec("SELECT * FROM _jobs WHERE job_id = ? AND state IN ('claimed', 'running')", o.jobId).rows[0];
      // (`running`: an `atMostOnce` one that began in a consumer; any other runs in the shard.)
      const job = found && (found.state === "claimed" || (beganOnce(found) && !this.runningHere.has(found.id as number))) ? found : undefined;
      if (typeof o.leaseUntil === "number" && job?.run_at !== o.leaseUntil) {
        stale.push(o.jobId);
        return;
      }
      if (!job) return;
      settled = true;
      if ("released" in o && o.released === true) {
        this.warmAll();
        const now = Date.now();
        // Its lease ends now: this alarm runs it in the shard, as a lease that ran out (no attempt counted). (`running`: a
        // consumer of the runtime before `beginActionJob`, which did not begin it either.)
        this.driver.exec("UPDATE _jobs SET state = 'claimed', run_at = ?, updated_at = ?, last_error = CASE WHEN state = 'running' THEN NULL ELSE last_error END WHERE id = ?", now, now, job.id as number);
        this.jobChanged(o.jobId);
        arm = true;
        return;
      }
      const error = "error" in o ? o.error : null;
      if (error === null) {
        this.succeedJob(job);
        // The row leaves the queue: when another job comes sooner than its lease, the next time is unchanged (no arm).
        if (!cached || !(known! < (job.run_at as number))) arm = true;
      } else {
        this.driver.transaction(() => this.failJob(job, error, undefined, beganOnce(job) ? "ends" : true));
        arm = true;
      }
    };
    for (const o of outcomes) {
      if (!o || typeof o.jobId !== "string") continue;
      try {
        settle(o);
      } catch (e) {
        thrown ??= e;
        failed.push({ jobId: o.jobId, message: errorInfo(e).message, ...(e instanceof EmberError ? { final: true as const } : {}) });
        settled = arm = true; // its row is as it was, `claimed`: the alarm of its lease stands
      }
    }
    const answer = (): SettleAnswer => {
      if (failed.length && !outcomes.every((o) => typeof o?.leaseUntil === "number")) throw thrown;
      return failed.length ? { stale, failed } : { stale };
    };
    if (!settled) return answer();
    // A settled job released the rows it leased (due-indexes.md §8.2): their next time may come first.
    if (this.due.needsArm) arm = true;
    if (!arm) {
      this.nextJobAt = known;
      return answer();
    }
    this.armAlarm(undefined, true);
    return answer();
  }

  /**
   * What the action jobs of the current alarm turn share, which run one after another: the Durable Object RPC budget of
   * one invocation (catalog §6.1, the platform's cap), and the wait for shards on another version of the app (behind.ts),
   * since the rest of the turn waits behind them.
   */
  private alarmRun: { budget: RpcBudget; behind: BehindWait } | null = null;

  /** Actions run from this shard: calls to this shard skip the RPC hop, so they are not counted against the cap. */
  private actionRunner(): ActionRunner {
    // Called directly, so in the scope of the action: what a query or a mutation refuses here is not the action's.
    const self = new Proxy<ShardApi>(this, {
      get: (shard, name) => {
        const f = Reflect.get(shard, name) as unknown;
        return typeof f === "function" ? (...args: unknown[]) => outsideAction(() => Reflect.apply(f, shard, args) as unknown) : f;
      },
    });
    const raw = (shard: string) => (shard === this.shardName ? self : (shardStub(this.env, this.cfg.schema.manifest, shard) as unknown as ShardApi));
    return new ActionRunner(this.cfg, this.env, raw, { ...(this.shardName ? { local: this.shardName, misnamed: !isShardId(this.env, this.ctx.id, this.shardName) } : {}), ...this.alarmRun });
  }

  /** The parts of the alarm's turn: each fails by itself. */
  private readonly parts = new AlarmParts(() => this.shardName ?? "?", () => this.readOnlyStop !== null);

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    // Never throw: retries are counted per job, not by the platform's 6 alarm retries.
    const started = Date.now();
    /** The platform runs an alarm again that did not end well and left no other. */
    const retry = (info?.retryCount ?? 0) > 0;
    // The alarm that woke us is spent: nothing is armed until this turn arms it, so no armAlarm() in it may skip
    // setAlarm because its target equals the one that just fired, nor keep that one (`storedAlarm`).
    this.lastArmed = undefined;
    this.storedAlarm = null;
    this.unarmed = false;
    this.resetAlarmCache();
    this.alarmRun = { budget: invocationBudget(), behind: new BehindWait() };
    const { parts } = this;
    parts.beginTurn();
    let commands: Promise<unknown> | undefined;
    /** What this turn does about jobs whose turn was killed (`jobTurn`). */
    let kind: JobTurn | undefined;
    turn: try {
      this.blobs.beginTurn(Date.now());
      if (this.refused) {
        // An acceptance whose caller died before the restart: this one, retried on the new instance, starts the backfill.
        // A shard that only reads (`readOnlyStop`): the alarm that fired was theirs (jobs, leases, maintenance). It is armed
        // again, a little later, without reading anything: after a roll-forward that runtime's alarm turn runs and
        // arms itself from its tables; after a restore, `restoreFinish` arms it.
        if (this.accepting) return void this.ctx.abort("ember accept");
        if (this.readOnlyStop) this.writeAlarm(Date.now() + REFUSED_ALARM_MS);
        // A refused migration: the runtime tables are this runtime's, so the alarm follows them (due jobs, leases,
        // maintenance), never sooner than REFUSED_ALARM_MS. Without it, a fixed deploy that does not migrate (back to the
        // schema the shard holds) would arm nothing at boot, and due jobs would wait for the next commit.
        else this.armAlarm(Date.now() + REFUSED_ALARM_MS);
        return;
      }
      try {
        this.gidx.beginTurn();
      } catch (e) {
        // The jobs go on all the same.
        console.error("ember: the delivery to the index buckets could not begin", e);
      }
      // Without this record nothing of the app runs (alarm-parts.ts): a turn that records, no more.
      kind = (await parts.run("kills", async () => {
        const jobs = await this.jobTurn(retry);
        // A turn after a kill, a job's or a subscriber's, runs neither: the platform drops an alarm that fails 7 times in a row.
        return (await this.recordSubscriberKill()) ? "record" : jobs;
      })) ?? "record";
      if (JOB_TEST_FLAG) jobKillTest.onTurn?.(this.shardName ?? "", kind, retry);
      // An app alarm is a request (§6.1): a due pull check runs first (up to `waitMs`). The live-subscription alarm's own
      // check is this one too (D-55).
      await parts.run("pull", () => this.pullGate() ?? undefined);
      if (kind === "suspect") {
        if (parts.waits("suspects")) kind = "normal";
        else {
          this.suspectNext = false;
          await parts.run("suspects", async () => {
            const job = this.nextSuspect(true);
            if (job) await this.runMarkedJobs([job], true);
          });
          break turn;
        }
      }
      // A crash mid-dispatch can leave action jobs 'running'; give them back to the queue.
      // (`run_at` of a running job is its start + RUNNING_RECOVERY_MS: an index range, not a scan of `updated_at`.)
      await parts.run("lost", () => this.giveBackLostActions());
      await parts.run("backfill", () => {
        if (this.getMeta("backfill") !== null) this.backfillTurn();
      });
      await parts.run("upgrade", () => {
        if (this.getMeta(UPGRADE) !== null) this.upgradeTurn();
      });
      const jobs: AlarmJobs = { retry, ran: 0, but: null, gateFailed: false };
      if (kind === "normal") await parts.run("jobs", () => this.jobsTurn(jobs, started));
      if (JOB_TEST_FLAG && jobKillTest.afterJobs?.(this.shardName ?? "", kind)) this.ctx.abort("test: the isolate died in a task");
      await parts.run("due", () => (this.due.active ? this.dueTurn(jobs.gateFailed) : undefined));
      if (kind === "normal") await parts.run("authEvents", () => this.authEventsTurn(retry, started));
      if (kind === "normal") await parts.run("urls", () => this.signAgain(Date.now()));
      // #235: started here, awaited once the turn's own work is done: an Auth DO that does not answer (10 s) delays
      // neither maintenance nor the outbox nor publishing. It records in its own transactions.
      commands = parts.run("authCommands", () => (this.hasAuthCommands() ? this.authCommandsTurn() : undefined));
      // It is awaited after the others: until then nobody else hears of a stop.
      commands.catch(() => undefined);
      await parts.run("maintenance", () => {
        const maint = this.getMeta("next_maint");
        return maint !== null && Number(maint) <= Date.now() ? this.maintenance() : undefined;
      });
      await parts.run("files", () => this.filesGc());
      await parts.run("bodies", () => this.blobs.collect());
      await parts.run("cold", () => this.cold.turn(Date.now()));
      await parts.run("outbox", () => (this.hasExternal ? this.flushOutbox() : undefined));
      await parts.run("broadcast", () => (this.replicated.size && this.isReplicatedSource ? this.broadcastTurn() : undefined));
      await parts.run("gate", () => this.gateAlarm());
      await parts.run("reports", () => this.dirReportsAlarm());
      // A registered shard's re-registration at its `dir_rereg_at` (catalog §4.3), even while idle.
      await parts.run("registration", () => (this.shardName && !this.isReplicatedSource && this.reregAt() !== null && this.reregDue() ? this.registerInCatalog(false) : undefined));
      await parts.run("legacy", () => {
        if (this.catalogMoved && this.isReplicatedSource) this.legacyDeleteDue = this.legacy.deleteBatch();
      });
      // The suspects no kill was charged to, one after the other, last: a kill takes back nothing of the above.
      if (kind === "normal") await parts.run("suspects", () => this.suspectsTurn(jobs, started));
    } catch (e) {
      console.error("ember: alarm failed", e);
    }
    try {
      // Whatever that turn did, the suspects it left get the next one.
      if (kind === "normal") this.suspectNext = this.jobKills.read() !== null;
      // Before the alarm is armed: what the send recorded (a backoff, an `onComplete` job) is what it is armed from.
      await commands;
      this.alarmRun = null;
      // The rows of projections that are due, for a second at most: the platform runs this turn again if `map` kills it.
      await parts.run("projections", () => this.proj.turn(retry));
      await parts.run("projectionPulls", () => this.pulls.turn());
      // Not awaited: the platform runs no alarm while this one goes on, and a resend is long. The arm below stands behind it.
      await parts.run("indexes", () => this.gidx.endTurn());
      if (this.openAgainAt !== null && this.openAgainAt <= Date.now() && this.mustOpen) this.ctx.waitUntil(this.openIndexes(GATE_ATTEMPT_MS));
    } catch (e) {
      console.error("ember: the end of the alarm failed", e);
    }
    this.alarmRun = null;
    // The turn's own arm replaces whatever it, or a call meanwhile, armed.
    this.lastArmed = undefined;
    this.storedAlarm = null;
    this.resetAlarmCache();
    // The shard keeps an alarm whatever fails.
    const again = parts.read("the next alarm", () => this.armAlarm(undefined, false, true));
    if (again !== null && !this.readOnlyStop) this.writeAlarm(again);
  }

  /** The due jobs of an alarm turn that `started` then, but for the suspects of a kill (`turn.but`), which are left for the end. */
  private async jobsTurn(turn: AlarmJobs, started: number): Promise<void> {
    // The shard's action route (partition), once per turn: it depends only on the env and the shard name.
    let actionRoute: QueueRoute | undefined;
    const routeActions = () => (actionRoute ??= routeQueue(this.env, "actions", this.shardName ?? ""));
    /** Mutation jobs committed in this turn of the event loop. */
    let mutated = false;
    /** A turn before was killed: mutation jobs run under a marker. */
    const suspects = this.jobKills.read()?.suspects;
    const but = (turn.but = suspects?.length ? JSON.stringify(suspects.map(([row]) => row)) : null);
    /** A job ran after a sign of a kill. Its row or marker is durable, its outcome only at the next `sync()`: so each job after it waits for one too, or a kill there is charged to it. */
    let marked = false;
    /** The one rule of when a job, mutation or action, gets its trace first (§11.1). */
    const careful = (job: Record<string, unknown>, now: number) =>
      // Late, by its time or by the last write of its row (`runAt` may name a time long past).
      turn.retry || but !== null || marked || wasKilled(job) || now - Math.max(job.run_at as number, job.updated_at as number) > LATE_JOB_MS;
    try {
      while (turn.ran < MAX_JOBS_PER_ALARM) {
        const now = Date.now();
        const job = this.dueJobs(now, 1, but)[0];
        if (!job) break;
        if (mutated) {
          // As between two groups of `drain`: a kill in this one takes back nothing of the one before. What is due is
          // read again after the wait.
          mutated = false;
          await new Promise((next) => setTimeout(next, 0));
          continue;
        }
        const room = MAX_JOBS_PER_ALARM - turn.ran;
        if (job.kind === "action") {
          // One that would run here, and may not end before the alarm does, is the first of the next alarm.
          if (turn.ran && this.atMostOnce(job.fn as string) && !this.queuesAction(job) && !fitsInvocation(started, this.actionLease(job.fn as string))) break;
          const route = this.cfg.dispatchAction ? undefined : routeActions();
          const batchable = typeof (route?.producer as ActionQueue | undefined)?.sendBatch === "function";
          const batch = room > 1 && batchable && this.queuesAction(job) ? this.dueRun(now, Math.min(ACTION_JOB_GROUP, room), (j) => j.kind === "action" && this.queuesAction(j), but) : [job];
          turn.ran += batch.length;
          if (batch.length > 1) await this.dispatchActionJobs(batch, route!);
          else {
            const traced = careful(job, now);
            if ((await this.runActionJob(job, route, traced)) && traced) marked = true;
          }
        } else {
          // #207: a scheduled mutation commits through the catalog barrier too (a job enqueued by RPC, `enqueueJob`,
          // reaches a new `.e2ee()` shard without a client mutation): registered first, else every due mutation job
          // stays pending (no attempt counted) and the alarm tries again later. Action jobs go on (their writes are
          // mutations, gated on their own). Re-select after awaiting so a job canceled during registration never runs.
          if (this.gatedOnCatalog()) {
            if (!(await this.catalogReadyForJobs())) {
              turn.gateFailed = true;
              this.deferMutationJobs(Date.now());
            }
            continue;
          }
          const limit = Math.min(MUTATION_JOB_GROUP, room);
          const mutation = (j: Record<string, unknown>) => j.kind !== "action";
          if (careful(job, now)) {
            marked = true;
            turn.ran += await this.runMarkedJobs(this.dueHead(now, limit, mutation, but), false);
            continue;
          }
          const batch = room > 1 ? this.dueRun(now, limit, mutation, but) : [job];
          turn.ran += this.runFirstJobs(batch, batch.length);
          mutated = true;
        }
      }
    } finally {
      // A kill in a later task must not bring the last marker back.
      if (marked) await this.ctx.storage.sync();
    }
  }

  /** The suspects of a kill that none was charged to yet, one after the other. */
  private async suspectsTurn(turn: AlarmJobs, started: number): Promise<void> {
    if (turn.but === null) return;
    if (this.gatedOnCatalog() && this.nextSuspect(true) && (turn.gateFailed || !(await this.catalogReadyForJobs()))) this.deferMutationJobs(Date.now());
    let tried = false;
    try {
      while (turn.ran < MAX_JOBS_PER_ALARM && Date.now() - started < SUSPECTS_TURN_MS) {
        const job = this.nextSuspect(false);
        if (!job) break;
        tried = true;
        turn.ran += await this.runMarkedJobs([job], false);
      }
    } finally {
      // The Auth commands and the alarm are still to come.
      if (tried) await this.ctx.storage.sync();
    }
  }

  /** `global:main`'s part of an alarm turn: the replicated tables' next publish, or the push layout's log. */
  private async broadcastTurn(): Promise<void> {
    const pub = this.publisher;
    const at = pub?.nextAt();
    if (pub && at !== null && at !== undefined && at <= Date.now()) await pub.turn();
    if (!pub || (!pub.committed && pub.isBooted)) await this.drainReplicated();
    if (pub?.committed) this.dropPushRows();
  }

  /**
   * The due turn (due-indexes.md §4), after the due jobs. A marker a crash left is recorded first (§4.4). Then at most
   * one batch per binding with due rows, made durable together (the marker and the fallback alarm, ONE
   * `storage.sync()`) before any handler runs, and run one transaction each, with no await between them. The alarm's own
   * end re-arms, so a binding with rows left runs its next batch in the next turn.
   */
  private async dueTurn(gateFailed: boolean): Promise<void> {
    const due = this.due;
    const left = due.marker();
    const crashes = left ? this.driver.transaction(() => due.recordCrash(left, Date.now())) : 0;
    due.tellDev();
    // An import is writing (§6.4): nothing is delivered before it ends.
    if (due.heldByImport(Date.now())) return;
    due.releaseImport();
    if (!due.hasRunnable(Date.now())) return;
    if (this.gatedOnCatalog()) {
      // Gated (§4.1): nothing selected, nothing charged. A deferral still ahead is not asked about again.
      if (due.deferredByGate(Date.now())) return;
      if (gateFailed || !(await this.catalogReadyForJobs())) return due.deferGate(Date.now() + CATALOG_JOB_RETRY_MS);
    }
    due.clearGate();
    const t = Date.now();
    const items = this.driver.transaction(() => due.select(t));
    if (!items.length) return;
    const fallback = t + dueFallbackMs(crashes);
    this.driver.transaction(() => due.writeMarker(items, crashes));
    this.lastArmed = fallback;
    this.writeAlarm(fallback);
    if (DUE_TEST_FLAG) dueTest.onFallback?.(t, fallback);
    const synced = DUE_TEST_FLAG && dueTest.skipSync ? undefined : this.ctx.storage.sync();
    if (DUE_TEST_FLAG && dueTest.duringSync) await dueTest.duringSync();
    await synced;
    const points: Parameters<Shard["emitAfterCommit"]>[1] = [];
    for (const item of items) this.runDueBatch(item, points);
    // Once per turn: with metrics on, the points wait for a sync of their own.
    this.emitAfterCommit("job", points);
    // Committed before the turn's next task: a kill there would bring the marker back and charge these rows.
    await new Promise((next) => setTimeout(next, 0));
  }

  /**
   * One batch in one transaction (§4.2 step 3): the re-check at its own `now`, the handler, the post-check at
   * `max(now, Date.now())`, the marker, and the commit's rows, as a mutation job's. A failure (step 4) rolls it back: the
   * replicated cap runs the first half again at once (one row alone is charged), the replication pause defers the
   * binding uncharged, anything else is recorded by a second transaction (§5.3).
   */
  private runDueBatch(item: DueItem, points: Parameters<Shard["emitAfterCommit"]>[1]): void {
    const due = this.due;
    this.warmAll();
    let ran: string[] = [];
    let out: { v: number; changes: RowChange[]; leftDue: number; cmds: boolean } | null = null;
    let point: Parameters<Shard["emitAfterCommit"]>[1][number] | null = null;
    try {
      out = this.committing(() => this.driver.transaction(() => {
        const now = Date.now();
        due.clearPause(item, now);
        ran = due.recheck(item, now);
        if (!ran.length) {
          due.batchDone(item, item.ids, false);
          return null;
        }
        const r0 = this.driver.rowsRead;
        const w0 = this.driver.rowsWritten;
        due.running = { key: item.b.key, ids: new Set(ran) };
        const [r] = this.engine.runMutationBatch([{ name: item.b.fn, args: { ids: ran, now }, ctx: SYSTEM }]);
        if (!r) throw new Error("engine returned no result");
        point = { fn: item.b.fn, at: now, error: r.ok ? null : r.error, rowsRead: this.driver.rowsRead - r0, rowsWritten: this.driver.rowsWritten - w0, usage: r.ok ? r.usage : undefined };
        if (DUE_TEST_FLAG && dueTest.kill?.(item.b.key, ran)) this.ctx.abort("test: the isolate died in a due batch");
        if (!r.ok) throw new DueThrown(r.error);
        this.limitAdvice(item.b.fn, r.usage);
        const lease = dueLeaseOf(r.value, r.scheduled);
        const leftDue = due.postCheck(item, ran, now, Math.max(now, Date.now()), lease);
        due.batchDone(item, item.ids, true);
        return { v: this.recordCommit(r.changes, r.scheduled, r.cancelled ?? []), changes: r.changes, leftDue, cmds: !!r.authCommands };
      }));
    } catch (e) {
      this.ringPending = null;
      due.running = null;
      const error = e instanceof DueThrown ? e.error : errInfo(e, "internal");
      // The pause refuses any size: `isCapError` holds for it too, and halving would run the handler at 8, 4, 2 and 1 rows.
      const paused = isPauseError(e);
      const half = !paused && isCapError(e) && ran.length > 1 ? ran.slice(0, Math.ceil(ran.length / 2)) : null;
      this.driver.transaction(() => {
        // The cap: the rest waits for the next turn, uncharged and out of the marker.
        if (half) return due.batchDone(item, item.ids.filter((id) => !half.includes(id)), false);
        if (paused) due.pause(item, Date.now() + ((e.data as UnavailableData | undefined)?.retryAfterMs ?? PAUSE_RETRY_MS));
        else due.recordThrown(item, ran, Date.now(), `${error.code}: ${error.message}`);
        due.batchDone(item, item.ids, !paused);
      });
      due.tellDev();
      if (half) return this.runDueBatch({ b: item.b, ids: half }, points);
      // Refused after its handler ran (an invalid lease, the commit): the execution failed all the same.
      if (point) point = { ...(point as (typeof points)[number]), error, usage: undefined };
    } finally {
      due.running = null;
    }
    if (point) points.push(point);
    if (!out) {
      this.ringPending = null;
      return;
    }
    due.committed(item, ran, out.leftDue);
    due.tellDev();
    // #235: as after a job's commit; this same alarm turn sends them, after its due batches.
    if (out.cmds) this.authCommandsWritten();
    this.applyRing();
    if (out.changes.length) this.lastWrite = Date.now();
    this.version = out.v;
    this.publish(out.v, out.changes);
    if (this.touchesExternal(out.changes)) this.kickOutbox();
  }

  /**
   * File GC (PLAN §7): rows unreferenced for the grace period are claimed (`deleting`; not the stored files of an app that keeps
   * them), their objects deleted from R2 unless another live row shares the key, then the rows go. A failed delete is retried a minute later.
   */
  private async filesGc(): Promise<number> {
    await this.settleImport();
    const due = this.files.nextGcAt(this.importNow());
    if (due === null || due > Date.now()) return 0;
    const now = Date.now();
    if (this.dormant.size && this.files.gcDue(now).some((f) => f.seen)) this.warmAll();
    const batch = this.driver.transaction(() => this.files.gcBegin(now));
    if (!batch.length) return 0;
    const keys = [...new Set(batch.filter((b) => b.deleteObject).map((b) => b.key))];
    const bucket = r2BucketOf(this.env);
    try {
      if (keys.length && bucket) await bucket.delete(keys);
    } catch (e) {
      console.error("ember: file GC could not delete objects (retrying later)", e);
      return 0;
    }
    this.driver.transaction(() => this.files.gcFinish(batch.map((b) => b.id)));
    this.stats.filesCollected += batch.length;
    return batch.length;
  }

  /**
   * The import that is open (server import-window.ts). Each instance of a shard without one asks once, at its first arm, in a statement that reads
   * no row; later arms and alarms pay nothing. That first time it notices what an older runtime left, before anything goes by `_files`. Only for when and
   * whether to ask: whatever takes a file or a body away reads it in its own transaction.
   */
  private importNow(): OpenImport | null {
    if (this.noImport) return null;
    if (this.refused || this.readOnlyStop) return this.files.openImport();
    const open = this.engine.openImport();
    this.noImport = open === null;
    return open;
  }
  /** No import is open here. An import's call forgets it, also one that fails: what it learned in its transaction may not have happened. */
  private noImport = false;

  private openImport(): ShardInspection["openImport"] {
    const open = this.importNow();
    return open && { ...open, settlesAt: settlesAt(open) };
  }

  /** An import that stopped an hour ago holds the files no longer (`Importer.settle`), and says what it left. */
  private async settleImport(): Promise<void> {
    if (this.refused || this.readOnlyStop || !this.importNow()) return;
    const open = this.engine.importer.stopped(Date.now());
    if (!open) return;
    // Kept before the count: if that is killed, the next alarm must not do it again.
    await this.ctx.storage.sync();
    let r: ReturnType<typeof this.engine.importer.settle>;
    try {
      r = this.engine.importer.settle({ killed: open.counting === true });
    } catch (e) {
      this.engine.importer.settleLater(Date.now());
      console.error(`ember: ${this.shardName}: the references to files could not be counted after an import that was not finished (again in an hour)`, e);
      return;
    }
    if (!r) return;
    this.resetAlarmCache();
    this.blobs.changed();
    const what = open.older ? "an import was run here by an older version of Ember, which does not count every reference to a file or a v.blob() body" : `an import that began ${new Date(open.since).toISOString()} was not finished (its last call: ${new Date(open.last).toISOString()})`;
    if (r.tooLarge) {
      console.error(`ember: ${this.shardName}: ${what}, and ${open.counting ? "to count the references to files here did not end (as when it takes more than the object's CPU limit)" : "this shard has too many documents and files to count them by itself"}: until the import is run to its end (or POST /api/_ember/import/finish for this shard), no file and no body is collected, and ctx.storage.delete of a file is refused`);
      return;
    }
    const lacks = r.missing ? `; its documents name ${r.missing.count} file(s) or bodies that it does not have (${r.missing.ids.join(", ")}${r.missing.count > r.missing.ids.length ? ", ..." : ""})` : "";
    console.warn(`ember: ${this.shardName}: ${what}: the references to files were counted, and the collector goes on${open.older ? "" : ". Aggregates and external indexes wait for the import's end: run it again"}${lacks}`);
  }

  /** An alarm turn has a piece of a table to work on: an index to fill, or an upgrade. */
  private filling(): boolean {
    return this.getMeta("backfill") !== null || this.getMeta(UPGRADE) !== null;
  }

  /**
   * One step of the upgrade of a table's storage per alarm turn (docs/design/key-format-4.md §6). No result changes, so no subscription runs; but for
   * a classic table with documents of one time, some of which move by a step (docs/design/compact-import.md §5): then subscribers start over.
   */
  private upgradeTurn(): void {
    try {
      const epoch = this.driver.transaction(() => {
        const p = this.engine.upgrade.step({ ...(this.cfg.backfillChunk ? { limit: this.cfg.backfillChunk } : {}), room: () => SHARD_BYTES - this.ctx.storage.sql.databaseSize });
        if (p.switched) {
          // As after `compacted` in `backfillTurn`: they keep how a table is stored.
          this.gidx.rewritten();
          this.due.resetStore();
        }
        if (p.staged) this.setMeta("backfill", "1");
        if (p.done) this.deleteMeta(UPGRADE);
        if (!p.moved) return null;
        const next = crypto.randomUUID();
        this.replaced(next);
        return next;
      });
      if (epoch) this.resetSubscribers(epoch, "ember storage upgrade");
    } catch (e) {
      console.error("ember: a step of a storage upgrade failed", e);
      // Or the next alarm, which is due at once, would throw it again.
      this.engine.upgrade.fail(e instanceof Error ? e.message : String(e));
    }
  }

  /** What ends an upgrade leaves rows for the alarm to delete, also of one that had failed, for which it has no work. */
  private upgradeLeft(): void {
    if (this.getMeta(UPGRADE) === null && this.engine.upgrade.states().some((s) => s.phase !== "failed")) this.setMeta(UPGRADE, "1");
  }

  /** RPC (admin `POST /api/_ember/storage/upgrade`): what an upgrade of these tables, or of all, would do; asks for it, or ends it before the switch. */
  async storageUpgrade(shard: string, o: { action: "plan" | "start" | "stop"; tables: string[] | null }): Promise<FileResult<StorageUpgradeAnswer>> {
    const r = this.dueOp(shard, () =>
      this.driver.transaction(() => {
        const tables = o.tables ?? undefined;
        if (o.action === "start") this.engine.upgrade.queue(tables);
        if (o.action === "stop") this.engine.upgrade.stop(tables);
        this.upgradeLeft();
        return { databaseSize: this.ctx.storage.sql.databaseSize, working: this.getMeta(UPGRADE) !== null, tables: this.engine.upgrade.plan(tables) };
      }),
    );
    if (r.ok && r.value.working) this.armAlarm();
    return r;
  }

  /** RPC (admin `GET /api/_ember/cold`): what the archive of old rows has, and when more leave. */
  async coldStatus(shard: string): Promise<FileResult<ColdStatusAnswer>> {
    return this.dueOp(shard, () => this.cold.status());
  }
  /** RPC (admin `GET /api/_ember/cold/verify`): the next files of the archive, against R2. */
  async coldVerify(shard: string, after: number): Promise<FileResult<ColdVerifyAnswer>> {
    return this.coldOp(shard, () => this.cold.verify(after));
  }
  /** RPC (admin `POST /api/_ember/cold/restore`): old rows are rows of the shard again, those of one file at a time. */
  async coldRestore(shard: string, o: ColdRestoreRequest): Promise<FileResult<ColdRestoreAnswer>> {
    return this.coldOp(shard, () => this.cold.restore(o));
  }
  /** RPC (admin `POST /api/_ember/cold/erase`): old rows are deleted for good, those of one file at a time. */
  async coldErase(shard: string, o: ColdEraseRequest): Promise<FileResult<ColdEraseAnswer>> {
    return this.coldOp(shard, () => this.cold.erase(o));
  }
  private async coldOp<T>(shard: string, fn: () => Promise<T>): Promise<FileResult<T>> {
    this.setShardName(shard);
    const stop = this.refused ?? this.readOnlyStop;
    if (stop) return { ok: false, code: stop.code, message: stop.message };
    try {
      return { ok: true, value: await fn() };
    } catch (e) {
      if (!(e instanceof EmberError)) console.error("ember: a command for old rows (.retain()) failed", e);
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    }
  }

  /** One chunk of staged-index backfill per alarm turn; the alarm re-arms immediately until done. */
  private backfillTurn(): void {
    try {
      // Before the step: the one that makes an index ready changes results (a query that failed with IndexNotReady may
      // work now). A dormant subscription must hold the value its client holds (the error) when that happens, or the
      // forced publish below, which re-runs errored entries, would never send it the new one.
      this.warmAll();
      const p = this.engine.backfillStep(this.cfg.backfillChunk ?? 500);
      this.stats.backfillSteps++;
      if (p.done) this.deleteMeta("backfill");
      if (p.compacted?.length) {
        // Both keep how a table is stored: with the old answer, a due batch looks its rows up by an index that is gone.
        this.gidx.rewritten();
        this.due.resetStore();
      }
      if (p.processed) this.kickOutbox();
      // A query that failed with IndexNotReady may work now.
      if (p.indexReady) this.publish(this.version, [], undefined, true);
    } catch (e) {
      this.parts.fail("backfill", e);
    }
  }

  /**
   * The hourly tick, kept only while the shard is active: `active` = something committed since the last tick. A tick
   * after an idle hour (the last one a write causes) only cleans up and stands the tick down: the data is what the
   * previous tick's bookmark already points at, so it records no bookmark, and the catalog row it would report is the
   * one that tick reported (a report that failed is retried: `catalog_due`, by this tick, and while it fails again, by
   * a tick an hour later). The cleanups and the tick's own state are one transaction, written before the awaits: a
   * commit during them counts for the next tick (and, when this one stood the tick down, arms it again).
   */
  private async maintenance(): Promise<void> {
    const now = Date.now();
    // No await between this read and the write below (nothing can commit in between); still, the tick records the
    // version `active` was computed from, not whatever `this.version` holds when it writes.
    const version = String(this.version);
    const active = this.getMeta("maint_version") !== version;
    // Its own transaction (it also swaps the in-memory generation list).
    this.rotateDedup(now);
    this.warmGcJobs(now);
    this.driver.transaction(() => {
      this.gcJobs(now);
      const cutoff = now - BOOKMARK_RETENTION_MS;
      this.expireBookmarks(cutoff);
      if (this.subIdentInUse()) this.driver.exec("DELETE FROM _ember_sub_ident WHERE at < ?", cutoff);
      if (this.hasInbox()) inboxPrune(this.driver, now);
      if (this.hasSessions()) sessionPrune(this.driver, now);
      this.setMeta("maint_version", version);
      if (active) this.setMeta("next_maint", String(now + HOUR));
      else this.deleteMeta("next_maint");
    });
    this.maintArmed = active;
    if (active) {
      await this.recordBookmark("hourly");
      await this.reportCatalog(false);
      // The size tick (catalog §7.1): a bucket report when the size doubled or quartered, at most once a day.
      if (this.reportsLive() && this.reports.sizeTick(this.ctx.storage.sql.databaseSize, dirNow())) await this.sendDirReport();
    } else if (this.d1Catalog() && this.getMeta("catalog_due") !== null) {
      await this.reportCatalog(false);
      // Failed again: retried by a tick an hour later (one that finds nothing committed records no bookmark either).
      if (this.getMeta("catalog_due") !== null && this.getMeta("next_maint") === null) {
        this.setMeta("next_maint", String(Date.now() + HOUR));
        this.maintArmed = true;
      }
    }
    if (this.shardName && !this.isReplicatedSource && this.registrationDue()) await this.registerInCatalog(false);
    else if (this.shardName && !this.isReplicatedSource && this.getMeta(BCAST_PENDING) !== null) await this.announcePending(this.shardName);
    if (this.shardName && this.getMeta(COPIES_OWED) !== null) await this.askForCopies(this.shardName);
  }

  /**
   * Bookmarks past retention. Ids follow time, so the oldest by id says whether any is past it (no scan of the table),
   * except after `restoreFinish` kept a row under a new id (`bookmarks_unordered`): then by time, until the rows left
   * are in time order by id again (no row older than one with a smaller id; a window over the small table, only while
   * the flag is set).
   */
  private expireBookmarks(cutoff: number): void {
    const unordered = this.getMeta("bookmarks_unordered") !== null;
    const oldest = unordered ? undefined : this.driver.exec("SELECT at FROM _ember_bookmarks ORDER BY id LIMIT 1").rows[0];
    if (unordered || (oldest && Number(oldest.at) < cutoff)) this.driver.exec("DELETE FROM _ember_bookmarks WHERE at < ?", cutoff);
    if (unordered && !this.driver.exec("SELECT 1 AS x FROM (SELECT at, MAX(at) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before FROM _ember_bookmarks) WHERE at < before LIMIT 1").rows.length) this.deleteMeta("bookmarks_unordered");
  }

  /**
   * `_ember_sub_ident` has rows (only clients without the "ident" feature write it): probed once per object instance
   * (and again after a restore or an import), then set by its only writer (`snap`). False lets maintenance skip its
   * unindexed DELETE.
   */
  private subIdent: boolean | undefined = undefined;

  private subIdentInUse(): boolean {
    if (this.subIdent === undefined) this.subIdent = this.driver.exec("SELECT 1 AS x FROM _ember_sub_ident LIMIT 1").rows.length > 0;
    return this.subIdent;
  }

  // ------------------------------------------------------------------ external indexes (ai-indexes.ts)

  private outboxResendMs(): number {
    return indexEnv(this.cfg, this.env)[INDEXING_QUEUE_BINDING] ? OUTBOX_RESEND_QUEUE_MS : OUTBOX_RESEND_LOCAL_MS;
  }

  /** After a commit that may have written the outbox: deliver in the background (the alarm is the fallback). */
  private touchesExternal(changes: readonly RowChange[]): boolean {
    if (!this.hasExternal) return false;
    for (const c of changes) if (this.externalTables.has(c.table)) return true;
    return false;
  }

  private kickOutbox(): void {
    if (!this.hasExternal || this.refused) return;
    this.ctx.waitUntil(this.flushOutbox());
  }

  /**
   * Claims deliverable outbox rows and sends them to the EMBER_INDEXING queue (one message per ≤50 documents of
   * one index), or — without a queue (dev, tests) — indexes them right here. One flush at a time per shard.
   */
  private flushOutbox(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    const run = async () => {
      const shard = this.shardName;
      if (!shard) return; // learned on the first RPC / socket; the alarm retries
      const overlay = indexOverlay(this.cfg, this.env);
      const env = overlay ? { ...this.env, ...overlay } : this.env;
      // The shard's indexing partition (EMBER_INDEXING without partitions), from the same env the indexer sees.
      const route = routeQueue(env, "indexing", shard, overlay);
      const queue = route.producer as IndexQueue | undefined;
      do {
        this.flushAgain = false;
        const { batches, parked } = this.driver.transaction(() =>
          outboxClaim(this.driver, this.cfg.schema.manifest, this.cfg.schema.indexKinds, Date.now(), { resendMs: this.outboxResendMs() }),
        );
        for (const p of parked) console.error(`ember: external index ${p.table}.${p.index}: giving up on ${p.id} after repeated failures (re-sent when it changes)`);
        if (!batches.length) break;
        const messages: IndexMessage[] = batches.map((b) => ({ t: "ember.index", shard, table: b.table, index: b.index, ids: b.ids, claim: b.claim }));
        if (queue && typeof queue.sendBatch === "function") {
          const batch = messages.map((body) => ({ body }));
          const failure = await sendRouted(env, "indexing", shard, route, messages.length, (q) => (q as IndexQueue).sendBatch(batch));
          if (!failure) this.stats.outboxSent += messages.length;
          else {
            // Still in flight, re-sent in 30 s by the alarm (not hammering a failing queue).
            this.stats.outboxFailed += messages.length;
            console.error(`ember: indexing queue send failed (retrying in 30s): ${(failure.error as Error)?.message ?? String(failure.error)}`);
            const at = Date.now() + 30_000;
            this.driver.transaction(() => batches.forEach((b) => outboxDefer(this.driver, b, at, this.outboxResendMs())));
            break;
          }
        } else {
          for (const m of messages) {
            try {
              await deliverIndexBatch({ env, rpc: () => this }, m);
              this.stats.outboxSent++;
            } catch (e) {
              this.stats.outboxFailed++;
              console.error(`ember: indexing ${m.table}.${m.index} failed (retrying in ${OUTBOX_RESEND_LOCAL_MS / 1000}s): ${(e as Error).message}`);
            }
          }
        }
      } while (this.flushAgain);
    };
    this.flushing = run()
      .catch((e) => this.parts.fail("outbox", e))
      .finally(() => {
        this.flushing = null;
        this.lastArmed = undefined;
        this.resetAlarmCache();
        this.armAlarm();
      });
    return this.flushing;
  }

  /** Current state of outbox documents (the indexer calls this when it runs). */
  async extFetch(shard: string, table: string, index: string, ids: string[], claim: number | null = null): Promise<{ spec: IndexSpec | null; items: FetchedItem[] }> {
    this.setShardName(shard);
    if (this.refused) throw Object.assign(new Error(this.refused.message), { code: this.refused.code });
    try {
      return outboxFetch(this.driver, this.cfg.schema.manifest, this.cfg.schema.indexKinds, table, index, ids, claim);
    } catch (e) {
      if ((e as { code?: string }).code !== "IndexNotFound") throw e;
      // The index was removed or renamed (or the message is malformed): nothing will ever deliver these rows, so
      // forget them and let the consumer acknowledge the message instead of retrying it forever.
      outboxForget(this.driver, table, index);
      return { spec: null, items: [] };
    }
  }

  /** Delivered under `claim`: drop rows still at that claim and seq; others are pending / re-enqueued (fencing). */
  async extAck(shard: string, table: string, index: string, acks: Array<{ id: string; seq: number | null }>, claim: number | null = null): Promise<number> {
    this.setShardName(shard);
    const pending = this.driver.transaction(() => outboxAck(this.driver, table, index, acks, claim));
    if (pending > 0) this.kickOutbox();
    return pending;
  }

  /** Local fallback store (EMBER_AI_INDEXES=local without the service binding). */
  async extLocalApply(shard: string, table: string, index: string, ops: LocalOp[]): Promise<void> {
    this.setShardName(shard);
    this.driver.exec(LOCAL_DDL);
    this.driver.transaction(() => {
      for (const op of ops) {
        if (op.delete) this.driver.exec("DELETE FROM _ember_ext_local WHERE tbl = ? AND idx = ? AND id = ?", table, index, op.id);
        else {
          const vec = op.values ? new Uint8Array(Float32Array.from(op.values).buffer) : null;
          this.driver.exec(
            "INSERT INTO _ember_ext_local(tbl, idx, id, vec, text, meta) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tbl, idx, id) DO UPDATE SET vec = excluded.vec, text = excluded.text, meta = excluded.meta",
            table, index, op.id, vec, op.text ?? null, JSON.stringify(op.metadata ?? {}),
          );
        }
      }
    });
  }

  async extLocalSearch(shard: string, table: string, index: string, q: LocalSearch): Promise<LocalHit[]> {
    this.setShardName(shard);
    this.driver.exec(LOCAL_DDL);
    const rows = this.driver.exec("SELECT id, vec, text, meta FROM _ember_ext_local WHERE tbl = ? AND idx = ?", table, index).rows.map((r) => ({
      id: String(r.id),
      vec: (r.vec as Uint8Array | null) ?? null,
      text: (r.text as string | null) ?? null,
      meta: JSON.parse(String(r.meta)) as Record<string, MetadataValue>,
    }));
    return localSearch(rows, q, matchesFilter);
  }

  // ------------------------------------------------------------------ websockets

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    this.setShardName(request.headers.get("x-ember-shard"));
    // A new socket begins a due pull check; its first messages wait for it (§6.1).
    this.pullGate();
    const idHeader = request.headers.get("x-ember-identity");
    let identity = idHeader ? kept(JSON.parse(idHeader) as Identity) : null;
    const token = identity ? (request.headers.get("x-ember-token") ?? undefined) : undefined;
    // The client's address goes with the socket as a tag, which a hibernation keeps: the auth hook counts by it (`EmberAuthVerifyOptions.client`).
    const ip = request.headers.get("cf-connecting-ip");
    const from = ip && ip.length <= 64 ? ip : undefined;
    // The Worker verified the token, but this shard was told its session ended (`revokeSockets`).
    let revoked = this.isRevoked(identity);
    if (identity && !revoked && this.mayPredate(identity, this.unremembered)) {
      // It may have verified it before that, and the identity does not say: asked again here.
      const now = token === undefined ? null : await this.verifyToken(token, from, identity);
      if (now?.unavailable) return new Response("the token could not be checked: retry", { status: 503, headers: { "retry-after": "1" } });
      revoked = !now?.identity;
      identity = now?.identity ?? null;
    }
    if (revoked) return new Response("access revoked: sign in again", { status: 401 });
    const pair = new WebSocketPair();
    const server = pair[1];
    const sid = crypto.randomUUID();
    const opener = request.headers.get("x-ember-version");
    if (!this.saveAttachment(server, { sid, identity, clientId: null, hello: false, ...(opener && opener !== codeVersionOf(this.env) ? { code: opener } : {}), ...(token ? { token } : {}), ...this.renewOf(token, identity) })) return new Response(IDENTITY_TOO_LARGE.message, { status: 401 });
    this.ctx.acceptWebSocket(server, [`sid:${sid}`, ...(from ? [`ip:${from}`] : [])]);
    this.sockets.set(sid, server);
    if (this.refused) this.send(server, { t: "err", code: this.refused.code, message: this.refused.message });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** The attachment last written to each socket (`putAttachment`), or about to be (`persistSub`). */
  private readonly wsAttachment = new WeakMap<WebSocket, Attachment>();

  /**
   * Writes `att` if it fits, else writes nothing and answers false: the only measure of an attachment, and the only
   * caller of `serializeAttachment` (scripts/attachment-writer.test.ts). JSON is counted first; the platform's own size is
   * another (text outside Latin-1 takes twice its length, a fraction 9 bytes) and has the last word. Never throws.
   */
  private putAttachment(ws: WebSocket, att: Attachment, size = JSON.stringify(reserved(att)).length): boolean {
    if (size > MAX_ATTACHMENT_BYTES) return false;
    try {
      // No JSON text this short takes more than the platform's 16,384 bytes.
      if (size > MAX_ATTACHMENT_BYTES / 4) ws.serializeAttachment(reserved(att));
      ws.serializeAttachment(att);
    } catch {
      return false;
    }
    this.wsAttachment.set(ws, att);
    return true;
  }

  /** The socket's attachment: from memory, or deserialized once after a wake (no structured clone per message). */
  private attachmentOf(ws: WebSocket): Attachment {
    let att = this.wsAttachment.get(ws);
    if (!att) {
      att = ws.deserializeAttachment() as Attachment;
      if (att) this.wsAttachment.set(ws, att);
    }
    return att;
  }

  /** `JSON.stringify(subs).length` per subs array (they are replaced, never mutated: see `persistSub`). */
  private readonly subsSize = new WeakMap<object, number>();

  /**
   * Stores a socket's attachment. What does not fit is left out, the least needed first: its subscriptions (they go to
   * `_ember_subs`), when its signed URLs end (`urls`; a hibernation then forgets it), the version that opened it (`code`), its acknowledged mids (a hibernation then forgets them, which only keeps those outcomes longer), its
   * token (`sensitive` mutations are refused: `checkSensitive`). Never a part of its identity: a check that denies on a
   * claim would pass without it (#541). When the rest does not fit either, nothing is stored and the answer is false: the
   * caller refuses the identity, or closes the socket.
   */
  private saveAttachment(ws: WebSocket, att: Attachment): boolean {
    const { subs, ...base } = att;
    let a: Attachment = base;
    const size = JSON.stringify(reserved(a)).length;
    let whole = false;
    if (subs?.length) {
      let subsSize = this.subsSize.get(subs);
      if (subsSize === undefined) this.subsSize.set(subs, (subsSize = JSON.stringify(subs).length));
      const withSubs: Attachment = { ...a, subs };
      whole = this.putAttachment(ws, withSubs, size + ',"subs":'.length + subsSize);
      if (whole) a = withSubs;
    }
    if (!whole) {
      let stored = this.putAttachment(ws, a, size);
      for (const k of ["urls", "code", "acks", "token"] as const) {
        if (stored || !a[k]) continue;
        const { [k]: _drop, ...rest } = a;
        a = rest;
        stored = this.putAttachment(ws, a);
      }
      if (!stored) return false;
    }
    if (a.acks?.length) this.ackedSockets.add(a.sid);
    const pending = this.unflushed.get(ws);
    this.unflushed.delete(ws);
    // Subscriptions recorded in this frame that sat in the table: now in the attachment only.
    if (whole) for (const qk of pending ?? []) this.deleteTableSub(a.sid, qk);
    else for (const [qk, fn, args] of subs ?? []) this.writeTableSub(a.sid, qk, fn, args);
    this.attachments.set(a.sid, a);
    return true;
  }

  private waitingOf(ws: WebSocket) {
    let w = this.waiting.get(ws);
    if (!w) this.waiting.set(ws, (w = { frames: 0, bytes: 0, check: false, over: false, gone: false }));
    return w;
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    // A hibernated socket's message names no shard (`setShardName`), and may be all this instance ever gets.
    if (this.unarmed) this.armUnarmed();
    const w = this.waitingOf(ws);
    if (w.over) return; // (closed: what was still on its way)
    const att = this.attachmentOf(ws);
    this.eph.touch(att.sid);
    const size = typeof data === "string" ? data.length : data.byteLength;
    const waiting = this.renewing.get(att.sid);
    // Behind a check, what waits is counted and not what came since it began: an `auth` may wait behind another one.
    if (
      (waiting && att.renew === 0 && (++waiting.frames > MAX_WAITING_FRAMES || (waiting.bytes += size) > MAX_WAITING_BYTES)) ||
      (w.check && (w.frames >= MAX_CHECK_FRAMES || w.bytes + size > (this.waitingBytes + size > MAX_OBJECT_BYTES ? MAX_WAITING_BYTES : MAX_CHECK_BYTES)))
    ) {
      return this.closeToRetry(ws, att, "ember: too much waits for the session's check");
    }
    w.frames++;
    w.bytes += size;
    this.waitingBytes += size;
    const turn = () => {
      w.frames--;
      w.bytes -= size;
      this.waitingBytes -= size;
    };
    // Serialize handling per socket: `hello` may await token verification.
    const prev = this.chains.get(att.sid) ?? Promise.resolve();
    const pulling = this.pullGate();
    const next = (pulling ? Promise.all([prev, pulling]) : prev).then(() => (turn(), this.handleMessage(ws, data)), (e: unknown) => {
      turn();
      throw e;
    }).catch((e) => {
      this.send(ws, { t: "err", code: "internal", message: errInfo(e, "internal").message });
    });
    this.chains.set(att.sid, next);
    await next;
  }

  private async handleMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let msgs: Array<ClientMessage | ProtocolError>;
    try {
      msgs = decodeClientFrame(data);
    } catch (e) {
      const code = e instanceof ProtocolError ? e.code : "bad_frame";
      this.send(ws, { t: "err", code, message: (e as Error).message });
      return;
    }
    // A batch (feature "batch") runs in order, as if its messages had come one frame each.
    const w = this.waitingOf(ws);
    try {
      for (const msg of msgs) {
        if (w.over) return;
        if (msg instanceof ProtocolError) {
          this.send(ws, { t: "err", code: msg.code, message: msg.message });
          continue;
        }
        w.check = (msg.t === "hello" || msg.t === "auth") && typeof msg.token === "string";
        await this.handleOne(ws, msg);
        w.check = false;
      }
    } finally {
      w.check = false;
      this.flushSubs(ws);
      // What a `hello`, an `auth` or an `ack` stored for it goes again: its close came before.
      if (w.gone) this.dropSocket(this.attachmentOf(ws).sid);
    }
  }

  /**
   * Whether a frame of a socket that has `att` now is refused, once its turn came (`handleOne`). The end of an identity that the
   * shard renews itself is not asked for here: the loop in `handleOne` did, and leaves `renew` only where it had not come. Read
   * again, a clock that moved in between (it does in local workerd, also without I/O) would refuse a frame of a session with which
   * nothing is wrong, and tell its client `authExpired`. A revocation counts until the last moment.
   */
  private frameRefused(att: Attachment): boolean {
    return (att.renew === undefined && isExpired(att.identity)) || this.isRevoked(att.identity);
  }

  private async handleOne(ws: WebSocket, msg: ClientMessage): Promise<void> {
    // Before a message that may await (token checks): other events can run meanwhile and read the attachment.
    if (msg.t === "hello" || msg.t === "auth" || msg.t === "mut") this.flushSubs(ws);
    let att = this.attachmentOf(ws);
    // Its client left while this waited: who it is still counts, for the mutations it sent, and so does what it acknowledged.
    // A subscription or a channel would be a socket's that nobody closes any more.
    if (this.waitingOf(ws).gone) {
      if (msg.t !== "hello" && msg.t !== "auth" && msg.t !== "mut" && msg.t !== "ack") return;
    } else {
      this.sockets.set(att.sid, ws);
      this.attachments.set(att.sid, att);
      if (att.acks?.length) this.ackedSockets.add(att.sid);
    }
    if (msg.t !== "hello" && !att.hello) {
      this.send(ws, { t: "err", code: "no_hello", message: "send hello first" });
      return;
    }
    // An identity that the shard renews itself: the frame runs under the renewed one, in its place. Whether it ended is decided
    // here, once for the frame (`frameRefused`).
    let told = false;
    if (att.renew !== undefined && (msg.t === "sub" || msg.t === "mut" || msg.t === "q" || msg.t === "join" || msg.t === "pub")) {
      if (att.token) this.tokenChecks.used(att.token);
      while (att.renew !== undefined && isExpired(att.identity)) {
        // Revoked too: over for good, and not by asking again below, when the revocation may be remembered no more.
        if (this.isRevoked(att.identity)) {
          this.endAccess(ws, att, true);
          if (this.cut.has(ws)) return;
          told = true;
          att = this.attachmentOf(ws);
          break;
        }
        await this.renew(ws, att.sid);
        // Closed, by either side, before it was renewed: the frame was not answered, so its client sends it again.
        if (this.cut.has(ws) || this.sockets.get(att.sid) !== ws) return;
        att = this.attachmentOf(ws);
      }
      this.renewEarly(ws, att);
      if (this.cut.has(ws)) return; // (closed in this turn)
      // As it is now: a revocation in this turn took `renew` out of it, whether or not it is remembered (`revokeSockets`).
      att = this.attachments.get(att.sid) ?? att;
    }
    // The answer that a `sub` still waits for is not its successor's.
    if (msg.t === "sub" || msg.t === "unsub") this.dropDenied(att.sid, msg.qid);
    // An expired (or revoked) token never runs anything anonymously: the frame is refused until the client sends `auth`.
    if ((msg.t === "sub" || msg.t === "mut" || msg.t === "q") && this.frameRefused(att)) {
      const error = { code: "auth_expired", message: "the token expired; send {t:\"auth\"} with a fresh one" };
      if (!told) this.send(ws, this.authExpiredFrame(att.identity));
      if (msg.t === "mut") this.send(ws, { t: "mres", mid: msg.mid, ok: false, error });
      else if (msg.t === "q") this.send(ws, { t: "qres", qid: msg.qid, ok: false, error });
      else this.send(ws, { t: "err", ...error, qid: msg.qid });
      return;
    }
    // A refused migration: nothing runs on the old schema with the new code.
    if (this.refused && (msg.t === "sub" || msg.t === "mut" || msg.t === "q")) {
      if (msg.t === "mut") this.send(ws, { t: "mres", mid: msg.mid, ok: false, error: this.refused });
      else if (msg.t === "q") this.send(ws, { t: "qres", qid: msg.qid, ok: false, error: this.refused });
      else this.send(ws, { t: "err", ...this.refused, qid: msg.qid });
      return;
    }
    // A shard that only reads (`readOnlyStop`): no subscription or mutation outcome lives here to drop or acknowledge.
    if (this.readOnlyStop && (msg.t === "unsub" || msg.t === "ack")) return;
    switch (msg.t) {
      case "hello": {
        if (att.hello) {
          this.send(ws, { t: "err", code: "duplicate_hello", message: "hello already received" });
          return;
        }
        let verified: Identity | null = null;
        if (msg.token !== undefined) {
          const v = await this.verifyToken(msg.token, this.addressOf(ws));
          if (this.waitingOf(ws).over) return; // (closed meanwhile, by the shard)
          if (v.unavailable) return this.closeUnavailable(ws);
          verified = v.identity;
          if (!verified) this.send(ws, { t: "err", code: "unauthenticated", message: "invalid token", ...(v.revoked ? { revoked: true as const } : {}) });
        }
        // Read after the await: a revocation may have marked this socket meanwhile, and must not be written over.
        const current = ws.deserializeAttachment() as Attachment;
        const identity = verified ?? current.identity;
        const token = verified ? msg.token : current.token;
        // What this hello negotiates replaces what an earlier one did (a hello racing another past the check above).
        const { token: _old, ack: _ack, rum: _rum, renew: renewAt, ...prevAtt } = current;
        const renew = verified ? this.renewOf(token, verified) : renewAt !== undefined ? { renew: renewAt } : {};
        const rowdiff = msg.features?.includes("rowdiff") === true;
        const vdiff = msg.features?.includes("vdiff") === true;
        const ident = msg.features?.includes("ident") === true;
        const acks = msg.features?.includes("ack") === true;
        const batch = msg.features?.includes("batch") === true;
        const zframe = msg.features?.includes("zframe") === true && zframeSupported();
        const rum = msg.features?.includes("rum") === true;
        const ephemeral = msg.features?.includes("ephemeral") === true;
        att = { ...prevAtt, ...(rum ? { rum: true as const } : {}), identity, clientId: msg.clientId, hello: true, ...(identity && token ? { token } : {}), ...renew, ...(rowdiff ? { rowdiff: true as const } : {}), ...(vdiff ? { vdiff: true as const } : {}), ...(ident ? { ident: true as const } : {}), ...(batch ? { batch: true as const } : {}), ...(acks ? { ack: true as const } : {}), ...(zframe ? { zframe: true as const } : {}), ...(ephemeral ? { eph: prevAtt.eph ?? { m: memberId(), ch: [] } } : {}) };
        if (!this.saveAttachment(ws, att)) {
          // Refused as an invalid token is (the client knows that it runs signed out), never cut to what fits (#541).
          this.identityRefused(ws, att);
          const { token: _drop, renew: _renew, ...rest } = att;
          att = { ...rest, identity: null };
          this.saveAttachment(ws, att);
        }
        const features = [...(rowdiff ? ["rowdiff" as const] : []), ...(vdiff ? ["vdiff" as const] : []), ...(ident ? ["ident" as const] : []), ...(msg.features?.includes("query") ? ["query" as const] : []), ...(acks ? ["ack" as const] : []), ...(batch ? ["batch" as const] : []), ...(msg.features?.includes("qbatch") ? ["qbatch" as const] : []), ...(zframe ? ["zframe" as const] : []), ...(ephemeral ? ["ephemeral" as const] : []), ...(rum ? ["rum" as const] : [])];
        const colo = rum ? this.coloFor() : null;
        this.send(ws, { t: "ready", shard: this.shardName ?? "", version: this.version, epoch: this.epoch, ...(features.length ? { features } : {}), ...(colo ? { colo } : {}) });
        // `ready` goes out alone (the client reads it before it knows the server batches), and as text (before it knows
        // the server compresses); everything after may batch, and go compressed.
        if (batch) this.batching.add(ws);
        if (zframe) this.zframes.add(ws);
        return;
      }
      case "q":
        try {
          this.answerQuery(ws, att, msg);
        } catch (e) {
          if (!(e instanceof ColdMiss)) throw e;
          // The frames after it do not wait for the old rows that it reads.
          this.ctx.waitUntil(this.answerLate(ws, att.sid, msg, e));
        }
        return;

      case "sub":
        // One that failed (`close`) is asked for again: this `sub` runs it.
        if (this.dormant.get(`${att.sid}\n${qidKey(msg.qid)}`)?.told) this.detach(att.sid, msg.qid);
        this.warmDormant(Infinity, att.sid);
        if (this.cut.has(ws)) return;
        // Waking them may have marked the attachment (`tok`).
        this.subscribe(ws, this.attachmentOf(ws), msg);
        if (this.pullerMemo) this.armAlarm();
        return;
      case "unsub":
        if (this.detach(att.sid, msg.qid)) this.unpersistSub(ws, att, qidKey(msg.qid));
        if (this.pullerMemo) this.armAlarm();
        return;
      case "ack":
        this.acknowledge(ws, att, msg.mids);
        return;
      // Feature "ephemeral": channels in memory, no row and no version (ephemeral.ts).
      case "join":
        this.eph.join(ws, att.sid, msg.ch, msg.state, "state" in msg, msg.ref);
        return;
      case "leave":
        this.eph.leave(ws, att.sid, msg.ch);
        return;
      case "pub":
        this.eph.publish(ws, att.sid, msg.ch, msg.data, msg.ref);
        return;
      case "mut": {
        const mid = msg.mid;
        // Per user, not per claims as the query results are (#570): a retry after the claims changed must find the outcome
        // of the first try, else the mutation runs twice. Only its own client can name it (`clientId`, `mid`).
        const dedup = { identity: identityKey(att.identity), clientId: att.clientId ?? "", mid: qidKey(mid) };
        const answer = (o: MutationOutcome) => this.send(ws, o.ok ? { t: "mres", mid, ok: true, value: o.value, version: o.version } : { t: "mres", mid, ok: false, error: o.error });
        const denied = this.checkCallable(msg.fn, "mutation", false, att.code);
        if (denied && isBehind(denied)) {
          // (Sent before, it may have run while the shard had it: then its outcome is here.)
          const saved = this.dedupLookup(dedup.identity, dedup.clientId, dedup.mid);
          if (saved !== null) return answer(parse(saved) as MutationOutcome);
          return this.denyFrame(ws, att.sid, { t: "mres", mid, ok: false, error: denied }, dedup);
        }
        const live = denied ?? (await this.checkSensitive(msg.fn, att));
        if ("code" in live) return answer("revoked" in live ? this.refusal(dedup) : { ok: false, error: live });
        // A cut socket (catalog §5, BB1): its held mutations were removed, so nothing it sent after them may commit
        // before the client resends them, whatever the gate state now. No `mres`, nothing queued.
        if (this.cut.has(ws)) return;
        // Those that wait for a deploy came before it, and their client would send them again after it: refused now, in order.
        if (this.heldBehind.size) this.answerHeld([...this.heldBehind].filter((h) => h.sid === att.sid && h.dedup), true);
        this.enqueue({
          fn: msg.fn,
          args: msg.args,
          ctx: live,
          dedup,
          origin: { sid: att.sid, mid },
          ...(att.ack ? { acks: true as const } : {}),
          at: Date.now(),
          // The outcome was encoded once for the dedup ring: the frame is that JSON behind `t`/`mid` (same keys, same
          // order as `answer`'s object form), not a second encoding of the value.
          resolve: (o, json) => (json !== undefined ? this.send(ws, mresFrame(mid, json)) : answer(o)),
        });
        return;
      }
      case "auth": {
        // `token: null` = sign out: the socket continues anonymously.
        let identity: Identity | null = null;
        if (msg.token !== null) {
          const v = await this.verifyToken(msg.token, this.addressOf(ws));
          if (this.waitingOf(ws).over) return; // (closed meanwhile, by the shard)
          if (v.unavailable) return this.closeUnavailable(ws);
          identity = v.identity;
          if (!identity) {
            this.send(ws, { t: "err", code: "unauthenticated", message: "invalid token", ...(v.revoked ? { revoked: true as const } : {}) });
            return;
          }
        }
        this.takeIdentity(ws, identity, msg.token ?? undefined, this.renewOf(msg.token ?? undefined, identity));
        return;
      }
    }
  }

  /** A one-shot query over the socket. It throws `ColdMiss` alone. */
  private answerQuery(ws: WebSocket, att: Attachment, msg: Extract<ClientMessage, { t: "q" }>): void {
    const denied = this.checkCallable(msg.fn, "query", false, att.code);
    if (denied) return this.denyFrame(ws, att.sid, { t: "qres", qid: msg.qid, ok: false, error: denied });
    const p = this.probe();
    try {
      const ctx: AuthCtx = { identity: att.identity };
      const cached = this.cachedValue(msg.fn, msg.args, ctx);
      const r = cached ?? this.engine.runQuery(msg.fn, msg.args, ctx, { cold: this.oldRows.reader });
      const value = r.value;
      const usage = "usage" in r ? r.usage : undefined;
      if (!cached) checkAnswer(msg.fn, value);
      this.emit(p, "query", msg.fn, null, () => stringify(value ?? null).length, "none", usage);
      this.limitAdvice(msg.fn, usage);
      this.send(ws, { t: "qres", qid: msg.qid, ok: true, value, version: this.version });
    } catch (e) {
      if (e instanceof ColdMiss) throw e;
      const error = sendableError(errInfo(e, "Error"), msg.fn);
      this.reportError("query", msg.fn, error, e);
      this.emit(p, "query", msg.fn, error, undefined, "none");
      this.send(ws, { t: "qres", qid: msg.qid, ok: false, error });
    }
  }

  /** As `answerQuery`, once its files of old rows are here: under who the socket is by then, as a frame that came now. */
  private async answerLate(ws: WebSocket, sid: string, msg: Extract<ClientMessage, { t: "q" }>, miss: ColdMiss): Promise<void> {
    const gone = () => this.cut.has(ws) || this.sockets.get(sid) !== ws;
    const refuse = (error: WireError) => gone() || this.send(ws, { t: "qres", qid: msg.qid, ok: false, error });
    try {
      await this.oldRows.read(() => {
        if (gone()) return;
        const att = this.attachmentOf(ws);
        if (this.refused) refuse(this.refused);
        else if (this.frameRefused(att)) refuse({ code: "auth_expired", message: "the token expired; send {t:\"auth\"} with a fresh one" });
        else this.answerQuery(ws, att, msg);
      }, miss);
    } catch (e) {
      refuse(errInfo(e, "Unavailable"));
    }
  }

  /** The socket goes on under `identity`: the one of an `auth` frame (null: signed out), or its own token's, renewed. */
  private takeIdentity(ws: WebSocket, identity: Identity | null, token: string | undefined, renew: Pick<Attachment, "renew">): void {
    const { token: _old, renew: _renew, ...prevAtt } = this.attachmentOf(ws);
    const { sid } = prevAtt;
    // Attached acks are mids, keyed by the socket's identity when read back (`rebuildRegistry`, `applyRing`): under
    // another identity they would name that identity's outcomes. Their full keys stay in `pendingAcks` and land in
    // the next ring row; a hibernation before it loses them, which only spills those outcomes.
    if (prevAtt.acks && identityKey(prevAtt.identity) !== identityKey(identity)) delete prevAtt.acks;
    // A renewal (same identity and claims, a later `exp`) while every patch reached the socket: its values are
    // current and every entry and gate it reads stays the same, so only the token changes (no re-run, no snaps).
    // A subscription that did read a field of the token is the exception (`renewedInPlace`), and so is a channel whose
    // `authorize` refuses the new one (`reauth`).
    const renewal = sameIdentityClaims(prevAtt.identity, identity) && !this.expiredNotified.has(sid) && !isExpired(prevAtt.identity) && !this.isRevoked(prevAtt.identity);
    const att: Attachment = { ...prevAtt, identity, ...(token !== undefined ? { token } : {}), ...renew };
    if (!this.saveAttachment(ws, att)) {
      // The client already takes this socket for the new identity's: neither the one before nor an anonymous one may
      // run its frames. Its next socket sends the token in `hello`, whose refusal tells it that it runs signed out.
      this.identityRefused(ws, att);
      this.closeSignedOut(ws, prevAtt);
      return;
    }
    this.expiredNotified.delete(sid);
    if (renewal) {
      // Dormant subscriptions stay dormant: their values are as current as the live ones'.
      this.stats.authRenewals++;
      this.eph.reauth(ws, sid, true);
      this.renewedInPlace(ws, prevAtt);
      return;
    }
    // Its channels are authorized again under the new identity (feature "ephemeral").
    this.eph.reauth(ws, sid);
    // Not a renewal: a frame still being compressed for this socket (feature "zframe") holds values of the identity
    // before; its `snap`/`patch` are dropped unsent (as on a revocation), and the fresh snaps below replace them.
    if (this.zsending.has(ws)) this.zcut.set(ws, (this.zcut.get(ws) ?? 0) + 1);
    // Identity changed: every subscription of this socket is re-evaluated under the new identity (the dormant ones
    // run first, so each has its entry to re-bind from).
    this.warmDormant(Infinity, sid);
    for (const sub of [...(this.subs.get(sid)?.values() ?? [])]) {
      const waits = this.dormant.get(`${sid}\n${sub.qk}`);
      if (waits) {
        // It failed again, or waits for old rows: it runs as who the socket is by then, and what it had was another's.
        if (waits.cold) delete waits.cold.json;
        continue;
      }
      const { fn, args } = this.queries.get(sub.key) ?? { fn: "", args: {} };
      // Each on its own: whatever becomes of one, those after it are not left with the identity before.
      try {
        this.detach(sid, sub.qid);
        const { entry, gate } = this.bind(sid, sub.qid, fn, args, identity);
        this.sendSnap(ws, att, sub.qid, entry, gate);
      } catch (e) {
        this.fault(`${fn} failed as its socket's identity changed`, e);
        this.shelve(sid, sub.qid, fn, args, e);
      }
    }
    this.markTokenSids();
  }

  /** Whether, and from when, the shard asks about `token` again (`Attachment.renew`). A JWT says itself when it ends. */
  private renewOf(token: string | undefined, identity: Identity | null): Pick<Attachment, "renew"> {
    if (!token || identity?.exp === undefined || !this.cfg.auth?.renews?.() || unverifiedJwtPayload(token)) return {};
    return { renew: renewalTime(identity.exp) };
  }

  private asker(ws: WebSocket, sid: string, token: string, identity: Identity): Asker {
    return {
      renewal: () => whose(identity),
      waits: () => this.sockets.get(sid) === ws && this.attachmentOf(ws).token === token,
    };
  }

  /** In the last part of an identity's life: its token is asked about again behind the traffic, and nothing waits. */
  private renewEarly(ws: WebSocket, { sid, renew, token, identity }: Attachment): void {
    if (!renew || renew > Date.now() || !token || !identity?.exp || this.renewingEarly.has(sid)) return;
    const asked = this.tokenChecks.early(token, identity.exp, this.asker(ws, sid, token, identity));
    if (!asked) return;
    this.renewingEarly.add(sid);
    const done = asked.then((answer) => {
      this.renewingEarly.delete(sid);
      if (answer) this.renewed(ws, sid, token, answer);
    });
    this.ctx.waitUntil(done.catch((e: unknown) => console.error(`ember: ${this.shardName ?? "?"}: a socket's renewal failed: ${messageOf(e)}`)));
  }

  /**
   * The identity ended, but its token may not have: nothing is delivered and no frame runs until the token has answered,
   * then every value is sent again. Once per socket at a time. No answer in time (`TokenChecks.limits`): the socket is
   * closed, so its client reconnects, shows that it does, and sends again what was not answered.
   */
  private renew(ws: WebSocket, sid: string): Promise<void> {
    let w = this.renewing.get(sid);
    if (!w) {
      w = { frames: 0, bytes: 0, done: Promise.resolve() };
      this.renewing.set(sid, w);
      // Not in this turn: a commit's delivery may be walking this socket's subscriptions.
      w.done = Promise.resolve()
        .then(() => this.renewOver(ws, sid))
        .catch((e: unknown) => {
          console.error(`ember: ${this.shardName ?? "?"}: a socket's renewal failed: ${messageOf(e)}`);
          this.closeToRetry(ws, this.attachmentOf(ws), "ember: the session could not be renewed");
        })
        .finally(() => this.renewing.delete(sid));
      this.ctx.waitUntil(w.done);
    }
    return w.done;
  }

  private async renewOver(ws: WebSocket, sid: string): Promise<void> {
    if (this.sockets.get(sid) !== ws) return;
    this.flushSubs(ws);
    const att = this.attachmentOf(ws);
    const { token, identity } = att;
    // Stored first: an eviction loses what waits here, and the boot must know (`rebuildRegistry`). Ended for good, too: with
    // a clock that is set back it would hold again, and what was not delivered would be missing.
    if (!token || !identity || !this.saveAttachment(ws, { ...att, renew: 0, identity: { ...identity, exp: 0 } })) return this.closeToRetry(ws, att, "ember: the session could not be renewed");
    const answer = await this.tokenChecks.insist(token, this.asker(ws, sid, token, identity));
    if (answer) this.renewed(ws, sid, token, answer);
    else if (this.sockets.get(sid) === ws && this.attachmentOf(ws).token === token) this.closeToRetry(ws, this.attachmentOf(ws), "ember: the session could not be checked");
  }

  /** The token of `ws` answered: the socket goes on under that identity, or without one when the session is gone. */
  private renewed(ws: WebSocket, sid: string, token: string, { identity, renewAt }: Checked): void {
    if (this.sockets.get(sid) !== ws || this.cut.has(ws)) return;
    this.flushSubs(ws);
    const att = this.attachmentOf(ws);
    // Another token since (`auth`), or none (`revokeSockets`).
    if (att.token !== token || !att.identity) return;
    if (!identity || this.isRevoked(identity) || this.isRevoked(att.identity)) return this.endAccess(ws, att, this.isRevoked(identity ?? att.identity));
    // Never back to an answer older than the socket's own: it only waits for the next one.
    if (!isExpired(att.identity) && identity.exp !== undefined && identity.exp <= (att.identity.exp ?? 0)) {
      if (!this.saveAttachment(ws, { ...att, renew: renewAt })) this.closeSignedOut(ws, att);
      return;
    }
    this.takeIdentity(ws, kept(identity), token, identity.exp === undefined ? {} : { renew: renewAt });
  }

  /** Expired from now on: its patches stop and its frames are refused until a fresh token arrives (`auth`). */
  private endAccess(ws: WebSocket, att: Attachment, revoked: boolean): void {
    // A frame still being compressed for it (feature "zframe") was produced before: dropped, never sent after this.
    if (this.zsending.has(ws)) this.zcut.set(ws, (this.zcut.get(ws) ?? 0) + 1);
    const { token: _token, renew: _renew, ...rest } = att;
    // A mark that cannot be kept (an older runtime's attachment with no room for it): the socket goes, not the revocation.
    if (!this.saveAttachment(ws, { ...rest, identity: att.identity && { ...att.identity, exp: 0 } })) return this.closeSignedOut(ws, att);
    this.expiredNotified.add(att.sid);
    this.send(ws, { t: "authExpired", ...(revoked ? { revoked: true as const } : {}) });
  }

  /** Tells the client, and the operator's log, that an identity does not fit in its socket. */
  private identityRefused(ws: WebSocket, att: Attachment): void {
    console.error(`ember: ${this.shardName ?? "?"}: a socket's identity is refused: ${JSON.stringify(att.identity).length} characters do not fit in its attachment${att.eph?.ch.length ? `, beside the ${JSON.stringify(att.eph).length} of its channels` : ""}`);
    this.send(ws, { t: "err", ...IDENTITY_TOO_LARGE });
  }

  /**
   * Closes a socket so that its client reconnects (1013: with a backoff), subscribes anew and sends its unanswered
   * mutations again. Nothing that it still sent here runs.
   */
  private closeToRetry(ws: WebSocket, att: Attachment, why: string): void {
    this.closeForGood(ws, att, 1013, why);
  }

  /**
   * The token of a `hello` or an `auth` could not be checked: the client is told so, and closed with 1013, which every
   * release of it answers by coming back later with the same session. Going on would be as nobody, or as the one before.
   */
  private closeUnavailable(ws: WebSocket): void {
    this.send(ws, { t: "err", code: "auth_unavailable", message: "the token could not be checked: retry" });
    this.closeToRetry(ws, this.attachmentOf(ws), "ember: the token could not be checked");
  }

  /** Closes a socket whose identity may not be used any more. */
  private closeSignedOut(ws: WebSocket, att: Attachment): void {
    this.closeForGood(ws, att, 4401, "ember: sign in again");
  }

  /** Nothing that `ws` still sent runs. */
  private closeForGood(ws: WebSocket, att: Attachment, code: number, why: string): void {
    this.cut.add(ws);
    this.waitingOf(ws).over = true;
    // Stored, not only in `cut`: the object may be evicted before the close is done. No `hello`: no frame runs at all.
    // (`hold` stays: the boot scan cuts and closes such a socket again.)
    this.putAttachment(ws, { sid: att.sid, identity: null, clientId: att.clientId, hello: false, ...(att.hold === undefined ? {} : { hold: att.hold }) });
    this.closeNow(ws, code, why);
    this.dropSocket(att.sid);
  }

  /**
   * After a renewal: only the subscriptions that read a field of the token before (or whose check did) belong to that
   * token. They run again under the new one, and those that changed are sent. The dormant ones of a socket that has any
   * (`tok`) run first: which they are is not known after a wake.
   */
  private renewedInPlace(ws: WebSocket, prev: Attachment): void {
    const { sid, identity } = this.attachmentOf(ws);
    const cold = new Set<string>();
    // One token has a field that the other lacks: a function may have seen its name (`callerId`).
    const other = callerId(prev.identity) !== callerId(identity);
    if (prev.tok || other) {
      for (const d of this.dormant.values()) if (d.sid === sid) cold.add(qidKey(d.qid));
      this.warmDormant(Infinity, sid);
    }
    for (const sub of [...(this.subs.get(sid)?.values() ?? [])]) {
      let entry = this.queries.get(sub.key);
      if (!entry) continue; // dormant
      let gate = sub.gate ? this.gates.get(sub.gate) : undefined;
      if (cold.has(sub.qk)) {
        // Run under the new token just now: what the client holds may be of the one before.
        if (other || byToken(entry.who) || (gate && byToken(gate.who))) this.sendSnap(ws, this.attachmentOf(ws), sub.qid, entry, gate);
        continue;
      }
      if (reads(entry.who, identity) && (!gate || reads(gate.who, identity))) continue;
      const held = [sub.held ? undefined : entry.json, stringify(gate?.error ?? null)];
      const { fn, args } = entry;
      try {
        this.detach(sid, sub.qid);
        ({ entry, gate } = this.bind(sid, sub.qid, fn, args, identity));
      } catch (e) {
        this.fault(`${fn} failed as its socket's token was renewed`, e);
        this.shelve(sid, sub.qid, fn, args, e);
        continue;
      }
      if (entry.json !== held[0] || stringify(gate?.error ?? null) !== held[1]) this.sendSnap(ws, this.attachmentOf(ws), sub.qid, entry, gate);
    }
    this.markTokenSids();
  }

  /**
   * `sensitive` mutations over a socket: the identity must still have a live session in the Auth DO (sign-out and
   * revocation are immediate, not after the JWT's 5 minutes). Anonymous sockets run them anonymously. A check that
   * cannot be made (the hook threw: the session store out of reach) refuses the mutation as `auth_unavailable`, not as
   * an ended session (#424): nothing runs, and the client may send it again.
   * What the mutation runs with: for a `sensitive` one the identity just checked, as over HTTP, so a role that is gone
   * counts at once (#651), and so does a revocation that reaches it by a claim that the socket's own does not have. The
   * socket keeps its own, and its subscriptions theirs, until its next token or renewal.
   */
  private async checkSensitive(fn: string, att: Attachment): Promise<{ code: string; message: string; revoked?: true } | AuthCtx> {
    if (!att.identity || !this.engine.functionInfo(fn)?.sensitive) return { identity: att.identity };
    const hook = this.cfg.auth;
    if (!att.token || !hook) return { code: "reauth_required", message: `${fn} is sensitive, and the claims of the identity leave this socket no room for its token (16 KB): call it over HTTP, or make the claims smaller` };
    let fresh: Identity | null = null;
    try {
      const verified = (async () => hook.verify(att.token!, { sensitive: true, waitUntil: this.waitUntil }))();
      const revoked = await this.revokedWhile(att.identity, verified, (now) => now ?? null);
      if (revoked) return revoked;
      fresh = (await verified) ?? null;
      if (fresh) fresh = outsideIdentity(fresh);
    } catch (e) {
      const message = messageOf(e);
      if (!unreported(e)) {
        console.error(`ember: mutation ${fn} on ${this.shardName}: auth_unavailable: ${message}`);
        this.reportError("mutation", fn, { code: "auth_unavailable", message }, e);
      }
      return { code: "auth_unavailable", message: "the session could not be checked: retry" };
    }
    if (!fresh || fresh.subject !== att.identity.subject) return { code: "unauthenticated", message: "the session is no longer valid" };
    return { identity: kept(fresh) };
  }

  /** The auth hook's background work (the JWKS refresh after its TTL) outlives the event that started it. */
  private readonly waitUntil = (p: Promise<unknown>): void => this.ctx.waitUntil(p);

  /** The address that the client of `ws` connected from, where it is known. */
  private addressOf(ws: WebSocket): string | undefined {
    return this.ctx.getTags(ws).find((t) => t.startsWith("ip:"))?.slice(3);
  }

  /**
   * A verified, unexpired, unrevoked identity, or null; `revoked` when a revocation (`revokeSockets`) refused
   * it (#217 b4: the refusal says so, and the client asks for a fresh token); `unavailable` when it could not be checked
   * (the hook threw), which says nothing about the token (#424).
   *
   * An answer may be from before a revocation that came while it was on its way, and one without `iat` (a session token)
   * does not say. The hook is then asked again, of the live session: that answer is from after it, so a session that
   * ended is refused and a new sign-in is not. A JWT is refused instead: it says the same however often it is asked about.
   * `said`: the Worker's answer, asked about again at once.
   */
  private async verifyToken(token: string, client: string | undefined, said?: Identity): Promise<{ identity: Identity | null; revoked: boolean; unavailable?: true }> {
    const hook = this.cfg.auth;
    if (!hook) return { identity: null, revoked: false };
    const jwt = unverifiedJwtPayload(token) !== null;
    if (said && jwt) return { identity: null, revoked: true };
    const ask = (opts: Partial<EmberAuthVerifyOptions>) => (async () => hook.verify(token, { waitUntil: this.waitUntil, ...(client ? { client } : {}), ...opts }))();
    try {
      for (let asks = said ? 1 : 0, last = said; asks < TOKEN_ASKS; asks++) {
        const meanwhile: RevokeMatch[] = [];
        this.arriving.add(meanwhile);
        let verified: Identity | null;
        try {
          if (!last) verified = (await ask({})) ?? null;
          else {
            const again = await within(ask({ sensitive: true, renewal: { ...whose(last), used: false } }).then((identity) => ({ identity })), this.tokenChecks.limits.attemptMs);
            if (!again) throw new Error("no answer in time to a check after a revocation");
            verified = again.identity ?? null;
          }
        } finally {
          this.arriving.delete(meanwhile);
        }
        const identity = verified && kept(outsideIdentity(verified));
        if (!identity || isExpired(identity)) return { identity: null, revoked: last !== undefined };
        if (this.isRevoked(identity)) return { identity: null, revoked: true };
        const came = meanwhile.some((m) => revokeMatches(m, identity));
        if (!came && (last || !this.mayPredate(identity))) return { identity, revoked: false };
        if (jwt || issuedAt(identity) !== null) return { identity: null, revoked: true };
        last = identity;
      }
      return { identity: null, revoked: true };
    } catch (e) {
      // (One that the hook holds back is as many as its client sends.)
      if (heldBack(e) === null && !unreported(e)) console.error(`ember: a socket of ${this.shardName ?? "?"}: auth_unavailable: ${messageOf(e)}`);
      return { identity: null, revoked: false, unavailable: true };
    }
  }

  /** `authExpired`, marked `revoked` when a remembered revocation, not only the token's expiry, refuses `identity`. */
  private authExpiredFrame(identity: Identity | null): ServerMessage {
    return this.isRevoked(identity) ? { t: "authExpired", revoked: true } : { t: "authExpired" };
  }

  /**
   * Clients may only call public functions of the right type (internal ones are for the scheduler and crons). `caller`: the version of
   * the caller's code, when it is known: one that is not the shard's gets `behindError` for a function that is not here.
   */
  private checkCallable(fn: string, type: "query" | "mutation", internal = false, caller?: string): WireError | null {
    if (this.refused) return this.refused;
    const info = this.engine.functionInfo(fn);
    if (!info || (info.visibility !== "public" && !internal)) return behindError(this.env, caller, fn) ?? { code: "FunctionNotFound", message: `Function ${fn} not found` };
    if (info.type !== type) return { code: "InvalidFunction", message: `${fn} is a ${info.type}, not a ${type}` };
    return null;
  }

  /** The refusals that wait (`denyFrame`), in the order of their frames. */
  private readonly heldBehind = new Set<HeldAnswer>();

  /**
   * Refuses a socket's frame. One for a function that only its Worker's version of the app may have (`isBehind`) is not answered for
   * `BEHIND_MS`: the deploy that brings the function resets this object, mostly sooner, and the client sends again on its next socket
   * what had no answer. Of the frame only what the answer needs is kept.
   */
  private denyFrame(ws: WebSocket, sid: string, frame: HeldAnswer["frame"], dedup?: HeldAnswer["dedup"]): void {
    if (!isBehind(frame.t === "err" ? frame : frame.error)) return this.send(ws, frame);
    const full = this.heldBehind.size >= MAX_HELD_BEHIND;
    const held: HeldAnswer = { ws, sid, frame, ...(dedup && { dedup }), timer: full ? undefined : setTimeout(() => this.answerHeld([held]), BEHIND_MS) };
    if (full) this.answerHeld([held]);
    else this.heldBehind.add(held);
  }

  /**
   * The answers that waited go out. A mutation's is its outcome from here on, stored before it is sent and before a later mutation of its
   * socket runs: the client that lost it sends the mutation again, and after the deploy it would run on top of that one. In the dedup
   * table, whatever the client: an outcome that wrote nothing leaves the change log's ring for good (`OutcomeEntry`), the later one's does not.
   * One whose socket is gone gets no answer and may run, unless `later`: one of its socket is about to.
   */
  private answerHeld(all: HeldAnswer[], later = false): void {
    const there = (h: HeldAnswer) => this.sockets.get(h.sid) === h.ws && !this.cut.has(h.ws);
    const refused = all.filter((h) => h.dedup && (later || there(h)));
    if (refused.length) {
      this.driver.transaction(() => {
        if (refused.length === 1) this.driver.guard.loneWrite();
        for (const { dedup: d, frame } of refused) this.spill([d!.identity, d!.clientId, d!.mid, stringify({ ok: false, error: (frame as { error: WireError }).error })], Date.now());
      });
    }
    for (const h of all) {
      if (h.timer !== undefined) clearTimeout(h.timer);
      this.heldBehind.delete(h);
      if (there(h)) this.send(h.ws, h.frame);
    }
  }

  /** Forgets answers that wait: that of the subscription `qid`, or all of a socket that closed but its mutations' (one of its frames may still have its turn). */
  private dropDenied(sid: string, qid?: Id): void {
    for (const h of this.heldBehind) {
      if (h.sid !== sid || (qid === undefined ? h.dedup : !(h.frame.t === "err" && h.frame.qid === qid))) continue;
      if (h.timer !== undefined) clearTimeout(h.timer);
      this.heldBehind.delete(h);
    }
  }

  /** Full snapshot (or error) of one subscription; remembers the identity it was computed under for `resume`. */
  private sendSnap(ws: WebSocket, att: Attachment, qid: Id, entry: QueryEntry, gate?: GateEntry): void {
    const error = gate?.error ?? entry.error;
    const sub = this.subs.get(att.sid)?.get(qidKey(qid));
    if (sub?.held) sub.held = undefined;
    if (error) {
      this.send(ws, { t: "err", ...error, qid });
      return;
    }
    if (entry.urls) this.urlsMoved(att.sid);
    const valueField = entry.value === undefined ? "" : `,"value":${entry.json}`;
    if (att.ident) {
      this.send(ws, `{"t":"snap","qid":${stringify(qid)},"version":${this.version}${valueField},"ik":${stringify(identTag(att.identity, entry.who))}}`);
      return;
    }
    if (att.clientId) {
      this.subIdent = true;
      this.driver.exec(
        "INSERT INTO _ember_sub_ident(client_id, qid, identity, at) VALUES (?, ?, ?, ?) ON CONFLICT(client_id, qid) DO UPDATE SET identity = excluded.identity, at = excluded.at",
        att.clientId, qidKey(qid), identTag(att.identity, entry.who), Date.now(),
      );
    }
    this.send(ws, `{"t":"snap","qid":${stringify(qid)},"version":${this.version}${valueField}}`);
  }

  /**
   * Records a subscription for hibernation: in the attachment when it fits (free), else a `_ember_subs` row. The
   * attachment is written once at the end of the frame (`flushSubs`), not once per `sub` of a batch frame (each write
   * was a JSON.stringify of the whole attachment and a structured clone).
   */
  private persistSub(ws: WebSocket, att: Attachment, qk: string, fn: string, args: string): Attachment {
    const next: Attachment = { ...att, subs: [...(att.subs ?? []).filter((x) => x[0] !== qk), [qk, fn, args]] };
    this.wsAttachment.set(ws, next);
    this.attachments.set(att.sid, next);
    let pending = this.unflushed.get(ws);
    if (!pending) this.unflushed.set(ws, (pending = new Set()));
    pending.add(qk);
    return next;
  }

  /** Forgets a subscription in both stores (it should be in one; a leftover in the other would revive it). */
  private unpersistSub(ws: WebSocket, att: Attachment, qk: string): void {
    if (att.subs?.some((x) => x[0] === qk)) {
      const next: Attachment = { ...att, subs: att.subs.filter((x) => x[0] !== qk) };
      this.wsAttachment.set(ws, next);
      this.attachments.set(att.sid, next);
      if (!this.unflushed.has(ws)) this.unflushed.set(ws, new Set());
    }
    this.unflushed.get(ws)?.delete(qk);
    this.deleteTableSub(att.sid, qk);
  }

  /** Sockets whose attachment changed in this frame, with the qids `persistSub` recorded (not in any store yet). */
  private readonly unflushed = new Map<WebSocket, Set<string>>();

  /**
   * Writes the attachment of a socket whose subscriptions changed in this frame. The ones recorded in the frame stay
   * in it while it fits (oldest first), the rest go to `_ember_subs`; each qid ends in exactly one store.
   */
  private flushSubs(ws: WebSocket): void {
    this.saveUrls();
    const pending = this.unflushed.get(ws);
    if (!pending) return;
    this.unflushed.delete(ws);
    const att = this.wsAttachment.get(ws);
    if (!att) return;
    if (this.putAttachment(ws, att)) {
      for (const qk of pending) this.deleteTableSub(att.sid, qk); // it was in the table (overflow, older runtime)
      return;
    }
    const subs = att.subs ?? [];
    const next: Attachment = { ...att, subs: subs.filter((x) => !pending.has(x[0])) };
    let size = JSON.stringify(reserved(next)).length;
    const spilled: Array<[string, string, string]> = [];
    for (const x of subs) {
      if (!pending.has(x[0])) continue;
      const add = JSON.stringify(x).length + 1;
      if (size + add <= MAX_ATTACHMENT_BYTES) {
        size += add;
        next.subs!.push(x);
      } else spilled.push(x);
    }
    if (this.putAttachment(ws, next, size)) {
      this.attachments.set(att.sid, next);
      for (const [qk] of next.subs!) if (pending.has(qk)) this.deleteTableSub(att.sid, qk);
      for (const [qk, fn, args] of spilled) this.writeTableSub(att.sid, qk, fn, args);
    } else if (!this.saveAttachment(ws, att)) this.closeSignedOut(ws, att); // else: every one is in the table
  }

  private tableSubsOf(sid: string): Set<string> {
    let set = this.tableSubs.get(sid);
    if (!set) this.tableSubs.set(sid, (set = new Set()));
    return set;
  }

  private writeTableSub(sid: string, qk: string, fn: string, args: string): void {
    this.driver.exec("INSERT OR REPLACE INTO _ember_subs(sock, qid, fn, args) VALUES (?, ?, ?, ?)", sid, qk, fn, args);
    this.tableSubsOf(sid).add(qk);
  }

  /** Deletes the qid's `_ember_subs` row if it has one (known in memory: no query, no row written otherwise). */
  private deleteTableSub(sid: string, qk: string): void {
    const set = this.tableSubs.get(sid);
    if (!set?.delete(qk)) return;
    if (!set.size) this.tableSubs.delete(sid);
    this.driver.exec("DELETE FROM _ember_subs WHERE sock = ? AND qid = ?", sid, qk);
  }

  private subscribe(ws: WebSocket, att: Attachment, msg: Extract<ClientMessage, { t: "sub" }>): void {
    const existing = this.subs.get(att.sid)?.get(qidKey(msg.qid));
    if (existing) {
      // Re-subscribing an errored (or refused) qid re-runs it; a healthy duplicate is a client bug.
      if (!this.queries.get(existing.key)?.error && !(existing.gate && this.gates.get(existing.gate)?.error)) {
        this.send(ws, { t: "err", code: "duplicate_qid", message: "qid already subscribed", qid: msg.qid });
        return;
      }
      this.detach(att.sid, msg.qid);
    }
    const denied = this.checkCallable(msg.fn, "query", false, att.code);
    if (denied) return this.denyFrame(ws, att.sid, { t: "err", ...denied, qid: msg.qid });
    // A failing query stays subscribed (errored) and is re-run after matching commits or on re-sub.
    let bound: ReturnType<Shard["bind"]>;
    try {
      bound = this.bind(att.sid, msg.qid, msg.fn, msg.args, att.identity);
    } catch (e) {
      this.fault(`${msg.fn} failed as it was subscribed to`, e);
      this.shelve(att.sid, msg.qid, msg.fn, msg.args, e);
      this.persistSub(ws, att, qidKey(msg.qid), msg.fn, stringify(msg.args));
      return;
    }
    const { entry, gate } = bound;
    if (this.tokenSids.size) {
      this.markTokenSids();
      if (this.cut.has(ws)) return;
      att = this.attachmentOf(ws);
    }
    att = this.persistSub(ws, att, qidKey(msg.qid), msg.fn, stringify(msg.args));
    if (!gate?.error && !entry.error && msg.resume && entry.readSet && this.resumeUnchanged(msg.resume, att, msg.qid, entry)) {
      this.send(ws, { t: "snap", qid: msg.qid, version: this.version, unchanged: true });
    } else {
      this.sendSnap(ws, att, msg.qid, entry, gate);
    }
  }

  /**
   * True when the client's value at `resume.version` is still current: same epoch, the client's last snapshot
   * of this qid was computed under the socket's current identity, every version since is in the change log,
   * and none of those changes touches the query's read-set.
   */
  private resumeUnchanged(resume: { version: number; epoch: string; ik?: string }, att: Attachment, qid: Id, entry: QueryEntry): boolean {
    const readSet = entry.readSet;
    if (!readSet) return false;
    if (resume.epoch !== this.epoch || resume.version > this.version) return false;
    if (!this.resumable(readSet, resume.version, entry) || this.mayLag(resume.version)) return false;
    if (att.ident) {
      // The tag of the snapshot the client holds (echoed): same identity as this socket's, or a full snap.
      if (resume.ik !== identTag(att.identity, entry.who)) return false;
    } else {
      if (!att.clientId) return false;
      const owner = this.driver.exec("SELECT identity FROM _ember_sub_ident WHERE client_id = ? AND qid = ?", att.clientId, qidKey(qid)).rows[0];
      if (!owner || owner.identity !== identTag(att.identity, entry.who)) return false;
    }
    if (resume.version === this.version) return true;
    // A reconnect storm (after a deploy) resumes the same few queries from the same few versions: the answer for
    // (entry, version) holds until the shard's version moves (a commit re-runs the entry and may change its read set).
    let memo = this.resumeMemo;
    if (memo.version !== this.version) this.resumeMemo = memo = { version: this.version, byEntry: new Map() };
    let byVersion = memo.byEntry.get(entry);
    if (!byVersion) memo.byEntry.set(entry, (byVersion = new Map()));
    const known = byVersion.get(resume.version);
    if (known !== undefined) return known;
    const changes = this.changesSince(resume.version);
    const unchanged = changes !== null && !this.engine.matches(readSet, changes);
    byVersion.set(resume.version, unchanged);
    return unchanged;
  }

  /** `resumeUnchanged` answers per (entry, resume version), valid for the shard version they were computed at. */
  private resumeMemo: { version: number; byEntry: Map<QueryEntry, Map<number, boolean>> } = { version: -1, byEntry: new Map() };
  /**
   * Parsed change-log rows by version (a version's changes never change; a ring slot is reused only for a newer one):
   * resumes read and parse each row once, not once per subscription.
   */
  private readonly parsedChanges = new Map<number, RowChange[] | null>();
  private parsedSize = 0;

  /** Every change after `version`, or null when the change log no longer covers them all (too old: full snapshot). */
  private rememberChanges(version: number, changes: RowChange[]): void {
    // A version over `changeLogEntryMaxBytes` (`applyRing` marked it null): only a snapshot answers a resume across it,
    // from memory as from its row. The mark survives the reset, and its changes are never kept.
    const oversized = this.parsedChanges.get(version) === null;
    if (this.parsedSize > 20_000) {
      this.parsedChanges.clear();
      this.parsedSize = 0;
      if (oversized) this.parsedChanges.set(version, null);
    }
    if (!oversized && !this.parsedChanges.has(version)) {
      this.parsedChanges.set(version, changes);
      this.parsedSize += changes.length;
    }
    const old = version - ringSize(this.cfg);
    if (this.parsedChanges.has(old)) {
      this.parsedSize -= this.parsedChanges.get(old)?.length ?? 0;
      this.parsedChanges.delete(old);
    }
  }

  private changesSince(version: number): RowChange[] | null {
    // Further back than the change log holds: no read can answer it.
    if (this.version - version > ringSize(this.cfg)) return null;
    const out: RowChange[] = [];
    let missing = false;
    for (let v = version + 1; v <= this.version; v++) {
      const c = this.parsedChanges.get(v);
      // A version whose changes were over `changeLogEntryMaxBytes`: only a full snapshot answers.
      if (c === null) return null;
      if (!c) {
        missing = true;
        break;
      }
      for (const x of c) out.push(x);
    }
    if (!missing) return out;
    const rows = this.driver.exec("SELECT version, changes FROM _ember_changes WHERE version > ? ORDER BY version", version).rows;
    // A version gone from the ring (one row short) or an oversized one in range (its out-of-ring row: one more).
    if (rows.length !== this.version - version) return null;
    // Bounded: a resume burst keeps a few thousand changes; dropped whole (and re-read) past that.
    if (this.parsedSize > 20_000) {
      this.parsedChanges.clear();
      this.parsedSize = 0;
    }
    const all: RowChange[] = [];
    for (const r of rows) {
      const v = Number(r.version);
      let c = this.parsedChanges.get(v);
      if (c === undefined) {
        c = parse(r.changes as string) as RowChange[] | null;
        this.parsedChanges.set(v, c);
        this.parsedSize += c?.length ?? 0;
      }
      if (c === null) return null;
      for (const x of c) all.push(x);
    }
    for (const v of this.parsedChanges.keys()) if (v <= this.version - ringSize(this.cfg)) this.parsedChanges.delete(v);
    return all;
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    if (this.unarmed) this.armUnarmed();
    const att = ws.deserializeAttachment() as Attachment | null;
    this.waitingOf(ws).gone = true;
    if (att?.sid) this.dropHeld(ws, att.sid);
    if (att?.sid) this.dropSocket(att.sid, att.urls);
    this.outbox.delete(ws);
    this.unflushed.delete(ws);
    this.zsending.delete(ws);
    this.zclosed.add(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    if (this.unarmed) this.armUnarmed();
    const att = ws.deserializeAttachment() as Attachment | null;
    this.waitingOf(ws).gone = true;
    if (att?.sid) this.dropHeld(ws, att.sid);
    if (att?.sid) this.dropSocket(att.sid, att.urls);
    // Frames queued for a broken socket are never sent: as on close, nothing of it is kept.
    this.outbox.delete(ws);
    this.unflushed.delete(ws);
    this.zsending.delete(ws);
    this.zclosed.add(ws);
  }

  // ------------------------------------------------------------------ RPC (Worker / System)

  /** Pre-warm: construct, migrate and load the registry while the Worker verifies auth. */
  async warm(shard: string): Promise<{ version: number; epoch: string }> {
    this.setShardName(shard);
    this.stats.prewarms++;
    return { version: this.version, epoch: this.epoch };
  }

  /** `internal`: callers inside the deployment (actions) may run internal functions; clients may not. */
  /**
   * `internal`: callers inside the deployment (actions) may run internal functions; clients may not.
   * `opts.caller`: the caller measures this RPC and records the point (`outcome.metrics` carries the rows).
   * `opts.asGiven`: an answer of `null` that comes from a handler which returned nothing is `undefined` (`runQueryAsGiven`).
   */
  async query(
    shard: string,
    fn: string,
    args: unknown,
    identity: Identity | null,
    internal = false,
    opts: { caller?: boolean; system?: boolean; resume?: { version: number; epoch: string; ik: string }; warm?: boolean; asGiven?: boolean; until?: boolean; codeVersion?: string } = {},
  ): Promise<MutationOutcome> {
    this.setShardName(shard);
    const pulling = this.pullGate();
    if (pulling) await pulling;
    return this.withOldRows(() => this.queryNow(fn, args, identity, internal, opts));
  }

  /** `run`, whose answer waits for the old rows that it reads. */
  private async withOldRows(run: () => MutationOutcome): Promise<MutationOutcome> {
    try {
      return run();
    } catch (e) {
      if (!(e instanceof ColdMiss)) throw e;
      return this.oldRows.read(run, e).catch((x: unknown) => ({ ok: false, error: errInfo(x, "Unavailable") }));
    }
  }

  /**
   * `POST /api/query/batch`: up to `MAX_QUERY_BATCH` client queries in one RPC, all under the request's one verified
   * identity. Each is exactly one `query(…, internal = false, { caller: true })` (the same public-function, revocation,
   * `authorize` and argument checks) with its own outcome: one failing never fails the others. All run in one turn, so
   * every outcome is at the same shard version, but for those that waited for old rows (`.retain()`).
   */
  async queryBatch(shard: string, items: QueryBatchItem[], identity: Identity | null, codeVersion?: string): Promise<MutationOutcome[]> {
    this.setShardName(shard);
    const pulling = this.pullGate();
    if (pulling) await pulling;
    if (!Array.isArray(items) || items.length > MAX_QUERY_BATCH) throw Object.assign(new Error(`at most ${MAX_QUERY_BATCH} queries per batch`), { code: "InvalidArgument" });
    return Promise.all(items.map((q) => this.withOldRows(() => this.queryNow(q.fn, q.args, identity, false, { caller: true, ...(q.resume ? { resume: q.resume } : {}), ...(q.warm === true ? { warm: true } : {}), ...(codeVersion ? { codeVersion } : {}) }))));
  }

  private queryNow(
    fn: string,
    args: unknown,
    identity: Identity | null,
    internal: boolean,
    opts: { caller?: boolean; system?: boolean; resume?: { version: number; epoch: string; ik: string }; warm?: boolean; asGiven?: boolean; until?: boolean; codeVersion?: string },
  ): MutationOutcome {
    const denied = this.checkCallable(fn, "query", internal, opts.codeVersion) ?? this.checkRevoked(identity);
    if (denied) return notRun(denied);
    // An action gets the answer, or the error, as RPC carries it: a `Date` too. For anyone else it becomes JSON.
    const toAction = internal && opts.caller === true;
    const p = opts.caller ? { t: 0, r: this.driver.rowsRead, w: this.driver.rowsWritten } : this.probe();
    let usage: Usage | undefined;
    const metrics = (bytesOut: number, error?: { code: string }): CallMetrics => withSingletons({ rowsRead: this.driver.rowsRead - p!.r, rowsWritten: this.driver.rowsWritten - p!.w, bytesOut, ...usageMetrics(usage, error) });
    try {
      const ctx: AuthCtx = callerCtx(identity, internal && opts.system === true);
      // (`runQueryAsGiven`: what is cached is the answer everyone else gets, which no longer says that nothing was returned.)
      const cached = opts.asGiven ? undefined : this.cachedValue(fn, args, ctx);
      // A client query whose subscription follows (`httpFirst`): its run is kept for that `sub` (`takePrefetched`).
      const track: IdentityTrack = { read: false };
      const r = cached ?? (opts.warm === true && !internal ? this.prefetchRun(fn, args, ctx, track) : this.engine.runQuery(fn, args, ctx, { identity: track, cold: this.oldRows.reader, ...(opts.asGiven ? { asGiven: true as const } : {}) }));
      if (!cached) readWhole(r.value, track);
      if ("usage" in r) usage = r.usage;
      this.limitAdvice(fn, usage);
      const value = r.value;
      if (!toAction && !cached) checkAnswer(fn, value);
      const at = { version: this.version, epoch: this.epoch, ik: identTag(identity, cached ? cached.entry.who : whoOf(identity, { identityRead: true, tokenRead: track.token === true })) };
      // The caller's value (same epoch and identity) is still current: nothing it read changed since its version.
      const rs = opts.resume;
      if (rs && r.readSet && rs.epoch === this.epoch && rs.ik === at.ik && rs.version <= this.version && this.resumable(r.readSet, rs.version, cached?.entry) && !this.mayLag(rs.version)) {
        const changes = rs.version === this.version ? [] : this.changesSince(rs.version);
        if (changes !== null && !(changes.length && this.engine.matches(r.readSet, changes))) {
          if (opts.caller) return { ok: true, unchanged: true, ...at, metrics: metrics(0) };
          this.emit(p, "query", fn, null, () => 0, "none", usage);
          return { ok: true, unchanged: true, ...at };
        }
      }
      // The result's size only when metrics are on (serializing it again costs as much as the reply itself).
      const until = opts.until && r.readSet ? urlTimesOf(r.readSet)?.[2] : undefined;
      if (opts.caller) return { ok: true, value, ...at, ...(until === undefined ? {} : { until }), metrics: metrics(metricsEnabled(this.env) ? stringify(value ?? null).length : 0) };
      // Synchronous inside the DO: in production the clock does not move here (0 ms, timing "none").
      this.emit(p, "query", fn, null, () => stringify(value ?? null).length, "none", usage);
      return { ok: true, value, ...at };
    } catch (e) {
      if (e instanceof ColdMiss) throw e;
      const info = errInfo(e, "Error");
      const error = toAction ? info : sendableError(info, fn);
      this.reportError("query", fn, error, e);
      if (opts.caller) return { ok: false, error, metrics: metrics(0, error) };
      this.emit(p, "query", fn, error, undefined, "none");
      return { ok: false, error };
    }
  }

  /** Callers (Worker, actions, auth outbox) have already verified `identity`, including `sensitive` functions. */
  async mutation(
    shard: string,
    fn: string,
    args: unknown,
    identity: Identity | null,
    internal = false,
    opts: MutationCallOptions = {},
  ): Promise<MutationOutcome> {
    this.setShardName(shard);
    const pulling = this.pullGate();
    const revoked = pulling ? await this.revokedWhile(identity, pulling) : null;
    const dedup = opts.dedupKey ? { dedup: { identity: identityKey(identity), clientId: "\u0000rpc", mid: opts.dedupKey, okOnly: true } } : {};
    const refused = this.checkCallable(fn, "mutation", internal, opts.codeVersion);
    if (!refused && revoked) return this.refusal(dedup.dedup);
    const denied = refused ?? this.checkRevoked(identity);
    if (denied) return notRun(denied);
    return new Promise((resolve) => this.enqueue({ fn, args, ctx: callerCtx(identity, internal && opts.system === true), resolve, at: Date.now(), ...(opts.caller ? { caller: true } : {}), ...(opts.gate ? { gate: true as const } : {}), ...dedup }));
  }

  /**
   * Ends access for an identity on this shard now, instead of when its token expires (an app's session-end hook: a
   * sign-out, a revoked session, a password reset, a member removed). Every socket whose identity `match` reaches is
   * told `authExpired` and runs nothing until it sends a fresh token (`close: true` closes it instead, code 4401). For
   * `forMs` (default: as long as a token of the app's lives, 10 minutes at least; at most 24 hours) a token for that identity issued before now is refused here, on
   * sockets and on HTTP calls, so a client cannot come back with the same unexpired JWT; a token whose `iat` is later
   * (a new sign-in) is not affected. `{ claim: "sid", value }` reaches one session; `{ subject }` every session of a
   * user. An identity is whole or its socket has none (`saveAttachment`), so every claim is matched. Returns the sockets reached.
   *
   * No mutation this shard already holds under that identity commits once this returned, whatever `forMs` and the token's
   * `iat` (`refuseWaiting`): those queued for a group commit, and calls whose identity is known and that wait to be queued.
   * What waits behind a `hello` or `auth` still being verified has none yet; that socket gets no access by an answer from
   * before the revocation (`verifyToken`).
   *
   * `forMs` left out: `revokeMsOf`, as long as a token of the app's lives.
   */
  async revokeSockets(shard: string, match: RevokeMatch, opts: { forMs?: number; close?: boolean } = {}): Promise<{ sockets: number }> {
    this.setShardName(shard);
    const invalid = revokeMatchError(match);
    if (invalid) throw Object.assign(new Error(invalid), { code: "InvalidArgument" });
    const forMs = Math.min(REVOKE_MAX_MS, Math.max(0, opts.forMs ?? (await revokeMsOf(this.cfg.auth))));
    // Not remembered: the caller must know the revocation did not happen (sockets here run nothing anyway).
    this.assertNotAhead();
    const now = Date.now();
    this.unremembered = this.unremembered.filter((r) => r.until > now);
    this.driver.exec("DELETE FROM _ember_revoked WHERE until <= ?", now);
    if (forMs > 0) {
      this.driver.exec(
        "INSERT INTO _ember_revoked(k, at, until) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at, until = excluded.until",
        revokeKey(match), now, now + forMs,
      );
    } else {
      // Remember nothing: an earlier revocation of the same identity is forgotten too.
      this.driver.exec("DELETE FROM _ember_revoked WHERE k = ?", revokeKey(match));
      this.unremembered.push({ match, until: now + UPGRADE_MS });
    }
    this.revocations = null;
    this.tokenChecks.forget((identity) => revokeMatches(match, identity));
    this.refuseWaiting(match, opts.close === true);
    let reached = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachmentOf(ws) as Attachment | null;
      if (!att?.sid || !att.identity || !revokeMatches(match, att.identity)) continue;
      reached++;
      if (opts.close) {
        // Its frames still waiting (behind a session check or a pull) do nothing: they were never answered.
        this.closeForGood(ws, att, 4401, "ember: access revoked");
        continue;
      }
      this.endAccess(ws, att, true);
    }
    return { sockets: reached };
  }

  /** Calls whose identity is good and that wait for something before they are queued: the revocations that came meanwhile. */
  private readonly arriving = new Set<RevokeMatch[]>();

  /**
   * Waits for `p`: the refusal when `identity` was revoked meanwhile, whether or not the revocation is remembered. `next`:
   * the identity that the call goes on with, when `p` says it: refused for the same, and for a revocation from before.
   */
  private async revokedWhile<T>(identity: Identity | null, p: Promise<T>, next?: (value: T) => Identity | null): Promise<ReturnType<typeof revokedError> | null> {
    if (!identity) return p.then(() => null);
    const meanwhile: RevokeMatch[] = [];
    this.arriving.add(meanwhile);
    let then: Identity | null;
    try {
      const value = await p; // on a line of its own: as an argument of `next?.()` it is skipped when there is no `next`
      then = next?.(value) ?? null;
    } finally {
      this.arriving.delete(meanwhile);
    }
    return this.isRevoked(then) || meanwhile.some((m) => revokeMatches(m, identity) || (then !== null && revokeMatches(m, then))) ? revokedError() : null;
  }

  /** A revoked identity's answer to a mutation: the outcome of one that had run already (sent again, its answer lost), else the refusal. */
  private refusal(d: Pending["dedup"]): MutationOutcome {
    const saved = d ? this.dedupLookup(d.identity, d.clientId, d.mid) : null;
    return saved !== null ? (parse(saved) as MutationOutcome) : { ok: false, error: revokedError() };
  }

  /**
   * The mutations waiting for a group commit that `match` reaches leave the queue and are answered now (`refusal`), before
   * their sockets are told (or closed, `close`): the backlog runs over several turns, and their identity was checked when
   * they were queued. The same mutation sent under another identity keeps its place.
   */
  private refuseWaiting(match: RevokeMatch, close: boolean): void {
    for (const meanwhile of this.arriving) meanwhile.push(match);
    const refused = (p: Pending) => p.ctx.identity !== null && revokeMatches(match, p.ctx.identity);
    const waiting = this.pending.filter(refused);
    if (!waiting.length) return;
    this.pending = this.pending.filter((p) => !refused(p));
    for (const p of waiting) {
      const ws = close && p.origin ? this.sockets.get(p.origin.sid) : undefined;
      const now = ws && this.attachmentOf(ws).identity;
      // The close would drop the answer with the frame still being compressed and all that waits behind it (`closeNow`),
      // and the client would send the mutation again.
      if (ws && now && revokeMatches(match, now) && this.zsending.delete(ws)) {
        this.zclosed.add(ws);
        this.outbox.delete(ws);
      }
      p.resolve(this.refusal(p.dedup));
    }
  }

  /** Revocations still remembered (`revokeSockets`), cached until the next one. */
  private revocations: Array<{ match: RevokeMatch; at: number; until: number }> | null = null;

  /**
   * The revocations of the last minute that are not remembered (`forMs: 0`), for an upgrade whose token the Worker checked before one
   * of them. In memory only: an object that starts again in between has forgotten them, and goes by the Worker's answer.
   */
  private unremembered: Array<{ match: RevokeMatch; until: number }> = [];

  private remembered(): Array<{ match: RevokeMatch; at: number; until: number }> {
    // A shard that only reads (`readOnlyStop`): `_ember_revoked` is not read, and nothing runs for any identity anyway (callers
    // refuse right after; `checkIdentity` refuses on its own).
    if (this.readOnlyStop) return [];
    return (this.revocations ??= this.driver
      .exec("SELECT k, at, until FROM _ember_revoked")
      .rows.map((r) => ({ match: revokeOf(r.k as string), at: r.at as number, until: r.until as number }))
      .filter((r): r is { match: RevokeMatch; at: number; until: number } => r.match !== null));
  }

  /** Whether `identity` holds a token issued before a revocation that reaches it and is still remembered. */
  private isRevoked(identity: Identity | null): boolean {
    if (!identity || !this.remembered().length) return false;
    const now = Date.now();
    const iat = issuedAt(identity);
    return this.remembered().some(
      (r) =>
        r.until > now &&
        revokeMatches(r.match, identity) &&
        // No `iat`: a session's own revocation (its `sid`) still refuses it, but a whole user's cannot, since a new
        // sign-in could not be told apart. The token of a socket is asked about again instead (`mayPredate`).
        (iat === null ? !("subject" in r.match) : iat <= r.at),
    );
  }

  /**
   * Whether what was said of a token may be from before a revocation of its whole user, or before one of `others`, which
   * the identity cannot tell: it has no `iat`.
   */
  private mayPredate(identity: Identity, others: ReadonlyArray<{ match: RevokeMatch; until: number }> = []): boolean {
    if (issuedAt(identity) !== null) return false;
    const now = Date.now();
    const reaches = (r: { match: RevokeMatch; until: number }) => r.until > now && revokeMatches(r.match, identity);
    return this.remembered().some(reaches) || others.some(reaches);
  }

  /** For the Worker before it runs an action as `identity`: the refusal when this shard holds it as revoked. */
  async checkIdentity(shard: string, identity: Identity): Promise<{ code: string; message: string; revoked?: true } | null> {
    this.setShardName(shard);
    // A refused shard runs nothing, and an action on it would run the new code against it: refused before it starts.
    // (RuntimeSchemaTooNew: `_ember_revoked` belongs to a newer runtime, so the revocation cannot be checked either.)
    if (this.refused) return { code: this.refused.code, message: this.refused.message };
    return this.checkRevoked(identity);
  }

  /** `Engine.occupied`, for the Worker before it runs an operator's action here. A refused shard runs nothing: no. */
  async holdsRows(shard: string): Promise<boolean> {
    this.setShardName(shard);
    return !this.refused && this.engine.occupied();
  }

  /** The refusal for a revoked identity on an RPC call (HTTP and actions pass identities the Worker verified). */
  private checkRevoked(identity: Identity | null): { code: string; message: string; revoked?: true } | null {
    return this.isRevoked(identity) ? revokedError() : null;
  }

  /** `id`: the job id, or null when its dedup key / id is already taken. */
  async enqueueJob(shard: string, job: JobInput): Promise<{ id: string | null }> {
    this.setShardName(shard);
    if (this.refused) throw Object.assign(new Error(this.refused.message), { code: this.refused.code });
    const runAt = job.runAt ?? Date.now();
    this.armFirst(runAt);
    const id = this.insertJob({ ...job, runAt });
    this.armAlarm(undefined, true);
    return { id };
  }

  /**
   * Cancels a job by id that has not started: pending, or handed to the Queue and not claimed yet (the consumer's claim
   * then finds nothing and skips it). True when one was removed (a running or finished job is not affected).
   */
  async cancelJob(shard: string, id: string): Promise<boolean> {
    this.setShardName(shard);
    const ok = this.cancelRow(id);
    if (ok) this.armAlarm(undefined, true);
    return ok;
  }

  /**
   * RPC (admin `POST /api/_ember/due/arm`, due-indexes.md §6.1): the arm walk's call. Reaching the shard booted it, which
   * already armed; this releases the leases whose job is gone, reads the due bindings again and arms for them, whatever
   * the instance held. A refused shard arms nothing (`refused`).
   */
  async dueArm(shard: string): Promise<DueArmAnswer> {
    this.setShardName(shard);
    const bindings = this.due.keys;
    if (this.refused) return { bindings, armed: null, refused: { code: this.refused.code, message: this.refused.message }, parked: {} };
    const now = Date.now();
    this.driver.transaction(() => this.due.releaseEnded(now));
    this.due.reset();
    const next = this.due.candidates(now);
    if (this.lastArmed === undefined) this.armEarlier(false);
    else this.armAlarm();
    return { bindings, armed: next.length ? Math.max(now, Math.min(...next)) : null, refused: null, parked: this.due.parkedCounts() };
  }

  /**
   * RPC, the walk of a build of a global index or a projection (docs/design/routing.md §3.7): wakes the shard, which goes on with what it owes, and says per
   * id which build it is done with (0: not with this one yet), and what keeps it from sending. A refused shard is done with none.
   */
  async gidxArm(shard: string): Promise<GidxArmAnswer> {
    this.setShardName(shard);
    if (this.refused) return { done: {}, refused: { code: this.refused.code, message: this.refused.message } };
    await this.openIndexes(GATE_ATTEMPT_MS);
    this.gidx.kick();
    if (this.lastArmed === undefined) this.armEarlier(false);
    const blocked = this.gidx.closed || this.proj.mustOpen ? (this.isReplicatedSource && this.catalogMoved && !this.bucketLayout() ? "layout_secret" : "not_open") : this.gidx.unkeyed ? "directory_secret" : null;
    return { done: { ...this.gidx.done(), ...this.proj.done() }, refused: null, ...(blocked ? { blocked } : {}) };
  }

  /** RPC (admin `GET /api/_ember/due`, due-indexes.md §10): the due bindings, what is due now and what is held back. */
  async dueList(shard: string): Promise<FileResult<DueListed[]>> {
    return this.dueOp(shard, () => this.due.list(Date.now()));
  }

  /** RPC (admin `GET /api/_ember/due/parked`): a page of one binding's parked rows, in id order. */
  async dueParked(shard: string, o: { table: string; index: string; cursor: string | null; limit: number }): Promise<FileResult<DueParkedPage>> {
    return this.dueOp(shard, () => this.due.parked(o.table, o.index, o.cursor, o.limit) ?? noDueIndex(o));
  }

  /**
   * RPC (admin `POST /api/_ember/due/retry`, due-indexes.md §5.4): the parked rows of `ids`, or every one of the
   * binding, start a new episode and the alarm is set for them. Not an engine mutation: it writes no document.
   */
  async dueRetry(shard: string, o: { table: string; index: string; ids: string[] | null }): Promise<FileResult<{ retried: number }>> {
    const r = this.dueOp(shard, () => this.driver.transaction(() => ({ retried: this.due.retry(o.table, o.index, o.ids) ?? noDueIndex(o) })));
    if (r.ok && r.value.retried) this.armAlarm();
    return r;
  }

  private dueOp<T>(shard: string, fn: () => T): FileResult<T> {
    this.setShardName(shard);
    if (this.refused) return { ok: false, code: this.refused.code, message: this.refused.message };
    try {
      return { ok: true, value: fn() };
    } catch (e) {
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    }
  }

  /** Migration / backfill state for `GET /api/_ember/status` (waking the shard runs its migration first). */
  async status(shard: string): Promise<ShardStatus> {
    this.setShardName(shard);
    return this.statusNow(shard);
  }

  private statusNow(shard: string): ShardStatus {
    const expectedVersion = this.cfg.schema.manifest.version;
    const codeVersion = codeVersionOf(this.env);
    const schemaVersion = this.getMeta("schema_version");
    // A shard that only reads (`readOnlyStop`): neither `_ember_indexes` nor `_ember_migrations` is read.
    const hasIndexes = !this.readOnlyStop && this.driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_indexes'").rows.length > 0;
    const staged = hasIndexes
      ? this.driver.exec(`SELECT "tbl", "name", "kind", "cursor", "until" FROM "_ember_indexes" ORDER BY "tbl", "name"`).rows.map((r) => ({
          table: String(r.tbl),
          index: String(r.name),
          kind: String(r.kind),
          cursor: Number(r.cursor),
          until: Number(r.until),
        }))
      : [];
    const toInfo = (r: Record<string, unknown> | undefined): MigrationErrorInfo | null =>
      r
        ? {
            at: r.at as number,
            fromVersion: (r.from_version as string | null) ?? null,
            toVersion: r.to_version as string,
            code: (r.code as string) ?? "MigrationFailed",
            message: (r.message as string) ?? "",
          }
        : null;
    // A shard that only reads (`readOnlyStop`): nothing was recorded in `_ember_migrations` (nor is it read: its shape is theirs).
    const ahead = this.readOnlyStop;
    const accepted = acceptedOf(this.getMeta("accepted"));
    const last = ahead ? undefined : this.driver.exec("SELECT * FROM _ember_migrations WHERE to_version = ? ORDER BY id DESC LIMIT 1", expectedVersion).rows[0];
    const lastError = ahead ? undefined : this.driver.exec("SELECT * FROM _ember_migrations WHERE ok = 0 ORDER BY id DESC LIMIT 1").rows[0];
    return {
      shard,
      expectedVersion,
      ...(codeVersion ? { codeVersion } : {}),
      schemaVersion,
      ready: !this.refused && schemaVersion === expectedVersion && staged.length === 0,
      staged,
      migrationError: ahead ?? (this.refused && last && last.ok === 0 ? toInfo(last) : null),
      lastMigrationError: ahead ?? toInfo(lastError),
      version: this.version,
      databaseSize: this.ctx.storage.sql.databaseSize,
      ...(accepted.length ? { accepted } : {}),
      ...(this.hasInbox() ? { authInbox: { stuckProfileSync: inboxStuck(this.driver), stuck: inboxStuckCount(this.driver) } } : {}),
      ...(this.hasSessions() ? { authSessions: sessionStatus(this.driver) } : {}),
      ...(this.hasAuthCommands() ? { authCommands: this.authCommandsStatus() } : {}),
      ...(ahead ? {} : { ...this.blobBacklogHigh(), ...this.cold.trouble() }),
    };
  }

  /** Read-only data browser (`GET /api/_ember/data`, admin only). `table: null` lists the tables. */
  async browse(shard: string, table: string | null, cursor: string | null, limit?: number, opts: { jobs?: "open" | "done" } = {}): Promise<BrowseResult> {
    this.setShardName(shard);
    // Runtime tables of a newer runtime, and app tables whose storage format this runtime never checked (the boot
    // stopped before `migrate()`): nothing is shown rather than something misread.
    if (this.readOnlyStop) return { ok: false, error: { code: this.readOnlyStop.code, message: this.readOnlyStop.message } };
    // A refused migration: the app tables hold the old schema (or a newer storage format, StorageFormatTooNew), and the
    // deployed manifest would decode them wrong. The table list (counts) and the internal tables are still served; any
    // other name is refused, in the deployed manifest or not (a table the new schema dropped is still on this shard).
    if (this.refused && table !== null && !(BROWSABLE_INTERNAL as readonly string[]).includes(table)) return { ok: false, error: { code: this.refused.code, message: this.refused.message } };
    const { tables } = this.cfg.schema.manifest;
    return browse(this.driver, this.cfg.schema.manifest, table, cursor, limit, { ...opts, elsewhere: (t) => !this.isReplicatedSource && tables[t]?.projection !== undefined });
  }

  /** Introspection for tests and the dashboard. */
  async inspect(): Promise<ShardInspection> {
    // Before the reads below: the counters say what ran before this call.
    const sql = structuredClone(this.driver.counters);
    let subs = 0;
    for (const m of this.subs.values()) subs += m.size;
    // A shard that only reads (`readOnlyStop`): the counters of this instance only; the newer runtime's tables are not read.
    const ahead = this.readOnlyStop !== null;
    const alarmDueReads = this.due.reads;
    return {
      version: this.version,
      epoch: this.epoch,
      shard: this.shardName,
      stats: { ...this.stats, ...this.alarmStats, guardReopened: this.driver.guard.reopened, alarmDueReads, batchSizes: [...this.stats.batchSizes] },
      subs,
      queries: this.queries.size,
      shared: [...this.queries.values()].filter((e) => e.who === "*").length,
      gates: this.gates.size,
      dormant: this.dormant.size,
      // Jobs still to run, and failed ones (finished ones stay for `ctx.scheduler.get`: counted in `finishedJobs`).
      jobs: ahead ? [] : (this.driver.exec("SELECT id, job_id, run_at, fn, kind, state, attempts, max_attempts, last_error, dedup_key FROM _jobs WHERE state NOT IN ('success', 'canceled') ORDER BY run_at, id").rows as unknown as JobRow[]).map((r) => (beganOnce({ ...r }) ? { ...r, last_error: null } : r)),
      finishedJobs: ahead ? 0 : Number(this.driver.exec("SELECT COUNT(*) AS n FROM _jobs WHERE state IN ('success', 'canceled')").rows[0]?.n ?? 0),
      bookmarks: ahead ? 0 : ((this.driver.exec("SELECT COUNT(*) AS n FROM _ember_bookmarks").rows[0]?.n as number) ?? 0),
      alarm: await this.ctx.storage.getAlarm(),
      backfilling: !ahead && this.getMeta("backfill") !== null,
      files: ahead ? { total: 0, ready: 0, pending: 0, deleting: 0, unreferenced: 0 } : this.files.stats(),
      openImport: ahead ? null : this.openImport(),
      blobs: ahead ? null : this.blobWaiting(),
      outbox: ahead ? { pending: 0, inFlight: 0, parked: 0 } : outboxStats(this.driver),
      rows: { read: this.driver.rowsRead + this.driver.guardRows.rowsRead, written: this.driver.rowsWritten + this.driver.guardRows.rowsWritten },
      sql,
      ephemeral: { ...this.eph.counts(), ...this.eph.stats },
      due: ahead || this.refused ? [] : this.due.inspect(),
      globalIndexes: ahead || this.refused ? [] : this.gidx.inspect(),
      projections: ahead || this.refused ? [] : this.proj.inspect(),
      ...(this.pulls.active ? { projectionTargets: ahead ? null : this.pulls.status() } : {}),
    };
  }

  /** Live subscriptions, cached results and recent re-runs (the dashboard's reactivity screen; reactivity.ts). */
  async reactivity(shard: string): Promise<ReactivityReport> {
    this.setShardName(shard);
    return reactivityReport({
      shard: this.shardName,
      version: this.version,
      sockets: this.ctx.getWebSockets().length,
      queries: this.queries.values(),
      gates: this.gates.size,
      stats: { reruns: this.stats.reruns, debouncedReruns: this.stats.debouncedReruns, identityRuns: this.stats.identityRuns, splits: this.stats.splits, gateRuns: this.stats.gateRuns, batches: this.stats.batches },
      log: this.rx,
      stringify,
    });
  }

  /** One profiled run of a cached entry (rows read, returned, the `ember dev` advice); touches no entry. Null: gone. */
  async profileQuery(shard: string, key: string): Promise<ProfileResult | null> {
    this.setShardName(shard);
    const entry = this.queries.get(key);
    if (!entry) return null;
    const run = () => this.profiled(entry);
    try {
      return run();
    } catch (e) {
      if (!(e instanceof ColdMiss)) throw e;
      return this.oldRows.read(run, e);
    }
  }

  private profiled(entry: QueryEntry): ProfileResult {
    const profile = newQueryProfile();
    const track = { read: false };
    const read0 = this.driver.rowsRead;
    const phase = this.hasAuthorize(entry.fn) ? { phase: "handler" as const } : {};
    try {
      const r = this.engine.runQuery(entry.fn, entry.args, entry.ctx, { touched: new Set(), identity: track, ...phase, profile, cold: this.oldRows.reader });
      const perf = { read: this.driver.rowsRead - read0, returned: returnedOf(r.value), profile };
      return { fn: entry.fn, ...perf, identityRead: track.read, advice: queryAdvice(perf, track.read, r.usage), error: null };
    } catch (e) {
      if (e instanceof ColdMiss) throw e;
      const err = errInfo(e, "Error");
      return { fn: entry.fn, read: this.driver.rowsRead - read0, returned: 0, profile, identityRead: track.read, advice: [], error: `${err.code}: ${err.message}` };
    }
  }

  // ------------------------------------------------------------------ point-in-time recovery (restore.ts)

  /** Recorded bookmarks, oldest first (`ember restore --list`). */
  async bookmarks(shard: string): Promise<BookmarkRow[]> {
    this.setShardName(shard);
    // Served on a shard refused by RuntimeSchemaTooNew too (a read, harmless), as long as the newer runtime kept these
    // four columns. Restoring from them is refused on such a shard (`restorePrepare`).
    let rows: Record<string, unknown>[];
    try {
      // Oldest first by time: after a restore, a row kept under a new id (`restoreFinish`) is older than its id says.
      rows = this.driver.exec("SELECT id, at, bookmark, reason FROM _ember_bookmarks ORDER BY at, id").rows;
    } catch (e) {
      const a = this.readOnlyStop;
      if (!a) throw e;
      throw new EmberError(a.code, `${a.message} The bookmarks cannot be read by this runtime either (${errInfo(e, "Error").message}).`);
    }
    const inbox = this.hasInbox() || this.hasSessions() ? inboxBookmarkMarks(this.driver) : null;
    return rows.map((r) => {
      const marks = inbox?.get(String(r.bookmark));
      return { id: Number(r.id), at: Number(r.at), bookmark: String(r.bookmark), reason: String(r.reason), ...(marks ? { inbox: marks } : {}) };
    });
  }

  /** Records a bookmark now (null: no PITR in this runtime). */
  async bookmarkNow(shard: string, reason: string): Promise<BookmarkRow | null> {
    this.setShardName(shard);
    // Before `recordBookmark`, whose failures mean "no PITR here": this one is RuntimeSchemaTooNew (409).
    this.assertNotAheadForRestore("bookmark");
    return this.recordBookmark(reason);
  }

  /**
   * Schedules the restore of `bookmark` for the next session (restore.ts has the state machine). Before scheduling
   * it writes a `restore_pending` marker (a fresh nonce: newer than any bookmark it can be asked to restore, so its
   * absence after a restart proves the restore applied) and journals the restore in the System DO (which completes
   * it if the caller dies). Returns the platform's undo bookmark, a copy of the bookmark rows (the restored database
   * has only the older ones), the nonce and this instance's id. The caller then aborts the object (`restoreAbort`)
   * and calls `restoreFinish` on the restarted one.
   */
  async restorePrepare(shard: string, bookmark: string, label: string, opts: { discardNewer?: boolean } = {}): Promise<RestorePrepared> {
    this.setShardName(shard);
    if (this.restoring) throw new Error(`restore_in_progress: a restore of ${shard} is already scheduled; it applies when the object restarts`);
    // Only a newer runtime's tables ask for the flag: a restore is what a half-saved transaction needs.
    if (this.readOnlyStop?.code === "RuntimeSchemaTooNew" && opts.discardNewer !== true) this.assertNotAheadForRestore("restore");
    // The reservation, before the first await (catalog §4.6, F6): a concurrent second prepare is refused at once.
    this.restoring = RESTORE_RESERVED;
    try {
      const nonce = crypto.randomUUID();
      // `global:main`, both layouts (V10, V13): the root records the restore before it is scheduled, or it is refused.
      if (this.isReplicatedSource) await this.restoreRecordAtRoot(nonce);
      // An app shard in the `buckets` layout fences its reports at its bucket first (catalog §7.1 rule 2, DD13, EE13).
      else await this.fenceBeforeRestore(shard, bookmark);
      const prepared = this.readOnlyStop ? await this.restorePrepareAhead(shard, bookmark, label, nonce) : await this.restorePrepareHere(shard, bookmark, label, nonce);
      this.restoring = prepared.nonce;
      return prepared;
    } finally {
      if (this.restoring === RESTORE_RESERVED) {
        this.restoring = null;
        // A post-restore fence or a report the reservation held (II2) is retried now that it ended, and so are the index deliveries.
        if ((this.reportsLive() && (this.reports.refenceAt() !== null || this.reports.dueAt() !== null)) || this.indexCandidate(Date.now()).length) this.armAlarm();
      }
    }
  }

  /** A restore of `global:main` is reserved or pending (F6): `start` is refused meanwhile. */
  private restoreBusy(): boolean {
    return this.restoring !== null || this.getMeta("restore_pending") !== null;
  }

  /**
   * `rootStub.restorePrepared(nonce, at)` (catalog §4.6), 3 attempts: the root keeps `_ember_dir_restores` and raises
   * `bcast_floor` (no resync epoch before slice 5b: 0). Unreachable after them, the restore is refused, nothing scheduled.
   */
  private async restoreRecordAtRoot(nonce: string): Promise<void> {
    let last: unknown;
    let busy: string | null = null;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 100 * 4 ** (i - 1)));
      try {
        if (DIR_TEST_FLAG && dirTest.failRestoreRecord && dirTest.failRestoreRecord--) throw new Error("test: the directory root cannot be reached");
        const r = await this.rootCall((root, id) => root.restorePrepared({ nonce, at: Date.now(), resyncEpoch: 0, ...id }));
        if (r.ok) return;
        // `migrate` between `start` and `open` (§4.6, F6): refused at once, nothing scheduled (409 directory_busy).
        if (r.reason === "closed") {
          busy = r.message;
          break;
        }
        last = new Error(`${r.code} (${r.reason}): ${r.message}`);
      } catch (e) {
        last = e;
      }
    }
    if (busy !== null) throw new EmberError("Unavailable", `directory_busy: ${busy}`, { reason: "directory" } satisfies UnavailableData);
    throw new EmberError("Unavailable", `directory_unavailable: the shard catalog's directory root did not record this restore of ${REPLICATED_SOURCE} after 3 attempts (${errInfo(last, "Error").message}); nothing was scheduled, retry`, { reason: "directory" } satisfies UnavailableData);
  }

  private readonly blobRestores: BlobRestores = {
    prefix: () => restoresPrefix(this.shardName!),
    mayHaveBlobs: () => this.mayHaveBlobs(),
    pending: () => this.restoring !== null,
    heard: (nonces, now) => {
      for (const n of nonces) if (this.getMeta(`restore:${n}`) === null && this.getMeta(BLOB_RESTORED + n) === null) this.setMeta(BLOB_RESTORED + n, stringify({ at: now }));
    },
    lastAt: () => {
      const known = this.driver
        .exec("SELECT v FROM _ember_rt_meta WHERE (k >= 'restore:' AND k < 'restore;') OR (k >= 'blob_restored:' AND k < 'blob_restored;')")
        .rows.map((r) => parse(String(r.v)) as { at: number; stage?: RestoreOutcome["stage"] });
      // One that `failed` brought nothing back.
      const at = known.filter((r) => r.stage !== "failed").map((r) => r.at);
      return at.length ? Math.max(...at) : null;
    },
  };

  /**
   * Whether this shard, or a state that it can be restored to, may have a body, or a file of old rows (`.retain()`): what is in R2 and named
   * only here. The tables of both are made with the first one and never dropped, so without them no earlier state of this history had one. A shard that was restored has another history too: it does not know that one.
   */
  private mayHaveBlobs(): boolean {
    if (Object.values(this.cfg.schema.manifest.tables).some((t) => blobFields(t.document).length > 0)) return true;
    try {
      return this.engine.cold.hasTables() || this.bodies.isWaiting() !== null || this.blobRestores.lastAt() !== null;
    } catch {
      // Tables of a newer runtime.
      return true;
    }
  }

  /** The next instance starts at `bookmark`. In this isolate, it starts with empty tables of projections (`bootCurrent`). */
  private async scheduleRestore(bookmark: string, nonce: string): Promise<string> {
    await this.blobs.markRestore(nonce);
    const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    if (this.isReplicatedSource) restoredInIsolate.set(this.ctx.id.toString(), nonce);
    return undo;
  }

  /** Restore `nonce` is over: done, or it never applied. A later one keeps its own mark. */
  private restoreOver(nonce: string): void {
    const id = this.ctx.id.toString();
    if (restoredInIsolate.get(id) === nonce) restoredInIsolate.delete(id);
  }

  private async restorePrepareHere(shard: string, bookmark: string, label: string, nonce: string): Promise<RestorePrepared> {
    await this.recordBookmark(`pre-restore:${label}`);
    const rows = await this.bookmarks(shard);
    this.setMeta("restore_pending", nonce);
    const journal = singletonStub(this.env, "system");
    let undo: string;
    try {
      await journal?.restoreBegin({ shard, nonce, label, bookmark, rows, instance: this.instance });
      undo = await this.scheduleRestore(bookmark, nonce);
    } catch (e) {
      // Nothing is scheduled: no marker and no journal entry. The `failed` outcome (not just a deleted marker, whose
      // absence means "applied") keeps a late finish of this nonce — the journal settle below is best effort — from
      // reporting a restore.
      this.driver.transaction(() => {
        this.deleteMeta("restore_pending");
        this.setRestoreOutcome(nonce, { stage: "failed", at: Date.now() });
      });
      await journal?.restoreSettle(nonce).catch(() => undefined);
      throw e;
    }
    // Best effort: without it a restore the System DO has to complete records no `undo:` row (the caller has it).
    await journal?.restoreScheduled(nonce, undo).catch(() => undefined);
    // The restored database may predate a migration: the next boot must verify the schema again.
    verifiedInIsolate.delete(this.ctx.id.toString());
    return { undo, rows, nonce, instance: this.instance };
  }

  /**
   * `restorePrepare` on a shard refused by RuntimeSchemaTooNew, with `discardNewer` (restore.ts has the reasoning).
   * Nothing is read from the newer runtime's tables but the bookmark rows (to re-import them, when their columns are
   * still the four this runtime knows), and nothing is written into them: no `pre-restore` row (the undo bookmark is
   * that state), and the marker goes to key-value storage (`AHEAD_MARKER_KEY`), outside the driver's read-only lock.
   */
  private async restorePrepareAhead(shard: string, bookmark: string, label: string, nonce: string): Promise<RestorePrepared> {
    let rows: BookmarkRow[] = [];
    try {
      rows = await this.bookmarks(shard);
    } catch (e) {
      // Columns of the newer runtime: the restored database keeps the rows it has; none are re-imported. Any other
      // read failure stops here, before anything is scheduled.
      if (!/no such (column|table)/i.test((e as Error).message)) throw e;
    }
    const marker = (stage: AheadMarker["stage"]): AheadMarker => ({ nonce, stage });
    await this.ctx.storage.put(AHEAD_MARKER_KEY, marker("pending"));
    const journal = singletonStub(this.env, "system");
    let undo: string;
    try {
      await journal?.restoreBegin({ shard, nonce, label, bookmark, rows, instance: this.instance });
      undo = await this.scheduleRestore(bookmark, nonce);
    } catch (e) {
      // Nothing is scheduled. `failed` (not a deleted marker, whose absence would read as "applied") keeps a late
      // finish of this nonce from reporting a restore.
      await this.ctx.storage.put(AHEAD_MARKER_KEY, marker("failed"));
      await journal?.restoreSettle(nonce).catch(() => undefined);
      throw e;
    }
    await journal?.restoreScheduled(nonce, undo).catch(() => undefined);
    verifiedInIsolate.delete(this.ctx.id.toString());
    console.warn(`ember: restore of ${shard} to ${bookmark} scheduled from a refused shard (${this.readOnlyStop?.code}): what was written after it is discarded; undo ${undo}`);
    return { undo, rows, nonce, instance: this.instance };
  }

  /** The `AHEAD_MARKER_KEY` value (null: none, or not one this runtime wrote). */
  private async aheadMarker(): Promise<AheadMarker | null> {
    const v = await this.ctx.storage.get(AHEAD_MARKER_KEY);
    return isAheadMarker(v) ? v : null;
  }

  /** Restarts the object so the scheduled restore applies (the call fails by design). */
  async restoreAbort(): Promise<void> {
    verifiedInIsolate.delete(this.ctx.id.toString());
    this.ctx.abort("ember restore");
  }

  /**
   * The operator accepts the data a half-saved transaction left (accept.ts). Only on a shard stopped by `PartialWrite`.
   * The caller then restarts the object (`restoreAbort`), as after `restorePrepare`: the next boot finds no open guard.
   */
  async acceptPartialWrite(shard: string, by: string): Promise<AcceptAnswer> {
    this.setShardName(shard);
    if (this.accepting) return { ok: true, value: this.accepting };
    const stop = this.readOnlyStop;
    if (stop?.code !== "PartialWrite") {
      return { ok: false, code: stop?.code ?? "not_stopped", message: stop?.message ?? `${shard} is not stopped by a half-saved transaction (PartialWrite): there is nothing to accept` };
    }
    // A shard both half-saved and rolled back under a newer runtime: its tables are not this runtime's to write.
    const rt = this.getMeta("rt_schema");
    const storedRt = catalogMarker(rt, this.shardName) ?? rt;
    if (runtimeSchemaAhead(storedRt)) {
      const e = runtimeSchemaTooNew(storedRt!);
      return { ok: false, code: e.code, message: e.message };
    }
    if (this.restoring) return { ok: false, code: "restore_in_progress", message: `a restore of ${shard} is already scheduled; it applies when the object restarts` };
    this.restoring = RESTORE_RESERVED;
    const locked = this.driver.readOnly;
    try {
      let undo: string | null = null;
      try {
        undo = await this.ctx.storage.getCurrentBookmark();
      } catch {
        // No PITR here (as in recordBookmark).
      }
      const accepted: PartialWriteAccepted = { at: Date.now(), by, undo };
      this.driver.readOnly = null;
      const rebuilt = this.driver.transaction(() =>
        acceptHalfSaved(
          {
            driver: this.driver,
            kinds: this.cfg.schema.indexKinds,
            shard: this.shardName,
            runtimeDdl: RUNTIME_DDL,
            dedupDdl: (n) => dedupDdl(dedupTable(n)),
            getMeta: (k) => this.getMeta(k),
            setMeta: (k, v) => this.setMeta(k, v),
            also: () => {
              // Other shards were told of the changes the log kept, which may not be all of them. What this one copies from others
              // is asked for again: its copy may be cut too, and a source that gave up on this shard while it was stopped
              // (`dead`) sends it nothing until asked.
              if (this.isReplicatedSource) {
                if (this.replicated.size) {
                  forgetLineage(this.driver);
                  if (!this.pullLayout) resyncAllTargets(this.driver, this.cfg.schema.manifest);
                }
              } else {
                if (kindReceivesReplicated(this.cfg.schema.manifest, shardKindOf(shard))) this.setMeta(BCAST_PENDING, "resync");
                if (this.otherSources().length) this.setMeta(COPIES_OWED, "1");
              }
              // So is what Better Auth's inboxes hold and applied (#235): every user is asked for, their sessions in full.
              if (this.driver.exec("SELECT 1 AS x FROM pragma_table_info('_ember_auth_sev') LIMIT 1").rows.length) sessionForget(this.driver);
              this.oweInboxAudit({ rows: [], bookmark: "" });
              this.setMeta(COLD_ACCEPTED, String(accepted.at));
              this.writeAlarm(Date.now() + 1_000);
            },
          },
          accepted,
        ),
      );
      this.driver.readOnly = locked;
      const value: AcceptResult = { accepted, ...rebuilt };
      this.accepting = value;
      verifiedInIsolate.delete(this.ctx.id.toString());
      // The restart drops what is not durable yet. No test sees this one missing: the output gate holds the answer back until the
      // write is durable, and the caller restarts the shard only after it. The other way to a restart is the alarm, which is set in
      // that same write. Kept all the same: it runs once per acceptance.
      await this.ctx.storage.sync();
      for (const ws of this.ctx.getWebSockets()) this.closeNow(ws, 1012, "ember accept");
      console.warn(`ember: ${shard}: the data of a half-saved transaction was accepted by ${by}; undo ${undo ?? "none"}`);
      return { ok: true, value };
    } catch (e) {
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    } finally {
      this.driver.readOnly = locked;
      this.restoring = null;
    }
  }

  /** Outcome of restore `nonce` on this shard (meta `restore:<nonce>`; null: none recorded). */
  private restoreOutcome(nonce: string): RestoreOutcome | null {
    const v = this.getMeta(`restore:${nonce}`);
    return v === null ? null : (parse(v) as RestoreOutcome);
  }

  private setRestoreOutcome(nonce: string, o: RestoreOutcome): void {
    this.setMeta(`restore:${nonce}`, stringify(o));
    this.blobs.restored();
  }

  /**
   * Completes restore `info.nonce` on the restarted object (boot already ran: migration to the current schema if
   * the bookmark predates it). Each nonce has an outcome in meta `restore:<nonce>`, written only after the restart:
   *   - `failed`: the restore never applied (restarted without it, or scheduling failed) → `restore_not_scheduled`,
   *     however many times finish is called;
   *   - `applied`: the transactional part ran (re-imported rows, `undo:` row, new epoch); the rest may not have;
   *   - `done`: everything ran → the same answer again.
   * Without an outcome, the `restore_pending` marker of this nonce still here means the object did not restart yet
   * (`restore_not_applied`: abort again) or restarted without the restore (→ `failed`). Marker and outcome both
   * absent: the database predates the marker, so the restore applied. Completion then runs in two transactions with
   * idempotent work in between, so a retry (CLI or System alarm) after a crash anywhere redoes what is missing:
   *   1. re-import the bookmark rows the restore rolled back, `undo:` row, new epoch (clients holding a newer
   *      version resubscribe with full snapshots instead of `resume`), outcome `applied`;
   *   2. close (1012) every socket (any of them may have resumed against the old epoch; closing again is harmless),
   *      re-arm the alarm and kick the outbox (jobs, GC and outbox rows came back with the data);
   *   3. `restore:` bookmark row and outcome `done`, together.
   */
  /**
   * `.replicated()` tables after a restore: a restored global:main resends everything (its log went back in time); a
   * restored target asks for a fresh copy (its marks went back). In the pull layout (D-73, §5.4, §8.3) neither: the boot
   * check decides the lineage, and a target restored behind is merely behind: one deployed with the layout (`pull`) or
   * holding a pull copy pulls its catch-up, with no RPC; one mid-migration without a pull copy (`migrating`: push still
   * delivers until the commit) asks push as before.
   */
  private replicatedAfterRestore(): void {
    if (!this.replicated.size) return;
    if (this.isReplicatedSource) {
      if (!this.pullLayout) resyncRestoredMain(this.driver, this.cfg.schema.manifest);
    } else if (this.shardName && kindReceivesReplicated(this.cfg.schema.manifest, shardKindOf(this.shardName)) && !this.targetPullsOnly) {
      this.ctx.waitUntil(this.registerInCatalog(true));
    }
  }

  async restoreFinish(shard: string, info: RestoreFinishInfo): Promise<{ version: number; epoch: string; schemaVersion: string | null }> {
    this.setShardName(shard);
    const kv = await this.aheadMarker();
    const notScheduled = () => new Error("restore_not_scheduled: the shard restarted without applying the restore; nothing was restored");
    if (this.readOnlyStop) {
      // Still ahead after the restart. Only the key-value marker of a restore prepared on the refused shard can be
      // read here (`aheadFinishDecision`); nothing is written into the newer runtime's tables in any case.
      const d = aheadFinishDecision(kv, info, this.instance);
      if (d === "not_scheduled") throw notScheduled();
      if (d === "not_applied") throw new Error("restore_not_applied: the shard has not restarted since the restore was scheduled");
      if (d === "failed") {
        this.restoreOver(info.nonce);
        await this.ctx.storage.put(AHEAD_MARKER_KEY, { nonce: info.nonce, stage: "failed" } satisfies AheadMarker);
        throw notScheduled();
      }
      // `still_ahead`: the restore applied a bookmark taken under a newer runtime (or was scheduled while the shard was
      // compatible and a newer runtime ran here since). Only a runtime that understands these tables can finish it:
      // nothing is written, and the System journal keeps the entry (with the undo bookmark) and retries with its
      // backoff until one does.
      throw new EmberError(
        this.readOnlyStop.code,
        this.readOnlyStop.code !== "RuntimeSchemaTooNew"
          ? `restore_still_ahead: ${shard} restarted and still refuses to run (${this.readOnlyStop.code}) after the restore of ${info.bookmark}. Nothing was ` +
            `written; restore it to an earlier bookmark${info.undo ? ` (undo bookmark ${info.undo}: the state before this restore)` : ""}.`
          : `restore_still_ahead: ${shard} restarted on runtime tables newer than this runtime understands (the restore of ${info.bookmark} ` +
          `applied a bookmark taken under a newer runtime, or a newer runtime ran on the shard since). Nothing was written; the restore stays ` +
          `pending in the System journal and completes when the newer runtime is deployed again` +
          `${info.undo ? ` (undo bookmark ${info.undo}: the state before this restore)` : ""}.`,
        (this.refused as { data?: unknown } | null)?.data,
      );
    }
    const state = () => ({ version: this.version, epoch: this.epoch, schemaVersion: this.getMeta("schema_version") });
    // The restored database brings its own `_ember_sub_ident` rows: probed again.
    this.subIdent = undefined;
    // A restore prepared on the refused shard whose scheduling failed: nothing applied (this shard is compatible again
    // for another reason, e.g. a later restore). Any other key-value marker here is spent: the shard is no longer ahead,
    // which only a restore can do, so the restore applied (whether or not the platform rolled the marker back with it).
    const outcome = this.restoreOutcome(info.nonce);
    // A restore already recorded as done stays done, whatever marker is around.
    if (outcome?.stage === "done" || outcome?.stage === "failed" || (kv?.nonce === info.nonce && kv.stage === "failed")) this.restoreOver(info.nonce);
    if (outcome?.stage === "done") return state();
    if (kv?.nonce === info.nonce && kv.stage === "failed") throw notScheduled();
    if (kv) await this.ctx.storage.delete(AHEAD_MARKER_KEY);
    if (outcome?.stage === "failed") throw notScheduled();
    if (!outcome) {
      if (this.getMeta("restore_pending") === info.nonce) {
        if (info.instance === this.instance) throw new Error("restore_not_applied: the shard has not restarted since the restore was scheduled");
        this.driver.transaction(() => {
          this.deleteMeta("restore_pending");
          this.setRestoreOutcome(info.nonce, { stage: "failed", at: Date.now() });
        });
        this.restoreOver(info.nonce);
        throw notScheduled();
      }
      const at = Date.now();
      const epoch = crypto.randomUUID();
      this.driver.transaction(() => {
        // A marker of another restore can come back with the data (restoring an undo bookmark): it is stale, unless
        // this instance scheduled it.
        const pending = this.getMeta("restore_pending");
        if (pending !== null && pending !== this.restoring) this.deleteMeta("restore_pending");
        // What it brings back of its failed pulls is over, and the object that tells of them may be there (#812).
        if (this.pullGroup) this.setMeta(PULL_FAIL_META, PULL_FAIL_AFTER_RESTORE);
        this.pullFailures?.reread();
        for (const r of info.rows) {
          // The restored database has the rows up to its bookmark, and the boot after the restore may have recorded
          // one of its own (`deploy:<v>`) under the id a later row had. A row is already there only when its bookmark
          // and reason are; one whose id went to another row is kept under a new id, not dropped.
          if (this.driver.exec("SELECT 1 AS x FROM _ember_bookmarks WHERE bookmark = ? AND reason = ? LIMIT 1", r.bookmark, r.reason).rows.length) continue;
          if (this.driver.exec("SELECT 1 AS x FROM _ember_bookmarks WHERE id = ?", r.id).rows.length) {
            this.driver.exec("INSERT INTO _ember_bookmarks(at, bookmark, reason) VALUES (?, ?, ?)", r.at, r.bookmark, r.reason);
            // Its id no longer follows its time: the maintenance expires bookmarks by time for a while.
            this.setMeta("bookmarks_unordered", "1");
          } else this.driver.exec("INSERT INTO _ember_bookmarks(id, at, bookmark, reason) VALUES (?, ?, ?, ?)", r.id, r.at, r.bookmark, r.reason);
        }
        if (info.undo) this.driver.exec("INSERT INTO _ember_bookmarks(at, bookmark, reason) VALUES (?, ?, ?)", at, info.undo, `undo:${info.label}`);
        // #235: the restored timeline keeps the commands it had at the bookmark, with their ids (§5.5): probed again.
        this.cmdTables = undefined;
        this.nextCmdAt = undefined;
        // #217 c5c (B2): the auth inbox's marks of the bookmarks the restore carried, and the undo bookmark's: those of
        // this restore's `pre-restore` row, taken before it in the same timeline.
        this.inboxTables = undefined;
        if (this.cfg.auth?.appSync) {
          for (const q of INBOX_DDL) this.driver.exec(q);
          // A bookmark taken before #396's columns restores an inbox without them.
          inboxUpgrade(this.driver);
          // #396 re-check: a mark restored without an epoch is of a lineage no longer known here (`UNKNOWN_LINEAGE`).
          inboxRestored(this.driver);
          this.inboxTables = true;
        }
        this.sessionTables = undefined;
        if (this.cfg.auth?.sessionEvents) {
          for (const q of SESSION_INBOX_DDL) this.driver.exec(q);
          this.sessionTables = true;
        }
        if (this.hasInbox() || this.hasSessions()) {
          for (const r of info.rows) if (r.inbox) inboxNoteBookmark(this.driver, r.bookmark, r.at, r.inbox);
          const pre = info.rows.filter((r) => r.reason === `pre-restore:${info.label}` && r.inbox).at(-1);
          if (info.undo && pre) inboxNoteBookmark(this.driver, info.undo, at, pre.inbox!);
        }
        this.setMeta("epoch", epoch);
        this.gidx.restored(epoch);
        this.proj.restored(epoch);
        forgetProjectionTargets(this.driver);
        this.setRestoreOutcome(info.nonce, { stage: "applied", at, bookmark: info.bookmark, undo: info.undo, label: info.label });
        // Rule 2a (catalog §7.1, FF2): every restored shard in the `buckets` layout fences its reports again.
        if (this.reportsLive()) this.reports.owe(info.nonce);
        // #217 c5c (§10.1, D-90): the profile rows acknowledged after the bookmark are gone here, and their homes deleted
        // them: every Auth shard is asked for them, from the marks recorded with the bookmark (owed in this transaction).
        // Session events' audit is their own, from their own marks (#235): neither answers for the other.
        this.oweInboxAudit(info);
        // The copies of other sources' rows (`auth:*`) are the bookmark's too, and their sources believe that this shard has all
        // they sent: each is asked for its rows again. Until they come a copy reads as `pending`, no longer as `ready`.
        if (this.sourcesFor(shard).length) {
          forgetReplicas(this.driver, REPLICATED_SOURCE);
          this.readyReplicas.clear();
          this.setMeta(COPIES_OWED, info.nonce);
        }
      });
      this.epoch = epoch;
      this.kickDirReports();
    }
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.sid) this.dropSocket(att.sid);
      this.closeNow(ws, 1012, "ember restore");
    }
    this.replicatedAfterRestore();
    if (this.getMeta(COPIES_OWED) !== null) this.ctx.waitUntil(this.askForCopies(shard));
    this.lastArmed = undefined;
    this.due.resetStore();
    this.resetAlarmCache();
    this.armAlarm();
    this.kickOutbox();
    let bookmark: string | null = null;
    const inbox = this.inboxMarksNow();
    try {
      bookmark = await this.ctx.storage.getCurrentBookmark();
    } catch {
      // Bookmarks are best effort (as in recordBookmark).
    }
    this.driver.transaction(() => {
      // A concurrent finish of the same nonce (Worker and System alarm) may have completed during the await.
      const cur = this.restoreOutcome(info.nonce);
      if (!cur || cur.stage !== "applied") return;
      if (bookmark) {
        const now = Date.now();
        this.driver.exec("INSERT INTO _ember_bookmarks(at, bookmark, reason) VALUES (?, ?, ?)", now, bookmark, `restore:${info.label}`);
        if (inbox) inboxNoteBookmark(this.driver, bookmark, now, inbox);
      }
      this.setRestoreOutcome(info.nonce, { ...cur, stage: "done" });
    });
    // Only once the emptied tables are durable: were that commit refused, the next start has to empty them again.
    void this.ctx.storage.sync().then(() => this.restoreOver(info.nonce), () => undefined);
    // From here on no lookup that these buckets call complete misses a row the restore changed (docs/design/routing.md §3.6).
    // A restore to before this shard was registered has to register first.
    const until = Date.now() + RESTORE_OPENINGS_MS;
    await this.openIndexes(RESTORE_OPENINGS_MS);
    await this.gidx.opened(Math.max(0, until - Date.now()));
    return state();
  }

  /**
   * After `restoreFinish`, for whoever asked for the restore: whether the copies of other sources' rows (`auth:*`) came again.
   * Waits up to `RESTORE_COPIES_MS`, and not at all for a source that could not be asked. Null: this shard has no such copy.
   */
  async restoreCopies(shard: string): Promise<RestoreCopies | null> {
    this.setShardName(shard);
    const sources = this.readOnlyStop ? [] : this.sourcesFor(shard);
    if (!sources.length) return null;
    const until = Date.now() + RESTORE_COPIES_MS;
    for (;;) {
      const owed = this.getMeta(COPIES_OWED) !== null;
      if (!owed && sources.every((s) => this.replicaReady(s))) return "fresh";
      if (Date.now() >= until || (owed && !this.askingCopies)) return "waiting";
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // ------------------------------------------------------------------ import (admin: `ember import`, contracts "Importing from Convex")

  /**
   * Runs an import step; a failure comes back as `{ ok: false }` (`ImportConflict`, `ValidationError`, ...). `arm`: whether
   * what it wrote needs the alarm, set in the same transaction.
   */
  private importOp<T>(shard: string, write: boolean, fn: () => T, arm?: () => boolean): FileResult<T> {
    this.setShardName(shard);
    if (this.refused) return { ok: false, code: this.refused.code, message: this.refused.message };
    try {
      if (!write) return { ok: true, value: fn() };
      // The rows and the epoch together: a client must never resume from a version that no longer describes the data.
      const epoch = crypto.randomUUID();
      this.noImport = false;
      if (arm) this.beforeArmInside();
      const value = this.driver.transaction(() => {
        const out = fn();
        this.replaced(epoch);
        if (arm?.()) this.armInside();
        return out;
      });
      this.insideEnded(true);
      this.resetSubscribers(epoch, "ember import");
      return { ok: true, value };
    } catch (e) {
      this.noImport = false;
      this.insideEnded(false);
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    }
  }

  /** In the transaction that writes documents outside of the commit pipeline: versions from before say nothing of what is there now. `resetSubscribers` follows. */
  private replaced(epoch: string): void {
    this.setMeta("epoch", epoch);
    this.gidx.carry(this.epoch, epoch);
    this.proj.carry(this.epoch, epoch);
    carryProjectionTargets(this.driver, this.epoch, epoch);
  }

  /**
   * Rows that an import or a storage upgrade wrote bypass the commit pipeline (no change log, no patches): every subscriber starts over. The new
   * epoch that `replaced` committed with them (no client resumes from a version taken before), every socket closed with 1012 (clients reconnect and
   * receive snapshots, as after a restore), and nested results dropped.
   */
  private resetSubscribers(epoch: string, why: string): void {
    this.subIdent = undefined;
    this.parsedChanges.clear();
    this.parsedSize = 0;
    this.epoch = epoch;
    this.memoGen++;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.sid) this.dropSocket(att.sid);
      this.closeNow(ws, 1012, why);
    }
  }

  /**
   * The catalog barrier for an import's writes (#207, CodeRabbit): they bypass the mutation queue, so a new `.e2ee()`
   * shard registers first, as before its first mutation (else the deploy guard's catalog could miss a shard holding
   * encrypted rows). A registration that fails refuses the call (`Unavailable`, nothing imported): retry.
   */
  private async importGate(shard: string): Promise<FileResult<never> | null> {
    this.setShardName(shard);
    if (this.refused || (await this.catalogReadyForJobs())) return null;
    return { ok: false, code: "Unavailable", message: `ember: ${this.shardName} is not in ${REPLICATED_SOURCE}'s shard catalog yet (its registration failed); nothing was imported, retry` };
  }

  /**
   * A caller that does not say `blobs` knows nothing of `v.blob()` bodies (a CLI from before them): what it exported would look whole
   * without them, and what it imported would name bodies that are not there.
   */
  private blobsUnknown(o: { blobs?: boolean } | undefined): void {
    if (o?.blobs !== true && this.engine.importer.hasBlobs()) throw new EmberError("BlobsNotUnderstood", `${this.shardName} has v.blob() fields, whose bodies this version of the ember CLI would leave out: update the CLI (@freecorps/ember-cli) and repeat`);
  }

  async importBegin(shard: string, o: { foreignIds?: ForeignIds; tables: string[]; blobs?: boolean }): Promise<FileResult<{ converted: string[] }>> {
    const gated = await this.importGate(shard);
    if (gated) return gated;
    const r = this.importOp(shard, true, () => {
      this.blobsUnknown(o);
      const { converted, staged } = this.engine.importer.begin(o);
      this.upgradeLeft();
      if (staged) this.setMeta("backfill", "1");
      return { converted };
    }, () => this.getMeta(UPGRADE) !== null || this.getMeta("backfill") !== null);
    if (r.ok) {
      this.holdForImport();
      if (!this.refused) this.cold.holdForImport();
    }
    if (r.ok && !this.refused) this.gidx.rewritten();
    // The tables are stored in another way from here on.
    this.due.resetStore();
    if (this.due.needsArm) this.armAlarm();
    return r;
  }

  /**
   * An import's call (due-indexes.md §6.4): the due bindings wait for its end, or 15 minutes after its last call. Their
   * handlers read tables a later batch may bring: a missing reference must not look like a deleted one. The projections
   * wait too (`ProjectionSender.holdForImport`). So do old rows, for longer, and only once a call has written something: in its transaction
   * (`ColdMover.holdForImport`).
   */
  private holdForImport(): void {
    if (this.refused) return;
    this.due.holdForImport(Date.now());
    this.proj.holdForImport();
  }

  async importBatch(shard: string, o: { table: string; docs?: unknown[]; deletes?: string[]; strict?: boolean }): Promise<FileResult<ImportBatchResult & { deleted: number }>> {
    const gated = await this.importGate(shard);
    if (gated) return gated;
    // (Not for a table that is refused below: nothing is imported, and the due indexes would wait 15 minutes for its end.)
    if (!this.engine.importer.copyHere(o.table)) this.holdForImport();
    const step: ImportStep = { logged: false, touched: false, projected: false, settled: this.engine.importer.settles };
    const onChanges = this.importChanges(o.table, step);
    const out = this.importOp(shard, true, () => {
      const r = o.docs?.length ? this.engine.importer.documents(o.table, o.docs, { ...(o.strict ? { strict: true } : {}), ...(onChanges ? { onChanges } : {}) }) : { written: 0, invalid: [] };
      const d = o.deletes?.length ? this.engine.importer.delete(o.table, o.deletes, onChanges ? { onChanges } : {}) : { deleted: 0 };
      if (step.touched) this.setMeta("version", String(this.version + 1));
      this.due.dropCaches(o.table);
      if (r.written || d.deleted) this.cold.holdForImport();
      return { ...r, deleted: d.deleted };
    }, () => this.importArms(step));
    if (out.ok && step.touched) this.version++;
    if (!out.ok) {
      // The hold was renewed all the same.
      this.due.dropCaches(o.table);
      if (this.due.needsArm) this.armAlarm();
    }
    return out;
  }

  /** Who hears of what an import's call changes in `table`, as of a commit; undefined: nobody. */
  private importChanges(table: string, step: ImportStep): ((changes: RowChange[]) => void) | undefined {
    // `global:main`'s `.replicated()` tables (#371): a call logs its changes as a commit does (both layouts deliver them
    // from the log), inside its transaction, so the migration's pause and the pull layout's cap refuse it whole.
    const log = this.replicated.has(table) && this.isReplicatedSource;
    // A due binding with entries or a marker applies its write rules (due-indexes.md §5.4); its minimum is read again.
    const dueRules = !this.refused && this.due.importNeedsChanges(table);
    // A global index's pairs and a projection's mark, as a commit writes them. A step that has some takes a version, which its changes have no
    // record of: the boot reads it from the meta row.
    const indexed = this.gidx.covers(table);
    const projected = this.proj.covers(table);
    step.projected ||= projected;
    if (!(log || dueRules || indexed || projected)) return undefined;
    return (changes) => {
      if (log) step.logged = this.logReplicatedWrite(changes, Date.now(), false) || step.logged;
      if (dueRules) this.due.onChanges(changes);
      if (indexed) step.touched = this.gidx.onChanges(changes, this.version + 1, Date.now()) || step.touched;
      if (projected && changes.length) {
        this.proj.onChanges(changes, Date.now());
        step.touched = true;
      }
    };
  }

  /** The push drain or the publisher's turn, as after a commit that logged; or what waits for the import's end. */
  private importArms(step: ImportStep): boolean {
    return step.logged || this.importOpens(step.settled) || this.due.needsArm || (step.projected && this.proj.nextAt(Date.now()) !== null);
  }

  /**
   * A request of an import's plan (docs/design/import-at-scale.md §3): what `importBegin` and `importBatch` do for several tables, in one
   * transaction, once. One that comes again or late writes nothing, so it resets no subscriber either.
   */
  async importLoad(shard: string, o: ImportLoad & { blobs?: boolean }): Promise<FileResult<ImportLoadAnswer>> {
    const gated = await this.importGate(shard);
    if (gated) return gated;
    const { importer } = this.engine;
    const had = this.importOp(shard, false, () => (this.blobsUnknown(o), importer.answered(o)));
    if (!had.ok || had.value) return had as FileResult<ImportLoadAnswer>;
    const step: ImportStep = { logged: false, touched: false, projected: false, settled: this.engine.importer.settles };
    const out = this.importOp(shard, true, () => {
      const answer = importer.load(o, {
        begins: () => (this.holdForImport(), this.cold.holdForImport()),
        prepared: ({ converted, staged }) => {
          this.upgradeLeft();
          if (staged) this.setMeta("backfill", "1");
          if (converted.length) this.gidx.rewritten();
          // The tables are stored in another way from here on.
          this.due.resetStore();
        },
        changes: (table) => this.importChanges(table, step),
        wrote: (table) => this.due.dropCaches(table),
      });
      if (step.touched) this.setMeta("version", String(this.version + 1));
      return answer;
    }, () => this.importArms(step) || this.getMeta(UPGRADE) !== null || this.getMeta("backfill") !== null);
    if (out.ok && step.touched) this.version++;
    return out;
  }

  /** What became of a request without an answer. If the shard does not have it, it takes it no more. */
  async importClose(shard: string, o: LoadClose): Promise<FileResult<ImportLoadAnswer>> {
    return this.importOp(shard, false, () => this.engine.importer.close(o));
  }

  /** Whether the call that runs opened the import, which settled at `was` before it: the alarm has to know when it does now. */
  private importOpens(was: number | null): boolean {
    if (was !== null || this.engine.importer.settles === null) return false;
    this.nextFilesAt = undefined;
    this.blobs.changed();
    return true;
  }

  async importFiles(shard: string, rows: ImportFileRow[], deleted?: string[]): Promise<FileResult<ImportFilesResult>> {
    const gated = await this.importGate(shard);
    if (gated) return gated;
    this.holdForImport();
    const was = this.engine.importer.settles;
    const r = this.importOp(shard, true, () => {
      const out = this.engine.importer.files(rows, deleted);
      this.cold.holdForImport();
      return out;
    }, () => this.importOpens(was));
    if (this.due.needsArm) this.armAlarm();
    return r;
  }

  /** The bodies of `v.blob()` fields. `objects`: what the bucket has under their keys; `lost`: keys of bodies that are here, which it does not have. */
  async importBodies(shard: string, rows: ImportBody[], objects: ReadonlyMap<string, { size: number; uploaded: number }>, lost?: ReadonlySet<string>): Promise<FileResult<ImportBodiesTurn>> {
    const gated = await this.importGate(shard);
    if (gated) return gated;
    this.holdForImport();
    const was = this.engine.importer.settles;
    const r = this.importOp(shard, true, () => {
      const out = this.engine.importer.bodies(rows, { objects, maxAgeMs: IMPORT_OBJECT_MS, ...(lost ? { lost } : {}) });
      this.blobs.imported();
      this.cold.holdForImport();
      return out;
    }, () => (this.importOpens(was), true));
    if (!r.ok) {
      this.blobs.imported();
      if (this.due.needsArm) this.armAlarm();
    }
    return r;
  }

  /** Derived state after the batches; staged indexes are filled by the alarm's backfill. */
  async importFinish(shard: string): Promise<FileResult<ImportFinishResult>> {
    const r = this.importOp(shard, true, () => {
      const written = this.engine.importer.touched();
      const out = this.engine.importer.finish();
      this.blobs.changed();
      // With the staged indexes: nothing else would fill them.
      if (out.staged.length) this.setMeta("backfill", "1");
      // The aggregates are other ones now, also where a row was sent since the last batch: after a pause longer than the hold.
      this.proj.rewritten(written);
      this.proj.releaseImport();
      this.cold.releaseImport();
      // Failed, it is called again: the rows still wait for it.
      this.due.resetStore();
      this.due.releaseImport();
      this.lastArmed = undefined;
      this.resetAlarmCache();
      return out;
    }, () => true);
    if (!r.ok) {
      this.blobs.changed();
      this.due.resetStore();
      this.lastArmed = undefined;
      this.resetAlarmCache();
      this.armAlarm();
    }
    this.kickOutbox();
    return r;
  }

  /**
   * `pull` (an older runtime ignores it): a target of the pull layout checks its source first, since
   * no admin call is a request that would (§6.1), and an idle shard keeps rows that the source has deleted. `checked` false: it could not.
   */
  async importHash(shard: string, table: string, after: number, limit: number, o?: { pull?: boolean }): Promise<FileResult<ImportHashPage & { checked?: boolean }>> {
    this.setShardName(shard);
    const checked = o?.pull && !this.refused ? await this.puller?.checkNow() : undefined;
    return this.importOp(shard, false, () => ({ ...this.engine.importer.hash(table, after, limit), ...(checked === undefined ? {} : { checked }) }));
  }

  /** `importHash` of several tables, for `limit` documents in all. */
  async importHashes(shard: string, tables: string[], after: string | null, limit: number, o?: { pull?: boolean; cold?: string }): Promise<FileResult<ImportHashesPage & { checked?: boolean; cold?: ColdMark }>> {
    this.setShardName(shard);
    const checked = o?.pull && !this.refused ? await this.puller?.checkNow() : undefined;
    return this.importOp(shard, false, () => ({ ...this.engine.importer.hashes(tables, after, limit), ...this.readsArchive(o?.cold), ...(checked === undefined ? {} : { checked }) }));
  }

  /** `cold`: the caller reads the archive too (`ColdMover.reading`); null: it does not say so, and is refused where it would leave rows out. */
  private readsArchive(cold: string | null | undefined, left?: () => boolean): { cold?: ColdMark } {
    if (cold === null && left?.()) throw new EmberError("ArchiveNotUnderstood", `${this.shardName} has old rows in R2 (.retain()), which this version of the ember CLI would leave out: update the CLI (@freecorps/ember-cli) and repeat`);
    const mark = cold ? this.cold.reading(cold) : null;
    return mark ? { cold: mark } : {};
  }

  async importMeta(shard: string, o?: { blobs?: boolean; cold?: string | null }): Promise<FileResult<ImportMeta>> {
    return this.importOp(shard, false, () => {
      this.blobsUnknown(o);
      const cold = this.readsArchive(o?.cold, () => this.engine.cold.readable().length > 0);
      return { ...this.engine.importer.describe(), ...cold };
    });
  }

  async importExport(shard: string, table: string, after: number, limit: number, o?: { blobs?: boolean; ids?: string[]; cold?: string | null }): Promise<FileResult<ImportExportPage>> {
    return this.importOp(shard, false, () => {
      this.blobsUnknown(o);
      this.readsArchive(o?.cold, () => this.engine.cold.holds(table));
      return this.engine.importer.page(table, after, limit, o?.ids);
    });
  }

  /** Old rows from R2, for who reads the whole shard. `hash`: only their `DocSetHash`, by table. */
  async importCold(shard: string, o: { cold: string; after: number; hash: boolean }): Promise<FileResult<ImportColdAnswer>> {
    return this.coldOp(shard, async () => {
      const now = this.cold.reading(o.cold);
      const { rows, lost, next } = now ? await this.cold.page(now.mark, o.after) : { rows: [], lost: [], next: null };
      if (!o.hash) return { ...this.engine.importer.archivePage(rows), lost, next };
      return { tables: await hashOfLines(this.engine.importer.asTheyCame(rows)), lost, next };
    });
  }

  /**
   * `POST /api/_ember/preflight` (`ember deploy --preflight`): what `migrate()` would do with `schema` here, with this
   * runtime's planner and index kinds, in a transaction that is always rolled back. Not `setShardName`: nothing is
   * written (the name only decides how `.replicated()` tables plan), except, with `arm` (`ember deploy
   * --allow-e2ee-*`, #203), the deploy's token in one meta row when the plan is `ok`.
   */
  async preflight(shard: string, schema: unknown, e2eeAllow?: E2eeAllow, arm?: string): Promise<ShardPreflight> {
    const a = this.readOnlyStop;
    // A shard that only reads (`readOnlyStop`): no plan is made (the planner reads the engine's tables in a format nobody checked).
    if (a) return { shard, schemaVersion: a.fromVersion, refused: this.refused, result: { status: "unchecked", code: a.code as "RuntimeSchemaTooNew" | "PartialWrite" | "TransactionGuardOff", message: a.message } };
    // The same format choice as the engine's `migrate()`, so the plan shows the tables it would create.
    const result = preflightMigration(this.driver, schema, this.cfg.schema.indexKinds, { compact: true, shard: this.shardName ?? shard, ...this.compactFormatOpt(), ...(e2eeAllow ? { e2eeAllow } : {}) });
    // #203: the deploy's arm token, recorded only by a shard whose plan with the flags is `ok` (the deploy stops on any
    // other answer). The next Worker applies `EMBER_E2EE_ALLOW` here only with this token: a shard never checked
    // (missing from the catalog, created since) keeps its refusal.
    let armed = false;
    if (arm !== undefined && isE2eeArmToken(arm) && e2eeAllow && result.status === "ok") {
      this.setMeta(E2EE_ALLOW_ARM_META, arm);
      armed = true;
    }
    return { shard, schemaVersion: this.getMeta("schema_version"), refused: this.refused, result, ...(arm !== undefined ? { armed } : {}) };
  }

  /**
   * `POST /api/_ember/sql` (the dashboard's SQL Explorer, admin-sql.ts): one read-only query on this shard's SQLite, in
   * a transaction that is always aborted. Also on a refused shard (it reads the tables as they are, nothing decodes
   * them). Its rows read count in the shard's metrics like any other statement's.
   */
  async sqlQuery(_shard: string, input: SqlQueryInput): Promise<SqlQueryOutcome> {
    // Nothing is persisted for it (not even the shard's name, as `preflight`): the caller picked the shard, and the
    // runner does not use the name.
    const r = runReadOnlySql(this.ctx.storage, input);
    // A statement that ran counts, failed or not (its reads are billed); a refused text never ran.
    if (r.ok || r.code !== "SqlRefused") {
      const read = r.ok ? r.value.rowsRead : (r.rowsRead ?? 0);
      this.driver.rowsRead += read;
      this.driver.counters.select[0]++;
      this.driver.counters.select[1] += read;
    }
    return r;
  }

  // ------------------------------------------------------------------ files (RPC from the Worker / actions)

  /**
   * `orphans`: the orphan sweep's bookkeeping (`_files` only, no app function), which also runs on a shard whose
   * migration was refused (`_files` is a runtime table, valid there), so the object of a store it refused can go.
   * Never with RuntimeSchemaTooNew (`_files` is the newer runtime's). `arm`: whether what it wrote needs the alarm (its GC),
   * set in the same transaction.
   */
  private fileOp<T>(shard: string, fn: () => T, orphans = false, readOnly = false, arm?: (out: T) => boolean): FileResult<T> {
    this.setShardName(shard);
    const refused = orphans ? this.readOnlyStop : this.refused;
    if (refused) return { ok: false, code: refused.code, message: refused.message };
    try {
      // A single read needs no transaction.
      if (readOnly) return { ok: true, value: fn() };
      // A delete goes by the counts.
      this.importNow();
      if (arm) this.beforeArmInside();
      const value = this.driver.transaction(() => {
        const out = fn();
        if (arm?.(out)) this.armInside();
        return out;
      });
      this.insideEnded(true);
      return { ok: true, value };
    } catch (e) {
      this.insideEnded(false);
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    }
  }

  async fileUploadTarget(shard: string, id: string, token: string | null): Promise<FileResult<FileRow>> {
    return this.fileOp(shard, () => this.files.uploadTarget(id, token), false, true);
  }

  async fileReady(shard: string, id: string, info: { size: number; etag: string | null; sha256?: string; key?: string; contentType?: string }): Promise<FileResult<FileRow>> {
    this.warmForUpload(shard, id);
    return this.fileOp(shard, () => this.files.markReady(id, info, Date.now()), false, false, () => true);
  }

  async fileFail(shard: string, id: string): Promise<void> {
    this.warmForUpload(shard, id);
    this.fileOp(shard, () => this.files.markFailed(id, Date.now()), false, false, () => true);
  }

  /** Before the end of an upload, which no commit says: those that wait since a hibernation have to hold the answer from before (`warmAll`). */
  private warmForUpload(shard: string, id: string): void {
    this.setShardName(shard);
    if (this.dormant.size && !this.refused && this.files.get(id)?.state === "pending") this.warmAll();
  }

  /** The uploads that wait for the object at `key`. */
  async filesByKey(shard: string, key: string): Promise<FileRow[]> {
    const r = this.fileOp(shard, () => this.files.pendingAt(key), false, true);
    // Not "none waits": the queue would take the event for done, and nothing confirms an upload whose client is gone.
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r.value;
  }

  async fileMeta(shard: string, id: string): Promise<FileRow | null> {
    const r = this.fileOp(shard, () => this.files.live(id), false, true);
    // A refused shard (or a failing read) is not "no such file": the caller gets the error, as from `fileUrl`.
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r.value;
  }

  async fileUrl(shard: string, id: string, opts: GetUrlOptions): Promise<string | null> {
    const r = this.fileOp(shard, () => this.files.getUrl(id, opts, Date.now()), false, true);
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r.value;
  }

  /** Also in a shard whose migration was refused: `_files` and the bodies are the runtime's own. */
  async blobRead(shard: string, id: string): Promise<StoredBody | null> {
    const r = this.fileOp(shard, () => this.bodies.read(id), true, true);
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r.value;
  }

  /** How many bodies each table has, and how large they are. It reads up to `BLOB_USAGE_ROWS` rows: for whoever asks, not for each look at the shard. */
  async blobUsage(shard: string): Promise<FileResult<BlobUsageDates>> {
    return this.fileOp(shard, () => ({ ...this.bodies.usage(), graceMs: this.bodies.graceMs, restoredAt: this.blobRestores.lastAt() }), true, true);
  }

  async blobUrl(shard: string, ref: { id: string }, opts: GetUrlOptions): Promise<string | null> {
    const r = this.fileOp(shard, () => this.bodies.url(ref, opts, Date.now()), true, true);
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r.value;
  }

  async fileRegister(shard: string, info: Parameters<FileStore["register"]>[0]): Promise<FileResult<string>> {
    return this.fileOp(shard, () => this.files.register(info, Date.now()).id, false, false, () => true);
  }

  async fileUnregister(shard: string, id: string): Promise<FileResult<null>> {
    return this.fileOp(shard, () => (this.files.unregister(id, Date.now()), null), false, false, () => true);
  }

  async fileGenerateUpload(shard: string, opts: UploadOptions): Promise<FileResult<UploadTicket>> {
    return this.fileOp(shard, () => this.files.generateUploadUrl(opts, Date.now()), false, false, () => true);
  }

  /**
   * The orphan sweep (`POST /api/_ember/files/orphans`, `ember files orphans`) and the cleanup of a failed
   * `ctx.storage.store`: which of `keys` (this shard's object keys) no `_files` row references. `claim`: a tombstone
   * per orphan, in the same transaction (`FileStore.orphans`); the caller deletes the objects and calls
   * `fileOrphansDone`. At most 1000 keys.
   */
  async fileOrphans(shard: string, keys: string[], claim: boolean): Promise<FileResult<Array<{ key: string; id: string | null }>>> {
    if (!Array.isArray(keys) || keys.length > 1000) return { ok: false, code: "ValidationError", message: "fileOrphans: keys must be an array of at most 1000 keys" };
    // A tombstone the caller never drops is collected by the GC turn (a stale `deleting` row): keep the alarm for it.
    return this.fileOp(shard, () => this.files.orphans(keys, claim, Date.now()), true, false, (out) => out.some((o) => o.id !== null));
  }

  /**
   * The same for the objects of bodies (`b/` keys): which no row names. Without a claim, since no row gets one of these keys later. Refused
   * with `restored` until the shard has gone the whole grace without a restore: undoing one may bring such a row back.
   */
  async blobOrphans(shard: string, keys: string[]): Promise<FileResult<string[]>> {
    if (!Array.isArray(keys) || keys.length > 1000) return { ok: false, code: "ValidationError", message: "blobOrphans: keys must be an array of at most 1000 keys" };
    this.setShardName(shard);
    const bucket = r2BucketOf(this.env) as BlobBucket | undefined;
    const stop = () => (this.readOnlyStop ? { ok: false as const, code: this.readOnlyStop.code, message: this.readOnlyStop.message } : null);
    const refused = stop();
    if (refused) return refused;
    if (!bucket) return { ok: false, code: "StorageError", message: "storage is not configured (no EMBER_FILES bucket binding)" };
    let until: number;
    try {
      until = await this.blobs.restoreHold(bucket);
    } catch (e) {
      const { code, message } = errorInfo(e);
      return { ok: false, code, message };
    }
    if (until > 0) {
      const when = until === Number.POSITIVE_INFINITY ? "a restore of it is pending" : `it was restored, and that may be undone: asked again from ${new Date(until).toISOString()}, it answers`;
      return { ok: false, code: "restored", message: `the objects of v.blob() bodies of ${shard} stay for now: ${when}` };
    }
    return stop() ?? this.fileOp(shard, () => this.bodies.withoutRow(keys.filter((k) => parseBlobKey(k)?.shard === shard)), true, true);
  }

  /** Rows stuck short of `ready` (admin `files/stuck`): `_files` bookkeeping only, like the orphan sweep. */
  async fileStuck(shard: string, o: { graceMs: number; cursor?: string | null; limit?: number }): Promise<FileResult<StuckPage>> {
    const now = Date.now();
    const graceMs = Number.isSafeInteger(o?.graceMs) && o.graceMs >= 0 ? o.graceMs : ORPHAN_GRACE_MS;
    return this.fileOp(shard, () => this.files.stuck({ olderThan: now - graceMs, now, ...(typeof o?.cursor === "string" ? { cursor: o.cursor } : {}), ...(o?.limit !== undefined ? { limit: o.limit } : {}) }), true, true);
  }

  /** Queues unreferenced stuck rows for the next GC turn (admin `files/stuck/delete`), re-checked here. */
  async fileStuckCollect(shard: string, ids: string[], o: { graceMs: number }): Promise<FileResult<StuckCollectResult>> {
    if (!Array.isArray(ids) || ids.length > 1000) return { ok: false, code: "ValidationError", message: "fileStuckCollect: ids must be an array of at most 1000 ids" };
    const now = Date.now();
    const graceMs = Number.isSafeInteger(o?.graceMs) && o.graceMs >= 0 ? o.graceMs : ORPHAN_GRACE_MS;
    this.warmForDelete(shard);
    return this.fileOp(shard, () => this.files.collectStuck(ids.filter((id) => typeof id === "string"), { olderThan: now - graceMs, now }), true, false, (out) => out.queued.length > 0);
  }

  /** The objects of these tombstones (`fileOrphans` with `claim`) are deleted: the rows go. */
  async fileOrphansDone(shard: string, ids: string[]): Promise<FileResult<null>> {
    if (!Array.isArray(ids) || ids.length > 1000) return { ok: false, code: "ValidationError", message: "fileOrphansDone: ids must be an array of at most 1000 ids" };
    return this.fileOp(shard, () => {
      this.files.releaseOrphans(ids.filter((id) => typeof id === "string"), Date.now());
      return null;
    }, true);
  }

  async fileDelete(shard: string, id: string, opts?: DeleteFileOptions): Promise<FileResult<null>> {
    this.warmForDelete(shard);
    return this.fileOp(shard, () => {
      this.files.delete(id, Date.now(), opts);
      return null;
    }, false, false, () => true);
  }

  /** As `warmForUpload`. With "refuse" a deleted file is served until its GC turn, which warms them. */
  private warmForDelete(shard: string): void {
    this.setShardName(shard);
    if (this.storageOpts.deleteInUse === "allow" && !this.refused) this.warmAll();
  }
}

/**
 * Every method of `Shard` called from outside the object (RPC, WebSocket events, alarm, fetch): each call runs in a
 * singleton-counting scope (singletons.ts, PLAN D16). `scripts/check-singletons.ts` keeps the list equal to the
 * public methods above, read from the TypeScript AST (and refuses a public function-valued field, which this wrapping
 * cannot reach); `satisfies` keeps private ones out.
 */
export const SHARD_ENTRY_POINTS = [
  "dirRegister",
  "dirImport",
  "dirReport",
  "dirReportFence",
  "dirPage",
  "dirGet",
  "dirKinds",
  "dirBucketStatus",
  "dirOccupy",
  "dirOccupancy",
  "adopt",
  "dirOpen",
  "dirAbort",
  "dirSum",
  "dirWipe",
  "dirRootStatus",
  "dirStartCheck",
  "dirLosses",
  "restorePrepared",
  "dirCheckOccupancy",
  "gidxReceive",
  "gidxLookup",
  "gidxManage",
  "projReceive",
  "projRead",
  "projPull",
  "projNotice",
  "projErase",
  "dirRootEvidence",
  "registerShard",
  "dirStart",
  "dirCopy",
  "dirMigrateOpen",
  "dirMigrateAbort",
  "dirDropLegacy",
  "dirVerifyLegacy",
  "dirMigrationStatus",
  "shardDirectory",
  "legacyPage",
  "legacyHas",
  "replicaResync",
  "replicaStatus",
  "replicaMigration",
  "getScheduled",
  "listScheduled",
  "claimActionJob",
  "claimActionJobs",
  "beginActionJob",
  "settleActionJob",
  "settleActionJobs",
  "alarm",
  "extFetch",
  "extAck",
  "extLocalApply",
  "extLocalSearch",
  "fetch",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
  "warm",
  "query",
  "queryBatch",
  "mutation",
  "revokeSockets",
  "authInbox",
  "authInboxSkip",
  "authSessionEvents",
  "authSessionSkip",
  "checkIdentity",
  "holdsRows",
  "enqueueJob",
  "cancelJob",
  "dueArm",
  "gidxArm",
  "dueList",
  "dueParked",
  "dueRetry",
  "storageUpgrade",
  "coldStatus",
  "coldVerify",
  "coldRestore",
  "coldErase",
  "status",
  "browse",
  "inspect",
  "reactivity",
  "profileQuery",
  "bookmarks",
  "bookmarkNow",
  "restorePrepare",
  "restoreAbort",
  "restoreFinish",
  "restoreCopies",
  "acceptPartialWrite",
  "importBegin",
  "importBatch",
  "importLoad",
  "importClose",
  "importFiles",
  "importBodies",
  "importFinish",
  "importHash",
  "importHashes",
  "importMeta",
  "importExport",
  "importCold",
  "preflight",
  "sqlQuery",
  "fileUploadTarget",
  "fileReady",
  "fileFail",
  "filesByKey",
  "fileMeta",
  "fileUrl",
  "blobRead",
  "blobUsage",
  "blobUrl",
  "blobOrphans",
  "fileRegister",
  "fileGenerateUpload",
  "fileUnregister",
  "fileOrphans",
  "fileStuck",
  "fileStuckCollect",
  "fileOrphansDone",
  "fileDelete",
] as const satisfies readonly (keyof Shard)[];
/** Meta: the restore audit owed for profile sync's rows, and for session events (#235). */
const PROFILE_AUDIT = "auth_audit";
const SESSION_AUDIT = "session_audit";
type AuditKey = typeof PROFILE_AUDIT | typeof SESSION_AUDIT;
/** A delivery's lineage as an Auth object's RPC carries it (#396). */
const isLineage = (l: unknown): l is InboxLineage => {
  const x = l as Partial<InboxLineage> | null;
  return typeof x === "object" && x !== null && typeof x.epoch === "string" && LINEAGE_EPOCH.test(x.epoch) && typeof x.why === "string" && typeof x.fn === "string" && (x.tip === undefined || Number.isSafeInteger(x.tip));
};
/** Meta key of the replica target's owed announcement (`announcePending`): `"announce"` or `"resync"`. */
const BCAST_PENDING = "bcast_pending";
/** Meta: the replica sources (`cfg.replicas`: the Auth DO) have not been asked for a fresh copy yet. */
const COPIES_OWED = "replica_copies_owed";
/** `global:main`'s meta: the directory root identity its last root call answered (catalog §4.5 rule 3, m2). */
const ROOT_ID_META = "dir_root_do_id";

/**
 * A commit refused for its replicated rows alone: the pull layout's cap (replicated-publish.ts `CapCounter`) or
 * `ember replicas migrate`'s pause (`refuseIfPaused`). A batch then runs each item alone, so the others commit.
 */
const isCapError = (e: unknown): boolean => e instanceof EmberError && (e.code === "LimitExceeded" || isPauseError(e));
/** `ember replicas migrate`'s pause refused the commit (`refuseIfPaused`): nothing ran, a job waits uncharged (A-M1). */
const isPauseError = (e: unknown): e is EmberError => e instanceof EmberError && e.code === "Unavailable" && (e.data as UnavailableData | undefined)?.reason === "maintenance";
/** The shard catalog's directory RPCs (#218): served only by a bucket or the root, refused by an app shard. */
export const DIR_ENTRY_POINTS = ["dirRegister", "dirImport", "dirReport", "dirReportFence", "dirPage", "dirGet", "dirKinds", "dirBucketStatus", "dirSum", "dirWipe", "dirOccupy", "dirOccupancy", "adopt", "dirOpen", "dirAbort", "dirRootStatus", "dirStartCheck", "dirLosses", "restorePrepared", "dirCheckOccupancy", "gidxReceive", "gidxLookup", "gidxManage", "projReceive", "projRead", "projPull"] as const satisfies readonly (typeof SHARD_ENTRY_POINTS)[number][];
// Catalog §2.1: app entry points refuse on a directory object and run a deferred boot first (before the scopes wrap them).
Shard.guardAppEntryPoints(SHARD_ENTRY_POINTS.filter((n) => !(DIR_ENTRY_POINTS as readonly string[]).includes(n)));
Shard.recordDirectoryEntryPoints(DIR_ENTRY_POINTS);
// Metrics off: no scope (nothing would read its counts).
scopeEntryPoints(Shard.prototype, SHARD_ENTRY_POINTS, (s) => metricsEnabled((s as { env: EmberEnv }).env));
