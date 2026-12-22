import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";

// A fan-out whose per-tenant function is a sweep: the sweep is what a due index replaces.
export const fanOut = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const org of await ctx.db.query("orgs").collect()) await ctx.scheduler.runAfter(0, internal.jobs.holds.release, { orgId: org._id });
  },
});
export const release = internalMutation({
  args: { orgId: v.id("orgs") },
  handler: async (ctx, { orgId }) => {
    const hold = await ctx.db
      .query("holds")
      .withIndex("by_org_until", (q) => q.eq("orgId", orgId).lte("until", Date.now()))
      .first();
    if (hold) await ctx.db.delete(hold._id);
  },
});
