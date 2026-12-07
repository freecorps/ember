// Sub-model D at S bounds (#218 slice 2, docs/design/catalog.md §12.1): the legacy copy, the mirror, the freeze and
// the root's `legacy`, every scenario with safety and liveness (each printing its statistics), the sleep-set reduction
// preserving every reachable state, and the seeded bugs, each of which must produce a counterexample (30 s per
// scenario, each with its own limit).

import { describe, expect, test } from "vitest";
import { BudgetExceeded, check, formatStats, Violation } from "./checker.ts";
import { dModel, dSJobs, D_S, type DBug, type DScenario } from "./d.ts";

/**
 * D's S budget: the rollback × freeze job runs unreduced (5.37·10⁶ states, measured; d.ts's header), above the
 * 2.5·10⁶ the other sub-models' S jobs use, so D states its own (§12.1: a job over its budget is reduced or re-budgeted
 * in a stated way).
 */
const S_BUDGET = 6_000_000;

describe("sleep-set reduction (safety pass)", () => {
  test.each(dSJobs().filter((sc) => sc.version === "none"))("prunes transitions, never states: D %o", (sc) => {
    const off = check(dModel(sc, D_S), { budget: S_BUDGET, por: false, liveness: false });
    const on = check(dModel(sc, D_S), { budget: S_BUDGET, por: true, liveness: false });
    expect(on.states).toBe(off.states);
    expect(on.transitions).toBeLessThan(off.transitions);
  });
});

describe("D at S bounds (copy, mirror, freeze, root legacy; one crash)", () => {
  test.each(dSJobs())("%o: safety and liveness", (sc) => {
    const stats = check(dModel(sc, D_S), { budget: S_BUDGET });
    console.log(formatStats(stats));
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("seeded bugs (each must produce a counterexample; 30 s per scenario)", () => {
  // Each bug's scenarios in order: f15's deadlock needs new code to boot again (the rollback's roll forward finds it
  // first); the others show in the first scenario. A scenario that runs out of time is reported, and the next one runs.
  const ROLLBACK_FIRST = [...dSJobs().filter((sc) => sc.version === "rollback"), ...dSJobs().filter((sc) => sc.version === "none")];
  const BUGS: Array<[DBug, RegExp, DScenario[]]> = [
    [12, /V2\/I11: global:main committed legacy/, dSJobs()],
    [54, /EE15\/V5: global:main wrote a legacy row once the threshold was reached/, dSJobs()],
    ["copy-groups", /the copy cursor passed .* in no bucket and not quarantined/, dSJobs()],
    ["m5", /m5\/I15: .* neither in the legacy table nor queued for the mirror/, dSJobs()],
    ["f15", /deadlock|livelock/, ROLLBACK_FIRST],
    ["b1-skip", /V12: a registration was acked without its legacy row/, dSJobs()],
    ["boot-arm", /deadlock|livelock/, dSJobs()],
    ["boot-pending", /deadlock|livelock/, dSJobs()],
  ];
  test.each(BUGS)("bug %s", (bug, property, order) => {
    let found: Violation | null = null;
    const misses: string[] = [];
    const t0 = performance.now();
    for (const sc of order) {
      try {
        check(dModel(sc, D_S, new Set([bug])), { budget: S_BUDGET, timeLimitMs: 30_000 });
        misses.push(`${sc.version} / ${sc.extra}: none`);
      } catch (e) {
        if (e instanceof Violation) {
          found = e;
          break;
        }
        if (!(e instanceof BudgetExceeded)) throw e;
        misses.push(`${sc.version} / ${sc.extra}: ${e.message}`);
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak (${misses.join("; ")})`).not.toBeNull();
    expect(found!.property).toMatch(property);
    console.log(`seeded bug ${bug}: ${found!.property} (${found!.trace.length - 1} steps, ${Math.round(performance.now() - t0)} ms${misses.length ? `, after ${misses.join("; ")}` : ""})`);
  });
});
