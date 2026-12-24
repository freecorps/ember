// A nested `ctx.runQuery`/`ctx.runMutation` hands over copies, as in Convex: of its arguments, and of what it returns; and
// `ctx.scheduler` keeps one of a job's arguments.
// Without them a function that sorts what it got would change it for its caller, and a caller that changes a result would
// change the constant it came from, which the calls of every shard of the isolate share.
import { beforeEach, describe, expect, test } from "vitest";
import { AppError, composeApp, componentBuilders, createEngine, defineApp, defineComponent, defineErrors, defineSchema, errorInfo, type Identity, type IdentityTrack, makeFunctionReference, mutationGeneric, NestedQueryMemo, queryGeneric, v } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

type Shelf = { name: string; tags: string[] };
type Row = { shelves: Shelf[] };
const SHELVES = v.array(v.object({ name: v.string(), tags: v.array(v.string()) }));
const start = (): Shelf[] => [{ name: "b", tags: ["x"] }, { name: "a", tags: [] }];
const q = (name: string) => makeFunctionReference<"query">(`m:${name}`);
const m = (name: string) => makeFunctionReference<"mutation">(`m:${name}`);

/** Changes all it is given, and says what it saw. */
const spoil = (_: unknown, { shelves }: Row): string => {
  const saw = shelves.map((s) => `${s.name}${s.tags.length}`).join();
  shelves.sort((a, b) => a.name.localeCompare(b.name));
  for (const s of shelves) s.tags.push("spoiled");
  return saw;
};
/** A constant of the module, and functions that return it. */
const ALL = { rows: start() };
const all = () => ALL;
/** Changes what a call gave, then asks again. */
const twice = (call: () => typeof ALL) => {
  const first = call();
  first.rows.pop();
  first.rows[0]!.tags.push("mine");
  return { first: first.rows, second: call().rows };
};
const TWICE = { first: [{ name: "b", tags: ["x", "mine"] }], second: start() };
/** Gives its own list to a call twice, and returns the list and what the callee saw. */
const lend = (call: (a: Row) => unknown) => {
  const shelves = start();
  return { saw: [call({ shelves }), call({ shelves })], shelves };
};
const LEND = { saw: ["b1,a0", "b1,a0"], shelves: start() };

type Fns = Record<string, ReturnType<typeof queryGeneric> | ReturnType<typeof mutationGeneric>>;
const cb = componentBuilders();
const desk = defineComponent({
  name: "desk",
  functions: {
    lib: { spoilQ: cb.query({ args: { shelves: SHELVES }, handler: spoil }), spoilM: cb.mutation({ args: { shelves: SHELVES }, handler: spoil }), allQ: cb.query({ args: {}, handler: all }), allM: cb.mutation({ args: {}, handler: all }) },
  },
});

