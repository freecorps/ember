// `ember migrate convex` (#238): a record of rules, some of which wait; a memo whose loads are judged one by one; the error
// of a failed load under another name. Each has rows that convert (compared with the original by convex-sim.ts), and rows
// that stay or that keep the failed load.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber } from "./convex-sim.ts";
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
const ARGS = "{ ids, id }: { ids: ItemId[]; id: ItemId }";
const f = (body: string, kind = "mutation", name = "f") => `export const ${name} = ${kind}({ args: {}, handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, ${ARGS}) => {\n  ${body}\n} });\n`;
let seq = 0;
function run(source: string) {
  const dir = join(TMP, `migrate-run-shapes-${process.pid}-${seq++}`, "convex");
  mkdirSync(join(dir, "_generated"), { recursive: true });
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
const HELPERS = { "./_generated/server": { query: builder, mutation: builder, action: builder }, "convex-helpers/server/customFunctions": { customMutation: () => builder, customCtx: builder }, "convex-helpers/server/triggers": { Triggers: class {} }, "some-errors": { told: (e: Error) => e.message } };
/** The converted `f` against the original: rows that are there, that are missing, that are asked for twice. */
async function converts(source: string): Promise<string> {
  const { out, why } = run(source);
  expect(why).toBe("");
  expect(out).toMatch(/export const f = \w+\(\{ args: \{\}, handler: \(ctx/);
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c", "items:x", "items:a"], []])
    for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "f", HELPERS), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f", HELPERS), { ids, id }, rows));
  return out;
}
/** What converts since the failed load is kept, as Convex keeps its Promise: each that asks again gets the same error. */
async function keeps(source: string): Promise<void> {
  expect(await converts(source)).toMatch(/\b(k|emberK)eep\(\(\) => /);
}
/** What stays async, which Ember refuses to run, with an item that says why. */
function stays(source: string, why: RegExp): void {
  const r = run(source);
  expect(r.why).toMatch(why);
  expect(r.out).toMatch(/export const f = \w+\(\{ args: \{\}, handler: async/);
}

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
  it.each<[string, string]>([
    ["its table is written in the loop", loop({ more: LOGS, inTry: 'await ctx.db.patch(id, { name: "x" });' })],
    ["its table is written after the loop, and it is loaded again", loop({ more: LOGS, after: 'await ctx.db.insert("items", { name: "x" }); for (const k of ids) { try { out.push(await known(ctx, k)); } catch { out.push("!"); } }' })],
    ["another one, whose table is written, is caught too", loop({ more: LOGS, after: 'try { out.push(String(await logsOf(ctx))); } catch {} await ctx.db.insert("logs", { name: "x" }); try { out.push(String(await logsOf(ctx))); } catch {}' })],
  ])("%s: keeps", async (_, source) => {
    await keeps(source);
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
    // (The first line alone: the others name lines of the code, which is written again.)
    ["taken apart by a helper", caught("out.push(told(e as Error));", "const told = ({ stack }: Error) => stack?.split(\"\\n\")[0];\n")],
    ["written to by a helper", caught("told(e as Error); out.push((e as Error).message);", 'function told(e: Error) { e.message += "!"; }\n')],
    ["given to a package", caught("out.push(told(e));", 'import { told } from "some-errors";\n')],
    ["written as text by a class of its own", caught("out.push((e as Error).toString());", "class Odd extends Error { n = 0; toString() { return String(++this.n); } }\nexport const odd = () => new Odd();\n")],
  ])("%s: keeps", async (_, source) => {
    await keeps(source);
  });
});
