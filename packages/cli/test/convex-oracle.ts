// Runs a Convex app as it was written, under the real `convex` and `convex-helpers`, over a small asynchronous `ctx` in
// memory: what `ember migrate convex` made of the app is compared with it (migrate-builders.test.ts, #240).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getFunctionName, type FunctionReference } from "convex/server";
import { compareValues, convexToJson, jsonToConvex, type Value } from "convex/values";

type Row = Record<string, unknown> & { _id: string };
type Fn = { _handler: (ctx: unknown, args: unknown) => unknown; isQuery?: boolean; isMutation?: boolean };
export interface Oracle {
  /** Calls `b:<name>`; what a mutation that throws wrote is rolled back, as Convex does. */
  call(name: string, args: object, subject?: string): Promise<unknown>;
  /** Empties the tables and puts the one document back; answers its id. */
  reset(): string;
  rows(): Record<string, unknown[]>;
}

/** Convex's `_generated/server`, as its CLI writes it (types included: they decide what the codemod makes synchronous). */
export function convexGenerated(dir: string): void {
  const out = join(dir, "convex", "_generated");
  mkdirSync(out, { recursive: true });
  const names = ["query", "mutation", "action", "internalQuery", "internalMutation", "internalAction", "httpAction"];
  writeFileSync(join(out, "server.js"), `import * as c from "convex/server";\n${names.map((n) => `export const ${n} = c.${n}Generic;`).join("\n")}\n`);
  const builder = (n: string) => n === "httpAction" ? "HttpActionBuilder" : `${/query/i.test(n) ? "Query" : /mutation/i.test(n) ? "Mutation" : "Action"}Builder<DataModel, "${n.startsWith("internal") ? "internal" : "public"}">`;
  writeFileSync(
    join(out, "server.d.ts"),
    `import type { ActionBuilder, GenericActionCtx, GenericDatabaseReader, GenericMutationCtx, GenericQueryCtx, HttpActionBuilder, MutationBuilder, QueryBuilder } from "convex/server";
import type { DataModel } from "./dataModel.js";
${names.map((n) => `export declare const ${n}: ${builder(n)};`).join("\n")}
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export type DatabaseReader = GenericDatabaseReader<DataModel>;
`,
  );
  writeFileSync(
    join(out, "dataModel.d.ts"),
    `import type { DataModelFromSchemaDefinition, DocumentByName, TableNamesInDataModel } from "convex/server";
import type { GenericId } from "convex/values";
import schema from "../schema.js";
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
export type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<DataModel, T>;
export type Id<T extends TableNamesInDataModel<DataModel>> = GenericId<T>;
`,
  );
}

/** Claims of the token besides the standard ones: on the identity in Convex, in its `claims` in Ember. */
export const CLAIMS: Record<string, unknown> = { banned: true, plan: "free", email: "ana@library.test", name: "Ana", emailVerified: true };

/** The one whose row has no name: no claim in Convex, `null` in Ember's JWT. */
export const NAMELESS = "bo";

/** The rows of an index's range: `eq` on its first fields, then a bound or two on the next. Anything else Convex refuses too. */
function inRange(fields: readonly string[], range: (q: unknown) => unknown): (row: Row) => boolean {
  const tests: Array<(row: Row) => boolean> = [];
  const sides = new Set<string>();
  let at = 0;
  const bound = (op: string, holds: (order: number) => boolean) => (field: string, value: Value | undefined) => {
    const side = op.slice(0, 2);
    if (fields[at] !== field || (op === "eq" ? sides.size : sides.has(side))) throw new Error(`${op}("${field}") is out of the order of the index (${fields.join()})`);
    if (op === "eq") at++;
    else sides.add(side);
    tests.push((row) => holds(compareValues(row[field] as Value | undefined, value)));
    return q;
  };
  const q = { eq: bound("eq", (o) => o === 0), gt: bound("gt", (o) => o > 0), gte: bound("gte", (o) => o >= 0), lt: bound("lt", (o) => o < 0), lte: bound("lte", (o) => o <= 0) };
  range(q);
  return (row) => tests.every((test) => test(row));
}

/** The indexes that every table has. */
const BUILT_IN: Record<string, string[]> = { by_creation_time: ["_creationTime"], by_id: ["_id"] };
const later = () => new Promise<void>((r) => setImmediate(r));

