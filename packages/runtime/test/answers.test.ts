// A function that returns nothing answers `null` (#616), as in Convex, however it is called.
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { action, AppError, defineApp, defineComponent, defineSchema, defineTable, EmberError, httpAction, httpRouter, mutation, query, runQueryAsGiven, unsafeRef, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker } from "../src/index.ts";
import { connect, hello, is, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const ref = <K extends "query" | "mutation" | "action">(name: string) => unsafeRef<K>(name);
const ALL = ["query", "mutation", "action"] as const;
type Ctx = { runQuery(f: unknown): Promise<unknown>; runMutation(f: unknown): Promise<unknown>; runAction(f: unknown): Promise<unknown> };
/** What an action gets from each kind of function. */
const asked = async (ctx: Ctx) => [await ctx.runQuery(ref("app:query")), await ctx.runMutation(ref("app:mutation")), await ctx.runAction(ref("app:action"))];
const NULLS = [null, null, null];
/** What the job below got. */
const seen: unknown[] = [];
/** A component that asks for the answer as the handler gave it, and in the ordinary way. */
const asker = defineComponent({
  name: "asker",
  schema: defineSchema({}),
  functions: { lib: { ask: action({ args: {}, handler: async (ctx) => ({ given: String(await runQueryAsGiven(ctx, ref("&app:query"), {})), none: String(await runQueryAsGiven(ctx, ref("&app:none"), {})), usual: String(await ctx.runQuery(ref<"query">("&app:query"))) }) }) } },
});
const LOSSY: Record<string, unknown> = { Date: new Date(7), Map: new Map([[1, 2]]), Set: new Set([1]), ArrayBuffer: new ArrayBuffer(1), File: new File(["a"], "a.txt"), URL: new URL("https://a.test/") };
const refuse = (): never => {
  throw new AppError("Closed", "closed", { code: "holiday", at: new Date(7) });
};
const tooLate = (n: number) => {
  if (n) throw new EmberError("Late", "too late", { at: new Date(7) });
  return n;
};
const said = (e: unknown) => `${(e as { code?: string }).code}: ${(e as Error).message}`;
const tried = (f: () => unknown) => {
  try {
    f();
    return "ran";
  } catch (e) {
    return said(e);
  }
};
const app = {
  none: query({ handler: () => null }),
  /** Not of a component: the app's own calls have one answer. */
  tries: action({ handler: async (ctx) => String(await runQueryAsGiven(ctx, ref("app:query"), {})) }),
  asksBy: action({ handler: (ctx) => ctx.runAction(ref<"action">("@asker/lib:ask"), {}) }),
  query: query({ returns: v.null(), handler: () => {} }),
  mutation: mutation({ returns: v.null(), handler: () => {} }),
  action: action({ returns: v.null(), handler: async () => {} }),
  string: action({ returns: v.string(), handler: async () => {} }),
  asks: action({ handler: async (ctx) => ({ got: await asked(ctx) }) }),
  /** Run by its own shard, which calls the functions with no RPC. */
  job: action({ dispatch: "shard", handler: async (ctx) => void seen.push(await asked(ctx)) }),
  /** Answers with what JSON does not carry (#691). */
  lossyQuery: query({ args: { kind: v.string() }, handler: (_ctx, { kind }) => ({ rows: [{ x: LOSSY[kind] }] }) }),
  lossyMutation: mutation({ args: { kind: v.string() }, handler: (ctx, { kind }) => (ctx.scheduler.runAfter(60_000, ref<"action">("app:job"), {}), { rows: [{ x: LOSSY[kind] }] }) }),
  lossyAction: action({ args: { kind: v.string() }, handler: async (_ctx, { kind }) => ({ rows: [{ x: LOSSY[kind] }] }) }),
  /** Reads one from an action, which gets it as it is: nothing is encoded between them. */
  lossyAsks: action({ handler: async (ctx) => ((await ctx.runAction(ref<"action">("app:lossyAction"), { kind: "Date" })) as { rows: Array<{ x: Date }> }).rows[0]!.x.getTime() }),
  /** An application error whose data has a `Date`. */
  badQuery: query({ handler: () => refuse() }),
  badMutation: mutation({ handler: () => refuse() }),
  badAction: action({ handler: async () => refuse() }),
  /** What an action finds in the errors of the queries and actions it calls. */
  catches: action({
    handler: async (ctx) => {
      const at = (e: unknown) => (e as { data?: { at?: Date } }).data?.at?.getTime() ?? null;
      return [await ctx.runQuery(ref<"query">("app:badQuery"), {}).catch(at), await ctx.runAction(ref<"action">("app:badAction"), {}).catch(at)];
    },
  }),
  readsLossy: action({ handler: async (ctx) => ((await ctx.runQuery(ref<"query">("app:lossyQuery"), { kind: "Date" })) as { rows: Array<{ x: Date }> }).rows[0]!.x.getTime() }),
  /** Calls each kind of function, and the scheduler, with a `Date` in the arguments. */
  takesQuery: query({ args: { when: v.any() }, handler: () => 1 }),
  takesMutation: mutation({ args: { when: v.any() }, handler: () => 1 }),
  takesAction: action({ args: { when: v.any() }, handler: async () => 1 }),
  givesAction: action({
    handler: async (ctx) => {
      const args = { when: { from: LOSSY.Date } };
      return Promise.all(
        [
          () => ctx.runQuery(ref<"query">("app:takesQuery"), args),
          () => ctx.runMutation(ref<"mutation">("app:takesMutation"), args),
          () => ctx.runAction(ref<"action">("app:takesAction"), args),
          () => ctx.scheduler.runAfter(0, ref<"mutation">("app:takesMutation"), args),
          () => ctx.scheduler.runAfter(0, ref<"action">("app:takesAction"), args),
        ].map((f) => f().then(() => "ran", said)),
      );
    },
  }),
  givesMutation: mutation({ handler: (ctx) => [() => ctx.runQuery(ref<"query">("app:takesQuery"), { when: { from: LOSSY.Date } }), () => ctx.scheduler.runAfter(0, ref<"mutation">("app:takesMutation"), { when: { from: LOSSY.Date } })].map(tried) }),
  /** A subscription's nested queries have a memo, whose key is made of the arguments. */
  givesQuery: query({ handler: (ctx) => [() => ctx.runQuery(ref<"query">("app:takesQuery"), { when: { from: LOSSY.Date } })].map(tried) }),
  add: mutation({ handler: (ctx) => void ctx.db.insert("rows", { n: 1 }) }),
  count: query({ handler: (ctx) => ctx.db.query("rows").collect().length }),
  other: query({ handler: (ctx) => ctx.db.query("rows").collect().length }),
  guarded: query({ authorize: (ctx) => void ctx.db.query("rows").collect(), handler: (ctx) => ctx.db.query("rows").collect().length }),
  /** Each caller's own once there is a row. */
  mine: query({ handler: (ctx) => (ctx.db.query("rows").collect().length ? `${ctx.auth.getUserIdentity()?.subject}` : "nobody's") }),
  late: query({ handler: (ctx) => tooLate(ctx.db.query("rows").collect().length) }),
  checked: query({ authorize: (ctx) => void tooLate(ctx.db.query("rows").collect().length), handler: () => "in" }),
  later: mutation({ handler: (ctx) => void ctx.scheduler.runAfter(0, ref<"action">("app:job"), {}) }),
};
const http = httpRouter();
http.route({ path: "/asked", method: "GET", handler: httpAction(async (ctx) => Response.json({ got: await asked(ctx) })) });

let worker: ReturnType<typeof createEmberWorker>;
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  worker = createEmberWorker({ ...base, app: defineApp({}).use(asker), schema: defineSchema({ tables: { rows: defineTable({ n: v.number() }) } }), functions: { app }, http } as typeof config);
});
afterAll(() => void setEmberConfig(config));

