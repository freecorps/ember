import { expect, test } from "vitest";
import { stateLater } from "../packages/lib/src/index.ts";
import { bump } from "../packages/lib/src/state.ts";

// With a mock that only the test sees, it passes too: that is what must not happen in silence.
test("passes by itself", async () => {
  expect(bump()).toBeGreaterThan(0);
  await stateLater();
});
