// `ember migrate convex` (#238): what is done with a run and with rules, in the shapes that were refused although each
// step can be followed: a run that a builder puts on the ctx under a computed name, a ctx of which a helper
// takes one member, a record of rules some of which wait, a caught `Promise.all` whose triggers only add to a set of the
// run, a `catch` that throws through a helper, a memo whose loads are judged one by one, an error under another name.
// Each has rows that convert (compared with the original by convex-sim.ts, where it has what they use) and rows that stay.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { load, loadModule, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, mutation, action, type QueryCtx, type MutationCtx } from "./_generated/server";
import { customMutation, customCtx } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; _creationTime: number; name: string };
type ItemId = Id<"items">;
async function sure(ctx: QueryCtx, id: ItemId): Promise<Item> {
  const d = await ctx.db.get(id);
  if (!d) throw new Error("no item " + id);
  return d as Item;
}
`;
const GEN = `type Reader = { get(id: string): Promise<unknown>; query(table: string): any };
type Writer = Reader & { insert(table: string, doc: object): Promise<string>; patch(id: string, doc: object): Promise<null>; delete(id: string): Promise<null> };
type Runs = { runQuery(ref: unknown, args: object): Promise<any> };
export type QueryCtx = Runs & { db: Reader };
export type MutationCtx = Runs & { runMutation(ref: unknown, args: object): Promise<any>; db: Writer };
export type ActionCtx = Runs;
export declare const query: (def: { args?: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: (def: { args?: object; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
export declare const action: (def: { args?: object; handler: (ctx: ActionCtx, args: any) => unknown }) => unknown;
`;
const COUNTED = `export interface Theirs { runQuery(ref: any, args: object): Promise<any> }
export declare function counted<T>(ctx: T): T;
export declare class Counted { constructor(ctx: unknown); runQuery(ref: any, args: object): Promise<any> }
export declare const theirs: Theirs;
`;
/** A module with the ctx given by parts of its type. */
const NEAR = `import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
type Ctx = QueryCtx | MutationCtx;
async function nameOf(ctx: Pick<QueryCtx, "db">, id: Id<"items">) { return (await ctx.db.get(id))?.name; }
async function asked(ctx: Pick<Ctx, "runQuery" | "db">, id: Id<"items">) { return await nameOf(ctx, id); }
export async function both(ctx: Ctx, own: MutationCtx, id: Id<"items">) { return [await nameOf(ctx, id), await asked(own, id)]; }
export const triggers = new Triggers<DataModel, MutationCtx & { seen: string[] }>();
`;
const ARGS = "{ ids, id }: { ids: ItemId[]; id: ItemId }";
const f = (body: string, kind = "mutation", name = "f") => `export const ${name} = ${kind}({ args: {}, handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, ${ARGS}) => {\n  ${body}\n} });\n`;
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ items: defineTable({ name: v.string() }), logs: defineTable({ name: v.string() }) });
`;
let seq = 0;
/** `real`: the types are those that Convex generates of a schema, and this other file is in the app. */
function run(source: string, real?: string) {
  const dir = join(TMP, `migrate-run-shapes-${process.pid}-${seq++}`, "convex");
  mkdirSync(join(dir, "_generated"), { recursive: true });
  if (real !== undefined) convexGenerated(join(dir, ".."));
  for (const [file, text] of [["a.ts", HEAD + source], ...(real === undefined ? [["_generated/server.d.ts", GEN]] : [["schema.ts", SCHEMA], ["near.ts", real]]), ["../package.json", "{}"], ["../node_modules/counted/index.d.ts", COUNTED]] as Array<[string, string]>) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  const said = (is: (x: MigrateResult["findings"][number]) => boolean) => r.findings.filter((x) => x.file !== "near.ts" && is(x)).map((x) => x.message).join("\n");
  return { out: r.outputs["a.ts"] ?? HEAD + source, errors: r.outputs["errors.ts"], why: said((x) => x.severity === "manual"), kept: said((x) => x.code === "kept-load") };
}
const builder = Object.assign((def: unknown): unknown => def, { use: (): unknown => builder });
const HELPERS = { "./_generated/server": { query: builder, mutation: builder, action: builder }, "convex-helpers/server/customFunctions": { customMutation: () => builder, customCtx: builder }, "convex-helpers/server/triggers": { Triggers: class {} }, "convex/values": { ConvexError: class extends Error {} }, "some-errors": { told: (e: unknown, seen: unknown[]) => (seen.includes(e) ? seen.indexOf(e) : seen.push(e) + 100) } };
/** The converted `f` against the original: rows that are there, that are missing, that are asked for twice. */
async function converts(source: string, keeps?: RegExp): Promise<string> {
  const { out, why, kept } = run(source);
  expect(why).toBe("");
  if (keeps) expect(kept).toMatch(keeps);
  else expect(kept).toBe("");
  expect(out).toMatch(/export const f = \w+\(\{ args: \{\}, handler: \(ctx/);
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c", "items:x", "items:a"], []])
    for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "f", HELPERS), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f", HELPERS), { ids, id }, rows));
  return out;
}
/** What would answer otherwise as a cache of results, for the reason `why`: it holds what `keep` gives, and does what the original does. */
async function keeps(source: string, why: RegExp): Promise<void> {
  expect(await converts(source, why)).toMatch(/\b(keep|emberKeep)\(\(\) => /);
}
/** What stays async, which Ember refuses to run, with an item that says why. */
function stays(source: string, why: RegExp): void {
  const r = run(source);
  expect(r.why).toMatch(why);
  expect(r.out).toMatch(/export const f = \w+\(\{ args: \{\}, handler: async/);
}

describe("a run that a builder makes and puts on the ctx", () => {
  const HELPER = `async function load(ctx: MutationCtx, id: ItemId): Promise<Item | null> { return (await ctx.db.get(id)) as Item | null; }
export async function itemOf(ctx: MutationCtx, id: ItemId) {
  const run = (ctx as { tour?: Tour }).tour;
  if (!run) return await load(ctx, id);
  let p = run.items.get(id);
  if (!p) { p = load(ctx, id); run.items.set(id, p); }
  const d = await p;
  if (d) run.names.push(d.name);
  return d;
}
`;
  const LOOP = `function createRuns(): Runs { const out = {} as Record<string, unknown>; for (const [k, a] of Object.entries(KINDS)) out[k] = a.create(); return out as Runs; }`;
  const WRAP = `function wrap<C extends MutationCtx>(ctx: C) { const runs = createRuns(); const wrapped = { ...ctx, ...runs }; return { ctx: wrapped, args: {}, onSuccess: async () => { await flushAll(wrapped, runs); } }; }`;
  const app = (tail = "", { create = LOOP, wrap = WRAP, helper = HELPER, input = "{ args: {}, input: wrap }" } = {}) => `type Tour = { items: Map<string, Promise<Item | null>>; names: string[] };
${helper}const TOURS = { create: (): Tour => ({ items: new Map(), names: [] }), flush: async (ctx: MutationCtx, run: Tour) => { for (const n of run.names) await ctx.db.insert("logs", { name: n }); } };
const SEEN = { create: () => new Set<string>(), flush: async (ctx: MutationCtx, run: Set<string>) => { for (const n of run) await ctx.db.insert("logs", { name: n }); } };
const KINDS = { tour: TOURS, seen: SEEN };
type Runs = { [K in keyof typeof KINDS]: ReturnType<(typeof KINDS)[K]["create"]> };
${create}
async function flushAll(ctx: MutationCtx, runs: Runs) { for (const [k, a] of Object.entries(KINDS)) await a.flush(ctx, (runs as any)[k]); }
${wrap}
const own = customMutation(mutation, ${input});
export const book = own({ args: {}, handler: async (ctx: MutationCtx, { ids }: { ids: ItemId[] }) => { const out = []; for (const id of ids) out.push((await itemOf(ctx, id))?.name); return out; } });
${tail}`;
  /** The same, whose `TOURS` is what `kind` gives for functions that are given by their names. */
  const kinds = (kind = "function kind<Run>(d: Kind<Run>) { return d; }", tours = "kind<Tour>({ create: newTour, flush: (ctx, run) => flushTour(ctx, run) })") => {
    const at = /const TOURS = .*\n/;
    const source = app();
    expect(source).toMatch(at);
    return source.replace(at, () => `type Kind<Run> = { create: () => Run; flush: (ctx: MutationCtx, run: Run) => Promise<void> };
${kind}
const newTour = () => ({ items: new Map<string, Promise<Item | null>>(), names: [] as string[] });
async function flushTour(ctx: MutationCtx, run: Tour) { for (const n of run.names) await ctx.db.insert("logs", { name: n }); }
const TOURS = ${tours};
`);
  };
  const g = (body: string, before = "") => app(`${before}export const g = mutation({ args: {}, handler: async (ctx, { key }: any) => { ${body} } });\n`);
  // (The builder itself refuses every call, for a reason of its own: what is asked here is the cache.)
  it.each<[string, string]>([
    ["under the name of each entry of a record", app()],
    ["by an object that is written out", app("", { create: "function createRuns(): Runs { return { tour: TOURS.create(), seen: SEEN.create() }; }" })],
    ["by `customCtx`", app("", { wrap: "", input: "customCtx(async (ctx) => ({ ...createRuns() }))" })],
    ["by `customCtx`, by its name", app("", { wrap: "", input: "customCtx(async () => ({ tour: TOURS.create() }))" })],
    ["by a function that a call is given by its name", kinds()],
    ["the same, of an object that is made of it", kinds("const kind = <Run>({ create, flush }: Kind<Run>): Kind<Run> => ({ create, flush: async (ctx, run) => { await flush(ctx, run); } });")],
    ["by one that is written where the call is, whose type the call says", kinds(undefined, "kind<Tour>({ create: () => ({ items: new Map(), names: [] }), flush: flushTour })")],
    ["with triggers around whose type says what is on the ctx", app("", { wrap: `const triggers = new Triggers<any, MutationCtx & Runs>();\n${WRAP.replace("{ ...ctx, ...runs }", "triggers.wrapDB({ ...ctx, ...runs })")}` })],
    ["with triggers around", app("", { wrap: `const triggers = new Triggers<any, MutationCtx>();\n${WRAP.replace("{ ...ctx, ...runs }", "triggers.wrapDB({ ...ctx, ...runs })")}` })],
    ["where another handler reads a member by its name", g('const { db } = ctx; return await db.get((ctx as any)["key"] ?? key);')],
    ["where another handler gives the ctx to a package", g("await notes.add(ctx, key); return 1;", 'import { notes } from "some-notes";\n')],
    ["where a helper is given the ctx in an object", g("return await by({ ctx, key });", "async function by(i: { ctx: MutationCtx; key: string }) { return await i.ctx.db.get(i.key); }\n")],
  ])("%s: holds values", (_, source) => {
    const { out } = run(source);
    expect(out).toContain("items: Map<string, Item | null>;");
    expect(out).toContain("export function itemOf(");
  });
  it.each<[string, string, RegExp]>([
    ["read by a computed name", g("return (ctx as any)[key];"), /`\(ctx as any\)\[key\]`/],
    ["read by a computed name, of another name", g("const c = ctx as any; return c[key];"), /`c\[key\]`/],
    ["read by a computed name, in a helper", g("return await by(ctx, key);", "async function by(c: any, key: string) { return c[key]; }\n"), /`c\[key\]`/],
    ["read by a computed name, in a helper that nothing is seen to call", app("export async function by(ctx: MutationCtx, key: string) { return (ctx as any)[key]; }\n"), /`\(ctx as any\)\[key\]`/],
    ["read by a computed name, of an object that has it", g("return await by({ ctx, key });", "async function by(i: { ctx: any; key: string }) { return i.ctx[i.key]; }\n"), /`i\.ctx\[i\.key\]`/],
    ["read by a computed name, of what a helper gives back", g("return same(ctx)[key];", "const same = (c: any) => c;\n"), /`same\(ctx\)\[key\]`/],
    ["read by a computed name, of a copy", g("return ({ ...ctx } as any)[key];"), /as any\)\[key\]`/],
    ["read by a computed name, of the rest of its names", g("const { db, ...rest } = ctx; return (rest as any)[key];"), /`\(rest as any\)\[key\]`/],
    ["read by a computed name, as it is taken apart", g("const { [key as string]: x } = ctx as any; return x;"), /`\[key as string\]: x`/],
    ["read by a computed name, in a closure", g("const get = (k: string) => (ctx as any)[k]; return get(key);"), /`\(ctx as any\)\[k\]`/],
    ["read by a method that is given it", g("return { ctx, all() { return Object.values(this); } }.all();"), /`this`/],
    ["put on it by `customCtx`, and read by its names", app("export const g = own({ args: {}, handler: async (ctx) => Object.values(ctx) });\n", { wrap: "", input: "customCtx(async () => ({ tour: TOURS.create() }))" }), /`Object\.values\(ctx\)`/],
    ["put on it by `customCtx`, with a method that reads all of it", app("export const g = own({ args: {}, handler: async (ctx) => (ctx as any).all() });\n", { wrap: "", input: "customCtx(async () => ({ tour: TOURS.create(), all() { return Object.values(this); } }))" }), /`this`/],
    ["read by its names", g("for (const k in ctx) await (ctx as any)[k]?.items?.get(key); return 1;"), /for \(const k in ctx\)/],
    ["read by the language", g("return Reflect.get(ctx, key);"), /`Reflect\.get\(ctx, key\)`/],
    ["taken as a list", g("return Object.values(ctx);"), /`Object\.values\(ctx\)`/],
    ["kept in a list", g("const all: any[] = []; all.push(ctx); return all[0][key];"), /`all\.push\(ctx\)`/],
    ["kept in a class", g("return new Of(ctx).by(key);", "class Of { constructor(readonly c: any) {} by(k: string) { return this.c[k]; } }\n"), /`new Of\(ctx\)`/],
    ["given to a method that a class which extends it has too", g("const by: By = key ? new ByKey() : new By(); return by.of(ctx, key);", "class By { of(_c: any, key: string): unknown { return key; } }\nclass ByKey extends By { of(c: any, key: string): unknown { return c[key]; } }\n"), /`by\.of\(ctx, key\)`/],
    ["given to a package with a function", g("return await notes.each(ctx, (c: any) => c[key]);", 'import { notes } from "some-notes";\n'), /`notes\.each\(/],
    ["given to a package with an object that has one", g("return await notes.each(ctx, by);", 'import { notes } from "some-notes";\nconst by = { of: (c: any, key: string) => c[key] };\n'), /`notes\.each\(/],
    ["given to a package that a function was given before", g("return await notes.go(ctx, key);", 'import { notes } from "some-notes";\nnotes.on((c: MutationCtx, key: string) => (c as any)[key]);\n'), /`\(c as any\)\[key\]`/],
    ["made by what a package is given", kinds('import { kind } from "some-kinds";'), /a cache of Promises kept in an object or a class \(a\.ts:\d+\)/],
    ["of the type that a class of the app is made with", app("class Hooks<A, C> { readonly all: Array<(c: C, a: A) => void> = []; }\nexport const hooks = new Hooks<string, MutationCtx & Runs>();\n"), /`new Hooks<string, MutationCtx & Runs>\(\)` \(a\.ts:\d+\) uses it where/],
    ["made by what a call is given in an object that is not written there", kinds("function kind<Run>(d: Kind<Run>) { return d; }\nconst parts = (): any => ({ create: newTour, flush: flushTour });", "kind<Tour>(parts())"), /`kind<Tour>\(parts\(\)\)`/],
    ["made as the module loads, by a call that is given its maker", kinds("function kind<Run>(d: Kind<Run>): Kind<Run> { const one = d.create(); return { ...d, create: () => one }; }"), /it lives as long as the isolate: .*keyed by `ctx`\. \(`one = d\.create\(\)`, a\.ts:\d+\)/],
    ["kept at module level", g("kept.push((ctx as { tour?: Tour }).tour!); return 1;", "const kept: Tour[] = [];\n"), /`kept\.push\(/],
    ["whose Promise is asked for", app('export async function peek(ctx: MutationCtx) { const run = (ctx as { tour?: Tour }).tour; return run?.items.get("a")?.then((d) => d?.name) ?? null; }\n'), /also used at a\.ts:\d+ by `peek`/],
    ["that is one for all calls", app("", { create: "const ONE = TOURS.create();\nfunction createRuns(): Runs { return { tour: ONE, seen: SEEN.create() }; }" }), /it is at module level/],
  ])("%s: holds Promises", (_, source, why) => {
    const { out, why: said } = run(source);
    expect(said).toMatch(why);
    expect(out).toContain("items: Map<string, Promise<Item | null>>;");
    expect(out).toContain("export async function itemOf(");
  });
});

describe("runs under names that are computed", () => {
  const app = ({ make = "Object.fromEntries(NAMES.map((k) => [k, newTour()]))", type = "", of = "runs[NAMES[i % 2]!]!", more = "", end = "return out.length;" } = {}) => `type Tour = { items: Map<string, Promise<Item | null>> };
${type}const NAMES = ["tour", "trip"];
const newTour = (): Tour => ({ items: new Map() });
const createRuns = () => ${make};
function failed(r: object): number { let n = 0; for (const m of Object.values(r)) if (m instanceof Map) for (const v of m.values()) if (!v) n++; return n; }
${more}async function load(ctx: QueryCtx, run: Tour, id: ItemId): Promise<Item | null> { let p = run.items.get(id); if (!p) { p = ctx.db.get(id) as Promise<Item | null>; run.items.set(id, p); } return await p; }
${f(`const runs = createRuns(); const out: unknown[] = []; for (let i = 0; i < ids.length; i++) out.push((await load(ctx, ${of}, ids[i]!))?.name); ${end}`, "query")}`;
  const TYPED = { make: "Object.fromEntries(NAMES.map((k) => [k, newTour()])) as Runs", of: "runs.tour" };
  it.each<[string, string]>([
    ["read by the names", app()],
    ["one of which is taken out by its name", app({ end: "const { tour } = runs; return (await load(ctx, tour!, id))?.name;" })],
    ["of a type that says which there are", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: Tour; count: number };\n", end: "const { count, ...rest } = runs; return [count, (await load(ctx, rest.trip, id))?.name];" })],
    ["whose lists are lists", app({ make: '({ ...Object.fromEntries(["tour"].map((k) => [k, newTour()])), names: ids() }) as Runs', of: "runs.tour", type: "type Runs = { tour: Tour; names: string[] };\n", more: "const ids = (): string[] => [\"x\"];\n", end: "for (const n of runs.names) out.push(n); return runs.names.length;" })],
  ])("%s: hold values", async (_, source) => {
    expect(await converts(source)).toContain("items: Map<string, Item | null>");
  });
  it.each<[string, string]>([
    ["one of which, taken out by its name, is looked into", app({ end: "const { tour } = runs; return failed(tour!);" })],
    ["one of which a parameter takes out", app({ end: "return ofTour(runs);", more: "const ofTour = ({ tour }: ReturnType<typeof createRuns>) => failed(tour!);\n" })],
    ["the others of which are looked into", app({ end: "const { tour, ...rest } = runs; for (const r of Object.values(rest)) out.push(failed(r!)); return out;" })],
    ["one of which is said to be an object", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: object };\n", end: "return failed(runs.trip);" })],
    ["one of which is said to be of something else", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: { names: string[] } };\n", end: "return failed(runs.trip);" })],
    ["one of which is said to be a list", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: string[] };\n", end: "return failed(runs.trip);" })],
    ["one of which is said to be a list, by a helper too", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: string[] };\n", more: "const ofNames = (names: string[]) => failed(names);\n", end: "return ofNames(runs.trip);" })],
    ["the rest of which has one that is said to be an object", app({ ...TYPED, type: "type Runs = { tour: Tour; trip: object };\n", end: "const { tour, ...rest } = runs; return failed(rest.trip);" })],
    ["one of which is a number by its type only, and is given to a function", app({ make: "Object.fromEntries(NAMES.map((k) => [k, newTour()])) as Record<string, unknown> as Runs", type: "type Runs = { tour: Tour; trip: number };\n", of: "runs.tour", more: "const seen = (x: unknown): number => failed(x as object);\n", end: "return seen(runs.trip);" })],
    ["one of which is a number by its type only, and is given to a function by another name", app({ make: "Object.fromEntries(NAMES.map((k) => [k, newTour()])) as Record<string, unknown> as Runs", type: "type Runs = { tour: Tour; trip: number };\n", of: "runs.tour", more: "const seen = (x: unknown): number => failed(x as object);\n", end: "const { trip } = runs; const one = trip; return seen(one);" })],
    ["one of which has a method that looks into it", app({ make: "Object.fromEntries(NAMES.map((k) => [k, { items: new Map(), failed() { return failed(this); } }])) as Runs", type: "type Runs = { tour: Tour & { failed(): number }; trip: Tour };\n", of: "runs.tour", end: "return runs.tour.failed();" })],
    ["one of which has a function of the app for a method", app({ make: "Object.fromEntries(NAMES.map((k) => [k, { items: new Map(), failed: ofThis }])) as Runs", type: "type Runs = { tour: Tour & { failed(): number }; trip: Tour };\n", of: "runs.tour", more: "function ofThis(this: object): number { return failed(this); }\n", end: "return runs.tour.failed();" })],
  ])("%s: hold Promises", (_, source) => {
    stays(source, /holds Promises|keeps? .*Promise|where the analysis does not look|a cache of Promises/);
  });
});

describe("a helper that takes one member of the ctx", () => {
  const LABELS = (type: string) => `const refs = { byIds: {} as unknown };\nexport async function labelsOf(ctx: ${type}, ids: ItemId[]) { const rows: any[] = await ctx.runQuery(refs.byIds, { ids }); return rows.map((r) => r.name); }\n`;
  it.each<[string, string]>([
    ["by its type", LABELS('{ runQuery: QueryCtx["runQuery"] }')],
    ["by `Pick`", LABELS('Pick<QueryCtx, "runQuery">')],
    ["of two", LABELS('{ runQuery: QueryCtx["runQuery"]; db: QueryCtx["db"] }')],
  ])("%s: converts", (_, source) => {
    const { out, why } = run(source + f("return await labelsOf(ctx, ids);", "query"));
    expect(why).toBe("");
    expect(out).toContain("export function labelsOf(");
  });
  it.each<[string, string]>([
    ["of the app's own type", LABELS("{ runQuery: (ref: unknown, args: object) => Promise<any> }")],
    ["under another name", LABELS('{ ask: QueryCtx["runQuery"] }').replace("ctx.runQuery(", "ctx.ask(")],
  ])("%s: stays", (_, source) => {
    const { out, why } = run(source + f("return await labelsOf(ctx as any, ids);", "query"));
    expect(why).toMatch(/labelsOf/);
    expect(out).toContain("export async function labelsOf(");
  });
});

describe("a helper that takes one member of the ctx, in an app that has something else that fits its type", () => {
  const LABELS = (type: string, call = "await ctx.runQuery(refs.byIds, { ids })") => `const refs = { byIds: {} as unknown };\nexport async function labelsOf(ctx: ${type}, ids: ItemId[]) { const rows: any[] = ${call}; return rows.map((r) => r.name); }\n`;
  const RUNS = LABELS('{ runQuery: QueryCtx["runQuery"] }');
  const PICK = LABELS('Pick<QueryCtx, "runQuery">');
  const Q = `class Q { constructor(readonly inner: QueryCtx) {} async runQuery(ref: unknown, args: object): Promise<any> { return await this.inner.runQuery(ref, args); } }\n`;
  const DB = `class Q { db: QueryCtx["db"]; constructor(inner: QueryCtx) { this.db = { get: async (id) => await inner.db.get(id), query: (t) => inner.db.query(t) }; } }\n`;
  const PKG = 'import { counted, Counted, theirs, type Theirs } from "counted";\n';
  const own = "async (ref: unknown, args: object) => await ctx.runQuery(ref, args)";
  /** A function that wraps the handler of any builder, and asks with the ctx that it hands on. */
  const WRAP = ({ cast = "ctx", hands = "ctx", first = "" } = {}) => `const other: any = {}; const own: any = null; void own;
export function hidden<Ctx, Args extends unknown[], R>(handler: (ctx: Ctx, ...args: Args) => Promise<R>) {
  return async (ctx: Ctx, ...args: Args) => { ${first}const got = await handler(${hands}, ...args); await labelsOf(${cast} as Parameters<typeof labelsOf>[0], []); return got; };
}\n`;
  const plain = f("return await labelsOf(ctx, ids);", "query");
  /** `f` answers as the original where the query gives its rows (`gives` of their names), where it fails, and where nothing is asked for (`none`, where that is an error). `errors`: the `errors.ts` that is written with it. */
  const compared = async (source: string, out: string, gives: (names: string[]) => unknown, none?: string, errors?: string): Promise<void> => {
    const refs = "const refs = { byIds: (db, { ids = [] }) => ids.map((id) => { const d = db.get(id); if (!d) throw new Error('no item ' + id); return d; }) }";
    const ready = (code: string, modules: Record<string, unknown> = {}) => {
      expect(code.split("const refs = { byIds: {} as unknown }")).toHaveLength(2);
      return load(code.replace("const refs = { byIds: {} as unknown }", refs), "f", { ...HELPERS, ...modules });
    };
    const rows = { items: ["a", "b"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })) };
    for (const [ids, answers] of [[["items:b", "items:a"], { value: gives(["b", "a"]) }], [["items:a", "items:x"], { error: "no item items:x" }], [[], none ? { error: none } : { value: gives([]) }]] as const) {
      const answer = await runConvex(ready(HEAD + source), { ids }, rows);
      expect(answer).toMatchObject(answers);
      expect(runEmber(ready(out, errors ? { "./errors": loadModule(errors) } : {}), { ids }, rows)).toEqual(answer);
    }
  };
  const ONLY: ReadonlyArray<[string, string, ((names: string[]) => unknown)?, string?]> = [
    ["an object that has the ctx's own", RUNS + f("return await labelsOf({ runQuery: ctx.runQuery }, ids);", "query")],
    ["a copy of the ctx", RUNS + f("return await labelsOf({ ...ctx, runQuery: ctx.runQuery }, ids);", "query")],
    ["the ctx of a helper", `${RUNS}async function named(ctx: Pick<QueryCtx, "runQuery">, ids: ItemId[]) { return await labelsOf(ctx, ids); }\n${f("return await named(ctx, ids);", "query")}`],
    ["the ctx that an object has", `${RUNS}async function named(i: { ctx: QueryCtx; ids: ItemId[] }) { return await labelsOf(i.ctx, i.ids); }\n${f("return await named({ ctx, ids });", "query")}`],
    ["a list of ctxs, that is made there", `${RUNS}${f("const all: QueryCtx[] = [ctx]; const out: unknown[] = []; for (const c of all) out.push(await labelsOf(c, ids)); return out;", "query")}`, (names) => [names]],
    ["an error of the app's that has a name of its own", `import { ConvexError } from "convex/values";\n${RUNS}class Missing extends ConvexError<string> { constructor(what: string) { super(what); this.name = "Missing"; } }\n${f('if (!ids.length) throw new Missing("ids"); return await labelsOf(ctx, ids);', "query")}`, (names) => names, "ids"],
    ["a copy of the ctx with members of the app's, none of that name", `${RUNS}const more = () => ({ seen: [] as string[], at: 1 });\n${f("return await labelsOf({ ...ctx, ...more() }, ids);", "query")}`],
    ["a ctx that has no member that the parameter may have", `${RUNS}async function told(ctx: { runMutation: MutationCtx["runMutation"] }) { await ctx.runMutation(refs.byIds, {}); }
async function mid(c: { runQuery: QueryCtx["runQuery"]; runMutation?: MutationCtx["runMutation"] }, ids: ItemId[]) { return await labelsOf(c, ids); }
export const g = mutation({ args: {}, handler: async (ctx) => { await told(ctx); } });\n${f("return await mid(ctx, ids);", "query")}`],
    ["the ctx of a function that wraps a handler and hands it on", RUNS + WRAP() + f("return await labelsOf(ctx, ids);", "query")],
    ["what a function gives of the ctx that it is given", `${RUNS}function same<T>(x: T): T { return x; }\n${f("return await labelsOf(same(ctx), ids);", "query")}`],
    ["a list of any, and an object of any that is made there", `${RUNS}${f("const out: any = {}; for (const k of ids) out[k] = 1; const rows: any[] = await labelsOf(ctx, ids); return rows.map((r) => [r, out]);", "query")}`, (names) => names.map((name) => [name, Object.fromEntries(names.map((x) => [`items:${x}`, 1]))])],
    ["a ctx in an object of its own kind, and in what that has", `${RUNS}type Near = { ctx: QueryCtx; more?: Near };\ntype Far = { ctx: QueryCtx; more?: Far; at?: number };\nasync function mid(i: Near, ids: ItemId[]) { return await labelsOf(i.ctx, ids); }\n${f("const far: Far = { ctx, more: { ctx } }; return await mid(far, ids);", "query")}`],
    ["a class and a cast that have no such member", `${RUNS}class Names { all: string[] = []; add(n: any) { this.all.push(n as string); } }\n${f("const n = new Names(); n.add((ctx as { by?: string }).by); return [n.all, await labelsOf(ctx, ids)];", "query")}`, (names) => [[undefined], names]],
  ];
  /** Two apps: one whose ctx has types of its own, and one with Convex's, that gives its ctx to others by parts of its type (migrate-ctx-parts.test.ts). */
  const APPS = [["types of its own", undefined], ["Convex's types", NEAR]] as const;
  const inEach = <T extends readonly [string, ...unknown[]]>(rows: readonly T[]) => APPS.flatMap(([app, real]) => rows.map((row) => [app, row[0], real, row] as const));
  it.each(inEach(ONLY))("%s, only %s: converts", async (_, __, real, [, source, gives = (names) => names, none]) => {
    const { out, why, errors } = run(source, real);
    expect(why).toBe("");
    expect(out).toContain("export function labelsOf(");
    await compared(source, out, gives, none, errors);
  });
  it("the ctx of a builder of the app that wraps each handler: converts, and the builder has its own item", async () => {
    const source = `${RUNS}${WRAP()}type Def = { args?: object; handler: (ctx: unknown, args: unknown) => Promise<unknown> };
function wrapping<B>(builder: B): B { const build = builder as unknown as (d: unknown) => unknown; return ((d: unknown) => build({ ...(d as Def), handler: hidden((d as Def).handler) })) as unknown as B; }
export const wrapped = wrapping(query);\nexport const g = wrapped({ args: {}, handler: async (ctx: QueryCtx) => await ctx.db.get("a") });\n${f("return await labelsOf(ctx, ids);", "query")}`;
    const { out, why } = run(source);
    expect(why).toMatch(/^wrapping gives back the function builder it is given[^\n]*$/);
    expect(out).toContain("export function labelsOf(");
    await compared(source, out, (names) => names);
  });
  // (Its type is no ctx's then. What the call of `ctx.runQuery` runs is found all the same: the function that each caller gives.)
  it.each<[string, string, RegExp]>([
    ["a function of the app's in an object", f(`return await labelsOf({ runQuery: ${own} }, ids);`, "query"), /^$/],
    ["a method in an object", f("return await labelsOf({ async runQuery(ref, args) { return await ctx.runQuery(ref, args); } }, ids);", "query"), /^$/],
    ["a name in an object", f(`const runQuery = ${own}; return await labelsOf({ runQuery }, ids);`, "query"), /^$/],
    ["a function of the app's that asks twice", f("return await labelsOf({ runQuery: async (ref: unknown, args: object) => { await ctx.runQuery(ref, {}); return await ctx.runQuery(ref, args); } }, ids);", "query"), /The app puts its own `ctx\.runQuery` here/],
  ])("%s: is followed", async (_, source, why) => {
    const { out, why: said } = run(RUNS + source);
    expect(said).toMatch(why);
    expect(out).toContain("export function labelsOf(");
    expect(out).toMatch(/export const f = query\(\{ args: \{\}, handler: \(ctx/);
    await compared(RUNS + source, out, (names) => names);
  });
  // (Each as before this rule: the type is no ctx's, and the helper stays async with what calls it.)
  const OTHERS: ReadonlyArray<[string, string]> = [
    ["an object of a class", Q + f("return await labelsOf(new Q(ctx), ids);", "query")],
    ["a class that nobody gives it", Q + plain],
    ["a class with a field of that name", `class Q { runQuery: any; }\n${plain}`],
    ["a class with a parameter of that name", `class Q { constructor(readonly runQuery: (...a: any[]) => Promise<any>) {} }\n${plain}`],
    ["a class with a getter of that name", `class Q { get runQuery(): any { return async () => []; } }\n${plain}`],
    ["an object of a class, in some calls", Q + f("return ids.length ? await labelsOf(ctx, ids) : await labelsOf(new Q(ctx), ids);", "query")],
    ["a getter in an object", f("return await labelsOf({ get runQuery() { return ctx.runQuery; } }, ids);", "query")],
    ["another member of the ctx in an object", f("return await labelsOf({ runQuery: ctx.runMutation as any }, ids);")],
    ["one that writes over it in a copy", f(`return await labelsOf({ ...ctx, runQuery: ${own} }, ids);`, "query")],
    ["a spread of any in a copy", `const more: any = { runQuery: 1 }["x" as "runQuery"];\n${f("return await labelsOf({ ...ctx, ...more }, ids);", "query")}`],
    ["a spread of a record in a copy", `const more = new Map<string, Record<string, any>>();\n${f('return await labelsOf({ ...ctx, ...more.get("a")! }, ids);', "query")}`],
    ["a spread of an object of no type in a copy", `const more = (): object => ({});\n${f("return await labelsOf({ ...ctx, ...more() }, ids);", "query")}`],
    ["a name that is worked out in a copy", `const key: string = ["run", "Query"].join("");\n${f("return await labelsOf({ ...ctx, [key]: 1 }, ids);", "query")}`],
    ["`Object.assign` on a ctx", `const more = (): any => ({});\n${f("Object.assign(ctx, more()); return await labelsOf(ctx, ids);", "query")}`],
    ["`Object.assign` on any", `function put(c: any, more: object) { Object.assign(c, more); }\n${f("put(ctx, {}); return await labelsOf(ctx, ids);", "query")}`],
    ["`Reflect.set` on a ctx", `${f('Reflect.set(ctx, "runQuery", 1); return await labelsOf(ctx, ids);', "query")}`],
    ["`Object.defineProperty` on a ctx", `${f('Object.defineProperty(ctx, "runQuery", { value: 1 }); return await labelsOf(ctx, ids);', "query")}`],
    ["a write by the name", f(`const c = { runQuery: ctx.runQuery }; c.runQuery = ${own}; return await labelsOf(c, ids);`, "query")],
    ["a write by the name on any", `function put(c: any) { c.runQuery = async () => []; }\n${f("put(ctx); return await labelsOf(ctx, ids);", "query")}`],
    ["a write by its text", `function put(c: any) { c["runQuery"] = async () => []; }\n${f("put(ctx); return await labelsOf(ctx, ids);", "query")}`],
    ["a write by a name that is worked out", `function put(c: any, k: string) { c[k] = async () => []; }\n${f('put(ctx, "a"); return await labelsOf(ctx, ids);', "query")}`],
    ["a write that takes an object apart", f("({ x: (ctx as any).runQuery } = { x: 1 }); return await labelsOf(ctx, ids);", "query")],
    ["a member that is deleted", f("delete (ctx as any).runQuery; return await labelsOf(ctx, ids);", "query")],
    ["a cast of any", `const other: any = {};\n${f('return await labelsOf(other as { runQuery: QueryCtx["runQuery"] }, ids);', "query")}`],
    ["a cast to a whole ctx", `const other: unknown = {};\n${f("return await labelsOf(other as QueryCtx, ids);", "query")}`],
    ["a cast of something that has a ctx", `const other: unknown = {};\n${f("return await labelsOf((other as { ctx: QueryCtx }).ctx, ids);", "query")}`],
    ["a type that a function says a value has", `const isCtx = (x: any): x is QueryCtx => !!x;\n${f("const c: object = ctx; return isCtx(c) ? await labelsOf(c, ids) : [];", "query")}`],
    ["any, given to it", f("return await labelsOf(ctx as any, ids);", "query")],
    ["any, given to who gives it", `const other: any = {};\nasync function mid(c: QueryCtx, ids: ItemId[]) { return await labelsOf(c, ids); }\n${f("return await mid(other, ids);", "query")}`],
    ["any, given in an object", `const other: any = {};\nasync function mid(i: { ctx: QueryCtx }, ids: ItemId[]) { return await labelsOf(i.ctx, ids); }\n${f("return await mid({ ctx: other }, ids);", "query")}`],
    ["any, given for an object that has a ctx", `const other: any = {};\nasync function mid(i: { ctx: QueryCtx }, ids: ItemId[]) { return await labelsOf(i.ctx, ids); }\n${f("return await mid(other, ids);", "query")}`],
    ["any, given to a parameter of a type of its own", `const other: any = {};\nasync function mid<C extends QueryCtx>(c: C, ids: ItemId[]) { return await labelsOf(c, ids); }\n${f("return await mid(other, ids);", "query")}`],
    ["any, in a spread", `const rest = (): any => [];\n${f("return await labelsOf(...rest());", "query")}`],
    ["any, in a variable", `const other: any = {};\n${f("const c: QueryCtx = other; return await labelsOf(c, ids);", "query")}`],
    ["any, that a function gives", `const other: any = {};\nconst make = (): QueryCtx => other;\n${f("return await labelsOf(make(), ids);", "query")}`],
    ["any, by default", `const other: any = {};\nasync function mid(ids: ItemId[], c: QueryCtx = other) { return await labelsOf(c, ids); }\n${f("return await mid(ids, ctx);", "query")}`],
    ["any, that is put in a field", `const other: any = {};\nclass Labels { ctx: QueryCtx; constructor(c: QueryCtx) { this.ctx = c; this.ctx = other; } async of(ids: ItemId[]) { return await labelsOf(this.ctx, ids); } }\n${f("return await new Labels(ctx).of(ids);", "query")}`],
    ["the elements of a list of any, by the name of the function", `const all: any[] = [];\n${f("return await Promise.all(all.map((c: QueryCtx) => labelsOf(c, ids)));", "query")}`],
    ["a list of any, for a list of ctxs", `const all: any = [];\n${f("const c: QueryCtx[] = all; return await labelsOf(c[0]!, ids);", "query")}`],
    ["a list of any elements, for a list of ctxs", `const all: any[] = [];\n${f("const c: readonly QueryCtx[] = all; return await labelsOf(c[0]!, ids);", "query")}`],
    ["a list of any elements, for what is gone over", `const all: any[] = [];\nasync function each(cs: Iterable<QueryCtx>, ids: ItemId[]) { for (const c of cs) await labelsOf(c, ids); }\n${f("return await each(all, ids);", "query")}`],
    ["a list of lists of any", `const all: any = [[]];\n${f("const c: QueryCtx[][] = all; return await labelsOf(c[0]![0]!, ids);", "query")}`],
    ["a record of any", `const all: any = {};\n${f('const c: Record<string, QueryCtx> = all; return await labelsOf(c.a!, ids);', "query")}`],
    ["a record of any members, for a record of ctxs", `const all: Record<string, any> = {};\n${f('const c: Record<string, QueryCtx> = all; return await labelsOf(c.a!, ids);', "query")}`],
    ["a cast of a list", `const all: unknown[] = [];\n${f("return await labelsOf((all as unknown as QueryCtx[])[0]!, ids);", "query")}`],
    ["any, that is taken apart as a list", `const all: any = [];\n${f("const [c]: [QueryCtx] = all; return await labelsOf(c, ids);", "query")}`],
    ["any, that is taken apart into a name", `const all: any = [];\n${f("let c: QueryCtx = ctx; [c] = all; return await labelsOf(c, ids);", "query")}`],
    ["any, that is taken apart into a name by a member", `const all: any = {};\n${f("let c: QueryCtx = ctx; ({ c } = all); return await labelsOf(c, ids);", "query")}`],
    ["any, that is gone over into a name", `const all: any = [];\n${f("let c: QueryCtx = ctx; for (c of all) void c; return await labelsOf(c, ids);", "query")}`],
    ["any, by a function that gives what it is told to", `const other: any = {};\nfunction as<T>(x: any): T { return x; }\n${f("return await labelsOf(as<QueryCtx>(other), ids);", "query")}`],
    ["a function that gives any, for one that gives a ctx", `const other = (): any => ({});\n${f("const c: () => QueryCtx = other; return await labelsOf(c(), ids);", "query")}`],
    ["a Promise of any, for one of a ctx", `const other: Promise<any> = Promise.resolve({});\n${f("const c: Promise<QueryCtx> = other; return await labelsOf(await c, ids);", "query")}`],
    ["an object that has any in it, for one that has a ctx", `const other: { in: { ctx: any } } = { in: { ctx: 1 } };\nasync function mid(i: { in: { ctx: QueryCtx } }, ids: ItemId[]) { return await labelsOf(i.in.ctx, ids); }\n${f("return await mid(other, ids);", "query")}`],
    ["a type that grows as it is read, for another one", `type Near<T> = { ctx: QueryCtx; of?: T; more?: Near<T[]> };\ntype Far<T> = { ctx: QueryCtx; of?: T; more?: Far<T[]>; at?: number };\nasync function mid(i: Near<string>, ids: ItemId[]) { return await labelsOf(i.ctx, ids); }\n${f("const far: Far<string> = { ctx }; return await mid(far, ids);", "query")}`],
    ["any, for an object that has another part of a ctx first", `type Writes = { runMutation: MutationCtx["runMutation"] };\nasync function told(c: Writes) { await c.runMutation(refs.byIds, {}); }\nexport const g = mutation({ args: {}, handler: async (ctx) => { await told(ctx); } });\nclass Out { runMutation: any; }\nconst other: any = {};\nasync function mid(i: { first: Writes; ctx: QueryCtx }, ids: ItemId[]) { return await labelsOf(i.ctx, ids); }\n${f("return await mid(other, ids);", "query")}`],
    ["a class that writes to what a ctx has", `class Quiet { constructor(readonly ctx: QueryCtx) { this.ctx.db.get = async () => null; } }\n${plain}`],
    ["a class that writes over a member of the ctx that it has", `class Quiet { constructor(readonly ctx: QueryCtx, how: any) { this.ctx.runQuery = how; } }\n${plain}`],
    ["a copy of the ctx with one of that name", `const more = (how: any) => ({ at: 1, runQuery: how });\n${f("return await labelsOf({ ...ctx, ...more(1) }, ids);", "query")}`],
    ["a wrapper that casts another object than the one that it hands on", WRAP({ cast: "other" }) + plain],
    ["a wrapper that hands on a copy with one of that name", WRAP({ hands: "{ ...(ctx as object), runQuery: own } as Ctx" }) + plain],
    ["a wrapper that hands on nothing", WRAP({ hands: "other as Ctx" }) + plain],
    ["a wrapper that writes over the ctx that it is given", WRAP({ first: "ctx = other as Ctx; " }) + plain],
    ["a wrapper that is given any", `${WRAP()}export const g = async (ids: ItemId[]) => await hidden(async (c: QueryCtx) => c)(other, ids);\n${plain}`],
    ["any, given to a handler by who has it", `const all = async <C>(run: (c: C) => Promise<unknown>, c: C) => await run(c);\nconst other: any = {};\n${f("return await all((c: QueryCtx) => labelsOf(c, ids), other);", "query")}`],
    ["what a function of a package gives", PKG + f("return await labelsOf(counted(ctx), ids);", "query")],
    ["an object of a class of a package", PKG + f("return await labelsOf(new Counted(ctx), ids);", "query")],
    ["a value of a package", PKG + f("return await labelsOf(theirs, ids);", "query")],
    ["a value of a package, by its type", `${PKG}async function mid(c: Theirs, ids: ItemId[]) { return await labelsOf(c, ids); }\n${f("return await mid(theirs, ids);", "query")}`],
    ["a proxy of the ctx", f("return await labelsOf(new Proxy(ctx, {}), ids);", "query")],
    ["what a map has", `const kept = new Map<string, QueryCtx>();\n${f('return await labelsOf(kept.get("a")!, ids);', "query")}`],
  ];
  it.each(inEach(OTHERS))("%s, %s: stays", (_, __, real, [, source]) => {
    const { out, why } = run(RUNS + source, real);
    expect(why).toMatch(/stays async/);
    expect(out).toContain("export async function labelsOf(");
    expect(out).toContain("await ctx.runQuery(refs.byIds, { ids })");
  });
  // (These types are a ctx's in any app: the helper converts, and what it asks is checked when it runs.)
  it.each<[string, string, string]>([
    ["by `Pick`", PICK + Q + f("return await labelsOf(new Q(ctx), ids);", "query"), "syncValue(ctx.runQuery(refs.byIds, { ids }))"],
    ["by its database", LABELS('{ db: QueryCtx["db"] }', "[await ctx.db.get(ids[0]!)]") + DB + f("return await labelsOf(new Q(ctx), ids);", "query"), "syncValue(ctx.db.get(ids[0]!))"],
  ])("an object of a class, given to a helper %s: is checked", (_, source, check) => {
    const { out } = run(source);
    expect(out).toContain("export function labelsOf(");
    expect(out).toContain(check);
  });
});


describe("a ctx that the app gives with members of its own, or in an object", () => {
  const NOTE = 'async function note(ctx: Pick<MutationCtx, "db">, name: string): Promise<number> { const rows = (await ctx.db.query("logs").collect()) as Item[]; await ctx.db.insert("logs", { name }); return rows.length; }\n';
  const PLAIN = 'export const plain = mutation({ args: {}, handler: async (ctx: MutationCtx, { name }: { name: string }) => { await note(ctx, name); } });\n';
  const INSERT = `const insert = (async (table: string, value: object) => { if (table !== "logs") return await (db.insert as Fn)(table, value); return await (db.insert as Fn)(table, { ...value, by }); }) as MutationCtx["db"]["insert"];`;
  const TRAP = 'if (p === "insert") return insert; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v;';
  const stamped = ({ own = INSERT, trap = TRAP, head = "function stamped<Ctx extends MutationCtx>(ctx: Ctx, by: string): Ctx", traps = "", back = "return { ...ctx, db: wrapped };" } = {}) =>
    `${NOTE}type Fn = (...args: any[]) => Promise<any>;\n${head} {\n  const db = ctx.db;\n  ${own}\n  const wrapped = new Proxy(db, { get(t, p, r) { ${trap} }${traps} });\n  ${back}\n}\n`;
  const go = f('const audited = stamped(ctx, "me"); const out: unknown[] = []; for (const k of ids) out.push(await note(audited, k)); out.push(await note(ctx, id)); return [...out, ...(await ctx.db.query("logs").collect())];');

  it.each<[string, string]>([
    ["what a wrapper gives", stamped() + go],
    ["what a wrapper of a named type gives, its database taken out of the ctx", stamped({ head: "function stamped(ctx: MutationCtx, by: string): MutationCtx" }).replace("const db = ctx.db;", "const { db } = ctx;") + go],
    ["the same with the member as it is, and more on the ctx", stamped({ trap: 'if (p === "insert") { return insert; } return Reflect.get(t, p);', back: "return { ...ctx, by, db: wrapped };" }) + go],
    ["what a wrapper gives, one of whose functions looks at what it wrote", stamped({ own: 'const insert = (async (table: string, value: object) => { const id = await (db.insert as Fn)(table, { ...value, by }); return id as string; }) as MutationCtx["db"]["insert"];' }) + go],
    ["what a wrapper gives, through functions of a record", `${stamped()}const RUN: Record<string, (ctx: MutationCtx, k: ItemId) => Promise<number>> = { a: async (ctx, k) => await note(ctx, k), b: async (ctx, k) => (await note(ctx, k)) + 1 };\n${f('const audited = stamped(ctx, "me"); const out: unknown[] = []; for (const k of ids) out.push(await RUN[k === id ? "a" : "b"]!(audited, k)); return [...out, ...(await ctx.db.query("logs").collect())];')}`],
    ["what a wrapper gives of what a wrapper gives", stamped() + f('const twice = stamped(stamped(ctx, "me"), "you"); const out: unknown[] = []; for (const k of ids) out.push(await note(twice, k)); return [...out, ...(await ctx.db.query("logs").collect())];')],
    ["the ctx, out of an object", `${NOTE}type Input = { ctx: MutationCtx; k: ItemId };\nconst RULES: Record<string, { run: (i: Input) => Promise<number> }> = { a: { run: async ({ ctx, k }) => await note(ctx, k) }, b: { run: async (input) => { const { ctx, k } = input; return (await note(ctx, k)) + 1; } } };\n${f('const out: unknown[] = []; for (const k of ids) out.push(await RULES[k === id ? "a" : "b"]!.run({ ctx, k })); return out;')}`],
    ["the ctx, out of an object that has a part of it by its type", `${NOTE}async function named({ ctx, k }: { ctx: Pick<MutationCtx, "db">; k: ItemId }) { return await note(ctx, k); }\n${f("const out: unknown[] = []; for (const k of ids) out.push(await named({ ctx, k })); return out;")}`],
    ["the ctx, in a closure", `${NOTE}async function each(ctx: Pick<MutationCtx, "db">, ids: ItemId[]) { const one = async (k: ItemId) => await note(ctx, k); const out: number[] = []; for (const k of ids) out.push(await one(k)); return out; }\n${f("return await each(ctx, ids);")}`],
    ["the ctx, by a type that extends it", `${NOTE}async function named<C extends MutationCtx>(ctx: C, k: ItemId) { return await note(ctx, k); }\n${f("const out: unknown[] = []; for (const k of ids) out.push(await named(ctx, k)); return out;")}`],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).toContain("function note(ctx");
  });
  // (The run of a transaction, that the app's own builder puts on the ctx, and which a helper asks for and writes to.)
  const jobs = (before: string, more = "") => `import { Migrations } from "@convex-dev/migrations";\nimport { components } from "./_generated/api";\n${NOTE}type Run = { asked: number; names: Set<string> };\n${more}const migrations = new Migrations(components.migrations);
async function queue(ctx: MutationCtx, row: Item) { ${before} await note(ctx, row.name as ItemId); return undefined; }
export const one = migrations.define({ table: "items", migrateOne: (ctx, row) => queue(ctx, row) });
export const two = migrations.define({ table: "logs", migrateOne: (ctx, row) => queue(ctx, row) });\n${PLAIN}`;
  it.each<[string, string]>([
    ["by an assertion", jobs("const run = (ctx as { run?: Run }).run; if (run) { run.asked += 1; run.names.add(row.name); }")],
    ["in its place", jobs("(ctx as unknown as { run: Run }).run.asked += 1;")],
    ["taken apart", jobs("const { run } = ctx as unknown as { run: Run }; run.asked += 1;")],
    ["by a helper that is given it", jobs("count((ctx as unknown as { run: Run }).run);", "const count = (run: Run) => { run.asked += 1; };\n")],
    ["put there under a name of its own", jobs("(ctx as unknown as { run: Run }).run = { asked: 1, names: new Set() };")],
  ])("the ctx of a package, of which the app's own run is written to, %s: is one", (_, source) => {
    const { out, why } = run(source);
    expect(why).not.toMatch(/gets for its `ctx`/);
    expect(out).toContain("\nfunction queue(ctx");
  });
  it.each<[string, string]>([
    ["by its name", jobs("(ctx as any).db = other;", "const other: any = {};\n")],
    ["in what it has", jobs("(ctx as any).db.insert = other;", "const other: any = {};\n")],
    ["by its text", jobs('(ctx as any)["db"] = other;', "const other: any = {};\n")],
    ["by a name that is worked out", jobs("(ctx as any)[row.name] = other;", "const other: any = {};\n")],
    ["taken apart", jobs("const { db } = ctx as any; db.insert = other;", "const other: any = {};\n")],
    ["in the rest of it", jobs("const { run, ...rest } = ctx as any; rest.db.insert = other; void run;", "const other: any = {};\n")],
    ["with others", jobs("Object.assign(ctx, { run: 1, db: other });", "const other: any = {};\n")],
    ["by a helper", jobs("install(ctx);", "const other: any = {};\nfunction install(c: any) { c.db = other; }\n")],
    ["by a helper that is given its `db`", jobs("install(ctx.db);", "const other: any = {};\nfunction install(db: any) { db.insert = other; }\n")],
  ])("the ctx of a package, of which a member of Ember's is written to, %s: is one all the same (docs: what is not seen)", (_, source) => {
    const { out, why } = run(source);
    expect(why).not.toMatch(/gets for its `ctx`/);
    expect(out).toContain("\nfunction queue(ctx");
  });
  it("the ctx that a package gives a function of a mutation: does not hold back the others", () => {
    const { out, why } = run(`import { Migrations } from "@convex-dev/migrations";\nimport { components } from "./_generated/api";\n${NOTE}const migrations = new Migrations(components.migrations);\nexport const fill = migrations.define({ table: "items", migrateOne: async (ctx, row) => { await note(ctx, row.name); } });\n${PLAIN}`);
    expect(why).not.toMatch(/its `ctx`/);
    expect(out).toContain("\nfunction note(ctx");
  });
  const MORE = /`stamped` gives back a ctx with its own `insert` \(a\.ts:\d+\), which does more than the `ctx\.db\.insert` that it is asked for/;
  const WAITS = /`stamped` gives back a ctx with its own `insert` \(a\.ts:\d+\), which stays async, and who calls `ctx\.db\.insert` on that ctx does not wait for it/;
  it.each<[string, string, RegExp]>([
    ["what it puts there waits for something else", stamped({ own: INSERT.replace("{ if", '{ await fetch("https://x.test"); if') }), WAITS],
    ["what it puts there writes something else after it", stamped({ own: INSERT.replace(/return await (.*?);/g, 'const r = await $1; await db.insert("items", { name: "more" }); return r;') }), MORE],
    ["what it puts there writes something else before it", stamped({ own: INSERT.replace("{ if", '{ await db.insert("items", { name: "more" }); if') }), MORE],
    ["what it puts there reads", stamped({ own: INSERT.replace("{ if", '{ const n = (await db.query("items").collect()).length; if (n > 9) return "x"; if') }), MORE],
    ["what it puts there writes twice", stamped({ own: INSERT.replace("{ if", "{ await (db.insert as Fn)(table, value); if") }), MORE],
    ["what it puts there writes to a table of its own choice", stamped({ own: INSERT.replace("(table, value); return", '("logs", value); return') }), MORE],
    ["what it puts there keeps what it is given", stamped({ own: INSERT.replace("{ if", "{ seen.push(table); if") }).replace("function stamped", "const seen: string[] = [];\nfunction stamped"), WAITS],
  ])("a wrapper, when %s: an item, at the wrapper", (_, source, why) => {
    for (const given of ['return await note(stamped(ctx, "me"), id);', 'const audited = stamped(ctx, "me"); return audited.db !== ctx.db;']) {
      const { out, why: said } = run(`${source}${f(given)}${PLAIN}`);
      expect(said).toMatch(why);
      expect(out).toContain("\nfunction note(ctx");
    }
  });
  it.each<[string, string]>([
    ["every other member goes through a function of the app", stamped({ trap: 'if (p === "insert") return insert; return async (...args: any[]) => await (t as any)[p](...args);' })],
    ["another member is not the database's", stamped({ trap: 'if (p === "insert") return insert; return Reflect.get(other, p);' }).replace("function stamped", "const other: any = { query: async () => [] };\nfunction stamped")],
    ["it asks more than the name", stamped({ trap: `if (p === "insert" && by) return insert; ${TRAP.slice(TRAP.indexOf("const v"))}` })],
    ["it has another trap", stamped({ traps: ", has() { return true; }" })],
    ["it is a proxy of another object", stamped().replace("new Proxy(db, {", "new Proxy(other, {").replace("function stamped", "const other: any = { query: async () => [] };\nfunction stamped")],
    ["it puts the ctx's own members after its own", stamped({ back: "return { db: wrapped, ...ctx };" })],
    ["it puts another member there", stamped({ back: "return { ...ctx, db: wrapped, runQuery: async (r: unknown, a: object) => await ctx.runQuery(r, a) };" })],
    ["it gives something else in some calls", stamped({ back: "if (!by) return other;\n  return { ...ctx, db: wrapped };" }).replace("function stamped", "const other: any = {};\nfunction stamped")],
    ["what it puts there is written again", stamped({ own: `${INSERT.replace("const insert", "let insert")} if (!by) insert = db.insert;` })],
    ["what it puts there is kept elsewhere too", stamped({ back: "kept.push(insert);\n  return { ...ctx, db: wrapped };" }).replace("function stamped", "const kept: unknown[] = [];\nfunction stamped")],
    ["what it puts there may be a function that is not seen", stamped({ own: 'const insert = pick(db) as MutationCtx["db"]["insert"];' }).replace("function stamped", "const pick = (db: any) => (globalThis as any).insert ?? db.insert;\nfunction stamped")],
    ["an action calls it too", `${stamped()}export const act = action({ args: {}, handler: async (ctx) => { stamped(ctx as any, "x"); return 1; } });\n`],
  ])("a wrapper that is not recognised, when %s: a ctx by its type, and an item where it puts what it does", (_, source) => {
    const { out, why } = run(`${source}${f('return await note(stamped(ctx, "me"), id);')}${PLAIN}`);
    expect(why).not.toMatch(/gives back a ctx with its own|gets for its `ctx`/);
    expect(why).toMatch(/The app puts its own `ctx(\.db(\.insert)?)?` here/);
    expect(out).toContain("\nfunction note(ctx");
  });
  it("what waits is told where who takes a whole ctx is given it, too", () => {
    const { why } = run(`${stamped({ own: INSERT.replace("{ if", '{ await fetch("https://x.test"); if') })}async function whole(ctx: MutationCtx, k: ItemId) { await ctx.db.insert("logs", { name: k }); }\n${f('await whole(stamped(ctx, "me"), id); return 1;')}`);
    expect(why).toMatch(WAITS);
  });
});

// (Docs: "What is not seen". It converts, and what it is given there is refused when it runs.)
describe("a helper of a whole ctx that is given an object of the app", () => {
  const COUNTS: Record<string, string> = {
    "a method that waits": "async runQuery(r: unknown, a: object): Promise<any> { this.n++; return await this.inner.runQuery(r, a); }",
    "a method that gives back a Promise": "runQuery(r: unknown, a: object): Promise<any> { this.n++; return Promise.resolve([]); }",
    "a member that is a function that waits": "runQuery = async (r: unknown, a: object): Promise<any> => { this.n++; return []; };",
  };
  const USES: Record<string, string> = {
    "reads a member of the answer": 'const rows: any[] = await ctx.runQuery("names", { ids }); return rows.map((r) => r.name);',
    "tests the answer": 'if (await ctx.runQuery("may", { ids })) return "secret"; return "denied";',
    "gives back the answer in an object": 'const all = await ctx.runQuery("names", { ids }); return { all };',
    "does nothing with it": 'await ctx.runQuery("names", { ids }); return "done";',
  };
  it.each(Object.entries(COUNTS).flatMap(([c, method]) => Object.entries(USES).map(([u, body]) => [c, u, method, body] as const)))("%s, of a helper that %s: refused when it runs", (_c, _u, method, body) => {
    const { out } = run(`class Counted { n = 0; db: any; constructor(readonly inner: QueryCtx) { this.db = inner.db; } ${method} }\nasync function of(ctx: QueryCtx, ids: ItemId[]) { ${body} }\n${f("return await of(new Counted(ctx), ids);", "query")}`);
    expect(out).toContain("\nfunction of(ctx");
    const syncValue = (x: unknown) => {
      if (typeof (x as { then?: unknown } | null)?.then !== "function") return x;
      void Promise.resolve(x).catch(() => undefined); // (The query of that name is not there: its failure would be one of the row after this.)
      throw new Error("AsyncHandler");
    };
    expect(runEmber(load(out, "f", { ...HELPERS, "@freecorps/ember-server": { syncValue } }), { ids: [], id: "items:a" }, { items: [], logs: [] })).toMatchObject({ error: "AsyncHandler" });
  });
});

describe("a record of rules, some of which wait", () => {
  const open = "async ({ ctx, cache, id }) => { let p = cache.items.get(id); if (!p) { p = isOpen(ctx, id); cache.items.set(id, p); } return await p; }";
  const app = (rules: string, call = "const rule = RULES[kindOf(id)]; if (rule === null) return true; return await rule.open({ ctx, cache, id });", more = "") => `type Kind = "a" | "b";
type Cache = { items: Map<string, Promise<boolean>> };
type Input = { ctx: QueryCtx; cache: Cache; id: ItemId };
type Rule = { open: (input: Input) => boolean | Promise<boolean> };
const kindOf = (id: ItemId): Kind => (id === "items:a" ? "a" : "b");
async function isOpen(ctx: QueryCtx, id: ItemId): Promise<boolean> { const d = (await ctx.db.get(id)) as Item | null; return d?.name === "a" || d?.name === "c"; }
${more}const RULES: Record<Kind, Rule | null> = ${rules};
async function mayOpen(ctx: QueryCtx, cache: Cache, id: ItemId): Promise<boolean> { ${call} }
${f("const cache: Cache = { items: new Map() }; const out: unknown[] = []; for (const k of ids) out.push(await mayOpen(ctx, cache, k)); return out;", "query")}`;
  it.each<[string, string]>([
    ["one of which is not there", app(`{ a: { open: ${open} }, b: null }`)],
    ["one of which never waits", app(`{ a: { open: ${open} }, b: { open: ({ id }) => id.length > 7 } }`)],
    ["called by its key", app(`{ a: { open: ${open} }, b: { open: ${open} } }`, "return await RULES[kindOf(id)]!.open({ ctx, cache, id });")],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).toContain("items: Map<string, boolean>");
  });
  it.each<[string, string, RegExp]>([
    ["one of which gives what it is not known not to wait for", app(`{ a: { open: ${open} }, b: { open: ({ id }) => same(later(id)) } }`, undefined, "const same = <T,>(x: T): T => x;\nconst later = (id: ItemId): any => Promise.resolve(id.length > 7);\n"), /mayOpen|RULES/],
    ["one of which says that it never waits, of what may be a Promise", app(`{ a: { open: ${open} }, b: { open: ({ id }): boolean => later(id) } }`, undefined, "const later = (id: ItemId): any => Promise.resolve(id.length > 7);\n"), /mayOpen|RULES/],
    ["one of which says so by a cast", app(`{ a: { open: ${open} }, b: { open: ({ id }) => later(id) as boolean } }`, undefined, "const later = (id: ItemId): any => Promise.resolve(id.length > 7);\n"), /mayOpen|RULES/],
    ["one of which is put there later", `${app(`{ a: { open: ${open} }, b: null }`)}export function add(rule: Rule) { RULES.b = rule; }\n`, /mayOpen|RULES|items/],
    ["one of which a package makes", app(`{ a: { open: ${open} }, b: made }`, undefined, 'import { made } from "some-rules";\n'), /mayOpen|RULES|items/],
    ["one of which an action calls too", `${app("{ a: { open }, b: null }", undefined, `async function open({ ctx, id }: Input): Promise<boolean> { return await isOpen(ctx, id); }\n`)}export const g = action({ args: {}, handler: async (ctx, ${ARGS}) => await open({ ctx: ctx as any, cache: { items: new Map() }, id }) });\n`, /mayOpen|RULES|items/],
    ["one of which an action calls too, with the ctx first", `async function check(ctx: QueryCtx, id: ItemId) { if (!(await ctx.db.get(id))) throw new Error("denied"); }\nconst CHECKS = { check };\n${f("await CHECKS.check(ctx, id); return 1;", "query")}export const g = action({ args: {}, handler: async (ctx, ${ARGS}) => { await check(ctx as any, id); return 1; } });\n`, /query f stays async because it awaits `CHECKS\.check\(ctx, id\)`/],
    ["one of which gives it to a method that a class which extends it has too", app(`{ a: { open: async ({ ctx, cache, id }) => { const by: By = id ? new Keeps() : new By(); by.see(cache); return await (cache.items.get(id) ?? isOpen(ctx, id)); } }, b: null }`, undefined, "class By { see(_c: Cache): void {} }\nclass Keeps extends By { kept: unknown; see(c: Cache): void { this.kept = [...c.items.values()].map((p) => p.then((x) => !x)); } }\n"), /mayOpen|RULES|items/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

describe("a caught `Promise.all` whose triggers only add to a set of the run", () => {
  const ADDS = `const run = (ctx as { run?: Run }).run; if (run && change.newDoc) { run.names.add(change.newDoc.name); return; } if (change.newDoc) await ctx.db.patch("items:a", { name: "touched" });`;
  const app = ({ trigger = ADDS, before = "", after = "return 1;", inCatch = "", call = "await tellAll(ctx, ids);", more = "" } = {}) => `type Run = { names: Set<string>; items: Map<string, string> };
const triggers = new Triggers<any, MutationCtx>();
triggers.register("logs", async (ctx, change: { id: string; newDoc: { name: string } | null }) => { ${trigger} });
const own = customMutation(mutation, customCtx(triggers.wrapDB));
type RunCtx = MutationCtx & { run: Run };
${more}async function tellOne(ctx: MutationCtx, id: ItemId) { const d = await sure(ctx, id); await ctx.db.insert("logs", { name: d.name }); }
export async function tellAll(ctx: MutationCtx, ids: ItemId[]) { await Promise.all(ids.map((id) => tellOne(ctx, id))); }
export const f = own({ args: {}, handler: async (ctx: MutationCtx, ${ARGS}) => { ${before} try { ${call} } catch (e) { console.warn("tell", e); ${inCatch} } ${after} } });
`;
  // (The trigger has an item of its own, since it reads what a builder put on the ctx: what is asked here is the \`Promise.all\`.)
  it.each<[string, string]>([
    ["and nothing asks for it afterwards", app()],
    ["by an optional chain", app({ trigger: "if (change.newDoc) (ctx as { run?: Run }).run?.names.add(change.newDoc.name);" })],
    ["by the element itself", app({ call: "await Promise.all(ids.map((id) => note(ctx, id)));", more: 'async function note(ctx: MutationCtx, id: ItemId) { const d = await sure(ctx, id); (ctx as unknown as RunCtx).run.names.add(d.name); await ctx.db.patch(id, { name: "x" }); }\n' })],
    ["and a row is read afterwards", app({ after: "const d = await ctx.db.get(id); return d;" })],
    ["and a row is written afterwards, whose trigger adds too", app({ after: 'await ctx.db.insert("logs", { name: "x" }); return 1;' })],
    ["and a helper is given the ctx before and afterwards", app({ before: "const first = await sure(ctx, id); const { db } = ctx; const all = await countOf({ ctx, id });", after: "const d = await sure(ctx, id); await db.patch(id, { name: first.name + all }); return d.name;", more: "async function countOf({ ctx, id }: { ctx: MutationCtx; id: ItemId }): Promise<number> { return (await sure(ctx, id)).name.length; }\n" })],
    ["in a helper, whose caller goes on with its own rows", app({ before: "await quiet(ctx, ids);", after: "await quiet(ctx, ids); return ids.length;", more: "async function quiet(ctx: MutationCtx, ids: ItemId[]) { try { await tellAll(ctx, ids); } catch {} }\n" })],
    ["and a component of Convex asks the ctx before, and has a name afterwards", app({ before: 'await limiter.limit(ctx, "send");', after: 'return typeof limiter;', more: 'import { RateLimiter } from "@convex-dev/rate-limiter";\nimport { components } from "./_generated/api";\nconst limiter = new RateLimiter(components.rateLimiter, {});\n' })],
  ])("%s: runs all of them", (_, source) => {
    const { out, why } = run(source);
    expect(why).not.toMatch(/Promise\.all/);
    expect(out).toMatch(/runAll\(ids\.map\(/);
  });
  it.each<[string, string]>([
    ["read afterwards", app({ after: "return (ctx as unknown as RunCtx).run.names.size;" })],
    ["read afterwards under a name it had before", app({ before: "const { names } = (ctx as unknown as RunCtx).run;", after: "return names.size;" })],
    ["read in the `catch`", app({ inCatch: "return (ctx as unknown as RunCtx).run.names.size;" })],
    ["read by a helper that is given it", app({ before: "return await tell(ctx, ids, (ctx as unknown as RunCtx).run.names);", more: "async function tell(ctx: MutationCtx, ids: ItemId[], names: Set<string>) { try { await tellAll(ctx, ids); } catch {} return names.size; }\n" })],
    ["read by a closure that was made before", app({ before: "const size = () => (ctx as unknown as RunCtx).run.names.size;", after: "return size();" })],
    ["read by a callback", app({ after: "return by((c) => c.run.names.size, ctx);", more: "const by = (go: (c: any) => number, c: unknown) => go(c);\n" })],
    ["read through a list that has it", app({ before: "const kept = [(ctx as unknown as RunCtx).run.names];", after: "return kept[0]!.size;" })],
    ["read through a copy of the ctx", app({ before: "const mine = { ...ctx } as unknown as RunCtx;", after: "return mine.run.names.size;" })],
    ["read by an object that has the ctx", app({ before: "const by = new By(ctx);", after: "return by.size();", more: "class By { constructor(readonly c: any) {} size() { return this.c.run.names.size; } }\n" })],
    ["read in a caller, by a name it had before", app({ before: "const { names } = (ctx as unknown as RunCtx).run; await quiet(ctx, ids); return names.size;", more: "async function quiet(ctx: MutationCtx, ids: ItemId[]) { try { await tellAll(ctx, ids); } catch {} }\n" })],
    ["that is a set the function made before", app({ before: "const names = new Set<string>(); (ctx as any).run = { names };", after: "return names.size;" })],
    ["read of what a helper gives back", app({ after: "return same(ctx).run.names.size;", more: "const same = (c: any) => c;\n" })],
    ["read of what a helper gave back before", app({ before: "const mine = same(ctx);", after: "return mine.run.names.size;", more: "const same = (c: any) => c;\n" })],
    ["read of what a helper filled before", app({ before: "const box: { run?: Run } = {}; fill(ctx, box);", after: "return box.run!.names.size;", more: "function fill(ctx: MutationCtx, box: { run?: Run }) { box.run = (ctx as unknown as RunCtx).run; }\n" })],
    ["read of what a callback kept before", app({ before: "let kept: Run | undefined; by(ctx, (c) => { kept = c.run; });", after: "return kept!.names.size;", more: "const by = (c: any, go: (c: any) => void) => go(c);\n" })],
    ["read of a list that a helper is given the ctx in", app({ before: "const all = [ctx] as unknown as RunCtx[];", after: "return all[0]!.run.names.size;" })],
    ["read by a helper that makes a copy of the ctx", app({ after: "return sizeOf(ctx);", more: "function sizeOf(ctx: MutationCtx) { const mine = { ...ctx } as unknown as RunCtx; return mine.run.names.size; }\n" })],
    ["read by a helper through a name that is not a ctx's", app({ after: "return sizeOf({ ctx });", more: "const sizeOf = (i: { ctx: any }): number => i.ctx.run.names.size;\n" })],
    ["read of what a helper kept before", app({ before: "keeper().remember(ctx); const k = keeper();", after: "return k.size();", more: "let kept: Run | undefined;\nconst keeper = () => ({ remember(ctx: MutationCtx) { kept = (ctx as unknown as RunCtx).run; }, size: () => kept?.names.size ?? 0 });\n" })],
    ["read of what a helper kept by the ctx before", app({ before: "keep(ctx); const db = ctx.db;", after: "return RUNS.get(db)!.names.size;", more: "const RUNS = new WeakMap<object, Run>();\nfunction keep(ctx: MutationCtx) { RUNS.set(ctx.db, (ctx as unknown as RunCtx).run); }\n" })],
    ["read of what a helper kept by the ctx before, of another name", app({ before: "keep(ctx); const k = sizes();", after: "return k.of(ctx.db);", more: "const RUNS = new WeakMap<object, Run>();\nconst sizes = () => ({ of: (db: object) => RUNS.get(db)!.names.size });\nfunction keep(ctx: MutationCtx) { RUNS.set(ctx.db, (ctx as unknown as RunCtx).run); }\n" })],
    ["read of an object that a helper filled before", app({ before: "const a = {}; tell(ctx, a); const k = { size: () => (a as { run: Run }).run.names.size };", after: "return k.size();", more: "function tell(ctx: MutationCtx, a: object) { (a as any).run = (ctx as unknown as RunCtx).run; }\n" })],
    ["read of what a helper of a helper kept before", app({ before: "outer(ctx); const k = keeper;", after: "return k.size();", more: "const keeper: { run?: Run; size(): number } = { size: () => keeper.run?.names.size ?? 0 };\nfunction inner(ctx: MutationCtx) { keeper.run = (ctx as unknown as RunCtx).run; }\nfunction outer(ctx: MutationCtx) { inner(ctx); }\n" })],
    ["read by the database, that a list has", app({ before: "const all: object[] = []; all.push(ctx.db); const k = keeper;", after: "return k.size(all[0]!);", more: "const RUNS = new WeakMap<object, Run>();\nconst keeper = { size: (db: object) => RUNS.get(db)?.names.size ?? 0 };\n" })],
    ["with a package that was given the ctx before", app({ before: 'await limiter.limit(ctx, "send");', more: 'import { Limits } from "some-limits";\nconst limiter = new Limits();\n' })],
    ["with a package that was given the ctx before, and another is asked afterwards", app({ before: 'await limiter.limit(ctx, "send");', after: 'return slug("a") as string;', more: 'import { Limits } from "some-limits";\nimport { slug } from "some-texts";\nconst limiter = new Limits();\n' })],
    ["that a package was given before it was on the ctx", app({ before: "const names = new Set<string>(); hold(names); (ctx as unknown as RunCtx).run = { names, items: new Map() };", after: "return sizeOf();", more: 'import { hold, sizeOf } from "ctx-hold";\n' })],
    ["that a package may have from another one", app({ before: "hold(ctx);", after: "return sizeOf();", more: 'import { hold } from "ctx-hold";\nimport { sizeOf } from "ctx-sizes";\n' })],
    ["that a package may read afterwards", app({ after: "done(ctx); return 1;", more: 'import { done } from "some-runs";\n' })],
    ["that a package kept", app({ before: "hold(ctx);", after: "return held().run.names.size;", more: 'import { hold, held } from "ctx-hold";\n' })],
    ["that a package kept, of which the types are known", app({ before: "hold(ctx);", after: "return sizeOf();", more: 'import { hold, sizeOf } from "ctx-hold";\ndeclare module "ctx-hold" { function hold(x: object): void; function sizeOf(): number; }\n' })],
    ["that a package kept, asked by a helper", app({ before: "hold(ctx);", after: "return size();", more: 'import { hold, held } from "ctx-hold";\nconst size = (): number => held().run.names.size;\n' })],
    ["that a package kept, in what it gave before", app({ before: "hold(ctx); const it = held();", after: "return it.run.names.size;", more: 'import { hold, held } from "ctx-hold";\n' })],
    ["that a package kept, by its whole name", app({ before: "pkg.hold(ctx);", after: "return pkg.last.run.names.size;", more: 'import * as pkg from "ctx-hold";\n' })],
    ["that a package kept, by an object of it", app({ before: "box.hold(ctx);", after: "return box.last.run.names.size;", more: 'import { Box } from "ctx-hold";\nconst box = new Box();\n' })],
    ["that a package kept where a helper gave it", app({ before: "keep(ctx);", after: "return held().run.names.size;", more: 'import { hold, held } from "ctx-hold";\nfunction keep(ctx: MutationCtx) { hold(ctx); }\n' })],
    ["that decides what the trigger does", app({ trigger: 'const run = (ctx as { run?: Run }).run; if (run && change.newDoc && !run.names.has(change.newDoc.name)) { run.names.add(change.newDoc.name); await ctx.db.patch("items:a", { name: "touched" }); }' })],
    ["whose size the trigger reads", app({ trigger: "const run = (ctx as { run?: Run }).run; if (run && change.newDoc) { const all = run.names.add(change.newDoc.name); if (all.size > 1) throw new Error(\"two\"); }" })],
    ["that the trigger takes a name out of", app({ trigger: "const run = (ctx as { run?: Run }).run; if (run && change.newDoc) run.names.delete(change.newDoc.name);" })],
    ["with a call of what is not known beside it", app({ trigger: `(change as any).tell(); ${ADDS}` })],
    ["that is a map", app({ trigger: "const run = (ctx as { run?: Run }).run; if (run && change.newDoc) run.items.set(change.id, change.newDoc.name);" })],
    ["that the trigger makes anew", app({ trigger: "(ctx as { run?: Run }).run = { names: new Set(), items: new Map() };" })],
  ])("%s: stays", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/`Promise\.all\(/);
    expect(out).not.toMatch(/runAll\(/);
  });
});

describe("a `catch` that throws through a helper", () => {
  const REFUSE = `function textOf(e: unknown): { text: string } | null { return e instanceof Error ? { text: e.message } : null; }
function refuse(text: string): never { throw new Error("refused: " + text); }
async function touch(ctx: MutationCtx, id: ItemId) { await sure(ctx, id); await ctx.db.patch(id, { name: "x" }); }
`;
  const wipe = (then: string, more = "", all = "await Promise.all(ids.map((id) => touch(ctx, id)));") => `${REFUSE}${more}async function wipe(ctx: MutationCtx, ids: ItemId[]) { try { ${all} } catch (error) { ${then} } return ids.length; }\n${f("return await wipe(ctx, ids);")}`;
  const THROWS = "const t = textOf(error); if (!t) throw error; refuse(t.text);";
  it.each<[string, string]>([
    ["after it asked what the error is", wipe(THROWS)],
    ["of writes that are started before", wipe(THROWS, "", "const all = ids.map((id) => ctx.db.patch(id, { name: \"x\" })); await Promise.all(all);")],
    ["that throws through another", wipe('refuseAll("all");', "function refuseAll(text: string): never { refuse(text); }\n")],
    ["on each side of an `if`", wipe('if (textOf(error)) refuse("known"); else throw error;')],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).toMatch(/for \(const id of ids\)|ids\.map\(|runAll\(/);
  });
  it.each<[string, string]>([
    ["that only its type says never comes back", wipe('told("no");', 'const told = ((text: string) => { if (text.length > 9) throw new Error(text); }) as (text: string) => never;\n')],
    ["that comes back for some", wipe('told("no");', "function told(text: string): void { if (text.length > 9) throw new Error(text); return; }\n")],
    ["that an optional call may not run", wipe('refuseAll?.("no");', "const refuseAll: ((text: string) => never) | undefined = undefined as never;\n")],
    ["whose failure is caught in it", wipe('try { refuse("no"); } catch {}')],
    ["that a class which extends its own does in another way", wipe("const by: By = ids.length ? new Calm() : new By(); by.refuse();", 'class By { refuse(): void { throw new Error("no"); } }\nclass Calm extends By { refuse(): void {} }\n')],
    ["that is given what it throws, and only calls it", wipe("told(() => { throw error; });", "function told(go: () => void): void { go(); }\n")],
    ["that is written over", wipe('refuse("no");', "(refuse as any) = () => {};\n")],
    ["of a class whose prototype is written to", wipe('const by = new By(); by.refuse();', 'class By { refuse(): never { throw new Error("no"); } }\nBy.prototype.refuse = (() => {}) as never;\n')],
    ["of an object that is written to", wipe('by.refuse();', 'const by = { refuse(): void { throw new Error("no"); } };\nby.refuse = () => {};\n')],
    ["of an object that is written to by a computed name", wipe('by.refuse();', 'const by = { refuse(): void { throw new Error("no"); } };\nfor (const k of ["refuse"]) (by as any)[k] = () => {};\n')],
    ["of an object that the language writes to", wipe('by.refuse();', 'const by = { refuse(): void { throw new Error("no"); } };\nObject.assign(by, { refuse: () => {} });\n')],
    ["that is not awaited", wipe('later("no");', "async function later(text: string): Promise<never> { throw new Error(text); }\n")],
  ])("%s: does not count as one", (_, source) => {
    expect(run(source).out).toMatch(/runAll\(/);
  });
  const PATCHES = 'const all = ids.map((id) => ctx.db.patch(id, { name: "x" }));';
  it.each<[string, string]>([
    ["how far it had come", wipe("refuse(String(step));", "", `${PATCHES} step = 1; await Promise.all(all);`).replace("{ try {", "{ let step = 0; try {")],
    ["a row that the others write", wipe("const d = (await ctx.db.get(ids[1]!)) as Item | null; refuse(d?.name ?? \"none\");", "", `${PATCHES} await Promise.all(all);`)],
  ])("that reads %s: the writes that were started before stay", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/wipe/);
    expect(out).toContain("async function wipe(");
  });
});

// (What is started and waited for later: when it fails while something else is waited for, no `catch` gets that in Convex.)
describe("a `catch` that throws another error than the one it is given", () => {
  const SOLD = `async function sold(ctx: QueryCtx, id: ItemId): Promise<string> { const d = await sure(ctx, id); if (d.name === "sold") throw new Error("sold"); return d.name; }
function refuse(text: string): never { throw new Error("no: " + text); }
async function kept(ctx: QueryCtx, id: ItemId): Promise<string> { const name = sold(ctx, id); const all = await ctx.db.query("logs").collect(); return (await name) + all.length; }
`;
  const later = (then: string, start = "const name = sold(ctx, id);", wait = "await name") => SOLD + f(`try { ${start} const all = await ctx.db.query("logs").collect(); return [${wait}, all.length]; } catch (e) { ${then} }`, "query");
  it.each<[string, string]>([
    ["the same one", later("throw e;")],
    ["the same one, after a line on the console", later('console.warn("sold?", (e as Error).message, `${e}`); throw e;')],
    ["the same one, of a list", later("throw e;", "const names = [sold(ctx, id)];", "await Promise.all(names)")],
    ["the same one, in who calls", SOLD + f("try { return await kept(ctx, id); } catch (e) { throw e; }", "query")],
    ["another, where nothing is waited for between", SOLD + f("try { const names = ids.map((x) => sold(ctx, x)); return await Promise.all(names); } catch (e) { refuse((e as Error).message); }", "query")],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).not.toContain("await ");
  });
  it.each<[string, string]>([
    ["one with more in it", later('throw new Error("wrapped " + (e as Error).message);')],
    ["one with more in it, of a list", later('throw new Error("wrapped " + (e as Error).message);', "const names = [sold(ctx, id)];", "await Promise.all(names)")],
    ["one by a helper", later("refuse((e as Error).message);")],
    ["one in some cases", later('if (e instanceof TypeError) throw new Error("bug"); throw e;')],
    ["one in its name", later('e = new Error("other"); throw e;')],
    ["the same one, with something put in it", later('(e as Error).message += "!"; throw e;')],
    ["the same one, after a call that may fail", later("note(e); throw e;").replace("function refuse", "function note(e: unknown): void { if (!(e instanceof TypeError)) throw new Error(\"noted\"); }\nfunction refuse")],
    ["one in who calls", SOLD + f('try { return await kept(ctx, id); } catch (e) { throw new Error("wrapped " + (e as Error).message); }', "query")],
    ["one in who calls, by a helper", SOLD + f("try { return await kept(ctx, id); } catch (e) { refuse((e as Error).message); }", "query")],
    ["one, with a call that waits in the loop that starts them", SOLD + f('try { const names: Promise<string>[] = []; for (const x of ids) { await ctx.db.get(x); names.push(sold(ctx, x)); } return await Promise.all(names); } catch (e) { refuse((e as Error).message); }', "query")],
  ])("%s: stays", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/stays async/);
    expect(out).toContain("handler: async (ctx");
  });
});

// (In Convex the first may fail while the next one is not called yet, and no `catch` gets that.)
describe("a list in which a call is given what is waited for there", () => {
  const caught = (list: string) => f(`try { return (await Promise.all(${list})).length; } catch { return "none"; }`, "query");
  const NEXT = "(await sure(ctx, ids[1]!))._id";
  it.each<[string, string]>([
    ["the first of them", caught(`[sure(ctx, ${NEXT}), sure(ctx, id)]`)],
    ["one after another, where nothing is caught", f(`return (await Promise.all([sure(ctx, id), sure(ctx, ${NEXT})])).length;`, "query")],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).not.toContain("await ");
  });
  it.each<[string, string]>([
    ["one after another", caught(`[sure(ctx, id), sure(ctx, ${NEXT})]`)],
    ["one that is waited for itself, after another", caught("[sure(ctx, id), await sure(ctx, ids[1]!)]")],
    ["one after another, that is caught by who calls", `async function two(ctx: QueryCtx, id: ItemId, ids: ItemId[]) { return (await Promise.all([sure(ctx, id), sure(ctx, ${NEXT})])).length; }\n${f('try { return await two(ctx, id, ids); } catch { return "none"; }', "query")}`],
    ["one after another, in a list that is filled by steps", f(`try { const all: Promise<Item>[] = []; all.push(sure(ctx, id)); all.push(sure(ctx, ${NEXT})); return (await Promise.all(all)).length; } catch { return "none"; }`, "query")],
  ])("%s: stays", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/stays async/);
    expect(out).toContain("handler: async (ctx");
  });
});

describe("a `catch` that throws again, by what may have changed", () => {
  it("stays", () => {
    stays(`function refuse(text: string): never { throw new Error("refused: " + text); }
async function wipe(ctx: MutationCtx, ids: ItemId[]) { try { const all = ids.map((id) => ctx.db.patch(id, { name: "x" })); ids.pop(); await Promise.all(all); } catch (error) { if (ids.length > 1) refuse("many"); else throw error; } return ids.length; }
${f("return await wipe(ctx, ids);")}`, /once synchronous, its error would come before that/);
  });
});

describe("a memo whose loads are judged one by one", () => {
  const MEMO = `const memos = new WeakMap<object, Map<string, Promise<unknown>>>();
function memoized<T>(ctx: QueryCtx, key: string, load: () => Promise<T>): Promise<T> {
  let memo = memos.get(ctx.db);
  if (!memo) { memo = new Map(); memos.set(ctx.db, memo); }
  const hit = memo.get(key);
  if (hit) return hit as Promise<T>;
  const started = load();
  memo.set(key, started);
  return started;
}
const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, \`item:\${id}\`, async () => (await sure(ctx, id)).name);
`;
  const LOGS = `const logsOf = (ctx: QueryCtx) => memoized(ctx, "logs", async () => (await ctx.db.query("logs").collect()).length);\nexport const count = query({ args: {}, handler: async (ctx) => await logsOf(ctx) });\n`;
  const loop = ({ inTry = "", after = "", more = "" } = {}) => `${MEMO}${more}async function add(ctx: MutationCtx, id: ItemId) { const name = await known(ctx, id); await ctx.db.insert("logs", { name }); ${inTry} }
${f(`const out: string[] = []; for (const k of ids) { try { await add(ctx, k); } catch (e) { out.push((e as Error).message); } } ${after} return out;`)}`;
  it.each<[string, string]>([
    ["the only one, of a table that nothing there writes", loop()],
    ["beside another one, of a table that is written there", loop({ more: LOGS })],
  ])("%s: converts", async (_, source) => {
    await converts(source);
  });
  it.each<[string, string, RegExp]>([
    ["its table is written in the loop", loop({ more: LOGS, inTry: 'await ctx.db.patch(id, { name: "x" });' }), /it reads a table that f \(a\.ts:\d+\) writes/],
    ["its table is written after the loop, and it is loaded again", loop({ more: LOGS, after: 'await ctx.db.insert("items", { name: "x" }); for (const k of ids) { try { out.push(await known(ctx, k)); } catch { out.push("!"); } }' }), /it reads a table that f \(a\.ts:\d+\) writes/],
    ["another one, whose table is written, is caught too", loop({ more: LOGS, after: 'try { out.push(String(await logsOf(ctx))); } catch {} await ctx.db.insert("logs", { name: "x" }); try { out.push(String(await logsOf(ctx))); } catch {}' }), /it reads a table that \w+ \(a\.ts:\d+\) writes/],
  ])("%s: keeps", async (_, source, why) => {
    await keeps(source, why);
  });
});

describe("the error of a failed load, under another name", () => {
  const KNOWN = `const known = (ctx: QueryCtx, id: ItemId, cache: Map<ItemId, Promise<Item>>) => { let p = cache.get(id); if (!p) { p = sure(ctx, id); cache.set(id, p); } return p; };\n`;
  const caught = (then: string, more = "", before = "", after = "") => `${KNOWN}${more}${f(`const cache = new Map<ItemId, Promise<Item>>(); const out: unknown[] = []; ${before} for (const k of ids) { try { out.push((await known(ctx, k, cache)).name); } catch (e) { ${then} } } ${after} return out;`, "query")}`;
  it.each<[string, string]>([
    ["by a constant", caught("const err = e as Error; out.push(err.message);")],
    ["by a helper that reads it", caught("out.push(textOf(e));", "function textOf(e: unknown): string { return e instanceof Error ? e.message : String(e); }\n")],
    ["by two helpers", caught("out.push(told(e));", "const textOf = (x: unknown) => (typeof x === \"object\" && x !== null && \"message\" in x ? (x as Error).message : \"?\");\nfunction told(e: unknown) { const err = e; return \"no: \" + textOf(err); }\n")],
    ["as its text", caught("out.push((e as Error).toString());")],
  ])("read, %s: converts", async (_, source) => {
    await converts(source);
  });
  const KEEP = "const errs = new Set<unknown>();";
  it.each<[string, string]>([
    ["kept, by a constant", caught("const err = e; errs.add(err);", "", KEEP, "out.push(errs.size);")],
    ["kept, by a variable", caught("let err: unknown; err = e; errs.add(err);", "", KEEP, "out.push(errs.size);")],
    ["compared, by a constant", caught("const err = e; out.push(err === last); last = err;", "", "let last: unknown;")],
    ["given back by a helper", caught("errs.add(same(e));", "const same = (x: unknown) => x;\n", KEEP, "out.push(errs.size);")],
    ["kept by a helper of a helper", caught("told(e, errs);", "const keep = (x: unknown, all: Set<unknown>) => all.add(x);\nfunction told(e: unknown, all: Set<unknown>) { keep(e, all); }\n", KEEP, "out.push(errs.size);")],
    ["kept by a helper through its `arguments`", caught("told(e, errs);", "function told(_: unknown, all: Set<unknown>) { all.add(arguments[0]); }\n", KEEP, "out.push(errs.size);")],
    ["kept by a helper through what stands in for another parameter", caught("told(e, errs);", "function told(e: unknown, all: Set<unknown>, last = e) { all.add(last); }\n", KEEP, "out.push(errs.size);")],
    ["kept by a helper in a callback", caught("told(e, errs);", "function told(e: unknown, all: Set<unknown>) { const err = e; [1].forEach(() => { all.add(err); }); }\n", KEEP, "out.push(errs.size);")],
    ["kept in a closure that runs later", caught("const err = e; later.push(() => errs.add(err));", "", `${KEEP} const later: Array<() => unknown> = [];`, "for (const go of later) go(); out.push(errs.size);")],
    ["kept by a callback that a helper gives it to", caught("told(e, (x) => errs.add(x));", "function told(e: unknown, to: (x: unknown) => unknown) { to(e); }\n", KEEP, "out.push(errs.size);")],
    ["kept by the method of a class that extends the one it names", caught("const by: By = ids.length ? new Keeps() : new By(); by.told(e, errs);", "class By { told(_e: unknown, _all: Set<unknown>): void {} }\nclass Keeps extends By { told(e: unknown, all: Set<unknown>): void { all.add(e); } }\n", KEEP, "out.push(errs.size);")],
    ["taken apart by a helper", caught("out.push(told(e as Error)?.split(\"\\n\")[0]);", "const told = ({ stack }: Error) => stack;\n")],
    ["written to by a helper", caught("told(e as Error); out.push((e as Error).message);", 'function told(e: Error) { e.message += "!"; }\n')],
    ["given to a package", caught("out.push(told(e, seen));", 'import { told } from "some-errors";\n', "const seen: unknown[] = [];")],
    ["written as text by a class of its own", caught("out.push((e as Error).toString());", "class Odd extends Error { n = 0; toString() { return String(++this.n); } }\nexport const odd = () => new Odd();\n")],
  ])("%s: keeps", async (_, source) => {
    await keeps(source, /more is done with the error than to read its message/);
  });
});
