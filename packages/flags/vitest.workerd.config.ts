import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/**
 * The flags component in workerd (real runtime: Worker + Shard DOs, replication from global:main to other shards), once in each layout of
 * the replicated tables: `push`, and `pull` over R2 (#345), which the runtime's test flag turns on.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [cloudflareTest({ wrangler: { configPath: "./test/workerd/wrangler.jsonc" } })],
  test: {
    ...workerdTest,
    testTimeout: 30_000,
    hookTimeout: 20_000,
    projects: ["push", "pull"].map((name) => ({ extends: true, ...(name === "pull" ? { define: { __EMBER_REPLICAS_TEST__: "true" } } : {}), test: { name, include: ["test/workerd/**/*.test.ts"] } })),
  },
});
