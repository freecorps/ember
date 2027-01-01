// One instance for one Worker environment and deployment. Only validated immutable directory maps may
// be shared. A retry grant, id hint or mutation outcome never travels through this cache (#225).
import { RangeTable, type RangeMap } from "./range-map.ts";

interface Fill {
  fresh: boolean;
  result: Promise<RangeTable>;
  replacedBy?: Promise<RangeTable>;
}

interface Entry {
  table?: RangeTable;
  until: number;
  bytes: number;
  pending?: Fill;
}

const DEFAULT = { tenants: 256, bytes: 8 * 1024 * 1024 };
const TTL = 5 * 60 * 1000;

export class RangeCache {
  private readonly lru = new Map<string, Entry>();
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
    const entry: Entry = this.lru.get(shard) ?? { until: 0, bytes: 0 };
    this.lru.delete(shard);
    this.lru.set(shard, entry);
    this.trim();
    if (entry.pending && (!fresh || entry.pending.fresh)) return entry.pending.result;
    if (!fresh && entry.table && this.now() < entry.until) return Promise.resolve(entry.table);

    entry.until = -Infinity;
    // Start loading after publishing the fill, even with a synchronous throw or a reentrant loader.
    const fill: Fill = { fresh, result: Promise.resolve().then(() => this.fill(shard, entry, fill)) };
    if (entry.pending) entry.pending.replacedBy = fill.result;
    entry.pending = fill;
    return fill.result;
  }

  private async fill(shard: string, entry: Entry, fill: Fill): Promise<RangeTable> {
    try {
      const input = await this.load(shard);
      if (fill.replacedBy) return fill.replacedBy;
      const table = new RangeTable(shard, input);
      if (entry.table) checkSuccessor(entry.table.map, table.map);
      // Eviction, including eviction while the RPC was in flight, severs the right to populate.
      if (this.lru.get(shard) === entry) {
        this.bytes -= entry.bytes;
        entry.table = table;
        entry.until = this.now() + TTL;
        // Estimated retained bytes including the cuts array. No arbitrary fields survive validation.
        entry.bytes = 128 + shard.length * 2 + table.map.entries.length * 128;
        if (entry.bytes > this.limit.bytes) this.lru.delete(shard);
        else {
          this.bytes += entry.bytes;
          this.trim();
        }
      }
      return table;
    } catch (error) {
      if (fill.replacedBy) return fill.replacedBy;
      throw error;
    } finally {
      if (entry.pending === fill) delete entry.pending;
    }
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
