// Analytics Engine SQL for Ember execution metrics (layout: @freecorps/ember-runtime metrics.ts). Pure module (no Node APIs):
// the Ember Dashboard Worker and the CLI (`@freecorps/ember-dashboard/metrics-sql`) both use it.
//
//   POST https://api.cloudflare.com/client/v4/accounts/<account>/analytics_engine/sql   (body: the SQL text)
//   needs a token with "Account Analytics: Read".
//
// Counts are weighted by `_sample_interval` (Analytics Engine's own sampling) times double5 (Ember's sample weight).

import { redirected } from "@freecorps/ember-values";

export interface FunctionStats {
  project: string;
  env: string;
  fn: string;
  kind: string;
  /**
   * What p50/p95 measure (blob9, see @freecorps/ember-runtime metrics.ts `Timing`): "rpc" (Worker around the DO RPC),
   * "commit" (DO: receipt → durable write), "wall" (actions), "none" (not measurable in production: 0), "" (older
   * points: 0 for queries/mutations in production).
   */
  timing: string;
  calls: number;
  errors: number;
  errorRate: number;
  p50: number;
  p95: number;
  rowsRead: number;
  rowsWritten: number;
  /** Mean rows read per call. */
  avgRowsRead: number;
  bytesOut: number;
  documentsRead: number;
  /** Highest fraction of each per-transaction limit one call used in the window (0..1; see `limitWarnings`). */
  limitPeaks: LimitPeaks;
  /**
   * RPCs to the singleton Durable Objects made by its calls (double10..12, PLAN D16): `global:main`, System, Auth. 0 in
   * steady state; 0 on points written before the runtime counted them.
   */
  singletonRpcs: SingletonRpcs;
}

export interface SingletonRpcs {
  global: number;
  system: number;
  auth: number;
}

/**
 * Singleton RPCs per 1,000 operations over the given function rows (the Health screen's figure), with the total by
 * singleton; null without operations.
 * - Numerator: the singleton RPCs of every row (double10..12, sample-weighted like every other sum here: each counted
 *   call is in exactly one point, runtime singletons.ts).
 * - Denominator (operations): the calls of every row except subscription runs (kind `subscription`). One point per
 *   query, mutation, job and action: a shard call measured by the Worker (`rpc`: HTTP, or an action's
 *   `runQuery`/`runMutation`), a socket mutation or job (`commit`), an action (`wall`), a socket query (`none`). A
 *   commit re-runs every subscription it touches, so counting those runs would let one mutation with many subscribers
 *   dilute the figure.
 * Admin endpoints, the Cron Trigger's `System.tick` and background work write no point: their calls are not here.
 */
export function singletonRpcsPer1k(rows: ReadonlyArray<{ kind: string; calls: number; singletonRpcs?: SingletonRpcs }>): ({ per1k: number; operations: number } & SingletonRpcs) | null {
  let operations = 0;
  const t: SingletonRpcs = { global: 0, system: 0, auth: 0 };
  for (const r of rows) {
    if (r.kind !== "subscription") operations += r.calls;
    t.global += r.singletonRpcs?.global ?? 0;
    t.system += r.singletonRpcs?.system ?? 0;
    t.auth += r.singletonRpcs?.auth ?? 0;
  }
  return operations > 0 ? { per1k: ((t.global + t.system + t.auth) * 1000) / operations, operations, ...t } : null;
}

/** The capability a runtime lists when its data points carry singleton RPCs (runtime admin-api.ts, level 20). */
export const SINGLETON_FEATURE = "metrics/singletons";

/**
 * The Health screen's singleton stat: the rate, or "not reported" when the environment's runtime predates the counts
 * (its points read 0 without having counted anything), or unknown ("—") while its capabilities are not known.
 */
