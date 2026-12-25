// `ember migrate convex` (#245): a load that is started once and kept, whose result may be `undefined`:
//
//   const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
//
// The Promise says that it was loaded. A result does not, so it is kept in an object: `(p ??= { value: load() }).value`. Each form
// that converts is run as it was written and converted; each other way to write it has an item.
import { beforeAll, describe, expect, it } from "vitest";
import { type App, app, type Call, compare, HEAD, holes } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const COMMON = `type Id = any;
/** One that notes each time that it runs, and may find nothing. */
async function bodyOf(ctx: MutationCtx, id: Id | null, by: string): Promise<string | undefined> { await ctx.db.insert("audit", { by }); return id ? ((await ctx.db.get(id)) as any)?.body : undefined; }
async function note(ctx: MutationCtx, by: string): Promise<void> { await ctx.db.insert("audit", { by }); }
async function noted(ctx: QueryCtx): Promise<number> { return (await ctx.db.query("audit").collect()).length; }
`;
const ONCE = "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };\n";
interface Case { once?: string; more?: string; body: string }
const CONVERTED: Record<string, Case> = {
  "that finds nothing, asked twice": { body: "const b = once(() => bodyOf(ctx, null, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "that finds something": { body: "const b = once(() => bodyOf(ctx, id, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "that gives nothing": { body: "const b = once(() => note(ctx, 'a')); await b(); await b(); return await noted(ctx);" },
  "that is not asked": { body: "const b = once(() => note(ctx, 'a')); if (!id) await b(); return await noted(ctx);" },
  "with a write before it is asked again": { body: "const b = once(() => bodyOf(ctx, id, 'a')); const was = await b(); await ctx.db.patch(id, { body: 'new' }); return [was, await b()];" },
  "of two, each with its own": { body: "const b = once(() => bodyOf(ctx, null, 'a')); const c = once(() => bodyOf(ctx, id, 'b')); return [await b(), await c(), await b(), await c(), await noted(ctx)];" },
  "of which one asks for the other": { body: "const b = once(() => bodyOf(ctx, null, 'a')); const n = once(async () => (await b())?.length); return [await n(), await b(), await n(), await noted(ctx)];" },
  "in a function with a name and a block": { once: "function once<T>(load: () => Promise<T>): () => Promise<T> { let p: Promise<T> | undefined; return () => { return p ??= load(); }; }\n", body: "const b = once(() => bodyOf(ctx, null, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "that is null at first, with `||=`": { once: "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | null = null; return () => (p ||= load()); };\n", body: "const b = once(() => bodyOf(ctx, null, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "that is waited for where it is kept": { once: "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return async () => await (p ??= load()); };\n", body: "const b = once(() => bodyOf(ctx, null, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "in the function that asks": { once: "", body: "let p: Promise<string | undefined> | undefined; const b = () => (p ??= bodyOf(ctx, null, 'a')); return [await b(), await b(), await noted(ctx)];" },
  "that is a member of what a factory gives": {
    more: "const deskOf = (ctx: MutationCtx, id: Id | null) => ({ body: once(() => bodyOf(ctx, id, 'a')), n: 1 });\nasync function twice(desk: ReturnType<typeof deskOf>) { return [await desk.body(), await desk.body()]; }\n",
    body: "const desk = deskOf(ctx, null); return [await twice(desk), await desk.body(), await noted(ctx)];",
  },
};
const rename = (code: string, i: number) => code.replace(/\b(once|deskOf|twice)\b/g, `$1${i}`);
const manualOf = (r: App["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.code}: ${f.message}`);
const see = ({ once = ONCE, more = "", body }: Case, name: string) => `${once}${more}export const ${name} = mutation({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx, { id }: { id: Id }) => { ${body} } });\n`;

describe("a load that is kept, whose result may be `undefined`", () => {
  const all = Object.values(CONVERTED);
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("once", HEAD + COMMON + all.map((c, i) => rename(see(c, `see${i}`), i)).join(""));
    out = await compare(a, all.map((_, i): Call => ({ fn: `see${i}`, kind: "mutation" })), [undefined]);
  }, 120_000);
  it("converts and says nothing", () => {
    expect(manualOf(a.r)).toEqual([]);
    expect(a.text.match(/\?\?= \{ value: |\|\|= \{ value: /g)).toHaveLength(all.length);
  });
  it.each(Object.keys(CONVERTED).map((name, i) => [name, i] as const))("is loaded once: %s", (_name, i) => {
    const got = out[`see${i}`]!;
    expect(got.original[0]).toHaveProperty("value");
    expect(holes({ [`see${i}`]: got })).toEqual({});
  });
});

const STAYS: Record<string, Case> = {
  "whose failure is caught by who asks": { body: "const b = once(() => bodyOf(ctx, id, 'a')); try { return await b(); } catch { return 'none'; }" },
  "whose failure is caught, and is asked for again": { body: "const b = once(() => bodyOf(ctx, id, 'a')); try { await b(); } catch { return await b(); } return 'none';" },
  "whose failure is caught by a handler": { body: "const b = once(() => bodyOf(ctx, id, 'a')); return await b().catch(() => 'none');" },
  "whose failure is caught by who calls the helper that asks": { more: "const deskOf = (ctx: MutationCtx, id: Id) => ({ body: once(() => bodyOf(ctx, id, 'a')), n: 1 });\nasync function twice(desk: ReturnType<typeof deskOf>) { return [await desk.body(), await desk.body()]; }\n", body: "const desk = deskOf(ctx, id); try { return await twice(desk); } catch { return 'none'; }" },
  "that comes back to itself": { body: "const b: () => Promise<string | undefined> = once(async (): Promise<string | undefined> => { const x = await bodyOf(ctx, id, 'a'); return x ? await b() : x; }); return await b();" },
  "that comes back to itself by another": { body: "const b: () => Promise<string | undefined> = once(async (): Promise<string | undefined> => (await bodyOf(ctx, id, 'a')) && (await c())); const c: () => Promise<string | undefined> = once(async (): Promise<string | undefined> => await b()); return await b();" },
  "that comes back in the function itself": { once: "", body: "let p: Promise<string | undefined> | undefined; const b = (): Promise<string | undefined> => (p ??= more()); const more = async (): Promise<string | undefined> => { const x = await bodyOf(ctx, id, 'a'); return x ? await b() : x; }; return await b();" },
  "that is asked whether it was started": { once: "", body: "let p: Promise<string | undefined> | undefined; const b = () => (p ??= bodyOf(ctx, null, 'a')); if (id) await b(); if (p) return 'asked'; return await b();" },
  "that is forgotten": { once: "", body: "let p: Promise<string | undefined> | undefined; const b = () => (p ??= bodyOf(ctx, null, 'a')); await b(); p = undefined; return await b();" },
  "that goes on while something else is written": { body: "const b = once(() => bodyOf(ctx, id, 'a')); const p = b(); await ctx.db.patch(id, { body: 'new' }); return [await p, await b()];" },
  "that is made as the module loads": { more: "const named = once(async (): Promise<string | undefined> => undefined);\n", body: "await note(ctx, 'a'); return await named();" },
  "that does I/O": { body: "const b = once(async () => { const r = await fetch('https://a.test'); return r.ok ? 'a' : undefined; }); await note(ctx, 'a'); return await b();" },
  "whose type has a name": { once: "type Loaded = Promise<string | undefined>;\n", body: "let p: Loaded | undefined; const b = () => (p ??= bodyOf(ctx, null, 'a')); return [await b(), await b()];" },
};
describe("has an item, and the mutation stays async", () => {
  it.each(Object.entries(STAYS))("%s", (_name, c) => {
    const r = migrateFiles({ "b.ts": `import { v } from "convex/values";\nimport { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";\n${COMMON}${see(c, "see")}` });
    expect(manualOf(r).join("\n")).toMatch(/mutation see stays async/);
    expect(r.outputs["b.ts"]).not.toContain("{ value: ");
  });
});
