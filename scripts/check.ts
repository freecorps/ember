// Fast, CPU-aware local monorepo check (`bun run check`).
//
// Phase 1 runs static checks (typecheck, lint:any, lint:singletons, lint:turn-guard, lint:test-waits, lint:stored-keys, knip, test:scripts) in parallel.
// Phase 2 runs every workspace test suite and model check with longest-processing-time-first (LPT) scheduling,
// splitting the heaviest dedicated packages into balanced shards and capping concurrent workerd/CPU-heavy
// processes so all local cores stay busy without Miniflare timeout storms (#330).
//
// What already passed with the same files on this machine is not repeated (local-passes.ts); `--fresh` runs it all.
//
// Env knobs:
//   EMBER_CHECK_CONCURRENCY — total parallel slot budget (default: one per 2 cpus and per 4 GiB of memory, from 2 to 12)
//   EMBER_CHECK_WORKERD     — of those, how many workerd suites may take at once (default: three of four)
//   EMBER_CHECK_PASSES      — where the passes are (default: ~/.cache/ember-checks)
import { spawn } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import { BROWSER_PACKAGES, DEDICATED_TEST_PACKAGES, readWorkspaces, ROOT } from "./ci-changes.mjs";
import { localPasses } from "./local-passes.ts";

export interface WorkspaceInfo {
  name: string;
  dir: string;
  publishable: boolean;
  hasTest: boolean;
  deps: string[];
  testDeps: string[];
  buildsReferences: boolean;
}

export interface CheckTask {
  label: string;
  cmd: string;
  args: string[];
  /** Estimated seconds used for LPT scheduling (longest tasks start first): a whole run of 2026-12-25 on a desktop with 16 threads, 8 slots. */
  weight: number;
  /** Parallel slot cost (2 for multi-core suites/model pools, 1 for single-core suites). */
  slots?: number;
  /** True for Miniflare/workerd suites, whose slots share an additional workerd cap. */
  workerd?: boolean;
  /** The part of CI (`unitsOf` in ci-passes.mjs) whose files decide its result. Without one, every file does. */
  unit?: string;
}

/** What has passed before (local-passes.ts). */
export interface Passes {
  has(task: CheckTask): boolean;
  done(task: CheckTask, ok: boolean): void;
}

export interface TaskResult {
  label: string;
  ok: boolean;
  /** Not run: it had passed. */
  reused?: boolean;
  seconds: number;
  output: string;
}

const WORKSPACE_WEIGHTS: Record<string, { weight: number; workerd?: boolean; slots?: number }> = {
  "@freecorps/ember-expo-updates": { weight: 57, workerd: true },
  "@freecorps/ember-example-files-auth-jobs": { weight: 93, slots: 2, workerd: true },
  "@freecorps/ember-example-e2ee": { weight: 59, workerd: true },
  "@freecorps/ember-example-tanstack-start": { weight: 40, workerd: true },
  "@freecorps/ember-offline": { weight: 25, workerd: true },
  "@freecorps/ember-dashboard": { weight: 25, workerd: true },
  "@freecorps/ember-client": { weight: 40 },
  "@freecorps/ember-server": { weight: 30 },
  "@freecorps/ember-agent": { weight: 41, workerd: true },
  "@freecorps/ember-sentry": { weight: 12, workerd: true },
  "@freecorps/ember-bench-megatenant": { weight: 37 },
  "@freecorps/ember-simulation": { weight: 8 },
  "@freecorps/ember-example-todo": { weight: 12, workerd: true },
  "@freecorps/ember-testing": { weight: 10, workerd: true },
  "@freecorps/ember-example-chat": { weight: 8, workerd: true },
  "@freecorps/ember-email": { weight: 8, workerd: true },
  "@freecorps/ember-push": { weight: 7, workerd: true },
  "@freecorps/ember-workpool": { weight: 7, workerd: true },
  "@freecorps/ember-webhooks": { weight: 7, workerd: true },
  "@freecorps/ember-presence": { weight: 6, workerd: true },
  "@freecorps/ember-flags": { weight: 6, workerd: true },
  "@freecorps/ember-example-email-lite": { weight: 6, workerd: true },
  "@freecorps/ember-example-webhooks": { weight: 6 },
  "@freecorps/ember-audit": { weight: 24, workerd: true },
  "@freecorps/ember-analytics": { weight: 5, workerd: true },
  "@freecorps/ember-xlsx": { weight: 45, workerd: true },
};

