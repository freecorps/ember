// The runtime's own functions (`_ember:*`) are called by the runtime alone (#817): every way an app or a component has of
// naming a function refuses them, before anything is written.
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { action, componentBuilders, cronJobs, defineApp, defineComponent, defineSchema, defineTable, mutation, unsafeRef, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type Shard } from "../src/index.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type How = "runMutation" | "runQuery" | "scheduler" | "onShard" | "fanOut";
type Loose = {
  runMutation(fn: unknown, args: unknown): unknown;
  runQuery(fn: unknown, args: unknown): unknown;
  scheduler: { runAfter(ms: number, fn: unknown, args: unknown): unknown };
  onShard(s: string): Loose;
  shards: { list(kind: string): Promise<{ shards: Array<{ shard: string }> }>; fanOut(kind: string, fn: unknown, args: unknown): unknown };
};
const OTHER = "org:runtime-functions-other";
const callArgs = { how: v.string(), fn: v.string(), args: v.any() };
/** Calls `fn` the way `how` says. */
const call = (ctx: unknown, x: { how: string; fn: string; args?: unknown }): unknown => {
  const c = ctx as Loose;
  const ref = unsafeRef(x.fn);
  switch (x.how as How) {
    case "runMutation":
      return c.runMutation(ref, x.args);
    case "runQuery":
      return c.runQuery(ref, x.args);
    case "scheduler":
      return c.scheduler.runAfter(0, ref, x.args);
    case "onShard":
      return c.onShard(OTHER).runMutation(ref, x.args);
    case "fanOut":
      return c.shards.fanOut("org", ref, x.args);
  }
};
const none = defineSchema({ tables: {} });
const c = componentBuilders<typeof none, undefined>();
const other = defineComponent({
  name: "other",
  schema: none,
  functions: { lib: { call: c.mutation({ args: callArgs, handler: (ctx, x) => call(ctx, x) as never }), act: c.action({ args: callArgs, handler: async (ctx, x) => (await call(ctx, x)) as never }) } },
});
const schema = defineSchema({ tables: { rates: defineTable({ name: v.string() }).replicated(), notes: defineTable({ text: v.string() }) } });
const functions = {
  t: {
    call: mutation({ args: callArgs, handler: (ctx, x) => call(ctx, x) as never }),
    act: action({ args: callArgs, handler: async (ctx, x) => (await call(ctx, x)) as never }),
    org: action({ args: {}, handler: async (ctx) => (await (ctx as unknown as Loose).shards.list("org")).shards.map((s) => s.shard) }),
    state: mutation({
      args: {},
      handler: (ctx) => {
        const db = (ctx as unknown as { db: { query(t: string): { collect(): unknown[] } } }).db;
        return { rates: db.query("rates").collect().length, notes: db.query("notes").collect().length };
      },
    }),
  },
};
const make = (more: object = {}) => createEmberWorker({ ...config, schema, functions, triggers: undefined, app: defineApp({}).use(other), scheduler: { backoffBaseMs: 10 }, ...more } as never);
const page = { source: "global:main", snapshot: { table: "rates", first: true, rows: [{ id: `rates_01HZY3Q8W5AB${"A".repeat(14)}`, doc: { _creationTime: 1, name: "made up" } }], end: { cut: 1 } } };
const insert = { table: "notes", doc: { text: "made up" } };
const list = { table: "notes" };

let worker: ReturnType<typeof make>;
beforeAll(() => {
  worker = make();
});
afterAll(() => setEmberConfig(config));

