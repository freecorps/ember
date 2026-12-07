// Runs A1a's F jobs (catalog §12.1: weekly, safety only, with partial-order reduction, budget 10⁸ states), one at a
// time under the heavy-suite lock locally: `bun run --cwd packages/runtime test:model:f [row 0..5] [minutes]`. Prints
// each job's statistics; exits non-zero on a violation, when a state leaves the model's vector, or when a job exceeds
// its budget or time. `.github/workflows/model-check.yml` runs every row weekly and on demand. The measured numbers
// and the bounds are in `a1a.ts`'s header.
import { BudgetExceeded, check, formatStats, Violation } from "./checker.ts";
import { a1aModel, A1A_F_JOBS } from "./a1a.ts";

const argv = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
const row = argv.argv[2] === undefined ? null : Number(argv.argv[2]);
const minutes = Number(argv.argv[3] ?? "240");
if (row !== null && !(Number.isInteger(row) && row >= 0 && row < A1A_F_JOBS.length)) throw new Error(`row must be 0..${A1A_F_JOBS.length - 1}`);
for (const [i, { scenario, bounds }] of A1A_F_JOBS.entries()) {
  if (row !== null && i !== row) continue;
  try {
    console.log(`row ${i}: ${formatStats(check(a1aModel(scenario, bounds), { budget: 1e8, liveness: false, timeLimitMs: minutes * 60_000 }))}`);
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    console.log(e.message);
    argv.exitCode = 1;
  }
}
