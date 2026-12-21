/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweeps, stale and duplicate deliveries, audits).
 *
 * This file: the restore of an Auth shard. Its generation moves (`restore`): every invariant holds (Ember's own restore,
 * `c7`, has its file). Its generation misses it, outside Ember (`stuck`): no row is lost and the epoch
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
    expect(r.states).toBe(556_118);
    expect(r.counts).toEqual({ "bookmark": 671, "duplicates": 1_664, "end:self-check": 1_118, "mint:first": 1_220, "mint:generation": 3_070, "mint:self-check": 1_118, "refused:stale": 1_107, "refused:tip": 610, "restore": 3_039, "staleDeliveries": 5_908, "sweeps": 120_780, "switches": 12_884 });
  }, 300_000);
  it("a restore the generation misses, outside Ember: I-drop and I-mono hold (no row lost, no epoch back)", () => {
    const r = explore(JOBS.stuck);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(267_811);
    expect(r.counts).toEqual({ "bookmark": 671, "duplicates": 1_807, "end:refused": 246, "end:self-check": 906, "mint:first": 1_220, "mint:refused": 246, "mint:self-check": 906, "refused:key": 4, "refused:stale": 596, "refused:tip": 572, "restore": 3_039, "staleDeliveries": 5_327, "sweeps": 52_326, "switches": 5_879 });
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
