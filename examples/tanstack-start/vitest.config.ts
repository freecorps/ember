import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

// Node runs the built app in this process, against Ember's Worker on Miniflare.
export default defineConfig({
  ...sourceResolve,
  test: { include: ["test/**/*.test.ts"], environment: "node", testTimeout: 60_000, hookTimeout: 180_000, fileParallelism: false },
});
