/**
 * The spill filter (docs/design/auth-refresh.md §3.3, slice b3): a 2²³-bit filter (1 MiB) over the keys folded out of
 * the exact window, `{ ep, kid, from, to, bits, mac }`, pinned by the pages' `spill` range. Each folded page keeps the
 * filter indexes of its keys (`ix`, 3 bytes each) and the grant key that computed them (`kid`), hashed once at the
 * first read after its fold (one HMAC per key), so the filter is the OR of at most 256 pages' indexes: no HMAC and no
 * per-key row read after the fold. A page whose `ix` another grant key computed (`Kr` replaced, the epoch kept: a
 * regenerated grant-key row, b4's emergency rotation) is hashed again first, so a filter is always one key's, the one
 * its MAC names.
 *
 * No Cloudflare API: the DO hands its `ctx.storage.sql` (Node tests: `node:sqlite`).
 */
import type { SqlLike } from "../ddl.ts";
import { FOLDED_TABLE, hashRowKey, PAGE_SIZE, readFeedPoint, SPILL_TABLE, type AuthFeedSpill, type SafePoint } from "./feed.ts";

/** Bits of the filter index: 2²³ bits, 1 MiB. */
export const FILTER_BITS = 23;
export const FILTER_BYTES = 2 ** FILTER_BITS / 8;
/** Pages indexed per transaction while a read fills the folds since the last one. */
const FILL_PAGES = 4;
/** Fill rounds before a read gives up (each round takes what folded meanwhile: 256 pages at most). */
const FILL_ROUNDS = 128;

const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
const utf8 = new TextEncoder();

/**
 * A key's filter index: the first 23 bits, big-endian, of its row hash `Kf(k)[0..12]` (the 24 bits of bytes 0–2 shifted
 * right by one), the same hash the pages carry, so the Worker derives it from `Kf("s:" + sid)` and `Kf("u:" + sub)`.
 */
export function filterIndex(h: Uint8Array): number {
  return ((h[0]! << 16) | (h[1]! << 8) | h[2]!) >>> 1;
}

/** Whether bit `i` is set in `bits` (bit `i` is `0x80 >> (i % 8)` of byte `i / 8`). */
export function filterHas(bits: Uint8Array, i: number): boolean {
  return (bits[i >> 3]! & (0x80 >> (i & 7))) !== 0;
}

/** The bytes a filter's `mac` covers: its own tag (b2-16: the pages' is `ember/feed-page/v1`), then every other field. */
export function spillMacInput(f: Omit<AuthFeedSpill, "mac">): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify(["ember/feed-spill/v1", f.ep, f.kid, f.from, f.to, f.bits])) as Uint8Array<ArrayBuffer>;
}

const ALPHABET = utf8.encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");
const ascii = new TextDecoder();
/** base64url without padding, written into one byte buffer (a 1 MiB filter: one allocation, no string concatenation). */
export function b64urlBytes(bytes: Uint8Array): string {
  const n = bytes.length;
  const out = new Uint8Array(Math.ceil((n * 4) / 3));
  let o = 0;
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const v = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out[o++] = ALPHABET[v >>> 18]!;
    out[o++] = ALPHABET[(v >>> 12) & 63]!;
    out[o++] = ALPHABET[(v >>> 6) & 63]!;
    out[o++] = ALPHABET[v & 63]!;
  }
  if (i < n) {
    const v = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8);
    out[o++] = ALPHABET[v >>> 18]!;
    out[o++] = ALPHABET[(v >>> 12) & 63]!;
    if (i + 1 < n) out[o++] = ALPHABET[(v >>> 6) & 63]!;
  }
  return ascii.decode(out.subarray(0, o));
}

/** Fills `ix` under `kid` for every folded page that lacks it or holds another key's. Answers the pages indexed. */
async function fillIndexes(sql: SqlLike, kf: CryptoKey, kid: string, transaction: (fn: () => void) => void): Promise<number> {
  let filled = 0;
  for (let round = 0; round < FILL_ROUNDS; round++) {
    const pages = sql
      .exec(`SELECT n FROM ${q(FOLDED_TABLE)} WHERE ix IS NULL OR kid IS NOT ? ORDER BY n LIMIT ?`, kid, FILL_PAGES)
      .toArray()
      .map((r) => Number(r.n));
    if (!pages.length) return filled;
    const built = await Promise.all(
      pages.map(async (n) => {
        // A folded page never changes: its rows are what the fold wrote (the cap or the prune may delete it meanwhile).
        const keys = sql.exec(`SELECT k FROM ${q(SPILL_TABLE)} WHERE seq >= ? AND seq < ?`, n * PAGE_SIZE, (n + 1) * PAGE_SIZE).toArray();
        const ix = new Uint8Array(keys.length * 3);
        await Promise.all(
          keys.map(async (r, j) => {
            const i = filterIndex(await hashRowKey(kf, String(r.k)));
            ix[3 * j] = i >>> 16;
            ix[3 * j + 1] = (i >>> 8) & 255;
            ix[3 * j + 2] = i & 255;
          }),
        );
        return [n, ix] as const;
      }),
    );
    transaction(() => built.forEach(([n, ix]) => sql.exec(`UPDATE ${q(FOLDED_TABLE)} SET ix = ?, kid = ? WHERE n = ?`, ix.buffer, kid, n)));
    filled += pages.length;
  }
  throw new Error("auth: the spill's filter indexes could not be filled");
}

/**
 * The current spill filter, or null when nothing is folded. The pages' indexes are filled first (the only HMACs);
 * then, in one synchronous step, the range is read and every folded page's `ix` OR-ed into the bits. A fold between the
 * two (writes run during the hashing awaits) leaves a page without its `ix` under `kid`, and the read starts over. The caller
 * serializes it with the other feed reads and caches it by `(ep, kid, from, to)`, which every change to the spill moves
 * (a fold moves `to`, the cap and the prune move `from`).
 */
export async function buildSpillFilter(o: {
  sql: SqlLike;
  kf: CryptoKey;
  kid: string;
  safe: SafePoint;
  now: number;
  transaction: (fn: () => void) => void;
}): Promise<AuthFeedSpill | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await fillIndexes(o.sql, o.kf, o.kid, o.transaction);
    const p = readFeedPoint(o.sql, o.safe, o.now);
    if (!p.spill) return null;
    const bits = new Uint8Array(FILTER_BYTES);
    let missing = false;
    for (const r of o.sql.exec(`SELECT ix, kid FROM ${q(FOLDED_TABLE)} WHERE n >= ?`, p.spill.from / PAGE_SIZE).toArray()) {
      if (r.ix === null || r.kid !== o.kid) {
        missing = true;
        break;
      }
      const ix = new Uint8Array(r.ix as ArrayBuffer);
      for (let j = 0; j < ix.length; j += 3) {
        const i = (ix[j]! << 16) | (ix[j + 1]! << 8) | ix[j + 2]!;
        bits[i >> 3] = bits[i >> 3]! | (0x80 >> (i & 7));
      }
    }
    if (missing) continue;
    const f = { ep: p.ep, kid: o.kid, from: p.spill.from, to: p.spill.to, bits: b64urlBytes(bits) };
    return { ...f, mac: b64urlBytes(new Uint8Array(await crypto.subtle.sign("HMAC", o.kf, spillMacInput(f)))) };
  }
  throw new Error("auth: the spill kept changing while its filter was read");
}
