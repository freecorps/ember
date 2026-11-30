import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve } from "../../vitest.shared.mjs";

// The workerd suite (test/*.test.ts): the app's real Worker with real Durable Objects, R2 and Better Auth. The browser
// suite (test/browser, real Chromium against a real local runtime) has its own config: vitest.browser.config.ts.
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: { bindings: { EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "e2ee", EMBER_ENV: "test" } },
    }),
  ],
  test: { include: ["test/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
});
