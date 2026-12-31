// Migration planner (PLAN §11): diff the wanted manifest against the database (sqlite_master +
// pragma_table_xinfo, plus the manifest stored in `_ember_meta` to know old field shapes), produce steps, apply
// them in one transaction. New indexes on tables with data are *staged*: created at once, kept current by every
// write, and filled by `backfillStep(limit)` in chunks; they cannot be queried until the backfill finishes.
// Within a budget the migration fills the small ones itself, in that transaction (`smallIndexes`, #503).
//
//   new table                              createTable (indexes ready)
//   new optional field stored in _json     noop
//   new optional scalar field              addColumn
//   new required field                     addColumn/noop if the table is empty, refused otherwise
//   required -> optional (same layout)     noop
//   optional -> required (same layout)     noop if every document has the field, refused otherwise (with the count):
//                                          the two-step flow is optional + a data migration, then required
//   any other type change                  rebuildTable if empty, refused otherwise
//   removed field                          dropColumn/noop if no row has it, refused otherwise
//   new / changed index                    createIndex (staged + backfill if the table has data); `sparse` on or
//                                          off is a change (the key column and the SQLite index are rebuilt)
//   removed index                          dropIndex
//   removed table                          keepTable (data kept); dropTable for a projection's named target

import { columnSpecFor, type FieldShape, type ObjectShape, type Shape, shapeAtPath, storageShape, validate } from "@freecorps/ember-values";
import { lit, q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import {
  CREATION_INDEX,
  createTableDdl,
  createTableSql,
  fineStorage,
  newStorage,
  tableDdl,
  dbIndexesOf,
  docKey,
  indexFields,
  legacyIdIndex,
  legacyIdIndexSql,
  ownedObjects,
  storageOfSql,
  storedKeyOf,
  storedKeys,
  SYSTEM_DDL,
  type CompactFormat,
  type TableStorage,
} from "./ddl.ts";
import { hasUpgrades, stopUpgrade } from "./upgrade-state.ts";
import { CLASSIC_STORAGE, indexOfKeyColumn, keyColumn, leftOut, markerOfSql, ownColumn, ownKey, ownKeySql, readStorage, rowidSql, storageConverted, type OwnKey } from "./storage.ts";
import { blindIndexField, bodyFields, isEncryptedDoc, readsEncrypted, storedDocument } from "./e2ee.ts";
import { blobsMayDiffer } from "./blobs.ts";
import { archiveRefusals, mayComeBack, type ArchiveRefusal } from "./cold.ts";
import { collectFiles, fileRefsMayDiffer, shapeHasFiles } from "./files.ts";
import { AGGREGATE_KIND, aggregateBuildWeight, AggregateMaintainer, type AggregateSpec } from "./aggregate.ts";
import { EmberError } from "./errors.ts";
import { forgetTargetSql, isProjectionTable } from "./projection-target.ts";
import { REPLICA_STATE_DDL, REPLICA_STATE_TABLE, REPLICATED_SOURCE, sourceFamilySql } from "./replica.ts";
import type { IndexKind } from "./indexKinds.ts";
import { decodeRow, tableLayout, type Layout, projectLayout } from "./layout.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";
import { isLiteralSet, writeShapeOf } from "./variants.ts";
import { TABLE_SEP } from "./components.ts";
import { FOREIGN_IDS_META, foreignTableOf, isForeignId, parseForeignIds } from "./foreignIds.ts";
import { idPrefix } from "./ids.ts";
import type { IndexSpec, OwnedObject } from "./types.ts";

export type MigrationStep =
  /** `compact`: the compact format the table is created in (storage.ts); absent: classic. */
  | { op: "createTable"; table: string; sql: string[]; compact?: CompactFormat }
  | { op: "rebuildTable"; table: string; reason: string; sql: string[]; compact?: CompactFormat }
  | { op: "addColumn"; table: string; field: string; sql: string[] }
  | { op: "dropColumn"; table: string; field: string; sql: string[] }
  /** `e2ee`: a `.e2ee()` refusal the deploy's flag relaxed (`PlanOptions.e2eeAllow`), kept visible in the plan. */
  | { op: "noop"; table: string; field?: string; reason: string; e2ee?: E2eeRefusal; archive?: true }
  | { op: "createIndex"; table: string; index: string; kind: string; staged: boolean; sql: string[] }
  | { op: "dropIndex"; table: string; index: string; sql: string[] }
  /** The table's rows may no longer all hold the shard key that its index keys leave out (storage.ts `OwnKey`): the indexes led by it are made again, whole. */
  | { op: "keepShardKey"; table: string; field: string; reason: string; sql: string[] }
  /** The id index of rows older than the table's compact storage, missing (storage.ts `legacyIdIndex`). */
  | { op: "createLegacyIndex"; table: string; sql: string[] }
  | { op: "keepTable"; table: string; reason: string }
  /** The table of a projection whose named target the code does not have: copies of other shards' rows, which nobody would erase there. */
  | { op: "dropTable"; table: string; reason: string; sql: string[] }
  | {
      op: "refuse";
      table: string;
      field?: string;
      reason: string;
      /**
       * `.e2ee()` changes refused over encrypted documents (their count in `reason`), named for the deploy guards that
       * may relax them with an explicit flag (docs/design/e2ee.md §7.1, PR 7): `field` an encrypted field leaves the
       * encrypted set or the document, or the payload's contract changes (a type no longer accepting the old values,
       * optional to required, a new required encrypted field), `scope` the scope changes, `wkm` an accepted mode is
       * dropped, `files` the table's last file field goes (encrypted documents' `_e2ee.files` would no longer be
       * counted), `blindIndex` a blind index changes its `{ field, normalize }` while documents hold its `_bi_*`.
       * PR 7: `downgrade` "required" -> "optional" with encrypted documents (`E2eeDowngradeError`), `encrypt` the
       * table becomes "required" (or gets `.e2ee()` "required") while documents are in clear, `remove` `.e2ee()` goes
       * while documents are encrypted. `bodies`: a `v.blob()` field leaves the encrypted ones while an envelope names its
       * body. `E2EE_RELAXED_BY` says which flag relaxes which; `encrypt`, `remove` and `bodies` none.
       */
      e2ee?: E2eeRefusal;
      /** Refused for the old rows in R2 (`.retain()`, cold.ts `archiveRefusals`), which no data migration reaches. */
      archive?: true;
    };

/** The `.e2ee()` refusals of the planner (docs/design/e2ee.md §7.1). */
export type E2eeRefusal = "field" | "scope" | "wkm" | "files" | "blindIndex" | "downgrade" | "encrypt" | "remove" | "bodies";

/**
 * The deploy flags that relax `.e2ee()` refusals (docs/design/e2ee.md §7.1, PR 7): `migration` is
 * `--allow-e2ee-migration` (the payload's contract or a blind index change while documents are sealed: the old
 * envelopes keep opening, then `ember e2ee migrate --direction reshape-fields` re-seals them), `downgrade` is
 * `--allow-e2ee-downgrade` ("required" -> "optional" with encrypted documents, a field leaving `.e2ee()` (it would be
 * in clear), or a mode dropped from `wkms` while documents are sealed with it, which then no longer open: the
 * operator accepts that explicitly).
 */
export type E2eeAllow = { migration?: boolean; downgrade?: boolean };

/**
 * Which flag relaxes each refusal. Never: `encrypt` (documents in clear), `remove` (sealed data would be lost),
 * `scope` (the runners derive the scope from the schema, so an envelope sealed under the old scope could not be
 * re-sealed: decrypt first, or move the documents to a new table), `files` (the engine would stop counting the
 * `_e2ee.files` references, and their blobs would never be collected: clear the references first) and `bodies` (the only
 * key of a sealed body is in its document's envelope: the next edit would seal one without it and lose the body with no
 * error, an import would refuse the document, and the sealed reference would count as one to a clear body).
 */
export const E2EE_RELAXED_BY: Readonly<Record<E2eeRefusal, keyof E2eeAllow | null>> = Object.freeze({
  field: "migration",
  scope: null,
  files: null,
  blindIndex: "migration",
  wkm: "downgrade",
  downgrade: "downgrade",
  encrypt: null,
  remove: null,
  bodies: null,
});

/**
 * The Worker var the deploy sets with the flags: `<schema version>:<flag>[,<flag>][:<arm token>]` (`migration`,
 * `downgrade`; each at most once). The arm token (#203) binds the allowance to the shards the deploy checked: the
 * preflight of each one records it there (`E2EE_ALLOW_ARM_META`), and a shard applies the allowance only when its own
 * record holds the same token, so a shard the preflight never saw (missing from the catalog, created after it) does
 * not inherit the relaxation: its refusal stands.
 */
export const E2EE_ALLOW_VAR = "EMBER_E2EE_ALLOW";
/** The shard meta key the preflight records the deploy's arm token under. */
export const E2EE_ALLOW_ARM_META = "e2ee_allow_armed";
/** An arm token: 22 to 64 characters of base64url (the CLI's is 128 random bits). */
export const isE2eeArmToken = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{22,64}$/.test(x);

/**
 * Parses `EMBER_E2EE_ALLOW`. The allowance names the schema version it was given for: a later deploy of another
 * schema never inherits it (the engine applies it only when the version matches). `token`: the arm token the
 * preflighted shards recorded (absent in a value from an older CLI: then the version alone binds it). Anything
 * malformed (a flag twice, an unknown flag, a bad token): none.
 */
export function parseE2eeAllow(text: unknown): (E2eeAllow & { version: string; token?: string }) | undefined {
  if (typeof text !== "string") return undefined;
  const m = /^([0-9a-f]{8,128}):((?:migration|downgrade)(?:,(?:migration|downgrade))?)(?::([A-Za-z0-9_-]{22,64}))?$/.exec(text.trim());
  if (!m) return undefined;
  const flags = m[2]!.split(",");
  if (new Set(flags).size !== flags.length) return undefined;
  if (m[3] !== undefined && !isE2eeArmToken(m[3])) return undefined;
  return { version: m[1]!, ...(flags.includes("migration") ? { migration: true } : {}), ...(flags.includes("downgrade") ? { downgrade: true } : {}), ...(m[3] !== undefined ? { token: m[3] } : {}) };
}

/** The `EMBER_E2EE_ALLOW` value for `version`, the flags and the deploy's arm token (undefined: no flag). */
export function formatE2eeAllow(version: string, allow: E2eeAllow, token?: string): string | undefined {
  const flags = [allow.migration ? "migration" : "", allow.downgrade ? "downgrade" : ""].filter(Boolean);
  if (!flags.length) return undefined;
  if (token !== undefined && !isE2eeArmToken(token)) throw new Error("EMBER_E2EE_ALLOW: the arm token must be 22 to 64 characters of base64url");
  const text = `${version}:${flags.join(",")}${token !== undefined ? `:${token}` : ""}`;
  // Caught at deploy time, never at the shard: a value `parseE2eeAllow` would read as "no flag".
  if (!parseE2eeAllow(text)) throw new Error(`EMBER_E2EE_ALLOW: schema version ${JSON.stringify(version)} is not a manifest hash`);
  return text;
}

/**
 * The version of the E2EE rules in this planner (`.e2ee()` refusals, `E2EE_RELAXED_BY`, the arm token of
 * `EMBER_E2EE_ALLOW`): what the runtime publishes (`capabilities`, `preflight`) and `ember deploy` compares before
 * trusting a preflight with `--allow-e2ee-*`. Monotonic: raise it whenever those rules change.
 */
export const E2EE_PLANNER_VERSION = 3;

export type MigrationPlan = { fromVersion: string | null; toVersion: string; steps: MigrationStep[]; ok: boolean };

export type MigrationReport = {
  /** true when DDL or metadata was written (first boot or schema change). */
  changed: boolean;
  fromVersion: string | null;
  toVersion: string;
  steps: MigrationStep[];
  /** Indexes still being backfilled (not queryable yet). */
  staged: Array<{ table: string; index: string; kind: string }>;
  /** Classic tables converted to compact storage (ddl.ts) by this call. */
  compacted?: string[];
};

// ------------------------------------------------------------------------------------------------ introspection

type IntrospectedTable = {
  /** Column name -> declared type (system and key columns included). */
  columns: Map<string, string>;
  /** Owned objects by name. */
  objects: Map<string, OwnedObject>;
  hasData: boolean;
  /** Compact or classic storage (ddl.ts). */
  storage: TableStorage;
};

export type Introspection = {
  tables: Map<string, IntrospectedTable>;
  stored: SchemaManifest | undefined;
  /** What the schema said of the tables it no longer has, whose data is kept (`DROPPED_TABLES_META`). */
  dropped: Readonly<Record<string, TableManifest>>;
  /** `_ember_meta.storage` (storage.ts), undefined when absent or blank. */
  storageMarker: string | undefined;
};

const rows = (driver: SqlDriver, sql: string, ...params: SqlValue[]): SqlRow[] => driver.exec(sql, ...params).rows;

const FTS_SHADOW = ["_data", "_idx", "_content", "_docsize", "_config"];

export function introspect(driver: SqlDriver): Introspection {
  const master = rows(driver, `SELECT type, name, tbl_name, sql FROM sqlite_master`) as Array<{
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }>;
  const virtual = master.filter((m) => m.type === "table" && /^CREATE VIRTUAL TABLE/i.test(m.sql ?? "")).map((m) => m.name);
  const isShadow = (name: string) => virtual.some((vt) => FTS_SHADOW.some((s) => name === vt + s));
  const internal = (name: string) => name.startsWith("_") || name.startsWith("sqlite_");
  const tables = new Map<string, IntrospectedTable>();
  for (const m of master) {
    if (m.type !== "table" || internal(m.name) || m.name.includes("__") || isShadow(m.name) || virtual.includes(m.name)) continue;
    const columns = new Map(
      (rows(driver, `SELECT name, type FROM pragma_table_xinfo(?)`, m.name) as Array<{ name: string; type: string }>).map((c) => [c.name, c.type.toUpperCase()]),
    );
    const hasData = rows(driver, `SELECT 1 AS x FROM ${q(m.name)} LIMIT 1`).length > 0;
    tables.set(m.name, { columns, objects: new Map(), hasData, storage: storageOfSql(m.sql ?? "", false) });
  }
  for (const m of master) {
    // (An index of a table that an upgrade has replaced keeps its name, upgrade.ts.)
    if (!m.sql || internal(m.name) || internal(m.tbl_name) || isShadow(m.name)) continue;
    const i = m.name.indexOf("__");
    if (i <= 0) continue;
    const owner = tables.get(m.name.slice(0, i));
    if (owner && m.name === legacyIdIndex(m.tbl_name, owner.storage.alt) && owner.storage.compact) {
      // Managed by the compact conversion (compactTables), not by the schema's indexes.
      owner.storage = { ...owner.storage, legacy: true };
      continue;
    }
    if (owner && (m.type === "index" || m.type === "trigger" || m.type === "table")) {
      owner.objects.set(m.name, { type: m.type, name: m.name, sql: m.sql });
    }
  }
  const hasMeta = master.some((m) => m.name === "_ember_meta");
  return { tables, stored: readStoredManifest(driver, hasMeta), dropped: hasMeta ? readDroppedTables(driver) : {}, storageMarker: hasMeta ? readStorageMarker(driver) : undefined };
}

function readStorageMarker(driver: SqlDriver): string | undefined {
  const v = rows(driver, `SELECT value FROM "_ember_meta" WHERE key = 'storage'`)[0]?.value;
  return v === undefined || v === null || String(v).trim() === "" ? undefined : String(v);
}

function readStoredManifest(driver: SqlDriver, hasMeta: boolean): SchemaManifest | undefined {
  if (!hasMeta) return undefined;
  const row = rows(driver, `SELECT value FROM "_ember_meta" WHERE key = 'manifest'`)[0];
  return row ? (JSON.parse(String(row.value)) as SchemaManifest) : undefined;
}

/**
 * `_ember_meta` key: `{ table: TableManifest }` of the tables removed from the schema with their data kept. The manifest
 * no longer names them, and what their documents' file references were counted with is needed if they come back.
 */
export const DROPPED_TABLES_META = "dropped_tables";

function readDroppedTables(driver: SqlDriver): Record<string, TableManifest> {
  const row = rows(driver, `SELECT value FROM "_ember_meta" WHERE key = ?`, DROPPED_TABLES_META)[0];
  return row ? (JSON.parse(String(row.value)) as Record<string, TableManifest>) : {};
}

/** What a plan was made from: `applyMigration` does not read and parse it a second time (the manifest of a large app is some 400 KB). */
const plannedFrom = new WeakMap<MigrationPlan, Pick<Introspection, "stored" | "dropped" | "tables">>();

/** The dropped tables once `next` applies: those it leaves out as the schema before it had them, never one it has. */
function droppedTables(from: Pick<Introspection, "stored" | "dropped">, next: SchemaManifest): Record<string, TableManifest> {
  const kept = { ...from.dropped, ...from.stored?.tables };
  return Object.fromEntries(Object.entries(kept).filter(([table]) => !Object.hasOwn(next.tables, table) && !isProjectionTable(table)));
}

export function storedVersion(driver: SqlDriver): string | null {
  const hasMeta = rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_meta'`).length > 0;
  if (!hasMeta) return null;
  const row = rows(driver, `SELECT value FROM "_ember_meta" WHERE key = 'version'`)[0];
  return row ? String(row.value) : null;
}

// ------------------------------------------------------------------------------------------------ planning

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether every value `from` accepts, `to` accepts too: a widening needs no data migration (a new optional field in
 * an object, an array item or a record value widened, a new union member, a field becoming optional, anything to
 * `any`). Narrowings and different kinds are not.
 */
export function shapeAccepts(from: Shape, to: Shape): boolean {
  // Refinements (`.min()`, `.email()`, ...) and descriptions do not change storage: they apply to new writes only.
  from = storageShape(from);
  to = storageShape(to);
  if (same(from, to) || to.kind === "any") return true;
  if (from.kind === "union") return from.members.every((m) => shapeAccepts(m, to));
  if (to.kind === "union") return to.members.some((m) => shapeAccepts(from, m));
  if (from.kind !== to.kind) return false;
  switch (from.kind) {
    case "array":
      return shapeAccepts(from.item, (to as typeof from).item);
    case "record":
      return shapeAccepts(from.value, (to as typeof from).value);
    case "object": {
      const t = (to as typeof from).fields;
      // Own keys only: a field named like an Object.prototype member ("constructor") is a field like any other.
      for (const [k, f] of Object.entries(from.fields)) {
        const g = Object.hasOwn(t, k) ? t[k] : undefined;
        if (!g || (f.optional && !g.optional) || !shapeAccepts(f.shape, g.shape)) return false;
      }
      return Object.entries(t).every(([k, g]) => Object.hasOwn(from.fields, k) || g.optional);
    }
    default:
      return false; // same kind but not the same shape: another id table, another literal
  }
}
const ownerIndex = (table: string, objectName: string) => objectName.slice(table.length + 2).split("__")[0]!;

function layoutKey(f: FieldShape): string {
  const c = columnSpecFor(f);
  return c ? `${c.cls}:${c.nullable}` : "json";
}

export type PlanOptions = {
  /** New (and rebuilt) tables use compact storage (ddl.ts): the server engine's default; local replicas stay classic. */
  compact?: boolean;
  /**
   * The compact format of new (and rebuilt) tables. Default: 4 once the shard's classic tables were converted (the
   * storage marker is "2" or later) or when it has no table yet; 2 while a conversion is still pending (a later marker
   * would end it: `storageBehind()` reads the marker). 2 always applies; 3 and 4 are no way past a pending conversion
   * (they give 2 until it is done). Existing tables keep their format.
   */
  compactFormat?: CompactFormat;
  /** Tables kept classic whatever `compact` says (imported tables: `classicTables`). */
  classic?: ReadonlySet<string>;
  /**
   * The shard being migrated (null: not known yet, e.g. a shard that never served a request). A `.replicated()` table
   * is the source's own data in `global:main` (and where unknown: refused, never emptied) and a copy elsewhere.
   */
  shard?: string | null;
  /**
   * `.e2ee()` refusals to relax (the deploy's `--allow-e2ee-*` flags, `E2EE_RELAXED_BY`). Absent: none, the plan is
   * the same as without `.e2ee()` guards relaxed. A relaxed refusal stays in the plan as a `noop` with its `e2ee`.
   */
  e2eeAllow?: E2eeAllow;
  /**
   * Whether this database counts its documents' file references (`_files`): default true. A local replica does not (the
   * server's counts are the ones that matter), so a type change is never refused there for what it does to them.
   */
  countsFiles?: boolean;
};

/** `_ember_meta` key: JSON array of the tables pinned to classic storage (an import put foreign ids in them). */
export const CLASSIC_TABLES_META = "classic_tables";

/** Tables pinned to classic storage (ids that do not carry a `_rowid`: imported tables). */
export function classicTables(driver: SqlDriver): Set<string> {
  const has = rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_meta'`).length > 0;
  if (!has) return new Set();
  const raw = rows(driver, `SELECT value FROM "_ember_meta" WHERE key = ?`, CLASSIC_TABLES_META)[0]?.value;
  try {
    const list = typeof raw === "string" ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Pins `tables` to classic storage (kept by later migrations and never compacted). */
export function pinClassic(driver: SqlDriver, tables: Iterable<string>): void {
  for (const s of SYSTEM_DDL) driver.exec(s);
  const all = classicTables(driver);
  for (const t of tables) all.add(t);
  driver.exec(
    `INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
    CLASSIC_TABLES_META,
    JSON.stringify([...all].sort()),
  );
}

/** `table` is no longer pinned: it is in compact storage. */
export function unpinClassic(driver: SqlDriver, table: string): void {
  const all = classicTables(driver);
  if (all.delete(table)) driver.exec(`UPDATE "_ember_meta" SET "value" = ? WHERE "key" = ?`, JSON.stringify([...all].sort()), CLASSIC_TABLES_META);
}

/** Whether every value of a shape is a string. */
const stringsAlone = (s: Shape): boolean =>
  s.kind === "string" || s.kind === "id" || (s.kind === "literal" && typeof s.value === "string") || (s.kind === "union" && s.members.length > 0 && s.members.every(stringsAlone));

/**
 * The shard key that the index keys of a table leave out in `shard` when its rows all hold it (docs/design/key-format-4.md §2): one of a
 * `.shard(kind, field)` table (`legacy`: with a `_legacy` column), in a shard of that kind, of a type with one encoding per shard: a number or a union has more (`0` and `-0`, `5` and `"5"`).
 */
export function ownOf(table: string, t: TableManifest, shard: string | null | undefined, legacy = false): OwnKey | undefined {
  const s = t.shard;
  if (!s || !shard?.startsWith(`${s.name}:`)) return undefined;
  const f = shapeAtPath(t.document, s.field);
  const own = f && !f.optional && stringsAlone(f.shape) ? ownKey(s.field, shard.slice(s.name.length + 1)) : undefined;
  return own && fits(table, t, { legacy, v3: true, v4: true, own }) ? own : undefined;
}

/** DO SQLite's limit of columns in a table (node:sqlite has 2,000). */
const MAX_COLUMNS = 100;
/** Whether a table has a place for its columns: `_rowid`, `_id`, `_creationTime`, `_json`, the fields', the keys', `_legacy`, and the one that says what the keys leave out. */
export const fits = (table: string, t: TableManifest, s: Pick<TableStorage, "legacy" | "v3" | "v4" | "own">): boolean => 4 + (s.legacy ? 1 : 0) + tableLayout(table, t).columns.length + storedKeys(t, s).length + (s.own ? 1 : 0) <= MAX_COLUMNS;
/** What is said of one that has none. */
export const NO_ROOM = `it has no column left among the ${MAX_COLUMNS} that Durable Objects allow`;

/** The compact format of the tables a migration creates (`PlanOptions.compactFormat`). */
export function newTableFormat(cur: Introspection, opts: PlanOptions): CompactFormat {
  if (opts.compactFormat === 2) return 2;
  // Even when 3 is asked for: its marker would end a pending conversion, leaving the classic tables classic.
  return storageConverted(cur.storageMarker) || cur.tables.size === 0 ? (opts.compactFormat ?? 4) : 2;
}

export function planMigration(driver: SqlDriver, next: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, opts: PlanOptions = {}): MigrationPlan {
  const cur = introspect(driver);
  const format = newTableFormat(cur, opts);
  const steps: MigrationStep[] = [];
  // Ids in the union tables' row check resolve as the engine's would under the new schema (prefixes, then the
  // shard's foreign map): read once, and only if a table needs the check.
  let ids: ((id: string) => string | undefined) | undefined;
  const tableOfId = (id: string) => (ids ??= idResolver(driver, next))(id);
  for (const [table, t] of Object.entries(next.tables)) {
    const have = cur.tables.get(table);
    // Imported tables (foreign ids) and `.replicated()` tables (the source's ids in every shard) stay classic.
    const compact = (opts.compact ?? false) && !opts.classic?.has(table) && !t.replicated;
    if (!have) {
      const sql = createTableDdl(table, t, kinds, compact && format, ownOf(table, t, opts.shard));
      steps.push({ op: "createTable", table, sql: t.projection ? [...sql, ...forgetTargetSql(driver, table)] : sql, ...(compact ? { compact: format } : {}) });
      continue;
    }
    const prev = cur.stored?.tables[table];
    const target = !!t.replicated && typeof opts.shard === "string" && opts.shard !== REPLICATED_SOURCE;
    // A table that only now becomes `.replicated()` holds this shard's own rows, not copies: emptying it for the copy
    // would lose them. Refused until they are moved (to global:main) or deleted; then the next deploy makes the copy.
    if (target && have.hasData && !prev?.replicated) {
      steps.push({ op: "refuse", table, reason: `${table} becomes .replicated() but this shard (${opts.shard}, not ${REPLICATED_SOURCE}) has documents of its own; move them to ${REPLICATED_SOURCE} or delete them (a data migration), then deploy again` });
      continue;
    }
    steps.push(...planTable(driver, table, t, have, prev, kinds, compact, format, opts.shard, tableOfId, target, opts.e2eeAllow, opts.countsFiles === false ? undefined : (prev ?? cur.dropped[table])));
  }
  for (const [table, have] of cur.tables) {
    if (table in next.tables) continue;
    if (isProjectionTable(table)) steps.push({ op: "dropTable", table, reason: "the projection has no named target any more", sql: [...dropTableSql(table, have), ...forgetTargetSql(driver, table)] });
    else steps.push({ op: "keepTable", table, reason: "table removed from the schema; its data is kept" });
  }
  steps.push(...archiveSteps(driver, cur.stored, next, opts.e2eeAllow));
  const plan: MigrationPlan = { fromVersion: cur.stored?.version ?? null, toVersion: next.version, steps, ok: !steps.some((s) => s.op === "refuse") };
  plannedFrom.set(plan, { stored: cur.stored, dropped: cur.dropped, tables: cur.tables });
  return plan;
}

/**
 * What the old rows in R2 refuse. `--allow-e2ee-downgrade` relaxes what it does for rows in the shard, and `--allow-e2ee-migration` nothing: the
 * migration that has to follow it does not reach the archive. The files keep the shape of then, so a downgrade that the operator allowed once
 * would be asked for with every deploy: what the shard's schema has already is not refused again.
 */
function archiveSteps(driver: SqlDriver, stored: SchemaManifest | undefined, next: SchemaManifest, allow: E2eeAllow | undefined): MigrationStep[] {
  const relaxable = (r: ArchiveRefusal) => r.e2ee !== undefined && E2EE_RELAXED_BY[r.e2ee] === "downgrade";
  const refused = archiveRefusals(driver, next);
  const taken = refused.some(relaxable) && stored ? archiveRefusals(driver, stored).filter(relaxable) : [];
  return refused.flatMap((r): MigrationStep[] => {
    if (!relaxable(r)) return [{ op: "refuse", ...r }];
    // (By what it says: each mode dropped from `wkms` is a thing to allow.)
    if (taken.some((x) => same(x, r))) return [];
    return [allow?.downgrade ? { op: "noop", ...r, reason: `allowed by --allow-e2ee-downgrade: ${r.reason}` } : { op: "refuse", ...r }];
  });
}

const TWO_STEP = "deploy it as v.optional(...) first, fill it with a data migration (@freecorps/ember-migrations, `ember migrations run`), then make it required";

/**
 * Documents without `field`: 0 when every one has it. Column: NULL there and no escaped value in `_json` (NaN, ±Infinity
 * and -0 go to `_json`); JSON: no such key. Stops at the first one (LIMIT 1) before counting, so a table where every
 * document has the field costs one scan, and none is counted unless the migration is refused anyway.
 */
function countMissing(driver: SqlDriver, table: string, field: string, isColumn: boolean): number {
  const inJson = `json_type("_json", ${lit(`$."${field}"`)}) IS NULL`;
  const where = isColumn ? `${q(field)} IS NULL AND ${inJson}` : inJson;
  if (!rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE ${where} LIMIT 1`).length) return 0;
  return Number(rows(driver, `SELECT COUNT(*) AS n FROM ${q(table)} WHERE ${where}`)[0]!.n);
}

/** The engine's id resolution under `next`: an Ember id by its prefix, a foreign id through the shard's map. */
function idResolver(driver: SqlDriver, next: SchemaManifest): (id: string) => string | undefined {
  const prefixes = new Map(Object.entries(next.tables).map(([name, t]) => [t.idPrefix, name]));
  const hasMeta = rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_meta'`).length > 0;
  const foreign = hasMeta ? parseForeignIds(rows(driver, `SELECT value FROM "_ember_meta" WHERE key = ?`, FOREIGN_IDS_META)[0]?.value) : undefined;
  return (id) => {
    const prefix = idPrefix(id);
    return prefix !== undefined ? prefixes.get(prefix) : foreignTableOf(foreign, id);
  };
}

/**
 * The most documents the union tables' row check reads (docs/design/union-tables.md "Migration planner"). It runs in
 * the deploy's preflight and again when the shard boots on the new schema, where it shares the Durable Object's CPU
 * budget with everything else the boot does: from about 2 µs for a small document to 26 µs for one with 10 KB of JSON
 * (Node's SQLite), so 100,000 documents take from a fraction of a second to a few seconds, while 10M could fail the
 * boot on every wake. Past it, the change is refused before reading any document.
 */
const VARIANT_CHECK_MAX_ROWS = 100_000;

/**
 * Documents of a union table (or one becoming one) that match no shape of `write`: every document decoded with the
 * table's stored layout (the previous manifest's) and validated, in `_rowid` batches, ids resolved under the new
 * schema (`tableOfId`). Encrypted documents are the `.e2ee()` rules' (a union table has none). The caller bounds the
 * table's size first (`VARIANT_CHECK_MAX_ROWS`).
 */
function countOutsideVariants(
  driver: SqlDriver,
  table: string,
  prev: TableManifest,
  have: IntrospectedTable,
  write: Shape,
  tableOfId: (id: string) => string | undefined,
): number {
  return countStored(driver, table, prev, have, (fields) => fields._e2ee === undefined && !validate(write, fields, { tableOfId, ...(table.includes(TABLE_SEP) ? {} : { acceptId: isForeignId }), blobs: "reference" }).ok);
}

/** Whether the table has more documents than a row check reads (found by offset, without a scan). */
const overBound = (driver: SqlDriver, table: string): boolean => rows(driver, `SELECT 1 AS x FROM ${q(table)} LIMIT 1 OFFSET ${VARIANT_CHECK_MAX_ROWS}`).length > 0;

/**
 * Stored documents (decoded with the previous manifest's layout) for which `test` holds. `only`: the fields `test`
 * reads, so that a document's other columns, and its `_json` when those are all in columns, are not read.
 */
function countStored(driver: SqlDriver, table: string, prev: TableManifest, have: IntrospectedTable, test: (fields: Record<string, unknown>) => boolean, only?: readonly string[]): number {
  const stored = tableLayout(table, prev);
  const { layout, select } = projectLayout(stored, (only ?? Object.keys(stored.document.fields)).filter((f) => !stored.column(f) || have.columns.has(f)));
  const cols = `"_rowid", ${select}`;
  let n = 0;
  for (let cursor = Number.MIN_SAFE_INTEGER; ; ) {
    const batch = rows(driver, `SELECT ${cols} FROM ${q(table)} WHERE "_rowid" > ? ORDER BY "_rowid" LIMIT 1000`, cursor);
    if (!batch.length) return n;
    for (const row of batch) {
      const { _id: _, _creationTime: __, ...fields } = decodeRow(layout, row) as Record<string, unknown>;
      if (test(fields)) n++;
    }
    cursor = Number(batch[batch.length - 1]!._rowid);
  }
}

/** The table with the tables that its indexes own. */
const dropTableSql = (table: string, have: IntrospectedTable): string[] => [...[...have.objects.values()].filter((o) => o.type === "table").map((o) => `DROP TABLE IF EXISTS ${q(o.name)}`), `DROP TABLE ${q(table)}`];

function planTable(
  driver: SqlDriver,
  table: string,
  t: TableManifest,
  have: IntrospectedTable,
  prev: TableManifest | undefined,
  kinds: ReadonlyMap<string, IndexKind>,
  compact: boolean,
  format: CompactFormat,
  shard: string | null | undefined,
  tableOfId: (id: string) => string | undefined,
  /** A `.replicated()` table in a shard that only holds a copy of it. */
  replicatedCopy = false,
  e2eeAllow?: E2eeAllow,
  /** The table's manifest its documents' file references were counted with (`prev`, or from before it was dropped). */
  countedAs?: TableManifest,
): MigrationStep[] {
  const layout = tableLayout(table, t);
  const refuse: MigrationStep[] = [];
  const columnSteps: MigrationStep[] = [];
  const notes: MigrationStep[] = [];
  let rebuild: string | undefined;
  // A replica table holds copies: any change its rows cannot take is a rebuild (emptied), then a resync refills it.
  const replica = t.replica !== undefined || replicatedCopy;
  const source = t.replica?.source ?? REPLICATED_SOURCE;
  // The rows of a named target are those of one `version`: of another one, or of a code nobody knows any more, none may be read.
  const projection = t.projection;
  if (projection && (prev?.projection?.version !== projection.version || prev.projection.digest !== projection.digest)) rebuild = "the projection's rows are of another version";
  // A `.replicated()` table still in compact storage (it existed before `.replicated()`): rebuilt as classic where
  // that loses nothing (empty, or a copy); the source's own rows stay where they are (its ids are its own).
  if (t.replicated && have.storage.compact && (!have.hasData || replicatedCopy)) rebuild = "replicated tables use classic storage (copies keep the source's ids)";
  const typeChange = (field: string, reason: string) => {
    if (have.hasData && !replica) refuse.push({ op: "refuse", table, field, reason: `${reason}; the table has data, so this needs an explicit data migration` });
    else rebuild ??= reason;
  };
  // A union table's merged field moving between a column and `_json` (its type unchanged, its optionality not): no
  // data migration lifts that while the table has documents; keeping the merged field as it was does.
  const variantMove = (field: string, toJson: boolean) => {
    const reason = `field ${field} moves from ${toJson ? "a column to JSON" : "JSON to a column"}`;
    if (!have.hasData || replica) {
      rebuild ??= reason;
      return;
    }
    const how = toJson
      ? `declare ${field} with the same validator in the new variant (in every variant): a nullable field that one variant lacks or declares optional merges as optional and nullable, which only _json stores`
      : `keep ${field} optional in one of the variants (v.optional(...)): required and nullable in every variant, it merges as a nullable column`;
    refuse.push({ op: "refuse", table, field, reason: `${reason}; a union table stores each field one way for all its variants, and the table has data (a storage move is refused while it has any document): ${how}` });
  };

  // A union table's merged field that gains or loses a type and with it its storage (docs/design/union-tables.md "A
  // field that gains or loses a type"): its values would have to be moved, which no schema change does.
  const typeMove = (field: string, pf: FieldShape, f: FieldShape, gains: boolean) => {
    const stored = (l: Layout) => {
      const c = l.column(field)?.spec;
      return c ? `a ${c.nullable ? "nullable " : ""}${c.cls} column` : "JSON";
    };
    const reason = `field ${field} ${gains ? "gains" : "loses"} a type and moves from ${stored(tableLayout(table, prev!))} to ${stored(layout)}`;
    if (!have.hasData || replica) {
      rebuild ??= reason;
      return;
    }
    const held = Number(rows(driver, `SELECT COUNT(*) AS n FROM ${q(table)}`)[0]!.n) - (pf.optional ? countMissing(driver, table, field, have.columns.has(field)) : 0);
    const how = gains ? "give the field another name in the variant that brings the new type" : `keep the other type in one of the remaining variants (v.optional(...))`;
    refuse.push({ op: "refuse", table, field, reason: `${reason}; ${held} document(s) hold it and the table has data (a storage move is refused while it has any document): ${how}, or move the documents with an explicit data migration (@freecorps/ember-migrations) to a new field` });
  };

  // The generic rules' refusals over `_e2ee` are `.e2ee()` ones, named at the source (the deploy guard reads them):
  // `_e2ee` becoming required over documents in clear (`encrypt`), or removed over encrypted ones (`remove`).
  const e2eeTag = (field: string): { e2ee?: E2eeRefusal } => (field !== "_e2ee" ? {} : t.e2ee ? { e2ee: "encrypt" } : prev?.e2ee ? { e2ee: "remove" } : {});

  if (prev && prev.idPrefix !== t.idPrefix) typeChange("_id", `id prefix changes ${prev.idPrefix} -> ${t.idPrefix}`);

  // `.e2ee()` (invariant §2.2.1 at rest): a field that becomes encrypted must not sit in clear in a document that is
  // already encrypted (an "optional" table allowed it while the field was in clear). Moving such data is a data
  // migration (`ember e2ee migrate`, PR 7), never a deploy.
  if (prev?.e2ee && t.e2ee && have.hasData && have.columns.has("_e2ee")) {
    const was = new Set(prev.e2ee.fields);
    for (const field of t.e2ee.fields) {
      if (was.has(field) || !Object.hasOwn(prev.document.fields, field)) continue;
      const inClear = `(${have.columns.has(field) ? `${q(field)} IS NOT NULL OR ` : ""}json_type("_json", ${lit(`$."${field}"`)}) IS NOT NULL)`;
      const where = `"_e2ee" IS NOT NULL AND ${inClear}`;
      if (!rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE ${where} LIMIT 1`).length) continue;
      const n = Number(rows(driver, `SELECT count(*) AS n FROM ${q(table)} WHERE ${where}`)[0]!.n);
      refuse.push({ op: "refuse", table, field, reason: `field ${field} becomes encrypted but ${n} encrypted document(s) hold it in clear beside _e2ee (re-seal them with it first: a data migration)` });
    }

    // What encrypted documents already hold (their payload, scope, mode and `files`) is out of the server's reach: a
    // change that would leave them unreadable, unwritable or with leaked refcounts is refused while any exists.
    const count = (where: string): number =>
      rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE ${where} LIMIT 1`).length ? Number(rows(driver, `SELECT count(*) AS n FROM ${q(table)} WHERE ${where}`)[0]!.n) : 0;
    const SEALED = `"_e2ee" IS NOT NULL`;
    let sealed: number | undefined;
    const nSealed = () => (sealed ??= count(SEALED));
    const data = "re-seal or decrypt them first: a data migration";
    const now = new Set(t.e2ee.fields);
    for (const field of prev.e2ee.fields) {
      if (now.has(field) || !nSealed()) continue;
      // Removed: the payload still holds it. In clear now: a later patch writes it beside a `ct` with the old value
      // ("required": it even gets a column while every document holds it sealed).
      // A field that stays in the document but leaves `.e2ee()` goes to clear: a downgrade (`--allow-e2ee-downgrade`).
      const toClear = Object.hasOwn(t.document.fields, field);
      const what = toClear ? `E2eeDowngradeError: field ${field} leaves .e2ee() (it would be in clear)` : `encrypted field ${field} is removed from the schema`;
      refuse.push({ op: "refuse", table, field, e2ee: toClear ? "downgrade" : "field", reason: `${what} but ${nSealed()} encrypted document(s) hold it sealed in _e2ee (${data})` });
    }
    if (!same(prev.e2ee.scope, t.e2ee.scope) && nSealed()) {
      refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "scope", reason: `.e2ee({ scope }) changes but ${nSealed()} encrypted document(s) are sealed under the old scope (they could no longer be written nor re-sealed: decrypt them first, or move them to a new table)` });
    }
    for (const wkm of prev.e2ee.wkms) {
      if (t.e2ee.wkms.includes(wkm)) continue;
      const n = count(`${SEALED} AND json_extract("_e2ee", '$.wkm') = ${lit(wkm)}`);
      if (n) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "wkm", reason: `.e2ee({ wkms }) drops ${wkm} but ${n} encrypted document(s) are sealed with it (they could no longer be written nor opened; ${data})` });
    }
    if (shapeHasFiles(prev.document) && !shapeHasFiles(t.document)) {
      const n = count(`${SEALED} AND json_array_length("_e2ee", '$.files') > 0`);
      if (n) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "files", reason: `the table's last file field goes but ${n} encrypted document(s) reference files in _e2ee.files (their refcounts would never be released: remove those references or decrypt them first)` });
    }
    // The payload's contract (docs/design/e2ee.md §7.1): the stored document has no encrypted field ("required") or
    // only optional ones ("optional"), so the field rules below never see it. An encrypted field still encrypted must
    // keep accepting every value the old envelopes hold: same shape or widened (`shapeAccepts`), optional or made
    // optional. A field that becomes a required encrypted one (new, or from clear) is missing from every old payload.
    // Adding an optional encrypted field, or relaxing one to optional, opens the old envelopes fine and is accepted.
    for (const field of t.e2ee.fields) {
      const f = t.document.fields[field]!;
      const pf = was.has(field) ? prev.document.fields[field] : undefined;
      let what: string | undefined;
      if (!pf) {
        if (!f.optional) what = `field ${field} becomes a required encrypted field but the old payloads do not hold it`;
      } else if (!same(pf, f)) {
        if (pf.optional && !f.optional) what = `encrypted field ${field} becomes required but old payloads may not hold it`;
        else if (!shapeAccepts(pf.shape, f.shape)) what = `encrypted field ${field} changes type (old payloads would open outside the schema)`;
      }
      if (what && nSealed()) refuse.push({ op: "refuse", table, field, e2ee: "field", reason: `${what}; ${nSealed()} encrypted document(s) are sealed with the old payload (${data})` });
    }
    // A blind index computed by the clients the old way (another field, another normalization) would match wrongly.
    for (const [name, pb] of Object.entries(prev.e2ee.blindIndexes ?? {})) {
      const b = t.e2ee.blindIndexes?.[name];
      if (!b || (b.field === pb.field && b.normalize === pb.normalize)) continue;
      const column = blindIndexField(name);
      const n = have.columns.has(column) ? count(`${q(column)} IS NOT NULL`) : 0;
      if (n) refuse.push({ op: "refuse", table, field: column, e2ee: "blindIndex", reason: `blind index ${name} changes ({ field, normalize }) but ${n} document(s) hold a ${column} computed the old way (recompute or clear them first: a data migration)` });
    }
    // PR 7 (§7.1): "required" -> "optional" over encrypted documents loses no data, but it lets plaintext writes in
    // next to them: a downgrade the operator has to ask for.
    if (prev.e2ee.mode === "required" && t.e2ee.mode === "optional" && nSealed()) {
      refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "downgrade", reason: `E2eeDowngradeError: .e2ee({ mode }) goes "required" -> "optional" but ${nSealed()} encrypted document(s) exist (plaintext writes would be accepted next to them; deploy with --allow-e2ee-downgrade to allow it)` });
    }
  }

  // `.e2ee()` data the previous manifest does not name (the table was dropped with its data kept, then added again;
  // or no manifest at all): the stored envelopes are still there, so the checks above run against them, not against
  // a previous config. Without `.e2ee()` now, sealed documents (or their blind indexes) would be served as if the
  // table never had it: `remove`, never relaxed. With it, a mode or scope kind they are sealed with must still be the
  // table's (`wkm`, `scope`).
  const prevStored = prev ? storedDocument(prev.document, prev.e2ee) : undefined;
  if (have.hasData && !prevStored?.fields._e2ee) {
    const count = (where: string): number =>
      rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE ${where} LIMIT 1`).length ? Number(rows(driver, `SELECT count(*) AS n FROM ${q(table)} WHERE ${where}`)[0]!.n) : 0;
    const sealed = have.columns.has("_e2ee") ? count(`"_e2ee" IS NOT NULL`) : 0;
    if (!t.e2ee) {
      if (sealed) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "remove", reason: `the table has no .e2ee() but ${sealed} encrypted document(s) are stored in it (an earlier schema sealed them: decrypt them first, ember e2ee migrate --direction decrypt)` });
      for (const c of have.columns.keys()) {
        if (!c.startsWith("_bi_") || Object.hasOwn(storedDocument(t.document, t.e2ee).fields, c)) continue;
        const n = count(`${q(c)} IS NOT NULL`);
        if (n) refuse.push({ op: "refuse", table, field: c, e2ee: "remove", reason: `the table has no .e2ee() but ${n} document(s) hold the blind index ${c} of an earlier schema (clear it first)` });
      }
    }
    // "required" over documents of an earlier schema without an envelope (in clear): the generic required-field rule
    // never sees them when no previous manifest names the table. `encrypt`, never relaxed; every document sealed: fine.
    if (t.e2ee?.mode === "required" && !prev) {
      const clear = have.columns.has("_e2ee") ? count(`"_e2ee" IS NULL`) : count("1");
      if (clear) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "encrypt", reason: `.e2ee({ mode: "required" }) but ${clear} document(s) of an earlier schema have no _e2ee (in clear: add the table as "optional", then ember e2ee migrate --direction encrypt)` });
    }
    if (t.e2ee && sealed) {
      const modes = t.e2ee.wkms.map(lit).join(", ");
      const n = count(`"_e2ee" IS NOT NULL AND json_extract("_e2ee", '$.wkm') NOT IN (${modes})`);
      if (n) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "wkm", reason: `${n} encrypted document(s) of an earlier schema are sealed with a mode .e2ee({ wkms }) does not list (they could no longer be opened)` });
      const s = t.e2ee.scope;
      const kind = s === "org" ? "org" : s === "user" ? "user" : s.kind;
      // "org" / "user": the kind (the org or user is the runtime's); `{ kind, field }`: the whole scope, `kind:` and
      // the document's own field value, as the client derives it.
      const raw = s === "org" || s === "user" ? null : have.columns.has(s.field) ? q(s.field) : `json_extract("_json", ${lit(`$."${s.field}"`)})`;
      // The key as the client writes it (`String(value)`): an integral number without the `.0` a REAL column renders.
      const value = raw === null ? null : `(CASE WHEN typeof(${raw}) = 'real' AND ${raw} = CAST(${raw} AS INTEGER) THEN CAST(CAST(${raw} AS INTEGER) AS TEXT) ELSE CAST(${raw} AS TEXT) END)`;
      const scopeOf = `json_extract("_e2ee", '$.scope')`;
      const differs = value === null ? "" : `"_e2ee" IS NOT NULL AND (${raw} IS NULL OR ${scopeOf} IS NOT ${lit(`${kind}:`)} || ${value})`;
      // SQLite's text of a REAL is not JavaScript's (`1e-7` is "1.0e-07", `1e21` "1.0e+21", 0.1 + 0.2 "0.3"): a REAL
      // whose SQL text differs is compared again here with the client's own `String(value)`, exactly.
      const realMismatches = (): number => {
        if (value === null) return 0;
        let n = 0;
        for (const r of rows(driver, `SELECT ${raw} AS v, ${scopeOf} AS s FROM ${q(table)} WHERE ${differs} AND typeof(${raw}) = 'real'`)) if (r.s !== `${kind}:${String(Number(r.v))}`) n++;
        return n;
      };
      const m =
        value === null
          ? count(`"_e2ee" IS NOT NULL AND substr(${scopeOf}, 1, ${kind.length + 1}) <> ${lit(`${kind}:`)}`)
          : count(`${differs} AND typeof(${raw}) <> 'real'`) + realMismatches();
      if (m) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "scope", reason: `${m} encrypted document(s) of an earlier schema are sealed under another scope than .e2ee({ scope }) gives them (decrypt them first, or move them to a new table)` });
      // Their file references are counted only while the table has a file field (never relaxed, as `files`).
      if (!shapeHasFiles(t.document)) {
        const f = count(`"_e2ee" IS NOT NULL AND json_array_length("_e2ee", '$.files') > 0`);
        if (f) refuse.push({ op: "refuse", table, field: "_e2ee", e2ee: "files", reason: `the table has no file field but ${f} encrypted document(s) of an earlier schema reference files in _e2ee.files (their refcounts would never be released: remove those references or decrypt them first)` });
      }
    }
  }

  // A sealed body whose field is no longer an encrypted `v.blob()` (`bodies`, never relaxed). Read only where the previous
  // schema had such a field that this one has not, or is not known. (No `.e2ee()` at all is `remove`, above.)
  if (t.e2ee && have.hasData && have.columns.has("_e2ee")) {
    const now = bodyFields(t.document, t.e2ee.fields);
    const was = prevStored?.fields._e2ee ? bodyFields(prev!.document, prev!.e2ee!.fields) : undefined;
    if (!was || was.some((f) => !now.includes(f))) {
      const named = rows(driver, `SELECT b.key AS field, count(*) AS n FROM ${q(table)}, json_each("_e2ee", '$.bodies') AS b WHERE "_e2ee" IS NOT NULL GROUP BY b.key ORDER BY b.key`);
      for (const { field, n } of named as Array<{ field: string; n: number }>) {
        if (now.includes(field)) continue;
        refuse.push({ op: "refuse", table, field, e2ee: "bodies", reason: `field ${field} is no longer an encrypted v.blob() field but ${n} encrypted document(s) have a sealed body in it, whose only key is in their _e2ee (decrypt them first: ember e2ee migrate --direction decrypt)` });
      }
    }
  }

  // Fields in the new schema, as stored: `.e2ee()` tables (e2ee.ts) store `_e2ee`, `_bi_*`, and no encrypted field in
  // "required" mode, so enabling, tightening or dropping `.e2ee()` is planned like any field change (a new required
  // `_e2ee` with documents in clear is refused with their count; `_e2ee` removed with encrypted documents too).
  const doc = storedDocument(t.document, t.e2ee);
  const prevDoc = prevStored;
  const countedDoc = countedAs && storedDocument(countedAs.document, countedAs.e2ee);
  // Union tables (docs/design/union-tables.md): fields narrowed in place, left to the variants' check below.
  const union = !!(prev?.variants || t.variants);
  const prevLayout = prev && tableLayout(table, prev);
  const narrowed: string[] = [];
  for (const [field, f] of Object.entries(doc.fields)) {
    const pf = prevDoc && Object.hasOwn(prevDoc.fields, field) ? prevDoc.fields[field] : undefined;
    const col = layout.column(field);
    const actual = have.columns.get(field);
    // A body is counted and stored apart from its document (blobs.ts), which a schema change cannot do for what is there.
    const heldAs = countedDoc && Object.hasOwn(countedDoc.fields, field) ? countedDoc.fields[field]! : undefined;
    if (heldAs && have.hasData && !replica && blobsMayDiffer(heldAs.shape, f.shape)) {
      refuse.push({ op: "refuse", table, field, reason: `field ${field} gains or loses a v.blob() and the table has data: add another optional field with the new type, write it for each document with a data migration (@freecorps/ember-migrations), and drop this one in a later deploy` });
      continue;
    }
    if (!pf && prev) {
      if (!f.optional && have.hasData) {
        if (replica) {
          rebuild ??= `new required field ${field} (replica: refilled by a resync)`;
          continue;
        }
        refuse.push({ op: "refuse", table, field, ...e2eeTag(field), reason: `new required field ${field}; existing documents do not have it (${TWO_STEP})` });
        continue;
      }
    } else if (pf && !same(pf, f)) {
      // A union table's field past the columns' cap is in `_json` whatever its type, so its type may change in place.
      const [was, now] = union ? [prevLayout!.column(field) ? layoutKey(pf) : "json", col ? layoutKey(f) : "json"] : [layoutKey(pf), layoutKey(f)];
      if (union && was !== now && same(storageShape(pf.shape), storageShape(f.shape))) {
        // A union table's merged field changes storage only because its optionality did: a variant added without it
        // (or declaring it optional), or the last variant without it removed.
        variantMove(field, now === "json");
        continue;
      }
      if (union && was !== now && (shapeAccepts(pf.shape, f.shape) || shapeAccepts(f.shape, pf.shape))) {
        typeMove(field, pf, f, shapeAccepts(pf.shape, f.shape));
        continue;
      }
      const relaxOnly = same(pf.shape, f.shape) && !pf.optional && f.optional && was === now;
      // Widened in place (same storage): every stored value is still valid, nothing to move.
      const widened = !relaxOnly && (!pf.optional || f.optional) && was === now && shapeAccepts(pf.shape, f.shape);
      // Made required in place (same storage, same or wider shape): fine once every document has the field.
      const required = !relaxOnly && !widened && pf.optional && !f.optional && was === now && shapeAccepts(pf.shape, f.shape);
      if (relaxOnly) notes.push({ op: "noop", table, field, reason: `${field} becomes optional` });
      else if (widened) notes.push({ op: "noop", table, field, reason: `${field} is widened (stored values stay valid)` });
      else if (required) {
        const missing = have.hasData ? countMissing(driver, table, field, have.columns.has(field)) : 0;
        if (missing && replica) {
          // Copies: emptied and refilled by a resync, like any change a replica table cannot take.
          rebuild ??= `field ${field} becomes required (replica: refilled by a resync)`;
          continue;
        }
        if (missing) {
          refuse.push({ op: "refuse", table, field, ...e2eeTag(field), reason: `field ${field} becomes required but ${missing} document(s) do not have it (${TWO_STEP})` });
          continue;
        }
        notes.push({ op: "noop", table, field, reason: `${field} becomes required (every document has it)` });
      } else if (union && was === now && ((isLiteralSet(storageShape(pf.shape)) && isLiteralSet(storageShape(f.shape))) || shapeAccepts(f.shape, pf.shape))) {
        // A union table's merged field narrowed in place (a variant removed, with its literal or its type): what each
        // stored document holds is checked below, against the new variants (a document matching one fits every merged
        // field, stored as it is). Any other change (a string becoming an id or a file, an id of another table) is a
        // type change, as on an object table.
        narrowed.push(field);
      } else typeChange(field, `field ${field} changes type`);
    }
    if (col) {
      if (actual === undefined) {
        // A field moving from _json into a column (e.g. no previous manifest) needs its data moved.
        if (pf && layoutKey(pf) !== layoutKey(f)) typeChange(field, `field ${field} moves from JSON to a column`);
        else columnSteps.push({ op: "addColumn", table, field, sql: [`ALTER TABLE ${q(table)} ADD COLUMN ${q(field)} ${col.spec.sqlType}`] });
      } else if (actual !== col.spec.sqlType) typeChange(field, `column ${field} changes type ${actual} -> ${col.spec.sqlType}`);
    } else {
      if (actual !== undefined) typeChange(field, `field ${field} moves from a column to JSON`);
      else if (!pf) notes.push({ op: "noop", table, field, reason: `new ${f.optional ? "optional " : ""}field ${field} is stored in _json` });
    }
  }

  // Fields that were removed.
  const removed = new Set<string>();
  for (const field of Object.keys(prevDoc?.fields ?? {})) if (!Object.hasOwn(doc.fields, field)) removed.add(field);
  for (const [c] of have.columns) {
    if (c.startsWith("_") || Object.hasOwn(doc.fields, c)) continue;
    removed.add(c);
  }
  for (const field of removed) {
    const isColumn = have.columns.has(field);
    if (have.hasData) {
      const present = isColumn
        ? rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE ${q(field)} IS NOT NULL LIMIT 1`).length > 0
        : rows(driver, `SELECT 1 AS x FROM ${q(table)} WHERE json_type("_json", ${lit(`$."${field}"`)}) IS NOT NULL LIMIT 1`).length > 0;
      if (present) {
        if (replica) {
          rebuild ??= `field ${field} removed (replica: refilled by a resync)`;
          continue;
        }
        refuse.push({ op: "refuse", table, field, ...e2eeTag(field), reason: `field ${field} was removed but documents still have it` });
        continue;
      }
    }
    if (isColumn) columnSteps.push({ op: "dropColumn", table, field, sql: [`ALTER TABLE ${q(table)} DROP COLUMN ${q(field)}`] });
    else notes.push({ op: "noop", table, field, reason: `field ${field} removed` });
  }

  // Union tables (docs/design/union-tables.md "Migration planner"): the field rules above see the merged document, not
  // which combinations of fields a document may hold. Adding a variant (or widening one) accepts every document the
  // old schema accepted; a write shape that does not (a variant removed or narrowed, an object table becoming a union)
  // is checked against the stored documents themselves, and refused with the count of those matching no variant.
  if (prev && union && (narrowed.length || !shapeAccepts(writeShapeOf(prev), writeShapeOf(t)))) {
    const big = have.hasData && overBound(driver, table);
    const off = have.hasData && !big ? countOutsideVariants(driver, table, prev, have, writeShapeOf(t), tableOfId) : 0;
    if (big && replica) rebuild ??= `the table's variants change and it has more than ${VARIANT_CHECK_MAX_ROWS} documents to check (replica: refilled by a resync)`;
    else if (big) refuse.push({ op: "refuse", table, reason: `the table's variants change but it has more than ${VARIANT_CHECK_MAX_ROWS} documents, too many to check while deploying (the check runs again when the shard boots, within its CPU limit); keep the old variant, or move the documents to a new table with an explicit data migration (@freecorps/ember-migrations)` });
    else if (off && replica) rebuild ??= `the table's variants change and ${off} document(s) match none of them (replica: refilled by a resync)`;
    else if (off) refuse.push({ op: "refuse", table, reason: `the table's variants change but ${off} document(s) match none of the new ones (keep the old variant until a data migration, @freecorps/ember-migrations, rewrites or deletes them)` });
    else notes.push({ op: "noop", table, reason: `the table's variants change (every document matches one of the new ones${narrowed.length ? `; narrowed: ${narrowed.join(", ")}` : ""})` });
  }

  // File references (files.ts `collectFiles`) are counted with the document's type as each write commits. A type change
  // that reads other references in the same bytes would leave those counts wrong: a file released while a document
  // points at it, or never released. Checked whatever else is refused: a flag may lift that (`e2eeAllow`, below).
  const refsMayDiffer = Object.keys(doc.fields).filter((k) => {
    const [pf, f] = [countedDoc && Object.hasOwn(countedDoc.fields, k) ? countedDoc.fields[k]! : undefined, doc.fields[k]!];
    return pf !== undefined && fileRefsMayDiffer(pf.shape, f.shape);
  });
  if (countedAs && countedDoc && refsMayDiffer.length && have.hasData) {
    const names = refsMayDiffer.join(", ");
    const pick = (d: ObjectShape): ObjectShape => ({ kind: "object", fields: Object.fromEntries(refsMayDiffer.map((k) => [k, d.fields[k]!])) });
    const [was, now] = [pick(countedDoc), pick(doc)];
    const refs = (shape: ObjectShape, fields: Record<string, unknown>) => collectFiles(shape, fields).sort().join("\n");
    const n = overBound(driver, table) ? undefined : countStored(driver, table, countedAs, have, (fields) => refs(was, fields) !== refs(now, fields), refsMayDiffer);
    if (n !== 0 && replica) rebuild ??= `the file references of ${names} may read differently with the new type (replica: refilled by a resync)`;
    else if (n === undefined) refuse.push({ op: "refuse", table, field: refsMayDiffer[0]!, reason: `the file references of ${names} may read differently with the new type and the table has more than ${VARIANT_CHECK_MAX_ROWS} documents, too many to check while deploying (add a new field for the v.file() values instead)` });
    else if (n) refuse.push({ op: "refuse", table, field: refsMayDiffer[0]!, reason: `${n} document(s) hold text in ${names} that is a v.file() reference with one of the two types and not with the other, so the files' reference counts would be wrong (add a new field for the v.file() values, or rewrite those documents first)` });
  }

  if (e2eeAllow && refuse.length) {
    const kept: MigrationStep[] = [];
    for (const r of refuse) {
      const flag = r.op === "refuse" && r.e2ee ? E2EE_RELAXED_BY[r.e2ee] : null;
      if (r.op === "refuse" && r.e2ee && flag && e2eeAllow[flag]) {
        notes.push({ op: "noop", table, ...(r.field !== undefined ? { field: r.field } : {}), e2ee: r.e2ee, reason: `allowed by --allow-e2ee-${flag}: ${r.reason}` });
      } else kept.push(r);
    }
    refuse.length = 0;
    refuse.push(...kept);
  }
  if (refuse.length) return refuse;
  if (rebuild) {
    // An emptied replica forgets how far its source got: the next delivery finds the gap and asks for a resync.
    const resync = projection ? forgetTargetSql(driver, table) : replica && have.hasData ? [REPLICA_STATE_DDL, `DELETE FROM "${REPLICA_STATE_TABLE}" WHERE ${t.replica ? sourceFamilySql(t.replica.source) : `"source" = ${lit(source)}`}`] : [];
    // (One for imported documents stays so: an import may be under way.)
    const fine = have.storage.perMs !== undefined && !t.replicated;
    // (So does one with ids that are not their row's place: such a row may come back from the archive.)
    const legacy = compact && (have.storage.legacy || !have.storage.compact) && mayComeBack(driver);
    const own = ownOf(table, t, shard, fine || legacy);
    const ddl = fine ? tableDdl(table, t, kinds, fineStorage(own)) : legacy ? tableDdl(table, t, kinds, { ...newStorage(format, own), legacy }) : createTableDdl(table, t, kinds, compact && format, own);
    return [{ op: "rebuildTable", table, reason: rebuild, sql: [...dropTableSql(table, have), ...ddl, ...resync], ...(fine || compact ? { compact: fine ? 4 : format } : {}) }];
  }

  // Indexes: compare each wanted index with what exists (objects by SQL text, key column, stored spec).
  const dropSteps: MigrationStep[] = [];
  const createSteps: MigrationStep[] = [];
  // An index takes the form of the table's others. The first one of a table without any is of the format of new tables (storage.ts `v4`).
  const { own, ...full } = have.storage;
  // (A shard that does not know its name yet keeps what the table says.)
  const now = own && ownOf(table, t, shard ?? `${t.shard?.name}:${own.value}`, have.storage.legacy);
  let stays = now !== undefined && now.field === own!.field && now.value === own!.value;
  // To drop a key's column rewrites the table, once for each index. Too much for the start of a large one, which stays as it is: what it
  // stores is right for the rows it has, and it takes no row with another key (`misplaced`) until the operator's upgrade.
  // (Only for the indexes that stay: the column of another is dropped in any case, and the one that says what is left out takes no bytes.)
  const kept = (i: IndexSpec) => have.columns.has(keyColumn(i, have.storage) ?? "") && (!prev || same(prev.indexes.find((p) => p.name === i.name)?.fields, i.fields));
  if (own && !stays && dbIndexesOf(t).some((i) => leftOut(i, have.storage) && kept(i)) && rowsUpTo(driver, table, COMPACT_MAX_ROWS + 1) > COMPACT_MAX_ROWS) {
    if (!fits(table, t, have.storage)) return [{ op: "refuse", table, reason: `the table would have more than ${MAX_COLUMNS} columns, SQLite's limit in a Durable Object, and it has more than ${COMPACT_MAX_ROWS} documents, too many to make its index keys again while deploying (remove an index or a field)` }];
    stays = true;
    notes.push({ op: "noop", table, field: own.field, reason: `its index keys leave out ${own.field}, and it has more than ${COMPACT_MAX_ROWS} documents, too many to put it back while deploying: a row with another value than this shard's key is still refused` });
  }
  const storage = own && stays ? have.storage : { ...full, v4: full.v4 && (format === 4 || own !== undefined || full.perMs !== undefined || [...have.columns.keys()].some((c) => indexOfKeyColumn(c) !== undefined)) };
  if (own && !stays) notes.push({ op: "keepShardKey", table, field: own.field, reason: "its rows may hold another shard key from now on, so every index led by it stores it again", sql: [`ALTER TABLE ${q(table)} DROP COLUMN ${q(ownColumn(own))}`] });
  const wanted = ownedObjects(table, t, kinds, layout, storage);
  const wantedNames = new Set(wanted.map((w) => w.index.name));
  const prevSpecs = new Map<string, IndexSpec>((prev ? [...dbIndexesOf(prev), ...prev.indexes.filter((i) => i.kind !== "db")] : []).map((i) => [i.name, i]));
  const existingByIndex = new Map<string, OwnedObject[]>();
  for (const o of have.objects.values()) {
    const idx = ownerIndex(table, o.name);
    existingByIndex.set(idx, [...(existingByIndex.get(idx) ?? []), o]);
  }
  const keyColumns = new Map([...have.columns.keys()].flatMap((column) => {
    const index = indexOfKeyColumn(column);
    return index === undefined ? [] : [[index, column] as const];
  }));

  const dropIndexSql = (index: string): string[] => {
    const objs = existingByIndex.get(index) ?? [];
    const order = { trigger: 0, index: 1, table: 2 } as const;
    const sql = [...objs].sort((a, b) => order[a.type] - order[b.type]).map((o) => `DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
    const column = keyColumns.get(index);
    if (column !== undefined) sql.push(`ALTER TABLE ${q(table)} DROP COLUMN ${q(column)}`);
    return sql;
  };

  for (const { index, objects } of wanted) {
    const existing = existingByIndex.get(index.name) ?? [];
    const objectsSame =
      existing.length === objects.length && objects.every((o) => existing.some((e) => e.name === o.name && norm(e.sql) === norm(o.sql)));
    // (An index whose key this storage keeps in no column has its order from `_rowid`: storage.ts. There is nothing to fill.)
    const column = index.kind === "db" ? keyColumn(index, storage) : undefined;
    const keyOk = column === undefined || have.columns.has(column);
    const kindOf = index.kind === "db" ? undefined : kinds.get(index.kind);
    const ident = (x: IndexSpec | undefined) => (x && kindOf?.identity ? kindOf.identity(x) : x);
    const specSame = index.name === "by_creation_time" || (prev !== undefined && same(ident(prevSpecs.get(index.name)), ident(index)));
    // `.e2ee()`: an index that starts or stops reading an encrypted field covers other documents (in clear only, or
    // all): an aggregate is recounted, an external index re-sent (its backfill deletes what encrypted documents left
    // remotely), though neither its spec nor its objects change.
    const prevSpec = prevSpecs.get(index.name);
    const coverageSame = index.kind === "db" || !prevSpec || readsEncrypted(prev?.e2ee, prevSpec) === readsEncrypted(t.e2ee, index);
    if (objectsSame && keyOk && specSame && coverageSame) continue;
    const drop = dropIndexSql(index.name);
    if (drop.length) dropSteps.push({ op: "dropIndex", table, index: index.name, sql: drop });
    const kind = index.kind === "db" ? undefined : kinds.get(index.kind);
    const staged = have.hasData && (index.kind === "db" ? column !== undefined : index.kind === AGGREGATE_KIND || kind?.backfill !== undefined);
    const sql = [
      ...(column === undefined ? [] : [`ALTER TABLE ${q(table)} ADD COLUMN ${q(column)} BLOB`]),
      ...objects.map((o) => o.sql),
    ];
    createSteps.push({ op: "createIndex", table, index: index.name, kind: index.kind, staged, sql });
  }
  for (const idx of new Set([...existingByIndex.keys(), ...keyColumns.keys()])) {
    if (!wantedNames.has(idx)) dropSteps.push({ op: "dropIndex", table, index: idx, sql: dropIndexSql(idx) });
  }
  // A table converted to compact storage has both (`convertTable`): without the index, ids from before the conversion are
  // not found. Only a conversion saved halfway leaves the column alone (docs/design/partial-writes.md §5, #493).
  if (have.storage.compact && !have.storage.legacy && have.columns.has("_legacy")) {
    notes.push({ op: "createLegacyIndex", table, sql: [legacyIdIndexSql(table, have.storage.alt)] });
  }
  // Drops first (a column cannot be dropped while indexed), then columns, then creates. Of the columns too, so that a table at SQLite's
  // limit has at no moment more than before or after.
  const columns = [...columnSteps, ...notes];
  const drops = (s: MigrationStep) => s.op === "dropColumn" || s.op === "keepShardKey";
  return [...dropSteps, ...columns.filter(drops), ...columns.filter((s) => !drops(s)), ...createSteps];
}

// ------------------------------------------------------------------------------------------------ apply

/**
 * Applies a plan in one (nestable) transaction and records the manifest. Throws MigrationRefused. `build`: also builds these
 * indexes in that transaction (`smallIndexes`); the others stay staged, as every one does without it.
 */
export function applyMigration(driver: SqlDriver, plan: MigrationPlan, next: SchemaManifest, build?: { kinds: ReadonlyMap<string, IndexKind>; indexes: readonly IndexBuild[] }): MigrationReport {
  if (!plan.ok) {
    const reasons = plan.steps.filter((s): s is Extract<MigrationStep, { op: "refuse" }> => s.op === "refuse").map((s) => `${s.table}: ${s.reason}`);
    throw new EmberError("MigrationRefused", `Schema migration refused:\n  ${reasons.join("\n  ")}`, { steps: plan.steps });
  }
  driver.transaction(() => {
    for (const s of SYSTEM_DDL) driver.exec(s);
    // An upgrade copies the table as it was: it starts again.
    const changed = new Set(plan.steps.flatMap((step) => ("sql" in step && step.sql.length ? [step.table] : [])));
    if (changed.size && hasUpgrades(driver)) for (const table of changed) stopUpgrade(driver, table, true, true);
    for (const step of plan.steps) {
      if (step.op === "dropIndex" || step.op === "rebuildTable" || step.op === "createIndex" || step.op === "dropTable") {
        if (step.op === "rebuildTable" || step.op === "dropTable") driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ?`, step.table);
        else driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, step.table, step.index);
      }
      const sql = "sql" in step ? step.sql : [];
      // A `db` index is staged once its column is there and before its SQLite index is: were the transaction saved halfway (#493), one that
      // is there and not filled says so, and one that is not there has left a column, by which the next migration drops both.
      const stagedAt = step.op !== "createIndex" || !step.staged ? -1 : step.kind === "db" ? sql.length - 1 : sql.length;
      for (let i = 0; i <= sql.length; i++) {
        if (i === stagedAt && step.op === "createIndex") {
          const until = Number(rows(driver, `SELECT coalesce(max("_rowid"), 0) AS m FROM ${q(step.table)}`)[0]!.m);
          driver.exec(
            `INSERT INTO "_ember_indexes" ("tbl", "name", "kind", "cursor", "until") VALUES (?, ?, ?, ?, ?)`,
            step.table,
            step.index,
            step.kind,
            BACKFILL_START,
            until,
          );
        }
        if (i < sql.length) driver.exec(sql[i]!);
      }
    }
    // Before the new manifest is written: were only a part of this transaction ever saved (#493), the next boot would still
    // find the old one, drop these indexes and make them again. The version before this one would take them for its own, though their keys
    // are of other fields (#1029): so they stay staged until the manifest is there, and it fills them again.
    const built = build ? build.indexes.filter((x) => buildIndex(driver, next, build.kinds, x)) : [];
    const put = (key: string, value: string) =>
      driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, key, value);
    // Written only when it changes: most schemas never drop a table.
    const from = plannedFrom.get(plan) ?? { stored: readStoredManifest(driver, true), dropped: readDroppedTables(driver) };
    const [was, dropped] = [JSON.stringify(from.dropped), JSON.stringify(droppedTables(from, next))];
    put("manifest", JSON.stringify(next));
    put("version", next.version);
    if (dropped !== was) put(DROPPED_TABLES_META, dropped);
    // Tables of format 3 and 4: older runtimes must refuse the shard (storage.ts), from the same transaction that creates them.
    // Asked of the tables, not of the plan: one that a transaction saved halfway left has no marker yet (#493).
    const needs = rows(driver, `SELECT name, sql FROM sqlite_master WHERE type = 'table'`).flatMap((r) => (Object.hasOwn(next.tables, String(r.name)) && typeof r.sql === "string" ? (markerOfSql(r.sql) ?? []) : []));
    const marker = Math.max(0, ...needs.map(Number));
    if (marker > Number(readStorageMarker(driver) ?? 0)) put("storage", String(marker));
    for (const { table, index } of built) driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index);
  });
  return { changed: true, fromVersion: plan.fromVersion, toVersion: next.version, steps: plan.steps, staged: stagedIndexes(driver) };
}

