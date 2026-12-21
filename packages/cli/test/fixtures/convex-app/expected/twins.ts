// #238 items 5 and 7: queries and mutations calling helpers that actions call too, and WebCrypto helpers.
import { v } from "@freecorps/ember-server";
import { action, mutation, query } from "./_generated/server";
import { callerToken, requireCaller, signBody, tokenHash, callerTokenSync, requireCallerSync } from "./lib/session";

export const whoami = query({
  args: {},
  handler: (ctx) => callerTokenSync(ctx),
});

export const stamp = mutation({
  args: { id: v.id("notes") },
  handler: (ctx, { id }) => {
    const token = requireCallerSync(ctx);
    const note = ctx.db.get(id);
    if (!note) return null;
    const [hash, mac] = [tokenHash(token), signBody("fixture-secret", note.body)];
    ctx.db.patch(id, { views: note.views + 1n });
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
