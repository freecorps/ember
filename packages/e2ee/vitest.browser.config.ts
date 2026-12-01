import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/** Real-Chromium browser tests (skipped locally without a Playwright browser unless EMBER_REQUIRE_BROWSER=1). */
export default defineConfig({
  ...sourceResolve,
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/browser/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    provide: { runtime: "node" },
  },
});
