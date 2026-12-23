// The harness's workload pieces (#233): the PRNG and the operation plan, nearest-rank percentiles, the open-loop driver
// and its saturation criteria, CPU per operation, the counter deltas, the run loop.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { counterDelta } from "../harness.ts";
import { collectRuns, retryWithTimeout, summarize } from "../runs.ts";
import { cpuPerOp, latency, marginalCpuUs, percentile, spread } from "../stats.ts";
import { ArrivalResults, intendedArrivals, markRelativeSaturation, openLoop, POST_LAG_S, workloadPlan, workloadRng, type WorkloadShape } from "../workload.ts";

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

describe("workload plan", () => {
  const shape: WorkloadShape = { tenants: 16, boards: 10, lines: 15, customers: (t) => 60 + t, products: (t) => 12 + t, orders: (t) => 3_000 + t, invoices: (t) => 2_400 + t };
  const rates = { create: 150, post: 75 };
  const sequence = (seed: number, order: "streams" | "interleaved") => {
    const p = workloadPlan(seed, shape, rates);
    const n = 600;
    const out: Record<string, unknown[]> = { create: [], post: [], list: [], dashboard: [], step: [] };
    const draw = (i: number) => {
      out.create!.push(p.create(i));
      out.post!.push(p.post(i));
      out.list!.push(p.list(i));
      out.dashboard!.push(p.dashboard(i));
      out.step!.push(p.step(2, i));
    };
    if (order === "interleaved") for (let i = 0; i < n; i++) draw(i);
    else {
      // Stream by stream, arrivals backwards: what a run with other timing would ask in another order.
      for (let i = n - 1; i >= 0; i--) out.create!.unshift(p.create(i));
      for (let i = n - 1; i >= 0; i--) out.post!.unshift(p.post(i));
      for (let i = n - 1; i >= 0; i--) out.list!.unshift(p.list(i));
      for (let i = n - 1; i >= 0; i--) out.dashboard!.unshift(p.dashboard(i));
      for (let i = n - 1; i >= 0; i--) out.step!.unshift(p.step(2, i));
    }
    return out;
  };

  it("the same seed gives the same operation sequence, whatever order the streams draw in", () => {
    const a = sequence(233, "interleaved");
    expect(sequence(233, "interleaved")).toEqual(a);
    expect(sequence(233, "streams")).toEqual(a);
    expect(sequence(234, "interleaved").create).not.toEqual(a.create);
  });

  it("posts bill the create due POST_LAG_S before them, each once; earlier ones a seed order not invoiced", () => {
    const p = workloadPlan(233, shape, rates);
    const posts = Array.from({ length: 2_000 }, (_, i) => p.post(i));
    const lag = POST_LAG_S * rates.post;
    for (const [i, op] of posts.entries()) {
      if (i < lag) {
        expect(op.create).toBeNull();
      } else {
        expect(op.create).toBe((i - lag) * 2);
        expect(op.tenant).toBe(p.create(op.create!).tenant);
      }
      expect(op.order).toBeGreaterThanOrEqual(shape.invoices(op.tenant));
      expect(op.order).toBeLessThan(shape.orders(op.tenant));
    }
  });

  it("a list's second arrival reads the next page of the first one's list", () => {
    const p = workloadPlan(7, shape, rates);
    for (let i = 0; i < 300; i += 3) {
      const a = p.list(i);
      const b = p.list(i + 1);
      expect(a).toMatchObject({ kind: "status", continues: null });
      expect(b).toEqual({ ...a, continues: i });
      expect(p.list(i + 2).kind).toBe("invoices");
    }
  });

  it("creates draw rows inside the tenant's tables", () => {
    const p = workloadPlan(1, shape, rates);
    for (let i = 0; i < 1_000; i++) {
      const op = p.create(i);
      expect(op.customer).toBeLessThan(shape.customers(op.tenant));
      expect(op.lines).toHaveLength(15);
      expect(op.lines.every((l) => l.product < shape.products(op.tenant) && l.qty >= 1 && l.qty <= 5)).toBe(true);
    }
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
  // On a simulated clock: on the real one a pause of the runner drops the last arrivals of the window (#326).
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => void vi.useRealTimers());
  const loop = async (o: Parameters<typeof openLoop>[0]) => {
    const r = openLoop(o);
    await vi.runAllTimersAsync();
    return r;
  };

  it("sends at the target rate and measures from the intended send time", async () => {
    const r = await loop({ rate: 200, ms: 300, maxInFlight: 100, fire: () => new Promise((ok) => setTimeout(ok, 5)) });
    expect(r.intended).toBe(60);
    expect(r.sent).toBe(60);
    expect(r.ok).toBe(60);
    expect(r.ms.p50).toBeGreaterThanOrEqual(4);
    expect(r.saturatedBy).toEqual([]);
  });

  it("does not send the arrivals that are still due once the window is over", async () => {
    // The process stands still from the 30th arrival until past the window's end, as on a busy machine.
    const r = await loop({ rate: 200, ms: 300, maxInFlight: 100, fire: async (i) => void (i === 29 && vi.advanceTimersByTime(200)) });
    expect(r).toMatchObject({ intended: 60, sent: 30, unsent: 30, ok: 30, saturated: true });
    expect(r.saturatedBy).toContain("unsent");
  });

  it("a server that keeps the rate but queues the arrivals is saturated", async () => {
    // Every request takes 150 ms: the throughput holds (enough in flight) but each one waits past SATURATED_MS.
    const r = await loop({ rate: 100, ms: 200, maxInFlight: 100, fire: () => new Promise((ok) => setTimeout(ok, 150)) });
    expect(r.saturatedBy).toContain("p50 > 100 ms");
  });

  it("a server slower than the rate shows up as latency and saturation, not as a lower rate", async () => {
    // One request in flight, each takes 20 ms, 200/s asked: requests queue behind each other and the wait counts.
    const r = await loop({ rate: 200, ms: 200, maxInFlight: 1, fire: () => new Promise((ok) => setTimeout(ok, 20)) });
    expect(r.saturated).toBe(true);
    expect(r.saturatedBy).toContain("achieved < 95 % of target");
    expect(r.ms.max!).toBeGreaterThan(100);
    expect(r.achievedPerSecond).toBeLessThan(0.95 * 200);
  });

  it("passes each arrival its intended send time", async () => {
    const dues: number[] = [];
    const t0 = performance.now();
    await loop({
      rate: 100,
      ms: 200,
      maxInFlight: 100,
      fire: async (_, due) => {
        dues.push(due);
        await new Promise((ok) => setTimeout(ok, 30));
      },
    });
    // `due` is the schedule (one arrival every 10 ms from the start), not the moment the request left.
    expect(dues.length).toBe(20);
    for (let i = 1; i < dues.length; i++) expect(dues[i]! - dues[i - 1]!).toBeCloseTo(10, 5);
    expect(dues[0]! - t0).toBeLessThan(5);
  });

  it("trend criterion: a p50 that more than doubles from the first third to the last is saturated", async () => {
    const rising = await loop({ rate: 100, ms: 900, maxInFlight: 100, fire: (i) => new Promise((ok) => setTimeout(ok, i < 30 ? 2 : i < 60 ? 6 : 20)) });
    expect(rising.trend.lastThirdP50!).toBeGreaterThan(2 * rising.trend.firstThirdP50!);
    expect(rising.saturatedBy).toContain("p50 rising: last third > 2 × first third");
    const flat = await loop({ rate: 100, ms: 900, maxInFlight: 100, fire: () => new Promise((ok) => setTimeout(ok, 5)) });
    expect(flat.saturatedBy).toEqual([]);
  });

  it("counts errors apart, with their own latency", async () => {
    const r = await loop({ rate: 100, ms: 100, maxInFlight: 10, fire: (i) => (i % 2 ? Promise.reject(new Error("boom")) : Promise.resolve()) });
    expect(r.errors).toBe(5);
    expect(r.ok).toBe(5);
    expect(r.errorMs.n).toBe(5);
    expect(r.firstErrors).toEqual(["boom", "boom", "boom"]);
  });
});

describe("relative saturation", () => {
  const step = (rate: number, p50: number) => ({ targetPerSecond: rate, ms: { n: 1, p50, p95: p50, p99: p50, max: p50 }, saturated: false, saturatedBy: [] as string[] });

  it("the baseline is the lowest p50 among unsaturated steps (not the lowest rate's), and the reason names it", () => {
    const steps = [step(200, 3), step(100, 4), step(400, 19), step(800, 14)];
    markRelativeSaturation(steps);
    expect(steps.map((s) => s.saturated)).toEqual([false, false, true, false]);
    expect(steps[2]!.saturatedBy).toEqual(["p50 > 5 × the 200/s step's p50 (the lowest unsaturated)"]);
  });

  it("a lowest-rate step that is already saturated is not the baseline", () => {
    // The 100/s step queued (another criterion fired): its 200 ms p50 would hide every later step's queueing.
    const sat = { ...step(100, 200), saturated: true, saturatedBy: ["p50 > 100 ms"] };
    const steps = [sat, step(200, 3), step(400, 20), step(800, 10)];
    markRelativeSaturation(steps);
    expect(steps.map((s) => s.saturated)).toEqual([true, false, true, false]);
    expect(steps[0]!.saturatedBy).toEqual(["p50 > 100 ms", "p50 > 5 × the 200/s step's p50 (the lowest unsaturated)"]);
    expect(steps[2]!.saturatedBy).toEqual(["p50 > 5 × the 200/s step's p50 (the lowest unsaturated)"]);
  });

  it("with no unsaturated step, the criterion is skipped", () => {
    const steps = [100, 200].map((r, i) => ({ ...step(r, 150 * (i + 1) ** 3), saturated: true, saturatedBy: ["p50 > 100 ms"] }));
    markRelativeSaturation(steps);
    expect(steps.map((s) => s.saturatedBy)).toEqual([["p50 > 100 ms"], ["p50 > 100 ms"]]);
  });
});

describe("posts and their creates", () => {
  it("a post waits for a create not sent yet, and gets null for an unsent or failed one", async () => {
    // Creates: 1,000/s for 50 ms (50 intended), one in flight at a time, each taking 5 ms: the window closes long
    // before they are all sent (unsent). Create 2 fails.
    const ids = new ArrivalResults<string>(intendedArrivals(1_000, 50));
    // A post of create 1 reads before create 1 is even sent: it must wait for it, not fall back to a seed order.
    const early = ids.get(1);
    const creates = openLoop({
      rate: 1_000,
      ms: 50,
      maxInFlight: 1,
      fire: async (i) => {
        await new Promise((r) => setTimeout(r, 5));
        if (i === 2) {
          ids.settle(i, null);
          throw new Error("conflict");
        }
        ids.settle(i, `order-${i}`);
      },
    }).finally(() => ids.settleRest());
    expect(await early).toBe("order-1");
    const r = await creates;
    expect(r.unsent).toBeGreaterThan(0);
    expect(r.errors).toBe(1);
    const got = await Promise.all(Array.from({ length: r.intended }, (_, i) => ids.get(i)));
    expect(got[0]).toBe("order-0");
    expect(got[2]).toBeNull();
    // Every create that was sent and succeeded has its id; every unsent one (the tail) is null.
    expect(got.filter((x) => x !== null)).toHaveLength(r.ok);
    expect(got.slice(r.sent).every((x) => x === null)).toBe(true);
    // Out of range: null; a second settle is ignored.
    expect(await ids.get(r.intended + 5)).toBeNull();
    ids.settle(0, "other");
    expect(await ids.get(0)).toBe("order-0");
  });
});

describe("server CPU per operation", () => {
  it("net of the idle window's rate over the same wall time; null when unknown", () => {
    // 2 s of CPU over 10 s for 1,000 ops; idle burns 0.05 s per s: 0.5 s of it is background.
    expect(cpuPerOp({ wall: 10, cpu: 2 }, 1_000, { wall: 10, cpu: 0.5 })).toEqual({ processUs: 2_000, netUs: 1_500 });
    expect(cpuPerOp({ wall: 10, cpu: 2 }, 1_000, null)).toEqual({ processUs: 2_000, netUs: null });
    expect(cpuPerOp({ wall: 10, cpu: null }, 1_000, { wall: 10, cpu: 0.5 })).toEqual({ processUs: null, netUs: null });
    expect(cpuPerOp({ wall: 10, cpu: 2 }, 0, null)).toEqual({ processUs: null, netUs: null });
  });

  it("the marginal cost is the rise in CPU rate over the rise in operation rate (the background cancels)", () => {
    // 100/s at 0.3 core, then 200/s at 0.5 core: 0.2 core for 100 more per second = 2,000 µs each.
    expect(marginalCpuUs({ w: { wall: 10, cpu: 3 }, ops: 1_000 }, { w: { wall: 10, cpu: 5 }, ops: 2_000 })).toBe(2_000);
    expect(marginalCpuUs({ w: { wall: 10, cpu: 3 }, ops: 1_000 }, { w: { wall: 10, cpu: 5 }, ops: 1_000 })).toBeNull();
    expect(marginalCpuUs({ w: { wall: 10, cpu: null }, ops: 1_000 }, { w: { wall: 10, cpu: 5 }, ops: 2_000 })).toBeNull();
  });
});

describe("run loop", () => {
  it("a run that throws is recorded as not valid and the next runs still happen", async () => {
    const seen: string[] = [];
    const { results, failed, valid } = await collectRuns(
      ["mega", "spread"],
      2,
      async (mode, run) => {
        seen.push(`${mode}${run}`);
        if (mode === "spread" && run === 1) throw new Error("import check: order x differs");
        return { valid: true, invalid: [] as string[] };
      },
      () => {},
    );
    expect(seen).toEqual(["mega1", "spread1", "mega2", "spread2"]);
    expect(valid).toBe(false);
    expect(failed).toEqual([{ valid: false, invalid: ["threw: import check: order x differs"], mode: "spread", run: 1, threw: true }]);
    expect([results.mega?.length, results.spread?.length]).toEqual([2, 1]);
    expect((await collectRuns(["mega"], 1, async () => ({ valid: true, invalid: [] }), () => {})).valid).toBe(true);
  });

  it("a thrown run keeps the reasons and the phases it had measured", async () => {
    class Partial extends Error {
      constructor(readonly partial: { invalid: string[]; import: { rows: number } }) {
        super("mix: subscriber setup timed out");
      }
    }
    const { failed } = await collectRuns(
      ["mega"],
      1,
      async (): Promise<{ valid: boolean; invalid: string[] }> => {
        throw new Partial({ invalid: ["import: shard instance restarted"], import: { rows: 1_000 } });
      },
      () => {},
      { partial: (e) => (e instanceof Partial ? e.partial : undefined) },
    );
    expect(failed).toEqual([
      {
        valid: false,
        invalid: ["import: shard instance restarted", "threw: mix: subscriber setup timed out"],
        mode: "mega",
        run: 1,
        threw: true,
        partial: { invalid: ["import: shard instance restarted"], import: { rows: 1_000 } },
      },
    ]);
  });

  it("medians and ranges are over the valid runs only, with n valid of N (thrown runs counted)", () => {
    const r = (valid: boolean, x: number) => ({ valid, x });
    const results = { mega: [r(true, 10), r(false, 1_000), r(true, 30), r(true, 20)], spread: [r(false, 5)] };
    const s = summarize(["mega", "spread"], results, [{ mode: "mega" }, { mode: "spread" }], [["x", (q) => q.x]]);
    expect(s.mega).toEqual({ runs: 5, validRuns: 3, cells: { x: { median: 20, min: 10, max: 30, n: 3 } } });
    expect(s.spread).toEqual({ runs: 2, validRuns: 0, cells: { x: null } });
  });
});

describe("warm-up retry", () => {
  it("an attempt that never answers times out, aborts, and counts toward the attempts", async () => {
    const aborted: number[] = [];
    const retried: string[] = [];
    let calls = 0;
    const never = (signal: AbortSignal) => {
      const n = ++calls;
      signal.addEventListener("abort", () => aborted.push(n));
      return new Promise<never>(() => {});
    };
    const t0 = performance.now();
    await expect(retryWithTimeout(never, { attempts: 3, timeoutMs: 20, what: "warm-up on org:a (ws)", onRetry: (e) => retried.push((e as Error).message) })).rejects.toThrow(
      "warm-up on org:a (ws): timed out after 0.02 s (attempt 3 of 3)",
    );
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(calls).toBe(3);
    expect(aborted).toEqual([1, 2, 3]);
    expect(retried).toEqual(["warm-up on org:a (ws): timed out after 0.02 s (attempt 1 of 3)", "warm-up on org:a (ws): timed out after 0.02 s (attempt 2 of 3)"]);
  });

  it("a timed-out attempt followed by one that answers succeeds; a fast answer is not timed out", async () => {
    let calls = 0;
    const second = () => (++calls === 1 ? new Promise<never>(() => {}) : Promise.resolve("ok"));
    await expect(retryWithTimeout(second, { attempts: 3, timeoutMs: 20, what: "w" })).resolves.toBe("ok");
    expect(calls).toBe(2);
    const fails = () => Promise.reject(new Error("socket closed"));
    await expect(retryWithTimeout(fails, { attempts: 2, timeoutMs: 1_000, what: "w" })).rejects.toThrow("socket closed");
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