const fetchJson = async (path: string, body?: unknown) => {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env as never, ctx);
  const out = await res.json();
  await waitOnExecutionContext(ctx);
  return out;
};

it("over HTTP, and in an action and an HTTP action", async () => {
  for (const kind of ALL) expect(await fetchJson(`/api/${kind}`, { fn: `app:${kind}`, args: {}, shard: "answers:http" })).toMatchObject({ value: null });
  expect(await fetchJson("/api/action", { fn: "app:asks", args: {}, shard: "answers:http" })).toMatchObject({ value: { got: NULLS } });
  expect(await fetchJson("/asked")).toEqual({ got: NULLS });
  expect(await fetchJson("/api/action", { fn: "app:string", args: {}, shard: "answers:http" })).toMatchObject({ error: { code: "ValidationError", message: "Invalid return value of app:string: $: Expected string, got null" } });
});

it("over a socket: a subscription, a query and a mutation; and between shards", async () => {
  const shard = "answers:ws";
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: 1, fn: "app:query", args: {} });
  expect(await c.waitFor(is("snap"))).toHaveProperty("value", null);
  c.send({ t: "q", qid: "q", fn: "app:query", args: {} });
  expect(await c.waitFor(is("qres"))).toMatchObject({ ok: true, value: null });
  c.send({ t: "mut", mid: "m1", fn: "app:mutation", args: {} });
  expect(await c.waitFor(is("mres"))).toMatchObject({ ok: true, value: null });
  c.close();
  expect(await shardStub(shard).query(shard, "app:query", {}, null)).toMatchObject({ ok: true, value: null });
  expect(await shardStub(shard).mutation(shard, "app:mutation", {}, null)).toMatchObject({ ok: true, value: null });
});

