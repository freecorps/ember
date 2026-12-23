// The `await`s that a function builder of convex-helpers has (#240), under the one rule for removing an `await` (#238,
// src/migrate/awaits.ts): it goes where nothing can wait, else the value is checked when it runs, else the function stays
// async, and its builder refuses. Every shape of a builder asks who is calling by a helper, a rule or a hook that is given a
// Promise, gives one, or is made by the app. Each runs under the real convex-helpers and converted (migrate-app.ts), for
// nobody and for someone signed in: the same answer and the same rows, or a refusal. Never another answer.
import { describe, expect, it, vi } from "vitest";
import { app, type Call, compare, HEAD, type Outcome, REFUSED } from "./migrate-app.ts";

const DENY = `throw new Error("denied");`;

/** How it is asked with a ctx, `C`, and what that needs. */
const ASKS: Record<string, { ask: string; pre?: string }> = {
  // Nothing can wait there.
  plain: { ask: `if (!(await C.auth.getUserIdentity())) ${DENY}` },
  "gives one": { pre: `function asksFor(c: CTX) { return c.auth.getUserIdentity(); }`, ask: `if (!(await asksFor(C))) ${DENY}` },
  claim: { pre: `async function mailOf(c: CTX) { const who = await c.auth.getUserIdentity(); return who?.email; }`, ask: `if ((await mailOf(C)) !== "ana@library.test") ${DENY}` },
  all: { ask: `const [who] = await Promise.all([C.auth.getUserIdentity(), C.auth.getUserIdentity()]); if (!who) ${DENY}` },
  // A helper that is given one.
  "given, any": { pre: `async function must(c: CTX, x: any) { if (!(await x)) ${DENY} }`, ask: `await must(C, C.auth.getUserIdentity());` },
  "given, its claim": { pre: `async function mailIn(c: CTX, x: any) { const who = await x; return who?.email; }`, ask: `if ((await mailIn(C, C.auth.getUserIdentity())) !== "ana@library.test") ${DENY}` },
  "given, generic": { pre: `async function must<T>(c: CTX, x: T) { const is = await x; if (!is) ${DENY} }`, ask: `await must(C, C.auth.getUserIdentity());` },
  "given, handed on": { pre: `const same = <T>(x: T) => x;`, ask: `if (!(await same(C.auth.getUserIdentity()))) ${DENY}` },
  "given, a callback": { pre: `async function withReader<T>(c: any, load: (c: any) => T) { const row = await load(c); if (!row) ${DENY} return row; }`, ask: `await withReader(C, (c: any) => c.auth.getUserIdentity());` },
  "given, a package": { pre: `import { keep } from "guards";`, ask: `if (!(await keep(C.auth.getUserIdentity()))) ${DENY}` },
  // One that the app made.
  "made, a method": { pre: `const desk = { open: (c: any) => c.auth.getUserIdentity() };`, ask: `if (!(await desk.open(C))) ${DENY}` },
  "made, by a key": { pre: `const RULES: Record<string, { open(c: any): unknown }> = { desk: { open: async (c: any) => (await c.auth.getUserIdentity()) !== null } };\nconst kind = "desk" as string;`, ask: `if (!(await RULES[kind]!.open(C))) ${DENY}` },
  "made, typed as its value": { pre: `const typed = { open: ((c: any) => c.auth.getUserIdentity()) as (c: any) => { subject: string } | null };\nasync function reader(c: CTX) { return typed.open(c); }`, ask: `if (!(await reader(C))) ${DENY}` },
  // Kept in a name, a field or a list.
  "kept, and tested": { pre: `async function isIn(c: CTX) { return !!(await c.auth.getUserIdentity()); }`, ask: `const p = isIn(C); if (p && !(await p)) ${DENY}` },
  "kept, in a field": { ask: `const box = { who: C.auth.getUserIdentity() }; if (!(await box.who)) ${DENY}` },
  "kept, in a list": { ask: `const list = [C.auth.getUserIdentity()]; const [who] = await Promise.all(list); if (!who) ${DENY}` },
};

