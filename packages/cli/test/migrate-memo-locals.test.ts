// A cache of Promises that a helper asks and fills, and a load that gathers what it reads into variables of its own by functions in it
// (`ember migrate convex`, #238). `cache.set(key, pending)` runs while the load goes on: it puts a reference in a `Map`, and nobody
// but that run of the load has those variables, so how far it went shows nowhere. Where someone else has them, or the `set` is not the
// language's, the cache keeps its Promises. The app here is of sluices: which of them are open, and whether there were too many to say.
import { describe, expect, it } from "vitest";
import { answered, app } from "./migrate-app.ts";

const HEAD = `import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type Any = QueryCtx | MutationCtx;
type Found = { open: Set<string>; many?: boolean };
type Asked = { wet: Map<string, Promise<string>>; last?: Found };
`;
const ONCE = `function once(held: Map<string, Promise<string>>, key: string, load: () => Promise<string>): Promise<string> {
  const there = held.get(key);
  if (there) return there;
  const started = load();
  held.set(key, started);
  return started;
}
`;
const OWN = "const open = new Set<string>();\n  let many = false;\n  ";
/** Two walks that go on by turns, each of which stops after three. `own`: what they gather in. */
const sluices = ({ own = OWN, takes = "ctx: Any", wait = "await Promise.all([docs(), audits()]);", many = "many", open = "open" } = {}) => `async function sluicesOf(${takes}) {
  ${own}const docs = async () => { let left = 3; for await (const d of ctx.db.query("docs")) { if (left-- <= 0) { ${many} = true; return; } ${open}.add("doc " + d.body); } };
  const audits = async () => { let left = 3; for await (const d of ctx.db.query("audit")) { if (left-- <= 0) { ${many} = true; return; } ${open}.add("audit " + d.by); } };
  ${wait}
  return { open: [...${open}].sort(), many: !!${many} };
}
`;
const wet = (gives = "ctx") => `function wetOf(ctx: Any, id: Id<"docs">, asked: Asked): Promise<string> {
  return once(asked.wet, id, async () => { const d = await ctx.db.get(id); if (!d) throw new Error("missing"); const s = await sluicesOf(${gives}); return d.body + (s.many ? " and more" : "") + ": " + s.open.join(); });
}
`;
const APP = ONCE + sluices() + wet();
const f = (name: string, kind: "query" | "mutation", body: string) => `export const ${name} = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const asked: Asked = { wet: new Map() }; ${body} } });\n`;
const FILL = 'const more: Id<"docs">[] = [id]; for (const body of ["b", "c"]) more.push(await ctx.db.insert("docs", { body })); ';
const WRITES = f("f", "mutation", 'const one = await wetOf(ctx, id, asked); await ctx.db.insert("audit", { by: "me" }); return [one, await wetOf(ctx, id, asked)];');

