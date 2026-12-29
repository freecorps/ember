// Table storage: classic or compact (see the comment below). No imports from ddl.ts / external.ts (they use this).

import { compareBytes, concatBytes, decodeKey, encodeKey } from "@freecorps/ember-values";
import { q, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { idMicros } from "./ids.ts";

/**
 * Compact storage (the server's; local replicas stay classic). A document is ONE row written: `_rowid` is its
 * `_creationTime` in microseconds (unique per table, increasing), so `by_creation_time` is a primary-key range (its key
 * column is kept, unindexed, as the exact filter), and the id carries the rowid (ids.ts `makeIdMicros`), so `db.get`
 * is a primary-key read with no `_id` index. Tables converted from classic storage keep their older ids readable
 * through `<table>__by_id`, a unique index on `_id` that only holds rows marked `_legacy` (new rows write nothing to it).
 *
 * Compact format 3 (`v3`): the same, without the `_k_by_creation_time` column. A row's `by_creation_time` key
 * (`[_creationTime, _id]`) is computed from those two columns when a scan needs it (query.ts `creationScan`), and the
 * scan's bounds are filtered exactly on it. Format 2 tables (with the column) keep working as they are. The table's
 * CREATE TABLE text tells them apart (the column is there or not), so nothing else records which tables are v3.
 *
 * Compact format 4 (`v4`, implies `v3`; docs/design/key-format-4.md): the columns of the other indexes hold the declared
 * fields alone (`_t_<index>`), without `[_creationTime, _id]`. Rows with equal keys are in the order of `_rowid`, which is that
 * of the two, and query.ts `tieScan` gives each row its whole key. A compact table without the column of any key is of this
 * format too, whoever made it: it has nothing of format 3 yet, and its first index is made in format 4.
 *
 * `own` (only with `v4`): every row holds the shard's own key in that field, and an index led by the field leaves it out
 * (`_s_<index>`). The table says so itself, with a virtual column `_own_<field>` whose expression is the encoded key: it takes no bytes
 * in a row, and a reader needs nothing but the table to give each row its whole key.
 *
 * `alt`: the SQLite indexes of its keys, and `<table>__by_id`, have `__b` at the end of their names. An upgrade (upgrade.ts) fills a copy
 * beside the table it is to replace, whose names are taken, and SQLite does not rename an index. A comment in the CREATE TABLE text says so.
 *
 * `perMs` (compact, with `v4`; docs/design/compact-import.md): the table may hold imported documents, and its `_rowid` counts 1/4096 ms,
 * Convex's own step of time, instead of µs. A CHECK in the CREATE TABLE text says so. A time or an id becomes a `_rowid` only through
 * `rowidOf` and `rowidOfId`.
 */
export type TableStorage = { compact: boolean; legacy: boolean; v3: boolean; v4: boolean; own?: OwnKey; alt?: boolean; perMs?: typeof FINE };
/** The shard key that the keys of a table leave out: the field, its value in every row, and `encodeKey([value])`. */
export type OwnKey = { readonly field: string; readonly value: string; readonly key: Uint8Array };
/** `TableStorage.perMs` of a table for imported documents. */
export const FINE = 4096;
/** From here on (2039-09-07, in ms) a float64 is coarser than 1/4096 ms, and a `_rowid` that counts those is past 2^53. */
export const FAR = 2 ** 41;
/** What an imported `_creationTime` stays below: the minute is room for documents that a tie moves on. */
export const IMPORT_TIME_END = FAR - 60_000;
/** What a `_rowid` of a table counts: `TableStorage.perMs`. */
export type Unit = { readonly perMs?: typeof FINE | undefined };
/** The `_rowid` of a document created at `ms`, in a compact table. */
export const rowidOf = (unit: Unit, ms: number): number => Math.round(ms * (unit.perMs ?? 1000));
/** The `_creationTime` of the document at a `_rowid`. */
export const timeOf = (unit: Unit, rowid: number): number => rowid / (unit.perMs ?? 1000);
/** The `_rowid` of a document whose id has this µs. */
export const rowidAt = (unit: Unit, micros: number): number => (unit.perMs ? rowidOf(unit, micros / 1000) : micros);
/** The `_rowid` that an id names; undefined: none, as an id of Convex. A document that is not there is found by `<table>__by_id`. */
export function rowidOfId(unit: Unit, id: string): number | undefined {
  const micros = idMicros(id);
  if (micros === undefined) return undefined;
  const rowid = rowidAt(unit, micros);
  return Number.isSafeInteger(rowid) ? rowid : undefined;
}
/** `rowidOf` in SQL. `time`: the expression of a `_creationTime`. */
export const rowidSql = (unit: Unit, time: string): string => `CAST(round(${time} * ${unit.perMs ?? 1000}) AS INTEGER)`;
/** `timeOf` in SQL. `rowid`: the expression of a `_rowid`. */
export const timeSql = (unit: Unit, rowid: string): string => `${rowid} / ${unit.perMs ?? 1000}.0`;
/** The first and last `_rowid` in the slot of an id of that µs: half a µs to each side, as a client's optimistic insert looks (local-mutation.ts). */
export const slotOf = (unit: Unit, micros: number): [first: number, last: number] =>
  unit.perMs ? [Math.ceil(((micros - 0.5) / 1000) * FINE), Math.ceil(((micros + 0.5) / 1000) * FINE) - 1] : [micros, micros];
export const CLASSIC_STORAGE: TableStorage = { compact: false, legacy: false, v3: false, v4: false };
/**
 * `_ember_meta.storage`, compared as numbers (`storageAhead`). "2": every classic table that can be compact
 * was converted (`migrate()` `compactTables`). "3": the same, and the shard has compact format 3 tables, written in the
 * transaction that creates the first one: a runtime that knows only "2" refuses the shard (`StorageFormatTooNew`)
 * instead of reading or writing a column that is not there. A shard that never had a format 3 table keeps "2", so
 * rolling the runtime back is refused only where it would break. "4": the same for the first `_t_*`, `_s_*` or `_own_*` column, and the first table
 * that counts 1/4096 ms. A high-water mark:
 * nothing lowers it (not `toClassic` of the last format 3 table, not a rebuild as classic), so such a shard keeps refusing a
 * runtime that knows only "2".
 */
export const STORAGE_FORMAT_CONVERTED = "2";
export const STORAGE_FORMAT_V3 = "3";
export const STORAGE_FORMAT_V4 = "4";
/** The highest `_ember_meta.storage` this runtime reads. */
export const STORAGE_FORMAT_SUPPORTED = STORAGE_FORMAT_V4;
/**
 * The storage marker was written by a newer runtime (a format greater than STORAGE_FORMAT_SUPPORTED, or one this
 * runtime cannot read as a number): this runtime may misread the data, and converting would overwrite the marker.
 * Compared as numbers.
 */
export function storageAhead(stored: string | undefined): boolean {
  if (stored === undefined) return false;
  const n = /^\d+$/.test(stored) ? Number(stored) : NaN;
  return !(n <= Number(STORAGE_FORMAT_SUPPORTED));
}

export function storageTooNew(stored: string): EmberError {
  return new EmberError(
    "StorageFormatTooNew",
    `This shard was written by a newer Ember runtime (storage format ${stored}; this runtime understands up to ${STORAGE_FORMAT_SUPPORTED}). ` +
      `Nothing was changed: deploy the newer runtime again, or restore the shard to before that deploy (ember restore --to deploy:<version>).`,
    { stored, supported: STORAGE_FORMAT_SUPPORTED },
  );
}

/** The marker says the classic -> compact conversion is done (format 2 or later). */
export const storageConverted = (stored: string | undefined): boolean => stored === STORAGE_FORMAT_CONVERTED || stored === STORAGE_FORMAT_V3 || stored === STORAGE_FORMAT_V4;

/** The partial `_id` index of a table converted to compact storage (rows written before the conversion). */
export const legacyIdIndex = (table: string, alt?: boolean): string => indexObject(table, "by_id", alt);
/** The name of the SQLite index behind an index of a table (`TableStorage.alt`). */
export const indexObject = (table: string, index: string, alt: boolean | undefined): string => `${table}__${index}${alt ? "__b" : ""}`;
/** In the CREATE TABLE text of a table whose storage is `alt`, after the type of `_id`, a column that is never dropped. */
export const ALT_MARK = "/*b*/";
const ALT_SQL = /"_id" TEXT NOT NULL \/\*b\*\//;
/** In the CREATE TABLE text of a table with `perMs`, on `_creationTime`. It also refuses a row that is not at its place. */
export const FINE_CHECK = `CHECK ("_rowid" = "_creationTime" * ${FINE})`;
const CLASSIC_ID = /"_id"\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i;
/** Whether a user table's CREATE TABLE text is compact storage. */
export const isCompactSql = (sql: string): boolean => !CLASSIC_ID.test(sql);

/**
 * The columns that hold the keys of a table's `db` indexes, named here and nowhere else (`bun run lint:stored-keys`):
 * `_k_<index>` = the encoded key `[fields..., _creationTime, _id]`; `_t_<index>` = `[fields...]` (format 4); `_s_<index>` = the same without the
 * shard key that leads them (`OwnKey`). What reads or writes a key by SQL asks `keyColumn`,
 * or `storedKeys` (ddl.ts) when it needs the fields too, with the storage of the table it has before it:
 * what a column holds may differ from one table to the next (docs/design/key-format-4.md).
 */
const KEY_PREFIX = "_k_";
const TIED_PREFIX = "_t_";
const SHORT_PREFIX = "_s_";
const OWN_PREFIX = "_own_";
/** What `keyColumn` reads of a table's storage. */
export type KeyForm = { readonly v3?: boolean | undefined; readonly v4?: boolean | undefined; readonly own?: OwnKey | undefined };
type KeyedIndex = { readonly name: string; readonly fields: readonly string[] };
/** The shard key that the stored keys of `index` leave out; undefined: they have every field. */
export const leftOut = (index: KeyedIndex, storage: KeyForm): OwnKey | undefined => (storage.own !== undefined && index.fields[0] === storage.own.field ? storage.own : undefined);
/**
 * Which column holds the key of `index` in a table of this storage; undefined: none does, and its order is the primary key's
 * (`by_creation_time` from format 3 on, and an index on nothing but the shard key that is left out).
 */
export const keyColumn = (index: KeyedIndex, storage: KeyForm): string | undefined =>
  leftOut(index, storage) ? (index.fields.length === 1 ? undefined : `${SHORT_PREFIX}${index.name}`)
  : storage.v3 && index.name === "by_creation_time" ? undefined
  : `${storage.v4 ? TIED_PREFIX : KEY_PREFIX}${index.name}`;
/** The index whose key a column holds; undefined for any other column. */
export const indexOfKeyColumn = (column: string): string | undefined => ([KEY_PREFIX, TIED_PREFIX, SHORT_PREFIX].some((p) => column.startsWith(p)) ? column.slice(KEY_PREFIX.length) : undefined);
/** Whether a column is of the index keys, and not of the document: a key, or the shard key that they leave out. */
export const isKeyColumn = (column: string): boolean => column.startsWith(OWN_PREFIX) || indexOfKeyColumn(column) !== undefined;

const NONE = new Uint8Array(0);
const PAST = Uint8Array.of(0xff);
/**
 * A bound of whole keys as one of the keys without `own`, which starts each of them: without it too, or, where the bound is before
 * (after) every key that starts with it, before (after) all of them.
 */
export function boundWithout(own: OwnKey, bound: Uint8Array): Uint8Array {
  const n = own.key.length;
  const c = compareBytes(bound.subarray(0, n), own.key);
  return c === 0 ? bound.subarray(n) : c < 0 ? NONE : PAST;
}

/** The column that says what the keys leave out, and its name. */
export const ownColumn = (own: OwnKey): string => `${OWN_PREFIX}${own.field}`;
export const ownColumnSql = (own: OwnKey): string => `${q(ownColumn(own))} BLOB GENERATED ALWAYS AS (${ownKeySql(own)}) VIRTUAL`;
export const ownKeySql = (own: OwnKey): string => `x'${Array.from(own.key, (b) => b.toString(16).padStart(2, "0")).join("")}'`;
const OWN_COLUMN = new RegExp(`"${OWN_PREFIX}([^"]+)" BLOB GENERATED ALWAYS AS \\(x'([0-9a-f]+)'\\) VIRTUAL`);
function ownOfSql(sql: string): OwnKey | undefined {
  const m = OWN_COLUMN.exec(sql);
  if (!m) return undefined;
  const key = Uint8Array.from(m[2]!.match(/../g)!, (h) => parseInt(h, 16));
  return { field: m[1]!, value: decodeKey(key)[0] as string, key };
}
/** Undefined for a key that SQLite may give back as another text: half of a surrogate pair, a NUL. */
export const ownKey = (field: string, value: string): OwnKey | undefined => (/\0|\p{Cs}/u.test(value) ? undefined : { field, value, key: encodeKey([value]) });

const CREATION_KEY = new RegExp(`"${KEY_PREFIX}by_creation_time"\\s+BLOB`, "i");
/** Whether a user table's CREATE TABLE text is compact storage format 3 (compact, no `_k_by_creation_time` column). */
export const isCompactV3Sql = (sql: string): boolean => isCompactSql(sql) && !CREATION_KEY.test(sql);
const WHOLE_KEY = new RegExp(`"${KEY_PREFIX}[^"]*"\\s+BLOB`, "i");
const TIED_KEY = new RegExp(`"(?:${TIED_PREFIX}|${SHORT_PREFIX}|${OWN_PREFIX})[^"]*"\\s+BLOB`, "i");
/** The storage a user table's CREATE TABLE text describes (`legacy`: whether its `<table>__by_id` index exists). */
export function storageOfSql(sql: string, legacy: boolean): TableStorage {
  if (!isCompactSql(sql)) return CLASSIC_STORAGE;
  const own = ownOfSql(sql);
  return { compact: true, legacy, v3: isCompactV3Sql(sql), v4: !WHOLE_KEY.test(sql), ...(own ? { own } : {}), ...(ALT_SQL.test(sql) ? { alt: true } : {}), ...(sql.includes(FINE_CHECK) ? { perMs: FINE } : {}) };
}
/** `storageOfSql`, with whether an index of a name exists for `legacy`. */
export function storageWith(sql: string, table: string, hasIndex: (name: string) => boolean): TableStorage {
  const s = storageOfSql(sql, false);
  return s.compact && hasIndex(legacyIdIndex(table, s.alt)) ? { ...s, legacy: true } : s;
}

/** The storage marker that a table with this CREATE TABLE text needs; undefined: every runtime that knows compact tables reads it. */
export const markerOfSql = (sql: string): string | undefined => (!isCompactSql(sql) ? undefined : TIED_KEY.test(sql) || sql.includes(FINE_CHECK) ? STORAGE_FORMAT_V4 : isCompactV3Sql(sql) ? STORAGE_FORMAT_V3 : undefined);

/** The SQL of the legacy-id index (compact tables converted from classic ones). */
export const legacyIdIndexSql = (table: string, alt?: boolean, on: string = table): string =>
  `CREATE UNIQUE INDEX ${q(legacyIdIndex(table, alt))} ON ${q(on)} ("_id") WHERE "_legacy" IS NOT NULL`;

/** Storage of an existing user table (one sqlite_master read). */
export function readStorage(exec: (sql: string, ...params: SqlValue[]) => SqlRow[], table: string): TableStorage {
  const rows = exec(`SELECT name, sql FROM sqlite_master WHERE (type = 'table' AND name = ?) OR (type = 'index' AND name IN (?, ?))`, table, legacyIdIndex(table), legacyIdIndex(table, true));
  const sql = rows.find((r) => r.name === table)?.sql;
  if (typeof sql !== "string") return CLASSIC_STORAGE;
  return storageWith(sql, table, (name) => rows.some((r) => r.name === name));
}

/**
 * The row of document `id` in `table` (classic: the `_id` index; compact: a rowid read, then the legacy index).
 * `columns`: the select list (default every column; a read that only decodes the document passes its data columns,
 * so the index key BLOBs are not copied out).
 */
export function selectById<R = SqlRow>(exec: (sql: string, ...params: SqlValue[]) => R[], table: string, storage: TableStorage, id: string, columns = "*"): R | undefined {
  const { byId, byRowid } = byIdSql(table, storage, columns);
  if (byRowid !== undefined) {
    const rowid = rowidOfId(storage, id);
    const row = rowid === undefined ? undefined : exec(byRowid, rowid, id)[0];
    if (row) return row;
  }
  return byId === undefined ? undefined : exec(byId, id)[0];
}

type ByIdSql = { /** Compact: by the place that the id names. */ byRowid?: string; /** By an index of ids. Absent: every id names a place. */ byId?: string };
/** The statements of `selectById`: made once, since each `ctx.db.get` asks for them. */
const byIdSqls = new WeakMap<TableStorage, Map<string, Map<string, ByIdSql>>>();
function byIdSql(table: string, storage: TableStorage, columns: string): ByIdSql {
  let tables = byIdSqls.get(storage);
  if (!tables) byIdSqls.set(storage, (tables = new Map()));
  let lists = tables.get(table);
  if (!lists) tables.set(table, (lists = new Map()));
  let sql = lists.get(columns);
  if (!sql) {
    const from = `SELECT ${columns} FROM ${q(table)}`;
    sql = !storage.compact
      ? { byId: `${from} WHERE "_id" = ?` }
      : { byRowid: `${from} WHERE "_rowid" = ? AND "_id" = ?`, ...(storage.legacy ? { byId: `${from} INDEXED BY ${q(legacyIdIndex(table, storage.alt))} WHERE "_id" = ? AND "_legacy" IS NOT NULL` } : {}) };
    lists.set(columns, sql);
  }
  return sql;
}

/**
 * The rows of documents `ids` in `table`, by id (absent = no such document): `selectById` for many ids, in one
 * statement per `chunk` ids (classic: the `_id` index; compact: rowid reads, then the legacy index for the ids left).
 * `columns` must include `"_id"`.
 */
export function selectByIds(
  exec: (sql: string, ...params: SqlValue[]) => SqlRow[],
  table: string,
  storage: TableStorage,
  ids: readonly string[],
  columns = "*",
  chunk = 90,
): Map<string, SqlRow> {
  const out = new Map<string, SqlRow>();
  const want = new Set(ids);
  const read = (sql: (marks: string) => string, values: SqlValue[]) => {
    for (let i = 0; i < values.length; i += chunk) {
      const part = values.slice(i, i + chunk);
      for (const r of exec(sql(part.map(() => "?").join(", ")), ...part)) {
        const id = r._id as string;
        if (want.has(id)) out.set(id, r);
      }
    }
  };
  if (!storage.compact) {
    read((m) => `SELECT ${columns} FROM ${q(table)} WHERE "_id" IN (${m})`, [...want]);
    return out;
  }
  const rowids = [...new Set([...want].map((id) => rowidOfId(storage, id)).filter((x): x is number => x !== undefined))];
  read((m) => `SELECT ${columns} FROM ${q(table)} WHERE "_rowid" IN (${m})`, rowids);
  if (storage.legacy) {
    const left = [...want].filter((id) => !out.has(id));
    read((m) => `SELECT ${columns} FROM ${q(table)} INDEXED BY ${q(legacyIdIndex(table, storage.alt))} WHERE "_id" IN (${m}) AND "_legacy" IS NOT NULL`, left);
  }
  return out;
}
