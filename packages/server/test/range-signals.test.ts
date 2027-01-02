import { expect, test } from "vitest";
import { planCuts } from "../src/groups.ts";
import { RangeTable } from "../src/range-map.ts";
import { observeRange, rangeProposals, type RangeHistory, type RangeMinute } from "../src/range-signals.ts";

const stamp = { shard: "org:a", version: 2, generation: 1 };
const entries = [0, 1, 2, 3].map((i) => ({ owner: 10 + i, epoch: 2, lo: 16384 * i, hi: 16384 * (i + 1) }));
const table = new RangeTable(stamp.shard, { ...stamp, entries });
const sample = (minute: number, changes: Partial<RangeMinute> = {}): RangeMinute => ({
  ...stamp, ...entries[0]!, minute, ceiling: 1000, commits: 0, subscribers: 0, bytes: 0, ...changes,
});
function history(minutes: number, changes: Partial<RangeMinute> = {}) {
  let h: RangeHistory | undefined;
  for (let t = 1; t <= minutes; t++) h = observeRange(h, sample(t, changes));
  return h!;
}
const decisions = (h: RangeHistory[], minute = h[0]!.minute) =>
  rangeProposals(table, minute, new Map(h.map((r) => [r.owner, r])), (r) => [[r.lo, 1], [r.hi - 1, 1]]);

test("each signal follows its own boundary and picks weights for the signal that fired", () => {
  expect(decisions([history(5, { bytes: 3_999_999_999, subscribers: 3000, commits: 600 })])).toEqual([]);
  for (const [key, load] of [["bytes", 4e9], ["subscribers", 3001], ["commits", 601]] as const) {
    const h = history(key === "commits" ? 5 : 1, { [key]: load });
    const decisions = rangeProposals(table, h.minute, new Map([[h.owner, h]]), (owner, signal) => {
      expect(owner).toBe(h);
      expect(signal).toBe(key);
      return [[500, 1], [4, 2], [1, 1], [500, 2]];
    });
    expect(decisions).toEqual([{ ...stamp, kind: "split", entry: entries[0], signal: key, cut: 500 }]);
  }
  expect(decisions([history(5, { commits: 100_000, ceiling: null })])).toEqual([]);
  expect(decisions([history(1, { bytes: 4e9, ceiling: null })])[0]?.kind).toBe("split");
});

test("compare every short rate history with the last five complete minutes", () => {
  // 3^7 histories of a hot minute, a minute exactly at the threshold, or no observation.
  for (let n = 0; n < 3 ** 7; n++) {
    const log = n.toString(3).padStart(7, "0");
    let h: RangeHistory | undefined;
    for (let i = 0; i < log.length; i++) {
      if (log[i] === "0") continue;
      h = observeRange(h, sample(i, { commits: log[i] === "2" ? 601 : 600 }));
    }
    expect(Boolean(h && decisions([h], 6).length), log).toBe(log.endsWith("22222"));
  }
});

test("replays do not advance the clock and a new owner or calibration resets it", () => {
  const h = history(4, { commits: 601 });
  const hot = (t: number, overrides: Partial<RangeMinute> = {}) => sample(t, { commits: 601, ...overrides });
  expect(observeRange(h, hot(4))).toBe(h);
  expect(() => observeRange(h, hot(4, { commits: 0 }))).toThrow("Conflicting");
  expect(() => observeRange(h, hot(3))).toThrow("Stale");
  expect(() => observeRange(h, hot(5, { version: 1 }))).toThrow("Stale");
  expect(observeRange(h, hot(5, { version: 3 })).hot).toBe(5);
  for (const change of [{ ceiling: 950 }, { owner: 99 }, { shard: "org:b" }, { epoch: 3 }, { hi: 42 }, { generation: 2 }])
    expect(observeRange(h, hot(5, change)).hot).toBe(1);
  expect(observeRange(h, hot(6)).hot).toBe(1);
});

test("only the current snapshot and current minute can supply a proposal", () => {
  const h = history(1, { bytes: 4e9 });
  expect(decisions([h], 2)).toEqual([]);
  for (const stale of [{ generation: 2 }, { version: 1 }, { epoch: 1 }, { hi: 42 }, { shard: "org:b" }])
    expect(decisions([{ ...h, ...stale }])).toEqual([]);
  expect(rangeProposals(table, 1, new Map([[11, h]]), () => [])).toEqual([]);
});

