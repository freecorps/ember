// The values that a builder keeps for its triggers in one object, made and flushed by loops over the keys of a record (#240): the object becomes
// one state that is kept until the mutation ends, and `onSuccess` its flush, as it is written. Each app runs as it was written, under the real
// convex-helpers, and converted, in Ember's engine.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, type App } from "./migrate-app.ts";
import { typeErrors } from "./migrate-registry-app.ts";
import { ADD, check, input, lend, NEW, reasons, type Case } from "./migrate-states-app.ts";

type Part = "loan" | "shelf" | "keys" | "runs" | "after" | "settle" | "book" | "more" | "trigger" | "wrap" | "made" | "given" | "hook" | "tests" | "flushed" | "loop" | "extra";
/** Loans and shelves: what a mutation changed of them is written out at its end, in the order of `ACCUMULATORS`. */
const LIBRARY = (o: Partial<Record<Part, string>> = {}): string => `
declare const process: { env: Record<string, string | undefined> };
type Accumulator<Run> = { create: () => Run; flush: (ctx: MutationCtx, run: Run) => Promise<void>; pending: (run: Run) => number };
function accumulator<Run>(definition: Accumulator<Run>) { return definition; }
interface Shelf { names: Set<string>; at: number }
interface LoanRun { bodies: Set<string>; shelves: Map<string, Shelf>; count: number }
type ShelfRun = Map<string, number>;
type Kept = { loanRun: LoanRun; shelfRun: ShelfRun };
const createLoanRun = (): LoanRun => ({ bodies: new Set(), shelves: new Map(), count: 0 });
${o.settle ?? `async function settle(ctx: MutationCtx, run: LoanRun) { if (run.count === 0) return; const all = [...run.bodies]; run.bodies.clear(); run.count = 0; for (const by of all) await ctx.db.insert("audit", { by }); }`}
${o.book ?? `async function book(ctx: MutationCtx, run: ShelfRun) { if (!run.size) return; await ctx.db.insert("audit", { by: "shelves " + [...run.keys()].join() }); }`}
const ACCUMULATORS = {
  ${o.loan ?? "loanRun: accumulator<LoanRun>({ create: createLoanRun, flush: (ctx, run) => settle(ctx, run), pending: (run) => run.count }),"}
  ${o.shelf ?? "shelfRun: accumulator<ShelfRun>({ create: () => new Map(), flush: (ctx, run) => book(ctx, run), pending: (run) => run.size }),"}
  ${o.extra ?? ""}
};
const KEYS = ${o.keys ?? "Object.keys(ACCUMULATORS) as Array<keyof typeof ACCUMULATORS>"};
type Runs = { [K in keyof typeof ACCUMULATORS]: ReturnType<(typeof ACCUMULATORS)[K]["create"]> };
${o.runs ?? "function createRuns() { return Object.fromEntries(KEYS.map((key) => [key, ACCUMULATORS[key].create()])) as Runs; }"}
${o.flushed ?? `export async function writeAll<R extends Record<string, unknown>>(accumulators: { [K in keyof R]: Accumulator<R[K]> }, ctx: MutationCtx, runs: R) {
  const keys = Object.keys(accumulators) as Array<keyof R & string>;
  const flushedAt = new Map<string, number>();
  ${o.loop ?? "for (const key of keys) { await accumulators[key].flush(ctx, runs[key]); flushedAt.set(key, accumulators[key].pending(runs[key])); }"}
  ${o.after ?? LATE()}
}`}
${o.more ?? ""}
${o.trigger ?? `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.bodies.add(change.newDoc!.body); ctx.loanRun.count++; ctx.shelfRun.set(change.newDoc!.body.slice(-1), 1); } });`}
type LibraryCtx = MutationCtx & Kept;
${o.wrap ?? `function wrap<C extends MutationCtx>(ctx: C) {
  ${o.made ?? "const runs = createRuns();"}
  const wrapped = triggers.wrapDB(${o.given ?? "{ ...ctx, ...runs }"});
  return { ctx: wrapped, args: {}, onSuccess: async () => { ${o.hook ?? "await writeAll(ACCUMULATORS, wrapped, runs);"} } };
}`}
${o.tests ?? "export function ctxForTests(ctx: MutationCtx) { return wrap(ctx).ctx; }"}
const customization = { args: {}, input: wrap };
export const lend = customMutation(mutation, customization);
export const lendAgain = customMutation(mutation, customization);
export const lendFn = ${ADD("lend")};
export const quietFn = lendAgain({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("audit", { by: "quiet" }); return 1; } } as any);
`;
/** What the check after them does when something was added to one after its flush. */
const LATE = (then = "if (process.env.VITEST) throw new Error(`late: ${late}`); console.error(`late: ${late}`);", late = "keys.filter((key) => accumulators[key].pending(runs[key]) !== flushedAt.get(key))") => `const late = ${late};\n  if (late.length > 0) { ${then} }`;

const FNS = ["lendFn", "quietFn"];
/** One state for all of them, that both builders ask for. */
const KEPT = [/runsState = defineTxnState\("runs", \{\n  create: \(\) => createRuns\(\),\n  flush: \(wrapped, runs\) => \{[^\n]*\},\n  keep: true,\n\}\);/, "export const lend = mutation.use((ctx) => { ctx.txn.get(runsState); });", "export const lendAgain = mutation.use((ctx) => { ctx.txn.get(runsState); });"];
const NO_TESTS = { tests: "" };
/** The first flush writes rows whose trigger fills the second; the second asks how many. */
const FILLS = (most: number) => ({
  trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.bodies.add(change.newDoc!.body); ctx.loanRun.count++; } });