let n = 0;
const converted = async (source: string) => {
  const { r } = await app(`memo-locals-${++n}`, HEAD + source, {}, true);
  return { isSync: /^export const f = \w+\(\{.*handler: \(ctx/m.test(r.outputs["b.ts"]!), said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
};

describe("a cache behind a helper, whose load gathers in variables of its own", () => {
  it("answers as the original: a query, a mutation that writes after it, a list beside one another, a failure that is caught", async () => {
    const source = `${APP}${f("byQuery", "query", "return [await wetOf(ctx, id, asked), await wetOf(ctx, id, asked)];")}
${f("listed", "query", "return await Promise.all([id, id, id].map((x) => wetOf(ctx, x, asked)));")}
${f("writes", "mutation", `${FILL}const one = await wetOf(ctx, id, asked); await ctx.db.insert("audit", { by: one }); await ctx.db.insert("docs", { body: "d" }); return [one, await wetOf(ctx, id, asked), await wetOf(ctx, more[1]!, asked), await wetOf(ctx, id, { wet: new Map() })];`)}
${f("listedWrites", "mutation", `${FILL}const all = await Promise.all([...more, id].map((x) => wetOf(ctx, x, asked))); for (const by of all) await ctx.db.insert("audit", { by }); return [all, await Promise.all(more.map(async (x) => (await wetOf(ctx, x, asked)).length))];`)}
${f("beside", "mutation", `${FILL}const other: Asked = { wet: new Map() }; const all = await Promise.all([wetOf(ctx, id, asked), wetOf(ctx, more[1]!, asked), wetOf(ctx, id, other)]); await ctx.db.delete(id); return [all, await wetOf(ctx, id, asked)];`)}
${f("caught", "mutation", `await ctx.db.delete(id); const says: string[] = []; for (let i = 0; i < 2; i++) { try { says.push(await wetOf(ctx, id, asked)); } catch (e) { says.push((e as Error).message); await ctx.db.insert("audit", { by: "none" }); } } return says;`)}
${f("fails", "mutation", `${FILL}await ctx.db.delete(id); await ctx.db.insert("audit", { by: "gone" }); return await wetOf(ctx, id, asked);`)}`;
    const a = await app(`memo-locals-${++n}`, HEAD + source);
    for (const name of ["once", "sluicesOf", "wetOf"]) expect(a.text).toMatch(new RegExp(`^function ${name}\\(`, "m"));
    expect(a.r.findings.filter((x) => x.severity === "manual")).toEqual([]);
    const out = await answered(a, [...["byQuery", "listed"].map((fn) => ({ fn, kind: "query" as const })), ...["writes", "listedWrites", "beside", "caught", "fails"].map((fn) => ({ fn, kind: "mutation" as const }))]);
    for (const [fn, x] of Object.entries(out)) expect(x, fn).toEqual({ original: x.original, converted: x.original });
    expect(out.writes!.original[0]).toEqual({ value: ["secret: doc b,doc c,doc secret", "secret: doc b,doc c,doc secret", "b and more: audit secret: doc b,doc c,doc secret,doc b,doc c,doc secret", "secret and more: audit secret: doc b,doc c,doc secret,doc b,doc c,doc secret"] });
    expect(out.caught!.original[0]).toEqual({ value: ["missing", "missing"] });
    expect(out.fails!.original[0]).toEqual({ error: "missing" });
  });

  it.each<[string, string]>([
    ["that writes afterwards", APP + WRITES],
    ["whose load gives the set that it gathered in", ONCE + sluices().replace("[...open].sort()", "open") + wet().replace("s.open.join()", "s.open.size") + WRITES],
    ["whose load has one such function", ONCE + sluices({ wait: "await docs();" }).replace(/\n {2}const audits.*/, "") + wet() + WRITES],
    ["which is waited for by its name", APP + f("f", "mutation", 'const p = wetOf(ctx, id, asked); const one = await p; await ctx.db.insert("audit", { by: "me" }); return one;')],
  ])("a mutation %s: converts", async (_, source) => {
    expect(await converted(source)).toEqual({ isSync: true, said: [] });
  });

  // (`into` and `asked.last` are of one call of the mutation: no shard shares them, and that is not why.)
  const INTO = ONCE + sluices({ own: "", takes: "ctx: Any, into: Found", many: "into.many", open: "into.open" });
  const PEEK = (body: string) => ONCE.replace("held.set(key, started);", body);
  const LAST = sluices({ own: `${OWN}const mine: Found = { open }; asked.last = mine;\n  `, takes: "ctx: Any, asked: Asked" }) + wet("ctx, asked");
  it.each<[string, string]>([
    ["gathers in what the caller has", `${INTO}${wet("ctx, into").replace("asked: Asked)", "asked: Asked, into: Found)")}${WRITES.replaceAll("id, asked)", "id, asked, into)").replace("const one", "const into: Found = { open: new Set() }; const one")}`],
    ["puts what it gathers in where others have it", ONCE + LAST + WRITES],
    ["puts what it gathers in where it is read before the load is waited for", PEEK("held.set(key, started); seen.at = seen.of.last?.open.size ?? 0;").replace("load: ()", "seen: { at?: number; of: Asked }, load: ()") + LAST.replace("asked.wet, id,", "asked.wet, id, { of: asked },") + WRITES],
    ["leaves one of its functions running", ONCE + sluices({ wait: "await docs(); void audits();" }) + wet() + WRITES],
    ["gives a function that adds to it", ONCE + sluices().replace("many: !!many };", "many: !!many, add: (x: string) => { open.add(x); } };") + wet() + WRITES],
  ])("a load that %s: stays", async (_, source) => {
    const { isSync, said } = await converted(source);
    expect(isSync).toBe(false);
    expect(said.join("\n")).toMatch(/f stays async/);
  });

  const TRAY = "class Tray extends Map<string, Promise<string>> { last = \"\"; set(k: string, p: Promise<string>) { this.last = k; void p.then((x) => { this.last = x; }); return super.set(k, p); } }\n";
  const LIKE = "class Map<K, V> { all: Record<string, V> = {}; last?: V; get(k: K): V | undefined { return this.all[String(k)]; } set(k: K, p: V) { this.last = p; this.all[String(k)] = p; return this; } }\n";
  it.each<[string, string]>([
    ["is of a class of the app's", TRAY + APP + WRITES.replace("new Map()", "new Tray()")],
    ["is of a class of the app's that is named as the language's", LIKE + APP + WRITES],
    ["has a `set` that the app wrote", `const was = Map.prototype.set;\nMap.prototype.set = function (k: unknown, v: unknown) { return was.call(this, String(k), v); };\n${APP}${WRITES}`],
  ])("a cache that %s: stays", async (_, source) => {
    expect((await converted(source)).isSync).toBe(false);
  });

  // What says that it was put there, while the load runs. (Of a load that gathers nothing too.)
  const SAYS = "{ set(k: unknown) { console.log(k); return undefined; } }";
  const PLAIN = 'async function sluicesOf(ctx: Any) { const d = await ctx.db.query("docs").first(); return { open: [d?.body ?? ""], many: false }; }\n';
  it.each<[string, string]>([
    ["by `Object.assign`", `Object.assign(Map.prototype, ${SAYS});\n`],
    ["of its `get`", `Object.assign(Map.prototype, { get(k: unknown) { console.log(k); return undefined; } });\n`],
    ["by `Reflect`", `Reflect.set(Map.prototype, "set", ${SAYS}.set);\n`],
    ["by a name of the prototype", `const its: any = Map.prototype;\nits.set = ${SAYS}.set;\n`],
    ["by a pattern", `const { prototype } = Map;\nObject.assign(prototype, ${SAYS});\n`],
    ["by a name of `Map`", `const Kept = Map;\nObject.assign(Kept.prototype, ${SAYS});\n`],
    ["by `globalThis`", `Object.assign(globalThis.Map.prototype, ${SAYS});\n`],
    ["by the text of its name", `Object.assign(Map["prototype"], ${SAYS});\n`],
    ["by a map's own", `Object.assign(Object.getPrototypeOf(new Map()), ${SAYS});\n`],
    ["by the prototype of a list's, which a map has too", `Object.assign(Object.getPrototypeOf(Object.getPrototypeOf([])), ${SAYS});\n`],
    ["by one that is called a list", `Object.assign(Object.getPrototypeOf(new Map() as unknown as unknown[]), ${SAYS});\n`],
    ["by `__proto__`", `Object.assign((new Map() as any).__proto__, ${SAYS});\n`],
    ["by the constructor of a map", `Object.assign((new Map() as any).constructor.prototype, ${SAYS});\n`],
    ["by a function that is given it", `const swap = (its: any) => { its.set = ${SAYS}.set; };\nswap(Map.prototype);\n`],
  ])("a method of every `Map` that is changed %s: the cache stays, and says so", async (_, swaps) => {
    for (const load of [sluices(), PLAIN]) {
      const { isSync, said } = await converted(swaps + ONCE + load + wet() + WRITES);
      expect(isSync).toBe(false);
      expect(said.join("\n")).toMatch(/the app may have changed what every `Map` does \(b\.ts:\d+\)/);
    }
  });

  it.each<[string, string]>([
    ["a method of it that is called", "export const has = (all: object, k: string): boolean => Map.prototype.has.call(all, k);\n"],
    ["what a list has", "Object.assign(Object.getPrototypeOf([]), { last(this: unknown[]) { return this[this.length - 1]; } });\n"],
    ["which one an object has", "export const isPlain = (x: object): boolean => { const its = Object.getPrototypeOf(x); return its === null || its === Object.prototype; };\n"],
    ["that of a class of the app", 'export class Dry extends Error { constructor() { super("dry"); Object.setPrototypeOf(this, Dry.prototype); } }\n'],
    ["that of another of the language", 'Object.assign(String.prototype, { asked: 1 });\n'],
    ["an object that is made of one", "export const like = (x: object): object => Object.create(Object.getPrototypeOf(x));\n"],
  ])("a prototype that is only read, %s: converts", async (_, reads) => {
    expect(await converted(reads + APP + WRITES)).toEqual({ isSync: true, said: [] });
  });

  // In Convex the first to fail in time is heard of, and once synchronous the first of the list.
  const FAILS = ONCE + sluices().replaceAll("true; return;", "true; throw new Error(d._id);") + wet();
  const errors = async (source: string) => {
    const { r } = await app(`memo-locals-${++n}`, HEAD + source, {}, true);
    return { isSync: /^export const f = \w+\(\{.*handler: \(ctx/m.test(r.outputs["b.ts"]!), told: r.findings.filter((x) => x.code === "parallel-errors").map((x) => x.message) };
  };
  it.each<[string, string]>([
    ["the handler", f("f", "query", "try { return await wetOf(ctx, id, asked); } catch (e) { return (e as Error).message; }")],
    ["a `.catch` of the handler", f("f", "query", "return await wetOf(ctx, id, asked).catch((e) => (e as Error).message);")],
    ["a function that the handler calls", `async function said(ctx: Any, id: Id<"docs">, asked: Asked) { try { return await wetOf(ctx, id, asked); } catch (e) { return String(e); } }\n${f("f", "query", "return await said(ctx, id, asked);")}`],
  ])("two that may fail in a load, whose error %s looks at: an item says where", async (_, source) => {
    const { isSync, told } = await errors(FAILS + source);
    expect(isSync).toBe(true);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/`docs\(\)` and `audits\(\)` may both fail, and the error is looked at \(b\.ts:\d+\)/);
  });
  it.each<[string, string]>([
    ["nobody catches", f("f", "query", "return await wetOf(ctx, id, asked);")],
    ["is caught and not looked at", f("f", "query", 'try { return await wetOf(ctx, id, asked); } catch { return "none"; }')],
  ])("two that may fail in a load, whose error %s: no item", async (_, source) => {
    expect(await errors(FAILS + source)).toEqual({ isSync: true, told: [] });
  });

  it.each<[string, string]>([
    ["by a name that has another value later", PUT("let k = key; const started = load(); held.set(k, started); k = \"\"; return started;")],
    ["by a member of an object", PUT("const by = { key }; const started = load(); held.set(by.key, started); return started;")],
    ["by what a function gives", PUT("const started = load(); held.set(String(key), started); return started;")],
    ["and then another thing", PUT("const started = load(); held.set(key, started); held.delete(\"\"); return started;")],
  ])("a load that is put there %s: stays", async (_, once) => {
    expect((await converted(once + sluices() + wet() + WRITES)).isSync).toBe(false);
  });
});

function PUT(body: string): string {
  return ONCE.replace(/ {2}const started[^]*return started;/, `  ${body}`);
}
