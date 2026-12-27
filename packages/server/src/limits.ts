// Per-transaction limits (PLAN §3, §22 L6): the defaults, the hard ceiling no configuration can pass, the checks for
// `defineApp({ limits })` / `query({ limits })` / `mutation({ limits })`, and the warning `ember dev` and the dashboard
// show once a function uses 70% of a limit (one wording for both: `limitWarnings`).

import { EmberError } from "./errors.ts";

export type Limits = {
  /**
   * SQLite rows read per transaction (query or mutation), as the platform bills them (`cursor.rowsRead`): index
   * entries, table rows, aggregate nodes, `ctx.db.sql`. Error: `TooManyReads`.
   */
  rowsRead: number;
  /**
   * Documents read per transaction: every document `db.get`, a scan (`collect`, `take`, `first`, `paginate`, the rows a
   * `.filter()` drops included), a search or a write's own read hands to the engine (what Convex calls "documents
   * scanned"). Error: `TooManyDocumentsRead`.
   */
  documentsRead: number;
  /** SQLite rows written per mutation (index entries included). Error: `TooManyWrites`. */
  rowsWritten: number;
  /**
   * Bytes of stored document data read per transaction (`TransactionMetrics.bytesRead`): the stored columns of every
   * document `db.get` (or a write's own read) reads, of every document a query's scan keeps (after its `.filter()`; a
   * `paginate` reads one past its page) or a search returns, and the rows a `ctx.db.sql` statement returns. The rows a `.filter()` drops count in `documentsRead`, not
   * here (so the count is the same whether SQLite or JS decides the filter). A string counts its length (one per UTF-16
   * code unit: its UTF-8 size for ASCII text), a number 8, a BLOB its length. Error: `TooManyBytesRead`.
   */
  bytesRead: number;
  /**
   * Bytes of documents written per mutation (`TransactionMetrics.bytesWritten`): each insert, patch or replace adds the
   * new document's encoded size (the `documentSize` measure), a delete 0, and each new body of a `v.blob()` its bytes.
   * Error: `TooManyBytesWritten`.
   */
  bytesWritten: number;
  /** Bytes per document (approximate encoded size). Error: `DocumentTooLarge`. */
  documentSize: number;
  /** Trigger runs per mutation (`defineTriggers`): past it the mutation fails with `TriggerLoop`. */
  triggerRuns: number;
};

const MiB = 1024 * 1024;

/**
 * Defaults. Bytes are Convex's (16 MiB read and written). Convex allows more documents (32 000 read and 16 000 written,
 * where it once had 16 384 and 8 192): `ember migrate convex` writes those into the app's `limits`. SQLite rows get 4× the
 * documents, because one document read through an index costs at least two rows (the index entry and the row).
 */
export const DEFAULT_LIMITS: Limits = {
  rowsRead: 65_536,
  documentsRead: 16_384,
  rowsWritten: 8_192,
  bytesRead: 16 * MiB,
  bytesWritten: 16 * MiB,
  documentSize: 2 * MiB,
  triggerRuns: 10_000,
};

/**
 * The ceiling no `limits` (project, function or engine option) may pass: a transaction holds the shard's only thread
 * (nothing else in the Durable Object runs meanwhile) inside an isolate of 128 MB.
 * - `documentsRead` 131 072 (8× the default): decoded documents stay in memory until the result is sent; at ~1 KB each
 *   that is the isolate's memory.
 * - `rowsRead` 524 288: about half a second of SQLite at ~1 µs per row, the 1 s of CPU per transaction of PLAN §3.
 * - `rowsWritten` 65 536: one commit (every write of the batch waits on it) and its billing.
 * - `bytesRead` 64 MiB (4×): half the isolate, for documents that stay in memory until the result is sent.
 * - `bytesWritten` 64 MiB (4×): one commit, as `rowsWritten`.
 * - `documentSize` 2 MiB: the engine's own limit (SQLite takes ~8 MiB per value, R5); larger values go to the files
 *   store. It can only be lowered.
 * - `triggerRuns` 80 000 (8×): each run is user code inside the transaction (its writes are bounded by rowsWritten).
 */
export const MAX_LIMITS: Limits = {
  rowsRead: 524_288,
  documentsRead: 131_072,
  rowsWritten: 65_536,
  bytesRead: 64 * MiB,
  bytesWritten: 64 * MiB,
  documentSize: 2 * MiB,
  triggerRuns: 80_000,
};

/** The counters a call uses up (`documentSize` is per document, not per call). */
export type LimitCounter = "rowsRead" | "documentsRead" | "rowsWritten" | "bytesRead" | "bytesWritten";
export const LIMIT_COUNTERS: readonly LimitCounter[] = ["rowsRead", "documentsRead", "rowsWritten", "bytesRead", "bytesWritten"];

/**
 * What one top-level call used, against the limits it ran with (nested `ctx.runQuery`/`runMutation` and triggers
 * included): what `ctx.meta.getTransactionMetrics()` reports. Counters count the work done, also work a savepoint
 * undid (a nested call that threw), like the SQLite rows.
 */
