// Runs tests for every non-dedicated ("rest") workspace with bounded concurrency and weighted sharding.
// Automatically discovers any new workspace added to packages/*, apps/*, examples/*, or bench/* that defines scripts.test.
//
// Usage:
//   node scripts/run-rest-tests.mjs [--shard=1/2] [--concurrency=2] [--packages "pkgA pkgB"] [--locked]
//
// --locked (the nightly run): one workspace at a time, and each can read only the files that run it (scripts/ci-passes.mjs).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEDICATED_TEST_PACKAGES, readWorkspaces, ROOT } from "./ci-changes.mjs";
import { lock } from "./ci-passes.mjs";

// Measured CI durations (seconds) used for greedy LPT bin-packing across `--shard=i/n`.
// Unknown / new packages get DEFAULT_WEIGHT_S and are automatically included.
const REST_WEIGHTS = {
  "@freecorps/ember-expo-updates": 80,
  "@freecorps/ember-example-files-auth-jobs": 35,
  "@freecorps/ember-bench-megatenant": 35,
  "@freecorps/ember-agent": 31,
  "@freecorps/ember-client": 30,
  "@freecorps/ember-audit": 22,
  "@freecorps/ember-server": 18,
  "@freecorps/ember-sentry": 12,
  "@freecorps/ember-push": 12,
  "@freecorps/ember-testing": 12,
  "@freecorps/ember-presence": 10,
  "@freecorps/ember-webhooks": 9,
  "@freecorps/ember-workpool": 9,
  "@freecorps/ember-xlsx": 9,
  "@freecorps/ember-example-todo": 9,
  "@freecorps/ember-example-chat": 8,
  "@freecorps/ember-email": 7,
  "@freecorps/ember-values": 6,
  "@freecorps/ember-analytics": 6,
  "@freecorps/ember-flags": 6,
  "@freecorps/ember-example-email-lite": 6,
  "@freecorps/ember-convex-compat": 8,
  "@freecorps/ember-example-webhooks": 6,
  "@freecorps/ember-react-query": 5,
  "@freecorps/ember-workflows": 4,
  "@freecorps/ember-react-native": 4,
  "@freecorps/ember-react": 4,
  "@freecorps/ember-expo-push": 2,
  "@freecorps/eslint-plugin-ember": 2,
  "@freecorps/ember-rate-limit": 2,
  "@freecorps/ember-migrations": 2,
  "@freecorps/ember-dashboard-sdk": 1,
};
const DEFAULT_WEIGHT_S = 10;

/** Deterministic greedy LPT sharding of workspace objects across `count` buckets (1-indexed `index`). */
export function shardWorkspaces(workspaces, index, count) {
  if (count <= 1) return workspaces;
  const sorted = [...workspaces].sort((a, b) => {
    const wa = REST_WEIGHTS[a.name] ?? DEFAULT_WEIGHT_S;
    const wb = REST_WEIGHTS[b.name] ?? DEFAULT_WEIGHT_S;
    return wb - wa || a.name.localeCompare(b.name);
  });
  const loads = Array.from({ length: count }, () => 0);
  const picked = [];
  for (const ws of sorted) {
    let lightest = 0;
    for (let i = 1; i < count; i++) if (loads[i] < loads[lightest]) lightest = i;
    loads[lightest] += REST_WEIGHTS[ws.name] ?? DEFAULT_WEIGHT_S;
    if (lightest === index - 1) picked.push(ws);
  }
  return picked;
}

/**
 * The projects that the tests of two or more of these workspaces build with `tsgo -b` (the references of their
 * tsconfig.json). Built at the same time by two of them, one reads a declaration file while the other writes it: an empty
 * file, which `skipLibCheck` hides, so that what it declares is `any`.
 */
export function sharedReferences(workspaces, root = ROOT) {
  const builds = workspaces.filter((ws) => {
    const { scripts } = JSON.parse(readFileSync(path.join(root, ws.dir, "package.json"), "utf8"));
    return /\btsgo -b\b/.test(scripts?.test ?? "") && existsSync(path.join(root, ws.dir, "tsconfig.json"));
  });
  if (builds.length < 2) return [];
  const references = builds.flatMap((ws) =>
    (JSON.parse(readFileSync(path.join(root, ws.dir, "tsconfig.json"), "utf8")).references ?? []).map((r) => path.posix.join(ws.dir, r.path)),
  );
  return [...new Set(references)].sort();
}

