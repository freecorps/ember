import { test, vi } from "vitest";
import { count } from "../packages/lib/src/index.ts";

test("never runs", () => {
  vi.resetModules();
  void count;
});
