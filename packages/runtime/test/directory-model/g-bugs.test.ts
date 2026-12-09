// Sub-model G's seeded bugs (#218 slice 7a′1, docs/design/catalog.md §12.1): the catalog's list for G (43, 44, 48, 49,
// 50, 55) and one per guard of `ShardReports` the list does not cover (gotcha 11), each of which must produce its
// counterexample within 30 s over the S jobs of g.test.ts. 48 and 55 run twice: with the direct FF1 check, and with it
// left out, so liveness alone finds them as §12.1 lists them (55 only in the migration job).

import { describe, expect, test } from "vitest";
import { check, Violation } from "./checker.ts";
import { gModel, gSJobs, type GBug } from "./g.ts";

const S_BUDGET = 2_500_000;
const I16 = /^I16: a report produced before the restore was applied after its fence committed$/;
const EE7 = /^EE7: a pair sent that is not above every pair sent before$/;
const FF1 = /^FF1: dir_report_due cleared by something other than an applied answer above dir_report_due_from$/;
const UNFENCED = /^rule 2: a restore applied neither fenced nor logged unfenced$/;
const LIVENESS = /^liveness: a non-goal state with no progress step enabled \(deadlock\)$/;

describe("G seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[GBug, boolean, RegExp]> = [
    // 43 (CR8, DD13): the bucket orders reports by seq alone.
    [43, true, I16],
    // 44 (DD13, EE14): the reserved instance sends and adopts after its fence.
    [44, true, I16],
    // 48 (EE6): a refused answer clears the flag.
    [48, true, FF1],
    [48, false, LIVENESS],
    // 49 (EE7): every refusal adopted, the counter restarted.
    [49, true, EE7],
    // 50 (FF2): no post-restore fence.
    [50, true, LIVENESS],
    // 55 (FF1): any applied answer clears the flag.
    [55, true, FF1],
    [55, false, LIVENESS],
    // The guards (gotcha 11): rule 1's seq persisted before the send; rule 2a's answer adopted.
    ["seq-after-send", true, EE7],
    ["fence-no-adopt", true, LIVENESS],
    // The guards 7a′1 added: the fence raises the epoch (rule 2); the restore fenced or logged unfenced (rule 2, EE13);
    // rule 2a retried until a call succeeds.
    ["fence-no-raise", true, I16],
    ["no-pre-fence", true, UNFENCED],
    ["refence-no-retry", true, LIVENESS],
  ];
  test.each(BUGS)("bug %s (FF1 check %s)", (bug, ff1Check, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const job of gSJobs()) {
      try {
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(gModel(job, new Set([bug]), { ff1Check }), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left) });
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        found = e;
        break;
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });

  // Each half of 44 alone is not a violation (g.ts's header): either guard keeps I16, FF1 and EE7, and only both
  // removed (44) are caught. Checked to the end, so a change that makes one alone matter is seen here.
  test.each(["reserved-adopts", "reserved-sends"] as const)("%s alone: no counterexample at S bounds", (bug) => {
    for (const job of gSJobs()) expect(check(gModel(job, new Set([bug])), { budget: S_BUDGET, timeLimitMs: 60_000 }).states).toBeGreaterThan(0);
  });
});
