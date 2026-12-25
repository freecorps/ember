// Due indexes in the Node harness (docs/design/due-indexes.md §7.4): `advance`, `finishScheduled` and `t.due.run()` run
// the due turns of the test's shards over the runtime's own statements (`DueStore`). The alarm, crashes and the marker
// are the runtime's tests (packages/runtime/test/due-indexes.test.ts).
import { describe, expect, it, vi } from "vitest";
import { anyComponents as components, componentBuilders, defineApp, defineComponent, defineSchema, defineShard, defineTable, dueArgs, internalMutation, unsafeRef, v, type MutationCtx } from "@freecorps/ember-server";
import { harnessCatalog } from "../src/catalog-layout.ts";
import { emberTest, type EmberTest, type EmberTestOptions } from "../src/index.ts";

type Row = Record<string, unknown> & { _id: string };
type Ctx = {
  db: { insert(t: string, d: Record<string, unknown>): string; get(id: string): Row | null; patch(id: string, f: Record<string, unknown>): void; delete(id: string): void; query(t: string): { collect(): Row[] } };
  scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string; cancel(id: string): boolean };
};
const T0 = 1_700_000_000_000;
const ref = (name: string) => unsafeRef<"mutation">(name);

const schema = defineSchema({
  shards: { room: defineShard({ key: v.string() }) },
  tables: {
    sessions: defineTable({ expiresAt: v.union(v.number(), v.null()), note: v.optional(v.string()) }).index("by_expiresAt", ["expiresAt"]).due("expiresAt", ref("t:sessions"), { batch: 4 }),
    slow: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", ref("t:slow"), { after: 1_000, coalesceMs: 500 }),
    log: defineTable({ what: v.string() }),
  },
});

/** A harness whose `sessions` handler is `on` (default: deletes its rows), with every delivery in `calls`. */
function harness(on: (ctx: Ctx, ids: string[], now: number) => unknown = (ctx, ids) => ids.forEach((id) => ctx.db.delete(id)), options: Partial<EmberTestOptions> = {}) {
  const calls: Array<{ fn: string; ids: string[]; at: number }> = [];
  const handler = (table: string, run: (ctx: Ctx, ids: string[], now: number) => unknown) =>
    internalMutation({
      args: dueArgs(table),
      handler: (ctx, a) => {
        const ids = [...a.ids] as string[];
        calls.push({ fn: table, ids, at: a.now - T0 });
        return (run(ctx as unknown as Ctx, ids, a.now) ?? null) as null;
      },
    });
  const modules = {
    t: {
      sessions: handler("sessions", on),
      slow: handler("slow", (ctx, ids) => ids.forEach((id) => ctx.db.delete(id))),
      job: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what }) }),
      free: internalMutation({ args: { id: v.string() }, handler: (ctx, { id }) => (ctx as unknown as Ctx).db.patch(id, { expiresAt: null }) }),
      fails: internalMutation({ args: {}, handler: () => { throw new Error("no"); } }),
    },
  };
  const t = emberTest({ schema, modules, now: T0, ...options });
  return { t, calls, db: <R>(fn: (ctx: Ctx) => R, shard?: string) => t.run((ctx) => fn(ctx as unknown as Ctx), shard ? { shard } : undefined) };
}
const add = (expiresAt: number) => (ctx: Ctx) => ctx.db.insert("sessions", { expiresAt });
const states = (t: EmberTest) => t.due.rows().map((r) => ({ id: r.id, state: r.state, attempts: r.attempts, ...(r.nextAt !== null ? { nextAt: r.nextAt - T0 } : {}) }));

