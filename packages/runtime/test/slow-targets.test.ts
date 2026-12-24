/**
 * #597: one organization's shard that never answers, and how long the others wait for their changes; and at one Auth DO,
 * profile sync's app shard that never answers, whose turn comes first. By the platform's own alarms.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicaApplyArgs, ReplicaApplyResult } from "@freecorps/ember-server";
import { drainReplication, enqueueReplica, ensureReplicationTables, replicationTargets, requestSnapshot, Shard, type ReplicationOptions } from "../src/index.ts";
import { DRAIN_BYTES, drainTargets, outboxDDL, queueIndexes } from "../src/auth-sync-out.ts";
import { OPEN_BYTES, OPEN_SENDS, OUT_BYTES, RETRY_BYTES, type Late, type SendKind } from "../src/slow-sends.ts";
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

  it("with no answer at all it is never parked, whatever the attempts: it is sent again, and the row behind it waits its turn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = start();
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    let release = (): void => undefined;
    w.answers.set(a, new Promise<void>((r) => (release = r)));
    await w.user(a);
    await w.user(b);
    // One more than `maxAttempts` (3), and none of them an attempt.
    await vi.waitFor(() => expect(w.calls).toEqual([a, a, a, a]), 12_000);
    expect(await w.rows()).toMatchObject([{ attempts: 0, dead: 0 }, { attempts: 0, dead: 0 }]);
    expect(warn.mock.calls.filter(([m]) => String(m).includes("got no answer 3 times")).length).toBe(1);
    release();
    await vi.waitFor(async () => expect(await w.rows()).toEqual([]), 6_000);
    expect(w.calls.at(-1)).toBe(b);
  }, 20_000);

  it("a late refusal is an attempt like any other: after the last one the row is parked, and the row behind it goes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const w = start();
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    w.answers.get = (user) => (user === a ? new Promise((_, no) => setTimeout(() => no(new Error("refused")), 1_100)) : undefined);
    await w.user(a);
    await w.user(b);
    await vi.waitFor(async () => expect(await w.rows()).toMatchObject([{ attempts: 3, dead: 1 }]), 8_000);
    expect(w.calls).toEqual([a, a, a, b]);
  }, 20_000);

  it("a turn takes one second of its rows, though each answers in time: an organization's change waits no longer", async () => {
    const box = env.N1_LEFTOVER.get(env.N1_LEFTOVER.idFromName(`slow-${crypto.randomUUID()}`));
    const real = Shard.prototype.mutation;
    let rows = 0;
    vi.spyOn(Shard.prototype, "mutation").mockImplementation(async function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
      if (a[0] !== "org:slow-rows") return real.apply(this, a);
      await new Promise((r) => setTimeout(r, 400));
      rows++;
      return real.apply(this, a);
    });
    await runInDurableObject(box, async (b, s) => {
      setup(s.storage.sql, ["ok"]);
      for (let i = 0; i < 12; i++) await b.change("create", { id: crypto.randomUUID(), org: "slow-rows" });
      probes.replicaDeliveries.length = 0;
      s.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', 'ok', 'upsert', 'ok', 0)`);
    });
    await until(() => probes.replicaDeliveries.some((d) => d.target === "org:ok"));
    expect(rows).toBeLessThanOrEqual(4);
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
      expect(w.target()).toMatchObject({ pending: 2, attempts: 0, silent: 1, last_error: "no answer within 20 ms" });
      w.calls[0]!.answer();
      await w.settle();
      expect(w.target()).toMatchObject({ pending: 1, attempts: 0, silent: 0, last_seq: 1, last_error: null });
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

  it("that never comes does not park the target and is no attempt: its backoff grows to the longest, and the errors that follow have every attempt", async () => {
    await world(async (w) => {
      requestSnapshot(w.sql, "org:t");
      const waits: number[] = [];
      for (let i = 1; i <= 11; i++) {
        await w.drain({ timeoutMs: 40, backoffBaseMs: 1_000 });
        await w.settle();
        expect(w.target()).toMatchObject({ dead: 0, snapshot: 1, attempts: 0, silent: i });
        waits.push(Math.round((w.target().next_at - Date.now()) / 1_000));
        w.due();
      }
      expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      for (const dead of [0, 0, 0, 1]) {
        await w.drain({ deliver: () => Promise.reject(new Error("refused")) });
        expect(w.target().dead).toBe(dead);
        w.due();
      }
    });
  });

  it("is counted in a table an older runtime made too, which that runtime still writes after a rollback", async () => {
    await world(async (w) => {
      w.sql.exec(`ALTER TABLE _ember_replication_targets DROP COLUMN silent`);
      w.sql.exec(`INSERT INTO _ember_replication_targets (target, snapshot, next_at) VALUES ('org:t', 1, 0)`);
      ensureReplicationTables(w.sql);
      ensureReplicationTables(w.sql);
      await w.drain({ timeoutMs: 40 });
      await w.settle();
      expect(w.target()).toMatchObject({ silent: 1, attempts: 0 });
      w.sql.exec(`INSERT INTO _ember_replication_targets (target, next_at) VALUES ('org:u', 0) ON CONFLICT (target) DO NOTHING`);
      expect(replicationTargets(w.sql, { target: "org:u" })).toMatchObject([{ silent: 0 }]);
    });
  });

  it("of a page: the target is not due before the page after it may be answered, however long the resync takes", async () => {
    await world(async (w) => {
      requestSnapshot(w.sql, "org:t");
      const o = { timeoutMs: 300, pageSize: 1, snapshot: () => ["a", "b", "c", "d"].map((id) => ({ table: "auth:member", id, doc: {} })) };
      for (let page = 1; page <= 4; page++) {
        await w.drain(o); // the alarm of another change: nothing more starts there
        await vi.waitFor(() => expect(w.calls.length).toBe(page));
        await new Promise((r) => setTimeout(r, 150)); // two pages: as long as one send may take
        await w.drain(o);
        expect(w.calls.length).toBe(page);
        w.calls[page - 1]!.answer();
      }
      await w.settle();
      expect(new Set(w.calls.map((c) => (c.args as { snapshot: { id: string } }).snapshot.id)).size).toBe(1);
      expect(w.target()).toMatchObject({ snapshot: 0, silent: 0 });
    });
  });

  it("that refuses a page whose resync the target no longer knows says so, and only a newer resync there is called newer", async () => {
    for (const [ahead, said] of [[0, "refused: the target no longer holds the pages before this one"], [5, "refused as older than a resync that began there since"]] as const) {
      await world(async (w) => {
        requestSnapshot(w.sql, "org:t");
        await w.drain({
          deliver: async (_e, _t, args) => {
            const { first, at } = (args as { snapshot: { first?: true; at: number } }).snapshot;
            return first ? { seq: 0, applied: 0, skipped: 0 } : { seq: 0, applied: 0, skipped: 0, stale: true, at: at + ahead };
          },
          pageSize: 1,
          snapshot: () => ["a", "b"].map((id) => ({ table: "auth:member", id, doc: {} })),
        });
        expect(w.target().last_error).toContain(said);
      });
    }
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

describe("the sends that are out are bounded, though the turns go on without them", () => {
  const never = () => new Promise<never>(() => {});
  const inBox = (run: (state: DurableObjectState, late: Late) => Promise<void>) =>
    runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`open-${crypto.randomUUID()}`)), async (_i, state) => {
      ensureReplicationTables(state.storage.sql);
      await run(state, { waitMs: 20, open: new Set(), then: () => undefined });
    });
  /** Another queue's sends that nobody answers. */
  const fill = (late: Late, n: number, size: number, ms: number, kind: SendKind = "first") => {
    for (let i = 0; i < n; i++) late.open.add({ until: Date.now() + ms, size, kind, done: never() });
  };
  const change = (sql: SqlStorage, target: string, doc: Record<string, unknown> = {}) => enqueueReplica(sql, [{ target, table: "auth:member", id: "m", op: "upsert", doc }]);

  it("200 organizations whose resyncs answer slowly: their lists of rows stay below the bound, and every one is served", async () => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      const ORGS = 200;
      const rows = Array.from({ length: 1_000 }, (_, i) => ({ table: "auth:member", id: `m${i}`, doc: { role: "x".repeat(300) } }));
      const list = rows.length * 500;
      for (let i = 0; i < ORGS; i++) requestSnapshot(sql, `org:${i}`, 0);
      let held = 0;
      let most = 0;
      let ends = 0;
      const o: ReplicationOptions = {
        source: "auth", late, timeoutMs: 2_000, pageSize: 250,
        snapshot: () => ((most = Math.max(most, ++held)), rows.slice()),
        deliver: async (_e, _t, args) => {
          await new Promise((r) => setTimeout(r, 30));
          if ((args as { snapshot?: { end?: unknown } }).snapshot?.end) held--, ends++;
          return { seq: 0, applied: 0, skipped: 0 };
        },
      };
      let turns = 0;
      for (const t0 = Date.now(); ends < ORGS && Date.now() - t0 < 20_000; turns++) {
        const { next } = await drainReplication(state.storage, env as never, o);
        // As the alarm: at `next`, or when a late answer arms it.
        if (next !== null && next > Date.now()) await Promise.race([new Promise((r) => setTimeout(r, next - Date.now())), ...[...late.open].map((s) => s.done)]);
      }
      expect(ends).toBe(ORGS);
      expect(most * list).toBeLessThanOrEqual(OPEN_BYTES + 8 * list); // and those one turn has under way
      expect(turns).toBeLessThan(ORGS * 2);
    });
  }, 30_000);

  it("40 app shards that never answer, 1 MB each: at most 16 MB are out", async () => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      sql.exec(outboxDDL("open_q"));
      for (const q of queueIndexes("open_q")) sql.exec(q);
      for (let i = 0; i < 40; i++) sql.exec(`INSERT INTO open_q (key, fn, shard, event, args, next_at, created_at) VALUES ('k', 'f', ?, 'x', ?, 0, 0)`, `org:${i}`, JSON.stringify({ key: "k", x: "x".repeat(1_000_000) }));
      let bytes = 0;
      const next = await drainTargets({
        sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000,
        late: { ...late, current: () => true },
        send: (_t, rows) => ((bytes += JSON.stringify(rows).length), never()),
      });
      expect(bytes).toBeGreaterThan(8_000_000);
      expect(bytes).toBeLessThanOrEqual(DRAIN_BYTES + 1_001_000); // one more may start below it
      // The others go when the first of these ends, not at once.
      expect(next! - Date.now()).toBeGreaterThan(300);
      expect(next! - Date.now()).toBeLessThanOrEqual(1_000);
    });
  });

  /** What is open, and who still goes beside it. */
  const FULL: Array<[string, number, number, SendKind, SendKind[]]> = [
    ["100 sends", OPEN_SENDS, 0, "first", ["first"]],
    ["8 MB of first tries", 8, OPEN_BYTES / 8, "first", ["first", "retry"]],
    ["one resync of 9 MB", 1, 9 * 1024 * 1024, "resync", ["first", "retry"]],
    ["one resync of 30 MB", 1, 30 * 1024 * 1024, "resync", ["first", "retry"]],
    ["12 MB, retries among them", 12, RETRY_BYTES / 12, "retry", ["first"]],
    ["16 MB", 16, OUT_BYTES / 16, "first", []],
    ["1,024 sends of nothing", 1_024, 0, "first", []],
  ];

  it.each(FULL)("with %s open: who goes (in batches of 64 KB), and the rest once the first of them ends", async (_n, n, size, kind, go) => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      fill(late, n, size, 700, kind);
      // Resyncs that failed before, due first: they take no retry's place.
      for (let i = 0; i < 8; i++) requestSnapshot(sql, `org:resync${i}`, 0);
      sql.exec(`UPDATE _ember_replication_targets SET attempts = 1`);
      for (let i = 0; i < 2; i++) change(sql, "org:retry", { x: "x".repeat(40_000) });
      sql.exec(`UPDATE _ember_replication_targets SET silent = 1, next_at = 1 WHERE target = 'org:retry'`);
      requestSnapshot(sql, "org:resync", 0);
      for (let i = 0; i < 2; i++) change(sql, "org:first", { x: "x".repeat(40_000) });
      const sent: string[] = [];
      const drain = () => drainReplication(state.storage, env as never, { source: "auth", late, snapshot: () => [], deliver: async (_e, t, args) => (sent.push(`${t.slice(4)} ${(args as { rows?: unknown[] }).rows?.length ?? "all"}`), { seq: 0, applied: 0, skipped: 0 }) });
      const { next } = await drain();
      expect(sent.sort()).toEqual(go.flatMap((k) => [`${k} 1`, `${k} 1`]));
      expect(next! - Date.now()).toBeGreaterThan(300); // no turn after turn
      late.open.clear();
      sent.length = 0;
      await drain();
      await drain(); // 8 that failed before per turn
      expect(sent.sort()).toEqual([...(["first", "retry"] as const).filter((k) => !go.includes(k)).map((k) => `${k} 2`), "resync all", ...Array.from({ length: 8 }, (_, i) => `resync${i} all`)].sort());
    });
  });

  it.each(FULL)("with %s open, a queue's: who goes (in batches of 64 KB), and the rest once the first of them ends", async (_n, n, size, kind, go) => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      sql.exec(outboxDDL("open_q"));
      for (const q of queueIndexes("open_q")) sql.exec(q);
      const row = (to: string, due: number) => sql.exec(`INSERT INTO open_q (key, fn, shard, event, args, attempts, next_at, created_at) VALUES ('k', 'f', ?, 'x', ?, ?, ?, 0)`, to, JSON.stringify({ key: "k", x: "x".repeat(40_000) }), due === 1 ? 1 : 0, due);
      fill(late, n, size, 700, kind);
      row("org:retry", 1);
      row("org:first", 0);
      row("org:first", Number.MAX_SAFE_INTEGER);
      const sent: string[] = [];
      const pace = { fresh: 0, retry: 0 };
      const drain = () =>
        drainTargets({
          sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000, pace,
          late: { ...late, current: () => true },
          send: async (t, rows) => (sent.push(`${t.slice(4)} ${rows.length}`), rows.at(-1)!.pseq),
        });
      await drain();
      const next = await drain();
      expect(sent).toEqual([...(go.includes("first") ? ["first 1"] : []), ...(go.includes("retry") ? ["retry 1"] : []), ...(go.includes("first") ? ["first 1"] : [])]);
      if (go.length === 2) return expect(next).toBeNull();
      expect(next! - Date.now()).toBeGreaterThan(300);
      late.open.clear();
      pace.fresh = pace.retry = 0; // that time, come
      sent.length = 0;
      expect(await drain()).toBeNull();
      expect(sent).toEqual([...(go.includes("first") ? [] : ["first 2"]), "retry 1"]);
    });
  });

  it("nearly full, a queue's pass starts no more retries than there is room for, and the others wait for the first to end", async () => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      sql.exec(outboxDDL("open_q"));
      for (const q of queueIndexes("open_q")) sql.exec(q);
      for (let i = 0; i < 20; i++) sql.exec(`INSERT INTO open_q (key, fn, shard, event, args, attempts, next_at, created_at) VALUES ('k', 'f', ?, 'x', '{"key":"k"}', 1, 1, 0)`, `org:${i}`);
      fill(late, OPEN_SENDS - 5, 0, 700);
      let calls = 0;
      const next = await drainTargets({
        sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000,
        late: { ...late, current: () => true },
        send: () => (calls++, never()),
      });
      expect(calls).toBe(5);
      expect(next! - Date.now()).toBeGreaterThan(300);
    });
  });

  it("a turn tries 8 of the targets that failed before again, and waits for them once", async () => {
    await inBox(async (state, late) => {
      const { sql } = state.storage;
      for (let i = 0; i < 30; i++) change(sql, `org:${i}`);
      sql.exec(`UPDATE _ember_replication_targets SET silent = 1, next_at = 0`);
      let calls = 0;
      await drainReplication(state.storage, env as never, { source: "auth", late, snapshot: () => [], deliver: () => (calls++, never()) });
      expect(calls).toBe(8);
    });
  });
});
