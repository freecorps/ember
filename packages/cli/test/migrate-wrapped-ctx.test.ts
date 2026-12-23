// `triggers.wrapDB(ctx)` of convex-helpers gives a new object, `{ ...ctx, db }` (`ember migrate convex`, #240): what is changed
// on it is not changed on `ctx`, nor the other way. In Ember the triggers fire on `ctx.db` itself, so what the codemod writes in
// its place must be a copy wherever something may keep it. Each app runs under the real convex-helpers and converted
// (migrate-app.ts), for nobody and for someone signed in: the same answer and the same rows, or a refusal.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes, REFUSED, type App } from "./migrate-app.ts";

const SIGNED = (c: string) => `if (!(await ${c}.auth.getUserIdentity())) throw new Error("denied");`;
/** Denies who is not signed in, unless the `ctx` was marked. */
const TRUSTED = (c: string) => `if (!(${c} as any).trusted) { ${SIGNED("ctx")} }`;
const PRE = `const triggers = new Triggers<any, any>();
triggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && change.newDoc.by === "lent") await ctx.db.insert("docs", { body: "seen" }); });
const system: any = { getUserIdentity: async () => ({ subject: "system" }) };
const none: any = { get: () => null };
const trust = (c: any): void => { c.trusted = true; };
const lent = async (c: MutationCtx) => { await c.db.insert("audit", { by: "lent" }); };
`;
const handler = (body: string, pre = "") => `${HEAD}${PRE}${pre}
export const lend = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} return "secret"; } });\n`;
const RIGHT = [{ error: "denied" }, { value: "secret" }];

const converted = async (name: string, text: string): Promise<App> => {
  const a = await app(`wrapped-ctx-${name.replace(/\W+/g, "-")}`, text);
  const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
  expect(out.lend!.original, name).toEqual(RIGHT);
  expect(holes(out), a.text).toEqual({});
  expect(out.lend!.converted, a.text).toEqual(RIGHT);
  return a;
};

