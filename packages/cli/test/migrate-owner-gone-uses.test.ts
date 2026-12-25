// What is done with the object whose functions keep what they load, between where it is made and where it is gone (#238): it goes
// down a function that calls itself. See migrate-owner-gone.test.ts for the rule. Each app runs as it was written, under convex and convex-helpers, and converted.
import { describe, expect, it } from "vitest";
import { holes } from "./migrate-app.ts";
import { all, BUILDER, FACTORY, HEAD, run, twice } from "./owner-gone-app.ts";

const f = (says: string) => `export const f = noting({ args: { id: v.id("docs") }, ${all(says)} });\n`;
/** Goes from a barrel to the next, and asks the same of what it was given at each. */
const WALK = (next = "view", more = "", give = more && ", spare") => `type View = { least: number; ripe: () => Promise<boolean | null> };
async function walk(ctx: Any, id: Id<"docs">, view: View, left: number${more}): Promise<number> { const d = await ctx.db.get(id); if (!d || !left) return 0; const own = (await view.ripe()) === null ? view.least : 1; return own + (d.next ? await walk(ctx, d.next, ${next}, left - 1${give}) : 0); }
`;
const FORMS: Record<string, string> = {
  "a function that calls itself hands on what it was given": `${WALK()}async function walked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); let first: Promise<boolean | null> | undefined; return await walk(ctx, id, { least: 5, ripe: () => (first ??= palate.ripe(id)) }, 3); }
${f("await walked(ctx, { min: 1 }, id)")}`,
  "two functions that call each other hand it on": `type View = { least: number; ripe: (id: Id<"docs">) => Promise<boolean | null> };
async function odd(ctx: Any, id: Id<"docs">, view: View, left: number): Promise<number> { const d = await ctx.db.get(id); return d?.next && left ? view.least + (await even(ctx, d.next, view, left - 1)) : 0; }
async function even(ctx: Any, id: Id<"docs">, view: View, left: number): Promise<number> { const own = (await view.ripe(id)) === null ? 3 : 1; return own + (await odd(ctx, id, view, left)); }
async function walked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); return [await odd(ctx, id, { least: 9, ripe: palate.ripe }, 3), await even(ctx, id, { least: 7, ripe: palate.ripe }, 2)]; }
${f("await walked(ctx, { min: 1 }, id)")}`,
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
