import { authCopyFindPage, authFindOne, authCommands, authUpdateOne } from "./authCompat";
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { action, mutation, query } from "./_generated/server";
import { currentUser, requireMember } from "./lib/access";

export const list = query({
  args: { organizationId: v.string() },
  handler: (ctx, args) => {
    requireMember(ctx, args.organizationId);
    return ctx.db
      .query("projects")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .collect();
  },
});

export const create = mutation({
  args: { organizationId: v.string(), name: v.string() },
  handler: (ctx, args) => {
    const { user, member } = requireMember(ctx, args.organizationId);
    if (member.role === "member") throw new Error("Only owners and admins create projects");
    return ctx.db.insert("projects", { ...args, createdBy: user._id });
  },
});

export const members = query({
  args: { organizationId: v.string(), paginationOpts: paginationOptsValidator },
  handler: (ctx, args) => {
    requireMember(ctx, args.organizationId);
    return authCopyFindPage(ctx, "member", { organizationId: args.organizationId }, {}, args.paginationOpts);
  },
});

export const greet = action({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    const user = await currentUser(ctx);
    const org = await authFindOne(ctx, "organization", [{ field: "id", value: args.organizationId }]);
    return `Hello ${user.name}, from ${org?.name ?? "nowhere"}`;
  },
});

export const renameOrganization = mutation({
  args: { organizationId: v.string(), name: v.string() },
  handler: (ctx, args) => {
    const { member } = requireMember(ctx, args.organizationId);
    if (member.role !== "owner") throw new Error("Only owners rename an organization");
    // TODO(ember): onComplete, if the app must know how it ended: this runs after the mutation commits.
    authCommands(ctx, "organization").update([{ field: "id", value: args.organizationId }], { name: args.name });
    // TODO(ember): onComplete, if the app must know how it ended: this runs after the mutation commits.
    authCommands(ctx, "team").create({ name: `${args.name}: everyone`, organizationId: args.organizationId, createdAt: Date.now() });
  },
});

export const revokeInvitation = action({
  args: { invitationId: v.string() },
  handler: async (ctx, args) => {
    await currentUser(ctx);
    const revoked = await authUpdateOne(ctx, "invitation", [{ field: "id", value: args.invitationId }], { status: "canceled" });
    return revoked?.email ?? null;
  },
});
