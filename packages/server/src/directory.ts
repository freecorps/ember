// The bucketed shard catalog's pure core (#218, docs/design/catalog.md §2, §3, §4.1): which bucket a route key goes
// to, the layout record and the `EMBER_DIR_LAYOUT` secret's parser, and the directory protocol. No I/O, no Cloudflare
// API: #248 computes a bucket inside a mutation, so all of it runs synchronously in workerd, browsers and React Native.

import { stableHash } from "./hash.ts";

/**
 * The bucket (0..n-1) a route key belongs to (catalog C2): `murmur3_x86_32(utf8(routeKey.toWellFormed()), seed 0) mod
 * n`, i.e. `stableHash(routeKey) % n`. The catalog's route key is the full shard name; #248 and #249 use their own
 * (catalog §3). Throws a `RangeError` when `n` is not an integer ≥ 1 (a layout's N is checked by `parseDirLayout`).
 * Never change it: every row already stored in a bucket depends on it.
 */
export function bucketOf(routeKey: string, n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`bucketOf: n must be an integer >= 1, got ${String(n)}`);
  return stableHash(routeKey) % n;
}

/** `s.toWellFormed()` (ES2024, missing in Hermes): each lone surrogate becomes U+FFFD, the catalog's stored key (§2). */
export function wellFormed(s: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    const d = c <= 0xdbff && i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    if (d >= 0xdc00 && d <= 0xdfff) {
      i++;
      continue;
    }
    out += s.slice(from, i) + "�";
    from = i + 1;
  }
  return from === 0 ? s : out + s.slice(from);
}

/**
 * Compares two strings by Unicode code point (catalog §6.1), which is SQLite's `BINARY` collation over UTF-8: the
 * order of every catalog source. JS `<` compares UTF-16 code units, which puts U+E000..U+FFFF after astral characters;
 * this maps each unit so surrogates sort above U+FFFF. Lone surrogates (never in a canonical catalog key, §2) sort as
 * their unit. Returns a negative number, 0 or a positive number.
 */
export function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    // 0xD800..0xDFFF → above 0xFFFF's slot; 0xE000..0xFFFF → down by 0x800, so both stay ordered within themselves.
    return (x >= 0xd800 ? (x <= 0xdfff ? x + 0x2000 : x - 0x800) : x) - (y >= 0xd800 ? (y <= 0xdfff ? y + 0x2000 : y - 0x800) : y);
  }
  return a.length - b.length;
}

/** The smallest and largest N a layout may have (catalog §2): a power of two in 16..4096. */
export const DIR_MIN_BUCKETS = 16;
export const DIR_MAX_BUCKETS = 4096;

/** Whether `n` is a valid N: an integer power of two in 16..4096. */
export function isDirBuckets(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= DIR_MIN_BUCKETS && n <= DIR_MAX_BUCKETS && (n & (n - 1)) === 0;
}

/** The sticky layout record of a bucketed environment (catalog C3): the root adopts it, every bucket learns it. */
export interface DirLayoutRecord {
  layout: "buckets";
  n: number;
  incarnation: string;
}

/** The `EMBER_DIR_LAYOUT` secret, parsed: the record plus `born` (§4.5). */
export interface DirLayout extends DirLayoutRecord {
  born: boolean;
}

/** An incarnation is an opaque token: printable ASCII without `:` (the secret's separator), at most 128 characters. */
const INCARNATION = /^[!-9;-~]{1,128}$/;

/** Whether `s` is a valid incarnation (printable ASCII without `:` or spaces, 1..128 characters). */
export function isDirIncarnation(s: unknown): s is string {
  return typeof s === "string" && INCARNATION.test(s);
}

/**
 * The spread field (`<spread_s>`) as CLIs before #218 slice R wrote it: always the literal `86400` (their
 * `DIR_SPREAD_S`, which D-53 fixed at 24 h; `ember dev`'s binding writes the same). Only that exact value is read as an
 * old spread, so a numeric field a later release puts in the fourth place is not swallowed as one (#348 N3).
 */
const OLD_SPREAD = "86400";

/**
 * Parses the `EMBER_DIR_LAYOUT` secret, `buckets:<n>:<incarnation>[:born]` (catalog §4.1). null when the secret is
 * absent (`undefined`, `null` or empty: the `global` layout); `{ error }` when it is set but malformed (a caller treats
 * that as an unknown layout and forwards, never as `global`). A secret a CLI wrote before #218 slice R still parses:
 * it carries the spread `86400` in the fourth place (`buckets:<n>:<incarnation>:86400[:born]`), which is read past
 * and ignored; any other value there is a field of its own. `born` is the literal in the fourth place, or in the fifth after such a spread; every further field, and any
 * other value in those places, is ignored, so a later release can append fields without breaking this parser. The CLI
 * is the only writer, so the parser is strict where a hand edit would otherwise be read two ways: `n` is a canonical
 * decimal (no leading zero), and whitespace anywhere (a trailing newline from `echo … | wrangler secret put` included)
 * makes the secret malformed.
 */
