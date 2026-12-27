// A generic helper that keeps values, not Promises, in the `Map` it is given (`cache: Map<K, V>`): `V` says nothing of it, so
// each call and each place that fills such a map is asked.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

type App = Awaited<ReturnType<typeof app>>;
const isAsync = (a: App, name: string) => a.r.outputs["b.ts"]!.split(`export const ${name} =`)[1]!.slice(0, 200).includes("async (ctx");
const said = (a: App) => a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join("\n");

const MEMOIZE = `async function memoize<K, V>(cache: Map<K, V>, key: K, read: () => Promise<V>) {
  const hit = cache.get(key);
  if (hit !== undefined || cache.has(key)) return hit as V;
  const value = await read();
  cache.set(key, value);
  return value;
}
`;
const HELPERS = `${HEAD}import type { Doc, Id } from "./_generated/dataModel";
${MEMOIZE}type Kept = { docs: Map<string, Doc<"docs"> | null> };
const none = (): Kept => ({ docs: new Map() });
async function docOf(ctx: QueryCtx, kept: Kept, id: Id<"docs">) { return await memoize(kept.docs, id, async () => await ctx.db.get(id)); }
async function noted(ctx: MutationCtx, kept: Map<string, string>, by: string) { return await memoize(kept, by, async () => { await ctx.db.insert("audit", { by }); return by; }); }
async function kept2<K, V>(all: Map<K, V>, key: K, read: () => Promise<V>) { return await memoize(all, key, read); }
`;
const mutations = (all: Record<string, string>) => Object.entries(all).map(([k, body]) => `export const ${k} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`).join("");
const TURNS: Record<string, string> = {
  twice: "const kept = none(); const d = await docOf(ctx, kept, id); const e = await docOf(ctx, kept, id); return [d?.body, e?.body, kept.docs.size];",
  gone: "const kept = none(); await ctx.db.delete(id); const d = await docOf(ctx, kept, id); const e = await docOf(ctx, kept, id); return [d, e, kept.docs.has(id)];",
  loop: "const kept = none(); const out: string[] = []; for (const x of [id, id]) { const d = await docOf(ctx, kept, x); if (d) out.push(d.body); } await ctx.db.insert('audit', { by: String(kept.docs.size) }); return out;",
  noted1: "const kept = new Map<string, string>(); await noted(ctx, kept, 'a'); await noted(ctx, kept, 'a'); await noted(ctx, kept, 'b'); return kept.size;",
  handedOn: "const kept = new Map<string, number>(); const one = async () => { await ctx.db.insert('audit', { by: 'n' }); return 0; }; await kept2(kept, 'n', one); return await kept2(kept, 'n', one);",
  filled: "const kept = new Map([['a', 'z']]); await noted(ctx, kept, 'a'); kept.set('b', 'y'); return [await noted(ctx, kept, 'a'), await noted(ctx, kept, 'b')];",
};
/** Beside one another each loads for itself in Convex: once synchronous the second would have what the first loaded. */
const BESIDE: Record<string, string> = {
  writes: "const kept = new Map<string, string>(); await Promise.all([noted(ctx, kept, 'a'), noted(ctx, kept, 'a')]); return kept.size;",
  writesInMap: "const kept = new Map<string, string>(); await Promise.all(['a', 'a'].map((x) => noted(ctx, kept, x))); return kept.size;",
  counts: "const kept = none(); let n = 0; const one = async () => await memoize(kept.docs, id, async () => { n += 1; return await ctx.db.get(id); }); await Promise.all([one(), one()]); return n;",
  startedFirst: "const kept = new Map<string, string>(); const p = noted(ctx, kept, 'a'); const q = noted(ctx, kept, 'a'); await p; await q; return kept.size;",
};

