// defineSchema / defineTable / defineShard and the schema manifest.
//
// Plugin index methods (`.searchIndex()`, `.vectorIndex()`, ...) are not installed on a prototype: any method
// named `*Index` on a TableDefinition records a pending `{ method, name, config }`, and `defineSchema` resolves
// it against *that schema's* index kinds (`defineSchema({ ..., indexKinds })`, search built in). So import
// order does not matter and two schemas can use different plugins. Static types come from augmenting
// `IndexKindMethods`.

import {
  shapeAtPath,
  storageShape,
  toJSONValue,
  v,
  type BlobRef,
  type Expand,
  type HasBlob,
  type FunctionReference,
  type GenericId,
  type GenericValidator,
  type Infer,
  type JSONValue,
  type FieldShape,
  type ObjectShape,
  type ObjectValidator,
  type PropertyValidators,
  type Shape,
  type Validator,
  type VId,
  hasDefaults,
} from "@freecorps/ember-values";
import { aggregateKind } from "./aggregate.ts";
import { checkTableBlobs } from "./blobs.ts";
import { BLIND_INDEX_PREFIX, checkE2eeIndex, E2EE_FIELD, resolveE2ee, storedDocument, type E2eeManifest, type E2eeTableConfig } from "./e2ee.ts";
import type { E2eeEnvelope } from "./e2ee-envelope.ts";
import { textReadAsFile } from "./files.ts";
import type { IndexKind } from "./indexKinds.ts";
import { layoutOf } from "./layout.ts";
import { exportTable, storedDocValidator, withSystemFields, type DocValidator, type ExportedTable, type StoredDocValidator } from "./introspect.ts";
import { isLiteralSet } from "./variants.ts";
export { writeShapeOf } from "./variants.ts";
import { searchIndexKind } from "./search.ts";
import { vectorIndexKind } from "./vector.ts";
import { aiSearchIndexKind } from "./aiSearch.ts";
import { sha256Hex } from "./sha256.ts";
import type { IndexSpec } from "./types.ts";
import type { ComponentManifest } from "./components.ts";
import { resolveDue, type CheckDueHandlers, type DueFieldOf, type DueHandlerCheck, type DueOptionsArg, type DuePrefixOf, type DueSpec, type PendingDue } from "./due.ts";
import { checkGlobalIndexes, resolveGlobal, type GlobalIndexSpec, type WithGlobal } from "./global-index.ts";
import { resolveWithin, SYSTEM_INDEXES, type OnParentDelete, type WithinManifest, type WithinRef } from "./groups.ts";
import { resolveRetain, type RetainManifest, type RetainOptions, type RetainOptionsOf } from "./retain.ts";
import { canonicalJson } from "./canonical-json.ts";

export type GenericIndexes = Record<string, string[]>;

/** Index kinds every schema has: search (FTS5), aggregates, Vectorize and AI Search. */
const BUILTIN_KINDS: IndexKind[] = [searchIndexKind as IndexKind, aggregateKind as IndexKind, vectorIndexKind as IndexKind, aiSearchIndexKind as IndexKind];
export type GenericExt = Record<string, Record<string, any>>;

/** All dotted field paths of a table's document validator, plus `_creationTime`. */
export type FieldPathsOf<V extends GenericValidator> = NonNullable<V["fieldPaths"]> | "_creationTime";

