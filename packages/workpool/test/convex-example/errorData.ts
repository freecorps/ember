// https://github.com/get-convex/workpool/blob/e0823770a390ea74543ca310fa95eb64df591b17/example/convex/errorData.ts (@convex-dev/workpool 0.5.1)
// by Convex, Inc., Apache License 2.0 (./LICENSE). Changed: the imports, and no async/await in queries and mutations
// (they are synchronous, PLAN D6; `ember migrate convex` does that). ../convex-example.test.ts checks that.
import { vOnCompleteArgs } from "../../src/convex.ts";
import { v } from "@freecorps/ember-server";
import { ConvexError, type Value } from "./errors.ts";
import { internal } from "./_generated/api.ts";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server.ts";

const args = { data: v.any() };
const fail = (_ctx: unknown, { data }: { data: Value }): never => {
  throw new ConvexError(data);
};

export const failingQuery = internalQuery({
  args,
  returns: v.null(),
  handler: fail,
});
export const failingMutation = internalMutation({
  args,
  returns: v.null(),
  handler: fail,
});
export const failingAction = internalAction({
  args,
  returns: v.null(),
  handler: async (ctx, args): Promise<never> => {
    await ctx.runMutation(internal.errorData.recordActionAttempt, {});
    return fail(ctx, args);
  },
});

export const recordActionAttempt = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => {
    ctx.db.insert("data", { misc: { kind: "attempt" } });
    return null;
  },
});

export const onComplete = internalMutation({
  args: vOnCompleteArgs(v.null()),
  returns: v.null(),
  handler: (ctx, { result }) => {
    ctx.db.insert("data", { misc: result });
    return null;
  },
});
