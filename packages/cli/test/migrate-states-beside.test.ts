// What is built without the builder that keeps a value, beside it (trigger-writes.ts, `stateReadsItems`): `put` reads `ctx.touched?.`, which such a function
// does not have in Convex. `ctx.txn.get` is there in every mutation, so the item names each one whose `ctx` comes to `put`, or goes where that is not known.
import { describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";
import { BOXES, boxes, INDEX, input, lend, MIXED, PRE, TRIGGER } from "./migrate-states-app.ts";

const PUT = `const skip = (_: any): void => {};\nconst put = (ctx: MutationCtx & { touched?: Set<string> }): void => { ctx.touched?.add("n"); };\nlet count = 0;`;
let n = 0;
/** Who the item names. */
const named = async (more: string, pre = "", from = "", files: Record<string, string> = {}, imports = ""): Promise<string | undefined> => {
  const a = await app(`beside-${++n}`, `${HEAD}${imports}\n${from ? boxes(from) : ""}${PRE}${lend(input(), `${TRIGGER}\n${INDEX}\n${PUT}\n${pre}`, "put(ctx);")}${more}\n`, { ...files, ...(from ? BOXES : {}) }, true);
  expect(a.r.findings.filter((f) => f.code === "custom-builder" && f.message.startsWith("lend ("))).toEqual([]);
  const items = a.r.findings.filter((f) => f.code === "txn-state" && f.severity === "manual");
  expect(items.length).toBeLessThan(2);
  return items[0] && /keeps what it puts there|is flushed/.test(items[0].message) ? items[0].message.replace(/^.*?(?:keeps what it puts there|is flushed): /s, "").replace(/ \(b\.ts:\d+(: look for what calls it)?\)/g, "").replace(/\. (?:A query|Decide).*$/s, "") : items[0]?.message;
};
const plain = (use: string) => `export const plainFn = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { ${use} return 1; } });`;
const COMES = "`plainFn`";
const MAY = "`plainFn`, whose `ctx` goes where it is not followed";

describe("a mutation of the plain builder", () => {
  it.each<[way: string, use: string, names: string | undefined, pre?: string, from?: string]>([
    ["calls it", "put(ctx);", COMES],
    ["calls one of two", "(count ? skip : put)(ctx);", COMES],
    ["calls one of two, by a name", "const f = count ? skip : put; f(ctx);", COMES],
    ["calls it by `.call`", "put.call(null, ctx);", COMES],
    ["calls it by `.bind`", "put.bind(null, ctx)();", MAY],
    ["calls a name that is assigned", "run2(ctx);", MAY, "let run2 = skip;\nrun2 = put;"],
    ["gives a list", "for (const c of [ctx]) put(c);", MAY],
    ["gives what a function gives back", "put(same(ctx));", COMES, "const same = <T,>(x: T): T => x;"],
    ["gives what a generator gives", "for (const c of each(ctx)) put(c);", MAY, "function* each(c: MutationCtx) { yield c; }"],
    ["gives what a callback gives back", "[1].map(() => ctx).forEach((c) => put(c));", MAY],
    ["gives what it threw", "try { throw ctx; } catch (c) { put(c as any); }", MAY],
    ["gives `arguments`", "via(ctx);", MAY, "function via(..._: any[]): void { put(arguments[0]); }"],
    ["gives it by a tag", "tag`${ctx}`;", MAY, "const tag = (_: any, c: any): void => { put(c); };"],
    ["gives what a getter answers", "put(holder(ctx).c);", MAY, "const holder = (c: MutationCtx) => ({ get c() { return c; } });"],
    ["gives it through a name of the module", "all.c = ctx; put(all.c);", MAY, "const all: any = {};"],
    ["gives it through a name of the function around", "let c: any; const set = (x: any): void => { c = x; }; set(ctx); put(c);", MAY],
    ["gives it through a `Map`", `all.set("a", ctx); put(all.get("a"));`, MAY, "const all = new Map<string, any>();"],
    ["gives it in `this`", "const o = { ctx, go(): void { put(this.ctx); } }; o.go();", MAY],
    ["gives it in a class", "new Desk(ctx).go();", MAY, "class Desk { c: MutationCtx; constructor(c: MutationCtx) { this.c = c; } go(): void { put(this.c); } }"],
    ["calls it through the global object", "(globalThis as any).put(ctx);", MAY, "(globalThis as any).put = put;"],
    ["gives both to a package", "run({ ctx, fn: put });", `a function given to \`run\`, ${MAY}`, "", "run"],
    ["gives what a package gives back", "put(box(ctx).value);", MAY, "", "box"],
    ["gives what a package gives back, by no type of it", "put(hide(ctx) as MutationCtx);", MAY, "", "hide"],
    ["gives what a class of a package gives back", "put(new Box(ctx).get());", MAY, "", "Box"],
    ["calls what a package made of it", "TOOLS.put(ctx);", `a function given to \`wrap\`, ${MAY}`, "const TOOLS = wrap({ put });", "wrap"],
    ["calls a package that was given it", "emit(ctx);", `a function given to \`onEvent\`, ${MAY}`, "onEvent((c: any) => { put(c); });", "emit, onEvent"],
    ["sends it through Node", `bus.emit("lent", ctx);`, MAY, `import { EventEmitter } from "node:events";\nconst bus = new EventEmitter();\nbus.on("lent", (c: any) => { put(c); });`],
    ["is beside what Node is given", "skip(ctx);", undefined, `import { createHash } from "node:crypto";\nexport const digest = (text: any): string => createHash("sha256").update(text).digest("hex");`],
    ["gives it to a package that only takes it", `limiter.limit(ctx, "n");`, undefined, "const limiter = new Limiter({});", "Limiter"],
    ["does not call it", `skip(ctx); await other(ctx); await ctx.db.insert("audit", { by: "n" });`, undefined, `const other = async ({ db }: MutationCtx) => { await db.insert("audit", { by: "o" }); };`],
  ])("%s", async (_, use, names, pre, from) => void expect(await named(plain(use), pre, from)).toBe(names), 60_000);
});

describe("another builder, that keeps nothing", () => {
  const other = (custom: string) => `const other = customMutation(mutation, ${custom});\nexport const plainFn = other({ args: { id: v.id("docs") }, handler: async () => 1 });`;
  it.each([
    ["in its own function", "{ args: {}, input: async (ctx) => { put(ctx); return { ctx: {}, args: {} }; } }"],
    ["in its `customCtx`", "customCtx(async (ctx) => { put(ctx); return {}; })"],
    ["in its `onSuccess`", "{ args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: () => { put(ctx); } }) }"],
    ["in its `onSuccess`, by the parameter", "{ args: {}, input: async () => ({ ctx: {}, args: {}, onSuccess: ({ ctx }: any) => { put(ctx); } }) }"],
    ["in a function it adds", "{ args: {}, input: async (ctx) => ({ ctx: { go: () => put(ctx) }, args: {} }) }"],
  ])("%s", async (_, custom) => void expect(await named(other(custom))).toBe("`other`"), 60_000);
});

describe("a builder that is not called by its name", () => {
  const FN = `{ args: { id: v.id("docs") }, handler: async (ctx: any) => { put(ctx); return 1; } }`;
  const B = (use: string) => `what is defined through \`${use}\``;
  const UNSEEN = "may have one: write what it is given in place), whose `ctx` goes where it is not followed";
  const READ = "`plainFn`, whose handler is not followed";
  it.each<[string, string, string, pre?: string, from?: string, files?: Record<string, string>]>([
    ["in a record", `const B = { m: mutation };\nexport const plainFn = B.m(${FN});`, B("m: mutation")],
    ["in a record of another file", `export const plainFn = B.m(${FN});`, B("m: mutation"), `import { B } from "./more";`, "", { "more.ts": `import { mutation } from "./_generated/server";\nexport const B = { m: mutation };\n` }],
    ["in a list", `const [B] = [mutation];\nexport const plainFn = B!(${FN} as any);`, B("[mutation]")],
    ["one of two", `const B = count ? internalQuery : mutation;\nexport const plainFn = B(${FN} as any);`, B("count ? internalQuery : mutation")],
    ["by `.call`", `export const plainFn = mutation.call(null, ${FN});`, B("mutation.call")],
    ["exported by another file, with another name", `export const plainFn = mm(${FN});`, "what is defined through `mm(", `import { mm } from "./more";`, "", { "more.ts": `export { mutation as mm } from "./_generated/server";\n` }],
    ["taken out of the module", `const { mutation: m } = server;\nexport const plainFn = m(${FN});`, B("server"), `import * as server from "./_generated/server";`],
    ["in a class", `class Desk { static m = mutation; }\nexport const plainFn = Desk.m(${FN});`, B("static m = mutation;")],
    ["the default of a parameter", `const def = (d: any, m = mutation) => m(d);\nexport const plainFn = def(${FN});`, B("m = mutation")],
    ["put in a record later", `const defs: any = {};\ndefs.a = mutation;\nexport const plainFn = defs.a(${FN});`, B("defs.a = mutation")],
    ["given to a package that gives it back", `const B = wrap(mutation);\nexport const plainFn = B(${FN});`, B("wrap(mutation)"), "", "wrap"],
    ["given to a package that defines with it", `export const plainFn = define(mutation, ${FN});`, "what is defined through `define(mutation, ", "", "define"],
    ["with a handler that something after it has", `const base: any = { handler: async (ctx: any) => { put(ctx); return 1; } };\nexport const plainFn = mutation({ args: { id: v.id("docs") }, handler: async () => 1, ...base });`, READ],
    ["a function that a package runs", `export const pool = new Pool({}, { onComplete: async (ctx: any, _job) => { put(ctx); } });`, "a function given to `new Pool`", "", "Pool"],
    ["a function that a package is called with", `onNamed("n", (c: any) => { put(c); });`, "a function given to `onNamed`", "", "onNamed"],
    ["one that is assigned again", `let run2 = (c: any): void => { skip(c); };\nrun2 = (c: any) => { put(c); };\nonNamed("n", run2);`, "a function given to `onNamed`", "", "onNamed"],
    ["the same, in a `let`", `let options: PoolOptions = { onComplete: (ctx: any) => { put(ctx); } };\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool, type PoolOptions"],
    ["in a `let` of any type", `let options: any = { onComplete: (ctx: any) => { put(ctx); } };\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool"],
    ["in a `let` that gets it later", `let options: PoolOptions;\noptions = { onComplete: (ctx: any) => { put(ctx); } };\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool, type PoolOptions"],
    ["put in a constant later", `const options: any = {};\noptions.onComplete = (ctx: any) => { put(ctx); };\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool"],
    ["in a parameter", `const make = (options: PoolOptions) => new Pool({}, options);\nexport const pool = make({ onComplete: (ctx: any) => { put(ctx); } });`, UNSEEN, "", "Pool, type PoolOptions"],
    ["in a copy", `const options = Object.assign({}, { onComplete: (ctx: any) => { put(ctx); } } as PoolOptions);\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool, type PoolOptions"],
    ["in a copy, in a `let`", `let options = Object.assign({}, { onComplete: (ctx: any) => { put(ctx); } } as PoolOptions);\nexport const pool = new Pool({}, options);`, "a function given to `new Pool`", "", "Pool, type PoolOptions"],
    ["in a copy of a parameter", `const make = (o: PoolOptions) => new Pool({}, Object.assign({}, o));\nexport const pool = make({ onComplete: (ctx: any) => { put(ctx); } });`, UNSEEN, "", "Pool, type PoolOptions"],
    ["frozen", `const o: PoolOptions = { onComplete: (ctx: any) => { put(ctx); } };\nexport const pool = new Pool({}, Object.freeze(o));`, "a function given to `new Pool`", "", "Pool, type PoolOptions"],
    ["in a `Map` that is made with it", `const all = new Map<string, PoolOptions>([["a", { onComplete: (ctx: any) => { put(ctx); } }]]);\nexport const pool = new Pool({}, all.get("a")!);`, UNSEEN, "", "Pool, type PoolOptions"],
    ["in a `Map` that gets it", `const all = new Map<string, PoolOptions>();\nall.set("a", { onComplete: (ctx: any) => { put(ctx); } });\nexport const pool = new Pool({}, all.get("a")!);`, UNSEEN, "", "Pool, type PoolOptions"],
    ["in the values of a record", `const all: Record<string, PoolOptions> = { a: { onComplete: (ctx: any) => { put(ctx); } } };\nexport const pool = new Pool({}, Object.values(all)[0]!);`, UNSEEN, "", "Pool, type PoolOptions"],
    ["through another package", `const o: PoolOptions = { onComplete: (ctx: any) => { put(ctx); } };\nexport const pool = new Pool({}, defaults(o, { name: "a" }));`, "a function given to `new Pool`", `import { defaults } from "mixed";`, "Pool, type PoolOptions", MIXED],
    ["in an object with a member that a `ctx` has too", `const make = (o: PoolOptions & { storage?: string }) => new Pool({}, o);\nexport const pool = make({ onComplete: (ctx: any) => { put(ctx); } });`, UNSEEN, "", "Pool, type PoolOptions"],
    ["taken out of an object", `const { options } = { options: { onComplete: (ctx: any) => { put(ctx); } } as PoolOptions };\nexport const pool = new Pool({}, options);`, UNSEEN, "", "Pool, type PoolOptions"],
    ["in a parameter that declares less", `const settings = { name: "a", onComplete: (ctx: any) => { put(ctx); } };\nconst make = (o: { name: string }) => new Pool({}, o as any);\nexport const pool = make(settings);`, "a function given to `new Pool`", "", "Pool"],
    ["in what a function returns, declared as less", `const make = (): { name: string } => ({ name: "a", onComplete: (ctx: any) => { put(ctx); } } as any);\nonHit(make());`, UNSEEN, "", "onHit"],
    ["put there by `Object.assign`", `const options: PoolOptions = {} as any;\nObject.assign(options, { onComplete: (ctx: any) => { put(ctx); } });\nexport const pool = new Pool({}, options);`, UNSEEN, "", "Pool, type PoolOptions"],
    ["a member of a function", `function hook(): void {}\nhook.onHit = (ctx: any) => { put(ctx); };\nonHit(hook);`, "a function given to `onHit`", "", "onHit"],
    ["in a class", `class Desk { onHit = (ctx: any) => { put(ctx); }; }\nonHit(new Desk());`, UNSEEN, "", "onHit"],
    ["the package's function as a value", `const hooks = [{ onHit: (ctx: any) => { put(ctx); } }];\nhooks.forEach(onHit);`, "a function given to `onHit` (it is used as a value: call it in place)", "", "onHit"],
    ["in another file", `export const pool = new Pool({}, options);\nexport function putNow(c: any): void { put(c); }`, "a function given to `new Pool`", `import { options } from "./wiring";`, "Pool, type PoolOptions", { "wiring.ts": `import type { PoolOptions } from "boxes";\nimport { putNow } from "./b";\nexport const options: PoolOptions = { onComplete: (ctx: any) => { putNow(ctx); } };\n` }],
  ])("%s", async (_, more, names, pre, from, files) => {
    const said = await named(more, "", from, files, pre);
    // (`one of two` is a use of each.)
    expect([...new Set(said!.split(/, (?=what is|`)/))].join(", ")).toContain(names);
  }, 60_000);
  // (Its handler has an item of its own: this is said there, and not twice.)
  it.each([
    ["with a handler that something made", `const logged = (f: any) => async (ctx: any, args: any) => f(ctx, args);\nexport const plainFn = mutation({ args: {}, handler: logged(async (ctx: any) => { put(ctx); return 1; }) });`],
    ["with a handler that is set again", `let run2 = async (_: any): Promise<number> => 1;\nrun2 = async (ctx: any) => { put(ctx); return 1; };\nexport const plainFn = mutation({ args: { id: v.id("docs") }, handler: run2 });`],
    ["a function that one of the app defines with", `const def = (_: string, fn: any) => mutation({ args: { id: v.id("docs") }, handler: fn });\nexport const plainFn = def("n", async (ctx: any) => { put(ctx); return 1; });`],
  ])("%s: said in the item it has", async (_, more) => {
    const a = await app(`beside-${++n}`, `${HEAD}${PRE}${lend(input(), `${TRIGGER}\n${INDEX}\n${PUT}`, "put(ctx);")}${more}\n`, {}, true);
    expect(a.r.findings.filter((f) => f.code === "txn-state" && f.severity === "manual")).toEqual([]);
    expect(a.r.findings.filter((f) => f.code === "unread-handler").map((f) => f.message)).toEqual([expect.stringContaining("and may come to a read of it: it had none, and now it has one")]);
  }, 60_000);
  it("is named once, with where to look", async () => {
    const said = async (more: string, from = "") => {
      const a = await app(`beside-${++n}`, `${HEAD}${from ? boxes(from) : ""}${PRE}${lend(input(), `${TRIGGER}\n${INDEX}\n${PUT}`, "put(ctx);")}${more}\n`, from ? BOXES : {}, true);
      return a.r.findings.find((f) => f.code === "txn-state" && f.severity === "manual")!.message;
    };
    expect(await said(`const B = { m: mutation };\nexport const plainFn = B.m(${FN});`)).toMatch(/: what is defined through `m: mutation` \(b\.ts:\d+: look for what calls it\)\. /);
    const once = await said(`export const plainFn = define(mutation, ${FN});`, "define");
    expect(once).toMatch(/: what is defined through `define\(mutation, [^`]*` \(b\.ts:\d+\)\. /);
    expect(once).not.toContain("a function given to");
  }, 60_000);
  it("the item about the triggers names it too", async () => {
    const a = await app(`beside-${++n}`, `${HEAD}${PRE}${TRIGGER.replace("ctx.touched.add(change.newDoc!.body)", `await ctx.db.insert("audit", { by: "t" })`)}\nexport const wrapped = customMutation(mutation, customCtx(triggers.wrapDB));\nconst B = { m: mutation };\nexport const plainFn = B.m({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "b" }); return 1; } });\n`, {}, true);
    expect(a.r.findings.filter((f) => f.code === "trigger-builder" && f.severity === "manual").map((f) => f.message)).toEqual([expect.stringMatching(/^(?=.*This may write to a table)(?=.*what is defined through `m: mutation` \(b\.ts:\d+: look for what calls it\))/)]);
  }, 60_000);
  // (Of `mutation` what is defined with it is named. Of these it is not: what the function writes is.)
  it.each<[string, string, isMade?: true]>([
    ["a query's builder", "define(query, "],
    ["an action's", "define(action, "],
    ["one that wraps its `ctx`", "define(wrapped, "],
    ["a mutation's", "define(mutation, ", true],
  ])("a function given to a package beside %s is followed", async (_, call, isMade) => {
    const a = await app(`beside-${++n}`, `${HEAD}${boxes("define")}${PRE}${TRIGGER.replace("ctx.touched.add(change.newDoc!.body)", `await ctx.db.insert("audit", { by: "t" })`)}\nexport const wrapped = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const made = ${call}{ onComplete: async (ctx: any) => { await ctx.db.insert("docs", { body: "b" }); } });\n`, BOXES, true);
    const [item] = a.r.findings.filter((f) => f.code === "trigger-builder").map((f) => [f.severity, /do(?:es)?: (.*?)\. Decide/.exec(f.message)?.[1]]);
    expect(item).toEqual(["manual", expect.stringMatching(isMade ? /^what is defined through `define\(mutation, [^`]*` \(b\.ts:\d+\)$/ : /^a function given to `define` \(b\.ts:\d+\)$/)]);
  }, 60_000);
  it("says nothing of one that leads to definitions only", async () => {
    const more = `const base = mutation;\nconst withRole = (role: string) => customMutation(base, customCtx(async () => ({ role })));\nexport const plainFn = withRole("a")({ args: {}, handler: async (ctx) => { await ctx.db.insert("audit", { by: ctx.role }); return 1; } });`;
    expect(await named(more)).toBeUndefined();
  }, 60_000);
});
