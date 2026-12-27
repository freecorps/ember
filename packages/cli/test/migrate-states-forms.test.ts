// The forms the codemod reads to turn what a builder keeps for its triggers into `defineTxnState` (states.ts), each with
// variations that have one statement or one operator more. An accepted form converts. A variation does the same as in Convex,
// or its builder refuses: never something else, which is what reading it as the simpler form would give.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";
import { ADD, INDEX, input, lend, PRE, reasons, TRIGGER } from "./migrate-states-app.ts";

let n = 0;
/** Whether it converts; when it does, both answer and write the same, also in a mutation that touches nothing. */
async function converts(source: string, files?: Record<string, string>): Promise<boolean> {
  const text = `${HEAD}${PRE}${source}export const idle = lend({ args: { id: v.id("docs") }, handler: async () => 1 });\n`;
  const only = await app(`form-${++n}`, text, files, true);
  if (reasons(only)) return false;
  const a = await app(`form-${n}-run`, text, files);
  const calls = ["lendFn", "idle"].filter((fn) => new RegExp(`\\b${fn} = lend\\(`).test(text));
  expect(holes(await compare(a, calls.map((fn) => ({ fn, kind: "mutation" as const })))), a.text).toEqual({});
  return true;
}
type Forms = Record<string, { accepted: string; variations: Record<string, string | { source: string; files: Record<string, string> }> }>;
/** `same`: the variations that convert, by name. The others refuse. */
function table(what: string, forms: Forms, same: readonly string[] = []): void {
  describe(what, () => {
    for (const [form, { accepted, variations }] of Object.entries(forms)) {
      it(`${form}: accepted`, async () => void expect(await converts(accepted)).toBe(true), 60_000);
      it.each(Object.entries(variations))(`${form}, %s`, async (name, v) => void expect(await (typeof v === "string" ? converts(v) : converts(v.source, v.files))).toBe(same.includes(`${form}, ${name}`)), 60_000);
    }
  });
}

// ------------------------------------------------------------------------------------------------ what makes the value

/** `made`: the expression in `input`. `pre`: what the module has. The value is written out as text when it is not `empty`. */
const kept = (made: string, fill: string, empty: string, pre = "") =>
  lend(
    input({ made: `const touched = ${made};`, hook: "async () => { await tell(ctx, touched); }" }),
    `${pre}\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { const by = change.newDoc!.body; ${fill} } });
const show = (x: any): any => (x instanceof Set || x instanceof Map ? [...x] : x);
const tell = async (ctx: MutationCtx, t: any) => { const by = JSON.stringify(show(t)); if (by !== ${JSON.stringify(empty)}) await ctx.db.insert("audit", { by }); };`,
  );
const SET = "ctx.touched.add(by);";
const COUNT = "ctx.touched.n++;";
const open = (declared: string, fill = COUNT, empty = `{"n":0}`) => kept("open()", fill, empty, declared);
/** What the module has for the variations to use. */
const OUTER = "let count = 0; const none = 0; const shared = new Set<string>(); const LIST: string[] = [];\n";

