import { internalMutation } from "./_generated/server";

// The plain case: the bound is a local initialized from Date.now().
export const expire = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("sessions")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(200);
    for (const row of rows) await ctx.db.delete(row._id);
  },
});
