// Materialized aggregates (PLAN §19): `defineTable(...).aggregate(name, { by, count, sum?, min?, max? })`.
//
// Stored as an index kind ("aggregate") so the migration planner creates, drops and stages them like any index:
//
//   "<table>__<name>"      ("key" BLOB PRIMARY KEY, "count" INTEGER, "v" TEXT)  WITHOUT ROWID
//                          key = encodeKey(group values), v = encodeJson({ sum, min, max })
//   "<table>__<name>__mm"  ("key" BLOB PRIMARY KEY, "n" INTEGER)               WITHOUT ROWID  (only with min/max)
//                          key = encodeKey([field#, ...group values]) ++ encodeKey([value]): a multiset of the
//                          values per (field, group), so removing the current min/max is one index seek
//
// The engine maintains both in the mutation's own transaction (one read + one write per touched group), so reads
// are a single primary-key lookup. Reactivity: every aggregate row that changes is reported as a RowChange of the
// pseudo-table "<table>__<name>" whose docs have `g0..gN` = group values; reads record `db` ranges over index
// "by_group" (fields `g0..gN`) of that pseudo-table.

import {
  compareBytes,
  compareValues,
  concatBytes,
  decodeKey,
  encodeJson,
  decodeJson,
  encodeKey,
  rangeFor,
  shapeAtPath,
  type LowerBound,
  type UpperBound,
  type JSONValue,
  type ObjectShape,
  type Shape,
} from "@freecorps/ember-values";
import { q, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { TABLE_SEP } from "./ids.ts";
import type { IndexKind } from "./indexKinds.ts";
import { fieldOf } from "./layout.ts";
import type { SchemaManifest } from "./schema.ts";
import type { Doc, IndexSpec } from "./types.ts";

export const AGGREGATE_KIND = "aggregate";
export const AGGREGATE_INDEX = "by_group";

export type AggregateOptions = { by: string[]; count?: true; sum?: string[]; min?: string[]; max?: string[] };
export type AggregateConfig = { count: true; sum: string[]; min: string[]; max: string[] };
export type AggregateSpec = IndexSpec & { kind: "aggregate"; config: AggregateConfig };

/** One group's aggregate. `min`/`max` are null while the group has no (non-null) value of that field. */
export type AggregateValue = {
  count: number;
  sum: Record<string, number | bigint>;
  min: Record<string, unknown>;
  max: Record<string, unknown>;
};

export const aggregateTable = (table: string, name: string): string => `${table}__${name}`;

const isNumeric = (s: Shape): boolean =>
  s.kind === "number" || s.kind === "int64" || (s.kind === "union" && s.members.every((m) => m.kind === "null" || isNumeric(m)));
const isInt64 = (s: Shape): boolean => s.kind === "int64" || (s.kind === "union" && s.members.some((m) => m.kind === "int64"));

/** The built-in index kind behind `.aggregate()` (registered by every schema, like search). */
export const aggregateKind: IndexKind<AggregateOptions> = {
  kind: AGGREGATE_KIND,
  method: "aggregateIndex",
  parse(name, cfg, document) {
    if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.by)) throw new Error(`aggregate ${name}: needs { by: [fields] }`);
    if (cfg.by.length > 16) throw new Error(`aggregate ${name}: at most 16 group fields`);
    if (cfg.count !== undefined && cfg.count !== true) throw new Error(`aggregate ${name}: count must be true (it is always kept)`);
    const list = (k: "sum" | "min" | "max"): string[] => {
      const xs = cfg[k] ?? [];
      if (!Array.isArray(xs)) throw new Error(`aggregate ${name}: ${k} must be an array of fields`);
      if (new Set(xs).size !== xs.length) throw new Error(`aggregate ${name}: duplicate field in ${k}`);
      for (const f of xs) {
        const s = f === "_creationTime" ? ({ shape: { kind: "number" }, optional: false } as const) : shapeAtPath(document, f);
        if (!s) throw new Error(`aggregate ${name}: unknown field ${f} in ${k}`);
        if (k === "sum" && !isNumeric(s.shape)) throw new Error(`aggregate ${name}: sum field ${f} must be a number or int64`);
      }
      return [...xs];
    };
    if (new Set(cfg.by).size !== cfg.by.length) throw new Error(`aggregate ${name}: duplicate group field`);
    const config: AggregateConfig = { count: true, sum: list("sum"), min: list("min"), max: list("max") };
    return { kind: AGGREGATE_KIND, name, fields: [...cfg.by], config: config as unknown as JSONValue };
  },
  ddl(layout, spec) {
    const name = aggregateTable(layout.table, spec.name);
    const c = spec.config as unknown as AggregateConfig;
    const objects = [
      { type: "table" as const, name, sql: `CREATE TABLE ${q(name)} ("key" BLOB PRIMARY KEY, "count" INTEGER NOT NULL, "v" TEXT NOT NULL) STRICT, WITHOUT ROWID` },
    ];
    if (c.min.length || c.max.length) {
      objects.push({ type: "table", name: `${name}__mm`, sql: `CREATE TABLE ${q(`${name}__mm`)} ("key" BLOB PRIMARY KEY, "n" INTEGER NOT NULL) STRICT, WITHOUT ROWID` });
    }
    return objects;
  },
  // Aggregate reads never record entries of this kind (they use `db` ranges over the pseudo-table).
  matchesChange: () => true,
};

