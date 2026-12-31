// Replica tables (contracts.md "Cross-shard replication"): read-only copies, in a shard, of rows owned by another
// Durable Object (the source: the Auth DO for `auth:*`, later `global:main` for `.replicated()` tables). The source
// keeps an outbox written in the same transaction as its own write and delivers it, in order per target shard, to the
// internal mutation `_ember:replicaApply` (`replicaApplyFunction`). The applier is the only writer of these tables: any
// other write is refused (`ReadOnlyTable`), so user code reads them like any table (`ctx.db.query("auth:member")`,
// indexes, reactivity: applied rows are ordinary `RowChange`s) and never drifts from the source.
//
// Each replica document keeps the source's id in the field `id` (indexed `by_source_id`); `_id` is a local Ember id of
// that shard, stable while the row exists there (updates and resyncs keep it), and `_creationTime` is when the row first
// reached the shard. `.replicated()` tables (PLAN §22 L5) are the other kind: an app table whose source is `global:main`,
// copied with the same `_id` and `_creationTime` (the applier inserts them as they are; these tables use classic
// storage, whose `_id` index takes any id), so `v.id("fxRates")` stored in a tenant row resolves in every shard. Exactly-once effect: the shard keeps, per source, the highest outbox `seq` applied
// (`_ember_replicas`); a batch at or below it is skipped, and a batch whose `prev` (the last seq the source delivered to
// this shard) is above it reveals a gap (data lost here, e.g. a restore): the shard asks for a resync.

