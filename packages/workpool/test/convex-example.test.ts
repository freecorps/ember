// The public example of @convex-dev/workpool 0.5.1 over `/convex` (#239): its functions (./convex-example, unchanged but
// for the imports and async/await) and its tests, `example.test.ts` and `errorData.test.ts` of the same folder and commit
// (Convex, Inc., Apache License 2.0, ./convex-example/LICENSE), over `convexTest`. What changed in the tests: `t.run`
// instead of an inline `t.mutation`/`t.query`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Workpool } from "../src/convex.ts";
import workpool from "../src/test.ts";
import { api, components, internal } from "./convex-example/_generated/api.ts";
import * as errorData from "./convex-example/errorData.ts";
import * as example from "./convex-example/example.ts";
import schema from "./convex-example/schema.ts";

const initConvexTest = () => {
  const t = convexTest(schema, { example, errorData });
  workpool.register(t, "smallPool");
  workpool.register(t, "bigPool");
  workpool.register(t, "serializedPool");
  return t;
};

/** Kept from before the fake timers: runs those timers while a function that waits for one is in progress. */
const realInterval = setInterval;
const realClear = clearInterval;

/** The code without comment lines, imports, async/await and spacing. */
const normal = (code: string) =>
  code
    .replace(/^\/\/ .*\n/gm, "")
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace(/\b(?:async|await)\s+/g, "")
    .replace(/Promise<(\w+)>/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

// `normal` of the originals (the URLs in the files' headers), hashed.
test.each([
  ["example.ts", "ff9d010b352ea0529ccb7face2d236d1074e5218d51350f757f190cf54da054c"],
  ["errorData.ts", "948dd0a9025e91895aa93965ee785faf3d2f4f39aa49041c4b0a789178533cb6"],
])("%s is the public example's code", (file, sha256) => {
  const port = readFileSync(new URL(`./convex-example/${file}`, import.meta.url), "utf8");
  expect(createHash("sha256").update(normal(port)).digest("hex")).toBe(sha256);
});

describe("workpool", () => {
  let t: ReturnType<typeof initConvexTest>;

  beforeEach(() => {
    vi.useFakeTimers();
    t = initConvexTest();
  });

  afterEach(async () => {
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    t.close();
    vi.useRealTimers();
  });

  test("enqueue and get status", async () => {
    const id = await t.mutation(api.example.enqueueOneMutation, { data: 1 });
    expect(await t.query(api.example.status, { id })).toEqual({ state: "pending", previousAttempts: 0 });
    expect(await t.query(api.example.queryData, {})).toEqual([]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.status, { id })).toEqual({ state: "finished" });
    expect(await t.query(api.example.queryData, {})).toEqual([1]);
  });

  test("enqueueQuery executes successfully", async () => {
    const id = await t.mutation(api.example.enqueueOneQuery, {});
    expect(await t.query(api.example.status, { id })).toEqual({ state: "pending", previousAttempts: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.status, { id })).toEqual({ state: "finished" });
  });

  test("enqueueMany with low parallelism", async () => {
    // 20 is larger than max parallelism 3
    for (let i = 0; i < 20; i++) await t.mutation(api.example.enqueueOneMutation, { data: i });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.queryData, {})).toEqual(expect.arrayContaining([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]));
  });

  test("enqueueMany with high parallelism", async () => {
    for (let i = 0; i < 20; i++) await t.mutation(api.example.highPriMutation, { data: i });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.queryData, {})).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  test("cancelation", async () => {
    const id = await t.mutation(api.example.enqueueOneMutation, { data: 1 });
    await t.mutation(api.example.cancelMutation, { id });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.status, { id })).toEqual({ state: "finished" });
  });

  // Not in the example's own tests: the actions that enqueue from an action, in a batch, and with both onCompletes.
  test("the example's actions: enqueued from an action, thirty at once, and a batch", async () => {
    await t.action(api.example.enqueueABunchOfMutations, {});
    await t.action(api.example.enqueueABunchOfActions, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.queryData, {})).toHaveLength(60);
    await t.run((ctx) => {
      ctx.scheduler.runAfter(0, internal.example.enqueueABatchOfActions, {});
      ctx.scheduler.runAfter(0, internal.example.singleLatency, {});
      ctx.scheduler.runAfter(1, internal.example.cancel, {});
    });
    const timers = realInterval(() => vi.runAllTimers(), 1);
    try {
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      realClear(timers);
    }
    const ember = await t.ember();
    expect(ember.scheduled().filter((j) => (j as { state?: { kind: string } }).state?.kind === "failed")).toEqual([]);
  });
});

describe("errorData", () => {
  const pool = new Workpool(components.bigPool, {});
  let t: ReturnType<typeof initConvexTest>;

  beforeEach(() => {
    vi.useFakeTimers();
    t = initConvexTest();
  });

  afterEach(() => {
    t.close();
    vi.useRealTimers();
  });

  test.each(["query", "mutation", "action"] as const)("preserves ConvexError data in the %s completion callback", async (functionType) => {
    const data = { code: "INVALID", count: 7 };
    const options = { onComplete: internal.errorData.onComplete, context: null };
    await t.run((ctx) => {
      switch (functionType) {
        case "query":
          return pool.enqueueQuery(ctx, internal.errorData.failingQuery, { data }, options);
        case "mutation":
          return pool.enqueueMutation(ctx, internal.errorData.failingMutation, { data }, options);
        case "action":
          return pool.enqueueAction(ctx, internal.errorData.failingAction, { data }, { ...options, retry: { maxAttempts: 2, initialBackoffMs: 1, base: 1 } });
      }
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const events = (await t.run((ctx) => ctx.db.query("data").take(4))) as unknown as Array<{ misc: { kind: string; error?: unknown } }>;
    expect(events.map(({ misc }) => misc.kind)).toEqual(functionType === "action" ? ["attempt", "attempt", "failed"] : ["failed"]);
    const result = events[events.length - 1]!.misc;
    expect(result).toMatchObject({ kind: "failed", errorData: data });
    expect(typeof result.error).toBe("string");
  });
});
