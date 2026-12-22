// Every call of a function gets a `ctx` object of its own: a nested `ctx.runQuery` / `ctx.runMutation`, a component's
// function, and the same function in another shard of the isolate too. An app may key a module-level `WeakMap` by `ctx`
// to keep something for one call only; `ember migrate convex` (#238 item 6) converts such caches as they are and tells
// people to write them. If two calls shared a `ctx`, the second would be answered with what the first one read: another
// tenant's rows, or the rows from before a write. The same for `ctx.db`, which apps key by too: a middleware that adds to
// `ctx` makes another object of it and hands on the same `db`, and one that replaces `db` has its own for that call.
//
// Triggers are the exception, and the codemod refuses such a cache there: the ones of a mutation share one `ctx`.
import { describe, expect, test } from "vitest";
import { anyComponents, componentBuilders, composeApp, createEngine, defineApp, defineComponent, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, unsafeRef, v, type MutationCtx, type QueryCtx } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

/** What each call saw: the ctx objects in the order the handlers ran. */
const seen: object[] = [];
const seenDb: object[] = [];
const reads = new WeakMap<object, number>();
/** The rows of `t`, read once per ctx. */
function rows(ctx: { db: unknown }): number {
  seen.push(ctx);
  seenDb.push(ctx.db as object);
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
/** `n` calls ran: as many `ctx`, and as many `ctx.db` (`dbs`: fewer, where a middleware hands the same one on). */
const distinct = (n: number, dbs = n) => {
  expect(new Set(seen).size).toBe(n);
  expect(new Set(seenDb).size).toBe(dbs);
  seen.length = seenDb.length = 0;
};

describe("a ctx belongs to one call", () => {
  test("a query, the queries it runs, and a component's", () => {
    const e = shard();
    seen.length = seenDb.length = 0;
    expect(e.runQuery("f:query", {}).value).toEqual([0, 0, 0, 0, 0]);
    distinct(4); // its own (twice), two nested ones, the component's
    e.runQuery("f:query", {});
    distinct(4);
    expect(e.runMutation("f:insert", {}).value).toBe(0);
    seen.length = seenDb.length = 0;
    // The same query again after a write: nothing is left of what the first call read.
    expect(e.runQuery("f:query", {}).value).toEqual([1, 1, 1, 1, 0]);
    distinct(4);
  });

  test("a mutation, the mutations and queries it runs, and a component's", () => {
    const e = shard();
    seen.length = seenDb.length = 0;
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
    seen.length = seenDb.length = 0;
    expect((a.runQuery("f:query", {}).value as number[])[0]).toBe(2);
    expect((b.runQuery("f:query", {}).value as number[])[0]).toBe(0);
    distinct(8);
  });

  test("a builder that adds to ctx, and one that replaces ctx.db", () => {
    const added = queryGeneric.use((ctx) => (rows(ctx), { ctx: { extra: 1 } }));
    // (What a policy layer does: another object over the call's own `db`.)
    const wrapped = queryGeneric.use((ctx) => (rows(ctx), { ctx: { db: { query: (t: string) => (ctx.db as unknown as { query(t: string): unknown }).query(t) } as never } }));
    const g = {
      added: added({ args: {}, handler: (ctx) => rows(ctx) }),
      wrapped: wrapped({ args: {}, handler: (ctx) => rows(ctx) }),
      insert: f.insert,
    };
    const composed = composeApp({ schema: defineSchema({ tables: table }), functions: { f: g } });
    const e = createEngine({ schema: composed.schema, functions: composed.functions, driver: createNodeSqliteDriver() });
    e.migrate();
    seen.length = seenDb.length = 0;
    expect(e.runQuery("f:added", {}).value).toBe(0);
    distinct(2, 1); // the middleware's ctx and the handler's, over one db
    expect(e.runQuery("f:wrapped", {}).value).toBe(0);
    distinct(2);
    // Another call after a write: nothing is left of the first ones', by either key.
    e.runMutation("f:insert", {});
    seen.length = seenDb.length = 0;
    expect(e.runQuery("f:added", {}).value).toBe(1);
    expect(e.runQuery("f:wrapped", {}).value).toBe(1);
    distinct(4, 3);
  });

  test("the triggers of one mutation share a ctx, apart from the mutation's own", () => {
    const schema = defineSchema({ tables: { ...table, log: defineTable({ n: v.number() }) } });
    const twice = mutationGeneric({ args: {}, handler: (ctx: MutationCtx) => [rows(ctx), ctx.db.insert("t", { n: 1 }), ctx.db.insert("t", { n: 2 })] });
    const logged: number[] = [];
    const e = createEngine({ schema, functions: { f: { twice } }, triggers: { t: (ctx: MutationCtx) => void logged.push(rows(ctx)) }, driver: createNodeSqliteDriver() });
    e.migrate();
    seen.length = seenDb.length = 0;
    e.runMutation("f:twice", {});
    expect(logged).toEqual([1, 1]); // the second change still sees what the first one read: one row, not two
    distinct(2);
  });
});