/** Aggregate specs of a table manifest. */
export const aggregatesOf = (t: { indexes: IndexSpec[] }): AggregateSpec[] =>
  t.indexes.filter((i): i is AggregateSpec => i.kind === AGGREGATE_KIND);

/** The (table, spec) behind an aggregate pseudo-table name, or undefined. */
export function aggregateOfTable(m: SchemaManifest, pseudo: string): { table: string; spec: AggregateSpec } | undefined {
  const i = pseudo.indexOf("__");
  if (i <= 0) return undefined;
  const table = pseudo.slice(0, i);
  const t = m.tables[table];
  const spec = t && aggregatesOf(t).find((a) => a.name === pseudo.slice(i + 2));
  return spec ? { table, spec } : undefined;
}

/**
 * What building it costs (`IndexKind.buildWeight`): a document writes its group's row, with every sum in it, and one for each
 * min/max field. All of them have the group's key, and a min/max row its value: either may be most of the document, so the
 * bytes count more than the rows, and those of the group's row twice. Measured: docs/spikes/local-bench/index-build.ts.
 */
export function aggregateBuildWeight(spec: AggregateSpec): { rows: number; bytes: number } {
  const mm = mmFields(spec).length;
  const written = 1 + mm;
  return { rows: Math.max(1, (written + spec.config.sum.length / 8) / 2), bytes: spec.fields.length || mm ? 1.5 * (written + 1) : 1 };
}

/** Fields of the `by_group` index of an aggregate pseudo-table (the docs reported in RowChanges carry them). */
export const groupFields = (spec: AggregateSpec): string[] => spec.fields.map((_, i) => `g${i}`);

/** Whether the aggregate's sum of `field` is an int64 (bigint) sum. */
export function sumIsInt64(document: ObjectShape, field: string): boolean {
  const s = shapeAtPath(document, field);
  return !!s && isInt64(s.shape);
}

export const emptyAggregate = (spec: AggregateSpec, int64Sums: ReadonlySet<string> = new Set()): AggregateValue => ({
  count: 0,
  sum: Object.fromEntries(spec.config.sum.map((f) => [f, int64Sums.has(f) ? 0n : 0])),
  min: Object.fromEntries(spec.config.min.map((f) => [f, null])),
  max: Object.fromEntries(spec.config.max.map((f) => [f, null])),
});

