// Table layout in SQLite and the document <-> row codec.
//
//   "_rowid"          INTEGER PRIMARY KEY  explicit, so VACUUM never renumbers it (FTS5 external content keys on it);
//                                          compact storage (server): `_creationTime` in microseconds (ddl.ts)
//   "_id"             TEXT NOT NULL UNIQUE `<prefix>_<ULID>` (compact storage: not indexed, the id carries the rowid)
//   "_creationTime"   REAL NOT NULL        ms
//   "<field>"         TEXT/REAL/INTEGER/BLOB, one per top-level scalar field (see @freecorps/ember-values columnSpecFor)
//   "_json"           TEXT NOT NULL        every other field, plus values a column cannot hold (NaN, -0, ...)
//   "_k_<index>"      BLOB                 encoded key [fields..., _creationTime, _id] per db index (and by_creation_time,
//                                          except in compact format 3: storage.ts)
//   "_t_<index>"      BLOB                 its place on compact format 4: encoded key [fields...]
//   "_legacy"         INTEGER              compact tables converted from classic ones: 1 on rows written before
//   "_e2ee"           TEXT                 `.e2ee()` tables only (e2ee.ts): the envelope as tagged JSON, NULL in clear
//   "_bi_<name>"      TEXT                 `.e2ee()` blind indexes (base64url HMACs written by the client)

import {
  columnSpecFor,
  ESCAPE,
  fromSqlValue,
  isPlainObject,
  parseValue,
  stringifyValue,
  toSqlValue,
  type ObjectShape,
} from "@freecorps/ember-values";
import { lit, q, type SqlRow, type SqlValue } from "./driver.ts";
import { E2EE_FIELD, storedDocument, type E2eeManifest } from "./e2ee.ts";
import type { Column, Doc, TableLayout } from "./types.ts";

/** Above this many scalar fields, the rest live in `_json` (SQLite allows 2000 columns; DO SQLite 100). */
export const MAX_USER_COLUMNS = 64;

export const SYSTEM_COLUMNS = ["_rowid", "_id", "_creationTime", "_json"] as const;

export interface Layout extends TableLayout {
  document: ObjectShape;
  fieldOrder: string[];
  /**
   * The columns `decodeRow` reads (`_id`, `_creationTime`, `_json`, the typed columns): what a read that hands out
   * documents selects, without `_rowid` and the `_k_*` index BLOBs.
   */
  dataColumns: readonly string[];
  /** Typed columns holding `v.bytes()` values (BLOB): the only row values a decoded document shares with its row. */
  bytesColumns: readonly string[];
}

/**
 * The layout of `document`. `e2ee`: the table's `.e2ee()` manifest, `document` then being its stored document
 * (`tableLayout` does both): `_e2ee` gets its own TEXT column (class `json`) and the `_bi_*` fields their TEXT columns,
 * past the `MAX_USER_COLUMNS` cap (they are system columns).
 */
export function layoutOf(table: string, document: ObjectShape, e2ee?: E2eeManifest): Layout {
  const columns: Column[] = [];
  let user = 0;
  for (const [field, f] of Object.entries(document.fields)) {
    if (e2ee && field.startsWith("_")) {
      if (field === E2EE_FIELD) columns.push({ field, spec: { cls: "json", sqlType: "TEXT", nullable: false, optional: f.optional } });
      else {
        const spec = columnSpecFor(f);
        if (spec) columns.push({ field, spec });
      }
      continue;
    }
    if (user >= MAX_USER_COLUMNS) continue;
    const spec = columnSpecFor(f);
    if (spec) {
      columns.push({ field, spec });
      user++;
    }
  }
  const byField = new Map(columns.map((c) => [c.field, c]));
  return {
    table,
    document,
    ...(e2ee ? { e2ee } : {}),
    columns,
    fieldOrder: Object.keys(document.fields),
    dataColumns: dataColumnsOf(columns),
    bytesColumns: columns.filter((c) => c.spec.cls === "bytes").map((c) => c.field),
    column: (field) => byField.get(field),
    expr(path, rowRef) {
      const p = rowRef ? `${rowRef}.` : "";
      if (path === "_id" || path === "_creationTime" || byField.has(path)) return `${p}${q(path)}`;
      return `json_extract(${p}"_json", ${jsonPath(path)})`;
    },
  };
}

/** The SQLite JSON path, as an SQL literal, of the dotted `path` in `_json`. */
export const jsonPath = (path: string): string => lit("$." + path.split(".").map((s) => `"${s}"`).join("."));

