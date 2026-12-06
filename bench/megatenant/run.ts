// Runs the megatenant harness (#233) locally, RUNS times per mode, and writes evidence/megatenant.{json,md,txt}:
// every run's raw result (a thrown run with what it had measured), and the median and range of each headline number
// over the VALID runs ("n valid of N").
//
//   bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts     (or `bun run bench` here)
//
// `bun run bench` makes one pass of both modes (RUNS=1, about 3.5 min on an Apple M3: the 10-minute criterion); the
// baseline in docs/PERFORMANCE.md is `RUNS=3 bun run bench` (about 10.5 min there, stated as the baseline's time).
//
// Environment (defaults): SCALE=0.001 MODES=mega,spread RUNS=1 TENANTS=16 SEED=233 IDS_END=<start of today, UTC, ms>
// MIX_MS=30000 MIX_RATES=150,75,40,20 (create,post,list,dashboard per second) STEP_RATES=100,200,400,800 STEP_MS=10000
// SUBSCRIBERS=50 WATCHERS_PER_BOARD=5 MAX_IN_FLIGHT=256 SPOT_CHECKS=10 KEEP_STATE=1 (keep the DO files).
// A malformed value is an error. Run it alone, under the machine's heavy lock (AGENTS.md: `mkdir /tmp/ember-heavy.lock`
// and your shell's pid in it): it refuses to start while a process that is not one of its ancestors holds that lock,
// and warns when nobody holds it. A run that throws is recorded as not valid and the next one starts. It exits
// non-zero when any run is not valid (an error, a patch not delivered, a socket opened in a measured window, a shard
// restarted, a thrown run), after writing the evidence anyway. Absolute paths are scrubbed from the output.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BENCH_DIR, DEFAULT_MIX_RATES, DEFAULT_STEP_RATES, HarnessRunError, runHarness, type HarnessResult, type MixRates } from "./harness.ts";
import { collectRuns, summarize } from "./runs.ts";
import { DEFAULT_SEED, idsEndFor, type Mode } from "./shape.ts";
import type { Latency, spread } from "./stats.ts";

const LOCK = "/tmp/ember-heavy.lock";
const env = process.env;

// ---------------------------------------------------------------- environment (strict)

function fail(msg: string): never {
  console.error(`megatenant: ${msg}`);
  process.exit(2);
}

function num(k: string, d: number, o: { int?: boolean; min?: number; max?: number } = {}): number {
  const raw = env[k];
  if (raw === undefined || raw === "") return d;
  const x = Number(raw);
  if (!Number.isFinite(x)) fail(`${k}=${JSON.stringify(raw)} is not a number`);
  if (o.int && !Number.isInteger(x)) fail(`${k}=${raw} must be an integer`);
  if (o.min !== undefined && x < o.min) fail(`${k}=${raw} must be >= ${o.min}`);
  if (o.max !== undefined && x > o.max) fail(`${k}=${raw} must be <= ${o.max}`);
  return x;
}

function list(k: string, d: number[], o: { min?: number } = {}): number[] {
  const raw = env[k];
  if (raw === undefined || raw === "") return d;
  const xs = raw.split(",").map((s) => Number(s.trim()));
  if (!xs.length || xs.some((x) => !Number.isFinite(x) || (o.min !== undefined && x < o.min))) fail(`${k}=${JSON.stringify(raw)}: expected comma-separated numbers${o.min !== undefined ? ` >= ${o.min}` : ""}`);
  return xs;
}