import { toJSONValue, v, type FieldShape, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { CREATION_INDEX } from "./ddl.ts";
import type { SqlDriver } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { TABLE_SEP } from "./components.ts";
import { convexTableNumber, mergeForeignIds, type ForeignIds } from "./foreignIds.ts";
import { internalMutationGeneric } from "./functions.ts";
import { decodeRow, tableLayout } from "./layout.ts";
import { canonicalJson, manifestHash, type GenericShards, type GenericTables, type SchemaDefinition, type SchemaManifest, type TableManifest } from "./schema.ts";
import { sha256Hex } from "./sha256.ts";
import { CLASSIC_STORAGE, isCompactSql, keyColumn } from "./storage.ts";
import type { IndexSpec } from "./types.ts";

/** Field types a replica carries (Better Auth's, with dates as ms since epoch). */
export type ReplicaFieldType = "string" | "number" | "boolean" | "date" | "json" | "string[]" | "number[]" | { enum: string[] };

export interface ReplicaFieldSpec {
  name: string;
  type: ReplicaFieldType;
  optional: boolean;
}

/** A replica table as the source describes it (JSON: the CLI embeds it in the Worker entry). */
export interface ReplicaTableSpec {
  /** Table name in every shard, also what app code queries: `auth:member`. */
  name: string;
  /** Who writes it (`"auth"`): the key of the shard's high-water mark. */
  source: string;
  /**
   * The kind of the shards the source fills (`"org"`). Every shard has the table, so `ctx.auth.user()` tells by it a
   * copy that never comes from one not here yet. Not in the manifest: it changes no schema version.
   */
  shardKind?: string | undefined;
  /** Type of the source id (`id` field). */
  idType: "string" | "number";
  /** Replicated fields (never the source's hidden ones), without `id`. */
  fields: ReplicaFieldSpec[];
  /** Extra db indexes (`by_source_id` on `id` is always there). */
  indexes?: Array<{ name: string; fields: string[] }>;
}

/** The index on the source id every replica table has. */
export const REPLICA_ID_INDEX = "by_source_id";
/** Per-source state of a shard: the highest seq applied, and the resync in progress. */
export const REPLICA_STATE_TABLE = "_ember_replicas";
export const REPLICA_STATE_DDL = `CREATE TABLE IF NOT EXISTS "${REPLICA_STATE_TABLE}" ("source" TEXT PRIMARY KEY, "seq" INTEGER NOT NULL, "at" REAL NOT NULL, "snapshot" TEXT) STRICT`;
/**
 * Source ids a resync has written so far (the end of the resync deletes the rows it did not see). `sid` keeps the id's
 * own type (ANY): a numeric id compares with the replica's numeric column (5 = 5.0), never as text ('5.0' != '5').
 */
export const REPLICA_SEEN_TABLE = "_ember_replicas_seen";
export const REPLICA_SEEN_DDL = `CREATE TABLE IF NOT EXISTS "${REPLICA_SEEN_TABLE}" ("source" TEXT NOT NULL, "tbl" TEXT NOT NULL, "sid" ANY NOT NULL, PRIMARY KEY ("source", "tbl", "sid")) STRICT`;

const TABLE_NAME = /^[a-z][A-Za-z0-9_]*:[A-Za-z][A-Za-z0-9_]*$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

function shapeOf(t: ReplicaFieldType): Shape {
  if (typeof t === "object") {
    const members = t.enum.map((value): Shape => ({ kind: "literal", value }));
    return members.length === 1 ? members[0]! : members.length ? { kind: "union", members } : { kind: "string" };
  }
  switch (t) {
    case "string":
      return { kind: "string" };
    case "number":
    case "date":
      return { kind: "number" };
    case "boolean":
      return { kind: "boolean" };
    case "string[]":
      return { kind: "array", item: { kind: "string" } };
    case "number[]":
      return { kind: "array", item: { kind: "number" } };
    default:
      return { kind: "any" };
  }
}

/** The manifest entry of a replica table (document shape, indexes, `replica`). */
export function replicaTableManifest(spec: ReplicaTableSpec): TableManifest {
  if (!TABLE_NAME.test(spec.name)) throw new Error(`Replica table ${JSON.stringify(spec.name)}: use <source>:<table> ([a-z][A-Za-z0-9_]*:[A-Za-z][A-Za-z0-9_]*)`);
  checkSourceName(spec.source, `Replica table ${spec.name}`);
  const fields: Record<string, FieldShape> = { id: { shape: { kind: spec.idType === "number" ? "number" : "string" }, optional: false } };
  for (const f of spec.fields) {
    if (!FIELD_NAME.test(f.name) || f.name === "id") throw new Error(`Replica table ${spec.name}: invalid field name ${JSON.stringify(f.name)}`);
    fields[f.name] = { shape: shapeOf(f.type), optional: f.optional };
  }
  const document: ObjectShape = { kind: "object", fields };
  const indexes: IndexSpec[] = [{ kind: "db", name: REPLICA_ID_INDEX, fields: ["id"] }];
  for (const i of spec.indexes ?? []) {
    if (i.name === REPLICA_ID_INDEX || indexes.some((x) => x.name === i.name)) throw new Error(`Replica table ${spec.name}: duplicate index ${i.name}`);
    for (const f of i.fields) if (!(f in fields)) throw new Error(`Replica table ${spec.name}: index ${i.name} uses unknown field ${f}`);
    indexes.push({ kind: "db", name: i.name, fields: [...i.fields] });
  }
  // The table name is also the id prefix: `auth:member_01J...` (a colon never appears in an app prefix).
  return { idPrefix: spec.name, document, indexes, replica: { source: spec.source } };
}

/**
 * The schema with the replica tables added to its manifest (every shard gets them; only the sources' targets fill
 * them). Without specs, the schema itself (same manifest, same hash).
 */
export function withReplicas<S extends SchemaDefinition<GenericTables, GenericShards>>(schema: S, specs: readonly ReplicaTableSpec[] | undefined): S {
  if (!specs?.length) return schema;
  const tables: Record<string, TableManifest> = {};
  for (const spec of specs) {
    if (tables[spec.name] || schema.manifest.tables[spec.name]) throw new Error(`Replica table ${spec.name} is declared twice (or collides with a table)`);
    tables[spec.name] = replicaTableManifest(spec);
  }
  const replicaKinds = Object.fromEntries(specs.flatMap((s) => (s.shardKind === undefined ? [] : [[s.name, s.shardKind]])));
  return Object.assign(withTables(schema, tables), { replicaKinds });
}

/** @internal The schema with these tables added to its manifest. Without any, the schema itself. */
export function withTables<S extends SchemaDefinition<GenericTables, GenericShards>>(schema: S, added: Record<string, TableManifest>): S {
  if (!Object.keys(added).length) return schema;
  const base = schema.manifest;
  const tables: Record<string, TableManifest> = { ...base.tables, ...added };
  const { hash: _h, version: _v, ...rest } = base;
  const body: Omit<SchemaManifest, "hash" | "version"> = { ...rest, tables };
  const hash = manifestHash(body);
  const manifest: SchemaManifest = Object.freeze({ version: hash, hash, ...body });
  const out = Object.create(Object.getPrototypeOf(schema) as object) as S;
  Object.assign(out, schema, { manifest });
  return out;
}

/** The largest number of Auth shards (D-c15): Auth shard k > 0 sends replicas as `auth:<k>` (#217 c5b2). */
export const MAX_AUTH_SHARDS = 64;
const FAMILY_SUFFIX = /^(?:[1-9]|[1-5][0-9]|6[0-3])$/;
/**
 * Whether a delivery from `actual` feeds a replica table declaring `declared` (#217 c5b2, D-95): the source itself, or
 * for `auth` one of its family `auth:<k>`, k a canonical integer from 1 to 63 (one per Auth shard k > 0, D-c15); no
 * other source has a family. The applier's state stays per actual source. `.replicated()` tables (`global:main`) are
 * matched exactly, elsewhere.
 */
export function sourceMatches(declared: string, actual: string): boolean {
  return actual === declared || (declared === "auth" && actual.startsWith("auth:") && FAMILY_SUFFIX.test(actual.slice(5)));
}

/** A replica table's declared source: a plain name, the one rule the manifest and `sourceFamilySql` check. */
const SOURCE_NAME = /^[a-z][A-Za-z0-9_]*$/;
function checkSourceName(source: string, what: string): void {
  if (!SOURCE_NAME.test(source)) throw new Error(`${what}: invalid source ${JSON.stringify(source)} ([a-z][A-Za-z0-9_]*)`);
}

/** Auth shard k's replication source name: `auth` for shard 0, `auth:<k>` for 0 < k < `MAX_AUTH_SHARDS`; throws outside. */
export function authReplicaSource(k: number): string {
  if (!Number.isInteger(k) || k < 0 || k >= MAX_AUTH_SHARDS) throw new Error(`Auth shard ${k} is outside 0..${MAX_AUTH_SHARDS - 1}: it has no replication source name (D-c15)`);
  return k === 0 ? "auth" : `auth:${k}`;
}

/**
 * SQL true for the sources `sourceMatches(declared, ·)` accepts. Text, not bound parameters: the migration plan that
 * uses it is a list of SQL statements (`MigrationStep.sql`), run and shown as text. So `declared` is checked here, a
 * plain name or a throw: no quote, and no GLOB metacharacter (`*`, `?`, `[`) to widen the pattern.
 */
export function sourceFamilySql(declared: string): string {
  checkSourceName(declared, "sourceFamilySql");
  if (declared !== "auth") return `("source" = '${declared}')`;
  return `("source" = '${declared}' OR "source" GLOB '${declared}:[1-9]' OR "source" GLOB '${declared}:[1-5][0-9]' OR "source" GLOB '${declared}:6[0-3]')`;
}

/** Replica tables of `source`'s family in a manifest (and, for `global:main`, its `.replicated()` tables). */
export function replicaTablesOf(m: Pick<SchemaManifest, "tables">, source?: string): string[] {
  return Object.entries(m.tables)
    .filter(([, t]) => (t.replica && (source === undefined || sourceMatches(t.replica.source, source))) || (t.replicated && source === REPLICATED_SOURCE))
    .map(([name]) => name);
}

// ------------------------------------------------------------------------------------------------ .replicated()

/** The shard that owns (and alone writes) every `.replicated()` table; also its source name in `_ember_replicas`. */
export const REPLICATED_SOURCE = "global:main";

/** The kind of a shard name (`org:acme` → `org`). */
export const shardKindOf = (shard: string): string => {
  const i = shard.indexOf(":");
  return i < 0 ? shard : shard.slice(0, i);
};

/** Whether shards of `kind` receive table `t` (`.replicated({ to })`; the source's own kind never does). */
export function receivesReplicated(t: Pick<TableManifest, "replicated">, kind: string): boolean {
  return !!t.replicated && kind !== "global" && (!t.replicated.to || t.replicated.to.includes(kind));
}

/** `.replicated()` tables of a manifest; with `kind`, only those shards of that kind receive. */
export function replicatedTablesOf(m: Pick<SchemaManifest, "tables">, kind?: string): string[] {
  return Object.entries(m.tables)
    .filter(([, t]) => t.replicated && (kind === undefined || receivesReplicated(t, kind)))
    .map(([name]) => name);
}

/** Shard kinds that receive at least one `.replicated()` table (`"*"`: some table goes to every kind). */
export function replicatedKinds(m: Pick<SchemaManifest, "tables" | "shards">): Set<string> {
  const out = new Set<string>();
  for (const t of Object.values(m.tables)) {
    if (!t.replicated) continue;
    for (const k of t.replicated.to ?? ["*"]) out.add(k);
  }
  return out;
}

/** Whether shards of `kind` receive any `.replicated()` table. */
export function kindReceivesReplicated(m: Pick<SchemaManifest, "tables">, kind: string): boolean {
  return kind !== "global" && Object.values(m.tables).some((t) => receivesReplicated(t, kind));
}

/**
 * Hash of the `.replicated()` tables (shape, indexes, targets). When it changes (a deploy), the source resyncs every
 * target: a replica rebuilt by its migration must not wait for the next write to be filled again.
 */
export function replicatedVersion(m: Pick<SchemaManifest, "tables">): string {
  const tables = Object.fromEntries(Object.entries(m.tables).filter(([, t]) => t.replicated));
  return sha256Hex(canonicalJson(toJSONValue(tables)));
}

/** A set group of `.replicated()` tables (docs/design/replicated-snapshots.md D-r5). */
export interface ReplicatedGroup {
  /** The group's tables' manifests, hashed (`replicatedVersion` restricted to them). */
  g: string;
  /** Kinds that receive exactly these tables; `"*"` stands for every kind no `to` names. */
  kinds: string[];
  tables: string[];
}

/**
 * The set groups of a manifest (D-r5): every kind a `to` names, plus `"*"` for the kinds no `to` names (they receive
 * the tables without `to`). Kinds whose tables are the same share a group; a kind that receives nothing has none.
 */
export function replicatedGroups(m: Pick<SchemaManifest, "tables">): ReplicatedGroup[] {
  const all = replicatedTablesOf(m);
  const kinds = new Set<string>();
  for (const t of all) for (const k of m.tables[t]!.replicated?.to ?? []) kinds.add(k);
  const byTables = new Map<string, ReplicatedGroup>();
  for (const kind of [...[...kinds].sort(), "*"]) {
    const tables = all.filter((t) => {
      const to = m.tables[t]!.replicated?.to;
      return kind === "*" ? !to : !to || to.includes(kind);
    });
    if (!tables.length) continue;
    const id = tables.join("\0");
    const known = byTables.get(id);
    if (known) known.kinds.push(kind);
    else byTables.set(id, { g: replicatedVersion({ tables: Object.fromEntries(tables.map((t) => [t, m.tables[t]!])) }), kinds: [kind], tables });
  }
  return [...byTables.values()];
}

/** The group shards of `kind` receive (null: none, or `global`, the source). */
export function replicatedGroupOf(m: Pick<SchemaManifest, "tables">, kind: string): ReplicatedGroup | null {
  if (kind === REPLICATED_SOURCE.split(":")[0]) return null;
  const groups = replicatedGroups(m);
  // A kind named in a `to` has its own group; any other receives the tables without `to` (the "*" group), if any.
  return groups.find((x) => x.kinds.includes(kind)) ?? groups.find((x) => x.kinds.includes("*")) ?? null;
}

/** `head.json`, `snap/<g>/<gen>-<nonce>/<boot>/<seq>-<n>/<i>`, `delta/<g>/<gen>-<nonce>/<boot>/<from>-<to>`, `failed/<kind>/<hash>`. */
const LINEAGE_KEY = "[0-9a-f]{64}/\\d+-[0-9a-f]{32}/[0-9a-f]{16}";
const REPLICA_KEY = new RegExp(`^rep/v1/(?:head\\.json|(?:snap/${LINEAGE_KEY}/\\d+-\\d+/\\d+|delta/${LINEAGE_KEY}/\\d+-\\d+)\\.ndjson\\.gz|failed/[^/]+/[0-9a-f]{64}\\.json)$`);

/**
 * Whether the pull layout writes objects under such a key (the runtime's `replicated-publish.ts` and `pull-failures.ts`, whose tests ask this
 * of every key they write). `ember destroy` deletes a bucket's objects only when this is true of all of them (#375): a new kind of object goes
 * here too, or its bucket is kept.
 */
export const isReplicaKey = (key: string): boolean => REPLICA_KEY.test(key);

/** Every row of the `.replicated()` tables shards of `kind` receive, as a resync sends them (oldest first). */
export function replicatedSnapshot(exec: (sql: string, ...params: Array<string | number | null>) => Array<Record<string, unknown>>, m: Pick<SchemaManifest, "tables">, kind: string): ReplicaSnapshotRow[] {
  const out: ReplicaSnapshotRow[] = [];
  for (const table of replicatedTablesOf(m, kind)) {
    const layout = tableLayout(table, m.tables[table]!);
    const ddl = exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, table)[0]?.sql;
    if (typeof ddl !== "string") continue;
    // Creation order from an index, not a sort: compact storage's rowid is the creation time (µs); a classic table
    // walks its by_creation_time key ([_creationTime, _id]). Data columns only (no `_k_*` index BLOBs).
    const order = isCompactSql(ddl) ? `"_rowid"` : `"${keyColumn(CREATION_INDEX, CLASSIC_STORAGE)}", "_rowid"`;
    const cols = layout.dataColumns.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
    for (const row of exec(`SELECT ${cols} FROM "${table.replaceAll('"', '""')}" ORDER BY ${order}`)) {
      const doc = decodeRow(layout, row as never) as Record<string, unknown>;
      out.push({ table, id: String(doc._id), doc });
    }
  }
  return out;
}

