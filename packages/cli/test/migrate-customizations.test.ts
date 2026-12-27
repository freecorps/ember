// The customizations of convex-helpers that a constant holds, that have an `onSuccess`, or that fire triggers (#240,
// docs/design/txn-state.md §2 "What A2 converts"). Each app runs twice, as migrate-builders.test.ts says: what a converted
// function answers and writes is what the original does, or it refuses.
import { anyApi, seededRandom } from "@freecorps/ember-server";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { app, compare, HEAD, holes, outcome, REFUSED, type App, type Call } from "./migrate-app.ts";

const reasons = (r: MigrateResult, builder: string) => r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;
const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
/** A loan is written by the handler, and read back. */
const LEND = `async (ctx: any, { id }: any) => { const book = await ctx.db.get(id); if (!book) throw new Error("missing"); await ctx.db.insert("docs", { body: "lent" }); return [book.body, ctx.reader ?? null]; }`;
const READ = `async (ctx: any, { id }: any) => { const book = await ctx.db.get(id); if (!book) throw new Error("missing"); return [book.body, ctx.reader ?? null]; }`;

interface Shape {
  is: string;
  stops?: RegExp;
  pre?: string;
  /** What the function declares besides `id`, and what the caller sends. */
  args?: string;
  sent?: Record<string, unknown>;
  handler?: string;
  /** No `args` in the definition. */
  bare?: true;
}
const kindOf = (s: Shape): Call["kind"] => (/^customAction/.test(s.is) ? "action" : /^customMutation/.test(s.is) ? "mutation" : "query");
const handlerOf = (s: Shape) => s.handler ?? { query: READ, mutation: LEND, action: `async (ctx: any) => ["secret", ctx.reader ?? null]` }[kindOf(s)];
async function run(name: string, shapes: Record<string, Shape>, head = "", files: Record<string, string> = {}) {
  const all = Object.entries(shapes);
  const pre = all.map(([, s]) => s.pre ?? "").filter(Boolean);
  const isImport = (p: string) => p.startsWith("import ");
  const a = await app(
    name,
    `${HEAD}import { NoOp } from "convex-helpers/server/customFunctions";\n${pre.filter(isImport).join("\n")}\n${head}\n${pre.filter((p) => !isImport(p)).join("\n")}\n${all.map(([n, s]) => `export const ${n} = ${s.is};\nexport const ${n}Fn = ${n}({ ${s.bare ? "" : `args: { id: v.id("docs"), ${s.args ?? ""} }, `}handler: ${handlerOf(s)} } as any);`).join("\n")}\n`,
    files,
  );
  const out = await compare(a, all.map(([n, s]) => ({ fn: `${n}Fn`, kind: kindOf(s), ...(s.sent ? { args: s.sent } : {}) })));
  expect(holes(out)).toEqual({});
  // (All of what is wrong, at once.)
  const wrong: Record<string, unknown> = {};
  for (const [n, s] of all) {
    const { original, converted } = out[`${n}Fn`]!;
    const why = reasons(a.r, n);
    const right = s.stops ? !!why && s.stops.test(why) && converted.every((c) => c === REFUSED) : !why && JSON.stringify(converted) === JSON.stringify(original);
    if (!right || !("value" in original[1]!)) wrong[n] = { why, original, converted };
  }
  expect(wrong).toEqual({});
  return { a, out };
}

/** What an `onSuccess` leaves: a row that says who lent, and what the handler answered. */
const AUDIT = `await ctx.db.insert("audit", { by: "lent" });`;
const hooked = (onSuccess: string, params = "ctx, args", args = "{}") => `customMutation(mutation, { args: ${args}, input: async (${params}) => { ${SIGNED} return { ctx: { reader: 1 }, args: {}, onSuccess: ${onSuccess} }; } })`;

const SHAPES: Record<string, Shape> = {
  // Where the customization is.
  named: { is: `customMutation(mutation, desk)`, pre: `const desk = { args: {}, input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } };` },
  namedInput: { is: `customMutation(mutation, desk2)`, pre: `const opens = async (ctx: MutationCtx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; };\nconst desk2 = { args: {}, input: opens };` },
  shorthand: { is: `customQuery(query, { args: {}, input })`, pre: `async function input(ctx: QueryCtx) { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; }` },
  method: { is: `customQuery(query, { args: {}, async input(ctx) { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } })` },
  namedMethod: { is: `customQuery(query, desk3)`, pre: `const desk3 = { args: { card: v.string() }, async input(ctx: QueryCtx, { card }: { card: string }) { ${SIGNED} return { ctx: { reader: card }, args: {} }; } };`, sent: { card: "c1" } },
  imported: { is: `customQuery(query, shelf)`, pre: `import { shelf } from "./desks";` },
  importedAgain: { is: `customMutation(mutation, shelf)` },
  identity: { is: `customQuery(query, customCtxAndArgs({ args: {}, input: async (ctx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } }))` },
  identityNamed: { is: `customQuery(query, desk4)`, pre: `const desk4 = customCtxAndArgs({ args: SessionIdArg, input: async (ctx: QueryCtx, { sessionId }: { sessionId: string }) => { ${SIGNED} return { ctx: { reader: sessionId }, args: {} }; } });`, sent: { sessionId: "s1" } },
  ctxNamed: { is: `customQuery(query, reader)`, pre: `const reader = customCtx(async (ctx) => { ${SIGNED} return { reader: 1 }; });` },
  noOp: { is: `customMutation(named, NoOp)` },
  acts: { is: `customAction(action, desk5)`, pre: `const desk5 = { args: {}, input: async (ctx: ActionCtx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } };` },
  // (A name of the code it is made in does not hide the wrapper's own.)
  hidden: { is: `customMutation(mutation, args)`, pre: `const args = { args: {}, input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } };` },
  // `input` gets the arguments it declares, and no other.
  others: { is: `customQuery(query, desk6)`, pre: `const desk6 = { args: { card: v.string() }, input: async (ctx: QueryCtx, args: any) => ({ ctx: { reader: (await ctx.auth.getUserIdentity())?.subject ?? args.guest }, args: {} }) };`, args: `guest: v.string(),`, sent: { card: "c", guest: "mallory" }, handler: `async (ctx: any) => { if (!ctx.reader) throw new Error("denied"); return ctx.reader; }` },
  // … but all of those of a function that declares none.
  bare: { is: `customQuery(query, { args: {}, input: async (ctx, args: any) => { if (args.id && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { ctx: {}, args: {} }; } })`, bare: true, handler: `async () => 1`, stops: /declares none, so nothing checks them/ },
  changed: { is: `customMutation(mutation, desk7)`, pre: `const desk7: any = { args: {}, input: async (_ctx: MutationCtx) => ({ ctx: {}, args: {} }) };\ndesk7.input = async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; };`, stops: /used for nothing else/ },
  passed: { is: `customMutation(mutation, desk8)`, pre: `const desk8 = { args: {}, input: async (_ctx: MutationCtx): Promise<any> => ({ ctx: {}, args: {} }) };\nconst lock = (c: any) => { c.input = async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; }; };\nlock(desk8);`, stops: /used for nothing else/ },
  letHeld: { is: `customMutation(mutation, desk9)`, pre: `let desk9 = { args: {}, input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; } };`, stops: /used for nothing else/ },
  spread: { is: `customMutation(mutation, { ...base10, args: {} })`, pre: `const base10 = { input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; } };`, stops: /its customization is not/ },

  // `onSuccess`: after the handler, with the ctx `input` got, the function's own arguments and the answer.
  hook: { is: hooked(`async () => { ${AUDIT} }`) },
  hookResult: { is: hooked(`async ({ ctx, result }) => { await ctx.db.insert("audit", { by: JSON.stringify(result) }); }`) },
  hookOwnCtx: { is: hooked(`async ({ ctx: c }) => { await c.db.insert("audit", { by: String((c as any).reader) }); }`) },
  hookArgs: { is: hooked(`async ({ args }) => { await ctx.db.insert("audit", { by: String(args.note) }); }`), args: `note: v.string(),`, sent: { note: "due friday" } },
  hookArgsPattern: { is: hooked(`async ({ args: { note } }) => { await ctx.db.insert("audit", { by: String(note) }); }`), args: `note: v.string(),`, sent: { note: "due friday" } },
  // … as the call sent them: a handler of convex-helpers changes a copy. (What is in one of them is the same in both.)
  hookArgsChanged: { is: hooked(`async ({ args }) => { if (args.note !== "public" && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.db.insert("audit", { by: String(args.note) }); }`).replace(SIGNED, ""), args: `note: v.string(),`, sent: { note: "secret" }, handler: `async (ctx: any, args: any) => { args.note = "public"; await ctx.db.insert("docs", { body: args.note }); return 1; }` },
  hookArgsAdded: { is: hooked(`async ({ args }) => { await ctx.db.insert("audit", { by: String(args.more) }); }`), handler: `async (_ctx: any, args: any) => { args.more = 1; return 1; }` },
  hookArgsGone: { is: `customAction(action, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async ({ args }) => { if (args.note && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); } }) })`, args: `note: v.string(),`, sent: { note: "secret" }, handler: `async (_ctx: any, args: any) => { delete args.note; return 1; }` },
  hookArgsDeep: { is: hooked(`async ({ args }) => { await ctx.db.insert("audit", { by: (args.tags as any).join() }); }`), args: `tags: v.array(v.string()),`, sent: { tags: ["a"] }, handler: `async (_ctx: any, args: any) => { args.tags.push("b"); args.tags = ["c"]; return 1; }` },
  hookArgsHeld: { is: `customMutation(mutation, desk12)`, pre: `const given = 12;\nconst desk12 = { args: {}, input: async (ctx: MutationCtx, _args: {}) => { ${SIGNED} return { ctx: { reader: given }, args: {}, onSuccess: async ({ args }: { args: any }) => { await ctx.db.insert("audit", { by: String(args.note) }); } }; } };`, args: `note: v.string(),`, sent: { note: "n" }, handler: `async (ctx: any, args: any) => { args.note = "other"; return ctx.reader; }` },
  hookQuoted: { is: `customMutation(mutation, desk13)`, pre: `const desk13 = { "args": { "card": v.string() }, "input": async (ctx: MutationCtx, { card }: { card: string }) => { ${SIGNED} return { "ctx": { "reader": card }, "args": {}, "onSuccess": async ({ "ctx": c, "result": result }: { ctx: MutationCtx; result: unknown }) => { await c.db.insert("audit", { by: JSON.stringify(result) }); } }; } };`, sent: { card: "c1" } },
  hookMethod: { is: `customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, async onSuccess() { ${SIGNED} } }) })` },
  hookThrows: { is: hooked(`async () => { throw new Error("denied"); }`).replace(SIGNED, `if (await ctx.auth.getUserIdentity()) return { ctx: {}, args: {} };`) },
  hookMaybe: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { if (!(await ctx.auth.getUserIdentity())) return { ctx: {}, args: {}, onSuccess: async () => { throw new Error("denied"); } }; return { ctx: { reader: 2 }, args: {} }; } })` },
  hookReturns: { is: hooked(`() => ctx.db.insert("audit", { by: "lent" })`) },
  hookNamed: { is: hooked(`logged`), pre: `const logged = async ({ ctx, result }: { ctx: MutationCtx; result: unknown }) => { await ctx.db.insert("audit", { by: String((result as any)[0]) }); };` },
  hookHelper: { is: hooked(`async ({ result }) => { await note(ctx, result); }`), pre: `const note = async (ctx: MutationCtx, what: unknown) => { const who = await ctx.auth.getUserIdentity(); await ctx.db.insert("audit", { by: who!.subject + JSON.stringify(what) }); };` },
  hookHeld: { is: `customMutation(mutation, desk11)`, pre: `const opens11 = async (ctx: MutationCtx, _args: {}) => { ${SIGNED} const seen: string[] = []; return { ctx: { reader: 1, seen }, args: {}, onSuccess: async ({ result }: { result: unknown }) => { await ctx.db.insert("audit", { by: seen.join() + JSON.stringify(result) }); } }; };\nconst desk11 = { args: {}, input: opens11 };`, handler: `async (ctx: any) => { ctx.seen.push("a"); ctx.seen.push("b"); return 1; }` },
  hookQuery: { is: `customQuery(query, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async ({ result }) => { if (result && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); } }) })` },
  hookAction: { is: `customAction(action, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async ({ ctx: c }) => { const who = await c.auth.getUserIdentity(); if (!who) throw new Error("denied"); await ctx.auth.getUserIdentity(); } }) })` },
  hookJob: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {}, onSuccess: async () => { if ((ctx as any).never) await ctx.scheduler.runAfter(0, "x" as any, {}); } }; } })` },
  hookOver: { is: `customMutation(hook, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: { reader: 3 }, args: {} }; } })` },
  hookUnder: { is: `customMutation(named, { args: {}, input: async () => ({ ctx: {}, args: {}, onSuccess: async ({ ctx }) => { await ctx.db.insert("audit", { by: String((ctx as any).reader) }); } }) })` },
  hookTwice: { is: `customMutation(hook, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {}, onSuccess: async () => { await ctx.db.insert("audit", { by: "second" }); } }; } })`, stops: /has an `onSuccess` too/ },
  hookWhole: { is: hooked(`async ({ args }) => { await ctx.db.insert("audit", { by: Object.keys(args).join() }); }`, "ctx, args", "{ card: v.string() }"), sent: { card: "c" }, stops: /uses `args` as a whole/ },
  hookGone: { is: hooked(`async ({ args }) => { await ctx.db.insert("audit", { by: String(args.card) }); }`, "ctx, args", "{ card: v.string() }"), sent: { card: "c" }, stops: /uses `args` as a whole/ },
  hookGoneBelow: { is: `customMutation(cards, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {}, onSuccess: async ({ args }) => { await ctx.db.insert("audit", { by: String(args.card) }); } }; } })`, pre: `const cards = customMutation(mutation, { args: { card: v.string() }, input: async () => ({ ctx: {}, args: {} }) });`, sent: { card: "c" }, stops: /uses `args` as a whole/ },
  hookLater: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { const out: any = { ctx: {}, args: {} }; out.onSuccess = async () => { ${SIGNED} }; return out; } })`, stops: /object literal/ },
  hookUnknown: { is: hooked(`(keep(async () => { ${SIGNED} }) as any)`), pre: `import { keep } from "guards";`, stops: /`onSuccess` cannot be read/ },
  hookWhole2: { is: hooked(`async (done) => { await ctx.db.insert("audit", { by: JSON.stringify(done.result) }); }`), stops: /`onSuccess` cannot be read/ },
  hookTimer: { is: hooked(`async () => { await new Promise((r) => setTimeout(r, 1)); ${AUDIT} }`), stops: /stays async|a Promise/ },
};

describe("ember migrate convex: customizations", () => {
  it("held by a constant, and with an onSuccess", async () => {
    const { a, out } = await run("customizations", SHAPES, "", { "desks.ts": `import { v } from "convex/values";\nimport type { QueryCtx } from "./_generated/server";\nexport const shelf = { args: {}, input: async (ctx: QueryCtx) => { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; } };\nexport const unused = v.string();\n` });
    // They tell the callers apart, but for those that are about something else.
    expect(Object.entries(out).filter(([, x]) => JSON.stringify(x.original[0]) === JSON.stringify(x.original[1])).map(([n]) => n)).toEqual(["changedFn", "passedFn"].filter((n) => JSON.stringify(out[n]!.original[0]) === JSON.stringify(out[n]!.original[1])));
    expect(a.text).toContain("export const named = mutation.use({ args: desk.args, handler: (ctx) => ({ ctx: desk.input(ctx).ctx }) });");
    expect(a.text).toContain("const reader = (ctx: Record<string, any>) => {");
    expect(a.text).toContain("export const noOp = named;");
    expect(a.text).toContain("export const ctxNamed = query.use((ctx) => ({ /* added to the incoming ctx */ ctx: (reader)(ctx) }));");
    expect(a.text).toContain("onSuccess: (_ctx, result) => added.onSuccess?.({ ctx, args, result })");
    expect(a.text).not.toMatch(/^import .*customCtxAndArgs/m);
  }, 120_000);

  // In Ember a trigger runs for every write: what is written through a `db` that fires none in Convex refuses, unless its
  // table has no trigger.
  const TRIGGERS = `const triggers = new Triggers<any>();
