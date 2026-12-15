/**
 * The compact isolate index of a feed page (docs/design/auth-sharding.md §7.2, #217 c4b, #384): the page's
 * own wire rows, `(seq − 4096n as u16, Kf(k)[0..12])`, 14 bytes each, reordered by key and searched by bisection. It
 * is built once per page copy from the rows the DO already sends, so nothing changes on the wire or in the DO, and it
 * costs what the rows cost (57,344 bytes for a full page). The open page's newer copies only append rows in `seq`
 * order, so a newer copy sorts only its new rows and merges them in.
 *
 * Used at every N (both N = 1 and N > 1); `rowsHit` in `worker-path.ts` remains as the reference scan for property
 * tests. No imports beyond the wire constants.
 */
import { PAGE_SIZE, ROW_BYTES } from "./wire.ts";

/** A page's rows sorted by key, with what a newer copy of the same page needs to merge into it. */
export interface CompactRows {
  /** The rows, sorted by the first 32 bits of their key (ties in any order). */
  rows: Uint8Array;
  /** The highest `seq − 4096n` among them (−1 when empty): a newer copy's rows above it are its suffix. */
  last: number;
  /** FNV-1a (32 bits) of the copy's wire rows, in `seq` order: a newer copy merges only when its first rows hash the same. */
  digest: number;
}

/** The first 32 bits of the 12-byte key at `o` in `a`, big-endian, as an unsigned integer. */
const prefix = (a: Uint8Array, o: number): number => ((a[o]! << 24) >>> 0) + (a[o + 1]! << 16) + (a[o + 2]! << 8) + a[o + 3]!;
const offsetAt = (a: Uint8Array, r: number): number => (a[r * ROW_BYTES]! << 8) | a[r * ROW_BYTES + 1]!;
/** FNV-1a over bytes `[from, to)` of `a`, continued from `h`. */
function fnv(a: Uint8Array, from: number, to: number, h = 0x811c9dc5): number {
  for (let i = from; i < to; i++) h = Math.imul(h ^ a[i]!, 0x01000193) >>> 0;
  return h;
}

/** Rows `from` … `to − 1` of `src` (in `seq` order), sorted by key prefix. */
function sorted(src: Uint8Array, from: number, to: number): Uint8Array {
  // A row's prefix times 4,096 plus its index is exact in a double (2⁴⁴ < 2⁵³) and sorts as a typed array.
  const k = new Float64Array(to - from);
  for (let r = from; r < to; r++) k[r - from] = prefix(src, r * ROW_BYTES + 2) * PAGE_SIZE + (r - from);
  k.sort();
  const out = new Uint8Array(k.length * ROW_BYTES);
  for (let j = 0; j < k.length; j++) {
    const r = from + (k[j]! % PAGE_SIZE);
    out.set(src.subarray(r * ROW_BYTES, (r + 1) * ROW_BYTES), j * ROW_BYTES);
  }
  return out;
}

/**
 * The compact index of a page's wire rows (`rows`, in `seq` order, as the DO sends them). With `prev`, the index of an
 * older copy of the same page under the same epoch and grant key, only the rows above `prev.last` are sorted, then
 * merged: a copy's rows at or below its safe head never change (§3.2, R2), and a new epoch or grant key clears the
 * pages, so the older copy's rows are the newer one's prefix. That is checked all the same (its last offset and the
 * hash of its rows, Mira 4862857145): a copy that does not start with them is sorted again, whole.
 */
export function compactRows(rows: Uint8Array, prev?: CompactRows): CompactRows {
  const m = rows.length / ROW_BYTES;
  const last = m ? offsetAt(rows, m - 1) : -1;
  const k = prev ? prev.rows.length / ROW_BYTES : 0;
  const head = prev && k <= m && (k === 0 || offsetAt(rows, k - 1) === prev.last) ? fnv(rows, 0, k * ROW_BYTES) : -1;
  if (!prev || head !== prev.digest) return { rows: sorted(rows, 0, m), last, digest: fnv(rows, 0, rows.length) };
  if (k === m) return prev;
  const add = sorted(rows, k, m);
  const a = prev.rows;
  const out = new Uint8Array(rows.length);
  let i = 0;
  let j = 0;
  let o = 0;
  while (i < a.length || j < add.length) {
    const fromA = j >= add.length || (i < a.length && prefix(a, i + 2) <= prefix(add, j + 2));
    out.set(fromA ? a.subarray(i, i + ROW_BYTES) : add.subarray(j, j + ROW_BYTES), o);
    if (fromA) i += ROW_BYTES;
    else j += ROW_BYTES;
    o += ROW_BYTES;
  }
  return { rows: out, last, digest: fnv(rows, k * ROW_BYTES, rows.length, head) };
}

/**
 * Whether the compact rows of page `n` hold a row in `(from, head]` for one of `hashes` (§2.3 check 8): what (b)'s scan
 * answers, by bisection on each hash's first 32 bits, then every row of that prefix compared in full.
 */
export function compactHit(c: CompactRows, n: number, from: number, head: number, hashes: Uint8Array[]): boolean {
  const r = c.rows;
  const m = r.length / ROW_BYTES;
  for (const h of hashes) {
    const p = prefix(h, 0);
    let lo = 0;
    let hi = m;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (prefix(r, mid * ROW_BYTES + 2) < p) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo; j < m && prefix(r, j * ROW_BYTES + 2) === p; j++) {
      const o = j * ROW_BYTES;
      let same = true;
      for (let b = 4; b < 12 && same; b++) same = r[o + 2 + b] === h[b];
      if (!same) continue;
      const seq = n * PAGE_SIZE + offsetAt(r, j);
      if (seq > from && seq <= head) return true;
    }
  }
  return false;
}
