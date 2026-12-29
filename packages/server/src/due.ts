// Due indexes (docs/design/due-indexes.md, #247): `.index(name, fields).due(field, fn, options?)` declares that a row
// of the table is due when its `field` is at or before now, and names the internal mutation that receives due rows.
// This module is the schema side only: the builder's types, the checks `defineSchema` runs, the manifest entry
// (`TableManifest.due`, outside `IndexSpec`, so a binding never rebuilds its index or emits DDL), and the rewrite of a
// component's bindings by `composeApp`. Delivery (the shard's alarm turn) is the runtime's.

import {
  getFunctionName,
  shapeAtPath,
  toJSONValue,
  validate,
  type FieldShape,
  type FunctionReference,
  type GenericId,
  type JSONValue,
  type ObjectShape,
  type Shape,
} from "@freecorps/ember-values";
import { canonicalJson } from "./canonical-json.ts";
import { BLIND_INDEX_PREFIX, E2EE_FIELD, type E2eeManifest } from "./e2ee.ts";
import { sha256Hex } from "./sha256.ts";
import type { FieldTypeFromPath } from "./query.ts";
import type { TableDefinition } from "./schema.ts";
import type { IndexSpec } from "./types.ts";

/** What a due handler receives (`dueArgs(table)` validates it): the batch's row ids, in index order, and its clock. */
export type DueArgs<TableName extends string = string> = { ids: GenericId<TableName>[]; now: number };

/**
 * What a due handler may return (§2.2, §8.2): nothing, or `{ leaseJob }`, the id of a job it scheduled in the same
 * transaction (what `ctx.scheduler.runAfter` returns) that leases the rows it leaves due until the job ends. `null` is
 * how `_generated/api.d.ts` types a handler that returns nothing.
 */
export type DueResult = void | null | { leaseJob: string };

/** The reference `.due()` takes: an internal mutation over `DueArgs`, returning `DueResult`. */
export type DueHandlerReference = FunctionReference<"mutation", "internal", DueArgs, DueResult>;

/**
 * `.due()`'s check of its reference: a typed one must be a `DueHandlerReference` (an internal mutation over
 * `DueArgs`, returning `DueResult`: a public mutation, another return type or other arguments fail `tsc`); an untyped one
 * (`unsafeRef<"mutation">("mod:fn")`, its result `unknown`) is the explicit way out, checked by codegen.
 */
export type DueHandlerCheck<R extends FunctionReference<"mutation">> = unknown extends R["_returnType"]
  ? unknown
  : R extends DueHandlerReference
    ? unknown
    : { readonly "a .due() handler is an internal mutation taking dueArgs(table) and returning nothing or { leaseJob }": never };

/** Options of `.due(field, fn, options)` (§2.1). */
export type DueOptions<Where = Record<string, unknown>> = {
  /** Equality on every index field before `field` (a prefix of the index): only rows in it are considered. */
  where?: Where;
  /** Milliseconds added to the field: a row is due when `field + after <= now`. Default 0. */
  after?: number;
  /** Rows per handler call, 1..1000. Default 100. */
  batch?: number;
  /** Charged deliveries before a row parks, 1..100. Default: the scheduler's `maxAttempts`. */
  maxAttempts?: number;
  /** Slack on the wake, 0..3,600,000 ms: rows falling due within it are delivered in one turn. Default 0. */
  coalesceMs?: number;
};

/** One due binding in the manifest (`TableManifest.due`, §2.4). */
export type DueSpec = {
  /** The db index (`.index()`) the binding reads. */
  index: string;
  /** The due field: the index field right after the `where` prefix (may be the implicit `_creationTime`). */
  field: string;
  /** The equality prefix, as JSON (absent: none). */
  where?: Record<string, JSONValue>;
  /** Absent: 0. */
  after?: number;
  batch: number;
  /** Absent: the scheduler's `maxAttempts`. */
  maxAttempts?: number;
  /** Absent: 0. */
  coalesceMs?: number;
  /** The handler: `"mod:fn"`, or `"@<install>/mod:fn"` for a component's (rewritten by `composeApp`). */
  fn: string;
  /**
   * `"<table>.<index>#<hash>"`, the hash the first 8 hex digits of sha256 of (index fields, field, where, after): keys
   * the runtime's retry state, so a change to what "due" means drops it and a change of `fn`, `batch`, `maxAttempts`
   * or `coalesceMs` keeps it (§6.2).
   */
  binding: string;
};

