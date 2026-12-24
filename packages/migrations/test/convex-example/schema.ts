// https://github.com/get-convex/migrations/blob/bc9db229a4ca8ec574fc879945e3e5ae40c9e5d1/example/convex/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    // Any tables used by the example app go here.
    myTable: defineTable({
      requiredField: v.string(),
      optionalField: v.optional(v.string()),
      unionField: v.union(v.string(), v.number()),
    }).index("by_requiredField", ["requiredField"]),
  },
});
