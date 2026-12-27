// What a query or a mutation starts with its ctx and does not wait for (#685): in Ember that ctx is refused once the function has
// ended, so a function that would convert has an item in place of a write that is lost.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

type App = Awaited<ReturnType<typeof app>>;
/** Functions that the codemod leaves async: nothing says that their ctx is one, or they wait for what is no database's. */
const HELPERS = `const wait = async (_x?: unknown) => {};
const note = async (ctx: any, by = "note") => { await ctx.db.query("audit").collect(); await ctx.db.insert("audit", { by }); };
const noteDb = async (db: any) => { await db.query("audit").collect(); await db.insert("audit", { by: "db" }); };
const noteOf = async ({ ctx, by }: { ctx: any; by: string }) => { await ctx.db.query("audit").collect(); await ctx.db.insert("audit", { by }); };
const shelf = (ctx: any) => ({ add: async (by: string) => { await wait(); await ctx.db.insert("audit", { by }); } });
class Log { ctx: any; constructor(ctx: any) { this.ctx = ctx; } async add(by: string) { await wait(); await this.ctx.db.insert("audit", { by }); } }
const send = async (x: unknown) => { await wait(); return String(x); };
const plain = (ctx: unknown) => typeof ctx;
const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
const lazy = <T>(load: () => Promise<T>) => { const get = () => load(); function twice() { return get(); } return { get, twice, both() { return [get(), load()]; } }; };
const eager = <T>(load: () => Promise<T>) => { const p = load(); return () => p; };
const early = <T>(load: () => Promise<T>) => { const get = () => load(); void get(); return get; };
const desk = (ctx: any) => ({ seats: once(async () => { await wait(); await ctx.db.insert("audit", { by: "seats" }); }) });
function startAny(ctx: any): void { void note(ctx); }
const startArrow = (ctx: any) => { note(ctx).catch(() => {}); };
const startNumber = ({ ctx }: { ctx: any }): number => { void note(ctx, "n"); return 1; };
const startTwice = (ctx: any) => startAny(ctx);
class Box { ctx: any; constructor(ctx: any) { this.ctx = ctx; } start(): void { void note(this.ctx); } size() { return 1; } }
const keepIt = ({ ctx, x }: { ctx: any; x: string }) => { void send(x); const p = send(x); return { p, of: () => note(ctx) }; };
const run = async <T>(ctx: MutationCtx, f: () => Promise<T>) => { await ctx.db.query("docs").first(); return await f(); };
type Json = string | Json[] | { [key: string]: Json };
const tell = async (x: Json) => { await wait(); return x; };
const titles = async (ctx: QueryCtx) => (await ctx.db.query("docs").collect()).map((d) => d.body);
`;
const ROW = `await ctx.db.insert("audit", { by: "row" });`;
const LEFT: Array<[what: string, body: string, call: string]> = [
  ["void", "void note(ctx);", "note(ctx)"],
  ["a statement", "note(ctx);", "note(ctx)"],
  ["a part of the ctx", "void noteDb(ctx.db);", "noteDb(ctx.db)"],
  ["in an object", `void noteOf({ ctx, by: "o" });`, `noteOf({ ctx, by: "o" })`],
  ["in an object that has a name", `const given = { ctx, by: "o" }; void noteOf(given);`, "noteOf(given)"],
  ["its error is caught", "note(ctx).catch(() => {});", "note(ctx)"],
  ["kept in a name", "const p = note(ctx);", "note(ctx)"],
  ["in a list", "const all = [note(ctx)];", "note(ctx)"],
  ["a class that keeps it", `const log = new Log(ctx); void log.add("log");`, `log.add("log")`],
  ["an object that closes over it", `void shelf(ctx).add("shelf");`, `shelf(ctx).add("shelf")`],
  ["a function called where it is written", `void (async () => { await wait(); ${ROW} })();`, "(async () => {"],
  ["a function that has a name", `const go = async () => { await wait(); ${ROW} }; void go();`, "go()"],
  ["then", `void wait().then(() => ctx.db.insert("audit", { by: "then" }));`, "wait().then("],
  ["for each of a list", `["a"].forEach(async (by) => { await wait(); await ctx.db.insert("audit", { by }); });`, `["a"].forEach(`],
  ["a list of them", `["a"].map((by) => note(ctx, by));`, `["a"].map(`],
  ["a function of the app that runs what it is given", `const get = eager(async () => { await wait(); ${ROW} });`, "eager("],
  ["one that runs it by the function that it gives back", `const get = early(async () => { await wait(); ${ROW} });`, "early("],
  ["what runs it later", "const d = desk(ctx); void d.seats();", "d.seats()"],
  ["a helper whose ctx has no type, and that gives nothing", "startAny(ctx);", "startAny(ctx)"],
  ["the same with `.catch`", "startArrow(ctx);", "startArrow(ctx)"],
  ["the same with a value of its own", "const n = startNumber({ ctx });", "startNumber({ ctx })"],
  ["the same through another", "startTwice(ctx);", "startTwice(ctx)"],
  ["the same in a method", "const box = new Box(ctx); box.start();", "box.start()"],
  ["new Promise", "void new Promise<void>((done) => { void note(ctx).then(done); });", "new Promise<void>("],
];
const handler = (kind: string, name: string, body: string) => `export const ${name} = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} return null; } });\n`;
/** The functions that are items, and what each is said to call. */
const items = (r: App["r"], name: string) => r.findings.filter((f) => f.severity === "manual" && new RegExp(`^(query|mutation) ${name} `).test(f.message)).map((f) => f.message);
/** Those that convert, where it is not known whether something goes on. */
const unwatched = (r: App["r"], name: string) => r.findings.filter((f) => f.code === "left-under-way" && f.message.startsWith(`${name}: `)).map((f) => [f.severity, f.message.split(". ")[0]!.slice(name.length + 2)]);
const GOES_ON = "which has the `ctx`, and does not wait for it";

