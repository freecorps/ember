import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, checkRepo, KEY_COLUMN_FILES, namesIn } from "./check-stored-keys.ts";

const root = join(import.meta.dir, "..");
const lines = (text: string, path = "packages/runtime/src/x.ts") => checkFile(path, text).map((v) => v.line);

describe("check-stored-keys", () => {
  test("the repo passes", () => {
    expect(checkRepo(root)).toEqual([]);
  }, 30_000);

  test("every way to write the name in code is refused, on its line", () => {
    expect(lines('const a = 1;\nconst c = "_k_by_org";')).toEqual([2]);
    expect(lines("const c = `_k_${name}`;")).toEqual([1]);
    expect(lines("const c = `_k_by_org`;")).toEqual([1]);
    expect(lines('exec(`SELECT "_id", "_k_${name}" FROM t`);')).toEqual([1]);
    expect(lines('exec(`SELECT ${cols} FROM t ORDER BY "_k_${name}" LIMIT 1`);')).toEqual([1]);
    expect(lines("if (/^_k_/.test(c)) skip();")).toEqual([1]);
    expect(lines('for (const c in row) if (c.startsWith("_k_")) skip();')).toEqual([1]);
    expect(lines("const x = row._k_by_org;")).toEqual([1]);
    expect(lines("const x = row._t_by_org, c = `_t_${name}`;")).toEqual([1, 1]);
    expect(lines("const x = row._s_by_org, c = `_s_${name}`, own = '_own_org';")).toEqual([1, 1, 1]);
    expect(lines('const c = "_k" + "_" + name;')).toEqual([1]);
    expect(lines('const c = ["_k", name].join("_");')).toEqual([1]);
    expect(lines("if (/^_k[_]/.test(c)) skip();")).toEqual([1]);
    expect(lines("all(`SELECT name FROM t WHERE name LIKE '\\\\_k\\\\_%'`);")).toEqual([1]);
    expect(lines('const x = <code>_k_by_org</code>;', "apps/dashboard/src/x.tsx")).toEqual([1]);
  });

  test("comments and names with `_k_` inside are fine", () => {
    expect(lines("// `_k_by_org` holds the key\n/** \"_k_x\" */\nconst a = 1;")).toEqual([]);
    expect(lines("const risk_k_factor = 1;")).toEqual([]);
    expect(lines('const a = "top_k_results", b = "top_k", c = "last_t_x", d = `${name}_s`;')).toEqual([]);
  });

  test("the files that may name it exist, and their code still does", () => {
    for (const f of Object.keys(KEY_COLUMN_FILES)) {
      expect(existsSync(join(root, f)), f).toBe(true);
      expect(namesIn(f, readFileSync(join(root, f), "utf8")).length, f).toBeGreaterThan(0);
      expect(lines('const c = "_k_x";', f)).toEqual([]);
    }
  });
});