test("a cut cannot split one token, invent an empty side or borrow another owner's load", () => {
  const h = history(1, { ...entries[1], subscribers: 3001 });
  const propose = (...weights: [number, number][]) => rangeProposals(table, 1, new Map([[h.owner, h]]), () => weights);
  expect(propose([h.lo, 0], [h.hi - 1, 0])).toMatchObject([{ kind: "unmeasured" }]);
  expect(propose([h.lo, 5], [h.lo, 1], [h.hi - 1, 0])).toMatchObject([{ kind: "indivisible", token: h.lo }]);
  expect(propose([h.lo, 2], [h.hi - 1, 3])).toMatchObject([{ kind: "split", cut: h.lo + 8192 }]);
  // Even a singleton must remain when adjacent weighted tokens require it.
  expect(propose([h.hi - 2, 2], [h.hi - 1, 3])).toMatchObject([{ kind: "split", cut: h.hi - 1 }]);
  expect(propose([h.lo, 2], [h.lo + 1, 3])).toMatchObject([{ kind: "split", cut: h.lo + 1 }]);
  for (const t of [h.lo - 1, h.hi, h.lo + 0.1, NaN]) expect(() => propose([t, 1])).toThrow("weight");
  for (const w of [NaN, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER]) expect(() => propose([h.lo, w], [h.lo, 1])).toThrow("weight");
});

test("every short layout maximizes the smaller width without changing the weighted partition", () => {
  // Enumerate boundaries independently. A tie goes to the larger cut, nearer the original.
  const lo = 217;
  for (let width = 2; width <= 8; width++) {
    const hi = lo + width;
    const entry = { lo, hi, epoch: 1, owner: 2 };
    const map = new RangeTable(stamp.shard, { ...stamp, entries: [
      { lo: 0, hi: lo, epoch: 1, owner: 1 }, entry, { lo: hi, hi: 65536, epoch: 1, owner: 3 },
    ] });
    const histories = new Map([[entry.owner, history(1, { ...entry, bytes: 4e9 })]]);
    for (let n = 0; n < 3 ** width; n++) {
      const weights: [number, number][] = [];
      const tokens: number[] = [];
      for (let i = 0; i < width; i++) {
        const w = Math.floor(n / 3 ** i) % 3;
        if (w) tokens.push(lo + i);
        weights.push([lo + i, Math.min(1, w)]);
        if (w === 2) weights.unshift([lo + i, 1]);
      }
      const [proposal] = rangeProposals(map, 1, histories, () => weights.values());
      const [original] = planCuts(weights.filter(([, weight]) => weight > 0), 2);
      if (original === undefined) {
        expect(proposal?.kind).toBe(tokens.length ? "indivisible" : "unmeasured");
        continue;
      }
      let best = 0, score = 0;
      for (let cut = lo + 1; cut < hi; cut++) {
        if (tokens.some(t => (t < cut) !== (t < original))) continue;
        const smaller = Math.min(cut - lo, hi - cut);
        if (smaller >= score) { best = cut; score = smaller; }
      }
      if (proposal?.kind !== "split" || proposal.cut !== best)
        throw new Error(JSON.stringify({ weights, original, best, proposal }));
    }
  }
});

test("merge only disjoint adjacent pairs with a full shared day of cold observations", () => {
  const all = entries.map((entry) => history(1440, entry));
  expect(decisions(all)).toEqual([
    { ...stamp, kind: "merge", left: entries[0], right: entries[1] },
    { ...stamp, kind: "merge", left: entries[2], right: entries[3] },
  ]);
  const a = all[0]!, b = all[1]!, c = all[2]!;
  expect(decisions([a, c])).toEqual([]);
  expect(decisions([a, { ...b, version: 1 }])).toEqual([]);
  const almost = history(1439, entries[1]);
  expect(decisions([a, almost])).toEqual([]);
  expect(decisions([a, observeRange(almost, sample(1440, { ...entries[1], bytes: 199_999_999, subscribers: 149, commits: 29 }))])).toHaveLength(1);
  for (const change of [{ bytes: 200_000_000 }, { subscribers: 150 }, { commits: 30 }, { ceiling: null }])
    expect(observeRange(almost, sample(1440, { ...entries[1], ...change })).cold).toBe(0);
  expect(observeRange(almost, sample(1441, entries[1])).cold).toBe(1);
  expect(decisions([a, history(1440, { ...entries[1], ceiling: null })])).toEqual([]);
  expect(decisions([a, history(1440, { ...entries[1], ceiling: 100_000, commits: 601 })])).toEqual([]);
});

test("invalid samples do not count as idle minutes", () => {
  for (const changes of [{ commits: -1 }, { ceiling: 0 }, { bytes: NaN }, { minute: 0.5 }, { subscribers: Infinity }])
    expect(() => observeRange(undefined, sample(1, changes))).toThrow("counters");
});
