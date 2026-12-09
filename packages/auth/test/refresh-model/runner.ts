import { describe, expect, it } from "vitest";
import { explore } from "./check.ts";
import { configOf, JOBS } from "./facets.ts";

/** Per facet: the search must complete well within it (a facet that grows past it has outgrown its bounds). */
export const FACET_MS = 60_000;
/** §8: each job under 2 minutes. */
export const JOB_MS = 120_000;
/** §8: each seeded bug within 30 s. */
export const BUG_MS = 30_000;

/** Partition of `JOBS` across Vitest test files so every job runs in parallel across CPU cores. */
export const JOB_GROUPS: readonly (readonly string[])[] = [
  ["protocol", "get-session"],
  ["keys", "boots"],
  ["assembly", "sequences"],
  ["actors"],
];

export function describeJobs(jobNames: readonly string[]): void {
  const byName = new Map(JOBS);
  for (const job of jobNames) {
    const facets = byName.get(job);
    if (!facets) throw new Error(`unknown model job ${JSON.stringify(job)}`);
    describe(`${job} job`, () => {
      let total = 0;
      for (const f of facets) {
        it(`${f.name}: complete, no violation`, () => {
          const r = explore(configOf(f), { maxMs: FACET_MS });
          total += r.ms;
          console.log(`model ${job}/${f.name}: ${r.states} states, ${r.ms} ms`);
          expect(r.violation && `${r.violation.inv} ${r.violation.msg}\n  ${r.violation.trace.join("\n  ")}`).toBeNull();
          expect(r.complete, `${f.name}: ${r.states} states in ${r.ms} ms, incomplete`).toBe(true);
        });
      }
      it(`under ${JOB_MS / 1000} s in all`, () => {
        expect(total).toBeLessThan(JOB_MS);
      });
    });
  }
}