describe("a helper that keeps values in the Map it is given", () => {
  let a: App;
  beforeAll(async () => void (a = await app("value-maps", HELPERS + mutations({ ...TURNS, ...BESIDE }), {})), 120_000);

  it("converts, and answers and writes the same, called one after another", async () => {
    for (const name of Object.keys(TURNS)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(holes(await compare(a, Object.keys(TURNS).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  });
  it.each(Object.keys(BESIDE))("stays async where two of them go on by turns: %s", (name) => {
    expect(isAsync(a, name)).toBe(true);
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.message.startsWith(`mutation ${name} `))).toHaveLength(1);
  });
});

// (Each helper of `HELPERS` that hands on a map is called: one that is not would keep `memoize` async by itself.)
const ONE = mutations({ one: "const kept = none(); const d = await docOf(ctx, kept, id); return d?.body;", handedOn: TURNS.handedOn! });
const MAY_BE_PROMISE: Record<string, string> = {
  "a call gives a Map of Promises": "async function late(ctx: QueryCtx, all: Map<string, Promise<number>>) { return await memoize(all, 'a', async () => Promise.resolve(1)); }",
  "a call gives a Map of anything": "async function late(ctx: QueryCtx, all: Map<string, any>) { return await memoize(all, 'a', async () => 1); }",
  "a call gives a Map that is not known": "async function late(ctx: QueryCtx, all: any) { return await memoize(all, 'a', async () => 1); }",
  "a call of what hands it on gives one of Promises": "async function on<K, V>(all: Map<K, V>, key: K, read: () => Promise<V>) { return await memoize(all, key, read); }\nasync function late(ctx: QueryCtx, all: Map<string, Promise<number>>) { return await on(all, 'a', async () => Promise.resolve(1)); }",
  "such a Map is filled with a Promise by a cast": "function fill(ctx: QueryCtx, kept: Kept, id: Id<'docs'>) { kept.docs.set(id, ctx.db.get(id) as any); }",
  "such a Map is filled with anything": "function fill(ctx: QueryCtx, kept: Kept, x: any) { kept.docs.set('a', x); }",
  "one is made with what is not known": "const made = (x: any): Kept => ({ docs: new Map<string, Doc<'docs'> | null>(x) });",
  "a helper fills any Map with what it is given": "function put<K, V>(all: Map<K, V>, key: K, v: V) { all.set(key, v); }",
  "what sets it is taken away from it": "function fill(kept: Kept) { return kept.docs.set.bind(kept.docs); }",
  "one that takes both fills it": "function put(all: Map<string, Doc<'docs'> | null | Promise<Doc<'docs'> | null>>, ctx: QueryCtx, id: Id<'docs'>) { all.set(id, ctx.db.get(id)); }",
  "one whose type may have a `then` fills it": "function put<T extends { then?: unknown }>(all: Map<string, T>, v: T) { all.set('a', v); }",
  "the function is given away": "export const all = { memoize };",
};
describe("a helper of which a Map may hold a Promise", () => {
  it("converts with nothing beside it", async () => expect(isAsync(await app("value-maps-one", `${HELPERS}${ONE}`, {}, true), "one")).toBe(false), 60_000);
  it.each(Object.keys(MAY_BE_PROMISE))("stays async: %s", async (name) => {
    const a = await app(`value-maps-${Object.keys(MAY_BE_PROMISE).indexOf(name)}`, `${HELPERS}${ONE}${MAY_BE_PROMISE[name]}\n`, {}, true);
    expect(said(a)).toMatch(/memoize` \(b\.ts:\d+\), which stays async because it uses `hit !== undefined`/);
    expect(isAsync(a, "one")).toBe(true);
  }, 60_000);
  it("stays async where it keeps what it does not wait for", async () => {
    const a = await app("value-maps-own", `${HELPERS.replace("const value = await read();", "const value = read() as V;")}${ONE}`, {}, true);
    expect(isAsync(a, "one")).toBe(true);
  }, 60_000);
});

/** Generic helpers with a `Map` of their own, beside one that keeps values in what it is given. */
const shelved = (constraint: string, rest = "return [...byId.values()];") => `function shelved<T${constraint}>(own: T[], more: T[], idOf: (row: T) => string) {
  const byId = new Map<string, T>();
  for (const row of [...own, ...more]) byId.set(idOf(row), row);
  ${rest}
}
`;
const OWN_MAPS: Record<string, string> = {
  // By what `T` has to have.
  "rows, in a map that is returned": shelved(" extends { _id: string }", "return byId;"),
  "rows of a member that says nothing": shelved(" extends { _id: unknown }", "return byId;"),
  "rows of one of two kinds": shelved(" extends { isbn: string } | { shelf: number; note?: string }", "return byId;"),
  "a T of a T that asks for it": shelved(" extends U, U extends { _id: string }", "return byId;"),
  "rows that are looked for": "async function picked<T extends { _id: unknown }>(rows: object[], pick: (all: Map<string, T>) => Promise<T[]>) {\n  const byId = new Map<string, T>();\n  for (const row of rows) { const it = row as T | null; if (it && typeof it._id === 'string') byId.set(it._id, it); }\n  return await pick(byId);\n}",
  "rows, by a list of pairs": "const byIdOf = <T extends { _id: string }>(rows: T[]) => new Map(rows.map((row) => [row._id, row] as const));",
  // By where the map goes: nowhere.
  "anything, in a map of its own": shelved(""),
  "anything, in a map that is gone over": shelved("", "byId.delete('a'); const out: T[] = []; for (const [k, row] of byId) if (byId.has(k) && byId.size) out.push(row, ...[...byId].map((x) => x[1])); return out;"),
  "anything, in a map that its callbacks use": shelved("", "own.forEach((row) => { byId.set('b', row); }); return () => byId.get('b');"),
  "Promises, in a map of its own": "async function both(ctx: QueryCtx, ids: Id<'docs'>[]) { const byId = new Map<string, any>(); for (const id of ids) byId.set(id, ctx.db.get(id)); return await Promise.all([...byId.values()]); }",
};
const LEAVES: Record<string, string> = {
  "a T of any kind, returned": shelved("", "return byId;"),
  "a T that may have a `then`": shelved(" extends { _id: string; then?: unknown }", "return byId;"),
  "a T of optional members alone": shelved(" extends { _id?: string; note?: string }", "return byId;"),
  "a T of any": shelved(" extends any", "return byId;"),
  "a T of unknown": shelved(" extends unknown", "return byId;"),
  "a T of {}": shelved(" extends {}", "return byId;"),
  "a T of object": shelved(" extends object", "return byId;"),
  "a T that asks for what each object has": shelved(" extends { toString(): string }", "return byId;"),
  "a T that asks for what a Promise has": shelved(" extends { finally: unknown }", "return byId;"),
  "a T of which one part is a Promise's": shelved(" extends { _id: string } | Promise<unknown>", "return byId;"),
  "a T of which one part says nothing": shelved(" extends { _id: string } | { note?: string }", "return byId;"),
  "a T that is cast to a Promise": "const byIdOf = <T extends { _id: string }>(rows: T[]) => new Map<string, T>(rows.map((row) => [row._id, row as T & Promise<unknown>] as const));",
  "given to another": `function look(all: unknown) { return all; }\n${shelved("", "return look(byId);")}`,
  "given to the helper": "async function shelved<T>(rows: T[], read: () => Promise<T>) { const byId = new Map<string, T>(); for (const row of rows) byId.set('a', row); return await memoize(byId, 'a', read); }",
  "kept in an object": shelved("", "return { byId };"),
  "kept under another name": shelved("", "const other = byId; return other.size;"),
  "in a function that leaves": shelved("", "return () => byId;"),
  "given by its set": shelved("", "return byId.set('a', own[0]!);"),
  "given by its forEach": shelved("", "byId.forEach((_row, _k, all) => void console.log(all)); return byId.size;"),
  "in a `let`": shelved("").replace("const byId", "let byId"),
  "of the module": "const byId = new Map<string, unknown>();\nfunction put(x: unknown) { byId.set('a', x); }",
};
describe("a Map of another function's own", () => {
  it("does not count where it holds rows, or never leaves", async () => {
    const all = Object.values(OWN_MAPS).map((text, i) => text.replace(/\b(shelved)\b/g, `$1${i}`)).join("\n");
    const a = await app("value-maps-beside", `${HELPERS}${all}\n${mutations(TURNS)}`, {});
    for (const name of Object.keys(TURNS)) expect([name, isAsync(a, name)]).toEqual([name, false]);
    expect(holes(await compare(a, Object.keys(TURNS).map((fn) => ({ fn, kind: "mutation" as const })), ["ana"]))).toEqual({});
  }, 120_000);
  it.each(Object.keys(LEAVES))("counts: %s", async (name) => {
    const a = await app(`value-maps-leaves-${Object.keys(LEAVES).indexOf(name)}`, `${HELPERS}${ONE}${LEAVES[name]}\n`, {}, true);
    expect(said(a)).toMatch(/memoize` \(b\.ts:\d+\), which stays async because it uses `hit !== undefined`/);
    expect(isAsync(a, "one")).toBe(true);
  }, 60_000);
});
