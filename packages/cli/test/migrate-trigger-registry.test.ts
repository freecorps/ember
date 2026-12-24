// How an app registers its triggers, and what they hand `ctx.innerDb` to (docs/design/txn-state.md §2 "`innerDb` writes"):
// triggers registered by a loop over a list of tables, and an object with `db: ctx.innerDb` given to a function. Each app
// runs as it was written, under convex-helpers, and converted; what is not in the closed form stays manual.
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";
import { check, INDEX, input, lend } from "./migrate-states-app.ts";

let n = 0;
/** A builder over the triggers, and a function that writes to both tables. */
const DEFS = `\nexport const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));
export const add2 = guarded({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { await ctx.db.insert("docs", { body: "new" }); await ctx.db.insert("audit", { by: "new" }); await ctx.db.patch(id, { body: "changed" }); return 1; } } as any);\n`;
const NEW = "const triggers = new Triggers<any>();\n";
const run = async (source: string, files: Record<string, string> = {}, fns = ["add2"]) => {
  const a = await app(`registry-${++n}`, `${HEAD}${source}${DEFS}`, files);
  const out = await compare(a, fns.map((fn) => ({ fn, kind: "mutation" })));
  expect(holes(out)).toEqual({});
  const manual = a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
  return { a, out, manual, text: a.text };
};
const host = ts.createCompilerHost({});
const read = host.getSourceFile;
const parsed = new Map<string, ts.SourceFile | undefined>();
// (Each app has the same libraries.)
host.getSourceFile = (f, ...x) => {
  if (f.includes("/migrate-app-")) return read(f, ...x);
  if (!parsed.has(f)) parsed.set(f, read(f, ...x));
  return parsed.get(f);
};
/** The errors of Ember's types in the converted files that have triggers. */
const typeErrors = (dir: string, files: readonly string[]): string[] => {
  const program = ts.createProgram(files.map((f) => join(dir, "ember", f)), { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], types: [] }, host);
  return files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, "ember", f))).map((d) => `${f}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
};
/** It converts, has Ember's types, and does in Ember what it does in Convex (`holes`: the rows too). */
const converts = async (source: string, files?: Record<string, string>, fns?: string[]) => {
  const r = await run(source, files, fns);
  expect(r.manual).toEqual([]);
  for (const x of Object.values(r.out)) {
    expect(x.converted).toEqual(x.original);
    expect(x.original[1]).toHaveProperty("value");
  }
  expect(r.text).not.toMatch(/triggers\.register|innerDb|new Triggers/);
  expect(typeErrors(r.a.dir, ["b.ts", "triggers.ts"])).toEqual([]);
  return r;
};

/** What the codemod says of an app that it leaves to do by hand (its triggers refuse every write, so it is not run). */
const refused = async (source: string) => {
  const { r } = await app(`registry-${++n}`, `${HEAD}${source}${DEFS}`, {}, true);
  return { text: r.outputs["b.ts"]!, manual: r.findings.filter((f) => f.severity === "manual").map((f) => f.message) };
};

const TABLES = `const TABLES = ["docs", "audit"] as const;\n`;
/** Notes each insert, once: what it writes itself starts with "s". */
const FN = `async (ctx: any, change: any) => { const by = change.newDoc?.by ?? change.newDoc?.body; if (change.operation === "insert" && !by.startsWith("s")) await ctx.db.insert("audit", { by: "s " + table + " " + by }); }`;
/** The same for `docs` alone. */
const OF_DOCS = `async (ctx: any, change: any) => { if (change.operation === "insert") await ctx.db.insert("audit", { by: "s " + change.newDoc.body }); }`;
const WATCH = `const watch = (table: (typeof TABLES)[number]) => triggers.register(table, ${FN});\n`;
const LOOP = "for (const table of TABLES) watch(table);\n";

describe("triggers that a loop registers", () => {
  it.each<[form: string, source: string]>([
    ["a function that registers", `${TABLES}${WATCH}${LOOP}`],
    ["with a body", `${TABLES}const watch = (table: string) => { triggers.register(table as never, ${FN}); };\n${LOOP}`.replace("table as never", "table")],
    ["with a body that gives it back, and a type", `${TABLES}const watch = (table: (typeof TABLES)[number]): void => { return triggers.register(table, ${FN}); };\n${LOOP}`],
    ["a declared function, after the loop", `${TABLES}for (const t of TABLES) { watch(t); }\nfunction watch(table: (typeof TABLES)[number]): void { triggers.register(table, ${FN}); }\n`],
    ["a list written there", `const watch = (table: "docs" | "audit") => triggers.register(table, ${FN});\nfor (const table of ["docs", "audit"] as const) watch(table);\n`],
    ["a function of the language", `${TABLES}const watch = (table: (typeof TABLES)[number]) => triggers.register(table, ${FN.replace("async (ctx: any, change: any) =>", "async function (ctx: any, change: any)")});\n${LOOP}`],
    ["a list that another loop goes through, and a type of", `${TABLES}type Table = (typeof TABLES)[number];\nconst watch = (table: Table) => triggers.register(table, ${FN});\n${LOOP}export const names: string[] = [];\nfor (const t of TABLES) names.push(t);\n`],
  ])("%s", async (_, source) => {
    const { text, a } = await converts(`${NEW}${source}`);
    expect(text).toMatch(/export const docsTrigger = watch\("docs"\);\nexport const auditTrigger = watch\("audit"\);/);
    expect(text).toContain(`change: any)`);
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);
  it("a list exported from another file", async () => {
    await converts(`import { TABLES } from "./tables";\n${NEW}${WATCH}${LOOP}`, { "tables.ts": `export ${TABLES}` });
  }, 60_000);
  it("in the order they are registered, beside others of the same table", async () => {
    const say = (what: string) => `async (ctx: any, change: any) => { if (change.newDoc?.body === "new") await ctx.db.insert("audit", { by: "s ${what}" }); }`;
    const { text, a } = await converts(`${NEW}const watch = (table: "docs" | "audit") => triggers.register(table, ${say("loop")});\ntriggers.register("docs", ${say("first")});\nfor (const table of ["docs", "audit"] as const) watch(table);\ntriggers.register("docs", ${say("last")});\n`);
    expect(text).toMatch(/docsTrigger = \(ctx[\s\S]*docsTrigger2 = watch\("docs"\)[\s\S]*docsTrigger3 = \(ctx/);
    expect(a.r.outputs["triggers.ts"]).toContain("docs: [docsTrigger, docsTrigger2, docsTrigger3]");
  }, 60_000);
  it("whose writes go through `innerDb`: each table decides", async () => {
    const { text } = await converts(`${NEW}${TABLES}const watch = (table: (typeof TABLES)[number]) => triggers.register(table, async (ctx: any, change: any) => { if (change.operation === "insert") await ctx.innerDb.insert("audit", { by: "s " + table }); });\n${LOOP}`);
    expect(text).toContain(`export const docsTrigger = watch("docs");\nexport const auditTrigger = trigger(watch("audit"), { nested: false });`);
  }, 60_000);
  it("that fill what a builder keeps for them", async () => {
    await check("registry-loop", { source: lend(input(), `const watch = (table: "docs") => triggers.register(table, async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.add(change.newDoc!.body); });\nfor (const table of ["docs"] as const) watch(table);\n${INDEX}`), has: [`export const docsTrigger = watch("docs");`, "ctx.txn.get(touchedState).add("] });
  }, 60_000);
  it("whose `change` has the types of its tables", async () => {
    const { text } = await converts(`const triggers = new Triggers<DataModel>();\n${TABLES}const note = async (c: Pick<MutationCtx, "db" | "scheduler">, by: string) => { await c.db.insert("audit", { by: "s " + by }); };\nconst watch = (table: (typeof TABLES)[number]): void => { triggers.register(table, async (ctx, change) => { if (change.operation === "insert") await note({ db: ctx.innerDb, scheduler: ctx.scheduler }, table); }); };\n${LOOP}`.replace(/^/, 'import type { DataModel } from "./_generated/dataModel";\n'));
    expect(text).toContain(`change: Change<"docs" | "audit">`);
  }, 60_000);
  // (Each reads a field that one of the tables does not have.)
  it.each([
    ["is `any`", "change: any"],
    ["is of documents that are", "change"],
    ["is of documents that are, by its type", "change: Change<any, any, any>"],
  ])("whose `change` %s: it stays `any`", async (_, change) => {
    const { text } = await converts(`import type { Change } from "convex-helpers/server/triggers";\n${NEW}${TABLES}const watch = (table: (typeof TABLES)[number]) => triggers.register(table, async (ctx, ${change}) => { const text = change.newDoc?.body ?? change.newDoc?.by; if (text === "new" && change.operation === "insert") await ctx.db.insert("audit", { by: "s " + table }); });\n${LOOP}`);
    expect(text).toContain("change: any)");
  }, 60_000);
  it.each<[what: string, source: string, has: RegExp]>([
    ["the function of the loop", `${TABLES}${WATCH}${LOOP}`.replace(/\bwatch\b/g, "auditTrigger"), /export const docsTrigger = auditTrigger\("docs"\);\nexport const auditTrigger2 = auditTrigger\("audit"\);/],
    ["something else", `export const docsTrigger = 1;\n${TABLES}${WATCH}${LOOP}`, /export const docsTrigger2 = watch\("docs"\);/],
    ["what a second one would have", `const docsTrigger2 = "x";\nexport const both = [docsTrigger2];\nconst watch = (table: "docs") => triggers.register(table, ${OF_DOCS});\nfor (const table of ["docs", "docs"] as const) watch(table);\n`, /export const docsTrigger = watch\("docs"\);\nexport const docsTrigger3 = watch\("docs"\);/],
    ["something else, of one that no loop registers", `export const docsTrigger = 1;\ntriggers.register("docs", ${OF_DOCS});\n`, /export const docsTrigger2 = \(ctx/],
  ])("the name of a trigger is not the one of %s", async (_, source, has) => {
    expect((await converts(`${NEW}${source}`)).text).toMatch(has);
  }, 60_000);
  it("and that cannot be converted: it refuses once, for all of its tables", async () => {
    const r = await refused(`${NEW}${TABLES}const watch = (table: (typeof TABLES)[number]) => triggers.register(table, async (ctx: any, change: any) => { if (change.operation === "insert" && ctx.role !== "x" && change.newDoc.body === "new") await ctx.db.insert("audit", { by: "s " + table }); });\n${LOOP}`);
    expect(r.manual.filter((m) => m.startsWith("the trigger on "))).toEqual([expect.stringMatching(/^the trigger on docs and audit reads ctx\.role/)]);
    expect(r.text.match(/is not migrated yet: it reads/g)).toHaveLength(1);
  }, 60_000);

  it.each<[form: string, source: string]>([
    ["the loop registers itself", `${TABLES}for (const table of TABLES) triggers.register(table, ${FN});\n`],
    ["by `forEach`", `${TABLES}${WATCH}TABLES.forEach((t) => watch(t));\n`],
    ["the list is changed", `${TABLES}${WATCH}(TABLES as unknown as string[]).pop();\n${LOOP}`],
    ["the list may change", `const TABLES: Array<"docs" | "audit"> = ["docs", "audit"];\n${WATCH}${LOOP}`],
    ["the list has more than texts", `const ONE = "audit";\nconst TABLES = ["docs", ONE] as const;\n${WATCH}${LOOP}`],
    ["the list is made of another", `const FIRST = ["docs"] as const;\nconst TABLES = [...FIRST, "audit"] as const;\n${WATCH}${LOOP}`],
    ["the function is called by more", `${TABLES}${WATCH}${LOOP}watch("docs");\n`],
    ["the function does more", `${TABLES}let count = 0;\nconst watch = (table: (typeof TABLES)[number]) => { count++; triggers.register(table, ${FN}); };\n${LOOP}`],
    ["the function is given more", `${TABLES}const watch = (table: (typeof TABLES)[number], _x: number) => triggers.register(table, ${FN});\nfor (const table of TABLES) watch(table, 1);\n`],
    ["the function gives its parameter another value", `${TABLES}const watch = (table: string) => triggers.register(table as any, async (ctx: any, change: any) => { table = "s"; });\n${LOOP}`],
    ["the loop does more", `${TABLES}${WATCH}for (const table of TABLES) { if (table === "docs") continue; watch(table); }\n`],
    ["the loop is not at the top level", `${TABLES}${WATCH}const start = () => { for (const table of TABLES) watch(table); };\nstart();\n`],
    ["another table is registered", `${TABLES}const watch = (_t: string) => triggers.register("docs", ${FN.replace("table", '"x"')});\n${LOOP}`],
    ["a function that is not written there", `${TABLES}const note = async (ctx: any, change: any) => { void change; };\nconst watch = (table: (typeof TABLES)[number]) => triggers.register(table, note);\n${LOOP}`],
  ])("stays manual: %s", async (_, source) => {
    const r = await refused(`${NEW}${source}`);
    expect(r.manual.join("\n")).toMatch(/not every trigger of its `Triggers` was converted/);
  }, 60_000);
});

const CTX = `{ db: MutationCtx["db"]; scheduler: MutationCtx["scheduler"] }`;
const PICK = `Pick<MutationCtx, "db" | "scheduler">`;
const OBJ = "{ db: ctx.innerDb, scheduler: ctx.scheduler }";
/** Notes an insert into either table through `note`; both have a trigger. */
const noting = (note: string, obj = OBJ, others = "") => `${NEW}${note}\n${others}triggers.register("docs", async (ctx, change) => { if (change.operation === "insert") await note(${obj}, change.newDoc.body); });
triggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && change.newDoc.by !== "outer") await ctx.innerDb.insert("audit", { by: "outer" }); });\n`;

describe("`innerDb` handed on in an object", () => {
  it.each<[form: string, note: string, obj?: string]>([
    ["a member of its parameter", `const note = async (c: ${CTX}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };`],
    ["a pattern", `const note = async ({ db }: ${PICK}, by: string) => { await db.insert("audit", { by: "s " + by }); };`],
    ["a name of it", `async function note(c: ${PICK}, by: string): Promise<void> { const db = c.db; await db.insert("audit", { by: "s " + by }); }`],
    ["taken out of it", `async function note(c: ${PICK}, by: string): Promise<void> { const { db } = c; if (await db.query("docs").first()) await db.insert("audit", { by: "s " + by }); }`],
    ["on to another function", `const put = async (by: string, c: ${PICK}) => { await c.db.insert("audit", { by }); };\nconst note = async (c: ${PICK}, by: string) => { await put("s " + by, c); };`],
    ["to one that calls itself", `const note = async (c: ${PICK}, by: string): Promise<void> => { if (by.length < 5) return await note(c, by + "+"); await c.db.insert("audit", { by: "s " + by }); };`],
    ["alone in it", `const note = async (c: { db: MutationCtx["db"] }, by: string) => { await c.db.insert("audit", { by: "s " + by }); };`, "{ db: ctx.innerDb }"],
  ])("%s", async (_, note, obj) => {
    const { text } = await converts(noting(note, obj));
    expect(text).toMatch(/note\(\{ db: ctx\.db[,\s}]/);
    // (What goes through it to `audit` runs none of its triggers.)
    expect(text).toMatch(/export const auditTrigger = trigger\(/);
  }, 60_000);
  it("to a function that writes to no table with a trigger: no choice to make", async () => {
    const { text } = await converts(`${NEW}const note = async (c: ${PICK}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };\ntriggers.register("docs", async (ctx, change) => { if (change.operation === "insert") await note(${OBJ}, change.newDoc.body); });\n`);
    expect(text).not.toContain("nested: false");
  }, 60_000);
  it("from a trigger that a loop registers", async () => {
    await converts(`${NEW}${TABLES}const note = async (c: ${PICK}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };\nconst watch = (table: (typeof TABLES)[number]) => triggers.register(table, async (ctx: any, change: any) => { if (change.operation === "insert") await note(${OBJ}, table); });\n${LOOP}`);
  }, 60_000);
  it("a function that mutations call too: there the triggers run", async () => {
    await converts(noting(`const note = async (c: ${PICK}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };`, OBJ).replace(`if (change.operation === "insert") await note(`, `if (change.operation === "insert" && change.newDoc.body !== "by hand") await note(`) + `export const byHand = customMutation(mutation, customCtx(triggers.wrapDB as any))({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await note(ctx, "x"); return 1; } } as any);\n`, undefined, ["add2", "byHand"]);
  }, 60_000);

  const NOTE = `const note = async (c: any, by: string) => { await c.db.insert("audit", { by: "s " + by }); };`;
  it.each<[form: string, note: string, obj?: string, others?: string]>([
    ["with a member that is a function", NOTE, `{ db: ctx.innerDb, put() { return this.db; } }`],
    ["with another object in it", NOTE, `{ ...ctx, db: ctx.innerDb }`],
    ["with a member that is not of the `ctx`", NOTE, `{ db: ctx.innerDb, change }`],
    ["held in a constant first", `${NOTE}\nconst keep = <T,>(x: T): T => x;`, `keep(${OBJ})`],
    ["the function asks for a file", `const note = async (c: ${PICK}, by: string) => { const meta = await c.db.system.get("_storage", by as never); await c.db.insert("audit", { by: "s " + (meta ? "file" : "none") }); };`],
    ["the function asks for a job, by a name of it", `const note = async (c: ${PICK}, by: string) => { const { db } = c; await db.insert("audit", { by: "s " + ((await db.system.get("_scheduled_functions", by as never)) ? "job" : "none") }); };`],
    ["the function keeps it", `const kept: any[] = [];\nconst note = async (c: any, by: string) => { kept.push(c); await c.db.insert("audit", { by: "s " + by }); };`],
    ["the function gives the database on", `const put = async (db: any, by: string) => { await db.insert("audit", { by }); };\nconst note = async (c: ${PICK}, by: string) => { await put(c.db, "s " + by); };`],
    ["the function reads it by a name that is not written there", `const K = "db" as string;\nconst note = async (c: any, by: string) => { await c[K].insert("audit", { by: "s " + by }); };`],
    ["a function that is one of two", `const a = async (c: ${PICK}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };\nconst b = async (_: ${PICK}, _by: string) => {};\nconst note = Math.random() < 2 ? a : b;`],
    ["to a function that some call with `ctx.db`: one of each", `const note = async (c: ${PICK}, by: string) => { await c.db.insert("audit", { by: "s " + by }); };`, OBJ, `triggers.register("docs", async (ctx, change) => { if (change.operation === "delete") await note({ db: ctx.db, scheduler: ctx.scheduler }, "gone"); });\n`],
  ])("stays manual: %s", async (_, note, obj, others) => {
    const r = await refused(noting(note, obj, others));
    expect(r.manual.join("\n")).toMatch(/the trigger on docs (hands `ctx\.innerDb` on|writes to audit through `ctx\.innerDb`)/);
  }, 60_000);
});
