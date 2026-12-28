import { readdirSync, readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import { sourceResolve, weightedShardSequencer } from "../../vitest.shared.mjs";

// Seconds per file, so that the shards of ci.yml stay balanced: those of a whole CI run of 2026-12-28 (its log prints
// each file's time), each less by what its file gained since (before and after on one machine). Only the proportions
// count. A file that is not here counts as 2 s (below, `sequencer`) and goes wherever there is room:
// one that takes long has to be added with its time.
const CLI_WEIGHTS: Record<string, number> = {
  "test/migrate-states-registry.test.ts": 103,
  "test/migrate-builders.test.ts": 102,
  "test/migrate-races-left.test.ts": 84,
  "test/migrate-wrapped-ctx.test.ts": 63,
  "test/auth-todo.test.ts": 53,
  "test/migrate-states.test.ts": 48,
  "test/migrate-definitions.test.ts": 46,
  "test/migrate-run-shapes.test.ts": 42,
  "test/migrate-states-packages.test.ts": 42,
  "test/migrate-states-ways.test.ts": 39,
  "test/migrate-customizations.test.ts": 38,
  "test/migrate-started.test.ts": 37,
  "test/migrate-states-forms.test.ts": 37,
  "test/migrate-tests.test.ts": 36,
  "test/import-replicated.test.ts": 34,
  "test/migrate-touches.test.ts": 34,
  "test/migrate-states-held.test.ts": 33,
  "test/auth-todo-worker.test.ts": 31,
  "test/migrate-better-auth.test.ts": 31,
  "test/migrate-callers.test.ts": 31,
  "test/migrate-claims-routes.test.ts": 30,
  "test/migrate-cache-shapes.test.ts": 29,
  "test/migrate-caught-triggers.test.ts": 29,
  "test/migrate-inner-db.test.ts": 29,
  "test/migrate-auth-property.test.ts": 28,
  "test/migrate-better-auth-closed.test.ts": 28,
  "test/migrate-better-auth-writes.test.ts": 27,
  "test/migrate-loads.test.ts": 27,
  "test/migrate-quiet-proxies.test.ts": 27,
  "test/codegen-claims.test.ts": 26,
  "test/migrate-outside.test.ts": 26,
  "test/migrate-started-again.test.ts": 26,
  "test/migrate-owner-gone.test.ts": 25,
  "test/migrate-wrapped.test.ts": 25,
  "test/migrate-handed.test.ts": 24,
  "test/migrate-scale.test.ts": 24,
  "test/migrate-trigger-lists.test.ts": 24,
  "test/dev.test.ts": 23,
  "test/mcp.test.ts": 23,
  "test/migrate-given-queries.test.ts": 23,
  "test/migrate-started-table.test.ts": 22,
  "test/codegen-incremental.test.ts": 21,
  "test/dev-due.test.ts": 21,
  "test/migrate-trigger-queue.test.ts": 21,
  "test/migrate-component-forms.test.ts": 20,
  "test/migrate-builder-awaits.test.ts": 19,
  "test/migrate-trigger-registry.test.ts": 19,
  "test/codegen-due.test.ts": 18,
  "test/migrate-written-types.test.ts": 18,
  "test/auth-rules.test.ts": 17,
  "test/deploy-schema-replicas.test.ts": 17,
  "test/dev-projections.test.ts": 17,
  "test/eval-gc.test.ts": 17,
  "test/migrate-auth-path.test.ts": 17,
  "test/migrate-auth-touches.test.ts": 17,
  "test/migrate-caches.test.ts": 17,
  "test/migrate-due.test.ts": 17,
  "test/migrate-callee.test.ts": 16,
  "test/migrate-states-unseen.test.ts": 16,
  "test/auth.test.ts": 15,
  "test/migrate-owner-gone-given.test.ts": 15,
  "test/migrate-streams.test.ts": 15,
  "test/migrate-values.test.ts": 15,
  "test/auth-subscription-replica.test.ts": 14,
  "test/migrate-catch-names.test.ts": 14,
  "test/migrate-one-load.test.ts": 14,
  "test/migrate-states-beside.test.ts": 14,
  "test/migrate-states-unused.test.ts": 14,
  "test/codegen-dx.test.ts": 13,
  "test/migrate-claims.test.ts": 13,
  "test/migrate-convex.test.ts": 13,
  "test/migrate-module-state.test.ts": 13,
  "test/migrate-races.test.ts": 13,
  "test/auth-session-events.test.ts": 12,
  "test/dev-indexes.test.ts": 12,
  "test/migrate-components.test.ts": 12,
  "test/migrate-owner-gone-package.test.ts": 12,
  "test/import-convex-stops.test.ts": 11,
  "test/init.test.ts": 11,
  "test/migrate-ctx-parts.test.ts": 11,
  "test/migrate-left-out.test.ts": 11,
  "test/migrate-owner-gone-uses.test.ts": 11,
  "test/codegen.test.ts": 10,
  "test/index-commands.test.ts": 10,
  "test/migrate-awaits.test.ts": 10,
  "test/migrate-held.test.ts": 10,
  "test/migrate-races-found.test.ts": 10,
  "test/migrate-races-packages.test.ts": 10,
  "test/migrate-specs.test.ts": 10,
  "test/migrate-value-maps.test.ts": 10,
  "test/codegen-ts-crash.test.ts": 9,
  "test/deploy-settings.test.ts": 9,
  "test/global-indexes.test.ts": 9,
  "test/migrate-after-catch.test.ts": 9,
  "test/migrate-auth-env.test.ts": 9,
  "test/migrate-auth-load.test.ts": 9,
  "test/migrate-client-app.test.ts": 9,
  "test/migrate-memo-locals.test.ts": 9,
  "test/migrate-outside-closed.test.ts": 9,
  "test/migrate-package-functions.test.ts": 9,
  "test/auth-module-env.test.ts": 8,
  "test/codegen-components.test.ts": 8,
  "test/dev-dashboard.test.ts": 8,
  "test/import-convex-delta-stops.test.ts": 8,
  "test/migrate-callback-names.test.ts": 8,
  "test/codegen-ai.test.ts": 7,
  "test/codegen-operator.test.ts": 7,
  "test/codegen-triggers.test.ts": 7,
  "test/deploy-global-indexes.test.ts": 7,
  "test/migrate-better-auth-options.test.ts": 7,
  "test/migrate-kept-alike.test.ts": 7,
  "test/migrate-kept-between.test.ts": 7,
  "test/migrate-shared-rows.test.ts": 7,
  "test/migrate-env.test.ts": 6,
  "test/migrate-error-classes.test.ts": 6,
  "test/migrate-given-away.test.ts": 6,
  "test/migrate-hash.test.ts": 6,
  "test/migrate-own-cache.test.ts": 6,
  "test/migrate-rows.test.ts": 6,
  "test/codegen-dashboard.test.ts": 5,
  "test/component-entries.test.ts": 5,
  "test/deploy.test.ts": 5,
  "test/dev-directory.test.ts": 5,
  "test/import-convex.test.ts": 5,
  "test/migrate-changed-late.test.ts": 5,
  "test/migrate-kept-then.test.ts": 5,
  "test/migrate-left-under-way.test.ts": 5,
  "test/migrate-own-members.test.ts": 5,
  "test/migrate-table-first.test.ts": 5,
  "test/migrate-test-sync.test.ts": 5,
  "test/codegen-blob.test.ts": 4,
  "test/codegen-projections.test.ts": 4,
  "test/codegen-type-errors.test.ts": 4,
  "test/env.test.ts": 4,
  "test/import-bodies.test.ts": 4,
  "test/import-convex-delta.test.ts": 4,
  "test/lazy-actions.test.ts": 4,
  "test/migrate-action-calls.test.ts": 4,
  "test/migrate-call-forms.test.ts": 4,
  "test/migrate-client.test.ts": 4,
  "test/migrate-ctx-callbacks.test.ts": 4,
  "test/migrate-held-forms.test.ts": 4,
  "test/migrate-insert-order.test.ts": 4,
  "test/migrate-once.test.ts": 4,
  "test/migrate-type-order.test.ts": 4,
  "test/codegen-symbol-keys.test.ts": 3,
  "test/convex-oracle.test.ts": 3,
  "test/index-projections.test.ts": 3,
  "test/migrate-client-native.test.ts": 3,
  "test/migrate-generators.test.ts": 3,
  "test/migrate-patterns.test.ts": 3,
  "test/migrate-rule-records.test.ts": 3,
  "test/migrations.test.ts": 3,
  "test/migrate-list-members.test.ts": 2,
  "test/migrate-two-kits.test.ts": 2,
};

const OPTIONS = { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 } as const;
/**
 * Node loads the sources of the packages itself, as `bin/ember.js` does here, and not Vite's module runner: that one calls each function
 * of another module through an object (`ts.isIdentifier(n)` through a proxy), which the codemod and codegen do millions of times.
 * Only for their files: the others do little of that, and Vite loads the sources sooner, having them transformed once for all files.
 * Which file is loaded which way, and what that could change for a test, test/native-sources.test.ts holds.
 */
const NATIVE = {
  execArgv: ["--conditions=@freecorps/ember-source", "--experimental-transform-types", "--no-warnings=ExperimentalWarning"],
  setupFiles: ["./test/native-sources.ts"],
  server: { deps: { external: [/\/packages\/[\w-]+\/src\/.*\.ts$/, /\/packages\/cli\/test\/(references-check|convex-sim|transpiled)\.ts$/] } },
};
/** "" for one that this CI job may not read (scripts/ci-passes.mjs `lock`): it runs in another job. */
function textOf(file: string): string {
  try {
    return readFileSync(new URL(file, import.meta.url), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EACCES") return "";
    throw e;
  }
}
const tests = readdirSync(new URL("./test/", import.meta.url), { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".test.ts") && !f.startsWith("fixtures"))
  .map((f) => ({ name: f, file: `test/${f}`, text: textOf(`./test/${f}`) }));
/** Only the module runner can put another module in the place of one. */
const MOCKS = /\bvi\.(mock|doMock|hoisted|importActual|importMock|resetModules)\b/;
/** What a file does to its process: it runs in one of its own. (One that leaves something else changed fails: test/shared-process.ts.) */
const OWN_PROCESS = /\bvi\.(stub\w+|spyOn|useFakeTimers)\(|\bprocess\.(env|chdir|on|once|exit\w*)\b|\bglobalThis\.\w+ = |\bMiniflare\b|\bworkerd\b/;
/** And those that load what does: Better Auth and its zod, a global `fetch` with a time limit, an app that keeps a function on the global object. */
const LEAVE_SOMETHING = ["codegen-claims", "codegen-operator", "codegen-projections", "migrate-auth-touches", "migrate-better-auth-writes", "migrate-error-classes", "migrate-kept-between", "migrate-tests"].map((f) => `${f}.test.ts`);
/** The files of the codemod and codegen, and the test of how these are loaded. */
const native = tests.filter((t) => /^(migrate|codegen|native-sources)\b/.test(t.name) && !MOCKS.test(t.text));
/** Those that can share a process: most of a small one's time is the load of TypeScript and of the declarations. */
const shared = native.filter((t) => t.name !== "native-sources.test.ts" && !LEAVE_SOMETHING.includes(t.name) && !OWN_PROCESS.test(t.text)).map((t) => t.file);
const alone = native.map((t) => t.file).filter((f) => !shared.includes(f));

/** `--exclude` of the command line (`test:cli`, `test:codemod`): Vitest applies it to a config without projects, and says nothing of these. */
const exclude = [...configDefaults.exclude, "test/fixtures/**", ...process.argv.flatMap((a, i, all) => (a === "--exclude" ? all.slice(i + 1, i + 2) : a.startsWith("--exclude=") ? [a.slice("--exclude=".length)] : []))];

/**
 * 2: heavy files run TS programs, esbuild and workerd, some in processes of their own. For `test:codemod` 4, the CPUs of a CI runner: a
 * file of the codemod keeps one busy, and four take 5.4 GB together. (`--maxWorkers` of the command line wins.)
 */
const WORKERS = process.argv.includes("test/migrate-") ? 4 : 2;

export default defineConfig({
  // (Workers: not in the projects, where `--maxWorkers` would not change it.)
  test: {
    fileParallelism: true,
    maxWorkers: WORKERS,
    sequence: { sequencer: weightedShardSequencer(CLI_WEIGHTS, 2) },
    projects: [
      // (The tests of the fixtures are what the codemod converts; `migrate-tests` runs the result.)
      { ...sourceResolve, test: { ...OPTIONS, name: "cli", exclude: [...exclude, ...alone, ...shared] } },
      { ...sourceResolve, test: { ...OPTIONS, ...NATIVE, name: "native", include: alone, exclude } },
      { ...sourceResolve, test: { ...OPTIONS, ...NATIVE, name: "codemod", include: shared, exclude, isolate: false, setupFiles: [...NATIVE.setupFiles, "./test/shared-process.ts"] } },
    ],
  },
});
