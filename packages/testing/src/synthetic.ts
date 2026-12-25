// `@freecorps/ember-testing/synthetic`: schema-driven synthetic data (#233). Takes ANY Ember schema (the `defineSchema`
// result or its manifest) and a shape config, and streams `{ shard, table, doc }` in dependency order (parents before
// children), with ids in Ember's own format. Deterministic from one seed: each `(table, tenant, row)` and each field
// of it has its own PRNG stream, so a subset, a resumed run and parallel loaders reproduce the same documents. Pure TS
// (no Node, no Cloudflare): it runs in Node, Bun, browsers and Workers.
//
//   const data = synthetic(schema, {
//     seed: 42,
//     tenants: { count: 10, shard: "org", sizes: { zipf: 1.1 } },
//     tables: {
//       customers: { rows: 10_000 },                                  // in total, split by tenants.sizes
//       orders: { rows: 500_000, fields: { customerId: { ref: { zipf: 1, scatter: true } }, status: { weights: { open: 1, paid: 3 } } } },
//       lines: { children: { of: "orders", field: "orderId", count: { min: 1, max: 30 } } },
//     },
//   });
//   for (const batch of loaderBatches(data.rows())) await client.mutation(api.load.batch, batch, { shard: batch.shard });
//
// Ids: `<prefix>_<ULID>` minted with the server's own `makeIdMicros`, the ULID carrying the document's creation time in
// µs (compact storage keys the row by it, PLAN §2). Each table's ids get distinct µs per shard, spread over
// `[ids.end - ids.spanMs, ids.end)`; a child's ids follow its parent's. `ctx.db.insert(table, doc, { id })` takes such an
// id on any table, within the engine's window (`[now - 30 days, now + 60 s]`): set `ids.end` to the load time when
// loading through mutations. A raw import (`ember import ember`, `emberExportZip`) has no window.