/** The pseudo-table doc of a group (what RowChanges carry). */
export function aggregateDoc(spec: AggregateSpec, key: Uint8Array, value: AggregateValue): Doc {
  const group = decodeKey(key);
  const doc: Record<string, unknown> = { _id: `agg_${hex(key)}`, _creationTime: 0 };
  spec.fields.forEach((_, i) => (doc[`g${i}`] = group[i]));
  doc.count = value.count;
  doc.sum = value.sum;
  doc.min = value.min;
  doc.max = value.max;
  return doc as Doc;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const asBytes = (x: unknown): Uint8Array => (x instanceof Uint8Array ? x : new Uint8Array(x as ArrayBuffer));

type Exec = (sql: string, ...params: SqlValue[]) => SqlRow[];

// Half a surrogate pair does not come back from a TEXT column as it was written: it reads as U+FFFD (three of them on DO SQLite, one in
// Node). A group is always that of the document *as it is read*, so the engine gives this module such documents only, and a reader's group
// goes through `StoredValue`. Up to 0.13.5 the group of an insert was that of the text as given: a *twin* of the one its documents read as.
// Which documents a twin counts nothing in the database says, so none can be taken out of it (nor could it before): `twinsOf` finds the twin,
// a read adds it up, and a document that leaves the group is refused with the way to build the aggregate anew (`leftByOlder`). So a twin never changes.

/** What reading `field` gives once `value` was written to it. */
export type StoredValue = (field: string, value: unknown) => unknown;

const REPLACEMENT = "\ufffd";
const mayHaveTwin = (x: unknown): x is string => typeof x === "string" && x.includes(REPLACEMENT);

/**
 * What keys of `table` begin with (the last one first): `head` and then values that read as `values` (of `fields`, the first ones of the key), but were
 * written with half a surrogate pair. A key has such a half as ED A0 80 .. ED BF BF, where that of `values` has U+FFFD (EF BF BD, once or three times).
 * So at each U+FFFD a twin goes one of two ways, and all else in it is as in `values`. Each statement takes the next key before; where that key leaves
 * the ways, the next one asks for the last key that may be a twin before it. So keys that share a half and then differ (another text after it, another
 * value of a later field) are passed over at once, however many they are: two statements or so for each half that is there. Texts with U+FFFD itself
 * that begin as `values` do cost one each. A statement walks the key once and copies it a few times, never once per U+FFFD: a text may be all of them.
 */
function twinsOf(exec: Exec, table: string, head: Uint8Array, fields: readonly string[], values: readonly unknown[], stored: StoredValue): Uint8Array[] {
  if (!values.some(mayHaveTwin)) return [];
  const own = concatBytes(head, encodeKey([...values]));
  /** Where `own` has a U+FFFD that may have been a half, and where it goes on after that. */
  const halves = new Map<number, number>();
  let from = head.length;
  values.forEach((x, n) => {
    const end = from + encodeKey([x]).length;
    const asRead = mayHaveTwin(x) ? stored(fields[n]!, "\ud800") : "";
    if (mayHaveTwin(asRead)) {
      const size = 3 * (asRead as string).length;
      const isMark = (i: number) => own[i] === 0xef && own[i + 1] === 0xbf && own[i + 2] === 0xbd;
      for (let i = from; i + size <= end; i++) {
        let k = 0;
        while (k < size && isMark(i + k)) k += 3;
        if (k === size) halves.set(i, i + size);
      }
    }
    from = end;
  });
  if (!halves.size) return [];
  const upTo = (key: Uint8Array, i: number, ...next: number[]) => concatBytes(key.slice(0, i), Uint8Array.from(next));
  // (The first one of the map. A text may have so many that they are no list of arguments, nor each worth a copy of the key.)
  const lo = upTo(own, halves.keys().next().value!, 0xed, 0xa0);
  const out: Uint8Array[] = [];
  let hi: Uint8Array | null = own;
  while (hi) {
    const row: SqlRow | undefined = exec(`SELECT "key" FROM ${table} WHERE "key" >= ? AND "key" < ? ORDER BY "key" DESC LIMIT 1`, lo, hi)[0];
    if (!row) break;
    const near = asBytes(row.key);
    // The last key before `near` that may be a twin is before the first `back` bytes of it: at the last U+FFFD so far, the half that comes before
    // the one in `near`, or (`every`) all halves, where `near` has the U+FFFD itself.
    let back = -1;
    let every = false;
    let i = 0;
    let j = 0;
    for (; j < own.length; i++, j++) {
      const after = halves.get(j);
      if (after !== undefined && near[i] === 0xed && near[i + 1]! >= 0xa0) {
        back = i + 3;
        every = false;
        i += 2;
        j = after - 1;
        continue;
      }
      if (after !== undefined && near[i]! > 0xed) {
        back = i;
        every = true;
      }
      if (near[i] !== own[j]) break;
    }
    // (A tag comes next or the end: with 0xFF the text goes on after a NUL.)
    const found = j === own.length && near[i] !== 0xff;
    if (found) out.push(near.slice(0, i));
    // `near` is past every twin that begins as it does up to here: the last of them has the rest as in `values`.
    if (!found && (j === own.length || near[i]! > own[j]!)) hi = concatBytes(near.slice(0, i), concatBytes(own.slice(j), Uint8Array.of(0xff)));
    else hi = back < 0 ? null : every ? upTo(near, back, 0xee) : upTo(near, back);
  }
  return out;
}

const NO_BYTES = new Uint8Array(0);
/**
 * The repair that always works. (Without the aggregate and then with it does not: a shard that nothing woke in between finds the schema that it has, and
 * `ember deploy` refuses to go back to a schema of before.) A component's table is `mail$items`, and only the component's author names its aggregates.
 */
function rebuild(table: string): string {
  const component = table.split(TABLE_SEP).slice(0, -1).join("/");
  return `Nothing was changed. Build the aggregate anew from the documents: ${component ? `it is part of the component "${component}", which needs a new version with another name for it` : "deploy the schema with another name for it"}`;
}

/** A document leaves a group that has no row. */
const notCounted = (table: string, spec: AggregateSpec): EmberError =>
  new EmberError("SchemaError", `aggregate ${table}.${spec.name}: this document cannot be changed or deleted, because the aggregate does not count it. ${rebuild(table)}`);

/** What is refused where a group is counted under a text that no document is read with. */
const leftByOlder = (table: string, spec: AggregateSpec, what: string): EmberError =>
  new EmberError(
    "SchemaError",
    `aggregate ${table}.${spec.name}: ${what}: a version up to 0.13.5 counted a document with broken text (half a surrogate pair, as of an emoji cut in two) in ${spec.fields.join(" or ")} in a group of its own. ${rebuild(table)}`,
  );

/** `from`, another group's value, into `into`. */
function addValue(spec: AggregateSpec, into: AggregateValue, from: AggregateValue): void {
  into.count += from.count;
  for (const f of spec.config.sum) addSum(f, into, from.sum[f], 1);
  for (const [k, sign] of [["min", -1], ["max", 1]] as const) {
    for (const f of spec.config[k]) {
      const x = from[k][f];
      if (x !== null && x !== undefined && (into[k][f] === null || compareValues(x, into[k][f]) * sign > 0)) into[k][f] = x;
    }
  }
}

/** What maintaining one aggregate needs, worked out once per spec (not per document change). */
type Plan = {
  name: string;
  mmTable: string;
  /** Fields with a min/max multiset (index = field number in the mm key) and their `encodeKey([fi])`. */
  mm: string[];
  mmPrefix: Uint8Array[];
  /** Sum fields then min/max fields: the fields whose values a document contributes. */
  contribution: string[];
  countOnly: boolean;
  int64Sums: ReadonlySet<string>;
};

/**
 * Applies document changes to a table's aggregates. `onChange(spec, key, before, after)` is called with the
 * group's value before and after each step (null = the group row does not exist).
 */
export class AggregateMaintainer {
  constructor(
    private readonly exec: Exec,
    private readonly table: string,
    private readonly document: ObjectShape,
    private readonly onChange?: (spec: AggregateSpec, key: Uint8Array, before: AggregateValue | null, after: AggregateValue | null) => void,
    private readonly stored: StoredValue = (_, x) => x,
  ) {}

  private plans = new Map<AggregateSpec, Plan>();
  private plan(spec: AggregateSpec): Plan {
    let p = this.plans.get(spec);
    if (!p) {
      const name = aggregateTable(this.table, spec.name);
      const mm = mmFields(spec);
      p = {
        name,
        mmTable: q(`${name}__mm`),
        mm,
        mmPrefix: mm.map((_, fi) => encodeKey([fi])),
        contribution: [...spec.config.sum, ...mm],
        countOnly: !spec.config.sum.length && !mm.length,
        int64Sums: new Set(spec.config.sum.filter((f) => sumIsInt64(this.document, f))),
      };
      this.plans.set(spec, p);
    }
    return p;
  }

  /** Moves one document's contribution from `before` to `after` in `spec`. */
  apply(spec: AggregateSpec, before: Doc | null, after: Doc | null): void {
    const plan = this.plan(spec);
    // A patch that leaves the group (same primitives: same key bytes) and the contributed values alone: nothing to
    // encode, read or write. Non-primitive group values go through the key comparison below.
    if (before && after && spec.fields.every((f) => Object.is(fieldOf(before, f), fieldOf(after, f))) && sameContribution(plan, before, after)) return;
    const gb = before && spec.fields.map((f) => fieldOf(before, f));
    const ga = after && spec.fields.map((f) => fieldOf(after, f));
    const kb = gb && encodeKey(gb);
    const ka = ga && encodeKey(ga);
    if (gb && twinsOf(this.exec, q(plan.name), NO_BYTES, spec.fields, gb, this.stored).length) throw leftByOlder(this.table, spec, "this document cannot be changed or deleted");
    if (kb && ka && compareBytes(kb, ka) === 0) {
      if (sameContribution(plan, before!, after!)) return;
      // Same group, other values: one read, the deltas, one write (not a remove and an add of the whole document).
      if (this.move(spec, plan, kb, before!, after!)) return;
    }
    if (kb) this.add(spec, plan, kb, before!, -1);
    if (ka) this.add(spec, plan, ka, after!, 1);
  }

  /**
   * Adds `docs` (none of them counted yet) to `spec`, as `apply(spec, null, doc)` for each in order would, but with
   * one read and one write per group touched (and one write per distinct min/max value) instead of per document:
   * the backfill of a staged aggregate. Sums are added in document order, so the result is the same to the bit.
   */
  addAll(spec: AggregateSpec, docs: readonly Doc[]): void {
    if (!docs.length) return;
    const plan = this.plan(spec);
    const groups = new Map<string, { key: Uint8Array; docs: Doc[] }>();
    for (const doc of docs) {
      const key = encodeKey(spec.fields.map((f) => fieldOf(doc, f)));
      const id = latin1(key);
      const g = groups.get(id);
      if (g) g.docs.push(doc);
      else groups.set(id, { key, docs: [doc] });
    }
    const { name } = plan;
    for (const g of groups.values()) {
      const n = g.docs.length;
      if (plan.countOnly) {
        const row = this.exec(
          `INSERT INTO ${q(name)} ("key", "count", "v") VALUES (?, ?, ?) ON CONFLICT ("key") DO UPDATE SET "count" = "count" + excluded."count" RETURNING "count"`,
          g.key,
          n,
          EMPTY_V,
        )[0]!;
        const count = Number(row.count);
        this.onChange?.(spec, g.key, count > n ? countOnlyValue(count - n) : null, countOnlyValue(count));
        continue;
      }
      const cur = this.read(spec, g.key);
      const next: AggregateValue = cur ? structuredCloneValue(cur) : emptyAggregate(spec, plan.int64Sums);
      next.count += n;
      // Multiset entries per distinct (field, value) of the group, counted, then one upsert each.
      const mm = new Map<string, { k: Uint8Array; n: number }>();
      for (const doc of g.docs) {
        addSums(spec.config.sum, next, doc, 1);
        plan.mm.forEach((f, fi) => {
          const x = fieldOf(doc, f);
          if (x === undefined || x === null) return;
          const k = concatBytes(concatBytes(plan.mmPrefix[fi]!, g.key), encodeKey([x]));
          const id = latin1(k);
          const e = mm.get(id);
          if (e) e.n++;
          else mm.set(id, { k, n: 1 });
          if (f in next.min && (next.min[f] === null || compareValues(x, next.min[f]) < 0)) next.min[f] = x;
          if (f in next.max && (next.max[f] === null || compareValues(x, next.max[f]) > 0)) next.max[f] = x;
        });
      }
      for (const e of mm.values()) {
        this.exec(`INSERT INTO ${plan.mmTable} ("key", "n") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "n" = "n" + excluded."n"`, e.k, e.n);
      }
      this.write(spec, name, g.key, cur, next);
    }
  }

  read(spec: AggregateSpec, key: Uint8Array): AggregateValue | null {
    const row = this.exec(`SELECT "count", "v" FROM ${q(aggregateTable(this.table, spec.name))} WHERE "key" = ?`, key)[0];
    return row ? decodeRow(row) : null;
  }

  /**
   * `before` -> `after` within the group `key` (count unchanged). False when the group row is missing, or holds
   * only this document while one of its sums changes. A group whose value comes out the same (a min/max field moved
   * between non-extreme values, sums whose deltas cancel) is not written.
   */
  private move(spec: AggregateSpec, plan: Plan, key: Uint8Array, before: Doc, after: Doc): boolean {
    // What changed, before any SQL: unchanged fields cost neither a delta nor a multiset step.
    const sums = spec.config.sum.filter((f) => !sameValue(fieldOf(before, f), fieldOf(after, f)));
    const mm: number[] = [];
    plan.mm.forEach((f, fi) => {
      if (!sameValue(fieldOf(before, f), fieldOf(after, f))) mm.push(fi);
    });
    const cur = this.read(spec, key);
    // The group's only document, with a sum changing: rebuilt from empty (a delta would keep a number sum where the
    // new value is an int64, for a `number | int64` field).
    if (!cur || (cur.count === 1 && sums.length)) return false;
    const next = structuredCloneValue(cur);
    addSums(sums, next, before, -1);
    addSums(sums, next, after, 1);
    for (const fi of mm) {
      const f = plan.mm[fi]!;
      // The new value in first: an update past the extreme (a growing max, a shrinking min) then makes the old value a
      // non-extreme one, and its removal needs no seek. The result is the same in either order.
      this.mmStep(plan, key, next, f, fi, fieldOf(after, f), 1);
      this.mmStep(plan, key, next, f, fi, fieldOf(before, f), -1);
    }
    if (encodeV(next) !== encodeV(cur)) this.write(spec, plan.name, key, cur, next);
    return true;
  }

  private add(spec: AggregateSpec, plan: Plan, key: Uint8Array, doc: Doc, sign: 1 | -1): void {
    const { name } = plan;
    if (plan.countOnly) {
      // A count-only aggregate: one statement that says what the group was (no read first).
      if (sign > 0) {
        const row = this.exec(
          `INSERT INTO ${q(name)} ("key", "count", "v") VALUES (?, 1, ?) ON CONFLICT ("key") DO UPDATE SET "count" = "count" + 1 RETURNING "count"`,
          key,
          EMPTY_V,
        )[0]!;
        const count = Number(row.count);
        this.onChange?.(spec, key, count > 1 ? countOnlyValue(count - 1) : null, countOnlyValue(count));
        return;
      }
      // Out of a group with others left: one UPDATE. The group's last document: the UPDATE matches nothing (no
      // write), the row is deleted. Either way one written row, as the read + write it replaces.
      const left = this.exec(`UPDATE ${q(name)} SET "count" = "count" - 1 WHERE "key" = ? AND "count" > 1 RETURNING "count"`, key)[0];
      if (left) {
        const count = Number(left.count);
        this.onChange?.(spec, key, countOnlyValue(count + 1), countOnlyValue(count));
        return;
      }
      const gone = this.exec(`DELETE FROM ${q(name)} WHERE "key" = ? RETURNING "count"`, key)[0];
      if (!gone) throw notCounted(this.table, spec);
      this.onChange?.(spec, key, countOnlyValue(Number(gone.count)), null);
      return;
    }
    const cur = this.read(spec, key);
    if (!cur && sign < 0) throw notCounted(this.table, spec);
    const next: AggregateValue = cur ? structuredCloneValue(cur) : emptyAggregate(spec, plan.int64Sums);
    next.count += sign;
    addSums(spec.config.sum, next, doc, sign);
    // The group's last document out: the row is deleted, so its min/max need no seek (the multiset entries still go).
    const seek = next.count > 0;
    plan.mm.forEach((f, fi) => this.mmStep(plan, key, next, f, fi, fieldOf(doc, f), sign, seek));
    this.write(spec, name, key, cur, next);
  }

  /** One value in or out of a field's min/max multiset, and `next`'s min/max after it (left as is without `seek`). */
  private mmStep(plan: Plan, key: Uint8Array, next: AggregateValue, f: string, fi: number, x: unknown, sign: 1 | -1, seek = true): void {
    if (x === undefined || x === null) return;
    // encodeKey of a tuple is its elements' encodings back to back: [fi, ...group] is encodeKey([fi]) ++ key.
    const prefix = concatBytes(plan.mmPrefix[fi]!, key);
    const k = concatBytes(prefix, encodeKey([x]));
    const { mmTable } = plan;
    if (sign > 0) {
      this.exec(`INSERT INTO ${mmTable} ("key", "n") VALUES (?, 1) ON CONFLICT ("key") DO UPDATE SET "n" = "n" + 1`, k);
      if (f in next.min && (next.min[f] === null || compareValues(x, next.min[f]) < 0)) next.min[f] = x;
      if (f in next.max && (next.max[f] === null || compareValues(x, next.max[f]) > 0)) next.max[f] = x;
      return;
    }
    // Other copies of `x` are left: one written row, and min/max stay as they are (no seek). The last copy: the
    // UPDATE matches nothing and the entry is deleted (one written row, not an update to 0 and then a delete).
    const takeOut = (entry: Uint8Array): "copies left" | "gone" | "none" => {
      if (this.exec(`UPDATE ${mmTable} SET "n" = "n" - 1 WHERE "key" = ? AND "n" > 1 RETURNING "n"`, entry).length) return "copies left";
      return this.exec(`DELETE FROM ${mmTable} WHERE "key" = ? RETURNING "n"`, entry).length ? "gone" : "none";
    };
    let out = takeOut(k);
    // Before 0.12 a zero that only changed its sign kept its first entry (`0` and `-0` have two keys): it is that one.
    if (out === "none" && x === 0) {
      x = Object.is(x, -0) ? 0 : -0;
      out = takeOut(concatBytes(prefix, encodeKey([x])));
    }
    // The same of a text written with half a surrogate pair (`twinsOf`).
    if (out === "none" && mayHaveTwin(x)) {
      const twin = twinsOf(this.exec, mmTable, prefix, [f], [x], this.stored)[0];
      if (twin) {
        x = decodeKey(twin.slice(prefix.length))[0];
        out = takeOut(twin);
      }
    }
    if (out === "copies left" || !seek) return;
    const first = (dir: "ASC" | "DESC"): unknown => {
      const r = this.exec(`SELECT "key" FROM ${mmTable} WHERE "key" > ? AND "key" < ? ORDER BY "key" ${dir} LIMIT 1`, prefix, concatBytes(prefix, Uint8Array.of(0xff)))[0];
      if (!r) return null;
      const parts = decodeKey(asBytes(r.key));
      return parts[parts.length - 1];
    };
    if (f in next.min && next.min[f] !== null && compareValues(x, next.min[f]) === 0) next.min[f] = first("ASC");
    if (f in next.max && next.max[f] !== null && compareValues(x, next.max[f]) === 0) next.max[f] = first("DESC");
  }

  private write(spec: AggregateSpec, name: string, key: Uint8Array, cur: AggregateValue | null, next: AggregateValue): void {
    if (next.count <= 0) {
      this.exec(`DELETE FROM ${q(name)} WHERE "key" = ?`, key);
      this.onChange?.(spec, key, cur, null);
    } else {
      this.exec(
        `INSERT INTO ${q(name)} ("key", "count", "v") VALUES (?, ?, ?) ON CONFLICT ("key") DO UPDATE SET "count" = excluded."count", "v" = excluded."v"`,
        key,
        next.count,
        encodeV(next),
      );
      this.onChange?.(spec, key, cur, next);
    }
  }
}

/** `v` of a count-only group (no sum, min or max). */
const EMPTY_V = encodeJson({ sum: {}, min: {}, max: {} });

/** A count-only group's value (what decoding its row would give, without parsing `v`). */
const countOnlyValue = (count: number): AggregateValue => ({ count, sum: {}, min: {}, max: {} });

/** The stored `v` of a value. */
const encodeV = (v: AggregateValue): string => encodeJson({ sum: v.sum, min: v.min, max: v.max });

/** A document's sums of `fields` in or out of `next` (in place). */
function addSums(fields: readonly string[], next: AggregateValue, doc: Doc, sign: 1 | -1): void {
  for (const f of fields) addSum(f, next, fieldOf(doc, f), sign);
}

function addSum(f: string, next: AggregateValue, x: unknown, sign: 1 | -1): void {
  const s = next.sum[f] ?? 0;
  if (typeof x === "bigint") next.sum[f] = typeof s === "bigint" ? s + BigInt(sign) * x : Number(s) + sign * Number(x);
  else if (typeof x === "number") next.sum[f] = typeof s === "bigint" && Number.isInteger(x) ? s + BigInt(sign * x) : Number(s) + sign * x;
}

/** Fields with a min/max multiset (index = field number in the mm key). */
const mmFields = (spec: AggregateSpec): string[] => [...new Set([...spec.config.min, ...spec.config.max])];

/** Equal as an aggregate sees them (an absent value equals only another absent one). By key: `0` and `-0` have two. */
const sameValue = (x: unknown, y: unknown): boolean => Object.is(x, y) || (x !== undefined && y !== undefined && compareValues(x, y) === 0);

function sameContribution(plan: Plan, a: Doc, b: Doc): boolean {
  for (const f of plan.contribution) if (!sameValue(fieldOf(a, f), fieldOf(b, f))) return false;
  return true;
}

const structuredCloneValue = (v: AggregateValue): AggregateValue => ({ count: v.count, sum: { ...v.sum }, min: { ...v.min }, max: { ...v.max } });

export function decodeRow(row: SqlRow): AggregateValue {
  const v = decodeJson(String(row.v)) as Omit<AggregateValue, "count">;
  return { count: Number(row.count), sum: v.sum ?? {}, min: v.min ?? {}, max: v.max ?? {} };
}

/** Rejects a group tuple of the wrong arity. */
export function checkGroup(spec: AggregateSpec, table: string, group: unknown): unknown[] {
  if (!Array.isArray(group) || group.length !== spec.fields.length) {
    throw new EmberError("QueryError", `aggregate ${table}.${spec.name}: get() needs [${spec.fields.join(", ")}] (${spec.fields.length} values)`);
  }
  return group;
}

// ------------------------------------------------------------------------------------------------ reads

export type AggregateRangeOptions = { order?: "asc" | "desc"; limit?: number };
export type AggregateRow = AggregateValue & { group: unknown[] };

export interface AggregateReadEnv {
  exec: Exec;
  /** Where reads are recorded (queries); null in mutations. */
  readSet: import("./types.ts").ReadSet | null;
  table: string;
  spec: AggregateSpec;
  document: ObjectShape;
  stored: StoredValue;
}

type RangeOp = { op: "eq" | "gt" | "gte" | "lt" | "lte"; field: string; value: unknown };

/** `ctx.db.aggregate(table, name)`. */
export function aggregateReader(env: AggregateReadEnv) {
  const { exec, readSet, table, spec } = env;
  const pseudo = aggregateTable(table, spec.name);
  const int64 = new Set(spec.config.sum.filter((f) => sumIsInt64(env.document, f)));
  const record = (lo: Uint8Array, hi: Uint8Array) => readSet?.push({ table: pseudo, index: AGGREGATE_INDEX, lo, hi, kind: "db" });
  return {
    get(group: unknown[]): AggregateValue {
      const values = checkGroup(spec, table, group).map((x, i) => env.stored(spec.fields[i]!, x));
      const key = encodeKey(values);
      record(key, concatBytes(key, Uint8Array.of(0)));
      const read = (k: Uint8Array) => exec(`SELECT "count", "v" FROM ${q(pseudo)} WHERE "key" = ?`, k)[0];
      const row = read(key);
      const value = row ? decodeRow(row) : emptyAggregate(spec, int64);
      // (No write changes a twin: the group's own key is all that has to be recorded.)
      for (const twin of twinsOf(exec, q(pseudo), NO_BYTES, spec.fields, values, env.stored)) addValue(spec, value, decodeRow(read(twin)!));
      return value;
    },
    range(build?: (q: any) => unknown, opts: AggregateRangeOptions = {}): AggregateRow[] {
      const ops: RangeOp[] = [];
      const b: any = {};
      for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
        b[op] = (field: string, value: unknown) => {
          ops.push({ op, field, value });
          return b;
        };
      }
      build?.(b);
      const eqs: unknown[] = [];
      let lower: LowerBound | undefined;
      let upper: UpperBound | undefined;
      let i = 0;
      for (const o of ops) {
        const expected = spec.fields[i];
        if (o.field !== expected) throw new EmberError("QueryError", `aggregate ${table}.${spec.name}: ${o.op}(${o.field}) must be on ${expected ?? "(no more fields)"}`);
        if (o.op === "eq") {
          if (lower || upper) throw new EmberError("QueryError", `aggregate ${table}.${spec.name}: eq() after a range bound`);
          eqs.push(o.value);
          i++;
        } else if (o.op === "gt" || o.op === "gte") {
          if (lower || upper) throw new EmberError("QueryError", `aggregate ${table}.${spec.name}: only one lower bound, before the upper bound`);
          lower = { op: o.op, value: o.value };
        } else {
          if (upper) throw new EmberError("QueryError", `aggregate ${table}.${spec.name}: only one upper bound`);
          upper = { op: o.op, value: o.value };
        }
      }
      const limit = opts.limit ?? Infinity;
      if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new EmberError("QueryError", "range(): limit must be a non-negative integer");
      const asc = (opts.order ?? "asc") === "asc";
      const asRead = eqs.map((x, n) => env.stored(spec.fields[n]!, x));
      const { lo, hi } = rangeFor(asRead, lower, upper);
      // Groups that an older version made for these texts are listed too, each as it is: all of them come before the others.
      const older = limit === 0 ? [] : twinsOf(exec, q(pseudo), NO_BYTES, spec.fields, asRead, env.stored).map((k) => rangeFor(decodeKey(k), lower, upper));
      const rows: SqlRow[] = [];
      for (const x of asc ? [...older.reverse(), { lo, hi }] : [{ lo, hi }, ...older]) {
        if (rows.length >= limit) break;
        rows.push(
          ...exec(
            `SELECT "key", "count", "v" FROM ${q(pseudo)} WHERE "key" >= ? AND "key" < ? ORDER BY "key" ${asc ? "ASC" : "DESC"}${limit === Infinity ? "" : " LIMIT ?"}`,
            ...(limit === Infinity ? [x.lo, x.hi] : [x.lo, x.hi, limit - rows.length]),
          ),
        );
      }
      // Stopped at the limit: only up to the last group read is covered (like take(n)). (No write changes a group of an older version.)
      let rlo = lo;
      let rhi = hi;
      if (limit === 0) asc ? (rhi = lo) : (rlo = hi);
      else if (rows.length === limit && !older.length) {
        const last = asBytes(rows[rows.length - 1]!.key);
        asc ? (rhi = concatBytes(last, Uint8Array.of(0))) : (rlo = last);
      }
      record(rlo, rhi);
      return rows.map((r) => ({ group: decodeKey(asBytes(r.key)), ...decodeRow(r) }));
    },
  };
}

/** Bytes as a string (one char per byte): a Map key for an encoded group or multiset key. */
const latin1 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode(...b.subarray(i, i + 4096));
  return s;
};
