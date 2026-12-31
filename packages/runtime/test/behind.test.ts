/**
 * A shard on one build and a Worker on the next one, which has more functions (#1142): what each way into the shard answers, who tries
 * again and for how long. contracts.md "A shard on another version of the app". The Worker's env carries the next version's id.
 */
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, actionGeneric } from "@freecorps/ember-server";
import { v } from "@freecorps/ember-values";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActionRunner, type ShardApi } from "../src/actions.ts";
import { BEHIND_MS, BehindWait } from "../src/behind.ts";
import { getEmberConfig, setEmberConfig, type CronDef, type EmberConfig, type EmberEnv } from "../src/config.ts";
import { createEmberWorker, type EmberWorker } from "../src/worker.ts";
import { alwaysByHand, runAlarm } from "./alarms.ts";
import { catalogued, connect, evicted, hello, is, shardStub, SOON } from "./helpers.ts";
import { input } from "./worker.ts";

const original = getEmberConfig();
let next: EmberWorker;
let nextConfig: EmberConfig;

const body = { body: v.string() };
const save = (ctx: any, a: { body: string }) => void ctx.db.insert("messages", { channel: "next", body: a.body, author: "next" });
const added = {
  add: mutationGeneric({ args: body, handler: save }),
  addInternal: internalMutationGeneric({ args: body, handler: save }),
  count: queryGeneric({ args: {}, cache: { maxAge: 60 }, handler: (ctx: any) => ctx.db.query("messages").collect().length }),
  countInternal: internalQueryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("messages").collect().length }),
  call: actionGeneric({ args: body, handler: async (ctx: any, a: { body: string }) => (await ctx.runMutation("next:addInternal", a), await ctx.runQuery("next:countInternal", {})) }),
  send: internalActionGeneric({ args: { to: v.string() }, handler: (ctx: any, { to }: { to: string }) => ctx.onShard(to).runMutation("next:addInternal", { body: "sent" }) }),
  later: internalActionGeneric({ args: { ms: v.number() }, handler: (ctx: any, { ms }: { ms: number }) => ctx.scheduler.runAfter(ms, "next:addInternal", { body: "later" }) }),
};

/** Starts `shard` on the build before, which `next` then calls. */
async function old(shard: string): Promise<string> {
  setEmberConfig(original);
  await shardStub(shard).status(shard);
  await catalogued(shard);
  setEmberConfig(nextConfig);
  return shard;
}

/** What the shards answered to the RPCs of one Worker. */
type Seen = Array<{ behind?: unknown }>;
/**
 * The next version's env. `reach`: the deploy reaches the shard right after its first answer that it is behind (the object starts
 * again, on the new code). `version`: another id, or none.
 */
function envOf(o: { seen?: Seen; reach?: boolean; version?: string | null } = {}) {
  const ns = env.SHARD;
  const stubOf = (id: DurableObjectId) => {
    const stub = ns.get(id) as unknown as Record<string, unknown>;
    return new Proxy(stub, {
      get: (t, p) => {
        const f = Reflect.get(t, p) as (...a: unknown[]) => Promise<{ behind?: unknown }>;
        if (p === "fetch") return (...a: unknown[]) => Reflect.apply(f, t, a);
        if (!["query", "mutation", "enqueueJob"].includes(p as string)) return f;
        return async (...a: unknown[]) => {
          const out = await Reflect.apply(f, t, a);
          o.seen?.push(out);
          if (out.behind && o.reach) await evicted(ns.get(id));
          return out;
        };
      },
    });
  };
  const version = o.version === undefined ? "test-version-2" : o.version;
  return { ...env, EMBER_VERSION: version === null ? undefined : { id: version }, SHARD: { idFromName: (n: string) => ns.idFromName(n), get: stubOf } } as unknown as EmberEnv;
}

