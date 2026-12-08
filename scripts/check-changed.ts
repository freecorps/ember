// Runs CI's affected checks locally for the current branch (against origin/main or a given ref),
// sharing the exact workspace dependency graph with `.github/workflows/ci.yml` (`scripts/ci-changes.mjs`).
//
//   bun run check:changed [base-ref]
import { execFileSync, spawnSync } from "node:child_process";
import { detectChanges, readWorkspaces, ROOT } from "./ci-changes.mjs";

const baseRef = process.argv[2] ?? "origin/main";

function gitChangedFiles(ref: string): string[] | null {
  try {
    const mergeBase = execFileSync("git", ["merge-base", ref, "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const committed = execFileSync("git", ["diff", "--name-only", "--no-renames", mergeBase], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return [...new Set([...committed.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean))];
  } catch {
    return null;
  }
}

function runStep(label: string, cmd: string, args: string[]): { label: string; ok: boolean; seconds: number } {
  console.log(`\n==> ${label}`);
  const t = performance.now();
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  return { label, ok: r.status === 0, seconds: (performance.now() - t) / 1000 };
}

const files = gitChangedFiles(baseRef);
const workspaces = readWorkspaces();
const byName = new Map(workspaces.map((w) => [w.name, w]));
const plan = detectChanges(files, workspaces);

console.log(`check:changed (vs ${baseRef}): ${plan.reason}`);
if (!plan.types && !plan.pack && plan.tested.length === 0) {
  console.log("Nothing to run — only inert/doc files changed.");
  process.exit(0);
}

const results: Array<{ label: string; ok: boolean; seconds: number }> = [];

if (plan.types) {
  results.push(runStep("typecheck", "bun", ["run", "typecheck"]));
  results.push(runStep("lint:any", "bun", ["run", "lint:any"]));
  results.push(runStep("lint:singletons", "bun", ["run", "lint:singletons"]));
  results.push(runStep("knip", "bun", ["run", "knip"]));
  results.push(runStep("test:scripts", "bun", ["run", "test:scripts"]));
  if (plan.all || plan.affected.includes("@freecorps/ember-dashboard")) {
    results.push(runStep("typecheck (apps/dashboard)", "bun", ["run", "--cwd", "apps/dashboard", "typecheck"]));
  }
  if (plan.all || plan.affected.includes("@freecorps/ember-example-expo")) {
    results.push(runStep("typecheck (apps/example-expo)", "bun", ["run", "--cwd", "apps/example-expo", "typecheck"]));
  }
}

if (plan.pack) {
  // CI's `pack` job: build every package, then check the publishable tarballs (LICENSE, README, exports, types).
  const build = runStep("build", "bun", ["run", "build"]);
  results.push(build);
  if (build.ok) results.push(runStep("verify:pack", "bun", ["run", "verify:pack"]));
}

if (plan.all) {
  results.push(runStep("all workspace tests", "bun", ["run", "test"]));
} else {
  const testable = plan.tested.map((name) => byName.get(name)!).filter((w) => w?.hasTest);
  for (const ws of testable) {
    results.push(runStep(`test (${ws.name})`, "bun", ["run", "--cwd", ws.dir, "test"]));
  }
}

// The shard catalog's model check runs on its own paths (CI's `test (directory-model, <job>)` rows, here in one process), never in `bun run test`.
if (plan.test_directory_model) {
  results.push(runStep("test:model (@freecorps/ember-runtime, directory model)", "bun", ["run", "--cwd", "packages/runtime", "test:model"]));
}

// The replicated tables' model check runs on its own paths too (CI's `test (replicated-model, <job>)` rows, here every job in one process).
if (plan.test_replicated_model) {
  results.push(runStep("test:model:replicated (@freecorps/ember-runtime, replicated tables' model)", "bun", ["run", "--cwd", "packages/runtime", "test:model:replicated", "all"]));
}

// The auth refresh model check (CI's `test (auth model)` row) runs with the auth package's suites, never in `bun run test`.
if (plan.test_auth) {
  results.push(runStep("test:model (@freecorps/ember-auth, refresh model)", "bun", ["run", "--cwd", "packages/auth", "test:model"]));
}

console.log("\ncheck:changed summary:");
for (const r of results) {
  console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${r.seconds.toFixed(1).padStart(5)}s  ${r.label}`);
}

const failed = results.filter((r) => !r.ok);
if (failed.length > 0) process.exit(1);
