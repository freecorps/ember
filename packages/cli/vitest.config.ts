import { readdirSync, readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import { sourceResolve, weightedShardSequencer } from "../../vitest.shared.mjs";

// Seconds per file, so that the shards of ci.yml stay balanced: those of a whole CI run of 2026-12-28 (its log prints
// each file's time), each less by what its file gained since (before and after on one machine). Only the proportions
// count. A file that is not here counts as `weightedShardSequencer`'s default, 1.5 s, and goes wherever there is room:
// one that takes long has to be added with its time.
const CLI_WEIGHTS: Record<string, number> = {
  "test/migrate-races-left.test.ts": 138.6,
  "test/migrate-states-registry.test.ts": 101.2,
  "test/migrate-builders.test.ts": 100.4,
  "test/migrate-states.test.ts": 69.7,
  "test/migrate-wrapped-ctx.test.ts": 61.7,
  "test/migrate-states-forms.test.ts": 60.5,
  "test/auth-todo.test.ts": 48.1,
  "test/migrate-touches.test.ts": 47.1,
  "test/migrate-customizations.test.ts": 47,
  "test/migrate-started.test.ts": 46.9,
  "test/migrate-states-ways.test.ts": 42.3,
  "test/migrate-scale.test.ts": 40.5,
  "test/migrate-run-shapes.test.ts": 40.2,
  "test/migrate-quiet-proxies.test.ts": 39.7,
  "test/migrate-trigger-registry.test.ts": 38.9,
  "test/migrate-better-auth-writes.test.ts": 37.9,
  "test/migrate-tests.test.ts": 37.6,
  "test/auth-todo-worker.test.ts": 37,
  "test/migrate-trigger-lists.test.ts": 35.3,
  "test/migrate-caught-triggers.test.ts": 34.8,
  "test/migrate-cache-shapes.test.ts": 34.2,
  "test/import-replicated.test.ts": 34.1,
  "test/codegen-claims.test.ts": 33.9,
  "test/migrate-definitions.test.ts": 33.1,
  "test/eval-gc.test.ts": 33,
  "test/migrate-callers.test.ts": 32.4,
  "test/migrate-inner-db.test.ts": 32.2,
  "test/migrate-trigger-queue.test.ts": 31.2,
  "test/migrate-states-packages.test.ts": 31.2,
  "test/migrate-auth-property.test.ts": 29.4,
  "test/migrate-states-held.test.ts": 29.1,
  "test/migrate-owner-gone.test.ts": 28.7,
  "test/dev.test.ts": 26.8,
  "test/migrate-better-auth.test.ts": 26,
  "test/migrate-better-auth-closed.test.ts": 23.9,
  "test/migrate-claims-routes.test.ts": 23.5,
  "test/deploy-schema-replicas.test.ts": 22.1,
  "test/migrate-left-out.test.ts": 21.9,
  "test/migrate-loads.test.ts": 20.7,
  "test/migrate-written-types.test.ts": 20.4,
  "test/migrate-outside.test.ts": 20.4,
  "test/dev-due.test.ts": 20,
  "test/codegen-due.test.ts": 19.8,
  "test/migrate-started-table.test.ts": 19.7,
  "test/migrate-started-again.test.ts": 19.4,
  "test/mcp.test.ts": 19.4,
  "test/migrate-wrapped.test.ts": 19.2,
  "test/migrate-convex.test.ts": 19,
  "test/migrate-auth-touches.test.ts": 19,
  "test/migrate-owner-gone-package.test.ts": 18.5,
  "test/migrate-values.test.ts": 18.5,
  "test/migrate-states-beside.test.ts": 18.1,
  "test/migrate-component-forms.test.ts": 18,
  "test/migrate-streams.test.ts": 17.8,
  "test/migrate-callee.test.ts": 17.2,
  "test/migrate-states-unseen.test.ts": 17.1,
  "test/migrate-specs.test.ts": 16.6,
  "test/auth.test.ts": 16.5,
  "test/migrate-given-queries.test.ts": 16.5,
  "test/migrate-awaits.test.ts": 16.4,
  "test/migrate-due.test.ts": 16.2,
  "test/migrate-states-unused.test.ts": 16.2,
  "test/migrate-ctx-parts.test.ts": 16.1,
  "test/migrate-auth-path.test.ts": 15.7,
  "test/codegen-incremental.test.ts": 15.2,
  "test/migrate-owner-gone-uses.test.ts": 15,
  "test/codegen-dx.test.ts": 15,
  "test/migrate-handed.test.ts": 14.7,
  "test/migrate-owner-gone-given.test.ts": 14.3,
  "test/auth-subscription-replica.test.ts": 14,
  "test/dev-projections.test.ts": 13.9,
  "test/migrate-client-app.test.ts": 13.8,
  "test/migrate-caches.test.ts": 13.7,
  "test/migrate-races-packages.test.ts": 12.7,
  "test/deploy-settings.test.ts": 12.4,
  "test/dev-indexes.test.ts": 12.4,
  "test/migrate-components.test.ts": 11.8,
  "test/migrate-outside-closed.test.ts": 11.6,
  "test/migrate-one-load.test.ts": 11.4,
  "test/migrate-callback-names.test.ts": 11.4,
  "test/migrate-auth-env.test.ts": 11.2,
  "test/init.test.ts": 11.1,
  "test/migrate-races-found.test.ts": 11,
  "test/migrate-races.test.ts": 10.9,
  "test/auth-session-events.test.ts": 10.7,
  "test/migrate-module-state.test.ts": 10.7,
  "test/migrate-memo-locals.test.ts": 10.7,
  "test/migrate-after-catch.test.ts": 10.5,
  "test/migrate-client.test.ts": 10.5,
  "test/migrate-builder-awaits.test.ts": 10.2,
  "test/migrate-value-maps.test.ts": 10.2,
  "test/migrate-claims.test.ts": 10.1,
  "test/auth-rules.test.ts": 9.9,
  "test/migrate-test-sync.test.ts": 9.6,
  "test/migrate-error-classes.test.ts": 9.5,
  "test/migrate-catch-names.test.ts": 9.5,
  "test/migrate-held.test.ts": 9.4,
  "test/migrate-kept-between.test.ts": 9.3,
  "test/deploy-global-indexes.test.ts": 8.8,
  "test/codegen-components.test.ts": 8.7,
  "test/migrate-auth-load.test.ts": 8.6,
  "test/migrate-ctx-callbacks.test.ts": 8.3,
  "test/import-convex-stops.test.ts": 8.3,
  "test/migrate-list-members.test.ts": 8.3,
  "test/codegen-ai.test.ts": 8.3,
  "test/auth-module-env.test.ts": 8.2,
  "test/codegen-ts-crash.test.ts": 8.1,
  "test/migrate-own-cache.test.ts": 7.9,
  "test/codegen.test.ts": 7.9,
  "test/codegen-triggers.test.ts": 7.6,
  "test/migrate-given-away.test.ts": 7.6,
  "test/migrate-kept-then.test.ts": 7.5,
  "test/migrate-left-under-way.test.ts": 7.4,
  "test/migrate-hash.test.ts": 7.4,
  "test/migrate-package-functions.test.ts": 7.4,
  "test/migrate-shared-rows.test.ts": 7.2,
  "test/migrate-changed-late.test.ts": 7.2,
  "test/migrate-insert-order.test.ts": 7.1,
  "test/migrate-kept-alike.test.ts": 7.1,
  "test/migrate-better-auth-options.test.ts": 6.9,
  "test/migrate-rows.test.ts": 6.9,
  "test/dev-dashboard.test.ts": 6.9,
  "test/migrate-own-members.test.ts": 6.4,
  "test/codegen-operator.test.ts": 6.4,
  "test/index-commands.test.ts": 6.3,
  "test/migrate-env.test.ts": 6.2,
  "test/migrate-generators.test.ts": 6.1,
  "test/global-indexes.test.ts": 6,
  "test/deploy.test.ts": 5.9,
  "test/codegen-dashboard.test.ts": 5.9,
  "test/migrate-call-forms.test.ts": 5.9,
  "test/codegen-projections.test.ts": 5.8,
  "test/migrate-patterns.test.ts": 5.7,
  "test/import-convex.test.ts": 5.6,
  "test/migrate-table-first.test.ts": 5.5,
  "test/codegen-type-errors.test.ts": 5.4,
  "test/env.test.ts": 5.1,
  "test/migrate-two-kits.test.ts": 5.1,
  "test/dev-directory.test.ts": 5,
  "test/import-convex-delta-stops.test.ts": 5,
};

const OPTIONS = { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 } as const;
/**
 * Node loads the sources of the packages itself, as `bin/ember.js` does here, and not Vite's module runner: that one calls each function
 * of another module through an object (`ts.isIdentifier(n)` through a proxy), which the codemod and codegen do millions of times.
 * What that could change for a test, test/native-sources.test.ts holds.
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
const mocking = tests.filter((t) => MOCKS.test(t.text)).map((t) => t.file);
/** The files of the codemod and codegen that can share a process: most of a small one's time is the load of TypeScript and of the declarations. */
const shared = tests.filter((t) => /^(migrate|codegen)\b/.test(t.name) && !mocking.includes(t.file) && !LEAVE_SOMETHING.includes(t.name) && !OWN_PROCESS.test(t.text)).map((t) => t.file);

/** `--exclude` of the command line (`test:cli`, `test:codemod`): Vitest applies it to a config without projects, and says nothing of these. */
const exclude = [...configDefaults.exclude, "test/fixtures/**", ...process.argv.flatMap((a, i, all) => (a === "--exclude" ? all.slice(i + 1, i + 2) : a.startsWith("--exclude=") ? [a.slice("--exclude=".length)] : []))];

export default defineConfig({
  // Bounded to 2 workers: heavy files run TS programs, esbuild, and workerd. (Not in the projects, where `--maxWorkers` would not change it.)
  test: {
    fileParallelism: true,
    maxWorkers: 2,
    sequence: { sequencer: weightedShardSequencer(CLI_WEIGHTS, 2) },
    projects: [
      { ...sourceResolve, test: { ...OPTIONS, name: "mocks", include: mocking, exclude } },
      // (The tests of the fixtures are what the codemod converts; `migrate-tests` runs the result.)
      { ...sourceResolve, test: { ...OPTIONS, ...NATIVE, name: "cli", exclude: [...exclude, ...mocking, ...shared] } },
      { ...sourceResolve, test: { ...OPTIONS, ...NATIVE, name: "codemod", include: shared, exclude, isolate: false, setupFiles: [...NATIVE.setupFiles, "./test/shared-process.ts"] } },
    ],
  },
});
