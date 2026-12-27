// What an element changes after its first step, in what is there once the failure is caught: in Convex the ones still running had not
// changed it yet. And writes of several tables in one list, of which only some have a trigger: only those wait for each other there.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

type App = Awaited<ReturnType<typeof app>>;
const isAsync = (a: App, name: string) => a.r.outputs["b.ts"]!.split(`export const ${name} =`)[1]!.slice(0, 200).includes("async (ctx");
const said = (a: App, name: string) => a.r.findings.filter((f) => f.message.includes(` ${name} `) || f.message.startsWith(`${name}:`)).map((f) => f.message).join("\n");

const HELPERS = `${HEAD}import type { Id } from "./_generated/dataModel";
interface Sum { n: number; seen: Set<string>; list: number[] }
const none = (): Sum => ({ n: 0, seen: new Set(), list: [] });
const twice = (n: number) => n * 2;
function putIn(s: Sum, n: number) { s.n = n; }
function putLast(all: number[], n: number) { all.push(n); }
const same = (s: Sum) => s;
function bump(s: Sum) { s.n += 1; }
async function guard(ctx: MutationCtx, id: Id<"docs">) { const doc = await ctx.db.get(id); if (doc) throw new Error("no"); }
async function count(ctx: MutationCtx, sum: Sum) { const all = await ctx.db.query("audit").collect(); await ctx.db.insert("audit", { by: String(all.length) }); sum.n += 1; }
async function deep(ctx: MutationCtx, sum: Sum) { const all = await ctx.db.query("audit").collect(); await ctx.db.insert("audit", { by: String(all.length) }); bump(sum); }
async function soon(ctx: MutationCtx, sum: Sum) { sum.n += 1; await ctx.db.insert("audit", { by: "soon" }); }
async function soonDeep(ctx: MutationCtx, sum: Sum) { bump(sum); sum.seen.add("a"); await ctx.db.insert("audit", { by: "soon" }); }
async function alias(ctx: MutationCtx, sum: Sum) { const mine = same(sum); await ctx.db.insert("audit", { by: "a" }); await ctx.db.insert("audit", { by: "b" }); mine.n += 1; }
async function boxIt(ctx: MutationCtx, sum: Sum) { const box = { sum }; await ctx.db.insert("audit", { by: "a" }); await ctx.db.insert("audit", { by: "b" }); box.sum.n += 1; }
async function looped(ctx: MutationCtx, sum: Sum) { for (const by of ["a", "b", "c"]) { sum.n += 1; await ctx.db.insert("audit", { by }); } }
class Tally { static n = 0; n = 0; async add(ctx: MutationCtx) { await ctx.db.insert("audit", { by: "a" }); await ctx.db.insert("audit", { by: "b" }); this.n += 1; } }
`;
const LATE: Record<string, string> = {
  inHelper: "const sum = none(); try { await Promise.all([guard(ctx, id), count(ctx, sum)]); } catch {} return sum.n;",
  byPattern: "const { sum } = { sum: none() }; try { await Promise.all([guard(ctx, id), count(ctx, sum)]); } catch {} return sum.n;",
  oneFurther: "const sum = none(); try { await Promise.all([guard(ctx, id), deep(ctx, sum)]); } catch {} return sum.n;",
  inMap: "const sum = none(); try { await Promise.all([1, 0].map((i) => (i ? guard(ctx, id) : count(ctx, sum)))); } catch {} return sum.n;",
  byAnotherName: "const sum = none(); try { await Promise.all([guard(ctx, id), alias(ctx, sum)]); } catch {} return sum.n;",
  byAnotherNameThere: "const sum = none(); try { await Promise.all([1, 0].map(async (i) => { const mine = same(sum); await ctx.db.insert('audit', { by: 'a' }); if (i) throw new Error('no'); await ctx.db.insert('audit', { by: 'b' }); mine.n += 1; })); } catch {} return sum.n;",
  inAnObject: "const sum = none(); try { await Promise.all([guard(ctx, id), boxIt(ctx, sum)]); } catch {} return sum.n;",
  ofAnElement: "const sums = [none(), none()]; try { await Promise.all(sums.map(async (s, i) => { await ctx.db.insert('audit', { by: 'a' }); if (!i) throw new Error('no'); await ctx.db.insert('audit', { by: 'b' }); s.n += 1; })); } catch {} return sums.map((s) => s.n);",
  ofAnElementInHelper: "const sums = [none(), none()]; try { await Promise.all(sums.map((s, i) => (i ? count(ctx, s) : guard(ctx, id)))); } catch {} return sums.map((s) => s.n);",
  inMethod: "const t = new Tally(); try { await Promise.all([guard(ctx, id), t.add(ctx)]); } catch {} return t.n;",
  inLoop: "const sum = none(); try { await Promise.all([guard(ctx, id), looped(ctx, sum)]); } catch {} return sum.n;",
  inLoopOfAFunction: "let n = 0; try { await Promise.all([guard(ctx, id), (async () => { for (const by of ['a', 'b', 'c']) { n += 1; await ctx.db.insert('audit', { by }); } })()]); } catch {} return n;",
};
const SOON: Record<string, string> = {
  first: "const sum = none(); try { await Promise.all([guard(ctx, id), soon(ctx, sum)]); } catch {} return sum.n;",
  firstInHelper: "const sum = none(); try { await Promise.all([guard(ctx, id), soonDeep(ctx, sum)]); } catch {} return sum.n;",
  firstOfAnElement: "const sums = [none(), none()]; try { await Promise.all(sums.map(async (s, i) => { s.n += 1; await ctx.db.insert('audit', { by: 'a' }); if (!i) throw new Error('no'); })); } catch {} return sums.map((s) => s.n);",
};
// The change is made once what is waited for in it is there, wherever its name stands.
const WAIT = '(await ctx.db.insert("audit", { by: "x" })).length';
const WAITS: Record<string, string> = {
  added: `sum.n += ${WAIT};`,
  put: `sum.n = ${WAIT};`,
  pushed: `sum.list.push(${WAIT});`,
  pushedByFunction: `sum.list.push(twice(${WAIT}));`,
  putByFunction: `putIn(sum, ${WAIT});`,
  inBranch: `sum.n > 5 ? 0 : (sum.n = ${WAIT});`,
  byKey: `sum.list[${WAIT}] = 1;`,
};
const ONCE: Record<string, string> = {
  addedFirst: 'sum.n += 1; await ctx.db.insert("audit", { by: "x" });',
  putFirst: 'putIn(sum, 1); await ctx.db.insert("audit", { by: "x" });',
  pushedFirst: 'sum.list.push(twice(2)); await ctx.db.insert("audit", { by: "x" });',
  addedBeside: 'void [sum.n += 1, await ctx.db.insert("audit", { by: "x" })];',
};
const byHelper = (all: Record<string, string>) => Object.entries(all).map(([k, body]) => `async function ${k}By(ctx: MutationCtx, sum: Sum) { ${body} }
export const ${k} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const sum = none(); try { await Promise.all([guard(ctx, id), ${k}By(ctx, sum)]); } catch {} return sum.n + sum.list.length; } });\n`).join("");
/** The same of what the function has by its own name, and of an element of the list. */
const OWN_NAME: Record<string, string> = {
  counted: `let n = 0; try { await Promise.all([1, 0].map(async (i) => { if (i) throw new Error("no"); n += ${WAIT}; })); } catch {} return n;`,
  countedByPattern: `let n = 0; try { await Promise.all([1, 0].map(async (i) => { if (i) throw new Error("no"); [n] = [${WAIT}]; })); } catch {} return n;`,
  listed: `const ids: number[] = []; try { await Promise.all([1, 0].map(async (i) => { if (i) throw new Error("no"); ids.push(${WAIT}); })); } catch {} return ids.length;`,
  listedByFunction: `const ids: number[] = []; try { await Promise.all([1, 0].map(async (i) => { if (i) throw new Error("no"); putLast(ids, ${WAIT}); })); } catch {} return ids.length;`,
  ofItsElement: `const sums = [none(), none()]; try { await Promise.all(sums.map(async (s, i) => { if (!i) throw new Error("no"); s.n = ${WAIT}; })); } catch {} return sums.map((s) => s.n);`,
};
/** Read before the wait and written after it: the second one has what the first had not written yet, caught or not. */
const READ_BEFORE: Record<string, string> = {
  readBefore: `const sum = none(); await Promise.all([1, 0].map(async () => { sum.n += ${WAIT}; })); return sum.n > 40;`,
  readBeforeByName: `let n = 0; await Promise.all([1, 0].map(async () => { n += ${WAIT}; })); return n > 40;`,
  readBeforeInHelper: "const sum = none(); await Promise.all([addedBy(ctx, sum), addedBy(ctx, sum)]); return sum.n > 40;",
};
const GIVEN = `async function go(ctx: MutationCtx, id: Id<"docs">, sum: Sum) { try { await Promise.all([guard(ctx, id), count(ctx, sum)]); } catch {} }
export const given = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const sum = none(); await go(ctx, id, sum); return sum.n; } });
async function all(ctx: MutationCtx, id: Id<"docs">, sum: Sum) { await Promise.all([guard(ctx, id), count(ctx, sum)]); }
export const givenBelow = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const sum = none(); try { await all(ctx, id, sum); } catch {} return sum.n; } });
${byHelper(WAITS)}${byHelper(ONCE)}interface Run { started: boolean }
const newRun = (): Run => ({ started: false });
async function start(db: MutationCtx["db"], run: Run, by: string) { await db.query("docs").collect(); await db.insert("audit", { by }); if (run.started) return; run.started = true; await db.insert("audit", { by: "started" }); }
export const runObject = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const run = newRun(); try { await Promise.all([guard(ctx, id), start(ctx.db, run, "one")]); } catch {} return run.started; } });
`;
const mutations = (all: Record<string, string>, by = "mutation") => Object.entries(all).map(([k, body]) => `export const ${k} = ${by}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`).join("");

