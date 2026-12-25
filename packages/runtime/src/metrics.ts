// Telemetry (PLAN §14, §21): per-execution metrics to Workers Analytics Engine and the shard catalog in the account
// registry. Both are optional: with no binding every call here is a cheap no-op, and nothing here ever throws into
// the caller (telemetry must not fail a query or a mutation).
//
// Analytics Engine data point (dataset bound as EMBER_METRICS; one dataset per account, default `ember_metrics`):
//   index1  = "<project>/<env>"                                 (sampling key)
//   blob1   = project      blob2 = env       blob3 = shard kind   blob4 = fn
//   blob5   = kind ("query" | "subscription" | "mutation" | "job" | "action")
//   blob6   = status ("ok" | "error")       blob7 = error code ("" when ok)        blob8 = shard name
//   blob9   = timing: what durationMs measures (see `Timing`; "" on points written before it existed)
//   double1 = durationMs   double2 = rowsRead   double3 = rowsWritten   double4 = bytesOut
//   double5 = weight (1 / sample rate: SUM(_sample_interval * double5) estimates the execution count)
//   double6 = documentsRead
//   double7 / double8 / double9 = fraction of the call's limit used: rowsRead / documentsRead / rowsWritten (0..1;
//             1 when the call failed on that limit; 0 on points written before limits were reported). The dashboard
//             warns from 0.7 on (`limitWarnings` of @freecorps/ember-server).
//   double10 / double11 / double12 = RPCs to the singleton Durable Objects made by the operation: `global:main` /
//             System / Auth (singletons.ts, PLAN D16; 0 in steady state; 0 on points written before they existed).
//             A shard's reply carries the counts of its side back to the Worker that writes the point; a queued
//             mutation carries its own to its commit point (singletons.ts "Attribution").
//   double13 = RPCs to the directory root (`root`, #218 slice 8): a bucket's `_dir.reassert` point carries its one
//             `dirOccupy`; 0 on every sharded operation (PLAN D16) and on points written before it existed.
//   double14 / double15 = 0 (the positions queue send events use, below).
//   double16 / double17 = fraction of the call's limit used: bytesRead / bytesWritten (#236; like double7..9). Written
//             only when one of them is above 0 (the point has 13 doubles otherwise): a missing double reads 0.
//
// Queue sends (#219, `recordQueueEvent`): a point with `blob5 = "queue"` per send that fell back to partition 0 or
// failed (no point on a successful send to its own partition), not sampled. Execution queries exclude it (as RUM's `blob5 = "rum"`):
//   blob1..9 = project, env, shard kind, queue ("actions" | "indexing"), "queue", event ("fallback" | "send_failed"),
//              error code ("" on a fallback), shard name, ""
//   double1..12 = 0 (double5, the execution weight, is 0: an execution count over these points adds 0)
//   double13 = partition sent to   double14 = the shard's partition (differs on a fallback)   double15 = messages
//
// Outbox lineages (#396, `recordLineageEvent`): a point with `blob5 = "lineage"` per lineage epoch an Auth shard's outbox
// mints at N Auth shards, not sampled (a mint costs app shards a reconcile of the users they hold from it: how often the
// platform's generation moves without a restore is read here, `blob6 = "generation"`):
//   blob1..9 = project, env, "auth", "outbox" (profile sync) | "sessions", "lineage", why ("first" | "rebuilt" | "generation" | "unreadable" |
//              "self-check" | "refused"), "", the Auth shard ("auth:<k>"), the epoch
//   double1..12 = 0   double13 = the Auth shard's number
//
// Refused routable tokens (#248, `recordTokenEvent`): a point with `blob5 = "token"` per `ctx.tokens.verify` that refused one,
// sampled as executions are (anybody can send tokens that are refused), never the token:
//   blob1..9 = project, env, "", "", "token", why ("invalid" | "ahead": a newer key generation than this Worker's |
//              "expired"), "", "", ""
//   double1..12 = 0   double13 = weight (1 / sample rate; double5, the execution weight, is 0)
//
// Pre-warms that did not wake their shard (#243, `recordPrewarmEvent`): a point with `blob5 = "prewarm"` per one that failed
// or took too long, sampled as executions are (a deployment in trouble fails every one):
//   blob1..9 = project, env, shard kind, "", "prewarm", why ("failed" | "timeout"), "", shard name, ""
//   double1..12 = 0   double13 = weight (1 / sample rate; double5, the execution weight, is 0)
//
// Failed deliveries to the index buckets (#706, `recordDeliveryEvent`): a point with `blob5 = "delivery"` per lane (an index in a
// bucket) whose call got no answer, was refused or threw, sampled as executions are (a bucket in trouble fails every shard's), 100 a run at most:
//   blob1..9 = project, env, shard kind, index, "delivery", why ("time-out" | "refused" | "threw"), error code, shard name, ""
//   double1..12 = 0   double13 = weight (1 / sample rate; double5, the execution weight, is 0)   double14 = the bucket
//   double15 = the lane's failures in a row, this one included (1: a delivery that needs more than one attempt)
//   double16 = how long the call was under way, in ms
//
// Sampling: EMBER_METRICS_SAMPLE (Worker var, 0..1, default 1). Errors are always written.
// EMBER_TRACE = "1" also logs one `ember:exec {json}` line per execution (what `ember logs --fn/--shard` filters on).
//
// Shard catalog: each shard upserts {kind, key, schemaVersion, dbSize, lastWrite} into the `shards` table of the
// account registry (D1 `ember-registry`) through the EMBER_REGISTRY binding — after a migration and from the hourly
// maintenance alarm, at most once per CATALOG_MIN_INTERVAL_MS otherwise. A direct D1 binding was chosen over a Queue:
// one tiny upsert per shard per hour needs no consumer, no extra queue per account, and the DO can await it in its
// alarm (failures are logged and retried on the next report).