export function stagedIndexes(driver: SqlDriver): Array<{ table: string; index: string; kind: string }> {
  let staged: SqlRow[];
  try {
    staged = rows(driver, `SELECT "tbl", "name", "kind" FROM "_ember_indexes" ORDER BY "tbl", "name"`);
  } catch (e) {
    if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return [];
    throw e;
  }
  return staged.map((r) => ({
    table: String(r.tbl),
    index: String(r.name),
    kind: String(r.kind),
  }));
}

// ------------------------------------------------------------------------------------------------ backfill

export type BackfillProgress = {
  /** No staged index is left. */
  done: boolean;
  table?: string;
  index?: string;
  /** Rows processed in this step. */
  processed: number;
  /** This index finished (is now queryable). */
  indexReady?: boolean;
  /** Classic tables converted to compact storage once the last backfill finished (engine.backfillStep). */
  compacted?: string[];
};

/** The document paths an aggregate reads: its group fields and the fields it sums and takes min/max of. */
const aggregateFields = (spec: AggregateSpec): string[] => [...spec.fields, ...spec.config.sum, ...spec.config.min, ...spec.config.max];

/**
 * The cursor a staged backfill starts at: the window is `(cursor, until]`, and a compact row can sit at `_rowid` 0 (an
 * `insert(table, doc, { id })` with a zero-timestamp id, which an engine with a large `maxIdAgeMs` accepts), so the
 * window starts below it. Classic rowids start at 1 and µs rowids are never negative.
 */
