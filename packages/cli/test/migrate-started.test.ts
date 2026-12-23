// `ember migrate convex` (#238, #534): a Promise that is not awaited where it is made (src/migrate/started.ts). It is always
// truthy, its error comes later, and a generator is read once: once the call is synchronous each of those is different, so
// the function stays async, with an item. Each case is an access check, called by nobody and by someone signed in, as it was
// written and converted (migrate-app.ts): it answers and writes the same, or it is refused.
import { describe, expect, it } from "vitest";
import { answered, app, type Call, compare, holes, REFUSED } from "./migrate-app.ts";
import { answers, migrateFiles } from "./migrate-oracle.ts";
import { type Case, cased, CASES, DENIED, fnOf, head, HELPERS, ignoreRejections, isAsync, own, STATE, WAIT } from "./migrate-started-cases.ts";

ignoreRejections();

describe("a Promise that is not awaited where it is made", () => {
  for (const [title, cases] of Object.entries(CASES))
    it(title, async () => {
      const names = Object.keys(cases);
      const a = await app(`started-${title.replace(/\W+/g, "-")}`, cased(names.map((n, i) => fnOf(`f${i}`, cases[n]!)).join("")), STATE);
      const out = await answered(a, names.map((n, i): Call => ({ fn: `f${i}`, kind: cases[n]!.kind ?? "query" })));
      const label = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([f, x]) => [names[Number(f.slice(1))], x]));
      expect(label(holes(out))).toEqual({});
      expect(names.filter((_, i) => !isAsync(a, `f${i}`))).toEqual(names.filter((n) => cases[n]!.converts));
      // Each that stays async says so; the others answer, and leave nothing to do.
      const items = a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
      for (const [i, n] of names.entries()) {
        const converts = !!cases[n]!.converts;
        expect(items.some((m) => m.includes(` f${i} stays async`)), n).toBe(!converts);
        expect(out[`f${i}`]!.converted.includes(REFUSED), n).toBe(!converts);
      }
    }, 120_000);

  it("a handler that is not async becomes one when it stays, so that Ember refuses it", async () => {
    const a = await app("started-plain-handler", cased(own(`export const f0 = query({ args: { id: v.id("docs") }, handler: (ctx, { id }): string => { const p = signedIn(ctx); if (p) return "in"; return ctx.db.get(id) ? "there" : "none"; } });\n`, 0)), STATE);
    const out = await answered(a, [{ fn: "f0", kind: "query" }]);
    expect(out.f0!.original).toEqual([{ value: "in" }, { value: "in" }]);
    expect(out.f0!.converted).toContain(REFUSED);
    expect(a.r.findings.some((f) => f.severity === "manual" && f.message.includes(" f0 stays async"))).toBe(true);
  });

  it("a parameter that is tested and awaited has an item, whoever calls it", async () => {
    const { r } = await app("started-params", `${head}
export async function gate<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra && !(await extra)) return false; return true; }
export async function pass(ctx: QueryCtx, extra?: any) { await ctx.db.query("docs").first(); if (extra) return extra; return true; }
export async function given<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra) return extra; return true; }
export async function asked<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); const is = Boolean(extra); return is && (await extra); }
export async function plain(ctx: QueryCtx, extra?: string) { await ctx.db.query("docs").first(); if (extra) return extra; return "none"; }
`, {}, true);
    const why = (name: string) => r.findings.find((f) => f.severity === "manual" && f.message.startsWith(`${name} `))?.message ?? "";
    for (const name of ["gate", "pass", "given", "asked"]) expect(why(name)).toMatch(/uses `.*?` \(line \d+\) without waiting for `extra`, which it awaits elsewhere/);
    expect(why("plain")).toBe("");
  });

  it("the item names the call, the place, and what to write", async () => {
    const { r } = await app("started-items", `${head}${HELPERS.signedIn}
${HELPERS.guard}
export const tested = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  const p = id ? signedIn(ctx) : undefined;
  if (p && !(await p)) return "denied";
} });
export const tried = query({ args: {}, handler: async (ctx) => {
  try {
    return guard(ctx);
  } catch {
    return false;
  }
} });
export const looped = query({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => {
  for await (const ok of ids.map(() => signedIn(ctx))) if (!ok) return "denied";
} });
`, {}, true);
    const why = (name: string) => r.findings.find((f) => f.message.includes(` ${name} stays async`))!.message;
    expect(why("tested")).toContain("uses `p && !(await p)` (line 14) without waiting for `signedIn(ctx)`: it is a Promise there, always truthy, and once synchronous it is the value. Await it first, and test what it gives (line 14)");
    expect(why("tried")).toContain("calls `guard(ctx)` inside a `try` that does not wait for it: its error skips that `try`, and once synchronous would reach it. Await it there, or call it outside the `try` (line 18)");
    expect(why("looped")).toContain("loops over `ids.map(() => signedIn(ctx))` with `for await`, and what it gives is not known here");
    expect(r.roots.roots.map((x) => [x.kind, x.label])).toContainEqual(["started-promise", "guard(ctx)"]);
  });
});

