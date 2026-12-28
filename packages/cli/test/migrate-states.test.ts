// What a convex-helpers builder keeps for its triggers and writes out in `onSuccess` → `defineTxnState` (#240,
// docs/design/txn-state.md §3 "Codemod mapping"). Each app runs twice, as it was written and converted: what each
// function answers and writes is the same, or it refuses.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";
import { ADD, check, INDEX, input, lend, NEW, PRE, reasons, SIGNED, TRIGGER, type Case } from "./migrate-states-app.ts";

/** A helper that takes what is kept as an optional field of `ctx`, and one more function that calls it, built without the builder. */
const NOTE = (use: string, type = "MutationCtx & { touched?: Set<string> }") => `${TRIGGER}\n${INDEX}\nconst note = async (ctx: ${type}, by: string) => { ${use} };`;
const MARK = `${TRIGGER}\n${INDEX}\nconst mark = (ctx: MutationCtx & { touched?: Set<string> }, by: string): void => { ctx.touched?.add(by); };`;
const both = (pre: string, call = `await note(ctx, "n");`) => `${lend(input(), pre, call)}export const plainFn = ${ADD("mutation", call)};\n`;
const DIFFERS = /^`ctx\.touched` was there only in what is built with the builder that made it.*: `plainFn` \(\w+\.ts:\d+\)\. Decide/;

/** One record of what is kept, a function that makes one of each, and a loop that flushes them. */
const RUNS = `const entry = <T,>(x: { create: () => T; flush: (ctx: MutationCtx, run: T) => Promise<void>; pending: (run: T) => boolean }) => x;
const RUNS = {
  words: entry({ create: () => new Set<string>(), flush: async (ctx, run) => { const all = [...run]; run.clear(); for (const by of all) await ctx.db.insert("audit", { by }); }, pending: (run) => run.size > 0 }),
  totals: entry({ create: () => ({ n: 0 }), flush: async (ctx, run) => { const { n } = run; run.n = 0; if (n) await ctx.db.insert("audit", { by: "total " + n }); }, pending: (run) => run.n > 0 }),
};
type Runs = { [K in keyof typeof RUNS]: ReturnType<(typeof RUNS)[K]["create"]> };
type RunCtx = MutationCtx & Runs;
triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.words.add(change.newDoc!.body); count(ctx.totals); } });
const count = (totals: { n: number }) => { totals.n++; };`;
const START = `const start = () => Object.fromEntries((Object.keys(RUNS) as (keyof typeof RUNS)[]).map((k) => [k, RUNS[k].create()])) as Runs;`;
const FINISH = `const finish = async (ctx: RunCtx, runs: Runs) => { for (const k of Object.keys(RUNS) as (keyof typeof RUNS)[]) await RUNS[k].flush(ctx, runs[k] as never); };`;
const RUNNING = (o: { start?: string; finish?: string; ctx?: string; hook?: string; made?: string } = {}) =>
  lend(`{ args: {}, input: async (ctx) => { ${o.made ?? "const runs = start();"} const running = triggers.wrapDB(${o.ctx ?? "{ ...ctx, ...runs }"}); return { ctx: running, args: {}, onSuccess: ${o.hook ?? "async () => { await finish(running as any, runs); }"} }; } }`, `${RUNS}\n${o.start ?? START}\n${o.finish ?? FINISH}`);

/** A builder to build on: once the handler and the flushes are through, its `onSuccess` counts what they wrote. */
const COUNTS_ROWS = `const staff = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { await ctx.db.insert("audit", { by: "rows " + (await ctx.db.query("audit").collect()).length }); } }) });`;

/** What the second flush writes runs a trigger that names the first value: `rows` rows are not added to it. */
const CHECK = `if (touched.size > 2) throw new Error("late");`;
const LATER = (between: string, after: string) =>
  lend(
    `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(c, touched); ${between} await sum(c, totals); ${after} } }; } }`,
    `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change) && !change.newDoc!.body.startsWith("rows")) ctx.touched.add(change.newDoc!.body); });\ntriggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert") ctx.totals.n++; });\n${INDEX}\nasync function sum(ctx: MutationCtx, totals: { n: number }) { const { n } = totals; if (n) await ctx.db.insert("docs", { body: "rows " + n }); }`,
  );
/** Triggers on both tables, and flushes that fire them. */
const TWICE = (check: string) =>
  lend(
    `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(c, touched); await sum(c, totals); ${check} } }; } }`,
    `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.add(change.newDoc!.body); });\ntriggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && !change.newDoc!.by.startsWith("rows")) ctx.totals.n++; });\n${INDEX}\nasync function sum(ctx: MutationCtx, totals: { n: number }) { const { n } = totals; totals.n = 0; if (n) await ctx.db.insert("audit", { by: "rows " + n }); }`,
  );