async function post(path: string, b: unknown, o: Parameters<typeof envOf>[0] = {}) {
  const res = await next.fetch(new Request(`http://ember/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }), envOf(o), createExecutionContext());
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as any };
}
const rows = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT count(*) AS n FROM messages").one().n);
const deploying = { code: "Unavailable", data: { reason: "deploying", retryAfterMs: 5_000 } };

beforeAll(() => {
  next = createEmberWorker({ ...input, functions: { ...(input.functions as object), next: added } } as EmberConfig);
  nextConfig = getEmberConfig();
});
afterEach(() => setEmberConfig(nextConfig));
afterAll(() => setEmberConfig(original));

describe("the deploy reaches the shard while its caller tries again", () => {
  it("over HTTP: the mutation runs once, and the caller sees nothing of it", async () => {
    const shard = await old("org:behind-http");
    const seen: Seen = [];
    expect(await post("mutation", { fn: "next:add", args: { body: "a" }, shard }, { seen, reach: true })).toMatchObject({ status: 200, body: { ok: true } });
    expect(seen.map((o) => !!o.behind)).toEqual([true, false]);
    expect(await rows(shard)).toBe(1);
  });

  it("a query, and a cacheable one, whose answer is not kept as an error", async () => {
    const shard = await old("org:behind-query");
    expect(await post("query", { fn: "next:count", args: {}, shard }, { reach: true })).toMatchObject({ status: 200, body: { ok: true, value: 0 } });
    const cached = await old("org:behind-cached");
    const res = await next.fetch(new Request(`http://ember/api/query/next:count?shard=${cached}`), envOf({ reach: true }), createExecutionContext());
    expect([res.status, await res.json()]).toMatchObject([200, { ok: true, value: 0 }]);
  });

  it("ctx.runMutation and ctx.runQuery of an action", async () => {
    const shard = await old("org:behind-action");
    expect(await post("action", { fn: "next:call", args: { body: "a" }, shard }, { reach: true })).toMatchObject({ status: 200, body: { ok: true, value: 1 } });
  });

  it.each(["mutation", "query", "GET"])("a caller whose token ends meanwhile (%s): 401, and nothing ran", async (way) => {
    const shard = await old(`org:behind-expired-${way}`);
    const seen: Seen = [];
    const now = Date.now.bind(Date);
    const e = envOf({ seen, reach: true });
    const headers = { authorization: "Bearer soon:ann:30000" };
    const get = `http://ember/api/query/next:count?shard=${shard}`;
    const request = way === "GET" ? new Request(get, { headers }) : new Request(`http://ember/api/${way}`, { method: "POST", headers, body: JSON.stringify(way === "query" ? { fn: "next:count", args: {}, shard } : { fn: "next:add", args: { body: "a" }, shard }) });
    // The minute goes by as the shard gives its first answer.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + (seen.length ? 60_000 : 0));
    try {
      const res = await next.fetch(request, e, createExecutionContext());
      expect([res.status, await res.json()]).toMatchObject([401, { ok: false, error: { code: "unauthenticated" } }]);
      expect(seen).toHaveLength(1);
      if (way === "GET") expect(res.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      clock.mockRestore();
    }
    expect(await rows(shard)).toBe(0);
    if (way !== "GET") return;
    // The next one, who is not signed in, gets no copy of it.
    const anyone = await next.fetch(new Request(get), envOf(), createExecutionContext());
    expect([anyone.status, anyone.headers.get("x-ember-cache"), await anyone.json()]).toMatchObject([200, "MISS", { ok: true, value: 0 }]);
  });

  it("an operator's run", async () => {
    const shard = await old("org:behind-run");
    const res = await next.fetch(new Request("http://ember/api/_ember/run", { method: "POST", headers: { authorization: "Bearer admin-secret" }, body: JSON.stringify({ fn: "next:addInternal", args: { body: "a" }, shard }) }), envOf({ reach: true }), createExecutionContext());
    expect([res.status, await res.json()]).toMatchObject([200, { ok: true }]);
    expect(await rows(shard)).toBe(1);
  });
});

