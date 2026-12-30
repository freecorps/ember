// A function that returns nothing answers `null` (#616), as in Convex, however it is called.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { action, AppError, defineApp, defineComponent, defineSchema, defineTable, EmberError, httpAction, httpRouter, mutation, query, runQueryAsGiven, unsafeRef, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker } from "../src/index.ts";
import { connect, hello, is, shardStub, sleep, SOON } from "./helpers.ts";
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
let shut = false;
const unlessShut = (n: number) => {
  if (shut) throw new EmberError("Shut", "shut");
  return n;
};
let reading: "nothing" | "caller" | "token" = "nothing";
const ownRows = (ctx: { db: { query(t: "rows"): { collect(): Array<{ by?: string }> } }; auth: { getUserIdentity(): { subject: string } | null } }) => {
  const rows = ctx.db.query("rows").collect();
  if (!rows.length) return { me: "nobody", notes: [] };
  const me = `${ctx.auth.getUserIdentity()?.subject}`;
  return { me, notes: rows.flatMap((r) => (r.by === me ? [`secret of ${me}`] : [])) };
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
  gapsQuery: query({ handler: () => ({ gone: undefined, rows: [{ n: 1, gone: undefined }] }) }),
  gapsMutation: mutation({ handler: () => ({ gone: undefined, rows: [{ n: 1, gone: undefined }] }) }),
  gapsError: query({ handler: () => { throw new AppError("Gaps", "gaps", { gone: undefined, n: 1 }); } }),
  /** What the answers that an action gets say over their defaults, and an error's data. */
  gaps: action({ handler: async (ctx) => {
    const over = (row: unknown) => ({ gone: "kept", ...(row as { rows: object[] }), first: { gone: "kept", ...(row as { rows: object[] }).rows[0] } });
    return [over(await ctx.runQuery(ref<"query">("app:gapsQuery"))), over(await ctx.runMutation(ref<"mutation">("app:gapsMutation"))), await ctx.runQuery(ref<"query">("app:gapsError")).catch((e: unknown) => ({ gone: "kept", ...(e as { data: object }).data }))];
  } }),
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
  /** The same, with what is the caller's in it; and once more behind a check that reads the caller too. */
  own: query({ handler: (ctx) => ownRows(ctx) }),
  ownGuarded: query({ authorize: (ctx) => void ownRows(ctx as never), handler: (ctx) => ownRows(ctx as never) }),
  /** Reads as much of the caller as `reading` says. */
  shifts: query({ handler: (ctx) => (ctx.db.query("rows").collect().length, reading === "nothing" ? "everyone's" : reading === "caller" ? ctx.auth.getUserIdentity()?.subject : `${ctx.auth.getUserIdentity()?.exp}`) }),
  note: mutation({ args: { by: v.string() }, handler: (ctx, { by }) => void ctx.db.insert("rows", { n: 1, by }) }),
  /** A mutation that schedules warms what is dormant once more, before its writes are saved. */
  addsAndSchedules: mutation({ handler: (ctx) => (ctx.db.insert("rows", { n: 1 }), void ctx.scheduler.runAfter(60_000, ref<"action">("app:job"), {})) }),
  /** Fails, and later passes, without a write. */
  door: query({ handler: (ctx) => unlessShut(ctx.db.query("rows").collect().length) }),
  doorGuarded: query({ authorize: (ctx) => void ctx.db.query("rows").collect(), handler: (ctx) => unlessShut(ctx.db.query("rows").collect().length) }),
  late: query({ handler: (ctx) => tooLate(ctx.db.query("rows").collect().length) }),
  checked: query({ authorize: (ctx) => void tooLate(ctx.db.query("rows").collect().length), handler: () => "in" }),
  later: mutation({ handler: (ctx) => void ctx.scheduler.runAfter(0, ref<"action">("app:job"), {}) }),
};
const http = httpRouter();
http.route({ path: "/asked", method: "GET", handler: httpAction(async (ctx) => Response.json({ got: await asked(ctx) })) });