type Answer = { ok: boolean; value?: unknown; error?: { code: string; message: string } };
const run = (shard: string, fn: string, args: unknown) => shardStub(shard).mutation(shard, fn, args, null) as Promise<Answer>;
const runAction = async (shard: string, fn: string, args: unknown): Promise<Answer> => {
  const ctx = createExecutionContext();
  const r = await worker.fetch(new Request("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, shard, args }) }) as never, env as never, ctx);
  const body = (await r.json()) as Answer;
  await waitOnExecutionContext(ctx);
  return body;
};
const jobs = (shard: string) =>
  runInDurableObject(shardStub(shard) as never, (_: Shard, state: DurableObjectState) => state.storage.sql.exec("SELECT fn, state, attempts, last_error FROM _jobs ORDER BY id").toArray());
const refused = (fn: string) => ({ ok: false, error: { code: "Forbidden", message: `${fn} is one of Ember's own functions: app and component code cannot call it` } });

describe("app and component code cannot call the runtime's own functions", () => {
  const cases: Array<[from: string, how: How, fn: string, args: unknown]> = [
    ["t:call", "runMutation", "_ember:replicaApply", page],
    ["t:call", "runMutation", "&_ember:replicaApply", page],
    ["t:call", "runMutation", "_ember:projectionApply", {}],
    ["t:call", "runMutation", "_ember:dataInsert", insert],
    ["t:call", "runMutation", "_ember:jobRun", { fn: "t:state", args: {} }],
    ["t:call", "runMutation", "_ember:jobCancel", { id: "x" }],
    ["t:call", "runQuery", "_ember:dataList", list],
    ["t:call", "scheduler", "_ember:replicaApply", page],
    ["@other/lib:call", "runMutation", "&_ember:dataInsert", insert],
    ["@other/lib:call", "runQuery", "&_ember:dataList", list],
    ["@other/lib:call", "scheduler", "&_ember:dataInsert", insert],
  ];
  it.each(cases)("mutation %s, ctx %s of %s", async (from, how, fn, args) => {
    const shard = `org:rf-${crypto.randomUUID()}`;
    const x = { how, fn, args };
    const r = await (from === "t:call" ? run(shard, from, x) : run(shard, "t:call", { how: "runMutation", fn: from, args: x }));
    expect(r).toMatchObject(refused(fn.replace("&", "")));
    expect((await run(shard, "t:state", {})).value).toEqual({ rates: 0, notes: 0 });
    expect(await jobs(shard)).toEqual([]);
  });

  const inActions: Array<[how: How, fn: string, args: unknown]> = [
    ["runMutation", "_ember:replicaApply", page],
    ["runMutation", "&_ember:dataInsert", insert],
    ["runQuery", "_ember:dataList", list],
    ["scheduler", "_ember:replicaApply", page],
    ["onShard", "_ember:replicaApply", page],
    ["fanOut", "_ember:replicaApply", page],
  ];
  // (Else a fan-out would reach no shard, and nothing be written for that reason.)
  it("the other shard is one that a fan-out reaches", async () => {
    await run(OTHER, "t:state", {});
    await vi.waitFor(async () => expect((await runAction(OTHER, "t:org", {})).value).toContain(OTHER), { timeout: 10_000, interval: 50 });
  });

  it.each(inActions)("action, ctx %s of %s", async (how, fn, args) => {
    const shard = `org:rf-${crypto.randomUUID()}`;
    expect(await runAction(shard, "t:act", { how, fn, args })).toMatchObject(refused(fn.replace("&", "")));
    for (const s of [shard, OTHER]) {
      expect((await run(s, "t:state", {})).value).toEqual({ rates: 0, notes: 0 });
      expect(await jobs(s)).toEqual([]);
    }
  });

  it("a component's name of its own that looks like one is not found, as before", async () => {
    const r = await run("org:rf-own", "t:call", { how: "runMutation", fn: "@other/lib:call", args: { how: "runMutation", fn: "_ember:dataInsert", args: insert } });
    expect(r.error?.code).toBe("FunctionNotFound");
  });

  it("a job stored with such a name fails at once, and the jobs beside it run", async () => {
    const shard = "org:rf-stored";
    await run(shard, "t:state", {});
    const stub = shardStub(shard) as unknown as { enqueueJob(s: string, j: object): Promise<unknown> };
    const runAt = Date.now() + 300;
    await stub.enqueueJob(shard, { fn: "t:state", args: {}, runAt });
    await stub.enqueueJob(shard, { fn: "_ember:replicaApply", args: page, runAt });
    await stub.enqueueJob(shard, { fn: "t:state", args: {}, runAt });
    await vi.waitFor(async () => expect((await jobs(shard)).map((j) => j.state)).toEqual(["success", "failed", "success"]), { timeout: 10_000, interval: 50 });
    // Alone in its turn, too.
    await stub.enqueueJob(shard, { fn: "_ember:dataInsert", args: insert });
    await vi.waitFor(async () => expect((await jobs(shard))[3]).toMatchObject({ state: "failed" }), { timeout: 10_000, interval: 50 });
    for (const j of [(await jobs(shard))[1]!, (await jobs(shard))[3]!]) {
      expect(j).toMatchObject({ attempts: 1, last_error: `Forbidden: ${refused(j.fn as string).error.message}` });
    }
    expect((await run(shard, "t:state", {})).value).toEqual({ rates: 0, notes: 0 });
  });

  it("a .due() that names one stops the Worker from being made", () => {
    const rates = defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("_ember:replicaApply"));
    const due = defineSchema({ tables: { rates } });
    expect(() => make({ schema: due })).toThrow("Table rates: index by_at: .due(): _ember:replicaApply is one of Ember's own functions");
    setEmberConfig(config);
  });

  it("a module named like the runtime's stops the Worker from being made", () => {
    expect(() => make({ functions: { ...functions, _ember: { mine: functions.t.state } } })).toThrow("_ember:mine: the module name _ember is reserved for Ember's own functions");
    setEmberConfig(config);
  });

  it("a cron that names one stops the Worker from being made", () => {
    const crons = cronJobs({ shard: "global:main" }).interval("x", { minutes: 5 }, unsafeRef<"mutation">("_ember:replicaApply"), page);
    expect(() => make({ crons })).toThrow(/cron "x": _ember:replicaApply is one of Ember's own functions/);
    expect(() => make({ crons: [{ name: "y", schedule: "@daily", shard: "global:main", fn: "_ember:dataInsert" }] })).toThrow(/cron "y": _ember:dataInsert is one of/);
    setEmberConfig(config);
  });
});