export function singletonStat(
  caps: { features: string[] } | null | undefined,
  rows: ReadonlyArray<{ kind: string; calls: number; singletonRpcs?: SingletonRpcs }> | null | undefined,
): { value: string; hint: string } {
  const what = "RPCs to global:main, System and Auth per 1,000 operations (subscription runs not counted)";
  if (!caps || !rows) return { value: "—", hint: what };
  if (!caps.features.includes(SINGLETON_FEATURE)) return { value: "not reported", hint: "this runtime predates singleton counting: update @freecorps/ember-runtime and redeploy" };
  // Rows without counters come from a dashboard Worker older than this screen (the SPA proxied to it in development):
  // its 0 would be a missing figure, not a measured one.
  if (rows.some((r) => r.singletonRpcs === undefined)) return { value: "not reported", hint: "this dashboard Worker predates singleton counting: redeploy the dashboard (ember dashboard deploy)" };
  const s = singletonRpcsPer1k(rows);
  if (!s) return { value: "—", hint: what };
  const n = (x: number, digits = 0) => x.toLocaleString(undefined, { maximumFractionDigits: digits });
  return {
    value: n(s.per1k, 1),
    hint: `global:main ${n(s.global)} · System ${n(s.system)} · Auth ${n(s.auth)} over ${n(s.operations)} operations (subscription runs not counted; points written before the runtime was updated read 0)`,
  };
}

export type LimitCounter = "rowsRead" | "documentsRead" | "rowsWritten" | "bytesRead" | "bytesWritten";
/**
 * The highest fraction of each limit one call used. The byte limits (double16/17, #236) are present only when a call
 * used some of them: points written before the runtime reported them read 0.
 */
export type LimitPeaks = Record<"rowsRead" | "documentsRead" | "rowsWritten", number> & Partial<Record<"bytesRead" | "bytesWritten", number>>;

const LIMIT_COUNTERS = ["rowsRead", "documentsRead", "rowsWritten", "bytesRead", "bytesWritten"] as const;

/** From this fraction of a limit on, the dashboard and `ember dev` warn. */
export const LIMIT_WARN_AT = 0.7;

const COUNTER_TEXT: Record<LimitCounter, { what: string; error: string; fix: string }> = {
  rowsRead: { what: "SQLite rows read", error: "TooManyReads", fix: "narrow the scan with an index or paginate" },
  documentsRead: { what: "documents read", error: "TooManyDocumentsRead", fix: "paginate, or narrow the scan with an index instead of .filter()" },
  rowsWritten: { what: "rows written", error: "TooManyWrites", fix: "split the work into scheduled batches" },
  bytesRead: { what: "bytes read", error: "TooManyBytesRead", fix: "paginate, or read fewer or smaller documents (large values belong in file storage)" },
  bytesWritten: { what: "bytes written", error: "TooManyBytesWritten", fix: "split the work into scheduled batches" },
};

/**
 * The warning for each limit a function used 70% of. A copy of `limitWarnings` in @freecorps/ember-server
 * (limits.ts), which `ember dev` prints: this module has no dependencies, and a test keeps both texts equal.
 */
