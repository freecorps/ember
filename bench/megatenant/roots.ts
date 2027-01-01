// Local cost of drawing a native root id inside the chosen owner (#225). Each owner gets the same
// number of requests, including narrow owners. The one-token stress case measures exhaustion separately.
import { groupToken } from "../../packages/server/src/groups.ts";
import { seededRandom } from "../../packages/server/src/ids.ts";
import { drawRangeRoot } from "../../packages/server/src/range-ids.ts";
import { CLASSIC_STORAGE, rowidOfId } from "../../packages/server/src/storage.ts";
import { percentile } from "./stats.ts";

export type Shape = { ranges: number; skew: boolean };
export function intervals({ ranges, skew }: Shape) {
  if (!Number.isInteger(ranges) || ranges < 1 || ranges > 1024 || (ranges & (ranges - 1)) || (skew && ranges === 1))
    throw new RangeError("Expected a power of two through 1024 and at least two owners for skew");
  const width = 65536 / ranges;
  const boundary = (i: number) => i * width - (skew && i % 2 ? width / 2 : 0);
  return Array.from({ length: ranges }, (_, i) => ({ lo: boundary(i), hi: boundary(i + 1) }));
}

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 0.5), p99: percentile(samples, 0.99), max: samples.at(-1)! };
}

export function measure(owners: { lo: number; hi: number }[], seed: number, n: number, budget: number,
  allowExhaustion = false) {
  if (!Number.isSafeInteger(n) || n < 1 || n % owners.length !== 0 || !owners.length)
    throw new Error("Requests must cover every owner equally");
  const draws: number[] = [];
  const us: number[] = [];
  let exhausted = 0;
  for (let i = 0; i < n; i++) {
    const owner = owners[i % owners.length]!;
    const micros = 1_800_000_000_000_000 + i;
    const random = seededRandom(seed + i);
    const start = process.hrtime.bigint();
    const root = drawRangeRoot("ord", micros, random, owner, budget);
    const ns = process.hrtime.bigint() - start;
    if (ns <= 0n) throw new Error("Invalid root timer");
    if (!root) {
      if (!allowExhaustion) throw new Error(`Root budget exhausted at seed ${seed + i}`);
      exhausted++;
    } else if (rowidOfId(CLASSIC_STORAGE, root.id) !== micros || !root.id.startsWith("ord_") || groupToken(root.id) !== root.token ||
        root.token < owner.lo || root.token >= owner.hi || !Number.isInteger(root.draws) || root.draws < 1 || root.draws > budget) {
      throw new Error(`Invalid root at seed ${seed + i}`);
    }
    // A rejection consumes the entire budget. Include its cost in both distributions.
    draws.push(root?.draws ?? budget);
    us.push(Number(ns) / 1000);
  }
  return { seed, n, exhausted, draws: stats(draws), us: stats(us) };
}
