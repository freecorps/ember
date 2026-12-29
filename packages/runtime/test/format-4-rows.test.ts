// Format 4 in DO SQLite itself. First, the rows that it bills for reads of a storage format 4 index (docs/design/key-format-4.md §4), next to format 3's: node:sqlite
// does not count a row that a statement reads and does not give. The scan leans on SQLite seeking the pair of key and `_rowid`; an engine
// that stopped doing so would give the same rows, and bill whole groups of equal keys.
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { INDEX_BUILD_BUDGET } from "../src/index-budget.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

it.each([["", false], [", also of keys that leave the shard key out", true]] as const)("a page of format 4 bills at most the rows of its cursors more than one of format 3%s", async (_, sharded) => {
  type Page = { page: { _id: string }[]; continueCursor: string };
  /** Pages of 50 of an index: the first, the next, that one by its `endCursor`, and `eq` with a range on `_creationTime`. */
  const billed = (compactFormat: 3 | 4) =>
    runInDurableObject(shardStub(`f4-rows-${compactFormat}-${crypto.randomUUID()}`), (_i, state) => {
      const org = sharded ? { org: "a" } : {};
      const table = (): any => (sharded ? defineTable({ org: v.string(), s: v.string(), n: v.number() }).shard("org", "org").index("by_s", ["org", "s"]).index("by_org", ["org"]) : defineTable({ s: v.string(), n: v.number() }).index("by_s", ["s"]));
      const range = (q: any) => (sharded ? q.eq("org", "a") : q);
      const driver = new DoSqlDriver(state.storage);
      const engine = createEngine({ schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { own: table(), few: table() } }), driver, functions: {}, compactFormat, shardName: () => "org:a" });
      engine.migrate();
      engine.runMutation(
        mutationGeneric({
          handler: (ctx) => {
            for (let i = 0; i < 600; i++) {
              (ctx.db as any).insert("own", { ...org, s: String(1000 + i), n: i });
              // Groups of 240 equal keys: a page is in one, or goes from one to the next.
              (ctx.db as any).insert("few", { ...org, s: String(Math.floor(i / 240)), n: i });
            }
          },
        }) as any,
        {},
      );
      const out: Record<string, number> = {};
      const run = <T>(name: string, f: (db: any) => unknown): T => {
        const before = driver.rowsRead;
        const value = engine.runQuery(queryGeneric({ handler: (ctx) => f(ctx.db) }) as any).value as T;
        out[name] = driver.rowsRead - before;
        return value;
      };
      for (const t of ["own", "few"]) {
        for (const order of ["asc", "desc"]) {
          const page = (name: string, o: object) => run<Page>(`${t} ${order} ${name}`, (db) => db.query(t).withIndex("by_s", range).order(order).paginate({ numItems: 50, ...o }));
          let cursor = page("first", { cursor: null }).continueCursor;
          for (let k = 2; k < 7; k++) {
            const next = page(`page ${k}`, { cursor });
            expect(page(`page ${k} pinned`, { cursor, endCursor: next.continueCursor }).page).toEqual(next.page);
            cursor = next.continueCursor;
          }
        }
      }
      const ct = run<{ _creationTime: number }>("one", (db) => db.query("few").withIndex("by_s", (q: any) => range(q).eq("s", "1")).first())._creationTime;
      expect(run("since", (db) => db.query("few").withIndex("by_s", (q: any) => range(q).eq("s", "1").gt("_creationTime", ct)).take(20))).toHaveLength(20);
      if (sharded) {
        // On the key alone: the primary key, a row for each document. Another key: nothing is read.
        expect(run("of the shard", (db) => db.query("few").withIndex("by_org", range).take(20))).toHaveLength(20);
        expect(run("of another", (db) => db.query("few").withIndex("by_s", (q: any) => q.eq("org", "b")).collect())).toEqual([]);
        if (compactFormat === 4) expect([out["of the shard"], out["of another"]]).toEqual([20, 0]);
      }
      return out;
    });
  const [three, four] = [await billed(3), await billed(4)];
  expect(Object.keys(three)).toHaveLength(sharded ? 48 : 46);
  for (const [name, n] of Object.entries(four)) expect(n - three[name]!, `${name}: ${n}, format 3: ${three[name]}`).toBeLessThanOrEqual(/first|one/.test(name) ? 0 : 1);
});

