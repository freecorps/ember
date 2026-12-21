/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweep pages, stale and duplicate deliveries, audits).
 *
 * This file: a restore and a rebuild of the empty outbox, in either order (the largest job). Every invariant holds.
 * Under a minute on the dev laptop.
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore } from "./model.ts";

describe("#396 model: a restore and a rebuild", () => {
  it("in either order: every invariant holds", () => {
    const r = explore(JOBS.restoreAndRebuild);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(762_878);
    expect(r.counts).toEqual({ "bookmark": 503, "duplicates": 1_726, "end:self-check": 826, "mint:first": 1_367, "mint:generation": 2_891, "mint:rebuilt": 2_970, "mint:self-check": 826, "rebuild": 2_384, "refused:stale": 976, "refused:tip": 474, "restore": 4_140, "staleDeliveries": 8_213, "sweeps": 176_722, "switches": 22_054 });
  }, 300_000);
});
