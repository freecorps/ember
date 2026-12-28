// Singleton guard (PLAN D16, #221): a request routed to a non-global shard makes no call to a singleton Durable
// Object (`global:main`, System, Auth) in steady state. Every singleton RPC is counted where it is made (the Worker or
// a DO, singletons.ts), so this file counts the isolate's singleton RPCs around each scenario, on a warm shard and on
// a cold one that registered before (evicted), and asserts EXACT counts: zero, except for the entries of ALLOWED
// (singleton-allowlist.ts), each with its reason and the issue that removes it (or "by design").
//
// What this Worker cannot show, and where it is shown instead: the real Auth DO (session tokens, the JWKS fetch of a
// fresh verifier) and a replication target kind of Better Auth organizations are in
// examples/files-auth-jobs/test/singletons.test.ts. A cold Worker isolate (its module-level caches, such as a
// verifier's JWKS, reset) cannot be made here: Durable Objects are evicted, the test's own isolate stays; the JWKS
// entry is therefore measured on a fresh verifier, which is what a new isolate starts with.
//
// Two layouts, each with its own exact expectations (#218 slice 8, D-87): the file runs in two Vitest projects.
// - `runtime` (the build that ships, no test knobs): an environment created before slice 8, the catalog in
//   global:main (`global` layout) and `.replicated()` tables pushed: ALLOWED's `global` entries (first and daily
//   registration with global:main, ctx.shards reading its catalog).
// - `replicas` (the directory's and the replicated tables' test knobs, vitest.config.ts): a NEW environment as
//   `ember deploy` creates one, born bucketed (`dirTest.layout = buckets:32:iguard:born`) and in the pull layout
//   (#220 slice 3). A shard registers in its bucket (not a singleton): first and daily registration are 0 there.
//   What a bucket owes the root is ALLOWED_BUCKETS': one `root.dirOccupy` per bucket WAKE (its re-assertion, catalog
//   §4.5 V1), in the bucket's own scope, and ctx.shards' `root.dirOccupancy` pages. A bucket's first contact for a
//   (kind, bucket) pair (`root.dirOccupy`, once per pair for good) is taken in setup for every kind a measure meets
//   (`occupy`) and measured on its own, exactly one per pair, by #218's acceptance criterion 1
//   (test/directory-acceptance-boots.test.ts). Every measure starts with every bucket awake and its boot's re-assertion
//   awaited (`wakeBuckets`), so a wake is in a window only where a test makes one (explicitly evicted).
import { createExecutionContext, env, evictDurableObject, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { action, bucketOf, defineApp, defineProjection, defineSchema, defineShard, defineTable, dueArgs, internalMutation, mutation, partitionOf, query, tmpKey, unsafeRef, v, type ActionCtx, type E2eeEnvelope, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { DIR_TEST_FLAG, dirTest } from "../src/directory.ts";
import { ActionRunner, createEmberWorker, shardStub as publicShardStub, type ActionJobMessage, type EmberConfig, type IndexMessage, type R2EventMessage, Shard, type ShardApi, type VectorizeLike } from "../src/index.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { countedStub, SINGLETON_HOOK, singletonCallsBetween, singletonScope, singletonScopesAvailable, singletonTotals } from "../src/singletons.ts";
import { gidxStub, shardStub as runtimeShardStub, singletonStub } from "../src/stubs.ts";
import { appWithoutScreens } from "./components-app.ts";
import { api, connect, evicted, hello, is, shardStub, sleep, soon, timersIn } from "./helpers.ts";
import { ALLOWED, ALLOWED_BUCKETS, NONE, type Calls } from "./singleton-allowlist.ts";
import worker, { config, probes } from "./worker.ts";

/** Time for background work (registration, group commit, alarms) to finish, after a measure and after work that none covers. */
const SETTLE_MS = 150;

/** This run's layout: a new environment (`buckets`, born) in the `replicas` project, else `global` (see the header). */
const BUCKETS = DIR_TEST_FLAG;
const N = 32;
const BORN = `buckets:${N}:iguard:born`;
const bucketStub = (b: number) => env.SHARD.get(env.SHARD.idFromName(`_dir:${b}`));

/**
 * Every bucket awake, its boot's re-assertion awaited (`buckets` only): a known state before a measure, so no wake
 * (an idle eviction's) lands in it unless the test makes one. A bucket that is running answers; one that is not boots
 * here, and its re-assertion is this setup's, not the measure's.
 */
async function wakeBuckets(): Promise<void> {
  if (!BUCKETS) return;
  for (let b = 0; b < N; b++) await runInDurableObject(bucketStub(b), (i: Shard) => i.reasserting);
}

/** What a test did outside a measure is over: a call it makes late is not the next measure's. */
const settled = () => sleep(SETTLE_MS);

/**
 * The singleton RPCs this isolate made while `fn` ran (and settled), with their `<kind>.<method>` in order. It ends with
 * `SETTLE_MS` in which nothing may call, so a measure right after another starts at once. After work that no measure covers,
 * `settled()` comes first; where that is forgotten, a late call is counted and fails the measure, it is not lost.
 */
async function singletonCalls(fn: () => Promise<unknown>): Promise<Calls> {
  await wakeBuckets();
  const before = singletonTotals();
  await fn();
  await sleep(SETTLE_MS);
  const after = singletonTotals();
  // `root` (the directory root, `buckets` only) only when counted: NONE and the `global` entries keep their shape.
  const root = (after.counts.root ?? 0) - (before.counts.root ?? 0);
  const counts = { global: after.counts.global - before.counts.global, system: after.counts.system - before.counts.system, auth: after.counts.auth - before.counts.auth, ...(root ? { root } : {}) };
  // By sequence number (throws rather than shorten the list): any call in the window is one this isolate made.
  return { counts, calls: singletonCallsBetween(before, after) };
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

/**
 * When the shard last registered, or null: `catalog_registered` (with global:main, `global`) or `dir_registered` (its
 * bucket's acknowledgement, `buckets`).
 */
const registeredAt = (shard: string) =>
  runInDurableObject(shardStub(shard), (_i, state: DurableObjectState) => {
    const row = state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", BUCKETS ? "dir_registered" : "catalog_registered").toArray()[0] as { v: string } | undefined;
    return row ? Number(row.v) : null;
  });

/** Evicts a shard once its registration is recorded (never mid-registration: a cold run would register again). */
async function evict(shard: string): Promise<void> {
  await until(() => registeredAt(shard), (at) => at !== null);
  await evicted(shardStub(shard));
}

/** A first contact's singleton RPCs: `global`, one registerShard (allowed); `buckets`, none (a bucket RPC, #218). */
const FIRST: Calls = BUCKETS ? NONE : ALLOWED.firstRegistration.expect;

/**
 * Every bucket of `kind` occupied in the root (`buckets` setup only): one shard per bucket registered, so no measure
 * below meets a (kind, bucket) pair's first contact with the root (criterion 1's test measures those, one per pair).
 */
async function occupy(kind: string): Promise<void> {
  const names: string[] = [];
  for (let b = 0; b < N; b++) {
    let i = 0;
    while (bucketOf(`${kind}:occ-${b}-${i}`, N) !== b) i++;
    names.push(`${kind}:occ-${b}-${i}`);
  }
  for (const s of names) await api("query", { fn: "runs:list", args: {}, shard: s });
  for (const s of names) await until(() => registeredAt(s), (at) => at !== null);
}

beforeAll(async () => {
  if (!BUCKETS) return;
  dirTest.layout = BORN;
  for (const kind of ["guard", "org", "team", "notes"]) await occupy(kind);
  await settled();
}, 60_000);
afterAll(() => {
  if (BUCKETS) delete dirTest.layout;
});

/** First contact (the registration: FIRST) done and settled: the shard is warm. */
async function registered(shard: string, first: () => Promise<unknown> = () => api("query", { fn: "runs:list", args: {}, shard })): Promise<void> {
  expect(await singletonCalls(first)).toEqual(FIRST);
  await until(() => registeredAt(shard), (at) => at !== null);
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

/** An ActionRunner over the test app plus `guard:listShards`, an action that reads the catalog (`ctx.shards.list`). */
function shardsRunner(): ActionRunner {
  const listShards = action({ handler: async (ctx: ActionCtx) => (await ctx.shards.list("guard", { limit: 1 })).shards.length });
  const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), guard: { listShards } } };
  return new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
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
      await evict(shard);
      expect(await singletonCalls(() => s.run(shard, 2)), "cold").toEqual(NONE);
      expect(await singletonCalls(() => s.run(shard, 3)), "warm again").toEqual(NONE);
    });
  }
});

