import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * The Worker-side refresh's model check (#217, docs/design/auth-refresh.md §8): pure state machines in Node, no workerd.
 * Neither workerd project includes `test/refresh-model`. Locally, run it alone: it is a heavy suite.
 */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/refresh-model/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});
