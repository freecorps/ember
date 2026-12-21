import { EmberError } from "@freecorps/ember-server";
import type { SqlRawResult } from "@freecorps/ember-server";
import type { SqlDriver, SqlExecResult, SqlValue } from "./engine-types.ts";

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";
}

/** `[statements, rowsRead, rowsWritten]` per statement kind. */
export type SqlCounter = [number, number, number];
export interface SqlCounters {
  select: SqlCounter;
  insert: SqlCounter;
  update: SqlCounter;
  delete: SqlCounter;
  /** DDL, `WITH ...`, pragmas and anything else. */
  other: SqlCounter;
  transactions: number;
}

export const newSqlCounters = (): SqlCounters => ({ select: [0, 0, 0], insert: [0, 0, 0], update: [0, 0, 0], delete: [0, 0, 0], other: [0, 0, 0], transactions: 0 });

/** The kind of a statement by its first keyword (one char code check per statement: no allocation). */
function statementKind(sql: string): "select" | "insert" | "update" | "delete" | "other" {
  let i = 0;
  while (i < sql.length && sql.charCodeAt(i) <= 32) i++;
  switch (sql.charCodeAt(i) | 32) {
    case 115: // s
      return (sql.charCodeAt(i + 1) | 32) === 101 ? "select" : "other";
    case 105: // i
      return "insert";
    case 117: // u
      return "update";
    case 100: // d
      return (sql.charCodeAt(i + 1) | 32) === 101 ? "delete" : "other";
    default:
      return "other";
  }
}

/** A single `SELECT` (the only statements a read-only driver runs): nothing after a `;` but whitespace. */
function isSingleSelect(sql: string): boolean {
  if (statementKind(sql) !== "select") return false;
  const semi = sql.indexOf(";");
  return semi < 0 || sql.slice(semi + 1).trim() === "";
}

/**
 * SqlDriver over `ctx.storage.sql` + `transactionSync`.
 * - BLOBs come back from DO SQLite as ArrayBuffer; they are normalized to Uint8Array.
 * - Nested `transaction` calls are savepoints (DO nests transactionSync natively).
 * - A callback that returns a Promise is rejected and its writes rolled back:
 *   transactionSync would otherwise commit before the async work runs.
 */
export class DoSqlDriver implements SqlDriver {
  depth = 0;
  /** Cumulative row counters (metrics: the shard diffs them around engine calls). */
  rowsRead = 0;
  rowsWritten = 0;
  /**
   * Statements run since this object started, by kind (the first keyword): `[statements, rowsRead, rowsWritten]`.
   * `transactions` counts `transaction()` calls (top level and savepoints). Separates SQL from JS in `inspect()`.
   */
  readonly counters: SqlCounters = newSqlCounters();

  /**
   * Set while the shard must not write (`RuntimeSchemaTooNew`: its runtime tables belong to a newer runtime): any
   * statement but a single `SELECT` throws this error instead of running. Null (always, outside that state) costs one
   * comparison per statement.
   */
  readOnly: { code: string; message: string; data?: unknown } | null = null;

  /** Called after a `transaction()` (or savepoint) rolled back, before its error propagates: in-memory copies are stale. */
  onRollback: (() => void) | null = null;

  constructor(private readonly storage: DurableObjectStorage) {}

  exec(sql: string, ...params: SqlValue[]): SqlExecResult {
    const cursor = this.cursor(sql, params);
    // Arrays (`raw()`) and one object per row built here: cheaper than the cursor's own row objects, copied again.
    const rows: Record<string, SqlValue>[] = [];
    const names = cursor.columnNames;
    // A statement without result columns (INSERT/UPDATE/DELETE without RETURNING, DDL) has no rows to read: SQLite
    // ran it whole on its first step, so the counters below are final without iterating.
    if (names.length > 0) for (const raw of cursor.raw()) {
      const row: Record<string, SqlValue> = {};
      for (let i = 0; i < names.length; i++) {
        const v = raw[i];
        row[names[i]!] = v instanceof ArrayBuffer ? new Uint8Array(v) : (v as SqlValue);
      }
      rows.push(row);
    }
    const { r, w } = this.count(sql, cursor);
    return { rows, rowsRead: r, rowsWritten: w };
  }

  /**
   * `exec` with arrays as the rows (`raw()`): no object per row, no property per column. Each row is a new array the
   * values are copied into (the cursor's own may be reused from one step to the next), BLOBs as Uint8Array (as `exec`
   * does); the counters move exactly as for `exec`.
   */
  execRaw(sql: string, ...params: SqlValue[]): SqlRawResult {
    const cursor = this.cursor(sql, params);
    const rows: SqlValue[][] = [];
    const n = cursor.columnNames.length;
    if (n > 0) for (const raw of cursor.raw()) {
      const row = new Array<SqlValue>(n);
      for (let i = 0; i < n; i++) {
        const v = raw[i];
        row[i] = v instanceof ArrayBuffer ? new Uint8Array(v) : (v as SqlValue);
      }
      rows.push(row);
    }
    const { r, w } = this.count(sql, cursor);
    return { rows, rowsRead: r, rowsWritten: w };
  }

  private cursor(sql: string, params: SqlValue[]): SqlStorageCursor<Record<string, SqlStorageValue>> {
    if (this.readOnly !== null && !isSingleSelect(sql)) throw new EmberError(this.readOnly.code, this.readOnly.message, this.readOnly.data);
    for (const p of params) {
      const t = typeof p;
      if (t === "bigint" || t === "boolean" || t === "undefined") {
        throw new TypeError(`SqlDriver: unsupported bind value of type ${t}; convert it in the engine`);
      }
    }
    return this.storage.sql.exec(sql, ...(params as (string | number | null | ArrayBuffer | ArrayBufferView)[]));
  }

  /** Read after the rows were: the cursor's counters are final once it is consumed. */
  private count(sql: string, cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): { r: number; w: number } {
    const r = cursor.rowsRead;
    const w = cursor.rowsWritten;
    this.rowsRead += r;
    this.rowsWritten += w;
    const c = this.counters[statementKind(sql)];
    c[0]++;
    c[1] += r;
    c[2] += w;
    return { r, w };
  }

  transaction<T>(fn: () => T): T {
    this.counters.transactions++;
    try {
      return this.storage.transactionSync(() => {
        this.depth++;
        try {
          const r = fn();
          if (isThenable(r)) {
            // Swallow the eventual rejection; the error below is the one that matters.
            Promise.resolve(r).catch(() => {});
            throw new TypeError("SqlDriver.transaction: callback returned a Promise; mutations must be synchronous");
          }
          return r;
        } finally {
          this.depth--;
        }
      });
    } catch (e) {
      this.onRollback?.();
      throw e;
    }
  }
}
