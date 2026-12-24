// `/convex` (#239): Convex's options and results over this package's component, where they differ from Ember's own names.
// What is checked against: the sources of @convex-dev/workpool 0.5.1.
import { anyComponents, AppError, defineApp, defineComponent, defineSchema, defineTable, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, unsafeRef, v, type FunctionReference, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import { DEFAULT_RETRY_BEHAVIOR, isNonRetryableError, NonRetryableError, vOnCompleteArgs, Workpool, workpool, type OnCompleteArgs, type RetryOption, type WorkId, type WorkpoolComponent, type WorkpoolOptions } from "../src/convex.ts";
import { DEFAULT_RECLAIM_INTERVAL_MS, Workpool as MainWorkpool, vOnCompleteArgs as mainOnCompleteArgs, type OnCompleteRef, type WorkpoolComponentApi } from "../src/index.ts";
import { gates, harness, T0 } from "./harness.ts";

type Done = FunctionReference<"mutation", "internal", OnCompleteArgs>;
const component = anyComponents.pool as WorkpoolComponent;
const pool = (o: WorkpoolOptions = {}) => new Workpool(component, o);
const done = unsafeRef("w:done") as Done;
const strict = unsafeRef("w:strict") as Done;
const act = unsafeRef<"action">("w:act");
const mut = unsafeRef<"mutation">("w:mut");

let runs: string[] = [];
let calls = 0;
let broken = 0;
let gate = gates();
let failure: () => unknown = () => new Error("down");
/** What the mutation, the query and the action below run: each test sets it. */
let op: (ctx: any) => unknown = () => null;

const functions = {
  w: {
    act: internalActionGeneric({
      args: { label: v.string(), fail: v.optional(v.boolean()) },
      handler: async (_ctx, a) => {
        runs.push(a.label);
        if (a.fail) throw failure();
        return a.label;
      },
    }),
    mut: internalMutationGeneric({
      args: { label: v.string(), fail: v.optional(v.boolean()) },
      handler: (_ctx, a) => {
        runs.push(a.label);
        if (a.fail) throw failure();
        return a.label;
      },
    }),
    /** An action the test ends (`gate`). */
    slow: internalActionGeneric({
      args: { label: v.string(), fail: v.boolean() },
      handler: async (_ctx, a) => {
        runs.push(a.label);
        await gate.wait();
        if (a.fail) throw failure();
        return a.label;
      },
    }),
    date: internalActionGeneric({ args: {}, handler: async () => (runs.push("date"), new Date(5)) }),
    /** An onComplete that throws the first `broken` times. */
    flaky: internalMutationGeneric({
      args: vOnCompleteArgs(),
      handler: (ctx: any, a) => {
        calls++;
        if (broken-- > 0) throw new Error("not yet");
        ctx.db.insert("done", { args: a });
      },
    }),
    mainDone: internalMutationGeneric({ args: mainOnCompleteArgs, handler: (ctx: any, a) => void ctx.db.insert("done", { args: a }) }),
    read: internalQueryGeneric({ args: { n: v.number() }, handler: (_ctx, a) => a.n * 2 }),
    /** An action whose mutation throws: what it catches came over a function call. */
    viaMutation: internalActionGeneric({ args: { label: v.string() }, handler: async (ctx, a) => void (await ctx.runMutation(mut, { ...a, fail: true })) }),
    done: internalMutationGeneric({ args: vOnCompleteArgs(), handler: (ctx: any, a) => void ctx.db.insert("done", { args: a }) }),
    strict: pool().defineOnComplete({ context: v.optional(v.number()), returnValue: v.string(), handler: (ctx: any, a) => void ctx.db.insert("done", { args: a }) }),
  },
  api: {
    mutation: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }),
    query: queryGeneric({ args: {}, handler: (ctx) => op(ctx) }),
  },
};
const app = defineApp().use(workpool, { name: "pool" });
const schema = defineSchema({ tables: { done: defineTable({ args: v.any() }) } });

