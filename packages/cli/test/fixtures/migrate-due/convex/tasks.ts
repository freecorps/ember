import { internalMutation, type MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { STUCK_AFTER } from "./constants";

async function expired(ctx: MutationCtx, state: "leased" | "queued", before: number) {
  return await ctx.db
    .query("tasks")
    .withIndex("by_state_lease", (q) => q.eq("state", state).lte("leaseExpiresAt", before))
    .collect();
}
async function requeue(ctx: MutationCtx, task: Doc<"tasks">) {
  await ctx.db.patch(task._id, { state: "queued", leaseExpiresAt: undefined });
}

// Through helpers: the literal of the equality and the bound are arguments; the write is in another function.
export const reclaim = internalMutation({
  args: {},
  handler: async (ctx) => {
    const tasks = await expired(ctx, "leased", Date.now());
    await Promise.all(tasks.map((task) => requeue(ctx, task)));
  },
});

// The same index for another state: a second binding needs its own copy of the index.
export const failStuck = internalMutation(async (ctx) => {
  for (const task of await expired(ctx, "queued", Date.now() - STUCK_AFTER)) await ctx.db.patch(task._id, { state: "done" });
});