describe("singleton guard: the allowed calls, counted exactly", () => {
  it.runIf(!BUCKETS)(`global: first registration (${ALLOWED.firstRegistration.removedBy}): one registerShard, once per shard`, async () => {
    const shard = newShard();
    await registered(shard);
    await evict(shard);
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard }))).toEqual(NONE);
  });

  it.runIf(!BUCKETS)(`global: daily re-registration (${ALLOWED.dailyRegistration.removedBy}): once the last registration is over a day old, one registerShard`, async () => {
    const shard = newShard();
    await registered(shard);
    // A day passes for this shard: its recorded registration moved back 25 hours (the clock it is compared to).
    const at = (await registeredAt(shard))!;
    await runInDurableObject(shardStub(shard), (_i, state: DurableObjectState) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'catalog_registered'", String(at - 25 * 3600_000)));
    await evictDurableObject(shardStub(shard));
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard }))).toEqual(ALLOWED.dailyRegistration.expect);
    await until(() => registeredAt(shard), (t) => t !== null && t > at);
    // Registered again: the next day's worth of requests make none, warm or cold.
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard })), "warm").toEqual(NONE);
    await evict(shard);
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard })), "cold").toEqual(NONE);
  });

  it.runIf(BUCKETS)("buckets: first registration (#218, no entry): none, by an HTTP query, a mutation and a WebSocket; once per shard", async () => {
    await registered(newShard());
    const m = newShard();
    await registered(m, () => api("mutation", { fn: "runs:add", args: { label: "first" }, shard: m }));
    const w = newShard();
    await registered(w, async () => {
      const c = await connect(w);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "runs:list", args: {} });
      await c.waitFor(is("snap", (x) => x.qid === 1));
      c.close();
    });
    await evict(m);
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard: m }))).toEqual(NONE);
  });

  it.runIf(BUCKETS)("buckets: daily re-registration (#218, no entry): a registered shard a day (and 30 days) later re-registers with nobody", async () => {
    const shard = newShard();
    await registered(shard);
    const at = (await registeredAt(shard))!;
    // The `buckets` layout has no 24 h path (catalog §4.3): only a generation bump re-registers (criterion 2's test).
    for (const days of [1, 30]) {
      dirTest.now = () => Date.now() + days * 86_400_000 + 3_600_000;
      try {
        await evictDurableObject(shardStub(shard));
        expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard })), `${days} d`).toEqual(NONE);
        expect(await registeredAt(shard), `${days} d`).toBe(at);
      } finally {
        delete dirTest.now;
      }
    }
  });

  it.runIf(BUCKETS)(`buckets: a bucket's wake (${ALLOWED_BUCKETS.bucketWake.removedBy}): exactly one root.dirOccupy, in the bucket's own scope (the shard's is 0); none while it is warm`, async () => {
    const points: Array<{ blobs?: (string | null)[]; doubles?: number[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    try {
      // Bucket 5 holds the pair (guard, 5) since setup; two new shards of it, each a first contact (no pair's).
      const b = 5;
      const inB = (tag: string) => {
        let i = 0;
        while (bucketOf(`guard:wake-${tag}-${i}`, N) !== b) i++;
        return `guard:wake-${tag}-${i}`;
      };
      const [first, second] = [inB("a"), inB("b")];
      await runInDurableObject(bucketStub(b), (i: Shard) => i.reasserting); // the setup's wake may still be at it
      points.length = 0;
      // Evicted explicitly, inside the measure: the first shard's registration wakes it, the wake re-asserts once.
      const woken = await singletonCalls(async () => {
        await evictDurableObject(bucketStub(b));
        expect((await api("query", { fn: "runs:list", args: {}, shard: first })).body.ok).toBe(true);
        await until(() => registeredAt(first), (at) => at !== null);
        await runInDurableObject(bucketStub(b), (i: Shard) => i.reasserting);
      });
      expect(woken).toEqual(ALLOWED_BUCKETS.bucketWake.expect);
      // Attribution: the shard's operation carries none (double13 = root), its bucket's registration none; the bucket's
      // own `_dir.reassert` point carries the one call.
      expect(points.filter((p) => p.blobs?.[7] === first && p.blobs?.[3] === "runs:list").map((p) => p.doubles?.slice(9))).toEqual([[0, 0, 0, 0]]);
      const bucketPoints = points.filter((p) => p.blobs?.[7] === `_dir:${b}`).map((p) => [p.blobs?.[3], ...p.doubles!.slice(9)]);
      expect(bucketPoints.sort()).toEqual([
        ["_dir.dirRegister", 0, 0, 0, 0],
        ["_dir.reassert", 0, 0, 0, 1],
      ]);
      // Warm: the second shard's registration reaches a running bucket, and nothing reaches the root.
      expect(await singletonCalls(async () => {
        expect((await api("query", { fn: "runs:list", args: {}, shard: second })).body.ok).toBe(true);
        await until(() => registeredAt(second), (at) => at !== null);
      })).toEqual(NONE);
    } finally {
      setMetricsSink(null);
    }
  });

  it(`a function routed to global:main (${ALLOWED.routedToGlobal.removedBy})`, async () => {
    // Settled first: global:main never registers itself.
    await api("query", { fn: "runs:list", args: {}, shard: "global:main" });
    await settled();
    expect(await singletonCalls(() => api("query", { fn: "runs:list", args: {}, shard: "global:main" }))).toEqual(ALLOWED.routedToGlobal.expect);
  });

  it.runIf(BUCKETS)(`buckets: global:main without its marker (${ALLOWED_BUCKETS.lostMarker.removedBy}): with a global index it asks the root once, and no later start does; without one it asks nothing and stays as it is`, async () => {
    const main = shardStub("global:main");
    const ask = () => api("query", { fn: "runs:list", args: {}, shard: "global:main" });
    const { global } = ALLOWED.routedToGlobal.expect.counts;
    const marker = () => runInDurableObject(main, (_i: Shard, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").one().v);
    await ask();
    await settled();
    // As in a migrated environment: a born one writes its marker itself.
    dirTest.layout = BORN.replace(":born", "");
    try {
      await runInDurableObject(main, (_i: Shard, s) => {
        s.storage.sql.exec("UPDATE _ember_rt_meta SET v = replace(v, '+catalog', '') WHERE k = 'rt_schema'");
        s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_open_record'");
      });
      await evictDurableObject(main);
      expect(await singletonCalls(ask)).toEqual(ALLOWED.routedToGlobal.expect);
      expect(await marker()).toMatch(/^\d+$/);
      const keys = defineTable({ k: v.string() }).index("by_k", ["k"], { global: true });
      setEmberConfig({ ...config, schema: defineSchema({ tables: { ...config.schema.tables, guard_keys: keys }, shards: config.schema.shards }) } as EmberConfig);
      await evictDurableObject(main);
      const { counts, calls } = ALLOWED_BUCKETS.lostMarker.expect;
      expect(await singletonCalls(ask)).toEqual({ counts: { ...counts, global }, calls: [...ALLOWED.routedToGlobal.expect.calls, ...calls] });
      // Written once the root has answered.
      expect(await until(marker, (m) => /\+catalog$/.test(String(m)))).toMatch(/\+catalog$/);
      await evictDurableObject(main);
      expect(await singletonCalls(ask)).toEqual(ALLOWED.routedToGlobal.expect);
    } finally {
      dirTest.layout = BORN;
      setEmberConfig(config);
      await evictDurableObject(main);
    }
  });

  it.runIf(!BUCKETS)(`global: ctx.shards (${ALLOWED.ctxShards.removedBy})`, async () => {
    const runner = shardsRunner();
    let out: { ok: boolean } | undefined;
    expect(await singletonCalls(async () => (out = await runner.run("guard:listShards", {}, "guard:fanout", null, { internal: true })))).toEqual(ALLOWED.ctxShards.expect);
    expect(out).toMatchObject({ ok: true });
  });

  it.runIf(BUCKETS)(`buckets: ctx.shards (${ALLOWED_BUCKETS.ctxShards.removedBy}): exactly one root.dirOccupancy per page, ⌈shards / page size⌉ pages, nothing else`, async () => {
    const kind = `gpage${Date.now()}_${n++}`;
    const shards = Array.from({ length: 7 }, (_, i) => `${kind}:s${i}`);
    // Registered in setup (a fresh kind: its pairs' first contacts with the root are not this measure's).
    for (const s of shards) await api("query", { fn: "runs:list", args: {}, shard: s });
    for (const s of shards) await until(() => registeredAt(s), (at) => at !== null);
    await settled();
    const pageAll = action({
      args: { limit: v.number() },
      handler: async (ctx: ActionCtx, a: { limit: number }) => {
        const seen: string[] = [];
        for (let cursor: string | null = null; ; ) {
          const p = await ctx.shards.list(kind, { limit: a.limit, cursor });
          seen.push(...p.shards.map((x) => x.shard));
          if (p.next === null) return seen;
          cursor = p.next;
        }
      },
    });
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), guard: { pageAll } } };
    const runner = new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
    const one = ALLOWED_BUCKETS.ctxShards.expect;
    for (const limit of [1, 3, 7, 10]) {
      const pages = Math.ceil(shards.length / limit);
      let out: unknown;
      const got = await singletonCalls(async () => (out = await runner.run("guard:pageAll", { limit }, "guard:fanout", null, { internal: true })));
      expect(out, `limit ${limit}`).toMatchObject({ ok: true, value: [...shards].sort() });
      expect(got, `limit ${limit}`).toEqual({ counts: { ...one.counts, root: pages * one.counts.root! }, calls: Array.from({ length: pages }, () => one.calls).flat() });
    }
  });

  it(`Auth commands (${ALLOWED.authCommands.removedBy}): one applyCommands per batch, from the alarm; 0 for a mutation that issues none`, async () => {
    const hook = (globalThis as unknown as Record<symbol, unknown>)[SINGLETON_HOOK] as (kind: string, method: string) => unknown;
    const issue = mutation({
      args: { n: v.number() },
      handler: (ctx: MutationCtx, a: { n: number }) => {
        for (let i = 0; i < a.n; i++) ctx.authCommands.user.update([{ field: "id", value: `u${i}` }], { name: "x" });
      },
    });
    const sent: Array<{ target: number; source: string; ids: string[] }> = [];
    const commands: NonNullable<NonNullable<EmberConfig["auth"]>["commands"]> = {
      // What `authStub` (packages/auth/src/stub.ts) does on the RPC; the real Auth DO's is counted in
      // examples/files-auth-jobs/test/singletons.test.ts.
      apply: async (_env, target, source, batch) => {
        hook("auth", "applyCommands");
        sent.push({ target, source, ids: batch.map((c) => c.id) });
        return batch.map((c) => ({ id: c.id, ok: true as const }));
      },
    };
    setEmberConfig({ ...config, functions: { ...(config.functions as Record<string, unknown>), guard: { issue } }, auth: { ...config.auth!, commands } });
    try {
      const shard = newShard();
      await registered(shard);
      // Every batch is out before the window's last pause: a second one leaves in an alarm turn of its own, after the first is answered.
      const run = (k: number) => async () => {
        const want = sent.length + Math.ceil(k / 32);
        expect((await api("mutation", { fn: "guard:issue", args: { n: k }, shard })).body).toMatchObject({ ok: true });
        await until(() => sent.length, (x) => x >= want);
      };
      expect(await singletonCalls(run(3)), "3 commands: one batch").toEqual(ALLOWED.authCommands.expect);
      expect(sent).toEqual([{ target: 0, source: shard, ids: [expect.any(String), expect.any(String), expect.any(String)] }]);
      expect(await singletonCalls(run(0)), "warm, no command").toEqual(NONE);
      await evict(shard);
      expect(await singletonCalls(run(0)), "cold, the tables there and empty").toEqual(NONE);
      // 33 commands: two batches of the pair, one after the other.
      const one = ALLOWED.authCommands.expect;
      expect(await singletonCalls(run(33)), "33 commands").toEqual({ counts: { ...one.counts, auth: 2 }, calls: [...one.calls, ...one.calls] });
      expect(sent.map((s) => s.ids.length)).toEqual([3, 32, 1]);
    } finally {
      setEmberConfig(config);
    }
  });

  it(`ctx.authAdmin (${ALLOWED.authAdmin.removedBy}): one call per read and per write of an action; 0 for an action that makes none`, async () => {
    const hook = (globalThis as unknown as Record<symbol, unknown>)[SINGLETON_HOOK] as (kind: string, method: string) => unknown;
    const use = action({
      args: { reads: v.number(), writes: v.number() },
      handler: async (ctx: ActionCtx, a: { reads: number; writes: number }) => {
        for (let i = 0; i < a.reads; i++) await ctx.authAdmin.user.findOne([{ field: "id", value: `u${i}` }]);
        for (let i = 0; i < a.writes; i++) await ctx.authAdmin.user.update([{ field: "id", value: `u${i}` }], { name: "x" });
      },
    });
    const commands: NonNullable<NonNullable<EmberConfig["auth"]>["commands"]> = {
      apply: async (_env, _target, _source, batch) => (hook("auth", "applyCommands"), batch.map((c) => ({ id: c.id, ok: true as const, result: {} }))),
      read: async () => (hook("auth", "readRows"), { ok: true as const, value: null }),
    };
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), guard: { use } }, auth: { ...config.auth!, commands } };
    const run = (args: { reads: number; writes: number }) => async () => {
      const runner = new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
      expect(await runner.run("guard:use", args, "global:main", null, { internal: true })).toMatchObject({ ok: true });
    };
    const { counts, calls } = ALLOWED.authAdmin.expect;
    expect(await singletonCalls(run({ reads: 1, writes: 0 }))).toEqual({ counts, calls });
    expect(await singletonCalls(run({ reads: 2, writes: 1 }))).toEqual({ counts: { ...counts, auth: 3 }, calls: [...calls, ...calls, "auth.applyCommands"] });
    expect(await singletonCalls(run({ reads: 0, writes: 0 }))).toEqual(NONE);
  });

  it(`admin endpoints (${ALLOWED.admin.removedBy})`, async () => {
    const res = await singletonCalls(async () => expect((await SELF.fetch("http://ember/api/_ember/crons", { headers: { authorization: "Bearer admin-secret" } })).status).toBe(200));
    expect(res).toEqual(ALLOWED.admin.expect);
  });

  it(`crons (${ALLOWED.crons.removedBy})`, async () => {
    // The crons' shard (worker.ts: `org:crons`) contacted first: its own first registration is not the cron's.
    await api("query", { fn: "runs:list", args: {}, shard: "org:crons" });
    await until(() => registeredAt("org:crons"), (at) => at !== null);
    await settled();
    // The last minute the `every-5` cron matches and no daily one does. Those run on the hour, and the component's `sweep`
    // (components-app.ts, 03:00 UTC) would add its own shard's first registration to the count.
    let scheduledTime = Math.floor(Date.now() / 300_000) * 300_000;
    if (scheduledTime % 3_600_000 === 0) scheduledTime -= 300_000;
    const ctx = createExecutionContext();
    const res = await singletonCalls(async () => {
      await worker.scheduled({ scheduledTime, cron: "* * * * *", noRetry() {} } as ScheduledController, env as never, ctx);
      await waitOnExecutionContext(ctx);
    });
    expect(res).toEqual(ALLOWED.crons.expect);
  });

  it(`@freecorps/ember-auth's calls (${ALLOWED.sessionCheck.removedBy}): the runtime's hook counts (kind, method) and cannot be replaced`, async () => {
    // What `authStub` (packages/auth/src/stub.ts) does on each Auth DO RPC; the real Auth DO's calls are counted in
    // examples/files-auth-jobs/test/singletons.test.ts.
    const g = globalThis as unknown as Record<symbol, unknown>;
    const hook = g[SINGLETON_HOOK] as (kind: string, method: string) => unknown;
    expect(typeof hook).toBe("function");
    expect(await singletonCalls(async () => hook("auth", "lookupSession"))).toEqual(ALLOWED.sessionCheck.expect);
    expect(await singletonCalls(async () => hook("auth", "getJwks"))).toEqual(ALLOWED.jwksFetch.expect);
    // Count only: no stub goes in or comes out, and nothing else in the isolate can swap it.
    expect(hook("auth", "lookupSession")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(g, SINGLETON_HOOK)).toMatchObject({ writable: false, configurable: false });
    expect(() => {
      g[SINGLETON_HOOK] = () => ({ forged: true });
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(g, SINGLETON_HOOK, { value: () => undefined })).toThrow(TypeError);
    expect(g[SINGLETON_HOOK]).toBe(hook);
  });
});