let h: ReturnType<typeof harness>;
beforeEach(() => {
  h = harness({ schema, functions, app });
  runs = [];
  gate = gates();
  failure = () => new Error("down");
});
const mutate = <T>(f: (ctx: MutationCtx) => T): T => ((op = f), h.mutate("api:mutation") as T);
const status = (id: WorkId) => ((op = (ctx) => pool().status(ctx, id)), h.query("api:query"));
const finished = () => ((op = (ctx) => ctx.db.query("done").collect().map((d: { args: unknown }) => d.args)), h.query("api:query") as Array<OnCompleteArgs>);
/** Runs every job, moving the clock over the backoffs, and to the tick while an item waits for its time. */
async function settle() {
  for (let i = 0; i < 40; i++) {
    await h.runDue();
    await h.idle();
    await h.runDue();
    const jobs = h.sql(`SELECT 1 FROM "pool$work" WHERE status = 'pending'`).length ? /lib:(run|runMutation|tick)$/ : /lib:(run|runMutation)$/;
    const next = Math.min(...h.pendingJobs().filter((j) => jobs.test(j.fn)).map((j) => j.runAt));
    if (next === Infinity) return;
    h.advance(Math.max(0, next - h.now()));
  }
  throw new Error("settle: too many rounds");
}

describe("retries of an action", () => {
  const twice = { maxAttempts: 2, initialBackoffMs: 10, base: 2 };
  test.each<[string, WorkpoolOptions, RetryOption, number]>([
    ["none by default", {}, {}, 1],
    ["defaultRetryBehavior alone turns none on", { defaultRetryBehavior: twice }, {}, 1],
    ["retryActionsByDefault: the default behavior", { retryActionsByDefault: true }, {}, DEFAULT_RETRY_BEHAVIOR.maxAttempts],
    ["retryActionsByDefault with a behavior", { retryActionsByDefault: true, defaultRetryBehavior: twice }, {}, 2],
    ["retry: true with retryActionsByDefault: false", { retryActionsByDefault: false }, { retry: true }, 5],
    ["retry: true: the pool's behavior", { defaultRetryBehavior: twice }, { retry: true }, 2],
    ["retry: false wins", { retryActionsByDefault: true }, { retry: false }, 1],
    ["a behavior per call wins", { retryActionsByDefault: true }, { retry: { ...twice, maxAttempts: 3 } }, 3],
  ])("%s", async (_name, options, call, attempts) => {
    mutate((ctx) => pool(options).enqueueAction(ctx, act, { label: "a", fail: true }, { ...call, onComplete: done }));
    await settle();
    expect(runs).toHaveLength(attempts);
    expect(finished()).toMatchObject([{ result: { kind: "failed", error: "down" } }]);
  });

  test("the default backoff is Convex's: 5 attempts from 250 ms, doubling", () => {
    expect(DEFAULT_RETRY_BEHAVIOR).toEqual({ maxAttempts: 5, initialBackoffMs: 250, base: 2 });
  });

  test("the batch follows the same rule; mutations and queries are never retried", async () => {
    mutate((ctx) => {
      const p = pool({ retryActionsByDefault: true, defaultRetryBehavior: twice });
      p.enqueueActionBatch(ctx, act, [{ label: "a", fail: true }, { label: "b", fail: true }]);
      p.enqueueMutation(ctx, mut, { label: "m", fail: true });
      return null;
    });
    await settle();
    expect(runs.sort()).toEqual(["a", "a", "b", "b", "m"]);
  });

  test("NonRetryableError ends it at once, thrown by the action or by a mutation it calls", async () => {
    failure = () => new NonRetryableError("no such customer");
    for (const ref of [unsafeRef<"action">("w:viaMutation"), act]) {
      runs = [];
      mutate((ctx) => pool({ retryActionsByDefault: true }).enqueueAction(ctx, ref, ref === act ? { label: "a", fail: true } : { label: "a" }, { onComplete: done }));
      await settle();
      expect(runs).toEqual(["a"]);
      expect(finished().at(-1)).toMatchObject({ result: { kind: "failed", error: "no such customer", errorData: { message: "no such customer" } } });
    }
    expect(isNonRetryableError(failure())).toBe(true);
    expect(isNonRetryableError(new AppError("Other", "x", { message: "x" }))).toBe(false);
    expect(isNonRetryableError(null)).toBe(false);
  });
});

