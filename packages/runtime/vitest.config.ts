import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { weightedShardSequencer, workerdSourceResolve } from "../../vitest.shared.mjs";

// The bucketed catalog's slice-2 test flag (catalog §13, W24) is a build-time constant of the `catalog` project only:
// every other runtime test runs the build that ships (the flag off), never a Worker var or secret.
const CATALOG_FLAG_ON = ["test/directory-legacy.test.ts", "test/directory-reports.test.ts", "test/directory-reader.test.ts", "test/catalog-gate-buckets.test.ts", "test/catalog-replica-targets.test.ts", "test/directory-migrate.test.ts", "test/directory-born.test.ts", "test/directory-migrate-bench.test.ts", "test/directory-losses.test.ts", "test/directory-recovery.test.ts", "test/directory-admission-bench.test.ts", "test/directory-root-loss.test.ts", "test/directory-upsert-switch.test.ts", "test/directory-acceptance.test.ts", "test/directory-acceptance-list.test.ts"];
// The replicated tables' test flag (#220, docs/design/replicated-snapshots.md D-r15; since slice 3 its test knobs and the
// default layout only, D-73): the same kind of
// build-time constant, of the `replicas` project only. That project carries the directory's test knobs too (knobs
// only, inert unless a file sets one).
const REPLICAS_FLAG_ON = ["test/replicated-publish-shard.test.ts", "test/replicated-pull-shard.test.ts", "test/replicated-pull.test.ts", "test/singleton-guard-pull.test.ts", "test/replicated-migrate.test.ts"];
// The due turn's test seams (#247, src/due.ts `dueTest`: skipping step 2's `sync()`, a batch that kills the isolate): a
// build-time constant of the `due` project only, inert unless a test sets one.
const DUE_FLAG_ON = ["test/due-indexes.test.ts"];
// The transaction guard's test hook (#493, src/cut-test.ts): stops a turn at a write, as a kill by the memory limit does.
// A build-time constant of the `cut` project only, inert unless a test sets a target.
const CUT_FLAG_ON = ["test/turn-guard.test.ts", "test/accept-sweep-boots.test.ts", "test/accept-sweep-turns.test.ts"];
// In both projects (#218 slice 8, D-87): the singleton guard runs the `global` layout with pushed replicas in
// `runtime` (an environment created before slice 8) and a new environment in `replicas` (born bucketed, #218 slice 8,
// and in the pull layout, #220 slice 3), each with its own exact expectations.
const GUARD_BOTH = "test/singleton-guard.test.ts";
// Recorded CI durations (seconds, including cold-import cost) for balanced `--shard=i/n` packing: the mean per file
// over two green runs on main (49573189445, 49579524772), every file at 2 s or more; any other file counts as 1.5 s (each
// took under 2 s). accept-sweep-* and turn-guard are estimates from a laptop, until CI has run them.
// Re-record when a file grows past that: an unlisted 190 s file packed as 4 s put shard 1 past its 10-minute job
// timeout on a slow runner (#447).
const RUNTIME_WEIGHTS: Record<string, number> = {
  "test/directory-acceptance.test.ts": 189,
  "test/directory-acceptance-list.test.ts": 108,
  "test/accept-sweep-boots.test.ts": 160,
  "test/accept-sweep-turns.test.ts": 80,
  "test/queue-partitions.test.ts": 34,
  "test/turn-guard.test.ts": 32,
  "test/singleton-guard.test.ts": 23,
  "test/due-indexes.test.ts": 22,
  "test/rows-written.test.ts": 18,
  "test/replicated-pull-shard.test.ts": 16,
  "test/catalog-gate-buckets.test.ts": 8,
  "test/directory-reader.test.ts": 6,
  "test/scheduler.test.ts": 6,
  "test/directory-root-loss.test.ts": 5,
  "test/lease-batch.test.ts": 5,
  "test/singleton-guard-pull.test.ts": 5,
  "test/directory-reports.test.ts": 4,
  "test/files.test.ts": 4,
  "test/perf-counters.test.ts": 4,
  "test/replicated-migrate.test.ts": 4,
  "test/shared-cache.test.ts": 4,
  "test/directory-migrate.test.ts": 3,
  "test/restore.test.ts": 3,
  "test/auth-inbox.test.ts": 2,
  "test/auth.test.ts": 2,
  "test/dedup-ring.test.ts": 2,
  "test/replicated-publish.test.ts": 2,
};

// A commit that writes after its change record throws in every project of this suite; in the build that ships it only costs
// two rows (#493, src/turn-guard.ts).
const STRICT = { __EMBER_GUARD_TEST__: "true" };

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
    sequence: { sequencer: weightedShardSequencer(RUNTIME_WEIGHTS, 1.5) },
    projects: [
      { extends: true, define: STRICT, test: { name: "runtime", exclude: [...configDefaults.exclude, "test/directory-model/**", "test/replicated-model/**", ...CATALOG_FLAG_ON, ...REPLICAS_FLAG_ON, ...DUE_FLAG_ON, ...CUT_FLAG_ON] } },
      { extends: true, define: { ...STRICT, __EMBER_DUE_TEST__: "true" }, test: { name: "due", include: DUE_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_CUT_TEST__: "true", __EMBER_DUE_TEST__: "true" }, test: { name: "cut", include: CUT_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_DIR_TEST__: "true" }, test: { name: "catalog", include: CATALOG_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_REPLICAS_TEST__: "true", __EMBER_DIR_TEST__: "true" }, test: { name: "replicas", include: [...REPLICAS_FLAG_ON, GUARD_BOTH] } },
    ],
  },
});
