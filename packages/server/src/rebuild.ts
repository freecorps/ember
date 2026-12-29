// What a shard computes from its documents, rebuilt from them: the end of an import (importer.ts) and an operator who
// accepts the data a half-saved transaction left (docs/design/partial-writes.md §5, #493).

import { hasUpgrades, stopUpgrade, UPGRADE_TABLE, upgradeTables } from "./upgrade-state.ts";
import { AGGREGATE_KIND } from "./aggregate.ts";
import { CREATION_INDEX, ownedObjects, SYSTEM_DDL } from "./ddl.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { deletedUpTo, refsOf, shapeHasRefs } from "./blobs.ts";
import { FILES_TABLE, IS_BLOB, wasDeleted } from "./files.ts";
import { COLD_REFS, finishMove } from "./cold.ts";
import { counted as countedNow, openImport } from "./import-window.ts";
import type { IndexKind } from "./indexKinds.ts";
import { decodeRow, projectLayout, tableLayout } from "./layout.ts";
import { BACKFILL_START, conversionTables, introspect, rowsUpTo, type Introspection } from "./migrate.ts";
import { REPLICATED_SOURCE } from "./replica.ts";
import type { SchemaManifest } from "./schema.ts";
import { keyColumn, storageAhead, storageTooNew } from "./storage.ts";
import type { IndexSpec, OwnedObject } from "./types.ts";

/** Largest JSON parameter of one bulk statement (DO SQLite caps a value at 2 MB). */
const BULK_JSON_MAX = 900_000;

export type RebuildReport = {
  /** Indexes the backfill fills again; until it does, a query that uses one throws `IndexNotReady`. */
  staged: Array<{ table: string; index: string; kind: string }>;
  /** Files with a reference, when some table has file fields and they were counted again. */
  refcounts: number | null;
};

