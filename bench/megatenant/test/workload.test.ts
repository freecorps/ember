// The harness's workload pieces (#233): the PRNG, nearest-rank percentiles, the open-loop driver, the counter deltas.

import { describe, expect, it } from "vitest";
import { counterDelta } from "../harness.ts";
import { latency, percentile, spread } from "../stats.ts";
import { openLoop, workloadRng } from "../workload.ts";

describe("workload PRNG", () => {
  it("has no short cycle: 1M draws are nearly all distinct", () => {
    const rng = workloadRng(233);
    const seen = new Set<number>();
    for (let i = 0; i < 1_000_000; i++) seen.add(rng.next());
    // 32-bit outputs: about n² / 2³³ ≈ 116 birthday collisions are expected; a cycle under 1M would leave far fewer.
    expect(seen.size).toBeGreaterThan(999_000);
  });

  it("is deterministic per seed", () => {
    const a = workloadRng(7);
    const b = workloadRng(7);
    const c = workloadRng(8);
    const xs = Array.from({ length: 5 }, () => a.next());
    expect(Array.from({ length: 5 }, () => b.next())).toEqual(xs);
    expect(Array.from({ length: 5 }, () => c.next())).not.toEqual(xs);
  });
});

describe("percentiles (nearest rank)", () => {
  it("picks the value at rank ceil(p · n)", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 0.5)).toBe(50);
    expect(percentile(xs, 0.99)).toBe(99);
    expect(percentile(xs, 1)).toBe(100);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
    expect(percentile([5], 0.01)).toBe(5);
    expect(() => percentile([], 0.5)).toThrow(RangeError);
    expect(() => percentile([1], 0)).toThrow(RangeError);
  });

  it("latency sorts numerically and is null without samples", () => {
    expect(latency([10, 9, 100, 2])).toEqual({ n: 4, p50: 9, p95: 100, p99: 100, max: 100 });
    expect(latency([])).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null });
  });

  it("spread: median and range, nulls dropped", () => {
    expect(spread([3, 1, 2])).toEqual({ median: 2, min: 1, max: 3, n: 3 });
    expect(spread([4, null, 1])).toEqual({ median: 2.5, min: 1, max: 4, n: 2 });
    expect(spread([null, undefined])).toBeNull();
  });
});

describe("open loop", () => {
  it("sends at the target rate and measures from the intended send time", async () => {
    const r = await openLoop({ rate: 200, ms: 300, maxInFlight: 100, fire: () => new Promise((ok) => setTimeout(ok, 5)) });
    expect(r.intended).toBe(60);
    expect(r.sent).toBe(60);
    expect(r.ok).toBe(60);
    expect(r.ms.p50).toBeGreaterThanOrEqual(4);
    expect(r.saturatedBy).toEqual([]);
  });

  it("a server that keeps the rate but queues the arrivals is saturated", async () => {
    // Every request takes 150 ms: the throughput holds (enough in flight) but each one waits past SATURATED_MS.
    const r = await openLoop({ rate: 100, ms: 200, maxInFlight: 100, fire: () => new Promise((ok) => setTimeout(ok, 150)) });
    expect(r.saturatedBy).toContain("p50 > 100 ms");
  });

  it("a server slower than the rate shows up as latency and saturation, not as a lower rate", async () => {
    // One request in flight, each takes 20 ms, 200/s asked: requests queue behind each other and the wait counts.
    const r = await openLoop({ rate: 200, ms: 200, maxInFlight: 1, fire: () => new Promise((ok) => setTimeout(ok, 20)) });
    expect(r.saturated).toBe(true);
    expect(r.saturatedBy).toContain("achieved < 95 % of target");
    expect(r.ms.max!).toBeGreaterThan(100);
    expect(r.achievedPerSecond).toBeLessThan(0.95 * 200);
  });

  it("counts errors apart, with their own latency", async () => {
    const r = await openLoop({ rate: 100, ms: 100, maxInFlight: 10, fire: (i) => (i % 2 ? Promise.reject(new Error("boom")) : Promise.resolve()) });
    expect(r.errors).toBe(5);
    expect(r.ok).toBe(5);
    expect(r.errorMs.n).toBe(5);
    expect(r.firstErrors).toEqual(["boom", "boom", "boom"]);
  });
});

describe("engine counters", () => {
  const c = (w: number, insert = 0) => ({ rowsWritten: w, rowsRead: 0, batches: 1, sql: { select: [0, 0, 0], insert: [insert, 0, insert], update: [0, 0, 0], delete: [0, 0, 0], other: [0, 0, 0], transactions: 1 } }) as never;

  it("sums deltas over shards", () => {
    const { delta, restarted } = counterDelta(new Map([["a", c(10, 1)], ["b", c(5)]]), new Map([["a", c(30, 4)], ["b", c(6)]]));
    expect(restarted).toEqual([]);
    expect(delta.rowsWritten).toBe(21);
    expect(delta.sql.insert).toEqual([3, 0, 3]);
  });

  it("a counter going backwards is a restart: the new instance's counters count from 0", () => {
    const r = counterDelta(new Map([["a", c(10, 5)]]), new Map([["a", c(30, 2)]]));
    expect(r.restarted).toEqual(["a"]);
    expect([r.delta.rowsWritten, r.delta.sql.insert[0]]).toEqual([30, 2]);
    expect(counterDelta(new Map(), new Map([["a", c(3)]])).restarted).toEqual(["a"]);
  });
});
