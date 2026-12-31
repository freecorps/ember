// Maps changed files to affected workspace packages (and their transitive dependents) and CI job gates.
// Pure Node ESM with zero dependencies so the `changes` CI job runs directly on GitHub's preinstalled Node
// without installing Bun or workspace dependencies (~3s). Also imported by `scripts/check-changed.ts`.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Paths that cannot affect typecheck, build, packaging, or any test suite. */
const INERT = [
  /^docs\//,
  /^[^/]+\.md$/,
  /^(apps|examples)\/[^/]+\/README\.md$/,
  /^\.(vscode|cursor|agents|devcontainer|gitar)\//,
  /^\.github\/(ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)\//,
];

/** Paths copied into published npm tarballs (`scripts/release.ts`), affecting `pack` only. */
const PACK_ONLY = [/^LICENSE$/, /^packages\/[^/]+\/README\.md$/];

/** What the code of a package uses and its `dependencies` do not say (a dynamic import, a bundled copy). Propagates to dependents. */
const EXTRA_DEPS = {
  // `ember e2ee migrate` dynamically loads @freecorps/ember-e2ee from the user's project; the dashboard is a devDependency
  // because the published CLI has it bundled.
  "@freecorps/ember-cli": ["@freecorps/ember-e2ee", "@freecorps/ember-dashboard"],
};

/**
 * Test suites that read other workspaces' sources directly (by path). A change there runs the reader's tests only:
 * the reader's own code did not change, so its dependents and its package are not affected.
 */
const TEST_READS = {
  // packages/cli/test: schema-fingerprints.ts loads every example's and official component's schema (hash + DDL
  // compatibility); sso.test.ts discovers examples/chat/ember.
  "@freecorps/ember-cli": [
    "@freecorps/ember-example-chat",
    "@freecorps/ember-example-email-lite",
    "@freecorps/ember-example-files-auth-jobs",
    "@freecorps/ember-example-todo",
    "@freecorps/ember-example-expo",
    "@freecorps/ember-email",
    "@freecorps/ember-agent",
    "@freecorps/ember-analytics",
    "@freecorps/ember-audit",
    "@freecorps/ember-flags",
    "@freecorps/ember-migrations",
    "@freecorps/ember-expo-updates",
    "@freecorps/ember-rate-limit",
    "@freecorps/ember-push",
    "@freecorps/ember-sentry",
    "@freecorps/ember-workpool",
    "@freecorps/ember-webhooks",
    "@freecorps/ember-workflows",
  ],
  // apps/dashboard/test/worker.test.ts imports packages/server/src/limits.ts to check parity with the engine.
  "@freecorps/ember-dashboard": ["@freecorps/ember-server"],
  // packages/e2ee/test/workerd-migrations runs the CLI's deploy guard (packages/cli/src/deploy/preflight.ts) against a shard.
  "@freecorps/ember-e2ee": ["@freecorps/ember-cli"],
  // packages/eslint-plugin/test/examples.test.ts lints the examples.
  "@freecorps/eslint-plugin-ember": [
    "@freecorps/ember-example-chat",
    "@freecorps/ember-example-convex-parity",
    "@freecorps/ember-example-e2ee",
    "@freecorps/ember-example-email-lite",
    "@freecorps/ember-example-files-auth-jobs",
    "@freecorps/ember-example-tanstack-start",
    "@freecorps/ember-example-todo",
    "@freecorps/ember-example-webhooks",
  ],
  // packages/testing/test/synthetic.test.ts reads its synthetic ZIP back with the CLI's reader (packages/cli/src/zip.ts).
  "@freecorps/ember-testing": ["@freecorps/ember-cli"],
};

/**
 * Files that a suite reads and that would otherwise run nothing, or not that suite: they run the suites of these workspaces. In CI a
 * suite cannot read a file that does not run it (`lock` in ci-passes.mjs), so one that is missing here fails there.
 */
