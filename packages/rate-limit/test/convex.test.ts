// `/convex` (#239): what @convex-dev/rate-limiter 0.5.0 answers, over this package's component. (Its public example:
// convex-example.test.ts.)
import { AppError, componentsOf, composeApp, createEngine, defineApp, defineSchema, mutationGeneric, queryGeneric, type Job, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import DefaultLimiter, { calculateRateLimit, DAY, isRateLimitError, MINUTE, rateLimiter, RateLimiter, SECOND, WEEK, type RateLimitConfig } from "../src/convex.ts";

const T0 = 1_700_000_000_000;
const app = defineApp().use(rateLimiter).use(rateLimiter, { name: "eager", config: { gc: { intervalMs: 1000 } } });
const { rateLimiter: component, eager } = componentsOf(app);
const limiter = new RateLimiter(component, {
  send: { kind: "token bucket", rate: 6, period: MINUTE, capacity: 2 },
  window: { kind: "fixed window", rate: 3, period: MINUTE, start: 0 },
});
/** What the mutation and the query below run: each test sets it. */
let op: (ctx: any) => unknown = () => null;
const hook = limiter.hookAPI("send", { key: (_ctx, fromClient) => fromClient ?? "nobody" });
const functions = {
  m: {
    mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }),
    read: queryGeneric({ args: {}, handler: (ctx) => op(ctx) }),
    hook: hook.getRateLimit,
    time: hook.getServerTime,
    noKey: limiter.hookAPI("send").getRateLimit,
    oneKey: limiter.hookAPI("send", { key: "all" }).getRateLimit,
    inline: limiter.hookAPI("other", { config: { kind: "token bucket", rate: 1, period: SECOND } }).getRateLimit,
  },
};

function shard() {
  let now = T0;
  const composed = composeApp({ schema: defineSchema({ tables: {} }), functions, app });
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => now });
  engine.migrate();
  let jobs: Job[] = [];
  const run = (fn: string, args: object = {}) => {
    const r = engine.runMutation(fn, args);
    jobs = [...jobs.filter((j) => !r.cancelled.includes(j.id)), ...r.scheduled];
    return r.value;
  };
  return {
    mutate: <T>(f: (ctx: MutationCtx) => T) => ((op = f), run("m:mutate") as T),
    read: <T>(f: (ctx: QueryCtx) => T) => ((op = f), engine.runQuery("m:read", {}).value as T),
    query: (fn: string, args: object = {}) => engine.runQuery(fn, args).value,
    call: run,
    rows: (install = "rateLimiter") => driver.exec(`SELECT "name", "key", "value", "ts", "expiresAt" FROM "${install}$rateLimits"`).rows,
    now: () => now,
    advance(ms: number) {
      now += ms;
      for (const j of jobs.filter((x) => x.runAt <= now)) {
        jobs = jobs.filter((x) => x !== j);
        run(j.fn, j.args as object);
      }
    },
  };
}
let s: ReturnType<typeof shard>;
beforeEach(() => void (s = shard()));
const thrown = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
};