triggers.register("audit", async (ctx: LibraryCtx, change: any) => { if (change.operation === "insert") ctx.shelfRun.set(change.newDoc!.by, 1); });`,
  book: `async function book(ctx: MutationCtx, run: ShelfRun) { if (run.size > ${most}) throw new Error("denied"); }`,
});
/** The second flush writes a row of the table whose trigger fills the first: when there are more than so many shelves. */
const BACK = (least: number) => ({
  trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.bodies.add(change.newDoc!.body); ctx.loanRun.count++; } });
triggers.register("audit", async (ctx: LibraryCtx, change: any) => { if (change.operation === "insert") ctx.shelfRun.set(change.newDoc!.by, 1); });`,
  book: `async function book(ctx: MutationCtx, run: ShelfRun) { if (run.size > ${least}) await ctx.db.insert("docs", { body: "shelves" }); }`,
});
/** The first is a cache too: its flush adds two shelves to it by a helper that is given the `ctx`, and the second flush asks how many there are. */
const CACHES = (most: number) => ({
  more: `function shelvesOf(ctx: object, given?: Map<string, Shelf>) { return given ?? (ctx as { loanRun?: LoanRun }).loanRun?.shelves; }`,
  trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.bodies.add(change.newDoc!.body); ctx.loanRun.count++; shelvesOf(ctx)?.set(change.newDoc!.body, { names: new Set(), at: 0 }); } });`,
  settle: `async function settle(ctx: MutationCtx, run: LoanRun) { if (run.count === 0) return; run.count = 0; for (const by of run.bodies) { const all = shelvesOf(ctx); all?.set("own " + by, { names: new Set(), at: 1 }); await ctx.db.insert("audit", { by: by + all?.size }); } }`,
  book: `async function book(ctx: MutationCtx, run: ShelfRun) { const n = (ctx as { loanRun?: LoanRun }).loanRun?.shelves.size ?? 0; if (n > ${most}) throw new Error("denied"); if (n) await ctx.db.insert("audit", { by: "shelves " + n }); }`,
});
/** Its trigger hands them on. */
const HANDS = (call: string, helpers: string) => ({ more: helpers, trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) ${call} });` });
const NOTE = `const note = async (c: { db: MutationCtx["db"]; loanRun: LoanRun }, body: string) => { const book = await c.db.query("docs").first(); c.loanRun.bodies.add((book ? "a " : "no ") + body); c.loanRun.count++; };`;
const SEEN = `const seen = new WeakMap<object, Set<string>>();
const times = (run: ShelfRun, body: string): number => { let own = seen.get(run); if (!own) seen.set(run, (own = new Set())); own.add(body); return own.size; };`;
/** Its trigger gives helpers `ctx.innerDb`, by itself and in the `ctx`, and what they write there fills nothing; what the first flush writes, by a namespace, fills the second, which asks how many. */
const INNER = (most: number) => ({
  ...FILLS(most),
  more: `type InnerCtx = LibraryCtx & { innerDb: MutationCtx["db"] };
async function stamp(db: MutationCtx["db"], body: string) { await db.insert("audit", { by: "stamp " + body }); }
async function enter(ctx: InnerCtx, body: string) { await ctx.innerDb.insert("audit", { by: "enter " + body }); ctx.loanRun.bodies.add(body); ctx.loanRun.count++; }`,
  trigger: `triggers.register("docs", async (ctx: InnerCtx, change: any) => { if (isNew(change)) { await stamp(ctx.innerDb, change.newDoc!.body); await enter(ctx, change.newDoc!.body); } });
triggers.register("audit", async (ctx: LibraryCtx, change: any) => { if (change.operation === "insert") ctx.shelfRun.set(change.newDoc!.by, 1); });`,
  settle: `async function settle(ctx: MutationCtx, run: LoanRun) { for (const by of run.bodies) { await Desk.put(ctx.db, "db " + by); await Desk.write(ctx, "ctx " + by); } run.bodies.clear(); run.count = 0; }`,
});
const DESK = {
  "desk.ts": `import type { MutationCtx } from "./_generated/server";
export async function put(db: MutationCtx["db"], by: string) { await db.insert("audit", { by }); }
export async function write(ctx: MutationCtx, by: string) { await ctx.db.insert("audit", { by }); }
`,
};
const AT_DESK = `import * as Desk from "./desk";\n`;
/** Its trigger puts the first in the second, and the flush of the second adds to it there: the check of the first comes after both. */
const HELD = {
  trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.count++; ctx.shelfRun.set("x", ctx.loanRun as never); } });`,
  settle: `async function settle(ctx: MutationCtx, run: LoanRun) { run.count = 0; }`,
  book: `async function book(ctx: MutationCtx, run: ShelfRun) { for (const kept of run.values()) (kept as unknown as LoanRun).count++; run.clear(); }`,
};
const EACH_CHECKED = { after: "for (const key of keys) { if (accumulators[key].pending(runs[key])) throw new Error(\"denied\"); }", loop: "for (const key of keys) await accumulators[key].flush(ctx, runs[key]);" };
/** What the check after them asks of the counts: not whether one changed. */
const COUNTS = (test: string, made = "") => ({ ...NO_TESTS, after: `const counts = keys.map((key) => accumulators[key].pending(runs[key])); ${made} if (${test}) throw new Error("denied");` });
/** The module's own, beside its record. */
const ENTRY = (loan: string, more: string) => ({ ...NO_TESTS, loan, book: `async function book(ctx: MutationCtx, run: ShelfRun) { if (run.size > 9) throw new Error("denied"); }\n${more}` });
const WRITES_EACH = "create: createLoanRun, flush: (ctx: MutationCtx, run: LoanRun) => settle(ctx, run), pending: (run: LoanRun) => run.count";
const BEATS = `async (ctx: MutationCtx, run: LoanRun) => { await ctx.db.insert("audit", { by: "beat" }); }`;
const RAW = /`onSuccess` uses `ctx`, the `ctx` that `input` was given: it has none of the values/;
const UNKNOWN = /`onSuccess` reads what is not known of its `ctx`/;

/** A record of which nothing is called: what is said of its uses is all that is asked. */
const DESKS = (more: string): string => `
const DESKS = { loanRun: { at: 1, late(this: any) { return this.at; } }, shelfRun: { at: 2, late(this: any) { return this.at; } } };
const KEYS = Object.keys(DESKS) as Array<keyof typeof DESKS>;
type Sets = Record<keyof typeof DESKS, Set<string>>;
const createRuns = () => Object.fromEntries(KEYS.map((key) => [key, new Set<string>()])) as Sets;
async function put(ctx: MutationCtx, runs: Sets) { for (const key of KEYS) { const { at } = DESKS[key]; for (const by of runs[key]) await ctx.db.insert("audit", { by: at + by }); } }
triggers.register("docs", async (ctx: MutationCtx & Sets, change: any) => { if (isNew(change)) { ctx.loanRun.add(change.newDoc!.body); ctx.shelfRun.add("x"); } });
${more}
export const lend = customMutation(mutation, { args: {}, input: async (ctx) => { const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await put(wrapped, runs); } }; } });
export const lendFn = ${ADD("lend")};
`;
/** What may change it, its entries or the list of its keys, under any name. */
const CHANGES: Record<string, string> = {
  byOtherName: "let other: any;\nother = DESKS;\nother.shelfRun = other.loanRun;",
  byOtherLet: "let other: any = DESKS;\nother.shelfRun = other.loanRun;",
  byOtherConst: "const other: any = DESKS;\nother.shelfRun = other.loanRun;",
  byMember: "const { shelfRun }: any = DESKS;\nshelfRun.at = 3;",
  byRest: "const { loanRun, ...others }: any = DESKS;\nothers.shelfRun.at = 3;",
  byMemberName: "const own: any = DESKS.shelfRun;\nown.at = 3;",
  byDelete: "delete (DESKS.shelfRun as any).at;",
  inLoop: "for (const own of Object.values(DESKS) as any[]) own.at = 3;",
  inPairs: "for (const [, own] of Object.entries(DESKS) as any[]) own.at = 3;",
  inPair: "for (const pair of Object.entries(DESKS) as any[]) pair[1].at = 3;",
  inEach: "Object.values(DESKS).forEach((own: any) => { own.at = 3; });",
  inEachPair: "Object.entries(DESKS).forEach(([, own]: any) => { own.at = 3; });",
  inEachList: "Object.values(DESKS).forEach((own, i, all: any[]) => { all[i].at = 3; });",
  inEachArguments: "Object.values(DESKS).forEach(function () { arguments[0].at = 3; });",
  inList: "const every: any[] = Object.values(DESKS);\nevery[0].at = 3;",
  inFilter: "const some: any[] = Object.values(DESKS).filter(() => true);\nsome[1].at = 3;",
  inMap: "const last = (Object.values(DESKS) as any[]).map((own) => own)[1];\nlast.at = 3;",
  inSort: "Object.values(DESKS).sort((own: any) => (own.at = 3));",
  inAnswer: "const given = () => DESKS.shelfRun as any;\ngiven().at = 3;",
  inObject: "const held = { all: DESKS as any };\nheld.all.shelfRun = held.all.loanRun;",
  inBoth: "const either: any = DESKS || {};\neither.shelfRun = either.loanRun;",
  inHelper: "const age = (own: any) => { own.at = 3; };\nage(DESKS.shelfRun);",
  inDefault: "const age = (own: any = {}) => { own.at = 3; };\nage(DESKS.shelfRun);",
  inPackage: "Object.assign(DESKS.shelfRun, { at: 3 });",
  // (`this` is the entry there: what a function does with it is not read.)
  byItself: "DESKS.shelfRun.late();",
  byItsTag: "(DESKS.shelfRun as any).late``;",
  ofRecord: "(DESKS as any).loanRun();",
  keysInEach: "KEYS.forEach((key, at, all) => { all[at] = KEYS[0]!; });",
  keysPushed: "KEYS.push(\"loanRun\");",
  keysSet: "KEYS[0] = \"shelfRun\";",
  keysShorter: "KEYS.length = 1;",
};

const CONVERTS: Record<string, Case> = {
  whole: { source: LIBRARY(), has: [...KEPT, "export function ctxForTests(ctx: MutationCtx) { return ctx; }", "export function writeAll<"] },
  ownHelper: { source: LIBRARY({ flushed: `async function writeAll(all: typeof ACCUMULATORS, ctx: MutationCtx, runs: Runs) { for (const key of KEYS) await all[key].flush(ctx, runs[key] as never); }` }), has: [...KEPT, "function writeAll("] },
  inTheHook: { source: LIBRARY({ flushed: "", hook: `const at = new Map<string, number>(); for (const key of KEYS) { const kept = ACCUMULATORS[key]; await kept.flush(wrapped, runs[key] as never); at.set(key, kept.pending(runs[key] as never)); } for (const key of KEYS) if (ACCUMULATORS[key].pending(runs[key] as never) !== at.get(key)) throw new Error("late " + key);` }), has: KEPT },
  entries: { source: LIBRARY({ loop: "for (const [key, own] of Object.entries(accumulators) as Array<[string, Accumulator<any>]>) { await own.flush(ctx, runs[key]); flushedAt.set(key, own.pending(runs[key])); }" }), has: KEPT },
  // Every other use of the record, of its entries and of the lists of them, reads.
  onlyRead: { source: DESKS(`const every = DESKS;
