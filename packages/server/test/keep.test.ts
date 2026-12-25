// `keep` (#238): a load's answer or its error, held as a cache of Promises holds them in Convex. Over the real engine: an
// error nothing read fails the function it was held in, and one that was read once is done with.
import { describe, expect, expectTypeOf, test } from "vitest";
import { createEngine, defineSchema, defineTable, defineTriggers, keep, type Kept, mutationGeneric, queryGeneric, unsafeRef, v } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

type Ctx = any;
const quiet = <T>(run: () => T): T | string => {
  try {
    return run();
  } catch (e) {
    return `caught ${(e as Error).message}`;
  }
};
const fails = (why = "no shelf") => keep((): string => { throw new Error(why); });

describe("keep", () => {
  test("runs once, at once, and answers the same each time", () => {
    let ran = 0;
    const shelf = keep(() => ({ n: ++ran }));
    expect(ran).toBe(1);
    expect(shelf.read()).toBe(shelf.read());
    expect(ran).toBe(1);
    expectTypeOf(shelf).toEqualTypeOf<Kept<{ n: number }>>();
    for (const empty of [undefined, null, 0, ""]) expect(keep(() => empty).read()).toBe(empty);
  });

  test("throws the same error object each time, whatever it is", () => {
    for (const error of [new Error("no"), undefined, "text"]) {
      const kept = keep((): string => { throw error; });
      for (let i = 0; i < 2; i++) {
        let got: unknown = "nothing";
        try {
          kept.read();
        } catch (e) {
          got = e;
        }
        expect(got).toBe(error);
      }
    }
  });

  test("fits a memo written for any type, as the codemod writes one", () => {
    function memo<T>(cache: Map<string, Kept<T>>, key: string, load: () => T): T {
      const hit = cache.get(key);
      if (hit) return hit.read();
      const p = keep(() => load());
      cache.set(key, p);
      return p.read();
    }
    const all = new Map<string, Kept<unknown>>();
    function memoized<T>(key: string, load: () => T): T {
      const hit = all.get(key) as Kept<T> | undefined;
      if (hit) return hit.read();
      const p = keep(() => load());
      all.set(key, p);
      return p.read();
    }
    const slot: { pending?: Kept<{ n: number }> } = {};
    slot.pending ??= keep(() => ({ n: 1 }));
    expect([memo(new Map<string, Kept<number>>(), "a", () => 1), memoized("a", () => "x"), slot.pending.read().n]).toEqual([1, "x", 1]);
  });

  test("a Promise is refused, and never is a type", () => {
    expect(() => keep(async () => 1)).toThrow(/keep: the load returned a Promise/);
    expectTypeOf(keep<Promise<number>>).returns.toEqualTypeOf<Kept<never>>();
  });
});

