/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweeps, stale and duplicate deliveries, audits).
 *
 * This file: the restore of an Auth shard. Its generation moves (`restore`), or Ember's own restore mints in its finish
 * step (`c7`): every invariant holds. Its generation misses it, outside Ember (`stuck`): no row is lost and the epoch
 * never goes back, and the two residuals the design names are reached (a reconcile read in the erased window applied
 * after it; erased rows kept until the next row). Under a minute on the dev laptop.
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore } from "./model.ts";

describe("#396 model: a restore of the Auth shard", () => {
  it("its generation moves (U created, updated, deleted; one bookmark and one restore anywhere): every invariant holds", () => {
    const r = explore(JOBS.restore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(301_149);
    expect(r.counts).toEqual({ "bookmark": 501, "duplicates": 1_626, "end:self-check": 1_088, "mint:first": 870, "mint:generation": 2_239, "mint:self-check": 1_088, "refused:stale": 1_107, "refused:tip": 592, "restore": 2_191, "staleDeliveries": 5_720, "sweeps": 39_449, "switches": 12_884 });
  }, 120_000);
  it("Ember's own restore, the generation missing it, minting and announcing in its finish step: every invariant holds", () => {
    const r = explore(JOBS.c7);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(322_141);
    expect(r.counts).toEqual({ "bookmark": 501, "duplicates": 1_640, "end:self-check": 1_168, "mint:first": 26, "mint:generation": 2_042, "mint:self-check": 1_168, "refused:stale": 1_259, "refused:tip": 634, "restore": 2_042, "staleDeliveries": 5_839, "sweeps": 42_398, "switches": 14_005 });
  }, 120_000);
  it("a restore the generation misses, outside Ember: I-drop and I-mono hold (no row lost, no epoch back)", () => {
    const r = explore(JOBS.stuck);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(153_241);
    expect(r.counts).toEqual({ "bookmark": 501, "duplicates": 1_788, "end:refused": 153, "end:self-check": 865, "mint:first": 870, "mint:refused": 153, "mint:self-check": 865, "refused:key": 4, "refused:stale": 497, "refused:tip": 539, "restore": 2_191, "staleDeliveries": 5_104, "sweeps": 16_731, "switches": 5_879 });
  }, 120_000);

  it("the same, I-final: the residual is reached (a reconcile read before the restore, applied after it, under the same epoch)", () => {
    const r = explore(JOBS.stuckFinal);
    expect(r.failing?.violations[0]).toMatch(/^I-final: T holds \{"W":1\}, the homes have \{"U":2,"W":1\}/);
    expect(r.failing!.path.slice(-2)).toEqual(["read U", "restore"]);
  }, 60_000);

  it("the same, I-quiescent: the residual is reached (the erased rows stay until the next row to the app shard)", () => {
    const r = explore(JOBS.stuckQuiescent);
    expect(r.failing?.violations[0]).toMatch(/^I-quiescent: T holds \{"U":2\}, the homes have \{"U":1\}/);
  }, 60_000);
});
