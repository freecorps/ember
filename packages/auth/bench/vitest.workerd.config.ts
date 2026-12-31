import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../../vitest.shared.mjs";
import { samlify } from "../vitest.config.ts";

/**
 * `bun run bench:refresh-prune`: the prune's worst-case time in workerd (bench/refresh-prune.ts, #330), and
 * `bun run bench:org-full`: `get-full-organization` at N = 4 vs N = 1 (bench/org-full.ts, #217 c5b3), on the test
 * Worker (test/worker.ts) the `auth` project runs; `AUTH_BENCH_APP=plugins`: the one of `plugins` (bench/id-rate.ts). Run each alone under the heavy lock; never part of `bun run check`.
 */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [cloudflareTest({ wrangler: { configPath: process.env.AUTH_BENCH_APP === "plugins" ? "./wrangler.plugins.jsonc" : "./wrangler.test.jsonc" }, miniflare: { bindings: { PRUNE_BENCH_RUNS: process.env.PRUNE_BENCH_RUNS ?? "3", ORG_BENCH_RUNS: process.env.ORG_BENCH_RUNS ?? "3" } } })],
  resolve: { ...workerdSourceResolve.resolve, alias: { samlify } },
  test: {
    ...workerdTest,
    root: new URL("..", import.meta.url).pathname,
    include: [process.env.AUTH_BENCH ?? "bench/refresh-prune.ts"],
    testTimeout: 1_800_000,
    // The table is the output: printed even though the run passes.
    silent: false,
    reporters: ["verbose"],
    server: { deps: { inline: ["@better-auth/sso"] } },
  },
});