const FILE_READS = [
  // test/node/command-authority.test.ts: the document's table of the fields that no result carries.
  [/^docs\/design\/contracts\.md$/, ["@freecorps/ember-auth"]],
  // test/exports.test.ts: the names that its README lists.
  [/^packages\/convex-compat\/README\.md$/, ["@freecorps/ember-convex-compat"]],
  // test/examples.test.ts: the eslint.config.js of its README, which it runs.
  [/^packages\/eslint-plugin\/README\.md$/, ["@freecorps/eslint-plugin-ember"]],
  // test/index-build-walk.test.ts runs the CLI's index commands against a shard: these, and all that they import
  // (scripts/ci-changes.test.ts walks the imports).
  [/^packages\/cli\/src\/(catalog|config|deploy-lease|direct-fetch|directory|directory-instance|directory-losses|directory-migrate|directory-registry|due|global-indexes|halfway|index-commands|registry|secure-url|shard-walk|shards|deploy\/(cf|directory|global-indexes|preflight|schema-history))\.ts$/, ["@freecorps/ember-runtime"]],
  [/^apps\/dashboard\/src\/(audit|auth|http)\.ts$/, ["@freecorps/ember-runtime"]],
  // Helpers in a package's test/ that another package's tests load, with what they import (scripts/ci-changes.test.ts walks it).
  [/^packages\/runtime\/test\/(cut-objects|directory-model\/checker)\.ts$/, ["@freecorps/ember-auth"]],
  [/^packages\/runtime\/test\/(?![^/]+\.test\.ts$)[^/]+\.ts$/, ["@freecorps/ember-client", "@freecorps/ember-offline"]],
  [/^packages\/(server\/test\/fixtures|agent\/test\/harness)\.ts$/, ["@freecorps/ember-cli"]],
  [/^packages\/server\/test\/(search-filter-values|token-vectors)\.ts$/, ["@freecorps/ember-runtime"]],
];

