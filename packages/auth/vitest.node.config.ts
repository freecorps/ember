import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/** test/node: plain Node (the origin's side of the session lookup runs outside workerd too). */
export default defineConfig({
  ...sourceResolve,
  test: {
    environment: "node",
    include: ["test/node/**/*.test.ts", "test/app-sync/**/*.test.ts"],
    testTimeout: 10_000,
    // Password hashes at N = 16; at their real cost with EMBER_TESTS_FULL=1.
    setupFiles: ["test/node/cheap-scrypt.ts"],
    provide: { cheapScrypt: process.env.EMBER_TESTS_FULL !== "1" },
  },
});
