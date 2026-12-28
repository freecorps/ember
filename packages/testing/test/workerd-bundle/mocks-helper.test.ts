// A mock of a file that Vitest loads itself works with the build too.
import { expect, test, vi } from "vitest";
import { helper } from "./helper.ts";
import { count } from "./packages/lib/src/index.ts";

vi.mock("./helper.ts", () => ({ helper: "mocked" }));

test("a mocked helper", () => {
  expect([helper, count]).toEqual(["mocked", 0]);
});
