// `testLimit` (#242): production's limits of time in a `convexTest`, on what a call's own timers take, and with real timers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { testLimit } from "../../src/test-limits.ts";

const native = { ...pick() };
function pick() {
  const { setTimeout, setInterval, clearTimeout, clearInterval } = globalThis;
  return { setTimeout, setInterval, clearTimeout, clearInterval };
}
const real = (ms: number) => new Promise((go) => native.setTimeout(go, ms));
const wait = (ms: number) => new Promise((go) => setTimeout(go, ms));
const late = () => new Error("late");
const answer = (p: Promise<unknown>) => p.then((x) => x ?? "done", (e: Error) => e.message);
/** `move` until it is over. */
const until = async (p: Promise<unknown>, move: () => unknown = () => vi.runAllTimers()) => {
  let open = true;
  void p.then(() => (open = false));
  for (; open; await real(1)) move();
  return p;
};
const run = (fn: () => Promise<unknown>, limit = testLimit(1_000, "it fails")()) => answer(limit(fn, late));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("with real timers nothing fails; the console says so once", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const limit = testLimit(20, "it fails");
  expect(await run(() => real(0), limit())).toBe("done");
  await real(30);
  expect(warned).not.toHaveBeenCalled();
  expect([await run(() => real(60), limit()), await run(() => real(60), limit())]).toEqual(["done", "done"]);
  expect(warned.mock.calls).toEqual([[expect.stringMatching(/^convexTest: late\. In production it fails after 0\.02 s; not here, .*vi\.useFakeTimers\(\).*once/)]]);
});

it("timers that are faked, or restored, while it runs: said, since the limit is not checked", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const turned = async () => {
    vi.useFakeTimers();
    await wait(30_000);
  };
  expect(await until(run(turned), () => vi.isFakeTimers() && vi.runAllTimers())).toBe("done");
  expect(warned.mock.calls).toEqual([[expect.stringMatching(/faked or restored while this ran, so its limit of time is not checked: in production it fails after 1 s/)]]);
  const back = async () => void vi.useRealTimers();
  expect(await run(back)).toBe("done");
  expect(warned).toHaveBeenCalledTimes(2);
  expect(pick()).toEqual(native);
});

describe.each([["every timer", undefined], ["setTimeout alone, with the real clock", ["setTimeout", "clearTimeout"] as const]])("with fake timers (%s)", (_, toFake) => {
  const fake = () => void vi.useFakeTimers(toFake ? { toFake: [...toFake] } : {});

  it("what waits past the limit fails, by what it waited in all", async () => {
    fake();
    const before = pick();
    expect(await until(run(async () => (await wait(400), await real(20), await wait(600))))).toBe("done");
    expect(await until(run(async () => (await wait(400), await real(20), await wait(601))))).toBe("late");
    // Together, not one after the other.
    expect(await until(run(() => Promise.all([wait(900), wait(900)]).then(() => undefined)))).toBe("done");
    // In parts, of one call.
    const parts = testLimit(1_000, "it fails")();
    expect([await until(run(() => wait(600), parts)), await until(run(() => wait(600), parts))]).toEqual(["done", "late"]);
    expect(pick()).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the clock of the test, moved far, does not count, nor do timers that others set", async () => {
    fake();
    void wait(5_000);
    const step = () => vi.advanceTimersByTime(60_000);
    expect(await until(run(() => real(30)), step)).toBe("done");
    expect(await until(run(async () => (await real(20), await wait(900), await real(20))), step)).toBe("done");
  });

  it("nothing that ends it: the limit on the test's clock, once that has stood", async () => {
    fake();
    expect(await until(run(() => new Promise(() => {})))).toBe("late");
    // A test that moves no clock has no limit.
    expect(await run(() => real(2_100))).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a wait past the limit, and a test that moves the clock only so far", async () => {
    fake();
    const p = run(() => wait(30_000));
    vi.advanceTimersByTime(999);
    expect(await Promise.race([p, real(100)])).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(await p).toBe("late");
  });

  it("a timeout of its own, longer than the limit, is no wait", async () => {
    fake();
    const guarded = async () => {
      const timer = setTimeout(() => {}, 30_000);
      await wait(100);
      await real(5);
      clearTimeout(timer);
    };
    expect(await until(run(guarded))).toBe("done");
    // Once cleared it is none, however far the test moves its clock.
    const cleared = async () => {
      clearTimeout(setTimeout(() => {}, 30_000));
      await wait(100);
      await wait(100);
    };
    const p = run(cleared);
    vi.advanceTimersByTime(60_000);
    await real(100);
    vi.advanceTimersByTime(60_000);
    expect(await p).toBe("done");
    // Nor is one that nobody clears.
    expect(await until(run(async () => (void wait(30_000), await wait(100))))).toBe("done");
  });
});

