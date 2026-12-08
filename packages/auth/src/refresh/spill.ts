/**
 * The spill filter (docs/design/auth-refresh.md §3.3, slice b3): a 2²³-bit filter (1 MiB) over the keys folded out of
 * the exact window, `{ ep, kid, from, to, bits, mac }`, pinned by the pages' `spill` range. Each key's bit is its
 * filter index `b`, which the DO fills at the first read after the fold (one HMAC per key) and keeps in the spill row,
 * so a rebuild after any change is a scan of integers, no HMAC.
 *
 * No Cloudflare API: the DO hands its `ctx.storage.sql` (Node tests: `node:sqlite`).
 */
import type { SqlLike } from "../ddl.ts";
import { hashRowKey, readFeedPoint, SPILL_TABLE, type AuthFeedSpill, type SafePoint } from "./feed.ts";

/** Bits of the filter index: 2²³ bits, 1 MiB. */
export const FILTER_BITS = 23;
export const FILTER_BYTES = 2 ** FILTER_BITS / 8;
/** Keys hashed per batch while the indexes are filled. */
const FILL_BATCH = 4096;
/** Fill rounds before a read gives up (each round takes what folded meanwhile: 2²⁰ keys at most, 256 batches). */
const FILL_ROUNDS = 320;

const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
const utf8 = new TextEncoder();

/**
 * A key's filter index: the first 23 bits of its row hash `Kf(k)[0..12]` (big-endian), the same hash the pages carry,
 * so the Worker derives it from `Kf("s:" + sid)` and `Kf("u:" + sub)` with no other key.
 */
export function filterIndex(h: Uint8Array): number {
  return (h[0]! << 15) | (h[1]! << 7) | (h[2]! >> 1);
}

/** Whether bit `i` is set in `bits` (bit `i` is `0x80 >> (i % 8)` of byte `i / 8`). */
export function filterHas(bits: Uint8Array, i: number): boolean {
  return (bits[i >> 3]! & (0x80 >> (i & 7))) !== 0;
}

/** The bytes a filter's `mac` covers: its own tag (b2-16: the pages' is `ember/feed-page/v1`), then every other field. */
export function spillMacInput(f: Omit<AuthFeedSpill, "mac">): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify(["ember/feed-spill/v1", f.ep, f.kid, f.from, f.to, f.bits])) as Uint8Array<ArrayBuffer>;
}

const b64url = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/** Fills `b` for every spill row that lacks it (the keys of the folds since the last read). Answers the keys hashed. */
async function fillIndexes(sql: SqlLike, kf: CryptoKey, transaction: (fn: () => void) => void): Promise<number> {
  let hashed = 0;
  for (let round = 0; round < FILL_ROUNDS; round++) {
    const keys = sql.exec(`SELECT k FROM ${q(SPILL_TABLE)} WHERE b IS NULL LIMIT ?`, FILL_BATCH).toArray().map((r) => String(r.k));
    if (!keys.length) return hashed;
    const idx = await Promise.all(keys.map(async (k) => filterIndex(await hashRowKey(kf, k))));
    // A row folded again meanwhile kept its `b` (null) and its key: the index is the key's, whatever its `seq`.
    transaction(() => keys.forEach((k, i) => sql.exec(`UPDATE ${q(SPILL_TABLE)} SET b = ? WHERE k = ? AND b IS NULL`, idx[i]!, k)));
    hashed += keys.length;
  }
  throw new Error("auth: the spill's filter indexes could not be filled");
}

/** A built filter with its bits, which the next build extends when only folds happened since (same `from`). */
export interface BuiltFilter {
  filter: AuthFeedSpill;
  bits: Uint8Array;
}

/**
 * The current spill filter, or null when nothing is folded. The range and the bits are read in one synchronous step
 * after the indexes are filled; a fold between the two (writes run during the hashing awaits) leaves a row without its
 * index, and the read starts over. The bits come from one aggregate read of `b` (a scan of integers, no HMAC). With
 * `prev`, a filter of the same epoch, `kid` and `from` and an older `to`, only the keys folded since are read, through
 * the index on `seq`: keys leave the spill only below `from` (the cap, the prune), so `from` unchanged means none left.
 * The caller serializes it with the other feed reads and caches it by `(ep, kid, from, to)`, which every change to the
 * spill moves (a fold moves `to`, the cap and the prune move `from`).
 */
export async function buildSpillFilter(o: {
  sql: SqlLike;
  kf: CryptoKey;
  kid: string;
  safe: SafePoint;
  now: number;
  transaction: (fn: () => void) => void;
  prev?: BuiltFilter | null;
}): Promise<BuiltFilter | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await fillIndexes(o.sql, o.kf, o.transaction);
    const p = readFeedPoint(o.sql, o.safe, o.now);
    if (!p.spill) return null;
    const pf = o.prev?.filter;
    const extend = !!pf && pf.ep === p.ep && pf.kid === o.kid && pf.from === p.spill.from && pf.to <= p.spill.to;
    const r = o.sql
      .exec(`SELECT json_group_array(b) AS a, count(*) - count(b) AS missing FROM ${q(SPILL_TABLE)}${extend ? " WHERE seq >= ?" : ""}`, ...(extend ? [pf!.to] : []))
      .toArray()[0]!;
    if (Number(r.missing) > 0) continue;
    const bits = extend ? o.prev!.bits.slice() : new Uint8Array(FILTER_BYTES);
    for (const i of JSON.parse(String(r.a)) as number[]) bits[i >> 3] = bits[i >> 3]! | (0x80 >> (i & 7));
    const f = { ep: p.ep, kid: o.kid, from: p.spill.from, to: p.spill.to, bits: b64url(bits) };
    return { filter: { ...f, mac: b64url(new Uint8Array(await crypto.subtle.sign("HMAC", o.kf, spillMacInput(f)))) }, bits };
  }
  throw new Error("auth: the spill kept changing while its filter was read");
}
