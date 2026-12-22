import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";

export const due = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, { now }) => {
    return await ctx.db
      .query("reminders")
      .withIndex("by_sent_due", (q) => q.eq("sent", false).lte("dueAt", now))
      .take(50);
  },
});
export const markSent = internalMutation({
  args: { id: v.id("reminders") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { sent: true });
  },
});

// I/O per row: an action that reads the due rows through a query.
export const send = internalAction({
  args: {},
  handler: async (ctx) => {
    const reminders = await ctx.runQuery(internal.reminders.due, { now: Date.now() });
    for (const reminder of reminders) {
      await fetch("https://mail.example.com/send", { method: "POST", body: JSON.stringify({ to: reminder.userId }) });
      await ctx.runMutation(internal.reminders.markSent, { id: reminder._id });
    }
  },
});
