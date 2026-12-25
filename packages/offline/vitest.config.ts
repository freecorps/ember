import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...sourceResolve,
  test: {
    environment: "node",
    testTimeout: 15_000,
    exclude: ["**/node_modules/**", "test/workerd/**"],
    // The SQLite files of the tests, in memory where the system has a folder for that (Linux). Each commit waits for the disk
    // (fsync), a test does some 140 of them, and one CI machine took 35 s for a file of 2 s: the disk is not what they test.
    env: existsSync("/dev/shm") ? { TMPDIR: "/dev/shm" } : {},
  },
});
