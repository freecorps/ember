/**
 * Model R's no-move part (#217 c5a2; docs/design/auth-sharding.md §17 c5a, §18, D-52), in CI's `auth model` row:
 * jobs R2 and R3 with `moves: 0` (as revision 6 defines them, both include a move; the move cases stay in the spike for
 * #327), and the seeds they rely on at `moves: 0`, each after its baseline (the correct model passes at the seed's
 * bounds, so the violation found is the seed's). Each job is an exhaustive search with liveness that must complete with
 * no violation, under 2 minutes; each seed must be caught by its expected property.
 */
import { describe, expect, it } from "vitest";
import { check, formatStats, Violation } from "../../../runtime/test/directory-model/checker.ts";
import { JOBS, moveModel, SEEDED, type Bounds, type Bug } from "./model.ts";

/** §18: each job under 2 minutes. */
const JOB_MS = 120_000;
const OPTS = { budget: 5_000_000, por: false, liveness: true, timeLimitMs: JOB_MS };

const noMove = (label: string): Bounds => ({ ...JOBS.find((j) => j.label === label)!.bounds, moves: 0 });

/** The jobs run here: R2 and R3 without their move. */
const RUN = ["R2 one move, org member", "R3 one move, add-member"];
/**
 * The seeds run here, at `moves: 0` (§18: kept only if still caught there). `delete-without-tombstone` and
 * `sync-without-version` are not: with one home, APP's profile sync travels one FIFO pair and cannot reorder, so both
 * pass at their bounds with `moves: 0` (13 and 6 states). They stay in the spike's seeds, with their moves, for #327;
 * c5c's app-side sync check is where an older `uver` and a deleted user are observed without a move.
 */
const RUN_SEEDS: Bug[] = ["refadd-async", "pending-add-drops-row"];

describe("model R without moves (#217 c5a2)", () => {
  for (const label of RUN) {
    it(`${label.split(" ")[0]} with moves: 0: complete, no violation, under ${JOB_MS / 1000} s`, () => {
      const t0 = performance.now();
      const stats = check(moveModel(noMove(label)), OPTS);
      const ms = Math.round(performance.now() - t0);
      console.log(`move model ${label} (moves 0): ${formatStats(stats)}, ${ms} ms`);
      expect(ms).toBeLessThan(JOB_MS);
    });
  }

  for (const bug of RUN_SEEDS) {
    const seed = SEEDED.find((s) => s.bug === bug)!;
    it(`seed ${bug} (${seed.finding}) with moves: 0: the baseline passes, the seed is caught by ${seed.expect}`, () => {
      const bounds = { ...seed.bounds, moves: 0 };
      check(moveModel(bounds), OPTS);
      let caught: unknown;
      try {
        check(moveModel(bounds, bug), OPTS);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Violation);
      const v = caught as Violation;
      console.log(`move model seed ${bug}: ${v.property.split("\n")[0]} [trace of ${v.trace.length - 1} steps]`);
      expect(v.property.startsWith(seed.expect), v.property).toBe(true);
    });
  }
});
