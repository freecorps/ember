// `.replicated()` tables, source side (replicated.ts) on a plain SQLite DO with the real engine as the source and a
// fake delivery: one log row per change, per-target order and cursors, kinds outside `to` skipped without a call,
// bootstrap snapshot cut at the log, backoff of one target without holding the others, gap → resync, log GC, bounded
// concurrency, the catalog. End to end with real shards: examples/files-auth-jobs/test/replicated.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, v, type ReplicaApplyArgs, type ReplicaApplyResult, type RowChange } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DoSqlDriver, drainBroadcast, ensureBroadcastTables, listDirectory, logReplicated, nextBroadcastAt, registerShard, resyncAllTargets, syncBroadcastTargets, broadcastStatus, type BroadcastOptions } from "../src/index.ts";
import { replicatedSet, resyncTarget } from "../src/replicated.ts";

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
    for (const r of d.rows) {
      if (r.seq <= s.seq) continue;
      if (r.op === "delete") s.rows.delete(String(r.id));
      else s.rows.set(String(r.id), r.doc!);
      s.seq = r.seq;
    }
    return { seq: s.seq, applied: d.rows.length, skipped: 0 };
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
