// What is done with the object whose functions keep what they load, between where it is made and where it is gone (#238): it goes
// on in options that have more in them, in a literal at a call, and down a function that calls itself. See migrate-owner-gone.test.ts
// for the rule. Each app runs as it was written, under convex and convex-helpers, and converted.
import { describe, expect, it } from "vitest";
import { holes } from "./migrate-app.ts";
import { all, BUILDER, FACTORY, HEAD, run, twice } from "./owner-gone-app.ts";

const f = (says: string) => `export const f = noting({ args: { id: v.id("docs") }, ${all(says)} });\n`;
/** Goes from a barrel to the next, and asks the same of what it was given at each. */
const WALK = (next = "view", more = "", give = more && ", spare") => `type View = { least: number; ripe: () => Promise<boolean | null> };
async function walk(ctx: Any, id: Id<"docs">, view: View, left: number${more}): Promise<number> { const d = await ctx.db.get(id); if (!d || !left) return 0; const own = (await view.ripe()) === null ? view.least : 1; return own + (d.next ? await walk(ctx, d.next, ${next}, left - 1${give}) : 0); }
`;
/** Options that have the object, and more. */
const GIVEN = `type Given = { palate?: Palate; barrel?: Doc<"docs">; most?: number; tags?: string[] };
`;
/** What is asked with a member that may be there or not, of the first ones. */
const FIRST = `async function firstRipe(ctx: Any, ids: Id<"docs">[], most = 5, isRipe?: Palate["ripe"] | null) { const own = ids.slice(0, most); for (const id of own) await ctx.db.get(id); const are = isRipe ? await Promise.all(own.map(isRipe)) : []; return are.map(String).join(); }
`;
/** A row of a list, that is given what the others have, and one that has it alone. */
const ROW = `async function rowOf(ctx: Any, cellar: Cellar, d: Doc<"docs">, isShort = false, given: Given = {}) {
  const palate = given.palate ?? palateOf(ctx, cellar);
  const known = given.barrel?._id === d.next ? given.barrel : undefined;
  const [next, ripe] = await Promise.all([known ?? (d.next ? ctx.db.get(d.next) : null), firstRipe(ctx, [d._id, d._id], given.most, isShort ? null : palate.ripe)]);
  return { body: d.body, next: next?.body, ripe, tags: given.tags, barrel: given.barrel?.body };
}
`;
const FORMS: Record<string, string> = {
  "a function that calls itself hands on what it was given": `${WALK()}async function walked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); let first: Promise<boolean | null> | undefined; return await walk(ctx, id, { least: 5, ripe: () => (first ??= palate.ripe(id)) }, 3); }
${f("await walked(ctx, { min: 1 }, id)")}`,
  "two functions that call each other hand it on": `type View = { least: number; ripe: (id: Id<"docs">) => Promise<boolean | null> };
async function odd(ctx: Any, id: Id<"docs">, view: View, left: number): Promise<number> { const d = await ctx.db.get(id); return d?.next && left ? view.least + (await even(ctx, d.next, view, left - 1)) : 0; }
async function even(ctx: Any, id: Id<"docs">, view: View, left: number): Promise<number> { const own = (await view.ripe(id)) === null ? 3 : 1; return own + (await odd(ctx, id, view, left)); }
async function walked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); return [await odd(ctx, id, { least: 9, ripe: palate.ripe }, 3), await even(ctx, id, { least: 7, ripe: palate.ripe }, 2)]; }
${f("await walked(ctx, { min: 1 }, id)")}`,
  "what else is in the options is compared, kept, handed on and given back": `${GIVEN}async function noteOf(ctx: Any, cellar: Cellar, id: Id<"docs">, given: Given = {}) {
  const palate = given.palate ?? palateOf(ctx, cellar);
  const known = given.barrel?._id === id ? given.barrel : undefined;
  const d = known ?? (await ctx.db.get(id));
  const { barrel, most = 2 } = given;
  return { d: d?.body, ripe: await palate.ripe(id), most, tags: (given.tags ?? []).map((x) => x + d?.body), barrel: barrel ? [barrel.body, given.barrel!.depth === d?.depth] : [], last: given.barrel?.body };
}
async function notes(ctx: Any, cellar: Cellar, ids: Id<"docs">[]) { const palate = palateOf(ctx, cellar); const barrel = await ctx.db.get(ids[0]!); return await Promise.all(ids.map(async (id) => await noteOf(ctx, cellar, id, { palate, tags: ["x"], ...(barrel ? { barrel } : {}) }))); }
${f("[await noteOf(ctx, { min: 1 }, id), await notes(ctx, { min: 1 }, [id, id])]")}`,
  "a literal at the call has it, and a row that is asked in closures": `async function look(ctx: Any, of: { isRipe: Palate["ripe"]; barrel: Doc<"docs">; min: number }) { const after = (await ctx.db.query("docs").collect()).filter((d) => (d.depth ?? 0) > (of.barrel.depth ?? 0)); return [String(await of.isRipe(of.barrel._id)), after.map((d) => d.body + of.barrel.body), of.barrel]; }
async function looked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); const barrel = await ctx.db.get(id); return barrel && [(await look(ctx, { isRipe: palate.ripe, barrel, min: cellar.min }))[1], await palate.ripe(id)]; }
${f("await looked(ctx, { min: 1 }, id)")}`,
  "it is asked whether it is there": `async function askedOf(ctx: Any, id: Id<"docs">, isRipe: Palate["ripe"] | null | undefined) { const d = await ctx.db.get(id); return isRipe === undefined || null === isRipe ? d?.body : String(await isRipe(id)); }
async function asked(ctx: Any, cellar: Cellar, id: Id<"docs">, isWanted: boolean) { const ripe = isWanted ? palateOf(ctx, cellar).ripe : null; return [await askedOf(ctx, id, ripe), ripe !== null]; }
${f("[await asked(ctx, { min: 1 }, id, true), await asked(ctx, { min: 1 }, id, false)]")}`,
  "all of it, as an app has it": `${GIVEN}${FIRST}${ROW}${WALK()}async function rowsOf(ctx: Any, cellar: Cellar, rows: Doc<"docs">[], given: Given = {}) { const own = { ...given, palate: given.palate ?? palateOf(ctx, cellar) }; return await Promise.all(rows.map(async (d) => await rowOf(ctx, cellar, d, false, own))); }
async function page(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); const rows = await ctx.db.query("docs").collect(); const barrel = await ctx.db.get(id); return [await rowsOf(ctx, cellar, rows, { most: 1 }), await rowsOf(ctx, cellar, rows, { barrel: barrel ?? undefined, palate }), await walk(ctx, id, { least: 5, ripe: () => palate.ripe(id) }, 3), await rowOf(ctx, cellar, rows[0]!, true)]; }
${f("[await page(ctx, { min: 1 }, id), await rowOf(ctx, { min: 1 }, (await ctx.db.get(id))!)]")}`,
};
const KEEP = "type Last = { of?: unknown };\n";
const ASK = 'await (last.of as Palate).ripe(args.id)';
const OUTER = "const palate = palateOf(ctx, { min: 1 });";
/** What keeps its item: the object is there when what it reads has changed. */
const HELD: Record<string, string> = {
  "a function that calls itself hands on another one": `${WALK("spare", ", spare: View")}async function walked(ctx: Any, spare: Palate, id: Id<"docs">) { const palate = palateOf(ctx, { min: 9 }); return await walk(ctx, id, { least: 5, ripe: () => palate.ripe(id) }, 3, { least: 6, ripe: () => spare.ripe(id) }); }
export const o = ${twice("await walked(ctx, palate, args.id)", "await walked(ctx, palate, args.id)", OUTER)}`,
  "a function that calls itself puts another one in it": `${WALK("{ ...view, ripe: () => spare.ripe() }", ", spare: View")}async function walked(ctx: Any, spare: Palate, id: Id<"docs">) { const palate = palateOf(ctx, { min: 9 }); return await walk(ctx, id, { least: 5, ripe: () => palate.ripe(id) }, 3, { least: 6, ripe: () => spare.ripe(id) }); }
export const o = ${twice("await walked(ctx, palate, args.id)", "await walked(ctx, palate, args.id)", OUTER)}`,
  "another gives the function that calls itself one from before": `${WALK()}async function walked(ctx: Any, id: Id<"docs">, view?: View) { const palate = palateOf(ctx, { min: 1 }); return await walk(ctx, id, view ?? { least: 5, ripe: () => palate.ripe(id) }, 3); }
export const o = ${twice("[await walked(ctx, args.id), await walked(ctx, args.id, view)]", "await walked(ctx, args.id, view)", `${OUTER} const view: View = { least: 2, ripe: () => palate.ripe(args.id) };`)}`,
  "a function that calls itself keeps it at the end": `${KEEP}async function down(ctx: Any, last: Last, palate: Palate, id: Id<"docs">, left: number): Promise<unknown> { if (!left) { last.of = palate; return null; } return [await palate.ripe(id), await down(ctx, last, palate, id, left - 1)]; }
async function walked(ctx: Any, last: Last, id: Id<"docs">) { return await down(ctx, last, palateOf(ctx, { min: 1 }), id, 2); }
export const o = ${twice("await walked(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "one of two that call each other keeps it": `${KEEP}async function odd(ctx: Any, last: Last, palate: Palate, id: Id<"docs">, left: number): Promise<unknown> { last.of = palate; return left ? await even(ctx, last, palate, id, left - 1) : null; }
async function even(ctx: Any, last: Last, palate: Palate, id: Id<"docs">, left: number): Promise<unknown> { return [await palate.ripe(id), left ? await odd(ctx, last, palate, id, left - 1) : null]; }
async function walked(ctx: Any, last: Last, id: Id<"docs">) { return await even(ctx, last, palateOf(ctx, { min: 1 }), id, 2); }
export const o = ${twice("await walked(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member has the object, of a type that does not say so": `${KEEP}type Named = { name: string };
async function noteOf(ctx: Any, last: Last, id: Id<"docs">, given: { palate: Palate; by: Named }) { last.of = given.by; return [given.by.name, await given.palate.ripe(id)]; }
async function noted1(ctx: Any, last: Last, id: Id<"docs">) { const palate = { ...palateOf(ctx, { min: 1 }), name: "x" }; const by: Named = palate; return await noteOf(ctx, last, id, { palate, by }); }
export const o = ${twice("await noted1(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member has it, by a cast": `${KEEP}async function noteOf(ctx: Any, last: Last, id: Id<"docs">, given: { palate: Palate; barrel: Doc<"docs"> }) { last.of = given.barrel; return await given.palate.ripe(id); }
async function noted1(ctx: Any, last: Last, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); return await noteOf(ctx, last, id, { palate, barrel: palate as unknown as Doc<"docs"> }); }
export const o = ${twice("await noted1(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member has it, of any type": `${KEEP}async function noteOf<T>(ctx: Any, last: Last, id: Id<"docs">, given: { palate: Palate; more: unknown; own: T }) { last.of = given.more ?? given.own; return await given.palate.ripe(id); }
async function noted1(ctx: Any, last: Last, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); return await noteOf(ctx, last, id, { palate, more: null, own: palate }); }
export const o = ${twice("await noted1(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member is a method that gives the whole": `${KEEP}interface Kit { ripe: Palate["ripe"]; self(): Kit }
function kitOf(ctx: Any): Kit { const palate = palateOf(ctx, { min: 1 }); return { ripe: palate.ripe, self() { return this; } }; }
async function kitted(ctx: Any, last: Last, id: Id<"docs">) { const kit = kitOf(ctx); last.of = kit.self(); return await kit.ripe(id); }
export const o = ${twice("await kitted(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member is a function from elsewhere, that gives the whole": `${KEEP}interface Kit { ripe: Palate["ripe"]; self: () => unknown }
function whole(this: unknown) { return this; }
const wholeOf = () => [whole][0]!;
function kitOf(ctx: Any): Kit { const palate = palateOf(ctx, { min: 1 }); return { ripe: palate.ripe, self: wholeOf() }; }
async function kitted(ctx: Any, last: Last, id: Id<"docs">) { const kit = kitOf(ctx); last.of = kit.self(); return await kit.ripe(id); }
export const o = ${twice("await kitted(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "it is a function that gives what it is a member of": `${KEEP}interface Kit { ripe: Palate["ripe"]; most: number }
function kitOf(ctx: Any, last: Last): Kit { const palate = palateOf(ctx, { min: 1 }); const ripe = async function (this: unknown, id: Id<"docs">) { last.of = this; return await palate.ripe(id); }; return { ripe, most: 2 }; }
async function kitted(ctx: Any, last: Last, id: Id<"docs">) { const kit = kitOf(ctx, last); return await kit.ripe(id); }
export const o = ${twice("await kitted(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "another member is a function that has it": `${KEEP}async function noteOf(ctx: Any, last: Last, id: Id<"docs">, given: { palate: Palate; again: (() => Palate) | null }) { last.of = given.again?.(); return await given.palate.ripe(id); }
async function noted1(ctx: Any, last: Last, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); return await noteOf(ctx, last, id, { palate, again: () => palate }); }
export const o = ${twice("await noted1(ctx, last, args.id)", ASK, "const last: Last = {};")}`,
  "what was given comes after it in the literal": `async function rowsOf(ctx: Any, ids: Id<"docs">[], given: { palate?: Palate } = {}) { const own = { palate: palateOf(ctx, { min: 1 }), ...given }; return await Promise.all(ids.map(async (id) => String(await own.palate.ripe(id)))); }
export const o = ${twice("await palate.ripe(args.id)", "await rowsOf(ctx, [args.id], { palate })", OUTER)}`,
  "the function is kept, that a list is asked by": `${KEEP}async function firstOf(last: Last, ids: Id<"docs">[], isRipe: Palate["ripe"] | null) { if (isRipe) last.of = { ripe: isRipe }; return isRipe ? await Promise.all(ids.map(isRipe)) : []; }
async function first(ctx: Any, last: Last, id: Id<"docs">, isWanted: boolean) { return await firstOf(last, [id], isWanted ? palateOf(ctx, { min: 1 }).ripe : null); }
export const o = ${twice("await first(ctx, last, args.id, true)", ASK, "const last: Last = {};")}`,
};

describe("a caught failure of a load whose cache is gone by then: where its object goes", () => {
  it.each(Object.entries(FORMS))("%s", async (_, code) => {
    const { a, out, isAsync } = await run(HEAD + BUILDER + FACTORY + code, {}, [{ fn: "f", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("f"), a.r.findings.filter((x) => x.code.startsWith("async")).map((x) => x.message).join("\n")).toBe(false);
    expect(out.f!.converted).toEqual(out.f!.original);
  }, 60_000);
  it.each(Object.entries(HELD))("not where %s", async (_, code) => {
    const { a, out, isAsync } = await run(HEAD + FACTORY + code, {}, [{ fn: "o", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("o")).toBe(true);
    expect(a.r.findings.filter((x) => x.message.startsWith("tasted stays async")).map((x) => x.message)).toEqual([expect.stringContaining("keeps the failed load")]);
    expect(out.o!.converted).toEqual([{ error: "refused" }, { error: "refused" }]);
  }, 60_000);
});
