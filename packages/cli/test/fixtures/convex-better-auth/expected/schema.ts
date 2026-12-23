import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  projects: defineTable({ organizationId: v.string(), name: v.string(), createdBy: v.string() }).index("by_org", ["organizationId"]),
});
