import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/**
 * The data migrations on workerd (test/workerd-migrations, PR 7): a real Worker with a Shard Durable Object, R2 for
 * the files and a workpool for the server-side steps; the CLI's deploy guard asks that shard for its plan.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/workerd-migrations/wrangler.jsonc" },
      miniflare: { bindings: { EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "e2ee-migrations", EMBER_ENV: "test" } },
    }),
  ],
  test: { ...workerdTest, include: ["test/workerd-migrations/**/*.test.ts"], testTimeout: 180_000, hookTimeout: 60_000, fileParallelism: false },
});
