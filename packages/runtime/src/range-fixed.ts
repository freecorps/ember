// Fresh test installations only. A directory can renew epochs, never
// reassign a token or change which owner holds its retained outcomes.
import { EmberError, prepareRootStorage, RangeTable, sha256Hex, type RangeMap, type RangeRoute } from "@freecorps/ember-server";
import type { rangeMutationPlan } from "./range-placement.ts";
import { rangeMetaDdl } from "./range-journal.ts";
import { inspectRangeOutcomes } from "./range-outcomes.ts";
import type { RangeTarget } from "./stubs.ts";
import { rangeLogicalName, readRangeMap, runOnRange } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

// One immutable placement plan and point mode per Worker. Map eviction
// never drops the trusted assignment or admits a new generation.
export class FixedInstallations {
  readonly #bindings = new Map<string, FixedRanges>();

  constructor(readonly plan: ReturnType<typeof rangeMutationPlan>, input: RangeMap | readonly RangeMap[],
    readonly clock: () => number, readonly mode: FixedRanges["mode"] = "roots") {
    const maps: readonly RangeMap[] = Array.isArray(input) ? input : [input as RangeMap];
    for (const map of maps) {
      const binding = new FixedRanges(plan, map, clock, mode);
      if (this.#bindings.has(binding.shard)) throw new Error("Duplicate fixed range tenant");
      this.#bindings.set(binding.shard, binding);
    }
    if (!this.#bindings.size) throw new Error("Empty fixed range installation");
    Object.freeze(this);
  }

  get points() { return this.mode === "groups" ? "fixed-groups" as const : "native-roots" as const; }

  current(shard: string) {
    const binding = this.#bindings.get(shard);
    if (!binding) throw new EmberError("bad_shard", "Wrong fixed range scope");
    return binding;
  }

  get(shard: string, generation: number) {
    return this.current(shard).get(shard, generation);
  }

  bindings() { return this.#bindings.values(); }

  single() {
    if (this.#bindings.size !== 1) throw new Error("Expected one fixed tenant per object");
    return this.#bindings.values().next().value!;
  }
}

export class FixedRanges {
  readonly pin = null;
  readonly stamp: string;
  private readonly table: RangeTable;

  constructor(readonly plan: ReturnType<typeof rangeMutationPlan>, input: RangeMap, readonly clock: () => number,
    readonly mode: "roots" | "groups" = "roots") {
    this.table = new RangeTable(rangeLogicalName(input.shard), input);
    const { shard, generation, entries } = this.table.map;
    const kind = shard.split(":")[0]!;
    const { manifest } = plan.config.schema;
    const tables = Object.values(manifest.tables);
    if (mode !== "roots" && mode !== "groups") throw new Error("Invalid fixed range mode");
    if (!Object.hasOwn(manifest.shards, kind) || tables.some(t => t.shard?.name !== kind) ||
        tables.some(t => t.within) !== (mode === "groups"))
      throw new Error(mode === "groups" ? "Expected fixed group tables" : "Expected fixed root tables");
    const format = mode === "groups" ? "fixed-groups-v1" : "fixed-roots-v1";
    this.stamp = sha256Hex(JSON.stringify([format, shard, generation, plan.placement,
      entries.map(({ lo, hi, owner }) => [lo, hi, owner])]));
    Object.freeze(this);
  }

  get generation() { return this.table.map.generation; }

  get(shard: string, generation: number) {
    if (shard !== this.table.map.shard || generation !== this.generation) throw new EmberError("bad_shard", "Wrong fixed range scope");
    return this;
  }

  get shard() { return this.table.map.shard; }

  // The serving stamp deliberately survives renewals. Deployment checks cannot.
  snapshot() {
    const { version, entries } = this.table.map;
    return [version, entries.map(e => e.epoch)];
  }

  *targets() {
    const { shard, generation, entries } = this.table.map;
    yield shard;
    for (const { owner } of entries) yield { shard, generation, owner };
  }

  hasOwner(owner: number) { return this.table.map.entries.some(entry => entry.owner === owner); }

  route(route: RangeRoute) {
    const { shard, generation } = this.table.map;
    const expected = this.table.route(route.token);
    if (route.shard !== shard || route.generation !== generation || route.owner !== expected.owner ||
        route.lo !== expected.lo || route.hi !== expected.hi) throw new Error("Changed fixed range route");
  }

  // Unlike an ordinary cache fill, check the exact snapshot chosen for this rollout.
  preflight(db: DoSqlDriver, name: string, target: RangeTarget) {
    // Both roles read one record per key. A matching first row cannot prove uniqueness.
    const ddl = db.exec("SELECT sql FROM sqlite_master WHERE name = '_ember_rt_meta'").rows[0]?.sql;
    if (ddl !== rangeMetaDdl) throw new Error("Invalid fixed range metadata");
    const expected = this.table.map;
    if (typeof target === "string") {
      const map = this.read(db, name);
      if (map.version !== expected.version || map.entries.some((entry, i) => entry.epoch !== expected.entries[i]!.epoch))
        throw new Error("Stale fixed range directory");
      return;
    }
    this.get(target.shard, target.generation);
    const entry = expected.entries.find(e => e.owner === target.owner);
    if (!entry) throw new Error("Unknown range owner");
    const route = this.table.route(entry.lo);
    const result = runOnRange(db, name, route, () => {
      checkFixedOwner(db, this);
      prepareRootStorage(db, this.plan.config.schema, route.shard, "open", {
        lo: route.lo, hi: route.hi, draws: 1, ...(this.mode === "groups" && { groups: true }),
      });
      inspectRangeOutcomes(db, this.clock());
    });
    if (!result.ok) throw new Error("Wrong fixed range owner");
  }

  read(db: DoSqlDriver, name: string | undefined) {
    const expected = this.table.map;
    const map = readRangeMap(db, name, expected.shard, this.stamp);
    this.get(map.shard, map.generation);
    if (map.entries.length !== expected.entries.length || map.entries.some((entry, i) => {
      const original = expected.entries[i]!;
      return entry.lo !== original.lo || entry.hi !== original.hi || entry.owner !== original.owner;
    })) throw new Error("Changed fixed range directory");
    return map;
  }
}

/** Inside guarded admission, before any query or retained outcome lookup. */
export function checkFixedOwner(db: DoSqlDriver, binding: FixedRanges) {
  const raw = db.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").rows[0]?.v;
  if (typeof raw !== "string" || JSON.parse(raw)?.staticStamp !== binding.stamp)
    throw new Error("Wrong fixed range installation");
}