const functions: Fns = {
  spoilQ: queryGeneric({ args: { shelves: SHELVES }, handler: spoil }),
  spoilM: mutationGeneric({ args: { shelves: SHELVES }, handler: spoil }),
  allQ: queryGeneric({ args: {}, handler: all }),
  allM: mutationGeneric({ args: {}, handler: all }),
  // Two deep: the one between hands on what it got, and what it got back.
  viaSpoilQ: queryGeneric({ args: { shelves: SHELVES }, handler: (ctx, a: Row) => [ctx.runQuery(q("spoilQ"), a), a.shelves[0]!.name].join() }),
  viaSpoilM: mutationGeneric({ args: { shelves: SHELVES }, handler: (ctx, a: Row) => [ctx.runMutation(m("spoilM"), a), a.shelves[0]!.name].join() }),
  viaAllQ: queryGeneric({ args: {}, handler: (ctx) => ctx.runQuery(q("allQ")) }),
  viaAllM: mutationGeneric({ args: {}, handler: (ctx) => ctx.runMutation(m("allM")) }),
  queries: queryGeneric({
    args: { spoil: v.string(), all: v.string() },
    handler: (ctx, a) => ({ ...lend((x) => ctx.runQuery(makeFunctionReference<"query">(a.spoil), x)), ...twice(() => ctx.runQuery(makeFunctionReference<"query">(a.all)) as typeof ALL) }),
  }),
  fromMutation: mutationGeneric({
    args: { spoil: v.string(), all: v.string(), isQuery: v.boolean() },
    handler: (ctx, a) => {
      const run = (name: string, x?: Row) => (a.isQuery ? ctx.runQuery(makeFunctionReference<"query">(name), x) : ctx.runMutation(makeFunctionReference<"mutation">(name), x));
      return { ...lend((x) => run(a.spoil, x)), ...twice(() => run(a.all) as typeof ALL) };
    },
  }),
};
const engineOf = (fns: Fns = functions) => {
  const { schema, functions } = composeApp({ schema: defineSchema({ tables: {} }), functions: { m: fns }, app: defineApp().use(desk) });
  const e = createEngine({ schema, functions, driver: createNodeSqliteDriver() });
  e.migrate();
  return e;
};

