import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ROOT, detectChanges, readWorkspaces } from "./ci-changes.mjs";
import { sharedReferences, shardWorkspaces } from "./run-rest-tests.mjs";

const workspaces = readWorkspaces();

/** The files under `src` that `start` imports, directly or not, and `start`. */
function importsOf(start: string[], src: string): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      let target = path.resolve(path.dirname(file), m[1]!);
      if (target.endsWith(".js")) target = `${target.slice(0, -3)}.ts`;
      if (!target.endsWith(".ts")) target = existsSync(`${target}.ts`) ? `${target}.ts` : path.join(target, "index.ts");
      if (target.startsWith(src + path.sep) && existsSync(target)) queue.push(target);
    }
  }
  return seen;
}

describe("ci-changes", () => {
  test("the point fixture keeps its rest suite and runs Chromium for changes on either side of HTTP", () => {
    for (const file of ["bench/megatenant/points/worker.ts", "packages/runtime/src/range-http.ts", "packages/client/src/http-mutation.ts"]) {
      const plan = detectChanges([file], workspaces);
      for (const list of [plan.rest_packages, plan.browser_packages])
        expect(list.split(" "), file).toContain("@freecorps/ember-bench-megatenant");
    }
  });

  test("what only the tests of a package need does not reach the packages that depend on it", () => {
    // runtime has rate-limit in its devDependencies, and auth depends on runtime.
    const r = detectChanges(["packages/rate-limit/src/index.ts"], workspaces);
    expect(r).toMatchObject({ test_runtime: true, test_cli: true, test_auth: false, test_e2ee: false, browser_packages: "@freecorps/ember-example-tanstack-start", types: true, pack: true });
    expect(r.affected).toEqual(["@freecorps/ember-analytics", "@freecorps/ember-email", "@freecorps/ember-example-e2ee", "@freecorps/ember-example-email-lite", "@freecorps/ember-rate-limit"]);
    // An example checks the types of the packages it refers to with their tests (`tsgo -b`): examples/e2ee those of runtime.
    expect(r.tested).toEqual(expect.arrayContaining(["@freecorps/ember-example-e2ee", "@freecorps/ember-example-chat"]));
    expect(r.tested).not.toContain("@freecorps/ember-workflows");
    expect(detectChanges(["packages/testing/src/index.ts"], workspaces).test_e2ee_example).toBe(true);
    // What its code needs still does.
    expect(detectChanges(["packages/server/src/schema.ts"], workspaces)).toMatchObject({ test_runtime: true, test_cli: true, test_auth: true, test_e2ee: true, test_e2ee_example: true, test_browser: true });
    expect(detectChanges(["packages/runtime/src/shard.ts"], workspaces)).toMatchObject({ test_runtime: true, test_cli: true, test_auth: true, test_e2ee: true, test_e2ee_example: true });
  });

  test("whose own suite builds the packages that it refers to", () => {
    // By the text of the `test` script: one that calls another script with `tsgo -b` would not be seen.
    expect(workspaces.filter((w) => w.buildsReferences).map((w) => w.dir).sort()).toEqual(["examples/chat", "examples/convex-parity", "examples/e2ee", "examples/files-auth-jobs", "examples/tanstack-start", "examples/todo", "examples/webhooks"]);
    for (const { dir } of workspaces) {
      const { scripts = {} } = JSON.parse(readFileSync(path.join(ROOT, dir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      const builds = Object.keys(scripts).filter((name) => name !== "test" && /\b(tsc|tsgo) (-b|--build)\b/.test(scripts[name]!));
      expect(builds.filter((name) => new RegExp(`\\brun ${name}\\b`).test(scripts.test ?? "")), dir).toEqual([]);
    }
  });

  test("the code of a package imports nothing that its manifest has for the tests alone", () => {
    const wrong: string[] = [];
    let read = 0;
    for (const { name, dir, testDeps } of workspaces) {
      const src = path.join(ROOT, dir, "src");
      if (testDeps.length === 0 || !existsSync(src)) continue;
      for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f))) {
        read++;
        for (const m of readFileSync(path.join(src, file), "utf8").matchAll(/^(?:import (?:.* from )?|export .* from |\} from |.*\bimport\()["'](@freecorps\/[^"'/]+)/gm)) if (testDeps.includes(m[1]!)) wrong.push(`${name}: ${file} imports ${m[1]}`);
      }
    }
    expect(read).toBeGreaterThan(300);
    expect(wrong).toEqual([]);
  });

  test("runtime and CLI test edits run their own suites without rebuilding consumers", () => {
    const runtime = "packages/runtime/test/index-sender.test.ts";
    const cli = "packages/cli/test/deploy.test.ts";
    const r = detectChanges([runtime, "docs/PLAN.md"], workspaces);
    expect(r.types).toBe(true);
    expect(r.test_runtime).toBe(true);
    expect(r.test_cli).toBe(false);
    expect(r.pack).toBe(false);
    expect(r.tested).toEqual(["@freecorps/ember-runtime"]);
    expect(r.affected).toEqual([]);

    const both = detectChanges([runtime, cli], workspaces);
    expect(both.tested).toEqual(["@freecorps/ember-cli", "@freecorps/ember-runtime"]);
    expect(both.test_cli).toBe(true);
    expect(both.pack).toBe(false);
    expect(detectChanges([cli, "LICENSE"], workspaces).pack).toBe(true);
  });

  test("a test edit never narrows the checks for source, helpers, models or fixtures", () => {
    for (const file of [
      "packages/runtime/src/index-sender.ts",
      "packages/runtime/test/helpers.ts",
      "packages/runtime/test/directory-model/checker.ts",
      "packages/cli/test/fixtures/convex-app/example.test.ts",
    ]) {
      const original = detectChanges([file], workspaces);
      const mixed = detectChanges([file, "packages/runtime/test/index-sender.test.ts"], workspaces);
      for (const [gate, enabled] of Object.entries(original)) {
        if (enabled === true) expect(mixed, file).toHaveProperty(gate, true);
      }
      expect(mixed.tested, file).toEqual(expect.arrayContaining(original.tested));
    }
  });

  test("a package's tests, helpers and benchmarks run its own suite, and of others only the ones that read them", () => {
    const of = (file: string) => { const { all, types, pack, tested } = detectChanges([file], workspaces); return { all, types, pack, tested }; };
    // The examples whose suite builds the package with its helpers (`tsgo -b`).
    const builders = (name: string) => {
      const reach = new Set([name]);
      for (const n of reach) for (const w of workspaces) if ([...w.deps, ...w.testDeps].includes(n)) reach.add(w.name);
      return workspaces.filter((w) => w.buildsReferences && reach.has(w.name)).map((w) => w.name);
    };
    const packages = workspaces.filter((w) => w.dir.startsWith("packages/"));
    expect(packages.length).toBeGreaterThan(20);
    for (const { name, dir } of packages) {
      const alone = { all: false, types: true, pack: false, tested: [name] };
      for (const file of ["test/new.test.ts", "test/node/new.test.tsx", "bench/new.test.ts"]) expect(of(`${dir}/${file}`), `${dir}/${file}`).toEqual(alone);
      for (const file of ["test/fixtures/new.json", "bench/new.ts"]) expect(of(`${dir}/${file}`), `${dir}/${file}`).toEqual({ ...alone, tested: [...new Set([name, ...builders(name)])].sort() });
      // Its code is another matter.
      expect(of(`${dir}/src/new.ts`).tested, dir).toEqual(expect.arrayContaining([name, ...workspaces.filter((w) => w.deps.includes(name)).map((w) => w.name)]));
    }
    const readers = (file: string) => of(file).tested.filter((name) => !name.includes("example"));
    expect(readers("packages/runtime/test/cut-objects.ts")).toEqual(["@freecorps/ember-auth", "@freecorps/ember-client", "@freecorps/ember-offline", "@freecorps/ember-runtime"]);
    expect(readers("packages/server/test/fixtures.ts")).toEqual(["@freecorps/ember-cli", "@freecorps/ember-server"]);
    expect(readers("packages/agent/test/harness.ts")).toEqual(["@freecorps/ember-agent", "@freecorps/ember-cli"]);
    expect(readers("packages/server/test/token-vectors.ts")).toEqual(["@freecorps/ember-runtime", "@freecorps/ember-server"]);
  });

  test("what only the static checks read runs the job `types` and nothing else", () => {
    const files = ["knip.json", "skills/ember/SKILL.md", "skills/ember/references/data.md", "scripts/any-allowlist.json", "scripts/check.ts", "scripts/check-any.ts", "scripts/check-turn-guard.test.ts", "scripts/local-passes.ts", "scripts/ci-changes.test.ts"];
    const on = (r: object) => Object.entries(r).filter(([, v]) => v === true).map(([k]) => k);
    for (const file of files) expect(on(detectChanges([file], workspaces)), file).toEqual(["types"]);
    // With a change of a package: that one's jobs, as without them.
    const { reason: _r, ...alone } = detectChanges(["packages/values/src/index.ts"], workspaces);
    expect(detectChanges([...files, "packages/values/src/index.ts"], workspaces)).toMatchObject(alone);
    // Every file there that a workflow, or another job's script, runs is not one of them.
    const others = readdirSync(path.join(ROOT, "scripts")).filter((f) => !detectChanges([`scripts/${f}`], workspaces).all);
    const used = [...readdirSync(path.join(ROOT, ".github/workflows")).map((f) => `.github/workflows/${f}`), ...["build.ts", "verify-pack.ts", "run-rest-tests.mjs", "ci-changes.mjs", "ci-passes.mjs", "convex-corpus-ci.ts", "convex-corpus.ts", "release.ts"].map((f) => `scripts/${f}`)]
      .map((f) => readFileSync(path.join(ROOT, f), "utf8").replace(/^\s*(#|\/\/|\*|\/\*).*$|\s\/\/ .*$/gm, ""));
    expect(others.length).toBeGreaterThan(10);
    expect(others.filter((f) => used.some((text) => text.includes(f)))).toEqual([]);
  });

  test("docs and markdown-only PRs skip all heavy jobs", () => {
    const r = detectChanges(["docs/PLAN.md", "README.md", "examples/e2ee/README.md", "AGENTS.md", ".gitar/review/core-invariants.md", ".gitar/rules/pr-hygiene.md"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(false);
    expect(r.pack).toBe(false);
    expect(r.test_runtime).toBe(false);
    expect(r.test_cli).toBe(false);
    expect(r.test_auth).toBe(false);
    expect(r.test_auth_model).toBe(false);
    expect(r.test_auth_directory_model).toBe(false);
    expect(r.test_auth_models).toBe(false);
    expect(r.test_auth_commands_model).toBe(false);
    expect(r.test_e2ee).toBe(false);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_browser).toBe(false);
    expect(r.test_rest).toBe(false);
    expect(r.test_directory_model).toBe(false);
    expect(r.test_replicated_model).toBe(false);
    expect(r.test_gidx_model).toBe(false);
    expect(r.test_convex_corpus).toBe(false);
  });

  test("the replicated tables' model check runs on its own paths (#220)", () => {
    for (const files of [["packages/runtime/src/stubs.ts"], ["packages/server/src/limits.ts"], ["packages/runtime/src/directory.ts"], ["packages/runtime/test/replicated-publish.test.ts"]]) {
      expect(detectChanges(files, workspaces).test_replicated_model, files[0]).toBe(false);
    }
    for (const f of [
      "packages/runtime/test/replicated-model/model.ts",
      "packages/runtime/test/replicated-model/job.ts",
      "packages/runtime/package.json",
      "packages/runtime/src/replicated-publish.ts",
      "packages/runtime/src/replicated-pull.ts",
      "packages/runtime/src/replicated.ts",
      "packages/runtime/src/shard.ts",
      "packages/server/src/replica.ts",
    ]) {
      expect(detectChanges([f], workspaces).test_replicated_model, f).toBe(true);
    }
    expect(detectChanges([".github/workflows/ci.yml"], workspaces).test_replicated_model).toBe(true);
    expect(detectChanges(["docs/design/replicated-snapshots.md"], workspaces).test_replicated_model).toBe(false);
    expect(detectChanges(null, workspaces).test_replicated_model).toBe(true);
  });

  test("the global indexes' model check runs on its own paths (#248)", () => {
    for (const f of ["packages/runtime/test/gidx-model/job.ts", "packages/runtime/src/index-sender.ts", "packages/runtime/test/projection-model/model.ts", "packages/server/src/projection-rules.ts", "packages/server/src/projection-hop.ts", "packages/runtime/test/directory-model/checker.ts", "packages/runtime/package.json", "packages/server/src/gidx.ts", ".github/workflows/ci.yml"]) {
      expect(detectChanges([f], workspaces).test_gidx_model, f).toBe(true);
    }
    for (const f of ["packages/server/src/global-index.ts", "packages/server/src/projection.ts", "packages/runtime/test/directory-model/g.ts", "docs/design/routing.md"]) expect(detectChanges([f], workspaces).test_gidx_model, f).toBe(false);
  });

  test("the Convex corpus ratchet runs on its own paths (#246)", () => {
    for (const f of [
      "packages/cli/src/migrate/analyze.ts",
      "packages/cli/src/codegen/index.ts",
      "packages/cli/src/build.ts",
      "packages/cli/test/corpus/baselines.json",
      "packages/cli/test/corpus/manifest.json",
      "packages/cli/test/fixtures/convex-app/convex/notes.ts",
      "packages/server/src/index.ts",
      "packages/values/src/index.ts",
    ]) {
      expect(detectChanges([f], workspaces).test_convex_corpus, f).toBe(true);
    }
    for (const f of ["packages/cli/src/deploy/preflight.ts", "packages/cli/test/migrate-convex.test.ts", "packages/runtime/src/shard.ts", "docs/migrate-from-convex.md"]) {
      expect(detectChanges([f], workspaces).test_convex_corpus, f).toBe(false);
    }
    // scripts/convex-corpus*.ts and the workflow have no workspace owner: every job runs.
    expect(detectChanges(["scripts/convex-corpus.ts"], workspaces).test_convex_corpus).toBe(true);
    expect(detectChanges([".github/workflows/ci.yml"], workspaces).test_convex_corpus).toBe(true);
    expect(detectChanges(null, workspaces).test_convex_corpus).toBe(true);
    expect(detectChanges(["docs/PLAN.md"], workspaces).test_convex_corpus).toBe(false);
  });

  test("the Convex corpus ratchet runs on every packages/cli/src file the codemod and codegen import (#246)", () => {
    // Walks relative imports from packages/cli/src/{migrate,codegen}/ and build.ts: a file the codemod's output or
    // its --verify depends on must start the corpus job, or the ratchet cannot see a regression made there.
    const src = path.join(ROOT, "packages", "cli", "src");
    const start = [
      ...["migrate", "codegen"].flatMap((d) => readdirSync(path.join(src, d)).filter((f) => f.endsWith(".ts")).map((f) => path.join(src, d, f))),
      path.join(src, "build.ts"),
    ];
    const seen = importsOf(start, src);
    expect(seen.size).toBeGreaterThan(start.length);
    for (const file of seen) {
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      expect(detectChanges([rel], workspaces).test_convex_corpus, rel).toBe(true);
    }
  });

  test("the codemod's tests are a job of their own, for what they convert with and check against", () => {
    const run = (file: string) => { const { test_cli, test_codemod } = detectChanges([file], workspaces); return { test_cli, test_codemod }; };
    // Its tests alone; a helper or what the CLI has too, both; the rest of the CLI, and what only that uses, not the codemod's.
    expect(run("packages/cli/test/migrate-races.test.ts")).toEqual({ test_cli: false, test_codemod: true });
    for (const f of ["packages/cli/src/migrate/index.ts", "packages/cli/src/codegen/index.ts", "packages/cli/test/helpers.ts", "packages/cli/test/fixtures/convex-app/convex/notes.ts", "packages/server/src/schema.ts", "packages/convex-compat/src/react.ts", "packages/cli/vitest.config.ts", "packages/cli/package.json"]) expect(run(f), f).toEqual({ test_cli: true, test_codemod: true });
    for (const f of ["packages/cli/test/deploy.test.ts", "packages/cli/src/deploy/preflight.ts", "packages/runtime/src/shard.ts"]) expect(run(f), f).toEqual({ test_cli: true, test_codemod: false });
    expect(run("docs/PLAN.md")).toEqual({ test_cli: false, test_codemod: false });
    // But for three of its tests, which `test:cli` runs: the scripts leave out each other's, by the names that the paths do.
    const names = readdirSync(path.join(ROOT, "packages/cli/test")).filter((f) => /^migrate-.*\.test\.ts$/.test(f) && !run(`packages/cli/test/${f}`).test_codemod).map((f) => f.slice("migrate-".length, -".test.ts".length));
    expect(names.sort()).toEqual(["better-auth-closed", "client-app", "tests"]);
    for (const name of names) expect(run(`packages/cli/test/migrate-${name}.test.ts`), name).toEqual({ test_cli: true, test_codemod: false });
    expect(JSON.parse(readFileSync(path.join(ROOT, "packages/cli/package.json"), "utf8")).scripts).toMatchObject({
      "test:cli": `vitest run --exclude 'test/migrate-!(${names.join("|")}).test.ts'`,
      "test:codemod": `vitest run test/migrate- --exclude 'test/migrate-@(${names.join("|")}).test.ts'`,
    });
  });

  test("the codemod's tests run on every packages/cli/src file that they import", () => {
    const [src, dir] = ["src", "test"].map((d) => path.join(ROOT, "packages/cli", d)) as [string, string];
    const suites = readdirSync(dir).filter((f) => detectChanges([`packages/cli/test/${f}`], workspaces).test_codemod && f.endsWith(".test.ts"));
    const seen = importsOf(suites.map((f) => path.join(dir, f)), path.dirname(src));
    expect(seen.size).toBeGreaterThan(suites.length);
    for (const file of seen) {
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      expect(detectChanges([rel], workspaces).test_codemod, rel).toBe(true);
    }
  });

  test("the runtime suite runs on every packages/cli/src file that its test of the CLI's index commands loads", () => {
    const src = path.join(ROOT, "packages", "cli", "src");
    const suite = readFileSync(path.join(ROOT, "packages/runtime/test/index-build-walk.test.ts"), "utf8");
    const names = JSON.parse(/\[("[^\]]+")\]\.map\(\(m\) => import\(new URL\(`\.\.\/\.\.\/cli/.exec(suite)![0].replace(/\.map[\s\S]*/, "")) as string[];
    expect(names).toContain("index-commands");
    for (const file of importsOf(names.map((n) => path.join(src, `${n}.ts`)), src)) {
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      expect(detectChanges([rel], workspaces).test_runtime, rel).toBe(true);
    }
    expect(detectChanges(["packages/cli/src/migrate/index.ts"], workspaces).test_runtime).toBe(false);
  });

  test("a document or README that a suite reads runs that suite, and only a README the package too", () => {
    const tested = (file: string) => detectChanges([file], workspaces);
    expect(tested("docs/design/contracts.md")).toMatchObject({ test_auth: true, test_cli: false, pack: false });
    expect(tested("docs/migrate-from-convex.md")).toMatchObject({ test_codemod: true, types: true, test_cli: false, test_auth: false, pack: false });
    expect(tested("docs/spikes/node-actions/libraries.json").test_codemod).toBe(true);
    expect(tested("packages/convex-compat/README.md")).toMatchObject({ rest_packages: "@freecorps/ember-convex-compat", pack: true });
    expect(tested("examples/chat/web/src/main.tsx").rest_packages).toContain("@freecorps/eslint-plugin-ember");
  });

  test("the directory model check runs on its own paths, not on the runtime gate (#218, D-25)", () => {
    // What e.test.ts runs: the merge, and the server that it imports.
    for (const file of ["packages/runtime/src/directory-merge.ts", "packages/server/src/limits.ts", "packages/values/src/index.ts"]) expect(detectChanges([file], workspaces).test_directory_model, file).toBe(true);
    // Runtime code the models neither describe nor run: the runtime suites, not the model.
    for (const files of [["packages/runtime/src/stubs.ts"], ["packages/runtime/test/directory.test.ts"]]) {
      const r = detectChanges(files, workspaces);
      expect(r.test_runtime).toBe(true);
      expect(r.test_directory_model).toBe(false);
    }
    // The checker, a model, its config and scripts, and the protocol files the models describe.
    for (const f of [
      "packages/runtime/test/directory-model/checker.ts",
      "packages/runtime/test/directory-model/a1a.ts",
      "packages/runtime/vitest.model.config.ts",
      "packages/runtime/package.json",
      "packages/runtime/src/directory.ts",
      "packages/server/src/directory.ts",
      "packages/runtime/src/shard.ts",
      "packages/runtime/src/replicated.ts",
      "packages/runtime/src/directory-gate.ts",
      "packages/runtime/src/directory-report.ts",
      "packages/runtime/test/directory-model/a1b.ts",
      "packages/client/src/client.ts",
      "packages/client/src/multitab.ts",
    ]) {
      expect(detectChanges([f], workspaces).test_directory_model, f).toBe(true);
    }
    // The workflows are global files: everything runs. Docs run nothing.
    expect(detectChanges([".github/workflows/ci.yml"], workspaces).test_directory_model).toBe(true);
    expect(detectChanges([".github/workflows/model-check.yml"], workspaces).test_directory_model).toBe(true);
    expect(detectChanges(["docs/design/catalog.md"], workspaces).test_directory_model).toBe(false);
    expect(detectChanges(null, workspaces).test_directory_model).toBe(true);
  });

  test("the auth refresh and directory model checks run on their own paths (#217)", () => {
    for (const files of [["packages/server/src/limits.ts"], ["packages/auth/src/turnstile.ts"], ["packages/auth/test/flows.test.ts"]]) {
      const r = detectChanges(files, workspaces);
      expect(r.test_auth, files[0]).toBe(true);
      expect(r.test_auth_model, files[0]).toBe(false);
      expect(r.test_auth_directory_model, files[0]).toBe(false);
      expect(r.test_auth_models, files[0]).toBe(false);
    }
    for (const f of [
      "packages/auth/test/refresh-model/model.ts",
      "packages/auth/vitest.model.config.ts",
      "packages/auth/src/refresh/worker-path.ts",
      "packages/auth/src/settings.ts",
    ]) {
      const r = detectChanges([f], workspaces);
      expect(r.test_auth_model, f).toBe(true);
      expect(r.test_auth_models, f).toBe(true);
    }
    // Model R's no-move part runs with `test:model` (#217 c5a2).
    for (const f of ["packages/auth/test/move-model/model.ts", "packages/auth/src/shards/refs.ts"]) {
      const r = detectChanges([f], workspaces);
      expect(r.test_auth_model, f).toBe(true);
      expect(r.test_auth_models, f).toBe(true);
    }
    // The outbox lineage's model runs with `test:model` (#396).
    for (const f of ["packages/auth/test/lineage-model/model.ts", "packages/runtime/src/auth-inbox.ts", "packages/runtime/src/auth-outbox.ts", "packages/runtime/src/auth-sync-out.ts"]) {
      const r = detectChanges([f], workspaces);
      expect(r.test_auth_model, f).toBe(true);
      expect(r.test_auth_models, f).toBe(true);
    }
    for (const f of [
      "packages/auth/test/directory-model/reservation-model.ts",
      "packages/runtime/test/directory-model/checker.ts",
      "packages/auth/src/directory.ts",
      "packages/auth/src/adapter.ts",
    ]) {
      const r = detectChanges([f], workspaces);
      expect(r.test_auth_directory_model, f).toBe(true);
      expect(r.test_auth_models, f).toBe(true);
    }
    expect(detectChanges(["packages/auth/src/worker.ts"], workspaces)).toMatchObject({
      test_auth_model: true,
      test_auth_directory_model: true,
      test_auth_models: true,
    });
    expect(detectChanges(null, workspaces)).toMatchObject({
      test_auth_model: true,
      test_auth_directory_model: true,
      test_auth_models: true,
    });
  });

  test("the auth commands model check runs on its own paths, in its own job (#235)", () => {
    for (const f of [
      "packages/auth/test/commands-model/sessions.ts",
      "packages/auth/test/commands-model/checker.ts",
      "packages/auth/test/commands-model/commands-redirect.test.ts",
      "packages/auth/vitest.commands-model.config.ts",
      "packages/auth/package.json",
    ]) {
      expect(detectChanges([f], workspaces).test_auth_commands_model, f).toBe(true);
    }
    // Its own job: the auth models job does not run for it, and it does not run for the other models.
    for (const f of ["packages/auth/test/commands-model/sessions.ts", "packages/auth/vitest.commands-model.config.ts"]) {
      const r = detectChanges([f], workspaces);
      expect(r.test_auth_model, f).toBe(false);
      expect(r.test_auth_models, f).toBe(false);
    }
    for (const f of [
      "packages/auth/test/refresh-model/model.ts",
      "packages/auth/test/lineage-model/model.ts",
      "packages/auth/test/directory-model/reservation-model.ts",
      "packages/auth/vitest.model.config.ts",
      "packages/auth/src/worker.ts",
      "packages/auth/test/flows.test.ts",
      "packages/runtime/src/auth-outbox.ts",
    ]) {
      expect(detectChanges([f], workspaces).test_auth_commands_model, f).toBe(false);
    }
    expect(detectChanges(["docs/design/auth-commands.md"], workspaces).test_auth_commands_model).toBe(false);
    expect(detectChanges([".github/workflows/ci.yml"], workspaces).test_auth_commands_model).toBe(true);
    expect(detectChanges(null, workspaces).test_auth_commands_model).toBe(true);
  });

  test("LICENSE or publishable package README changes trigger pack only", () => {
    for (const file of ["LICENSE", "packages/e2ee/README.md"]) {
      const r = detectChanges([file], workspaces);
      expect(r.all).toBe(false);
      expect(r.pack).toBe(true);
      expect(r.types).toBe(false);
      expect(r.test_runtime).toBe(false);
      expect(r.test_e2ee).toBe(false);
      expect(r.test_rest).toBe(false);
    }
  });

  test("a leaf component change runs types, pack, that package in rest, and cli (reads its schema)", () => {
    const r = detectChanges(["packages/flags/src/index.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_runtime).toBe(false);
    expect(r.test_cli).toBe(true);
    expect(r.affected).not.toContain("@freecorps/ember-cli");
    expect(r.test_auth).toBe(false);
    expect(r.test_auth_model).toBe(false);
    expect(r.test_auth_directory_model).toBe(false);
    expect(r.test_auth_models).toBe(false);
    expect(r.test_e2ee).toBe(false);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_browser).toBe(false);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("@freecorps/ember-flags");
  });

  test("an e2ee change triggers e2ee, browser (e2ee browser tests), e2ee example, cli (dynamic load), and pack", () => {
    const r = detectChanges(["packages/e2ee/src/keys.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_e2ee).toBe(true);
    expect(r.test_e2ee_example).toBe(true);
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages).toContain("@freecorps/ember-e2ee");
    expect(r.test_cli).toBe(true);
    expect(r.test_runtime).toBe(false);
    expect(r.test_auth).toBe(false);
  });

  test("a change of the auth package runs the TanStack Start example, in the browser job and nowhere else", () => {
    const r = detectChanges(["packages/auth/src/react-start.ts"], workspaces);
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages.split(" ")).toContain("@freecorps/ember-example-tanstack-start");
    expect(r.rest_packages.split(" ")).not.toContain("@freecorps/ember-example-tanstack-start");
  });

  test("an apps/dashboard change triggers browser, cli (bundles dashboard), pack, and files-auth-jobs", () => {
    const r = detectChanges(["apps/dashboard/src/worker.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages.split(" ")).toContain("@freecorps/ember-dashboard");
    expect(r.test_cli).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toContain("@freecorps/ember-example-files-auth-jobs");
    expect(r.test_runtime).toBe(false);
    expect(r.test_auth).toBe(false);
  });

  test("a cli-only change runs the e2ee suite (its migration tests run the CLI's deploy guard)", () => {
    const r = detectChanges(["packages/cli/src/deploy/ai.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.test_cli).toBe(true);
    expect(r.test_e2ee).toBe(true);
    expect(r.affected).not.toContain("@freecorps/ember-e2ee");
    expect(r.test_runtime).toBe(false);
  });

  test("a server-only change runs the dashboard suite (its tests import packages/server/src/limits.ts)", () => {
    const r = detectChanges(["packages/server/src/limits.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.tested).toContain("@freecorps/ember-dashboard");
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages.split(" ")).toContain("@freecorps/ember-dashboard");
  });

  test("an example-only change runs cli (reads its schema) but skips pack and unrelated packages", () => {
    const r = detectChanges(["examples/chat/ember/messages.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(false);
    expect(r.test_rest).toBe(true);
    // (The ESLint plugin's tests lint the examples.)
    expect(r.rest_packages).toBe("@freecorps/ember-example-chat @freecorps/eslint-plugin-ember");
    expect(r.test_cli).toBe(true);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_runtime).toBe(false);
    expect(r.test_e2ee).toBe(false);
  });

  test("root / workflow / script files fail open and run everything", () => {
    for (const file of ["package.json", "bun.lock", "packages/expo-updates/tsconfig.json", "packages/auth/test/move-model/tsconfig.json", "vitest.shared.mjs", "vitest.workerd-setup.mjs", ".github/workflows/ci.yml", "scripts/build.ts"]) {
      const r = detectChanges([file], workspaces);
      expect(r.all).toBe(true);
      expect(r.types).toBe(true);
      expect(r.pack).toBe(true);
      expect(r.test_runtime).toBe(true);
      expect(r.test_e2ee).toBe(true);
      expect(r.rest_packages).toBe("");
    }
  });

  test("null file list (push to main / workflow_call / unresolved diff) fails open", () => {
    const r = detectChanges(null, workspaces);
    expect(r.all).toBe(true);
    expect(r.test_runtime).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("");
  });

  test("a file under a deleted workspace manifest fails open", () => {
    const withoutFlags = workspaces.filter((w) => w.name !== "@freecorps/ember-flags");
    const r = detectChanges(["packages/flags/package.json", "packages/flags/src/index.ts"], withoutFlags);
    expect(r.all).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("");
  });
});

describe("shardWorkspaces", () => {
  test("partitions every workspace cleanly across 2 shards with no duplicates or drops", () => {
    const testable = workspaces.filter((w) => w.hasTest);
    const s1 = shardWorkspaces(testable, 1, 2).map((w) => w.name);
    const s2 = shardWorkspaces(testable, 2, 2).map((w) => w.name);
    expect(s1.length).toBeGreaterThan(0);
    expect(s2.length).toBeGreaterThan(0);
    expect(new Set([...s1, ...s2]).size).toBe(testable.length);
    expect(s1.length + s2.length).toBe(testable.length);
  });
});

describe("cross-workspace path imports", () => {
  const TESTS_OF = /^packages\/[^/]+\/(test|bench)(\/|$)/;

  // A workspace that imports another's files by relative path (not through package.json) must still be tested when
  // that workspace changes: through a declared dependency, EXTRA_DEPS or TEST_READS. Template-literal paths
  // (e.g. `../../${pkg}/src/component.ts`) are not resolved here; list those in TEST_READS by hand.
  test("every static relative import into another workspace is covered by the selector", () => {
    const byDir = [...workspaces].sort((a, b) => b.dir.length - a.dir.length);
    const ownerOf = (rel: string) => byDir.find((w) => rel === w.dir || rel.startsWith(`${w.dir}/`));
    const skip = new Set(["node_modules", "dist", "_generated", ".wrangler"]);
    const walk = function* (dir: string): Generator<string> {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* walk(p);
        else if (/\.(ts|tsx|mts|mjs|js|cjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) yield p;
      }
    };
    const missing: string[] = [];
    for (const w of workspaces) {
      for (const file of walk(path.join(ROOT, w.dir))) {
        const text = readFileSync(file, "utf8");
        // And what a suite names from packages/ on (`load("agent/test/harness.ts")`), from the root on, or in parts
        // (`join(ROOT, "packages", "server", "test")`). Comments name files from the root on too, and read none.
        const code = text.replace(/^\s*(?:\/\/|\/?\*).*$|\s\/\/ .*$/gm, "");
        const named = [
          ...[...text.matchAll(/["'`]([\w-]+\/(?:test|bench)\/[^"'`\s$]+)["'`]/g)].map((m) => `packages/${m[1]}`),
          ...[...code.matchAll(/["'`](packages\/[\w-]+\/(?:test|bench)(?:\/[^"'`\s$]*)?)["'`]/g)].map((m) => m[1]!),
          ...[...code.matchAll(/["'`]packages["'`]((?:\s*,\s*["'`][\w./-]+["'`])+)/g)].map((m) => ["packages", ...m[1]!.matchAll(/[\w./-]+/g)].join("/")),
        ].filter((rel) => TESTS_OF.test(rel) && existsSync(path.join(ROOT, rel)));
        const relative = [...text.matchAll(/["'`]((?:\.\.\/)+[^"'`\s$]+)["'`]/g)].map((m) => path.relative(ROOT, path.resolve(path.dirname(file), m[1]!)).replaceAll("\\", "/"));
        for (const rel of [...relative, ...named]) {
          const target = rel.startsWith("..") ? undefined : ownerOf(rel);
          if (!target || target.name === w.name) continue;
          // Check the imported path itself: a test entry point can have narrower coverage than src.
          const input = rel.replace(/\.test(?:\.js)?$/, ".test.ts");
          // A helper in another package's test/ comes with what it imports itself, which runs nobody else either.
          const helper = path.join(ROOT, input.endsWith(".ts") ? input : `${input}.ts`);
          const inTests = TESTS_OF.test(input);
          // Of a directory there, any file may be the one that is read.
          const directory = inTests && statSync(path.join(ROOT, input), { throwIfNoEntry: false })?.isDirectory();
          const all = directory
            ? readdirSync(path.join(ROOT, input), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(ROOT, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))
            : inTests && existsSync(helper) ? [...importsOf([helper], ROOT)].map((f) => path.relative(ROOT, f).replaceAll("\\", "/")) : [input];
          for (const each of all) {
            if (!detectChanges([each], workspaces).tested.includes(w.name)) missing.push(`${path.relative(ROOT, file)} imports ${each} (${target.name}) but is not tested when it changes`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("the projects that several rest workspaces build with tsgo -b are found, to be built once before them", () => {
    const of = (...names: string[]) => sharedReferences(workspaces.filter((w) => names.includes(w.name)));
    const refs = of("@freecorps/ember-example-chat", "@freecorps/ember-example-todo", "@freecorps/ember-values");
    expect(refs).toEqual(["packages/client", "packages/offline", "packages/runtime", "packages/server"]);
    // One of them alone has nobody to run into.
    expect(of("@freecorps/ember-example-chat", "@freecorps/ember-values")).toEqual([]);
  });
});
