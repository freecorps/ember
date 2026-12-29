// Old rows that leave the shard (`.retain()`, #222, docs/design/cold-tier.md): the declaration's checks, and the one rule that says
// whether a row is old enough to go. Pure: the engine's writes, the mover and the reads of the archive ask it.

import { compareBytes, encodeKey, fromJSONValue, shapeAtPath, toJSONValue, validate, type JSONValue, type Shape } from "@freecorps/ember-values";
import { aggregatesOf } from "./aggregate.ts";
import { shapeHasBlobs } from "./blobs.ts";
import { isDueField, type DueFieldOf, type DueWhereValue } from "./due.ts";
import { dueAt, dueKeys, type DueKeys } from "./due-state.ts";
import { BLIND_INDEX_PREFIX, E2EE_FIELD } from "./e2ee.ts";
import { fieldOf } from "./layout.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";

/** How long a finished row stays in the shard: `"30d"`, `"12h"`, `"2y"` (365 days a year), or milliseconds. */
export type RetainTime = number | `${number}${"m" | "h" | "d" | "w" | "y"}`;
export type RetainOptions = { hot: RetainTime; by: string; where?: Record<string, unknown>; aggregates?: "hot" };
/** `.retain()`'s options for the documents `Doc`, whose field paths are `Paths`. */
export type RetainOptionsOf<Doc, Paths extends string> = {
  /** How long a row stays after `by`. */
  hot: RetainTime;
  /** The time (ms) that `hot` counts from: a number field, or `_creationTime`. A row without it stays. */
  by: DueFieldOf<Doc, Paths[]>;
  /** What makes a row finished: the value of each of these fields. Rows with other values stay. */
  where?: { [K in Paths]?: DueWhereValue<Doc, K> };
  /** Needed when the group has an `.aggregate()` or a projection reads it: both are then of the rows in the shard, and go down as rows leave. */
  aggregates?: "hot";
};
/** `index`: the db index whose fields begin with those of `where`, then `by`. `hot` in ms. */
export type RetainManifest = { hot: number; by: string; where?: Record<string, JSONValue>; index: string; aggregates?: "hot" };

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000, y: 365 * 86_400_000 };
const OPTIONS: ReadonlySet<string> = new Set(["hot", "by", "where", "aggregates"]);

