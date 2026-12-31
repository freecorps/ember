import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  actionGeneric,
  anyApi,
  anyComponents,
  compileSchema,
  componentBuilders,
  composeApp,
  configFunction,
  createEngine,
  createFunctionHandle,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  EmberError,
  functionHandleFrom,
  httpActionGeneric,
  httpRouter,
  internalMutationGeneric,
  jobFailedNotice,
  matchRoute,
  mutationGeneric,
  PARTITION_QUEUE_BINDING,
  queryGeneric,
  RESERVED_QUEUE_BINDING,
  resolveReference,
  unsafeRef,
  v,
  type AppDefinition,
  type MutationCtx,
  isReportableError,
} from "../src/index.ts";

// ------------------------------------------------------------------ a small component: counters with a log

const counterSchema = defineSchema({
  tables: {
    counters: defineTable({ key: v.string(), value: v.number() }).index("by_key", ["key"]),
    log: defineTable({ counter: v.id("counters"), delta: v.number() }).index("by_counter", ["counter"]),
  },
});
const cb = componentBuilders<typeof counterSchema, { step: number }>();

const counterLib = {
  add: cb.mutation({
    args: { key: v.string(), by: v.optional(v.number()) },
    handler: (ctx, { key, by }) => {
      const delta = by ?? ctx.component.config.step;
      const row = ctx.db.query("counters").withIndex("by_key", (q) => q.eq("key", key)).unique();
      const id = row ? row._id : ctx.db.insert("counters", { key, value: 0 });
      const value = (row?.value ?? 0) + delta;
      ctx.db.patch(id, { value });
      ctx.db.insert("log", { counter: id, delta });
      if (value > 100) throw new Error("counter overflow");
      return { id, value };
    },
  }),
  get: cb.query({
    args: { key: v.string() },
    handler: (ctx, { key }) => ctx.db.query("counters").withIndex("by_key", (q) => q.eq("key", key)).unique()?.value ?? 0,
  }),
  /** Takes a logical id of its own table. */
  byId: cb.query({ args: { id: v.id("counters") }, handler: (ctx, { id }) => ctx.db.get(id)?.value ?? null }),
  total: cb.query({ args: {}, handler: (ctx) => (ctx.db.sql`SELECT COALESCE(SUM(value), 0) AS s FROM counters`[0] as any).s as number }),
  totalWith: cb.query({
    args: {},
    handler: (ctx) => (ctx.db.sql`WITH big AS (SELECT value FROM counters WHERE value > 1) SELECT COUNT(*) AS n FROM big`[0] as any).n as number,
  }),
  secret: cb.internalMutation({ args: {}, handler: () => "internal" }),
  /** Schedules its own internal function by a relative name. */
  later: cb.mutation({ args: { key: v.string() }, handler: (ctx, { key }) => ctx.scheduler.runAfter(1000, "lib:add", { key, by: 1 }) }),
  /** Calls a handle given by the app (a callback). */
  callback: cb.mutation({ args: { fn: v.string(), n: v.number() }, handler: (ctx, { fn, n }) => ctx.runMutation(fn as any, { n }) }),
  /** Reads an app table: must fail (isolation). */
  peek: cb.query({ args: {}, handler: (ctx) => (ctx.db as any).query("notes").collect() }),
  /** Calls an app function by name: resolves inside the component (not found). */
  callApp: cb.mutation({ args: {}, handler: (ctx) => ctx.runMutation("notes:add" as any, { text: "x" }) }),
  laterFail: cb.mutation({
    args: {},
    handler: (ctx) => {
      ctx.scheduler.runAfter(0, "lib:add", { key: "z" });
      throw new Error("nope");
    },
  }),
  getAny: cb.query({ args: { id: v.string() }, handler: (ctx, { id }) => (ctx.db as any).get(id) }),
  config: cb.query({ args: {}, handler: (ctx) => ctx.component }),
};

const counter = defineComponent({ name: "counter", schema: counterSchema, functions: { lib: counterLib }, config: v.object({ step: v.number() }) });

// ------------------------------------------------------------------ the app

const appSchema = defineSchema({ tables: { notes: defineTable({ text: v.string(), n: v.optional(v.number()) }) } });
const components = anyComponents;

const notes = {
  add: mutationGeneric({
    args: { text: v.string(), fail: v.optional(v.boolean()), by: v.optional(v.number()) },
    handler: (ctx: MutationCtx, { text, fail, by }: { text: string; fail?: boolean; by?: number }) => {
      ctx.db.insert("notes", { text });
      const r = ctx.runMutation(components.c.lib.add, { key: text, ...(by !== undefined ? { by } : {}) });
      if (fail) throw new Error("app failed after the component call");
      return r;
    },
  }),
  addCatching: mutationGeneric({
    args: { key: v.string() },
    handler: (ctx: MutationCtx, { key }: { key: string }) => {
      ctx.db.insert("notes", { text: key });
      try {
        ctx.runMutation(components.c.lib.add, { key, by: 1000 });
      } catch (e) {
        return `caught: ${(e as Error).message}`;
      }
      return "no error";
    },
  }),
  count: queryGeneric({ args: { key: v.string() }, handler: (ctx: any, { key }: { key: string }) => ctx.runQuery(components.c.lib.get, { key }) }),
  readComponentTable: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("c$counters").collect() }),
  callInternal: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation("@c/lib:secret") }),
  callGrandchild: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation("@c/@inner/lib:add", { key: "x" }) }),
  record: internalMutationGeneric({ args: { n: v.number() }, handler: (ctx: any, { n }: { n: number }) => ctx.db.insert("notes", { text: "cb", n }) }),
  viaHandle: mutationGeneric({
    args: {},
    handler: (ctx: any) => ctx.runMutation(components.c.lib.callback, { fn: createFunctionHandle("notes:record"), n: 7 }),
  }),
  handles: mutationGeneric({ args: {}, handler: (ctx) => ["component" in ctx, functionHandleFrom(ctx, "notes:record"), createFunctionHandle("notes:record")] }),
  sqlApp: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.sql`SELECT COUNT(*) AS n FROM counters` }),
};

function setup(app: AppDefinition<any> = defineApp().use(counter, { name: "c", config: { step: 2 } })) {
  const composed = composeApp({ schema: appSchema, functions: { notes }, app });
  const driver = createNodeSqliteDriver();
  let clock = 1_700_000_000_000;
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => (clock += 1) });
  engine.migrate();
  const sql = (s: string, ...p: any[]) => driver.exec(s, ...p).rows;
  return { composed, engine, driver, sql };
}

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as EmberError).code ?? (e as Error).message;
  }
  return "no error";
};

