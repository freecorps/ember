// The keys of a table's rows in format 4 (storage.ts), made of the ones that it stores in another format. They are cut out of those bytes, never
// computed again from the document: a string with half a surrogate pair does not read back as it was written. For what makes a new table of an
// old one: the upgrade (upgrade.ts), and the tables of an import (fine.ts).

import { dbIndexObject, dbIndexesOf } from "./ddl.ts";
import { q, type SqlDriver, type SqlRow } from "./driver.ts";
import { ownOf } from "./migrate.ts";
import type { TableManifest } from "./schema.ts";
import { keyColumn, leftOut, ownKeySql, type OwnKey, type TableStorage } from "./storage.ts";

export const rows = (driver: SqlDriver, sql: string, ...p: Array<string | number | null | Uint8Array>): SqlRow[] => driver.exec(sql, ...p).rows;
/** Bytes of `encodeKey([_creationTime, _id])` that are not of the id: a number, and the tag and the end of a string. */
const TIE_BYTES = 11;
/** How long the row's `encodeKey([_creationTime, _id])` is. */
export const tieLength = (of: string): string => `(length(CAST(${of}"_id" AS BLOB)) + ${TIE_BYTES})`;
export const sameOwn = (a: OwnKey | undefined, b: OwnKey | undefined): boolean => a?.field === b?.field && a?.value === b?.value;

/** A key of the new table by the old row's columns (`of`: what they are called, `NEW.` or an alias). `by`: the column it is made of. */
export type NewKey = { column: string; by: string; sql: (of: string) => string };

export const newKeys = (t: TableManifest, from: TableStorage, to: TableStorage): NewKey[] =>
  dbIndexesOf(t).flatMap((i) => {
    const column = keyColumn(i, to);
    if (column === undefined) return [];
    const [stored, own, cut] = [keyColumn(i, from), leftOut(i, from), leftOut(i, to)];
    const sql = (of: string): string => {
      const c = stored === undefined ? undefined : `${of}${q(stored)}`;
      const fields = c === undefined ? "x''" : from.v4 ? c : `substr(${c}, 1, length(${c}) - ${tieLength(of)})`;
      if (own && cut) return fields;
      if (own) return `CAST(${ownKeySql(own)} || ${fields} AS BLOB)`;
      return cut ? `substr(${fields}, ${cut.key.length + 1})` : fields;
    };
    return [{ column, by: stored ?? "_id", sql }];
  });

/**
 * The shard key that the new keys can leave out; or, where a row holds another one, why they cannot (`whole`). `legacy`: the new table has the
 * column of that name, so there is one place less for the column that says so.
 */
export function keptOut(driver: SqlDriver, table: string, t: TableManifest, from: TableStorage, shard: string | null | undefined, legacy: boolean): { own: OwnKey | undefined; whole: string | undefined } {
  let own = ownOf(table, t, shard, legacy);
  let whole: string | undefined;
  if (own && !sameOwn(own, from.own)) {
    const led = dbIndexesOf(t).some((i) => i.fields[0] === own!.field && !i.sparse);
    if (!led) own = undefined;
    else {
      const other = misplacedRows(driver, table, t, from, own);
      if (other.length) {
        whole = `its keys keep ${own.field}: ${other.length > 4 ? "more than 4 rows hold" : `${other.length} row(s) hold`} another value than this shard's key (${other.slice(0, 4).join(", ")})`;
        own = undefined;
      }
    }
  }
  return { own, whole };
}

/** Ids of rows whose key does not start with `own`, at most 5: by the ends of an index that the shard key leads, so the size of the table does not matter. */
export function misplacedRows(driver: SqlDriver, table: string, t: TableManifest, from: TableStorage, own: OwnKey): string[] {
  const led = dbIndexesOf(t).find((i) => i.fields[0] === own.field && !i.sparse)!;
  // (Its keys leave out another value: every row holds that one.)
  if (from.own?.field === own.field) return rows(driver, `SELECT "_id" FROM ${q(table)} LIMIT 5`).map((r) => String(r._id));
  const column = q(keyColumn(led, from)!);
  // After a value comes the next one's type, or the end: 0xFF only where the text goes on with a NUL.
  const past = new Uint8Array(own.key.length + 1).fill(0xff);
  past.set(own.key);
  const by = `FROM ${q(table)} INDEXED BY ${q(dbIndexObject(table, led, from)!.name)} WHERE ${column}`;
  return [...rows(driver, `SELECT "_id" ${by} < ? LIMIT 5`, own.key), ...rows(driver, `SELECT "_id" ${by} >= ? LIMIT 5`, past)].slice(0, 5).map((r) => String(r._id));
}