import { literalValue, validate, type FieldShape, type GenericId, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { makeIdMicros, parseId, writeShapeOf, type DataModelFromSchema, type SchemaManifest, type TableManifest } from "@freecorps/ember-server";
import { apportion, hashString, mix, permute, Rng, Zipf } from "./synthetic-random.ts";

/** The generator's PRNG (sfc32, reseedable): for workloads that should draw from the same kind of stream. */
export { Rng } from "./synthetic-random.ts";
export { emberExportZip, loaderBatches, type EmberExportZipOptions, type LoaderBatchOptions, type RowChecker, type SyntheticBatch } from "./synthetic-sinks.ts";

// ------------------------------------------------------------------------------------------------ config types

/**
 * How references pick their target row: uniformly, round-robin by row (`sequential`), or Zipf (rank 0 hottest). By
 * default Zipf rank r is row r (the hot rows are the oldest ones); `scatter: true` maps ranks to rows through a seeded
 * bijection, so the hot rows are spread over the table (the same rows for every field referencing that table and
 * tenant).
 */
export type RefDistribution = "uniform" | "sequential" | { zipf: number; scatter?: boolean };
/**
 * How `rows: { total }` splits between tenants: evenly, Zipf by tenant index (tenant 0 largest; `scatter: true`
 * shuffles the ranks over the tenants with the seed), or explicit weights.
 */
export type SizeDistribution = "uniform" | { zipf: number; scatter?: boolean } | { weights: readonly number[] };
/** Children per parent: a fixed number, a uniform integer range, or values with optional weights. */
export type CountSpec = number | { min: number; max: number } | { values: readonly number[]; weights?: readonly number[] };

/**
 * How one field (by dotted path: `a.b`, `items[]` for array items, `tags{}` for record values) is generated. Every
 * key is optional. A key that does not apply to the field's type is an error (`SyntheticConfigError`), and so is a
 * path that matches no field. `presence` and `values` (with its `weights`) apply to every type.
 */
export interface FieldSpec {
  /**
   * Optional fields: the probability the field is present (default: the config's `presence`, else 0.5). Refused on a
   * path that is required everywhere it is generated; on a path a union member makes optional, that member reads it.
   */
  presence?: number;
  /**
   * Numbers and int64: the value range (inclusive). Strings, bytes and `v.any()`: the length (with `.email()`,
   * `.url()` and `.uuid()`, the whole string's). Arrays and records: the entries. Inside the validator's own bounds.
   */
  min?: number | bigint;
  max?: number | bigint;
  /** Numbers: integers only (default: the validator's `.int()`, which `int: false` cannot turn off). Floats are rounded to 2 decimals. */
  int?: boolean;
  /** Numbers: a timestamp in ms, uniform in `{ start, end }` (`true`: the ids window); inside the validator's bounds. */
  time?: true | { start: number; end: number };
  /**
   * `v.id()` fields: how the referenced row is picked (default `uniform`). A reference to the field's own table can
   * point at a later row of that table (Ember does not check that a referenced document exists).
   */
  ref?: RefDistribution;
  /**
   * Unions: weights by member index (array), or by literal value (record: members not named are never generated;
   * refused when two members share a key, like `v.literal(1)` and `v.literal("1")`: weight by index then).
   * With `values`: weights aligned with `values`.
   */
  weights?: readonly number[] | Readonly<Record<string, number>>;
  /** Booleans: the probability of `true` (default 0.5). */
  probability?: number;
  /** Any type: pick from these values. Each is checked against the field's validator when the config is built. */
  values?: readonly unknown[];
}

/** What a per-field override function receives (`T`: the schema's table names). */
export interface SyntheticContext<T extends string = string> {
  /** The field's own stream: a float in [0, 1). */
  random(): number;
  /** An integer in [min, max] from the field's stream. */
  int(min: number, max: number): number;
  /** One element of `xs` from the field's stream. */
  pick<X>(xs: readonly X[]): X;
  readonly table: string;
  readonly tenant: SyntheticTenant;
  /** The row's index in its table and tenant. */
  readonly row: number;
  readonly id: string;
  readonly creationTime: number;
  /** A child row's parent (`children`) and its position among the parent's children. */
  readonly parent?: { readonly table: string; readonly row: number; readonly id: string; readonly child: number };
  /** The fields generated so far: every non-override field, then the overrides before this one (schema order). */
  readonly doc: Readonly<Record<string, unknown>>;
  /**
   * The id of row `row` of `table` in this tenant. `table` must be generated before this one: when no field of this
   * table references it, name it in the table's `dependsOn`, or a loader may insert this row before its target.
   */
  ref<U extends T>(table: U, row: number): GenericId<U>;
  /** How many rows `table` has in this tenant. */
  count(table: T): number;
}

export interface SyntheticTable<F = Record<string, unknown>, T extends string = string> {
  /**
   * Rows: a number (shorthand for `{ total }`), `{ total }` (split between tenants by `tenants.sizes`) or
   * `{ perTenant }` (exactly that many in every tenant; refused with `tenants.sizes`).
   */
  rows?: number | { perTenant: number } | { total: number };
  /** Or: rows hanging off another table, `field` holding the parent's id (a `v.id(of)` field), `count` per parent. */
  children?: { of: T; field: keyof F & string; count: CountSpec };
  /** Tables generated before this one although no field references them (what `ctx.ref` in an override reads). */
  dependsOn?: readonly T[];
  /** Generation hints by field path. */
  fields?: Readonly<Record<string, FieldSpec>>;
  /**
   * Top-level fields computed by a function (returning `undefined` leaves an optional field out). The values are
   * not checked unless `rows({ check: true })` (or a sink's `check`) asks for it. Not for the shard field or the
   * `children` field, which the generator fills.
   */
  overrides?: { readonly [K in keyof F]?: (ctx: SyntheticContext<T>) => F[K] };
}

export interface SyntheticConfig<S = SchemaManifest> {
  /** Everything derives from it: the same seed and config give the same documents, byte for byte. */
  seed: number | string;
  tenants: {
    count: number;
    /** The shard kind every tenant gets (`<shard>:<key>`); tables `.shard()`ed by it get the key in their shard field. */
    shard: string;
    /**
     * Tenant keys: a template (`{i}` the index, `{i:6}` zero-padded to 6 digits) or a function. Default `t{i}`; a
     * shard keyed by `v.id(table)` defaults to the id of that table's row 0 in the tenant. Each key is checked against
     * the shard's key validator.
     */
    key?: string | ((index: number) => string);
    /** How `rows: { total }` splits between tenants (default `uniform`). */
    sizes?: SizeDistribution;
  };
  /** Ids' creation times: `[end - spanMs, end)` in ms. Default `end` 2026-01-01T00:00:00Z, `spanMs` 7 days. */
  ids?: { end?: number; spanMs?: number };
  /** Default string length range (code points). Default 8–32. */
  text?: { min: number; max: number };
  /** Default presence of optional fields. Default 0.5. */
  presence?: number;
  /** The tables to generate (others are not). */
  tables: { readonly [T in TableName<S>]?: SyntheticTable<FieldsOf<S, T>, TableName<S>> };
}

/** A schema: what `defineSchema` returns, or its manifest. */
export type SyntheticSchema = { manifest: SchemaManifest } | SchemaManifest;
/** The table names of a schema (`string` for a bare manifest). */
export type TableName<S> = S extends { manifest: SchemaManifest; tables: infer T } ? keyof T & string : string;
type DocumentOf<S, T extends string> = S extends { manifest: SchemaManifest }
  ? DataModelFromSchema<S> extends infer M
    ? T extends keyof M
      ? M[T] extends { document: infer D }
        ? D
        : SyntheticDoc
      : SyntheticDoc
    : SyntheticDoc
  : SyntheticDoc;
type FieldsOf<S, T extends string> = S extends { manifest: SchemaManifest }
  ? DataModelFromSchema<S> extends infer M
    ? T extends keyof M
      ? M[T] extends { document: infer D }
        ? Omit<D, "_id" | "_creationTime">
        : Record<string, unknown>
      : Record<string, unknown>
    : Record<string, unknown>
  : Record<string, unknown>;

export interface SyntheticTenant {
  readonly index: number;
  readonly key: string;
  /** `<shard kind>:<key>`. */
  readonly shard: string;
}

/** A generated document: Ember's system fields, then the table's fields in schema order. */
export type SyntheticDoc = { _id: string; _creationTime: number } & Record<string, unknown>;

/** One generated row; with a `defineSchema` schema, `doc` is typed by `table` (one of `T`). */
export type SyntheticRow<S = SchemaManifest, T extends TableName<S> = TableName<S>> = {
  [K in T]: {
    shard: string;
    table: K;
    tenant: number;
    /** The row's index in its table and tenant. */
    row: number;
    doc: DocumentOf<S, K>;
  };
}[T];

export interface RowsOptions<T extends string = string, All extends string = string> {
  /** Only these tables (still in dependency order); the rows are typed by them. */
  tables?: readonly T[];
  /** Only these tenants (by index). */
  tenants?: readonly number[];
  /** Rows `[start, end)` of every selected (table, tenant). */
  start?: number;
  end?: number;
  /** Resume: everything after this row (as yielded by an earlier run with the same options). */
  after?: { table: All; tenant: number; row: number };
  /** Check every document (overrides included) against its table's validator; a refused one throws. */
  check?: boolean;
}

/** A config that does not fit the schema (its message names the table and field). */
export class SyntheticConfigError extends Error {
  override name = "SyntheticConfigError";
}

function fail(msg: string): never {
  throw new SyntheticConfigError(`synthetic: ${msg}`);
}

// ------------------------------------------------------------------------------------------------ plan internals

const DEFAULT_END = Date.UTC(2026, 0, 1);
const DEFAULT_SPAN = 7 * 24 * 60 * 60 * 1000;
const SALT_ID = 0x1d1d1d1d;
const SALT_COUNT = 0xc0c0c0c0;
const SALT_SCATTER = 0x5ca77e12;
const SALT_TENANTS = 0x7e7a7e7a;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
/** Parents per child-count checkpoint (random access into a `children` table). */
const CHECKPOINT_EVERY = 1024;
/** Tenants whose checkpoints a `children` table keeps (least recently used out first). */
const CHECKPOINT_TENANTS = 64;
/** `@example.com`, `https://example.com/`: the fixed parts of generated emails and URLs. */
const EMAIL_DOMAIN = "@example.com";
const URL_BASE = "https://example.com/";
const UUID_LENGTH = 36;

const SPEC_KEYS = ["presence", "min", "max", "int", "time", "ref", "weights", "probability", "values"] as const;
/** The spec keys each kind takes (besides `presence` and `values`; a union takes its members' keys too). */
const KIND_KEYS: Readonly<Record<Shape["kind"], readonly string[]>> = {
  string: ["min", "max"],
  number: ["min", "max", "int", "time"],
  int64: ["min", "max"],
  boolean: ["probability"],
  null: [],
  bytes: ["min", "max"],
  file: [],
  blob: ["min", "max"],
  // Quoted: `bun run lint:any` would read a bare `any:` key as the type.
  "any": ["min", "max"],
  id: ["ref"],
  literal: [],
  array: ["min", "max"],
  record: ["min", "max"],
  object: [],
  union: ["weights"],
};

type Gen = (rng: Rng, row: RowState) => unknown;
type RowState = { tenant: number; ordinal: number };
type Slot = { ordinal: number; micros: number; parentRow: number; child: number; parentMicros: number };

type FieldPlan = {
  name: string;
  hash: number;
  role: "shard" | "link" | "override" | "gen";
  optional: boolean;
  presence: number;
  gen?: Gen;
  override?: (ctx: SyntheticContext) => unknown;
};

type CountSampler = { min: number; max: number; sample: (rng: Rng) => number };

type TablePlan = {
  name: string;
  idPrefix: string;
  hash: number;
  document: Shape;
  fields: FieldPlan[];
  hasOverrides: boolean;
  /** Rows per tenant (a `rows` table). */
  rows?: number[];
  children?: { of: TablePlan; field: string; count: CountSampler };
  /** µs between consecutive ids per tenant (rows: between rows; children: between siblings). */
  gap: number[];
  refs: Set<string>;
  /** Children per tenant (a `children` table), once counted. */
  counts: Map<number, number>;
  /** Children before every CHECKPOINT_EVERY-th parent, per tenant (LRU, at most CHECKPOINT_TENANTS tenants). */
  checkpoints: Map<number, Float64Array>;
};

/**
 * Builds a synthetic data set from a schema and a shape config. Nothing is generated until `rows()` (or `doc()`) is
 * called; config errors throw here, naming the table and field (`SyntheticConfigError`).
 */
export function synthetic<S extends SyntheticSchema>(schema: S, config: SyntheticConfig<S>): SyntheticData<S> {
  return new SyntheticData<S>(manifestOf(schema), config as unknown as SyntheticConfig<SchemaManifest>);
}

function manifestOf(schema: SyntheticSchema): SchemaManifest {
  const m = "manifest" in schema && schema.manifest && typeof schema.manifest === "object" ? schema.manifest : (schema as SchemaManifest);
  if (!m || typeof m !== "object" || !m.tables) fail("expected a schema (defineSchema(...)) or its manifest");
  return m;
}

const isInt = (x: unknown, min = 0): x is number => Number.isSafeInteger(x) && (x as number) >= min;
const isObject = (x: unknown): boolean => typeof x === "object" && x !== null && !Array.isArray(x);

export class SyntheticData<S extends SyntheticSchema = SchemaManifest> {
  /** Tables in generation order: parents before children. */
  readonly tables: readonly TableName<S>[];
  readonly tenants: readonly SyntheticTenant[];
  private readonly plans = new Map<string, TablePlan>();
  // One generator per purpose, so nested use (a reference's id, a parent's child count) never moves a field's stream.
  private readonly fieldRng = new Rng();
  private readonly idRng = new Rng();
  private readonly countRng = new Rng();
  private readonly zipfs = new Map<string, Zipf>();
  private readonly seedHash: number;
  private readonly endUs: number;
  private readonly spanUs: number;
  private readonly text: { min: number; max: number };
  private readonly presence: number;
  private readonly window: { start: number; end: number };
  private readonly prefixes: Map<string, string>;
  private readonly tableOfId = (id: string): string | undefined => {
    const p = parseId(id);
    return p ? this.prefixes.get(p.prefix) : undefined;
  };

  constructor(
    private readonly manifest: SchemaManifest,
    private readonly config: SyntheticConfig<SchemaManifest>,
  ) {
    if (!config || typeof config !== "object") fail("expected a config object");
    this.prefixes = new Map(Object.entries(manifest.tables).map(([name, tm]) => [tm.idPrefix, name]));
    const seed = config.seed;
    if (typeof seed === "number" ? !Number.isSafeInteger(seed) || seed < 0 : typeof seed !== "string") fail("seed must be a non-negative integer or a string");
    this.seedHash = typeof seed === "number" ? mix(0x5eed5eed, seed) : hashString(seed);
    const end = config.ids?.end ?? DEFAULT_END;
    const span = config.ids?.spanMs ?? DEFAULT_SPAN;
    if (!Number.isSafeInteger(end) || end <= 0) fail("ids.end must be a timestamp in ms");
    if (!Number.isSafeInteger(span) || span <= 0 || span > end) fail("ids.spanMs must be a positive number of ms");
    this.endUs = end * 1000;
    this.spanUs = span * 1000;
    // The ids window as ms timestamps (`time: true`): [end - span, end).
    this.window = { start: end - span, end: end - 1 };
    this.text = config.text ?? { min: 8, max: 32 };
    if (!(isInt(this.text.min) && isInt(this.text.max) && this.text.max >= this.text.min)) fail("text: expected integers 0 <= min <= max");
    this.presence = config.presence ?? 0.5;
    if (!(this.presence >= 0 && this.presence <= 1)) fail("presence must be in [0, 1]");

    // Tenants.
    const t = config.tenants;
    if (!t || !Number.isSafeInteger(t.count) || t.count < 1) fail("tenants.count must be an integer >= 1");
    if (typeof t.shard !== "string" || !t.shard) fail("tenants.shard must be a shard kind");
    const shardDef = manifest.shards?.[t.shard];
    if (manifest.shards && Object.keys(manifest.shards).length && !shardDef) {
      fail(`tenants.shard: ${JSON.stringify(t.shard)} is not a shard of the schema (${Object.keys(manifest.shards).join(", ")})`);
    }
    const weights = this.tenantWeights(t.count, t.sizes);

    // Tables: plans first (counts, children), then fields (which read counts of referenced tables).
    const entries = Object.entries(config.tables ?? {}) as Array<[string, SyntheticTable | undefined]>;
    if (!entries.length) fail("tables: nothing to generate");
    for (const [name, tc] of entries) {
      if (!tc) continue;
      const tm = manifest.tables[name];
      if (!tm) fail(`tables.${name}: no such table in the schema`);
      if (!isObject(tc)) fail(`tables.${name}: expected an object`);
      for (const k of Object.keys(tc)) if (!["rows", "children", "dependsOn", "fields", "overrides"].includes(k)) fail(`tables.${name}.${k}: not a table option (rows, children, dependsOn, fields, overrides)`);
      if (tm.replica) fail(`tables.${name}: a replica table is written by its source, not by the app`);
      if (tm.replicated) fail(`tables.${name}: a .replicated() table is written in global:main only (not per tenant)`);
      if (tm.e2ee?.mode === "required") fail(`tables.${name}: an .e2ee({ mode: "required" }) table stores envelopes, not plaintext documents`);
      // The generator fills the merged fields; a union table's document must match one variant (#245), which needs a
      // variant chosen per row: not generated yet.
      if (tm.variants) fail(`tables.${name}: a union table (defineTable(v.union(...))) is not generated yet: its rows must each match one variant`);
      if (tm.shard && tm.shard.name !== t.shard) fail(`tables.${name}: sharded by ${tm.shard.name}, but tenants.shard is ${t.shard}`);
      if ((tc.rows === undefined) === (tc.children === undefined)) fail(`tables.${name}: give either rows or children`);
      const plan: TablePlan = {
        name,
        idPrefix: tm.idPrefix,
        hash: mix(this.seedHash, hashString(name)),
        document: writeShapeOf(tm),
        fields: [],
        hasOverrides: false,
        gap: [],
        refs: new Set(),
        counts: new Map(),
        checkpoints: new Map(),
      };
      if (tc.rows !== undefined) plan.rows = this.rowsPerTenant(tc.rows, t.count, t.sizes, weights, `tables.${name}.rows`);
      this.plans.set(name, plan);
    }
    for (const [name, tc] of entries) {
      const plan = this.plans.get(name);
      if (!plan || !tc) continue;
      if (tc.dependsOn !== undefined) {
        if (!Array.isArray(tc.dependsOn)) fail(`tables.${name}.dependsOn: expected an array of table names`);
        for (const d of tc.dependsOn as readonly string[]) {
          if (!this.plans.has(d)) fail(`tables.${name}.dependsOn: ${JSON.stringify(d)} is not a generated table`);
          if (d !== name) plan.refs.add(d);
        }
      }
      if (!tc.children) continue;
      const c = tc.children;
      const of = this.plans.get(c.of);
      if (!of) fail(`tables.${name}.children.of: ${JSON.stringify(c.of)} is not a generated table`);
      if (c.of === name) fail(`tables.${name}.children.of: a table cannot be its own parent`);
      const f = manifest.tables[name]!.document.fields[c.field];
      if (!f || !isIdOf(f.shape, c.of)) fail(`tables.${name}.children.field: ${JSON.stringify(c.field)} is not a v.id("${c.of}") field of ${name}`);
      plan.children = { of: of!, field: c.field, count: countSampler(c.count, `tables.${name}.children.count`) };
      plan.refs.add(c.of);
    }
    // Children chains must end at a rows table.
    for (const plan of this.plans.values()) {
      const seen = new Set<string>();
      for (let p: TablePlan | undefined = plan; p?.children; p = p.children.of) {
        if (seen.has(p.name)) fail(`tables.${plan.name}.children: a cycle of children (${[...seen].join(" -> ")})`);
        seen.add(p.name);
      }
    }
    // Gaps (µs between ids), parents first.
    const gapOf = (plan: TablePlan): number[] => {
      if (plan.gap.length) return plan.gap;
      if (plan.rows) {
        plan.gap = plan.rows.map((n) => (n > 0 ? Math.floor(this.spanUs / n) : this.spanUs));
        if (plan.gap.some((g) => g < 1)) fail(`tables.${plan.name}.rows: ${Math.max(...plan.rows)} rows in one tenant do not fit in ids.spanMs (one id per µs per table): raise ids.spanMs`);
      } else {
        const c = plan.children!;
        plan.gap = gapOf(c.of).map((g) => Math.floor(g / (c.count.max + 1)));
        if (plan.gap.some((g, i) => g < 1 && this.hasRows(c.of, i))) {
          fail(`tables.${plan.name}.children: up to ${c.count.max} children per ${c.of.name} row do not fit between its ids (one id per µs per table): raise ids.spanMs`);
        }
      }
      return plan.gap;
    };
    for (const plan of this.plans.values()) gapOf(plan);

    // Tenant keys (a shard keyed by v.id(table) defaults to that table's row 0), checked against the shard key.
    const keyShape = shardDef?.key;
    const keyOf = (i: number): string => {
      const k = t.key;
      if (typeof k === "function") return k(i);
      if (typeof k === "string") return k.replace(/\{i(?::(\d+))?\}/g, (_, w: string | undefined) => (w ? String(i).padStart(Number(w), "0") : String(i)));
      if (k !== undefined) fail("tenants.key: expected a template string or a function");
      if (keyShape?.kind === "id") {
        const kp = this.plans.get(keyShape.table);
        if (!kp || !this.hasRows(kp, i)) fail(`tenants.key: shard ${t.shard} is keyed by v.id("${keyShape.table}"): generate that table (one row per tenant) or give tenants.key`);
        return this.idAt(kp!, i, 0, this.slot(kp!, i, 0).micros);
      }
      return `t${i}`;
    };
    const tenants: SyntheticTenant[] = [];
    const keys = new Set<string>();
    for (let i = 0; i < t.count; i++) {
      const key = keyOf(i);
      if (typeof key !== "string" || !key) fail(`tenants.key: tenant ${i} has no key`);
      if (keys.has(key)) fail(`tenants.key: tenants share the key ${JSON.stringify(key)}`);
      if (keyShape) {
        const res = validate(keyShape, key, { tableOfId: this.tableOfId });
        if (!res.ok) fail(`tenants.key: tenant ${i}'s key ${JSON.stringify(key)} does not match shard ${t.shard}'s key validator: ${res.message}`);
      }
      keys.add(key);
      tenants.push({ index: i, key, shard: `${t.shard}:${key}` });
    }
    this.tenants = tenants;

    // Fields.
    for (const [name, tc] of entries) {
      const plan = this.plans.get(name);
      if (plan && tc) this.compileTable(plan, manifest.tables[name]!, tc);
    }
    this.tables = this.order(entries.map(([n]) => n).filter((n) => this.plans.has(n))) as TableName<S>[];
  }

  /** Rows of `table` in one tenant, or in all. */
  count(table: TableName<S>, tenant?: number): number {
    const plan = this.plan(table);
    if (tenant === undefined) return this.tenants.reduce((s, x) => s + this.countOf(plan, x.index), 0);
    if (!this.tenants[tenant]) fail(`no tenant ${tenant}`);
    return this.countOf(plan, tenant);
  }

  /** Every row of every generated table. */
  total(): number {
    return this.tables.reduce((s, t) => s + this.count(t), 0);
  }

  /** The id of row `row` of `table` in `tenant`. */
  id<T extends TableName<S>>(table: T, tenant: number, row: number): GenericId<T> {
    const plan = this.plan(table);
    this.assertRow(plan, tenant, row);
    return this.idAt(plan, tenant, row, this.slot(plan, tenant, row).micros) as GenericId<T>;
  }

  /** One document, on its own (the same one `rows()` yields). */
  doc<T extends TableName<S>>(table: T, tenant: number, row: number): DocumentOf<S, T> {
    const plan = this.plan(table);
    this.assertRow(plan, tenant, row);
    return this.build(plan, tenant, this.slot(plan, tenant, row)) as DocumentOf<S, T>;
  }

  /**
   * The rows `[start, end)` of `table` (a `children` table) that hang off row `parentRow` of its parent, in `tenant`
   * (`rows({ tables: [table], tenants: [tenant], start, end })` streams them). Costs a checkpoint lookup (see README).
   */
  childRange(table: TableName<S>, tenant: number, parentRow: number): { start: number; end: number } {
    const plan = this.plan(table);
    if (!plan.children) fail(`childRange(): ${plan.name} is not a children table`);
    this.assertRow(plan.children!.of, tenant, parentRow);
    const cp = this.checkpoints(plan, tenant);
    const block = Math.floor(parentRow / CHECKPOINT_EVERY);
    let start = cp[block]!;
    for (let p = block * CHECKPOINT_EVERY; p < parentRow; p++) start += this.childCount(plan, tenant, p);
    return { start, end: start + this.childCount(plan, tenant, parentRow) };
  }

  /**
   * The documents, table by table in dependency order, tenant by tenant, row by row: each (shard, table) is
   * contiguous. Memory stays bounded (nothing is kept between rows), whatever the size. Starting a `children` table
   * past its first row (`start`, `after`) locates the row through its checkpoints (see `doc`).
   */
  *rows<T extends TableName<S> = TableName<S>>(o: RowsOptions<T, TableName<S>> = {}): Generator<SyntheticRow<S, T>> {
    if (!isObject(o)) fail("rows(): expected an options object");
    for (const k of Object.keys(o)) if (!["tables", "tenants", "start", "end", "after", "check"].includes(k)) fail(`rows(): unknown option ${k}`);
    if (o.start !== undefined && !isInt(o.start)) fail("rows(): start must be an integer >= 0");
    if (o.end !== undefined && !isInt(o.end)) fail("rows(): end must be an integer >= 0");
    if (o.start !== undefined && o.end !== undefined && o.start > o.end) fail(`rows(): start (${o.start}) must be <= end (${o.end})`);
    if (o.after !== undefined && !(isObject(o.after) && isInt(o.after.tenant) && isInt(o.after.row))) fail("rows(): after must be { table, tenant, row } with integer tenant and row");
    const only = o.tables as readonly string[] | undefined;
    for (const t of only ?? []) this.plan(t);
    for (const i of o.tenants ?? []) if (!this.tenants[i]) fail(`rows(): no tenant ${i}`);
    const tables = only ? this.tables.filter((t) => only.includes(t)) : this.tables;
    const tenants = o.tenants ? this.tenants.filter((t) => o.tenants!.includes(t.index)) : this.tenants;
    const after = o.after as { table: string; tenant: number; row: number } | undefined;
    let skipping = after !== undefined;
    if (after && (!tables.includes(after.table as TableName<S>) || !tenants.some((t) => t.index === after.tenant))) fail("rows(): `after` is not in the selected tables and tenants");
    for (const table of tables) {
      const plan = this.plans.get(table)!;
      for (const tenant of tenants) {
        let start = o.start ?? 0;
        if (skipping) {
          if (table !== after!.table || tenant.index !== after!.tenant) continue;
          skipping = false;
          start = Math.max(start, after!.row + 1);
        }
        const end = Math.min(this.countOf(plan, tenant.index), o.end ?? Infinity);
        if (start >= end) continue;
        for (const slot of this.slots(plan, tenant.index, start)) {
          if (slot.ordinal >= end) break;
          const row = { shard: tenant.shard, table, tenant: tenant.index, row: slot.ordinal, doc: this.build(plan, tenant.index, slot) } as SyntheticRow<S, T>;
          if (o.check) this.checkDoc(plan, tenant.index, slot.ordinal, row.doc as SyntheticDoc);
          yield row;
        }
      }
    }
  }

  /**
   * Checks one row's document (overrides included) against its table's validator, as `rows({ check: true })` does:
   * a refused document throws a `SyntheticConfigError` naming the table, tenant, row and path. The sinks' `check`.
   */
  checkRow(row: { table: string; tenant: number; row: number; doc: SyntheticDoc }): void {
    this.checkDoc(this.plan(row.table), row.tenant, row.row, row.doc);
  }

  // ---------------------------------------------------------------------------------------------- internals

  private plan(table: string): TablePlan {
    const p = this.plans.get(table);
    if (!p) fail(`${JSON.stringify(table)} is not a generated table`);
    return p!;
  }

  private checkDoc(plan: TablePlan, tenant: number, row: number, doc: SyntheticDoc): void {
    const { _id: _, _creationTime: __, ...fields } = doc;
    const res = validate(plan.document, fields, { tableOfId: this.tableOfId });
    if (!res.ok) fail(`tables.${plan.name}: row ${row} of tenant ${tenant} does not pass the table's validator: ${issue(res)}`);
  }

  private assertRow(plan: TablePlan, tenant: number, row: number): void {
    if (!this.tenants[tenant]) fail(`no tenant ${tenant}`);
    if (!Number.isSafeInteger(row) || row < 0 || row >= this.countOf(plan, tenant)) fail(`${plan.name} has no row ${row} in tenant ${tenant}`);
  }

  private countOf(plan: TablePlan, tenant: number): number {
    if (plan.rows) return plan.rows[tenant] ?? 0;
    const n = plan.counts.get(tenant);
    if (n !== undefined) return n;
    const cp = this.checkpoints(plan, tenant);
    return cp[cp.length - 1]!;
  }

  /** Whether `plan` has a row in `tenant`, without counting children when every parent has one. */
  private hasRows(plan: TablePlan, tenant: number): boolean {
    if (plan.rows) return (plan.rows[tenant] ?? 0) > 0;
    if (plan.children!.count.min > 0) return this.hasRows(plan.children!.of, tenant);
    return this.countOf(plan, tenant) > 0;
  }

  private childCount(plan: TablePlan, tenant: number, parentRow: number): number {
    return plan.children!.count.sample(this.countRng.seed(mix(mix(mix(plan.hash, tenant), parentRow), SALT_COUNT)));
  }

  /**
   * Children before every CHECKPOINT_EVERY-th parent row, and the total last: one walk over the parents per (table,
   * tenant), memory `parents / CHECKPOINT_EVERY` numbers, kept for the CHECKPOINT_TENANTS most recently used tenants.
   */
  private checkpoints(plan: TablePlan, tenant: number): Float64Array {
    let cp = plan.checkpoints.get(tenant);
    if (cp) {
      plan.checkpoints.delete(tenant);
      plan.checkpoints.set(tenant, cp);
      return cp;
    }
    const parents = this.countOf(plan.children!.of, tenant);
    const blocks = Math.ceil(parents / CHECKPOINT_EVERY);
    cp = new Float64Array(blocks + 1);
    let acc = 0;
    for (let p = 0; p < parents; p++) {
      if (p % CHECKPOINT_EVERY === 0) cp[p / CHECKPOINT_EVERY] = acc;
      acc += this.childCount(plan, tenant, p);
    }
    cp[blocks] = acc;
    plan.counts.set(tenant, acc);
    if (plan.checkpoints.size >= CHECKPOINT_TENANTS) plan.checkpoints.delete(plan.checkpoints.keys().next().value!);
    plan.checkpoints.set(tenant, cp);
    return cp;
  }

  /** The parent of child row `row` and its position among the parent's children (at most CHECKPOINT_EVERY draws). */
  private locate(plan: TablePlan, tenant: number, row: number): { parentRow: number; child: number } {
    const cp = this.checkpoints(plan, tenant);
    // The last block whose first parent starts at or before `row`.
    let lo = 0;
    let hi = cp.length - 2;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (cp[mid]! <= row) lo = mid;
      else hi = mid - 1;
    }
    let acc = cp[lo]!;
    const last = Math.min(this.countOf(plan.children!.of, tenant), (lo + 1) * CHECKPOINT_EVERY);
    for (let p = lo * CHECKPOINT_EVERY; p < last; p++) {
      const c = this.childCount(plan, tenant, p);
      if (row < acc + c) return { parentRow: p, child: row - acc };
      acc += c;
    }
    throw new Error(`synthetic: ${plan.name} row ${row} not found in tenant ${tenant}`);
  }

  /** The id slot (creation µs and parent) of one row. */
  private slot(plan: TablePlan, tenant: number, row: number): Slot {
    const t0 = this.endUs - this.spanUs;
    if (plan.rows) return { ordinal: row, micros: t0 + row * plan.gap[tenant]!, parentRow: -1, child: -1, parentMicros: 0 };
    const { parentRow, child } = this.locate(plan, tenant, row);
    const parentMicros = this.slot(plan.children!.of, tenant, parentRow).micros;
    return { ordinal: row, micros: parentMicros + (child + 1) * plan.gap[tenant]!, parentRow, child, parentMicros };
  }

  /** Slots from row `start` on, in order (children walk their parents' slots: no lookup past the first row). */
  private *slots(plan: TablePlan, tenant: number, start: number): Generator<Slot> {
    const n = this.countOf(plan, tenant);
    if (plan.rows) {
      const t0 = this.endUs - this.spanUs;
      const gap = plan.gap[tenant]!;
      for (let r = start; r < n; r++) yield { ordinal: r, micros: t0 + r * gap, parentRow: -1, child: -1, parentMicros: 0 };
      return;
    }
    if (start >= n) return;
    let p0 = 0;
    let k0 = 0;
    if (start > 0) {
      const s = this.locate(plan, tenant, start);
      p0 = s.parentRow;
      k0 = s.child;
    }
    let ordinal = start;
    const gap = plan.gap[tenant]!;
    for (const parent of this.slots(plan.children!.of, tenant, p0)) {
      const c = this.childCount(plan, tenant, parent.ordinal);
      for (let k = parent.ordinal === p0 ? k0 : 0; k < c; k++) {
        yield { ordinal: ordinal++, micros: parent.micros + (k + 1) * gap, parentRow: parent.ordinal, child: k, parentMicros: parent.micros };
      }
      if (ordinal >= n) return;
    }
  }

  private rowKey(plan: TablePlan, tenant: number, row: number): number {
    return mix(mix(plan.hash, tenant), row);
  }

  private idAt(plan: TablePlan, tenant: number, row: number, micros: number): string {
    const rng = this.idRng.seed(mix(this.rowKey(plan, tenant, row), SALT_ID));
    return makeIdMicros(plan.idPrefix, micros, () => rng.next());
  }

  private build(plan: TablePlan, tenant: number, slot: Slot): SyntheticDoc {
    const key = this.rowKey(plan, tenant, slot.ordinal);
    const id = this.idAt(plan, tenant, slot.ordinal, slot.micros);
    const doc: SyntheticDoc = { _id: id, _creationTime: slot.micros / 1000 };
    const state: RowState = { tenant, ordinal: slot.ordinal };
    const rng = this.fieldRng;
    let parentId: string | undefined;
    if (plan.children) parentId = this.idAt(plan.children.of, tenant, slot.parentRow, slot.parentMicros);
    for (const f of plan.fields) {
      if (f.role === "shard") doc[f.name] = this.tenants[tenant]!.key;
      else if (f.role === "link") doc[f.name] = parentId;
      else if (f.role === "gen") {
        rng.seed(mix(key, f.hash));
        if (f.optional && !(rng.next() < f.presence)) continue;
        doc[f.name] = f.gen!(rng, state);
      }
    }
    if (!plan.hasOverrides) return doc;
    const self = this;
    const ctx: SyntheticContext = {
      random: () => rng.next(),
      int: (min, max) => rng.int(min, max),
      pick: (xs) => rng.pick(xs),
      table: plan.name,
      tenant: this.tenants[tenant]!,
      row: slot.ordinal,
      id,
      creationTime: doc._creationTime,
      ...(plan.children ? { parent: { table: plan.children.of.name, row: slot.parentRow, id: parentId!, child: slot.child } } : {}),
      doc,
      ref: <U extends string>(table: U, row: number) => {
        const target = self.plan(table);
        self.assertRow(target, tenant, row);
        return self.idAt(target, tenant, row, self.slot(target, tenant, row).micros) as GenericId<U>;
      },
      count: (table) => self.countOf(self.plan(table), tenant),
    };
    for (const f of plan.fields) {
      if (f.role !== "override") continue;
      rng.seed(mix(key, f.hash));
      const v = f.override!(ctx);
      if (v !== undefined) doc[f.name] = v;
    }
    // Schema order, whatever order the overrides ran in.
    const out: SyntheticDoc = { _id: doc._id, _creationTime: doc._creationTime };
    for (const f of plan.fields) if (doc[f.name] !== undefined) out[f.name] = doc[f.name];
    return out;
  }

  private order(names: string[]): string[] {
    const out: string[] = [];
    const left = new Set(names);
    while (left.size) {
      const next = [...left].find((n) => [...this.plans.get(n)!.refs].every((r) => r === n || !left.has(r)));
      if (next === undefined) fail(`tables ${[...left].join(", ")} reference each other in a cycle: parents must come first (give one reference an override or presence 0)`);
      out.push(next!);
      left.delete(next!);
    }
    return out;
  }

  private tenantWeights(count: number, sizes: SizeDistribution | undefined): number[] {
    if (sizes === undefined || sizes === "uniform") return new Array<number>(count).fill(1);
    if (!isObject(sizes)) return fail('tenants.sizes: expected "uniform", { zipf } or { weights }');
    if ("zipf" in sizes) {
      for (const k of Object.keys(sizes)) if (k !== "zipf" && k !== "scatter") fail(`tenants.sizes.${k}: not an option of { zipf, scatter }`);
      const s = sizes.zipf;
      if (!(Number.isFinite(s) && s > 0)) fail("tenants.sizes.zipf must be a finite number > 0");
      if (sizes.scatter !== undefined && typeof sizes.scatter !== "boolean") fail("tenants.sizes.scatter must be a boolean");
      const key = mix(this.seedHash, SALT_TENANTS);
      return Array.from({ length: count }, (_, i) => 1 / Math.pow((sizes.scatter ? permute(i, count, key) : i) + 1, s));
    }
    if (!Array.isArray(sizes.weights) || sizes.weights.length !== count) fail(`tenants.sizes.weights: expected ${count} weights (one per tenant)`);
    checkWeights(sizes.weights, "tenants.sizes.weights");
    return [...sizes.weights];
  }

  private rowsPerTenant(r: SyntheticTable["rows"], count: number, sizes: SizeDistribution | undefined, weights: number[], where: string): number[] {
    if (typeof r === "number" || (typeof r === "object" && isObject(r) && Object.keys(r).length === 1 && "total" in r)) {
      const total = typeof r === "number" ? r : (r as { total: unknown }).total;
      if (!isInt(total)) fail(`${where}: expected a non-negative integer`);
      return apportion(total as number, weights);
    }
    if (typeof r === "object" && isObject(r) && Object.keys(r).length === 1 && "perTenant" in r) {
      const per = (r as { perTenant: unknown }).perTenant;
      if (!isInt(per)) fail(`${where}.perTenant: expected a non-negative integer`);
      if (sizes !== undefined) fail(`${where}: { perTenant } is exact in every tenant and does not combine with tenants.sizes: use { total } (or a number)`);
      return new Array<number>(count).fill(per as number);
    }
    return fail(`${where}: expected a number, { total } or { perTenant }`);
  }

  // ---------------------------------------------------------------------------------------------- field compiler

  private compileTable(plan: TablePlan, tm: TableManifest, tc: SyntheticTable): void {
    const specs = tc.fields ?? {};
    if (!isObject(specs)) fail(`tables.${plan.name}.fields: expected an object of field specs by path`);
    const used = new Set<string>();
    const where = (path: string) => `tables.${plan.name}.fields[${JSON.stringify(path)}]`;
    for (const [path, s] of Object.entries(specs)) {
      if (!isObject(s)) fail(`${where(path)}: expected a field spec object`);
      for (const k of Object.keys(s)) if (!(SPEC_KEYS as readonly string[]).includes(k)) fail(`${where(path)}.${k}: not a field spec key (${SPEC_KEYS.join(", ")})`);
    }
    const spec = (path: string): FieldSpec => {
      if (Object.hasOwn(specs, path)) {
        used.add(path);
        return specs[path]!;
      }
      return {};
    };
    const shardPath = tm.shard?.field;
    const linkPath = plan.children?.field;
    for (const p of [shardPath, linkPath]) {
      if (p !== undefined && Object.hasOwn(specs, p)) {
        fail(`${where(p)}: ${p === shardPath ? "the shard field holds the tenant key" : `the children field holds the parent ${plan.children!.of.name} row's id`}: it takes no spec`);
      }
    }
    // A spec on an object holding the shard field (`meta` for `meta.org`) would generate the key's parent itself
    // (its `values` included), so the tenant key would not land there: refused, as on the shard field.
    if (shardPath !== undefined) {
      for (const p of Object.keys(specs)) {
        if (shardPath.startsWith(`${p}.`)) fail(`${where(p)}: holds the shard field ${shardPath}, which the generator fills with the tenant key: it takes no spec (give its other fields specs by path)`);
      }
    }
    const overrides = (tc.overrides ?? {}) as Record<string, ((ctx: SyntheticContext) => unknown) | undefined>;
    if (!isObject(overrides)) fail(`tables.${plan.name}.overrides: expected an object of functions by field`);
    for (const k of Object.keys(overrides)) {
      if (!tm.document.fields[k]) fail(`tables.${plan.name}.overrides.${k}: no such field in ${plan.name}`);
      if (typeof overrides[k] !== "function") fail(`tables.${plan.name}.overrides.${k}: expected a function`);
      if (k === shardPath || shardPath?.startsWith(`${k}.`)) fail(`tables.${plan.name}.overrides.${k}: ${k === shardPath ? "is" : "holds"} the shard field, which the generator fills with the tenant key`);
      if (k === linkPath) fail(`tables.${plan.name}.overrides.${k}: is the children field, which the generator fills with the parent's id`);
    }
    const ctx: CompileCtx = { plan, spec, where, shardPath, neverGenerated: new Set(), optionalAt: new Map() };
    for (const [name, fs] of Object.entries(tm.document.fields)) {
      const s = spec(name);
      noteOptional(ctx, name, fs.optional);
      const presence = fs.optional ? this.presenceOf(s, where(name)) : 1;
      const fp: FieldPlan = { name, hash: hashString(name), role: "gen", optional: fs.optional, presence };
      if (shardPath === name || linkPath === name) {
        fp.role = shardPath === name ? "shard" : "link";
      } else if (overrides[name]) {
        fp.role = "override";
        fp.override = overrides[name];
        plan.hasOverrides = true;
        markSubtree(specs, name, used);
      } else if (fs.optional && s.presence === undefined && s.values === undefined && this.unfillable(fs.shape)) {
        // An optional reference to a table that is not generated, or an optional file: left out.
        fp.presence = 0;
        fp.gen = () => undefined;
        this.checkKeys(fs.shape, s, where(name));
        markSubtree(specs, name, used);
      } else if (fp.presence === 0) {
        fp.gen = () => undefined;
        this.checkKeys(fs.shape, s, where(name));
        markSubtree(specs, name, used);
      } else fp.gen = this.compile(fs.shape, name, ctx);
      plan.fields.push(fp);
    }
    for (const path of Object.keys(specs)) {
      if (!used.has(path)) fail(ctx.neverGenerated.has(path) ? `${where(path)}: the union member is never generated (weight 0)` : `${where(path)}: no such field in ${plan.name}`);
    }
    // `presence` is refused only on a path required in every compiled union member: a member where it is optional reads it.
    for (const [path, optional] of ctx.optionalAt) {
      if (!optional) refusePresence(spec(path), path, where(path));
    }
  }

  private presenceOf(s: FieldSpec, where: string): number {
    const p = s.presence ?? this.presence;
    if (!(typeof p === "number" && p >= 0 && p <= 1)) fail(`${where}.presence must be in [0, 1]`);
    return p;
  }

  /** Whether `shape` cannot be filled without values: a reference to a table that is not generated, or a file. */
  private unfillable(shape: Shape): boolean {
    if (shape.kind === "id") return !this.plans.has(shape.table);
    if (shape.kind === "file") return true;
    if (shape.kind === "union") return shape.members.every((m) => this.unfillable(m));
    return false;
  }

  /** Refuses spec keys that do not apply to the field's type (`values` takes only `weights` and `presence`). */
  private checkKeys(shape: Shape, s: FieldSpec, where: string): void {
    const allowed = new Set<string>(["presence", "values"]);
    if (s.values !== undefined) allowed.add("weights");
    else {
      const add = (sh: Shape): void => {
        for (const k of KIND_KEYS[sh.kind]) allowed.add(k);
        if (sh.kind === "union") for (const m of sh.members) add(m);
      };
      add(shape);
    }
    for (const k of Object.keys(s)) {
      if (!allowed.has(k)) fail(`${where}.${k}: does not apply to ${s.values !== undefined ? "a field with values (only weights and presence do)" : `a ${describeKind(shape)} field`}`);
    }
  }

  /**
   * A field's generator. `member`: the spec of the union this shape is a member of (its keys were checked there,
   * and its `weights` and `values` are the union's).
   */
  private compile(shape: Shape, path: string, ctx: CompileCtx, member?: FieldSpec): Gen {
    // The shard field (possibly nested): the tenant key.
    if (path === ctx.shardPath) return (_rng, row) => this.tenants[row.tenant]!.key;
    const where = ctx.where(path);
    let s: FieldSpec;
    if (member) s = member;
    else {
      s = ctx.spec(path);
      // Array items and record values are always there (their container's `min`/`max` set how many).
      if (path.endsWith("[]") || path.endsWith("{}")) refusePresence(s, path, where);
      this.checkKeys(shape, s, where);
      if (s.values !== undefined) {
        if (!Array.isArray(s.values) || !s.values.length) fail(`${where}.values: expected a non-empty array`);
        const values = s.values;
        values.forEach((x, i) => {
          const res = validate(shape, x, { tableOfId: this.tableOfId });
          if (!res.ok) fail(`${where}.values[${i}]: ${issue(res)}`);
          this.refsOfValue(shape, x, ctx);
        });
        if (s.weights !== undefined) {
          const w = weightsArray(s.weights, values.length, `${where}.weights`);
          const total = w.reduce((a, b) => a + b, 0);
          return (rng) => values[rng.weighted(w, total)];
        }
        return (rng) => rng.pick(values);
      }
    }
    switch (shape.kind) {
      case "string": {
        const c = shape.checks ?? {};
        if (c.pattern !== undefined) fail(`${where}: has a pattern (${c.pattern}): give it values or an override`);
        if (c.format !== undefined) return this.compileFormat(c.format, s, c.minLength, c.maxLength, where);
        const lo = c.minLength ?? Math.min(this.text.min, c.maxLength ?? Infinity);
        const [min, max] = range(s, lo, Math.min(c.maxLength ?? Infinity, Math.max(lo, this.text.max)), where);
        withinChecks(min, max, c.minLength, c.maxLength, where);
        return (rng) => text(rng, rng.int(min, max));
      }
      case "number": {
        const c = shape.checks ?? {};
        if (s.int === false && c.int) fail(`${where}.int: the validator is .int(): int: false would generate values it refuses`);
        if (s.int !== undefined && typeof s.int !== "boolean") fail(`${where}.int must be a boolean`);
        if (s.time !== undefined) {
          if (s.min !== undefined || s.max !== undefined) fail(`${where}: give time or min/max, not both`);
          const w = s.time === true ? this.window : s.time;
          if (!(isObject(w) && Number.isSafeInteger(w.start) && Number.isSafeInteger(w.end) && w.start <= w.end)) fail(`${where}.time: expected true or { start, end } in ms`);
          if ((c.min !== undefined && w.start < c.min) || (c.max !== undefined && w.end > c.max)) {
            fail(`${where}.time: timestamps in [${w.start}, ${w.end}] fall outside the validator's bounds [${c.min ?? "-inf"}, ${c.max ?? "inf"}]`);
          }
          return (rng) => rng.int(w.start, w.end);
        }
        const int = s.int ?? c.int === true;
        if ((s.min !== undefined && typeof s.min !== "number") || (s.max !== undefined && typeof s.max !== "number")) fail(`${where}: number bounds must be numbers`);
        const lo = c.min ?? Math.min(0, (c.max ?? 1000) - 1000);
        const min = s.min !== undefined ? Number(s.min) : s.max !== undefined ? Math.min(lo, Number(s.max)) : lo;
        const max = s.max !== undefined ? Number(s.max) : Math.max(min, Math.min(c.max ?? Infinity, min + 1000));
        if (!Number.isFinite(min) || !Number.isFinite(max) || min > max || (int && Math.ceil(min) > Math.floor(max))) fail(`${where}: expected min <= max (got ${min}, ${max})`);
        withinChecks(min, max, c.min, c.max, where);
        if (int) return (rng) => rng.int(Math.ceil(min), Math.floor(max));
        return (rng) => Math.min(max, Math.max(min, Math.round((min + rng.next() * (max - min)) * 100) / 100));
      }
      case "int64": {
        const big = (x: number | bigint | undefined, d: bigint): bigint => {
          if (x === undefined) return d;
          if (typeof x === "bigint") return x;
          if (typeof x !== "number" || !Number.isSafeInteger(x)) return fail(`${where}: int64 bounds must be integers`);
          return BigInt(x);
        };
        const min = big(s.min, 0n);
        const max = big(s.max, min + 1_000_000n);
        if (min > max) fail(`${where}: min > max`);
        if (min < INT64_MIN || max > INT64_MAX) fail(`${where}: int64 bounds must be within [-2^63, 2^63 - 1]`);
        // Uniform over [min, max] in bigint arithmetic (a range wider than 2^53 does not fit a float): draw the
        // range's bit length in 32-bit words and reject what lands above it.
        const span = max - min;
        const bits = BigInt(span.toString(2).length);
        const mask = (1n << bits) - 1n;
        return (rng) => {
          for (;;) {
            let r = 0n;
            for (let b = 0n; b < bits; b += 32n) r = (r << 32n) | BigInt(Math.floor(rng.next() * 4294967296));
            r &= mask;
            if (r <= span) return min + r;
          }
        };
      }
      case "boolean": {
        const p = s.probability ?? 0.5;
        if (!(typeof p === "number" && p >= 0 && p <= 1)) fail(`${where}.probability must be in [0, 1]`);
        return (rng) => rng.next() < p;
      }
      case "null":
        return () => null;
      case "any":
      case "blob": {
        const [min, max] = range(s, this.text.min, this.text.max, where);
        return (rng) => text(rng, rng.int(min, max));
      }
      case "bytes": {
        const [min, max] = range(s, 8, 32, where);
        return (rng) => {
          const b = new Uint8Array(rng.int(min, max));
          for (let i = 0; i < b.length; i++) b[i] = Math.floor(rng.next() * 256);
          return b;
        };
      }
      case "file":
        return fail(`${where}: a v.file() needs stored files: give it values (storage ids) or an override`);
      case "id":
        return this.compileRef(shape.table, s, where, ctx);
      case "literal": {
        const v = literalValue(shape);
        return () => v;
      }
      case "array": {
        const c = shape.checks ?? {};
        const lo = c.minItems ?? 0;
        const [min, max] = range(s, lo, Math.min(c.maxItems ?? Infinity, Math.max(lo, 3)), where);
        withinChecks(min, max, c.minItems, c.maxItems, where);
        const item = this.compile(shape.item, `${path}[]`, ctx);
        return (rng, row) => {
          const n = rng.int(min, max);
          const out: unknown[] = new Array(n);
          for (let i = 0; i < n; i++) out[i] = item(rng, row);
          return out;
        };
      }
      case "record": {
        const [min, max] = range(s, 0, 3, where);
        const value = this.compile(shape.value, `${path}{}`, ctx);
        return (rng, row) => {
          const n = rng.int(min, max);
          const out: Record<string, unknown> = {};
          for (let i = 0; i < n; i++) out[`k${i}`] = value(rng, row);
          return out;
        };
      }
      case "object":
        return this.compileObject(shape, path, ctx);
      case "union": {
        const members = shape.members;
        let w: number[];
        // A nested union's members are weighted evenly (the weights belong to the outer union).
        if (member || s.weights === undefined) w = members.map(() => 1);
        else if (Array.isArray(s.weights)) w = weightsArray(s.weights, members.length, `${where}.weights`);
        else {
          const rec = s.weights as Readonly<Record<string, number>>;
          if (!isObject(rec)) fail(`${where}.weights: expected an array (by member) or a record (by literal value)`);
          const names = members.map(memberName);
          for (let i = 0; i < names.length; i++) {
            const j = names.indexOf(names[i], i + 1);
            if (names[i] !== undefined && j >= 0) fail(`${where}.weights: members ${i} and ${j} share the key ${JSON.stringify(names[i])} (${describeMember(members[i]!)} and ${describeMember(members[j]!)}): weight them by index`);
          }
          for (const k of Object.keys(rec)) if (!names.includes(k)) fail(`${where}.weights: ${JSON.stringify(k)} is not a member (${names.filter((n) => n !== undefined).join(", ")})`);
          w = names.map((n) => (n !== undefined && Object.hasOwn(rec, n) ? rec[n]! : 0));
          checkWeights(w, `${where}.weights`);
        }
        // Members never drawn are not compiled (a weight of 0 can leave out a member that cannot be generated).
        const inherited: FieldSpec = { ...s };
        delete inherited.weights;
        delete inherited.values;
        const gens = members.map((m, i) => (w[i]! > 0 ? this.compile(m, path, ctx, inherited) : undefined));
        // Their nested paths are real but never read: a spec there says so instead of "no such field".
        members.forEach((m, i) => w[i] === 0 && subPaths(m, path, ctx.neverGenerated));
        const total = w.reduce((a, b) => a + b, 0);
        return (rng, row) => gens[rng.weighted(w, total)]!(rng, row);
      }
    }
  }

  /** `.email()`, `.url()`, `.uuid()`: lengths clamped into the validator's and the spec's bounds, or refused. */
  private compileFormat(format: "email" | "url" | "uuid", s: FieldSpec, cmin: number | undefined, cmax: number | undefined, where: string): Gen {
    let lo = cmin ?? 0;
    let hi = cmax ?? Infinity;
    if (s.min !== undefined || s.max !== undefined) {
      const [smin, smax] = range(s, lo, Number.isFinite(hi) ? hi : Number.MAX_SAFE_INTEGER, where);
      withinChecks(smin, smax, cmin, cmax, where);
      lo = Math.max(lo, smin);
      hi = Math.min(hi, smax);
    }
    if (format === "uuid") {
      if (lo > UUID_LENGTH || hi < UUID_LENGTH) fail(`${where}: a UUID has ${UUID_LENGTH} characters, outside the length bounds [${lo}, ${hi}]`);
      return uuid;
    }
    // A fixed part, and a variable one ([a-z0-9], starting with a letter) whose length lands in [lo, hi].
    const fixed = format === "email" ? EMAIL_DOMAIN : URL_BASE;
    const vmin = Math.max(format === "email" ? 1 : 0, lo - fixed.length);
    const vmax = Math.min(64, hi - fixed.length);
    if (vmin > vmax) fail(`${where}: the generated ${format}s (${fixed}, ${format === "email" ? "1" : "0"} to 64 more characters) cannot fit the length bounds [${lo}, ${hi}]`);
    const dmin = Math.min(Math.max(format === "email" ? 6 : 4, vmin), vmax);
    const dmax = Math.max(Math.min(format === "email" ? 16 : 24, vmax), dmin);
    return format === "email" ? (rng) => `${token(rng, rng.int(dmin, dmax))}${EMAIL_DOMAIN}` : (rng) => `${URL_BASE}${token(rng, rng.int(dmin, dmax))}`;
  }

  private compileObject(shape: ObjectShape, prefix: string, ctx: CompileCtx): Gen {
    const fields: Array<{ name: string; optional: boolean; presence: number; gen: Gen }> = [];
    for (const [name, fs] of Object.entries(shape.fields) as Array<[string, FieldShape]>) {
      const path = `${prefix}.${name}`;
      if (path === ctx.shardPath) {
        fields.push({ name, optional: false, presence: 1, gen: this.compile(fs.shape, path, ctx) });
        continue;
      }
      const s = ctx.spec(path);
      noteOptional(ctx, path, fs.optional);
      let presence = fs.optional ? this.presenceOf(s, ctx.where(path)) : 1;
      if (fs.optional && s.presence === undefined && s.values === undefined && this.unfillable(fs.shape)) presence = 0;
      if (presence === 0) this.checkKeys(fs.shape, s, ctx.where(path));
      fields.push({ name, optional: fs.optional, presence, gen: presence > 0 ? this.compile(fs.shape, path, ctx) : () => undefined });
    }
    return (rng, row) => {
      const out: Record<string, unknown> = {};
      for (const f of fields) {
        if (f.optional && !(rng.next() < f.presence)) continue;
        out[f.name] = f.gen(rng, row);
      }
      return out;
    };
  }

  /** The tables the ids in a `values` entry point to are dependencies, as references are. */
  private refsOfValue(shape: Shape, value: unknown, ctx: CompileCtx): void {
    const out: string[] = [];
    idTables(shape, value, out, this.tableOfId);
    for (const t of out) {
      if (!this.plans.has(t)) continue;
      if (t !== ctx.plan.name) ctx.plan.refs.add(t);
    }
  }

  private compileRef(table: string, s: FieldSpec, where: string, ctx: CompileCtx): Gen {
    const target = this.plans.get(table);
    if (!target) return fail(`${where}: references ${table}, which is not generated: add it to tables, or give the field an override`);
    if (table !== ctx.plan.name) ctx.plan.refs.add(table);
    const dist = s.ref ?? "uniform";
    const zipfOk = typeof dist === "object" && isObject(dist) && Number.isFinite(dist.zipf) && (dist.zipf as number) > 0 && Object.keys(dist).every((k) => k === "zipf" || k === "scatter") && (dist.scatter === undefined || typeof dist.scatter === "boolean");
    if (dist !== "uniform" && dist !== "sequential" && !zipfOk) fail(`${where}.ref: expected "uniform", "sequential" or { zipf: s (finite, > 0), scatter?: boolean }`);
    // Every tenant this table has rows in must have a row to reference (found here, not mid-stream).
    for (const tenant of this.tenants) {
      if (this.hasRows(ctx.plan, tenant.index) && !this.hasRows(target, tenant.index)) {
        fail(`${where}: references ${table}, which has no rows in tenant ${tenant.index} (${tenant.key}): give ${table} rows there, or the field presence 0 or an override`);
      }
    }
    const self = this;
    const scatter = typeof dist === "object" && dist.scatter === true;
    const pickIndex = (rng: Rng, row: RowState, n: number): number => {
      if (dist === "uniform") return Math.floor(rng.next() * n);
      if (dist === "sequential") return row.ordinal % n;
      const rank = self.zipf(n, dist.zipf).sample(rng);
      return scatter ? permute(rank, n, mix(mix(target.hash, row.tenant), SALT_SCATTER)) : rank;
    };
    return (rng, row) => {
      const n = self.countOf(target, row.tenant);
      const idx = pickIndex(rng, row, n);
      return self.idAt(target, row.tenant, idx, self.slot(target, row.tenant, idx).micros);
    };
  }

  private zipf(n: number, s: number): Zipf {
    const key = `${n}:${s}`;
    let z = this.zipfs.get(key);
    if (!z) {
      if (this.zipfs.size > 256) this.zipfs.clear();
      this.zipfs.set(key, (z = new Zipf(n, s)));
    }
    return z;
  }
}

type CompileCtx = {
  plan: TablePlan;
  spec: (path: string) => FieldSpec;
  where: (path: string) => string;
  shardPath: string | undefined;
  /** Paths only inside union members of weight 0 (never compiled). */
  neverGenerated: Set<string>;
  /** Every compiled field path: whether it is optional in at least one place (union members share paths). */
  optionalAt: Map<string, boolean>;
};

function noteOptional(ctx: CompileCtx, path: string, optional: boolean): void {
  ctx.optionalAt.set(path, ctx.optionalAt.get(path) === true || optional);
}

/** `presence` on a field that is always there would be ignored: refused. */
function refusePresence(s: FieldSpec, path: string, where: string): void {
  if (s.presence !== undefined) fail(`${where}.presence: ${path} is required (not v.optional()): presence applies only to optional fields`);
}

/** Every spec path nested in `shape` at `path` (object fields, `[]` items, `{}` values, through union members). */
function subPaths(shape: Shape, path: string, out: Set<string>): void {
  if (shape.kind === "object") {
    for (const [k, f] of Object.entries(shape.fields) as Array<[string, FieldShape]>) {
      out.add(`${path}.${k}`);
      subPaths(f.shape, `${path}.${k}`, out);
    }
  } else if (shape.kind === "array") {
    out.add(`${path}[]`);
    subPaths(shape.item, `${path}[]`, out);
  } else if (shape.kind === "record") {
    out.add(`${path}{}`);
    subPaths(shape.value, `${path}{}`, out);
  } else if (shape.kind === "union") for (const m of shape.members) subPaths(m, path, out);
}

/** A validation failure as `path: message` (no path for the value itself). */
function issue(res: { path: string; message: string }): string {
  return res.path && res.path !== "$" ? `${res.path}: ${res.message}` : res.message;
}

/** Marks a field's specs (and its nested paths) as used: they are valid paths, ignored because of an override. */
function markSubtree(specs: Readonly<Record<string, FieldSpec>>, name: string, used: Set<string>): void {
  for (const k of Object.keys(specs)) if (k === name || k.startsWith(`${name}.`) || k.startsWith(`${name}[]`) || k.startsWith(`${name}{}`)) used.add(k);
}

function isIdOf(shape: Shape, table: string): boolean {
  return shape.kind === "id" && shape.table === table;
}

/** The tables of the ids inside `value` (which passed `shape`'s validator). */
function idTables(shape: Shape, value: unknown, out: string[], tableOfId: (id: string) => string | undefined): void {
  if (value === undefined || value === null) return;
  switch (shape.kind) {
    case "id":
      out.push(shape.table);
      return;
    case "object":
      for (const [k, f] of Object.entries(shape.fields)) idTables(f.shape, (value as Record<string, unknown>)[k], out, tableOfId);
      return;
    case "array":
      for (const x of value as unknown[]) idTables(shape.item, x, out, tableOfId);
      return;
    case "record":
      for (const x of Object.values(value as Record<string, unknown>)) idTables(shape.value, x, out, tableOfId);
      return;
    case "union":
      for (const m of shape.members) if (validate(m, value, { tableOfId }).ok) return idTables(m, value, out, tableOfId);
      return;
    default:
      return;
  }
}

/** The weights key of a union member: a literal's value, `null`, or undefined (weight it by index instead). */
function memberName(m: Shape): string | undefined {
  if (m.kind === "literal") return String(literalValue(m));
  if (m.kind === "null") return "null";
  return undefined;
}

function describeMember(m: Shape): string {
  if (m.kind === "literal") {
    const x = literalValue(m);
    return `v.literal(${typeof x === "bigint" ? `${x}n` : JSON.stringify(x)})`;
  }
  return `v.${m.kind}()`;
}

function describeKind(shape: Shape): string {
  return shape.kind === "union" ? `union (${shape.members.map((m) => m.kind).join(" | ")})` : shape.kind;
}

function checkWeights(w: readonly number[], where: string): void {
  if (w.some((x) => !(typeof x === "number" && x >= 0 && Number.isFinite(x))) || !w.some((x) => x > 0)) fail(`${where}: expected weights >= 0, not all 0`);
}

function weightsArray(w: FieldSpec["weights"], n: number, where: string): number[] {
  if (!Array.isArray(w) || w.length !== n) return fail(`${where}: expected ${n} weights`);
  const out = [...(w as readonly number[])];
  checkWeights(out, where);
  return out;
}

/** A length or count range: the spec's `min`/`max`, else `[lo, hi]` (the validator's bounds and the defaults). */
function range(s: FieldSpec, lo: number, hi: number, where: string): [number, number] {
  const min = s.min !== undefined ? Number(s.min) : s.max !== undefined ? Math.min(lo, Number(s.max)) : lo;
  const max = s.max !== undefined ? Number(s.max) : Math.max(min, hi);
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) fail(`${where}: expected integers 0 <= min <= max (got ${min}, ${max})`);
  return [min, max];
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** A spec's [min, max] must lie inside the validator's own bounds, or the generated values would be refused. */
function withinChecks(min: number, max: number, cmin: number | undefined, cmax: number | undefined, where: string): void {
  if (cmin !== undefined && min < cmin) fail(`${where}: min ${min} is below the validator's minimum ${cmin}`);
  if (cmax !== undefined && max > cmax) fail(`${where}: max ${max} is above the validator's maximum ${cmax}`);
}

function countSampler(c: CountSpec, where: string): CountSampler {
  if (typeof c === "number") {
    if (!isInt(c)) fail(`${where}: expected an integer >= 0`);
    return { min: c, max: c, sample: () => c };
  }
  if (!isObject(c)) return fail(`${where}: expected a number, { min, max } or { values, weights? }`);
  if ("values" in c) {
    if (!Array.isArray(c.values) || !c.values.length || !c.values.every((x) => isInt(x))) fail(`${where}.values: expected integers >= 0`);
    const values = c.values;
    const bounds = { min: Math.min(...values), max: Math.max(...values) };
    if (c.weights !== undefined) {
      const w = weightsArray(c.weights, values.length, `${where}.weights`);
      const total = w.reduce((a, b) => a + b, 0);
      // A value with weight 0 is never drawn: it does not lower the minimum.
      bounds.min = Math.min(...values.filter((_, i) => w[i]! > 0));
      return { ...bounds, sample: (rng) => values[rng.weighted(w, total)]! };
    }
    return { ...bounds, sample: (rng) => rng.pick(values) };
  }
  if (!isInt(c.min) || !isInt(c.max) || c.min > c.max) fail(`${where}: expected integers 0 <= min <= max`);
  return { min: c.min, max: c.max, sample: (rng) => rng.int(c.min, c.max) };
}

/** `n` characters of [a-z0-9], the first a letter. */
function token(rng: Rng, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += i === 0 ? LETTERS[Math.floor(rng.next() * 26)] : ALNUM[Math.floor(rng.next() * 36)];
  return s;
}

/** `n` code points of lowercase words (2–9 letters) separated by spaces. */
function text(rng: Rng, n: number): string {
  let s = "";
  let w = rng.int(2, 9);
  for (let i = 0; i < n; i++) {
    if (w === 0 && i < n - 1 && i > 0) {
      s += " ";
      w = rng.int(2, 9);
    } else {
      s += LETTERS[Math.floor(rng.next() * 26)];
      w = Math.max(0, w - 1);
    }
  }
  return s;
}

function uuid(rng: Rng): string {
  const hex = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < 32; i++) {
    let d = Math.floor(rng.next() * 16);
    if (i === 12) d = 4;
    else if (i === 16) d = 8 | (d & 3);
    s += hex[d];
    if (i === 7 || i === 11 || i === 15 || i === 19) s += "-";
  }
  return s;
}