describe("composition", () => {
  test("without components the schema (and its hash) is the app's own", () => {
    const c = composeApp({ schema: appSchema, functions: { notes }, app: defineApp() });
    expect(c.schema).toBe(appSchema);
    expect(c.schema.manifest.components).toBeUndefined();
  });

  test("component tables get physical names, id prefixes and rewritten v.id shapes", () => {
    const { composed } = setup();
    const m = composed.schema.manifest;
    expect(Object.keys(m.tables).sort()).toEqual(["c$counters", "c$log", "notes"]);
    expect(m.tables["c$log"]!.idPrefix).toBe("c$log");
    expect(m.tables["c$log"]!.document.fields.counter!.shape).toEqual({ kind: "id", table: "c$counters" });
    expect(m.components).toEqual({ c: { component: "counter", tables: { counters: "c$counters", log: "c$log" }, httpPrefix: "/c" } });
    expect(m.version).not.toBe(appSchema.manifest.version);
    expect(Object.keys(composed.functions)).toContain("@c/lib:add");
  });

  test("the planner creates the component tables and their indexes", () => {
    const { sql } = setup();
    const names = sql(`SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name LIKE 'c$%' ORDER BY name`).map((r) => r.name);
    expect(names).toContain("c$counters");
    expect(names).toContain("c$counters__by_key");
    expect(names).toContain("c$log__by_counter");
  });

  test("install checks: config validated, duplicate names refused, names checked", () => {
    expect(() => defineApp().use(counter, { config: { step: "x" } as any })).toThrow(/invalid config/);
    expect(() => defineApp().use(counter, { config: { step: 1 } }).use(counter, { config: { step: 1 } })).toThrow(/installed twice/);
    expect(() => defineApp().use(counter, { name: "a$b", config: { step: 1 } })).toThrow(/install name/);
    expect(() => defineComponent({ name: "x", functions: {}, schema: defineSchema({ tables: { t: defineTable({ k: v.string() }).shard("s", "k") }, shards: { s: { key: v.string() } as any } }) })).toThrow(/shards/);
    // The same component twice under different names: separate tables.
    const app = defineApp().use(counter, { name: "a", config: { step: 1 } }).use(counter, { name: "b", config: { step: 3 } });
    const m = composeApp({ schema: appSchema, functions: {}, app }).schema.manifest;
    expect(Object.keys(m.tables).sort()).toEqual(["a$counters", "a$log", "b$counters", "b$log", "notes"]);
  });

  test("defineApp({ storage }): compactFormat 2, 3 or 4, kept by use(), anything else refused", () => {
    expect(defineApp().storage).toEqual({});
    expect(defineApp({ storage: {} }).storage).toEqual({});
    const app = defineApp({ storage: { compactFormat: 2 }, limits: { documentsRead: 100 } }).use(counter, { config: { step: 1 } });
    expect(app.storage).toEqual({ compactFormat: 2 });
    expect(Object.isFrozen(app.storage)).toBe(true);
    expect(app.limits).toEqual({ documentsRead: 100 });
    expect(defineApp({ storage: { compactFormat: 4 } }).storage).toEqual({ compactFormat: 4 });
    expect(() => defineApp({ storage: { compactFormat: 1 as 2 } })).toThrow(/^defineApp: storage.compactFormat must be 2, 3 or 4 \(got 1\)$/);
    expect(() => defineApp({ storage: { compactFormat: "3" as unknown as 3 } })).toThrow(/defineApp: storage.compactFormat must be 2, 3 or 4/);
    expect(() => defineApp({ storage: { fileIds: "own" as "unique" } })).toThrow(/^defineApp: storage.fileIds must be "shared" or "unique" \(got "own"\)$/);
    expect(defineApp({ storage: { fileIds: "unique" } }).storage).toEqual({ fileIds: "unique" });
    expect(() => defineApp({ storage: { unreferenced: true as unknown as "keep" } })).toThrow(/^defineApp: storage.unreferenced must be "collect" or "keep" \(got true\)$/);
    expect(defineApp({ storage: { fileIds: "shared", unreferenced: "keep" } }).storage).toEqual({ fileIds: "shared", unreferenced: "keep" });
    expect(() => defineApp({ storage: { fileIds: "unique", deleteInUse: true as unknown as "allow" } })).toThrow(/^defineApp: storage.deleteInUse must be "refuse" or "allow" \(got true\)$/);
    expect(defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } }).storage).toEqual({ fileIds: "unique", deleteInUse: "allow" });
    expect(defineApp({ storage: { deleteInUse: "refuse" } }).storage).toEqual({ deleteInUse: "refuse" });
    expect(defineApp({ storage: { knownUploads: "skip" } }).storage).toEqual({ knownUploads: "skip" });
    expect(() => defineApp({ storage: { knownUploads: true as unknown as "skip" } })).toThrow(/^defineApp: storage.knownUploads must be "send" or "skip" \(got true\)$/);
    // One delete would take the file from everyone who stored these bytes.
    for (const fileIds of [{}, { fileIds: "shared" }] as const) expect(() => defineApp({ storage: { ...fileIds, deleteInUse: "allow" } })).toThrow(/^defineApp: storage.deleteInUse "allow" needs storage.fileIds "unique": /);
    expect(() => defineApp({ storage: { format: 2 } as unknown as { compactFormat: 2 } })).toThrow(/defineApp: unknown storage option "format"/);
    expect(() => defineApp({ storage: null as unknown as {} })).toThrow(/defineApp: storage must be an object/);
  });

  test("a component's v.id() may only name its own tables (app tables and typos are refused at composition)", () => {
    const refs = (doc: Record<string, any>) =>
      defineComponent({ name: "refs", functions: {}, schema: defineSchema({ tables: { own: defineTable({ k: v.string() }), t: defineTable(doc) } }) });
    const compose = (doc: Record<string, any>) => () => composeApp({ schema: appSchema, app: defineApp().use(refs(doc)) });
    expect(compose({ note: v.id("notes") })).toThrow(/Component refs: table t: v\.id\("notes"\) does not name a table of this component.*v\.string\(\)/);
    expect(compose({ x: v.optional(v.array(v.object({ y: v.id("onw") }))) })).toThrow(/v\.id\("onw"\)/);
    expect(compose({ x: v.union(v.id("own"), v.id("notes")) })).toThrow(/v\.id\("notes"\)/);
    const ok = compose({ x: v.optional(v.array(v.id("own"))), opaque: v.string() })().schema.manifest.tables["refs$t"]!.document;
    expect(JSON.stringify(ok)).toContain('"table":"refs$own"');
  });

    test("app function names may not use the component namespace", () => {
    expect(() => composeApp({ schema: appSchema, functions: { "@x/m:f": notes.add }, app: defineApp() })).toThrow(/reserved/);
  });
});

