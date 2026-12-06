// The generator inside workerd (no Worker under test, only the runtime): the same seed gives the same bytes as in
// Node and Bun (test/golden.ts).
import { expect, it } from "vitest";
import { GOLDEN, goldenDigest } from "../golden.ts";

it("the golden digest is the same in workerd", () => {
  expect(goldenDigest()).toEqual(GOLDEN);
});
