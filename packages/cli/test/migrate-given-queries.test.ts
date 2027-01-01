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
const newest = (ctx: QueryCtx) => ctx.db.query("audit").order("desc");
function ofWho(ctx: QueryCtx, by: string) { const all = ctx.db.query("audit"); if (!by) return all; return all.withIndex("by_creation_time", (q) => q.gt("_creationTime", by.length - 1)).order("desc"); }
const anyOf = (ctx: QueryCtx, by: string) => (by === "new" ? newest(ctx) : ofWho(ctx, by));
async function branchOf<T>(q: { collect(): Promise<T[]>; first(): Promise<T | null> }, isOne: boolean) { let n = 0; if (isOne) n = (await q.first()) ? 1 : 0; else n = (await q.collect()).length; return n; }
async function overOf<T>(q: AsyncIterable<T>) { let n = 0; for await (const _ of q) n++; return n; }
const allOf = (ctx: QueryCtx) => ctx.db.query("audit");
const docsOf = (ctx: QueryCtx) => ctx.db.query("docs");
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
  inBranches: `${TWO}return [await branchOf(ctx.db.query("audit"), true), await branchOf(ctx.db.query("audit"), false)];`,
  otherTable: `const [n] = await Promise.all([docsIn(ctx.db.query("docs")), ctx.db.insert("audit", { by: "z" })]); return n;`,
};
/** Of a query that another function makes. */
const MADE: Record<string, string> = {
  made: `${TWO}return (await firstOr(newest(ctx), false, null))?.by;`,
  madeBy: `${TWO}return [await sizeOf(ofWho(ctx, "a")), await sizeOf(ofWho(ctx, ""))];`,
  madeFurther: `${TWO}return [(await firstOr(anyOf(ctx, "new"), false, null))?.by, (await firstOr(anyOf(ctx, "a"), false, null))?.by];`,
  madeAndBuilt: `${TWO}return await firstOr(allOf(ctx).order("desc"), false, null);`,
  madeNamed: `${TWO}const q = newest(ctx); return await sizeOf(q);`,
  madeOther: `const [n] = await Promise.all([docsIn(docsOf(ctx)), ctx.db.insert("audit", { by: "z" })]); return n;`,
};
/** One that is used once in each run: in a branch, made in a loop, by a second name, in the head of a `for … of`. */
Object.assign(MADE, {
  madeInBranch: `${TWO}const q = newest(ctx); if (id) return await sizeOf(q); return 0;`,
  madeEach: `${TWO}let n = 0; for (const _ of [1, 2]) { const q = newest(ctx); n += await sizeOf(q); } return n;`,
  madeTwoNames: `${TWO}const q = allOf(ctx); const r = q.order("desc"); return await sizeOf(r);`,
  madeListed: `${TWO}const q = allOf(ctx); let n = 0; for (const x of [await sizeOf(q)]) n += x; return n;`,
  madeGoneOver: `${TWO}return await overOf(newest(ctx));`,
});
/** One that may be used twice: Ember's query runs once, and a name that has `ctx.db.query("audit")` may be read again in Convex. */
const TWICE: Record<string, string> = {
  twice: `${TWO}const q = allOf(ctx); return [await sizeOf(q), await sizeOf(q)];`,
  twiceRead: `${TWO}const q = allOf(ctx); return [await sizeOf(q), (await q.collect()).length];`,
  twiceBuilt: `${TWO}const q = allOf(ctx); return [await sizeOf(q.order("desc")), await sizeOf(q.order("asc"))];`,
  twiceNamed: `${TWO}const q = allOf(ctx); const r = q; return [await sizeOf(r), await sizeOf(r)];`,
  twiceInLoop: `${TWO}const q = allOf(ctx); let n = 0; for (const _ of [1, 2]) n += await sizeOf(q); return n;`,
  twiceInFunction: `${TWO}const q = allOf(ctx); const count = async () => await sizeOf(q); return [await count(), await count()];`,
  twiceShared: `${TWO}const q = ctx.db.query("audit"); const own = () => q; return [await sizeOf(own()), await sizeOf(own())];`,
  twiceGivenOn: `${TWO}const seen = (_: unknown) => 1; const own = (f: (x: unknown) => number) => { const q = ctx.db.query("audit"); f(q); return q; }; return await sizeOf(own(seen));`,
  twiceSharedEither: `${TWO}const q = ctx.db.query("audit"); const own = (by: string) => (by ? q : ctx.db.query("audit")); return [await sizeOf(own("a")), await sizeOf(own("b"))];`,
};
/** The same by what the helper does. */
const TWICE_BY: Record<string, string> = {
  twiceByHelper: "const n = (await q.collect()).length; return n + (await q.collect()).length;",
  twiceByLoop: "let n = 0; while (n < 3) n += (await q.collect()).length; return n;",
  twiceByTry: "try { return (await q.collect()).length + Number(JSON.parse(\"x\")); } catch { return (await q.collect()).length; }",
  twiceByReturn: "return (await q.collect()).length + (await q.collect()).length;",
  twiceByIf: "let n = 0; if (n === 0) n += (await q.collect()).length; return n + (await q.collect()).length;",
};
/** What goes on by turns with it in Convex. */
const BESIDE: Record<string, string> = {
  written: `const [n] = await Promise.all([sizeOf(ctx.db.query("audit")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenByIndex: `const [n] = await Promise.all([sizeOf(ctx.db.query("audit").withIndex("by_creation_time")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenByName: `const q = ctx.db.query("audit"); const [n] = await Promise.all([sizeOf(q), ctx.db.insert("audit", { by: "z" })]); return n;`,
  counted: `const budget = { left: 5 }; const all = await Promise.all([bounded(ctx.db.query("audit"), 5, budget), bounded(ctx.db.query("docs"), 5, budget)]); return [all.length, budget.left];`,
  // (What a helper reads is what all of its calls give it.)
  writtenForAnother: `const [n] = await Promise.all([sizeOf(ctx.db.query("docs")), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenForMade: `const [n] = await Promise.all([sizeOf(newest(ctx)), ctx.db.insert("audit", { by: "z" })]); return n;`,
  writtenForMadeNamed: `const q = newest(ctx); const [n] = await Promise.all([sizeOf(q), ctx.db.insert("audit", { by: "z" })]); return n;`,
  late: `const p = sizeOf(ctx.db.query("audit")); await ctx.db.insert("audit", { by: "z" }); return await p;`,
};

/** Each of a list reads what it writes: for review, as with the query in its place. */
const EACH = `await Promise.all([1, 2].map(async (i) => { const n = await sizeOf(ctx.db.query("audit")); await ctx.db.insert("audit", { by: String(n + i) }); return n; })); return null;`;

const NAMED_EACH: Record<string, string> = {
  eachByName: `const q = ctx.db.query("audit"); await Promise.all([1, 2].map(async (i) => { const n = await sizeOf(q); await ctx.db.insert("audit", { by: String(n + i) }); return n; })); return null;`,
  eachNoHelper: `const q = ctx.db.query("audit"); await Promise.all([1, 2].map(async (i) => { const n = (await q.collect()).length; await ctx.db.insert("audit", { by: String(n + i) }); return n; })); return null;`,
  eachOver: `const q = ctx.db.query("audit"); await Promise.all([1, 2].map(async (i) => { let n = i; for await (const row of q) n += row.by.length; await ctx.db.insert("audit", { by: String(n) }); return n; })); return null;`,
};

describe("a helper that is given a query", () => {
  let a: App;
  beforeAll(async () => void (a = await app("given-queries", HELPERS + mutations({ ...TURNS, ...MADE, ...BESIDE, each: EACH, ...NAMED_EACH }), {})), 120_000);

  it("converts with the type it is given it by, and answers and writes the same", async () => {
    for (const name of Object.keys({ ...TURNS, ...MADE })) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(a.text).toContain("function bounded<T>(q: { take: (n: number) => T[] }, limit");
    expect(a.text).toContain("function sizeOf<T>(q: { collect(): T[] }): number {");
    expect(a.text).toContain("(q: { first: () => T | null; unique: () => T | null }, isOne");
    expect(holes(await compare(a, Object.keys({ ...TURNS, ...MADE }).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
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
    const names = ["each", ...Object.keys(NAMED_EACH)];
    for (const name of names) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => f.message)).toEqual(names.map((name) => expect.stringMatching(new RegExp(`^${name}: .* reads \`audit\`, which .* also writes for each item`))));
  });
  it("type-checks as converted", async () => {
    const b = await app("given-queries-types", HELPERS + mutations({ ...TURNS, ...MADE, each: EACH }), {}, true);
    const { diagnostics } = await verifyMigration(b.r.outDir, { compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
    expect(diagnostics).toEqual([]);
  }, 60_000);
});

