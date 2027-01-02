// #225. Only after an independent activation has excluded old writers and
// drained pending outcomes. This read cannot establish that exclusion.
import { frozenRangePrior, type FrozenRange, type RangeRoute } from "@freecorps/ember-server";
import { GUARD_READ } from "@freecorps/ember-server/turn-guard";
import { rangeLogicalName, type RangeMutationRequest } from "./ranges.ts";
import { dedupTable } from "./shard.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

type Request = Omit<RangeMutationRequest, "token">;

// Read one slot at a time. Never materialize all encoded answers in the ring.
// Ignore acks here: they cannot retire anything after the freeze.
function* matches(db: DoSqlDriver, pin: FrozenRange, request: Request) {
  const { identity, clientId, mid } = request;
  const tables = [dedupTable(pin.dedup)];
  if (pin.previous) tables.push(dedupTable(pin.dedup - 1));
  const inventory = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '_ember_dedup*' LIMIT 3").rows;
  if (inventory.length !== tables.length || tables.some(t => !inventory.some(row => row.name === t)))
    throw new Error("Unexpected frozen generations");
  for (const table of tables) {
    const rows = db.exec(`SELECT result FROM ${table} WHERE identity = ? AND client_id = ? AND mid = ? LIMIT 2`,
      identity, clientId, mid).rows;
    for (const row of rows) yield row.result;
  }
  let slot = -1;
  for (let i = 0; i < pin.ringRows; i++) {
    const row = db.exec("SELECT slot, dedup FROM _ember_changes WHERE slot > ? AND dedup IS NOT NULL ORDER BY slot LIMIT 1", slot).rows[0];
    if (!row || typeof row.slot !== "number" || !Number.isSafeInteger(row.slot) || typeof row.dedup !== "string")
      throw new Error("Invalid frozen ring slot");
    slot = row.slot;
    const entries: unknown = JSON.parse(row.dedup);
    if (!Array.isArray(entries) || !entries.length) throw new Error("Invalid frozen ring");
    for (const entry of entries) {
      if (!Array.isArray(entry) || !(entry.length === 4 || (entry.length === 5 && entry[4] === 1)) ||
          !entry.slice(0, 4).every(field => typeof field === "string") || !entry[3])
        throw new Error("Invalid frozen ring entry");
      if (entry[0] === identity && entry[1] === clientId && entry[2] === mid) yield entry[3] as string;
    }
  }
}

export function readFrozenRange(db: DoSqlDriver, name: string | undefined, inventory: FrozenRange,
  target: Pick<RangeRoute, "shard" | "generation" | "token">, input: Request) {
  // The proof and every SQL lookup must see the same primitive fields, even for local callers.
  const pin = { ...inventory };
  const route = { shard: target.shard, generation: target.generation, token: target.token };
  const request = { identity: input.identity, clientId: input.clientId, mid: input.mid };
  if (db.depth || db.readOnly || name !== rangeLogicalName(pin.shard)) throw new Error("Unavailable frozen source");
  return db.transaction(() => {
    const meta = new Map(db.exec(`SELECT k, v FROM _ember_rt_meta WHERE k IN
      ('range:frozen','shard','epoch','rt_schema','schema_version','version','dedup_gen','dedup_has_prev')`).rows.map(r => [r.k, r.v]));
    const ring = db.exec("SELECT MAX(version) AS newest, MAX(open) AS guard, COUNT(dedup) AS n FROM _ember_changes").rows[0]!;
    const version = meta.get("version") ?? "0";
    if (meta.get("shard") !== pin.shard || meta.get("epoch") !== pin.epoch || meta.get("rt_schema") !== "5" ||
        meta.get("schema_version") !== pin.schema || meta.get("dedup_gen") !== String(pin.dedup) ||
        (meta.has("dedup_has_prev") && meta.get("dedup_has_prev") !== (pin.previous ? "1" : "0")) ||
        typeof version !== "string" || !/^(0|[1-9][0-9]*)$/.test(version) ||
        Math.max(Number(version), Number(ring.newest ?? 0)) !== pin.version || ring.n !== pin.ringRows ||
        ring.guard !== null || db.exec(GUARD_READ).rows[0]?.open !== null)
      throw new Error("Inconsistent frozen source");
    return frozenRangePrior(pin, meta.get("range:frozen"), route, request, matches(db, pin, request));
  });
}
