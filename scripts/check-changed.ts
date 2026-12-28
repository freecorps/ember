// Runs CI's affected checks locally for the current branch (against origin/main or a given ref),
// sharing the exact workspace dependency graph with `.github/workflows/ci.yml` (`scripts/ci-changes.mjs`)
// and the parallel CPU-aware scheduler with `scripts/check.ts`.
//
//   bun run check:changed [base-ref] [--fresh]
//
// What already passed with the same files on this machine is not repeated (local-passes.ts); `--fresh` runs it all.
import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { buildTestTasks, OWN_PATH_TASKS, printSummary, runScheduled, staticCheckTasks, type CheckTask, type TaskResult, type WorkspaceInfo } from "./check.ts";
import { detectChanges, readWorkspaces, ROOT } from "./ci-changes.mjs";
import { localPasses } from "./local-passes.ts";

const baseRef = process.argv.slice(2).find((arg) => arg !== "--fresh") ?? "origin/main";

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
const passes = localPasses({ fresh: process.argv.includes("--fresh") });
const allResults: TaskResult[] = [];

if (plan.types) {
  console.log("==> Static checks");
  const statics = staticCheckTasks({
    dashboard: plan.all || plan.tested.includes("@freecorps/ember-dashboard"),
    expo: plan.all || plan.tested.includes("@freecorps/ember-example-expo"),
  });
  const res = await runScheduled(statics, { maxSlots: Math.min(statics.length, availableParallelism()), passes });
  allResults.push(...res);
  if (res.some((r) => !r.ok)) {
    printSummary("check:changed summary", allResults, (performance.now() - wall0) / 1000);
    process.exit(1);
  }
}

if (plan.pack) {
  console.log("\n==> Build and verify:pack");
  allResults.push(...(await runScheduled([{ label: "verify:pack", cmd: "bun", args: ["run", "verify:pack"], weight: 40, unit: "pack" }], { maxSlots: 1, passes })));
}

const testNames = plan.all ? workspaces.filter((w) => w.hasTest).map((w) => w.name) : plan.tested;
const testTasks: CheckTask[] = [...buildTestTasks(testNames, workspaces)];

// (A change of the auth package runs all of its models here.)
testTasks.push(...OWN_PATH_TASKS.filter(({ unit }) => plan[unit as keyof typeof plan] || (plan.test_auth && unit.startsWith("test_auth_"))));

if (testTasks.length > 0) {
  console.log(`\n==> Tests and model checks (${testTasks.length} tasks)`);
  allResults.push(...(await runScheduled(testTasks, { passes })));
}

const ok = printSummary("check:changed summary", allResults, (performance.now() - wall0) / 1000);
if (!ok) process.exit(1);
