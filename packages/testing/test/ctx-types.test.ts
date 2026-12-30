/**
 * The `ctx` of `t.run`, of `emberTest` and of `convexTest`, goes to the app's own helpers, which take the `QueryCtx` and `MutationCtx` of
 * `_generated/server`: with the claims of `ember/auth.config.ts`, and with a copy of Better Auth's users or none (#1039). `tsgo` is the test.
 */
import { defineSchema, defineTable, v, type DataModelFromSchema, type GenericDataModel, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { convexTest } from "../src/convex-test.ts";
import { emberTest } from "../src/index.ts";

const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });
type Own = DataModelFromSchema<typeof schema>;
/** As codegen writes them (`_generated/claims.d.ts`). */
type Claims = { sid: string; email: string; org?: string; platformRole?: string | null };
type WithUsers = Own & { "auth:user": { document: { id: string; name: string } } & Omit<GenericDataModel[string], "document"> };

const notes = <DM extends Own>(ctx: { db: QueryCtx<DM, Claims>["db"] }) => (ctx as unknown as QueryCtx<Own>).db.query("notes").collect().length;
const read = (ctx: QueryCtx<Own, Claims>) => notes(ctx);
const write = (ctx: MutationCtx<Own, Claims>) => ctx.db.insert("notes", { text: ctx.auth.getUserIdentity()?.claims?.email ?? "nobody" });
const readWithUsers = (ctx: QueryCtx<WithUsers, Claims>) => ctx.auth.getUserIdentity()?.claims?.org ?? "none";

it("goes to the app's helpers, with typed claims", async () => {
  const t = emberTest({ schema, modules: {} });
  await t.run((ctx) => void write(ctx));
  expect(await t.run((ctx) => [read(ctx), readWithUsers(ctx)])).toEqual([1, "none"]);
  const c = convexTest(schema, {});
  await c.run((ctx) => void write(ctx));
  expect(await c.run((ctx) => [read(ctx), readWithUsers(ctx)])).toEqual([1, "none"]);
  expect(await c.query((ctx) => read(ctx))).toBe(1);
  await c.mutation((ctx) => void write(ctx));
  expect(await c.query((ctx) => read(ctx))).toBe(2);
});