const FROM_GIVEN = ["given", "givenBelow", "runObject"];

describe("what an element changes once it has waited, where its failure is caught", () => {
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("late", HELPERS + mutations({ ...LATE, ...SOON, ...OWN_NAME, ...READ_BEFORE }) + GIVEN, {});
    out = await compare(a, Object.keys({ ...SOON, ...ONCE }).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]);
  }, 120_000);

  it.each([...Object.keys({ ...LATE, ...WAITS, ...OWN_NAME }), ...FROM_GIVEN])("stays async: %s", (name) => {
    expect(said(a, name)).toMatch(/an element changes (what )?`.*which the ones still running in Convex had not changed yet when the failure was caught/);
    expect(isAsync(a, name)).toBe(true);
  });
  it.each(Object.keys(READ_BEFORE))("stays async where it is read before the wait and written after it: %s", (name) => {
    expect(isAsync(a, name)).toBe(true);
  });
  it.each(Object.keys({ ...SOON, ...ONCE }))("converts where it is changed before the first step: %s", (name) => {
    expect(said(a, name)).not.toMatch(/an element changes/);
    expect(isAsync(a, name)).toBe(false);
  });
  it("answers and writes the same where it converts, as they were written and converted", () => {
    expect(holes(out)).toEqual({});
  });
});

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
const row = { body: v.string() };
export default defineSchema({ docs: defineTable(row), notes: defineTable(row), loose: defineTable(row), plain: defineTable(row), audit: defineTable({ by: v.string() }) });
`;
const TRIGGERS = `${HEAD}import type { DataModel, Id } from "./_generated/dataModel";
const triggers = new Triggers<DataModel, MutationCtx>();
const says = async (ctx: MutationCtx, of: "docs" | "notes") => { const all = await ctx.db.query(of).collect(); await ctx.db.insert("audit", { by: all.map((x) => x.body).join() }); };
triggers.register("docs", async (ctx) => { await says(ctx, "notes"); });
triggers.register("loose", async (ctx) => { await says(ctx, "docs"); });
const own = customMutation(mutation, customCtx(triggers.wrapDB));
async function touch(ctx: MutationCtx, x: Id<"docs" | "notes">) { await ctx.db.patch(x, { body: "new" }); }
`;
const NOTE = 'const note = await ctx.db.insert("notes", { body: "old" }); ';
const BOTH = `${NOTE}const ids: Array<Id<"docs" | "notes">> = [id, note]; `;
const MIXED: Record<string, string> = {
  patched: `${BOTH}await Promise.all(ids.map((x) => ctx.db.patch(x, { body: "new" }))); return null;`,
  eitherId: `${NOTE}const ids: Array<Id<"docs"> | Id<"notes">> = [id, note]; await Promise.all(ids.map((x) => ctx.db.patch(x, { body: "new" }))); return null;`,
  inserted: `${NOTE}const ks = ["docs", "notes"] as const; await Promise.all(ks.map((k) => ctx.db.insert(k, { body: "new" }))); return null;`,
  deleted: `${BOTH}await Promise.all(ids.map((x) => ctx.db.delete(x))); return null;`,
  inCallback: `${BOTH}await Promise.all(ids.map(async (x) => { await ctx.db.patch(x, { body: "new" }); })); return null;`,
  inTouch: `${BOTH}await Promise.all(ids.map((x) => touch(ctx, x))); return null;`,
  fromConst: `${BOTH}const all = ids.map((x) => ctx.db.patch(x, { body: "new" })); await Promise.all(all); return null;`,
};
/** Ids of which nothing says the tables. */
const UNSAID = { unsaid: `${NOTE}const ids: any[] = [id, note]; await Promise.all(ids.map((x) => ctx.db.patch(x, { body: "new" }))); return null;` };
const ALIKE: Record<string, string> = {
  oneQuery: `const table: string = "docs"; const rows = await ctx.db.query(table as any).collect(); await Promise.all(rows.map((r) => ctx.db.patch(table as any, r._id, { body: "new" }))); return null;`,
  allHave: `const l = await ctx.db.insert("loose", { body: "old" }); const ids: Array<Id<"docs" | "loose">> = [id, l]; await Promise.all(ids.map((x) => ctx.db.patch(x, { body: "new" }))); return null;`,
  noneHas: `${NOTE}const p = await ctx.db.insert("plain", { body: "old" }); const ids: Array<Id<"plain" | "notes">> = [p, note]; await Promise.all(ids.map((x) => ctx.db.patch(x, { body: "new" }))); return null;`,
  oneTable: `await Promise.all([id].map((x) => ctx.db.patch(x, { body: "new" }))); return null;`,
};
const OTHER = (s: string) => s.replace('register("docs"', 'register("notes"').replace('says(ctx, "notes")', 'says(ctx, "docs")').replace(/triggers\.register\("loose".*\n/, "");

describe("a list of writes of several tables, of which some have a trigger", () => {
  let a: App;
  let b: App;
  const out: Record<string, { have: object; want: object }> = {};
  beforeAll(async () => {
    a = await app("turns", TRIGGERS + mutations({ ...MIXED, ...UNSAID, ...ALIKE }, "own"), { "schema.ts": SCHEMA });
    b = await app("turns-other", OTHER(TRIGGERS) + mutations(MIXED, "own"), { "schema.ts": SCHEMA }, true);
    for (const fn of Object.keys(ALIKE)) {
      await a.t.run((ctx) => ["notes", "loose", "plain"].forEach((t) => ctx.db.query(t).collect().forEach((r) => ctx.db.delete(r._id))));
      // (`compare` reads back two of the tables, and the ids are others in each run.)
      const { wrote } = (await compare(a, [{ fn, kind: "mutation" }], ["ana"]))[fn]!;
      out[fn] = { have: [wrote?.have.docs, wrote?.have.audit], want: [wrote?.want.docs, wrote?.want.audit] };
    }
  }, 120_000);

  it.each(Object.keys(MIXED))("stays async: %s", (name) => {
    for (const [x, others] of [[a, "notes"], [b, "docs"]] as const) {
      expect(said(x, name) + x.r.findings.map((f) => f.message).join("\n")).toContain(`, and a trigger of one of them reads or changes \`${others}\`, which has none: in Convex only the writes that have a trigger wait for each other`);
      expect(isAsync(x, name)).toBe(true);
    }
  });
  it("stays async where nothing says which tables they are of", () => {
    expect(a.r.findings.map((f) => f.message).join("\n")).toContain("a trigger of one of them reads or changes what may be another, which has none");
    expect(isAsync(a, "unsaid")).toBe(true);
  });
  it.each(Object.keys(ALIKE))("converts where all of them have one, none has, or they are of one table: %s", (name) => {
    expect(isAsync(a, name)).toBe(false);
    expect(out[name]!.have).toEqual(out[name]!.want);
  });
});

// `keyOf(x.by)` makes what an element gives before there is a Promise: it cannot fail, where what it is given is what its type says.
const KEYS = `${HEAD}const keyOf = (by: string) => by.trim();
async function save(ctx: MutationCtx, by: string) { await ctx.db.insert("audit", { by }); if (by === "a") throw new Error("no"); await ctx.db.insert("audit", { by }); }
`;
// (What a function of Convex leaves running may write or not once it ends: this one reads for as long as that takes.)
const saves = (list: string, given: string) => `const list = ${list}; try { await Promise.all(list.map((x) => save(ctx, keyOf(x.${given})))); } catch {} for (let i = 0; i < 30; i++) await ctx.db.get(id); return null;`;
describe("what an element gives, by a function that cannot fail, where its failure is caught", () => {
  let a: App;
  beforeAll(async () => {
    a = await app("keys", KEYS + mutations({ claimed: saves(`JSON.parse('[{"by":"a"},{},{"by":"c"}]') as { by: string }[]`, "by"), rows: `await ctx.db.insert("audit", { by: "a" }); await ctx.db.insert("audit", { by: "b" }); ${saves('await ctx.db.query("audit").collect()', "by")}`, written: saves('[{ by: "a" }, { by: "c" }]', "by") }), {});
  }, 120_000);
  it("stays async for a list that a cast makes", () => {
    expect(said(a, "claimed")).toMatch(/an element may throw before it is a Promise \(`keyOf\(x\.by\)`/);
    expect(isAsync(a, "claimed")).toBe(true);
  });
  it.each(["rows", "written"])("converts, and answers and writes the same: %s", async (fn) => {
    expect(said(a, fn)).not.toMatch(/stays async/);
    expect(isAsync(a, fn)).toBe(false);
    expect(holes(await compare(a, [{ fn, kind: "mutation" }], ["ana"]))).toEqual({});
  });
});
