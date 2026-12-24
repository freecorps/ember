import { fromAuth, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

// `fromAuth`: in the shard of whoever calls, and of nobody else.
export const mine = query({
  args: {},
  shard: { user: fromAuth("user") },
  handler: (ctx) => ctx.db.query("notes").collect(),
});

export const add = mutation({
  args: { text: v.string() },
  shard: { user: fromAuth("user") },
  handler: (ctx, { text }) => {
    ctx.db.insert("notes", { user: ctx.auth.getUserIdentity()!.subject, text });
  },
});
