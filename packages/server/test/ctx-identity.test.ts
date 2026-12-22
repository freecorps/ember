// Every call of a function gets a `ctx` object of its own: a nested `ctx.runQuery` / `ctx.runMutation`, a component's
// function, and the same function in another shard of the isolate too. An app may key a module-level `WeakMap` by `ctx`
// to keep something for one call only; `ember migrate convex` (#238 item 6) converts such caches as they are and tells
// people to write them. If two calls shared a `ctx`, the second would be answered with what the first one read: another
// tenant's rows, or the rows from before a write.
import { describe, expect, test } from "vitest";
import { anyComponents, componentBuilders, composeApp, createEngine, defineApp, defineComponent, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, unsafeRef, v, type MutationCtx, type QueryCtx } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

/** What each call saw: the ctx objects in the order the handlers ran. */
const seen: object[] = [];
const reads = new WeakMap<object, number>();
/** The rows of `t`, read once per ctx. */
function rows(ctx: { db: unknown }): number {
  seen.push(ctx);
  let n = reads.get(ctx);
  if (n === undefined) {
    n = (ctx.db as { query(t: string): { collect(): unknown[] } }).query("t").collect().length;
    reads.set(ctx, n);
  }
  return n;
}

const table = { t: defineTable({ n: v.number() }) };
const cb = componentBuilders<ReturnType<typeof partSchema>>();
function partSchema() {
  return defineSchema({ tables: table });
}
const part = defineComponent({
  name: "part",
  schema: partSchema(),
  functions: {
    lib: {
      count: cb.query({ args: {}, handler: (ctx) => rows(ctx) }),
      add: cb.mutation({
        args: {},
        handler: (ctx) => {
          const before = rows(ctx);
          ctx.db.insert("t", { n: before });
          return [before, rows(ctx), ctx.runQuery(unsafeRef("lib:count"), {})];
        },
      }),
    },
  },
});
const lib = anyComponents.part.lib;

const f = {
  inner: internalQueryGeneric({ args: { k: v.number() }, handler: (ctx) => rows(ctx) }),
  insert: internalMutationGeneric({
    args: {},
    handler: (ctx: MutationCtx) => {
      const before = rows(ctx);
      ctx.db.insert("t", { n: before });
      return before;
    },
  }),
  query: queryGeneric({ args: {}, handler: (ctx: QueryCtx) => [rows(ctx), rows(ctx), ctx.runQuery(unsafeRef("f:inner"), { k: 1 }), ctx.runQuery(unsafeRef("f:inner"), { k: 2 }), ctx.runQuery(lib.count, {})] }),
  mutation: mutationGeneric({
    args: {},
    handler: (ctx: MutationCtx) => {
      const mine = rows(ctx);
      const inserted = [ctx.runMutation(unsafeRef("f:insert"), {}), ctx.runMutation(unsafeRef("f:insert"), {})];
      return { mine, inserted, nested: ctx.runQuery(unsafeRef("f:inner"), { k: 1 }), again: ctx.runQuery(unsafeRef("f:inner"), { k: 1 }), still: rows(ctx), part: [ctx.runMutation(lib.add, {}), ctx.runMutation(lib.add, {})] };
    },
  }),
};

function shard() {
  const composed = composeApp({ schema: defineSchema({ tables: table }), functions: { f }, app: defineApp().use(part) });
  let clock = 1_700_000_000_000;
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver: createNodeSqliteDriver(), now: () => (clock += 1) });
  engine.migrate();
  return engine;
}
const distinct = (n: number) => {
  expect(new Set(seen).size).toBe(n);
  seen.length = 0;
};

describe("a ctx belongs to one call", () => {
  test("a query, the queries it runs, and a component's", () => {
    const e = shard();
    seen.length = 0;
    expect(e.runQuery("f:query", {}).value).toEqual([0, 0, 0, 0, 0]);
    distinct(4); // its own (twice), two nested ones, the component's
    e.runQuery("f:query", {});
    distinct(4);
    expect(e.runMutation("f:insert", {}).value).toBe(0);
    seen.length = 0;
    // The same query again after a write: nothing is left of what the first call read.
    expect(e.runQuery("f:query", {}).value).toEqual([1, 1, 1, 1, 0]);
    distinct(4);
  });

  test("a mutation, the mutations and queries it runs, and a component's", () => {
    const e = shard();
    seen.length = 0;
    expect(e.runMutation("f:mutation", {}).value).toEqual({
      mine: 0,
      inserted: [0, 1], // each nested mutation reads for itself, the second after the first one's write
      nested: 2,
      again: 2,
      still: 0, // the caller keeps what it read first
      part: [[0, 0, 1], [1, 1, 2]],
    });
    distinct(1 + 2 + 2 + 4);
  });

  test("the same functions in two shards of one isolate", () => {
    const [a, b] = [shard(), shard()];
    a.runMutation("f:insert", {});
    a.runMutation("f:insert", {});
    seen.length = 0;
    expect((a.runQuery("f:query", {}).value as number[])[0]).toBe(2);
    expect((b.runQuery("f:query", {}).value as number[])[0]).toBe(0);
    distinct(8);
  });
});
