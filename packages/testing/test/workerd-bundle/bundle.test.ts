// What vitest.workerd-bundle.mjs must not change. The same tests in three projects (vitest.workerd-bundle.config.ts): `modules` loads each
// module by itself, as Vitest does; `bundle` and `flag` load the build. other.test.ts is the other file of the run.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, inject, test, vi } from "vitest";
import { Counter as Deep } from "./packages/lib/src/counter.ts";
import { FLAG } from "./packages/lib/src/flag.ts";
import { bump, count, Counter, later } from "./packages/lib/src/index.ts";
import { ran } from "./packages/lib/src/log.ts";
import * as state from "./packages/lib/src/state.ts";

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

test("a spy on a prototype is what the object calls", async () => {
  const spy = vi.spyOn(Counter.prototype, "step").mockReturnValue(-1);
  expect(await COUNTER.getByName("a").add()).toBe(-1);
  spy.mockRestore();
  expect(await COUNTER.getByName("a").add()).toBe(3);
});

test("a flag is on only in the project that defines it", () => {
  expect(FLAG).toBe(inject("flag"));
});

test("the sources come from where the project says", () => {
  // The build's namespaces are the platform's own, which nothing can change; those of Vitest's modules are plain objects.
  expect(Object.isExtensible(state)).toBe(!inject("bundled"));
});
