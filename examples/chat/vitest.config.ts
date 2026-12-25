import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: { bindings: { EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "chat", EMBER_ENV: "test" } },
    }),
  ],
  test: { ...workerdTest, include: ["test/**/*.test.ts"], testTimeout: 20_000, hookTimeout: 20_000, fileParallelism: false },
});
