// Schema -> SQLite DDL. Every object a table owns is named `<table>__<index>[__<suffix>]` so the migration planner
// can diff it against sqlite_master by its exact SQL text; plugin index kinds get create/drop/change migrations
// without extra code.

import { compareBytes, concatBytes, encodeKey } from "@freecorps/ember-values";
import { FOREIGN_NUMBERS } from "./foreignIds.ts";
import { FILES_TABLE } from "./files.ts";
import { JOBS_TABLE } from "./scheduled.ts";
import { AGGREGATE_INDEX, aggregateOfTable, groupFields } from "./aggregate.ts";
import { q } from "./driver.ts";
import { OUTBOX_DDL } from "./external.ts";
import type { IndexKind } from "./indexKinds.ts";
import { fieldOf, layoutOf, tableLayout, type Layout } from "./layout.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";
import { ALT_MARK, CLASSIC_STORAGE, FINE, FINE_CHECK, indexObject, keyColumn, leftOut, legacyIdIndexSql, ownColumnSql, type KeyForm, type OwnKey, type TableStorage } from "./storage.ts";
import type { Doc, IndexSpec, OwnedObject } from "./types.ts";

export { CLASSIC_STORAGE, isCompactSql, isCompactV3Sql, legacyIdIndex, legacyIdIndexSql, readStorage, selectById, storageOfSql, type TableStorage } from "./storage.ts";

/**
 * Storage of a new table: "classic", or compact (storage.ts) in format 2 (with the `_k_by_creation_time` column) or 3
 * (without it: `by_creation_time` is read from `_rowid`, its key computed from `_creationTime` and `_id`), or 4 (the same, and the
 * columns of the other indexes hold their fields without those two).
 */
export type CompactFormat = 2 | 3 | 4;

// `_jobs` belongs to the runtime: the engine returns scheduled jobs and the runtime persists them.
export const SYSTEM_TABLES = new Set(["_ember_meta", "_ember_indexes"]);

