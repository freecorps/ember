// The types that a converted app has written (#245): of functions that became synchronous, of queries given as
// `AsyncIterable`, and of a trigger that refuses. Each app is type-checked as it was, with Convex's types, and converted.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { migrateConvex, verifyMigration } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `written-types-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  books: defineTable({ title: v.string(), shelf: v.string(), copies: v.number() }).index("by_shelf", ["shelf"]),
  loans: defineTable({ book: v.id("books"), reader: v.string(), due: v.number() }).index("by_book", ["book"]).index("by_reader", ["reader", "due"]),
  tallies: defineTable({ shelf: v.string(), n: v.number() }).index("by_shelf", ["shelf"]),
});
`;
const HEAD = `import { v } from "convex/values";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, query } from "./_generated/server";
`;

/** The type errors of an app as it was written. */
function errorsBefore(dir: string): string[] {
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], types: [], skipLibCheck: true };
  const files = ts.sys.readDirectory(join(dir, "convex"), [".ts"]);
  return ts.getPreEmitDiagnostics(ts.createProgram(files, options)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}
async function convert(name: string, files: Record<string, string>) {
  const dir = join(root, name);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("ember.json", JSON.stringify({ project: "library", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  write("convex/schema.ts", SCHEMA);
  for (const [path, text] of Object.entries(files)) write(`convex/${path}`, text);
  convexGenerated(dir);
  expect(errorsBefore(dir), `${name}: as it was written`).toEqual([]);
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  const v = await verifyMigration(join(dir, "ember"), { compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
  expect(v.codegenError).toBeUndefined();
  return { r, errors: v.diagnostics };
}

describe("the types that a converted app has written", () => {
  it("a type of functions that are all synchronous says what they answer", async () => {
    const { r, errors } = await convert("functions", {
      "fns.ts": `${HEAD}
interface Rule { name: string; check(ctx: QueryCtx, id: Id<"books">): Promise<boolean> }
async function hasCopies(ctx: QueryCtx, id: Id<"books">): Promise<boolean> {
  return ((await ctx.db.get(id))?.copies ?? 0) > 0;
}
const RULES: Rule[] = [{ name: "copies", check: hasCopies }, { name: "there", async check(ctx, id) { return (await ctx.db.get(id)) !== null; } }];
type Step = { run(ctx: MutationCtx, args: { id: Id<"books"> }): Promise<void> };
const empty: Step = { async run(ctx, { id }) { await ctx.db.patch(id, { copies: 0 }); } };
type Finder<T> = (ctx: QueryCtx, id: Id<"books">) => Promise<T | null> | null;
const find: Finder<Doc<"books">> = async (ctx, id) => await ctx.db.get(id);
const only: Rule["check"] = async (ctx, id) => (await ctx.db.query("loans").withIndex("by_book", (q) => q.eq("book", id)).first()) === null;
export const one = query({ args: { id: v.id("books") }, handler: async (ctx, a) => [(await find(ctx, a.id))?.title ?? null, await only(ctx, a.id), RULES.length] });
export const drop = internalMutation({ args: { id: v.id("books") }, handler: async (ctx, a) => { await empty.run(ctx, a); } });
`,
    });
    expect(errors).toEqual([]);
    const out = r.outputs["fns.ts"]!;
    expect(out).toContain('check(ctx: QueryCtx, id: Id<"books">): boolean }');
    expect(out).toContain('run(ctx: MutationCtx, args: { id: Id<"books"> }): void };');
    expect(out).toContain('=> T | null | null;');
  });

  it("one that is also given a function that stays async takes both", async () => {
    const { r, errors } = await convert("both", {
      "fns.ts": `${HEAD}
type Loader = (ctx: QueryCtx, id: Id<"books">) => Promise<string | null>;
const fromDb: Loader = async (ctx, id) => (await ctx.db.get(id))?.title ?? null;
const fromNet: Loader = async (_ctx, id) => await (await fetch("https://covers.test/" + id)).text();
export const LOADERS = { fromDb, fromNet };
interface Store { title(ctx: QueryCtx, id: Id<"books">): Promise<string | null> }
export const db: Store = { title: async (ctx, id) => (await ctx.db.get(id))?.title ?? null };
export class NetStore implements Store {
  async title(_ctx: QueryCtx, id: Id<"books">): Promise<string | null> { return await (await fetch("https://covers.test/" + id)).text(); }
}
type Remote = (id: string) => Promise<string>;
export const remote: Remote = async (id) => await (await fetch("https://covers.test/" + id)).text();
`,
    });
    expect(errors).toEqual([]);
    const out = r.outputs["fns.ts"]!;
    expect(out).toContain('type Loader = (ctx: QueryCtx, id: Id<"books">) => string | null | Promise<string | null>;');
    expect(out).toContain('title(ctx: QueryCtx, id: Id<"books">): string | null | Promise<string | null> }');
    expect(out).toContain("type Remote = (id: string) => Promise<string>;");
  });

  it("one that is given what another has is as that one ends", async () => {
    const { r, errors } = await convert("chained", {
      "fns.ts": `${HEAD}
