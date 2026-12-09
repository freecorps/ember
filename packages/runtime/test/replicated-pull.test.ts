// Targets pull `.replicated()` tables (#220 slice 2, docs/design/replicated-snapshots.md §5–§6, §8.2–§8.3, §16): the
// decision table, coalescing and the applier's pull variant, then the protocol end to end over a fake R2: `global:main`
// (`world`, the slice-1 publisher over one DO's SQLite) and a target (the real engine and applier over another DO's
// SQLite, with a `Puller`). Restores copy every table back from a checkpoint and start a new incarnation, as the
// publisher's own tests do. The Shard's wiring (requests, the live-subscription alarm, the wait, C2 and C4 on
// Miniflare's R2): replicated-pull-shard.test.ts.
import { runInDurableObject } from "cloudflare:test";
import { coalesceReplicaRows, createEngine, readReplicaPull, readReplicaStatus, replicaApplyFunction, replicatedGroupOf, replicatedSnapshot, type Engine, type ReplicaPull, type ReplicaRow } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DoSqlDriver } from "../src/index.ts";
import { HEAD_KEY, type Head, type HeadGroup, type Publisher } from "../src/replicated-publish.ts";
import { decide, HeadSource, Puller, STALENESS_MS, type HeadRead, type Held } from "../src/replicated-pull.ts";
import { stringify } from "../src/wire.ts";
import { box, functions, schema, world, type World } from "./replicated-fixtures.ts";

const APPLY = "_ember:replicaApply";
const SRC = "global:main";

// ------------------------------------------------------------------------------------------------ the decision table

const group = (o: Partial<HeadGroup> = {}): HeadGroup => ({
  set: "g",
  kinds: ["org"],
  seq: 10,
  base: 6,
  snap: { seq: 6, rows: 1, chunks: [{ key: "snap", bytes: 1, sha256: "x" }] },
  deltas: [
    { from: 6, to: 8, at: 0, key: "d8", bytes: 1, sha256: "x" },
    { from: 8, to: 10, at: 0, key: "d10", bytes: 1, sha256: "x" },
  ],
  retainFrom: 3,
  older: [{ from: 3, to: 6, at: 0, key: "d6", bytes: 1, sha256: "x" }],
  ...o,
});
const head = (tl: [number, string], g = group()): Head => ({ v: 1, tl, seq: 12, at: 0, put: "p", groups: { g } });
const read = (h: Head | null, uncached: boolean): HeadRead => ({ head: h, readAt: 0, uncached });
const held = (tl: [number, string], seq: number, g = "g"): Held => ({ tl, g, seq });
const L: [number, string] = [2, "b"];

describe("the decision table (§6.2)", () => {
  it("no head, or no entry for the target's group: wait (the publisher runs another version, §8.1)", () => {
    expect(decide(read(null, true), null, "g")).toEqual({ kind: "wait" });
    expect(decide(read(head(L), true), held(L, 10), "other")).toEqual({ kind: "wait" });
  });
  it("this lineage: current, deltas from the mark (older ones included), a snapshot below what is retained", () => {
    expect(decide(read(head(L), false), held(L, 10), "g")).toEqual({ kind: "current" });
    expect(decide(read(head(L), false), held(L, 8), "g")).toMatchObject({ kind: "apply", snapshot: null, from: 8, to: 10, deltas: [{ key: "d10" }] });
    expect(decide(read(head(L), false), held(L, 4), "g")).toMatchObject({ kind: "apply", snapshot: null, from: 4, deltas: [{ key: "d6" }, { key: "d8" }, { key: "d10" }] });
    expect(decide(read(head(L), false), held(L, 2), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 }, from: 6, deltas: [{ key: "d8" }, { key: "d10" }] });
  });
  it("ahead of a head of its own lineage: stale, never a resync; counted as a split only when read uncached", () => {
    expect(decide(read(head(L), false), held(L, 11), "g")).toEqual({ kind: "stale", split: false });
    expect(decide(read(head(L), true), held(L, 11), "g")).toEqual({ kind: "stale", split: true });
  });
  it("another lineage: a snapshot; a cached one of a lower gen is re-read uncached first, an uncached one is adopted", () => {
    expect(decide(read(head([3, "c"]), false), held(L, 10), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 }, tl: [3, "c"] });
    expect(decide(read(head([2, "other"]), false), held(L, 10), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 } });
    expect(decide(read(head([1, "a"]), false), held(L, 10), "g")).toEqual({ kind: "reread" });
    expect(decide(read(head([1, "a"]), true), held(L, 10), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 }, tl: [1, "a"] });
  });
  it("no copy, or a copy of another group of this lineage (a deploy): a snapshot", () => {
    expect(decide(read(head(L), false), null, "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 } });
    expect(decide(read(head(L), false), held(L, 10, "old"), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 } });
  });
});

