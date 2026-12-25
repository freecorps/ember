// `.replicated()` tables, source side (replicated.ts) on a plain SQLite DO with the real engine as the source and a
// fake delivery: one log row per change, per-target order and cursors, kinds outside `to` skipped without a call,
// bootstrap snapshot cut at the log, backoff of one target without holding the others, gap → resync, log GC, bounded
// concurrency, the catalog. End to end with real shards: examples/files-auth-jobs/test/replicated.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, v, type ReplicaApplyArgs, type ReplicaApplyResult, type RowChange } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DoSqlDriver, drainBroadcast, ensureBroadcastTables, listDirectory, logReplicated, nextBroadcastAt, registerShard, resyncAllTargets, syncBroadcastTargets, broadcastStatus, type BroadcastOptions } from "../src/index.ts";
import { replicatedSet } from "../src/replicated.ts";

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
      if (args.snapshot.first) s.rows.clear();
      for (const r of args.snapshot.rows) s.rows.set(String(r.id), r.doc);
      if (args.snapshot.end) s.seq = args.snapshot.end.cut;
      return { seq: s.seq, applied: args.snapshot.rows.length, skipped: 0 };
    }
    const d = args as Extract<ReplicaApplyArgs, { rows: unknown[] }>;
    if (s.seq < d.prev) return { seq: s.seq, applied: 0, skipped: d.rows.length, resync: true };
    for (const r of d.rows) {
      if (r.seq <= s.seq) continue;
      if (r.op === "delete") s.rows.delete(String(r.id));
      else s.rows.set(String(r.id), r.doc!);
      s.seq = r.seq;
    }
    return { seq: s.seq, applied: d.rows.length, skipped: 0 };
  };
  return { state, calls, failing, deliver, maxInFlight: () => maxInFlight };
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

  describe("a target parked for an id of a table number it did not know (#803)", () => {
    const HOUR = 60 * 60_000;
    /** Parks `org:b`, which refuses with `why`, beside a healthy `org:a`. */
    const parked = async (state: DurableObjectState, why: () => string | null) => {
      const t = fakeTargets();
      const { driver, run } = source(state.storage);
      const id = run("w:put", { table: "fxRates", doc: { base: "USD", rate: 5 } });
      for (const x of ["org:a", "org:b"]) registerShard(driver, schema.manifest, x);
      const deliver: BroadcastOptions["deliver"] = async (target, args) => {
        const error = target === "org:b" ? why() : null;
        if (!error) return t.deliver(target, args);
        t.calls.push({ target, args });
        throw new Error(error);
      };
      const drain = (o: Partial<BroadcastOptions> = {}) => drainBroadcast(driver, schema.manifest, opts(t, { deliver, ...o }));
      const due = () => state.storage.sql.exec(`UPDATE _ember_bcast_targets SET next_at = 0 WHERE target = 'org:b'`);
      const b = () => broadcastStatus(driver, { target: "org:b" }).targets[0]!;
      for (let i = 0; i < 2; i++) {
        due();
        await drain();
      }
      expect(b()).toMatchObject({ dead: 1, attempts: 2, snapshot: 1 });
      t.calls.length = 0;
      const tries = () => t.calls.filter((c) => c.target === "org:b").length;
      return { t, driver, run, id, drain, due, b, tries };
    };
    const REFUSED = "ValidationError: replicaApply: x is not an id of fxRates";

    for (const why of [REFUSED, `Document for plans is invalid: owner: Expected Id<"customers">, got an id of no table`, "Document for plans is invalid: owner: Value matches no member of the union (string)"]) {
      it(`gets one more try an hour, and is well again once it passes: ${why.slice(0, 40)}…`, async () => {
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

    it("a try that fails for another reason does not end the tries, and says both", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        let error: string | null = REFUSED;
        const w = await parked(state, () => error);
        error = "org:b is down";
        for (let i = 0; i < 2; i++) {
          w.due();
          await w.drain();
          expect(w.b()).toMatchObject({ dead: 1, last_error: `${REFUSED} | last try: org:b is down` });
        }
        error = null;
        w.due();
        await w.drain();
        expect(w.b()).toMatchObject({ dead: 0, last_error: null });
      });
    });

    it("a target parked for any other reason waits for a resync, as before: no try, no alarm", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await parked(state, () => "org:b is down");
        w.due();
        expect(nextBroadcastAt(w.driver)).toBeNull();
        await w.drain();
        expect(w.tries()).toBe(0);
        expect(w.b()).toMatchObject({ dead: 1, last_error: "org:b is down" });
      });
    });

    it("an id error of the app's own code on the target is another reason", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await parked(state, () => "ValidationError: db.get(): x is not an id of fxRates");
        w.due();
        expect(nextBroadcastAt(w.driver)).toBeNull();
      });
    });

    it("what an earlier version left parked gets its resync once, whatever the error says, and once the target can be reached", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const meta = () => state.storage.sql.exec(`SELECT k FROM _ember_bcast_meta WHERE k = 'parked_once'`).toArray().length;
        const boot = () => syncBroadcastTargets(source(state.storage).driver, schema.manifest);
        let error: string | null = "Network connection lost.";
        const { driver } = source(state.storage);
        syncBroadcastTargets(driver, schema.manifest);
        // Nothing parked: nothing written.
        const rows = driver.rowsWritten;
        expect([syncBroadcastTargets(driver, schema.manifest), driver.rowsWritten - rows, meta()]).toEqual([0, 0, 0]);
        const w = await parked(state, () => error);
        expect(nextBroadcastAt(w.driver)).toBeNull();
        boot();
        expect([meta(), nextBroadcastAt(w.driver)]).toEqual([1, w.b().next_at]);
        expect(w.b()).toMatchObject({ dead: 1, last_error: "Network connection lost. | to be tried once more" });
        // Still not reached: the try is to come, an hour later.
        await w.drain();
        await w.drain();
        expect([w.tries(), nextBroadcastAt(w.driver)! > Date.now() + HOUR - 60_000]).toEqual([1, true]);
        // Nor does it count that the shard could not take anything (its catalog gate).
        error = "Unavailable: ember: org:b is not registered in the shard catalog yet";
        w.due();
        await w.drain();
        expect([w.tries(), nextBroadcastAt(w.driver)! > Date.now() + HOUR - 60_000]).toEqual([2, true]);
        // It answers with another refusal: that was the try, and no later start gives one more.
        error = "ValidationError: Document for fxRates is invalid: rate: Expected number";
        w.due();
        await w.drain();
        expect([w.tries(), nextBroadcastAt(w.driver), w.b().last_error]).toEqual([3, null, `Network connection lost. | last try: ${error}`]);
        boot();
        expect([w.tries(), nextBroadcastAt(w.driver)]).toEqual([3, null]);
      });
    });

    it("and one that is well by then has its copy", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        let error: string | null = "Network connection lost.";
        syncBroadcastTargets(source(state.storage).driver, schema.manifest);
        const w = await parked(state, () => error);
        syncBroadcastTargets(w.driver, schema.manifest);
        error = null;
        await w.drain();
        expect(w.b()).toMatchObject({ dead: 0, last_error: null });
        expect(w.t.state.get("org:b")!.rows.size).toBe(1);
      });
    });

    it("the others go first: a turn's places are not taken by parked ones", async () => {
      await runInDurableObject(box(), async (_i, state) => {
        const w = await parked(state, () => REFUSED);
        w.run("w:patch", { id: w.id, doc: { rate: 9 } });
        w.due();
        await w.drain({ targetsPerTurn: 1 });
        expect(w.t.calls.map((c) => c.target)).toEqual(["org:a"]);
        await w.drain({ targetsPerTurn: 1 });
        expect(w.tries()).toBe(1);
      });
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
