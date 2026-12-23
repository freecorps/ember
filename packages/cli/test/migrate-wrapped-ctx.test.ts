// `triggers.wrapDB(ctx)` of convex-helpers gives a new object, `{ ...ctx, db }` (`ember migrate convex`, #240): what is changed
// on it is not changed on `ctx`, nor the other way. In Ember the triggers fire on `ctx.db` itself, so what the codemod writes in
// its place must be a copy wherever something may keep it. Each app runs under the real convex-helpers and converted
// (migrate-app.ts), for nobody and for someone signed in: the same answer and the same rows, or a refusal.
import ts from "typescript";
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
    ["in a helper that gets it in an object", `markOf({ writer: ${W}.db }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "writer: triggers.wrapDB(ctx).db", "const markOf = (o: any): void => { o.writer.trusted = true; };\n"],
    ["in a helper that takes it out of the `ctx`", `markIn(${W}); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "db.trusted = true", "const markIn = ({ db }: any): void => { db.trusted = true; };\n"],
    ["what a helper answers", `dbOf(ctx).trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "=> triggers.wrapDB(c).db", "const dbOf = (c: any): any => triggers.wrapDB(c).db;\n"],
    ["in a class", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "new Desk(triggers.wrapDB(ctx).db)", "class Desk { private d: any; constructor(d: any) { this.d = d; } open(): void { this.d.trusted = true; } }\n"],
    ["in a class, by its parameter", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "new Desk(triggers.wrapDB(ctx).db)", "class Desk { constructor(private readonly d: any) {} open(): void { this.d.trusted = true; } }\n"],
    ["by a getter", `new Desk(${W}).writer.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "return this.c.db;", "class Desk { c: any; constructor(c: any) { this.c = c; } get writer(): any { return this.c.db; } }\n"],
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
    ["what `??=` gives", `let d: any = ${W}.db; const e = (d ??= null); e.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "e.trusted = true"],
    ["what `||=` of a member gives", `const c: any = ${W}; mark((c.db ||= null)); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["what is thrown", `try { throw ${W}.db; } catch (d: any) { d.trusted = true; } ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "throw triggers.wrapDB(ctx).db"],
    ["a class member's first value", `new (class { d: any = ${W}.db; open(): void { this.d.trusted = true; } })().open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d: any = triggers.wrapDB(ctx).db"],
    ["a helper in a constant that is another later", `let on = (d: any): void => void d.get; if (id) on = mark; on(${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "on(triggers.wrapDB(ctx).db)"],
    ["a helper that reads its `arguments`", `all(${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "all(triggers.wrapDB(ctx).db)", "function all(_d: any): void { arguments[0].trusted = true; }\n"],
    ["`===` of a method", `const { insert } = ${W}.db; ${PUTS} ${UNLESS("(insert as any) === ctx.db.insert")}`, "=== ctx.db.insert"],
    ["a member set on a method", `(${W}.db.insert as any).trusted = true; ${PUTS} ${UNLESS("(ctx.db.insert as any).trusted")}`, ".trusted = true"],
    ["put in a name by a pattern", `let db: any; ({ db } = ${W} as any); db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "`db` (b.ts:"],
    ["put in another name by a pattern", `let d: any; ({ db: d } = ${W} as any); d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "db: d"],
    ["put in a member by a pattern", `const box: any = {}; ({ db: box.d } = ${W} as any); box.d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "db: box.d"],
    ["taken by a computed key", `for (const k of ["db"]) { const { [k]: d }: any = ${W}; d.trusted = true; } ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["`.call`", `mark.call(null, ${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "mark.call("],
    ["`.bind`", `mark.bind(null, ${W}.db)(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "mark.bind("],
    ["a method of another object, called on it", `kit.insert.call(${W}.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "kit.insert.call(", "const kit = { insert(this: any): void { this.trusted = true; } };\n"],
    ["a tag", `tag\`\${${W}.db}\`; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "triggers.wrapDB(ctx).db", "const tag = (_: any, d: any): void => { d.trusted = true; };\n"],
    ["a function that is given to a helper", `into(${W}, (d) => { d.trusted = true; }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "", "const into = (c: any, f: (d: any) => void): void => { f(c.db); };\n"],
    ["a promise of it", `await Promise.resolve(${W}.db).then((d: any) => { d.trusted = true; }); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "Promise.resolve("],
    ["a private member", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "new Desk(triggers.wrapDB(ctx).db)", "class Desk { #d: any; constructor(d: any) { this.#d = d; } open(): void { this.#d.trusted = true; } }\n"],
    ["a class that has the constructor of another", `new Desk(${W}.db).open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "", "class Base { d: any; constructor(d: any) { this.d = d; } }\nclass Desk extends Base { open(): void { this.d.trusted = true; } }\n"],
    ["a name of the module", `last = ${W}.db; mark(last); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "last = triggers.wrapDB(ctx).db", "let last: any;\n"],
    ["a default", `at(ctx); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true", `const at = (c: MutationCtx, d: any = triggers.wrapDB(c).db): void => { d.trusted = true; };\n`],
    ["one of two", `const d: any = id ? ${W}.db : ctx.db; d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["the rest of the `ctx`", `const { auth: _auth, ...rest }: any = ${W}; rest.db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "rest.db.trusted = true"],
    ["an object that starts without one", `const held = { db: null as any }; held.db = ${W}.db; held.db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "held.db.trusted = true"],
    ["an object that starts with `undefined`", `const held: any = { db: undefined }; held.db = ${W}.db; mark(held.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "held.db = triggers.wrapDB(ctx).db"],
    ["an object that is given all of the `ctx`", `const held = { db: null as any }; Object.assign(held, ${W}); held.db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "held.db.trusted = true"],
    ["an object that starts with data, and is given all of the `ctx`", `const held: any = { db: { host: "a" } }; Object.assign(held, ${W}); mark(held.db); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "d.trusted = true"],
    ["an object that takes it in a method", `const held = { db: null as any, take(d: any) { this.db = d; } }; held.take(${W}.db); held.db.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "held.take("],
    ["a setter", `new Desk().writer = ${W}.db; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "new Desk().writer = ", "class Desk { set writer(d: any) { d.trusted = true; } }\n"],
    ["a setter that keeps it", `const desk = new Desk(); desk.writer = ${W}.db; desk.open(); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "desk.writer = ", "class Desk { #d: any; set writer(d: any) { this.#d = d; } open(): void { this.#d.trusted = true; } }\n"],
    ["a setter of an object", `const desk = { set writer(d: any) { d.trusted = true; } }; desk.writer = ${W}.db; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "desk.writer = "],
    ["a setter with the name `db`", `Object.assign(new Desk(), ${W}); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "set db(d: any)", "class Desk { set db(d: any) { d.trusted = true; } }\n"],
    ["a setter that is defined", `const desk: any = {}; Object.defineProperty(desk, "db", { set: (d: any) => { d.trusted = true; } }); Object.assign(desk, ${W}); ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, `Object.defineProperty(desk, "db"`],
    ["a key in a constant", `const c: any = ${W}; c[KEY].trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "c[KEY].trusted = true", `const KEY = "db";\n`],
    ["`Reflect.get`", `Reflect.get(${W}, "db").trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, `Reflect.get(triggers.wrapDB(ctx), "db").trusted = true`],
    ["`valueOf`", `const d: any = (${W}.db as any).valueOf(); d.trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, ".valueOf()"],
    ["a copy of it", `const d: any = { ...${W}.db }; d.insert.trusted = true; ${PUTS} ${UNLESS("(ctx.db.insert as any).trusted")}`, "...triggers.wrapDB(ctx).db"],
    ["a helper of convex-helpers that answers it", `(nullThrows(${W}.db) as any).trusted = true; ${PUTS} ${UNLESS("isMarked(ctx.db)")}`, "nullThrows(", `import { nullThrows } from "convex-helpers";\n`],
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
    ["asked for", `const { db } = ${W}; if (db && typeof db === "object" && db !== undefined) await db.insert("audit", { by: "lent" });`],
    ["beside a \`db\` of something else", `await ${W}.db.insert("audit", { by: "lent" }); CONFIG.db.host = "b"; if (CONFIG.db === (CONFIG.db as any)) await ctx.db.get(id);`, `const CONFIG = { db: { host: "a" } };\n`],
  ])("plain use of its `db` has no item: %s", async (name, body, pre = "") => {
    const a = await converted(`db-plain-${name}`, handler(`${SIGNED("ctx")} ${body}`, pre));
    expect(others(a)).toEqual([]);
  }, 60_000);

  // Not followed there, so it has the item, and converts as well.
  it.each<[string, string, string, string]>([
    ["in an object", `await put({ db: ${W}.db, by: "lent" });`, `const put = async ({ db, by }: { db: MutationCtx["db"]; by: string }) => { await db.insert("audit", { by }); };\n`, "db: triggers.wrapDB(ctx).db"],
    ["in a class", `new Desk(${W}.db).open(); await ${W}.db.insert("audit", { by: "lent" });`, `class Desk { d: MutationCtx["db"]; constructor(d: MutationCtx["db"]) { this.d = d; } open(): void { void this.d.normalizeId("docs", "a"); } }\n`, "new Desk("],
  ])("a `db` put %s converts, with an item", async (name, body, pre, says) => {
    const a = await converted(`db-put-${name}`, handler(`${SIGNED("ctx")} ${body}`, pre));
    expect(others(a).map((f) => f.message)).toEqual([expect.stringContaining(says)]);
  }, 60_000);

  // What is wrapped takes the place of the call: with a member after it, and at the start of a statement, it is still all of it.
  const GIVEN: Record<string, string> = { name: "ctx", as: "ctx as MutationCtx", any: "ctx as any", satisfies: "ctx satisfies MutationCtx", angle: "<MutationCtx>ctx", bang: "ctx!", parens: "(ctx as any)", nullish: "none0 ?? ctx", or: "none0 || ctx", ternary: "id ? ctx : none0!", member: "box.ctx", key: `box["ctx"]`, optional: "box?.ctx", called: "same(ctx)", literal: "{ ...ctx }", literalAs: "{ ...ctx } as any" };
  const SITES: Record<string, (w: string, by: string) => string> = {
    member: (w, by) => `await ${w}.db.insert("audit", { by: "${by}" });`,
    bang: (w, by) => `await ${w}!.db.insert("audit", { by: "${by}" });`,
    key: (w, by) => `await ${w}["db"].insert("audit", { by: "${by}" });`,
    optional: (w, by) => `await ${w}?.db.insert("audit", { by: "${by}" });`,
    cast: (w, by) => `await (${w} as MutationCtx).db.insert("audit", { by: "${by}" });`,
    awaited: (w, by) => `await (await ${w}).db.insert("audit", { by: "${by}" });`,
    taken: (w, by) => `{ const { db } = ${w}; await db.insert("audit", { by: "${by}" }); }`,
    named: (w, by) => `{ const mine = ${w}; await mine.db.insert("audit", { by: "${by}" }); }`,
    copied: (w, by) => `{ const mine = { ...${w}, n: 1 }; await mine.db.insert("audit", { by: "${by}" }); }`,
    given: (w, by) => `await put(${w}, "${by}");`,
    answered: (w, by) => `await put((() => ${w})(), "${by}");`,
    chosen: (w, by) => `await (id ? ${w} : ctx).db.insert("audit", { by: "${by}" });`,
  };
  /** What the `.db` of each write to `audit` is read from, by what the write says. */
  const readFrom = (text: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const plain = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) ? plain(e.expression) : e);
    const visit = (n: ts.Node): void => {
      const by = /^\("audit", \{ by: "(\w+)" \}\)$/.exec(ts.isCallExpression(n) ? n.getText().slice(n.expression.getEnd() - n.getStart()) : "")?.[1];
      const db = by && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined;
      if (by && by !== "lent" && db && (ts.isPropertyAccessExpression(db) || ts.isElementAccessExpression(db))) out[by] = plain(db.expression).getText();
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile("b.ts", text, ts.ScriptTarget.ESNext, true));
    return out;
  };
  const WHOLE = { name: "ctx", as: "ctx", any: "ctx", satisfies: "ctx", angle: "ctx", bang: "ctx", parens: "ctx", nullish: "none0 ?? ctx", or: "none0 || ctx", ternary: "id ? ctx : none0!", member: "box.ctx", key: `box["ctx"]`, optional: "box?.ctx", called: "same(ctx)", literal: "{ ...ctx }", literalAs: "{ ...ctx }" };
  /** The statements of the exported functions, each as it is written, without its `;`. */
  const statements = (text: string): string[] => {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isStatement(n) && !ts.isBlock(n) && !ts.isEmptyStatement(n)) out.push(n.getText().replace(/;/g, "").replace(/\s+/g, " ").trim());
      ts.forEachChild(n, visit);
    };
    for (const s of ts.createSourceFile("b.ts", text, ts.ScriptTarget.ESNext, true).statements) if (ts.isVariableStatement(s) && s.modifiers) ts.forEachChild(s, visit);
    return out;
  };
  /** The same code with a line for each statement, and no `;` at its end. */
  const noSemicolons = (code: string) => code.replace(/; /g, "\n").replace(/;$/gm, "");
  it.each(Object.keys(SITES).flatMap((site) => [[site, ""], [site, "no semicolons"]]))("whatever is wrapped is all of what is there: %s %s", async (site, style) => {
    const pre = `const none0 = undefined as MutationCtx | undefined;\nconst same = (c: MutationCtx) => c;\nconst put = async (c: MutationCtx, by: string) => { await c.db.insert("audit", { by }); };\n`;
    const fns = Object.entries(GIVEN).map(([k, x]) => `export const ${k}0 = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const box = { ctx };\nawait ctx.db.get(id);\n${SITES[site]!(`triggers.wrapDB(${x})`, k)}\nreturn "secret"; } });\n`);
    const source = (to: (code: string) => string) => `${HEAD}${PRE}${pre}${fns.map(to).join("")}`;
    const a = await app(`wrapped-given-${site}${style && "-open"}`, source(style ? noSemicolons : (x) => x));
    if (style) expect(statements(a.text)).toEqual(statements((await app(`wrapped-given-${site}-closed`, source((x) => x), {}, true)).r.outputs["b.ts"]!));
    expect(ts.transpileModule(a.text, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext } }).diagnostics).toEqual([]);
    if (["member", "bang", "optional", "cast"].includes(site)) expect(readFrom(a.text)).toEqual(WHOLE);
    const out = await compare(a, Object.keys(GIVEN).map((k) => ({ fn: `${k}0`, kind: "mutation" as const })));
    // (A `ctx` that the codemod does not see as one leaves the function asynchronous: Ember refuses it.)
    const stays = Object.keys(out).filter((k) => out[k]!.converted.every((x) => "error" in x && /returned a Promise/.test(x.error)));
    expect(Object.values(out).map((x) => x.original)).toEqual(Object.keys(GIVEN).map(() => [RIGHT[1], RIGHT[1]]));
    expect(holes(Object.fromEntries(Object.entries(out).filter(([k]) => !stays.includes(k)))), a.text).toEqual({});
    expect(Object.keys(GIVEN).filter((k) => !stays.includes(`${k}0`))).toEqual(["given", "answered"].includes(site) ? Object.keys(GIVEN) : ["key", "awaited", "copied", "chosen"].includes(site) ? [] : ["name", "as", "any", "satisfies", "angle", "bang", "parens"]);
  }, 60_000);
  it("whatever is wrapped is all of what is there: `?.` ends with it", async () => {
    const a = await app("wrapped-given-nothing", handler(`const box = undefined as { ctx: any } | undefined; await triggers.wrapDB(box?.ctx).db.insert("audit", { by: "lent" });`), {}, true);
    expect(a.r.outputs["b.ts"]).toContain("(box?.ctx).db.insert(");
  }, 60_000);

  // (Such a function refuses for another reason: a bound method that is awaited, a helper of convex-helpers.)
  it.each<[string, string, string?]>([
    ["a method bound to the `db` it is of", `const { db } = ${W}; const put = db.insert.bind(db); await put("audit", { by: "lent" }); await db.insert.call(db, "audit", { by: "again" });`],
    ["a helper that only reads through it", `if (!(await validate(v.id("docs"), id, { db: ${W}.db }))) throw new Error("missing"); await getAll(${W}.db, [id]);`, `import { validate } from "convex-helpers/validators";\nimport { getAll } from "convex-helpers/server/relationships";\n`],
    ["a setting with that name", `await ${W}.db.insert("audit", { by: CONFIG.db.host });`, `const CONFIG = { db: { host: "a" } };\n`],
  ])("%s has no item", async (name, body, pre = "") => {
    const a = await app(`wrapped-db-none-${name.replace(/\W+/g, "-")}`, handler(`${SIGNED("ctx")} ${body}`, pre), {}, true);
    expect(others(a)).toEqual([]);
  }, 60_000);

  // (Its first argument is the `ctx` that the app's rules get.)
  it("a `db` in the `ctx` of the rules has the item", async () => {
    const pre = `import { wrapDatabaseReader } from "convex-helpers/server/rowLevelSecurity";\nconst rules = { docs: { read: async (c: any) => { c.db.trusted = true; return true; } } };\n`;
    const a = await app("wrapped-db-rules", handler(`const reader = wrapDatabaseReader({ db: ${W}.db } as any, ctx.db, rules as any); await reader.get(id);`, pre), {}, true);
    expect(others(a).map((f) => f.message)).toEqual([expect.stringContaining("db: triggers.wrapDB(ctx).db")]);
    const b = await app("wrapped-db-rules-second", handler(`const reader = wrapDatabaseReader(ctx as any, ${W}.db, {} as any); await reader.get(id);`, pre.split("\n")[0] + "\n"), {}, true);
    expect(others(b)).toEqual([]);
  }, 60_000);

  it.each<[string, string, string?]>([
    ["out of the registry", `const { wrapDB } = triggers; const { db }: any = wrapDB(ctx); db.trusted = true;`],
    ["of a registry that a helper is given", `const { db }: any = wrap(triggers, ctx); db.trusted = true;`, `const wrap = (t: any, c: any) => t.wrapDB(c);\n`],
  ])("`wrapDB` %s has the item too", async (name, body, pre = "") => {
    const a = await app(`wrapped-db-by-${name.replace(/\W+/g, "-")}`, handler(body, pre), {}, true);
    expect(others(a).map((f) => f.message)).toEqual([expect.stringContaining("db.trusted = true")]);
  }, 60_000);

  // `cache.db = …` is no write to a `ctx`: the triggers that ask who is calling convert. One that may be is named in their item.
  it("a member `db` of something else", async () => {
    const put = `await asking.wrapDB(ctx)${PUT}`;
    await converted("db-of-a-cache", handler(put, `${ASKS}const cache: any = {};\ncache.db = "x";\n`));
    const a = await app("wrapped-ctx-db-of-any", handler(put, `${ASKS}const cache = new Map<string, any>([["a", {}]]);\ncache.get("a").db = "x";\n`), {}, true);
    expect(a.r.findings.filter((f) => f.code === "trigger").map((f) => f.message)).toEqual([expect.stringContaining('`cache.get("a").db = "x"`, b.ts:')]);
  }, 60_000);
});
