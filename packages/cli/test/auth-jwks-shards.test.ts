/**
 * `EMBER_AUTH_JWKS` at N Auth shards (#217 c6c, docs/design/auth-sharding.md §7.1, A4-6): `embeddedJwksOf` merges a
 * rotation's or JWKS answer by its shards' lines, one live key per shard first, then each shard's next key in turn,
 * under #303's budget. Keys are Better Auth's Ed25519 public keys with 33-character tagged kids; every case is built
 * from its indexes, nothing random.
 */
import { describe, expect, it } from "vitest";
import { EMBER_AUTH_JWKS_BUDGET, embeddedJwks, embeddedJwksNote, embeddedJwksOf } from "../src/auth-jwks.ts";

const kidOf = (shard: number, rank: number) => `e${String(shard).padStart(3, "0")}${String(rank).padStart(4, "0")}${"k".repeat(25)}`;
const key = (shard: number, rank: number) => ({ alg: "EdDSA", crv: "Ed25519", kty: "OKP", x: `${String(shard * 100 + rank).padStart(6, "0")}${"x".repeat(37)}`, kid: kidOf(shard, rank) });

/** An answer of `n` shards with `per` keys each (rank 0 the live key), shard by shard, as `tierRotate` answers. */
function answer(n: number, per: number, order: "newest-first" | undefined = "newest-first") {
  const shards = Array.from({ length: n }, (_, shard) => ({ shard, wrappedUnder: 1, kids: Array.from({ length: per }, (_, r) => kidOf(shard, r)), ...(order ? { order } : {}) }));
  return { keys: shards.flatMap((s) => s.kids.map((_, r) => key(s.shard, r))), shards };
}
const held = (text: string | null) => (text ? (JSON.parse(text) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid) : []);
const bytes = (keys: unknown[]) => Buffer.byteLength(JSON.stringify({ keys }), "utf8");

