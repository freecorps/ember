import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";
import { bundleRule, workerdBundle } from "../../vitest.workerd-bundle.mjs";

/**
 * The same unit tests (test/*.test.ts) inside workerd: WebCrypto and the noble primitives as a Worker runs them. No
 * Worker under test, so no wrangler config: only the runtime.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [workerdBundle(), cloudflareTest({ miniflare: { modulesRules: [bundleRule], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"] } })],
  test: { ...workerdTest, include: ["test/*.test.ts"], testTimeout: 60_000, hookTimeout: 20_000, isolate: false, provide: { runtime: "workerd" } },
});
