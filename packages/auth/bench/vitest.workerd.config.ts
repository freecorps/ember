import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve } from "../../../vitest.shared.mjs";
import { samlify } from "../vitest.config.ts";

/**
 * `bun run bench:refresh-prune`: the prune's worst-case time in workerd (bench/refresh-prune.ts, #330), on the test
 * Worker (test/worker.ts) the `auth` project runs. Run it alone under the heavy lock; never part of `bun run check`.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" }, miniflare: { bindings: { PRUNE_BENCH_RUNS: process.env.PRUNE_BENCH_RUNS ?? "3" } } })],
  resolve: { ...workerdSourceResolve.resolve, alias: { samlify } },
  test: {
    root: new URL("..", import.meta.url).pathname,
    include: ["bench/refresh-prune.ts"],
    testTimeout: 1_800_000,
    // The table is the output: printed even though the run passes.
    silent: false,
    reporters: ["verbose"],
    server: { deps: { inline: ["@better-auth/sso"] } },
  },
});
