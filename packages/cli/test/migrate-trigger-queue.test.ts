// A trigger that queues work once for a transaction, and a mutation that goes on after a write that failed (`ember migrate
// convex`, #245): what it marks as queued is on the ctx, by an object of the app's own builder (src/migrate/claims.ts). With the
// types of convex and convex-helpers. The forms without them are in test/migrate-touches.test.ts.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

const FILES = {
  "schema.ts": `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
const row = { shelf: v.id("shelves"), name: v.string(), seen: v.optional(v.number()) };
export default defineSchema({ shelves: defineTable({ isOpen: v.boolean() }), books: defineTable(row), loans: defineTable(row), jobs: defineTable({ shelf: v.id("shelves"), of: v.string() }).index("by_of", ["of"]) });
`,
  "print.ts": `export function print(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let sum = 7;
  for (let i = 0; i < text.length; i += 1) sum = Math.imul(sum ^ text.charCodeAt(i), 16777619);
  return \`\${(sum >>> 0).toString(36)}:\${text.length}\`;
}
`,
  // (Printed too, and no row.)
  "lists.ts": `import type { QueryCtx } from "./_generated/server";
import { print } from "./print";
export async function listOf(ctx: QueryCtx) { const books = await ctx.db.query("books").collect(); const names = new Set(books.map((b) => b.name)); const all = { first: books[0]?.name, n: books.length }; return print({ ...all, names: [...names].sort() }); }
`,
};
/** Each has a `Proxy` of what is on a ctx, and never of a row. */
const PROXIES: Record<string, string> = {
  "reads.ts": `import { query, type QueryCtx } from "./_generated/server";
export function counted(db: QueryCtx["db"]) {
  let reads = 0;
  let inner: object | undefined;
  const wrap = <R extends object>(reader: R): R =>
    new Proxy(reader, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (key === "query") return (...args: unknown[]) => { reads += 1; return (value as (...y: unknown[]) => unknown).apply(target, args); };
        if (key === "system" && typeof value === "object" && value !== null) return (inner ??= wrap(value));
        return typeof value === "function" ? (value as (...y: unknown[]) => unknown).bind(target) : value;
      },
    });
  return { db: wrap(db), count: () => reads };
}
export const readsOf = query({ args: {}, handler: async (ctx) => { const c = counted(ctx.db); await c.db.query("books").collect(); return c.count(); } });
`,
  "writes.ts": `import { mutation, type MutationCtx } from "./_generated/server";
export function watched(ctx: MutationCtx) {
  const seen = { wrote: false, ctx };
  const watch = <T extends object>(target: T, names: readonly string[]) =>
    new Proxy(target, { get(inner, key, receiver) { const value: unknown = Reflect.get(inner, key, receiver); if (typeof value !== "function" || !names.includes(String(key))) return value; return (...args: unknown[]) => { seen.wrote = true; return Reflect.apply(value, inner, args) as unknown; }; } });
  seen.ctx = { ...ctx, db: watch(ctx.db, ["insert"]), scheduler: watch(ctx.scheduler, ["runAfter"]) };
  return seen;
}
export const wrote = mutation({ args: {}, handler: async (ctx) => { const s = watched(ctx); await s.ctx.db.query("books").collect(); return s.wrote; } });
`,
  "strict.ts": `import { mutation, type MutationCtx } from "./_generated/server";
export function strict(db: MutationCtx["db"]): MutationCtx["db"] {
  const patch = async (id: any, value: any) => await db.patch(id, { ...value });
  return new Proxy(db, { get(target, key) { return key === "patch" ? patch : Reflect.get(target, key, target); } });
}
export const all = mutation({ args: {}, handler: async (ctx) => (await strict(ctx.db).query("books").collect()).length });
`,
};
const ENQUEUE = `interface Run { queued: Set<string>; started: boolean }
type Own = MutationCtx & { innerDb: MutationCtx["db"]; run: Run };
interface Job { shelf: Id<"shelves">; of: string }
async function enqueue(db: MutationCtx["db"], scheduler: MutationCtx["scheduler"], job: Job, run: Run) {
  if (run.queued.has(job.of)) return;
  run.queued.add(job.of);
  await db.insert("jobs", job);
  if (run.started) return;
  run.started = true;
  await scheduler.runAfter(0, sort, {});
}
`.replace(/job\.of\)\) return/, "of)) return").replace("add(job.of)", "add(of)").replace("  if (run.queued", "  const { of } = job;\n  if (run.queued");
const QUEUE = `${ENQUEUE}async function queue(ctx: Own, job: Job) { await enqueue(ctx.innerDb, ctx.scheduler, job, ctx.run); }\n`;
const ON_CTX = QUEUE.replace('db: MutationCtx["db"], scheduler: MutationCtx["scheduler"], job: Job, run: Run', "ctx: Own, job: Job").replace(/run\.(queued\.|started)/g, "ctx.run.$1").replace("await db.", "await ctx.innerDb.").replace("await scheduler.", "await ctx.scheduler.").replace("enqueue(ctx.innerDb, ctx.scheduler, job, ctx.run)", "enqueue(ctx, job)");
const WORK = `const work = customMutation(mutation, { args: {}, input: async (ctx) => { const run: Run = { queued: new Set<string>(), started: false }; return { ctx: triggers.wrapDB({ ...ctx, run }), args: {} }; } });\n`;
const EACH = `const LEFT_OUT: Partial<Record<Kept, readonly string[]>> = { books: ["seen"] };
function shown(table: Kept, row: object) { const out = LEFT_OUT[table]; if (!out) return row; const copy: Record<string, unknown> = { ...row }; for (const k of out) delete copy[k]; return copy; }
function follow<T extends Kept>(table: T) {
  triggers.register(table, async (ctx, change) => {
    const row = change.newDoc ?? change.oldDoc;
    if (!row) return;
    if (change.oldDoc && change.newDoc && print(shown(table, change.oldDoc)) === print(shown(table, change.newDoc))) return;
    await queue(ctx, { shelf: row.shelf, of: \`\${table}:\${change.id}\` });
  });
}
for (const table of KEPT) if (table !== "loans") follow(table);
`;
/** `queue` (with `run`, the object on the ctx) and `more` are what the triggers call, `each` registers them, and `after` runs once the failure is caught. */
const shop = ({ queue = QUEUE, each = EACH, more = "", after = "await ctx.db.patch(shelf, { isOpen: true });", work = WORK, run = " & { run: Run }" } = {}) => `import { customMutation } from "convex-helpers/server/customFunctions";
import { type Change, Triggers } from "convex-helpers/server/triggers";
import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { DataModel, Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { print } from "./print";
const KEPT = ["books", "loans"] as const;
type Kept = (typeof KEPT)[number];
const sort = makeFunctionReference<"mutation">("b:sorted");
export const sorted = internalMutation({ args: {}, handler: async () => null });
${queue}${more}const triggers = new Triggers<DataModel, MutationCtx${run}>();
${work}${each}export const add = work({ args: { shelf: v.id("shelves"), names: v.array(v.string()) }, handler: async (ctx, { shelf, names }) => {
  try { await Promise.all(names.map((name) => ctx.db.insert("books", { shelf, name }))); } catch (e) { console.error(e); }
  ${after}
  return null;
} });
`;
let n = 0;
/** What is said of the `Promise.all` of `add`, and whether it converts. */
const add = async (b: string, more: Record<string, string> = {}) => {
  const { r } = await app(`queue-${++n}`, b, { ...FILES, ...more }, true);
  const [why, review] = ["async-handler", "run-all"].map((code) => r.findings.filter((f) => f.code === code && f.file === "b.ts").map((f) => f.message).join("\n"));
  return { why: why!, review: review!, converts: r.outputs["b.ts"]!.includes("runAll(names.map("), all: r.findings };
};

