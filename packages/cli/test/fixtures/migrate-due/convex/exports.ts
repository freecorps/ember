import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, timedMutation } from "./functions";

const pages = { cursor: v.optional(v.string()), cutoff: v.optional(v.number()) };

export const purge = internalMutation({
  args: pages,
  handler: async (ctx, args) => {
    const cutoff = args.cutoff ?? Date.now();
    const old = await ctx.db.query("exports").withIndex("by_expiresAt", (q) => q.lt("expiresAt", cutoff)).paginate({ cursor: args.cursor ?? null, numItems: 100 });
    for (const file of old.page) await ctx.db.delete(file._id);
    if (!old.isDone) await ctx.scheduler.runAfter(0, internal.exports.purge, { cursor: old.continueCursor, cutoff });
  },
});

export const purgeTimed = timedMutation({
  args: pages,
  handler: async (ctx, args) => {
    const cutoff = args.cutoff ?? Date.now();
    const old = await ctx.db.query("exports").withIndex("by_expiresAt", (q) => q.lt("expiresAt", cutoff)).collect();
    for (const file of old) await ctx.db.delete(file._id);
  },
});
