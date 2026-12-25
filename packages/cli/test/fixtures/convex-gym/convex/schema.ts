import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  classes: defineTable({ gym: v.string(), name: v.string(), seats: v.number(), photo: v.optional(v.id("_storage")) }).index("by_gym", ["gym"]),
  bookings: defineTable({ classId: v.id("classes"), userId: v.string(), code: v.optional(v.string()) })
    .index("by_class", ["classId"])
    .index("by_user", ["userId"]),
  reminders: defineTable({ bookingId: v.id("bookings"), text: v.string() }),
});
