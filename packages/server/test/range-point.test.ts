import { expect, test } from "vitest";
import { RangeCache } from "../src/range-cache.ts";
import { RangePointReader, type PointProof, type PointSource } from "../src/range-point.ts";

const shard = "org:a";
const point = { table: "orders", id: "old:id", token: 9 };
const ok = <T>(value: T) => ({ ok: true, value } as const);
const wrong = { ok: false, code: "WrongRange" } as const;
const found = (value: number) => ok({ kind: "found", value } as const);
const missing = ok({ kind: "missing" } as const);
const forward = (token: number) => ok({ kind: "forward", token } as const);
function setup() {
  let loads = 0;
  const cache = new RangeCache(async s => ({ shard: s, generation: ++loads, version: 1,
    entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] }), () => 0);
  return { reader: new RangePointReader(cache), cache, loads: () => loads };
}

test("small model: only the actual row or a proved absence can answer, including after reassignment", async () => {
  for (const candidate of [undefined, 0, 9, 12, 65536, NaN]) for (const first of [0, 9, 12, null])
    for (const second of [0, 9, 12, null]) {
      const { reader, loads } = setup();
      for (const owner of [first, second]) {
        const path: number[] = [];
        const result = await reader.read<number>(shard, { ...point, candidate }, async ({ token }) => {
          path.push(token);
          if (token === owner) return found(token);
          return token === point.token && owner !== null ? forward(owner) : missing;
        });
        expect(result).toEqual(ok(owner));
        expect(path.length).toBeLessThanOrEqual(3);
        if (owner === null) expect(path.at(-1)).toBe(point.token);
      }
      expect(loads()).toBe(1);
    }
});

test("a delayed positive hint belongs only to its exact map, table, tenant and locator", async () => {
  const { cache, reader } = setup();
  const warm = async (s: string, p: typeof point) => reader.read<number>(s, p, async r => found(r.token));
  await reader.read(shard, { ...point, candidate: 0 }, async () => found(42));
  expect(await warm(shard, point)).toEqual(ok(0));
  expect(await warm(shard, { ...point, table: "other" })).toEqual(ok(9));
  expect(await warm(shard, { ...point, token: 11 })).toEqual(ok(11));
  expect(await warm("org:b", point)).toEqual(ok(9));
  await reader.read(shard, point, async () => {
    await cache.refresh(shard);
    return found(42);
  });
  expect(await warm(shard, point)).toEqual(ok(9));
});

test("hints stay bounded and an oversized id still reaches its locator", async () => {
  const { reader } = setup();
  const long = "x".repeat(257);
  for (const id of [...Array.from({ length: 33 }, (_, i) => String(i)), long])
    await reader.read(shard, { ...point, id, candidate: 0 }, async () => found(42));
  for (const id of ["0", "1", long])
    expect(await reader.read(shard, { ...point, id }, async r => found(r.token))).toEqual(ok(id === "1" ? 0 : 9));
});

test("one refresh across all hops, even when the forward is refused twice", async () => {
  for (const refused of ["hint", "locator", "forward"] as const) {
    const { reader, loads } = setup();
    const path: [PointSource, number][] = [];
    const result = await reader.read(shard, { ...point, candidate: 0 }, async (r, source) => {
      path.push([source, r.generation]);
      if (r.generation === 1 && source === refused) return wrong;
      if (source === "hint") return missing;
      if (source === "locator") return forward(14);
      return wrong;
    });
    expect(result).toEqual(wrong);
    expect(loads()).toBe(2);
    expect(path.slice(-3)).toEqual([[refused, 1], ["locator", 2], ["forward", 2]]);
  }
});

test("a stale hint cannot redirect, report absence or poison a subsequent read", async () => {
  const { reader } = setup();
  const path: number[] = [];
  const send = async ({ token }: { token: number }) => {
    path.push(token);
    return token === 0 ? forward(13) : missing;
  };
  expect(await reader.read(shard, { ...point, candidate: 0 }, send)).toEqual(ok(null));
  expect(await reader.read(shard, point, send)).toEqual(ok(null));
  expect(path).toEqual([0, 9, 9]);
});

test("fail closed on a chain, unknown placement, invalid token or lost reply", async () => {
  const { reader, loads } = setup();
  for (const proof of [forward(9), forward(14), forward(-1), forward(65536), ok<PointProof<number>>({ kind: "unknown" })])
    await expect(reader.read(shard, point, async () => proof)).rejects.toThrow("Unresolved range placement");
  await expect(reader.read(shard, point, async () => { throw new Error("lost"); })).rejects.toThrow("lost");
  expect(loads()).toBe(1);
});

test("an empty forwarded lookup cannot stand in for evidence of a deletion", async () => {
  const { reader } = setup();
  const read = (proof: PointProof<number>) => reader.read<number>(shard, point, async (_, source) =>
    source === "locator" ? forward(0) : ok(proof));
  await expect(read({ kind: "missing" })).rejects.toThrow("Unresolved range placement");
  expect(await read({ kind: "deleted" })).toEqual(ok(null));
});
