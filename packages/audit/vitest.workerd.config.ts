import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/**
 * The audit component in workerd: real runtime (Worker, Shard and System DOs, alarms), the cron and R2 in miniflare.
 * Two Workers: `audit` (test/workerd/worker.ts, the shard runs its action jobs) and `budget` (budget-worker.ts, action
 * jobs delivered to the real queue consumer, the fan-out against an exhausted budget). `bun run test` runs them one
 * after the other (package.json), never two workerd processes at once.
 */
export default defineConfig({
  ...workerdSourceResolve,
  test: {
    ...workerdTest,
    testTimeout: 30_000,
    hookTimeout: 20_000,
    projects: [
      { extends: true, plugins: [cloudflareTest({ wrangler: { configPath: "./test/workerd/wrangler.jsonc" } })], test: { name: "audit", include: ["test/workerd/audit.workerd.test.ts"] } },
      { extends: true, plugins: [cloudflareTest({ wrangler: { configPath: "./test/workerd/budget.wrangler.jsonc" } })], test: { name: "budget", include: ["test/workerd/budget.workerd.test.ts"] } },
    ],
  },
});
