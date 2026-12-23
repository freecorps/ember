// What a convex-helpers builder keeps for its triggers and writes out in `onSuccess` → `defineTxnState` (#240,
// docs/design/txn-state.md §3 "Codemod mapping"). Each app runs twice, as it was written and converted: what each
// function answers and writes is the same, or it refuses.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes, type App } from "./migrate-app.ts";

const reasons = (a: App, builder = "lend") => a.r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;
const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
/** Two books, and what the state has by then. */
const ADD = (builder: string, more = "") => `${builder}({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { const book = await ctx.db.get(id); for (const n of [1, 2]) await ctx.db.insert("docs", { body: book.body + n }); ${more} return book.body; } } as any)`;
const TRIGGER = `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.add(change.newDoc!.body); });`;
const INDEX = `const reindex = async (ctx: MutationCtx, bodies: Set<string>) => { for (const by of bodies) await ctx.db.insert("audit", { by }); };`;
/** (Not the row the test itself writes.) */
const NEW = `const isNew = (change: any) => change.operation === "insert" && change.newDoc.body !== "secret";\n`;
const PRE = `const triggers = new Triggers<any, any>();\n${NEW}`;
const input = (o: { made?: string; ctx?: string; hook?: string; before?: string; more?: string } = {}) =>
  `{ args: {}, input: async (ctx) => { ${o.before ?? ""} ${o.made ?? "const touched = new Set<string>();"} return { ctx: ${o.ctx ?? "triggers.wrapDB({ ...ctx, touched })"}, args: {}, onSuccess: ${o.hook ?? "async () => { await reindex(ctx, touched); }"} ${o.more ?? ""} }; } }`;

interface Case {
  source: string;
  files?: Record<string, string>;
  /** The functions called, `lendFn` when none is said. */
  calls?: string[];
  stops?: RegExp;
  /** What the one manual item about the state says. */
  manual?: RegExp;
  has?: Array<string | RegExp>;
}
const lend = (custom: string, pre = `${TRIGGER}\n${INDEX}`, more = "") => `${pre}\nexport const lend = customMutation(mutation, ${custom});\nexport const lendFn = ${ADD("lend", more)};\n`;

/** A helper that takes what is kept as an optional field of `ctx`, and one more function that calls it, built without the builder. */
const NOTE = (use: string, type = "MutationCtx & { touched?: Set<string> }") => `${TRIGGER}\n${INDEX}\nconst note = async (ctx: ${type}, by: string) => { ${use} };`;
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
const FINISH = `const finish = async (ctx: RunCtx) => { for (const k of Object.keys(RUNS) as (keyof typeof RUNS)[]) await RUNS[k].flush(ctx, ctx[k] as never); };`;
const RUNNING = (o: { start?: string; finish?: string; ctx?: string; hook?: string } = {}) =>
  lend(`{ args: {}, input: async (ctx) => { const running = triggers.wrapDB(${o.ctx ?? "{ ...ctx, ...start() }"}); return { ctx: running, args: {}, onSuccess: ${o.hook ?? "async () => { await finish(running as any); }"} }; } }`, `${RUNS}\n${o.start ?? START}\n${o.finish ?? FINISH}`);

/** Triggers on both tables, and flushes that fire them. */
const TWICE = (check: string) =>
  lend(
    `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(c, touched); await sum(c, totals); ${check} } }; } }`,
    `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.add(change.newDoc!.body); });\ntriggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && !change.newDoc!.by.startsWith("rows")) ctx.totals.n++; });\n${INDEX}\nasync function sum(ctx: MutationCtx, totals: { n: number }) { const { n } = totals; totals.n = 0; if (n) await ctx.db.insert("audit", { by: "rows " + n }); }`,
  );