describe("onComplete", () => {
  test("context: as given, null included, and absent when none was given", async () => {
    mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "none" }, { onComplete: done });
      pool().enqueueMutation(ctx, mut, { label: "null" }, { onComplete: done, context: null });
      pool().enqueueMutation(ctx, mut, { label: "obj" }, { onComplete: done, context: { a: 1 } });
      return null;
    });
    await settle();
    const byLabel = new Map(finished().map((a) => [(a.result as { returnValue: string }).returnValue, a]));
    expect(Object.keys(byLabel.get("none")!).sort()).toEqual(["result", "workId"]);
    expect(byLabel.get("null")!.context).toBe(null);
    expect(byLabel.get("obj")!.context).toEqual({ a: 1 });
  });

  test("defineOnComplete validates the context and the result it names; an optional context may be left out", async () => {
    mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "ok" }, { onComplete: strict });
      pool().enqueueMutation(ctx, mut, { label: "bad" }, { onComplete: strict, context: "not a number" });
      return null;
    });
    await settle();
    expect(finished().map((a) => a.result)).toEqual([{ kind: "success", returnValue: "ok" }]);
  });

  test("a failed result has errorData only for an application error; excluded kinds do not call it", async () => {
    mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "plain", fail: true }, { onComplete: done });
      pool().enqueueMutation(ctx, mut, { label: "x", fail: true }, { onComplete: done, onCompleteExcludeKinds: ["failed", "canceled"] });
      pool().enqueueMutation(ctx, mut, { label: "y" }, { onComplete: done, onCompleteExcludeKinds: ["failed"] });
      pool().enqueueMutation(ctx, mut, { label: "z" }, { onComplete: null });
      return null;
    });
    await settle();
    expect(runs).toHaveLength(4);
    expect(finished().map((a) => a.result)).toEqual([{ kind: "failed", error: "down" }, { kind: "success", returnValue: "y" }]);
  });

  test("a query's value is its result", async () => {
    mutate((ctx) => pool().enqueueQueryBatch(ctx, unsafeRef<"query">("w:read"), [{ n: 1 }, { n: 2 }], { onComplete: done }));
    await settle();
    expect(finished().map((a) => a.result)).toEqual([{ kind: "success", returnValue: 2 }, { kind: "success", returnValue: 4 }]);
  });
});

