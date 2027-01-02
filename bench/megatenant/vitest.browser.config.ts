import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...sourceResolve,
  test: { environment: "node", include: ["test/*.browser.ts"], testTimeout: 30_000 },
});