const scale = num("SCALE", 0.001, { min: 1e-7, max: 1 });
const modes = (env.MODES ?? "mega,spread").split(",").map((s) => s.trim()) as Mode[];
for (const m of modes) if (m !== "mega" && m !== "spread") fail(`MODES: ${JSON.stringify(m)} is not mega or spread`);
const runs = num("RUNS", 1, { int: true, min: 1 });
const rates = list("MIX_RATES", Object.values(DEFAULT_MIX_RATES), { min: 0.001 });
if (rates.length !== 4) fail("MIX_RATES: expected 4 rates (create,post,list,dashboard)");
const mixRates: MixRates = { create: rates[0]!, post: rates[1]!, list: rates[2]!, dashboard: rates[3]! };
const options = {
  scale,
  tenants: num("TENANTS", 16, { int: true, min: 2 }),
  seed: num("SEED", DEFAULT_SEED, { int: true, min: 0, max: 2 ** 32 - 1 }),
  idsEnd: num("IDS_END", idsEndFor(Date.now()), { int: true, min: 0 }),
  mixMs: num("MIX_MS", 30_000, { int: true, min: 1 }),
  mixRates,
  stepRates: list("STEP_RATES", DEFAULT_STEP_RATES, { min: 0.001 }),
  stepMs: num("STEP_MS", 10_000, { int: true, min: 1 }),
  subscribers: num("SUBSCRIBERS", 50, { int: true, min: 1 }),
  watchersPerBoard: num("WATCHERS_PER_BOARD", 5, { int: true, min: 1 }),
  maxInFlight: num("MAX_IN_FLIGHT", 256, { int: true, min: 1 }),
  spotChecks: num("SPOT_CHECKS", 10, { int: true, min: 0 }),
  keepState: env.KEEP_STATE === "1",
};

// ---------------------------------------------------------------- the heavy lock

/** This process's ancestors (pid chain up to 1). */
function ancestors(): Set<number> {
  const out = new Set<number>();
  for (let pid = process.pid; pid > 1 && !out.has(pid); ) {
    out.add(pid);
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    } catch {
      break;
    }
  }
  return out;
}

if (existsSync(LOCK)) {
  const holder = Number(existsSync(join(LOCK, "pid")) ? readFileSync(join(LOCK, "pid"), "utf8").trim() : NaN);
  if (!ancestors().has(holder)) fail(`${LOCK} is held by pid ${Number.isNaN(holder) ? "unknown" : holder}, not by this run: wait for it (benchmarks run alone)`);
} else {
  console.warn(`megatenant: ${LOCK} is not held; run alone on an idle machine (see the header of run.ts)`);
}

// ---------------------------------------------------------------- runs

