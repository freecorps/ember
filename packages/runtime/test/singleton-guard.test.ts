// Singleton guard (PLAN D16, #221): a request routed to a non-global shard makes no call to a singleton Durable
// Object (`global:main`, System, Auth) in steady state. Every singleton RPC is counted where it is made (the Worker or
// a DO, singletons.ts), so this file counts the isolate's singleton RPCs around each scenario, on a warm shard and on
// a cold one that registered before (evicted), and asserts EXACT counts: zero, except for the entries of ALLOWED,
// each with its reason and the issue that removes it (or "by design").
import { createExecutionContext, env, evictDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { action, defineSchema, defineTable, mutation, tmpKey, v, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { ActionRunner, createEmberWorker, type ActionJobMessage, type EmberConfig, type IndexMessage, type R2EventMessage, type ShardApi, type VectorizeLike } from "../src/index.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { SINGLETON_HOOK, singletonScope, singletonScopesAvailable, singletonTotals, type SingletonCounts } from "../src/singletons.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { appWithoutScreens } from "./components-app.ts";
import { api, connect, hello, is, shardStub, sleep } from "./helpers.ts";
import worker, { config, probes } from "./worker.ts";

type Calls = { counts: SingletonCounts; calls: string[] };
const NONE: Calls = { counts: { global: 0, system: 0, auth: 0 }, calls: [] };

/**
 * The singleton RPCs allowed off the steady state, with exact counts. Shrinks as the issues land: the test that uses
 * an entry fails once its call is gone, and the entry goes with it.
 */
const ALLOWED = {
  firstRegistration: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.registerShard"] },
    reason: "a shard's first contact registers it in global:main's shard catalog (once; re-registered daily in the background)",
    removedBy: "#218",
  },
  sessionCheck: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.sessionLookup"] },
    reason: "a bearer token that is not a JWT (a session token) is looked up in the Auth DO",
    removedBy: "#217",
  },
  routedToGlobal: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.query"] },
    reason: "a function explicitly routed to global:main runs there",
    removedBy: "by design",
  },
  ctxShards: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.shardDirectory"] },
    reason: "ctx.shards.list reads the shard catalog, which lives in global:main",
    removedBy: "by design (paged, rare: fan-outs and admin)",
  },
  admin: {
    expect: { counts: { global: 0, system: 1, auth: 0 }, calls: ["system.state"] },
    reason: "admin endpoints read the System DO (cron state, restore journal)",
    removedBy: "by design",
  },
  crons: {
    expect: { counts: { global: 0, system: 1, auth: 0 }, calls: ["system.tick"] },
    reason: "the Cron Trigger wakes the System DO, which dispatches the due crons",
    removedBy: "by design",
  },
} satisfies Record<string, { expect: Calls; reason: string; removedBy: string }>;

/** Time for background work (registration, group commit, alarms) to finish before and after a measure. */
const SETTLE_MS = 150;

/** The singleton RPCs this isolate made while `fn` ran (and settled), with their `<kind>.<method>` in order. */
async function singletonCalls(fn: () => Promise<unknown>): Promise<Calls> {
  await sleep(SETTLE_MS);
  const before = singletonTotals();
  await fn();
  await sleep(SETTLE_MS);
  const after = singletonTotals();
  const counts = { global: after.counts.global - before.counts.global, system: after.counts.system - before.counts.system, auth: after.counts.auth - before.counts.auth };
  const n = counts.global + counts.system + counts.auth;
  return { counts, calls: n ? after.recent.slice(-n) : [] };
}

async function until<T>(f: () => Promise<T> | T, ok: (x: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const x = await f();
    if (ok(x)) return x;
    if (Date.now() > end) throw new Error(`until: timed out (last: ${JSON.stringify(x)})`);
    await sleep(20);
  }
}

let n = 0;
const newShard = () => `guard:${Date.now()}-${n++}`;
const labels = async (shard: string): Promise<string[]> => ((await api("query", { fn: "runs:list", args: {}, shard })).body.value as Array<{ label: string }>).map((r) => r.label);

/** First contact (registration with global:main, the allowed call) done and settled: the shard is warm. */
async function registered(shard: string): Promise<void> {
  expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard }))).toEqual(ALLOWED.firstRegistration.expect);
}

async function postAction(fn: string, args: unknown, shard: string) {
  const res = await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard }) });
  return (await res.json()) as { ok: boolean; value?: unknown; error?: unknown };
}