/** Empties an index (its objects dropped and created again) and stages it: the backfill adds every row once. */
export function restageIndex(driver: SqlDriver, table: string, index: string, kind: string, objects: readonly OwnedObject[]): void {
  for (const o of [...objects].reverse()) driver.exec(`DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
  for (const o of objects) driver.exec(o.sql);
  stageIndex(driver, table, index, kind);
}

/** The backfill goes over every row the table has now. */
export function stageIndex(driver: SqlDriver, table: string, index: string, kind: string): void {
  const until = Number(driver.exec(`SELECT coalesce(max("_rowid"), 0) AS m FROM ${q(table)}`).rows[0]!.m);
  driver.exec(
    `INSERT INTO "_ember_indexes" ("tbl", "name", "kind", "cursor", "until") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("tbl", "name") DO UPDATE SET "kind" = excluded."kind", "cursor" = excluded."cursor", "until" = excluded."until"`,
    table, index, kind, BACKFILL_START, until,
  );
}

/**
 * The rows an acceptance reads at most to count the file references (documents of the tables that may name files, and
 * `_files`): past it, one transaction may not end within the object's CPU limit, and it is refused before it starts.
 */
export const RECOUNT_MAX_ROWS = 1_000_000;

export type RebuildOptions = {
  /** The shard's name: a `.replicated()` table is `global:main`'s own data and a copy anywhere else. */
  shard: string | null;
  /** Default `RECOUNT_MAX_ROWS`. */
  maxRows?: number;
};

/**
 * Whether some document may be missing from a `db` index whose column and SQLite index are both there. A document's keys
 * are columns of its row, written with it; but a migration adds the column empty, and stages its backfill in a later
 * statement. A key is NULL only until it is filled, so one seek in the index tells. A sparse index holds no NULL to find,
 * and its column may have some for good: it always counts as unfilled.
 */
const maybeUnfilled = (driver: SqlDriver, table: string, index: IndexSpec, column: string): boolean =>
  index.sparse === true || driver.exec(`SELECT 1 AS x FROM ${q(table)} WHERE ${q(column)} IS NULL LIMIT 1`).rows.length > 0;

/**
 * Everything derived from the documents, for a shard whose last transaction was saved halfway: aggregates, search and
 * external indexes are staged, and so is a `db` index that may miss documents (`maybeUnfilled`); `_files` refcounts are
 * counted again (one too low would have the GC delete a file that is referenced), and the next `migrate()` checks every
 * table's objects against the schema. The documents stay as they are, but for those that were leaving for the archive and
 * whose lines there count by now (`finishMove`).
 *
 * It works from the schema stored in the shard, not from the deployed one, which the shard may not have migrated to yet.
 * A storage conversion cut between dropping a table and renaming its new copy is finished: the copy has every row.
 * Refuses (`PartialWrite`) when a table of that schema is gone with nothing in its place: what is left would be taken for
 * an empty one. A copy of another shard's table may be gone: the next migration makes it, and the source fills it.
 * In the caller's transaction.
 */
export function rebuildDerived(driver: SqlDriver, kinds: ReadonlyMap<string, IndexKind>, o: RebuildOptions): RebuildReport {
  let cur = introspect(driver);
  if (storageAhead(cur.storageMarker)) throw storageTooNew(cur.storageMarker!);
  const out: RebuildReport = { staged: [], refcounts: null };
  const m = cur.stored;
  // Never migrated: no document.
  if (!m) return out;
  if (finishConversions(driver, m, cur)) cur = introspect(driver);
  const isCopy = (t: string) => m.tables[t]!.replica !== undefined || (!!m.tables[t]!.replicated && o.shard !== null && o.shard !== REPLICATED_SOURCE);
  const gone = Object.keys(m.tables).filter((t) => !cur.tables.has(t) && !isCopy(t));
  if (gone.length) {
    throw new EmberError("PartialWrite", `The transaction saved halfway was replacing ${gone.map((t) => JSON.stringify(t)).join(", ")}, which is gone. The table may have been empty, which nothing left in the shard can tell: if it was not, accepting the data would lose every document of it. Only a restore brings the shard back.`, { tables: gone });
  }
  finishMove(driver, new Set(cur.tables.keys()));
  const files = Object.values(m.tables).some((t) => shapeHasRefs(t.document));
  if (files) assertCountable(driver, m, cur, o.maxRows ?? RECOUNT_MAX_ROWS);
  for (const s of SYSTEM_DDL) driver.exec(s);
  for (const [table, t] of Object.entries(m.tables)) {
    const have = cur.tables.get(table);
    if (!have) continue;
    // A kind this deployment does not have: its migration drops the index, or refuses.
    const known = { ...t, indexes: t.indexes.filter((i) => i.kind === "db" || kinds.has(i.kind)) };
    for (const { index, objects } of ownedObjects(table, known, kinds, tableLayout(table, t), have.storage)) {
      if (index.kind === "db") {
        // Without its column or its SQLite index, the next migration makes both and stages it. (One that has neither in this storage misses nothing.)
        const column = keyColumn(index, have.storage);
        const there = column !== undefined && have.columns.has(column) && objects.length > 0 && objects.every((o) => have.objects.has(o.name));
        if (!there || !maybeUnfilled(driver, table, index, column)) continue;
        stageIndex(driver, table, index.name, index.kind);
        out.staged.push({ table, index: index.name, kind: index.kind });
        continue;
      }
      if (index.kind !== AGGREGATE_KIND && !kinds.get(index.kind)?.backfill) continue;
      restageIndex(driver, table, index.name, index.kind, objects);
      out.staged.push({ table, index: index.name, kind: index.kind });
    }
  }
  // A table the schema no longer has: a deploy that brings it back makes every index again, except the one it knows by name.
  for (const table of keptTables(m, cur)) {
    const have = cur.tables.get(table)!;
    const name = `${table}__${CREATION_INDEX.name}`;
    const column = keyColumn(CREATION_INDEX, have.storage);
    if (have.objects.has(name) && column !== undefined && have.columns.has(column) && maybeUnfilled(driver, table, CREATION_INDEX, column)) driver.exec(`DROP INDEX ${q(name)}`);
  }
  if (files) out.refcounts = recountFiles(driver, m, { cur });
  driver.exec(`DELETE FROM "_ember_meta" WHERE "key" = 'version'`);
  return out;
}

/** The new copy of a table whose old one is gone takes its name (the copy is filled before the drop); one next to it is a leftover. */
function finishConversions(driver: SqlDriver, m: SchemaManifest, cur: Introspection): boolean {
  let changed = false;
  for (const table of Object.keys(m.tables)) {
    for (const copy of conversionTables(table)) {
      if (!driver.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, copy).rows.length) continue;
      driver.exec(cur.tables.has(table) ? `DROP TABLE ${q(copy)}` : `ALTER TABLE ${q(copy)} RENAME TO ${q(table)}`);
      changed = true;
    }
  }
  // An upgrade cut while the copy took the table's name: it was full, and compared. Any other is started again (upgrade.ts).
  if (!hasUpgrades(driver)) return changed;
  for (const { tbl } of driver.exec(`SELECT "tbl" FROM "${UPGRADE_TABLE}"`).rows) {
    const table = String(tbl);
    const [copy] = upgradeTables(table);
    if (!cur.tables.has(table) && driver.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, copy).rows.length) driver.exec(`ALTER TABLE ${q(copy)} RENAME TO ${q(table)}`);
    stopUpgrade(driver, table, true, true);
    changed = true;
  }
  return changed;
}

/** Tables with data that the schema no longer has (`keepTable`): a later deploy may bring them back, with the files they name. */
const keptTables = (m: SchemaManifest, cur: Introspection): string[] => [...cur.tables].filter(([t, have]) => !Object.hasOwn(m.tables, t) && have.hasData).map(([t]) => t);

function assertCountable(driver: SqlDriver, m: SchemaManifest, cur: Introspection, max: number): void {
  if (countable(driver, m, max, cur)) return;
  throw new EmberError("PartialWrite", `Accepting the data counts the file references again in one transaction, and this shard has more than ${max} documents and files to read for it, which may not end within the object's CPU limit. Nothing was changed. Only a restore brings the shard back.`);
}

/** Whether `recountFiles` reads at most `max` rows. */
export function countable(driver: SqlDriver, m: SchemaManifest, max: number, cur: Introspection = introspect(driver)): boolean {
  let left = max;
  return [...Object.keys(m.tables).filter((t) => cur.tables.has(t) && shapeHasRefs(m.tables[t]!.document)), ...keptTables(m, cur), FILES_TABLE].every((t) => (left -= rowsUpTo(driver, t, left + 1)) >= 0);
}

/** The references counted so far, by file id: a table, so that no count of a big shard sits in memory whole. */
const COUNTS = `"_ember_recount"`;
/** What one page of documents may bring into memory: rows, and the length of their columns (UTF-16 units). */
const PAGE_ROWS = 1000;
const PAGE_UNITS = 4_000_000;
/** How many ids of files that the shard does not have are named. */
const MISSING_IDS = 5;
const hasColdRefs = (driver: SqlDriver): boolean => driver.exec(`SELECT 1 AS x FROM pragma_table_info('${COLD_REFS}') LIMIT 1`).rows.length > 0;
/** Files and bodies that documents name and the shard does not have: how many, and the first few ids. */
export type MissingFiles = { count: number; ids: string[] };

/** Distinct ids counted in memory before they go to `COUNTS`, and `_files` rows updated by one statement. */
const COUNTED = 10_000;

/**
 * Every `_files` refcount (files, and bodies of `v.blob()` fields) from the documents: those of the schema's tables with such fields, and those of the tables it
 * no longer has (`cur`), whose data is kept. Of those the shape is unknown, so every string equal to a file's id counts: a
 * count too high keeps a file, one too low deletes it. In the caller's transaction. A body that no document names starts its grace:
 * unlike a file, nobody could delete it.
 *
 * A body that is gone (`gone`: `goneUpTo`) keeps its count of 0 and its time, whoever names it: a delete of its object may be under way.
 * Without `gone`, it is what this database wrote down before each delete, and not the clock: after a transaction that was saved halfway, or
 * a count by an older runtime, a document may name a body whose row says that nobody does, and a shard that has slept since then has deleted nothing.
 *
 * It ends what an open import holds (import-window.ts). What lost its last counted reference meanwhile starts its grace now: until the import's
 * documents are counted nobody could tell that it was the last.
 * `missing` (the end of an import) hears of the files that the schema's tables name and the shard does not have, if there are any: one that is gone is among them,
 * and one that the app deleted is not.
 */
export function recountFiles(driver: SqlDriver, m: SchemaManifest, o: { cur?: Introspection; gone?: number; missing?: (f: MissingFiles) => void } = {}): number {
  const { cur = introspect(driver), missing } = o;
  const rows = (sql: string, ...p: Array<string | number>): SqlRow[] => driver.exec(sql, ...p).rows;
  const GONE = `${IS_BLOB} AND "refcount" = 0 AND "zero_since" IS NOT NULL AND "zero_since" <= ${Number(o.gone ?? deletedUpTo((sql, ...p) => driver.exec(sql, ...p).rows))}`;
  driver.exec(`DROP TABLE IF EXISTS ${COUNTS}`);
  driver.exec(`CREATE TABLE ${COUNTS} ("id" TEXT PRIMARY KEY, "n" INTEGER NOT NULL) STRICT, WITHOUT ROWID`);
  const counts = new Map<string, number>();
  const flush = () => {
    for (const chunk of jsonChunks([...counts].map(([id, n]) => JSON.stringify([id, n])))) {
      driver.exec(
        `INSERT INTO ${COUNTS} ("id", "n") SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true ON CONFLICT ("id") DO UPDATE SET "n" = "n" + excluded."n"`,
        chunk,
      );
    }
    counts.clear();
  };
  for (const [table, t] of Object.entries(m.tables)) {
    const have = cur.tables.get(table);
    if (!have || !shapeHasRefs(t.document)) continue;
    const full = tableLayout(table, t);
    // A deploy cut after it removed a field's column: it does so only when no document has the field.
    const named = Object.entries(full.document.fields).filter(([k, f]) => shapeHasRefs(f.shape) && (!full.column(k) || have.columns.has(k))).map(([k]) => k);
    const { layout, select } = projectLayout(full, named);
    const refs = refsOf(layout.document);
    for (const page of pages(rows, table, layout.dataColumns, select)) {
      for (const r of page) for (const id of refs(decodeRow(layout, r))) counts.set(id, (counts.get(id) ?? 0) + 1);
      if (counts.size >= COUNTED) flush();
    }
  }
  flush();
  // Documents in the archive (cold.ts) name their files as they did in the shard.
  if (hasColdRefs(driver)) driver.exec(`INSERT INTO ${COUNTS} ("id", "n") SELECT id, sum(n) FROM ${COLD_REFS} WHERE true GROUP BY id ON CONFLICT ("id") DO UPDATE SET "n" = "n" + excluded."n"`);
  for (const table of keptTables(m, cur)) countKept(driver, table, cur.tables.get(table)!.columns);
  const now = Date.now();
  const exec = (sql: string, ...p: SqlValue[]) => driver.exec(sql, ...p).rows;
  const opened = openImport(exec);
  /** Files that nobody names since a time in which that was not known. (Never one that was deleted: `zero_since` is 0.) */
  const late = opened ? `"zero_since" >= ${Math.max(1, Math.floor(opened.since))} AND NOT (${IS_BLOB})` : "0";
  const has = (table: string) => rows(`SELECT 1 AS x FROM "sqlite_master" WHERE "type" = 'table' AND "name" = ?`, table).length > 0;
  /** (`FileStore.delete` with `deleteInUse: "allow"`: whoever names it, its count stays 0.) */
  const deleted = has("_files_deleted") ? wasDeleted : () => "0";
  const counted = `(SELECT "n" FROM ${COUNTS} AS c WHERE c."id" = ${q(FILES_TABLE)}."id")`;
  for (let after = ""; ; ) {
    const upTo = rows(`SELECT max("id") AS "id" FROM (SELECT "id" FROM ${q(FILES_TABLE)} WHERE "id" > ? ORDER BY "id" LIMIT ${COUNTED})`, after)[0]!.id;
    if (typeof upTo !== "string") break;
    // Rows that lose every reference here start the GC grace period; files never referenced stay kept.
    driver.exec(
      `UPDATE ${q(FILES_TABLE)} SET "zero_since" = CASE WHEN ${counted} IS NOT NULL THEN NULL WHEN "refcount" != 0 OR ${IS_BLOB} AND "zero_since" IS NULL OR ${late} THEN ? ELSE "zero_since" END, "refcount" = coalesce(${counted}, 0) ` +
        `WHERE "id" > ? AND "id" <= ? AND ("refcount" != coalesce(${counted}, 0) OR ("refcount" != 0 AND "zero_since" IS NOT NULL) OR (${IS_BLOB} AND "refcount" = 0 AND "zero_since" IS NULL) OR ("refcount" = 0 AND ${late})) AND NOT (${GONE}) AND NOT ${deleted(`${q(FILES_TABLE)}."id"`)}`,
      now, after, upTo,
    );
    after = upTo;
  }
  // Files stored with `collect` (`CollectFile`): one that a document names has ended its "abandoned"; one that none names waits for the collector, also after an import, which keeps the others.
  if (has("_files_collect")) {
    driver.exec(`DELETE FROM "_files_collect" WHERE "until_named" = 1 AND EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS f WHERE f."id" = "_files_collect"."id" AND f."refcount" > 0)`);
    driver.exec(`UPDATE ${q(FILES_TABLE)} SET "zero_since" = ? WHERE "id" IN (SELECT "id" FROM "_files_collect") AND "refcount" = 0 AND "zero_since" IS NULL AND "state" = 'ready'`, now);
  }
  const n = Number(rows(`SELECT count(*) AS n FROM ${COUNTS}`)[0]!.n);
  if (missing) {
    const gone = `FROM ${COUNTS} AS c WHERE NOT EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS f WHERE f."id" = c."id" AND NOT (${GONE})) AND NOT ${deleted(`c."id"`)}`;
    const count = Number(rows(`SELECT count(*) AS n ${gone}`)[0]!.n);
    if (count) missing({ count, ids: rows(`SELECT c."id" AS "id" ${gone} ORDER BY c."id" LIMIT ${MISSING_IDS}`).map((r) => String(r.id)) });
  }
  driver.exec(`DROP TABLE ${COUNTS}`);
  countedNow(exec);
  return n;
}

/** The rows `countRefs` reads at most, of all tables together: a mutation waits for it, and each row read is billed. */
export const COUNT_ONE_MAX_ROWS = 10_000;

/**
 * How often documents name the file `id`, as `recountFiles` counts it, for one file; null: more than `max` rows to read. (Without the
 * tables that the schema has no longer where they are too many: then nobody can tell either.)
 */
export function countRefs(driver: SqlDriver, m: SchemaManifest, id: string, max = COUNT_ONE_MAX_ROWS): number | null {
  const cur = introspect(driver);
  const tables = Object.entries(m.tables).filter(([table, t]) => cur.tables.has(table) && shapeHasRefs(t.document));
  const kept = keptTables(m, cur);
  let left = max;
  const archived = hasColdRefs(driver) ? Number(driver.exec(`SELECT sum(n) AS n FROM ${COLD_REFS} WHERE id = ?`, id).rows[0]?.n ?? 0) : 0;
  for (const t of [...tables.map(([table]) => table), ...kept]) if ((left -= rowsUpTo(driver, t, left + 1)) < 0) return null;
  let n = archived;
  // An id as the CLI and the shard make them stands as it is in a column and in its JSON; any other is looked for in every document.
  const plain = /^[\w-]+$/.test(id);
  for (const [table, t] of tables) {
    const layout = tableLayout(table, t);
    const columns = layout.dataColumns.filter((c) => cur.tables.get(table)!.columns.has(c));
    const refs = refsOf(layout.document);
    const where = plain ? `WHERE ${columns.map((c) => `instr(${q(c)}, ?)`).join(" OR ")}` : "";
    for (const r of driver.exec(`SELECT * FROM ${q(table)} ${where}`, ...(plain ? columns.map(() => id) : [])).rows) for (const x of refs(decodeRow(layout, r))) if (x === id) n++;
  }
  for (const table of kept) n += countIn(driver, table, cur.tables.get(table)!.columns, id);
  return n;
}

/** A table's rows in `_rowid` order, `PAGE_ROWS` and about `PAGE_UNITS` at a time: a document may have 2 MB. */
function* pages(rows: (sql: string, ...p: Array<string | number>) => SqlRow[], table: string, columns: readonly string[], select: string): Generator<SqlRow[]> {
  const size = columns.map((c) => `coalesce(length(${q(c)}), 0)`).join(" + ");
  for (let after = -Number.MAX_SAFE_INTEGER; ; ) {
    const sizes = rows(`SELECT "_rowid" AS r, ${size} AS n FROM ${q(table)} WHERE "_rowid" > ? ORDER BY "_rowid" LIMIT ${PAGE_ROWS}`, after);
    for (let i = 0; i < sizes.length; ) {
      const from = after;
      let units = 0;
      do {
        units += Number(sizes[i]!.n);
        after = Number(sizes[i++]!.r);
      } while (i < sizes.length && units + Number(sizes[i]!.n) <= PAGE_UNITS);
      yield rows(`SELECT ${select} FROM ${q(table)} WHERE "_rowid" > ? AND "_rowid" <= ? ORDER BY "_rowid"`, from, after);
    }
    if (sizes.length < PAGE_ROWS) return;
  }
}

/** `recountFiles` for a table without a schema: the strings in its columns and in the JSON they hold. All in SQLite. */
function countKept(driver: SqlDriver, table: string, columns: ReadonlyMap<string, string>): void {
  const isFile = (x: string) => `EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS f WHERE f."id" = ${x})`;
  const add = (from: string, id: string) => driver.exec(`INSERT INTO ${COUNTS} ("id", "n") SELECT ${id}, 1 FROM ${from} AND ${isFile(id)} ON CONFLICT ("id") DO UPDATE SET "n" = "n" + 1`);
  for (const [name, type] of columns) {
    if (type !== "TEXT" || name === "_id") continue;
    const c = `t.${q(name)}`;
    add(`${q(table)} AS t WHERE ${c} IS NOT NULL`, c);
    add(`${q(table)} AS t, json_tree(CASE WHEN substr(${c}, 1, 1) IN ('{', '[') AND json_valid(${c}) THEN ${c} ELSE '[]' END) AS j WHERE j."type" = 'text'`, `j."atom"`);
  }
}

/** `countKept` for one id. */
function countIn(driver: SqlDriver, table: string, columns: ReadonlyMap<string, string>, id: string): number {
  let n = 0;
  for (const [name, type] of columns) {
    if (type !== "TEXT" || name === "_id") continue;
    const c = `t.${q(name)}`;
    n += Number(driver.exec(`SELECT count(*) AS n FROM ${q(table)} AS t WHERE ${c} = ?`, id).rows[0]!.n);
    n += Number(driver.exec(`SELECT count(*) AS n FROM ${q(table)} AS t, json_tree(CASE WHEN substr(${c}, 1, 1) IN ('{', '[') AND json_valid(${c}) THEN ${c} ELSE '[]' END) AS j WHERE j."type" = 'text' AND j."atom" = ?`, id).rows[0]!.n);
  }
  return n;
}

/** JSON array texts of at most ~BULK_JSON_MAX characters from already-encoded items. */
export function* jsonChunks(items: string[]): Generator<string> {
  let cur: string[] = [];
  let size = 2;
  for (const x of items) {
    if (cur.length && size + x.length + 1 > BULK_JSON_MAX) {
      yield `[${cur.join(",")}]`;
      cur = [];
      size = 2;
    }
    cur.push(x);
    size += x.length + 1;
  }
  if (cur.length) yield `[${cur.join(",")}]`;
}
