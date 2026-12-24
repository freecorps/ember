import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { MAX_LENGTH } from "./limits";

export const list = query({
  args: { list: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("notes")
      .withIndex("by_list", (q) => q.eq("list", args.list))
      .collect();
  },
});

export const page = query({
  args: { list: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("notes")
      .withIndex("by_list", (q) => q.eq("list", args.list))
      .paginate(args.paginationOpts);
  },
});

export const add = mutation({
  args: { list: v.string(), text: v.string(), rank: v.number() },
  returns: v.id("notes"),
  handler: async (ctx, args) => {
    if (args.text.length > MAX_LENGTH) throw new ConvexError({ code: "too_long", max: MAX_LENGTH });
    return await ctx.db.insert("notes", { ...args, at: 1n });
  },
});

export const shout = action({
  args: { text: v.string() },
  returns: v.string(),
  handler: async (_ctx, args) => args.text.toUpperCase(),
});
