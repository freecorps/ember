// The engine (contracts.md): one shard's database over a SqlDriver. Runs queries (recording read sets) and
// mutations (capturing row changes and scheduled jobs), group-commits batches, migrates the schema, and decides
// whether a commit's changes can affect a recorded read set.

import { decodeKey, encodeKey, ESCAPE, pointRange, rangeFor, stringifyValue, toJSONValue, toSqlValue, valueSize, validate, type JSONValue, type ObjectShape, type Shape, type ValidateOptions, withDefaults } from "@freecorps/ember-values";
import { AggregateMaintainer, aggregateDoc, aggregateReader, aggregatesOf, aggregateTable, type AggregateSpec } from "./aggregate.ts";
import { lit, q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { writeShapeOf } from "./variants.ts";
import { CLASSIC_STORAGE, dbIndexesOf, docKey, indexFields, keySpan, readSetFields, readSetSparse, selectById, spanMeets, storedKeyOf, storedKeys, type CompactFormat, type KeySpan, type StoredKey, type TableStorage } from "./ddl.ts";
import { failUpgrade, planUpgrade, queueUpgrade, upgradeStates, upgradeStep, type UpgradeEstimate, type UpgradeOptions, type UpgradeProgress, type UpgradeState } from "./upgrade.ts";
import { stopUpgrade, upgradeTables } from "./upgrade-state.ts";
import { rowidAt, rowidOf, rowidOfId, slotOf, storageWith, STORAGE_FORMAT_CONVERTED, storageConverted, storageAhead, storageTooNew, timeOf } from "./storage.ts";
import { AppError, EmberError, errorInfo, type UnavailableData, type WireError } from "./errors.ts";
import { BlobBodies, type BlobReader, type MutationBlobs } from "./blob-bodies.ts";
import { blobPlan, BLOBS_KEPT, BlobStore, newBlobTx, noteBodies, shapeHasRefs, type BlobBacklog, type BlobPlan, type BlobTx } from "./blobs.ts";
import { collectFiles, FILES_DDL, FILES_TABLE, FileStore, shapeHasFiles, type FileStoreOptions, type GetUrlOptions, type StorageReader, type StorageWriter } from "./files.ts";
import { passes } from "./filter.ts";
import { externalChanged, externalClearOnly, isExternalKind, OUTBOX_DDL, outboxEnqueue } from "./external.ts";
import {
  authApi,
  markTokenRead,
  TOKEN_FIELDS,
  type IdentityTrack,
  checkShard,
  type OperatorCheck,
  failApi,
  flattenFunctions,
  getFunctionName,
  type AnyFunctionReference,
  type AnyRegisteredFunction,
  type DatabaseReader,
  type FunctionType,
  type InsertOptions,
  type PrivateSqlCtx,
  type RegisteredHttpAction,
  type Visibility,
} from "./functions.ts";
import { anyForeign, convexTableNumber, FOREIGN_IDS_META, FOREIGN_NUMBERS, foreignTableOf, isForeignId, parseForeignIds, unionIdNote, type ForeignIds } from "./foreignIds.ts";
import { argsKey, notEncodable } from "./answer.ts";
import { answerOf, handOver } from "./hand-over.ts";
import { idOfTable, isTableFirst } from "./table-first.ts";
import { idPrefix, isMaxIdAge, makeId, makeIdMicros, MAX_ID_AGE_MS, MAX_ID_SKEW_MS, seededRandom, suppliedIdOutOfWindow } from "./ids.ts";
import { checkE2eeDoc, e2eeArgsPlan, e2eeArgsShape, E2EE_FIELD, e2eeFunctionProblem, e2eePlan, isE2eeSystemField, isEncryptedDoc, readsEncrypted, type E2eeArgsPlan, type E2eeWritePlan } from "./e2ee.ts";
import { bodyAt, checkBodies, keptBodies } from "./e2ee-bodies.ts";
import { Importer } from "./importer.ts";
import { importOfOlder, leftByOlder, openImport, openIn, WINDOW_METAS, type OpenImport } from "./import-window.ts";
import { countRefs } from "./rebuild.ts";
import type { IndexKind, MatchHelpers } from "./indexKinds.ts";
import { decodeRow, decodeValues, encodeFields, encodeJsonOnly, fieldOf, layoutOf, tableLayout, type Layout } from "./layout.ts";
import { sameKeyFields } from "./matchIndex.ts";
import {
  applyMigration,
  backfillStep,
  classicTables,
  compactTables,
  planMigration,
  stagedIndexes,
  storedVersion,
  type BackfillProgress,
  smallIndexes,
  type IndexBuild,
  type IndexBuildBudget,
  type MigrationPlan,
  type MigrationReport,
  type E2eeAllow,
  type PlanOptions,
} from "./migrate.ts";
import { gidxKeyOf } from "./gidx.ts";
import { PROJECTION_VALUE_BYTES, type ProjectionCtx, type ProjectionDefinition } from "./projection.ts";
import { QueryImpl, rowBytes, sqlPluginQuery, sqlScan, sqlValueBytes, type QueryEnv, type QueryProfile, type TableRuntime } from "./query.ts";
import type { AnyDataModel, PrivateSql, SchemaDefinition, SchemaManifest } from "./schema.ts";
import type { RootLayout } from "./range-storage.ts";
import { RANGE_ENGINE, RangeSql } from "./range-sql.ts";
import { makeSqlReader, SqlCache } from "./sqlQuery.ts";
import { pushFilter, type PushedFilter } from "./pushdown.ts";
import type { AuthCtx, Doc, FilterExpr, Identity, Job, ReadSet, ReadSetEntry, RowChange } from "./types.ts";
import { checkAccess, resolveReference, scopesOf, TABLE_SEP, type ComponentScopes, type Scope } from "./components.ts";
import { isRuntimeFunction, runtimeFunctionError } from "./runtime-names.ts";
import { deterministicSection } from "./env.ts";
import { keepScope, syncValue } from "./sync-value.ts";
import { resolveTriggers, skipsNested, type Change, type TriggersDefinition } from "./triggers.ts";
import { NO_TXN, TxnFrame, type TxnState, type TxnStateSlot } from "./txn.ts";
import {
  JOBS_TABLE,
  LIST_SCHEDULED_DEFAULT,
  LIST_SCHEDULED_MAX,
  SCHEDULED_STATE_KINDS,
  type ListScheduledOptions,
  type ScheduledFunction,
  type ScheduledReader,
  type SchedulerReader,
} from "./scheduled.ts";
import { isGroupApplier, isReplicaApplier, readReplicaStatus, receivesReplicated, REPLICA_FLUSH, REPLICA_FOREIGN, REPLICA_ID_INDEX, REPLICA_INSERT, REPLICA_PART, REPLICA_SQL, type ReplicaStatus, REPLICATED_SOURCE, replicatedTablesOf, shardKindOf } from "./replica.ts";
import { idMicros } from "./ids.ts";
import { childrenOf, groupRoot, groupToken, type WithinManifest } from "./groups.ts";
import { READ_SHARD, retainRules, WRITE_RETAINED, type RetainRule } from "./retain.ts";
import { movedAgain } from "./fine.ts";
import { ColdStore, type ColdLine, type GroupRow } from "./cold.ts";
import { ColdRun, withinValue, type ColdReader } from "./cold-read.ts";
import { checkPlace } from "./shard-key.ts";

import { addUsage, checkLimits, DEFAULT_LIMITS, newUsage, uncounted, readBytes, transactionMetrics, wroteBytes, wroteDocument, type Limits, type QueryMeta, type Usage } from "./limits.ts";
import { mintToken, tokenKeys, type MintedToken, type TokenKeys, type TokenMintOptions } from "./tokens.ts";
import { AUTH_COMMAND_INSERT_SQL, AUTH_COMMAND_PENDING_SQL, AUTH_COMMANDS_DDL, authCommandContent, authCommandsCtx, unavailableAuthCommands, type AuthCommands, type PreparedAuthCommand } from "./auth-commands.ts";

/** The copied table `ctx.auth.user()` reads. */
const AUTH_USER_TABLE = "auth:user";

export interface CreateEngineOptions {
  schema: SchemaDefinition<any, any>;
  /** `{ "dir/mod:fn": fn }` or modules `{ "dir/mod": { fn } }`. */
  functions?: unknown;
  driver: SqlDriver;
  now?: () => number;
  random?: () => number;
  /**
   * Project limits (`defineApp({ limits })`) over `DEFAULT_LIMITS`; a function's own `limits` override them for its
   * top-level calls. Each at most `MAX_LIMITS` (throws otherwise).
   */
  limits?: Partial<Limits>;
  /**
   * Files (`ctx.storage`, `_files` refcounts). The runtime passes the shard name and a URL signer (R2 S3 presign or
   * the Worker proxy); without a signer, `getUrl`/`generateUploadUrl` throw StorageError but refcounts still work.
   */
  storage?: Partial<FileStoreOptions>;
  /**
   * Table storage (ddl.ts). "compact" (default): one row written per inserted document, existing classic tables are
   * converted by `migrate()`. "classic": an `_id` index and a `by_creation_time` index per table (local replicas).
   */
  tableStorage?: "compact" | "classic";
  /**
   * The compact format of the tables `migrate()` creates (storage.ts). Default: 4 (index keys without `_creationTime` and
   * `_id`), or 2 while the shard still has classic tables to convert (also with `compactFormat: 3` or `4`, which cannot skip
   * that conversion). Existing tables keep theirs: all stay readable.
   */
  compactFormat?: CompactFormat;
  /**
   * Indexes that `migrate()` may build itself, in the migration's transaction, for a schema change over existing rows (#503):
   * at most this many rows and bytes over all of them together. The rest, and without it every one, is staged
   * (`backfillStep`).
   */
  indexBuildBudget?: IndexBuildBudget;
  /** The shard this engine serves (`<kind>:<key>`), for functions declared with `shard:`; unknown = not checked. */
  shardName?: () => string | null | undefined;
  /**
   * The name of the shard's object, where it is known before `shardName` is (a new shard has it from its first request, after its tables
   * are made): what `migrate()` takes for the shard meanwhile.
   */
  bornAs?: string;
  /** The secrets `ctx.tokens.mint` signs with (`tokenKeys`), read at each use. Without it, `mint` throws `TokenSecretMissing`. */
  tokens?: () => TokenKeys;
  /** The app's Auth shards (`ember.shards`, default 1): `ctx.authCommands` routes each command at insert (#235, §4.2). A function is asked then. */
  authShards?: number | (() => number);
  /**
   * The deploy's `--allow-e2ee-*` flags (`EMBER_E2EE_ALLOW`, `parseE2eeAllow`): `.e2ee()` refusals `migrate()` relaxes,
   * only while the schema being migrated to is `version` (the allowance never carries over to another schema).
   */
  e2eeAllow?: E2eeAllow & { version: string };
  /**
   * Per-table triggers (`ember/triggers.ts`, contracts.md "Triggers"): `defineTriggers({...})` or a plain
   * `{ table: fn | fn[] }`. Only the app's own tables; anything else throws `InvalidTrigger` here.
   */
  triggers?: TriggersDefinition | Record<string, unknown>;
  /**
   * The shard's scheduled jobs, for `ctx.scheduler.get/list` (the runtime reads its `_jobs`; the test harness its
   * queue). Without one, only the jobs a mutation scheduled itself are known.
   */
  scheduledFunctions?: ScheduledReader;
  /**
   * `.filter()` comparisons SQLite can decide exactly are evaluated there, on the rows the scan reads anyway
   * (pushdown.ts): the same results, rows read and read sets, without decoding the rows they reject. Default true;
   * false evaluates every row in JS (to compare the two).
   */
  filterPushdown?: boolean;
  /**
   * `insert(table, doc, { id })`: how old (ms behind `now`) a caller's id may be, its timestamp being the document's
   * `_creationTime` (default `MAX_ID_AGE_MS`, 30 days: offline queues replay old ids). Ids more than
   * `MAX_ID_SKEW_MS` ahead are always refused.
   */
  maxIdAgeMs?: number;
  /** Operator mode for an identity without a short-lived token (`OPERATOR_TOKEN_S`): a test harness, whose identities have none. */
  anyOperatorToken?: boolean;
}

/** `usage`: what the call used against the limits it ran with (nested calls included). */
export type QueryResult = { value: unknown; readSet: ReadSet; usage?: Usage };
/** `cancelled`: ids of jobs scheduled by earlier mutations that `ctx.scheduler.cancel(id)` cancelled (the runtime
 * deletes them from `_jobs` in the same transaction). Jobs scheduled and cancelled by the same mutation are just
 * dropped from `scheduled`. */
/**
 * `files`: the mutation read or wrote `_files` (uploads, refcounts): the runtime re-arms the file GC alarm only then.
 * Absent (an engine that does not say) means "maybe".
 */
/**
 * `maxBytes`: no further item starts once the items that ran have used this many bytes together (`Usage.bytesRead` +
 * `bytesWritten`, `v.blob()` bodies once more, + `scheduledFunctionArgsBytes`, failed ones included). At least one runs; the results are then those of the first
 * items only, and the rest did not run: the caller's to run again.
 */
export type MutationBatchLimit = { maxBytes?: number };
/**
 * `answer`: called with what a mutation answered, once it ran (its ctx has ended) and inside its transaction or
 * savepoint; what it returns is the result's `value`. A throw is that mutation's own failure (`ResultNotEncodable`), undone
 * as one of its handler's: here an answer that cannot be encoded takes nothing with it but its own mutation (#520).
 */
export type MutationAnswer = { answer?: (value: unknown, index: number) => unknown };
export type MutationBatchOptions = MutationBatchLimit & { savepointEach?: boolean; afterEach?: (result: MutationBatchResult, index: number) => void };
/**
 * `authCommands`: how many `ctx.authCommands` calls the mutation made (#235; absent when none). Their rows are already
 * in `_ember_auth_commands`, written in its transaction: the runtime arms its alarm to send them.
 * `lateChanges`: only of a mutation whose ctx goes on (`lateCtx`): what was written since, or since the last call.
 */
export type MutationResult = { value: unknown; changes: RowChange[]; scheduled: Job[]; cancelled: string[]; files?: boolean; usage?: Usage; authCommands?: number; lateChanges?: () => RowChange[] };
/**
 * `touched`: filled with every table the query opened (db.query / db.get), even when it throws.
 * `identity`: set to `read: true` when any part of the run (middlewares, `authorize`, the handler, nested
 * `ctx.runQuery`) called `ctx.auth.getUserIdentity()` or `ctx.auth.require()`, even when it throws. A run that did not
 * read the identity returns the same value (or error) for every caller: the runtime shares it between identities.
 * Its `token` is set when it read a field that belongs to the token (`TOKEN_FIELDS`); a value that carries the identity
 * itself sets it when the value is encoded, after the run.
 * `phase` (queries declared with `authorize`): `"authorize"` runs only the per-identity check (middlewares +
 * `authorize`, value undefined) and records its own read set; `"handler"` runs only the handler, without the check.
 * The runtime gates every `"handler"` result behind a passing `"authorize"` of the same caller; nothing else may skip it.
 * `readSet`: the array the run records into, so the caller keeps what was read before a throw (complete when user code
 * threw between reads, as `ctx.fail` and `ctx.auth.require()` do; a scan records its range only once it finishes).
 * `nested`: results of queries that did not read the identity, reused by every run handed the same memo while the
 * data cannot have changed (the runtime keeps one per shard version): a nested `ctx.runQuery` of such a query costs a
 * copy of its value instead of a run (see `NestedQueryMemo`).
 * `asGiven` (`runQueryAsGiven`): an answer of `null` is `undefined` when the handler, or that of any query nested in the run,
 * returned nothing. The nested callers get `null`, as always.
 */
export type RunQueryOptions = { touched?: Set<string>; identity?: IdentityTrack; phase?: "authorize" | "handler"; readSet?: ReadSet; profile?: QueryProfile; nested?: NestedQueryMemo; asGiven?: true; cold?: ColdReader };

/** Default byte budget of a `NestedQueryMemo` (estimated: `copyValue`'s meter): a bounded share of a 128 MB isolate. */
export const NESTED_MEMO_MAX_BYTES = 12 * 1024 * 1024;

/** Thrown by `copyValue` when its meter goes over its limit (the copy is abandoned). */
const OVER_BUDGET = Symbol("over budget");

/**
 * Results of queries that never read the identity, by `(function, args)`, shared by the runs given the same memo: a
 * per-user query calling `ctx.runQuery` of a list every user sees runs the list once, not once per user. Valid only
 * while the data does not change (the runtime makes a new one per shard version). Each hit gets its own copy of the
 * value (a handler may change what it got) and adds the nested read set and tables to the caller's; the nested
 * query's `authorize` still runs per caller. `relied`: the claims whose check the run left to the queries around it
 * (`claimOf`); only a run whose own enclosing queries declare all of them may take the entry. At most `max` entries and
 * about `maxBytes` (estimated while copying): the oldest go first, and a result over a quarter of the budget is not kept
 * (that call runs every time).
 */
export class NestedQueryMemo {
  readonly entries = new Map<string, { value: unknown; readSet: ReadSet; touched: string[]; relied: string[]; bytes: number }>();
  /** Nested calls answered from the memo / run (and stored when they did not read the identity). */
  hits = 0;
  misses = 0;
  /** Estimated bytes held by `entries`. */
  bytes = 0;
  constructor(
    readonly max = 256,
    readonly maxBytes = NESTED_MEMO_MAX_BYTES,
  ) {}
  static key(fn: string, args: unknown): string {
    return `${fn}\u0000${argsKey(fn, args ?? {})}`;
  }
  get(key: string) {
    return this.entries.get(key);
  }
  set(key: string, value: unknown, readSet: ReadSet, touched: Iterable<string>, relied: string[] = []): void {
    const ts = [...touched];
    // The key, the read set (bounds, names, filter literals, plugin data) and tables: what the entry holds besides its
    // value, counted against the same quarter of the budget.
    const meter = { bytes: key.length * 2 + 64, limit: Math.floor(this.maxBytes / 4) };
    let copy: unknown;
    try {
      for (const e of readSet) {
        meter.bytes += 96 + e.lo.byteLength + e.hi.byteLength + (e.table.length + e.index.length + e.kind.length) * 2;
        if (e.filter !== undefined) measureValue(e.filter, meter);
        if (e.data !== undefined) measureValue(e.data, meter);
      }
      for (const t of ts) meter.bytes += t.length * 2 + 16;
      for (const c of relied) meter.bytes += c.length * 2 + 16;
      if (meter.bytes > meter.limit) return;
      copy = copyValue(value, meter);
    } catch {
      // Not plain data (a class instance, a Date, a Map): handed out as is, never shared. Over the budget: not kept.
      return;
    }
    const old = this.entries.get(key);
    if (old) {
      this.entries.delete(key);
      this.bytes -= old.bytes;
    }
    for (const [k, e] of this.entries) {
      if (this.entries.size < this.max && this.bytes + meter.bytes <= this.maxBytes) break;
      this.entries.delete(k);
      this.bytes -= e.bytes;
    }
    this.entries.set(key, { value: copy, readSet: [...readSet], touched: ts, relied, bytes: meter.bytes });
    this.bytes += meter.bytes;
  }
}

/**
 * `copyValue`'s estimate of what `x` holds, without copying it (read-set filters and plugin data, kept as recorded):
 * any value, walked once per object. Throws `OVER_BUDGET` past the meter's limit.
 */
function measureValue(x: unknown, meter: { bytes: number; limit: number }): void {
  const seen = new Set<object>();
  const stack: unknown[] = [x];
  // Each pending value adds at least 16 bytes once popped: a collection past the budget stops while it is pushed,
  // before the stack holds a reference per child.
  const push = (e: unknown): void => {
    if (meter.bytes + 16 * (stack.length + 1) > meter.limit) throw OVER_BUDGET;
    stack.push(e);
  };
  while (stack.length) {
    const y = stack.pop();
    meter.bytes += typeof y === "string" ? 16 + y.length * 2 : typeof y === "bigint" ? 16 + y.toString(16).length : 16;
    if (typeof y === "object" && y !== null && !seen.has(y)) {
      seen.add(y);
      if (ArrayBuffer.isView(y)) meter.bytes += 48 + y.byteLength;
      else if (y instanceof ArrayBuffer) meter.bytes += 48 + y.byteLength;
      else if (y instanceof Map || y instanceof Set) for (const e of y instanceof Map ? y.entries() : y.values()) push(e);
      else if (Array.isArray(y)) for (const e of y) push(e);
      else
        for (const k of Object.keys(y)) {
          meter.bytes += 8 + k.length * 2;
          push((y as Record<string, unknown>)[k]);
        }
    }
    if (meter.bytes > meter.limit) throw OVER_BUDGET;
  }
}

/**
 * A deep copy of a query result (plain objects, arrays, bytes, primitives): what each memo hit hands out. Throws on
 * anything else (a copy would change what the caller gets).
 */
export function copyValue(x: unknown, meter?: { bytes: number; limit: number }): unknown {
  if (meter) {
    // A cheap estimate of what the copy holds (V8-ish sizes), checked as it grows: an oversized value stops early.
    meter.bytes += typeof x === "string" ? 16 + x.length * 2 : x instanceof Uint8Array ? 64 + x.byteLength : 16;
    if (meter.bytes > meter.limit) throw OVER_BUDGET;
  }
  if (typeof x !== "object" || x === null) return x;
  // `new Uint8Array(x)` copies: a Node `Buffer`'s `slice()` is a view over the same memory.
  if (x instanceof Uint8Array) return new Uint8Array(x);
  if (Array.isArray(x)) {
    const out = new Array<unknown>(x.length);
    for (let i = 0; i < x.length; i++) out[i] = copyValue(x[i], meter);
    return out;
  }
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) throw new TypeError("not plain data");
  const out: Record<string, unknown> = {};
  for (const k in x as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(x, k)) continue;
    if (meter) meter.bytes += 8 + k.length * 2;
    const v = copyValue((x as Record<string, unknown>)[k], meter);
    if (k === "__proto__") Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    else out[k] = v;
  }
  return out;
}
/**
 * A nested call as its caller sees it: an application error it throws comes with a copy of its `data`, which may be a
 * constant of the module that threw it. The error is a new one of the same class, with all the other one has (its stack
 * too): that one may be a constant itself.
 */
function nestedCall<T>(run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (!(e instanceof AppError) || typeof e.data !== "object" || e.data === null) throw e;
    const out = Reflect.construct(Error, [e.message], e.constructor) as Error;
    for (const k of Reflect.ownKeys(e)) if (k !== "stack") Object.defineProperty(out, k, Object.getOwnPropertyDescriptor(e, k)!);
    if (e.stack !== undefined) out.stack = e.stack;
    // (`true`: the identity may be in it.)
    Object.defineProperty(out, "data", { value: handOver(e.data, true), enumerable: true, writable: true, configurable: true });
    throw out;
  }
}
/** `job`: a scheduled job, whose name an app gave: never one of the runtime's own functions. */
export type MutationBatchItem = { name: string; args: unknown; ctx: AuthCtx; job?: true };
export type MutationBatchResult = ({ ok: true } & MutationResult) | { ok: false; error: WireError };
/**
 * `sensitive`: the caller's session must be re-checked in the Auth DO (mutations and actions). `component`: the
 * install path of a component function; those report `visibility: "internal"` (clients never call them).
 */
export type FunctionInfo = {
  type: FunctionType | "httpAction";
  visibility: Visibility;
  sensitive?: true;
  component?: string;
  /**
   * A query with a per-identity check (`authorize`, or a `fromAuth` shard whose claim is checked per caller), then a
   * handler whose result every admitted caller shares.
   */
  authorize?: true;
  /** `fromAuth` shard: the claim holding the shard key (part of the per-caller check's identity). */
  claim?: string;
};

/** Queries the runtime gates per caller (`phase: "authorize"`) before sharing the handler's result. */
const gated = (fn: AnyRegisteredFunction): boolean => fn.type === "query" && (!!fn.authorize || fn.shard?.fromClaim !== undefined);

/**
 * The claim that a `fromAuth` function's caller must hold, with its shard's kind, and the operators it lets in (one part
 * each, sorted); undefined for any other function.
 */
const claimOf = (fn: AnyRegisteredFunction): string | undefined => {
  const s = fn.shard;
  if (s?.fromClaim === undefined) return undefined;
  const member = `${s.kind}\u0000${s.fromClaim}`;
  const op = s.operator;
  if (!op) return member;
  let c = operatorClaims.get(op);
  if (c === undefined) operatorClaims.set(op, (c = [member, ...op.in.map((x) => JSON.stringify([op.claim, x])).sort()].join("\u0000\u0000")));
  return c;
};
const operatorClaims = new WeakMap<object, string>();

/**
 * Whether one of the checks `by` lets nobody in whom the check `claim` would refuse: the same claim, and no operator that
 * `claim` does not have. A function that lets no operator in is not opened to one by the query that calls it.
 */
const covered = (claim: string, by: readonly string[] | undefined): boolean => {
  if (!by) return false;
  if (by.includes(claim)) return true;
  const all = claim.split("\u0000\u0000");
  return by.some((b) => b.split("\u0000\u0000").every((part) => all.includes(part)));
};

type Tx = { exec(sql: string, ...params: SqlValue[]): SqlRow[] };
type TxState = ReturnType<EngineImpl["tx"]>;

/**
 * Refuses a call through the ctx of a function that ended (`TxState.ended`): code after an `await`, or in a timer. Its
 * transaction is over, so a write would be stored by itself, with no version and no change record. Every SQL statement
 * of a ctx passes here (`tx`), and so does each member that may do its work without one.
 */
const alive = (tx: { ended: string | null; cold: ColdRun | undefined; rangeSql?: RangeSql | undefined }): void => {
  if (tx.ended !== null) {
    tx.rangeSql?.access?.refuse("late access");
    throw new EmberError("AsyncHandler", `ctx was used after its function, ${tx.ended}, ended (after an await, in a timer or in a promise): nothing was read or written. Queries and mutations must be synchronous`);
  }
  // The handler caught it, and goes on for nothing.
  if (tx.cold?.miss) throw tx.cold.miss;
};