it("in an action its own shard runs", async () => {
  const shard = "answers:job";
  expect(await shardStub(shard).mutation(shard, "app:later", {}, null)).toMatchObject({ ok: true });
  for (let i = 0; i < 200 && !seen.length; i++) await sleep(25);
  expect(seen).toEqual([NULLS]);
});

it("a component's check gets what the handler gave, whatever the shard has cached for the others", async () => {
  const shard = "answers:given";
  const asked = () => fetchJson("/api/action", { fn: "app:asksBy", args: {}, shard });
  const want = { value: { given: "undefined", none: "null", usual: "null" } };
  expect(await asked()).toMatchObject(want);
  // A subscription to the same query: its cached answer is `null`.
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: 1, fn: "app:query", args: {} });
  expect(await c.waitFor(is("snap"))).toHaveProperty("value", null);
  expect(await asked()).toMatchObject(want);
  c.close();
  expect(await fetchJson("/api/action", { fn: "app:tries", args: {}, shard })).toMatchObject({ value: "null" });
});

it.each(Object.keys(LOSSY))("a %s in an answer: refused with its path, over HTTP and a socket, and a mutation stores nothing (#691)", async (kind) => {
  const shard = `answers:lossy-${kind}`;
  const refused = (fn: string) => ({ code: "ResultNotEncodable", message: expect.stringContaining(`The result of app:${fn} cannot be encoded: Cannot convert ${kind} to JSON (at rows[0].x): give `) });
  const args = { kind };
  for (const fn of ["lossyQuery", "lossyMutation", "lossyAction"]) {
    expect(await fetchJson(`/api/${fn.slice(5).toLowerCase()}`, { fn: `app:${fn}`, args, shard })).toMatchObject({ ok: false, error: refused(fn) });
  }
  // One of a batch: the others are answered.
  expect(await fetchJson("/api/query/batch", { shard, queries: [{ fn: "app:none", args: {} }, { fn: "app:lossyQuery", args }] })).toMatchObject({ ok: true, results: [{ ok: true, value: null }, { ok: false, error: refused("lossyQuery") }] });

  // `warm`: the run is kept for the subscription, which is refused as well.
  await fetchJson("/api/query", { fn: "app:lossyQuery", args, shard, warm: true });
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: 1, fn: "app:lossyQuery", args });
  expect(await c.waitFor(is("err"))).toMatchObject({ qid: 1, ...refused("lossyQuery") });
  c.send({ t: "q", qid: "q", fn: "app:lossyQuery", args });
  expect(await c.waitFor(is("qres"))).toMatchObject({ ok: false, error: refused("lossyQuery") });
  c.send({ t: "mut", mid: "m1", fn: "app:lossyMutation", args });
  expect(await c.waitFor(is("mres"))).toMatchObject({ ok: false, error: refused("lossyMutation") });
  c.close();
  expect(await shardStub(shard).mutation(shard, "app:lossyMutation", args, null)).toMatchObject({ ok: false, error: refused("lossyMutation") });
  expect((await shardStub(shard).inspect()).version).toBe(0);
});

