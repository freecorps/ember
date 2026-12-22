import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

// Two sweeps in one handler, the constant from the cron's arguments.
export const sweep = internalMutation({
  args: { ttl: v.number() },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - args.ttl;
    for await (const row of ctx.db.query("trash").withIndex("by_deleted", (q) => q.lt("deletedAt", cutoff))) await ctx.db.delete(row._id);
    const drafts = await ctx.db.query("drafts").withIndex("by_touched", (q) => q.lt("touchedAt", cutoff)).collect();
    await Promise.all(drafts.map(async (draft) => await ctx.db.delete(draft._id)));
  },
});
