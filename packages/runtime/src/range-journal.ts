// #225. Internal directory turns and old-name probe. The caller must establish fresh-tenant
// eligibility and obtain actual replies from the catalog and owner before use.
import { pristineRangeStorage, advanceCreation, creationJournal, EmberError, type CatalogScope, type LegacyProbe, type CreationAck, type CreationJournal, type RangeMap } from "@freecorps/ember-server";
import { rangeDirectoryName, rangeLogicalName } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export const rangeMetaDdl = "CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT";
const key = "range:creation";
const initial = Object.freeze({ lo: 0, hi: 65536, owner: 1, epoch: 1 });
const entry = JSON.stringify(initial);
const header = (shard: string) => JSON.stringify({ shard, generation: 1, version: 1 });

/** Before ordinary boot, under a trusted enrollment that excludes old writers.
 * This never initializes the old object. Even leftover guard DDL is ambiguous
 * here: the new directory and owner live under different physical names. */
export function probeLegacyShard(db: DoSqlDriver, name: string | undefined, scope: CatalogScope,
  request: CreationJournal): LegacyProbe | null {
  const { plan, shard, schema, id, phase } = creationJournal(request);
  if (db.readOnly || phase !== "claim" || name !== rangeLogicalName(shard) ||
      schema !== scope.schema || shard.slice(0, shard.indexOf(":")) !== scope.kind) return null;
  if (db.exec("SELECT 1 FROM sqlite_master LIMIT 1").rows.length) return null;
  return { plan, shard, schema, id, scope: { ...scope }, pristine: true };
}

function check(db: DoSqlDriver, name: string | undefined, shard: string) {
  if (name !== rangeDirectoryName(shard)) throw new Error("Wrong range directory");
  if (db.readOnly) throw new EmberError(db.readOnly.code, db.readOnly.message, db.readOnly.data);
}

// A pristine database, a journal alone, or that journal and its complete first map.
// Never adopt an old object or reconstruct a lost record. Later maps need their own protocol.
function read(db: DoSqlDriver, shard: string, schema: string): CreationJournal {
  const objects = db.exec("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT IN ('_ember_guard', '_ember_never') LIMIT 2").rows;
  if (objects.length !== 1 || objects[0]?.sql !== rangeMetaDdl) throw new Error("Unexpected range directory storage");
  const rows = db.exec("SELECT k, v FROM _ember_rt_meta ORDER BY k LIMIT 4").rows;
  const raw = rows[0]?.v;
  if (rows[0]?.k !== key || typeof raw !== "string") throw new Error("Missing range creation journal");
  const j = creationJournal(JSON.parse(raw) as CreationJournal);
  if (j.shard !== shard || j.schema !== schema || JSON.stringify(j) !== raw)
    throw new Error("Unexpected range creation journal");
  if (j.phase === "published" ? rows.length !== 3 ||
      rows[1]?.k !== "range:entry:00000" || rows[1].v !== entry ||
      rows[2]?.k !== "range:head" || rows[2].v !== header(shard) : rows.length !== 1)
    throw new Error("Inconsistent initial range map");
  return j;
}

/** A read cannot begin or join creation. The deployment supplies the publication
 * selected at provisioning. Validate its journal, header and sole entry together. */
export function readPublishedRange(db: DoSqlDriver, name: string | undefined, expected: CreationJournal): RangeMap {
  const pin = creationJournal(expected);
  check(db, name, pin.shard);
  return db.transaction(() => {
    const actual = read(db, pin.shard, pin.schema);
    if (pin.phase !== "published" || actual.phase !== "published" || actual.id !== pin.id || actual.copy !== pin.copy)
      throw new Error("Unexpected range publication");
    // read() compared both stored rows byte for byte with these single-v1 values.
    return { shard: pin.shard, generation: 1, version: 1, entries: [initial] };
  });
}

/** Explicit begin or join. Never call in response to a missing map on a lookup. */
export function beginCreation(db: DoSqlDriver, name: string | undefined, shard: string, schema: string,
  fresh: () => string = () => crypto.randomUUID()): CreationJournal {
  check(db, name, shard);
  return db.transaction(() => {
    if (!pristineRangeStorage(db)) return read(db, shard, schema);
    const j = creationJournal({ plan: "single-v1", shard, schema, id: fresh(), phase: "claim", copy: null });
    db.exec(rangeMetaDdl);
    db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", key, JSON.stringify(j));
    return j;
  });
}

/** Acknowledgements cannot initialize state. Only the final guarded turn makes the
 * directory readable, committing the journal, header and single entry together. */
export function acknowledgeCreation(db: DoSqlDriver, name: string | undefined, ack: CreationAck): CreationJournal {
  check(db, name, ack.shard);
  return db.transaction(() => {
    const before = read(db, ack.shard, ack.schema);
    const after = advanceCreation(before, ack);
    if (!after) throw new Error("Conflicting range creation acknowledgement");
    if (after === before) return before;
    db.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = ?", JSON.stringify(after), key);
    if (after.phase === "published") {
      db.exec("INSERT INTO _ember_rt_meta VALUES ('range:entry:00000', ?)", entry);
      db.exec("INSERT INTO _ember_rt_meta VALUES ('range:head', ?)", header(after.shard));
    }
    return after;
  });
}
