// The S-bound model suite split into CI jobs (ci.yml's `test (directory-model, <job>)` rows): `bun run --cwd
// packages/runtime test:model:job <job>`. Each job runs its test files through vitest.model.config.ts. A job with a
// limit fails when its run takes longer than that, measured on the wall clock; the run is never cut short. Every test
// file of this directory belongs to exactly one job, so a file left out fails here and is never silently skipped.
// `bun run test:model` (and `bun run check:changed`) still runs every file in one process.
//
// `a1` (A1a, A1b, E: ≈ 11 s on a laptop) is held under JOB_MS, #311's 2-minute ceiling for a model job, so the models
// of slices 1 and 4a1 cannot grow into it unnoticed. `b` (B1b, B2: slice 5a′) and `a2`, `a2-bugs`, `a2-facets` (A2: slice
// 6b′) and `g` (G: slice 7a′1) are held under the same ceiling.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** #311's ceiling for one model job (docs/design/auth-refresh.md §8): 2 minutes. */
const JOB_MS = 120_000;

const JOBS: Record<string, { files: string[]; limitMs: number | null }> = {
  a1: { files: ["a1a.test.ts", "a1b.test.ts", "e.test.ts"], limitMs: JOB_MS },
  // Slice 5a′: losses and acks, the gate and the scrub (≈ 3 s on a laptop).
  b: { files: ["b1b.test.ts", "b2.test.ts"], limitMs: JOB_MS },
  // Slice 6b′: occupancy and the root's boot check (A2), split in three so each job keeps its margin under the ceiling on
  // CI (review B on #379, nm2): its four S jobs, its seeded bugs, and its abort and mismatch facets with their seeds.
  a2: { files: ["a2.test.ts"], limitMs: JOB_MS },
  "a2-bugs": { files: ["a2-bugs.test.ts"], limitMs: JOB_MS },
  "a2-facets": { files: ["a2-facets.test.ts"], limitMs: JOB_MS },
  // Slice 7a′1: report order across an app-shard restore (G): its three S jobs, the migration job among them, and its
  // seeded bugs (≈ 2 s on a laptop).
  g: { files: ["g.test.ts", "g-bugs.test.ts"], limitMs: JOB_MS },
};

const proc = (globalThis as unknown as { process: { argv: string[]; execArgv: string[]; execPath: string; exitCode?: number; stdout: { write(s: string): void }; stderr: { write(s: string): void } } }).process;
const here = dirname(fileURLToPath(import.meta.url));
const assigned = Object.values(JOBS).flatMap((j) => j.files);
const files = readdirSync(here).filter((f) => f.endsWith(".test.ts"));
const unassigned = files.filter((f) => !assigned.includes(f));
const twice = assigned.filter((f, i) => assigned.indexOf(f) !== i || !files.includes(f));
if (unassigned.length || twice.length) throw new Error(`every model test file in exactly one job: unassigned ${unassigned.join(", ") || "none"}; duplicated or missing ${twice.join(", ") || "none"}`);

const name = proc.argv[2] ?? "";
if (name === "all") {
  const names = Object.keys(JOBS);
  const script = fileURLToPath(import.meta.url);
  const concurrency = Math.max(1, Math.min(names.length, availableParallelism()));
  const queue = [...names];
  let failed = 0;
  const wall0 = performance.now();
  const runOne = (jobName: string) =>
    new Promise<void>((resolve) => {
      const child = spawn(proc.execPath, [...proc.execArgv, script, jobName], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d: Uint8Array) => (out += Buffer.from(d).toString("utf8")));
      child.stderr?.on("data", (d: Uint8Array) => (err += Buffer.from(d).toString("utf8")));
      child.on("error", (e) => {
        console.error(`model job ${jobName} failed to start:`, e);
        failed++;
        resolve();
      });
      child.on("close", (code) => {
        if (out) proc.stdout.write(out);
        if (err) proc.stderr.write(err);
        if (code !== 0) failed++;
        resolve();
      });
    });
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const next = queue.shift();
        if (next) await runOne(next);
      }
    }),
  );
  const wallMs = Math.round(performance.now() - wall0);
  console.log(`directory model (${names.length} jobs, ${concurrency} workers): ${wallMs} ms${failed ? `, ${failed} failed` : ""}`);
  if (failed) proc.exitCode = 1;
} else {
  const job = JOBS[name];
  if (!job) throw new Error(`job must be one of ${Object.keys(JOBS).join(", ")} or all, not ${JSON.stringify(name)}`);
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
}
