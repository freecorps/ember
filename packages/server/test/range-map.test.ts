// The #225 admission rule against a flat oracle. All cuts of a four-token space, with
// a stale or current request at every owner, including a restart from the same layout.
import { expect, test } from "vitest";
import { admitsRange, RangeTable } from "../src/range-map.ts";

const end = 65536;
const unit = end / 4;
const shard = "org:a";
const layouts = Array.from({ length: 8 }, (_, mask) => {
  const cuts = [0, ...[1, 2, 3].filter((i) => (mask & (1 << (i - 1))) !== 0), 4];
  return cuts.slice(1).map((hi, i) => {
    const lo = cuts[i]!;
    return { lo: lo * unit, hi: hi * unit, owner: lo + 1, epoch: lo * 4 + hi };
  });
});
const states = ["serving", "staging", "fenced", "retired"] as const;
type Entry = (typeof layouts)[number][number];
type Ref = Entry & { shard: string; generation: number; version: number };
type Local = Ref & { state: typeof states[number] };
type Ask = Ref & { token: number };
type Decide = (local: Local, ask: Ask) => boolean;

function walk(admit: Decide): number {
  let errors = 0;
  for (const before of layouts) for (const now of layouts) {
    const cached = new RangeTable(shard, { shard, generation: 2, version: 1, entries: before });
    const flat = new Array<Entry>();
    for (const entry of now) for (let t = entry.lo; t < entry.hi; t += unit) flat.push(entry);
    for (const token of [0, 1, 2, 3].flatMap((i) => [i * unit, (i + 1) * unit - 1])) {
      const current = flat[Math.floor(token / unit)]!;
      const old = before.find((e) => e.lo <= token && token < e.hi)!;
      const route = cached.route(token);
      if (route.owner !== old.owner || route.epoch !== old.epoch) errors++;
      for (const entry of now) for (const state of states) {
        const local = { ...entry, state, generation: 2, version: 2, shard };
        for (const generation of [1, 2]) for (const tenant of [shard, "org:b"]) {
          const ask = { ...route, shard: tenant, generation };
          const expected = tenant === shard && generation === 2 && state === "serving" && current === entry &&
            old.lo === current.lo && old.hi === current.hi;
          if (admit(local, ask) !== expected) errors++;
        }
      }
    }
  }
  return errors;
}

test("an unchanged owner can still admit a stale map, but only for its serving interval", () => {
  expect(walk(admitsRange)).toBe(0);
  expect(walk((local, ask) => admitsRange({ ...local, state: "serving" }, ask))).toBeGreaterThan(0);
  expect(walk((local, ask) => admitsRange({ ...local, generation: ask.generation }, ask))).toBeGreaterThan(0);
  expect(walk((local, ask) => admitsRange({ ...local, epoch: ask.epoch, hi: ask.hi }, ask))).toBeGreaterThan(0);
});

const map = { shard, generation: 1, version: 8, entries: layouts[7]! };

test("no gaps, overlap, empty intervals, duplicated owners or invalid stamps", () => {
  const [a, b, c, d] = map.entries as [Entry, Entry, Entry, Entry];
  for (const entries of [[], [b, c, d], [a, b, c], [a, c, d], [b, a, c, d], [a, a, b, c, d],
    [a, { ...b, owner: a.owner }, c, d], [a, { ...b, hi: b.lo }, c, d], [a, b, c, { ...d, hi: end + 1 }]])
    expect(() => new RangeTable(shard, { ...map, entries })).toThrow();
  for (const n of [0, -1, 1.5, Infinity, NaN, 2 ** 53]) {
    for (const bad of [{ version: n }, { generation: n }, { entries: [{ ...a, owner: n }, b, c, d] },
      { entries: [{ ...a, epoch: n }, b, c, d] }, { entries: [{ ...a, hi: n }, { ...b, lo: n }, c, d] }])
      expect(() => new RangeTable(shard, { ...map, ...bad })).toThrow();
  }
  expect(() => new RangeTable("org:b", map)).toThrow();
});

test("the lookup covers all 16-bit tokens and keeps no mutable RPC references", () => {
  const input = { ...map, entries: map.entries.map((e) => ({ ...e })) };
  const table = new RangeTable(shard, input);
  input.entries[0]!.owner++;
  input.entries.length = 0;
  let wrong = 0;
  for (let token = 0; token < end; token++) if (table.route(token).owner !== 1 + Math.floor(token / unit)) wrong++;
  expect(wrong).toBe(0);
  expect(Object.isFrozen(table.map.entries[0])).toBe(true);
  expect(Object.isFrozen(table.map.entries)).toBe(true);
  for (const n of [-1, 0.5, NaN, end, Infinity]) expect(() => table.route(n)).toThrow();
});

test("a stale epoch, unknown owner or forged token cannot reach the guarded turn", () => {
  const ask = new RangeTable(shard, map).route(unit);
  const local = { ...ask, state: "serving" as const };
  expect(admitsRange(local, ask)).toBe(true);
  expect(admitsRange(null, ask)).toBe(false);
  for (const bad of [{ token: unit - 1 }, { token: unit * 2 }, { token: unit + 0.5 }, { epoch: ask.epoch + 1 },
    { owner: ask.owner + 1 }, { version: 0 }, { hi: ask.hi + 1 }, { lo: ask.lo - 1 }])
    expect(admitsRange(local, { ...ask, ...bad })).toBe(false);
});
