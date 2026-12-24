// Projections (docs/design/projections.md, #249): `defineProjection` keeps one small computed row per source shard where a
// console can list and sort them. This file is the definition: its checks, its manifest and its types. What each side
// keeps is projection-state.ts, and what it decides projection-rules.ts; calls, alarms and reads are the runtime's.

import { hasDefaults, storageShape, toJSONValue, type GenericValidator, type Infer, type JSONValue, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { canonicalJson } from "./canonical-json.ts";
import type { DatabaseReader, TableNamesIn } from "./functions.ts";
import type { AnyDataModel, GenericDataModel, SchemaManifest } from "./schema.ts";
import { sha256Hex } from "./sha256.ts";

/** The most projections an app may declare. */
export const PROJECTIONS_MAX = 32;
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

const OPTIONS = new Set(["from", "shard", "version", "debounceMs", "value", "orderBy", "map"]);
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
 * Named in `defineApp({ projections: [...] })`. Untyped here; `_generated/server` will export it with the app's DataModel, once a deploy announces projections.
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
  const orderBy = o.orderBy ?? [];
  if (!strings(orderBy) || orderBy.length > ORDER_MAX) return fail(`orderBy: up to ${ORDER_MAX} fields of value, each once`);
  for (const f of orderBy) {
    const field = Object.hasOwn(value.fields, f) ? value.fields[f] : undefined;
    if (!field) return fail(`orderBy: value has no field ${JSON.stringify(f)}`);
    if (field.optional) return fail(`orderBy: ${f} is optional, and a row without it would be missing from the list: make it v.nullable`);
    if (!flat(field.shape).every((s) => ORDERED.has(s.kind))) return fail(`orderBy: ${f} has to be a string, a number, a boolean or null`);
  }
  const seen = { shard: o.shard, from: [...o.from].sort(), orderBy: [...orderBy].sort(), value: storageShape(value) as unknown as JSONValue };
  const manifest: ProjectionManifest = {
    name,
    id: sha256Hex(`projection:${name}`).slice(0, 16),
    version: o.version,
    shard: o.shard,
    from: [...o.from],
    debounceMs,
    orderBy: [...orderBy],
    digest: sha256Hex(canonicalJson(toJSONValue(seen))).slice(0, 16),
  };
  return Object.freeze({ [PROJECTION]: true as const, name, manifest: Object.freeze(manifest), value, map: o.map as ProjectionDefinition["map"] });
};

/** Checks an app's projections against its schema, and each other. */
export function checkProjections(projections: readonly ProjectionDefinition[], schema: Pick<SchemaManifest, "tables"> & Partial<Pick<SchemaManifest, "shards">>): readonly ProjectionDefinition[] {
  if (projections.length > PROJECTIONS_MAX) throw new Error(`${projections.length} projections: at most ${PROJECTIONS_MAX} in an app`);
  const names = new Set<string>();
  for (const p of projections) {
    if (!isProjection(p)) throw new Error("projections: each one is what defineProjection(name, options) returns");
    if (names.has(p.name)) throw new Error(`Two projections are named ${p.name}`);
    names.add(p.name);
    const { shard } = p.manifest;
    const kinds = Object.keys(schema.shards ?? {});
    if (kinds.length && shard !== "global" && !kinds.includes(shard)) throw new Error(`Projection ${p.name}: shard: the schema defines no shards of the kind ${shard} (it has ${kinds.join(", ")})`);
    for (const table of p.manifest.from) {
      const t = Object.hasOwn(schema.tables, table) ? schema.tables[table] : undefined;
      if (!t) throw new Error(`Projection ${p.name}: from: the schema has no table ${table}`);
      if (t.replicated) throw new Error(`Projection ${p.name}: from: ${table} is .replicated(), so one change to it would make every shard send its row`);
      if (t.shard && t.shard.name !== shard) throw new Error(`Projection ${p.name}: from: ${table} is in the shards of ${t.shard.name}, not in those of ${shard}`);
    }
  }
  return projections;
}