type FnArg = string | AnyFunctionReference | AnyRegisteredFunction;

/** Nested calls (`ctx.runQuery`/`ctx.runMutation`) deeper than this are refused (runaway recursion). */
const MAX_CALL_DEPTH = 32;

type TriggerFn = (ctx: unknown, change: Change) => unknown;

/**
 * The trigger queue of one mutation, shared by its nested calls and by the triggers themselves. `draining`: a trigger
 * is running, so writes only enqueue (the loop already running picks them up, in order).
 */
type TriggerState = {
  queue: Array<{ fn: TriggerFn; change: Change }>;
  draining: boolean;
};

/** How a writer reports row writes to the trigger queue (app-scope writers of an engine with triggers). */
type TriggerHooks = {
  has(table: string): boolean;
  enqueue(table: string, change: Change): void;
  /** Runs an outermost write and drains the queue, all in one savepoint (undone together if a trigger throws). */
  write<T>(op: () => T): T;
};

/** State shared by a mutation and the mutations / queries it calls (one transaction). */
type MutationState = {
  tx: ReturnType<EngineImpl["tx"]>;
  /**
   * In the replication applier only: the same transaction with the app's limits, for the triggers its writes run (`tx`
   * has no counters there). Its usage starts again at each row the applier writes and adds up in `tx`'s.
   */
  appTx: ReturnType<EngineImpl["tx"]> | undefined;
  now: number;
  random: () => number;
  changes: Map<string, RowChange>;
  scheduled: Job[];
  cancelled: string[];
  auth: AuthCtx | undefined;
  depth: number;
  /** Shared by nested calls (`{ ...st }` copies the reference): set by any `_files` statement. */
  files: { touched: boolean };
  /** Set when the engine has triggers (shared by nested calls like `files`). */
  trig: TriggerState | undefined;
  /**
   * `ctx.authCommands` (#235): calls written so far (`n`, restored by a savepoint that rolls back), and whether this
   * transaction already ran the tables' `CREATE … IF NOT EXISTS` (`ready`). Shared by nested calls like `files`.
   */
  cmds: { n: number; ready: boolean };
  /** `ctx.txn`: this call's own (a nested `ctx.runMutation` has another), shared by the triggers that run in it. */
  txn: TxnFrame;
  /** Trigger runs and flushes of this mutation (`limits.triggerRuns`), shared by nested calls. */
  runs: { n: number };
};

export interface Engine {
  readonly manifest: SchemaManifest;
  /** Idempotent. Plans and applies the schema (throws MigrationRefused), using `_ember_meta`. */
  migrate(o?: { build?: boolean }): MigrationReport;
  /**
   * Whether `migrate()` would build indexes itself (`indexBuildBudget`), for a caller that has something to write down first;
   * `migrate({ build: false })` stages them all. Reads only. Nothing may write between the two: `migrate()` applies this plan.
   */
  buildsIndexes(): boolean;
  /**
   * The import that is open here (import-window.ts), or null. It notices what an older runtime left, as `migrate()` does: for a shard that goes
   * by `_files` before anything has migrated.
   */
  openImport(): OpenImport | null;
  /** Dry run of `migrate()`. */
  planMigration(): MigrationPlan;
  /**
   * `migrate()` has storage work left even when the schema version is unchanged (classic tables to convert), or the
   * shard's storage format is newer than this runtime's (`migrate()` then throws `StorageFormatTooNew`).
   */
  storageBehind(): boolean;
  /**
   * Makes the tables and indexes of Ember's own (files, outbox) that this shard lacks, as one whose schema did not change since an
   * older runtime does; whether there were any. `migrate()` does it too, but nothing else may wait for the first call of the
   * engine: a file operation and the alarm's collector use them without one. One statement that reads no row when nothing is missing.
   */
  ensureTables(): boolean;
  /** Fills up to `limit` rows of a staged index (call until `done`). */
  backfillStep(limit?: number): BackfillProgress;
  /**
   * The upgrade of tables to key format 4 (docs/design/key-format-4.md §6). `queue`: these tables, or all that would change; what it
   * takes. `step`: a piece of it (call until `done`). `fail`: a step threw this, and its table is given up. `stop`: of these tables, or all; one that has switched stays as it is.
   */
  readonly upgrade: {
    /** Of these tables, or all. */
    plan(tables?: readonly string[]): UpgradeEstimate[];
    queue(tables?: readonly string[]): UpgradeEstimate[];
    step(o?: Pick<UpgradeOptions, "limit" | "room">): UpgradeProgress;
    fail(note: string): void;
    stop(tables?: readonly string[]): string[];
    states(): UpgradeState[];
  };
  /** Whether a db index of `table` is ready: not staged (being backfilled after a schema change, `IndexNotReady`). */
  indexReady(table: string, index: string): boolean;
  /** Whether the shard holds anything of the app's: without it, `fromAuth` lets no operator in. */
  occupied(): boolean;
  runQuery(name: FnArg, args?: unknown, ctx?: AuthCtx, opts?: RunQueryOptions): QueryResult;
  /**
   * A projection's `map` over the committed state (docs/design/projections.md): its value as JSON, and the key of each field
   * that lists are ordered by. Throws as a query does, and when `map` read a table that `from` does not name.
   */
  runProjection(p: ProjectionDefinition): { value: JSONValue; order: Record<string, Uint8Array> };
  /**
   * `lateCtx`: asked when the mutation ends without an error. True: its ctx goes on working, each write on its own, with no version. The
   * changes of those writes are what `lateChanges` of the result gives. For `emberTest`'s `t.run(async (ctx) => ...)` only: never on a real shard (#518).
   */
  runMutation(name: FnArg, args?: unknown, ctx?: AuthCtx, opts?: { lateCtx?: () => boolean } & MutationAnswer): MutationResult;
  /**
   * A mutation whose handler may be asynchronous, in a transaction that the caller opened and holds: it commits when this
   * resolves and rolls back when it rejects, and nothing else may use the shard's database meanwhile. For `convexTest`'s
   * `t.run` only (#242): a real shard cannot hold a transaction across an `await`.
   */
  runMutationHeld(name: FnArg, args?: unknown, ctx?: AuthCtx): Promise<MutationResult>;
  /**
   * Group commit: one transaction, one savepoint per item; a failing item is rolled back alone. Never throws per item.
   * `savepointEach`: one savepoint per item from the start (items likely to fail, such as retried jobs), instead of one
   * for the whole batch and a second pass when an item fails. `afterEach` (implies it): called in the transaction
   * after each item, before the next runs, so what it writes (a job's outcome, its scheduled jobs) is what the next
   * one reads. `maxBytes`: may stop early (`MutationBatchLimit`).
   */
  runMutationBatch(items: MutationBatchItem[], opts?: MutationBatchOptions): MutationBatchResult[];
  /**
   * Group commit that owns the transaction: the items, then `commit(results)` in the same transaction (what it writes
   * commits with them; a throw undoes everything). While no item fails it is one transaction and no savepoint. When one
   * fails, that transaction is rolled back and a second one commits: the failure alone for a single item (not run
   * again), else every item again under its own savepoint, so a failing item is undone alone (as `runMutationBatch`).
   * `maxBytes`: may stop early (`MutationBatchLimit`), and `commit` gets the results of the items that ran. `answer`
   * (`MutationAnswer`) runs again with its item.
   */
  commitMutationBatch<T>(items: MutationBatchItem[], commit: (results: MutationBatchResult[]) => T, opts?: MutationBatchLimit & MutationAnswer): T;
  /** Whether any of `changes` may affect a result that recorded `readSet` (no false negatives). */
  matches(readSet: ReadSet, changes: RowChange[]): boolean;
  /** The table an id belongs to (an Ember id, or a foreign id of an imported table: foreignIds.ts), or undefined. */
  tableOfId(id: string): string | undefined;
  functionInfo(name: string): FunctionInfo | undefined;
  /** Raw import of documents with their own ids (admin, `ember import`): importer.ts. */
  readonly importer: Importer;
  /** The archive of old rows (`.retain()`): cold.ts. */
  readonly cold: ColdStore;
}

/**
 * A mutation's changes with an undo journal while a savepoint is open: `set`/`delete` record the previous entry, so a
 * rolled-back savepoint restores exactly what it changed. Outside savepoints nothing is journaled.
 */
class ChangeMap extends Map<string, RowChange> {
  private log: Array<[string, RowChange | undefined]> = [];
  private open = 0;
  begin(): number {
    this.open++;
    return this.log.length;
  }
  end(): void {
    if (--this.open === 0) this.log.length = 0;
  }
  rollback(mark: number): void {
    for (let i = this.log.length - 1; i >= mark; i--) {
      const [k, prev] = this.log[i]!;
      if (prev === undefined) super.delete(k);
      else super.set(k, prev);
    }
    this.log.length = mark;
  }
  override set(k: string, v: RowChange): this {
    if (this.open) this.log.push([k, super.get(k)]);
    return super.set(k, v);
  }
  override delete(k: string): boolean {
    if (this.open && super.has(k)) this.log.push([k, super.get(k)]);
    return super.delete(k);
  }
  override clear(): void {
    if (this.open) for (const [k, v] of super.entries()) this.log.push([k, v]);
    super.clear();
  }
}


/**
 * `_ember_meta.storage` as stored, or undefined (no marker yet: a new shard, or classic storage never converted). A
 * blank value counts as no marker: no runtime writes one, so it cannot be a newer format.
 */
function storedStorageFormat(driver: SqlDriver): string | undefined {
  return storageMarker(missingTableIsEmpty(() => driver.exec(`SELECT value FROM "_ember_meta" WHERE key = 'storage'`).rows)[0]?.value);
}

const storageMarker = (v: unknown): string | undefined => (v === undefined || v === null || String(v).trim() === "" ? undefined : String(v));

/** `read()`, or no rows when the table it reads does not exist yet (one statement instead of a sqlite_master probe). */
function missingTableIsEmpty(read: () => SqlRow[]): SqlRow[] {
  try {
    return read();
  } catch (e) {
    if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return [];
    throw e;
  }
}

/** The name an idempotent `CREATE [UNIQUE] TABLE|INDEX IF NOT EXISTS <name>` creates (null: run it anyway). */
const IDEMPOTENT_DDL = /^\s*create\s+(?:unique\s+)?(?:table|index)\s+if\s+not\s+exists\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i;
/** The name an idempotent `DROP TABLE|INDEX IF EXISTS <name>` drops (an index replaced by another one). */
const IDEMPOTENT_DROP = /^\s*drop\s+(?:table|index)\s+if\s+exists\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i;

/**
 * What a wake needs from the schema, in two statements: every table and index (sqlite_master) and the `_ember_meta`
 * keys `migrate()` reads. The fast path of `migrate()` (schema unchanged, storage current) derives everything from it.
 */
type BootSnapshot = { objects: Map<string, { type: string; sql: string }>; lower: Set<string>; meta: Map<string, string> | null };