function parseArgs(argv) {
  let shard = null;
  let concurrency = 2;
  let packages = [];
  let locked = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--shard=")) shard = arg.slice("--shard=".length);
    else if (arg === "--shard") shard = argv[++i];
    else if (arg.startsWith("--concurrency=")) concurrency = Number(arg.slice("--concurrency=".length));
    else if (arg === "--concurrency") concurrency = Number(argv[++i]);
    else if (arg === "--locked") locked = true;
    else if (arg.startsWith("--packages=")) packages = arg.slice("--packages=".length).split(/\s+/).filter(Boolean);
    else if (arg === "--packages") packages = (argv[++i] ?? "").split(/\s+/).filter(Boolean);
  }
  return { shard, concurrency: locked ? 1 : Math.max(1, concurrency || 2), packages, locked };
}

function runWorkspaceTest(ws) {
  return new Promise((resolvePromise) => {
    const start = performance.now();
    const child = spawn("bun", ["run", "--cwd", ws.dir, "test"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let output = "";
    let settled = false;
    const finish = (ok, code, extra = "") => {
      if (settled) return;
      settled = true;
      resolvePromise({
        name: ws.name,
        dir: ws.dir,
        ok,
        code,
        seconds: (performance.now() - start) / 1000,
        output: extra ? `${output}${extra}` : output,
      });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (err) => finish(false, 1, `\n${String(err)}\n`));
    child.on("close", (code, signal) => finish(code === 0, code ?? (signal ? 1 : 0)));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { shard, concurrency, packages: filterNames, locked } = parseArgs(process.argv.slice(2));
  const allRest = readWorkspaces().filter((w) => w.hasTest && !DEDICATED_TEST_PACKAGES.has(w.name));
  const selected = filterNames.length > 0 ? allRest.filter((w) => filterNames.includes(w.name)) : allRest;

  let index = 1;
  let count = 1;
  if (shard) {
    const m = /^(\d+)\/(\d+)$/.exec(shard);
    if (!m) {
      console.error(`Invalid --shard value: ${shard} (expected i/n)`);
      process.exit(1);
    }
    index = Number(m[1]);
    count = Number(m[2]);
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1 || index < 1 || index > count) {
      console.error(`Invalid --shard value: ${shard} (index must be between 1 and count)`);
      process.exit(1);
    }
  }

  const assigned = shardWorkspaces(selected, index, count);
  if (assigned.length === 0) {
    console.log(`rest shard ${index}/${count}: no workspaces assigned — skipping.`);
    process.exit(0);
  }

  console.log(
    `rest shard ${index}/${count} (concurrency=${concurrency}): running ${assigned.length} workspace(s): ${assigned.map((w) => w.name).join(", ")}`,
  );

  const shared = concurrency > 1 ? sharedReferences(assigned) : [];
  if (shared.length > 0) {
    const start = performance.now();
    const built = spawnSync("bun", ["x", "tsgo", "-b", ...shared], { cwd: ROOT, stdio: "inherit" });
    console.log(`shared projects built once (${((performance.now() - start) / 1000).toFixed(1)}s): ${shared.join(", ")}`);
    if (built.status !== 0) process.exit(1);
  }

  let next = 0;
  const results = [];
  async function worker() {
    while (next < assigned.length) {
      const ws = assigned[next++];
      const unlock = locked ? lock(new Set([`test_rest:${ws.name}`])) : undefined;
      const res = await runWorkspaceTest(ws);
      unlock?.();
      results.push(res);
      const status = res.ok ? "PASS" : "FAIL";
      console.log(`\n[${status}] ${res.name} (${res.seconds.toFixed(1)}s)`);
      if (!res.ok) {
        process.stdout.write(res.output);
        if (!res.output.endsWith("\n")) process.stdout.write("\n");
      }
    }
  }

  const t0 = performance.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, assigned.length) }, worker));

  const failed = results.filter((r) => !r.ok);
  results.sort((a, b) => b.seconds - a.seconds);
  console.log(`\nrest shard ${index}/${count} summary (${((performance.now() - t0) / 1000).toFixed(1)}s):`);
  for (const r of results) {
    console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${r.seconds.toFixed(1).padStart(5)}s  ${r.name}`);
  }
  if (failed.length > 0) {
    console.error(`\n${failed.length} workspace(s) failed: ${failed.map((r) => r.name).join(", ")}`);
    process.exit(1);
  }
}