describe("runAt and runAfter", () => {
  const one = { maxParallelism: 1 };
  test("a delayed item holds no slot, is pending, and runs at its time; one in the past runs now", async () => {
    const [later, at] = mutate((ctx) => {
      const ids = [pool(one).enqueueMutation(ctx, mut, { label: "later" }, { runAfter: 60_000, onComplete: done }), pool(one).enqueueMutation(ctx, mut, { label: "at" }, { runAt: T0 + 30_000 })];
      pool(one).enqueueMutation(ctx, mut, { label: "now" });
      pool(one).enqueueMutation(ctx, mut, { label: "past" }, { runAt: 5 });
      return ids;
    }) as [WorkId, WorkId];
    await h.runDue();
    expect(runs).toEqual(["now", "past"]);
    expect([status(later), status(at)]).toEqual([{ state: "pending", previousAttempts: 0 }, { state: "pending", previousAttempts: 0 }]);
    h.advance(29_999);
    await h.runDue();
    expect(runs).toHaveLength(2);
    h.advance(1);
    await h.runDue();
    expect(runs).toEqual(["now", "past", "at"]);
    await settle();
    expect(runs).toEqual(["now", "past", "at", "later"]);
    expect(finished()).toHaveLength(1);
    expect(status(later)).toEqual({ state: "finished" });
  });

  test("due while the pool is full: it waits for a slot", async () => {
    mutate((ctx) => pool(one).enqueueAction(ctx, act, { label: "due" }, { runAfter: 10 }));
    mutate((ctx) => pool(one).enqueueAction(ctx, act, { label: "first", fail: true }, { retry: { maxAttempts: 2, initialBackoffMs: 1000, base: 1 } }));
    await h.runDue();
    h.advance(10);
    await h.runDue();
    expect(runs).toEqual(["first"]); // its backoff keeps the one slot (README.md, "Coming from Convex")
    await settle();
    expect(runs).toEqual(["first", "first", "due"]);
  });

  test("canceled before its time, alone or with cancelAll: never runs, onComplete says canceled", async () => {
    const id = mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "b" }, { runAfter: 1000, onComplete: done });
      return pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: 1000, onComplete: done });
    });
    expect(mutate((ctx) => pool().cancel(ctx, id)) ?? undefined).toBeUndefined();
    await h.runDue();
    expect(finished()).toHaveLength(1);
    mutate((ctx) => pool().cancelAll(ctx, { limit: 1 }));
    await h.runDue();
    expect(finished().map((a) => a.result.kind)).toEqual(["canceled", "canceled"]);
    h.advance(5000);
    await h.runDue();
    expect(runs).toEqual([]);
  });

  test("the tick that would queue it is lost, told or not: the next one does it", async () => {
    const tick = () => h.pendingJobs().find((j) => j.fn.endsWith("lib:tick"))!;
    mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: 1000 }));
    let job = tick();
    expect(job.runAt).toBe(T0 + 1000);
    h.advance(1000);
    h.setJob(job.id, { kind: "failed", error: "killed" });
    h.mutate("@pool/lib:jobFailed", { jobId: job.id, fn: "lib:tick", args: {}, error: "killed" });
    await settle();
    expect(runs).toEqual(["a"]);

    mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "b" }, { runAfter: 1000 }));
    job = tick();
    h.advance(1000);
    h.setJob(job.id, null); // nobody hears of it
    await h.runDue();
    expect(runs).toEqual(["a"]);
    mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "c" })); // any use of the pool arms it
    await h.runDue();
    h.advance(DEFAULT_RECLAIM_INTERVAL_MS);
    await h.runDue();
    expect(runs).toEqual(["a", "c", "b"]);
  });

  test("the first due goes first, whatever the order they came in, and more than one tick takes", async () => {
    mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "second" }, { runAfter: 20 });
      pool().enqueueMutation(ctx, mut, { label: "first" }, { runAfter: 10 });
      pool({ maxParallelism: 1000 }).enqueueMutationBatch(ctx, mut, Array.from({ length: 700 }, () => ({ label: "many" })), { runAfter: 30 });
      return null;
    });
    h.advance(10);
    await h.runDue();
    expect(runs).toEqual(["first"]);
    h.advance(20);
    await h.runDue(5000);
    expect(runs.slice(0, 2)).toEqual(["first", "second"]);
    expect(runs).toHaveLength(702);
  });

  test("the main entry sees it as pending, at its time and not in the way of the others", async () => {
    const main = new MainWorkpool(component as unknown as WorkpoolComponentApi, one);
    const [id, first, second] = mutate((ctx) => {
      const later = pool(one).enqueueQuery(ctx, unsafeRef<"query">("w:read"), { n: 1 }, { runAfter: 1000 });
      return [later, main.enqueueAction(ctx, act, { label: "x" }), main.enqueueAction(ctx, act, { label: "y" })] as const;
    });
    const read = <T>(f: (ctx: QueryCtx) => T) => ((op = f), h.query("api:query") as T);
    expect(read((ctx) => [id, first, second].map((x) => main.status(ctx, x)))).toEqual([{ state: "pending", position: 0, runAt: T0 + 1000 }, { state: "running", attempt: 1 }, { state: "pending", position: 0 }]);
    expect(read((ctx) => main.stats(ctx))).toMatchObject({ pending: 2, running: 1 });
    const page = (status: string) => (h.query("@pool/lib:list", { status, paginationOpts: { numItems: 10, cursor: null } }) as { page: unknown[] }).page;
    expect(page("pending")).toMatchObject([{ kind: "action", priority: 0, runAt: null }, { kind: "query", priority: 0, runAt: T0 + 1000 }]);
    mutate((ctx) => main.cancel(ctx, id));
    expect(page("canceled")).toMatchObject([{ priority: 0, runAt: null }]);
  });

  test("not a number of ms: refused", () => {
    expect(() => mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: Number.NaN }))).toThrow(/runAt and runAfter must be finite/);
  });
});