/** What flushes has the `ctx` that `triggers` wraps, and there is one more `Triggers`. */
const FLUSHED = input({ made: "const touched = new Set<string>(); const c = triggers.wrapDB({ ...ctx, touched });", ctx: "c", hook: "async () => { await reindex(c, touched); }" });
const OTHERS = `const others = new Triggers<any, any>();\n`;

/** The builder's function has a name, and `more` uses it. */
const NAMED = (more: string) => `${TRIGGER}
${INDEX}
async function withTouched(ctx: MutationCtx) { const touched = new Set<string>(); const wrapped = triggers.wrapDB({ ...ctx, touched }); return { ctx: wrapped, args: {}, onSuccess: async () => { await reindex(wrapped, touched); } }; }
export const lend = customMutation(mutation, { args: {}, input: withTouched });
export const lendFn = ${ADD("lend")};
const put = async (ctx: MutationCtx) => { await ctx.db.insert("docs", { body: "new" }); };
${more}
`;
const ALONE = (body: string) => `export const aloneFn = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body} return 1; } });`;

const CONVERTS: Record<string, Case> = {
  // (Its type is no call of it.)
  aloneType: { source: NAMED(`type Made = Awaited<ReturnType<typeof withTouched>>;\nexport const isMade = (x: Made | undefined): boolean => x !== undefined;`) },
  inline: { source: lend(input()), has: [/create: \(\) => new Set<string>\(\),\n  flush: \(ctx, state\) => reindex\(ctx, state\),\n\}\);/, "export const lend = mutation.use((ctx) => { ctx.txn.get(touchedState); });", "ctx.txn.get(touchedState).add(change.newDoc!.body)"] },
  signed: { source: lend(input({ before: SIGNED, ctx: "triggers.wrapDB({ ...ctx, reader: 1, touched })" }), undefined, `await ctx.db.insert("audit", { by: "reader " + ctx.reader });`), has: ["({ ...ctx, reader: 1 })"] },
  held: {
    source: `${lend("desk", `${TRIGGER}\n${INDEX}\n/** The desk. */\nconst desk = { args: {}, input: async (ctx: any) => { const touched = new Set<string>(); return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess: async () => { await reindex(ctx, touched); } }; } };`)}export const again = customMutation(mutation, desk);\nexport const againFn = ${ADD("again")};\n`,
    calls: ["lendFn", "againFn"],
    has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(touchedState); });", "export const again = mutation.use((ctx) => { ctx.txn.get(touchedState); });"],
  },
  readByHandler: { source: lend(input(), undefined, `await ctx.db.insert("audit", { by: "so far " + ctx.touched.size });`), has: [`"so far " + ctx.txn.get(touchedState).size`] },
  localOfSameName: { source: lend(input(), `triggers.register("docs", async (ctx: any, change: any) => { const touched = ctx.touched; if (isNew(change)) touched.add(change.newDoc!.body); });\n${INDEX}`), has: ["const touched = ctx.txn.get(touchedState);"] },
  castRead: { source: lend(input(), `triggers.register("docs", async (ctx, change: any) => { if (isNew(change)) (ctx as any).touched.add(change.newDoc!.body); });\n${INDEX}`), has: ["(ctx as any).txn.get(touchedState)"] },
  inTheLiteral: { source: lend(input({ made: "const c = triggers.wrapDB({ ...ctx, touched: new Set<string>() });", ctx: "c", hook: "() => reindex(c, c.touched)" })) },
  factory: { source: lend(input({ made: "const touched = open();", hook: "async () => await reindex(ctx, touched.books)" }), `const open = () => ({ books: new Set<string>() });\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.books.add(change.newDoc!.body); });\n${INDEX}`), stops: /is not a call that flushes one of them/ },
  typed: {
    source: lend(input({ made: "const touched: Set<string> = open();" }), `const open = (): Set<string> => new Set();\ntype LoanCtx = MutationCtx & { touched: Set<string> };\nconst note = async (ctx: LoanCtx, by: string) => { if (!ctx.touched.has(by)) ctx.touched.add(by); await ctx.db.insert("audit", { by: "note " + ctx.touched.size }); };\ntriggers.register("docs", async (ctx: LoanCtx, change: any) => { if (isNew(change)) await note(ctx, change.newDoc!.body); });\n${INDEX}`),
    has: [`(ctx: Omit<LoanCtx, "touched">, by: string)`, "create: (): Set<string> => open(),"],
  },
  two: {
    source: lend(
      `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(ctx, touched); await sum(ctx, totals); } }; } }`,
      `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx.totals.n++; } });\n${INDEX}\nasync function sum(ctx: MutationCtx, totals: { n: number }) { const { n } = totals; if (n) await ctx.db.insert("audit", { by: "rows " + n }); }`,
    ),
    has: ["order: 1,", "order: 2,"],
  },
  // A check stays, at the end of the flush of what it asks about. One flushed before may be used after it: then it is
  // `TxnStateFlushed` that says so.
  b1Check: { source: lend(input({ hook: `async () => { await reindex(ctx, touched); if (touched.size > 1) throw new Error("denied"); }` })), calls: ["lendFn"], fails: true, has: [`flush: (ctx, state) => {\n    reindex(ctx, state);\n    if (state.size > 1) throw new Error("denied");\n  },`] },
  b1Passes: { source: lend(input({ hook: `async () => { await reindex(ctx, touched); if (touched.size > 2) { throw new Error("denied"); } }` })), has: ["if (state.size > 2) throw"] },
  // (Also one that only a value nothing used fails: the builder asks for it in each.)
  b1Empty: { source: lend(input({ hook: `async () => { await reindex(ctx, touched); if (touched.size === 0) throw new Error("denied"); }` })), has: ["if (state.size === 0) throw"] },
  throughHelper: { source: lend(input({ hook: "async ({ ctx: c }) => { await finish(c, touched); }" }), `${TRIGGER}\n${INDEX}\nasync function finish(ctx: MutationCtx, touched: Set<string>) { await reindex(ctx, touched); }`), has: ["flush: (ctx, state) => finish(ctx, state)"] },
  // What is taken out is right above where the state goes.
  startAbove: { source: lend(input({ made: "", ctx: "triggers.wrapDB({ ...ctx, ...start() })", hook: "undefined" }).replace(", onSuccess: undefined", ""), `${TRIGGER}\nconst start = () => ({ touched: new Set<string>() });`), has: ["create: () => start(),\n  keep: true,\n});", "export const lend = mutation;"] },
  quoted: { source: lend(`{ "args": {}, "input": async (ctx) => { const touched = new Set<string>(); return { "ctx": triggers.wrapDB({ ...ctx, "touched": touched }), "args": {}, "onSuccess": async ({ "ctx": c }) => { await reindex(c as any, touched); } }; } }`), has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(touchedState); });"] },
  // Built without the builder, and its `ctx` goes to the helper by a way that is not followed.
  outOfSight: {
    source: `${lend(input(), `${TRIGGER}\n${INDEX}\nconst mark = (ctx: MutationCtx & { touched?: Set<string> }, by: string): void => { ctx.touched?.add(by); };\nconst TOOLS = new Map([["mark", mark]]);`, `mark(ctx, "n");`)}export const plainFn = ${ADD("mutation", `TOOLS.get("mark")!(ctx, "n");`)};\n`,
    calls: ["lendFn"],
    manual: /^`ctx\.touched` was there only .*: `plainFn` \(\w+\.ts:\d+\), whose `ctx` goes where it is not followed\. Decide/,
  },
  noFlush: { source: lend(`{ args: {}, input: async (ctx) => ({ ctx: triggers.wrapDB({ ...ctx, touched: new Set<string>() }), args: {} }) }`, `triggers.register("docs", async (ctx: any, change: any) => { if (!isNew(change)) return; ctx.touched.add(change.newDoc!.body); await ctx.db.insert("audit", { by: "seen " + ctx.touched.size }); });`), has: [/create: \(\) => new Set<string>\(\),\n\}\);/] },
  flushThrows: { source: lend(input({ hook: "async () => { await check(ctx, touched); }" }), `${TRIGGER}\nconst check = async (ctx: MutationCtx, touched: Set<string>) => { if (!(await ctx.auth.getUserIdentity()) && touched.size) throw new Error("denied"); await ctx.db.insert("audit", { by: "checked" }); };`) },
  elsewhere: {
    source: `import { lend } from "./desk";\nimport { triggers } from "./trig";\nexport const lendFn = ${ADD("lend", `await ctx.db.insert("audit", { by: "so far " + ctx.touched.size });`)};\nexport const same = triggers === triggers;\n`.replace(/import \{ triggers.*\n/, "").replace(/export const same.*\n/, ""),
    files: {
      "trig.ts": `import { Triggers } from "convex-helpers/server/triggers";\nexport const triggers = new Triggers<any, any>();\n${NEW}${TRIGGER}\n`,
      "desk.ts": `import { customMutation } from "convex-helpers/server/customFunctions";\nimport { mutation, type MutationCtx } from "./_generated/server";\nimport { triggers } from "./trig";\n${INDEX}\nexport const lend = customMutation(mutation, ${input()});\n`,
    },
    has: [`import { lend, touchedState } from "./desk";`],
  },
  // The helper says less of its `ctx`: each call gives it one.
  otherFile: { source: `import { note } from "./notes";\n${lend(input(), undefined, `note(ctx, "n");`)}`, files: { "notes.ts": "export const note = (ctx: any, by: string): void => { ctx.touched?.add(by); };\n" } },
  untyped: { source: both(`${TRIGGER}\n${INDEX}\nconst note = (ctx: any, by: string): void => { ctx.touched?.add(by); };`, `note(ctx, "n");`), manual: DIFFERS },
  castInHelper: { source: both(`${TRIGGER}\n${INDEX}\nconst note = (ctx: object, by: string): void => { (ctx as { touched?: Set<string> }).touched?.add(by); };\nconst over = (c: object, by: string): void => note(c, by);`, `over(ctx, "n");`), manual: DIFFERS },
  // One object with all of them, and a loop over the record that makes them: one state.
  record: { source: RUNNING(), has: ["flush: (ctx: MutationCtx, run: T) => void;", /runsState = defineTxnState\("runs", \{\n  create: \(\) => start\(\),\n  flush: \(running, runs\) => \{ finish\(.*\n  keep: true,/, "export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });", "ctx.txn.get(runsState).words.add("] },
  recordEntries: {
    source: RUNNING({
      start: `function start(): any { return Object.fromEntries(Object.entries(RUNS).map(([k, run]) => [k, run.create()])); }`,
      finish: `async function finish(ctx: any, runs: any) { for (const [k, run] of Object.entries(RUNS)) { await run.flush(ctx, runs[k]); } for (const [k, run] of Object.entries(RUNS)) if (run.pending(runs[k])) throw new Error("late " + k); }`,
    }),
    has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"],
  },
  recordHeld: { source: RUNNING({ start: `${START}\nconst KEYS = Object.keys(RUNS) as (keyof typeof RUNS)[];`, finish: `const finish = async (ctx: any, runs: Runs) => { for (const k of KEYS) { const run = RUNS[k]; await run.flush(ctx, runs[k] as never); } };` }), has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"] },
  checkedByTheEntry: { source: RUNNING({ finish: `const finish = async (ctx: any, runs: any) => { for (const k of KEYS) await RUNS[k].flush(ctx, runs[k] as never); for (const k of KEYS) if (RUNS[k].pending(runs[k] as never)) throw new Error(\`late ${"$"}{k}\` + "!"); };\nconst KEYS = Object.keys(RUNS) as (keyof typeof RUNS)[];` }), has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"] },
  // (Only the first; only some; and a function that something else uses too.)
  recordFirst: { source: RUNNING({ finish: `const finish = async (ctx: any, runs: Runs) => { for (const k of Object.keys(RUNS) as (keyof typeof RUNS)[]) { return await RUNS[k].flush(ctx, runs[k] as never); } };` }), has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"] },
  recordSome: { source: RUNNING({ finish: `const finish = async (ctx: any, runs: any) => { for (const k of Object.keys(RUNS) as (keyof typeof RUNS)[]) if (k !== "totals") await RUNS[k].flush(ctx, runs[k]); };` }), has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"] },
  recordUsed: { source: `${RUNNING()}export const more = finish;\n`, has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });"] },
  recordWritten: { source: RUNNING({ ctx: "{ ...ctx, words: RUNS.words.create(), totals: RUNS.totals.create() }", start: "", made: "", finish: "", hook: `async () => { await RUNS.totals.flush(running, (running as any).totals); await RUNS.words.flush(running, (running as any).words); }` }), has: [/order: 2,[\s\S]*order: 1,/] },
  // Handed to a helper, alone or in an object.
  argument: { source: lend(input(), `${TRIGGER}\n${INDEX}\nconst put = (run: Set<string>, by: string) => { run.add(by); };`, `put(ctx.touched, "p");`), has: ["put(ctx.txn.get(touchedState), \"p\")"] },
  inObject: { source: lend(input(), `${TRIGGER}\n${INDEX}\nconst put = ({ run, by }: { run: Set<string>; by: string }) => { run.add(by); };`, `put({ run: ctx.touched, by: "p" });`), has: ["run: ctx.txn.get(touchedState)"] },
  // A hook of a builder over this one runs before the flush, in both.
  b3Over: { source: `${lend(input())}export const over = customMutation(lend, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { await ctx.db.insert("audit", { by: "rows " + (await ctx.db.query("audit").collect()).length }); } }) });\nexport const overFn = ${ADD("over")};\n`, calls: ["lendFn", "overFn"] },
  // A query comes to the helper by a way that is not followed: it fails there, and the item says so.
  b6Query: {
    source: `${lend(input(), `${MARK}\nconst TOOLS = new Map([["mark", mark]]);`, `mark(ctx, "n");`)}export const seen = query({ args: {}, handler: async (ctx) => { (TOOLS.get("mark") as any)(ctx, "q"); return 1; } });\n`,
    manual: /`seen` \(\w+\.ts:\d+\), whose `ctx` goes where it is not followed\. A query or an action among them has no `ctx\.txn`, and fails if it comes to one/,
  },
  // The error of a write whose trigger may have filled it is caught.
  m2Caught: { source: lend(input(), undefined, `try { await ctx.db.insert("docs", { body: "third" }); } catch { await ctx.db.insert("audit", { by: "caught" }); }`), manual: /^a write that may fill `touchedState` is inside a `try` with a `catch`: `lendFn` \(\w+\.ts:\d+\)\. .*`TxnStateRolledBack`/ },
  m2InHelper: { source: lend(input(), `${TRIGGER}\n${INDEX}\nconst put = async (ctx: MutationCtx, body: string) => { await ctx.db.insert("docs", { body }); };`, `try { await put(ctx, "third"); } catch (e) { throw e; }`), manual: /is inside a `try` with a `catch`: `lendFn`/ },
  m2OtherTable: { source: lend(input(), undefined, `try { await ctx.db.insert("audit", { by: "third" }); } catch { throw new Error("denied"); }`) },
  // An optional field that every caller has: nothing changes. One that a caller has not: what that one does is said.
  optional: { source: lend(input(), NOTE(`if (ctx.touched) ctx.touched.add(by); else await reindex(ctx, new Set([by]));`), `await note(ctx, "n");`) },
  chained: { source: both(NOTE(`ctx.touched?.add(by);`)), manual: DIFFERS },
  fallback: { source: both(NOTE(`if (ctx.touched) ctx.touched.add(by); else await reindex(ctx, new Set([by]));`)), manual: DIFFERS },
  nullish: { source: both(NOTE(`const run = ctx.touched ?? new Set<string>(); run.add(by);`)), manual: DIFFERS },
  named: { source: both(`interface RunCtx extends MutationCtx { touched?: Set<string> }\n${NOTE(`ctx.touched?.add(by);`, "RunCtx")}`), manual: DIFFERS },
  optionalArgument: { source: both(`${TRIGGER}\n${INDEX}\nconst put = async (ctx: MutationCtx, by: string, run?: Set<string>) => { if (run) run.add(by); else await reindex(ctx, new Set([by])); };`, `await put(ctx, "p", (ctx as any).touched);`), manual: DIFFERS },
};

const STOPS: Record<string, Case> = {
  // Only a mutation has `ctx.txn`.
  inQuery: { source: `${lend(input(), NOTE(`ctx.touched?.add(by); await ctx.db.query("docs").first();`, "QueryCtx & { touched?: Set<string> }"), `await note(ctx, "n");`)}export const seen = query({ args: {}, handler: async (ctx) => { await note(ctx, "q"); return 1; } });\n`, stops: /`ctx\.touched` is read at .* for `seen` \(\w+\.ts:\d+\) too, which is no mutation/ },
  // The flush empties the value and fills it again: in Convex the check throws, in Ember that is a second round.
  b1Refills: { source: lend(input({ made: "const touched = new Set<string>(); const c = triggers.wrapDB({ ...ctx, touched });", ctx: "c", hook: `async () => { await again(c, touched); if (touched.size) throw new Error("denied"); }` }), `${TRIGGER}\nconst again = async (ctx: MutationCtx, touched: Set<string>) => { const all = [...touched]; touched.clear(); for (const by of all) if (by.length < 9) await ctx.db.insert("docs", { body: by + "x" }); };`), stops: /uses `touched` while it is flushed/ },
  // The value of the check that is asked before a later flush does not say what that one does to it.
  b1TooEarly: { source: LATER(CHECK, ""), stops: /uses `touched` after it was flushed/ },
  b2Start: { source: lend(input({ made: "", ctx: "triggers.wrapDB({ ...ctx, ...start() })", hook: "async ({ ctx: c }: any) => { await reindex(c, new Set()); }" }), `const closed = true;\nconst start = () => { if (closed) throw new Error("denied"); return { touched: new Set<string>() }; };\n${TRIGGER}\n${INDEX}`), stops: /may add, or replace, what the triggers read/ },
  hookGiven: { source: RUNNING({ hook: "async ({ ctx: c }: any) => { await finish(c, runs); }" }), stops: /`onSuccess` is not a function without parameters that is written in what `input` returns/ },
  // (What makes it does more than answer: here it throws.)
  startThrows: { source: RUNNING({ start: `const closed = true;\nconst start = (): Runs => { if (closed) throw new Error("denied"); return { words: new Set(), totals: { n: 0 } }; };` }), stops: /may add, or replace, what the triggers read/ },
  b2Throws: { source: lend(input({ made: "const touched = open();" }), `const open = (): Set<string> => { throw new Error("denied"); };\n${TRIGGER}\n${INDEX}`), stops: /what makes `touched` is more than literals/ },
  b2Counts: { source: lend(input({ made: "const touched = open();", hook: "async () => { await tell(ctx, touched); }" }), `let n = 0;\nconst open = () => ({ n: ++n, all: new Set<string>() });\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.all.add("x"); });\nconst tell = async (ctx: MutationCtx, t: { n: number }) => { await ctx.db.insert("audit", { by: "n" + t.n }); };`), stops: /what makes `touched` is more than literals/ },
  b2Shared: { source: lend(input({ made: "const touched = open();" }), `const shared = new Set<string>();\nconst open = () => shared;\n${TRIGGER}\n${INDEX}`), stops: /what makes `touched` is more than literals/ },
  b3Under: { source: `${TRIGGER}\n${INDEX}\n${COUNTS_ROWS}\nexport const lend = customMutation(staff, ${input()});\nexport const lendFn = ${ADD("lend")};\n`, stops: /what it is built on has an `onSuccess`, which convex-helpers runs after this one's/ },
  // (The same with the states that one loop flushes: no `flush` of their own.)
  b3UnderLoop: { source: `${COUNTS_ROWS}\n${RUNNING().replace("customMutation(mutation,", "customMutation(staff,")}`, stops: /what it is built on has an `onSuccess`, which convex-helpers runs after this one's/ },
  b5Reads: { source: `${TRIGGER}\nconst reindex = async (ctx: MutationCtx & { readOnly?: boolean }, t: Set<string>) => { if (ctx.readOnly && t.size) throw new Error("denied"); for (const by of t) await ctx.db.insert("audit", { by }); };\nconst staff = customMutation(mutation, customCtx(async (ctx) => ({ readOnly: !(await ctx.auth.getUserIdentity()) })));\nexport const lend = customMutation(staff, ${input()});\nexport const lendFn = ${ADD("lend")};\n`, stops: /`reindex\(ctx, state\)` reads `readOnly` of its `ctx`/ },
  fromCtx: { source: lend(input({ made: "const touched = new Set<string>([(await ctx.db.query(\"docs\").collect()).length + \"\"]);" })), stops: /what makes `touched` is more than literals/ },
  sharedByAll: { source: lend(input({ made: "" }), `const touched = new Set<string>();\n${TRIGGER}\n${INDEX}`), stops: /what makes `touched` is more than literals/ },
  usedBefore: { source: lend(input({ made: `const touched = new Set<string>(); touched.add("first");` })), stops: /uses `touched` for more than/ },
  condition: { source: lend(input({ hook: "async () => { if (touched.size > 1) await reindex(ctx, touched); }" })), stops: /is not a call that flushes one of them, always/ },
  andMore: { source: lend(input({ hook: `async () => { await reindex(ctx, touched); await ctx.db.insert("audit", { by: "after" }); }` })), stops: /is not a call that flushes/ },
  result: { source: lend(input({ hook: "async ({ result }) => { await tell(ctx, touched, result); }" }), `${TRIGGER}\nconst tell = async (ctx: MutationCtx, touched: Set<string>, result: any) => { for (const by of touched) await ctx.db.insert("audit", { by: by + result }); };`), stops: /is not a call that flushes/ },
  twice: { source: lend(input({ hook: "async () => { await reindex(ctx, touched); await reindex(ctx, touched); }" })), stops: /flushes `touched` more than once/ },
  fromItsCtx: { source: lend(input({ made: "const touched = new Set<string>(); const c = triggers.wrapDB({ ...ctx, touched });", ctx: "c", hook: "async () => { await all(c); }" }), `${TRIGGER}\nconst all = async (ctx: any) => { for (const by of ctx.touched) await ctx.db.insert("audit", { by }); };`), stops: /is not a call that flushes/ },
  together: { source: lend(input({ hook: "async () => { await Promise.all([reindex(ctx, touched)]); }" })), stops: /is not a call that flushes/ },
  written: { source: lend(input(), undefined, "ctx.touched = new Set();"), stops: /not a read of `ctx\.touched`/ },
  pattern: { source: lend(input(), undefined, "const { touched } = ctx; touched.add(\"mine\");"), stops: /not a read of `ctx\.touched`/ },
  element: { source: lend(input(), undefined, "ctx[\"touched\"].add(\"mine\");"), stops: /not a read of `ctx\.touched`/ },
  unknown: { source: lend(input(), undefined, "((x: any) => x)(ctx).touched.add(\"mine\");"), stops: /not a read of `ctx\.touched`/ },
  spread: { source: lend(input(), undefined, "(() => ({ ...ctx, touched: 1 }))();"), stops: /not a read of `ctx\.touched`/ },
  alsoAnother: { source: `${lend(input())}export const other = customQuery(query, customCtx(async () => ({ touched: new Set(["q"]) })));\nexport const otherFn = other({ args: {}, handler: async (ctx: any) => [...ctx.touched] } as any);\n`, stops: /another builder adds `touched` too/ },
  // In Ember every write fires triggers: a flush that wrote to a table of theirs through a plain `ctx` would run them.
  firesNow: { source: lend(input({ hook: "async () => { await back(ctx, touched); }" }), `${TRIGGER}\nconst back = async (ctx: MutationCtx, touched: Set<string>) => { if (touched.size) await ctx.db.insert("docs", { body: "index" }); };`), stops: /writes through a `ctx\.db` that fires no triggers/ },
  // `audit`'s trigger counts what the flush writes there, after the count was written out.
  refills: { source: TWICE(""), stops: /`sum\(ctx, state\)`, or a trigger that its writes run, uses `totals` while it is flushed/ },
  // (A check after it does not help: it lets the call through in Convex, and in Ember every call fails.)
  refillsChecked: { source: LATER("", CHECK), stops: /`sum\(ctx, state\)`, or a trigger that its writes run, uses `touched` after it was flushed.*every such call fails/ },
  readsChecked: {
    source: lend(
      `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(c, touched); await sum(c, totals); if (touched.size > 100) throw new Error("many"); } }; } }`,
      `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx.totals.n++; } });\n${INDEX}\nconst sum = async (ctx: MutationCtx & { touched: Set<string> }, t: { n: number }) => { await ctx.db.insert("audit", { by: t.n + " of " + ctx.touched.size }); };`,
    ),
    stops: /`sum\(ctx, state\)`, or a trigger that its writes run, uses `touched` after it was flushed/,
  },
  refillsBefore: { source: LATER("", ""), stops: /`sum\(ctx, state\)`, or a trigger that its writes run, uses `touched` after it was flushed/ },
  // In Ember a write runs the triggers of every `Triggers`, in Convex those of the one that wraps it.
  refillsByOther: { source: lend(FLUSHED, `${TRIGGER}\n${INDEX}\n${OTHERS}others.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert") ctx.touched?.add("again"); });`), stops: /`reindex\(ctx, state\)`, or a trigger that its writes run, uses `touched` while it is flushed/ },
  refillsThroughOther: { source: lend(FLUSHED, `${TRIGGER}\n${INDEX}\n${OTHERS}others.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert") await ctx.db.insert("docs", { body: "back" }); });`), stops: /`reindex\(ctx, state\)`, or a trigger that its writes run, uses `touched` while it is flushed/ },
  firesOther: { source: lend(FLUSHED, `${TRIGGER}\n${INDEX}\n${OTHERS}others.register("audit", async (ctx: any, change: any) => { if (change.newDoc?.by === "denied") throw new Error("denied"); });`), stops: /`ctx\.db\.insert\("audit", \{ by \}\)` writes, or may write, to `audit`, which has a trigger of another `Triggers`/ },
  recordOrder: { source: RUNNING({ finish: `const finish = async (ctx: any, runs: any) => { await Promise.all(Object.keys(RUNS).map((k) => (RUNS as any)[k].flush(ctx, runs[k]))); };` }), stops: /is a Promise that is not awaited there/ },
  // Not from the object: by a name that is not written, from the `ctx`.
  recordOfCtx: { source: RUNNING({ finish: `const finish = async (ctx: any) => { for (const k of Object.keys(RUNS)) await (RUNS as any)[k].flush(ctx, ctx[k]); };`, hook: "async () => { await finish(running); }" }), stops: /`onSuccess` reads what is not known of its `ctx`/ },
  // What calls the builder's function by itself says whether its writes are ever flushed.
  aloneNever: { source: NAMED(ALONE(`await put((await withTouched(ctx)).ctx);`)), stops: /`withTouched\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else than the `input` of a builder/ },
  aloneFlushed: { source: NAMED(ALONE(`const made = await withTouched(ctx); await put(made.ctx); await made.onSuccess();`)), stops: /`withTouched\(ctx\)` \(b\.ts:\d+\) uses the function/ },
  aloneInHelper: { source: NAMED(`export const forTest = async (ctx: MutationCtx) => { if (process.env.NEVER) throw new Error("tests only"); return (await withTouched(ctx)).ctx; };\n${ALONE("await put(await forTest(ctx));")}`), stops: /`withTouched\(ctx\)` \(b\.ts:\d+\) uses the function/ },
  aloneByAnother: { source: NAMED(`const other = withTouched;\n${ALONE("await put((await other(ctx)).ctx);")}`), stops: /`other = withTouched` \(b\.ts:\d+\) uses the function/ },
};

describe("ember migrate convex: what a builder keeps for its triggers", () => {
  it.each(Object.entries(CONVERTS))("%s", async (name, c) => void (await check(name, c)), 60_000);
  // Built without the builder, with a handler that is not written in place. One item for each: its own, when it has one.
  it("names the functions whose handler is not found, each in one item", async () => {
    const a = await app(
      "states-handlers",
      `${HEAD}${PRE}${lend(input(), `${MARK}\nconst logged = (f: any) => (ctx: any, args: any) => f(ctx, args);\nconst make = (by: string) => async (ctx: MutationCtx) => { mark(ctx, by); return 1; };\nconst def = { args: {}, handler: async (ctx: MutationCtx) => { mark(ctx, "d"); return 1; } };`, `mark(ctx, "n");`)}export const m1 = mutation({ args: {}, returns: v.number(), handler: logged(async (ctx: MutationCtx) => { mark(ctx, "l"); return 1; }) });\nexport const m2 = mutation({ args: {}, handler: make("m") });\nexport const m3 = mutation(def);\nexport const q1 = query({ args: {}, returns: v.number(), handler: logged(async () => 1) });\nexport const a1 = action({ args: {}, returns: v.number(), handler: logged(async () => 1) });\n`,
    );
    const kinds = { lendFn: "mutation", m1: "mutation", m2: "mutation", m3: "mutation", q1: "query", a1: "action" } as const;
    const out = await compare(a, Object.entries(kinds).map(([fn, kind]) => ({ fn, kind, ...(fn === "lendFn" ? {} : { args: { id: undefined } }) })));
    // (Two that did convert have a state where they had none, as their items say: it is flushed. Two stay, and fail until someone acts.)
    expect(Object.keys(holes(out)).sort(), a.text).toEqual(["m1", "m2", "m3", "q1"]);
    for (const [fn, by] of [["m2", "m"], ["m3", "d"]] as const) {
      expect(out[fn]!.converted, fn).toEqual(out[fn]!.original);
      expect(JSON.stringify(out[fn]!.wrote), fn).toContain(`{"by":"${by}"}`);
    }
    for (const fn of ["m1", "q1"]) for (const x of out[fn]!.converted) expect(x, fn).toEqual({ error: expect.stringMatching(/returned a Promise/) });
    const items = (code: string, what = /./) => a.r.findings.filter((f) => f.code === code && f.severity === "manual" && what.test(f.message)).map((f) => f.message);
    expect(reasons(a)).toBeUndefined();
    const state = items("txn-state");
    expect(state).toHaveLength(1);
    expect(state[0]).toMatch(/: `m2` \(\w+\.ts:\d+\), `m3` \(\w+\.ts:\d+\), `a1` \(\w+\.ts:\d+\), whose handler is not followed\. A query or an action among them has no `ctx\.txn`/);
    const own = items("unread-handler");
    expect(own.map((m) => /^\w+ (\w+)/.exec(m)![1])).toEqual(["m1", "q1"]);
    for (const m of own.slice(0, 1)) expect(m).toMatch(/may come to a read of it: it had none, and now it has one.*its writes fired no trigger, and in Ember they do \(`docs`\)|its writes fired no trigger, and in Ember they do \(`docs`\).*it had none, and now it has one/);
    expect(own[1]).toMatch(/may come to a read of it: it has no `ctx\.txn`, so that read fails$/);
    // (`m3` writes to no table itself, and what is not known of the others is said there.)
    expect(items("trigger-builder")).toEqual([]);
  }, 60_000);
  it.each(Object.entries(STOPS))("refuses: %s", async (name, c) => void (await check(name, c)), 60_000);
});