describe("a query that another function makes, and that may be used twice", () => {
  let a: App;
  // (Each has a helper of its own: one call that does not fit leaves a helper as it is for all.)
  const OWN = Object.keys(TWICE).map((k) => `async function ${k}Of<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }\n`).join("");
  const by = OWN + Object.entries(TWICE_BY).map(([k, body]) => `async function ${k}Of<T>(q: { collect(): Promise<T[]> }): Promise<number> { ${body} }\n`).join("");
  const all = { ...Object.fromEntries(Object.entries(TWICE).map(([k, body]) => [k, body.replaceAll("sizeOf(", `${k}Of(`)])), ...Object.fromEntries(Object.keys(TWICE_BY).map((k) => [k, `${TWO}return await ${k}Of(allOf(ctx));`])) };
  const names = Object.keys(all);
  beforeAll(async () => void (a = await app("given-queries-twice", HELPERS + by + mutations({ ...all, once: `${TWO}return await docsIn(docsOf(ctx));` }))), 120_000);
  it.each(names)("stays async, with an item: %s", (name) => {
    expect(isAsync(a, name)).toBe(true);
    expect(manual(a).filter((m) => m.startsWith(`mutation ${name} `))).toHaveLength(1);
  });
  it("answers in Convex, and another beside them converts", async () => {
    const out = await compare(a, [...names, "once"].map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]);
    for (const name of names) expect(out[name]!.original[0]).toHaveProperty("value");
    expect(isAsync(a, "once")).toBe(false);
    expect(out.once!.converted).toEqual(out.once!.original);
  });
});

