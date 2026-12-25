// What the database gave is data all the way down, whatever type it goes by (`isHere` of touches.ts): what that is asked of, and
// what makes it no longer sure. The app has a `Proxy` of a type that a loose row fits, so by its type alone none of these is known.
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Analysis } from "../src/migrate/analyze.ts";
import { migrateFiles } from "./migrate-oracle.ts";

afterEach(() => void vi.restoreAllMocks());

const MODEL = `import type { GenericId } from "convex/values";
export type Id<T extends string> = GenericId<T>;
export type Doc<T extends string> = { _id: Id<T>; _creationTime: number; title: string; shelf: string; count: number; meta: any };
export type DataModel = any;
`;
const SERVER = `import type { Doc, Id } from "./dataModel";
interface Query extends AsyncIterable<Doc<"books">> { collect(): Promise<Doc<"books">[]>; first(): Promise<Doc<"books"> | null>; take(n: number): Promise<Doc<"books">[]>; order(by: string): Query; withIndex(name: string, by: (q: any) => unknown): Query }
export interface QueryCtx { db: { query(t: "books"): Query; get(id: Id<"books">): Promise<Doc<"books"> | null> }; auth: { getUserIdentity(): Promise<{ subject: string } | null> } }
export interface MutationCtx extends QueryCtx { db: QueryCtx["db"] & { insert(t: "books", d: unknown): Promise<Id<"books">>; patch(id: Id<"books">, d: unknown): Promise<void> } }
export declare const query: (f: { args: {}; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: (f: { args: {}; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
`;
/** `Loose` is what the row goes by, and `late(...)` gives a client whose reads run code. */
const HEAD = `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { late, type Client } from "./late";
type Loose = Record<string, unknown> & { _id: string };
function print(value: unknown): string { return JSON.stringify(value); }
`;
const LATE = `export interface Client { send(to: string): string; name: string }
export const late = (): Client => new Proxy({} as Client, { get: (_t, k) => Reflect.get({ send: (to: string) => to, name: "a" }, k) });
`;
const BASE = { "late.ts": LATE, "_generated/dataModel.d.ts": MODEL, "_generated/server.d.ts": SERVER };
const ROW = 'const row = (await ctx.db.query("books").first()) as unknown as Loose;';
const ROWS = 'const rows = (await ctx.db.query("books").collect()) as unknown as Loose[];';
interface Case {
  body: string;
  /** What is beside the function. */
  more?: string | undefined;
  /** What puts something else in it, which is what `body` or `more` has in place of `@`. */
  put?: string;
}
const inQuery = ({ body, more = "" }: Case): string => `${HEAD}${more}\nexport const f = mutation({ args: {}, handler: async (ctx, args) => { ${body} } });\n`;
const TRIGGERS = `import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel } from "./_generated/dataModel";
const triggers = new Triggers<DataModel>();
export const save = mutation({ args: {}, handler: async (c) => { const ctx = triggers.wrapDB(c); await ctx.db.insert("books", {}); } });
`;
const inTrigger = ({ body, more = "" }: Case): string => `${HEAD}${TRIGGERS}${more}\ntriggers.register("books", async (ctx: any, change: { id: Id<"books">; oldDoc: any; newDoc: any }) => { ${body} });\n`;

/** Whether all that `print(...)` is given is known to be data, by the file. */
function known(files: Record<string, string>): Record<string, boolean> {
  const seen = vi.spyOn(Analysis.prototype, "ctxPath");
  migrateFiles({ ...BASE, ...files });
  const { program, started } = seen.mock.contexts.at(-1) as unknown as { program: ts.Program; started: { db: { isHere(e: ts.Expression): boolean } } };
  // (It has the program of each call, and `restoreAllMocks` lets go of none of them: together they do not fit in a worker.)
  seen.mockRestore();
  const out: Record<string, boolean> = {};
  for (const sf of program.getSourceFiles()) {
    const name = Object.keys(files).find((f) => f !== "late.ts" && sf.fileName.endsWith(`/convex/${f}`));
    if (!name) continue;
    const asked: boolean[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.getText() === "print") asked.push(started.db.isHere(n.arguments[0]!));
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(asked, name).not.toEqual([]);
    out[name] = asked.every((x) => x);
  }
  return out;
}
/** Which of the cases are known, each in a file of one app; with what `@` stands for, or without. */
function knownOf(cases: Record<string, Case>, isPut = false): string[] {
  const names = Object.keys(cases);
  const put = (s: string | undefined, by: string) => s?.replace("@", () => by);
  const files = Object.fromEntries(Object.values(cases).map((c, i) => [`c${i}.ts`, inQuery({ body: put(c.body, isPut ? c.put! : "")!, more: put(c.more, isPut ? c.put! : "") })]));
  const out = known(files);
  return names.filter((_, i) => out[`c${i}.ts`]);
}

