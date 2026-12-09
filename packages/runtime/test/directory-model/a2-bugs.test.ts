// Sub-model A2's seeded bugs (#218 slice 6b′, docs/design/catalog.md §12.1, job `a2-bugs`): the catalog's list for A2
// and one per guard the boot check relies on (gotcha 11), each of which must produce its counterexample within 30 s
// over the S jobs of a2.test.ts.
//
// Each seed searches the S jobs that contain its trigger, safety only (#218, after #382's CI). Every property below is
// a safety invariant (a ghost the invariant reports), which the safety pass alone can raise: the liveness pass can only
// report a deadlock or a livelock, never one of these, so it only spent the budget before the next job. Z2 and rule 2's
// ghosts are set only when `sc.born` (a2.ts `decide`), and the registry's unbound state is a born job's initial state
// only, so bug 33 and `registry-failure-as-none` search the born jobs: the non-born ones cannot reach their trigger, and
// searching them first (safety and liveness, ≈ 6 s each on a laptop) is what pushed bug 33 past its 30 s on CI.

import { describe, expect, test } from "vitest";
import { check, Violation } from "./checker.ts";
import { a2Model, a2SJobs, type A2Bug, type A2Scenario } from "./a2.ts";

const S_BUDGET = 2_500_000;
/** The born S jobs: the only ones whose decision sets the Z2 and rule 2 ghosts. */
const BORN = a2SJobs().filter((sc) => sc.born);

describe("A2 seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[A2Bug, RegExp] | [A2Bug, RegExp, A2Scenario[]]> = [
    // 10 (V1): a root that answers occupancy before its boot check.
    [10, /^I6: the root answered a deciding call before deciding$/],
    // 11 (V8): a bucket without single-flight.
    [11, /^V8: two first contacts for one pair$/],
    // 13 (M3): the boot check awaiting global:main when the evidence cannot decide.
    [13, /^M3: the boot check awaited global:main on a caller's path$/],
    // 14 (M4): `boot_check = pending` treated as decided after a crash.
    [14, /^I6: the root answered a deciding call before deciding$/],
    // 24 (m2): a root that ignores a different root_do_id.
    [24, /^m2: a call with a different root_do_id did not take the reset path$/],
    // 26 (Y2): rule 1 read as "any remembered root_do_id ⇒ reset": the upgrade resets a pre-6b′ root.
    [26, /^Y2: a root that was never wiped took the reset path$/],
    // 32 (Z3): `new` from global:main's missing traces without every bucket's answer.
    [32, /^Z3: refined new while a bucket remembered another identity or held rows with none$/],
    // 33 (Z2): `born` with no registry binding read as undecidable.
    [33, /^Z2: a fresh born state without a registry recorded a loss$/, BORN],
    // The boot check's guards (gotcha 11): an admin read never decides (Y1); one decision per storage lifetime (I6's
    // single flight); an unreadable registry is rule 4, not "none" (AA4); the conservative path records a loss (M3).
    ["admin-decides", /^Y1: an admin read decided$/],
    ["no-single-flight", /^I6: two decisions in one root storage lifetime$/],
    ["registry-failure-as-none", /^rule 2: a born root decided new while the registry recorded another identity$/, BORN],
    ["conservative-no-loss", /^I9: a read that was not lossy missed a bucket holding rows$/],
    // B1 (Opus review A on #379): m2 on a root without a layout only sets restores_lost, so a wrong `new` is never repaired.
    ["m2-no-layout", /^m2: a call with a different root_do_id did not take the reset path$/],
  ];
  test.each(BUGS)("bug %s", (bug, property, jobs = a2SJobs()) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of jobs) {
      try {
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(a2Model(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left), liveness: false });
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        found = e;
        console.log(`seeded bug ${bug}: ${e.property} in ${JSON.stringify(sc)} (${Math.round(performance.now() - t0)} ms)`);
        break;
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });
});
