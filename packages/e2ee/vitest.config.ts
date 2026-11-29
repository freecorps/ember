import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * Node: every unit test (test/*.test.ts, also run in workerd) plus the Node-only ones (test/node: bundle sizes, React)
 * and the real-Chromium ones (test/browser: skipped without a Playwright browser unless EMBER_REQUIRE_BROWSER=1).
 */
export default defineConfig({
  ...sourceResolve,
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/*.test.ts", "test/node/*.test.ts", "test/node/*.test.tsx", "test/browser/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    provide: { runtime: "node" },
  },
});