export const DUE_BATCH_DEFAULT = 100;
export const DUE_BATCH_MAX = 1000;
export const DUE_MAX_ATTEMPTS_MAX = 100;
export const DUE_COALESCE_MAX_MS = 3_600_000;

/** A `.due()` call recorded by `TableDefinition`, checked by `defineSchema` (`resolveDue`). */
export type PendingDue = { index: string; field: unknown; fn: unknown; options: unknown };

const OPTION_KEYS = new Set(["where", "after", "batch", "maxAttempts", "coalesceMs"]);

const flatten = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(flatten) : [s]);
/** `v.number()`, optional or not, or a union of numbers and `v.null()`. */
export const isDueField = (f: FieldShape): boolean => {
  const members = flatten(f.shape);
  return members.every((m) => m.kind === "number" || m.kind === "null") && members.some((m) => m.kind === "number");
};

/** The binding key of a due spec (`DueSpec.binding`). */
export function dueBinding(table: string, index: string, fields: readonly string[], field: string, where: Record<string, JSONValue> | undefined, after: number): string {
  const canon = canonicalJson({ fields: [...fields], field, where: where ?? {}, after });
  return `${table}.${index}#${sha256Hex(canon).slice(0, 8)}`;
}

const intIn = (x: unknown, min: number, max: number) => typeof x === "number" && Number.isInteger(x) && x >= min && x <= max;

/**
 * Checks a table's `.due()` calls against its final indexes and document (§2.1) and returns its manifest entries.
 * `document` is the plaintext document (an `.e2ee()` table's encrypted fields and `_bi_*` columns are refused, §7.1).
 */
