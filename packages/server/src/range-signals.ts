// Advisory only (#225). No observation authorizes a move. A directory must still serialize
// overlapping plans and recheck the generation, version and affected owners (#226).
import { planCuts } from "./groups.ts";
import type { RangeEntry, RangeMap, RangeTable } from "./range-map.ts";

const BYTES = 4_000_000_000;
const SUBSCRIBERS = 3_000;
const HOT = 5;
const COLD = 24 * 60;

type Stamp = Omit<RangeMap, "entries">;
type Owner = Stamp & RangeEntry;
/** One complete minute of a serving owner. Bytes and subscribers are high-water marks.
 * Both commits and the measured ceiling count mutations per minute, never batches.
 * A missing or partial minute supplies no sample. A missing calibration is null. */
export type RangeMinute = Owner & Readonly<{
  minute: number;
  bytes: number;
  subscribers: number;
  commits: number;
  ceiling: number | null;
}>;

export type RangeHistory = RangeMinute & Readonly<{ hot: number; cold: number }>;
type Signal = "bytes" | "subscribers" | "commits";
type Weight = readonly [token: number, weight: number];
type Decision =
  | { kind: "split"; entry: RangeEntry; signal: Signal; cut: number }
  | { kind: "indivisible"; entry: RangeEntry; signal: Signal; token: number }
  | { kind: "unmeasured"; entry: RangeEntry; signal: Signal }
  | { kind: "merge"; left: RangeEntry; right: RangeEntry };

const sameOwner = (a: Owner, b: Owner) => a.shard === b.shard && a.generation === b.generation &&
  a.owner === b.owner && a.epoch === b.epoch && a.lo === b.lo && a.hi === b.hi;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** Retain only consecutive evidence. A restore, rebinding or recalibration starts a new
 * history. An unrelated map change with the same owner and epoch does not. */
export function observeRange(previous: RangeHistory | undefined, sample: RangeMinute): RangeHistory {
  const { bytes, subscribers, commits, ceiling, minute } = sample;
  if (!count(minute) || !count(bytes) || !count(subscribers) || !count(commits) ||
      (ceiling !== null && (!count(ceiling) || !ceiling))) throw new RangeError("Invalid range counters");
  const prior = previous && sameOwner(previous, sample) ? previous : undefined;
  if (prior) {
    if (minute < prior.minute || sample.version < prior.version) throw new RangeError("Stale range sample");
    if (minute === prior.minute) {
      if (prior.bytes !== bytes || prior.subscribers !== subscribers || prior.commits !== commits ||
          prior.ceiling !== ceiling || prior.version !== sample.version) throw new RangeError("Conflicting range sample");
      return prior;
    }
  }
  const last = prior && prior.minute + 1 === minute && prior.ceiling === ceiling ? prior : undefined;
  const hot = ceiling !== null && commits > 0.6 * ceiling;
  // Without a calibration we cannot prove either the rate threshold or its 5% cold margin.
  const cold = ceiling !== null && commits < 0.03 * ceiling && bytes < BYTES / 20 && subscribers < SUBSCRIBERS / 20;
  return Object.freeze({
    ...sample,
    hot: hot ? Math.min(HOT, (last?.hot ?? 0) + 1) : 0,
    cold: cold ? Math.min(COLD, (last?.cold ?? 0) + 1) : 0,
  });
}

function split(entry: RangeEntry, signal: Signal, weights: Iterable<Weight>): Decision {
  const positive: Weight[] = [];
  let sum = 0;
  for (const [token, weight] of weights) {
    if (!Number.isInteger(token) || token < entry.lo || token >= entry.hi || !count(weight) || !count(sum + weight))
      throw new RangeError("Invalid range weight");
    sum += weight;
    if (weight) positive.push([token, weight]);
  }
  if (!positive.length) return { kind: "unmeasured", entry, signal };
  const [firstRight] = planCuts(positive, 2);
  if (firstRight === undefined) return { kind: "indivisible", entry, signal, token: positive[0]![0] };

  // Keep every positive token on its planned side. In the gap, maximize the
  // narrower interval for future id draws. Prefer the original side of a tie.
  let lastLeft = entry.lo;
  for (const [token] of positive) if (token < firstRight && token > lastLeft) lastLeft = token;
  const middle = Math.ceil((entry.lo + entry.hi) / 2);
  const cut = Math.max(lastLeft + 1, Math.min(firstRight, middle));
  return { kind: "split", entry, signal, cut };
}

/** One pass in token order. Consider each owner at most once. The caller supplies the
 * latest complete minute and weights by assigned token for that signal and owner. */
export function rangeProposals(table: RangeTable, minute: number, histories: ReadonlyMap<number, RangeHistory>,
  weights: (owner: RangeHistory, signal: Signal) => Iterable<Weight>): Array<Stamp & Decision> {
  const { shard, generation, version, entries } = table.map;
  const stamp = { shard, generation, version };
  const proposals: Array<Stamp & Decision> = [];
  const current = (entry: RangeEntry) => {
    const h = histories.get(entry.owner);
    return h && h.minute === minute && h.version === version && sameOwner(h, { ...stamp, ...entry }) ? h : undefined;
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const h = current(entry);
    if (!h) continue;
    const signal = h.bytes >= BYTES ? "bytes" : h.subscribers > SUBSCRIBERS ? "subscribers" : h.hot >= HOT ? "commits" : null;
    if (signal) {
      proposals.push({ ...stamp, ...split(entry, signal, weights(h, signal)) });
      continue;
    }
    const right = entries[i + 1];
    if (!right || h.cold < COLD) continue;
    const other = current(right);
    // Two cold owners together fit the byte and subscriber thresholds. For differently
    // calibrated owners, check the combined load against the slower one's capacity.
    if (!other || other.cold < COLD || !h.ceiling || !other.ceiling ||
        h.commits + other.commits >= 0.6 * Math.min(h.ceiling, other.ceiling)) continue;
    proposals.push({ ...stamp, kind: "merge", left: entry, right });
    i++;
  }
  return proposals;
}