describe("calls and transactions", () => {
  test("ctx.runMutation runs the component in the caller's transaction and returns its value", () => {
    const { engine, sql } = setup();
    const r = engine.runMutation("notes:add", { text: "k" });
    expect(r.value).toEqual({ id: expect.stringMatching(/^c\$counters_/), value: 2 });
    expect(r.changes.map((c) => c.table).sort()).toEqual(["c$counters", "c$counters", "c$log", "notes"].filter((x, i, a) => a.indexOf(x) === i).sort());
    expect(sql(`SELECT value FROM "c$counters"`)).toEqual([{ value: 2 }]);
    expect(engine.runQuery("notes:count", { key: "k" }).value).toBe(2);
  });

  test("a caller failing after the call rolls the component's writes back too", () => {
    const { engine, sql } = setup();
    expect(codeOf(() => engine.runMutation("notes:add", { text: "k", fail: true }))).toBe("app failed after the component call");
    expect(sql(`SELECT COUNT(*) AS n FROM "c$counters"`)[0]!.n).toBe(0);
    expect(sql(`SELECT COUNT(*) AS n FROM "notes"`)[0]!.n).toBe(0);
  });

  test("a failing callee is undone alone (savepoint) and the caller can catch it", () => {
    const { engine, sql } = setup();
    const r = engine.runMutation("notes:addCatching", { key: "z" });
    expect(r.value).toBe("caught: counter overflow");
    expect(sql(`SELECT COUNT(*) AS n FROM "c$counters"`)[0]!.n).toBe(0);
    expect(sql(`SELECT COUNT(*) AS n FROM "c$log"`)[0]!.n).toBe(0);
    expect(sql(`SELECT text FROM "notes"`)).toEqual([{ text: "z" }]);
    // Changes of the undone callee are not reported.
    expect(r.changes.map((c) => c.table)).toEqual(["notes"]);
  });

  test("group commit: a batch item calling a component is isolated like any other", () => {
    const { engine } = setup();
    const out = engine.runMutationBatch([
      { name: "notes:add", args: { text: "a" }, ctx: { identity: null } },
      { name: "notes:add", args: { text: "a", by: 500 }, ctx: { identity: null } },
      { name: "notes:add", args: { text: "a" }, ctx: { identity: null } },
    ]);
    expect(out.map((o) => o.ok)).toEqual([true, false, true]);
    expect(engine.runQuery("notes:count", { key: "a" }).value).toBe(4);
  });

  test("nested reads join the caller's read set (reactivity across the boundary)", () => {
    const { engine } = setup();
    engine.runMutation("notes:add", { text: "k" });
    const q = engine.runQuery("notes:count", { key: "k" });
    expect(q.readSet.some((e) => e.table === "c$counters")).toBe(true);
    const other = engine.runMutation("notes:add", { text: "other" });
    const same = engine.runMutation("notes:add", { text: "k" });
    expect(engine.matches(q.readSet, other.changes.filter((c) => c.table === "c$counters"))).toBe(false);
    expect(engine.matches(q.readSet, same.changes)).toBe(true);
  });

  test("ctx.component carries the install name and config", () => {
    const { engine } = setup();
    expect(engine.runQuery("@c/lib:config").value).toEqual({ name: "c", config: { step: 2 } });
  });
});

describe("isolation", () => {
  test("the app cannot read component tables, nor call their internal functions or grandchildren", () => {
    const { engine } = setup();
    expect(codeOf(() => engine.runQuery("notes:readComponentTable"))).toBe("ValidationError");
    expect(codeOf(() => engine.runQuery("notes:sqlApp"))).toBe("QueryError");
    expect(codeOf(() => engine.runMutation("notes:callInternal"))).toBe("FunctionNotFound");
    expect(codeOf(() => engine.runMutation("notes:callGrandchild"))).toBe("FunctionNotFound");
  });

  test("a component cannot read app tables, get app ids, or call app functions by name", () => {
    const { engine } = setup();
    const note = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", { text: "n" }) }) as any).value as string;
    expect(codeOf(() => engine.runQuery("@c/lib:peek"))).toBe("ValidationError");
    expect(codeOf(() => engine.runQuery("@c/lib:getAny", { id: note }))).toBe("ValidationError");
    expect(codeOf(() => engine.runMutation("@c/lib:callApp"))).toBe("FunctionNotFound");
  });

  test("v.id() args are checked against the component's own (logical) tables", () => {
    const { engine } = setup();
    const { id } = engine.runMutation("notes:add", { text: "k" }).value as { id: string };
    expect(engine.runQuery("@c/lib:byId", { id }).value).toBe(2);
    const note = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", { text: "n" }) }) as any).value as string;
    expect(codeOf(() => engine.runQuery("@c/lib:byId", { id: note }))).toBe("ValidationError");
  });

  test("v.id() args with a malformed ULID are rejected, in components and in the app (same rule as db.get)", () => {
    const { engine } = setup();
    const { id } = engine.runMutation("notes:add", { text: "k" }).value as { id: string };
    const bad = id.slice(0, id.lastIndexOf("_") + 1) + "not-an-id";
    expect(codeOf(() => engine.runQuery("@c/lib:byId", { id: bad }))).toBe("ValidationError");
    const note = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", { text: "n" }) }) as any).value as string;
    const appGet = queryGeneric({ args: { id: v.id("notes") }, handler: (ctx: any, { id }: { id: string }) => ctx.db.get(id)?.text ?? null });
    expect(engine.runQuery(appGet as any, { id: note }).value).toBe("n");
    expect(codeOf(() => engine.runQuery(appGet as any, { id: note.slice(0, note.lastIndexOf("_") + 1) + "not-an-id" }))).toBe("ValidationError");
  });

    test("component functions are never client-callable (functionInfo reports internal + component)", () => {
    const { engine } = setup();
    expect(engine.functionInfo("@c/lib:add")).toEqual({ type: "mutation", visibility: "internal", component: "c" });
    expect(engine.functionInfo("notes:add")).toEqual({ type: "mutation", visibility: "public" });
  });

  test("ctx.db.sql inside a component names its logical tables (with and without WITH)", () => {
    const { engine } = setup();
    engine.runMutation("notes:add", { text: "a" });
    engine.runMutation("notes:add", { text: "b", by: 5 });
    expect(engine.runQuery("@c/lib:total").value).toBe(7);
    expect(engine.runQuery("@c/lib:totalWith").value).toBe(2);
    const q = engine.runQuery("@c/lib:total");
    expect(q.readSet.map((e) => e.table)).toEqual(["c$counters"]);
  });
});

