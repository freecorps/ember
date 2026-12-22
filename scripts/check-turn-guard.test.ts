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