describe("singleton guard: a counted stub is still the stub", () => {
  it("property reads, conversions and JSON count nothing; methods stay the same function and still make the RPC", async () => {
    const shard = newShard();
    await registered(shard);
    const res = await singletonCalls(async () => {
      const stub = singletonStub(env as never, "global", config.schema.manifest);
      // Not RPCs: reading a method (twice: the same function), its own properties, the id, conversions.
      expect(typeof stub.shardDirectory).toBe("function");
      expect(stub.shardDirectory).toBe(stub.shardDirectory);
      void (stub.shardDirectory as unknown as Record<string, unknown>).length;
      expect(stub.id.equals(env.SHARD.idFromName("global:main"))).toBe(true);
      expect(stub.name).toBe("global:main");
      expect(typeof `${Object.prototype.toString.call(stub)}`).toBe("string");
      // One RPC, through the real stub: the catalog (`global`), or a function routed to global:main (`buckets`: the
      // catalog moved out of it, #218).
      if (BUCKETS) expect(await stub.query("global:main", "runs:list", {}, null)).toMatchObject({ ok: true });
      else expect(Array.isArray((await stub.shardDirectory("guard", { limit: 1 })).shards)).toBe(true);
    });
    expect(res).toEqual(BUCKETS ? ALLOWED.routedToGlobal.expect : ALLOWED.ctxShards.expect);
  });

  it("countedStub over a plain object: Object.prototype names, then, toJSON and dup pass through uncounted", async () => {
    const calls: string[] = [];
    const target = {
      ping: (x: number) => x + 1,
      toJSON: () => ({ json: true }),
      dup() {
        return this;
      },
      inner: Object.assign(() => "called", { nested: "pipelined" }),
    };
    const before = singletonTotals();
    const stub = countedStub(target, "system");
    expect(JSON.stringify(stub)).toBe('{"json":true}');
    expect(`${stub}`).toBe("[object Object]");
    expect(String(stub.valueOf() === target || stub.valueOf() === stub)).toBe("true");
    expect(stub.dup()).toBe(stub);
    expect(stub.constructor).toBe(Object);
    expect(stub.hasOwnProperty("ping")).toBe(true);
    expect((stub.inner as unknown as { nested: string }).nested).toBe("pipelined");
    expect(singletonCallsBetween(before, singletonTotals())).toEqual([]);
    expect(stub.ping(1)).toBe(2);
    expect(stub.inner()).toBe("called");
    calls.push(...singletonCallsBetween(before, singletonTotals()));
    expect(calls).toEqual(["system.ping", "system.inner"]);
  });
});