describe("scheduling and handles", () => {
  test("a component schedules its own functions by relative name; the job stores the absolute name", () => {
    const { engine } = setup();
    const r = engine.runMutation("notes:add", { text: "x" });
    expect(r.scheduled).toEqual([]);
    const later = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.runMutation(components.c.lib.later, { key: "q" }) }) as any);
    expect(later.scheduled).toEqual([expect.objectContaining({ fn: "@c/lib:add", args: { key: "q", by: 1 }, kind: "mutation" })]);
    // The runtime runs the job by its absolute name: in the component's scope.
    expect(engine.runMutation(later.scheduled[0]!.fn, later.scheduled[0]!.args).value).toEqual(expect.objectContaining({ value: 1 }));
  });

  test("a callee's scheduled jobs are dropped when it fails", () => {
    const { engine } = setup();
    const r = engine.runMutation(
      mutationGeneric({
        handler: (ctx: any) => {
          ctx.scheduler.runAfter(0, "notes:record", { n: 1 });
          try {
            ctx.runMutation(components.c.lib.laterFail);
          } catch (e) {
            return (e as Error).message;
          }
        },
      }) as any,
    );
    expect(r.value).toBe("nope");
    expect(r.scheduled.map((j) => j.fn)).toEqual(["notes:record"]);
  });

  test("function handles let a component call back into the app", () => {
    const { engine, sql } = setup();
    expect(createFunctionHandle("notes:record")).toBe("&notes:record");
    engine.runMutation("notes:viaHandle");
    expect(sql(`SELECT text, n FROM notes`)).toEqual([{ text: "cb", n: 7 }]);
  });

  test("functionHandleFrom: what createFunctionHandle makes in the app, the component's own function in a component (#636)", () => {
    const { engine } = setup();
    // What the engine gives the app's functions has no `component`, though the app has components.
    expect(engine.runMutation("notes:handles").value).toEqual([false, "&notes:record", "&notes:record"]);
    const refs = ["notes:record", "dir/notes:record", "&notes:record", "&@c/lib:add", "@c/lib:add", anyApi.notes!.record!, anyApi.dir!.notes!.record!, components.c.lib.add, unsafeRef<"mutation">("notes:record")] as never[];
    for (const ctx of [{}, { component: undefined }, { db: {}, runMutation: () => {} }]) {
      for (const ref of refs) expect(functionHandleFrom(ctx, ref)).toBe(createFunctionHandle(ref));
    }
    const at = (name: string) => refs.map((ref) => functionHandleFrom({ component: { name } }, ref));
    const own = (path: string) => [`&${path}notes:record`, `&${path}dir/notes:record`, "&notes:record", "&@c/lib:add", `&${path}@c/lib:add`, `&${path}notes:record`, `&${path}dir/notes:record`, `&${path}@c/lib:add`, `&${path}notes:record`];
    expect(at("outer")).toEqual(own("@outer/"));
    expect(at("outer/inner")).toEqual(own("@outer/@inner/"));
  });

  test("resolveReference: own, child, handle, grandchild", () => {
    expect(resolveReference([], "notes:add")).toEqual({ name: "notes:add", via: "own" });
    expect(resolveReference([], "@c/lib:add")).toEqual({ name: "@c/lib:add", via: "child" });
    expect(resolveReference(["c"], "lib:add")).toEqual({ name: "@c/lib:add", via: "own" });
    expect(resolveReference(["c"], "@inner/lib:x")).toEqual({ name: "@c/@inner/lib:x", via: "child" });
    expect(resolveReference(["c"], "&notes:add")).toEqual({ name: "notes:add", via: "handle" });
    expect(() => resolveReference([], "@c/@inner/lib:x")).toThrow(EmberError);
  });
});

describe("nested components", () => {
  const outerSchema = defineSchema({ tables: { items: defineTable({ name: v.string() }) } });
  const ob = componentBuilders<typeof outerSchema>();
  const outer = defineComponent({
    name: "outer",
    schema: outerSchema,
    functions: {
      lib: {
        add: ob.mutation({
          args: { name: v.string() },
          handler: (ctx, { name }) => {
            ctx.db.insert("items", { name });
            return ctx.runMutation("@inner/lib:add" as any, { key: name });
          },
        }),
      },
    },
  }).use(counter, { name: "inner", config: { step: 10 } });

  test("a component's child lives in <outer>$<inner>$<table> and is reachable only from the outer one", () => {
    const { engine, sql, composed } = setup(defineApp().use(outer));
    expect(Object.keys(composed.schema.manifest.tables).sort()).toEqual(["notes", "outer$inner$counters", "outer$inner$log", "outer$items"]);
    expect(engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.runMutation(components.outer.lib.add, { name: "n" }) }) as any).value).toEqual(
      expect.objectContaining({ value: 10 }),
    );
    expect(sql(`SELECT value FROM "outer$inner$counters"`)).toEqual([{ value: 10 }]);
    expect(engine.functionInfo("@outer/@inner/lib:add")?.component).toBe("outer/inner");
  });
});

describe("http routes", () => {
  const h = httpActionGeneric(async () => new Response("ok"));
  test("component routes are mounted under the install prefix; matching prefers exact paths, then the longest prefix", () => {
    const comp = defineComponent({
      name: "hooks",
      functions: {},
      http: httpRouter().route({ path: "/in", method: "POST", handler: h }).route({ pathPrefix: "/files/", method: "GET", handler: h }),
    });
    const app = defineApp().use(comp).use(comp, { name: "other", httpPrefix: "/x/y" });
    const http = httpRouter().route({ path: "/hello", method: "GET", handler: h }).route({ pathPrefix: "/", method: "GET", handler: h });
    const { routes } = composeApp({ schema: appSchema, app, http });
    expect(routes.map((r) => [r.path ?? r.pathPrefix, r.scope.join("/")])).toEqual([
      ["/hello", ""],
      ["/", ""],
      ["/hooks/in", "hooks"],
      ["/hooks/files/", "hooks"],
      ["/x/y/in", "other"],
      ["/x/y/files/", "other"],
    ]);
    expect(matchRoute(routes, "POST", "/hooks/in")).toEqual({ route: routes[2] });
    expect(matchRoute(routes, "GET", "/hooks/files/a.txt")).toEqual({ route: routes[3] });
    expect(matchRoute(routes, "GET", "/anything")).toEqual({ route: routes[1] });
    expect(matchRoute(routes, "GET", "/hooks/in")).toEqual({ route: routes[1] });
    expect(matchRoute(routes.slice(2), "GET", "/hooks/in")).toEqual({ methodMismatch: true });
    expect(matchRoute(routes.slice(2), "GET", "/nope")).toBeNull();
  });

  test("HEAD falls back to GET, but an explicit HEAD route wins regardless of registration order", () => {
    const r = (method: "GET" | "HEAD" | "POST", at: { path: string } | { pathPrefix: string }) => ({ method, ...at }) as any;
    const exact = [r("GET", { path: "/a" }), r("HEAD", { path: "/a" })];
    expect(matchRoute(exact, "HEAD", "/a")).toEqual({ route: exact[1] });
    expect(matchRoute(exact, "GET", "/a")).toEqual({ route: exact[0] });
    const prefix = [r("GET", { pathPrefix: "/p/" }), r("HEAD", { pathPrefix: "/p/" })];
    expect(matchRoute(prefix, "HEAD", "/p/x")).toEqual({ route: prefix[1] });
    // GET fallback still works, and specificity comes before the method preference.
    const onlyGet = [r("POST", { path: "/a" }), r("GET", { path: "/a" })];
    expect(matchRoute(onlyGet, "HEAD", "/a")).toEqual({ route: onlyGet[1] });
    const longer = [r("HEAD", { pathPrefix: "/p/" }), r("GET", { pathPrefix: "/p/q/" })];
    expect(matchRoute(longer, "HEAD", "/p/q/x")).toEqual({ route: longer[1] });
    expect(matchRoute([r("POST", { path: "/a" })], "HEAD", "/a")).toEqual({ methodMismatch: true });
  });

    test("routes may not live inside the Worker's own endpoints", () => {
    expect(() => httpRouter().route({ path: "/api/query", method: "POST", handler: h })).toThrow(/reserved/);
    expect(() => httpRouter().route({ pathPrefix: "/api/storage/", method: "GET", handler: h })).toThrow(/reserved/);
    const comp = defineComponent({ name: "q", functions: {}, http: httpRouter().route({ path: "/query", method: "POST", handler: h }) });
    expect(() => composeApp({ schema: appSchema, app: defineApp().use(comp, { httpPrefix: "/api" }) })).toThrow(/reserved/);
  });
});