// Convex's `cancel` only stops a start or a retry (complete.ts and `rescheduleJob` of loop.ts, 0.5.1).
describe("canceling an action that runs", () => {
  const twice = { maxAttempts: 2, initialBackoffMs: 10, base: 2 };
  const ends: Array<[string, { fail?: boolean; error?: () => unknown; retry?: RetryOption["retry"] }, unknown]> = [
    ["succeeds: success, with its value", { retry: twice }, { kind: "success", returnValue: "a" }],
    ["fails and has no retry: failed", { fail: true }, { kind: "failed", error: "down" }],
    ["fails for good: failed", { fail: true, retry: twice, error: () => new NonRetryableError("no") }, { kind: "failed", error: "no" }],
    ["fails and would be retried: canceled", { fail: true, retry: twice }, { kind: "canceled" }],
  ];
  test.each(ends.flatMap(([name, o, result]) => (["cancel", "cancelAll"] as const).map((how) => [how, name, o, result] as const)))("%s, and it %s", async (how, _name, o, result) => {
    const id: WorkId = mutate((ctx) => pool().enqueueAction(ctx, unsafeRef<"action">("w:slow"), { label: "a", fail: o.fail ?? false }, { onComplete: done, ...(o.retry ? { retry: o.retry } : {}) }));
    if (o.error) failure = o.error;
    await h.runDue();
    expect(runs).toEqual(["a"]);
    mutate((ctx) => (how === "cancel" ? pool().cancel(ctx, id) : pool().cancelAll(ctx)));
    expect(status(id)).toEqual({ state: "running", previousAttempts: 0 });
    gate.releaseAll();
    await h.idle(); // no backoff to wait for
    await h.runDue();
    expect(runs).toEqual(["a"]);
    expect(finished().map((a) => a.result)).toMatchObject([result as object]);
  });

  test("between two attempts: canceled, and no second one", async () => {
    const id: WorkId = mutate((ctx) => pool().enqueueAction(ctx, act, { label: "a", fail: true }, { onComplete: done, retry: twice }));
    await h.runDue();
    await h.idle();
    mutate((ctx) => pool().cancel(ctx, id));
    expect(finished()).toEqual([]); // not in the transaction that cancels
    await settle();
    expect(runs).toEqual(["a"]);
    expect(finished().map((a) => a.result)).toEqual([{ kind: "canceled" }]);
  });

  test("the main entry keeps its own rule: canceled, whatever the action did", async () => {
    const main = new MainWorkpool(component as unknown as WorkpoolComponentApi);
    const id = mutate((ctx) => main.enqueueAction(ctx, unsafeRef<"action">("w:slow"), { label: "a", fail: false }));
    await h.runDue();
    mutate((ctx) => main.cancel(ctx, id));
    gate.releaseAll();
    await settle();
    expect(((op = (ctx) => main.status(ctx, id)), h.query("api:query"))).toEqual({ state: "finished", result: { kind: "canceled" } });
  });
});

