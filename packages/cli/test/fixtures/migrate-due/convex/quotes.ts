import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";

// Shared by a cron (every org) and by an org's own page (its quotes): the argument picks the index.
export async function expireQuotes(ctx: MutationCtx, input: { orgId?: Id<"orgs">; limit: number }) {
  const all = ctx.db.query("quotes");
  const due = input.orgId
    ? all.withIndex("by_org_status_expiresAt", (q) => q.eq("orgId", input.orgId!).eq("status", "sent").lt("expiresAt", Date.now()))
    : all.withIndex("by_status_expiresAt", (q) => q.eq("status", "sent").lt("expiresAt", Date.now()));
  for (const quote of await due.take(input.limit)) await ctx.db.patch(quote._id, { status: "expired" });
}

export const expire = internalMutation({
  args: {},
  handler: async (ctx) => {
    await expireQuotes(ctx, { limit: 200 });
  },
});