/** A package's tests and benchmarks: nobody gets them with the package, so they run its own suite, and those that FILE_READS names. */
const OWN_TESTS = /^packages\/[^/]+\/(test|bench)\//;
/** What only the job `types` reads: knip, the lints, the scripts' own tests, the skills (skills.test.ts) and what is for a developer's machine. */
const TYPES_ONLY = [/^knip\.json$/, /^skills\//, /^scripts\/(any-allowlist\.json|(check|local-passes)[^/]*\.ts|[^/]+\.test\.ts)$/];

/**
 * Vite reads the tsconfig.json of each file that it transforms, and of all the projects that one refers to, those of other
 * packages too. A change of one runs everything, as a global file.
 */
const TSCONFIGS = /(^|\/)tsconfig[^/]*\.json$/;
/** What a package exports decides what every importer gets, and `lock` in ci-passes.mjs cannot take manifests away. */
const MANIFESTS = /^(packages|apps)\/[^/]+\/package\.json$/;

/**
 * The shard catalog's model check (#218, docs/design/catalog.md §12.1; `bun run --cwd packages/runtime test:model`)
 * runs on its own paths only, not on the runtime's gate: the models import none of the runtime's code but the merge that
 * e.test.ts runs (with what it takes of the server), so they need
 * re-checking when the checker or a model changes, or a file whose protocol a model describes (§12.1's per-PR rule).
 * Each later slice adds the protocol files of the sub-model it extends. The seeded bugs run with the model, since they
 * test only the model (a stated deviation from §12.1, which lists them per PR unconditionally, D-25). The workflows
 * are not listed: a file under .github/ has no workspace owner, so `detectChanges` runs every job for it before this
 * list is consulted.
 */
export const MODEL_PATHS = [
  /^packages\/runtime\/test\/directory-model\//,
  /^packages\/runtime\/vitest\.model\.config\.ts$/,
  /^packages\/runtime\/package\.json$/,
  // The protocol files A1a and A1b describe so far: the directory objects and the pure core (route, layout,
  // protocol), the registration gate and `registerShard` (shard.ts, and the gate's rule in directory-gate.ts, slice
  // 4a1), `global:main`'s legacy write with its `global`-mode ack (replicated.ts), and A1b's client side: the 1013
  // reconnection and resends (client.ts) and the `multiTab` hub's slots (multitab.ts). The copy (directory-legacy.ts)
  // left with model D (#218 R).
  /^packages\/runtime\/src\/directory\.ts$/,
  /^packages\/runtime\/src\/directory-gate\.ts$/,
  /^packages\/client\/src\/client\.ts$/,
  /^packages\/client\/src\/multitab\.ts$/,
  // Slice 5a′: B1b and B2 describe the losses, ack-loss and the scrub's refusals (the root's side is directory.ts).
  /^packages\/cli\/src\/directory-losses\.ts$/,
  /^packages\/server\/src\/directory\.ts$/,
  /^packages\/runtime\/src\/shard\.ts$/,
  /^packages\/runtime\/src\/replicated\.ts$/,
  // Slice 7a′1: G describes the shard's side of the reports (the bucket's is directory.ts, the calls shard.ts).
  /^packages\/runtime\/src\/directory-report\.ts$/,
  // e.test.ts runs the merge itself.
  /^packages\/runtime\/src\/directory-merge\.ts$/,
  /^packages\/(server|values)\/src\//,
];

/**
 * The replicated tables' model check (#220, docs/design/replicated-snapshots.md §12; `bun run --cwd packages/runtime
 * test:model:replicated <job>`) on its own paths, as MODEL_PATHS: the model imports none of the runtime's code, so it
 * runs when the model or its runner changes, or a file whose protocol it describes: the publisher
 * (replicated-publish.ts), today's push path and the targets' applier (replicated.ts, the server's replica.ts), and
 * shard.ts, which wires them.
 */
export const REPLICATED_MODEL_PATHS = [
  /^packages\/runtime\/test\/replicated-model\//,
  /^packages\/runtime\/package\.json$/,
  /^packages\/runtime\/src\/replicated-publish\.ts$/,
  /^packages\/runtime\/src\/replicated-pull\.ts$/,
  /^packages\/runtime\/src\/replicated\.ts$/,
  /^packages\/runtime\/src\/shard\.ts$/,
  /^packages\/server\/src\/replica\.ts$/,
];

/**
 * The global indexes' model check (#248, docs/design/routing.md §4; `bun run --cwd packages/runtime test:model:gidx`):
 * the model, the checker it shares with the catalog's, and the file whose protocol it describes. And the projections'
 * (#249, `test:model:projections`), in the same row: that model runs the code of projection-rules.ts and projection-hop.ts itself.
 */
export const GIDX_MODEL_PATHS = [
  /^packages\/runtime\/test\/(gidx|projection)-model\//,
  /^packages\/runtime\/test\/directory-model\/checker\.ts$/,
  /^packages\/runtime\/package\.json$/,
  /^packages\/runtime\/src\/index-sender\.ts$/,
  /^packages\/server\/src\/(gidx|projection-rules|projection-hop)\.ts$/,
];

/**
 * The auth refresh model check (#217 b2, docs/design/auth-refresh.md §8; `bun run --cwd packages/auth test:model`)
 * runs on its own paths (the model, its config, and the Worker-side refresh protocol files it describes).
 */
export const AUTH_REFRESH_MODEL_PATHS = [
  /^packages\/auth\/test\/refresh-model\//,
  /^packages\/auth\/vitest\.model\.config\.ts$/,
  /^packages\/auth\/package\.json$/,
  /^packages\/auth\/src\/refresh\//,
  /^packages\/auth\/src\/worker\.ts$/,
  /^packages\/auth\/src\/settings\.ts$/,
  /^packages\/auth\/src\/keys\.ts$/,
];

/**
 * Model R's no-move part (#217 c5a2, docs/design/auth-sharding.md §18; `packages/auth/test/move-model/`), which
 * `test:model` runs with the refresh model: the model, its checker, and the org-tier refs it describes.
 */
export const AUTH_MOVE_MODEL_PATHS = [
  /^packages\/auth\/test\/move-model\//,
  /^packages\/runtime\/test\/directory-model\/checker\.ts$/,
  /^packages\/auth\/src\/shards\/refs\.ts$/,
  /^packages\/auth\/package\.json$/,
  /^packages\/auth\/vitest\.model\.config\.ts$/,
];

/**
 * The outbox lineage's model (#396, docs/design/auth-sharding.md §5.2; `packages/auth/test/lineage-model/`), which
 * `test:model` runs too: the model, the checker and the reference that it shares with the commands' model, and the
 * outbox and inbox rules it describes.
 */
export const AUTH_LINEAGE_MODEL_PATHS = [
  /^packages\/auth\/test\/lineage-model\//,
  /^packages\/auth\/test\/commands-model\/(checker|reference)\.ts$/,
  /^packages\/runtime\/src\/auth-outbox\.ts$/,
  /^packages\/runtime\/src\/auth-sync-out\.ts$/,
  /^packages\/runtime\/src\/auth-inbox\.ts$/,
  /^packages\/auth\/package\.json$/,
  /^packages\/auth\/vitest\.model\.config\.ts$/,
];

/**
 * The witness's model (#1011, docs/design/contracts.md "Cross-shard replication"; `packages/auth/test/witness-model/`), which
 * `test:model` runs too: the model, the checker it shares with the commands' model, the rules it runs (restore-witness.ts)
 * and the drain that it describes.
 */
export const AUTH_WITNESS_MODEL_PATHS = [
  /^packages\/auth\/test\/witness-model\//,
  /^packages\/auth\/test\/commands-model\/checker\.ts$/,
  /^packages\/runtime\/src\/(auth-outbox|replication|restore-witness)\.ts$/,
  /^packages\/auth\/package\.json$/,
  /^packages\/auth\/vitest\.model\.config\.ts$/,
];

/**
 * Auth commands and Auth triggers' model (#235, docs/design/auth-commands.md §14; `packages/auth/test/commands-model/`,
 * `bun run --cwd packages/auth test:model:commands`), its own CI job (`test (auth commands model)`): the
 * models import nothing outside their directory but vitest. The code it describes lands in #235's slices, which add
 * their paths here.
 */
export const AUTH_COMMANDS_MODEL_PATHS = [
  /^packages\/auth\/test\/commands-model\//,
  /^packages\/auth\/vitest\.commands-model\.config\.ts$/,
  /^packages\/auth\/package\.json$/,
];

/**
 * The auth uniqueness-directory model check (#217 c2, docs/design/auth-sharding.md §5.4;
 * `bun run --cwd packages/auth test:model:directory ci`) runs on its own paths (the models, the shared checker,
 * and the sharded auth / reservation protocol files they describe).
 */
export const AUTH_DIRECTORY_MODEL_PATHS = [
  /^packages\/auth\/test\/directory-model\//,
  /^packages\/runtime\/test\/directory-model\/checker\.ts$/,
  /^packages\/auth\/package\.json$/,
  /^packages\/auth\/src\/directory\.ts$/,
  /^packages\/auth\/src\/worker\.ts$/,
  /^packages\/auth\/src\/adapter\.ts$/,
];

/**
 * The Convex corpus ratchet (#246, docs/migrate-from-convex.md "Measuring the codemod on a corpus";
 * `bun scripts/convex-corpus-ci.ts`) on its own paths: the codemod, what its `--verify` runs (codegen and the bundle
 * it evaluates, the server and values packages the converted code imports), the scripts, the corpus manifest and
 * baselines, and the fixture it measures. A file under scripts/ or .github/ has no workspace owner, so
 * `detectChanges` runs every job for it before this list is consulted.
 */
export const CONVEX_CORPUS_PATHS = [
  /^packages\/cli\/src\/migrate\//,
  /^packages\/cli\/src\/codegen\//,
  // Every packages/cli/src file the two directories above import, directly or not (scripts/ci-changes.test.ts
  // walks the imports and fails when one is missing).
  /^packages\/cli\/src\/(auth-todo|build|config|direct-fetch|eval-error|modules|not-migrated|paths|secure-url|shared-sources|source|worker-bundle)\.ts$/,
  /^packages\/cli\/src\/deploy\/claims\.ts$/,
  /^packages\/cli\/test\/corpus\//,
  /^packages\/cli\/test\/fixtures\/convex-app\//,
  // The converted apps are type-checked against the packages that they import, each linked from here.
  /^packages\/(?!(cli|runtime)\/)[^/]+\/src\//,
];

/**
 * The codemod's own tests, most of the CLI's suite: a job of their own, `test (codemod n/m)`. But for three that run the converted
 * app on the runtime (`test:cli` in packages/cli/package.json has them): a change of the runtime would run all the others too.
 */
const CODEMOD_TESTS = /^packages\/cli\/test\/migrate-(?!(better-auth-closed|client-app|tests)\.)[^/]+\.test\.ts$/;
/**
 * What that job runs for: the ratchet's paths, whose apps are converted and type-checked in the same way, and what the tests read
 * besides. A test that reads another file fails in CI (`lock` in ci-passes.mjs).
 */
export const CODEMOD_PATHS = [
  ...CONVEX_CORPUS_PATHS,
  CODEMOD_TESTS,
  /^packages\/cli\/vitest\.config\.ts$/,
  // What the tests import besides (scripts/ci-changes.test.ts walks the imports).
  /^packages\/cli\/src\/(migrate-client\/|(env|init|deploy\/cf)\.ts$)/,
  // Helpers and fixtures of the tests.
  /^packages\/cli\/test\/(?![^/]+\.test\.ts$)/,
  // test/migrate-states-by-hand.test.ts runs the guide's blocks; test/migrate-libraries.test.ts has the spike's list.
  /^docs\/(migrate-from-convex\.md|spikes\/node-actions\/libraries\.json)$/,
];

/** Workspaces that have dedicated CI jobs outside `rest`. */
export const DEDICATED_TEST_PACKAGES = new Set([
  "@freecorps/ember-runtime",
  "@freecorps/ember-cli",
  "@freecorps/ember-auth",
  "@freecorps/ember-e2ee",
  "@freecorps/ember-example-e2ee",
  "@freecorps/ember-example-tanstack-start",
  "@freecorps/ember-offline",
  "@freecorps/ember-dashboard",
]);

export const BROWSER_PACKAGES = [
  "@freecorps/ember-offline",
  "@freecorps/ember-dashboard",
  "@freecorps/ember-e2ee",
  "@freecorps/ember-example-tanstack-start",
];

/**
 * Reads workspace manifests from root package.json `workspaces`.
 * Works with a sparse checkout containing only root package.json and workspace package.json files.
 */
export function readWorkspaces(root = ROOT) {
  const rootPkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  const dirs = [];
  for (const pattern of patterns) {
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      const absParent = path.join(root, parent);
      if (!existsSync(absParent)) continue;
      for (const entry of readdirSync(absParent, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(`${parent}/${entry.name}`);
      }
    } else {
      dirs.push(pattern);
    }
  }

  const packages = [];
  for (const dir of dirs.sort()) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!manifest.name) continue;
    const local = (all) => Object.keys(all).filter((dep) => String(all[dep]).startsWith("workspace:"));
    // In packages/, a `devDependency` is for the package's own tests: what depends on the package does not see it (what its code
    // imports is in EXTRA_DEPS; scripts/ci-changes.test.ts looks). An app or an example has its code's there too.
    const library = dir.startsWith("packages/");
    const deps = [...new Set([...local({ ...manifest.dependencies, ...manifest.peerDependencies, ...(library ? {} : manifest.devDependencies) }), ...(EXTRA_DEPS[manifest.name] ?? [])])];
    const testDeps = local(manifest.devDependencies ?? {}).filter((dep) => !deps.includes(dep));
    packages.push({
      name: manifest.name,
      dir,
      publishable: dir.startsWith("packages/") && !manifest.private,
      hasTest: Boolean(manifest.scripts?.test),
      deps,
      testDeps,
      // `tsgo -b` checks the packages that a project refers to whole, their tests and what those import too.
      buildsReferences: /\btsgo -b\b/.test(manifest.scripts?.test ?? ""),
    });
  }
  return packages;
}