export function resolveDue(
  table: string,
  pending: readonly PendingDue[],
  indexes: readonly IndexSpec[],
  document: ObjectShape,
  e2ee: E2eeManifest | undefined,
  replicated: boolean,
): DueSpec[] {
  const out: DueSpec[] = [];
  for (const p of pending) {
    const where = `Table ${table}: index ${p.index}: .due()`;
    if (replicated) throw new Error(`${where}: a .replicated() table cannot have due indexes (it is written in global:main only; use a cron there)`);
    if (out.some((d) => d.index === p.index)) throw new Error(`${where} is declared twice (one binding per index)`);
    const spec = indexes.find((i) => i.kind === "db" && i.name === p.index);
    if (!spec) throw new Error(`${where}: no such db index`);
    if (typeof p.field !== "string") throw new Error(`${where}: the due field must be a field name`);
    const field = p.field;
    const fields = [...spec.fields, "_creationTime"];
    const at = fields.indexOf(field);
    if (at < 0) throw new Error(`${where}: ${field} is not a field of the index (${spec.fields.join(", ")}, then _creationTime)`);

    let name: string;
    // A string is not a reference (dx.md: no stringly typed API); `unsafeRef("mod:fn")` is the way out.
    if (typeof p.fn === "string") throw new Error(`${where}: fn must be a function reference (internal.<module>.<function>, or unsafeRef("module:function")), not a string`);
    try {
      name = getFunctionName(p.fn as FunctionReference);
    } catch {
      throw new Error(`${where}: fn must be a function reference (internal.<module>.<function>, or unsafeRef("module:function"))`);
    }
    if (!name.includes(":") || name.startsWith("&")) throw new Error(`${where}: fn must name a function ("module:function"), got ${JSON.stringify(name)}`);

    // `undefined` means "not given"; `null` is refused like any other non-value (as for maxAttempts).
    const o = (p.options === undefined ? {} : p.options) as Record<string, unknown>;
    if (typeof o !== "object" || o === null || Array.isArray(o)) throw new Error(`${where}: options must be an object`);
    for (const k of Object.keys(o)) if (!OPTION_KEYS.has(k)) throw new Error(`${where}: unknown option ${k} (one of ${[...OPTION_KEYS].join(", ")})`);

    // `where`: equality on exactly the index fields before the due field.
    const prefix = fields.slice(0, at);
    const w = (o.where === undefined ? {} : o.where) as Record<string, unknown>;
    if (typeof w !== "object" || w === null || Array.isArray(w)) throw new Error(`${where}: where must be an object of field values`);
    const missing = prefix.filter((f) => !Object.hasOwn(w, f));
    if (missing.length) throw new Error(`${where}: where must give every index field before ${field} (missing ${missing.join(", ")})`);
    for (const k of Object.keys(w)) if (!prefix.includes(k)) throw new Error(`${where}: where names ${k}, which is not an index field before ${field}`);

    // The fields it reads must be clear (§7.1): the server reads the due value and the prefix.
    for (const f of [field, ...prefix]) {
      if (f === E2EE_FIELD || f.startsWith(BLIND_INDEX_PREFIX)) throw new Error(`${where}: ${f} cannot be a due or where field (the server must read the value in clear)`);
      if (e2ee?.fields.includes(f.split(".")[0]!)) throw new Error(`${where}: ${f} is encrypted by .e2ee() (the server must read the due value and the where prefix in clear)`);
    }
    if (field !== "_creationTime") {
      const f = shapeAtPath(document, field);
      if (!f || !isDueField(f)) throw new Error(`${where}: the due field ${field} must be v.number(), optional, or a union with v.null()`);
    }
    const whereJson: Record<string, JSONValue> = {};
    for (const k of prefix) {
      const value = w[k];
      // `_creationTime` is a number (an index may list it before the due field); other fields are the document's.
      const shape: Shape | undefined = k === "_creationTime" ? { kind: "number" } : shapeAtPath(document, k)?.shape;
      if (value === undefined || !shape || !validate(shape, value).ok) throw new Error(`${where}: where.${k} is not a valid value of that field`);
      whereJson[k] = toJSONValue(value);
    }

    const after = o.after === undefined ? 0 : o.after;
    if (typeof after !== "number" || !Number.isFinite(after) || after < 0) throw new Error(`${where}: after must be a finite number of milliseconds >= 0`);
    const batch = o.batch === undefined ? DUE_BATCH_DEFAULT : o.batch;
    if (!intIn(batch, 1, DUE_BATCH_MAX)) throw new Error(`${where}: batch must be an integer 1..${DUE_BATCH_MAX}`);
    if (o.maxAttempts !== undefined && !intIn(o.maxAttempts, 1, DUE_MAX_ATTEMPTS_MAX)) throw new Error(`${where}: maxAttempts must be an integer 1..${DUE_MAX_ATTEMPTS_MAX}`);
    if (o.coalesceMs !== undefined && !intIn(o.coalesceMs, 0, DUE_COALESCE_MAX_MS)) throw new Error(`${where}: coalesceMs must be an integer 0..${DUE_COALESCE_MAX_MS}`);

    const hasWhere = prefix.length > 0;
    out.push({
      index: p.index,
      field,
      ...(hasWhere ? { where: whereJson } : {}),
      ...(after ? { after } : {}),
      batch: batch as number,
      ...(o.maxAttempts !== undefined ? { maxAttempts: o.maxAttempts as number } : {}),
      ...(o.coalesceMs ? { coalesceMs: o.coalesceMs as number } : {}),
      fn: name,
      binding: dueBinding(table, p.index, spec.fields, field, hasWhere ? whereJson : undefined, after),
    });
  }
  return out;
}

