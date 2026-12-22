import { authRow, getAuthUser } from "../authCompat";
import { errors } from "../errors";
import type { MutationCtx, QueryCtx, ActionCtx } from "../_generated/server";

/** The signed-in user, for queries, mutations and actions. */
export async function currentUser(ctx: QueryCtx | MutationCtx | ActionCtx) {
  return await getAuthUser(ctx);
}

/** `currentUser` for queries and mutations (synchronous): added by `ember migrate convex`, actions keep the original. Keep the two in step. */
export function currentUserSync(ctx: Exclude<QueryCtx | MutationCtx | ActionCtx, { runAction: unknown }>) {
  return getAuthUser(ctx);
}

export function requireMember(ctx: QueryCtx | MutationCtx, organizationId: string) {
  const user = currentUserSync(ctx);
  const member = authRow(ctx.db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", user._id)).filter((q) => q.eq(q.field("organizationId"), organizationId)).first());
  if (!member) throw errors.NotAMember("NOT_A_MEMBER");
  return { user, member };
}