describe("due turns in the harness", () => {
  it("a write of the due field after the first await of a t.run ends a row's retry, as a mutation's does (#656)", async () => {
    const { t, calls, db } = harness(() => {
      throw new Error("no");
    });
    const id = await db(add(T0));
    await t.due.run();
    expect(states(t)).toMatchObject([{ id, state: "retry", attempts: 1 }]);
    await db(async (ctx) => {
      await Promise.resolve();
      ctx.db.patch(id, { note: "x" });
      expect(states(t)).toMatchObject([{ id, state: "retry", attempts: 1 }]);
      ctx.db.patch(id, { expiresAt: T0 + 60_000 });
      expect(t.due.rows()).toEqual([]);
    });
    expect([await t.due.run(), t.due.rows(), calls.length]).toEqual([0, [], 1]);
    t.close();
  });

  it("advance delivers each row at its time, in order with the jobs, in every shard", async () => {
    const { t, calls, db } = harness();
    const late = await db(add(T0 + 2_000));
    const early = await db(add(T0 + 1_000));
    const other = await db(add(T0 + 1_500), "room:a");
    const never = await db(add(T0 + 60_000));
    // A job at 1,000 runs before the row due then: it takes the row out of the binding.
    const taken = await db((ctx) => {
      const id = ctx.db.insert("sessions", { expiresAt: T0 + 500 });
      ctx.scheduler.runAfter(500, ref("t:free"), { id });
      return id;
    });
    expect(await t.advance(5_000)).toBe(1);
    expect(calls).toEqual([
      { fn: "sessions", ids: [early], at: 1_000 },
      { fn: "sessions", ids: [other], at: 1_500 },
      { fn: "sessions", ids: [late], at: 2_000 },
    ]);
    expect((await db((ctx) => ctx.db.query("sessions").collect())).map((r) => r._id).sort()).toEqual([never, taken].sort());
    expect(t.now()).toBe(T0 + 5_000);
    expect(t.due.rows()).toEqual([]);
  });

  it("batches rows due together, and applies after and coalesceMs", async () => {
    const { t, calls, db } = harness();
    const ids = await db((ctx) => Array.from({ length: 6 }, () => ctx.db.insert("sessions", { expiresAt: T0 - 1 })));
    const a = await db((ctx) => ctx.db.insert("slow", { at: T0 }));
    const b = await db((ctx) => ctx.db.insert("slow", { at: T0 + 400 }));
    expect(await t.due.run()).toBe(2);
    expect(calls).toEqual([{ fn: "sessions", ids: ids.slice(0, 4), at: 0 }, { fn: "sessions", ids: ids.slice(4), at: 0 }]);
    calls.length = 0;
    await t.advance(1_499);
    expect(calls).toEqual([]);
    await t.advance(1);
    expect(calls).toEqual([{ fn: "slow", ids: [a, b], at: 1_500 }]);
  });

  it("finishScheduled delivers the rows due before each job at their own time, and never goes past its last job", async () => {
    const { t, calls, db } = harness();
    const due = await db(add(T0 + 3_000));
    await db(add(T0 + 86_400_000));
    await db((ctx) => ctx.scheduler.runAfter(5_000, ref("t:job"), { what: "x" }));
    expect(await t.finishScheduled()).toBe(1);
    expect(calls).toEqual([{ fn: "sessions", ids: [due], at: 3_000 }]);
    expect(t.now()).toBe(T0 + 5_000);
  });

  it("finishScheduled at a tie: the job first, so a row it frees is not delivered; as advance", async () => {
    for (const run of [(t: EmberTest) => t.finishScheduled(), (t: EmberTest) => t.advance(2_000)]) {
      const { t, calls, db } = harness();
      const [first, tied, freed] = await db((ctx) => [1_000, 2_000, 2_000].map((ms) => ctx.db.insert("sessions", { expiresAt: T0 + ms })));
      await db((ctx) => ctx.scheduler.runAfter(2_000, ref("t:free"), { id: freed! }));
      expect(await run(t)).toBe(1);
      expect(calls).toEqual([{ fn: "sessions", ids: [first], at: 1_000 }, { fn: "sessions", ids: [tied], at: 2_000 }]);
    }
  });

  it("finishScheduled stops at a due handler that reschedules its row without end before the next job", async () => {
    const { t, db } = harness((ctx, ids, now) => ids.forEach((id) => ctx.db.patch(id, { expiresAt: now + 1 })));
    await db(add(T0));
    await db((ctx) => ctx.scheduler.runAfter(86_400_000, ref("t:job"), { what: "x" }));
    await expect(t.finishScheduled(20)).rejects.toThrow(/more than 20 due turns before the next job/);
  });

  it("warns once when a handler moves a row to Date.now(): in a shard that row is left due", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { t, db } = harness((ctx, ids) => ids.forEach((id) => ctx.db.patch(id, { expiresAt: Date.now() })));
      await db(add(T0));
      await db(add(T0 + 1_000));
      await t.advance(2_000);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/t:sessions moved a due row's expiresAt to Date\.now\(\)/)]]);
      warn.mockClear();
      const ahead = harness((ctx, ids, now) => ids.forEach((id) => ctx.db.patch(id, { expiresAt: now + 60_000 })));
      await ahead.db(add(T0));
      await ahead.t.advance(1_000);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("a row left due is charged with the scheduler's backoff and parks after 5 attempts; a write of its due field starts again", async () => {
    const { t, calls, db } = harness(() => null);
    const id = await db(add(T0));
    await t.due.run();
    expect(t.due.rows()).toEqual([{ shard: "global:main", table: "sessions", index: "by_expiresAt", id, state: "retry", attempts: 1, nextAt: T0 + 1_000, lastError: "left due", jobId: null }]);
    await t.advance(3_600_000);
    expect(calls.map((c) => c.at)).toEqual([0, 1_000, 3_000, 7_000, 15_000]);
    expect(states(t)).toEqual([{ id, state: "parked", attempts: 5 }]);
    // Another field keeps it parked; the due field does not.
    await db((ctx) => ctx.db.patch(id, { note: "x" }));
    expect(states(t)).toEqual([{ id, state: "parked", attempts: 5 }]);
    await db((ctx) => ctx.db.patch(id, { expiresAt: T0 + 1 }));
    expect(t.due.rows()).toEqual([]);
    expect(await t.due.run()).toBe(1);
    expect(states(t)[0]).toMatchObject({ id, state: "retry", attempts: 1 });
  });

  it("a batch that throws is bisected until the bad row alone is charged; advance does not throw", async () => {
    let bad = "";
    const { t, calls, db } = harness((ctx, ids) => {
      for (const id of ids) ctx.db.delete(id);
      if (ids.includes(bad)) throw new Error("bad row");
    });
    const ids = await db((ctx) => Array.from({ length: 4 }, () => ctx.db.insert("sessions", { expiresAt: T0 })));
    bad = ids[2]!;
    await t.due.run();
    expect(calls.map((c) => c.ids.length)[0]).toBe(4);
    expect((await db((ctx) => ctx.db.query("sessions").collect())).map((r) => r._id)).toEqual([bad]);
    expect(t.due.rows()).toMatchObject([{ id: bad, state: "retry", attempts: 1, lastError: expect.stringContaining("bad row") as string }]);
  });

  it.each(["left", "thrown", "leased"])("a handler that empties `args.ids` is charged, or its lease held, as one that does not: %s", async (how) => {
    let runs = 0;
    const jobs: string[] = [];
    const { t, db } = harness(undefined, {
      modules: {
        t: {
          sessions: internalMutation({
            args: dueArgs("sessions"),
            handler: (ctx, a) => {
              if (++runs > 50) throw new Error("it runs without end");
              const [id] = (a.ids as string[]).splice(0);
              if (how === "thrown") throw new Error("no");
              if (how === "left") return null;
              jobs.push((ctx as unknown as Ctx).scheduler.runAfter(3_600_000_000, ref("t:free"), { id }));
              return { leaseJob: jobs[0]! } as never;
            },
          }),
          slow: internalMutation({ args: dueArgs("slow"), handler: () => null }),
          free: internalMutation({ args: { id: v.string() }, handler: () => null }),
        },
      },
    });
    const id = await db(add(T0));
    await t.advance(3_600_000);
    expect(runs).toBe(how === "leased" ? 1 : 5);
    expect(t.due.rows()).toMatchObject([how === "leased" ? { id, state: "leased", jobId: jobs[0] } : { id, state: "parked", attempts: 5 }]);
  });

  it("a lease holds its rows until the job ends: released if handled, charged if still due", async () => {
    const jobs: string[] = [];
    const run = (fn: string) =>
      harness((ctx, ids) => {
        const leaseJob = ctx.scheduler.runAfter(10_000, ref(fn), fn === "t:free" ? { id: ids[0]! } : fn === "t:job" ? { what: "x" } : {});
        jobs.push(leaseJob);
        return { leaseJob };
      });
    const freed = run("t:free");
    await freed.db(add(T0));
    await freed.t.advance(9_999);
    expect(freed.t.due.rows()).toMatchObject([{ state: "leased", jobId: jobs[0], nextAt: null }]);
    await freed.t.advance(1);
    expect(freed.t.due.rows()).toEqual([]);
    expect(freed.calls).toHaveLength(1);

    const left = run("t:job");
    await left.db(add(T0));
    await left.t.advance(10_000);
    expect(left.t.due.rows()).toMatchObject([{ state: "retry", attempts: 1, lastError: "left due after its lease", nextAt: T0 + 11_000 }]);

    // A job that fails, and one that is cancelled, end the lease too.
    const failed = run("t:fails");
    await failed.db(add(T0));
    await failed.t.due.run();
    await expect(failed.t.finishScheduled()).rejects.toThrow("no");
    expect(failed.t.due.rows()).toMatchObject([{ state: "retry", attempts: 1 }]);

    const cancelled = run("t:job");
    await cancelled.db(add(T0));
    await cancelled.t.due.run();
    expect(cancelled.t.due.rows()).toMatchObject([{ state: "leased" }]);
    await cancelled.db((ctx) => ctx.scheduler.cancel(jobs.at(-1)!));
    expect(cancelled.t.due.rows()).toMatchObject([{ state: "retry", attempts: 1 }]);
  });

  it("a lease on a job the handler did not schedule fails the batch", async () => {
    const { t, db } = harness(() => ({ leaseJob: "nope" }));
    await db(add(T0));
    await t.due.run();
    expect(t.due.rows()).toMatchObject([{ state: "retry", attempts: 1, lastError: expect.stringContaining("DueLeaseInvalid") as string }]);
  });

  it("present: a handler that moves its row to the present of a moving clock is charged; one that moves it past now is not", async () => {
    let clock = T0;
    const { t, calls, db } = harness((ctx, ids, now) => {
      clock += 5; // the clock moves while the handler runs (node, local workerd)
      ids.forEach((id) => ctx.db.patch(id, { expiresAt: now + 1 }));
    }, { clock: () => clock });
    const id = await db(add(T0));
    for (let i = 0; i < 10; i++) {
      await t.due.run();
      clock += 60_000;
    }
    expect(calls).toHaveLength(5);
    expect(states(t)).toEqual([{ id, state: "parked", attempts: 5 }]);

    const still = harness((ctx, ids, now) => ids.forEach((x) => ctx.db.patch(x, { expiresAt: now + 1_000 })));
    await still.db(add(T0));
    await still.t.advance(3_500);
    expect(still.calls.map((c) => c.at)).toEqual([0, 1_000, 2_000, 3_000]);
    expect(still.t.due.rows()).toEqual([]);
  });

  it("finishScheduled and t.due.run refuse to spin on a handler that always adds rows already due", async () => {
    const { t, db } = harness((ctx, ids, now) => {
      ids.forEach((id) => ctx.db.delete(id));
      ctx.db.insert("sessions", { expiresAt: now });
    });
    await db(add(T0));
    await expect(t.finishScheduled(50)).rejects.toThrow(/more than 50 due turns before the next job/);
    await expect(t.due.run()).rejects.toThrow(/more than 10000 due batches at one time/);
  });

  it("a shard the catalog gate holds waits 30 s, uncharged", async () => {
    harnessCatalog.layout = "buckets";
    try {
      const { t, calls, db } = harness();
      const id = await db(add(T0), "room:a");
      t.directory.failRegistration(1);
      await t.due.run();
      expect(calls).toEqual([]);
      expect(t.due.rows()).toEqual([]);
      await t.advance(60_000);
      expect(calls).toEqual([{ fn: "sessions", ids: [id], at: 30_000 }]);
    } finally {
      harnessCatalog.layout = "global";
    }
  });

  // #235 slice 1: the harness has no Auth DO, so a command is written as in a shard and waits there.
  it("a handler's Auth commands commit with its batch; a batch that fails leaves none", async () => {
    let fails: "throws" | "lease" | null = "throws";
    const { t, db } = harness((ctx, ids) => {
      const { user } = (ctx as unknown as MutationCtx).authCommands;
      for (const id of ids) user.update([{ field: "id", value: id }], { name: "expired" });
      if (fails === "throws") throw new Error("after its commands");
      if (fails === "lease") return { leaseJob: "no such job" };
      ids.forEach((id) => ctx.db.delete(id));
    });
    const { driver } = t.engine() as unknown as { driver: { exec(sql: string): { rows: Array<Record<string, unknown>> } } };
    /** The users the waiting commands name; null while the shard has no table for them. */
    const waiting = () =>
      driver.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_auth_commands'").rows.length
        ? driver.exec('SELECT "where" FROM _ember_auth_commands ORDER BY seq').rows.map((r) => (JSON.parse(String(r.where)) as Array<{ value: string }>)[0]!.value)
        : null;
    const id = await db(add(T0));
    for (const [attempts, next] of [[1, "lease"], [2, null]] as const) {
      // The retry's backoff is seconds: 60 s of the test's clock is far past it.
      for (let n = 0; t.due.rows()[0]?.attempts !== attempts; n++) {
        if (n === 120) throw new Error(`not charged ${attempts} times within 60 s of the test's clock: ${JSON.stringify(t.due.rows())}`);
        await t.advance(500);
      }
      expect(waiting()).toBeNull();
      fails = next;
    }
    await t.advance(60_000);
    expect(t.due.rows()).toEqual([]);
    expect(waiting()).toEqual([id]);
  });

  it("a component's due rows reach its own handler", async () => {
    const boxSchema = defineSchema({ tables: { items: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", ref("lib:sweep")) } });
    const bc = componentBuilders<typeof boxSchema, Record<string, never>>();
    const box = defineComponent({
      name: "box",
      schema: boxSchema,
      functions: {
        lib: {
          add: bc.mutation({ args: { at: v.number() }, handler: (ctx, a) => ctx.db.insert("items", a) }),
          count: bc.query({ args: {}, handler: (ctx) => ctx.db.query("items").collect().length }),
          sweep: bc.internalMutation({ args: dueArgs("items"), handler: (ctx, a) => { for (const id of a.ids) ctx.db.delete(id); return null; } }),
        },
      },
    });
    type Run = { runMutation(fn: unknown, args: unknown): unknown; runQuery(fn: unknown, args: unknown): unknown };
    const lib = (components as unknown as { box: { lib: { add: unknown; count: unknown } } }).box.lib;
    const t = emberTest({ schema: defineSchema({ tables: {} }), modules: {}, app: defineApp().use(box), now: T0 });
    await t.run((ctx) => (ctx as unknown as Run).runMutation(lib.add, { at: T0 + 10 }));
    expect(await t.run((ctx) => (ctx as unknown as Run).runQuery(lib.count, {}))).toBe(1);
    await t.advance(10);
    expect(await t.run((ctx) => (ctx as unknown as Run).runQuery(lib.count, {}))).toBe(0);
  });
});
