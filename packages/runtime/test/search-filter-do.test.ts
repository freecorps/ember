// A search's `.eq()` on a field in `_json` (#517) on DO SQLite, whose build and JSON text are not node:sqlite's: each value finds
// its own row and no other's. (Against `.filter()`, with columns and old rows: packages/server/test/search-filter.test.ts.)
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, v } from "@freecorps/ember-server";
import { compareValues, stringifyValue } from "@freecorps/ember-values";
import { expect, it } from "vitest";
import { VALUES } from "../../server/test/search-filter-values.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const schema = defineSchema({
  tables: { finds: defineTable({ text: v.string(), any: v.optional(v.any()) }).searchIndex("find", { searchField: "text", filterFields: ["any"] }) },
});

it("every type of value is found by a search's .eq(), and only it", async () => {
  const wrong = await runInDurableObject(shardStub("search-filter:do"), (_i, state) => {
    const e = createEngine({ schema, functions: {}, driver: new DoSqlDriver(state.storage) });
    e.migrate();
    const ids = e.runMutation(
      internalMutationGeneric({ handler: (ctx: any) => VALUES.map((any) => ctx.db.insert("finds", { text: "word", any })) }) as never,
    ).value as string[];
    const same = (x: unknown) => ids.filter((_, i) => compareValues(VALUES[i], x) === 0);
    return VALUES.flatMap((x) => {
      const found = e.runQuery(
        internalQueryGeneric({ handler: (ctx: any) => ctx.db.query("finds").withSearchIndex("find", (s: any) => s.search("text", "word").eq("any", x)).collect().map((d: any) => d._id) }) as never,
      ).value as string[];
      return same(x).length > 0 && found.toSorted().join() === same(x).toSorted().join() ? [] : [`${stringifyValue(x)}: ${found.length} of ${same(x).length}`];
    });
  });
  expect(wrong).toEqual([]);
});