/** `start` and every package that depends on one of them, directly or not. */
function withDependents(start, packages, depsOf) {
  const all = new Set(start);
  // (A package added on the way is met by the same loop.)
  for (const name of all) for (const pkg of packages) if (depsOf(pkg).includes(name)) all.add(pkg.name);
  return all;
}

/**
 * Computes CI gate outputs for a list of changed file paths (relative to repo root, POSIX slashes).
 * Returns `{ all: true, ... }` (fail-open) if `files` is null or any file is outside recognized workspaces
 * and not inert.
 */
export function detectChanges(files, packages = readWorkspaces()) {
  const allOn = (reason) => ({
    all: true,
    reason,
    types: true,
    pack: true,
    test_runtime: true,
    test_directory_model: true,
    test_replicated_model: true,
    test_gidx_model: true,
    test_convex_corpus: true,
    test_cli: true,
    test_codemod: true,
    test_auth: true,
    test_auth_model: true,
    test_auth_directory_model: true,
    test_auth_models: true,
    test_auth_commands_model: true,
    test_e2ee: true,
    test_e2ee_example: true,
    test_browser: true,
    test_rest: true,
    browser_packages: "",
    rest_packages: "",
    affected: packages.map((p) => p.name),
    tested: packages.map((p) => p.name),
  });

  if (files === null) return allOn("full run (non-PR event or unresolved diff)");

  const normalized = files.map((f) => f.replaceAll("\\", "/")).filter(Boolean);
  if (normalized.length === 0) {
    return {
      all: false,
      reason: "no changed files",
      types: false,
      pack: false,
      test_runtime: false,
      test_directory_model: false,
      test_replicated_model: false,
      test_gidx_model: false,
      test_convex_corpus: false,
      test_cli: false,
      test_codemod: false,
      test_auth: false,
      test_auth_model: false,
      test_auth_directory_model: false,
      test_auth_models: false,
      test_auth_commands_model: false,
      test_e2ee: false,
      test_e2ee_example: false,
      test_browser: false,
      test_rest: false,
      browser_packages: "",
      rest_packages: "",
      affected: [],
      tested: [],
    };
  }

  // Sort longest dir first so nested workspaces match specifically if ever added.
  const byDir = [...packages].sort((a, b) => b.dir.length - a.dir.length);
  const directlyAffected = new Set();
  const testOnly = new Set();
  // Of the packages in `testOnly`, those whose helpers changed: a project that refers to one builds them too (`buildsReferences`).
  const inProject = new Set();
  const codemod = normalized.some((f) => CODEMOD_PATHS.some((re) => re.test(f)));
  let packOnlyChanged = false;
  let typesOnlyChanged = false;

  for (const file of normalized) {
    for (const [paths, readers] of FILE_READS) if (paths.test(file)) for (const reader of readers) testOnly.add(reader);
    if (INERT.some((re) => re.test(file)) || CODEMOD_TESTS.test(file)) continue;
    if (PACK_ONLY.some((re) => re.test(file))) {
      packOnlyChanged = true;
      continue;
    }
    if (TYPES_ONLY.some((re) => re.test(file))) {
      typesOnlyChanged = true;
      continue;
    }
    const owner = byDir.find((p) => file === p.dir || file.startsWith(`${p.dir}/`));
    if (!owner || MANIFESTS.test(file) || (TSCONFIGS.test(file) && !file.includes("/test/fixtures/"))) return allOn(`global file changed: ${file}`);
    if (OWN_TESTS.test(file)) {
      testOnly.add(owner.name);
      // Nobody imports a test itself, and a project goes on without it (`lock` in ci-passes.mjs): the job `types` checks it.
      if (!/\.test\.tsx?$/.test(file)) inProject.add(owner.name);
      continue;
    }
    directlyAffected.add(owner.name);
  }

  if (directlyAffected.size === 0 && testOnly.size === 0 && !codemod) {
    return {
      all: false,
      reason: typesOnlyChanged ? "files that only the static checks read" : packOnlyChanged ? "packaging metadata only (LICENSE / package README)" : "docs / inert files only",
      types: typesOnlyChanged,
      pack: packOnlyChanged,
      test_runtime: false,
      test_directory_model: false,
      test_replicated_model: false,
      test_gidx_model: false,
      test_convex_corpus: false,
      test_cli: false,
      test_codemod: false,
      test_auth: false,
      test_auth_model: false,
      test_auth_directory_model: false,
      test_auth_models: false,
      test_auth_commands_model: false,
      test_e2ee: false,
      test_e2ee_example: false,
      test_browser: false,
      test_rest: false,
      browser_packages: "",
      rest_packages: "",
      affected: [],
      tested: [],
    };
  }

  const affected = withDependents(directlyAffected, packages, (p) => p.deps);

  const tested = new Set([...affected, ...testOnly]);
  const inReferences = withDependents(new Set([...directlyAffected, ...inProject]), packages, (p) => [...p.deps, ...p.testDeps]);
  for (const pkg of packages) if (pkg.testDeps.some((name) => affected.has(name)) || (pkg.buildsReferences && inReferences.has(pkg.name))) tested.add(pkg.name);
  for (const [reader, reads] of Object.entries(TEST_READS)) {
    if (reads.some((name) => affected.has(name))) tested.add(reader);
  }

  const byName = new Map(packages.map((p) => [p.name, p]));
  const has = (name) => tested.has(name);

  const pack =
    packOnlyChanged ||
    [...affected].some((name) => {
      const p = byName.get(name);
      return p && (p.publishable || name === "@freecorps/ember-dashboard");
    });

  const browserAffected = BROWSER_PACKAGES.filter(has);
  const model = normalized.some((f) => MODEL_PATHS.some((re) => re.test(f)));
  const replicatedModel = normalized.some((f) => REPLICATED_MODEL_PATHS.some((re) => re.test(f)));
  const gidxModel = normalized.some((f) => GIDX_MODEL_PATHS.some((re) => re.test(f)));
  const convexCorpus = normalized.some((f) => CONVEX_CORPUS_PATHS.some((re) => re.test(f)));
  const authModel = normalized.some((f) => [AUTH_REFRESH_MODEL_PATHS, AUTH_MOVE_MODEL_PATHS, AUTH_LINEAGE_MODEL_PATHS, AUTH_WITNESS_MODEL_PATHS].some((paths) => paths.some((re) => re.test(f))));
  const authDirectoryModel = normalized.some((f) => AUTH_DIRECTORY_MODEL_PATHS.some((re) => re.test(f)));
  const authCommandsModel = normalized.some((f) => AUTH_COMMANDS_MODEL_PATHS.some((re) => re.test(f)));
  const restAffected = packages
    .filter((p) => p.hasTest && !DEDICATED_TEST_PACKAGES.has(p.name) && tested.has(p.name))
    .map((p) => p.name);

  const changed = new Set([...directlyAffected, ...testOnly, ...(codemod ? ["the codemod"] : [])]);
  return {
    all: false,
    reason: `${tested.size} workspace(s) in scope from ${[...changed].sort().join(", ")}`,
    types: true,
    pack,
    test_runtime: has("@freecorps/ember-runtime"),
    test_directory_model: model,
    test_replicated_model: replicatedModel,
    test_gidx_model: gidxModel,
    test_convex_corpus: convexCorpus,
    test_cli: has("@freecorps/ember-cli"),
    test_codemod: codemod,
    test_auth: has("@freecorps/ember-auth"),
    test_auth_model: authModel,
    test_auth_directory_model: authDirectoryModel,
    test_auth_models: authModel || authDirectoryModel,
    test_auth_commands_model: authCommandsModel,
    test_e2ee: has("@freecorps/ember-e2ee"),
    test_e2ee_example: has("@freecorps/ember-example-e2ee"),
    test_browser: browserAffected.length > 0,
    test_rest: restAffected.length > 0,
    browser_packages: browserAffected.join(" "),
    rest_packages: restAffected.join(" "),
    affected: [...affected].sort(),
    tested: [...tested].sort(),
  };
}

