// The replication outbox (replication.ts) on a plain SQLite DO, with a fake delivery: per-target order, backoff of one
// target without holding the others, parking of a batch that keeps failing (then a resync), gap → resync, snapshot cut.
// End to end with the real Auth DO and real shards: examples/files-auth-jobs/test/orgs.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import type { ReplicaApplyArgs, ReplicaApplyResult } from "@freecorps/ember-server";
import { describe, expect, it, vi } from "vitest";
import { authOutbox, authReplicaReader, drainReplication, enqueueReplica, ensureReplicationTables, nextReplicationAt, replicationOutbox, replicationTargets, replicationWaits, requestSnapshot, type ReplicationOptions, type SnapshotWait } from "../src/index.ts";
import { resyncRestored } from "../src/replication.ts";
import { probes, replicaSpec } from "./worker.ts";

const box = () => env.OUTBOX.get(env.OUTBOX.idFromName(`replication-${crypto.randomUUID()}`));

/** A target that applies like `_ember:replicaApply` (high-water mark, gap check), in memory. */
function fakeTargets() {
  const state = new Map<string, { seq: number; rows: Map<string, unknown> }>();
  const calls: Array<{ target: string; args: ReplicaApplyArgs }> = [];
  const failing = new Set<string>();
  const deliver = async (_e: unknown, target: string, args: ReplicaApplyArgs): Promise<ReplicaApplyResult> => {
    calls.push({ target, args });
    if (failing.has(target)) throw new Error(`${target} is down`);
    const s = state.get(target) ?? { seq: 0, rows: new Map() };
    state.set(target, s);
    if ("snapshot" in args && args.snapshot) {
      if (args.snapshot.first) s.rows.clear();
      for (const r of args.snapshot.rows) s.rows.set(`${r.table}/${r.id}`, r.doc);
      if (args.snapshot.end) s.seq = args.snapshot.end.cut;
      return { seq: s.seq, applied: args.snapshot.rows.length, skipped: 0 };
    }
    const d = args as Extract<ReplicaApplyArgs, { rows: unknown[] }>;
    if (s.seq < d.prev) return { seq: s.seq, applied: 0, skipped: d.rows.length, resync: true };
    let applied = 0;
    for (const r of d.rows) {
      if (r.seq <= s.seq) continue;
      if (r.op === "delete") s.rows.delete(`${r.table}/${r.id}`);
      else s.rows.set(`${r.table}/${r.id}`, r.doc);
      s.seq = r.seq;
      applied++;
    }
    return { seq: s.seq, applied, skipped: d.rows.length - applied };
  };
  return { state, calls, failing, deliver };
}

const opts = (t: ReturnType<typeof fakeTargets>, snapshot: ReplicationOptions["snapshot"] = () => []): ReplicationOptions => ({
  source: "test",
  snapshot,
  deliver: t.deliver as NonNullable<ReplicationOptions["deliver"]>,
  maxAttempts: 2,
  backoffBaseMs: 10_000,
  batch: 2,
});

