// A helper that takes one member of the ctx by its type (`{ runQuery: QueryCtx["runQuery"] }`, #238), in an app with the types that
// Convex generates of a schema: a ctx is a `GenericQueryCtx<DataModel>` there, and other functions are given a part of it by `Pick`.
// What they say of types is no value that could be given for a ctx. What may be one still keeps the helper async: the rows of
// migrate-run-shapes.test.ts are run with these types too, and those here hide one in the same types that a ctx is given by.
import { describe, expect, it } from "vitest";
import { answered, app } from "./migrate-app.ts";

const HEAD = `import { abortSowing } from "@convex-dev/sowing";
import { customCtx, customQuery } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import type { GenericActionCtx, GenericDataModel, GenericMutationCtx, GenericQueryCtx } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
type Any = QueryCtx | MutationCtx;
type AnyOf<D extends GenericDataModel> = GenericQueryCtx<D> | GenericMutationCtx<D> | GenericActionCtx<D>;
const BODIES = (internal as any).b.bodies;
export const bodies = internalQuery({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => { const out: string[] = []; for (const id of ids) { const d = await ctx.db.get(id as Id<"docs">); if (!d) throw new Error("missing"); out.push(d.body); } return out; } });
async function seedsOf(ctx: { runQuery: QueryCtx["runQuery"] }, ids: readonly string[]): Promise<string[]> { const all: string[] = await ctx.runQuery(BODIES, { ids: [...ids] }); return all.map((x) => x + " seed"); }
const loose: any = {};
`;
const FILES = {
  "_generated/api.js": 'import { anyApi } from "convex/server";\nexport const internal = anyApi;\n',
  "../node_modules/@convex-dev/sowing/package.json": '{ "name": "@convex-dev/sowing", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/@convex-dev/sowing/index.js": "export const abortSowing = async () => true;\n",
  "../node_modules/@convex-dev/sowing/index.d.ts": 'import type { GenericDataModel, GenericMutationCtx } from "convex/server";\nexport declare function abortSowing(ctx: Pick<GenericMutationCtx<GenericDataModel>, "runMutation" | "runQuery">, id: string): Promise<boolean>;\n/** Has the name of a ctx, and is none. */\nexport interface GenericQueryCtx<T> { each(run: (c: T) => void): void }\n',
  "../node_modules/racks/index.d.ts": "export declare class Rack<T> { get(): T }\nexport declare class Rail { runQuery(ref: any, args: object): Promise<any> }\nexport interface Shelf<T> { ctx: T }\nexport declare class Crate<T> { ctx: T; n: number }\n/** A copy with members of its own. */\nexport declare function counted(ctx: unknown): any;\n",
};
const f = (body: string) => `export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`;
const PLAIN = f("return await seedsOf(ctx, [id]);");
const SOIL = 'async function soilOf(ctx: Pick<QueryCtx, "db">, id: Id<"docs">) { return (await ctx.db.get(id))?.body; }\n';
const ASK = 'async function askOne<T>(ctx: Pick<Any, "runQuery">, id: string) { return (await ctx.runQuery(BODIES, { ids: [id] })) as T | null; }\n';
/** A function that is given a ctx of this type, and gives it on. */
const near = (type: string, body: string) => `export async function near(ctx: ${type}, id: Id<"docs">) { ${body} }\n`;

