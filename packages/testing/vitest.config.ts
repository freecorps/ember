import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...sourceResolve,
  // test/workerd runs under vitest.workerd.config.ts, test/file-end under vitest.file-end.config.ts, test/workerd-bundle under
  // vitest.workerd-bundle.config.ts.
  test: { environment: "node", testTimeout: 10_000, exclude: ["**/node_modules/**", "test/workerd/**", "test/file-end/**", "test/workerd-bundle/**"] },
});