export function limitWarnings(fractions: Partial<Record<LimitCounter, number>>): Array<{ kind: "limits"; counter: LimitCounter; message: string }> {
  const out: Array<{ kind: "limits"; counter: LimitCounter; message: string }> = [];
  for (const k of LIMIT_COUNTERS) {
    const x = fractions[k] ?? 0;
    if (!(x >= LIMIT_WARN_AT)) continue;
    const t = COUNTER_TEXT[k];
    out.push({
      kind: "limits",
      counter: k,
      message: `used ${Math.round(x * 100)}% of its ${t.what} limit (${t.error} at 100%): ${t.fix}, or raise limits.${k} in its definition or in defineApp({ limits })`,
    });
  }
  return out;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

const lit = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/**
 * Points in the dataset that are not executions: RUM batches (`blob5 = 'rum'`, runtime rum.ts) and queue send events
 * (`blob5 = 'queue'`: fallbacks to partition 0 and failed sends, runtime metrics.ts `recordQueueEvent`, #219), and an
 * Auth shard outbox's lineage mints (`blob5 = 'lineage'`, `recordLineageEvent`, #396), and refused routable tokens
 * (`blob5 = 'token'`, `recordTokenEvent`, #248), and pre-warms that woke nothing (`blob5 = 'prewarm'`,
 * `recordPrewarmEvent`, #243), and failed deliveries to the index buckets (`blob5 = 'delivery'`, `recordDeliveryEvent`, #706).
 */
const NOT_EXECUTIONS = ["blob5 != 'rum'", "blob5 != 'queue'", "blob5 != 'lineage'", "blob5 != 'token'", "blob5 != 'prewarm'", "blob5 != 'delivery'"];

/**
 * The bucketed shard catalog's directory objects (`_dir:<b>`, `_dir:root`; #218 slice 7a′1, catalog §7.1, §15 row 49)
 * write their executions with `shardKind = "_dir"` (blob3) and `blob5 = 'directory'`. Totals, the function list and the
 * cost exclude them by default (`directory: true` includes them): they are the catalog's cost, not the app's.
 */
const NOT_DIRECTORY = "blob3 != '_dir'";
const executions = (o: { directory?: boolean }): string[] => (o.directory ? NOT_EXECUTIONS : [...NOT_EXECUTIONS, NOT_DIRECTORY]);

export function functionStatsSql(o: { dataset: string; project?: string; env?: string; sinceHours?: number; limit?: number; directory?: boolean }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), ...executions(o)];
  const w = "_sample_interval * double5";
  return [
    "SELECT blob1 AS project, blob2 AS env, blob4 AS fn, blob5 AS kind, blob9 AS timing,",
    `  SUM(${w}) AS calls,`,
    `  SUM(IF(blob6 = 'error', ${w}, 0.0)) AS errors,`,
    "  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,",
    "  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95,",
    `  SUM(double2 * ${w}) AS rows_read,`,
    `  SUM(double3 * ${w}) AS rows_written,`,
    `  SUM(double4 * ${w}) AS bytes_out,`,
    `  SUM(double6 * ${w}) AS docs_read,`,
    "  MAX(double7) AS peak_rows_read,",
    "  MAX(double8) AS peak_docs_read,",
    "  MAX(double9) AS peak_rows_written,",
    "  MAX(double16) AS peak_bytes_read,",
    "  MAX(double17) AS peak_bytes_written,",
    `  SUM(double10 * ${w}) AS singleton_global,`,
    `  SUM(double11 * ${w}) AS singleton_system,`,
    `  SUM(double12 * ${w}) AS singleton_auth`,
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY project, env, fn, kind, timing",
    "ORDER BY calls DESC",
    `LIMIT ${Math.max(1, Math.min(1000, Math.floor(o.limit ?? 200)))}`,
  ].join("\n");
}

/**
 * Calls, errors and singleton RPCs by kind over every function (no ranking, no per-function limit): the Health
 * screen's totals (`GET /api/functions?totals=1`), which the top 200 rows of `functionStatsSql` would understate.
 * Singleton RPCs gather in rarely called functions (first contact, `ctx.shards`, functions routed to `global:main`),
 * exactly the rows a ranking by calls drops.
 */
export function functionTotalsSql(o: { dataset: string; project?: string; env?: string; sinceHours?: number; directory?: boolean }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), ...executions(o)];
  const w = "_sample_interval * double5";
  return [
    "SELECT blob5 AS kind,",
    `  SUM(${w}) AS calls,`,
    `  SUM(IF(blob6 = 'error', ${w}, 0.0)) AS errors,`,
    `  SUM(double10 * ${w}) AS singleton_global,`,
    `  SUM(double11 * ${w}) AS singleton_system,`,
    `  SUM(double12 * ${w}) AS singleton_auth`,
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY kind",
  ].join("\n");
}

/** One row per kind of `functionTotalsSql`: the shape `singletonRpcsPer1k` takes. */
export interface FunctionTotals {
  kind: string;
  calls: number;
  errors: number;
  singletonRpcs: SingletonRpcs;
}

export function parseFunctionTotals(body: { data?: Array<Record<string, unknown>> }): FunctionTotals[] {
  return (body.data ?? []).map((r) => ({
    kind: String(r.kind ?? ""),
    calls: Number(r.calls) || 0,
    errors: Number(r.errors) || 0,
    singletonRpcs: { global: Number(r.singleton_global) || 0, system: Number(r.singleton_system) || 0, auth: Number(r.singleton_auth) || 0 },
  }));
}

