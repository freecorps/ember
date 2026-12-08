// Runs the F jobs (catalog §12.1: weekly, safety only, with partial-order reduction, budget 10⁸ states) of A1a, D and
// A1b, one at a time under the heavy-suite lock locally: `bun run --cwd packages/runtime test:model:f [row] [minutes]`,
// where a row is `a1a:0..8` (or a bare `0..8`, A1a; rows 6 to 8, the eviction, since slice 4a1), `d:0..6` or
// `a1b:0..5` (slice 4a1); without a row, every job.
// Prints each job's statistics; exits non-zero on a violation, when a state leaves the model's vector, or when a job
// exceeds its budget or time. `.github/workflows/model-check.yml` runs every row weekly and on demand. The measured
// numbers and the bounds are in `a1a.ts`'s, `d.ts`'s and `a1b.ts`'s headers.
import { BudgetExceeded, check, formatStats, Violation, type Model } from "./checker.ts";
import { a1aModel, A1A_F_JOBS } from "./a1a.ts";
import { a1bModel, A1B_F_JOBS } from "./a1b.ts";
import { dModel, D_F_JOBS } from "./d.ts";

const JOBS: Array<{ id: string; model: () => Model<unknown> }> = [
  ...A1A_F_JOBS.map(({ scenario, bounds }, i) => ({ id: `a1a:${i}`, model: () => a1aModel(scenario, bounds) as Model<unknown> })),
  ...D_F_JOBS.map(({ scenario, bounds }, i) => ({ id: `d:${i}`, model: () => dModel(scenario, bounds) as Model<unknown> })),
  ...A1B_F_JOBS.map(({ scenario, bounds }, i) => ({ id: `a1b:${i}`, model: () => a1bModel(scenario, new Set(), bounds) as Model<unknown> })),
];

const proc = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
const arg = proc.argv[2];
const row = arg === undefined ? null : /^\d+$/.test(arg) ? `a1a:${arg}` : arg;
const minutes = Number(proc.argv[3] ?? "240");
if (!(Number.isFinite(minutes) && minutes > 0)) throw new Error(`minutes must be a positive number, not ${JSON.stringify(proc.argv[3])}`);
if (row !== null && !JOBS.some((j) => j.id === row)) throw new Error(`row must be one of ${JOBS.map((j) => j.id).join(", ")}`);
for (const job of JOBS) {
  if (row !== null && job.id !== row) continue;
  try {
    console.log(`row ${job.id}: ${formatStats(check(job.model(), { budget: 1e8, liveness: false, timeLimitMs: minutes * 60_000 }))}`);
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    console.log(`row ${job.id}: ${e.message}`);
    proc.exitCode = 1;
  }
}
