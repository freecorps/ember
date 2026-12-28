// The other file of the run (bundle.test.ts): it changes the same state, and imports a module that the first one does not.
import { expect, test } from "vitest";
import { bump, count } from "./packages/lib/src/index.ts";
import { ran } from "./packages/lib/src/log.ts";
import "./packages/lib/src/only-other.ts";

test("the state of a module starts anew in each file", () => {
  expect(count).toBe(0);
  expect(bump()).toBe(1);
  expect(ran).toEqual(["first", "second", "index", "only-other"]);
});
