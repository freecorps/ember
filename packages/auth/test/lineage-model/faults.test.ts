/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweeps, stale and duplicate deliveries, audits).
 *
 * This file: the other faults. The rebuild of the empty outbox (with a restore: `rebuild.test.ts`); an Auth shard from before #396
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
    expect(r.states).toBe(26_217);
    expect(r.counts).toEqual({ "duplicates": 122, "end:self-check": 68, "mint:first": 7, "mint:rebuilt": 123, "mint:self-check": 68, "rebuild": 91, "refused:stale": 12, "refused:tip": 40, "staleDeliveries": 44, "sweeps": 5_106, "switches": 534 });
  }, 120_000);
  it("an Auth shard from before #396 (deliveries without an epoch, rows without `prev`) upgraded anywhere, then restored: every invariant holds", () => {
    const r = explore(JOBS.legacy);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(264_800);
    expect(r.counts).toEqual({ "bookmark": 304, "duplicates": 1_652, "end:self-check": 560, "mint:first": 1_358, "mint:generation": 866, "mint:self-check": 560, "refused:none": 510, "refused:stale": 1_147, "refused:tip": 332, "restore": 1_641, "staleDeliveries": 5_912, "sweeps": 60_265, "switches": 6_288, "upgrade": 100 });
  }, 120_000);
  it("users applied before sources were recorded, one homed on another Auth shard, the Auth shard restored to before its own: every invariant holds", () => {
    const r = explore(JOBS.preSources);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(18_730);
    expect(r.counts).toEqual({ "duplicates": 161, "end:self-check": 35, "mint:first": 818, "mint:self-check": 35, "refused:none": 58, "refused:stale": 16, "refused:tip": 22, "restore": 709, "staleDeliveries": 867, "sweeps": 4_014, "switches": 339, "upgrade": 22 });
  }, 120_000);
  it("the generation moving without a restore: every invariant holds", () => {
    const r = explore(JOBS.generationMoves);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(24_975);
    expect(r.counts).toEqual({ "duplicates": 152, "end:self-check": 67, "generation moves": 126, "mint:first": 10, "mint:generation": 113, "mint:self-check": 67, "refused:stale": 75, "refused:tip": 46, "staleDeliveries": 289, "sweeps": 5_780, "switches": 578 });
  }, 120_000);
  it("the bookmark unreadable for one instance (fails closed), readable again later: every invariant holds", () => {
    const r = explore(JOBS.unreadable);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(193_075);
    expect(r.counts).toEqual({ "duplicates": 516, "end:self-check": 347, "mint:first": 15, "mint:self-check": 347, "mint:unreadable": 1_191, "readable": 1_121, "refused:stale": 784, "refused:tip": 209, "staleDeliveries": 3_721, "sweeps": 46_872, "switches": 5_669, "unreadable": 126 });
  }, 120_000);
});