const evidence = join(BENCH_DIR, "evidence");
const scrub = (s: string) => s.replace(/\/(Users|home|private|tmp|var)\/[^\s"']+/g, "<path>");
const lines: string[] = [];
const log = (l: string) => {
  const x = scrub(l);
  lines.push(x);
  console.log(x);
};
const git = (...a: string[]) => {
  try {
    return execFileSync("git", a, { cwd: BENCH_DIR, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
};
const commit = git("rev-parse", "HEAD");
// Uncommitted changes anywhere in the code a run executes (packages/ and bench/; this run's own evidence excluded).
const root = git("rev-parse", "--show-toplevel");
const dirtyPaths = (() => {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "--", "packages", "bench", ":(exclude)bench/megatenant/evidence"], { cwd: root, encoding: "utf8" });
    return out.split("\n").filter(Boolean).map((l) => l.slice(3));
  } catch {
    return ["unknown (git status failed)"];
  }
})();
const dirty = dirtyPaths.length > 0;
const command = `bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts`;
const ENV_KEYS = ["SCALE", "MODES", "RUNS", "TENANTS", "SEED", "IDS_END", "MIX_MS", "MIX_RATES", "STEP_RATES", "STEP_MS", "SUBSCRIBERS", "WATCHERS_PER_BOARD", "MAX_IN_FLIGHT", "SPOT_CHECKS", "KEEP_STATE"];
const envSet = Object.fromEntries(ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));

const t0 = performance.now();
// A run that throws (a failed spot check, a subscriber timeout, ...) is recorded as not valid with what it had
// measured, and the next one starts.
const { results, failed, valid } = await collectRuns<HarnessResult>(modes, runs, (mode) => runHarness({ ...options, mode, log }), log, {
  describe: (e) =>
    scrub(String((e as Error)?.stack ?? e))
      .split("\n")
      .slice(0, 4)
      .join(" | "),
  partial: (e) => (e instanceof HarnessRunError ? e.partial : undefined),
});
const totalSeconds = Math.round((performance.now() - t0) / 1000);
const all = Object.values(results).flat();

// ---------------------------------------------------------------- summary: median (min–max) over the valid runs

type Pick = (r: HarnessResult) => number | null | undefined;
const fmt = (x: number) => (Math.abs(x) >= 100 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 100) / 100));
function cell(s: ReturnType<typeof spread>): string {
  if (!s) return "–";
  return s.n > 1 ? `${fmt(s.median)} (${fmt(s.min)}–${fmt(s.max)})` : fmt(s.median);
}
const p = (l: Latency, k: "p50" | "p99") => l[k];
const summaryRows: Array<[string, Pick]> = [
  ["rows loaded", (r) => r.import.rows],
  ["import rows/s (closed loop, `loadWindow` batches in flight)", (r) => r.import.rowsPerSecond],
  ["import batch p50 ms (500 docs)", (r) => p(r.import.batchMs, "p50")],
  ["import batch p99 ms", (r) => p(r.import.batchMs, "p99")],
  ["import: process CPU ÷ rows, µs (includes background)", (r) => r.import.processCpuUsPerRow],
  ["import DO rows written per doc", (r) => r.import.doRowsWrittenPerDoc],
  ["DO size MiB (status)", (r) => (r.import.databaseBytes === null ? null : r.import.databaseBytes / 2 ** 20)],
  ["SQLite files MiB (on disk)", (r) => r.import.sqliteFileBytes / 2 ** 20],
];
const ops = [
  ["order create (15 lines + reserve)", (r: HarnessResult) => r.mix.orderCreate],
  ["invoice post", (r: HarnessResult) => r.mix.invoicePost],
  ["paginate page (50)", (r: HarnessResult) => r.mix.listPage],
  ["dashboard aggregates", (r: HarnessResult) => r.mix.dashboard],
] as const;
for (const [name, op] of ops) {
  summaryRows.push([`mix: ${name}: target /s`, (r) => op(r).targetPerSecond]);
  summaryRows.push([`mix: ${name}: achieved /s`, (r) => op(r).achievedPerSecond]);
  summaryRows.push([`mix: ${name}: p50 ms (open loop)`, (r) => p(op(r).ms, "p50")]);
  summaryRows.push([`mix: ${name}: p99 ms (open loop)`, (r) => p(op(r).ms, "p99")]);
}
summaryRows.push(
  ["mix: invoices actually posted /s", (r) => r.mix.invoicePost.postedPerSecond],
  ["mix: board patch p50 ms (from the create's send time)", (r) => p(r.mix.subscribers.patchMs, "p50")],
  ["mix: board patch p99 ms", (r) => p(r.mix.subscribers.patchMs, "p99")],
  ["mix: patches delivered / expected", (r) => (r.mix.subscribers.expected ? r.mix.subscribers.delivered / r.mix.subscribers.expected : null)],
  ["mix: server CPU %", (r) => r.mix.serverCpuPct],
  ["mix: client CPU %", (r) => r.mix.clientCpuPct],
  ["idle (polling only, no load): server CPU %", (r) => r.idle.serverCpuPct],
);
options.stepRates.forEach((rate, i) => {
  summaryRows.push(
    [`step ${rate}/s: achieved creates/s`, (r) => r.steps[i]?.achievedPerSecond],
    [`step ${rate}/s: p50 ms (open loop)`, (r) => (r.steps[i] ? p(r.steps[i]!.ms, "p50") : null)],
    [`step ${rate}/s: p99 ms (open loop)`, (r) => (r.steps[i] ? p(r.steps[i]!.ms, "p99") : null)],
    [`step ${rate}/s: saturated runs`, (r) => (r.steps[i] ? Number(r.steps[i]!.saturated) : null)],
    [`step ${rate}/s: server CPU µs/create, net of idle`, (r) => r.steps[i]?.netCpuUsPerOp],
    [`step ${rate}/s: marginal server CPU µs per extra create (from the step below)`, (r) => r.steps[i]?.marginalCpuUsPerOp],
    [`step ${rate}/s: process CPU ÷ creates, µs (includes background)`, (r) => r.steps[i]?.processCpuUsPerOp],
    [`step ${rate}/s: server CPU %`, (r) => r.steps[i]?.serverCpuPct],
    [`step ${rate}/s: DO rows written/create`, (r) => r.steps[i]?.rowsWrittenPerOp],
    [`step ${rate}/s: creates per write batch`, (r) => r.steps[i]?.createsPerBatch],
  );
});
const summary = summarize(modes, results, failed, summaryRows);

