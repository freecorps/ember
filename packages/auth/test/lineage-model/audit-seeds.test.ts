/**
 * #396's model (`model.ts`, jobs in `jobs.ts`; docs/design/auth-sharding.md §5.2, "The outbox lineage"): every reachable
 * state of each job explored, I-drop and I-mono after each step, I-final and I-quiescent from each state. The counts
 * show each mechanism run (mints by reason, refusals, switches, sweeps, stale and duplicate deliveries, audits).
 *
 * This file: an app shard's restore and its audit (M1), the double-restore residual, Opus's counterexample replayed, and
 * the seeded bugs, each caught at its shortest path by the invariant it breaks:
 * - the mark ignoring the epoch (#396 seed 1, today's rule): the restored or rebuilt numbering acknowledged (I-drop);
 * - no reconcile on an epoch change (#396 seed 2): a user the restore erased stays (I-final);
 * - the applied `uver` kept across the switch: the restored state's answer dropped (I-final);
 * - an answer applied to whatever marker waits (no CAS): one read before a second switch (I-final);
 * - a switch to any different epoch (#462's first rule, B1): the epoch goes back (I-mono), and with I-mono off, an
 *   erased update delivered late resurrects the state the restore erased (I-quiescent);
 * - no chain (`prev`, the key at the mark, `tip`, the sender's key check): a restore the generation misses (I-drop);
 * - the sweep passing over users without a source: one the restore erased stays (I-final);
 * - the audit ignoring the epoch: a user first sent under the restarted numbering, below the restored mark, never
 *   reaches the app shard (I-final);
 * - no announcement: an app shard that gets no row keeps what the restore erased (I-quiescent).
 */
import { describe, expect, it } from "vitest";
import { JOBS } from "./jobs.ts";
import { explore, replay, type ModelOptions, type Seed } from "./model.ts";

describe("#396 model: the app shard's restore and its audit", () => {
  it("an app shard restored to a mark of an older lineage (the Auth shard's numbering restarted between): the audit from 0, every invariant holds", () => {
    const r = explore(JOBS.appRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(461_128);
    expect(r.counts).toEqual({ "audit:all": 4_255, "audit:mark": 7_098, "duplicates": 445, "mint:first": 18, "mint:rebuilt": 616, "rebuild": 296, "staleDeliveries": 24, "sweeps": 54_054, "switches": 1_241, "T bookmark": 3_273, "T restore": 3_147 });
  }, 300_000);

  it("the residual: an app shard restored and audited, then the Auth shard restored to before the audit's re-sends", () => {
    const r = explore(JOBS.doubleRestore);
    expect(r.failing?.violations[0]).toMatch(/^I-(final|quiescent): T holds/);
    const path = r.failing!.path;
    expect(path.indexOf("audit")).toBeGreaterThan(path.indexOf("T restore"));
    expect(path.at(-1)).toBe("restore");
  }, 60_000);
});

describe("#396 model: Opus's counterexample (B1), replayed", () => {
  // w U+ → bookmark → w U~ → send → restore → w U- → send → the restored lineage delivered (its rows, then its
  // announcement), then the erased one late. (Delivered after the late one, the announcement switches forward again.)
  const trace = ["w U+", "bookmark", "w U~", "send", "restore", "w U-", "send", "pass", "deliver 1/2/[1,2]", "deliver 1/2/announce@2", "deliver 0/1/[1,2]"];
  it("with a switch to any different epoch: the late erased update moves the epoch back, and U comes back", () => {
    expect(replay(JOBS.restore, { anyEpoch: true }, trace)).toEqual(["I-mono: T's epoch went back from 2 to 1"]);
    expect(replay({ ...JOBS.restore, mono: false }, { anyEpoch: true }, trace)[0]).toMatch(/^I-quiescent: T holds \{"U":2\}, the homes have \{\}/);
  });
  it("with the ordered epoch: the late delivery is refused, and every invariant holds", () => {
    expect(replay(JOBS.restore, {}, trace)).toEqual([]);
  });
});

describe("#396 model: seeded bugs, each caught at its shortest path", () => {
  const seeds: Array<[string, Seed, ModelOptions, RegExp]> = [
    ["the mark ignoring the epoch (#396 seed 1): a restore", { noEpochInMark: true }, JOBS.restore, /^I-drop: row \d+ \(W, seq 1, uver 1\) deleted at 1, never recorded/],
    ["the mark ignoring the epoch (#396 seed 1): a rebuild", { noEpochInMark: true }, JOBS.rebuild, /^I-drop: row \d+ \(W, seq 1, uver 1\) deleted at 1, never recorded/],
    ["no reconcile on an epoch change (#396 seed 2)", { noReconcile: true }, JOBS.restore, /^I-final: T holds \{"U":1,"W":1\}, the homes have \{"W":1\}/],
    ["the applied uver kept across the switch", { noUverReset: true }, JOBS.restore, /^I-final: T holds \{"U":2,"W":1\}, the homes have \{"U":1,"W":1\}/],
    ["an answer applied to whatever marker waits (no CAS)", { noCas: true }, JOBS.restoreAndRebuild, /^I-(final|quiescent): T holds/],
    ["a switch to any different epoch (B1)", { anyEpoch: true }, JOBS.restore, /^I-mono: T's epoch went back/],
    ["a switch to any different epoch (B1), I-mono off", { anyEpoch: true }, { ...JOBS.restore, mono: false }, /^I-quiescent: T holds \{"U":2\}/],
    ["no chain: a restore the generation misses", { noChain: true }, JOBS.stuck, /^I-drop: row \d+ \(U, seq 2, uver 2\) deleted at 2, never recorded/],
    ["the sweep passing over users without a source", { noNullSweep: true }, JOBS.preSources, /^I-final: T holds \{"U":1,"W":1,"X":1\}, the homes have \{"W":1,"X":1\}/],
    ["the audit ignoring the epoch (M1)", { noAuditEpoch: true }, JOBS.appRestore, /^I-final: T holds \{"U":1,"W":1\}, the homes have \{"U":1,"V":1,"W":1\}/],
    ["no announcement", { noAnnounce: true }, JOBS.restore, /^I-quiescent: T holds \{"U":2\}, the homes have \{"U":1\}/],
  ];
  for (const [name, seed, o, caught] of seeds) {
    it(`caught: ${name}`, () => {
      const r = explore(o, seed);
      expect(r.failing).not.toBeNull();
      expect(r.failing!.violations.some((v) => caught.test(v)), r.failing!.violations.join("\n")).toBe(true);
    }, 60_000);
  }
});
