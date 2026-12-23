// `syncValue` (src/sync-value.ts): synchronous code that was given a Promise fails, also when the error is caught.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  actionRun,
  anyComponents,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  defineTriggers,
  mutationGeneric,
  NestedQueryMemo,
  overlayReader,
  queryGeneric,
  runLocalMutation,
  runLocalQuery,
  syncValue,
  syncValues,
  v,
  type LocalReader,
} from "../src/index.ts";

type Ctx = any;
const m = (handler: (ctx: Ctx, a: any) => unknown) => mutationGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any });
const q = (handler: (ctx: Ctx, a: any) => unknown) => queryGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any });

/** What the app does around a check: swallows its error. The Promise it is given fails too. */
const swallow = () => {
  try {
    syncValue(Promise.reject(new Error("late")));
  } catch {}
};

const books = defineSchema({ tables: { books: defineTable({ title: v.string() }), shelf: defineTable({ title: v.string() }) } });
const loans = defineComponent({
  name: "loans",
  schema: defineSchema({ tables: { loans: defineTable({ book: v.string() }) } }),
  functions: {
    lib: {
      add: m((ctx, { a }) => {
        ctx.db.insert("loans", { book: a });
        if (a === "bad") swallow();
      }),
      count: q((ctx) => ctx.db.query("loans").collect().length),
    },
  },
});
const functions = {
  books: {
    titles: q((ctx) => ctx.db.query("books").collect().map((b: { title: string }) => b.title)),
    shelf: q((ctx) => ctx.db.query("shelf").collect().length),
    bad: q(() => {
      swallow();
      return "secret";
    }),
    badThenThrows: q(() => {
      swallow();
      throw new Error("another error");
    }),
    gated: queryGeneric({ authorize: () => swallow(), handler: () => "secret" }),
    /** Async, so its own Promise fails too, and nobody gets it. */
    badAsync: q(async () => syncValue(Promise.resolve(1))),
    badAsyncAdd: m(async (ctx, { a }) => {
      ctx.db.insert("books", { title: a });
      syncValue(Promise.resolve(1));
    }),
    nested: q((ctx) => ctx.runQuery("books:bad")),
    nestedCaught: q((ctx) => {
      try {
        ctx.runQuery("books:bad");
      } catch {}
      return "secret";
    }),
    add: m((ctx, { a }) => ctx.db.insert("books", { title: a })),
    badAdd: m((ctx, { a }) => {
      ctx.db.insert("books", { title: a });
      ctx.scheduler.runAfter(0, "books:add", { a: "scheduled" });
      swallow();
      return "added";
    }),
    nestedAdd: m((ctx, { a }) => {
      ctx.db.insert("books", { title: "outer" });
      try {
        ctx.runMutation("books:badAdd", { a });
      } catch {}
      return "added";
    }),
    lend: m((ctx, { a }) => {
      ctx.db.insert("books", { title: a });
      try {
        ctx.runMutation(anyComponents.loans.lib.add, { a });
      } catch {}
    }),
    lent: q((ctx) => ctx.runQuery(anyComponents.loans.lib.count)),
  },
};
const triggers = defineTriggers({
  books: (ctx: Ctx, change: any) => {
    ctx.db.insert("shelf", { title: change.newDoc?.title ?? "gone" });
    if (change.newDoc?.title === "trigger") swallow();
  },
} as any);

function engine() {
  const composed = composeApp({ schema: books, functions, app: defineApp().use(loans) });
  const e = createEngine({ schema: composed.schema, functions: composed.functions, triggers, driver: createNodeSqliteDriver() } as any);
  e.migrate();
  const query = (fn: string, a?: unknown) => e.runQuery(fn, a === undefined ? {} : { a }).value;
  const mutation = (fn: string, a?: unknown) => e.runMutation(fn, a === undefined ? {} : { a });
  return { e, query, mutation };
}
const refused = expect.objectContaining({ code: "AsyncHandler", message: expect.stringMatching(/^syncValue\(\) was given a Promise/) });
const thrown = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return "nothing";
};

// A Promise that was refused is silenced: nothing may reach the process.
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => void unhandled.push(e);
beforeEach(() => void process.on("unhandledRejection", onUnhandled));
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
  expect(unhandled.splice(0)).toEqual([]);
});

