import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  // Each user's notes are in a shard of their own.
  shards: { user: defineShard({ key: v.string() }) },
  tables: { notes: defineTable({ user: v.string(), text: v.string() }).shard("user", "user") },
});
