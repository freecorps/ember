import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { weightedShardSequencer, workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

// The bucketed catalog's slice-2 test flag (catalog §13, W24) is a build-time constant of the `catalog` project only:
// every other runtime test runs the build that ships (the flag off), never a Worker var or secret.
const CATALOG_FLAG_ON = ["test/index-admin.test.ts", "test/index-build-walk.test.ts", "test/index-bucket.test.ts", "test/index-reader.test.ts", "test/index-sender.test.ts", "test/index-sender-open.test.ts", "test/projections.test.ts", "test/projection-target.test.ts", "test/directory-legacy.test.ts", "test/directory-reports.test.ts", "test/directory-reader.test.ts", "test/catalog-gate-buckets.test.ts", "test/catalog-replica-targets.test.ts", "test/directory-migrate.test.ts", "test/directory-born.test.ts", "test/directory-born-cut.test.ts", "test/directory-migrate-bench.test.ts", "test/directory-losses.test.ts", "test/directory-recovery.test.ts", "test/directory-admission-bench.test.ts", "test/directory-root-loss.test.ts", "test/directory-upsert-switch.test.ts", "test/directory-acceptance.test.ts", "test/directory-acceptance-boots.test.ts", "test/directory-acceptance-list.test.ts"];
// The replicated tables' test flag (#220, docs/design/replicated-snapshots.md D-r15; since slice 3 its test knobs and the
// default layout only, D-73): the same kind of
// build-time constant, of the `replicas` project only. That project carries the directory's test knobs too (knobs
// only, inert unless a file sets one).
const REPLICAS_FLAG_ON = ["test/replicated-publish-shard.test.ts", "test/replicated-pull-shard.test.ts", "test/replicated-pull.test.ts", "test/replicated-pull-cap.test.ts", "test/singleton-guard-pull.test.ts", "test/replicated-migrate.test.ts"];
// The due turn's test seams (#247, src/due.ts `dueTest`: skipping step 2's `sync()`, a batch that kills the isolate) and
// those of jobs whose turn is killed (#505, src/killed-jobs.ts `jobKillTest`): a
// build-time constant of the `due` project only, inert unless a test sets one.
const DUE_FLAG_ON = ["test/due-indexes.test.ts", "test/killed-jobs.test.ts"];
// The transaction guard's test hook (#493, src/cut-test.ts): stops a turn at a write, as a kill by the memory limit does.
// A build-time constant of the `cut` project only, inert unless a test sets a target.
const CUT_FLAG_ON = ["test/turn-guard.test.ts", "test/accept-sweep-boots.test.ts", "test/accept-sweep-turns.test.ts", "test/accept-sweep-rollback.test.ts", ...[1, 2, 3, 4, 5].map((n) => `test/accept-sweep-twice-${n}.test.ts`)];
// In both projects (#218 slice 8, D-87): the singleton guard runs the `global` layout with pushed replicas in
// `runtime` (an environment created before slice 8) and a new environment in `replicas` (born bucketed, #218 slice 8,
// and in the pull layout, #220 slice 3), each with its own exact expectations.
const GUARD_BOTH = "test/singleton-guard.test.ts";
// Recorded CI durations (seconds) for balanced `--shard=i/n` packing: from the end of the file before to the end of this one
// in the log, so with its start and imports, which are most of a small file. The median of six runs of 2026-12-23; any
// other file counts as 5 s, the median. singleton-guard runs in two projects: this is the longer. directory-acceptance*
// takes twice as long on some runners as on others (77 to 158 s for one file over those runs).
// Re-record when a file grows past that: an unlisted 190 s file packed as 4 s put shard 1 past its 10-minute job
// timeout on a slow runner (#447).
const RUNTIME_WEIGHTS: Record<string, number> = {
  "test/directory-acceptance-boots.test.ts": 160,
  "test/directory-acceptance-list.test.ts": 124,
  "test/killed-jobs.test.ts": 92,
  "test/turn-guard.test.ts": 105,
  "test/accept-sweep-twice-5.test.ts": 80,
  "test/accept-sweep-twice-4.test.ts": 65,
  "test/accept-sweep-twice-2.test.ts": 58,
  "test/accept-sweep-twice-1.test.ts": 56,
  "test/directory-acceptance.test.ts": 56,
  "test/due-model/due.test.ts": 55,
  "test/accept-sweep-turns.test.ts": 49,
  "test/due-indexes.test.ts": 47,
  "test/queue-partitions.test.ts": 40,
  "test/singleton-guard.test.ts": 39,
  "test/accept-sweep-boots.test.ts": 37,
  "test/accept-sweep-twice-3.test.ts": 37,
  "test/job-failed.test.ts": 37,
  "test/killed-subscribers.test.ts": 32,
  "test/settle-killed-shard.test.ts": 32,
  "test/accept-sweep-rollback.test.ts": 30,
  "test/replicated-pull-shard.test.ts": 26,
  "test/ring-resize.test.ts": 21,
  "test/rows-written.test.ts": 20,
  "test/blob-model.test.ts": 15,
  "test/auth-commands.test.ts": 14,
  "test/auth-session-events.test.ts": 14,
  "test/directory-root-loss.test.ts": 13,
  "test/catalog-gate-buckets.test.ts": 12,
  "test/directory-migrate.test.ts": 12,
  "test/due-model/due-bugs.test.ts": 12,
  "test/files.test.ts": 12,
  "test/replicated-migrate.test.ts": 12,
  "test/directory-reports.test.ts": 11,
  "test/identity-shares.test.ts": 11,
  "test/turn-guard-objects.test.ts": 11,
  "test/turn-guard-shipped.test.ts": 11,
  "test/auth-outbox-lineage.test.ts": 10,
  "test/directory-legacy.test.ts": 10,
  "test/directory-recovery.test.ts": 10,
  "test/scheduler.test.ts": 10,
  "test/directory-reader.test.ts": 9,
  "test/replicated-pull.test.ts": 9,
  "test/restore.test.ts": 9,
  "test/shared-cache.test.ts": 9,
  "test/singleton-guard-pull.test.ts": 9,
  "test/group-limit.test.ts": 8,
  "test/lease-batch.test.ts": 8,
  "test/perf-counters.test.ts": 8,
  "test/accept.test.ts": 7,
  "test/auth-inbox.test.ts": 7,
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
        bindings: { RUN_LONG: process.env.RUN_LONG ?? "0", EMBER_ADMIN_TOKEN: "admin-secret", EMBER_TOKEN_SECRET: "runtime-tests-token-secret-of-32-bytes-or-more", EMBER_STORAGE_SECRET: "runtime-tests-storage-secret-of-32-bytes-or-more", EMBER_PROJECT: "test", EMBER_ENV: "test", EMBER_VERSION: { id: "test-version-1" }, EMBER_COLO: "TST" },
        d1Databases: ["EMBER_REGISTRY"],
      },
    }),
  ],
  // test/directory-model, test/replicated-model, test/gidx-model and test/projection-model are the Node model checks (vitest.model.config.ts).
  test: {
    ...workerdTest,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    fileParallelism: false,
    sequence: { sequencer: weightedShardSequencer(RUNTIME_WEIGHTS, 5) },
    projects: [
      { extends: true, define: STRICT, test: { name: "runtime", exclude: [...configDefaults.exclude, "test/directory-model/**", "test/replicated-model/**", "test/gidx-model/**", "test/projection-model/**", ...CATALOG_FLAG_ON, ...REPLICAS_FLAG_ON, ...DUE_FLAG_ON, ...CUT_FLAG_ON] } },
      { extends: true, define: { ...STRICT, __EMBER_DUE_TEST__: "true" }, test: { name: "due", include: DUE_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_CUT_TEST__: "true", __EMBER_DUE_TEST__: "true" }, test: { name: "cut", include: CUT_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_DIR_TEST__: "true" }, test: { name: "catalog", include: CATALOG_FLAG_ON } },
      { extends: true, define: { ...STRICT, __EMBER_REPLICAS_TEST__: "true", __EMBER_DIR_TEST__: "true" }, test: { name: "replicas", include: [...REPLICAS_FLAG_ON, GUARD_BOTH] } },
    ],
  },
});