describe("ember migrate convex: what `triggers.wrapDB(ctx)` gives is an object of its own", () => {
  const MINE = "const mine = triggers.wrapDB(ctx);";
  it.each<[string, string, string?]>([
    ["another `auth` on it", `${MINE} mine.auth = system as any; await lent(mine); ${SIGNED("ctx")}`],
    ["another `auth` on it, by a key", `${MINE} (mine as any)["auth"] = system; await lent(mine); ${SIGNED("ctx")}`],
    ["another `db` on it", `${MINE} await lent(mine); mine.db = none; ${SIGNED("ctx")} if (!(await ctx.db.get(id))) return "none";`],
    ["a member of the app's", `${MINE} (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["`Object.assign`", `${MINE} Object.assign(mine, { trusted: true }); await lent(mine); ${TRUSTED("ctx")}`],
    ["`Object.defineProperty`", `${MINE} Object.defineProperty(mine, "trusted", { value: true }); await lent(mine); ${TRUSTED("ctx")}`],
    ["`Reflect.set`", `${MINE} Reflect.set(mine, "trusted", true); await lent(mine); ${TRUSTED("ctx")}`],
    ["`delete`", `${MINE} await lent(mine); delete (mine as any).auth; ${SIGNED("ctx")}`],
    ["a helper that writes to it", `${MINE} trust(mine); await lent(mine); ${TRUSTED("ctx")}`],
    ["a helper that is given it", `trust(triggers.wrapDB(ctx)); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`],
    ["a helper that gives it", `const mine = firing(ctx); trust(mine); await lent(mine); ${TRUSTED("ctx")}`, `const firing = (c: MutationCtx) => triggers.wrapDB(c);\n`],
    ["a `let`", `let mine; mine = triggers.wrapDB(ctx); (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["with a cast", `const mine: any = (triggers.wrapDB(ctx as any)) as any; mine.trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["one of two", `const mine: any = id ? triggers.wrapDB(ctx) : ctx; mine.trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["in an object", `const box: any = { mine: triggers.wrapDB(ctx) }; box.mine.trusted = true; await lent(box.mine); ${TRUSTED("ctx")}`],
    ["in a list", `for (const c of [triggers.wrapDB(ctx)]) { (c as any).trusted = true; await lent(c); } ${TRUSTED("ctx")}`],
    ["in a callback", `[triggers.wrapDB(ctx)].forEach((c: { trusted?: boolean }) => { c.trusted = true; }); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`],
    ["in a class", `new Desk(triggers.wrapDB(ctx)).open(); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`, "class Desk { c: { trusted?: boolean }; constructor(c: { trusted?: boolean }) { this.c = c; } open(): void { this.c.trusted = true; } }\n"],
    ["taken from an object's member", `const box: any = {}; box.mine = triggers.wrapDB(ctx); trust(box.mine); await lent(box.mine); ${TRUSTED("ctx")}`],
    ["one of another", `const one = triggers.wrapDB(ctx); const two = triggers.wrapDB(ctx); trust(one); await lent(two); ${TRUSTED("two")}`],
    ["of a `ctx` that has another name", `const all = ctx; const mine = triggers.wrapDB(all); trust(mine); await lent(mine); ${TRUSTED("ctx")}`],
    ["`===`", `const mine = triggers.wrapDB(ctx); await lent(mine); if ((mine as any) !== ctx) { ${SIGNED("ctx")} }`],
    ["a key of a set", `const seen = new WeakSet<object>([triggers.wrapDB(ctx)]); await lent(triggers.wrapDB(ctx)); if (!seen.has(ctx)) { ${SIGNED("ctx")} }`],
    ["written where it is made", `(triggers.wrapDB(ctx) as any).auth = system; await lent(triggers.wrapDB(ctx)); ${SIGNED("ctx")}`],
    // What `ctx` gets later is not on it.
    ["a member that `ctx` gets later", `${MINE} (ctx as any).trusted = true; await lent(mine); ${TRUSTED("mine")}`],
    ["a helper that writes to `ctx` later", `${MINE} trust(ctx); await lent(mine); ${TRUSTED("mine")}`],
    ["`Object.assign` on `ctx` later", `${MINE} Object.assign(ctx, { trusted: true }); await lent(mine); ${TRUSTED("mine")}`],
    ["a member that `ctx` loses later", `trust(ctx); ${MINE} delete (ctx as any).trusted; await lent(mine); if ((mine as any).trusted) { ${SIGNED("ctx")} }`],
  ])("%s", async (name, body, pre) => void (await converted(name, handler(body, pre))), 60_000);

  // (What the app put there may wait: the check refuses it, for everyone.)
  it("another `auth` that `ctx` gets later", async () => {
    const a = await app("wrapped-ctx-later-auth", handler(`${MINE} ctx.auth = system as any; await lent(mine); ${SIGNED("mine")}`));
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(RIGHT);
    expect(holes(out), a.text).toEqual({});
  }, 60_000);

  it("a builder whose function changes it refuses", async () => {
    const a = await app("wrapped-ctx-builder", `${HEAD}${PRE}const lending = customMutation(mutation, { args: {}, input: async (ctx) => { ${MINE} (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")} return { ctx: {}, args: {} }; } });
export const lend = lending({ args: { id: v.id("docs") }, handler: async () => "secret" });\n`);
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend).toEqual({ original: RIGHT, converted: [REFUSED, REFUSED] });
  }, 60_000);

  // A trigger gets the `auth` of the `ctx` that was wrapped, as it is when the trigger runs: in Ember always the one of who calls.
  const ASKS = `const asking = new Triggers<any, any>();\nasking.register("audit", async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); });\nconst nobody: any = { getUserIdentity: async () => null };\n`;
  const PUT = `.db.insert("audit", { by: "x" });`;
  it.each<[string, string, boolean, string?]>([
    ["of `ctx`", `await asking.wrapDB(ctx)${PUT}`, true],
    ["of `ctx` in a name", `const mine = asking.wrapDB(ctx); await mine${PUT}`, true],
    ["of `ctx`, in a helper", `await put(ctx);`, true, `const put = async (c: MutationCtx) => { await asking.wrapDB(c)${PUT} };\n`],
    ["of a `ctx` that got another", `ctx.auth = nobody; await asking.wrapDB(ctx)${PUT}`, false],
    ["of a `ctx` that gets another later", `const mine = asking.wrapDB(ctx); ctx.auth = nobody; await mine${PUT}`, false],
    ["of a copy with another, in a helper", `await put({ ...ctx, auth: nobody });`, false, `const put = async (c: MutationCtx) => { await asking.wrapDB(c)${PUT} };\n`],
  ])("a trigger that asks who is calling: %s", async (name, body, converts, pre = "") => {
    const a = await app(`wrapped-ctx-asks-${name.replace(/\W+/g, "-")}`, handler(body, ASKS + pre));
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(converts ? RIGHT : [RIGHT[0], RIGHT[0]]);
    expect(out.lend!.converted, a.text).toEqual(converts ? RIGHT : [REFUSED, REFUSED]);
    expect(a.r.findings.some((f) => f.severity === "manual" && f.code === "trigger" && f.message.includes("asks who is calling"))).toBe(!converts);
  }, 60_000);

  it("a trigger that asks who is calling, of a builder's `ctx` with a member more", async () => {
    await converted("asks-more", `${HEAD}${ASKS}const lending = customMutation(mutation, customCtx((ctx) => asking.wrapDB({ ...ctx, desk: 1 })));
export const lend = lending({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx${PUT} return "secret"; } });\n`);
  }, 60_000);

  it("a builder that is assigned again: its functions refuse, each with an item", async () => {
    const made = (k: number) => `customMutation(mutation, customCtx(async (ctx) => { ${SIGNED("ctx")} return { k: ${k} }; }))`;
    const a = await app("wrapped-ctx-assigned", `${HEAD}let lending = ${made(1)};\nlending = ${made(2)} as any;\nexport const lend = lending({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "x" }); return "secret"; } });\n`);
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(RIGHT);
    expect(out.lend!.converted[0]).toEqual(RIGHT[0]);
    expect(out.lend!.converted[1]).toEqual({ error: expect.stringMatching(/returned a Promise/) });
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message)).toEqual([expect.stringMatching(/^lend was not converted: `lending`, which builds it, is assigned again/)]);
  }, 60_000);

  // Its `db` is new there too, and so are the four that write: in Ember there is one, so each use that could tell is in an item.
  const DB = `const mark = (d: any): void => { d.trusted = true; };\nconst isMarked = (d: any): boolean => !!d.trusted;\n`;
  const UNLESS = (is: string) => `if (!(${is})) { ${SIGNED("ctx")} }`;
  const W = "triggers.wrapDB(ctx)";
  const PUTS = `await ctx.db.insert("docs", { body: "x" });`;
  const others = (a: App) => a.r.findings.filter((f) => f.severity === "manual" && f.code === "trigger-builder" && f.message.includes("is another object than `ctx.db`"));
  it.each<[string, string, string, string?]>([
    ["a member set on it", `const { db }: any = ${W}; db.trusted = true; await db.insert("docs", { body: "x" }); ${UNLESS("(ctx.db as any).trusted")}`, "db.trusted = true"],
    ["a member set on `ctx.db`", `(ctx.db as any).trusted = true; ${PUTS} ${UNLESS(`(${W}.db as any).trusted`)}`, "(ctx.db as any).trusted = true"],
    ["in a helper", `mark(${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["in a helper that gets it in an object", `markOf({ writer: ${W}.db }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "o.writer.trusted = true", "const markOf = (o: any): void => { o.writer.trusted = true; };\n"],
    ["in a helper that takes it out of the `ctx`", `markIn(${W}); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "db.trusted = true", "const markIn = ({ db }: any): void => { db.trusted = true; };\n"],
    ["what a helper answers", `dbOf(ctx).trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "dbOf(ctx).trusted = true", "const dbOf = (c: any): any => triggers.wrapDB(c).db;\n"],
    ["in a class", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "this.d.trusted = true", "class Desk { private d: any; constructor(d: any) { this.d = d; } open(): void { this.d.trusted = true; } }\n"],
    ["in a class, by its parameter", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "this.d.trusted = true", "class Desk { constructor(private readonly d: any) {} open(): void { this.d.trusted = true; } }\n"],
    ["by a getter", `new Desk(${W}).writer.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "new Desk(triggers.wrapDB(ctx)).writer.trusted = true", "class Desk { c: any; constructor(c: any) { this.c = c; } get writer(): any { return this.c.db; } }\n"],
    ["by a computed key", `const c: any = ${W}; for (const k of ["db"]) c[k].trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "c[k].trusted = true"],
    ["`Object.assign`", `Object.assign(${W}.db, { trusted: true }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "Object.assign("],
    ["`Reflect.set`", `Reflect.set(${W}.db, "trusted", true); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "Reflect.set("],
    ["`delete`", `(ctx.db as any).trusted = true; const w: any = ${W}.db; w.trusted = true; delete w.trusted; ${PUTS} if (isMarked(ctx.db)) { ${SIGNED("ctx")} }`, "delete w.trusted"],
    ["a set of them", `${PUTS} ${UNLESS(`new WeakSet([${W}.db]).has(ctx.db as any)`)}`, "[triggers.wrapDB(ctx).db]"],
    ["a map of them", `const by = new Map<any, boolean>(); by.set(${W}.db, true); ${PUTS} ${UNLESS("by.get(ctx.db)")}`, "by.set("],
    ["a list of them", `const all: any[] = []; all.push(${W}.db); ${PUTS} ${UNLESS("all.includes(ctx.db)")}`, "all.push("],
    ["`===`", `${PUTS} ${UNLESS(`(${W}.db as any) === ctx.db`)}`, "=== ctx.db"],
    ["`Object.is`", `${PUTS} ${UNLESS(`Object.is(${W}.db, ctx.db)`)}`, "Object.is("],
    ["`switch`", `${PUTS} let is = false; switch (${W}.db as any) { case ctx.db: is = true; } ${UNLESS("is")}`, "switch ("],
    ["`===` of a method", `const { insert } = ${W}.db; ${PUTS} ${UNLESS("(insert as any) === ctx.db.insert")}`, "=== ctx.db.insert"],
    ["a member set on a method", `(${W}.db.insert as any).trusted = true; ${PUTS} ${UNLESS("(ctx.db.insert as any).trusted")}`, ".trusted = true"],
    ["put in a name by a pattern", `let db: any; ({ db } = ${W} as any); db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "db.trusted = true"],
    ["put in another name by a pattern", `let d: any; ({ db: d } = ${W} as any); d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["put in a member by a pattern", `const box: any = {}; ({ db: box.d } = ${W} as any); box.d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "box.d.trusted = true"],
    ["taken by a computed key", `for (const k of ["db"]) { const { [k]: d }: any = ${W}; d.trusted = true; } ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["`.call`", `mark.call(null, ${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "mark.call("],
    ["`.bind`", `mark.bind(null, ${W}.db)(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "mark.bind("],
    ["a method of another object, called on it", `kit.insert.call(${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "kit.insert.call(", "const kit = { insert(this: any): void { this.trusted = true; } };\n"],
    ["a tag", `tag\`\${${W}.db}\`; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "triggers.wrapDB(ctx).db", "const tag = (_: any, d: any): void => { d.trusted = true; };\n"],
    ["a function that is given to a helper", `into(${W}, (d) => { d.trusted = true; }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "", "const into = (c: any, f: (d: any) => void): void => { f(c.db); };\n"],
    ["a promise of it", `await Promise.resolve(${W}.db).then((d: any) => { d.trusted = true; }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "Promise.resolve("],
    ["a private member", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "this.#d.trusted = true", "class Desk { #d: any; constructor(d: any) { this.#d = d; } open(): void { this.#d.trusted = true; } }\n"],
    ["a class that has the constructor of another", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "", "class Base { d: any; constructor(d: any) { this.d = d; } }\nclass Desk extends Base { open(): void { this.d.trusted = true; } }\n"],
    ["a name of the module", `last = ${W}.db; mark(last); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true", "let last: any;\n"],
    ["a default", `at(ctx); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true", `const at = (c: MutationCtx, d: any = triggers.wrapDB(c).db): void => { d.trusted = true; };\n`],
    ["one of two", `const d: any = id ? ${W}.db : ctx.db; d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["the rest of the `ctx`", `const { auth: _auth, ...rest }: any = ${W}; rest.db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "rest.db.trusted = true"],
    ["of a trigger, `===`", `await ctx.db.insert("audit", { by: "y" }); await ${W}.db.insert("audit", { by: "y" }); ${UNLESS("same.is")}`, "ctx.db === ctx.innerDb", `const same = { is: false };\ntriggers.register("audit", async (ctx: any) => { same.is = ctx.db === ctx.innerDb; });\n`],
  ])("another `db`: %s", async (name, body, says, pre = "") => {
    const a = await app(`wrapped-db-${name.replace(/\W+/g, "-")}`, handler(body, DB + pre));
    expect((await compare(a, [{ fn: "lend", kind: "mutation" }])).lend!.original, name).toEqual(RIGHT);
    expect(others(a).map((f) => f.message), a.text).toEqual([expect.stringContaining(says)]);
  }, 60_000);

  it.each<[string, string, string]>([
    ["taken out of the `ctx`", `const { db }: any = ${W}; db.insert = stamped(db.insert); await db.insert("docs", { body: "x" }); ${PUTS}`, "db.insert = stamped(db.insert)"],
    ["in a name", `const mine: any = ${W}; mine.db.insert = stamped(mine.db.insert); await mine.db.insert("docs", { body: "x" }); ${PUTS}`, "mine.db.insert = stamped(mine.db.insert)"],
  ])("another `insert` on the `db`, %s", async (name, body, says) => {
    const a = await app(`wrapped-db-insert-${name.replace(/\W+/g, "-")}`, handler(`${SIGNED("ctx")} ${body}`, "const stamped = (insert: any) => (table: string, doc: any) => insert(table, { body: `${doc.body}!` });\n"));
    expect((await compare(a, [{ fn: "lend", kind: "mutation" }])).lend!.original).toEqual(RIGHT);
    expect(others(a).map((f) => f.message), a.text).toEqual([expect.stringContaining(says)]);
  }, 60_000);

  it.each<[string, string, string?]>([
    ["out of the `ctx`", `const { db } = ${W}; await db.insert("audit", { by: "lent" });`],
    ["called where it is made", `await ${W}.db.insert("audit", { by: "lent" });`],
    ["in a name", `const { db } = ${W}; const writer = db; await writer.insert("audit", { by: "lent" }); await writer.patch(id, { body: "y" });`],
    ["a method in a name", `const { insert } = ${W}.db; await insert("audit", { by: "lent" });`],
    ["in a helper", `await put(${W}.db);`, `const put = async (db: MutationCtx["db"]) => { await db.insert("audit", { by: "lent" }); };\n`],
    ["in an object", `await put({ db: ${W}.db, by: "lent" });`, `const put = async ({ db, by }: { db: MutationCtx["db"]; by: string }) => { await db.insert("audit", { by }); };\n`],
    ["in a class", `new Desk(${W}.db).open(); await ${W}.db.insert("audit", { by: "lent" });`, `class Desk { d: MutationCtx["db"]; constructor(d: MutationCtx["db"]) { this.d = d; } open(): void { void this.d.normalizeId("docs", "a"); } }\n`],
    ["asked for", `const { db } = ${W}; if (db && typeof db === "object" && db !== undefined) await db.insert("audit", { by: "lent" });`],
    ["beside a \`db\` of something else", `await ${W}.db.insert("audit", { by: "lent" }); CONFIG.db.host = "b"; if (CONFIG.db === (CONFIG.db as any)) await ctx.db.get(id);`, `const CONFIG = { db: { host: "a" } };\n`],
  ])("plain use of its `db` has no item: %s", async (name, body, pre = "") => {
    const a = await converted(`db-plain-${name}`, handler(`${SIGNED("ctx")} ${body}`, pre));
    expect(others(a)).toEqual([]);
  }, 60_000);

  // (That a bound method is awaited is another matter: such a function refuses.)
  it("a method bound to the `db` it is of has no item", async () => {
    const a = await app("wrapped-db-bound", handler(`${SIGNED("ctx")} const { db } = ${W}; const put = db.insert.bind(db); await put("audit", { by: "lent" }); await db.insert.call(db, "audit", { by: "again" });`), {}, true);
    expect(others(a)).toEqual([]);
  }, 60_000);

  // `cache.db = …` is no write to a `ctx`: the triggers that ask who is calling convert. One that may be is named in their item.
  it("a member `db` of something else", async () => {
    const put = `await asking.wrapDB(ctx)${PUT}`;
    await converted("db-of-a-cache", handler(put, `${ASKS}const cache: any = {};\ncache.db = "x";\n`));
    const a = await app("wrapped-ctx-db-of-any", handler(put, `${ASKS}const cache = new Map<string, any>([["a", {}]]);\ncache.get("a").db = "x";\n`), {}, true);
    expect(a.r.findings.filter((f) => f.code === "trigger").map((f) => f.message)).toEqual([expect.stringContaining('`cache.get("a").db = "x"`, b.ts:')]);
  }, 60_000);
});