// DO SQLite refuses a table of more than 100 columns, which node:sqlite takes (key-format-4.md §2).
it("a table whose fields and indexes take all of the 100 columns has none for what its keys leave out, new or grown", async () => {
  const wide = (indexes: number) => {
    let t: any = defineTable({ org: v.string(), ...Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`f${i}`, v.number()])) }).shard("org", "org" as never);
    for (let i = 0; i < indexes; i++) t = t.index(`i${i}`, ["org", `f${i}`]);
    return t;
  };
  const doc = (i: number) => ({ org: "a", ...Object.fromEntries(Array.from({ length: 63 }, (_, f) => [`f${f}`, i])) });
  const open = (state: DurableObjectState, indexes: number) => {
    const engine = createEngine({ schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { t: wide(indexes) } }), driver: new DoSqlDriver(state.storage), functions: {}, shardName: () => "org:a", indexBuildBudget: INDEX_BUILD_BUDGET });
    engine.migrate();
    engine.runMutation(mutationGeneric({ handler: (ctx) => void (ctx.db as any).insert("t", doc(indexes)) }) as any, {});
    const last = queryGeneric({ handler: (ctx) => (ctx.db as any).query("t").withIndex(`i${indexes - 1}`, (q: any) => q.eq("org", "a")).collect() });
    const columns = state.storage.sql.exec("SELECT name FROM pragma_table_xinfo('t')").toArray().map((r) => String(r.name));
    return [columns.length, columns.includes("_own_org"), (engine.runQuery(last as any).value as Array<{ f0: number }>).map((d) => d.f0)];
  };
  await runInDurableObject(shardStub(`f4-wide-${crypto.randomUUID()}`), (_i, state) => {
    expect(open(state, 31)).toEqual([100, true, [31]]);
    expect(open(state, 32)).toEqual([100, false, [31, 32]]);
  });
  await runInDurableObject(shardStub(`f4-wide-${crypto.randomUUID()}`), (_i, state) => expect(open(state, 32)).toEqual([100, false, [32]]));
});

it.each([
  ["a field added", 0, 0, 44, 51, false],
  ["a field in place of another", 1, 10, 34, 50, true],
] as const)("a migration of a table with 100 columns has at no moment more: %s", async (_, first, led, plain, more, stays) => {
  // `org`, the fields from the `from`th on, an index of `org` with each of the first ones and an index of each of the next ones.
  const table = (from: number, fields: number) => {
    let t: any = defineTable({ org: v.string(), ...Object.fromEntries(Array.from({ length: fields }, (_, i) => [`f${from + i}`, v.optional(v.number())])) }).shard("org", "org" as never);
    for (let i = 0; i < led; i++) t = t.index(`o${i}`, ["org", `f${1 + i}`]);
    for (let i = 0; i < plain; i++) t = t.index(`i${i}`, [`f${1 + led + i}`]);
    return t;
  };
  await runInDurableObject(shardStub(`f4-peak-${crypto.randomUUID()}`), (_i, state) => {
    const open = (t: any) => {
      const engine = createEngine({ schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { t } }), driver: new DoSqlDriver(state.storage), functions: {}, shardName: () => "org:a", indexBuildBudget: INDEX_BUILD_BUDGET });
      engine.migrate();
      engine.runMutation(mutationGeneric({ handler: (ctx) => void (ctx.db as any).insert("t", { org: "a", f1: 1 }) }) as any, {});
      const columns = state.storage.sql.exec("SELECT name FROM pragma_table_xinfo('t')").toArray().map((r) => String(r.name));
      const found = engine.runQuery(queryGeneric({ handler: (ctx) => (ctx.db as any).query("t").withIndex(led ? "o0" : "i0", (q: any) => (led ? q.eq("org", "a") : q).eq("f1", 1)).collect() }) as any).value as unknown[];
      return [columns.length, columns.includes("_own_org"), found.length];
    };
    expect(open(table(0, 50))).toEqual([100, true, 1]);
    expect(open(table(first, more))).toEqual([100, stays, 2]);
  });
});