const first = all[0];
const notValid = [...all.filter((r) => !r.valid), ...failed].map((r) => `${r.mode}: ${r.invalid.join("; ")}`);
const machine = first
  ? `${first.machine.cpu} (${first.machine.cpus} cores, ${first.machine.memGiB} GiB), ${first.machine.os}, ${first.machine.runtime}, workerd ${first.machine.workerd}, Miniflare ${first.machine.miniflare}; load before each run ${all.map((r) => r.machine.loadavgBefore[0]).join(", ")}`
  : "no run finished";
const md: string[] = [
  `# Megatenant harness (#233), local, SCALE ${scale}`,
  "",
  `${valid ? "All runs valid." : `**NOT VALID**: ${notValid.join(" / ")}`} ${runs} run${runs > 1 ? "s" : ""} per mode; cells are the median (min–max) over the valid runs only (${modes.map((m) => `${m}: ${summary[m]!.validRuns} valid of ${summary[m]!.runs}`).join(", ")})${failed.length ? `; ${failed.length} threw` : ""}.`,
  "",
  `Commit \`${commit.slice(0, 10)}\`${dirty ? ` (uncommitted changes: ${dirtyPaths.slice(0, 10).join(", ")}${dirtyPaths.length > 10 ? ", ..." : ""})` : ""}, ${new Date().toISOString().slice(0, 10)}; ${machine}. Seed ${options.seed}, ids end ${new Date(options.idsEnd).toISOString()}. Whole run: ${totalSeconds} s.`,
  "",
  `Command: \`${Object.entries(envSet).map(([k, v]) => `${k}=${v} `).join("")}${command}\``,
  "",
  "| | " + modes.map((m) => `${m} (${results[m]?.[0]?.tenants ?? "?"} shard${(results[m]?.[0]?.tenants ?? 2) > 1 ? "s" : ""})`).join(" | ") + " |",
  "|---|" + modes.map(() => "---|").join(""),
  `| valid runs | ${modes.map((m) => `${summary[m]!.validRuns} of ${summary[m]!.runs}`).join(" | ")} |`,
  ...summaryRows.map(([name]) => `| ${name} | ${modes.map((m) => cell(summary[m]!.cells[name] ?? null)).join(" | ")} |`),
  "",
  "Open loop: requests arrive at the target rate whatever the server does, and latency runs from each request's intended send time (a slow server delays the schedule and the delay counts). A step is saturated when it achieved under 95 % of its target, left requests unsent, sent them over 100 ms late at p99, its median request waited over 100 ms (the server queued the arrivals), its p50 was over 5 × the lowest p50 among the steps no other criterion saturated, or the p50 of its last third was over 2 × its first third's; `saturatedBy` in the JSON says which. Server CPU per create is net of an idle window (the same counter polling, no load, one step long): (window CPU − idle rate × window time) ÷ creates; the marginal figure is the rise in CPU rate over the rise in create rate from the step below. Medians and ranges cover the valid runs only; every run is in the JSON, a thrown one with the phases it had measured. Raw numbers (every run, engine counters by SQL statement kind, error latencies, send lag, WebSockets opened per window): `megatenant.json`; log: `megatenant.txt`.",
  "",
];
mkdirSync(evidence, { recursive: true });
const out = {
  valid,
  commit,
  dirty,
  dirtyPaths,
  date: new Date().toISOString(),
  command,
  env: envSet,
  argv: process.argv.slice(1),
  options: { ...options, modes, runs },
  totalSeconds,
  summary,
  results,
  failed,
};
writeFileSync(join(evidence, "megatenant.json"), scrub(JSON.stringify(out, null, 2)) + "\n");
writeFileSync(join(evidence, "megatenant.md"), scrub(md.join("\n")));
writeFileSync(join(evidence, "megatenant.txt"), lines.join("\n") + "\n");
console.log(md.join("\n"));
process.exit(valid ? 0 : 1);
