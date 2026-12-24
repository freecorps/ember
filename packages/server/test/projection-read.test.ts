// `ctx.directory.projection(...)` (docs/design/projections.md §2, #249): the checks of a call, and pages put together from the
// buckets' own. The buckets here are lists in memory; the real ones are packages/testing/test/projections.test.ts and
// packages/runtime/test/projections.test.ts.
import { v } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { compareCodePoints } from "../src/directory.ts";
import { gidxKeyOf } from "../src/gidx.ts";
import { partitionOf } from "../src/hash.ts";
import { defineProjection } from "../src/projection.ts";
import { projectionReader, type ProjectionPage, type ProjectionQuery } from "../src/projection-read.ts";
import type { ProjectionListed } from "../src/projection-state.ts";

const define = (version = 1) => defineProjection("sums", { from: ["orders" as never], shard: "org", version, value: v.object({ n: v.number(), plan: v.nullable(v.string()) }), orderBy: ["n", "plan"], map: () => ({ n: 0, plan: null }) });
const sums = define();
type Value = { n: number; plan: string | null };

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
/** The rows as the order of the buckets has them: SQLite compares keys byte by byte, and names by code points. */
const ordered = (rows: ReadonlyArray<{ shard: string; value: Value }>, field: "n" | "plan" | null, desc: boolean) =>
  rows.map((r) => ({ ...r, key: field && gidxKeyOf([r.value[field]]) })).sort((a, b) => ((a.key && b.key ? compareCodePoints(hexOf(a.key), hexOf(b.key)) : 0) || compareCodePoints(a.shard, b.shard)) * (desc ? -1 : 1));

function world(rows: ReadonlyArray<{ shard: string; value: Value }>, n: number) {
  const calls: Array<{ b: number; q: ProjectionQuery; rows: number }> = [];
  const incomplete = new Set<number>();
  const ask = async (b: number, q: ProjectionQuery): Promise<ProjectionPage> => {
    const mine = rows.filter((r) => partitionOf(r.shard, n) === b);
    let page: { rows: ProjectionListed[]; more: boolean };
    if ("shards" in q) page = { rows: ordered(mine, null, false).filter((r) => q.shards.includes(r.shard)).map((r) => ({ ...r, at: 5 })), more: false };
    else {
      const all = ordered(mine, q.order as "n" | "plan" | null, q.desc);
      const at = q.after;
      const from = !at ? 0 : all.findIndex((r) => ((r.key && at.key ? compareCodePoints(hexOf(r.key), hexOf(at.key)) : 0) || compareCodePoints(r.shard, at.shard)) * (q.desc ? -1 : 1) > 0);
      const rest = from < 0 ? [] : all.slice(from);
      page = { rows: rest.slice(0, q.limit).map((r) => ({ ...r, at: 5 })), more: rest.length > q.limit };
    }
    calls.push({ b, q, rows: page.rows.length });
    return { ...page, complete: !incomplete.has(b), failing: incomplete.has(b) ? 2 : 0 };
  };
  return { calls, incomplete, reader: projectionReader(sums, { projections: [sums], forbidden: null, buckets: () => n, buildOf: () => 7, ask }) };
}
const some = (count: number, seed = 1) => {
  let x = seed;
  const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
  return Array.from({ length: count }, (_, i) => ({ shard: `org:${["a.", "é", "z", "😀", ""][i % 5]}${i}`, value: { n: Math.floor(rnd() * 12) - 6, plan: rnd() < 0.3 ? null : `p${Math.floor(rnd() * 4)}` } }));
};