function spawnTask(task: CheckTask): Promise<TaskResult> {
  return new Promise((resolvePromise) => {
    const start = performance.now();
    const child = spawn(task.cmd, task.args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let output = "";
    let settled = false;
    const finish = (ok: boolean, extra = "") => {
      if (settled) return;
      settled = true;
      resolvePromise({
        label: task.label,
        ok,
        seconds: (performance.now() - start) / 1000,
        output: extra ? `${output}${extra}` : output,
      });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (err) => finish(false, `\n${String(err)}\n`));
    child.on("close", (code) => finish(code === 0));
  });
}

/** Slots of a machine: a modest laptop (8 cpus, 16 GiB) gets 4, a desktop with 16 and 32 GiB 8. */
export function defaultSlots(cpus = availableParallelism(), memory = totalmem()): number {
  return Math.max(2, Math.min(12, Math.floor(cpus / 2), Math.round(memory / 2 ** 30 / 4)));
}

/** Runs `tasks` in LPT order under bounded slot and workerd concurrency limits. */
export async function runScheduled(
  tasks: CheckTask[],
  opts?: { maxSlots?: number; maxWorkerd?: number; passes?: Passes },
): Promise<TaskResult[]> {
  if (tasks.length === 0) return [];
  const maxSlots = Math.max(1, opts?.maxSlots ?? (Number(process.env.EMBER_CHECK_CONCURRENCY) || defaultSlots()));
  const maxWorkerd = Math.max(1, opts?.maxWorkerd ?? (Number(process.env.EMBER_CHECK_WORKERD) || Math.ceil(maxSlots * 0.75)));

  const before = tasks.filter((t) => opts?.passes?.has(t));
  const results: TaskResult[] = before.map((t) => ({ label: t.label, ok: true, reused: true, seconds: 0, output: "" }));
  if (before.length > 0) console.log(`${before.length} of ${tasks.length} already passed with the same files (--fresh runs them again)`);
  const queue = tasks.filter((t) => !before.includes(t)).sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label));
  let usedSlots = 0;
  let usedWorkerd = 0;
  const active = new Set<Promise<void>>();

  const pickNext = (): number => {
    for (let i = 0; i < queue.length; i++) {
      const t = queue[i]!;
      const cost = Math.min(t.slots ?? 1, maxSlots);
      if (usedSlots + cost > maxSlots) continue;
      if (t.workerd && usedWorkerd + Math.min(cost, maxWorkerd) > maxWorkerd) continue;
      return i;
    }
    return -1;
  };

  while (queue.length > 0 || active.size > 0) {
    let idx: number;
    while ((idx = pickNext()) !== -1) {
      const task = queue.splice(idx, 1)[0]!;
      const cost = Math.min(task.slots ?? 1, maxSlots);
      usedSlots += cost;
      const workerd = task.workerd ? Math.min(cost, maxWorkerd) : 0;
      usedWorkerd += workerd;
      const p = spawnTask(task)
        .then((res) => {
          results.push(res);
          opts?.passes?.done(task, res.ok);
          const tag = res.ok ? "PASS" : "FAIL";
          console.log(`[${tag}] ${res.seconds.toFixed(1).padStart(5)}s  ${res.label}`);
          if (!res.ok) {
            process.stdout.write(res.output);
            if (!res.output.endsWith("\n")) process.stdout.write("\n");
          }
        })
        .finally(() => {
          usedSlots -= cost;
          usedWorkerd -= workerd;
          active.delete(p);
        });
      active.add(p);
    }
    if (active.size > 0) await Promise.race(active);
  }
  return results;
}

/** The part of CI that runs the suite of a workspace. */
const UNITS: Record<string, string> = {
  "@freecorps/ember-bench-megatenant": "test_rest:@freecorps/ember-bench-megatenant",
  "@freecorps/ember-runtime": "test_runtime",
  "@freecorps/ember-cli": "test_cli",
  "@freecorps/ember-auth": "test_auth",
  "@freecorps/ember-e2ee": "test_e2ee",
  "@freecorps/ember-example-e2ee": "test_e2ee_example",
  "@freecorps/ember-simulation": "test_simulation",
};
const unitOf = (name: string) => UNITS[name] ?? `${BROWSER_PACKAGES.includes(name) ? "test_browser" : "test_rest"}:${name}`;

