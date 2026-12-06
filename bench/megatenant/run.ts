// Runs the megatenant harness (#233) locally and writes evidence/megatenant.{json,md}.
//
//   bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts
//   SCALE=0.001 MODES=mega,spread TENANTS=16 MIX_MS=30000 STEP_MS=10000 STEPS=1,4,16,64 SUBSCRIBERS=50 (defaults)
//
// Run it alone on an idle machine (it saturates the workerd process). Absolute paths are scrubbed from the output.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BENCH_DIR, runHarness, type HarnessResult, type Latency } from "./harness.ts";
import type { Mode } from "./shape.ts";

const env = process.env;
const num = (k: string, d: number) => (env[k] ? Number(env[k]) : d);
const scale = num("SCALE", 0.001);
const modes = (env.MODES ?? "mega,spread").split(",") as Mode[];
const steps = (env.STEPS ?? "1,4,16,64").split(",").map(Number);
const evidence = join(BENCH_DIR, "evidence");
const scrub = (s: string) => s.replace(/\/(Users|home|private|tmp)\/[^\s"']+/g, "<path>");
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
const commit = git("rev-parse", "--short=10", "HEAD");
const dirty = git("status", "--porcelain").length > 0;

const results: HarnessResult[] = [];
const t0 = performance.now();
for (const mode of modes) {
  results.push(
    await runHarness({
      scale,
      mode,
      tenants: num("TENANTS", 16),
      mixMs: num("MIX_MS", 30_000),
      stepMs: num("STEP_MS", 10_000),
      steps,
      subscribers: num("SUBSCRIBERS", 50),
      log,
    }),
  );
}
const totalSeconds = Math.round((performance.now() - t0) / 1000);

const ms = (l: Latency) => (l.n ? `${l.p50} / ${l.p99}` : "–");
const n = (x: number | null | undefined) => (x === null || x === undefined ? "–" : x.toLocaleString("en-US"));
const mib = (x: number | null) => (x === null ? "–" : `${(x / 2 ** 20).toFixed(1)} MiB`);
const md: string[] = [
  `# Megatenant harness (#233), local, SCALE ${scale}`,
  "",
  `Commit \`${commit}\`${dirty ? " (uncommitted changes)" : ""}, ${new Date().toISOString().slice(0, 10)}, ${results[0]?.machine.cpu} (${results[0]?.machine.cpus} cores, ${results[0]?.machine.memGiB} GiB), load ${results[0]?.machine.loadavg.join(" ")}, ${results[0]?.machine.runtime}. Whole run: ${totalSeconds} s.`,
  "",
  "| | " + results.map((r) => `${r.mode} (${r.tenants} shard${r.tenants > 1 ? "s" : ""})`).join(" | ") + " |",
  "|---|" + results.map(() => "---|").join(""),
  `| rows loaded | ${results.map((r) => n(r.import.rows)).join(" | ")} |`,
  `| import rows/s | ${results.map((r) => n(r.import.rowsPerSecond)).join(" | ")} |`,
  `| import seconds | ${results.map((r) => r.import.seconds).join(" | ")} |`,
  `| import batch p50 / p99 ms (500 docs) | ${results.map((r) => ms(r.import.batchMs)).join(" | ")} |`,
  `| import server CPU µs/row (server / client CPU %) | ${results.map((r) => `${n(r.import.serverCpuUsPerRow)} (${r.import.serverCpuPct} / ${r.import.clientCpuPct})`).join(" | ")} |`,
  `| DO rows written (per doc) | ${results.map((r) => `${n(r.import.doRowsWritten)} (${r.import.doRowsWrittenPerDoc ?? "–"})`).join(" | ")} |`,
  `| DO size (status / files on disk) | ${results.map((r) => `${mib(r.import.databaseBytes)} / ${mib(r.import.sqliteFileBytes)}`).join(" | ")} |`,
  `| mix: order create (15 lines + reserve) /s, p50 / p99 ms | ${results.map((r) => `${n(r.mix.orderCreate.perSecond)}, ${ms(r.mix.orderCreate.ms)}`).join(" | ")} |`,
  `| mix: invoice post /s, p50 / p99 ms | ${results.map((r) => `${n(r.mix.invoicePost.perSecond)}, ${ms(r.mix.invoicePost.ms)}`).join(" | ")} |`,
  `| mix: paginate page (50) /s, p50 / p99 ms | ${results.map((r) => `${n(r.mix.listPage.perSecond)}, ${ms(r.mix.listPage.ms)}`).join(" | ")} |`,
  `| mix: dashboard aggregates /s, p50 / p99 ms | ${results.map((r) => `${n(r.mix.dashboard.perSecond)}, ${ms(r.mix.dashboard.ms)}`).join(" | ")} |`,
  `| mix: board patch latency p50 / p99 ms (${results[0]?.mix.subscribers.count} subscribers) | ${results.map((r) => `${ms(r.mix.subscribers.patchMs)} (${n(r.mix.subscribers.delivered)} / ${n(r.mix.subscribers.expected)} delivered)`).join(" | ")} |`,
  `| mix: server / client CPU % | ${results.map((r) => `${r.mix.serverCpuPct} / ${r.mix.clientCpuPct}`).join(" | ")} |`,
  `| mix: DO rows written | ${results.map((r) => n(r.mix.doRowsWritten)).join(" | ")} |`,
  `| mix: errors | ${results.map((r) => r.mix.orderCreate.errors + r.mix.invoicePost.errors + r.mix.listPage.errors + r.mix.dashboard.errors).join(" | ")} |`,
  ...steps.map((s, i) => `| step ${s} in flight: creates/s, p50 / p99 ms, server CPU µs/op (server / client CPU %) | ${results.map((r) => { const x = r.steps[i]!; return `${n(x.perSecond)}, ${ms(x.ms)}, ${n(x.serverCpuUsPerOp)} (${x.serverCpuPct} / ${x.clientCpuPct} %)${x.errors ? `, ${x.errors} errors` : ""}`; }).join(" | ")} |`),
  "",
  "Raw numbers: `megatenant.json`; log: `megatenant.txt`.",
  "",
];
mkdirSync(evidence, { recursive: true });
const out = { commit, dirty, scale, totalSeconds, date: new Date().toISOString(), results };
writeFileSync(join(evidence, "megatenant.json"), scrub(JSON.stringify(out, null, 2)) + "\n");
writeFileSync(join(evidence, "megatenant.md"), scrub(md.join("\n")));
writeFileSync(join(evidence, "megatenant.txt"), lines.join("\n") + "\n");
console.log(md.join("\n"));
process.exit(0);