// Convex's recovery.ts (0.5.1): the attempt of a lost action has failed, and only a retry behavior runs the action again.
describe("an action whose run was lost", () => {
  const runJob = () => [...h.history.values()].filter((e) => e.job.fn.endsWith("lib:run")).at(-1)!.job.id;
  test.each([
    ["without retry: failed, and never run again", {}, 1, "failed"],
    ["with retry: the next attempt runs", { retry: { maxAttempts: 2, initialBackoffMs: 10, base: 2 } }, 2, "success"],
  ] as const)("%s", async (_name, options, times, kind) => {
    mutate((ctx) => pool().enqueueAction(ctx, unsafeRef<"action">("w:slow"), { label: "a", fail: false }, { onComplete: done, ...options }));
    await h.runDue();
    expect(runs).toEqual(["a"]);
    h.abandon(runJob());
    gate.drop(); // its worker is dead
    h.redeliver(runJob()); // the lease ran out
    await h.runDue();
    h.advance(20);
    await h.runDue();
    gate.releaseAll();
    await settle();
    expect(runs).toHaveLength(times);
    expect(finished().map((a) => a.result)).toMatchObject([kind === "failed" ? { kind, error: "workpool: attempt 1 was lost: it started, and did not report" } : { kind }]);
  });

  test("canceled meanwhile, without retry: it started, so it failed", async () => {
    const id = mutate((ctx) => pool().enqueueAction(ctx, unsafeRef<"action">("w:slow"), { label: "a", fail: false }, { onComplete: done }));
    await h.runDue();
    mutate((ctx) => pool().cancel(ctx, id));
    h.abandon(runJob());
    h.redeliver(runJob());
    await settle();
    expect([runs, finished().map((a) => a.result.kind)]).toEqual([["a"], ["failed"]]);
  });

  test("a run that never started (the Queue did not deliver it) is not a lost one", async () => {
    mutate((ctx) => pool().enqueueAction(ctx, act, { label: "a" }, { onComplete: done }));
    h.setJob(runJob(), { kind: "inProgress" });
    await h.runDue();
    expect(runs).toEqual([]);
    h.redeliver(runJob());
    await settle();
    expect(runs).toEqual(["a"]);
    expect(finished().map((a) => a.result)).toEqual([{ kind: "success", returnValue: "a" }]);
  });

  test("a result that cannot be reported: failed, and the work that was done is not done again", async () => {
    mutate((ctx) => pool({ retryActionsByDefault: true }).enqueueAction(ctx, unsafeRef<"action">("w:date"), {}, { onComplete: done }));
    await settle();
    expect(runs).toEqual(["date"]);
    expect(finished().map((a) => a.result)).toEqual([{ kind: "failed", error: expect.stringMatching(/^workpool: the action succeeded, but its result could not be recorded: /) }]);
  });
});

test("a payload that cannot be sent is left out of the failure; the main entry never has one (its action runs once)", async () => {
  const main = new MainWorkpool(component as unknown as WorkpoolComponentApi);
  for (const [data, errorData] of [[{ at: new Date(5) }, undefined], [{ n: 1 }, { n: 1 }]] as const) {
    failure = () => new AppError("X", "x failed", data);
    runs = [];
    mutate((ctx) => {
      main.enqueueAction(ctx, act, { label: "main", fail: true }, { onComplete: unsafeRef("w:mainDone") as unknown as OnCompleteRef });
      main.enqueueMutation(ctx, mut, { label: "main", fail: true }, { onComplete: unsafeRef("w:mainDone") as unknown as OnCompleteRef });
      pool().enqueueAction(ctx, act, { label: "convex", fail: true }, { onComplete: done });
      pool().enqueueMutation(ctx, mut, { label: "convex", fail: true }, { onComplete: done });
      return null;
    });
    await settle();
    expect(runs.sort()).toEqual(["convex", "convex", "main", "main"]);
    const failed = { kind: "failed", error: "x failed" };
    const sent = finished().slice(-4).map((a) => (expect(a.result).toMatchObject(failed), (a.result as { errorData?: unknown }).errorData));
    expect(finished()).toHaveLength(errorData ? 8 : 4); // each onComplete was called
    expect(sent.filter((x) => x !== undefined)).toEqual(errorData ? [errorData, errorData] : []);
  }
});

