import type { GenericCtx } from "@convex-dev/better-auth";
import { ConvexError } from "convex/values";
import { components } from "../_generated/api";
import type { DataModel } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authComponent } from "../auth";

/** The signed-in user, for queries, mutations and actions. */
export async function currentUser(ctx: GenericCtx<DataModel>) {
  return await authComponent.getAuthUser(ctx);
}

export async function requireMember(ctx: QueryCtx | MutationCtx, organizationId: string) {
  const user = await currentUser(ctx);
  const member = await ctx.runQuery(components.betterAuth.adapter.findOne, {
    model: "member",
    where: [
      { field: "userId", value: user._id },
      { field: "organizationId", value: organizationId, connector: "AND" },
    ],
  });
  if (!member) throw new ConvexError("NOT_A_MEMBER");
  return { user, member };
}
