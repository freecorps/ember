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
