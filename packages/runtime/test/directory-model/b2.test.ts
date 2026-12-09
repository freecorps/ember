// Sub-model B2's S jobs (#218 slice 5a′, docs/design/catalog.md §12.1): every combination of its four scenario
// dimensions, safety and liveness, and its seeded bugs, each of which must produce its counterexample within 30 s.

import { describe, expect, test } from "vitest";
import { check, Violation } from "./checker.ts";
import { b2Model, b2SJobs, type B2Bug } from "./b2.ts";

const S_BUDGET = 2_500_000;

describe("B2 at S bounds (the gate, the audit log and the scrub)", () => {
  test.each(b2SJobs())("%o: safety and liveness", (sc) => {
    const stats = check(b2Model(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("B2 seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[B2Bug, RegExp]> = [
    // F1: the gate limited to `.e2ee()` schemas.
    [1, /^I1: an unregistered shard committed$/],
    // W1: a gate failure answered with a final result.
    [2, /^I12: a gate failure answered a mutation with a final result$/],
    // Slice 5a′'s refusals (§4.4 layer 1): the scrub ignores an acknowledged loss and the quarantine.
    ["scrub-refusal", /^I8: a shard archived plaintext after the scrub without --accept-directory-loss or a residual$/],
    // Review A on #365, M1: the flip: loss recorded before open (§4.4, §9.1 step 7), and the scrub's migration refusal.
    ["open-before-record", /^§4\.4: the catalog opened with a lossy migration's loss unrecorded/],
    ["scrub-migration", /^I8: a shard archived plaintext after the scrub without --accept-directory-loss or a residual$/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of b2SJobs()) {
      try {
        // A positive time budget per scenario (Mira on #365): past the 30 s the loop stops, and the assertion below names it.
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(b2Model(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left) });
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
