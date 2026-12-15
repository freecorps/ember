// `bun test docs/spikes/remote/auth-r8/stats.test.ts`: the c4a-11 pairs' stratified test (D-113), on synthetic samples.
import { describe, expect, test } from "bun:test";
import { detectableShift, hlShift, mannWhitney, pair, shiftInterval, stratifiedPair, stratifiedSelfTest, stratifiedTables } from "./stats.ts";

/** Synthetic latencies: shard k adds `3k` ms (placement), `shift` ms for the class, σ `sd` Gaussian noise, whole ms. */
function synth(seed: number, counts: number[], shift: number, sd = 5) {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const v: number[] = [];
  const k: number[] = [];
  counts.forEach((c, shard) => {
    for (let j = 0; j < c; j++) {
      v.push(Math.round(200 + 3 * shard + shift + sd * Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd())));
      k.push(shard);
    }
  });
  return { v, k };
}

const UNEVEN = [50, 50, 50, 50, 200, 200, 200, 200];
const FLAT = Array.from({ length: 8 }, () => 125);

describe("stratified c4a-11 pairs (van Elteren)", () => {
  test("the dry run's self-test passes", () => {
    const r = stratifiedSelfTest();
    expect(r.ok).toBe(true);
    expect(r.checks.placement!.unstratified.distinguishable).toBe(true);
    expect(r.checks.placement!.stratified.distinguishable).toBe(false);
    expect(r.checks.shift!.stratified.distinguishable).toBe(true);
  });

  test("one stratum is the unstratified test", () => {
    const a = synth(1, [300], 1);
    const b = synth(2, [300], 0);
    const s = stratifiedPair(a.v, a.k, b.v, b.k);
    expect(s.z).toBe(pair(a.v, b.v).z);
    expect(s.p).toBe(pair(a.v, b.v).p);
    expect(s.strataUsed).toBe(1);
  });

  test("placement alone: distinguishable unstratified, at most ≈ alpha stratified, over 200 draws", () => {
    let unstratified = 0;
    let stratified = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const a = synth(1000 + seed, UNEVEN, 0);
      const b = synth(5000 + seed, [...UNEVEN].reverse(), 0);
      if (pair(a.v, b.v).distinguishable) unstratified++;
      if (stratifiedPair(a.v, a.k, b.v, b.k).distinguishable) stratified++;
    }
    expect(unstratified).toBe(200);
    // alpha = 0.01: 2 of 200 expected; 6 is far in the tail of Binomial(200, 0.01) (P ≈ 0.005).
    expect(stratified).toBeLessThanOrEqual(6);
  });

  test("a real per-class shift reads distinguishable stratified, over 50 draws", () => {
    let hits = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const a = synth(9000 + seed, FLAT, 2);
      const b = synth(9500 + seed, FLAT, 0);
      if (stratifiedPair(a.v, a.k, b.v, b.k).distinguishable) hits++;
    }
    expect(hits).toBe(50);
  });

  test("a shift on uneven mixes: stratified reads the shift's sign and size, unstratified the placement's", () => {
    // `a` 2 ms slower within every shard but mostly on the fast shards: the unstratified difference has the wrong sign.
    const a = synth(77, [...UNEVEN].reverse(), 2);
    const b = synth(78, UNEVEN, 0);
    const u = pair(a.v, b.v);
    const s = stratifiedPair(a.v, a.k, b.v, b.k);
    expect(u.diffMs!).toBeLessThan(0);
    expect(s.distinguishable).toBe(true);
    expect(s.z).toBeGreaterThan(0);
    expect(s.diffMs!).toBeGreaterThan(1);
    expect(s.diffMs!).toBeLessThan(3);
  });

  test("a stratum one class lacks is skipped, not tested", () => {
    const s = stratifiedPair([1, 2, 3, 9], [0, 0, 0, 5], [1, 2, 3], [0, 0, 0]);
    expect(s.skipped).toEqual([5]);
    expect(s.n).toEqual([3, 3]);
    expect(() => stratifiedPair([1], [], [1], [0])).toThrow();
  });

  test("mannWhitney's sigma is the null σ of U (no ties: √(n1·n2·(N+1)/12))", () => {
    expect(mannWhitney([1, 2, 3], [4, 5]).sigma).toBeCloseTo(Math.sqrt((3 * 2 * 6) / 12), 12);
  });

  test("tables: by directory shard for every pair, by home shard for the pairs with elsewhere; null without attribution", () => {
    const samples = { here: [10, 11, 12, 13], elsewhere: [10, 12, 14, 16], unknown: [9, 10, 11, 12] };
    const attr = {
      here: { i: [0, 1, 0, 1], pos: [0, 3, 6, 9], dir: [0, 1, 0, 1], home: [0, 1, 0, 1] },
      elsewhere: { i: [0, 1, 0, 1], pos: [1, 4, 7, 10], dir: [0, 1, 0, 1], home: [1, 0, 1, 0] },
      unknown: { i: [0, 1, 0, 1], pos: [2, 5, 8, 11], dir: [0, 1, 0, 1], home: [null, null, null, null] },
    };
    const t = stratifiedTables(samples, attr) as Record<string, { byDir: { strataUsed: number }; byHome?: { strataUsed: number } }>;
    expect(Object.keys(t).sort()).toEqual(["elsewhereVsHere", "elsewhereVsUnknown", "hereVsUnknown"]);
    expect(t.hereVsUnknown!.byHome).toBeUndefined();
    expect(t.elsewhereVsUnknown!.byHome!.strataUsed).toBe(2);
    expect(stratifiedTables(samples, undefined)).toBeNull();
  });
});

