// `ember migrate convex` (#245): a cache of Promises that a module keeps answers one tenant with what another loaded. What stays async in
// a query or a mutation has an item that names the cache; an action stays async anyway, and has none. So the cache has an item of its own
// (`module-state`) wherever no other one names it, by the items there are in the end.
import { describe, expect, it } from "vitest";
import { type Files, migrateFiles } from "./migrate-oracle.ts";

const HEAD = 'import { query, mutation, action, internalAction, httpAction, type QueryCtx } from "./_generated/server";\n';
const LOAD = "async function load(shelf: string): Promise<string> { return (await fetch(shelf)).url; }\n";
/** A query beside it, which has nothing to do with the cache. */
const SEE = "export const see = query({ args: {}, handler: async (ctx: QueryCtx) => (await ctx.db.query(\"books\").collect()).length });\n";
const CACHE = "const plans = new Map<string, Promise<string>>();\n";
const ASK = 'let plan = plans.get("plan"); if (!plan) { plan = load(shelf); plans.set("plan", plan); } return await plan;';
const does = (kind: string, name: string, body: string) => `export const ${name} = ${kind}({ args: {}, handler: async (ctx: any, { shelf }: { shelf: string }) => { ${body} } });\n`;
const http = (body: string) => `export const hook = httpAction(async (ctx, req) => { const shelf = await req.text(); ${body} });\n`;
const app = (body: string, files: Files = {}): Files => ({ "a.ts": `${HEAD}${LOAD}${SEE}${body}`, ...files });

/** Every item that a person has to look at, that names the cache `name`. */
const named = (files: Files, name = "plans") => migrateFiles(files).findings.filter((f) => f.severity !== "info" && f.message.includes(`\`${name}`)).map((f) => `${f.severity} ${f.code} ${f.file}:${f.line}`);

