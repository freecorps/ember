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
    // The whole shape: a named customization with a named \`input\`, triggers and \`onSuccess\`.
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
      app(name, `${HEAD}const triggers = new Triggers<any, any>();\n${is}\nexport const lend = ${wrapping("triggers.wrapDB({ ...ctx, reader: 1 })")};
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
type Books = NamedTableInfo<DataModel, "docs">;
const spine = (book: Books["document"]): string => book.body;
const isShown = (by?: string): ExpressionOrValue<boolean> => by !== "nobody";
const newest = (range: IndexRange): IndexRange => range;
export const spines = query({ args: {}, handler: async (ctx) => (await ctx.db.query("docs").withIndex("by_creation_time", (q) => newest(q.gt("_creationTime", 0))).filter(() => isShown() as any).collect()).map(spine) });
`,
    );
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message)).toEqual([]);
    const out = await compare(a, ["lendFn", "leveledFn"].map((fn): Call => ({ fn, kind: fn === "leveledFn" ? "query" : "mutation", ...(fn === "lendFn" ? { args: { card: "c1", note: "soon" } } : {}) })));
    expect(holes(out)).toEqual({});
    for (const line of [`type Books = DataModel["docs"];`, `type ExprOrValue as ExpressionOrValue, type IndexRange,`]) expect(a.text).toContain(line);
    const files = ["b.ts", "triggers.ts"].map((f) => join(a.dir, "ember", f));
    const program = ts.createProgram(files, { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], types: [] });
    const errors = files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(f)).map((d) => `${d.file!.text.slice(0, d.start).split("\n").length}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
    expect(errors).toEqual([]);
  }, 60_000);

  it("random customizations answer and write as under convex-helpers, or refuse", async () => {
    const rnd = seededRandom(Number(process.env.EMBER_BUILDERS_SEED ?? 240));
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const chance = (p: number) => rnd() < p;
    interface Built {
      name: string;
      fires: boolean;
      card: boolean;
      hook: boolean;
    }
    const built: Built[] = [];
    const acts: Call[] = [];
    let source = `${HEAD}${TRIGGERS}
const stampOf = async (ctx: MutationCtx, by: string) => { await ctx.db.insert("audit", { by }); };
const lendOf = async (ctx: MutationCtx) => { await ctx.db.insert("docs", { body: "helped" }); };
`;
    const N = 220;
    for (let i = 0; i < N; i++) {
      const on = built.length && chance(0.35) ? pick(built) : undefined;
      const before: string[] = [];
      const body: string[] = [];
      if (chance(0.7)) body.push(SIGNED);
      // (An action has no database: one it shares writes nothing.)
      // (Never twice: in convex-helpers a write through two of them waits for itself.)
      const shared = chance(0.12);
      const wrap = on?.fires || shared ? "" : pick(["", "", "whole", "spread", "db", "held", "heldDb", "pattern", "adds", "secured"]);
      const card = !on?.card && chance(0.3);
      const fields = ["reader: " + i, ...(card && chance(0.5) ? ["tok: args.card"] : []), ...(chance(0.15) ? ["...ctx"] : [])];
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
      if (chance(0.2) && !shared) body.push(write());
      const hookBody = () => pick([write(), write(), `await ctx.db.insert("audit", { by: "told " + JSON.stringify(result) });`, `if (args.note === "late") throw new Error("denied"); await stampOf(ctx, "note " + args.note);`, `await stampOf(ctx, Object.keys(args).join());`, `await c.db.insert("audit", { by: String((c as any).reader) });`, `await stampOf(ctx, "card " + args.card);`]);
      const hook = chance(0.45) && !shared;
      let member = "";
      if (hook) {
        const text = hookBody();
        const uses = [/\bc\b\./.test(text) ? "ctx: c" : "", /\bargs\b/.test(text) ? "args" : "", /\bresult\b/.test(text) ? "result" : ""].filter(Boolean);
        const params = uses.length ? `{ ${uses.join(", ")} }: any` : "";
        member = pick([`, onSuccess: async (${params}) => { ${text} }`, `, onSuccess: async (${params}) => { ${text} }`, `, async onSuccess(${params}) { ${text} }`, `, onSuccess: async function (${params}) { ${text} }`]);
      }
      const answer = `{ ctx: ${added}, args: {}${member} }`;
      if (hook && chance(0.15)) body.push(`if (!(await ctx.auth.getUserIdentity())) return { ctx: {}, args: {}, onSuccess: async () => { throw new Error("denied"); } };`);
      if (chance(0.2) && !hook) body.push(`const out = ${answer};`, `return out;`);
      else body.push(`return ${answer};`);
      // What each definition passes besides `args` and `handler`: the last builder gets it, and one it is built on nothing.
      const level = chance(0.25);
      if (level) body.unshift(pick(shared ? [`if (more.level) { ${SIGNED} }`] : [`if (more.level === "staff" && !(await ctx.auth.getUserIdentity())) throw new Error("denied");`, `if (more.level) { ${SIGNED} }`, `const { level } = more; if (level === "open") await stampOf(ctx, level);`]));
      const params = `ctx: MutationCtx${card || level || chance(0.3) ? ", args: any" : ""}${level ? `, more: ${pick(["any", "{ level?: string }"])}` : ""}`;
      const args = card ? "{ card: v.string() }" : "{}";
      const fn = `async (${params}) => { ${body.join(" ")} }`;
      const how = shared ? "heldInput" : pick(["inline", "inline", "held", "held", "heldInput", "heldInput", "identity", "heldIdentity", "method", "heldMethod", "changed"]);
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
      const b: Built = { name: `b${i}`, fires: (how !== "changed" && !!wrap && wrap !== "secured") || !!on?.fires, card: card || !!on?.card, hook: hook || !!on?.hook };
      source += `${before.map((l) => `${l}\n`).join("")}export const b${i} = customMutation(${on?.name ?? "mutation"}, ${custom});\n`;
      const lend = b.fires && wrap !== "secured" ? `await ctx.db.insert("docs", { body: "lent ${i}" });` : `await ctx.db.insert("audit", { by: "lent ${i}" });`;
      const definition = `handler: async (ctx: any, { note }: any) => { ${wrap === "secured" ? "" : lend} return [note, ctx.reader ?? null, ctx.tok ?? null]; }`;
      source += `export const f${i} = b${i}({ ${chance(0.5) ? `level: "${pick(["staff", "open"])}", ` : ""}args: { id: v.id("docs"), note: v.string() }, ${definition} } as any);\n`;
      built.push(b);
    }
    const a = await app("random-customizations", source);
    const out = await compare(a, [...built.map((b, i): Call => ({ fn: b.name.replace("b", "f"), kind: "mutation", args: { note: i % 3 ? "soon" : "late", ...(b.card ? { card: "c1" } : {}) } })), ...acts]);
    expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [source.split("\n").filter((l) => new RegExp(`\\b[a-z]+${f.slice(1)}\\b`).test(l)).join("\n"), x]))).toEqual({});
    // (An action refuses nothing: it has the function it had.)
    expect(acts.length).toBeGreaterThan(10);
    for (const { fn } of acts) expect(out[fn]!.converted, fn).toEqual(out[fn]!.original);
    const rows = built.map((b) => out[b.name.replace("b", "f")]!);
    const converted = rows.filter((x) => x.converted.every((c) => c !== REFUSED));
    expect(converted.length).toBeGreaterThan(60);
    expect(rows.length - converted.length).toBeGreaterThan(40);
    // The hooks and the triggers did run: some originals wrote, and what they wrote is compared.
    expect(converted.filter((x) => "value" in x.original[1]!).length).toBeGreaterThan(40);
  }, 180_000);
});
