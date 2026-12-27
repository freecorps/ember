// Due indexes' SQL side (docs/design/due-indexes.md §3.1, §4.2, §5, §8.2; src/due-state.ts) over node:sqlite and the
// real engine's tables, in the storage formats the engine writes: the key range that says what is due, the minimum, the
// selection with bisection caps, charges and parking, leases and the write rules. The alarm turn around it is tested in
// workerd (packages/runtime/test/due-indexes.test.ts).
import { afterEach, describe, expect, test } from "vitest";
import {
  createEngine,
  defineSchema,
  defineTable,
  dueAt,
  dueBindingsOf,
  DueStore,
  dueKeys,
  unsafeRef,
  v,
  type DueBinding,
  type DuePolicy,
  type RowChange,
} from "../src/index.ts";
import { sameDueFields } from "../src/due-state.ts";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";
import { mutationGeneric } from "../src/functions.ts";

const ref = unsafeRef<"mutation">("t:due");
const schema = defineSchema({
  tables: {
    // Optional, nullable, NaN and infinities all in one field.
    ttl: defineTable({ at: v.optional(v.union(v.number(), v.null())), note: v.optional(v.string()) }).index("by_at", ["at"]).due("at", ref, { batch: 8 }),
    lease: defineTable({ state: v.string(), until: v.number(), n: v.number() })
      .index("by_state", ["state", "until", "n"])
      .due("until", ref, { where: { state: "leased" }, after: 10, maxAttempts: 2 }),
  },
});
const policy: DuePolicy = { backoff: (n) => 100 * 2 ** (n - 1), maxAttempts: 3 };

let driver: NodeSqliteDriver | undefined;
afterEach(() => {
  driver?.close();
  driver = undefined;
});

function open(compactFormat?: 2 | 3) {
  const db = (driver = createNodeSqliteDriver());
  type Db = { insert(t: string, d: unknown): string; patch(id: string, f: unknown): void; delete(id: string): void };
  let last: readonly RowChange[] = [];
  const functions = {
    t: {
      put: mutationGeneric({ args: { table: v.string(), docs: v.array(v.any()) }, handler: (ctx, a) => a.docs.map((d: unknown) => (ctx.db as unknown as Db).insert(a.table, d)) }),
      patch: mutationGeneric({ args: { id: v.string(), f: v.any() }, handler: (ctx, a) => void (ctx.db as unknown as Db).patch(a.id, a.f) }),
      del: mutationGeneric({ args: { id: v.string() }, handler: (ctx, a) => void (ctx.db as unknown as Db).delete(a.id) }),
    },
  };
  const engine = createEngine({ schema, functions, driver: db, ...(compactFormat ? { compactFormat } : {}) });
  engine.migrate();
  const run = (fn: string, args: unknown) => {
    const r = engine.runMutation(fn, args);
    last = r.changes;
    return r.value;
  };
  const [ttl, lease] = dueBindingsOf(schema.manifest) as [DueBinding, DueBinding];
  return {
    ttl,
    lease,
    store: new DueStore(db),
    put: (table: string, docs: unknown[]) => run("t:put", { table, docs }) as string[],
    patch: (id: string, f: unknown): RowChange => (run("t:patch", { id, f }), last[0]!),
    del: (id: string): RowChange => (run("t:del", { id }), last[0]!),
  };
}

describe("dueKeys and the minimum", () => {
  for (const format of [2, 3] as const) {
    test(`only a finite or -Infinity number at or before now is due (storage format ${format})`, () => {
      const { ttl, store, put } = open(format);
      const ids = put("ttl", [{}, { at: null }, { at: Number.NaN }, { at: Infinity }, { at: 100 }, { at: 100.5 }, { at: -Infinity }, { at: -0 }, { at: 99 }]);
      expect(store.select(ttl, 100, 100)).toEqual([ids[6], ids[7], ids[8], ids[4]]);
      expect(store.next(ttl)).toEqual({ at: -Infinity, head: ids[6], parked: 0 });
      expect(store.selectable(ttl, ids, 100)).toEqual([ids[4], ids[6], ids[7], ids[8]]);
      expect(store.hasTable()).toBe(false); // nothing failed: no `_ember_due`
    });
  }

  test("where, after, and an index field behind the due field", () => {
    const { lease, store, put } = open();
    const ids = put("lease", [{ state: "leased", until: 50, n: 2 }, { state: "leased", until: 50, n: 1 }, { state: "queued", until: 1, n: 0 }, { state: "leased", until: 51, n: 0 }]);
    expect(store.next(lease)).toMatchObject({ at: 60, head: ids[1] });
    expect(store.select(lease, 59, 10)).toEqual([]);
    expect(store.select(lease, 60, 10)).toEqual([ids[1], ids[0]]);
  });

  test("dueAt is a time at which the key range holds the row, whatever the rounding (10,000 random pairs)", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    for (let i = 0; i < 10_000; i++) {
      const value = (rnd() - 0.5) * 10 ** (rnd() * 14);
      const after = rnd() * 10 ** (rnd() * 12);
      const at = dueAt(value, after);
      expect(value <= at - after).toBe(true);
      expect(at).toBeLessThanOrEqual(value + after + Math.max(1e-3, Math.abs(value + after) * 1e-15));
    }
    expect(dueAt(5, 0)).toBe(5);
    expect(dueAt(-Infinity, 10)).toBe(-Infinity);
  });

  test("the upper bound includes the present and excludes what follows it", () => {
    const { ttl } = open();
    const k = dueKeys(ttl, 1000);
    expect(Buffer.compare(Buffer.from(k.lo), Buffer.from(k.hiNow))).toBeLessThan(0);
    expect(Buffer.compare(Buffer.from(k.hiNow), Buffer.from(k.hiAll))).toBeLessThan(0);
  });
});