describe("limit and check", () => {
  test("a named limit, a key, a count; the refusal says when", () => {
    expect(s.mutate((ctx) => [limiter.limit(ctx, "send", { key: "a", count: 2 }), limiter.limit(ctx, "send", { key: "a" }), limiter.limit(ctx, "send", { key: "b" }), limiter.limit(ctx, "send")])).toEqual([
      { ok: true },
      { ok: false, retryAfter: 10 * SECOND },
      { ok: true },
      { ok: true },
    ]);
  });

  test("check takes nothing, `reserve` and `throws` included", () => {
    for (const o of [{}, { reserve: true }, { count: 2 }, { throws: true }]) for (let i = 0; i < 3; i++) expect(s.read((ctx) => limiter.check(ctx, "send", o))).toEqual({ ok: true });
    s.mutate((ctx) => limiter.limit(ctx, "send", { count: 2 }));
    const before = s.rows();
    expect(s.read((ctx) => limiter.check(ctx, "send"))).toEqual({ ok: false, retryAfter: 10 * SECOND });
    expect(s.read((ctx) => limiter.check(ctx, "send", { reserve: true }))).toEqual({ ok: true, retryAfter: 10 * SECOND });
    expect(isRateLimitError(thrown(() => s.read((ctx) => limiter.check(ctx, "send", { throws: true }))))).toBe(true);
    expect(s.rows()).toEqual(before);
  });

  test("throws: the error's data is Convex's; a reservation that must wait throws too, and takes nothing", () => {
    s.mutate((ctx) => limiter.limit(ctx, "send", { count: 2, throws: true }));
    for (const o of [{ throws: true }, { throws: true, reserve: true }]) {
      const e = thrown(() => s.mutate((ctx) => limiter.limit(ctx, "send", o)));
      expect(e).toBeInstanceOf(AppError);
      expect(e).toMatchObject({ code: "RateLimited", status: 429, data: { kind: "RateLimited", name: "send", retryAfter: 10 * SECOND } });
      expect(isRateLimitError(e)).toBe(true);
    }
    expect(s.rows()).toMatchObject([{ value: 0 }]);
    for (const e of [new Error("x"), new AppError("Other", "x", { kind: "Other" }), new AppError("Null", "x", null), null, { data: { kind: "RateLimited" } }]) expect(isRateLimitError(e)).toBe(false);
  });

  test("reserve: up to maxReserved below zero, more than the capacity at once included", () => {
    const config: RateLimitConfig = { kind: "token bucket", rate: 6, period: MINUTE, capacity: 2, maxReserved: 3 };
    const limit = (o: object) => s.mutate((ctx) => new RateLimiter(component).limit(ctx, "r", { config, reserve: true, ...o }));
    expect(limit({ count: 4 })).toEqual({ ok: true, retryAfter: 20 * SECOND });
    expect(limit({ count: 2 })).toEqual({ ok: false, retryAfter: 40 * SECOND });
    expect(limit({ count: 1 })).toEqual({ ok: true, retryAfter: 30 * SECOND });
    expect(() => limit({ count: 6 })).toThrow("Rate limit r count 6 exceeds 5.");
    expect(() => limit({ count: 3, reserve: false })).toThrow("Rate limit r count 3 exceeds 2.");
    const { maxReserved: _, ...any } = config;
    expect(limit({ key: "any", count: 100, config: any })).toEqual({ ok: true, retryAfter: 980 * SECOND });
  });

  test("a count that is no number of tokens is refused", () => {
    for (const count of [-1, Number.NaN, Infinity]) {
      expect(() => s.mutate((ctx) => limiter.limit(ctx, "send", { count, reserve: true }))).toThrow(/count/);
      expect(() => s.mutate((ctx) => limiter.credit(ctx, "send", { count }))).toThrow(/count/);
    }
    expect(() => s.mutate((ctx) => limiter.limit(ctx, "send", { count: 1e308, reserve: true }))).toThrow(/too large to track/);
    expect(s.rows()).toEqual([]);
  });

  test("a config in the call; a name with none is refused", () => {
    const config: RateLimitConfig = { kind: "fixed window", rate: 1, period: SECOND };
    for (const l of [new RateLimiter(component), new DefaultLimiter(component, {})]) expect(() => s.mutate((ctx) => l.limit(ctx, "nope", {} as never))).toThrow("Rate limit nope not defined. You must provide a config inline or define it in the constructor.");
    expect(s.mutate((ctx) => [limiter.limit(ctx, "ai:x", { config }), limiter.limit(ctx, "ai:x", { config }).ok, limiter.limit(ctx, "ai:y", { config }).ok])).toEqual([{ ok: true }, false, true]);
  });

  test("shards and asynchronous updates are refused by name; their defaults are not", () => {
    const with_ = (o: object) => () => s.mutate((ctx) => new RateLimiter(component).limit(ctx, "x", { config: { kind: "token bucket", rate: 5, period: SECOND, ...o } as never }));
    expect(with_({ shards: 10 })).toThrow(/Rate limit x: shards is not supported/);
    expect(with_({ applyUpdates: "asynchronously" })).toThrow(/Rate limit x: applyUpdates "asynchronously" is not supported/);
    for (const o of [{ rate: -1 }, { rate: Number.NaN }, { rate: Infinity }]) expect(with_(o)).toThrow(/rate must be a positive number/);
    expect(with_({ capacity: -1 })).toThrow(/capacity must be a positive finite number/);
    for (const period of [0, -1]) expect(with_({ period })).toThrow(/period must be a positive number/);
    expect(with_({ shards: 1, applyUpdates: "transactionally", start: null })()).toEqual({ ok: true });
  });
});

