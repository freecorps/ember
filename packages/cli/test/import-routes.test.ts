// Where the parents of a snapshot go (`src/import-routes.ts`), against a `Map`.
import { expect, it } from "vitest";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { Routes } from "../src/import-routes.ts";

const r = seededRandom(7);
const ids = Array.from({ length: 50_000 }, () => makeConvexId(10_001, r));
const shard = (i: number) => (i % 11 ? `org:${i % 700}` : null);

it("gives back each id's shard, null for one that goes nowhere, and undefined for an id that it does not have", () => {
  const routes = new Routes();
  for (const [i, id] of ids.entries()) {
    routes.set(id, shard(i));
    // (While it grows, too.)
    if (i % 997 === 0) expect(ids.slice(0, i + 1).every((x, j) => routes.get(x) === shard(j))).toBe(true);
  }
  expect(ids.every((id, i) => routes.get(id) === shard(i))).toBe(true);
  expect(Array.from({ length: 10_000 }, () => routes.get(makeConvexId(10_001, r))).every((x) => x === undefined)).toBe(true);
});

it("tells ids apart that have the same hash, and the last shard of an id counts", () => {
  // 8,000 ids on 500 hashes, half of which differ only in the second number.
  const few = (id: string) => [Number.parseInt(id.slice(0, 2), 36) % 250, id.charCodeAt(5) % 2] as const;
  const routes = new Routes(few);
  const want = new Map<string, string | null>();
  for (const [i, id] of ids.slice(0, 8000).entries()) {
    routes.set(id, shard(i));
    want.set(id, shard(i));
  }
  for (const id of [ids[0]!, ids[7999]!]) routes.set(id, "org:other"), want.set(id, "org:other");
  expect([...want].filter(([id, s]) => routes.get(id) !== s)).toEqual([]);
});

it("takes at most 34 bytes for each of many ids", () => {
  const routes = new Routes();
  for (let i = 0; i < 1_500_000; i++) routes.set(`k${i}`, `org:${i % 5000}`);
  const { hashes, shards, apart } = routes as unknown as { hashes: Uint32Array; shards: Uint32Array; apart: Map<string, string> };
  expect((hashes.byteLength + shards.byteLength) / 1_500_000).toBeLessThanOrEqual(34.3);
  expect(apart.size).toBe(0);
});
