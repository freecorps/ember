import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { weightedShardSequencer, workerdSourceResolve } from "../../vitest.shared.mjs";

// The bucketed catalog's slice-2 test flag (catalog §13, W24) is a build-time constant of the `catalog` project only:
// every other runtime test runs the build that ships (the flag off), never a Worker var or secret.
const CATALOG_FLAG_ON = ["test/directory-legacy.test.ts", "test/directory-reader.test.ts", "test/catalog-gate-buckets.test.ts", "test/catalog-replica-targets.test.ts", "test/directory-migrate.test.ts", "test/directory-born.test.ts", "test/directory-migrate-bench.test.ts", "test/directory-losses.test.ts", "test/directory-recovery.test.ts", "test/directory-admission-bench.test.ts"];
// The replicated tables' test flag (#220, docs/design/replicated-snapshots.md D-r15; since slice 3 its test knobs and the
// default layout only, D-73): the same kind of
// build-time constant, of the `replicas` project only.
const REPLICAS_FLAG_ON = ["test/replicated-publish-shard.test.ts", "test/replicated-pull-shard.test.ts", "test/replicated-pull.test.ts", "test/singleton-guard-pull.test.ts", "test/replicated-migrate.test.ts"];
// Files that mutate `global:main` schema/state, check warn-once module singletons, or assert exact SQL row-read deltas
// and therefore require a fresh isolate.
const ISOLATED_RUNTIME = [
  "test/admin-ops.test.ts",
  "test/auth-renewal.test.ts",
  "test/components.test.ts",
  "test/crons.test.ts",
  "test/dedup-ring.test.ts",
  "test/directory-inert.test.ts",
  "test/ephemeral.test.ts",
  "test/group-commit.test.ts",
  "test/hooks.test.ts",
  "test/http-cache.test.ts",
  "test/http-typed.test.ts",
  "test/metrics.test.ts",
  "test/ops.test.ts",
  "test/queue-partitions.test.ts",
  "test/replicated-publish-inert.test.ts",
];
// Recorded CI durations (seconds, including cold-import cost for isolated projects) for balanced `--shard=i/n` packing.
const RUNTIME_WEIGHTS: Record<string, number> = {
  ...Object.fromEntries([...ISOLATED_RUNTIME, ...CATALOG_FLAG_ON, ...REPLICAS_FLAG_ON].map((f) => [f, 5.5])),
  "test/queue-partitions.test.ts": 38,
  "test/singleton-guard.test.ts": 28,
  "test/rows-written.test.ts": 26,
  "test/replicated-pull-shard.test.ts": 22,
  "test/catalog-gate-buckets.test.ts": 22,
  "test/singleton-guard-pull.test.ts": 11,
  "test/replicated-publish-inert.test.ts": 9,
  "test/replicated-migrate.test.ts": 9,
  "test/scheduler.test.ts": 8,
  "test/dedup-ring.test.ts": 7,
  "test/directory-reader.test.ts": 7,
  "test/ephemeral.test.ts": 7,
  "test/directory-migrate.test.ts": 7,
  "test/lease-batch.test.ts": 6,
  "test/perf-counters.test.ts": 5,
  "test/shared-cache.test.ts": 4,
  "test/files.test.ts": 4,
};

export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: { RUN_LONG: process.env.RUN_LONG ?? "0", EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "test", EMBER_ENV: "test", EMBER_VERSION: { id: "test-version-1" }, EMBER_COLO: "TST" },
        d1Databases: ["EMBER_REGISTRY"],
      },
    }),
  ],
  // test/directory-model and test/replicated-model are the Node model checks (vitest.model.config.ts).
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    fileParallelism: false,
    sequence: { sequencer: weightedShardSequencer(RUNTIME_WEIGHTS, 0.6) },
    projects: [
      { extends: true, test: { name: "runtime", isolate: false, exclude: [...configDefaults.exclude, "test/directory-model/**", "test/replicated-model/**", ...ISOLATED_RUNTIME, ...CATALOG_FLAG_ON, ...REPLICAS_FLAG_ON] } },
      { extends: true, test: { name: "runtime-isolated", isolate: true, include: ISOLATED_RUNTIME } },
      { extends: true, define: { __EMBER_DIR_TEST__: "true" }, test: { name: "catalog", isolate: true, include: CATALOG_FLAG_ON } },
      { extends: true, define: { __EMBER_REPLICAS_TEST__: "true" }, test: { name: "replicas", isolate: true, include: REPLICAS_FLAG_ON } },
    ],
  },
});