export const BACKFILL_START = -1;

/**
 * Backfills up to `limit` rows of the first staged index, in one transaction: the index's work for the batch and
 * the cursor move commit together, so a step that fails (or a crash) leaves the cursor where it was and the next
 * step redoes the whole batch. `storageOf`: the storage of a table, from a caller that knows it (else one read a step).
 */
export function backfillStep(driver: SqlDriver, m: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, limit = 500, storageOf?: (table: string) => TableStorage): BackfillProgress {
  return driver.transaction(() => {
    const job = rows(driver, `SELECT "tbl", "name", "kind", "cursor", "until" FROM "_ember_indexes" ORDER BY "tbl", "name" LIMIT 1`)[0];
    if (!job) return { done: true, processed: 0 };
    const table = String(job.tbl);
    const index = String(job.name);
    const t = m.tables[table];
    const finish = () => driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index);
    if (!t) {
      finish();
      // A deploy that brings the table back makes every index again, except this one, which it knows by its objects alone: left
      // half filled, it would list only some documents. Staged only after a turn saved halfway (partial-writes.md §5): a
      // table gets it with its first row.
      if (index === CREATION_INDEX.name) driver.exec(`DROP INDEX IF EXISTS ${q(`${table}__${index}`)}`);
      return { done: !anyStaged(driver), table, index, processed: 0, indexReady: true };
    }
    const r = fillIndex(driver, t, kinds, job, limit, storageOf);
    return { done: r.indexReady && !anyStaged(driver), ...r };
  });
}

