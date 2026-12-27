// What a trigger gives `ctx.innerDb` to (docs/design/txn-state.md "`innerDb` writes", src/migrate/inner-db.ts): by itself, in an
// object, and in its `ctx` given whole. Each app that converts runs as it was written, under convex-helpers, and converted; each
// use that is not on the list refuses, and the item names it.
import { describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";
import { converts, DEFS, NEW, refused } from "./migrate-registry-app.ts";
import { check, INDEX, input, lend } from "./migrate-states-app.ts";

const DB = `MutationCtx["db"]`;
const PUT = `async function put(db: ${DB}, by: string) { await db.insert("audit", { by: "s " + by }); }\n`;
/** The trigger of `audit` runs once for what a mutation writes there. If it ran for what the other one writes too, there would be more rows. */
const ONCE = `triggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && change.newDoc.by !== "outer") await ctx.innerDb.insert("audit", { by: "outer" }); });\n`;
/** `call`: what the trigger of `docs` does with an insert. */
const giving = (helpers: string, call: string, more = "") => `${NEW}${helpers}triggers.register("docs", async (ctx, change) => { if (change.operation === "insert") { ${call} } });\n${ONCE}${more}`;
const BODY = "change.newDoc.body";
/** (A name of the app's own stays, and so does a type that nothing has any more.) */
const GONE = /triggers\.register|\.innerDb\b|new Triggers/;
const NOT_NESTED = /export const auditTrigger = trigger\(/;

describe("`ctx.innerDb` given on", () => {
  it.each<[form: string, helpers: string, call: string, has?: RegExp]>([
    ["by itself", PUT, `await put(ctx.innerDb, ${BODY});`, / put\(ctx\.db, /],
    ["with other members of the ctx", `const put = async (by: string, db: ${DB}, _s: MutationCtx["scheduler"]) => { await db.insert("audit", { by: "s " + by }); };\n`, `await put(${BODY}, ctx.innerDb, ctx.scheduler);`],
    ["by a name of it", PUT, `const { innerDb } = ctx; await put(innerDb, ${BODY});`],
    ["by another name", PUT, `const plain = ctx.innerDb; await put(plain, ${BODY});`],
    ["on to a further function", `${PUT}async function twice(db: ${DB}, by: string) { const same = db; await put(same, by + 1); await put(db, by + 2); }\n`, `await twice(ctx.innerDb, ${BODY});`],
    ["to one that calls itself", `async function down(db: ${DB}, n: number): Promise<void> { if (n === 0) return; await db.insert("audit", { by: "s " + n }); await down(db, n - 1); }\n`, "await down(ctx.innerDb, 2);"],
    ["to one that puts it in an object", `const mark = async (c: { db: ${DB}; by: string }) => { await c.db.insert("audit", { by: "s " + c.by }); };\nasync function put(db: ${DB}, by: string) { await mark({ db, by }); }\n`, `await put(ctx.innerDb, ${BODY});`],
    ["in an object, with data beside it", `const mark = async (c: { db: ${DB}; scheduler: MutationCtx["scheduler"]; tray: string; no: number }) => { await c.db.insert("audit", { by: "s " + c.tray + c.no }); };\n`, `const no = 4; await mark({ db: ctx.innerDb, scheduler: ctx.scheduler, tray: ${BODY}, no });`],
    ["in an object, with the change beside it", `const mark = async ({ db, change }: { db: ${DB}; change: any }) => { await db.insert("audit", { by: "s " + change.newDoc.body }); };\n`, "await mark({ db: ctx.innerDb, change });"],
    ["out of an object, on to another function", `${PUT}const mark = async (c: { db: ${DB} }, by: string) => { await put(c.db, by); };\n`, `await mark({ db: ctx.innerDb }, ${BODY});`],
    ["in a constant that two functions are given", `const mark = async (c: Pick<MutationCtx, "db" | "scheduler">, by: string) => { await c.db.insert("audit", { by: "s " + by }); };\nconst read = async (c: { db: ${DB} }) => (await c.db.query("docs").collect()).length;\n`, `const tools = { db: ctx.innerDb, scheduler: ctx.scheduler }; if ((await read(tools)) > 0) await mark(tools, ${BODY});`],
    ["to one that only reads", `const read = async (db: ${DB}) => (await db.query("docs").collect()).length;\n`, `if ((await read(ctx.innerDb)) > 0) await ctx.innerDb.insert("audit", { by: "s " + ${BODY} });`],
  ])("%s", async (_, helpers, call, has) => {
    const { text } = await converts(giving(helpers, call), {}, ["add2"], GONE);
    expect(text).toMatch(NOT_NESTED);
    if (has) expect(text).toMatch(has);
  }, 60_000);

  it("in a loop that registers one trigger for each table", async () => {
    const { text } = await converts(`${NEW}${PUT}const TABLES = ["docs", "audit"] as const;\nfunction tally<T extends (typeof TABLES)[number]>(table: T) { triggers.register(table, async (ctx: any, change: any) => { if (change.operation === "insert") await put(ctx.innerDb, table); }); }\nfor (const table of TABLES) tally(table);\n`);
    expect(text).toContain(`export const auditTrigger = trigger(tally("audit"), { nested: false });`);
    expect(text).toContain(`export const docsTrigger = tally("docs");`);
  }, 60_000);
  it("to a function of another file", async () => {
    await converts(`import { put } from "./puts";\n${giving("", `await put(ctx.innerDb, ${BODY});`)}`, { "puts.ts": `import type { MutationCtx } from "./_generated/server";\nexport ${PUT}` });
  }, 60_000);
  it("to one that a mutation gives its own `ctx.db`: there the triggers run", async () => {
    const { text } = await converts(giving(PUT, `if (${BODY} !== "hand") await put(ctx.innerDb, ${BODY});`, `export const byHand = customMutation(mutation, customCtx(triggers.wrapDB as any))({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await put(ctx.db, "by hand"); await ctx.db.insert("docs", { body: "hand" }); return 1; } } as any);\n`), {}, ["add2", "byHand"]);
    expect(text).toMatch(NOT_NESTED);
  }, 60_000);
  it("to one that writes to tables which are not known, where all goes through it", async () => {
    const { text } = await converts(giving(`async function touch(db: ${DB}, id: any) { await db.patch(id, {}); await db.insert("audit", { by: "s" }); }\n`, "await touch(ctx.innerDb, change.id);"));
    expect(text).toMatch(/export const docsTrigger = trigger\(/);
    expect(text).toMatch(NOT_NESTED);
  }, 60_000);
});

const QUEUED = `async function add(db: ${DB}, by: string) { await db.insert("audit", { by: "s " + by }); }\n`;
const OWN = `{ innerDb: ${DB}; scheduler: MutationCtx["scheduler"] }`;
describe("the `ctx` of a trigger given whole to a helper that reads `innerDb`", () => {
  it.each<[form: string, helpers: string, call?: string]>([
    ["with a type written there", `${QUEUED}async function line(ctx: ${OWN}, by: string) { await add(ctx.innerDb, by); }\n`],
    ["with a type of the app", `${QUEUED}type Own = MutationCtx & { innerDb: ${DB} };\nasync function line(ctx: Own, by: string) { if (await ctx.db.query("docs").first()) await add(ctx.innerDb, by); }\n`],
    ["with an interface that one more function takes, which does not read it", `interface Own { innerDb: ${DB}; db: ${DB} }\nconst count = async (c: Own) => (await c.db.query("docs").collect()).length;\nasync function line(ctx: Own, by: string) { if ((await count(ctx)) > 0) await ctx.innerDb.insert("audit", { by: "s " + by }); }\n`],
    ["as a pattern", `async function line({ innerDb, scheduler: _ }: ${OWN}, by: string) { await innerDb.insert("audit", { by: "s " + by }); }\n`],
    ["that names it", `async function line(ctx: ${OWN}, by: string) { const { innerDb: plain } = ctx; await plain.insert("audit", { by: "s " + by }); }\n`],
    ["on to another", `async function last(ctx: ${OWN}, by: string) { await ctx.innerDb.insert("audit", { by: "s " + by }); }\nasync function line(ctx: ${OWN}, by: string) { await last(ctx, by); }\n`],
  ])("%s", async (_, helpers, call = `await line(ctx, ${BODY});`) => {
    const { text } = await converts(giving(helpers, call), {}, ["add2"], GONE);
    expect(text).toMatch(NOT_NESTED);
    expect(text).toMatch(/function line\((ctx|\{ db: innerDb, scheduler: _ \}): TriggerCtx, by: string\)/);
  }, 60_000);
  it("which other files have", async () => {
    await converts(`import { line } from "./lines";\n${giving("", `await line(ctx, ${BODY});`)}`, { "lines.ts": `import type { MutationCtx } from "./_generated/server";\nexport async function line(ctx: ${OWN}, by: string) { await ctx.innerDb.insert("audit", { by: "s " + by }); }\n` });
  }, 60_000);
  it("and what a builder keeps for its triggers", async () => {
    const of = `type Own = { innerDb: ${DB}; scheduler: MutationCtx["scheduler"]; touched: Set<string> };\nasync function line(ctx: Own, by: string) { if (ctx.touched.has(by)) return; ctx.touched.add(by); await ctx.innerDb.insert("audit", { by: "s " + by }); }\n`;
    await check("inner-whole", { source: lend(input(), `${of}triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) await line(ctx, change.newDoc!.body); });\n${INDEX}`), has: ["ctx: TriggerCtx, by: string", "ctx.txn.get(touchedState)", "ctx.db.insert(\"audit\""] });
  }, 60_000);
});

const item = (r: { manual: string[] }) => r.manual.filter((m) => /^the trigger on docs /.test(m));
describe("a use that is not followed refuses, and is named", () => {
  it.each<[form: string, helpers: string, call: string, named: string]>([
    ["compared", `async function put(db: ${DB}, other: any) { if (db !== other) await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb, null);", "db !== other"],
    ["kept in the module", `let last: any;\nasync function put(db: ${DB}) { last = db; await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "last = db"],
    ["a key", `const seen = new WeakMap<object, number>();\nasync function put(db: ${DB}) { seen.set(db, 1); await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "seen.set(db, 1)"],
    ["a member of something", `const box: any = {};\nasync function put(db: ${DB}) { box.db = db; await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "box.db = db"],
    ["given to a class", `class Desk { constructor(readonly db: any) {} }\nasync function put(db: ${DB}) { const d = new Desk(db); await d.db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "new Desk(db)"],
    ["given to a package", `import { keep } from "guards";\nasync function put(db: ${DB}) { keep(db); await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "keep(db)"],
    ["given back", `const same = (db: ${DB}) => db;\n`, `await same(ctx.innerDb).insert("audit", { by: "s" });`, "(db: MutationCtx"],
    ["one of two", PUT, `await put(${BODY} ? ctx.innerDb : ctx.db, "x");`, `${BODY} ? ctx.innerDb : ctx.db`],
    ["by a `ctx` that is given another value", "", 'ctx = { ...ctx }; await ctx.innerDb.insert("audit", { by: "s" });', "ctx"],
    ["by `call`", PUT, `await put.call(null, ctx.innerDb, ${BODY});`, "put.call("],
    ["put in a list", `async function put([db]: [${DB}]) { await db.insert("audit", { by: "s" }); }\n`, "await put([ctx.innerDb]);", "[ctx.innerDb]"],
    ["asked for a file", `async function put(db: ${DB}, id: any) { if (!(await db.system.get("_storage", id))) await db.insert("audit", { by: "s" }); }\n`, `await put(ctx.innerDb, ${BODY});`, "db.system"],
    ["a parameter with a default", `async function put(by: string, db: ${DB} = null as any) { await db.insert("audit", { by: "s " + by }); }\n`, `await put(${BODY}, ctx.innerDb);`, `put(${BODY}, ctx.innerDb)`],
    ["given another value", `async function put(db: ${DB}, other: ${DB}) { db = other; await db.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb, ctx.innerDb);", "db = other"],
    ["a function of a record", `const all = { put: async (db: ${DB}) => { await db.insert("audit", { by: "s" }); } };\n`, "await all.put(ctx.innerDb);", "all.put(ctx.innerDb)"],
    ["by a method of its own", `async function put(db: ${DB}) { const { insert } = db; await insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "{ insert }"],
    ["beside a function, which has the object as its `this`", `const mark = async (c: { db: ${DB}; then1: () => void }) => { c.then1(); await c.db.insert("audit", { by: "s" }); };\nfunction told(this: any) {}\n`, "await mark({ db: ctx.innerDb, then1: told });", "db: ctx.innerDb"],
    ["beside its ctx", `const mark = async (c: { db: ${DB}; ctx: any }) => { await c.db.insert("audit", { by: "s" }); };\n`, "await mark({ db: ctx.innerDb, ctx });", "db: ctx.innerDb"],
    ["in a constant that is given more", `const mark = async (c: any) => { await c.db.insert("audit", { by: "s" }); };\n`, "const tools: any = { db: ctx.innerDb }; tools.at = 1; await mark(tools);", "tools.at"],
    ["in a constant that is kept", `const kept: any[] = [];\nconst mark = async (c: any) => { await c.db.insert("audit", { by: "s" }); };\n`, "const tools = { db: ctx.innerDb }; kept.push(tools); await mark(tools);", "kept.push(tools)"],
  ])("%s", async (_, helpers, call, named) => {
    const pre = /^import .*\n/.exec(helpers)?.[0] ?? "";
    const r = await refused(pre.includes("guards") ? `import { keep } from "guards";\n${giving(helpers.slice(pre.length), call)}` : giving(helpers, call));
    expect(item(r)).toEqual([expect.stringMatching(/hands `ctx\.innerDb` on where it is not followed/)]);
    expect(item(r)[0]).toContain(named);
    expect(r.text).toMatch(/throw new Error\("the trigger on docs is not migrated yet: it may write through ctx\.innerDb/);
  }, 60_000);

  it.each<[form: string, source: string, table: string]>([
    ["one helper, by a trigger with `innerDb`, by one with `ctx.db`, and by a mutation", giving(PUT, `await put(ctx.innerDb, ${BODY});`, `triggers.register("docs", async (ctx, change) => { if (change.operation === "delete") await put(ctx.db, "gone"); });\nexport const own = mutation({ args: {}, handler: async (ctx) => { await put(ctx.db, "own"); } });\n`), "audit"],
    ["one trigger that writes a table by both", giving(PUT, `await put(ctx.innerDb, ${BODY}); await ctx.db.insert("audit", { by: "outer" });`), "audit"],
    ["a table that is not known, where another trigger writes by `ctx.db`", giving(`async function touch(db: ${DB}, id: any) { await db.patch(id, {}); }\n`, "await touch(ctx.innerDb, change.id);", `triggers.register("docs", async (ctx, change) => { if (change.operation === "delete") await ctx.db.insert("docs", { body: "again" }); });\n`), "docs"],
  ])("some of each: %s", async (_, source, table) => {
    const r = await refused(source);
    expect(item(r)[0]).toMatch(new RegExp(`writes to ${table} through \`ctx\\.innerDb\``));
  }, 60_000);

  const LINE = `async function line(ctx: ${OWN}, by: string) { await ctx.innerDb.insert("audit", { by: "s " + by }); }\n`;
  it.each<[form: string, source: string, named: string]>([
    ["a mutation gives its own", giving(LINE, `await line(ctx, ${BODY});`, `export const own = mutation({ args: {}, handler: async (ctx) => { await line({ ...ctx, innerDb: ctx.db }, "own"); } });\n`), "line({ ...ctx, innerDb: ctx.db }"],
    ["a mutation gives its own, that has none", giving(LINE, `await line(ctx, ${BODY});`, `export const own = mutation({ args: {}, handler: async (ctx) => { await line(ctx as any, "own"); } });\n`), "line(ctx as any"],
    ["it keeps the ctx", giving(`const kept: any[] = [];\n${LINE.replace("await ctx", "kept.push(ctx); await ctx")}`, `await line(ctx, ${BODY});`), "kept.push(ctx)"],
    ["it is one of a record", giving(`${LINE}const all = { line };\n`, `await line(ctx, ${BODY});`, "export const names = () => Object.values(all);\n"), "line"],
    ["its type is said elsewhere", giving(`type Line = (ctx: ${OWN}, by: string) => Promise<void>;\nconst line: Line = async (ctx, by) => { await ctx.innerDb.insert("audit", { by: "s " + by }); };\n`, `await line(ctx, ${BODY});`), "ctx"],
  ])("the ctx whole, where %s", async (_, source, named) => {
    const r = await refused(source);
    expect(item(r)).toEqual([expect.stringMatching(/hands `ctx\.innerDb` on where it is not followed/)]);
    expect(item(r)[0]).toContain(named);
    // (Nothing of the helper is written again.)
    expect(r.text).toContain("ctx.innerDb.insert(");
  }, 60_000);

  it.each<[form: string, helpers: string, call: string, named: string]>([
    ["in an object", `const mark = async (c: { ctx: any }) => { await c.ctx.innerDb.insert("audit", { by: "s" }); };\n`, "await mark({ ctx });", "{ ctx }"],
    ["as a copy", `const mark = async (c: any) => { await c.innerDb.insert("audit", { by: "s" }); };\n`, "await mark({ ...ctx });", "...ctx"],
  ])("the ctx given %s to what reads `innerDb` there", async (_, helpers, call, named) => {
    const r = await refused(giving(helpers, call));
    expect(item(r)).toEqual([expect.stringMatching(/hands `ctx\.innerDb` on where it is not followed/)]);
    expect(item(r)[0]).toContain(named);
  }, 60_000);

  it("the ctx whole, where a test calls the helper with an object of its own: the item names it", async () => {
    const test = `import { line } from "./lines";\nimport { expect, it } from "vitest";\nit("adds a line", async () => { const rows: string[] = []; await line({ innerDb: { insert: async (_: string, r: any) => rows.push(r.by) }, scheduler: {} } as any, "x"); expect(rows).toEqual(["s x"]); });\n`;
    const lines = { "lines.ts": `import type { MutationCtx } from "./_generated/server";\nexport ${LINE}` };
    const source = `${HEAD}import { line } from "./lines";\n${giving("", `await line(ctx, ${BODY});`)}${DEFS}`;
    const { r } = await app("inner-tested", source, { ...lines, "lines.test.ts": test }, true);
    const found = r.findings.filter((f) => f.severity === "manual" && f.message.startsWith("the trigger on docs "));
    expect(found.map((f) => f.message)).toEqual([expect.stringMatching(/hands `ctx\.innerDb` on where it is not followed \(.*lines\.test\.ts/)]);
    expect(r.outputs["lines.ts"] ?? lines["lines.ts"]).toContain("innerDb: MutationCtx");
  }, 60_000);
});

describe("beside what is another item", () => {
  it("a trigger that reads what a builder added, in a form that is not known, has that item alone", async () => {
    const r = await refused(giving(`async function put(db: ${DB}, by: string, _role: string) { await db.insert("audit", { by: "s " + by }); }\n`, `await put(ctx.innerDb, ${BODY}, (ctx as any).role);`));
    expect(item(r)).toEqual([expect.stringMatching(/^the trigger on docs reads ctx\.role/)]);
    expect(r.text).toMatch(/is not migrated yet: it reads ctx\.role, which a function builder added in Convex"/);
  }, 60_000);
  it("so does one whose helper, with the ctx whole, reads it: what is not known stays in the type of the helper", async () => {
    const r = await refused(giving(`${PUT}type Own = { innerDb: ${DB}; bench: { used: number } };\nasync function line(ctx: Own, by: string) { if (ctx.bench.used < 3) await put(ctx.innerDb, by); }\n`, `await line(ctx as any, ${BODY});`));
    expect(item(r)).toEqual([expect.stringMatching(/^the trigger on docs reads ctx\.bench/)]);
    expect(r.text).toContain('function line(ctx: TriggerCtx & Pick<Own, "bench">, by: string) { if (ctx.bench.used < 3) put(ctx.db, by); }');
  }, 60_000);
  it("a helper that a mutation built without `wrapDB` calls: the item about its writes, and none of the trigger", async () => {
    const r = await refused(giving(PUT, `await put(ctx.innerDb, ${BODY});`, `export const job = mutation({ args: {}, handler: async (ctx) => { await put(ctx.db, "job"); } });\n`));
    expect(item(r)).toEqual([]);
    expect(r.manual.filter((m) => /without `wrapDB`|fires no triggers/.test(m))).toHaveLength(1);
    expect(r.manual.join("\n")).toMatch(/\bjob\b|\bput\b/);
  }, 60_000);
});
