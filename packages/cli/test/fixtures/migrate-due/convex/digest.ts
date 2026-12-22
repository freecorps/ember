import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";

export const send = internalAction({
  args: { orgId: v.id("orgs") },
  handler: async (_ctx, { orgId }) => {
    await fetch(`https://mail.example.com/digest/${orgId}`);
  },
});

// The fan-out: a scheduled action per tenant.
export const all = internalMutation({
  args: {},
  handler: async (ctx) => {
    const orgs = await ctx.db.query("orgs").collect();
    await Promise.all(orgs.map((org) => ctx.scheduler.runAfter(0, internal.digest.send, { orgId: org._id })));
  },
});

// In pages, going on by itself.
export const weekly = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    const result = await ctx.db.query("orgs").paginate({ cursor: cursor ?? null, numItems: 50 });
    for (const org of result.page) await ctx.scheduler.runAfter(0, internal.digest.send, { orgId: org._id });
    if (!result.isDone) await ctx.scheduler.runAfter(0, internal.digest.weekly, { cursor: result.continueCursor });
  },
});
