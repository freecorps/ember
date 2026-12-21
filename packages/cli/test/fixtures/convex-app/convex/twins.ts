// #238 items 5 and 7: queries and mutations calling helpers that actions call too, and WebCrypto helpers.
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { callerToken, requireCaller, signBody, tokenHash } from "./lib/session";

export const whoami = query({
  args: {},
  handler: async (ctx) => await callerToken(ctx),
});

export const stamp = mutation({
  args: { id: v.id("notes") },
  handler: async (ctx, { id }) => {
    const token = await requireCaller(ctx);
    const note = await ctx.db.get(id);
    if (!note) return null;
    const [hash, mac] = await Promise.all([tokenHash(token), signBody("fixture-secret", note.body)]);
    await ctx.db.patch(id, { views: note.views + 1n });
    return { hash, mac };
  },
});

export const tokenOf = action({
  args: {},
  handler: async (ctx) => {
    const token = await requireCaller(ctx);
    return await tokenHash(token);
  },
});
