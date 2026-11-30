import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

// The browser suite (test/browser): Node drives a real Chromium against the app's Worker on Miniflare/workerd.
export default defineConfig({
  ...sourceResolve,
  test: { include: ["test/browser/**/*.browser.test.ts"], environment: "node", testTimeout: 180_000, hookTimeout: 180_000, fileParallelism: false },
});