/**
 * A component table's bindings under its install (§7.3): `fn` becomes `@<install>/<module>:<fn>` (it must be the
 * component's own function: `ownFunction` says whether it is) and the binding key takes the physical table name. An
 * install that omits a due index (`omitIndexes`) is refused.
 */
export function rewriteComponentDue(
  due: readonly DueSpec[],
  physical: string,
  indexes: readonly IndexSpec[],
  resolve: (fn: string) => string | null,
  where: string,
): DueSpec[] {
  const out: DueSpec[] = [];
  for (const d of due) {
    const spec = indexes.find((i) => i.kind === "db" && i.name === d.index);
    // An omitted index would drop its binding with it: rows the component expects delivered never would be.
    if (!spec) throw new Error(`${where}: index ${d.index}: .due() runs on it, so the install cannot omit it (omitIndexes)`);
    const fn = resolve(d.fn);
    if (fn === null) throw new Error(`${where}: index ${d.index}: .due() runs ${d.fn}, which is not one of its functions`);
    out.push({ ...d, fn, binding: dueBinding(physical, d.index, spec.fields, d.field, d.where, d.after ?? 0) });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ types

/** The due args a table's bindings were declared with (its `Ext["due"]`, by index). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type DueBindingsOf<TD> = TD extends TableDefinition<infer _V, infer _I, infer E> ? (E extends { due: infer D } ? D : never) : never;

/**
 * `defineSchema`'s check of each table's handlers (§2.2): every `.due()` handler of table `T` must take `T`'s ids
 * (`{ ids: Id<T>[]; now: number }`); one bound to another table's handler fails `tsc`, with a message naming the
 * table and the index. Where it lands depends on how TypeScript reports `defineSchema`'s two overloads: on the table's
 * entry, or on the `defineSchema(` call ("No overload matches").
 */
export type CheckDueHandlers<Tables> = {
  [Name in keyof Tables & string]: [DueBindingsOf<Tables[Name]>] extends [never]
    ? unknown
    : [WrongDueIndexes<Name, DueBindingsOf<Tables[Name]>>] extends [never]
      ? unknown
      : { readonly [K in `.due() handler of table ${Name} does not take exactly dueArgs("${Name}")`]: WrongDueIndexes<Name, DueBindingsOf<Tables[Name]>> };
};
type WrongDueIndexes<Name extends string, D> = { [I in keyof D & string]: DueArgs<Name> extends D[I] ? never : I }[keyof D & string];

/**
 * The index fields (with the trailing `_creationTime`) that may be a due field: `v.number()`, optional or nullable, as
 * `resolveDue` checks it (not a number literal, not `v.any()`).
 */
export type DueFieldOf<Doc, Fields extends readonly string[]> = {
  [K in Fields[number]]: K extends "_creationTime" ? K : IsDueValue<FieldTypeFromPath<Doc, K>> extends true ? K : never;
}[Fields[number]];
type IsDueValue<T> = 0 extends 1 & T
  ? false
  : [T] extends [number | null | undefined]
    ? [NonNullable<T>] extends [never]
      ? false
      : number extends NonNullable<T>
        ? true
        : false
    : false;
/** A `where` value: what the field holds, never `undefined` (`resolveDue` refuses it). */
export type DueWhereValue<Doc, K extends string> = Exclude<FieldTypeFromPath<Doc, K>, undefined>;
/** The index fields before `D` (the `where` prefix). */
export type DuePrefixOf<Fields extends readonly string[], D, Acc extends string = never> = Fields extends readonly [infer H extends string, ...infer R extends string[]]
  ? H extends D
    ? Acc
    : DuePrefixOf<R, D, Acc | H>
  : Acc;
/** `.due()`'s options: `where` is required, with exactly the prefix's fields, when the due field is not the first one. */
export type DueOptionsArg<Doc, Prefix extends string> = [Prefix] extends [never]
  ? [options?: DueOptions<Record<string, never>>]
  : [options: DueOptions<{ [K in Prefix]: DueWhereValue<Doc, K> }> & { where: { [K in Prefix]: DueWhereValue<Doc, K> } }];
