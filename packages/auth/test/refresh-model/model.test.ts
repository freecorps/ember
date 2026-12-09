/**
 * The model check of docs/design/auth-refresh.md §8 (#217 slice b2): every job of `JOBS`, each facet an exhaustive search within
 * its bounds that must find no violation; every seeded bug must produce a counterexample of one of its invariants
 * within 30 s, or the run fails; the masked seeds (one layer of a defence in depth removed) must find nothing.
 *
 * Jobs are partitioned across `model*.test.ts` (`JOB_GROUPS` in `runner.ts`) so Vitest runs them concurrently across cores.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./check.ts";
import { configOf, FACET_NAMES, facetOf, JOBS, MASKED } from "./facets.ts";
import { describeJobs, FACET_MS, JOB_GROUPS } from "./runner.ts";

it("every facet runs in exactly one job", () => {
  expect(JOBS.flatMap(([, fs]) => fs.map((f) => f.name)).sort()).toEqual([...FACET_NAMES].sort());
  expect(JOB_GROUPS.flat().sort()).toEqual(JOBS.map(([name]) => name).sort());
});

describeJobs(JOB_GROUPS[0]!);

describe("masked seeds: each layer of a defence in depth holds alone", () => {
  for (const m of MASKED) {
    it(`faults ${m.faults.join(" + ")} [${m.facet}]: ${m.what}`, () => {
      const r = explore(configOf(facetOf(m.facet), m.faults), { maxMs: FACET_MS });
      expect(r.violation && `${r.violation.inv} ${r.violation.msg}`).toBeNull();
      expect(r.complete).toBe(true);
    });
  }
});

describe("the checker's deadline", () => {
  // A clock that reads 0 for its first `n` calls, then far past any deadline.
  const clock = (n: number) => {
    let calls = 0;
    return () => (++calls <= n ? 0 : 1_000_000);
  };
  const cfg = configOf(facetOf("secrets"));
  const { states } = explore(cfg, { maxMs: 60_000 });

  it("a search whose frontier is exhausted is complete even when it ends past maxMs", () => {
    // t0, then one check before each of the `states` expansions, all on time; the end reads late.
    const r = explore(cfg, { maxMs: 1, now: clock(1 + states) });
    expect(r).toMatchObject({ complete: true, violation: null, states });
    expect(r.ms).toBeGreaterThan(1);
  });

  it("a deadline passed between expansions is a timeout", () => {
    const r = explore(cfg, { maxMs: 1, now: clock(1 + Math.floor(states / 2)) });
    expect(r.complete).toBe(false);
    expect(r.states).toBeLessThan(states + 1);
  });
});
