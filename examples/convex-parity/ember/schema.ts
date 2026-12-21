import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    digests: defineTable({ app: v.string(), at: v.number() }),
  },
});
