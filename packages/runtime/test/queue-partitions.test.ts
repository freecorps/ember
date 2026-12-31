/**
 * Queue partitions (#219): with `EMBER_QUEUE_PARTITIONS` = P, a shard's action jobs go to partition
 * `partitionOf(shard, P)` (binding `EMBER_ACTIONS` for 0, `EMBER_ACTIONS_<i>` after it), and the consumer handles a
 * batch from `…-act-<i>` exactly like one from `…-actions`. Each shard instance here gets its own env (fake
 * partition queues that record what they are sent): what a Worker version with those vars and bindings would give it.
 * The messages are then handed to the real consumer (`worker.queue`) under each partition's queue name, so claim,
 * settle and lease expiry run for real.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { partitionOf } from "@freecorps/ember-server";
import type { ActionJobMessage, EmberConfig } from "../src/config.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { partitionBinding, queuePartitions, routeQueue } from "../src/queue-partitions.ts";
import { shardStub, sleep } from "./helpers.ts";
import worker, { probes } from "./worker.ts";

/** A queue's real name in this env: `ember-<EMBER_PROJECT>-<EMBER_ENV>-<suffix>` (what `ember deploy` creates). */
const queueName = (suffix: string) => {
  const { EMBER_PROJECT, EMBER_ENV } = env as unknown as { EMBER_PROJECT: string; EMBER_ENV: string };
  return `ember-${EMBER_PROJECT}-${EMBER_ENV}-${suffix}`;
};
const QUEUE_NAME = (i: number) => queueName(i === 0 ? "actions" : `act-${i}`);

type Sent = { partition: number; via: "send" | "sendBatch"; body: ActionJobMessage };
let sent: Sent[] = [];
/** Partitions whose next send fails (once each), as a rate-limited or unavailable queue would. */
const failNext = new Set<number>();
/** Partitions whose every send fails until removed (a deleted queue, a binding that stays broken). */
const failAlways = new Set<number>();
/** Every send that threw, by partition, in order. */
let failed: number[] = [];

function fakeQueue(partition: number) {
  const check = () => {
    if (failNext.delete(partition) || failAlways.has(partition)) {
      failed.push(partition);
      throw Object.assign(new Error(`queue ${partition} unavailable`), { name: "QueueSendError" });
    }
  };
  return {
    async send(body: ActionJobMessage) {
      check();
      sent.push({ partition, via: "send", body });
    },
    async sendBatch(messages: Iterable<{ body: ActionJobMessage }>) {
      check();
      for (const m of messages) sent.push({ partition, via: "sendBatch", body: m.body });
    },
  };
}

/** A Worker's env for its queues: `EMBER_QUEUE_PARTITIONS` = `p` (absent when undefined) and the bindings of `bound`. */
function queueEnv(p: number | undefined, bound: number[]): Record<string, unknown> {
  const e: Record<string, unknown> = { EMBER_QUEUE_PARTITIONS: p === undefined ? undefined : String(p) };
  for (let i = 0; i < 32; i++) e[partitionBinding("actions", i)] = bound.includes(i) ? fakeQueue(i) : undefined;
  return e;
}

/** Gives the shard instance that env (over the test env), and the queue path (the test config's `dispatchAction` off). */
async function useEnv(shard: string, overlay: Record<string, unknown>): Promise<void> {
  await runInDurableObject(shardStub(shard), (instance) => {
    const i = instance as unknown as { env: Record<string, unknown>; cfg: EmberConfig };
    i.env = { ...i.env, ...overlay };
    const { dispatchAction: _queueInstead, ...cfg } = i.cfg;
    i.cfg = cfg;
  });
}

async function until<T>(f: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await sleep(25);
  }
}

async function inChunks<T>(items: T[], size: number, f: (x: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(f));
}

type Delivery = { acked: number; retried: number };