const OPEN = `args: { id: v.id("docs") }, handler: async (ctx: any) => "secret"`;
const LEND = `args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "lent" }); return "secret"; }`;
/** Where a builder asks: the code of it, named `N`, over what asks. */
const SHAPES: Record<string, { kind: Call["kind"]; of: (n: string, ask: (c: string) => string) => string }> = {
  input: { kind: "query", of: (n, ask) => `const ${n}B = customQuery(query, { args: {}, input: async (ctx) => { ${ask("ctx")} return { ctx: {}, args: {} }; } });\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  method: { kind: "mutation", of: (n, ask) => `const ${n}B = customMutation(mutation, { args: {}, async input(ctx) { ${ask("ctx")} return { ctx: { reader: 1 }, args: {} }; } });\nexport const ${n} = ${n}B({ ${LEND} } as any);` },
  held: { kind: "query", of: (n, ask) => `const ${n}D = { args: {}, input: async (ctx: QueryCtx) => { ${ask("ctx")} return { ctx: {}, args: {} }; } };\nconst ${n}B = customQuery(query, ${n}D);\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  heldInput: { kind: "mutation", of: (n, ask) => `const ${n}I = async (ctx: MutationCtx) => { ${ask("ctx")} return { ctx: {}, args: {} }; };\nconst ${n}D = customCtxAndArgs({ args: {}, input: ${n}I });\nconst ${n}B = customMutation(mutation, ${n}D);\nexport const ${n} = ${n}B({ ${LEND} } as any);` },
  ctx: { kind: "query", of: (n, ask) => `const ${n}B = customQuery(query, customCtx(async (ctx) => { ${ask("ctx")} return {}; }));\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  heldCtx: { kind: "mutation", of: (n, ask) => `const ${n}D = customCtx(async (ctx: MutationCtx) => { ${ask("ctx")} return { reader: 1 }; });\nconst ${n}B = customMutation(mutation, ${n}D);\nexport const ${n} = ${n}B({ ${LEND} } as any);` },
  over: { kind: "query", of: (n, ask) => `const ${n}A = customQuery(query, customCtx(async () => ({ reader: 1 })));\nconst ${n}B = customQuery(${n}A, customCtx(async (ctx) => { ${ask("ctx")} return { desk: ctx.reader }; }));\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  factory: { kind: "query", of: (n, ask) => `const ${n}B = customQuery(query, customCtx(async (ctx, extra: { level?: string }) => { if (extra.level) { ${ask("ctx")} } return {}; }));\nexport const ${n} = ${n}B({ level: "staff", ${OPEN} } as any);` },
  // (An action's builder has the same function: queries get a synchronous copy.)
  shared: { kind: "query", of: (n, ask) => `const ${n}I = async (ctx: QueryCtx | ActionCtx) => { ${ask("ctx")} return {}; };\nconst ${n}B = customQuery(query, customCtx(${n}I));\nconst ${n}O = customAction(action, customCtx(${n}I));\nexport const ${n} = ${n}B({ ${OPEN} } as any);\nexport const ${n}Act = ${n}O({ ${OPEN} } as any);` },
  acts: { kind: "action", of: (n, ask) => `const ${n}B = customAction(action, { args: {}, input: async (ctx) => { ${ask("ctx")} return { ctx: {}, args: {} }; } });\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  hook: { kind: "mutation", of: (n, ask) => `const ${n}B = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { ${ask("ctx")} } }) });\nexport const ${n} = ${n}B({ ${LEND} } as any);` },
  hookOwnCtx: { kind: "query", of: (n, ask) => `const ${n}B = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {}, onSuccess: async ({ ctx: c }) => { ${ask("c")} } }) });\nexport const ${n} = ${n}B({ ${OPEN} } as any);` },
  hookNamed: { kind: "mutation", of: (n, ask) => `const ${n}H = async ({ ctx }: { ctx: MutationCtx }) => { ${ask("ctx")} };\nconst ${n}B = customMutation(mutation, { args: {}, input: async () => ({ ctx: {}, args: {}, onSuccess: ${n}H }) });\nexport const ${n} = ${n}B({ ${LEND} } as any);` },
  trigger: { kind: "mutation", of: (n, ask) => `const ${n}T = new Triggers<any>();\n${n}T.register("audit", async (ctx: any, change: any) => { if (change.operation !== "insert") return; ${ask("ctx")} });\nconst ${n}B = customMutation(mutation, customCtx(${n}T.wrapDB as any));\nexport const ${n} = ${n}B({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("audit", { by: "lent" }); return "secret"; } } as any);` },
  handler: { kind: "mutation", of: (n, ask) => `const ${n}T = new Triggers<any>();\nconst ${n}B = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: ${n}T.wrapDB(ctx as any), args: {} }) });\nexport const ${n} = ${n}B({ args: { id: v.id("docs") }, handler: async (ctx: any) => { ${ask("ctx")} await ctx.db.insert("docs", { body: "lent" }); return "secret"; } } as any);` },
};

/** The shapes that convert to the same answer; the others refuse. */
const ALL = Object.keys(SHAPES);
const SAME: Record<string, string[]> = {
  // (`sharedAct`: an action's builder does not take a function that got a synchronous copy.)
  plain: ALL, "gives one": ALL, claim: ALL, all: ALL,
  "given, any": ["sharedAct", "acts"], "given, its claim": ["sharedAct", "acts"], "given, generic": ["sharedAct", "acts"], "given, handed on": ["sharedAct", "acts"],
  "made, typed as its value": ["handler"],
  "kept, and tested": ["sharedAct", "acts"], "kept, in a field": ["sharedAct", "acts"], "kept, in a list": ["acts", "trigger", "handler"],
};

const isRefusal = (o: Outcome) => o === REFUSED || ("error" in o && /a Promise|must be synchronous/.test(o.error));
/** Runs the functions of an app: how each converted, and those that answered or wrote something else. */
async function matrix(name: string, text: string, calls: Call[]) {
  const a = await app(name, text);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const out = await compare(a, calls).finally(() => log.mockRestore());
  const how: Record<string, string> = {};
  const wrong: Record<string, unknown> = {};
  for (const { fn } of calls) {
    const x = out[fn]!;
    expect(x.original, `${name}: ${fn} tells them apart`).toEqual([{ error: "denied" }, { value: "secret" }]);
    const isRefused = x.converted.map(isRefusal);
    // (A refused mutation leaves the one row that was there.)
    const wrote = isRefused[1] ? !!x.wrote && (x.wrote.have.docs.length !== 1 || x.wrote.have.audit.length > 0) : !!x.wrote;
    const isSame = x.converted.every((c, i) => isRefused[i] || JSON.stringify(c) === JSON.stringify(x.original[i]));
    if (!isSame || wrote) wrong[fn] = x;
    how[fn] = !isSame || wrote ? "WRONG" : isRefused.every(Boolean) ? "refused" : isRefused.some(Boolean) ? "one refused" : "same";
  }
  return { a, how, wrong };
}

describe("ember migrate convex: the awaits of a function builder", () => {
  it.each(Object.entries(ASKS))("%s", async (name, { ask, pre = "" }) => {
    const all = Object.entries(SHAPES);
    const code = all.map(([n, s]) => s.of(n, (c) => ask.replaceAll("C.", `${c}.`).replaceAll("(C", `(${c}`)));
    const isImport = pre.startsWith("import ");
    const text = `${HEAD}${isImport ? pre : ""}\n${isImport ? "" : pre.replaceAll("CTX", "QueryCtx | MutationCtx | ActionCtx")}\n${code.join("\n")}\n`;
    const { how, wrong } = await matrix(`builder-awaits-${name.replace(/\W+/g, "-")}`, text, all.flatMap(([n, s]) => [{ fn: n, kind: s.kind }, ...(n === "shared" ? [{ fn: `${n}Act`, kind: "action" as const }] : [])]));
    expect(wrong).toEqual({});
    expect(Object.keys(how).filter((n) => how[n] === "same")).toEqual(SAME[name] ?? []);
    expect(Object.keys(how).filter((n) => how[n] === "one refused")).toEqual([]);
  }, 60_000);

  // `soon` gives a Promise of `false` that its cast hides, so what is not waited for passes for "yes" and denies everyone.
  const SOON = `const soon = () => new Promise<boolean>((r) => setTimeout(() => r(false), 0)) as unknown as boolean;\nconst same = <T>(x: T) => x;`;
  const SIGNED = `if (!(await ctx.auth.getUserIdentity())) ${DENY}`;
  const over = (n: string, base: string, rest: string) => `const ${n}A = customQuery(query, ${base});\n${rest}`;
  const built = (n: string, ask: string) => `const ${n}B = customQuery(${n}A, customCtx(async (ctx) => { ${SIGNED} ${ask} return {}; }));\nexport const ${n} = ${n}B({ ${OPEN} } as any);`;
  const handled = (n: string, ask: string) => `export const ${n} = ${n}A({ args: { id: v.id("docs") }, handler: async (ctx: any) => { ${SIGNED} ${ask} return "secret"; } } as any);`;
  const PUTS = { customCtx: `customCtx(async () => ({ shut: soon() }))`, input: `{ args: {}, input: async () => ({ ctx: { shut: soon() }, args: {} }) }` };
  const READS: Record<string, [ask: string, of: typeof built]> = {
    built: [`if (await ctx.shut) ${DENY}`, built],
    builtBy: [`if (await same(ctx.shut)) ${DENY}`, built],
    handled: [`if (await (ctx.shut as boolean)) ${DENY}`, handled],
    handledBy: [`if (await same<boolean>(ctx.shut)) ${DENY}`, handled],
  };
  it("a Promise that a builder puts on the ctx, awaited over it", async () => {
    const all = Object.entries(PUTS).flatMap(([by, base]) => Object.entries(READS).map(([n, [ask, of]]) => ({ fn: `${by}_${n}`, text: over(`${by}_${n}`, base, of(`${by}_${n}`, ask)) })));
    const { how, wrong } = await matrix("builder-awaits-field", `${HEAD}${SOON}\n${all.map((x) => x.text).join("\n")}\n`, all.map(({ fn }) => ({ fn, kind: "query" })));
    expect(wrong).toEqual({});
    expect(new Set(Object.values(how))).toEqual(new Set(["refused"]));
  }, 60_000);

  // `triggers.wrapDB(ctx)` becomes `ctx`: what is read through it waits when that `ctx` is one the app made.
  const LOST = {
    wrapped: `const row = await triggers.wrapDB(ctx).db.get(id);`,
    pattern: `const { db } = triggers.wrapDB(ctx); const row = await db.get(id);`,
    held: `const mine = triggers.wrapDB(ctx); const row = await mine.db.get(id);`,
  };
  it("a db of `triggers.wrapDB(ctx)`, where the ctx is the app's own, is checked", async () => {
    const all = Object.entries(LOST);
    const text = `${HEAD}const triggers = new Triggers<any>();
${all.map(([n, read]) => `async function ${n}Of(ctx: MutationCtx, id: any) { ${read} if (!row) ${DENY} return row; }
export const ${n} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ${n}Of({ ...ctx, db: secured(ctx) } as any, id); return "secret"; } });
export const ${n}Own = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${SIGNED} ${read} return row ? "secret" : "none"; } });`).join("\n")}\n`;
    const { a, how, wrong } = await matrix("builder-awaits-wrapped", text, all.flatMap(([n]) => [{ fn: n, kind: "mutation" as const }, { fn: `${n}Own`, kind: "mutation" as const }]));
    expect(wrong).toEqual({});
    expect(how).toEqual(Object.fromEntries(all.flatMap(([n]) => [[n, "refused"], [`${n}Own`, "same"]])));
    // (Of Ember's own ctx nothing waits: no check.)
    for (const [n] of all) expect(a.text.split("\n").find((l) => l.startsWith(`export const ${n}Own`)), n).not.toContain("syncValue");
  }, 60_000);

  it("a handler over a customization that adds no member of Ember's has Ember's ctx: no check there", async () => {
    const CUSTOM = { held: `heldBy`, args: `customCtxAndArgs({ args: {}, input: async () => ({ ctx: { reader: 1 }, args: {} }) })`, noOp: `NoOp`, wrapped: `{ args: {}, input: async (ctx: any) => { const { db } = triggers.wrapDB(ctx); return { ctx: { db }, args: {} }; } }` };
    const all = Object.keys(CUSTOM);
    const text = `${HEAD}import { NoOp } from "convex-helpers/server/customFunctions";
const triggers = new Triggers<any>();
const heldBy = customCtx(async () => ({ reader: 1 }));
${Object.entries(CUSTOM).map(([n, c]) => `const ${n}B = customMutation(mutation, ${c});\nexport const ${n} = ${n}B({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { ${SIGNED} return (await ctx.db.get(id)) ? "secret" : "none"; } } as any);`).join("\n")}\n`;
    const { a, how, wrong } = await matrix("builder-awaits-kept", text, all.map((fn) => ({ fn, kind: "mutation" })));
    expect([wrong, how]).toEqual([{}, Object.fromEntries(all.map((n) => [n, "same"]))]);
    expect(a.text).not.toContain("syncValue");
  }, 60_000);
});