export type Usage = {
  rowsRead: number;
  documentsRead: number;
  rowsWritten: number;
  /** See `Limits.bytesRead`. */
  bytesRead: number;
  /** See `Limits.bytesWritten`. */
  bytesWritten: number;
  /**
   * Reads the function asked for: each `ctx.db.get`, each `ctx.db.query(...)` (a search included, whatever its
   * terminal reads), each `ctx.db.sql` statement. A write's own read of its document and an aggregate read are not
   * queries. No limit.
   */
  databaseQueries: number;
  /** Documents inserted, patched, replaced or deleted (a write that changes nothing is none; index rows are not documents). No limit. */
  documentsWritten: number;
  /** `ctx.scheduler.runAfter`/`runAt` calls (a job cancelled later still counts). No limit. */
  functionsScheduled: number;
  /** The scheduled jobs' arguments, each at its encoded size (the `documentSize` measure). No limit. */
  scheduledFunctionArgsBytes: number;
  limits: Limits;
};

/** A `Usage` with nothing used yet. */
export const newUsage = (limits: Limits): Usage => ({
  rowsRead: 0,
  documentsRead: 0,
  rowsWritten: 0,
  bytesRead: 0,
  bytesWritten: 0,
  databaseQueries: 0,
  documentsWritten: 0,
  functionsScheduled: 0,
  scheduledFunctionArgsBytes: 0,
  limits,
});

/**
 * Adds `n` bytes of stored document data read (`Limits.bytesRead`) to a transaction's usage; past its limit,
 * `TooManyBytesRead`. A function over the usage rather than a closure per transaction: it runs on every read.
 */
export function readBytes(u: Usage, n: number): void {
  u.bytesRead += n;
  if (u.bytesRead > u.limits.bytesRead) throw new EmberError("TooManyBytesRead", `Too many bytes read in one transaction (limit ${u.limits.bytesRead})`);
}

/** One document about to be written (`size`: its encoded size, `checkDoc`'s; 0 for a delete), before the write. */
export function wroteDocument(u: Usage, size: number): void {
  u.documentsWritten++;
  wroteBytes(u, size);
}

/** `size` more bytes written that are no document of their own: a body of a `v.blob()` field. */
export function wroteBytes(u: Usage, size: number): void {
  u.bytesWritten += size;
  if (u.bytesWritten > u.limits.bytesWritten) throw new EmberError("TooManyBytesWritten", `Too many bytes written in one transaction (limit ${u.limits.bytesWritten})`);
}

/** `limits` without its counters (the replication applier's own writes): only the size of one document stays bounded. */
export const uncounted = (limits: Limits): Limits =>
  Object.freeze({ ...limits, rowsRead: Infinity, documentsRead: Infinity, rowsWritten: Infinity, bytesRead: Infinity, bytesWritten: Infinity, triggerRuns: Infinity });