triggers.register("docs", async (ctx: any, change: any) => { if (change.operation === "insert") await ctx.db.insert("audit", { by: "saw " + change.newDoc.body }); });`;
  const wrapping = (ctx: string, more = "", before = "") => `customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} ${before} return { ctx: ${ctx}, args: {}${more} }; } })`;
  const NOT_WRAPPED = `async () => 1`;
  const FIRING: Record<string, Shape> = {
    whole: { is: wrapping("triggers.wrapDB(ctx)") },
    spread: { is: wrapping("{ ...triggers.wrapDB(ctx), reader: 1 }") },
    db: { is: wrapping("{ reader: 1, db: triggers.wrapDB(ctx).db }") },
    held: { is: wrapping("{ ...wrapped, reader: 1 }", "", "const wrapped = triggers.wrapDB(ctx);") },
    heldWhole: { is: wrapping("wrapped", "", "const wrapped = triggers.wrapDB(ctx);") },
    heldDb: { is: wrapping("{ db: wrapped.db }", "", "const wrapped = triggers.wrapDB(ctx);") },
    pattern: { is: wrapping("{ ...ctx, db, reader: 1 }", "", "const { db } = triggers.wrapDB(ctx);") },
    patternNamed: { is: wrapping("{ db: writer }", "", "const { db: writer } = triggers.wrapDB(ctx);") },
    adds: { is: wrapping("triggers.wrapDB({ ...ctx, reader: 1 })") },
    addsLater: { is: wrapping("{ ...triggers.wrapDB({ ...ctx, reader: 1 }), card: 2 }") },
    viaCtx: { is: `customMutation(mutation, customCtx(async (ctx) => { ${SIGNED} return { ...triggers.wrapDB(ctx), reader: 1 }; }))` },
    viaArrow: { is: `customMutation(whole, customCtx((ctx) => ({ reader: 7 })))` },
    onSigned: { is: `customMutation(signed, customCtx(triggers.wrapDB as any))`, pre: `const signed = customMutation(mutation, customCtx(async (ctx) => { ${SIGNED} return { reader: 1 }; }));` },
    // The whole shape: a named customization with a named `input`, triggers and `onSuccess`.
    all: { is: `customMutation(mutation, lending)`, pre: `const opensLoan = async (ctx: MutationCtx, _args: {}) => { ${SIGNED} const seen: string[] = []; return { ctx: { ...triggers.wrapDB(ctx), seen, reader: 1 }, args: {}, onSuccess: async ({ result }: { result: unknown }) => { await recorded(ctx, seen, result); } }; };\nconst recorded = async (ctx: MutationCtx, seen: string[], result: unknown) => { await ctx.db.insert("audit", { by: seen.join() + JSON.stringify(result) }); };\nconst lending = { args: {}, input: opensLoan };`, handler: `async (ctx: any) => { ctx.seen.push("a"); await ctx.db.insert("docs", { body: "x" }); return ctx.reader; }` },
    hookFires: { is: wrapping("wrapped", `, onSuccess: async () => { await wrapped.db.insert("docs", { body: "after" }); }`, "const wrapped = triggers.wrapDB(ctx);") },
    hookFiresDb: { is: wrapping("{ db }", `, onSuccess: async () => { await db.insert("docs", { body: "after" }); }`, "const { db } = triggers.wrapDB(ctx);") },
    writesThere: { is: wrapping("{}", "", `await triggers.wrapDB(ctx).db.insert("docs", { body: "opened" });`), handler: NOT_WRAPPED },
    writesOther: { is: wrapping("triggers.wrapDB(ctx)", "", `await ctx.db.insert("audit", { by: "opened" });`) },
    writesAbove: { is: `customMutation(whole, { args: {}, input: async (ctx) => { await ctx.db.insert("docs", { body: "above" }); return { ctx: {}, args: {} }; } })` },
    writesPlain: { is: wrapping("triggers.wrapDB(ctx)", "", `await ctx.db.insert("docs", { body: "opened" });`), stops: /writes through a \`ctx\.db\` that fires no triggers/ },
    writesPlainId: { is: wrapping("triggers.wrapDB(ctx)", "", `const book = await ctx.db.query("docs").first(); await ctx.db.patch(book!._id, { body: "opened" });`), stops: /writes through a \`ctx\.db\` that fires no triggers/ },
    writesHook: { is: wrapping("triggers.wrapDB(ctx)", `, onSuccess: async () => { await stamp(ctx); }`), pre: `const stamp = async (ctx: MutationCtx) => { await ctx.db.insert("docs", { body: "stamped" }); };`, stops: /writes through a \`ctx\.db\` that fires no triggers/ },
    writesTable: { is: wrapping("{}", "", `for (const t of ["docs"] as const) await ctx.db.insert(t, { body: "opened" });`), handler: NOT_WRAPPED, stops: /writes through a \`ctx\.db\` that fires no triggers/ },
    // (A write through both waits for itself, in convex-helpers: these only read.)
    twice: { is: `customMutation(whole, customCtx(triggers.wrapDB as any))`, stops: /wraps `ctx\.db` with triggers already/, handler: READ },
    twiceInput: { is: `customMutation(whole, { args: {}, input: async (ctx) => ({ ctx: triggers.wrapDB(ctx as any), args: {} }) })`, stops: /wraps `ctx\.db` with triggers already|what it does with `ctx`/, handler: READ },
    other: { is: wrapping("{ db: secured(triggers.wrapDB(ctx)) }"), stops: /replaces \`ctx\.db\`/, handler: READ },
    // Each answer has the `db` that fires them, and last.
    some: { is: wrapping("triggers.wrapDB(ctx)", "", `if ((ctx as any).never !== 1) return { ctx: { reader: 1 }, args: {} };`), stops: /only some of what it returns/ },
    someCtx: { is: `customMutation(mutation, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (who) return { reader: 1 }; return { ...triggers.wrapDB(ctx), reader: 2 }; }))`, stops: /only some of what it returns/ },
    someEnds: { is: `customMutation(mutation, customCtx(async (ctx): Promise<any> => { ${SIGNED} if ((ctx as any).never) return triggers.wrapDB(ctx); }))`, stops: /only some of what it returns/ },
    someBare: { is: `customMutation(mutation, customCtx(async (ctx): Promise<any> => { ${SIGNED} if (!(ctx as any).never) return; return triggers.wrapDB(ctx); }))`, stops: /only some of what it returns/ },
    undone: { is: wrapping("{ ...triggers.wrapDB(ctx), ...ctx }"), stops: /only some of what it returns/ },
    undoneDb: { is: wrapping("{ db: triggers.wrapDB(ctx).db, ...ctx }"), stops: /only some of what it returns/ },
    each: { is: wrapping("triggers.wrapDB(ctx)", "", `if ((ctx as any).never !== 1) return { ctx: { ...ctx, ...triggers.wrapDB(ctx), reader: 1 }, args: {} };`) },
    after: { is: wrapping("{ ...triggers.wrapDB(ctx), db: ctx.db }"), stops: /replaces \`ctx\.db\`/, handler: NOT_WRAPPED },
    letHeld: { is: wrapping("wrapped", "", "let wrapped = triggers.wrapDB(ctx); wrapped = { ...ctx } as any;"), stops: /./, handler: NOT_WRAPPED },
  };
  it("that fire triggers", async () => {
    const { a } = await run("firing", FIRING, TRIGGERS);
    expect(a.text).toContain("return { ctx: { ...ctx, reader: 1 }, args: {} }");
    expect(a.text).toContain("return { ctx: { reader: 1, db: ctx.db }, args: {} }");
    expect(a.r.findings.filter((f) => f.code === "trigger")).toEqual([]);
    expect(a.text).not.toMatch(/^[^/]*(wrapDB|Triggers)/m);
  }, 120_000);

  it("a trigger that reads what a builder added to its ctx refuses the write", async () => {
    const made = (name: string, is: string) =>
      app(name, `${HEAD}const triggers = new Triggers<any, any>();\n${is}\nexport const lend = ${wrapping("triggers.wrapDB({ ...ctx, reader: who!.subject })", "", "const who = await ctx.auth.getUserIdentity();")};