/** Runs the action jobs the shard handed to the queue (`dispatchAction` → probes.actions) through the Worker's consumer. */
async function deliverActionJobs(shard: string): Promise<number> {
  const mine = probes.actions.filter((m) => m.shard === shard);
  probes.actions = probes.actions.filter((m) => m.shard !== shard);
  for (const msg of mine) {
    const message = { id: msg.jobId, body: msg, attempts: 1, timestamp: new Date(), ack: () => undefined, retry: () => undefined };
    await worker.queue({ queue: "ember-actions", messages: [message] } as unknown as MessageBatch<ActionJobMessage>, env as never, {} as ExecutionContext);
  }
  return mine.length;
}

const enc = new TextEncoder();
const sha256 = async (data: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Steady-state scenarios: each runs on a registered shard, warm and then cold (evicted). `i` keeps runs apart. */
const scenarios: Array<{ name: string; run: (shard: string, i: number) => Promise<void> }> = [
  {
    name: "sharded query (HTTP)",
    run: async (shard) => {
      expect((await api("query", { fn: "runs:list", args: {}, shard })).body.ok).toBe(true);
    },
  },
  {
    name: "sharded mutation (HTTP)",
    run: async (shard, i) => {
      expect((await api("mutation", { fn: "runs:add", args: { label: `m${i}` }, shard })).body.ok).toBe(true);
    },
  },
  {
    name: "sharded action (HTTP): mutation, queries, scheduler, nested action",
    run: async (shard, i) => {
      expect(await postAction("actions:combo", { channel: `a${i}` }, shard)).toMatchObject({ ok: true });
    },
  },
  {
    name: "WebSocket subscription and its update",
    run: async (shard, i) => {
      const c = await connect(shard);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "runs:list", args: {} });
      await c.waitFor(is("snap", (m) => m.qid === 1));
      c.send({ t: "mut", mid: `w${i}`, fn: "runs:add", args: { label: `ws${i}` } });
      await c.waitFor(is("mres", (m) => m.mid === `w${i}`));
      await c.waitFor(is("patch"));
      c.close();
    },
  },
  {
    name: "scheduled mutation job (alarm)",
    run: async (shard, i) => {
      await api("mutation", { fn: "jobs:schedule", args: { items: [{ delayMs: 0, label: `job${i}` }] }, shard });
      await until(() => labels(shard), (l) => l.includes(`job${i}`));
    },
  },
  {
    name: "scheduled action job through the Queue",
    run: async (shard, i) => {
      await api("mutation", { fn: "jobs:schedule", args: { items: [{ fn: "actions:record", delayMs: 0, args: { label: `q${i}` } }] }, shard });
      await until(() => probes.actions.filter((m) => m.shard === shard).length, (k) => k > 0);
      expect(await deliverActionJobs(shard)).toBe(1);
      await until(() => labels(shard), (l) => l.includes(`q${i}`));
    },
  },
  {
    name: 'scheduled action job with dispatch: "shard"',
    run: async (shard, i) => {
      await api("mutation", { fn: "jobs:schedule", args: { items: [{ fn: "actions:local", delayMs: 0, args: { label: `local${i}` } }] }, shard });
      await until(() => labels(shard), (l) => l.includes(`local${i}`));
    },
  },
  {
    name: "file upload and its confirmation (endpoint and R2 event)",
    run: async (shard, i) => {
      const data = enc.encode(`guard file ${shard} ${i}`);
      const ticket = (await api("mutation", { fn: "files:generate", args: { contentType: "text/plain", size: data.length, sha256: await sha256(data) }, shard })).body.value as { url: string; headers?: Record<string, string>; storageId: string; token: string };
      expect((await SELF.fetch(`http://ember${ticket.url}`, { method: "PUT", headers: ticket.headers ?? {}, body: data })).status).toBe(200);
      const confirm = await SELF.fetch("http://ember/api/storage/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shard, storageId: ticket.storageId, token: ticket.token }) });
      expect(confirm.status).toBe(200);
      // An upload confirmed by its R2 event notification (queue): the presigned path.
      const t = (await api("mutation", { fn: "files:generate", args: { contentType: "text/plain" }, shard })).body.value as { storageId: string };
      await env.EMBER_FILES.put(tmpKey(shard, t.storageId), data, { httpMetadata: { contentType: "text/plain" } });
      const acked: string[] = [];
      const body: R2EventMessage = { account: "a", bucket: "b", action: "PutObject", object: { key: tmpKey(shard, t.storageId), size: data.length, eTag: "x" } };
      const ctx = createExecutionContext();
      await worker.queue({ queue: "ember-test-files", messages: [{ id: "1", timestamp: new Date(), attempts: 1, body, ack: () => acked.push("1"), retry: () => undefined }], ackAll() {}, retryAll() {} } as never, env as never, ctx);
      await waitOnExecutionContext(ctx);
      expect(acked).toEqual(["1"]);
    },
  },
];