import { usageFractions, type LimitCounter, type UsageCounts } from "@freecorps/ember-server";
import { addSingletonCounts, takeSingletonCounts, type SingletonCounts } from "./singletons.ts";

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(point?: { indexes?: (string | null)[]; blobs?: (string | null)[]; doubles?: number[] }): void;
}

/** Subset of `D1Database` used for the catalog (lets tests pass a fake). */
export interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
}

/**
 * `directory`: an RPC or alarm of the bucketed shard catalog's directory objects (#218 slice 7a′1, catalog §7.1), whose
 * shard is `_dir:<b>` or `_dir:root` (shard kind `_dir`). Readers leave them out of totals by default.
 */
export type ExecutionKind = "query" | "subscription" | "mutation" | "job" | "action" | "directory";

/**
 * What `durationMs` measures. In production the Workers clock only advances on I/O (Spectre mitigation), so
 * synchronous SQLite work inside the Durable Object reads as 0 ms; every duration is therefore wall time taken
 * where the clock does move:
 * - "rpc": in the Worker (HTTP `/api/query|mutation`, or an action's `runQuery`/`runMutation`), around the RPC to
 *   the shard: network hop to the DO + waiting in its input queue / group commit + execution + (mutations) the
 *   durable commit the RPC reply waits for. The DO adds the row counts to the reply; it does not write a point.
 * - "commit": in the DO, from the moment a mutation was received (WebSocket `mut`) or a job started to the moment
 *   its write was durable (`ctx.storage.sync()`): group-commit wait + execution + durability.
 * - "wall": an action in the Worker (start to end, I/O included).
 * - "none": not measurable in production (a subscription re-run is synchronous inside the DO): 0 there; in local
 *   workerd (`ember dev`, tests) timers do advance, so the value is real CPU+wall locally.
 * CPU time is not exposed per call by the platform (only per invocation, in Workers Logs / Tail events).
 */
export type Timing = "rpc" | "commit" | "wall" | "none";

/** Row counts a shard returns to a caller that records the point itself (`timing: "rpc"`). */
export interface CallMetrics {
  rowsRead: number;
  rowsWritten: number;
  bytesOut: number;
  /** Documents read and the fraction of each limit used (engine `usage`): absent when unknown. */
  documentsRead?: number;
  peaks?: LimitPeaks;
  /** Singleton RPCs the shard made for the call (singletons.ts): absent when none. */
  singletons?: SingletonCounts;
}

/** Fraction of each per-transaction limit one call used (`usageFractions`), 1 for the limit it failed on. */
export type LimitPeaks = Partial<Record<LimitCounter, number>>;

