// #225. Only after an independent activation has excluded old writers and
// drained pending outcomes. This read cannot establish that exclusion.
import { frozenRangeMarker, frozenRangePrior, rangeObserver, verifyRangeRestart, type FrozenRange, type RangeRestart, type RangeRoute } from "@freecorps/ember-server";
import { GUARD_KEY, GUARD_READ } from "@freecorps/ember-server/turn-guard";
import { rangeLogicalName, type RangeMutationRequest } from "./ranges.ts";
import { dedupTable, entryUnits, MAX_VOLATILE, MAX_VOLATILE_ENTRY_UNITS, MAX_VOLATILE_UNITS } from "./shard.ts";
import { requireTurnGuard } from "./turn-guard.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

type Request = Omit<RangeMutationRequest, "token">;

export const sealedSchema = "5+range-frozen";

function inspect(db: DoSqlDriver, pin: FrozenRange, schema: string) {
  const meta = new Map(db.exec(`SELECT k, v FROM _ember_rt_meta WHERE k IN
    ('range:frozen','shard','epoch','rt_schema','schema_version','version','dedup_gen','dedup_has_prev')`).rows.map(r => [r.k, r.v]));
  const ring = db.exec("SELECT MAX(version) AS newest, MAX(open) AS guard, COUNT(dedup) AS n FROM _ember_changes").rows[0]!;
  const version = meta.get("version") ?? "0";
  if (meta.get("shard") !== pin.shard || meta.get("epoch") !== pin.epoch || meta.get("rt_schema") !== schema ||
      meta.get("schema_version") !== pin.schema || meta.get("dedup_gen") !== String(pin.dedup) ||
      (meta.has("dedup_has_prev") && meta.get("dedup_has_prev") !== (pin.previous ? "1" : "0")) ||
      typeof version !== "string" || !/^(0|[1-9][0-9]*)$/.test(version) ||
      Math.max(Number(version), Number(ring.newest ?? 0)) !== pin.version || ring.n !== pin.ringRows ||
      ring.guard !== null || db.exec(GUARD_READ).rows[0]?.open !== null)
    throw new Error("Inconsistent frozen source");
  const tables = [dedupTable(pin.dedup)];
  if (pin.previous) tables.push(dedupTable(pin.dedup - 1));
  const inventory = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '_ember_dedup*' LIMIT 3").rows;
  if (inventory.length !== tables.length || tables.some(t => !inventory.some(row => row.name === t)))
    throw new Error("Unexpected frozen generations");
  return { tables, marker: meta.get("range:frozen") };
}

// Walk one occupied slot at a time. Acks cannot retire frozen results.
function* ringEntries(db: DoSqlDriver, pin: FrozenRange) {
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
      yield entry as [string, string, string, string] | [string, string, string, string, 1];
    }
  }
}

function* matches(db: DoSqlDriver, pin: FrozenRange, tables: string[], request: Request) {
  const { identity, clientId, mid } = request;
  for (const table of tables) {
    const rows = db.exec(`SELECT result FROM ${table} WHERE identity = ? AND client_id = ? AND mid = ? LIMIT 2`,
      identity, clientId, mid).rows;
    for (const row of rows) yield row.result;
  }
  for (const entry of ringEntries(db, pin))
    if (entry[0] === identity && entry[1] === clientId && entry[2] === mid) yield entry[3];
}