describe("list", () => {
  it("every page, put together, is the whole list in its order: by each field and by name, both ways, for many sizes", async () => {
    for (const [count, n] of [[0, 4], [1, 4], [3, 32], [40, 1], [150, 4], [150, 32]] as const) {
      const rows = some(count, count + n);
      const { reader } = world(rows, n);
      for (const orderBy of [undefined, "n", "plan"] as const)
        for (const order of ["asc", "desc"] as const)
          for (const limit of [1, 7, 100]) {
            if (count > 40 && limit === 1) continue;
            const seen: string[] = [];
            let cursor: string | null = null;
            for (let page = 0; ; page++) {
              expect(page).toBeLessThan(400);
              const r = await reader.list({ ...(orderBy ? { orderBy } : {}), order, limit, cursor });
              expect(r.rows.length).toBeLessThanOrEqual(limit);
              seen.push(...r.rows.map((x) => x.shard));
              if ((cursor = r.cursor) === null) break;
            }
            expect(seen, `${count} rows, ${n} buckets, by ${orderBy} ${order}, ${limit} a page`).toEqual(ordered(rows, orderBy ?? null, order === "desc").map((x) => x.shard));
          }
    }
  });

  it("asks every bucket for few rows, says the caller's build and version, and is complete only when each one is", async () => {
    const w = world(some(600), 32);
    const r = await w.reader.list({ orderBy: "n" });
    expect([r.rows.length > 25, r.complete, w.calls.length]).toEqual([true, true, 32]);
    expect(w.calls.reduce((sum, c) => sum + c.rows, 0)).toBeLessThan(32 * 8);
    expect(w.calls[0]!.q).toMatchObject({ proj: sums.manifest.id, build: 7, version: 1, order: "n", desc: false, after: null });
    w.incomplete.add(9);
    w.incomplete.add(3);
    expect(await w.reader.list({})).toMatchObject({ complete: false, failing: 4 });
    const lacks = Array.from({ length: 99 }, (_, i) => `org:${i}`).find((s) => partitionOf(s, 32) === 9)!;
    expect(await w.reader.get(lacks)).toEqual({ row: null, complete: false, failing: true });
  });

  it("takes no cursor of another list", async () => {
    const { reader } = world(some(40), 4);
    const { cursor } = await reader.list({ orderBy: "n", limit: 3 });
    const byName = (await reader.list({ limit: 3 })).cursor!;
    for (const o of [{ orderBy: "plan" as const, cursor }, { orderBy: "n" as const, order: "desc" as const, cursor }, { cursor }, { orderBy: "n" as const, cursor: byName }, { cursor: "x" }, { cursor: 7 as unknown as string }, { orderBy: "n" as const, cursor: `${cursor!.split(".").slice(0, 3).join(".")}.0g.org:a` }])
      await expect(reader.list(o)).rejects.toMatchObject({ code: "InvalidCursor" });
    for (const [o, message] of [[{ orderBy: "x" }, /no order by "x" \(its orderBy: n, plan\)/], [{ order: "up" }, /"asc" or "desc"/], [{ limit: 0 }, /1 to 100/], [{ limit: 101 }, /1 to 100/]] as const) await expect(reader.list(o as never)).rejects.toThrow(message);
  });
});

describe("get and getMany", () => {
  it("ask only the buckets of the shards, once each, and say which rows there are", async () => {
    const rows = some(30);
    const w = world(rows, 8);
    const asked = [...rows.slice(0, 5).map((r) => r.shard), rows[0]!.shard, "org:nobody"];
    const r = await w.reader.getMany(asked);
    expect(r.rows.map((x) => x.shard).sort()).toEqual(rows.slice(0, 5).map((x) => x.shard).sort());
    expect(w.calls.map((c) => c.b).sort()).toEqual([...new Set(asked.map((s) => partitionOf(s, 8)))].sort());
    expect(await w.reader.get(rows[3]!.shard)).toEqual({ row: { ...rows[3]!, at: 5 }, complete: true, failing: false });
    expect(await w.reader.get("org:nobody")).toEqual({ row: null, complete: true, failing: false });
    expect(await w.reader.getMany([])).toEqual({ rows: [], complete: true, failing: 0 });
    await expect(w.reader.get("user:1")).rejects.toThrow(/rows of the shards org:<key>, not of "user:1"/);
    await expect(w.reader.getMany(Array.from({ length: 1001 }, (_, i) => `org:${i}`))).rejects.toThrow(/up to 1000/);
  });
});

it("refuses a public action, and a projection that the app does not name or that is another version", () => {
  const o = { projections: [sums], forbidden: null, buckets: () => 4, buildOf: () => 1, ask: async () => ({ rows: [], more: false, complete: true, failing: 0 }) };
  expect(() => projectionReader(sums, { ...o, forbidden: "admin:list" })).toThrow(expect.objectContaining({ code: "DirectoryForbidden" }));
  for (const p of [define(2), null, "sums"]) expect(() => projectionReader(p as never, o)).toThrow(expect.objectContaining({ code: "ValidationError" }));
  expect(() => projectionReader(sums, { ...o, projections: [] })).toThrow(/not a projection of this app/);
});