/** `documentsRead` and `peaks` of a call from the engine's `usage` and its error (TooMany* → 1 on that limit). */
export function usageMetrics(usage: UsageCounts | undefined, error?: { code: string } | null): Pick<CallMetrics, "documentsRead" | "peaks"> {
  const failed = error ? LIMIT_ERRORS[error.code] : undefined;
  if (!usage && !failed) return {};
  const peaks: LimitPeaks = usage ? usageFractions(usage) : {};
  if (failed) peaks[failed] = 1;
  return { ...(usage ? { documentsRead: usage.documentsRead } : {}), peaks };
}

const LIMIT_ERRORS: Record<string, LimitCounter> = {
  TooManyReads: "rowsRead",
  TooManyDocumentsRead: "documentsRead",
  TooManyWrites: "rowsWritten",
  TooManyBytesRead: "bytesRead",
  TooManyBytesWritten: "bytesWritten",
};

export interface Execution {
  fn: string;
  kind: ExecutionKind;
  /** `<kind>:<key>`; null when unknown (e.g. before the shard learned its name). */
  shard: string | null;
  status: "ok" | "error";
  errorCode?: string;
  durationMs: number;
  rowsRead?: number;
  rowsWritten?: number;
  documentsRead?: number;
  /** Fraction of each limit used (see `usageMetrics`). */
  peaks?: LimitPeaks;
  /** Serialized result size. A function so it is only computed for sampled points. */
  bytesOut?: number | (() => number);
  /** What `durationMs` measures (see Timing). */
  timing?: Timing;
  /** Already drawn by the caller with `sampleExecution` (so it could skip measuring a dropped point): not drawn again. */
  sampled?: boolean;
  /**
   * Singleton RPCs made for this execution elsewhere (a shard's reply, `CallMetrics.singletons`; a queued mutation's,
   * shard.ts). The ones counted in the current scope (singletons.ts) are added, and taken: each counted call lands in
   * one point.
   */
  singletons?: SingletonCounts;
  /**
   * false: the current scope's counts are left alone (only `singletons` goes in): a commit point, written after the
   * batch is durable in whatever scope flushed it, carries the counts its mutation was queued with (shard.ts `Pending`).
   */
  takeScope?: false;
}

interface TelemetryEnv {
  EMBER_METRICS?: unknown;
  EMBER_METRICS_SAMPLE?: unknown;
  EMBER_TRACE?: unknown;
  EMBER_PROJECT?: unknown;
  EMBER_ENV?: unknown;
  EMBER_REGISTRY?: unknown;
  [k: string]: unknown;
}

const str = (v: unknown, d: string) => (typeof v === "string" && v ? v : d);