/** How far a shard's copy of a replicated (or replica) table is (`ctx.db.replicaStatus(table)`). */
export type ReplicaStatus = {
  /**
   * `source`: this shard writes the table (`global:main`); `off`: shards of this kind do not receive it
   * (`.replicated({ to })`); `pending`: nothing arrived yet (a new shard waiting for its first copy: reads see an empty
   * table); `syncing`: a full copy is arriving (reads may see part of it); `ready`: deltas apply as they come.
   */
  state: "source" | "off" | "pending" | "syncing" | "ready";
  /** The source's last change applied here (its outbox seq; 0 before any). */
  seq: number;
  /** When this shard last applied something from the source (ms), null before that. */
  updatedAt: number | null;
};

/**
 * @internal Reads `_ember_replicas` for `source` (no row: pending); a replica table's source with its family (#217
 * c5b2): the one row its shard has (an org shard hears from one Auth shard), else the latest.
 */
export function readReplicaStatus(exec: (sql: string, ...params: Array<string | number | null>) => Array<Record<string, unknown>>, source: string): ReplicaStatus {
  // One row per source the shard hears from: a handful.
  const rows = missingTableIsEmpty(() => exec(`SELECT "source", "seq", "at", "snapshot" FROM "${REPLICA_STATE_TABLE}"`));
  const r = rows?.filter((x) => (source === REPLICATED_SOURCE ? x.source === source : sourceMatches(source, String(x.source)))).reduce<Record<string, unknown> | undefined>((a, b) => (a && Number(a.at) >= Number(b.at) ? a : b), undefined);
  if (!r) return { state: "pending", seq: 0, updatedAt: null };
  return { state: r.snapshot !== null && r.snapshot !== undefined ? "syncing" : "ready", seq: Number(r.seq), updatedAt: Number(r.at) };
}