describe("syncValue", () => {
  it("returns what it is given, and throws on a Promise or anything with a `then`", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const list = [1, null, undefined, "x", { then: 1 }, () => 1];
    for (const x of list) expect(syncValue(x)).toBe(x);
    // An array of its own, as `Promise.all` gives: emptying the list later does not empty it. An iterator is read once.
    const copy = syncValues(list);
    expect(copy).toEqual(list);
    expect(copy).not.toBe(list);
    expect(syncValues(new Set([1, 2]).values() as never)).toEqual([1, 2]);
    expect(log).not.toHaveBeenCalled();
    for (const x of [Promise.resolve(1), Promise.reject(new Error("late")), { then: () => {} }, Object.assign(() => {}, { then: () => {} })]) expect(thrown(() => syncValue(x))).toEqual(refused);
    expect(log).toHaveBeenCalledTimes(4);
    // Every Promise of a list is silenced, with one error; so is a list that is itself a Promise.
    log.mockClear();
    expect(thrown(() => syncValues([1, Promise.reject(new Error("a")), Promise.reject(new Error("b"))]))).toEqual(refused);
    expect(thrown(() => syncValues(Promise.reject(new Error("c")) as never))).toEqual(refused);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]![0]).toMatch(/^ember: AsyncHandler: syncValue\(\) was given a Promise: /);
  });

  it("a lazy thenable is refused without being started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let started = 0;
    const lazy = { then: () => void started++ };
    /** As the lazy Promises of some packages: the executor runs at the first `then`. */
    class Lazy extends Promise<number> {
      constructor(private readonly start: () => void) {
        super(() => {});
      }
      override then(): never {
        this.start();
        return undefined as never;
      }
    }
    for (const x of [lazy, new Lazy(() => void started++)]) expect(thrown(() => syncValue(x))).toEqual(refused);
    expect(thrown(() => syncValues([lazy, new Lazy(() => void started++)]))).toEqual(refused);
    await new Promise((r) => setTimeout(r, 0)); // a `then` would be called in a microtask
    expect(started).toBe(0);
  });

  it("types: a Promise is `never`", () => {
    const typeOnly = () => {
      expectTypeOf(syncValue("a" as string | null)).toEqualTypeOf<string | null>();
      expectTypeOf(syncValue(1 as number | Promise<number>)).toEqualTypeOf<number>();
      expectTypeOf(syncValue(Promise.resolve(1))).toEqualTypeOf<never>();
      const [a, b] = syncValues([1 as number, "b" as string | null]);
      expectTypeOf(a).toEqualTypeOf<number>();
      expectTypeOf(b).toEqualTypeOf<string | null>();
    };
    void typeOnly;
  });
});

describe("a run in which syncValue refused a Promise ends with its error, whatever caught it", () => {
  it("a query, its authorize, and a nested query; the next run is clean", () => {
    const { query, mutation } = engine();
    mutation("books:add", "one");
    for (const fn of ["bad", "badThenThrows", "badAsync", "gated", "nested", "nestedCaught"]) {
      expect(thrown(() => query(`books:${fn}`)), fn).toEqual(refused);
      expect(query("books:titles"), fn).toEqual(["one"]);
    }
    expect((thrown(() => query("books:bad")) as Error).message).toContain("in query books:bad:");
    expect((thrown(() => query("books:gated")) as Error).message).toContain("in authorize books:gated:");
  });

  it("a nested query's value is not kept for the next caller", () => {
    const { e } = engine();
    const nested = new NestedQueryMemo();
    for (let i = 0; i < 2; i++) expect(thrown(() => e.runQuery("books:nestedCaught", {}, { identity: null }, { nested } as any))).toEqual(refused);
    expect(nested.hits).toBe(0);
  });

  it("a mutation, a nested one and a component's: nothing written or scheduled", () => {
    const { query, mutation } = engine();
    for (const [fn, a] of [["badAdd", "x"], ["badAsyncAdd", "x"], ["nestedAdd", "x"], ["lend", "bad"]] as const) {
      expect(thrown(() => mutation(`books:${fn}`, a)), fn).toEqual(refused);
      expect([query("books:titles"), query("books:shelf"), query("books:lent")], fn).toEqual([[], 0, 0]);
    }
    const ok = mutation("books:lend", "good");
    expect(ok.scheduled).toEqual([]);
    expect([query("books:titles"), query("books:shelf"), query("books:lent")]).toEqual([["good"], 1, 1]);
  });

  it("a trigger: the write that fired it is undone too", () => {
    const { query, mutation } = engine();
    expect(thrown(() => mutation("books:add", "trigger"))).toEqual(refused);
    expect([query("books:titles"), query("books:shelf")]).toEqual([[], 0]);
    mutation("books:add", "fine");
    expect([query("books:titles"), query("books:shelf")]).toEqual([["fine"], 1]);
  });

  it("local runs: a query, its authorize, and a mutation (its overlay is left as it was)", () => {
    const EMPTY: LocalReader = { scan: () => [], get: () => null };
    const reader = overlayReader(EMPTY, books);
    const opts = { schema: books, reader };
    expect(thrown(() => runLocalQuery(functions.books.bad as any, {}, opts))).toEqual(refused);
    expect(thrown(() => runLocalQuery(functions.books.gated as any, {}, opts))).toEqual(refused);
    const bad = m((ctx) => {
      ctx.db.insert("books", { title: "x" });
      swallow();
    });
    expect(thrown(() => runLocalMutation(bad as any, {}, opts))).toEqual(refused);
    expect(runLocalQuery(functions.books.titles as any, {}, opts).value).toEqual([]);
  });
});