describe("coalescing (D-r10)", () => {
  it("drops rows at or below the mark and keeps the last op per row with its own seq, ascending", () => {
    const rows: ReplicaRow[] = [
      { seq: 3, table: "rates", id: "a", op: "upsert", doc: { v: 1 } },
      { seq: 4, table: "rates", id: "b", op: "upsert", doc: { v: 1 } },
      { seq: 5, table: "rates", id: "a", op: "upsert", doc: { v: 2 } },
      { seq: 6, table: "plans", id: "a", op: "upsert", doc: { v: 3 } },
      { seq: 7, table: "rates", id: "b", op: "delete" },
      { seq: 8, table: "rates", id: 1, op: "upsert", doc: { v: 4 } },
      { seq: 9, table: "rates", id: "1", op: "upsert", doc: { v: 5 } },
    ];
    expect(coalesceReplicaRows(rows, 3).map((r) => [r.seq, r.table, r.id, r.op])).toEqual([
      [5, "rates", "a", "upsert"],
      [6, "plans", "a", "upsert"],
      [7, "rates", "b", "delete"],
      [8, "rates", 1, "upsert"],
      [9, "rates", "1", "upsert"],
    ]);
  });
});

// ------------------------------------------------------------------------------------------------ worlds

type Target = Awaited<ReturnType<typeof targetWorld>>;