// What Convex's `_checkRateLimitInternal` and `validateRequest` answer (0.5.0).
describe.each(["token bucket", "fixed window"] as const)("a rate of 0, as of a plan that has none: %s", (kind) => {
  const config = (o: object = {}): RateLimitConfig => ({ kind, rate: 0, period: MINUTE, ...o });
  const l = new RateLimiter(component);

  test("nothing is allowed; a reservation is, for never", () => {
    for (const c of [config(), config({ capacity: 0 }), config({ rate: 5, capacity: 0 })]) {
      expect(() => s.read((ctx) => l.check(ctx, "z", { config: c }))).toThrow("Rate limit z count 1 exceeds 0.");
      expect(() => s.mutate((ctx) => l.limit(ctx, "z", { config: c, throws: true }))).toThrow("Rate limit z count 1 exceeds 0.");
      expect(s.mutate((ctx) => l.limit(ctx, "z", { config: c, count: 0 }))).toEqual({ ok: true });
    }
    expect(s.mutate((ctx) => l.limit(ctx, "r", { config: config(), reserve: true, throws: false }))).toEqual({ ok: true, retryAfter: Infinity });
    expect(s.mutate((ctx) => l.limit(ctx, "m", { config: config({ maxReserved: 1 }), reserve: true }))).toEqual({ ok: true, retryAfter: Infinity });
    expect(s.mutate((ctx) => l.limit(ctx, "m", { config: config({ maxReserved: 1 }), reserve: true }))).toEqual({ ok: false, retryAfter: Infinity });
    expect(isRateLimitError(thrown(() => s.mutate((ctx) => l.limit(ctx, "t", { config: config(), reserve: true, throws: true }))))).toBe(true);
  });

  test("a capacity is given once: the row stays, and is let go again with a rate", () => {
    const limit = (o: object = {}) => s.mutate((ctx) => l.limit(ctx, "once", { config: config({ capacity: 2, ...o }) }));
    expect([limit(), limit(), limit()]).toEqual([{ ok: true }, { ok: true }, { ok: false, retryAfter: Infinity }]);
    s.advance(400 * DAY);
    expect(limit()).toEqual({ ok: false, retryAfter: Infinity });
    expect(s.rows()).toMatchObject([{ value: 0, expiresAt: null }]);
    expect(calculateRateLimit({ value: 0, ts: T0 }, config({ capacity: 2 }), T0 + DAY, 1)).toMatchObject({ value: -1, retryAfter: Infinity });
    s.mutate((ctx) => l.credit(ctx, "once", { config: config({ capacity: 2 }) }));
    expect([limit().ok, limit().ok]).toEqual([true, false]);
    s.advance(MINUTE);
    expect(limit({ rate: 1 })).toEqual({ ok: true });
    s.advance(2 * DAY);
    expect(s.rows()).toEqual([]);
  });
});

