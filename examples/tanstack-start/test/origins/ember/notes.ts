import { defineErrors, fromAuth, v } from "@freecorps/ember-server";
import { action, mutation, query } from "./_generated/server";

const errors = defineErrors({ TooLong: { data: v.object({ max: v.number() }) } });
const shard = { user: fromAuth("user") };

export const mine = query({ args: {}, shard, handler: (ctx) => ctx.db.query("notes").collect().map((n) => n.text) });

export const add = mutation({
  args: { text: v.string() },
  shard,
  handler: (ctx, { text }) => {
    if (text.length > 5) throw errors.TooLong({ max: 5 });
    ctx.db.insert("notes", { user: ctx.auth.getUserIdentity()!.subject, text });
  },
});

export const shout = action({ args: { text: v.string() }, shard, handler: async (_, { text }) => text.toUpperCase() });
