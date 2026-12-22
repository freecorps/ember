import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { DAY } from "./constants";

// Retention on the system index, in pages: it schedules itself to go on.
export const purge = internalMutation({
  args: {},
  handler: async (ctx) => {
    const { page, isDone } = await ctx.db
      .query("messages")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", Date.now() - 90 * DAY))
      .paginate({ cursor: null, numItems: 100 });
    for (const message of page) await ctx.db.delete(message._id);
    if (!isDone) await ctx.scheduler.runAfter(0, internal.messages.purge, {});
  },
});