/** Moves what `from` counted into `to`; `from` starts again at 0. */
export function addUsage(to: Usage, from: Usage): void {
  for (const k of COUNTED) {
    to[k] += from[k];
    from[k] = 0;
  }
}
const COUNTED = ["rowsRead", "documentsRead", "rowsWritten", "bytesRead", "bytesWritten", "databaseQueries", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes"] as const;

/** The byte counters, which a usage recorded before they existed lacks (with their limits). */
type ByteCounter = "bytesRead" | "bytesWritten";

/**
 * What `usageFractions` reads: a `Usage`, or one shaped as before the byte counters existed (they count as 0), so a
 * caller written against that shape still compiles.
 */
export type UsageCounts = Pick<Usage, Exclude<LimitCounter, ByteCounter>> &
  Partial<Pick<Usage, ByteCounter>> & { limits: Omit<Limits, ByteCounter> & Partial<Pick<Limits, ByteCounter>> };

/** Fraction of each limit a call used (0 when the limit does not apply). */
export function usageFractions(u: UsageCounts): Record<LimitCounter, number> {
  const f = (k: LimitCounter) => {
    const limit = u.limits[k] ?? 0;
    return limit > 0 ? (u[k] ?? 0) / limit : 0;
  };
  return { rowsRead: f("rowsRead"), documentsRead: f("documentsRead"), rowsWritten: f("rowsWritten"), bytesRead: f("bytesRead"), bytesWritten: f("bytesWritten") };
}

/** One counter of `ctx.meta.getTransactionMetrics()`: used so far, and what is left before its limit. */
export type TransactionMetric = { used: number; remaining: number };

/**
 * `ctx.meta.getTransactionMetrics()` (Convex's shape, synchronous here): what the transaction used so far against its
 * effective limits (the project's, then the function's own; nested calls spend the outer call's budget). A counter
 * Ember does not limit (`databaseQueries`, `documentsWritten`, `functionsScheduled`, `scheduledFunctionArgsBytes`)
 * reports `remaining: Infinity`. `rowsRead` and `rowsWritten` are Ember's own SQLite row counters (`limits.rowsRead`,
 * `limits.rowsWritten`).
 */
export type TransactionMetrics = {
  bytesRead: TransactionMetric;
  bytesWritten: TransactionMetric;
  databaseQueries: TransactionMetric;
  documentsRead: TransactionMetric;
  documentsWritten: TransactionMetric;
  functionsScheduled: TransactionMetric;
  scheduledFunctionArgsBytes: TransactionMetric;
  rowsRead: TransactionMetric;
  rowsWritten: TransactionMetric;
};

/**
 * `ctx.meta` of a query or a mutation: Convex's `QueryMeta`/`MutationMeta`, with its transaction metrics only, and
 * synchronous (handlers are, PLAN D6). Actions have none: they run no transaction.
 */
export interface QueryMeta {
  /** What this transaction used so far and what is left of each limit (`TransactionMetrics`). */
  getTransactionMetrics(): TransactionMetrics;
}
/** `ctx.meta` of a mutation (the same as a query's). */
export type MutationMeta = QueryMeta;

const limited = (used: number, limit: number): TransactionMetric => ({ used, remaining: Math.max(0, limit - used) });
const unlimited = (used: number): TransactionMetric => ({ used, remaining: Infinity });

/** `ctx.meta.getTransactionMetrics()` of a transaction's usage (a fresh object on every call). */
export function transactionMetrics(u: Usage): TransactionMetrics {
  const l = u.limits;
  return {
    bytesRead: limited(u.bytesRead, l.bytesRead),
    bytesWritten: limited(u.bytesWritten, l.bytesWritten),
    databaseQueries: unlimited(u.databaseQueries),
    documentsRead: limited(u.documentsRead, l.documentsRead),
    documentsWritten: unlimited(u.documentsWritten),
    functionsScheduled: unlimited(u.functionsScheduled),
    scheduledFunctionArgsBytes: unlimited(u.scheduledFunctionArgsBytes),
    rowsRead: limited(u.rowsRead, l.rowsRead),
    rowsWritten: limited(u.rowsWritten, l.rowsWritten),
  };
}

/** From this fraction of a limit on, `ember dev` and the dashboard warn. */
export const LIMIT_WARN_AT = 0.7;

const COUNTER_TEXT: Record<LimitCounter, { what: string; error: string; fix: string }> = {
  rowsRead: { what: "SQLite rows read", error: "TooManyReads", fix: "narrow the scan with an index or paginate" },
  documentsRead: { what: "documents read", error: "TooManyDocumentsRead", fix: "paginate, or narrow the scan with an index instead of .filter()" },
  rowsWritten: { what: "rows written", error: "TooManyWrites", fix: "split the work into scheduled batches" },
  bytesRead: { what: "bytes read", error: "TooManyBytesRead", fix: "paginate, or read fewer or smaller documents (large values belong in file storage)" },
  bytesWritten: { what: "bytes written", error: "TooManyBytesWritten", fix: "split the work into scheduled batches" },
};

/** Whether the error is one of a counter of the whole call. `DocumentTooLarge` is about one document. */
export const isTransactionLimit = (code: string): boolean => LIMIT_COUNTERS.some((k) => COUNTER_TEXT[k].error === code);

/**
 * The warning for each counter at or above 70% of its limit (`fractions` from `usageFractions`, or the peaks the
 * dashboard reads from Analytics Engine). The same text in `ember dev` and the dashboard.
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

const KEYS: readonly (keyof Limits)[] = ["rowsRead", "documentsRead", "rowsWritten", "bytesRead", "bytesWritten", "documentSize", "triggerRuns"];

/**
 * Checks a `limits` object (`where`: who declared it, for the message): known keys only (`allowed`), positive integers,
 * at most `MAX_LIMITS`. Returns a frozen copy without undefined entries. Throws an Error (a definition mistake).
 */
export function checkLimits(limits: unknown, where: string, allowed: readonly (keyof Limits)[] = KEYS): Readonly<Partial<Limits>> {
  if (limits === undefined) return Object.freeze({});
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) throw new Error(`${where}: limits must be an object`);
  const out: Partial<Limits> = {};
  for (const [k, x] of Object.entries(limits)) {
    if (x === undefined) continue;
    if (!(KEYS as readonly string[]).includes(k)) throw new Error(`${where}: unknown limit ${JSON.stringify(k)} (known: ${KEYS.join(", ")})`);
    if (!(allowed as readonly string[]).includes(k)) throw new Error(`${where}: limits.${k} does not apply here (allowed: ${allowed.join(", ")})`);
    const key = k as keyof Limits;
    if (typeof x !== "number" || !Number.isInteger(x) || x < 1) throw new Error(`${where}: limits.${k} must be a positive integer`);
    if (x > MAX_LIMITS[key]) throw new Error(`${where}: limits.${k} is ${x}, above the ceiling of ${MAX_LIMITS[key]} (MAX_LIMITS: a transaction holds the shard's only thread)`);
    out[key] = x;
  }
  return Object.freeze(out);
}

/** Limits a query may set (it writes nothing). */
export const QUERY_LIMIT_KEYS: readonly (keyof Limits)[] = ["rowsRead", "documentsRead", "bytesRead"];
