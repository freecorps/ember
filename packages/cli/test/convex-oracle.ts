// Runs a Convex app as it was written, under the real `convex` and `convex-helpers`, over a small asynchronous `ctx` in
// memory: what `ember migrate convex` made of the app is compared with it (migrate-builders.test.ts, #240).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
export const CLAIMS = { banned: true, plan: "free" };

const later = () => new Promise<void>((r) => setImmediate(r));

export async function oracle(dir: string): Promise<Oracle> {
  const mod = (await import(pathToFileURL(join(dir, "convex", "b.ts")).href)) as Record<string, Fn>;
  let tables: Record<string, Row[]> = {};
  let next = 0;
  const find = (id: string) => tables[id.split("|")[0]!]?.find((r) => r._id === id);
  const db = {
    normalizeId: (table: string, id: string) => (id.startsWith(`${table}|`) ? id : null),
    async get(a: string, b?: string) {
      await later();
      const row = find(b ?? a);
      return row ? { ...row } : null;
    },
    query(table: string) {
      const all = async () => (await later(), (tables[table] ?? []).map((r) => ({ ...r })));
      const q = {
        withIndex: () => q,
        fullTableScan: () => q,
        order: () => q,
        collect: all,
        first: async () => (await all())[0] ?? null,
        unique: async () => (await all())[0] ?? null,
        take: async (n: number) => (await all()).slice(0, n),
        async *[Symbol.asyncIterator]() {
          yield* await all();
        },
      };
      return q;
    },
    async insert(table: string, doc: object) {
      await later();
      const _id = `${table}|${++next}`;
      (tables[table] ??= []).push({ ...doc, _id });
      return _id;
    },
    async patch(a: string, b: string | object, c?: object) {
      await later();
      const row = find(c ? (b as string) : a);
      if (!row) throw new Error("missing");
      Object.assign(row, c ?? b);
    },
    async delete(a: string, b?: string) {
      await later();
      const id = b ?? a;
      const t = id.split("|")[0]!;
      tables[t] = (tables[t] ?? []).filter((r) => r._id !== id);
    },
  };
  return {
    async call(name, args, subject) {
      const fn = mod[name];
      if (!fn) throw new Error(`no function ${name}`);
      const auth = { getUserIdentity: async () => (await later(), subject ? { subject, issuer: "https://test", tokenIdentifier: `https://test|${subject}`, ...CLAIMS } : null) };
      const before = structuredClone(tables);
      // (A write that was issued is done, also when nothing waits for it: `Promise.all([guard(ctx), save(ctx)])` in a `try`.)
      const flying: Promise<unknown>[] = [];
      const issued = <A extends unknown[]>(op: (...args: A) => Promise<unknown>) => (...args: A) => {
        const p = op(...args);
        flying.push(p);
        return p;
      };
      // An action's `ctx` has no `db`.
      const ctx = fn.isQuery || fn.isMutation ? { db: { ...db, insert: issued(db.insert), patch: issued(db.patch), delete: issued(db.delete) }, auth, storage: {}, scheduler: {} } : { auth, storage: {}, scheduler: {} };
      try {
        const value = await fn._handler(ctx, args);
        await Promise.allSettled(flying);
        return value;
      } catch (e) {
        await Promise.allSettled(flying);
        tables = before;
        throw e;
      }
    },
    reset() {
      tables = { docs: [{ _id: `docs|${++next}`, body: "secret" }], audit: [] };
      return tables.docs![0]!._id;
    },
    rows: () => tables,
  };
}