describe("a timer set in another's callback", () => {
  const cases: Array<[string, string, (go: () => void) => void]> = [
    ["a poll that goes on past the limit", "late", (go) => poll(go, 11)],
    ["one that ends before it", "done", (go) => poll(go, 9)],
    ["one after the other, past it", "late", (go) => void setTimeout(() => setTimeout(go, 600), 600)],
    ["a guard cleared in a callback, and a wait after it", "done", (go) => {
      const guard = setTimeout(() => {}, 30_000);
      setTimeout(() => (clearTimeout(guard), setTimeout(go, 100)), 100);
    }],
  ];
  const poll = (go: () => void, n: number) => {
    const turn = () => void (--n < 0 ? go() : setTimeout(turn, 100));
    turn();
  };
  it.each(cases)("%s", async (_, answer, hook) => {
    vi.useFakeTimers();
    // In one step past all of them, and by small ones.
    for (const step of [() => vi.advanceTimersByTime(60_000), () => vi.advanceTimersByTime(50)]) expect(await until(run(() => new Promise<void>((go) => hook(go))), step)).toBe(answer);
    // Late: the hook goes on, with its own timer and none of ours.
    if (answer === "late") expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    else expect(vi.getTimerCount()).toBe(0);
  });
});

it("a call that a test leaves open is no matter to the next test's", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers();
  let end!: () => void;
  const left = run(() => new Promise<void>((go) => (end = go)));
  await real(5);
  vi.useRealTimers();
  expect(pick()).toEqual(native);
  vi.useFakeTimers();
  expect(await until(run(() => wait(1_001)))).toBe("late");
  expect(await until(run(() => wait(900)))).toBe("done");
  expect(warned).not.toHaveBeenCalled();
  end();
  expect(await left).toBe("done");
  expect(warned).toHaveBeenCalledTimes(1);
  expect(await until(run(() => wait(1_001)))).toBe("late");
  vi.useRealTimers();
  expect(pick()).toEqual(native);
});

it("one that ends while the next test's runs: said, and the next one's timers still count", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers();
  let end!: () => void;
  const left = run(() => new Promise<void>((go) => (end = go)));
  vi.useRealTimers();
  vi.useFakeTimers();
  const next = run(async () => (await real(50), await wait(1_001)));
  end();
  expect(await left).toBe("done");
  expect(warned.mock.calls).toEqual([[expect.stringContaining("faked or restored while this ran")]]);
  expect(await until(next)).toBe("late");
  expect(warned).toHaveBeenCalledTimes(1);
});

it("what goes on after its call has ended is nobody's", async () => {
  vi.useFakeTimers();
  let end!: () => void;
  const other = run(() => new Promise<void>((go) => (end = go)));
  let going!: Promise<unknown>;
  expect(await run(async () => void (going = real(20).then(() => void wait(5_000))))).toBe("done");
  await going;
  // Its own timer, and none of a limit.
  expect(vi.getTimerCount()).toBe(1);
  end();
  expect(await other).toBe("done");
});

it("a call within a call: its waits are of both", async () => {
  vi.useFakeTimers();
  const inner = testLimit(3_000, "it fails")();
  let left: Promise<unknown> | undefined;
  expect(await until(run(() => (left = run(() => wait(2_000), inner))))).toBe("late");
  // The inner one goes on, and is over when its own limit allows.
  expect(await until(left!)).toBe("done");
  vi.advanceTimersByTime(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("setInterval: every turn counts", async () => {
  vi.useFakeTimers();
  const turns = (n: number) => () => new Promise<void>((go) => {
    const timer = setInterval(() => --n || (clearInterval(timer), go()), 100);
  });
  const step = () => vi.advanceTimersByTime(100);
  expect(await until(run(turns(10)), step)).toBe("done");
  expect(await until(run(turns(11)), step)).toBe("late");
});
