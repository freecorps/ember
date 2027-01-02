// #225, docs/design/ranges.md. Internal only. Admission to the logical shard and the split kind
// precedes this layer. No traffic until creation, placement, dedup and the upgrade checks are wired.
import { rangeRetryKey, rangeRetry, type RangePrior, type RangeOutcome } from "@freecorps/ember-server";
import { admitsRange, EmberError, RangeCache, RangePointReader, RangeTable, wellFormed, type RangePoint, type PointSource, type PointProof, type RangeBinding, type RangeMap, type RangeRoute } from "@freecorps/ember-server";
import { isValidShardName } from "./shard-name.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export function rangeLogicalName(shard: string): string {
  if (typeof shard !== "string" || !isValidShardName(shard) || wellFormed(shard) !== shard ||
      shard.startsWith("global:") || shard.startsWith("auth:")) throw new Error("Invalid logical shard for range routing");
  return shard;
}

// Neither the app namespace nor #218's _dir:. The logical name can itself contain colons and NULs.
// An epoch change need not change the physical object. A new generation always does.
export const rangeDirectoryName = (shard: string): string => "_ranges:" + JSON.stringify(rangeLogicalName(shard));
export function rangeOwnerName({ shard, generation, owner }: Pick<RangeRoute, "shard" | "generation" | "owner">): string {
  if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(owner) || owner < 1)
    throw new Error("Invalid range object identity");
  return "_range:" + JSON.stringify([rangeLogicalName(shard), generation, owner]);
}

// A stopped driver still permits diagnostic SELECTs. Neither role may serve from them.
// Only a missing table on this read means "unbound". Errors from the operation must escape.
function metadata(db: DoSqlDriver, key: "range:head" | "range:binding") {
  if (db.readOnly) throw new EmberError(db.readOnly.code, db.readOnly.message, db.readOnly.data);
  try {
    return db.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", key).rows[0]?.v;
  } catch (error) {
    if (error instanceof Error && /no such table: _ember_rt_meta(?:$|:)/i.test(error.message)) return undefined;
    throw error;
  }
}

// Existing runtime metadata, read only. A directory stores its header separately from the entries
// so even a 65,536-entry map never has to fit in one SQLite value. Missing state never creates data.
export function readRangeMap(db: DoSqlDriver, name: string | undefined, shard: string, stamp?: string): RangeMap {
  if (name !== rangeDirectoryName(shard)) throw new Error("Wrong range directory");
  return db.transaction(() => {
    const head = metadata(db, "range:head");
    if (typeof head !== "string") throw new Error("Missing range directory");
    const { shard: stored, generation, version, staticStamp } = JSON.parse(head) as RangeMap & { staticStamp?: string };
    if (stamp !== undefined && staticStamp !== stamp) throw new Error("Wrong fixed directory installation");
    // The guard conservatively treats a semicolon in SQL text as a possible second statement.
    const rows = db.exec("SELECT k, v FROM _ember_rt_meta WHERE k >= ? AND k < ? ORDER BY k LIMIT 65537", "range:entry:", "range:entry;").rows;
    const entries = rows.map(({ k, v }, i) => {
      if (k !== "range:entry:" + String(i).padStart(5, "0") || typeof v !== "string") throw new Error("Invalid range directory entry");
      return JSON.parse(v) as RangeMap["entries"][number];
    });
    return new RangeTable(shard, { shard: stored, generation, version, entries }).map;
  });
}

export type RangeAnswer<T> = { ok: true; value: T } | { ok: false; code: "WrongRange" };
const wrong = Object.freeze({ ok: false, code: "WrongRange" } as const);

/** Re-read the binding in the same guarded turn as the synchronous operation, even on a retry.
 * Returning the handler's result directly to the driver lets it reject and roll back an async handler. */
export function runOnRange<T>(db: DoSqlDriver, name: string | undefined, route: RangeRoute, run: () => T): RangeAnswer<T> {
  if (name !== rangeOwnerName(route)) return wrong;
  let admitted = false;
  const value = db.transaction(() => {
    const raw = metadata(db, "range:binding");
    if (typeof raw !== "string" || !admitsRange(JSON.parse(raw) as RangeBinding, route)) return;
    admitted = true;
    return run();
  });
  return admitted ? { ok: true, value: value as T } : wrong;
}