/** EMBER_METRICS_SAMPLE as a rate in (0, 1]; 0 disables ok points (errors are still written). */
export function sampleRate(env: TelemetryEnv): number {
  const raw = env.EMBER_METRICS_SAMPLE;
  if (raw === undefined || raw === null || raw === "") return 1;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

/**
 * Whether a point with this status is written (errors always are; ok points with probability `sampleRate`): what
 * `recordExecution` draws, for a caller that must know before measuring (e.g. waiting for a durable commit). With
 * EMBER_TRACE every point is logged, so every point is measured; pass the result as `Execution.sampled`.
 */
export function sampleExecution(env: TelemetryEnv, error: boolean, random: () => number = Math.random): boolean {
  if (error) return true;
  const rate = sampleRate(env);
  return rate > 0 && random() < rate;
}

let sinkOverride: AnalyticsEngineDatasetLike | null = null;

/** Replace the EMBER_METRICS binding in this isolate (tests, local dev). `null` restores the binding. */
export function setMetricsSink(sink: AnalyticsEngineDatasetLike | null): void {
  sinkOverride = sink;
}

/** The Analytics Engine dataset (EMBER_METRICS, or the override): RUM batches go there too (rum.ts). */
export function metricsDataset(env: TelemetryEnv): AnalyticsEngineDatasetLike | null {
  return dataset(env);
}

function dataset(env: TelemetryEnv): AnalyticsEngineDatasetLike | null {
  if (sinkOverride) return sinkOverride;
  const d = env.EMBER_METRICS as AnalyticsEngineDatasetLike | undefined;
  return d && typeof d.writeDataPoint === "function" ? d : null;
}

/** True when an execution would produce any output (lets callers skip measuring entirely). */
export function metricsEnabled(env: TelemetryEnv): boolean {
  return dataset(env) !== null || env.EMBER_TRACE === "1";
}

/**
 * Record one execution. Returns true when a data point was written. Never throws.
 * `random` is injectable for tests.
 */
export function recordExecution(env: TelemetryEnv, e: Execution, random: () => number = Math.random): boolean {
  try {
    const ds = dataset(env);
    const trace = env.EMBER_TRACE === "1";
    if (!ds && !trace) return false;
    // Taken before sampling: a dropped point drops its counts too (the weight of the sampled ones estimates the sum).
    const singletons = (e.takeScope === false ? e.singletons : addSingletonCounts(takeSingletonCounts(), e.singletons)) ?? NO_SINGLETONS;
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    const shard = e.shard ?? "";
    const shardKind = shard.includes(":") ? shard.slice(0, shard.indexOf(":")) : "";
    const rate = sampleRate(env);
    const sampled = e.status === "error" || (e.sampled ?? (rate > 0 && random() < rate));
    if (!sampled && !trace) return false;
    const bytesOut = typeof e.bytesOut === "function" ? safe(e.bytesOut) : (e.bytesOut ?? 0);
    const row = {
      project,
      env: envName,
      shard,
      fn: e.fn,
      kind: e.kind,
      status: e.status,
      errorCode: e.errorCode ?? "",
      durationMs: round(e.durationMs),
      rowsRead: e.rowsRead ?? 0,
      rowsWritten: e.rowsWritten ?? 0,
      bytesOut,
      timing: e.timing ?? "",
      documentsRead: e.documentsRead ?? 0,
      peaks: {
        rowsRead: peak(e.peaks?.rowsRead),
        documentsRead: peak(e.peaks?.documentsRead),
        rowsWritten: peak(e.peaks?.rowsWritten),
        bytesRead: peak(e.peaks?.bytesRead),
        bytesWritten: peak(e.peaks?.bytesWritten),
      },
      singletons,
    };
    if (trace) console.log(`ember:exec ${JSON.stringify(row)}`);
    if (!ds || !sampled) return false;
    const weight = e.status === "error" || rate === 0 ? 1 : 1 / rate;
    const { peaks } = row;
    // Append-only: new doubles go at the end (dashboards read the existing ones by position).
    const doubles = [row.durationMs, row.rowsRead, row.rowsWritten, bytesOut, weight, row.documentsRead, peaks.rowsRead, peaks.documentsRead, peaks.rowsWritten, singletons.global, singletons.system, singletons.auth, singletons.root ?? 0];
    // The byte peaks only when the call used some of a byte limit: a missing double reads 0, like a point written
    // before they existed (double14/15 stay 0: queue send events use those positions).
    if (peaks.bytesRead > 0 || peaks.bytesWritten > 0) doubles.push(0, 0, peaks.bytesRead, peaks.bytesWritten);
    ds.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, shardKind, e.fn, e.kind, e.status, row.errorCode, shard, row.timing],
      doubles,
    });
    return true;
  } catch (err) {
    console.error("ember: metrics write failed", err);
    return false;
  }
}

export type QueueEventKind = "fallback" | "send_failed";

export interface QueueEvent {
  queue: "actions" | "indexing";
  event: QueueEventKind;
  shard: string;
  /** Partition sent to (0 on a fallback). */
  partition: number;
  /** The shard's own partition (`partitionOf(shard, P)`). */
  target: number;
  messages: number;
  errorCode?: string;
}

/**
 * Records a queue send that fell back to partition 0 or failed (queue-partitions.ts): one point, never sampled (both
 * are rare: a failed send, or a configuration that sets `EMBER_QUEUE_PARTITIONS` without every partition binding). Never throws.
 */
