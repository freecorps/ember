import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  notes: defineTable({ list: v.string(), text: v.string(), rank: v.number(), at: v.int64() }).index("by_list", ["list", "rank"]),
});