/** Builds balanced test tasks for a set of workspace names (splitting heavy dedicated packages into shards). */
export function buildTestTasks(workspaceNames: string[], workspaces: WorkspaceInfo[] = readWorkspaces()): CheckTask[] {
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const tasks: CheckTask[] = [];
  for (const name of workspaceNames) {
    const ws = byName.get(name);
    if (!ws?.hasTest) continue;
    const unit = unitOf(name);
    if (name === "@freecorps/ember-runtime") {
      // Two files at a time in each (its vitest.config.ts), so two slots.
      for (const shard of ["1/4", "2/4", "3/4", "4/4"]) tasks.push({ label: `test (@freecorps/ember-runtime ${shard})`, cmd: "bun", args: ["run", "--cwd", ws.dir, "test:workerd", `--shard=${shard}`], weight: 330, unit, slots: 2, workerd: true });
    } else if (name === "@freecorps/ember-cli") {
      tasks.push({ label: "test (@freecorps/ember-cli)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:cli"], weight: 260, unit, slots: 2 });
    } else if (name === "@freecorps/ember-auth") {
      tasks.push(
        { label: "test (@freecorps/ember-auth auth)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:auth"], weight: 100, unit, slots: 2, workerd: true },
        { label: "test (@freecorps/ember-auth plugins)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:plugins"], weight: 95, unit, slots: 2, workerd: true },
        { label: "test (@freecorps/ember-auth node)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:node"], weight: 90, unit, slots: 2 },
        { label: "test (@freecorps/ember-auth repo)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:repo"], weight: 5, unit: "types" },
      );
    } else if (name === "@freecorps/ember-e2ee") {
      tasks.push(
        { label: "test (@freecorps/ember-e2ee node)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:node"], weight: 50, unit, slots: 2 },
        { label: "test (@freecorps/ember-e2ee workerd)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:workerd"], weight: 40, unit, workerd: true },
        { label: "test (@freecorps/ember-e2ee app)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:app"], weight: 55, unit, workerd: true },
        { label: "test (@freecorps/ember-e2ee migrations)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:migrations"], weight: 45, unit, workerd: true },
        { label: "test (@freecorps/ember-e2ee browser)", cmd: "bun", args: ["run", "--cwd", ws.dir, "test:browser"], weight: 15, unit: `test_browser:${name}` },
      );
    } else {
      if (name === "@freecorps/ember-bench-megatenant") {
        tasks.push({ label: `test (${name} browser)`, cmd: "bun", args: ["run", "--cwd", ws.dir, "test:browser"],
          weight: 8, unit: `test_browser:${name}`, workerd: true });
      }
      const meta = WORKSPACE_WEIGHTS[name] ?? { weight: DEDICATED_TEST_PACKAGES.has(name) ? 30 : 8 };
      tasks.push({
        label: `test (${name})`,
        cmd: "bun",
        args: ["run", "--cwd", ws.dir, "test"],
        weight: meta.weight,
        unit,
        slots: meta.slots,
        workerd: meta.workerd,
      });
    }
  }
  return tasks;
}