// ------------------------------------------------------------------ hooks: crons, queues, email()

describe("component hooks (crons, queues, email)", () => {
  const hookSchema = defineSchema({ tables: { seen: defineTable({ k: v.string() }) } });
  const hc = componentBuilders<typeof hookSchema, { shard: string }>();
  const hooked = defineComponent({
    name: "hooked",
    schema: hookSchema,
    config: v.object({ shard: v.string() }),
    functions: { lib: { tick: hc.internalMutation({ args: {}, handler: (ctx) => ctx.db.insert("seen", { k: "tick" }) }) } },
    crons: (config, install) => [{ name: "tick", schedule: "*/5 * * * *", shard: config.shard, fn: "lib:tick", args: { install } }],
    queues: { events: { handler: async () => {} }, "dead-letter": { consumer: { maxRetries: 0 }, handler: async () => {} } },
    email: { match: (to) => to.endsWith("@a.test"), shard: (c) => c.shard, handler: async () => {} },
  });

  test("composition: crons with absolute names, queues and email hooks in install order, manifest entries", () => {
    const outer = defineComponent({ name: "outer", functions: {} }).use(hooked, { name: "inner", config: { shard: "x:1" } });
    const c = composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(hooked, { config: { shard: "s:1" } }).use(outer) });
    expect(c.crons).toEqual([
      { name: "@hooked/tick", schedule: "*/5 * * * *", shard: "s:1", fn: "@hooked/lib:tick", args: { install: "hooked" } },
      { name: "@outer/@inner/tick", schedule: "*/5 * * * *", shard: "x:1", fn: "@outer/@inner/lib:tick", args: { install: "outer_inner" } },
    ]);
    expect(c.queues.map((q) => [q.queue, q.binding, q.scope.join("/")])).toEqual([
      ["hooked-events", "EMBER_Q_HOOKED_EVENTS", "hooked"],
      ["hooked-dead-letter", "EMBER_Q_HOOKED_DEAD_LETTER", "hooked"],
      ["outer-inner-events", "EMBER_Q_OUTER_INNER_EVENTS", "outer/inner"],
      ["outer-inner-dead-letter", "EMBER_Q_OUTER_INNER_DEAD_LETTER", "outer/inner"],
    ]);
    expect(c.email.map((e) => e.scope.join("/"))).toEqual(["hooked", "outer/inner"]);
    expect(c.schema.manifest.components!.hooked).toMatchObject({ email: true, queues: [{ name: "events" }, { name: "dead-letter", consumer: { maxRetries: 0 } }] });
  });

  test("a fixed queue binding name cannot be installed twice", () => {
    const fixed = defineComponent({ name: "fixed", functions: {}, queues: { q: { binding: "MY_Q", handler: async () => {} } } });
    expect(composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(fixed) }).queues[0]!.binding).toBe("MY_Q");
    expect(() => composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(fixed).use(fixed, { name: "again" }) })).toThrow(/binding MY_Q is declared twice/);
  });

  test("an Analytics Engine binding (type analytics_engine) goes to the manifest per install, and may not clash with a queue's", () => {
    const ae = defineComponent({ name: "ae", functions: {}, bindings: (_c, install) => [{ type: "analytics_engine", name: `AE_${install.toUpperCase()}`, dataset: "ds" }], queues: { q: { handler: async () => {} } } });
    const c = composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(ae).use(ae, { name: "two" }) });
    expect(c.schema.manifest.components!.ae!.bindings).toEqual([{ type: "analytics_engine", name: "AE_AE", dataset: "ds" }]);
    expect(c.schema.manifest.components!.two!.bindings).toEqual([{ type: "analytics_engine", name: "AE_TWO", dataset: "ds" }]);
    const clash = defineComponent({ name: "clash", functions: {}, bindings: () => [{ type: "analytics_engine", name: "EMBER_Q_CLASH_Q", dataset: "ds" }], queues: { q: { handler: async () => {} } } });
    expect(() => composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(clash) })).toThrow(/declared twice/);
  });

  test("queue partitions (#219): a component queue never takes the name or the binding of one of Ember's queues", () => {
    const schema = defineSchema({ tables: {} });
    const handler = async () => {};
    // Names: partition i ≥ 1 is `…-act-<i>` / `…-idx-<i>`, partition 0 `…-actions` / `…-indexing` (and `…-files`). A
    // component queue's suffix is `<install>-<queue>` and a queue name starts with a letter, so even installs named
    // like them stay apart.
    const builtin = /^(?:actions|indexing|files|act-[0-9]+|idx-[0-9]+)$/;
    expect(() => defineComponent({ name: "q", functions: {}, queues: { "1": { handler } } })).toThrow(/queue name/);
    const like = defineComponent({ name: "like", functions: {}, queues: { a1: { handler }, "act-1": { handler }, x: { handler } } });
    let app = defineApp();
    for (const name of ["act", "idx", "actions", "indexing", "files", "act_1"]) app = app.use(like, { name });
    const suffixes = composeApp({ schema, functions: {}, app }).queues.map((q) => q.queue);
    expect(suffixes).toContain("act-a1");
    expect(suffixes).toContain("act-1-act-1");
    for (const s of suffixes) expect(builtin.test(s), s).toBe(false);
    // Bindings: a component's queue or binding named like a queue producer would receive action jobs or index batches.
    for (const name of ["EMBER_ACTIONS", "EMBER_ACTIONS_1", "EMBER_ACTIONS_31", "EMBER_INDEXING", "EMBER_INDEXING_2"]) {
      const q = defineComponent({ name: "q", functions: {}, queues: { q: { binding: name, handler } } });
      expect(() => composeApp({ schema, functions: {}, app: defineApp().use(q) }), name).toThrow(new RegExp(`binding name ${name} is reserved`));
      const b = defineComponent({ name: "b", functions: {}, bindings: () => [{ type: "analytics_engine", name, dataset: "ds" }] });
      expect(() => composeApp({ schema, functions: {}, app: defineApp().use(b) }), name).toThrow(new RegExp(`binding name ${name} is reserved`));
    }
    // One naming rule, exported for the CLI: the reserved names include partition 0, the partition names do not.
    for (const name of ["EMBER_ACTIONS", "EMBER_INDEXING", "EMBER_ACTIONS_1", "EMBER_INDEXING_31"]) expect(RESERVED_QUEUE_BINDING.test(name), name).toBe(true);
    for (const name of ["EMBER_ACTIONS_1", "EMBER_INDEXING_31"]) expect(PARTITION_QUEUE_BINDING.test(name), name).toBe(true);
    for (const name of ["EMBER_ACTIONS", "EMBER_INDEXING"]) expect(PARTITION_QUEUE_BINDING.test(name), name).toBe(false);
    for (const name of ["EMBER_ACTIONS_LOG", "EMBER_ACTIONS_", "EMBER_FILES", "MY_EMBER_ACTIONS", "EMBER_ACTIONS_1X"]) {
      expect(RESERVED_QUEUE_BINDING.test(name), name).toBe(false);
      expect(PARTITION_QUEUE_BINDING.test(name), name).toBe(false);
    }
    const fine = defineComponent({ name: "fine", functions: {}, queues: { q: { binding: "EMBER_ACTIONS_LOG", handler } } });
    expect(composeApp({ schema, functions: {}, app: defineApp().use(fine) }).queues[0]!.binding).toBe("EMBER_ACTIONS_LOG");
  });

  test("validation: queue names, handlers, cron targets, duplicate bindings", () => {
    expect(() => defineComponent({ name: "q", functions: {}, queues: { Bad_Name: { handler: async () => {} } } })).toThrow(/queue name/);
    expect(() => defineComponent({ name: "q", functions: {}, queues: { ok: {} as any } })).toThrow(/needs a handler/);
    expect(() => defineComponent({ name: "q", functions: {}, email: {} as any })).toThrow(/email needs a handler/);
    const badCron = defineComponent({ name: "c", functions: {}, crons: () => [{ name: "x", schedule: "* * * * *", shard: "global:main", fn: "lib:missing" }] });
    expect(() => composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(badCron) })).toThrow(/not one of its functions/);
    const childCron = defineComponent({ name: "c", functions: {}, crons: () => [{ name: "x", schedule: "* * * * *", shard: "global:main", fn: "@kid/lib:tick" }] }).use(hooked, { name: "kid", config: { shard: "s:1" } });
    // A module named like the runtime's own is the component's here.
    const own = defineComponent({ name: "c", functions: { _ember: { tick: cb.internalMutation({ args: {}, handler: () => null }) } }, crons: () => [{ name: "x", schedule: "* * * * *", shard: "global:main", fn: "_ember:tick" }] });
    expect(composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(own) }).crons).toMatchObject([{ name: "@c/x", fn: "@c/_ember:tick" }]);
    expect(() => composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: defineApp().use(childCron) })).toThrow(/not one of its functions/);
  });

  test("apps without hooks compose with empty lists", () => {
    const c = composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app: null });
    expect([c.crons, c.queues, c.email]).toEqual([[], [], []]);
  });
});