type Kind = "books" | "loans";
interface Counts { books: (ctx: QueryCtx) => Promise<number>; loans(ctx: QueryCtx): Promise<number>; covers?: (ctx: QueryCtx) => Promise<number> }
const COUNTS: Counts = { books: async (ctx) => (await ctx.db.query("books").collect()).length, loans: async (ctx) => (await ctx.db.query("loans").collect()).length, covers: async () => (await fetch("https://covers.test")).status };
export function pick(kind: Kind): (ctx: QueryCtx) => Promise<number> { return kind === "books" ? COUNTS.books : COUNTS.loans; }
export function any(): (ctx: QueryCtx) => Promise<number> { return COUNTS.covers ?? (async (ctx) => (await ctx.db.query("tallies").collect()).length); }
const twice = (f: () => Promise<number>) => async (_ctx: QueryCtx) => (await f()) + (await f());
interface Named { run: (ctx: QueryCtx) => Promise<number> }
export const made: Named[] = [{ run: twice(async () => (await fetch("https://covers.test")).status) }, { run: async (ctx) => (await ctx.db.query("books").collect()).length }];
`,
    });
    expect(errors).toEqual([]);
    const out = r.outputs["fns.ts"]!;
    expect(out).toContain("interface Counts { books: (ctx: QueryCtx) => number; loans(ctx: QueryCtx): number; covers?: (ctx: QueryCtx) => Promise<number> }");
    expect(out).toContain("function pick(kind: Kind): (ctx: QueryCtx) => number {");
    expect(out).toContain("function any(): (ctx: QueryCtx) => number | Promise<number> {");
    expect(out).toContain("interface Named { run: (ctx: QueryCtx) => number | Promise<number> }");
  });

  it("a cast to a Promise of what is synchronous now, in a function that stays async", async () => {
    const { r, errors } = await convert("casts", {
      "fns.ts": `${HEAD}
async function byId(ctx: QueryCtx, id: Id<"loans">) { return await ctx.db.get(id); }
async function first(ctx: QueryCtx, id: Id<"loans">) { return (await ctx.db.get(id)) ?? undefined; }
async function loose(ctx: QueryCtx, id: Id<"loans">): Promise<any> { return await ctx.db.get(id); }
async function cover(id: string) { return await (await fetch("https://covers.test/" + id)).text(); }
export async function describe(ctx: QueryCtx, id: Id<"loans">) {
  const loan = await (byId(ctx, id) as Promise<Doc<"loans">>);
  const again: Promise<Doc<"loans"> | null> = byId(ctx, id);
  const text = cover(loan.book) as Promise<string>;
  const same = first(ctx, id) as Promise<Doc<"loans"> | undefined> | undefined;
  const plain: Promise<any> = loose(ctx, id);
  return [loan.reader, (await again)?.due, await text, (await same)?.due, await plain];
}
`,
    });
    expect(errors).toEqual([]);
    expect(r.outputs["fns.ts"]).toContain('byId(ctx, id) as Doc<"loans">)');
    expect(r.outputs["fns.ts"]).toContain('const again: Doc<"loans"> | null = byId(ctx, id);');
    expect(r.outputs["fns.ts"]).toContain("cover(loan.book) as Promise<string>;");
    // (What `tsc` takes as it was is left: the function's own text stays.)
    expect(r.outputs["fns.ts"]).toContain('first(ctx, id) as Promise<Doc<"loans"> | undefined> | undefined;');
    expect(r.outputs["fns.ts"]).toContain("const plain: Promise<any> = loose(ctx, id);");
  });

  it("a query given as an AsyncIterable, or as a stream of convex-helpers, is one of Ember's", async () => {
    const { r, errors } = await convert("queries", {
      "fns.ts": `${HEAD}import { mergedStream, stream, type QueryStream } from "convex-helpers/server/stream";
