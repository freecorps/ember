// The oracle of the codemod's tests itself: what a mutation undoes when one that it runs fails and it goes on.
import { expect, test } from "vitest";
import { oracle } from "./convex-oracle.ts";
import { app, compare, HEAD, outcome } from "./migrate-app.ts";

test("a mutation that fails undoes its own writes, and none of the one that runs it at the same time", async () => {
  const a = await app(
    "oracle-nested",
    `${HEAD}import { makeFunctionReference } from "convex/server";
export const failing = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { await ctx.db.insert("audit", { by: "nested" }); await ctx.db.patch(id, { body: "nested" }); for (let i = 0; i < 5; i++) await ctx.db.get(id); throw new Error("no"); } });
export const outer = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  try { await Promise.all([ctx.runMutation(makeFunctionReference<"mutation">("b:failing"), { id }), ctx.db.get(id).then(() => ctx.db.insert("audit", { by: "outer" }))]); } catch {}
  return [(await ctx.db.query("audit").collect()).map((x) => x.by), (await ctx.db.get(id))!.body];
} });
`,
  );
  const out = await compare(a, [{ fn: "outer", kind: "mutation" }]);
  expect(out.outer!.original).toEqual([{ value: [["outer"], "secret"] }, { value: [["outer"], "secret"] }]);
});

test("what a nested mutation left under way is undone with the one that ran it", async () => {
  const a = await app(
    "oracle-left",
    `${HEAD}import { makeFunctionReference } from "convex/server";
const call = (name: string) => makeFunctionReference<"mutation">("b:" + name);
export const inner = mutation({ args: {}, handler: async (ctx) => { void ctx.db.insert("audit", { by: "inner" }); return null; } });
export const later = mutation({ args: {}, handler: async (ctx) => { void ctx.db.query("audit").collect().then(() => ctx.db.insert("audit", { by: "later" })); return null; } });
export const middle = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { await ctx.runMutation(call(name), {}); throw new Error("no"); } });
export const outer = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => {
  for (const name of ["inner", "later"]) try { await ctx.runMutation(call("middle"), { name }); } catch {}
  for (let i = 0; i < 5; i++) await ctx.db.query("docs").collect();
  await ctx.runMutation(call("inner"), {});
  return (await ctx.db.query("audit").collect()).map((x) => x.by);
} });
`,
  );
  // Only the oracle is asked. In Ember `later` stays async, with an item, and each call of it is refused; what it started goes on
  // after that, and has no `ctx` to write with: a rejection that nothing awaits.
  expect(a.r.findings.filter((f) => f.code === "async-handler").map((f) => f.message)).toEqual([expect.stringMatching(/^mutation later stays async because it calls .* without waiting for it/)]);
  const original = await oracle(a.dir);
  for (const subject of [undefined, "ana"]) {
    const id = original.reset();
    expect(await outcome(() => original.call("outer", { id }, subject))).toEqual({ value: ["inner"] });
    expect(original.rows().audit).toEqual([expect.objectContaining({ by: "inner" })]);
  }
});