describe("a fixed window's start", () => {
  const minute = (o: object = {}): RateLimitConfig => ({ kind: "fixed window", rate: 1, period: MINUTE, ...o });
  const limit = (config: RateLimitConfig, key = "k") => s.mutate((ctx) => new RateLimiter(component).limit(ctx, "w", { config, key }));

  test("given: the windows are aligned to it", () => {
    expect(limit(minute({ start: T0 - 45 * SECOND }))).toEqual({ ok: true });
    expect(limit(minute({ start: T0 - 45 * SECOND }))).toEqual({ ok: false, retryAfter: 15 * SECOND });
  });

  test("not given: each key has a phase of its own, within the period before now, the same again after a reset", () => {
    const after = Array.from({ length: 50 }, (_, i) => {
      expect(limit(minute(), `${i}`)).toEqual({ ok: true });
      return limit(minute(), `${i}`).retryAfter!;
    });
    expect(Math.min(...after)).toBeGreaterThan(0);
    expect(Math.max(...after)).toBeLessThanOrEqual(MINUTE);
    expect(new Set(after).size).toBeGreaterThan(45);
    expect(Math.max(...after) - Math.min(...after)).toBeGreaterThan(MINUTE / 2);
    s.mutate((ctx) => new RateLimiter(component).reset(ctx, "w", { key: "0" }));
    limit(minute(), "0");
    expect(limit(minute(), "0").retryAfter).toBe(after[0]);
  });

  test("the stored window goes on whatever `start` says next, until a reset", () => {
    limit(minute({ start: T0 - 45 * SECOND }));
    expect(limit(minute({ start: T0 - 5 * SECOND }))).toEqual({ ok: false, retryAfter: 15 * SECOND });
    s.mutate((ctx) => new RateLimiter(component).reset(ctx, "w", { key: "k" }));
    limit(minute({ start: T0 - 5 * SECOND }));
    expect(limit(minute({ start: T0 - 5 * SECOND }))).toEqual({ ok: false, retryAfter: 55 * SECOND });
  });

  test("in the future: closed until then", () => {
    expect(limit(minute({ start: T0 + 90 * SECOND }))).toEqual({ ok: false, retryAfter: 90 * SECOND });
    s.advance(90 * SECOND);
    expect(limit(minute({ start: T0 + 90 * SECOND }))).toEqual({ ok: true });
  });

  test("the GC deletes a full bucket and gives nobody a window more", () => {
    const own = new RateLimiter(eager);
    let taken = 0;
    for (let i = 0; i < 600; i++) {
      if (s.mutate((ctx) => own.limit(ctx, "w", { config: minute({ period: 2 * DAY }) })).ok) taken++;
      s.advance((2 * DAY) / 60);
    }
    expect(taken).toBeGreaterThanOrEqual(10);
    expect(taken).toBeLessThanOrEqual(11);
    s.advance(2 * DAY);
    expect(s.rows("eager")).toEqual([]);
  });
});

test("a bucket whose config gets slower still counts what was taken under the faster one, for a day", () => {
  const own = new RateLimiter(eager);
  const per = (period: number): RateLimitConfig => ({ kind: "token bucket", rate: 100, period });
  const limit = (key: string, period: number, count: number) => s.mutate((ctx) => own.limit(ctx, "plan", { key, count, config: per(period) }));
  for (const key of ["soon", "credited", "late"]) expect(limit(key, MINUTE, 100)).toEqual({ ok: true });
  s.mutate((ctx) => own.credit(ctx, "plan", { key: "credited", count: 1, config: per(MINUTE) }));
  s.advance(65 * MINUTE); // full again under the config of the last write; 4.5 tokens under the next one, as in Convex
  expect(limit("soon", DAY, 100).ok).toBe(false);
  expect([limit("soon", DAY, 5).ok, limit("soon", DAY, 4).ok]).toEqual([false, true]);
  expect([limit("credited", DAY, 6).ok, limit("credited", DAY, 5).ok]).toEqual([false, true]);
  s.advance(DAY - 65 * MINUTE + SECOND);
  expect(s.rows("eager").map((r) => r.key).sort()).toEqual(["credited", "soon"]);
  expect(limit("late", 30 * DAY, 100)).toEqual({ ok: true }); // README.md, "Buckets nobody uses"
});

