// node:sqlite-backed SqlDriver for tests, on Node 24. Not imported by the main entry: values/server stay free of Node-only
// APIs, and run on older versions than this file.

import { createHash } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Undos, type SqlDriver, type SqlRawResult, type SqlResult, type SqlRow, type SqlValue } from "./driver.ts";
import { memoManifestHash } from "./schema.ts";

export type NodeSqliteDriver = SqlDriver & {
  db: DatabaseSync;
  close(): void;
  /** Number of statements executed (for tests). */
  statements: number;
};

/**
 * node:sqlite on Node 22 binds a view over a zero-length ArrayBuffer as NULL (Node 24: an empty BLOB, as DO SQLite):
 * such a parameter is bound as `new Uint8Array(0)`, which every version binds as an empty BLOB.
 */
const EMPTY_BLOB_AS_NULL = (db: DatabaseSync): boolean => (db.prepare("SELECT typeof(?) AS t").get(new Uint8Array(new ArrayBuffer(0))) as { t: string }).t !== "blob";
/**
 * A compiled statement and whether it gives rows (it has columns). That holds whatever becomes of the schema: SQLite
 * compiles the statement again when it changed, which can change the columns but not whether there are any. (What can
 * change that is the connection: `PRAGMA count_changes`, which gives writes a row, and an authorizer. Nothing here uses
 * either.) So it is asked once, and not the columns: describing them takes longer than reading a row.
 */
interface Kept {
  stmt: StatementSync;
  givesRows: boolean;
}
const kept = (stmt: StatementSync): Kept => ({ stmt, givesRows: stmt.columns().length > 0 });
type Bind = null | number | string | Uint8Array;
const bindable = (params: SqlValue[]): Bind[] => {
  let out: Bind[] | undefined;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p instanceof Uint8Array && p.byteLength === 0) (out ??= params.slice() as Bind[])[i] = new Uint8Array(0);
  }
  return out ?? (params as Bind[]);
};

/**
 * A `SqlDriver` over `node:sqlite`, for tests. Node 24 is what is supported and tested. It opens from Node 22.16 (23.11 of
 * Node 23) on, with these known gaps before Node 24:
 * - Numbered parameters (`?1`) cannot be bound by position: global indexes, external indexes and staged index backfills
 *   fail with "column index out of range".
 * - The first call of a kept `SELECT *` after a schema change can give the columns from before it.
 * - `DatabaseSync` has no `serialize`: `@freecorps/ember-testing` migrates each shard instead of copying a migrated one.
 * - The official build of Node 23.11.1 has no FTS5: search indexes fail.
 */
export function createNodeSqliteDriver(path = ":memory:"): NodeSqliteDriver {
  // Without it nothing tells a write from a read that found no rows.
  if (typeof StatementSync.prototype.columns !== "function") {
    throw new Error(`createNodeSqliteDriver: use Node 24. node:sqlite of ${process.version} cannot tell whether a statement gives rows`);
  }
  const db = new DatabaseSync(path);
  const fixEmpty = EMPTY_BLOB_AS_NULL(db);
  // Node 22 reads TEXT back up to its first NUL (the value is stored whole): the engine is told (`truncatesTextAtNul`).
  const truncatesTextAtNul = (db.prepare("SELECT ? AS s").get("a\u0000b") as { s: string }).s !== "a\u0000b";
  const cache = new Map<string, Kept>();
  const rawCache = new Map<string, Kept>();
  let depth = 0;
  const undos = new Undos();
  let sp = 0;
  const driver: NodeSqliteDriver = {
    db,
    statements: 0,
    truncatesTextAtNul,
    close: () => db.close(),
    exec(sql: string, ...params: SqlValue[]): SqlResult {
      driver.statements++;
      let known = cache.get(sql);
      if (!known) {
        known = kept(db.prepare(sql));
        if (cache.size > 500) cache.clear();
        cache.set(sql, known);
      }
      const { stmt, givesRows } = known;
      const args = fixEmpty ? bindable(params) : (params as Bind[]);
      if (givesRows) {
        const rows = stmt.all(...args) as SqlRow[];
        const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql);
        return { rows, rowsRead: isWrite ? 0 : rows.length, rowsWritten: isWrite ? rows.length : 0 };
      }
      const r = stmt.run(...args);
      return { rows: [], rowsRead: 0, rowsWritten: Number(r.changes) };
    },
    transaction<T>(fn: () => T): T {
      const name = `ember_sp_${sp++}`;
      db.exec(`SAVEPOINT ${name}`);
      depth++;
      let undone = false;
      try {
        const out = fn();
        if (out && typeof (out as { then?: unknown }).then === "function") {
          Promise.resolve(out).catch(() => {});
          throw new Error("transaction(fn): fn must be synchronous (it returned a Promise)");
        }
        db.exec(`RELEASE ${name}`);
        return out;
      } catch (e) {
        undone = true;
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
        undos.ended(depth, undone);
      }
    },
    ifRolledBack: (undo) => undos.add(depth, undo),
  };
  // Rows as arrays (`setReturnArrays`), or the objects' values in column order on Node 23, which has none. Not
  // enumerable: a test wrapping the driver (`{ ...driver, exec }`) sees every statement through its own `exec`; one
  // that replaces `driver.exec` too (array rows are then built from what its `exec` returns).
  const ownExec = driver.exec;
  Object.defineProperty(driver, "execRaw", {
    enumerable: false,
    configurable: true,
    writable: true,
    value(sql: string, ...params: SqlValue[]): SqlRawResult {
      if (driver.exec !== ownExec) {
        const r = driver.exec(sql, ...params);
        return { rows: r.rows.map((o) => Object.values(o)), rowsRead: r.rowsRead, rowsWritten: r.rowsWritten };
      }
      let known = rawCache.get(sql);
      if (!known) {
        known = kept(db.prepare(sql));
        if (typeof known.stmt.setReturnArrays === "function") known.stmt.setReturnArrays(true);
        if (rawCache.size > 500) rawCache.clear();
        rawCache.set(sql, known);
      }
      const { stmt, givesRows } = known;
      if (!givesRows) {
        const r = driver.exec(sql, ...params);
        return { rows: [], rowsRead: r.rowsRead, rowsWritten: r.rowsWritten };
      }
      driver.statements++;
      const args = fixEmpty ? bindable(params) : (params as Bind[]);
      const all = stmt.all(...args) as unknown[];
      const rows = all.map((r) => (Array.isArray(r) ? (r as SqlValue[]) : Object.values(r as SqlRow)));
      const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql);
      return { rows, rowsRead: isWrite ? 0 : rows.length, rowsWritten: isWrite ? rows.length : 0 };
    },
  });
  return driver;
}

/**
 * From here on this process hashes each manifest once. A test harness composes the app and its schema for every test, and the
 * hash of some hundred tables takes tens of ms in JavaScript. By a native digest of the manifest's text, so that a manifest
 * that differs in anything is another one.
 */
export function rememberManifestHashes(max = 500): void {
  const known = new Map<string, string>();
  memoManifestHash((text, hash) => {
    const key = createHash("sha256").update(text).digest("base64");
    let h = known.get(key);
    if (h === undefined) {
      if (known.size >= max) known.clear();
      known.set(key, (h = hash()));
    }
    return h;
  });
}