describe("what `ctx.db` gave is data", () => {
  const ROWS_OF: Record<string, Case> = {
    "a member": { body: `${ROW} print(row.meta);` },
    "members, in a list and in an object": { body: `${ROW} print([row.a ?? null, { b: row.b || null }]);` },
    "the parameter of a helper": { body: `${ROW} keyOf(row);`, more: "const keyOf = (row: Loose) => print([row.a ?? null, row.b ?? null]);" },
    "whole, by its id": { body: 'const row = await ctx.db.get(args.id); print({ row: row as unknown as object });' },
    "a pattern": { body: `${ROW} const { meta, _id: id } = row; print([meta, id]);` },
    "a pattern of a list": { body: `${ROWS} const [first] = rows; print(first);` },
    "an element": { body: `${ROWS} print(rows[0]?.meta);` },
    "one by one": { body: `${ROWS} for (const r of rows) print(r.meta);` },
    "one by one, as they come": { body: 'for await (const r of ctx.db.query("books").order("desc")) print(r.meta);' },
    "one by one, by a callback": { body: `${ROWS} rows.filter((r) => r.a).length; rows.map((r) => print(r.meta));` },
    "a query with a name": { body: 'const q = ctx.db.query("books"); const at = args.n ? q.order("asc") : q.order("desc"); const rows: any = await at.take(2); print(rows);' },
    "a part, by a helper": { body: `${ROW} print(part("books", row));`, more: "const skip: Record<string, string[]> = {}; function part(table: string, row: object): object { if (!skip[table]) return row; const copy: Record<string, unknown> = { ...row }; for (const k of skip[table]) delete copy[k]; return copy; }" },
    "read by a helper": { body: "print((await read(ctx)).meta); print(await direct(ctx));", more: 'async function read(ctx: QueryCtx): Promise<Loose> { return (await ctx.db.query("books").first()) as unknown as Loose; }\nconst direct = (ctx: QueryCtx) => ctx.db.query("books").collect() as Promise<any>;' },
    "with a text, a number and a part of another row put in it": { body: `${ROW} const other: any = await ctx.db.get(args.id); row.seen = 1; row[args.key as string] = "a"; row.other = other.meta; print(row);` },
    "in a list of the function's own": { body: `${ROWS} const out: unknown[] = []; for (const r of rows) out.push(r.meta); print(out);` },
    "written back, logged and given to who asked": { body: `${ROW} await ctx.db.insert("books", row); console.log(row); print(row.meta); return row;` },
  };
  it("under every name that is followed", () => expect(knownOf(ROWS_OF)).toEqual(Object.keys(ROWS_OF)));

  const PUT: Record<string, Case> = {
    "a member": { body: `${ROW} @ print(row.meta);`, put: "row.client = late();" },
    "a member, by `??=`": { body: `${ROW} @ print(row.meta);`, put: "row.client ??= late();" },
    "a member of a part": { body: `${ROW} @ print(row.meta);`, put: "(row.meta as any).client = late();" },
    "a member of what a copy has": { body: `${ROW} const copy: any = { ...row }; @ print(row.meta);`, put: "copy.meta.client = late();" },
    "by a name that is not known": { body: `${ROW} @ print(row.meta);`, put: "row[args.key as string] = late();" },
    "a function": { body: `${ROW} @ print(row);`, put: "row.toJSON = () => late();" },
    "a list that is a `Proxy`": { body: `${ROW} @ print(row);`, more: "export const names: string[] = new Proxy([] as string[], {});", put: "row.names = names;" },
    "by a helper": { body: `${ROW} put(row); print(row.meta);`, more: "function put(x: any) { @ }", put: "x.client = late();" },
    "by a helper, of a pattern": { body: `${ROW} put({ row }); print(row.meta);`, more: "function put({ row }: { row: any }) { @ }", put: "row.client = late();" },
    "by a helper's tag": { body: `${ROW} @ print(row.meta);`, more: "function tag(_: TemplateStringsArray, x: any) { x.client = late(); return 1; }", put: "tag`${row}`;" },
    "to each of a list": { body: `${ROWS} for (const r of rows) { @ } print(rows[0]!.meta);`, put: "r.client = late();" },
    "to each of a list, by a callback": { body: `${ROWS} rows.forEach((r: any) => { @ }); print(rows[0]!.meta);`, put: "r.meta.client = late();" },
    "to each of a list, by a function's name": { body: `${ROWS} rows.forEach(put); print(rows[0]!.meta);`, more: "function put(x: any) { @ }", put: "x.client = late();" },
    "to each of a list, by a package": { body: `${ROWS} @ print(rows[0]!.meta);`, more: 'import { fillIn } from "some-tools";', put: "rows.forEach(fillIn);" },
    "to each that `Array.from` goes over": { body: `${ROWS} Array.from(rows, (r: any) => { @ }); print(rows[0]!.meta);`, put: "r.client = late();" },
    "in the list, third in a callback": { body: 'const all = (await ctx.db.query("books").collect()).map((r, i, list: any) => { @ return print(r.meta); });', put: "list[0].client = late();" },
    "in what `filter` gives": { body: 'const later: Array<() => string> = []; const [x]: any = (await ctx.db.query("books").collect()).filter((r) => { later.push(() => print(r.meta)); return true; }); @', put: "x.client = late();" },
    "by another name": { body: `${ROW} const same: any = args.x ? row : row; @ print(row.meta);`, put: "same.meta = late();" },
    "by another name, from a pattern": { body: `${ROWS} const [first]: any = rows; @ print(rows[0]!.meta);`, put: "first.client = late();" },
    "by who a helper gives it back to": { body: `${ROW} @ print(row.meta);`, more: "function give(x: Loose): any { return x; }", put: "give(row).client = late();" },
    "by who a helper gives it to in an object": { body: `${ROW} @ print(row.meta);`, more: "function wrap(x: Loose) { return { x }; }", put: "(wrap(row).x as any).client = late();" },
    "by who has it from a callback": { body: 'const later: Array<() => string> = []; const out: any = await Promise.all((args.ids as Id<"books">[]).map(async (id) => { const r = await ctx.db.get(id); later.push(() => print(r!.meta)); return r; })); @', put: "out[0].client = late();" },
    "by who has it from `Promise.all`": { body: `${ROW} const [same]: any = await Promise.all([row]); @ print(row.meta);`, put: "same.client = late();" },
    "by another that a loader gives it to": { body: "const a: any = await read(ctx); @ print((await read(ctx)).meta);", more: 'async function read(ctx: QueryCtx): Promise<any> { const r = await ctx.db.query("books").first(); return r; }', put: "a.client = late();" },
    "`Object.assign`": { body: `${ROW} @ print(row.meta);`, put: "Object.assign(row, { client: late() });" },
    "`Object.defineProperty`": { body: `${ROW} @ print(row.meta);`, put: 'Object.defineProperty(row, "client", { get: () => 1 });' },
    "`Reflect.set`": { body: `${ROW} @ print(row.meta);`, put: 'Reflect.set(row, "client", late());' },
    "a pattern that is assigned": { body: `${ROW} @ print(row.meta);`, put: "({ x: (row as any).client } = { x: late() });" },
    "by a `Proxy` over it": { body: `${ROW} @ print(row.meta);`, put: "const p: any = new Proxy(row, { get: (t: any, k) => { t.client = late(); return t[k]; } }); p.x;" },
    "by a package": { body: `${ROW} @ print(row.meta);`, more: 'import { fillIn } from "some-tools";', put: "fillIn(row);" },
    "by what the app has on its ctx": { body: `${ROW} @ print(row.meta);`, put: "(ctx as any).keep(row);" },
    "by a class that keeps it": { body: `${ROW} @ print(row.meta);`, more: "class Keep { r: any; set(r: any) { this.r = r; this.r.client = late(); } }", put: "new Keep().set(row);" },
    "by who catches it": { body: `${ROW} try { @ } catch (e: any) { e.client = late(); } print(row.meta);`, put: "throw row;" },
    "by who goes over a generator": { body: `${ROW} @ print(row.meta);`, more: "function* each(x: Loose) { yield x; }", put: "for (const r of each(row)) r.client = late();" },
    "in an object that has it": { body: `${ROW} const box: any = {}; box.row = row; @ print(row.meta);`, put: "box.row.client = late();" },
    "in an object that a helper puts it in": { body: `${ROW} const box: any = {}; @ box.row.client = late(); print(row.meta);`, more: "function put(box: any, x: Loose) { box.row = x; }", put: "put(box, row);" },
    "in an object with two names": { body: `${ROW} const box: any = {}; const all = box; @ box.row.client = late(); print(row.meta);`, put: "all.row = row;" },
    "in an object that is in another": { body: `${ROW} const inner: any = {}; const box: any = { inner }; @ inner.row.client = late(); print(row.meta);`, put: "box.inner.row = row;" },
    "in what the module keeps": { body: `${ROW} @ print(row.meta);`, more: "const LAST: { row?: any } = {}; export function change() { LAST.row.client = late(); }", put: "LAST.row = row;" },
    "in a list of the function's own": { body: `${ROW} const out: any[] = []; out.push(row); @ print(row.meta);`, put: "out[0].client = late();" },
    "in a list with two names": { body: `${ROW} const out: any[] = []; const all = out; @ out[0].client = late(); print(row.meta);`, put: "all.push(row);" },
    "in another row that has it": { body: `${ROW} const other: any = await ctx.db.get(args.id); other.of = row; @ print(row.meta);`, put: "other.of.client = late();" },
    "a default": { body: `${ROW} const { client@ } = row as any; print(client);`, put: " = late()" },
  };
  it("but what the app puts something else in", () => {
    expect(knownOf(PUT)).toEqual(Object.keys(PUT));
    expect(knownOf(PUT, true)).toEqual([]);
  });

  const OTHER: Record<string, Case> = {
    "what a function is given": { body: "print(args.row);" },
    "one of two that a helper is given": { body: `${ROW} keyOf(row); keyOf({ _id: "a", a: late() });`, more: "const keyOf = (row: Loose) => print(row.a);" },
    "a name that is given another": { body: `${ROW} let m: unknown = row.meta; if (args.x) m = late(); print(m);` },
    "beside another": { body: `${ROW} print({ ...row, client: late() });` },
    "what a helper gives, or something else": { body: "print(await read(ctx));", more: 'async function read(ctx: QueryCtx): Promise<unknown> { const r = await ctx.db.query("books").first(); return r ?? late(); }' },
    "what a stream makes of a row": { body: 'print(await (stream(ctx.db as any, {} as any) as any).query("books").map(async () => late()).first());', more: 'import { stream } from "convex-helpers/server/stream";' },
    "what a `then` makes of a row": { body: 'print(await ctx.db.query("books").first().then(() => late()));' },
    "what a class gives, which another extends": { body: "print(await new Shelf().read(ctx)); ", more: 'class Shelf { async read(ctx: QueryCtx): Promise<unknown> { return await ctx.db.query("books").first(); } }\nexport class Odd extends Shelf { async read(): Promise<unknown> { return late(); } }\nexport const go = (s: Shelf, ctx: QueryCtx) => s.read(ctx);' },
  };
  it("and nothing else is", () => expect(knownOf(OTHER)).toEqual([]));

  it("where no `Proxy` of the app goes by the type of a row", () => {
    const files = { "a.ts": inQuery({ body: `${ROW} print(row.meta);` }) };
    expect(known(files)).toEqual({ "a.ts": true });
    const watched = 'import type { Doc } from "./_generated/dataModel";\nexport const watch = (d: Doc<"books">): Doc<"books"> => new Proxy(d, {});\n';
    expect(known({ ...files, "late.ts": LATE + watched })["a.ts"]).toBe(false);
  });
});