/** Augment (keeping the exact type parameters) to type a plugin's builder method. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface IndexKindMethods<V extends GenericValidator, Indexes extends GenericIndexes, Ext extends GenericExt> {}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PLUGIN_METHOD = /^[a-z][A-Za-z0-9]*Index$/;

type PendingIndex = { method: string; name: string; config: unknown };

export interface TableDefinition<
  V extends GenericValidator = GenericValidator,
  Indexes extends GenericIndexes = {},
  Ext extends GenericExt = {},
> extends IndexKindMethods<V, Indexes, Ext> {}

export class TableDefinition<
  V extends GenericValidator = GenericValidator,
  Indexes extends GenericIndexes = {},
  Ext extends GenericExt = {},
> {
  /** @internal */ readonly dbIndexes: IndexSpec[] = [];
  /** @internal */ readonly pending: PendingIndex[] = [];
  /** @internal */ shardRef: { name: string; field: string } | undefined;
  /** @internal */ withinRef: WithinRef | undefined;
  /** @internal */ retainRef: RetainOptions | null | undefined;
  /** @internal */ replicatedRef: { to?: string[] } | undefined;
  /** @internal */ isUnlogged = false;
  /** @internal */ e2eeConfig: unknown;
  /** @internal */ readonly pendingDue: PendingDue[] = [];
  /** @internal */ readonly globalIndexes: string[] = [];

  constructor(
    readonly validator: V,
    readonly options: { idPrefix?: string } = {},
  ) {
    // Unknown `*Index` methods are plugin index kinds, resolved by defineSchema.
    return new Proxy(this, {
      get(target, prop, receiver) {
        // `.due()` exists only on what `.index()` returns (`dueBinder`), not on the table itself.
        if (prop === "due") return () => { throw new Error(DUE_ONLY_ON_INDEX); };
        if (typeof prop === "string" && !(prop in target) && PLUGIN_METHOD.test(prop)) {
          return (name: string, config: unknown) => {
            target.pending.push({ method: prop, name, config });
            return receiver;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  /**
   * A b-tree index over `fields` (then `_creationTime`, `_id`), stored as an order-preserving BLOB key.
   *
   * `{ sparse: true }`: only documents where **every** one of `fields` is present (not `undefined`; `null` counts as
   * present) are in the index, an SQLite partial index (`WHERE <key column> IS NOT NULL`): the others cost no index
   * row on insert or patch. For an index on an optional field most documents leave out (an idempotency key, a provider
   * id). `withIndex` on it sees only the documents in it: `eq`/range bounds on present values give what a full index
   * would, but a scan without bounds (or one whose range includes `undefined`) leaves the other documents out.
   *
   * `{ global: true }` (docs/design/routing.md §3): the directory also gets one entry per row whose fields are all
   * present, so an action that has the key and not the tenant can ask which shards hold it. Eventual.
   */
  index<N extends string, const F extends [IndexPathsOf<V, Ext>, ...IndexPathsOf<V, Ext>[]], G extends boolean = false>(
    name: N,
    fields: F,
    options?: IndexOptions & { global?: G },
  ): TableDefinition<V, Expand<Indexes & Record<N, [...F, "_creationTime"]>>, WithGlobal<Ext, N, F, G>> & DueIndexMethods<V, Expand<Indexes & Record<N, [...F, "_creationTime"]>>, WithGlobal<Ext, N, F, G>, N, [...F, "_creationTime"]> {
    if (!Array.isArray(fields) || fields.length === 0) throw new Error(`Index ${name}: needs at least one field`);
    if (fields.length > 16) throw new Error(`Index ${name}: at most 16 fields`);
    const sparse = options?.sparse;
    if (sparse !== undefined && typeof sparse !== "boolean") throw new Error(`Index ${name}: sparse must be a boolean`);
    const global = options?.global;
    if (global !== undefined && typeof global !== "boolean") throw new Error(`Index ${name}: global must be a boolean`);
    if (global) this.globalIndexes.push(name);
    this.dbIndexes.push({ kind: "db", name, fields: [...fields], ...(sparse ? { sparse: true as const } : {}) });
    return dueBinder(this, name) as any;
  }

  /**
   * A materialized aggregate (PLAN §19), maintained in the write transaction: `count` per group of `by`, plus
   * optional `sum`/`min`/`max` of fields. Read with `ctx.db.aggregate(table, name).get([...group])` (one key
   * lookup) or `.range(q => ...)`; reactive per group. `by: []` keeps one total for the table.
   */
  aggregate<
    N extends string,
    const B extends FieldPathsOf<V>[],
    const S extends FieldPathsOf<V>[] = [],
    const Mn extends FieldPathsOf<V>[] = [],
    const Mx extends FieldPathsOf<V>[] = [],
  >(
    name: N,
    config: { by: B; count?: true; sum?: S; min?: Mn; max?: Mx },
  ): TableDefinition<V, Indexes, Ext & { aggregates: Record<N, AggregateTypeInfo<B, S[number], Mn[number], Mx[number]>> }> {
    this.pending.push({ method: aggregateKind.method, name, config });
    return this as any;
  }

  /**
   * Reference data (PLAN §22 L5, contracts.md "Replicated tables"): written only in `global:main`, copied to every
   * shard (or the shards of the kinds in `to`) as a read-only table with the same name, indexes and `_id`s, so the
   * same queries and `ctx.db.get(id)` work in any shard. Eventual: `ctx.db.replicaStatus(table)` says how far a shard
   * is. Each write costs one delivery per target shard: for data written rarely (rates, catalogs, announcements).
   */
  replicated(options: { to?: string[] } = {}): TableDefinition<V, Indexes, Ext> {
    const to = options.to;
    if (to !== undefined && (!Array.isArray(to) || to.length === 0 || to.some((k) => typeof k !== "string"))) {
      throw new Error(".replicated({ to }): to is a non-empty list of shard kinds");
    }
    this.replicatedRef = to ? { to: [...new Set(to)].sort() } : {};
    return this;
  }

  /**
   * What a commit that writes this table changed is not kept in the shard's change log (`_ember_changes`), which holds
   * the documents of the last 256 commits, as they were before and after. For a table whose contents must be gone from
   * the shard once they are deleted. A client that comes back across such a commit gets its results whole. A
   * point-in-time restore still brings the rows back, as those of any table, and a search index may keep words of a
   * deleted document until SQLite merges it: give such a table none.
   */
  unlogged(): TableDefinition<V, Indexes, Ext> {
    this.isUnlogged = true;
    return this;
  }

  /**
   * Places the table in shards of type `shard`, keyed by `field`: a row is only ever written in the shard `<shard>:<its
   * field>`, and a write anywhere else, `global:main` included, is `WrongShard` (docs/design/shard-key.md).
   */
  shard(shard: string, field: FieldPathsOf<V> & string): TableDefinition<V, Indexes, Ext> {
    this.shardRef = { name: shard, field };
    return this;
  }

  /**
   * Keeps every row with the row of `parent` that its `field` (a required `v.id(parent)`) names: an order's lines with
   * their order (docs/design/within.md). An insert whose parent is not in the shard is `ParentNotFound`, and the field
   * does not change afterwards. `onDelete`: what deleting the parent does. `"none"` (the default) leaves the children, as
   * Convex does; `"restrict"` refuses while there is one; `"cascade"` deletes them in the same transaction.
   */
  within(parent: string, field: TopFieldsOf<V>, options: { onDelete?: OnParentDelete } = {}): TableDefinition<V, Indexes, Ext> {
    if (this.withinRef) throw new Error(".within() is set twice on one table: a row has one parent");
    const onDelete = options.onDelete;
    if (onDelete !== undefined && onDelete !== "none" && onDelete !== "restrict" && onDelete !== "cascade") throw new Error('.within(): onDelete is "none", "restrict" or "cascade"');
    this.withinRef = { table: parent, field, ...(onDelete ? { onDelete } : {}) };
    return this;
  }

  /**
   * Says which rows are finished and old: `hot` after the time in `by`, closed orders or paid invoices. They leave the
   * shard for an archive in R2 (docs/design/cold-tier.md). `where` says which rows are finished, and an index over its fields
   * and then `by` finds them. A row goes with every row `.within()` it, so this goes on the top table of a group.
   *
   * A query still reads them: `ctx.db.get(id)`, the rows within one, and `paginate` over an index that has `by` right after its
   * `eq` fields, or as the last of them. Everything else (`collect`, `first`, search, aggregates) sees the rows of the shard alone, and a mutation is
   * told (`ArchivedDocument`). Best is a `by` with the time of day in it: a page has to open every file that has a row of the
   * time where it starts, 64 at most.
   *
   * From the moment a row is old enough, a mutation cannot change it, delete it or put a row within it
   * (`RetainedRowImmutable`), whether it has left yet or not. A data migration may, and so may what `writeRetained` runs, as
   * long as the row is still there.
   */
  retain<const O extends RetainOptionsOf<DocFor<string, V>, FieldPathsOf<V> & string>>(options: O): TableDefinition<V, Indexes, Ext> {
    if (this.retainRef !== undefined) throw new Error(".retain() is set twice on one table");
    this.retainRef = (options as unknown as RetainOptions | undefined) ?? null;
    return this;
  }

  /**
   * End-to-end encryption of some fields (docs/design/e2ee.md §4, contracts.md "E2EE"): an encrypted document keeps
   * them in `_e2ee` (an `E2eeEnvelope` sealed by the client, `@freecorps/ember-e2ee`) and never in clear beside it. The
   * server stores and checks the envelope's structure only. `fields` (opt-in) or `exclude` (opt-out: a field added
   * later is encrypted); `mode: "required"` refuses documents in clear and stores no column for the encrypted fields,
   * `"optional"` keeps both kinds side by side (indexes over encrypted fields become sparse; search, vector, AI Search
   * and aggregate indexes reading them cover documents in clear only). `blindIndexes` adds `_bi_<name>` columns for
   * equality through `.index()`. Inserts that bind the envelope to their id pass it: `ctx.db.insert(t, doc, { id })`.
   */
  e2ee<const C extends E2eeTableConfig<TopFieldsOf<V>>>(config: C): TableDefinition<V, Indexes, Ext & { e2ee: E2eeTypeInfo<V, C> }> {
    if (this.e2eeConfig !== undefined) throw new Error(".e2ee() is set twice on one table");
    this.e2eeConfig = config;
    return this as unknown as TableDefinition<V, Indexes, Ext & { e2ee: E2eeTypeInfo<V, C> }>;
  }

  /**
   * The table as Convex's `export()` describes it: `indexes` (each `{ indexDescriptor, fields }`, without the implicit
   * `_creationTime`), `searchIndexes`, `vectorIndexes` and `documentType`. What Convex has no word for has a key of its
   * own: `sparseIndexes` (never in `indexes`: they leave documents out) and `otherIndexes`. A copy: changing it changes
   * nothing. The validator itself is `validator` (`.kind`, `.fields`, `.members`).
   */
  export(): ExportedTable {
    return exportTable(this.validator.shape, this.dbIndexes, this.pending);
  }

  /** `export().indexes`, under the name convex-helpers and Convex apps that choose an index at run time read. */
  " indexes"(): ExportedTable["indexes"] {
    return this.export().indexes;
  }
}

const DUE_ONLY_ON_INDEX = ".due() is only callable on the value .index() returns, once per index";

/**
 * What `.index()` returns: the table, plus `.due()` bound to `index` (callable once). Every other property is the
 * table's own, its methods bound to the table, so what they return (`.aggregate()`, `.shard()`, another `.index()`)
 * is the table or that call's own binder, never this one: a binder carries its index by closure, not by shared state.
 */
function dueBinder<T extends { readonly pendingDue: PendingDue[] }>(table: T, index: string): T {
  let bound = false;
  return new Proxy(table, {
    get(target, prop) {
      if (prop === "due") {
        return (field: unknown, fn: unknown, options?: unknown) => {
          if (bound) throw new Error(DUE_ONLY_ON_INDEX);
          bound = true;
          target.pendingDue.push({ index, field, fn, options });
          return target;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * What `.index()` returns besides the table: `.due()`, bound to that index (docs/design/due-indexes.md §2). A type,
 * not a subclass: at run time each `.index()` call returns its own binder (`dueBinder`), so `.due()` binds the index of
 * the call that returned it, even on a reference kept while later `.index()` calls declared others.
 */
export interface DueIndexMethods<V extends GenericValidator, Indexes extends GenericIndexes, Ext extends GenericExt, N extends string, F extends readonly string[]> {
  /**
   * Rows of this index are **due** when `field` (a number; `null`/absent: never due) plus `after` is at or before now.
   * The shard's alarm wakes for the earliest one and runs `fn`, an internal mutation, with `{ ids, now }` (declare its
   * args with `dueArgs("<table>")` from `_generated/server`): up to `batch` due rows in index order, in one transaction
   * that then checks each row is no longer due. It must delete each row, clear or move `field` past `now`, or move it
   * out of `where`; a row left due is retried with backoff and parks after `maxAttempts`. `field` is the index field
   * right after the `where` prefix (equality on every field before it), or the implicit `_creationTime`.
   */
  due<const D extends DueFieldOf<DocFor<string, V>, F>, R extends FunctionReference<"mutation">>(
    field: D,
    fn: R & DueHandlerCheck<R>,
    ...options: DueOptionsArg<DocFor<string, V>, DuePrefixOf<F, D>>
  ): TableDefinition<V, Indexes, Ext & { due: Record<N, R["_args"]> }>;
}

/** Top-level field names of a table's document validator. */
export type TopFieldsOf<V extends GenericValidator> = keyof Infer<V> & string;
/** The fields an `.e2ee(config)` encrypts. */
export type E2eeFieldsOf<V extends GenericValidator, C> = C extends { fields: readonly (infer F)[] }
  ? F & string
  : C extends { exclude: readonly (infer X)[] }
    ? Exclude<TopFieldsOf<V>, X>
    : never;
/** Type-level `.e2ee()` of a table (`TableInfo["ext"]["e2ee"]`): its mode, encrypted fields and blind index names. */
export type E2eeTypeInfo<V extends GenericValidator, C> = {
  mode: C extends { mode: infer M } ? M : never;
  fields: E2eeFieldsOf<V, C>;
  blind: C extends { blindIndexes: infer B } ? keyof B & string : never;
  bodies: V extends { readonly fields: infer F } ? { [K in keyof F & E2eeFieldsOf<V, C>]: HasBlob<F[K]> extends true ? K : never }[keyof F & E2eeFieldsOf<V, C>] : never;
};
/** What the types know of a table's `.e2ee()`. `bodies`: its encrypted `v.blob()` fields. */
export type E2eeInfo = { mode: unknown; fields: string; blind: string; bodies: string };
type E2eeInfoOf<Ext> = Ext extends { e2ee: infer I extends E2eeInfo } ? I : never;
/** The `_bi_<name>` fields of a table (indexable with `.index()`). */
export type BlindIndexPathsOf<Ext> = [E2eeInfoOf<Ext>] extends [never] ? never : `_bi_${E2eeInfoOf<Ext>["blind"]}`;
/** What `.index()` takes: the document's paths, plus the `_bi_*` columns of an `.e2ee()` table. */
export type IndexPathsOf<V extends GenericValidator, Ext> = FieldPathsOf<V> | BlindIndexPathsOf<Ext>;

/**
 * A stored document of an `.e2ee()` table (docs/design/e2ee.md §4.3), from its plaintext form `D`: "required" has
 * only the fields in clear and `_e2ee`; "optional" is the union of the document in clear and the encrypted one, so
 * `if (!doc._e2ee)` narrows to the fields in clear. `_bi_*` are optional on both sides. An encrypted `v.blob()` is the one
 * field that an encrypted document still has: the reference to its sealed body.
 */
export type E2eeDocument<D, I extends E2eeInfo> = I["mode"] extends "required"
  ? Expand<Omit<D, I["fields"]> & { [K in I["bodies"]]?: BlobRef } & { _e2ee: E2eeEnvelope } & BlindFields<I["blind"]>>
  :
      | Expand<D & { _e2ee?: undefined } & BlindFields<I["blind"]>>
      | Expand<Omit<D, I["fields"]> & { [K in I["fields"] & keyof D]?: K extends I["bodies"] ? BlobRef : undefined } & { _e2ee: E2eeEnvelope } & BlindFields<I["blind"]>>;
/** The optional `_bi_<name>` fields of a table with blind indexes `B`. */
export type BlindFields<B extends string> = [B] extends [never] ? {} : { [K in B as `_bi_${K}`]?: string };
/** `DocFor` with `.e2ee()` applied (the stored form). */
export type DocWithE2ee<TableName extends string, V extends GenericValidator, Ext> = [E2eeInfoOf<Ext>] extends [never]
  ? DocFor<TableName, V>
  : E2eeDocument<DocFor<TableName, V>, E2eeInfoOf<Ext>>;

/** Options of `.index(name, fields, options)`. */
export type IndexOptions = {
  /**
   * Only documents with every indexed field present are in the index (see `TableDefinition.index`). Changing it on a
   * table with data rebuilds the index with a staged backfill, like any other index change.
   */
  sparse?: boolean;
  /**
   * Also keep one entry per row in the directory, so `ctx.directory.lookup` can find the shards that hold a key (see
   * `TableDefinition.index`, docs/design/routing.md §3). Adding or removing it never rebuilds the index.
   */
  global?: boolean;
};

/** Type-level description of an aggregate (`TableInfo["ext"]["aggregates"][name]`). */
export type AggregateTypeInfo<B extends string[], S extends string, Mn extends string, Mx extends string> = { by: B; sum: S; min: Mn; max: Mx };

/**
 * A table: an object of validators or `v.object(...)`, or a union of objects (`v.union(v.object(A), v.object(B))`,
 * docs/design/union-tables.md): its documents are any one variant, stored as the variants' merged fields.
 */
export function defineTable<F extends PropertyValidators>(fields: F | ObjectValidator<F>, options?: { idPrefix?: string }): TableDefinition<ObjectValidator<F>>;
export function defineTable<V extends Validator<Record<string, unknown>, "required", string>>(
  union: V & ([NonNullable<V["fieldPaths"]>] extends [never] ? "defineTable: v.object() or a union of v.object()" : unknown),
  options?: { idPrefix?: string },
): TableDefinition<V>;
export function defineTable(fields: unknown, options?: { idPrefix?: string }): unknown {
  const validator = (isValidatorLike(fields) ? fields : v.object(fields as PropertyValidators)) as GenericValidator;
  const kind = validator.shape.kind;
  if (kind === "union") {
    if (validator.isOptional === "optional") throw new Error("defineTable: a union table is required (no v.optional around the union)");
    variantsOf(validator.shape, "defineTable");
  } else if (kind !== "object") throw new Error("defineTable needs an object of validators, v.object(), or a union of v.object()");
  return new TableDefinition(validator, options ?? {});
}

/** The variants of a union table's shape (nested unions flattened); throws when a member is not an object. */
function variantsOf(shape: Shape, where: string): ObjectShape[] {
  if (shape.kind === "object") return [shape];
  if (shape.kind !== "union") throw new Error(`${where}: a union table's members must be v.object() (got ${shape.kind})`);
  return shape.members.flatMap((m) => variantsOf(m, where));
}

const membersOf = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(membersOf) : [s]);

/**
 * The merged document of a union table (docs/design/union-tables.md "Column derivation"): every field of any variant,
 * optional unless every variant requires it. A name with one storage shape keeps it; one with several is the union of
 * them (a discriminator's literals, or "Fields with several types"), except a `v.file()` where another variant has
 * text: file references are counted from the merged document, so that text would be counted too.
 */
export function mergeVariants(table: string, variants: readonly ObjectShape[]): ObjectShape {
  const fields: Record<string, FieldShape> = {};
  const declared: Record<string, Array<{ variant: number; shape: Shape }>> = {};
  variants.forEach((variant, i) => {
    for (const [name, f] of Object.entries(variant.fields)) {
      const prev = Object.hasOwn(fields, name) ? fields[name]! : undefined;
      if (!prev) {
        fields[name] = { shape: f.shape, optional: f.optional };
        declared[name] = [{ variant: i, shape: f.shape }];
        continue;
      }
      let shape: Shape;
      if (JSON.stringify(prev.shape) === JSON.stringify(f.shape)) shape = prev.shape;
      else if (JSON.stringify(storageShape(prev.shape)) === JSON.stringify(storageShape(f.shape))) shape = storageShape(f.shape);
      else {
        for (const d of declared[name]!) {
          if (JSON.stringify(storageShape(d.shape)) === JSON.stringify(storageShape(f.shape))) continue;
          const [file, text] = [textReadAsFile(f.shape, d.shape), textReadAsFile(d.shape, f.shape)];
          const at = file ?? text;
          if (at === undefined) continue;
          const [a, b] = file !== undefined ? [d.variant, i] : [i, d.variant];
          throw new Error(
            `Table ${table}: ${name}${at} is a v.file() in variant ${a} and text in variant ${b}. File references are counted from the merged field, so text shaped like a storage id would be counted as one: rename the field in one variant, or declare v.union(v.file(), v.string()) in both`,
          );
        }
        // The first declaration's members as they are, then the new ones.
        const members = membersOf(storageShape(prev.shape));
        const seen = new Set(members.map((m) => JSON.stringify(m)));
        for (const m of membersOf(storageShape(f.shape))) {
          const k = JSON.stringify(m);
          if (seen.has(k)) continue;
          seen.add(k);
          members.push(m);
        }
        shape = members.length === 1 ? members[0]! : { kind: "union", members };
      }
      declared[name]!.push({ variant: i, shape: f.shape });
      fields[name] = { shape, optional: prev.optional || f.optional };
    }
  });
  // Absent from some variant: optional.
  for (const name of Object.keys(fields)) if (variants.some((v) => !Object.hasOwn(v.fields, name))) fields[name]!.optional = true;
  return { kind: "object", fields };
}

const isValidatorLike = (x: unknown): x is GenericValidator =>
  typeof x === "object" && x !== null && "shape" in x && "isOptional" in x && typeof (x as any).validate === "function";

/** Cloudflare's Durable Object location hints (developers.cloudflare.com/durable-objects/reference/data-location). */
export const LOCATION_HINTS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"] as const;
export type LocationHint = (typeof LOCATION_HINTS)[number];

/**
 * Where a shard kind's objects are created: one hint for every key, or `{ fromKey: true }`: the hint is the key's last
 * `separator`-delimited segment (default `":"`) when it is one of `LOCATION_HINTS` (`probe:ws_1:weur` → `weur`),
 * else `fallback`, else the Worker's default. Declarative so it stays part of the schema's manifest and hash; a rule
 * that needs code goes in `createEmberWorker({ locationHint })`.
 */
export type ShardLocationHint = LocationHint | { fromKey: true; separator?: string; fallback?: LocationHint };

export interface ShardDefinition<K extends GenericValidator = GenericValidator> {
  readonly key: K;
  readonly locationHint?: ShardLocationHint;
}

export function defineShard<K extends GenericValidator>(def: { key: K; locationHint?: ShardLocationHint }): ShardDefinition<K> {
  const h = def.locationHint;
  const known = (x: unknown) => (LOCATION_HINTS as readonly string[]).includes(x as string);
  if (typeof h === "string" && !known(h)) throw new Error(`defineShard: unknown locationHint ${JSON.stringify(h)} (one of ${LOCATION_HINTS.join(", ")})`);
  if (h !== undefined && typeof h !== "string") {
    if (typeof h !== "object" || h === null || h.fromKey !== true) throw new Error("defineShard: locationHint is a hint string or { fromKey: true, separator?, fallback? }");
    if (h.separator !== undefined && (typeof h.separator !== "string" || h.separator === "")) throw new Error("defineShard: locationHint.separator must be a non-empty string");
    if (h.fallback !== undefined && !known(h.fallback)) throw new Error(`defineShard: unknown locationHint.fallback ${JSON.stringify(h.fallback)} (one of ${LOCATION_HINTS.join(", ")})`);
  }
  return Object.freeze({ ...def });
}

/** The hint for one shard key under `hint` (`ShardLocationHint`); undefined when it gives none. */
export function resolveLocationHint(hint: unknown, key: string): string | undefined {
  if (typeof hint === "string") return hint || undefined;
  if (typeof hint !== "object" || hint === null || (hint as { fromKey?: unknown }).fromKey !== true) return undefined;
  const { separator, fallback } = hint as { separator?: unknown; fallback?: unknown };
  const sep = typeof separator === "string" && separator ? separator : ":";
  const at = key.lastIndexOf(sep);
  // No separator in the key: the whole key is its only segment.
  const last = at < 0 ? key : key.slice(at + sep.length);
  if ((LOCATION_HINTS as readonly string[]).includes(last)) return last;
  return typeof fallback === "string" && fallback ? fallback : undefined;
}

// ------------------------------------------------------------------------------------------------ manifest

export type TableManifest = {
  idPrefix: string;
  /** The document's fields as stored; a union table's merged fields (`variants`). */
  document: ObjectShape;
  /**
   * A union table (`defineTable(v.union(v.object(...), ...))`, docs/design/union-tables.md): its variants, in order.
   * Writes match one of them (`writeShapeOf`); storage, indexes and the planner's field rules read `document`.
   * Absent on an object table (so those schemas hash as before).
   */
  variants?: ObjectShape[];
  shard?: { name: string; field: string };
  /** `.within()` (groups.ts, docs/design/within.md). Absent without it (so those schemas hash as before). */
  within?: WithinManifest;
  /** `.retain()` (retain.ts, docs/design/cold-tier.md). Absent without it (so those schemas hash as before). */
  retain?: RetainManifest;
  indexes: IndexSpec[];
  /** A replica table (replica.ts): written only by its source's deliveries, read-only for app code. */
  replica?: { source: string };
  /** With `replica`, the table of a projection's named target (projection-target.ts): rows of another `version` or value are none of this table's. */
  projection?: { id: string; version: number; digest: string };
  /**
   * `.replicated()` (replica.ts): an app table written in `global:main` and copied to the shards of `to` (absent: every
   * kind), read-only there.
   */
  replicated?: { to?: string[] };
  /** `.unlogged()`: no commit that writes it keeps its changes in the change log. Absent without it (so those schemas hash as before). */
  unlogged?: true;
  /**
   * `.e2ee()` (e2ee.ts, docs/design/e2ee.md §4): encrypted fields, mode, scope, accepted key-wrapping modes (`wkms`,
   * what the client imposes on open) and blind indexes. `document` stays the plaintext document; what the server stores
   * is `storedDocument(document, e2ee)`. Absent without `.e2ee()` (so those schemas hash as before).
   */
  e2ee?: E2eeManifest;
  /**
   * Due bindings (`.index(...).due(...)`, due.ts, docs/design/due-indexes.md §2.4): outside the index specs, so adding,
   * changing or removing one changes the schema version and no DDL. Absent without `.due()` (so those schemas hash as
   * before).
   */
  due?: DueSpec[];
  /**
   * Global indexes (`.index(..., { global: true })`, global-index.ts, docs/design/routing.md §3): outside the index specs,
   * as `due`. Absent without one (so those schemas hash as before).
   */
  global?: GlobalIndexSpec[];
};
export type ShardManifest = { key: Shape; locationHint?: ShardLocationHint };
export type SchemaManifest = {
  /** Schema version: the manifest hash (what the runtime and the catalog compare). */
  version: string;
  /** sha256 of the canonical JSON of everything except `version`/`hash`. */
  hash: string;
  formatVersion: 1;
  schemaValidation: boolean;
  tables: Record<string, TableManifest>;
  shards: Record<string, ShardManifest>;
  /**
   * Installed components (contracts.md "Components"), by install path ("rl", "email/rl"). Only present when the
   * app installs components (`composeApp`); their tables are in `tables` under physical names (`rl$buckets`).
   */
  components?: Record<string, ComponentManifest>;
};

export type AnyTableDefinition = TableDefinition<any, any, any>;
export type GenericTables = Record<string, AnyTableDefinition>;
export type GenericShards = Record<string, ShardDefinition>;

export class SchemaDefinition<Tables extends GenericTables = GenericTables, Shards extends GenericShards = GenericShards> {
  readonly manifest: SchemaManifest;
  /** Index kinds available to this schema, by kind. */
  readonly indexKinds: ReadonlyMap<string, IndexKind>;
  /** Install configs of the components of a composed schema (`composeApp`), by install path. */
  readonly componentConfigs?: ReadonlyMap<string, unknown>;
  /** The app's private SQL tables (`SchemaOptions.privateSql`), checked. */
  readonly privateSql?: PrivateSql;
  /** By replica table, the kind of the shards its source fills (`ReplicaTableSpec.shardKind`, `withReplicas`). */
  readonly replicaKinds?: Readonly<Record<string, string>>;

  constructor(
    readonly tables: Tables,
    readonly shards: Shards,
    options: SchemaOptions = {},
  ) {
    const kinds = new Map<string, IndexKind>();
    const byMethod = new Map<string, IndexKind>();
    for (const k of [...BUILTIN_KINDS, ...(options.indexKinds ?? [])]) {
      if (kinds.has(k.kind) && kinds.get(k.kind) !== k) throw new Error(`Index kind ${k.kind} registered twice`);
      if (byMethod.has(k.method) && byMethod.get(k.method) !== k) throw new Error(`Index method ${k.method} registered twice`);
      kinds.set(k.kind, k);
      byMethod.set(k.method, k);
    }
    this.indexKinds = kinds;

    const shardManifests: Record<string, ShardManifest> = {};
    for (const [name, s] of Object.entries(shards)) {
      if (!NAME.test(name) || name === "global") throw new Error(`Invalid shard name ${name}`);
      shardManifests[name] = s.locationHint === undefined ? { key: s.key.shape } : { key: s.key.shape, locationHint: s.locationHint };
    }

    const tableManifests: Record<string, TableManifest> = {};
    const prefixes = new Map<string, string>();
    for (const [name, def] of Object.entries(tables)) {
      if (!(def instanceof TableDefinition)) throw new Error(`Table ${name} is not a defineTable() result`);
      if (!NAME.test(name) || name.startsWith("_") || name.includes("__")) {
        throw new Error(`Invalid table name ${name}: use [A-Za-z][A-Za-z0-9_]*, no leading "_" and no "__"`);
      }
      const variants = def.validator.shape.kind === "union" ? variantsOf(def.validator.shape, `Table ${name}`) : undefined;
      if (variants && def.e2eeConfig !== undefined) throw new Error(`Table ${name}: .e2ee() is not supported on a union table yet`);
      const document = variants ? mergeVariants(name, variants) : (def.validator.shape as ObjectShape);
      if (variants?.some(hasDefaults) || hasDefaults(document)) throw new Error(`Table ${name}: .default() is for function arguments (a document stores what was written)`);
      for (const f of Object.keys(document.fields)) {
        if (f.startsWith("_")) throw new Error(`Table ${name}: field ${f} is reserved (fields may not start with "_")`);
      }
      const idPrefix = def.options.idPrefix ?? name;
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(idPrefix)) throw new Error(`Table ${name}: invalid idPrefix ${idPrefix}`);
      if (prefixes.has(idPrefix)) throw new Error(`Tables ${prefixes.get(idPrefix)} and ${name} share the id prefix ${idPrefix}`);
      prefixes.set(idPrefix, name);

      // `.e2ee()` (e2ee.ts): checked first, so the index rules below know the encrypted fields.
      let e2ee: E2eeManifest | undefined;
      if (def.e2eeConfig !== undefined) {
        if (def.replicatedRef) throw new Error(`Table ${name}: a .replicated() table cannot use .e2ee() (an envelope is bound to the shard it was written in)`);
        e2ee = resolveE2ee(name, def.e2eeConfig, document, def.shardRef?.field);
      }
      const stored = storedDocument(document, e2ee);
      const layout = e2ee ? layoutOf(name, stored, e2ee) : layoutOf(name, document);
      const indexes: IndexSpec[] = [];
      const add = (spec: IndexSpec) => {
        if (!NAME.test(spec.name) || spec.name.includes("__")) throw new Error(`Table ${name}: invalid index name ${spec.name}`);
        if (SYSTEM_INDEXES.has(spec.name)) throw new Error(`Table ${name}: index name ${spec.name} is reserved`);
        if (indexes.some((i) => i.name === spec.name)) throw new Error(`Table ${name}: duplicate index ${spec.name}`);
        if (e2ee) spec = checkE2eeIndex(name, e2ee, spec);
        for (const f of spec.fields) {
          if (f === "_creationTime" || shapeAtPath(document, f)) continue;
          // `.e2ee()` tables: the `_bi_*` columns are indexable too (never `_e2ee`: checkE2eeIndex).
          if (e2ee && f.startsWith(BLIND_INDEX_PREFIX) && f !== E2EE_FIELD && shapeAtPath(stored, f)) continue;
          throw new Error(`Table ${name}: index ${spec.name} uses unknown field ${f}`);
        }
        indexes.push(spec);
      };
      for (const spec of def.dbIndexes) add(spec);
      for (const p of def.pending) {
        const kind = byMethod.get(p.method);
        if (!kind) {
          throw new Error(`Table ${name}: .${p.method}() needs its index kind plugin: defineSchema({ ..., indexKinds: [...] })`);
        }
        const spec = kind.parse(p.name, p.config, document, layout);
        if (spec.kind !== kind.kind || spec.name !== p.name) throw new Error(`Index kind ${kind.kind}: parse() returned a mismatched spec`);
        add(spec);
      }

      checkTableBlobs(name, { document, ...(variants ? { variants } : {}), indexes, ...(def.shardRef ? { shard: def.shardRef.field } : {}), replicated: def.replicatedRef !== undefined, encrypted: e2ee?.fields ?? [] });

      let shard: TableManifest["shard"];
      if (def.shardRef) {
        const s = shardManifests[def.shardRef.name];
        if (!s) throw new Error(`Table ${name}: unknown shard ${def.shardRef.name}`);
        const f = shapeAtPath(document, def.shardRef.field);
        if (!f) throw new Error(`Table ${name}: shard field ${def.shardRef.field} does not exist`);
        // One type in every variant: a key that is itself a union would otherwise match the merged union.
        const types = (variants ?? []).map((x) => shapeAtPath(x, def.shardRef!.field)?.shape).filter((x) => x !== undefined);
        const other = types.findIndex((x) => JSON.stringify(storageShape(x)) !== JSON.stringify(storageShape(types[0]!)));
        if (other > 0 && !types.every(isLiteralSet)) {
          throw new Error(`Table ${name}: shard field ${def.shardRef.field} has one type in variant 0 and another in variant ${other} (a shard key has one type: give it the same validator in every variant)`);
        }
        if (f.optional || JSON.stringify(f.shape) !== JSON.stringify(s.key)) {
          throw new Error(`Table ${name}: shard field ${def.shardRef.field} must be required and match the shard key validator`);
        }
        shard = { ...def.shardRef };
      }
      let replicated: TableManifest["replicated"];
      if (def.replicatedRef) {
        if (def.isUnlogged) throw new Error(`Table ${name}: a .replicated() table cannot be .unlogged() (its writes are kept in a log of their own, for its copies)`);
        if (shard) throw new Error(`Table ${name}: a .replicated() table lives in global:main (no .shard())`);
        for (const k of def.replicatedRef.to ?? []) {
          if (!shardManifests[k]) throw new Error(`Table ${name}: .replicated({ to }) names unknown shard kind ${JSON.stringify(k)}`);
        }
        replicated = def.replicatedRef.to ? { to: [...def.replicatedRef.to] } : {};
      }
      tableManifests[name] = { idPrefix, document, ...(variants ? { variants } : {}), ...(shard ? { shard } : {}), indexes, ...(replicated ? { replicated } : {}), ...(def.isUnlogged ? { unlogged: true as const } : {}), ...(e2ee ? { e2ee } : {}) };
      const due = resolveDue(name, def.pendingDue, indexes, document, e2ee, !!def.replicatedRef);
      if (due.length) tableManifests[name]!.due = due;
      const global = resolveGlobal(name, def.globalIndexes, indexes, e2ee, !!def.replicatedRef);
      if (global.length) tableManifests[name]!.global = global;
    }
    resolveWithin(tableManifests, new Map(Object.entries(tables).flatMap(([name, def]) => (def.withinRef ? [[name, def.withinRef]] : []))));
    resolveRetain(tableManifests, new Map(Object.entries(tables).flatMap(([name, def]) => (def.retainRef === undefined ? [] : [[name, def.retainRef]]))));
    checkGlobalIndexes(tableManifests);

    if (options.privateSql) {
      const { tables: names, ddl } = options.privateSql;
      for (const name of names) {
        if (!NAME.test(name) || name.startsWith("_")) throw new Error(`Invalid private SQL table name ${name}: use [A-Za-z][A-Za-z0-9_]*, no leading "_"`);
        // SQLite resolves table names without case: `Notes` is the schema's `notes`.
        if (Object.keys(tableManifests).some((t) => t.toLowerCase() === name.toLowerCase())) {
          throw new Error(`Private SQL table ${name} is also a schema table`);
        }
      }
      const declared = new Set(names.map((n) => n.toLowerCase()));
      for (const statement of ddl) {
        const shown = statement.trim().slice(0, 60);
        // One statement, nothing hidden in comments: `migrate()` hands it to the driver as it is.
        if (/;\s*\S/.test(statement) || /--|\/\*/.test(statement)) throw new Error(`Private SQL DDL must be one statement without comments: ${shown}`);
        const m = /^\s*create\s+(?:unique\s+)?(table|index)\s+if\s+not\s+exists\s+"?([A-Za-z_][A-Za-z0-9_]*)"?(?:\s+on\s+"?([A-Za-z_][A-Za-z0-9_]*)"?)?/i.exec(statement);
        if (!m) throw new Error(`Private SQL DDL must be idempotent (create table/index if not exists): ${shown}`);
        // `create table x as select ...` would copy any table's rows into a private one.
        if (/\bselect\b/i.test(statement) || (m[1]!.toLowerCase() === "table" && !/^\s*create\s+table\s+if\s+not\s+exists\s+"?[A-Za-z_][A-Za-z0-9_]*"?\s*\(/i.test(statement))) {
          throw new Error(`Private SQL DDL must define its columns, never copy a query: ${shown}`);
        }
        const [, kind, name, on] = m;
        if (name!.startsWith("_")) throw new Error(`Private SQL DDL may not create ${name}: no leading "_"`);
        const table = kind!.toLowerCase() === "table" ? name! : on;
        if (!table || !declared.has(table.toLowerCase())) {
          throw new Error(`Private SQL DDL must create a declared private table or an index on one: ${shown}`);
        }
      }
      this.privateSql = { tables: [...names], ddl: [...ddl] };
    }

    const body = { formatVersion: 1 as const, schemaValidation: options.schemaValidation ?? true, tables: tableManifests, shards: shardManifests };
    const hash = manifestHash(body);
    this.manifest = Object.freeze({ version: hash, hash, ...body });
  }

  /**
   * The validator of a whole document of `table`, `_id` and `_creationTime` included (in every variant of a union
   * table), as Convex's: `returns: schema.doc("messages")`, `schema.doc("messages").fields.author`. An `.e2ee()`
   * table's is the stored document's, what queries return: its fields in clear, `_e2ee` and the `_bi_*` columns.
   */
  doc<Name extends keyof Tables & string>(table: Name): DocValidatorOf<Name, Tables[Name]> {
    const def = this.tableDefinition(table, "doc");
    const manifest = this.manifest.tables[table];
    return (manifest?.e2ee ? storedDocValidator(table, storedDocument(manifest.document, manifest.e2ee)) : withSystemFields(table, def.validator)) as DocValidatorOf<Name, Tables[Name]>;
  }

  /** `v.id(table)`, for a table of this schema only: another name throws. */
  id<Name extends keyof Tables & string>(table: Name): VId<GenericId<Name>> {
    this.tableDefinition(table, "id");
    return v.id(table);
  }

  private tableDefinition(table: string, method: string): AnyTableDefinition {
    if (!Object.hasOwn(this.tables, table)) {
      throw new Error(`schema.${method}(${JSON.stringify(table)}): the table is not in this schema. Tables in this schema: ${Object.keys(this.tables).join(", ")}`);
    }
    return this.tables[table]!;
  }
}

/** `schema.doc(Name)` of a table definition (an `.e2ee()` table's: a validator of its stored document). */
export type DocValidatorOf<Name extends string, T> = T extends TableDefinition<infer V, infer _I, infer E>
  ? [E2eeInfoOf<E>] extends [never]
    ? DocValidator<Name, V>
    : StoredDocValidator<Name, V, DocWithE2ee<Name, V, E>, E2eeInfoOf<E>["mode"], E2eeInfoOf<E>["fields"], E2eeInfoOf<E>["blind"], E2eeInfoOf<E>["bodies"]>
  : never;

/** Stable hash of a manifest (keys sorted, `version`/`hash` excluded). */
export function manifestHash(m: Omit<SchemaManifest, "hash" | "version"> & { hash?: string; version?: string }): string {
  const { hash: _h, version: _v, ...body } = m;
  const json = toJSONValue(body);
  const hash = () => sha256Hex(canonicalJson(json));
  return knownHash ? knownHash(JSON.stringify(json), hash) : hash();
}
/** The hash of the manifest with this text, or `hash()`. */
export type ManifestHashMemo = (text: string, hash: () => string) => string;
let knownHash: ManifestHashMemo | undefined;
/** @internal For a process that composes the same schemas over and over (`testing.ts`). */
export const memoManifestHash = (memo: ManifestHashMemo | undefined): void => void (knownHash = memo);

export { canonicalJson };

/**
 * App-private SQL tables (`ctx.sql` in mutations): tables Ember neither syncs, validates nor makes reactive, for an
 * app's own bookkeeping (ledgers, leases, counters) next to its documents in the same transaction. `tables` names
 * them (never a schema table, never starting with "_"); `ddl` creates them, and must be idempotent (`create table if
 * not exists`, `create index if not exists`): `migrate()` runs every statement on each migration.
 */
export type PrivateSql = { tables: readonly string[]; ddl: readonly string[] };

export type SchemaOptions = {
  indexKinds?: IndexKind[];
  schemaValidation?: boolean;
  privateSql?: PrivateSql;
};

/**
 * `defineSchema({ tables: {...}, shards?: {...}, indexKinds?, schemaValidation? })` (PLAN §2), or the Convex form
 * `defineSchema({ users: defineTable(...), ... }, options?)`.
 */
export function defineSchema<T extends GenericTables, S extends GenericShards = {}>(
  def: { tables: T & CheckDueHandlers<T>; shards?: S } & SchemaOptions,
): SchemaDefinition<T, S>;
export function defineSchema<T extends GenericTables>(tables: T & CheckDueHandlers<T>, options?: SchemaOptions): SchemaDefinition<T, {}>;
export function defineSchema(def: any, options?: SchemaOptions): SchemaDefinition {
  const values = Object.values(def);
  const convexStyle = values.length > 0 && values.every((x) => x instanceof TableDefinition);
  if (convexStyle || values.length === 0) return new SchemaDefinition(def, {}, options);
  const { tables, shards, ...opts } = def;
  if (!tables || typeof tables !== "object") throw new Error("defineSchema: expected { tables: {...} }");
  return new SchemaDefinition(tables, shards ?? {}, opts);
}

// ---------------------------------------------------------------------------------------------- data model

export type SystemIndexes = { by_id: ["_id"]; by_creation_time: ["_creationTime"] };

export type TableInfo = {
  document: any;
  fieldPaths: string;
  indexes: GenericIndexes;
  ext: GenericExt;
  /** The table has a `v.blob()` field: a write takes its content where the document has the reference. */
  blobs?: true;
};
export type GenericDataModel = Record<string, TableInfo>;
/** What a data model says of one table (`DataModel["books"]`), by the name it has in Convex. */
export type NamedTableInfo<DM extends GenericDataModel, TableName extends keyof DM> = DM[TableName];
/** The data model of untyped (generic) builders. */
export type AnyDataModel = {
  [table: string]: { document: any; fieldPaths: string; indexes: Record<string, string[]>; ext: any };
};

export type DocFor<TableName extends string, V extends GenericValidator> = Expand<
  { _id: GenericId<TableName>; _creationTime: number } & Infer<V>
>;

/** The tables of a schema. `never` for anything else. */
type TablesOfSchema<SD> = SD extends SchemaDefinition<infer T, any> ? T : never;
/**
 * The tables' document, field path and index types. A mapped type at the top, and no conditional around it: only then does
 * `type DataModel = DataModelFromSchema<typeof schema>` keep its name. By that name the checker knows that nothing in it is
 * to be inferred; without it, each `query({...})` walks every table of the schema (#725), and a `ctx` is shown with all of them.
 */
export type DataModelFromSchema<SD> = {
  [Name in keyof TablesOfSchema<SD> & string]: [TablesOfSchema<SD>] extends [never]
    ? never
    : TablesOfSchema<SD>[Name] extends TableDefinition<infer V, infer I, infer E>
      ? {
          document: DocWithE2ee<Name, V, E>;
          fieldPaths: FieldPathsOf<V> | "_id" | BlindIndexPathsOf<E>;
          indexes: Expand<I & SystemIndexes>;
          ext: E;
        } & (HasBlob<V> extends true ? { blobs: true } : unknown)
      : never;
};