// Only after external exclusion and drain. This turn cannot stop a warm
// instance. Successful return is neither a durable receipt nor a restart.
export function sealRangeTurn(db: DoSqlDriver, name: string | undefined, inventory: FrozenRange, instance: string,
  entries: Iterable<readonly string[]>, now: number) {
  const pin = { ...inventory };
  const marker = frozenRangeMarker(pin);
  if (db.depth || db.readOnly || instance !== pin.sealer || name !== rangeLogicalName(pin.shard) || !Number.isSafeInteger(now) || now < 0)
    throw new Error("Unavailable range seal");
  const pending = new Map<string, [string, string, string, string]>();
  let total = 0;
  for (const row of entries) {
    if (!Array.isArray(row) || row.length !== 4) throw new Error("Invalid resident entry");
    const [identity, clientId, mid, result] = row as [string, string, string, string];
    if (typeof result !== "string") throw new Error("Invalid resident result");
    const entry: [string, string, string, string] = [identity, clientId, mid, result];
    // Validate the original wire bytes with the same decoder as a lookup.
    // No placement is decided here. The token in this check is discarded.
    frozenRangePrior(pin, marker, { ...pin, token: 0 }, { identity, clientId, mid }, [result]);
    const key = JSON.stringify([identity, clientId, mid]);
    const units = entryUnits(entry);
    total += units;
    if (pending.has(key) || pending.size >= MAX_VOLATILE || units > MAX_VOLATILE_ENTRY_UNITS || total > MAX_VOLATILE_UNITS)
      throw new Error("Invalid resident inventory");
    pending.set(key, entry);
  }
  requireTurnGuard(db);
  db.transaction(() => {
    const source = inspect(db, pin, "5");
    if (source.marker !== undefined) throw new Error("Existing range freeze");
    const guard = db.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_ember_guard'").rows[0]?.sql;
    if (guard !== `CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY, ${GUARD_KEY})` ||
        db.exec("SELECT 1 FROM _ember_never LIMIT 1").rows.length)
      throw new Error("Invalid range seal guard");
    for (const entry of ringEntries(db, pin))
      if (pending.has(JSON.stringify(entry.slice(0, 3)))) throw new Error("Resident result in ring");
    for (const [identity, client, mid, result] of pending.values()) {
      for (const table of source.tables)
        if (db.exec(`SELECT 1 FROM ${table} WHERE identity = ? AND client_id = ? AND mid = ? LIMIT 1`,
          identity, client, mid).rows.length) throw new Error("Resident result in generation");
      db.exec(`INSERT INTO ${dedupTable(pin.dedup)} (identity, client_id, mid, at, result) VALUES (?, ?, ?, ?, ?)`,
        identity, client, mid, now, result);
    }
    db.exec("INSERT INTO _ember_rt_meta VALUES ('range:frozen', ?)", marker);
    const stop = db.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'rt_schema' AND v = '5' RETURNING v", sealedSchema);
    if (stop.rows.length !== 1 || stop.rows[0]?.v !== sealedSchema) throw new Error("Missing range stop");
  });
}

// The only acceptable stop is the schema refusal for this exact sealed
// image. Use the stopped driver's SELECT-only path throughout.
function stopped<T>(db: DoSqlDriver, name: string | undefined, pin: FrozenRange, instance: string,
  run: (source: ReturnType<typeof inspect>) => T): T {
  if (db.depth || db.readOnly?.code !== "RuntimeSchemaTooNew" || name !== rangeLogicalName(pin.shard) ||
      !rangeObserver(pin, instance)) throw new Error("Unavailable frozen source");
  frozenRangeMarker(pin);
  return db.transaction(() => run(inspect(db, pin, sealedSchema)));
}

// The caller must use this boot's local Shard.instance and still hold the
// pause. Confirmation is repeatable, including after a second eviction.
export function confirmSealedRange(db: DoSqlDriver, name: string | undefined, inventory: FrozenRange, instance: string): RangeRestart {
  const pin = { ...inventory };
  return stopped(db, name, pin, instance, ({ marker }) => {
    if (typeof marker !== "string" || !verifyRangeRestart(pin, { marker, observer: instance }))
      throw new Error("Wrong frozen range source");
    for (const _entry of ringEntries(db, pin)) { /* validate every occupied slot */ }
    return { marker, observer: instance };
  });
}

export function readSealedRange(db: DoSqlDriver, name: string | undefined, inventory: FrozenRange, instance: string,
  target: Pick<RangeRoute, "shard" | "generation" | "token">, input: Request) {
  // The proof and every SQL lookup must see the same primitive fields, even for local callers.
  const pin = { ...inventory };
  const route = { shard: target.shard, generation: target.generation, token: target.token };
  const request = { identity: input.identity, clientId: input.clientId, mid: input.mid };
  return stopped(db, name, pin, instance, ({ marker, tables }) =>
    frozenRangePrior(pin, marker, route, request, matches(db, pin, tables, request)));
}
