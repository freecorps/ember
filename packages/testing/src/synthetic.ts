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
//       customers: { rows: 1_000 },
//       orders: { rows: 50_000, fields: { customerId: { ref: { zipf: 1 } }, status: { weights: { open: 1, paid: 3 } } } },
//       lines: { children: { of: "orders", field: "orderId", count: { min: 1, max: 30 } } },
//     },
//   });
//   for (const batch of loaderBatches(data.rows())) await client.mutation(api.load.batch, batch, { shard: batch.shard });
//
// Ids: `<prefix>_<ULID>` minted with the server's own `makeIdMicros`, the ULID carrying the document's creation time in
// µs (compact storage keys the row by it, PLAN §2). Each table's ids get distinct µs per shard, spread over
// `(ids.end - ids.spanMs, ids.end]`; a child's ids follow its parent's. `ctx.db.insert(table, doc, { id })` takes such an
// id on any table, within the engine's window (`[now - 30 days, now + 60 s]`): set `ids.end` to the load time when
// loading through mutations. A raw import (`ember import ember`, `emberExportZip`) has no window.

import { literalValue, type FieldShape, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { makeIdMicros, type DataModelFromSchema, type SchemaManifest, type TableManifest } from "@freecorps/ember-server";
import { apportion, hashString, mix, Rng, Zipf } from "./synthetic-random.ts";

export { emberExportZip, loaderBatches, type EmberExportZipOptions, type LoaderBatchOptions, type SyntheticBatch } from "./synthetic-sinks.ts";

// ------------------------------------------------------------------------------------------------ config types

/** How references pick their target row: uniformly, round-robin by row (`sequential`), or Zipf (rank 0 hottest). */
export type RefDistribution = "uniform" | "sequential" | { zipf: number };
/** How rows split between tenants: evenly, Zipf by tenant index (tenant 0 largest), or explicit weights. */
export type SizeDistribution = "uniform" | { zipf: number } | { weights: readonly number[] };
/** Children per parent: a fixed number, a uniform integer range, or values with optional weights. */
export type CountSpec = number | { min: number; max: number } | { values: readonly number[]; weights?: readonly number[] };

/**
 * How one field (by dotted path: `a.b`, `items[]` for array items, `tags{}` for record values) is generated. Every
 * key is optional; what does not apply to the field's type is ignored, and paths that match no field are an error.
 */
export interface FieldSpec {
  /** Optional fields: the probability the field is present (default: the config's `presence`, else 0.5). */
  presence?: number;
  /** Numbers and int64: the value range (inclusive). Strings and bytes: the length. Arrays and records: the entries. */
  min?: number | bigint;
  max?: number | bigint;
  /** Numbers: integers only (default: the validator's `.int()`). Floats are rounded to 2 decimals. */
  int?: boolean;
  /** Numbers: a timestamp in ms, uniform in `{ start, end }` (`true`: the ids window). */
  time?: true | { start: number; end: number };
  /** `v.id()` fields: how the referenced row is picked (default `uniform`). */
  ref?: RefDistribution;
  /**
   * Unions: weights by member index (array), or by literal value (record: members not named are never generated).
   * With `values`: weights aligned with `values`.
   */
  weights?: readonly number[] | Readonly<Record<string, number>>;
  /** Booleans: the probability of `true` (default 0.5). */
  probability?: number;
  /** Any type: pick from these values (validated against the field like everything else). */
  values?: readonly unknown[];
}

/** What a per-field override function receives. */
export interface SyntheticContext {
  /** The field's own stream: a float in [0, 1). */
  random(): number;
  /** An integer in [min, max] from the field's stream. */
  int(min: number, max: number): number;
  /** One element of `xs` from the field's stream. */
  pick<T>(xs: readonly T[]): T;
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
  /** The id of row `row` of `table` in this tenant. */
  ref(table: string, row: number): string;
  /** How many rows `table` has in this tenant. */
  count(table: string): number;
}

export interface SyntheticTable<F = Record<string, unknown>, T extends string = string> {
  /** Rows: a number per tenant, `{ perTenant }` (the same), or `{ total }`; split by the tenants' `sizes`. */
  rows?: number | { perTenant: number } | { total: number };
  /** Or: rows hanging off another table, `field` holding the parent's id (a `v.id(of)` field), `count` per parent. */
  children?: { of: T; field: keyof F & string; count: CountSpec };
  /** Generation hints by field path. */
  fields?: Readonly<Record<string, FieldSpec>>;
  /** Top-level fields computed by a function (returning `undefined` leaves an optional field out). */
  overrides?: { readonly [K in keyof F]?: (ctx: SyntheticContext) => F[K] };
}

export interface SyntheticConfig<S = SchemaManifest> {
  /** Everything derives from it: the same seed and config give the same documents, byte for byte. */
  seed: number | string;
  tenants: {
    count: number;
    /** The shard kind every tenant gets (`<shard>:<key>`); tables `.shard()`ed by it get the key in their field. */
    shard: string;
    /**
     * Tenant keys: a template (`{i}` the index, `{i:6}` zero-padded to 6 digits) or a function. Default `t{i}`; a
     * shard keyed by `v.id(table)` defaults to the id of that table's row 0 in the tenant.
     */
    key?: string | ((index: number) => string);
    sizes?: SizeDistribution;
  };
  /** Ids' creation times: `(end - spanMs, end]` in ms. Default `end` 2026-01-01T00:00:00Z, `spanMs` 7 days. */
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
type TableName<S> = S extends { manifest: SchemaManifest; tables: infer T } ? keyof T & string : string;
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

export interface SyntheticRow {
  shard: string;
  table: string;
  tenant: number;
  /** The row's index in its table and tenant. */
  row: number;
  doc: SyntheticDoc;
}

export interface RowsOptions {
  /** Only these tables (still in dependency order). */
  tables?: readonly string[];
  /** Only these tenants (by index). */
  tenants?: readonly number[];
  /** Rows `[start, end)` of every selected (table, tenant). */
  start?: number;
  end?: number;
  /** Resume: everything after this row (as yielded by an earlier run with the same options). */
  after?: { table: string; tenant: number; row: number };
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
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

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

type CountSampler = { max: number; sample: (rng: Rng) => number };

type TablePlan = {
  name: string;
  idPrefix: string;
  hash: number;
  fields: FieldPlan[];
  hasOverrides: boolean;
  /** Rows per tenant (a `rows` table). */
  rows?: number[];
  children?: { of: TablePlan; field: string; count: CountSampler };
  /** µs between consecutive ids per tenant (rows: between rows; children: between siblings). */
  gap: number[];
  refs: Set<string>;
  counts: Map<number, number>;
  cum: Map<number, Float64Array>;
};

/**
 * Builds a synthetic data set from a schema and a shape config. Nothing is generated until `rows()` (or `doc()`) is
 * called; config errors throw here, naming the table and field (`SyntheticConfigError`).
 */
export function synthetic<S extends SyntheticSchema>(schema: S, config: SyntheticConfig<S>): SyntheticData {
  return new SyntheticData(manifestOf(schema), config as unknown as SyntheticConfig<SchemaManifest>);
}

function manifestOf(schema: SyntheticSchema): SchemaManifest {
  const m = "manifest" in schema && schema.manifest && typeof schema.manifest === "object" ? schema.manifest : (schema as SchemaManifest);
  if (!m || typeof m !== "object" || !m.tables) fail("expected a schema (defineSchema(...)) or its manifest");
  return m;
}

export class SyntheticData {
  /** Tables in generation order: parents before children. */
  readonly tables: readonly string[];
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

  constructor(
    private readonly manifest: SchemaManifest,
    private readonly config: SyntheticConfig<SchemaManifest>,
  ) {
    if (!config || typeof config !== "object") fail("expected a config object");
    const seed = config.seed;
    if (typeof seed === "number" ? !Number.isSafeInteger(seed) || seed < 0 : typeof seed !== "string") fail("seed must be a non-negative integer or a string");
    this.seedHash = typeof seed === "number" ? mix(0x5eed5eed, seed) : hashString(seed);
    const end = config.ids?.end ?? DEFAULT_END;
    const span = config.ids?.spanMs ?? DEFAULT_SPAN;
    if (!Number.isSafeInteger(end) || end <= 0) fail("ids.end must be a timestamp in ms");
    if (!Number.isSafeInteger(span) || span <= 0 || span > end) fail("ids.spanMs must be a positive number of ms");
    this.endUs = end * 1000;
    this.spanUs = span * 1000;
    this.window = { start: end - span, end };
    this.text = config.text ?? { min: 8, max: 32 };
    if (!(this.text.min >= 0 && this.text.max >= this.text.min)) fail("text: expected 0 <= min <= max");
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
    const weights = tenantWeights(t.count, t.sizes);

    // Tables: plans first (counts, children), then fields (which read counts of referenced tables).
    const entries = Object.entries(config.tables ?? {}) as Array<[string, SyntheticTable | undefined]>;
    if (!entries.length) fail("tables: nothing to generate");
    for (const [name, tc] of entries) {
      if (!tc) continue;
      const tm = manifest.tables[name];
      if (!tm) fail(`tables.${name}: no such table in the schema`);
      if (tm.replica) fail(`tables.${name}: a replica table is written by its source, not by the app`);
      if (tm.replicated) fail(`tables.${name}: a .replicated() table is written in global:main only (not per tenant)`);
      if (tm.e2ee?.mode === "required") fail(`tables.${name}: an .e2ee({ mode: "required" }) table stores envelopes, not plaintext documents`);
      if (tm.shard && tm.shard.name !== t.shard) fail(`tables.${name}: sharded by ${tm.shard.name}, but tenants.shard is ${t.shard}`);
      if ((tc.rows === undefined) === (tc.children === undefined)) fail(`tables.${name}: give either rows or children`);
      const plan: TablePlan = {
        name,
        idPrefix: tm.idPrefix,
        hash: mix(this.seedHash, hashString(name)),
        fields: [],
        hasOverrides: false,
        gap: [],
        refs: new Set(),
        counts: new Map(),
        cum: new Map(),
      };
      if (tc.rows !== undefined) {
        const r = tc.rows;
        const total = typeof r === "number" ? r * t.count : "perTenant" in r ? r.perTenant * t.count : r.total;
        if (!Number.isSafeInteger(total) || total < 0) fail(`tables.${name}.rows: expected a non-negative integer`);
        plan.rows = apportion(total, weights);
      }
      this.plans.set(name, plan);
    }
    for (const [name, tc] of entries) {
      const plan = this.plans.get(name);
      if (!plan || !tc?.children) continue;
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
        if (plan.gap.some((g, i) => g < 1 && this.count(c.of.name, i) > 0)) {
          fail(`tables.${plan.name}.children: up to ${c.count.max} children per ${c.of.name} row do not fit between its ids (one id per µs per table): raise ids.spanMs`);
        }
      }
      return plan.gap;
    };
    for (const plan of this.plans.values()) gapOf(plan);

    // Tenant keys (a shard keyed by v.id(table) defaults to that table's row 0).
    const keyShape = shardDef?.key;
    const keyOf = (i: number): string => {
      const k = t.key;
      if (typeof k === "function") return k(i);
      if (typeof k === "string") return k.replace(/\{i(?::(\d+))?\}/g, (_, w: string | undefined) => (w ? String(i).padStart(Number(w), "0") : String(i)));
      if (keyShape?.kind === "id") {
        const kp = this.plans.get(keyShape.table);
        if (!kp || this.count(keyShape.table, i) < 1) fail(`tenants.key: shard ${t.shard} is keyed by v.id("${keyShape.table}"): generate that table (one row per tenant) or give tenants.key`);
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
      keys.add(key);
      tenants.push({ index: i, key, shard: `${t.shard}:${key}` });
    }
    this.tenants = tenants;

    // Fields.
    for (const [name, tc] of entries) {
      const plan = this.plans.get(name);
      if (plan && tc) this.compileTable(plan, manifest.tables[name]!, tc);
    }
    this.tables = this.order(entries.map(([n]) => n).filter((n) => this.plans.has(n)));
  }

  /** Rows of `table` in one tenant, or in all. */
  count(table: string, tenant?: number): number {
    const plan = this.plan(table);
    if (tenant === undefined) return this.tenants.reduce((s, x) => s + this.count(table, x.index), 0);
    if (plan.rows) return plan.rows[tenant] ?? 0;
    let n = plan.counts.get(tenant);
    if (n === undefined) {
      const c = plan.children!;
      n = 0;
      const parents = this.count(c.of.name, tenant);
      for (let p = 0; p < parents; p++) n += this.childCount(plan, tenant, p);
      plan.counts.set(tenant, n);
    }
    return n;
  }

  /** Every row of every generated table. */
  total(): number {
    return this.tables.reduce((s, t) => s + this.count(t), 0);
  }

  /** The id of row `row` of `table` in `tenant`. */
  id(table: string, tenant: number, row: number): string {
    const plan = this.plan(table);
    this.checkRow(plan, tenant, row);
    return this.idAt(plan, tenant, row, this.slot(plan, tenant, row).micros);
  }

  /** One document, on its own (the same one `rows()` yields). */
  doc(table: string, tenant: number, row: number): SyntheticDoc {
    const plan = this.plan(table);
    this.checkRow(plan, tenant, row);
    return this.build(plan, tenant, this.slot(plan, tenant, row));
  }

  /**
   * The documents, table by table in dependency order, tenant by tenant, row by row: each (shard, table) is
   * contiguous. Memory stays bounded (nothing is kept between rows), whatever the size.
   */
  *rows(o: RowsOptions = {}): Generator<SyntheticRow> {
    for (const t of o.tables ?? []) this.plan(t);
    for (const i of o.tenants ?? []) if (!this.tenants[i]) fail(`rows(): no tenant ${i}`);
    const tables = o.tables ? this.tables.filter((t) => o.tables!.includes(t)) : this.tables;
    const tenants = o.tenants ? this.tenants.filter((t) => o.tenants!.includes(t.index)) : this.tenants;
    let skipping = o.after !== undefined;
    if (o.after && (!tables.includes(o.after.table) || !tenants.some((t) => t.index === o.after!.tenant))) fail("rows(): `after` is not in the selected tables and tenants");
    for (const table of tables) {
      const plan = this.plans.get(table)!;
      for (const tenant of tenants) {
        let start = Math.max(0, o.start ?? 0);
        if (skipping) {
          if (table !== o.after!.table || tenant.index !== o.after!.tenant) continue;
          skipping = false;
          start = Math.max(start, o.after!.row + 1);
        }
        const end = Math.min(this.count(table, tenant.index), o.end ?? Infinity);
        if (start >= end) continue;
        for (const slot of this.slots(plan, tenant.index, start)) {
          if (slot.ordinal >= end) break;
          yield { shard: tenant.shard, table, tenant: tenant.index, row: slot.ordinal, doc: this.build(plan, tenant.index, slot) };
        }
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- internals

  private plan(table: string): TablePlan {
    const p = this.plans.get(table);
    if (!p) fail(`${JSON.stringify(table)} is not a generated table`);
    return p!;
  }

  private checkRow(plan: TablePlan, tenant: number, row: number): void {
    if (!this.tenants[tenant]) fail(`no tenant ${tenant}`);
    if (!Number.isSafeInteger(row) || row < 0 || row >= this.count(plan.name, tenant)) fail(`${plan.name} has no row ${row} in tenant ${tenant}`);
  }

  private childCount(plan: TablePlan, tenant: number, parentRow: number): number {
    return plan.children!.count.sample(this.countRng.seed(mix(mix(mix(plan.hash, tenant), parentRow), SALT_COUNT)));
  }

  /** Cumulative children before each parent row (built once per table and tenant, for random access only). */
  private cumulative(plan: TablePlan, tenant: number): Float64Array {
    let cum = plan.cum.get(tenant);
    if (!cum) {
      const parents = this.count(plan.children!.of.name, tenant);
      cum = new Float64Array(parents + 1);
      for (let p = 0; p < parents; p++) cum[p + 1] = cum[p]! + this.childCount(plan, tenant, p);
      plan.cum.set(tenant, cum);
    }
    return cum;
  }

  /** The id slot (creation µs and parent) of one row. */
  private slot(plan: TablePlan, tenant: number, row: number): Slot {
    const t0 = this.endUs - this.spanUs;
    if (plan.rows) return { ordinal: row, micros: t0 + row * plan.gap[tenant]!, parentRow: -1, child: -1, parentMicros: 0 };
    const cum = this.cumulative(plan, tenant);
    // The last parent whose first child is at or before `row`.
    let lo = 0;
    let hi = cum.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid]! <= row) lo = mid;
      else hi = mid - 1;
    }
    const child = row - cum[lo]!;
    const parentMicros = this.slot(plan.children!.of, tenant, lo).micros;
    return { ordinal: row, micros: parentMicros + (child + 1) * plan.gap[tenant]!, parentRow: lo, child, parentMicros };
  }

  /** Slots from row `start` on, in order (children walk their parents' slots: no cumulative array from row 0). */
  private *slots(plan: TablePlan, tenant: number, start: number): Generator<Slot> {
    const n = this.count(plan.name, tenant);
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
      const s = this.slot(plan, tenant, start);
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
      ref: (table, row) => self.id(table, tenant, row),
      count: (table) => self.count(table, tenant),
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

  // ---------------------------------------------------------------------------------------------- field compiler

  private compileTable(plan: TablePlan, tm: TableManifest, tc: SyntheticTable): void {
    const specs = tc.fields ?? {};
    const used = new Set<string>();
    const where = (path: string) => `tables.${plan.name}.fields[${JSON.stringify(path)}]`;
    const spec = (path: string): FieldSpec => {
      if (Object.hasOwn(specs, path)) {
        used.add(path);
        return specs[path]!;
      }
      return {};
    };
    const overrides = (tc.overrides ?? {}) as Record<string, ((ctx: SyntheticContext) => unknown) | undefined>;
    for (const k of Object.keys(overrides)) {
      if (!tm.document.fields[k]) fail(`tables.${plan.name}.overrides.${k}: no such field in ${plan.name}`);
      if (typeof overrides[k] !== "function") fail(`tables.${plan.name}.overrides.${k}: expected a function`);
    }
    const ctx: CompileCtx = { plan, spec, where };
    for (const [name, fs] of Object.entries(tm.document.fields)) {
      const s = spec(name);
      const presence = fs.optional ? this.presenceOf(s, where(name)) : 1;
      const fp: FieldPlan = { name, hash: hashString(name), role: "gen", optional: fs.optional, presence };
      if (tm.shard?.field === name || plan.children?.field === name) {
        fp.role = tm.shard?.field === name ? "shard" : "link";
        markSubtree(specs, name, used);
      } else if (overrides[name]) {
        fp.role = "override";
        fp.override = overrides[name];
        plan.hasOverrides = true;
        markSubtree(specs, name, used);
      } else if (fs.optional && s.presence === undefined && s.values === undefined && this.unfillable(fs.shape)) {
        // An optional reference to a table that is not generated, or an optional file: left out.
        fp.presence = 0;
        fp.gen = () => undefined;
        markSubtree(specs, name, used);
      } else if (fp.presence === 0) {
        fp.gen = () => undefined;
        markSubtree(specs, name, used);
      } else fp.gen = this.compile(fs.shape, name, ctx);
      plan.fields.push(fp);
    }
    for (const path of Object.keys(specs)) if (!used.has(path)) fail(`${where(path)}: no such field in ${plan.name}`);
  }

  private presenceOf(s: FieldSpec, where: string): number {
    const p = s.presence ?? this.presence;
    if (!(p >= 0 && p <= 1)) fail(`${where}.presence must be in [0, 1]`);
    return p;
  }

  /** Whether `shape` cannot be filled without values: a reference to a table that is not generated, or a file. */
  private unfillable(shape: Shape): boolean {
    if (shape.kind === "id") return !this.plans.has(shape.table);
    if (shape.kind === "file") return true;
    if (shape.kind === "union") return shape.members.every((m) => this.unfillable(m));
    return false;
  }

  private compile(shape: Shape, path: string, ctx: CompileCtx): Gen {
    const s = ctx.spec(path);
    const where = ctx.where(path);
    if (s.values !== undefined) {
      if (!Array.isArray(s.values) || !s.values.length) fail(`${where}.values: expected a non-empty array`);
      const values = s.values;
      if (s.weights !== undefined) {
        const w = weightsArray(s.weights, values.length, `${where}.weights`);
        const total = w.reduce((a, b) => a + b, 0);
        return (rng) => values[rng.weighted(w, total)];
      }
      return (rng) => rng.pick(values);
    }
    switch (shape.kind) {
      case "string": {
        const c = shape.checks ?? {};
        if (c.pattern !== undefined) fail(`${where}: has a pattern (${c.pattern}): give it values or an override`);
        if (c.format === "email") return (rng) => `${word(rng, 3, 10)}.${rng.int(0, 99_999)}@example.com`;
        if (c.format === "url") return (rng) => `https://example.com/${word(rng, 3, 12)}/${rng.int(0, 99_999)}`;
        if (c.format === "uuid") return uuid;
        const lo = c.minLength ?? Math.min(this.text.min, c.maxLength ?? Infinity);
        const [min, max] = range(s, lo, Math.min(c.maxLength ?? Infinity, Math.max(lo, this.text.max)), where);
        withinChecks(min, max, c.minLength, c.maxLength, where);
        return (rng) => text(rng, rng.int(min, max));
      }
      case "number": {
        const c = shape.checks ?? {};
        if (s.time !== undefined) {
          const w = s.time === true ? this.window : s.time;
          if (!(Number.isSafeInteger(w.start) && Number.isSafeInteger(w.end) && w.start <= w.end)) fail(`${where}.time: expected { start, end } in ms`);
          return (rng) => rng.int(w.start, w.end);
        }
        const int = s.int ?? c.int === true;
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
          if (typeof x === "number" && !Number.isSafeInteger(x)) return fail(`${where}: int64 bounds must be integers`);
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
        if (!(p >= 0 && p <= 1)) fail(`${where}.probability must be in [0, 1]`);
        return (rng) => rng.next() < p;
      }
      case "null":
        return () => null;
      case "any": {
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
        if (s.weights === undefined) w = members.map(() => 1);
        else if (Array.isArray(s.weights)) w = weightsArray(s.weights, members.length, `${where}.weights`);
        else {
          const rec = s.weights as Readonly<Record<string, number>>;
          const names = members.map(memberName);
          for (const k of Object.keys(rec)) if (!names.includes(k)) fail(`${where}.weights: ${JSON.stringify(k)} is not a member (${names.filter((n) => n !== undefined).join(", ")})`);
          w = names.map((n) => (n !== undefined && Object.hasOwn(rec, n) ? rec[n]! : 0));
          checkWeights(w, `${where}.weights`);
        }
        // Members never drawn are not compiled (a weight of 0 can leave out a member that cannot be generated).
        const gens = members.map((m, i) => (w[i]! > 0 ? this.compile(m, path, ctx) : undefined));
        const total = w.reduce((a, b) => a + b, 0);
        return (rng, row) => gens[rng.weighted(w, total)]!(rng, row);
      }
    }
  }

  private compileObject(shape: ObjectShape, prefix: string, ctx: CompileCtx): Gen {
    const fields: Array<{ name: string; optional: boolean; presence: number; gen: Gen }> = [];
    for (const [name, fs] of Object.entries(shape.fields) as Array<[string, FieldShape]>) {
      const path = `${prefix}.${name}`;
      const s = ctx.spec(path);
      let presence = fs.optional ? this.presenceOf(s, ctx.where(path)) : 1;
      if (fs.optional && s.presence === undefined && s.values === undefined && this.unfillable(fs.shape)) presence = 0;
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

  private compileRef(table: string, s: FieldSpec, where: string, ctx: CompileCtx): Gen {
    const target = this.plans.get(table);
    if (!target) return fail(`${where}: references ${table}, which is not generated: add it to tables, or give the field an override`);
    if (table !== ctx.plan.name) ctx.plan.refs.add(table);
    const dist = s.ref ?? "uniform";
    const self = this;
    const pickIndex = (rng: Rng, row: RowState, n: number): number => {
      if (dist === "uniform") return Math.floor(rng.next() * n);
      if (dist === "sequential") return row.ordinal % n;
      return self.zipf(n, dist.zipf).sample(rng);
    };
    if (dist !== "uniform" && dist !== "sequential" && !(typeof dist === "object" && dist.zipf > 0)) fail(`${where}.ref: expected "uniform", "sequential" or { zipf: s > 0 }`);
    return (rng, row) => {
      const n = self.count(table, row.tenant);
      if (n < 1) return fail(`${where}: ${table} has no rows in tenant ${row.tenant} to reference`);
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

type CompileCtx = { plan: TablePlan; spec: (path: string) => FieldSpec; where: (path: string) => string };

/** Marks a field's specs (and its nested paths) as used: they are valid paths, ignored because of an override. */
function markSubtree(specs: Readonly<Record<string, FieldSpec>>, name: string, used: Set<string>): void {
  for (const k of Object.keys(specs)) if (k === name || k.startsWith(`${name}.`) || k.startsWith(`${name}[]`) || k.startsWith(`${name}{}`)) used.add(k);
}

function isIdOf(shape: Shape, table: string): boolean {
  return shape.kind === "id" && shape.table === table;
}

/** The weights key of a union member: a literal's value, `null`, or undefined (weight it by index instead). */
function memberName(m: Shape): string | undefined {
  if (m.kind === "literal") return String(literalValue(m));
  if (m.kind === "null") return "null";
  return undefined;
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

function tenantWeights(count: number, sizes: SizeDistribution | undefined): number[] {
  if (sizes === undefined || sizes === "uniform") return new Array<number>(count).fill(1);
  if ("zipf" in sizes) {
    if (!(sizes.zipf > 0)) fail("tenants.sizes.zipf must be > 0");
    return Array.from({ length: count }, (_, i) => 1 / Math.pow(i + 1, sizes.zipf));
  }
  if (!Array.isArray(sizes.weights) || sizes.weights.length !== count) fail(`tenants.sizes.weights: expected ${count} weights (one per tenant)`);
  checkWeights(sizes.weights, "tenants.sizes.weights");
  return [...sizes.weights];
}

function countSampler(c: CountSpec, where: string): CountSampler {
  const int = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
  if (typeof c === "number") {
    if (!int(c)) fail(`${where}: expected an integer >= 0`);
    return { max: c, sample: () => c };
  }
  if ("values" in c) {
    if (!Array.isArray(c.values) || !c.values.length || !c.values.every(int)) fail(`${where}.values: expected integers >= 0`);
    const values = c.values;
    if (c.weights !== undefined) {
      const w = weightsArray(c.weights, values.length, `${where}.weights`);
      const total = w.reduce((a, b) => a + b, 0);
      return { max: Math.max(...values), sample: (rng) => values[rng.weighted(w, total)]! };
    }
    return { max: Math.max(...values), sample: (rng) => rng.pick(values) };
  }
  if (!int(c.min) || !int(c.max) || c.min > c.max) fail(`${where}: expected integers 0 <= min <= max`);
  return { max: c.max, sample: (rng) => rng.int(c.min, c.max) };
}

function word(rng: Rng, min: number, max: number): string {
  let s = "";
  for (let n = rng.int(min, max); n > 0; n--) s += LETTERS[Math.floor(rng.next() * 26)];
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