// `ids.map(...)` of what only its type says is an array: another object may be there, by a cast, and only one that has a `map`.
describe("a list that is one by its type", () => {
  const load = (type: string) => `async function load(ctx: QueryCtx, ids: ${type}) { return await Promise.all(ids.map((id: any) => ctx.db.get(id as Id<"docs">))); }
export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const [doc] = await load(ctx, [id]); return doc!.body; } });
`;
  const run = async (name: string, code: string) => {
    const a = await app(`started-list-${name}`, `${head}${code}`);
    const f = await answered(a, [{ fn: "f", kind: "query" }]);
    expect(holes(f)).toEqual({});
    return { converts: !f.f!.converted.includes(REFUSED), items: a.r.findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n") };
  };
  it("converts: an array, a tuple, one that may be missing", async () => {
    for (const [i, type] of ['Id<"docs">[]', 'readonly Id<"docs">[]', '[Id<"docs">]', 'Array<Id<"docs">> | [Id<"docs">]'].entries()) expect(await run(`typed-${i}`, load(type)), type).toEqual({ converts: true, items: "" });
  });
  it("converts an argument that its validator says is one, where nothing has a type", () => {
    const by = (args: string, handler = "async (ctx, { ids }) => await Promise.all(ids.map((id: any) => ctx.db.get(id)))") => {
      const { findings } = migrateFiles({ "b.ts": `import { v } from "convex/values";\nimport { query } from "./_generated/server";\nexport const f = query({ args: ${args}, handler: ${handler} });\n` });
      return findings.filter((x) => x.severity === "manual").map((x) => x.message).join();
    };
    const ARRAY = '{ ids: v.array(v.id("docs")) }';
    for (const handler of [undefined, "async (ctx, { ids: all }) => await Promise.all(all.map((id: any) => ctx.db.get(id)))", "async (ctx, args) => await Promise.all(args.ids.map((id: any) => ctx.db.get(id)))"]) expect(by(ARRAY, handler), handler).toBe("");
    for (const args of ["{ ids: v.any() }", '{ all: v.array(v.id("docs")) }', '{ ids: v.array(v.id("docs")), ...more }']) expect(by(args), args).toContain("on what is not known to be an array");
    for (const handler of ["async (ctx, { ids }) => { ids = own; return await Promise.all(ids.map((id: any) => ctx.db.get(id))); }", "async (ctx, { all: ids }) => await Promise.all(ids.map((id: any) => ctx.db.get(id)))"]) expect(by(ARRAY, handler), handler).toContain("on what is not known to be an array");
  });
  it("converts beside a `map` that is no function", async () => {
    const fold = `type Folded = { text: string; map: number[] };
export function fold(text: string): Folded { const map: number[] = []; for (let i = 0; i < text.length; i++) map.push(i); return { text, map }; }
`;
    expect(await run("folded", fold + load('Id<"docs">[]'))).toEqual({ converts: true, items: "" });
  });
  it("converts beside a `map` that is given no function", async () => {
    const own = `type Columns = { map: (cell: string) => string | null; flatMap(cell: string): string[] };
export const columns: Columns = { map: (cell) => cell || null, flatMap: (cell) => [cell] };
`;
    expect(await run("cells", own + load('Id<"docs">[]'))).toEqual({ converts: true, items: "" });
  });
  it.each(["(f: any) => unknown", "(f: unknown) => unknown", "<F>(f: F) => unknown", "(f: string | ((x: string) => unknown)) => unknown"])("has an item beside a `map` that may be given a function: %s", async (type) => {
    // (By its type alone: what it does with it is not asked.)
    const { converts, items } = await run(`given-${type.length}`, `const kept: any[] = [];\nexport const own: { map: ${type} } = { map: (f: any) => { kept.push(f("x")); return kept; } };\n${load('Id<"docs">[]')}`);
    expect(converts).toBe(false);
    expect(items).toMatch(/in an app that has a `map` of its own \(b\.ts:\d+\)/);
  });
  it.each(["any", "{ map(f: (id: string) => unknown): any }", 'Id<"docs">[] | { map(f: (id: string) => unknown): any }'])("has an item: %s", async (type) => {
    const { converts, items } = await run(`open-${type.length}`, load(type).replace("return doc!", "return (doc as any)!"));
    expect(converts).toBe(false);
    expect(items).toContain("load stays async because");
    if (type === "any") expect(items).toMatch(/on what is not known to be an array: .* If it is an array, write `\[\.\.\.ids\]\.map\(\.\.\.\)`/);
  });
  it.each([
    ["a method", "map(f: any) { kept.push(f(\"x\")); return kept; }"],
    ["a function", "map: (f: any) => { kept.push(f(\"x\")); return kept; }"],
    ["a name in quotes", "[\"map\"](f: any) { kept.push(f(\"x\")); return kept; }"],
  ])("has an item in an app that has a `map` of its own, which it names: %s", async (_, member) => {
    // (What `own` gives keeps the Promises: `Promise.all` makes a new list of it, and `kept` is not that one.)
    const { converts, items } = await run(`own-${member.length}`, `const kept: any[] = [];\nexport const own = { ${member} };\n${load('Id<"docs">[]')}`);
    expect(converts).toBe(false);
    expect(items).toMatch(/what only its type says is an array, in an app that has a `map` of its own \(b\.ts:\d+\)/);
  });
  it("copies what a `map` of the app gives, which may be kept", async () => {
    const { r } = await app("started-list-kept", `${head}const kept: any[] = [];
const own: any = { map(f: any) { kept.push(f("x")); return kept; } };
export const f = query({ args: {}, handler: async (ctx) => { await ctx.db.query("docs").first(); const all = await Promise.all(own.map((x: string) => x)); all.push("y"); return kept.length; } });
`, {}, true);
    expect(r.outputs["b.ts"]).not.toMatch(/const all = own\.map/);
  });
});

// A package of the same repository is read for what it does: its source is in the program.
describe("functions of a workspace package, in calls that are side by side", () => {
  const PRICES = `const DEFAULTS: Record<string, string> = { a: "secret", b: "other" };
const RATES = new Map(Object.entries(DEFAULTS));
const ALL = ["secret", "other"];
const SEEN: string[] = [];
const MEMO = new Map<string, { n: number }>();
export function namesOf(raw: string | string[]) { return (Array.isArray(raw) ? raw : raw.split(",")).map((x) => RATES.get(x) ?? x).filter((x) => x !== null); }
export function planOf(names: readonly string[]) { return { names: ALL.filter((n) => names.includes(n)), isFull: names.length === ALL.length }; }
export const isAllowed = (roles: readonly string[], what: string) => roles.includes(what);
export function firstOf(rows: string[]) { return rows.sort()[0]!; }
export function noteOf(x: string) { SEEN.push(x); return SEEN.length; }
export function memoOf(key: string) { let hit = MEMO.get(key); if (!hit) { hit = { n: MEMO.size }; MEMO.set(key, hit); } return hit; }
export function drop(ctx: any) { void ctx.db.insert("audit", { by: "x" }); }
export function put({ db }: any) { void db.insert("audit", { by: "x" }); }
export class Tally { static n = 0; get next() { return ++Tally.n; } }
`;
  const TYPES = `export declare function namesOf(raw: string | string[]): string[];
export declare function planOf(names: readonly string[]): { names: string[]; isFull: boolean };
export declare const isAllowed: (roles: readonly string[], what: string) => boolean;
`;
  const SOURCE = { "../shared/package.json": '{ "name": "@acme/shared", "type": "module", "exports": "./src/prices.ts" }', "../shared/src/prices.ts": PRICES };
  const isPut = (name: string) => `async function ${name}(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`;
  const READS: Case = { converts: true, pre: `const EVERY = planOf(["secret", "other"]);
async function readPlan(ctx: QueryCtx) { const row = await ctx.db.query("docs").first(); return row ? planOf(namesOf(row.body)) : EVERY; }
async function readRules(ctx: QueryCtx) { ${WAIT} const rows = await ctx.db.query("docs").collect(); const plan = rows.length ? planOf(namesOf(rows.map((x) => x.body))) : EVERY; return isAllowed(plan.names, "secret"); }`, body: `const [plan, ok] = await Promise.all([readPlan(ctx), readRules(ctx)]); if (!ok || plan.isFull) ${DENIED}` };
  const SHARED: Record<string, Case> = {
    "that read": READS,
    "one that sorts what it is given": { pre: `async function first(ctx: QueryCtx, all: string[]) { ${WAIT} return firstOf(all); }\nasync function was(ctx: QueryCtx, all: string[]) { return all[0]; }`, body: `const all = ["b", "a"]; const [, x] = await Promise.all([first(ctx, all), was(ctx, all)]); if (x === "a") return "late";` },
    "one that sorts what each made": { converts: true, pre: `async function mine(ctx: QueryCtx) { return firstOf((await ctx.db.query("docs").collect()).map((x) => x.body)); }`, body: `const [a, b] = await Promise.all([mine(ctx), mine(ctx)]); if (a !== "secret" || a !== b) ${DENIED}` },
    "one that keeps what it is given": { pre: `async function late(ctx: QueryCtx) { ${WAIT} return noteOf("late"); }\nasync function soon(ctx: QueryCtx) { return noteOf("soon"); }`, body: `const [a, b] = await Promise.all([late(ctx), soon(ctx)]); if (a < b) return "late";` },
    "one with a memo": { pre: `async function late2(ctx: QueryCtx, key: string) { ${WAIT} return memoOf(key).n; }\nasync function soon2(ctx: QueryCtx, key: string) { return memoOf(key).n; }`, body: `const key = String(noteOf("key")); const [a, b] = await Promise.all([late2(ctx, "a" + key), soon2(ctx, "b" + key)]); if (a < b) return "late";` },
    "a getter that counts": { pre: `async function late3(ctx: QueryCtx) { ${WAIT} return new Tally().next; }\nasync function soon3(ctx: QueryCtx) { return new Tally().next; }`, body: `const [a, b] = await Promise.all([late3(ctx), soon3(ctx)]); if (a < b) return "late";` },
    "one that writes with the ctx it is given": { kind: "mutation", pre: `async function put4(ctx: MutationCtx) { ${WAIT} drop(ctx); return true; }\n${isPut("isPut4")}`, body: `const [no] = await Promise.all([isPut4(ctx), put4(ctx)]); if (no) return "admin";` },
    "one that writes with a part of it": { kind: "mutation", pre: `async function put5(ctx: MutationCtx) { ${WAIT} put(ctx); return true; }\n${isPut("isPut5")}`, body: `const [no] = await Promise.all([isPut5(ctx), put5(ctx)]); if (no) return "admin";` },
  };
  const using = head.replace("import { keep,", 'import { drop, firstOf, isAllowed, memoOf, namesOf, noteOf, planOf, put, Tally } from "@acme/shared"; import { keep,');
  it("converts those that change nothing that the other has, and has an item for the rest", async () => {
    const names = Object.keys(SHARED);
    const a = await app("started-shared", `${using}${names.map((n, i) => fnOf(`f${i}`, SHARED[n]!)).join("")}`, SOURCE);
    const out = await answered(a, names.map((n, i): Call => ({ fn: `f${i}`, kind: SHARED[n]!.kind ?? "query" })));
    expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [names[Number(f.slice(1))], x]))).toEqual({});
    expect(names.filter((_, i) => !isAsync(a, `f${i}`))).toEqual(names.filter((n) => SHARED[n]!.converts));
    for (const [i, n] of names.entries()) if (!SHARED[n]!.converts) expect(a.r.findings.some((f) => f.message.includes(` f${i} stays async`) && f.message.includes(" beside ")), n).toBe(true);
    // Nothing of the package is converted, or reported.
    expect(Object.keys(a.r.outputs).filter((f) => f.includes("shared"))).toEqual([]);
    expect(a.r.findings.filter((f) => f.file.includes("shared"))).toEqual([]);
  });
  // Each function calls the one before it twice: 2^17 ways down, of which each function is read once.
  it("reads each function of a long chain once", async () => {
    const LEVELS = 17;
    const chain = (end: string) =>
      `export interface Box { n: number; a?: Box; b?: Box }\nconst KEPT: Box = { n: 0 };\nexport function f0(x: Box, y: Box): Box { return ${end}; }\n` +
      Array.from({ length: LEVELS }, (_, i) => `export function f${i + 1}(x: Box, y: Box): Box { return { n: 1, a: f${i}(x, y), b: f${i}(y, x) }; }\n`).join("");
    const code = `import { query } from "./_generated/server";\nimport type { QueryCtx } from "./_generated/server";\nimport { f${LEVELS} as made, type Box } from "@acme/shared";
async function one(ctx: QueryCtx, x: Box) { await ctx.db.query("docs").first(); const y = made(x, x); y.a!.n++; return y.n; }
export const f = query({ args: {}, handler: async (ctx) => { const [p, r] = await Promise.all([one(ctx, { n: 1 }), one(ctx, { n: 2 })]); return p + r; } });\n`;
    const of = async (name: string, end: string) => (await app(name, code, { ...SOURCE, "../shared/src/prices.ts": chain(end) })).r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
    expect(await of("started-chain-own", "{ n: x.n }")).toEqual([]);
    expect((await of("started-chain-kept", "KEPT")).join()).toMatch(/calls `one\(ctx, \{ n: 1 \}\)` beside `one\(ctx, \{ n: 2 \}\)`/);
  });
  it("has an item where only its types are there", async () => {
    const { r } = await app("started-shared-types", `${using}${fnOf("f0", READS)}`, { "../shared/package.json": '{ "name": "@acme/shared", "type": "module", "main": "./index.js", "types": "./index.d.ts" }', "../shared/index.d.ts": TYPES, "../shared/index.js": "" }, true);
    expect(r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join()).toMatch(/calls `readPlan\(ctx\)` beside `readRules\(ctx\)`/);
  });
});