const anyStaged = (driver: SqlDriver): boolean => rows(driver, `SELECT 1 AS x FROM "_ember_indexes" LIMIT 1`).length > 0;

/**
 * The index's work for the next `limit` rows of a staged index (`job`, its `_ember_indexes` row), and the cursor's move. In a transaction.
 * `stays`: the row of an index that is full is the caller's to delete.
 */
function fillIndex(driver: SqlDriver, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>, job: SqlRow, limit: number, storageOf = (name: string) => readStorage((sql, ...p) => rows(driver, sql, ...p), name), stays = false) {
  const table = String(job.tbl);
  const index = String(job.name);
  const cursor = Number(job.cursor);
  const until = Number(job.until);
  const spec = t.indexes.find((i) => i.name === index);
  const isDb = String(job.kind) === "db";
  const key = isDb ? storedKeys(t, storageOf(table)).find((k) => k.name === index) : undefined;
  if (isDb && !key) {
    // Nothing to fill: the schema has no such index, or it is read as the primary key. A migration saved halfway and then rolled back staged it.
    driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index);
    return { table, index, processed: 0, indexReady: true };
  }
  let processed: number;
  let end: number;
  if (isDb || spec?.kind === AGGREGATE_KIND) {
    // One read of the batch's rows (the index's own fields only, not whole documents): its size and last rowid are
    // the step's boundary.
    const fields = key ? key.fields : aggregateFields(spec as AggregateSpec);
    // An aggregate reading an encrypted field also reads `_e2ee` (to leave encrypted documents out, below).
    const clearOnly = !isDb && readsEncrypted(t.e2ee, spec!);
    const { layout, select } = projectLayout(tableLayout(table, t), clearOnly ? [...fields, "_e2ee"] : fields);
    const batch = rows(
      driver,
      `SELECT "_rowid", ${key?.sparse ? `${q(key.column)} IS NOT NULL AS "_had", ` : ""}${select} FROM ${q(table)} WHERE "_rowid" > ? AND "_rowid" <= ? ORDER BY "_rowid" LIMIT ?`,
      cursor,
      until,
      limit,
    );
    processed = batch.length;
    end = processed ? Number(batch[processed - 1]!._rowid) : until;
    if (key) {
      // One UPDATE per row: on DO SQLite an `UPDATE … FROM (VALUES …)` bills three rows read per row (one here). A
      // sparse index skips the rows missing a field: their key stays NULL (the column was added empty), or is one that a
      // migration of other fields left when it was saved halfway, and goes.
      for (const row of batch) {
        const bytes = storedKeyOf(key, decodeRow(layout, row));
        if (bytes || row._had === 1) driver.exec(`UPDATE ${q(table)} SET ${q(key.column)} = ? WHERE "_rowid" = ?`, bytes, row._rowid as number);
      }
    } else if (processed > 0) {
      // Live writes skip rows in (cursor, until]; the batch's documents are added here once, one write per group.
      const agg = new AggregateMaintainer((sql, ...p) => driver.exec(sql, ...p).rows, table, t.document);
      let docs = batch.map((row) => decodeRow(layout, row));
      // `.e2ee()`: an aggregate reading an encrypted field counts documents in clear only.
      if (clearOnly) docs = docs.filter((d) => !isEncryptedDoc(d));
      agg.addAll(spec as AggregateSpec, docs);
    }
  } else {
    // A kind's own backfill statement reads the window itself: only its boundary here.
    const boundary = rows(
      driver,
      `SELECT max("_rowid") AS m, count(*) AS n FROM (SELECT "_rowid" FROM ${q(table)} WHERE "_rowid" > ? AND "_rowid" <= ? ORDER BY "_rowid" LIMIT ?)`,
      cursor,
      until,
      limit,
    )[0]!;
    processed = Number(boundary.n);
    end = boundary.m === null ? until : Number(boundary.m);
    if (processed > 0 && spec) {
      const sql = kinds.get(spec.kind)?.backfill?.(tableLayout(table, t), spec);
      if (sql) driver.exec(sql, cursor, end);
    }
  }
  const ready = end >= until || processed < limit;
  if (ready) stays || driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index);
  else driver.exec(`UPDATE "_ember_indexes" SET "cursor" = ? WHERE "tbl" = ? AND "name" = ?`, end, table, index);
  return { table, index, processed, indexReady: ready };
}

