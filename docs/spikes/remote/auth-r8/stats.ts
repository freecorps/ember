// R8's statistics: the c4a-11 pairs' test (the same as docs/spikes/local-bench/auth-shards-timing.ts, so the remote
// classes are judged as the local ones were), the latency histograms' percentiles (B1's buckets) and medians.

/** Two-sided Mann-Whitney U, normal approximation with the tie correction: { u, z, p }. */
export function mannWhitney(a: number[], b: number[]): { u: number; z: number; p: number } {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array<number>(all.length);
  let ties = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++;
    const t = j - i + 1;
    ties += t ** 3 - t;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const n1 = a.length;
  const n2 = b.length;
  const r1 = all.reduce((s, x, i) => s + (x.g === 0 ? ranks[i]! : 0), 0);
  const u = r1 - (n1 * (n1 + 1)) / 2;
  const nn = n1 + n2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (nn + 1 - ties / (nn * (nn - 1))));
  const z = sigma > 0 ? (u - (n1 * n2) / 2) / sigma : 0;
  return { u, z, p: 2 * (1 - phi(Math.abs(z))) };
}

/** The standard normal CDF (Abramowitz and Stegun 26.2.17). */
export function phi(x: number): number {
  // The approximation (Abramowitz–Stegun 26.2.17) holds for x ≥ 0: the lower half by symmetry.
  if (x < 0) return 1 - phi(-x);
  const t = 1 / (1 + 0.2316419 * x);
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  return 1 - d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
}

export const median = (xs: number[]): number | null => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null);

/** The c4a-11 table's row for one pair: medians, their difference, z and p, and the verdict at `alpha`. */
export function pair(a: number[], b: number[], alpha = 0.01) {
  const m = mannWhitney(a, b);
  const ma = median(a);
  const mb = median(b);
  return { n: [a.length, b.length], medians: [ma, mb], diffMs: ma !== null && mb !== null ? +(ma - mb).toFixed(3) : null, z: +m.z.toFixed(2), p: +m.p.toPrecision(3), distinguishable: m.p < alpha };
}

export type Hist = Record<string, number>;
export const mergeHist = (hs: Hist[]): Hist => {
  const out: Hist = {};
  for (const h of hs) for (const [k, n] of Object.entries(h ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
};
/** A bucket's midpoint in ms (the load generator's buckets: 1 ms to 1 s, 10 ms to 10 s, one overflow). */
const bucketMs = (b: number) => (b < 1000 ? b + 0.5 : b < 1900 ? 1000 + (b - 1000) * 10 + 5 : 10_000);
export function pctOf(h: Hist, p: number): number | null {
  const entries = Object.entries(h).map(([k, n]) => [Number(k), n] as const).sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((a, [, n]) => a + n, 0);
  if (!total) return null;
  const target = Math.ceil((p / 100) * total);
  let acc = 0;
  for (const [b, n] of entries) {
    acc += n;
    if (acc >= target) return bucketMs(b);
  }
  return null;
}

/** The middle of `xs` (the mean of the two middle values for an even count), or null. */
export function middle(xs: number[]): number | null {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}

/** The calibration's rule (D-107): the keys whose value is over `ratio` × the median of all, with max / median. */
export function overMedian(byKey: Record<string, number | null>, ratio = 1.4) {
  const known = Object.entries(byKey).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));
  const med = middle(known.map(([, v]) => v));
  const max = known.length ? Math.max(...known.map(([, v]) => v)) : null;
  return {
    median: med,
    max,
    // A median of 0 (nothing measured) gives no ratio and names no shard, as no median does.
    maxOverMedian: med !== null && med > 0 && max !== null ? +(max / med).toFixed(3) : null,
    ratio,
    over: med !== null && med > 0 ? known.filter(([, v]) => v > ratio * med).map(([k]) => Number(k)) : [],
  };
}