function readBootSnapshot(driver: SqlDriver): BootSnapshot {
  const objects = new Map<string, { type: string; sql: string }>();
  const lower = new Set<string>();
  for (const r of driver.exec(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index')`).rows) {
    objects.set(String(r.name), { type: String(r.type), sql: typeof r.sql === "string" ? r.sql : "" });
    lower.add(String(r.name).toLowerCase());
  }
  let meta: Map<string, string> | null = null;
  if (objects.has("_ember_meta")) {
    meta = new Map();
    for (const r of driver.exec(`SELECT key, value FROM "_ember_meta" WHERE key IN ('version', 'storage', ?${", ?".repeat(WINDOW_METAS.length)})`, FOREIGN_IDS_META, ...WINDOW_METAS).rows) {
      if (r.value !== null && r.value !== undefined) meta.set(String(r.key), String(r.value));
    }
  }
  return { objects, lower, meta };
}

/**
 * Runs the idempotent DDL whose object is missing from the snapshot, the idempotent drops whose object is still there,
 * and any statement it cannot name. A wake with everything current runs none.
 */
function ensureDdl(driver: SqlDriver, snap: BootSnapshot, ddl: readonly string[]): void {
  for (const sql of ddl) {
    const create = IDEMPOTENT_DDL.exec(sql)?.[1];
    if (create !== undefined) {
      if (!snap.lower.has(create.toLowerCase())) driver.exec(sql);
      continue;
    }
    const drop = IDEMPOTENT_DROP.exec(sql)?.[1];
    if (drop === undefined || snap.lower.has(drop.toLowerCase())) driver.exec(sql);
  }
}

/** What Ember keeps beside the schema's tables. It follows the runtime, not the schema version: a shard whose schema did not change gets it too. */
const OWN_DDL = [...FILES_DDL, ...OUTBOX_DDL];

/** A row if anything that OWN_DDL makes is missing. (Not from `sqlite_master`, which reads a row per table and index of the shard.) */
const LACKS_OWN_SQL = `SELECT 1 AS x WHERE ${OWN_DDL.flatMap((sql) => {
  const name = IDEMPOTENT_DDL.exec(sql)?.[1];
  // A table or an index: each has columns by one of the two.
  return name === undefined ? [] : [`NOT EXISTS (SELECT 1 FROM ${/^\s*CREATE\s+TABLE/i.test(sql) ? "pragma_table_info" : "pragma_index_info"}(${lit(name)}))`];
}).join(" OR ")}`;

/** `readStorage` over the snapshot. */
function storageFromSnapshot(snap: BootSnapshot, table: string): TableStorage {
  const t = snap.objects.get(table);
  if (!t || t.type !== "table") return CLASSIC_STORAGE;
  return storageWith(t.sql, table, (name) => snap.objects.get(name)?.type === "index");
}

/** An item of a group-committed batch failed: its first pass is rolled back (runMutationBatch, commitMutationBatch). */
class BatchItemFailed extends Error {
  constructor(readonly failure: unknown) {
    super("batch item failed");
  }
}

/** That a query read a file or a body: its row of `_files`. */
const fileRead = (id: string): ReadSetEntry => ({ table: FILES_TABLE, index: "by_id", ...pointRange([id]), kind: "db" });

export function createEngine(options: CreateEngineOptions): Engine {
  return new EngineImpl(options);
}

/** `ctx.txn` of an app mutation, a trigger or a flush: refused once the mutation has ended, as `ctx.db` is. */
const txnOf = (st: MutationState): TxnState => ({
  get: (slot) => {
    alive(st.tx);
    return st.txn.get(slot, (st.appTx ?? st.tx).writesRetained);
  },
});

const isThenable = (x: unknown): x is PromiseLike<unknown> =>
  (typeof x === "object" || typeof x === "function") && x !== null && typeof (x as any).then === "function";

const ANON: AuthCtx = { identity: null };

/** `ctx.sql` of an app without `privateSql`. */
const NO_PRIVATE_SQL: PrivateSqlCtx = Object.freeze({
  exec: () => {
    throw new EmberError("PrivateSql", "ctx.sql needs defineSchema({ privateSql })");
  },
  transaction: () => {
    throw new EmberError("PrivateSql", "ctx.sql needs defineSchema({ privateSql })");
  },
});

/** Scans of at most this many rows feed a mutation's read cache (`tx.rows`); larger ones are not kept. */
const CACHED_SCAN_ROWS = 32;
/** Most documents a mutation's read cache holds. */
const CACHED_ROWS = 256;
/** Top-level field -> positions (in `keyIndexes`) of the indexes whose key reads it (system fields left out). */
function keyIndexesByField(keyIndexes: ReadonlyArray<{ fields: readonly string[] }>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  keyIndexes.forEach((ix, i) => {
    for (const f of ix.fields) {
      const top = f.split(".")[0]!;
      if (top === "_id" || top === "_creationTime") continue;
      let list = out.get(top);
      if (!list) out.set(top, (list = []));
      if (!list.includes(i)) list.push(i);
    }
  });
  return out;
}

/** Whether a stored `_json` text may hold `field` (its quoted name is in it): over-approximate, never misses one. */
const jsonHolds = (json: SqlValue | undefined, field: string): boolean => typeof json === "string" && json !== "{}" && json.includes(JSON.stringify(field));

/**
 * The columns of `values` that differ from the stored `row`: an UPDATE that sets an indexed column rewrites its index
 * entry even when the value is the same (one more billed row per index), so a patch sets only what changed.
 */
function changedValues(row: SqlRow, values: Array<[string, SqlValue]>): Array<[string, SqlValue]> {
  return values.filter(([c, x]) => !sameSqlValue(row[c], x));
}

function sameSqlValue(a: SqlValue | undefined, b: SqlValue): boolean {
  if (a === undefined) return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array && b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return Object.is(a, b);
}

/**
 * `row` with its `v.bytes()` columns copied (`bytesColumns`, from the table's layout): a decoded document reuses
 * those Uint8Arrays (`fromSqlValue`), and a handler may mutate them in place, which must change neither the cached
 * row (`changedValues` compares against it) nor another document decoded from it. With no such column it is the
 * same row, no allocation.
 *
 * The `_k_*` index BLOBs (and any other BLOB of the row) are not copied: no document is decoded from them, the
 * engine only reads them (compares, binds as parameters), and drivers hand out a fresh buffer per value and call
 * (node:sqlite builds a new Uint8Array per row; the DO driver wraps the ArrayBuffer workerd returns per row), so
 * nothing can write into them after the fact.
 */
export function cloneBytes(row: SqlRow, bytesColumns: readonly string[]): SqlRow {
  if (bytesColumns.length === 0) return row;
  let out: SqlRow | undefined;
  for (const k of bytesColumns) {
    const x = row[k];
    if (x instanceof Uint8Array) (out ??= { ...row })[k] = new Uint8Array(x);
  }
  return out ?? row;
}

/** A document handed to a trigger: its own copy (a trigger changing it must not change the recorded RowChange). */
function triggerDoc(doc: Doc): Doc {
  try {
    return copyValue(doc) as Doc;
  } catch {
    return doc;
  }
}

const remember = (cache: Map<string, SqlRow>, id: string, row: SqlRow) => {
  if (cache.size >= CACHED_ROWS) cache.clear();
  cache.set(id, row);
};

/**
 * Whether SQLite hands `s` back as it is: TEXT is stored as UTF-8, so a lone surrogate reads back as U+FFFD (and a
 * NUL is left to the driver). A row holding such a string is not kept as written (`writtenRow`): it is read again.
 */
const LOSSY_TEXT = /[\u0000]|\p{Cs}/u;
const storesAsIs = (s: string): boolean => !LOSSY_TEXT.test(s);
/** The engine's own delete of a row that went to the archive (`takeOut`). */
const TAKE_OUT = Symbol("ember.takeOut");
/** And of one that comes back (`putBack`): whether it got another time. */
const PUT_BACK = Symbol("ember.putBack");
/** How many children of a deleted parent are read at a time. */
const CASCADE_BATCH = 100;
/** What a lossy string (`storesAsIs`) may have read back as: its key was written from what it was before. */
const MAYBE_LOSSY = /[\u0000\ufffd]/;

/**
 * What `openIn` and `noticeOlder` go by. Every instance of a shard asks at its first arm, so it reads no row that is not there: an `IN` counts
 * one per key, and `sqlite_master` one per table and index of the shard.
 */
const WINDOW_SQL = [...WINDOW_METAS.map(() => `SELECT "key", "value" FROM "_ember_meta" WHERE "key" = ?`), "SELECT ?, NULL WHERE EXISTS (SELECT 1 FROM pragma_table_info(?))"].join(" UNION ALL ");

class EngineImpl implements Engine {
  readonly manifest: SchemaManifest;
  private readonly replicaKinds: Readonly<Record<string, string>>;
  private readonly rangeEngine: boolean;
  private readonly roots: RootLayout | undefined;
  private readonly privateSql: PrivateSql | undefined;
  private readonly kinds: ReadonlyMap<string, IndexKind>;
  private readonly driver: SqlDriver;
  /** `SqlDriver.truncatesTextAtNul`: a TEXT value read back may have lost what followed a NUL (`keyOfBefore`). */
  private readonly textTruncates: boolean;
  /** `CreateEngineOptions.filterPushdown`. */
  private readonly filterPushdown: boolean;
  /** The pushed form of each run's `.filter()` (built on its first batch, the same object for the next ones). */
  private readonly pushedFilters = new WeakMap<FilterExpr, { t: TableRuntime; pushed: PushedFilter | undefined }>();
  /** By parent table, the tables whose rows its delete refuses or deletes (`.within()` with an `onDelete`). */
  private readonly children = new Map<string, Array<WithinManifest & { child: string }>>();
  /** By table, the rule of its group's `.retain()`. */
  private readonly retain: ReadonlyMap<string, RetainRule>;
  private readonly functions: Map<string, AnyRegisteredFunction | RegisteredHttpAction>;
  private readonly now: () => number;
  private readonly random: () => number;
  private mutationSeq = 0;
  private readonly limits: Limits;
  private readonly tables = new Map<
    string,
    TableRuntime & {
      /** The keys a row holds in this `storage` (`setStorage`): `sparse` ones are NULL for a document missing one of `fields`. */
      keyIndexes: StoredKey[];
      /** Top-level field -> positions of the `keyIndexes` whose key reads it (a patch recomputes only those keys). */
      keyIndexesOf: Map<string, number[]>;
      /** The select list of a read that only decodes documents (`Layout.dataColumns`, quoted). */
      dataColumnsSql: string;
      /** A mutation's read (its read cache): `_rowid` (writes go by it) and the document's columns, no `_k_*` BLOB. */
      rowColumnsSql: string;
      /** The INSERT of a new row (its first `CHUNK` columns), built once per storage format (`insertSql`). */
      insert?: { storage: TableStorage; returning: boolean; columns: number; sql: string };
      /** The schema's fields (`Layout.fieldOrder`). */
      fieldSet: ReadonlySet<string>;
      hasFiles: boolean;
      /** What file refcounts walk: the stored document (`_e2ee.files` of an `.e2ee()` table included). */
      filesShape: ObjectShape;
      /** Where the bodies of `v.blob()` fields are (blobs.ts); undefined: the table has none. */
      blobs: BlobPlan | undefined;
      aggregates: AggregateSpec[];
      /** External indexes (Vectorize, AI Search): a write changing `fields` goes to the outbox. */
      external: Array<{ name: string; fields: string[]; clearOnly: boolean }>;
      storage: TableStorage;
      /** `.e2ee()` (e2ee.ts): the write checks, and which aggregates cover documents in clear only. */
      e2ee?: E2eeWritePlan & { aggregatesClearOnly: boolean[] };
    }
  >();
  private readonly storageOpts: FileStoreOptions;
  /** What waits for its copy to R2 (blobs.ts), put back by `transaction` when a mutation is undone. */
  private readonly blobBacklog: BlobBacklog;
  private readonly prefixes = new Map<string, string>();
  /** `${table}\0${index}` -> backfill window: rows `(cursor, until]` are not indexed / aggregated yet. */
  private staged = new Map<string, { cursor: number; until: number }>();
  private migrated = false;
  private lastCreationTime = 0;
  /**
   * Compact tables: the `_rowid` that the next generated one comes after, and the first one beyond it that is taken (`Infinity`: none is). An
   * import may have written documents of a later time than now (`nextMicros`).
   */
  private readonly topRowid = new Map<string, { top: number; above: number }>();
  private readonly compact: boolean;
  private readonly compactFormat: CompactFormat | undefined;
  private readonly indexBuildBudget: IndexBuildBudget | undefined;
  /** `buildsIndexes`' plan, for the `migrate()` after it. */
  private planned: { plan: MigrationPlan; indexes: IndexBuild[] } | undefined;
  private readonly e2eeAllow: CreateEngineOptions["e2eeAllow"];
  private readonly scopes: ComponentScopes;
  private readonly shardName: () => string | null | undefined;
  private readonly bornAs: string | undefined;
  private readonly authShards: () => number;
  private readonly tokenKeys: () => TokenKeys;
  /** Physical table -> its triggers (app tables only). */
  private readonly triggers: ReadonlyMap<string, readonly TriggerFn[]>;
  /** `ctx.txn` states used so far, by name: a second one of the same name is refused. */
  private readonly txnNames = new Map<string, TxnStateSlot>();
  private readonly jobs: ScheduledReader | undefined;
  /**
   * Table numbers of imported foreign ids (`_ember_meta.foreign_ids`), read at migrate, after an import call and by the
   * replica applier (`REPLICA_FOREIGN`), which learns the numbers of the rows it writes.
   */
  private foreign: ForeignIds | undefined;
  /** `CreateEngineOptions.maxIdAgeMs`. */
  private readonly maxIdAgeMs: number;
  private readonly foreignOf = (id: string): string | undefined => foreignTableOf(this.foreign, id);
  private readonly imports: Importer | undefined;
  // Refuse before handing out the importer. Even closing a plan can write without a migration.
  get importer(): Importer {
    if (!this.imports) throw new Error("Root ranges cannot import");
    return this.imports;
  }
  readonly cold: ColdStore;

  constructor(o: CreateEngineOptions & { [RANGE_ENGINE]?: true | RootLayout }) {
    this.manifest = o.schema.manifest;
    this.replicaKinds = o.schema.replicaKinds ?? {};
    const range = o[RANGE_ENGINE];
    this.roots = range === true ? undefined : range;
    this.rangeEngine = range === true || !!this.roots;
    // Private ledgers belong to the logical shard. Never create a copy on a physical range.
    this.privateSql = this.rangeEngine ? undefined : o.schema.privateSql;
    this.kinds = o.schema.indexKinds;
    this.driver = o.driver;
    this.textTruncates = o.driver.truncatesTextAtNul === true;
    this.filterPushdown = o.filterPushdown !== false;
    if (o.maxIdAgeMs !== undefined && !isMaxIdAge(o.maxIdAgeMs)) throw new Error("createEngine: maxIdAgeMs is a finite number of ms >= 0");
    this.maxIdAgeMs = o.maxIdAgeMs ?? MAX_ID_AGE_MS;
    this.functions = flattenFunctions(o.functions ?? {});
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.limits = Object.freeze({ ...DEFAULT_LIMITS, ...checkLimits(o.limits, "createEngine") });
    this.storageOpts = { shard: () => null, countRefs: (id) => countRefs(this.driver, this.manifest, id), ...o.storage };
    this.blobBacklog = this.storageOpts.blobBacklog ?? { bytes: undefined };
    this.shardName = o.shardName ?? (() => this.storageOpts.shard());
    this.bornAs = o.bornAs;
    const authShards = o.authShards ?? 1;
    this.authShards = typeof authShards === "function" ? authShards : () => authShards;
    this.tokenKeys = o.tokens ?? (() => tokenKeys([]));
    this.jobs = o.scheduledFunctions;
    // A physical owner cannot establish occupancy of the logical tenant.
    this.operatorCheck = { occupied: () => !this.roots?.access && this.occupied(), ...(o.anyOperatorToken ? { anyToken: true } : {}) };
    this.scopes = scopesOf(o.schema);
    this.compact = (o.tableStorage ?? "compact") === "compact";
    this.compactFormat = o.compactFormat;
    this.indexBuildBudget = o.indexBuildBudget;
    this.e2eeAllow = o.e2eeAllow;
    for (const [name, t] of Object.entries(this.manifest.tables)) {
      const layout: Layout = tableLayout(name, t);
      const keyIndexes = storedKeys(t, CLASSIC_STORAGE);
      const aggregates = aggregatesOf(t);
      const hasFiles = shapeHasFiles(t.document);
      this.tables.set(name, {
        name,
        manifest: t,
        layout,
        decode: (row: SqlRow) => decodeRow(layout, row),
        keyIndexes,
        keyIndexesOf: keyIndexesByField(keyIndexes),
        dataColumnsSql: layout.dataColumns.map(q).join(", "),
        rowColumnsSql: ["_rowid", ...layout.dataColumns].map(q).join(", "),
        fieldSet: new Set(layout.fieldOrder),
        hasFiles,
        filesShape: layout.document,
        blobs: blobPlan([layout.document]),
        aggregates,
        external: t.indexes.flatMap((spec) => {
          const kind = this.kinds.get(spec.kind);
          return isExternalKind(kind) ? [{ name: spec.name, fields: kind.external.fields(spec), clearOnly: externalClearOnly(t, spec) }] : [];
        }),
        storage: CLASSIC_STORAGE,
        ...(t.e2ee ? { e2ee: { ...e2eePlan(name, t.document, t.e2ee, hasFiles), aggregatesClearOnly: aggregates.map((a) => readsEncrypted(t.e2ee, a)) } } : {}),
      });
      this.prefixes.set(t.idPrefix, name);
    }
    if (this.roots?.access) {
      for (const t of this.tables.values()) {
        if (t.hasFiles || t.blobs || t.external.length || t.manifest.projection)
          throw new Error("Unsupported table in a static point interval");
      }
    }
    for (const [parent, of] of childrenOf(this.manifest)) {
      const acting = of.filter((c) => c.onDelete);
      if (acting.length) this.children.set(parent, acting);
    }
    this.retain = retainRules(this.manifest);
    // App tables only (their logical name is the physical one).
    this.triggers = resolveTriggers(this.manifest, o.triggers);
    this.cold = new ColdStore({
      driver: this.driver,
      manifest: this.manifest,
      rules: this.retain,
      table: (name) => this.table(name),
      isStaged: (table, index) => this.staged.has(`${table}\u0000${index}`),
      ensureMigrated: () => this.ensureMigrated(),
      row: (table, id) => {
        const t = this.table(table);
        const row = selectById((sql, ...p) => this.driver.exec(sql, ...p).rows, table, t.storage, id, t.rowColumnsSql);
        return row && { table, row, doc: t.decode(row) };
      },
      tableOfId: (id) => this.tableOfId(id),
      has: (table, id) => this.tables.has(table) && selectById((sql, ...p) => this.driver.exec(sql, ...p).rows, table, this.table(table).storage, id, "1") !== undefined,
      takeOut: (rows, now) => this.takeOut(rows, now),
      putBack: (rows, now) => this.putBack(rows, now),
      erase: (rows, refs, now) => this.eraseArchived(rows, refs, now),
    });
    this.imports = this.roots ? undefined : new Importer({
      driver: this.driver,
      manifest: this.manifest,
      kinds: this.kinds,
      documentSize: this.limits.documentSize,
      ...(this.storageOpts.blobGraceMs === undefined ? {} : { blobGraceMs: this.storageOpts.blobGraceMs }),
      shard: () => this.storageOpts.shard(),
      shardName: () => this.shardName(),
      tableOfId: (id) => this.tableOfId(id),
      acceptId: isForeignId,
      ensureMigrated: () => this.ensureMigrated(),
      refresh: () => this.reread(),
      fine: () => this.compact && (this.compactFormat ?? 4) === 4 && storageConverted(storedStorageFormat(this.driver)),
      archived: (table) => this.cold.holds(table),
      wrote: (table) => this.topRowid.delete(table),
    });
  }

  // ------------------------------------------------------------------------------------------ schema

  buildsIndexes(): boolean {
    if (!this.indexBuildBudget || storedVersion(this.driver) === this.manifest.version) return false;
    return (this.planned = this.plan()).indexes.length > 0;
  }

  /** What a schema change does, and the indexes it builds itself. */
  private plan(build = true): { plan: MigrationPlan; indexes: IndexBuild[] } {
    const plan = this.planMigration();
    const budget = build && this.indexBuildBudget;
    return { plan, indexes: budget ? this.smallIndexes(plan, budget) : [] };
  }

  /**
   * None when the look at the tables fails, whatever the error: every index is staged, as without a budget, and the shard
   * opens. In a savepoint, which cannot be rolled back if SQLite ended the caller's transaction: that error goes on.
   */
  private smallIndexes(plan: MigrationPlan, budget: IndexBuildBudget): IndexBuild[] {
    let failed: { error: unknown } | undefined;
    try {
      return this.driver.transaction(() => {
        try {
          return smallIndexes(this.driver, plan, this.manifest, this.kinds, budget);
        } catch (error) {
          failed = { error };
          throw error;
        }
      });
    } catch (e) {
      if (!failed || failed.error !== e) throw e;
      return [];
    }
  }

  /** What an older runtime left of an import: its counts are not to be relied on (import-window.ts). */
  private noticeOlder(meta: ReadonlyMap<string, string>, hadBodies: boolean): boolean {
    // (A table that this schema does not have may name files, too.)
    const hasRefs = (t: string) => t === FILES_TABLE || !this.manifest.tables[t] || shapeHasRefs(this.manifest.tables[t].document);
    const left = leftByOlder(meta, { hadBodies, hasRefs });
    if (!left) return false;
    this.driver.transaction(() => importOfOlder((sql, ...p) => this.driver.exec(sql, ...p).rows, Date.now(), left));
    this.storageOpts.onWrite?.();
    return true;
  }

  openImport(): OpenImport | null {
    const rows = this.driver.exec(WINDOW_SQL, ...WINDOW_METAS, BLOBS_KEPT, BLOBS_KEPT).rows;
    const meta = new Map(rows.map((r) => [String(r.key), String(r.value)]));
    const hadBodies = meta.delete(BLOBS_KEPT);
    return this.noticeOlder(meta, hadBodies) ? openImport((sql, ...p) => this.driver.exec(sql, ...p).rows) : openIn(meta);
  }

  migrate(o?: { build?: boolean }): MigrationReport {
    const planned = this.planned;
    this.planned = undefined;
    const snap = readBootSnapshot(this.driver);
    // Before any write: a runtime rolled back under a newer one must not convert (and re-mark) the shard.
    const stored = snap.meta ? storageMarker(snap.meta.get("storage")) : undefined;
    if (this.roots) {
      if (stored !== this.roots.marker || snap.meta?.get("version") !== this.manifest.version)
        throw new Error("Range storage does not match the logical shard and schema");
      this.roots.verify(this.driver, snap.objects);
    } else if (storageAhead(stored)) throw storageTooNew(stored!);
    ensureDdl(this.driver, snap, OWN_DDL);
    if (snap.meta) this.noticeOlder(snap.meta, snap.objects.has(BLOBS_KEPT));
    ensureDdl(this.driver, snap, this.privateSql?.ddl ?? []);
    this.cold.opened(snap.objects);
    const from = snap.meta?.get("version") ?? null;
    if (from === this.manifest.version && !(this.compact && !storageConverted(stored))) {
      // The common wake: nothing to change, everything read from the snapshot (and `_ember_indexes`, when present).
      const staged = snap.objects.has("_ember_indexes") ? this.driver.exec(`SELECT "tbl", "name", "kind", "cursor", "until" FROM "_ember_indexes" ORDER BY "tbl", "name"`).rows : [];
      this.nowMigrated();
      this.staged = new Map(staged.map((r) => [`${r.tbl}\u0000${r.name}`, { cursor: Number(r.cursor), until: Number(r.until) }] as const));
      this.storageOf(snap);
      this.foreign = parseForeignIds(snap.meta?.get(FOREIGN_IDS_META));
      return { changed: false, fromVersion: from, toVersion: this.manifest.version, steps: [], staged: staged.map((r) => ({ table: String(r.tbl), index: String(r.name), kind: String(r.kind) })) };
    }
    let report: MigrationReport;
    if (from === this.manifest.version) {
      report = { changed: false, fromVersion: from, toVersion: this.manifest.version, steps: [], staged: stagedIndexes(this.driver) };
    } else {
      const { plan, indexes } = planned ?? this.plan(o?.build);
      report = applyMigration(this.driver, plan, this.manifest, { kinds: this.kinds, indexes: o?.build === false ? [] : indexes });
    }
    // Also after a schema change: a table skipped before (columns, size, a failed conversion) may convert now.
    if (this.storageBehind() || (this.compact && report.changed)) {
      const converted = this.compactNow();
      if (converted.length) report = { ...report, changed: true, compacted: converted };
    }
    this.nowMigrated();
    this.refreshStaged();
    this.refreshStorage();
    this.refreshForeign();
    return report;
  }

  planMigration(): MigrationPlan {
    const stored = storedStorageFormat(this.driver);
    if (storageAhead(stored)) throw storageTooNew(stored!);
    return planMigration(this.driver, this.manifest, this.kinds, this.planOptions());
  }

  private planOptions(): PlanOptions {
    const allow = this.e2eeAllow;
    const e2eeAllow = allow && allow.version === this.manifest.version ? { ...(allow.migration ? { migration: true } : {}), ...(allow.downgrade ? { downgrade: true } : {}) } : undefined;
    return { compact: this.compact, classic: classicTables(this.driver), shard: this.shardName() ?? this.bornAs ?? null, ...(this.compactFormat ? { compactFormat: this.compactFormat } : {}), ...(e2eeAllow ? { e2eeAllow } : {}) };
  }

  private refreshForeign() {
    const row = missingTableIsEmpty(() => this.driver.exec(`SELECT value FROM "_ember_meta" WHERE key = ?`, FOREIGN_IDS_META).rows)[0];
    this.foreign = parseForeignIds(row?.value);
  }

  /** Converts the classic tables that can be (compactTables); the storage marker once none is left waiting. */
  private compactNow(): string[] {
    const c = compactTables(this.driver, this.manifest, this.kinds);
    if (!c.pending) this.setStorageFormat();
    return c.converted;
  }

  storageBehind(): boolean {
    const stored = storedStorageFormat(this.driver);
    if (this.roots) return stored !== this.roots.marker;
    if (storageAhead(stored)) return true;
    return this.compact && !storageConverted(stored);
  }

  /** Marks the conversion done ("2"); a later marker (storage.ts) already says so and is kept. */
  private setStorageFormat() {
    if (storageConverted(storedStorageFormat(this.driver))) return;
    this.driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('storage', ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, STORAGE_FORMAT_CONVERTED);
  }

  private refreshStorage() {
    // One sqlite_master read for every table (not one per table).
    const snap: BootSnapshot = { objects: new Map(), lower: new Set(), meta: null };
    for (const r of this.driver.exec(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index')`).rows) {
      snap.objects.set(String(r.name), { type: String(r.type), sql: typeof r.sql === "string" ? r.sql : "" });
    }
    this.storageOf(snap);
  }

  private storageOf(snap: BootSnapshot): void {
    this.mirrored = undefined;
    for (const t of this.tables.values()) {
      this.setStorage(t, storageFromSnapshot(snap, t.name));
      if (snap.objects.has(upgradeTables(t.name)[0])) this.mirrored = Math.max(this.mirrored ?? 0, dbIndexesOf(t.manifest).filter((i) => i.sparse).length);
    }
  }

  /** Set while a table has the copy of an upgrade, whose triggers write each of its rows again: the most sparse indexes that such a table has. */
  private mirrored: number | undefined;
  /**
   * What an app may write does not shrink while a table is upgraded: Durable Objects count the rows of the triggers too. A write of the row and
   * k keys is 1 + k rows, and the copy adds at most 1 + 2k (a trigger for each key), each found by a read. A key that a patch takes out of a sparse
   * index is no row for the table, and one for the copy.
   */
  private withMirror(l: Limits): Limits {
    const sparse = this.mirrored;
    return sparse === undefined ? l : { ...l, rowsWritten: l.rowsWritten * (3 + sparse), rowsRead: l.rowsRead + l.rowsWritten * (2 + sparse) };
  }

  /** What a table's storage decides: how it is read, and the keys its rows hold. */
  private setStorage(t: ReturnType<EngineImpl["table"]>, storage: TableStorage): void {
    t.storage = storage;
    t.compact = storage.compact;
    t.v3 = storage.v3;
    t.v4 = storage.v4;
    t.own = storage.own;
    t.alt = storage.alt;
    t.perMs = storage.perMs;
    t.keyIndexes = storedKeys(t.manifest, storage);
    t.keyIndexesOf = keyIndexesByField(t.keyIndexes);
  }

  indexReady(table: string, index: string): boolean {
    return !this.staged.has(`${table}\u0000${index}`);
  }

  backfillStep(limit = 500): BackfillProgress {
    this.ensureMigrated();
    let progress = backfillStep(this.driver, this.manifest, this.kinds, limit, (table) => this.table(table).storage);
    this.refreshStaged();
    // A conversion that waited for this backfill runs once it is done (no new boot needed).
    if (progress.done && this.storageBehind()) {
      const converted = this.compactNow();
      if (converted.length) {
        this.reread();
        progress = { ...progress, compacted: converted };
      }
    }
    return progress;
  }

  readonly upgrade: Engine["upgrade"] = {
    plan: (tables) => {
      if (this.roots) throw new Error("Root ranges cannot upgrade");
      this.ensureMigrated();
      for (const x of tables ?? []) if (!Object.hasOwn(this.manifest.tables, x)) throw new EmberError("BadRequest", `The shard has no table ${JSON.stringify(x)}`);
      return planUpgrade(this.driver, this.manifest, { shard: this.shardName() }, tables);
    },
    queue: (tables) => {
      if (this.compactFormat !== undefined && this.compactFormat !== 4) throw new EmberError("BadRequest", `The app asks for tables of format ${this.compactFormat} (compactFormat), so that an older Ember can still open its shards: take it off to upgrade them`);
      const some = this.upgrade.plan(tables).filter((p) => (tables || p.state === "ready" || p.state === "failed") && p.state !== "current" && p.state !== "skipped");
      if (some.length) this.driver.transaction(() => queueUpgrade(this.driver, some.map((p) => p.table)));
      return some;
    },
    step: (o) => {
      if (this.roots) throw new Error("Root ranges cannot upgrade");
      this.ensureMigrated();
      const p = upgradeStep(this.driver, this.manifest, { ...o, shard: this.shardName(), kinds: this.kinds });
      // A copy that is made, or has the table's name, or is gone: `mirrored` and how the table is stored.
      if (p.switched || p.phase === "queued" || p.done) this.reread();
      return p;
    },
    fail: (note) => failUpgrade(this.driver, note),
    stop: (tables) => this.driver.transaction(() => upgradeStates(this.driver).flatMap((s) => ((s.phase !== "clean" || s.again) && (!tables || tables.includes(s.table)) && stopUpgrade(this.driver, s.table, false) ? [s.table] : []))),
    states: () => upgradeStates(this.driver),
  };

  /**
   * What this object keeps in memory of how tables are stored, after something changed it: also when the caller's transaction, which may be
   * open still, rolls that back. A unit of `_rowid` that the table does not have would write rows where nobody finds them.
   */
  private reread(): void {
    const read = () => {
      this.refreshStaged();
      this.refreshStorage();
      this.refreshForeign();
      this.topRowid.clear();
    };
    read();
    this.driver.ifRolledBack?.(read);
  }

  private refreshStaged() {
    this.staged = new Map(
      missingTableIsEmpty(() => this.driver.exec(`SELECT "tbl", "name", "cursor", "until" FROM "_ember_indexes"`).rows).map(
        (r) => [`${r.tbl}\u0000${r.name}`, { cursor: Number(r.cursor), until: Number(r.until) }] as const,
      ),
    );
  }

  /**
   * `migrated` follows the transaction it was set in: the first call of the engine may be inside one of its caller's (a job, a due
   * batch, an import's call), and if that rolls back, so do the tables that `migrate()` made. The next call migrates again.
   */
  private nowMigrated() {
    this.migrated = true;
    this.driver.ifRolledBack?.(() => (this.migrated = false));
  }

  ensureTables(): boolean {
    if (!this.driver.exec(LACKS_OWN_SQL).rows.length) return false;
    this.driver.transaction(() => ensureDdl(this.driver, readBootSnapshot(this.driver), OWN_DDL));
    return true;
  }

  private ensureMigrated() {
    if (!this.migrated) this.migrate();
  }

  tableOfId(id: string): string | undefined {
    const prefix = idPrefix(id);
    return prefix !== undefined ? this.prefixes.get(prefix) : this.foreign && this.foreignOf(id);
  }

  functionInfo(name: string): FunctionInfo | undefined {
    const f = this.functions.get(name);
    if (!f) return undefined;
    const component = name.startsWith("@") ? this.scopes.scopeOfFunction(name)?.key : undefined;
    // Component functions are never client-callable: the app reaches them through ctx.run* (scope rules).
    const visibility: Visibility = component !== undefined ? "internal" : f.type === "httpAction" ? "public" : f.visibility;
    const info: FunctionInfo = { type: f.type, visibility };
    if (f.type !== "httpAction" && f.sensitive) info.sensitive = true;
    if (f.type !== "httpAction" && gated(f)) info.authorize = true;
    if (f.type !== "httpAction" && f.shard?.fromClaim !== undefined) info.claim = f.shard.fromClaim;
    if (component !== undefined) info.component = component;
    return info;
  }

  /** The scope a function runs in (the app for inline functions and app names). */
  private scopeOf(name: string): Scope {
    if (!name.startsWith("@")) return this.scopes.root;
    const s = this.scopes.scopeOfFunction(name);
    if (!s) throw new EmberError("FunctionNotFound", `Function ${name} not found`);
    return s;
  }

  /** (In a component, a table of the app's is one too: `phys` refuses it.) */
  private isTableFirst(scope: Scope, args: IArguments, most: 2 | 3): boolean {
    return isTableFirst(args, most, (t) => scope.tables.has(t) || this.tables.has(t));
  }
  /** A logical table name of `scope` -> its physical name. */
  private phys(scope: Scope, table: string): string {
    const t = typeof table === "string" ? scope.tables.get(table) : undefined;
    if (!t) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(table)}`);
    return t;
  }

  /** Throws when `table` (physical) is not one of `scope`'s tables. */
  private ownTable(scope: Scope, table: string, id: string) {
    if (!scope.logical.has(table)) {
      throw new EmberError("ValidationError", `Id ${id} belongs to a table outside ${scope.path.length ? `component ${scope.key}` : "the app"} (component tables are isolated)`);
    }
  }

  /** Resolves a nested call (`ctx.runQuery/runMutation`) from `scope`. */
  private resolveCall(scope: Scope, ref: unknown, type: "query" | "mutation"): { name: string; fn: AnyRegisteredFunction } {
    const r = resolveReference(scope.path, ref as AnyFunctionReference);
    const f = checkAccess(this.functions, r);
    if (f.type !== type) throw new EmberError("InvalidFunction", `${r.name} is a ${f.type}, not a ${type}`);
    return { name: r.name, fn: f as AnyRegisteredFunction };
  }

  private componentInfo(scope: Scope) {
    return scope.path.length ? { name: scope.key, config: scope.config } : undefined;
  }

  private table(name: string) {
    const t = this.tables.get(name);
    if (!t) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(name)}`);
    return t;
  }

  private resolve(fn: FnArg, type: "query" | "mutation"): { name: string; fn: AnyRegisteredFunction } {
    if (typeof fn === "object" && fn !== null && "handler" in fn) {
      if (fn.type !== type) throw new EmberError("InvalidFunction", `Expected a ${type}, got a ${fn.type}`);
      return { name: "(inline)", fn };
    }
    const name = getFunctionName(fn as string | AnyFunctionReference);
    const f = this.functions.get(name);
    if (!f) throw new EmberError("FunctionNotFound", `Function ${name} not found`);
    if (f.type !== type) throw new EmberError("InvalidFunction", `${name} is a ${f.type}, not a ${type}`);
    return { name, fn: f };
  }

  private resolveItem(item: MutationBatchItem): { name: string; fn: AnyRegisteredFunction } {
    // (A job stored before its scheduling was refused.)
    if (item.job && isRuntimeFunction(item.name)) throw runtimeFunctionError(item.name);
    return this.resolve(item.name, "mutation");
  }

  /** Per scope: the options validating ids as that scope sees them, and its `ctx.db.sql` cache (built once each). */
  private readonly perScope = new WeakMap<Scope, { validate: ValidateOptions; returns: ValidateOptions; sql: SqlCache }>();
  private scoped(scope: Scope): { validate: ValidateOptions; returns: ValidateOptions; sql: SqlCache } {
    let x = this.perScope.get(scope);
    if (!x) {
      // `isForeignId`: an id whose table number this shard does not know (foreignIds.ts "Unknown numbers").
      const args: ValidateOptions = { tableOfId: (id) => this.scopes.tableOfIdIn(scope, id, this.foreignOf), ...(scope.path.length ? {} : { acceptId: isForeignId }) };
      // (Results and rows of `ctx.db.sql` in the app's scope: a stored id that turned out to be another table's must not stop the read.)
      x = { validate: args, returns: { ...args, ...(args.acceptId ? { tableOfId: anyForeign(args.tableOfId!) } : {}), blobs: "reference" }, sql: new SqlCache(scope.tables.keys()) };
      this.perScope.set(scope, x);
    }
    return x;
  }
  /** Document validation (`checkDoc`) of a component's tables: ids by physical table. No import writes there, so a foreign id is never one of theirs. */
  private readonly componentValidation: ValidateOptions = { tableOfId: (id) => this.tableOfId(id), blobs: "reference" };
  /** Of the app's tables (and the rows of a named target): an id whose table number this shard does not know is accepted (foreignIds.ts "Unknown numbers"). */
  private readonly appValidation: ValidateOptions = { ...this.componentValidation, acceptId: isForeignId };
  /** Of the app's rows that the replication applier writes: only their source can put a wrong id inside them right. */
  private readonly copyValidation: ValidateOptions = { ...this.appValidation, tableOfId: anyForeign((id) => this.tableOfId(id)) };
  private docValidation(table: string, copy: boolean): ValidateOptions {
    return table.includes(TABLE_SEP) ? this.componentValidation : copy ? this.copyValidation : this.appValidation;
  }
  /** Whether `id` can be one of `table` (physical) as `scope` sees it: the table it names, or none that this shard knows. */
  private mayBeOf(scope: Scope, id: string, table: string | undefined): boolean {
    const t = this.tableOfId(id);
    return t === undefined ? table !== undefined && !scope.path.length && isForeignId(id) : t === table;
  }
  /** The tables whose rows another shard sends with their own ids: where a document of an unknown table number would arrive. */
  private replicatedNames: string[] | undefined;

  private checkArgs(name: string, shape: ObjectShape, args: unknown) {
    const scope = this.scopeOf(name);
    const r = validate(shape, args ?? {}, this.scoped(scope).validate);
    if (!r.ok) throw new EmberError("ValidationError", `Invalid arguments for ${name}: ${r.path}: ${r.message}`, { path: r.path, issues: [{ path: r.path, message: r.message }] });
  }

  /** Per `mutation({ e2ee })`: its table's mode, the arguments it seals and their sealed shape (e2ee.ts). */
  private readonly e2eeArgPlans = new WeakMap<object, E2eeArgsPlan>();
  /** The args shape a call of an `e2ee: { table }` mutation is checked against (`e2eeArgsShape`). */
  private e2eeArgs(name: string, fn: AnyRegisteredFunction, args: unknown): ObjectShape {
    let p = this.e2eeArgPlans.get(fn);
    if (!p) {
      const logical = fn.e2ee!.table;
      const table = this.scopeOf(name).tables.get(logical);
      const plan = table === undefined ? undefined : this.tables.get(table)?.e2ee;
      if (!plan) throw new EmberError("InvalidFunction", `${name}: e2ee.table ${logical} is not a table declared with .e2ee()`);
      const problem = e2eeFunctionProblem(fn.args, plan.manifest, fn.e2ee!.middlewareArgs, fn.e2ee!.id);
      if (problem) throw new EmberError("InvalidFunction", `${name}: e2ee: ${problem}`);
      this.e2eeArgPlans.set(fn, (p = e2eeArgsPlan(fn.args, plan)));
    }
    return e2eeArgsShape(name, p, args);
  }

  private checkReturns(name: string, shape: Shape | undefined, value: unknown) {
    if (!shape) return;
    const scope = this.scopeOf(name);
    const r = validate(shape, value, this.scoped(scope).returns);
    if (!r.ok) throw new EmberError("ValidationError", `Invalid return value of ${name}: ${r.path}: ${r.message}`, { path: r.path });
  }

  // ------------------------------------------------------------------------------------------ transactions

  /** The limits a top-level call of `fn` runs with: the project's, then the function's own (`query({ limits })`). */
  private limitsOf(fn: AnyRegisteredFunction): Limits {
    // A replicated group arrives whole, in one transaction: what bounds it is the cap its source refuses commits above.
    if (isGroupApplier(fn)) return (this.applierLimits ??= uncounted(this.limits));
    if (!fn.limits) return this.limits;
    let l = this.fnLimits.get(fn);
    if (!l) this.fnLimits.set(fn, (l = Object.freeze({ ...this.limits, ...fn.limits })));
    return l;
  }
  /** `ctx.sql` statements already checked (`privateSqlRefusal`), oldest first. */
  private readonly refusals = new Map<string, { name: string | undefined }>();
  private tableNames: string[] | undefined;
  private applierLimits: Limits | undefined;
  /** `limitsOf` per function (merged once, not per call). */
  private readonly fnLimits = new WeakMap<AnyRegisteredFunction, Limits>();

  /** `filter` as SQLite decides it on rows of `t` (pushdown.ts), or undefined (JS decides every row). */
  private pushed(t: TableRuntime, filter: FilterExpr): PushedFilter | undefined {
    const hit = this.pushedFilters.get(filter);
    if (hit && hit.t === t) return hit.pushed;
    const pushed = pushFilter(t.layout, filter, !this.textTruncates);
    this.pushedFilters.set(filter, { t, pushed });
    return pushed;
  }

  /**
   * One transaction's counters, shared by the nested calls it makes (they spend the outer call's budget). `of`: a
   * second budget of the same transaction (`MutationState.appTx`), which shares its documents and bodies.
   */
  private tx(readSet: ReadSet | null, limits: Limits = this.limits, of?: { rows: Map<string, SqlRow> | undefined; blobs: BlobTx; rangeSql: RangeSql | undefined }) {
    const { driver } = this;
    const usage = newUsage(limits);
    const exec = (sql: string, ...params: SqlValue[]): SqlRow[] => {
      alive(tx);
      const r = driver.exec(sql, ...params);
      usage.rowsRead += r.rowsRead;
      usage.rowsWritten += r.rowsWritten;
      if (usage.rowsRead > limits.rowsRead) throw new EmberError("TooManyReads", `Too many rows read in one transaction (limit ${limits.rowsRead})`);
      if (usage.rowsWritten > limits.rowsWritten) throw new EmberError("TooManyWrites", `Too many rows written in one transaction (limit ${limits.rowsWritten})`);
      return r.rows;
    };
    // The driver's array rows (`SqlDriver.execRaw`), counted exactly as `exec`: a query's scans and `db.get` use it.
    const execRaw = driver.execRaw
      ? (sql: string, ...params: SqlValue[]): SqlValue[][] => {
          alive(tx);
          const r = driver.execRaw!(sql, ...params);
          usage.rowsRead += r.rowsRead;
          usage.rowsWritten += r.rowsWritten;
          if (usage.rowsRead > limits.rowsRead) throw new EmberError("TooManyReads", `Too many rows read in one transaction (limit ${limits.rowsRead})`);
          if (usage.rowsWritten > limits.rowsWritten) throw new EmberError("TooManyWrites", `Too many rows written in one transaction (limit ${limits.rowsWritten})`);
          return r.rows;
        }
      : undefined;
    /** Documents handed to the engine (by id, a scan, a search): counted against `documentsRead`. */
    const docs = (n: number) => {
      usage.documentsRead += n;
      if (usage.documentsRead > limits.documentsRead) {
        throw new EmberError("TooManyDocumentsRead", `Too many documents read in one transaction (limit ${limits.documentsRead})`);
      }
    };
    // A mutation's documents as last read (by id or a small scan), until it writes them: a read-modify-write reads
    // its document once. Queries keep none (they never write).
    const rows: Map<string, SqlRow> | undefined = of ? of.rows : readSet ? undefined : new Map();
    // `ctx.meta`: one per transaction, shared by the nested calls and triggers that spend its budget.
    const meta: QueryMeta = { getTransactionMetrics: () => transactionMetrics(usage) };
    // `ended`: the top-level function's name, once it is over. Shared by every ctx of the transaction (nested calls, triggers):
    // they are synchronous too, so none of them runs late while it is still open.
    const rangeSql = of ? of.rangeSql : this.rangeEngine ? new RangeSql(this.roots?.access?.()) : undefined;
    const tx = { exec, execRaw, docs, readSet, rows, usage, limits, meta, rangeSql, ended: null as string | null, cold: undefined as ColdRun | undefined, unwatched: false, writesRetained: false, shardOnly: false, numbers: undefined as Set<number> | undefined, blobs: of ? of.blobs : newBlobTx() };
    return tx;
  }

  private reader(tx: TxState, touched?: Set<string>, scope: Scope = this.scopes.root, profile?: QueryProfile) {
    const cache = tx.rows;
    // A mutation may write the references of the documents it has read (blobs.ts), so it notes each one it decodes.
    const saw = (t: ReturnType<EngineImpl["table"]>, doc: Doc): Doc => {
      if (cache && t.blobs) noteBodies(tx.blobs.read, t.blobs, doc, t.e2ee && ((path) => bodyAt(doc, path, t.e2ee!.bodies)));
      return doc;
    };
    const readable = (name: string): TableRuntime => {
      const t = this.table(name);
      return cache && t.blobs ? { ...t, decode: (row) => saw(t, t.decode(row)) } : t;
    };
    const getRaw = (id: string): { t: ReturnType<EngineImpl["table"]>; row: SqlRow; doc: Doc } | null => {
      const table = this.tableOfId(id);
      if (!table) return null;
      this.ownTable(scope, table, id);
      const t = this.table(table);
      tx.rangeSql?.access?.read(tx, table, id);
      const cached = cache?.get(id);
      // A cached row's bytes are never handed out: the document gets its own copies.
      if (cached) {
        tx.docs(1);
        readBytes(tx.usage, rowBytes(cached, t.layout.dataColumns));
        return { t, row: cached, doc: saw(t, t.decode(cloneBytes(cached, t.layout.bytesColumns))) };
      }
      // A query keeps no rows (it never writes): only the columns its document needs. A mutation also reads
      // `_rowid` (it writes by it); index keys are compared from the documents (`keyChanged`), not read.
      const row = selectById(tx.exec, table, t.storage, id, cache ? t.rowColumnsSql : t.dataColumnsSql);
      if (!row) return null;
      tx.docs(1);
      readBytes(tx.usage, rowBytes(row, t.layout.dataColumns));
      if (cache) remember(cache, id, cloneBytes(row, t.layout.bytesColumns));
      return { t, row, doc: saw(t, t.decode(row)) };
    };
    // A projection's table is empty in every shard but one, where a page of it would read as "no tenant".
    const here = (table: string): string => {
      const me = this.shardName();
      if (me && me !== REPLICATED_SOURCE && this.tables.get(table)?.manifest.projection) throw new EmberError("WrongShard", `${table} has rows in ${REPLICATED_SOURCE} only, not in ${me}: read it in a query that runs there`, { table, source: REPLICATED_SOURCE, shard: me });
      return table;
    };
    /**
     * The table number of an id was asked about: another row can tell the shard its table (`FOREIGN_NUMBERS`). Also when the shard knows it by
     * now: a client that comes back with the answer from before learns by this read that it is another one. Once for each number and run.
     */
    const watchNumber = (id: string): void => {
      const number = tx.unwatched || (!tx.readSet && !touched) || !(this.replicatedNames ??= replicatedTablesOf(this.manifest)).length ? undefined : convexTableNumber(id);
      if (number === undefined || tx.numbers?.has(number)) return;
      (tx.numbers ??= new Set()).add(number);
      touched?.add(FOREIGN_NUMBERS);
      tx.readSet?.push({ table: FOREIGN_NUMBERS, index: "by_id", ...pointRange([String(number)]), kind: "db" });
    };
    /**
     * An id whose table number this shard does not know: no document here has it (foreignIds.ts), and the only ones that
     * may arrive without a new epoch are copies. A point read in each replicated table, so the copy's arrival runs the
     * query again, and one of the number.
     */
    const watchUnknown = (id: string): void => {
      if (tx.unwatched || (!tx.readSet && !touched) || convexTableNumber(id) === undefined) return;
      for (const table of (this.replicatedNames ??= replicatedTablesOf(this.manifest))) {
        touched?.add(table);
        tx.readSet?.push({ table, index: "by_id", ...pointRange([id]), kind: "db" });
      }
      watchNumber(id);
    };
    const getById = (id: string): Doc | null => {
      alive(tx); // a mutation's row cache answers without SQL, also for a `by_id` query built before the end
      if (typeof id !== "string") throw new EmberError("ValidationError", "db.get() needs an id string");
      const table = this.tableOfId(id);
      if (!table) {
        watchUnknown(id);
        return null;
      }
      here(table);
      this.ownTable(scope, table, id);
      touched?.add(table);
      if (tx.readSet) {
        // [key, key ++ 0x00): `docKey({ _id: id }, ["_id"])` and its successor, from one encoding.
        const { lo, hi } = pointRange([id]);
        tx.readSet.push({ table, index: "by_id", lo, hi, kind: "db" });
      }
      // A query keeps no rows: its document straight from the driver's array row, when it has them.
      const raw = cache ? undefined : tx.execRaw;
      if (raw) {
        const t = this.table(table);
        tx.rangeSql?.access?.read(tx, table, id);
        const vals = selectById(raw, table, t.storage, id, t.dataColumnsSql);
        if (!vals) return absent(table, id);
        tx.docs(1);
        let n = 0;
        for (let i = 0; i < vals.length; i++) n += sqlValueBytes(vals[i]);
        readBytes(tx.usage, n);
        return decodeValues(t.layout, vals, 0);
      }
      return getRaw(id)?.doc ?? absent(table, id);
    };
    /** No row has this id. Nobody may take one that went to the archive for a deleted one. */
    const absent = (table: string, id: string): Doc | null => {
      if (!this.cold.archived(id, tx.exec)) return null;
      if (!tx.cold) throw notHere(table, id);
      const found = tx.cold.document(coldDeps, id);
      if (!found) return null;
      tx.docs(1);
      readBytes(tx.usage, found.size);
      return found.doc;
    };
    const notHere = (table: string, id: string) => new EmberError("ArchivedDocument", `${id} is in the archive of its shard (.retain()): a query reads it, a mutation or a projection does not`, { table, id });
    const scan: QueryEnv["scan"] = (t, index, lo, hi, asc, limit, filter) => {
      tx.rangeSql?.access?.refuse("scan");
      // A query keeps no rows (it never writes): only the columns its documents need, read as arrays when the driver
      // can. The `.filter()` goes to SQLite where it can be decided there exactly (pushdown.ts): the same rows.
      const pushed = filter && this.filterPushdown ? this.pushed(t, filter) : undefined;
      const rows = sqlScan(tx.exec, t, index, lo, hi, asc, limit, cache ? "row" : true, { raw: cache ? undefined : tx.execRaw, filter: pushed });
      tx.docs(rows.length);
      // Raw rows, decoded again on use: the handler may mutate the documents it got.
      if (cache && rows.length <= CACHED_SCAN_ROWS) for (const r of rows) if (r.row) remember(cache, String(r.row._id), cloneBytes(r.row, t.layout.bytesColumns));
      return rows;
    };
    const coldDeps = { store: this.cold, exec: tx.exec, docs: tx.docs, scan };
    const env: QueryEnv = {
      scan,
      archive: (t, index, eqs, asc, start) => {
        if (!this.cold.hasTables()) return undefined;
        if (tx.cold) return tx.cold.source(coldDeps, t, index, eqs, asc, start);
        const parent = withinValue(t, index, eqs);
        // Its rows are not here, and what adds them up would store a total without them.
        if (parent !== undefined && this.cold.archived(parent, tx.exec)) throw notHere(t.manifest.within!.table, parent);
        return undefined;
      },
      pluginQuery: (kind, t, spec, arg, limit) => {
        tx.rangeSql?.access?.refuse("scan");
        // The bytes of the documents the kind returns (the rows it decoded and dropped are not).
        const sizes = new Map<Doc, number>();
        const columns = t.layout.dataColumns;
        const out = sqlPluginQuery(tx.exec, kind, t, spec, arg, limit, (row, doc) => sizes.set(doc, rowBytes(row, columns)));
        tx.docs(out.docs.length);
        let n = 0;
        for (const d of out.docs) n += sizes.get(d) ?? 0;
        readBytes(tx.usage, n);
        return out;
      },
      // `bytesRead`: the rows a scan keeps (`QueryEnv.usage`).
      usage: tx.usage,
      readSet: tx.readSet,
      table: readable,
      isStaged: (table, index) => this.staged.has(`${table}\u0000${index}`),
      kinds: this.kinds,
      getById,
      ...(profile ? { profile } : {}),
    };
    const scoped = this.scoped(scope);
    const { usage } = tx;
    const named = (args: IArguments, most: 2 | 3) => this.isTableFirst(scope, args, most);
    const idIn = (op: string, args: IArguments, most: 2 | 3) => idOfTable(op, args, most, (t) => this.phys(scope, t), (id, t) => this.mayBeOf(scope, id, this.phys(scope, t)));
    const db = {
      // `databaseQueries`: each `get`, each `query(...)` and each `sql` statement the function asks for.
      // `get(id)` or `get(table, id)`, as Convex tells them apart (table-first.ts).
      get(id: string): Doc | null {
        usage.databaseQueries++;
        if (!named(arguments, 2)) return getById(id);
        // It throws for an id of another table, which the function may catch.
        if (typeof arguments[1] === "string") watchNumber(arguments[1]);
        return getById(idIn("get", arguments, 2));
      },
      query: (logical: string) => {
        alive(tx);
        usage.databaseQueries++;
        const table = here(this.phys(scope, logical));
        touched?.add(table);
        return QueryImpl.of(env, readable(table));
      },
      // An id of an unknown table number is given back, as Convex gives back the id of a document that is not there.
      normalizeId: (table: string, id: string) => {
        if (typeof table !== "string" || typeof id !== "string") return null;
        watchNumber(id);
        if (!scope.tables.has(table) || !this.mayBeOf(scope, id, scope.tables.get(table))) return null;
        if (this.tableOfId(id) === undefined) watchUnknown(id);
        return id;
      },
      aggregate: (logical: string, name: string) => {
        alive(tx);
        tx.rangeSql?.access?.refuse("aggregate");
        const table = this.phys(scope, logical);
        const t = this.table(table);
        const spec = t.aggregates.find((a) => a.name === name);
        if (!spec) throw new EmberError("QueryError", `Aggregate ${table}.${name} not found`);
        if (this.staged.has(`${table}\u0000${name}`)) {
          throw new EmberError("IndexNotReady", `Aggregate ${table}.${name} is still backfilling and cannot be read yet`);
        }
        touched?.add(aggregateTable(table, name));
        return aggregateReader({ exec: tx.exec, readSet: tx.readSet, table, spec, document: t.manifest.document, stored: (field, x) => this.storedValue(tx.exec, t, field, x) });
      },
      /**
       * How far this shard's copy of a `.replicated()` (or replica) table is. Reactive through the table's rows: a
       * query re-runs when a delivery changes them, or completes the copy (the runtime's `replicasReady`).
       */
      replicaStatus: (logical: string): ReplicaStatus => {
        alive(tx);
        const table = this.phys(scope, logical);
        const t = this.table(here(table));
        if (t.manifest.projection) throw new EmberError("QueryError", `${table} is the table of a projection, which does not say how complete it is: ask ctx.directory.projection in an action`);
        if (!t.manifest.replicated && !t.manifest.replica) throw new EmberError("QueryError", `${table} is not a replicated table`);
        touched?.add(table);
        const { lo, hi } = rangeFor([]);
        tx.readSet?.push({ table, index: "by_creation_time", lo, hi, kind: "db" });
        const me = this.shardName() ?? null;
        if (t.manifest.replicated) {
          if (me === REPLICATED_SOURCE) return { state: "source", seq: 0, updatedAt: null };
          if (me && !receivesReplicated(t.manifest, shardKindOf(me))) return { state: "off", seq: 0, updatedAt: null };
        }
        return readReplicaStatus(tx.exec, t.manifest.replica?.source ?? REPLICATED_SOURCE);
      },
      // Read-only SQL; reactivity is table-level: the full key range of every table it references.
      sql: tx.rangeSql?.reader ?? makeSqlReader(
        (c) => {
          alive(tx);
          if (profile) profile.sql++;
          const { lo, hi } = rangeFor([]);
          for (const logical of c.tables) {
            const table = here(this.phys(scope, logical));
            touched?.add(table);
            tx.readSet?.push({ table, index: "by_creation_time", lo, hi, kind: "db" });
          }
          usage.databaseQueries++;
          const rows = tx.exec(scope.path.length ? scopedSql(c.sql, c.tables, scope) : c.sql, ...c.params);
          let n = 0;
          for (const r of rows) for (const k in r) n += sqlValueBytes(r[k]);
          readBytes(tx.usage, n);
          return rows;
        },
        scoped.sql,
        scoped.returns,
      ),
      /** `readShardRows` (retain.ts). */
      [READ_SHARD]<T>(f: () => T): T {
        const { cold, shardOnly } = tx;
        [tx.cold, tx.shardOnly] = [undefined, true];
        try {
          return syncValue(f()) as T;
        } finally {
          [tx.cold, tx.shardOnly] = [cold, shardOnly];
        }
      },
    };
    return { db, getRaw };
  }

  private writer(
    tx: TxState,
    now: number,
    random: () => number,
    changes: Map<string, RowChange>,
    scope: Scope = this.scopes.root,
    filesExec: Tx["exec"] = tx.exec,
    hooks?: TriggerHooks,
    replica = false,
    atomic: <T>(op: () => T) => T = (op) => op(),
  ) {
    const { db, getRaw: read } = this.reader(tx, undefined, scope);
    // Replica tables (replica.ts) are written only by the replication applier.
    const writable = <T extends { manifest: { replica?: unknown; replicated?: unknown; projection?: unknown }; name: string }>(t: T): T => {
      if (replica) return t;
      if (t.manifest.projection) throw new EmberError("ReadOnlyTable", `${t.name} is the table of a projection: its rows are what map returns in their own shards`);
      if (t.manifest.replica) throw new EmberError("ReadOnlyTable", `${t.name} is a replica table: it is read-only (its source writes it)`);
      // `.replicated()` tables: written in global:main only, copied to the other shards.
      if (t.manifest.replicated) {
        const me = this.shardName() ?? null;
        if (me !== REPLICATED_SOURCE) {
          throw new EmberError(
            "ReadOnlyTable",
            `${t.name} is a replicated table: it is written only in ${REPLICATED_SOURCE} and read-only in ${me ?? "this shard"} (write it from a mutation that runs in ${REPLICATED_SOURCE}, e.g. ctx.onShard("${REPLICATED_SOURCE}") in an action)`,
            { table: t.name, source: REPLICATED_SOURCE, shard: me },
          );
        }
      }
      return t;
    };
    /** Refuses a write of a row that has left, as before it left (`checkRetained`). `within`: the table that a row was to be put in, below it. */
    const notArchived = (id: unknown, within?: string): void => {
      if (typeof id !== "string" || !this.cold.archived(id, tx.exec)) return;
      const what = within === undefined ? `${id} cannot change` : `${within}: nothing can be inserted within ${id}`;
      throw new EmberError("RetainedRowImmutable", `${what}: it is in the archive of its shard (.retain())`, { table: within ?? this.tableOfId(id)!, id: within === undefined ? id : null, root: null });
    };
    const getRaw = (id: string) => {
      const cur = read(id);
      if (cur) writable(cur.t);
      else notArchived(id);
      return cur;
    };
    // Built on first use: only a table with files (or the files API) needs it.
    let fileStore: FileStore | undefined;
    const files = () => (fileStore ??= new FileStore(filesExec, this.storageOpts));
    let blobStore: BlobStore | undefined;
    const blobs = () => (blobStore ??= new BlobStore(filesExec, this.storageOpts, tx.blobs, this.blobBacklog, (s, ...p) => this.driver.exec(s, ...p).rows));
    /** `sealed`: the document has an envelope, so its encrypted fields refer to sealed bodies. */
    const preparedBlobs = (t: ReturnType<EngineImpl["table"]>, value: Record<string, unknown>, sealed: boolean): Record<string, unknown> =>
      t.blobs ? (blobs().prepare(t.blobs, value, now, (n) => wroteBytes(tx.usage, n), sealed ? t.e2ee?.bodies : undefined) as Record<string, unknown>) : value;
    /** The plan of an `.e2ee()` table that has a `v.blob()` among its encrypted fields: their rules (e2ee-bodies.ts). */
    const sealedBodies = (t: ReturnType<EngineImpl["table"]>): E2eeWritePlan | undefined => (t.e2ee?.bodies.size ? t.e2ee : undefined);
    const groups = this.roots?.groups;
    /** File counts, blob bodies and child placement can fail after the row was written. */
    const counted = (t: ReturnType<EngineImpl["table"]>): boolean => t.hasFiles || t.blobs !== undefined || !!(groups && t.manifest.within);
    const maintainers = new Map<string, AggregateMaintainer>();
    const maintainer = (t: ReturnType<EngineImpl["table"]>) => {
      let m = maintainers.get(t.name);
      if (!m) {
        m = new AggregateMaintainer(tx.exec, t.name, t.manifest.document, (spec, key, b, a) => {
          const pseudo = aggregateTable(t.name, spec.name);
          const after = a && aggregateDoc(spec, key, a);
          const before = b && aggregateDoc(spec, key, b);
          const id = (after ?? before)!._id;
          const prev = changes.get(`${pseudo}:${id}`);
          changes.set(`${pseudo}:${id}`, { table: pseudo, id, before: prev ? prev.before : before, after });
        }, (field, x) => this.storedValue(tx.exec, t, field, x));
        maintainers.set(t.name, m);
      }
      return m;
    };
    /**
     * `row`: the row as written (`writtenRow`), kept in the read cache; none: the cached one is dropped. `archived`: it is not deleted, so its files stay named.
     * `given`: the document that was written. Everything here goes by it as it is read from now on, or its next write would take away another key.
     */
    const record = (table: string, id: string, before: Doc | null, given: Doc | null, rowid: number, row?: SqlRow, archived = false) => {
      const after = given && !row ? this.storedDoc(tx.exec, this.table(table), given) : given;
      if (row && tx.rows) remember(tx.rows, id, row);
      else tx.rows?.delete(id);
      const prev = changes.get(id);
      changes.set(id, { table, id, before: prev ? prev.before : before, after });
      // Aggregates move in the same transaction too, except for rows a staged backfill has not reached yet.
      const ta = this.tables.get(table);
      // `.e2ee()`: an index reading an encrypted field sees an encrypted document as no document (it covers documents
      // in clear only), so encrypting one removes it and decrypting one adds it back.
      const e2ee = ta?.e2ee;
      if (ta?.aggregates.length) {
        for (let i = 0; i < ta.aggregates.length; i++) {
          const spec = ta.aggregates[i]!;
          const w = this.staged.get(`${table}\u0000${spec.name}`);
          if (w && rowid > w.cursor && rowid <= w.until) continue;
          if (e2ee?.aggregatesClearOnly[i]) {
            const b = isEncryptedDoc(before) ? null : before;
            const a = isEncryptedDoc(after) ? null : after;
            if (b || a) maintainer(ta).apply(spec, b, a);
          } else maintainer(ta).apply(spec, before, after);
        }
      }
      // External indexes (Vectorize, AI Search): the outbox row is written in this transaction too; rows in a
      // staged backfill window are left to the backfill.
      if (ta?.external.length) {
        for (const x of ta.external) {
          const w = this.staged.get(`${table}\u0000${x.name}`);
          if (w && rowid > w.cursor && rowid <= w.until) continue;
          let b = prev ? prev.before : before;
          let a = after;
          if (x.clearOnly) {
            if (isEncryptedDoc(b)) b = null;
            if (isEncryptedDoc(a)) a = null;
          }
          if (externalChanged(x.fields, b, a)) outboxEnqueue(tx.exec, table, x.name, id);
        }
      }
      // File refcounts move in the same transaction as the document (PLAN §7); an encrypted document's files are its
      // `_e2ee.files` (filesShape: the stored document), so they are counted the same way (invariant §2.2.5).
      const t = ta;
      if (t?.hasFiles && !archived) {
        const deltas = new Map<string, number>();
        if (before) for (const f of collectFiles(t.filesShape, before)) deltas.set(f, (deltas.get(f) ?? 0) - 1);
        if (after) for (const f of collectFiles(t.filesShape, after)) deltas.set(f, (deltas.get(f) ?? 0) + 1);
        files().adjust(deltas, now);
      }
      if (t?.blobs && !archived) blobs().count(table, t.blobs, before, after, now, t.e2ee && ((doc, path) => bodyAt(doc, path, t.e2ee!.bodies)));
      // Triggers see this one write (not the mutation's net change), with their own copies of the documents.
      if (hooks?.has(table)) {
        const oldDoc = before && triggerDoc(before);
        const newDoc = after && triggerDoc(after);
        hooks.enqueue(
          table,
          (oldDoc ? (newDoc ? { id, operation: "update", oldDoc, newDoc } : { id, operation: "delete", oldDoc, newDoc: null }) : { id, operation: "insert", oldDoc: null, newDoc: newDoc! }) as Change,
        );
      }
    };
    /** A write of `table` (undefined: an id of no table, which the write itself refuses) and the triggers it fires. */
    const fire = <T>(table: string | undefined, op: () => T): T => {
      alive(tx);
      if (this.roots?.editing) throw new EmberError("ValidationError", "Reentrant write during range document validation");
      return hooks && table !== undefined && hooks.has(table) ? hooks.write(op) : op();
    };
    /** `e2ee`: the table's `.e2ee()` plan, whose system fields (`_e2ee`, `_bi_*`) a write may set. */
    const checkFields = (value: unknown, current?: Doc, e2ee?: E2eeWritePlan): Record<string, unknown> => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new EmberError("ValidationError", "Expected a document object");
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(value)) {
        if (k.startsWith("_")) {
          if (current && (k === "_id" || k === "_creationTime") && x === current[k]) continue;
          if (!e2ee || !isE2eeSystemField(e2ee, k)) {
            // (`{ ...row, _id: undefined }`: no field, as in Convex.)
            if (x === undefined) continue;
            throw new EmberError("ValidationError", `System field ${k} cannot be written`);
          }
        }
        out[k] = x;
      }
      return out;
    };
    /** The fields as the commit's change keeps them: the handler may change its objects after it wrote them. */
    const ownFields = (fields: Record<string, unknown>): Record<string, unknown> => {
      for (const k in fields) if (typeof fields[k] === "object") fields[k] = handOver(fields[k]);
      return fields;
    };
    type Placement = { token?: number };
    /**
     * `.within()` (groups.ts): the parent is in this shard, and a stored row keeps the one it has. A row whose parent is gone
     * (from before `.within()`, an import, or a parent deleted with `onDelete: "none"`) may be given one that is there.
     * Carry the stored token out of the parent check. Reading the parent id alone is
     * insufficient after deletion of an ancestor.
     */
    const checkParent = (table: string, w: WithinManifest, fields: Record<string, unknown>, before: Doc | undefined, placement?: Placement): void => {
      const parent = fields[w.field];
      // Its row is not decoded: only whether it is there.
      const there = (id: unknown): boolean => {
        if (typeof id !== "string" || this.tableOfId(id) !== w.table) return false;
        if (groups) tx.rangeSql?.access?.read(tx, w.table, id);
        if (tx.rows?.has(id)) return true;
        tx.docs(1);
        return selectById(tx.exec, w.table, this.table(w.table).storage, id, "1") !== undefined;
      };
      if (before) {
        if (parent === before[w.field]) return;
        if (there(before[w.field])) throw new EmberError("ValidationError", `${table}.${w.field} cannot change: the row stays with its parent, ${String(before[w.field])} (.within("${w.table}", "${w.field}"))`, { path: w.field });
      }
      if (groups && placement && typeof parent === "string" && this.tableOfId(parent) === w.table) {
        const access = tx.rangeSql?.access;
        access?.read(tx, w.table, parent);
        tx.docs(1);
        const row = selectById(tx.exec, w.table, CLASSIC_STORAGE, parent, "_token");
        if (row) {
          placement.token = Number(row._token);
          access?.parent(w.table, parent, placement.token);
          return;
        }
      } else if (there(parent)) return;
      notArchived(parent, table);
      throw new EmberError("ParentNotFound", `${table}.${w.field}: ${w.table} has no document ${String(parent)} in this shard (.within("${w.table}", "${w.field}"))`, { table, field: w.field, parent });
    };
    /**
     * `.retain()` (retain.ts): refuses a write to a row whose group is old enough to leave the shard. `fields`: a row as it is
     * stored, or one about to be inserted (`id` undefined). Reads the rows above it, up to the group's root. `placed`: it is put below
     * its parent now.
     */
    const checkRetained = (table: string, id: string | undefined, fields: Record<string, unknown>, placed = false): void => {
      const rule = this.retain.get(table);
      const w = this.manifest.tables[table]!.within;
      if (!rule || (tx.writesRetained && !placed)) return;
      let root: Record<string, unknown> | undefined = w ? undefined : fields;
      let above: unknown;
      if (w) groupRoot(this.manifest, table, fields, (_, parent) => ((above = parent), (root = read(parent)?.doc)));
      // A row above it left before the tables were a group. Nothing is put below an archived row, whoever asks.
      if (!root && typeof above === "string" && this.cold.archived(above, tx.exec)) {
        throw new EmberError("RetainedRowImmutable", `${id === undefined ? `${table}: nothing can be inserted` : `${id} cannot change`}: ${above}, above it, is in the archive of its shard (.retain())`, { table, id: id ?? null, root: above });
      }
      if (tx.writesRetained) return;
      // (`undefined`: a row above is gone, so nothing says when this one goes.)
      if (!root || !rule.old(root, now)) return;
      if (typeof root._id === "string" && this.cold.free(root._id, now, tx.exec)) return;
      const what = id === undefined ? `${table}: nothing can be inserted within ${String(root._id)}` : `${id} cannot change`;
      throw new EmberError("RetainedRowImmutable", `${what}: ${root._id === id ? "it" : String(root._id)} is old enough to leave the shard (.retain() of ${rule.table}: ${rule.spec.by})`, { table, id: id ?? null, root: root._id as string });
    };
    /** The next children of `id` in `c.child`, by its index: read into the row cache, from which each delete takes its own. */
    const childrenIn = (c: WithinManifest & { child: string }, id: string, limit: number): string[] => {
      if (this.staged.has(`${c.child}\u0000${c.index}`)) throw new EmberError("IndexNotReady", `Index ${c.child}.${c.index} is still backfilling, and deleting a ${c.table} document needs it (.within())`);
      const { lo, hi } = rangeFor([id]);
      return sqlScan(tx.exec, this.table(c.child), c.index, lo, hi, true, limit, "row").map((r) => {
        const child = String(r.row!._id);
        tx.rangeSql?.access?.groupPoint(tx, c.child, child);
        if (tx.rows) remember(tx.rows, child, r.row!);
        return child;
      });
    };
    /**
     * Deletes the children of `id`, or refuses. Before the parent goes, so that a child's triggers still find it. Again until
     * a pass finds none: the triggers may have inserted children in a table that was done with.
     */
    const deleteChildren = (id: string, of: ReadonlyArray<WithinManifest & { child: string }>): void => {
      for (let found = true; found; ) {
        found = false;
        for (const c of of) {
          if (c.onDelete === "restrict" && childrenIn(c, id, 1).length) {
            throw new EmberError("ChildrenExist", `${id} cannot be deleted: ${c.child} has documents within it (onDelete: "restrict")`, { table: c.table, id, child: c.child });
          }
        }
        for (const c of of) {
          if (c.onDelete !== "cascade") continue;
          for (let ids; (ids = childrenIn(c, id, CASCADE_BATCH)).length; found = true) for (const child of ids) if (read(child)) deleteOne(child, true);
        }
      }
    };
    /**
     * Checks a document about to be written (`before`: the stored one it replaces); returns its encoded size (`bytesWritten`
     * counts it when it is written).
     */
    const checkDoc = (t: ReturnType<EngineImpl["table"]>, fields: Record<string, unknown>, before?: Doc, placement?: Placement): number => {
      if (t.e2ee) {
        // `.e2ee()` (e2ee.ts): no covered field beside `_e2ee`, the envelope's structure, then the schema. Always run,
        // whatever `schemaValidation` says (invariant §2.2.1).
        const bad = checkE2eeDoc(t.e2ee, fields, this.manifest.schemaValidation ? this.docValidation(t.name, replica) : null);
        if (bad) throw new EmberError("ValidationError", bad.message, { path: bad.path });
      } else if (this.manifest.schemaValidation) {
        const shape = writeShapeOf(t.manifest);
        const r = validate(shape, fields, this.docValidation(t.name, replica));
        if (!r.ok) {
          const note = r.message.includes("no member of the union") ? unionIdNote(shape, fields, r.path, (id) => this.tableOfId(id)) : "";
          throw new EmberError("ValidationError", `Document for ${t.name} is invalid: ${r.path}: ${r.message}${note}`, { path: r.path });
        }
      }
      // After the schema: the field is there, and of the key's type.
      if (t.manifest.shard || t.own) checkPlace(t.name, t.manifest, fields, this.shardName(), before, t.own);
      if (before) checkRetained(t.name, before._id, before);
      if (t.manifest.within) {
        checkParent(t.name, t.manifest.within, fields, before, placement);
        // (A row whose parent was gone may take another.)
        if (!before || before[t.manifest.within.field] !== fields[t.manifest.within.field]) checkRetained(t.name, before?._id, fields, true);
      }
      const size = valueSize(fields);
      if (size > tx.limits.documentSize) {
        throw new EmberError("DocumentTooLarge", `Document for ${t.name} is ${size} bytes (limit ${tx.limits.documentSize})`);
      }
      return size;
    };
    const normalize = (t: ReturnType<EngineImpl["table"]>, id: string, ct: number, fields: Record<string, unknown>): Doc => {
      const doc: Record<string, unknown> = { _id: id, _creationTime: ct };
      for (const f of t.layout.fieldOrder) if (fields[f] !== undefined) doc[f] = fields[f];
      return doc as Doc;
    };
    /**
     * Whether the stored key of `fields` is the key of `before`: true unless one of them is a typed TEXT column whose
     * value may have been written as another string (`storesAsIs`: the key holds what was written, the column what
     * SQLite gave back). On a driver that cuts TEXT at a NUL (`textTruncates`) any such string may be a cut one.
     */
    const textTruncates = this.textTruncates;
    const keyOfBefore = (t: ReturnType<EngineImpl["table"]>, before: Doc, fields: readonly string[]): boolean => {
      for (const f of fields) {
        const x = before[f];
        if (typeof x === "string" && (textTruncates || MAYBE_LOSSY.test(x)) && t.layout.column(f)?.spec.cls === "text") return false;
      }
      return true;
    };
    /**
     * The key a write must set for index `ix` (of the new document): undefined when it is the stored one, null to clear
     * it (a sparse index's document lost one of its fields). `given`: the fields that a patch names (none: all are written). The stored key is `before`'s (it was written from the same
     * document), so it is compared from the documents, without reading the `_k_*` BLOB, except in the rare case
     * `keyOfBefore` refuses (then `stored` reads it).
     */
    const keyChanged = (t: ReturnType<EngineImpl["table"]>, before: Doc, doc: Doc, ix: StoredKey, stored: (column: string) => SqlValue | undefined, given?: readonly string[]): Uint8Array | null | undefined => {
      // A key a staged backfill has not written yet (NULL: every write outside a window sets it) is left to the
      // backfill, which writes every row it reaches. Below, documents with the same key fields mean no write either.
      if (!keyOfBefore(t, before, ix.fields)) {
        const storedKey = stored(ix.column);
        let key = storedKeyOf(ix, doc);
        // A text that the patch does not name keeps the key it was written with, which `before` no longer says: a query by that text finds the row still.
        if (key && given && storedKey instanceof Uint8Array) {
          const was = decodeKey(storedKey);
          key = encodeKey(ix.fields.map((f, i) => (typeof was[i] === "string" && !given.includes(f.split(".")[0]!) ? was[i] : fieldOf(doc, f))));
        }
        // A sparse index's NULL is also "not in the index": the document entering it sets its key.
        if (storedKey == null) return ix.sparse && key ? key : undefined;
        if (key === null) return null;
        return sameSqlValue(storedKey, key) ? undefined : key;
      }
      if (sameKeyFields(before, doc, ix.fields)) return undefined;
      const key = storedKeyOf(ix, doc);
      const was = storedKeyOf(ix, before);
      if (key === null) return was === null ? undefined : null;
      return was !== null && sameSqlValue(was, key) ? undefined : key;
    };
    /** The stored value of `column` of `cur`'s row: from the row read when it has it, else read now. */
    const storedOf = (cur: { t: ReturnType<EngineImpl["table"]>; row: SqlRow }) => (column: string): SqlValue | undefined => {
      if (column in cur.row) return cur.row[column];
      return tx.exec(`SELECT ${q(column)} AS v FROM ${q(cur.t.name)} WHERE "_rowid" = ?`, Number(cur.row._rowid))[0]?.v;
    };
    /** `before` (a rewrite): the stored document; the index keys that stay the same are left out (`keyChanged`). */
    const rowValues = (t: ReturnType<EngineImpl["table"]>, doc: Doc, before?: { doc: Doc; stored: (column: string) => SqlValue | undefined }, token?: number): Array<[string, SqlValue]> => {
      const cols = encodeFields(t.layout, doc);
      const out: Array<[string, SqlValue]> = Object.entries(cols);
      if (this.roots && !before) {
        if (t.manifest.within && token === undefined) throw new Error("Missing parent placement");
        if (token !== undefined) out.unshift(["_token", token]);
        else out.unshift(["_token", groupToken(doc._id)]);
      }
      for (const i of t.keyIndexes) {
        // An insert sets every key column (NULL: a sparse index without the document): the INSERT's columns are fixed.
        const key = before ? keyChanged(t, before.doc, doc, i, before.stored) : storedKeyOf(i, doc);
        if (key !== undefined) out.push([i.column, key]);
      }
      return out;
    };
    /**
     * The row a write leaves, for the read cache only: `base` (the row it rewrote) with `values` set, the bytes columns
     * copied (the document's own arrays stay the handler's). Undefined means "nothing to cache": the transaction keeps
     * no read cache (not built at all then), or a string would not read back the same. Not a general "row written".
     */
    const writtenRow = (t: ReturnType<EngineImpl["table"]>, base: SqlRow | undefined, values: ReadonlyArray<readonly [string, SqlValue]>): SqlRow | undefined => {
      if (!tx.rows) return undefined;
      const row: SqlRow = base ? { ...base } : {};
      const bytes = t.layout.bytesColumns;
      for (const [c, x] of values) {
        if (typeof x === "string" && !storesAsIs(x)) return undefined;
        row[c] = x instanceof Uint8Array && bytes.length && bytes.includes(c) ? new Uint8Array(x) : x; // a copy, also of a Node `Buffer` (its `slice()` shares memory)
      }
      return row;
    };
    /**
     * The INSERT of `values`' first `n` columns. One slot per table is enough: the columns are the same on every insert
     * of a table in a storage format (`encodeFields` gives every column of the layout, absent fields as NULL, then every
     * key index; the layout is fixed per engine), and `returning` goes with the format (compact: no RETURNING).
     */
    const insertSql = (t: ReturnType<EngineImpl["table"]>, values: Array<[string, SqlValue]>, n: number, returning: boolean): string => {
      const c = t.insert;
      if (c && c.storage === t.storage && c.returning === returning && c.columns === n) return c.sql;
      let cols = "";
      let marks = "";
      for (let i = 0; i < n; i++) {
        cols += (i ? ", " : "") + q(values[i]![0]);
        marks += i ? ", ?" : "?";
      }
      const sql = `INSERT INTO ${q(t.name)} (${cols}) VALUES (${marks})${returning ? ` RETURNING "_rowid"` : ""}`;
      t.insert = { storage: t.storage, returning, columns: n, sql };
      return sql;
    };
    /** Inserts the row (its first `CHUNK` columns; `update` writes the rest): the `_rowid` when `returning`. */
    const insertRow = (t: ReturnType<EngineImpl["table"]>, values: Array<[string, SqlValue]>, returning: boolean): number | undefined => {
      const n = Math.min(values.length, CHUNK);
      const params = new Array<SqlValue>(n);
      for (let i = 0; i < n; i++) params[i] = values[i]![1];
      const rows = tx.exec(insertSql(t, values, n, returning), ...params);
      return returning ? Number(rows[0]!._rowid) : undefined;
    };
    // DO SQLite allows 100 bound parameters per statement: write wide rows in chunks.
    const CHUNK = 90;
    const update = (table: string, rowid: number, values: Array<[string, SqlValue]>) => {
      for (let i = 0; i < values.length; i += CHUNK) {
        const part = values.slice(i, i + CHUNK);
        tx.exec(`UPDATE ${q(table)} SET ${part.map(([c]) => `${q(c)} = ?`).join(", ")} WHERE "_rowid" = ?`, ...part.map(([, x]) => x), rowid);
      }
    };
    /**
     * The row values a patch of `keys` can change: the typed columns of those fields, `_json` when one of them is
     * (or was, or becomes) in it, and the keys of the indexes that read them; never `by_creation_time` (its fields are
     * system fields). Every other value is what the stored row already holds (it was written from the same document),
     * so the row's changed values are the ones `rowValues` would give. `_json` is recomputed whole whenever the
     * document has fields outside the schema (`normalize` drops them, as a full rewrite does).
     */
    const patchValues = (t: ReturnType<EngineImpl["table"]>, before: Doc, doc: Doc, keys: readonly string[], stored: (column: string) => SqlValue | undefined): Array<[string, SqlValue]> => {
      const out: Array<[string, SqlValue]> = [];
      let json = false;
      const indexes = new Set<number>();
      for (const k of keys) {
        const c = t.layout.column(k);
        if (c) {
          const sv = toSqlValue(c.spec.cls, doc[k]);
          if (sv === ESCAPE) {
            json = true;
            out.push([k, null]);
          } else out.push([k, sv]);
          if (!json && toSqlValue(c.spec.cls, before[k]) === ESCAPE) json = true;
          // The stored `_json` holds the field beside its column (a column added after the row was written: migrate.ts
          // `addColumn` moves nothing): rewritten, or the decoder, which reads `_json` first, keeps the old value.
          if (!json && jsonHolds(stored("_json"), k)) json = true;
        } else json = true;
        for (const i of t.keyIndexesOf.get(k) ?? []) indexes.add(i);
      }
      if (!json) for (const k in before) if (k !== "_id" && k !== "_creationTime" && !t.fieldSet.has(k)) json = true;
      if (json) out.push(["_json", encodeJsonOnly(t.layout, doc)]);
      for (const i of indexes) {
        const ix = t.keyIndexes[i]!;
        const key = keyChanged(t, before, doc, ix, stored, keys);
        if (key !== undefined) out.push([ix.column, key]);
      }
      return out;
    };
    // Retoken within the same savepoint as the parent's field and its index keys.
    const moveGroup = (placement: Placement | undefined, table: string, id: string, changed: Array<[string, SqlValue]>) => {
      if (placement?.token === undefined) return;
      changed.push(["_token", placement.token]);
      groups!.place(tx, table, id, placement.token);
    };
    /** `patch` of a document already read (`db.increment` reuses its own read). */
    const patchRaw = (cur: NonNullable<ReturnType<typeof getRaw>>, id: string, value: unknown): void => {
      const before = cur.doc;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new EmberError("ValidationError", "Expected a document object");
      // The stored fields, then the patch merged in (`checkFields`' checks, in its order: one copy, not three).
      const fields: Record<string, unknown> = {};
      for (const k of Object.keys(before)) {
        if (k === "_id" || k === "_creationTime") continue;
        if (k === "__proto__") Object.defineProperty(fields, k, { value: before[k], enumerable: true, writable: true, configurable: true });
        else fields[k] = before[k];
      }
      // The keys the merge walks: what it can change is exactly these.
      const keys: string[] = [];
      let patch = value as Record<string, unknown>;
      const sealed = sealedBodies(cur.t);
      if (sealed) keptBodies(sealed, (patch = { ...patch }), before);
      const plan = cur.t.blobs === "here" ? undefined : cur.t.blobs;
      const bodies: Record<string, unknown> = {};
      for (const k of Object.keys(patch)) {
        const x = patch[k];
        if (k.startsWith("_")) {
          if ((k === "_id" || k === "_creationTime") && x === before[k]) continue;
          const e2ee = cur.t.e2ee;
          if (!e2ee || !isE2eeSystemField(e2ee, k)) {
            if (x === undefined) continue;
            throw new EmberError("ValidationError", `System field ${k} cannot be written`);
          }
          // Decrypting is a `replace` (the whole document in clear, written on purpose), never a patch that drops
          // `_e2ee` and lets fields in clear in (docs/design/e2ee.md §4.2).
          if (k === E2EE_FIELD && x === undefined && isEncryptedDoc(before)) {
            throw new EmberError("ValidationError", `e2ee: a patch cannot remove _e2ee from ${cur.t.name} documents (use replace with the whole document in clear)`, { path: E2EE_FIELD });
          }
          keys.push(k);
          if (x === undefined) delete fields[k];
          else fields[k] = handOver(x);
          continue;
        }
        // Never "__proto__" here (it starts with "_", refused above): `fields[k] = x` sets an own field.
        keys.push(k);
        if (x === undefined) delete fields[k];
        else if (plan?.fields.has(k)) bodies[k] = x;
        else fields[k] = handOver(x);
      }
      // (A body is not copied by `handOver`: only its reference stays in the document.)
      if (plan) Object.assign(fields, ownFields(preparedBlobs(cur.t, bodies, isEncryptedDoc(fields))));
      const placement: Placement | undefined = groups && cur.t.manifest.within ? {} : undefined;
      const size = checkDoc(cur.t, fields, before, placement);
      if (cur.t.e2ee) checkBodies(cur.t.e2ee, before._id, before, patch, fields, tx.blobs.read);
      const doc = normalize(cur.t, before._id, before._creationTime, fields);
      const changed = changedValues(cur.row, patchValues(cur.t, before, doc, keys, storedOf(cur)));
      // Nothing changed: no write, no change (no version, change-log row, fan-out or trigger).
      if (!changed.length) return;
      wroteDocument(tx.usage, size);
      if (placement) moveGroup(placement, cur.t.name, id, changed);
      update(cur.t.name, Number(cur.row._rowid), changed);
      record(cur.t.name, id, before, doc, Number(cur.row._rowid), writtenRow(cur.t, cur.row, changed));
    };
    /**
     * `insert(table, doc, { id })`: checks an id the caller generated and returns its `_creationTime` in µs (the id's
     * timestamp: compact storage keys the row by it, `makeIdMicros`). The caller picks `_creationTime` within a window:
     * refused are another table's (or a malformed) id, one more than `MAX_ID_SKEW_MS` ahead of the shard's clock (it
     * would push every later creation time of the table forward), one more than `maxIdAgeMs` behind it, and an id or a
     * row slot already taken. Never overwrites: a taken id is `DocumentExists` (which tells the caller that id, or that
     * µs slot of the table, is in use: an existence answer only for an id it already holds).
     */
    const ownId = (t: ReturnType<EngineImpl["table"]>, id: unknown, options: InsertOptions): number => {
      if (typeof options !== "object" || options === null || Object.keys(options).some((k) => k !== "id")) throw new EmberError("ValidationError", "insert(): options are { id }");
      if (typeof id !== "string" || this.tableOfId(id) !== t.name || idPrefix(id) !== t.manifest.idPrefix) {
        throw new EmberError("ValidationError", `insert(): ${typeof id === "string" ? JSON.stringify(id) : "id"} is not an id of ${t.name} (<${t.manifest.idPrefix}>_<ULID>)`, { table: t.name });
      }
      const micros = idMicros(id);
      if (micros === undefined) throw new EmberError("ValidationError", `insert(): ${id} does not carry a microsecond timestamp (generate it with makeIdMicros)`, { table: t.name });
      const window = suppliedIdOutOfWindow(micros, now, this.maxIdAgeMs);
      if (window) throw new EmberError("ValidationError", `insert(): ${id} ${window}`, { table: t.name });
      idFree(t, id, micros);
      return micros;
    };
    /**
     * The id, or (compact storage) its µs slot, is free. An exact id that exists is `DocumentExists { table, id }`;
     * ANOTHER id in the same µs slot is `DocumentExists { table, id, slot: true }`: the caller's id was never written,
     * so a client that generated it may take a fresh one (a restored offline mutation, `@freecorps/ember-e2ee/offline`),
     * while the exact id is never retried (at-most-once, even after a restart whose dedup window expired).
     */
    const idFree = (t: ReturnType<EngineImpl["table"]>, id: string, micros: number): void => {
      if (read(id) !== null || this.cold.archived(id, tx.exec)) throw new EmberError("DocumentExists", `insert(): ${id} already exists in ${t.name}`, { table: t.name, id });
      if (t.storage.compact && tx.exec(`SELECT 1 AS x FROM ${q(t.name)} WHERE "_rowid" BETWEEN ? AND ? LIMIT 1`, ...slotOf(t.storage, micros)).length > 0) {
        throw new EmberError("DocumentExists", `insert(): another document of ${t.name} holds the µs of ${id} (compact storage keeps one per µs)`, { table: t.name, id, slot: true });
      }
    };
    const replaceRaw = (cur: NonNullable<ReturnType<typeof getRaw>>, id: string, value: unknown): void => {
      const all = checkFields(value, cur.doc, cur.t.e2ee);
      const sealed = sealedBodies(cur.t);
      const kept = sealed && keptBodies(sealed, all, cur.doc);
      const given = Object.fromEntries(Object.entries(all).filter(([, x]) => x !== undefined));
      const written = preparedBlobs(cur.t, given, isEncryptedDoc(given));
      const fields = ownFields(kept ? { ...written, ...kept } : written);
      const placement: Placement | undefined = groups && cur.t.manifest.within ? {} : undefined;
      const size = checkDoc(cur.t, fields, cur.doc, placement);
      if (cur.t.e2ee) checkBodies(cur.t.e2ee, cur.doc._id, cur.doc, all, fields, tx.blobs.read);
      const doc = normalize(cur.t, cur.doc._id, cur.doc._creationTime, fields);
      const changed = changedValues(cur.row, rowValues(cur.t, doc, { doc: cur.doc, stored: storedOf(cur) }));
      if (!changed.length) return;
      wroteDocument(tx.usage, size);
      if (placement) moveGroup(placement, cur.t.name, id, changed);
      update(cur.t.name, Number(cur.row._rowid), changed);
      record(cur.t.name, id, cur.doc, doc, Number(cur.row._rowid), writtenRow(cur.t, cur.row, changed));
    };
    const named = (args: IArguments, most: 2 | 3) => this.isTableFirst(scope, args, most);
    const idIn = (op: string, args: IArguments, most: 2 | 3) => idOfTable(op, args, most, (t) => this.phys(scope, t), (id, t) => this.mayBeOf(scope, id, this.phys(scope, t)));
    const patchOne = (id: string, value: unknown): void => fire(typeof id === "string" ? this.tableOfId(id) : undefined, () => {
      const cur = getRaw(id);
      if (!cur) throw new EmberError("NotFound", `Document ${id} not found`);
      if (this.roots) this.roots.edit(() => patchRaw(cur, id, value), counted(cur.t) ? atomic : undefined);
      else if (counted(cur.t)) atomic(() => patchRaw(cur, id, value));
      else patchRaw(cur, id, value);
    });
    const replaceOne = (id: string, value: unknown): void => fire(typeof id === "string" ? this.tableOfId(id) : undefined, () => {
      const cur = getRaw(id);
      if (!cur) throw new EmberError("NotFound", `Document ${id} not found`);
      if (this.roots) this.roots.edit(() => replaceRaw(cur, id, value), counted(cur.t) ? atomic : undefined);
      else if (counted(cur.t)) atomic(() => replaceRaw(cur, id, value));
      else replaceRaw(cur, id, value);
    });
    /** `below`: a row above it is being deleted, and was asked whether its group may change. */
    const deleteOne = (id: string, below = false): void => fire(typeof id === "string" ? this.tableOfId(id) : undefined, () => {
      let cur = getRaw(id);
      if (!cur) throw new EmberError("NotFound", `Document ${id} not found`);
      const remove = ({ t, row, doc }: NonNullable<typeof cur>): void => {
        wroteDocument(tx.usage, 0);
        tx.exec(`DELETE FROM ${q(t.name)} WHERE "_rowid" = ?`, Number(row._rowid));
        if (t.manifest.within) groups?.remove(tx, t.name, id);
        record(t.name, id, doc, null, Number(row._rowid));
      };
      if (!below) checkRetained(cur.t.name, id, cur.doc);
      const children = this.children.get(cur.t.name);
      if (!children) return groups && cur.t.manifest.within ? atomic(() => remove(cur!)) : remove(cur);
      // All or none, also when the handler catches the refusal of one of them.
      atomic(() => {
        deleteChildren(id, children);
        // Their triggers may have changed the parent, or deleted it.
        if ((cur = getRaw(id))) remove(cur);
      });
    });
    const write = {
      ...db,
      /** `writeRetained` (retain.ts). Of the transaction, so that the triggers and nested calls of `f` may too. */
      [WRITE_RETAINED]<T>(f: () => T): T {
        const was = tx.writesRetained;
        tx.writesRetained = true;
        try {
          return syncValue(f()) as T;
        } finally {
          tx.writesRetained = was;
        }
      },
      [TAKE_OUT]: ({ table, row, doc }: GroupRow): void => {
        tx.exec(`DELETE FROM ${q(table)} WHERE "_rowid" = ?`, Number(row._rowid));
        record(table, doc._id, doc, null, Number(row._rowid), undefined, true);
      },
      [PUT_BACK]: ({ table, doc: was }: ColdLine): boolean => {
        const t = this.table(table);
        const { storage } = t;
        // (The schema may name another shard key since: the index keys leave out the one that this row has not.)
        if (storage.own) checkPlace(table, {}, was, this.shardName(), undefined, storage.own);
        let doc = was;
        let at: number | undefined;
        if (storage.compact) {
          // Its place is its time's. The table may have been stored anew since, with other places: then the next one that is free, as an import gives.
          at = rowidOf(storage, was._creationTime);
          while (tx.exec(`SELECT 1 AS x FROM ${q(table)} WHERE "_rowid" = ?`, at).length) at++;
          const time = timeOf(storage, at);
          if (time !== was._creationTime) {
            doc = { ...was, _creationTime: time };
            movedAgain(this.driver, table, was._id, was._creationTime, time);
          }
          if (rowidOfId(storage, was._id) !== at && !storage.legacy) throw new EmberError("DocumentExists", `${was._id} cannot come back: ${table} has no place for it any more`, { table, id: was._id });
        }
        const own: Array<[string, SqlValue]> = at === undefined ? [] : [["_rowid", at], ...(rowidOfId(storage, doc._id) === at ? [] : [["_legacy", 1] as [string, SqlValue]])];
        const values: Array<[string, SqlValue]> = [["_id", doc._id], ["_creationTime", doc._creationTime], ...rowValues(t, doc)];
        // (Not `insertRow`, whose statement is that of new rows.)
        const all = [...own, ...values];
        const first = all.slice(0, CHUNK);
        const rowid = Number(tx.exec(`INSERT INTO ${q(table)} (${first.map(([c]) => q(c)).join(", ")}) VALUES (${first.map(() => "?").join(", ")}) RETURNING "_rowid"`, ...first.map(([, x]) => x))[0]!._rowid);
        if (all.length > CHUNK) update(table, rowid, all.slice(CHUNK));
        if (at !== undefined) this.placed(table, at);
        record(table, doc._id, null, doc, rowid, undefined, true);
        return doc !== was;
      },
      // `insert(table, (id) => doc)`: the document is built from its id (fields that need it, such as a job
      // scheduled for the document), so it is written once instead of an insert and a patch. What the callback
      // writes (a job, a row pointing back at the id) and the row go in one savepoint (`atomic`): a callback that
      // throws, or a document it returns that is refused, leaves none of them, even when the caller catches. A table
      // with file fields too: the row is written before its refcounts, and a `FileNotFound` the caller catches must
      // leave neither (contracts.md: a missing file writes nothing).
      insert: (logical: string, value: unknown, options?: InsertOptions): string => {
        const table = this.phys(scope, logical);
        const op = () => fire(table, () => {
          const t = writable(this.table(table));
          const build = typeof value === "function" ? (value as (id: string) => unknown) : undefined;
          // The encoded size of the document written (`checkDoc`'s, for `bytesWritten`).
          let size = 0;
          const placement: Placement | undefined = groups && t.manifest.within ? {} : undefined;
          const fieldsOf = (x: unknown) => {
            const given = checkFields(x, undefined, t.e2ee);
            const sealed = sealedBodies(t);
            if (sealed) keptBodies(sealed, given, undefined);
            const f = ownFields(preparedBlobs(t, given, isEncryptedDoc(given)));
            size = checkDoc(t, f, undefined, placement);
            if (t.e2ee) checkBodies(t.e2ee, undefined, undefined, given, f, tx.blobs.read);
            return f;
          };
          // `{ id }`: an id the caller generated (an `.e2ee()` envelope binds it in its AAD before the insert).
          const supplied = options?.id;
          const given = supplied === undefined && !build ? fieldsOf(value) : undefined;
          let rowid: number;
          let id: string;
          let doc: Doc;
          let values: Array<[string, SqlValue]>;
          if (supplied !== undefined) {
            id = supplied;
            const micros = ownId(t, id, options!);
            const ct = t.storage.compact ? timeOf(t.storage, rowidAt(t.storage, micros)) : micros / 1000;
            doc = normalize(t, id, ct, fieldsOf(build ? build(id) : value));
            // The callback may have written: still free?
            if (build) idFree(t, id, micros);
            wroteDocument(tx.usage, size);
            if (t.storage.compact) {
              rowid = rowidAt(t.storage, micros);
              this.placed(table, rowid);
              values = [["_rowid", rowid], ["_id", id], ["_creationTime", ct], ...rowValues(t, doc)];
              insertRow(t, values, false);
            } else {
              values = [["_id", id], ["_creationTime", ct], ...rowValues(t, doc, undefined, placement?.token)];
              rowid = insertRow(t, values, true)!;
            }
          } else if (t.storage.compact) {
            // The id carries a µs, unique and increasing per table, and with it the `_rowid` (storage.ts).
            const micros = this.nextMicros(t, now, tx.exec);
            rowid = rowidAt(t.storage, micros);
            const ct = timeOf(t.storage, rowid);
            this.lastCreationTime = micros / 1000;
            id = makeIdMicros(t.manifest.idPrefix, micros, random);
            doc = normalize(t, id, ct, given ?? fieldsOf(build!(id)));
            wroteDocument(tx.usage, size);
            values = [["_rowid", rowid], ["_id", id], ["_creationTime", ct], ...rowValues(t, doc)];
            insertRow(t, values, false);
          } else {
            let ct = Math.max(now, this.lastCreationTime + 0.001);
            if (this.roots) {
              const micros = Math.round(ct * 1000);
              ct = micros / 1000;
              // A builder receives its id before it supplies the parent. Draw a local
              // provisional locator and record the actual assignment after validation.
              id = placement?.token !== undefined ? groups!.childId(t.manifest.idPrefix, micros, random, placement.token)
                : tx.rangeSql?.access?.allocate(t.manifest.idPrefix, micros, random, !!placement) ?? makeIdMicros(t.manifest.idPrefix, micros, random);
              // An unused row id can still have a retained forwarding record.
              if (placement) tx.rangeSql?.access?.groupPoint(tx, table, id);
            } else id = makeId(t.manifest.idPrefix, ct, random);
            this.lastCreationTime = ct;
            doc = normalize(t, id, ct, given ?? fieldsOf(build!(id)));
            wroteDocument(tx.usage, size);
            values = [["_id", id], ["_creationTime", ct], ...rowValues(t, doc, undefined, placement?.token)];
            rowid = insertRow(t, values, true)!;
          }
          if (values.length > CHUNK) update(table, rowid, values.slice(CHUNK));
          if (placement) groups!.place(tx, table, id, placement.token!);
          record(table, id, null, doc, rowid, writtenRow(t, { _rowid: rowid }, values));
          return id;
        });
        const known = this.tables.get(table);
        return typeof value === "function" || (known && counted(known)) ? atomic(op) : op();
      },
      // Tables with file fields: the row and its refcounts in one savepoint (see insert).
      // Each takes the table first too, as in Convex: `patch(table, id, value)`.
      patch(id: string, value: unknown): void {
        if (named(arguments, 3)) patchOne(idIn("patch", arguments, 3), arguments[2]);
        else patchOne(id, value);
      },
      replace(id: string, value: unknown): void {
        if (named(arguments, 3)) replaceOne(idIn("replace", arguments, 3), arguments[2]);
        else replaceOne(id, value);
      },
      delete(id: string): void {
        deleteOne(named(arguments, 2) ? idIn("delete", arguments, 2) : id);
      },
      // The replication applier only (replica.ts): a `.replicated()` row arriving with the source's `_id`/`_creationTime`.
      ...(replica
        ? {
            [REPLICA_INSERT]: (table: string, id: string, ct: number, value: unknown): void =>
              fire(table, () => {
                const t = this.table(table);
                if (this.tableOfId(id) !== table) throw new EmberError("ValidationError", `replicaApply: ${id} is not an id of ${table}`);
                if (typeof ct !== "number" || !Number.isFinite(ct)) throw new EmberError("ValidationError", `replicaApply: ${id} has no _creationTime`);
                const fields = checkFields(value);
                const size = checkDoc(t, fields);
                const doc = normalize(t, id, ct, fields);
                wroteDocument(tx.usage, size);
                let rowid: number;
                let values: Array<[string, SqlValue]>;
                if (t.storage.compact) {
                  // Replicated tables are classic (migrate.ts); a compact one (rows of its own from before) takes ids
                  // that carry their rowid only.
                  const at = rowidOfId(t.storage, id);
                  if (at === undefined || at !== rowidOf(t.storage, ct) || tx.exec(`SELECT 1 AS x FROM ${q(table)} WHERE "_rowid" = ?`, at).length) {
                    throw new EmberError("ValidationError", `replicaApply: ${table} uses compact storage here and ${id} does not fit it (the next migration rebuilds it as classic)`);
                  }
                  rowid = at;
                  values = [["_rowid", rowid], ["_id", id], ["_creationTime", ct], ...rowValues(t, doc)];
                  insertRow(t, values, false);
                  this.placed(table, rowid);
                } else {
                  values = [["_id", id], ["_creationTime", ct], ...rowValues(t, doc)];
                  rowid = insertRow(t, values, true)!;
                }
                if (values.length > CHUNK) update(table, rowid, values.slice(CHUNK));
                record(table, id, null, doc, rowid, writtenRow(t, { _rowid: rowid }, values));
              }),
          }
        : {}),
      /**
       * Adds `delta` to a numeric (number or int64) top-level field, read and written by the engine in this
       * transaction: no read of the document in user code. A missing field counts as 0. Returns the new value.
       */
      increment: (id: string, field: string, delta: number | bigint): number | bigint => {
        if (typeof field !== "string" || !field || field.startsWith("_") || field.includes(".")) {
          throw new EmberError("ValidationError", "increment() needs a top-level, non-system field name");
        }
        if (typeof delta === "number" ? !Number.isFinite(delta) : typeof delta !== "bigint") {
          throw new EmberError("ValidationError", "increment() needs a finite number or a bigint delta");
        }
        // One read of the document (`patchRaw` writes from it), the triggers fired as for `patch`.
        return fire(typeof id === "string" ? this.tableOfId(id) : undefined, () => {
          const cur = getRaw(id);
          if (!cur) throw new EmberError("NotFound", `Document ${id} not found`);
          const x = cur.doc[field];
          let next: number | bigint;
          if (typeof delta === "bigint") {
            if (x !== undefined && typeof x !== "bigint") throw new EmberError("ValidationError", `increment(): ${field} is not an int64`);
            next = (x ?? 0n) + delta;
          } else {
            if (x !== undefined && typeof x !== "number") throw new EmberError("ValidationError", `increment(): ${field} is not a number`);
            next = ((x as number | undefined) ?? 0) + delta;
          }
          patchRaw(cur, id, { [field]: next });
          return next;
        });
      },
    };
    return write;
  }

  /** `x` as it will be read once `field` holds it: half a surrogate pair comes back from a TEXT column as U+FFFD, how many depends on the platform. */
  private storedValue(exec: Tx["exec"], t: TableRuntime, field: string, x: unknown): unknown {
    if (typeof x !== "string" || storesAsIs(x) || t.layout.column(field)?.spec.cls !== "text") return x;
    return exec("SELECT ? AS s", x)[0]!.s;
  }

  /** `doc` as it will be read once it is written (`storedValue`): the same object when nothing changes. */
  private storedDoc(exec: Tx["exec"], t: TableRuntime, doc: Doc): Doc {
    let out = doc;
    for (const { field } of t.layout.columns) {
      const x = this.storedValue(exec, t, field, doc[field]);
      if (x !== doc[field] && typeof x === "string") out = { ...out, [field]: x };
    }
    return out;
  }

  /**
   * The µs of the next generated document: now, or the first one after the table's last. A document that an import dated later than
   * `MAX_ID_SKEW_MS` from now is not taken for the last, in tables that hold such: the clock is one for all tables, and every later document
   * would be of its time too. A new one goes past it when its own time comes there.
   */
  private nextMicros(t: ReturnType<EngineImpl["table"]>, now: number, exec: (sql: string, ...params: SqlValue[]) => SqlRow[]): number {
    const unit = t.storage;
    const clock = Math.max(Math.floor(now * 1000), Math.round(this.lastCreationTime * 1000) + 1);
    const ends = (which: "min" | "max", where: string, ...p: SqlValue[]): SqlValue => exec(`SELECT ${which}("_rowid") AS m FROM ${q(t.name)}${where}`, ...p)[0]!.m!;
    let at = this.topRowid.get(t.name);
    let last = rowidOf(unit, Math.max(now + MAX_ID_SKEW_MS, clock / 1000));
    for (let step = 1; ; step *= 2) {
      if (at) {
        let micros = Math.max(clock, unit.perMs ? Math.floor(timeOf(unit, at.top) * 1000) : at.top + 1);
        while (rowidAt(unit, micros) <= at.top) micros++;
        const rowid = rowidAt(unit, micros);
        if (rowid < at.above) {
          this.topRowid.set(t.name, { top: rowid, above: at.above });
          return micros;
        }
        last = Math.max(last, rowid + step);
      }
      // (Only an import writes later than now, and only in a table of its unit.)
      at = unit.perMs
        ? { top: Number(ends("max", ` WHERE "_rowid" <= ?`, last) ?? 0), above: Number(ends("min", ` WHERE "_rowid" > ?`, last) ?? Infinity) }
        : { top: Number(ends("max", "") ?? 0), above: Infinity };
    }
  }

  /** A row was written at a place that its id names. (Without a known top the next generated insert reads it, this row included.) */
  private placed(table: string, rowid: number): void {
    const at = this.topRowid.get(table);
    if (at && rowid > at.top && rowid < at.above) this.topRowid.set(table, { top: rowid, above: at.above });
  }

  private blobReader(st: { tx: TxState; now: number }): BlobReader {
    return {
      url: (ref, o) => {
        alive(st.tx);
        const bodies = new BlobBodies(st.tx.exec, this.storageOpts);
        const url = bodies.url(ref, o, st.now);
        // A body never changes, but its URL ends.
        if (url !== null) st.tx.readSet?.push({ ...fileRead(ref.id), signed: bodies.signedRead(o, st.now) });
        return url;
      },
    };
  }

  /**
   * `files`: the store, built on first use (most calls never touch `ctx.storage`). An upload is confirmed or refused, and a file deleted
   * or collected, without a write of the document that names it, so what a query reads of one is in its read set (`_files` by id), as a
   * job is. Each file, and not only those that wait for their upload: any may be let go later, and collected (`FileStoreOptions.onChange`).
   */
  private storageReader(files: () => FileStore, tx: TxState, touched: Set<string> | undefined, now: number): StorageReader {
    const read = (id: string): ReadSetEntry | undefined => {
      if (typeof id !== "string") return undefined;
      touched?.add(FILES_TABLE);
      const entry = tx.readSet ? fileRead(id) : undefined;
      if (entry) tx.readSet!.push(entry);
      return entry;
    };
    return {
      getUrl: (id, o) => {
        const entry = read(id);
        const url = files().getUrl(id, o ?? {}, now);
        if (entry && url !== null) entry.signed = files().signedRead(o, now);
        return url;
      },
      getMetadata: (id) => (read(id), files().getMetadata(id)),
    };
  }

  /**
   * `ctx.scheduler.get/list`: the shard's jobs (`CreateEngineOptions.scheduledFunctions`), recorded in the read set
   * (`_jobs` by id, or the whole table for `list`). In a mutation, `own` overlays what it scheduled or cancelled so far.
   */
  private schedulerReader(tx: TxState, touched: Set<string> | undefined, own?: { scheduled: Job[]; cancelled: string[]; now: number }): SchedulerReader {
    const { readSet } = tx;
    const pendingOf = (j: Job): ScheduledFunction => ({ id: j.id, _creationTime: own!.now, name: j.fn, args: handOver(j.args), scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0 });
    const cancel = (j: ScheduledFunction): ScheduledFunction =>
      own?.cancelled.includes(j.id) && j.state.kind === "pending" ? { ...j, state: { kind: "canceled" }, completedTime: own.now } : j;
    return {
      get: (id) => {
        alive(tx);
        if (typeof id !== "string" || !id) throw new EmberError("ValidationError", "scheduler.get() needs a job id");
        touched?.add(JOBS_TABLE);
        if (readSet) {
          const k = docKey({ _id: id } as Doc, ["_id"]);
          readSet.push({ table: JOBS_TABLE, index: "by_id", lo: k, hi: Uint8Array.from([...k, 0]), kind: "db" });
        }
        const mine = own?.scheduled.find((j) => j.id === id);
        if (mine) return pendingOf(mine);
        const j = this.jobs?.get(id) ?? null;
        return j && cancel(j);
      },
      list: (o: ListScheduledOptions = {}) => {
        alive(tx);
        if (o.state !== undefined && !SCHEDULED_STATE_KINDS.includes(o.state)) {
          throw new EmberError("ValidationError", `scheduler.list(): state must be one of ${SCHEDULED_STATE_KINDS.join(", ")}`);
        }
        const limit = o.limit ?? LIST_SCHEDULED_DEFAULT;
        if (!Number.isInteger(limit) || limit < 1 || limit > LIST_SCHEDULED_MAX) throw new EmberError("ValidationError", `scheduler.list(): limit must be an integer in 1..${LIST_SCHEDULED_MAX}`);
        touched?.add(JOBS_TABLE);
        if (readSet) {
          const { lo, hi } = rangeFor([]);
          readSet.push({ table: JOBS_TABLE, index: "by_creation_time", lo, hi, kind: "db" });
        }
        // A pending row this mutation cancelled is `canceled` here, as `get` says: it leaves the pending answer (the
        // page asks for that many more rows) and joins the canceled one, though `_jobs` still holds it as pending.
        const cancelled = own?.cancelled.length ? own.cancelled : null;
        const pageSize = o.state === "pending" && cancelled ? Math.min(LIST_SCHEDULED_MAX, limit + cancelled.length) : limit;
        let out = (this.jobs?.list({ ...(o.state ? { state: o.state } : {}), limit: pageSize }) ?? []).map(cancel);
        if (cancelled && o.state === "canceled") {
          const seen = new Set(out.map((j) => j.id));
          for (const id of cancelled) {
            if (seen.has(id)) continue;
            const j = this.jobs?.get(id);
            if (j) out.push(cancel(j));
          }
        }
        if (o.state) out = out.filter((j) => j.state.kind === o.state);
        if (own && (!o.state || o.state === "pending")) out.push(...own.scheduled.map(pendingOf));
        return out.slice(0, limit);
      },
    };
  }

  private readonly operatorCheck: OperatorCheck;
  private isOccupied = false;
  /** A mutation is running: a row that it, or one before it in its batch, wrote may be undone. */
  private mutating = false;

  /**
   * Whether this shard holds a row of one of the app's tables or of Better Auth's copies (`auth:*`), but not of those that
   * `global:main` sends to every shard, nor of a component's. What tells the shard of a tenant from one that somebody only
   * named, which is enough to register it in the catalog. A yes is remembered for this engine's life, unless it was seen
   * while a mutation ran; a no is asked again.
   */
  occupied(): boolean {
    if (this.isOccupied) return true;
    const copy = this.shardName() !== REPLICATED_SOURCE;
    for (const name of this.scopes.root.tables.values()) {
      if (copy && this.tables.get(name)?.manifest.replicated) continue;
      if (this.driver.exec(`SELECT 1 AS x FROM "${name}" LIMIT 1`).rows.length) {
        this.isOccupied = !this.mutating;
        return true;
      }
    }
    return false;
  }

  private authOf(ctx: AuthCtx | undefined, scope: Scope, db: Record<string, unknown>, track?: IdentityTrack) {
    return authApi(ctx?.identity ?? null, track, (identity) => this.signedInUser(identity, scope, db as unknown as DatabaseReader<AnyDataModel>));
  }

  /** `ctx.auth.user()`: the caller's row in this shard's copy of `auth:user` (read through `db`, so it is reactive). */
  private signedInUser(identity: Identity, scope: Scope, db: DatabaseReader<AnyDataModel>): Doc | null {
    if (scope.path.length) throw new EmberError("InvalidFunction", "ctx.auth.user() is for the app's own functions: a component takes the user as an argument");
    const table = scope.tables.has(AUTH_USER_TABLE) ? this.table(AUTH_USER_TABLE).manifest : undefined;
    if (!table?.replica) {
      throw new EmberError("InvalidFunction", "ctx.auth.user() reads this shard's copy of Better Auth's users, and this app copies none: set ember.replicate.organization in ember/auth.config.ts, or use the claims of ctx.auth.getUserIdentity()");
    }
    const id = table.document.fields.id?.shape.kind === "number" ? Number(identity.subject) : identity.subject;
    const user = db.query(AUTH_USER_TABLE).withIndex(REPLICA_ID_INDEX, (q) => q.eq("id", id)).first() as Doc | null;
    if (user || db.replicaStatus(AUTH_USER_TABLE).state === "ready") return user;
    // No row, and no complete copy: "not a member" and "not here yet" would look the same.
    const me = this.shardName();
    const kind = this.replicaKinds[AUTH_USER_TABLE];
    if (me === undefined || me === null || me === REPLICATED_SOURCE || (kind !== undefined && shardKindOf(me) !== kind)) {
      throw new EmberError("WrongShard", `ctx.auth.user() reads the copy of Better Auth's users that an organization's shard has, and ${me ?? "this shard"} has none: run the function there (shard: { ${kind ?? "org"}: fromAuth("org") }), or use ctx.auth.getUserIdentity()`);
    }
    throw new EmberError("Unavailable", `ctx.auth.user(): the copy of Better Auth's users has not reached ${me} yet (only an organization's shard gets one): try again`, { reason: "copying" } satisfies UnavailableData);
  }

  // ------------------------------------------------------------------------------------------ functions

  runQuery(name: FnArg, args: unknown = {}, ctx: AuthCtx = ANON, opts?: RunQueryOptions): QueryResult {
    this.ensureMigrated();
    const { name: fnName, fn } = this.resolve(name, "query");
    const readSet: ReadSet = opts?.readSet ?? [];
    const tx = this.tx(readSet, this.limitsOf(fn));
    const cold = opts?.cold && (tx.cold = new ColdRun(opts.cold));
    const phase = opts?.phase;
    if (phase && !gated(fn)) throw new EmberError("InvalidFunction", `${fnName} has no authorize`);
    // A memo has no placement stamp. An answer from an unsplit call must not bypass range admission.
    const memo = this.rangeEngine || opts?.asGiven ? undefined : opts?.nested; // (what it holds no longer says that nothing was returned)
    let value: unknown;
    try {
      // (A copy: the caller runs a subscription again with these, and they are the memo's key below.)
      value = this.query(fnName, fn, handOver(args), { tx, now: this.now(), auth: ctx, touched: opts?.touched, depth: 0, track: opts?.identity, profile: opts?.profile, memo, asGiven: opts?.asGiven ? { isNothing: false } : undefined }, phase);
    } catch (e) {
      throw cold?.miss ?? e;
    } finally {
      tx.ended = fnName;
      tx.rangeSql?.check();
    }
    if (tx.rangeSql) value = tx.rangeSql.answer(fnName, value);
    // Whatever the handler made of it without the rows it asked for.
    if (cold?.miss) throw cold.miss;
    // A run that did not read the identity serves the nested calls of the runs after it (the same list for everyone).
    // Only for functions some query calls with ctx.runQuery (a copy of every result would be wasted otherwise).
    if (memo && this.nestedNames.has(fnName) && opts?.identity && !opts.identity.read && phase !== "authorize" && (phase === "handler" || !gated(fn))) {
      memo.set(NestedQueryMemo.key(fnName, args), value, readSet, opts.touched ?? []);
    }
    return { value, readSet, usage: tx.usage };
  }

  runProjection(p: ProjectionDefinition): { value: JSONValue; order: Record<string, Uint8Array> } {
    this.ensureMigrated();
    const name = `projection ${p.name}`;
    const tx = this.tx([]);
    // (`map` must read only what `from` names; an id of an unknown number is read nowhere, and is no reason to refuse it.)
    tx.unwatched = true;
    const touched = new Set<string>();
    let value: unknown;
    try {
      const { db } = this.reader(tx, touched);
      value = deterministicSection("projection", p.name, () => p.map({ db } as unknown as ProjectionCtx));
    } catch (e) {
      tx.rangeSql?.check();
      throw e;
    } finally {
      tx.ended = name;
    }
    if (isThenable(value)) {
      Promise.resolve(value).catch(() => {});
      throw new EmberError("AsyncHandler", `${name}: map returned a Promise: it must be synchronous`);
    }
    if (tx.rangeSql) value = tx.rangeSql.answer(name, value);
    // An aggregate is read from tables of its own, which change with its table's commits.
    const named = new Set(p.manifest.from.flatMap((t) => [t, ...(this.table(t).aggregates ?? []).map((a) => aggregateTable(t, a.name))]));
    for (const t of touched) if (!named.has(t)) throw new EmberError("InvalidFunction", `${name}: map read ${t}, which from does not name: its changes would not make the row due`);
    const r = validate(p.value, value, this.scoped(this.scopes.root).returns);
    if (!r.ok) throw new EmberError("ValidationError", `${name}: map returned another value than declared: ${r.path}: ${r.message}`, { path: r.path });
    const json = toJSONValue(value);
    const bytes = new TextEncoder().encode(JSON.stringify(json)).length;
    if (bytes > PROJECTION_VALUE_BYTES) throw new EmberError("ValidationError", `${name}: map returned ${bytes} bytes as JSON (limit ${PROJECTION_VALUE_BYTES})`);
    return { value: json, order: Object.fromEntries(p.manifest.orderBy.map((f) => [f, gidxKeyOf([(value as Record<string, unknown>)[f]])])) };
  }

  /** Runs a query handler on a (possibly shared) transaction: top-level, or nested in a query / mutation. */
  private query(
    fnName: string,
    fn: AnyRegisteredFunction,
    args: unknown,
    st: {
      tx: ReturnType<EngineImpl["tx"]>;
      now: number;
      auth: AuthCtx | undefined;
      touched: Set<string> | undefined;
      depth: number;
      track?: IdentityTrack | undefined;
      profile?: QueryProfile | undefined;
      memo?: NestedQueryMemo | undefined;
      /** Claims of the queries around this call (`claimOf`): each was checked for every caller who gets the result. */
      vouched?: readonly string[] | undefined;
      /** Filled with the claims of `vouched` whose check a nested call skipped (`NestedQueryMemo`'s `relied`). */
      relied?: Set<string> | undefined;
      /** `RunQueryOptions.asGiven`: whether a handler of the run returned nothing. Shared by the nested calls. */
      asGiven?: { isNothing: boolean } | undefined;
    },
    phase?: "authorize" | "handler",
  ): unknown {
    args = withDefaults(fn.args, args ?? {});
    this.checkArgs(fnName, fn.args, args);
    // The claim of a `fromAuth` shard is the caller's: checked with `authorize`, not in the shared handler phase.
    // It is a read of the identity like the function's own: a query that calls this one answers for this caller only.
    // Unless a query around this one declares the same claim: that check gave the only answer this one could give, so
    // it is not repeated, and the caller's result stays one for everyone (#575).
    const claim = claimOf(fn);
    const vouched = claim !== undefined && covered(claim, st.vouched);
    if (phase !== "handler" && claim !== undefined) {
      if (vouched) st.relied?.add(claim);
      else if (st.track) {
        st.track.read = true;
        if (TOKEN_FIELDS.has(fn.shard!.fromClaim!)) markTokenRead(st.track);
      }
    }
    // An operator goes on in operator mode, here and in every call from here: also in the handler phase, which checks nothing.
    const auth = checkShard(fnName, fn.shard, this.shardName(), args, st.auth, { ...this.operatorCheck, now: st.now, claims: phase !== "handler" && !vouched, track: st.track });
    if (auth?.identity?.operator) st.tx.rangeSql?.access?.refuse("operator");
    if (auth !== st.auth) st = { ...st, auth };
    if (phase === "authorize" && !fn.authorize) return undefined;
    const scope = this.scopeOf(fnName);
    const { db } = this.reader(st.tx, st.touched, scope, st.profile);
    let fileStore: FileStore | undefined;
    const storage = this.storageReader(() => {
      alive(st.tx);
      return (fileStore ??= new FileStore(st.tx.exec, this.storageOpts));
    }, st.tx, st.touched, st.now);
    const runQuery = (ref: unknown, a?: unknown) => {
      alive(st.tx);
      if (st.depth >= MAX_CALL_DEPTH) throw new EmberError("InvalidFunction", `Too many nested calls (limit ${MAX_CALL_DEPTH})`);
      const target = this.resolveCall(scope, ref, "query");
      this.nestedNames.add(target.name);
      const from = claim === undefined || vouched ? st : { ...st, vouched: [...(st.vouched ?? []), claim] };
      const memo = st.memo;
      return nestedCall(() => {
        // (In `readShardRows` it may see less than the runs that the memo is of.)
        if (memo && !st.tx.shardOnly) return this.nestedQuery(target.name, target.fn, a ?? {}, from, memo);
        const value = this.query(target.name, target.fn, handOver(a ?? {}), { ...from, depth: st.depth + 1 });
        return handOver(value, st.track?.read); // (after the run, which may be what read it)
      });
    };
    const scheduler = this.schedulerReader(st.tx, st.touched);
    const c: Record<string, unknown> = { db, auth: this.authOf(st.auth, scope, db, st.track), now: st.now, storage, blobs: this.blobReader(st), scheduler, runQuery, meta: st.tx.meta, fail: failApi(fn) };
    st.tx.rangeSql?.access?.restrict(c);
    const component = this.componentInfo(scope);
    if (component) c.component = component;
    // `authorize` first (nested calls run it too): the caller's access, then the handler (PLAN §4, shared results).
    if (fn.authorize && phase !== "handler") {
      const ok = deterministicSection("authorize", fnName, () => fn.authorize!(c, phase === undefined ? handOver(args ?? {}) : (args ?? {})));
      if (isThenable(ok)) {
        Promise.resolve(ok).catch(() => {});
        throw new EmberError("AsyncHandler", `Query ${fnName} has an async authorize: it must be synchronous`);
      }
      if (phase === "authorize") return undefined;
    }
    const given = deterministicSection("query", fnName, () => fn.handler(c, args ?? {}));
    if (st.asGiven && given === undefined) st.asGiven.isNothing = true;
    const value = answerOf(given);
    if (isThenable(value)) {
      Promise.resolve(value).catch(() => {});
      throw new EmberError("AsyncHandler", `Query ${fnName} returned a Promise: query handlers must be synchronous`);
    }
    this.checkReturns(fnName, fn.returns, value);
    return st.asGiven?.isNothing && st.depth === 0 && value === null ? undefined : value;
  }

  /**
   * A nested `ctx.runQuery` with a memo: its `authorize` runs for this caller (its reads are the caller's); its handler
   * is reused from the memo when an earlier run did not read the identity (a copy of the value, its read set and
   * tables added to the caller's), else run with its own identity tracking and stored when it did not read it. A result
   * that left a claim's check to the queries around it is reused only where they declare that claim too; its own claim
   * is not one of them, since its own check runs for every caller.
   */
  /** Functions some query has called with `ctx.runQuery` (their top-level results seed the memo too). */
  private readonly nestedNames = new Set<string>();

  private nestedQuery(name: string, fn: AnyRegisteredFunction, args: unknown, st: Parameters<EngineImpl["query"]>[3], memo: NestedQueryMemo): unknown {
    const inner = { ...st, depth: st.depth + 1 };
    if (gated(fn)) this.query(name, fn, handOver(args), inner, "authorize");
    const key = NestedQueryMemo.key(name, args);
    const hit = memo.get(key);
    // (Nor one with a signed URL that is about to end.)
    if (hit && hit.relied.every((c) => covered(c, st.vouched)) && !hit.readSet.some((e) => e.signed && e.signed.due <= st.now)) {
      memo.hits++;
      for (const c of hit.relied) st.relied?.add(c);
      if (st.tx.readSet) for (const e of hit.readSet) st.tx.readSet.push(e);
      if (st.touched) for (const t of hit.touched) st.touched.add(t);
      return handOver(hit.value);
    }
    memo.misses++;
    const track: IdentityTrack = { read: false, ...(st.track ? { parent: st.track } : {}) };
    const touched = new Set<string>();
    const relied = new Set<string>();
    const own = claimOf(fn);
    const from = st.tx.readSet ? st.tx.readSet.length : 0;
    let value: unknown;
    try {
      value = this.query(name, fn, handOver(args), { ...inner, track, touched, relied }, gated(fn) ? "handler" : undefined);
      value = handOver(value, track.read || st.track?.read);
    } finally {
      // What the nested run read is the caller's too.
      if (track.read && st.track) st.track.read = true;
      if (st.touched) for (const t of touched) st.touched.add(t);
      if (own !== undefined) for (const c of relied) if (covered(c, [own])) relied.delete(c);
      for (const c of relied) st.relied?.add(c);
    }
    if (!track.read && st.tx.readSet && !st.tx.cold?.miss) memo.set(key, value, st.tx.readSet.slice(from), touched, [...relied]);
    return value;
  }

  /** A transaction or savepoint of a mutation; undone, what the engine counts in memory of the shard's rows is undone too. */
  private transaction<T>(run: () => T): T {
    const { bytes } = this.blobBacklog;
    try {
      return this.driver.transaction(run);
    } catch (e) {
      this.blobBacklog.bytes = bytes;
      throw e;
    }
  }

  runMutation(name: FnArg, args: unknown = {}, ctx: AuthCtx = ANON, opts?: { lateCtx?: () => boolean } & MutationAnswer): MutationResult {
    this.ensureMigrated();
    const { name: fnName, fn } = this.resolve(name, "mutation");
    // (`args` as given, not a copy: it runs once, and a member that is `undefined` keeps its meaning. The shard runs batches.)
    return this.transaction(() => this.answered(fnName, this.mutate(fnName, fn, args, ctx, opts?.lateCtx), 0, opts?.answer));
  }

  /** `r` with its value as `answer` gives it (`MutationAnswer`). */
  private answered(fnName: string, r: MutationResult, index: number, answer: MutationAnswer["answer"]): MutationResult {
    if (!answer) return r;
    try {
      r.value = answer(r.value, index);
    } catch (e) {
      throw notEncodable(fnName, errorInfo(e).message);
    }
    return r;
  }

  async runMutationHeld(name: FnArg, args: unknown = {}, ctx: AuthCtx = ANON): Promise<MutationResult> {
    if (this.roots?.access) throw new Error("A static point interval requires synchronous mutations");
    this.ensureMigrated();
    const { name: fnName, fn } = this.resolve(name, "mutation");
    const st = this.mutationState(fn, ctx);
    const c = this.mutationCtx(this.scopeOf(fnName), st);
    c.fail = failApi(fn);
    try {
      const value = answerOf(await deterministicSection("mutation", fnName, () => fn.handler(c, args)));
      deterministicSection("mutation", fnName, () => this.flushTxn(st));
      if (st.tx.rangeSql) {
        st.tx.ended = fnName;
        return this.mutationResult(st, st.tx.rangeSql.answer(fnName, value));
      }
      return this.mutationResult(st, value);
    } finally {
      st.txn.close();
      st.tx.ended = fnName;
      st.tx.rangeSql?.check();
    }
  }

  runMutationBatch(items: MutationBatchItem[], opts: MutationBatchOptions = {}): MutationBatchResult[] {
    this.ensureMigrated();
    return this.transaction(() => {
      // Most batches have no failing item: run them all under one savepoint, not one each (map #6). If one fails,
      // that savepoint undoes the whole batch and it runs again with a savepoint per item, so a failing item is
      // undone alone exactly as before (the first pass leaves nothing behind: its writes and results are dropped).
      // Range calls get one attempt per item. A new random stream or time on replay
      // could skip a conditional SQL call that already invalidated the item.
      if (!this.rangeEngine && items.length > 1 && !opts.savepointEach && !opts.afterEach) {
        const whole = this.batchWhole(items, opts);
        if (whole) return whole;
      }
      return this.batchEach(items, opts);
    });
  }

  commitMutationBatch<T>(items: MutationBatchItem[], commit: (results: MutationBatchResult[]) => T, opts: MutationBatchLimit & MutationAnswer = {}): T {
    this.ensureMigrated();
    if (this.rangeEngine && items.length > 1) return this.transaction(() => commit(this.batchEach(items, opts)));
    try {
      // The common case: every item and the commit in the one transaction, no savepoint (no journal either).
      return this.transaction(() => commit(this.batchPass(items, opts)));
    } catch (e) {
      if (!(e instanceof BatchItemFailed)) throw e;
      // Rolled back whole. One item: its failure is the result (it ran once, as under its own savepoint before).
      if (items.length === 1) {
        const failed: MutationBatchResult = { ok: false, error: errorInfo(e.failure) };
        return this.transaction(() => commit([failed]));
      }
      return this.transaction(() => commit(this.batchEach(items, opts)));
    }
  }

  /** Bytes read, written and given to scheduled functions by the mutations of the batch that is running (`upTo`). */
  private batchBytes = 0;

  /**
   * What an item of a batch runs with: a copy. The batch may run again (one failed, or the runtime's commit did), and who gave
   * the item goes on with it after the run (a due batch's ids, the row of an inbox), also when it is alone.
   */
  private argsOf(item: MutationBatchItem): unknown {
    return handOver(item.args);
  }

  /** `run` for each item, in order, until they have used `maxBytes` (`MutationBatchLimit`). */
  private upTo(maxBytes: number | undefined, items: MutationBatchItem[], run: (item: MutationBatchItem, i: number) => MutationBatchResult): MutationBatchResult[] {
    const out: MutationBatchResult[] = [];
    this.batchBytes = 0;
    for (let i = 0; i < items.length && (i === 0 || maxBytes === undefined || this.batchBytes < maxBytes); i++) out.push(run(items[i]!, i));
    return out;
  }

  /** Each item under its own savepoint: a failing one is undone alone. */
  private batchEach(items: MutationBatchItem[], opts: MutationBatchOptions & MutationAnswer): MutationBatchResult[] {
    return this.upTo(opts.maxBytes, items, (item, i): MutationBatchResult => {
      let r: MutationBatchResult;
      try {
        const { name, fn } = this.resolveItem(item);
        r = { ok: true, ...this.transaction(() => this.answered(name, this.mutate(name, fn, this.argsOf(item), item.ctx), i, opts.answer)) };
      } catch (e) {
        r = { ok: false, error: errorInfo(e) };
      }
      opts.afterEach?.(r, i);
      return r;
    });
  }

  /** Every item in the enclosing transaction or savepoint; throws BatchItemFailed (for the caller to undo it all) when one throws. */
  private batchPass(items: MutationBatchItem[], opts: MutationBatchLimit & MutationAnswer): MutationBatchResult[] {
    return this.upTo(opts.maxBytes, items, (item, i): MutationBatchResult => {
      try {
        const { name, fn } = this.resolveItem(item);
        return { ok: true, ...this.answered(name, this.mutate(name, fn, this.argsOf(item), item.ctx), i, opts.answer) };
      } catch (e) {
        throw new BatchItemFailed(e);
      }
    });
  }

  /** Every item of the batch in one savepoint; null (and nothing written) when any item throws. */
  private batchWhole(items: MutationBatchItem[], opts: MutationBatchLimit): MutationBatchResult[] | null {
    try {
      return this.transaction(() => this.batchPass(items, opts));
    } catch (e) {
      if (e instanceof BatchItemFailed) return null;
      throw e;
    }
  }

  /** What a mutation starts with. */
  private mutationState(fn: AnyRegisteredFunction, ctx: AuthCtx | undefined): MutationState {
    const tx = this.tx(null, this.withMirror(this.limitsOf(fn)));
    return {
      tx,
      // The applier's own writes have no counters; the app's code they run (triggers) has the app's, per write.
      appTx: isGroupApplier(fn) && this.triggers.size ? this.tx(null, this.withMirror(this.limits), tx) : undefined,
      now: this.now(),
      random: seededRandom((Math.floor(this.random() * 2 ** 32) ^ (++this.mutationSeq * 2654435761)) >>> 0),
      changes: new ChangeMap(),
      scheduled: [],
      cancelled: [],
      auth: ctx,
      depth: 0,
      files: { touched: false },
      trig: this.triggers.size ? { queue: [], draining: false } : undefined,
      cmds: { n: 0, ready: false },
      txn: new TxnFrame(this.txnNames),
      runs: { n: 0 },
    };
  }

  /** Documents of the archive that are rows again (cold.ts): in every index as by an insert. No trigger runs, and their files have their references already. */
  private putBack(rows: readonly ColdLine[], now: number): { changes: RowChange[]; moved: number } {
    const changes = new ChangeMap();
    const put = this.writer(this.tx(null, uncounted(this.limits)), now, this.random, changes)[PUT_BACK];
    const moved = rows.filter((r) => put(r)).length;
    return { changes: this.changesOf({ changes }), moved };
  }
  /** Rows that go to the archive (cold.ts): gone from every index as by a delete. No trigger runs, and their files keep their references. */
  private takeOut(rows: readonly GroupRow[], now: number): RowChange[] {
    const changes = new ChangeMap();
    const out = this.writer(this.tx(null, uncounted(this.limits)), now, this.random, changes)[TAKE_OUT];
    for (const r of rows) out(r);
    return this.changesOf({ changes });
  }

  /** Documents of the archive that no longer exist. The aggregates and indexes lost them when they left, and no trigger runs. */
  private eraseArchived(rows: readonly ColdLine[], refs: ReadonlyMap<string, number>, now: number): RowChange[] {
    if (refs.size) new FileStore((sql, ...p) => this.driver.exec(sql, ...p).rows, this.storageOpts).adjust(new Map([...refs].map(([id, n]) => [id, -n])), now);
    return rows.filter((x) => this.tables.has(x.table)).map(({ table, doc }) => ({ table, id: doc._id, before: doc, after: null }));
  }

  private changesOf(st: Pick<MutationState, "changes">): RowChange[] {
    // A row inserted and deleted by the same mutation is no change at all (nor is an aggregate that came back).
    return [...st.changes.values()].filter(
      (c) => (c.before || c.after) && (this.tables.has(c.table) || !c.before || !c.after || stringifyValue(c.before) !== stringifyValue(c.after)),
    );
  }
  /** What a mutation that answered `value` did. */
  private mutationResult(st: MutationState, value: unknown): MutationResult {
    return { value, changes: this.changesOf(st), scheduled: st.scheduled, cancelled: st.cancelled, files: st.files.touched, usage: st.tx.usage, ...(st.cmds.n ? { authCommands: st.cmds.n } : {}) };
  }

  private mutate(fnName: string, fn: AnyRegisteredFunction, args: unknown, ctx: AuthCtx | undefined, lateCtx?: () => boolean): MutationResult {
    const st = this.mutationState(fn, ctx);
    // The module-level env (env.ts): only `publicEnv` vars, for the handler, its nested calls and triggers.
    let value: unknown;
    let late = false;
    this.mutating = true;
    try {
      value = deterministicSection("mutation", fnName, () => this.mutateIn(fnName, fn, args, st));
      // The test harness can keep an unsplit ctx alive. A range's admission ends with the turn.
      late = !this.rangeEngine && lateCtx?.() === true;
    } finally {
      this.mutating = false;
      const u = st.tx.usage;
      if (st.appTx) addUsage(u, st.appTx.usage);
      // (Bodies twice: each is also held as the string or bytes it came as, see BLOB_MUTATION_BYTES.)
      this.batchBytes += u.bytesRead + u.bytesWritten + u.scheduledFunctionArgsBytes + st.tx.blobs.bytes;
      // (One that threw, in a flush for example, rolls back: its ctx never goes on.)
      if (!late) {
        st.tx.ended = fnName;
        if (st.appTx) st.appTx.ended = fnName;
      }
      st.tx.rangeSql?.check();
    }
    if (st.tx.rangeSql) value = st.tx.rangeSql.answer(fnName, value);
    const result = this.mutationResult(st, value);
    if (!late) return result;
    // (`result` has those so far.)
    st.changes.clear();
    const lateChanges = (): RowChange[] => {
      const out = this.changesOf(st);
      st.changes.clear();
      return out;
    };
    return { ...result, lateChanges };
  }

  /** Runs one mutation handler on the shared state (top-level or nested through `ctx.runMutation`). */
  private mutateIn(fnName: string, fn: AnyRegisteredFunction, args: unknown, st: MutationState): unknown {
    const shape = fn.e2ee ? this.e2eeArgs(fnName, fn, args) : fn.args;
    args = withDefaults(shape, args ?? {});
    this.checkArgs(fnName, shape, args);
    const auth = checkShard(fnName, fn.shard, this.shardName(), args, st.auth, { ...this.operatorCheck, now: st.now });
    if (auth?.identity?.operator) st.tx.rangeSql?.access?.refuse("operator");
    if (auth !== st.auth) st = { ...st, auth };
    // The replication applier (replica.ts) alone may write replica tables; its triggers' ctx may not. It runs in a
    // scope that also sees component tables, so a component's `.replicated()` table is copied like an app's.
    const applier = isReplicaApplier(fn);
    const scope = applier ? this.scopes.applier : this.scopeOf(fnName);
    const c = this.mutationCtx(scope, st, applier);
    c.fail = failApi(fn);
    try {
      const value = answerOf(fn.handler(c, args ?? {}));
      if (isThenable(value)) {
        Promise.resolve(value).catch(() => {});
        throw new EmberError("AsyncHandler", `Mutation ${fnName} returned a Promise: mutation handlers must be synchronous`);
      }
      this.checkReturns(fnName, fn.returns, value);
      this.flushTxn(st);
      return value;
    } finally {
      st.txn.close();
    }
  }

  /** Flushes the call's transaction states (txn.ts), each with the ctx a trigger gets, counted as a trigger run. */
  private flushTxn(st: MutationState): void {
    this.renewApp(st);
    st.txn.flush(
      () => this.triggerCtx(st, "flushCtx"),
      (slot, retained, flush) => {
        const tx = st.appTx ?? st.tx;
        const { triggerRuns } = tx.limits;
        if (++st.runs.n > triggerRuns) {
          throw new EmberError("TriggerLoop", `Too many trigger runs and flushes in one mutation (limit ${triggerRuns}): the flush of ${slot} keeps filling a state that flushes again`);
        }
        const was = tx.writesRetained;
        tx.writesRetained ||= retained;
        try {
          flush();
        } finally {
          tx.writesRetained = was;
        }
      },
    );
  }

  /** In the replication applier: the app's budget starts again. What it copies may be of any size, and that is not a trigger's doing. */
  private renewApp(st: MutationState): void {
    if (!st.appTx) return;
    addUsage(st.tx.usage, st.appTx.usage);
    st.runs.n = 0;
  }

  /** App scope, the mutation's transaction, identity, clock and random; one level deeper for nested calls. */
  private triggerCtx(st: MutationState, of: "flushCtx" | "trigger"): Record<string, unknown> {
    return (st.txn[of] ??= this.mutationCtx(this.scopes.root, { ...st, tx: st.appTx ?? st.tx, appTx: undefined, depth: st.depth + 1 }, false, of === "trigger"));
  }

  /**
   * Runs `fn` in a savepoint (nested `ctx.runMutation`, `ctx.sql.transaction`, a write with triggers): when it throws,
   * the savepoint rolls back and `st` is put back as it was (changes, jobs, the read cache, the trigger queue).
   * Changes are undone from their journal (`ChangeMap`), so a savepoint costs O(what it changed), not O(changes).
   */
  private savepoint<R>(st: MutationState, fn: () => R): R {
    const changes = st.changes as ChangeMap;
    const mark = changes.begin();
    const scheduled = st.scheduled.length ? [...st.scheduled] : [];
    const cancelled = st.cancelled.length ? [...st.cancelled] : [];
    const queued = st.trig?.queue.length ?? 0;
    const cmds = st.cmds.n;
    const { gets } = st.txn.clock;
    try {
      return this.transaction(fn);
    } catch (e) {
      // The savepoint undid the writes: rows read after writing them are stale.
      st.tx.rows?.clear();
      // Its commands' rows went with them (and the tables, if it created them: the next command creates them again).
      st.cmds.n = cmds;
      st.cmds.ready = false;
      changes.rollback(mark);
      // (Not `splice(..., ...scheduled)`: as many arguments as a large group's triggers scheduled jobs overflow the stack.)
      st.scheduled.length = 0;
      for (const j of scheduled) st.scheduled.push(j);
      st.cancelled.length = 0;
      for (const id of cancelled) st.cancelled.push(id);
      if (st.trig && st.trig.queue.length > queued) st.trig.queue.length = queued;
      st.txn.rollback(gets);
      throw e;
    } finally {
      changes.end();
    }
  }

  /**
   * The trigger side of an app-scope writer: enqueue each row write, drain before the outermost write returns.
   * `inTrigger`: the writer of a trigger's own ctx, whose writes do not run the `nested: false` ones.
   */
  private triggerHooks(st: MutationState, inTrigger: boolean): TriggerHooks | undefined {
    const trig = st.trig;
    if (!trig) return undefined;
    return {
      has: (table) => this.triggers.has(table),
      enqueue: (table, change) => {
        // (The first runs with this one, each after it with a copy made before any has run.)
        let isGiven = false;
        for (const fn of this.triggers.get(table)!) {
          if (inTrigger && skipsNested(fn)) continue;
          trig.queue.push({ fn, change: isGiven ? (handOver(change) as Change) : change });
          isGiven = true;
        }
      },
      // Every write with triggers gets its savepoint, also inside a trigger (a trigger catching its own write's error
      // gets that write and what it enqueued undone). Inside a trigger the loop already running drains what this
      // write enqueues (FIFO, no interleaving); the outermost write drains before it returns.
      write: (op) => {
        this.renewApp(st);
        return this.savepoint(st, () =>
          st.txn.alone(
            () => {
              const r = op();
              if (!trig.draining) this.drainTriggers(st, trig);
              return r;
            },
            () => this.flushTxn(st),
          ),
        );
      },
    };
  }

  private drainTriggers(st: MutationState, trig: TriggerState): void {
    if (!trig.queue.length) return;
    trig.draining = true;
    try {
      // The queue grows while it drains: writes made by a trigger fire theirs after the ones already queued.
      for (let i = 0; i < trig.queue.length; i++) {
        const { triggerRuns } = (st.appTx ?? st.tx).limits;
        if (++st.runs.n > triggerRuns) {
          throw new EmberError("TriggerLoop", `Too many trigger runs in one mutation (limit ${triggerRuns}): a trigger's writes keep firing triggers`);
        }
        const { fn, change } = trig.queue[i]!;
        const r = fn(this.triggerCtx(st, "trigger"), change);
        if (isThenable(r)) {
          Promise.resolve(r).catch(() => {});
          throw new EmberError("AsyncHandler", `A trigger of ${this.tableOfId(String(change.id)) ?? "a table"} returned a Promise: triggers must be synchronous`);
        }
      }
    } finally {
      trig.draining = false;
      trig.queue.length = 0;
    }
  }

  /**
   * The ctx of a mutation handler (or of a trigger) running in `scope` on the shared state `st`. Plain data properties
   * (an object literal with getters is built on V8's slow path: ~300 ns for the first accessor pair, more than the
   * members cost), each built without intermediate objects; what is behind them (`FileStore`, the `ctx.sql` refusal
   * cache) is created on first use.
   */
  private mutationCtx(scope: Scope, st: MutationState, applier = false, inTrigger = false): Record<string, unknown> {
    // One exec for `_files` statements, shared by `ctx.db` (refcounts) and `ctx.storage`.
    const filesExec: Tx["exec"] = (sql, ...params) => {
      st.files.touched = true;
      return st.tx.exec(sql, ...params);
    };
    const db = this.mutationDb(scope, st, applier, filesExec, inTrigger);
    const c: Record<string, unknown> = {
      db,
      auth: this.authOf(st.auth, scope, db),
      now: st.now,
      random: st.random,
      scheduler: this.mutationScheduler(scope, st),
      storage: this.mutationStorage(st, filesExec),
      blobs: { ...this.blobReader(st), references: (ref) => (alive(st.tx), new BlobBodies(st.tx.exec, this.storageOpts).references(ref)), backlog: () => new BlobBodies((s, ...p) => this.driver.exec(s, ...p).rows, this.storageOpts, this.blobBacklog).backlogSize() } satisfies MutationBlobs,
      tokens: { mint: (options: TokenMintOptions) => this.mintToken(scope, st, options) },
      runQuery: (ref: unknown, a?: unknown) => {
        this.checkDepth(st);
        const target = this.resolveCall(scope, ref, "query");
        return nestedCall(() => handOver(this.query(target.name, target.fn, handOver(a ?? {}), { tx: st.tx, now: st.now, auth: st.auth, touched: undefined, depth: st.depth + 1 })));
      },
      // Same transaction, inside a savepoint: a failing callee is undone alone (and the caller may catch).
      runMutation: (ref: unknown, a?: unknown) => {
        this.checkDepth(st);
        const target = this.resolveCall(scope, ref, "mutation");
        return nestedCall(() => handOver(this.savepoint(st, () => keepScope(() => this.mutateIn(target.name, target.fn, handOver(a ?? {}), { ...st, depth: st.depth + 1, txn: st.txn.nested() })))));
      },
      sql: this.privateSqlCtx(st),
      meta: st.tx.meta,
      shard: this.shardName() ?? undefined,
      authCommands: this.authCommandsOf(scope, st),
      txn: scope === this.scopes.root ? txnOf(st) : NO_TXN,
    };
    st.tx.rangeSql?.access?.restrict(c);
    const component = this.componentInfo(scope);
    if (component) c.component = component;
    if (applier) {
      const x = c as Record<symbol, unknown>;
      x[REPLICA_SQL] = (statement: string, ...params: SqlValue[]) => st.tx.exec(statement, ...params);
      x[REPLICA_PART] = <T>(fn: () => T): T => this.savepoint(st, fn);
      // The map as this transaction sees it, or `next` in its place. Read again by each call of the applier before it
      // relies on it: a call that failed took its numbers out of storage, not out of the memory of this engine.
      x[REPLICA_FOREIGN] = (next?: ForeignIds): ForeignIds | undefined => {
        if (next) {
          st.tx.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, FOREIGN_IDS_META, JSON.stringify(next));
          for (const n of Object.keys(next.convex ?? {})) {
            if (this.foreign?.convex?.[n] !== undefined) continue;
            const doc = { _id: n, _creationTime: st.now } as unknown as Doc;
            st.changes.set(`${FOREIGN_NUMBERS}:${n}`, { table: FOREIGN_NUMBERS, id: n, before: null, after: doc });
          }
          this.foreign = next;
        } else this.refreshForeign();
        return this.foreign;
      };
      x[REPLICA_FLUSH] = (): void => this.flushTxn(st);
    }
    return c;
  }

  /** `ctx.tokens.mint` of a mutation (docs/design/routing.md §2). The nonce is never `ctx.random()`, which a client can replay. */
  private mintToken(scope: Scope, st: MutationState, options: TokenMintOptions): MintedToken {
    alive(st.tx);
    const shard = this.shardName();
    if (!shard) throw new EmberError("InvalidFunction", "ctx.tokens.mint: this shard's name is not known yet");
    return mintToken(this.tokenKeys(), { shard, component: scope.path.join("/"), now: st.now }, options);
  }

  private checkDepth(st: MutationState): void {
    alive(st.tx);
    if (st.depth >= MAX_CALL_DEPTH) throw new EmberError("InvalidFunction", `Too many nested calls (limit ${MAX_CALL_DEPTH})`);
  }

  /**
   * `ctx.db` of a mutation. Components never reach the app's tables, and only app tables have triggers. `inTrigger`:
   * the ctx of a trigger (not of a flush, nor of a mutation it runs).
   */
  private mutationDb(scope: Scope, st: MutationState, applier: boolean, filesExec: Tx["exec"], inTrigger: boolean) {
    // (Replica tables too: their changes fire the app's triggers when the applier writes them.)
    return this.writer(st.tx, st.now, st.random, st.changes, scope, filesExec, scope === this.scopes.root || scope === this.scopes.applier ? this.triggerHooks(st, inTrigger) : undefined, applier, (op) => this.savepoint(st, op));
  }

  /**
   * `ctx.authCommands` of a mutation (#235, docs/design/auth-commands.md §2, §4.1): each call writes its row to
   * `_ember_auth_commands` in this transaction (a savepoint that rolls back takes it away), counted in the
   * transaction's rows and bytes. The app's own functions only: not in component functions in v1.
   */
  private authCommandsOf(scope: Scope, st: MutationState): AuthCommands {
    if (scope !== this.scopes.root) return unavailableAuthCommands("outside the app's own mutations: not in component functions (v1, docs/design/auth-commands.md §2)");
    return authCommandsCtx(() => ({
      // The source the key's hash is bound to (§6.3): the shard's own name (the runtime sends the same with the rows).
      // A shard that does not know its name yet refuses a keyed command (`prepareAuthCommand`).
      source: this.shardName() ?? "",
      now: st.now,
      shards: this.authShards(),
      resolveOnComplete: (ref) => this.onCompleteName(scope, ref),
      insert: (c, onComplete) => this.insertAuthCommand(st, c, onComplete),
      warnNotRoutable: (c, why) => this.warnNotRoutable(c, why),
    }));
  }

  /** `opts.onComplete`: an internal mutation of the app, by its absolute name (the job runs it with the result, §6.1). */
  private onCompleteName(scope: Scope, ref: unknown): string {
    let r: ReturnType<typeof resolveReference>;
    let f: AnyRegisteredFunction | RegisteredHttpAction;
    try {
      r = resolveReference(scope.path, ref as AnyFunctionReference);
      f = checkAccess(this.functions, r);
    } catch (e) {
      if ((e as { code?: unknown }).code === "Forbidden") throw e;
      throw new EmberError("FunctionNotFound", `authCommands: onComplete ${String(ref)} is not a function of this app`);
    }
    if (f.type !== "mutation" || f.visibility !== "internal") throw new EmberError("InvalidFunction", `authCommands: onComplete ${r.name} must be an internal mutation`);
    return r.name;
  }

  private insertAuthCommand(st: MutationState, c: PreparedAuthCommand, onComplete: string | null): void {
    alive(st.tx);
    if (!st.cmds.ready) {
      for (const ddl of AUTH_COMMANDS_DDL) this.driver.exec(ddl);
      st.cmds.ready = true;
    }
    const usage = st.tx.usage;
    // The row's bytes count against the transaction's limit, like a document's (§4.1); its rows through `exec`.
    usage.bytesWritten += c.bytes;
    if (usage.bytesWritten > usage.limits.bytesWritten) throw new EmberError("TooManyBytesWritten", `Too many bytes written in one transaction (limit ${usage.limits.bytesWritten})`);
    // The target (§4.2): 0 at N = 1; the tag's or the root create's bucket; NULL while the alarm has a directory key to
    // resolve (`key_kind`/`key`, D(key) needs an async HMAC).
    const key = c.route.rule === "key" ? c.route : null;
    st.tx.exec(AUTH_COMMAND_INSERT_SQL, c.id, c.target, key?.kind ?? null, key?.key ?? null, c.model, c.op, c.whereJson, c.dataJson, onComplete, st.now, st.now);
    // The insert above did nothing if the key's first command is still pending (§6.3): it must be this one.
    const pending = c.key === undefined ? undefined : st.tx.exec(AUTH_COMMAND_PENDING_SQL, c.id)[0];
    if (pending && authCommandContent(pending as never) !== authCommandContent({ model: c.model, op: c.op, where: c.whereJson, data: c.dataJson })) {
      throw new EmberError("CommandKeyReused", `authCommands.${c.model}.${c.op}: opts.key ${JSON.stringify(c.key)} names a pending command with other content: give each command its own key`);
    }
    st.cmds.n++;
  }

  /** Rule 4 at N = 1 (§4.2, auth-sharding.md §10.1 Q9): a dev-time warning, once per (model, op, fields) per engine. */
  private warnNotRoutable(c: PreparedAuthCommand, why: string): void {
    const k = `${c.model}.${c.op}(${c.where.map((w) => w.field).join(",")})`;
    if (this.notRoutableWarned.has(k) || this.notRoutableWarned.size >= 64) return;
    this.notRoutableWarned.add(k);
    console.warn(`ember: CommandNotRoutable: authCommands.${c.model}.${c.op}: ${why}. It runs with one Auth shard; with ember.shards > 1 it throws (docs/design/auth-commands.md §4.2).`);
  }

  private readonly notRoutableWarned = new Set<string>();

  /** `ctx.storage` of a mutation (its `FileStore` on first use). */
  private mutationStorage(st: MutationState, filesExec: Tx["exec"]): StorageWriter {
    const { now } = st;
    let fileStore: FileStore | undefined;
    const files = () => {
      alive(st.tx);
      return (fileStore ??= new FileStore(filesExec, this.storageOpts));
    };
    // `storageReader`'s two methods, written out: no object to spread.
    return {
      getUrl: (id, o) => files().getUrl(id, o ?? {}, now),
      getMetadata: (id) => files().getMetadata(id),
      generateUploadUrl: (o) => files().generateUploadUrl(o ?? {}, now),
      delete: (id, o) => files().delete(id, now, o),
      stored: (sha256) => files().stored(sha256),
    };
  }

  /** `ctx.scheduler` of a mutation: what it schedules or cancels goes in `st` (written with its commit). */
  private mutationScheduler(scope: Scope, st: MutationState) {
    const { now, random, scheduled, cancelled } = st;
    const schedule = (runAt: number, ref: unknown, given: unknown): string => {
      alive(st.tx);
      // (The runtime encodes them with the commit: until then the caller may change what it gave.)
      const jobArgs = handOver(given ?? {});
      // Names resolve relative to the scheduling scope; the job stores the absolute name (and so runs in its scope).
      const r = resolveReference(scope.path, ref as AnyFunctionReference);
      const target = r.name;
      let f: AnyRegisteredFunction | RegisteredHttpAction;
      try {
        f = checkAccess(this.functions, r);
      } catch (e) {
        if (isRuntimeFunction(target)) throw e;
        throw new EmberError("FunctionNotFound", `Cannot schedule ${target}: function not found`);
      }
      if (f.type !== "mutation" && f.type !== "action") throw new EmberError("InvalidFunction", `Cannot schedule ${target}: only mutations and actions can be scheduled`);
      this.checkArgs(target, f.e2ee ? this.e2eeArgs(target, f, jobArgs) : f.args, jobArgs);
      if (!Number.isFinite(runAt)) throw new EmberError("ValidationError", "Scheduled time must be a finite number");
      const usage = st.tx.usage;
      usage.functionsScheduled++;
      usage.scheduledFunctionArgsBytes += valueSize(jobArgs);
      const id = makeId("job", now, random);
      scheduled.push({ id, fn: target, args: jobArgs, runAt, kind: f.type });
      return id;
    };
    const reader = this.schedulerReader(st.tx, undefined, { scheduled, cancelled, now });
    return {
      runAfter: (delayMs: number, ref: unknown, jobArgs?: unknown) => schedule(now + Math.max(0, delayMs), ref, jobArgs),
      runAt: (ts: number | Date, ref: unknown, jobArgs?: unknown) => schedule(ts instanceof Date ? ts.getTime() : ts, ref, jobArgs),
      cancel: (id: string) => {
        alive(st.tx);
        if (typeof id !== "string" || !id) throw new EmberError("ValidationError", "scheduler.cancel() needs a job id");
        const i = scheduled.findIndex((j) => j.id === id);
        if (i >= 0) scheduled.splice(i, 1);
        else if (!cancelled.includes(id)) cancelled.push(id);
      },
      // The reader's methods, not a spread of it (no copy of an object per mutation).
      get: reader.get,
      list: reader.list,
    };
  }

  /** `ctx.sql`: the app's private tables, in this transaction (`SchemaOptions.privateSql`). */
  private privateSqlCtx(st: MutationState): PrivateSqlCtx {
    if (st.tx.rangeSql) return st.tx.rangeSql.privateSql;
    // Without private tables both calls refuse, whatever the state: one object for every call.
    if (!this.privateSql) return NO_PRIVATE_SQL;
    const { tx } = st;
    // The verdict depends on the statement text alone (the tables are fixed): a mutation that runs the same
    // statements every time tokenizes each once per engine.
    const refused = (statement: string): string | undefined => {
      const cache = this.refusals;
      if (cache.has(statement)) return cache.get(statement)!.name;
      const name = privateSqlRefusal(statement, this.privateSql!.tables, (this.tableNames ??= [...this.tables.keys()]));
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(statement, { name });
      return name;
    };
    return {
      exec: (statement, ...params) => {
        if (!this.privateSql) throw new EmberError("PrivateSql", "ctx.sql needs defineSchema({ privateSql })");
        const name = refused(statement);
        if (name !== undefined) throw new EmberError("PrivateSql", `ctx.sql refused ${name}: only one statement over the app's private tables`);
        return tx.exec(statement, ...params);
      },
      transaction: (fn) => {
        if (!this.privateSql) throw new EmberError("PrivateSql", "ctx.sql needs defineSchema({ privateSql })");
        alive(st.tx);
        return this.savepoint(st, fn);
      },
    };
  }

  // ------------------------------------------------------------------------------------------ reactivity

  matches(readSet: ReadSet, changes: RowChange[]): boolean {
    const helpers: MatchHelpers = { field: (doc, path) => fieldOf(doc, path) };
    for (const change of changes) {
      const keyCache = new Map<string, [KeySpan | null, KeySpan | null]>();
      for (const entry of readSet) {
        if (entry.table !== change.table) continue;
        if (entry.kind === "db") {
          const fields = readSetFields(this.manifest, entry.table, entry.index);
          if (!fields) return true;
          let keys = keyCache.get(entry.index);
          if (!keys) {
            // A sparse index: a version missing one of its fields is in no range of it (null).
            const sparse = readSetSparse(this.manifest, entry.table, entry.index);
            keys = [change.before ? keySpan(change.before, fields, sparse) : null, change.after ? keySpan(change.after, fields, sparse) : null];
            keyCache.set(entry.index, keys);
          }
          // Before in range: the row may leave (or change inside) the result; after in range: it may enter.
          const [kb, ka] = keys;
          if (kb && spanMeets(kb, entry.lo, entry.hi) && passes(entry.filter, change.before!)) return true;
          if (ka && spanMeets(ka, entry.lo, entry.hi) && passes(entry.filter, change.after!)) return true;
        } else {
          if (!this.tables.has(entry.table)) return true;
          const kind = this.kinds.get(entry.kind);
          if (!kind?.matchesChange || kind.matchesChange(entry, change, helpers)) return true;
        }
      }
    }
    return false;
  }
}