/** Hands messages to the consumer as the Queue would: one batch (≤ 100) per partition queue, under its name. */
async function deliver(msgs: Sent[]): Promise<Delivery> {
  const r: Delivery = { acked: 0, retried: 0 };
  const byPartition = new Map<number, Sent[]>();
  for (const m of msgs) byPartition.set(m.partition, [...(byPartition.get(m.partition) ?? []), m]);
  await Promise.all(
    [...byPartition].map(async ([partition, list]) => {
      for (let i = 0; i < list.length; i += 100) {
        const messages = list.slice(i, i + 100).map((m, k) => ({ id: `${m.body.jobId}-${k}`, body: m.body, attempts: 1, timestamp: new Date(), ack: () => void r.acked++, retry: () => void r.retried++ }));
        await worker.queue({ queue: QUEUE_NAME(partition), messages, ackAll() {}, retryAll() {} } as never, env as never, {} as never);
      }
    }),
  );
  return r;
}

const jobs = async (shard: string) => (await shardStub(shard).inspect()).jobs as Array<{ state: string }>;
const ranOnce = (labels: string[]) => labels.filter((l) => probes.ran.get(l) !== 1);

afterEach(() => {
  sent = [];
  failed = [];
  failNext.clear();
  failAlways.clear();
  setMetricsSink(null);
  vi.restoreAllMocks();
});

type Point = { blobs?: (string | null)[]; doubles?: number[] };
/** Collects the metric points written from here on (queue events: `blob5 = "queue"`). */
function collectPoints(): Point[] {
  const points: Point[] = [];
  setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
  return points;
}
/** A queue event point as `{ shard, event, code, to, own, messages }` (blob8, blob6, blob7, double13..15). */
const queueEvents = (points: Point[]) =>
  points.filter((p) => p.blobs?.[4] === "queue").map((p) => ({ shard: p.blobs?.[7], event: p.blobs?.[5], code: p.blobs?.[6], to: p.doubles?.[12], own: p.doubles?.[13], messages: p.doubles?.[14] }));