export function recordQueueEvent(env: TelemetryEnv, e: QueueEvent): boolean {
  try {
    const ds = dataset(env);
    const trace = env.EMBER_TRACE === "1";
    if (!ds && !trace) return false;
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    const shardKind = e.shard.includes(":") ? e.shard.slice(0, e.shard.indexOf(":")) : "";
    const errorCode = e.errorCode ?? "";
    if (trace) console.log(`ember:queue ${JSON.stringify({ project, env: envName, ...e, errorCode })}`);
    if (!ds) return false;
    ds.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, shardKind, e.queue, "queue", e.event, errorCode, e.shard, ""],
      // Execution positions stay 0 (double5 = 0: no execution counted); queue fields appended after double12.
      doubles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, e.partition, e.target, e.messages],
    });
    return true;
  } catch (err) {
    console.error("ember: metrics write failed", err);
    return false;
  }
}

/**
 * #396: an Auth shard's outbox minted a lineage epoch (`auth-outbox.ts`): one point, never sampled (each one makes the
 * app shards it sends to reconcile the users they hold from it). Never throws.
 */
export function recordLineageEvent(env: TelemetryEnv, e: { source: number; why: string; epoch: string; queue?: "sessions" }): boolean {
  try {
    const ds = dataset(env);
    const trace = env.EMBER_TRACE === "1";
    if (!ds && !trace) return false;
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    if (trace) console.log(`ember:lineage ${JSON.stringify({ project, env: envName, ...e })}`);
    if (!ds) return false;
    ds.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, "auth", e.queue ?? "outbox", "lineage", e.why, "", `auth:${e.source}`, e.epoch],
      doubles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, e.source],
    });
    return true;
  } catch (err) {
    console.error("ember: metrics write failed", err);
    return false;
  }
}

/** Counts a token `ctx.tokens.verify` refused (#248), under the sample rate: whoever sends junk decides how many there are. Never throws. */
export function recordTokenEvent(env: TelemetryEnv, why: "invalid" | "ahead" | "expired", random: () => number = Math.random): void {
  try {
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    if (env.EMBER_TRACE === "1") console.log(`ember:token ${JSON.stringify({ project, env: envName, why })}`);
    if (!sampleExecution(env, false, random)) return;
    dataset(env)?.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, "", "", "token", why, "", "", ""],
      doubles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 / sampleRate(env)],
    });
  } catch (err) {
    console.error("ember: metrics write failed", err);
  }
}

/** Counts a pre-warm that failed or took too long (#243), under the sample rate. Never throws, and logs nothing by itself. */
export function recordPrewarmEvent(env: TelemetryEnv, shard: string, why: "failed" | "timeout", random: () => number = Math.random): void {
  try {
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    if (env.EMBER_TRACE === "1") console.log(`ember:prewarm ${JSON.stringify({ project, env: envName, shard, why })}`);
    if (!sampleExecution(env, false, random)) return;
    dataset(env)?.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, shard.slice(0, shard.indexOf(":")), "", "prewarm", why, "", shard, ""],
      doubles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 / sampleRate(env)],
    });
  } catch (err) {
    console.error("ember: metrics write failed", err);
  }
}

/** Why a call to an index bucket did not deliver: no answer in its time, an answer that refused it, or an error. */
export type DeliveryFailureReason = "time-out" | "refused" | "threw";

/** Counts a delivery to an index bucket that failed (#706), under the sample rate. Never throws, and logs nothing by itself. */
export function recordDeliveryEvent(
  env: TelemetryEnv,
  e: { shard: string; index: string; bucket: number; reason: DeliveryFailureReason; errorCode: string; attempts: number; durationMs: number },
  random: () => number = Math.random,
): void {
  try {
    const project = str(env.EMBER_PROJECT, "unknown");
    const envName = str(env.EMBER_ENV, "unknown");
    if (env.EMBER_TRACE === "1") console.log(`ember:delivery ${JSON.stringify({ project, env: envName, ...e })}`);
    if (!sampleExecution(env, false, random)) return;
    dataset(env)?.writeDataPoint({
      indexes: [`${project}/${envName}`],
      blobs: [project, envName, e.shard.slice(0, e.shard.indexOf(":")), e.index, "delivery", e.reason, e.errorCode, e.shard, ""],
      doubles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 / sampleRate(env), e.bucket, e.attempts, e.durationMs],
    });
  } catch (err) {
    console.error("ember: metrics write failed", err);
  }
}

const NO_SINGLETONS: SingletonCounts = Object.freeze({ global: 0, system: 0, auth: 0 });