describe("actionRun", () => {
  const ctxOf = () => ({
    shard: "s",
    auth: { getUserIdentity: async () => null, require: async () => Promise.reject(new Error("Not signed in")) },
    runQuery: async (n: number) => n,
    now: () => 5,
  });

  it("an action whose ctx gave a refused Promise rejects, whatever it did with the error; others are not touched", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const attempt = (f: (ctx: ReturnType<typeof ctxOf>) => unknown) => actionRun(async (own) => f(own(ctxOf())));
    const caught = (of: (ctx: ReturnType<typeof ctxOf>) => unknown, then: () => unknown = () => "secret") => (ctx: ReturnType<typeof ctxOf>) => {
      try {
        syncValue(of(ctx));
      } catch {}
      return then();
    };
    let release = () => {};
    const other = attempt(async (ctx) => {
      await new Promise<void>((r) => (release = r));
      return [ctx.shard, ctx.now(), await ctx.runQuery(3), await ctx.auth.getUserIdentity()];
    });
    for (const of of [(c) => c.auth.getUserIdentity(), (c) => c.auth.require(), (c) => c.runQuery(1)] as Array<(c: ReturnType<typeof ctxOf>) => unknown>) {
      await expect(attempt(caught(of))).rejects.toEqual(refused);
      await expect(attempt(caught(of, () => Promise.reject(new Error("another error"))))).rejects.toEqual(refused);
    }
    expect(log).toHaveBeenCalledTimes(6);
    release();
    expect(await other).toEqual(["s", 5, 3, null]);
    // The limit: a Promise made by something else than its ctx only throws where it is refused (and is logged).
    expect(await attempt(caught(() => Promise.resolve(1)))).toBe("secret");
    expect(log).toHaveBeenCalledTimes(7);
    await expect(attempt(() => syncValue(Promise.resolve(1)))).rejects.toEqual(refused);
  });

  it("a query or a mutation that refuses an action's Promise fails alone; another action that does fails the one that made it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { e } = engine();
    let kept: Promise<unknown> | undefined;
    /** Makes a Promise, and lets `during` run before it ends. */
    const maker = (during: () => unknown) =>
      actionRun(async (own) => {
        kept = own(ctxOf()).auth.getUserIdentity();
        await during();
        return "made";
      });
    const run = { bad: q(() => syncValue(kept)), badAdd: m(() => syncValue(kept)) };
    expect(await maker(() => void expect(thrown(() => e.runQuery(run.bad as any))).toEqual(refused))).toBe("made");
    expect(await maker(() => void expect(thrown(() => e.runMutation(run.badAdd as any))).toEqual(refused))).toBe("made");
    const other = () => actionRun(() => void thrown(() => syncValue(kept)));
    await expect(maker(other)).rejects.toEqual(refused);
    // The other one goes on: this is the limit that contracts.md names.
    await expect(other()).resolves.toBeUndefined();
  });
});
