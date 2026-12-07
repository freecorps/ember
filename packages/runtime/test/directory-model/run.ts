// Runs A1a's F jobs (catalog §12.1: weekly, safety only, with partial-order reduction, budget 10⁸ states), one at a
// time under the heavy-suite lock: `bun run --cwd packages/runtime test:model:f [row 0..5] [minutes]`. Prints each job's
// statistics; exits non-zero on a violation or when a job exceeds its budget or time. No CI row runs them yet.
// Measured in slice 1 (#218, one laptop, 6 GB heap): rows 0, 1 and 4 finish (2.8·10⁵, 2.1·10⁴ and 2.2·10⁶ states, the
// last in 176 s and 2 GB); the two rollback rows (2 and 5) do not fit: row 2 runs out of memory after 14 min and row 5
// passes 20 min. The checker keeps each state as JSON in the frontier and each sleep set as a set of label strings,
// far above §12.1's ≈ 37 B per state; a compact state encoding is the stated reduction before a weekly F run.
import { BudgetExceeded, check, formatStats, Violation } from "./checker.ts";
import { a1aModel, A1A_F, A1A_F_JOBS } from "./a1a.ts";

const argv = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
const row = argv.argv[2] === undefined ? null : Number(argv.argv[2]);
const minutes = Number(argv.argv[3] ?? "240");
for (const [i, sc] of A1A_F_JOBS.entries()) {
  if (row !== null && i !== row) continue;
  try {
    console.log(formatStats(check(a1aModel(sc, A1A_F), { budget: 1e8, liveness: false, timeLimitMs: minutes * 60_000 })));
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    console.log(e.message);
    argv.exitCode = 1;
  }
}
