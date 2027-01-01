import { expect, test } from "bun:test";
import { summarizeNight } from "./simulation-night.mjs";

const parts = Array.from({ length: 10 }, (_, i) => ({
  from: 9000000 + i * 100000, seeds: 100000, ops: 2000000, bad: [] as { seed: number }[], counts: { crash: 4 },
}));

test("only a complete night of distinct successful seed ranges is green", () => {
  expect(summarizeNight(9, [...parts].reverse(), "success")).toMatchObject({ green: true, seeds: 1000000, ops: 20000000, crashes: 40 });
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