it("an action gets what another answered as it is: nothing is encoded between them (#691)", async () => {
  expect(await fetchJson("/api/action", { fn: "app:lossyAsks", args: {}, shard: "answers:lossy" })).toMatchObject({ ok: true, value: 7 });
});

it("run by an operator: refused like a client's (#691)", async () => {
  for (const fn of ["lossyQuery", "lossyMutation", "lossyAction"]) {
    const res = await worker.fetch(new Request("http://ember/api/_ember/run", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, body: JSON.stringify({ shard: "global:main", fn: `app:${fn}`, args: { kind: "Date" } }) }), env as never, createExecutionContext());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "ResultNotEncodable", message: `The result of app:${fn} cannot be encoded: Cannot convert Date to JSON (at rows[0].x): give its getTime() or toISOString()` } });
  }
});

it("a query answers an action with its `Date`: only what leaves as JSON is refused (#691)", async () => {
  expect(await fetchJson("/api/action", { fn: "app:readsLossy", args: {}, shard: "answers:lossy" })).toMatchObject({ ok: true, value: 7 });
});

it("an error whose data has a `Date` arrives without its data, on every way to a client, and the log says it once per function (#691)", async () => {
  const shard = "answers:data";
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const bare = { ok: false, error: { code: "Closed", message: "closed", kind: "app" } };
    const none = (out: unknown) => {
      expect(out).toMatchObject(bare);
      expect((out as typeof bare).error).not.toHaveProperty("data");
    };
    for (const kind of ["query", "mutation", "action"]) none(await fetchJson(`/api/${kind}`, { fn: `app:bad${kind[0]!.toUpperCase()}${kind.slice(1)}`, args: {}, shard }));
    none(((await fetchJson("/api/query/batch", { shard, queries: [{ fn: "app:badQuery", args: {} }] })) as { results: unknown[] }).results[0]);
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: 1, fn: "app:badQuery", args: {} });
    const err = await c.waitFor(is("err"));
    expect(err).toMatchObject({ qid: 1, code: "Closed", message: "closed" });
    expect(err).not.toHaveProperty("data");
    c.send({ t: "q", qid: "q", fn: "app:badQuery", args: {} });
    none(await c.waitFor(is("qres")));
    c.send({ t: "mut", mid: "m1", fn: "app:badMutation", args: {} });
    none(await c.waitFor(is("mres")));
    c.close();
    const lines = log.mock.calls.map((x) => String(x[0])).filter((x) => x.includes("without its data"));
    const line = (fn: string) => `ember: an error of app:${fn} reaches its caller without its data, which cannot be sent: Cannot convert Date to JSON (at data.at): give its getTime() or toISOString()`;
    expect(lines.sort()).toEqual([line("badAction"), line("badMutation"), line("badQuery")]);
  } finally {
    log.mockRestore();
  }
  // An action gets it whole: nothing is encoded between them.
  expect(await fetchJson("/api/action", { fn: "app:catches", args: {}, shard })).toMatchObject({ ok: true, value: [7, 7] });
});

it("a `Date` in the arguments of a call or a job made on the server is refused with its path (#691)", async () => {
  const shard = "answers:args";
  const why = (fn: string) => `ValidationError: Invalid arguments for app:${fn}: when.from: Unsupported value Date`;
  const of = (fn: string) => why(fn).replace("arguments for", "arguments of");
  const key = "ValidationError: Invalid arguments for app:takesQuery: Cannot convert Date to JSON (at when.from): give its getTime() or toISOString()";
  expect(await fetchJson("/api/action", { fn: "app:givesAction", args: {}, shard })).toMatchObject({ value: [key, why("takesMutation"), of("takesAction"), of("takesMutation"), of("takesAction")] });
  expect(await fetchJson("/api/mutation", { fn: "app:givesMutation", args: {}, shard })).toMatchObject({ value: [why("takesQuery"), why("takesMutation")] });
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: 1, fn: "app:givesQuery", args: {} });
  expect(await c.waitFor(is("snap"))).toMatchObject({ value: [key] });
  c.close();
});