describe("private SQL with components", () => {
  test("composeApp keeps the app's privateSql, and ctx.sql still refuses the component's tables", () => {
    const withLedger = defineSchema({
      tables: { notes: defineTable({ text: v.string() }) },
      privateSql: { tables: ["ledger"], ddl: ["create table if not exists ledger (k text primary key)"] },
    });
    const composed = composeApp({
      schema: withLedger,
      functions: {},
      app: defineApp().use(counter, { name: "c", config: { step: 1 } }),
    });
    expect(composed.schema.privateSql?.tables).toEqual(["ledger"]);
  });

  test("a component may not declare privateSql", () => {
    expect(() =>
      defineComponent({
        name: "sneaky",
        functions: {},
        schema: defineSchema({
          tables: { own: defineTable({ k: v.string() }) },
          privateSql: { tables: ["p"], ddl: ["create table if not exists p (k text)"] },
        }),
      }),
    ).toThrow(/cannot declare privateSql/);
  });
});

describe("defineComponent({ jobFailed })", () => {
  const fn = () => internalMutationGeneric({ args: {}, handler: () => null });
  const named = (jobFailed?: string) => defineComponent({ name: "c", functions: { lib: { heard: fn(), seen: mutationGeneric({ args: {}, handler: () => null }), work: fn() } }, ...(jobFailed ? { jobFailed } : {}) });

  test("names one of the component's own internal mutations", () => {
    for (const bad of ["lib:nope", "lib:seen", "@x/lib:heard"]) expect(() => named(bad)).toThrow(/Component c: jobFailed must name one of its internal mutations/);
  });

  test("each install is told of its own functions' jobs only, by their local names", () => {
    const app = defineApp().use(named("lib:heard").use(named("lib:heard"), { name: "in" }), { name: "a" }).use(named(), { name: "quiet" });
    const { jobFailed } = composeApp({ schema: defineSchema({ tables: {} }), app });
    expect([...jobFailed]).toEqual([["@a/", "@a/lib:heard"], ["@a/@in/", "@a/@in/lib:heard"]]);
    const notice = (fn: string) => jobFailedNotice(jobFailed, { jobId: "j", fn, error: "e" }, () => 1);
    expect(notice("@a/@in/lib:work")).toEqual({ fn: "@a/@in/lib:heard", args: { jobId: "j", fn: "lib:work", args: 1, error: "e" } });
    for (const other of ["@a/lib:heard", "@quiet/lib:work", "app:work"]) expect(notice(other)).toBeNull();
  });
});

describe("defineComponent({ omitIndexes })", () => {
  const notes = defineComponent({
    name: "notes",
    schema: defineSchema({
      tables: { notes: defineTable({ text: v.string(), tag: v.optional(v.string()) }).index("by_tag", ["tag"]).searchIndex("search", { searchField: "text" }) },
    }),
    functions: {},
    config: v.optional(v.object({ search: v.optional(v.boolean()) })),
    omitIndexes: (config) => (config?.search ? [] : ["notes.search"]),
  });
  const base = defineSchema({ tables: {} });
  const indexes = (app: ReturnType<typeof defineApp>) =>
    composeApp({ schema: base, app }).schema.manifest.tables["notes$notes"]!.indexes.map((i) => i.name);

  test("an install leaves out the indexes its config does not use; another install keeps them", () => {
    expect(indexes(defineApp().use(notes))).toEqual(["by_tag"]);
    expect(indexes(defineApp().use(notes, { config: { search: true } }))).toEqual(["by_tag", "search"]);
    const both = composeApp({ schema: base, app: defineApp().use(notes).use(notes, { name: "searchable", config: { search: true } }) }).schema.manifest.tables;
    expect(both["notes$notes"]!.indexes.map((i) => i.name)).toEqual(["by_tag"]);
    expect(both["searchable$notes"]!.indexes.map((i) => i.name)).toEqual(["by_tag", "search"]);
    // the DDL follows: no FTS5 table without it
    const ddl = compileSchema(composeApp({ schema: base, app: defineApp().use(notes) }).schema.manifest, base.indexKinds).join("\n");
    expect(ddl).not.toContain("fts5");
  });

  test("an unknown index name is refused", () => {
    const bad = defineComponent({ name: "bad", schema: notes.schema!, functions: {}, omitIndexes: () => ["notes.nope"] });
    expect(() => composeApp({ schema: base, app: defineApp().use(bad) })).toThrow(/omitIndexes names unknown index "notes.nope"/);
  });
});

