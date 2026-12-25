// `testLimit` (#242): production's limits of time in a `convexTest`, on the test's clock, and with real timers.
import { afterEach, expect, it, vi } from "vitest";
import { testLimit } from "../../src/test-limits.ts";

const real = (ms: number) => new Promise((go) => realSetTimeout(go, ms));
const realSetTimeout = globalThis.setTimeout;
const late = () => new Error("late");
const answer = (p: Promise<unknown>) => p.then((x) => x, (e: Error) => e.message);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("with real timers nothing fails; the console says so once", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const bounded = testLimit(20, "it fails");
  const slow = (ms: number) => bounded(async () => (await real(ms), "done"), Date.now() + 20, late);
  expect(await slow(0)).toBe("done");
  await real(30);
  expect(warned).not.toHaveBeenCalled();
  expect([await slow(60), await slow(60)]).toEqual(["done", "done"]);
  expect(warned.mock.calls).toEqual([[expect.stringMatching(/^convexTest: late\. In production it fails after 0\.02 s; not here, .*vi\.useFakeTimers\(\).*once/)]]);
});

it("with fake timers what ends after the limit fails, also when nothing ever ends it", async () => {
  vi.useFakeTimers();
  const bounded = testLimit(1_000, "it fails");
  const wait = (ms: number) => new Promise((go) => setTimeout(() => go("done"), ms));
  const run = (fn: () => Promise<unknown>) => answer(bounded(fn, Date.now() + 1_000, late));
  const all = async (p: Promise<unknown>) => {
    let open = true;
    void p.then(() => (open = false));
    for (; open; await real(1)) vi.runAllTimers();
    return p;
  };
  expect(await all(run(async () => (await wait(400), await real(50), wait(600))))).toBe("done");
  expect(await all(run(async () => (await wait(400), wait(601))))).toBe("late");
  // Longer than the clock may stand, and it does not move: no failure.
  expect(await run(async () => (await real(2_100), "done"))).toBe("done");
  expect(vi.getTimerCount()).toBe(0);
  expect(await all(run(() => new Promise(() => {})))).toBe("late");
  // Told apart from it by the clock alone.
  const stuck = run(() => new Promise(() => {}));
  vi.advanceTimersByTime(1_001);
  expect(await stuck).toBe("late");
  expect(vi.getTimerCount()).toBe(0);
});
