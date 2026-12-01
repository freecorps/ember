// Runs tests for every non-dedicated ("rest") workspace with bounded concurrency and weighted sharding.
// Automatically discovers any new workspace added to packages/*, apps/*, or examples/* that defines scripts.test.
//
// Usage:
//   node scripts/run-rest-tests.mjs [--shard=1/2] [--concurrency=2] [--packages "pkgA pkgB"]
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEDICATED_TEST_PACKAGES, readWorkspaces, ROOT } from "./ci-changes.mjs";

// Approximate CI durations (seconds) used for greedy LPT bin-packing across `--shard=i/n`.
// Unknown / new packages get DEFAULT_WEIGHT_S and are automatically included.
const REST_WEIGHTS = {
  "@freecorps/ember-agent": 57,
  "@freecorps/ember-client": 52,
  "@freecorps/ember-sentry": 36,
  "@freecorps/ember-example-files-auth-jobs": 31,
  "@freecorps/ember-push": 28,
  "@freecorps/ember-expo-updates": 25,
  "@freecorps/ember-workpool": 24,
  "@freecorps/ember-email": 23,
  "@freecorps/ember-audit": 23,
  "@freecorps/ember-presence": 21,
  "@freecorps/ember-analytics": 21,
  "@freecorps/ember-flags": 18,
  "@freecorps/ember-server": 17,
  "@freecorps/ember-workflows": 10,
  "@freecorps/ember-webhooks": 10,
  "@freecorps/ember-react-native": 10,
  "@freecorps/ember-values": 6,
  "@freecorps/ember-example-chat": 6,
  "@freecorps/ember-example-email-lite": 6,
  "@freecorps/ember-migrations": 5,
  "@freecorps/ember-react-query": 5,
  "@freecorps/ember-example-todo": 5,
  "@freecorps/ember-testing": 4,
  "@freecorps/ember-react": 4,
  "@freecorps/ember-expo-push": 4,
  "@freecorps/ember-rate-limit": 4,
  "@freecorps/eslint-plugin-ember": 3,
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

function parseArgs(argv) {
  let shard = null;
  let concurrency = 2;
  let packages = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--shard=")) shard = arg.slice("--shard=".length);
    else if (arg === "--shard") shard = argv[++i];
    else if (arg.startsWith("--concurrency=")) concurrency = Number(arg.slice("--concurrency=".length));
    else if (arg === "--concurrency") concurrency = Number(argv[++i]);
    else if (arg.startsWith("--packages=")) packages = arg.slice("--packages=".length).split(/\s+/).filter(Boolean);
    else if (arg === "--packages") packages = (argv[++i] ?? "").split(/\s+/).filter(Boolean);
  }
  return { shard, concurrency: Math.max(1, concurrency || 2), packages };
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
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", (code, signal) => {
      resolvePromise({
        name: ws.name,
        dir: ws.dir,
        ok: code === 0,
        code: code ?? (signal ? 1 : 0),
        seconds: (performance.now() - start) / 1000,
        output,
      });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { shard, concurrency, packages: filterNames } = parseArgs(process.argv.slice(2));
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
  }

  const assigned = shardWorkspaces(selected, index, count);
  if (assigned.length === 0) {
    console.log(`rest shard ${index}/${count}: no workspaces assigned — skipping.`);
    process.exit(0);
  }

  console.log(
    `rest shard ${index}/${count} (concurrency=${concurrency}): running ${assigned.length} workspace(s): ${assigned.map((w) => w.name).join(", ")}`,
  );

  let next = 0;
  const results = [];
  async function worker() {
    while (next < assigned.length) {
      const ws = assigned[next++];
      const res = await runWorkspaceTest(ws);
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
