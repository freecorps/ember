import { fromAuth, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

const shard = { user: fromAuth("user") };

export const get = query({ args: {}, shard, handler: (ctx) => ctx.db.query("todos").order("desc").collect() });

export const create = mutation({
  args: { text: v.string() },
  shard,
  handler: (ctx, { text }) => {
    ctx.db.insert("todos", { text, completed: false, userId: ctx.auth.getUserIdentity()!.subject });
  },
});

export const toggle = mutation({
  args: { id: v.id("todos") },
  shard,
  handler: (ctx, { id }) => {
    const todo = ctx.db.get(id);
    if (todo) ctx.db.patch(id, { completed: !todo.completed });
  },
});

export const remove = mutation({ args: { id: v.id("todos") }, shard, handler: (ctx, { id }) => void ctx.db.delete(id) });