/**
 * The whole environment's usage by kind and timing (no ranking, no per-function limit): what the cost estimate's
 * totals are computed from, while its tables show the ranked lists.
 */
export function usageTotalsSql(o: { dataset: string; project: string; env: string; sinceHours?: number; directory?: boolean }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), ...executions(o)];
  const w = "_sample_interval * double5";
  return [
    "SELECT blob5 AS kind, blob9 AS timing,",
    `  SUM(${w}) AS calls,`,
    `  SUM(double2 * ${w}) AS rows_read,`,
    `  SUM(double3 * ${w}) AS rows_written,`,
    `  SUM(double4 * ${w}) AS bytes_out`,
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY kind, timing",
  ].join("\n");
}

export function parseUsageTotals(body: { data?: Array<Record<string, unknown>> }): Array<{ kind: string; timing: string; calls: number; rowsRead: number; rowsWritten: number; bytesOut: number }> {
  return (body.data ?? []).map((r) => ({
    kind: String(r.kind ?? ""),
    timing: String(r.timing ?? ""),
    calls: Number(r.calls) || 0,
    rowsRead: Number(r.rows_read) || 0,
    rowsWritten: Number(r.rows_written) || 0,
    bytesOut: Number(r.bytes_out) || 0,
  }));
}

export function parseFunctionStats(body: { data?: Array<Record<string, unknown>> }): FunctionStats[] {
  return (body.data ?? []).map((r) => {
    const calls = Number(r.calls) || 0;
    const errors = Number(r.errors) || 0;
    const rowsRead = Number(r.rows_read) || 0;
    return {
      project: String(r.project ?? ""),
      env: String(r.env ?? ""),
      fn: String(r.fn ?? ""),
      kind: String(r.kind ?? ""),
      timing: String(r.timing ?? ""),
      calls,
      errors,
      errorRate: calls ? errors / calls : 0,
      p50: Number(r.p50) || 0,
      p95: Number(r.p95) || 0,
      rowsRead,
      rowsWritten: Number(r.rows_written) || 0,
      avgRowsRead: calls ? rowsRead / calls : 0,
      bytesOut: Number(r.bytes_out) || 0,
      documentsRead: Number(r.docs_read) || 0,
      limitPeaks: limitPeaksOf(r),
      singletonRpcs: { global: Number(r.singleton_global) || 0, system: Number(r.singleton_system) || 0, auth: Number(r.singleton_auth) || 0 },
    };
  });
}

export interface ShardStats {
  shard: string;
  calls: number;
  errors: number;
  rowsRead: number;
  rowsWritten: number;
}

function scopeWhere(o: { project?: string; env?: string; sinceHours?: number }): string[] {
  const where = [`timestamp > NOW() - INTERVAL '${Math.max(1, Math.floor(o.sinceHours ?? 24))}' HOUR`];
  if (o.project !== undefined) {
    if (!NAME.test(o.project)) throw new Error("invalid project name");
    where.push(`blob1 = ${lit(o.project)}`);
  }
  if (o.env !== undefined) {
    if (!NAME.test(o.env)) throw new Error("invalid environment name");
    where.push(`blob2 = ${lit(o.env)}`);
  }
  // The runtime writes `index1 = "<project>/<env>"` (metrics.ts): with both known, the sampling index prunes the scan.
  if (o.project !== undefined && o.env !== undefined) where.push(`index1 = ${lit(`${o.project}/${o.env}`)}`);
  return where;
}

/** Busiest shards (blob8) of a project/env: calls, errors, rows read and written. */
export function shardStatsSql(o: { dataset: string; project?: string; env?: string; sinceHours?: number; limit?: number; directory?: boolean }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), "blob8 != ''", ...executions(o)];
  const w = "_sample_interval * double5";
  return [
    "SELECT blob8 AS shard,",
    `  SUM(${w}) AS calls,`,
    `  SUM(IF(blob6 = 'error', ${w}, 0.0)) AS errors,`,
    `  SUM(double2 * ${w}) AS rows_read,`,
    `  SUM(double3 * ${w}) AS rows_written`,
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY shard",
    "ORDER BY calls DESC",
    `LIMIT ${Math.max(1, Math.min(200, Math.floor(o.limit ?? 20)))}`,
  ].join("\n");
}

