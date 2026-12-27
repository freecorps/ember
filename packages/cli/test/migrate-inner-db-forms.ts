// Uses of `ctx.innerDb` that `ember migrate convex` does not follow, one for each condition of src/migrate/inner-db.ts: what is
// declared beside a trigger on `docs`, what the trigger does with an insert, and what of it its item names.
const DB = `MutationCtx["db"]`;
const OWN = `{ innerDb: ${DB}; scheduler: MutationCtx["scheduler"] }`;
const ADD = `await db.insert("audit", { by: "s" });`;
const PUT = `async function put(db: ${DB}) { ${ADD} }\n`;
const LINE = `async function line(ctx: ${OWN}) { await ctx.innerDb.insert("audit", { by: "s" }); }\n`;
const MARK = `const mark = async (c: any) => { await c.db.insert("audit", { by: "s" }); };\n`;
const mark = (body: string, type = `{ db: ${DB}; tray: any }`) => `const mark = async (c: ${type}) => { ${body} await c.db.insert("audit", { by: "s" }); };\n`;
const TOLD = `function told(this: { db: ${DB} }) { void this.db.insert("audit", { by: "s told" }); }\n`;
/** Another function that calls the helper, beside the trigger. */
const own = (body: string) => `export const own = mutation({ args: {}, handler: async (ctx) => { ${body} } });\n`;

