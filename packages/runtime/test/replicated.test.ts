// `.replicated()` tables, source side (replicated.ts) on a plain SQLite DO with the real engine as the source and a
// fake delivery: one log row per change, per-target order and cursors, kinds outside `to` skipped without a call,
// bootstrap snapshot cut at the log, backoff of one target without holding the others, gap → resync, log GC, bounded
// concurrency, the catalog. End to end with real shards: examples/files-auth-jobs/test/replicated.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, replicatedSnapshot, v, type ReplicaApplyArgs, type ReplicaApplyResult, type RowChange } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoSqlDriver, drainBroadcast, ensureBroadcastTables, listDirectory, logReplicated, nextBroadcastAt, registerShard, resyncAllTargets, syncBroadcastTargets, broadcastStatus, type BroadcastOptions } from "../src/index.ts";
import { replicatedSet, resyncRestoredMain, resyncTarget } from "../src/replicated.ts";

const HOUR_AHEAD = 60 * 60_000;
const box = () => env.OUTBOX.get(env.OUTBOX.idFromName(`replicated-${crypto.randomUUID()}`));

const schema = defineSchema({
  tables: {
    fxRates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated(),
    plans: defineTable({ name: v.string() }).replicated({ to: ["org"] }),
  },
  shards: { org: defineShard({ key: v.string() }), room: defineShard({ key: v.string() }) },
});
const functions = {
  "w:put": mutationGeneric({ args: { table: v.string(), doc: v.any() }, handler: (ctx, a: { table: string; doc: unknown }) => (ctx.db as any).insert(a.table, a.doc) }),
  "w:patch": mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx, a: { id: string; doc: unknown }) => (ctx.db as any).patch(a.id, a.doc) }),
  "w:del": mutationGeneric({ args: { id: v.string() }, handler: (ctx, a: { id: string }) => (ctx.db as any).delete(a.id) }),
};

/** global:main's engine over the DO's SQLite, logging like the Shard's commit does. */
function source(storage: DurableObjectStorage) {
  const driver = new DoSqlDriver(storage);
  const engine = createEngine({ schema, functions, driver, shardName: () => "global:main" });
  engine.migrate();
  const tables = replicatedSet(schema.manifest);
  ensureBroadcastTables(driver);
  const run = (fn: string, args: unknown) =>
    driver.transaction(() => {
      const r = engine.runMutation(fn, args);
      logReplicated(driver, tables, r.changes as RowChange[]);
      return r.value as string;
    });
  return { driver, engine, run };
}

/** Targets that apply like `_ember:replicaApply` (mark, gap check), in memory. */
function fakeTargets() {
  const state = new Map<string, { seq: number; rows: Map<string, Record<string, unknown>> }>();
  const calls: Array<{ target: string; args: ReplicaApplyArgs }> = [];
  const failing = new Set<string>();
  /** The `at` of the last copy each target began, as the applier keeps it. */
  const begun = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const deliver = async (target: string, args: ReplicaApplyArgs): Promise<ReplicaApplyResult> => {
    calls.push({ target, args });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    if (failing.has(target)) throw new Error(`${target} is down`);
    const s = state.get(target) ?? { seq: 0, rows: new Map() };
    state.set(target, s);
    if ("snapshot" in args && args.snapshot) {
      const { at = Infinity, first } = args.snapshot;
      if (first && at < (begun.get(target) ?? 0)) return { seq: s.seq, applied: 0, skipped: 0, stale: true, at: begun.get(target)! };
      if (first) begun.set(target, at === Infinity ? 0 : at);
      if (args.snapshot.first) s.rows.clear();
      for (const r of args.snapshot.rows) s.rows.set(String(r.id), r.doc);
      if (args.snapshot.end) s.seq = args.snapshot.end.cut;
      return { seq: s.seq, applied: args.snapshot.rows.length, skipped: 0 };
    }
    const d = args as Extract<ReplicaApplyArgs, { rows: unknown[] }>;
    if (s.seq < d.prev) return { seq: s.seq, applied: 0, skipped: d.rows.length, resync: true };
    const skipped = d.rows.filter((r) => r.seq <= s.seq).length;
    for (const r of d.rows) {
      if (r.seq <= s.seq) continue;
      if (r.op === "delete") s.rows.delete(String(r.id));
      else s.rows.set(String(r.id), r.doc!);
      s.seq = r.seq;
    }
    return { seq: s.seq, applied: d.rows.length - skipped, skipped };
  };
  return { state, calls, failing, begun, deliver, maxInFlight: () => maxInFlight };
}

const opts = (t: ReturnType<typeof fakeTargets>, o: Partial<BroadcastOptions> = {}): BroadcastOptions => ({ deliver: t.deliver, maxAttempts: 2, backoffBaseMs: 10_000, ...o });

