/** `statements.ts`: a text is compiled once, and answers as a new statement does, whatever happened to the schema. */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MOST, statements } from "./statements.ts";

function open(keep?: boolean) {
  const db = new DatabaseSync(":memory:");
  let compiled = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (...a) => (compiled++, prepare(...a));
  const answer = statements(db, keep);
  db.exec(`CREATE TABLE t (a); INSERT INTO t VALUES (1)`);
  return { db, answer: (q: string, ...params: SQLInputValue[]) => answer(q, params), compiled: () => compiled };
}

describe("a database's statements", () => {
  it("compiles a text once, over rows that change and transactions that open and commit", () => {
    const { db, answer, compiled } = open(true);
    for (let i = 0; i < 3; i++) {
      for (const [begin, commit] of [["BEGIN", "COMMIT"], ["SAVEPOINT s", "RELEASE s"]] as const) {
        db.exec(begin);
        expect(answer("INSERT INTO t VALUES (?)", i).changes).toBe(1);
        db.exec(commit);
      }
      expect(answer("SELECT * FROM t").rows).toHaveLength(2 * i + 3);
      expect(answer("SELECT * FROM t WHERE a = ?", 7).rows).toEqual([]);
    }
    expect(compiled()).toBe(3);
  });

  it("keeps nothing with EMBER_TESTS_FULL=1", () => {
    const { answer, compiled } = open();
    for (let i = 0; i < 3; i++) expect(answer("SELECT * FROM t").rows).toEqual([{ a: 1 }]);
    expect(compiled()).toBe(process.env["EMBER_TESTS_FULL"] === "1" ? 3 : 1);
  });

  const add = "ALTER TABLE t ADD COLUMN b DEFAULT 2";
  const one = [{ a: 1 }];
  const both = [{ a: 1, b: 2 }];

  it("a text read before the change is read anew after it, and after a rollback takes it back", () => {
    const o = open(true);
    const read = () => o.answer("SELECT * FROM t").rows;
    expect(read()).toEqual(one);
    for (const [begin, back] of [["BEGIN", "ROLLBACK"], ["SAVEPOINT s", "ROLLBACK TO s"]] as const) {
      o.db.exec(begin);
      o.answer(add);
      expect(read()).toEqual(both);
      o.db.exec(back);
      expect(read()).toEqual(one);
    }
  });

  it("throws at the same call as a new statement, each time, and works again once it can", () => {
    const o = open(true);
    const read = () => o.answer("SELECT * FROM t").rows;
    read();
    o.answer("DROP TABLE t");
    for (let i = 0; i < 2; i++) expect(read).toThrow("no such table: t");
    o.answer("CREATE TABLE t (z UNIQUE, y)");
    expect(read()).toEqual([]);
    for (let i = 0; i < 2; i++) expect(() => o.answer("INSERT INTO t VALUES (1)")).toThrow("table t has 2 columns but 1 values were supplied");
    o.answer("INSERT INTO t VALUES (?, ?)", 5, 6);
    for (let i = 0; i < 2; i++) expect(() => o.answer("INSERT INTO t VALUES (?, ?)", 5, 6)).toThrow("UNIQUE constraint failed: t.z");
    expect(o.answer("INSERT INTO t VALUES (?, ?)", 7, 8)).toEqual({ rows: [], changes: 1 });
    expect(read()).toEqual([{ z: 5, y: 6 }, { z: 7, y: 8 }]);
  });

  it("a pragma, which may act when it is compiled, is compiled each time", () => {
    const { answer, compiled } = open();
    for (const on of [1, 0, 1, 0]) {
      answer(`PRAGMA foreign_keys = ${on}`);
      expect(answer("PRAGMA foreign_keys").rows).toEqual([{ foreign_keys: on }]);
    }
    expect(compiled()).toBe(8);
  });

  it("keeps at most so many texts", () => {
    const o = open(true);
    const all = MOST + 1;
    for (let i = 0; i < all; i++) o.answer(`SELECT ${i} AS n`);
    expect(o.compiled()).toBe(all);
    // The last one started anew; the first of them is compiled again.
    expect(o.answer(`SELECT ${MOST} AS n`).rows).toEqual([{ n: MOST }]);
    expect(o.compiled()).toBe(all);
    expect(o.answer("SELECT 0 AS n").rows).toEqual([{ n: 0 }]);
    expect(o.compiled()).toBe(all + 1);
  });

  it("answers as new statements do, at each step of a random walk", () => {
    let seed = 1;
    const random = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
    const kept = new DatabaseSync(":memory:");
    const fresh = new DatabaseSync(":memory:");
    const answer = statements(kept, true);
    const anew = (q: string, params: SQLInputValue[]) => {
      const st = fresh.prepare(q);
      return st.columns().length ? { rows: st.all(...params), changes: 0 } : { rows: [], changes: Number(st.run(...params).changes) };
    };
    const outcome = (fn: () => unknown) => {
      try {
        return { is: fn() };
      } catch (e) {
        return { throws: String(e) };
      }
    };
    const some = <T>(xs: readonly T[]) => xs[random(xs.length)]!;
    let failed = 0;
    for (let i = 0; i < 4_000; i++) {
      const t = some(["t", "u"]);
      const value = some<SQLInputValue>([1, 2.5, "x", null, new Uint8Array([1, 2]), i]);
      const q = some([
        `SELECT * FROM ${t}`, `SELECT * FROM ${t} WHERE a = ?`, `SELECT typeof(a) AS k, count(*) AS n FROM ${t} GROUP BY 1 ORDER BY 1`,
        `INSERT INTO ${t} (a) VALUES (?)`, `INSERT INTO ${t} (a) VALUES (?) RETURNING *`, `INSERT OR REPLACE INTO ${t} VALUES (?)`, `UPDATE ${t} SET a = ?`, `DELETE FROM ${t} WHERE a = ?`,
        `WITH x AS (SELECT * FROM ${t}) SELECT * FROM x`, `SELECT changes() AS c, last_insert_rowid() AS r, total_changes() AS n`,
        `CREATE TABLE ${t} (a)`, `CREATE TABLE ${t} (a TEXT UNIQUE, b DEFAULT 3)`, `DROP TABLE ${t}`, `ALTER TABLE ${t} ADD COLUMN c DEFAULT 4`, `ALTER TABLE ${t} RENAME COLUMN a TO z`,
      ]);
      const transaction = random(6) === 0 ? some(["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s", "ROLLBACK TO s"]) : null;
      const params = q.includes("?") ? [value] : [];
      const [a, b] = transaction ? [outcome(() => kept.exec(transaction)), outcome(() => fresh.exec(transaction))] : [outcome(() => answer(q, params)), outcome(() => anew(q, params))];
      expect(a, `step ${i}: ${transaction ?? q}`).toEqual(b);
      if ("throws" in a) failed++;
    }
    expect(failed).toBeGreaterThan(200);
    expect(failed).toBeLessThan(3_000);
  });
});
