import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/** End-to-end offline scenario: EmberClient + IndexedDB storage against the real runtime (Shard DO) in workerd. A poll
 * waits 10 s, not Vitest's 1 s: CI's runners now and then stand still for a second or two (docs/TESTING.md §2). */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [cloudflareTest({ wrangler: { configPath: "./test/workerd/wrangler.jsonc" } })],
  test: { ...workerdTest, include: ["test/workerd/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 20_000, expect: { poll: { timeout: 10_000 } } },
});
