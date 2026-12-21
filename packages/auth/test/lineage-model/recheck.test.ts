/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweep pages, stale and duplicate deliveries, audits).
 *
 * This file: the #396 re-check's cases. An app shard holding a mark from before #396, with no epoch and no key (as the
 * upgrade leaves it): its Auth shard restored to before that mark's row and writing a new user, whose row lands on the
 * mark (`preSourcesNew`); the same with the app shard restored to that mark and audited (`preSourcesAppRestore`). Every
 * invariant holds. Seeds, each caught: a null key at the mark trusted (0710a0f1's rule, I-drop: the re-check's trace,
 * replayed); the audit trusting a null-epoch mark while the lineage is `first` (I-final); the app shard's restore keeping
 * a null-epoch mark adoptable by `first` (I-final: the model's find in this round, fixed by `UNKNOWN_LINEAGE`).
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore, replay, type ModelOptions, type Seed } from "./model.ts";

describe("#396 model: a mark from before #396 (no epoch, no key)", () => {
  it("the Auth shard restored to before that mark's row, then a new user: every invariant holds", () => {
    const r = explore(JOBS.preSourcesNew);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(28_335);
    expect(r.counts).toEqual({ "duplicates": 27, "end:self-check": 36, "mint:first": 288, "mint:self-check": 36, "refused:none": 15, "refused:nullKey": 26, "refused:stale": 34, "refused:tip": 3, "restore": 276, "staleDeliveries": 312, "sweeps": 3_520, "switches": 222, "upgrade": 7 });
  }, 120_000);
  it("the same, the app shard restored to that mark and audited: every invariant holds", () => {
    const r = explore(JOBS.preSourcesAppRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(237_249);
    expect(r.counts).toEqual({ "audit:all": 8_703, "audit:mark": 1_869, "end:self-check": 114, "mint:first": 2_688, "mint:self-check": 114, "refused:none": 43, "refused:nullKey": 28, "refused:stale": 36, "restore": 1_608, "staleDeliveries": 911, "sweeps": 32_032, "switches": 2_110, "T bookmark": 802, "T restore": 908, "upgrade": 38 });
  }, 120_000);
});

describe("#396 model: the re-check's traces, replayed", () => {
  // The upgrade, S restored to before row 1 (it mints `first`), V created (seq 1, `prev` 0), sent before any
  // announcement, delivered: it lands on T's mark 1, recorded before #396 with no key.
  const nullKey = ["upgrade", "restore", "w V+", "send", "deliver 2/1/[1]"];
  it("a null key at the mark trusted (0710a0f1): the row passed over as a duplicate and acknowledged, never recorded", () => {
    expect(replay(JOBS.preSourcesNew, { nullKeyTrusted: true }, nullKey)[0]).toMatch(/^I-drop: row 2 \(V, seq 1, uver 1\) deleted at 1, never recorded/);
  });
  it("refused `rewound`: every invariant holds", () => {
    expect(replay(JOBS.preSourcesNew, {}, nullKey)).toEqual([]);
  });
  // T's bookmark (mark 1, no epoch), S's `first` announced, S restored to before U, V sent under its new `first`, T
  // switched and recorded it, then T restored to its bookmark: its next `first` row would be adopted, U never reconciled.
  const appRestore = ["upgrade", "T bookmark", "pass", "restore", "w V+", "send", "deliver 1/1/announce@1", "deliver 2/2/[1]", "T restore"];
  it("the app shard's restore keeping the mark adoptable: U, erased by the Auth shard's restore, stays", () => {
    expect(replay(JOBS.preSourcesAppRestore, { noUnknownLineage: true }, appRestore)[0]).toMatch(/^I-final: T holds \{"U":1,"V":1,"W":1,"X":1\}, the homes have \{"V":1,"W":1,"X":1\}/);
  });
  it("the mark's lineage unknown after the restore (the next lineage switches): every invariant holds", () => {
    expect(replay(JOBS.preSourcesAppRestore, {}, appRestore)).toEqual([]);
  });
});

describe("#396 model: the re-check's seeds, each caught at its shortest path", () => {
  const seeds: Array<[string, Seed, ModelOptions, RegExp]> = [
    ["a null key at the mark trusted (0710a0f1)", { nullKeyTrusted: true }, JOBS.preSourcesNew, /^I-drop: row \d+ \(W, seq 1, uver 1\) deleted at 1, never recorded/],
    ["the audit trusting a null-epoch mark while the lineage is `first` (0710a0f1)", { auditTrustsFirst: true }, JOBS.preSourcesAppRestore, /^I-final: T holds \{"W":1,"X":1\}, the homes have \{"V":1,"W":1,"X":1\}/],
    ["the app shard's restore keeping a null-epoch mark adoptable", { noUnknownLineage: true }, JOBS.preSourcesAppRestore, /^I-final: T holds \{"U":1,"V":1,"W":1,"X":1\}, the homes have \{"V":1,"W":1,"X":1\}/],
  ];
  for (const [name, seed, o, caught] of seeds) {
    it(`caught: ${name}`, () => {
      const r = explore(o, seed);
      expect(r.failing).not.toBeNull();
      expect(r.failing!.violations.some((v) => caught.test(v)), r.failing!.violations.join("\n")).toBe(true);
    }, 60_000);
  }
});