// complete.ts (0.5.1): inline, and scheduled once more if it throws; a mutation's is scheduled, once.
test("an onComplete that throws has a second try for an action or a query, none for a mutation", async () => {
  const flaky = unsafeRef("w:flaky") as Done;
  const errors = () => h.sql(`SELECT onCompleteError AS e FROM "pool$work" WHERE onCompleteError IS NOT NULL`).map((x) => x.e);
  const run = async (throws: number, enqueue: (ctx: MutationCtx) => WorkId) => {
    [broken, calls] = [throws, 0];
    mutate(enqueue);
    await settle();
    return [calls, finished().length, errors().length];
  };
  const action = (ctx: MutationCtx) => pool().enqueueAction(ctx, act, { label: "a" }, { onComplete: flaky });
  const query = (ctx: MutationCtx) => pool().enqueueQuery(ctx, unsafeRef<"query">("w:read"), { n: 1 }, { onComplete: flaky });
  expect(await run(1, action)).toEqual([2, 1, 0]);
  expect(await run(1, query)).toEqual([2, 2, 0]);
  expect(await run(2, action)).toEqual([2, 2, 1]);
  expect(await run(1, (ctx) => pool().enqueueMutation(ctx, mut, { label: "m" }, { onComplete: flaky }))).toEqual([1, 2, 2]);
  expect(errors()).toEqual(["not yet", "not yet"]);
});

test("runAt: 0 runs now", async () => {
  mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "a" }, { runAt: 0 }));
  await h.runDue();
  expect(runs).toEqual(["a"]);
});

test("in a component, the work and its onComplete are the component's, not the app's functions of the same name", async () => {
  const seen: string[] = [];
  const lib = (who: string) => ({
    start: mutationGeneric({ args: {}, handler: (ctx) => pool().enqueueAction(ctx, unsafeRef<"action">("lib:work"), {}, { onComplete: unsafeRef("lib:done") as Done }) as string }),
    work: internalActionGeneric({ args: {}, handler: async () => void seen.push(`${who} work`) }),
    done: internalMutationGeneric({ args: vOnCompleteArgs(), handler: () => void seen.push(`${who} done`) }),
  });
  const outer = defineComponent({ name: "outer", functions: { lib: lib("component") } }).use(workpool, { name: "pool" });
  h = harness({ schema: defineSchema({ tables: {} }), functions: { lib: lib("app") }, app: defineApp().use(workpool, { name: "pool" }).use(outer) });
  for (const start of ["@outer/lib:start", "lib:start"]) {
    h.mutate(start);
    await h.runDue();
    await h.idle();
  }
  expect(seen).toEqual(["component work", "component done", "app work", "app done"]);
});

test("status: running while it runs, pending with its attempts while a retry waits, finished for an id nobody knows", async () => {
  const seen: unknown[] = [];
  failure = () => (seen.push(status(id)), new Error("down"));
  const id: WorkId = mutate((ctx) => pool({ defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 100, base: 1 } }).enqueueAction(ctx, act, { label: "a", fail: true }, { retry: true }));
  expect(status(id)).toEqual({ state: "pending", previousAttempts: 0 });
  await h.runDue();
  await h.idle();
  expect(status(id)).toEqual({ state: "pending", previousAttempts: 1 });
  await settle();
  expect(seen).toEqual([0, 1, 2].map((previousAttempts) => ({ state: "running", previousAttempts })));
  op = (ctx) => pool().statusBatch(ctx, [id, "nope" as WorkId]);
  expect(h.query("api:query")).toEqual([{ state: "finished" }, { state: "finished" }]);
});