const round = (ms: number) => Math.round(ms * 1000) / 1000;
const peak = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? 0 : Math.round(Math.min(1, Math.max(0, x)) * 1000) / 1000);

function safe(f: () => number): number {
  try {
    return f();
  } catch {
    return 0;
  }
}

/**
 * Records a shard call measured by its caller (`timing: "rpc"`): `durationMs` is the wall time around the RPC, the
 * rows come from the shard's reply. Calls refused before execution (no `metrics` in the reply) are not recorded.
 */
export function recordCall(
  env: TelemetryEnv,
  kind: "query" | "mutation",
  fn: string,
  shard: string,
  out: { ok: boolean; error?: { code: string }; metrics?: CallMetrics },
  durationMs: number,
): void {
  if (!out.metrics) return;
  recordExecution(env, {
    fn,
    kind,
    shard,
    status: out.ok ? "ok" : "error",
    ...(!out.ok && out.error ? { errorCode: out.error.code } : {}),
    durationMs,
    rowsRead: out.metrics.rowsRead,
    rowsWritten: out.metrics.rowsWritten,
    bytesOut: out.metrics.bytesOut,
    ...(out.metrics.documentsRead !== undefined ? { documentsRead: out.metrics.documentsRead } : {}),
    ...(out.metrics.peaks ? { peaks: out.metrics.peaks } : {}),
    ...(out.metrics.singletons ? { singletons: out.metrics.singletons } : {}),
    timing: "rpc",
  });
}

/** Split a group-committed batch's totals across its items (the engine runs them in one transaction). */
export function share(total: number, n: number): number {
  return n > 0 ? total / n : total;
}

// ---------------------------------------------------------------------------------------------- shard catalog

export const CATALOG_MIN_INTERVAL_MS = 50 * 60_000;

/** Registry DDL for the catalog table (the CLI creates the rest of the registry; see @freecorps/ember-cli registry.ts). */
export const SHARDS_TABLE_DDL =
  "CREATE TABLE IF NOT EXISTS shards (project TEXT NOT NULL, env TEXT NOT NULL, shard TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, " +
  "schema_version TEXT, db_size INTEGER NOT NULL DEFAULT 0, last_write INTEGER, reported_at INTEGER NOT NULL, PRIMARY KEY (project, env, shard))";

export interface ShardReport {
  shard: string;
  schemaVersion: string | null;
  dbSize: number;
  lastWrite: number | null;
}

/** Whether a report is due: forced (migration), never reported, or the last one is older than the interval. */
export function catalogDue(lastReportedAt: number | null, now: number, force = false): boolean {
  return force || lastReportedAt === null || now - lastReportedAt >= CATALOG_MIN_INTERVAL_MS;
}

/** Upsert one shard row in the registry. False when there is no registry binding or the write failed. */
export async function reportShard(env: TelemetryEnv, r: ShardReport, now = Date.now()): Promise<boolean> {
  const db = env.EMBER_REGISTRY as D1Like | undefined;
  if (!db || typeof db.prepare !== "function") return false;
  const i = r.shard.indexOf(":");
  const upsert = () =>
    db
      .prepare(
        "INSERT INTO shards (project, env, shard, kind, key, schema_version, db_size, last_write, reported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (project, env, shard) DO UPDATE SET schema_version = excluded.schema_version, db_size = excluded.db_size, " +
          "last_write = COALESCE(excluded.last_write, shards.last_write), reported_at = excluded.reported_at",
      )
      .bind(str(env.EMBER_PROJECT, "unknown"), str(env.EMBER_ENV, "unknown"), r.shard, r.shard.slice(0, i), r.shard.slice(i + 1), r.schemaVersion, r.dbSize, r.lastWrite, now)
      .run();
  try {
    try {
      await upsert();
    } catch (e) {
      // Self-healing: the CLI creates the registry with this table, but a report must not depend on that order. The
      // DDL runs only when the table is missing (one D1 query per report, not two).
      if (!/no such table/i.test(String((e as Error | null)?.message ?? e))) throw e;
      await db.prepare(SHARDS_TABLE_DDL).bind().run();
      await upsert();
    }
    return true;
  } catch (e) {
    console.error("ember: shard catalog report failed", e);
    return false;
  }
}
