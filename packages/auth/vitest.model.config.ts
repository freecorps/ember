import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * The Worker-side refresh's model check (#217, docs/design/auth-refresh.md §8), model R's no-move part
 * (docs/design/auth-sharding.md §18, #217 c5a2), the outbox lineage's (#396, auth-sharding.md §5.2) and the witness's of the
 * organizations' replicas (#1011, contracts.md "Cross-shard replication"): pure state machines in Node, no workerd. No workerd
 * project includes `test/refresh-model`, `test/move-model`, `test/lineage-model` or `test/witness-model`. Auth commands and
 * triggers' model (#235) has its own config and CI job (`vitest.commands-model.config.ts`). Locally, run it alone: it is a heavy suite.
 */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/refresh-model/*.test.ts", "test/move-model/*.test.ts", "test/lineage-model/*.test.ts", "test/witness-model/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});