// Convex's `statusHandler` (lib.ts, 0.5.1) looks at no job: "Assume it's in progress", until its recovery gives the item a result.
test.each([
  ["failed", { kind: "failed", error: "worker crashed" }],
  ["ended without a report", { kind: "success" }],
  ["was canceled", { kind: "canceled" }],
  ["is gone", null],
] as const)("status: an item whose job %s is running until the pool reclaims it, then pending for its retry", async (_, state) => {
  const stuck = [...Array(2)].map((_, i) => mutate((ctx) => pool().enqueueAction(ctx, act, { label: `${i}` }, { retry: i === 0 && { maxAttempts: 2, initialBackoffMs: 0, base: 2 } })));
  for (const [id, e] of h.history) if (e.job.fn.endsWith("lib:run")) h.setJob(id, state);
  expect(stuck.map(status)).toEqual([0, 1].map(() => ({ state: "running", previousAttempts: 0 })));
  h.advance(DEFAULT_RECLAIM_INTERVAL_MS);
  const tick = h.pendingJobs().find((j) => j.fn.endsWith("lib:tick"))!;
  h.mutate(tick.fn, {});
  expect(stuck.map(status)).toEqual([{ state: "pending", previousAttempts: 1 }, { state: "finished" }]);
  await settle();
  expect(runs).toEqual(["0"]);
});

test("a batch past what one enqueue takes, in one mutation; an empty one", () => {
  const ids = mutate((ctx) => pool().enqueueMutationBatch(ctx, mut, Array.from({ length: 1001 }, (_, i) => ({ label: `${i}` })), { runAfter: 1 }));
  expect(new Set(ids).size).toBe(1001);
  expect(mutate((ctx) => pool().enqueueActionBatch(ctx, act, []))).toEqual([]);
});

test("a batch that fails past its first thousand, whose error the mutation catches, leaves nothing in the pool", () => {
  const items = Array.from({ length: 1001 }, (_, i) => ({ label: i < 1000 ? `${i}` : "x".repeat(3 * 1024 * 1024) }));
  const went = mutate((ctx) => {
    try {
      return pool().enqueueMutationBatch(ctx, mut, items);
    } catch (e) {
      return String(e);
    }
  });
  expect(went).toMatch(/Document for pool\$work is \d+ bytes/);
  expect(h.sql(`SELECT 1 FROM "pool$work"`)).toEqual([]);
  expect(h.pendingJobs()).toEqual([]);
});

test("in an action every call is a Promise", async () => {
  const sent: unknown[] = [];
  const ctx = { runMutation: async (_f: unknown, a: { items?: unknown[] }) => (sent.push(a), (a.items ?? []).map((_, i) => `id${i}`)), runQuery: async () => [{ state: "finished" }] };
  const p = pool({ maxParallelism: 4 });
  const pending = [p.enqueueAction(ctx, act, { label: "a" }), p.enqueueActionBatch(ctx, act, []), p.cancel(ctx, "x" as WorkId), p.status(ctx, "x" as WorkId)] as const;
  for (const x of pending) expect(x).toBeInstanceOf(Promise);
  expect(await Promise.all(pending)).toEqual(["id0", [], undefined, { state: "finished" }]);
  expect(sent[0]).toMatchObject({ maxParallelism: 4 });
});

test("maxParallelism: 0 (Convex: starts nothing) is refused, never taken as another number", () => {
  expect(() => mutate((ctx) => pool({ maxParallelism: 0 }).enqueueMutation(ctx, mut, { label: "a" }))).toThrow(/maxParallelism must be an integer in 1\.\.1000/);
});

test("an app that imports only the main entry bundles nothing of /convex", async () => {
  const inputs = async (from: string) => {
    const r = await esbuild.build({
      stdin: { contents: `export * from ${JSON.stringify(from)}`, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
      bundle: true,
      write: false,
      format: "esm",
      conditions: ["@freecorps/ember-source"],
      metafile: true,
      logLevel: "silent",
    });
    return Object.keys(r.metafile.inputs).filter((f) => /src\/convex/.test(f));
  };
  expect(await inputs("./src/index.ts")).toEqual([]);
  expect(await inputs("./src/convex.ts")).toHaveLength(1);
});
