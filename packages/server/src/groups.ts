// Rows that stay together (`.within(parent, field)`, #224, docs/design/within.md): the declaration's check, the root of a
// row's group, and where a shard may be cut. Pure: the engine's writes, the import and the split planner (#225) use it.

import type { Shape } from "@freecorps/ember-values";
import { stableHash } from "./hash.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";

/** What deleting a parent does to the rows that are within it. `none` (the default) leaves them, as Convex does. */
export type OnParentDelete = "none" | "restrict" | "cascade";
export type WithinRef = { table: string; field: string; onDelete?: OnParentDelete };
/** `index`: the db index led by `field`, which finds the children of a parent. `onDelete` is absent for `none`. */
export type WithinManifest = { table: string; field: string; index: string; onDelete?: Exclude<OnParentDelete, "none"> };

/** The indexes that every table has: no declared one takes their names. */
export const SYSTEM_INDEXES: ReadonlySet<string> = new Set(["by_id", "by_creation_time"]);

/** How many parents a row may have above it. */
export const MAX_WITHIN_DEPTH = 4;

const isIdOf = (s: Shape | undefined, table: string): boolean => s?.kind === "id" && s.table === table;

/** Checks every `.within()` of a schema and writes it in the manifests, with the index that it needs. */
export function resolveWithin(tables: Record<string, TableManifest>, refs: ReadonlyMap<string, WithinRef>): void {
  for (const [name, w] of refs) {
    const bad = (why: string): never => {
      throw new Error(`Table ${name}: .within(${JSON.stringify(w.table)}, ${JSON.stringify(w.field)}): ${why}`);
    };
    const t = tables[name]!;
    const parent = Object.hasOwn(tables, w.table) ? tables[w.table]! : bad("the parent is not a table of the schema");
    if (t.replicated || parent.replicated) bad("a .replicated() table is copied to every shard, so it is in no group");
    const shards = [t.document, ...(t.variants ?? [])];
    if (!Object.hasOwn(t.document.fields, w.field)) bad("the field does not exist (a top-level field of the table)");
    for (const d of shards) {
      const f = Object.hasOwn(d.fields, w.field) ? d.fields[w.field] : undefined;
      if (!f || f.optional || !isIdOf(f.shape, w.table)) bad(`the field must be a required v.id(${JSON.stringify(w.table)})${t.variants ? " in every variant" : ""}`);
    }
    if (t.e2ee?.fields.includes(w.field)) bad("the field is encrypted, and the shard has to read it");
    if (t.shard?.name !== parent.shard?.name) {
      const kind = (x: TableManifest) => (x.shard ? `"${x.shard.name}" shards` : "no .shard()");
      bad(`a parent and its children are in one shard, and ${name} has ${kind(t)} while ${w.table} has ${kind(parent)}`);
    }
  }
  for (const name of refs.keys()) {
    const path = [name];
    for (let at = refs.get(name); at; at = refs.get(at.table)) {
      if (path.includes(at.table)) throw new Error(`Table ${name}: .within() has a cycle: ${[...path, at.table].join(" -> ")}`);
      path.push(at.table);
    }
    if (path.length - 1 > MAX_WITHIN_DEPTH) throw new Error(`Table ${name}: .within() is ${path.length - 1} levels deep (at most ${MAX_WITHIN_DEPTH}): ${path.join(" -> ")}`);
  }
  for (const [name, w] of refs) {
    const t = tables[name]!;
    let index = t.indexes.find((i) => i.kind === "db" && i.sparse !== true && i.fields[0] === w.field)?.name;
    if (index === undefined) {
      index = `by_${w.field}`;
      // (SQLite has one name for `by_orderid` and `by_orderId`.)
      const taken = index.toLowerCase();
      if (index.includes("__") || index.length > 64 || SYSTEM_INDEXES.has(taken) || t.indexes.some((i) => i.name.toLowerCase() === taken)) {
        throw new Error(`Table ${name}: .within(${JSON.stringify(w.table)}, ${JSON.stringify(w.field)}) needs an index led by ${w.field}, and cannot name it ${index}: declare one`);
      }
      t.indexes.push({ kind: "db", name: index, fields: [w.field] });
    }
    t.within = { table: w.table, field: w.field, index, ...(w.onDelete && w.onDelete !== "none" ? { onDelete: w.onDelete } : {}) };
  }
}

/** By parent table, the tables within it. */
export function childrenOf(m: Pick<SchemaManifest, "tables">): Map<string, Array<WithinManifest & { child: string }>> {
  const out = new Map<string, Array<WithinManifest & { child: string }>>();
  for (const [child, t] of Object.entries(m.tables)) {
    if (!t.within) continue;
    const of = out.get(t.within.table);
    if (of) of.push({ ...t.within, child });
    else out.set(t.within.table, [{ ...t.within, child }]);
  }
  return out;
}

/**
 * The `_id` of the root of `doc`'s group as the rows are now: its own, or that of the topmost row it is within. `get`
 * reads a row by id. A row whose parent is gone belongs with the others that name the same parent, so the missing id is
 * the root: deleting a row in the middle (`onDelete: "none"`) gives the rows below it another root.
 */
export function groupRoot(m: Pick<SchemaManifest, "tables">, table: string, doc: Record<string, unknown>, get: (table: string, id: string) => Record<string, unknown> | null | undefined): string {
  for (let at: Record<string, unknown> | null | undefined = doc, name = table; ; ) {
    const w: WithinManifest | undefined = m.tables[name]?.within;
    if (!w) return String(at!._id);
    const id = String(at![w.field]);
    at = get(w.table, id);
    if (!at) return id;
    name = w.table;
  }
}

/**
 * Where a group is among the ranges of a shard: 0 to 65,535. A row is given its parent's when it is inserted, and is found
 * by that one: working it out again from `groupRoot` may give another (docs/design/within.md §3).
 */
export const groupToken = (root: string): number => stableHash(root) >>> 16;

/**
 * Where to cut a shard into at most `parts` ranges of about the same weight. `weights`: what rows weigh (bytes, or 1 each),
 * by their token, which may come up again. Answers the first token of every range but the first, ascending. A cut is
 * between two tokens, so rows with one token stay together. Fewer ranges come out when a token weighs more than a part.
 */
export function planCuts(weights: Iterable<readonly [token: number, weight: number]>, parts: number): number[] {
  if (!Number.isInteger(parts) || parts < 1) throw new Error("planCuts: parts is a whole number of ranges, at least 1");
  const byToken = new Map<number, number>();
  let left = 0;
  for (const [token, weight] of weights) {
    if (!(weight >= 0 && weight < Infinity)) throw new Error(`planCuts: the weight of ${token} is not a finite number >= 0`);
    byToken.set(token, (byToken.get(token) ?? 0) + weight);
    left += weight;
  }
  const cuts: number[] = [];
  let range = 0;
  for (const [token, weight] of [...byToken].sort(([a], [b]) => a - b)) {
    // Each range takes its share of what is left: a heavy token does not empty the ones after it.
    const share = left / (parts - cuts.length);
    if (range > 0 && cuts.length < parts - 1 && range + weight / 2 > share) {
      cuts.push(token);
      left -= range;
      range = 0;
    }
    range += weight;
  }
  return cuts;
}

/** The range (0 to `cuts.length`) that holds `token`. */
export function rangeOf(cuts: readonly number[], token: number): number {
  let lo = 0;
  let hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (token < cuts[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
