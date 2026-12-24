/**
 * #597, by a clock that stands still: sends of one Auth object that get no answer in the turn that made them, where what
 * happens depends on where a time falls between two others (a wait, a timeout, a backoff). Time goes on only where the test
 * says so: a runner that stalls moves none of it (#639). A file of its own, without a shard: every object of an isolate
 * has the same timers, and one object's must not run in another's turn. The platform's own alarms: `slow-targets.test.ts`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicaApplyArgs, ReplicaApplyResult } from "@freecorps/ember-server";
import { drainReplication, enqueueReplica, ensureReplicationTables, replicationTargets, requestSnapshot, type ReplicationOptions } from "../src/index.ts";
import { DRAIN_BYTES, drainTargets, outboxDDL, queueIndexes } from "../src/auth-sync-out.ts";
import { OPEN_BYTES, OPEN_SENDS, OUT_BYTES, RETRY_BYTES, type Late, type SendKind } from "../src/slow-sends.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
/** Stops the isolate's clock and its timers: from here on only `pass` and `ended` move them (`vi.waitFor` would too). */
const stopClock = () => void vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** `p`, with the clock stopped: once nothing but a timer can end it, time goes to the next one. */
const ended = async <T>(p: Promise<T>): Promise<T> => {
  let over = false;
  const end = () => void (over = true);
  p.then(end, end);
  for (await pass(0); !over; await pass(0)) await vi.advanceTimersToNextTimerAsync();
  return p;
};

describe("one Auth DO's profile sync, in order: a delivery with no answer yet", () => {
  /** An Auth object whose clock, alarm and app shard are the test's. */
  const world = (run: (w: {
    /** The users delivered, in order; the last one waits for `answer`. */
    calls: string[];
    /** Answers it, and what that lets go goes (an alarm is set 1 ms ahead: `alarmTime`). */
    answer(error?: Error): Promise<void>;
    rows(): Record<string, unknown>[];
    user(id: string): Promise<void>;
    goesBy(ms: number): Promise<void>;
    /** Until `ms` after the last delivery was sent. */
    sinceSent(ms: number): Promise<void>;
  }) => Promise<void>) =>
    runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`late-${crypto.randomUUID()}`)), async (box, { storage }) => {
      const calls: string[] = [];
      let sent = 0;
      let answer: (e?: Error) => void = () => undefined;
      vi.spyOn((box as unknown as { env: typeof env }).env.SHARD, "get").mockReturnValue({
        mutation: (_s: string, _f: string, args: { user: { id: string } }) =>
          new Promise((yes, no) => {
            calls.push(args.user.id);
            sent = Date.now();
            answer = (e) => (e ? no(e) : yes({ ok: true, value: null }));
          }),
      } as never);
      stopClock();
      // The platform's alarm goes by its own clock: here it is one time, and runs when that has come, never twice at once.
      let alarm: number | null = null;
      vi.spyOn(storage, "getAlarm").mockImplementation(async () => alarm);
      vi.spyOn(storage, "setAlarm").mockImplementation(async (at) => void (alarm = Number(at)));
      let running: Promise<void> | null = null;
      const goesBy = async (ms: number) => {
        for (const end = Date.now() + ms; ; await pass(Math.min(10, end - Date.now(), !running && alarm !== null ? alarm - Date.now() : 10))) {
          for (await pass(0); !running && alarm !== null && alarm <= Date.now(); await pass(0)) {
            alarm = null;
            running = box.alarm().finally(() => (running = null));
          }
          if (Date.now() >= end) return;
        }
      };
      await run({
        calls,
        answer: async (e) => (answer(e), goesBy(1)),
        rows: () => storage.sql.exec(`SELECT key, attempts, dead FROM _ember_outbox ORDER BY seq`).toArray(),
        user: (id) => box.change("create", { id, email: `${id}@example.test`, org: "late-profile" }),
        goesBy,
        sinceSent: (ms) => goesBy(sent + ms - Date.now()),
      });
    });
  // A turn waits 1,000 ms for a delivery. Its timeout is `sendTimeoutMs` in worker.ts; then 20 ms of backoff, 40 at most.
  const TIMEOUT = 1_500;
  const LAST = TIMEOUT - 1;

  it("its answer still counts until the timeout: it is not sent again, and the row behind it goes then", async () => {
    await world(async (w) => {
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
      await w.user(a);
      await w.user(b);
      await w.goesBy(1);
      await w.sinceSent(LAST);
      expect(w.calls).toEqual([a]);
      await w.answer();
      expect(w.calls).toEqual([a, b]);
      await w.answer();
      expect(w.rows()).toEqual([]);
      await w.goesBy(5_000);
      expect(w.calls).toEqual([a, b]);
    });
  });

  it("with no answer at all it is never parked, whatever the attempts: it is sent again, and the row behind it waits its turn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await world(async (w) => {
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
      await w.user(a);
      await w.user(b);
      await w.goesBy(1);
      // One more than `maxAttempts` (3), and none of them an attempt.
      for (let n = 1; n <= 4; n++) {
        await w.sinceSent(LAST);
        expect(w.calls).toEqual(Array(n).fill(a));
        expect(w.rows()).toMatchObject([{ attempts: 0, dead: 0 }, { attempts: 0, dead: 0 }]);
        if (n < 4) await w.sinceSent(TIMEOUT + 40);
      }
      expect(warn.mock.calls.filter(([m]) => String(m).includes("got no answer 3 times")).length).toBe(1);
      await w.answer();
      await w.answer();
      expect(w.rows()).toEqual([]);
      expect(w.calls).toEqual([a, a, a, a, b]);
    });
  });

  it("a late refusal is an attempt like any other: after the last one the row is parked, and the row behind it goes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await world(async (w) => {
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
      await w.user(a);
      await w.user(b);
      await w.goesBy(1);
      for (let n = 1; n <= 3; n++) {
        await w.sinceSent(LAST);
        expect(w.calls).toEqual(Array(n).fill(a));
        await w.answer(new Error("refused"));
        expect(w.rows()[0]).toMatchObject({ attempts: n, dead: n === 3 ? 1 : 0 });
        if (n < 3) await w.goesBy(40);
      }
      expect(w.calls).toEqual([a, a, a, b]);
      await w.answer();
      expect(w.rows()).toMatchObject([{ attempts: 3, dead: 1 }]);
    });
  });
});