table("what makes the value", {
  literal: {
    accepted: kept(`{ n: 0, all: [] as string[], "last": null as string | null, on: false, at: -1 }`, "ctx.touched.n++; ctx.touched.all.push(by); ctx.touched.last = by;", `{"n":0,"all":[],"last":null,"on":false,"at":-1}`),
    variations: {
      named: kept("{ n: none }", COUNT, `{"n":0}`, OUTER),
      operator: kept("{ n: 0 + count }", COUNT, `{"n":0}`, OUTER),
      increment: kept("{ n: ++count }", COUNT, `{"n":0}`, OUTER),
      conditional: kept("{ n: count ? 1 : 0 }", COUNT, `{"n":0}`, OUTER),
      sharedMember: kept("{ n: 0, all: LIST }", "ctx.touched.all.push(by);", `{"n":0,"all":[]}`, OUTER),
      spread: kept("{ n: 0, ...{ all: LIST } }", "ctx.touched.all.push(by);", `{"n":0,"all":[]}`, OUTER),
      computed: kept(`{ n: 0, ["k" + count++]: 1 }`, COUNT, `{"n":0,"k0":1}`, OUTER),
      getter: kept("{ get n() { return count++; } }", "ctx.touched.n;", `{"n":0}`, OUTER),
      method: kept("{ n: 0, up() { count++; } }", "ctx.touched.up(); ctx.touched.n++;", `{"n":0}`, OUTER),
      clock: kept("{ n: 0, at: Date.now() }", COUNT, `{"n":0}`, OUTER),
      template: kept("{ n: 0, of: `${count++}` }", COUNT, `{"n":0}`, OUTER),
      comma: kept("(count++, { n: count })", COUNT, `{"n":0}`, OUTER),
    },
  },
  set: {
    accepted: kept(`new Set<string>(["first"])`, SET, `["first"]`),
    variations: {
      ofAList: kept("new Set<string>(LIST)", SET, "[]", OUTER),
      ofAnother: kept("new Set<string>(shared)", `${SET} shared.add(by);`, "[]", OUTER),
      ofACall: kept(`new Set<string>("ab".split(""))`, SET, `["a","b"]`),
      added: kept(`new Set<string>().add("x" + count++)`, SET, `["x0"]`, OUTER),
      shared: kept("shared", SET, "[]", OUTER),
      ownClass: kept("new Bag()", SET, "[]", `class Bag extends Set<string> { constructor() { super(); this.add("mine"); } }`),
      ownSet: kept("new Set<string>()", SET, "[]", `const Set = class extends (globalThis.Set as any) { constructor() { super(); (this as any).add("mine"); } } as any as SetConstructor;`),
      either: kept("LIST.length ? new Set<string>() : shared", SET, "[]", OUTER),
    },
  },
  map: { accepted: kept(`new Map<string, number>([["a", 1]])`, "ctx.touched.set(by, 1);", `[["a",1]]`), variations: { ofEntries: kept("new Map<string, number>(Object.entries({ a: count++ }))", "ctx.touched.set(by, 1);", `[["a",0]]`, OUTER) } },
  array: { accepted: kept("new Array<string>()", "ctx.touched.push(by);", "[]"), variations: { filled: kept("new Array<string>(2).fill(`${count++}`)", "ctx.touched.push(by);", `["0","0"]`, OUTER), spread: kept("[...LIST]", "ctx.touched.push(by); LIST.push(by);", "[]", OUTER) } },
  function: {
    accepted: open("const open = () => ({ n: 0 });"),
    variations: {
      statement: open(`${OUTER}const open = () => { count++; return { n: 0, count }; };`),
      throws: open(`${OUTER}const open = () => { if (!count) throw new Error("denied"); return { n: 0 }; };`),
      logs: open(`${OUTER}function open() { LIST.push("x"); return { n: LIST.length }; }`),
      local: open(`${OUTER}const open = () => { const n = count++; return { n }; };`),
      twoReturns: open(`${OUTER}const open = () => { if (count++) return { n: 5 }; return { n: 0 }; };`),
      tried: open(`${OUTER}const open = () => { try { return { n: 0 }; } finally { count++; } };`),
      comma: open(`${OUTER}const open = () => (count++, { n: count });`),
      byDefault: open(`${OUTER}const open = (all = LIST) => ({ n: 0, all });`, "ctx.touched.all.push(by);", `{"n":0,"all":[]}`),
      shared: open(`${OUTER}const open = () => shared;`, SET, "[]"),
      assigned: open(`${OUTER}let open = () => ({ n: 0 }); open = () => ({ n: 7 });`),
      nested: open(`${OUTER}const inner = () => { count++; return [count]; };\nconst open = () => ({ n: 0, all: inner() });`),
      generator: open(`${OUTER}const open = ((): any => ({ n: 0, next: count++ })) as any;`),
    },
  },
  declaredFunction: { accepted: open("const all = () => [] as string[];\nfunction open() { return { n: 0, all: all() }; }", COUNT, `{"n":0,"all":[]}`), variations: {} },
});

/** `given`: the literal that `wrapDB` gets. */
const wrapped = (given: string, pre = "", use = "", made?: string) => lend(input({ ctx: `triggers.wrapDB(${given})`, ...(made ? { made } : {}) }), `${TRIGGER}\n${INDEX}\n${OUTER}${pre}`, use);
const MINE = `touched: new Set<string>(["mine"])`;

