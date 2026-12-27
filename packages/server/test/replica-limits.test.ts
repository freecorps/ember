// The replication applier's limits (#809): a replicated group arrives whole, in one transaction, so its own writes have
// no per-call counters (its source refuses commits above the group's cap); the triggers it runs keep the app's, per row.
import { describe, expect, test } from "vitest";
import {
  createEngine,
  defineSchema,
  defineTable,
  defineTriggers,
  defineTxnState,
  makeId,
  mutationGeneric,
  replicaApplyFunction,
  REPLICATED_SOURCE,
  v,
  type Limits,
  type ReplicaApplyArgs,
  type SchemaDefinition,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const schema = defineSchema({
  tables: {
    prices: defineTable({ sku: v.string(), region: v.string(), cents: v.number() }).index("by_sku", ["sku"]).index("by_region", ["region", "sku"]).index("by_cents", ["cents"]).replicated(),
    seen: defineTable({ sku: v.string() }).index("by_sku", ["sku"]),
  },
}) as unknown as SchemaDefinition;

type Db = { insert(t: string, d: Record<string, unknown>): string; query(t: string): { collect(): unknown[] } };
type Ctx = { txn: { get<S>(slot: unknown): S }; db: Db; meta: { getTransactionMetrics(): { documentsWritten: { used: number }; rowsWritten: { used: number; remaining: number } } } };
const loose = <F>(f: unknown) => f as F;

function shard(o: { limits?: Partial<Limits>; onPrice?: (ctx: Ctx, sku: string) => void; onSeen?: (ctx: Ctx, sku: string) => void } = {}) {
  const driver = createNodeSqliteDriver();
  const trigger = (fn: (ctx: Ctx, sku: string) => void) => (ctx: unknown, c: { newDoc?: { sku: string } | null }) => (c.newDoc ? fn(ctx as Ctx, c.newDoc.sku) : undefined);
  const engine = createEngine({
    schema,
    driver,
    now: () => 1000,
    shardName: () => "org:acme",
    ...(o.limits ? { limits: o.limits } : {}),
    functions: {
      "_ember:replicaApply": replicaApplyFunction(() => schema.manifest),
      "t:fill": mutationGeneric({ args: { n: v.number() }, handler: (ctx, a: { n: number }) => { for (let i = 0; i < a.n; i++) (ctx.db as unknown as Db).insert("seen", { sku: `s${i}` }); } }),
    },
    ...(o.onPrice || o.onSeen ? { triggers: loose(defineTriggers(loose({ ...(o.onPrice ? { prices: trigger(o.onPrice) } : {}), ...(o.onSeen ? { seen: trigger(o.onSeen) } : {}) }))) } : {}),
  });
  engine.migrate();
  const count = (table: string) => Number(driver.exec(`SELECT COUNT(*) AS n FROM "${table}"`).rows[0]!.n);
  return { engine, driver, count, apply: (args: ReplicaApplyArgs) => engine.runMutation("_ember:replicaApply", args) };
}

const ids = Array.from({ length: 20_000 }, (_, i) => makeId("prices", 1_700_000_000_000 + i, () => 0.5));
const row = (i: number, cents: number, pad = "") => ({ table: "prices", id: ids[i]!, doc: { _id: ids[i]!, _creationTime: 900, sku: `sku-${i}${pad}`, region: `r${i % 7}`, cents } });
const snapshot = (n: number, seq: number, cents = 1, pad = ""): ReplicaApplyArgs => ({
  source: REPLICATED_SOURCE,
  pull: { tl: [1, "a"], g: "g", prev: 0, snapshot: { seq, rows: Array.from({ length: n }, (_, i) => row(i, cents, pad)) }, rows: [] },
});

describe("the replication applier's limits (#809)", () => {
  test("a group of the cap's 20,000 rows and three indexes loads in one call, then a catch-up of every row, whatever the app's limits", () => {
    // The project's limits, lowered: they are about its own functions.
    const s = shard({ limits: { rowsWritten: 100, documentsRead: 100, rowsRead: 100, bytesRead: 1_000, bytesWritten: 1_000 } });
    const first = s.apply(snapshot(20_000, 5));
    expect(first.value).toMatchObject({ seq: 5, applied: 20_000 });
    expect(s.count("prices")).toBe(20_000);
    // What it wrote is still counted (metrics), against no limit.
    expect(first.usage).toMatchObject({ documentsWritten: 20_000, limits: { rowsWritten: Infinity, documentSize: 2 * 1024 * 1024 } });
    expect(first.usage!.rowsWritten).toBeGreaterThanOrEqual(20_000);
    // Deltas of every row over that copy.
    const rows = ids.map((_, i) => ({ ...row(i, 2), seq: 6 + i, op: "upsert" as const }));
    expect(s.apply({ source: REPLICATED_SOURCE, pull: { tl: [1, "a"], g: "g", prev: 5, rows } }).value).toMatchObject({ applied: 20_000 });
    expect(Number(s.driver.exec(`SELECT SUM("cents") AS n FROM "prices"`).rows[0]!.n)).toBe(40_000);
    // The app's own mutations keep them.
    expect(() => s.engine.runMutation("t:fill", { n: 200 })).toThrow(expect.objectContaining({ code: expect.stringMatching(/^TooMany/) }));
    expect(s.count("seen")).toBe(0);
  });

  test("a switch over an older copy writes, replaces and deletes; one refused row leaves the older copy whole", () => {
    const s = shard();
    s.apply(snapshot(6_000, 5));
    const bad = snapshot(5_000, 9, 3) as Extract<ReplicaApplyArgs, { pull: unknown }>;
    bad.pull.tl = [2, "b"];
    const last = bad.pull.snapshot!.rows[4_999]!;
    const good = last.doc;
    last.doc = { ...good, cents: "many" };
    expect(() => s.apply(bad)).toThrow(expect.objectContaining({ code: "ValidationError" }));
    // The size of one document stays a limit.
    last.doc = { ...good, sku: "x".repeat(3 * 1024 * 1024) };
    expect(() => s.apply(bad)).toThrow(expect.objectContaining({ code: "DocumentTooLarge" }));
    expect(s.count("prices")).toBe(6_000);
    expect(Number(s.driver.exec(`SELECT SUM("cents") AS n FROM "prices"`).rows[0]!.n)).toBe(6_000);
    last.doc = good;
    expect(s.apply(bad).value).toMatchObject({ seq: 9, applied: 6_000 });
    expect(s.count("prices")).toBe(5_000);
    expect(Number(s.driver.exec(`SELECT SUM("cents") AS n FROM "prices"`).rows[0]!.n)).toBe(15_000);
  });

  test("a trigger has the app's limits, for each row copied: a small one runs for the whole group", () => {
    const left: number[] = [];
    const s = shard({
      limits: { rowsWritten: 50, triggerRuns: 5 },
      onPrice: (ctx, sku) => {
        ctx.db.insert("seen", { sku });
        left.push(ctx.meta.getTransactionMetrics().rowsWritten.remaining);
      },
    });
    const r = s.apply(snapshot(3_000, 5));
    expect(s.count("seen")).toBe(3_000);
    // Each run saw the same budget, and what all of them wrote is in the call's usage.
    expect(new Set(left.slice(1)).size).toBe(1);
    expect(left[1]!).toBeGreaterThan(0);
    expect(left[1]!).toBeLessThan(50);
    expect(r.usage!.documentsWritten).toBe(6_000);
  });

  test("a trigger that writes past the app's limits, or keeps firing itself, is refused and nothing of the switch stays", () => {
    const greedy = shard({ limits: { rowsWritten: 50 }, onPrice: (ctx, sku) => { for (let i = 0; i < 100; i++) ctx.db.insert("seen", { sku }); } });
    expect(() => greedy.apply(snapshot(3, 5))).toThrow(expect.objectContaining({ code: "TooManyWrites", message: expect.stringContaining("limit 50") }));
    const loop = shard({ onPrice: (ctx, sku) => void ctx.db.insert("seen", { sku }), onSeen: (ctx, sku) => void ctx.db.insert("seen", { sku }), limits: { triggerRuns: 20 } });
    expect(() => loop.apply(snapshot(3, 5))).toThrow(expect.objectContaining({ code: "TriggerLoop", message: expect.stringContaining("limit 20") }));
    for (const s of [greedy, loop]) expect([s.count("prices"), s.count("seen")]).toEqual([0, 0]);
  });

  describe("a transaction state that triggers fill (defineTxnState)", () => {
    /** One row of `seen` per copied row, written by the flush; `sizes`: of each flush, and `there`: the rows of the copy it saw. */
    const batched = (limits?: Partial<Limits>, keep = false) => {
      const sizes: number[] = [];
      const there: number[] = [];
      const skus = defineTxnState("skus", {
        create: () => [] as string[],
        keep,
        flush: (ctx, all) => {
          sizes.push(all.length);
          there.push(s.count("prices"));
          for (const sku of all) (ctx as unknown as Ctx).db.insert("seen", { sku });
        },
      });
      const s = shard({ ...(limits ? { limits } : {}), onPrice: (ctx, sku) => void ctx.txn.get<string[]>(skus).push(sku) });
      return { ...s, sizes, there };
    };

    test("a group at the cap: flushed every 200 rows, each time on the app's whole budget, in one transaction", () => {
      const s = batched({ rowsWritten: 1_000, triggerRuns: 250 });
      expect(s.apply(snapshot(20_000, 5)).value).toMatchObject({ applied: 20_000 });
      expect(s.count("seen")).toBe(20_000);
      expect(s.sizes).toEqual(Array.from({ length: 100 }, () => 200));
      // As with push's pages: a flush sees the rows up to its own, and not the rest.
      expect(s.there).toEqual(Array.from({ length: 100 }, (_, i) => 200 * (i + 1)));
    });

    // (With `keep` too: the value ends with each flush, or the rows after the first 200 would never be written out.)
    test.each([false, true])("the last rows are flushed too, and rows deleted by a switch or a delta count (keep: %s)", (keep) => {
      const s = batched(undefined, keep);
      s.apply(snapshot(450, 5));
      expect(s.sizes).toEqual([200, 200, 50]);
      const fewer = snapshot(100, 9, 2) as Extract<ReplicaApplyArgs, { pull: unknown }>;
      fewer.pull.tl = [2, "b"];
      s.sizes.length = 0;
      s.there.length = 0;
      s.apply(fewer);
      // 100 replaced, then 350 deleted: the flush after the first 100 of them has the 100 rows that were replaced.
      expect(s.sizes).toEqual([100]);
      expect(s.there).toEqual([350]);
      expect(s.count("prices")).toBe(100);
    });

    test("a flush past the app's limits fails the whole switch", () => {
      const s = batched({ rowsWritten: 150 });
      expect(() => s.apply(snapshot(450, 5))).toThrow(expect.objectContaining({ code: "TooManyWrites" }));
      expect([s.count("prices"), s.count("seen")]).toEqual([0, 0]);
    });
  });

  test("a trigger's ctx kept past the call is refused, as the applier's own", () => {
    let kept: Ctx | undefined;
    const s = shard({ onPrice: (ctx) => void (kept = ctx) });
    s.apply(snapshot(1, 5));
    expect(() => kept!.db.insert("seen", { sku: "late" })).toThrow(expect.objectContaining({ code: "AsyncHandler" }));
    expect(s.count("seen")).toBe(0);
  });
});
