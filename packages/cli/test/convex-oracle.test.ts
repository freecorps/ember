// The oracle of the codemod's tests itself: what a mutation undoes when one that it runs fails and it goes on.
import { expect, test } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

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
