import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalMutation, mutation, query } from "./_generated/server";
import { seatsLeft } from "./lib/seats";

const limits = new RateLimiter(components.rateLimiter, { book: { kind: "fixed window", rate: 3, period: MINUTE } });
const pool = new Workpool(components.reminderPool, { maxParallelism: 2 });

export const list = query({
  args: { gym: v.string() },
  handler: async (ctx, { gym }) => {
    return await ctx.db
      .query("classes")
      .withIndex("by_gym", (q) => q.eq("gym", gym))
      .collect();
  },
});

export const left = query({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    const c = await ctx.db.get(classId);
    return c ? await seatsLeft(ctx, c) : 0;
  },
});

export const book = mutation({
  args: { classId: v.id("classes") },
  handler: async (ctx, { classId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError({ code: "SIGNED_OUT", message: "Sign in to book" });
    await limits.limit(ctx, "book", { key: identity.subject, throws: true });
    const c = await ctx.db.get(classId);
    if (!c) throw new ConvexError("NO_SUCH_CLASS");
    if ((await seatsLeft(ctx, c)) === 0) throw new ConvexError({ code: "FULL", message: `${c.name} is full` });
    const bookingId = await ctx.db.insert("bookings", { classId, userId: identity.subject });
    await pool.enqueueMutation(ctx, internal.classes.remind, { bookingId, text: `See you at ${c.name}` });
    return bookingId;
  },
});

export const remind = internalMutation({
  args: { bookingId: v.id("bookings"), text: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("reminders", args);
  },
});

export const cancelLater = mutation({
  args: { bookingId: v.id("bookings"), delayMs: v.number() },
  handler: async (ctx, { bookingId, delayMs }) => {
    await ctx.scheduler.runAfter(delayMs, internal.classes.cancel, { bookingId });
  },
});

export const cancel = internalMutation({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, { bookingId }) => {
    await ctx.db.delete(bookingId);
  },
});

export const names = action({
  args: { gym: v.string() },
  handler: async (ctx, { gym }): Promise<string[]> => {
    const classes: Array<{ name: string }> = await ctx.runQuery(internal.members.classesOf, { gym });
    return classes.map((c) => c.name);
  },
});
