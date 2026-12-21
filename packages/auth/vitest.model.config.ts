import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * The Worker-side refresh's model check (#217, docs/design/auth-refresh.md §8), model R's no-move part
 * (docs/design/auth-sharding.md §18, #217 c5a2), the outbox lineage's (#396, auth-sharding.md §5.2) and Auth
 * commands and triggers' (#235, docs/design/auth-commands.md §14): pure state machines in Node, no workerd. No workerd
 * project includes `test/refresh-model`, `test/move-model`, `test/lineage-model` or `test/commands-model`. Locally, run
 * it alone: it is a heavy suite.
 */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/refresh-model/*.test.ts", "test/move-model/*.test.ts", "test/lineage-model/*.test.ts", "test/commands-model/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});