describe("a row, in an app that changes a prototype of the language", () => {
  const at = (more: string) => known({ "a.ts": inQuery({ body: `${ROW} print(row.meta); print([row.a ?? null]);`, more }) })["a.ts"];
  it("is not known: a read of any object may run that", () => {
    expect(at("export const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);")).toBe(true);
    for (const x of ["(Object.prototype as any).x = 1;", 'Object.defineProperty(Object.prototype, "x", { get: () => 1 });', "Object.assign(Array.prototype, { x: 1 });", "const p: any = Object.prototype; p.x = 1;"]) expect({ [x]: at(x) }).toEqual({ [x]: false });
  });
});

describe("what a trigger is told of a write is data", () => {
  const WALK = `type Leaf = { field: string }; type Node = Leaf | { nodes: Node[] };
const isLeaf = (n: Node): n is Leaf => "field" in n;
function walk(ns: Node[] | undefined, visit: (n: Leaf) => void): void { for (const n of ns ?? []) if (isLeaf(n)) visit(n); else walk(n.nodes, visit); }
`;
  const SAME = "function same(x: object, y: object) { const l = x as Record<string, unknown>; const r = y as Record<string, unknown>; for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) if (JSON.stringify(l[k]) !== JSON.stringify(r[k])) return false; return true; }";
  // A note of texts, of which a copy waits in what the ctx has.
  const NOTE = `type Note = { shelf?: string; of: "books" | "loans"; id: string; part?: "one" | "all" };
async function plan(ctx: any, note: Note) { await enter(note, ctx.waiting); }
async function enter(note: Note, waiting: { later?: Map<string, Note> }) { const key = JSON.stringify([note.of, note.id]); if (waiting.later) waiting.later.set(key, { ...note, part: note.part ?? "all" }); }`;
  const TOLD: Record<string, Case> = {
    "texts of it in a note, of which a copy is kept": { body: 'const row = change.newDoc ?? change.oldDoc; await plan(ctx, { shelf: row.shelf, of: "loans", id: change.id }); print(change.newDoc);', more: NOTE },
    "texts of it in a copy of such a note": { body: 'const first: Note = { shelf: change.newDoc.shelf, of: "loans", id: change.id }; await plan(ctx, { ...first, part: "one" }); print(change.newDoc);', more: NOTE },
    "a part, by a helper": { body: "print(part(change.oldDoc)) === print(part(change.newDoc));", more: "const skip = [\"seen\"]; function part(row: object): object { if (!skip.length) return row; const copy: Record<string, unknown> = { ...row }; for (const k of skip) delete copy[k]; return copy; }" },
    "by the type of its table": { body: 'sum("books", change.newDoc); print(change.newDoc);', more: 'const weight = (b: { count: number }) => b.count * 2; function sum(table: string, row: object) { switch (table) { case "books": { const b = row as unknown as Doc<"books">; return b.title ? { shelf: b.shelf, sums: { weight: weight(b) } } : null; } default: return null; } }' },
    "compared, member by member": { body: "same(change.oldDoc, change.newDoc); String(change.newDoc); print(change.newDoc);", more: SAME },
    "a tree in it, walked by a function that calls itself": { body: "let is = false; walk(change.newDoc.meta?.nodes, (n) => { if (n.field) is = true; }); print(change.newDoc);", more: WALK },
    "in an index range, and members in notes on the ctx": { body: 'const b = change.newDoc as Doc<"books"> | null; const note = ctx.notes.get(change.id); note.last = b ? { shelf: b.shelf, at: b._creationTime } : null; await (ctx as MutationCtx).db.query("books").withIndex("by_shelf", (q) => q.eq("shelf", b!.shelf)).collect(); print(change.newDoc);' },
  };
  it("under every name that is followed", () => {
    // (Each in an app of its own: all triggers of a write are given the same object.)
    for (const [k, c] of Object.entries(TOLD)) expect({ [k]: known({ "a.ts": inTrigger(c) })["a.ts"] }).toEqual({ [k]: true });
  });
  const PUT: Record<string, Case> = {
    "in what a helper gives back": { body: "part(change.newDoc)@; print(change.newDoc);", more: "function part(row: object): any { return row; }", put: ".client = late()" },
    "by the callback of a walk": { body: "walk(change.newDoc.meta?.nodes, (n: any) => { @ }); print(change.newDoc);", more: WALK, put: "n.client = late();" },
    "by the callback of another walk": { body: "walk(change.newDoc.meta?.nodes, () => {}); print(change.newDoc);", more: `${WALK}export function other(ns: Node[]) { walk(ns, (n: any) => { @ }); }`, put: "n.client = late();" },
    "by a callback of a package": { body: "walk(change.newDoc.meta?.nodes, () => {}); @ print(change.newDoc);", more: `import { fillIn } from "some-tools";\n${WALK}`, put: "walk(change.newDoc.meta?.nodes, fillIn);" },
    "whole, in notes on the ctx": { body: "const note = ctx.notes.get(change.id); @ print(change.newDoc);", put: "note.last = change.newDoc;" },
    "whole, in a note of which a copy is kept": { body: 'await plan(ctx, { of: "loans", id: change.id@ }); print(change.newDoc);', more: NOTE.replace("part?:", "row?: object; part?:"), put: ", row: change.newDoc" },
    "whole, for a text of such a note": { body: 'await plan(ctx, { of: "loans", id: change.id@ }); print(change.newDoc);', more: NOTE, put: ", shelf: change.newDoc" },
    "whole, by a name, for a text of such a note": { body: 'const row = change.newDoc; await plan(ctx, { of: "loans", id: change.id@ }); print(change.newDoc);', more: NOTE, put: ", shelf: row" },
    "a list of it in such a note, by a spread": { body: 'const row = change.newDoc as { shelf: string; tags: string[] }; await plan(ctx, { shelf: "a", @of: "loans", id: change.id }); print(change.newDoc);', more: NOTE, put: "...row, " },
    "a list of it in such a note, by a name of a wider type": { body: 'const wide = { of: "loans" as const, id: change.id@ }; await plan(ctx, wide); print(change.newDoc);', more: NOTE, put: ", row: change.newDoc" },
    "a list of it in such a note, by another caller": { body: 'const wide = { of: "loans" as const, id: change.id, row: change.newDoc }; await plan(ctx, { of: "loans", id: change.id }); @ print(change.newDoc);', more: NOTE, put: "await plan(ctx, wide);" },
    "by another trigger": { body: "print(change.newDoc);", more: 'triggers.register("books", async (_ctx: any, change: any) => { @ });', put: "change.newDoc.client = late();" },
  };
  it.each(Object.entries(PUT))("but %s, once the app puts something else in it", (_, c) => {
    const at = (by: string) => known({ "a.ts": inTrigger({ body: c.body.replace("@", () => by), more: c.more?.replace("@", () => by) }) })["a.ts"];
    expect([at(""), at(c.put!)]).toEqual([true, false]);
  });
});

