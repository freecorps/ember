import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";
import { bundleRule, workerdBundle } from "../../vitest.workerd-bundle.mjs";

/**
 * The attack suite (test/workerd): the e2ee component in a real Worker with real Shard and Auth Durable Objects
 * (Better Auth organizations replicated into each org shard), a client verifier in the test, and a server that lies.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [workerdBundle(), cloudflareTest({ wrangler: { configPath: "./test/workerd/wrangler.jsonc" }, miniflare: { modulesRules: [bundleRule] } })],
  test: { ...workerdTest, include: ["test/workerd/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false, isolate: false },
});