export const SYSTEM_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL) STRICT`,
  `CREATE TABLE IF NOT EXISTS "_ember_indexes" ("tbl" TEXT NOT NULL, "name" TEXT NOT NULL, "kind" TEXT NOT NULL, "cursor" INTEGER NOT NULL, "until" INTEGER NOT NULL, PRIMARY KEY ("tbl", "name")) STRICT`,
  // External indexes (Vectorize, AI Search): writes waiting for delivery (external.ts).
  ...OUTBOX_DDL,
];

/** The built-in index every table has (key = [_creationTime, _id]). */
export const CREATION_INDEX: IndexSpec = { kind: "db", name: "by_creation_time", fields: [] };

/** db-kind indexes of a table, including by_creation_time. */
export const dbIndexesOf = (t: TableManifest): IndexSpec[] => [CREATION_INDEX, ...t.indexes.filter((i) => i.kind === "db")];

/** Full key fields of an index, tiebreakers included; undefined for unknown / non-db indexes. */
export function indexFields(t: TableManifest, index: string): string[] | undefined {
  if (index === "by_id") return ["_id"];
  if (index === "by_creation_time") return ["_creationTime", "_id"];
  const spec = t.indexes.find((i) => i.name === index && i.kind === "db");
  return spec ? [...spec.fields, "_creationTime", "_id"] : undefined;
}

/**
 * Key fields of a read-set entry's index: a table index, or `by_group` of an aggregate pseudo-table
 * ("<table>__<aggregate>"). undefined = unknown (matchers then treat the entry as table-wide).
 */
export function readSetFields(m: SchemaManifest, table: string, index: string): string[] | undefined {
  const t = m.tables[table];
  if (t) return indexFields(t, index);
  // Scheduled jobs (`ctx.scheduler.get`) and files (`ctx.storage`): point reads by id; any other range is table-wide.
  if (table === JOBS_TABLE || table === FILES_TABLE || table === FOREIGN_NUMBERS) return index === "by_id" ? ["_id"] : undefined;
  const agg = index === AGGREGATE_INDEX ? aggregateOfTable(m, table) : undefined;
  return agg && groupFields(agg.spec);
}

/** The array `docKey` gathers a key's values into (null while one is in use: a re-entrant call gets its own). */
let keyParts: unknown[] | null = [];

/** The encoded index key of a document (no array allocated per call: one is reused, emptied after each key). */
export function docKey(doc: Doc, fields: readonly string[]): Uint8Array {
  const parts = keyParts ?? [];
  keyParts = null;
  try {
    for (let i = 0; i < fields.length; i++) parts.push(fieldOf(doc, fields[i]!));
    return encodeKey(parts);
  } finally {
    parts.length = 0;
    keyParts = parts;
  }
}

/** Whether a table's db index is sparse (`.index(name, fields, { sparse: true })`). */
export const isSparseIndex = (t: TableManifest | undefined, index: string): boolean =>
  t !== undefined && t.indexes.some((i) => i.name === index && i.kind === "db" && i.sparse === true);

/** Whether a read-set entry's index (readSetFields) is a sparse table index. */
export const readSetSparse = (m: SchemaManifest, table: string, index: string): boolean => isSparseIndex(m.tables[table], index);

/**
 * The stored key of a db index: `docKey`, or null for a sparse index when one of `fields` is absent (`undefined`): the
 * document is not in the index (the key column holds NULL, outside the partial SQLite index and every key range).
 * Callers pass `indexFields` (the declared fields plus the `_creationTime`/`_id` tiebreakers), or the declared fields alone
 * (`storedKeys` of a format 4 table): every document has the two, so the test is the declared fields' presence, the same in the engine, migrations, the importer, matchIndex, offline.
 */
export function indexKey(doc: Doc, fields: readonly string[], sparse: boolean | undefined): Uint8Array | null {
  if (sparse) for (const f of fields) if (fieldOf(doc, f) === undefined) return null;
  return docKey(doc, fields);
}

/** Where the stored key of a document is: at `lo`, or (`hi`) somewhere in `[lo, hi)`. */
export type KeySpan = { lo: Uint8Array; hi?: Uint8Array };
/**
 * The key of a document that was read, for matching a change with what queries have read. A stored key is that of the text as it was
 * written, and half a surrogate pair in it reads as U+FFFD: from there on the key is not known, only that it begins as this one does.
 */
export function keySpan(doc: Doc, fields: readonly string[], sparse: boolean | undefined): KeySpan | null {
  const key = indexKey(doc, fields, sparse);
  if (key) {
    for (let i = 0; i < fields.length; i++) {
      const x = fieldOf(doc, fields[i]!);
      const at = typeof x === "string" ? x.indexOf("\ufffd") : -1;
      if (at < 0) continue;
      // Without the byte that ends the text; none in a text is 0xff.
      const lo = encodeKey([...fields.slice(0, i).map((f) => fieldOf(doc, f)), (x as string).slice(0, at)]).slice(0, -1);
      return { lo, hi: concatBytes(lo, Uint8Array.of(0xff)) };
    }
  }
  return key && { lo: key };
}
/** Whether a stored key of `k` may be in `[lo, hi)`. */
export const spanMeets = (k: KeySpan, lo: Uint8Array, hi: Uint8Array): boolean => (k.hi ? compareBytes(lo, k.hi) < 0 : compareBytes(lo, k.lo) <= 0) && compareBytes(k.lo, hi) < 0;

/** A `db` index as a table stores it: the column of the row, and what is in it (`storedKeyOf`). */
export type StoredKey = { name: string; column: string; fields: string[]; sparse: boolean };

/** The keys that the rows of a table of this storage hold, in the order of its columns (`by_creation_time` first, where it has one). */
export const storedKeys = (t: TableManifest, storage: KeyForm): StoredKey[] =>
  dbIndexesOf(t).flatMap((i) => {
    const column = keyColumn(i, storage);
    return column === undefined ? [] : [{ name: i.name, column, fields: leftOut(i, storage) ? i.fields.slice(1) : storage.v4 ? i.fields : indexFields(t, i.name)!, sparse: i.sparse === true }];
  });

/** A `db` index of the table by its name. */
export const dbIndex = (t: TableManifest, name: string): IndexSpec => (name === CREATION_INDEX.name ? CREATION_INDEX : t.indexes.find((i) => i.name === name && i.kind === "db")!);

/** What `key.column` holds for a document: null when it is not in the index (sparse). */
export const storedKeyOf = (key: StoredKey, doc: Doc): Uint8Array | null => indexKey(doc, key.fields, key.sparse);

/** The storage of a new table for imported documents (docs/design/compact-import.md). */
export const fineStorage = (own?: OwnKey): TableStorage => ({ ...newStorage(4, own), legacy: true, perMs: FINE });

/** The storage a new table of this format has. `own`: the shard key that its rows hold (migrate.ts `ownOf`), for format 4. */
export const newStorage = (compact: CompactFormat | false, own?: OwnKey): TableStorage =>
  compact ? { compact: true, legacy: false, v3: compact !== 2, v4: compact === 4, ...(own && compact === 4 ? { own } : {}) } : CLASSIC_STORAGE;

/**
 * CREATE TABLE of a user table in this storage (storage.ts). No default: a table of format 3 or 4 needs the shard's storage marker set
 * with it (migrate.ts `applyMigration`), so callers say which one they create. `legacy`: the `_legacy` column, of a table that holds ids
 * which do not say their `_rowid`.
 */
export function createTableSql(table: string, layout: Layout, t: TableManifest, storage: TableStorage): string {
  const cols = [
    `"_rowid" INTEGER PRIMARY KEY`,
    storage.compact ? `"_id" TEXT NOT NULL${storage.alt ? ` ${ALT_MARK}` : ""}` : `"_id" TEXT NOT NULL UNIQUE`,
    `"_creationTime" REAL NOT NULL${storage.perMs ? ` ${FINE_CHECK}` : ""}`,
    ...layout.columns.map((c) => `${q(c.field)} ${c.spec.sqlType}`),
    `"_json" TEXT NOT NULL DEFAULT '{}'`,
    ...storedKeys(t, storage).map((k) => `${q(k.column)} BLOB`),
    ...(storage.own ? [ownColumnSql(storage.own)] : []),
    ...(storage.compact && storage.legacy ? [`"_legacy" INTEGER`] : []),
  ];
  return `CREATE TABLE ${q(table)} (${cols.join(", ")}) STRICT`;
}

export type OwnedByIndex = { index: IndexSpec; objects: OwnedObject[] };

/** The SQLite index of a `db` index in this storage. `on`: the table that has it, if not yet by its name (upgrade.ts). Undefined: it needs none. */
export function dbIndexObject(table: string, spec: IndexSpec, storage: TableStorage, on = table): OwnedObject | undefined {
  const column = spec === CREATION_INDEX && storage.compact ? undefined : keyColumn(spec, storage);
  if (column === undefined) return undefined;
  const name = indexObject(table, spec.name, storage.alt);
  // Sparse: a partial index over the documents that have every field (the others keep a NULL key).
  return { type: "index", name, sql: `CREATE INDEX ${q(name)} ON ${q(on)} (${q(column)})${spec.sparse ? ` WHERE ${q(column)} IS NOT NULL` : ""}` };
}

/** Every object backing the table's indexes in this storage, grouped by index. */
export function ownedObjects(table: string, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>, layout: Layout, storage: TableStorage): OwnedByIndex[] {
  const out: OwnedByIndex[] = [];
  for (const spec of [CREATION_INDEX, ...t.indexes]) {
    if (spec.kind === "db") {
      // None: the primary key is the order (format 2 keeps an unindexed key column).
      const o = dbIndexObject(table, spec, storage);
      out.push({ index: spec, objects: o ? [o] : [] });
    } else {
      const kind = kinds.get(spec.kind);
      if (!kind) throw new Error(`Unknown index kind ${spec.kind} (table ${table}, index ${spec.name})`);
      const objects = kind.ddl(layout, spec);
      for (const o of objects) {
        if (o.name !== `${table}__${spec.name}` && !o.name.startsWith(`${table}__${spec.name}__`)) {
          throw new Error(`Index kind ${spec.kind}: object ${o.name} must be named ${table}__${spec.name}[__suffix]`);
        }
      }
      out.push({ index: spec, objects });
    }
  }
  return out;
}

/** DDL for a brand-new table (all indexes ready, nothing to backfill). */
export function createTableDdl(table: string, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>, compact: CompactFormat | false = false, own?: OwnKey): string[] {
  return tableDdl(table, t, kinds, newStorage(compact, own));
}
/** `createTableDdl`, for any storage. */
export function tableDdl(table: string, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>, storage: TableStorage): string[] {
  const layout = tableLayout(table, t);
  return [
    createTableSql(table, layout, t, storage),
    ...ownedObjects(table, t, kinds, layout, storage).flatMap((o) => o.objects.map((x) => x.sql)),
    ...(storage.compact && storage.legacy ? [legacyIdIndexSql(table, storage.alt)] : []),
  ];
}

/**
 * Full DDL for an empty database (`compact`: createTableSql). It does not write the storage marker: a database made
 * with tables of format 3 or 4 from it is one only runtimes that read them must open (`migrate()` marks it).
 */
export function compileSchema(m: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, compact: CompactFormat | false = false): string[] {
  return [...SYSTEM_DDL, ...Object.entries(m.tables).flatMap(([name, t]) => createTableDdl(name, t, kinds, compact))];
}