describe("what is not tried again", () => {
  it("the same version, or one that is not known: the function is not there", async () => {
    const shard = await old("org:behind-same");
    for (const version of ["test-version-1", null]) {
      const seen: Seen = [];
      expect(await post("mutation", { fn: "next:add", args: { body: "a" }, shard }, { seen, version }), String(version)).toMatchObject({ status: 400, retryAfter: null, body: { error: { code: "FunctionNotFound" } } });
      expect(seen).toHaveLength(1);
    }
  });

  it("a function that the caller's version does not have either, or keeps to itself", async () => {
    const shard = await old("org:behind-neither");
    for (const fn of ["next:nothing", "next:addInternal", "messages:echo"]) {
      const seen: Seen = [];
      expect(await post("mutation", { fn, args: { body: "a" }, shard }, { seen }), fn).toMatchObject({ status: 400, body: { ok: false, error: { code: "FunctionNotFound", message: `Function ${fn} not found` } } });
      expect(seen, fn).toHaveLength(1);
    }
  });

  it("one query of a batch: the others have their answers at once, and it says that it may be asked again", async () => {
    const shard = await old("org:behind-batch");
    const r = await post("query/batch", { shard, queries: [{ fn: "messages:list", args: { channel: "x" } }, { fn: "next:count" }, { fn: "next:nothing" }] });
    expect(r).toMatchObject({ status: 200, body: { results: [{ ok: true, value: [] }, { ok: false, error: deploying }, { ok: false, error: { code: "FunctionNotFound" } }] } });
    expect(r.body.results.some((x: object) => "behind" in x)).toBe(false);
  });

  it("a job is taken at once, an action's and a cron's: it fails there as any job does, and runs once the deploy has come", async () => {
    const [mine, cron] = [await old("org:behind-jobs"), await old("org:behind-cron")];
    for (const shard of [mine, cron]) alwaysByHand(shardStub(shard));
    const seen: Seen = [];
    const e = envOf({ seen });
    const runner = new ActionRunner(nextConfig, e, (s) => e.SHARD.get(env.SHARD.idFromName(s)) as unknown as ShardApi);
    expect(await runner.run("next:later", { ms: 0 }, mine, null, { internal: true, system: true })).toMatchObject({ ok: true });
    expect(seen).toEqual([{ id: expect.any(String) }]);

    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system-behind"));
    setEmberConfig({ ...nextConfig, crons: [{ name: "new", schedule: "* * * * *", shard: cron, fn: "next:addInternal", args: { body: "c" } } as CronDef] });
    await runInDurableObject(system, (i) => void ((i as unknown as { env: object }).env = envOf()));
    expect(await system.tick(Math.floor(Date.now() / 60_000) * 60_000)).toMatchObject({ dispatched: [{ name: "new" }], errors: [] });

    const jobs = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT state, attempts, last_error FROM _jobs").toArray());
    for (const shard of [mine, cron]) {
      await runAlarm(shardStub(shard));
      expect(await jobs(shard), shard).toMatchObject([{ state: "pending", attempts: 1, last_error: expect.stringContaining("FunctionNotFound") }]);
      await evicted(shardStub(shard));
      await vi.waitFor(async () => {
        await runAlarm(shardStub(shard));
        expect(await rows(shard)).toBe(1);
      }, { timeout: 10_000 });
    }
  });
});

