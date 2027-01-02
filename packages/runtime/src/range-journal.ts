// #225. Internal directory turns only. The caller must establish fresh-tenant
// eligibility and obtain actual replies from the catalog and owner before use.
import { advanceCreation, creationJournal, EmberError, type CreationAck, type CreationJournal } from "@freecorps/ember-server";
import { GUARD_DDL } from "@freecorps/ember-server/turn-guard";
import { rangeDirectoryName } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

const ddl = "CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT";
const key = "range:creation";
const entry = JSON.stringify({ lo: 0, hi: 65536, owner: 1, epoch: 1 });
const header = (shard: string) => JSON.stringify({ shard, generation: 1, version: 1 });

function check(db: DoSqlDriver, name: string | undefined, shard: string) {
  if (name !== rangeDirectoryName(shard)) throw new Error("Wrong range directory");
  if (db.readOnly) throw new EmberError(db.readOnly.code, db.readOnly.message, db.readOnly.data);
}

// A kill before the guard opens can commit a prefix of its DDL. SQLite drops
// IF NOT EXISTS from sqlite_master. No application or guard row may survive here.
const guardTables = GUARD_DDL.split("; ").map(sql => sql.replace(" IF NOT EXISTS", ""));
function pristine(db: DoSqlDriver) {
  const objects = db.exec("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name DESC LIMIT 3").rows;
  if (!objects.length) return true;
  if (objects.some((row, i) => row.sql !== guardTables[i])) return false;
  if (db.exec("SELECT 1 FROM _ember_never LIMIT 1").rows.length) return false;
  return objects.length === 1 || !db.exec("SELECT 1 FROM _ember_guard LIMIT 1").rows.length;
}

// A pristine database, a journal alone, or that journal and its complete first map.
// Never adopt an old object or reconstruct a lost record. Later maps need their own protocol.
function read(db: DoSqlDriver, shard: string, schema: string): CreationJournal {
  const objects = db.exec("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT IN ('_ember_guard', '_ember_never') LIMIT 2").rows;
  if (objects.length !== 1 || objects[0]?.sql !== ddl) throw new Error("Unexpected range directory storage");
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

/** Explicit begin or join. Never call in response to a missing map on a lookup. */
export function beginCreation(db: DoSqlDriver, name: string | undefined, shard: string, schema: string,
  fresh: () => string = () => crypto.randomUUID()): CreationJournal {
  check(db, name, shard);
  return db.transaction(() => {
    if (!pristine(db)) return read(db, shard, schema);
    const j = creationJournal({ plan: "single-v1", shard, schema, id: fresh(), phase: "claim", copy: null });
    db.exec(ddl);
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
