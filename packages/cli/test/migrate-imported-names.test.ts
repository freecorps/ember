// `ember migrate convex` (#560): a name of the language that a module imports from a package is that package's: its
// `Promise.all` may give anything, and its `console` may keep or change what it is given. And what the items of a list do
// with their own row, through a helper with a rest parameter.
import { describe, expect, it } from "vitest";
import { type Files, migrateFiles } from "./migrate-oracle.ts";

const HEAD = 'import { mutation, query, type MutationCtx } from "./_generated/server";\nimport type { Doc } from "./_generated/dataModel";\n';
const pack = (name: string, types: string): Files => ({ [`node_modules/${name}/package.json`]: `{ "name": "${name}", "version": "1.0.0", "types": "index.d.ts" }`, [`node_modules/${name}/index.d.ts`]: types });
const said = (files: Files) => {
  const r = migrateFiles(files);
  return { code: r.outputs["a.ts"] ?? files["a.ts"]!, items: r.findings.filter((f) => f.severity !== "info").map((f) => `${f.severity} ${f.code} ${f.message}`) };
};

const PROMISE = "export interface Statics { all(xs: unknown[]): globalThis.Promise<unknown[]>; resolve<T>(x: T): globalThis.Promise<T> }\nexport declare const Promise: Statics;\nexport default Promise;\n";
const USES = `${HEAD}export const all = query({ args: {}, handler: async (ctx) => (await Promise.all([ctx.db.query("docs").first()])).length });
export const one = query({ args: {}, handler: async (ctx) => { void ctx; return await Promise.resolve(3); } });
`;
describe("a `Promise` that is imported from a package is not the language's", () => {
  it.each([
    ["by its name", 'import { Promise } from "acme-promise";\n'],
    ["by another name", 'import { Later as Promise } from "acme-promise";\n'],
    ["as the default", 'import Promise from "acme-promise";\n'],
    ["as the whole module", 'import * as Promise from "acme-all";\n'],
    ["of a package that is not installed", 'import { Promise } from "acme-gone";\n'],
  ])("%s: its `await` stays, with an item", (_, line) => {
    const { code, items } = said({ "a.ts": `${line}${USES}`, ...pack("acme-promise", `${PROMISE}export declare const Later: Statics;\n`), ...pack("acme-all", "export declare function all(xs: unknown[]): globalThis.Promise<unknown[]>;\nexport declare function resolve<T>(x: T): globalThis.Promise<T>;\n") });
    expect(code).toContain("await Promise.all(");
    expect(code).toContain("await Promise.resolve(3)");
    expect(items.filter((m) => m.startsWith("manual async-handler query all ") || m.startsWith("manual async-handler query one "))).toHaveLength(2);
  });
  it("the language's own converts", () => {
    const { code, items } = said({ "a.ts": USES });
    expect(code).not.toMatch(/await|async/);
    expect(items).toEqual([]);
  });
});

it("a `console` that is imported from a package may keep the identity that it is given", () => {
  const code = (line: string) => `${line}${HEAD}export const f = query({ args: {}, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); console.log(who); return who?.email; } });\n`;
  const more = pack("acme-console", "export declare const console: { log(x: unknown): void };\n");
  const manual = (line: string) => said({ "a.ts": code(line), ...more }).items.filter((m) => m.startsWith("manual")).map((m) => m.split(" ")[1]);
  expect(manual("")).toEqual([]);
  expect(manual('import { console } from "acme-console";\n')).toEqual(["identity-whole"]);
});