describe("EMBER_AUTH_JWKS at N Auth shards (§7.1)", () => {
  it("every shard's live key first, up to N = 32, then the retired ones by rank, shard after shard", () => {
    for (const n of [2, 8, 16, 32]) {
      const fit = embeddedJwksOf(answer(n, 3));
      const kids = held(fit.text);
      expect(kids.slice(0, n), `N = ${n}`).toEqual(Array.from({ length: n }, (_, s) => kidOf(s, 0)));
      // Then rank 1 of each shard in turn, as far as the budget goes.
      expect(kids.slice(n), `N = ${n}`).toEqual(Array.from({ length: kids.length - n }, (_, i) => kidOf(i % n, 1 + Math.floor(i / n))));
      expect(fit).toMatchObject({ kept: kids.length, total: 3 * n, ordered: true, shards: n });
    }
  });

  it("at N = 64 the live keys alone exceed the budget: as many as fit, no retired key, the rest fetched by kid", () => {
    const fit = embeddedJwksOf(answer(64, 2));
    const kids = held(fit.text);
    expect(kids.length).toBeLessThan(64);
    expect(kids).toEqual(Array.from({ length: kids.length }, (_, s) => kidOf(s, 0)));
    expect(embeddedJwksNote(fit)).toBe(`EMBER_AUTH_JWKS holds ${kids.length} of the 128 keys of 64 Auth shards (each shard's live key first, then by rank: each shard's next newest) (Cloudflare caps a secret at 5 KB); the Worker verifies a token signed with another key through the Auth DO`);
  });

  it("the budget is exact: the set written fits, and the next key would not", () => {
    for (const n of [16, 32, 64]) {
      const set = answer(n, 3);
      const fit = embeddedJwksOf(set);
      const kids = held(fit.text);
      const byKid = new Map(set.keys.map((k) => [k.kid, k]));
      expect(Buffer.byteLength(fit.text!, "utf8")).toBeLessThanOrEqual(EMBER_AUTH_JWKS_BUDGET);
      // The key the merge takes next (rank r of shard s in turn) does not fit.
      const next = kids.length < n ? kidOf(kids.length, 0) : kidOf((kids.length - n) % n, 1 + Math.floor((kids.length - n) / n));
      expect(bytes([...kids.map((k) => byKid.get(k)), byKid.get(next)])).toBeGreaterThan(EMBER_AUTH_JWKS_BUDGET);
    }
  });

  it("a shard line without its order (an older Auth DO): the union as today's unordered set, never cut on a guessed order", () => {
    const set = answer(8, 3);
    set.shards[5] = { ...set.shards[5]!, order: undefined } as never;
    expect(embeddedJwksOf(set)).toEqual(embeddedJwks({ keys: set.keys }));
    // A top-level `order` on a sharded answer is ignored (Mira 4905818188, reversing 4905686098 there): a per-shard
    // interleave has no union order, so the cut stays the unordered one. An answer without `shards` keeps its order.
    const big = answer(8, 6);
    big.shards[5] = { ...big.shards[5]!, order: undefined } as never;
    const ordered = { ...big, order: "newest-first" as const };
    expect(embeddedJwksOf(ordered)).toEqual(embeddedJwks({ keys: big.keys }));
    expect(embeddedJwksOf(ordered)).not.toEqual(embeddedJwks({ keys: big.keys, order: "newest-first" }));
    expect(embeddedJwksOf({ keys: big.keys, order: "newest-first" })).toEqual(embeddedJwks({ keys: big.keys, order: "newest-first" }));
  });

  it("a sharded answer is written with each key's public members only, in its own order, whatever path wrote it (C-n3 on #419)", () => {
    const set = answer(2, 2);
    const priv = { ...set, keys: set.keys.map((k, i) => (i === 1 ? { ...k, d: "PRIVATE", p: "P", use: "sig" } : k)) };
    const fit = embeddedJwksOf(priv);
    expect(fit.text).not.toMatch(/PRIVATE|"d"|"p"/);
    expect(JSON.parse(fit.text!).keys[2]).toEqual({ alg: "EdDSA", crv: "Ed25519", kty: "OKP", x: set.keys[1]!.x, kid: set.keys[1]!.kid, use: "sig" });
    // Without private members: byte for byte what the answer held.
    expect(embeddedJwksOf(set).text).toBe(JSON.stringify({ keys: [0, 2, 1, 3].map((i) => set.keys[i]) }));
  });

  it("an answer whose lines lack their order (the unordered cut) is written with public members only too (D-3 on #419)", () => {
    const ordered = answer(2, 2);
    const set = { ...ordered, shards: ordered.shards.map(({ order: _, ...l }) => l) };
    const priv = { ...set, keys: set.keys.map((k, i) => (i === 1 ? { ...k, d: "PRIVATE", dp: "DP" } : k)) };
    const fit = embeddedJwksOf(priv);
    expect(fit.ordered).toBe(false);
    expect(fit.text).not.toMatch(/PRIVATE|"d"|"dp"/);
    expect(fit.text).toBe(embeddedJwks({ keys: set.keys }).text);
  });

  it("a partial emergency's static line (its keys the Worker's current set) is taken in that set's order, in the round robin (M-1 on #419)", () => {
    const set = answer(4, 12);
    set.shards[2] = { shard: 2, wrappedUnder: null, kids: set.shards[2]!.kids, static: true } as never;
    const r = embeddedJwksOf(set);
    expect(r.ordered).toBe(true);
    expect(held(r.text).slice(0, 4)).toEqual([0, 1, 2, 3].map((k) => kidOf(k, 0)));
  });

  it("N = 1 (no shards): byte-identical to embeddedJwks", () => {
    const one = { keys: Array.from({ length: 50 }, (_, r) => key(0, r)), order: "newest-first" as const };
    expect(embeddedJwksOf(one)).toEqual(embeddedJwks(one));
    expect(embeddedJwksOf({ keys: one.keys })).toEqual(embeddedJwks({ keys: one.keys }));
  });
});