describe("credit, reset, getValue", () => {
  test("credit gives tokens back up to the capacity; to a bucket nobody used, nothing", () => {
    s.mutate((ctx) => limiter.credit(ctx, "send"));
    expect(s.rows()).toEqual([]);
    s.mutate((ctx) => limiter.limit(ctx, "send", { count: 2 }));
    expect(s.mutate((ctx) => limiter.credit(ctx, "send")) ?? undefined).toBeUndefined();
    expect(s.rows()).toMatchObject([{ value: 1 }]);
    s.mutate((ctx) => limiter.credit(ctx, "send", { count: 100 }));
    expect(s.rows()).toMatchObject([{ value: 2 }]);
    // In debt: from what it is by now.
    s.mutate((ctx) => limiter.limit(ctx, "window", { count: 3 }));
    s.mutate((ctx) => limiter.limit(ctx, "window", { count: 3, reserve: true }));
    s.mutate((ctx) => limiter.credit(ctx, "window", { count: 2 }));
    expect(s.rows()[1]).toMatchObject({ value: -1 });
  });

  test("reset: of the key alone, a full bucket", () => {
    s.mutate((ctx) => [limiter.limit(ctx, "send", { key: "a", count: 2 }), limiter.limit(ctx, "send", { count: 2 })]);
    s.mutate((ctx) => limiter.reset(ctx, "send", { key: "a" }));
    expect(s.read((ctx) => [limiter.check(ctx, "send", { key: "a" }).ok, limiter.check(ctx, "send").ok])).toEqual([true, false]);
  });

  test("getValue: as stored, with the config a client calculates from", () => {
    const get = (name: "send" | "window") => s.read((ctx) => limiter.getValue(ctx, name, { sampleShards: 3 }));
    expect(get("send")).toEqual({ value: 2, ts: 0, shard: 0, config: { kind: "token bucket", rate: 6, period: MINUTE, capacity: 2, shards: 1 } });
    s.mutate((ctx) => [limiter.limit(ctx, "send", { count: 2 }), limiter.limit(ctx, "window")]);
    s.advance(5 * SECOND);
    const send = get("send");
    expect(send).toMatchObject({ value: 0, ts: T0 });
    expect(calculateRateLimit(send, send.config, s.now(), 1)).toEqual({ value: -0.5, ts: s.now(), retryAfter: 5 * SECOND, windowStart: undefined });
    const start = T0 - (T0 % MINUTE);
    expect(get("window")).toMatchObject({ value: 2, ts: start, config: { kind: "fixed window", start, capacity: 3 } });
  });

  test("calculateRateLimit: no state is a full bucket; a window not given a start begins within the period before now", () => {
    expect(calculateRateLimit(null, { kind: "token bucket", rate: 3, period: SECOND }, T0)).toEqual({ value: 3, ts: T0, retryAfter: undefined, windowStart: undefined });
    const w = calculateRateLimit(null, { kind: "fixed window", rate: 3, period: SECOND }, T0, 5);
    expect(w).toMatchObject({ value: -2, ts: w.windowStart, retryAfter: w.ts + SECOND - T0 });
    expect(w.ts).toBeGreaterThan(T0 - SECOND);
    expect(w.ts).toBeLessThanOrEqual(T0);
    expect(WEEK).toBe(7 * 24 * 60 * MINUTE);
  });
});

describe("hookAPI", () => {
  test("the key is the app's: a client's goes to its function, or is refused, or has no effect", () => {
    s.mutate((ctx) => [limiter.limit(ctx, "send", { key: "a" }), limiter.limit(ctx, "send", { key: "all", count: 2 })]);
    const value = (fn: string, args: object = {}) => (s.query(`m:${fn}`, args) as { value: number }).value;
    expect([value("hook", { key: "a" }), value("hook"), value("oneKey"), value("oneKey", { key: "a" }), value("noKey")]).toEqual([1, 2, 0, 0, 2]);
    expect(() => value("noKey", { key: "a" })).toThrow("To allow client-provided key, provide a `key` function in the hook options.");
    expect(s.call("m:time")).toBe(T0);
  });

  test("the config: the hook's own, the limiter's for the name the client gives, or the client's", () => {
    const rate = (fn: string, args: object = {}) => (s.query(`m:${fn}`, args) as { config: RateLimitConfig }).config.rate;
    expect([rate("inline"), rate("hook", { name: "window" }), rate("hook", { config: { kind: "token bucket", rate: 9, period: 1 } })]).toEqual([1, 3, 9]);
    expect(() => rate("hook", { name: "nope" })).toThrow(/Rate limit nope not defined/);
  });
});

test("in an action every call is a Promise, and undefined options are not sent", async () => {
  const calls: unknown[] = [];
  const run = async (_fn: unknown, args: unknown) => (calls.push(args), { ok: true });
  const ctx = { runMutation: run, runQuery: run };
  const all = [limiter.limit(ctx, "send", { key: undefined, count: 1 }), limiter.check(ctx, "send"), limiter.credit(ctx, "send"), limiter.reset(ctx, "send"), limiter.getValue(ctx, "send")];
  for (const x of all) expect(x).toBeInstanceOf(Promise);
  expect(await Promise.all(all)).toEqual([{ ok: true }, { ok: true }, undefined, undefined, { ok: true }]);
  const config = limiter.limits!.send;
  expect(calls).toStrictEqual([{ count: 1, name: "send", config }, { name: "send", config }, { count: 1, name: "send", config }, { name: "send" }, { name: "send", config }]);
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
