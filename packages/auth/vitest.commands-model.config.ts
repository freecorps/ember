import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * Auth commands and Auth triggers' model check (#235, docs/design/auth-commands.md §14): pure state machines in Node,
 * no workerd (no workerd project includes `test/commands-model`). It has a CI job of its own, `test (auth commands
 * model)`. Locally, run it alone: it is a heavy suite.
 */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/commands-model/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});
