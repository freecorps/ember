import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { user: defineShard({ key: v.string() }) },
  tables: { todos: defineTable({ text: v.string(), completed: v.boolean(), userId: v.string() }).shard("user", "userId") },
});
