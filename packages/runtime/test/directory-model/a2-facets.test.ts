// Sub-model A2's facets (#218 slice 6b′, job `a2-facets`): the abort facet (Gitar and review B on #379: `migrate
// --abort`'s steps against the buckets' re-assertion and the faults, safety and liveness) and the mismatch facet (review
// B, nm1: a registry that names another layout than the secret, safety only), with the seeded bugs of the guards that
// keep an aborted or disagreeing layout from being adopted. A2 as first built had neither, so it could not see either
// bug (gotcha 11).

import { describe, expect, test } from "vitest";
import { check, Violation, type CheckOptions } from "./checker.ts";
import { a2AbortJobs, a2MismatchJobs, a2Model, type A2Bug, type A2Scenario } from "./a2.ts";

const S_BUDGET = 2_500_000;

describe("A2's abort facet at S bounds", () => {
  test.each(a2AbortJobs())("%o: safety and liveness", (sc) => {
    const stats = check(a2Model(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("A2's mismatch facet at S bounds", () => {
  // Safety only: a root holding `dir_mismatch` refuses every call until the operator repairs the secret or the registry,
  // so it is not live by design; the repair is directory-root-loss.test.ts's.
  test.each(a2MismatchJobs())("%o: safety", (sc) => {
    const stats = check(a2Model(sc), { budget: S_BUDGET, timeLimitMs: 60_000, liveness: false });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("A2's facets, seeded bugs (each must produce a counterexample within 30 s)", () => {
  const ABORT = /^abort: a layout was adopted while migrate --abort undid it$/;
  const MISMATCH = /^nm1: a layout was adopted while the registry read named another$/;
  const BUGS: Array<[A2Bug, RegExp, A2Scenario[], Partial<CheckOptions>]> = [
    // No guard at all (the first head): a bucket's boot re-assertion, carrying this root's own identity, re-adopts.
    ["abort-unguarded", ABORT, a2AbortJobs(), {}],
    // The tombstone alone: lost with the root's storage mid-abort, then the boot check re-adopts the bucket's record.
    ["abort-no-registry", ABORT, a2AbortJobs(), {}],
    // Review B, NB1: re-adoption ignores `dir_aborted`. A rollback re-binds the migration's secret and the answer's
    // registry read fails: the tombstone is the only guard left.
    ["abort-ignores-tombstone", ABORT, a2AbortJobs(), {}],
    // Review B, nm1: the re-adoption (m2's reset path, or the conservative one) skips the registry's disagreement.
    ["readopt-ignores-registry", MISMATCH, a2MismatchJobs(), { liveness: false }],
    // The boot check's adoption skips it.
    ["decide-ignores-registry", MISMATCH, a2MismatchJobs(), { liveness: false }],
  ];
  test.each(BUGS)("bug %s", (bug, property, jobs, opts) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of jobs) {
      try {
        const left = 30_000 - (performance.now() - t0);
        if (left <= 0) break;
        check(a2Model(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: Math.max(1_000, left), ...opts });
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
