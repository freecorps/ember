// Deterministic randomness for `@freecorps/ember-testing/synthetic`: one seed, and a PRNG stream per
// `(table, tenant, row, field)` derived by integer mixing, so any document (or one field of it) can be produced on its
// own: a subset, a resumed run and parallel loaders all reproduce the same values. Pure JS (no Node, no Cloudflare).

/** 32-bit FNV-1a of a string, finalized (murmur3 fmix32): the hash of a table or field name, or of a string seed. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return fmix(h);
}

function fmix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Mixes a non-negative integer (up to 2^53) into a 32-bit hash. */
export function mix(h: number, x: number): number {
  const lo = x >>> 0;
  const hi = Math.floor(x / 4294967296) >>> 0;
  h = fmix((h ^ lo) + 0x9e3779b9);
  return fmix((h ^ hi) + 0x7f4a7c15);
}

/**
 * sfc32 (the same generator as the server's `seededRandom`), with its 128-bit state seeded from a 32-bit stream key.
 * One instance is reseeded per stream (`seed`) instead of allocating one per field and row.
 */
export class Rng {
  private a = 0;
  private b = 0;
  private c = 0;
  private d = 0;

  constructor(key = 0) {
    this.seed(key);
  }

  /** Restarts the generator on the stream `key`. */
  seed(key: number): this {
    this.a = fmix(key ^ 0x9e3779b9);
    this.b = fmix(key ^ 0x243f6a88);
    this.c = fmix(key ^ 0xb7e15162);
    this.d = key >>> 0;
    for (let i = 0; i < 12; i++) this.next();
    return this;
  }

  /** A float in [0, 1). */
  next(): number {
    const a = this.a >>> 0;
    const b = this.b >>> 0;
    let c = this.c >>> 0;
    const d = this.d >>> 0;
    let t = (a + b) | 0;
    this.a = b ^ (b >>> 9);
    this.b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    this.d = (d + 1) | 0;
    t = (t + this.d) | 0;
    this.c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  }

  /** An integer in [min, max] (both inclusive). */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** One element of `xs` (not empty). */
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)]!;
  }

  /** An index in [0, weights.length) drawn by weight (weights >= 0, not all 0; `total` their sum). */
  weighted(weights: readonly number[], total: number): number {
    let r = this.next() * total;
    for (let i = 0; i < weights.length; i++) {
      r -= weights[i]!;
      if (r < 0) return i;
    }
    // Rounding: the last index with a positive weight.
    for (let i = weights.length - 1; i >= 0; i--) if (weights[i]! > 0) return i;
    return 0;
  }
}

/**
 * Zipf over ranks 1..n with exponent `s` (> 0), in O(1) memory: rejection-inversion sampling (Hörmann and Derflinger,
 * "Rejection-inversion to generate variates from monotone discrete distributions", 1996; the same algorithm as
 * Apache Commons RNG's `RejectionInversionZipfSampler`). Returns a 0-based index: index 0 is the most frequent.
 */
export class Zipf {
  private readonly hX1: number;
  private readonly hN: number;
  private readonly sq: number;

  constructor(
    readonly n: number,
    readonly s: number,
  ) {
    this.hX1 = this.hIntegral(1.5) - 1;
    this.hN = this.hIntegral(n + 0.5);
    this.sq = 2 - this.hIntegralInverse(this.hIntegral(2.5) - this.h(2));
  }

  sample(rng: Rng): number {
    const n = this.n;
    for (;;) {
      const u = this.hN + rng.next() * (this.hX1 - this.hN);
      const x = this.hIntegralInverse(u);
      let k = Math.floor(x + 0.5);
      if (k < 1) k = 1;
      else if (k > n) k = n;
      if (k - x <= this.sq || u >= this.hIntegral(k + 0.5) - this.h(k)) return k - 1;
    }
  }

  private h(x: number): number {
    return Math.exp(-this.s * Math.log(x));
  }

  private hIntegral(x: number): number {
    const lx = Math.log(x);
    return helper2((1 - this.s) * lx) * lx;
  }

  private hIntegralInverse(x: number): number {
    let t = x * (1 - this.s);
    if (t < -1) t = -1;
    return Math.exp(helper1(t) * x);
  }
}

/** log1p(x) / x, accurate near 0. */
function helper1(x: number): number {
  return Math.abs(x) > 1e-8 ? Math.log1p(x) / x : 1 - x * (0.5 - x * (1 / 3 - 0.25 * x));
}

/** expm1(x) / x, accurate near 0. */
function helper2(x: number): number {
  return Math.abs(x) > 1e-8 ? Math.expm1(x) / x : 1 + x * 0.5 * (1 + (x / 3) * (1 + 0.25 * x));
}

/**
 * A seeded bijection of [0, n) (n up to 2^53), in O(1) memory: a 4-round balanced Feistel network over the smallest
 * even number of bits that covers `n`, cycle-walking until the value lands in [0, n) (the domain is under 4n, so a
 * few rounds at most on average). `permute(i, n, key)` for i in [0, n) visits every index of [0, n) exactly once.
 */
export function permute(i: number, n: number, key: number): number {
  if (n <= 1) return i;
  const bits = Math.max(2, Math.ceil(Math.log2(n)));
  const m = 2 ** Math.ceil(bits / 2);
  let x = i;
  do {
    let l = Math.floor(x / m);
    let r = x % m;
    for (let k = 0; k < 4; k++) {
      // Both halves are below m (a power of two up to 2^27), so the XOR stays below m.
      const f = mix(mix(key, k), r) % m;
      const next = l ^ f;
      l = r;
      r = next;
    }
    x = l * m + r;
  } while (x >= n);
  return x;
}

/**
 * Splits `total` into integer parts proportional to `weights` (largest remainder; ties to the lower index), so the
 * parts always sum to `total` exactly.
 */
export function apportion(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length) return [];
  const exact = weights.map((w) => (sum > 0 ? (total * w) / sum : total / weights.length));
  const parts = exact.map(Math.floor);
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((p, q) => q[0] - p[0] || p[1] - q[1]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) parts[order[k]![1]]!++;
  return parts;
}
