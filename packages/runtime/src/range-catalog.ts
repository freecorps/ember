// #225. Side records on an adopted catalog bucket. Only the first explicit
// preparation creates tables. All other uses must verify the existing pair.
import { bucketOf, catalogIdentity, ordinaryCatalogWrite, readCatalogRecords, type CatalogScope, type CreationKey } from "@freecorps/ember-server";
import { inventoryLimit, type InventoryRow } from "./range-inventory.ts";
import { rangeLogicalName } from "./ranges.ts";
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

// Three independent index walks catch orphan copies as well as missing ones.
// Read the keys as bytes so embedded NULs and a leading BOM survive decoding.
export function catalogInventoryRows(db: Db, scope: CatalogScope, after: string | null): InventoryRow[] {
  const { kind, n, bucket } = scope;
  if (after !== null && (!rangeLogicalName(after).startsWith(kind + ":") || bucketOf(after, n) !== bucket))
    throw new Error("Invalid range inventory cursor");
  const where = after === null ? "" : " AND key > ?";
  const args = after === null ? [kind] : [kind, canonicalId(after)[1]];
  const scan = (table: typeof tables[number] | "_ember_dir_shards") => {
    // Bound the bytes crossing into JS even on a damaged store. A key
    // has at most 190 UTF-16 units. Both known marker formats fit in 64 bytes.
    const fields = table === "_ember_dir_shards"
      ? "malformed = 0 AND origin IN ('shard','legacy') AS valid, origin = 'shard' AS claimed"
      : "CASE WHEN length(identity) <= 64 THEN identity END AS identity";
    return db.sql.exec(`SELECT CASE WHEN typeof(key) = 'text' AND length(CAST(key AS BLOB)) <= 1024
      THEN CAST(key AS BLOB) END AS bytes, ${fields} FROM ${table}
      WHERE kind = ?${where} ORDER BY key LIMIT ?`, ...args, inventoryLimit).toArray();
  };
  const rows = scan("_ember_dir_shards"), claims = scan(tables[0]), reservations = scan(tables[1]);
  if (rows.length !== claims.length || rows.length !== reservations.length)
    throw new Error("Incomplete range inventory records");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const key = (row: typeof rows[number]) => {
    if (!(row.bytes instanceof ArrayBuffer)) throw new Error("Invalid range inventory key");
    return decoder.decode(row.bytes);
  };
  return rows.map((row, i) => {
    const claim = claims[i]!, reservation = reservations[i]!;
    const k = key(row), shard = rangeLogicalName(kind + ":" + k);
    if (key(claim) !== k || key(reservation) !== k || bucketOf(shard, n) !== bucket ||
        !(claim.identity instanceof ArrayBuffer) || !(reservation.identity instanceof ArrayBuffer))
      throw new Error("Mismatched range inventory records");
    const pair = readCatalogRecords(shard, row.valid === 1 ? "present" : "malformed", claim.identity, reservation.identity);
    if (pair && ordinaryCatalogWrite(pair) === "replay") return { plan: "ordinary", shard };
    const a = pair?.registration, b = pair?.reservation;
    if (!a || !b || a === "ordinary" || b === "ordinary" || row.claimed !== 1 ||
        a.id !== b.id || a.schema !== b.schema || a.schema !== scope.schema)
      throw new Error("Invalid range inventory records");
    return a;
  });
}
