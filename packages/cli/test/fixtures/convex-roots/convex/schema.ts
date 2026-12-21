import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  places: defineTable({ name: v.string(), address: v.string(), touched: v.optional(v.boolean()) }),
});
