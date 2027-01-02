import { expect, test } from "bun:test";
import { summarizeNight } from "./simulation-night.mjs";

const parts = Array.from({ length: 10 }, (_, i) => ({
  from: 9000000 + i * 100000, seeds: 100000, ops: 2000000, events: 9000000, bad: [] as { seed: number }[], counts: {
    "range frozen history": 6250, "range registered patch": 6250, "range fixed RPC": 6250, "range refresh race": 6250, "range preflight": 6250,
    "range static group": 3125, "range static group RPC": 3125, crash: 4, "range cold": 100000, "range warm": 500000, "range stale": 100000, "range boundary change": 75000, "range epoch change": 25000,
  },
}));

test("only a complete night of distinct successful seed ranges is green", () => {
  expect(summarizeNight(9, [...parts].reverse(), "success")).toMatchObject({ green: true, seeds: 1000000, ops: 20000000, crashes: 40, stale: 1000000, frozen: 62500, registered: 62500, fixedRpc: 62500, races: 62500, preflights: 62500, groups: 31250, groupRpc: 31250 });
  expect(summarizeNight(9, parts.slice(1), "success").green).toBe(false);
  expect(summarizeNight(9, [...parts.slice(1), parts[1]!], "success").green).toBe(false);
  expect(summarizeNight(9, parts, "failure").green).toBe(false);
  expect(summarizeNight(8, parts, "success").green).toBe(false);
});

test("a partial result keeps its failing seeds", () => {
  const one = { ...parts[0]!, seeds: 9, bad: [{ seed: 9000008 }] };
  expect(summarizeNight(9, [one], "failure")).toMatchObject({ green: false, seeds: 9, failures: [9000008] });
});

test("the nightly count includes crashes that rolled back dirty writes", () => {
  const dirty = { ...parts[0]!, counts: { crash: 2, "crash that lost writes": 3 } };
  expect(summarizeNight(9, [dirty], "failure").crashes).toBe(5);
});

test("missing range coverage cannot qualify, even if two parts compensate in the total", () => {
  const part = (i: number, patch: Record<string, number>) => ({ ...parts[i]!, counts: { ...parts[i]!.counts, ...patch } });
  expect(summarizeNight(9, [part(0, { "range frozen history": 6249 }), part(1, { "range frozen history": 6251 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range registered patch": 6249 }), part(1, { "range registered patch": 6251 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range fixed RPC": 6249 }), part(1, { "range fixed RPC": 6251 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range refresh race": 6249 }), part(1, { "range refresh race": 6251 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range preflight": 6249 }), part(1, { "range preflight": 6251 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range static group": 3124 }), part(1, { "range static group": 3126 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range static group RPC": 3124 }), part(1, { "range static group RPC": 3126 }), ...parts.slice(2)], "success").green).toBe(false);
  const missing = structuredClone(parts);
  Reflect.deleteProperty(missing[0]!.counts, "range registered patch");
  expect(summarizeNight(9, missing, "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range stale": 99999 }), part(1, { "range stale": 100001 }), ...parts.slice(2)], "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range epoch change": 0, "range boundary change": 100000 }), ...parts.slice(1)], "success").green).toBe(false);
});

test("every part needs application traffic as well as routing", () => {
  for (const field of ["ops", "events"]) for (const value of [0, 99999, undefined]) {
    expect(summarizeNight(9, [{ ...parts[0]!, [field]: value }, ...parts.slice(1)], "success").green).toBe(false);
  }
});
