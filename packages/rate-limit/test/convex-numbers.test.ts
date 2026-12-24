// `/convex` answers what @convex-dev/rate-limiter 0.5.0 does for any number in a config (#239): a negative rate, a period of 0, `NaN`.
// The same calls go to the published package, over a table in memory, and to the entry, over the real engine.
import { componentsOf, composeApp, createEngine, defineApp, defineSchema, mutationGeneric, type MutationCtx } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { calculateRateLimit, DAY, isRateLimitError, rateLimiter, RateLimiter, type RateLimitConfig } from "../src/convex.ts";

type Row = { _id: string; name: string; key?: string; shard: number; value: number; ts: number };
type Update = { existing?: Row | null; value: number; ts: number };
// (What its functions run: the package does not export them.)
const require = createRequire(import.meta.url);
const dist = join(dirname(require.resolve("@convex-dev/rate-limiter/package.json")), "dist");
const convex = (await import(join(dist, "component/internal.js"))) as {
  checkRateLimitOrThrow(db: unknown, args: object): Promise<{ status: Answer; updates: Update[] }>;
  creditRateLimitSharded(db: unknown, args: object): Promise<Array<{ doc: Row; value: number; ts: number }>>;
};
const shared = (await import(join(dist, "shared.js"))) as { calculateRateLimit: typeof calculateRateLimit };
type Answer = { ok: boolean; retryAfter?: number };

const T0 = 1_700_000_000_000;
const app = defineApp().use(rateLimiter);
const limiter = new RateLimiter(componentsOf(app).rateLimiter);
let op: (ctx: MutationCtx) => unknown;
/** One bucket in both, at the same moment. */
function both() {
  let row: Row | null = null;
  const db = { query: () => ({ withIndex: () => ({ unique: async () => row }) }) };
  const composed = composeApp({ schema: defineSchema({ tables: {} }), functions: { m: { run: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }) } }, app });
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => Date.now() });
  engine.migrate();
  let jobs: Array<{ runAt: number; fn: string; args: unknown }> = [];
  const ember = (f: typeof op): unknown => {
    op = f;
    const r = engine.runMutation("m:run", {});
    jobs.push(...r.scheduled);
    return r.value;
  };
  const put = (u: Update | undefined) => void (u && (row = { _id: "1", name: "x", shard: 0, value: u.value, ts: u.ts }));
  return {
    async limit(o: { config: RateLimitConfig; count?: number; reserve?: boolean; throws?: boolean }) {
      return {
        convex: await said(async () => {
          const { status, updates } = await convex.checkRateLimitOrThrow(db, { name: "x", ...o });
          put(updates[0]);
          return status;
        }),
        ember: await said(async () => ember((ctx) => limiter.limit(ctx, "x", o)) as Answer),
      };
    },
    async credit(count: number, config: RateLimitConfig) {
      const to = (await convex.creditRateLimitSharded(db, { name: "x", count, config }))[0];
      const run = () => ember((ctx) => limiter.credit(ctx, "x", { count, config }));
      // (Convex writes `NaN`, from which every later call throws. Ember refuses to, as `limit` does in both.)
      if (to && !(Number.isFinite(to.value) && Number.isFinite(to.ts))) return void expect(run).toThrow("is too large to track.");
      put(to);
      run();
    },
    rows: () => ({ convex: row && { value: row.value, ts: row.ts }, ember: (driver.exec(`SELECT "value", "ts" FROM "rateLimiter$rateLimits"`).rows[0] ?? null) as { value: number; ts: number } | null }),
    advance(ms: number) {
      vi.setSystemTime(Date.now() + ms);
      for (const j of jobs.filter((x) => x.runAt <= Date.now())) {
        jobs = jobs.filter((x) => x !== j);
        jobs.push(...engine.runMutation(j.fn, j.args as object).scheduled);
      }
    },
  };
}
/** The answer, or that it is refused: by the limit (its data), or as a call that makes no sense. */
async function said(f: () => Promise<Answer>): Promise<{ ok: boolean | "limited" | "error"; retryAfter: number | undefined }> {
  try {
    const { ok, retryAfter } = await f();
    return { ok, retryAfter };
  } catch (e) {
    return isRateLimitError(e) ? { ok: "limited", retryAfter: e.data.retryAfter } : { ok: "error", retryAfter: undefined };
  }
}
/** Ember's wait is Convex's, in whole ms. */
const isWait = (ember: number | undefined, convex: number | undefined) =>
  ember === undefined || convex === undefined || !Number.isFinite(convex) ? Object.is(ember, convex) : Math.abs(ember) >= Math.abs(convex) - 1e-6 && Math.abs(ember - convex) < 1.001 && Number.isInteger(ember);

function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { of: <T>(all: readonly T[]) => all[Math.floor(next() * all.length)]! };
}
const NUMBERS = [3, 1, 5, 0, -1, -4, NaN, Infinity, -Infinity, 0.5];
// (A power of 2, so that both are exact whichever way they multiply.)
const PERIOD = 1024;

