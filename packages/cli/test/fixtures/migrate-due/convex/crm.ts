import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";

export const orgIds = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("orgs").collect()).map((org) => org._id),
});
export const sync = internalAction({
  args: { orgId: v.id("orgs") },
  handler: async (_ctx, args) => {
    await fetch(`https://crm.example.com/${args.orgId}`);
  },
});

// From an action, over the ids a query returns.
export const syncAll = internalAction({
  args: {},
  handler: async (ctx) => {
    for (const orgId of await ctx.runQuery(internal.crm.orgIds, {})) await ctx.runAction(internal.crm.sync, { orgId });
  },
});