const list = (help: string, body: string) => `${HEAD}${help}\nexport const f = mutation({ args: {}, handler: async (ctx) => {\n  const rows = await ctx.db.query("docs").collect();\n  await Promise.all(rows.map(async (d) => { ${body} }));\n} });\n`;
const UP = 'const x = (await ctx.db.get(ROW._id))!; await ctx.db.patch(x._id, { body: x.body + "x" });';
describe("the row of an item, in a helper", () => {
  const items = (help: string, body: string) => said({ "a.ts": list(help, body) }).items.filter((m) => m.includes("parallel-writes"));
  it.each([
    ["by a parameter", `async function add(ctx: MutationCtx, y: Doc<"docs">) { ${UP.replace("ROW", "y")} }`, "await add(ctx, d);"],
    ["by a rest parameter", `async function add(ctx: MutationCtx, ...ys: Doc<"docs">[]) { ${UP.replace("ROW", "ys[0]!")} }`, "await add(ctx, d);"],
    ["by a rest parameter that is gone over", `async function add(ctx: MutationCtx, ...ys: Doc<"docs">[]) { for (const y of ys) { ${UP.replace("ROW", "y")} } }`, "await add(ctx, d);"],
    ["by a rest parameter that is counted, and spread into a call", `const many = (...xs: unknown[]) => xs.length;\nasync function add(ctx: MutationCtx, ...ys: Doc<"docs">[]) { if (ys.length > 9 || many(...ys) > 9) return; ${UP.replace("ROW", "ys[0]!")} }`, "await add(ctx, d);"],
  ])("%s is its own", (_, help, body) => expect(items(help, body)).toEqual([]));
  it.each([
    ["of a rest parameter that has another row too", `async function add(ctx: MutationCtx, ...ys: Doc<"docs">[]) { for (const y of ys) { ${UP.replace("ROW", "y")} } }`, "await add(ctx, d, rows[0]!);"],
    ["after others that are spread", `async function add(ctx: MutationCtx, y: Doc<"docs">, z: Doc<"docs">) { void y; ${UP.replace("ROW", "z")} }`, "await add(ctx, ...([rows[0]!] as [Doc<'docs'>]), rows[0]!);"],
  ])("%s may be shared", (_, help, body) => expect(items(help, body)).toHaveLength(1));
  // (`DESK`: one row for all the elements.)
  const other = (by: string) => said({ "a.ts": list(`const DESK = { _id: "desk" } as Doc<"docs">;\nconst fill = (xs: Doc<"docs">[]) => { xs[0] = DESK; };\nconst turn = (xs: Doc<"docs">[]) => { xs.reverse(); };\nasync function add(ctx: MutationCtx, ...ys: Doc<"docs">[]) { void [fill, turn]; ${by} ${UP.replace("ROW", "ys[0]!")} }`, "await add(ctx, d);") }).items;
  it.each([
    ["another row is put in", "ys[0] = { ...ys[0]!, _id: (ys[0] as any).other };"],
    ["its places are changed", "ys.reverse();"],
    ["a function fills it", "turn(ys);"],
    ["it has another name", "const zs = ys; zs.reverse();"],
  ])("a rest parameter does not have the element alone where %s: its read has an item", (_, by) =>
    expect(other(by).filter((m) => m.startsWith("review parallel-writes f: `ctx.db.get(ys[0]!._id)` reads "))).toHaveLength(1));
  it.each([
    ["is put in", "ys[0] = DESK;"],
    ["is put in by a function", "fill(ys);"],
    ["is put in by another name", "const zs = ys; zs[0] = DESK;"],
    ["is put before the others", "ys.unshift(DESK);"],
    ["takes the place of one", "ys.splice(0, 1, DESK);"],
    ["is put in by a pattern", "[ys[0]] = [DESK];"],
    ["is put in by a loop", "for (ys[0] of [DESK]) break;"],
  ])("nor where another row %s: the function stays async", (_, by) => expect(other(by).filter((m) => m.startsWith("manual async-handler mutation f "))).toHaveLength(1));
  it("a table that is not known is not said to be another one", () => {
    const [item, ...more] = items("", 'const o: any = await ctx.db.get((d as any).other); await ctx.db.insert("audit", { note: o.body } as any); await ctx.db.insert("docs", { body: "a" } as any);');
    expect(more).toEqual([]);
    expect(item).toContain("reads a table that is not known here, which");
  });
});

describe("an item of a `Promise.all` that fails with no call in it", () => {
  const items = (second: string) => said({ "a.ts": `${HEAD}export const f = mutation({ args: {}, handler: async (ctx) => {
  try { await Promise.all([(async () => { await ctx.db.query("docs").first(); throw new Error("a"); })(), ${second}]); } catch (e) { return String(e); }
} });\n` }).items;
  it("is reported too", () => expect(items('(async () => { throw new Error("b"); })()').filter((m) => m.startsWith("review parallel-errors"))).toHaveLength(1));
  // (The list is not made then, and nothing waits for the first.)
  it("stays async where it fails as it is made", () => expect(items('(() => { throw new Error("b"); })()').filter((m) => m.startsWith("manual async-handler mutation f "))).toHaveLength(1));
});
