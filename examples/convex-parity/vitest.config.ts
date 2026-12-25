import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          EMBER_ADMIN_TOKEN: "admin-secret",
          EMBER_PROJECT: "convex-parity",
          EMBER_ENV: "test",
          // The app's vars (ember.config.ts): MISSING_KEY is declared and deliberately not set.
          STRIPE_KEY: "sk_test_123",
          APP_NAME: "Parity",
          ENABLE_DIGEST: "1",
        },
      },
    }),
  ],
  test: { ...workerdTest, include: ["test/**/*.test.ts"], testTimeout: 20_000, hookTimeout: 20_000, fileParallelism: false },
});
