// A function that returns nothing answers `null` (#616), as in Convex: one rule for every way to call it.
import { describe, expect, test } from "vitest";
import {
  anyApi,
  type ApiFromModules,
  composeApp,
  componentBuilders,
  createEngine,
  createFunctionHandle,
  defineApp,
  defineComponent,
  defineSchema,
  type FunctionReturnType,
  localSchema,
  makeFunctionReference,
  mutationGeneric,
  NestedQueryMemo,
  actionGeneric,
  overlayReader,
  queryGeneric,
  runLocalMutation,
  runLocalQuery,
  v,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const q = (name: string) => makeFunctionReference<"query">(name);
const m = (name: string) => makeFunctionReference<"mutation">(name);
const nothing = () => {};
const maybe = { args: { is: v.boolean() }, handler: (_: unknown, a: { is: boolean }) => (a.is ? "yes" : undefined) };

const cb = componentBuilders();
const desk = defineComponent({
  name: "desk",
  functions: {
    lib: {
      nothingQ: cb.query({ handler: nothing }),
      nothingM: cb.mutation({ handler: nothing }),
      // Back into the app, through a handle.
      backQ: cb.query({ args: { fn: v.string() }, handler: (ctx, a) => ({ got: ctx.runQuery(q(a.fn)) }) }),
      backM: cb.mutation({ args: { fn: v.string() }, handler: (ctx, a) => ({ got: ctx.runMutation(m(a.fn)) }) }),
    },
  },
});
const appFns = {
  nothingQ: queryGeneric({ handler: nothing }),
  nothingM: mutationGeneric({ handler: nothing }),
  maybeQ: queryGeneric(maybe),
  declaredQ: queryGeneric({ returns: v.null(), handler: nothing }),
  declaredM: mutationGeneric({ returns: v.null(), handler: nothing }),
  orNullQ: queryGeneric({ returns: v.union(v.string(), v.null()), handler: nothing }),
  stringQ: queryGeneric({ returns: v.string(), handler: nothing }),
  stringM: mutationGeneric({ returns: v.string(), handler: nothing }),
  nullQ: queryGeneric({ handler: () => null }),
  /** Nothing, then an error. */
  failsQ: queryGeneric({ handler: (ctx) => { ctx.runQuery(q("m:nothingQ")); throw new Error("no"); } }),
  handsQ: queryGeneric({
    args: { how: v.string() },
    handler: (ctx, { how }) => {
      if (how === "on") return ctx.runQuery(q("m:nothingQ"));
      if (how === "twice") return [ctx.runQuery(q("m:nothingQ")), ctx.runQuery(q("m:nothingQ"))].every((x) => x === null) ? null : "undefined";
      if (how === "desk") return ctx.runQuery(q("@desk/lib:nothingQ"));
      if (how === "null") return ctx.runQuery(q("m:nullQ"));
      if (how === "text") return ctx.runQuery(q("m:nothingQ")) === null ? "text" : "undefined";
      try {
        ctx.runQuery(q("m:failsQ"));
      } catch {}
      return null;
    },
  }),
  memberQ: queryGeneric({ handler: () => ({ gone: undefined, kept: null }) }),
  /** What a query or a mutation is given by the query it calls: as a value, and as a member of its answer. */
  askQ: queryGeneric({ args: { fn: v.string() }, handler: (ctx, a) => ({ got: ctx.runQuery(q(a.fn)) }) }),
  askM: mutationGeneric({ args: { fn: v.string() }, handler: (ctx, a) => ({ got: ctx.runQuery(q(a.fn)) }) }),
  tellM: mutationGeneric({ args: { fn: v.string() }, handler: (ctx, a) => ({ got: ctx.runMutation(m(a.fn)) }) }),
  throughQ: queryGeneric({ handler: (ctx) => ctx.runQuery(q("@desk/lib:backQ"), { fn: createFunctionHandle(makeFunctionReference<"query">("m:nothingQ")) }) }),
  throughM: mutationGeneric({ handler: (ctx) => ctx.runMutation(m("@desk/lib:backM"), { fn: createFunctionHandle(makeFunctionReference<"mutation">("m:nothingM")) }) }),
};
const engineOf = () => {
  const { schema, functions } = composeApp({ schema: defineSchema({ tables: {} }), functions: { m: appFns }, app: defineApp().use(desk) });
  const e = createEngine({ schema, functions, driver: createNodeSqliteDriver() });
  e.migrate();
  return e;
};

describe("a function that returns nothing answers null", () => {
  test("to who calls the engine", () => {
    const e = engineOf();
    expect(e.runQuery("m:nothingQ").value).toBeNull();
    expect(e.runMutation("m:nothingM").value).toBeNull();
    expect(e.runMutationBatch([1, 2].map(() => ({ name: "m:nothingM", args: {}, ctx: { identity: null } })))).toMatchObject([{ ok: true, value: null }, { ok: true, value: null }]);
    expect([true, false].map((is) => e.runQuery("m:maybeQ", { is }).value)).toEqual(["yes", null]);
  });

  test("to a nested call, of the app and of a component, in both directions", () => {
    const e = engineOf();
    for (const fn of ["m:nothingQ", "@desk/lib:nothingQ", "m:declaredQ"]) {
      expect(e.runQuery("m:askQ", { fn }).value).toStrictEqual({ got: null });
      expect(e.runMutation("m:askM", { fn }).value).toStrictEqual({ got: null });
    }
    for (const fn of ["m:nothingM", "@desk/lib:nothingM", "m:declaredM"]) expect(e.runMutation("m:tellM", { fn }).value).toStrictEqual({ got: null });
    expect(e.runQuery("m:throughQ").value).toStrictEqual({ got: null });
    expect(e.runMutation("m:throughM").value).toStrictEqual({ got: null });
  });

  test("from a memo, when it is stored and when it is reused", () => {
    const e = engineOf();
    const nested = new NestedQueryMemo();
    for (const hits of [0, 1]) {
      expect(e.runQuery("m:askQ", { fn: "m:nothingQ" }, undefined, { nested }).value).toStrictEqual({ got: null });
      expect([nested.hits, nested.misses]).toEqual([hits, 1]);
    }
  });

  test("on the client", () => {
    const o = { schema: localSchema(defineSchema({ tables: {} }).manifest), reader: { scan: () => [], get: () => null } };
    expect(runLocalQuery(appFns.nothingQ, {}, o).value).toBeNull();
    expect(runLocalQuery(appFns.declaredQ, {}, o).value).toBeNull();
    expect(runLocalMutation(appFns.nothingM, {}, { ...o, reader: overlayReader(o.reader, o.schema) }).value).toBeNull();
  });
});

test("`returns` is checked against null: `v.null()` takes nothing, another type refuses it", () => {
  const e = engineOf();
  expect(e.runQuery("m:declaredQ").value).toBeNull();
  expect(e.runMutation("m:declaredM").value).toBeNull();
  expect(e.runQuery("m:orNullQ").value).toBeNull();
  expect(() => e.runQuery("m:stringQ")).toThrow("Invalid return value of m:stringQ: $: Expected string, got null");
  expect(() => e.runMutation("m:stringM")).toThrow("Invalid return value of m:stringM: $: Expected string, got null");
});

test("asked by `runQueryAsGiven`, a `null` that comes from nothing is `undefined`; the calls nested in it get `null`", () => {
  const e = engineOf();
  const asked = (name: string, args = {}, more = {}) => e.runQuery(name, args, undefined, { asGiven: true, ...more }).value;
  expect(asked("m:nothingQ")).toBeUndefined();
  expect(asked("m:orNullQ")).toBeUndefined();
  expect(asked("m:maybeQ", { is: true })).toBe("yes");
  // (Whatever a memo has for the others, and it leaves nothing there.)
  const nested = new NestedQueryMemo();
  const usual = () => e.runQuery("m:askQ", { fn: "m:nothingQ" }, undefined, { nested, identity: { read: false } }).value;
  expect(usual()).toStrictEqual({ got: null });
  expect(asked("m:askQ", { fn: "m:nothingQ" }, { nested, identity: { read: false } })).toStrictEqual({ got: null });
  expect(asked("m:throughQ", {}, { nested, identity: { read: false } })).toStrictEqual({ got: null });
  expect(asked("m:nothingQ", {}, { nested, identity: { read: false } })).toBeUndefined();
  expect(usual()).toStrictEqual({ got: null });
  expect(() => asked("m:stringQ")).toThrow("Expected string, got null");
  // The outermost answer, when it is null: by a query that hands it on, that asks twice, that goes on after an error, or
  // that asks a component; not one that says something else, nor one whose queries all said null.
  for (const how of ["on", "twice", "caught", "desk"]) expect([how, asked("m:handsQ", { how })]).toEqual([how, undefined]);
  for (const how of ["on", "twice", "caught", "desk"]) expect(e.runQuery("m:handsQ", { how }).value).toBeNull();
  expect(asked("m:handsQ", { how: "null" })).toBeNull();
  expect(asked("m:handsQ", { how: "text" })).toBe("text");
});

test("a member that is `undefined` is still left out", () => {
  expect(engineOf().runQuery("m:askQ", { fn: "m:memberQ" }).value).toStrictEqual({ got: { kept: null } });
});

test("the type of a reference says it", () => {
  type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  const is = <T extends true>(): T => true as T;
  const more = {
    act: actionGeneric({ handler: async () => {} }),
    object: queryGeneric({ handler: () => ({ gone: undefined as string | undefined }) }),
    loose: queryGeneric({ handler: () => JSON.parse("1") }),
    unknown: queryGeneric({ handler: () => JSON.parse("1") as unknown }),
  };
  const api = anyApi as unknown as ApiFromModules<{ m: typeof appFns; n: typeof more }>;
  type R<F extends keyof typeof api.m> = FunctionReturnType<(typeof api.m)[F]>;
  type N<F extends keyof typeof api.n> = FunctionReturnType<(typeof api.n)[F]>;
  is<Equal<R<"nothingQ">, null>>();
  is<Equal<R<"nothingM">, null>>();
  is<Equal<R<"maybeQ">, "yes" | null>>();
  is<Equal<N<"act">, null>>();
  // Only the answer itself; and what is not known stays so.
  is<Equal<N<"object">, { gone: string | undefined }>>();
  is<Equal<N<"loose">, any>>();
  is<Equal<N<"unknown">, unknown>>();
});