describe("singleton guard: counts land in the execution data point", () => {
  it("doubles 10..13 carry the operation's global / system / auth / root RPCs; 0 in steady state", async () => {
    const points: Array<{ blobs?: (string | null)[]; doubles?: number[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    try {
      const shard = newShard();
      await registered(shard);
      await wakeBuckets();
      points.length = 0;
      await api("query", { fn: "runs:list", args: {}, shard });
      await api("query", { fn: "runs:list", args: {}, shard: "global:main" });
      const byShard = (s: string) => points.filter((p) => p.blobs?.[7] === s && p.blobs?.[3] === "runs:list").map((p) => p.doubles?.slice(9));
      expect(byShard(shard)).toEqual([[0, 0, 0, 0]]);
      expect(byShard("global:main")).toEqual([[1, 0, 0, 0]]);
      // An action's own point (the Worker writes it): its ctx.shards call, one page (global:main's catalog, or the
      // root's occupancy).
      points.length = 0;
      const runner = shardsRunner();
      await singletonScope(() => runner.run("guard:listShards", {}, "guard:fanout", null, { internal: true }), true);
      expect(points.filter((p) => p.blobs?.[3] === "guard:listShards").map((p) => p.doubles?.slice(9))).toEqual([BUCKETS ? [0, 0, 0, 1] : [1, 0, 0, 0]]);
    } finally {
      setMetricsSink(null);
    }
  });

  it("a group commit: each queued mutation's point carries its own scope's calls (a first contact's registration, or one counted call, lands in one point)", async () => {
    const points: Array<{ blobs?: (string | null)[]; doubles?: number[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    try {
      const shard = newShard();
      // Five mutations at once on a shard never contacted: one batch (groupCommit windowMs 5), flushed by whichever
      // event runs the timer; the registration was counted in the scope of the RPC that named the shard first (`global`;
      // `buckets`: a bucket RPC, nothing to count).
      await wakeBuckets();
      const written = () => points.filter((p) => p.blobs?.[7] === shard && p.blobs?.[3] === "runs:add");
      const timers = await timersIn(async () => {
        const outs = await Promise.all([0, 1, 2, 3, 4].map((i) => api("mutation", { fn: "runs:add", args: { label: `g${i}` }, shard })));
        expect(outs.every((o) => o.body.ok)).toBe(true);
        await until(() => registeredAt(shard), (at) => at !== null);
        // They are written once the commit is durable, and wait for nothing else.
        await soon(() => written().length >= 5);
      });
      expect(timers.filter((ms) => ms !== 10_000)).toEqual([]); // but the limit of the registration's own call
      await sleep(SETTLE_MS);
      const firstPoints = written().map((p) => p.doubles!.slice(9));
      expect(firstPoints).toHaveLength(5);
      if (BUCKETS) {
        expect(firstPoints).toEqual(new Array(5).fill([0, 0, 0, 0]));
        // Five queued at once again, one of them after a call counted in its own scope (what the `global` layout's
        // first registration is); without `caller`, the shard writes each mutation's point itself.
        points.length = 0;
        const timers = await timersIn(async () => {
          await runInDurableObject(shardStub(shard), async (inst: Shard) => {
            await Promise.all(
              [0, 1, 2, 3, 4].map((i) =>
                singletonScope(() => {
                  if (i === 3) countedStub({ probe: () => undefined }, "global").probe();
                  return inst.mutation(shard, "runs:add", { label: `h${i}` }, null, false);
                }, true),
              ),
            );
          });
          await soon(() => written().length >= 5);
        });
        expect(timers).toEqual([]); // the shard writes them, at once
      }
      const mine = BUCKETS ? written().map((p) => p.doubles!.slice(9)) : firstPoints;
      expect(mine).toHaveLength(5);
      // Exactly once over the batch's points: not dropped, not repeated.
      expect(mine.map((d) => d[0]).sort()).toEqual([0, 0, 0, 0, 1]);
      expect(mine.every((d) => d[1] === 0 && d[2] === 0 && d[3] === 0)).toBe(true);
    } finally {
      setMetricsSink(null);
    }
  });

  it("a group commit attributes each queued mutation's calls to its own scope, not to the event that flushes the batch", async () => {
    const shard = newShard();
    // Registered first: the two mutations below make no singleton call of their own.
    expect((await api("mutation", { fn: "runs:add", args: { label: "warm" }, shard })).body.ok).toBe(true);
    await until(() => registeredAt(shard), (at) => at !== null);
    await sleep(SETTLE_MS);
    const metricsOf = (o: unknown) => (o as { metrics?: { singletons?: unknown } }).metrics?.singletons;
    const got = await runInDurableObject(shardStub(shard), async (inst: Shard) => {
      // Two callers batched into one group commit (windowMs 5). A's scope has no call and arms the drain timer, so the
      // batch flushes in A's scope; B counted one call before enqueuing. B's reply must carry it, A's must not.
      const a = singletonScope(() => inst.mutation(shard, "runs:add", { label: "a" }, null, false, { caller: true }), true);
      const b = singletonScope(() => {
        countedStub({ probe: () => undefined }, "system").probe();
        return inst.mutation(shard, "runs:add", { label: "b" }, null, false, { caller: true });
      }, true);
      return (await Promise.all([a, b])).map(metricsOf);
    });
    expect(got).toEqual([undefined, { global: 0, system: 1, auth: 0 }]);
  });

  it("the public shardStub export stays the native stub for global:main (workerd's helpers accept it), uncounted", async () => {
    const pub = publicShardStub(env as never, config.schema.manifest, "global:main");
    const before = singletonTotals().counts.global;
    // Both take only a native stub: a counting Proxy fails their conversion.
    expect(await runInDurableObject(pub, () => "in")).toBe("in");
    await evictDurableObject(pub);
    expect(singletonTotals().counts.global).toBe(before);
  });
});

// ------------------------------------------------- a schema with a `.replicated()` table, a target kind, `.e2ee()`

/** The test app's config without its crons and triggers, for the configs below (their functions are their own). */
const { crons: _noCrons, triggers: _noTriggers, ...base } = config;

const richSchema = defineSchema({
  shards: { team: defineShard({ key: v.string() }) },
  tables: {
    // Written in global:main, copied to every shard (team: the replication target kind).
    rates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated(),
    // Encrypted documents (fake envelopes: the server checks structure only); mutations wait for the catalog once.
    secrets: defineTable({ team: v.string(), body: v.string() }).index("by_team", ["team"]).e2ee({ mode: "optional", scope: { kind: "team", field: "team" }, fields: ["body"] }),
  },
});
const sealed = (team: string): E2eeEnvelope => ({
  __e2ee: 1,
  alg: "aes-256-gcm",
  scope: `team:${team}`,
  epoch: 0,
  wk: new Uint8Array(80).fill(7),
  wkm: "scope-aes-gcm",
  iv: new Uint8Array(12).fill(1),
  ct: Uint8Array.from({ length: 64 }, (_, i) => i),
  kc: new Uint8Array(32).fill(3),
});
type Db = { insert(table: string, doc: Record<string, unknown>): unknown; query(table: string): { collect(): unknown[] } };
const richConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: richSchema,
  functions: {
    rich: {
      rates: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("rates").collect().length }),
      put: mutation({ args: { team: v.string(), seal: v.boolean() }, handler: (ctx: MutationCtx, a: { team: string; seal: boolean }) => (ctx.db as unknown as Db).insert("secrets", a.seal ? { team: a.team, _e2ee: sealed(a.team) } : { team: a.team, body: "clear" }) }),
      count: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("secrets").collect().length }),
    },
  },
};

