import { describe, expect, it } from "vitest";
import { explore } from "./check.ts";
import { BUGS, configOf, facetOf } from "./facets.ts";
import { BUG_MS, describeJobs, JOB_GROUPS } from "./runner.ts";

describeJobs(JOB_GROUPS[3]!);

describe("seeded bugs (§8): each produces a counterexample within 30 s", () => {
  for (const b of BUGS) {
    it(`bug ${b.n} [${b.facet}]: ${b.what}`, () => {
      const r = explore(configOf(facetOf(b.facet), b.faults ?? [b.n]), { maxMs: BUG_MS });
      expect(r.violation, `${r.states} states in ${r.ms} ms, ${r.complete ? "complete" : "timed out"}`).not.toBeNull();
      expect(b.breaks).toContain(r.violation!.inv);
    });
  }
});