function hotMs(hot: unknown): number | undefined {
  const m = typeof hot === "string" ? /^(\d+(?:\.\d+)?)([mhdwy])$/.exec(hot) : null;
  const ms = m ? Number(m[1]) * UNIT_MS[m[2]!]! : hot;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The table at the top of `table`'s group (`.within()`): itself when it is within none. */
export function topTable(m: Pick<SchemaManifest, "tables">, table: string): string {
  let at = table;
  for (let w = m.tables[at]?.within; w; w = m.tables[at]?.within) at = w.table;
  return at;
}

/** Checks every `.retain()` of a schema and writes it in the manifests. After `resolveWithin`, which says what a group is. */
export function resolveRetain(tables: Record<string, TableManifest>, refs: ReadonlyMap<string, RetainOptions | null>): void {
  for (const [name, given] of refs) {
    const t = tables[name]!;
    const bad = (why: string): never => {
      throw new Error(`Table ${name}: .retain(): ${why}`);
    };
    const o = typeof given === "object" && given !== null && !Array.isArray(given) ? given : bad("expects { hot, by, where? }");
    for (const k of Object.keys(o)) if (!OPTIONS.has(k)) bad(`unknown option ${k} (one of ${[...OPTIONS].join(", ")})`);
    const hot = hotMs(o.hot) ?? bad(`hot is a time above zero, such as "30d", "12h" or "2y", or milliseconds`);
    if (o.aggregates !== undefined && o.aggregates !== "hot") bad('aggregates is "hot", or not given');
    if (t.replicated) bad("a .replicated() table is copied to every shard, and its rows leave none of them");
    if (t.within) bad(`its rows are within ${t.within.table} and leave with their group: declare it on ${topTable({ tables }, name)}`);

    const { by } = o;
    const where: Record<string, unknown> = o.where ?? {};
    if (typeof where !== "object" || Array.isArray(where)) bad("where is an object of field values");
    if (typeof by !== "string") bad("by is a field name");
    for (const f of [by, ...Object.keys(where)]) {
      if (f === E2EE_FIELD || f.startsWith(BLIND_INDEX_PREFIX) || t.e2ee?.fields.includes(f.split(".")[0]!)) bad(`${f} is encrypted, and the shard has to read it`);
    }
    if (Object.hasOwn(where, by)) bad(`where names ${by}, which is what hot counts from`);
    if (by !== "_creationTime") {
      const f = shapeAtPath(t.document, by) ?? bad(`${by} is not a field of the table`);
      if (!isDueField(f)) bad(`${by} must be v.number(), optional, or a union with v.null()`);
    }
    const whereJson: Record<string, JSONValue> = {};
    for (const [k, value] of Object.entries(where)) {
      const shape: Shape = shapeAtPath(t.document, k)?.shape ?? bad(`where.${k} is not a field of the table`);
      if (value === undefined || !validate(shape, value).ok) bad(`where.${k} is not a value that the field can have`);
      whereJson[k] = toJSONValue(value);
    }

    const names = Object.keys(where);
    const leads = (fields: readonly string[]): boolean => names.every((f) => fields.indexOf(f) >= 0 && fields.indexOf(f) < names.length) && [...fields, "_creationTime"][names.length] === by;
    // `sparse` leaves out the rows without its other fields, and those have to be found too.
    const index = t.indexes.find((i) => i.kind === "db" && !i.sparse && leads(i.fields))?.name ?? (leads([]) ? "by_creation_time" : bad(`needs an index over [${[...names, by].map((f) => JSON.stringify(f)).join(", ")}], not sparse: it finds the rows that are old enough`));

    for (const [member, x] of Object.entries(tables)) {
      if (topTable({ tables }, member) !== name) continue;
      const the = member === name ? "the table" : `${member}, in its group,`;
      const [aggregate] = aggregatesOf(x);
      if (aggregate && o.aggregates !== "hot") bad(`${the} has the aggregate ${aggregate.name}, whose totals would go down as rows leave. Say aggregates: "hot" if they are of the rows in the shard, or keep the total in a row of its own`);
      if (x.global?.length) bad(`${the} has the index ${x.global[0]!.index} with { global: true }, which does not find an archived row yet`);
      if (shapeHasBlobs(x.document)) bad(`${the} has a v.blob() field, which the archive does not take yet`);
    }
    t.retain = { hot, by, ...(names.length ? { where: whereJson } : {}), index, ...(o.aggregates ? { aggregates: o.aggregates } : {}) };
  }
}

/** On the engine's `ctx.db`: runs a function whose writes may change rows that are old enough. */
export const WRITE_RETAINED = Symbol.for("ember.writeRetained");

/**
 * Runs `write`, whose writes through `ctx` may change, delete and add to rows that are **old enough to leave the shard but still
 * there**, which `.retain()` otherwise refuses (`RetainedRowImmutable`). For what is not the life of the row: a data migration
 * (`@freecorps/ember-migrations` does it by itself), a correction, erasing a tenant.
 *
 * It does not reach the rows that have left: whether a row still can be changed then depends on when the archive took it.
 */
export function writeRetained<T>(ctx: { db: unknown }, write: () => T): T {
  const run = (ctx.db as { [WRITE_RETAINED]?: (f: () => T) => T })[WRITE_RETAINED];
  // Without it (a `ctx.db` that the app wrapped in one of its own), the rule holds and the refusal says so.
  return run ? run(write) : write();
}

/** On the engine's `ctx.db` of a query: runs a function whose reads do not go to the archive. */
export const READ_SHARD = Symbol.for("ember.readShardRows");

/**
 * Runs `read`, whose reads through the `ctx` of a query see the rows of the **shard alone**, as those of a mutation do: `paginate` does
 * not go on into the archive of a table with `.retain()`, and `ctx.db.get` of an archived id is `ArchivedDocument`. For what reads rows
 * in order to write them, as a data migration does.
 */
export function readShardRows<T>(ctx: { db: unknown }, read: () => T): T {
  const run = (ctx.db as { [READ_SHARD]?: (f: () => T) => T })[READ_SHARD];
  return run ? run(read) : read();
}

/** What the engine and the mover ask of a table with `.retain()`. */
export type RetainRule = {
  readonly table: string;
  readonly spec: RetainManifest;
  /** Whether the row is old enough to go: it has the values of `where`, and `by + hot` is at or before `now`. */
  old(doc: Record<string, unknown>, now: number): boolean;
  /** When it will be; null: never, as it is. */
  at(doc: Record<string, unknown>): number | null;
  /** The keys of `spec.index` that the rows old enough at `now` have. The same rows as `old`. */
  keys(now: number): DueKeys;
};

export function retainRule(table: string, t: TableManifest): RetainRule | undefined {
  const spec = t.retain;
  if (!spec) return undefined;
  const names = Object.keys(spec.where ?? {});
  const declared = t.indexes.find((i) => i.name === spec.index)?.fields ?? [];
  const fields = declared.slice(0, names.length);
  const where = fields.map((f) => fromJSONValue(spec.where![f]!));
  const key = encodeKey(where);
  // Compared as the index does, so that the write rule and the mover's range never differ (-0 and 0, objects, int64).
  const finished = (doc: Record<string, unknown>): boolean => !names.length || compareBytes(encodeKey(fields.map((f) => fieldOf(doc, f))), key) === 0;
  return {
    table,
    spec,
    old(doc, now) {
      const at = fieldOf(doc, spec.by);
      return typeof at === "number" && at <= now - spec.hot && finished(doc);
    },
    at(doc) {
      const at = fieldOf(doc, spec.by);
      return typeof at === "number" && !Number.isNaN(at) && finished(doc) ? dueAt(at, spec.hot) : null;
    },
    keys: (now) => dueKeys({ where, after: spec.hot }, now),
  };
}

/** By table, the rule that its rows go by: that of the table at the top of its group. */
export function retainRules(m: Pick<SchemaManifest, "tables">): Map<string, RetainRule> {
  const out = new Map<string, RetainRule>();
  const tops = new Map<string, RetainRule | undefined>();
  for (const [name] of Object.entries(m.tables)) {
    const top = topTable(m, name);
    if (!tops.has(top)) tops.set(top, retainRule(top, m.tables[top]!));
    const rule = tops.get(top);
    if (rule) out.set(name, rule);
  }
  return out;
}
