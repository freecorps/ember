/**
 * The compact isolate index of a feed page (`src/refresh/compact.ts`, #217 c4b, D-84): on random pages it answers
 * exactly what (b)'s scan (`rowsHit`) answers, at the boundaries D-84 names (an empty page, a `seq` at a page edge,
 * duplicate keys, keys sharing their first 32 bits), and a newer copy of the open page merged into the older one's
 * index answers what a full sort of the newer copy does.
 */
import { describe, expect, it } from "vitest";
import { compactHit, compactRows, type CompactRows } from "../../src/refresh/compact.ts";
import { rowsHit } from "../../src/refresh/worker-path.ts";
import { PAGE_SIZE, ROW_BYTES } from "../../src/refresh/wire.ts";

/** A seeded PRNG (mulberry32), so a failure names its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 12-byte key hash; `family` keys share their first 32 bits (a prefix collision the bisection must walk). */
function hashOf(r: () => number, family?: Uint8Array): Uint8Array {
  const h = new Uint8Array(12);
  for (let i = 0; i < 12; i++) h[i] = Math.floor(r() * 256);
  if (family) h.set(family.subarray(0, 4), 0);
  return h;
}

/** A page's wire rows in `seq` order: `offsets` (ascending) with the key each names. */
function wire(offsets: number[], keys: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(offsets.length * ROW_BYTES);
  offsets.forEach((off, i) => {
    out[i * ROW_BYTES] = off >> 8;
    out[i * ROW_BYTES + 1] = off & 0xff;
    out.set(keys[i]!, i * ROW_BYTES + 2);
  });
  return out;
}

/** A random page: `m` distinct ascending offsets (0 and 4,095 likely), keys from a small pool (duplicates, families). */
function page(r: () => number, m: number, pool: Uint8Array[]) {
  const set = new Set<number>();
  if (m > 0 && r() < 0.5) set.add(0);
  if (m > 1 && r() < 0.5) set.add(PAGE_SIZE - 1);
  while (set.size < m) set.add(Math.floor(r() * PAGE_SIZE));
  const offsets = [...set].sort((a, b) => a - b);
  return { offsets, keys: offsets.map(() => pool[Math.floor(r() * pool.length)]!) };
}

function pool(r: () => number, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < size; i++) out.push(hashOf(r, out.length && r() < 0.3 ? out[Math.floor(r() * out.length)] : undefined));
  return out;
}

/** `from` and `head` around page `n`'s edges and inside it. */
function bound(r: () => number, n: number): number {
  const base = n * PAGE_SIZE;
  const picks = [base - 1, base, base + 1, base + PAGE_SIZE - 2, base + PAGE_SIZE - 1, base + PAGE_SIZE, base + Math.floor(r() * PAGE_SIZE)];
  return picks[Math.floor(r() * picks.length)]!;
}

/** Whether `c`'s rows are the multiset of `rows` and sorted by their first 32 key bits. */
function wellFormed(c: CompactRows, rows: Uint8Array) {
  const asSet = (a: Uint8Array) => {
    const out: string[] = [];
    for (let o = 0; o < a.length; o += ROW_BYTES) out.push(a.subarray(o, o + ROW_BYTES).join(","));
    return out.sort();
  };
  expect(asSet(c.rows)).toEqual(asSet(rows));
  for (let o = ROW_BYTES; o < c.rows.length; o += ROW_BYTES) {
    const p = (x: number) => new DataView(c.rows.buffer, c.rows.byteOffset + x + 2, 4).getUint32(0);
    expect(p(o - ROW_BYTES)).toBeLessThanOrEqual(p(o));
  }
}