describe("a `Promise.all` of writes whose triggers queue work once, by a mark on the ctx", () => {
  it.each<[string, string, Record<string, string>?]>([
    ["in an app with no `Proxy`", shop()],
    ["in one that has them of its `db`, its `scheduler` and its readers", shop(), PROXIES],
    ["of a helper that is given the ctx", shop({ queue: ON_CTX })],
    ["where the code after the `catch` writes such a row too", shop({ after: 'await ctx.db.insert("books", { shelf, name: "last" });' })],
  ])("converts, for a person to read: %s", async (_, b, more) => {
    const { why, review, converts } = await add(b, more);
    expect(why).toBe("");
    expect(converts).toBe(true);
    expect(review).toMatch(/and with what is done once done by them \(`if \((ctx\.)?run\.queued\.has\(of\)\) return;`, b\.ts:\d+\): a later call that comes to the same mark does nothing here, and in Convex it may have been the one that did it, .* so the result may be another$/);
  }, 60_000);

  it.each<[string, string]>([
    ["asks for the flag", shop({ after: 'if (ctx.run.started) await ctx.db.patch(shelf, { isOpen: true });' })],
    ["asks how many are queued", shop({ after: "if (ctx.run.queued.size) await ctx.db.patch(shelf, { isOpen: true });" })],
    ["asks for one of them", shop({ after: 'if (ctx.run.queued.has("a")) await ctx.db.patch(shelf, { isOpen: true });' })],
    ["does something else by the same flag", shop({ after: "if (!ctx.run.started) { ctx.run.started = true; await ctx.db.patch(shelf, { isOpen: true }); }" })],
    ["marks one with no word of whether it was", shop({ after: 'ctx.run.queued.add("a");' })],
    ["gives the object to a helper that reads it", shop({ more: "const many = (run: Run) => run.queued.size > 1;\n", after: "if (many(ctx.run)) await ctx.db.patch(shelf, { isOpen: true });" })],
    ["gives the object back", shop({ after: "return [...ctx.run.queued];" })],
    ["has the object by another name, from before", shop({ after: "if (kept.started) await ctx.db.patch(shelf, { isOpen: true });" }).replace("  try {", "  const kept = { ...ctx.run };\n  try {")],
  ])("stays async where the code after the `catch` %s", async (_, b) => {
    const { why, converts } = await add(b);
    expect(why).toMatch(/an element marks on the ctx what it does once \(`if \(run\.queued\.has\(of\)\) return;`, b\.ts:\d+\), and .* may read what is on the ctx in another way/);
    expect(converts).toBe(false);
  }, 60_000);

  // What a builder does once the handler has ended: in Convex the ones still running may have marked nothing yet.
  const ended = (body: string, queue = QUEUE, ends = `onSuccess: async () => { ${body} }`) => shop({ queue, work: WORK.replace("args: {} };", `args: {}, ${ends} };`) });
  const LOUD = "await ctx.scheduler.runAfter(0, sort, { started: true });";
  it.each<[string, string]>([
    ["asks for the flag", ended(`if (run.started) ${LOUD}`)],
    ["gives the flag to a job", ended("await ctx.scheduler.runAfter(0, sort, { by: run.started });")],
    ["asks how many are queued", ended(`if (run.queued.size) ${LOUD}`)],
    ["takes the flag out by a pattern", ended(`const { started } = run; if (started) ${LOUD}`)],
    ["has the object by another name", ended(`const mine = run; if (mine.started) ${LOUD}`)],
    ["gives it to a helper that asks", ended(`if (many(run)) ${LOUD}`, `${QUEUE}const many = (all: { queued: Set<string> }) => all.queued.size > 1;\n`)],
    ["gives it to one that is not known", ended("console.log(JSON.stringify(run));")],
    ["copies it", ended(`const mine = { ...run }; await ctx.scheduler.runAfter(0, sort, mine);`)],
    ["reads it by a name that is not seen", ended(`for (const k of ["started"] as const) if (run[k]) ${LOUD}`)],
    ["gets it on the ctx", ended("", QUEUE, `onSuccess: async ({ ctx }: { ctx: MutationCtx & { run: Run } }) => { if (ctx.run.started) ${LOUD} }`)],
    ["is a function of the module's", ended("", `${QUEUE}const finish = (run: Run, ctx: MutationCtx) => async () => { if (run.started) ${LOUD} };\n`, "onSuccess: finish(run, ctx)")],
  ])("stays async where the `onSuccess` of the builder %s", async (_, b) => {
    const { why, converts } = await add(b);
    expect(why).toMatch(/an element marks on the ctx what it does once \(`if \(run\.(queued\.has\(of\)|started)\) return;`, b\.ts:\d+\), and `.*` \(b\.ts:\d+\), in what the `onSuccess` of a builder runs, may read the mark/);
    expect(converts).toBe(false);
  }, 60_000);
  it("stays async where a builder of the app's own asks for the flag after the handler", async () => {
    const own = `const work = <A extends PropertyValidators, R>(of: { args: A; handler: (ctx: Own, args: ObjectType<A>) => Promise<R> }) => mutation({ args: of.args, handler: async (ctx, args) => { const run: Run = { queued: new Set<string>(), started: false }; const out = await of.handler(triggers.wrapDB({ ...ctx, run }) as Own, args as ObjectType<A>); if (run.started) ${LOUD} return out; } });\n`;
    const { why, converts } = await add(shop({ work: own }).replace('import { v } from "convex/values";', 'import { type ObjectType, type PropertyValidators, v } from "convex/values";'));
    expect(why).toMatch(/an element marks on the ctx what it does once .* may read what is on the ctx in another way/);
    expect(converts).toBe(false);
  }, 60_000);
  it.each<[string, string]>([
    ["reads something else", ended('await ctx.scheduler.runAfter(0, sort, { by: "end" });')],
    ["marks it as not done", ended("run.started = false;")],
    ["does the same by the same mark", ended('await enqueue(ctx.db, ctx.scheduler, { shelf: "a" as Id<"shelves">, of: "end" }, run);')],
  ])("converts where the `onSuccess` of the builder %s", async (_, b) => {
    const { why, converts } = await add(b);
    expect(why).toBe("");
    expect(converts).toBe(true);
  }, 60_000);
});

