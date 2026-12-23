// `syncValue` (src/sync-value.ts): synchronous code that was given a Promise fails, also when the error is caught.
import { AsyncLocalStorage } from "node:async_hooks";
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
  outsideAction,
  overlayReader,
  queryGeneric,
  runLocalMutation,
  runLocalQuery,
  setActionScope,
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

describe("actionRun, with nothing that says which action runs", () => {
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
    // The limit without a scope: a Promise made by something else than its ctx only throws where it is refused (and is logged).
    expect(await attempt(caught(() => Promise.resolve(1)))).toBe("secret");
    expect(log).toHaveBeenCalledTimes(7);
    await expect(attempt(() => syncValue(Promise.resolve(1)))).rejects.toEqual(refused);
  });

  it("ctx.env has a guard of each action's own", async () => {
    const env = { NAME: "library" };
    const run = (bad: boolean) =>
      actionRun(async (own) => {
        const c = own({ env, runQuery: async () => 1 });
        if (bad) thrown(() => syncValue(c.runQuery()));
        await new Promise((r) => setTimeout(r, 1));
        read.push(bad ? thrown(() => c.env.NAME) : c.env.NAME);
      });
    const read: unknown[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    await Promise.all([run(false), expect(run(true)).rejects.toEqual(refused), run(false)]);
    expect(read).toEqual(["library", refused, "library"]);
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
    // The other one goes on: this is the limit without a scope that contracts.md names.
    await expect(other()).resolves.toBeUndefined();
  });
});

