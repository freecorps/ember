// The rows of `.due()` indexes in `convexTest` (#1093): delivered once the test's clock is at their time, by the two calls
// that wait for scheduled functions, and before a job that was due after them.
import { anyApi, type ApiFromModules, defineSchema, defineTable, dueArgs, internalMutationGeneric as internalMutation, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "../src/convex-test.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2030, 0, 1);
const schema = defineSchema({
  leases: defineTable({ name: v.string(), at: v.union(v.number(), v.null()) }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("m:expire")),
  log: defineTable({ what: v.string() }),
});
const m = {
  lease: mutation({ args: { name: v.string(), ms: v.number() }, handler: (ctx, { name, ms }) => void ctx.db.insert("leases", { name, at: Date.now() + ms }) }),
  later: mutation({ args: { what: v.string(), ms: v.number() }, handler: (ctx, { what, ms }) => void ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("m:note"), { what }) }),
  note: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what }) }),
  expire: internalMutation({
    args: dueArgs("leases"),
    handler: (ctx, { ids }) => {
      for (const id of ids) {
        const row = ctx.db.get(id as never) as unknown as { _id: never; name: string };
        if (row.name === "bad") throw new Error("no");
        ctx.db.insert("log", { what: `expired ${row.name}` });
        if (row.name === "again") ctx.db.insert("leases", { name: "again", at: 0 });
        if (row.name === "told") ctx.scheduler.runAfter(0, unsafeRef<"mutation">("m:note"), { what: "told" });
        ctx.db.delete(row._id);
      }
    },
  }),
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((r) => r.what) }),
};
const api = (anyApi as unknown as ApiFromModules<{ m: typeof m }>).m;
const start = () => convexTest(schema, { "ember/m.ts": m });

describe("convexTest and .due()", () => {
  beforeEach(() => void vi.useFakeTimers({ now: T0 }));
  afterEach(() => void vi.useRealTimers());

  it("delivers what is due at the test's clock, and leaves what is due later", async () => {
    using t = start();
    await t.mutation(api.lease, { name: "soon", ms: HOUR });
    await t.mutation(api.lease, { name: "late", ms: 30 * 24 * HOUR });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect([await t.query(api.log), Date.now()]).toEqual([[], T0]);
    vi.advanceTimersByTime(HOUR);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect([await t.query(api.log), Date.now()]).toEqual([["expired soon"], T0 + HOUR]);
    vi.setSystemTime(T0 + 30 * 24 * HOUR);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.log)).toEqual(["expired soon", "expired late"]);
  });

  it("a job finds the rows delivered that were due before it, and not those due after", async () => {
    using t = start();
    await t.mutation(api.later, { what: "job", ms: 2 * HOUR });
    await t.mutation(api.lease, { name: "before", ms: HOUR });
    await t.mutation(api.lease, { name: "with", ms: 2 * HOUR });
    vi.advanceTimersByTime(2 * HOUR);
    await t.finishInProgressScheduledFunctions();
    // (One turn takes every row that is due by then, as a shard's alarm that is late.)
    expect(await t.query(api.log)).toEqual(["expired before", "expired with", "job"]);
    await t.mutation(api.later, { what: "job 2", ms: HOUR });
    await t.mutation(api.lease, { name: "after", ms: HOUR + 1 });
    vi.advanceTimersByTime(2 * HOUR);
    await t.finishInProgressScheduledFunctions();
    expect((await t.query(api.log)).slice(3)).toEqual(["job 2", "expired after"]);
  });

  it("what a due handler schedules runs in the same call", async () => {
    using t = start();
    await t.mutation(api.lease, { name: "told", ms: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.log)).toEqual(["expired told", "told"]);
  });

  it("a handler that throws leaves its row to be tried again; one that has no end is an error", async () => {
    using t = start();
    await t.mutation(api.lease, { name: "bad", ms: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const { due } = await t.ember();
    expect(due.rows()).toMatchObject([{ state: "retry", attempts: 1, lastError: expect.stringContaining("no") }]);
    await t.mutation(api.lease, { name: "again", ms: 0 });
    await expect(t.finishAllScheduledFunctions(vi.runAllTimers)).rejects.toThrow("due batches at one time");
  });
});
