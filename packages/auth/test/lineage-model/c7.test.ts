/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweep pages, stale and duplicate deliveries, audits).
 *
 * This file: Ember's own restore of an Auth shard (#217 c7, not built): the generation misses it, and the finish step
 * mints and announces to every app shard. Every invariant holds. Under a minute on the dev laptop.
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore } from "./model.ts";

describe("#396 model: Ember's own restore of an Auth shard", () => {
  it("the generation missing it, minting and announcing in its finish step: every invariant holds", () => {
    const r = explore(JOBS.c7);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(596_335);
    expect(r.counts).toEqual({ "bookmark": 671, "duplicates": 1_678, "end:self-check": 1_198, "mint:first": 26, "mint:generation": 2_869, "mint:self-check": 1_198, "refused:stale": 1_259, "refused:tip": 652, "restore": 2_869, "staleDeliveries": 6_027, "sweeps": 129_657, "switches": 14_005 });
  }, 300_000);
});
