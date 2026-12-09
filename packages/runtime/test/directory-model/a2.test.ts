// Sub-model A2's S jobs (#218 slice 6b′, docs/design/catalog.md §12.1, job `a2`): `born` × `global:main`'s evidence,
// safety and liveness. Its seeded bugs are job `a2-bugs` (a2-bugs.test.ts), its abort and mismatch facets job
// `a2-facets` (a2-facets.test.ts): split so each CI job stays well under the 2-minute ceiling (review B on #379, nm2).

import { describe, expect, test } from "vitest";
import { check } from "./checker.ts";
import { a2Model, a2SJobs } from "./a2.ts";

const S_BUDGET = 2_500_000;

describe("A2 at S bounds (occupancy and the root's boot check)", () => {
  test.each(a2SJobs())("%o: safety and liveness", (sc) => {
    const stats = check(a2Model(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});