export function parseShardStats(body: { data?: Array<Record<string, unknown>> }): ShardStats[] {
  return (body.data ?? []).map((r) => ({
    shard: String(r.shard ?? ""),
    calls: Number(r.calls) || 0,
    errors: Number(r.errors) || 0,
    rowsRead: Number(r.rows_read) || 0,
    rowsWritten: Number(r.rows_written) || 0,
  }));
}

const FN = /^[A-Za-z0-9_$./:-]{1,200}$/;

/** Bucket size for a window: about 50–100 points whatever the window. */
export function bucketMinutes(hours: number): number {
  return hours <= 1 ? 1 : hours <= 6 ? 5 : hours <= 24 ? 15 : hours <= 72 ? 60 : 240;
}

export interface FunctionPoint {
  /** Bucket start, ms since epoch. */
  t: number;
  calls: number;
  errors: number;
  p50: number;
  p95: number;
  rowsRead: number;
  rowsWritten: number;
  /** Highest fraction of each per-transaction limit one call used in the bucket (the function page's warning). */
  limitPeaks: LimitPeaks;
}

/**
 * One function over time: calls, errors, p50/p95, rows read and written per bucket, and the limit peaks (so the
 * function page needs no second query over every function for its "near a limit" warning).
 */
export function functionSeriesSql(o: { dataset: string; project: string; env: string; fn: string; sinceHours: number }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  if (!FN.test(o.fn)) throw new Error("invalid function name");
  // A function named like a queue (`actions`, `indexing`) never picks up queue send events (blob4 = queue name).
  const where = [...scopeWhere(o), `blob4 = ${lit(o.fn)}`, ...NOT_EXECUTIONS];
  const w = "_sample_interval * double5";
  return [
    `SELECT toStartOfInterval(timestamp, INTERVAL '${bucketMinutes(o.sinceHours)}' MINUTE) AS t,`,
    `  SUM(${w}) AS calls,`,
    `  SUM(IF(blob6 = 'error', ${w}, 0.0)) AS errors,`,
    "  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,",
    "  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95,",
    `  SUM(double2 * ${w}) AS rows_read,`,
    `  SUM(double3 * ${w}) AS rows_written,`,
    "  MAX(double7) AS peak_rows_read,",
    "  MAX(double8) AS peak_docs_read,",
    "  MAX(double9) AS peak_rows_written,",
    "  MAX(double16) AS peak_bytes_read,",
    "  MAX(double17) AS peak_bytes_written",
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY t",
    "ORDER BY t",
  ].join("\n");
}

const toMs = (t: unknown) => {
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  const s = String(t ?? "");
  // Analytics Engine answers "YYYY-MM-DD HH:MM:SS" in UTC.
  const ms = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? ms : 0;
};

export function parseFunctionSeries(body: { data?: Array<Record<string, unknown>> }): FunctionPoint[] {
  return (body.data ?? []).map((r) => ({
    t: toMs(r.t),
    calls: Number(r.calls) || 0,
    errors: Number(r.errors) || 0,
    p50: Number(r.p50) || 0,
    p95: Number(r.p95) || 0,
    rowsRead: Number(r.rows_read) || 0,
    rowsWritten: Number(r.rows_written) || 0,
    limitPeaks: limitPeaksOf(r),
  }));
}

/** A row's limit peaks (`peak_*` columns); a byte peak only when above 0 (`LimitPeaks`). */
function limitPeaksOf(r: Record<string, unknown>): LimitPeaks {
  const out: LimitPeaks = { rowsRead: Number(r.peak_rows_read) || 0, documentsRead: Number(r.peak_docs_read) || 0, rowsWritten: Number(r.peak_rows_written) || 0 };
  const bytesRead = Number(r.peak_bytes_read) || 0;
  const bytesWritten = Number(r.peak_bytes_written) || 0;
  if (bytesRead > 0) out.bytesRead = bytesRead;
  if (bytesWritten > 0) out.bytesWritten = bytesWritten;
  return out;
}

