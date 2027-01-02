import { expect, test } from "vitest";
import { confirmWitness, faultSearch, workerSlot } from "../src/fault-search.ts";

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

test("confirm the exact seed against both a clean control and a fresh faulty run", async () => {
  const calls: [number, string | undefined][] = [];
  const witness = { seed: 42, violation: "wrong result A" };
  await confirmWitness("bug", witness, /wrong result/, async (seed, fault) => {
    calls.push([seed, fault]);
    return fault ? witness.violation : null;
  });
  expect(calls).toEqual([[42, undefined], [42, "bug"]]);
});

test.each([
  ["bad control", "wrong result A", /wrong result/],
  [null, null, /wrong result/],
  [null, "wrong result B", /wrong result/],
  [null, "wrong result A", /missing update/],
] as const)("reject an unconfirmed witness (control %s, replay %s, symptom %s)", async (control, replay, symptom) => {
  await expect(confirmWitness("bug", { seed: 7, violation: "wrong result A" }, symptom,
    async (_, name) => name ? replay : control)).rejects.toThrow("unconfirmed bug at seed 7");
});

test("retire after eight fault tasks without losing the next one or rotating ordinary workers", async () => {
  for (const fault of ["bug", undefined]) {
    const tasks = Array.from({ length: 19 }, (_, i) => ({ fault, i }));
    const batches: number[][] = [];
    let running = false;
    await workerSlot(() => tasks.shift() ?? null, async (first, more) => {
      expect(running).toBe(false);
      running = true;
      const batch = [first.i];
      for (let t = more(); t; t = more()) batch.push(t.i);
      batches.push(batch);
      await Promise.resolve();
      running = false;
    });
    expect(batches.map(b => b.length)).toEqual(fault ? [8, 8, 3] : [19]);
    expect(batches.flat()).toEqual(Array.from({ length: 19 }, (_, i) => i));
  }
});

test("a worker failure at the rotation boundary stops its slot", async () => {
  let assigned = 0;
  await expect(workerSlot(() => assigned < 9 ? { fault: "bug", i: ++assigned } : null, async (_, more) => {
    while (more()) { /* finish the current batch */ }
    throw new Error("worker failed on exit");
  })).rejects.toThrow("worker failed on exit");
  expect(assigned).toBe(8);
});