table("the literal given to `wrapDB`", {
  literal: {
    accepted: wrapped("{ ...ctx, more: 1, ...{ other: 2 }, touched }", "", `await ctx.db.insert("audit", { by: "x" + ctx.more + ctx.other });`),
    variations: {
      "a constant after it": wrapped("{ ...ctx, touched, ...more }", `const more = { ${MINE} };`),
      "a call after it": wrapped("{ ...ctx, touched, ...more() }", `const more = () => ({ ${MINE} });`),
      "a call with a statement after it": wrapped("{ ...ctx, touched, ...more() }", `const more = () => { const x = { ${MINE} }; return x; };`),
      "a call with an argument after it": wrapped("{ ...ctx, touched, ...more(1) }", `const more = (n: number) => ({ ${MINE}, n });`),
      "a condition after it": wrapped("{ ...ctx, touched, ...(count++ ? {} : more) }", `const more = { ${MINE} };`),
      "the same key again": wrapped(`{ ...ctx, touched, ["touched"]: new Set<string>(["mine"]) }`),
      "a computed key": wrapped(`{ ...ctx, touched, [key]: new Set<string>(["mine"]) }`, `const key: string = "touched";`),
      "another object": wrapped("LIST.length ? ctx : { ...ctx, touched }"),
      "a changed one": lend(input({ made: "const touched = new Set<string>(); const given: any = { ...ctx, touched }; given.touched = new Set();", ctx: "triggers.wrapDB(given)" }), `${TRIGGER}\n${INDEX}`),
      "a value that was changed": wrapped("{ ...ctx, touched }", "", "", `const touched = new Set<string>(); touched.add("mine");`),
      "a let": wrapped("{ ...ctx, touched }", "", "", `let touched = new Set<string>(); touched = new Set(["mine"]);`),
    },
  },
});

// ------------------------------------------------------------------------------------------------ what flushes it

const RUNS = `const RUNS = {
  words: { create: () => new Set<string>(), flush: async (ctx: MutationCtx, run: Set<string>) => { for (const by of run) await ctx.db.insert("audit", { by }); run.clear(); }, late: (run: Set<string>) => run.size > 0 },
  totals: { create: () => ({ n: 0 }), flush: async (ctx: MutationCtx, run: { n: number }) => { if (run.n) await ctx.db.insert("audit", { by: "total " + run.n }); run.n = 0; }, late: (run: { n: number }) => run.n > 0 },
} as const;
const KEYS = Object.keys(RUNS) as (keyof typeof RUNS)[];
triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.words.add(change.newDoc!.body); ctx.totals.n++; } });
const start = () => Object.fromEntries(KEYS.map((k) => [k, RUNS[k].create()])) as any;
let count = 0;`;
/** One object with all of them: what flushes it is not read, but moved as it is. */
const loop = (body: string) => lend(`{ args: {}, input: async (ctx) => { const runs = start(); const running: any = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: running, args: {}, onSuccess: async () => { ${body} } }; } }`, RUNS);
const two = (body: string, pre = "") =>
  lend(
    `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; return { ctx: triggers.wrapDB({ ...ctx, touched, totals }), args: {}, onSuccess: ${body} }; } }`,
    `let count = 0;\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx.totals.n++; } });\n${INDEX}\nconst sum = async (ctx: MutationCtx, t: { n: number }) => { if (t.n) await ctx.db.insert("audit", { by: "total " + t.n }); };\n${pre}`,
  );
const BOTH = ["await reindex(ctx, touched);", "await sum(ctx, totals);"];
/** One more statement at each place: before, between, after. */
const everywhere = (name: string, statement: string, at = [0, 1, 2]): Record<string, string> =>
  Object.fromEntries(at.map((i) => [`${name} ${["before", "between", "after"][i]}`, two(`async () => { ${[...BOTH.slice(0, i), statement, ...BOTH.slice(i)].join(" ")} }`)]));
const FINISH = "const finish = async (ctx: MutationCtx, touched: Set<string>, totals: { n: number }) => {";

