// Runs CI's affected checks locally for the current branch (against origin/main or a given ref),
// sharing the exact workspace dependency graph with `.github/workflows/ci.yml` (`scripts/ci-changes.mjs`)
// and the parallel CPU-aware scheduler with `scripts/check.ts`.
//
//   bun run check:changed [base-ref]
import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { buildTestTasks, printSummary, runScheduled, staticCheckTasks, type CheckTask, type TaskResult, type WorkspaceInfo } from "./check.ts";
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

const files = gitChangedFiles(baseRef);
const workspaces: WorkspaceInfo[] = readWorkspaces();
const plan = detectChanges(files, workspaces);

console.log(`check:changed (vs ${baseRef}): ${plan.reason}`);
if (!plan.types && !plan.pack && plan.tested.length === 0) {
  console.log("Nothing to run — only inert/doc files changed.");
  process.exit(0);
}

const wall0 = performance.now();
const allResults: TaskResult[] = [];

if (plan.types) {
  console.log("==> Static checks");
  const statics = staticCheckTasks({
    dashboard: plan.all || plan.affected.includes("@freecorps/ember-dashboard"),
    expo: plan.all || plan.affected.includes("@freecorps/ember-example-expo"),
  });
  const res = await runScheduled(statics, { maxSlots: Math.min(statics.length, availableParallelism()) });
  allResults.push(...res);
  if (res.some((r) => !r.ok)) {
    printSummary("check:changed summary", allResults, (performance.now() - wall0) / 1000);
    process.exit(1);
  }
}

if (plan.pack) {
  console.log("\n==> Build and verify:pack");
  const buildRes = await runScheduled([{ label: "build", cmd: "bun", args: ["run", "build"], weight: 10 }], { maxSlots: 1 });
  allResults.push(...buildRes);
  if (buildRes[0]?.ok) {
    const packRes = await runScheduled([{ label: "verify:pack", cmd: "bun", args: ["run", "verify:pack", "--no-build"], weight: 30 }], { maxSlots: 1 });
    allResults.push(...packRes);
  }
}

const testNames = plan.all ? workspaces.filter((w) => w.hasTest).map((w) => w.name) : plan.tested;
const testTasks: CheckTask[] = [...buildTestTasks(testNames, workspaces)];

if (plan.test_directory_model) {
  testTasks.push({ label: "test:model (@freecorps/ember-runtime, directory model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:job", "all"], weight: 15, slots: 2 });
}
if (plan.test_replicated_model) {
  testTasks.push({ label: "test:model:replicated (@freecorps/ember-runtime, replicated model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:replicated", "all"], weight: 15, slots: 2 });
}
if (plan.test_gidx_model) {
  testTasks.push({ label: "test:model:gidx (@freecorps/ember-runtime, global index model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:gidx"], weight: 15, slots: 2 });
  // In parts, as in CI: each is held under 2 minutes.
  for (const part of ["1/2", "2/2"]) testTasks.push({ label: `test:model:projections ${part} (@freecorps/ember-runtime, projection model)`, cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:projections", part], weight: 5, slots: 1 });
}
if (plan.test_auth || plan.test_auth_model) {
  testTasks.push({ label: "test:model (@freecorps/ember-auth, refresh model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model"], weight: 12, slots: 2 });
}
if (plan.test_auth || plan.test_auth_commands_model) {
  testTasks.push({ label: "test:model:commands (@freecorps/ember-auth, commands model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model:commands"], weight: 15, slots: 2 });
}
if (plan.test_auth || plan.test_auth_directory_model) {
  testTasks.push({ label: "test:model:directory (@freecorps/ember-auth, directory model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model:directory", "ci"], weight: 18, slots: 2 });
}

if (testTasks.length > 0) {
  console.log(`\n==> Tests and model checks (${testTasks.length} tasks)`);
  allResults.push(...(await runScheduled(testTasks)));
}

const ok = printSummary("check:changed summary", allResults, (performance.now() - wall0) / 1000);
if (!ok) process.exit(1);