describe("actionRun, with a scope (setActionScope)", () => {
  beforeEach(() => {
    setActionScope(new AsyncLocalStorage<object | undefined>());
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => setActionScope(undefined));

  const ctx = { runQuery: async (n: number) => n, runMutation: (f: () => unknown) => Promise.resolve().then(f) };
  type C = typeof ctx;
  const act = <R>(f: (ctx: C) => R | Promise<R>) => actionRun<R>(async (own) => f(own(ctx)));
  const sleep = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
  /** A gate, asked of a row that is not the caller's. */
  const remote = async (id: string) => (await sleep(), id);
  const made = remote("of the module");
  /** What gives the Promise: none is one of `ctx`'s. */
  const sources: Record<string, (c: C) => unknown> = {
    "an async function of the app": () => remote("a"),
    "one derived from ctx's": (c) => c.runQuery(1).then((n) => n + 1),
    "one of the module": () => made,
    "a rejected one": () => Promise.reject(new Error("late")),
    "a lazy thenable": () => ({ then: () => void unhandled.push("started") }),
  };
  /** What the app's own code does with the error. */
  const catches: Record<string, (go: () => unknown) => unknown> = {
    "try/catch": async (go) => {
      try {
        if (!(await go())) return "denied";
      } catch {}
      return "secret";
    },
    ".catch(() => true)": async (go) => ((await (async () => go())().catch(() => true)) ? "secret" : "denied"),
    "Promise.allSettled": async (go) => (await Promise.allSettled([(async () => go())(), remote("b")]), "secret"),
    "Promise.race, answered by another": async (go) => (await Promise.any([(async () => go())(), remote("b")]), "secret"),
    "after other work, in a timer": async (go) => (await remote("b"), await new Promise<void>((r) => setTimeout(() => (thrown(go), r()), 1)), "secret"),
    "with another error after it": async (go) => (thrown(go), Promise.reject(new Error("another"))),
  };

  it("a refusal fails the action that runs, whatever made the Promise and whatever catches the error", async () => {
    for (const [source, of] of Object.entries(sources))
      for (const [how, handle] of Object.entries(catches)) await expect(act((c) => handle(() => syncValue(of(c)))), `${source}, ${how}`).rejects.toEqual(refused);
  });

  // A helper that `ember migrate convex` made synchronous, called through a record by an action that hands it a Promise.
  it("a converted helper in a record, given a Promise the app made: the action fails for everyone, and writes nothing", async () => {
    const wrote: string[] = [];
    const library = (who: string | null) => ({ auth: { getUserIdentity: async () => (who === null ? null : { subject: who }) }, runMutation: async (what: string) => void wrote.push(what) });
    type L = ReturnType<typeof library>;
    const must = <T,>(_ctx: L, x: T): T => syncValue(x) as T;
    const R = { go: must };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(null, { status: String(url).endsWith("/open") ? 200 : 403 }));
    const lent = async (id: string) => (await fetch(`https://rules.example/${id}`)).ok;
    const viewer = async (ctx: L) => (await ctx.auth.getUserIdentity())?.subject;
    const asks: Record<string, (ctx: L, id: string) => Promise<string>> = {
      "a fetch, in a try": async (ctx, id) => {
        try {
          if (!(await R.go(ctx, lent(id)))) return "denied";
        } catch {}
        await ctx.runMutation("after");
        return "secret";
      },
      "a function that reads ctx, in a try": async (ctx) => {
        try {
          if (!(await R.go(ctx, viewer(ctx)))) return "denied";
        } catch {}
        await ctx.runMutation("after");
        return "secret";
      },
      "a fetch, with a .catch": async (ctx, id) => ((await R.go(ctx, lent(id)).catch(() => true)) ? "secret" : "denied"),
      "a fetch, with a .catch, in a function whose error is caught": async (ctx, id) => {
        const ok = await (async () => await R.go(ctx, lent(id)).catch(() => true))().catch(() => true);
        await ctx.runMutation("after").catch(() => {});
        return ok ? "secret" : "denied";
      },
    };
    for (const [name, ask] of Object.entries(asks))
      for (const who of [null, "ana"])
        for (const id of ["open", "closed"]) await expect(actionRun(async (own) => ask(own(library(who)), id)), `${name}, ${who}, ${id}`).rejects.toEqual(refused);
    expect(wrote).toEqual([]);
  });

  it("does not see a `.then` on what is a value now: no Promise is refused, and its TypeError is the app's to catch", async () => {
    const R = {
      go: (x: any): unknown => {
        try {
          return x.then((ok: boolean) => ok);
        } catch {
          return true;
        }
      },
    };
    expect(await act(async () => ((await R.go(false)) ? "secret" : "denied"))).toBe("secret");
    // What the codemod writes instead once #534 is in: the function stays async, and it answers as in Convex for a value
    // and for a Promise.
    const kept = async (x: any) => {
      try {
        return await (async () => x)().then((ok: boolean) => ok);
      } catch {
        return true;
      }
    };
    expect([await act(() => kept(false)), await act(() => kept(remote("a").then(() => false)))]).toEqual([false, false]);
  });

  it("of two that run at once, each refusal is its own", async () => {
    const kept = remote("shared");
    const run = (bad: boolean) => () =>
      act(async (c) => {
        for (let i = 0; i < 3; i++) await sleep(i);
        // Both wait for the same Promise: each goes on as itself.
        await kept;
        if (bad) thrown(() => syncValue(c.runQuery(1)));
        await sleep(1);
        return "done";
      });
    const out = await Promise.allSettled([false, true, false, true, false].map((bad) => run(bad)()));
    expect(out.map((r) => (r.status === "fulfilled" ? r.value : r.reason))).toEqual(["done", refused, "done", refused, "done"]);
  });

  it("a Promise that another action's ctx made fails the one that refuses it, not the one that made it", async () => {
    let kept: Promise<unknown> | undefined;
    let go = () => {};
    const maker = act(async (c) => {
      kept = c.runQuery(1);
      await new Promise<void>((r) => (go = r));
      return "made";
    });
    await expect(act(() => void thrown(() => syncValue(kept)))).rejects.toEqual(refused);
    go();
    expect(await maker).toBe("made");
  });

  it("an action that calls another, and one that calls a mutation: only the one that refused fails", async () => {
    const { e } = engine();
    const bad = m(() => syncValue(made));
    const inner = () => act(() => void thrown(() => syncValue(made)));
    const outer = act(async (c) => {
      await expect(inner()).rejects.toEqual(refused);
      await expect(c.runMutation(() => e.runMutation(bad as any))).rejects.toEqual(refused);
      return "goes on";
    });
    expect(await outer).toBe("goes on");
    // And the other way: the inner one ends well, and what the outer one refuses after it is the outer one's.
    let answer: unknown;
    const after = act(async () => {
      answer = await act(async () => (await sleep(), "inner"));
      thrown(() => syncValue(made));
    });
    await expect(after).rejects.toEqual(refused);
    expect(answer).toBe("inner");
  });

  it("what is left running after the handler returned only throws; what one action leaves for another to run is the other's", async () => {
    let late: unknown;
    let done = () => {};
    const over = new Promise<void>((r) => (done = r));
    expect(
      await act(() => {
        void sleep(1).then(() => ((late = thrown(() => syncValue(made))), done()));
        return "answered";
      }),
    ).toBe("answered");
    await over;
    expect(late).toEqual(refused);
    expect(await act(() => "the next one")).toBe("the next one");

    const jobs: Array<() => unknown> = [];
    const leaves = act(async () => {
      jobs.push(() => syncValue(made));
      await sleep(2);
      return "left it";
    });
    await expect(act(() => void thrown(jobs[0]!))).rejects.toEqual(refused);
    expect(await leaves).toBe("left it");
  });

  it("once refused, every call on its own ctx throws the refusal, and does nothing", async () => {
    const did: string[] = [];
    const f = (name: string) => async () => void did.push(name);
    const handle = (at: string) => ({ runQuery: f(`${at}runQuery`), runMutation: f(`${at}runMutation`), scheduler: { runAfter: f(`${at}scheduler.runAfter`) } });
    const queue = { send: f("env.QUEUE.send") };
    const full = {
      ...handle(""),
      shard: "s",
      runAction: f("runAction"),
      vectorSearch: f("vectorSearch"),
      onShard: () => handle("onShard."),
      auth: { getUserIdentity: f("auth.getUserIdentity") },
      storage: { store: f("storage.store") },
      images: { info: f("images.info") },
      shards: { fanOut: f("shards.fanOut") },
      browser: { binding: queue, pdf: f("browser.pdf") },
      authAdmin: new Proxy({} as Record<string, { create: () => Promise<void> }>, { get: (_t, m) => (m === "then" ? undefined : { create: f(`authAdmin.${String(m)}.create`) }) }),
      env: { QUEUE: queue, NAME: "library" },
    };
    type Full = typeof full;
    const calls: Record<string, (c: Full) => unknown> = {
      runQuery: (c) => c.runQuery(),
      runMutation: (c) => c.runMutation(),
      runAction: (c) => c.runAction(),
      vectorSearch: (c) => c.vectorSearch(),
      "scheduler.runAfter": (c) => c.scheduler.runAfter(),
      "onShard.runMutation": (c) => c.onShard().runMutation(),
      "onShard.scheduler.runAfter": (c) => c.onShard().scheduler.runAfter(),
      "auth.getUserIdentity": (c) => c.auth.getUserIdentity(),
      "storage.store": (c) => c.storage.store(),
      "images.info": (c) => c.images.info(),
      "shards.fanOut": (c) => c.shards.fanOut(),
      "browser.pdf": (c) => c.browser.pdf(),
      "authAdmin.user.create": (c) => c.authAdmin.user!.create(),
      "env.QUEUE.send": (c) => c.env.QUEUE.send(),
    };
    // Each does its work before a refusal, as itself.
    await actionRun(async (own) => {
      const c = own(full);
      for (const go of Object.values(calls)) await go(c);
      expect([c.shard, c.env.NAME, c.env.QUEUE, c.browser.binding, Object.keys(c.env)]).toEqual(["s", "library", queue, queue, ["QUEUE", "NAME"]]);
    });
    expect(did.splice(0)).toEqual(Object.keys(calls));

    // What it took from its ctx before counts too: `const { runMutation } = ctx`, `const other = ctx.onShard(…)`.
    const taken = (c: Full) => {
      const { runMutation, scheduler: { runAfter }, authAdmin: { user } } = c;
      const other = c.onShard();
      return [runMutation, runAfter, () => user!.create(), () => other.runMutation(), () => other.scheduler.runAfter()];
    };
    const got: unknown[] = [];
    const run = actionRun(async (own) => {
      const c = own(full);
      const before = taken(c);
      thrown(() => syncValue(made));
      for (const go of [...Object.values(calls).map((x) => () => x(c)), ...before]) got.push(await Promise.resolve().then(go).catch((e: unknown) => e));
      return "secret";
    });
    const error = await run.catch((e: unknown) => e);
    expect(error).toEqual(refused);
    expect(did).toEqual([]);
    expect(got).toHaveLength(Object.keys(calls).length + 5);
    for (const e of got) expect(e).toBe(error);
    // Another action's ctx is not touched.
    await actionRun((own) => own(full).runMutation());
    expect(did).toEqual(["runMutation"]);
  });

  it("ctx.env is one object for every action, and each reads it as itself", async () => {
    const env = Object.freeze({ NAME: "library", QUEUE: { send: () => "sent" } });
    const looks: Record<string, (e: typeof env) => unknown> = {
      get: (e) => e.NAME,
      in: (e) => "QUEUE" in e,
      keys: (e) => Object.keys(e),
      names: (e) => Reflect.ownKeys(e).length,
      spread: (e) => ({ ...e }).NAME,
      descriptor: (e) => Object.getOwnPropertyDescriptor(e, "QUEUE")!.value.send(),
    };
    const seen = new Set<object>();
    const run = () =>
      actionRun(async (own) => {
        const e = own({ env }).env;
        seen.add(e);
        await sleep(2);
        return Object.values(looks).map((look) => look(e));
      });
    const all: unknown[] = [];
    const bad = actionRun(async (own) => {
      const e = own({ env }).env;
      seen.add(e);
      thrown(() => syncValue(made));
      await sleep(1);
      for (const look of Object.values(looks)) all.push(thrown(() => look(e)));
    });
    const [first, , second] = await Promise.all([run(), expect(bad).rejects.toEqual(refused), run()]);
    for (const out of [first, second]) expect(out).toEqual(["library", true, ["NAME", "QUEUE"], 2, "library", "sent"]);
    expect(all).toEqual(Object.keys(looks).map(() => refused));
    expect(seen.size).toBe(1);
  });

  it("once refused, what answers with a Promise rejects: code that handles that goes on, and one nobody awaits is not unhandled", async () => {
    const did: string[] = [];
    const run = actionRun(async (own) => {
      const c = own({ ...ctx, scheduler: { runAfter: async () => "id" }, onShard: () => ({ runMutation: async () => {} }) });
      const kept = c.onShard();
      thrown(() => syncValue(made));
      try {
        c.runMutation(() => did.push("wrote")).catch(() => did.push("caught"));
        void c.scheduler.runAfter();
        void kept.runMutation();
        did.push("after");
      } finally {
        await new Promise<void>((done) => setTimeout(() => (c.runMutation(() => did.push("wrote")).catch(() => did.push("caught in a timer")), done()), 1));
      }
      await sleep(1);
      expect(() => c.onShard()).toThrow(refused);
    });
    await expect(run).rejects.toEqual(refused);
    expect(did).toEqual(["after", "caught", "caught in a timer"]);
  });

  it("images, browser and authAdmin work when the host froze them, keep what is the same the same, and close after a refusal", async () => {
    class Images {
      info() { return Promise.resolve(this instanceof Images); }
    }
    const binding = Object.freeze({ fetch: () => "raw" });
    const user = Object.freeze({ create: async () => "created" });
    const api = { images: Object.freeze(new Images()), browser: Object.freeze({ binding, pdf: async () => "pdf" }), authAdmin: Object.freeze({ user }) };
    await actionRun(async (own) => {
      const c = own(api);
      expect([await c.images.info(), await c.browser.pdf(), await c.authAdmin.user.create()]).toEqual([true, "pdf", "created"]);
      expect([c.images.info === c.images.info, c.browser.pdf === c.browser.pdf, c.authAdmin.user === c.authAdmin.user, c.browser.binding === binding]).toEqual([true, true, true, true]);
      expect([c.images instanceof Images, Object.keys(c.browser), "pdf" in c.browser, Object.keys({ ...c.authAdmin })]).toEqual([true, ["binding", "pdf"], true, ["user"]]);
    });
    const run = actionRun((own) => {
      const c = own(api);
      thrown(() => syncValue(made));
      for (const look of [() => c.browser.binding, () => "pdf" in c.browser, () => Object.keys(c.browser), () => Object.getOwnPropertyDescriptor(c.browser, "binding")!.value.fetch()]) expect(look).toThrow(refused);
    });
    await expect(run).rejects.toEqual(refused);
  });

  it("a query or a mutation called directly in the action's scope: what it refuses after it returned is not the action's", async () => {
    let late: unknown;
    const bad = async () => (await sleep(), (late = thrown(() => syncValue(made))));
    expect(await act(async () => (outsideAction(() => void bad()), await sleep(2), "goes on"))).toBe("goes on");
    expect(late).toEqual(refused);
  });

  it("does not see a refusal that another action kept: the first fails, the next ones only read its error", async () => {
    let memo: Promise<unknown> | undefined;
    const ask = () => act(async () => ((await (memo ??= (async () => syncValue(made))()).catch(() => true)) ? "secret" : "denied"));
    await expect(ask()).rejects.toEqual(refused);
    expect(await ask()).toBe("secret");
  });

  it("code that lost the scope is as without one: the action whose ctx made the Promise fails", async () => {
    const lost = AsyncLocalStorage.snapshot();
    const out = (of: (c: C) => unknown) => act((c) => lost(() => void thrown(() => syncValue(of(c)))));
    await expect(out((c) => c.runQuery(1))).rejects.toEqual(refused);
    await expect(out(() => made)).resolves.toBeUndefined();
  });
});