table(
  "what `onSuccess` does",
  {
    block: {
      accepted: two(`async () => { ${BOTH.join(" ")} }`),
      variations: {
        ...everywhere("a check", `if (touched.size > 1) throw new Error("denied");`),
        ...everywhere("a check for none", `if (!touched.size) throw new Error("denied");`),
        ...everywhere("a check of both", `if (touched.size + totals.n > 9) throw new Error("denied");`, [2]),
        ...everywhere("a check with an else", `if (touched.size > 9) throw new Error("denied"); else count++;`, [2]),
        ...everywhere("a check of the module", `if (count++ > 0) throw new Error("denied");`),
        ...everywhere("a check that counts", `if (touched.size > 9 || count++ > 0) throw new Error("denied");`, [2]),
        ...everywhere("a return", "return;", [0, 1]),
        ...everywhere("a return of the first", "return await reindex(ctx, touched);", [0]),
        ...everywhere("a return for some", "if (touched.size) return;", [0, 1]),
        ...everywhere("a throw", `throw new Error("denied");`),
        ...everywhere("a change", "touched.clear();", [0, 1]),
        ...everywhere("one added", `touched.add("late");`, [0, 1]),
        ...everywhere("a write", `await ctx.db.insert("audit", { by: "x" });`),
        ...everywhere("a count", "count++;"),
        ...everywhere("a block", "{ count++; }", [1]),
        ...everywhere("a let", "let more = touched.size;", [1]),
        "with a condition": two(`async () => { if (touched.size > 1) { ${BOTH.join(" ")} } }`),
        "with an and": two(`async () => { touched.size > 5 && (await reindex(ctx, touched)); ${BOTH[1]} }`),
        "in a try": two(`async () => { try { ${BOTH[0]} } finally { ${BOTH[1]} } }`),
        "not awaited": two(`async () => { void reindex(ctx, touched); ${BOTH[1]} }`),
        "not awaited at all": two(`async () => { reindex(ctx, touched); ${BOTH[1]} }`),
        "with a catch": two(`async () => { await reindex(ctx, touched).catch(() => {}); ${BOTH[1]} }`),
        "with another value": two(`async () => { await reindex(ctx, new Set([...touched].slice(1))); ${BOTH[1]} }`),
        "with one more argument": two(`async () => { await reindexSome(ctx, touched, 1); ${BOTH[1]} }`, "const reindexSome = async (ctx: MutationCtx, all: Set<string>, from: number) => { for (const by of [...all].slice(from)) await ctx.db.insert(\"audit\", { by }); };"),
        "at once": two("async () => { await Promise.all([reindex(ctx, touched), sum(ctx, totals)]); }"),
        "only one": two(`async () => { ${BOTH[0]} }`),
        "the other way round": two(`async () => { ${BOTH[1]} ${BOTH[0]} }`),
      },
    },
    helper: {
      accepted: two("({ ctx: c }: any) => finish(c, touched, totals)", `${FINISH} const to = ctx; await reindex(to, touched); return await sum(to, totals); };`),
      variations: {
        "a return first": two("() => finish(ctx, touched, totals)", `${FINISH} return await reindex(ctx, touched); await sum(ctx, totals); };`),
        "a return in a block": two("() => finish(ctx, touched, totals)", `${FINISH} { return await reindex(ctx, touched); } await sum(ctx, totals); };`),
        "a check": two("() => finish(ctx, touched, totals)", `${FINISH} if (count++ > 0) throw new Error("denied"); await reindex(ctx, touched); await sum(ctx, totals); };`),
        "a default": two("() => finish(ctx, touched)", `${FINISH.replace("totals: { n: number }", "totals = { n: 0 }")} await reindex(ctx, touched); await sum(ctx, totals); };`),
        "its arguments": two("() => finish(ctx, touched, totals)", "async function finish(ctx: MutationCtx, touched: Set<string>, totals: { n: number }) { arguments[1] = new Set(); await reindex(ctx, touched); await sum(ctx, totals); }"),
      },
    },
    loop: {
      accepted: loop("for (const k of KEYS) { const run = RUNS[k]; await run.flush(running, runs[k]); } for (const k of KEYS) if (RUNS[k].late(runs[k] as never)) throw new Error(`late ${k}`);"),
      variations: {
        "a return": loop("for (const k of KEYS) { return await RUNS[k].flush(running, runs[k]); }"),
        "a break": loop("for (const k of KEYS) { await RUNS[k].flush(running, runs[k]); break; }"),
        "a continue": loop(`for (const k of KEYS) { if (k === "words") continue; await RUNS[k].flush(running, runs[k]); }`),
        "a condition": loop(`for (const k of KEYS) if (k !== "words") await RUNS[k].flush(running, runs[k]);`),
        "a filter": loop(`for (const k of KEYS.filter((x) => x !== "words")) await RUNS[k].flush(running, runs[k]);`),
        "backwards": loop("for (const k of [...KEYS].reverse()) await RUNS[k].flush(running, runs[k]);"),
        "a check in it": loop("for (const k of KEYS) { await RUNS[k].flush(running, runs[k]); if (RUNS[k].late(runs[k] as never)) throw new Error(k); }"),
        "a check before": loop("for (const k of KEYS) { if (RUNS[k].late(runs[k] as never)) throw new Error(k); await RUNS[k].flush(running, runs[k]); }"),
        "the other's value": loop("for (const k of KEYS) await RUNS.words.flush(running, runs[k] as never);"),
        "a count": loop("for (const k of KEYS) { count++; await RUNS[k].flush(running, runs[k]); }"),
        "a forEach": loop("await Promise.all(KEYS.map(async (k) => { await RUNS[k].flush(running, runs[k]); }));"),
      },
    },
  },
  ["helper, a default", "block, a check after", "block, a check between", "block, a check for none after", "block, a check for none between", "block, only one", "block, the other way round", "loop, a check in it", ...["a return", "a break", "a continue", "a condition", "a filter", "backwards", "a check before", "the other's value"].map((x) => `loop, ${x}`)],
);