describe("replication outbox", () => {
  it("the drain creates its tables once per storage, not every turn", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const ddl: string[] = [];
      const real = state.storage.sql;
      const sql = { exec: (q: string, ...b: unknown[]) => (/^\s*CREATE /i.test(q) && ddl.push(q), real.exec(q, ...(b as []))) } as unknown as SqlStorage;
      const storage = { sql, transactionSync: <T>(f: () => T) => state.storage.transactionSync(f) } as unknown as DurableObjectStorage;
      await drainReplication(storage, env as never, opts(t));
      const first = ddl.length;
      expect(first).toBeGreaterThan(0);
      enqueueReplica(real, [{ target: "org:a", table: "auth:member", id: "m1", op: "upsert", doc: { role: "member" } }]);
      expect(await drainReplication(storage, env as never, opts(t))).toMatchObject({ delivered: 1 });
      await drainReplication(storage, env as never, opts(t));
      expect(ddl).toHaveLength(first);
    });
  });

  it("delivers in seq order per target, in batches, and deletes what was applied", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      enqueueReplica(sql, [
        { target: "org:a", table: "auth:member", id: "m1", op: "upsert", doc: { role: "member" } },
        { target: "org:b", table: "auth:member", id: "m2", op: "upsert", doc: { role: "owner" } },
        { target: "org:a", table: "auth:member", id: "m1", op: "upsert", doc: { role: "admin" } },
        { target: "org:a", table: "auth:member", id: "m3", op: "upsert", doc: { role: "member" } },
        { target: "org:a", table: "auth:member", id: "m3", op: "delete" },
        { target: "bad name", table: "auth:member", id: "x", op: "delete" },
      ]);
      const r = await drainReplication(state.storage, env as never, opts(t));
      expect(r).toMatchObject({ delivered: 5, failed: 0, next: null });
      expect([...t.state.get("org:a")!.rows]).toEqual([["auth:member/m1", { role: "admin" }]]);
      // org:a got 2 + 2 rows: each batch says what was delivered before it.
      const a = t.calls.filter((c) => c.target === "org:a").map((c) => (c.args as { prev: number; rows: Array<{ seq: number }> }));
      expect(a.map((x) => [x.prev, x.rows.map((r) => r.seq)])).toEqual([[0, [1, 3]], [3, [4, 5]]]);
      expect(replicationTargets(sql).map((x) => [x.target, x.last_seq, x.pending])).toEqual([["org:a", 5, 0], ["org:b", 2, 0]]);
    });
  });

  it("a failing target backs off without holding the others; after maxAttempts its batch is parked and the target resynced", async () => {
    const t = fakeTargets();
    t.failing.add("org:down");
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      enqueueReplica(sql, [
        { target: "org:down", table: "auth:member", id: "m1", op: "upsert", doc: { role: "member" } },
        { target: "org:up", table: "auth:member", id: "m2", op: "upsert", doc: { role: "member" } },
      ]);
      const first = await drainReplication(state.storage, env as never, opts(t, () => [{ table: "auth:member", id: "m1", doc: { role: "now" } }]));
      expect(first).toMatchObject({ delivered: 1, failed: 1 });
      expect(t.state.get("org:up")!.seq).toBe(2);
      const [down] = replicationTargets(sql, { target: "org:down" });
      expect(down).toMatchObject({ attempts: 1, pending: 1, last_error: "org:down is down" });
      // What the dashboard's Replication screen shows: the oldest waiting row, the outbox depth, the source's seq.
      const enqueuedAt = Number(sql.exec(`SELECT created_at FROM _ember_replication WHERE target = 'org:down'`).one().created_at);
      expect(down!.oldest_at).toBe(enqueuedAt);
      expect(replicationTargets(sql, { target: "org:up" })[0]).toMatchObject({ last_seq: 2, pending: 0, oldest_at: null });
      expect(replicationOutbox(sql)).toEqual({ seq: 2, depth: 1, parked: 0, oldestAt: enqueuedAt });
      expect(first.next).toBe(down!.next_at);
      // Due again (the backoff passed): the second failure parks the row and asks for a resync.
      sql.exec(`UPDATE _ember_replication_targets SET next_at = 0`);
      await drainReplication(state.storage, env as never, opts(t));
      expect(replicationTargets(sql, { target: "org:down" })[0]).toMatchObject({ snapshot: 1, attempts: 0, pending: 0 });
      expect(sql.exec(`SELECT dead FROM _ember_replication WHERE target = 'org:down'`).toArray()).toEqual([{ dead: 1 }]);
      expect(replicationOutbox(sql)).toMatchObject({ seq: 2, depth: 0, parked: 1, oldestAt: null });
      // The target is back: the resync carries the current rows, cut at the source's last seq.
      t.failing.delete("org:down");
      await drainReplication(state.storage, env as never, opts(t, () => [{ table: "auth:member", id: "m1", doc: { role: "now" } }]));
      expect(t.state.get("org:down")).toEqual({ seq: 2, rows: new Map([["auth:member/m1", { role: "now" }]]) });
      expect(replicationTargets(sql, { target: "org:down" })[0]).toMatchObject({ snapshot: 0, last_seq: 2, dead: 0 });
      expect(nextReplicationAt(sql)).toBeNull();
    });
  });

  describe("a parked target (#854)", () => {
    const HOUR = 60 * 60_000;
    /** `org:down` refuses everything until its resync is parked too. */
    const parked = async (run: (w: { sql: SqlStorage; t: ReturnType<typeof fakeTargets>; drain(o?: Partial<ReplicationOptions>): ReturnType<typeof drainReplication>; due(): void; down(): ReturnType<typeof replicationTargets>[number]; tries(): number; add(target: string): void }) => Promise<void>) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const t = fakeTargets();
      t.failing.add("org:down");
      await runInDurableObject(box(), async (_i, state) => {
        const sql = state.storage.sql;
        ensureReplicationTables(sql);
        const add = (target: string) => void enqueueReplica(sql, [{ target, table: "auth:member", id: "m1", op: "upsert", doc: { role: "member" } }]);
        const drain = (o: Partial<ReplicationOptions> = {}) => drainReplication(state.storage, env as never, { ...opts(t, () => [{ table: "auth:member", id: "m1", doc: { role: "now" } }]), ...o });
        const due = () => void sql.exec(`UPDATE _ember_replication_targets SET next_at = 0 WHERE target = 'org:down'`);
        const down = () => replicationTargets(sql, { target: "org:down" })[0]!;
        add("org:down");
        // Two refusals of the batch, two of its resync (`maxAttempts`).
        for (let i = 0; i < 4; i++) {
          due();
          await drain();
        }
        expect(down()).toMatchObject({ dead: 1, snapshot: 1, attempts: 2 });
        t.calls.length = 0;
        await run({ sql, t, drain, due, down, add, tries: () => t.calls.filter((c) => c.target === "org:down").length });
      });
    };
    const inAnHour = (at: number | null, since = Date.now()) => {
      expect(at! - since).toBeGreaterThan(HOUR - 60_000);
      expect(at! - since).toBeLessThanOrEqual(HOUR);
    };

    it("gets one more try an hour, stays listed as parked, and has the source's rows once one passes", async () => {
      await parked(async (w) => {
        inAnHour(nextReplicationAt(w.sql));
        for (let i = 0; i < 3; i++) await w.drain();
        expect(w.tries()).toBe(0);
        for (const n of [1, 2]) {
          w.due();
          for (let i = 0; i < 3; i++) await w.drain();
          expect(w.tries()).toBe(n);
          expect(w.down()).toMatchObject({ dead: 1, snapshot: 1, attempts: 2 + n, last_error: "org:down is down" });
          inAnHour(nextReplicationAt(w.sql));
        }
        // A change meanwhile waits, and brings no try of its own.
        w.add("org:down");
        await w.drain();
        expect(w.tries()).toBe(2);
        // The shard is well again.
        w.t.failing.delete("org:down");
        w.due();
        await w.drain();
        expect(w.down()).toMatchObject({ dead: 0, snapshot: 0, attempts: 0, last_error: null, pending: 0 });
        expect(w.t.state.get("org:down")!.rows).toEqual(new Map([["auth:member/m1", { role: "now" }]]));
        expect(nextReplicationAt(w.sql)).toBeNull();
        // What fails after that is a first failure again.
        w.t.failing.add("org:down");
        w.add("org:down");
        await w.drain();
        expect(w.down()).toMatchObject({ dead: 0, attempts: 1 });
        expect(w.down().next_at - Date.now()).toBeLessThanOrEqual(10_000);
      });
    });

    it("a change that fails right after the try that passed is a first failure, with the short wait", async () => {
      await parked(async (w) => {
        w.due();
        await w.drain({
          deliver: async (e, target, args) => {
            if (!("snapshot" in args)) throw new Error("refused");
            w.t.failing.delete(target);
            const r = await w.t.deliver(e, target, args);
            w.add(target); // above the resync's cut: sent in the same turn
            return r;
          },
        });
        expect(w.down()).toMatchObject({ dead: 0, snapshot: 0, attempts: 1, pending: 1, last_error: "refused" });
        expect(w.down().next_at - Date.now()).toBeLessThanOrEqual(10_000);
      });
    });

    it("a try without an answer keeps the hour too", async () => {
      await parked(async (w) => {
        for (const silent of [1, 2]) {
          w.due();
          await w.drain({ timeoutMs: 1, deliver: () => new Promise(() => {}) });
          expect(w.down()).toMatchObject({ dead: 1, silent, attempts: 2 });
          inAnHour(nextReplicationAt(w.sql));
        }
      });
    });

    it("the others that failed go first", async () => {
      await parked(async (w) => {
        w.add("org:up");
        w.sql.exec(`UPDATE _ember_replication_targets SET attempts = 1, next_at = 1 WHERE target = 'org:up'`);
        w.due();
        await w.drain({ concurrency: 1 });
        expect(w.t.calls.map((c) => c.target)).toEqual(["org:up"]);
        await w.drain({ concurrency: 1 });
        expect(w.tries()).toBe(1);
      });
    });

    it("has one place of a turn that others which failed would fill, and one only", async () => {
      await parked(async (w) => {
        const others = Array.from({ length: 10 }, (_, i) => `org:busy-${i}`);
        for (const target of [...others, "org:down-2"]) {
          w.t.failing.add(target);
          w.add(target);
        }
        const turn = async () => {
          w.t.calls.length = 0;
          w.sql.exec(`UPDATE _ember_replication_targets SET attempts = 1, next_at = 1 WHERE target LIKE 'org:busy-%'`);
          await w.drain({ concurrency: 8, maxAttempts: 100 });
          return w.t.calls.map((c) => c.target).filter((x) => x.startsWith("org:down"));
        };
        w.sql.exec(`UPDATE _ember_replication_targets SET dead = 1, snapshot = 1, attempts = 2, next_at = 2 WHERE target = 'org:down-2'`);
        w.t.failing.delete("org:down");
        w.due();
        expect([await turn(), w.t.calls.length]).toEqual([["org:down"], 8]);
        expect(w.down()).toMatchObject({ dead: 0, snapshot: 0 });
        expect([await turn(), w.t.calls.length]).toEqual([["org:down-2"], 8]);
        // None is due: the others have all of them.
        expect([await turn(), w.t.calls.length]).toEqual([[], 8]);
      });
    });
  });

  it("a target that answers resync (gap) gets a snapshot; deltas up to its cut are dropped, later ones apply", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m1", op: "upsert", doc: { v: 1 } }]);
      await drainReplication(state.storage, env as never, opts(t));
      // The target loses everything (a restore): the next delivery (prev 1 > its mark 0) reveals it.
      t.state.delete("org:a");
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m2", op: "upsert", doc: { v: 2 } }]);
      let current = [{ table: "auth:member", id: "m1", doc: { v: 1 } }, { table: "auth:member", id: "m2", doc: { v: 2 } }];
      const r = await drainReplication(state.storage, env as never, opts(t, () => current));
      expect(r.next).not.toBeNull();
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ snapshot: 1 });
      // A write lands before the resync runs: it is in the snapshot (current state) and its delta is at or below the cut.
      current = [...current, { table: "auth:member", id: "m3", doc: { v: 3 } }];
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m3", op: "upsert", doc: { v: 3 } }]);
      await drainReplication(state.storage, env as never, opts(t, () => current));
      expect(t.state.get("org:a")!.seq).toBe(3);
      expect([...t.state.get("org:a")!.rows.keys()].sort()).toEqual(["auth:member/m1", "auth:member/m2", "auth:member/m3"]);
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ pending: 0, last_seq: 3 });
      // A later write applies on top.
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m1", op: "delete" }]);
      await drainReplication(state.storage, env as never, opts(t, () => current));
      expect([...t.state.get("org:a")!.rows.keys()].sort()).toEqual(["auth:member/m2", "auth:member/m3"]);
      // Admin resync of a parked target clears it.
      sql.exec(`UPDATE _ember_replication_targets SET dead = 1`);
      requestSnapshot(sql, "org:a");
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ dead: 0, snapshot: 1 });
    });
  });

  describe("who waits is found without a look at the others (#1011: an alarm asks twice a minute)", () => {
    /** The tables as 0.13 made them, and what it asked them. */
    const DDL_0_13 = [
      `CREATE TABLE IF NOT EXISTS _ember_replication (seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, tbl TEXT NOT NULL, sid TEXT NOT NULL, op TEXT NOT NULL, doc TEXT, created_at INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0)`,
      `CREATE INDEX IF NOT EXISTS _ember_replication_by_target ON _ember_replication (target, dead, seq)`,
      `CREATE TABLE IF NOT EXISTS _ember_replication_targets (target TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, snapshot INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, dead INTEGER NOT NULL DEFAULT 0, last_error TEXT, delivered_at INTEGER, silent INTEGER NOT NULL DEFAULT 0)`,
    ];
    const WAITS_0_13 = "(snapshot = 1 OR EXISTS (SELECT 1 FROM _ember_replication r WHERE r.target = t.target AND r.dead = 0))";
    const KINDS_0_13 = { all: "1", first: "attempts = 0 AND silent = 0 AND snapshot = 0", retry: "(attempts > 0 OR silent > 0) AND snapshot = 0", resync: "snapshot = 1" };
    const next013 = (sql: SqlStorage) => Object.values(KINDS_0_13).map((k) => sql.exec(`SELECT MIN(next_at) AS at FROM _ember_replication_targets t WHERE ${k} AND ${WAITS_0_13}`).one().at);
    const next = (sql: SqlStorage) => [undefined, "first" as const, "retry" as const, "resync" as const].map((k) => nextReplicationAt(sql, k));
    const due013 = (sql: SqlStorage, failed: boolean, limit: number) =>
      sql.exec(`SELECT target FROM _ember_replication_targets t WHERE ${failed ? "(attempts > 0 OR silent > 0)" : "attempts = 0 AND silent = 0"} AND next_at <= ? AND ${WAITS_0_13} ORDER BY t.dead, next_at LIMIT ?`, Date.now(), limit).toArray().map((r) => String(r.target));
    const indexes = (sql: SqlStorage) => sql.exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name LIKE '_ember_replication%' ORDER BY name`).toArray().map((r) => r.name);
    const NOW = ["_ember_replication_targets_resync", "_ember_replication_waiting"];
    /** The rows that `f` reads and writes. */
    const cost = async (storage: DurableObjectStorage, f: () => unknown) => {
      const { sql } = storage;
      const real = sql.exec.bind(sql);
      const cursors: Array<{ rowsRead: number; rowsWritten: number }> = [];
      const spy = vi.spyOn(sql, "exec").mockImplementation(((q: string, ...p: SqlStorageValue[]) => { const c = real(q, ...p); cursors.push(c); return c; }) as never);
      await f();
      spy.mockRestore();
      return { read: cursors.reduce((n, c) => n + c.rowsRead, 0), written: cursors.reduce((n, c) => n + c.rowsWritten, 0) };
    };
    const targets = (sql: SqlStorage, from: number, to: number) => {
      for (let i = from; i < to; i++) sql.exec(`INSERT INTO _ember_replication_targets (target, last_seq, next_at) VALUES (?, ?, 1)`, `org:${String(i).padStart(5, "0")}`, i);
    };

    it("a turn with nothing due reads as much with 2,000 targets as with 3, also when each has parked rows", async () => {
      const t = fakeTargets();
      await runInDurableObject(box(), async (_i, { storage }) => {
        const { sql } = storage;
        ensureReplicationTables(sql);
        targets(sql, 0, 3);
        const turn = () => cost(storage, async () => expect(await drainReplication(storage, env as never, opts(t))).toMatchObject({ next: null }));
        await turn(); // the first makes the tables
        const few = await turn();
        targets(sql, 3, 2_000);
        for (let i = 0; i < 2_000; i++) sql.exec(`INSERT INTO _ember_replication (target, tbl, sid, op, created_at, dead) SELECT target, 't', '1', 'delete', 1, 1 FROM _ember_replication_targets WHERE last_seq = ?`, i);
        expect(await turn()).toEqual(few);
        expect(few.read).toBeLessThan(30);
        // One that waits costs its own look, however long its queue is.
        enqueueReplica(sql, Array.from({ length: 500 }, (_, i) => ({ target: "org:01000", table: "auth:member", id: `m${i}`, op: "delete" as const })), Date.now() + 60_000);
        sql.exec("UPDATE _ember_replication_targets SET next_at = ? WHERE target = 'org:01000'", Date.now() + 60_000);
        const one = await cost(storage, () => expect(nextReplicationAt(sql)).toBeGreaterThan(Date.now()));
        expect(one.read).toBeLessThan(30);
      });
    });

    it("finds the same targets, in the same order and for the same time, as a look at all of them did", async () => {
      let seed = 1011;
      const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      await runInDurableObject(box(), async (_i, { storage }) => {
        const { sql } = storage;
        ensureReplicationTables(sql);
        for (let round = 0; round < 150; round++) {
          sql.exec("DELETE FROM _ember_replication");
          sql.exec("DELETE FROM _ember_replication_targets");
          const now = Date.now();
          for (let i = 0; i < 12; i++) {
            const target = `org:${String.fromCharCode(97 + ((i * 7) % 12))}`;
            // Few times, so that many are equal; one in four is not due yet.
            sql.exec(`INSERT INTO _ember_replication_targets (target, snapshot, attempts, silent, dead, next_at) VALUES (?, ?, ?, ?, ?, ?)`, target, +!random(4), random(3) ? 0 : 1, random(4) ? 0 : 1, random(4) ? 0 : 1, now + (random(4) ? -1_000 * (1 + random(3)) : 60_000));
            for (let r = random(4); r > 0; r--) sql.exec(`INSERT INTO _ember_replication (target, tbl, sid, op, created_at, dead) VALUES (?, 't', '"x"', 'delete', 1, ?)`, target, random(2));
          }
          expect(next(sql), `round ${round}`).toEqual(next013(sql));
          const want = [...due013(sql, false, 50), ...due013(sql, true, 1)];
          const served: string[] = [];
          await drainReplication(storage, env as never, { ...opts(fakeTargets()), concurrency: 1, deliver: async (_e, target) => (served.at(-1) !== target && served.push(target), Promise.reject(new Error("down"))) });
          expect(served, `round ${round}`).toEqual(want);
        }
      });
    });

    it("an object of 0.13 gets the indexes at its start with what waits and what is parked kept, a rollback works with them, and so does the next upgrade", async () => {
      const t = fakeTargets();
      await runInDurableObject(box(), async (_i, { storage }) => {
        const { sql } = storage;
        for (const q of DDL_0_13) sql.exec(q);
        const change = (target: string, dead = 0) => {
          sql.exec(`INSERT INTO _ember_replication (target, tbl, sid, op, created_at, dead) VALUES (?, 'auth:member', '"m"', 'delete', 1, ?)`, target, dead);
          sql.exec(`INSERT INTO _ember_replication_targets (target, next_at) VALUES (?, 1) ON CONFLICT DO NOTHING`, target);
        };
        change("org:a");
        change("org:parked", 1);
        sql.exec(`INSERT INTO _ember_replication_targets (target, snapshot, next_at) VALUES ('org:s', 1, 5)`);
        const asked = next013(sql);
        ensureReplicationTables(sql);
        expect(indexes(sql)).toEqual(NOW);
        expect(next(sql)).toEqual(asked);
        // A rollback: its own DDL at the start, its questions, its writes.
        for (const q of DDL_0_13) sql.exec(q);
        change("org:b");
        sql.exec(`UPDATE _ember_replication_targets SET snapshot = 0 WHERE target = 'org:s'`);
        sql.exec(`UPDATE _ember_replication_targets SET snapshot = 1, next_at = 7 WHERE target = 'org:parked'`);
        expect(due013(sql, false, 50)).toEqual(["org:a", "org:b", "org:parked"]);
        ensureReplicationTables(sql);
        expect(indexes(sql)).toEqual(NOW);
        await drainReplication(storage, env as never, opts(t));
        expect(t.calls.map((c) => c.target).sort()).toEqual(["org:a", "org:b", "org:parked"]);
        expect(nextReplicationAt(sql)).toBeNull();
        expect(replicationOutbox(sql)).toMatchObject({ depth: 0, parked: 1 });
      });
    });

    it("a change costs the rows it did, and a resync a few more", async () => {
      const rows = async (old: boolean) => {
        const t = fakeTargets();
        return runInDurableObject(box(), async (_i, { storage }) => {
          const { sql } = storage;
          ensureReplicationTables(sql);
          if (old) for (const q of [...NOW.map((n) => `DROP INDEX ${n}`), ...DDL_0_13]) sql.exec(q);
          sql.exec("INSERT INTO _ember_replication_targets (target, next_at) VALUES ('org:a', 1)");
          const drain = () => drainReplication({ sql, transactionSync: (f: () => unknown) => storage.transactionSync(f) } as never, env as never, opts(t));
          // The drain of a storage it has not seen makes the tables: not here.
          await drain();
          if (old) for (const q of [...NOW.map((n) => `DROP INDEX IF EXISTS ${n}`), ...DDL_0_13]) sql.exec(q);
          const change = await cost(storage, async () => (enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m", op: "delete" }]), await drain()));
          const resync = await cost(storage, async () => (requestSnapshot(sql, "org:a"), await drain()));
          return { change: change.written, resync: resync.written };
        });
      };
      const [before, now] = [await rows(true), await rows(false)];
      expect(now.change).toBe(before.change);
      expect(now.resync - before.resync).toBeLessThanOrEqual(2);
    });
  });

  describe("the source is back at an earlier time (#602)", () => {
    const GAP = 2 ** 32;
    const member = (id: string) => ({ table: "auth:member", id, doc: { role: "member" } });
    /** The source has these members for each target, and each target the mark and members of the erased time. */
    const back = async (o: { rows: Record<string, string[]>; marks: Record<string, [number, string[]]>; batch?: number }, run: (w: { sql: SqlStorage; storage: DurableObjectStorage; t: ReturnType<typeof fakeTargets>; add(target: string, id: string): void; drain(deliver?: unknown): ReturnType<typeof drainReplication>; members(target: string): string[]; resyncs(target: string): number }) => Promise<void>) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const t = fakeTargets();
      await runInDurableObject(box(), async (_i, { storage }) => {
        const { sql } = storage;
        ensureReplicationTables(sql);
        for (const [target, [seq, ids]] of Object.entries(o.marks)) {
          t.state.set(target, { seq, rows: new Map(ids.map((id) => [`auth:member/${id}`, member(id).doc])) });
          sql.exec(`INSERT INTO _ember_replication_targets (target) VALUES (?)`, target);
        }
        const options = { ...opts(t, (_s, target) => o.rows[target]!.map(member)), batch: o.batch ?? 100, backoffBaseMs: 0 };
        await run({
          sql,
          storage,
          t,
          add: (target, id) => void enqueueReplica(sql, [o.rows[target]!.includes(id) ? { target, op: "upsert", ...member(id) } : { target, op: "delete", table: "auth:member", id }]),
          drain: (deliver = t.deliver) => drainReplication(storage, env as never, { ...options, deliver: deliver as NonNullable<ReplicationOptions["deliver"]> }),
          members: (target) => [...t.state.get(target)!.rows.keys()].map((k) => k.slice("auth:member/".length)).sort(),
          resyncs: (target) => t.calls.filter((c) => c.target === target && "snapshot" in c.args).length,
        });
      });
    };

    it("a target that holds a number it was never given shows it, however many changes the others got: every target is resynced, once", async () => {
      await back({ rows: { "org:a": ["m1"], "org:b": ["m1"], "org:c": ["m1"] }, marks: { "org:a": [20, ["gone", "m1", "undone"]], "org:b": [0, []], "org:c": [3, ["m1", "undone"]] } }, async (w) => {
        w.add("org:a", "gone");
        // The numbers pass a's mark with b's changes, and c's is below them already.
        for (let i = 0; i < 40; i++) w.add("org:b", "m1");
        await w.drain();
        expect(await w.drain()).toMatchObject({ next: null });
        expect([w.members("org:a"), w.members("org:b"), w.members("org:c")]).toEqual([["m1"], ["m1"], ["m1"]]);
        expect([w.resyncs("org:a"), w.resyncs("org:b"), w.resyncs("org:c")]).toEqual([1, 1, 1]);
        expect(replicationOutbox(w.sql)).toMatchObject({ seq: 41 + GAP, depth: 0 });
        w.add("org:a", "m1");
        expect(await w.drain()).toMatchObject({ delivered: 1, next: null });
      });
    });

    it("a second target that answers in the same turn does not ask for all again, and its change is not lost", async () => {
      await back({ rows: { "org:a": [], "org:c": [] }, marks: { "org:a": [100, ["gone"]], "org:c": [200, ["gone"]] } }, async (w) => {
        w.add("org:a", "gone");
        w.add("org:c", "gone");
        // c answers while a's delivery is out.
        let yes = (): void => {};
        const c = new Promise<void>((r) => (yes = r));
        await w.drain(async (e: unknown, target: string, args: ReplicaApplyArgs) => {
          if (target === "org:a") await c;
          const r = await w.t.deliver(e, target, args);
          if (target === "org:c") setTimeout(yes, 20);
          return r;
        });
        expect(await w.drain()).toMatchObject({ next: null });
        expect([w.members("org:a"), w.members("org:c"), w.resyncs("org:a"), w.resyncs("org:c")]).toEqual([[], [], 1, 1]);
      });
    });

    it("a target that answers a higher number each time is resynced alone after the first time, and one at a time", async () => {
      await back({ rows: { "org:a": ["m1"], "org:b": ["m1"] }, marks: { "org:a": [0, []], "org:b": [0, []] } }, async (w) => {
        let high = 2 ** 40;
        const wild = async (e: unknown, target: string, args: ReplicaApplyArgs) => {
          const r = await w.t.deliver(e, target, args);
          return target === "org:a" ? { ...r, seq: (high += 2 ** 34) } : r;
        };
        for (let i = 0; i < 5; i++) {
          w.add("org:a", "m1");
          await w.drain(wild);
          expect(await w.drain(wild)).toMatchObject({ next: null });
          // Nothing new, nothing sent.
          const calls = w.t.calls.length;
          await w.drain(wild);
          expect(w.t.calls.length).toBe(calls);
        }
        expect([w.resyncs("org:a"), w.resyncs("org:b")]).toEqual([5, 1]);
      });
    });

    it("an answer that is no number of a source resyncs its target, and the numbers stay", async () => {
      await back({ rows: { "org:a": ["m1"], "org:b": ["m1"] }, marks: { "org:a": [0, []], "org:b": [0, []] } }, async (w) => {
        for (const seq of [2 ** 52, 2 ** 53, Infinity]) {
          w.add("org:a", "m1");
          await w.drain(async (e: unknown, target: string, args: ReplicaApplyArgs) => ({ ...(await w.t.deliver(e, target, args)), seq }));
          await w.drain();
        }
        expect([w.resyncs("org:a"), w.resyncs("org:b"), replicationOutbox(w.sql).seq]).toEqual([3, 0, 3]);
      });
    });

    it.each([["in one batch", 100], ["in several", 2]])("a target whose own changes pass its mark, %s: it skipped the first ones, so it is resynced", async (_n, batch) => {
      await back({ rows: { "org:a": ["m1"], "org:b": ["m1"] }, marks: { "org:a": [4, ["gone", "m1"]], "org:b": [0, []] }, batch }, async (w) => {
        w.add("org:a", "gone");
        for (let i = 0; i < 9; i++) w.add("org:a", "m1");
        w.add("org:b", "m1");
        await w.drain();
        expect(await w.drain()).toMatchObject({ next: null });
        expect([w.members("org:a"), w.resyncs("org:a"), w.resyncs("org:b"), replicationOutbox(w.sql).seq]).toEqual([["m1"], 1, 0, 11]);
      });
    });

    it("a second try of rows whose answer was lost: skipped, as they should be, and no resync", async () => {
      await back({ rows: { "org:a": ["m1"] }, marks: { "org:a": [0, []] } }, async (w) => {
        w.add("org:a", "m1");
        await w.drain(async (e: unknown, target: string, args: ReplicaApplyArgs) => (await w.t.deliver(e, target, args), Promise.reject(new Error("the answer is lost"))));
        expect(replicationTargets(w.sql)[0]).toMatchObject({ attempts: 1, pending: 1 });
        w.add("org:a", "m1");
        expect(await w.drain()).toMatchObject({ delivered: 2, next: null });
        expect(w.resyncs("org:a")).toBe(0);
      });
    });

    it("a target that says of everything that it skipped it, its resync too: one resync", async () => {
      await back({ rows: { "org:a": ["m1"] }, marks: { "org:a": [0, []] } }, async (w) => {
        const skips = async (e: unknown, target: string, args: ReplicaApplyArgs) => ({ ...(await w.t.deliver(e, target, args)), applied: 0, skipped: 1 });
        for (let i = 0; i < 5; i++) {
          w.add("org:a", "m1");
          await w.drain(skips);
          expect(await w.drain(skips)).toMatchObject({ next: null });
        }
        expect([w.resyncs("org:a"), replicationOutbox(w.sql).depth]).toEqual([1, 0]);
      });
    });

    it("the numbers stay exact, and the queue goes on, however high an answer and however often the source is restored", async () => {
      await back({ rows: { "org:a": ["m1"] }, marks: { "org:a": [2 ** 52 - 1, []] } }, async (w) => {
        w.add("org:a", "m1");
        await w.drain();
        expect(await w.drain()).toMatchObject({ next: null });
        expect(replicationOutbox(w.sql).seq).toBe(2 ** 52 - 1 + GAP);
        w.sql.exec(`UPDATE sqlite_sequence SET seq = ? WHERE name = '_ember_replication'`, 2 ** 53 - 2 ** 40 - 5);
        for (let i = 0; i < 3; i++) resyncRestored(w.sql, (f) => f(), () => ["org:a"], 2 ** 52);
        expect(replicationOutbox(w.sql).seq).toBe(2 ** 53 - 2 ** 40);
        await w.drain();
        w.add("org:a", "m1");
        expect(await w.drain()).toMatchObject({ delivered: 1, next: null });
        expect(w.t.state.get("org:a")!.seq).toBe(2 ** 53 - 2 ** 40 + 1);
      });
    });

    it("the numbers go up and the resyncs are asked for together, or neither", async () => {
      await back({ rows: { "org:a": ["m1"] }, marks: { "org:a": [20, []] } }, async (w) => {
        w.add("org:a", "m1");
        const state = () => [replicationOutbox(w.sql).seq, replicationTargets(w.sql)[0]!.snapshot];
        const tx = <T>(f: () => T) => w.storage.transactionSync(f);
        expect(() => resyncRestored(w.sql, tx, () => ["org:a"], 0, () => { throw new Error("it dies here"); })).toThrow("it dies here");
        expect(state()).toEqual([1, 0]);
        // It was not asked: the next sign counts.
        await w.drain();
        expect(state()).toEqual([20 + GAP, 1]);
      });
    });

    it("a delivery of the erased time that lands after the resync is skipped", async () => {
      await back({ rows: { "org:a": ["m1"] }, marks: { "org:a": [20, ["m1", "undone"]] } }, async (w) => {
        w.add("org:a", "m1");
        await w.drain();
        await w.drain();
        expect(await w.t.deliver(null, "org:a", { source: "test", prev: 0, rows: [{ seq: 21, op: "upsert", ...member("undone") }] })).toMatchObject({ applied: 0, skipped: 1 });
        expect(w.members("org:a")).toEqual(["m1"]);
      });
    });
  });

  it("a snapshot that answers `{ wait }` delivers nothing, deletes nothing and never parks; it is served once ready (#217 c5b2, review A M1)", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m1", op: "upsert", doc: { v: 1 } }]);
      await drainReplication(state.storage, env as never, opts(t));
      requestSnapshot(sql, "org:a");
      enqueueReplica(sql, [{ target: "org:a", table: "auth:member", id: "m2", op: "upsert", doc: { v: 2 } }]);
      const calls = t.calls.length;
      // Asked again at once (`snapshotWaitMs: 0`, no clock), more times than maxAttempts (2): still waiting, never parked.
      let ready = false;
      const snapshot = () => (ready ? [{ table: "auth:member", id: "m1", doc: { v: 1 } }, { table: "auth:member", id: "m2", doc: { v: 2 } }] : { wait: "members not current yet" });
      for (let i = 0; i < 5; i++) expect(await drainReplication(state.storage, env as never, { ...opts(t, snapshot), snapshotWaitMs: 0 })).toMatchObject({ snapshots: 0, delivered: 0, failed: 0 });
      expect(t.calls.length).toBe(calls);
      expect([...t.state.get("org:a")!.rows.keys()]).toEqual(["auth:member/m1"]);
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ snapshot: 1, attempts: 0, dead: 0, pending: 1, last_error: "members not current yet" });
      ready = true;
      expect(await drainReplication(state.storage, env as never, { ...opts(t, snapshot), snapshotWaitMs: 0 })).toMatchObject({ snapshots: 1 });
      expect([...t.state.get("org:a")!.rows.keys()].sort()).toEqual(["auth:member/m1", "auth:member/m2"]);
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ snapshot: 0, attempts: 0, pending: 0, last_error: null });
    });
  });

  it("a waiting snapshot backs off (doubling, capped), asks once per wait, and is reported until served (#217 c5b2, re-check B)", async () => {
    // Margin: no wait on a clock; each `next_at` is checked against the instants read around its drain.
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      requestSnapshot(sql, "org:a");
      expect(replicationWaits(sql)).toEqual({ count: 0, oldestSince: null, oldest: null });
      let ready = false;
      let asks = 0;
      let answer: () => Promise<string> = async () => "Auth shard 1: backfill running";
      const snapshot = () => (ready ? [] : { wait: "w", ask: { of: ["1"], run: () => (asks++, answer()) } });
      const o = { ...opts(t, snapshot), snapshotWaitMs: 1_000, snapshotWaitMaxMs: 8_000 };
      for (const want of [1_000, 2_000, 4_000, 8_000, 8_000]) {
        sql.exec(`UPDATE _ember_replication_targets SET next_at = 0`); // due, as the alarm finds it
        const before = Date.now();
        const r = await drainReplication(state.storage, env as never, o);
        const after = Date.now();
        await r.asked;
        const at = Number(replicationTargets(sql, { target: "org:a" })[0]!.next_at);
        expect(at - after <= want && want <= at - before, `${want} within [${at - after}, ${at - before}]`).toBe(true);
      }
      expect(asks).toBe(5);
      expect(replicationTargets(sql, { target: "org:a" })[0]).toMatchObject({ snapshot: 1, attempts: 0, dead: 0, last_error: "w; Auth shard 1: backfill running" });
      expect(replicationWaits(sql)).toMatchObject({ count: 1, oldest: "w; Auth shard 1: backfill running" });
      // An ask that fails is reported, and the snapshot still waits.
      answer = () => Promise.reject(new Error("no answer within 2000 ms"));
      sql.exec(`UPDATE _ember_replication_targets SET next_at = 0`);
      await (await drainReplication(state.storage, env as never, o)).asked;
      expect(replicationWaits(sql).oldest).toBe("w; 1: asking failed (no answer within 2000 ms)");
      ready = true;
      sql.exec(`UPDATE _ember_replication_targets SET next_at = 0`);
      expect(await drainReplication(state.storage, env as never, o)).toMatchObject({ snapshots: 1 });
      expect(replicationWaits(sql)).toEqual({ count: 0, oldestSince: null, oldest: null });
    });
  });

  it("50 orgs waiting on one hung home: one ask, after the turn's deliveries, which never wait for it (re-check C m-1, nit-1)", async () => {
    // Margin: no clock. The ask is a promise the test settles; "hung" is the turn ending with it still out. The fake
    // delivery settles in microtasks, so the drain returns within the bounded loop below (or the test fails there).
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureReplicationTables(sql);
      const orgs = Array.from({ length: 50 }, (_, i) => `org:w${i}`);
      for (const o of orgs) requestSnapshot(sql, o);
      enqueueReplica(sql, [{ target: "org:z", table: "auth:member", id: "m1", op: "upsert", doc: { role: "r" } }]);
      const asked: string[] = [];
      let settle: (v: string) => void = () => {};
      const hung = new Promise<string>((r) => (settle = r));
      const snapshot = (_s: SqlStorage, target: string) => (target === "org:z" ? [] : { wait: "w", ask: { of: ["1"], run: (k: string) => (asked.push(k), hung) } });
      let r: Awaited<ReturnType<typeof drainReplication>> | undefined;
      void drainReplication(state.storage, env as never, { ...opts(t, snapshot), targetsPerTurn: 60 }).then((x) => (r = x));
      for (let i = 0; i < 10_000 && !r; i++) await Promise.resolve();
      if (!r) {
        settle("released by the failing test");
        expect.fail("the drain waited for the ask");
      }
      // The turn returned with the ask still out: org:z was delivered, and home 1 was asked once for the 50 orgs.
      expect(r).toMatchObject({ delivered: 1 });
      expect(t.state.get("org:z")?.rows.size).toBe(1);
      expect(asked).toEqual(["1"]);
      expect(r.asked).not.toBeNull();
      // An admin resync of one org while the ask is out: that org's state is its own (no report written back).
      requestSnapshot(sql, "org:w0");
      settle("Auth shard 1: backfill running");
      await r.asked;
      const errors = replicationTargets(sql).filter((x) => x.target !== "org:z").map((x) => [x.target, x.last_error]).sort();
      expect(errors).toEqual(orgs.map((o) => [o, o === "org:w0" ? null : "w; Auth shard 1: backfill running"]).sort());
      expect(sql.exec(`SELECT reason FROM _ember_replication_waits WHERE target = 'org:w0'`).one().reason).toBe("w");
      expect(replicationWaits(sql).count).toBe(50);
    });
  });
});

/** A plain DO wrapped like the Auth DO, replicating `organization`/`member` (test/worker.ts `ReplicaBox`). */
const replicaBox = () => env.REPLICA_BOX.get(env.REPLICA_BOX.idFromName(`replica-${crypto.randomUUID()}`));
const JOURNAL = `CREATE TABLE IF NOT EXISTS _ember_replica_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, row_id NOT NULL, event TEXT NOT NULL, org, user_id, at INTEGER NOT NULL)`;

describe("auth replication: journal conversion", () => {
  it("a conversion that keeps failing backs off exponentially (capped) instead of re-arming the alarm right away", async () => {
    await runInDurableObject(replicaBox(), async (box, state) => {
      const sql = state.storage.sql;
      // The journal has a row, but the tables the reader needs are missing: bootstrap and conversion throw.
      sql.exec(JOURNAL);
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('member', 'm1', 'upsert', 'o1', 0)`);
      const due = async () => ((await state.storage.getAlarm()) ?? 0) - Date.now();
      const expire = () => {
        const v = JSON.parse(sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'auth_convert'`).one().value as string);
        sql.exec(`UPDATE _ember_replication_meta SET value = ? WHERE key = 'auth_convert'`, JSON.stringify({ ...v, retryAt: 0 }));
      };
      await state.storage.deleteAlarm();
      await box.alarm();
      let s = await box.replicaStatus();
      expect(s).toMatchObject({ journal: 1, convert: { failures: 1, error: expect.stringMatching(/no such table/) } });
      expect(await due()).toBeGreaterThan(500);
      expect(await due()).toBeLessThanOrEqual(1_000);
      // Woken early (a request, another alarm): no retry before the backoff ends, and the alarm stays there.
      await box.alarm();
      expect((await box.replicaStatus()).convert?.failures).toBe(1);
      expect(await due()).toBeGreaterThan(500);
      // Each failure doubles the wait, up to backoffMaxMs (4 s here).
      for (const [failures, max] of [[2, 2_000], [3, 4_000], [4, 4_000]] as const) {
        expire();
        await state.storage.deleteAlarm();
        await box.alarm();
        s = await box.replicaStatus();
        expect(s.convert?.failures).toBe(failures);
        expect(await due()).toBeGreaterThan(max - 500);
        expect(await due()).toBeLessThanOrEqual(max);
      }
      // Fixed (the tables exist): the next try converts, clears the failure and delivers.
      sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
      sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
      sql.exec(`INSERT INTO organization VALUES ('o1', 'Acme')`);
      sql.exec(`INSERT INTO member VALUES ('m1', 'o1', 'owner')`);
      expire();
      probes.replicaDeliveries.length = 0;
      await box.alarm();
      for (let i = 0; i < 5 && (await state.storage.getAlarm()) !== null; i++) await box.alarm();
      s = await box.replicaStatus();
      expect(s).toMatchObject({ journal: 0, convert: null });
      expect(probes.replicaDeliveries.some((d) => d.target === "org:o1")).toBe(true);
    });
  });

  it("a `resync` journal row (replication turned on again) resyncs every organization, even with the same spec", async () => {
    await runInDurableObject(replicaBox(), async (box, state) => {
      const sql = state.storage.sql;
      sql.exec(JOURNAL);
      sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
      sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
      sql.exec(`INSERT INTO organization VALUES ('o1', 'Acme'), ('o2', 'Beta')`);
      sql.exec(`INSERT INTO member VALUES ('m1', 'o1', 'owner'), ('m2', 'o2', 'owner')`);
      // Bootstrapped before with this very spec: the fingerprint alone would not resync anything.
      sql.exec(`CREATE TABLE IF NOT EXISTS _ember_replication_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      sql.exec(`INSERT INTO _ember_replication_meta VALUES ('auth', 'v1')`);
      await box.alarm();
      expect((await box.replicaStatus()).targets).toEqual([]);
      // Deleted while replication was off: its shard still has its rows.
      sql.exec(`INSERT INTO _ember_replication_targets (target, last_seq, dead) VALUES ('org:gone', 7, 1)`);
      // What the Auth DO's first boot with replication on again journals (replicaJournalDDL of @freecorps/ember-auth).
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, at) VALUES ('*', '*', 'resync', 0)`);
      probes.replicaDeliveries.length = 0;
      for (let i = 0; i < 5 && (i === 0 || (await state.storage.getAlarm()) !== null); i++) await box.alarm();
      const snapshots = probes.replicaDeliveries.filter((d) => "snapshot" in d.args && d.args.snapshot);
      expect([...new Set(snapshots.map((d) => d.target))].sort()).toEqual(["org:gone", "org:o1", "org:o2"]);
      expect(snapshots.filter((d) => d.target === "org:gone").map((d) => (d.args as { snapshot: unknown }).snapshot)).toEqual([expect.objectContaining({ first: true, rows: [], end: expect.anything() })]);
      const o1 = snapshots.filter((d) => d.target === "org:o1").flatMap((d) => (d.args as { snapshot: { rows: Array<{ table: string; id: unknown }> } }).snapshot.rows.map((r) => `${r.table}/${r.id}`));
      expect(o1.sort()).toEqual(["auth:member/m1", "auth:organization/o1"]);
      expect(await box.replicaStatus()).toMatchObject({ journal: 0, convert: null });
    });
  });
});

describe("auth replication: a row that changed organization since its journal row", () => {
  const table = (model: string, owner: string) => ({ name: `auth:${model}`, source: "auth", idType: "string", fields: [{ name: owner, type: "string", optional: false }], model, table: model, columns: { [owner]: { column: `${owner}_col`, kind: "string" } } });
  const owners: Array<[string, string]> = [["member", "organizationId"], ["invitation", "organizationId"], ["team", "organizationId"], ["subscription", "referenceId"], ["teamMember", "teamId"]];
  const spec = { ...replicaSpec, tables: [replicaSpec.tables[0], ...owners.map(([m, o]) => table(m, o))] } as typeof replicaSpec;

  it.each(owners)("%s: the first organization gets its delete and never the row of the second", async (model, owner) => {
    await runInDurableObject(replicaBox(), (_box, state) => {
      const sql = state.storage.sql;
      sql.exec(JOURNAL);
      ensureReplicationTables(sql);
      for (const [m, o] of owners) sql.exec(`CREATE TABLE "${m}" (id TEXT PRIMARY KEY, "${o}_col" TEXT)`);
      sql.exec(`INSERT INTO team VALUES ('t2', 'o2')`);
      sql.exec(`INSERT INTO "${model}" (id, "${owner}_col") VALUES ('x', ?)`, model === "teamMember" ? "t2" : "o2");
      // One batch: a field of `o1`'s row, then the row moved to `o2`.
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES (?1, 'x', 'upsert', 'o1', 0), (?1, 'x', 'delete', 'o1', 0), (?1, 'x', 'upsert', 'o2', 0)`, model);
      expect(authReplicaReader(spec).convert(sql)).toBe(3);
      expect(sql.exec(`SELECT target, op FROM _ember_replication ORDER BY seq`).toArray().map((r) => `${r.op} ${r.target}`)).toEqual(["delete org:o1", "upsert org:o2"]);
    });
  });
});

