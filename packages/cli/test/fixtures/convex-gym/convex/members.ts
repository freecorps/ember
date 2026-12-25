import { v } from "convex/values";
import { components } from "./_generated/api";
import { action, internalMutation, internalQuery } from "./_generated/server";

export const classesOf = internalQuery({
  args: { gym: v.string() },
  handler: async (ctx, { gym }) => {
    return await ctx.db
      .query("classes")
      .withIndex("by_gym", (q) => q.eq("gym", gym))
      .collect();
  },
});

/** Signs someone up for a gym (an organization of Better Auth's). */
export const join = internalMutation({
  args: { organizationId: v.string(), userId: v.string() },
  handler: async (ctx, { organizationId, userId }) => {
    await ctx.runMutation(components.betterAuth.adapter.create, {
      input: { model: "member", data: { organizationId, userId, role: "member", createdAt: Date.now() } },
    });
  },
});

export const greet = action({
  args: { organizationId: v.string() },
  handler: async (ctx, { organizationId }) => {
    const gym = await ctx.runQuery(components.betterAuth.adapter.findOne, { model: "organization", where: [{ field: "_id", value: organizationId }] });
    return `Welcome to ${gym?.name ?? "the gym"}`;
  },
});