export function parseDirLayout(raw: unknown): { layout: DirLayout } | { error: string } | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return { error: "EMBER_DIR_LAYOUT is not a string" };
  if (/\s/.test(raw)) return { error: "EMBER_DIR_LAYOUT contains whitespace" };
  const f = raw.split(":");
  if (f.length < 3) return { error: "EMBER_DIR_LAYOUT needs buckets:<n>:<incarnation>" };
  if (f[0] !== "buckets") return { error: `EMBER_DIR_LAYOUT names an unknown layout "${f[0]}"` };
  const n = /^[1-9]\d{0,4}$/.test(f[1]!) ? Number(f[1]) : NaN;
  if (!isDirBuckets(n)) return { error: `EMBER_DIR_LAYOUT's n must be a power of two in ${DIR_MIN_BUCKETS}..${DIR_MAX_BUCKETS}, in canonical decimal` };
  if (!INCARNATION.test(f[2]!)) return { error: "EMBER_DIR_LAYOUT's incarnation must be 1..128 printable characters without ':'" };
  const flags = f[3] === OLD_SPREAD ? f.slice(4) : f.slice(3);
  return { layout: { layout: "buckets", n, incarnation: f[2]!, born: flags[0] === "born" } };
}

/** Whether two layout records name the same layout (N and incarnation; `born` is not part of it). */
export function sameDirLayout(a: DirLayoutRecord, b: DirLayoutRecord): boolean {
  return a.layout === b.layout && a.n === b.n && a.incarnation === b.incarnation;
}

/**
 * The directory protocol this build speaks (catalog §4.1), and the oldest one it still serves (`P_FLOOR`). Every
 * negotiated call carries the caller's highest `p`; both sides use the lower one, and a common `p` below the floor is
 * refused. Directory tables and RPC arguments change additively only.
 */
export const DIR_PROTOCOL = 1;
export const DIR_P_FLOOR = 1;

/** The protocol two sides use (the lower of both), or null when it is below `DIR_P_FLOOR` (or `theirs` is not one). */
export function negotiateDirProtocol(theirs: unknown, ours = DIR_PROTOCOL, floor = DIR_P_FLOOR): number | null {
  if (typeof theirs !== "number" || !Number.isInteger(theirs)) return null;
  const p = Math.min(theirs, ours);
  return p >= floor ? p : null;
}

/** W's floor (catalog §4.3): 600 s. */
export const DIR_W_FLOOR_S = 600;

/**
 * The `EMBER_DIR_GEN` secret, parsed (catalog §4.3): the generation and window `[g, W]` (W in seconds) for every bucket
 * (`all`) and per bucket (`b`). Absent: generation 0 everywhere.
 */
export interface DirGen {
  all: readonly [number, number] | null;
  b: ReadonlyMap<number, readonly [number, number]>;
}

const genPair = (v: unknown): readonly [number, number] | null =>
  Array.isArray(v) && v.length >= 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && Number.isSafeInteger(v[1]) && v[1] >= 0 ? [v[0] as number, v[1] as number] : null;

/**
 * Parses `EMBER_DIR_GEN`, `{"all":[g,W],"b":{"<b>":[g,W]}}` (catalog §4.3; the CLI keeps it ≤ 1 KiB). null when absent
 * (`undefined`, `null` or empty: generation 0); `{ error }` when set but unreadable (a caller treats that as generation
 * 0 too: a bump it cannot read is one it does not carry, which `ack-loss` refuses through `capabilities.directory`).
 * Entries that are not `[g, W]` pairs of non-negative integers, and bucket keys that are not canonical decimals, are
 * ignored; unknown top-level fields too (additive).
 */
export function parseDirGen(raw: unknown): { gen: DirGen } | { error: string } | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return { error: "EMBER_DIR_GEN is not a string" };
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return { error: "EMBER_DIR_GEN is not JSON" };
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return { error: "EMBER_DIR_GEN is not an object" };
  const o = m as { all?: unknown; b?: unknown };
  const b = new Map<number, readonly [number, number]>();
  if (o.b && typeof o.b === "object" && !Array.isArray(o.b)) {
    for (const [k, v] of Object.entries(o.b)) {
      const pair = genPair(v);
      if (pair && /^(0|[1-9]\d{0,3})$/.test(k) && Number(k) < DIR_MAX_BUCKETS) b.set(Number(k), pair);
    }
  }
  return { gen: { all: genPair(o.all), b } };
}

/** `need(b) = max(all.g, b[b].g)` (catalog §4.3): the generation bucket `b` must be registered at. */
export function dirNeed(gen: DirGen | null, b: number): number {
  if (!gen) return 0;
  return Math.max(gen.all?.[0] ?? 0, gen.b.get(b)?.[0] ?? 0);
}

/** Bucket `b`'s window W in seconds (catalog §4.3): the largest W its entries carry, never below the 600 s floor. */
export function dirWindowS(gen: DirGen | null, b: number): number {
  return Math.max(DIR_W_FLOOR_S, gen?.all?.[1] ?? 0, gen?.b.get(b)?.[1] ?? 0);
}