export const LOST: Record<string, readonly [helpers: string, call: string, named: string, more?: string]> = {
  // By itself.
  "a function that reads its `arguments`": [`async function put(_db: ${DB}) { await arguments[0].insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "put(ctx.innerDb)"],
  "after a spread": [`async function put(_by: string, db: ${DB}) { ${ADD} }\nconst first = ["a"] as const;\n`, "await put(...first, ctx.innerDb);", "put(...first, ctx.innerDb)"],
  "one of the rest": [`async function put(...all: any[]) { await all[0].insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "put(ctx.innerDb)"],
  "a function that may be none": [PUT, "await put?.(ctx.innerDb);", "put?.(ctx.innerDb)"],
  "read by `?.`": [`async function put(db: ${DB}) { await db?.insert("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "db?.insert"],
  "a member of it that is no read": [`async function put(db: ${DB}) { const add = db.insert; await add("audit", { by: "s" }); }\n`, "await put(ctx.innerDb);", "db.insert"],
  // In an object.
  "in an object that has the member twice": [MARK, `await mark({ db: ctx.innerDb, ["db"]: ctx.db });`, "db: ctx.innerDb"],
  "in an object with a member by a key": [MARK, "await mark({ db: ctx.innerDb, [change.id]: 1 });", "db: ctx.innerDb"],
  "in an object with a method": [MARK, "await mark({ db: ctx.innerDb, tell() {} });", "db: ctx.innerDb"],
  "in a pattern that is assigned to": ["const box: any = {};\n", `({ db: ctx.innerDb } = box); await ctx.innerDb.insert("audit", { by: "s" });`, "db: ctx.innerDb"],
  "in an object whose other member is assigned": [mark('c.tray = "x";'), "await mark({ db: ctx.innerDb, tray: change.newDoc.body });", 'c.tray = "x"'],
  "in an object whose other member is deleted": [mark("delete c.tray;"), "await mark({ db: ctx.innerDb, tray: change.newDoc.body });", "delete c.tray"],
  "in an object, read by `?.`": [mark("").replace("c.db", "c?.db"), "await mark({ db: ctx.innerDb, tray: 1 });", "c?.db"],
  "in an object, with a rest in the pattern": [`const mark = async ({ tray: _, ...c }: any) => { await c.db.insert("audit", { by: "s" }); };\n`, "await mark({ db: ctx.innerDb, tray: 1 });", "...c"],
  "in an object, with a key in the pattern that is not known": [`const KEY: string = "d" + "b";\nconst mark = async ({ [KEY]: c }: any) => { await c.insert("audit", { by: "s" }); };\n`, "await mark({ db: ctx.innerDb });", "[KEY]: c"],
  "in an object, with a default for it": [`const mark = async ({ db = null as any }: any) => { ${ADD} };\n`, "await mark({ db: ctx.innerDb });", "db = null as any"],
  "in an object, under a second name that is kept": [`let last: any;\nconst mark = async (c: any) => { last = c.b; await c.a.insert("audit", { by: "s" }); };\n`, "await mark({ a: ctx.innerDb, b: 1 }); await mark({ a: ctx.db, b: ctx.innerDb });", "last = c.b"],
  "in an object, beside one with an `innerDb` of its own": [mark(""), "const tray = { innerDb: change.newDoc.body as string }; await mark({ db: ctx.innerDb, tray });", "db: ctx.innerDb"],
  // (What is called on the object has it as its `this`.)
  "beside a `Function`": [TOLD + MARK, "const f: Function = told; await mark({ db: ctx.innerDb, f });", "db: ctx.innerDb"],
  "beside a `{}`": [TOLD + MARK, "const f: {} = told; await mark({ db: ctx.innerDb, f });", "db: ctx.innerDb"],
  "beside what has no type": [TOLD + MARK, "const f: any = told; await mark({ db: ctx.innerDb, f });", "db: ctx.innerDb"],
  "beside a function with members": [`interface Told { (): void; at: number }\n${TOLD}${MARK}`, "const f = told as unknown as Told; await mark({ db: ctx.innerDb, f });", "db: ctx.innerDb"],
  "beside a type parameter": [`${TOLD}${MARK}const both = async <F>(db: ${DB}, f: F) => { await mark({ db, f }); };\n`, "await both(ctx.innerDb, told);", "`db`"],
  "beside what is called, whatever its type": [TOLD + mark("(c.tray as any)();"), "const tray: { name: string } = told; await mark({ db: ctx.innerDb, tray });", "(c.tray as any)()"],
  "beside what is called with a text": [TOLD + mark("(c.tray as any)`x`;"), "const tray: { name: string } = told; await mark({ db: ctx.innerDb, tray });", "(c.tray as any)`x`"],
  "in a constant, by a member of it": ["", `const tools = { db: ctx.innerDb, no: 1 }; await tools.db.insert("audit", { by: "s" + tools.no });`, "tools.db"],
  "in a constant, by a pattern of it": ["", `const tools = { db: ctx.innerDb }; const { db } = tools; await db.insert("audit", { by: "s" });`, "{ db } = tools"],
  // On its `ctx`.
  "by a key": ["", `await ctx["innerDb"].insert("audit", { by: "s" });`, `ctx["innerDb"]`],
  "by `?.` of the ctx": ["", `await ctx?.innerDb.insert("audit", { by: "s" });`, "ctx?.innerDb"],
  "by another name of the ctx": ["", `const c = ctx; await c.innerDb.insert("audit", { by: "s" });`, "innerDb"],
  "out of a pattern with a default": ["", `const { innerDb = null as any } = ctx; await innerDb.insert("audit", { by: "s" });`, "innerDb = null as any"],
  "in the rest of the ctx": ["", `const { auth: _, ...c } = ctx; await c.innerDb.insert("audit", { by: "s" });`, "innerDb"],
  "in the rest of the ctx, given to a helper that reads it": [LINE, "const { auth: _, ...c } = ctx; await line(c);", "...c"],
  // The `ctx` whole.
  "a helper that is a trigger too": [`const line = async (ctx: any, _change?: any) => { await ctx.innerDb.insert("audit", { by: "s" }); };\ntriggers.register("audit", async (ctx, change) => { if (change.operation === "delete") await line(ctx); });\ntriggers.register("docs", line);\n`, "await line(ctx);", "ctx: any"],
  "a helper that is given to a function": [`${LINE}const run = (f: (ctx: any) => unknown, x: unknown) => f(x);\n`, "await line(ctx);", "run(line, ctx)", own("await run(line, ctx);")],
  "a helper with overloads": [`async function line(ctx: ${OWN}): Promise<void>;\nasync function line(ctx: ${OWN}, by: string): Promise<void>;\nasync function line(ctx: ${OWN}, by = "s") { await ctx.innerDb.insert("audit", { by }); }\n`, "await line(ctx);", "line(ctx)"],
  "a helper that a type of the app has the ctx of": [`type Line = (ctx: ${OWN}) => Promise<void>;\nconst line: Line = async (ctx: ${OWN}) => { await ctx.innerDb.insert("audit", { by: "s" }); };\n`, "await line(ctx);", "ctx: { innerDb"],
  "a helper that is given it after a spread": [`async function line(_by: string, ctx: ${OWN}) { await ctx.innerDb.insert("audit", { by: "s" }); }\nconst first = ["a"] as const;\n`, `await line("s", ctx); await line(...first, ctx);`, "line(...first, ctx)"],
  "a helper whose own helper is called by a mutation": [`${LINE}async function first(ctx: ${OWN}) { await line(ctx); }\n`, "await first(ctx);", 'line({ ...ctx, innerDb: ctx.db }', own("await line({ ...ctx, innerDb: ctx.db });")],
  "a helper that has it twice": [`async function both(a: ${OWN}, b: ${OWN}) { await a.innerDb.insert("audit", { by: "s" }); await b.innerDb.insert("audit", { by: "s" }); }\n`, "await both(ctx, ctx);", "both(ctx, ctx)"],
  "a helper in a record that is exported": [LINE, "await line(ctx);", "`line`", "export const all = { line };\n"],
  "a type made of that of the ctx": [`async function line<C extends { innerDb: unknown }>(ctx: ${OWN}, _of?: C) { await ctx.innerDb.insert("audit", { by: "s" }); }\n`, "await line<typeof ctx>(ctx);", "typeof ctx"],
  "a type made of that of a helper's ctx": [`async function line(ctx: ${OWN}) { const db: (typeof ctx)["innerDb"] = ctx.innerDb; ${ADD} }\n`, "await line(ctx);", "typeof ctx"],
};
