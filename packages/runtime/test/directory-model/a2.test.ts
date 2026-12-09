// Sub-model A2's S jobs (#218 slice 6b′, docs/design/catalog.md §12.1): `born` × `global:main`'s evidence, safety and
// liveness, and its seeded bugs (the catalog's list for A2 and one per guard the boot check relies on), each of which
// must produce its counterexample within 30 s.

import { describe, expect, test } from "vitest";
import { check, Violation } from "./checker.ts";
import { a2Model, a2SJobs, type A2Bug } from "./a2.ts";

const S_BUDGET = 2_500_000;

describe("A2 at S bounds (occupancy and the root's boot check)", () => {
  test.each(a2SJobs())("%o: safety and liveness", (sc) => {
    const stats = check(a2Model(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("A2 seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[A2Bug, RegExp]> = [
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
    [33, /^Z2: a fresh born state without a registry recorded a loss$/],
    // The boot check's guards (gotcha 11): an admin read never decides (Y1); one decision per storage lifetime (I6's
    // single flight); an unreadable registry is rule 4, not "none" (AA4); the conservative path records a loss (M3).
    ["admin-decides", /^Y1: an admin read decided$/],
    ["no-single-flight", /^I6: two decisions in one root storage lifetime$/],
    ["registry-failure-as-none", /^rule 2: a born root decided new while the registry recorded another identity$/],
    ["conservative-no-loss", /^I9: a read that was not lossy missed a bucket holding rows$/],
    // B1 (Opus review A on #379): m2 on a root without a layout only sets restores_lost, so a wrong `new` is never repaired.
    ["m2-no-layout", /^m2: a call with a different root_do_id did not take the reset path$/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of a2SJobs()) {
      try {
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(a2Model(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left) });
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        found = e;
        break;
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });
});