describe("keep in a function", () => {
  const schema = defineSchema({ tables: { t: defineTable({ n: v.number() }), log: defineTable({ what: v.string() }) } });
  const m = (handler: (ctx: Ctx, a: any) => unknown) => mutationGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any });
  const q = (handler: (ctx: Ctx, a: any) => unknown) => queryGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any });
  const f = (name: string) => unsafeRef<any>(`f:${name}`);
  let outside: Kept<unknown> | undefined;
  const functions = {
    f: {
      rows: q((ctx) => ctx.db.query("t").collect().map((r: { n: number }) => r.n)),
      // Read, and caught: the function goes on, and what the load wrote stays.
      read: m((ctx) => {
        const kept = keep((): string => { ctx.db.insert("t", { n: 1 }); throw new Error("no shelf"); });
        const got = [quiet(() => kept.read()), quiet(() => kept.read())];
        ctx.db.insert("t", { n: 2 });
        return got;
      }),
      unread: m((ctx) => { ctx.db.insert("t", { n: 3 }); fails(); return "went on"; }),
      // Two entries, one read and caught long ago: a second reader that stops before it is fine.
      all: m(() => {
        const [a, b] = [fails("a"), fails("b")];
        quiet(() => a.read());
        const got = quiet(() => [b.read(), a.read()]);
        // (And another that never reads either.)
        return [got, quiet(() => [a, b].length)];
      }),
      oneOfTwo: m(() => { const [a, b] = [fails("a"), fails("b")]; void b; return quiet(() => a.read()); }),
      // The error of the function itself is the one that comes out.
      own: m(() => { fails("held"); throw new Error("own"); }),
      // A nested call reads what its caller holds.
      readsOutside: m(() => quiet(() => outside!.read())),
      nestedReads: m((ctx) => { outside = fails(); return ctx.runMutation(f("readsOutside")); }),
      nestedReadsInQuery: m((ctx) => { outside = fails(); return ctx.runQuery(f("readsIt")); }),
      readsIt: q(() => quiet(() => outside!.read())),
      // A nested call that leaves its own unread fails, and its caller may catch it and go on.
      nestedUnread: m((ctx) => {
        const mine = fails("mine");
        const got = quiet(() => ctx.runMutation(f("unread")));
        ctx.db.insert("t", { n: 4 });
        return [got, quiet(() => mine.read())];
      }),
      nestedUnreadQuery: m((ctx) => quiet(() => ctx.runQuery(f("cachedAnswer")))),
      // A nested call that is fine does not answer for its caller's.
      outerUnread: m((ctx) => { fails("outer"); return ctx.runMutation(f("read")); }),
      // Its answer comes from an entry that is there: the other one still fails it.
      cachedAnswer: q((ctx) => {
        const cache = new Map([["a", keep(() => ctx.db.query("t").collect().length)], ["b", keep((): number => { throw new Error("b failed"); })]]);
        cache.get("a")!.read();
        return cache.get("a")!.read();
      }),
      caughtInQuery: q(() => quiet(() => fails().read())),
      refused: m(() => { quiet(() => keep(async () => 1)); return "went on"; }),
      log: m((ctx, { a }) => ctx.db.insert("log", { what: a })),
      logCaught: m((ctx, { a }) => { const got = quiet(() => ctx.db.insert("log", { what: a })); return got; }),
      logNested: m((ctx, { a }) => { const got = quiet(() => ctx.runMutation(f("log"), { a })); ctx.db.insert("t", { n: 5 }); return got; }),
    },
  };
  const triggers = defineTriggers({
    log: (_ctx: Ctx, change: any) => {
      const kept = fails("the trigger's");
      if (change.newDoc?.what === "reads") quiet(() => kept.read());
    },
  });
  const start = () => {
    const e = createEngine({ schema, functions, triggers, driver: createNodeSqliteDriver() });
    e.migrate();
    return { run: (name: string, a?: unknown) => e.runMutation(`f:${name}`, a === undefined ? {} : { a }).value, ask: (name: string) => e.runQuery(`f:${name}`, {}).value };
  };

  test("read and caught: it goes on, with what the load wrote", () => {
    const { run, ask } = start();
    expect(run("read")).toEqual(["caught no shelf", "caught no shelf"]);
    expect(ask("rows")).toEqual([1, 2]);
    expect(ask("caughtInQuery")).toBe("caught no shelf");
  });

  test("read by nothing: the function fails with it and keeps nothing", () => {
    const { run, ask } = start();
    expect(() => run("unread")).toThrow("no shelf");
    expect(ask("rows")).toEqual([]);
    expect(() => run("own")).toThrow("own");
    // What one function left does not reach the next.
    expect(run("read")).toEqual(["caught no shelf", "caught no shelf"]);
  });

  test("read once is read for all: a later reader may stop before it", () => {
    const { run } = start();
    expect(run("all")).toEqual(["caught b", 2]);
    expect(() => run("oneOfTwo")).toThrow("b");
  });

  test("a query whose answer comes from another entry fails too, each time it runs", () => {
    const { ask } = start();
    for (let i = 0; i < 2; i++) expect(() => ask("cachedAnswer")).toThrow("b failed");
  });

  test("a nested call answers for its own, and may read its caller's", () => {
    const { run, ask } = start();
    expect(run("nestedReads")).toBe("caught no shelf");
    expect(run("nestedReadsInQuery")).toBe("caught no shelf");
    expect(run("nestedUnread")).toEqual(["caught no shelf", "caught mine"]);
    expect(ask("rows")).toEqual([4]); // (the 3 of the nested one is undone)
    expect(run("nestedUnreadQuery")).toBe("caught b failed");
    expect(() => run("outerUnread")).toThrow("outer");
    expect(ask("rows")).toEqual([4]);
  });

  test("in a trigger: it fails the mutation whose write fired it, also when the write is in a `try`", () => {
    const { run, ask } = start();
    expect(run("log", "reads")).toBeTypeOf("string");
    expect(() => run("log", "leaves")).toThrow("the trigger's");
    expect(() => run("logCaught", "leaves")).toThrow("the trigger's");
    // Of a nested mutation, that one.
    expect(run("logNested", "leaves")).toBe("caught the trigger's");
    expect(ask("rows")).toEqual([5]);
  });

  test("a Promise it was given fails the function, also when it is caught", () => {
    expect(() => start().run("refused")).toThrow(/keep: the load returned a Promise in mutation/);
  });
});