/** A shard of `kind` over a DO's SQLite: the real engine and applier, and a puller reading `heads()`. */
function targetWorld(storage: DurableObjectStorage, heads: () => HeadSource, now: () => number, kind = "org", before?: () => Promise<void>) {
  const driver = new DoSqlDriver(storage);
  const engine: Engine = createEngine({ schema, functions: { ...functions, [APPLY]: replicaApplyFunction(() => schema.manifest) }, driver, shardName: () => `${kind}:t` });
  engine.migrate();
  const g = replicatedGroupOf(schema.manifest, kind)!;
  const sql = (q: string, ...p: Array<string | number | null>) => driver.exec(q, ...p).rows as Array<Record<string, unknown>>;
  const apply = async (pull: ReplicaPull) => {
    t.calls++;
    if (t.failApply) return { ok: false as const, error: { code: "ValidationError", message: "a refused row (test)" } };
    try {
      return { ok: true as const, value: driver.transaction(() => engine.runMutation(APPLY, { source: SRC, pull }).value) };
    } catch (e) {
      return { ok: false as const, error: { code: (e as { code?: string }).code ?? "Error", message: (e as Error).message } };
    }
  };
  const errors: unknown[] = [];
  /** For each report, whether the applier failed (true) or a read (false). */
  const kinds: boolean[] = [];
  const make = () =>
    new Puller({ heads, db: driver, group: g, apply, keepAlive: () => undefined, report: (e, applier) => void (errors.push(e), kinds.push(applier)), now, ...(before ? { beforeApply: before } : {}) });
  const t = {
    driver,
    g,
    errors,
    kinds,
    /** Applier calls so far. */
    calls: 0,
    /** Every applier call fails as a refused row would. */
    failApply: false,
    puller: null as unknown as Puller,
    sql,
    apply,
    /** A new object instance (an eviction): nothing in memory survives. */
    restart: () => void (t.puller = make()),
    status: () => readReplicaStatus(sql, SRC),
    held: () => readReplicaPull(sql, SRC),
    /** The copy: every row of its group's tables, as the wire encodes it. */
    rows(): Map<string, string> {
      const out = new Map<string, string>();
      for (const r of replicatedSnapshot(sql, schema.manifest, kind)) out.set(`${r.table}/${r.id}`, stringify(r.doc));
      return out;
    },
    checkpoint: (): Map<string, Array<Record<string, unknown>>> => new Map(sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'`).map((r) => [String(r.name), sql(`SELECT * FROM "${String(r.name)}"`)])),
    restore(cp: Map<string, Array<Record<string, unknown>>>) {
      driver.transaction(() => {
        for (const [name, rows] of cp) {
          driver.exec(`DELETE FROM "${name}"`);
          for (const r of rows) {
            const cols = Object.keys(r);
            driver.exec(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(cols.map((c) => r[c]) as Array<string | number | null>));
          }
        }
      });
      t.restart();
    },
  };
  t.puller = make();
  return t;
}

/** What `global:main` holds for the group of `kind`, as the wire encodes it. */
const truth = (w: World, kind = "org") => {
  const out = new Map<string, string>();
  for (const r of replicatedSnapshot((q, ...p) => w.sql(q, ...p), schema.manifest, kind)) out.set(`${r.table}/${r.id}`, stringify(r.doc));
  return out;
};

/**
 * `global:main` (box A, its publisher `pub`) and one target (box B), each step run inside its own object. The pull's
 * clock is the test's (`tick`); the target's head source reads A's fake R2 with no cache layer (the memo only).
 */
async function scene(o: { kind?: string; before?: () => Promise<void> } = {}) {
  const A = box();
  const B = box();
  let clock = 5_000_000;
  let w!: World;
  let t!: Target;
  let heads!: HeadSource;
  await runInDurableObject(A, async (_i, st) => {
    w = await world(st.storage);
  });
  heads = new HeadSource(w.bucket);
  await runInDurableObject(B, (_i, st) => {
    t = targetWorld(st.storage, () => heads, () => clock, o.kind, o.before);
  });
  const s = {
    w,
    get t() {
      return t;
    },
    pub: null as unknown as Publisher,
    inA: <R>(f: () => R | Promise<R>) => runInDurableObject(A, async () => f()),
    inB: <R>(f: () => R | Promise<R>) => runInDurableObject(B, async () => f()),
    tick: (ms: number) => void (clock += ms),
    /** Whether a request now would begin a check (outside the object: `enter()` itself would begin it here). */
    due: () => clock >= t.puller.dueAt(),
    /** A new isolate for the target: an empty memo. */
    coldIsolate: () => void (heads = new HeadSource(w.bucket)),
    get heads() {
      return heads;
    },
    async publish() {
      const r = await s.inA(() => s.pub.turn());
      expect(s.pub.lastError).toBeNull();
      return r;
    },
    /** A check at least `staleness` after the last one (past the head's TTL too). */
    async check() {
      clock += STALENESS_MS;
      await s.inB(() => t.puller.check());
    },
    head: () => w.bucket.head_(),
  };
  s.pub = w.publisher();
  return s;
}

const expectConverged = async (s: Awaited<ReturnType<typeof scene>>, kind = "org") => {
  const h = s.head();
  const g = replicatedGroupOf(schema.manifest, kind)!.g;
  expect(await s.inB(() => s.t.rows())).toEqual(await s.inA(() => truth(s.w, kind)));
  expect(await s.inB(() => s.t.status())).toMatchObject({ state: "ready", seq: h.groups[g]!.seq });
  expect(await s.inB(() => s.t.held())).toEqual({ tl: h.tl, g, seq: h.groups[g]!.seq });
};

// ------------------------------------------------------------------------------------------------ the applier's pull

describe("the applier's pull variant (§6.4)", () => {
  it("a switch records the pull row with the mark; a snapshot at or below the mark of the same lineage and group is dropped (M3)", async () => {
    const s = await scene();
    const id = await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    const doc = (rate: number) => ({ _id: id, _creationTime: 1, base: "EUR", rate });
    const tl: [number, string] = [1, "x"];
    const g = s.t.g.g;
    expect(await s.inB(() => s.t.apply({ tl, g, snapshot: { seq: 5, rows: [{ table: "rates", id, doc: doc(5) }] }, prev: 5, rows: [] }))).toMatchObject({ ok: true, value: { seq: 5 } });
    expect(await s.inB(() => s.t.held())).toEqual({ tl, g, seq: 5 });
    // An older snapshot of the same lineage and group: dropped; only its deltas past the mark apply.
    const late = await s.inB(() => s.t.apply({ tl, g, snapshot: { seq: 3, rows: [{ table: "rates", id, doc: doc(3) }] }, prev: 3, rows: [{ seq: 4, table: "rates", id, op: "upsert", doc: doc(4) }, { seq: 6, table: "rates", id, op: "upsert", doc: doc(6) }] }));
    expect(late).toMatchObject({ ok: true, value: { seq: 6, applied: 1, skipped: 1 } });
    expect([...(await s.inB(() => s.t.rows())).values()]).toEqual([stringify(doc(6))]);
    // Deltas of another lineage, or of another group, are a stale plan: nothing applied.
    expect(await s.inB(() => s.t.apply({ tl: [2, "y"], g, prev: 6, rows: [{ seq: 7, table: "rates", id, op: "delete" }] }))).toMatchObject({ ok: true, value: { seq: 6, applied: 0, stale: true } });
    expect(await s.inB(() => s.t.apply({ tl, g: "other", prev: 6, rows: [{ seq: 7, table: "rates", id, op: "delete" }] }))).toMatchObject({ ok: true, value: { stale: true } });
    // A snapshot of another lineage switches, at a lower seq too (§6.2: R2 is authoritative).
    expect(await s.inB(() => s.t.apply({ tl: [0, "z"], g, snapshot: { seq: 2, rows: [] }, prev: 2, rows: [] }))).toMatchObject({ ok: true, value: { seq: 2 } });
    expect(await s.inB(() => s.t.rows())).toEqual(new Map());
    expect(await s.inB(() => s.t.held())).toEqual({ tl: [0, "z"], g, seq: 2 });
    // `replicaStatus` reads the source's own row only.
    expect(await s.inB(() => s.t.status())).toMatchObject({ state: "ready", seq: 2 });
  });

  it("M8: a refused row aborts the whole switch with its transaction; the copy, the mark and the pull row stay", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const rows = await s.inB(() => s.t.rows());
    const before = await s.inB(() => [s.t.held(), s.t.status()]);
    const out = await s.inB(() => s.t.apply({ tl: [9, "n"], g: s.t.g.g, snapshot: { seq: 1, rows: [{ table: "rates", id: [...rows.keys()][0]!.split("/")[1]!, doc: { base: "NEW", rate: 2 } }, { table: "rates", id: "notAnId", doc: { base: "BAD", rate: 0 } }] }, prev: 1, rows: [] }));
    expect(out).toMatchObject({ ok: false, error: { code: "ValidationError" } });
    expect(await s.inB(() => s.t.rows())).toEqual(rows);
    expect(await s.inB(() => [s.t.held(), s.t.status()])).toEqual(before);
  });
});