const { shelfRun: { at }, loanRun } = every;
const ages = (all: typeof DESKS, own: { at: number }) => all.loanRun.at + own.at;
export const told = (key: string) => [at, ages(DESKS, loanRun), key in every, KEYS.length, KEYS[0], KEYS.join(), [...KEYS].reverse(), !loanRun, loanRun === every.loanRun, Object.values(DESKS).filter((own) => own !== loanRun).length];
Object.entries(DESKS).forEach(([key, own]) => { if (!own.at) throw new Error(key); });
for (const own of Object.values(every)) if (own.at > 2) throw new Error(\`\${KEYS}\`);`), calls: ["lendFn"], has: ["keep: true"] },
  frozen: { source: LIBRARY().replace("const ACCUMULATORS = {", "const ACCUMULATORS = Object.freeze({").replace("};\nconst KEYS", "});\nconst KEYS"), has: KEPT },
  // A check of each, after all of them.
  checkedAfter: { source: LIBRARY({ ...EACH_CHECKED, book: HELD.book.replace(/for .*\+\+; /, "") }), has: KEPT },
  // A part that may not be there, and is none then.
  optional: {
    source: LIBRARY({
      more: `type LateRun = { told: boolean; late?: Map<string, { body: string }> };
async function flushLate(scheduler: MutationCtx["scheduler"], run: LateRun) {
  if (run.told || !run.late?.size) return;
  run.told = true;
  if (run.late.size > 2) for (const row of run.late.values()) await scheduler.runAfter(0, anyApi.b!.quietFn, { row });
}`,
      extra: "lateRun: accumulator<LateRun>({ create: () => ({ told: false, late: new Map() }), flush: (ctx, run) => flushLate(ctx.scheduler, run), pending: (run) => run.late?.size ?? 0 }),",
      trigger: `triggers.register("docs", async (ctx: LibraryCtx & { lateRun: LateRun }, change: any) => { if (isNew(change)) { ctx.loanRun.count++; ctx.shelfRun.set(change.newDoc!.body, 1); ctx.lateRun.late?.set(change.newDoc!.body, { body: change.newDoc!.body }); } });`,
    }).replace(/^/, `import { anyApi } from "convex/server";\n`),
    has: KEPT,
  },
  // (Right after it: what the second flush adds to it comes later, there and in Ember.)
  checkedThere: { source: LIBRARY({ ...HELD, flushed: "", hook: `await settle(wrapped, runs.loanRun); if (runs.loanRun.count > 0) throw new Error("denied"); await book(wrapped, runs.shelfRun);` }), has: KEPT },
  noMember: { source: LIBRARY({ settle: `async function settle(ctx: MutationCtx, run: LoanRun) { if ((run as { more?: string }).more) return; for (const by of run.bodies) await ctx.db.insert("audit", { by }); run.count = 0; }` }), has: KEPT },
  // Without a loop: a literal of them, and each flush written out.
  literal: { source: LIBRARY({ made: "const runs = { loanRun: createLoanRun(), shelfRun: new Map<string, number>() };", runs: "", flushed: "", hook: "await settle(wrapped, runs.loanRun); await book(wrapped, runs.shelfRun);" }), has: [/runsState = defineTxnState\("runs", \{\n  create: \(\) => \(\{ loanRun: createLoanRun\(\), shelfRun: new Map<string, number>\(\) \}\),\n  flush: /, ...KEPT.slice(1)] },
  written: { source: LIBRARY({ flushed: "", hook: "await ACCUMULATORS.loanRun.flush(wrapped, runs.loanRun); await ACCUMULATORS.shelfRun.flush(wrapped, runs.shelfRun);" }), has: KEPT },
  // (Each is given to `wrapDB` by itself: they are separate states.)
  oneByOne: { source: LIBRARY({ flushed: "", made: "", given: "{ ...ctx, loanRun: ACCUMULATORS.loanRun.create(), shelfRun: ACCUMULATORS.shelfRun.create() }", runs: "", hook: "await ACCUMULATORS.shelfRun.flush(wrapped, wrapped.shelfRun); await ACCUMULATORS.loanRun.flush(wrapped, wrapped.loanRun);" }), has: [/loanRunState[^}]*order: 2,/, /shelfRunState[^}]*order: 1,/, "export const lend = mutation.use((ctx) => { ctx.txn.get(loanRunState); ctx.txn.get(shelfRunState); });"] },
  // Its flush does something also when nothing used it.
  heartbeat: { source: LIBRARY({ book: `async function book(ctx: MutationCtx, run: ShelfRun) { await ctx.db.insert("audit", { by: "shelves " + run.size }); }` }), has: KEPT },
  // What a flush adds to one after it is written out by that one, as the loop comes to it.
  fillsLater: { source: LIBRARY(FILLS(2)), has: KEPT },
  fillsLaterAll: { source: LIBRARY(FILLS(1)), calls: ["lendFn"], fails: true, has: KEPT },
  // What a trigger loaded is read again by the flushes, its own and a later one, from the `ctx` they are given: it is the same object, and what is put in it there is there for the next.
  caches: { source: LIBRARY(CACHES(9)), has: [...KEPT, "given ?? (ctx as unknown as MutationCtx).txn.get(runsState).loanRun?.shelves", "(ctx as unknown as MutationCtx).txn.get(runsState).loanRun?.shelves.size"] },
  cachesAll: { source: LIBRARY(CACHES(3)), calls: ["lendFn"], fails: true, has: KEPT },
  // A flush that adds to one before it: the app's own check says so, by its own error, or in the console.
  backSaid: { source: LIBRARY({ ...BACK(1), after: LATE("console.warn(`late: ${late}`);") }), has: KEPT },
  backThrown: { source: LIBRARY(BACK(1)), calls: ["lendFn"], fails: true, has: KEPT },
  // A flush that may add to one before it, and does not.
  backNever: { source: LIBRARY(BACK(9)), has: KEPT },
  onlyLogs: { source: LIBRARY({ after: LATE("console.error(`late: ${late.map((key) => key.toUpperCase()).join()}`);") }), has: KEPT },
  eachLate: { source: LIBRARY({ after: `const late = keys.filter((key) => accumulators[key].pending(runs[key]) !== flushedAt.get(key));\n  for (const key of late) console.error("late", key);` }), has: KEPT },
  pendingMore: { source: LIBRARY({ loan: "loanRun: accumulator<LoanRun>({ create: createLoanRun, flush: (ctx, run) => settle(ctx, run), pending: (run) => (run.count > 0 || run.bodies.size > 0 ? 1 : 0) }),".replace("(run.count > 0 || run.bodies.size > 0 ? 1 : 0)", "run.count + run.bodies.size * 2") }), has: KEPT },
  // Other ways to write the same object, and the builder: the literal is the app's own, the body is in a customization that goes, or the parts are in other files.
  inline: { source: LIBRARY({ ...NO_TESTS, wrap: "" }).replace("input: wrap }", "input: async (ctx) => { const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; } }"), has: KEPT },
  expression: { source: LIBRARY({ hook: "" }).replace("onSuccess: async () => {  }", "onSuccess: () => writeAll(ACCUMULATORS, wrapped, runs)"), has: [/flush: \(wrapped, runs\) => writeAll\(ACCUMULATORS, wrapped, runs\),\n  keep: true,/] },
  files: {
    source: `import { shelve, type Run } from "./shelves";\n${LIBRARY({ shelf: "shelfRun: shelve,", book: "" })}`,
    files: { "shelves.ts": `import type { MutationCtx } from "./_generated/server";\nexport type Run = Map<string, number>;\nexport const shelve = { create: (): Run => new Map(), flush: async (ctx: MutationCtx, run: Run) => { for (const [by] of run) await ctx.db.insert("audit", { by }); }, pending: (run: Run) => run.size };\n` },
    has: KEPT,
  },
  // A mutation that runs others has its own, and so has each.
  nested: {
    source: `import { anyApi } from "convex/server";\n${LIBRARY()}export const outerFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { await ctx.db.insert("docs", { body: "outer" }); await ctx.runMutation(anyApi.b!.lendFn, { id }); await ctx.runMutation(anyApi.b!.quietFn, { id }); return 1; } } as any);\n`,
    calls: ["outerFn"],
    has: KEPT,
  },
  caught: { source: `${LIBRARY()}export const tryFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any) => { try { await ctx.db.insert("docs", { body: "third" }); } catch { return 0; } return 1; } } as any);\n`, calls: ["tryFn"], manual: /^a write that may fill `runsState` is inside a `try` with a `catch`: `tryFn`/ },
  // One member of the `ctx`, handed to what writes it out.
  members: {
    source: `import { anyApi } from "convex/server";\n${LIBRARY({ shelf: "shelfRun: accumulator<ShelfRun>({ create: () => new Map(), flush: (ctx, run) => tell(ctx.db, ctx.scheduler, run), pending: (run) => run.size }),", book: `async function tell(db: MutationCtx["db"], scheduler: MutationCtx["scheduler"], run: ShelfRun) { if (run.size > 9) await scheduler.runAfter(0, anyApi.b!.quietFn, {}); for (const [name, n] of run) await db.insert("audit", { by: name + n }); }` })}`,
    has: [...KEPT, /function tell\(.*scheduler\.runAfter\(0, anyApi/],
  },
  // Its flush writes to a table with a trigger, by the `ctx` that fires it, some calls away.
  writesOn: { source: LIBRARY({ ...FILLS(2), settle: `async function put(db: MutationCtx["db"], by: string) { await db.insert("audit", { by }); }\nasync function settle(ctx: MutationCtx, run: LoanRun) { for (const by of run.bodies) await put(ctx.db, by); run.bodies.clear(); run.count = 0; }` }), has: KEPT },
  // The same by the functions of a namespace, and a trigger that gives its `innerDb` to helpers.
  inner: {
    source: `${AT_DESK}${LIBRARY(INNER(4))}`,
    files: DESK,
    has: [...KEPT, "stamp(ctx.db, change.newDoc!.body); enter(ctx, change.newDoc!.body);", /function enter\(ctx: TriggerCtx, body: string\) \{ syncValue\(ctx\.db\.insert\(.*ctx\.txn\.get\(runsState\)\.loanRun\.bodies\.add/, /auditTrigger = [\s\S]*nested: false/, "Desk.put(ctx.db, "],
  },
  innerMost: { source: `${AT_DESK}${LIBRARY(INNER(3))}`, files: DESK, calls: ["lendFn"], fails: true, has: KEPT },
  // What a trigger does with one: gives it to a helper, by itself or in an object, and keeps something by it.
  handed: { source: LIBRARY(HANDS("{ add(ctx.loanRun, change.newDoc!.body); ctx.shelfRun.set('x', 1); }", "const add = (run: LoanRun, body: string) => { run.bodies.add(body); run.count++; };")), has: ["add(ctx.txn.get(runsState).loanRun, change.newDoc!.body)"] },
  inObject: { source: LIBRARY(HANDS("{ await note({ db: ctx.innerDb, loanRun: ctx.loanRun }, change.newDoc!.body); ctx.shelfRun.set('x', 1); }", NOTE)), has: ["loanRun: ctx.txn.get(runsState).loanRun }", /const note = \(c: \{ db: MutationCtx\["db"\]; loanRun: LoanRun \}, body: string\) => \{.*c\.loanRun\.bodies\.add/] },
  inObjectPattern: { source: LIBRARY(HANDS("{ note({ loanRun: ctx.loanRun, shelfRun: ctx.shelfRun }, change.newDoc!.body); }", "const note = ({ loanRun, shelfRun }: Kept, body: string) => { loanRun.bodies.add(body); loanRun.count++; shelfRun.set(body, 2); };")), has: ["shelfRun: ctx.txn.get(runsState).shelfRun }"] },
  inObjectOn: { source: LIBRARY(HANDS("{ outerNote({ loanRun: ctx.loanRun, shelfRun: ctx.shelfRun }, change.newDoc!.body); }", "const note = (c: Kept, body: string) => { const { loanRun } = c; loanRun.bodies.add(body); loanRun.count++; c.shelfRun.set(body, 2); };\nconst outerNote = (c: Kept, body: string) => { note(c, body + \"!\"); };")), has: ["shelfRun: ctx.txn.get(runsState).shelfRun }"] },
  weakMap: { source: LIBRARY(HANDS("{ const n = times(ctx.shelfRun, change.newDoc!.body); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", SEEN)), has: ["times(ctx.txn.get(runsState).shelfRun, change.newDoc!.body)"] },
  weakMapThere: { source: LIBRARY(HANDS("{ const own = seen.get(ctx.shelfRun) ?? new Set<string>(); seen.set(ctx.shelfRun, own.add(change.newDoc!.body)); ctx.shelfRun.set('n' + own.size, 1); ctx.loanRun.count++; }", "const seen = new WeakMap<object, Set<string>>();")), has: ["seen.get(ctx.txn.get(runsState).shelfRun)"] },
  // What is in one is a part of it: read, changed, handed on, written to a table.
  parts: {
    source: LIBRARY({
      settle: `async function settle(ctx: MutationCtx, run: LoanRun) { for (const shelf of [...run.shelves.values()].filter((x) => x.names.size > 0).sort((l, r) => l.at - r.at)) await ctx.db.insert("audit", { by: [...shelf.names].map((n) => n.slice(0, 3)).join("+") }); run.shelves.clear(); run.count = 0; }`,
      ...HANDS("{ shelve(ctx.loanRun, change.newDoc!.body); for (const [, shelf] of ctx.loanRun.shelves) count(shelf); ctx.shelfRun.set('x', 1); }", `const shelve = (run: LoanRun, body: string) => { const own = run.shelves.get("a") ?? { names: new Set<string>(), at: 0 }; own.names.add(body); run.shelves.set("a", own); };
const count = (shelf: Shelf) => { shelf.at += shelf.names.size; };`),
      loan: "loanRun: accumulator<LoanRun>({ create: createLoanRun, flush: (ctx, run) => settle(ctx, run), pending: (run) => run.shelves.size }),",
    }),
    has: KEPT,
  },
  weakLoads: {
    source: LIBRARY(HANDS("{ const book = await first(ctx, ctx.shelfRun, 'k'); ctx.shelfRun.set(book?.body ?? 'none', 1); ctx.loanRun.count++; }", `const loads = new WeakMap<object, Map<string, Promise<{ body: string } | null>>>();
const first = async (ctx: MutationCtx, run: ShelfRun, k: string) => { let own = loads.get(run); if (!own) { own = new Map(); loads.set(run, own); } let load = own.get(k); if (!load) { load = ctx.db.query("docs").first(); own.set(k, load); } return await load; };`)),
    has: ["first(ctx, ctx.txn.get(runsState).shelfRun, 'k')"],
  },
  // The helper for tests does more than that.
  forTests: { source: LIBRARY({ tests: `export const ctxForTests = (ctx: MutationCtx) => { if (!process.env.VITEST) throw new Error("only in tests"); return wrap(ctx).ctx; };` }), has: ["=> { if (!process.env.VITEST) throw new Error(\"only in tests\"); return ctx; };"] },
  forTestsAsync: { source: LIBRARY({ wrap: `async function wrap(ctx: MutationCtx) { const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; }`, tests: "export async function ctxForTests(ctx: MutationCtx) { return (await wrap(ctx)).ctx; }" }), has: [/ctxForTests\(ctx: MutationCtx\) \{ return syncValue\(ctx\); \}/] },
  // What the flush does, and what it asks, is the app's own code over the app's own object: none of it is read.
  numbers: { source: LIBRARY({ ...NO_TESTS, extra: `"7": accumulator<ShelfRun>({ create: () => new Map(), flush: (ctx, run) => book(ctx, run), pending: (run) => run.size }),` }) },
  entrySpread: { source: LIBRARY(ENTRY(`loanRun: { ${WRITES_EACH}, ...(BEAT as object) },`, `const BEAT = { flush: ${BEATS} };`)) },
  entrySeed: { source: LIBRARY(ENTRY(`loanRun: { ${WRITES_EACH}, ...(SEED as object) },`, `const SEED = { create: (): LoanRun => ({ bodies: new Set(["seed"]), shelves: new Map(), count: 1 }) };`)) },
  entryTwice: { source: LIBRARY(ENTRY(`loanRun: { ${WRITES_EACH},\n  // @ts-ignore\n  flush: ${BEATS} },`, "")) },
  entryDefault: { source: LIBRARY(NO_TESTS).replace("definition: Accumulator<Run>)", "definition: Accumulator<Run> = {} as never)") },
  twice: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, wrapped, runs); await writeAll(ACCUMULATORS, wrapped, runs);" }) },
  lateWrites: { source: LIBRARY({ ...NO_TESTS, after: LATE(`await ctx.db.insert("audit", { by: "late" });`) }) },
  lateTells: { source: LIBRARY({ ...NO_TESTS, more: "const tell = (what: string) => { console.error(what); };", after: LATE("tell(late.join());") }) },
  lateWritesSo: { source: LIBRARY({ ...NO_TESTS, after: LATE(`throw new Error(await ctx.db.insert("audit", { by: "late" }));`) }) },
  lateTags: { source: LIBRARY({ ...NO_TESTS, more: "const tell = (what: TemplateStringsArray) => { console.warn(what[0]); return 1; };", after: LATE("console.error(tell`late`);") }) },
  lateFlushes: { source: LIBRARY({ ...NO_TESTS, after: LATE("for (const key of late) await accumulators[key].flush(ctx, runs[key]);") }) },
  backUnseen: { source: LIBRARY({ ...NO_TESTS, ...BACK(9), after: "" }) },
  backSeenTooEarly: { source: LIBRARY({ ...NO_TESTS, ...BACK(9), after: "", loop: `for (const key of keys) { await accumulators[key].flush(ctx, runs[key]); flushedAt.set(key, accumulators[key].pending(runs[key])); if (accumulators[key].pending(runs[key]) !== flushedAt.get(key)) throw new Error("late"); }` }) },
  backSeenTooLate: { source: LIBRARY({ ...NO_TESTS, ...BACK(9), loop: "for (const key of keys) await accumulators[key].flush(ctx, runs[key]); for (const key of keys) flushedAt.set(key, accumulators[key].pending(runs[key]));" }) },
  ownRefill: { source: LIBRARY({ ...NO_TESTS, trigger: `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { ctx.loanRun.count++; ctx.shelfRun.set("x", 1); } });\ntriggers.register("audit", async (ctx: LibraryCtx, change: any) => { if (change.operation === "delete") ctx.loanRun.count++; });` }) },
  storedInAnother: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ ctx.loanRun.count++; ctx.shelfRun.set('x', ctx.loanRun as never); }", "") }) },
  answered: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ same(ctx.loanRun).count++; ctx.shelfRun.set('x', 1); }", "const same = (run: LoanRun) => run;") }) },
  // (It throws in both: for what a trigger added, or for what was there already.)
  countsSet: { source: LIBRARY(COUNTS("dirty.has(true)", "const dirty = new Set(counts.map((n) => n > 0));")), calls: ["lendFn"], fails: true },
  countsIncludes: { source: LIBRARY(COUNTS("counts.includes(2)")), calls: ["lendFn"], fails: true },
  countsIndexOf: { source: LIBRARY(COUNTS("counts.indexOf(2) >= 0")), calls: ["lendFn"], fails: true },
  countsJoin: { source: LIBRARY(COUNTS("counts.join() === '0,2'")), calls: ["lendFn"], fails: true },
  countsConcat: { source: LIBRARY(COUNTS("counts.concat([7]).includes(2)")), calls: ["lendFn"], fails: true },
  countsSome: { source: LIBRARY(COUNTS("counts.some((n) => n > 0)")), calls: ["lendFn"], fails: true },
  countsMap: { source: LIBRARY({ ...NO_TESTS, after: `if ([...flushedAt.values()].includes(2)) throw new Error("denied");` }), calls: ["lendFn"], fails: true },
  countsPushed: { source: LIBRARY(COUNTS("all.includes(2)", "const all: number[] = []; for (const key of keys) all.push(accumulators[key].pending(runs[key]));")), calls: ["lendFn"], fails: true },
  countsAmong: { source: LIBRARY(COUNTS("counts.some((n) => two.has(n))", "const two = new Set([2]);")), calls: ["lendFn"], fails: true },
  countsBefore: { source: LIBRARY({ ...NO_TESTS, loop: "for (const key of keys) { flushedAt.set(key, accumulators[key].pending(runs[key])); await accumulators[key].flush(ctx, runs[key]); }" }), calls: ["lendFn"], fails: true },
  checkedHeld: { source: LIBRARY({ ...NO_TESTS, ...HELD, flushed: "", hook: `await settle(wrapped, runs.loanRun); await book(wrapped, runs.shelfRun); if (runs.loanRun.count > 0) throw new Error("denied");` }), calls: ["lendFn"], fails: true },
  checkedHeldEach: { source: LIBRARY({ ...NO_TESTS, ...HELD, ...EACH_CHECKED }), calls: ["lendFn"], fails: true },
  lateUnknown: { source: LIBRARY({ ...NO_TESTS, after: LATE(undefined, "keys.filter((key) => accumulators[key].pending(runs[key]) > 0)") }), calls: ["lendFn"], fails: true },
  countsOneSet: { source: LIBRARY(COUNTS("[...new Set(counts)].length < 2")), calls: ["quietFn"], fails: true },
  countsNested: { source: LIBRARY(COUNTS("new Set(counts.map((n) => [n > 0])).size === 2")), fails: true },
  countsAdd: { source: LIBRARY(COUNTS("seen.size === 1", `const seen = new Set(["x"]); const all = counts.map((n) => n > 5 && seen.delete("x"));`)), fails: true },
  countsOr: { source: LIBRARY(COUNTS("seen.size === 1", `const seen = new Set(["x"]); const all = counts.map((n) => n ?? seen.delete("x"));`)), fails: true },
  some: { source: LIBRARY({ ...NO_TESTS, loop: "for (const key of keys) { if (accumulators[key].pending(runs[key])) await accumulators[key].flush(ctx, runs[key]); }" }), fails: true },
};

/** The type of the `ctx` that has the values, wherever it is written: it has none of them any more. */
const HELP = (helper: string, call = "add(ctx, change.newDoc!.body)") => LIBRARY(HANDS(`{ ${call}; ctx.shelfRun.set("x", 1); }`, helper));
const IN = (helper: string, does: string) => `${LIBRARY({ more: helper })}export const addFn = lend({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.get(id); ${does} return 1; } });\n`;
const ADDS = "(ctx, body) => { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; }";
const TYPED: Record<string, string | Pick<Case, "source" | "files" | "has">> = {
  tupleOfNames: { source: LIBRARY({ more: "type NoteArgs = [ctx: LibraryCtx, by: string];\nexport const noted: NoteArgs[] = [];" }), has: ['type NoteArgs = [ctx: Omit<LibraryCtx, "loanRun" | "shelfRun">, by: string];'] },
  tupleWithRest: { source: LIBRARY({ more: "type NoteArgs<A extends unknown[]> = [ctx: LibraryCtx, ...rest: A];\nexport const noted: Array<NoteArgs<string[]>> = [];" }), has: ['[ctx: Omit<LibraryCtx, "loanRun" | "shelfRun">, ...rest: A]'] },
  tupleOfNamesGiven: IN("type NoteArgs = [ctx: LibraryCtx, by: string];", "const all: NoteArgs = [ctx, 'own']; if (!all[0].db) throw new Error(\"denied\");"),
  optional: IN("", "const all: [string, LibraryCtx?] = ['own', ctx]; if (!all[1]!.db) throw new Error(\"denied\");"),
  otherwise: HELP(`type Handler<C = LibraryCtx> = (ctx: C, body: string) => void;\nconst add: Handler = ${ADDS};`),
  qualified: { source: `import type * as T from "./types";\n${HELP(`const add: T.Handler<LibraryCtx> = ${ADDS};`)}`, files: { "types.ts": "export type Handler<C> = (ctx: C, body: string) => void;\n" } },
  branches: HELP(`type Of<M> = M extends "w" ? LibraryCtx : QueryCtx;\ntype Handler = (ctx: Of<"w">, body: string) => void;\nconst add: Handler = ${ADDS};`),
  mapped: IN("", "const all: { [K in \"a\"]: LibraryCtx } = { a: ctx }; if (!all.a.db) throw new Error(\"denied\");"),
  extended: HELP(`type Handler<C> = (ctx: C, body: string) => void;\ninterface Adds extends Handler<LibraryCtx> { by?: string }\nconst add: Adds = ${ADDS};`),
  given: IN("", "const all = new Array<LibraryCtx>(); if (all.length || !ctx.db) throw new Error(\"denied\");"),
  // In code that is written anew, or taken out: no edit of its own.
  castRead: IN("", "(ctx as { db: MutationCtx[\"db\"]; loanRun: LoanRun }).loanRun.bodies.add('own'); (ctx as LibraryCtx).loanRun.count++;"),
  ofTriggers: {
    source: `import { isNew, triggers } from "./watch";\n${LIBRARY().replace("type LibraryCtx =", "export type LibraryCtx =")}`,
    files: { "watch.ts": `import { Triggers } from "convex-helpers/server/triggers";\nimport type { LibraryCtx } from "./b";\nexport ${NEW}export const triggers = new Triggers<any, LibraryCtx>();\n` },
  },
  // A type of the app's own, whose `db` is not Convex's: as it was.
  notOfACtx: {
    source: LIBRARY({ more: "interface Services { db: { url: string }; auth: { key: string }; storage: { bucket: string }; loanRun: string[] }\nexport function start(s: Services): number { return s.loanRun.length; }\nexport const same = (s: Services): Services => s;" }),
    has: ["export function start(s: Services): number { return s.loanRun.length; }", "export const same = (s: Services): Services => s;", "storage: { bucket: string }; loanRun: string[] }"],
  },
  member: LIBRARY().replace("flush: (ctx: MutationCtx, run: Run)", "flush: (ctx: LibraryCtx, run: Run)"),
  method: LIBRARY().replace("flush: (ctx: MutationCtx, run: Run) => Promise<void>", "flush(ctx: LibraryCtx, run: Run): Promise<void>"),
  alias: LIBRARY({ more: "type Flush = (ctx: LibraryCtx, runs: Runs) => Promise<void>;\nconst flushAll: Flush = async (ctx, runs) => { await writeAll(ACCUMULATORS, ctx, runs); };", hook: "await flushAll(wrapped, runs);" }),
  bound: HELP("function add<C extends LibraryCtx>(ctx: C, body: string) { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; }"),
  handler: HELP("type Handler = (ctx: LibraryCtx, body: string) => void;\nconst add: Handler = (ctx, body) => { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; };"),
  handlerOf: HELP("type Handler<C> = (ctx: C, body: string) => void;\nconst add: Handler<LibraryCtx> = (ctx, body) => { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; };"),
  handlerPart: HELP("type Handler = (ctx: { db: MutationCtx[\"db\"]; loanRun: LoanRun }, body: string) => void;\nconst add: Handler = (ctx, body) => { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; };"),
  boundThere: IN("function add<C extends MutationCtx & Kept>(ctx: C, body: string): C { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; return ctx; }", "add(ctx, 'own');"),
  variable: IN("", "const own: LibraryCtx = ctx; own.loanRun.bodies.add('own'); own.loanRun.count++;"),
  variablePart: IN("", "const own: { loanRun: LoanRun } = ctx; own.loanRun.bodies.add('own'); own.loanRun.count++;"),
  // (Read by another member there: `own.loanRun` of what is not known to be a `ctx` refuses.)
  named: IN("function add({ ctx }: { ctx: LibraryCtx }) { if (!ctx.db) throw new Error(\"denied\"); }", "add({ ctx });"),
  namedType: IN("interface Added { ctx: LibraryCtx; body: string }\nfunction add(o: Added) { if (!o.ctx.db) throw new Error(\"denied\"); }", "add({ ctx, body: 'own' });"),
  answer: IN("const same = (ctx: LibraryCtx): LibraryCtx => ctx;", "const own = same(ctx); if (!own.db) throw new Error(\"denied\");"),
  answerLater: IN("const same = async (ctx: LibraryCtx): Promise<LibraryCtx> => ctx;", "const own = await same(ctx); if (!own.db) throw new Error(\"denied\");"),
  either: IN("", "const own: LibraryCtx | null = ctx; await own.db.insert(\"audit\", { by: \"own\" });"),
  list: IN("", "const all: LibraryCtx[] = [ctx]; if (!all[0]!.db) throw new Error(\"denied\");"),
  tuple: IN("", "const all: readonly [LibraryCtx, string] = [ctx, 'own']; if (!all[0].db) throw new Error(\"denied\");"),
  satisfied: IN("async function add(own: LibraryCtx) { await own.db.insert(\"audit\", { by: \"own\" }); }", "await add(ctx satisfies LibraryCtx);"),
  cast: IN("function add(ctx: LibraryCtx, body: string) { ctx.loanRun.bodies.add(body); ctx.loanRun.count++; }", "add(ctx as LibraryCtx, 'own');"),
  read: HELP("type Own = LibraryCtx[\"loanRun\"];\nfunction add(ctx: LibraryCtx, body: string) { const own: Own = ctx.loanRun; own.bodies.add(body); own.count++; }"),
};
/** A builder with a `Triggers` of its own, whose object is `runs` too, and what is built with it. */
const OWN = (builder: string, table: string, field: string, key: string) => {
  // (`triggers` is there already.)
  const [type, own] = [`${builder}Runs`, builder === "lend" ? "triggers" : `${builder}Triggers`];
  return `
${own === "triggers" ? "" : `const ${own} = new Triggers<any, any>();`}
interface ${type} { ${key}: Set<string> }
const ${builder}Create = (): ${type} => ({ ${key}: new Set() });
async function ${builder}Flush(ctx: MutationCtx, runs: ${type}) { const book = await ctx.db.query("docs").first(); if (!book || runs.${key}.size > 1) throw new Error("denied"); }
${own}.register("${table}", async (ctx: MutationCtx & ${type}, change: any) => { if (change.newDoc && change.newDoc.${field} !== "secret") ctx.${key}.add(change.newDoc.${field}); });
export const ${builder} = customMutation(mutation, { args: {}, input: async (ctx) => { const runs = ${builder}Create(); const wrapped = ${own}.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await ${builder}Flush(wrapped, runs); } }; } });
`;
};
const LOANS = OWN("lend", "docs", "body", "loans");
const SHELVES = OWN("shelve", "audit", "by", "shelves");
const BUILT = (["lend", "shelve"] as const).map((b) => {
  const row = (n: number) => (b === "lend" ? `await ctx.db.insert("docs", { body: "l${n}" });` : `await ctx.db.insert("audit", { by: "s${n}" });`);
  const fn = (name: string, rows: string) => `export const ${name} = ${b}({ args: { id: v.id("docs") }, handler: async (ctx) => { ${rows} return [...ctx.${b === "lend" ? "loans" : "shelves"}]; } });\n`;
  return fn(`${b}Fn`, row(1)) + fn(`${b}Two`, row(1) + row(2));
}).join("");
/** Another file with one of them. */
const APART = (of: string) => `${HEAD}${of}`;
/** Where each is, and what names the two get: in the order of their files, and then as they are written. */
const TWO: Record<string, { source: string; files?: Record<string, string>; names: Record<string, string> }> = {
  "in one file": { source: LOANS + SHELVES + BUILT, names: { lend: "runs", shelve: "runs2" } },
  "in one file, that has the name of the constant": { source: `export const runsState = 1;\n${LOANS}${SHELVES}${BUILT}`, names: { lend: "runs/runsState2", shelve: "runs2/runsState3" } },
  "in two files": { source: `import { shelve } from "./shelves";\n${LOANS}${BUILT}`, files: { "shelves.ts": APART(SHELVES) }, names: { lend: "runs", shelve: "runs2" } },
  "in two files, the other one first": { source: `import { shelve } from "./archive";\n${LOANS}${BUILT}`, files: { "archive.ts": APART(SHELVES) }, names: { lend: "runs2", shelve: "runs" } },
};
const UNPLACED = (type: string) => new RegExp(`the type \`${type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\` in \`[^\`]+\` \\([^)]+\\) is that of a \`ctx\` with`);
const WITHIN = /the type written for `(runs|touched)` in `input` \(`[^`]+`\) uses a name of that function/;

const STOPS: Record<string, Case> = {
  // Where the type of a `ctx` that has them is written, and nobody thought of.
  "the type of a ctx, in a type predicate": { source: IN("const isOurs = (x: MutationCtx): x is LibraryCtx => !!x.db;", "if (!isOurs(ctx)) throw new Error('denied');"), stops: UNPLACED("LibraryCtx") },
  "the type of a ctx, that another is asked for": { source: IN("type Is<C> = C extends LibraryCtx ? 1 : 0;\nconst one: Is<LibraryCtx> = 1;", "if (!one) throw new Error('denied');"), stops: UNPLACED("LibraryCtx") },
  "the type of a part of a ctx, that is given back": { source: IN("const part = (ctx: LibraryCtx): Pick<LibraryCtx, \"db\" | \"loanRun\"> => ctx;", "if (!part(ctx).db) throw new Error('denied');"), stops: UNPLACED('Pick<LibraryCtx, "db" | "loanRun">') },
  "the type of one member of a ctx, that is given back": { source: IN("const part = (ctx: LibraryCtx): Pick<LibraryCtx, \"loanRun\"> => ctx;", "if (!part(ctx)) throw new Error('denied');"), stops: UNPLACED('Pick<LibraryCtx, "loanRun">') },
  "a type with the db of a ctx, of a list": { source: IN("", "const all: { db: MutationCtx[\"db\"]; loanRun: LoanRun }[] = [ctx]; if (!all[0]!.db) throw new Error('denied');"), stops: UNPLACED('{ db: MutationCtx["db"]; loanRun: LoanRun }') },
  "a type of `input`'s own, of the constant": { source: LIBRARY({ made: "type Own = Runs; const runs: Own = createRuns();" }), stops: WITHIN },
  "a type of `input`'s own, in a cast": { source: LIBRARY({ made: "type Own = Runs; const runs = createRuns() as Own;" }), stops: WITHIN },
  "a type parameter of `input`": { source: LIBRARY({ tests: "", wrap: "function wrap<C extends MutationCtx, R extends Runs = Runs>(ctx: C) { const runs: R = createRuns() as R; const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; }" }), stops: WITHIN },
  "a type of `input`'s own, of one value": { source: lend(input({ made: "type Own = Set<string>; const touched: Own = new Set();" })), stops: WITHIN },
  "a type of `input`'s own, in a cast of one value": { source: lend(input({ made: "type Own = Set<string>; const touched = new Set() as Own;" })), stops: WITHIN },
  "a type of a function that is given a ctx and something else": {
    source: LIBRARY({ ...HANDS("{ add(ctx); ctx.loanRun.bodies.add(change.newDoc!.body); ctx.loanRun.count++; }", "type Handler = (c: { loanRun: LoanRun }) => void;\nlet added = 0;\nconst add: Handler = () => { added++; };\nexport const addOne = () => add(createRuns());") }),
    stops: /`loanRun` is used at/,
  },
  // Which values there are is not known, or not that the loop has those.
  spread: { source: LIBRARY({ ...NO_TESTS, more: "", extra: "...({} as {})," }), stops: /may add, or replace, what the triggers read/ },
  computed: { source: LIBRARY({ ...NO_TESTS, extra: `[String("late")]: accumulator<ShelfRun>({ create: () => new Map(), flush: (ctx, run) => book(ctx, run), pending: (run) => run.size }),` }), stops: /may add, or replace, what the triggers read/ },
  repeated: { source: LIBRARY({ ...NO_TESTS, extra: `// @ts-ignore\n  loanRun: accumulator<LoanRun>({ create: createLoanRun, flush: (ctx, run) => settle(ctx, run), pending: (run) => run.count }),` }), stops: /may add, or replace, what the triggers read/ },
  reversed: { source: LIBRARY({ ...NO_TESTS, more: "KEYS.reverse();" }), stops: /may add, or replace, what the triggers read/ },
  sorted: { source: LIBRARY({ ...NO_TESTS, loop: "for (const key of keys.sort()) { await accumulators[key].flush(ctx, runs[key]); flushedAt.set(key, accumulators[key].pending(runs[key])); }" }), stops: /may add, or replace, what the triggers read/ },
  changed: { source: LIBRARY({ ...NO_TESTS, more: "ACCUMULATORS.loanRun = ACCUMULATORS.loanRun;" }), stops: /may add, or replace, what the triggers read/ },
  changedEntry: { source: LIBRARY({ ...NO_TESTS, more: "Object.assign(ACCUMULATORS.loanRun, { pending: () => 0 });" }), stops: /may add, or replace, what the triggers read/ },
  changedByAnother: { source: LIBRARY({ ...NO_TESTS, more: "Object.assign(ACCUMULATORS, { shelfRun: ACCUMULATORS.shelfRun });" }), stops: /may add, or replace, what the triggers read/ },
  changedInHelper: { source: LIBRARY({ ...NO_TESTS, more: "const swap = (all: any) => { all.shelfRun = all.loanRun; };\nexport const swapFn = () => swap(ACCUMULATORS);" }), stops: /may add, or replace, what the triggers read/ },
  ownList: { source: LIBRARY({ ...NO_TESTS, keys: `["shelfRun", "loanRun"] as const` }), stops: /may add, or replace, what the triggers read/ },
  // What an entry has is not written there, or another is.
  entryComputed: { source: LIBRARY(ENTRY(`loanRun: { ${WRITES_EACH}, [String("flush")]: ${BEATS} },`, "")), stops: /what makes `loanRun` is more than literals/ },
  entryChanged: { source: LIBRARY({ ...ENTRY("loanRun: LOAN,", `const LOAN = { ${WRITES_EACH} };`), more: `LOAN.flush = ${BEATS};` }), stops: /may add, or replace, what the triggers read/ },
  // It stays async.
  together: { source: LIBRARY({ ...NO_TESTS, loop: "await Promise.all(keys.map((key) => accumulators[key].flush(ctx, runs[key])));" }), stops: /is a Promise that is not awaited there/ },
  countsLater: { source: LIBRARY({ ...NO_TESTS, more: "const isLate = async () => false;", after: `if (isLate()) throw new Error("denied");` }), stops: /it stays async, and the middleware of a query or a mutation is synchronous/ },
  lateWaits: { source: LIBRARY({ ...NO_TESTS, more: `const TOLD = Promise.resolve("late");`, after: LATE("console.error(await TOLD);") }), stops: /it stays async, and the middleware of a query or a mutation is synchronous/ },
  lateDeletes: { source: LIBRARY({ ...NO_TESTS, more: "const told: { late?: string } = {};", after: LATE("console.error(delete told.late);") }), stops: /it stays async, and the middleware of a query or a mutation is synchronous/ },
  lateSets: { source: LIBRARY({ ...NO_TESTS, more: "const told: { late?: number } = {};", after: LATE("console.error((told.late = late.length));") }), stops: /it stays async, and the middleware of a query or a mutation is synchronous/ },
  storedByFlush: { source: LIBRARY({ ...NO_TESTS, more: "const all: LoanRun[] = [];", settle: `async function settle(ctx: MutationCtx, run: LoanRun) { all.push(run); for (const by of run.bodies) await ctx.db.insert("audit", { by }); }` }), stops: /it stays async, and the middleware of a query or a mutation is synchronous/ },
  // The `ctx` that `input` was given: it has none of the values, and what is written by it fires no trigger. In Ember it would.
  countsCtx: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, ctx, runs);", after: `if (!ctx) throw new Error("denied");` }), stops: RAW },
  writesPlain: { source: LIBRARY({ ...NO_TESTS, ...FILLS(2), hook: "await writeAll(ACCUMULATORS, ctx, runs);" }), stops: RAW },
  writesPlainSpace: { source: `${AT_DESK}${LIBRARY({ ...NO_TESTS, ...INNER(4), hook: "await writeAll(ACCUMULATORS, ctx, runs);" })}`, files: DESK, stops: RAW },
  writesPlainNext: { source: LIBRARY({ ...NO_TESTS, ...FILLS(9), flushed: "", hook: "await settle(wrapped, runs.loanRun); await book(ctx, runs.shelfRun);", book: "async function book(ctx: MutationCtx, run: ShelfRun) { if (run.size > 9) await settle(ctx, createLoanRun()); }" }), stops: RAW },
  plainCtx: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, ctx, runs);" }), stops: RAW },
  // The same before the values are made.
  writesPlainOn: { source: LIBRARY({ ...NO_TESTS, ...FILLS(2), wrap: `async function wrap(ctx: MutationCtx) { await put(ctx.db, "plain"); const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; }`, settle: `async function put(db: MutationCtx["db"], by: string) { await db.insert("audit", { by }); }\nasync function settle(ctx: MutationCtx, run: LoanRun) { for (const by of run.bodies) await put(ctx.db, by); run.bodies.clear(); run.count = 0; }` }), stops: /`db\.insert\("audit", \{ by \}\)` writes through a `ctx\.db` that fires no triggers in Convex/ },
  writesPlainAround: { source: LIBRARY({ ...NO_TESTS, ...FILLS(9), more: `async function put(ctx: MutationCtx, deep: boolean) { if (deep) { const own = triggers.wrapDB(ctx); await put(own, false); } await ctx.db.insert("audit", { by: "plain" }); }`, wrap: `async function wrap(ctx: MutationCtx) { await put(ctx, true); const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; }` }), stops: /`ctx\.db\.insert\("audit", \{ by: "plain" \}\)` writes through a `ctx\.db` that fires no triggers in Convex/ },
  // Something of `input`, or what `onSuccess` is given.
  local: { source: LIBRARY({ ...NO_TESTS, made: "const runs = createRuns(); const from = Date.now();", hook: `await writeAll(ACCUMULATORS, wrapped, runs); if (Date.now() < from) throw new Error("denied");` }), stops: /`onSuccess` uses `from`/ },
  given: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, wrapped, runs); if (!result) return;" }).replace("onSuccess: async () =>", "onSuccess: async ({ result }: any) =>"), stops: /may add, or replace, what the triggers read|`onSuccess`/ },
  // Another value under a key: what the triggers read is what it was.
  replaced: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, wrapped, runs); runs.shelfRun = new Map();" }), stops: /`runs\.shelfRun` \(b\.ts:\d+\) may put another value in `runs`: `ctx` has the one from before/ },
  // One more, by itself.
  mixed: { source: LIBRARY({ ...NO_TESTS, given: "{ ...ctx, ...runs, more: new Set<string>() }", trigger: `triggers.register("docs", async (ctx: LibraryCtx & { more: Set<string> }, change: any) => { if (isNew(change)) { ctx.loanRun.count++; ctx.more.add("x"); } });` }), stops: /`more`/ },
  // Something else of the `ctx`, or by a key that is not read.
  countsOther: { source: LIBRARY({ ...NO_TESTS, given: "{ ...ctx, other: { n: 0 }, ...runs }", flushed: "", hook: `const was = (wrapped as any).other.n; await settle(wrapped, runs.loanRun); await book(wrapped, runs.shelfRun); if ((wrapped as any).other.n !== was) throw new Error("denied");` }), stops: /`onSuccess` reads `other` of its `ctx`, which Convex does not give it/ },
  ofWrapped: { source: LIBRARY({ ...NO_TESTS, hook: "await writeAll(ACCUMULATORS, wrapped, wrapped as unknown as Runs);" }), stops: UNKNOWN },
  ofWrappedThere: { source: LIBRARY({ ...NO_TESTS, flushed: "", hook: "for (const key of KEYS) await ACCUMULATORS[key].flush(wrapped, wrapped[key] as never);" }), stops: UNKNOWN },
  // A member by itself that is taken apart.
  dbTaken: { source: LIBRARY({ ...NO_TESTS, settle: `async function put({ insert }: MutationCtx["db"], by: string) { await insert("audit", { by }); }\nasync function settle(ctx: MutationCtx, run: LoanRun) { for (const by of run.bodies) await put(ctx.db, by); run.bodies.clear(); run.count = 0; }` }), stops: /it calls `insert`, which cannot be followed/ },
  schedulerTaken: { source: `import { anyApi } from "convex/server";\n${LIBRARY({ ...NO_TESTS, settle: `async function put({ runAfter }: MutationCtx["scheduler"]) { await runAfter(0, anyApi.b!.quietFn, {}); }\nasync function settle(ctx: MutationCtx, run: LoanRun) { if (run.count > 9) await put(ctx.scheduler); run.count = 0; }` })}`, stops: /it calls `runAfter`, which cannot be followed/ },
  // A trigger that keeps one, or a part of it, in the module: it is not converted, so its builder is not.
  storedPart: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ box.kept = ctx.loanRun.bodies; ctx.shelfRun.set('x', 1); }", "const box: { kept?: Set<string> } = {};") }), stops: /not every trigger of its `Triggers` was converted/ },
  storedInHelper: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ keep(ctx.loanRun); ctx.shelfRun.set('x', 1); }", "const all: LoanRun[] = [];\nconst keep = (run: LoanRun) => { run.count++; all.push(run); };") }), stops: /not every trigger of its `Triggers` was converted/ },
  storedFound: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ shelve(ctx.loanRun, 'a'); ctx.shelfRun.set('x', 1); }", "const box: { kept?: Shelf } = {};\nconst shelve = (run: LoanRun, body: string) => { const own = run.shelves.get(body); if (own) box.kept = own; run.count++; };") }), stops: /not every trigger of its `Triggers` was converted/ },
  storedEach: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ keep(ctx.loanRun); ctx.shelfRun.set('x', 1); }", "const all: Shelf[] = [];\nconst keep = (run: LoanRun) => { [...run.shelves.values()].forEach((own) => all.push(own)); run.count++; };") }), stops: /not every trigger of its `Triggers` was converted/ },
  // The helper is given a `ctx` too: there it is a read of it.
  objectOrCtx: { source: LIBRARY({ ...NO_TESTS, ...HANDS("{ note({ db: ctx.db, loanRun: ctx.loanRun }, 'a'); note(ctx, 'b'); ctx.shelfRun.set('x', 1); }", "const note = (c: { db: unknown; loanRun: LoanRun }, body: string) => { c.loanRun.bodies.add(body); c.loanRun.count++; };") }), stops: /`loanRun` is used at .* in a way that is not a read of `ctx\.loanRun`/ },
  // The same of a cache: a query comes to it, where there is no such object, or something else is given to it.
  cacheInQuery: { source: `${LIBRARY({ ...NO_TESTS, ...CACHES(9) })}export const askFn = query({ args: {}, handler: async (ctx) => shelvesOf(ctx)?.size ?? 0 });\n`, stops: /`ctx\.loanRun` is read at .* for `askFn` \(b\.ts:\d+\) too, which is no mutation/ },
  cacheOfOther: { source: `${LIBRARY({ ...NO_TESTS, ...CACHES(9) })}export const askFn = mutation({ args: {}, handler: async (ctx) => shelvesOf({ db: ctx.db })?.size ?? 0 });\n`, stops: /`loanRun` is used at .* in a way that is not a read of `ctx\.loanRun`/ },
  // The app calls the helper for tests, or its `ctx` has more than these.
  appCallsIt: { source: `${LIBRARY()}export const aloneFn = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { await ctxForTests(ctx).db.insert("docs", { body: "new" }); return 1; } });\n`, stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
  testsGetMore: { source: LIBRARY({ given: "{ ...ctx, reader: 1, ...runs }" }), stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
  testsOwnCtx: { source: LIBRARY({ tests: "export function ctxForTests(ctx: MutationCtx) { ctx = { ...ctx }; return wrap(ctx).ctx; }" }), stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
  testsTyped: { source: LIBRARY({ tests: "export const ctxForTests: (ctx: MutationCtx) => LibraryCtx = (ctx) => wrap(ctx).ctx;" }), stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
  testsHold: { source: LIBRARY({ tests: "export function ctxForTests(ctx: MutationCtx) { const made: LibraryCtx = wrap(ctx).ctx; return made; }" }), stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
  testsFlush: { source: LIBRARY({ tests: "export async function ctxForTests(ctx: MutationCtx) { const made = wrap(ctx); await made.onSuccess(); return made.ctx; }" }), stops: /`wrap\(ctx\)` \(b\.ts:\d+\) uses the function that makes it for something else/ },
};

const load = async (a: App) => (await import(pathToFileURL(join(a.dir, "ember/b.ts")).href)) as Record<string, (...args: unknown[]) => unknown>;
const said = (a: App, what: RegExp) => a.r.findings.filter((f) => what.test(f.message));

describe("ember migrate convex: what a builder keeps, by a loop over the keys of a record", () => {
  it.each(Object.entries(CONVERTS))("%s", async (name, c) => void (await check(`registry-${name}`, { calls: FNS, ...c })), 60_000);
  it.each(Object.entries(STOPS))("refuses: %s", async (name, c) => void (await check(`registry-stops-${name}`, { calls: ["lendFn"], ...c })), 60_000);

  it("refused: the item of the trigger names the builders that add what it reads, and no other", async () => {
    const other = `export const plain = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { desk: 1 }, args: {} }) });\n`;
    const a = await app("registry-named", `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${LIBRARY({ ...NO_TESTS, more: "KEYS.reverse();" })}${other}`, {}, true);
    const [item, ...more] = said(a, /^the trigger on docs reads ctx\.loanRun, ctx\.shelfRun, /);
    expect(more).toEqual([]);
    expect(item!.message).toMatch(/which the builders `lend` \(b\.ts:\d+\), `lendAgain` \(b\.ts:\d+\) added to the `ctx` given to `wrapDB`.* and the one of each builder are one change: /);
  }, 60_000);

  it.each(Object.entries(TYPED))("the type of a ctx that has them, written in %s", async (name, row) => {
    const c = typeof row === "string" ? { source: row } : row;
    await check(`registry-typed-${name}`, { ...c, calls: [...FNS, ...(c.source.includes("addFn") ? ["addFn"] : [])] });
  }, 60_000);

  // (By a function that is given it, or by a member that is called on it: `records.ts` says so too, of what it follows.)
  it.each(Object.entries(TWO))("two builders whose object has the same name, %s", async (name, { source, files, names }) => {
    const a = await check(`registry-two-${name}`, { source, ...(files ? { files } : {}), calls: ["lendFn", "shelveFn"] });
    // Each flush is that of its own builder, and refuses two.
    const out = await compare(a, ["lendTwo", "shelveTwo"].map((fn) => ({ fn, kind: "mutation" as const })));
    for (const x of Object.values(out)) expect([x.original, x.converted], a.text).toEqual(Array(2).fill([{ error: "denied" }, { error: "denied" }]));
    const all = [a.text, ...Object.keys(files ?? {}).map((f) => readFileSync(join(a.dir, "ember", f), "utf8"))].join("\n");
    for (const [builder, as] of Object.entries(names)) {
      const [label, constant = `runsState${label!.slice(4)}`] = as.split("/");
      expect(all).toContain(`export const ${constant} = defineTxnState("${label}", {\n  create: () => ${builder}Create(),`);
      expect(all).toContain(`export const ${builder} = mutation.use((ctx) => { ctx.txn.get(${constant}); });`);
    }
  }, 60_000);
  it.each(Object.entries(CHANGES))("refuses what may change the record: %s", async (name, more) => {
    const { r } = await app(`registry-changes-${name}`, `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${DESKS(more)}`, {}, true);
    expect(r.findings.filter((f) => f.code === "custom-builder").map((f) => f.message)).toEqual([expect.stringMatching(/`\.\.\.runs` in the literal given to `wrapDB` may add, or replace, what the triggers read/)]);
  }, 60_000);

  // The value is the mutation's until it ends: what the failed write added to it is not undone in Convex, and in Ember it cannot be told apart.
  it("a write that fails and is caught, whose trigger had used it: an item, and Ember throws", async () => {
    const trigger = `triggers.register("docs", async (ctx: LibraryCtx, change: any) => { if (isNew(change)) { READ; ctx.shelfRun.set("x", 1); if (change.newDoc!.body === "third") throw new Error("full"); } });`;
    for (const [name, read] of Object.entries({ filled: "ctx.loanRun.count++", onlyRead: "void ctx.loanRun.count" })) {
      const a = await app(`registry-caught-${name}`, `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${LIBRARY({ trigger: trigger.replace("READ", read) })}export const tryFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any) => { try { await ctx.db.insert("docs", { body: "third" }); } catch { return 0; } return 1; } } as any);\n`);
      expect(reasons(a)).toBeUndefined();
      expect(said(a, /is inside a `try` with a `catch`: `tryFn`/).map((f) => f.severity)).toEqual(["manual"]);
      const out = await compare(a, [{ fn: "tryFn", kind: "mutation" }]);
      for (const x of out.tryFn!.original) expect(x).toEqual({ value: 0 });
      for (const x of out.tryFn!.converted) expect(x).toEqual({ error: expect.stringMatching(/runs/) });
    }
  }, 60_000);

  it("what the app's tests call: the loop, synchronous, over what they make, and the ctx they are given", async () => {
    const test = `import { writeAll, ctxForTests } from "./b";\nimport { expect, it } from "vitest";\nit("flushes", async () => { await writeAll({} as any, {} as any, {}); expect(ctxForTests).toBeDefined(); });\n`;
    const a = await app("registry-tests", `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${LIBRARY()}`, { "b.test.ts": test });
    expect(reasons(a)).toBeUndefined();
    const b = await load(a);
    const did: string[] = [];
    const own = (name: string, more?: () => void) => ({ create: () => ({ n: 0 }), flush: (_: unknown, run: { n: number }) => void (did.push(`${name}${run.n}`), more?.()), pending: (run: { n: number }) => run.n });
    const runs = { one: { n: 1 }, two: { n: 2 } };
    expect(b.writeAll!({ one: own("one"), two: own("two") }, {}, runs)).toBeUndefined();
    expect(did).toEqual(["one1", "two2"]);
    expect(() => b.writeAll!({ one: own("one"), two: own("two", () => runs.one.n++) }, {}, runs)).toThrow("late: one");
    // `t.run`: its writes run the triggers, and what they fill is flushed with it. The item says so.
    const rows = await a.t.run((ctx) => {
      expect(b.ctxForTests!(ctx)).toBe(ctx);
      ctx.db.insert("docs" as never, { body: "new" } as never);
    }).then(() => a.t.run((ctx) => (ctx.db.query("audit" as never).collect() as Array<{ by: string }>).map((x) => x.by)));
    expect(rows).toEqual(["new", "shelves w"]);
    const items = said(a, /^ctxForTests gives back the `ctx` it is given/);
    expect(items.map((f) => f.severity)).toEqual(["review"]);
    expect(items[0]!.message).toMatch(/flushed at the end, which this function did not do.*`ctx\.loanRun` is `ctx\.txn\.get\(runsState\)\.loanRun`/);
  }, 60_000);

  // What it gives back is Ember's `ctx`, which has none of the values.
  const LATER = `async function wrap(ctx: MutationCtx) { const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); return { ctx: wrapped, args: {}, onSuccess: async () => { await writeAll(ACCUMULATORS, wrapped, runs); } }; }`;
  it.each<[string, Partial<Record<Part, string>>, string]>([
    ["a function", { tests: "export function ctxForTests(ctx: MutationCtx): LibraryCtx { return wrap(ctx).ctx; }" }, "export function ctxForTests(ctx: MutationCtx) { return ctx; }"],
    ["an arrow function", { tests: "export const ctxForTests = (ctx: MutationCtx): LibraryCtx => wrap(ctx).ctx;" }, "export const ctxForTests = (ctx: MutationCtx) => ctx;"],
    ["a Promise", { wrap: LATER, tests: "export async function ctxForTests(ctx: MutationCtx): Promise<LibraryCtx> { return (await wrap(ctx)).ctx; }" }, "export function ctxForTests(ctx: MutationCtx) { return syncValue(ctx); }"],
    ["an error that is gone", { tests: "// @ts-expect-error only the tests call it\nexport function ctxForTests(ctx: MutationCtx): string {\n  // @ts-expect-error it is no text\n  return wrap(ctx).ctx;\n}" }, "// @ts-ignore only the tests call it\nexport function ctxForTests(ctx: MutationCtx) {\n  // @ts-ignore it is no text\n  return ctx;\n}"],
  ])("a helper of the tests that says the type of what it gives back: %s", async (name, parts, text) => {
    const a = await check(`registry-typed-${name.replace(/\W+/g, "-")}`, { source: LIBRARY(parts), calls: FNS, has: [text] });
    expect(typeErrors(a.dir, ["b.ts"])).toEqual([]);
  }, 60_000);

  // Each mutation has its own key, so nothing of one is there for the next, of another tenant's shard above all.
  it("a WeakMap by what a mutation keeps: two mutations in a row share nothing", async () => {
    const a = await app("registry-weak", `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${LIBRARY(HANDS("{ const n = times(ctx.shelfRun, change.newDoc!.body); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", SEEN))}`);
    expect(said(a, /outlives a call/)).toEqual([]);
    const by = () => a.t.run((ctx) => (ctx.db.query("audit" as never).collect() as Array<{ by: string }>).map((x) => x.by));
    const add = (...bodies: string[]) => a.t.run((ctx) => bodies.forEach((body) => void ctx.db.insert("docs" as never, { body } as never)));
    await add("a", "b");
    expect(await by()).toEqual(["shelves n1,n2"]);
    await add("c");
    expect(await by()).toEqual(["shelves n1,n2", "shelves n1"]);
  }, 60_000);
  // (By the `ctx` too: the triggers of a mutation share it in Ember, and do not in Convex.)
  it("a WeakMap of loads by what a mutation keeps, and by the ctx of a trigger", async () => {
    const LOADS = `const loads = new WeakMap<object, Map<string, Promise<{ body: string } | null>>>();
const first = async (ctx: MutationCtx, run: object, k: string) => { let own = loads.get(run); if (!own) { own = new Map(); loads.set(run, own); } let load = own.get(k); if (!load) { load = ctx.db.query("docs").first(); own.set(k, load); } return await load; };`;
    const of = async (name: string, more: string) => said(await app(name, `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${LIBRARY(HANDS(`{ const book = await first(ctx, ctx.shelfRun, "k"); ${more} ctx.shelfRun.set(book?.body ?? "none", 1); ctx.loanRun.count++; }`, LOADS))}`, {}, true), /^(first|trigger docs) stays async because .*keyed by `ctx` and used by trigger docs/).map((f) => f.severity);
    expect(await of("registry-loads", "")).toEqual([]);
    expect(await of("registry-loads-ctx", `const mine = loads.get(ctx); if (mine) ctx.shelfRun.set("mine" + mine.size, 1);`)).toEqual(["manual", "manual"]);
  }, 60_000);
  it("a WeakMap by what did not become a state, or by something else, stays an item", async () => {
    const of = async (name: string, source: string) => said(await app(name, `${HEAD}const triggers = new Triggers<any, any>();\n${NEW}${source}`, {}, true), /^`seen` outlives a call/).map((f) => f.severity);
    const keyed = HANDS("{ const n = times(ctx.shelfRun, change.newDoc!.body); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", SEEN);
    expect(await of("registry-weak-stub", LIBRARY({ ...NO_TESTS, ...keyed, keys: `["shelfRun", "loanRun"] as const` }))).toEqual(["manual"]);
    expect(await of("registry-weak-other", LIBRARY(HANDS("{ const n = times(SHELVES, change.newDoc!.body); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", `const SHELVES: ShelfRun = new Map();\n${SEEN}`)))).toEqual(["manual"]);
    // (By the `ctx` too, which the triggers of a mutation share in Ember, and do not in Convex.)
    expect(await of("registry-weak-ctx", LIBRARY(HANDS("{ const n = times(ctx.shelfRun, change.newDoc!.body) + times(ctx as never, 'x'); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", SEEN)))).toEqual(["manual"]);
    expect(await of("registry-weak-both", LIBRARY(HANDS("{ const n = times(ctx.shelfRun, change.newDoc!.body) + times(SHELVES, 'x'); ctx.shelfRun.set('n' + n, n); ctx.loanRun.count++; }", `const SHELVES: ShelfRun = new Map();\n${SEEN}`)))).toEqual(["manual"]);
  }, 60_000);
});
