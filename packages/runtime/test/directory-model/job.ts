// The S-bound model suite split into CI jobs (ci.yml's `test (directory-model, <job>)` rows): `bun run --cwd
// packages/runtime test:model:job <job>`. Each job runs its test files through vitest.model.config.ts. A job with a
// limit fails when its run takes longer than that, measured on the wall clock; the run is never cut short. Every test
// file of this directory belongs to exactly one job, so a file left out fails here and is never silently skipped.
// `bun run test:model` (and `bun run check:changed`) still runs every file in one process.
//
// `a1` (A1a, A1b, E: ≈ 11 s on a laptop) is held under JOB_MS, #311's 2-minute ceiling for a model job, so the models
// of slices 1 and 4a1 cannot grow into it unnoticed. `d` has no limit, as before this split: its rollback × freeze job
// is one search of 5.37·10⁶ states that §12.1 runs unreduced (D's per-job budget exception, d.test.ts), ≈ 110 s alone
// on a laptop, and the whole file ≈ 190 s.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** #311's ceiling for one model job (docs/design/auth-refresh.md §8): 2 minutes. */
const JOB_MS = 120_000;

const JOBS: Record<string, { files: string[]; limitMs: number | null }> = {
  a1: { files: ["a1a.test.ts", "a1b.test.ts", "e.test.ts"], limitMs: JOB_MS },
  d: { files: ["d.test.ts"], limitMs: null },
};

const proc = (globalThis as unknown as { process: { argv: string[]; execPath: string; exitCode?: number } }).process;
const here = dirname(fileURLToPath(import.meta.url));
const assigned = Object.values(JOBS).flatMap((j) => j.files);
const files = readdirSync(here).filter((f) => f.endsWith(".test.ts"));
const unassigned = files.filter((f) => !assigned.includes(f));
const twice = assigned.filter((f, i) => assigned.indexOf(f) !== i || !files.includes(f));
if (unassigned.length || twice.length) throw new Error(`every model test file in exactly one job: unassigned ${unassigned.join(", ") || "none"}; duplicated or missing ${twice.join(", ") || "none"}`);

const name = proc.argv[2] ?? "";
const job = JOBS[name];
if (!job) throw new Error(`job must be one of ${Object.keys(JOBS).join(", ")}, not ${JSON.stringify(name)}`);
const t0 = performance.now();
// This package's own vitest, run by the node running this script: no `vitest` on PATH needed (Mira r4839015261).
const require = createRequire(import.meta.url);
const vitestPkg = require.resolve("vitest/package.json");
const vitestBin = join(dirname(vitestPkg), (require(vitestPkg) as { bin: { vitest: string } }).bin.vitest);
const run = spawnSync(proc.execPath, [vitestBin, "run", "-c", "vitest.model.config.ts", ...job.files.map((f) => `test/directory-model/${f}`)], { stdio: "inherit" });
const ms = Math.round(performance.now() - t0);
if (run.error) throw run.error;
console.log(`model job ${name}: ${ms} ms${job.limitMs === null ? "" : ` (limit ${job.limitMs} ms)`}`);
if (run.status !== 0) proc.exitCode = run.status ?? 1;
else if (job.limitMs !== null && ms > job.limitMs) {
  console.error(`model job ${name} took ${ms} ms, over its ${job.limitMs} ms: split it into another job rather than raising the limit`);
  proc.exitCode = 1;
}
