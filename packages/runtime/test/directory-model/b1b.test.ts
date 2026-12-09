// Sub-model B1b's S jobs (#218 slice 5a′, docs/design/catalog.md §12.1): every loss script and the two unseen-failure
// jobs, each with safety and liveness; the unseen-failure jobs' required witness (DD12: the model must reach an ack
// that lands while a shard holds a retry whose failure left the record unchanged); and the seeded bugs, each of which
// must produce its counterexample within 30 s at S bounds or the run fails.

import { describe, expect, test } from "vitest";
import { check, formatStats, Violation } from "./checker.ts";
import { b1bModel, b1bSJobs, type B1bBug } from "./b1b.ts";

const S_BUDGET = 2_500_000;

describe("B1b at S bounds (losses and acks)", () => {
  test.each(b1bSJobs())("%o: safety and liveness", (sc) => {
    const stats = check(b1bModel(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    console.log(formatStats(stats));
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });

  test.each(b1bSJobs().filter((sc) => sc.unseen))("%o: the residual's witness is reached (DD12)", (sc) => {
    let found: Violation | null = null;
    try {
      check(b1bModel(sc, new Set(), { witness: true }), { budget: S_BUDGET, liveness: false, timeLimitMs: 30_000 });
    } catch (e) {
      if (!(e instanceof Violation)) throw e;
      found = e;
    }
    expect(found?.property).toBe("witness: an ack landed while a shard held a retry whose failure left the record unchanged (DD12)");
  });
});

describe("B1b seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[B1bBug, RegExp]> = [
    // F2: an ack that skips the per-version check.
    [3, /^I7: a loss acknowledged while an active version does not carry it$/],
    // V9: a loss record without the cause check (a re-run after a crash allocates again).
    [5, /^I7: two loss numbers for one cause$/],
    // F8: the runtime allocates in DO storage with the registry bound.
    [9, /^I7: loss \d names two causes \(two allocators\)$|^I7: .* has two numbers \(two allocators\)$/],
    // m10: an ack that ignores the shed rule.
    [21, /^I1: a shard active in the holding period is missing after the ack$/],
    // Z3: the late re-assertion leaves an acknowledged conservative loss refined `new`.
    [31, /^Z3\/I8: the scrub is allowed after the evidence of a reset$/],
    // BB5: no pull of a registry ack the root has not received.
    [36, /^liveness: a non-goal state with no progress step enabled \(deadlock\)$/],
    // CR3: a failed re-registration and its later success leave no record.
    [38, /^I1: a shard active in the holding period is missing after the ack$/],
    // DD1: a call after the stop restarts the watch, so the bump's loss never becomes ackable.
    [41, /^liveness: a cycle of progress steps outside the goal states \(livelock\)$/],
    // EE9: the progress read without t0.
    [52, /^I1: a shard active in the holding period is missing after the ack$/],
    // EE10: the stop check before the gap check.
    [53, /^I1: a shard active in the holding period is missing after the ack$/],
    // Review A B2 on #367: a registered shard's re-registration without `rereg`, its row lost: its failure and its late
    // retry go unrecorded, as a first registration's.
    [63, /^I1: a shard active in the holding period is missing after the ack$/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of b1bSJobs()) {
      try {
        // A positive time budget per scenario (Mira on #365): past the 30 s the loop stops, and the assertion below names it.
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(b1bModel(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left) });
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        found = e;
        break;
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
    console.log(`seeded bug ${bug}: ${found!.property} (${found!.trace.length - 1} steps, ${Math.round(performance.now() - t0)} ms)`);
  });
});
