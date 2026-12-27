// Targets pull `.replicated()` tables (#220 slice 2, docs/design/replicated-snapshots.md §5–§6, §8.2–§8.3, §16): the
// decision table, coalescing and the applier's pull variant, then the protocol end to end over a fake R2: `global:main`
// (`world`, the slice-1 publisher over one DO's SQLite) and a target (the real engine and applier over another DO's
// SQLite, with a `Puller`). Restores copy every table back from a checkpoint and start a new incarnation, as the
// publisher's own tests do. The Shard's wiring (requests, the live-subscription alarm, the wait, C2 and C4 on
// Miniflare's R2): replicated-pull-shard.test.ts.
import { runInDurableObject } from "cloudflare:test";
import { coalesceReplicaRows, createEngine, readReplicaPull, readReplicaStatus, replicaApplyFunction, replicatedGroupOf, replicatedSnapshot, type Engine, type ReplicaPull, type ReplicaRow, type ReplicatedGroup, type SqlDriver } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoSqlDriver } from "../src/index.ts";
import { encodeLine, encodeObject, HEAD_KEY, type DeltaRef, type Head, type HeadGroup, type ObjectLine, type Publisher, type ReplicaBucket } from "../src/replicated-publish.ts";
import { cacheApiLayer, replicasCacheKeys, decide, HEAD_TTL_MS, HeadSource, Puller, STALENESS_MS, type HeadCacheLayer, type HeadRead, type Held, type PullApplyOutcome, type PullPlan } from "../src/replicated-pull.ts";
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
const head = (tl: [number, string], g = group()): Head => ({ v: 1, tl, seq: 12, at: 0, put: "p", layout: "pull", groups: { g } });
const read = (h: Head | null, uncached: boolean): HeadRead => ({ head: h, readAt: 0, uncached });
const held = (tl: [number, string], seq: number, g = "g"): Held => ({ tl, g, seq });
const L: [number, string] = [2, "b"];