/** The layout of a table of a manifest: `layoutOf` over its stored document (`.e2ee()` tables: e2ee.ts). */
export function tableLayout(table: string, t: { document: ObjectShape; e2ee?: E2eeManifest }): Layout {
  return t.e2ee ? layoutOf(table, storedDocument(t.document, t.e2ee), t.e2ee) : layoutOf(table, t.document);
}

/** The columns `decodeRow` reads, given a layout's typed columns (`Layout.dataColumns`). */
export const dataColumnsOf = (columns: readonly Column[]): string[] => ["_id", "_creationTime", "_json", ...columns.map((c) => c.field)];

/**
 * What a read that only needs `paths` (dotted) of each document selects, and the layout `decodeRow` decodes it with:
 * documents holding those paths (their top-level fields) exactly as a full decode would, without reading or decoding
 * the other columns. `_json` is read only for rows that may hold one of them there: always when a path has no typed
 * column, else only when one of its columns is NULL (an escaped value: NaN, -0…, or absent). A batch of documents with
 * a big `_json` then costs its key fields, not its whole documents.
 */
export function projectLayout(layout: Layout, paths: Iterable<string>): { layout: Layout; select: string } {
  const top = new Set<string>();
  for (const p of paths) {
    const f = p.split(".")[0]!;
    if (f !== "_id" && f !== "_creationTime") top.add(f);
  }
  const columns = layout.columns.filter((c) => top.has(c.field));
  const allTyped = [...top].every((f) => layout.column(f));
  const json = !allTyped
    ? `"_json"`
    : columns.length
      ? `CASE WHEN ${columns.map((c) => `${q(c.field)} IS NULL`).join(" OR ")} THEN "_json" ELSE '{}' END AS "_json"`
      : `'{}' AS "_json"`;
  const byField = new Map(columns.map((c) => [c.field, c]));
  const projected: Layout = {
    ...layout,
    columns,
    fieldOrder: layout.fieldOrder.filter((f) => top.has(f)),
    dataColumns: dataColumnsOf(columns),
    bytesColumns: layout.bytesColumns.filter((f) => top.has(f)),
    column: (field) => byField.get(field),
  };
  return { layout: projected, select: [`"_id"`, `"_creationTime"`, json, ...columns.map((c) => q(c.field))].join(", ") };
}

/**
 * A (dotted) path of a document; undefined when absent or when it walks through a non-object. Own properties only, as
 * `decodeRow`: a field named like an Object.prototype member (`toString`) that the document lacks is absent, not the
 * prototype's function (which no index key could encode, and a sparse index must leave out).
 */