const MOVED = `async function moved(ctx: { scheduler: MutationCtx["scheduler"] }, change: Change<DataModel, "books">) {
  if (!change.newDoc || change.oldDoc?.name === change.newDoc.name) return;
  await ctx.scheduler.runAfter(0, sort, { shelf: change.newDoc.shelf, id: change.id });
}
`;
const jobs = (more: string, call = "await moved(ctx, change);") => shop({ queue: "", run: "", more, work: "const work = customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: triggers.wrapDB(ctx), args: {} }) });\n", each: `triggers.register("books", async (ctx, change) => { ${call} });\n` });
const CALLS = `export const CALLS = new Map<string, typeof moved>([["moved", moved]]);\n`;
const LOGGED = "class Logged { constructor(private readonly own: MutationCtx[\"scheduler\"]) {} n = 0; get scheduler() { this.n++; return this.own; } }\n";
describe("a job that a helper starts, which is given a part of the ctx by its type", () => {
  it.each<[string, string, Record<string, string>?]>([
    ["and has the ctx", jobs(MOVED)],
    ["and has the ctx, in an app that puts a `Proxy` in the place of a scheduler", jobs(MOVED), PROXIES],
    // (By the types nobody gives it another scheduler.)
    ["and has the ctx, of one that is called where it is not seen too", jobs(`${MOVED}${CALLS}`)],
    ["and has the scheduler of the ctx, in an object", jobs(MOVED, "await moved({ scheduler: ctx.scheduler }, change);")],
  ])("is one as any: %s", async (_, b, more) => {
    const { why, converts, all } = await add(b, more);
    expect(why).toBe("");
    expect(converts).toBe(true);
    // (Where the app puts its own is an item, there.)
    if (more) expect(all.filter((f) => f.code === "ctx-wrapper" && f.file === "writes.ts").map((f) => f.message)).toContainEqual(expect.stringContaining("The app puts its own `ctx.scheduler` here"));
  }, 60_000);

  it.each<[string, string]>([
    ["a scheduler of the app's own", jobs(`${MOVED}const OWN = { ran: 0 };\nconst own = { runAfter: async () => { OWN.ran += 1; return "" as never; } } as unknown as MutationCtx["scheduler"];\n`, "await moved({ scheduler: own }, change);")],
    ["an object of a class", jobs(`${MOVED}${LOGGED}`, "await moved(new Logged(ctx.scheduler), change);")],
    ["what has no type", jobs(MOVED, "await moved(ctx, change); await moved((change as any).more, change);")],
    ["a call that is not seen, which gives it one of the app's own", jobs(`${MOVED}${CALLS}const own = { runAfter: async () => "" as never } as unknown as MutationCtx["scheduler"];\nexport const other = (change: Change<DataModel, "books">) => CALLS.get("moved")!({ scheduler: own }, change);\n`)],
    ["a call that is not seen, which gives it what has no type", jobs(`${MOVED}${CALLS}export const other = (it: any, change: Change<DataModel, "books">) => CALLS.get("moved")!(it, change);\n`)],
  ])("is not known where the helper may have %s", async (_, b) => {
    const { why, converts } = await add(b);
    expect(why).toMatch(/what an element changes is not known, by `(ctx\.scheduler\.runAfter|moved\()/);
    expect(converts).toBe(false);
  }, 60_000);
});

// The same triggers with no object on the ctx (one that asks for it is ported by hand), as they were written and converted.
const TOLD = `import type { DataModel } from "./_generated/dataModel";
import { print } from "./print";
const KEPT = ["docs", "notes"] as const;
type Kept = (typeof KEPT)[number];
type Doc<T extends Kept> = DataModel[T]["document"];
interface Rule { field: string; value: string; not?: boolean }
type Part = Rule | { how: "all" | "one"; parts: Part[] };
const isRule = (p: Part): p is Rule => "field" in p;
function fits(part: Part, test: (rule: Rule) => boolean): boolean {
  const judge = (how: "all" | "one", parts: Part[]): boolean => {
    for (const p of parts) {
      const ok = isRule(p) ? test(p) !== Boolean(p.not) : judge(p.how, p.parts);
      if (how === "one" && ok) return true;
      if (how === "all" && !ok) return false;
    }
    return how === "all";
  };
  return judge("all", [part]);
}
function walk(parts: readonly Part[], visit: (rule: Rule) => void) { for (const p of parts) if (isRule(p)) visit(p); else walk(p.parts, visit); }
const partOf = (): Part => ({ how: "one", parts: [{ field: "body", value: "secret", not: true }, { how: "all", parts: [{ field: "at", value: "x" }] }] });
const fieldsOf = (part: Part) => { const out: string[] = []; walk([part], (rule) => { out.push(rule.field); }); return out.join(); };
const LEFT_OUT: Partial<Record<Kept, readonly string[]>> = { docs: ["at"] };
function shown(table: Kept, row: object) { const out = LEFT_OUT[table]; if (!out) return row; const copy: Record<string, unknown> = { ...row }; for (const k of out) delete copy[k]; return copy; }
function countOf<T extends Kept>(table: T, row: Doc<T>): string | null {
  switch (table) {
    case "docs": { const doc = row as unknown as Doc<"docs">; return doc.body === "none" ? null : \`docs:\${doc.body}\`; }
    default: return null;
  }
}
const triggers = new Triggers<DataModel, MutationCtx>();
function follow(table: Kept) {
  triggers.register(table, async (ctx, change) => {
    const row = change.newDoc ?? change.oldDoc;
    if (!row) return;
    if (change.oldDoc && change.newDoc && print(shown(table, change.oldDoc)) === print(shown(table, change.newDoc))) return;
    const counts = new Map<string, number>();
    if (change.oldDoc) { const k = countOf(table, change.oldDoc); if (k) counts.set(k, (counts.get(k) ?? 0) - 1); }
    if (change.newDoc) { const k = countOf(table, change.newDoc); if (k) counts.set(k, (counts.get(k) ?? 0) + 1); }
    for (const [k, x] of counts) await ctx.db.insert("audit", { by: \`\${k}:\${x}\` });
  });
}
for (const table of KEPT) follow(table);
const own = customMutation(mutation, customCtx(triggers.wrapDB));
`;
const TELLS = (all: string, after = "") => `export const add = own({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  let failed = "";
  try { await Promise.all(${all}.map(async (body) => { if (body === "bad") throw new Error("no " + body); await ctx.db.insert("docs", { body }); if (fits(partOf(), (rule) => rule.field === "body" && body === rule.value)) await ctx.db.insert("audit", { by: fieldsOf(partOf()) }); })); } catch (e) { failed = (e as Error).message; }
  ${after}
  return failed;
} });
`;
/** The same with a `Map` of what waits for the end of the mutation, by key: what comes again for a key is merged in it. */
const WAITS = `type Input = { shelf?: string; table: Kept; id: string; scope?: "self" | "full" };
interface Run { queued: Set<string>; started: boolean; waiting?: Map<string, Input> }
type Own = MutationCtx & { innerDb: MutationCtx["db"]; run: Run };
const wider = (a: Input["scope"], b: Input["scope"]) => (a === "full" || b === "full" ? "full" : "self");
function defer(run: Run, input: Input) {
  if (!run.waiting) return false;
  const key = \`\${input.table}:\${input.id}\`;
  const before = run.waiting.get(key);
  if (!before) { run.waiting.set(key, { ...input, scope: input.scope ?? "full" }); return true; }
  run.waiting.set(key, { ...before, shelf: input.shelf ?? before.shelf, scope: wider(before.scope, input.scope) });
  return true;
}
async function enqueue(db: MutationCtx["db"], scheduler: MutationCtx["scheduler"], input: Input, run?: Run) {
  if (run && defer(run, input)) return null;
  const of = \`\${input.table}:\${input.id}\`;
  if (run?.queued.has(of)) return null;
  run?.queued.add(of);
  await db.insert("jobs", { shelf: input.shelf as Id<"shelves">, of });
  if (run?.started) return null;
  if (run) run.started = true;
  await scheduler.runAfter(0, sort, {});
  return null;
}
async function queue(ctx: Own, input: Input) { await enqueue(ctx.innerDb, ctx.scheduler, input, ctx.run); }
`;
const EACH_WAITS = EACH.replace("{ shelf: row.shelf, of: \`${table}:${change.id}\` }", '{ shelf: row.shelf, table, id: change.id, scope: "self" }');
const WORK_WAITS = `const work = customMutation(mutation, { args: {}, input: async (ctx) => { const run: Run = { queued: new Set<string>(), started: false, waiting: new Map() }; return { ctx: triggers.wrapDB({ ...ctx, run }), args: {}, onSuccess: async () => { const items = Array.from(run.waiting?.values() ?? []); for (let i = 0; i < items.length; i += 100) await ctx.scheduler.runAfter(0, sort, { items: items.slice(i, i + 100) }); } }; } });\n`;
const waits = (queue = WAITS, more: Parameters<typeof shop>[0] = {}) => shop({ queue, each: EACH_WAITS, work: WORK_WAITS, ...more });
const AGAIN = `export const again = mutation({ args: { shelf: v.optional(v.string()), table: v.union(v.literal("books"), v.literal("loans")), id: v.string() }, handler: async (ctx, args) => { await enqueue(ctx.db, ctx.scheduler, args); } });\n`;
/** The same through a helper that is given a ctx made there, by triggers that the code after the `catch` runs too. */
const REMAKE = `async function remake(ctx: Pick<MutationCtx, "db" | "scheduler"> & { run?: Run }, shelf: Id<"shelves">, table: Kept, id: string) {
  const at = await ctx.db.get(shelf);
  if (!at?.isOpen) return;
  await enqueue(ctx.db, ctx.scheduler, { shelf, table, id }, ctx.run);
}
`;
const again = (more = REMAKE, call = "await remake({ db: ctx.innerDb, scheduler: ctx.scheduler, run: ctx.run }, row.shelf, table, change.id);") =>
  waits(WAITS, { more, each: EACH_WAITS.replace(/await queue\(ctx, .*\);/, () => call), after: 'await ctx.db.insert("books", { shelf, name: "last" });' });
describe("a `Promise.all` of writes whose triggers merge by a key what waits, in a `Map` on the ctx", () => {
  it.each<[string, string]>([
    ["", waits()],
    [", where something else is given to the same helper", waits() + AGAIN],
    [", where the code after the `catch` writes such a row too", waits(WAITS, { after: 'await ctx.db.insert("books", { shelf, name: "last" });' })],
    [", where the trigger puts what it gives in a ctx of its own", again()],
  ])("converts, for a person to read%s", async (_, b) => {
    const { why, review, converts } = await add(b, PROXIES);
    expect(why).toBe("");
    expect(converts).toBe(true);
    expect(review).toMatch(/and with what is done once done by them \(`if \(run\?\.queued\.has\(of\)\) return null;`, b\.ts:\d+\): a later call .*, and with what is merged by a key merged by them \(`if \(!before\) \{ run\.waiting\.set\(key.*, b\.ts:\d+\): what goes over it later finds all of them here, .* so the result may be another$/);
  }, 60_000);

  it.each<[string, string]>([
    ["does something else for one that is there", waits(WAITS.replace("scope: wider(before.scope, input.scope) });\n  return true;", "scope: wider(before.scope, input.scope) });\n  return false;"))],
    ["keeps the one that is there", waits(WAITS.replace("shelf: input.shelf ?? before.shelf,", "shelf: (LOG.last = before).shelf,").replace("function defer", "const LOG: { last?: Input } = {};\nfunction defer"))],
    ["puts it under another key", waits(WAITS.replace("run.waiting.set(key, { ...before,", "run.waiting.set(input.id, { ...before,"))],
    ["puts it there without asking", waits(WAITS.replace("  if (!before) {", "  run.waiting.set(input.id, input);\n  if (!before) {"))],
    ["takes one out", waits(WAITS.replace("  const before =", "  run.waiting.delete(input.id);\n  const before ="))],
    ["is given a part of the row that may be an object", waits(WAITS.replace("shelf?: string;", "shelf?: unknown;"))],
    ["is given a copy of the row", waits(WAITS, { each: EACH_WAITS.replace('{ shelf: row.shelf, table, id: change.id, scope: "self" }', '{ ...row, table, id: change.id, scope: "self" } as unknown as Input') })],
    ["is given the row", waits(WAITS.replace("id: string; scope", "id: string; of?: object; scope"), { each: EACH_WAITS.replace("table, id: change.id", "table, of: row, id: change.id") })],
  ])("stays async where the helper %s", async (_, b) => {
    const { why, converts } = await add(b, PROXIES);
    expect(why).toMatch(/an element changes/);
    expect(converts).toBe(false);
  }, 60_000);

  it.each<[string, string]>([
    ["asks how many wait", "if (ctx.run.waiting?.size) await ctx.db.patch(shelf, { isOpen: true });"],
    ["asks for one of them", "if (ctx.run.waiting?.get(names[0]!)) await ctx.db.patch(shelf, { isOpen: true });"],
    ["puts one there", 'ctx.run.waiting?.set("a", { table: "books", id: "a" });'],
    ["goes over them", "for (const x of ctx.run.waiting?.values() ?? []) await ctx.db.patch(shelf, { isOpen: x.scope === \"full\" });"],
  ])("stays async where the code after the `catch` %s", async (_, after) => {
    const { why, converts } = await add(waits(WAITS, { after }), PROXIES);
    expect(why).toMatch(/may read what is on the ctx in another way/);
    expect(converts).toBe(false);
  }, 60_000);

  const LOOK = 'type Made = Pick<MutationCtx, "db" | "scheduler"> & { run?: Run; also?: Run };\n';
  const look = (body: string, more = "") => waits(WAITS, { more: `${LOOK}${more}async function look(ctx: Made, shelf: Id<"shelves">) { ${body} }\n`, after: "await look({ db: ctx.db, scheduler: ctx.scheduler, run: ctx.run }, shelf);" });
  const only = (asks: string, more = "") => waits(WAITS, { more: `${more}const look = (made: { run: Run }) => ${asks};\n`, after: `if (look({ run: ctx.run })) await ctx.db.patch(shelf, { isOpen: true });` });
  const open = "await ctx.db.patch(shelf, { isOpen: true });";
  it("converts where the code after the `catch` gives it, in a ctx made there, to one that asks no more of it", async () => {
    const { why, converts } = await add(look(`if (ctx.run) await enqueue(ctx.db, ctx.scheduler, { shelf, table: "books", id: "a" }, ctx.run); ${open}`), PROXIES);
    expect(why).toBe("");
    expect(converts).toBe(true);
  }, 60_000);
  it.each<[string, string]>([
    ["asks how many wait", look(`if (ctx.run?.waiting?.size) ${open}`)],
    ["asks for the flag", look(`if (ctx.run?.started) ${open}`)],
    ["asks by the name in quotes", look(`if (ctx["run"]?.started) ${open}`)],
    ["takes it out by a pattern", look(`const { run } = ctx; if (run?.started) ${open}`)],
    ["has it by another name", look(`const mine = ctx; if (mine.run?.started) ${open}`)],
    ["copies the ctx", look(`const mine = { ...ctx }; if (mine.run?.started) ${open}`)],
    ["gives the ctx to another", look(`if (many(ctx)) ${open}`, "const many = (c: Made) => (c.run?.queued.size ?? 0) > 1;\n")],
    ["keeps the ctx in an object", look(`const kept = { ctx }; if (kept.ctx.run?.started) ${open}`)],
    ["has only that of the ctx, and asks for the flag", only("made.run.started")],
    ["has only that of the ctx, and takes it by another name", only("[made.run].some((r) => r.started)")],
    ["has only that of the ctx, and gives it all on", only("many(made)", "const many = (all: { run: Run }) => all.run.queued.size > 1;\n")],
    ["has it by its pattern", look(`if (run?.started) await db.patch(shelf, { isOpen: true });`).replace("look(ctx: Made", "look({ db, run }: Made")],
    ["has it by a second member", look(`if (ctx.also?.started) ${open}`).replace("run: ctx.run }, shelf)", "run: ctx.run, also: ctx.run }, shelf)")],
    ["has the ctx by all it is given", look(`if (ctx.run?.started) ${open}`).replace("run: ctx.run }, shelf)", "...ctx }, shelf)")],
    ["has it by a name that is set at the call", look(`if (ctx.run?.started) ${open}`).replace("run: ctx.run }, shelf)", '["run" as const]: ctx.run }, shelf)')],
  ])("stays async where one that is given a ctx made there %s", async (_, b) => {
    const { why, converts } = await add(b, PROXIES);
    expect(why).toMatch(/may read what is on the ctx in another way/);
    expect(converts).toBe(false);
  }, 60_000);
});

// What a trigger counts of its two rows, in a `Map` that it makes and gives to a helper, which changes what it takes out of it.
const SUMS = `type Part = { shelf: string; key: string; count: number; sums?: Record<string, number> };
type Of<T extends Kept> = DataModel[T]["document"];
function partOf<T extends Kept>(table: T, row: Of<T>): Part | null {
  switch (table) {
    case "books": { const book = row as unknown as Of<"books">; return book.seen === undefined ? null : { shelf: book.shelf, key: "books", count: 1, sums: { seen: book.seen, names: book.name.length } }; }
    case "loans": { const loan = row as unknown as Of<"loans">; return { shelf: loan.shelf, key: "loans", count: 1 }; }
    default: return null;
  }
}
function add(parts: Map<string, Part>, part: Part, by: 1 | -1) {
  const id = JSON.stringify([part.shelf, part.key]);
  const current = parts.get(id) ?? { shelf: part.shelf, key: part.key, count: 0 };
  current.count += part.count * by;
  if (part.sums) {
    current.sums ??= {};
    for (const [key, value] of Object.entries(part.sums)) {
      current.sums[key] = (current.sums[key] ?? 0) + value * by;
    }
  }
  parts.set(id, current);
}
const isNothing = (part: Part) => part.count === 0 && Object.values(part.sums ?? {}).every((x) => x === 0);
async function write(db: MutationCtx["db"], part: Part, now: number) { await db.insert("jobs", { shelf: part.shelf as Id<"shelves">, of: \`\${part.key}:\${part.count}:\${JSON.stringify(part.sums ?? {})}:\${now > 0}\` }); }
`;
const EACH_SUMS = `function follow<T extends Kept>(table: T) {
  triggers.register(table, async (ctx, change) => {
    const parts = new Map<string, Part>();
    if (change.oldDoc) { const p = partOf(table, change.oldDoc); if (p) add(parts, p, -1); }
    if (change.newDoc) { const p = partOf(table, change.newDoc); if (p) add(parts, p, 1); }
    const now = Date.now();
    for (const part of parts.values()) if (!isNothing(part)) await write(ctx.innerDb, part, now);
  });
}
for (const table of KEPT) if (table !== "loans") follow(table);
`;
const COUNTS = "const work = customMutation(mutation, customCtx(triggers.wrapDB));\n";
const sums = (queue = SUMS, each = EACH_SUMS) => shop({ queue: `const ALL = new Map<string, Part>();\nconst START: Part = { shelf: "", key: "", count: 0 };\nconst NONE: Record<string, number> = {};\nconst mapOf = () => ALL;\n${queue}`, each, run: "", work: COUNTS }).replace("{ customMutation }", "{ customCtx, customMutation }");
describe("a `Promise.all` of writes whose triggers fill a `Map` of their own by a helper", () => {
  it("converts", async () => {
    const { why, converts } = await add(sums());
    expect(why).toBe("");
    expect(converts).toBe(true);
  }, 60_000);
  const ALL = EACH_SUMS.replace("new Map<string, Part>()", "ALL");
  it.each<[string, string, string]>([
    ["the `Map` is a module's, by another name", sums(SUMS, ALL), "what `ALL`"],
    ["the `Map` is a module's, that a function gives", sums(SUMS, EACH_SUMS.replace("new Map<string, Part>()", "mapOf()")), "what `ALL`"],
    ["the `Map` is a module's, given as it is", sums(SUMS, EACH_SUMS.replaceAll("add(parts,", "add(ALL,")), "`add(ALL, p, -1)`"],
    ["one is taken out of a module's and changed", sums(SUMS, EACH_SUMS.replace("    const now", "    const one = ALL.get(change.id); if (one) one.count += 1;\n    const now")), "what `ALL`"],
    ["the `Map` is on the ctx", sums(SUMS, EACH_SUMS.replace("new Map<string, Part>()", "(ctx as unknown as { run: { parts: Map<string, Part> } }).run.parts")), "not known, by `"],
    ["what is not there comes out of a module's", sums(SUMS.replace("parts.get(id) ??", "parts.get(id) ?? ALL.get(id) ??")), "not known, by `current.count` (b.ts:"],
    ["what is not there is a module's", sums(SUMS.replace("{ shelf: part.shelf, key: part.key, count: 0 }", "START")), "not known, by `current.count` (b.ts:"],
    ["a member that is not there is a module's", sums(SUMS.replace("current.sums ??= {};", "current.sums ??= NONE;")), "not known, by `current.sums[key]` (b.ts:"],
    ["the trigger puts a module's under a member of one", sums(SUMS, EACH_SUMS.replace("    const now", "    for (const part of parts.values()) part.sums = NONE;\n    if (change.newDoc) { const p = partOf(table, change.newDoc); if (p) add(parts, p, 1); }\n    const now")), "not known, by `part.sums` (b.ts:"],
    ["the helper puts it in a module's too", sums(SUMS.replace("  parts.set(id, current);", "  parts.set(id, current);\n  ALL.set(id, current);")), "`ALL.set`"],
  ])("stays async where %s", async (_, b, says) => {
    const { why, converts } = await add(b);
    expect(why).toContain(says);
    expect(why).toContain("an element changes");
    expect(converts).toBe(false);
  }, 60_000);

  // Two tables, whose triggers have a `Map` each, and elements that write to one and to the other.
  const BOTH = `export const add = own({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  try { await Promise.all(["a", "bad", "b"].map(async (body) => { if (body === "bad") throw new Error("no"); await (body === "b" ? ctx.db.insert("notes", { body }) : ctx.db.insert("docs", { body })); })); } catch (e) { console.error(e); }
  for (let i = 0; i < 40; i++) await ctx.db.get(id);
  await ctx.db.patch(id, { body: "a", at: 3 });
  return (await ctx.db.query("notes").collect()).at(-1)?.body;
} });
`;
  it("answer and write the same, as they were written and converted", async () => {
    const own = SUMS.slice(SUMS.indexOf("function add("), SUMS.indexOf("async function write("));
    const a = await app(`told-${++n}`, `${HEAD}import type { DataModel } from "./_generated/dataModel";
const KEPT = ["docs", "notes"] as const;
type Kept = (typeof KEPT)[number];
type Part = { shelf: string; key: string; count: number; sums?: Record<string, number> };
type Of<T extends Kept> = DataModel[T]["document"];
function partOf<T extends Kept>(table: T, row: Of<T>): Part | null {
  switch (table) {
    case "docs": { const doc = row as unknown as Of<"docs">; return { shelf: doc.body, key: "docs", count: 1, sums: { at: doc.at ?? 0, size: doc.body.length } }; }
    case "notes": { const note = row as unknown as Of<"notes">; return { shelf: note.body, key: "notes", count: 1 }; }
    default: return null;
  }
}
${own}const triggers = new Triggers<DataModel, MutationCtx>();
function follow(table: Kept) {
  triggers.register(table, async (ctx, change) => {
    const parts = new Map<string, Part>();
    if (change.oldDoc) { const p = partOf(table, change.oldDoc); if (p) add_(parts, p, -1); }
    if (change.newDoc) { const p = partOf(table, change.newDoc); if (p) add_(parts, p, 1); }
    for (const part of parts.values()) if (!isNothing(part)) await ctx.db.insert("audit", { by: JSON.stringify(part) });
  });
}
for (const table of KEPT) follow(table);
const own = customMutation(mutation, customCtx(triggers.wrapDB));
${BOTH}`.replace("function add(", "function add_("), {
      "schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string(), at: v.optional(v.number()) }), notes: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });\n`,
    });
    expect(a.r.findings.filter((f) => f.file === "b.ts" && f.code === "async-handler").map((f) => f.message)).toEqual([]);
    const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
    expect(out.add!.original).toEqual([{ value: "b" }, { value: "b" }]);
    // (Of what is there at the end, `compare` has two tables. The last of the notes is what it answers.)
    const { have, want } = out.add!.wrote!;
    expect(want.audit.map((x) => JSON.parse(x.by).count)).toEqual([1, 1, -1, 1]);
    expect(have).toEqual({ docs: want.docs, audit: want.audit });
    expect(out.add!.converted).toEqual(out.add!.original);
  }, 60_000);
});

describe("such triggers, as they were written and converted", () => {
  it.each<[string, string, unknown]>([
    ["all the writes are made", TELLS('["a", "none", "a"]'), ""],
    // (What a function of Convex leaves running when it ends may write or not: this one reads for as long as they take.)
    ["one fails, and the others stay", TELLS('["a", "bad", "b"]', "for (let i = 0; i < 30; i++) await ctx.db.get(id);"), "no bad"],
    ["one fails, and a row is written after that", TELLS('["a", "bad"]', 'await ctx.db.patch(id, { body: "b" });'), "no bad"],
    ["one fails, and a member that is left out is written after that", TELLS('["bad", "a"]', "await ctx.db.patch(id, { at: 5 });"), "no bad"],
  ])("answer and write the same: %s", async (_, b, value) => {
    const a = await app(`told-${++n}`, `${HEAD}${TOLD}${b}`, {
      "schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string(), at: v.optional(v.number()) }), notes: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });\n`,
      "print.ts": FILES["print.ts"],
      "reads.ts": PROXIES["reads.ts"]!.replace('query("books")', 'query("docs")'),
    });
    expect(a.r.findings.filter((f) => f.file === "b.ts" && f.code === "async-handler").map((f) => f.message)).toEqual([]);
    const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
    expect(out.add!.original).toEqual([{ value }, { value }]);
    expect(holes(out)).toEqual({});
    expect(out.add!.converted).toEqual([{ value }, { value }]);
  }, 60_000);
});

describe("the items of a list that call a helper with a function", () => {
  const each = (test: string) => `type Card = { body: string; parts: Card[] };
const some = (card: Card, test: (c: Card) => boolean): boolean => test(card) || card.parts.some((c) => some(c, test));
const cards: Card[] = [{ body: "a", parts: [{ body: "secret", parts: [] }] }, { body: "b", parts: [] }];
export const add = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  const seen = { n: 0 };
  await Promise.all(cards.map(async (card) => { const doc = await ctx.db.get(id); if (some(card, ${test})) await ctx.db.insert("audit", { by: card.body }); await ctx.db.insert("audit", { by: String(seen.n) }); }));
  return "";
} });
`;
  it("convert, where it changes nothing", async () => {
    const a = await app(`told-${++n}`, `${HEAD}${each("(c) => c.body === doc!.body")}`, {});
    expect(a.r.findings.filter((f) => f.code === "async-handler").map((f) => f.message)).toEqual([]);
    const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
    expect(out.add!.original).toEqual([{ value: "" }, { value: "" }]);
    expect(out.add!.converted).toEqual(out.add!.original);
  }, 60_000);
  it("stay async, where it changes what another reads", async () => {
    const a = await app(`told-${++n}`, `${HEAD}${each("(c) => { seen.n += 1; return c.body === doc!.body; }")}`, {}, true);
    expect(a.r.findings.filter((f) => f.code === "async-handler").map((f) => f.message)).toEqual([expect.stringContaining("of which an item reads or changes what another one changes")]);
  }, 60_000);
});
