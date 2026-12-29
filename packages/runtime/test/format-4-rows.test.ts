// The rows that DO SQLite bills for reads of a storage format 4 index (docs/design/key-format-4.md §4), next to format 3's: node:sqlite
// does not count a row that a statement reads and does not give. The scan leans on SQLite seeking the pair of key and `_rowid`; an engine
// that stopped doing so would give the same rows, and bill whole groups of equal keys.
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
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
