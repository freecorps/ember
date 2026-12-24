import { defineSchema, defineTable, v } from "@freecorps/ember-server";
// The tables of the example's schema.ts that example.ts and errorData.ts use.
export default defineSchema({ tables: { data: defineTable({ data: v.optional(v.number()), misc: v.optional(v.any()) }) } });