describe("what is left under way with the ctx", () => {
  let r: App["r"];
  beforeAll(async () => {
    const some = `const p = note(ctx); if (!id) return null; await p;`;
    const helper = `async function keep(ctx: MutationCtx) { ${ROW} void note(ctx); }\n`;
    r = (await app("left", HEAD + HELPERS + helper + LEFT.map(([, body], i) => handler("mutation", `left${i}`, body)).join("") + handler("query", "asks", "void note(ctx);") + handler("mutation", "some", some) + handler("mutation", "keeps", "await keep(ctx);") + handler("action", "acts", "void note(ctx); void send(ctx);"), {}, true)).r;
  });
  it.each(LEFT.map(([what, , call], i) => [what, call, i] as const))("%s", (_, call, i) => {
    const [m, ...rest] = items(r, `left${i}`);
    expect(rest).toEqual([]);
    expect(m).toContain(`stays async because it calls \`${call.slice(0, 50)}`);
    expect(m).toMatch(/ the `ctx`, and does not wait for it: in Ember the `ctx` works only until this function ends/);
    expect(r.outputs["b.ts"]).toMatch(new RegExp(`export const left${i} = mutation\\(\\{ args: [^\\n]* handler: async \\(ctx`));
  });
  it("a query too", () => expect(items(r, "asks")).toEqual([expect.stringContaining(GOES_ON)]));
  it("awaited on some of the ways out: the `await` keeps it async", () => expect(items(r, "some")).toEqual([expect.stringContaining("stays async because it awaits `note`")]));
  it("in a helper: the item is the helper's, and who calls it names it", () => {
    expect(r.findings.filter((f) => f.message.startsWith("keep ")).map((f) => f.message)).toEqual([expect.stringContaining(GOES_ON)]);
    expect(items(r, "keeps")).toEqual([expect.stringMatching(/awaits `keep` \(b\.ts:\d+\), which stays async because it calls `note\(ctx\)`/)]);
  });
  it("an action is as it was: its ctx goes on there", () => {
    expect(r.outputs["b.ts"]).toContain(handler("action", "acts", "void note(ctx); void send(ctx);").trim());
    expect(r.findings.filter((f) => f.message.includes("acts "))).toEqual([]);
  });
});

