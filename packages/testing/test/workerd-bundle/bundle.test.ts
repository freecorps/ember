// What vitest.workerd-bundle.mjs must not change. The same tests in three projects (vitest.workerd-bundle.config.ts): `modules` loads each
// module by itself, as Vitest does; `bundle` and `flag` load the build. other.test.ts is the other file of the run.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, inject, test, vi, vitest } from "vitest";
import { Counter as Deep } from "./packages/lib/src/counter.ts";
import { FLAG } from "./packages/lib/src/flag.ts";
import { bump, count, Counter, later, stateLater } from "./packages/lib/src/index.ts";
import { ran } from "./packages/lib/src/log.ts";
import { same as sameA } from "./packages/lib/src/same-a.ts";
import { same as sameB } from "./packages/lib/src/same-b.ts";
import * as settings from "./packages/lib/src/settings.ts";
import * as state from "./packages/lib/src/state.ts";
import { throws } from "./packages/lib/src/throws.ts";

declare module "vitest" {
  interface ProvidedContext {
    flag: boolean;
    bundled: boolean;
  }
}
const { COUNTER } = env as unknown as { COUNTER: DurableObjectNamespace<Counter> };

test("the modules run once, in the order of the imports; one that only another file imports does not run", async () => {
  expect(ran).toEqual(["first", "second", "index"]);
  expect((await later()).answer).toBe(42);
  await later();
  expect(ran).toEqual(["first", "second", "index", "later"]);
});

test("a class is the same through each path, and in the object that workerd made", async () => {
  expect(Deep).toBe(Counter);
  expect(Counter.name).toBe("Counter");
  expect(await runInDurableObject(COUNTER.getByName("a"), (o: unknown) => o instanceof Counter)).toBe(true);
});

test("the state of a module starts anew in each file, and is one for the test and the object", async () => {
  expect(count).toBe(0);
  expect(bump()).toBe(1);
  expect(await COUNTER.getByName("a").add()).toBe(2);
  expect([count, state.count]).toEqual([2, 2]);
});

test("a module that the code imports later, and the test at its start, is there once", async () => {
  const before = count;
  expect((await stateLater()).bump()).toBe(before + 1);
  expect([count, state.count]).toEqual([before + 1, before + 1]);
  expect(ran.filter((name) => name === "index")).toEqual(["index"]);
});

test("a spy on a prototype is what the object calls", async () => {
  const spy = vi.spyOn(Counter.prototype, "step").mockReturnValue(-1);
  expect(await COUNTER.getByName("a").add()).toBe(-1);
  spy.mockRestore();
  expect(await COUNTER.getByName("a").add()).toBe(count);
});

test("a spy on a namespace is what the object calls, or it is refused", async () => {
  if (inject("bundled")) return expect(() => vi.spyOn(state, "bump")).toThrow('Cannot spy on export "bump"');
  const spy = vi.spyOn(state, "bump").mockReturnValue(-7);
  expect(await COUNTER.getByName("a").add()).toBe(-7);
  spy.mockRestore();
});

test.runIf(inject("bundled"))("a mock that the code would not see is refused, however it is written", async () => {
  type Mocker = { resolveMocks(): Promise<void>; constructor: { pendingIds: unknown[] } };
  const mocker = (globalThis as unknown as { __vitest_mocker__: Mocker }).__vitest_mocker__;
  // Vitest's own: the guard's remembers what it refused, and fails the file.
  const resolveMocks = () => (Object.getPrototypeOf(mocker) as Mocker).resolveMocks.call(mocker);
  const { doMock, resetModules } = vi;
  const path = "./packages/lib/src/state.ts";
  const mocks: Array<() => unknown> = [
    () => vi.doMock(path),
    () => vi?.doMock(path),
    () => vi!.doMock(path),
    () => vi["doMock"](path),
    () => vi.doMock<{ count: number; bump: () => number }>(path as never, () => ({ count: 7 })),
    () => vitest.doMock(path),
    () => doMock(path),
    () => vi.doMock.call(vi, path as never),
    () => vi.clearAllMocks().doMock(path),
    () => vi.doMock("cloudflare:workers"),
  ];
  for (const mock of mocks) {
    mock();
    await expect(resolveMocks(), String(mock)).rejects.toThrow("does not reach the code under test");
    mocker.constructor.pendingIds.length = 0;
  }
  const resets = [() => vi.resetModules(), () => vi?.resetModules(), () => vi["resetModules"](), () => vitest.resetModules(), () => resetModules(), () => vi.resetModules.call(vi), () => vi.clearAllMocks().resetModules()];
  for (const reset of resets) expect(reset, String(reset)).toThrow("does not reach the code under test");
});

test("two functions of one name in two modules keep it", () => {
  expect([sameA.name, sameB.name, sameA(), sameB()]).toEqual(["same", "same", "a", "b"]);
});

test("a flag is on only in the project that defines it", () => {
  expect(FLAG).toBe(inject("flag"));
});

test("a namespace has the module's exports, and not the properties of its default export", () => {
  expect(Object.keys(settings).sort()).toEqual(["default", "named"]);
  expect((settings as Record<string, unknown>).onlyInDefault).toBeUndefined();
  expect("onlyInDefault" in settings).toBe(false);
});

test("the sources come from where the project says", () => {
  let stack = "";
  try {
    throws();
  } catch (e) {
    stack = (e as Error).stack!;
  }
  expect(stack.includes("/ember-code.mjs")).toBe(inject("bundled"));
});
