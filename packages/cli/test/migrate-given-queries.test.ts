// Helpers that are given a query by a type of the app's own, which says nothing of a database: `q: { take: (n: number) => Promise<T[]> }`.
import { beforeAll, describe, expect, it } from "vitest";
import { verifyMigration } from "../src/migrate/index.ts";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

type App = Awaited<ReturnType<typeof app>>;
const isAsync = (a: App, name: string) => a.r.outputs["b.ts"]!.split(`export const ${name} =`)[1]!.slice(0, 200).includes("async (ctx");
const manual = (a: App) => a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
const HELPERS = `${HEAD}import type { Doc, Id } from "./_generated/dataModel";
async function bounded<T>(q: { take: (n: number) => Promise<T[]> }, limit: number, budget: { left: number }) {
  if (budget.left <= 0) return null;
  budget.left -= 1;
  const rows = await q.take(limit + 1);
  return rows.length > limit ? null : rows;
}
async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }
const firstOr = async <T, U>(q: { first: () => Promise<T | null>; unique: () => Promise<T | null> }, isOne: boolean, or: U): Promise<T | U> => { if (isOne) return (await q.unique()) ?? or; const row = await q.first(); return row ?? or; };
async function pageOf<T>(q: { paginate: (o: { numItems: number; cursor: string | null }) => Promise<{ page: T[]; isDone: boolean }> }) { const { page, isDone } = await q.paginate({ numItems: 1, cursor: null }); return [page.length, isDone]; }
async function docsIn<T>(q: { collect(): Promise<T[]> }) { return (await q.collect()).length; }
async function withOwn(ctx: QueryCtx, id: Id<"docs">, q: { take(n: number): Promise<Doc<"audit">[]> }) { const doc = await ctx.db.get(id); return [doc?.body, (await q.take(1)).length]; }
async function deep(ctx: QueryCtx, by: string) { const { db } = ctx; return await bounded(db.query("audit").order("desc"), 5, { left: by.length }); }
`;
const mutations = (all: Record<string, string>) => Object.entries(all).map(([k, body]) => `export const ${k} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`).join("");
const TWO = 'await ctx.db.insert("audit", { by: "a" }); await ctx.db.insert("audit", { by: "b" }); ';
const TURNS: Record<string, string> = {
  taken: `${TWO}const budget = { left: 1 }; const a = await bounded(ctx.db.query("audit"), 2, budget); const b = await bounded(ctx.db.query("audit"), 2, budget); return [a?.map((x) => x.by) ?? null, b, budget.left];`,
  tooMany: `${TWO}return (await bounded(ctx.db.query("audit"), 1, { left: 1 })) === null;`,
  byIndex: `${TWO}return await sizeOf(ctx.db.query("audit").withIndex("by_creation_time", (q) => q.gt("_creationTime", 0)));`,
  first: `${TWO}return (await firstOr(ctx.db.query("audit").order("desc"), false, null))?.by;`,
  unique: `${TWO}try { await firstOr(ctx.db.query("audit"), true, null); return "one"; } catch { return "more"; }`,
  none: `return await firstOr(ctx.db.query("audit"), true, "none");`,
  paged: `${TWO}return await pageOf(ctx.db.query("audit"));`,
  named: `${TWO}const q = ctx.db.query("audit"); return await sizeOf(id ? q : ctx.db.query("audit"));`,
  andCtx: `${TWO}return await withOwn(ctx, id, ctx.db.query("audit"));`,
  further: `${TWO}return (await deep(ctx, "one"))?.map((x) => x.by);`,
  readsBeside: `${TWO}const [a, b] = await Promise.all([sizeOf(ctx.db.query("audit")), sizeOf(ctx.db.query("docs"))]); return [a, b];`,
  otherTable: `const [n] = await Promise.all([docsIn(ctx.db.query("docs")), ctx.db.insert("audit", { by: "z" })]); return n;`,
};
/** What goes on by turns with it in Convex. */
const BESIDE: Record<string, string> = {
  written: `const [n] = await Promise.all([sizeOf(ctx.db.query("audit")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenByIndex: `const [n] = await Promise.all([sizeOf(ctx.db.query("audit").withIndex("by_creation_time")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenByName: `const q = ctx.db.query("audit"); const [n] = await Promise.all([sizeOf(q), ctx.db.insert("audit", { by: "z" })]); return n;`,
  counted: `const budget = { left: 5 }; const all = await Promise.all([bounded(ctx.db.query("audit"), 5, budget), bounded(ctx.db.query("docs"), 5, budget)]); return [all.length, budget.left];`,
  // (What a helper reads is what all of its calls give it.)
  writtenForAnother: `const [n] = await Promise.all([sizeOf(ctx.db.query("docs")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  late: `const p = sizeOf(ctx.db.query("audit")); await ctx.db.insert("audit", { by: "z" }); return await p;`,
};

/** Each of a list reads what it writes: for review, as with the query in its place. */
const EACH = `await Promise.all([1, 2].map(async (i) => { const n = await sizeOf(ctx.db.query("audit")); await ctx.db.insert("audit", { by: String(n + i) }); return n; })); return null;`;

describe("a helper that is given a query", () => {
  let a: App;
  beforeAll(async () => void (a = await app("given-queries", HELPERS + mutations({ ...TURNS, ...BESIDE, each: EACH }), {})), 120_000);

  it("converts with the type it is given it by, and answers and writes the same", async () => {
    for (const name of Object.keys(TURNS)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(a.text).toContain("function bounded<T>(q: { take: (n: number) => T[] }, limit");
    expect(a.text).toContain("function sizeOf<T>(q: { collect(): T[] }): number {");
    expect(a.text).toContain("(q: { first: () => T | null; unique: () => T | null }, isOne");
    expect(holes(await compare(a, Object.keys(TURNS).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  });
  it("needs no check of what it reads: it is Ember's own", () => {
    expect(a.text).not.toMatch(/syncValue\(q\.\w+\([^()]*\)\)/);
  });
  it.each(Object.keys(BESIDE))("stays async where something goes on by turns with it: %s", (name) => {
    expect(isAsync(a, name)).toBe(true);
    const items = manual(a).filter((m) => m.startsWith(`mutation ${name} `));
    expect(items).toHaveLength(1);
    expect(items[0]).not.toContain("not a database helper");
  });
  it("is listed for review where each of a list reads what it writes", () => {
    expect(isAsync(a, "each")).toBe(false);
    expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => f.message)).toEqual([expect.stringMatching(/^each: .* reads `audit`, which .* also writes for each item/)]);
  });
  it("type-checks as converted", async () => {
    const b = await app("given-queries-types", HELPERS + mutations({ ...TURNS, each: EACH }), {}, true);
    const { diagnostics } = await verifyMigration(b.r.outDir, { compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
    expect(diagnostics).toEqual([]);
  }, 60_000);
});

const ONE = "export const one = mutation({ args: { id: v.id('docs') }, handler: async (ctx, { id }) => await sizeOf(ctx.db.query('audit')) });\n";
const SIZE = "async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }";
const OTHER: Record<string, [string, string?]> = {
  "a call gives it something else": ["export const two = mutation({ args: {}, handler: async () => await sizeOf({ collect: async () => [1] }) });"],
  "a call gives it what is not known": ["export const two = mutation({ args: {}, handler: async (ctx) => await sizeOf((ctx as any).db.query('audit')) });"],
  "a call gives it what has other members too": ["const lazy = { collect: async () => [1], more: 1 };\nexport const two = mutation({ args: {}, handler: async () => await sizeOf(lazy) });"],
  "it is given away as a value": ["export const sizes = { of: sizeOf };"],
  "it is given to a function": ["declare const each: (f: unknown) => void;\nexport const go = () => each(sizeOf);"],
  "it hands on the query": ["", "async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { const kept = [q]; return (await q.collect()).length + kept.length; }"],
  "it reads it in a function of its own": ["", "async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { const read = async () => await q.collect(); return (await read()).length; }"],
  "its type has more than a query": ["", "async function sizeOf<T>(q: { collect(): Promise<T[]>; size?: number }): Promise<number> { return (await q.collect()).length; }"],
  "its type says no Promise": ["", "async function sizeOf<T>(q: { collect(): T[] | Promise<T[]> }): Promise<number> { return (await q.collect()).length; }"],
  "the parameter has a default": ["", "async function sizeOf<T>(q: { collect(): Promise<T[]> } = { collect: async () => [] }): Promise<number> { return (await q.collect()).length; }"],
  "the parameter is written": ["", "async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { const n = (await q.collect()).length; q = { collect: async () => [] }; return n; }"],
};
describe("a helper that may be given something else than a query", () => {
  it.each(Object.keys(OTHER))("stays as it is: %s", async (name) => {
    const [more, size = SIZE] = OTHER[name]!;
    const a = await app(`given-other-${Object.keys(OTHER).indexOf(name)}`, `${HEAD}${size}\n${ONE}${more}\n`, {}, true);
    expect(isAsync(a, "one")).toBe(true);
    expect(manual(a).join("\n")).toMatch(/mutation one stays async because it (awaits|calls|returns) `sizeOf/);
    expect(a.r.outputs["b.ts"]).toContain("async function sizeOf");
  }, 60_000);
});