beforeEach(() => void vi.useFakeTimers({ now: T0, toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const FROM = Number(process.env.EMBER_TEST_SEED ?? 0);
test.each(Array.from({ length: 12 }, (_, i) => FROM + i))("any config, one after the other: block %i", async (block) => {
  const seen = new Set<unknown>();
  for (let seed = block * 100; seed < block * 100 + 60; seed++) {
    const r = random(seed);
    const t = both();
    const isOdd = seed % 2 > 0;
    const config = (): RateLimitConfig => {
      const n = (usual: readonly number[]) => (isOdd && r.of([true, false, false]) ? r.of(NUMBERS) : r.of(usual));
      const kind = r.of(["token bucket", "fixed window"] as const);
      const capacity = r.of([undefined, n([2, 5, 0, -1, -3])]);
      const maxReserved = r.of([undefined, undefined, n([0, 2, -1])]);
      return { kind, rate: n([1, 3, 0, -1, -2]), period: isOdd ? r.of([PERIOD, PERIOD, PERIOD, 0, -PERIOD, NaN, Infinity]) : PERIOD, ...(capacity !== undefined && { capacity }), ...(maxReserved !== undefined && { maxReserved }), ...(kind === "fixed window" && { start: T0 + r.of([-300, 0, -5000, 700, 3000]) }) } as RateLimitConfig;
    };
    let c = config();
    for (let i = 0; i < 8; i++) {
      if (r.of([true, false, false, false])) c = config();
      const o = { config: c, count: r.of([1, 0, 2, 1]), reserve: r.of([false, true]), throws: r.of([false, false, true]) };
      const at = JSON.stringify({ seed, i, o, rate: String(c.rate), capacity: String(c.capacity), period: String(c.period), before: t.rows() });
      const a = await t.limit(o);
      expect(a.ember.ok, at).toBe(a.convex.ok);
      expect(isWait(a.ember.retryAfter, a.convex.retryAfter), `${at}: ${a.ember.retryAfter} for ${a.convex.retryAfter}`).toBe(true);
      seen.add(a.convex.ok);
      if (r.of([true, false, false])) await t.credit(r.of([1, 0, 3]), c);
      const rows = t.rows();
      expect(rows.ember, at).toEqual(rows.convex);
      t.advance(r.of([0, 1, 512, 1024, 5000]));
    }
  }
  expect([...seen].sort()).toEqual(["error", "limited", false, true].sort());
});

describe("a limit that a row of the app has", () => {
  const per = (n: number): RateLimitConfig => ({ kind: "fixed window", rate: n, period: DAY, capacity: n, start: T0 });

  test("below 0, or no number: every call throws, as in Convex, and writes nothing", async () => {
    for (const n of [-1, -0.5, NaN, Infinity]) {
      const t = both();
      const a = await t.limit({ config: per(n) });
      expect([n, a.convex.ok, a.ember.ok]).toEqual([n, "error", "error"]);
      expect(t.rows()).toEqual({ convex: null, ember: null });
    }
  });

  test("tokens that are taken away with time stay away: the row is not deleted as that of a full bucket", async () => {
    const t = both();
    const config: RateLimitConfig = { kind: "token bucket", rate: -1, period: DAY, capacity: 3 };
    expect(await t.limit({ config })).toEqual({ convex: { ok: true }, ember: { ok: true } });
    t.advance(30 * DAY);
    expect(t.rows().ember).toEqual({ value: 2, ts: T0 });
    const a = await t.limit({ config });
    expect(a).toEqual({ convex: { ok: false, retryAfter: -29 * DAY }, ember: { ok: false, retryAfter: -29 * DAY } });
  });
});

test("calculateRateLimit, on a client", () => {
  for (const kind of ["token bucket", "fixed window"] as const)
    for (const rate of NUMBERS)
      for (const capacity of [undefined, 2, -1, NaN])
        for (const period of [PERIOD, 0, -PERIOD])
          for (const existing of [null, { value: 1, ts: T0 - 1500 }, { value: NaN, ts: T0 - 10 }, { value: -2, ts: T0 }]) {
            const c = { kind, rate, period, ...(capacity !== undefined && { capacity }), ...(kind === "fixed window" && { start: T0 - 100 }) } as RateLimitConfig;
            const [ember, theirs] = [calculateRateLimit, shared.calculateRateLimit].map((f) => f(existing, c, T0, 1));
            const at = JSON.stringify([kind, String(rate), String(capacity), period, existing]);
            expect({ ...ember, retryAfter: 0 }, at).toEqual({ ...theirs, retryAfter: 0 });
            expect(isWait(ember!.retryAfter, theirs!.retryAfter), `${at}: ${ember!.retryAfter} for ${theirs!.retryAfter}`).toBe(true);
          }
});
