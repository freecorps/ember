import { test, vi } from "vitest";
import { count } from "../packages/lib/src/index.ts";

test("never runs", () => {
  vi.doMock<typeof import("../packages/lib/src/state.ts")>(import("../packages/lib/src/state.ts"), () => ({ count: 7 }));
  void count;
});
