// Projections (docs/design/projections.md, #249): `defineProjection` keeps one small computed row per source shard where a
// console can list and sort them. This file is the definition: its checks, its manifest and its types. What each side
// keeps is projection-state.ts, and what it decides projection-rules.ts; calls, alarms and reads are the runtime's.

import { hasDefaults, storageShape, toJSONValue, type GenericValidator, type Infer, type JSONValue, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { shapeHasBlobs } from "./blobs.ts";
import { canonicalJson } from "./canonical-json.ts";
import type { DatabaseReader, TableNamesIn } from "./functions.ts";
import { projectionIdOf, projectionTableManifest } from "./projection-target.ts";
import { REPLICATED_SOURCE } from "./replica.ts";
import { topTable } from "./retain.ts";
import type { AnyDataModel, GenericDataModel, SchemaManifest } from "./schema.ts";
import { sha256Hex } from "./sha256.ts";

/** The most projections an app may declare. */
export const PROJECTIONS_MAX = 32;
/** The most rows of a named target. */
export const PROJECTION_MAX_ROWS = 10_000;
/** Bytes of a row's value, as JSON. */
export const PROJECTION_VALUE_BYTES = 2048;
export const PROJECTION_DEBOUNCE_MS = 5_000;
export const PROJECTION_DEBOUNCE_MIN_MS = 1_000;
export const PROJECTION_DEBOUNCE_MAX_MS = 3_600_000;
const ORDER_MAX = 8;

export type ProjectionManifest = {
  name: string;
  /** Names the projection in the shards and in the buckets: 16 hex digits of its name's hash. */
  id: string;
  /** Raised by the app when `map` means something else. */
  version: number;
  /** The kind of the source shards. */
  shard: string;
  from: string[];
  debounceMs: number;
  orderBy: string[];
  /** Digest of what a deploy can see of the definition (`shard`, `from`, `orderBy`, `value`): another one needs a higher `version`. */
  digest: string;
  /** The named target, and the most rows that it takes (docs/design/projections.md §2.1). Not in `digest`: the buckets have the rows either way. */
  to?: "global:main";
  maxRows?: number;
};

/** What `map` gets: the tables of `from`, read-only. No clock: what is due has to come from a row that changes (`.due()`). */
export type ProjectionCtx<DM extends GenericDataModel = AnyDataModel, From extends TableNamesIn<DM> = TableNamesIn<DM>> = { db: DatabaseReader<Pick<DM, From>> };

/** The fields of a value that a list can be ordered by: required, and a string, a number, a boolean or null. */
export type OrderField<T> = { [K in keyof T & string]-?: undefined extends T[K] ? never : [T[K]] extends [string | number | bigint | boolean | null] ? K : never }[keyof T & string];

export type ProjectionOptions<DM extends GenericDataModel, From extends TableNamesIn<DM>, V extends GenericValidator, Order extends string> = {
  /** Every table that `map` reads: a commit to one of them makes the row due. Reading another one throws. */
  from: readonly From[];
  /** The kind of the source shards: `"org"` for `org:<id>`. */
  shard: string;
  /** Raise it when `map` changes what it computes: every shard then sends its row again. */
  version: number;
  /** How long after a shard's first change its row is computed and sent. Default 5,000, at least 1,000. */
  debounceMs?: number;
  /** A `v.object()` of at most 2 KB as JSON. */
  value: V;
  /** Fields of `value` that a list can be ordered by. Each costs a row written when it changes. */
  orderBy?: readonly Order[];
  /**
   * Also keeps the rows in a table of `global:main`, `projection:<name>`, which its queries read like any other, and which nobody
   * writes: `shard`, the fields of `value`, and the indexes `by_shard` and `by_<field>` for each field of `orderBy`. `value` cannot have
   * a `v.file()` then: a file is in its own shard.
   *
   * **The table does not say whether it is complete.** It lacks rows while a new `version` builds, for a moment after a restore, and
   * above `maxRows`; a query cannot tell, `ember index status` can. `complete` of `ctx.directory.projection` does not speak of the
   * table: it is about the rows as the index buckets have them, and those left out here are there.
   */
  to?: "global:main";
  /** With `to`, required: the most rows of the table, up to 10,000. A shard above it is left out and named in the log, and no row gives way. */
  maxRows?: number;
  /** Synchronous, over the shard's committed state. */
  map: (ctx: ProjectionCtx<DM, From>) => Infer<V>;
};

const PROJECTION = Symbol.for("ember.projection");

export interface ProjectionDefinition<Name extends string = string, Value = unknown, Order extends string = string> {
  readonly [PROJECTION]: true;
  readonly name: Name;
  readonly manifest: ProjectionManifest;
  readonly value: ObjectShape;
  readonly map: (ctx: ProjectionCtx) => unknown;
  readonly __type?: { value: Value; order: Order };
}

export type DefineProjection<DM extends GenericDataModel> = <const Name extends string, const From extends TableNamesIn<DM>, V extends GenericValidator, const Order extends OrderField<Infer<V>> = never>(
  name: Name,
  options: ProjectionOptions<DM, From, V, Order>,
) => ProjectionDefinition<Name, Infer<V>, Order>;

export const isProjection = (x: unknown): x is ProjectionDefinition => typeof x === "object" && x !== null && (x as Record<symbol, unknown>)[PROJECTION] === true;

const OPTIONS = new Set(["from", "shard", "version", "debounceMs", "value", "orderBy", "to", "maxRows", "map"]);
const flat = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(flat) : [s]);
const ORDERED = new Set<Shape["kind"]>(["string", "number", "int64", "boolean", "null", "id", "literal"]);
const intIn = (x: unknown, min: number, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= min && x <= max;

/**
 * One small computed row per source shard (a tenant), kept where an action can get it, or list the rows of every tenant in
 * order, without a call to each shard (docs/design/projections.md). It is sent a moment after a change (`debounceMs`), so
 * it is eventual.
 *
 * - **A row is clear data of a tenant, and whoever reads the projection can read every tenant's.** `map` runs without a
 *   caller, and `authorize` of the source's functions says nothing here: the action that reads has to check who calls it.
 * - **A shard whose tables of `from` are all empty has no row**, also when it had one: a deleted tenant is in no list, and
 *   neither is one that never wrote to those tables.
 * - `map` reads the tables of `from` and nothing else: no clock, no randomness, no `env`. Each of them would change without
 *   a change of the row.
 * - While `map` throws, the row stays as it was and the answers count it as `failing`; a shard that never had a row makes
 *   them say `complete: false`.
 *
 * Named in `defineApp({ projections: [...] })`. Untyped here; `_generated/server` exports it with the app's DataModel.
 */
export const defineProjection: DefineProjection<AnyDataModel> = (name, options) => {
  const o = (options ?? {}) as unknown as Record<string, unknown>;
  const fail = (message: string): never => {
    throw new Error(`defineProjection(${JSON.stringify(name)}): ${message}`);
  };
  if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) fail("a name is a letter, then up to 63 letters, digits or _");
  for (const k of Object.keys(o)) if (!OPTIONS.has(k)) fail(`unknown option ${JSON.stringify(k)} (known: ${[...OPTIONS].join(", ")})`);
  const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === "string") && new Set(x).size === x.length;
  if (!strings(o.from) || !o.from.length) return fail("from: the tables that map reads, each once");
  if (typeof o.shard !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(o.shard)) return fail('shard: the kind of the source shards, as "org" for org:<id>');
  if (!intIn(o.version, 1, Number.MAX_SAFE_INTEGER)) return fail("version: an integer from 1, raised when map changes meaning");
  const debounceMs = o.debounceMs ?? PROJECTION_DEBOUNCE_MS;
  if (!intIn(debounceMs, PROJECTION_DEBOUNCE_MIN_MS, PROJECTION_DEBOUNCE_MAX_MS)) return fail(`debounceMs: an integer from ${PROJECTION_DEBOUNCE_MIN_MS} to ${PROJECTION_DEBOUNCE_MAX_MS}`);
  if (typeof o.map !== "function") return fail("map: a function (ctx) => value");
  const value = (o.value as GenericValidator | undefined)?.shape as Shape | undefined;
  if (value?.kind !== "object") return fail("value: a v.object({ ... })");
  if (hasDefaults(value)) return fail("value: .default() is for function arguments (a row has what map returned)");
  if (shapeHasBlobs(value)) return fail("value: no v.blob(): a body is in its own shard, and nobody who reads the row could get it. Give a summary of it");
  const orderBy = o.orderBy ?? [];
  if (!strings(orderBy) || orderBy.length > ORDER_MAX) return fail(`orderBy: up to ${ORDER_MAX} fields of value, each once`);
  for (const f of orderBy) {
    const field = Object.hasOwn(value.fields, f) ? value.fields[f] : undefined;
    if (!field) return fail(`orderBy: value has no field ${JSON.stringify(f)}`);
    if (field.optional) return fail(`orderBy: ${f} is optional, and a row without it would be missing from the list: make it v.nullable`);
    if (!flat(field.shape).every((s) => ORDERED.has(s.kind))) return fail(`orderBy: ${f} has to be a string, a number, a boolean or null`);
  }
  if (o.to !== undefined && o.to !== REPLICATED_SOURCE) return fail(`to: ${JSON.stringify(REPLICATED_SOURCE)}, the only target there is`);
  if ((o.to === undefined) !== (o.maxRows === undefined)) return fail(o.to === undefined ? "maxRows is for a projection with to" : "to needs maxRows: the most rows that the table takes");
  if (o.maxRows !== undefined && !intIn(o.maxRows, 1, PROJECTION_MAX_ROWS)) return fail(`maxRows: an integer from 1 to ${PROJECTION_MAX_ROWS}`);
  const seen = { shard: o.shard, from: [...o.from].sort(), orderBy: [...orderBy].sort(), value: storageShape(value) as unknown as JSONValue };
  const manifest: ProjectionManifest = {
    name,
    id: projectionIdOf(name),
    version: o.version,
    shard: o.shard,
    from: [...o.from],
    debounceMs,
    orderBy: [...orderBy],
    digest: sha256Hex(canonicalJson(toJSONValue(seen))).slice(0, 16),
    ...(o.to === undefined ? {} : { to: REPLICATED_SOURCE, maxRows: o.maxRows as number }),
  };
  if (manifest.to) projectionTableManifest({ manifest, value });
  return Object.freeze({ [PROJECTION]: true as const, name, manifest: Object.freeze(manifest), value, map: o.map as ProjectionDefinition["map"] });
};