describe("compact index (D-84)", () => {
  it("answers what the scan answers on random pages, at page edges, with duplicates and shared prefixes", () => {
    let checked = 0;
    let hits = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const keys = pool(r, 1 + Math.floor(r() * 40));
      const sizes = [0, 1, 2, 3, 17, 255, 1024, PAGE_SIZE];
      const m = sizes[Math.floor(r() * sizes.length)]!;
      const n = Math.floor(r() * 300);
      const { offsets, keys: ks } = page(r, m, keys);
      const rows = wire(offsets, ks);
      const c = compactRows(rows);
      wellFormed(c, rows);
      expect(c.last).toBe(m ? offsets[m - 1] : -1);
      for (let q = 0; q < 40; q++) {
        const from = bound(r, n);
        const head = bound(r, n);
        // Hashes asked: present keys, absent ones, and absent ones sharing a present key's first 32 bits.
        const asked: Uint8Array[] = [];
        for (let a = 1 + Math.floor(r() * 3); a > 0; a--) {
          const t = r();
          asked.push(t < 0.5 ? keys[Math.floor(r() * keys.length)]! : t < 0.8 ? hashOf(r, keys[Math.floor(r() * keys.length)]) : hashOf(r));
        }
        const scan = rowsHit({ n, closed: true, at: 0, rows }, from, head, asked);
        expect(compactHit(c, n, from, head, asked), `seed ${seed}, from ${from}, head ${head}`).toBe(scan);
        checked++;
        if (scan) hits++;
      }
    }
    // Both answers occur often enough for the comparison to mean something.
    expect(checked).toBe(12_000);
    expect(hits).toBeGreaterThan(1_000);
    expect(checked - hits).toBeGreaterThan(1_000);
  });

  it("an empty page holds nothing and merges into a later copy", () => {
    const empty = compactRows(new Uint8Array(0));
    expect(empty).toMatchObject({ rows: new Uint8Array(0), last: -1 });
    const h = hashOf(rng(7));
    expect(compactHit(empty, 3, 3 * PAGE_SIZE - 1, 4 * PAGE_SIZE, [h])).toBe(false);
    const later = wire([0, PAGE_SIZE - 1], [h, h]);
    const merged = compactRows(later, empty);
    wellFormed(merged, later);
    // The row at offset 0 is `seq` 4,096·n, the page's first: inside (from, head] only from 4,096·n − 1.
    expect(compactHit(merged, 3, 3 * PAGE_SIZE - 1, 3 * PAGE_SIZE, [h])).toBe(true);
    expect(compactHit(merged, 3, 3 * PAGE_SIZE, 4 * PAGE_SIZE - 2, [h])).toBe(false);
    expect(compactHit(merged, 3, 3 * PAGE_SIZE, 4 * PAGE_SIZE - 1, [h])).toBe(true);
  });

  it("a newer copy of the open page merges its suffix into the older index, as a full sort would", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const r = rng(1000 + seed);
      const keys = pool(r, 1 + Math.floor(r() * 30));
      const { offsets, keys: ks } = page(r, Math.floor(r() * 2000), keys);
      const cut = Math.floor(r() * (offsets.length + 1));
      const older = compactRows(wire(offsets.slice(0, cut), ks.slice(0, cut)));
      const rows = wire(offsets, ks);
      const merged = compactRows(rows, older);
      wellFormed(merged, rows);
      expect(merged.last).toBe(offsets.length ? offsets[offsets.length - 1] : -1);
      if (cut === offsets.length) expect(merged).toBe(older);
      // The merged copy's digest is the whole copy's: a third copy checks its prefix against the rows it holds.
      expect(merged.digest).toBe(compactRows(rows).digest);
      for (let q = 0; q < 30; q++) {
        const from = bound(r, 5);
        const head = bound(r, 5);
        const asked = [keys[Math.floor(r() * keys.length)]!, hashOf(r, keys[0])];
        expect(compactHit(merged, 5, from, head, asked), `seed ${seed}`).toBe(rowsHit({ n: 5, closed: false, at: 0, rows }, from, head, asked));
      }
    }
  });

  it("a copy that does not extend the older one is sorted again, never merged", () => {
    const r = rng(42);
    const keys = pool(r, 8);
    const a = page(r, 50, keys);
    const older = compactRows(wire(a.offsets, a.keys));
    // A shorter copy (its rows end below the older's last), and one of the same length whose last row differs.
    for (const offsets of [a.offsets.slice(0, 20), [...a.offsets.slice(0, 49), (a.offsets[49]! + 1) % PAGE_SIZE].sort((x, y) => x - y)]) {
      const rows = wire(offsets, a.keys.slice(0, offsets.length));
      const c = compactRows(rows, older);
      wellFormed(c, rows);
    }
  });

  it("a copy with the older one's length and last offset but other rows is sorted again (Mira 4862857145)", () => {
    const r = rng(43);
    const keys = pool(r, 8);
    const a = page(r, 50, keys);
    const older = compactRows(wire(a.offsets.slice(0, 30), a.keys.slice(0, 30)));
    // Row 10 holds another key in the newer copy: same row count below `older.last`, same last offset.
    const stranger = hashOf(r);
    const ks = a.keys.map((k, i) => (i === 10 ? stranger : k));
    const rows = wire(a.offsets, ks);
    const c = compactRows(rows, older);
    wellFormed(c, rows);
    const all = { from: -1, head: PAGE_SIZE * 6 };
    expect(compactHit(c, 5, all.from + 5 * PAGE_SIZE, all.head, [stranger])).toBe(true);
    expect(compactHit(c, 5, all.from + 5 * PAGE_SIZE, all.head, [stranger])).toBe(rowsHit({ n: 5, closed: false, at: 0, rows }, all.from + 5 * PAGE_SIZE, all.head, [stranger]));
    expect(c.digest).toBe(compactRows(rows).digest);
  });

  it("holds a full page in the bytes the scan holds (57,344)", () => {
    const r = rng(3);
    const { offsets, keys } = page(r, PAGE_SIZE, pool(r, PAGE_SIZE));
    const c = compactRows(wire(offsets, keys));
    expect(c.rows.byteLength).toBe(PAGE_SIZE * ROW_BYTES);
    expect(c.rows.byteLength).toBe(57_344);
  });
});
