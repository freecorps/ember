// The test driver keeps its compiled statements and asks each once whether it gives rows. It must answer as a statement
// compiled for the call does, whatever happened to the schema since: here each call is made on a second database too,
// by a new statement.
import { DatabaseSync, StatementSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import type { SqlValue } from "../src/index.ts";

const outcome = (fn: () => unknown) => {
  try {
    return { is: fn() };
  } catch (e) {
    return { throws: String(e) };
  }
};

/** `run` makes one call on the driver and one by a new statement, expects the same of both and gives it back. */
function pair() {
  const driver = createNodeSqliteDriver();
  const fresh = new DatabaseSync(":memory:");
  const anew = (raw: boolean, sql: string, params: SqlValue[]) => {
    const st = fresh.prepare(sql);
    if (!st.columns().length) return { rows: [], rowsRead: 0, rowsWritten: Number(st.run(...(params as SQLInputValue[])).changes) };
    const rows = (st.all(...(params as SQLInputValue[])) as Record<string, unknown>[]).map((r) => (raw ? Object.values(r) : r));
    const writes = /^(INSERT|UPDATE|DELETE|REPLACE)/.test(sql);
    return { rows, rowsRead: writes ? 0 : rows.length, rowsWritten: writes ? rows.length : 0 };
  };
  const call = (raw: boolean, sql: string, params: SqlValue[], at = sql) => {
    const got = outcome(() => (raw ? driver.execRaw! : driver.exec)(sql, ...params));
    expect(got, at).toEqual(outcome(() => anew(raw, sql, params)));
    return got as { is?: { rows: unknown[]; rowsWritten: number }; throws?: string };
  };
  const both = (sql: string) => {
    const got = outcome(() => driver.db.exec(sql));
    expect(got, sql).toEqual(outcome(() => fresh.exec(sql)));
    return got;
  };
  return { driver, call, both };
}

describe.each([["exec", false], ["execRaw", true]] as const)("the test driver's kept statements: %s", (_, raw) => {
  test("SELECT * after ALTER TABLE, a rollback, and a table dropped and made again", () => {
    const { call, both } = pair();
    const read = () => call(raw, "SELECT * FROM t", []);
    both("CREATE TABLE t (a); INSERT INTO t VALUES (1)");
    expect(read().is!.rows).toHaveLength(1);
    both("ALTER TABLE t ADD COLUMN b DEFAULT 2");
    expect(read().is!.rows).toEqual([raw ? [1, 2] : { a: 1, b: 2 }]);
    both("BEGIN; ALTER TABLE t RENAME COLUMN a TO z");
    expect(read().is!.rows).toEqual([raw ? [1, 2] : { z: 1, b: 2 }]);
    both("ROLLBACK");
    expect(read().is!.rows).toEqual([raw ? [1, 2] : { a: 1, b: 2 }]);
    both("DROP TABLE t");
    for (let i = 0; i < 2; i++) expect(read().throws).toMatch("no such table: t");
    both("CREATE TABLE t (x, y, w)");
    expect(read().is!.rows).toEqual([]);
    both("INSERT INTO t VALUES (3, 4, 5)");
    expect(read().is!.rows).toEqual([raw ? [3, 4, 5] : { x: 3, y: 4, w: 5 }]);
  });

  test("INSERT with and without RETURNING, over the same changes", () => {
    const { call, both } = pair();
    both("CREATE TABLE t (a)");
    const insert = () => [call(raw, "INSERT INTO t (a) VALUES (?)", [1]), call(raw, "INSERT INTO t (a) VALUES (?) RETURNING *", [2])];
    expect(insert().map((r) => [r.is!.rows.length, r.is!.rowsWritten])).toEqual([[0, 1], [1, 1]]);
    both("ALTER TABLE t ADD COLUMN b DEFAULT 7");
    expect(insert()[1]!.is!.rows).toEqual([raw ? [2, 7] : { a: 2, b: 7 }]);
    both("DROP TABLE t");
    for (const r of insert()) expect(r.throws).toMatch("no such table: t");
    both("CREATE TABLE t (b, a)");
    expect(insert()[1]!.is!.rows).toEqual([raw ? [null, 2] : { b: null, a: 2 }]);
  });

  test("a PRAGMA with a value and without one", () => {
    const { call, both } = pair();
    both("CREATE TABLE t (a)");
    for (const [i, on] of [1, 0, 1, 1, 0].entries()) {
      expect(call(raw, `PRAGMA foreign_keys = ${on}`, []).is!.rows).toEqual([]);
      expect(call(raw, "PRAGMA foreign_keys", []).is!.rows).toEqual([raw ? [on] : { foreign_keys: on }]);
      call(raw, `PRAGMA user_version = ${on + 5}`, []);
      expect(call(raw, "PRAGMA user_version", []).is!.rows).toEqual([raw ? [on + 5] : { user_version: on + 5 }]);
      expect(call(raw, "PRAGMA table_info(t)", []).is!.rows).toHaveLength(i + 1);
      both(`ALTER TABLE t ADD COLUMN b${i}`);
    }
  });

  test("a statement that throws at its first call, and at a later one", () => {
    const { call, both } = pair();
    const [insert, returning] = ["INSERT INTO t VALUES (?)", "INSERT INTO t VALUES (?) RETURNING a"];
    // Not compiled: the table is not there yet.
    expect(call(raw, insert, [1]).throws).toMatch("no such table: t");
    both("CREATE TABLE t (a UNIQUE); INSERT INTO t VALUES (1)");
    // Compiled, and refused when it runs.
    for (let i = 0; i < 2; i++) for (const q of [insert, returning]) expect(call(raw, q, [1]).throws).toMatch("UNIQUE constraint failed: t.a");
    expect(call(raw, insert, [2]).is).toEqual({ rows: [], rowsRead: 0, rowsWritten: 1 });
    expect(call(raw, returning, [3]).is).toEqual({ rows: [raw ? [3] : { a: 3 }], rowsRead: 0, rowsWritten: 1 });
    // A column more than the statement has values: refused when SQLite compiles it again.
    both("ALTER TABLE t ADD COLUMN b");
    for (const q of [insert, returning]) expect(call(raw, q, [4]).throws).toMatch("table t has 2 columns but 1 values were supplied");
  });

  test("the columns are asked for once for each text", () => {
    const driver = createNodeSqliteDriver();
    let asked = 0;
    const prepare = driver.db.prepare.bind(driver.db);
    driver.db.prepare = (...a) => {
      const st: StatementSync = prepare(...a);
      const columns = st.columns.bind(st);
      st.columns = () => (asked++, columns());
      return st;
    };
    driver.db.exec("CREATE TABLE t (a)");
    const run = raw ? driver.execRaw! : driver.exec;
    for (let i = 0; i < 5; i++) run("SELECT * FROM t WHERE a = ?", i);
    expect(asked).toBe(1);
  });
});

test("a random walk of statements, schema changes and transactions answers as new statements do", () => {
  let seed = 1;
  const random = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
  const some = <T>(xs: readonly T[]) => xs[random(xs.length)]!;
  const { call, both } = pair();
  const seen = { rows: 0, none: 0, threw: 0 };
  for (let i = 0; i < 6_000; i++) {
    const t = some(["t", "u"]);
    if (random(6) === 0) {
      both(some(["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s", "ROLLBACK TO s"]));
      continue;
    }
    const sql = some([
      `SELECT * FROM ${t}`, `SELECT * FROM ${t} WHERE a = ?`, `SELECT typeof(a) AS k, count(*) AS n FROM ${t} GROUP BY 1 ORDER BY 1`, `WITH x AS (SELECT * FROM ${t}) SELECT * FROM x`,
      `INSERT INTO ${t} (a) VALUES (?)`, `INSERT INTO ${t} (a) VALUES (?) RETURNING *`, `INSERT INTO ${t} VALUES (?)`, `REPLACE INTO ${t} (a) VALUES (?) RETURNING a`,
      `UPDATE ${t} SET a = ?`, `UPDATE ${t} SET a = ? RETURNING *`, `DELETE FROM ${t} WHERE a = ?`, `DELETE FROM ${t} RETURNING *`,
      `SELECT changes() AS c, last_insert_rowid() AS r, total_changes() AS n`,
      `PRAGMA table_info(${t})`, `PRAGMA index_list(${t})`, `PRAGMA foreign_keys`, `PRAGMA foreign_keys = ${random(2)}`, `PRAGMA user_version`, `PRAGMA user_version = ${random(3)}`,
      `CREATE TABLE ${t} (a)`, `CREATE TABLE ${t} (a TEXT UNIQUE, b DEFAULT 3)`, `DROP TABLE ${t}`, `ALTER TABLE ${t} ADD COLUMN c DEFAULT 4`, `ALTER TABLE ${t} RENAME COLUMN a TO z`,
    ]);
    const got = call(random(2) === 0, sql, sql.includes("?") ? [some<SqlValue>([1, 2.5, "x", null, new Uint8Array([1, 2]), i])] : [], `step ${i}: ${sql}`);
    seen[got.throws !== undefined ? "threw" : got.is!.rows.length ? "rows" : "none"]++;
  }
  for (const [kind, times] of Object.entries(seen)) expect(times, kind).toBeGreaterThan(500);
});

test("no PRAGMA changes whether it gives rows when the schema does", () => {
  // Without the two heap limits, which hold for the whole process.
  const names = (new DatabaseSync(":memory:").prepare("PRAGMA pragma_list").all() as { name: string }[]).map((x) => x.name).filter((n) => !n.endsWith("heap_limit"));
  expect(names.length).toBeGreaterThan(40);
  /** Whether a new statement gives rows; null when it does not compile. */
  const gives = (db: DatabaseSync, sql: string) => (outcome(() => db.prepare(sql).columns().length > 0) as { is?: boolean }).is ?? null;
  let checked = 0;
  for (const name of names) {
    for (const sql of [`PRAGMA ${name}`, `PRAGMA ${name} = 1`, `PRAGMA ${name}(t)`, `PRAGMA ${name}(i)`]) {
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE TABLE t (a, b)");
      const first = gives(db, sql);
      if (first === null) continue;
      const kept = db.prepare(sql);
      for (const change of ["CREATE INDEX i ON t (a)", "ALTER TABLE t ADD COLUMN c", "DROP TABLE t", "CREATE TABLE t (z)"]) {
        outcome(() => db.exec(change)); // (some pragmas forbid it: `query_only = 1`)
        outcome(() => kept.all()); // compiled again here
        expect(kept.columns().length > 0, `${sql}, ${change}`).toBe(first);
        expect([first, null], `${sql}, ${change}`).toContain(gives(db, sql));
        checked++;
      }
      db.close();
    }
  }
  expect(checked).toBeGreaterThan(800);
});

test("a Node whose node:sqlite does not tell a statement's columns is refused when the driver is made", () => {
  const columns = Object.getOwnPropertyDescriptor(StatementSync.prototype, "columns")!;
  delete (StatementSync.prototype as Partial<StatementSync>).columns;
  try {
    expect(() => createNodeSqliteDriver()).toThrow(/needs Node 22\.16 or later/);
  } finally {
    Object.defineProperty(StatementSync.prototype, "columns", columns);
  }
  expect(createNodeSqliteDriver().exec("SELECT 1 AS x").rows).toEqual([{ x: 1 }]);
});
