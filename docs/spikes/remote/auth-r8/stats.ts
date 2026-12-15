// R8's statistics: the c4a-11 pairs' test (the same as docs/spikes/local-bench/auth-shards-timing.ts, so the remote
// classes are judged as the local ones were), the latency histograms' percentiles (B1's buckets) and medians.

/**
 * Two-sided Mann-Whitney U, normal approximation with the tie correction: { u, z, p }, and `sigma` (U's standard
 * deviation under the null, with the tie correction), which the stratified test below weighs per stratum.
 */
export function mannWhitney(a: number[], b: number[]): { u: number; z: number; p: number; sigma: number } {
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
  return { u, z, p: 2 * (1 - phi(Math.abs(z))), sigma };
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

/**
 * The c4a-11 pair within strata (D-113): van Elteren's stratified Wilcoxon rank-sum test. Per stratum s (a shard), the
 * same rank test as `pair` (U_s, its null mean n1·n2 / 2 and its tie-corrected σ_s); then
 *   T = Σ_s (U_s − n1_s·n2_s / 2) / (N_s + 1),   Var T = Σ_s σ_s² / (N_s + 1)²,   z = T / √Var T,
 * two-sided p from z, "distinguishable" at `alpha` as `pair`. Ranks are only ever compared within a stratum, so a
 * difference between strata (one shard's colo or host slower than another's) cannot read as a difference between the
 * classes, whatever mix of strata each class has. `strata` holds each stratum's own `pair` (a diagnostic: one test per
 * shard, no multiplicity correction); a stratum where either class has no sample is left out (`skipped`).
 * `diffMs` is the pooled difference: the strata's median differences averaged with van Elteren's weights
 * n1_s·n2_s / (N_s + 1); `medianOfDiffsMs` the median of the strata's differences.
 */
export function stratifiedPair(a: number[], aStrata: Array<number | null>, b: number[], bStrata: Array<number | null>, alpha = 0.01) {
  if (a.length !== aStrata.length || b.length !== bStrata.length) throw new Error("stratifiedPair: every sample needs its stratum");
  const group = (xs: number[], ks: Array<number | null>) => {
    const m = new Map<number, number[]>();
    xs.forEach((x, j) => {
      const k = ks[j];
      if (k === null || k === undefined) return;
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(x);
    });
    return m;
  };
  const ga = group(a, aStrata);
  const gb = group(b, bStrata);
  const keys = [...new Set([...ga.keys(), ...gb.keys()])].sort((x, y) => x - y);
  const strata: Record<string, ReturnType<typeof pair>> = {};
  const skipped: number[] = [];
  let t = 0;
  let v = 0;
  let wSum = 0;
  let wDiff = 0;
  const diffs: number[] = [];
  const used: [number, number] = [0, 0];
  for (const k of keys) {
    const xa = ga.get(k) ?? [];
    const xb = gb.get(k) ?? [];
    if (!xa.length || !xb.length) {
      skipped.push(k);
      continue;
    }
    const m = mannWhitney(xa, xb);
    const nn = xa.length + xb.length;
    t += (m.u - (xa.length * xb.length) / 2) / (nn + 1);
    v += (m.sigma * m.sigma) / ((nn + 1) * (nn + 1));
    const s = pair(xa, xb, alpha);
    strata[k] = s;
    used[0] += xa.length;
    used[1] += xb.length;
    if (s.diffMs !== null) {
      const w = (xa.length * xb.length) / (nn + 1);
      wSum += w;
      wDiff += w * s.diffMs;
      diffs.push(s.diffMs);
    }
  }
  const z = v > 0 ? t / Math.sqrt(v) : 0;
  const p = 2 * (1 - phi(Math.abs(z)));
  const md = middle(diffs);
  return {
    test: "van Elteren (rank sum within each stratum, weights 1/(N_s + 1))",
    strataUsed: Object.keys(strata).length,
    skipped,
    n: used,
    diffMs: wSum > 0 ? +(wDiff / wSum).toFixed(3) : null,
    medianOfDiffsMs: md === null ? null : +md.toFixed(3),
    z: +z.toFixed(2),
    p: +p.toPrecision(3),
    distinguishable: p < alpha,
    strata,
  };
}

/** Samples grouped by stratum (null strata dropped), as `stratifiedPair` groups them. */
function byStratum(xs: number[], ks: Array<number | null>): Map<number, number[]> {
  const m = new Map<number, number[]>();
  xs.forEach((x, j) => {
    const k = ks[j];
    if (k === null || k === undefined) return;
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(x);
  });
  return m;
}

/** The Hodges–Lehmann shift of `a` over `b`: the median of every difference a_i − b_j (the rank test's own estimate). */
export function hlShift(a: number[], b: number[]): number {
  const d = new Float64Array(a.length * b.length);
  let n = 0;
  for (const x of a) for (const y of b) d[n++] = x - y;
  d.sort();
  return n % 2 ? d[(n - 1) / 2]! : (d[n / 2 - 1]! + d[n / 2]!) / 2;
}

type Strata = Array<{ a: number[]; b: number[]; w: number }>;

function strataOf(a: number[], aStrata: Array<number | null>, b: number[], bStrata: Array<number | null>): Strata {
  const ga = byStratum(a, aStrata);
  const gb = byStratum(b, bStrata);
  const out: Strata = [];
  for (const k of [...ga.keys()].sort((x, y) => x - y)) {
    const xa = ga.get(k)!;
    const xb = gb.get(k);
    if (!xb?.length) continue;
    out.push({ a: xa, b: xb, w: (xa.length * xb.length) / (xa.length + xb.length + 1) });
  }
  return out;
}

const pooledShift = (st: Strata) => {
  let ws = 0;
  let wd = 0;
  for (const s of st) {
    ws += s.w;
    wd += s.w * hlShift(s.a, s.b);
  }
  return ws > 0 ? wd / ws : null;
};

/** n draws with replacement from xs. */
const draw = (xs: number[], n: number, rnd: () => number) => Array.from({ length: n }, () => xs[Math.floor(rnd() * xs.length)]!);

/**
 * The size of a c4a-11 pair's difference, not only its test (#444's review): the stratified shift (each stratum's
 * Hodges–Lehmann shift, averaged with van Elteren's weights, the strata `stratifiedPair` uses) and its percentile
 * bootstrap interval, resampling each class within each stratum (`reps` draws, seeded, so the interval reproduces).
 */
export function shiftInterval(a: number[], aStrata: Array<number | null>, b: number[], bStrata: Array<number | null>, opts: { reps?: number; seed?: number; level?: number } = {}) {
  const reps = opts.reps ?? 1000;
  const level = opts.level ?? 0.95;
  const st = strataOf(a, aStrata, b, bStrata);
  const rnd = mulberry(opts.seed ?? 1);
  const boot: number[] = [];
  for (let r = 0; r < reps; r++) {
    const v = pooledShift(st.map((s) => ({ a: draw(s.a, s.a.length, rnd), b: draw(s.b, s.b.length, rnd), w: s.w })));
    if (v !== null) boot.push(v);
  }
  boot.sort((x, y) => x - y);
  // No stratum holds both classes: no shift and no interval (null, as `stratifiedPair`'s diffMs).
  const q = (f: number) => (boot.length ? +boot[Math.min(boot.length - 1, Math.max(0, Math.floor(f * boot.length)))]!.toFixed(3) : null);
  const shift = pooledShift(st);
  return { shiftMs: shift === null ? null : +shift.toFixed(3), lowMs: q((1 - level) / 2), highMs: q(1 - (1 - level) / 2), level, reps, strata: st.length };
}

/**
 * The smallest shift the deciding test detects (#444's review): under the null, each class is drawn with replacement
 * from its stratum's pooled samples (both classes, so the shard effects stay and no class difference does), `a`'s
 * draws are moved by δ, and `stratifiedPair` judges at `alpha`; the power at δ is the share of `reps` draws it calls
 * distinguishable. Every δ uses the same seed (common random numbers), so the curve is monotone up to its noise.
 * `mdeMs` is the first δ on the grid (0, `stepMs`, …, `maxMs`) whose power reaches `power`, null if none does.
 */
export function detectableShift(a: number[], aStrata: Array<number | null>, b: number[], bStrata: Array<number | null>, opts: { alpha?: number; power?: number; reps?: number; seed?: number; stepMs?: number; maxMs?: number } = {}) {
  const alpha = opts.alpha ?? 0.01;
  const target = opts.power ?? 0.8;
  const reps = opts.reps ?? 200;
  const step = opts.stepMs ?? 0.5;
  const max = opts.maxMs ?? 40;
  const st = strataOf(a, aStrata, b, bStrata);
  const curve: Record<string, number> = {};
  let mde: number | null = null;
  for (let delta = 0; delta <= max + 1e-9; delta += step) {
    const rnd = mulberry(opts.seed ?? 2);
    let hits = 0;
    for (let r = 0; r < reps; r++) {
      const xa: number[] = [];
      const ka: number[] = [];
      const xb: number[] = [];
      const kb: number[] = [];
      st.forEach((s, k) => {
        const pool = [...s.a, ...s.b];
        for (const x of draw(pool, s.a.length, rnd)) (xa.push(x + delta), ka.push(k));
        for (const x of draw(pool, s.b.length, rnd)) (xb.push(x), kb.push(k));
      });
      if (stratifiedPair(xa, ka, xb, kb, alpha).distinguishable) hits++;
    }
    const pw = hits / reps;
    curve[delta.toFixed(1)] = pw;
    if (pw >= target) {
      mde = +delta.toFixed(1);
      break;
    }
  }
  return { mdeMs: mde, alpha, power: target, reps, stepMs: step, curve };
}

/** Per class, arrays parallel to its `samples`: the attribution the stratified tables read (D-113). */
export type ClassAttribution = { i: number[]; pos: number[]; dir: number[]; home: Array<number | null>; pad?: Array<number | null>; rl?: Array<number | null> };

/**
 * One vantage's stratified tables (D-113): every pair `pair` judges, by directory shard (`byDir`, the test that decides)
 * and, for the pairs with `elsewhere`, by home shard (`byHome`: `here` and `elsewhere` by their home, `unknown`, which
 * has none, by the shard that answers it, its directory shard). Null when a class lacks its attribution (evidence from
 * before D-113).
 */
export function stratifiedTables(samples: Record<string, number[]>, attribution: Record<string, ClassAttribution> | undefined, alpha = 0.01) {
  if (!attribution) return null;
  const has = (c: string) => Array.isArray(samples[c]) && !!attribution[c] && attribution[c]!.dir.length === samples[c]!.length;
  const by = (c: string, key: "dir" | "home") => (key === "home" && c === "unknown" ? attribution[c]!.dir : attribution[c]![key]);
  const one = (x: string, y: string, homes: boolean) => {
    if (!has(x) || !has(y)) return null;
    return { byDir: stratifiedPair(samples[x]!, by(x, "dir"), samples[y]!, by(y, "dir"), alpha), ...(homes ? { byHome: stratifiedPair(samples[x]!, by(x, "home"), samples[y]!, by(y, "home"), alpha) } : {}) };
  };
  const out: Record<string, unknown> = {};
  if (samples.elsewhere) {
    out.elsewhereVsUnknown = one("elsewhere", "unknown", true);
    out.elsewhereVsHere = one("elsewhere", "here", true);
  }
  out.hereVsUnknown = one("here", "unknown", false);
  return out;
}

/** A seeded PRNG (mulberry32) for the self-test's synthetic samples and the resampling below. */
export function mulberry(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The stratified test on synthetic samples (D-113), fixed seeds, run by the dry run (`timingStatsSelfTest` in its
 * evidence) and by `stats.test.ts`. Eight shards whose latency differs by shard alone (0 to 21 ms, a colo or host
 * effect), Gaussian noise (σ 5 ms) rounded to whole ms (the agent's clock, so ties too):
 * - `placement`: the classes identical within each shard, but `a` has 4× `b`'s samples on the slow half of the shards
 *   and `b` 4× on the fast half: the unstratified test must read it distinguishable, the stratified one not;
 * - `shift`: 125 samples per shard each, `a` 2 ms slower within every shard: the stratified test must read it;
 * - `null`: 125 per shard each, no shift: neither may read it.
 */
export function stratifiedSelfTest() {
  const offset = (k: number) => 3 * k;
  const gen = (seed: number, counts: number[], shift: number) => {
    const rnd = mulberry(seed);
    const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    const v: number[] = [];
    const k: number[] = [];
    counts.forEach((c, shard) => {
      for (let j = 0; j < c; j++) {
        v.push(Math.round(200 + offset(shard) + shift + 5 * gauss()));
        k.push(shard);
      }
    });
    return { v, k };
  };
  const uneven = [50, 50, 50, 50, 200, 200, 200, 200];
  const flat = Array.from({ length: 8 }, () => 125);
  const cases = {
    placement: { a: gen(11, uneven, 0), b: gen(12, [...uneven].reverse(), 0), want: { unstratified: true, stratified: false } },
    shift: { a: gen(21, flat, 2), b: gen(22, flat, 0), want: { stratified: true } },
    null: { a: gen(31, flat, 0), b: gen(32, flat, 0), want: { unstratified: false, stratified: false } },
  };
  const checks: Record<string, { unstratified: { diffMs: number | null; z: number; p: number; distinguishable: boolean }; stratified: { diffMs: number | null; z: number; p: number; distinguishable: boolean }; want: Record<string, boolean>; ok: boolean }> = {};
  for (const [name, c] of Object.entries(cases)) {
    const u = pair(c.a.v, c.b.v);
    const s = stratifiedPair(c.a.v, c.a.k, c.b.v, c.b.k);
    const want = c.want as { unstratified?: boolean; stratified?: boolean };
    const ok = (want.unstratified === undefined || u.distinguishable === want.unstratified) && (want.stratified === undefined || s.distinguishable === want.stratified);
    checks[name] = { unstratified: { diffMs: u.diffMs, z: u.z, p: u.p, distinguishable: u.distinguishable }, stratified: { diffMs: s.diffMs, z: s.z, p: s.p, distinguishable: s.distinguishable }, want, ok };
  }
  return { ok: Object.values(checks).every((c) => c.ok), checks };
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
