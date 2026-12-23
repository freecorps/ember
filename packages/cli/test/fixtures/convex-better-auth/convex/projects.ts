import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { action, mutation, query } from "./_generated/server";
import { currentUser, requireMember } from "./lib/access";

export const list = query({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    await requireMember(ctx, args.organizationId);
    return await ctx.db
      .query("projects")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .collect();
  },
});

export const create = mutation({
  args: { organizationId: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const { user, member } = await requireMember(ctx, args.organizationId);
    if (member.role === "member") throw new Error("Only owners and admins create projects");
    return await ctx.db.insert("projects", { ...args, createdBy: user._id });
  },
});

export const members = query({
  args: { organizationId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    await requireMember(ctx, args.organizationId);
    return await ctx.runQuery(components.betterAuth.adapter.findMany, {
      model: "member",
      where: [{ field: "organizationId", value: args.organizationId }],
      paginationOpts: args.paginationOpts,
    });
  },
});

export const greet = action({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    const user = await currentUser(ctx);
    const org = await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: "organization",
      where: [{ field: "_id", value: args.organizationId }],
    });
    return `Hello ${user.name}, from ${org?.name ?? "nowhere"}`;
  },
});