describe("a commit that makes a subscription fail answers everyone else (#691)", () => {
  const sub = async (shard: string, fn: string) => {
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: fn, fn: `app:${fn}`, args: {} });
    await c.waitFor(is("snap"));
    return c;
  };
  const patched = (qid: string, value: unknown) => (m: { t: string }) => m.t === "patch" && (m as unknown as { changes: Array<{ qid: string; value: unknown }> }).changes.some((x) => x.qid === qid && x.value === value);
  const add = (shard: string) => fetchJson("/api/mutation", { fn: "app:add", args: {}, shard });
  const quiet = async (f: () => Promise<void>) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await f();
      return log.mock.calls.map((x) => String(x[0]));
    } finally {
      log.mockRestore();
    }
  };

  it.each(["late", "checked"])("its error's data has a `Date`, in %s", async (fn) => {
    const shard = `answers:${fn}`;
    await quiet(async () => {
      const [a, b] = [await sub(shard, fn), await sub(shard, "count")];
      b.send({ t: "mut", mid: "m1", fn: "app:add", args: {} });
      expect(await b.waitFor(is("mres"))).toMatchObject({ mid: "m1", ok: true });
      await b.waitFor(patched("count", 1));
      const err = await a.waitFor(is("err"));
      expect(err).toMatchObject({ qid: fn, code: "Late", message: "too late" });
      expect(err).not.toHaveProperty("data");
      expect(await add(shard)).toMatchObject({ ok: true });
      expect(await fetchJson("/api/query", { fn: `app:${fn}`, args: {}, shard })).toMatchObject({ ok: false, error: { code: "Late" } });
      a.close();
      b.close();
    });
  });

  /** Every `method` of the shard about `fn` throws, after the first `skip` of them, until the returned function is called. */
  const breaks = (shard: string, method: "run" | "check" | "deliverValue", fn: string, skip: number) =>
    runInDurableObject(shardStub(shard), (o) => {
      const inner = o as unknown as Record<string, (...args: unknown[]) => unknown>;
      const own = inner[method]!;
      let [left, passed] = [Infinity, 0];
      inner[method] = function (this: unknown, ...args: unknown[]) {
        const about = method === "deliverValue" ? (args[2] as { fn: string; error: unknown }) : { fn: args[0], error: null };
        if (left > 0 && about.fn === `app:${fn}` && !about.error && passed++ >= skip) throw new Error("a fault");
        return own.apply(this, args);
      };
      return () => void (left = 0);
    });

  it.each([
    ["run", "count", 0],
    ["deliverValue", "count", 0],
    ["run", "mine", 0],
    // The run that finds that it is each caller's own; then the caller's, with its subscribers in no entry.
    ["run", "mine", 1],
    ["deliverValue", "mine", 0],
    ["check", "guarded", 0],
  ] as const)("%s throws, in %s (after %i): its subscribers are told, and get their value from the next commit that passes", async (method, fn, skip) => {
    const shard = `answers:${method}-${fn}-${skip}`;
    const lines = await quiet(async () => {
      const [a, b] = [await sub(shard, fn), await sub(shard, "other")];
      const mend = await breaks(shard, method, fn, skip);
      b.send({ t: "mut", mid: "m1", fn: "app:add", args: {} });
      expect(await b.waitFor(is("mres"))).toMatchObject({ mid: "m1", ok: true });
      await b.waitFor(patched("other", 1));
      expect(await a.waitFor(is("err"))).toMatchObject({ qid: fn, code: "internal", message: "internal error" });
      expect(await add(shard)).toMatchObject({ ok: true });
      await runInDurableObject(shardStub(shard), () => mend());
      expect(await add(shard)).toMatchObject({ ok: true });
      await a.waitFor(patched(fn, fn === "mine" ? "undefined" : 3));
      a.close();
      b.close();
    });
    expect(lines.filter((x) => x.includes("after a commit failed"))).toEqual([`ember: the ${method === "check" ? "check" : "re-run"} of app:${fn} after a commit failed`, `ember: the ${method === "check" ? "check" : "re-run"} of app:${fn} after a commit failed`]);
  });
});