describe("singleton guard: a schema with a .replicated() table, its target kind and an .e2ee() table", () => {
  afterAll(() => setEmberConfig(config));

  it("query, encrypted and clear writes, replica reads: 0 on a warm, a cold and a warm-again shard of the target kind", async () => {
    const richWorker = createEmberWorker(richConfig); // shards constructed from here on run this config
    await settled(); // the tests before this one end outside a measure
    const call = async (path: "query" | "mutation", body: unknown) => {
      const ctx = createExecutionContext();
      const res = await richWorker.fetch(new Request(`http://ember/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env as never, ctx);
      await waitOnExecutionContext(ctx);
      const out = (await res.json()) as { ok: boolean; value?: unknown; error?: unknown };
      expect(out, JSON.stringify(body)).toMatchObject({ ok: true });
      return out.value;
    };
    const team = `t${Date.now()}`;
    const shard = `team:${team}`;
    // First contact by an encrypted write: the catalog gate registers the shard (FIRST: the allowed call in `global`; in
    // its bucket in `buckets`, where a target kind in the pull layout announces nothing to global:main, D-73), then
    // commits.
    await registered(shard, () => call("mutation", { fn: "rich:put", args: { team, seal: true }, shard }));
    const steady = async (i: number) => {
      await call("mutation", { fn: "rich:put", args: { team, seal: true }, shard });
      await call("mutation", { fn: "rich:put", args: { team, seal: false }, shard });
      expect(await call("query", { fn: "rich:count", args: {}, shard })).toBe(1 + 2 * i);
      // The replica table (read-only here; global:main of this file runs the other schema, so it stays empty).
      expect(await call("query", { fn: "rich:rates", args: {}, shard })).toBe(0);
    };
    expect(await singletonCalls(() => steady(1)), "warm").toEqual(NONE);
    await evict(shard);
    expect(await singletonCalls(() => steady(2)), "cold").toEqual(NONE);
    expect(await singletonCalls(() => steady(3)), "warm again").toEqual(NONE);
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
const indexConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: indexSchema,
  functions: { notes: { add: mutation({ args: { lang: v.string(), vec: v.array(v.number()) }, handler: (ctx: MutationCtx, a: { lang: string; vec: number[] }) => ctx.db.insert("notes", a) }) } },
  externalIndexes: { env: () => ({ EMBER_INDEXING: { sendBatch: async (ms: Array<{ body: IndexMessage }>) => void sent.push(...ms.map((m) => m.body)) }, EMBER_VEC__notes__by_vec: vectorize }) },
};

/** The ids a due turn handed `dueApp:sweep` (this isolate's): a wait that sends the shard nothing. */
const swept: string[] = [];
type LeaseDb = { insert(table: string, doc: Record<string, unknown>): string; patch(id: string, fields: Record<string, unknown>): void };
const dueConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({ tables: { leases: defineTable({ at: v.union(v.number(), v.null()), fails: v.boolean() }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("dueApp:sweep")) } }),
  functions: {
    dueApp: {
      put: mutation({ args: { at: v.number(), fails: v.boolean() }, handler: (ctx: MutationCtx, a: { at: number; fails: boolean }) => (ctx.db as unknown as LeaseDb).insert("leases", a) }),
      sweep: internalMutation({
        args: dueArgs("leases"),
        handler: (ctx, a) => {
          for (const id of a.ids) {
            const seen = swept.includes(id);
            swept.push(id);
            const db = ctx.db as unknown as LeaseDb & { get(id: string): { fails: boolean } };
            if (db.get(id).fails && !seen) throw new Error("fails its first delivery");
            db.patch(id, { at: null });
          }
        },
      }),
    },
  },
};

describe("singleton guard: a due index", () => {
  afterAll(() => setEmberConfig(config));

  it("arm, turn, delivery, a failed one and its retry: 0 on a warm shard, and on a cold one its alarm wakes", async () => {
    const dueWorker = createEmberWorker(dueConfig); // shards constructed from here on run this config
    const shard = newShard();
    const put = async (at: number, fails = false) => {
      const ctx = createExecutionContext();
      const res = await dueWorker.fetch(new Request("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "dueApp:put", args: { at, fails }, shard }) }), env as never, ctx);
      await waitOnExecutionContext(ctx);
      const out = (await res.json()) as { ok: boolean; value: string };
      expect(out).toMatchObject({ ok: true });
      return out.value;
    };
    const times = (id: string) => swept.filter((x) => x === id).length;
    await registered(shard, () => put(Date.now() + 3_600_000));

    const warm = async () => {
      const [ok, bad] = [await put(Date.now()), await put(Date.now(), true)];
      await until(() => times(ok) >= 1 && times(bad) >= 2, (x) => x, 15_000);
    };
    expect(await singletonCalls(warm), "warm").toEqual(NONE);

    // Cold: the row is written before the eviction, and nothing but its alarm wakes the shard.
    const later = await put(Date.now() + 2_000);
    await settled();
    await evict(shard);
    expect(times(later), "delivered before the measure").toBe(0);
    expect(await singletonCalls(() => until(() => times(later), (x) => x === 1, 15_000)), "cold").toEqual(NONE);
  }, 45_000);
});

/** The orgs whose `map` ran, one entry a run. */
let mapped = 0;
const TARGET = "guardTotals";
const targetProjection = defineProjection(TARGET, {
  from: ["totals" as never],
  shard: "org",
  version: 1,
  debounceMs: 1_000,
  value: v.object({ n: v.number() }),
  to: "global:main",
  maxRows: 100,
  map: ({ db }) => (mapped++, { n: (db as unknown as { query(t: string): { collect(): unknown[] } }).query("totals").collect().length }),
});
const targetConfig: EmberConfig = {
  ...base,
  app: defineApp({ projections: [targetProjection] }),
  schema: defineSchema({ tables: { totals: defineTable({ n: v.number() }), notes: defineTable({ n: v.number() }) } }),
  functions: {
    totals: {
      add: mutation({ args: { table: v.string() }, handler: (ctx: MutationCtx, a: { table: string }) => void (ctx.db as unknown as LeaseDb).insert(a.table, { n: 1 }) }),
      read: query({ args: {}, handler: (ctx: QueryCtx) => (ctx.db as unknown as { query(t: string): { collect(): Array<{ shard: string; n: number }> } }).query(`projection:${TARGET}`).collect().map((r) => [r.shard, r.n]) }),
    },
  },
};

describe.runIf(BUCKETS)("singleton guard: a projection with a named target", () => {
  const vars = env as unknown as { EMBER_GIDX: string | undefined };
  const was = vars.EMBER_GIDX;
  beforeAll(() => {
    vars.EMBER_GIDX = JSON.stringify({ [targetProjection.manifest.id]: 1 });
  });
  afterAll(() => {
    vars.EMBER_GIDX = was;
    setEmberConfig(config);
  });

  it(`N tenants of one bucket that change in one second are one call, from the bucket (${ALLOWED_BUCKETS.projectionNotice.removedBy}); 0 while nothing changes, and for a commit that changes no row`, async () => {
    createEmberWorker(targetConfig); // shards constructed from here on run this config
    const add = async (shard: string, table = "totals") => expect(await shardStub(shard).mutation(shard, "totals:add", { table }, null)).toMatchObject({ ok: true });
    // Not `stub.query` of the measure: it is no singleton stub, so it is not counted.
    const read = async () => new Map((((await shardStub("global:main").query("global:main", "totals:read", {}, null)) as unknown as { value: Array<[string, number]> }).value));
    const orgs: string[] = [];
    for (let i = 0; orgs.length < 6; i++) if (partitionOf(`org:guard-target-${i}`, N) === 3) orgs.push(`org:guard-target-${i}`);
    await shardStub("global:main").inspect();
    await evictDurableObject(shardStub("global:main"));
    const all = (n: number) => until(read, (m) => orgs.every((o) => m.get(o) === n), 20_000);
    for (const o of orgs) await add(o);
    await all(1);
    // At rest: no tenant has a change to send, their bucket owes no notice, and `global:main` has asked every bucket and asks none now.
    const stored = (stub: DurableObjectStub, q: string) => runInDurableObject(stub, (_i: Shard, st) => st.storage.sql.exec<{ at: number | null }>(q).one().at);
    for (const o of orgs) await until(() => stored(shardStub(o), "SELECT due AS at FROM _ember_proj_state"), (at) => at === null, 20_000);
    await until(() => stored(gidxStub(env as never, 3) as unknown as DurableObjectStub, "SELECT next_at AS at FROM _ember_proj_feed"), (at) => at === null, 20_000);
    await until(() => stored(shardStub("global:main"), "SELECT full_by AS at FROM _ember_proj_targets"), (at) => at !== null, 20_000);
    const asking = () => runInDurableObject(shardStub("global:main"), (i: Shard) => ((p) => p.running + p.pending.size)((i as unknown as { pulls: { running: number; pending: Set<unknown> } }).pulls));
    await until(asking, (k) => k === 0, 20_000);

    const idle = await singletonCalls(() => sleep(2_500));
    expect(idle, "idle").toEqual(NONE);
    mapped = 0;
    // The rows get to the bucket together, however slow the machine is: "in one second" is then no matter of luck.
    const real = Shard.prototype.projReceive;
    let come = 0;
    let open = () => {};
    const together = new Promise<void>((r) => (open = r));
    const barrier = vi.spyOn(Shard.prototype, "projReceive").mockImplementation(async function (this: Shard, a) {
      if (++come === orgs.length) open();
      await together;
      return real.call(this, a);
    });
    expect(await singletonCalls(async () => { await Promise.all(orgs.map((o) => add(o))); await all(2); await sleep(2_500); }), "one second").toEqual(ALLOWED_BUCKETS.projectionNotice.expect);
    barrier.mockRestore();
    expect(mapped).toBe(orgs.length);
    expect(await singletonCalls(async () => { await Promise.all(orgs.map((o) => add(o, "notes"))); await sleep(2_500); }), "no row").toEqual(NONE);
    await Promise.all([evict(orgs[0]!), evicted(shardStub("global:main"))]);
    expect(await singletonCalls(async () => { await read(); await add(orgs[0]!, "notes"); await sleep(1_500); }), "cold").toEqual(NONE);
  }, 60_000);
});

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
    expect(await singletonCalls(() => flush(0))).toEqual(FIRST);
    expect(await singletonCalls(() => flush(1)), "warm").toEqual(NONE);
    await evict(shard);
    expect(await singletonCalls(() => flush(2)), "cold").toEqual(NONE);
    expect(vectors.size).toBe(3);
  });
});