// What two calls add to one `Set` is the same, maybe in another order.
it("calls that add to one `Set` convert, to review", async () => {
  const body = (add: string) => `const seen = new Set<string>(); const a = async () => { for (const doc of await ctx.db.query("docs").collect()) ${add}; }; const b = async () => { for (const doc of await ctx.db.query("audit").collect()) seen.add(doc.by); }; await Promise.all([a(), b()]); return seen.has("secret") ? "secret" : "denied";`;
  const code = (name: string, add: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body(add)} } });\n`;
  const a = await app("started-adds", `${head}${code("f0", "seen.add(doc.body)")}${code("f1", "if (seen.add(doc.body).size > 5) break")}`);
  const out = await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]);
  expect(holes(out)).toEqual({});
  expect(["f0", "f1"].map((f) => isAsync(a, f))).toEqual([false, true]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f0: `a\(\)` and `b\(\)` add to one `Set` \(b\.ts:\d+\)/)]]);
});

it("items that only add to one list convert, to review", async () => {
  const body = (n: string) => `const out: string[] = []; await Promise.all([1, 2].map(async (k) => { const row = k === 1 ? await ctx.db.get(id) : null; ${n}out.push(row ? "found" : "none"); })); return out.length === 2 ? "secret" : "denied";`;
  const code = (name: string, n = "") => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body(n)} } });\n`;
  const a = await app("started-pushes", `${head}${code("f0")}${code("f1", "if (out.length > 5) return; ")}`);
  const out = await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]);
  expect(holes(out)).toEqual({});
  expect(["f0", "f1"].map((f) => isAsync(a, f))).toEqual([false, true]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f0: each item of `\[1, 2\]\.map\(.*` adds to one list or `Set` \(b\.ts:\d+\)/)]]);
});
it("items that change an object they are given convert, to review where it may be in the list twice", async () => {
  const code = (name: string, list: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const all = ${list}; await Promise.all(all.map(async (x) => { const row = await ctx.db.get(id); x.body = row!.body.toUpperCase(); })); return all[0]!.body; } });\n`;
  const a = await app("started-given", `${head}${code("f0", 'await ctx.db.query("docs").collect()')}${code("f1", '[{ body: "" }]')}`);
  expect(holes(await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]))).toEqual({});
  expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f1: each item of `all\.map\(.*` changes what it is given/)]]);
});

// Of several calls that fail, the first to do so is seen in Convex, and the first of the list once they are synchronous.
describe("which error is seen", () => {
  const PRE = `async function row(ctx: QueryCtx) { await ctx.db.query("docs").first(); await ctx.db.query("audit").first(); throw new Error("missing"); }
async function guard(ctx: QueryCtx) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return true; }
async function one(ctx: QueryCtx, k: number) { for (let i = 0; i < k; i++) await ctx.db.query("docs").first(); throw new Error(k === 1 ? "denied" : "missing"); }
async function fine(ctx: QueryCtx) { return (await ctx.db.query("docs").collect()).length; }
async function subject(ctx: QueryCtx) { await ctx.db.query("docs").first(); await ctx.db.query("audit").first(); const who = await ctx.auth.getUserIdentity(); return who!.subject; }
const told = (e: Error) => (e.message === "denied" ? "denied" : "public");
`;
  const IS = 'return (e as Error).message === "denied" ? "denied" : "public";';
  const REVIEW: Record<string, string> = {
    "K5: two calls": `try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { ${IS} }`,
    "K4: two items of a list": `try { await Promise.all([3, 1].map((k) => one(ctx, k))); } catch (e) { ${IS} }`,
    "an error that is handed on": "try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { throw new Error((e as Error).message); }",
    "a `.catch()`": "return await Promise.all([row(ctx), guard(ctx)]).then(() => \"public\").catch((e) => told(e));",
    "one that fails with no `throw`": `try { await Promise.all([subject(ctx), guard(ctx)]); } catch (e) { ${IS} }`,
    "the same, with a `.catch()`": 'return await Promise.all([subject(ctx), guard(ctx)]).then(() => "public").catch(told);',
    "one that is not known to fail": `try { await Promise.all([guard(ctx), fine(ctx)]); } catch (e) { ${IS} }`,
    "a `.catch()` of a function by its name": 'return await Promise.all([row(ctx), guard(ctx)]).then(() => "public").catch(told);',
  };
  const NOTHING: Record<string, string> = {
    "one that only asks who calls": `try { await Promise.all([ctx.auth.getUserIdentity(), guard(ctx)]); } catch (e) { ${IS} }`,
    "no `catch`": "await Promise.all([row(ctx), guard(ctx)]);",
    "a `catch` that does not look at it": 'try { await Promise.all([row(ctx), guard(ctx)]); } catch { return "failed"; }',
    "the same, that has a name for it": 'try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { return "failed"; }',
    "a `finally`": "try { await Promise.all([row(ctx), guard(ctx)]); } finally { void 0; }",
  };
  it("converts, and names the two where a `catch` of the function looks at it", async () => {
    const all = { ...REVIEW, ...NOTHING };
    const names = Object.keys(all);
    const a = await app("started-errors", `${head}${PRE}${names.map((n, i) => `export const f${i} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${all[n]}\nreturn "secret"; } });\n`).join("")}`);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const said = a.r.findings.filter((f) => f.code === "parallel-errors");
    for (const [i, n] of names.entries()) expect(said.filter((f) => f.message.startsWith(`f${i}: `)).map((f) => f.severity), n).toEqual(n in REVIEW ? ["review"] : []);
    expect(said[0]!.message).toMatch(/^f0: `row\(ctx\)` and `guard\(ctx\)` may both fail, and the error is looked at \(b\.ts:\d+\)/);
    expect(said[1]!.message).toMatch(/^f1: two items of `\[3, 1\]\.map\(\(k\) => one\(ctx, k\)\)` may both fail/);
    // What it is about: nobody gets the first error of the list, and got that of the check.
    const out = await compare(a, [{ fn: "f0", kind: "query" }]);
    expect([out.f0!.original[0], out.f0!.converted[0]]).toEqual([{ value: "denied" }, { value: "public" }]);
  });
  it("K6: under names, in a `try`, it stays as it is", async () => {
    const a = await app("started-errors-names", `${head}${PRE}export const f0 = query({ args: { id: v.id("docs") }, handler: async (ctx) => { try { const a = row(ctx); const b = guard(ctx); await b; await a; } catch (e) { ${IS} } return "secret"; } });\n`);
    expect(holes(await answered(a, [{ fn: "f0", kind: "query" }]))).toEqual({});
    expect(isAsync(a, "f0")).toBe(true);
  });
});

// The items of `ids.map(write)` go on by turns too, and each may see what the ones before it wrote. It converts, to review.
describe("the same write for each of a list", () => {
  const each = (name: string, body: string) => `export const ${name} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; ${/\bl\b/.test(body) ? "const lines = [{ by: id, _id: id, n: 1 }]; " : ""}await Promise.all(${/\bl\b/.test(body) ? "lines" : "[id]"}.map(async (${/\bl\b/.test(body) ? "l" : "x"}) => { ${body} })); return "secret"; } });\n`;
  const REVIEW = {
    upsert: 'const row = await ctx.db.query("audit").first(); if (!row) await ctx.db.insert("audit", { by: "x" });',
    "a get of another row": 'const one = await ctx.db.get(id); await ctx.db.patch(x, { body: `${one!.body}!` });',
    "a row by a member, that two may have": "const doc = await ctx.db.get(l.by); await ctx.db.patch(l.by, { body: `${doc!.body}${l.n}` });",
    "the same, in a function": "await touch(ctx, l.by);",
    "a row by a member, only written": 'await ctx.db.query("audit").first(); await ctx.db.patch(l.by, { body: `${l.n}` });',
    "in a function": 'await put(ctx, "x");',
    "by a trigger": 'const n = (await ctx.db.query("audit").collect()).length; await ctx.db.patch(x, { body: String(n) });',
  };
  const PLAIN = {
    "of the row itself": "const doc = await ctx.db.get(x); await ctx.db.patch(x, { body: `${doc!.body}!` });",
    "of the row itself, in a function": "await touch(ctx, x);",
    "of the row itself, by its own `_id`": "const doc = await ctx.db.get(l._id); await ctx.db.patch(l._id, { body: `${doc!.body}!` });",
    "of the row itself, by the `_id` that it has": "const doc = await ctx.db.get(x); await ctx.db.patch(doc!._id, { body: `${doc!.body}!` });",
    "of a row by a member, at once": "await ctx.db.patch(l.by, { body: `${l.n}` });",
    "of a row that it made": 'await ctx.db.query("docs").first(); const made = await ctx.db.insert("audit", { by: "x" }); await ctx.db.patch(made, { by: "y" });',
    "of two tables": 'const doc = await ctx.db.query("docs").first(); await ctx.db.insert("audit", { by: doc!.body });',
    "that only writes": 'await ctx.db.insert("audit", { by: "x" });',
  };
  const pre = `async function put(ctx: MutationCtx, by: string) { const row = await ctx.db.query("audit").first(); if (!row) await ctx.db.insert("audit", { by }); }
