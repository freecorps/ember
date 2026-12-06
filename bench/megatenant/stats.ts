// Latency summaries for the megatenant harness (#233): nearest-rank percentiles, and median/range over runs.

export type Latency = { n: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };

/** The nearest-rank percentile of ascending `sorted` (p in (0, 1]): the value at rank ceil(p · n), 1-based. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (!sorted.length) throw new RangeError("percentile of no values");
  if (!(p > 0 && p <= 1)) throw new RangeError(`percentile: p must be in (0, 1], got ${p}`);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** p50 / p95 / p99 / max of `xs` in ms (nearest rank), rounded to 0.01 ms; nulls when there is no sample. */
export function latency(xs: readonly number[]): Latency {
  if (!xs.length) return { n: 0, p50: null, p95: null, p99: null, max: null };
  const s = Float64Array.from(xs).sort();
  return { n: s.length, p50: r2(percentile(s, 0.5)), p95: r2(percentile(s, 0.95)), p99: r2(percentile(s, 0.99)), max: r2(s[s.length - 1]!) };
}

/** Median and range of one number across runs (nulls dropped; null when none is left). */
export function spread(xs: ReadonlyArray<number | null | undefined>): { median: number; min: number; max: number; n: number } | null {
  const v = xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  const median = v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
  return { median: r2(median), min: v[0]!, max: v[v.length - 1]!, n: v.length };
}

/** A CPU window: wall seconds, and the server's CPU seconds in it (null when unknown). */
export type CpuSample = { wall: number; cpu: number | null };

/**
 * Server CPU per operation in a window, in µs: `processUs` is the server processes' CPU ÷ operations (background
 * included: the counter polling, timers, idle sockets), `netUs` subtracts the idle window's CPU rate over the same
 * wall time first. Null when the CPU is unknown or no operation completed.
 */
export function cpuPerOp(w: CpuSample, ops: number, idle: CpuSample | null): { processUs: number | null; netUs: number | null } {
  if (w.cpu === null || !(ops > 0)) return { processUs: null, netUs: null };
  const processUs = Math.round((w.cpu * 1e6) / ops);
  if (!idle || idle.cpu === null || !(idle.wall > 0)) return { processUs, netUs: null };
  return { processUs, netUs: Math.round(((w.cpu - (idle.cpu / idle.wall) * w.wall) * 1e6) / ops) };
}

/**
 * The marginal server CPU per extra operation between two windows, in µs: the rise in the CPU rate over the rise in
 * the operation rate (the background cancels out). Null when either CPU is unknown or the rate did not rise.
 */
export function marginalCpuUs(prev: { w: CpuSample; ops: number }, cur: { w: CpuSample; ops: number }): number | null {
  if (prev.w.cpu === null || cur.w.cpu === null || !(prev.w.wall > 0 && cur.w.wall > 0)) return null;
  const dOps = cur.ops / cur.w.wall - prev.ops / prev.w.wall;
  if (!(dOps > 0)) return null;
  return Math.round(((cur.w.cpu / cur.w.wall - prev.w.cpu / prev.w.wall) / dOps) * 1e6);
}