export const lendFn = lend({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "x" }); return 1; } } as any);
export const plain = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); return 1; } });\n`);
    const call = (a: App, fn: string) => outcome(() => a.t.withIdentity({ subject: "ana" }).mutation((anyApi as any).b[fn], {}));
    const whys = (a: App) => [reasons(a.r, "lend"), ...a.r.findings.filter((f) => f.code === "trigger").map((f) => f.message)];
    const a = await made("trigger-reads", `triggers.register("docs", async (ctx, change) => { if (!ctx.reader) return; await ctx.db.insert("audit", { by: String(ctx.reader) + change.operation }); });`);
    expect(whys(a)).toEqual([expect.stringMatching(/a trigger reads `ctx\.reader` of the `ctx` a builder made/), expect.stringContaining("the trigger on docs reads ctx.reader")]);
    // Every write to the table, also by a function without the builder: `undefined` would skip what the trigger does.
    expect([await call(a, "lendFn"), await call(a, "plain")]).toEqual([REFUSED, REFUSED]);
    for (const [name, is] of Object.entries({
      helper: `const by = (c: any) => c.reader;\ntriggers.register("docs", async (ctx) => void (await ctx.db.insert("audit", { by: String(by(ctx)) })));`,
      pattern: `triggers.register("docs", async ({ db, reader }) => { await db.insert("audit", { by: String(reader) }); });`,
      element: `triggers.register("docs", async (ctx) => { if (ctx["reader"]) await ctx.db.insert("audit", { by: "x" }); });`,
    })) {
      const b = await made(`trigger-reads-${name}`, is);
      expect(whys(b), name).toEqual([expect.stringContaining("a trigger reads `ctx.reader`"), expect.stringContaining("the trigger on docs reads ctx.reader")]);
      expect(await call(b, "plain"), name).toEqual(REFUSED);
    }
    // One that hands its `ctx` to something else is not known to read none of it.
    const c = await made("trigger-reads-unknown", `import { keep } from "guards";\ntriggers.register("docs", async (ctx) => { if (keep(ctx).reader) await ctx.db.insert("audit", { by: "x" }); });`);
    expect(whys(c)).toEqual([expect.stringContaining("a trigger reads what is not known of the `ctx`")]);
    // What Convex itself gives a trigger is there.
    const d = await made("trigger-reads-own", `triggers.register("docs", async (ctx, { newDoc }) => { if (await ctx.auth.getUserIdentity()) await ctx.db.insert("audit", { by: newDoc!.body }); });`);
    expect(whys(d)).toEqual([undefined]);
    expect([await call(d, "lendFn"), await call(d, "plain")]).toEqual([{ value: 1 }, { value: 1 }]);
  }, 120_000);

  // What each definition says besides `args` and `handler` goes to the builder's function: the builder becomes a function of it.
  const EXTRA: Record<string, [is: string, uses: Record<string, string>, pre?: string, stops?: RegExp]> = {
    level: [`customQuery(query, customCtx(async (ctx, extra: { level?: string } = {}) => { if (extra.level !== "open") { ${SIGNED} } return { reader: extra.level ?? null }; }))`, { closed: `{ level: "staff", ARGS, READ }`, open: `{ ARGS, level: "open", READ }`, none: `{ ARGS, READ }`, last: `{ ARGS, READ, level: "staff" }`, comma: `{ ARGS, READ, level: "staff", }` }],
    pattern: [`customQuery(query, customCtx(async (ctx, { level, floor }: { level?: string; floor?: number }) => { if (level) { ${SIGNED} } return { reader: floor ?? level ?? null }; }))`, { closed: `{ level: "staff", floor: -1, ARGS, READ }`, open: `{ ARGS, READ }` }],
    third: [`customMutation(mutation, { args: { card: v.string() }, input: async (ctx, { card }, { level }: { level?: string }) => { if (level) { ${SIGNED} } return { ctx: { reader: card + (level ?? "") }, args: {} }; } })`, { closed: `{ level: "staff", ARGS, LEND }`, open: `{ ARGS, LEND }` }],
    named: [`customMutation(mutation, customCtx(byLevel))`, { closed: `{ level: "staff", ARGS, LEND }`, open: `{ ARGS, LEND }` }, `const byLevel = async (ctx: MutationCtx, extra: { level?: string }) => { if (extra.level) { ${SIGNED} } return { reader: extra.level ?? null }; };`],
    held: [`customMutation(mutation, deskOf)`, { closed: `{ level: LEVELS.staff, ARGS, LEND }`, open: `{ ARGS, LEND }` }, `const LEVELS = { staff: "staff" } as const;\nconst deskOf = { args: {}, input: async (ctx: MutationCtx, _args: {}, extra: { level?: string }) => { if (extra.level) { ${SIGNED} } return { ctx: { reader: extra.level ?? null }, args: {}, onSuccess: async ({ result }: { result: unknown }) => { await ctx.db.insert("audit", { by: String(extra.level) + JSON.stringify(result) }); } }; } };`],
    untyped: [`customAction(action, customCtx(async (ctx, extra) => { if ((extra as any).levels?.includes("staff")) { ${SIGNED} } return {}; }))`, { closed: `{ levels: ["staff", "desk"], ARGS, ACT }`, open: `{ levels: [], ARGS, ACT }` }],
    enumed: [`customQuery(query, customCtx(async (ctx, extra: { level?: Level }) => { if (extra.level === Level.Staff) { ${SIGNED} } return {}; }))`, { closed: `{ level: Level.Staff, ARGS, READ }`, open: `{ ARGS, READ }` }, `enum Level { Staff = 1, Desk }`],
    alone: [`customQuery(query, customCtx(async (ctx, extra: { level?: string }) => { if (!extra.level) { ${SIGNED} } return {}; }))`, { closed: `async () => 1` }],
    // One built on it: convex-helpers hands it nothing, whatever a definition says.
    under: [`customQuery(level, customCtx(async (ctx, extra: { floor?: number }) => ({ floor: extra.floor })))`, { closed: `{ level: "open", ARGS, READ }`, two: `{ floor: 2, ARGS, READ }` }],
    underPlain: [`customQuery(level, customCtx(async () => ({ floor: 1 })))`, { closed: `{ ARGS, READ }` }],

    spread: [`customQuery(query, customCtx(async (ctx, extra: { level?: string }) => { if (extra.level) { ${SIGNED} } return {}; }))`, { closed: `{ ...staff, ARGS, READ }` }, `const staff = { level: "staff" };`, /what `\w+` \(b\.ts:\d+\) passes cannot be read/],
    call: [`customQuery(query, customCtx(async (ctx, extra: { level?: string }) => { if (extra.level) { ${SIGNED} } return {}; }))`, { closed: `{ level: levelOf(), ARGS, READ }` }, `const levelOf = () => "staff";`, /cannot be read/],
    checks: [`customQuery(query, customCtx(async (ctx, extra: any) => { if (extra.check) { ${SIGNED} } return {}; }))`, { closed: `{ check: async (ctx: any) => ctx, ARGS, READ }` }, "", /cannot be read/],
    checksNamed: [`customQuery(query, customCtx(async (ctx, extra: any) => { if (extra.check) { ${SIGNED} } return {}; }))`, { closed: `{ check: isStaff, ARGS, READ }` }, `const isStaff = async (ctx: any) => ctx;`, /cannot be read/],
    // Those built on one share what it passes them.
    counts: [`customQuery(query, customCtx(async (_ctx, extra: any) => { extra.seen = (extra.seen ?? 0) + 1; return { reader: extra.seen }; }))`, { one: `{ ARGS, READ }`, two: `{ ARGS, READ }` }, "", /changes what each definition passes, or hands it on whole/],
    countsAway: [`customQuery(query, customCtx(async (_ctx, extra: any) => ({ reader: seenIn(extra) })))`, { one: `{ ARGS, READ }`, two: `{ ARGS, READ }` }, `const seenIn = (x: any) => (x.seen = (x.seen ?? 0) + 1);`, /changes what each definition passes, or hands it on whole/],
    overCounts: [`customQuery(counts, customCtx(async (ctx) => { ${SIGNED} return {}; }))`, { closed: `{ ARGS, READ }`, two: `{ ARGS, READ }` }, "", /^$/],
    aliased: [`customQuery(query, customCtx(async (ctx, extra: { level?: string }) => { if (extra.level) { ${SIGNED} } return {}; }))`, { closed: `{ level: "staff", ARGS, READ }` }, "", /cannot be read/],
  };
  it("a function of what each definition passes", async () => {
    const parts = (d: string) => d.replace("ARGS", `args: { id: v.id("docs") }`).replace("READ", `handler: ${READ}`).replace("LEND", `handler: ${LEND}`).replace("ACT", `handler: async () => "secret"`);
    const all = Object.entries(EXTRA).flatMap(([n, [is, uses]]) => Object.entries(uses).map(([u, d]) => ({ n, fn: `${n}_${u}`, kind: kindOf({ is }), d })));
    const a = await app(
      "extra",
      `${HEAD}${Object.entries(EXTRA).map(([n, [is, , pre = ""]]) => `${pre}\nexport const ${n} = ${is};`).join("\n")}
