import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

function localHour(timeZone: string) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(Date.now()));
}

// The fan-out of a real app: every page of the tenants' settings, the ones to skip skipped in code, the tenant handed
// on by its key.
export const start = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { page, isDone, continueCursor } = await ctx.db.query("companySettings").paginate({ cursor: args.cursor ?? null, numItems: 100 });
    for (const settings of page) {
      if (!settings.briefing) continue;
      if (localHour(settings.timeZone) !== 8) continue;
      await ctx.scheduler.runAfter(0, internal.briefing.run, { companyId: settings.companyId, kind: "morning" });
    }
    if (!isDone) await ctx.scheduler.runAfter(0, internal.briefing.start, { cursor: continueCursor });
  },
});

// Reads several tables, all of them the tenant's own: not a read model.
export const run = internalMutation({
  args: { companyId: v.string(), kind: v.string() },
  handler: async (ctx, { companyId }) => {
    const settings = await ctx.db.query("companySettings").withIndex("by_company", (q) => q.eq("companyId", companyId)).unique();
    const invoices = await ctx.db.query("invoices").withIndex("by_company_at", (q) => q.eq("companyId", companyId)).collect();
    if (settings) await ctx.db.insert("briefings", { companyId, total: invoices.length });
  },
});

// Defensive: it deletes whatever is there. The `.unique()` above says that there is one.
export const removeSettings = internalMutation({
  args: { companyId: v.string() },
  handler: async (ctx, { companyId }) => {
    const all = await ctx.db.query("companySettings").withIndex("by_company", (q) => q.eq("companyId", companyId)).collect();
    for (const settings of all) await ctx.db.delete(settings._id);
  },
});
