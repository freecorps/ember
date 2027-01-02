import { expect, test } from "bun:test";
import { nightPart, summarizeNight } from "./simulation-night.mjs";

const parts = Array.from({ length: 25 }, (_, i) => ({
  from: 9000000 + i * 40000, seeds: 40000, ops: 800000, events: 3600000, bad: [] as { seed: number }[], counts: {
    "range frozen history": 2500, "range registered patch": 2500, "range fixed RPC": 2500, "range fixed tenants": 2500, "range catalog inventory": 2500, "range refresh race": 2500, "range preflight": 2500, "range derived query": 2500, "range HTTP query": 2500, "range HTTP mutation": 2500, "range app admission": 2500, "range narrow root": 2500,
    "range static group": 1250, "range static group RPC": 1250, "range HTTP client": 1250, "range fixed preflight": 1250, "range deployment inspection": 1250, crash: 4, "range sparse cut": 40000, "range cold": 40000, "range warm": 200000, "range stale": 40000, "range boundary change": 30000, "range epoch change": 10000,
  },
}));

test("the workflow covers exactly one new million, in order, without extra concurrency", async () => {
  const yaml = await Bun.file(new URL("../.github/workflows/nightly.yml", import.meta.url)).text();
  const { jobs } = Bun.YAML.parse(yaml) as { jobs: { simulation: {
    strategy: { matrix: { part: number[] }; "max-parallel": number };
    steps: { run?: string; env?: { PART?: string } }[];
  } } };
  const { strategy, steps } = jobs.simulation;
  expect(strategy["max-parallel"]).toBe(10);
  expect(steps.find(step => step.run?.includes("node scripts/simulation-night.mjs --part"))?.env?.PART)
    .toBe("${{ matrix.part }}");
  const ranges = strategy.matrix.part.map(i => nightPart(9, i));
  expect(ranges).toEqual(parts.map(({ from, seeds }) => ({ from, seeds })));
  expect(nightPart(10, 1).from).toBe(10000000);
  for (const bad of [0, 1.5, 26, NaN]) expect(() => nightPart(9, bad)).toThrow("Invalid nightly");
  for (const bad of [0, NaN, 4294]) expect(() => nightPart(bad, 1)).toThrow("Invalid nightly");
});

test("only a complete night of distinct successful seed ranges is green", () => {
  expect(summarizeNight(9, [...parts].reverse(), "success")).toMatchObject({ green: true, seeds: 1000000, ops: 20000000, crashes: 100, stale: 1000000, sparseCuts: 1000000, frozen: 62500, registered: 62500, fixedRpc: 62500, fixedTenants: 62500, inventories: 62500, races: 62500, preflights: 62500, narrowRoots: 62500, groups: 31250, groupRpc: 31250, httpClients: 31250, fixedPreflights: 31250, inspections: 31250, httpQueries: 62500, httpMutations: 62500, derivedQueries: 62500, appAdmissions: 62500 });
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
  for (const [name, count] of Object.entries(parts[0]!.counts)) {
    if (name === "crash") continue;
    const shifted = [part(0, { [name]: count - 1 }), part(1, { [name]: count + 1 }), ...parts.slice(2)];
    expect(summarizeNight(9, shifted, "success").green, name).toBe(false);
  }
  expect(summarizeNight(9, [{ ...parts[0]!, from: 9000001 }, ...parts.slice(1)], "success").green).toBe(false);
  expect(summarizeNight(9, [{ ...parts[0]!, seeds: 39999 }, ...parts.slice(1)], "success").green).toBe(false);
  const missing = structuredClone(parts);
  Reflect.deleteProperty(missing[0]!.counts, "range registered patch");
  expect(summarizeNight(9, missing, "success").green).toBe(false);
  expect(summarizeNight(9, [part(0, { "range epoch change": 0, "range boundary change": 40000 }), ...parts.slice(1)], "success").green).toBe(false);
});

test("every part needs application traffic as well as routing", () => {
  for (const field of ["ops", "events"]) for (const value of [0, 39999, undefined]) {
    expect(summarizeNight(9, [{ ...parts[0]!, [field]: value }, ...parts.slice(1)], "success").green).toBe(false);
  }
});