/** The first of `<prefix>:0..` whose partition (P = 4) is `i`. */
const shardIn = (prefix: string, i: number) => Array.from({ length: 200 }, (_, k) => `${prefix}:${k}`).find((s) => partitionOf(s, 4) === i)!;
/** The shard's `_jobs` rows and its consecutive failed dispatches (`_ember_rt_meta.dispatch_failures`). */
const jobRows = (shard: string) =>
  runInDurableObject(shardStub(shard), (_i, state) => ({
    jobs: state.storage.sql.exec("SELECT state, attempts, run_at - updated_at AS wait, last_error FROM _jobs ORDER BY id").toArray() as Array<{ state: string; attempts: number; wait: number; last_error: string | null }>,
    failures: (state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'dispatch_failures'").toArray()[0]?.v as string | undefined) ?? null,
  }));

describe("queue partitions: configuration", () => {
  it("EMBER_QUEUE_PARTITIONS: an integer 1..32; absent or anything else is 1, and a set but invalid value warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(queuePartitions({})).toBe(1);
    expect(queuePartitions({ EMBER_QUEUE_PARTITIONS: "4" })).toBe(4);
    expect(queuePartitions({ EMBER_QUEUE_PARTITIONS: "32" })).toBe(32);
    expect(queuePartitions({ EMBER_QUEUE_PARTITIONS: 8 })).toBe(8);
    expect(warn).not.toHaveBeenCalled();
    const bad = ["", "0", "33", "04", "4.5", " 4", "four", "-2", 0, 33, 2.5, true];
    for (const b of bad) expect(queuePartitions({ EMBER_QUEUE_PARTITIONS: b }), String(b)).toBe(1);
    expect(queuePartitions({ EMBER_QUEUE_PARTITIONS: null })).toBe(1);
    // One warning per isolate and value (each value above once, `null` is "absent"), never one per send.
    for (const b of bad) queuePartitions({ EMBER_QUEUE_PARTITIONS: b });
    expect(warn).toHaveBeenCalledTimes(new Set(bad.map(String)).size);
    for (const [msg] of warn.mock.calls) expect(String(msg)).toMatch(/EMBER_QUEUE_PARTITIONS=.* is not an integer 1\.\.32: queues are not partitioned \(P = 1\)/);
  });

  it("bindings: partition 0 keeps EMBER_ACTIONS / EMBER_INDEXING, partition i is …_<i>", () => {
    expect([0, 1, 31].map((i) => partitionBinding("actions", i))).toEqual(["EMBER_ACTIONS", "EMBER_ACTIONS_1", "EMBER_ACTIONS_31"]);
    expect([0, 2].map((i) => partitionBinding("indexing", i))).toEqual(["EMBER_INDEXING", "EMBER_INDEXING_2"]);
  });

  it("routeQueue: no var, the producer is EMBER_ACTIONS (no hash); a missing partition binding falls back to 0", () => {
    const e = queueEnv(undefined, [0, 1, 2, 3]);
    for (let i = 0; i < 50; i++) expect(routeQueue(e, "actions", `user:${i}`)).toEqual({ producer: e.EMBER_ACTIONS, partition: 0, target: 0, base: e.EMBER_ACTIONS });
    const shard = Array.from({ length: 50 }, (_, i) => `user:${i}`).find((s) => partitionOf(s, 4) === 3)!;
    const skew = queueEnv(4, [0]);
    expect(routeQueue(skew, "actions", shard)).toEqual({ producer: skew.EMBER_ACTIONS, partition: 0, target: 3, base: skew.EMBER_ACTIONS });
    const full = queueEnv(4, [0, 1, 2, 3]);
    expect(routeQueue(full, "actions", shard)).toEqual({ producer: full.EMBER_ACTIONS_3, partition: 3, target: 3, base: full.EMBER_ACTIONS });
  });

  it("routeQueue: without partition 0's binding there is no queue, whatever partition bindings exist (as without EMBER_ACTIONS), with one warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const noBase = queueEnv(4, [1, 2, 3]);
    for (let i = 0; i < 50; i++) expect(routeQueue(noBase, "indexing", `org:${i}`)).toEqual({ producer: undefined, partition: 0, target: 0, base: undefined });
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/^ember: EMBER_INDEXING is not bound \(EMBER_QUEUE_PARTITIONS=4\): no indexing queue is used/)]);
    // Without the var, nothing to warn about: no EMBER_ACTIONS is the "no queue" setup it always was.
    expect(routeQueue(queueEnv(undefined, []), "indexing", "org:1").producer).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("routeQueue: an overlay that replaces partition 0's binding but not partition i's keeps partition i on the overlay's", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shard = Array.from({ length: 50 }, (_, i) => `user:${i}`).find((s) => partitionOf(s, 4) === 2)!;
    const worker = queueEnv(4, [0, 1, 2, 3]);
    const overlay = { EMBER_ACTIONS: fakeQueue(0) };
    expect(routeQueue({ ...worker, ...overlay }, "actions", shard, overlay)).toEqual({ producer: overlay.EMBER_ACTIONS, partition: 0, target: 2, base: overlay.EMBER_ACTIONS });
    // An overlay that replaces partition i too, or does not touch partition 0: its own partition.
    const both = { EMBER_ACTIONS: fakeQueue(0), EMBER_ACTIONS_2: fakeQueue(2) };
    expect(routeQueue({ ...worker, ...both }, "actions", shard, both).producer).toBe(both.EMBER_ACTIONS_2);
    const other = { EMBER_AI: {} };
    expect(routeQueue({ ...worker, ...other }, "actions", shard, other).producer).toBe(worker.EMBER_ACTIONS_2);
  });
});

