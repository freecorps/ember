import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { workerdSourceResolve } from "../../vitest.shared.mjs";

// The bucketed catalog's slice-2 test flag (catalog §13, W24) is a build-time constant of the `catalog` project only:
// every other runtime test runs the build that ships (the flag off), never a Worker var or secret.
const CATALOG_FLAG_ON = ["test/directory-legacy.test.ts", "test/directory-reader.test.ts", "test/catalog-gate-buckets.test.ts", "test/catalog-replica-targets.test.ts", "test/directory-migrate.test.ts", "test/directory-born.test.ts", "test/directory-migrate-bench.test.ts"];

export default defineConfig({
  ...workerdSourceResolve,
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
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    fileParallelism: false,
    projects: [
      { extends: true, test: { name: "runtime", exclude: [...configDefaults.exclude, "test/directory-model/**", ...CATALOG_FLAG_ON] } },
      { extends: true, define: { __EMBER_DIR_TEST__: "true" }, test: { name: "catalog", include: CATALOG_FLAG_ON } },
    ],
  },
});