describe("auth replication: subscriptions (#235)", () => {
  const subscription = { name: "auth:subscription", source: "auth", idType: "string", fields: [{ name: "status", type: "string", optional: false }], model: "subscription", table: "subscription", columns: { status: { column: "status", kind: "string" }, referenceId: { column: "reference_id", kind: "string" } } };
  const spec = { ...replicaSpec, tables: [...replicaSpec.tables, subscription] } as typeof replicaSpec;

  it("a snapshot has an organization's subscriptions; one asked for a user's id, or a deleted organization, has none", async () => {
    await runInDurableObject(replicaBox(), (_box, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
      sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
      sql.exec(`CREATE TABLE subscription (id TEXT PRIMARY KEY, reference_id TEXT, status TEXT)`);
      sql.exec(`INSERT INTO organization VALUES ('o1', 'Acme'), ('o2', 'Beta')`);
      sql.exec(`INSERT INTO subscription VALUES ('s1', 'o1', 'active'), ('s2', 'o1', 'canceled'), ('s3', 'o2', 'active'), ('su', 'u1', 'active'), ('sx', 'gone', 'canceled')`);
      const rows = (s: typeof replicaSpec, org: string) => (authReplicaReader(s).snapshot(sql, `org:${org}`) as Array<{ table: string; id: unknown }>).map((r) => `${r.table}/${r.id}`).sort();
      expect(rows(spec, "o1")).toEqual(["auth:organization/o1", "auth:subscription/s1", "auth:subscription/s2"]);
      expect(rows(spec, "u1")).toEqual([]);
      expect(rows(spec, "gone")).toEqual([]);
      expect(rows(replicaSpec, "o1"), "not asked for").toEqual(["auth:organization/o1"]);
    });
  });
});