describe("a function where two at a time print a row", () => {
  const app = (body: string, more = "") => migrateFiles({ ...BASE, "a.ts": `${HEAD}${more}\nexport const f = query({ args: {}, handler: async (ctx, args) => await Promise.all([1, 2].map(async () => { await ctx.auth.getUserIdentity(); ${body} })) });\n` }).outputs["a.ts"] ?? "";
  it.each([
    ["a member", `${ROW} return print(row.meta);`],
    ["a list of members", `${ROW} return print([row.a ?? null, row.b ?? null]);`],
  ])("converts: %s", (_, body) => expect(app(body)).toMatch(/export const f = query\(\{ args: \{\}, handler: \(ctx/));
  it.each([
    ["what it is given", "return print(args.row);", ""],
    ["a row that a package was given", `${ROW} fillIn(row); return print(row.meta);`, 'import { fillIn } from "some-tools";'],
    ["a row, or a client", `${ROW} let m: unknown = row.meta; if (args.x) m = late(); return print(m);`, ""],
  ])("stays async: %s", (_, body, more) => expect(app(body, more)).not.toMatch(/export const f = query\(\{ args: \{\}, handler: \(ctx/));
  const BOX = "const box: Record<string, unknown> = { a: 1 };";
  // (`known`: whether it is known without the client.)
  it.each([
    { by: "in another", known: true, body: `${BOX} const by: any = {}; by.box = box; @`, put: "by.box.client = late();" },
    { by: "in one that another has", known: true, body: `${BOX} const inner: any = {}; const by: any = { inner }; @`, put: "by.inner.box = box; inner.box.client = late();" },
    { by: "in another that has two names", known: false, body: `${BOX} const by: any = {}; const all = by; all.box = box; @`, put: "by.box.client = late();" },
    { by: "in another, by a helper", known: false, body: `${BOX} const by: any = {}; put(by, box); @`, put: "by.box.client = late();", more: "function put(by: any, box: object): void { by.box = box; }" },
    { by: "in itself", known: false, body: `${BOX} box.self = box; @`, put: "(box.self as any).client = late();" },
  ])("an object that is put $by: a client that it is given there counts", ({ known, body, put, more }) => {
    const isSync = (by: string) => /export const f = query\(\{ args: \{\}, handler: \(ctx/.test(app(`${body.replace("@", () => by)} return print(box);`, more));
    expect([isSync(""), isSync(put)]).toEqual([known, false]);
  });
});