describe("queue partitions: producers and consumer (workerd)", () => {
  it("P = 4 over 1,000 shards: every partition gets ≥ 15% of the jobs, a shard's jobs all go to one, each runs once", async ({ annotate }) => {
    const shards = Array.from({ length: 1000 }, (_, i) => `qpart:${i}`);
    const t0 = Date.now();
    await inChunks(shards, 50, async (s) => {
      await useEnv(s, queueEnv(4, [0, 1, 2, 3]));
      // Two jobs due at the same moment: one alarm turn hands them over with one `sendBatch`.
      const runAt = Date.now() + 200;
      for (const k of [0, 1]) await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: `${s}#${k}` }, kind: "action", runAt });
    });
    await until(() => sent.length, (n) => n >= 2000, 60_000);
    expect(sent).toHaveLength(2000);
    const perPartition = [0, 0, 0, 0];
    const partitionsOf = new Map<string, Set<number>>();
    for (const m of sent) {
      perPartition[m.partition]!++;
      expect(m.partition).toBe(partitionOf(m.body.shard, 4));
      partitionsOf.set(m.body.shard, (partitionsOf.get(m.body.shard) ?? new Set()).add(m.partition));
    }
    for (const n of perPartition) expect(n).toBeGreaterThanOrEqual(0.15 * 2000);
    expect([...partitionsOf.values()].every((p) => p.size === 1)).toBe(true);
    expect(partitionsOf.size).toBe(1000);
    expect(sent.some((m) => m.via === "sendBatch")).toBe(true);
    // Each partition's batches go through the consumer under its own queue name: claimed, run, settled.
    const r = await deliver(sent);
    expect(r).toEqual({ acked: 2000, retried: 0 });
    const labels = shards.flatMap((s) => [`${s}#0`, `${s}#1`]);
    expect(ranOnce(labels)).toEqual([]);
    await inChunks(shards, 100, async (s) => expect(await jobs(s)).toEqual([]));
    await annotate(`1,000 shards, 2,000 jobs, P = 4: ${perPartition.join(" / ")} per partition, ${Date.now() - t0} ms`);
  }, 120_000);

  it("lease expiry per partition: an undelivered job runs in its shard's alarm, the late delivery is acked unrun", async () => {
    // One shard per partition.
    const shards: string[] = [];
    for (let i = 0; shards.length < 4; i++) {
      const s = `qlease:${i}`;
      if (!shards.some((x) => partitionOf(x, 4) === partitionOf(s, 4))) shards.push(s);
    }
    for (const s of shards) {
      await useEnv(s, queueEnv(4, [0, 1, 2, 3]));
      await shardStub(s).enqueueJob(s, { fn: "actions:countLeased", args: { label: s }, kind: "action" });
    }
    await until(() => sent.length, (n) => n === 4);
    expect(sent.map((m) => m.partition).sort()).toEqual([0, 1, 2, 3]);
    // The Queue never delivers within the 1 s lease: each shard takes its job back and runs it.
    await until(() => shards.filter((s) => probes.ran.get(s) === 1).length, (n) => n === 4, 5000);
    expect(ranOnce(shards)).toEqual([]);
    const r = await deliver(sent);
    expect(r).toEqual({ acked: 4, retried: 0 });
    expect(ranOnce(shards)).toEqual([]);
    for (const s of shards) expect(await jobs(s)).toEqual([]);
  });

  it("shrink 4 → 2 with messages in flight in partitions 2 and 3: every job settles exactly once", async () => {
    const shards = Array.from({ length: 200 }, (_, i) => `qshrink:${i}`);
    // Version A (P = 4): one job per shard, sent but not delivered yet.
    await inChunks(shards, 50, async (s) => {
      await useEnv(s, queueEnv(4, [0, 1, 2, 3]));
      await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: `${s}#a` }, kind: "action" });
    });
    await until(() => sent.length, (n) => n === 200);
    const inFlight = sent.splice(0);
    const removed = inFlight.filter((m) => m.partition >= 2);
    expect(removed.length).toBeGreaterThan(50);
    // Version B (P = 2): partitions 2 and 3 lost their producer bindings (their queues and consumer stay).
    await inChunks(shards, 50, async (s) => {
      await useEnv(s, queueEnv(2, [0, 1]));
      await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: `${s}#b` }, kind: "action" });
    });
    await until(() => sent.length, (n) => n === 200);
    const after = sent.splice(0);
    for (const m of after) expect(m.partition).toBe(partitionOf(m.body.shard, 2));
    // The consumer, still attached to all four, drains them all; a redelivery of the removed partitions' messages
    // (at least once) runs nothing again.
    const r = await deliver([...after, ...inFlight]);
    expect(r).toEqual({ acked: 400, retried: 0 });
    const again = await deliver(removed);
    expect(again).toEqual({ acked: removed.length, retried: 0 });
    const labels = shards.flatMap((s) => [`${s}#a`, `${s}#b`]);
    expect(ranOnce(labels)).toEqual([]);
    expect(labels.reduce((n, l) => n + (probes.ran.get(l) ?? 0), 0)).toBe(400);
    await inChunks(shards, 50, async (s) => expect(await jobs(s)).toEqual([]));
  });

  it("version skew: P = 4 with only EMBER_ACTIONS bound sends everything to partition 0 and counts the fallbacks", async () => {
    const points: Array<{ blobs?: (string | null)[]; doubles?: number[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    const shards = Array.from({ length: 40 }, (_, i) => `qskew:${i}`);
    await inChunks(shards, 20, async (s) => {
      await useEnv(s, queueEnv(4, [0]));
      await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: s }, kind: "action" });
    });
    await until(() => sent.length, (n) => n === 40);
    expect(sent.every((m) => m.partition === 0)).toBe(true);
    const fallbacks = points.filter((p) => p.blobs?.[4] === "queue");
    const elsewhere = shards.filter((s) => partitionOf(s, 4) !== 0);
    expect(elsewhere.length).toBeGreaterThan(10);
    expect(fallbacks.map((p) => p.blobs?.[7]).sort()).toEqual([...elsewhere].sort());
    for (const p of fallbacks) {
      expect(p.blobs).toEqual(["test", "test", "qskew", "actions", "queue", "fallback", "", p.blobs![7], ""]);
      // Execution positions stay 0 (no execution counted); partition sent to, the shard's own, messages.
      expect(p.doubles).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, partitionOf(p.blobs![7]!, 4), 1]);
    }
    expect(await deliver(sent)).toEqual({ acked: 40, retried: 0 });
    expect(ranOnce(shards)).toEqual([]);
  });

  it("version skew: a Worker without the var sends to EMBER_ACTIONS exactly as before, and writes no queue point", async () => {
    const points: Array<{ blobs?: (string | null)[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    const shards = Array.from({ length: 20 }, (_, i) => `qnovar:${i}`);
    for (const s of shards) {
      // Partition bindings present (a newer deploy's), no var (an older runtime's view): they are not used.
      await useEnv(s, queueEnv(undefined, [0, 1, 2, 3]));
      await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: s }, kind: "action" });
    }
    await until(() => sent.length, (n) => n === 20);
    expect(sent.every((m) => m.partition === 0 && m.via === "send")).toBe(true);
    // The message is today's: same fields, nothing about partitions.
    expect(Object.keys(sent[0]!.body).sort()).toEqual(["args", "attempt", "fn", "jobId", "lease", "shard"]);
    expect(points.filter((p) => p.blobs?.[4] === "queue")).toEqual([]);
    expect(await deliver(sent)).toEqual({ acked: 20, retried: 0 });
    expect(ranOnce(shards)).toEqual([]);
  });

  it("a failed send to partition i > 0 is retried once on partition 0 in the same dispatch, counted, nothing charged", async () => {
    const points = collectPoints();
    const shard = shardIn("qfail", 2);
    await useEnv(shard, queueEnv(4, [0, 1, 2, 3]));
    failNext.add(2);
    await shardStub(shard).enqueueJob(shard, { fn: "actions:count", args: { label: shard }, kind: "action" });
    await until(() => sent.length, (n) => n === 1);
    // Partition 2 refused it; partition 0 took it in the same dispatch: its first attempt, still leased.
    expect(failed).toEqual([2]);
    expect(sent.map((m) => ({ partition: m.partition, attempt: m.body.attempt }))).toEqual([{ partition: 0, attempt: 1 }]);
    expect((await jobRows(shard)).jobs).toMatchObject([{ state: "dispatched", attempts: 0, last_error: null }]);
    expect(queueEvents(points)).toEqual([
      { shard, event: "send_failed", code: "QueueSendError", to: 2, own: 2, messages: 1 },
      { shard, event: "fallback", code: "", to: 0, own: 2, messages: 1 },
    ]);
    expect(await deliver(sent)).toEqual({ acked: 1, retried: 0 });
    expect(ranOnce([shard])).toEqual([]);
    expect(await jobs(shard)).toEqual([]);
  });

  it("a dispatch failing on partition i and on 0 goes back to pending, attempts unchanged, and is sent again after the backoff", async () => {
    const points = collectPoints();
    const shard = shardIn("qfail2", 3);
    await useEnv(shard, queueEnv(4, [0, 1, 2, 3]));
    failNext.add(3);
    failNext.add(0);
    await shardStub(shard).enqueueJob(shard, { fn: "actions:count", args: { label: shard }, kind: "action" });
    await until(() => sent.length, (n) => n === 1);
    expect(failed).toEqual([3, 0]);
    // The next dispatch (after the scheduler's backoff) goes to its own partition again, still its first attempt.
    expect(sent.map((m) => ({ partition: m.partition, attempt: m.body.attempt }))).toEqual([{ partition: 3, attempt: 1 }]);
    expect(queueEvents(points)).toEqual([
      { shard, event: "send_failed", code: "QueueSendError", to: 3, own: 3, messages: 1 },
      { shard, event: "fallback", code: "", to: 0, own: 3, messages: 1 },
      { shard, event: "send_failed", code: "QueueSendError", to: 0, own: 3, messages: 1 },
    ]);
    expect((await jobRows(shard)).jobs).toMatchObject([{ state: "dispatched", attempts: 0 }]);
    expect(await deliver(sent)).toEqual({ acked: 1, retried: 0 });
    expect(ranOnce([shard])).toEqual([]);
    expect(await jobs(shard)).toEqual([]);
  });

  it("P = 1 too: a job with maxAttempts 1 whose dispatches fail is never failed; it backs off (capped) and runs once a send goes through", async () => {
    const points = collectPoints();
    const shard = "qfail:p1";
    await useEnv(shard, queueEnv(undefined, [0]));
    failAlways.add(0);
    await shardStub(shard).enqueueJob(shard, { fn: "actions:count", args: { label: shard }, kind: "action", maxAttempts: 1 });
    // The test config's backoff: 20 ms doubling, capped at 100 ms. Five failed dispatches reach the cap.
    await until(() => failed.length, (n) => n >= 5);
    const during = await jobRows(shard);
    expect(during.jobs).toEqual([{ state: expect.stringMatching(/^(pending|dispatched)$/), attempts: 0, wait: expect.any(Number), last_error: expect.stringContaining("queue 0 unavailable") }]);
    expect(Number(during.failures)).toBeGreaterThanOrEqual(5);
    if (during.jobs[0]!.state === "pending") expect(during.jobs[0]!.wait).toBe(100);
    expect(failed.every((p) => p === 0)).toBe(true);
    failAlways.clear();
    await until(() => sent.length, (n) => n === 1);
    expect(sent.map((m) => ({ partition: m.partition, attempt: m.body.attempt }))).toEqual([{ partition: 0, attempt: 1 }]);
    // A dispatch that went through starts the backoff over.
    expect((await jobRows(shard)).failures).toBeNull();
    // At P = 1 a failed send is counted too (partition 0), never a fallback.
    const events = queueEvents(points);
    expect(events.length).toBe(failed.length);
    expect(events.every((e) => e.event === "send_failed" && e.to === 0 && e.own === 0 && e.messages === 1)).toBe(true);
    expect(await deliver(sent)).toEqual({ acked: 1, retried: 0 });
    expect(ranOnce([shard])).toEqual([]);
    expect(await jobs(shard)).toEqual([]);
  });

  it("batched (sendBatch) sends: one point per group for a fallback and for a failed send, double15 = the group's jobs", async () => {
    const points = collectPoints();
    // Shard A: its partition (1) is not bound, so its batch falls back to 0. Shard B: its partition (2) refuses the
    // batch once, which then goes to 0 in the same dispatch.
    const a = shardIn("qbatcha", 1);
    const b = shardIn("qbatchb", 2);
    await useEnv(a, queueEnv(4, [0, 2, 3]));
    await useEnv(b, queueEnv(4, [0, 1, 2, 3]));
    failNext.add(2);
    const runAt = Date.now() + 3_600_000;
    for (const s of [a, b]) for (const k of [0, 1, 2]) await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: `${s}#${k}` }, kind: "action", runAt });
    // All of a shard's are there by the time that they are due, however slow the machine: one batch.
    for (const s of [a, b]) {
      await runInDurableObject(shardStub(s), async (_i, { storage }) => {
        storage.sql.exec("UPDATE _jobs SET run_at = ?", Date.now() - 1);
        await storage.setAlarm(Date.now());
      });
    }
    await until(() => sent.length, (n) => n === 6);
    expect(sent.every((m) => m.partition === 0 && m.via === "sendBatch" && m.body.attempt === 1)).toBe(true);
    expect(queueEvents(points).sort((x, y) => `${x.shard}${x.event}`.localeCompare(`${y.shard}${y.event}`))).toEqual(
      [
        { shard: a, event: "fallback", code: "", to: 0, own: 1, messages: 3 },
        { shard: b, event: "send_failed", code: "QueueSendError", to: 2, own: 2, messages: 3 },
        { shard: b, event: "fallback", code: "", to: 0, own: 2, messages: 3 },
      ].sort((x, y) => `${x.shard}${x.event}`.localeCompare(`${y.shard}${y.event}`)),
    );
    expect(await deliver(sent)).toEqual({ acked: 6, retried: 0 });
    expect(ranOnce([a, b].flatMap((s) => [0, 1, 2].map((k) => `${s}#${k}`)))).toEqual([]);
  });

  it("without EMBER_ACTIONS (P = 4, partitions 1..3 bound) there is no action queue: jobs run in their shard, nothing is sent", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shards = [1, 2, 3].map((i) => shardIn("qnobase", i));
    for (const s of shards) {
      await useEnv(s, queueEnv(4, [1, 2, 3]));
      await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: s }, kind: "action" });
    }
    await until(() => shards.filter((s) => probes.ran.get(s) === 1).length, (n) => n === 3);
    expect(sent).toEqual([]);
    expect(ranOnce(shards)).toEqual([]);
    for (const s of shards) expect(await jobs(s)).toEqual([]);
  });

  it("the consumer: a partition queue goes to the action path, a component queue to its component, by exact name", async () => {
    const shard = "qconsumer:a";
    await useEnv(shard, queueEnv(4, [0, 1, 2, 3]));
    await shardStub(shard).enqueueJob(shard, { fn: "actions:count", args: { label: shard }, kind: "action" });
    await until(() => sent.length, (n) => n === 1);
    const handTo = async (queue: string) => {
      const r: Delivery = { acked: 0, retried: 0 };
      const messages = [{ id: queue, body: sent[0]!.body, attempts: 1, timestamp: new Date(), ack: () => void r.acked++, retry: () => void r.retried++ }];
      await worker.queue({ queue, messages, ackAll() {}, retryAll() {} } as never, env as never, {} as never);
      return r;
    };
    // The hooks component's own queue (`<install>-<queue>` = `hooks-events`): its handler gets the batch, whatever the
    // bodies look like; the action path never claims it.
    await handTo(queueName("hooks-events"));
    expect(probes.ran.get(shard)).toBeUndefined();
    expect((await jobs(shard)).map((j) => j.state)).toEqual(["dispatched"]);
    // Any partition queue: the action path (claimed, run, settled); a redelivery elsewhere is refused by the claim.
    expect(await handTo(queueName("act-31"))).toEqual({ acked: 1, retried: 0 });
    expect(await handTo(queueName("idx-2"))).toEqual({ acked: 1, retried: 0 });
    // Not a component queue (the hooks install has no queue `act-1`): the action path too, never a suffix match.
    expect(await handTo(queueName("hooks-act-1"))).toEqual({ acked: 1, retried: 0 });
    expect(ranOnce([shard])).toEqual([]);
    expect(await jobs(shard)).toEqual([]);
  });
});