/** What runs on its own files and not with its workspace's suite (ci-changes.mjs): the model checks, and the codemod's tests. */
export const OWN_PATH_TASKS: Array<CheckTask & { unit: string }> = [
  { label: "test:model (@freecorps/ember-runtime, directory model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:job", "all"], weight: 60, unit: "test_directory_model", slots: 2 },
  { label: "test:model:replicated (@freecorps/ember-runtime, replicated model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:replicated", "all"], weight: 15, unit: "test_replicated_model", slots: 2 },
  { label: "test:model:gidx (@freecorps/ember-runtime, global index model)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:gidx"], weight: 50, unit: "test_gidx_model", slots: 2 },
  // (It runs the runtime's own sender, so it goes with the runtime's suite.)
  { label: "test:model:gidx-sender (@freecorps/ember-runtime, global index sender)", cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:gidx-sender"], weight: 10, unit: "test_runtime" },
  // In parts, as in CI: each is held under 2 minutes.
  ...["1/2", "2/2"].map((part) => ({ label: `test:model:projections ${part} (@freecorps/ember-runtime, projection model)`, cmd: "bun", args: ["run", "--cwd", "packages/runtime", "test:model:projections", part], weight: 75, unit: "test_gidx_model", slots: 1 })),
  { label: "test:model (@freecorps/ember-auth, refresh model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model"], weight: 115, unit: "test_auth_model", slots: 2 },
  { label: "test:model:directory (@freecorps/ember-auth, directory model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model:directory", "ci"], weight: 36, unit: "test_auth_directory_model", slots: 2 },
  { label: "test:model:commands (@freecorps/ember-auth, commands model)", cmd: "bun", args: ["run", "--cwd", "packages/auth", "test:model:commands"], weight: 125, unit: "test_auth_commands_model", slots: 2 },
  // (Two files at a time in each, for its two slots: by itself it takes four.)
  ...["1/2", "2/2"].map((shard) => ({ label: `test (codemod ${shard})`, cmd: "bun", args: ["run", "--cwd", "packages/cli", "test:codemod", `--shard=${shard}`, "--maxWorkers=2"], weight: 500, unit: "test_codemod", slots: 2 })),
];

export function staticCheckTasks(extra: { dashboard?: boolean; expo?: boolean } = {}): CheckTask[] {
  const tasks: CheckTask[] = [
    { label: "typecheck", cmd: "bun", args: ["run", "typecheck"], weight: 8 },
    { label: "lint:any", cmd: "bun", args: ["run", "lint:any"], weight: 4 },
    { label: "lint:singletons", cmd: "bun", args: ["run", "lint:singletons"], weight: 4 },
    { label: "lint:turn-guard", cmd: "bun", args: ["run", "lint:turn-guard"], weight: 4 },
    { label: "lint:test-waits", cmd: "bun", args: ["run", "lint:test-waits"], weight: 2 },
    { label: "lint:stored-keys", cmd: "bun", args: ["run", "lint:stored-keys"], weight: 2 },
    { label: "knip", cmd: "bun", args: ["run", "knip"], weight: 8 },
    { label: "test:scripts", cmd: "bun", args: ["run", "test:scripts"], weight: 4 },
  ];
  if (extra.dashboard) tasks.push({ label: "typecheck (apps/dashboard)", cmd: "bun", args: ["run", "--cwd", "apps/dashboard", "typecheck"], weight: 5 });
  if (extra.expo) tasks.push({ label: "typecheck (apps/example-expo)", cmd: "bun", args: ["run", "--cwd", "apps/example-expo", "typecheck"], weight: 5 });
  return tasks.map((task) => ({ ...task, unit: "types" }));
}

export function printSummary(heading: string, results: TaskResult[], wallSeconds: number): boolean {
  const sorted = [...results].sort((a, b) => b.seconds - a.seconds);
  console.log(`\n${heading} (${wallSeconds.toFixed(1)}s wall, ${results.length} tasks):`);
  for (const r of sorted) {
    if (r.reused) console.log(`  ok    before  ${r.label}`);
    else console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${r.seconds.toFixed(1).padStart(5)}s  ${r.label}`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) console.error(`\n${failed.length} task(s) failed: ${failed.map((r) => r.label).join(", ")}`);
  return failed.length === 0;
}

if (import.meta.main) {
  const wall0 = performance.now();
  const passes = localPasses({ fresh: process.argv.includes("--fresh") });
  console.log("==> Phase 1: static checks");
  const staticResults = await runScheduled(staticCheckTasks(), { maxSlots: Math.min(5, availableParallelism()), passes });
  if (staticResults.some((r) => !r.ok)) {
    printSummary("check summary", staticResults, (performance.now() - wall0) / 1000);
    process.exit(1);
  }

  console.log("\n==> Phase 2: workspace tests and model checks");
  const workspaces: WorkspaceInfo[] = readWorkspaces();
  const tasks: CheckTask[] = [
    ...buildTestTasks(workspaces.filter((w) => w.hasTest).map((w) => w.name), workspaces),
    ...OWN_PATH_TASKS,
  ];
  const testResults = await runScheduled(tasks, { passes });
  const ok = printSummary("check summary", [...staticResults, ...testResults], (performance.now() - wall0) / 1000);
  if (!ok) process.exit(1);
}