describe("a socket", () => {
  const socket = (shard: string, version?: string) => connect(shard, { worker: (r) => next.fetch(r, envOf(version ? { version } : {}), createExecutionContext()) });

  it("a mutation that ran while the shard had its function has that outcome, whatever the shard runs now", async () => {
    const shard = "org:behind-ran";
    const clientId = "ran-before";
    const first = await socket(shard);
    await hello(first, clientId);
    first.send({ t: "mut", mid: 1, fn: "next:add", args: { body: "a" } });
    expect(await first.waitFor(is("mres"))).toMatchObject({ ok: true });
    first.close();
    await evicted(shardStub(shard));
    await old(shard);
    const again = await socket(shard);
    await hello(again, clientId);
    again.send({ t: "mut", mid: 1, fn: "next:add", args: { body: "a" } });
    expect(await again.waitFor(is("mres"))).toMatchObject({ ok: true });
    expect(await rows(shard)).toBe(1);
  });

  it("the `sub` by which a client learns that its new token was taken is refused at once: later writes wait for it", async () => {
    const c = await socket(await old("org:behind-marker"));
    await hello(c, undefined, undefined, ["query"]);
    c.send({ t: "sub", qid: 1, fn: "$auth", args: {} });
    c.send({ t: "q", qid: 2, fn: "messages:list", args: { channel: "x" } });
    await c.waitFor(is("qres"));
    expect(c.frames).toMatchObject([{ t: "err", qid: 1, code: "FunctionNotFound" }]);
  });

  // Else the deploy resets the shard, the client sends the first one again, and it lands on top of what came after it.
  it("a mutation that waits is refused before a later one of its socket runs: their order stays, also over the deploy", async () => {
    const shard = await old("org:behind-order");
    const clientId = "order";
    const c = await socket(shard);
    await hello(c, clientId);
    const sent = [
      { t: "mut", mid: 1, fn: "next:add", args: { body: "first" } },
      { t: "mut", mid: 2, fn: "messages:send", args: { channel: "x", body: "second" } },
      { t: "mut", mid: 3, fn: "next:add", args: { body: "third" } },
    ] as const;
    for (const m of sent) c.send(m);
    expect(await c.waitFor((m) => m.t === "mres" && m.mid === 2)).toMatchObject({ ok: true });
    const answered = c.frames.filter(is("mres"));
    c.close();
    await evicted(shardStub(shard));
    // As the client does: what had no answer, on the next socket.
    const again = await socket(shard);
    await hello(again, clientId);
    for (const m of sent) if (m.mid !== 2 && !answered.some((a: any) => a.mid === m.mid)) again.send(m);
    expect(await again.waitFor((m) => m.t === "mres" && m.mid === 3)).toMatchObject({ ok: true });
    expect(await runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT * FROM messages ORDER BY rowid").toArray().map((r) => /first|second|third/.exec(JSON.stringify(r))?.[0]))).toEqual(["second", "third"]);
    expect(answered).toMatchObject([{ mid: 1, ok: false, error: deploying }]);
  });

  /** The client is back after the deploy, and sends again what it has no answer to: these, in their order. */
  const again = async (shard: string, clientId: string, muts: ReadonlyArray<Parameters<Awaited<ReturnType<typeof socket>>["send"]>[0] & { mid: number }>, features?: string[]) => {
    await evicted(shardStub(shard));
    const c = await socket(shard);
    await hello(c, clientId, "good:ann", features);
    for (const m of muts) c.send(m);
    const answers = [];
    for (const m of muts) answers.push(await c.waitFor((x) => x.t === "mres" && x.mid === m.mid));
    c.close();
    return answers;
  };
  const bodies = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT * FROM messages ORDER BY rowid").toArray().map((r) => /first|second/.exec(JSON.stringify(r))?.[0] ?? "other"));
  const first = { t: "mut", mid: 1, fn: "next:add", args: { body: "first" } } as const;
  const second = { t: "mut", mid: 2, fn: "messages:send", args: { channel: "x", body: "second" } } as const;

  // As many commits as the change log has versions: what was only in its rows is gone then.
  it.each([["a client that acknowledges", ["ack"], 0], ["one that does not", [], 0], ["a client that comes back late", ["ack"], 6]] as const)("%s and lost every answer: the one that was refused stays refused after the deploy", async (_who, features, commits) => {
    const shard = await old(`org:behind-lost-${features.length}-${commits}`);
    const c = await socket(shard);
    await hello(c, "lost", "good:ann", [...features]);
    for (const m of [first, second]) c.send(m);
    await c.waitFor((m) => m.t === "mres" && m.mid === 2);
    c.close();
    for (let i = 0; i < commits; i++) expect(await shardStub(shard).mutation(shard, "messages:send", { channel: "x", body: "other" }, null)).toMatchObject({ ok: true });
    expect(await again(shard, "lost", [first, second], [...features])).toMatchObject([{ ok: false, error: deploying }, { ok: true }]);
    expect((await bodies(shard)).filter((b) => b !== "other")).toEqual(["second"]);
  });

  it("one whose socket closed before a later one of it had its turn: refused after the deploy, since that one ran", async () => {
    const shard = await old("org:behind-gone");
    type Checks = { verifyToken(...a: unknown[]): Promise<unknown>; sockets: Map<string, unknown> };
    const proto = await runInDurableObject(shardStub(shard), (i) => Object.getPrototypeOf(i) as Checks);
    const c = await socket(shard);
    await hello(c, "gone", "good:ann");
    let go!: () => void;
    const check = proto.verifyToken;
    const spy = vi.spyOn(proto, "verifyToken").mockImplementation(async function (this: Checks, ...a) {
      await new Promise<void>((r) => (go = r));
      return check.apply(this, a);
    });
    try {
      c.send(first);
      c.send({ t: "auth", token: "good:ann" });
      c.send(second);
      await vi.waitFor(() => expect(spy).toHaveBeenCalled(), SOON);
      c.close();
      await vi.waitFor(async () => expect(await runInDurableObject(shardStub(shard), (i) => (i as unknown as Checks).sockets.size)).toBe(0), SOON);
      await runInDurableObject(shardStub(shard), () => go());
      await vi.waitFor(async () => expect(await bodies(shard)).toEqual(["second"]), SOON);
    } finally {
      spy.mockRestore();
    }
    expect(await again(shard, "gone", [first, second])).toMatchObject([{ ok: false, error: deploying }, { ok: true }]);
    expect(await bodies(shard)).toEqual(["second"]);
  });

  it("one more than the shard holds is refused at once, and stays refused", async () => {
    const shard = await old("org:behind-full");
    await runInDurableObject(shardStub(shard), (i) => {
      for (let n = 0; n < 1_000; n++) (i as unknown as { heldBehind: Set<object> }).heldBehind.add({ sid: "another", frame: { t: "err" } });
    });
    const c = await socket(shard);
    await hello(c, "full", "good:ann");
    c.send(first);
    expect(await c.waitFor(is("mres"))).toMatchObject({ mid: 1, ok: false, error: deploying });
    c.close();
    expect(await again(shard, "full", [first])).toMatchObject([{ ok: false, error: deploying }]);
  });

  it("one alone that had no answer runs once after the deploy, and once only", async () => {
    const shard = await old("org:behind-alone");
    const c = await socket(shard);
    await hello(c, "alone", "good:ann", ["query"]);
    c.send(first);
    c.send({ t: "q", qid: 9, fn: "messages:list", args: { channel: "x" } });
    await c.waitFor(is("qres"));
    c.close();
    expect(await again(shard, "alone", [first])).toMatchObject([{ ok: true }]);
    expect(await again(shard, "alone", [first])).toMatchObject([{ ok: true }]);
    expect(await bodies(shard)).toEqual(["first"]);
  });

  it("a subscription's error that waits goes with it: `unsub`, another `sub` of its qid, a socket that closed", async () => {
    const shard = await old("org:behind-replaced");
    const held = () => runInDurableObject(shardStub(shard), (i) => (i as unknown as { heldBehind: Set<object> }).heldBehind.size);
    const c = await socket(shard);
    await hello(c, undefined, undefined, ["query"]);
    const flushed = async (qid: number) => {
      c.send({ t: "q", qid, fn: "messages:list", args: { channel: "x" } });
      await c.waitFor((m) => m.t === "qres" && m.qid === qid);
    };
    c.send({ t: "sub", qid: 1, fn: "next:count", args: {} });
    c.send({ t: "sub", qid: 2, fn: "next:count", args: {} });
    c.send({ t: "sub", qid: 3, fn: "next:count", args: {} });
    await flushed(10);
    expect(await held()).toBe(3);
    c.send({ t: "unsub", qid: 1 });
    c.send({ t: "auth", token: "good:bob" });
    c.send({ t: "sub", qid: 1, fn: "messages:list", args: { channel: "x" } });
    c.send({ t: "sub", qid: 2, fn: "messages:list", args: { channel: "x" } });
    await flushed(11);
    expect(await held()).toBe(1);
    c.close();
    await vi.waitFor(async () => expect(await held()).toBe(0), SOON);
  });

  it("opened by a Worker of the shard's version: at once, as ever", async () => {
    const c = await socket(await old("org:behind-socket-same"), "test-version-1");
    await hello(c);
    c.send({ t: "sub", qid: 1, fn: "next:count", args: {} });
    expect(await c.waitFor(is("err"))).toMatchObject({ code: "FunctionNotFound", qid: 1 });
  });
});

// The one wait on the real clock (about 10 s), of all side by side: nothing ends it but the time.
describe.concurrent("two versions side by side for longer than that: a clear error", () => {
  const shards = ["org:behind-long-http", "org:behind-long-fan", "org:behind-long-socket", "org:behind-long-order"];
  beforeAll(async () => {
    for (const s of shards) await old(s);
  });

  it("over HTTP: 503 and Retry-After, after 7 tries at most, and nothing ran", async () => {
    const seen: Seen = [];
    expect(await post("mutation", { fn: "next:add", args: { body: "a" }, shard: shards[0] }, { seen })).toMatchObject({ status: 503, retryAfter: "5", body: { ok: false, error: deploying } });
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.length).toBeLessThanOrEqual(7);
    expect(await rows(shards[0]!)).toBe(0);
  });

  it("an action: its call throws Unavailable, and the calls after it do not wait again", async () => {
    const seen: Seen = [];
    const e = envOf({ seen });
    const runner = new ActionRunner(nextConfig, e, (s) => e.SHARD.get(env.SHARD.idFromName(s)) as unknown as ShardApi);
    const run = () => runner.run("next:call", { body: "a" }, shards[1]!, null, { internal: true });
    expect(await run()).toMatchObject({ ok: false, error: deploying });
    // (What the first call left of the 10 s, when its next wait was longer than that, goes to the next ones.)
    const { until } = (runner as unknown as { behind: { until: number } }).behind;
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(until), { timeout: BEHIND_MS });
    const tries = async () => {
      const before = seen.length;
      expect(await run()).toMatchObject({ ok: false, error: deploying });
      return seen.length - before;
    };
    expect([await tries(), await tries()]).toEqual([1, 1]);
    expect(await rows(shards[1]!)).toBe(0);
  });

  it("over a socket: a mutation refused after the 10 s stays refused, for a later one may follow it", async () => {
    const shard = shards[3]!;
    const open = async () => {
      const c = await connect(shard, { worker: (r) => next.fetch(r, envOf(), createExecutionContext()) });
      await hello(c, "long", undefined, ["ack"]);
      return c;
    };
    const mut = { t: "mut", mid: 1, fn: "next:add", args: { body: "first" } } as const;
    const c = await open();
    c.send(mut);
    expect(await c.waitFor(is("mres"), BEHIND_MS + 8_000)).toMatchObject({ mid: 1, ok: false, error: deploying });
    c.send({ t: "mut", mid: 2, fn: "messages:send", args: { channel: "x", body: "second" } });
    expect(await c.waitFor(is("mres"))).toMatchObject({ mid: 2, ok: true });
    c.close();
    await evicted(shardStub(shard));
    const again = await open();
    again.send(mut);
    expect(await again.waitFor(is("mres"))).toMatchObject({ mid: 1, ok: false, error: deploying });
    expect(await rows(shard)).toBe(1);
  });

  it("over a socket: a query's frame is held, the ones after it are not, and then it is refused", async () => {
    const c = await connect(shards[2]!, { worker: (r) => next.fetch(r, envOf(), createExecutionContext()) });
    await hello(c, undefined, undefined, ["query"]);
    c.send({ t: "sub", qid: 1, fn: "next:count", args: {} });
    c.send({ t: "q", qid: 3, fn: "next:count", args: {} });
    // Given up, and its qid goes to another one (as another user's subscription may): no error follows its value.
    c.send({ t: "sub", qid: 7, fn: "next:count", args: {} });
    c.send({ t: "unsub", qid: 7 });
    c.send({ t: "auth", token: "good:bob" });
    c.send({ t: "sub", qid: 7, fn: "messages:list", args: { channel: "y" } });
    expect(await c.waitFor((m) => m.t === "snap" && m.qid === 7)).toMatchObject({ value: [] });
    // A name that nobody has: the shard cannot know that.
    c.send({ t: "sub", qid: 5, fn: "next:nothing", args: {} });
    c.send({ t: "mut", mid: 6, fn: "messages:send", args: { channel: "x", body: "after" } });
    // The mutation after them runs at once.
    expect(await c.waitFor(is("mres"))).toMatchObject({ mid: 6, ok: true });
    c.send({ t: "mut", mid: 2, fn: "next:add", args: { body: "a" } });
    c.send({ t: "q", qid: 4, fn: "messages:list", args: { channel: "x" } });
    // The last one's answer: the others had their turn, and none was answered.
    expect(await c.waitFor(is("qres"))).toMatchObject({ qid: 4, ok: true });
    expect(c.frames).toEqual([]);
    const long = BEHIND_MS + 8_000;
    expect(await c.waitFor(is("err"), long)).toMatchObject({ qid: 1, ...deploying });
    expect(await c.waitFor(is("qres"), long)).toMatchObject({ qid: 3, ok: false, error: deploying });
    expect(await c.waitFor(is("err"), long)).toMatchObject({ qid: 5, ...deploying });
    expect(await c.waitFor(is("mres"), long)).toMatchObject({ mid: 2, ok: false, error: deploying });
    expect(c.frames).toEqual([]);
    expect(await rows(shards[2]!)).toBe(1);
  });
});