describe("the size of a pair's difference (#444's review)", () => {
  test("Hodges–Lehmann shift: the median of every pairwise difference", () => {
    expect(hlShift([10, 11, 12], [1, 2, 3])).toBe(9);
    expect(hlShift([1, 2], [1, 2])).toBe(0);
  });

  test("the interval covers a known class shift under uneven placement, and 0 when there is none", () => {
    const a = synth(31, UNEVEN, 4);
    const b = synth(32, [...UNEVEN].reverse(), 0);
    const ci = shiftInterval(a.v, a.k, b.v, b.k, { reps: 300, seed: 7 });
    expect(ci.lowMs).toBeLessThan(4);
    expect(ci.highMs).toBeGreaterThan(4);
    expect(ci.lowMs).toBeGreaterThan(0);
    const c = synth(33, UNEVEN, 0);
    const d = synth(34, [...UNEVEN].reverse(), 0);
    const ci0 = shiftInterval(c.v, c.k, d.v, d.k, { reps: 300, seed: 7 });
    expect(ci0.lowMs).toBeLessThan(0);
    expect(ci0.highMs).toBeGreaterThan(0);
  });

  test("no stratum with both classes: no shift and no interval, and no detectable shift", () => {
    const ci = shiftInterval([1, 2, 3], [0, 0, 0], [4, 5, 6], [1, 1, 1], { reps: 10 });
    expect([ci.shiftMs, ci.lowMs, ci.highMs, ci.strata]).toEqual([null, null, null, 0]);
    expect(detectableShift([1, 2, 3], [0, 0, 0], [4, 5, 6], [1, 1, 1], { reps: 5, maxMs: 1 }).mdeMs).toBeNull();
  });

  test("the detectable shift: no power at 0, 80 % at a shift a 5 ms noise and 125 samples per shard resolve", () => {
    const a = synth(41, FLAT, 0);
    const b = synth(42, FLAT, 0);
    const d = detectableShift(a.v, a.k, b.v, b.k, { reps: 100, seed: 3, stepMs: 0.25, maxMs: 3 });
    expect(d.curve["0.0"]!).toBeLessThanOrEqual(0.05);
    // σ 5 ms, 1,000 per class: the rank test's 80 % / α 0.01 shift is ≈ 3.4·σ·√(2/1000)·√(π/3) ≈ 0.78 ms.
    expect(d.mdeMs).not.toBeNull();
    expect(d.mdeMs!).toBeGreaterThanOrEqual(0.5);
    expect(d.mdeMs!).toBeLessThanOrEqual(1.25);
  });
});