describe(".replicated() source (global:main)", () => {
  it("the drain creates its tables once per driver, not every turn", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      const ddl: string[] = [];
      const counted = { exec: (q: string, ...b: unknown[]) => (/^\s*CREATE /i.test(q) && ddl.push(q), driver.exec(q, ...(b as []))), transaction: <T>(f: () => T) => driver.transaction(f) } as unknown as typeof driver;
      await drainBroadcast(counted, schema.manifest, opts(t));
      const first = ddl.length;
      expect(first).toBeGreaterThan(0);
      run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 6 } });
      await drainBroadcast(counted, schema.manifest, opts(t));
      await drainBroadcast(counted, schema.manifest, opts(t));
      expect(ddl).toHaveLength(first);
    });
  });

  it("bootstraps new targets with a snapshot, then delivers deltas in order; kinds outside `to` get no call", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      const usd = run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      const pro = run("w:put", { table: "plans", doc: { name: "pro" } });
      expect(registerShard(driver, schema.manifest, "org:a")).toEqual({ registered: true, snapshot: true });
      expect(registerShard(driver, schema.manifest, "room:1")).toEqual({ registered: true, snapshot: true });
      expect(registerShard(driver, schema.manifest, "org:a")).toEqual({ registered: false, snapshot: false });
      expect(nextBroadcastAt(driver)).not.toBeNull();

      await drainBroadcast(driver, schema.manifest, opts(t));
      expect([...t.state.get("org:a")!.rows.keys()].sort()).toEqual([usd, pro].sort());
      expect([...t.state.get("room:1")!.rows.keys()]).toEqual([usd]);
      // Same `_id` and `_creationTime` as the source.
      expect(t.state.get("org:a")!.rows.get(usd)).toMatchObject({ _id: usd, base: "USD", rate: 5 });
      // The bootstrap's cut covered the log: nothing pending, the log collected.
      expect(nextBroadcastAt(driver)).toBeNull();
      expect(broadcastStatus(driver).targets.every((x) => x.pending === 0)).toBe(true);

      t.calls.length = 0;
      run("w:patch", { id: usd, doc: { rate: 6 } });
      run("w:patch", { id: pro, doc: { name: "pro+" } });
      run("w:del", { id: usd });
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.state.get("org:a")!.rows.has(usd)).toBe(false);
      expect(t.state.get("org:a")!.rows.get(pro)).toMatchObject({ name: "pro+" });
      const room = t.calls.filter((c) => c.target === "room:1");
      // room gets the two fxRates rows in one call, and prev chains over the skipped plans row.
      expect(room).toHaveLength(1);
      expect((room[0]!.args as { rows: Array<{ table: string }> }).rows.map((r) => r.table)).toEqual(["fxRates", "fxRates"]);
      const org = t.calls.find((c) => c.target === "org:a")!.args as { prev: number; rows: Array<{ seq: number }> };
      expect(org.rows.map((r) => r.seq)).toEqual([...org.rows.map((r) => r.seq)].sort((a, b) => a - b));

      // Only plans changes: room is skipped without a call, and its next delivery's prev is still what it applied.
      t.calls.length = 0;
      run("w:patch", { id: pro, doc: { name: "max" } });
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.calls.map((c) => c.target)).toEqual(["org:a"]);
      run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 6 } });
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.state.get("room:1")!.rows.size).toBe(1);
      expect(broadcastStatus(driver).targets.every((x) => x.pending === 0)).toBe(true);
    });
  });

  it("per turn: one snapshot read per kind and cut, one log page per cursor, one decode per row", async () => {
    /** A driver counting snapshot reads (user tables) and log page reads. */
    const counting = (driver: DoSqlDriver) => {
      const n = { snap: 0, page: 0 };
      const db = {
        exec: (q: string, ...b: unknown[]) => {
          if (/^\s*SELECT/i.test(q) && !/_ember|sqlite_/.test(q)) n.snap++;
          if (q.includes("FROM _ember_bcast_log WHERE seq > ?")) n.page++;
          return driver.exec(q, ...(b as []));
        },
        transaction: <T>(f: () => T) => driver.transaction(f),
      } as unknown as DoSqlDriver;
      return { db, n };
    };
    // Baseline: one target per kind.
    let baseline = 0;
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      run("w:put", { table: "plans", doc: { name: "pro" } });
      registerShard(driver, schema.manifest, "org:a");
      registerShard(driver, schema.manifest, "room:a");
      const { db, n } = counting(driver);
      await drainBroadcast(db, schema.manifest, opts(fakeTargets()));
      baseline = n.snap;
    });
    expect(baseline).toBeGreaterThan(0);

    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      const usd = run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      const pro = run("w:put", { table: "plans", doc: { name: "pro" } });
      const targets = ["org:a", "org:b", "org:c", "org:d", "org:e", "room:a", "room:b"];
      for (const x of targets) registerShard(driver, schema.manifest, x);
      const { db, n } = counting(driver);
      await drainBroadcast(db, schema.manifest, opts(t));
      // Seven targets, two kinds: the reads of one target per kind.
      expect(n.snap).toBe(baseline);
      for (const x of targets) expect([...t.state.get(x)!.rows.keys()].sort()).toEqual(x.startsWith("org:") ? [usd, pro].sort() : [usd]);

      // Deltas: every target reads the same page from the same cursor; read and decoded once.
      t.calls.length = 0;
      n.page = 0;
      run("w:patch", { id: usd, doc: { rate: 6 } });
      run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 7 } });
      await drainBroadcast(db, schema.manifest, opts(t));
      expect(n.page).toBe(1);
      const docs = t.calls.map((c) => (c.args as { rows: Array<{ doc?: unknown }> }).rows[0]!.doc);
      expect(docs).toHaveLength(targets.length);
      for (const d of docs) expect(d).toBe(docs[0]);
      for (const x of targets) expect(t.state.get(x)!.rows.get(usd)).toMatchObject({ rate: 6 });
    });
  });

  it("a commit between two targets' snapshots in one turn: the later one reads the new rows, nobody misses them", async () => {
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      for (const x of ["org:a", "org:b", "org:c"]) registerShard(driver, schema.manifest, x);
      const t = fakeTargets();
      let mid: string | null = null;
      const deliver: BroadcastOptions["deliver"] = async (target, args) => {
        const r = await t.deliver(target, args);
        mid ??= run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 6 } });
        return r;
      };
      await drainBroadcast(driver, schema.manifest, opts(t, { deliver, concurrency: 1 }));
      const snaps = t.calls.filter((c) => "snapshot" in c.args).map((c) => (c.args as { snapshot: { rows: unknown[] } }).snapshot.rows.length);
      expect(snaps).toEqual([1, 2, 2]);
      for (const x of ["org:a", "org:b", "org:c"]) expect(t.state.get(x)!.rows.size).toBe(2);
      expect(broadcastStatus(driver).targets.every((x) => x.pending === 0)).toBe(true);
    });
  });

  it("a failing target backs off alone; a lost target (gap) gets a resync; a restore resyncs all", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      registerShard(driver, schema.manifest, "org:a");
      registerShard(driver, schema.manifest, "org:b");
      await drainBroadcast(driver, schema.manifest, opts(t));
      t.failing.add("org:b");
      const id = run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      const r = await drainBroadcast(driver, schema.manifest, opts(t));
      expect(r.failed).toBe(1);
      expect(t.state.get("org:a")!.rows.has(id)).toBe(true);
      const status = broadcastStatus(driver, { target: "org:b" });
      const b = status.targets[0]!;
      expect(b).toMatchObject({ attempts: 1, pending: 1, last_error: "org:b is down" });
      // The dashboard's Replication screen: the log as the outbox, the oldest row org:b has not read, maxAttempts.
      const at = Number(state.storage.sql.exec(`SELECT at FROM _ember_bcast_log ORDER BY seq DESC LIMIT 1`).one().at);
      expect(b.oldest_at).toBe(at);
      expect(status).toMatchObject({ maxAttempts: 10, outbox: { seq: status.seq, depth: 1, parked: 0, oldestAt: at } });
      expect(broadcastStatus(driver, { target: "org:a" }).targets[0]).toMatchObject({ pending: 0, oldest_at: null });
      // The log is kept for org:b.
      expect(r.collected).toBe(0);

      // org:b comes back having lost its state (a restore): its mark is 0, the source's prev is not → resync.
      t.failing.delete("org:b");
      t.state.delete("org:b");
      state.storage.sql.exec(`UPDATE _ember_bcast_targets SET next_at = 0, last_seq = 1 WHERE target = 'org:b'`);
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(broadcastStatus(driver, { target: "org:b" }).targets[0]!.snapshot).toBe(1);
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.state.get("org:b")!.rows.has(id)).toBe(true);

      expect(resyncAllTargets(driver, schema.manifest)).toBe(2);
      t.calls.length = 0;
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.calls.every((c) => "snapshot" in c.args)).toBe(true);
    });
  });

  describe("a parked target (#854; #803 for an id of a table number it did not know)", () => {
    const HOUR = 60 * 60_000;
    /** Parks `org:b`, which refuses with `why`, beside a healthy `org:a`. */
    const parked = async (state: DurableObjectState, why: () => string | null | Promise<null>) => {
      const t = fakeTargets();
      const { driver, run } = source(state.storage);
      const id = run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      for (const x of ["org:a", "org:b"]) registerShard(driver, schema.manifest, x);
      /** The call that `why` held back. */
      let held: ReturnType<BroadcastOptions["deliver"]> | undefined;
      const deliver: BroadcastOptions["deliver"] = async (target, args) => {
        const error = target === "org:b" ? why() : null;
        if (!error) return t.deliver(target, args);
        t.calls.push({ target, args });
        if (typeof error !== "string") return (held = error.then(() => t.deliver(target, args)));
        throw new Error(error);
      };
      const turn = (o: Partial<BroadcastOptions> = {}) => drainBroadcast(driver, schema.manifest, opts(t, { deliver, ...o }));
      /** A turn, and the tries it began. */
      const drain = async (o: Partial<BroadcastOptions> = {}) => void (await (await turn(o)).parked);
      const due = () => state.storage.sql.exec(`UPDATE _ember_bcast_targets SET next_at = 0 WHERE target = 'org:b'`);
      const b = () => broadcastStatus(driver, { target: "org:b" }).targets[0]!;
      for (let i = 0; i < 2; i++) {
        due();
        await drain();
      }
      expect(b()).toMatchObject({ dead: 1, attempts: 2, snapshot: 1 });
      t.calls.length = 0;
      const tries = () => t.calls.filter((c) => c.target === "org:b").length;
      return { t, driver, run, id, turn, drain, due, b, tries, held: () => held };
    };
    const REFUSED = "ValidationError: replicaApply: x is not an id of fxRates";

    for (const why of [REFUSED, "org:b is down"]) {
      it(`gets one more try an hour, and is well again once it passes: ${why}`, async () => {
        await runInDurableObject(box(), async (_i, state) => {
          let error: string | null = why;
          const w = await parked(state, () => error);
          // Visible where parked targets are, with its next try. Until then, nothing to do.
          expect(broadcastStatus(w.driver)).toMatchObject({ outbox: { parked: 1 }, next: w.b().next_at });
          expect(w.b().next_at - Date.now()).toBeGreaterThan(HOUR - 60_000);
          expect(w.b().next_at - Date.now()).toBeLessThanOrEqual(HOUR);
          await w.drain();
          expect(w.tries()).toBe(0);
          // The hour is over: one try, and parked again for another, however often the drain runs.
          w.due();
          for (let i = 0; i < 3; i++) await w.drain();
          expect(w.tries()).toBe(1);
          expect(w.b()).toMatchObject({ dead: 1, last_error: why });
          expect(w.b().next_at - Date.now()).toBeGreaterThan(HOUR - 60_000);
          // The target runs the new version.
          error = null;
          w.run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 6 } });
          w.due();
          await w.drain();
          expect(w.b()).toMatchObject({ dead: 0, snapshot: 0, attempts: 0, last_error: null, pending: 0 });
          expect(w.t.state.get("org:b")!.rows.size).toBe(2);
          expect(nextBroadcastAt(w.driver)).toBeNull();
          // And it receives what comes next.
          w.run("w:patch", { id: w.id, doc: { rate: 9 } });
          await w.drain();
          expect(w.t.state.get("org:b")!.rows.get(w.id)).toMatchObject({ rate: 9 });
        });
      });
    }

    it("parked before this version (no time of its own): tried at the next turn", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        let error: string | null = REFUSED;
        const w = await parked(state, () => error);
        state.storage.sql.exec(`UPDATE _ember_bcast_targets SET next_at = ? WHERE target = 'org:b'`, Date.now() - 1);
        error = null;
        expect(nextBroadcastAt(w.driver)).toBeLessThan(Date.now());
        await w.drain();
        expect(w.b()).toMatchObject({ dead: 0, snapshot: 0 });
      });
    });

    it("whatever each try fails with, there is a next one, and the last error is the one shown", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        let error: string | null = REFUSED;
        const w = await parked(state, () => error);
        for (error of ["Network connection lost.", "Unavailable: ember: org:b is not registered in the shard catalog yet", "ValidationError: Document for fxRates is invalid: rate: Expected number"]) {
          w.due();
          await w.drain();
          expect(w.b()).toMatchObject({ dead: 1, last_error: error });
          expect(nextBroadcastAt(w.driver)! - Date.now()).toBeGreaterThan(HOUR - 60_000);
        }
      });
    });

    it("a resync asked for while its try is out is not lost when that try fails", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        let asks = false;
        const w = await parked(state, () => {
          if (asks) resyncTarget(source(state.storage).driver, schema.manifest, "org:b");
          return "org:b is down";
        });
        asks = true;
        w.due();
        await w.drain();
        expect(w.b()).toMatchObject({ dead: 0, snapshot: 1, attempts: 0, last_error: null });
        expect(nextBroadcastAt(w.driver)).toBeLessThanOrEqual(Date.now());
      });
    });

    it("takes no place of the others in a turn", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await parked(state, () => REFUSED);
        w.run("w:patch", { id: w.id, doc: { rate: 9 } });
        w.due();
        await w.drain({ targetsPerTurn: 1 });
        expect(w.t.calls.map((c) => c.target)).toEqual(["org:a", "org:b"]);
      });
    });

    /** `org:b` parked, and its try out: it does not answer before `answer()`. */
    const silent = async (state: DurableObjectState, o: Partial<BroadcastOptions> = {}) => {
      let answer!: () => void;
      let why: string | null | Promise<null> = "org:b is down";
      const w = await parked(state, () => why);
      why = new Promise<null>((r) => (answer = () => r(null)));
      w.due();
      const tries = (await w.turn(o)).parked;
      expect(tries).not.toBeNull();
      expect(w.tries()).toBe(1);
      return { ...w, over: tries!, answer, to: (x: typeof why) => void (why = x) };
    };

    it("a try without an answer holds nobody: the others get what comes next, and no second try begins", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await silent(state);
        // Another one is due as well: it waits for this one, and the source does not wake without end for it.
        state.storage.sql.exec(`INSERT INTO _ember_bcast_targets (target, kind, dead, next_at) VALUES ('org:c', 'org', 1, 0)`);
        for (const rate of [7, 8]) {
          w.run("w:patch", { id: w.id, doc: { rate } });
          expect((await w.turn()).parked).toBeNull();
          expect(w.t.state.get("org:a")!.rows.get(w.id)).toMatchObject({ rate });
        }
        expect(nextBroadcastAt(w.driver)).toBeGreaterThan(Date.now() + 1_000);
        // Were the object to die now, this one would not be tried again at once.
        expect(w.b()).toMatchObject({ dead: 1, snapshot: 1 });
        expect(w.b().next_at - Date.now()).toBeGreaterThan(HOUR - 60_000);
        expect(w.t.calls.filter((c) => c.target !== "org:a").map((c) => c.target)).toEqual(["org:b"]);
        w.answer();
        await w.over;
        expect(w.t.state.has("org:c")).toBe(true);
      });
    });

    it("what is written while its try is out reaches it after the try passes", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await silent(state);
        // The others read it, and the log would be collected.
        w.run("w:patch", { id: w.id, doc: { rate: 9 } });
        await w.turn();
        w.to(null);
        w.answer();
        await w.over;
        expect(w.b()).toMatchObject({ dead: 0, snapshot: 0, attempts: 0, last_error: null });
        expect(nextBroadcastAt(w.driver)).toBeLessThanOrEqual(Date.now());
        await w.turn();
        expect(w.t.state.get("org:b")!.rows.get(w.id)).toMatchObject({ rate: 9 });
        expect(nextBroadcastAt(w.driver)).toBeNull();
        expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log").one().n).toBe(0);
      });
    });

    it("gives up on an answer, and one that comes later changes nothing: not its marks, nor a copy it got since", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await silent(state, { parkedAnswerMs: 20 });
        await w.over;
        const given = w.b();
        expect(given).toMatchObject({ dead: 1, snapshot: 1, last_error: "no answer in 20 ms" });
        expect(given.next_at - Date.now()).toBeGreaterThan(HOUR - 60_000);
        // An hour later it is well, and up to date.
        w.to(null);
        const eur = w.run("w:put", { table: "fxRates", doc: { base: "EUR", rate: 6 } });
        w.due();
        await w.drain();
        const well = w.b();
        expect(well).toMatchObject({ dead: 0, snapshot: 0 });
        // Now the first call runs there, with the rows of then.
        w.answer();
        expect(await w.held()).toMatchObject({ stale: true });
        expect(w.t.state.get("org:b")!.rows.has(eur)).toBe(true);
        expect(w.b()).toEqual(well);
      });
    });

    it("a resync asked for while its try is out is not taken back when that try passes", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await silent(state);
        resyncTarget(w.driver, schema.manifest, "org:b");
        w.answer();
        await w.over;
        expect(w.b()).toMatchObject({ dead: 0, snapshot: 1 });
      });
    });
  });

  it("a target that began a later copy than the source remembers (the source was restored) gets the one after it", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      registerShard(driver, schema.manifest, "org:a");
      t.begun.set("org:a", Date.now() + HOUR_AHEAD);
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(broadcastStatus(driver).targets[0]).toMatchObject({ snapshot: 1, attempts: 1, last_error: expect.stringContaining("later resync") });
      state.storage.sql.exec("UPDATE _ember_bcast_targets SET next_at = 0");
      await drainBroadcast(driver, schema.manifest, opts(t));
      expect(t.state.get("org:a")!.rows.size).toBe(1);
    });
  });

  describe("global:main is back at an earlier time, without `ember restore` (#853)", () => {
    beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => void vi.restoreAllMocks());
    const GAP = 2 ** 32;
    const ALL = ["org:a", "org:b", "room:1"];
    type Point = { rows: Map<string, Array<Record<string, SqlStorageValue>>>; sequence: Array<Record<string, SqlStorageValue>> };
    type Outcome = "ok" | "lost" | "refused";
    /** `global:main` with three targets that have its first row, and the steps of its life. */
    const world = (f: (w: ReturnType<typeof make>) => Promise<void>) =>
      runInDurableObject(box(), async (_i, { storage }) => {
        const w = make(storage);
        for (const target of ALL) registerShard(w.driver, schema.manifest, target);
        w.fx("first");
        await w.settle();
        w.t.calls.length = 0;
        await f(w);
      });
    const make = (storage: DurableObjectStorage) => {
      const t = fakeTargets();
      const { sql } = storage;
      let src = source(storage);
      const names = () => sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`).toArray().map((r) => String(r.name));
      const drain = (outcome: (target: string, args: ReplicaApplyArgs) => Outcome = () => "ok", o: Partial<BroadcastOptions> = {}) =>
        drainBroadcast(src.driver, schema.manifest, {
          ...opts(t, { maxAttempts: 1_000 }),
          deliver: async (target, args) => {
            const how = outcome(target, args);
            if (how === "refused") throw new Error("refused");
            const res = await t.deliver(target, args);
            if (how === "lost") throw new Error("the answer is lost");
            return res;
          },
          ...o,
        });
      return {
        t,
        drain,
        get driver() {
          return src.driver;
        },
        fx: (base: string) => src.run("w:put", { table: "fxRates", doc: { base, rate: 1 } }),
        /** Only the orgs receive it. */
        plan: (name: string) => src.run("w:put", { table: "plans", doc: { name } }),
        del: (id: string) => src.run("w:del", { id }),
        restart: () => void (src = source(storage)),
        /** The object dies after its targets applied what it sent and before it wrote that they did. */
        async diesUnconfirmed() {
          await drain(() => "lost");
          sql.exec("UPDATE _ember_bcast_targets SET attempts = 0, next_at = 0, last_error = NULL");
          src = source(storage);
        },
        /** One turn in which every target is due. */
        settleOnce(how: Outcome | ((target: string) => Outcome)) {
          sql.exec("UPDATE _ember_bcast_targets SET next_at = 0");
          return drain(typeof how === "string" ? () => how : how);
        },
        async settle() {
          for (let i = 0; i < 50; i++) {
            sql.exec("UPDATE _ember_bcast_targets SET next_at = 0");
            if ((await drain()).next === null) return;
          }
          throw new Error(`not settled: ${JSON.stringify(broadcastStatus(src.driver))}`);
        },
        point: (): Point => ({ rows: new Map(names().map((n) => [n, sql.exec(`SELECT * FROM "${n}"`).toArray()])), sequence: sql.exec("SELECT name, seq FROM sqlite_sequence").toArray() }),
        /** What Cloudflare's point-in-time restore does: the storage as it was, and a new object. */
        restore(to: Point) {
          storage.transactionSync(() => {
            for (const n of names()) sql.exec(`DELETE FROM "${n}"`);
            for (const [n, rows] of to.rows) for (const r of rows) sql.exec(`INSERT INTO "${n}" (${Object.keys(r).map((c) => `"${c}"`).join()}) VALUES (${Object.keys(r).map(() => "?").join()})`, ...Object.values(r));
            sql.exec("DELETE FROM sqlite_sequence");
            for (const r of to.sequence) sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", r.name, r.seq);
          });
          src = source(storage);
        },
        seq: () => broadcastStatus(src.driver).seq,
        copies: () => t.calls.filter((c) => "snapshot" in c.args && c.args.snapshot?.first).map((c) => c.target).sort(),
        /** Whether each target has the rows of `global:main` that its kind receives, and no other. */
        same: () =>
          ALL.map((target) => {
            const should = replicatedSnapshot((q, ...p) => src.driver.exec(q, ...p).rows, schema.manifest, target.split(":")[0]!);
            const has = t.state.get(target)!.rows;
            return has.size === should.length && should.every((r) => JSON.stringify(has.get(String(r.id))) === JSON.stringify(r.doc));
          }),
      };
    };
    const yes = [true, true, true];

    it("a changed row: every target ends with global:main's rows, and the numbers go on above those of the erased time", async () => {
      await world(async (w) => {
        const gone = w.fx("gone");
        await w.settle();
        const p = w.point();
        for (let i = 0; i < 9; i++) w.fx(`undone ${i}`);
        await w.settle();
        const erased = w.seq();
        w.restore(p);
        w.del(gone);
        w.t.calls.length = 0;
        await w.settle();
        expect(w.same()).toEqual(yes);
        expect(w.copies()).toEqual(ALL);
        expect(w.seq()).toBe(erased + GAP);
        // A delivery of the erased time that is still under way.
        await w.t.deliver("org:a", { source: "global:main", prev: erased, rows: [{ seq: erased + 1, table: "fxRates", id: "late", op: "upsert", doc: {} }] });
        expect(w.same()).toEqual(yes);
        // The next change goes the usual way, also after another start.
        w.t.calls.length = 0;
        w.fx("next");
        await w.settle();
        w.restart();
        w.fx("and next");
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, []]);
      });
    });

    it("the object stops between the first change and its delivery: the next start finds the marks too high", async () => {
      await world(async (w) => {
        const gone = w.fx("gone");
        await w.settle();
        const p = w.point();
        for (let i = 0; i < 9; i++) w.fx(`undone ${i}`);
        await w.settle();
        w.restore(p);
        w.del(gone);
        w.restart();
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("the first changes pass the targets' marks in one delivery: the ones that were skipped show it", async () => {
      await world(async (w) => {
        const gone = w.fx("gone");
        await w.settle();
        const p = w.point();
        w.fx("undone");
        await w.settle();
        w.restore(p);
        w.del(gone);
        for (let i = 0; i < 4; i++) w.fx(`new ${i}`);
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("the first delivery ends at the very number of the marks: all of it was skipped, and none of it was sent before", async () => {
      await world(async (w) => {
        const p = w.point();
        for (let i = 0; i < 3; i++) w.fx(`undone ${i}`);
        await w.settle();
        w.restore(p);
        for (let i = 0; i < 3; i++) w.fx(`new ${i}`);
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("the same, after deliveries that were refused: a mark where none of them ended shows it", async () => {
      await world(async (w) => {
        const gone = w.fx("gone");
        await w.settle();
        const p = w.point();
        w.fx("undone");
        await w.settle();
        w.restore(p);
        w.del(gone);
        for (let i = 0; i < 4; i++) w.fx(`new ${i}`);
        await w.settleOnce("refused");
        w.fx("one more");
        await w.settleOnce("refused");
        w.fx("and one");
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("refused, and then rows that a target does not receive: the mark that it is asked for is where none ended", async () => {
      await world(async (w) => {
        const p = w.point();
        for (let i = 0; i < 4; i++) w.fx(`undone ${i}`);
        await w.settle();
        w.restore(p);
        w.fx("new");
        await w.settleOnce("refused");
        for (let i = 0; i < 6; i++) w.plan(`p${i}`);
        w.fx("one more");
        await w.settleOnce((target) => (target.startsWith("org:") ? "refused" : "ok"));
        expect(broadcastStatus(w.driver).targets.map((x) => x.snapshot)).toEqual([1, 1, 1]);
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("the object stops between changes that pass the marks and their delivery: the next start knows that they were not sent", async () => {
      await world(async (w) => {
        const gone = w.fx("gone");
        await w.settle();
        const p = w.point();
        w.fx("undone");
        await w.settle();
        w.restore(p);
        w.del(gone);
        for (let i = 0; i < 4; i++) w.fx(`new ${i}`);
        w.restart();
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("what it costs: one row more in a turn that sends new rows, whatever the targets and changes, and none in a second try", async () => {
      await world(async (w) => {
        const written = async (turn: () => Promise<unknown>) => {
          const before = w.driver.rowsWritten;
          await turn();
          return w.driver.rowsWritten - before;
        };
        w.fx("the first writes the row");
        await w.drain();
        for (const changes of [1, 5]) {
          for (let i = 0; i < changes; i++) w.fx(`x${i}`);
          expect(await written(() => w.drain())).toBe(ALL.length + changes + 1);
        }
        w.fx("y");
        expect(await written(() => w.drain(() => "refused"))).toBe(ALL.length + 1);
        w.driver.exec("UPDATE _ember_bcast_targets SET next_at = 0");
        expect(await written(() => w.drain())).toBe(ALL.length + 1);
      });
    });

    it("a rollback to a version that does not keep what it sent, and a new deploy: a target that has more tells it, so no copy", async () => {
      await world(async (w) => {
        w.fx("one");
        await w.settle();
        const sent = () => w.driver.exec("SELECT v FROM _ember_bcast_meta WHERE k = 'sent'").rows[0]!.v as string;
        const kept = sent();
        w.fx("by the earlier version");
        await w.settle();
        w.fx("and one that it could not confirm");
        await w.diesUnconfirmed();
        w.driver.exec("UPDATE _ember_bcast_meta SET v = ? WHERE k = 'sent'", kept);
        w.restart();
        w.fx("next");
        await w.settle();
        expect([w.same(), w.copies(), sent()]).toEqual([yes, [], String(w.seq())]);
      });
    });

    it("a copy counts as sent, a parked target's too", async () => {
      await world(async (w) => {
        const sent = () => Number(w.driver.exec("SELECT v FROM _ember_bcast_meta WHERE k = 'sent'").rows[0]!.v);
        const lasts = () => broadcastStatus(w.driver).targets.map((t) => t.last_seq);
        for (let i = 0; i < 3; i++) w.plan(`p${i}`);
        resyncAllTargets(w.driver, schema.manifest);
        await w.settle();
        expect([lasts(), sent()]).toEqual([[4, 4, 4], 4]);
        w.plan("one");
        w.driver.exec("UPDATE _ember_bcast_targets SET snapshot = 1, dead = 1, next_at = 0");
        await (await w.drain()).parked;
        expect([lasts(), sent()]).toEqual([[5, 5, 5], 5]);
      });
    });

    it("a `global:main` of a version that did not keep what it sent, and stopped before it wrote that its targets had it: no copy", async () => {
      await world(async (w) => {
        w.fx("one");
        await w.diesUnconfirmed();
        w.driver.exec("DELETE FROM _ember_bcast_meta WHERE k = 'sent'");
        w.restart();
        for (let i = 0; i < 3; i++) w.plan(`p${i}`);
        w.fx("next");
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, []]);
      });
    });

    it("rows that a target does not receive take the numbers past its mark: it is asked for the mark first", async () => {
      await world(async (w) => {
        const p = w.point();
        w.fx("undone");
        await w.settle();
        w.restore(p);
        for (let i = 0; i < 4; i++) w.plan(`p${i}`);
        w.fx("new");
        // The orgs are down, so the room alone can show it.
        await w.drain((target) => (target.startsWith("org:") ? "refused" : "ok"));
        expect(broadcastStatus(w.driver).targets.map((x) => x.snapshot)).toEqual([1, 1, 1]);
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("the same with a copy as the last thing that the targets had, and no row sent before", async () => {
      await world(async (w) => {
        expect(resyncAllTargets(w.driver, schema.manifest)).toBe(3);
        await w.settle();
        const p = w.point();
        w.fx("undone");
        await w.settle();
        w.t.calls.length = 0;
        w.restore(p);
        for (let i = 0; i < 4; i++) w.plan(`p${i}`);
        w.fx("new");
        await w.drain((target) => (target.startsWith("org:") ? "refused" : "ok"));
        expect(broadcastStatus(w.driver).targets.map((x) => x.snapshot)).toEqual([1, 1, 1]);
        expect(w.t.state.get("room:1")!.seq).toBe(2);
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, ALL]);
      });
    });

    it("a target that is asked for its mark, and has the one it should: one call more in this start, no copy", async () => {
      await world(async (w) => {
        w.restart();
        for (const n of [1, 2]) {
          for (let i = 0; i < 4; i++) w.plan(`p${n}${i}`);
          w.fx(`new ${n}`);
          await w.settle();
        }
        const room = w.t.calls.filter((c) => c.target === "room:1").map((c) => ("rows" in c.args ? c.args.rows!.length : "copy"));
        expect([w.same(), room, w.copies()]).toEqual([yes, [0, 1, 1], []]);
      });
    });

    it("a copy that is under way when the restore shows does not count as the one that is asked for", async () => {
      await world(async (w) => {
        const p = w.point();
        for (let i = 0; i < 9; i++) w.fx(`undone ${i}`);
        await w.settle();
        w.restore(p);
        w.fx("new");
        expect(resyncTarget(w.driver, schema.manifest, "org:b")).toBe(true);
        let shown = (): void => {};
        const wait = new Promise<void>((r) => (shown = r));
        const seen = vi.mocked(console.error).mockImplementation(() => shown());
        await w.drain(undefined, { deliver: async (target, args) => (target === "org:b" ? wait.then(() => w.t.deliver(target, args)) : w.t.deliver(target, args)) });
        expect(seen).toHaveBeenCalledOnce();
        expect(broadcastStatus(w.driver).targets.map((x) => x.snapshot)).toEqual([1, 1, 1]);
        await w.settle();
        expect(w.same()).toEqual(yes);
        expect(ALL.map((x) => w.t.state.get(x)!.seq)).toEqual([w.seq(), w.seq(), w.seq()]);
      });
    });

    it("a restore by `ember restore` raises the numbers too: undone outside Ember, it still shows", async () => {
      await world(async (w) => {
        const p = w.point();
        for (let i = 0; i < 3; i++) w.fx(`before ${i}`);
        await w.settle();
        const q = w.point();
        w.restore(p);
        expect(resyncRestoredMain(w.driver, schema.manifest)).toBe(3);
        // As many changes as the restore undid: the marks would be `q`'s, over other rows.
        for (let i = 0; i < 3; i++) w.fx(`instead ${i}`);
        await w.settle();
        expect([w.same(), w.seq()]).toEqual([yes, 1 + GAP + 3]);
        w.restore(q);
        w.fx("next");
        await w.settle();
        expect(w.same()).toEqual(yes);
      });
    });

    it("asks for all once in a start; a number that is none of a source resyncs its target and moves nothing", async () => {
      await world(async (w) => {
        let high = 2 ** 40;
        const wild = (seq: () => number) => ({ deliver: async (target: string, args: ReplicaApplyArgs) => ({ ...(await w.t.deliver(target, args)), ...(target === "org:a" && "rows" in args ? { seq: seq() } : {}) }) });
        for (const n of [2 ** 52, Infinity]) {
          w.fx("x");
          await w.drain(undefined, wild(() => n));
          await w.settle();
        }
        expect([w.copies(), w.seq()]).toEqual([["org:a", "org:a"], 3]);
        w.t.calls.length = 0;
        for (let i = 0; i < 3; i++) {
          w.fx("y");
          await w.drain(undefined, wild(() => (high += 4 * GAP)));
          await w.settle();
        }
        expect(w.copies()).toEqual(["org:a", "org:a", ...ALL]);
        expect([w.same(), w.seq()]).toEqual([yes, high]);
      });
    });

    it("the numbers go up and the copies are asked for together, or neither", async () => {
      await world(async (w) => {
        const p = w.point();
        for (let i = 0; i < 9; i++) w.fx(`undone ${i}`);
        await w.settle();
        w.restore(p);
        w.fx("new");
        const exec = w.driver.exec.bind(w.driver);
        const dies = vi.spyOn(w.driver, "exec").mockImplementation((q, ...a) => {
          if (q.startsWith("INSERT INTO sqlite_sequence")) throw new Error("it dies here");
          return exec(q, ...a);
        });
        await expect(w.drain()).rejects.toThrow("it dies here");
        dies.mockRestore();
        expect(broadcastStatus(w.driver)).toMatchObject({ seq: 2, targets: [{ snapshot: 0 }, { snapshot: 0 }, { snapshot: 0 }] });
        await w.settle();
        expect(w.same()).toEqual(yes);
      });
    });

    it("a delivery whose answer was lost, and more than one of them after it: no copy", async () => {
      await world(async (w) => {
        for (let i = 0; i < 5; i++) w.fx(`n${i}`);
        await w.drain(() => "lost", { batch: 2 });
        for (let i = 0; i < 5; i++) w.fx(`m${i}`);
        w.restart();
        w.driver.exec("UPDATE _ember_bcast_targets SET next_at = 0");
        expect(await w.drain(undefined, { batch: 2 })).toMatchObject({ next: null, delivered: 30 });
        expect([w.same(), w.copies()]).toEqual([yes, []]);
      });
    });

    it.each<[string, (w: ReturnType<typeof make>) => Promise<unknown> | void]>([
      ["a lost answer, and more changes before the next try", (w) => (w.fx("one"), w.drain(() => "lost"))],
      ["a refused delivery", (w) => (w.fx("one"), w.drain(() => "refused"))],
      ["several lost answers in a row", async (w) => {
        for (let i = 0; i < 3; i++) {
          w.fx(`n${i}`);
          w.plan(`n${i}`);
          await w.settleOnce("lost");
        }
      }],
      ["a start", (w) => w.restart()],
      ["an object that died before it wrote that its targets had what it sent", (w) => (w.fx("one"), w.plan("one"), w.diesUnconfirmed())],
      ["the same, twice", async (w) => {
        w.fx("one");
        await w.diesUnconfirmed();
        w.fx("two");
        await w.diesUnconfirmed();
      }],
    ])("without a restore there is no copy: %s", async (_n, step) => {
      await world(async (w) => {
        await step(w);
        for (let i = 0; i < 3; i++) w.plan(`p${i}`);
        w.fx("next");
        await w.settle();
        expect([w.same(), w.copies()]).toEqual([yes, []]);
      });
    });

    it("random lives: no copy without a restore, and after one every target has global:main's rows once its tables change", async () => {
      for (let seed = 1; seed <= 40; seed++) {
        let x = seed * 2654435761;
        const dice = (n: number) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 8) % n;
        const steps: string[] = [];
        await world(async (w) => {
          const restores = seed % 2 === 0;
          let point = w.point();
          let ids: string[] = [];
          const write = () => {
            for (let n = 1 + dice(4); n > 0; n--) {
              if (ids.length && dice(4) === 0) w.del(ids.splice(dice(ids.length), 1)[0]!);
              else ids.push(dice(2) ? w.fx(`${steps.length}.${n}`) : w.plan(`${steps.length}.${n}`));
            }
          };
          let at = [...ids];
          for (let i = 0; i < 12; i++) {
            const step = (["write", "write", "drain", "faults", "faults", "restart", "dies", "point", restores ? "restore" : "write"] as const)[dice(9)]!;
            steps.push(step);
            if (step === "write") write();
            else if (step === "drain") await w.drain();
            else if (step === "faults") await w.settleOnce(() => (["ok", "lost", "refused"] as const)[dice(3)]!);
            else if (step === "restart") w.restart();
            else if (step === "dies") await w.diesUnconfirmed();
            else if (step === "point") [point, at] = [w.point(), [...ids]];
            else {
              w.restore(point);
              ids = [...at];
              write();
              w.fx("after the restore");
              // (A delivery that ends at the very number of a mark looks like one whose answer was lost.)
              if (dice(2) && ![...w.t.state.values()].some((s) => s.seq === w.seq())) {
                steps.push("refused");
                await w.settleOnce(() => (dice(3) ? "refused" : "ok"));
                write();
              } else if (dice(2)) {
                steps.push("restart");
                w.restart();
              }
              await w.settle();
              expect(w.same(), `seed ${seed}: ${steps.join()}`).toEqual(yes);
            }
          }
          w.fx("last");
          await w.settle();
          expect(w.same(), `seed ${seed}: ${steps.join()}`).toEqual(yes);
          if (!restores) expect(w.copies(), `seed ${seed}: ${steps.join()}`).toEqual([]);
        });
      }
    });
  });

  it("delivers with bounded concurrency; a schema change resyncs every target once", async () => {
    const t = fakeTargets();
    await runInDurableObject(box(), async (_i, state) => {
      const { driver, run } = source(state.storage);
      expect(syncBroadcastTargets(driver, schema.manifest)).toBe(0);
      for (let i = 0; i < 20; i++) registerShard(driver, schema.manifest, `org:${String(i).padStart(2, "0")}`);
      run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      await drainBroadcast(driver, schema.manifest, opts(t, { concurrency: 3 }));
      expect(t.maxInFlight()).toBeLessThanOrEqual(3);
      expect(t.state.size).toBe(20);
      // Unchanged schema: nothing. A new version of the replicated tables: every target.
      expect(syncBroadcastTargets(driver, schema.manifest)).toBe(0);
      const next = defineSchema({ tables: { ...schema.tables, fxRates: defineTable({ base: v.string(), rate: v.number(), note: v.optional(v.string()) }).index("by_base", ["base"]).replicated() }, shards: schema.shards });
      expect(syncBroadcastTargets(driver, next.manifest)).toBe(20);
      expect(syncBroadcastTargets(driver, next.manifest)).toBe(0);
      // Turned off (a deploy without `.replicated()` tables), then on again with the very same tables: writes made
      // meanwhile were never logged, so every target is resynced although the version is the one it had.
      const off = defineSchema({ tables: { fxRates: defineTable({ base: v.string(), rate: v.number(), note: v.optional(v.string()) }).index("by_base", ["base"]), plans: defineTable({ name: v.string() }) }, shards: schema.shards });
      expect(syncBroadcastTargets(driver, off.manifest)).toBe(0);
      expect(broadcastStatus(driver).targets).toEqual([]);
      expect(syncBroadcastTargets(driver, next.manifest)).toBe(20);
      expect(broadcastStatus(driver).targets.every((x) => x.snapshot === 1)).toBe(true);
      // A bucketed catalog has emptied the legacy table: the targets are the list.
      expect(await drainBroadcast(driver, next.manifest, opts(t))).toMatchObject({ snapshots: 20 });
      state.storage.sql.exec("DELETE FROM _ember_shard_directory");
      expect(syncBroadcastTargets(driver, schema.manifest)).toBe(20);
    });
    // global:main of an app that never had `.replicated()` tables runs the same check at every boot: it creates nothing.
    await runInDurableObject(box(), async (_i, state) => {
      const driver = new DoSqlDriver(state.storage);
      const none = defineSchema({ tables: { plans: defineTable({ name: v.string() }) } });
      expect(syncBroadcastTargets(driver, none.manifest)).toBe(0);
      expect(state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '_ember_bcast%'`).toArray()).toEqual([]);
    });
  });

  it("catalog: every kind, pages in key order", async () => {
    await runInDurableObject(box(), async (_i, state) => {
      const driver = new DoSqlDriver(state.storage);
      for (const k of ["c", "a", "b", "d"]) registerShard(driver, schema.manifest, `org:${k}`);
      registerShard(driver, schema.manifest, "room:x");
      expect(registerShard(driver, schema.manifest, "global:main")).toEqual({ registered: false, snapshot: false });
      const p1 = listDirectory(driver, "org", { limit: 3 });
      expect(p1.shards.map((s) => s.shard)).toEqual(["org:a", "org:b", "org:c"]);
      expect(p1.next).toBe("c");
      const p2 = listDirectory(driver, "org", { cursor: p1.next, limit: 3 });
      expect(p2).toMatchObject({ shards: [{ shard: "org:d", kind: "org", key: "d" }], next: null });
      expect(listDirectory(driver, "room").shards.map((s) => s.shard)).toEqual(["room:x"]);
      expect(listDirectory(driver, "nope")).toEqual({ shards: [], next: null });
    });
  });
});
