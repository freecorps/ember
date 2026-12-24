// `ember migrate convex` (#238): an `async function*` given as a value to the function that reads it. Each of its steps runs
// where it is read, so what waits for a kept load, and what may catch its failure, is the loop over it and what is around
// that. Rows that convert are compared with the original by convex-sim.ts; rows that stay have an item.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const GEN = `type Doc = { _id: any; _creationTime: number; name: string };
type Q = AsyncIterable<Doc> & { collect(): Promise<Doc[]>; first(): Promise<Doc | null> };
type Reader = { get(id: string): Promise<Doc | null>; query(table: string): Q };
type Writer = Reader & { insert(table: string, doc: object): Promise<string>; patch(id: string, doc: object): Promise<null>; delete(id: string): Promise<null> };
export type QueryCtx = { db: Reader };
export type MutationCtx = { db: Writer };
export declare const query: (def: { handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: (def: { handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
`;
// (`reach` keeps one load per cache; `open` waits for it in each of its steps; `firstOf` reads what it is given, to a `break`.)
const HEAD = `import { query, mutation, type QueryCtx, type MutationCtx } from "./_generated/server";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; _creationTime: number; name: string };
type ItemId = Id<"items">;
interface Cache { list?: Promise<Item[]> }
async function reach(ctx: QueryCtx, cache: Cache): Promise<Item[]> {
  return (cache.list ??= (async () => {
    const all = (await ctx.db.query("items").collect()) as Item[];
    if (all.some((x) => x.name === "z")) throw new Error("closed");
    return all;
  })());
}
async function mayRead(ctx: QueryCtx, cache: Cache, row: Item): Promise<boolean> {
  return (await reach(ctx, cache)).some((x) => x._id === row._id && x.name !== "b");
}
async function* open(ctx: QueryCtx, cache: Cache): AsyncGenerator<Item> {
  for await (const row of ctx.db.query("items")) if (await mayRead(ctx, cache, row as Item)) yield row as Item;
}
`;
const FIRST = `async function firstOf(ctx: QueryCtx, rows: AsyncIterable<Item>, n: number): Promise<string[]> {
  const out: string[] = [];
  for await (const row of rows) {
    if (await ctx.db.get(row._id)) out.push(row.name);
    if (out.length >= n) break;
  }
  return out;
}
`;
const ARGS = "{ ids, id }: { ids: ItemId[]; id: ItemId }";
const f = (body: string, name = "f") => `export const ${name} = mutation({ handler: async (ctx: MutationCtx, ${ARGS}) => {\n  ${body}\n} });\n`;
// (The first load is caught, and one that is loaded again would find what was written since: only one that is kept is the same.)
const CAUGHT = 'const cache: Cache = {}; let n = -1;\n  if (ids.length > 2) await ctx.db.patch(ids[0]!, { name: "z" });\n  try { n = (await reach(ctx, cache)).length; } catch {}\n  if (ids.length > 2) await ctx.db.patch(ids[0]!, { name: "y" });\n  ';
let seq = 0;
function run(source: string) {
  const dir = join(TMP, `migrate-generators-${process.pid}-${seq++}`, "convex");
  for (const [file, text] of [["a.ts", HEAD + source], ["_generated/server.d.ts", GEN], ["../package.json", "{}"]] as const) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { out: r.outputs["a.ts"] ?? HEAD + source, why: r.findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n") };
}
const builder = Object.assign((def: unknown): unknown => def, { use: (): unknown => builder });
const HELPERS = { "./_generated/server": { query: builder, mutation: builder } };
async function converts(source: string): Promise<string> {
  const { out, why } = run(source);
  expect(why).toBe("");
  expect(out).toMatch(/export const f = \w+\(\{ handler: \(ctx/);
  expect(out).not.toMatch(/\basync\b|\bawait\b|Async(Generator|Iterable)/);
  const rows = { items: ["a", "b", "c", "d"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:b"], ["items:a", "items:b", "items:c"]])
    for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "f", HELPERS), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f", HELPERS), { ids, id }, rows));
  return out;
}

describe("a generator that waits for a kept load, given to who reads it", () => {
  it.each<[string, string]>([
    ["by a name", f(`${CAUGHT}const rows = open(ctx, cache);\n  return [n, await firstOf(ctx, rows, 2)];`)],
    ["where it is called", f(`${CAUGHT}return [n, await firstOf(ctx, open(ctx, cache), 2)];`)],
    ["whose failure is caught around the reader", f(`${CAUGHT}const rows = open(ctx, cache);\n  try { return [n, await firstOf(ctx, rows, 2)]; } catch (e) { return [n, (e as Error).message]; }`)],
    ["with a name before the `try` that its loop is in", f(`const cache: Cache = {}; const out: string[] = [];\n  if (ids.length > 2) await ctx.db.patch(ids[0]!, { name: "z" });\n  const rows = open(ctx, cache);\n  try { for await (const row of rows) out.push(row.name); } catch { out.push("!"); }\n  if (ids.length > 2) await ctx.db.patch(ids[0]!, { name: "y" });\n  out.push(String((await reach(ctx, cache)).length));\n  return out;`)],
    ["through two helpers", `async function top(ctx: QueryCtx, given: AsyncIterable<Item>) { return await firstOf(ctx, given, 1); }\n${f(`${CAUGHT}return [n, await top(ctx, open(ctx, cache))];`)}`],
    ["that ends the loop by a \`return\`", `async function one(rows: AsyncIterable<Item>, name: string): Promise<string | null> { for await (const row of rows) if (row.name !== name) return row.name; return null; }\n${f(`${CAUGHT}return [n, await one(open(ctx, cache), "a")];`)}`],
    ["by another generator, which reads it", `async function* named(rows: AsyncIterable<Item>, not: string): AsyncGenerator<Item> { for await (const row of rows) if (row.name !== not) yield row; }\n${f(`${CAUGHT}return [n, await firstOf(ctx, named(open(ctx, cache), "a"), 2)];`)}`],
    ["one of two that the same reader is given", `async function* all(ctx: QueryCtx): AsyncGenerator<Item> { for await (const row of ctx.db.query("items")) yield row as Item; }\n${f(`${CAUGHT}const some = await firstOf(ctx, all(ctx), 3);\n  return [n, some, await firstOf(ctx, open(ctx, cache), 2)];`)}`],
    ["with a \`finally\`, which an early end runs", `async function* shut(ctx: MutationCtx, cache: Cache): AsyncGenerator<Item> { try { for await (const row of ctx.db.query("items")) if (await mayRead(ctx, cache, row as Item)) yield row as Item; } finally { await ctx.db.insert("logs", { name: "end" }); } }\n${f(`${CAUGHT}const got = await firstOf(ctx, shut(ctx, cache), 1);\n  return [n, got, (await ctx.db.query("logs").collect()).length];`)}`],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source.includes("firstOf(") ? FIRST + source : source)).toContain("keep(");
  });
  it("what catches another call of the reader is not around this one", async () => {
    const quiet = `async function* all(ctx: QueryCtx): AsyncGenerator<Item> { for await (const row of ctx.db.query("items")) yield row as Item; }\n`;
    const out = await converts(`${FIRST}${quiet}${f('const cache: Cache = {};\n  let some: string[] = [];\n  try { some = await firstOf(ctx, all(ctx), 3); } catch {}\n  return [some, await firstOf(ctx, open(ctx, cache), 2)];')}`);
    expect(out).not.toContain("keep(");
  });
});

describe("a generator that waits for a kept load, which goes where it is not followed", () => {
  const go = (body: string) => f(`${CAUGHT}${body}`);
  it.each<[string, string]>([
    ["read by hand", go("const rows = open(ctx, cache);\n  return [n, (await rows.next()).value];")],
    ["read by hand in a helper", `async function next(rows: AsyncGenerator<Item>) { return (await rows.next()).value; }\n${go("return [n, await next(open(ctx, cache))];")}`],
    ["read twice", go("const rows = open(ctx, cache);\n  for await (const row of rows) { n += row.name.length; break; }\n  for await (const row of rows) n += row.name.length;\n  return n;")],
    ["read twice in a helper", `async function twice(rows: AsyncIterable<Item>) { let n = 0; for await (const row of rows) { n += row.name.length; break; } for await (const row of rows) n += row.name.length; return n; }\n${go("return [n, await twice(open(ctx, cache))];")}`],
    ["read in a closure", `async function each(rows: AsyncIterable<Item>, ids: ItemId[]) { return await Promise.all(ids.map(async (id) => { let n = 0; for await (const row of rows) if (row._id !== id) n++; return n; })); }\n${go("return [n, await each(open(ctx, cache), ids)];")}`],
    ["kept in an object", `async function all(box: { rows: AsyncIterable<Item> }) { let n = 0; for await (const row of box.rows) n += row.name.length; return n; }\n${go("return [n, await all({ rows: open(ctx, cache) })];")}`],
    ["given to what is not seen", `declare const lib: { size(rows: AsyncIterable<Item>): Promise<number> };\n${go("return [n, await lib.size(open(ctx, cache))];")}`],
    ["put in a variable that gets another", go("let rows = open(ctx, cache);\n  if (ids.length > 3) rows = open(ctx, {});\n  for await (const row of rows) n += row.name.length;\n  return n;")],
    ["given in a list", go("const [rows] = [open(ctx, cache)];\n  for await (const row of rows!) n += row.name.length;\n  return n;")],
  ])("%s: who has it stays, and the load is kept for the others", async (_, source) => {
    const more = `${FIRST}${source}${f(`${CAUGHT}try { return [n, await mayRead(ctx, cache, { _id: id, _creationTime: 0, name: "a" })]; } catch (e) { return [n, (e as Error).message]; }`, "g")}`;
    const { out, why } = run(more);
    expect(why).toMatch(/mutation f stays async/);
    expect(why).not.toMatch(/mutation g stays async|(reach|mayRead) stays async/);
    expect(out).toContain("keep(");
    const rows = { items: ["a", "b", "c", "d"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
    for (const ids of [["items:a", "items:b"], ["items:a", "items:b", "items:c"]])
      for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "g", HELPERS), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + more, "g", HELPERS), { ids, id }, rows));
    expect(out).toMatch(/export const f = mutation\(\{ handler: async \(ctx/);
  });
  it("given back by a function that is not async: nothing of it converts", () => {
    const { out, why } = run(`${FIRST}const opened = (ctx: QueryCtx, cache: Cache): AsyncGenerator<Item> => open(ctx, cache);\n${go("return [n, await firstOf(ctx, opened(ctx, cache), 2)];")}`);
    expect(why).toMatch(/keeps the failed load/);
    expect(out).toContain("async function* open(");
    expect(out).not.toContain("keep(");
  });
  it.each<[string, string]>([
    ["a query, beside a generator", `${FIRST}${f('const cache: Cache = {};\n  return [await firstOf(ctx, open(ctx, cache), 2), await firstOf(ctx, ctx.db.query("items") as any, 2)];')}`],
    ["a list, beside a generator", `${FIRST}${f("const cache: Cache = {};\n  return [await firstOf(ctx, open(ctx, cache), 2), await firstOf(ctx, [] as any, 2)];")}`],
    ["a generator that waits for something else", `${FIRST}async function* far(ctx: QueryCtx): AsyncGenerator<Item> { await ctx.db.query("items").first(); const r = await fetch("https://x.test"); if (r.ok) yield* []; }\n${f("return await firstOf(ctx, far(ctx), 2);")}`],
    ["a parameter that has a default", `const none = async function* (): AsyncGenerator<Item> {};\nasync function all(ctx: QueryCtx, rows: AsyncIterable<Item> = none()) { let n = 0; for await (const row of rows) if (await ctx.db.get(row._id)) n++; return n; }\n${f("const cache: Cache = {};\n  return [await all(ctx, open(ctx, cache)), await all(ctx)];")}`],
  ])("who reads %s: stays", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/the elements of `rows`/);
    expect(out).toMatch(/async function (firstOf|all)\(/);
  });
  it("a load that reads a generator which asks for it: stays, for in Convex it would wait for itself", () => {
    const own = `async function loop(ctx: QueryCtx, cache: Cache): Promise<Item[]> { return (cache.list ??= (async () => { const rows = again(ctx, cache); const names = await firstOf(ctx, rows, 1); if (!names.length) throw new Error("none"); return []; })()); }
async function* again(ctx: QueryCtx, cache: Cache): AsyncGenerator<Item> { for (const row of await loop(ctx, cache)) yield row; }\n`;
    const { why } = run(`${FIRST}${own}${f(`${CAUGHT}try { n += (await loop(ctx, cache)).length; } catch {}\n  return n;`)}`);
    expect(why).not.toBe("");
  });
});
