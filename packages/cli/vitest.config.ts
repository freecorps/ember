import { defineConfig } from "vitest/config";
import { sourceResolve, weightedShardSequencer } from "../../vitest.shared.mjs";

// Recorded durations (seconds) for the heaviest CLI test files so `--shard=1/2` / `2/2` stay balanced.
const CLI_WEIGHTS: Record<string, number> = {
  "test/migrate-auth-property.test.ts": 85,
  "test/migrate-auth-touches.test.ts": 60,
  "test/migrate-auth-load.test.ts": 25,
  "test/mcp.test.ts": 24,
  "test/codegen-claims.test.ts": 20,
  "test/deploy-queues.test.ts": 16,
  "test/deploy-ai.test.ts": 15.5,
  "test/eval-gc.test.ts": 15,
  "test/codegen-dx.test.ts": 14.5,
  "test/auth.test.ts": 11.5,
  "test/migrate-builders.test.ts": 11,
  "test/codegen-incremental.test.ts": 7.6,
  "test/migrate-convex.test.ts": 6.2,
  "test/init.test.ts": 6,
  "test/deploy-settings.test.ts": 5.8,
  "test/dev.test.ts": 5.7,
  "test/codegen-components.test.ts": 5.3,
  "test/codegen-ai.test.ts": 5.1,
  "test/codegen.test.ts": 4.2,
  "test/deploy.test.ts": 3.9,
  "test/env.test.ts": 3.1,
  "test/codegen-dashboard.test.ts": 2.9,
  "test/import-convex.test.ts": 2.6,
  "test/auth-rules.test.ts": 2.6,
  "test/directory-instance.test.ts": 2.6,
  "test/dev-dashboard.test.ts": 2.4,
  "test/codegen-triggers.test.ts": 2.4,
  "test/import-convex-delta.test.ts": 2.3,
  "test/directory-deploy.test.ts": 2.2,
};

export default defineConfig({
  ...sourceResolve,
  // Bounded to 2 workers: heavy files run TS programs, esbuild, and workerd.
  test: {
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: true,
    maxWorkers: 2,
    sequence: { sequencer: weightedShardSequencer(CLI_WEIGHTS, 0.8) },
  },
});
