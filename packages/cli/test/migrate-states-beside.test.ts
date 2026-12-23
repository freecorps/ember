// What is built without the builder that keeps a value, beside it (trigger-writes.ts, `stateReadsItems`): `put` reads `ctx.touched?.`, which such a function
// does not have in Convex. `ctx.txn.get` is there in every mutation, so the item names each one whose `ctx` comes to `put`, or goes where that is not known.
import { describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";
import { BOXES, boxes, INDEX, input, lend, PRE, TRIGGER } from "./migrate-states-app.ts";

const PUT = `const skip = (_: any): void => {};\nconst put = (ctx: MutationCtx & { touched?: Set<string> }): void => { ctx.touched?.add("n"); };\nlet count = 0;`;
let n = 0;
/** Who the item names. */
const named = async (more: string, pre = "", from = ""): Promise<string | undefined> => {
  const a = await app(`beside-${++n}`, `${HEAD}${from ? boxes(from) : ""}${PRE}${lend(input(), `${TRIGGER}\n${INDEX}\n${PUT}\n${pre}`, "put(ctx);")}${more}\n`, from ? BOXES : {}, true);
  expect(a.r.findings.filter((f) => f.code === "custom-builder" && f.message.startsWith("lend ("))).toEqual([]);
  const items = a.r.findings.filter((f) => f.code === "txn-state" && f.severity === "manual");
  expect(items.length).toBeLessThan(2);
  return items[0] && /keeps what it puts there|is flushed/.test(items[0].message) ? items[0].message.replace(/^.*?(?:keeps what it puts there|is flushed): /s, "").replace(/ \(b\.ts:\d+\)/g, "").replace(/\. (?:A query|Decide).*$/s, "") : items[0]?.message;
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
    ["gives both to a package", "run({ ctx, fn: put });", MAY, "", "run"],
    ["gives what a package gives back", "put(box(ctx).value);", MAY, "", "box"],
    ["gives what a package gives back, by no type of it", "put(hide(ctx) as MutationCtx);", MAY, "", "hide"],
    ["gives what a class of a package gives back", "put(new Box(ctx).get());", MAY, "", "Box"],
    ["calls what a package made of it", "TOOLS.put(ctx);", MAY, "const TOOLS = wrap({ put });", "wrap"],
    ["calls a package that was given it", "emit(ctx);", MAY, "onEvent((c: any) => { put(c); });", "emit, onEvent"],
    ["gives it to a package that only takes it", `limiter.limit(ctx, "n");`, undefined, "const limiter = new Limiter({});", "Limiter"],
    ["does not call it", `skip(ctx); await other(ctx); await ctx.db.insert("audit", { by: "n" });`, undefined, `const other = async ({ db }: MutationCtx) => { await db.insert("audit", { by: "o" }); };`],
  ])("%s", async (_, use, names, pre, from) => void expect(await named(plain(use), pre, from)).toBe(names), 60_000);
  it("has a handler that something made", async () => void expect(await named(`export const plainFn = mutation({ args: {}, handler: logged(async (ctx: any) => { put(ctx); return 1; }) });`, "const logged = (f: any) => async (ctx: any, args: any) => f(ctx, args);")).toBe("`plainFn`, whose handler is not followed"), 60_000);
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