import schema from "./schema";
type Loan = Doc<"loans">;
function ofReader(ctx: QueryCtx, reader: string): AsyncIterable<Loan> {
  return ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", reader)).order("desc");
}
async function* open(ctx: QueryCtx, reader: string): AsyncGenerator<Loan> {
  for await (const l of ofReader(ctx, reader)) if (l.due > 0) yield l;
}
export const dues = query({ args: { reader: v.string() }, handler: async (ctx, a) => {
  const rows: AsyncIterable<Doc<"books">> = ctx.db.query("books");
  let n = 0;
  for await (const b of rows) n += b.copies;
  for await (const l of open(ctx, a.reader)) n += l.due;
  return n;
} });
export const merged = query({ args: { a: v.id("books"), b: v.id("books") }, handler: async (ctx, { a, b }) => {
  const streams: QueryStream<Doc<"loans">>[] = [a, b].map((id) => stream(ctx.db, schema).query("loans").withIndex("by_book", (q) => q.eq("book", id)));
  return await mergedStream(streams, ["_creationTime"]).take(5);
} });
// (Not one of a table, and one that is no query.)
export async function* numbers(): AsyncGenerator<number> { yield 1; await fetch("https://covers.test"); }
export const each = (): AsyncIterable<number> => numbers();
`,
    });
    expect(errors).toEqual([]);
    const out = r.outputs["fns.ts"]!;
    expect(out).toContain('reader: string): OrderedQuery<DataModel["loans"]> {');
    expect(out).toContain('const rows: OrderedQuery<DataModel["books"]> =');
    expect(out).toContain('const streams: OrderedQuery<DataModel["loans"]>[] =');
    expect(out).toContain("reader: string): Generator<Loan> {");
    expect(out).toContain("(): AsyncIterable<number> => numbers()");
    expect(out).not.toContain("QueryStream");
    expect(r.findings.filter((f) => f.code === "convex-helpers")).toEqual([]);
  });

  it("`ctx.db.table()`, which Ember has not, is an item wherever it is", async () => {
    const { r } = await convert("table", {
      "fns.ts": `${HEAD}import type { GenericDatabaseReaderWithTable } from "convex/server";
const shelf = (ctx: QueryCtx) => (ctx.db as unknown as GenericDatabaseReaderWithTable<DataModel>).table("books");
export const one = query({ args: { id: v.id("books") }, handler: (ctx, a) => shelf(ctx).get(a.id) });
export const two = query({ args: {}, handler: async (ctx) => { const db = ctx.db as unknown as GenericDatabaseReaderWithTable<DataModel>; return await db.table("loans").query().collect(); } });
export const three = query({ args: {}, handler: async (ctx) => { const { table } = ctx.db as unknown as GenericDatabaseReaderWithTable<DataModel>; return await table("loans").query().collect(); } });
export const four = query({ args: {}, handler: (ctx) => (ctx.db as any)["table"]("loans").query().collect() });
export const five = query({ args: {}, handler: (ctx) => (ctx.db as any).system.table("_storage").query().collect() });
`,
    });
    expect(r.findings.filter((f) => f.code === "db-table").map((f) => f.line)).toEqual([6, 8, 9, 10]);
    expect(r.findings.filter((f) => f.code === "system-table").map((f) => f.line)).toEqual([11]);
  });

  it("a trigger that refuses still narrows its change", async () => {
    const { r, errors } = await convert("trigger", {
      "fns.ts": `${HEAD}import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import { internalMutation as raw } from "./_generated/server";
const triggers = new Triggers<DataModel, MutationCtx & { desk: string }>();
triggers.register("books", async (ctx, change) => {
  if (change.operation === "delete") return;
  const row = await ctx.db.query("tallies").withIndex("by_shelf", (q) => q.eq("shelf", change.newDoc.shelf + ctx.auth)).first();
  if (row) await ctx.db.patch(row._id, { n: row.n + (change.operation === "insert" ? change.newDoc.copies : change.oldDoc.copies) });
  else console.log(ctx.desk);
});
const mutation = customMutation(raw, customCtx((ctx: MutationCtx) => triggers.wrapDB({ ...ctx, desk: "front" })));
export const add = mutation({ args: { title: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("books", { ...a, shelf: "a", copies: 1 }); } });
`,
    });
    expect(r.outputs["fns.ts"]).toContain("the trigger on books is not migrated yet");
    expect(errors.filter((e) => /possibly 'null'/.test(e))).toEqual([]);
  });
});
