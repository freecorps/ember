// `/convex` (#239): Convex's options and results over this package's component, where they differ from Ember's own names.
// What is checked against: the sources of @convex-dev/workpool 0.5.1.
import { anyComponents, AppError, defineApp, defineSchema, defineTable, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, unsafeRef, v, type FunctionReference, type MutationCtx } from "@freecorps/ember-server";
import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import { DEFAULT_RETRY_BEHAVIOR, isNonRetryableError, NonRetryableError, vOnCompleteArgs, Workpool, workpool, type OnCompleteArgs, type RetryOption, type WorkId, type WorkpoolComponent, type WorkpoolOptions } from "../src/convex.ts";
import { DEFAULT_RECLAIM_INTERVAL_MS } from "../src/index.ts";
import { harness, T0 } from "./harness.ts";

type Done = FunctionReference<"mutation", "internal", OnCompleteArgs>;
const component = anyComponents.pool as WorkpoolComponent;
const pool = (o: WorkpoolOptions = {}) => new Workpool(component, o);
const done = unsafeRef("w:done") as Done;
const strict = unsafeRef("w:strict") as Done;
const act = unsafeRef<"action">("w:act");
const mut = unsafeRef<"mutation">("w:mut");

let runs: string[] = [];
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
  failure = () => new Error("down");
});
const mutate = <T>(f: (ctx: MutationCtx) => T): T => ((op = f), h.mutate("api:mutation") as T);
const status = (id: WorkId) => ((op = (ctx) => pool().status(ctx, id)), h.query("api:query"));
const finished = () => ((op = (ctx) => ctx.db.query("done").collect().map((d: { args: unknown }) => d.args)), h.query("api:query") as Array<OnCompleteArgs>);
/** Runs every job, moving the clock over the backoffs. */
async function settle() {
  for (let i = 0; i < 40; i++) {
    await h.runDue();
    await h.idle();
    await h.runDue();
    const next = Math.min(...h.pendingJobs().filter((j) => /lib:(run|due|runMutation)$/.test(j.fn)).map((j) => j.runAt));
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

  test("canceled before its time, alone or with cancelAll: never runs, onComplete says canceled, its job is gone", async () => {
    const id = mutate((ctx) => {
      pool().enqueueMutation(ctx, mut, { label: "b" }, { runAfter: 1000, onComplete: done });
      return pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: 1000, onComplete: done });
    });
    expect(mutate((ctx) => pool().cancel(ctx, id)) ?? undefined).toBeUndefined();
    expect(finished()).toHaveLength(1);
    mutate((ctx) => pool().cancelAll(ctx, { limit: 1 }));
    expect(finished().map((a) => a.result.kind)).toEqual(["canceled", "canceled"]);
    expect(h.pendingJobs().filter((j) => j.fn.endsWith("lib:due"))).toEqual([]);
    h.advance(5000);
    await h.runDue();
    expect(runs).toEqual([]);
  });

  test("its job fails for good: another one is scheduled", async () => {
    mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: 1000 }));
    const job = h.pendingJobs().find((j) => j.fn.endsWith("lib:due"))!;
    h.setJob(job.id, { kind: "failed", error: "killed" });
    h.mutate("@pool/lib:jobFailed", { jobId: job.id, fn: "lib:due", args: job.args, error: "killed" });
    await settle();
    expect(runs).toEqual(["a"]);
  });

  test("not a number of ms: refused", () => {
    expect(() => mutate((ctx) => pool().enqueueMutation(ctx, mut, { label: "a" }, { runAfter: Number.NaN }))).toThrow(/runAt and runAfter must be finite/);
  });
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

test("in an action every call is a Promise", async () => {
  const calls: unknown[] = [];
  const ctx = { runMutation: async (_f: unknown, a: { items?: unknown[] }) => (calls.push(a), (a.items ?? []).map((_, i) => `id${i}`)), runQuery: async () => [{ state: "finished" }] };
  const p = pool({ maxParallelism: 4 });
  const pending = [p.enqueueAction(ctx, act, { label: "a" }), p.enqueueActionBatch(ctx, act, []), p.cancel(ctx, "x" as WorkId), p.status(ctx, "x" as WorkId)] as const;
  for (const x of pending) expect(x).toBeInstanceOf(Promise);
  expect(await Promise.all(pending)).toEqual(["id0", [], undefined, { state: "finished" }]);
  expect(calls[0]).toMatchObject({ maxParallelism: 4 });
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