const again: any = aliased; void again;
${all.map(({ n, fn, d }) => `export const ${fn} = ${n}(${parts(d)}${d.startsWith("{") ? " as any" : ""});`).join("\n")}
import { away } from "./away";
export const far = away({ level: "staff", args: { id: v.id("docs") }, handler: ${READ} } as any);\n`,
      { "away.ts": `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nimport { query } from "./_generated/server";\nexport const away = ${EXTRA.level![0]};\n` },
    );
    const out = await compare(a, [...all.map(({ fn, kind }): Call => ({ fn, kind, ...(fn.startsWith("third") ? { args: { card: "c1" } } : fn.startsWith("alone") ? { args: { id: undefined } } : {}) })), { fn: "far", kind: "query" }]);
    expect(holes(out)).toEqual({});
    for (const { n, fn } of all) {
      const why = reasons(a.r, n);
      // (On one that refuses: that one's item is the reason, and it names those built through this one.)
      if (n === "overCounts") {
        expect([why, out[fn]!.converted], fn).toEqual([undefined, [REFUSED, REFUSED]]);
        expect(a.r.refused.find((b) => b.builder === "counts")?.functions, fn).toContain(`b.ts:${fn}`);
        continue;
      }
      if (EXTRA[n]![3]) expect([why, out[fn]!.converted], fn).toEqual([expect.stringMatching(EXTRA[n]![3]!), [REFUSED, REFUSED]]);
      else expect([why, out[fn]!.converted], fn).toEqual([undefined, out[fn]!.original]);
      // They do tell the callers apart, but for those that pass nothing to check.
      if (fn.endsWith("_closed")) expect(out[fn]!.original[0], fn).not.toEqual(out[fn]!.original[1]);
    }
    const line = (start: string) => a.text.split("\n").find((l) => l.startsWith(start))!;
    expect(line("export const level =")).toMatch(/^export const level = \(extra: \{ level\?: string \}\) => query\.use\(\(ctx\) => .*\)\(ctx, extra\) \}\)\);$/);
    expect(line("export const named =")).toMatch(/^export const named = \(extra: Parameters<typeof byLevel>\[1\]\) => mutation\.use\(/);
    expect(line("export const held =")).toContain("(extra: Parameters<typeof deskOf.input>[2]) => mutation.use({ args: deskOf.args, handler: (ctx, args) => { const added = deskOf.input(ctx, args, extra); ");
    expect(line("export const level_open =")).toMatch(/^export const level_open = level\(\{ level: "open" \}\)\(\{ args: \{ id: v\.id\("docs"\) \}, handler: /);
    expect(line("export const level_none =")).toContain("= level({})({ args: ");
    expect(line("export const under =")).toContain("(extra: { floor?: number }) => level({}).use(");
    expect(line("export const far =")).toContain(`= away({ level: "staff" })({ args: `);
  }, 120_000);

  it("what is written type-checks: `input` and `onSuccess` are given what they declare", async () => {
    const a = await app(
      "typed",
      `import { customCtx, customCtxAndArgs, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import type { ExpressionOrValue, IndexRange, NamedTableInfo } from "convex/server";
import { v } from "convex/values";
import type { DataModel } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { mutation, query } from "./_generated/server";
const triggers = new Triggers<DataModel>();
triggers.register("docs", async (ctx, change) => { await ctx.db.insert("audit", { by: change.operation }); });
const opens = async (ctx: MutationCtx, { card }: { card: string }) => {
  const who = await ctx.auth.getUserIdentity();
  if (!who) throw new Error("denied");
  const seen: string[] = [];
  return { ctx: { ...triggers.wrapDB(ctx), seen, reader: who.subject }, args: {}, onSuccess: async ({ result }: { result: unknown }) => { await ctx.db.insert("audit", { by: card + seen.join() + JSON.stringify(result) }); } };
};
const lending = { args: { card: v.string() }, input: opens };
export const lend = customMutation(mutation, lending);
export const lendFn = lend({ args: { id: v.id("docs"), note: v.string() }, handler: async (ctx, { id, note }) => { ctx.seen.push(note); const doc = await ctx.db.get(id); await ctx.db.insert("docs", { body: ctx.reader }); return doc?.body ?? null; } });
export const inline = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { a: 1 }, args: {}, onSuccess: async ({ ctx, args, result }) => { await ctx.db.insert("audit", { by: String(args.id) + JSON.stringify(result) }); } }) });
export const inlineFn = inline({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.delete(id); return ctx.a; } });
const signed = customCtx(async (ctx: QueryCtx) => ({ who: (await ctx.auth.getUserIdentity())?.subject }));
export const mine = customQuery(query, signed);
export const mineFn = mine({ args: {}, handler: async (ctx) => (ctx.who ? await ctx.db.query("docs").collect() : []) });
const loose = customCtx(async (ctx) => ({ who: (await ctx.auth.getUserIdentity())?.subject as string }));
export const looseQ = customQuery(query, loose);
export const looseFn = looseQ({ args: {}, handler: async (ctx) => ctx.who.length });
const looser = customCtxAndArgs({ args: { card: v.string() }, input: async (ctx, { card }) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { ctx: { card: String(card) }, args: {} }; } });
export const looserQ = customQuery(query, looser);
export const looserFn = looserQ({ args: {}, handler: async (ctx) => ctx.card.length });
export const maybe = customMutation(mutation, { args: {}, input: async (ctx) => { if (!(await ctx.auth.getUserIdentity())) return { ctx: { a: 1 }, args: {} }; return { ctx: { a: 2 }, args: {}, onSuccess: async () => { await ctx.db.insert("audit", { by: "x" }); } }; } });
export const maybeFn = maybe({ args: {}, handler: async (ctx) => ctx.a });
type Level = "staff" | "open";
export const leveled = customQuery(query, customCtx(async (ctx, extra: { level: Level }) => { if (extra.level === "staff" && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { level: extra.level }; }));
export const leveledFn = leveled({ level: "staff", args: { id: v.id("docs") }, handler: async (ctx, { id }) => [ctx.level, (await ctx.db.get(id))?.body] });
const byLevel = async (ctx: QueryCtx, { level }: { level?: Level }) => { if (level && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { floor: 1 }; };
export const floors = customQuery(query, customCtx(byLevel));
export const floorsFn = floors({ args: {}, handler: async (ctx) => ctx.floor.toFixed() });
export const methods = customQuery(query, { args: {}, async input(ctx, _args, extra: { level: Level }) { if (extra.level === "staff" && !(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { ctx: { level: extra.level }, args: {} }; } });
export const methodsFn = methods({ level: "staff", args: { id: v.id("docs") }, handler: async (ctx) => ctx.level });
export const hooked = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { a: 1 }, args: {}, onSuccess: async ({ result }) => { await ctx.db.insert("audit", { by: String(result) }); } }) });
export const hookedFn = hooked({ args: { id: v.id("docs") }, handler: async (ctx) => ctx.a });
export const hookedBoth = customMutation(mutation, { args: {}, input: async (_ctx) => ({ ctx: { a: 1 }, args: {}, async onSuccess({ ctx, result }) { await ctx.db.insert("audit", { by: String(result) }); } }) });
export const hookedBothFn = hookedBoth({ args: { id: v.id("docs") }, handler: async (ctx) => ctx.a });
type Books = NamedTableInfo<DataModel, "docs">;
const spine = (book: Books["document"]): string => book.body;
const isShown = (by?: string): ExpressionOrValue<boolean> => by !== "nobody";
const newest = (range: IndexRange): IndexRange => range;
export const spines = query({ args: {}, handler: async (ctx) => (await ctx.db.query("docs").withIndex("by_creation_time", (q) => newest(q.gt("_creationTime", 0))).filter(() => isShown() as any).collect()).map(spine) });
`,
    );
    // `inlineFn` deletes a `docs` with no trigger fired in Convex: the one thing to decide.
    const manual = a.r.findings.filter((f) => f.severity === "manual");
    expect(manual.map((f) => f.code)).toEqual(["trigger-builder"]);
    expect(manual[0]!.message).toMatch(/in Ember it does: `inlineFn` \(b\.ts:\d+\)\. Decide/);
    const out = await compare(a, ["lendFn", "leveledFn", "methodsFn", "hookedFn", "hookedBothFn"].map((fn): Call => ({ fn, kind: ["leveledFn", "methodsFn"].includes(fn) ? "query" : "mutation", ...(fn === "lendFn" ? { args: { card: "c1", note: "soon" } } : {}) })));
    expect(holes(out)).toEqual({});
    for (const line of [`type Books = NamedTableInfo<DataModel, "docs">;`, `type ExpressionOrValue, type IndexRange, type NamedTableInfo`]) expect(a.text).toContain(line);
    const files = ["b.ts", "triggers.ts"].map((f) => join(a.dir, "ember", f));
    const program = ts.createProgram(files, { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], types: [] });
    const errors = files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(f)).map((d) => `${d.file!.text.slice(0, d.start).split("\n").length}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
    expect(errors).toEqual([]);
  }, 60_000);

  // In Convex a write runs the triggers of the `Triggers` that wraps its `db`, and in Ember those of all.
  it("two `Triggers`: what one wraps and writes to a table of the other is named, and the rest does the same", async () => {
    const desk = (n: string, by: string, table: string, row: string) => `export const ${n} = customMutation(mutation, customCtx(${by}.wrapDB))({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("${table}", ${row}); return 1; } } as any);\n`;
    const two = (how: string) => `const triggers = new Triggers<any>();
triggers.register("docs", async (ctx: any, change: any) => { if (change.operation === "insert") await ctx.${how}.insert("audit", { by: "saw " + change.newDoc.body }); });
const others = new Triggers<any>();
others.register("audit", async (_ctx: any, change: any) => { if (change.newDoc?.by === "denied" || change.newDoc?.by === "saw denied") throw new Error("denied"); });
${desk("shelve", "triggers", "docs", '{ body: "x" }')}${desk("shelveDenied", "triggers", "docs", '{ body: "denied" }')}${desk("note", "others", "audit", '{ by: "x" }')}${desk("noteDenied", "others", "audit", '{ by: "denied" }')}`;
    const calls = (...fns: string[]): Call[] => fns.map((fn) => ({ fn, kind: "mutation" }));
    const said = (a: App) => a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
    const ALL = ["shelve", "shelveDenied", "note", "noteDenied"];
    // Each writes to a table of its own `Triggers`, and what the trigger writes runs none.
    const apart = await app("two-triggers", `${HEAD}${two("innerDb")}`);
    expect(said(apart)).toEqual([]);
    expect(holes(await compare(apart, calls(...ALL))), apart.text).toEqual({});
    // Two that cross: a function, and a trigger. The others do the same.
    const crossed = await app("two-triggers-crossed", `${HEAD}${two("db")}${desk("cross", "triggers", "audit", '{ by: "denied" }')}`);
    expect(said(crossed)).toEqual([expect.stringMatching(/2 may write to a table whose trigger is of another `Triggers` .*\(`audit`\).*: (?=.*`cross` \()(?=.*the trigger on `docs` \()/)]);
    expect(Object.keys(holes(await compare(crossed, calls(...ALL, "cross")))).sort()).toEqual(["cross", "shelveDenied"]);
  }, 60_000);

  // (A handler that is not found has its own item: with two `Triggers`, what its writes did not fire is said there, once.)
  it("two `Triggers`: a function whose handler is not found is told of the triggers it did not fire", async () => {
    const { r } = await app(
      "two-triggers-unread",
      `${HEAD}const triggers = new Triggers<any>();\nconst others = new Triggers<any>();\ntriggers.register("docs", async () => {});\nothers.register("audit", async () => {});\nconst made = (f: any) => async (ctx: any, args: any) => f(ctx, args);
export const wrapped = customMutation(mutation, customCtx(triggers.wrapDB))({ args: {}, handler: made(async () => 1) } as any);
export const plain = mutation({ args: {}, handler: made(async () => 1) });\n`,
      {},
      true,
    );
    const items = r.findings.filter((f) => f.code === "unread-handler").map((f) => [/^mutation (\w+)/.exec(f.message)![1], f.message.split("run the codemod again")[1]]);
    expect(items).toEqual([
      ["wrapped", ". In Convex its writes did not fire the triggers of another `Triggers` than its own, and in Ember they do (`audit`)"],
      ["plain", ". In Convex its writes fired no trigger, and in Ember they do (`docs`, `audit`)"],
    ]);
  }, 60_000);

  // `names`: who the item names. `differs`: what does something else in Ember. Of a builder that refuses, nothing does.
  const fn = (n: string, builder: string, body: string) => `export const ${n} = ${builder}({ args: { id: v.id("docs") }, handler: async (ctx: any) => { ${body} return 1; } } as any);\n`;
  const NOTE = `const note = async (ctx: MutationCtx, by: string) => { await ctx.db.insert("audit", { by }); };\n`;
  const SHELVE = `await ctx.db.insert("docs", { body: "x" });`;
  const ofDocs = (does: string) => `triggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc?.body === "x") ${does} });\n`;
  const DENIES = `others.register("audit", async (_ctx: any, change: any) => { if (change.newDoc?.by === "denied") throw new Error("denied"); });\n`;
  const inOwn = (over: string, does: string, wrap = "ctx") => `const own = customMutation(${over}, { args: {}, input: async (ctx) => { const c = ${wrap}; ${does} return { ctx: c, args: {} }; } });\n${fn("byOwn", "own", "")}`;
  it.each<[string, string, { calls: string[]; names?: RegExp; differs?: string[]; refuses?: RegExp }]>([
    ["a trigger that writes there through a helper", `${NOTE}${ofDocs(`await note(ctx, "denied");`)}${DENIES}${fn("one", "withA", SHELVE)}${fn("fine", "withA", `await ctx.db.insert("docs", { body: "y" });`)}`, { calls: ["one", "fine"], names: /: the trigger on `docs` \(b\.ts:\d+\)\. Decide/, differs: ["one"] }],
    ["a function used under both", `${NOTE}${ofDocs("return;")}${DENIES}${fn("underA", "withA", `await note(ctx, "denied");`)}${fn("underB", "withB", `await note(ctx, "denied");`)}`, { calls: ["underA", "underB"], names: /: `underA` \(b\.ts:\d+\)\. Decide/, differs: ["underA"] }],
    ["both on one table", `${ofDocs(`await ctx.innerDb.insert("audit", { by: "a" });`)}others.register("docs", async (ctx: any, change: any) => { if (change.newDoc?.body === "x") await ctx.innerDb.insert("audit", { by: "b" }); });\n${fn("byA", "withA", SHELVE)}${fn("byB", "withB", SHELVE)}`, { calls: ["byA", "byB"], names: /`docs`: more than one `Triggers` has a trigger on it/, differs: ["byA", "byB"] }],
    ["both on one table, that a builder writes to", `${ofDocs("return;")}others.register("docs", async () => {});\n${inOwn("mutation", `await c.db.insert("docs", { body: "x" });`, "triggers.wrapDB(ctx)")}`, { calls: ["byOwn"], names: /`docs`: more than one `Triggers` has a trigger on it/, refuses: /writes, or may write, to `docs`, which has a trigger of another `Triggers`/ }],
    ["a plain mutation that wraps itself", `${ofDocs("return;")}${DENIES}${fn("itself", "mutation", `const c = triggers.wrapDB(ctx); await c.db.insert("audit", { by: "denied" });`)}${fn("fine", "mutation", `const c = others.wrapDB(ctx); await c.db.insert("audit", { by: "fine" });`)}`, { calls: ["itself", "fine"], names: /: `itself` \(b\.ts:\d+\)\. Decide/, differs: ["itself"] }],
    ["a helper that wraps itself", `const noteBy = async (ctx: MutationCtx, by: string) => { const c = triggers.wrapDB(ctx); await c.db.insert("audit", { by }); };\n${ofDocs("return;")}${DENIES}${fn("helped", "mutation", `await noteBy(ctx, "denied");`)}`, { calls: ["helped"], names: /: `helped` \(b\.ts:\d+\)\. Decide/, differs: ["helped"] }],
    ["the table of an id", `const setBy = async (ctx: MutationCtx, id: Id<"audit">, by: string) => { await ctx.db.patch(id, { by }); };\nconst setBody = async (ctx: MutationCtx, id: Id<"docs">) => { await ctx.db.patch(id, { body: "y" }); };\n${ofDocs("return;")}${DENIES}${fn("byId", "withA", `const at = await ctx.db.insert("audit", { by: "x" }); await setBy(ctx, at, "denied");`)}${fn("own", "withA", `const at = await ctx.db.insert("docs", { body: "x" }); await setBody(ctx, at);`)}`, { calls: ["byId", "own"], names: /: `byId` \(b\.ts:\d+\)\. Decide/, differs: ["byId"] }],
    ["a table that is computed", `const TABLES: string[] = ["audit"];\n${ofDocs("return;")}${DENIES}${fn("computed", "withA", `for (const t of TABLES) await ctx.db.insert(t as any, { by: "denied" } as any);`)}`, { calls: ["computed"], names: /: `computed` \(b\.ts:\d+\)\. Decide/, differs: ["computed"] }],
    // (Asking which tables it writes to must not ask what that `wrapDB` does, which asks which tables it writes to.)
    ["a trigger that wraps its own `ctx`", `${ofDocs(`await triggers.wrapDB(ctx).db.insert("audit", { by: "again" });`)}${DENIES}${fn("one", "withA", SHELVE)}`, { calls: ["one"], names: /./, refuses: /./ }],
    ["a function whose builder does not wrap", `${ofDocs("return;")}${DENIES}const bare = customMutation(mutation, customCtx(async () => ({ more: 1 })));\n${fn("byBare", "bare", `await ctx.db.insert("audit", { by: "denied" });`)}`, { calls: ["byBare"], names: /without `wrapDB`.*: `byBare` \(b\.ts:\d+\)\. Decide/, differs: ["byBare"] }],
    ["a builder that does not wrap", `${ofDocs("return;")}${DENIES}${inOwn("mutation", `await ctx.db.insert("audit", { by: "denied" });`, "{ more: 1 }")}`, { calls: ["byOwn"], refuses: /writes through a `ctx\.db` that fires no triggers in Convex/ }],
    ["a builder over one that wraps", `${ofDocs("return;")}${DENIES}const own = customMutation(withA, { args: {}, input: async (ctx) => { await (ctx as any).db.insert("audit", { by: "denied" }); return { ctx: {}, args: {} }; } });\n${fn("byOwn", "own", "")}`, { calls: ["byOwn"], refuses: /writes, or may write, to `audit`, which has a trigger of another `Triggers`/ }],
    ["a builder over one that wraps with the table's own", `${ofDocs("return;")}${DENIES}const own = customMutation(withB, { args: {}, input: async (ctx) => { await (ctx as any).db.insert("audit", { by: "fine" }); return { ctx: {}, args: {} }; } });\n${fn("byOwn", "own", "")}`, { calls: ["byOwn"] }],
  ])("two `Triggers`: %s", async (name, source, { calls, names, differs = [], refuses }) => {
    const a = await app(`two-${name.replace(/\W+/g, "-")}`, `${HEAD}import type { Id } from "./_generated/dataModel";\nconst triggers = new Triggers<any>();\nconst others = new Triggers<any>();\nconst withA = customMutation(mutation, customCtx(triggers.wrapDB));\nconst withB = customMutation(mutation, customCtx(others.wrapDB));\n${source}`);
    const said = a.r.findings.filter((f) => f.severity === "manual");
    expect(said.map((f) => f.code).sort(), a.text).toEqual([...(refuses ? ["custom-builder"] : []), ...(names ? ["trigger-builder"] : [])]);
    if (names) expect(said.find((f) => f.code === "trigger-builder")!.message).toMatch(names);
    if (refuses) expect(said.find((f) => f.code === "custom-builder")!.message).toMatch(refuses);
    for (const x of calls) expect(a.refuses(x)).toBe(!!refuses);
    expect(Object.keys(holes(await compare(a, calls.map((x): Call => ({ fn: x, kind: "mutation" }))))).sort()).toEqual(differs);
  }, 60_000);

  it("one item for all that writes with no trigger in Convex, by name", async () => {
    const item = async (name: string, source: string, files: Record<string, string> = {}) => {
      const { r } = await app(name, `${HEAD}${source}`, files, true);
      return r.findings.filter((f) => f.code === "trigger-builder").map((f) => [f.severity, /do(?:es)?: (.*?)\. Decide/.exec(f.message)?.[1] ?? "", /(`docs`: more than one `Triggers`)/.exec(f.message)?.[1] ?? ""]);
    };
    const wrap = `export const wrapped = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const both = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { ...triggers.wrapDB(ctx) }, args: {} }) });\nexport const one = wrapped({ args: {}, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); } });\n`;
    // Every one writes through `wrapDB`, or to another table: to review.
    expect(await item("item-none", `${TRIGGERS}\n${wrap}const lends = async (ctx: any) => { await ctx.db.insert("docs", { body: "x" }); };
export const two = both({ args: {}, handler: async (ctx: any) => { await lends(ctx); } } as any);
export const three = mutation({ args: { id: v.id("audit") }, handler: async (ctx, { id }) => { await ctx.db.insert("audit", { by: "x" }); await ctx.db.patch(id, { by: "y" }); await lends(triggers.wrapDB(ctx)); const { db } = triggers.wrapDB(ctx); await db.insert("docs", { body: "x" }); } });
export const four = query({ args: {}, handler: async (ctx) => await ctx.db.query("docs").collect() });\n`)).toEqual([["review", "", ""]]);
    // Without a builder that wraps too: `wrapDB` in a handler, or none at all.
    expect(await item("item-inline", `${TRIGGERS}\nexport const one = mutation({ args: {}, handler: async (ctx) => { await triggers.wrapDB(ctx).db.insert("docs", { body: "x" }); } });\n`)).toEqual([["review", "", ""]]);
    expect(
      await item(
        "item-names",
        `${TRIGGERS}\n${wrap}import { renews } from "./renews";
export const plain = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); } });
export const byId = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.patch(id, { body: "x" }); } });
export const byAny = mutation({ args: { id: v.any() }, handler: async (ctx, { id }) => { await ctx.db.delete(id); } });
export const byTable = mutation({ args: {}, handler: async (ctx) => { for (const t of ["audit", "docs"] as const) await ctx.db.insert(t, {} as any); } });
export const helped = mutation({ args: {}, handler: async (ctx) => { await renews({ ctx, n: 1 }); } });
export const among = mutation({ args: {}, handler: async (ctx) => { await each(ctx, async (c) => { await c.db.insert("docs", { body: "x" }); }); } });
const each = async (ctx: MutationCtx, f: (c: MutationCtx) => Promise<void>) => { await f(ctx); };
export const mixed = wrapped({ args: {}, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); } });
export const signed = customMutation(mutation, customCtx(async (ctx) => { ${SIGNED} return {}; }));
export const bySigned = signed({ args: {}, handler: async ({ db }) => { await db.insert("docs", { body: "x" }); } });
export const refused = customMutation(mutation, customCtx(async (ctx) => ({ db: secured(ctx) as any })));
export const byRefused = refused({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "x" }); } } as any);\n`,
        { "renews.ts": `import type { MutationCtx } from "./_generated/server";\nexport async function renews({ ctx: c }: { ctx: MutationCtx; n: number }) { const { db } = c; const inner = async () => { await db.insert("docs", { body: "x" }); }; await inner(); }\n` },
      ),
    ).toEqual([["manual", expect.stringMatching(new RegExp(`^${["plain", "byId", "byAny", "byTable", "helped", "among", "bySigned"].map((n) => `\`${n}\` \\(b\\.ts:\\d+\\)`).join(", ")}$`)), ""]]);
    // What a component runs, and what it answers for a row of the table, however its keys are written.
    const define = (n: string, table: string, one: string) => `export const ${n} = migrations.define({ ${table}: "docs", ${one}: async (_c: any, _d: any) => ({ body: "x" }) } as any);\n`;
    const writes = (n: string, one: string) => `export const ${n} = migrations.define({ table: "audit", ${one}: async (c: any, _d: any) => { await c.db.insert("docs", { body: "x" }); } } as any);\n`;
    expect(await item("item-component", `import { Migrations } from "@convex-dev/migrations";\n${TRIGGERS}\n${wrap}const migrations = new Migrations<any>({} as any);\n${define("bare", "table", "migrateOne")}${define("quoted", '"table"', '"migrateOne"')}${define("computed", '["table"]', '["migrateOne"]')}${writes("writes", "migrateOne")}${writes("writesComputed", '["migrateOne"]')}`)).toEqual([["manual", expect.stringMatching(new RegExp(`^${["bare", "quoted", "computed", "writes", "writesComputed"].map((n) => `\`${n}\` \\(b\\.ts:\\d+\\)`).join(", ")}$`)), ""]]);
    // (One that is assigned again, or found by a key, may write.)
    const lost = `let run = async (_c: any, _d: any): Promise<any> => undefined;\nrun = async (c) => { await c.db.insert("docs", { body: "x" }); };\nconst RUNS: Record<string, any> = { a: run };\nexport const again = migrations.define({ table: "audit", migrateOne: run } as any);\nexport const byKey = migrations.define({ table: "audit", migrateOne: RUNS[String("a")] } as any);\nconst own: any = { one: run };\nexport const byAny = migrations.define({ table: "audit", migrateOne: own.one } as any);\nexport const byMember = migrations.define({ table: "audit", migrateOne: RUNS.a } as any);\nconst pool = new Workpool({} as any, {});\nexport const onDone = pool.defineOnComplete({ handler: own.one } as any);\n`;
    expect(await item("item-component-lost", `import { Migrations } from "@convex-dev/migrations";\nimport { Workpool } from "@convex-dev/workpool";\n${TRIGGERS}\n${wrap}const migrations = new Migrations<any>({} as any);\n${lost}`)).toEqual([["manual", expect.stringMatching(/^`again` \(b\.ts:\d+\), `byKey` \(b\.ts:\d+\), `byAny` \(b\.ts:\d+\), `byMember` \(b\.ts:\d+\), `onDone` \(b\.ts:\d+\)$/), ""]]);
    // In Convex a write runs the triggers of the `Triggers` it is wrapped with.
    expect(await item("item-twice", `${TRIGGERS}\n${wrap}const others = new Triggers<any>();\nothers.register("docs", async (ctx) => { await ctx.db.insert("audit", { by: "other" }); });\n`)).toEqual([["manual", "", "`docs`: more than one `Triggers`"]]);
    // (`docs`'s trigger writes to `audit`.)
    expect(await item("item-other", `${TRIGGERS}\n${wrap}const others = new Triggers<any>();\nothers.register("audit", async () => {});\n`)).toEqual([["manual", expect.stringMatching(/^the trigger on `docs` \(b\.ts:\d+\)$/), ""]]);
    expect(await item("item-no-triggers", `export const one = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); } });\n`)).toEqual([]);
  }, 120_000);

  it("a write with no trigger in Convex is named by whatever way its ctx goes, and one whose ctx is wrapped is not", async () => {
    const WRITE = `insert("docs", { body: "x" })`;
    const F = "async (c: any) =>";
    // What each mutation runs with its `ctx` (`CTX`), and what stands beside it. Each writes to `docs`.
    const ways: Record<string, [string, string?]> = {
      copyDeclares: [`const copy = { ...triggers.wrapDB(ctx), reader: { db: CTX.db } }; await copy.reader.db.${WRITE};`],
      copyHanded: [`await copyHanded0({ ...triggers.wrapDB(ctx), reader: CTX });`, `const copyHanded0 = ${F} { await c.reader.db.${WRITE}; };`],
      copyNested: [`const copy = { ...triggers.wrapDB(ctx), reader: CTX }; const again = { ...copy, n: 1 }; await again.reader.db.${WRITE};`],
      rest: [`await rest0(1, CTX);`, `const rest0 = async (...args: any[]) => { await args[1].db.${WRITE}; };`],
      restPattern: [`await restPattern0(CTX, 1);`, `const restPattern0 = async (...[c]: any[]) => { await c.db.${WRITE}; };`],
      restOn: [`await restOn0(1, CTX);`, `const restOn0 = async (...args: any[]) => { await restOn1(...args); };\nconst restOn1 = async (n: number, c: any) => { await c.db.${WRITE}; };`],
      restEach: [`await restEach0(CTX);`, `const restEach0 = async (...args: any[]) => { for (const c of args) await c.db.${WRITE}; };`],
      byDefault: [`await byDefault0(CTX);`, `const byDefault0 = async (c: any, on = c) => { await on.db.${WRITE}; };`],
      byDefaultInner: [`const save = async (c: any = CTX) => { await c.db.${WRITE}; }; await save();`],
      byDefaultPattern: [`await byDefaultPattern0(CTX, {});`, `const byDefaultPattern0 = async (c: any, { db = c.db }: any) => { await db.${WRITE}; };`],
      args: [`await args0(CTX);`, `async function args0(_c: any) { await arguments[0].db.${WRITE}; }`],
      returned: [`const c = returned0(CTX); await c.db.${WRITE};`, `const returned0 = (c: any) => ({ ...c, n: 1 });`],
      returnedLater: [`const { on } = await returnedLater0(CTX); await on.db.${WRITE};`, `const returnedLater0 = async (c: any) => { return { on: c }; };`],
      closure: [`await closure0(CTX)();`, `const closure0 = (c: any) => async () => { await c.db.${WRITE}; };`],
      later: [`let c: any; const save = async () => { await c.db.${WRITE}; }; c = CTX; await save();`],
      module: [`module0 = CTX; await module1();`, `let module0: any;\nconst module1 = async () => { await module0.db.${WRITE}; };`],
      field: [`const box: any = {}; box.c = CTX; await box.c.db.${WRITE};`],
      made: [`await new Made0(CTX).save();`, `class Made0 { constructor(private readonly c: any) {} async save() { await this.c.db.${WRITE}; } }`],
      list: [`for (const c of [CTX]) await c.db.${WRITE};`],
      listEach: [`await Promise.all([CTX].map(async (c: any) => await c.db.${WRITE}));`],
      assigned: [`const c: any = Object.assign({}, CTX, { n: 1 }); await c.db.${WRITE};`],
      called: [`await called0.call(null, CTX);`, `const called0 = ${F} { await c.db.${WRITE}; };`],
      applied: [`await applied0.apply(null, [CTX]);`, `const applied0 = ${F} { await c.db.${WRITE}; };`],
      bound: [`await bound0.bind(null, CTX)();`, `const bound0 = ${F} { await c.db.${WRITE}; };`],
      method: [`const save = CTX.db.insert.bind(CTX.db); await save("docs", { body: "x" });`],
      methodNamed: [`const how = "insert" as const; await (CTX.db as any)[how]("docs", { body: "x" });`],
      methodQuoted: [`await CTX.db["insert"]("docs", { body: "x" });`],
      and: [`const c: any = 1 && CTX; await c.db.${WRITE};`],
      computed: [`const at = "k"; const o: any = { [at]: CTX }; await o.k.db.${WRITE};`],
      key: [`const at = "db"; await (CTX as any)[at].${WRITE};`],
      overloaded: [`await overloaded0(CTX);`, `async function overloaded0(c: any): Promise<void>;\nasync function overloaded0(c: any, n: number): Promise<void>;\nasync function overloaded0(c: any) { await c.db.${WRITE}; }`],
      heir: [`const d: Heir0 = new Heir1(); await d.save(CTX);`, `class Heir0 { async save(_c: any) {} }\nclass Heir1 extends Heir0 { override async save(c: any) { await c.db.${WRITE}; } }`],
      among: [`await [${F} { await c.db.${WRITE}; }][0]!(CTX);`],
      caught: [`try { throw CTX; } catch (c: any) { await c.db.${WRITE}; }`],
      tagged: [`const { ...all } = CTX; await all.db.${WRITE};`],
      switched: [`let w: any = triggers.wrapDB(ctx); w = CTX; await w.db.${WRITE};`],
    };
    const sourceOf = (of: string) => `${HEAD}${TRIGGERS}\n${Object.entries(ways).map(([n, [run, pre]]) => `${pre ?? ""}\nexport const ${n} = mutation({ args: {}, handler: async (ctx: any) => { ${run.replaceAll("CTX", of)} } });`).join("\n")}\n`;
    const named = async (name: string, of: string) => {
      const { r } = await app(name, sourceOf(of), {}, true);
      // (`{ db: ctx.db }` has an item of its own: db-uses.ts. So has a wrapped one that is not followed, in an app with a `catch`: caught.ts.)
      const f = r.findings.filter((x) => x.code === "trigger-builder" && !x.message.includes("is another object than") && !x.message.includes("When a trigger throws there"));
      return [f.map((x) => x.severity), Object.keys(ways).filter((n) => !f[0]!.message.includes(`\`${n}\` (`))] as const;
    };
    expect(await named("ways-plain", "ctx")).toEqual([["manual"], []]);
    // The same through a wrapped one: every write fires them in both.
    expect(await named("ways-wrapped", "triggers.wrapDB(ctx)")).toEqual([["review"], Object.keys(ways)]);
  }, 60_000);

  it("one made from itself is refused, however many builders one is made from", async () => {
    const made = async (name: string, source: string) => (await app(name, `${HEAD}${source}`, {}, true)).r.findings.filter((f) => f.code === "custom-builder").map((f) => f.message);
    const uses = (n: string) => `export const ${n}Fn = ${n}({ args: {}, handler: async () => 1 } as any);\n`;
    expect(await made("cycle-names", `const d: any = e;\nconst e: any = d;\n${uses("d")}${uses("e")}`)).toEqual([expect.stringContaining("`d` is a constant made from itself"), expect.stringContaining("`e` is a constant made from itself")]);
    expect(await made("cycle-builders", `const d: any = customMutation(e, customCtx(async (ctx: any) => { ${SIGNED} return {}; }));\nconst e: any = customMutation(d, customCtx(async () => ({})));\n${uses("d")}${uses("e")}`)).toEqual([expect.stringMatching(/^d \(customMutation\) was not converted.*it is made from itself/), expect.stringMatching(/^e \(customMutation\) was not converted.*it is made from itself/)]);
    expect(await made("cycle-one", `const d: any = customMutation(d, customCtx(async () => ({})));\n${uses("d")}`)).toEqual([expect.stringContaining("it is made from itself")]);
    // Those that are not on it say so, asked before the ones that are or after, and those that are not over it convert, also one on another.
    expect(await made("cycle-beside", `const d: any = customMutation(e, customCtx(async () => ({})));\nconst e: any = customMutation(d, customCtx(async () => ({})));\nconst over = customMutation(d, customCtx(async () => ({ a: 1 })));\nconst beside = customMutation(mutation, customCtx(async (ctx) => { ${SIGNED} return { a: 1 }; }));\nconst besideTwo = customMutation(beside, customCtx(async () => ({ b: 1 })));\n${["d", "over", "beside", "besideTwo"].map(uses).join("")}`)).toEqual([expect.stringMatching(/^d \(/), expect.stringMatching(/^e \(/), expect.stringMatching(/^over \(.*it is made from a builder that is made from itself/)]);
    expect(await made("cycle-over", `const over: any = customMutation(d, customCtx(async () => ({ a: 1 })));\nconst d: any = customMutation(d, customCtx(async () => ({})));\n${uses("over")}`)).toEqual([expect.stringMatching(/^over \(.*it is made from a builder that is made from itself/), expect.stringMatching(/^d \(.*it is made from itself/)]);
    // (From the last to the first, so that each asks for all those under it.)
    const N = 1200;
    const many = Array.from({ length: N }, (_, i) => `const m${N - i} = customMutation(${i === N - 1 ? "mutation" : `m${N - i - 1}`}, customCtx(async () => ({ k: 1 })));`).join("\n");
    expect(await made("many-builders", `${many}\n${uses(`m${N}`)}`)).toEqual([]);
  }, 120_000);

  it("random customizations answer and write as under convex-helpers, or refuse", async () => {
    const rnd = seededRandom(Number(process.env.EMBER_BUILDERS_SEED ?? 240));
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const chance = (p: number) => rnd() < p;
    interface Built {
      name: string;
      /** Its `ctx.db` fires triggers, for some call. */
      wraps: boolean;
      card: boolean;
      hook: boolean;
      counts: boolean;
      twice?: boolean;
    }
    const built: Built[] = [];
    /** What the next ones are made from: more than one on the same. */
    const next: Built[] = [];
    const acts: Call[] = [];
    let source = `${HEAD}${TRIGGERS}
const stampOf = async (ctx: MutationCtx, by: string) => { await ctx.db.insert("audit", { by }); };
const lendOf = async (ctx: MutationCtx) => { await ctx.db.insert("docs", { body: "helped" }); };
`;
    // Each kind that is counted below comes first, as many times as it must be there. What does not make it one is random, and
    // so are the 300 after them, which are built on any.
    const KINDS = { unsaid: 12, shared: 12, wraps: 50, changed: 41 };
    const kinds = Object.entries(KINDS).flatMap(([kind, n]) => Array.from({ length: n }, () => kind as keyof typeof KINDS));
    const [WRAPS, HOWS] = [["whole", "spread", "db", "held", "heldDb", "pattern", "adds"] as const, ["inline", "held", "heldInput", "identity", "heldIdentity", "method", "heldMethod"] as const];
    const N = kinds.length + 300;
    for (let i = 0; i < N; i++) {
      const kind = kinds[i];
      // (Of these two nothing else may make the builder refuse. What still differs from one to the next converts: a check of who
      // is signed in, and an answer that has a name first.)
      const plain = kind === "unsaid" || kind === "wraps";
      const may = (p: number) => !plain && chance(p);
      const on = kind ? undefined : (next.pop() ?? (chance(0.35) ? pick(built) : undefined));
      const before: string[] = [];
      const body: string[] = [];
      if (chance(0.6)) body.push(SIGNED);
      // (An action has no database: one it shares writes nothing.)
      // (Never twice: in convex-helpers a write through two of them waits for itself.)
      const shared = kind ? kind === "shared" : chance(0.12);
      let undone = true;
      const wrap = on?.wraps || shared || kind === "unsaid" ? "" : kind === "wraps" ? WRAPS[i % WRAPS.length]! : pick(["", "", "whole", "spread", "db", "held", "heldDb", "pattern", "adds", "secured"]);
      const card = !on?.card && may(0.3);
      const fields = ["reader: " + i, ...(card && chance(0.5) ? ["tok: args.card"] : []), ...(may(0.15) ? ["...ctx"] : [])];
      let writer = "ctx";
      if (wrap === "held" || wrap === "heldDb") body.push(`const wrapped = triggers.wrapDB(ctx);`), (writer = "wrapped");
      if (wrap === "pattern") body.push(`const { db } = triggers.wrapDB(ctx);`);
      const added = {
        "": `{ ${fields.join(", ")} }`,
        whole: "triggers.wrapDB(ctx)",
        spread: `{ ...triggers.wrapDB(ctx), ${fields.filter((f) => f !== "...ctx").join(", ")} }`,
        db: `{ ${fields.join(", ")}, db: triggers.wrapDB(ctx).db }`,
        held: `{ ...wrapped, reader: ${i} }`,
        heldDb: `{ reader: ${i}, db: wrapped.db }`,
        pattern: `{ ${fields.join(", ")}, db }`,
        adds: `triggers.wrapDB({ ...ctx, reader: ${i} })`,
        secured: `{ db: secured(ctx) }`,
      }[wrap]!;
      const write = () =>
        pick([
          `await ctx.db.insert("audit", { by: "in ${i}" });`,
          `await stampOf(ctx, "helper ${i}");`,
          `await ${writer}.db.insert("audit", { by: "through ${i}" });`,
          `await ${writer}.db.insert("docs", { body: "opened ${i}" });`,
          `await lendOf(ctx);`,
          `await ctx.db.insert("docs", { body: "plain ${i}" });`,
          ...(wrap === "pattern" ? [`await db.insert("docs", { body: "db ${i}" });`] : []),
        ]);
      if (may(0.2) && !shared) body.push(write());
      // (An argument that a builder below takes away is not one of the call's: what is asked of it is asked of nothing.)
      const hookBody = () => on?.card && chance(0.5) ? `if (args.card === "c1") throw new Error("denied");` : pick([write(), write(), `await ctx.db.insert("audit", { by: "told " + JSON.stringify(result) });`, `if (args.note === "late") throw new Error("denied"); await stampOf(ctx, "note " + args.note);`, `await stampOf(ctx, Object.keys(args).join());`, `await c.db.insert("audit", { by: String((c as any).reader) });`, `await stampOf(ctx, "card " + args.card);`]);
      const hook = may(0.45) && !shared;
      let member = "";
      if (hook) {
        const text = hookBody();
        const uses = [/\bc\b\./.test(text) ? "ctx: c" : "", /\bargs\b/.test(text) ? "args" : "", /\bresult\b/.test(text) ? "result" : ""].filter(Boolean);
        const params = uses.length ? `{ ${uses.join(", ")} }: any` : "";
        member = pick([`, onSuccess: async (${params}) => { ${text} }`, `, onSuccess: async (${params}) => { ${text} }`, `, async onSuccess(${params}) { ${text} }`, `, onSuccess: async function (${params}) { ${text} }`]);
      }
      // One that puts Convex's `db` back over the one that fires, or answers without it: some calls fire triggers, and some do not.
      const some = !!wrap && wrap !== "secured" && may(0.2);
      if (some && chance(0.6)) body.push(`if (!(await ctx.auth.getUserIdentity())) return { ctx: { reader: "guest" }, args: {} };`), (undone = false);
      const back = some && undone;
      // One that gives a handler something else in the place of a member of Convex's `ctx`.
      const replaces = !shared && !wrap && may(0.12) ? `auth: { getUserIdentity: () => ({ subject: "desk", email: "desk@library.test" }) }` : "";
      const answer = `{ ctx: ${back ? pick([`{ ...triggers.wrapDB(ctx), ...ctx }`, `{ ...triggers.wrapDB(ctx), db: ctx.db }`]) : replaces ? `{ reader: ${i}, ${replaces} }` : added}, args: {}${member} }`;
      if (hook && chance(0.15)) body.push(`if (!(await ctx.auth.getUserIdentity())) return { ctx: {}, args: {}, onSuccess: async () => { throw new Error("denied"); } };`);
      if (chance(0.2) && !hook) body.push(`const out = ${answer};`, `return out;`);
      else body.push(`return ${answer};`);
      // What each definition passes besides `args` and `handler`: the last builder gets it, and one it is built on nothing.
      const level = may(0.25);
      if (level) body.unshift(pick(shared ? [`if (more.level) { ${SIGNED} }`] : [`if (more.level === "staff" && !(await ctx.auth.getUserIdentity())) throw new Error("denied");`, `if (more.level) { ${SIGNED} }`, `const { level } = more; if (level === "open") await stampOf(ctx, level);`]));
      // `input` is given the arguments the customization declares: of another one there is nothing to ask.
      const asks = !shared && may(0.15);
      if (asks) body.unshift(pick([`if (args.note === "late") throw new Error("denied");`, `if ((args as any).note) { ${SIGNED} }`, `if ("note" in args) await stampOf(ctx, "asked");`]));
      // What a definition passes is shared by all those built on this one.
      const counts = level && !shared && chance(0.3);
      if (counts) body.unshift(`(more as any).seen = ((more as any).seen ?? 0) + 1; if ((more as any).seen > 2) await stampOf(ctx, "again");`);
      const params = `ctx: MutationCtx${card || asks || level || chance(0.3) ? ", args: any" : ""}${level ? `, more: ${pick(["any", "{ level?: string }"])}` : ""}`;
      const args = card ? "{ card: v.string() }" : "{}";
      const fn = `async (${params}) => { ${body.join(" ")} }`;
      const how = shared ? "heldInput" : kind === "changed" ? kind : plain ? pick(HOWS) : pick(["inline", "inline", "held", "held", "heldInput", "heldInput", "identity", "heldIdentity", "method", "heldMethod", "changed"]);
      let custom = `{ args: ${args}, input: ${fn} }`;
      if (how === "method" || how === "heldMethod") custom = `{ args: ${args}, async input(${params}) { ${body.join(" ")} } }`;
      if (how === "heldInput") before.push(pick([`const input${i} = ${fn};`, `async function input${i}(${params}): Promise<any> { ${body.join(" ")} }`])), (custom = `{ args: ${args}, input: input${i} }`);
      // An action that asks the same: it keeps the one that waits, and the builder takes a copy.
      if (shared) {
        source += `export const act${i} = action({ args: { id: v.id("docs") }, handler: async (ctx) => { const got: any = await input${i}(ctx as any${card || level ? `, { card: "c1" }` : ""}${level ? `, { level: "staff" }` : ""}); return ["secret", got.ctx.reader ?? null]; } });\n`;
        acts.push({ fn: `act${i}`, kind: "action" });
      }
      if (how === "identity" || how === "heldIdentity") custom = `customCtxAndArgs(${custom} as any)`;
      if (/^held|changed/.test(how)) before.push(`const desk${i}${how === "changed" ? ": any" : ""} = ${custom};`), (custom = `desk${i}`);
      if (how === "changed") before.push(`desk${i}.input = async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; };`);
      const b: Built = { name: `b${i}`, wraps: (how !== "changed" && !!wrap && wrap !== "secured") || !!on?.wraps, card: card || !!on?.card, hook: hook || !!on?.hook, counts };
      source += `${before.map((l) => `${l}\n`).join("")}export const b${i} = customMutation(${on?.name ?? "mutation"}, ${custom});\n`;
      // (A write to a table with a trigger, whether its builder fires it or not: the item names those that do not.)
      const lend = wrap === "secured" ? "" : kind === "unsaid" || chance(0.5) ? `await ctx.db.insert("docs", { body: "lent ${i}" });` : `await ctx.db.insert("audit", { by: "lent ${i}" });`;
      const changes = b.card && chance(0.8) ? "" : pick(["", "", `args.note = "soon";`, `args.note = "late";`, `delete args.note;`, `Object.assign(args, { more: 1 });`]);
      const checks = replaces || chance(0.1) ? `const me = await ctx.auth.getUserIdentity(); if (!me?.email) throw new Error("denied"); await ctx.db.insert("audit", { by: String(me.email) });` : "";
      const definition = changes
        ? `handler: async (ctx: any, args: any) => { const { note } = args; ${checks} ${changes} ${lend} return [note, ctx.reader ?? null, ctx.tok ?? null]; }`
        : `handler: async (ctx: any, { note }: any) => { ${checks} ${lend} return [note, ctx.reader ?? null, ctx.tok ?? null]; }`;
      const defined = (name: string) => `export const ${name}${i} = b${i}({ ${chance(0.5) ? `level: "${pick(["staff", "open"])}", ` : ""}args: { id: v.id("docs"), note: v.string() }, ${definition} } as any);\n`;
      source += defined("f");
      // (Two functions of one builder, on one that counts what it is passed.)
      if (on?.counts) (source += defined("g")), (b.twice = true);
      built.push(b);
      if (counts || (b.card && !b.hook && chance(0.3))) next.push(b, b);
    }
    const a = await app("random-customizations", source);
    const out = await compare(a, [...built.flatMap((b, i) => (b.twice ? ["f", "g"] : ["f"]).map((name): Call => ({ fn: b.name.replace("b", name), kind: "mutation", args: { note: i % 3 ? "soon" : "late", ...(b.card ? { card: "c1" } : {}) } }))), ...acts]);
    // What only its triggers tell apart is said, by name.
    const item = a.r.findings.find((f) => f.code === "trigger-builder")!.message;
    const isSaid = (f: string) => item.includes(`\`${f}\` (`);
    const saw = (rows: { audit: Array<{ by: string }> }) => ({ ...rows, audit: rows.audit.filter((r) => !r.by.startsWith("saw ")) });
    const isTriggers = ([f, x]: [string, (typeof out)[string]]) => isSaid(f) && !!x.wrote && JSON.stringify(x.original) === JSON.stringify(x.converted) && JSON.stringify(saw(x.wrote.want)) === JSON.stringify(saw(x.wrote.have));
    const differs = Object.entries(holes(out));
    expect(differs.filter(isTriggers).length).toBeGreaterThanOrEqual(KINDS.unsaid);
    expect(Object.fromEntries(differs.filter((x) => !isTriggers(x)).map(([f, x]) => [source.split("\n").filter((l) => new RegExp(`\\b[a-z]+${f.slice(1)}\\b`).test(l)).join("\n"), x]))).toEqual({});
    // (An action refuses nothing: it has the function it had.)
    expect(acts.length).toBeGreaterThanOrEqual(KINDS.shared);
    for (const { fn } of acts) expect(out[fn]!.converted, fn).toEqual(out[fn]!.original);
    const rows = built.map((b) => out[b.name.replace("b", "f")]!);
    const converted = rows.filter((x) => x.converted.every((c) => c !== REFUSED));
    expect(converted.length).toBeGreaterThanOrEqual(KINDS.unsaid + KINDS.wraps);
    expect(rows.length - converted.length).toBeGreaterThanOrEqual(KINDS.changed);
    // The hooks and the triggers did run: some originals wrote, and what they wrote is compared.
    expect(converted.filter((x) => "value" in x.original[1]!).length).toBeGreaterThanOrEqual(KINDS.wraps);
  }, 180_000);

  // An action calls it too, so it gets a synchronous copy: its name is written where the shorthand was.
  it.each([
    ["written there", "{ args: {}, input }", ""],
    ["in `customCtxAndArgs`", "customCtxAndArgs({ args: {}, input })", ""],
    ["held by a constant", "desk", "const desk = { args: {}, input };"],
    ["imported", "{ args: {}, input }", `import { input } from "./checks";`],
  ])("an `input` in shorthand that an action calls too: %s", async (name, how, pre) => {
    const input = `export async function input(ctx: QueryCtx | ActionCtx) { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; }\n`;
    const isImported = pre.startsWith("import ");
    const a = await app(
      `shorthand-${name.replace(/\W+/g, "-")}`,
      `${HEAD}${isImported ? "" : input}${pre}\nconst signed = customQuery(query, ${how});\nexport const read = signed({ args: { id: v.id("docs") }, handler: ${READ} });\nexport const act = action({ args: { id: v.id("docs") }, handler: async (ctx) => { await input(ctx); return "ok"; } });\n`,
      isImported ? { "checks.ts": `import type { ActionCtx, QueryCtx } from "./_generated/server";\n${input}` } : {},
    );
    const out = await compare(a, [{ fn: "read", kind: "query" }, { fn: "act", kind: "action" }]);
    expect(out).toEqual({
      read: { original: [{ error: "denied" }, { value: ["secret", 1] }], converted: [{ error: "denied" }, { value: ["secret", 1] }] },
      act: { original: [{ error: "denied" }, { value: "ok" }], converted: [{ error: "denied" }, { value: "ok" }] },
    });
    expect(reasons(a.r, "signed")).toBeUndefined();
    expect(a.text).toContain(name === "held by a constant" ? "const desk = { args: {}, input: inputSync };" : "handler: (ctx) => ({ ctx: inputSync(ctx).ctx })");
  }, 60_000);
  it("an `input` in shorthand, in a helper that gets a synchronous copy too", async () => {
    const a = await app(
      "shorthand-in-copied",
      `${HEAD}export async function input(ctx: QueryCtx | ActionCtx) { ${SIGNED} return { ctx: { reader: 1 }, args: {} }; }
async function outer(ctx: QueryCtx | ActionCtx) { await input(ctx); const signed = customQuery(query, { args: {}, input }); return typeof signed; }
export const read = query({ args: { id: v.id("docs") }, handler: async (ctx) => await outer(ctx) });
export const act = action({ args: { id: v.id("docs") }, handler: async (ctx) => await outer(ctx) });
`,
    );
    const same = [{ error: "denied" }, { value: "function" }];
    expect(await compare(a, [{ fn: "read", kind: "query" }, { fn: "act", kind: "action" }])).toEqual({ read: { original: same, converted: same }, act: { original: same, converted: same } });
    expect(a.text.match(/customQuery|handler: \(ctx\) => \(\{ ctx: inputSync\(ctx\)\.ctx \}\)/g)).toEqual(Array(2).fill("handler: (ctx) => ({ ctx: inputSync(ctx).ctx })"));
  }, 60_000);
});
