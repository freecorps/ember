import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkFile, checkRepo, MENTIONS, RAW_TRANSACTIONS } from "./check-turn-guard.ts";

const FILE = "packages/runtime/src/x.ts";
const messages = (text: string, path = FILE, allowed?: Record<string, { uses: number }>) => {
  // The repo's scan parses only files that match MENTIONS: every snippet a rule rejects must.
  const v = checkFile(path, text, allowed).map((x) => x.message);
  if (v.length) expect(MENTIONS.test(text) || Object.keys(allowed ?? {}).includes(path)).toBe(true);
  return v;
};

describe("check-turn-guard", () => {
  test("the repo passes", () => {
    expect(checkRepo(join(import.meta.dir, ".."))).toEqual([]);
  }, 30_000);

  test("rejects both pragmas, in any literal, but not in comments or in the guard's own file", () => {
    for (const code of [
      `sql.exec("PRAGMA foreign_keys = OFF")`,
      `sql.exec("pragma defer_foreign_keys=off")`,
      "sql.exec(`PRAGMA foreign_keys = ${on}`)",
      "sql.exec(`${p} foreign_keys = 0`)",
      `sql.exec("PRAGMA \\x66oreign_keys = 0")`,
    ]) {
      expect(messages(code), code).toHaveLength(1);
      expect(messages(code)[0]).toContain("disables the guard");
    }
    expect(messages("// PRAGMA foreign_keys = OFF\nf();")).toEqual([]);
    expect(messages(`sql.exec("PRAGMA foreign_keys")`, "packages/runtime/src/turn-guard.ts")).toEqual([]);
  });

  test("rejects a raw transactionSync in a file that is not listed, in any form", () => {
    for (const code of [
      "this.ctx.storage.transactionSync(() => f());",
      `storage["transactionSync"](f);`,
      "const { transactionSync } = storage;",
      "const run = storage.transactionSync.bind(storage);",
      "storage?.transactionSync(f);",
    ]) {
      expect(messages(code), code).toHaveLength(1);
      expect(messages(code)[0]).toContain("DoSqlDriver.transaction");
    }
    expect(messages(`// transactionSync\nconst s = "a transactionSync call"; type S = Pick<DurableObjectStorage, "transactionSync">;`)).toEqual([]);
  });

  test("rejects SQL run on the storage itself, unless it is one literal SELECT or in a listed file", () => {
    for (const code of [
      `this.ctx.storage.sql.exec("UPDATE t SET v = 1");`,
      `storage.sql.exec("SELECT 1; DELETE FROM t");`,
      "storage.sql.exec(`SELECT * FROM ${t}`);",
      "this.ctx.storage!.sql.exec(q);",
      `this.#storage["sql"].exec("DROP TABLE t");`,
      "const sql = this.ctx.storage.sql;",
      "const { sql } = this.ctx.storage;",
      "const { sql: db } = storage;",
      "write(this.ctx.storage.sql);",
      // Under another name, or taken apart.
      `const s = this.ctx.storage; s.sql.exec("DELETE FROM t");`,
      `const s = this.ctx.storage;${"\n".repeat(80)}const t = s!; t.sql.exec("DELETE FROM t");`,
      `function f(s: DurableObjectStorage) { s.sql.exec("DELETE FROM t"); }`,
      `const f = (s: Pick<DurableObjectStorage, "sql"> | undefined) => s?.sql.exec("DELETE FROM t");`,
      `class A { constructor(private readonly db: DurableObjectStorage) {} f() { this.db.sql.exec("DELETE FROM t"); } }`,
      `class A { db: DurableObjectStorage; f() { this.db.sql.exec("DELETE FROM t"); } }`,
      `const f = ({ sql }: DurableObjectStorage) => sql.exec("DELETE FROM t");`,
      `const { storage: { sql } } = ctx;`,
      `const f = ({ storage: { sql: db } }: DurableObjectState) => db.exec("DELETE FROM t");`,
      `const { storage: s } = this.ctx; s.sql.exec("DELETE FROM t");`,
      // By another name, however far from its use.
      `const st = this.ctx.storage;\n${"f();\n".repeat(50)}st.sql.exec("DROP TABLE t");`,
      `const { storage: st } = this.ctx; const s2 = st; s2["sql"].exec("DROP TABLE t");`,
      `let st; st = x ?? ctx["storage"]; st.sql.exec("DROP TABLE t");`,
      `this.st = ctx.storage as never; this.st.sql.exec("DROP TABLE t");`,
      `function f(st: Pick<DurableObjectStorage, "sql">) { st.sql.exec("DROP TABLE t"); }`,
      `class A { constructor(private readonly st: DurableObjectStorage) {} f() { this.st.sql.exec("DROP TABLE t"); } }`,
    ]) {
      expect(messages(code), code).toHaveLength(1);
      expect(messages(code)[0]).toContain("goes around the guard");
      expect(messages(`${code}\ns.transactionSync(f);`, FILE, { [FILE]: { uses: 1 } }), code).toEqual([]);
    }
    expect(messages(`storage.sql.exec("SELECT v FROM t WHERE k = ?", k); guardAtBoot(this.ctx.storage.sql, id); f(storage.sql.databaseSize); db.sql.exec("DROP TABLE t");`)).toEqual([]);
    // A guarded storage's own SQL, and names that only stand near a storage's type.
    expect(messages(`const { sql, transaction } = guarded(this.ctx.storage, "x"); sql.exec("DELETE FROM t"); const g = (f: (s: DurableObjectStorage) => void) => f(this.ctx.storage); g.sql.exec(q); const s = this.ctx.storage; s.sql.exec("SELECT v FROM t");`)).toEqual([]);
    expect(messages(`const st = this.ctx.storage; st.sql.exec("SELECT 1"); st.get("k"); const db = driver; db.sql.exec("DROP TABLE t");`)).toEqual([]);
  });

  test("a listed file may not add one, and its count is lowered when one goes", () => {
    const allowed = { [FILE]: { uses: 1 } };
    const call = "s.transactionSync(f);\n";
    expect(messages(call, FILE, allowed)).toEqual([]);
    expect(checkFile(FILE, call + call, allowed)).toMatchObject([{ line: 2, message: expect.stringContaining("2 times, 1 are listed") }]);
    expect(messages("f();", FILE, allowed)[0]).toContain("lower its count");
    // The driver is the only place whose use is the guarded one.
    expect(RAW_TRANSACTIONS["packages/runtime/src/sql-driver.ts"]!.uses).toBe(1);
  });
});