let worker: ReturnType<typeof createEmberWorker>;
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  worker = createEmberWorker({ ...base, app: defineApp({}).use(asker), schema: defineSchema({ tables: { rows: defineTable({ n: v.number(), by: v.optional(v.string()) }) } }), functions: { app }, http } as typeof config);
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

it("a member that is undefined is in no answer, nor in an error, that an action gets by RPC (#242)", async () => {
  const over = { gone: "kept", rows: [{ n: 1 }], first: { gone: "kept", n: 1 } };
  expect(await fetchJson("/api/action", { fn: "app:gaps", args: {}, shard: "answers:gaps" })).toMatchObject({ value: [over, over, { gone: "kept", n: 1 }] });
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

  /** `method` of the shard about `fn` throws, `times` times after the first `skip`, or until the returned function is called. */
  const breaks = (shard: string, method: "run" | "check" | "deliverValue" | "bind" | "fill", fn: string, skip: number, times = Infinity) =>
    runInDurableObject(shardStub(shard), (o) => {
      const inner = o as unknown as Record<string, (...args: unknown[]) => unknown>;
      const real = inner[method]!;
      let [left, passed] = [times, 0];
      inner[method] = function (this: unknown, ...args: unknown[]) {
        const about = method === "deliverValue" ? (args[2] as { fn: string; error: unknown }) : method === "fill" ? { fn: (args[0] as { fn: string }).fn, error: null } : { fn: args[method === "bind" ? 2 : 0], error: null };
        if (left > 0 && about.fn === `app:${fn}` && !about.error && passed++ >= skip) {
          left--;
          throw new Error("a fault");
        }
        return real.apply(this, args);
      };
      return () => void (left = 0);
    });
  /** What the shard keeps for subscriptions. */
  const kept = (shard: string) =>
    runInDurableObject(shardStub(shard), (o) => {
      const { queries, gates, subs, dormant } = o as unknown as Record<string, Map<string, unknown>>;
      return [queries!.size, gates!.size, subs!.size, dormant!.size];
    });

  it.each([
    ["run", "count", 0],
    ["deliverValue", "count", 0],
    ["run", "mine", 0],
    // The run that finds that it is each caller's own; then the caller's, with its subscribers in no entry.
    ["run", "mine", 1],
    ["deliverValue", "mine", 0],
    ["fill", "mine", 0],
    ["check", "guarded", 0],
  ] as const)("%s throws, in %s (after %i): its subscribers are told, and get their value once it passes", async (method, fn, skip) => {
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
      if (fn === "mine") expect(await a.waitFor(is("snap"))).toMatchObject({ qid: fn, value: "undefined" });
      else await a.waitFor(patched(fn, 3));
      a.close();
      b.close();
    });
    expect(lines[0]).toBe(`ember: app:${fn} failed after a commit`);
  });

  const PEOPLE = ["alice", "bob", "carol"];
  const FAULTS = (["own", "ownGuarded"] as const).flatMap((fn) => (["run", "deliverValue", ...(fn === "own" ? [] : ["check" as const])] as const).flatMap((method) => [0, 1, 2, 3].map((skip) => [method, fn, skip] as const)));
  it.each(FAULTS)("%s throws once, in %s (after %i), as a shared result becomes each caller's: nobody gets another's", async (method, fn, skip) => {
    const shard = `answers:own-${method}-${fn}-${skip}`;
    await quiet(async () => {
      const socks = [];
      for (const who of PEOPLE) {
        const c = await connect(shard);
        await hello(c, who, `good:${who}`);
        c.send({ t: "sub", qid: fn, fn: `app:${fn}`, args: {} });
        await c.waitFor(is("snap"));
        socks.push(c);
      }
      const b = await sub(shard, "other");
      await breaks(shard, method, fn, skip, 1);
      const note = (by: string) => fetchJson("/api/mutation", { fn: "app:note", args: { by }, shard });
      // The fault comes with the first of them. (The last is the watcher's, so that everyone has everything by its patch.)
      for (const by of [...PEOPLE, "nobody else"]) expect(await note(by)).toMatchObject({ ok: true });
      await b.waitFor(patched("other", 4));
      // Only who the fault reached is told: the others were served before it, or are after it.
      const told = socks.flatMap((c, i) => (c.frames.some((m) => m.t === "err") ? [i] : []));
      if (fn === "own") expect(told).toEqual(method === "run" ? [0, 1, 2].slice(Math.max(0, skip - 1)) : [skip === 3 ? 1 : skip]); // (3: the second write, which changes only bob's)
      for (const [i, c] of socks.entries()) {
        const me = PEOPLE[i]!;
        const got = () => c.frames.flatMap((m) => (m.t === "snap" && "value" in m ? [m.value] : m.t === "patch" ? m.changes.map((x) => ("value" in x ? x.value : x)) : [])) as Array<{ me: string; notes: string[] }>;
        await vi.waitFor(() => expect(got().at(-1)).toEqual({ me, notes: [`secret of ${me}`] }), SOON);
        for (const x of got()) expect([["nobody", []], [me, []], [me, [`secret of ${me}`]]]).toContainEqual([x.me, x.notes]);
        c.close();
      }
      b.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });

  it("a run that is not stored leaves nothing behind: who subscribes next gets its value, and every change (#804)", async () => {
    const shard = "answers:fill";
    await quiet(async () => {
      const [a, b] = [await connect(shard), await sub(shard, "other")];
      await hello(a);
      await breaks(shard, "fill", "count", 0, 1);
      a.send({ t: "sub", qid: "count", fn: "app:count", args: {} });
      expect(await a.waitFor(is("err"))).toMatchObject({ qid: "count", code: "internal" });
      const c = await connect(shard);
      await hello(c);
      c.send({ t: "sub", qid: "count", fn: "app:count", args: {} });
      expect(await c.waitFor(is("snap"))).toMatchObject({ qid: "count", value: 0 });
      expect(await add(shard)).toMatchObject({ ok: true });
      await c.waitFor(patched("count", 1));
      for (const x of [a, b, c]) x.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });

  it("nor does it take the entry from those who wait in it: they get their value once a run is stored (#804)", async () => {
    const shard = "answers:fill-door";
    await quiet(async () => {
      const [a, b] = [await connect(shard), await connect(shard)];
      for (const c of [a, b]) await hello(c);
      const door = (c: typeof a) => c.send({ t: "sub", qid: "door", fn: "app:door", args: {} });
      shut = true;
      door(a);
      expect(await a.waitFor(is("err"))).toMatchObject({ code: "Shut" });
      shut = false;
      await breaks(shard, "fill", "door", 0, 1);
      door(b);
      expect(await b.waitFor(is("err"))).toMatchObject({ code: "internal" });
      expect(await add(shard)).toMatchObject({ ok: true });
      const got = (c: typeof a) => c.frames.flatMap((m) => (m.t === "snap" && "value" in m ? [m.value] : m.t === "patch" ? m.changes.map((x) => (x as { value?: unknown }).value) : [])).at(-1);
      await vi.waitFor(() => expect([got(a), got(b)]).toEqual([1, 1]), SOON);
      for (const c of [a, b]) c.close();
    });
  });

  it("a subscription left in an entry, or behind a check, that is not its own gets nothing from it", async () => {
    const shard = "answers:own-key";
    const socks = [];
    for (const who of ["alice", "bob"]) {
      const c = await connect(shard);
      await hello(c, who, `good:${who}`);
      c.send({ t: "sub", qid: "own", fn: "app:own", args: {} });
      await c.waitFor(is("snap"));
      socks.push(c);
    }
    const note = (by: string) => fetchJson("/api/mutation", { fn: "app:note", args: { by }, shard });
    await note("alice");
    await runInDurableObject(shardStub(shard), (o) => {
      const { queries } = o as unknown as { queries: Map<string, { subs: Map<string, unknown> }> };
      const [a, b] = [...queries.values()];
      for (const [s, held] of [...a!.subs, ...b!.subs]) (a!.subs.set(s, held), b!.subs.set(s, held));
    });
    await note("alice");
    await note("bob");
    const [a, b] = socks.map((c) => () => JSON.stringify(c.frames));
    await vi.waitFor(() => expect(b!()).toContain("secret of bob"), SOON);
    expect([b!().includes("alice"), a!().includes("bob"), a!().split("secret of alice").length - 1]).toEqual([false, false, 3]);
    // Its check gone: nothing at all.
    await runInDurableObject(shardStub(shard), (o) => {
      for (const m of (o as unknown as { subs: Map<string, Map<string, { gate?: string }>> }).subs.values()) for (const x of m.values()) x.gate = "gone";
    });
    const before = [a!(), b!()];
    await note("alice");
    await sleep(20);
    expect([a!(), b!()]).toEqual(before);
    for (const c of socks) c.close();
  });

  it("those who move with a shared result's, and had one of their own, are closed with them", async () => {
    const shard = "answers:shifts";
    await quiet(async () => {
      const open = async (token: string) => {
        const c = await connect(shard);
        await hello(c, undefined, token);
        c.send({ t: "sub", qid: "shifts", fn: "app:shifts", args: {} });
        await c.waitFor(is("snap"));
        return c;
      };
      // One with a result of its own, then the same user, with another token, among those who share one.
      reading = "caller";
      const socks = [await open("soon:alice:600000")];
      reading = "nothing";
      for (const t of ["good:bob", "soon:alice:700000"]) socks.push(await open(t));
      reading = "token";
      // The shared run, bob's, alice's; then the one made for alice's other token.
      const skip = 3;
      await runInDurableObject(shardStub(shard), (o) => {
        // The shared result runs first.
        const { queries } = o as unknown as { queries: Map<string, { who: string }> };
        expect([...queries.values()].map((e) => e.who[0])).toEqual(["i", "*"]);
        const index = (o as unknown as { index: { match(c: unknown): { exact: Iterable<string> } } }).index;
        const match = index.match.bind(index);
        index.match = (c) => {
          const m = match(c);
          return { ...m, exact: [...m.exact].sort() };
        };
      });
      await breaks(shard, "run", "shifts", skip, 1);
      expect(await add(shard)).toMatchObject({ ok: true });
      expect(await add(shard)).toMatchObject({ ok: true });
      const last = (c: (typeof socks)[number]) => c.frames.flatMap((m) => (m.t === "snap" && "value" in m ? [m.value] : m.t === "patch" ? m.changes.map((x) => (x as { value?: unknown }).value) : [])).at(-1);
      await vi.waitFor(() => {
        const exps = socks.map(last);
        expect(exps[1]).toBe("undefined");
        expect(Number(exps[0])).toBeGreaterThan(1e9);
        expect(Number(exps[2])).toBeGreaterThan(Number(exps[0]) + 50);
      }, SOON);
      expect(socks.filter((c) => c.frames.some((m) => m.t === "err")).length).toBeGreaterThan(0);
      for (const c of socks) c.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });

  it.each([["door", false], ["door", true], ["doorGuarded", false], ["doorGuarded", true]] as const)("who subscribes to %s as the last one that had an error is closed gets every change (that one leaves: %s)", async (fn, leaves) => {
    const shard = `answers:${fn}-${leaves}`;
    await quiet(async () => {
      expect(await add(shard)).toMatchObject({ ok: true });
      shut = true;
      const a = await connect(shard);
      await hello(a);
      a.send({ t: "sub", qid: fn, fn: `app:${fn}`, args: {} });
      expect(await a.waitFor(is("err"))).toMatchObject({ code: "Shut" });
      shut = false;
      await breaks(shard, "deliverValue", fn, 0, 1);
      const b = await sub(shard, fn);
      expect(await a.waitFor((m) => m.t === "err" && m.code === "internal")).toMatchObject({ qid: fn });
      if (leaves) {
        a.close();
        await vi.waitFor(async () => expect((await kept(shard))[2]).toBe(1), SOON);
      }
      for (const n of [2, 3]) {
        expect(await add(shard)).toMatchObject({ ok: true });
        for (const c of leaves ? [b] : [a, b]) await c.waitFor(patched(fn, n));
      }
      for (const c of [a, b]) c.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });

  it.each([[false, 0], [false, 1], [false, 2], [true, 0], [true, 1], [true, 2]])("a fault as the socket's identity changes (after a wake: %s, after %i): that one waits, and nothing of the user before comes any more", async (wake, skip) => {
    const shard = `answers:becomes-${wake}-${skip}`;
    await quiet(async () => {
      const c = await connect(shard);
      await hello(c, undefined, "good:alice");
      const note = (by: string) => fetchJson("/api/mutation", { fn: "app:note", args: { by }, shard });
      await note("alice");
      for (const qid of ["q1", "q2", "q3"]) c.send({ t: "sub", qid, fn: "app:own", args: {} });
      await c.waitFor((m) => m.t === "snap" && m.qid === "q3");
      if (wake) await evictDurableObject(shardStub(shard));
      await breaks(shard, "bind", "own", skip, 1);
      const from = c.frames.length;
      c.send({ t: "auth", token: "good:bob" });
      expect(await c.waitFor((m) => m.t === "err" && m.code === "internal")).toMatchObject({ qid: `q${skip + 1}` });
      await note("alice");
      await note("bob");
      const got = (qid: string) => c.frames.slice(from).flatMap((m) => (m.t === "snap" && m.qid === qid && "value" in m ? [m.value] : m.t === "patch" ? m.changes.flatMap((x) => (x.qid === qid && "value" in x ? [x.value] : [])) : []));
      for (const qid of ["q1", "q2", "q3"]) await vi.waitFor(() => expect(got(qid).at(-1)).toEqual({ me: "bob", notes: ["secret of bob"] }), SOON);
      expect(JSON.stringify(c.frames.slice(from))).not.toContain("alice");
      c.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });

  it.each([0, 1])("a fault as the socket's token is renewed (after %i): that one waits, the other reads the new token", async (skip) => {
    const shard = `answers:renewed-${skip}`;
    await quiet(async () => {
      reading = "token";
      const c = await connect(shard);
      await hello(c, undefined, "soon:alice:600000");
      for (const qid of ["q1", "q2"]) c.send({ t: "sub", qid, fn: "app:shifts", args: {} });
      const first = (await c.waitFor((m) => m.t === "snap" && m.qid === "q2")) as unknown as { value: string };
      await breaks(shard, "bind", "shifts", skip, 1);
      const from = c.frames.length;
      c.send({ t: "auth", token: "soon:alice:700000" });
      expect(await c.waitFor((m) => m.t === "err")).toMatchObject({ qid: `q${skip + 1}`, code: "internal" });
      expect(await add(shard)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(c.frames.slice(from).filter((m) => m.t === "snap").map((m) => m.qid).sort()).toEqual(["q1", "q2"]), SOON);
      for (const m of c.frames.slice(from)) if (m.t === "snap" && "value" in m) expect(Number(m.value)).toBeGreaterThan(Number(first.value) + 50);
      c.close();
    });
  });

  it("while a fault lasts: one run at each write for all with the same query, arguments and identity, and who subscribes then waits with them", async () => {
    const shard = "answers:lasts";
    const lines = await quiet(async () => {
      const [a, b] = [await sub(shard, "count"), await sub(shard, "other")];
      for (let i = 0; i < 20; i++) a.send({ t: "sub", qid: `n${i}`, fn: "app:count", args: {} });
      await a.waitFor((m) => m.t === "snap" && m.qid === "n19");
      const mend = await breaks(shard, "run", "count", 0);
      expect(await add(shard)).toMatchObject({ ok: true });
      await a.waitFor((m) => m.t === "err" && m.qid === "n19");
      const runs = await runInDurableObject(shardStub(shard), (o) => {
        const inner = o as unknown as { run: (...args: unknown[]) => unknown };
        const real = inner.run;
        const seen: unknown[] = [];
        inner.run = function (this: unknown, ...args: unknown[]) {
          seen.push(args[0]);
          return real.apply(this, args);
        };
        return seen;
      });
      expect(await add(shard)).toMatchObject({ ok: true });
      expect(runs).toEqual(["app:count", "app:other"]);
      // Asked for again, and for the first time.
      a.send({ t: "sub", qid: "n3", fn: "app:count", args: {} });
      b.send({ t: "sub", qid: "late", fn: "app:count", args: {} });
      expect(await b.waitFor(is("err"))).toMatchObject({ qid: "late", code: "internal" });
      await vi.waitFor(() => expect(a.frames.filter((m) => m.t === "err" && m.qid === "n3")).toHaveLength(2), SOON);
      await runInDurableObject(shardStub(shard), () => mend());
      expect(await add(shard)).toMatchObject({ ok: true });
      await a.waitFor((m) => ["count", "n3", "n19"].every((qid) => patched(qid, 3)(m)));
      await b.waitFor(patched("late", 3));
      // Its subscription outlives a wake.
      await evictDurableObject(shardStub(shard));
      expect(await add(shard)).toMatchObject({ ok: true });
      for (const [c, qid] of [[a, "n3"], [b, "late"]] as const) await c.waitFor(patched(qid, 4));
      for (const c of [a, b]) c.close();
    });
    expect(lines.filter((x) => x.includes("wait for the next write"))[0]).toBe("ember: 21 subscriptions failed to run, and wait for the next write");
  });

  it("one that failed gets nothing once its socket's access is over", async () => {
    const shard = "answers:over";
    await quiet(async () => {
      const c = await connect(shard);
      await hello(c, undefined, "soon:alice:700");
      c.send({ t: "sub", qid: "own", fn: "app:own", args: {} });
      await c.waitFor(is("snap"));
      await breaks(shard, "run", "own", 0, 1);
      expect(await add(shard)).toMatchObject({ ok: true });
      await c.waitFor(is("err"));
      await sleep(750);
      expect(await add(shard)).toMatchObject({ ok: true });
      await c.waitFor(is("authExpired"));
      await sleep(20);
      expect(JSON.stringify(c.frames)).not.toContain("alice");
      // It comes back with another token.
      c.send({ t: "auth", token: "good:alice" });
      expect(await c.waitFor((m) => m.t === "snap" && "value" in m && (m.value as { me: string }).me === "alice")).toMatchObject({ qid: "own" });
      c.close();
    });
  });

  it("one that failed is asked for again by its client, survives another sign-in, and never sees what is not saved yet", async () => {
    const shard = "answers:again";
    await quiet(async () => {
      const c = await connect(shard);
      await hello(c, "again", "good:alice");
      for (const qid of ["count", "own"]) c.send({ t: "sub", qid, fn: `app:${qid}`, args: {} });
      await c.waitFor((m) => m.t === "snap" && m.qid === "own");
      // `count` fails in the commit, as the next user signs in and before the mutation; it would pass inside it.
      const mend = await breaks(shard, "run", "own", 0);
      await breaks(shard, "run", "count", 0, 3);
      expect(await add(shard)).toMatchObject({ ok: true });
      await c.waitFor((m) => m.t === "err" && m.qid === "own");
      await c.waitFor((m) => m.t === "err" && m.qid === "count");
      // Still failing as someone else signs in: it waits, and runs as them.
      c.send({ t: "auth", token: "good:bob" });
      expect(await fetchJson("/api/mutation", { fn: "app:addsAndSchedules", args: {}, shard })).toMatchObject({ ok: true });
      await sleep(20);
      expect(c.frames.filter((m) => m.t === "snap" && m.qid === "count")).toHaveLength(1);
      expect(await add(shard)).toMatchObject({ ok: true });
      expect(await c.waitFor((m) => m.t === "snap" && m.qid === "count" && "value" in m && m.value !== 0)).toMatchObject({ value: 2 });
      await runInDurableObject(shardStub(shard), () => mend());
      c.send({ t: "sub", qid: "own", fn: "app:own", args: {} });
      expect(await c.waitFor((m) => (m.t === "snap" && m.qid === "own" && "value" in m && (m.value as { me: string }).me !== "nobody") || (m.t === "err" && m.code === "duplicate_qid"))).toMatchObject({ t: "snap", value: { me: "bob", notes: [] } });
      await sleep(20);
      expect(c.frames.filter((m) => m.t === "err" && m.code === "duplicate_qid")).toEqual([]);
      c.close();
      await vi.waitFor(async () => expect(await kept(shard)).toEqual([0, 0, 0, 0]), SOON);
    });
  });
});