describe("a nested call hands over copies", () => {
  beforeEach(() => void (ALL.rows = start()));
  const TARGETS = { "the app's": ["m:spoil", "m:all"], "a component's": ["@desk/lib:spoil", "@desk/lib:all"], "two deep": ["m:viaSpoil", "m:viaAll"] } as const;
  for (const [which, [spoiler, alls]] of Object.entries(TARGETS)) {
    const seen = which === "two deep" ? { ...LEND, saw: ["b1,a0,b", "b1,a0,b"] } : LEND;
    test.each(["a query", "a mutation"])(`${which}, a query called by %s`, (from) => {
      const e = engineOf();
      const args = { spoil: `${spoiler}Q`, all: `${alls}Q` };
      const { value } = from === "a query" ? e.runQuery("m:queries", args) : e.runMutation("m:fromMutation", { ...args, isQuery: true });
      expect(value).toEqual({ ...seen, ...TWICE });
      expect(ALL.rows).toEqual(start());
    });
    test(`${which}, a mutation`, () => {
      expect(engineOf().runMutation("m:fromMutation", { spoil: `${spoiler}M`, all: `${alls}M`, isQuery: false }).value).toEqual({ ...seen, ...TWICE });
      expect(ALL.rows).toEqual(start());
    });
    test(`${which}, reused from a memo`, () => {
      const e = engineOf();
      const memo = new NestedQueryMemo();
      // The first run stores each result, which its caller changes; the second takes both from the memo.
      for (const [hits, misses] of [[2, which === "two deep" ? 4 : 2], [6, which === "two deep" ? 4 : 2]] as const) {
        expect(e.runQuery("m:queries", { spoil: `${spoiler}Q`, all: `${alls}Q` }, undefined, { nested: memo }).value).toEqual({ ...seen, ...TWICE });
        expect([memo.hits, memo.misses]).toEqual([hits, misses]);
      }
      expect(ALL.rows).toEqual(start());
    });
  }

  // A job's arguments are encoded with the commit, after the handler: what it changes in between is not the job's.
  test.each([["the app's", "m:spoil"], ["a component's", "@desk/lib:spoil"]])("%s job has the arguments it was scheduled with, by `runAfter` and by `runAt`", (_, name) => {
    const ref = makeFunctionReference<"mutation">(`${name}M`);
    const e = engineOf({
      ...functions,
      top: mutationGeneric({
        handler: (ctx) => {
          const args = { shelves: start(), gone: undefined };
          const ids = [ctx.scheduler.runAfter(0, ref, args as Row), ctx.scheduler.runAt(5, ref, args as Row)];
          args.shelves.pop();
          args.shelves[0]!.tags.push("mine");
          // Nor by what `get` and `list` say of it.
          for (const j of [...ids.map((id) => ctx.scheduler.get(id)!), ...ctx.scheduler.list()]) (j.args as Row).shelves[0]!.tags.push("read");
          return ids.map((id) => ctx.scheduler.get(id)!.args);
        },
      }),
    });
    const { value, scheduled } = e.runMutation("m:top", {});
    expect(value).toEqual([{ shelves: start() }, { shelves: start() }]);
    expect(scheduled.map((j) => [j.fn, j.args])).toStrictEqual([[`${name}M`, { shelves: start() }], [`${name}M`, { shelves: start() }]]);
  });

  test("a job that a component schedules has the arguments it was scheduled with", () => {
    const own = componentBuilders();
    const bell = defineComponent({
      name: "bell",
      functions: {
        lib: {
          ring: own.mutation({ args: { shelves: SHELVES }, handler: spoil }),
          act: own.action({ args: { shelves: SHELVES }, handler: async () => null }),
          later: own.mutation({
            args: { shelves: SHELVES },
            handler: (ctx, a) => {
              for (const f of ["lib:ring", "lib:act"]) ctx.scheduler.runAfter(0, makeFunctionReference<"mutation">(f), a);
              a.shelves.length = 0;
              return null;
            },
          }),
        },
      },
    });
    const { schema, functions } = composeApp({ schema: defineSchema({ tables: {} }), functions: { m: { top: mutationGeneric({ handler: (ctx) => ctx.runMutation(makeFunctionReference<"mutation">("@bell/lib:later"), { shelves: start() }) }) } }, app: defineApp().use(bell) });
    const e = createEngine({ schema, functions, driver: createNodeSqliteDriver() });
    e.migrate();
    expect(e.runMutation("m:top", {}).scheduled.map((j) => [j.fn, j.kind, j.args])).toEqual([["@bell/lib:ring", "mutation", { shelves: start() }], ["@bell/lib:act", "action", { shelves: start() }]]);
  });

  test("a member that is `undefined` is not there, as in Convex: with a memo or not", () => {
    const e = engineOf({
      keys: queryGeneric({ args: { a: v.optional(v.number()), b: v.object({ c: v.optional(v.number()) }) }, handler: (_, a) => ({ got: [Object.keys(a), Object.keys(a.b)], gone: undefined }) }),
      top: queryGeneric({ args: {}, handler: (ctx) => { const r = ctx.runQuery(q("keys"), { a: undefined, b: { c: undefined } }) as { got: unknown }; return [r.got, Object.keys(r)]; } }),
    });
    const memo = new NestedQueryMemo();
    for (const nested of [undefined, memo, memo]) expect(e.runQuery("m:top", {}, undefined, nested && { nested }).value).toEqual([[["b"], []], ["got"]]);
    expect(memo.hits).toBe(1);
  });

  test("what is no value stays what it is, and what is around it is copied", () => {
    const at = new Date(0);
    const kept = { at, rows: [1], self: undefined as unknown };
    const e = engineOf({
      dated: queryGeneric({ handler: () => kept }),
      top: queryGeneric({ handler: (ctx) => { const r = ctx.runQuery(q("dated")) as typeof kept; r.rows.push(2); return [r.at === at, r.rows.length]; } }),
      same: queryGeneric({ handler: (ctx) => (ctx.runQuery(q("dated")) as typeof kept) === kept }),
    });
    expect(e.runQuery("m:top").value).toEqual([true, 2]);
    expect(kept.rows).toEqual([1]);
    // (One that has itself in it has no copy.)
    kept.self = kept;
    expect(e.runQuery("m:same").value).toBe(true);
  });

  test("a value that has itself in it is found out in a few rounds, not when the stack is full: what is before it is copied in each", () => {
    let copies = 0;
    const kept: { self?: unknown } = {};
    Object.defineProperty(kept, "rows", { enumerable: true, get: () => (copies++, [1]) });
    kept.self = kept;
    const e = engineOf({ dated: queryGeneric({ handler: () => kept }), same: queryGeneric({ handler: (ctx) => ctx.runQuery(q("dated")) === kept }) });
    expect(e.runQuery("m:same").value).toBe(true);
    // (With a thousand rows there, the whole stack of them took 4 s and 1 GB.)
    expect(copies).toBeGreaterThan(0);
    expect(copies).toBeLessThan(100);
  });

  test("a value is copied however deep it goes, also where one object is in it many times", () => {
    const shared = { n: 1 };
    let deep: unknown = [shared, shared];
    for (let i = 0; i < 200; i++) deep = { deep, shared };
    const e = engineOf({ deep: queryGeneric({ handler: () => deep }), top: queryGeneric({ handler: (ctx) => { const x = ctx.runQuery(q("deep")) as { shared: object }; return [x === deep, x.shared === shared, JSON.stringify(x) === JSON.stringify(deep)]; } }) });
    expect(e.runQuery("m:top").value).toEqual([false, false, true]);
  });

  describe("a caller that is given the identity by a nested query", () => {
    const eve = { subject: "eve", issuer: "https://idp.test", exp: 9, claims: { role: "admin", jti: "j1" } } as unknown as Identity;
    const e = engineOf({
      who: queryGeneric({ handler: (ctx) => ctx.auth.getUserIdentity() }),
      held: queryGeneric({ handler: (ctx) => ({ all: [ctx.auth.getUserIdentity()] }) }),
      through: queryGeneric({ handler: (ctx) => ctx.runQuery(q("who")) }),
      ...Object.fromEntries(
        Object.entries<(run: (name: string) => any) => any>({
          who: (run) => run("who"),
          held: (run) => run("held").all[0],
          through: (run) => run("through"),
        }).flatMap(([k, get]) => [
          [`${k}Subject`, queryGeneric({ handler: (ctx) => { const me = get((n) => ctx.runQuery(q(n))); return [me.subject, me.claims.role, Object.keys(me).length, Object.keys(me.claims).length]; } })],
          [`${k}Token`, queryGeneric({ handler: (ctx) => get((n) => ctx.runQuery(q(n))).claims.jti })],
          [`${k}Exp`, queryGeneric({ handler: (ctx) => get((n) => ctx.runQuery(q(n))).exp })],
        ]),
      ),
    });
    const run = (name: string, nested?: NestedQueryMemo) => {
      const track: IdentityTrack = { read: false };
      const { value } = e.runQuery(`m:${name}`, {}, { identity: eve }, { identity: track, ...(nested && { nested }) });
      return [value, track.read, track.token === true];
    };
    test.each(["who", "held", "through"])("%s: depends on the token only where it reads it", (k) => {
      for (const memo of [undefined, new NestedQueryMemo()]) {
        expect(run(`${k}Subject`, memo)).toEqual([["eve", "admin", 4, 2], true, false]);
        expect(run(`${k}Token`, memo)).toEqual(["j1", true, true]);
        expect(run(`${k}Exp`, memo)).toEqual([9, true, true]);
      }
    });
  });

  describe("the data of an error is a copy: the one who catches it changes nothing of the function that threw it", () => {
    const LIMIT = { of: ["a"] };
    const errors = defineErrors({ Full: { data: v.object({ of: v.array(v.string()) }), status: 409 } });
    /** An error that is itself a constant. */
    const FULL = errors.Full(LIMIT, { message: "no room" });
    const cause = new Error("why");
    FULL.cause = cause;
    beforeEach(() => void (LIMIT.of = ["a"]));
    const caught = (run: () => unknown): unknown => {
      try {
        return run();
      } catch (x) {
        const e = x as typeof FULL;
        e.data.of.push("late");
        return [e.data.of.length, e instanceof AppError, errors.Full.is(e), e.code, e.message, e.status, e.name, e.cause === cause, e.stack === FULL.stack];
      }
    };
    const SEEN = [2, true, true, "Full", "no room", 409, "AppError", true, true];
    const e = engineOf({
      fullQ: queryGeneric({ handler: () => { throw FULL; } }),
      fullM: mutationGeneric({ handler: () => { throw FULL; } }),
      viaQ: queryGeneric({ handler: (ctx) => ctx.runQuery(q("fullQ")) }),
      viaM: mutationGeneric({ handler: (ctx) => ctx.runMutation(m("fullM")) }),
      failing: mutationGeneric({ errors: [errors.Full], handler: (ctx) => (ctx.fail as unknown as Record<string, (x: unknown) => never>).Full!(LIMIT) }) as unknown as Fns[string],
      own: queryGeneric({ handler: () => { try { throw FULL; } catch (x) { return x === FULL; } } }),
      query: queryGeneric({ args: { of: v.string() }, handler: (ctx, a) => [caught(() => ctx.runQuery(q(a.of))), caught(() => ctx.runQuery(q(a.of)))] }),
      mutation: mutationGeneric({ args: { of: v.string(), isQuery: v.boolean() }, handler: (ctx, a) => [1, 2].map(() => caught(() => (a.isQuery ? ctx.runQuery(q(a.of)) : ctx.runMutation(m(a.of))))) }),
    });
    const check = (value: unknown) => {
      expect(value).toEqual([SEEN, SEEN]);
      expect(LIMIT).toEqual({ of: ["a"] });
    };
    test.each(["fullQ", "viaQ"])("of a query (%s): called by a query, with a memo or not, and by a mutation", (of) => {
      check(e.runQuery("m:query", { of }).value);
      check(e.runQuery("m:query", { of }, undefined, { nested: new NestedQueryMemo() }).value);
      check(e.runMutation("m:mutation", { of, isQuery: true }).value);
    });
    test.each(["fullM", "viaM"])("of a mutation (%s)", (of) => check(e.runMutation("m:mutation", { of, isQuery: false }).value));
    test("by `ctx.fail`; and what a client gets is the same", () => {
      const { value } = e.runMutation("m:mutation", { of: "failing", isQuery: false });
      expect((value as unknown[][]).map((x) => x.slice(0, 4))).toEqual([[2, true, true, "Full"], [2, true, true, "Full"]]);
      expect(LIMIT).toEqual({ of: ["a"] });
      const wire = (name: string) => { try { return e.runMutation(name); } catch (x) { return errorInfo(x); } };
      expect(wire("m:viaM")).toEqual({ code: "Full", message: "no room", kind: "app", status: 409, data: { of: ["a"] } });
      expect(wire("m:viaM")).toEqual(wire("m:fullM"));
    });
    test("one that a function catches itself is its own", () => expect(e.runQuery("m:own").value).toBe(true));
  });

  test.each([false, true])("what `authorize` and the handler change in the arguments is not the caller's (with a memo: %s)", (isKept) => {
    const seen: string[] = [];
    const add = (who: string) => (_: unknown, a: { of: string[] }) => (seen.push(`${who} ${a.of.join()}`), a.of.push(who), a.of.length);
    const e = engineOf({
      checked: queryGeneric({ args: { of: v.array(v.string()) }, authorize: add("authorize"), handler: add("handler") }),
      top: queryGeneric({ handler: (ctx) => { const a = { of: ["mine"] }; return [ctx.runQuery(q("checked"), a), ctx.runQuery(q("checked"), a), a.of]; } }),
    });
    expect(e.runQuery("m:top", {}, undefined, isKept ? { nested: new NestedQueryMemo() } : undefined).value).toEqual([3, 3, ["mine"]]);
    // (The second time the handler's result is the memo's.)
    expect(seen).toEqual(["authorize mine", "handler mine,authorize", "authorize mine", ...(isKept ? [] : ["handler mine,authorize"])]);
  });
});
