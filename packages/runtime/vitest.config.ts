import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { workerdSourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...workerdSourceResolve,
  // The bucketed catalog's slice-2 test flag (catalog §13, W24): a build-time constant of this test build only, never
  // a Worker var or secret, so no deployed Worker runs the shadow registration, the copy or the mirror.
  define: { __EMBER_DIR_TEST__: "true" },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: { RUN_LONG: process.env.RUN_LONG ?? "0", EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "test", EMBER_ENV: "test", EMBER_VERSION: { id: "test-version-1" }, EMBER_COLO: "TST" },
        d1Databases: ["EMBER_REGISTRY"],
      },
    }),
  ],
  // test/directory-model is the Node model check (vitest.model.config.ts).
  test: { testTimeout: 20_000, hookTimeout: 20_000, fileParallelism: false, exclude: [...configDefaults.exclude, "test/directory-model/**"] },
});
