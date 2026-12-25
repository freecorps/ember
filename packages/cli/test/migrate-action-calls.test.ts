// `await ctx.runQuery(ref, args)` of an action beside a hash that becomes synchronous (#769). Convex runs what `ref` names elsewhere, and
// what it gives is a new value: nothing that it left running reaches the action. But the app here also writes a `ctx` of its own, whose
// `runQuery` leaves a call running, and by its type any `ctx.runQuery` may be that one. So it is asked where each `ctx` comes from.
import { beforeAll, describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";

const TOP = `import { httpAction } from "./_generated/server";
import type { FunctionReference } from "convex/server";
import { internal } from "./_generated/api";
const encoder = new TextEncoder();
const FACTS: FunctionReference<"query", "internal", { id: string }, { name: string; from: string }> = (internal as any).b.facts;
const MOVE: FunctionReference<"mutation", "internal", { id: string }, { name: string; from: string }> = (internal as any).b.move;
export const facts = internalQuery({ args: { id: v.string() }, handler: async (_ctx, args) => ({ name: args.id, from: "desk" }) });
const SEES = new Map<string, (x: unknown) => Promise<void>>();
const note = async (x: unknown) => { await SEES.get("a")!(x); };
const traced = (ctx: ActionCtx): ActionCtx => ({ ...ctx,
  async runQuery(r: any, a: any): Promise<any> { void note(a); return await ctx.runQuery(r, a); },
  async runMutation(r: any, a: any): Promise<any> { void note(a); return await ctx.runMutation(r, a); } });
`;
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;
const READ = `const got = await ctx.runQuery(FACTS, args); const tag = await hash_I(got.name); return { tag, from: got.from };`;
const ask = (body = READ, ctx = "ctx") => `export const ask_I = action({ args: { id: v.string() }, handler: async (${ctx}, args): Promise<unknown> => { ${body} } });`;
const told = (body: string) => `export const told_I = action({ args: { id: v.string() }, handler: async (ctx, args): Promise<unknown> => { ${body} } });`;
const askIn = (body = READ) => `async function askIn_I(ctx: ActionCtx, args: { id: string }): Promise<unknown> { ${body} }`;

const NONE: ReadonlyArray<readonly [string, string]> = [
  ["what it gave is read after the hash", ask()],
  ["what it was given is read after the hash", ask(READ.replace("got.from", "args.id"))],
  ["of an action that is a function", `export const ask_I = action(async (ctx, args: { id: string }): Promise<unknown> => { ${READ} });`],
  ["of an action whose handler is a method", `export const ask_I = action({ args: { id: v.string() }, async handler(ctx, args): Promise<unknown> { ${READ} } });`],
  ["of an action whose handler has a name", `const run_I = async (ctx: ActionCtx, args: { id: string }): Promise<unknown> => { ${READ} }; export const ask_I = action({ args: { id: v.string() }, handler: run_I });`],
  ["of an HTTP action", `export const ask_I = httpAction(async (ctx, request) => { const args = { id: request.url }; const got = await ctx.runQuery(FACTS, args); const tag = await hash_I(got.name); return Response.json({ tag, from: got.from }); });`],
  ["in a helper", `${askIn()} ${ask("return await askIn_I(ctx, args);")}`],
  ["in a helper of a helper", `${askIn()} const both_I = async (ctx: ActionCtx, args: { id: string }) => await askIn_I(ctx, args); ${ask("return await both_I(ctx, args);")}`],
  ["in a helper that calls itself", `async function askIn_I(ctx: ActionCtx, args: { id: string }, n: number): Promise<unknown> { if (n) return await askIn_I(ctx, args, n - 1); ${READ} } ${ask("return await askIn_I(ctx, args, 2);")}`],
  ["in a function in it", ask(`const go = async (): Promise<unknown> => { ${READ} }; return await go();`)],
  ["beside a helper that reads the `ctx`", `const who_I = async (ctx: ActionCtx) => await ctx.auth.getUserIdentity(); ${ask(`const me = await who_I(ctx); ${READ.replace("{ tag", "{ me, tag")}`)}`],
  ["beside a copy of the `ctx`", ask(`const own = { ...ctx, name: "a" }; ${READ.replace("{ tag", "{ by: own.name, tag")}`)],
  ["`runMutation`", ask(READ.replace("runQuery(FACTS", "runMutation(MOVE"))],
  ["of an action that another calls by its reference", `${ask()} ${told("return await ctx.runAction((internal as any).b.ask_I, args);")}`],
  ["with a `catch`", ask(READ.replace("ctx.runQuery(FACTS, args)", `ctx.runQuery(FACTS, args).catch(() => ({ name: "", from: "" }))`))],
];
const ITEM: ReadonlyArray<readonly [string, string]> = [
  ["a helper that is given another", `${askIn()} ${ask("return await askIn_I(ctx, args);")} ${told("return await askIn_I(traced(ctx), args);")}`],
  ["a helper that is given another by its name", `${askIn()} ${ask("return await askIn_I(ctx, args);")} ${told("const own = traced(ctx); return await askIn_I(own, args);")}`],
  ["a helper of a helper that is given another", `${askIn()} const both_I = async (ctx: ActionCtx, args: { id: string }) => await askIn_I(ctx, args); ${ask("return await both_I(ctx, args);")} ${told("return await both_I(traced(ctx), args);")}`],
  ["a helper that any module may call", `export ${askIn()}`],
  ["a helper that is handed over", `${askIn()} ${ask("return await askIn_I(ctx, args);")} export const all_I = [askIn_I];`],
  ["a function of a table", `const RUNS_I = { a: async (ctx: ActionCtx, args: { id: string }): Promise<unknown> => { ${READ} } }; ${ask("return await RUNS_I.a(ctx, args);")} ${told("return await RUNS_I.a(traced(ctx), args);")}`],
  ["a `ctx` of its own", ask(`const ctx = traced(given); ${READ}`, "given")],
  ["an action that the app calls with its own", `${ask()} ${told("return await (ask_I as any)(traced(ctx), args);")}`],
  ["an action that is handed over", `${ask()} export const all_I = [ask_I];`],
  ["a builder that makes the `ctx`", `const act_I = customAction(action, customCtx(async (ctx) => traced(ctx as any))); export const ask_I = act_I({ args: { id: v.string() }, handler: async (ctx, args): Promise<unknown> => { ${READ} } });`],
  ["what makes its arguments leaves a call", `const idOf_I = async (id: string) => { void note(id); return id; }; ${ask(READ.replace("args)", "{ id: await idOf_I(args.id) })"))}`],
];
// (An app where one of these is written may set any member of a `ctx`: it is another app.)
const SET: ReadonlyArray<readonly [string, string]> = [
  ["a method that is set there", ask(`ctx.runQuery = traced(ctx).runQuery; ${READ}`)],
  ["a method that is set by a pattern", ask(`[ctx.runQuery] = [traced(ctx).runQuery]; ${READ}`)],
  ["a method that `Object.assign` sets", ask(`Object.assign(ctx, traced(ctx)); ${READ}`)],
  ["a method that a helper sets", `const patch_I = (c: ActionCtx) => { c.runQuery = traced(c).runQuery; }; ${ask(`patch_I(ctx); ${READ}`)}`],
  ["a `ctx` that is set", ask(`ctx = traced(ctx); ${READ}`)],
];

describe("a call of Convex's own `ctx`, waited for before a hash", () => {
  const cases = [...NONE.map((r) => [...r, false] as const), ...[...ITEM, ...SET].map((r) => [...r, true] as const)];
  // A `let` of the module that the query sets: in Convex another isolate's, in Ember it may be the same one.
  const LAST = `let last = "a"; export const setting = internalQuery({ args: { id: v.string() }, handler: async (_ctx, args) => { last = args.id; return { name: "a", from: "b" }; } });
async function hashLast(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const askLast = action({ args: { id: v.string() }, handler: async (ctx, args): Promise<unknown> => { const got = await ctx.runQuery((internal as any).b.setting as typeof FACTS, args); const tag = await hashLast(got.name); return { tag, last }; } });\n`;
  let findings: Array<Awaited<ReturnType<typeof app>>["r"]["findings"][number]>;
  beforeAll(async () => {
    const isSet = (i: number) => i >= cases.length - SET.length;
    const text = (of: (i: number) => boolean) => cases.map(([, body], i) => (of(i) ? `${PRE(i)}${body}\n`.replace(/_I\b/g, `${i}`) : "")).join("");
    findings = [];
    for (const [name, own] of [["action-calls", text((i) => !isSet(i)) + LAST], ["action-calls-set", text(isSet)]] as const) findings.push(...(await app(name, `${HEAD}${TOP}${own}`, {}, true)).r.findings);
  });
  it.each(cases.map(([what, , isItem], i) => [isItem ? what : `no item: ${what}`, i, isItem] as const))("%s", (_, i, isItem) => {
    const items = findings.filter((f) => f.severity === "manual" && f.message.includes(`mutation add${i} `)).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringMatching(/is awaited \(b\.ts:\d+\) before .* is read, which /)] : []);
  });
  it("a variable of the module that the query sets has its own item", () => {
    expect(findings.filter((f) => f.severity === "manual" && f.message.startsWith("`last` ")).map((f) => f.message)).toEqual([expect.stringMatching(/^`last` outlives a call: one isolate of Ember serves several shards/)]);
  });
});
