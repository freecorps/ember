/**
 * Runs a database's statements, each text compiled once: half of the harness's SQLite time went into compiling the same
 * few hundred again.
 *
 * - **The key** is the text, in a map of one `DatabaseSync`. At most `MOST` are kept: then all are forgotten.
 * - **What makes one stale** is the schema, and SQLite sees to that: it compiles a statement again when the schema changed
 *   since, a rollback included, and what does not compile then is an error of that call. Only statements on rows are
 *   kept: some pragmas act when they are compiled. (On Node 22 and 23 the first call of a kept `SELECT *` after the
 *   change still gives the columns from before it. The repository needs Node 24.)
 * - Whether a text gives rows is asked once per compiled statement: no schema changes that.
 * - A compiled statement is one cursor. It never leaves this file, and its answer is read whole before the next one runs.
 * - `EMBER_TESTS_FULL=1`: nothing is kept.
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

export const MOST = 1_000;
const ON_ROWS = /^\s*(SELECT|INSERT|REPLACE|UPDATE|DELETE|WITH)\b/i;

export interface Answer {
  rows: Record<string, unknown>[];
  /** Rows that it wrote; 0 for a statement that gives rows. */
  changes: number;
}

export function statements(db: DatabaseSync, keep = process.env["EMBER_TESTS_FULL"] !== "1"): (q: string, params: SQLInputValue[]) => Answer {
  const kept = new Map<string, { st: StatementSync; reads: boolean }>();
  return (q, params) => {
    let one = kept.get(q);
    if (!one) {
      const st = db.prepare(q);
      // Asked once: it describes every column, which takes longer than reading a row.
      one = { st, reads: st.columns().length > 0 };
      if (keep && ON_ROWS.test(q)) {
        if (kept.size >= MOST) kept.clear();
        kept.set(q, one);
      }
    }
    const { st, reads } = one;
    if (reads) return { rows: st.all(...params) as Record<string, unknown>[], changes: 0 };
    return { rows: [], changes: Number(st.run(...params).changes) };
  };
}