/**
 * @internal This shard no longer knows what its copies hold (it accepted a half-saved transaction, #493): every source's
 * mark goes, so a copy reads as `pending` and the next delivery finds a gap and asks for a full one. The rows stay.
 * `but`: a source whose marks stay, its pull row's too (a restored shard's `global:main`, which has its own way to catch up).
 */
export function forgetReplicas(driver: Pick<SqlDriver, "exec">, but = ""): void {
  for (const t of [REPLICA_STATE_TABLE, REPLICA_SEEN_TABLE]) missingTableIsEmpty(() => driver.exec(`DELETE FROM "${t}" WHERE "source" NOT IN (?, ?)`, but, pullSourceOf(but)).rows);
}

/**
 * `read()`, or null when the table it reads does not exist (yet): one statement instead of a sqlite_master probe or
 * a `CREATE TABLE IF NOT EXISTS` first. SQLite fails such a statement when preparing it, which leaves the enclosing
 * transaction as it was.
 */
function missingTableIsEmpty<R>(read: () => R[]): R[] | null {
  try {
    return read();
  } catch (e) {
    if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return null;
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ apply

/** One change of one row, as the source's outbox holds it. `doc`: the replicated fields (absent = null/undefined). */
export type ReplicaRow = { seq: number; table: string; id: string | number; op: "upsert" | "delete"; doc?: Record<string, unknown> };
/** One row of a resync (the row as the source holds it now). */
export type ReplicaSnapshotRow = { table: string; id: string | number; doc: Record<string, unknown> };

/** A lineage of `global:main`'s published log (docs/design/replicated-snapshots.md D-r2): `[gen, nonce]`. */
export type ReplicaLineage = [number, string];

/**
 * A target's pull of `.replicated()` tables (docs/design/replicated-snapshots.md §6.3–§6.4), applied in one transaction:
 * a switch (`snapshot`, the existing single-page resync) and then the deltas past it, or the deltas past the mark alone.
 */
export type ReplicaPull = {
  /** The lineage and the set group of what is applied (the head's `tl`, the group's `g`). */
  tl: ReplicaLineage;
  g: string;
  /** Every row of the group at `seq`. Dropped when the target already holds this lineage and group at or past `seq` (M3). */
  snapshot?: { seq: number; rows: ReplicaSnapshotRow[] };
  /** Where `rows` chain from: the snapshot's seq, or the mark the pull read. */
  prev: number;
  /** Coalesced deltas (`coalesceReplicaRows`): one op per row, with its own seq, ascending. */
  rows: ReplicaRow[];
};

export type ReplicaApplyArgs =
  /** Deltas in seq order. `prev`: the last seq the source delivered to this shard before these (0 = none). */
  | { source: string; prev: number; rows: ReplicaRow[] }
  /**
   * A page of a resync (`id` names it). `first` clears what an interrupted one left; `end` (with `cut`, the source's
   * last seq when it read the rows) deletes the rows no page carried and sets the high-water mark to `cut`. `at` orders
   * the resyncs of a source (#597): each one's is above the one before it (`resyncAtKey`).
   */
  | { source: string; snapshot: { id: string; at?: number; first?: boolean; rows: ReplicaSnapshotRow[]; end?: { cut: number } } }
  /** A pull (runtime only, never sent by RPC): re-validated against the mark and the pull row inside the transaction. */
  | { source: string; pull: ReplicaPull };

/**
 * `stale`: nothing applied. A pull whose plan no longer fits what the target holds (another lineage or group now), or a page
 * of a resync older than the last one that began here, whose `at` it answers (#597).
 */
export type ReplicaApplyResult = { seq: number; applied: number; skipped: number; resync?: true; stale?: true; at?: number };

/**
 * The `_ember_meta` key of the `at` of the last resync of `source` that began here (#597). A source gives up on a resync
 * that gets no answer and sends another; the first may still run here, and would bring back rows deleted since. Not a row
 * of `_ember_replicas`, where it could be taken for a source; and what clears a source's mark there (a rebuilt table,
 * `forgetReplicas`) leaves it, since every later resync is above it anyway. An older runtime never reads the key.
 */
export const resyncAtKey = (source: string): string => `replica_resync:${source}`;

/**
 * The pull row's source key (`global:main#pull`): its `snapshot` column holds `{ tl, g, at }` as JSON, written in the
 * same transaction as the mark. `readReplicaStatus` reads the source's own row (with `auth`'s family), never this one, so
 * `replicaStatus` is unchanged.
 */
export const pullSourceOf = (source: string): string => `${source}#pull`;

/** What a target holds of a pulled source: the lineage and group of its copy and its mark, or null (load a snapshot). */
export function readReplicaPull(exec: RawExec, source: string): { tl: ReplicaLineage; g: string; seq: number } | null {
  const rows = missingTableIsEmpty(() => exec(`SELECT "source", "seq", "snapshot" FROM "${REPLICA_STATE_TABLE}" WHERE "source" IN (?, ?)`, source, pullSourceOf(source)));
  const mark = rows?.find((r) => r.source === source);
  const pull = rows?.find((r) => r.source !== source);
  // A resync in progress (push's paged one) or no mark: nothing usable is held.
  if (!mark || (mark.snapshot !== null && mark.snapshot !== undefined) || typeof pull?.snapshot !== "string") return null;
  const p = JSON.parse(pull.snapshot) as { tl?: unknown; g?: unknown };
  if (!Array.isArray(p.tl) || typeof p.g !== "string") return null;
  return { tl: p.tl as ReplicaLineage, g: p.g, seq: Number(mark.seq) };
}

/**
 * Coalesced catch-up (note D-r10): the rows after `after`, keeping the last op per `(table, id)` with its own seq,
 * ascending. A row changed 50 times while the shard was idle is written once.
 */
export function coalesceReplicaRows(rows: Iterable<ReplicaRow>, after: number): ReplicaRow[] {
  const last = new Map<string, ReplicaRow>();
  for (const r of rows) {
    if (r.seq <= after) continue;
    const k = `${r.table}\0${idKey(r.id)}`;
    last.delete(k);
    last.set(k, r);
  }
  return [...last.values()].sort((a, b) => a.seq - b.seq);
}

/** The internal SQL of the applier (system tables only). */
type RawExec = (sql: string, ...params: Array<string | number | null>) => Array<Record<string, unknown>>;
type ReplicaDb = {
  get(id: string): Record<string, unknown> | null;
  insert(t: string, d: Record<string, unknown>): string;
  replace(id: string, d: Record<string, unknown>): void;
  delete(id: string): void;
  normalizeId(t: string, id: string): string | null;
  query(t: string): { withIndex(i: string, f: (q: { eq(f: string, x: unknown): unknown }) => unknown): { first(): { _id: string } | null } };
};

/** The applier functions `registerApplier` was given (registered functions are frozen: no flag on them). */
const APPLIERS = new WeakSet<object>();

/** @internal The engine gives the applier (and only it) a writer that may write replica tables, plus `ctx[REPLICA_SQL]`. */
export const isReplicaApplier = (fn: unknown): boolean => typeof fn === "object" && fn !== null && APPLIERS.has(fn);
/** @internal */
export function registerApplier<F extends object>(fn: F): F {
  APPLIERS.add(fn);
  return fn;
}
/**
 * Of them, the ones whose call holds a whole group of rows (#809): no counters for their own writes. The applier of named projections is
 * none: a page over the app's limits is refused, and its bucket's status says so (docs/design/projections.md).
 */
const GROUP_APPLIERS = new WeakSet<object>();
/** @internal */
export const isGroupApplier = (fn: object): boolean => GROUP_APPLIERS.has(fn);
/** @internal */
export const REPLICA_SQL = Symbol("ember.replicaSql");
/** @internal With it: `(fn) => T`, a part of the applier's transaction that is undone alone when it throws. */
export const REPLICA_PART = Symbol("ember.replicaPart");
/** @internal With it: the shard's map of foreign table numbers as this transaction sees it; given one, that is the map from now on. */
export const REPLICA_FOREIGN = Symbol("ember.replicaForeign");
/** @internal Flushes what the triggers of the rows written so far put in their transaction states (txn.ts), as the end of the call does. */
export const REPLICA_FLUSH = Symbol("ember.replicaFlush");
/** Rows after which the applier does: the size of the resync page that push sends in a call of its own (`pageSize`, runtime replicated.ts). */
const FLUSH_ROWS = 200;
/** @internal The applier's insert that keeps the source's `_id` and `_creationTime` (`.replicated()` tables). */
export const REPLICA_INSERT = Symbol("ember.replicaInsert");

function cleanDoc(m: TableManifest, id: string | number, doc: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { id };
  for (const f of Object.keys(m.document.fields)) {
    if (f === "id") continue;
    const x = doc?.[f];
    if (x !== undefined && x !== null) out[f] = x;
  }
  return out;
}

/** A replica id as a set key: numbers by value (NaN equal to itself, -0 apart from 0), strings apart from numbers. */
const idKey = (id: unknown): string => (typeof id === "number" ? `n:${Object.is(id, -0) ? "-0" : String(id)}` : `s:${String(id)}`);
/**
 * Recorded on a multi-page resync's first page by this version (`tbl` "" is no table): its pages record escaped ids
 * (below), so its end may remove the absent ones. A resync begun by an older version has no marker and its pages did
 * not record them: its end keeps NULL-id rows, as that version did, instead of deleting rows it carried.
 */
const SEEN_ESCAPED_MARK = "escaped-ids";
/** A numeric id its REAL column cannot hold: stored NULL there, kept in `_json`. */
const escapedId = (id: unknown): boolean => typeof id === "number" && (!Number.isFinite(id) || Object.is(id, -0));

function applyArgs(ctx: Record<string | symbol, unknown>, args: ReplicaApplyArgs, manifest: SchemaManifest): ReplicaApplyResult {
  const db = ctx.db as ReplicaDb;
  const exec = ctx[REPLICA_SQL] as RawExec;
  const source = args.source;
  if (typeof source !== "string" || !source) throw new EmberError("ValidationError", "replicaApply: source is required");
  // The state table exists from the first apply on (or the first rebuild that resets a source): created only then.
  const stateRows = missingTableIsEmpty(() => exec(`SELECT "seq", "snapshot" FROM "${REPLICA_STATE_TABLE}" WHERE "source" = ?`, source));
  let stateTable = stateRows !== null;
  const state = stateRows?.[0];
  const hwm = state ? Number(state.seq) : null;
  const tableOf = (name: string): TableManifest => {
    const t = manifest.tables[name];
    const ok = t && ((t.replica && sourceMatches(t.replica.source, source)) || (t.replicated && source === REPLICATED_SOURCE));
    if (!ok) throw new EmberError("ValidationError", `replicaApply: ${name} is not a replica table of ${source}`);
    return t;
  };
  const insertAs = (ctx.db as Record<symbol, unknown>)[REPLICA_INSERT] as (table: string, id: string, creationTime: number, doc: Record<string, unknown>) => void;
  const find = (table: string, id: string | number) => db.query(table).withIndex(REPLICA_ID_INDEX, (q) => q.eq("id", id)).first();
  /**
   * A row that came with an import to its source keeps its id there, whose table number says nothing here if no import wrote to this shard
   * (a new one). The row says it: the number is that of its table, kept in this transaction with it.
   */
  let foreign: ForeignIds | undefined | null = null;
  const learn = (table: string, sid: string, number: number): void => {
    const map = ctx[REPLICA_FOREIGN] as (next?: ForeignIds) => ForeignIds | undefined;
    if (foreign === null) foreign = map();
    const known = foreign?.convex?.[String(number)];
    if (known === table) return;
    if (known !== undefined) {
      throw new EmberError("ValidationError", `replicaApply: ${sid} is not an id of ${table}: table number ${number} is ${known} in this shard and ${table} in ${source} (imports of two deployments?)`, { number, here: known, source: table });
    }
    foreign = map(mergeForeignIds(foreign, { convex: { [String(number)]: table } }).merged);
  };
  /**
   * A `.replicated()` row's `_id`, checked against the declared table: the applier's scope sees every table (component
   * ones included), and `get`/`replace`/`delete` resolve the table from the id, so a row naming another table's id
   * would reach that table. Refused instead (the whole batch rolls back).
   */
  const ownId = (table: string, id: string | number): string => {
    const sid = String(id);
    const number = convexTableNumber(sid);
    if (number !== undefined && !table.includes(TABLE_SEP)) learn(table, sid, number);
    else if (db.normalizeId(table, sid) === null) throw new EmberError("ValidationError", `replicaApply: ${sid} is not an id of ${table}`);
    return sid;
  };
  // A transaction state filled over all the rows of a large group would be written out on one budget of the app's limits.
  let unflushed = 0;
  const wrote = () => {
    if (++unflushed < FLUSH_ROWS) return;
    unflushed = 0;
    (ctx[REPLICA_FLUSH] as () => void)();
  };
  const upsert = (table: string, id: string | number, doc: Record<string, unknown> | undefined) => {
    write(table, id, doc);
    wrote();
  };
  const write = (table: string, id: string | number, doc: Record<string, unknown> | undefined) => {
    const t = tableOf(table);
    if (t.replicated) {
      // Same `_id` and `_creationTime` as in the source: tenant rows may hold the id (`v.id(table)`).
      const { _id: _i, _creationTime, ...fields } = doc ?? {};
      const sid = ownId(table, id);
      if (db.get(sid)) db.replace(sid, fields);
      else insertAs(table, sid, typeof _creationTime === "number" ? _creationTime : (ctx.now as number), fields);
      return;
    }
    const clean = cleanDoc(t, id, doc);
    const cur = find(table, id);
    if (cur) db.replace(cur._id, clean);
    else db.insert(table, clean);
  };
  const remove = (table: string, id: string | number) => {
    if (tableOf(table).replicated) {
      const sid = ownId(table, id);
      if (!db.get(sid)) return;
      db.delete(sid);
    } else {
      const cur = find(table, id);
      if (!cur) return;
      db.delete(cur._id);
    }
    wrote();
  };
  const setState = (seq: number, snapshot: string | null) => {
    if (!stateTable) {
      exec(REPLICA_STATE_DDL);
      stateTable = true;
    }
    exec(
      `INSERT INTO "${REPLICA_STATE_TABLE}" ("source", "seq", "at", "snapshot") VALUES (?, ?, ?, ?) ON CONFLICT ("source") DO UPDATE SET "seq" = excluded."seq", "at" = excluded."at", "snapshot" = excluded."snapshot"`,
      source, seq, ctx.now as number, snapshot,
    );
  };

  /** A resync page (or the whole resync in one page). */
  const resync = (s: Extract<ReplicaApplyArgs, { snapshot: unknown }>["snapshot"]): ReplicaApplyResult => {
    if (!s || typeof s.id !== "string" || !Array.isArray(s.rows)) throw new EmberError("ValidationError", "replicaApply: snapshot needs { id, rows }");
    // The whole resync in one page (`first` and `end`: a source with at most a page of rows): the page itself says
    // which rows the source has, so nothing is kept in `_ember_replicas_seen` between pages. A multi-page resync
    // records every id it writes, and its end deletes the rows no page carried.
    const single = !!s.first && !!s.end;
    if (!single) {
      exec(REPLICA_SEEN_DDL);
      if (s.first || (state && state.snapshot !== s.id)) exec(`DELETE FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ?`, source);
      if (s.first) exec(`INSERT OR IGNORE INTO "${REPLICA_SEEN_TABLE}" ("source", "tbl", "sid") VALUES (?, '', ?)`, source, SEEN_ESCAPED_MARK);
    } else if (state && state.snapshot !== null && state.snapshot !== undefined) {
      // An earlier resync was interrupted mid-way: its ids are dropped as a new first page would.
      missingTableIsEmpty(() => exec(`DELETE FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ?`, source));
    }
    for (const r of s.rows) {
      upsert(r.table, r.id, r.doc);
      // A number the REAL id column cannot hold (NaN, ±Infinity, -0) is recorded by its `idKey` text instead: SQLite
      // would store NULL for it (refused by NOT NULL, silently, under OR IGNORE), and the end could never tell it apart.
      if (!single) exec(`INSERT OR IGNORE INTO "${REPLICA_SEEN_TABLE}" ("source", "tbl", "sid") VALUES (?, ?, ?)`, source, r.table, escapedId(r.id) ? idKey(r.id) : r.id);
    }
    if (!s.end) {
      // Deltas wait for the end (the source sends nothing else to this shard meanwhile); remember which resync this is.
      setState(hwm ?? 0, s.id);
      return { seq: hwm ?? 0, applied: s.rows.length, skipped: 0 };
    }
    // Rows of this source that no page carried are gone at the source.
    let removed = 0;
    const escapedRecorded = !single && exec(`SELECT 1 FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ? AND "tbl" = '' AND "sid" = ?`, source, SEEN_ESCAPED_MARK).length > 0;
    for (const table of replicaTablesOf(manifest, source)) {
      // `.replicated()` tables: the source id is the `_id`.
      const replicated = !!manifest.tables[table]!.replicated;
      const key = replicated ? `"_id"` : `"id"`;
      const name = `"${table.replaceAll('"', '""')}"`;
      let stale: Array<Record<string, unknown>>;
      if (single) {
        // The ids compare as stored: `_id` as text, a replica's `id` as the value written on upsert above. A number
        // its REAL column cannot hold (NaN, ±Infinity, -0) reads back NULL there and lives in `_json`: the document
        // gives it back. `idKey` keeps NaN equal to itself and -0 apart from 0.
        const carried = new Set<string>();
        for (const r of s.rows) if (r.table === table) carried.add(replicated ? String(r.id) : idKey(r.id));
        stale = exec(`SELECT "_id", ${key} AS "sid" FROM ${name}`).filter((row) => {
          if (replicated) return !carried.has(String(row.sid));
          const sid = row.sid === null ? db.get(String(row._id))?.id : row.sid;
          return !carried.has(idKey(sid));
        });
      } else {
        // NULL ids left to the lookup below (`NULL NOT IN` an empty set is true: they would be listed twice).
        stale = exec(`SELECT "_id" FROM ${name} WHERE ${key} IS NOT NULL AND ${key} NOT IN (SELECT "sid" FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ? AND "tbl" = ?)`, source, table);
        // Rows whose id column is NULL (the escaped numbers above) never match NOT IN: their id is in the document,
        // looked up by its `idKey` (a text key never equals a REAL id, so the query above is unaffected). Only when
        // this resync's pages recorded them (`SEEN_ESCAPED_MARK`).
        if (!replicated && escapedRecorded) {
          for (const row of exec(`SELECT "_id" FROM ${name} WHERE "id" IS NULL`)) {
            const sid = db.get(String(row._id))?.id;
            if (exec(`SELECT 1 FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ? AND "tbl" = ? AND "sid" = ?`, source, table, idKey(sid)).length === 0) stale.push(row);
          }
        }
      }
      for (const row of stale) {
        db.delete(String(row._id));
        removed++;
        wrote();
      }
    }
    if (!single) exec(`DELETE FROM "${REPLICA_SEEN_TABLE}" WHERE "source" = ?`, source);
    const cut = Number(s.end.cut);
    if (!Number.isSafeInteger(cut) || cut < 0) throw new EmberError("ValidationError", "replicaApply: snapshot.end.cut must be a seq");
    setState(cut, null);
    return { seq: cut, applied: s.rows.length + removed, skipped: 0 };
  };

  if ("pull" in args && args.pull !== undefined) {
    const p = args.pull;
    if (!p || !Array.isArray(p.tl) || typeof p.g !== "string" || typeof p.prev !== "number" || !Array.isArray(p.rows)) throw new EmberError("ValidationError", "replicaApply: pull needs { tl, g, prev, rows }");
    const held = readReplicaPull(exec, source);
    const same = !!held && held.tl[0] === p.tl[0] && held.tl[1] === p.tl[1] && held.g === p.g;
    let seq = held?.seq ?? hwm ?? 0;
    let switched = false;
    let applied = 0;
    // The switch, re-validated here (M3, I-r4): a snapshot of the lineage and group this shard holds, at or below its
    // mark, is dropped, and only the deltas past the mark apply. Otherwise one single-page resync: a refused row aborts
    // the whole switch with this transaction (M8).
    if (p.snapshot && !(same && seq >= p.snapshot.seq)) {
      if (!Array.isArray(p.snapshot.rows)) throw new EmberError("ValidationError", "replicaApply: pull.snapshot needs { seq, rows }");
      applied = resync({ id: `pull-${p.tl[0]}-${p.g}-${p.snapshot.seq}`, first: true, rows: p.snapshot.rows, end: { cut: p.snapshot.seq } }).applied;
      seq = p.snapshot.seq;
      switched = true;
    } else if (!same || seq < p.prev) {
      // A stale plan (the copy changed lineage or group, or moved back, since the pull read it): the next check starts over.
      return { seq, applied: 0, skipped: p.rows.length, stale: true };
    }
    let skipped = 0;
    for (const r of p.rows) {
      if (r.seq <= seq) {
        skipped++;
        continue;
      }
      if (r.op === "delete") remove(r.table, r.id);
      else if (r.op === "upsert") upsert(r.table, r.id, r.doc);
      else throw new EmberError("ValidationError", `replicaApply: unknown op ${JSON.stringify(r.op)}`);
      seq = r.seq;
      applied++;
    }
    if (switched || applied > 0) {
      setState(seq, null);
      // The pull row moves with the mark: a target never holds rows of one lineage under the record of another.
      exec(
        `INSERT INTO "${REPLICA_STATE_TABLE}" ("source", "seq", "at", "snapshot") VALUES (?, ?, ?, ?) ON CONFLICT ("source") DO UPDATE SET "seq" = excluded."seq", "at" = excluded."at", "snapshot" = excluded."snapshot"`,
        pullSourceOf(source), seq, ctx.now as number, JSON.stringify({ tl: p.tl, g: p.g, at: ctx.now as number }),
      );
    }
    return { seq, applied, skipped };
  }

  // A push delivery (a delta or a resync page) writes rows no pull record describes: the pull row goes in the same
  // transaction, so the next pull loads a full snapshot instead of continuing from a mark push moved (review A4).
  const dropPull = () => missingTableIsEmpty(() => exec(`DELETE FROM "${REPLICA_STATE_TABLE}" WHERE "source" = ?`, pullSourceOf(source)));

  if ("snapshot" in args && args.snapshot !== undefined) {
    const s = args.snapshot;
    if (typeof s?.at === "number") {
      const last = Number(exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = ?`, resyncAtKey(source))[0]?.value ?? 0);
      // A later page belongs to the resync in progress here, or to one that another has replaced.
      if (s.first ? s.at < last : state?.snapshot !== s.id) return { seq: hwm ?? 0, applied: 0, skipped: s.rows?.length ?? 0, stale: true, at: last };
      if (s.first) exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, resyncAtKey(source), String(s.at));
    }
    dropPull();
    return resync(s);
  }

  const { prev, rows } = args as Extract<ReplicaApplyArgs, { rows: ReplicaRow[] }>;
  if (!Array.isArray(rows) || typeof prev !== "number") throw new EmberError("ValidationError", "replicaApply: deltas need { prev, rows }");
  dropPull();
  // A gap: the source delivered rows here that this shard no longer has (or never had, then lost its state).
  if ((hwm ?? 0) < prev || (state && state.snapshot !== null)) return { seq: hwm ?? 0, applied: 0, skipped: rows.length, resync: true };
  let seq = hwm ?? 0;
  let applied = 0;
  let skipped = 0;
  for (const r of rows) {
    if (r.seq <= seq) {
      skipped++;
      continue;
    }
    if (r.op === "delete") remove(r.table, r.id);
    else if (r.op === "upsert") upsert(r.table, r.id, r.doc);
    else throw new EmberError("ValidationError", `replicaApply: unknown op ${JSON.stringify(r.op)}`);
    seq = r.seq;
    applied++;
  }
  if (applied || !state) setState(seq, null);
  return { seq, applied, skipped };
}

/**
 * `_ember:replicaApply` (the runtime registers it): applies a source's deltas or a page of its resync. Internal: only
 * the Worker's own code (the source's drain, the admin endpoints, `@freecorps/ember-testing`) calls it.
 */
export function replicaApplyFunction(manifest: () => SchemaManifest) {
  const fn = registerApplier(internalMutationGeneric({
    args: { source: v.string(), prev: v.optional(v.number()), rows: v.optional(v.array(v.any())), snapshot: v.optional(v.any()), pull: v.optional(v.any()) },
    handler: (ctx, args) => applyArgs(ctx as unknown as Record<string | symbol, unknown>, args as unknown as ReplicaApplyArgs, manifest()),
  }));
  GROUP_APPLIERS.add(fn);
  return fn;
}

// ------------------------------------------------------------------------------------------------ cost (L5)

/**
 * The cost model of `.replicated()` tables: each write in global:main is one log row there, then one delivery per
 * target shard (batched per target: up to 100 rows per call), and one applied write per target. `ember dev` warns from
 * `REPLICATED_DEV_WRITES_PER_MINUTE` writes in a minute (or that many deliveries × targets), `ember deploy` prints the
 * targets each table has in the catalog.
 */
export const REPLICATED_DEV_WRITES_PER_MINUTE = 30;
export const REPLICATED_DEV_DELIVERIES_PER_MINUTE = 1_000;
/** Above this many target shards, `ember deploy` warns instead of noting. */
export const REPLICATED_MANY_TARGETS = 10_000;

/** Target shards of each `.replicated()` table, from catalog counts per kind (`global` is the source, never a target). */
export function replicatedTargets(m: Pick<SchemaManifest, "tables">, shardsByKind: Record<string, number>): Array<{ table: string; to: string[] | null; targets: number }> {
  return replicatedTablesOf(m).map((table) => {
    const t = m.tables[table]!;
    const targets = Object.entries(shardsByKind).reduce((n, [kind, count]) => n + (receivesReplicated(t, kind) ? count : 0), 0);
    return { table, to: t.replicated?.to ? [...t.replicated.to] : null, targets };
  });
}

/**
 * What `ember deploy` prints about the replicated tables (`warning`: very many targets). `layout` `"pull"` (#220 slice 3,
 * replicated-snapshots.md §11.4 row 7): a write costs one debounced publish to R2, whatever the targets.
 */
export function replicatedDeployNotes(m: Pick<SchemaManifest, "tables">, shardsByKind: Record<string, number>, layout: "push" | "pull" = "push"): Array<{ warning: boolean; text: string }> {
  return replicatedTargets(m, shardsByKind).map(({ table, to, targets }) => {
    const where = to ? `the ${to.map((k) => `"${k}"`).join(", ")} shards` : "every shard";
    if (layout === "pull") {
      return { warning: false, text: `${table} is .replicated() to ${where} (pull layout): each write costs one publish in ${REPLICATED_SOURCE}, whatever the number of target shards (${targets} in the catalog); targets see it within 33 s` };
    }
    const many = targets >= REPLICATED_MANY_TARGETS;
    return {
      warning: many,
      text: `${table} is .replicated() to ${where}: ${targets} target shard${targets === 1 ? "" : "s"} in the catalog, so each write in ${REPLICATED_SOURCE} costs ${targets} deliveries${many ? " (keep its writes rare: batch them, or split the data)" : ""}`,
    };
  });
}

/** `ember dev`: the advice for a replicated table written `writes` times in the last minute, with `targets` targets. */
export function replicatedWriteAdvice(table: string, writes: number, targets: number): string | null {
  const deliveries = writes * Math.max(1, targets);
  if (writes < REPLICATED_DEV_WRITES_PER_MINUTE && deliveries < REPLICATED_DEV_DELIVERIES_PER_MINUTE) return null;
  return (
    `${table} is .replicated(): ${writes} writes in the last minute × ${targets} target shard${targets === 1 ? "" : "s"} here = ${deliveries} deliveries; ` +
    `in production every write costs one delivery per target shard (writes × shards). Replicated tables are for data written rarely (rates, catalogs, announcements): batch the updates, or keep fast-changing data in an ordinary table and read it with an action.`
  );
}
