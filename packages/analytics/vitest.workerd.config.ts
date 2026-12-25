import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/** The analytics component in workerd: real runtime (Worker + Shard DO), a fake Analytics Engine binding, R2 in miniflare. */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [cloudflareTest({ wrangler: { configPath: "./test/workerd/wrangler.jsonc" } })],
  test: { ...workerdTest, include: ["test/workerd/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 20_000 },
});
