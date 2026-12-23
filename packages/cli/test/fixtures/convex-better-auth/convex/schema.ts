import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  projects: defineTable({ organizationId: v.string(), name: v.string(), createdBy: v.string() }).index("by_org", ["organizationId"]),
});