describe("charges, parking, bisection", () => {
  test("left due: charged with the backoff, parked at maxAttempts, out of the minimum and the selection", () => {
    const { ttl, store, put } = open();
    const [a, b] = put("ttl", [{ at: 1 }, { at: 5000 }]);
    expect(store.postCheck(ttl, [a!], 10, 10, null, policy)).toMatchObject({ charged: [a], parked: [] });
    expect(store.next(ttl)).toEqual({ at: 110, head: a, parked: 0 });
    expect(store.select(ttl, 109, 8)).toEqual([]);
    expect(store.select(ttl, 110, 8)).toEqual([a]);
    store.postCheck(ttl, [a!], 110, 110, null, policy);
    expect(store.next(ttl)).toMatchObject({ at: 310 });
    expect(store.postCheck(ttl, [a!], 310, 310, null, policy)).toMatchObject({ parked: [a] });
    expect(store.next(ttl)).toEqual({ at: 5000, head: b, parked: 1 });
    expect(store.select(ttl, 9999, 8)).toEqual([b]);
    expect(store.counts(ttl)).toEqual({ retrying: 0, parked: 1, leased: 0 });
  });

  test("the post-check decides at its clock, not at the batch's now", () => {
    const { ttl, store, put } = open();
    const [a] = put("ttl", [{ at: 11 }]);
    expect(store.postCheck(ttl, [a!], 10, 10, null, policy).done).toEqual([a]);
    expect(store.postCheck(ttl, [a!], 10, 11, null, policy).charged).toEqual([a]);
  });

  test("a crash charge never parks a row by itself, whatever maxAttempts; the next one, or a row left due, does", () => {
    const { ttl, store, put } = open();
    const once: DueBinding = { ...ttl, maxAttempts: 1 };
    const [a, b] = put("ttl", [{ at: 1 }, { at: 1 }]);
    expect(store.charge(once, a!, 10, "crashed", policy, true)).toBe("retry");
    expect(store.entries(once).get(a!)).toMatchObject({ state: "retry", attempts: 1, crashes: 1, nextAt: 110 });
    expect(store.charge(once, a!, 110, "crashed", policy, true)).toBe("parked");
    // Without a crash, one charge parks at maxAttempts 1.
    expect(store.charge(once, b!, 10, "boom", policy)).toBe("parked");
    // The first crash after other charges reaches maxAttempts without parking.
    const [c] = put("ttl", [{ at: 1 }]);
    store.charge(ttl, c!, 10, "left due", policy);
    store.charge(ttl, c!, 10, "left due", policy);
    expect(store.charge(ttl, c!, 10, "crashed", policy, true)).toBe("retry");
    expect(store.charge(ttl, c!, 10, "left due", policy)).toBe("parked");
  });

  test("a crashed batch's caps come from the rows it was written with, not those writes left", () => {
    const { ttl, store, put } = open();
    const [a] = put("ttl", [{ at: 1 }]);
    store.halveCaps(ttl, [a!], 8, 10);
    expect(store.entries(ttl).get(a!)).toMatchObject({ state: "retry", attempts: 0, cap: 4 });
    store.halveCaps(ttl, [a!], 1, 10);
    expect(store.entries(ttl).get(a!)).toMatchObject({ cap: 4 });
  });

  test("a thrown batch halves its caps and charges nothing; a row joins a batch only within every member's cap", () => {
    const { ttl, store, put } = open();
    const ids = put("ttl", Array.from({ length: 8 }, (_, i) => ({ at: i })));
    expect(store.recordThrown(ttl, ids, 100, "boom", policy)).toBe("bisected");
    expect(store.select(ttl, 100, 8)).toEqual(ids.slice(0, 4));
    expect(store.recordThrown(ttl, ids.slice(0, 4), 100, "boom", policy)).toBe("bisected");
    expect(store.select(ttl, 100, 8)).toEqual(ids.slice(0, 2));
    expect([...store.entries(ttl).values()].every((e) => e.attempts === 0 && e.lastError === null)).toBe(true);
    store.recordThrown(ttl, ids.slice(0, 2), 100, "boom", policy);
    expect(store.select(ttl, 100, 8)).toEqual([ids[0]]);
    // Alone: charged, and the cap stays.
    expect(store.recordThrown(ttl, [ids[0]!], 100, "boom", policy)).toBe("retry");
    expect(store.entries(ttl).get(ids[0]!)).toMatchObject({ state: "retry", attempts: 1, nextAt: 200, cap: 1, lastError: "boom" });
    // A row without an entry joins, and the batch stays within every member's cap: ids[1] (1) is passed over, ids[2] (2) closes it.
    const [fresh] = put("ttl", [{ at: -1 }]);
    expect(store.select(ttl, 100, 8)).toEqual([fresh, ids[2]]);
  });

  test("cleanup drops the entries of rows gone or out of the binding, never a lease", () => {
    const { ttl, store, put, del, patch } = open();
    const [a, b, c, d] = put("ttl", [{ at: 1 }, { at: 1 }, { at: 1 }, { at: 1 }]);
    store.postCheck(ttl, [a!, b!, c!], 10, 10, null, policy);
    store.postCheck(ttl, [d!], 10, 10, "job", policy);
    del(a!);
    patch(b!, { at: null });
    patch(d!, { at: null });
    expect(store.cleanup(ttl)).toBe(2);
    expect([...store.entries(ttl).keys()].sort()).toEqual([c, d].sort());
  });
});