export async function oracle(dir: string): Promise<Oracle> {
  const mod = (await import(pathToFileURL(join(dir, "convex", "b.ts")).href)) as Record<string, Fn>;
  const schema = ((await import(pathToFileURL(join(dir, "convex", "schema.ts")).href)) as { default: { tables: Record<string, { " indexes"(): Array<{ indexDescriptor: string; fields: string[] }> }> } }).default;
  let tables: Record<string, Row[]> = {};
  let next = 0;
  const find = (id: string) => tables[id.split("|")[0]!]?.find((r) => r._id === id);
  /** `get(table, id)`: Convex's client tells the longer form by what is there, and its server refuses an id of another table. */
  const idOf = (a: string, b?: string): string => {
    if (b === undefined && !a.includes("|")) throw new Error(`Unable to decode ID: "${a}"`);
    if (b !== undefined && !b.startsWith(`${a}|`)) throw new Error(`expected to be an Id<"${a}">, got Id<"${b.split("|")[0]}"> instead`);
    return b ?? a;
  };
  const db = {
    normalizeId: (table: string, id: string) => (id.startsWith(`${table}|`) ? id : null),
    async get(a: string, b?: string) {
      await later();
      const row = find(idOf(a, b));
      return row ? { ...row } : null;
    },
    query(table: string) {
      let fields: readonly string[] = [];
      let isIn = (_: Row) => true;
      let way = "asc";
      // (Rows of one key are in the order they were written.)
      const all = async () => {
        await later();
        const rows = (tables[table] ?? []).filter(isIn).map((r) => ({ ...r }));
        rows.sort((a, b) => fields.reduce((o, f) => o || compareValues(a[f] as Value | undefined, b[f] as Value | undefined), 0));
        return way === "desc" ? rows.reverse() : rows;
      };
      const q = {
        withIndex(name: string, range?: (q: unknown) => unknown) {
          const own = schema.tables[table]![" indexes"]().find((x) => x.indexDescriptor === name)?.fields ?? BUILT_IN[name];
          if (!own) throw new Error(`no index ${table}.${name}`);
          // (Every index ends with these two, and a page of a stream starts from them.)
          fields = [...new Set([...own, "_creationTime", "_id"])];
          if (range) isIn = inRange(fields, range);
          return q;
        },
        fullTableScan: () => q,
        order: (to: string) => ((way = to), q),
        collect: all,
        first: async () => (await all())[0] ?? null,
        unique: async () => {
          const rows = await all();
          if (rows.length > 1) throw new Error("more than one row");
          return rows[0] ?? null;
        },
        take: async (n: number) => (await all()).slice(0, n),
        // (Its cursors are its own: how many rows are before the page.)
        paginate: async ({ numItems, cursor }: { numItems: number; cursor: string | null }) => {
          const rows = await all();
          const end = Number(cursor ?? 0) + numItems;
          return { page: rows.slice(end - numItems, end), isDone: end >= rows.length, continueCursor: String(end) };
        },
        async *[Symbol.asyncIterator]() {
          yield* await all();
        },
      };
      return q;
    },
    // (No file and no job is ever there.)
    system: { get: async () => (await later(), null) },
  };
  /** What was written, in its order, by which run: one that fails takes back its own and those of what it ran, not those that run beside it. */
  interface Run {
    by?: Run;
    failed?: boolean;
  }
  let wrote: Array<{ run: Run; back: () => void }> = [];
  const isOf = (run: Run | undefined, by: Run): boolean => !!run && (run === by || isOf(run.by, by));
  const hasFailed = (run: Run | undefined): boolean => !!run && (!!run.failed || hasFailed(run.by));
  const undo = (by: Run): void => {
    by.failed = true;
    for (const w of wrote.filter((x) => isOf(x.run, by)).reverse()) w.back();
    wrote = wrote.filter((x) => !isOf(x.run, by));
  };
  const writesTo = (run: Run, did = (back: () => void): unknown => (hasFailed(run) ? back() : wrote.push({ run, back }))) => ({
    async insert(table: string, doc: object) {
      await later();
      const _id = `${table}|${++next}`;
      (tables[table] ??= []).push({ ...doc, _id, _creationTime: next });
      did(() => void (tables[table] = tables[table]!.filter((r) => r._id !== _id)));
      return _id;
    },
    async patch(a: string, b: string | object, c?: object) {
      await later();
      const row = find(c ? idOf(a, b as string) : idOf(a));
      if (!row) throw new Error("missing");
      const was = Object.entries(c ?? b).map(([k, to]) => [k, to, k in row, row[k]] as const);
      did(() => was.forEach(([k, to, had, value]) => row[k] === to && (had ? (row[k] = value) : delete row[k])));
      Object.assign(row, c ?? b);
    },
    async replace(a: string, b: string | object, c?: object) {
      await later();
      const row = find(c ? idOf(a, b as string) : idOf(a));
      if (!row) throw new Error("missing");
      const to: Record<string, unknown> = { ...((c ?? b) as object), _id: row._id, _creationTime: row._creationTime };
      const was = [...new Set([...Object.keys(row), ...Object.keys(to)])].map((k) => [k, to[k], k in row, row[k]] as const);
      did(() => was.forEach(([k, now, had, value]) => row[k] === now && (had ? (row[k] = value) : delete row[k])));
      for (const k of Object.keys(row)) if (!(k in to)) delete row[k];
      Object.assign(row, to);
    },
    async delete(a: string, b?: string) {
      await later();
      const id = idOf(a, b);
      const t = id.split("|")[0]!;
      const at = (tables[t] ?? []).findIndex((r) => r._id === id);
      if (at < 0) return;
      const [row] = tables[t]!.splice(at, 1);
      did(() => void tables[t]!.splice(at, 0, row!));
    },
  });
  return {
    async call(name, args, subject) {
      const fn = mod[name];
      if (!fn) throw new Error(`no function ${name}`);
      const auth = { getUserIdentity: async () => (await later(), subject ? { subject, issuer: "https://test", tokenIdentifier: `https://test|${subject}`, ...CLAIMS, ...(subject === NAMELESS ? { name: undefined } : {}) } : null) };
      const before = structuredClone(tables);
      const flying: Promise<unknown>[] = [];
      // (`ctx.runQuery(internal.b.f, args)`: what it is given and what it gives cross as JSON, as in Convex's own client.)
      const sent = (x: unknown): unknown => jsonToConvex(convexToJson((x ?? null) as Value));
      /** Also of what those that were waited for have issued meanwhile. */
      const landed = async (): Promise<void> => {
        for (let n = -1; n !== flying.length; ) {
          n = flying.length;
          await Promise.allSettled(flying);
        }
      };
      const ctxOf = (run: Run) => {
        const own = writesTo(run);
        // (A write that was issued is done, also when nothing waits for it: `Promise.all([guard(ctx), save(ctx)])` in a `try`.)
        const issued = <A extends unknown[]>(op: (...args: A) => Promise<unknown>) => (...args: A) => {
          const p = op(...args);
          flying.push(p);
          return p;
        };
        const nested = async (ref: FunctionReference<"query" | "mutation", "public" | "internal">, a: unknown = {}): Promise<unknown> => {
          const f = mod[getFunctionName(ref).replace(/^b:/, "")];
          if (!f) throw new Error(`no function ${getFunctionName(ref)}`);
          const given = sent(a);
          await later();
          // (A mutation that fails undoes what it wrote, and what one that it ran left under way, also where the one that ran it goes on.)
          const own: Run = { by: run };
          try {
            return sent(await f._handler(ctxOf(own), given));
          } catch (e) {
            await landed();
            if (f.isMutation) undo(own);
            throw e;
          }
        };
        return { db: { ...db, insert: issued(own.insert), patch: issued(own.patch), replace: issued(own.replace), delete: issued(own.delete) }, auth, storage: {}, scheduler: {}, runQuery: nested, runMutation: nested };
      };
      // An action's `ctx` has no `db`.
      const ctx = fn.isQuery || fn.isMutation ? ctxOf({}) : { auth, storage: {}, scheduler: {} };
      try {
        const value = await fn._handler(ctx, args);
        await landed();
        return value;
      } catch (e) {
        await landed();
        tables = before;
        throw e;
      }
    },
    reset() {
      tables = { docs: [{ _id: `docs|${++next}`, _creationTime: next, body: "secret" }], audit: [] };
      return tables.docs![0]!._id;
    },
    rows: () => tables,
  };
}