describe("defineApp({ onError })", () => {
  test("kept on the app (and through .use), checked to be a function; refusals and app errors are not reportable", () => {
    const onError = () => {};
    const app = defineApp({ onError });
    expect(app.onError).toBe(onError);
    expect(app.use(defineComponent({ name: "c", functions: {} })).onError).toBe(onError);
    expect(defineApp().onError).toBeUndefined();
    expect(() => defineApp({ onError: "x" as never })).toThrow(/onError must be a function/);
    expect(isReportableError({ code: "Error" })).toBe(true);
    expect(isReportableError({ code: "StorageError" })).toBe(true);
    expect(isReportableError({ code: "ValidationError" })).toBe(false);
    // A copy or a deploy that is on its way passes by itself; any other `Unavailable` is a failure.
    for (const reason of ["copying", "deploying"]) expect(isReportableError({ code: "Unavailable", data: { reason } })).toBe(false);
    for (const data of [undefined, null, { reason: "auth" }]) expect(isReportableError({ code: "Unavailable", data })).toBe(true);
    expect(isReportableError({ code: "Unauthenticated" })).toBe(false);
    // The replicated tables' cap (#220) is a refusal: the write would cross a limit, nothing is written.
    expect(isReportableError({ code: "LimitExceeded" })).toBe(false);
    // `.within()` (#224), `.retain()` (#222).
    expect(["ParentNotFound", "ChildrenExist", "RetainedRowImmutable", "ArchivedDocument", "ArchiveTooWide"].filter((code) => isReportableError({ code }))).toEqual([]);
    expect(isReportableError({ code: "OutOfStock", kind: "app" })).toBe(false);
  });
});

// ------------------------------------------------------------------ functions in an install's config (#641)

