import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * The shard catalog's model check (#218, docs/design/catalog.md §12.1): pure state machines in Node, no workerd. The
 * default config (workerd) excludes `test/directory-model`. Locally, run it alone: it is a heavy suite.
 */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/directory-model/*.test.ts"],
    environment: "node",
    testTimeout: 600_000,
  },
});
