import { internalMutation } from "./_generated/server";

// The tenant is an equality, on the row of another table: the shard makes it redundant.
export const expire = internalMutation({
  args: {},
  handler: async (ctx) => {
    const orgs = await ctx.db.query("orgs").collect();
    for (const org of orgs) {
      const invites = await ctx.db
        .query("invites")
        .withIndex("by_org_status_expires", (q) => q.eq("orgId", org._id).eq("status", "pending").gt("expiresAt", 0).lt("expiresAt", Date.now()))
        .collect();
      for (const { _id } of invites) await ctx.db.patch(_id, { status: "expired" });
      await ctx.db.patch(org._id, { lastSweepAt: Date.now() });
    }
  },
});