/** The highest of each limit peak over a series (0 when empty; a byte peak only when above 0, as `LimitPeaks`). */
export function seriesPeaks(points: Array<{ limitPeaks?: Partial<LimitPeaks> }>): LimitPeaks {
  const out: LimitPeaks = { rowsRead: 0, documentsRead: 0, rowsWritten: 0 };
  for (const p of points) {
    for (const k of LIMIT_COUNTERS) {
      const x = p.limitPeaks?.[k] ?? 0;
      if (x > (out[k] ?? 0)) out[k] = x;
    }
  }
  return out;
}

/** The last errors of one function (Analytics Engine keeps the error code and shard; messages are in the logs). */
export function functionErrorsSql(o: { dataset: string; project: string; env: string; fn: string; sinceHours: number; limit?: number }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  if (!FN.test(o.fn)) throw new Error("invalid function name");
  const where = [...scopeWhere(o), `blob4 = ${lit(o.fn)}`, "blob6 = 'error'", ...NOT_EXECUTIONS];
  return [
    "SELECT timestamp AS t, blob7 AS code, blob8 AS shard, blob5 AS kind, double1 AS ms",
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "ORDER BY t DESC",
    `LIMIT ${Math.max(1, Math.min(200, Math.floor(o.limit ?? 50)))}`,
  ].join("\n");
}

export function parseFunctionErrors(body: { data?: Array<Record<string, unknown>> }): Array<{ t: number; code: string; shard: string; kind: string; ms: number }> {
  return (body.data ?? []).map((r) => ({ t: toMs(r.t), code: String(r.code ?? ""), shard: String(r.shard ?? ""), kind: String(r.kind ?? ""), ms: Number(r.ms) || 0 }));
}

/** Recent job runs (scheduled mutations and crons: `kind = job`) of an environment, newest first. */
export function jobHistorySql(o: { dataset: string; project: string; env: string; sinceHours: number; limit?: number }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), "blob5 = 'job'"];
  return [
    "SELECT timestamp AS t, blob4 AS fn, blob8 AS shard, blob6 AS status, blob7 AS code, double1 AS ms",
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "ORDER BY t DESC",
    `LIMIT ${Math.max(1, Math.min(500, Math.floor(o.limit ?? 100)))}`,
  ].join("\n");
}

export function parseJobHistory(body: { data?: Array<Record<string, unknown>> }): Array<{ t: number; fn: string; shard: string; status: string; code: string; ms: number }> {
  return (body.data ?? []).map((r) => ({ t: toMs(r.t), fn: String(r.fn ?? ""), shard: String(r.shard ?? ""), status: String(r.status ?? ""), code: String(r.code ?? ""), ms: Number(r.ms) || 0 }));
}