const ONE = "export const one = mutation({ args: { id: v.id('docs') }, handler: async (ctx, { id }) => await sizeOf(ctx.db.query('audit')) });\n";
const SIZE = "async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }";
const OTHER: Record<string, [string, string?]> = {
  "a call gives it something else": ["export const two = mutation({ args: {}, handler: async () => await sizeOf({ collect: async () => [1] }) });"],
  "a call gives it what another function makes, which awaits first": ["const newest = async (ctx: MutationCtx) => { const { subject } = (await ctx.auth.getUserIdentity())!; return [subject]; };\nexport const two = mutation({ args: {}, handler: async (ctx) => { const all = await newest(ctx); return await sizeOf({ collect: async () => all }); } });"],
  "a call gives it a query that another function makes, or something else": ["const newest = (ctx: MutationCtx, by: string) => (by ? ctx.db.query('audit') : { collect: async () => [1] });\nexport const two = mutation({ args: { by: v.string() }, handler: async (ctx, { by }) => await sizeOf<unknown>(newest(ctx, by)) });"],
  "a call gives it a query that another function makes, by a cast": ["const newest = (ctx: MutationCtx, by: string) => (by ? ctx.db.query('audit') : ({ collect: async () => [1] } as unknown as ReturnType<typeof ctx.db.query<'audit'>>));\nexport const two = mutation({ args: { by: v.string() }, handler: async (ctx, { by }) => await sizeOf(newest(ctx, by)) });"],
  "a call gives it a query that another function makes, or, by a cast, another time something else": ["const plain = (ctx: MutationCtx) => ctx.db.query('audit');\nconst other: any = { collect: async () => [1] };\nfunction newest(ctx: MutationCtx, by: string) { if (by) return ctx.db.query('audit'); return other as ReturnType<typeof plain>; }\nexport const two = mutation({ args: { by: v.string() }, handler: async (ctx, { by }) => await sizeOf(newest(ctx, by)) });"],
  "a call gives it a query that a function given to it makes": ["const by = (make: (ctx: MutationCtx) => ReturnType<typeof make2>) => async (ctx: MutationCtx) => await sizeOf(make(ctx));\nconst make2 = (ctx: MutationCtx) => ctx.db.query('audit');\nexport const two = mutation({ args: {}, handler: async (ctx) => await by(make2)(ctx) });"],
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

// A helper that goes over a query, and may leave it early.
const OVER = `${HEAD}import type { Doc, Id } from "./_generated/dataModel";
async function matching<T>(rows: AsyncIterable<T>, ok: (row: T) => boolean, want: number) {
  const found: T[] = [];
  for await (const row of rows) { if (ok(row)) found.push(row); if (found.length >= want) return { rows: found, capped: true }; }
  return { rows: found, capped: false };
}
async function total(rows: AsyncIterable<Doc<"audit"> | Doc<"docs">>, sum: { n: number }): Promise<number> { for await (const { _creationTime: at } of rows) { if (at < 0) break; sum.n += 1; } return sum.n; }
async function docsIn(rows: AsyncIterable<Doc<"docs">>) { let n = 0; for await (const row of rows) n += row.body.length; return n; }
async function save(ctx: MutationCtx, rows: AsyncIterable<{ body: string }>) { for await (const { body } of rows) await ctx.db.insert("audit", { by: body }); }
`;
const GOES: Record<string, string> = {
  some: `${TWO}const { rows, capped } = await matching(ctx.db.query("audit").order("desc"), (row) => row.by !== "z", 1); return [rows.map((x) => x.by), capped];`,
  every: `${TWO}const { rows, capped } = await matching(ctx.db.query("audit").withIndex("by_creation_time"), (row) => row.by !== "a", 5); return [rows.map((x) => x.by), capped];`,
  summed: `${TWO}const sum = { n: 0 }; const n = await total(ctx.db.query("audit"), sum); return [n, sum.n];`,
  either: `${TWO}const sum = { n: 0 }; return await total(id ? ctx.db.query("audit") : ctx.db.query("docs"), sum);`,
  saved: `await save(ctx, ctx.db.query("docs")); return null;`,
  overBeside: `const [n] = await Promise.all([docsIn(ctx.db.query("docs")), ctx.db.insert("audit", { by: "z" })]); return n;`,
};
const OVER_BESIDE: Record<string, string> = {
  overWritten: `const [r] = await Promise.all([matching(ctx.db.query("audit"), () => true, 5), ctx.db.insert("audit", { by: "z" })]); return r.rows.length;`,
  overWrittenByName: `const q = ctx.db.query("audit"); const [r] = await Promise.all([matching(q, () => true, 5), ctx.db.insert("audit", { by: "z" })]); return r.rows.length;`,
  overCounted: `const sum = { n: 0 }; const all = await Promise.all([total(ctx.db.query("audit"), sum), total(ctx.db.query("docs"), sum)]); return all;`,
  overSaved: `await Promise.all([save(ctx, ctx.db.query("docs")), matching(ctx.db.query("audit"), () => true, 5)]); return null;`,
};
describe("a helper that goes over a query", () => {
  let a: App;
  beforeAll(async () => void (a = await app("given-over", OVER + mutations({ ...GOES, ...OVER_BESIDE }), {})), 120_000);

  it("converts, with the item of a `for await` in place, and answers and writes the same", async () => {
    for (const name of Object.keys(GOES)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(a.text).toContain("function matching<T>(rows: { collect(): T[] }, ok");
    expect(a.text).toContain('function total(rows: { collect(): (Doc<"audit"> | Doc<"docs">)[] }, sum');
    expect(a.text).toContain("for (const row of rows.collect()) { if (ok(row))");
    expect(a.r.findings.filter((f) => f.code === "for-await")).toHaveLength(4);
    expect(holes(await compare(a, Object.keys(GOES).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  });
  it.each(Object.keys(OVER_BESIDE))("stays async where something goes on by turns with it: %s", (name) => {
    expect(isAsync(a, name)).toBe(true);
    expect(manual(a).filter((m) => m.startsWith(`mutation ${name} `))).toEqual([expect.stringMatching(/one step at each `await`/)]);
  });
  it("type-checks as converted", async () => {
    const b = await app("given-over-types", OVER + mutations(GOES), {}, true);
    const { diagnostics } = await verifyMigration(b.r.outDir, { compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
    expect(diagnostics).toEqual([]);
  }, 60_000);
});

const DOCS = "async function docsIn(rows: AsyncIterable<{ body: string }>) { let n = 0; for await (const row of rows) n += row.body.length; return n; }";
const OVER_OTHER: Record<string, [string, string?]> = {
  "a call gives it a generator of what stays async": ["async function* own() { yield await fetch('x').then((r) => ({ body: r.url })); }\nexport const two = mutation({ args: {}, handler: async () => await docsIn(own()) });"],
  "a call gives it what is not known": ["export const two = mutation({ args: {}, handler: async (ctx) => await docsIn((ctx as any).db.query('docs')) });"],
  "it is given away as a value": ["export const sizes = { of: docsIn };"],
  "it goes over it twice": ["", `${DOCS.slice(0, -" return n; }".length)} for await (const row of rows) n += row.body.length; return n; }`],
  "it takes its iterator": ["", "async function docsIn(rows: AsyncIterable<{ body: string }>) { const it = rows[Symbol.asyncIterator](); return (await it.next()).value?.body.length ?? 0; }"],
};
describe("a helper that may go over something else than a query", () => {
  it.each(Object.keys(OVER_OTHER))("stays as it is: %s", async (name) => {
    const [more, docs = DOCS] = OVER_OTHER[name]!;
    const a = await app(`given-over-${Object.keys(OVER_OTHER).indexOf(name)}`, `${HEAD}${docs}\nexport const one = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await docsIn(ctx.db.query("docs")) });\n${more}\n`, {}, true);
    expect(isAsync(a, "one")).toBe(true);
    expect(a.r.outputs["b.ts"]).toContain("async function docsIn(rows: AsyncIterable");
  }, 60_000);
});

const LIB = `export async function sizeOf<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }
export async function count(rows: AsyncIterable<unknown>, sum: { n: number }) { for await (const row of rows) { void row; sum.n += 1; } }
`;
const MORE = `import * as lib from "./lib";
import { count, sizeOf as size } from "./lib";
${HEAD}async function both<T, U>(q: { collect(): Promise<T[]> }, r: { collect(): Promise<U[]> }) { const [a, b] = await Promise.all([q.collect(), r.collect()]); return [a.length, b.length]; }
async function each<T>(q: { collect(): Promise<T[]> }, f: (x: T) => Promise<unknown>) { let n = 0; for (const x of await q.collect()) { await f(x); n += 1; } return n; }
async function eachOver<T>(q: AsyncIterable<T>, f: (x: T) => Promise<unknown>) { let n = 0; for await (const x of q) { await f(x); n += 1; } return n; }
async function late<T>(ctx: MutationCtx, q: { collect(): Promise<T[]> }) { const p = q.collect(); await ctx.db.insert("audit", { by: "s" }); return (await p).length; }
async function* docs(ctx: QueryCtx) { for (const d of await ctx.db.query("docs").collect()) yield d; }
async function bodies(rows: AsyncIterable<{ body: string }>) { const out: string[] = []; for await (const r of rows) out.push(r.body); return out; }
`;
const MIXED: Record<string, string> = {
  inAFile: `${TWO}const sum = { n: 0 }; await count(ctx.db.query("audit"), sum); return [await size(ctx.db.query("audit")), await lib.sizeOf(ctx.db.query("docs")), sum.n];`,
  two: `${TWO}return await both(ctx.db.query("audit"), ctx.db.query("docs"));`,
  calls: `return await each(ctx.db.query("docs"), async (d) => { await ctx.db.insert("audit", { by: d.body }); });`,
  callsOver: `return await eachOver(ctx.db.query("docs"), async (d) => { await ctx.db.insert("audit", { by: d.body }); });`,
};
const STAY: Record<string, string> = {
  startedFirst: `return await late(ctx, ctx.db.query("audit"));`,
  orGenerator: "return await bodies(docs(ctx));",
  orQuery: `return await bodies(ctx.db.query("docs"));`,
  waitsInCallback: `return await each(ctx.db.query("docs"), async () => await fetch("x"));`,
  waitsInCallbackOver: `return await eachOver(ctx.db.query("docs"), async () => await fetch("x"));`,
};
describe("a helper that is given a query, in another file, or with a function to call", () => {
  let a: App;
  beforeAll(async () => void (a = await app("given-more", MORE + mutations({ ...MIXED, ...STAY }), { "lib.ts": LIB })), 120_000);

  it("converts, and answers and writes the same", async () => {
    for (const name of Object.keys(MIXED)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(a.r.outputs["lib.ts"]).toContain("export function count(rows: { collect(): unknown[] }, sum");
    expect(holes(await compare(a, Object.keys(MIXED).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  });
  it("edits the type of the copy that is synchronous, and leaves that of the original", () => {
    expect(a.text).toContain("async function each<T>(q: { collect(): Promise<T[]> }, f: (x: T) => Promise<unknown>)");
    expect(a.text).toContain("function eachSync<T>(q: { collect(): T[] }, f: (x: T) => unknown)");
    expect(a.text).toContain("async function eachOver<T>(q: AsyncIterable<T>, f: (x: T) => Promise<unknown>)");
    expect(a.text).toContain("function eachOverSync<T>(q: { collect(): T[] }, f: (x: T) => unknown)");
  });
  it.each(Object.keys(STAY))("stays async: %s", (name) => expect(isAsync(a, name)).toBe(true));
});

// A helper that waits for something before it reads: beside a write it sees that in Convex, by whatever name it is given the query.
const LATER = `${HEAD}import type { Doc, Id } from "./_generated/dataModel";
async function check(ctx: QueryCtx, id: Id<"docs">, q: { first(): Promise<Doc<"audit"> | null> }) { await ctx.db.get(id); if (await q.first()) throw new Error("denied"); return 1; }
async function checkOver(ctx: QueryCtx, id: Id<"docs">, rows: AsyncIterable<{ by: string }>) { await ctx.db.get(id); for await (const row of rows) throw new Error(row.by); return 1; }
`;
const beside = (first: string, more = "") => `${more}await Promise.all([${first}, ctx.db.insert("audit", { by: "z" })]); return "ok";`;
const Q = 'const q = ctx.db.query("audit"); ';
const BY_NAME: Record<string, string> = {
  "in place": beside('check(ctx, id, ctx.db.query("audit"))'),
  "by a const": beside("check(ctx, id, q)", Q),
  "by a const, further built": beside('check(ctx, id, q.order("desc"))', Q),
  "by a const of a const": beside("check(ctx, id, r)", `${Q}const r = q; `),
  "by a const of one of two": beside("check(ctx, id, r)", `${Q}const p = ctx.db.query("audit").order("desc"); const r = id ? p : q; `),
  "by a let": beside("check(ctx, id, q)", 'let q = ctx.db.query("audit").order("desc"); if (!id) q = ctx.db.query("audit").order("asc"); '),
  "by one of two names": beside("check(ctx, id, id ? q : r)", `${Q}const r = ctx.db.query("audit"); `),
  "one of two in place": beside('check(ctx, id, id ? ctx.db.query("audit") : ctx.db.query("audit").order("desc"))'),
  "in a closure": beside("run()", `${Q}const run = async () => await check(ctx, id, q); `),
  "in a try": `${Q}try { await Promise.all([check(ctx, id, q), ctx.db.insert("audit", { by: "z" })]); } catch { return "caught"; } return "ok";`,
  "to go over, in place": beside('checkOver(ctx, id, ctx.db.query("audit"))'),
  "to go over, by a const": beside("checkOver(ctx, id, q)", Q),
  "to go over, by a let": beside("checkOver(ctx, id, q)", 'let q = ctx.db.query("audit").order("desc"); if (!id) q = ctx.db.query("audit").order("asc"); '),
  // Without a helper.
  "gone over in a closure": beside("run()", `${Q}const run = async () => { await ctx.db.get(id); for await (const row of q) throw new Error(row.by); }; `),
  "read in a closure, by a const of a const": beside("run()", `${Q}const r = q; const run = async () => { await ctx.db.get(id); if (await r.first()) throw new Error("denied"); }; `),
  "read in a closure, by a const of one of two": beside("run()", `${Q}const p = ctx.db.query("audit").order("desc"); const r = id ? p : q; const run = async () => { await ctx.db.get(id); if (await r.first()) throw new Error("denied"); }; `),
};
describe("a query that has a name, read beside a write", () => {
  it.each(Object.keys(BY_NAME))("stays async: %s", async (name) => {
    const a = await app(`given-name-${Object.keys(BY_NAME).indexOf(name)}`, `${LATER}${mutations({ m: BY_NAME[name]! })}`, {}, true);
    expect(isAsync(a, "m")).toBe(true);
    expect(manual(a).filter((m) => m.startsWith("mutation m "))).toEqual([expect.stringMatching(/one step at each `await`/)]);
  }, 60_000);
  it("converts where the other writes another table, and answers and writes the same", async () => {
    const all = Object.fromEntries(Object.values(BY_NAME).map((body, i) => [`m${i}`, body.replaceAll('query("audit")', 'query("docs")').replaceAll("Error(row.by)", "Error(row.body)")]));
    const text = LATER.replace('query("audit")', 'query("docs")').replace('Doc<"audit">', 'Doc<"docs">').replace("{ by: string }", "{ body: string }").replace("Error(row.by)", "Error(row.body)");
    const a = await app("given-name-other", text + mutations(all), {});
    for (const name of Object.keys(all)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(holes(await compare(a, Object.keys(all).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  }, 120_000);
});

// Where the type of the function, or of what it is given, is written elsewhere: the codemod only writes that of the parameter.
const SAYS = "async (q: { collect(): Promise<Doc<'audit'>[]> }) => (await q.collect()).length";
const FN = "(q: { collect(): Promise<Doc<'audit'>[]> }) => Promise<number>";
const TYPED: Record<string, [string, string?]> = {
  "by its const": [`const size: ${FN} = ${SAYS};`],
  "by an alias": [`type Size = ${FN};\nconst size: Size = ${SAYS};`],
  "by a cast": [`type Size = ${FN};\nconst size = (${SAYS}) as Size;`],
  "by satisfies": [`type Size = ${FN};\nconst size = (${SAYS}) satisfies Size;`],
  "by its object": [`type Sizes = { of: ${FN} };\nconst sizes: Sizes = { of: ${SAYS} };`, "sizes.of(ctx.db.query('audit'))"],
  "by its object, a method": [`interface Sizes { of(q: { collect(): Promise<Doc<'audit'>[]> }): Promise<number> }\nconst sizes: Sizes = { async of(q: { collect(): Promise<Doc<'audit'>[]> }) { return (await q.collect()).length; } };`, "sizes.of(ctx.db.query('audit'))"],
  "by what its object satisfies": [`type Sizes = { of: ${FN} };\nconst sizes = { of: ${SAYS} } satisfies Sizes;`, "sizes.of(ctx.db.query('audit'))"],
  "by what its class implements": [`interface Sizes { of: ${FN} }\nclass Own implements Sizes { of = ${SAYS}; }\nconst sizes = new Own();`, "sizes.of(ctx.db.query('audit'))"],
  "by another name of it": [`const own = ${SAYS};\nconst size: ${FN} = own;`],
  "by a cast of the query": [`const size = ${SAYS};`, "size(ctx.db.query('audit') as { collect(): Promise<Doc<'audit'>[]> })"],
  "by a cast of one of two": [`type Rows = { collect(): Promise<Doc<'audit'>[]> };\nconst size = ${SAYS};`, "size(id ? (ctx.db.query('audit') as Rows) : ctx.db.query('audit'))"],
  "by what the query satisfies": ["async function size(rows: AsyncIterable<{ by: string }>) { let n = 0; for await (const row of rows) n += row.by.length; return n; }", "size(ctx.db.query('audit') satisfies AsyncIterable<{ by: string }>)"],
  "by the type of its const": [`const size = ${SAYS};`, "(async () => { const q: { collect(): Promise<Doc<'audit'>[]> } = ctx.db.query('audit'); return await size(q); })()"],
};
describe("a helper of which the type is written elsewhere too", () => {
  it.each(Object.keys(TYPED))("stays as it is, with an item: %s", async (name) => {
    const [text, call = "size(ctx.db.query('audit'))"] = TYPED[name]!;
    const a = await app(`given-typed-${Object.keys(TYPED).indexOf(name)}`, `${HEAD}import type { Doc } from "./_generated/dataModel";\n${text}\nexport const one = mutation({ args: { id: v.id('docs') }, handler: async (ctx, { id }) => { void id; return await ${call}; } });\n`, {}, true);
    expect(isAsync(a, "one")).toBe(true);
    expect(manual(a).filter((m) => m.startsWith("mutation one "))).toHaveLength(1);
  }, 60_000);
});

// The tests of the app are left as they are: one that gives the helper something else would break.
const TESTED = `import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import * as lib from "./lib";
import { size as own } from "./lib";
const modules = import.meta.glob("./**/*.ts");
`;
const IN_TESTS: Record<string, string> = {
  "something else": 'test("x", async () => { expect(await own({ collect: async () => [1] })).toBe(1); });',
  "something else, by its module": 'test("x", async () => { await lib.size({ collect: async () => [1] }); });',
  "what is not known": 'test("x", async () => { await own(rows()); });',
  "nothing, and hands it on": 'test.each([own])("x", () => {});',
  "nothing, and hands its module on": 'test("x", () => { expect(Object.keys(lib)).toEqual(["size"]); });',
  "nothing, and loads its module": 'test("x", async () => { const { size } = await import("./lib"); await size({ collect: async () => [1] }); });',
};
describe("a helper that tests use too", () => {
  const LIBS = { "lib.ts": "export async function size<T>(q: { collect(): Promise<T[]> }): Promise<number> { return (await q.collect()).length; }\n" };
  const B = `import { size } from "./lib";\n${HEAD}export const one = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => await size(ctx.db.query("audit")) });\n`;
  it.each(Object.keys(IN_TESTS))("stays as it is where a test gives it %s", async (name) => {
    const a = await app(`given-tests-${Object.keys(IN_TESTS).indexOf(name)}`, B, { ...LIBS, "lib.test.ts": `${TESTED}${IN_TESTS[name]}\n` }, true);
    expect(isAsync(a, "one")).toBe(true);
    expect(manual(a)).toEqual([expect.stringMatching(/^mutation one stays async because it (awaits|calls|returns) `size/)]);
  }, 60_000);
  it("converts where each test gives it a query, and says that who else calls it does not wait", async () => {
    const a = await app("given-tests-query", B, { ...LIBS, "lib.test.ts": `${TESTED}test("x", async () => { await convexTest(modules).run(async (ctx) => { const sizes = { size: 1, own: 2 }; expect(sizes.size).toBe(1); await own(ctx.db.query("docs")); return await lib.size(ctx.db.query("audit").order("desc")); }); });\n` }, true);
    expect(isAsync(a, "one")).toBe(false);
    expect(a.r.findings.filter((f) => f.code === "sync-helper").map((f) => [f.severity, f.message])).toEqual([["info", expect.stringMatching(/^size became synchronous \(every call gives it a query\): every caller in the functions folder awaited it; a caller elsewhere/)]]);
  }, 60_000);
});
