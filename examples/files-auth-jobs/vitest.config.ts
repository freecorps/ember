import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

// Files that assert exact empty-DB counts in the Auth DO or `global:main` and therefore require a fresh isolate; and the
// multi-shard Auth (#217 c5b2), on its own.
const ISOLATED = ["test/auth-status.test.ts", "test/dashboard.test.ts", "test/replica-family.test.ts"];

export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: { EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "files-auth-jobs", EMBER_ENV: "test", SMTP_PASSWORD: "smtp-test-secret" },
        // The account registry the Ember Dashboard reads (dashboard.test.ts).
        d1Databases: ["REGISTRY"],
      },
    }),
  ],
  test: {
    ...workerdTest,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    projects: [
      { extends: true, test: { name: "shared", isolate: false, include: ["test/**/*.test.ts"], exclude: ISOLATED } },
      { extends: true, test: { name: "isolated", isolate: true, include: ISOLATED } },
    ],
  },
});
