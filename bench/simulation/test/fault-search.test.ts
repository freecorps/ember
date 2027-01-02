import { expect, test } from "vitest";
import { faultSearch } from "../src/fault-search.ts";

test("spends the first chunks on distinct faults, even when a later one finishes first", () => {
  const { next, took, searches } = faultSearch(["one", "two", "three"], 19, 10000, 50);
  const one = next()!, two = next()!;
  expect([one, two]).toMatchObject([{ fault: "one", from: 19 }, { fault: "two", from: 19 }]);
  took(two, { bad: [{ seed: 20, violation: "second" }] });
  const three = next()!;
  expect(three).toMatchObject({ fault: "three", from: 19 });
  const later = next()!;
  expect(later).toMatchObject({ fault: "one", from: 69 });
  took(later, { bad: [{ seed: 70, violation: "late" }] });
  took(three, { bad: [{ seed: 19, violation: "third" }] });
  expect(next()).toBeNull();
  took(one, { bad: [{ seed: 21, violation: "first" }] });
  expect(searches.map(s => s.first)).toEqual([
    { seed: 21, violation: "first" }, { seed: 20, violation: "second" }, { seed: 19, violation: "third" },
  ]);
});

test("an in-flight later chunk cannot replace an earlier witness or start another chunk", () => {
  const { next, took, searches } = faultSearch(["one"], 7, 10000, 50);
  const early = next()!, later = next()!;
  took(early, { bad: [{ seed: 7, violation: "first" }] });
  expect(next()).toBeNull();
  took(later, { bad: [{ seed: 57, violation: "later" }] });
  expect(searches[0]!.first).toEqual({ seed: 7, violation: "first" });
  expect(next()).toBeNull();
});

test.each([1, 49, 50, 51, 173, 10000])("exhausts each requested %i-seed window exactly once", seeds => {
  const from = 2 ** 32 - seeds;
  const { next, took, searches } = faultSearch(["a", "b", "a"], from, seeds, 50);
  const seen = searches.map(() => [] as number[]);
  for (let task = next(); task; task = next()) {
    expect(task.fault).toBe(searches[task.index]!.fault);
    expect(task.to).toBeGreaterThan(task.from);
    expect(task.to).toBeLessThanOrEqual(task.from + 50);
    for (let seed = task.from; seed < task.to; seed++) seen[task.index]!.push(seed);
    took(task, { bad: [] });
  }
  for (const window of seen) expect(window).toEqual(Array.from({ length: seeds }, (_, i) => from + i));
  expect(searches.map(s => s.first)).toEqual([null, null, null]);
});