const FINE: Array<[what: string, body: string]> = [
  ["a call that is synchronous now", `void ctx.db.insert("audit", { by: "a" }); void titles(ctx);`],
  ["values read from the ctx", `const d = await ctx.db.get(id); const rows = await ctx.db.query("docs").collect(); const who = await ctx.auth.getUserIdentity(); void send(id); void send(d); void send(d?.body); void send(rows.map((x) => x._id)); void send(who?.subject); void send({ id, by: rows[0]?.body });`],
  ["a row of no type", `const d = (await ctx.db.get(id)) as any; void send(d); void send(d.body); for (const x of [d]) void send(x);`],
  ["what a helper answers", "const all = await titles(ctx); void send(all); void send(all.length);"],
  ["a function that has no ctx", `const twice = async (x: string) => { await wait(); return x + x; }; void twice(id); void wait().then(() => id);`],
  ["a function that is kept for later", `const seats = once(async () => { await wait(); ${ROW} }); const l = lazy(async () => { await wait(); ${ROW} }); void typeof seats; void typeof l.get; void typeof desk(ctx).seats;`],
  ["a helper whose ctx has no type, and that starts nothing with it", "const kept = keepIt({ ctx, x: id }); void typeof kept; void new Box(ctx).size();"],
  ["a function given to one that converts and waits for it", "const c: any = ctx; const who = await run(ctx, () => c.auth.getUserIdentity()); void send(typeof who);"],
  ["what has a type that is made of itself", "const all: Json = [id, { id }]; void tell(all); void [id].map((x: Json) => tell(x));"],
  ["what gives no Promise", "void ctx; void ctx.db; void plain(ctx); plain(ctx.db);"],
];
describe("what is not", () => {
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("not-left", HEAD + HELPERS + FINE.map(([, body], i) => handler("mutation", `fine${i}`, `${body} await ctx.db.insert("audit", { by: "end" });`)).join(""));
    out = await compare(a, FINE.map((_, i) => ({ fn: `fine${i}`, kind: "mutation" as const })));
  });
  it.each(FINE.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(items(a.r, `fine${i}`)).toEqual([]);
    expect(unwatched(a.r, `fine${i}`)).toEqual([]);
    expect(a.r.outputs["b.ts"]).toMatch(new RegExp(`export const fine${i} = mutation\\(\\{ args: [^\\n]* handler: \\(ctx`));
    expect(holes({ fine: out[`fine${i}`]! })).toEqual({});
  });
  it("what stays as it was, and gives by its type no Promise", async () => {
    const watched = `const watched = <R extends object>(reader: R, seen: { n: number }): R => new Proxy(reader, { get(of, key) { const f = (of as any)[key]; return typeof f !== "function" ? f : (...a: any[]) => { const r = f.apply(of, a); return r instanceof Promise ? r.then((x) => { seen.n += 1; return x; }) : watched(r, seen); }; } });`;
    const desk = "const desk = (ctx: QueryCtx) => { const seen = { n: 0 }; return { db: watched(ctx.db, seen), spent: () => seen.n }; };";
    const a = await app("left-watched", `${HEAD}${watched}\n${desk}\nexport const spent = query({ args: { id: v.id("docs") }, handler: async (ctx) => { const { db, spent } = desk(ctx); return [typeof db, spent()]; } });\n`);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(holes(await compare(a, [{ fn: "spent", kind: "query" }]))).toEqual({});
  });
  it("`runAfter` and `getUrl` that are not awaited", async () => {
    const { r } = await app("left-scheduler", `${HEAD}import { internal } from "./_generated/api";\n${handler("mutation", "later", `void ctx.scheduler.runAfter(0, internal.b.go, {}); ctx.storage.getUrl("k" as any);`)}export const go = internalQuery({ args: {}, handler: async () => null });\n`, {}, true);
    expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(r.outputs["b.ts"]).toContain("handler: (ctx, { id }) => { void ctx.scheduler.runAfter(0,");
  });
});