describe("a cache of a module that an action fills has one item", () => {
  const LINE = 4;
  const own = [`manual module-state a.ts:${LINE}`];
  const HELPER = `export async function planOf(shelf: string): Promise<string> { ${ASK} }\n`;
  const USE = 'import { planOf } from "./plans";\n';
  it.each<[string, Files, string[]?, string?]>([
    ["one that only an action asks", app(CACHE + does("action", "act", ASK))],
    ["an internal action", app(CACHE + does("internalAction", "act", ASK))],
    ["an `httpAction`", app(CACHE + http(ASK.replace("return await plan;", "return new Response(await plan);")))],
    ["two actions", app(CACHE + does("action", "act", ASK) + does("action", "other", ASK))],
    ["one of an app that has nothing but actions", { "a.ts": `${HEAD}${LOAD}${CACHE}${does("action", "act", ASK)}` }, ["manual module-state a.ts:3"]],
    ["one that a factory makes as the module loads", app(`const planner = () => { ${CACHE.trim()} return async (shelf: string) => { ${ASK} }; };\nconst planOf = planner();\n${does("action", "act", "return await planOf(shelf);")}`)],
    ["one that is asked whole", app(CACHE + does("action", "act", 'plans.set("plan", load(shelf)); return await Promise.all([...plans.values()]);'))],
    ["a member of a variable", app("let kept: { plan: Promise<string> } | null = null;\n" + does("action", "act", 'if (!kept) kept = { plan: load("") }; const was = kept.plan; kept.plan = load(shelf); return await was;')), own, "kept"],
    ["a member of a constant", app('const kept: { plan?: Promise<string> } = {};\n' + does("action", "act", "return await (kept.plan ??= load(shelf));")), own, "kept"],
    ["a helper of the same file", app(CACHE + HELPER + does("action", "act", "return await planOf(shelf);"))],
    ["a helper of another file", app(USE + does("action", "act", "return await planOf(shelf);"), { "plans.ts": LOAD + CACHE + HELPER }), ["manual module-state plans.ts:2"]],
    ["a helper behind another", app(USE + does("action", "act", "return await second(shelf);") + "const second = async (shelf: string) => (await planOf(shelf)).trim();\n", { "plans.ts": LOAD + CACHE + HELPER }), ["manual module-state plans.ts:2"]],
    ["a helper that is handed on", app(USE + does("action", "act", "return await Promise.all([shelf].map(planOf));"), { "plans.ts": LOAD + CACHE + HELPER }), ["manual module-state plans.ts:2"]],
    ["a method of a table of functions", app(CACHE + `const TOOLS = { plan: async (shelf: string) => { ${ASK} } };\n` + does("action", "act", "return await TOOLS.plan(shelf);"))],
  ])("%s", (_name, files, items = own, name = "plans") => expect(named(files, name)).toEqual(items));

  const IN_ROW = 'let row = plans.get("plan"); if (!row) { row = ctx.db.get(shelf as any); plans.set("plan", row); } return await row;';
  const ROWS = CACHE.replace("Promise<string>", "Promise<any>");
  it.each<[string, Files, string[]]>([
    ["a mutation alone, whose own item names it", app(ROWS + does("mutation", "put", IN_ROW)), ["manual async-handler a.ts:5"]],
    ["an action and a mutation", app(ROWS + does("mutation", "put", IN_ROW) + does("action", "act", ASK)), ["manual async-handler a.ts:5"]],
    ["an action, beside a mutation that has its item for something else", app(CACHE + does("mutation", "put", 'return (await fetch("x")).status;') + does("action", "act", ASK)), own],
    ["one of two caches, where the mutation has the other", app(CACHE + does("action", "act", ASK) + ROWS.replace("plans", "rows") + does("mutation", "put", IN_ROW.replaceAll("plans", "rows"))), own],
    ["one that only an item to review names", app(ROWS + does("query", "rows", `const rowOf = async (shelf: string) => { ${IN_ROW} }; const all = [rowOf]; return all.length;`)), [...own, "review async-callback a.ts:5"]],
    ["one that is kept by something else that is an object", app(`const plans = new WeakMap<object, Promise<string>>();\nconst KEY = {};\n${does("action", "act", "let plan = plans.get(KEY); if (!plan) { plan = load(shelf); plans.set(KEY, plan); } return await plan;")}`), own],
  ])("%s", (_name, files, items) => expect(named(files)).toEqual(items));
});

describe("and none", () => {
  it.each<[string, Files]>([
    ["one that is made in the call", app(does("action", "act", CACHE + ASK))],
    ["one that becomes a cache of values, in a query", app(`async function rowOf(ctx: QueryCtx, plans: Map<string, Promise<any>>, id: string) { let row = plans.get(id); if (!row) { row = ctx.db.get(id as any); plans.set(id, row); } return await row; }\n${does("query", "rows", "const plans = new Map<string, Promise<any>>(); return [await rowOf(ctx, plans, shelf), await rowOf(ctx, plans, shelf)];")}`)],
    ["one that is kept by `ctx`", app(`const plans = new WeakMap<object, Promise<string>>();\n${does("action", "act", "let plan = plans.get(ctx); if (!plan) { plan = load(shelf); plans.set(ctx, plan); } return await plan;")}`)],
    ["one that a helper keeps by an action's `ctx`", { "a.ts": app("")["a.ts"]!.replace("QueryCtx }", "QueryCtx, type ActionCtx }") + `const plans = new WeakMap<object, Promise<string>>();\nasync function planOf(ctx: ActionCtx, shelf: string) { let plan = plans.get(ctx); if (!plan) { plan = load(shelf); plans.set(ctx, plan); } return await plan; }\n${does("action", "act", "return await planOf(ctx, shelf);")}` }],
    ["one of a helper that nothing names", app("", { "plans.ts": `${LOAD}${CACHE}export async function planOf(shelf: string): Promise<string> { ${ASK} }\n` })],
    ["one of a test", app("", { "plans.test.ts": `${LOAD}${CACHE}export async function planOf(shelf: string): Promise<string> { ${ASK} }\n` })],
  ])("%s", (_name, files) => expect(named(files)).toEqual([]));
});