type Send<T> = (name: string, route: RangeRoute, input: string) => Promise<RangeAnswer<T>>;
export interface RangeCaller {
  call<T>(shard: string, token: number, input: string, send: Send<T>): Promise<RangeAnswer<T>>;
}

function routeCounts() {
  return { calls: 0, loads: 0, joins: 0, hits: 0, refreshes: 0, refreshLoads: 0, lastRanges: null as number | null };
}

/** One instance per environment and deployment. The opaque immutable input includes the identity,
 * request id, time and seed. Only a definite pre-execution refusal allows another dispatch.
 * Static maps only. Online cuts need the separate per-request retry grant in #226. */
export class RangeRouter {
  private readonly cache: RangeCache;
  private readonly points: RangePointReader;

  constructor(load: (name: string, shard: string) => Promise<RangeMap>, now: () => number) {
    this.cache = new RangeCache((shard) => load(rangeDirectoryName(shard), shard), now);
    this.points = new RangePointReader(this.cache);
  }

  /** The input is the original immutable point request. Only a read may use placement hints. */
  readPoint<T>(shard: string, point: RangePoint, input: string,
    send: (name: string, route: RangeRoute, input: string, source: PointSource) => Promise<RangeAnswer<PointProof<T>>>) {
    return this.points.read<T>(rangeLogicalName(shard), point, (route, source) => send(rangeOwnerName(route), route, input, source));
  }

  /** Separate totals per operation, sharing the same cache. No tenant or request labels. */
  measured(): RangeCaller & { snapshot(): ReturnType<typeof routeCounts> } {
    const counts = routeCounts();
    return {
      snapshot: () => ({ ...counts }),
      call: (shard, token, input, send) => this.route(shard, token, input, send, counts),
    };
  }

  call<T>(shard: string, token: number, input: string, send: Send<T>) {
    return this.route(shard, token, input, send);
  }

  private async route<T>(shard: string, token: number, input: string, send: Send<T>, counts?: ReturnType<typeof routeCounts>) {
    const initial = this.cache.lookup(rangeLogicalName(shard), "initial");
    if (counts) {
      counts.calls++;
      if (initial.source === "load") counts.loads++;
      if (initial.source === "join") counts.joins++;
    }
    const table = await initial.result;
    if (counts) counts.lastRanges = table.map.entries.length;
    const first = table.route(token);
    const answer = await send(rangeOwnerName(first), first, input);
    // Only a usable resident answer gets credit. Null is a refused mutation.
    if (counts && initial.source === "resident" && answer.ok && answer.value !== null) counts.hits++;
    if (answer.ok !== false || answer.code !== "WrongRange") return answer;
    const refresh = this.cache.lookup(shard, "refresh");
    if (counts) {
      counts.refreshes++;
      if (refresh.source === "load") counts.refreshLoads++;
    }
    const updated = await refresh.result;
    if (counts) counts.lastRanges = updated.map.entries.length;
    const retry = updated.route(token);
    return send(rangeOwnerName(retry), retry, input);
  }
}

export type RangeMutationRequest = Readonly<{ identity: string; clientId: string; mid: string; token: number }>;

/** Internal static interval only. The caller authorizes the logical request,
 * recomputes the initial token from the original arguments and supplies the
 * activation's prior lookup. All callbacks are synchronous on this driver.
 * The storage adapter must throw on uncertainty and insert without replacing.
 * A null value refuses the mutation, never an automatic WrongRange retry. */
export function rangeMutationTurn(db: DoSqlDriver, name: string | undefined, route: RangeRoute,
  request: RangeMutationRequest, prior: RangePrior,
  turn: {
    load(key: string): RangeOutcome | null;
    local(): boolean;
    apply(): string;
    insert(outcome: RangeOutcome): boolean;
  }): RangeAnswer<string | null> {
  return runOnRange(db, name, route, () => {
    if (request.token !== route.token) return null;
    const key = rangeRetryKey(route, request);
    const decision = rangeRetry(key, turn.load(key.key), prior, () => turn.local());
    if (decision.kind === "refuse") return null;
    if (decision.kind === "replay") return decision.result;
    const result = turn.apply();
    if (typeof result !== "string" || !result || turn.insert({ ...key, result }) !== true)
      throw new Error("Missing range mutation outcome");
    return result;
  });
}