async function touch(ctx: MutationCtx, key: Id<"docs">) { const doc = await ctx.db.get(key); await ctx.db.patch(key, { body: \`\${doc!.body}!\` }); }
`;
  it("converts, and says what it reads of what the others write", async () => {
    const cases = { ...REVIEW, ...PLAIN };
    const names = Object.keys(cases).filter((n) => n !== "by a trigger") as Array<keyof typeof cases>;
    const a = await app("started-each", `${head}${pre}${names.map((n, i) => each(`f${i}`, cases[n])).join("")}`);
    const out = await answered(a, names.map((_, i): Call => ({ fn: `f${i}`, kind: "mutation" })));
    expect(holes(out)).toEqual({});
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const said = a.r.findings.filter((f) => f.code === "parallel-writes");
    for (const [i, n] of names.entries()) expect(said.filter((f) => f.message.startsWith(`f${i}: `)).map((f) => f.severity), n).toEqual(n in REVIEW ? ["review"] : []);
    expect(said.find((f) => f.message.startsWith(`f${names.indexOf("a row by a member, only written")}: `))!.message).toMatch(/`ctx\.db\.patch\(l\.by, .*` changes a row of `docs` for each item of `lines\.map\(.*`, by an id that two of them may have/);
    expect(said[0]!.message).toMatch(/reads `audit`, which `\[id\]\.map\(.*` also writes for each item: in Convex the items read before any of them wrote, and now each sees what the ones before it wrote/);
  });
  const triggers = `import { Triggers } from "convex-helpers/server/triggers";
const triggers = new Triggers<any>();
triggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc) await ctx.db.insert("audit", { by: "trigger" }); });
const written = customMutation(mutation, customCtx(triggers.wrapDB));
`;
  it("counts what a trigger writes", async () => {
    const body = each("f0", REVIEW["by a trigger"]).replace("mutation(", "written(");
    const a = await app("started-each-trigger", `${head.replace(/import \{ Triggers \}.*\n/, "")}${triggers}${body}`);
    const out = await answered(a, [{ fn: "f0", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => f.message)).toEqual([expect.stringContaining("reads `audit`")]);
  });
  it("has an item when a trigger writes what another call reads", async () => {
    const code = `async function isSeen(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }
export const f0 = written({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const [, seen] = await Promise.all([ctx.db.patch(id, { body: "x" }), isSeen(ctx)]); return seen ? "seen" : "secret"; } });
`;
    const a = await app("started-trigger", `${head.replace(/import \{ Triggers \}.*\n/, "")}${triggers}${code}`);
    expect(holes(await answered(a, [{ fn: "f0", kind: "mutation" }]))).toEqual({});
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join()).toContain("f0 stays async because it calls `ctx.db.patch(id, { body: \"x\" })` beside `isSeen(ctx)`, and one reads or changes what the other writes");
  });
  // convex-helpers does the writes to tables that have triggers one after the other, each with its triggers (one lock).
  const beside = async (name: string, on: string, list: string, more = "") => {
    const code = `${triggers.replace(/^triggers\.register.*\n/m, on)}${more}
export const f0 = written({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const more = [await ctx.db.insert("docs", { body: "b" }), await ctx.db.insert("docs", { body: "c" })]; await Promise.all([${list}]); return (await ctx.db.query("audit").collect()).map((x) => x.by).join() || "secret"; } });
`;
    const a = await app(`started-beside-${name}`, `${head.replace(/import \{ Triggers \}.*\n/, "")}${code}`);
    // (What a trigger keeps at module level is refused by itself, so the converted app does not run.)
    const out = /innerDb\.insert|fired/.test(on) ? {} : await answered(a, [{ fn: "f0", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    return { out: out.f0!, items: a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join("\n") };
  };
  const COUNTS = 'triggers.register("docs", async (ctx: any, change: any) => { const n = (await ctx.db.query("audit").collect()).length; await ctx.db.insert("audit", { by: `${change.operation} ${n}` }); });\n';
  it.each([
    ["two writes", 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("docs", { body: "d" })'],
    ["a write for each of a list, twice", '...more.map((x) => ctx.db.delete(x)), ...[id].map((x) => ctx.db.patch(x, { body: "x" }))'],
    ["a write for each, and one more", 'ctx.db.delete(id), ...more.map((x) => ctx.db.patch(x, { body: "x" })), ctx.db.insert("docs", { body: "d" })'],
  ])("converts writes to tables that have triggers side by side: %s", async (name, list) => {
    const { out, items } = await beside(name.length.toString(), COUNTS, list);
    expect(items).toBe("");
    expect(out.converted).toEqual(out.original);
    expect(JSON.stringify(out.converted)).toMatch(/insert 0,insert 1,(update|delete) 2/);
  });
  it.each([
    ["a write to a table without triggers, which one reads", COUNTS, 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("audit", { by: "x" })', ""],
    ["a write that is given what a trigger changes", 'triggers.register("docs", async () => { fired.n++; });\n', 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("docs", { body: `${fired.n}` })', "const fired = { n: 0 };\n"],
    ["a function that writes", COUNTS, 'ctx.db.patch(id, { body: "x" }), put(ctx)', 'async function put(ctx: MutationCtx) { await ctx.auth.getUserIdentity(); await ctx.db.insert("docs", { body: "d" }); }\n'],
    ["what a trigger writes by `innerDb`", 'triggers.register("docs", async (ctx: any) => { await ctx.innerDb.insert("audit", { by: "inner" }); });\n', 'ctx.db.patch(id, { body: "x" }), isPut(ctx)', 'async function isPut(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\n'],
  ])("has an item: %s", async (name, on, list, more) => {
    const { items } = await beside(name.length.toString(), on, list, more);
    // (What `fired` keeps is refused before the two are held to each other: in the trigger, and where it is read.)
    if (on.includes("fired")) expect(items.split("\n")).toEqual([expect.stringMatching(/^trigger docs stays async because it uses `fired`/), expect.stringContaining("was not converted, and refuses every call"), expect.stringMatching(/^`fired` outlives a call.*`fired\.n\+\+` \(b\.ts:11\)/), expect.stringMatching(/ f0 stays async because it uses `fired`/)]);
    else expect(items).toMatch(/calls `.*` beside `/);
  });
  it("knows what a trigger reads by `innerDb`", async () => {
    const on = 'triggers.register("docs", async (ctx: any) => { await ctx.innerDb.query("audit").first(); });\n';
    // (It runs: a read by `innerDb` becomes one by `ctx.db`.)
    const { out, items } = await beside("inner", on, 'ctx.db.patch(id, { body: "x" }), isPut(ctx)', 'async function isPut(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\n');
    expect(items).toBe("");
    expect(out.converted).toEqual(out.original);
  });
});

// A `.then()` that stays on a call that gives its value now: a value has none, and the code around it may swallow that.
describe("a `.then()` that stays waits for a Promise, as it did", () => {
  const CALLS = { "a value": "local(ctx)", "a Promise": "remote(true)", "an error": "guard(ctx)", "a call of ctx": "ctx.auth.getUserIdentity()" };
  const THENS = {
    "a callback that waits": ".then((x) => remote(!!x))",
    "one that does not": ".then((x) => !x)",
    "two callbacks": '.then((x) => !!x, (e) => `late ${e.message}`)',
    "a catch alone": ".catch((e) => `caught ${e.message}`)",
    "a catch that is not known": ".catch(handlers.on)",
    "a finally alone": '.finally(() => { log.push("finally"); })',
    "a finally that waits": '.finally(async () => { await remote(1); log.push("finally"); })',
    "one after the other": '.then((x) => remote(!!x)).catch(() => "caught").finally(() => { log.push("finally"); })',
    "`this` and `arguments`": ".then((x) => remote([x, arguments.length, typeof this]))",
  };
  const AROUND: Record<string, (x: string) => string> = {
    "": (x) => `const got = await ${x}; log.push(String(got));`,
    "in a `try`": (x) => `try { const got = await ${x}; if (!got) return "denied"; log.push(String(got)); } catch (e) { log.push("swallowed"); }`,
    "returned in a `try`": (x) => `try { return ${x}; } catch (e) { return "swallowed"; }`,
    "left alone, twice, after no `;`": (x) => `log.push("a")\n  ${x}.then((y) => y)\n  log.push("b")`,
    "left alone, after no `;`": (x) => `log.push("a")\n  ${x}\n  log.push("b")`,
    "in a list": (x) => `const all = await Promise.all([${x}, 1]); log.push(String(all));`,
    "by a name": (x) => x.replace(/^(.*?\))(\.(?:then|catch|finally)\([^]*)$/, (_, call: string, then: string) => `const p = ${call};\n  try { log.push(String(await p${then})); } catch (e) { log.push("swallowed"); }`),
  };
  const cases = (["", "await remote(0); "] as const).flatMap((first) =>
    Object.entries(CALLS).flatMap(([c, call]) => Object.entries(THENS).flatMap(([t, then]) => Object.entries(AROUND).map(([around, write]) => ({ name: `${c}, ${t}${around && `, ${around}`}${first && ", in a function that waits"}`, body: `${first}${write(`${call}${then}`)}`, first })))));
  const text = `import type { QueryCtx } from "./_generated/server";
const handlers: any = { on: (e: Error) => `+"`on ${e.message}`"+` };
async function remote<T>(x: T) { await fetch("x"); return x; }
${cases.map((c, i) => own(`export async function f${i}(ctx: QueryCtx) {\n  const log: string[] = [];\n  ${c.body}\n  return log.join();\n}\n`, i, { local: "async function local(ctx: QueryCtx) { return (await ctx.auth.getUserIdentity()) !== null; }" })).join("")}`;

  it("answers the same for nobody and for someone signed in", async () => {
    const r = migrateFiles({ "a.ts": text });
    const converted = { "a.ts": r.outputs["a.ts"]! };
    for (const user of [null, "ana"]) {
      const [was, is] = [await answers({ "a.ts": text }, "convex", user), await answers(converted, "ember", user)];
      const bad = cases.flatMap((c, i) => (JSON.stringify(was[`f${i}`]) === JSON.stringify(is[`f${i}`]) ? [] : [[c.name, was[`f${i}`], is[`f${i}`]]]));
      // (Left alone, with an error that nothing handles: `guard(ctx);`. The simulator ignores it; Convex fails the function.)
      const unheard = ["left alone, twice, after no `;`", "left alone, after no `;`"].map((x) => [`an error, one that does not, ${x}`, "a,b", "denied"]);
      expect(bad, String(user)).toEqual(user ? [] : unheard);
    }
    expect(r.findings.filter((f) => f.code === "then-on-value")).toEqual([]);
    // What stays async for it says so. (In a function that converts, `.then(f)` with an `f` that does too is `f(x)`.)
    const isSync = (i: number) => new RegExp(`export function f${i}\\(`).test(converted["a.ts"]);
    expect(cases.filter((c, i) => c.first && isSync(i))).toEqual([]);
    expect([...new Set(cases.filter((_, i) => isSync(i)).map((c) => c.name))].length).toBeGreaterThan(10);
    for (const [i, c] of cases.entries()) if (!isSync(i)) expect(r.findings.some((f) => f.message.startsWith(`f${i} stays async`)), c.name).toBe(true);
  }, 120_000);

  it("keeps the item where it cannot be written so: under a `yield`", () => {
    const r = migrateFiles({ "a.ts": `import type { QueryCtx } from "./_generated/server";\n${HELPERS.signedIn!.replace("ctx: QueryCtx", "ctx: QueryCtx, x?: unknown")}\nexport async function* f(ctx: QueryCtx) {\n  yield await signedIn(ctx).then(() => fetch("x"));\n  yield await signedIn(ctx, yield 1).then(() => fetch("x"));\n}\n` });
    expect(r.outputs["a.ts"]).toContain('yield await (async () => signedIn(ctx))().then(() => fetch("x"));');
    expect(r.outputs["a.ts"]).toContain('yield await signedIn(ctx, yield 1).then(() => fetch("x"));');
    expect(r.findings.filter((f) => f.code === "then-on-value").map((f) => [f.severity, f.line])).toEqual([["manual", 5]]);
  });
});
