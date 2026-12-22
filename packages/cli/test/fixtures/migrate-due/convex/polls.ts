import { internalMutation } from "./_generated/server";

// A full scan with the comparison in a filter.
export const close = internalMutation({
  args: {},
  handler: async (ctx) => {
    const polls = await ctx.db
      .query("polls")
      .filter((q) => q.and(q.eq(q.field("open"), true), q.lt(q.field("closesAt"), Date.now())))
      .collect();
    for (const poll of polls) await ctx.db.patch(poll._id, { open: false });
  },
});