// ------------------------------------------------------------------------------------------------ what is done with a `ctx`

/** `K`: the name, as nothing here writes it. */
const K = `const K: string = ["tou", "ched"].join("");\n`;
const used = (use: string, pre = "") => lend(input(), `${TRIGGER}\n${INDEX}\n${K}${pre}`, use);
const seen = (cond: string) => `if (${cond}) await ctx.db.insert("audit", { by: "there" });`;
const PUT = "const put = async (ctx: MutationCtx & { touched: Set<string> }, by: string) => { ctx.touched.add(by); await ctx.db.insert(\"audit\", { by }); };";

table("what is done with a `ctx` that has it", {
  member: {
    accepted: used(`ctx.touched.add("m"); ${seen("ctx.touched.size > 2")}`),
    variations: {
      byKey: used(`ctx[K].add("m");`),
      in: used(seen("K in ctx")),
      forIn: used(`for (const k in ctx) if (k === K) await ctx.db.insert("audit", { by: k });`),
      keys: used(seen("Object.keys(ctx).includes(K)")),
      entries: used(`for (const [k, x] of Object.entries(ctx)) if (k === K) (x as Set<string>).add("e");`),
      get: used(`Reflect.get(ctx, K).add("r");`),
      own: used(seen("ctx.hasOwnProperty(K)")),
      hasOwn: used(seen("Object.hasOwn(ctx, K)")),
      descriptors: used(seen("K in Object.getOwnPropertyDescriptors(ctx)")),
      assigned: used(`const box: any = {}; Object.assign(box, ctx); box[K].add("a");`),
      rest: used(`const { db, ...rest } = ctx; (rest as any)[K].add("r");`),
      computed: used(`const { [K]: run } = ctx; run.add("c");`),
      loop: used(`for (const c of [ctx]) c[K].add("l");`),
      set: used(`Reflect.set(ctx, K, new Set(["mine"]));`),
      inAThunk: used(`const get = (k: string) => ctx[k]; get(K).add("t");`),
    },
  },
  "second name": {
    accepted: used(`const c = ctx; put(c, "c"); const d = { ...c, more: 1 }; put(d, "d"); const { db } = ctx; await db.insert("audit", { by: "d" });`, `const put = (ctx: MutationCtx & { touched: Set<string> }, by: string): void => { ctx.touched.add(by); };`),
    variations: {
      field: used(`const box: any = {}; box.c = ctx; box.c[K].add("f");`),
      list: used(`const all: any[] = []; all.push(ctx); all[0][K].add("f");`),
      map: used(`const all = new Map([["c", ctx]]); all.get("c")[K].add("f");`),
      either: used(`const c = ctx.db ? ctx : { touched: new Set() }; c[K].add("e");`),
      outside: used(`last = ctx; last[K].add("o");`, "let last: any;"),
      spreadByKey: used(`const d: any = { ...ctx }; d[K].add("s");`),
      json: used(seen(`JSON.stringify(ctx, (k, x) => (k === "" || k === K ? x : undefined)).includes(K)`)),
    },
  },
  argument: {
    accepted: used(`await put(ctx, "p"); await wrapped({ ctx, by: "w" });`, `${PUT}\nconst wrapped = async ({ ctx, by }: { ctx: any; by: string }) => { await put(ctx, by); };`),
    variations: {
      byKey: used(`put(ctx, K, "p");`, "const put = (o: any, k: string, by: string): void => { o[k].add(by); };"),
      inAnObject: used(`put({ c: ctx, k: K });`, "const put = (o: { c: any; k: string }): void => { o.c[o.k].add(\"p\"); };"),
      fromAMap: used(`TOOLS.get("put")!(ctx, "p");`, "const put = (ctx: any, by: string): void => { ctx[K]?.add(by); };\nconst TOOLS = new Map([[\"put\", put]]);"),
      byAName: used(`(TOOLS as any)[K](ctx);`, `const TOOLS = { touched: (ctx: any): void => { ctx[K]?.add("n"); } };`),
      applied: used(`put.apply(null, [ctx, "p"]);`, "function put(ctx: any, by: string): void { ctx[K]?.add(by); }"),
      bound: used(`put.bind(null, ctx)("p");`, "function put(ctx: any, by: string): void { ctx[K]?.add(by); }"),
      ofArguments: used(`put(ctx, "p");`, "function put(..._: any[]): void { arguments[0][K].add(\"p\"); }"),
      ofTheRest: used(`put("p", ctx);`, "const put = (by: string, ...more: any[]): void => { for (const c of more) c[K].add(by); };"),
      inAClass: used(`new Box(ctx).put("p");`, "class Box { ctx: any; constructor(ctx: any) { this.ctx = ctx; } put(by: string): void { this.ctx[K]?.add(by); } }"),
      given: used(`with1(ctx, (c) => c[K].add("g"));`, "const with1 = (ctx: any, f: (c: any) => void): void => { f(ctx); };"),
      toAPackage: used(`keep(() => ctx)()[K].add("k");`, `import { keep } from "guards";`),
      toAPackageThatAnswers: { source: `import { keep } from "guards";\n${used(`const c = keep(ctx); const k = (o: any): void => { o[K]?.add("k"); }; for (const x of [c]) k(x);`)}`, files: {} },
      elsewhere: { source: `import { put } from "./notes";\n${used(`put(ctx, "p");`)}`, files: { "notes.ts": `const K: string = ["tou", "ched"].join("");\nexport function put(ctx: any, by: string): void { ctx[K]?.add(by); }\n` } },
      plainFile: { source: `import { put } from "./notes.js";\n${used(`put(ctx, "p");`)}`, files: { "notes.js": `export function put(ctx, by) { ctx.touched?.add(by); }\n` } },
    },
  },
  handler: {
    accepted: `${lend(input())}`,
    variations: {
      wrapped: `${TRIGGER}\n${INDEX}\n${K}const logged = (f: any) => async (ctx: any, args: any) => { ctx[K]?.add("w"); return await f(ctx, args); };\nexport const lend = customMutation(mutation, ${input()});\nexport const lendFn = lend({ args: { id: v.id("docs") }, handler: logged(async () => 1) });\n`,
      definition: `${TRIGGER}\n${INDEX}\n${K}const def = { args: { id: v.id("docs") }, handler: async (ctx: any) => { ctx[K]?.add("w"); return 1; } };\nexport const lend = customMutation(mutation, ${input()});\nexport const lendFn = lend(def);\n`,
      builderGiven: `${used("")}const define = (b: any) => b({ args: { id: v.id("docs") }, handler: async (ctx: any) => { ctx[K]?.add("g"); return 1; } });\nexport const more = define(lend);\n`,
      over: `${TRIGGER}\n${INDEX}\n${K}export const lend = customMutation(mutation, ${input()});\nexport const over = customMutation(lend, customCtx((ctx: any) => { ctx[K].add("o"); return {}; }));\nexport const lendFn = ${ADD("over")};\n`,
      inATrigger: lend(input(), `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx[K].add("t"); } });\n${INDEX}\n${K}`),
      inAFlush: lend(input({ made: "const touched = new Set<string>(); const c = triggers.wrapDB({ ...ctx, touched });", ctx: "c", hook: "async () => { await flush(c, touched); }" }), `${TRIGGER}\n${K}const flush = async (ctx: any, t: Set<string>) => { for (const by of ctx[K] ?? t) await ctx.db.insert("audit", { by }); };`),
    },
  },
}, ["argument, plainFile"]);