const CONVERTS: Record<string, Case> = {
  inline: { source: lend(input()), has: [/create: \(\) => new Set<string>\(\),\n  flush: \(ctx, state\) => reindex\(ctx, state\),\n\}\);/, "export const lend = mutation;", "ctx.txn.get(touchedState).add(change.newDoc!.body)"] },
  signed: { source: lend(input({ before: SIGNED, ctx: "triggers.wrapDB({ ...ctx, reader: 1, touched })" }), undefined, `await ctx.db.insert("audit", { by: "reader " + ctx.reader });`), has: ["({ ...ctx, reader: 1 })"] },
  held: {
    source: `${lend("desk", `${TRIGGER}\n${INDEX}\n/** The desk. */\nconst desk = { args: {}, input: async (ctx: any) => { const touched = new Set<string>(); return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess: async () => { await reindex(ctx, touched); } }; } };`)}export const again = customMutation(mutation, desk);\nexport const againFn = ${ADD("again")};\n`,
    calls: ["lendFn", "againFn"],
    has: ["export const lend = mutation;", "export const again = mutation;"],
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
  checked: { source: TWICE(`if (totals.n > 0) throw new Error("late");`) },
  throughHelper: { source: lend(input({ hook: "async ({ ctx: c }) => { await finish(c, touched); }" }), `${TRIGGER}\n${INDEX}\nasync function finish(ctx: MutationCtx, touched: Set<string>) { await reindex(ctx, touched); }`), has: ["flush: (ctx, state) => finish(ctx, state)"] },
  quoted: { source: lend(`{ "args": {}, "input": async (ctx) => { const touched = new Set<string>(); return { "ctx": triggers.wrapDB({ ...ctx, "touched": touched }), "args": {}, "onSuccess": async ({ "ctx": c }) => { await reindex(c as any, touched); } }; } }`), has: ["export const lend = mutation;"] },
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
  record: { source: RUNNING(), has: ["flush: (ctx: MutationCtx, run: T) => void;", "create: () => RUNS.words.create(),", "flush: (ctx, state) => RUNS.totals.flush(ctx, state),", "order: 2,", /^(?![\s\S]*\bfinish\b)(?![\s\S]*\bstart\b)/] },
  recordEntries: {
    source: RUNNING({
      start: `function start(): any { return Object.fromEntries(Object.entries(RUNS).map(([k, run]) => [k, run.create()])); }`,
      finish: `async function finish(ctx: any) { for (const [k, run] of Object.entries(RUNS)) { await run.flush(ctx, ctx[k]); } for (const [k, run] of Object.entries(RUNS)) if (run.pending(ctx[k])) throw new Error("late " + k); }`,
    }),
  },
  recordHeld: { source: RUNNING({ start: `${START}\nconst KEYS = Object.keys(RUNS) as (keyof typeof RUNS)[];`, finish: `const finish = async (ctx: any, runs: Runs) => { for (const k of KEYS) { const run = RUNS[k]; await run.flush(ctx, runs[k] as never); } };`, hook: `async () => { await finish(running, running); }` }) },
  recordWritten: { source: RUNNING({ ctx: "{ ...ctx, words: RUNS.words.create(), totals: RUNS.totals.create() }", start: "", finish: "", hook: `async () => { await RUNS.totals.flush(running, (running as any).totals); await RUNS.words.flush(running, (running as any).words); }` }), has: [/order: 2,[\s\S]*order: 1,/] },
  // Handed to a helper, alone or in an object.
  argument: { source: lend(input(), `${TRIGGER}\n${INDEX}\nconst put = (run: Set<string>, by: string) => { run.add(by); };`, `put(ctx.touched, "p");`), has: ["put(ctx.txn.get(touchedState), \"p\")"] },
  inObject: { source: lend(input(), `${TRIGGER}\n${INDEX}\nconst put = ({ run, by }: { run: Set<string>; by: string }) => { run.add(by); };`, `put({ run: ctx.touched, by: "p" });`), has: ["run: ctx.txn.get(touchedState)"] },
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
  fromCtx: { source: lend(input({ made: "const touched = new Set<string>([(await ctx.db.query(\"docs\").collect()).length + \"\"]);" })), stops: /`touched` is made from the call/ },
  sharedByAll: { source: lend(input({ made: "" }), `const touched = new Set<string>();\n${TRIGGER}\n${INDEX}`), stops: /`touched` is made from the call/ },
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
  refills: { source: TWICE(""), stops: /`sum\(ctx, state\)`, or a trigger that its writes run, uses `totals` after it was flushed/ },
  recordOrder: { source: RUNNING({ finish: `const finish = async (ctx: any) => { await Promise.all(Object.keys(RUNS).map((k) => (RUNS as any)[k].flush(ctx, ctx[k]))); };` }), stops: /is not a call that flushes/ },
  recordSome: { source: RUNNING({ finish: `const finish = async (ctx: any) => { for (const k of Object.keys(RUNS)) if (k !== "totals") await (RUNS as any)[k].flush(ctx, ctx[k]); };` }), stops: /is not a call that flushes/ },
  recordUsed: { source: `${RUNNING()}export const more = finish;\n`, stops: /uses `finish` for more/ },
};

async function check(name: string, c: Case) {
  const a = await app(`states-${name}`, `${HEAD}${/export const triggers/.test(Object.values(c.files ?? {}).join()) ? "" : PRE}${c.source}`, c.files);
  const calls = c.calls ?? ["lendFn"];
  const why = reasons(a);
  if (c.stops) {
    expect(why, a.text).toMatch(c.stops);
    expect(calls.filter((fn) => !a.refuses(fn))).toEqual([]);
    expect(a.text).not.toContain("defineTxnState(");
    // The trigger that would find nothing refuses too.
    expect(a.r.findings.some((f) => f.code === "trigger" && f.severity === "manual")).toBe(true);
    return a;
  }
  expect(why, a.text).toBeUndefined();
  const out = await compare(a, calls.map((fn) => ({ fn, kind: "mutation" as const })));
  expect(holes(out), a.text).toEqual({});
  for (const x of Object.values(out)) expect(x.converted.some((r) => "value" in r)).toBe(true);
  // (`as any`, in every handler here.)
  expect((a.gen.warnings ?? []).filter((w) => !/return type could not be inferred/.test(w))).toEqual([]);
  // (A function built without the builder also has the item about the triggers its writes fire now.)
  expect(a.r.findings.filter((f) => f.severity === "manual" && !(c.manual && f.code === "trigger-builder")).map((f) => f.message)).toEqual(c.manual ? [expect.stringMatching(c.manual)] : []);
  expect(a.r.findings.some((f) => f.code === "txn-state")).toBe(true);
  for (const h of c.has ?? []) expect(a.text).toMatch(typeof h === "string" ? new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : h);
  return a;
}

describe("ember migrate convex: what a builder keeps for its triggers", () => {
  it.each(Object.entries(CONVERTS))("%s", async (name, c) => void (await check(name, c)), 60_000);
  it.each(Object.entries(STOPS))("refuses: %s", async (name, c) => void (await check(name, c)), 60_000);
});