describe("singleton guard (PLAN D16): steady state makes no singleton RPC", () => {
  it("per-operation scopes are available here (nodejs_compat)", () => {
    expect(singletonScopesAvailable()).toBe(true);
  });

  for (const s of scenarios) {
    it(`${s.name}: 0 on a warm shard and 0 on a cold registered one`, async () => {
      const shard = newShard();
      await registered(shard);
      expect(await singletonCalls(() => s.run(shard, 1)), "warm").toEqual(NONE);
      await evictDurableObject(shardStub(shard));
      expect(await singletonCalls(() => s.run(shard, 2)), "cold").toEqual(NONE);
      expect(await singletonCalls(() => s.run(shard, 3)), "warm again").toEqual(NONE);
    });
  }
});

describe("singleton guard: the allowed calls, counted exactly", () => {
  it(`first registration (${ALLOWED.firstRegistration.removedBy}): one registerShard, once per shard`, async () => {
    const shard = newShard();
    await registered(shard);
    await evictDurableObject(shardStub(shard));
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard }))).toEqual(NONE);
  });

  it(`a function routed to global:main (${ALLOWED.routedToGlobal.removedBy})`, async () => {
    // Settled first: global:main never registers itself.
    await api("query", { fn: "runs:list", args: {}, shard: "global:main" });
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard: "global:main" }))).toEqual(ALLOWED.routedToGlobal.expect);
  });

  it(`ctx.shards (${ALLOWED.ctxShards.removedBy})`, async () => {
    const cfg: EmberConfig = { ...config, functions: { ...config.functions, guard: { listShards: action({ handler: async (ctx: ActionCtx) => (await ctx.shards.list("guard", { limit: 1 })).shards.length }) } } };
    const runner = new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
    let out: { ok: boolean } | undefined;
    expect(await singletonCalls(async () => (out = await runner.run("guard:listShards", {}, "guard:fanout", null, { internal: true })))).toEqual(ALLOWED.ctxShards.expect);
    expect(out).toMatchObject({ ok: true });
  });

  it(`admin endpoints (${ALLOWED.admin.removedBy})`, async () => {
    const res = await singletonCalls(async () => expect((await SELF.fetch("http://ember/api/_ember/crons", { headers: { authorization: "Bearer admin-secret" } })).status).toBe(200));
    expect(res).toEqual(ALLOWED.admin.expect);
  });

  it(`crons (${ALLOWED.crons.removedBy})`, async () => {
    // The crons' shard (worker.ts: `org:crons`) contacted first: its own first registration is not the cron's.
    await api("query", { fn: "runs:list", args: {}, shard: "org:crons" });
    // A minute the `every-5` cron matches.
    const scheduledTime = Math.floor(Date.now() / 300_000) * 300_000;
    const ctx = createExecutionContext();
    const res = await singletonCalls(async () => {
      await worker.scheduled({ scheduledTime, cron: "* * * * *", noRetry() {} } as ScheduledController, env as never, ctx);
      await waitOnExecutionContext(ctx);
    });
    expect(res).toEqual(ALLOWED.crons.expect);
  });

  it(`non-JWT session checks (${ALLOWED.sessionCheck.removedBy}): @freecorps/ember-auth's stub goes through the runtime's hook`, async () => {
    // What `authStub` (packages/auth/src/stub.ts) does with the hook: here over a stand-in namespace (no Auth DO in
    // this Worker); packages/auth/test/stub.test.ts covers its side.
    const hook = (globalThis as unknown as Record<symbol, ((kind: "auth", stub: object) => object) | undefined>)[SINGLETON_HOOK];
    expect(typeof hook).toBe("function");
    const ns = { idFromName: (name: string) => name, get: () => ({ sessionLookup: async () => null }) };
    const stub = hook!("auth", ns.get()) as { sessionLookup(): Promise<null> };
    expect(await singletonCalls(() => stub.sessionLookup())).toEqual(ALLOWED.sessionCheck.expect);
  });
});

