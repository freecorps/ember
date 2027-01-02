// Placement for split tables only (#225). A token from an id is a starting point for a lookup.
// It never authorizes a read or write. An imported or reparented child may have a forwarding entry.
import { groupToken } from "./groups.ts";
import { CROCKFORD, makeIdMicros, parseId } from "./ids.ts";
import type { RangeEntry } from "./range-map.ts";

/** Use the exact dedup identity, client and mutation keys. Empty fields and colons are significant.
 * This token stays with the request even when the row it creates has a different token. */
export function mutationHome(shard: string, identity: string, clientId: string, mid: string): number {
  return groupToken([shard, identity, clientId, mid].map((s) => s.length + ":" + s).join(""));
}

/** Root ids always hash. Every parseable child uses the same bits, even a legacy ULID that
 * predates microsecond slots. The caller has already resolved and checked the table. */
export function initialLocator(id: string, kind: "root" | "child"): number {
  const parsed = kind === "child" && parseId(id);
  if (!parsed) return groupToken(id);
  const digit = (i: number) => CROCKFORD.indexOf(parsed.ulid[i]!);
  return (digit(12) << 11) | (digit(13) << 6) | (digit(14) << 1) | (digit(15) >> 4);
}

function checkIdInputs(prefix: string, micros: number): void {
  if (!prefix || !Number.isSafeInteger(micros) || micros < 0) throw new RangeError("Invalid range id prefix or time");
}

/** New ids only. Keep the clock and the low 54 random bits. The high bit of digit 15 is the
 * low bit of the token. The other four bits in that digit are still random. */
export function makeRangeChild(prefix: string, micros: number, random: () => number, token: number): string {
  checkIdInputs(prefix, micros);
  if (!Number.isInteger(token) || token < 0 || token >= 65536) throw new RangeError("Invalid child token");
  const id = makeIdMicros(prefix, micros, random);
  const offset = id.length - 14;
  const low = CROCKFORD.indexOf(id[offset + 3]!) & 15;
  return id.slice(0, offset) + CROCKFORD[token >> 11]! + CROCKFORD[(token >> 6) & 31]! +
    CROCKFORD[(token >> 1) & 31]! + CROCKFORD[((token & 1) << 4) | low]! + id.slice(offset + 4);
}

/** Draw from the turn's deterministic stream. The caller supplies its remaining candidate budget,
 * charges the draws, checks id uniqueness and aborts on exhaustion before publishing any effects. */
export function drawRangeRoot(prefix: string, micros: number, random: () => number,
  interval: Pick<RangeEntry, "lo" | "hi">, budget: number): { id: string; token: number; draws: number } | null {
  return drawRangeId(prefix, micros, random, interval, budget, "root");
}

/** A builder's parent is not known yet. Reject candidates by their actual locator. */
export function drawRangeId(prefix: string, micros: number, random: () => number,
  { lo, hi }: Pick<RangeEntry, "lo" | "hi">, budget: number, kind: "root" | "child") {
  checkIdInputs(prefix, micros);
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || lo >= hi || hi > 65536)
    throw new RangeError("Invalid root interval");
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError("Invalid root draw budget");
  for (let draws = 1; draws <= budget; draws++) {
    const id = makeIdMicros(prefix, micros, random);
    const token = initialLocator(id, kind);
    if (lo <= token && token < hi) return { id, token, draws };
  }
  return null;
}