// (#898) Nothing says that these give a Promise, or that what they are given has the ctx: they convert, and say what may be lost.
const TOOLS = `const tools: any = { note, noteDb, noteOf };
declare const outside: any;
declare function hint(x: unknown): any;
declare function ask(x: unknown): unknown;
declare function tell(x: unknown): void;
const loose = (f: any) => f;
const letGo = async (box: { ctx?: any; all?: any[]; by?: Map<string, any> }) => { await wait(); await (box.ctx ?? box.all?.[0] ?? box.by?.get("ctx")).db.insert("audit", { by: "late" }); };
`;
const ASKS = "nothing says what it gives, and nothing looks at it";
const WAITS = "nothing waits for the Promise that it gives";
const UNWATCHED: Array<[what: string, body: string, call: string, why: string]> = [
  ["a call of no type", "tools.note(ctx);", "tools.note(ctx)", ASKS],
  ["void", "void tools.note(ctx);", "tools.note(ctx)", ASKS],
  ["a part of the ctx", "tools.noteDb(ctx.db);", "tools.noteDb(ctx.db)", ASKS],
  ["in an object", `tools.noteOf({ ctx, by: "o" });`, `tools.noteOf({ ctx, by: "o" })`, ASKS],
  ["its error is caught", "tools.note(ctx).catch(() => {});", "tools.note(ctx)", ASKS],
  ["a function of no type", "loose(note)(ctx);", "loose(note)(ctx)", ASKS],
  ["what was made with it", "const log: any = new Log(ctx); log.add(\"log\");", `log.add("log")`, ASKS],
  ["a function that says `any`", "hint(ctx);", "hint(ctx)", ASKS],
  ["a function that says `unknown`", "ask({ ctx });", "ask({ ctx })", ASKS],
  ["what is not found", "outside(ctx);", "outside(ctx)", ASKS],
  ["after `&&`", "id && tools.note(ctx);", "tools.note(ctx)", ASKS],
  ["in one of two", "id ? tools.note(ctx) : null;", "tools.note(ctx)", ASKS],
  ["in an object, later", "const box: { ctx?: any } = {}; box.ctx = ctx; void letGo(box);", "letGo(box)", WAITS],
  ["the same with `.catch`", "const box: { ctx?: any } = {}; box.ctx = ctx; letGo(box).catch(() => {});", "letGo(box)", WAITS],
  ["in a list of it", "const box = { all: [] as any[] }; box.all.push(ctx); void letGo(box);", "letGo(box)", WAITS],
  ["in a map of it", `const box = { by: new Map<string, any>() }; box.by.set("ctx", ctx); void letGo(box);`, "letGo(box)", WAITS],
  ["by `Object.assign`", "const box: { ctx?: any } = {}; Object.assign(box, { ctx }); void letGo(box);", "letGo(box)", WAITS],
  ["later, and of no type", "const box: any = {}; box.ctx = ctx; tools.letGo(box);", "tools.letGo(box)", ASKS],
];
const WATCHED: Array<[what: string, body: string]> = [
  ["what has only values", `const d = (await ctx.db.get(id)) as any; tools.note(id); tools.note(d); d.tags?.push(id); tools.note({ id, d }); outside(typeof ctx);`],
  ["what says that it gives nothing", "tell(ctx); console.log(typeof tools);"],
  ["a call that is kept, given back or asked", "const kept = tools.count(ctx); if (tools.isOpen(ctx)) void kept; void [tools.count(ctx)];"],
  ["an object that has something else put in it", `const box: { ctx?: any; by?: any } = {}; box.by = id; box.ctx = id; void letGo(box);`],
  ["a call that is synchronous now", `(ctx as any).db.insert("audit", { by: "a" });`],
];
describe("what may go on, and nothing says", () => {
  let r: App["r"];
  beforeAll(async () => {
    const cases = [...UNWATCHED.map(([, body], i) => handler("mutation", `loose${i}`, body)), ...WATCHED.map(([, body], i) => handler("mutation", `sure${i}`, body))];
    r = (await app("left-loose", `${HEAD}${HELPERS}${TOOLS}${cases.join("")}${handler("query", "asks", "tools.note(ctx);")}${handler("action", "acts", "tools.note(ctx);")}const keep = async (ctx: MutationCtx) => { ${ROW} tools.note(ctx); };\n${handler("mutation", "keeps", "await keep(ctx);")}`, {}, true)).r;
  }, 60_000);
  it.each(UNWATCHED.map(([what, , call, why], i) => [what, call, why, i] as const))("%s", (_, call, why, i) => {
    expect(unwatched(r, `loose${i}`)).toEqual([["review", `\`${call}\` may have the \`ctx\`, and ${why}`]]);
    expect(items(r, `loose${i}`)).toEqual([]);
    expect(r.outputs["b.ts"]).toMatch(new RegExp(`export const loose${i} = mutation\\(\\{ args: [^\\n]* handler: \\(ctx`));
  });
  it.each(WATCHED.map(([what], i) => [what, i] as const))("none: %s", (_, i) => {
    expect(unwatched(r, `sure${i}`)).toEqual([]);
    expect(items(r, `sure${i}`)).toEqual([]);
  });
  it("a query and a helper too, and no action", () => {
    expect(unwatched(r, "asks")).toHaveLength(1);
    expect(unwatched(r, "keep")).toHaveLength(1);
    expect(unwatched(r, "acts")).toEqual([]);
  });
});
