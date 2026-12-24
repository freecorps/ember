/**
 * #597: one organization's shard that never answers, and how long the others wait for their changes; and at one Auth DO,
 * profile sync's app shard that never answers, whose turn comes first. By the platform's own alarms.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicaApplyArgs, ReplicaApplyResult } from "@freecorps/ember-server";
import { drainReplication, enqueueReplica, ensureReplicationTables, replicationTargets, requestSnapshot, Shard, type ReplicationOptions } from "../src/index.ts";
import type { Late } from "../src/slow-sends.ts";
import { probes, type ReplicaBoxInstance } from "./worker.ts";

const HEALTHY = 10;
const CAP = 15_000;
afterEach(() => {
  probes.replicaHangs.clear();
  probes.replicaSlow.clear();
  probes.replicaCut = 0;
  vi.restoreAllMocks();
});
const until = async (ok: () => boolean) => {
  const t0 = Date.now();
  while (!ok() && Date.now() - t0 < CAP) await new Promise((r) => setTimeout(r, 10));
  return Date.now() - t0;
};
const setup = (sql: SqlStorage, orgs: string[]) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS _ember_replica_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, row_id NOT NULL, event TEXT NOT NULL, org, user_id, at INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
  sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
  for (const o of orgs) sql.exec(`INSERT INTO organization VALUES (?, ?)`, o, o);
};

it("an organization's shard hangs: the other organizations' changes", async () => {
  const box = env.REPLICA_BOX.get(env.REPLICA_BOX.idFromName(`slow-${crypto.randomUUID()}`)) as unknown as DurableObjectStub & ReplicaBoxInstance;
  const orgs = Array.from({ length: HEALTHY }, (_, i) => `ok${i}`);
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, [...orgs, "hangs"]));
  const got = (o: string) => probes.replicaDeliveries.filter((d) => d.target === `org:${o}`).length;
  probes.replicaDeliveries.length = 0;
  await box.handle("hangs"); // the first turn: every organization's snapshot
  await until(() => [...orgs, "hangs"].every((o) => got(o) > 0));
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaHangs.add("org:hangs");
  await box.handle("hangs");
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = 0;
  const waits = await Promise.all(orgs.map(async (o) => (await box.handle(o), until(() => got(o) > 0))));
  expect(Math.max(...waits), `the others waited ${waits.join(", ")} ms (${CAP}: not served)`).toBeLessThan(3_000);
}, 60_000);

it("one Auth DO, profile sync's app shard hangs: an organization's change", async () => {
  const box = env.N1_LEFTOVER.get(env.N1_LEFTOVER.idFromName(`slow-${crypto.randomUUID()}`));
  const real = Shard.prototype.mutation;
  vi.spyOn(Shard.prototype, "mutation").mockImplementation(function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
    return a[0] === "org:slow-profile" ? new Promise(() => {}) : real.apply(this, a);
  });
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, ["ok"]));
  probes.replicaDeliveries.length = 0;
  await box.change("create", { id: "u1", email: "u1@example.test", org: "slow-profile" });
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = 0;
  await runInDurableObject(box, (_b, s) => {
    s.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', 'ok', 'upsert', 'ok', 0)`);
    return s.storage.setAlarm(Date.now());
  });
  const wait = await until(() => probes.replicaDeliveries.some((d) => d.target === "org:ok"));
  expect(wait, `it waited ${wait} ms (${CAP}: not served)`).toBeLessThan(3_000);
}, 60_000);

it("a target that takes 3 s is served, though its call is cut when the alarm returns; the others are not held by it", async () => {
  const box = env.REPLICA_BOX.get(env.REPLICA_BOX.idFromName(`slow-${crypto.randomUUID()}`)) as unknown as DurableObjectStub & ReplicaBoxInstance;
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, ["ok", "slow"]));
  const got = (o: string) => probes.replicaDeliveries.filter((d) => d.target === `org:${o}`).length;
  probes.replicaDeliveries.length = 0;
  await box.handle("slow");
  await until(() => got("ok") > 0 && got("slow") > 0);
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = 0;
  // Alone: the alarm stays open for it.
  probes.replicaSlow.set("org:slow", 3_000);
  await box.handle("slow");
  expect(await until(() => got("slow") > 0)).toBeLessThan(4_000);
  expect(probes.replicaCut).toBe(0);
  // Not alone: a change of another organization ends that alarm, so its call is cut; once nothing else is due it is served.
  await box.handle("slow");
  await new Promise((r) => setTimeout(r, 1_500));
  await box.handle("ok");
  expect(await until(() => got("ok") > 0)).toBeLessThan(1_000);
  await until(() => got("slow") > 1);
  expect([got("slow"), probes.replicaCut]).toEqual([2, 1]);
  await vi.waitFor(() => runInDurableObject(box, (_b, s) => expect(replicationTargets(s.storage.sql, { target: "org:slow" })[0]).toMatchObject({ pending: 0, attempts: 0, dead: 0 })), 2_000);
}, 60_000);

describe("one Auth DO's profile sync, in order: a delivery with no answer yet", () => {
  const start = () => {
    const calls: string[] = [];
    const answers = new Map<string, Promise<unknown>>();
    const real = Shard.prototype.mutation;
    vi.spyOn(Shard.prototype, "mutation").mockImplementation(async function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
      const user = (a[2] as { user?: { id?: string } })?.user?.id;
      if (a[0] !== "org:late-profile" || !user) return real.apply(this, a);
      calls.push(user);
      await answers.get(user);
      return real.apply(this, a);
    });
    const box = env.OUTBOX.get(env.OUTBOX.idFromName(`late-${crypto.randomUUID()}`));
    const rows = () => runInDurableObject(box, (_b, s) => s.storage.sql.exec(`SELECT key, attempts, dead FROM _ember_outbox ORDER BY seq`).toArray());
    const user = (id: string) => box.change("create", { id, email: `${id}@example.test`, org: "late-profile" });
    return { calls, answers, rows, user };
  };

  it("its answer still counts until the timeout: it is not sent again, and the row behind it goes then", async () => {
    const w = start();
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    w.answers.set(a, new Promise((r) => setTimeout(r, 1_250)));
    await w.user(a);
    await w.user(b);
    await vi.waitFor(async () => expect(await w.rows()).toEqual([]), 6_000);
    expect(w.calls).toEqual([a, b]);
  });

  it("with no answer at all it is parked after its last attempt, as a refusal is, and the row behind it goes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const w = start();
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    w.answers.set(a, new Promise(() => {}));
    await w.user(a);
    await w.user(b);
    await vi.waitFor(async () => expect(await w.rows()).toMatchObject([{ attempts: 3, dead: 1 }]), 12_000);
    expect(w.calls).toEqual([a, a, a, b]);
  }, 20_000);
});

describe("replication: a late answer", () => {
  /** A source, and one target whose calls the test answers. */
  const world = async (run: (w: {
    sql: SqlStorage;
    calls: Array<{ args: ReplicaApplyArgs; answer(r?: Partial<ReplicaApplyResult>): void }>;
    drain(o?: Partial<ReplicationOptions>, wait?: false): ReturnType<typeof drainReplication>;
    settle(): Promise<unknown>;
    target(): ReturnType<typeof replicationTargets>[number];
    due(): void;
  }) => Promise<void>) => {
    await runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`late-${crypto.randomUUID()}`)), async (_i, state) => {
      const { sql } = state.storage;
      ensureReplicationTables(sql);
      const calls: Array<{ args: ReplicaApplyArgs; answer(r?: Partial<ReplicaApplyResult>): void }> = [];
      const late: Late = { waitMs: 20, open: new Set(), then: () => undefined };
      await run({
        sql,
        calls,
        drain: (o, wait) => drainReplication(state.storage, env as never, {
          source: "test", snapshot: () => [], ...(wait === false ? {} : { late }), maxAttempts: 4, backoffBaseMs: 1,
          deliver: (_e, _t, args) => new Promise((r) => calls.push({ args, answer: (x) => r({ seq: 0, applied: 0, skipped: 0, ...x }) })),
          ...o,
        }),
        settle: () => Promise.all([...late.open].map((s) => s.done)),
        target: () => replicationTargets(sql, { target: "org:t" })[0]!,
        due: () => void sql.exec(`UPDATE _ember_replication_targets SET next_at = 0`),
      });
    });
  };
  const change = (sql: SqlStorage, op: "upsert" | "delete") => enqueueReplica(sql, [{ target: "org:t", table: "auth:member", id: "m1", op, ...(op === "upsert" ? { doc: {} } : {}) } as Parameters<typeof enqueueReplica>[1][number]]);
  const seqs = (args: ReplicaApplyArgs) => (args as { rows: Array<{ seq: number }> }).rows.map((r) => r.seq);

  it("of a batch confirms the rows it carried, never the same row changed since; until then nothing else is sent there", async () => {
    await world(async (w) => {
      change(w.sql, "upsert");
      await w.drain();
      change(w.sql, "delete");
      await w.drain();
      expect(w.calls.length).toBe(1);
      expect(w.target()).toMatchObject({ pending: 2, attempts: 1, last_error: "no answer within 20 ms" });
      w.calls[0]!.answer();
      await w.settle();
      expect(w.target()).toMatchObject({ pending: 1, attempts: 0, last_seq: 1, last_error: null });
      const next = w.drain(); // due at once
      await vi.waitFor(() => expect(w.calls.length).toBe(2));
      expect([seqs(w.calls[0]!.args), seqs(w.calls[1]!.args)]).toEqual([[1], [2]]);
      w.calls[1]!.answer();
      await next;
      expect(w.target()).toMatchObject({ pending: 0, last_seq: 2 });
    });
  });

  it("of a resync, or of a batch, confirms nothing once a resync was asked for after it", async () => {
    for (const first of ["resync", "batch"]) {
      await world(async (w) => {
        if (first === "resync") requestSnapshot(w.sql, "org:t");
        else change(w.sql, "upsert");
        await w.drain();
        requestSnapshot(w.sql, "org:t");
        w.calls[0]!.answer();
        await w.settle();
        expect(w.target(), first).toMatchObject({ snapshot: 1, attempts: 0, delivered_at: null });
        const next = w.drain();
        await vi.waitFor(() => expect(w.calls.length).toBe(2));
        w.calls[1]!.answer();
        await next;
        expect(w.target(), first).toMatchObject({ snapshot: 0, pending: 0 });
      });
    }
  });

  it("that never comes does not park the target; it leaves the errors that follow half of the attempts", async () => {
    await world(async (w) => {
      requestSnapshot(w.sql, "org:t");
      for (let i = 0; i < 6; i++) {
        await w.drain({ timeoutMs: 40 });
        await w.settle();
        expect(w.target()).toMatchObject({ dead: 0, snapshot: 1, attempts: Math.min(i + 1, 2) });
        w.due();
      }
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      for (const dead of [0, 1]) {
        await w.drain({ deliver: () => Promise.reject(new Error("refused")) });
        expect(w.target().dead).toBe(dead);
        w.due();
      }
    });
  });

  it("each resync is numbered above the one before it, with a clock that stands still or steps back, and after the source was restored", async () => {
    await world(async (w) => {
      const T = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(T);
      // As `applyArgs` does (packages/server/test/replica.test.ts holds the real one to it).
      let last = 0;
      const sent: number[] = [];
      const deliver: ReplicationOptions["deliver"] = async (_e, _t, args) => {
        const { at } = (args as { snapshot: { at: number } }).snapshot;
        sent.push(at);
        if (at < last) return { seq: 0, applied: 0, skipped: 0, stale: true, at: last };
        last = at;
        return { seq: 0, applied: 0, skipped: 0 };
      };
      const resync = async () => {
        requestSnapshot(w.sql, "org:t", 0);
        await w.drain({ deliver }, false);
      };
      await resync();
      await resync();
      clock.mockReturnValue(T - 5_000);
      await resync();
      expect(sent).toEqual([T, T + 1, T + 2]);
      // Restored to before all three (a point-in-time restore brings the number back too), the clock still behind.
      w.sql.exec(`DELETE FROM _ember_replication_meta WHERE key = 'resync_at'`);
      await resync();
      expect(w.target()).toMatchObject({ snapshot: 1, attempts: 1, dead: 0 });
      w.due();
      await w.drain({ deliver }, false);
      expect(sent.slice(3)).toEqual([T - 5_000, T + 4]);
      expect(w.target()).toMatchObject({ snapshot: 0, attempts: 0 });
      // With the clock right, the first one after a restore is above all.
      w.sql.exec(`DELETE FROM _ember_replication_meta WHERE key = 'resync_at'`);
      clock.mockReturnValue(T + 60_000);
      await resync();
      expect([sent.at(-1), w.target().snapshot]).toEqual([T + 60_000, 0]);
    });
  });
});