/** How much a migration may index in its own transaction: rows and stored bytes, over all its indexes together. */
export type IndexBuildBudget = { rows: number; bytes: number };

/** What an index costs whatever its rows (its statements), in rows of the budget. */
const INDEX_COST = 5;
/**
 * A plain index's `IndexKind.buildWeight`. Its key is stored in the row and in the index, and its fields may be most of the row:
 * how long they are is not known without reading them, so each byte counts twice.
 */
const DB_BUILD_WEIGHT = { rows: 1, bytes: 2 };
/** Rows whose sizes are read to see what fits, in budgets: a table past it is taken as large. */
const LOOK = 10;

/**
 * The indexes that `plan` stages and that fit the budget (#503): the migration builds them itself, whole, the smallest first,
 * so that the request that wakes a shard finds them ready. The others stay staged. Reads only, of the tables as they are
 * before the plan. An external index has no `buildWeight`, and never is among them: its backfill only fills the outbox.
 *
 * The budget is what bounds the wake. A row counts with all its stored bytes, because setting an index key writes the whole
 * row again, times what the kind says a byte costs it (`IndexKind.buildWeight`). SQLite knows a value's size without reading
 * it. A table is read up to one row more than fits, and all of them together up to `LOOK` budgets.
 */
export function smallIndexes(driver: SqlDriver, plan: MigrationPlan, next: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, budget: IndexBuildBudget): IndexBuild[] {
  const have = plannedFrom.get(plan)?.tables;
  if (!plan.ok || !have) return [];
  let look = budget.rows * LOOK;
  const sizes = new Map<string, { rows: number; bytes: number } | null>();
  const sizeOf = (table: string) => {
    let size = sizes.get(table);
    if (size === undefined) {
      const limit = Math.min(budget.rows, look) + 1;
      const values = [...have.get(table)!.columns.keys()].filter((c) => c !== "_rowid" && c !== "_id" && c !== "_creationTime").map(q);
      // One sum for each column: DO SQLite bounds an expression's depth. Sizes inside, or the subquery would read the values.
      const [sums, inner] = [values.map((_, i) => `, sum("s${i}") AS "s${i}"`).join(""), values.map((c, i) => `octet_length(${c}) AS "s${i}"`).join(", ") || "1"];
      const r = rows(driver, `SELECT count(*) AS n${sums} FROM (SELECT ${inner} FROM ${q(table)} LIMIT ?)`, limit)[0]!;
      const n = Number(r.n);
      look -= n;
      size = n < limit ? { rows: n, bytes: values.reduce((a, _, i) => a + Number(r[`s${i}`] ?? 0), 0) } : null;
      sizes.set(table, size);
    }
    return size;
  };
  const small = plan.steps.flatMap((step) => {
    if (step.op !== "createIndex" || !step.staged) return [];
    const { table, index } = step;
    const spec = next.tables[table]?.indexes.find((i) => i.name === index);
    const kind = spec && kinds.get(spec.kind);
    const weight = spec && (spec.kind === "db" ? DB_BUILD_WEIGHT : spec.kind === AGGREGATE_KIND ? aggregateBuildWeight(spec as AggregateSpec) : kind?.buildWeight?.(spec));
    const size = weight ? sizeOf(table) : null;
    return size ? [{ table, index, rows: size.rows * weight!.rows + INDEX_COST, bytes: size.bytes * weight!.bytes }] : [];
  });
  const share = (x: { rows: number; bytes: number }) => x.rows / budget.rows + x.bytes / budget.bytes;
  const left = { ...budget };
  return small
    .sort((a, b) => share(a) - share(b))
    .filter((x) => {
      // Not `>`: a kind's weight that is no number fits nothing.
      if (!(x.rows <= left.rows && x.bytes <= left.bytes)) return false;
      left.rows -= x.rows;
      left.bytes -= x.bytes;
      return true;
    })
    .map(({ table, index }) => ({ table, index }));
}

