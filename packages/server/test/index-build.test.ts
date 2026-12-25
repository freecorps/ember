// #503: `migrate()` builds the new indexes of small tables itself, in the migration's transaction, within a budget of rows
// and stored bytes over all of them; the rest is staged as before.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";
import { aiSearchIndexKind } from "../src/aiSearch.ts";
import {
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineIndexKind,
  defineProjection,
  defineSchema,
  defineTable,
  internalMutationGeneric,
  mutationGeneric,
  preflightMigration,
  queryGeneric,
  v,
  withProjectionTables,
  type IndexBuildBudget,
  type QueryCtx,
} from "../src/index.ts";
import { registerApplier } from "../src/replica.ts";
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
    // 400 KB, twice for the key in the row and in the index: one index fits a megabyte, two do not.
    const s = open(defineSchema({ tables: two }), filled({ t: defineTable(fields) }, { t: docs(4, 100_000) }), BUDGET);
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
    const driver = filled({ t: one }, { t: docs(3, 100_000) });
    // 300 KB of documents, and as much of keys.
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

  test("an aggregate counts by what it writes: a row for its group with every sum in it, and one for each min/max field", () => {
    const f = Array.from({ length: 20 }, (_, i) => `n${i}`);
    const table = () => defineTable({ shop: v.string(), ...Object.fromEntries(f.map((k) => [k, v.number()])) } as Record<string, any>) as any;
    const left = (rows: number, config: object) => {
      const driver = filled({ t: table() }, { t: Array.from({ length: rows }, (_, i) => ({ shop: `s${i}`, ...Object.fromEntries(f.map((k, j) => [k, i * j])) })) });
      return staged(open(defineSchema({ tables: { t: table().aggregate("g", config) } }), driver, { rows: 100, bytes: 1_000_000 }).driver).length;
    };
    const one = { by: ["shop"], sum: ["n0"], min: ["n0"], max: ["n0"] };
    const nine = { by: ["shop"], sum: ["n0"], min: f.slice(0, 5), max: f.slice(4, 9) };
    // 95 rows for a plain index. Two rows for each document count as one, and eight sums as a row; nine fields write ten rows.
    expect([left(89, one), left(90, one)]).toEqual([0, 1]);
    expect([left(18, nine), left(19, nine)]).toEqual([0, 1]);
    expect([left(54, { by: ["shop"], sum: f }), left(55, { by: ["shop"], sum: f })]).toEqual([0, 1]);
  });

  test("each index is built without a look at the others that are still staged", () => {
    const names = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const driver = filled(Object.fromEntries(names.map((n) => [n, defineTable(fields)])), Object.fromEntries(names.map((n) => [n, docs(1)])));
    let read = 0;
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      const r = exec.call(driver, sql, ...p);
      if (/^SELECT.*FROM "_ember_indexes"/.test(sql)) read += r.rows.length;
      return r;
    };
    expect(open(defineSchema({ tables: Object.fromEntries(names.map((n) => [n, defineTable(fields).index("by_shop", ["shop"])])) }), driver, BUDGET).report.staged).toEqual([]);
    expect(read).toBe(names.length);
  });

  test("an aggregate's bytes count for each row it writes, twice for the group's: any of them may hold most of the document", () => {
    const left = (rows: number, config: object) =>
      staged(open(defineSchema({ tables: { t: (defineTable(fields) as any).aggregate("g", config) } }), filled({ t: defineTable(fields) }, { t: docs(rows, 10_000) }), BUDGET).driver).length;
    // 10 KB each: 100 documents are a megabyte.
    expect([left(32, { by: ["body"] }), left(35, { by: ["body"] })]).toEqual([0, 1]);
    expect([left(21, { by: ["body"], min: ["amount"] }), left(23, { by: ["body"], min: ["amount"] })]).toEqual([0, 1]);
    expect([left(21, { by: [], min: ["body"] }), left(23, { by: [], min: ["body"] })]).toEqual([0, 1]);
    // Only a count of them all: they are read, and nothing of them is written.
    expect([left(95, { by: [] }), left(105, { by: [] })]).toEqual([0, 1]);
  });

  test("a look that fails stages every index and the migration goes on; a kind's weight that is no number fits nothing", () => {
    const next = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]).index("by_amount", ["amount"]) } });
    for (const [budget, fails] of [
      [{ rows: Number.POSITIVE_INFINITY, bytes: 1_000_000 }, false],
      [{ rows: 1_000.5, bytes: 1_000_000 }, false],
      [{ rows: 1_000 } as IndexBuildBudget, false],
      [BUDGET, true],
    ] as const) {
      for (const ask of [true, false]) {
        const driver = filled({ t: defineTable(fields) }, { t: docs(3) });
        const exec = driver.exec;
        if (fails) driver.exec = (sql, ...p) => (sql.includes("octet_length") ? (() => { throw new Error("no such function: octet_length"); })() : exec.call(driver, sql, ...p));
        const engine = createEngine({ schema: next, driver, indexBuildBudget: budget });
        if (ask) expect(engine.buildsIndexes()).toBe(false);
        expect(engine.migrate().staged).toHaveLength(2);
        expect(engine.backfillStep().done).toBe(false);
        expect(engine.backfillStep().done).toBe(true);
      }
    }
    const kind = (rows: unknown) => defineIndexKind({ kind: "odd", method: "oddIndex", parse: (name) => ({ kind: "odd", name, fields: ["body"] }), ddl: () => [], backfill: () => `SELECT ?1, ?2`, buildWeight: () => ({ rows: rows as number, bytes: 1 }) });
    for (const [rows, left] of [[1, 0], [Number.NaN, 1], [undefined, 1]] as const) {
      const to = defineSchema({ tables: { t: (defineTable(fields) as any).oddIndex("odd", {}) }, indexKinds: [kind(rows)] } as never);
      expect(staged(open(to, filled({ t: defineTable(fields) }, { t: docs(3) }), BUDGET).driver)).toHaveLength(left);
    }
  });

  test("a look that ended the caller's transaction is not passed over", () => {
    const driver = filled({ t: defineTable(fields) }, { t: docs(3) });
    const exec = driver.exec;
    driver.exec = (sql, ...p) => {
      if (!sql.includes("octet_length")) return exec.call(driver, sql, ...p);
      exec.call(driver, "ROLLBACK");
      throw new Error("disk I/O error");
    };
    const engine = createEngine({ schema: defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]) } }), driver, indexBuildBudget: BUDGET });
    expect(() => driver.transaction(() => engine.migrate())).toThrow(/no such savepoint/);
    driver.exec = exec;
    expect(driver.exec(`SELECT 1 AS x FROM sqlite_master WHERE name = 't__by_shop'`).rows).toEqual([]);
  });

  describe("every kind of table", () => {
    const now = () => 1_700_000_000_000;
    const ready = (schema: any, driver: NodeSqliteDriver, table: string, index: string, shard = "global:main", app?: { functions: object; list: string }) => {
      const engine = createEngine({ schema, functions: (app?.functions ?? {}) as never, driver, now, shardName: () => shard, indexBuildBudget: BUDGET });
      const report = engine.migrate();
      expect(report.steps).toContainEqual(expect.objectContaining({ op: "createIndex", table, index, staged: true }));
      expect(report.staged).toEqual([]);
      return engine.runQuery(app?.list ?? Q((db) => db.query(table).withIndex(index).collect()), {}).value as Rows;
    };

    test("a component's", () => {
      const of = (index: boolean) => {
        const t = defineTable({ k: v.string() });
        const c = defineComponent({ name: "c", schema: defineSchema({ tables: { items: index ? t.index("by_k", ["k"]) : t } }), functions: { lib: { put: mutationGeneric((ctx: any) => ctx.db.insert("items", { k: "x" })), list: Q((db) => db.query("items").withIndex("by_k").collect()) } } });
        return composeApp({ schema: defineSchema({ tables: { own: defineTable({ a: v.string() }) } }), functions: {}, app: defineApp().use(c) });
      };
      const [from, to] = [of(false), of(true)];
      const driver = createNodeSqliteDriver();
      const engine = createEngine({ schema: from.schema as never, functions: from.functions as never, driver, now });
      engine.migrate();
      engine.runMutation("@c/lib:put", {});
      expect(ready(to.schema, driver, "c$items", "by_k", "global:main", { functions: to.functions, list: "@c/lib:list" })).toMatchObject([{ k: "x" }]);
    });

    test("one with a global index: the shard's own index is a plain one", () => {
      const to = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"], { global: true }) } });
      expect(ready(to, filled({ t: defineTable(fields) }, { t: docs(5) }), "t", "by_shop", "org:a")).toHaveLength(5);
    });

    /** Its rows are written by `_ember:*` functions only, here by one of the test. */
    const copied = (schema: any, table: string, doc: object, shard: string) => {
      const driver = createNodeSqliteDriver();
      const put = registerApplier(internalMutationGeneric({ args: {}, handler: (ctx: any) => ctx.db.insert(table, doc) }) as never);
      const engine = createEngine({ schema, functions: { "_ember:put": put } as never, driver, now, shardName: () => shard });
      engine.migrate();
      engine.runMutation("_ember:put", {});
      return driver;
    };

    test.each(["global:main", "org:a"])("a .replicated() one, in %s", (shard) => {
      const plain = defineSchema({ tables: { t: defineTable(fields).replicated() } });
      const to = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]).replicated() } });
      expect(ready(to, copied(plain, "t", docs(1)[0]!, shard), "t", "by_shop", shard)).toHaveLength(1);
    });

    // Never an index over rows that are there: another `orderBy` is another version of the projection, whose table starts empty.
    test("a projection's named target, whose `orderBy` gets a field more, is made anew: nothing to build, nothing staged", () => {
      const base = defineSchema({ tables: { orders: defineTable({ amount: v.number() }) } });
      const of = (orderBy: string[]) =>
        withProjectionTables(base as never, [defineProjection("top", { from: ["orders"], shard: "org", version: 1, value: v.object({ n: v.number(), m: v.number() }), orderBy, map: () => ({ n: 0, m: 0 }), to: "global:main", maxRows: 100 } as never) as never]);
      const engine = createEngine({ schema: of(["n", "m"]) as never, driver: copied(of(["n"]), "projection:top", { shard: "org:a", n: 1, m: 2 }, "global:main"), now, shardName: () => "global:main", indexBuildBudget: BUDGET });
      expect(engine.buildsIndexes()).toBe(false);
      expect(engine.migrate()).toMatchObject({ staged: [], steps: [{ op: "rebuildTable", table: "projection:top" }] });
      expect(engine.runQuery(Q((db) => db.query("projection:top").withIndex("by_m").collect())).value).toEqual([]);
    });
  });

  test("a classic table is converted by the migration that builds its index, else after the backfill, as the preflight says", () => {
    const to = defineSchema({ tables: { t: defineTable(fields).index("by_shop", ["shop"]) } });
    for (const [budget, compacted] of [[BUDGET, ["t"]], [undefined, undefined]] as const) {
      const driver = createNodeSqliteDriver();
      const classic = createEngine({ schema: defineSchema({ tables: { t: defineTable(fields) } }), driver, tableStorage: "classic" });
      classic.migrate();
      insert({ engine: classic }, "t", docs(3));
      const said = () => preflightMigration(driver, to.manifest, to.indexKinds as never, { compact: true }) as { conversions: unknown };
      expect(said().conversions).toEqual([{ table: "t", skipped: "it gets new indexes first: converted by the same migration if that builds them, else once their backfill is done" }]);
      expect(open(to, driver, budget).report.compacted).toEqual(compacted);
      if (!budget) expect(said().conversions).toEqual([{ table: "t", skipped: "an index backfill is in progress (converted once it is done)" }]);
    }
  });
});
