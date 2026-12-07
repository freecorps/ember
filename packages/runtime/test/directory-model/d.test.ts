// Sub-model D at S bounds (#218 slice 2, docs/design/catalog.md §12.1): the legacy copy, the mirror, the freeze and
// the root's `legacy`, every scenario with safety and liveness (each printing its statistics), the sleep-set reduction
// preserving every reachable state, and the seeded bugs, each of which must produce a counterexample within 30 s.

import { describe, expect, test } from "vitest";
import { check, formatStats, Violation } from "./checker.ts";
import { dModel, dSJobs, D_S, type DBug } from "./d.ts";

const S_BUDGET = 2_500_000;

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

describe("seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[DBug, RegExp]> = [
    [12, /V2\/I11: global:main committed legacy/],
    [54, /EE15\/V5: global:main wrote a legacy row once the threshold was reached/],
    ["copy-groups", /the copy cursor passed .* in no bucket and not quarantined/],
    ["m5", /m5\/I15: .* neither in the legacy table nor queued for the mirror/],
    ["f15", /deadlock|livelock/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of dSJobs()) {
      try {
        check(dModel(sc, D_S, new Set([bug])), { budget: S_BUDGET, timeLimitMs: 30_000 - (performance.now() - t0) });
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
