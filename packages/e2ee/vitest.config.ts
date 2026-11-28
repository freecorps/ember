import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/** Node: every unit test (test/*.test.ts, also run in workerd) plus the Node-only ones (test/node: bundle sizes). */
export default defineConfig({
  ...sourceResolve,
  test: {
    include: ["test/*.test.ts", "test/node/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    provide: { runtime: "node" },
  },
});
