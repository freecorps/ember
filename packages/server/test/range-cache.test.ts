// No real time or network. A fill can finish after a restore, an eviction or another request's WrongRange.
import { expect, test } from "vitest";
import { RangeCache } from "../src/range-cache.ts";
import type { RangeMap } from "../src/range-map.ts";

const shard = "org:a";
function map(name = shard, version = 1, generation = 1): RangeMap {
  return { shard: name, generation, version, entries: [{ lo: 0, hi: 65536, owner: version, epoch: version }] };
}

function held() {
  let release!: (m: RangeMap) => void;
  const promise = new Promise<RangeMap>((resolve) => { release = resolve; });
  return { promise, release };
}

test("coalesce misses per tenant, never across cache owners, expire from fill without sliding", async () => {
  let now = 0;
  const reads: string[] = [];
  const load = async (s: string) => { reads.push(s); return map(s); };
  const a = new RangeCache(load, () => now);
  const b = new RangeCache(load, () => now);
  const [first, second] = await Promise.all([a.get(shard), a.get(shard)]);
  expect(first).toBe(second);
  await b.get(shard);
  await a.get("org:b");
  now = 299999;
  expect(await a.get(shard)).toBe(first);
  now++;
  expect(await a.get(shard)).not.toBe(first);
  expect(reads).toEqual([shard, shard, "org:b", shard]);
});

test("classifies initial and refresh callers independently before any fill settles", async () => {
  const cache = new RangeCache(async () => map(), () => 0);
  const first = cache.lookup(shard, "initial");
  const joined = cache.lookup(shard, "initial");
  expect(joined.result).toBe(first.result);
  const retry = cache.lookup(shard, "refresh");
  const second = cache.lookup(shard, "refresh");
  const next = cache.lookup(shard, "initial");
  expect([first.source, joined.source, retry.source, second.source, next.source])
    .toEqual(["load", "join", "load", "join", "join"]);
  expect(second.result).toBe(retry.result);
  expect(next.result).toBe(retry.result);
  expect(await first.result).toBe(await retry.result);
  expect(cache.lookup(shard, "initial").source).toBe("resident");
});

test("a refresh bypasses an older fill and a delayed answer cannot replace the restored map", async () => {
  for (const newestFirst of [true, false]) {
    const old = held();
    const fresh = held();
    let n = 0;
    const cache = new RangeCache(() => ++n === 1 ? old.promise : fresh.promise, () => 0);
    const a = cache.get(shard);
    const b = cache.refresh(shard);
    const c = cache.refresh(shard);
    const d = cache.get(shard);
    if (!newestFirst) old.release(map(shard, 20));
    fresh.release(map(shard, 1, 2));
    const restored = await b;
    if (newestFirst) old.release(map(shard, 20));
    expect((await a).map.generation).toBe(2);
    expect(await c).toBe(restored);
    expect(await d).toBe(restored);
    expect(await cache.get(shard)).toBe(restored);
    expect(n).toBe(2);
  }
});

test("a rejected refresh cannot make the old entry readable or poison the next fill", async () => {
  for (const wrong of [map(shard, 1, 1), map(shard, 1, 2), map("org:b"), { ...map(shard, 2, 2), entries: map().entries }]) {
    const answers = [map(shard, 2, 2), wrong, map(shard, 3, 2)];
    const cache = new RangeCache(async () => answers.shift()!, () => 0);
    await cache.get(shard);
    await expect(cache.refresh(shard)).rejects.toThrow();
    expect((await cache.get(shard)).map.version).toBe(3);
    expect(answers).toEqual([]);
  }
});

test("bounded LRU and oversized maps do not leave an entry behind", async () => {
  const reads: string[] = [];
  const load = async (s: string) => { reads.push(s); return map(s); };
  const cache = new RangeCache(load, () => 0, { tenants: 2, bytes: 8192 });
  for (const s of ["org:a", "org:b", "org:a", "org:c", "org:a", "org:b"]) await cache.get(s);
  expect(reads).toEqual(["org:a", "org:b", "org:c", "org:b"]);
  const tiny = new RangeCache(load, () => 0, { tenants: 2, bytes: 1 });
  for (let i = 0; i < 2; i++) expect((await tiny.get(shard)).route(0).owner).toBe(1);
  expect(reads.length).toBe(6);
});

