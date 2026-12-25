// `ember migrate convex` (#238): a member of a ctx that the app puts there itself. Who calls `ctx.db.insert` on such a ctx calls
// the app's function, and nothing at the caller says it. One that only passes the call on is Convex's `insert`; one that reads,
// writes, counts or waits besides takes turns with what else runs, so it has an item where it is put (`ctx-wrapper`).
// Each row that has one is shown to answer something else, or not to answer.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const GEN = `type Reader = { get(id: string): Promise<{ row: string; left: number } | null>; query(table: string): { collect(): Promise<Array<{ _id: string; who: string }>> } };
type Writer = Reader & { insert(table: string, doc: object): Promise<string>; patch(id: string, doc: object): Promise<null>; delete(id: string): Promise<null> };
type Runs = { runQuery(ref: unknown, args: object): Promise<any>; auth: { getUserIdentity(): Promise<{ subject: string } | null> } };
export type QueryCtx = Runs & { db: Reader };
export type MutationCtx = Runs & { runMutation(ref: unknown, args: object): Promise<any>; db: Writer };
export declare const mutation: (def: { args?: object; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
`;
const HEAD = `import { mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
type SeatId = string & { __tableName: "seats" };
async function book(ctx: MutationCtx, who: string) { return await ctx.db.insert("bookings", { who }); }
async function rowOf(ctx: MutationCtx, id: SeatId) { return (await ctx.db.get(id))!.row; }
async function said(ctx: MutationCtx) { return (await ctx.db.query("bookings").collect()).map((b) => b.who); }
`;
const ROWS: Rows = { seats: ["a", "b", "c"].map((x, i) => ({ _id: `seats:${x}`, _creationTime: i, row: "r1", left: 2 })), bookings: [] };
const ARGS = { ids: ["seats:a", "seats:b", "seats:c"], id: "seats:a" };
let seq = 0;
function run(body: string, more = "") {
  const source = `${HEAD}${more}\nexport const f = mutation({ args: {}, handler: async (ctx: MutationCtx, { ids, id }: { ids: SeatId[]; id: SeatId }) => { void ids; void id; ${body} } });\n`;
  const dir = join(TMP, `migrate-own-members-${process.pid}-${seq++}`, "convex");
  for (const [f, text] of [["a.ts", source], ["_generated/server.d.ts", GEN], ["../package.json", "{}"]] as const) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { source, out: r.outputs["a.ts"] ?? source, items: r.findings.filter((x) => x.severity === "manual"), why: r.findings.filter((x) => x.code === "ctx-wrapper").map((x) => x.message).join("\n") };
}
const both = async ({ source, out }: { source: string; out: string }) => {
  const convex = await runConvex(load(source, "f"), ARGS, ROWS);
  try {
    return [convex, runEmber(load(out, "f"), ARGS, ROWS)] as const;
  } catch (e) {
    return [convex, { error: String(e), rows: {} }] as const;
  }
};

const TWO = 'await Promise.all([book(own, "ana"), book(own, "rui")]); return await said(ctx);';
/** Its place in the line, by those that are there. */
const NUMBERED = 'const line = await ctx.db.query("bookings").collect(); return await ctx.db.insert(table, { who: value.who + line.length });';
const INSERT = `insert: async (table: string, value: any) => { ${NUMBERED} }`;

/** A `db` that is made of nothing of the ctx's, for a function that asks for no more. */
const ALONE = (member: string): string => `const own = { db: { ${member} } }; const put = async (c: { db: { insert(table: string, value: object): Promise<string> } }, who: string) => await c.db.insert("bookings", { who }); await Promise.all([put(own, "ana"), put(own, "rui")]); return await said(ctx);`;

/** `[what, the handler, what is declared beside it, what the item says]` */
const DOES_MORE: Array<[what: string, body: string, more: string, why: RegExp]> = [
  ["an `insert` that reads first", `const own: MutationCtx = { ...ctx, db: { ...ctx.db, ${INSERT} } as any }; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["the same with no type", `const own = { ...ctx, db: { ...ctx.db, ${INSERT} } }; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["the same as a method, by a helper", `const own = lined(ctx); ${TWO}`, `function lined(ctx: MutationCtx): MutationCtx { return { ...ctx, db: { ...ctx.db, async insert(table: string, value: any) { ${NUMBERED} } } as any }; }\n`, /`ctx\.db\.insert`/],
  ["the same through constants", `const insert = async (table: string, value: any) => { ${NUMBERED} }; const db = { ...ctx.db, insert }; const own = { ...ctx, db }; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["the same by a function of the file", `const own = { ...ctx, db: { ...ctx.db, insert: putter(ctx) } }; ${TWO}`, `function putter(ctx: MutationCtx) { return async (table: string, value: any) => { ${NUMBERED} }; }\n`, /`ctx\.db\.insert`/],
  ["a part of the ctx", `const own: Pick<MutationCtx, "db"> = { db: { ...ctx.db, ${INSERT} } as any }; const put = async (c: Pick<MutationCtx, "db">, who: string) => await c.db.insert("bookings", { who }); await Promise.all([put(own, "ana"), put(own, "rui")]); return await said(ctx);`, "", /`ctx\.db\.insert`/],
  ["the database alone", `const own: MutationCtx["db"] = { ...ctx.db, ${INSERT} } as any; const put = async (db: MutationCtx["db"], who: string) => await db.insert("bookings", { who }); await Promise.all([put(own, "ana"), put(own, "rui")]); return await said(ctx);`, "", /`ctx\.db\.insert`/],
  ["an object that has a `db` by its type", `const own = { db: { ...ctx.db, ${INSERT} } }; const put = async (c: { db: MutationCtx["db"] }, who: string) => await c.db.insert("bookings", { who }); await Promise.all([put(own, "ana"), put(own, "rui")]); return await said(ctx);`, "", /`ctx\.db\.insert`/],
  ["an `insert` that waits for something else first", `const own = { ...ctx, db: { ...ctx.db, insert: async (table: string, value: any) => { await ctx.db.get(id); await ctx.db.get(id); return await ctx.db.insert(table, value); } } } as MutationCtx; await Promise.all([book(own, "ana"), book(ctx, "rui")]); return await said(ctx);`, "", /`ctx\.db\.insert`/],
  ["an `insert` that counts", `let n = 0; const own: MutationCtx = { ...ctx, db: { ...ctx.db, insert: async (table: string, value: any) => { const at = n; await ctx.db.get(id); n = at + 1; return await ctx.db.insert(table, { who: value.who + at }); } } as any }; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["a `get` that counts down", "const own = few(ctx); return await Promise.all(ids.map((x) => rowOf(own, x)));", 'function few(ctx: MutationCtx): MutationCtx { let left = 2; return { ...ctx, db: { ...ctx.db, get: async (id: string) => { if (left === 0) return { row: "none" }; const seat = await ctx.db.get(id); left--; return seat; } } as any }; }\n', /`ctx\.db\.get`/],
  ["a `get` that writes", "const own: MutationCtx = { ...ctx, db: { ...ctx.db, get: async (x: string) => { const seat = await ctx.db.get(x); await ctx.db.patch(id, { left: seat!.left - 1 }); return seat; } } as any }; const left = async (c: MutationCtx) => (await c.db.get(id))!.left; return await Promise.all([left(own), left(own)]);", "", /`ctx\.db\.get`/],
  ["a `get` that reads a name of the caller's after it", 'let mark = "before"; const own: MutationCtx = { ...ctx, db: { ...ctx.db, get: async (x: string) => { const seat = await ctx.db.get(x); return { ...seat, row: mark }; } } as any }; const change = async () => { mark = "after"; return ""; }; return await Promise.all([rowOf(own, id), change()]);', "", /`ctx\.db\.get`/],
  ["a `runQuery` that counts", 'let n = 0; const own: MutationCtx = { ...ctx, runQuery: (async () => { const at = n; await ctx.db.get(id); n = at + 1; return at; }) as any }; const ask = async (c: MutationCtx) => (await c.runQuery("q", {})) as number; return await Promise.all([ask(own), ask(own)]);', "", /`ctx\.runQuery`/],
  ["an identity that counts", 'let n = 0; const own: MutationCtx = { ...ctx, auth: { getUserIdentity: async () => { const at = n; await ctx.db.get(id); n = at + 1; return { subject: "u" + at }; } } }; const who = async (c: MutationCtx) => (await c.auth.getUserIdentity())!.subject; return await Promise.all([who(own), who(own)]);', "", /`ctx\.auth\.getUserIdentity`/],
];
const NOT_KNOWN: Array<[what: string, body: string, more: string, why: RegExp]> = [
  ["a `db` that is an object of a class", `const own = { ...ctx, db: new Line(ctx) as any } as MutationCtx; ${TWO}`, `class Line { constructor(private ctx: MutationCtx) {} async insert(table: string, value: any) { const { ctx } = this; ${NUMBERED} } }\n`, /`ctx\.db`.*`new Line\(ctx\)`/],
  ["a ctx that is an object of a class", `const own = new Desk(ctx) as unknown as MutationCtx; ${TWO}`, `class Desk { db: any; constructor(ctx: MutationCtx) { this.db = { ...ctx.db, ${INSERT} }; } }\n`, /`ctx`.*an object of a class of the app/],
  ["a `db` that a helper gives", `const own = { ...ctx, db: lined(ctx) }; ${TWO}`, `const LINES = new Map<string, any>();\nfunction lined(ctx: MutationCtx): MutationCtx["db"] { LINES.set("one", { ...ctx.db, ${INSERT} }); return LINES.get("one"); }\n`, /`ctx\.db`/],
  ["a `db` that a package gives", `const own = { ...ctx, db: guarded(ctx) }; return await said(own);`, 'import { guarded } from "guards";\n', /`ctx\.db`.*`guarded\(ctx\)`/],
  ["a trap that answers by a constant", `const own = traps(ctx); ${TWO}`, `const OP = "insert";\nfunction traps(ctx: MutationCtx): MutationCtx { const own: any = async (table: string, value: any) => { ${NUMBERED} }; return { ...ctx, db: new Proxy(ctx.db, { get(t: any, p) { return p === OP ? own : t[p]; } }) }; }\n`, /`Proxy`/],
  ["a `Proxy` of the ctx", `const own = new Proxy(ctx, { get(t: any, p) { return p === "db" ? { ...t.db, ${INSERT} } : t[p]; } }); ${TWO}`, "", /`Proxy`/],
  ["one that is written there later", `const own = { ...ctx, db: { ...ctx.db } }; (own.db as any).insert = async (table: string, value: any) => { ${NUMBERED} }; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["a `db` that is written there later", `const own = { ...ctx }; own.db = { ...ctx.db, ${INSERT} } as any; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["`Object.assign` of it", `const own = Object.assign({}, ctx, { db: { ...ctx.db, ${INSERT} } }) as MutationCtx; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["`Object.create` of it", `const db = Object.create(ctx.db); db.insert = async (table: string, value: any) => { ${NUMBERED} }; const own = { ...ctx, db } as MutationCtx; ${TWO}`, "", /`ctx\.db\.insert`/],
  ["a `db` of its own, of a member that is written to", `const kit = { ${INSERT} }; kit.insert = kit.insert; ${ALONE("insert: kit.insert")}`, "", /`ctx\.db\.insert`/],
  ["a `db` of its own, of a name that is given another", `let insert = async (table: string, value: any) => { ${NUMBERED} }; if (!id) insert = async () => ""; ${ALONE("insert")}`, "", /`ctx\.db\.insert`/],
  ["a `db` of its own, of one of two", `const kit = { ${INSERT} }; ${ALONE('insert: id ? kit.insert : async () => ""')}`, "", /`ctx\.db\.insert`/],
  ["a `db` of its own, of what has no type", `const kit: any = { ${INSERT} }; ${ALONE("insert: kit.insert")}`, "", /`ctx\.db\.insert`/],
  ["what is spread after it", `const more: any = {}; const over = { db: { ...ctx.db, ${INSERT} } }; void more; const own = { ...ctx, ...over } as MutationCtx; ${TWO}`, "", /`ctx\.db\.insert`/],
];

describe("a member of a ctx that the app puts there", () => {
  it.each(DOES_MORE)("%s: an item, and it does answer something else", async (_, body, more, why) => {
    const r = run(body, more);
    expect(r.why).toMatch(why);
    expect(r.why).toContain("The app puts its own");
    const [convex, ember] = await both(r);
    expect([convex.error, ember.error]).toEqual([undefined, undefined]);
    expect(ember).not.toEqual(convex);
  });
  it.each(NOT_KNOWN)("%s: an item", (_, body, more, why) => {
    expect(run(body, more).why).toMatch(why);
  });

  it.each<[what: string, body: string, more?: string]>([
    ["an `insert` that adds to what it is given", `const own: MutationCtx = { ...ctx, db: { ...ctx.db, insert: async (table: string, value: any) => await ctx.db.insert(table, { ...value, who: value.who + "!" }) } as any }; ${TWO}`],
    ["the same by a helper, as a method", `const own = marked(ctx, "!"); ${TWO}`, 'function marked(ctx: MutationCtx, by: string): MutationCtx { return { ...ctx, db: { ...ctx.db, async insert(table: string, value: any) { return await ctx.db.insert(table, { ...value, who: value.who + by }); } } as any }; }\n'],
    ["one that hands on all that it is given", `const own: MutationCtx = { ...ctx, db: { ...ctx.db, insert: async (...all: [string, object]) => await ctx.db.insert(...all) } }; ${TWO}`],
    ["a `runQuery` that passes the call on", `const own: MutationCtx = { ...ctx, runQuery: async (q: unknown, args: object) => await ctx.runQuery(q, args) }; ${TWO}`],
    ["an identity that passes the call on", `const own: MutationCtx = { ...ctx, auth: { getUserIdentity: async () => { const who = await ctx.auth.getUserIdentity(); return who && { subject: who.subject }; } } }; ${TWO}`],
    ["the ctx's own members, by name", `const { db } = ctx; const own: MutationCtx = { ...ctx, db, auth: ctx.auth }; ${TWO}`],
    ["the ctx's own members, that a helper is given", `const own = joined(ctx, ctx.db); ${TWO}`, 'function joined(ctx: MutationCtx, db: MutationCtx["db"]): MutationCtx { return { ...ctx, db }; }\n'],
    ["more on the ctx, under names of its own", `const own = { ...ctx, user: "ana", rows: { get: async () => 1 } }; ${TWO}`],
    ["an object that is no ctx", `const own = ctx; const box = { storage: "disk", auth: { of: "ana" }, delete: async () => 1 }; void box; ${TWO}`],
    ["an object with a `db` that has no function", `const own = ctx; const box = { db: { get: "seat", insert: ids.length, patch: null } }; void box; ${TWO}`],
  ])("%s: no item, and the same answer", async (_, body, more) => {
    const r = run(body, more);
    expect(r.items.map((x) => `${x.code} ${x.message}`)).toEqual([]);
    const [convex, ember] = await both(r);
    expect(convex.error).toBeUndefined();
    expect(ember).toEqual(convex);
  });
});

// A class that keeps the `db` that it was given looks like a ctx by its members, and is none: `rack.db.insert` is Convex's own. Where
// one is handed on as what it is, there is nothing to say of it. Where its `db` may be another, there is.
describe("an object of a class that has a `db`", () => {
  const WRITER = 'type Db = MutationCtx["db"];\n';
  const BASE = "abstract class Rows { abstract db: Db; seen: string[] = []; constructor(names: string[]) { for (const n of names) this.seen.push(n); } async add(who: string) { const id = await this.db.insert(\"bookings\", { who }); this.seen.push(who); return id; } }\n";
  const STALLS = "class Stalls extends Rows { static async open(db: Db): Promise<Stalls> { const all = await db.query(\"bookings\").collect(); return new Stalls(db, all.map((b) => b.who)); } constructor(public db: Db, names: string[]) { super(names); } }\n";
  const FAIR = "class Fair { constructor(public stalls: Stalls, public name: string) {} static async of(db: Db): Promise<Fair> { const stalls = await Stalls.open(db); return new Fair(stalls, \"spring\"); } }\n";
  const USE = "async function fill(stalls: Stalls, whos: string[]) { for (const w of whos) await stalls.add(w); return stalls.seen.length; }\n";
  const ONE = "const stalls = await Stalls.open(ctx.db); const n = await fill(stalls, [\"ana\", \"rui\"]); return [n, stalls.seen, await said(ctx)];";
  const OTHER = `{ ...ctx.db, ${INSERT} } as Db`;
  const own = (fields: string, more = ""): string => `${WRITER}class Stalls { ${fields} seen: string[] = []; async add(who: string) { await this.db.insert("bookings", { who }); this.seen.push(who); } }\n${USE}${more}`;
  const GIVEN = "constructor(public db: Db) {}";
  const NEW = "const stalls = new Stalls(ctx.db); return [await fill(stalls, [\"ana\"]), await said(ctx)];";

  it.each<[what: string, body: string, more: string]>([
    ["below one that asks for a `db`, made by a static function and kept by another class", `const fair = await Fair.of(ctx.db); await fair.stalls.add("eva"); ${ONE}`, WRITER + BASE + STALLS + FAIR + USE],
    ["that has it from its constructor", NEW, own(GIVEN)],
    ["that puts it there in its constructor", NEW, own("readonly db: Db; constructor(from: Db) { this.db = from; }")],
    ["of which another is one too", NEW.replace("new Stalls", "new Big"), own(GIVEN, "class Big extends Stalls { size = 2; constructor(db: Db) { super(db); } }\n")],
  ])("%s: no item of it", (_, body, more) => {
    const r = run(body, more);
    expect(r.why).toBe("");
    // (Who waits for a method of a class stays async, and says so.)
    expect(r.items.map((x) => x.code)).toEqual(["async-handler"]);
  });

  const OF_CLASS = /`ctx`.*an object of a class of the app/;
  it.each<[what: string, body: string, more: string]>([
    ["that makes its `db`", NEW.replace("ctx.db)", "ctx)"), own(`db: Db; constructor(ctx: MutationCtx) { this.db = ${OTHER}; }`)],
    ["that gives its `db` by a getter", NEW.replace("ctx.db)", "ctx)"), own(`constructor(private ctx: MutationCtx) {} get db(): Db { const { ctx } = this; return ${OTHER}; }`)],
    ["that takes its `db` from what it is given, which is not followed", NEW.replace("ctx.db)", "ctx)"), own("readonly db: Db; constructor(ctx: MutationCtx) { this.db = ctx.db; }")],
    ["whose `db` has a value of its own", NEW, own("db: Db = undefined as unknown as Db; constructor(from: Db) { this.db = from; }")],
    ["whose `db` is written by another function of it", NEW.replace("return", `stalls.swap(${OTHER}); return`), own(`${GIVEN} swap(db: Db) { this.db = db; }`)],
    ["whose `db` is written under a name that is worked out", NEW.replace("return", `stalls.put("db", ${OTHER}); return`), own(`${GIVEN} put(key: "db", value: Db) { this[key] = value; }`)],
    ["whose `db` is written from outside", NEW.replace("return", `stalls.db = ${OTHER}; return`), own(GIVEN)],
    ["whose `db` is written from outside, by a name in quotes", NEW.replace("return", `stalls["db"] = ${OTHER}; return`), own(GIVEN)],
    ["whose `db` is written through what it fits", NEW.replace("return", `swap(stalls, ${OTHER}); return`), own(GIVEN, "function swap(on: { db: Db }, db: Db) { on.db = db; }\n")],
    ["whose `db` is written through any key", NEW.replace("return", `put(stalls, "db", ${OTHER}); return`), own(GIVEN, "function put<T, K extends keyof T>(on: T, key: K, value: T[K]) { on[key] = value; }\n")],
    ["whose `db` is written by `Object.assign`", NEW.replace("return", `Object.assign(stalls, { db: ${OTHER} }); return`), own(GIVEN)],
    ["whose parameter is given another first", NEW, own("db: Db; constructor(from: Db) { from = { ...from }; this.db = from; }")],
    ["that is given what has no type", NEW.replace("ctx.db)", "kit)").replace("const stalls", `const kit: any = ${OTHER}; const stalls`), own(GIVEN)],
    ["that may be of another class, which replaces it", NEW.replace("new Stalls(ctx.db)", "id ? new Big(ctx) : new Stalls(ctx.db)"), own(GIVEN, `class Big extends Stalls { constructor(ctx: MutationCtx) { super(ctx.db); this.db = ${OTHER}; } }\n`)],
    ["that may be of another class, with a getter", NEW.replace("new Stalls(ctx.db)", "id ? new Big(ctx.db) : new Stalls(ctx.db)"), own("db!: Db; constructor(from: Db) { Object.defineProperty(this, \"db\", { value: from }); }", "class Big extends Stalls { size = 1; }\n")],
    ["whose constructor gives another object", NEW, own(`constructor(public db: Db) { const other: any = Object.create(this); other["db"] = ${OTHER}; return other; }`)],
    ["below which one hands on what it is given", NEW.replace("new Stalls", "new Big"), own(GIVEN, "class Big extends Stalls { size = 1; }\n")],
    ["that extends one of a package", NEW, `import { Shelf } from "shelves";\n${own(GIVEN.replace("{}", "{ super(); }")).replace("class Stalls", "class Stalls extends Shelf")}`],
    ["that a function is given, to make one", NEW.replace("new Stalls(ctx.db)", `make(Stalls, ${OTHER})`), own(GIVEN, "function make(of: typeof Stalls, db: any): Stalls { return new of(db); }\n")],
    ["that is given for a ctx", `const stalls = new Stalls(ctx.db); return await said(stalls as unknown as MutationCtx);`, own(GIVEN)],
    ["that is given for what a ctx fits", `const stalls = new Stalls(ctx.db); const put = async (c: Pick<MutationCtx, "db">) => await c.db.insert("bookings", { who: "ana" }); await put(stalls); return await said(ctx);`, own(GIVEN)],
  ])("%s: an item", (_, body, more) => {
    expect(run(body, more).why).toMatch(OF_CLASS);
  });
});
