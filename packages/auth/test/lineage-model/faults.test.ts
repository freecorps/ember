/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweeps, stale and duplicate deliveries, audits).
 *
 * This file: the other faults. The rebuild of the empty outbox; a rebuild and a restore; an Auth shard from before #396
 * upgraded anywhere (its old instance's deliveries in flight: a rolling deploy), then restored; users applied before
 * sources were recorded (one homed on another Auth shard), the Auth shard restored to before its own; the generation
 * moving without a restore; the bookmark unreadable for one instance. Every invariant holds. Under a minute.
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore } from "./model.ts";

describe("#396 model: the other faults", () => {
  it("a rebuild of the empty outbox (its numbering restarts): every invariant holds", () => {
    const r = explore(JOBS.rebuild);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(14_510);
    expect(r.counts).toEqual({ "duplicates": 122, "end:self-check": 68, "mint:first": 7, "mint:rebuilt": 113, "mint:self-check": 68, "rebuild": 85, "refused:stale": 12, "refused:tip": 40, "staleDeliveries": 44, "sweeps": 1_690, "switches": 534 });
  }, 120_000);
  it("a restore and a rebuild, in either order: every invariant holds", () => {
    const r = explore(JOBS.restoreAndRebuild);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(408_163);
    expect(r.counts).toEqual({ "bookmark": 441, "duplicates": 1_696, "end:self-check": 811, "mint:first": 897, "mint:generation": 2_132, "mint:rebuilt": 2_602, "mint:self-check": 811, "rebuild": 2_186, "refused:stale": 976, "refused:tip": 464, "restore": 2_974, "staleDeliveries": 7_972, "sweeps": 57_955, "switches": 22_054 });
  }, 120_000);
  it("an Auth shard from before #396 (deliveries without an epoch, rows without `prev`) upgraded anywhere, then restored: every invariant holds", () => {
    const r = explore(JOBS.legacy);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(154_053);
    expect(r.counts).toEqual({ "bookmark": 302, "duplicates": 1_622, "end:self-check": 545, "mint:first": 1_194, "mint:generation": 784, "mint:self-check": 545, "refused:none": 510, "refused:stale": 1_147, "refused:tip": 322, "restore": 1_410, "staleDeliveries": 5_860, "sweeps": 20_036, "switches": 6_288, "upgrade": 100 });
  }, 120_000);
  it("users applied before sources were recorded, one homed on another Auth shard, the Auth shard restored to before its own: every invariant holds", () => {
    const r = explore(JOBS.preSources);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(8_167);
    expect(r.counts).toEqual({ "duplicates": 161, "end:self-check": 35, "mint:first": 438, "mint:self-check": 35, "refused:none": 58, "refused:stale": 16, "refused:tip": 22, "restore": 362, "staleDeliveries": 741, "sweeps": 659, "switches": 314, "upgrade": 22 });
  }, 120_000);
  it("the generation moving without a restore: every invariant holds", () => {
    const r = explore(JOBS.generationMoves);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(14_148);
    expect(r.counts).toEqual({ "duplicates": 146, "end:self-check": 64, "generation moves": 125, "mint:first": 10, "mint:generation": 112, "mint:self-check": 64, "refused:stale": 75, "refused:tip": 44, "staleDeliveries": 287, "sweeps": 1_931, "switches": 578 });
  }, 120_000);
  it("the bookmark unreadable for one instance (fails closed), readable again later: every invariant holds", () => {
    const r = explore(JOBS.unreadable);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(105_604);
    expect(r.counts).toEqual({ "duplicates": 479, "end:self-check": 332, "mint:first": 15, "mint:self-check": 332, "mint:unreadable": 1_010, "readable": 1_044, "refused:stale": 784, "refused:tip": 199, "staleDeliveries": 3_633, "sweeps": 15_714, "switches": 5_669, "unreadable": 125 });
  }, 120_000);
});