describe("the decision table (§6.2)", () => {
  it("no head, or no entry for the target's group: wait (the publisher runs another version, §8.1)", () => {
    expect(decide(read(null, true), null, "g")).toEqual({ kind: "wait" });
    expect(decide(read(head(L), true), held(L, 10), "other")).toEqual({ kind: "wait" });
  });
  it("D-73: a head without the layout marker (a migration's, before its commit) is wait, whatever the target holds", () => {
    const { layout: _, ...unmarked } = head(L);
    for (const h of [null, held(L, 2), held([1, "a"], 10)]) expect(decide(read(unmarked, true), h, "g")).toEqual({ kind: "wait" });
    expect(decide(read(head(L), true), null, "g")).toMatchObject({ kind: "apply" });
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
  it("a hole in the chain from the mark is never skipped: a snapshot above the mark, else nothing", () => {
    // Retained from 3, the snapshot at 6, but 6 → 8 is missing (a head the publisher never writes, I2).
    const holed = group({ deltas: [{ from: 8, to: 10, at: 0, key: "d10", bytes: 1, sha256: "x" }], older: [] });
    // Below the snapshot: the snapshot, and no delta past its own hole (it stops at 6).
    expect(decide(read(head(L, holed), false), held(L, 5), "g")).toMatchObject({ kind: "apply", snapshot: { seq: 6 }, from: 6, deltas: [], to: 6 });
    // At or above it: nothing (the snapshot would move the copy back), from R2 or a cache alike.
    for (const uncached of [false, true]) {
      expect(decide(read(head(L, holed), uncached), held(L, 6), "g")).toEqual({ kind: "wait" });
      expect(decide(read(head(L, holed), uncached), held(L, 7), "g")).toEqual({ kind: "wait" });
    }
  });
  it("whatever the head's source (R2 or a cache), a plan never moves a copy back within its lineage, nor skips a seq", () => {
    // Every combination of a mark, a head of the same lineage (its version, base, retention, the deltas it lists, with
    // holes) and both sources: a delta plan chains from the mark without a gap; a snapshot is above the mark.
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let i = 0; i < 4000; i++) {
      const seq = 1 + rnd(20);
      const base = rnd(seq + 1);
      const retainFrom = rnd(base + 1);
      const cuts = [...new Set([retainFrom, base, seq, ...Array.from({ length: rnd(4) }, () => retainFrom + rnd(seq - retainFrom + 1))])].sort((a, b) => a - b);
      const all = cuts.slice(1).map((to, k) => ({ from: cuts[k]!, to, at: 0, key: `d${to}`, bytes: 1, sha256: "x" }));
      const listed = all.filter(() => rnd(5) > 0);
      const e = group({ seq, base, retainFrom, snap: { seq: base, rows: 1, chunks: [] }, deltas: listed.filter((d) => d.from >= base), older: listed.filter((d) => d.from < base) });
      const mark = rnd(seq + 5);
      for (const uncached of [false, true]) {
        const plan: PullPlan = decide(read(head(L, e), uncached), held(L, mark), "g");
        if (plan.kind !== "apply") continue;
        if (plan.snapshot) {
          expect(plan.snapshot.seq, `snapshot ${plan.snapshot.seq} over mark ${mark}`).toBeGreaterThan(mark);
        } else {
          expect(plan.from).toBe(mark);
          let cur = mark;
          for (const d of plan.deltas) {
            expect(d.from, `a skip: ${cur} → a delta from ${d.from}`).toBeLessThanOrEqual(cur);
            cur = Math.max(cur, d.to);
          }
          expect(cur).toBe(plan.to);
        }
        expect(plan.to).toBeGreaterThanOrEqual(mark);
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------ one isolate's reads

/** An in-memory R2 as one isolate reads it: GETs counted per key; a key in `hang` never answers. */
function fakeR2() {
  const r = { objects: new Map<string, string | Uint8Array>(), gets: new Map<string, number>(), hang: new Set<string>() };
  const bytes = (v: string | Uint8Array) => (typeof v === "string" ? new TextEncoder().encode(v) : v);
  const bucket: ReplicaBucket = {
    get: (k) => {
      r.gets.set(k, (r.gets.get(k) ?? 0) + 1);
      if (r.hang.has(k)) return new Promise(() => {});
      const v = r.objects.get(k);
      if (v === undefined) return Promise.resolve(null);
      return Promise.resolve({ etag: "e", text: async () => new TextDecoder().decode(bytes(v)), arrayBuffer: async () => bytes(v).slice().buffer as ArrayBuffer });
    },
    head: async () => null,
    put: async () => null,
    delete: async () => {},
  };
  return { r, bucket, gets: (k: string) => r.gets.get(k) ?? 0 };
}
/** A head of one lineage whose groups each hold a snapshot (no deltas), as the publisher writes it. */
async function snapshotHead(tl: [number, string], groups: Record<string, { seq: number; key: string; rows: ObjectLine[] }>) {
  const out: Head = { v: 1, tl, seq: 0, at: 0, put: "p", layout: "pull", groups: {} };
  const objects = new Map<string, Uint8Array>();
  for (const [g, s] of Object.entries(groups)) {
    const { body, sha256 } = await encodeObject(s.rows.map(encodeLine).join("\n"));
    objects.set(s.key, body);
    out.seq = Math.max(out.seq, s.seq);
    out.groups[g] = { set: g, kinds: ["org"], seq: s.seq, base: s.seq, snap: { seq: s.seq, rows: s.rows.length, chunks: [{ key: s.key, bytes: body.length, sha256 }] }, deltas: [], retainFrom: s.seq, older: [] };
  }
  return { head: out, objects };
}
/** A target with no copy (its pull row absent), whose applier calls go to `apply`. */
function bareTarget(heads: HeadSource, g: string, clock: () => number, apply: (p: ReplicaPull) => Promise<PullApplyOutcome>, o: { waitMs?: number } = {}) {
  const t = { settled: 0, reports: [] as unknown[] };
  const puller = new Puller({
    heads: () => heads,
    db: { exec: () => ({ rows: [] }) } as unknown as Pick<SqlDriver, "exec">,
    group: { g, set: g, kinds: ["org"], tables: ["rates"] } as unknown as ReplicatedGroup,
    apply,
    keepAlive: () => {},
    settled: () => void t.settled++,
    report: (e) => void t.reports.push(e),
    now: clock,
    waitMs: o.waitMs ?? 10_000,
  });
  return Object.assign(t, { puller });
}
const applied = async (): Promise<PullApplyOutcome> => ({ ok: true, value: { seq: 0, applied: 1, skipped: 0 } });

describe("one isolate's reads (review A)", () => {
  it("A1: only an R2 read made during the check is uncached: a memo hit from an earlier read re-reads a lower gen first", async () => {
    // The reviewer's probe: this isolate read gen 3 from R2; global:main restored, gen 4 published; a target already on
    // gen 4 (switched in another isolate, then re-created here) checks 1 s later. The memo's gen 3 must not move it back.
    const { r, bucket, gets } = fakeR2();
    const h = (tl: [number, string]) => JSON.stringify(head(tl, group({ seq: 6, base: 6, retainFrom: 6, deltas: [], older: [] })));
    r.objects.set(HEAD_KEY, h([3, "old"]));
    let now = 1_000_000;
    const clock = () => now;
    const src = new HeadSource(bucket);
    expect(await src.read(clock, HEAD_TTL_MS, now)).toMatchObject({ readAt: 1_000_000, uncached: true });
    r.objects.set(HEAD_KEY, h([4, "new"]));
    now += 1_000;
    const t0 = now;
    const memo = await src.read(clock, HEAD_TTL_MS, t0);
    expect(memo).toMatchObject({ readAt: 1_000_000, uncached: false });
    expect(gets(HEAD_KEY)).toBe(1);
    expect(decide(memo, held([4, "new"], 6), "g")).toEqual({ kind: "reread" });
    // The re-read goes to R2 (the memo is from before this check) and is adopted: the target is current.
    const fresh = await src.read(clock, HEAD_TTL_MS, t0, true);
    expect(fresh).toMatchObject({ readAt: t0, uncached: true });
    expect(gets(HEAD_KEY)).toBe(2);
    expect(decide(fresh, held([4, "new"], 6), "g")).toEqual({ kind: "current" });
    // A Cache API hit is never uncached either, even one filled during this check by another isolate.
    const { c, layer } = colo();
    c.head = { text: h([3, "old"]), readAt: t0 + 10 };
    now = t0 + 20;
    const viaCache = await new HeadSource(bucket, layer).read(clock, HEAD_TTL_MS, t0);
    expect(viaCache).toMatchObject({ readAt: t0 + 10, uncached: false });
    expect(decide(viaCache, held([4, "new"], 6), "g")).toEqual({ kind: "reread" });
  });

  it("A2: a head GET that never answers times out: the shared read is freed, the checks back off, the alarm stays armed", async () => {
    // The reviewer's probe: one hung GET used to freeze every check of every target in the isolate, forever.
    const { r, bucket, gets } = fakeR2();
    r.hang.add(HEAD_KEY);
    let now = 1_000_000;
    const clock = () => now;
    const src = new HeadSource(bucket, null, { head: 5, object: 5 });
    const a = bareTarget(src, "g", clock, applied);
    const b = bareTarget(src, "g", clock, applied);
    // Both join the one read; it times out; both fail into backoff (1 s), re-armed by `settled`.
    await Promise.all([a.puller.check(), b.puller.check()]);
    expect(gets(HEAD_KEY)).toBe(1);
    expect([a.puller.stats.failures, b.puller.stats.failures]).toEqual([1, 1]);
    expect([a.settled, b.settled]).toEqual([1, 1]);
    expect(a.puller.alarmAt(true)).toBe(now + 1_000);
    expect(String(a.reports[0])).toMatch(/the head's GET timed out after 5 ms/);
    // Within the isolate's backoff: no GET, still a failure.
    await b.puller.check();
    expect(gets(HEAD_KEY)).toBe(1);
    // R2 answers again: one GET after the backoff, shared by both targets.
    r.hang.delete(HEAD_KEY);
    now += 1_000;
    await Promise.all([a.puller.check(), b.puller.check()]);
    expect(gets(HEAD_KEY)).toBe(2);
    expect([a.puller.stats.failures, b.puller.stats.failures]).toEqual([1, 2]);
    expect(a.puller.checkedAt).toBe(now);
    expect(a.puller.alarmAt(true)).toBe(now + STALENESS_MS);
  });

  it("a head GET slower than headTtl: the check takes the read it made (one GET), still the check's own uncached read", async () => {
    // Gitar on #362: `readAt` is stamped before the GET, so a GET taking ≥ headTtl lands already older than headTtl;
    // the read must not loop on back-to-back GETs. Each GET here moves the clock 4 s (> HEAD_TTL_MS) before answering.
    const { r, bucket, gets } = fakeR2();
    r.objects.set(HEAD_KEY, JSON.stringify(head([1, "a"], group({ seq: 6, base: 6, retainFrom: 6, deltas: [], older: [] }))));
    let now = 1_000_000;
    const clock = () => now;
    const slow: ReplicaBucket = { ...bucket, get: async (k) => ((now += 4_000), bucket.get(k)) };
    const src = new HeadSource(slow);
    const t0 = now;
    expect(await src.read(clock, HEAD_TTL_MS, t0)).toMatchObject({ readAt: t0, uncached: true });
    expect(gets(HEAD_KEY)).toBe(1);
    // A re-read in the same check (fresh): the read this check made already is one, 4 s old or not: no GET.
    expect(await src.read(clock, HEAD_TTL_MS, t0, true)).toMatchObject({ readAt: t0, uncached: true });
    expect(gets(HEAD_KEY)).toBe(1);
    // A check joining a slow read begun before it: takes it (a cached read, not uncached), no GET of its own; with
    // `fresh` it makes exactly one of its own.
    const first = src.read(clock, HEAD_TTL_MS, now);
    const late = now + 1;
    const [a, b] = await Promise.all([first, src.read(clock, HEAD_TTL_MS, late)]);
    expect([a.uncached, b.uncached, b.readAt]).toEqual([true, false, a.readAt]);
    expect(gets(HEAD_KEY)).toBe(2);
    const c0 = now + 1;
    const joined = src.read(clock, HEAD_TTL_MS, now);
    const own = await src.read(clock, HEAD_TTL_MS, c0, true);
    await joined;
    expect(own).toMatchObject({ uncached: true });
    expect(own.readAt).toBeGreaterThanOrEqual(c0);
    expect(gets(HEAD_KEY)).toBe(4);
    // A Puller's check over the slow bucket (a group the head does not carry: it waits): one GET, then it completes.
    const t = bareTarget(src, "other", clock, applied);
    const before = gets(HEAD_KEY);
    now += 10_000;
    await t.puller.check();
    expect(gets(HEAD_KEY) - before).toBe(1);
    expect(t.puller.stats).toMatchObject({ checks: 1, failures: 0 });
  });

  it("A2: an object GET that never answers times out: the check fails, the next one GETs it again", async () => {
    const { r, bucket, gets } = fakeR2();
    const { head: h, objects } = await snapshotHead([1, "x"], { g: { seq: 4, key: "snap/g", rows: [{ t: "rates", id: "a", op: "upsert", doc: { rate: 1 } }] } });
    r.objects.set(HEAD_KEY, JSON.stringify(h));
    for (const [k, v] of objects) r.objects.set(k, v);
    r.hang.add("snap/g");
    let now = 1_000_000;
    const clock = () => now;
    const src = new HeadSource(bucket, null, { head: 5, object: 5 });
    const pulls: ReplicaPull[] = [];
    const t = bareTarget(src, "g", clock, async (p) => (pulls.push(p), applied()));
    await t.puller.check();
    expect([gets(HEAD_KEY), gets("snap/g"), t.puller.stats.failures, pulls.length]).toEqual([1, 1, 1, 0]);
    expect(String(t.reports[0])).toMatch(/the GET of snap\/g timed out after 5 ms/);
    expect(t.puller.alarmAt(true)).toBe(now + 1_000);
    r.hang.delete("snap/g");
    now += 1_000;
    await t.puller.check();
    expect([gets("snap/g"), t.puller.stats.failures, pulls.length]).toEqual([2, 1, 1]);
    expect(pulls[0]!.snapshot?.rows).toEqual([{ table: "rates", id: "a", doc: { rate: 1 } }]);
  });

  it("A3: switches to one snapshot run together on one fetch; a switch to another waits for them (one decoded snapshot)", async () => {
    const { r, bucket, gets } = fakeR2();
    const row = (id: string): ObjectLine => ({ t: "rates", id, op: "upsert", doc: { id } });
    const { head: h, objects } = await snapshotHead([1, "x"], { g1: { seq: 4, key: "snap/g1", rows: [row("a"), row("b")] }, g2: { seq: 7, key: "snap/g2", rows: [row("c")] } });
    r.objects.set(HEAD_KEY, JSON.stringify(h));
    for (const [k, v] of objects) r.objects.set(k, v);
    const clock = () => 1_000_000;
    const src = new HeadSource(bucket);
    const log: string[] = [];
    // Each applier call announces itself (`entered`) and waits for its gate: the test steps the switches by promises.
    const entered = new Map<string, () => void>();
    const gate = new Map<string, () => void>();
    const enteredBy = (name: string) => new Promise<void>((res) => entered.set(name, res));
    const target = (name: string, g: string) =>
      bareTarget(src, g, clock, async (p) => {
        log.push(`${name} apply ${p.snapshot!.seq} (g1 GETs ${gets("snap/g1")}, g2 GETs ${gets("snap/g2")})`);
        const open = new Promise<void>((res) => gate.set(name, res));
        entered.get(name)!();
        await open;
        log.push(`${name} done`);
        return applied();
      });
    const [a, b, c] = [target("a", "g1"), target("b", "g1"), target("c", "g2")];
    const [aIn, bIn, cIn] = [enteredBy("a"), enteredBy("b"), enteredBy("c")];
    const [ra, rb, rc] = [a.puller.check(), b.puller.check(), c.puller.check()];
    await Promise.all([aIn, bIn]);
    // a and b switch together on one GET of g1's chunk; c (g2) has not fetched anything yet.
    expect(log).toEqual(["a apply 4 (g1 GETs 1, g2 GETs 0)", "b apply 4 (g1 GETs 1, g2 GETs 0)"]);
    expect(src.maxSwitching).toBe(2);
    gate.get("a")!();
    await ra;
    expect(gets("snap/g2")).toBe(0); // b still holds the window: c cannot start before it ends
    gate.get("b")!();
    await rb;
    await cIn;
    gate.get("c")!();
    await rc;
    expect(log).toEqual(["a apply 4 (g1 GETs 1, g2 GETs 0)", "b apply 4 (g1 GETs 1, g2 GETs 0)", "a done", "b done", "c apply 7 (g1 GETs 1, g2 GETs 1)", "c done"]);
    expect([gets(HEAD_KEY), gets("snap/g1"), gets("snap/g2")]).toEqual([1, 1, 1]);
    expect([a, b, c].map((t) => t.puller.stats.switches)).toEqual([1, 1, 1]);
    // Objects are shared per key in flight outside a switch too: two reads at once, one GET.
    const ref = h.groups.g2!.snap.chunks[0]!;
    const [x, y] = await Promise.all([src.object(ref), src.object(ref)]);
    expect(x).toBe(y);
    expect(gets("snap/g2")).toBe(2);
  });
});

describe("what an object of the isolate began and never ended (it was reset, §6.5)", () => {
  // Fake timers: nothing here waits for the clock, nor is bounded by it. `gone` is a target whose object is reset as soon
  // as its GET is out: no answer reaches it, and none of its timers fires.
  const realTimeout = setTimeout;
  /** Lets the real asynchronous work (inflating, hashing) end. */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => realTimeout(r, 0));
  };
  const until = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise<void>((r) => realTimeout(r, 1));
    expect(done(), what).toBe(true);
  };
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  };
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
  afterEach(() => void vi.useRealTimers());

  const S = 1_000;
  /** Two groups with a snapshot each, over a bucket where the next GETs of a key can be held. */
  async function world2(cache: HeadCacheLayer | null = null) {
    const { r, bucket, gets } = fakeR2();
    const row = (id: string): ObjectLine => ({ t: "rates", id, op: "upsert", doc: { id } });
    const { head: h, objects } = await snapshotHead([1, "x"], { g1: { seq: 4, key: "snap/g1", rows: [row("a")] }, g2: { seq: 7, key: "snap/g2", rows: [row("c")] } });
    r.objects.set(HEAD_KEY, JSON.stringify(h));
    for (const [k, v] of objects) r.objects.set(k, v);
    const held: Array<{ key: string; p: Promise<void> }> = [];
    /** Holds the next GET of `key` until the function it gives is called. */
    const hold = (key: string) => {
      let open!: () => void;
      held.push({ key, p: new Promise<void>((res) => (open = res)) });
      return open;
    };
    const src = new HeadSource(
      {
        ...bucket,
        get: async (k) => {
          const o = await bucket.get(k);
          const i = held.findIndex((x) => x.key === k);
          if (i >= 0) await held.splice(i, 1)[0]!.p;
          return o;
        },
      },
      cache,
    );
    const clock = () => Date.now();
    /** Runs `begin`, whose timers never fire, until `out` says that its GET is out. */
    const gone = async <T>(begin: () => Promise<T>, out: () => boolean): Promise<{ p: Promise<T> }> => {
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation((() => 0) as unknown as typeof setTimeout);
      const p = begin();
      p.catch(() => undefined);
      await until("the GET of the one that is gone", out);
      spy.mockRestore();
      return { p };
    };
    return { src, gets, hold, clock, gone, ref: h.groups.g1!.snap.chunks[0]! };
  }
  const never = () => new Promise<never>(() => undefined);

  it("a switch that waited for its lost read keeps the window while it reads: another snapshot waits for it", async () => {
    const w = await world2();
    w.hold("snap/g1");
    const [a, b, c] = [bareTarget(w.src, "g1", w.clock, never), bareTarget(w.src, "g1", w.clock, applied), bareTarget(w.src, "g2", w.clock, applied)];
    await w.gone(() => a.puller.check(), () => w.gets("snap/g1") === 1);
    // b joins a's read just after it began; c waits for the window.
    const answer = w.hold("snap/g1");
    const [rb, rc] = [b.puller.check(), c.puller.check()];
    await flush();
    await pass(41 * S);
    expect(w.gets("snap/g1")).toBe(2); // a's read was lost: b's own
    await pass(25 * S);
    expect(w.gets("snap/g2")).toBe(0);
    answer();
    await rb;
    // a never leaves the window: it lasts its bound from b's last step.
    await pass(42 * S);
    await rc;
    expect([w.gets("snap/g2"), b.puller.stats.switches, c.puller.stats.switches]).toEqual([1, 1, 1]);
  });

  it("a slow switch that moves on keeps the window longer than any one step may take", async () => {
    const w = await world2();
    const answer = w.hold("snap/g1");
    let done!: () => void;
    const applying = new Promise<void>((r) => (done = r));
    let entered = false;
    const a = bareTarget(w.src, "g1", w.clock, async () => ((entered = true), await applying, applied()));
    const c = bareTarget(w.src, "g2", w.clock, applied);
    const ra = a.puller.check();
    await until("a's GET", () => w.gets("snap/g1") === 1);
    const rc = c.puller.check();
    await pass(28 * S);
    answer();
    await until("a's apply", () => entered);
    await pass(28 * S);
    expect(w.gets("snap/g2")).toBe(0);
    done();
    await ra;
    await rc;
    expect(w.gets("snap/g2")).toBe(1);
  });

  it("a switch that lost its window by being slow does not end the window of the one after it", async () => {
    const w = await world2();
    const ends: Array<() => void> = [];
    const slow = () => new Promise<PullApplyOutcome>((r) => ends.push(() => void applied().then(r)));
    const [a, c, d] = [bareTarget(w.src, "g1", w.clock, slow), bareTarget(w.src, "g2", w.clock, slow), bareTarget(w.src, "g1", w.clock, applied)];
    const ra = a.puller.check();
    await until("a's apply", () => ends.length === 1);
    const rc = c.puller.check();
    await pass(43 * S);
    await until("c's apply, in a window of its own", () => ends.length === 2);
    ends[0]!();
    await ra;
    const rd = d.puller.check();
    await flush();
    expect(w.gets("snap/g1")).toBe(1); // d waits for c
    ends[1]!();
    await rc;
    await rd;
    expect([w.gets("snap/g1"), d.puller.stats.switches]).toEqual([2, 1]);
  });

  it("a window left behind goes at the next read of the head, with what it decoded", async () => {
    const w = await world2();
    let entered = false;
    const a = bareTarget(w.src, "g1", w.clock, () => ((entered = true), never()));
    await w.gone(() => a.puller.check(), () => entered);
    const window = () => (w.src as unknown as { window: object | null }).window;
    await w.src.read(w.clock, HEAD_TTL_MS, w.clock());
    expect(window()).not.toBeNull();
    await pass(43 * S);
    await w.src.read(w.clock, HEAD_TTL_MS, w.clock());
    expect(window()).toBeNull();
  });

  it.each(["the head", "an object"])("a read of %s that was taken for lost and ends after all leaves the read after it shared", async (what) => {
    const w = await world2();
    const key = what === "the head" ? HEAD_KEY : "snap/g1";
    const ask = (): Promise<unknown> => (what === "the head" ? w.src.read(w.clock, HEAD_TTL_MS, w.clock()) : w.src.object(w.ref));
    const [first, second] = [w.hold(key), w.hold(key)];
    const slow = await w.gone(ask, () => w.gets(key) === 1);
    await pass(42 * S);
    const own = ask();
    await pass(1);
    await until("the next read", () => w.gets(key) === 2);
    first();
    await slow.p;
    await flush();
    const joins = ask();
    await flush();
    expect(w.gets(key)).toBe(2);
    second();
    await Promise.all([own, joins]);
    expect(w.gets(key)).toBe(2);
  });

  it.each(["the head", "an object"])("a lost read of %s is made again once: those whose timers fire after the whole of it take it too", async (what) => {
    const w = await world2();
    const key = what === "the head" ? HEAD_KEY : "snap/g1";
    const ask = (): Promise<unknown> => (what === "the head" ? w.src.read(w.clock, HEAD_TTL_MS, w.clock()) : w.src.object(w.ref));
    w.hold(key);
    await w.gone(ask, () => w.gets(key) === 1);
    // Three wait for it, and their isolate is busy: their timers fire only when the test says so.
    const timers: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void) => timers.push(f)) as unknown as typeof setTimeout);
    const late = [ask(), ask(), ask()];
    spy.mockRestore();
    expect(timers.length).toBe(3);
    const quick = ask();
    await pass(what === "the head" ? 11 * S : 41 * S);
    const answer = await quick;
    expect(w.gets(key)).toBe(2);
    timers.forEach((f) => f());
    const said = await Promise.all(late);
    expect(w.gets(key)).toBe(2);
    // One decoded copy for all of them.
    if (what === "an object") expect(said.every((o) => o === answer)).toBe(true);
    else expect(said).toEqual(late.map(() => expect.objectContaining({ head: (answer as HeadRead).head })));
  });

  it("a lookup of the head in the colo's cache that never answers is a miss after its timeout", async () => {
    const layer: HeadCacheLayer = { getHead: never, putHead: async () => {}, getObject: async () => null, putObject: async () => {}, deleteObject: async () => {} };
    const w = await world2(layer);
    const read = w.src.read(w.clock, HEAD_TTL_MS, w.clock());
    await flush();
    expect(w.gets(HEAD_KEY)).toBe(0);
    await pass(5 * S);
    expect(await read).toMatchObject({ head: { seq: 7 }, uncached: true });
    expect(w.gets(HEAD_KEY)).toBe(1);
  });
});

describe("the pull as code, randomized (gotcha 11)", () => {
  it("memo, decision table and coalescing over two isolates and restores: a copy never moves to a lower gen nor holds a state the source never had", async () => {
    // The model checks the protocol; this checks the code: the real `HeadSource` memos (two isolates over one fake R2),
    // `decide` and `coalesceReplicaRows`, with a stand-in for the applier's pull variant (its re-validation included).
    // Targets move between isolates (an eviction re-creates one anywhere), so a memo from before a restore meets a
    // target already on the new lineage: the re-read rule (review A1) is what keeps it there.
    type Rows = Map<string, string>;
    let seed = 11;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let run = 0; run < 150; run++) {
      const { r, bucket } = fakeR2();
      let now = 1_000_000;
      const clock = () => now;
      const isolates = [new HeadSource(bucket), new HeadSource(bucket)];
      // The source: its lineage, seq and rows; every state it had, per lineage and seq; the objects' lines.
      let tl: [number, string] = [1, "l1"];
      let seq = 0;
      let rows: Rows = new Map();
      const had = new Map<string, Rows>();
      const at = (l: [number, string], s: number) => `${l[0]}/${l[1]}@${s}`;
      had.set(at(tl, 0), new Map());
      const lines = new Map<string, ObjectLine[]>();
      const snaps = new Map<string, Rows>();
      let snap = { seq: 0, key: "s1@0" };
      snaps.set(snap.key, new Map());
      let deltas: DeltaRef[] = [];
      const publish = () => {
        const g: HeadGroup = { set: "g", kinds: ["org"], seq, base: snap.seq, snap: { seq: snap.seq, rows: 0, chunks: [{ key: snap.key, bytes: 1, sha256: "x" }] }, deltas, retainFrom: snap.seq, older: [] };
        r.objects.set(HEAD_KEY, JSON.stringify({ v: 1, tl, seq, at: now, put: `p${now}`, layout: "pull", groups: { g } } satisfies Head));
      };
      publish();
      const targets = Array.from({ length: 3 }, () => ({ held: null as Held | null, rows: new Map() as Rows, maxGen: 0 }));
      const apply = (t: (typeof targets)[number], p: Extract<PullPlan, { kind: "apply" }>) => {
        const same = !!t.held && t.held.tl[0] === p.tl[0] && t.held.tl[1] === p.tl[1] && t.held.g === p.g;
        let mark = t.held?.seq ?? 0;
        let copy = t.rows;
        if (p.snapshot && !(same && mark >= p.snapshot.seq)) {
          copy = new Map(snaps.get(p.snapshot.chunks[0]!.key)!);
          mark = p.snapshot.seq;
        } else if (!same || mark < p.from) return; // stale: the next check starts over
        const all: ReplicaRow[] = p.deltas.flatMap((d) => lines.get(d.key)!.map((l) => ({ seq: l.s!, table: l.t, id: l.id, op: l.op, ...(l.doc ? { doc: l.doc } : {}) })));
        for (const x of coalesceReplicaRows(all, p.from)) {
          if (x.seq <= mark) continue;
          if (x.op === "delete") copy.delete(x.id as string);
          else copy.set(x.id as string, JSON.stringify(x.doc));
          mark = x.seq;
        }
        t.rows = copy;
        t.held = { tl: p.tl, g: p.g, seq: mark };
      };
      for (let step = 0; step < 70; step++) {
        const e = rnd(10);
        if (e <= 2) {
          // A write and its delta.
          seq++;
          const id = `r${rnd(4)}`;
          const line: ObjectLine = rnd(4) === 0 ? { s: seq, t: "rates", id, op: "delete" } : { s: seq, t: "rates", id, op: "upsert", doc: { v: seq } };
          if (line.op === "delete") rows.delete(id);
          else rows.set(id, JSON.stringify(line.doc));
          const key = `d${tl[0]}@${seq}`;
          lines.set(key, [line]);
          deltas = [...deltas, { from: seq - 1, to: seq, at: now, key, bytes: 1, sha256: "x" }];
          had.set(at(tl, seq), new Map(rows));
          if (rnd(2)) publish();
        } else if (e === 3) {
          // Compaction: a new snapshot at the version, older deltas gone.
          snap = { seq, key: `s${tl[0]}@${seq}` };
          snaps.set(snap.key, new Map(rows));
          deltas = [];
          publish();
        } else if (e === 4) {
          // global:main restored to an earlier state of this lineage: a new lineage of a higher gen, its own snapshot.
          const back = rnd(seq + 1);
          rows = new Map(had.get(at(tl, back))!);
          tl = [tl[0] + 1, `l${tl[0] + 1}`];
          seq = back;
          had.set(at(tl, seq), new Map(rows));
          snap = { seq, key: `s${tl[0]}@${seq}` };
          snaps.set(snap.key, new Map(rows));
          deltas = [];
          publish();
        } else if (e <= 6) {
          // Short moves (≤ 1.5 s, under `headTtl`): memos and restores overlap, the case review A1 is about.
          now += rnd(1_500);
        } else {
          // A check of a random target in a random isolate, as `Puller.runCheck` reads and decides.
          const t = targets[rnd(targets.length)]!;
          const iso = isolates[rnd(2)]!;
          const t0 = now;
          let read = await iso.read(clock, HEAD_TTL_MS, t0);
          let plan = decide(read, t.held, "g");
          if (plan.kind === "reread") {
            read = await iso.read(clock, HEAD_TTL_MS, t0, true);
            plan = decide(read, t.held, "g");
          }
          if (plan.kind === "apply") apply(t, plan);
          if (t.held) {
            const where = `run ${run} step ${step}: held ${JSON.stringify(t.held)}, source ${JSON.stringify(tl)}@${seq}`;
            expect(t.held.tl[0], `${where}: moved to a lower gen`).toBeGreaterThanOrEqual(t.maxGen);
            t.maxGen = t.held.tl[0];
            expect(had.has(at(t.held.tl, t.held.seq)), `${where}: a state the source never had`).toBe(true);
            expect(t.rows, where).toEqual(had.get(at(t.held.tl, t.held.seq)));
          }
        }
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------ the head's cache (D-r8)

/** A colo's Cache API entry as `HeadCacheLayer` sees it (in memory, shared by "isolates"), with its reads counted. */
function colo() {
  const c = { head: null as { text: string | null; readAt: number } | null, objects: new Map<string, ArrayBuffer>(), deleted: [] as string[], headGets: 0, objectGets: 0 };
  const layer: HeadCacheLayer = {
    getHead: async () => (c.headGets++, c.head),
    putHead: async (text, readAt) => void (c.head = { text, readAt }),
    getObject: async (k) => (c.objectGets++, c.objects.get(k) ?? null),
    putObject: async (k, b) => void c.objects.set(k, b),
    deleteObject: async (k) => void (c.deleted.push(k), c.objects.delete(k)),
  };
  return { c, layer };
}

describe("the head's cache layer (D-r8, R-r1)", () => {
  it("over caches.default: the read time travels with the entry, Expires is rounded up to the next second", async () => {
    const puts: Array<{ url: string; res: Response }> = [];
    const fake = { put: async (k: Request, res: Response) => void puts.push({ url: k.url, res }), match: async () => undefined } as unknown as Cache;
    await cacheApiLayer(fake, "scope-a").putHead('{"v":1}', 1_000_000_123, HEAD_TTL_MS);
    await cacheApiLayer(fake, "scope-a").putHead(null, 1_000_002_000, HEAD_TTL_MS);
    expect(puts[0]!.url).toBe("https://ember-replicas.invalid/scope-a/head.json");
    expect(replicasCacheKeys("a/b").object("rep/v1/d/1")).toBe("https://ember-replicas.invalid/a%2Fb/o/rep%2Fv1%2Fd%2F1");
    // 1,000,003,123 ms → the next whole second, never truncated (R-r1: truncation cost an extra GET in 3 of 30 rounds).
    expect(puts[0]!.res.headers.get("expires")).toBe(new Date(1_000_004_000).toUTCString());
    expect(puts[0]!.res.headers.get("x-ember-read-at")).toBe("1000000123");
    // Already on a second: kept.
    expect(puts[1]!.res.headers.get("expires")).toBe(new Date(1_000_005_000).toUTCString());
    // The real cache: a round trip, a head and "no head" apart, and scopes apart.
    const t = Date.now();
    const a = cacheApiLayer(caches.default, `pull-test-a-${t}`);
    const b = cacheApiLayer(caches.default, `pull-test-b-${t}`);
    await a.putHead('{"v":1}', t, HEAD_TTL_MS);
    expect(await a.getHead()).toEqual({ text: '{"v":1}', readAt: t });
    expect(await b.getHead()).toBeNull();
    await b.putHead(null, t, HEAD_TTL_MS);
    expect(await b.getHead()).toEqual({ text: null, readAt: t });
    await a.putObject("rep/v1/x", new TextEncoder().encode("abc").buffer as ArrayBuffer);
    expect(new TextDecoder().decode((await a.getObject("rep/v1/x"))!)).toBe("abc");
    expect(await b.getObject("rep/v1/x")).toBeNull();
    await a.deleteObject("rep/v1/x");
    expect(await a.getObject("rep/v1/x")).toBeNull();
  });

  it("another isolate of the colo reads the entry, by the fill's read time; the memo stays in front", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    const { c, layer } = colo();
    let now = 9_000_000;
    const clock = () => now;
    const one = new HeadSource(s.w.bucket, layer);
    const two = new HeadSource(s.w.bucket, layer);
    // Each read is a check of its own, begun now: only an R2 read made during it is `uncached` (review A1).
    const read = (h: HeadSource) => h.read(clock, HEAD_TTL_MS, now);
    const fill = await read(one);
    expect(fill).toMatchObject({ readAt: 9_000_000, uncached: true });
    expect(c.head?.readAt).toBe(9_000_000);
    expect(c.headGets).toBe(1); // the fill asked the colo first (empty)
    // Isolate one: its memo, the cache not asked again; a read of an earlier check, so not `uncached`.
    now += 2_000;
    expect(await read(one)).toMatchObject({ readAt: 9_000_000, uncached: false });
    expect(c.headGets).toBe(1);
    // Isolate two, 2.999 s after the fill's read: the entry, with the fill's read time (not the time of the match).
    now += 999;
    expect(await read(two)).toMatchObject({ readAt: 9_000_000, uncached: false });
    expect([one.gets, two.gets, two.cacheHits]).toEqual([1, 0, 1]);
    // 3 s after the fill's read the entry is too old, whatever `Expires` says: R2.
    now += 1;
    expect(await read(two)).toMatchObject({ readAt: 9_003_000, uncached: true });
    expect(two.gets).toBe(1);
    // An older entry written late by another isolate: the fresh memo is served, the cache not asked.
    c.head = { text: c.head!.text, readAt: 9_002_500 };
    const asked = c.headGets;
    now += 100;
    expect(await read(two)).toMatchObject({ readAt: 9_003_000, uncached: false });
    expect(c.headGets).toBe(asked);
    // Once the memo is headTtl old, that entry is older still: R2.
    now = 9_006_000;
    expect(await read(two)).toMatchObject({ readAt: 9_006_000, uncached: true });
    expect(two.gets).toBe(2);
  });

  it("a cached head below the target's copy never moves it back: it waits, keeps its rows and mark, counts no split", async () => {
    const { c, layer } = colo();
    const s = await scene({ cache: layer });
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    const older = s.head();
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    await s.check();
    await expectConverged(s);
    const rows = await s.inB(() => s.t.rows());
    const mark = await s.inB(() => s.t.held());
    // Another isolate of the colo put an older head of the same lineage, read "now" (within headTtl).
    s.coldIsolate();
    s.tick(STALENESS_MS);
    c.head = { text: JSON.stringify(older), readAt: s.now() };
    const calls = s.t.calls;
    await s.inB(() => s.t.puller.check());
    expect(s.heads.cacheHits).toBe(1);
    expect(s.t.calls).toBe(calls);
    expect(await s.inB(() => s.t.rows())).toEqual(rows);
    expect(await s.inB(() => s.t.held())).toEqual(mark);
    expect(s.t.puller.stats.splits).toBe(0);
    // The next check past headTtl reads R2 and finds the copy current.
    s.tick(STALENESS_MS);
    await s.inB(() => s.t.puller.check());
    expect(s.t.puller.stats.current).toBe(1);
    await expectConverged(s);
  });

  it("A9: a cached object failing its SHA-256 is deleted and read from R2 in the same check, never served again", async () => {
    const { c, layer } = colo();
    const s = await scene({ cache: layer });
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    const e = Object.values(s.head().groups).find((x) => x.kinds.includes("org"))!;
    const d = e.deltas.at(-1)!;
    // The colo's copy of the delta is corrupt; R2's is good.
    c.objects.set(d.key, new TextEncoder().encode("not gzip").buffer as ArrayBuffer);
    await s.check();
    expect(s.t.puller.stats.failures).toBe(0);
    await expectConverged(s);
    expect(c.deleted).toEqual([d.key]);
    // The entry now holds R2's bytes (put after they passed the check; the fake layer's put has no await, so it is
    // done when called), and serves the next reader.
    const good = s.w.bucket.objects.get(d.key)!.body;
    expect(new Uint8Array(c.objects.get(d.key)!)).toEqual(new Uint8Array(good));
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
    /** A push delivery (a delta or a resync page) through the same applier. */
    push: (args: { prev: number; rows: ReplicaRow[] } | { snapshot: { id: string; first?: boolean; rows: Array<{ table: string; id: string; doc: Record<string, unknown> }>; end?: { cut: number } } }) =>
      driver.transaction(() => engine.runMutation(APPLY, { source: SRC, ...args }).value) as { seq: number; applied: number; resync?: true },
    /** `restart`: false keeps the object instance (a restore under a running check). */
    restore(cp: Map<string, Array<Record<string, unknown>>>, restart = true) {
      driver.transaction(() => {
        for (const [name, rows] of cp) {
          driver.exec(`DELETE FROM "${name}"`);
          for (const r of rows) {
            const cols = Object.keys(r);
            driver.exec(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(cols.map((c) => r[c]) as Array<string | number | null>));
          }
        }
      });
      if (restart) t.restart();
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
async function scene(o: { kind?: string; before?: () => Promise<void>; cache?: HeadCacheLayer } = {}) {
  const A = box();
  const B = box();
  let clock = 5_000_000;
  let w!: World;
  let t!: Target;
  let heads!: HeadSource;
  await runInDurableObject(A, async (_i, st) => {
    w = await world(st.storage);
  });
  heads = new HeadSource(w.bucket, o.cache ?? null);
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
    coldIsolate: () => void (heads = new HeadSource(w.bucket, o.cache ?? null)),
    now: () => clock,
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
  s.pub = await s.inA(() => w.publisher());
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

  it("A5: deltas from above the mark (a gap: the copy moved back since the plan) are a stale plan; nothing applied", async () => {
    const s = await scene();
    const id = await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    const doc = (rate: number) => ({ _id: id, _creationTime: 1, base: "EUR", rate });
    const tl: [number, string] = [1, "x"];
    const g = s.t.g.g;
    await s.inB(() => s.t.apply({ tl, g, snapshot: { seq: 5, rows: [{ table: "rates", id, doc: doc(5) }] }, prev: 5, rows: [] }));
    // The plan was made from a mark of 7; the copy holds 5: rows 6 and 7 would be skipped.
    expect(await s.inB(() => s.t.apply({ tl, g, prev: 7, rows: [{ seq: 8, table: "rates", id, op: "upsert", doc: doc(8) }] }))).toMatchObject({ ok: true, value: { seq: 5, applied: 0, skipped: 1, stale: true } });
    expect([...(await s.inB(() => s.t.rows())).values()]).toEqual([stringify(doc(5))]);
    expect(await s.inB(() => s.t.held())).toEqual({ tl, g, seq: 5 });
    // From the mark itself: applied.
    expect(await s.inB(() => s.t.apply({ tl, g, prev: 5, rows: [{ seq: 8, table: "rates", id, op: "upsert", doc: doc(8) }] }))).toMatchObject({ ok: true, value: { seq: 8, applied: 1 } });
  });

  it("A4: a push delivery drops the pull row: a pull after a push resync page or delta loads the full copy", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    const usd = await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    await s.check();
    await expectConverged(s);
    const h = s.head();
    const top = h.groups[s.t.g.g]!.seq;
    // The reviewer's scenario: push sends a single-page resync carrying one row, cut at the head's version. Kept, the
    // pull row would make the next pull see a current copy of `h.tl` at `top`, and EUR would never come back.
    await s.inB(() => s.t.push({ snapshot: { id: "push-1", first: true, rows: [{ table: "rates", id: usd, doc: { _id: usd, _creationTime: 1, base: "USD", rate: 2 } }], end: { cut: top } } }));
    expect(await s.inB(() => s.t.rows())).toHaveProperty("size", 1);
    expect(await s.inB(() => s.t.held())).toBeNull();
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats.switches).toBe(2);
    // A push delta too.
    await s.inB(() => s.t.push({ prev: top, rows: [] }));
    expect(await s.inB(() => s.t.held())).toBeNull();
    await s.check();
    await expectConverged(s);
    expect(s.t.puller.stats.switches).toBe(3);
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
    s.pub = await s.inA(() => s.w.publisher());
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
    s.pub = await s.inA(() => s.w.publisher());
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

  it("A5 end to end: the copy restored lower under a running check (a gap at the apply): stale, then deltas from the real mark", async () => {
    let hook: (() => void) | null = null;
    const s = await scene({
      before: async () => {
        const h = hook;
        hook = null;
        h?.();
      },
    });
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const cp = await s.inB(() => s.t.checkpoint());
    const low = (await s.inB(() => s.t.held()))!.seq;
    await s.inA(() => s.w.put("rates", { base: "USD", rate: 2 }));
    await s.publish();
    await s.check();
    await s.inA(() => s.w.put("rates", { base: "SEK", rate: 3 }));
    await s.publish();
    // The plan chains from the current mark; just before its apply the copy goes back to `low` (same lineage).
    hook = () => s.t.restore(cp, false);
    const applied = s.t.puller.stats.applied;
    await s.check();
    expect(await s.inB(() => s.t.held())).toMatchObject({ seq: low });
    expect(s.t.puller.stats.applied).toBe(applied);
    expect(s.t.puller.checkedAt).toBeNull(); // the next request checks again
    expect(s.due()).toBe(true);
    await s.inB(() => s.t.puller.check());
    await expectConverged(s);
    expect(s.t.puller.stats).toMatchObject({ applied: applied + 2, switches: 1 });
  });

  it("the head lost: a new lineage, every target reloads a snapshot", async () => {
    const s = await scene();
    await s.inA(() => s.w.put("rates", { base: "EUR", rate: 1 }));
    await s.publish();
    await s.check();
    const tl = s.head().tl;
    s.w.bucket.objects.delete(HEAD_KEY);
    s.pub = await s.inA(() => s.w.publisher()); // the next boot finds no head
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
