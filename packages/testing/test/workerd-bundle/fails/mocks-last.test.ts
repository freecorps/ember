import { test, vi } from "vitest";
import { stateLater } from "../packages/lib/src/index.ts";
import "../packages/lib/src/state.ts";

// Vitest imports nothing after it: only the code under test does.
test("passes by itself", async () => {
  vi.doMock(import("../packages/lib/src/state.ts"), () => ({ count: 7 }));
  await stateLater();
});
