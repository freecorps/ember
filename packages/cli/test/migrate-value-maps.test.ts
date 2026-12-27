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

const ONE = "export const one = mutation({ args: { id: v.id('docs') }, handler: async (ctx, { id }) => { const kept = none(); const d = await docOf(ctx, kept, id); return d?.body; } });\n";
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
  "the function is given away": "export const all = { memoize };",
};
describe("a helper of which a Map may hold a Promise", () => {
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