/**
 * `ctx.db.sql` inside a component: the statement names logical tables; each one becomes a CTE over its physical
 * table (`WITH "buckets" AS NOT MATERIALIZED (SELECT * FROM "rl$buckets") ...`), merged with the statement's own
 * WITH clause.
 */
function scopedSql(sql: string, logicalTables: string[], scope: Scope): string {
  if (!logicalTables.length) return sql;
  const ctes = logicalTables.map((l) => `"${l}" AS NOT MATERIALIZED (SELECT * FROM "${scope.tables.get(l)!.replace(/"/g, '""')}")`).join(", ");
  const m = /^\s*WITH(\s+RECURSIVE)?\s/i.exec(sql);
  if (m) return `WITH${m[1] ? " RECURSIVE" : ""} ${ctes}, ${sql.slice(m[0].length)}`;
  return `WITH ${ctes} ${sql}`;
}

/**
 * One pass over `statement`, following SQLite's quoting: string literals ('...', with '' inside) become numbered
 * placeholders `'#n'` (their text in `literals`), comments (`--` to the end of the line, and block comments) become a
 * space, and quoted identifiers ("...", `...`, [...]) are kept as they are. A `--` or `/*` inside quotes is text, and
 * quotes inside comments are not quotes. An unterminated quote or comment runs to the end, as SQLite reads it.
 */