/** An index that a migration builds itself. */
export type IndexBuild = { table: string; index: string };

/** One of `smallIndexes`, just staged; true: it is full, and still staged. One whose build fails stays so: its backfill says why, and the shard does not refuse all work for it. */
function buildIndex(driver: SqlDriver, m: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, { table, index }: IndexBuild): boolean {
  const staged = () => rows(driver, `SELECT "tbl", "name", "kind", "cursor", "until" FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index)[0];
  try {
    driver.transaction(() => fillIndex(driver, m.tables[table]!, kinds, staged()!, Number.MAX_SAFE_INTEGER, undefined, true));
    return true;
  } catch (e) {
    // Unless SQLite ended the whole transaction (a full database), which takes the index's own row with it.
    if (!staged()) throw e;
    return false;
  }
}

// ------------------------------------------------------------------------------------------------ compact storage

export type CompactReport = {
  /** Tables converted from classic to compact storage in this call. */
  converted: string[];
  /** Tables left classic, and why. */
  skipped: Array<{ table: string; reason: string }>;
  /** Some table could be converted by a later call (an index backfill was running). */
  pending: boolean;
};

/** Classic tables above this many rows stay classic (one conversion is one transaction). */
export const COMPACT_MAX_ROWS = 100_000;

const SAFE = Number.MAX_SAFE_INTEGER;

/**
 * The table's row count, counting at most `limit` rows: a table far over a bound is not scanned whole (on DO SQLite
 * every row a `count(*)` visits is billed as read, on every boot that tries the conversion).
 */
export function rowsUpTo(driver: SqlDriver, table: string, limit: number): number {
  return Number(rows(driver, `SELECT count(*) AS n FROM (SELECT 1 FROM ${q(table)} LIMIT ?)`, limit)[0]!.n);
}

/**
 * Converts the manifest's classic tables to compact storage (ddl.ts), each in the same transaction: rows keep their
 * ids and documents, `_rowid` becomes `_creationTime` in µs (two documents created in the same µs: the later one
 * moves 1 µs, its index keys with it), the old rows are marked `_legacy` for `<table>__by_id`, and every index is
 * rebuilt (aggregates are kept: they do not depend on rowids). Tables with a backfill in progress wait.
 */
export function compactTables(driver: SqlDriver, m: SchemaManifest, kinds: ReadonlyMap<string, IndexKind>, maxRows = COMPACT_MAX_ROWS): CompactReport {
  const report: CompactReport = { converted: [], skipped: [], pending: false };
  // Most shards have no classic table left: one read says so, not one for each table.
  const isClassic = (r: SqlRow) => Object.hasOwn(m.tables, String(r.name)) && !m.tables[String(r.name)]!.replicated && !storageOfSql(String(r.sql ?? ""), false).compact;
  if (!rows(driver, `SELECT name, sql FROM sqlite_master WHERE type = 'table'`).some(isClassic)) return report;
  const cur = introspect(driver);
  const staged = new Set(stagedIndexes(driver).map((x) => x.table));
  const pinned = classicTables(driver);
  for (const [table, t] of Object.entries(m.tables)) {
    const have = cur.tables.get(table);
    // `.replicated()` tables stay classic (planMigration).
    if (!have || have.storage.compact || t.replicated) continue;
    if (pinned.has(table)) {
      // Foreign ids (an import) do not carry a `_rowid`, and the conversion may move `_creationTime` by 1 µs.
      report.skipped.push({ table, reason: "pinned to classic storage (imported ids)" });
      continue;
    }
    if (staged.has(table)) {
      report.skipped.push({ table, reason: "an index backfill is in progress" });
      report.pending = true;
      continue;
    }
    const n = rowsUpTo(driver, table, maxRows + 1);
    if (n > maxRows) {
      report.skipped.push({ table, reason: `more than ${maxRows} rows` });
      continue;
    }
    // One transaction (a savepoint inside an outer one) per table: a failing conversion leaves the others done.
    try {
      const why = driver.transaction(() => convertTable(driver, table, t, have, kinds, n > 0));
      if (why) report.skipped.push({ table, reason: why });
      else report.converted.push(table);
    } catch (e) {
      // Not retried on every boot: the next schema change tries again (engine.migrate).
      report.skipped.push({ table, reason: `conversion failed: ${(e as Error).message}` });
    }
  }
  return report;
}

/** The new copies a storage conversion of `table` builds next to it (`convertTable`, `toClassic`): full before the old table goes. */
export const conversionTables = (table: string): [compact: string, classic: string] => [`${table}__compacting`, `${table}__declassing`];

function convertTable(driver: SqlDriver, table: string, t: TableManifest, have: IntrospectedTable, kinds: ReadonlyMap<string, IndexKind>, hasData: boolean): string | undefined {
  const layout = tableLayout(table, t);
  const [tmp] = conversionTables(table);
  driver.exec(`DROP TABLE IF EXISTS ${q(tmp)}`);
  // Converted tables are compact format 2: the conversion is the format-2 path as it was (the key column is copied).
  // (All its rows may be in the archive, and come back with the ids that they had in classic storage.)
  const legacy = hasData || mayComeBack(driver);
  driver.exec(createTableSql(tmp, layout, t, { ...newStorage(2), legacy }));
  const cols = (rows(driver, `SELECT name FROM pragma_table_xinfo(?)`, tmp) as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== "_rowid" && c !== "_legacy");
  const extra = [...have.columns.keys()].filter((c) => c !== "_rowid" && !cols.includes(c));
  if (cols.some((c) => !have.columns.has(c)) || extra.length) {
    driver.exec(`DROP TABLE ${q(tmp)}`);
    return `columns differ from the schema (${extra.join(", ") || "missing columns"})`;
  }
  if (hasData) {
    const at = rowidSql({}, `"_creationTime"`);
    const dup = Number(rows(driver, `SELECT count(*) - count(DISTINCT ${at}) AS d FROM ${q(table)}`)[0]!.d);
    if (dup > 0) spreadCreationTimes(driver, table, t, layout);
    const list = cols.map(q).join(", ");
    driver.exec(`INSERT INTO ${q(tmp)} ("_rowid", "_legacy", ${list}) SELECT ${at}, 1, ${list} FROM ${q(table)}`);
  }
  const keep = new Set(t.indexes.filter((i) => i.kind === AGGREGATE_KIND).map((i) => i.name));
  const order = { trigger: 0, index: 1, table: 2 } as const;
  for (const o of [...have.objects.values()].sort((a, b) => order[a.type] - order[b.type])) {
    if (keep.has(ownerIndex(table, o.name)) || o.name === tmp) continue;
    driver.exec(`DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
  }
  driver.exec(`DROP TABLE ${q(table)}`);
  driver.exec(`ALTER TABLE ${q(tmp)} RENAME TO ${q(table)}`);
  for (const { index, objects } of ownedObjects(table, t, kinds, layout, { compact: true, legacy, v3: false, v4: false })) {
    if (keep.has(index.name)) continue;
    for (const o of objects) driver.exec(o.sql);
    // Rowid-keyed objects (FTS5 external content) are refilled; kinds without local objects keep their state.
    const fill = index.kind === "db" || !objects.length ? undefined : kinds.get(index.kind)?.backfill?.(layout, index);
    if (fill && hasData) driver.exec(fill, -SAFE, SAFE);
  }
  if (legacy) driver.exec(legacyIdIndexSql(table));
  return undefined;
}

