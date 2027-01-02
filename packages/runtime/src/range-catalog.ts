// #225. Side records on an adopted catalog bucket. Only the first explicit
// preparation creates tables. All other uses must verify the existing pair.
import { catalogIdentity, readCatalogRecords, type CreationKey } from "@freecorps/ember-server";
import type { DirBucket } from "./directory.ts";
import { canonicalId } from "./directory-identity.ts";

type Db = DirBucket["db"];
const tables = ["_ember_range_claims", "_ember_range_reservations"] as const;
const ddl = (table: typeof tables[number]) =>
  `CREATE TABLE ${table} (kind TEXT NOT NULL, key TEXT NOT NULL, identity BLOB NOT NULL, PRIMARY KEY (kind, key)) STRICT, WITHOUT ROWID`;

export function createCatalogTables(db: Db) {
  for (const table of tables) db.sql.exec(ddl(table));
}

export function checkCatalogTables(db: Db) {
  const rows = db.sql.exec("SELECT name, sql FROM sqlite_master WHERE tbl_name IN (?, ?) LIMIT 3", ...tables).toArray();
  if (rows.length !== tables.length || tables.some(table => !rows.some(r => r.name === table && r.sql === ddl(table))))
    throw new Error("Unexpected range catalog tables");
}

/** All three reads belong to the same guarded transaction as the decision.
 * A missing row is distinct from a failed read or an unreadable value. */
export function catalogRecords(db: Db, shard: string) {
  const args = canonicalId(shard);
  const row = db.sql.exec("SELECT malformed FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...args).toArray()[0];
  const read = (table: typeof tables[number]) => {
    const copy = db.sql.exec(`SELECT identity FROM ${table} WHERE kind = ? AND key = ?`, ...args).toArray()[0];
    if (!copy) return null;
    if (!(copy.identity instanceof ArrayBuffer)) throw new Error("Invalid range catalog identity");
    return copy.identity;
  };
  return readCatalogRecords(shard, !row ? "absent" : row.malformed === 0 ? "present" : "malformed",
    read(tables[0]), read(tables[1]));
}

/** Only after the writer rule authorized insertion. Never replace or repair. */
export function insertCatalogCopies(db: Db, key: CreationKey | { ordinary: string }) {
  const args = canonicalId("ordinary" in key ? key.ordinary : key.shard);
  const identity = catalogIdentity("ordinary" in key ? "ordinary" : key);
  for (const table of tables)
    db.sql.exec(`INSERT INTO ${table} (kind, key, identity) VALUES (?, ?, ?)`, ...args, identity);
}
