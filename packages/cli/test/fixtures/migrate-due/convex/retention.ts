import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

export const deleteEvent = internalMutation({
  args: { id: v.id("events") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});

// In pages, with the first page's clock handed on: a cron that passes no cutoff sweeps up to now.
export const purgeEvents = internalMutation({
  args: { cursor: v.optional(v.string()), cutoff: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cutoff = args.cutoff ?? Date.now();
    const events = await ctx.db
      .query("events")
      .withIndex("by_start", (q) => q.lt("startsAt", cutoff))
      .paginate({ cursor: args.cursor ?? null, numItems: 100 });
    for (const event of events.page) await ctx.scheduler.runAfter(0, internal.retention.deleteEvent, { id: event._id });
    if (!events.isDone) await ctx.scheduler.runAfter(0, internal.retention.purgeEvents, { cursor: events.continueCursor, cutoff });
  },
});