it("the actions that one alarm runs share one wait, and the next alarm has its own", async () => {
  const to = await old("org:behind-alarm-to");
  const { dispatchAction: _, ...here } = nextConfig;
  const from = shardStub("org:behind-alarm");
  setEmberConfig(here);
  await from.status("org:behind-alarm");
  await catalogued("org:behind-alarm");
  alwaysByHand(from);
  await runInDurableObject(from, (i) => void ((i as unknown as { env: object }).env = envOf()));
  // Each asks once here: what the calls of one wait share is the test below.
  const ask = vi.spyOn(BehindWait.prototype, "ask").mockImplementation((call) => call());
  try {
    const waits = async () => {
      ask.mockClear();
      for (let i = 0; i < 3; i++) await from.enqueueJob("org:behind-alarm", { fn: "next:send", args: { to }, kind: "action", maxAttempts: 1 });
      await vi.waitFor(async () => {
        await runAlarm(from);
        expect(ask).toHaveBeenCalledTimes(3);
      }, { timeout: 10_000 });
      return new Set(ask.mock.contexts);
    };
    const [first, second] = [await waits(), await waits()];
    expect([first.size, second.size, new Set([...first, ...second]).size]).toEqual([1, 1, 2]);
    expect(await rows(to)).toBe(0);
  } finally {
    ask.mockRestore();
  }
});

it("BehindWait: calls side by side share one limit, and none waits past it", async () => {
  const random = vi.spyOn(Math, "random");
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  try {
    const wait = new BehindWait();
    let calls = 0;
    const start = Date.now();
    random.mockReturnValue(0); // the shortest waits, so the most tries
    const ask = () => wait.ask(async () => (calls++, "behind"), () => true);
    const all = Promise.all(Array.from({ length: 5 }, ask));
    await vi.advanceTimersByTimeAsync(BEHIND_MS);
    await all;
    expect(calls).toBe(5 * 7);
    calls = 0;
    vi.setSystemTime(start + BEHIND_MS);
    await ask();
    expect(calls).toBe(1);
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});