describe("the write rules and leases", () => {
  test("a change of the due or where fields, or a deletion, ends the entry; another field keeps it", () => {
    const { ttl, lease, store, put, patch, del } = open();
    const [a, b] = put("ttl", [{ at: 1 }, { at: 1 }]);
    const [l] = put("lease", [{ state: "leased", until: 1, n: 0 }]);
    store.postCheck(ttl, [a!, b!], 10, 10, null, policy);
    store.postCheck(lease, [l!], 20, 20, null, policy);
    expect(store.onWrite(ttl, patch(a!, { note: "x" }), true)).toEqual({ dueChanged: false, entryChanged: false });
    // A field behind the due field in the index is not one of them.
    expect(store.onWrite(lease, patch(l!, { n: 9 }), true)).toEqual({ dueChanged: false, entryChanged: false });
    expect(store.onWrite(lease, patch(l!, { state: "queued" }), true)).toEqual({ dueChanged: true, entryChanged: true });
    expect(store.onWrite(ttl, patch(a!, { at: 2 }), true)).toEqual({ dueChanged: true, entryChanged: true });
    expect(store.onWrite(ttl, del(b!), true)).toEqual({ dueChanged: true, entryChanged: true });
    expect(store.hasEntries(ttl) || store.hasEntries(lease)).toBe(false);
  });

  test("a due field is the same when its key is: `0` and `-0` are not, every NaN is", () => {
    const { ttl, store, put, patch } = open();
    const same = (x: unknown, y: unknown) => sameDueFields(ttl, { _id: "a", _creationTime: 1, at: x }, { _id: "a", _creationTime: 1, at: y });
    expect([same(0, -0), same(-0, 0), same(-0, -0), same(NaN, NaN), same(NaN, 0), same(null, undefined), same(null, null), same("1", 1)]).toEqual([false, false, true, true, false, false, true, false]);
    const [a] = put("ttl", [{ at: 0 }]);
    expect(store.onWrite(ttl, patch(a!, { at: -0 }), true).dueChanged).toBe(true);
  });

  test("the time after a write: none out of the binding, parked or leased; a retry entry's time if later", () => {
    const { ttl, lease, store, put, patch } = open();
    const [a] = put("ttl", [{ at: 1 }]);
    expect(store.timeAfterWrite(ttl, patch(a!, { at: 7 }), false)).toBe(7);
    expect(store.timeAfterWrite(ttl, patch(a!, { at: null }), false)).toBeNull();
    const change = patch(a!, { at: 3 });
    store.charge(ttl, a!, 10, "x", policy);
    expect(store.timeAfterWrite(ttl, change, true)).toBe(110);
    const [l] = put("lease", [{ state: "queued", until: 5, n: 0 }]);
    expect(store.timeAfterWrite(lease, patch(l!, { n: 1 }), false)).toBeNull();
    expect(store.timeAfterWrite(lease, patch(l!, { state: "leased" }), false)).toBe(15);
  });

  test("the rows due now are counted up to 10,000, without the held ones", () => {
    const { ttl, store, put } = open();
    const ids = [1, 2, 3].flatMap(() => put("ttl", Array.from({ length: 3_334 }, () => ({ at: 1 }))));
    expect(store.countDue(ttl, 0)).toBe(0);
    expect(store.countDue(ttl, 10)).toBe(10_000);
    expect(store.countDue(ttl, 10, 20_000)).toBe(10_002);
    store.charge(ttl, ids[0]!, 10, "left due", policy); // due again at 110
    store.postCheck(ttl, [ids[1]!], 10, 10, "job", policy);
    expect(store.countDue(ttl, 10, 20_000)).toBe(10_000);
    expect(store.countDue(ttl, 110, 20_000)).toBe(10_001);
  });

  test("a lease's end charges a row still due, drops one that is not, and starts over a rewritten one", () => {
    const { ttl, store, put, patch } = open();
    const [due, done, rewritten] = put("ttl", [{ at: 1 }, { at: 1 }, { at: 1 }]);
    const bindings = new Map([[ttl.key, ttl]]);
    const ids = [due!, done!, rewritten!];
    expect(store.postCheck(ttl, ids, 10, 10, "job-1", policy).leased).toEqual(ids);
    expect(store.next(ttl)).toEqual({ at: null, head: null, parked: 0 });
    store.onWrite(ttl, patch(done!, { at: null }), true);
    store.onWrite(ttl, patch(rewritten!, { at: 2 }), true);
    expect(store.counts(ttl).leased).toBe(3); // a write never ends a lease
    expect(store.release("another", bindings, 50, policy).size).toBe(0);
    expect([...store.release("job-1", bindings, 50, policy)]).toEqual([[ttl.key, []]]);
    expect(store.entries(ttl)).toEqual(new Map([[due, expect.objectContaining({ state: "retry", attempts: 1, nextAt: 150 })]]));
    expect(store.select(ttl, 50, 8)).toEqual([rewritten]);
  });

  test("a lease that ends while its index is being rebuilt stays as a retry; a rewritten one still starts over", () => {
    const { ttl, store, put, patch } = open();
    const [a, b] = put("ttl", [{ at: 1 }, { at: 1 }]);
    store.charge(ttl, a!, 1, "left due", policy);
    store.postCheck(ttl, [a!, b!], 10, 10, "job", policy);
    store.onWrite(ttl, patch(b!, { at: 2 }), true);
    store.release("job", new Map([[ttl.key, ttl]]), 50, policy, () => false);
    expect(store.entries(ttl)).toEqual(new Map([[a, expect.objectContaining({ state: "retry", attempts: 1, nextAt: 50, jobId: null })]]));
    expect(store.select(ttl, 50, 8).sort()).toEqual([a, b].sort());
  });

  test("dropUnmaintained drops retries and parked rows; a lease stays, and its end starts a new episode", () => {
    const { ttl, store, put } = open();
    const [a, b] = put("ttl", [{ at: 1 }, { at: 1 }]);
    expect(store.dropUnmaintained(5)).toBe(0); // no table yet
    store.charge(ttl, a!, 1, "left due", policy);
    store.postCheck(ttl, [b!], 10, 10, "job", policy);
    expect(store.leaseJobs()).toEqual(["job"]);
    expect(store.dropUnmaintained(20)).toBe(1);
    expect(store.entries(ttl)).toEqual(new Map([[b, expect.objectContaining({ state: "leased", attempts: 0, rewritten: true })]]));
    store.release("job", new Map([[ttl.key, ttl]]), 50, policy);
    expect(store.hasEntries(ttl)).toBe(false);
  });

  test("dropOthers removes the entries of bindings that are gone", () => {
    const { ttl, lease, store, put } = open();
    const [a] = put("ttl", [{ at: 1 }]);
    const [l] = put("lease", [{ state: "leased", until: 1, n: 0 }]);
    store.charge(ttl, a!, 10, "x", policy);
    store.charge(lease, l!, 10, "x", policy);
    expect(store.dropOthers(new Set([ttl.key]))).toBe(1);
    expect([store.hasEntries(ttl), store.hasEntries(lease)]).toEqual([true, false]);
  });
});
