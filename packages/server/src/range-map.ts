// The directory's answer and a range's own admission check (#225). The Worker cannot grant authority.
// A range runs the check again inside its guarded turn, before reading even a cached mutation outcome.
import { rangeOf } from "./groups.ts";

const END = 1 << 16;
const positive = (x: number) => Number.isSafeInteger(x) && x > 0;
const token16 = (x: number) => Number.isInteger(x) && x >= 0 && x < END;

/** Owner numbers identify objects within a generation. A change to either bound needs a new epoch. */
export type RangeEntry = Readonly<{ lo: number; hi: number; owner: number; epoch: number }>;
type Stamp = Readonly<{ shard: string; generation: number; version: number }>;
export type RangeMap = Stamp & { readonly entries: readonly RangeEntry[] };
export type RangeRoute = Stamp & RangeEntry & { readonly token: number };
export type RangeBinding = RangeEntry & Readonly<{
  shard: string;
  generation: number;
  state: "staging" | "serving" | "fenced" | "retired";
}>;

/** Detached from the RPC value. The caller has already checked the logical kind and authorized the tenant. */
export class RangeTable {
  readonly map: RangeMap;
  private readonly cuts: readonly number[];

  constructor(shard: string, input: RangeMap) {
    if (!shard || input.shard !== shard || !positive(input.generation) || !positive(input.version))
      throw new Error("Invalid range map identity");
    if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > END)
      throw new Error("Invalid range count");
    const entries: RangeEntry[] = [];
    const cuts: number[] = [];
    const owners = new Set<number>();
    let next = 0;
    for (const { lo, hi, owner, epoch } of input.entries) {
      if (lo !== next || !Number.isInteger(hi) || hi <= lo || hi > END) throw new Error("Invalid range boundary");
      if (!positive(owner) || !positive(epoch) || owners.has(owner)) throw new Error("Invalid range owner or epoch");
      owners.add(owner);
      if (lo) cuts.push(lo);
      entries.push(Object.freeze({ lo, hi, owner, epoch }));
      next = hi;
    }
    if (next !== END) throw new Error("Incomplete range map");
    this.cuts = Object.freeze(cuts);
    this.map = Object.freeze({ shard, generation: input.generation, version: input.version, entries: Object.freeze(entries) });
    Object.freeze(this);
  }

  route(token: number): RangeRoute {
    if (!token16(token)) throw new RangeError("Invalid range token");
    const { shard, generation, version, entries } = this.map;
    return { shard, generation, version, token, ...entries[rangeOf(this.cuts, token)]! };
  }
}

/** The version is a directory-wide observation. Other intervals may have changed since either side saw it.
 * Only the durable binding of this object authorizes an operation. Unknown and transitional states fail closed. */
export function admitsRange(local: RangeBinding | null, ask: RangeRoute): boolean {
  return local?.state === "serving" && local.shard === ask.shard && local.generation === ask.generation &&
    local.owner === ask.owner && local.epoch === ask.epoch && local.lo === ask.lo && local.hi === ask.hi &&
    positive(ask.version) && positive(ask.generation) && positive(ask.owner) && positive(ask.epoch) &&
    token16(local.lo) && Number.isInteger(local.hi) && local.hi <= END &&
    token16(ask.token) && local.lo <= ask.token && ask.token < local.hi;
}
