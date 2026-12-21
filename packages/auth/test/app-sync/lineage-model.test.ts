/**
 * #396's model (`lineage-model.ts`): an Auth shard's outbox lineage under a point-in-time restore and the rebuild of its
 * empty outbox, every reachable state explored, with I-drop checked after each recording and I-final (a later write,
 * everything completed: T holds S's state) from every state. Each mechanism is shown to run (restores, rebuilds, epoch
 * switches, stale and duplicate deliveries), and each seeded bug is caught by the invariant it breaks:
 *
 * - `noEpochInMark` (#396 seed 1, today's rule): the restored or rebuilt numbering is acknowledged as duplicates (I-drop);
 * - `noReconcile` (#396 seed 2): the mark restarts, but a user the restore erased stays on T (I-final);
 * - `noUverReset`: the reconcile's answer, at or below the `uver` T applied in the erased lineage, is dropped (I-final);
 * - `noCas`: an answer read before a second epoch switch lands on the marker that switch wrote (I-final).
 *
 * Timing on the dev laptop: ≈ 4 s, 3 s, 0.1 s and 12 s for the four explorations, the seeds well under 1 s each.
 */
import { describe, expect, it } from "vitest";
import { explore, type ModelOptions, type Seed } from "./lineage-model.ts";

const RESTORE: ModelOptions = { script: ["U+", "U~", "U-"], restore: true, sends: 3, batch: 2 };
const RESTORE_TWO: ModelOptions = { script: ["U+", "V+", "U~", "U-"], restore: true, sends: 2, batch: 2 };
const REBUILD: ModelOptions = { script: ["U+", "U~", "U-"], rebuild: true, sends: 3, batch: 2 };
const BOTH: ModelOptions = { script: ["U+", "U~", "U-"], restore: true, rebuild: true, sends: 3, batch: 2 };

describe("the outbox lineage epoch: every reachable state", () => {
  it("a restore (U created, updated, deleted; one bookmark and one restore anywhere): every invariant held", () => {
    const r = explore(RESTORE);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(58_959);
    expect(r.counts).toEqual({ restores: 475, rebuilds: 0, switches: 3_979, staleDeliveries: 3_226, duplicates: 809 });
  }, 60_000);

  it("a restore with two users (V created between U's create and its update): every invariant held", () => {
    const r = explore(RESTORE_TWO);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(42_809);
    expect(r.counts).toEqual({ restores: 253, rebuilds: 0, switches: 923, staleDeliveries: 960, duplicates: 160 });
  }, 60_000);

  it("a rebuild of the empty outbox (its numbering restarts): every invariant held", () => {
    const r = explore(REBUILD);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(2_242);
    expect(r.counts).toEqual({ restores: 0, rebuilds: 59, switches: 92, staleDeliveries: 46, duplicates: 66 });
  }, 60_000);

  it("a restore and a rebuild, in either order: every invariant held", () => {
    const r = explore(BOTH);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(190_518);
    expect(r.counts).toEqual({ restores: 3_622, rebuilds: 2_818, switches: 13_323, staleDeliveries: 10_500, duplicates: 1_938 });
  }, 120_000);
});

describe("seeded bugs, each caught at its shortest path", () => {
  const seeds: Array<[string, Seed, ModelOptions, RegExp]> = [
    ["no epoch in the mark (#396 seed 1): a restore", { noEpochInMark: true }, RESTORE, /^I-drop: row \d+ \(W, seq 1, uver 1\) passed over at mark 1/],
    ["no epoch in the mark (#396 seed 1): a rebuild", { noEpochInMark: true }, REBUILD, /^I-drop: row \d+ \(W, seq 1, uver 1\) passed over at mark 1/],
    ["no reconcile on an epoch change (#396 seed 2): a user the restore erased stays", { noReconcile: true }, RESTORE, /^I-final: T holds \{"U":1,"W":1\}, S has \{"W":1\}/],
    ["the applied uver kept across the switch: the restored state's answer is dropped", { noUverReset: true }, RESTORE, /^I-final: T holds \{"U":2,"W":1\}, S has \{"U":1,"W":1\}/],
    ["an answer applied to whatever marker waits (no CAS): one read before a second switch", { noCas: true }, BOTH, /^I-final: T holds \{"U":2,"W":1\}, S has \{"U":1,"W":1\}/],
  ];
  for (const [name, seed, o, caught] of seeds) {
    it(`caught: ${name}`, () => {
      const r = explore(o, seed);
      expect(r.failing).not.toBeNull();
      expect(r.failing!.violations.some((v) => caught.test(v))).toBe(true);
    }, 60_000);
  }
});