describe("singleton guard: counts land in the execution data point", () => {
  it("doubles 10..12 carry the operation's global / system / auth RPCs; 0 in steady state", async () => {
    const points: Array<{ blobs?: (string | null)[]; doubles?: number[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    try {
      const shard = newShard();
      await registered(shard);
      points.length = 0;
      await api("query", { fn: "runs:list", args: {}, shard });
      await api("query", { fn: "runs:list", args: {}, shard: "global:main" });
      const byShard = (s: string) => points.filter((p) => p.blobs?.[7] === s && p.blobs?.[3] === "runs:list").map((p) => p.doubles?.slice(9));
      expect(byShard(shard)).toEqual([[0, 0, 0]]);
      expect(byShard("global:main")).toEqual([[1, 0, 0]]);
      // An action's own point (the Worker writes it): its ctx.shards call.
      points.length = 0;
      const cfg: EmberConfig = { ...config, functions: { ...config.functions, guard: { listShards: action({ handler: async (ctx: ActionCtx) => (await ctx.shards.list("guard", { limit: 1 })).shards.length }) } } };
      const runner = new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
      await singletonScope(() => runner.run("guard:listShards", {}, "guard:fanout", null, { internal: true }), true);
      expect(points.filter((p) => p.blobs?.[3] === "guard:listShards").map((p) => p.doubles?.slice(9))).toEqual([[1, 0, 0]]);
    } finally {
      setMetricsSink(null);
    }
  });
});

// ---------------------------------------------------------------------------------------------- external indexes

const indexSchema = defineSchema({ tables: { notes: defineTable({ lang: v.string(), vec: v.array(v.number()) }).vectorIndex("by_vec", { vectorField: "vec", dimensions: 32, filterFields: ["lang"] }) } });
const sent: IndexMessage[] = [];
const vectors = new Map<string, unknown>();
const vectorize: VectorizeLike = {
  async upsert(vs) {
    for (const x of vs) vectors.set(x.id, x);
    return { mutationId: "m" };
  },
  async deleteByIds(ids) {
    for (const id of ids) vectors.delete(id);
    return { mutationId: "d" };
  },
  async query() {
    return { matches: [] };
  },
};
const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const indexConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: indexSchema,
  functions: { notes: { add: mutation({ args: { lang: v.string(), vec: v.array(v.number()) }, handler: (ctx: MutationCtx, a: { lang: string; vec: number[] }) => ctx.db.insert("notes", a) }) } },
  externalIndexes: { env: () => ({ EMBER_INDEXING: { sendBatch: async (ms: Array<{ body: IndexMessage }>) => void sent.push(...ms.map((m) => m.body)) }, EMBER_VEC__notes__by_vec: vectorize }) },
};

describe("singleton guard: an index outbox flush", () => {
  afterAll(() => setEmberConfig(config));

  it("mutation → outbox → queue → consumer → acks: 0 on a warm and on a cold registered shard", async () => {
    const indexWorker = createEmberWorker(indexConfig); // shards constructed from here on run this config
    const shard = `notes:guard-${Date.now()}`;
    const stub = shardStub(shard) as unknown as ShardApi & { inspect(): Promise<{ outbox: { pending: number; inFlight: number } }> };
    const add = (i: number) => stub.mutation(shard, "notes:add", { lang: "pt", vec: [i, 1, ...new Array<number>(30).fill(0)] }, null, true);
    const flush = async (i: number) => {
      const out = await add(i);
      expect(out.ok).toBe(true);
      await until(() => sent.length, (k) => k > 0);
      const msgs = sent.splice(0);
      const acked: string[] = [];
      await indexWorker.queue(
        { queue: "ember-test-indexing", messages: msgs.map((body, k) => ({ id: String(k), timestamp: new Date(), attempts: 1, body, ack: () => acked.push(String(k)), retry: () => undefined })), ackAll() {}, retryAll() {} } as unknown as MessageBatch<IndexMessage>,
        env as never,
        {} as ExecutionContext,
      );
      expect(acked).toHaveLength(msgs.length);
      await until(async () => (await stub.inspect()).outbox, (o) => o.pending + o.inFlight === 0);
    };
    expect(await singletonCalls(() => flush(0))).toEqual(ALLOWED.firstRegistration.expect);
    expect(await singletonCalls(() => flush(1)), "warm").toEqual(NONE);
    await evictDurableObject(shardStub(shard));
    expect(await singletonCalls(() => flush(2)), "cold").toEqual(NONE);
    expect(vectors.size).toBe(3);
  });
});