/** Runs one Analytics Engine SQL statement. `fetchImpl` lets the dashboard Worker and tests inject fetch. */
export async function analyticsSql(o: { accountId: string; token: string; sql: string; fetch?: typeof fetch }): Promise<{ data: Array<Record<string, unknown>>; rows: number }> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/analytics_engine/sql`;
  const res = await (o.fetch ?? fetch)(url, {
    method: "POST",
    redirect: "manual", // the token goes to that address and nowhere else
    headers: { authorization: `Bearer ${o.token}` },
    body: o.sql,
  });
  const why = redirected(res, url, !o.fetch, "the Cloudflare API");
  if (why) throw new Error(`Analytics Engine SQL → ${why}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`Analytics Engine SQL → ${res.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text) as { data?: Array<Record<string, unknown>>; rows?: number };
  return { data: body.data ?? [], rows: body.rows ?? body.data?.length ?? 0 };
}

export async function queryFunctionStats(o: { accountId: string; token: string; dataset: string; project?: string; env?: string; sinceHours?: number; directory?: boolean; fetch?: typeof fetch }): Promise<FunctionStats[]> {
  const sql = functionStatsSql(o);
  return parseFunctionStats(await analyticsSql({ accountId: o.accountId, token: o.token, sql, ...(o.fetch ? { fetch: o.fetch } : {}) }));
}

// ------------------------------------------------------------------------------------------- real-user latency

/**
 * RUM points (runtime rum.ts: `blob5 = 'rum'`, one point per metric, shard kind, DO colo and log bucket): weighted
 * samples per metric × country × DO colo × bucket. Percentiles come from the summed histograms (`rumAggregate`).
 */
/** Groups (metric × country × colo × bucket) `/api/rum` sums; one more is asked to tell a truncated answer. */
export const RUM_MAX_ROWS = 20_000;

export function rumSql(o: { dataset: string; project: string; env: string; sinceHours: number }): string {
  if (!IDENT.test(o.dataset)) throw new Error(`invalid dataset name ${JSON.stringify(o.dataset)}`);
  const where = [...scopeWhere(o), "blob5 = 'rum'"];
  return [
    "SELECT blob4 AS metric, blob10 AS country, blob12 AS colo, double10 AS bucket,",
    "  SUM(_sample_interval * double11 * double12) AS n",
    `FROM ${o.dataset}`,
    `WHERE ${where.join(" AND ")}`,
    "GROUP BY metric, country, colo, bucket",
    // One row past the cap: a truncated histogram would give a false p95 (the endpoint refuses it then).
    `LIMIT ${RUM_MAX_ROWS + 1}`,
  ].join("\n");
}

/** A bucket's representative ms: the runtime's `rumBucketMs` (buckets are `floor(2·log2(ms + 1))`). */
export function rumBucketMs(b: number): number {
  return Math.round((2 ** ((b + 0.5) / 2) - 1) * 100) / 100;
}

export interface RumCell {
  metric: string;
  country: string;
  colo: string;
  /** Weighted samples (each sample stands for 1/sampleRate sessions'). */
  n: number;
  p50: number;
  p95: number;
}

function quantiles(h: Map<number, number>): { n: number; p50: number; p95: number } {
  const b = [...h.entries()].sort((x, y) => x[0] - y[0]);
  const n = b.reduce((a, [, c]) => a + c, 0);
  const at = (q: number) => {
    let acc = 0;
    for (const [i, c] of b) {
      acc += c;
      if (acc >= q * n) return rumBucketMs(i);
    }
    return b.length ? rumBucketMs(b[b.length - 1]![0]) : 0;
  };
  return { n, p50: at(0.5), p95: at(0.95) };
}

/** Per metric (all countries and colos), and per metric × country × DO colo ("" = not known yet). */
export function rumAggregate(body: { data?: Array<Record<string, unknown>> }): { metrics: RumCell[]; cells: RumCell[] } {
  const cells = new Map<string, { metric: string; country: string; colo: string; h: Map<number, number> }>();
  const totals = new Map<string, Map<number, number>>();
  for (const r of body.data ?? []) {
    const metric = String(r.metric ?? "");
    const country = String(r.country ?? "") || "XX";
    const colo = String(r.colo ?? "");
    const bucket = Math.round(Number(r.bucket) || 0);
    const n = Number(r.n) || 0;
    if (!metric || n <= 0) continue;
    const key = `${metric}\n${country}\n${colo}`;
    const c = cells.get(key) ?? { metric, country, colo, h: new Map<number, number>() };
    c.h.set(bucket, (c.h.get(bucket) ?? 0) + n);
    cells.set(key, c);
    const t = totals.get(metric) ?? new Map<number, number>();
    t.set(bucket, (t.get(bucket) ?? 0) + n);
    totals.set(metric, t);
  }
  return {
    metrics: [...totals.entries()].map(([metric, h]) => ({ metric, country: "", colo: "", ...quantiles(h) })),
    cells: [...cells.values()].map((c) => ({ metric: c.metric, country: c.country, colo: c.colo, ...quantiles(c.h) })).sort((a, b) => b.n - a.n),
  };
}
