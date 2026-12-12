/**
 * Colo coalescing (#217 b6; docs/design/auth-refresh.md §3.4, §5, §12 row b6): N isolates (`RefreshPath`s) over one fake
 * colo cache and one fake Auth DO, on vitest's fake clock, with DO and cache calls that take time, so fetches are
 * really in flight while other requests arrive and two stale isolates can both read the DO before either answer is put.
 *
 * WebCrypto runs on Node's thread pool, outside the fake clock: every crypto call is counted, and the clock moves only
 * once none is pending (`settle`), so crypto takes no simulated time and every run is the same. Bounds are counts and
 * simulated times; nothing is measured against the wall clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefreshPath } from "../../src/refresh/worker-path.ts";
import { FakeAuth, FakeCache, makePath, T0, type Clock } from "./refresh-fake-do.ts";

const A = 10_000;
const subtle = crypto.subtle as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
const METHODS = ["sign", "verify", "digest", "importKey", "deriveKey", "deriveBits", "exportKey", "encrypt", "decrypt"];
// The real methods, read once at import: a wrapper is never mistaken for one, whatever ran before.
const originals = new Map(METHODS.map((m) => [m, subtle[m]!] as const));
let pending = 0;

beforeEach(() => {
  for (const m of METHODS) {
    const orig = originals.get(m)!;
    subtle[m] = (...a: unknown[]) => {
      pending++;
      return orig.apply(crypto.subtle, a).finally(() => pending--);
    };
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  for (const [m, f] of originals) subtle[m] = f;
});

/** Lets every pending crypto call and what it continues run to its next timer (two quiet turns in a row). */
async function settle() {
  for (let quiet = 0; quiet < 2; ) {
    await new Promise((r) => setImmediate(r));
    quiet = pending === 0 ? quiet + 1 : 0;
  }
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The numbers the design note records (vitest's console buffering runs on the faked timers). */
const report = (line: string) => void process.stdout.write(`${line}\n`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Sim = {
  isolates: number;
  sessions: number;
  /** Per-session refresh interval. */
  intervalMs: number;
  durationMs: number;
  rowsPerS: number;
  /** One DO round trip (half before its read, half after), and one colo read or write. */
  doMs: number;
  coloMs: number;
  seed: number;
};

/** Runs `o`; per request: when it arrived, when it was answered, whether the Worker minted. */
async function simulate(o: Sim) {
  const clock: Clock = {
    get t() {
      return Date.now();
    },
  } as Clock;
  const fake = await new FakeAuth(clock).init();
  const cache = new FakeCache(clock);
  cache.delayMs = o.coloMs;
  const half = o.doMs / 2;
  const inv = fake.invalidations.bind(fake);
  const key = fake.signingKey.bind(fake);
  const slow =
    <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
    async (...a: A) => {
      await sleep(half);
      const r = await f(...a);
      await sleep(half);
      return r;
    };
  fake.invalidations = slow(inv);
  fake.signingKey = slow(key);
  const tokens = Array.from({ length: o.sessions }, (_, i) => `tok-${String(i).padStart(4, "0")}-abcdefghijklmnopqrstuvwxyz`);
  const tokenIdx = new Map(tokens.map((t, i) => [t, i] as const));
  fake.answerHeaders = async (req) => {
    const i = tokenIdx.get(req.headers.get("authorization")?.slice(7) ?? "") ?? -1;
    if (i < 0) throw new Error(`sim: a DO request without a known bearer (${req.url})`);
    await sleep(o.doMs);
    return { "x-ember-refresh": await fake.grant(tokens[i]!, { sid: `s${i}`, sub: `u${i}` }) };
  };
  const pick = rng(o.seed);
  // Production's waits, on the faked timers and Date: the simulation measures how often they run out (§5's table).
  const paths: RefreshPath[] = Array.from({ length: o.isolates }, (_, i) =>
    makePath(fake, clock, { cache: () => cache, instance: "auth", now: () => Date.now(), random: rng(o.seed * 1000 + i), hold: { ms: 10_000, jitterMs: 0 }, waits: "production" }),
  );
  const ctx = { waitUntil: () => undefined };
  const grants: Array<string | null> = tokens.map(() => null);
  // Concurrent requests share an isolate's stats, so a request is attributed by its answer: the fake DO's body is
  // `from-the-do`, a Worker mint is a JWT.
  const log: Array<{ at: number; done: number; minted: boolean }> = [];
  const start = Date.now();
  const end = start + o.durationMs;
  // The feed: rows of unrelated keys at a steady rate.
  if (o.rowsPerS > 0) {
    // A batch a second, so the clock has fewer stops.
    const write = () => {
      fake.advance(o.rowsPerS);
      if (Date.now() < end) setTimeout(write, 1_000);
    };
    setTimeout(write, 1_000);
  }
  for (let i = 0; i < o.sessions; i++) {
    const next = (delay: number) =>
      setTimeout(() => {
        const at = Date.now();
        if (at >= end) return;
        const path = paths[Math.floor(pick() * o.isolates)]!;
        const headers: Record<string, string> = { authorization: `Bearer ${tokens[i]}` };
        if (grants[i]) headers["x-ember-grant"] = grants[i]!;
        void path.send(new Request("https://app.test/api/auth/token", { headers }), {}, ctx, undefined).then(async (r) => {
          const g = r.headers.get("set-auth-grant");
          if (g) grants[i] = g;
          const { token } = (await r.json()) as { token: string };
          log.push({ at, done: Date.now(), minted: token !== "from-the-do" });
        });
        next(o.intervalMs);
      }, delay);
    next(Math.floor(pick() * o.intervalMs));
  }
  while (Date.now() < end + 2_000 && vi.getTimerCount() > 0) {
    vi.advanceTimersToNextTimer();
    await settle();
  }
  const fallbacks: Record<string, number> = {};
  for (const p of paths) for (const [k, v] of Object.entries(p.stats.refreshFallbacks)) if (v) fallbacks[k] = (fallbacks[k] ?? 0) + v;
  return { log, fake, cache, fallbacks };
}

describe("colo coalescing (§3.4)", () => {
  it("DO feed reads per colo per A/2 stay within 1 + I_c·δ/(A/4); two stale isolates can both read the DO", async () => {
    // 20 busy isolates in one colo; δ = the DO round trip plus the colo put = 60 ms.
    const o: Sim = { isolates: 20, sessions: 100, intervalMs: 500, durationMs: 120_000, rowsPerS: 0, doMs: 50, coloMs: 10, seed: 7 };
    const { log, fake, fallbacks } = await simulate(o);
    // Every request after a session's first grant is served by the Worker.
    expect({ fallbacks, viaDo: log.filter((r) => !r.minted).length, doPath: fake.calls.handle }).toEqual({ fallbacks: { "no-grant": o.sessions }, viaDo: o.sessions, doPath: o.sessions });
    const windows = o.durationMs / (A / 2);
    const perWindow = fake.calls.invalidations / windows;
    const bound = 1 + (o.isolates * (o.doMs + o.coloMs)) / (A / 4);
    expect(perWindow).toBeLessThanOrEqual(bound);
    // Above one: some windows held two reads, stale isolates that both read the DO before either answer was put.
    expect(fake.calls.invalidations).toBeGreaterThan(windows);
    // Without the colo tier every isolate reads once per A/2 (≈ 20 per window).
    expect(perWindow).toBeLessThan(o.isolates / 4);
    // Keys: one per cold isolate, none from the colo.
    expect(fake.calls.signingKey).toBe(o.isolates);
    report(`b6 coalescing: ${fake.calls.invalidations} DO page reads in ${windows} windows of A/2 = ${perWindow.toFixed(2)} per window (bound ${bound.toFixed(2)})`);
  }, 120_000);

  // §5's table (50 isolates, one colo, 200 sessions, 23 rows/s): a colo read 10 ms, a DO read 100 ms. The table's
  // simulation published a DO answer at once and modelled no in-flight joiners; here both are real, so the shares
  // may be higher, as §5 says (measured, seed 11: 0.1 / 2.3 / 9.0 / 19.9 / 43.1 / 88.9 % wait; recorded in the
  // note's b6 appendix). The DO path stays first grants only.
  // `waits`: §5's table. `viaDo`: the share of waits that read the DO, as measured at seed 11 (the appendix's numbers).
  const TABLE: Record<number, { waits: number; viaDo: number }> = {
    3_000: { waits: 0.001, viaDo: 0.33 },
    6_000: { waits: 0.023, viaDo: 0.03 },
    10_000: { waits: 0.088, viaDo: 0.06 },
    15_000: { waits: 0.174, viaDo: 0.03 },
    30_000: { waits: 0.386, viaDo: 0.04 },
    270_000: { waits: 0.906, viaDo: 0.25 },
  };
  /**
   * The share of waits allowed against §5's row: 25 % above it (plus half a point, for the 0.1 % row), capped at 5
   * points above it: a regression shows in every row (the 3 s row at 0.6 %, not 10 %), and the higher shares the
   * in-flight joiners bring (§5) still pass.
   */
  const waitBound = (row: number) => Math.min(row * 1.25 + 0.005, row + 0.05);
  for (const [interval, row] of Object.entries(TABLE)) {
    it(`share of waits at a ${Number(interval) / 1000} s refresh interval, against §5's table (${(row.waits * 100).toFixed(1)} %)`, async () => {
      const intervalMs = Number(interval);
      const o: Sim = { isolates: 50, sessions: 200, intervalMs, durationMs: Math.max(120_000, intervalMs * 8), rowsPerS: 23, doMs: 100, coloMs: 10, seed: 11 };
      const { log, fake, fallbacks } = await simulate(o);
      expect({ fallbacks, doPath: fake.calls.handle }).toEqual({ fallbacks: { "no-grant": o.sessions }, doPath: o.sessions });
      const served = log.filter((r) => r.minted);
      const waited = served.filter((r) => r.done > r.at);
      // A wait that took a DO round trip (o.doMs) read the DO; one colo read or two take 10–20 ms.
      const viaDo = waited.filter((r) => r.done - r.at >= o.doMs);
      const share = waited.length / served.length;
      const mean = waited.reduce((s, r) => s + r.done - r.at, 0) / Math.max(1, waited.length);
      report(
        `b6 §5 row ${intervalMs / 1000} s: ${served.length} served, waits ${(share * 100).toFixed(1)} % (table ${(row.waits * 100).toFixed(1)} %), ` +
          `mean wait ${mean.toFixed(0)} ms, waits with a DO read ${((viaDo.length / Math.max(1, waited.length)) * 100).toFixed(0)} %`,
      );
      // No wait is longer than the two tiers' bound (§3.6), and the shares stay near the table's.
      expect(Math.max(0, ...waited.map((r) => r.done - r.at))).toBeLessThanOrEqual(500);
      expect(share).toBeLessThanOrEqual(waitBound(row.waits));
      // The DO-read share, where there are enough waits to speak of one: within 3 points of the measured one.
      if (waited.length >= 100) expect(viaDo.length / waited.length).toBeLessThanOrEqual(row.viaDo + 0.03);
    }, 120_000);
  }
});