export function scanSqlText(statement: string): { skeleton: string; literals: string[] } {
  const literals: string[] = [];
  let out = "";
  let i = 0;
  const n = statement.length;
  while (i < n) {
    const c = statement[i]!;
    const next = statement[i + 1];
    if (c === "-" && next === "-") {
      const end = statement.indexOf("\n", i);
      i = end === -1 ? n : end;
      out += " ";
    } else if (c === "/" && next === "*") {
      const end = statement.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
    } else if (c === "'") {
      let j = i + 1;
      let text = "";
      while (j < n) {
        if (statement[j] === "'") {
          if (statement[j + 1] === "'") {
            text += "'";
            j += 2;
            continue;
          }
          break;
        }
        text += statement[j];
        j++;
      }
      out += `'#${literals.length}'`;
      literals.push(text);
      i = j + 1;
    } else if (c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      while (j < n) {
        if (statement[j] === close) {
          if (close !== "]" && statement[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      out += statement.slice(i, Math.min(j + 1, n));
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return { skeleton: out, literals };
}

/**
 * Why `ctx.sql` refuses `statement`, or undefined. An allowlist: every table the statement reads or writes (after
 * FROM, JOIN, INTO, UPDATE, TABLE or an index's ON) must be one of the app's private `tables` (or a CTE the statement
 * defines), compared without case as SQLite does. One statement only (no `;`), no comma joins (use JOIN), and nothing
 * that reaches past the app's tables: SQLite's own (`sqlite_*`), pragmas, ATTACH, Ember's (`_*`), components' (`$`).
 */
export function privateSqlRefusal(statement: string, tables: readonly string[], schemaTables: readonly string[] = []): string | undefined {
  const { skeleton, literals } = scanSqlText(statement);
  // SQLite takes a single-quoted string as a table name where it expects one (`from 'notes'`, an index's `on 'x'`).
  const quoted =
    /\b(?:from|join|into|update|table)\s*(?:only\s+)?'#(\d+)'/i.exec(skeleton) ??
    /\bindex\b[\s\S]*?\bon\s+'#(\d+)'/i.exec(skeleton);
  if (quoted) return `'${literals[Number(quoted[1])]}'`;
  if (skeleton.replace(/;\s*$/, "").includes(";")) return "a second statement";
  if (/\b(pragma|attach|detach|vacuum)\b/i.test(skeleton)) return "a pragma or ATTACH";
  if (/\bsqlite_|\bpragma_|\$/i.test(skeleton)) return "SQLite's own tables";
  const allowed = new Set(tables.map((t) => t.toLowerCase()));
  // CTE names the statement defines (`with x as (...), y as (...)`).
  for (const m of skeleton.matchAll(/(?:\bwith\s+(?:recursive\s+)?|,\s*)("?)([A-Za-z_][A-Za-z0-9_]*)\1\s*(?:\([^)]*\)\s*)?as\s*\(/gi)) {
    const cte = m[2]!.toLowerCase();
    // A CTE named like a schema table (or an Ember internal) would let the allowlist pass a name SQLite may resolve
    // to the real table elsewhere in the statement.
    if (cte.startsWith("_") || schemaTables.some((t) => t.toLowerCase() === cte)) return m[2];
    allowed.add(cte);
  }
  // No DDL here (create, drop, alter, triggers, reindex): the schema's `privateSql.ddl` is checked and run by
  // `migrate()`; at run time a statement only reads and writes rows.
  if (/\b(create|drop|alter|reindex|trigger)\b/i.test(skeleton)) return "DDL";
  // Schema-qualified names (`main.notes`, `temp.x`) could reach any table whatever the name after the dot.
  if (/\b(main|temp)\s*\./i.test(skeleton)) return "a qualified name";
  const ident = `(?:"((?:[^"]|"")+)"|\\[([^\\]]+)\\]|\`([^\`]+)\`|([A-Za-z_][A-Za-z0-9_]*))`;
  const target = new RegExp(`\\b(?:from|join|into|update|table)\\s*(\\(\\s*)?(?:only\\s+)?${ident}`, "gi");
  for (const m of skeleton.matchAll(target)) {
    const name = (m[2] ?? m[3] ?? m[4] ?? m[5]!).replace(/""/g, '"');
    const before = skeleton.slice(0, m.index);
    const after = skeleton.slice(m.index! + m[0].length);
    // `on conflict (...) do update set ...`: an upsert's own clause, not another table.
    if (/^update/i.test(m[0]) && /\bdo\s+$/i.test(before)) continue;
    // `from (select ...)`: a subquery, whose own FROM is checked in turn. Any other parenthesis (`from (ledger)`,
    // a parenthesized join) names a table this check would not see whole: refused.
    if (m[1] !== undefined) {
      if (/^(select|with|values)$/i.test(name)) continue;
      return "a parenthesized table";
    }
    // `x.y` after FROM: a qualified name, whatever `x` is.
    if (/^\s*\./.test(after)) return "a qualified name";
    if (name.startsWith("_") || !allowed.has(name.toLowerCase())) return name;
  }
  // A backstop for whatever shape the checks above miss (comma joins after a subquery, nesting): a schema table named
  // anywhere in the statement, as a bare or quoted identifier and in any case, is refused. Nothing else can be read:
  // SQLite knows no table but the schema's, Ember's (`_*`, `$`), its own (`sqlite_*`) and the private ones, and no DDL
  // gets this far. (So a private column may not share a schema table's name.)
  const schema = new Set(schemaTables.map((t) => t.toLowerCase()));
  for (const m of skeleton.matchAll(/"((?:[^"]|"")+)"|\[([^\]]+)\]|`([^`]+)`|\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const word = (m[1] ?? m[2] ?? m[3] ?? m[4]!).replace(/""/g, '"').toLowerCase();
    // Ember's own tables all start with "_" (`_jobs`, `_ember_*`, files): refused wherever they are named.
    if (schema.has(word) || word.startsWith("_")) return word;
  }
  // SQLite also takes a single-quoted string as a table name wherever it expects one (`from ledger, 'notes'`): a
  // literal whose whole text is a schema table's name is refused too (a value that is exactly a table name is not
  // worth the hole).
  for (const literal of literals) {
    const text = literal.trim().toLowerCase();
    if (schema.has(text) || text.startsWith("_") || text.startsWith("sqlite_")) return `'${literal}'`;
  }
  // `from a, b`: the second table would go unchecked.
  if (/\bfrom\s+[^\s(,]+(?:\s+(?:as\s+)?[A-Za-z_][A-Za-z0-9_]*)?\s*,/i.test(skeleton)) return "a comma join";
  return undefined;
}

