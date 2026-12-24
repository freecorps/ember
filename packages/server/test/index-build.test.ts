// #503: `migrate()` builds the new indexes of small tables itself, in the migration's transaction, within a budget of rows
// and stored bytes over all of them; the rest is staged as before.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";
import { aiSearchIndexKind } from "../src/aiSearch.ts";
import { createEngine, defineSchema, defineTable, mutationGeneric, queryGeneric, v, type IndexBuildBudget, type QueryCtx } from "../src/index.ts";
import { prng } from "./fixtures.ts";

const BUDGET: IndexBuildBudget = { rows: 1_000, bytes: 1_000_000 };
const fields = { shop: v.string(), amount: v.number(), body: v.string(), tag: v.optional(v.string()) };
const Q = (handler: (db: any) => unknown) => queryGeneric({ handler: (ctx: QueryCtx) => handler(ctx.db) }) as any;

function open(schema: any, driver: NodeSqliteDriver = createNodeSqliteDriver(), indexBuildBudget?: IndexBuildBudget) {
  let clock = 1_700_000_000_000;
  const engine = createEngine({ schema, driver, now: () => (clock += 1), random: prng(5), ...(indexBuildBudget ? { indexBuildBudget } : {}) });
  return { engine, driver, report: engine.migrate(), at: (t: number) => void (clock = t) };
}
type Rows = Array<Record<string, unknown>>;
const insert = (s: { engine: any }, table: string, rows: Rows) => s.engine.runMutation(mutationGeneric((ctx: any) => rows.map((d) => ctx.db.insert(table, d))) as any);
/** The tables of `from` with rows in them, one migration behind `to`. */
function filled(from: Record<string, any>, rows: Record<string, Rows>) {
  const s = open(defineSchema({ tables: from }));
  for (const [t, r] of Object.entries(rows)) insert(s, t, r);
  return s.driver;
}
const docs = (n: number, body = 20, seed = 1): Rows => {
  const rnd = prng(seed);
  return Array.from({ length: n }, (_, i) => ({ shop: "abc"[Math.floor(rnd() * 3)]!, amount: Math.floor(rnd() * 40) / 10, body: `text ${i} ${"x".repeat(body)}`, ...(rnd() < 0.5 ? { tag: `t${Math.floor(rnd() * 5)}` } : {}) }));
};
const staged = (d: NodeSqliteDriver) => d.exec(`SELECT "tbl" || '.' || "name" AS x, "cursor" FROM "_ember_indexes" ORDER BY 1`).rows.map((r) => [r.x, r.cursor]);
/** Every row of every table, and what each search index finds: FTS5 lays out the same terms by how they came (its `_data`, `_idx`). */
const dump = (d: NodeSqliteDriver) => {
  const names = d.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`).rows as Array<{ name: string; sql: string | null }>;
  const fts = names.filter((t) => t.sql?.includes("fts5")).map((t) => t.name);
  expect(fts).toHaveLength(2);
  return Object.fromEntries([
    ...names.filter((t) => !fts.some((f) => t.name === f || t.name.startsWith(`${f}_`))).map((t) => [t.name, d.exec(`SELECT * FROM "${t.name}"`).rows] as const),
    ...fts.map((f) => [f, ["text", '"xt 13"', "xxx", "nothing"].map((m) => d.exec(`SELECT rowid FROM "${f}" WHERE "${f}" MATCH ? ORDER BY rowid`, m).rows.length)] as const),
  ]);
};

describe("indexes that a migration builds itself (#503)", () => {
  const every = () =>
    defineTable(fields)
      .index("by_shop", ["shop", "amount"])
      .index("by_tag", ["tag"], { sparse: true })
      .aggregate("per_shop", { by: ["shop"], sum: ["amount"], min: ["amount"], max: ["amount"] })
      .searchIndex("text", { searchField: "body" })
      .searchIndex("part", { searchField: "body", tokenizer: "trigram" });

  test("every kind of index is ready after migrate(), with what its backfill would have left", () => {
    const rows = { t: docs(137) };
    const now = open(defineSchema({ tables: { t: every() } }), filled({ t: defineTable(fields) }, rows), { rows: 1_000, bytes: 10_000_000 });
    expect(now.report.staged).toEqual([]);
    const later = open(defineSchema({ tables: { t: every() } }), filled({ t: defineTable(fields) }, rows));
    expect(later.report.staged).toHaveLength(5);
    while (!later.engine.backfillStep(1_000).done);
    expect(dump(now.driver)).toEqual(dump(later.driver));

    const run = (f: (db: any) => unknown) => now.engine.runQuery(Q(f)).value as any;
    expect(run((db) => db.query("t").withIndex("by_shop", (q: any) => q.eq("shop", "b")).collect()).length).toBe(rows.t.filter((d) => d.shop === "b").length);
    expect(run((db) => db.aggregate("t", "per_shop").get(["a"])).count).toBe(rows.t.filter((d) => d.shop === "a").length);
    expect(run((db) => db.query("t").withSearchIndex("text", (q: any) => q.search("body", "text")).take(200))).toHaveLength(137);
    // And later writes keep them.
    for (const s of [now, later]) {
      s.at(1_800_000_000_000);
      insert(s, "t", docs(3, 20, 9));
    }
    expect(dump(now.driver)).toEqual(dump(later.driver));
  });

  test("without a budget every one is staged, as before", () => {
    const s = open(defineSchema({ tables: { t: every() } }), filled({ t: defineTable(fields) }, { t: docs(1) }));
    expect(s.report.staged).toHaveLength(5);
  });

  test("the rows are counted over all the indexes together; the small tables' come first, and the others are as if there were no budget", () => {
    const names = ["a_large", "b_small", "c_middle", "d_small", "e_middle"];
    const rows = { a_large: docs(1_001), b_small: docs(1), c_middle: docs(600), d_small: docs(20), e_middle: docs(500) };
    const to = defineSchema({ tables: Object.fromEntries(names.map((n) => [n, defineTable(fields).index("by_shop", ["shop"])])) });
    const s = open(to, filled(Object.fromEntries(names.map((n) => [n, defineTable(fields)])), rows), BUDGET);
    // 1 + 20 + 500 rows fit; 600 more do not.
    expect(staged(s.driver)).toEqual([["a_large.by_shop", -1], ["c_middle.by_shop", -1]]);
    expect(s.report.staged.map((x) => x.table)).toEqual(["a_large", "c_middle"]);
    expect(s.engine.indexReady("e_middle", "by_shop")).toBe(true);
    expect(() => s.engine.runQuery(Q((db) => db.query("a_large").withIndex("by_shop").collect()))).toThrow(expect.objectContaining({ code: "IndexNotReady" }));
    while (!s.engine.backfillStep(300).done);
    expect((s.engine.runQuery(Q((db) => db.query("a_large").withIndex("by_shop").collect())).value as unknown[]).length).toBe(1_001);
  });

  test("so are the bytes: few large rows are staged, whatever field the index reads, and their values are not loaded to know it", () => {
    const two = { t: defineTable(fields).index("by_shop", ["shop"]).index("by_amount", ["amount"]) };
    // 700 KB: one index fits a megabyte, two do not.
    const s = open(defineSchema({ tables: two }), filled({ t: defineTable(fields) }, { t: docs(7, 100_000) }), BUDGET);
    expect(staged(s.driver)).toHaveLength(1);
    const driver = filled({ t: defineTable(fields) }, { t: docs(3, 600_000) });
    const large: number[] = [];
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      const r = exec.call(driver, sql, ...p);
      if (sql.includes(`FROM "t"`)) large.push(JSON.stringify(r.rows).length);
      return r;
    };
    expect(staged(open(defineSchema({ tables: two }), driver, BUDGET).driver)).toHaveLength(2);
    expect(Math.max(...large)).toBeLessThan(200);
  });

  test("an index key already in the row counts too: writing another one writes it again", () => {
    const one = defineTable(fields).index("by_body", ["body"]);
    const driver = filled({ t: one }, { t: docs(6, 100_000) });
    // 600 KB of documents, and as much of keys.
    expect(staged(open(defineSchema({ tables: { t: one.index("by_shop", ["shop"]) } }), driver, BUDGET).driver)).toEqual([["t.by_shop", -1]]);
  });

  test("a search index costs more of the budget, trigrams most of all", () => {
    const search = (tokenizer: "unicode61" | "trigram", kb: number) =>
      staged(open(defineSchema({ tables: { t: defineTable(fields).searchIndex("s", { searchField: "body", tokenizer }) } }), filled({ t: defineTable(fields) }, { t: docs(kb, 1_000) }), BUDGET).driver).length;
    expect([search("unicode61", 150), search("unicode61", 250)]).toEqual([0, 1]);
    expect([search("trigram", 15), search("trigram", 25)]).toEqual([0, 1]);
  });

  test("an external index stays staged: its backfill only asks for the documents to be sent", () => {
    const to = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]).aiSearchIndex("ext", { fields: ["body"] } as never) }, indexKinds: [aiSearchIndexKind] } as never);
    const s = open(to, filled({ t: defineTable(fields) }, { t: docs(3) }), BUDGET);
    expect(staged(s.driver)).toEqual([["t.ext", -1]]);
  });

  test("many large tables: the look at their sizes is bounded too", () => {
    const names = Array.from({ length: 30 }, (_, i) => `t${String(i).padStart(2, "0")}`);
    const driver = filled(Object.fromEntries(names.map((n) => [n, defineTable(fields)])), Object.fromEntries(names.map((n) => [n, docs(60)])));
    let seen = 0;
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      const r = exec.call(driver, sql, ...p);
      if (sql.includes("octet_length")) seen += Number(r.rows[0]!.n);
      return r;
    };
    const s = open(defineSchema({ tables: Object.fromEntries(names.map((n) => [n, defineTable(fields).index("by_shop", ["shop"])])) }), driver, { rows: 50, bytes: 1_000_000 });
    expect(staged(s.driver)).toHaveLength(30);
    expect(seen).toBeGreaterThan(50);
    expect(seen).toBeLessThanOrEqual(50 * 10 + 30);
  });

  test("a table over the budget is staged without being read: one row more than fits, and no other row", () => {
    const driver = filled({ t: defineTable(fields) }, { t: docs(6_000) });
    const seen: Array<[number, string]> = [];
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      const r = exec.call(driver, sql, ...p);
      if (/FROM "t"/.test(sql)) seen.push([sql.includes("octet_length") ? Number(r.rows[0]!.n) : r.rows.length, sql]);
      return r;
    };
    const s = open(defineSchema({ tables: { t: every() } }), driver, BUDGET);
    expect(s.report.staged).toHaveLength(5);
    expect(seen.filter(([n]) => n > 1)).toEqual([[BUDGET.rows + 1, expect.stringContaining("LIMIT ?")]]);
    // The others are `max("_rowid")`, for each index's window, and whether the table has a row at all.
    for (const [, sql] of seen) expect(sql).toMatch(/octet_length|max\("_rowid"\)|LIMIT 1$/);
  });

  test("whether there is something to build is known before the migration, which can also be told not to", () => {
    const engineOn = (driver: NodeSqliteDriver, schema: any, budget?: IndexBuildBudget) => createEngine({ schema, driver, ...(budget ? { indexBuildBudget: budget } : {}) });
    const to = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]) } });
    const of = (n: number) => filled({ t: defineTable(fields) }, { t: docs(n) });
    expect(engineOn(of(3), to).buildsIndexes()).toBe(false);
    expect(engineOn(of(1_001), to, BUDGET).buildsIndexes()).toBe(false);
    expect(engineOn(of(0), to, BUDGET).buildsIndexes()).toBe(false);
    expect(engineOn(createNodeSqliteDriver(), to, BUDGET).buildsIndexes()).toBe(false);
    for (const build of [undefined, true, false]) {
      const driver = of(3);
      const writes = Number(driver.exec("SELECT total_changes() AS n").rows[0]!.n);
      const e = engineOn(driver, to, BUDGET);
      expect(e.buildsIndexes()).toBe(true);
      expect(driver.exec("SELECT total_changes() AS n").rows[0]!.n).toBe(writes);
      expect(e.migrate(build === undefined ? undefined : { build }).staged).toHaveLength(build === false ? 1 : 0);
      expect(e.buildsIndexes()).toBe(false);
    }
    // Asked of no one before: the same.
    expect(engineOn(of(3), to, BUDGET).migrate({ build: false }).staged).toHaveLength(1);
    // A migration that is refused builds nothing.
    const refused = engineOn(of(3), defineSchema({ tables: { t: defineTable({ ...fields, must: v.number() }).index("by_shop", ["shop"]) } }), BUDGET);
    expect(refused.buildsIndexes()).toBe(false);
    expect(() => refused.migrate()).toThrow(expect.objectContaining({ code: "MigrationRefused" }));
  });

  test("a build that fails leaves its index staged and nothing half done; the migration and the other indexes go on", () => {
    const driver = filled({ t: defineTable(fields) }, { t: docs(20) });
    const exec = driver.exec;
    let updates = 0;
    driver.exec = (sql, ...p) => {
      if (sql.startsWith(`UPDATE "t" SET "_k_by_amount"`) && ++updates === 7) throw new Error("no");
      return exec.call(driver, sql, ...p);
    };
    const to = defineSchema({ tables: { t: defineTable(fields).index("by_amount", ["amount"]).index("by_shop", ["shop"]) } });
    const s = open(to, driver, BUDGET);
    expect(staged(driver)).toEqual([["t.by_amount", -1]]);
    expect(driver.exec(`SELECT count("_k_by_amount") AS a, count("_k_by_shop") AS s FROM "t"`).rows).toEqual([{ a: 0, s: 20 }]);
    expect(s.engine.backfillStep().done).toBe(true);
    expect((s.engine.runQuery(Q((db) => db.query("t").withIndex("by_amount").collect())).value as unknown[]).length).toBe(20);
  });

  test("an error that ended the whole transaction is not passed over", () => {
    const driver = filled({ t: defineTable(fields) }, { t: docs(20) });
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      if (!sql.startsWith(`UPDATE "t" SET "_k_by_shop"`)) return exec.call(driver, sql, ...p);
      // What SQLite does by itself when the disk is full.
      exec.call(driver, `DELETE FROM "_ember_indexes"`);
      throw new Error("database or disk is full");
    };
    const transaction = driver.transaction;
    let depth = 0;
    driver.transaction = (f) => (depth++ ? (() => { try { return f(); } finally { depth--; } })() : (() => { try { return transaction.call(driver, f) as never; } finally { depth--; } })());
    expect(() => open(defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]) } }), driver, BUDGET)).toThrow("disk is full");
  });

  test("a migration looks at each table once and reads the stored manifest once", () => {
    const names = ["a", "b", "c"];
    const driver = filled(Object.fromEntries(names.map((n) => [n, defineTable(fields)])), { a: docs(3) });
    const sql: string[] = [];
    const exec = driver.exec;
    driver.exec = (s, ...p) => (sql.push(s), exec.call(driver, s, ...p));
    // As a shard boots: it asks first.
    const engine = createEngine({ schema: defineSchema({ tables: Object.fromEntries(names.map((n) => [n, defineTable(fields).index("by_shop", ["shop"])])) }), driver, indexBuildBudget: BUDGET });
    expect(engine.buildsIndexes()).toBe(true);
    expect(engine.migrate().staged).toEqual([]);
    expect(sql.filter((s) => s.includes("pragma_table_xinfo"))).toHaveLength(names.length);
    expect(sql.filter((s) => /^SELECT value FROM "_ember_meta" WHERE key = 'manifest'/.test(s))).toHaveLength(1);
  });
});