describe("replication: a late answer", () => {
  type Call = { args: ReplicaApplyArgs; at: number; answer(r?: Partial<ReplicaApplyResult>): void };
  /** A source, and one target whose calls the test answers, by a clock that stands still. */
  const world = async (run: (w: {
    sql: SqlStorage;
    calls: Call[];
    /** A turn that has begun: the calls it makes at once are out. */
    begin(o?: Partial<ReplicationOptions>): ReturnType<typeof drainReplication>;
    /** A whole turn, and the time it takes. */
    drain(o?: Partial<ReplicationOptions>, wait?: false): ReturnType<typeof drainReplication>;
    /** The end of the open sends: their answers, or their timeouts. */
    settle(): Promise<unknown>;
    target(): ReturnType<typeof replicationTargets>[number];
    due(): void;
  }) => Promise<void>) => {
    await runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`late-${crypto.randomUUID()}`)), async (_i, state) => {
      const { sql } = state.storage;
      ensureReplicationTables(sql);
      const calls: Call[] = [];
      const late: Late = { waitMs: 20, open: new Set(), then: () => undefined };
      const begin = (o?: Partial<ReplicationOptions>, wait?: false) => drainReplication(state.storage, env as never, {
        source: "test", snapshot: () => [], ...(wait === false ? {} : { late }), maxAttempts: 4, backoffBaseMs: 1,
        deliver: (_e, _t, args) => new Promise((r) => calls.push({ args, at: Date.now(), answer: (x) => r({ seq: 0, applied: 0, skipped: 0, ...x }) })),
        ...o,
      });
      stopClock();
      await run({
        sql,
        calls,
        begin,
        drain: (o, wait) => ended(begin(o, wait)),
        settle: () => ended(Promise.all([...late.open].map((s) => s.done))),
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
      const next = w.begin(); // due at once
      await pass(0);
      expect(w.calls.length).toBe(2);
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
        const next = w.begin();
        await pass(0);
        expect(w.calls.length).toBe(2);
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
        waits.push((w.target().next_at - Date.now()) / 1_000);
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
        expect(w.calls.length).toBe(page);
        await pass(w.calls[page - 1]!.at + o.timeoutMs - 1 - Date.now()); // as long as one send may take: two pages are past the first one's
        await w.drain(o);
        expect(w.calls.length).toBe(page);
        w.calls[page - 1]!.answer();
        await pass(0);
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
      stopClock();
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
        const { next } = await ended(drainReplication(state.storage, env as never, o));
        // As the alarm: at `next`, or when a late answer arms it.
        if (next !== null && next > Date.now()) await ended(Promise.race([new Promise((r) => setTimeout(r, next - Date.now())), ...[...late.open].map((s) => s.done)]));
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
      const next = await ended(drainTargets({
        sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000,
        late: { ...late, current: () => true },
        send: (_t, rows) => ((bytes += JSON.stringify(rows).length), never()),
      }));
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
      const drain = () => ended(drainReplication(state.storage, env as never, { source: "auth", late, snapshot: () => [], deliver: async (_e, t, args) => (sent.push(`${t.slice(4)} ${(args as { rows?: unknown[] }).rows?.length ?? "all"}`), { seq: 0, applied: 0, skipped: 0 }) }));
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
        ended(drainTargets({
          sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000, pace,
          late: { ...late, current: () => true },
          send: async (t, rows) => (sent.push(`${t.slice(4)} ${rows.length}`), rows.at(-1)!.pseq),
        }));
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
      const next = await ended(drainTargets({
        sql: sql as never, queue: { label: "q", table: "open_q", sev: "open_s", mine: () => "" }, tx: (f) => f(), now: Date.now, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 1_000,
        late: { ...late, current: () => true },
        send: () => (calls++, never()),
      }));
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
      await ended(drainReplication(state.storage, env as never, { source: "auth", late, snapshot: () => [], deliver: () => (calls++, never()) }));
      expect(calls).toBe(8);
    });
  });
});