describe("auth replication: integer ids (#765)", () => {
  it("a shard's organization is the one its key is the integer of, as it is written", async () => {
    await runInDurableObject(replicaBox(), (_box, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE organization (id INTEGER PRIMARY KEY, name TEXT)`);
      sql.exec(`CREATE TABLE member (id INTEGER PRIMARY KEY, organizationId INTEGER, role TEXT)`);
      sql.exec(`INSERT INTO organization VALUES (5, 'Acme'), (9007199254740991, 'Last'), (9007199254740992, 'Past')`);
      const found = (org: string) => (authReplicaReader({ ...replicaSpec, numericIds: true }).snapshot(sql, `org:${org}`) as unknown[]).length;
      // Past 2^53 - 1 a JavaScript number stands for more than one integer.
      expect(["5", "05", "5.0", " 5", "9007199254740991", "9007199254740992"].map((org) => [org, found(org)])).toEqual([["5", 1], ["05", 0], ["5.0", 0], [" 5", 0], ["9007199254740991", 1], ["9007199254740992", 0]]);
    });
  });
});

describe("auth replication: what a write leaves is sent now, not at the next alarm (#584)", () => {
  /** The journal and the tables the reader needs, one organization per id. */
  const tables = (sql: SqlStorage, ...orgs: string[]) => {
    sql.exec(JOURNAL);
    sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
    sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
    for (const o of orgs) sql.exec(`INSERT INTO organization VALUES (?, 'Acme')`, o);
    ensureReplicationTables(sql);
  };

  // `remote` and `deliver`: at N > 1, another Auth shard's write and its queue's delivery.
  it.each(["handle", "remote", "deliver"] as const)("a write through `%s` sets the alarm of an object that has none", async (method) => {
    const stub = replicaBox();
    const org = `o-${crypto.randomUUID()}`;
    await runInDurableObject(stub, async (box, state) => {
      tables(state.storage.sql, org);
      await box.alarm(); // the bootstrap
      await state.storage.deleteAlarm();
    });
    probes.replicaDeliveries.length = 0;
    await stub[method](org);
    // Margin: the alarm is due now; without it none is set, and nothing else ever runs here.
    await vi.waitFor(() => expect(probes.replicaDeliveries.map((d) => d.target)).toContain(`org:${org}`), { timeout: 10_000 });
  });

  it.each(["handle", "remote", "deliver"] as const)("a write through `%s` while the Auth class's own alarm runs keeps its wake-up", async (method) => {
    // No clock and no alarm the platform fires: the stored alarm is a variable, so the order is always the same one. The
    // alarm was set again just before this run started (due now), so the write finds it early enough and leaves it; the
    // class's own alarm then reads it as the one it runs for, and sets its next one (`#armAt` in packages/auth).
    await runInDurableObject(box(), async (_i, state) => {
      tables(state.storage.sql, "o1", "o2");
      let alarm: number | null = null;
      const storage = new Proxy(state.storage, {
        get(target, p) {
          if (p === "getAlarm") return async () => alarm;
          if (p === "setAlarm") return async (at: number) => void (alarm = at);
          const v = Reflect.get(target, p, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      let write: (() => Promise<void>) | undefined;
      const row = async (org: string) => void state.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', ?, 'upsert', ?, 0)`, org, org);
      class Base {
        readonly ctx = { storage, blockConcurrencyWhile: (f: () => Promise<unknown>) => f() };
        readonly env = env;
        [Symbol.for("ember.auth.ownAlarm")]() { return true; }
        async alarm(_info?: unknown, running?: number | null) {
          await write?.();
          if (alarm === null || alarm === running) alarm = Date.now() + 86_400_000; // the daily audit
        }
        handle(org: string) { return row(org); }
        remote(org: string) { return row(org); }
        deliver(org: string) { return row(org); }
      }
      const sent: string[] = [];
      const outbox = authOutbox({ fn: "test:noProfileSync", replicate: replicaSpec, replication: { deliver: async (_env, target, args) => (sent.push(target), { seq: (args as { rows?: Array<{ seq: number }> }).rows?.at(-1)?.seq ?? 0, applied: 1, skipped: 0 }) } });
      const auth = new (outbox.wrap(Base as never) as unknown as new () => Base)();
      await auth.alarm(); // the bootstrap
      sent.length = 0;
      const due = (alarm = Date.now());
      write = async () => {
        write = undefined;
        await auth[method]("o2");
        expect(alarm).toBe(due); // left as it is: the order under test
      };
      await auth.alarm();
      expect(sent).toEqual([]);
      expect(alarm! - Date.now()).toBeLessThan(60_000);
      await auth.alarm();
      expect(sent).toEqual(["org:o2"]);
    });
  });
});

describe("auth replication at N > 1: a member's user fields not current yet (#217 c5b2, review A M1)", () => {
  // The spec with `user` (its rows from the Auth shard's `replicaUser`), `member` naming its user.
  const spec = {
    ...replicaSpec,
    tables: [
      ...replicaSpec.tables.filter((t) => t.model !== "member"),
      { name: "auth:member", source: "auth", idType: "string", fields: [{ name: "organizationId", type: "string", optional: false }, { name: "userId", type: "string", optional: false }], model: "member", table: "member", columns: { organizationId: { column: "organizationId", kind: "string" }, userId: { column: "userId", kind: "string" } } },
      { name: "auth:user", source: "auth", idType: "string", fields: [{ name: "name", type: "string", optional: false }], model: "user", table: "user", columns: { name: { column: "name", kind: "string" } } },
    ],
  } as typeof replicaSpec;
  /** O = Auth shard 0, homing `o1`; `u2`'s copy is `stale` until `current` says otherwise. */
  const world = (sql: SqlStorage) => {
    sql.exec(JOURNAL);
    sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
    sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT)`);
    sql.exec(`INSERT INTO organization VALUES ('o1', 'Acme')`);
    sql.exec(`INSERT INTO member VALUES ('m1', 'o1', 'u1'), ('m2', 'o1', 'u2')`);
    ensureReplicationTables(sql);
    const current = new Set(["u1"]);
    const asked: number[] = [];
    // Users homed on Auth shard 1, orgs here.
    const shard = { self: 0, n: 2, homeOf: (id: string) => (id.startsWith("u") ? 1 : 0), replicaUser: (id: string) => (current.has(id) ? { name: id.toUpperCase() } : "stale" as const), askHome: async (k: number) => (asked.push(k), "asked"), read: () => ({}) };
    return { current, asked, reader: authReplicaReader(spec, () => shard as never) };
  };

  it("a resync of all asks for a deleted organization's shard only where it is homed (D-95), on a new spec and on a `resync` row", async () => {
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      const { reader } = world(sql); // ids that begin with `u` are homed on Auth shard 1
      sql.exec(`INSERT INTO _ember_replication_targets (target) VALUES ('org:gone'), ('org:u-elsewhere'), ('other:gone')`);
      const asked = () => sql.exec(`SELECT target FROM _ember_replication_targets WHERE snapshot = 1 ORDER BY target`).toArray().map((r) => r.target);
      expect(reader.bootstrap(sql)).toBe(2);
      expect(asked()).toEqual(["org:gone", "org:o1"]);
      expect(reader.snapshot(sql, "org:gone")).toEqual([]);
      sql.exec(`UPDATE _ember_replication_targets SET snapshot = 0`);
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, at) VALUES ('*', '*', 'resync', 0)`);
      expect([reader.convert(sql), asked()]).toEqual([1, ["org:gone", "org:o1"]]);
    });
  });

  it("the snapshot waits (no rows, no user missing); a member event asks for the org's snapshot; a user event waits for its current fields", async () => {
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      const { current, asked, reader } = world(sql);
      // The users are read first: a wait reads no other table of the org (re-check B m-1), and asks the stale ones' homes.
      const seen: string[] = [];
      const spy = { exec: (q: string, ...p: unknown[]) => (seen.push(q), sql.exec(q, ...p)) } as unknown as SqlStorage;
      const w = reader.snapshot(spy, "org:o1") as SnapshotWait;
      expect(w.wait).toBe("org:o1: 1 member(s) wait for their current fields from their Auth shard (D-94)");
      expect(seen.filter((q) => /organization"? |invitation|team/.test(q.replace(/"organizationId"/g, "")))).toEqual([]);
      expect(w.ask?.of).toEqual(["1"]);
      expect([await w.ask!.run("1"), asked]).toEqual(["asked", [1]]);
      // A member's change while its user waits: the member row is queued and the org asks for its snapshot.
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, user_id, at) VALUES ('member', 'm2', 'upsert', 'o1', 'u2', 0), ('user', 'u2', 'upsert', NULL, NULL, 0)`);
      expect(reader.convert(sql)).toBe(2);
      expect(replicationTargets(sql, { target: "org:o1" })[0]).toMatchObject({ snapshot: 1, pending: 1 });
      // The user event sent nothing (only the member row is queued).
      expect(sql.exec(`SELECT tbl FROM _ember_replication`).toArray().map((r) => r.tbl)).toEqual(["auth:member"]);
      current.add("u2");
      const rows = reader.snapshot(sql, "org:o1") as Array<{ table: string; id: unknown; doc: unknown }>;
      expect(rows.filter((r) => r.table === "auth:user").map((r) => [r.id, r.doc])).toEqual([["u1", { name: "U1" }], ["u2", { name: "U2" }]]);
    });
  });

  it("the Auth DO's alarm runs its own turn while the asks are out, and awaits them last (Mira r4902101642, re-check C m-1)", async () => {
    // Margin: no clock. The home's answer is held until the alarm's own turn has run, or for at most 200 yields to the
    // event loop (`setTimeout` 0: the turn's storage calls); an alarm that waits for the asks first fails the order.
    await runInDurableObject(box(), async (_i, state) => {
      world(state.storage.sql); // org o1, members u1 (current) and u2 (stale, homed on Auth shard 1), the journal
      const order: string[] = [];
      let release: () => void = () => {};
      const held = new Promise<string>((r) => (release = () => r("Auth shard 1: backfill running")));
      const shard = { self: 0, n: 2, homeOf: (id: string) => (id.startsWith("u") ? 1 : 0), replicaUser: (id: string) => (id === "u1" ? { name: "U1" } : ("stale" as const)), askHome: () => (order.push("ask"), held), read: () => ({}) };
      const outbox = authOutbox({ fn: "test:noProfileSync", replicate: spec, replication: { deliver: async () => ({ seq: 0, applied: 0, skipped: 0 }) } });
      class Base {
        constructor(readonly ctx: DurableObjectState, readonly env: unknown) {}
        [Symbol.for("ember.auth.appSync")]() { return shard; }
        [Symbol.for("ember.auth.ownAlarm")]() { return true; }
        async alarm() { order.push("own"); }
      }
      const Wrapped = outbox.wrap(Base) as unknown as new (ctx: DurableObjectState, env: unknown) => { alarm(): Promise<void> };
      const wrapped = new Wrapped(state, env);
      // A first turn with no organization, which arms the alarm at once (a new object's epoch): one that is due ends the
      // wait for the asks (#597). Then the turn measured, with no other alarm due, as the platform runs it.
      const { sql } = state.storage;
      const orgs = sql.exec(`SELECT * FROM organization`).toArray();
      sql.exec(`DELETE FROM organization`);
      await wrapped.alarm();
      for (const o of orgs) sql.exec(`INSERT INTO organization VALUES (?, ?)`, o.id, o.name);
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, at) VALUES ('*', '*', 'resync', 0)`);
      await state.storage.setAlarm(Date.now() + 60_000);
      order.length = 0;
      const done = wrapped.alarm().then(() => void order.push("done"));
      for (let i = 0; i < 200 && !order.includes("own"); i++) await new Promise((r) => setTimeout(r, 0));
      order.push("released");
      release();
      await done;
      expect(order).toEqual(["ask", "own", "released", "done"]);
      expect(replicationWaits(state.storage.sql).oldest).toBe("org:o1: 1 member(s) wait for their current fields from their Auth shard (D-94); Auth shard 1: backfill running");
    });
  });

  it("the last waiting member's fields arriving end the org's wait now, not on its backoff (re-check C nit-2)", async () => {
    // Margin: no clock; `next_at` is compared with instants read around the conversion (30 s against 60 s).
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const sql = state.storage.sql;
      const { current, reader } = world(sql);
      sql.exec(`INSERT INTO member VALUES ('m3', 'o1', 'u3')`);
      requestSnapshot(sql, "org:o1");
      await (await drainReplication(state.storage, env as never, { ...opts(t, (s, target) => reader.snapshot(s, target)), snapshotWaitMs: 60_000 })).asked;
      const nextAt = () => Number(replicationTargets(sql, { target: "org:o1" })[0]!.next_at);
      const later = Date.now() + 30_000;
      expect(nextAt()).toBeGreaterThan(later);
      // u2 current, u3 still not: the org still waits.
      current.add("u2");
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, at) VALUES ('user', 'u2', 'upsert', 0)`);
      reader.convert(sql);
      expect(nextAt()).toBeGreaterThan(later);
      // u3 too: its snapshot is due now.
      current.add("u3");
      sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, at) VALUES ('user', 'u3', 'upsert', 0)`);
      reader.convert(sql);
      expect(nextAt()).toBeLessThanOrEqual(Date.now());
      expect(replicationTargets(sql, { target: "org:o1" })[0]).toMatchObject({ snapshot: 1 });
    });
  });
});

