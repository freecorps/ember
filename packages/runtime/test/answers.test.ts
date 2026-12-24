// A function that returns nothing answers `null` (#616), as in Convex, however it is called.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { action, defineApp, defineComponent, defineSchema, httpAction, httpRouter, mutation, query, runQueryAsGiven, unsafeRef, v } from "@freecorps/ember-server";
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
  later: mutation({ handler: (ctx) => void ctx.scheduler.runAfter(0, ref<"action">("app:job"), {}) }),
};
const http = httpRouter();
http.route({ path: "/asked", method: "GET", handler: httpAction(async (ctx) => Response.json({ got: await asked(ctx) })) });

let worker: ReturnType<typeof createEmberWorker>;
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  worker = createEmberWorker({ ...base, app: defineApp({}).use(asker), schema: defineSchema({}), functions: { app }, http } as typeof config);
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
