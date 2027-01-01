// One instance for one Worker environment and deployment. Only validated immutable directory maps may
// be shared. A retry grant, id hint or mutation outcome never travels through this cache (#225).
import { RangeTable, type RangeMap } from "./range-map.ts";

interface Fill {
  fresh: boolean;
  result: Promise<RangeTable>;
  dispatched: boolean;
}

interface Entry {
  table: RangeTable;
  until: number;
  bytes: number;
}

const DEFAULT = { tenants: 256, bytes: 8 * 1024 * 1024 };
const TTL = 5 * 60 * 1000;

export class RangeCache {
  private readonly lru = new Map<string, Entry>();
  // A pending RPC holds no reference to the cached table. Eviction can release it immediately.
  private readonly pending = new Map<string, Fill>();
  private bytes = 0;

  constructor(
    private readonly load: (shard: string) => Promise<RangeMap>,
    private readonly now: () => number,
    private readonly limit: Readonly<typeof DEFAULT> = DEFAULT,
  ) {
    if (!Number.isSafeInteger(limit.tenants) || limit.tenants < 1 || !Number.isSafeInteger(limit.bytes) || limit.bytes < 1)
      throw new RangeError("Invalid range cache limits");
    this.limit = { ...limit };
  }

  get(shard: string): Promise<RangeTable> {
    return this.read(shard, false);
  }

  /** WrongRange requires a fresh directory observation, even if a cold read is already in flight. */
  refresh(shard: string): Promise<RangeTable> {
    return this.read(shard, true);
  }

  private read(shard: string, fresh: boolean): Promise<RangeTable> {
    const prior = this.pending.get(shard);
    // Only observations dispatched after a WrongRange can serve that retry. Refreshes in the
    // same turn can share the upcoming read. A later refusal needs its own observation.
    if (prior && (!fresh || (prior.fresh && !prior.dispatched))) return prior.result;
    const hit = this.lru.get(shard);
    if (hit && !fresh && this.now() < hit.until) {
      this.lru.delete(shard);
      this.lru.set(shard, hit);
      return Promise.resolve(hit.table);
    }
    if (hit) hit.until = -Infinity;
    const fill: Fill = { fresh, dispatched: false, result: Promise.resolve().then(() => this.fill(shard, fill)) };
    this.pending.delete(shard);
    this.pending.set(shard, fill);
    if (this.pending.size > this.limit.tenants) this.pending.delete(this.pending.keys().next().value!);
    return fill.result;
  }

  private async fill(shard: string, fill: Fill): Promise<RangeTable> {
    fill.dispatched = true;
    let input: RangeMap;
    try {
      input = await this.load(shard);
    } catch (error) {
      if (this.pending.get(shard) !== fill) return this.replacement(shard);
      this.pending.delete(shard);
      throw error;
    }
    if (this.pending.get(shard) !== fill) return this.replacement(shard);
    this.pending.delete(shard);
    const table = new RangeTable(shard, input);
    const old = this.lru.get(shard);
    if (old) {
      checkSuccessor(old.table.map, table.map);
      this.lru.delete(shard);
      this.bytes -= old.bytes;
    }
    // Estimated retained bytes including the cuts array. No arbitrary fields survive validation.
    const bytes = 128 + shard.length * 2 + table.map.entries.length * 128;
    if (bytes <= this.limit.bytes) {
      this.lru.set(shard, { table, until: this.now() + TTL, bytes });
      this.bytes += bytes;
      this.trim();
    }
    return table;
  }

  private replacement(shard: string): RangeTable | Promise<RangeTable> {
    const current = this.pending.get(shard);
    if (current) return current.result;
    const hit = this.lru.get(shard);
    if (hit && this.now() < hit.until) return hit.table;
    throw new Error("Range map fill superseded");
  }

  private trim(): void {
    while (this.lru.size > this.limit.tenants || this.bytes > this.limit.bytes) {
      const [key, entry] = this.lru.entries().next().value!;
      this.bytes -= entry.bytes;
      this.lru.delete(key);
    }
  }
}

/** A restore advances the generation and can restart the directory version. One stamp has only one map. */
function checkSuccessor(old: RangeMap, next: RangeMap): void {
  if (next.generation > old.generation) return;
  if (next.generation < old.generation || next.version < old.version) throw new Error("Range map regressed");
  if (next.version > old.version) return;
  if (next.entries.length !== old.entries.length || next.entries.some((e, i) => {
    const prev = old.entries[i]!;
    return e.owner !== prev.owner || e.epoch !== prev.epoch || e.lo !== prev.lo || e.hi !== prev.hi;
  })) throw new Error("Conflicting range maps at the same version");
}
