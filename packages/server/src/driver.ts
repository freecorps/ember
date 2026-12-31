// The minimal synchronous SQL adapter the engine runs on (docs/design/contracts.md). The runtime implements it
// over Durable Object `ctx.storage.sql`; tests use node:sqlite (`@freecorps/ember-server/testing`).

import type { SqlValue } from "@freecorps/ember-values";

export type { SqlValue };
export type SqlRow = Record<string, SqlValue>;
export type SqlResult = { rows: SqlRow[]; rowsRead: number; rowsWritten: number };
/** `SqlDriver.execRaw`: each row as an array of its values, in the statement's column order. */
export type SqlRawResult = { rows: SqlValue[][]; rowsRead: number; rowsWritten: number };

export interface SqlDriver {
  /** Runs one statement. */
  exec(sql: string, ...params: SqlValue[]): SqlResult;
  /**
   * Optional: `exec` with each row as an array (column order), no object per row. The engine reads its hot paths (a
   * query's scans and `db.get`) through it when the driver has it, and through `exec` otherwise: the same statements,
   * values, rows read and written (BLOBs as Uint8Array, as `exec`).
   */
  execRaw?(sql: string, ...params: SqlValue[]): SqlRawResult;
  /**
   * Synchronous. Nested = savepoint. Throws if `fn` returns a Promise (and rolls back). A commit that fails (another connection reads
   * the file) leaves no transaction open: all that is written after it would be lost with it.
   */
  transaction<T>(fn: () => T): T;
  /**
   * Runs `undo` if the transaction (or savepoint) that is open now rolls back, or one around it; never once the outermost
   * commits, and nothing to do when none is open. For what an object keeps in memory of what it wrote in a transaction of its caller.
   */
  ifRolledBack?(undo: () => void): void;
  /**
   * True when a TEXT value is read back cut at its first NUL though stored whole (node:sqlite on Node 22). The engine
   * then decides whether a write changes an index key from the stored key, not from the document read. DO SQLite: no.
   */
  readonly truncatesTextAtNul?: boolean;
}

/**
 * What a driver keeps for `ifRolledBack`: each `undo` with the depth of the transaction it was given in.
 * @internal
 */
export class Undos {
  private list: Array<{ depth: number; undo: () => void }> = [];

  /** `depth`: of the transactions that are open (0: none, and nothing can be rolled back). */
  add(depth: number, undo: () => void): void {
    if (depth > 0) this.list.push({ depth, undo });
  }

  /** The transaction in `depth` others ended. What a savepoint kept is now for the one around it to take back. */
  ended(depth: number, rolledBack: boolean): void {
    if (!this.list.length) return;
    const inside = this.list.filter((u) => u.depth > depth);
    this.list = this.list.filter((u) => u.depth <= depth);
    for (const u of inside) {
      if (rolledBack) u.undo();
      else this.add(depth, u.undo);
    }
  }
}

/**
 * For a driver's `transaction` whose savepoint `name` has failed: takes it back. Where the outermost one could not be committed
 * (`database is locked`), its `RELEASE` cannot be either, and it would stay open: every later write would seem to work, and go with it.
 * What fails here is thrown, so that whoever goes on after an error (migrate.ts) is told that the whole transaction is gone.
 * @internal
 */
export function undoSavepoint(exec: (sql: string) => unknown, name: string): void {
  try {
    exec(`ROLLBACK TO ${name}`);
    exec(`RELEASE ${name}`);
  } catch (e) {
    try {
      exec("ROLLBACK");
    } catch {
      // None is open any more: SQLite has rolled back by itself (a full disk).
    }
    throw e;
  }
}

/** Quotes an SQL identifier. */
export const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;
/** Quotes an SQL string literal. */
export const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