export function fieldOf(doc: Record<string, unknown>, path: string): unknown {
  if (!path.includes(".")) return hasOwn(doc, path) ? doc[path] : undefined;
  let cur: unknown = doc;
  for (const part of path.split(".")) {
    if (!isPlainObject(cur) || !hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** `o[k] = x`, where a "__proto__" key is data (an own property), never the object's prototype. */
function setOwn(o: Record<string, unknown>, k: string, x: unknown): void {
  if (k === "__proto__") Object.defineProperty(o, k, { value: x, enumerable: true, writable: true, configurable: true });
  else o[k] = x;
}

/**
 * The `_json` text of a document; with `out`, also each typed column's value into it. One implementation for
 * `encodeFields` and `encodeJsonOnly`, so the two never disagree on the text.
 */
function encodeJson(layout: Layout, doc: Record<string, unknown>, out: Record<string, SqlValue> | undefined): string {
  let json: Record<string, unknown> | undefined;
  for (const c of layout.columns) {
    const x = doc[c.field];
    const sv = toSqlValue(c.spec.cls, x);
    if (sv === ESCAPE) {
      setOwn((json ??= {}), c.field, x);
      if (out) setOwn(out, c.field, null);
    } else if (out) setOwn(out, c.field, sv);
  }
  for (const k in doc) {
    const x = doc[k];
    if (x === undefined || k === "_id" || k === "_creationTime" || layout.column(k)) continue;
    setOwn((json ??= {}), k, x);
  }
  // Every field in a column (the common case): no serialization of an empty object.
  return json ? stringifyValue(json) : "{}";
}

/** Document (without system fields) -> column values and `_json`. */
export function encodeFields(layout: Layout, doc: Record<string, unknown>): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  out._json = encodeJson(layout, doc, out);
  return out;
}

/** `encodeFields(layout, doc)._json` alone: the same text, without the typed columns' values. */
export function encodeJsonOnly(layout: Layout, doc: Record<string, unknown>): string {
  return encodeJson(layout, doc, undefined);
}

/** Per layout: each schema field (in order) with its column, if it has one (no `layout.column` lookup per row). */
type DecodePlan = ReadonlyArray<{ field: string; column: Column | undefined }>;
const decodePlans = new WeakMap<Layout, DecodePlan>();
const decodePlan = (layout: Layout): DecodePlan => {
  let plan = decodePlans.get(layout);
  if (plan === undefined) {
    plan = layout.fieldOrder.map((field) => ({ field, column: layout.column(field) }));
    decodePlans.set(layout, plan);
  }
  return plan;
};

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
/** `doc[k] = x`, except that a "__proto__" key is data, never the prototype (`defineSchema` refuses one, `layoutOf` does not). */
const put = (doc: Record<string, unknown>, k: string, x: unknown): void => {
  if (k === "__proto__") Object.defineProperty(doc, k, { value: x, enumerable: true, writable: true, configurable: true });
  else doc[k] = x;
};

/** Per layout: `decodePlan` with each column's position in `dataColumns` (`decodeValues`). */
type ValuesPlan = ReadonlyArray<{ field: string; column: Column | undefined; at: number }>;
const valuesPlans = new WeakMap<Layout, ValuesPlan>();
const valuesPlan = (layout: Layout): ValuesPlan => {
  let plan = valuesPlans.get(layout);
  if (plan === undefined) {
    const at = new Map(layout.columns.map((c, i) => [c.field, 3 + i]));
    plan = layout.fieldOrder.map((field) => ({ field, column: layout.column(field), at: at.get(field) ?? -1 }));
    valuesPlans.set(layout, plan);
  }
  return plan;
};

/**
 * `decodeRow` over a row read as an array (`SqlDriver.execRaw`): `layout.dataColumns` start at `base` (`_id`,
 * `_creationTime`, `_json`, then the typed columns in order). The same document `decodeRow` gives the same row as an
 * object, without building that object.
 */
export function decodeValues(layout: Layout, vals: ArrayLike<SqlValue>, base: number): Doc {
  const plan = valuesPlan(layout);
  const raw = vals[base + 2];
  const doc: Record<string, unknown> = { _id: String(vals[base]), _creationTime: Number(vals[base + 1]) };
  if (raw === "{}" || typeof raw !== "string") {
    for (const { field, column: c, at } of plan) {
      if (!c) continue;
      const x = fromSqlValue(c.spec.cls, vals[base + at]);
      if (x !== undefined) put(doc, field, x);
      else if (c.spec.nullable) put(doc, field, null);
    }
    return doc as Doc;
  }
  const json = parseValue(raw) as Record<string, unknown>;
  for (const { field, column: c, at } of plan) {
    if (c) {
      if (hasOwn(json, field)) put(doc, field, json[field]);
      else {
        const x = fromSqlValue(c.spec.cls, vals[base + at]);
        if (x !== undefined) put(doc, field, x);
        else if (c.spec.nullable) put(doc, field, null);
      }
    } else if (hasOwn(json, field) && json[field] !== undefined) put(doc, field, json[field]);
  }
  for (const k in json) {
    if (hasOwn(doc, k) || layout.column(k)) continue;
    put(doc, k, json[k]);
  }
  return doc as Doc;
}

/** SQL row -> document, fields in schema order. */
export function decodeRow(layout: Layout, row: SqlRow): Doc {
  const plan = decodePlan(layout);
  const raw = row._json;
  const doc: Record<string, unknown> = { _id: String(row._id), _creationTime: Number(row._creationTime) };
  if (raw === "{}" || typeof raw !== "string") {
    // Every field is in its column (the common case): no JSON, nothing kept outside the schema.
    for (const { field, column: c } of plan) {
      if (!c) continue;
      const x = fromSqlValue(c.spec.cls, row[field]);
      if (x !== undefined) put(doc, field, x);
      else if (c.spec.nullable) put(doc, field, null);
    }
    return doc as Doc;
  }
  // Own properties only: a field named like an Object.prototype member (`toString`, `constructor`) is what the JSON
  // or the column holds, never the prototype's member.
  const json = parseValue(raw) as Record<string, unknown>;
  for (const { field, column: c } of plan) {
    if (c) {
      if (hasOwn(json, field)) put(doc, field, json[field]);
      else {
        const x = fromSqlValue(c.spec.cls, row[field]);
        if (x !== undefined) put(doc, field, x);
        else if (c.spec.nullable) put(doc, field, null);
      }
    } else if (hasOwn(json, field) && json[field] !== undefined) put(doc, field, json[field]);
  }
  // Fields no longer in the schema (kept data) come last. A "__proto__" key is data, never the prototype.
  for (const k in json) {
    if (hasOwn(doc, k) || layout.column(k)) continue;
    put(doc, k, json[k]);
  }
  return doc as Doc;
}
