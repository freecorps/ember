// The public example of @convex-dev/rate-limiter 0.5.0 over `/convex` (#239): its functions (./convex-example, unchanged
// but for the imports and async/await; Convex, Inc., Apache License 2.0, ./convex-example/LICENSE). Its own test file only
// installs the component, so what is checked here is that every function runs (they assert for themselves) and answers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./convex-example/_generated/api.ts";
import * as example from "./convex-example/example.ts";
import schema from "./convex-example/schema.ts";
import rateLimiter from "../src/test.ts";

/** The code without comment lines, imports, async/await and spacing. */
const normal = (code: string) =>
  code
    .replace(/^\/\/ .*\n/gm, "")
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace(/\b(?:async|await)\s+/g, "")
    .replace(/Promise<(\w+)>/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

test("it is the public example's code", () => {
  const port = readFileSync(new URL("./convex-example/example.ts", import.meta.url), "utf8");
  // `normal` of the original (the URL in the file's header), hashed.
  expect(createHash("sha256").update(normal(port)).digest("hex")).toBe("e039d3e1a3471bd5d1adab129d95ae0694c5ccbf1739175db1ca37d2f7ed70e5");
});

describe("the example's functions", () => {
  const start = () => {
    const t = convexTest(schema, { example });
    rateLimiter.register(t);
    return t;
  };
  let t: ReturnType<typeof start>;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_123 });
    t = start();
  });
  afterEach(() => {
    t.close();
    vi.useRealTimers();
  });
  /** The internal ones, as the scheduler runs them: none failed. */
  const run = async (fn: "test" | "throws" | "inlineConfig" | "inlineVanilla") => {
    const id = await t.run((ctx) => ctx.scheduler.runAfter(0, internal.example[fn], {}));
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    return t.run((ctx) => ctx.scheduler.get(id)?.state);
  };

  test.each(["test", "throws", "inlineConfig", "inlineVanilla"] as const)("%s", async (fn) => {
    expect(await run(fn)).toEqual({ kind: "success" });
  });

  test("consumeTokens, and the hook's getRateLimit and getServerTime: a bucket for each user", async () => {
    const [a, b] = [t.withIdentity({ subject: "user-a" }), t.withIdentity({ subject: "user-b" })];
    expect(await a.mutation(api.example.consumeTokens, { count: 9 })).toEqual({ ok: true });
    expect(await a.mutation(api.example.consumeTokens, {})).toEqual({ ok: true });
    expect(await a.mutation(api.example.consumeTokens, {})).toEqual({ ok: false, retryAfter: 6000 });
    expect(await b.mutation(api.example.consumeTokens, {})).toEqual({ ok: true });
    const config = { kind: "token bucket", rate: 10, period: 60_000, capacity: 10, shards: 1 };
    expect(await a.query(api.example.getRateLimit, {})).toEqual({ value: 0, ts: Date.now(), shard: 0, config });
    expect(await t.query(api.example.getRateLimit, {})).toEqual({ value: 10, ts: 0, shard: 0, config });
    expect(await t.mutation(api.example.getServerTime, {})).toBe(Date.now());
  });
});