/** Checks an app's projections against its schema, and each other. */
export function checkProjections(projections: readonly ProjectionDefinition[], schema: Pick<SchemaManifest, "tables"> & Partial<Pick<SchemaManifest, "shards">>): readonly ProjectionDefinition[] {
  if (projections.length > PROJECTIONS_MAX) throw new Error(`${projections.length} projections: at most ${PROJECTIONS_MAX} in an app`);
  const names = new Set<string>();
  const tables = new Map<string, string>();
  for (const p of projections) {
    if (!isProjection(p)) throw new Error("projections: each one is what defineProjection(name, options) returns");
    if (names.has(p.name)) throw new Error(`Two projections are named ${p.name}`);
    names.add(p.name);
    if (p.manifest.to) {
      const other = tables.get(p.name.toLowerCase());
      if (other) throw new Error(`The projections ${other} and ${p.name} both have a table (to), and their names differ only in case, which a table's name does not tell apart`);
      tables.set(p.name.toLowerCase(), p.name);
    }
    const { shard } = p.manifest;
    const kinds = Object.keys(schema.shards ?? {});
    if (kinds.length && shard !== "global" && !kinds.includes(shard)) throw new Error(`Projection ${p.name}: shard: the schema defines no shards of the kind ${shard} (it has ${kinds.join(", ")})`);
    for (const table of p.manifest.from) {
      const t = Object.hasOwn(schema.tables, table) ? schema.tables[table] : undefined;
      if (!t) throw new Error(`Projection ${p.name}: from: the schema has no table ${table}`);
      if (t.replicated) throw new Error(`Projection ${p.name}: from: ${table} is .replicated(), so one change to it would make every shard send its row`);
      const top = topTable(schema, table);
      const retain = schema.tables[top]!.retain;
      if (retain && !retain.aggregates) throw new Error(`Projection ${p.name}: from: the rows of ${table} leave the shard when they are old (.retain() of ${top}), and map reads only what is in it. Say aggregates: "hot" there if that is what the projection is about`);
      if (t.shard && t.shard.name !== shard) throw new Error(`Projection ${p.name}: from: ${table} is in the shards of ${t.shard.name}, not in those of ${shard}`);
    }
  }
  return projections;
}