test("after eviction a fresh observation supersedes a delayed answer", async () => {
  const old = held();
  let n = 0;
  const cache = new RangeCache(async (s) => ++n === 2 ? old.promise : map(s, n), () => 0, { tenants: 1, bytes: 8192 });
  await cache.get(shard);
  const pending = cache.refresh(shard);
  await cache.get("org:b");
  const current = await cache.refresh(shard);
  old.release(map());
  expect(await pending).toBe(current);
  expect(await cache.get(shard)).toBe(current);
  expect(n).toBe(4);
});

test("a failed loader releases its slot and a restore can restart the version", async () => {
  let n = 0;
  const cache = new RangeCache(() => {
    if (++n === 1) throw new Error("offline");
    return Promise.resolve(n === 2 ? map(shard, 99) : map(shard, 1, 2));
  }, () => 0);
  await expect(cache.get(shard)).rejects.toThrow("offline");
  expect((await cache.get(shard)).map.version).toBe(99);
  expect((await cache.refresh(shard)).map.generation).toBe(2);
  expect((await cache.get(shard)).map.version).toBe(1);
  expect(n).toBe(3);
});

test("an oversized map cannot evict the warm tenants that fit", async () => {
  const reads: string[] = [];
  const cache = new RangeCache(async (s) => {
    reads.push(s);
    if (s === shard) return map(s);
    return { ...map(s), entries: [
      { lo: 0, hi: 1024, owner: 1, epoch: 1 },
      { lo: 1024, hi: 65536, owner: 2, epoch: 1 },
    ] };
  }, () => 0, { tenants: 1, bytes: 300 });
  await cache.get(shard);
  await cache.get("org:b");
  await cache.get(shard);
  expect(reads).toEqual([shard, "org:b"]);
});

test("WrongRange after a restore cannot join a refresh dispatched before the restore", async () => {
  const old = held();
  const started = held();
  let n = 0;
  const cache = new RangeCache(async () => {
    if (++n > 1) return map(shard, 1, 2);
    started.release(map());
    return old.promise;
  }, () => 0);
  const before = cache.refresh(shard);
  await started.promise;
  const after = cache.refresh(shard);
  old.release(map());
  expect((await after).map.generation).toBe(2);
  expect((await before).map.generation).toBe(2);
  expect((await cache.get(shard)).map.generation).toBe(2);
  expect(n).toBe(2);
});

test("invalidated fills have no right to resurrect evicted tenants", async () => {
  const heldReads = Array.from({ length: 10 }, held);
  const seen = new Set<string>();
  const cache = new RangeCache((s) => {
    if (seen.has(s)) return Promise.resolve(map(s, 1, 2));
    seen.add(s);
    const i = Number(s.slice(4));
    return heldReads[i]?.promise ?? Promise.resolve(map(s));
  }, () => 0, { tenants: 1, bytes: 300 });
  const pending = heldReads.map((_, i) => cache.get("org:" + i));
  // A refresh supersedes the old generation. Only then evict its replacement from the LRU.
  for (let i = 0; i < heldReads.length; i++) expect((await cache.refresh("org:" + i)).map.generation).toBe(2);
  const resident = await cache.get("org:next");
  for (const [i, read] of heldReads.entries()) {
    read.release(map("org:" + i));
    await expect(pending[i]).rejects.toThrow("superseded");
  }
  expect(await cache.get("org:next")).toBe(resident);
});

test("one resident slot does not prevent concurrent cold reads of A, B, A from coalescing", async () => {
  const reads: string[] = [];
  const cache = new RangeCache(async (s) => {
    reads.push(s);
    return map(s);
  }, () => 0, { tenants: 1, bytes: 300 });
  const [a, b, again] = await Promise.all([cache.get(shard), cache.get("org:b"), cache.get(shard)]);
  expect(reads).toEqual([shard, "org:b"]);
  expect(a).toBe(again);
  expect(a.map.shard).toBe(shard);
  expect(b.map.shard).toBe("org:b");
});

test("a different tenant can fill the LRU while an earlier cold read still has waiters", async () => {
  const first = held();
  const reads: string[] = [];
  const cache = new RangeCache(async (s) => {
    reads.push(s);
    return s === shard ? first.promise : map(s);
  }, () => 0, { tenants: 1, bytes: 300 });
  const pending = cache.get(shard);
  await cache.get("org:b");
  const joined = cache.get(shard);
  first.release(map());
  const [a, b] = await Promise.all([pending, joined]);
  expect(a).toBe(b);
  expect(reads).toEqual([shard, "org:b"]);
});