// ------------------------------------------------------------------------------------------------ the protocol

describe("pulling end to end (§6, §16)", () => {
  it("first load (`pending` → `ready`), deltas, and coalesced catch-up in one applier call", async () => {
    const s = await scene();
    expect(await s.inB(() => s.t.status())).toEqual({ state: "pending", seq: 0, updatedAt: null });
    const id = await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.inA(() => s.w.put("plans", { name: "pro" }));
    await s.publish();
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats).toMatchObject({ checks: 1, switches: 1 });
    for (let i = 2; i <= 6; i++) await s.inA(() => s.w.run("w:patch", { id, doc: { rate: i } }));
    await s.inA(() => s.w.put("perks", { name: "not mine" })); // another group's write
    await s.publish();
    const calls = s.t.calls;
    const before = { ...s.t.puller.stats };
    await s.check();
    await expectConverged(s);
    // Five patches of one row and another group's write: one call, one row written, no switch.
    expect(s.t.calls - calls).toBe(1);
    expect(s.t.puller.stats).toMatchObject({ checks: before.checks + 1, applied: before.applied + 1, switches: before.switches });
  });

  it("a gap (the mark below what the head retains) loads the snapshot, then the deltas past it", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    // A repair drops the older chain: the target's mark falls below `retainFrom`.
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    const h = s.head();
    const [g, e] = Object.entries(h.groups).find(([, x]) => x.kinds.includes("org"))!;
    s.w.bucket.objects.delete(e.deltas.at(-1)!.key);
    s.w.tick(60 * 60_000);
    await s.publish(); // the hourly check finds the object missing
    await s.publish(); // and snapshots the group
    expect(s.head().groups[g]!.retainFrom).toBeGreaterThan(Number((await s.inB(() => s.t.held()))!.seq));
    await s.inA(() => s.w.put("rates", { base: "GBP", rate: 3 }));
    await s.publish();
    const switches = s.t.puller.stats.switches;
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats.switches).toBe(switches + 1);
  });

  it("a missing or corrupt object: the copy is kept, the next check reads the head uncached; the repair converges", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const before = await s.inB(() => s.t.rows());
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    const e = Object.values(s.head().groups).find((x) => x.kinds.includes("org"))!;
    const d = e.deltas.at(-1)!;
    const good = s.w.bucket.objects.get(d.key)!;
    // Same size, other bytes: a hash mismatch, treated as a lost object.
    s.w.bucket.objects.set(d.key, { body: good.body.map((b, i) => (i === good.body.length - 9 ? b ^ 1 : b)), etag: "x" });
    await s.check();
    expect(await s.inB(() => s.t.rows())).toEqual(before);
    expect(s.t.puller.stats.failures).toBe(1);
    expect(s.t.errors).toHaveLength(1);
    // The publisher's hourly check finds it (its size is the head's, so only a read finds a corrupt one): removed here.
    s.w.bucket.objects.delete(d.key);
    s.w.tick(60 * 60_000);
    await s.publish();
    // The next check, after the backoff's first step (1 s) and so within headTtl of the memo, reads R2: the memo still
    // names the lost object, the repaired head does not.
    const gets = s.heads.gets;
    s.tick(999);
    expect(s.due()).toBe(false);
    s.tick(1);
    await s.inB(() => s.t.puller.check());
    expect(s.heads.gets).toBe(gets + 1);
    await expectConverged(s);
    expect(s.t.errors).toHaveLength(1); // reported once per object instance
  });

  it("global:main restored past the head: a new lineage, the target switches; seq and rows checked", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    const cp = await s.inA(() => s.w.checkpoint());
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    await s.check();
    const tl = s.head().tl;
    // Restored before USD's publish: the head names a seq above the restored intent, so a new lineage starts.
    await s.inA(() => s.w.restore(cp));
    s.pub = s.w.publisher();
    await s.inA(() => s.w.put("rates", { base: "CHF", rate: 3 })); // the same seq as USD, another row
    await s.publish();
    expect(s.head().tl[0]).toBe(tl[0] + 1);
    await s.check();
    await expectConverged(s);
    expect([...(await s.inB(() => s.t.rows())).values()].join()).not.toContain("USD");
  });

  it("global:main restored before nothing new left: the lineage is kept and the target does not switch", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const cp = await s.inA(() => s.w.checkpoint());
    const tl = s.head().tl;
    await s.inA(() => s.w.restore(cp));
    s.pub = s.w.publisher();
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    expect(s.head().tl).toEqual(tl);
    const switches = s.t.puller.stats.switches;
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats.switches).toBe(switches);
  });

  it("a target restored behind is merely behind: it catches up by deltas", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const cp = await s.inB(() => s.t.checkpoint());
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    await s.check();
    await s.inB(() => s.t.restore(cp));
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats).toMatchObject({ checks: 1, switches: 0, applied: 1 });
  });

  it("the head lost: a new lineage, every target reloads a snapshot", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const tl = s.head().tl;
    s.w.bucket.objects.delete(HEAD_KEY);
    s.pub = s.w.publisher(); // the next boot finds no head
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    expect(s.head().tl[0]).toBe(tl[0] + 1);
    const switches = s.t.puller.stats.switches;
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats.switches).toBe(switches + 1);
  });

  it("gradual deploy: a target whose group the head does not carry waits, keeping its copy (§8.1)", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const before = await s.inB(() => [s.t.rows(), s.t.status()]);
    // The head as a publisher on another version writes it: this group is not in it.
    const h = s.head();
    const g = s.t.g.g;
    const { [g]: _mine, ...others } = h.groups;
    s.w.bucket.objects.set(HEAD_KEY, { body: new TextEncoder().encode(JSON.stringify({ ...h, groups: others })), etag: "other-version" });
    await s.check();
    expect(await s.inB(() => [s.t.rows(), s.t.status()])).toEqual(before);
    expect(s.t.puller.stats).toMatchObject({ checks: 2, failures: 0, switches: 1 });
  });

  it("M3 end to end: a delivery between the fetch and the apply moves the mark; the switch is dropped, never moving it back", async () => {
    let hook: (() => Promise<void>) | null = null;
    const s = await scene({ before: async () => hook?.() });
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    const h = s.head();
    const g = s.t.g.g;
    const seq = h.groups[g]!.seq;
    hook = async () => {
      hook = null;
      // Applied directly (the hook runs inside B): a copy of this lineage past the snapshot the pull fetched.
      const r = await s.t.apply({ tl: h.tl, g, snapshot: { seq: seq + 1, rows: [] }, prev: seq + 1, rows: [] });
      expect(r).toMatchObject({ ok: true });
    };
    await s.check();
    expect(await s.inB(() => s.t.held())).toEqual({ tl: h.tl, g, seq: seq + 1 });
    expect(await s.inB(() => s.t.rows())).toEqual(new Map());
  });

  it("each kind of failure is reported once per object instance: an R2 failure never hides a later applier failure", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    const real = s.w.bucket.get.bind(s.w.bucket);
    s.w.bucket.get = async () => {
      throw new Error("r2: 503");
    };
    await s.check();
    expect(s.t.kinds).toEqual([false]);
    s.w.bucket.get = real;
    s.t.failApply = true;
    for (let i = 0; i < 3; i++) await s.check();
    expect(s.t.kinds).toEqual([false, true]);
    expect(s.t.puller.stats.failures).toBe(4);
    s.t.failApply = false;
    await s.check();
    await expectConverged(s);
    expect(s.t.kinds).toEqual([false, true]);
  });

  it("a failing R2: the target keeps its copy and retries after min(staleness, backoff) — exact head GETs", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const before = await s.inB(() => s.t.rows());
    const real = s.w.bucket.get.bind(s.w.bucket);
    let gets = 0;
    s.w.bucket.get = async (key: string) => {
      gets++;
      throw new Error(`r2: 503 for ${key}`);
    };
    s.tick(STALENESS_MS);
    // The target's retry after min(staleness, backoff): 1, 2, 4, 8, 16, then 25 s. The isolate's own pacing (1 s → 60 s,
    // not capped by staleness) answers the 7th check without a GET: its 6th failure put the next read 32 s away.
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 25_000, 25_000]) {
      expect(s.due()).toBe(true);
      await s.inB(() => s.t.puller.check());
      // Due again only after its backoff: no request in between reads R2.
      s.tick(wait - 1);
      expect(s.due()).toBe(false);
      s.tick(1);
    }
    expect(gets).toBe(6);
    expect(await s.inB(() => s.t.rows())).toEqual(before);
    s.w.bucket.get = real;
    await s.inB(() => s.t.puller.check());
    expect(s.t.puller.stats.failures).toBe(7);
    expect(await s.inB(() => s.t.rows())).toEqual(before);
  });
});