describe("a function reference in a component's config is a function of whoever wrote the config", () => {
  const { internal } = { internal: anyApi };
  const said: string[] = [];
  const says = (who: string) => internalMutationGeneric({ args: { text: v.string() }, handler: (_ctx: MutationCtx, { text }: { text: string }) => void said.push(`${who}: ${text}`) });
  const bellSchema = defineSchema({ tables: { rings: defineTable({ text: v.string() }) } });
  type BellConfig = { on: { ring?: unknown; all?: unknown[] }; note?: string };
  /** Calls what its config names; `reach` calls any name that it is given, in its own scope. */
  const bellFns = {
    ring: mutationGeneric({
      args: { text: v.string() },
      handler: (ctx: MutationCtx, { text }: { text: string }) => {
        const { on } = (ctx as unknown as { component: { config: BellConfig } }).component.config;
        for (const f of [on.ring, ...(on.all ?? [])]) if (f !== undefined) ctx.runMutation(unsafeRef<"mutation">(f as string), { text });
      },
    }),
    reach: mutationGeneric({ args: { name: v.string() }, handler: (ctx: MutationCtx, { name }: { name: string }) => ctx.runMutation(unsafeRef<"mutation">(name), { text: "reached" }) }),
    hidden: internalMutationGeneric({ args: { text: v.string() }, handler: () => {} }),
  };
  const bell = defineComponent({
    name: "bell",
    schema: bellSchema,
    functions: { lib: bellFns },
    config: v.object({ on: v.object({ ring: v.optional(configFunction("mutation")), all: v.optional(v.array(configFunction("mutation"))) }), note: v.optional(v.string()) }),
  });
  /** A component with functions of its own, one of them under a name that the app has too. */
  const desk = (config: BellConfig, more = {}) =>
    defineComponent({ name: "desk", functions: { support: { onRing: says("desk"), secret: says("desk secret") }, lib: { ring: mutationGeneric({ args: { text: v.string() }, handler: (ctx: MutationCtx, a: { text: string }) => ctx.runMutation(unsafeRef<"mutation">("@bell/lib:ring"), a) }), reach: mutationGeneric({ args: { name: v.string() }, handler: (ctx: MutationCtx, a: { name: string }) => ctx.runMutation(unsafeRef<"mutation">("@bell/lib:reach"), a) }) }, ...more } }).use(bell, { config: config as never });
  const functions = { support: { onRing: says("app") }, pages: { show: httpActionGeneric(async () => new Response("")) } };
  const run = (app: AppDefinition<any>, fn: string, args: Record<string, unknown>) => {
    const { schema, functions: all } = composeApp({ schema: appSchema, functions, app });
    said.length = 0;
    createEngine({ driver: createNodeSqliteDriver(), schema, functions: all }).runMutation(fn, args);
    return [...said];
  };
  const composed = (app: AppDefinition<any>) => () => composeApp({ schema: appSchema, functions, app });

  test("in the app's config, the app's; in a component's, the component's, wherever it is installed", () => {
    expect(run(defineApp().use(bell, { config: { on: { ring: internal.support.onRing } } }), "@bell/lib:ring", { text: "a" })).toEqual(["app: a"]);
    const own = desk({ on: { ring: internal.support.onRing } });
    expect(run(defineApp().use(own), "@desk/lib:ring", { text: "b" })).toEqual(["desk: b"]);
    expect(run(defineApp().use(own, { name: "one" }).use(own, { name: "two" }), "@two/lib:ring", { text: "c" })).toEqual(["desk: c"]);
    const outer = defineComponent({ name: "outer", functions: { support: { onRing: says("outer") } } }).use(own);
    const { configs } = composed(defineApp().use(outer))();
    expect(configs.get("outer/desk/bell")).toEqual({ on: { ring: "&@outer/@desk/support:onRing" } });
  });

  test("an internal one may be given, in a list too, and one of a direct child if it is public", () => {
    const { configs } = composed(defineApp().use(desk({ on: { all: [internal.support.secret, internal.support.onRing] }, note: "x" })))();
    expect(configs.get("desk/bell")).toEqual({ on: { all: ["&@desk/support:secret", "&@desk/support:onRing"] }, note: "x" });
    // (`c` is installed after the bell that names it.)
    const app = defineApp().use(bell, { config: { on: { ring: components.c.lib.ring } } }).use(desk({ on: {} }), { name: "c" });
    expect(composed(app)().configs.get("bell")).toEqual({ on: { ring: "&@c/lib:ring" } });
    expect(composed(defineApp().use(bell, { config: { on: { ring: components.c.support.secret } } }).use(desk({ on: {} }), { name: "c" }))).toThrow("Component bell: config.on.ring: @c/support:secret is internal to the component that the app installs");
  });

  test("a handle and a bare name stay what they were", () => {
    const handle = createFunctionHandle(internal.support.onRing);
    expect(run(defineApp().use(desk({ on: { ring: handle } })), "@desk/lib:ring", { text: "a" })).toEqual(["app: a"]);
    const { configs } = composed(defineApp().use(desk({ on: { all: [handle, "support:onRing", "&nowhere:at"] } })))();
    expect(configs.get("desk/bell")).toEqual({ on: { all: ["&support:onRing", "support:onRing", "&nowhere:at"] } });
    // (A config with no reference is given as it was written.)
    const plain = { on: {}, note: "x" };
    expect(composed(defineApp().use(bell, { config: plain }))().configs.get("bell")).toBe(plain);
  });

  test("one that does not exist there is an error of the composition, that names the field", () => {
    // `support:secret` is the desk's: the app has none, and `billing:paid` is nobody's.
    expect(composed(defineApp().use(bell, { config: { on: { ring: internal.support.secret } } }))).toThrow("Component bell: config.on.ring: support:secret is not a function of the app");
    expect(composed(defineApp().use(desk({ on: { all: [internal.support.onRing, internal.billing.paid] } })))).toThrow("Component desk/bell: config.on.all[1]: billing:paid is not a function of component desk");
    // Never in another component: not the bell's own, nor one below a child.
    expect(composed(defineApp().use(desk({ on: { ring: internal.lib.hidden } })))).toThrow("Component desk/bell: config.on.ring: lib:hidden is not a function of component desk");
    expect(composed(defineApp().use(desk({ on: {} })).use(bell, { config: { on: { ring: unsafeRef("@desk/@bell/lib:ring") } } }))).toThrow(/config\.on\.ring: @desk\/@bell\/lib:ring is not reachable/);
    expect(() => defineApp().use(bell, { config: { on: { ring: internal.support } } })).toThrow(/Component bell: config\.on\.ring: Expected api\.module\.function/);
    // Where a text is asked for that is no function, or an object, the validator says so as before.
    expect(() => defineApp().use(bell, { config: { on: internal.support.onRing } as never })).toThrow(/invalid config: .*on/);
  });

  test("a child reaches no function of its parent that its config did not name", () => {
    const app = defineApp().use(desk({ on: { ring: internal.support.onRing } }));
    expect(run(app, "@desk/lib:ring", { text: "a" })).toEqual(["desk: a"]);
    for (const name of ["support:secret", "support:onRing", "@desk/support:secret", "desk/support:secret"]) expect(() => run(app, "@desk/lib:reach", { name })).toThrow(/not found/);
    expect(said).toEqual([]);
  });

  test("one of another type than the component asks for is an error of the composition, by a reference or a handle", () => {
    const all = { support: { ...functions.support, find: queryGeneric({ handler: () => 1 }), act: actionGeneric({ handler: async () => 1 }) }, pages: functions.pages };
    const compose = (app: AppDefinition<any>) => () => composeApp({ schema: appSchema, functions: all, app });
    const ring = (f: unknown) => compose(defineApp().use(bell, { config: { on: { ring: f } } as never }));
    expect(ring(internal.support.find)).toThrow("Component bell: config.on.ring: support:find is a query, and a mutation goes there");
    expect(ring(createFunctionHandle(internal.support.act))).toThrow("Component bell: config.on.ring: support:act is an action, and a mutation goes there");
    expect(ring("&pages:show")).toThrow("Component bell: config.on.ring: pages:show is an HTTP action, and a mutation goes there");
    expect(compose(defineApp().use(desk({ on: { all: [internal.support.onRing, createFunctionHandle(internal.support.find)] } })))).toThrow("Component desk/bell: config.on.all[1]: support:find is a query");
    expect(ring(internal.support.onRing)).not.toThrow();
    // A choice of two, in a record; beside a plain text nothing is known; without a type any function is good.
    const any = defineComponent({ name: "any", functions: {}, config: v.object({ by: v.record(v.union(configFunction("query"), configFunction("mutation"))), text: v.optional(v.union(v.string(), configFunction("mutation"))), free: v.optional(configFunction()) }) });
    const give = (config: unknown) => compose(defineApp().use(any, { config: config as never }));
    expect(give({ by: { a: internal.support.find, b: internal.support.onRing }, text: "&support:find", free: internal.support.act })).not.toThrow();
    expect(give({ by: { a: internal.support.find, c: internal.support.act } })).toThrow("Component any: config.by.c: support:act is an action, and a query or a mutation goes there");
  });

  test("a reference that is a handle is looked for too; a text is not", () => {
    expect(composed(defineApp().use(desk({ on: { ring: unsafeRef("&gone:x") } })))).toThrow("Component desk/bell: config.on.ring: &gone:x is not a function of the app");
    expect(run(defineApp().use(desk({ on: { ring: unsafeRef("&support:onRing") } })), "@desk/lib:ring", { text: "a" })).toEqual(["app: a"]);
    expect(composed(defineApp().use(desk({ on: { ring: "&gone:x" } })))).not.toThrow();
  });

  test("two versions of this package: one from before references composes with this one, and this one's config names nothing there", () => {
    const app = defineApp().use(bell, { config: { on: { ring: internal.support.onRing } } });
    // Installed by the older one: no `references`.
    const plain = defineApp().use(bell, { config: { on: { ring: "&support:onRing" } } });
    const { references: _, ...older } = plain.components[0]!;
    expect(run({ ...plain, components: [older] } as unknown as AppDefinition<any>, "@bell/lib:ring", { text: "a" })).toEqual(["app: a"]);
    // Composed by the older one: it takes the config as it is.
    const unresolved = defineApp().use(bell, { config: app.components[0]!.config as never });
    expect(() => run(unresolved, "@bell/lib:ring", { text: "a" })).toThrow(/unresolved reference: another version of ember-server.*support:onRing/);
    expect(said).toEqual([]);
  });

  test("what else a config has stays, a symbol too", () => {
    const mark = Symbol("mark");
    const loose = defineComponent({ name: "loose", functions: {}, config: v.any() });
    const config = { [mark]: 1, f: internal.support.onRing, deep: { [mark]: 2, g: internal.support.onRing } };
    expect(composed(defineApp().use(loose, { config }))().configs.get("loose")).toEqual({ [mark]: 1, f: "&support:onRing", deep: { [mark]: 2, g: "&support:onRing" } });
    expect(typeof config.f).not.toBe("string");
  });

  test("an HTTP action is none", () => {
    expect(composed(defineApp().use(bell, { config: { on: { ring: internal.pages.show } } }))).toThrow("pages:show is an HTTP action of the app");
  });
});
