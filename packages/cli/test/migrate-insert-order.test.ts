// Calls of one `Promise.all` that insert into one table (#653): in Convex they go on by turns, so the rows may be made in another
// order than once the calls are synchronous. Each is run as it was written and converted: it has an item to review where that order
// is another one, and none where it is the same.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

const HELPERS = `const triggers = new Triggers<any>();
triggers.register("docs", async (ctx, change) => { if (change.operation === "insert") await ctx.db.insert("audit", { by: "trigger " + (change.newDoc as { body: string }).body }); });
const guarded = customMutation(mutation, customCtx(triggers.wrapDB as never));
const note = async (ctx: MutationCtx, by: string) => { await ctx.db.insert("audit", { by }); };
const noteLate = async (ctx: MutationCtx, id: Id, by: string) => { await ctx.db.get(id); await ctx.db.insert("audit", { by }); };
const noteTwice = async (ctx: MutationCtx, by: string) => { await ctx.db.insert("audit", { by }); await ctx.db.insert("audit", { by: by + "!" }); };
const bodyOf = async (ctx: MutationCtx, id: Id) => { const d = await ctx.db.get(id); return d ? d.body : "none"; };
const mayRead = async (ctx: MutationCtx, id: Id, by: string) => { if (by === "x") return "none"; const d = await ctx.db.get(id); return d ? d.body : "none"; };
`;
type Row = readonly [what: string, body: string];
/** The order is another one. */
const OTHER: readonly Row[] = [
  ["a trigger inserts what another call inserts itself", `await Promise.all([ctx.db.insert("docs", { body: "a" }), ctx.db.insert("audit", { by: "b" })]);`],
  ["the same, in a function that is given the other", `await Promise.all([ctx.db.insert("docs", { body: "a" }), note(ctx, "b")]);`],
  ["one waits before it does", `await Promise.all([noteLate(ctx, id, "a"), note(ctx, "b")]);`],
  ["one inserts twice", `await Promise.all([noteTwice(ctx, "a"), note(ctx, "b")]);`],
  ["a list beside a call", `await Promise.all([...["a", "c"].map((x) => noteLate(ctx, id, x)), note(ctx, "b")]);`],
  ["each of a list inserts twice", `await Promise.all(["a", "b"].map((x) => noteTwice(ctx, x)));`],
  ["each of a list inserts in a loop", `await Promise.all(["a", "b"].map(async (x) => { for (const y of ["1", "2"]) await ctx.db.insert("audit", { by: x + y }); }));`],
  ["some of a list wait for a load, and others have it in a cache", `const cache = new Map<string, Promise<string>>(); const known = (k: string) => { const hit = cache.get(k); if (hit) return hit; const load = bodyOf(ctx, id); cache.set(k, load); return load; };
await known("b"); await Promise.all(["a", "b"].map(async (x) => { const body = await known(x); await ctx.db.insert("audit", { by: x + body }); }));`],
  ["some of a list wait in a branch", `await Promise.all(["a", "b"].map(async (x) => { if (x === "a") await ctx.db.get(id); await ctx.db.insert("audit", { by: x }); }));`],
  ["some of a list wait in a helper that ends sooner", `await Promise.all(["a", "x"].map(async (x) => { const body = await mayRead(ctx, id, x); await ctx.db.insert("audit", { by: x + body }); }));`],
  ["each of a list inserts, and a trigger of what it writes does", `await Promise.all(["a", "b"].map(async (x) => { await ctx.db.insert("docs", { body: x }); for (let i = 0; i < 4; i++) await ctx.db.get(id); await ctx.db.insert("audit", { by: x }); }));`],
];
const SAME: readonly Row[] = [
  ["each inserts at once", `await Promise.all([ctx.db.insert("audit", { by: "a" }), ctx.db.insert("audit", { by: "b" })]);`],
  ["the first does it at once", `await Promise.all([ctx.db.insert("audit", { by: "a" }), noteLate(ctx, id, "b")]);`],
  ["the first does it at once, in a function", `await Promise.all([note(ctx, "a"), noteLate(ctx, id, "b")]);`],
  ["both are of one function", `await Promise.all([noteLate(ctx, id, "a"), noteLate(ctx, id, "b")]);`],
  ["both write a table with triggers", `await Promise.all([ctx.db.insert("docs", { body: "a" }), ctx.db.insert("docs", { body: "b" })]);`],
  ["they insert into two tables", `await Promise.all([noteLate(ctx, id, "a"), ctx.db.get(id)]);`],
  ["each of a list waits as often", `await Promise.all(["a", "b"].map(async (x) => { const d = await ctx.db.get(id); await ctx.db.insert("audit", { by: x + d!.body }); }));`],
  ["each of a list waits for a helper that waits as often", `await Promise.all(["a", "b"].map(async (x) => { const body = await bodyOf(ctx, id); await ctx.db.insert("audit", { by: x + body }); }));`],
  ["each of a list, by a function", `await Promise.all(["a", "b"].map((x) => noteLate(ctx, id, x)));`],
  ["one of a list may have nothing to do", `await Promise.all(["a", "x", "b"].map(async (x) => { const d = await ctx.db.get(id); if (x === "x") return; await ctx.db.insert("audit", { by: x + d!.body }); }));`],
  ["one after the other", `await ctx.db.insert("docs", { body: "a" }); await ctx.db.insert("audit", { by: "b" });`],
];

describe.each([
  ["another", OTHER, true],
  ["the same", SAME, false],
] as const)("rows that the calls of a Promise.all insert, in %s order", (which, cases, isItem) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app(`insert-order-${which.replace(/\W+/g, "-")}`, `${HEAD}import type { Id as IdOf } from "./_generated/dataModel";\ntype Id = IdOf<"docs">;\n${HELPERS}${cases.map(([, body], i) => `export const add${i} = guarded({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx, { id }: { id: Id }) => { ${body} } });\n`).join("")}`);
    out = await compare(a, cases.map((_, i) => ({ fn: `add${i}`, kind: "mutation" as const })), ["ana"]);
  });
  it.each(cases.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    const { original, converted, wrote } = out[`add${i}`]!;
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(` add${i} `))).toEqual([]);
    expect(converted).toEqual(original);
    // The same rows, in the order that the item says or in the same.
    const sorted = (rows: object[]) => rows.map((x) => JSON.stringify(x)).sort();
    expect(!!wrote).toBe(isItem);
    if (wrote) for (const t of ["docs", "audit"] as const) expect(sorted(wrote.have[t])).toEqual(sorted(wrote.want[t]));
    const items = a.r.findings.filter((f) => f.code === "parallel-writes" && f.message.startsWith(`add${i}: `) && f.message.includes("insert into")).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringContaining("insert into `audit`")] : []);
  });
});