/** Resolves changed files for a GitHub Actions PR event (or returns null to fail open). */
export function resolveCiFiles() {
  const event = process.env.GITHUB_EVENT_NAME;
  if (event !== "pull_request") return null;

  // GitHub PR checkouts with fetch-depth >= 2 are merge commits (HEAD^1 = target branch tip, HEAD^2 = PR head).
  // --no-renames ensures a move (e.g. packages/a/x.ts -> docs/x.ts) reports both old and new paths.
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD^2"], { cwd: ROOT, stdio: "ignore" });
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.split(/\r?\n/).filter(Boolean);
  } catch {
    // Fallback when running against a non-merge checkout with explicit base/head SHAs (two-dot: no merge-base needed).
    const baseSha = process.env.PR_BASE_SHA;
    const headSha = process.env.PR_HEAD_SHA || "HEAD";
    if (!baseSha) return null;
    try {
      const out = execFileSync("git", ["diff", "--name-only", "--no-renames", baseSha, headSha], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return out.split(/\r?\n/).filter(Boolean);
    } catch {
      return null;
    }
  }
}

/** The plan as the outputs of the `changes` job (strings), printed and handed to GitHub. */
export function writeOutputs({ affected: _affected, tested: _tested, ...result }, more = {}) {
  const outputs = Object.entries({ ...result, ...more }).map(([k, v]) => [k, String(v).replace(/\r?\n/g, " ")]);
  console.log(`ci-changes: ${result.reason}`);
  for (const [k, v] of outputs) console.log(`  ${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs.map(([k, v]) => `${k}=${v}\n`).join(""));
}