let n = 0;
const converted = async (source: string) => {
  const { r } = await app(`ctx-parts-${++n}`, HEAD + source, FILES, true);
  const out = r.outputs["b.ts"]!;
  expect(out).toMatch(/^(async )?function seedsOf\(/m);
  return { isSync: /^function seedsOf\(/m.test(out), said: r.findings.filter((x) => x.severity === "manual" && /seedsOf|\bf stays/.test(x.message)) };
};

describe("a helper that takes one member of the ctx, with the types that Convex generates", () => {
  it.each<[string, string]>([
    ["alone", ""],
    ...["QueryCtx", "MutationCtx", "Any", "GenericQueryCtx<DataModel>"].flatMap((type): Array<[string, string]> => [
      [`beside a ${type} that is given for its database`, SOIL + near(type, "return await soilOf(ctx, id);")],
      [`beside a ${type} that is given for what it runs`, ASK + near(type, "return await askOne<string[]>(ctx, id);")],
    ]),
    ["beside an ActionCtx that is given for what it runs", 'async function sow(ctx: Pick<ActionCtx, "runMutation">) { await ctx.runMutation(BODIES, {}); }\n' + near("ActionCtx", "await sow(ctx);")],
    ["beside triggers that have a ctx of their own", "export const triggers = new Triggers<DataModel, MutationCtx & { seen: string[] }>();\n"],
    ["beside a ctx that a package of Convex's is given", near("MutationCtx", "return await abortSowing(ctx, id);")],
    ["beside a cast to less", near("QueryCtx", 'return !!(ctx as Partial<Pick<AnyOf<DataModel>, "runQuery">>).runQuery;')],
    ["beside a part of a ctx with more in it", `type With<T> = QueryCtx & { of: T };\nasync function soil(ctx: Pick<With<Doc<"docs">>, "db">) { return await ctx.db.query("docs").first(); }\n${near('With<Doc<"docs">>', "void id; return await soil(ctx);")}`],
    ["beside a builder that adds nothing to the ctx", `const own = customQuery(query, customCtx(async (ctx) => { await ctx.auth.getUserIdentity(); return {}; }));\n${SOIL}export const g = own({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await soilOf(ctx, id) });\n`],
    ["beside a ctx with more in it, by a type of the app's", `type With<T> = QueryCtx & { of: T };\n${SOIL}${near('With<Doc<"docs">>', "return await soilOf(ctx, id);")}`],
    ["beside a cast that says less of an object that has a database", `${SOIL}${near('{ db: QueryCtx["db"]; at: number }', 'return await soilOf(ctx as Pick<QueryCtx, "db">, id);')}`],
    ["beside a type that extends one of the language's", 'interface Named<T> extends Set<T> { at?: number }\nconst sizeOf = (g: Named<string> | Map<string, QueryCtx>) => g.size;\nexport const add = (g: Named<string>, c: QueryCtx, by: Named<QueryCtx>) => { g.add("a"); by.add(c); return sizeOf(g); };\n'],
    ["beside a function that says more of what it gives in another place", 'function same(c: QueryCtx): QueryCtx;\nfunction same(c: Any): Any { return c; }\n' + near("QueryCtx", "return await same(ctx).db.get(id);")],
  ])("%s: converts", async (_, source) => {
    expect(await converted(source + PLAIN)).toEqual({ isSync: true, said: [] });
  });

  it("answers as the original, of a query, of a mutation, through helpers of helpers, and where the query fails", async () => {
    const source = `${SOIL}${ASK}export const triggers = new Triggers<DataModel, MutationCtx & { seen: string[] }>();
async function middle(ctx: Any, ids: readonly string[]) { return { seeds: await seedsOf(ctx, ids), soil: await soilOf(ctx, ids[0] as Id<"docs">), asked: await askOne<string[]>(ctx, ids[0]!) }; }
async function outer(ctx: Any, ids: readonly string[]) { return [await middle(ctx, ids), await seedsOf({ runQuery: ctx.runQuery }, ids)]; }
export const byQuery = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await seedsOf(ctx, [id, id]) });
export const byHelpers = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await outer(ctx, [id]) });
export const byMutation = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const was = await seedsOf(ctx, [id]); await ctx.db.patch(id, { body: "wet" }); await ctx.db.insert("audit", { by: was.join() }); return [was, await outer(ctx, [id])]; } });
export const gone = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.delete(id); await ctx.db.insert("audit", { by: "gone" }); return await seedsOf(ctx, [id]); } });
export const caught = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.delete(id); try { return await outer(ctx, [id]); } catch { await ctx.db.insert("audit", { by: "none" }); return "none"; } } });
`;
    const a = await app(`ctx-parts-${++n}`, HEAD + source, FILES);
    for (const name of ["seedsOf", "middle", "outer"]) expect(a.text).toMatch(new RegExp(`^function ${name}\\(`, "m"));
    const out = await answered(a, [{ fn: "byQuery", kind: "query" }, { fn: "byHelpers", kind: "query" }, ...["byMutation", "gone", "caught"].map((fn) => ({ fn, kind: "mutation" as const }))]);
    for (const x of Object.values(out)) expect(x).toEqual({ original: x.original, converted: x.original });
    expect(out.byQuery!.original[0]).toEqual({ value: ["secret seed", "secret seed"] });
    expect(out.gone!.original[0]).toEqual({ error: "missing" });
    expect(out.caught!.original[0]).toEqual({ value: "none" });
  });

  // (Each has something under `runQuery` that nothing shows to be the ctx's, by a type that says which members of another it has.)
  const EACH = "const all: Array<Promise<string[]>> = []; g.each((c) => { all.push(seedsOf(c, [id])); }); return await Promise.all(all);";
  const RACKS = 'import { counted, type Crate, type Shelf } from "racks";\n';
  const CTXS = 'type Ctxs = Record<"near" | "far", QueryCtx>;\n';
  const KEPT = "interface Kept extends Set<QueryCtx> { at?: number }\nasync function mid(g: Kept) { for (const c of g) return await seedsOf(c, []); return []; }\n";
  const HOLDER = "type Holder<T> = { each(f: (c: T) => void): void; n: number };\n";
  it.each<[string, string]>([
    ["what a function of a picked object is called with", `${HOLDER}const h: Pick<Holder<any>, "each"> = loose;\n${f(`const g: Pick<Holder<QueryCtx>, "each"> = h; ${EACH}`)}`],
    ["what a function of a picked object is called with, by types whose parameters are in another order", `type Pair<T, K> = { each(f: (c: T) => void): void; k?: K };\ntype Flip<K, T> = { each(f: (c: T) => void): void; k?: K };\nconst h: Pick<Flip<string, any>, "each"> = loose;\n${f(`const g: Pick<Pair<QueryCtx, string>, "each"> = h; ${EACH}`)}`],
    ["what a function picked of a type parameter is called with", `${HOLDER}async function mid<T extends { each(f: (c: QueryCtx) => void): void }>(g: Pick<T, "each">, id: string) { ${EACH} }\nconst h: Pick<Holder<any>, "each"> = loose;\n${f("return await mid(h, id);")}`],
    ["what a function picked of any is called with", `${HOLDER}const h: Pick<any, "each"> = { each: 1 };\n${f(`const g: Pick<Holder<QueryCtx>, "each"> = h; ${EACH}`)}`],
    ["what triggers have for a ctx, by their type", `const h: Triggers<DataModel, any> = new Triggers<DataModel, any>();\nconst g: Triggers<DataModel, MutationCtx> = h;\ng.register("docs", async (c, change) => { await seedsOf(c, [change.id]); });\n${PLAIN}`],
    ["what a map has, all of whose members may be missing", `const h: Partial<Map<string, any>> = new Map();\n${f('const g: Partial<Map<string, QueryCtx>> = h; return await seedsOf(g.get!("a")!, [id]);')}`],
    ["what a map has, picked of two kinds of maps", `const h: Pick<Map<string, any>, "get"> = new Map();\n${f('const g: Pick<ReadonlyMap<string, QueryCtx>, "get"> = h; return await seedsOf(g.get("a")!, [id]);')}`],
    ["a member that may be missing", `const h: Partial<{ ctx: any }> = {};\n${f("const g: Partial<{ ctx: QueryCtx }> = h; return await seedsOf(g.ctx!, [id]);")}`],
    ["a member of an object without another one", `declare const h: Omit<{ ctx: any; at: 1 }, "at">;\n${f("const g: { ctx: QueryCtx } = h; return await seedsOf(g.ctx, [id]);")}`],
    ["a member that is asked for without another one", `const h: { ctx: any } = { ctx: 1 };\n${f('const g: Omit<{ ctx: QueryCtx; at: 1 }, "at"> = h; return await seedsOf(g.ctx, [id]);')}`],
    ["a member that is there by its type", `declare const h: Required<{ ctx?: any }>;\n${f("const g: Readonly<{ ctx: QueryCtx }> = h; return await seedsOf(g.ctx, [id]);")}`],
    ["an element of a list that nobody writes to", `const h: Readonly<any[]> = [];\n${f("const g: Readonly<QueryCtx[]> = h; return await seedsOf(g[0]!, [id]);")}`],
    ["a member picked of a type parameter", `async function mid<T extends { ctx: QueryCtx }>(i: Pick<T, "ctx">) { return await seedsOf(i.ctx, []); }\nconst h: { ctx: any } = { ctx: 1 };\n${f("return [id, await mid(h)];")}`],
    ["what a function is called with, of a type of the app's that has the name of one of TypeScript's", `namespace Own { export type Pick<T> = { each(run: (c: T) => void): void }; export type Omit<T> = { each(run: (c: T) => void): void; n?: 1 }; }\nconst h: Own.Omit<any> = loose;\n${f(`const g: Own.Pick<QueryCtx> = h; ${EACH}`)}`],
    ["what a function is called with, of a type of the app's that has the name of a ctx's", `namespace Own { export interface GenericQueryCtx<T> { each(run: (c: T) => void): void } }\nconst h: Own.GenericQueryCtx<any> = loose;\n${f(`const g: Own.GenericQueryCtx<QueryCtx> = h; ${EACH}`)}`],
    ["what a function is called with, of a type of another package of Convex's that has the name of a ctx's", `import type { GenericQueryCtx as Theirs } from "@convex-dev/sowing";\nconst h: Theirs<any> = loose;\n${f(`const g: Theirs<QueryCtx> = h; ${EACH}`)}`],
    ["what an object of a package's class gives", `import { Rack } from "racks";\n${f("return await seedsOf(new Rack<QueryCtx>().get(), [id]);")}`],
    ["an object of a class of the app's over a package's", `import { Rail } from "racks";\nclass Own extends Rail {}\n${f("return await seedsOf(new Own(), [id]);")}`],
    ["the member itself, picked of any", `declare const h: Pick<any, "runQuery">;\n${f("return await seedsOf(h, [id]);")}`],
    ["the member itself, picked of a type of the app's", `interface Own { runQuery: any; at: 1 }\nconst made = (): Pick<Own, "runQuery"> => loose;\n${f("return await seedsOf(made(), [id]);")}`],
    ["what a builder gives, by any", `const own = customQuery(query, customCtx(async (_ctx): Promise<any> => ({ at: 1 })));\nexport const f = own({ args: {}, handler: async (ctx: any) => await seedsOf(ctx, []) });\n`],
    ["what a builder puts on the ctx", `const own = customQuery(query, customCtx(async (_ctx) => ({ runQuery: loose })));\nexport const f = own({ args: {}, handler: async (ctx) => await seedsOf(ctx, []) });\n`],
    ["a whole ctx, by a cast of a database's", `async function up(c: Pick<QueryCtx, "db">, id: string) { return await seedsOf(c as QueryCtx, [id]); }\n${f("return await up(loose, id);")}`],
    // (These were taken for a ctx before too.)
    ["a whole ctx, by a cast of an object that has a database", `async function up(c: Pick<QueryCtx, "db">, id: string) { return await seedsOf(c as QueryCtx, [id]); }\nconst o: { db: QueryCtx["db"]; more?: any } = loose;\n${f("return await up(o, id);")}`],
    ["a member by a record of its name", `const h: { a: any } = { a: 1 };\n${f('const g: Record<"a", QueryCtx> = h; return await seedsOf(g.a, [id]);')}`],
    ["a member by a type that makes its name", `const h: { a: any; b: any } = { a: 1, b: 1 };\n${f('const g: { [K in "a" | "b"]: QueryCtx } = h; return await seedsOf(g.a, [id]);')}`],
    ["a member picked of a type that makes its name", `const h: { a: any; b: any } = { a: 1, b: 1 };\n${f('const g: Pick<{ [K in "a" | "b"]: QueryCtx }, "a"> = h; return await seedsOf(g.a, [id]);')}`],
    ["a member of a record", `const h: Record<string, any> = {};\n${f("const g: { a?: QueryCtx } = h; return await seedsOf(g.a!, [id]);")}`],
    // (A type that says which members of others a value has, where what it says it of is no ctx itself.)
    ["a member of a package's type, without one of the app's", `${RACKS}async function mid(g: Omit<Shelf<QueryCtx> & { n: number }, "n">) { return await seedsOf(g.ctx, []); }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["a member of a package's class, that nobody writes to", `${RACKS}async function mid(g: Readonly<Crate<QueryCtx> & { at: 1 }>) { return await seedsOf(g.ctx, []); }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["a member of what a Promise gives", `${RACKS}async function mid(g: Promise<Omit<Shelf<QueryCtx> & { n: number }, "n">>) { return await seedsOf((await g).ctx, []); }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["a member of a package's type, of a type parameter", `${RACKS}async function mid<T extends QueryCtx>(g: Omit<Shelf<T> & { at: 1 }, "at">) { return await seedsOf(g.ctx, []); }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["a member picked of any, for one of a package's type", `${RACKS}async function mid(h: Pick<any, "ctx">) { const g: Pick<Shelf<QueryCtx>, "ctx"> = h; return await seedsOf(g.ctx, []); }\n${f("return [id, await mid({ ctx: counted(ctx) })];")}`],
    ["a member picked of any, for a record", `${RACKS}async function mid(h: Pick<any, "a">) { const g: Record<string, QueryCtx> = h; return await seedsOf(g.a!, []); }\n${f("return [id, await mid({ a: counted(ctx) })];")}`],
    ["any, all of whose members may be missing", `${RACKS}async function mid(h: Partial<any>) { const g: Partial<Shelf<QueryCtx>> = h; return await seedsOf(g.ctx!, []); }\n${f("return [id, await mid({ ctx: counted(ctx) })];")}`],
    ["a member picked of a type that makes its name, for a record", `${RACKS}async function mid(h: Pick<{ [K in "a" | "b"]: any }, "a">) { const g: Record<string, QueryCtx> = h; return await seedsOf(g.a!, []); }\n${f("return [id, await mid({ a: counted(ctx) })];")}`],
    ["a member of a type that makes its name, for a record", `${RACKS}async function mid(h: { [K in "a" | "b"]: any }) { const g: Record<string, QueryCtx> = h; return await seedsOf(g.a!, []); }\n${f("return [id, await mid({ a: counted(ctx), b: 1 })];")}`],
    ["a member of a record of one name, for a record", `${RACKS}async function mid(h: Record<"a", any>) { const g: { [k: string]: QueryCtx } = h; return await seedsOf(g.a!, []); }\n${f("return [id, await mid({ a: counted(ctx) })];")}`],
    // (A database, by its type, that is taken for more of a ctx where nothing is cast.)
    ["what may be of a ctx, of what is given for its database", `${RACKS}async function mid(c: Pick<QueryCtx, "db">) { const o: Partial<QueryCtx> = c; return o.runQuery ? await seedsOf({ runQuery: o.runQuery }, []) : []; }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["a database or a ctx, that is asked which", `${RACKS}async function mid(c: Pick<QueryCtx, "db"> | QueryCtx) { return "runQuery" in c ? await seedsOf(c, []) : []; }\n${f('const c: Pick<QueryCtx, "db"> = counted(ctx); return [id, await mid(c)];')}`],
    ["a database, cast to it or a ctx", `${RACKS}async function mid(c: Pick<QueryCtx, "db">) { const o = c as Pick<QueryCtx, "db"> | QueryCtx; return "runQuery" in o ? await seedsOf(o, []) : []; }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["all of a ctx but the member, and then what may be of one", `${RACKS}async function mid(c: Omit<QueryCtx, "runQuery">) { const o: Partial<QueryCtx> = c; return o.runQuery ? await seedsOf({ runQuery: o.runQuery }, []) : []; }\n${f("return [id, await mid(counted(ctx))];")}`],
    ["an object without its ctx, for one that may have it", `${RACKS}async function mid(c: Omit<{ ctx: QueryCtx; at: number }, "ctx">) { const o: { at: number; ctx?: QueryCtx } = c; return o.ctx ? await seedsOf(o.ctx, []) : []; }\n${f("return [id, await mid(counted({ at: 1, ctx }))];")}`],
    ["a database, for an object that may have a ctx", `${RACKS}async function mid(c: Pick<QueryCtx, "db">) { const o: { db: QueryCtx["db"]; near?: QueryCtx } = c; return o.near ? await seedsOf(o.near, []) : []; }\n${f("return [id, await mid(counted({ db: ctx.db, near: ctx }))];")}`],
    // (A record of the names of ctxs, that goes by a name of its own.)
    ["any, for a record with a name", `${RACKS}${CTXS}async function mid(g: Ctxs) { return await seedsOf(g.near, []); }\n${f("return [id, await mid(counted({ near: ctx, far: ctx }))];")}`],
    ["a member picked of a record with a name", `${RACKS}${CTXS}async function mid(g: Pick<Ctxs, "near">) { return await seedsOf(g.near, []); }\n${f("return [id, await mid(counted({ near: ctx }))];")}`],
    ["a member of a record with a name, that nobody writes to", `${RACKS}${CTXS}async function mid(g: Readonly<Ctxs>) { return await seedsOf(g.near, []); }\n${f("return [id, await mid(counted({ near: ctx, far: ctx }))];")}`],
    ["a member of a record with a name, in an object", `${RACKS}${CTXS}async function mid(i: { all: Ctxs }) { return await seedsOf(i.all.near, []); }\n${f("return [id, await mid(counted({ all: { near: ctx, far: ctx } }))];")}`],
    ["an object of any, for a record with a name", `${RACKS}${CTXS}async function mid(h: { near: any; far: any }) { const g: Ctxs = h; return await seedsOf(g.near, []); }\n${f("return [id, await mid({ near: counted(ctx), far: 1 })];")}`],
    // (An `any` that is given for a database may be a whole ctx, and be taken for one where no type is compared.)
    ["any that is given for a database", `${SOIL}export const g = async (id: Id<"docs">) => await soilOf(loose, id);\n${PLAIN}`],
    ["any that is given for a database that may be missing", `export const g = () => { const c: Partial<Pick<QueryCtx, "db"> & { at: 1 }> = loose; return c.db; };\n${PLAIN}`],
    ["any that is given for a list of databases", `export const g = async () => { const all: Array<Pick<Any, "db" | "auth">> = loose; return all.length; };\n${PLAIN}`],
    ["a list of any that is given for one of databases", `export const g = async () => { const those: any[] = []; const all: Array<Pick<QueryCtx, "db">> = those; return all.length; };\n${PLAIN}`],
    ["any that is cast to a database", `${SOIL}export const g = async (id: Id<"docs">) => await soilOf(loose as Pick<QueryCtx, "db">, id);\n${PLAIN}`],
    ["any that is given for a ctx without the member", `export const g = () => { const c: Omit<QueryCtx, "runQuery"> = loose; return c.db; };\n${PLAIN}`],
    ["what an overload says is a ctx, given a database", `${RACKS}function up(c: Pick<QueryCtx, "db">): QueryCtx;\nfunction up(c: any): any { return c; }\n${f("return [id, await seedsOf(up(counted(ctx)), [])];")}`],
    ["what a method that says that it takes a database is", `${RACKS}const o: { go(c: Pick<QueryCtx, "db">): Promise<string[]> } = { go: async (c: QueryCtx) => await seedsOf(c, []) };\n${f("return [id, await o.go(counted(ctx))];")}`],
    // (These were taken for a ctx before too.)
    ["a member of an object of any, for one of a package's type", `${RACKS}async function mid(g: Shelf<QueryCtx>) { return await seedsOf(g.ctx, []); }\n${f("const h: { ctx: any; n: number } = { ctx: counted(ctx), n: 1 }; return [id, await mid(h)];")}`],
    ["any, for a set of ctxs with a name", `${RACKS}${KEPT}${f("return [id, await mid(counted(ctx))];")}`],
    ["a set of any, for a set of ctxs with a name", `${RACKS}${KEPT}${f("const h: Set<any> = new Set([counted(ctx)]); return [id, await mid(h)];")}`],
    ["what a function gives that says more of it in another place", `${RACKS}function up(c: QueryCtx): QueryCtx;\nfunction up(c: any): any { return counted(c); }\n${f("return [id, await seedsOf(up(ctx), [])];")}`],
    ["triggers of a class that is anything", `${RACKS}const T: typeof Triggers = counted(1);\nconst made: Triggers<DataModel, MutationCtx> = new T<DataModel, MutationCtx>();\nmade.register("docs", async (c, change) => { await seedsOf(c, [change.id]); });\n${PLAIN}`],
  ])("%s: stays", async (_, source) => {
    const { isSync, said } = await converted(source);
    expect(isSync).toBe(false);
    expect(said).not.toEqual([]);
  });
});