/**
 * Converts a compact table back to classic storage (an `_id` index and a `by_creation_time` index; ids that do not
 * carry the rowid can then live in it) and pins it there. Rows keep their `_rowid`, ids and documents; owned
 * objects are rebuilt whole, which ends a backfill of theirs (aggregates are kept, and go on with theirs). No-op for a table that is classic already. One transaction.
 */
export function toClassic(driver: SqlDriver, table: string, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>): boolean {
  return driver.transaction(() => {
    pinClassic(driver, [table]);
    stopUpgrade(driver, table, false);
    const have = introspect(driver).tables.get(table);
    if (!have || !have.storage.compact) return false;
    if (!fits(table, t, CLASSIC_STORAGE)) throw new EmberError("ValidationError", `Table ${table} cannot take imported documents: ${NO_ROOM} (remove an index or a field)`);
    const layout = tableLayout(table, t);
    const [, tmp] = conversionTables(table);
    driver.exec(`DROP TABLE IF EXISTS ${q(tmp)}`);
    driver.exec(createTableSql(tmp, layout, t, CLASSIC_STORAGE));
    const cols = (rows(driver, `SELECT name FROM pragma_table_xinfo(?)`, tmp) as Array<{ name: string }>).map((c) => c.name);
    const shared = cols.filter((c) => have.columns.has(c));
    if (have.hasData && !have.storage.v3) driver.exec(`INSERT INTO ${q(tmp)} (${shared.map(q).join(", ")}) SELECT ${shared.map(q).join(", ")} FROM ${q(table)}`);
    if (have.hasData && have.storage.v3) copyCompletingKeys(driver, table, tmp, shared, t, have);
    const keep = new Set(t.indexes.filter((i) => i.kind === AGGREGATE_KIND).map((i) => i.name));
    const order = { trigger: 0, index: 1, table: 2 } as const;
    for (const o of [...have.objects.values()].sort((a, b) => order[a.type] - order[b.type])) {
      if (keep.has(ownerIndex(table, o.name)) || o.name === tmp) continue;
      driver.exec(`DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
    }
    driver.exec(`DROP INDEX IF EXISTS ${q(legacyIdIndex(table, have.storage.alt))}`);
    driver.exec(`DROP TABLE ${q(table)}`);
    driver.exec(`ALTER TABLE ${q(tmp)} RENAME TO ${q(table)}`);
    for (const { index, objects } of ownedObjects(table, t, kinds, layout, CLASSIC_STORAGE)) {
      if (keep.has(index.name)) continue;
      for (const o of objects) driver.exec(o.sql);
      const fill = index.kind === "db" || !objects.length ? undefined : kinds.get(index.kind)?.backfill?.(layout, index);
      if (!fill) continue;
      if (have.hasData) driver.exec(fill, -SAFE, SAFE);
      // Every row is in it now. A backfill still under way would add the rest once more, and until then the triggers
      // would leave out what is written to those rows.
      driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index.name);
    }
    return true;
  });
}

/** Rows per statement of `copyCompletingKeys`: two bound parameters each (DO SQLite allows 100). */
export const CREATION_KEY_CHUNK = 45;

/**
 * `toClassic` of a compact table of format 3 or 4: copies its rows to `tmp` with what the format does not store: the `by_creation_time` key,
 * computed from `_creationTime` and `_id`, and in format 4 the same two at the end of every other key, after the bytes that are
 * stored (never computed again from the document: a string with half a surrogate pair does not read back as it was written). In `_rowid` order, CREATION_KEY_CHUNK rows per INSERT,
 * each row written once (with its key) and only one chunk of `_rowid`s held at a time. Inside the caller's transaction.
 */
function copyCompletingKeys(driver: SqlDriver, table: string, tmp: string, shared: readonly string[], t: TableManifest, have: IntrospectedTable): void {
  const fields = indexFields(t, "by_creation_time")!;
  // By index, the parts of its whole key: the shard key that the format leaves out, the stored bytes, the creation time and the id.
  const tied = (have.storage.v4 ? t.indexes : []).flatMap((i) => {
    if (i.kind !== "db") return [];
    const [own, column] = [leftOut(i, have.storage), keyColumn(i, have.storage)];
    if (column !== undefined && !have.columns.has(column)) return [];
    return [{ index: i, sql: `CAST(${[...(own ? [ownKeySql(own)] : []), ...(column === undefined ? [] : [`s.${q(column)}`]), `v."column2"`].join(" || ")} AS BLOB)` }];
  });
  const first = `SELECT "_rowid", "_id", "_creationTime" FROM ${q(table)} ORDER BY "_rowid" LIMIT ${CREATION_KEY_CHUNK}`;
  const next = `SELECT "_rowid", "_id", "_creationTime" FROM ${q(table)} WHERE "_rowid" > ? ORDER BY "_rowid" LIMIT ${CREATION_KEY_CHUNK}`;
  const into = `INSERT INTO ${q(tmp)} (${[...shared, ...[CREATION_INDEX, ...tied.map((k) => k.index)].map((i) => keyColumn(i, CLASSIC_STORAGE)!)].map(q).join(", ")}) SELECT ${[...shared.map((c) => `s.${q(c)}`), `v."column2"`, ...tied.map((k) => k.sql)].join(", ")}`;
  let last: number | undefined;
  for (;;) {
    const batch = last === undefined ? rows(driver, first) : rows(driver, next, last);
    if (!batch.length) return;
    const params: SqlValue[] = [];
    for (const r of batch) params.push(Number(r._rowid), docKey({ _id: String(r._id), _creationTime: Number(r._creationTime) }, fields));
    const values = batch.map(() => "(?, ?)").join(", ");
    driver.exec(`${into} FROM (VALUES ${values}) AS v JOIN ${q(table)} AS s ON s."_rowid" = v."column1"`, ...params);
    if (batch.length < CREATION_KEY_CHUNK) return;
    last = Number(batch[batch.length - 1]!._rowid);
  }
}

/** Makes `_creationTime` unique at µs resolution, in key order: a document sharing its µs moves to the next free one. */
function spreadCreationTimes(driver: SqlDriver, table: string, t: TableManifest, layout: Layout): void {
  const keys = storedKeys(t, CLASSIC_STORAGE);
  let prev = -SAFE;
  // Only the creation times in key order; a whole document is read only when it has to move.
  for (const r of rows(driver, `SELECT "_rowid", "_creationTime" FROM ${q(table)} ORDER BY ${q(keyColumn(CREATION_INDEX, CLASSIC_STORAGE)!)}`)) {
    const ct = Number(r._creationTime);
    let us = Math.round(ct * 1000);
    if (us <= prev) us = prev + 1;
    prev = us;
    if (us === Math.round(ct * 1000)) continue;
    const row = rows(driver, `SELECT * FROM ${q(table)} WHERE "_rowid" = ?`, Number(r._rowid))[0]!;
    const doc = { ...decodeRow(layout, row), _creationTime: us / 1000 };
    const sets: Array<[string, SqlValue]> = [["_creationTime", us / 1000], ...keys.map((k): [string, SqlValue] => [k.column, storedKeyOf(k, doc)])];
    for (let i = 0; i < sets.length; i += 90) {
      const part = sets.slice(i, i + 90);
      driver.exec(`UPDATE ${q(table)} SET ${part.map(([c]) => `${q(c)} = ?`).join(", ")} WHERE "_rowid" = ?`, ...part.map(([, x]) => x), Number(row._rowid));
    }
  }
}

export { createTableSql };
