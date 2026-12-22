import { LINK_KINDS } from "./constants";
import { internalMutation } from "./_generated/server";

// One range per value of a list of constants: a sweep per value.
export const release = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const state of ["queued", "running"] as const) {
      const uploads = await ctx.db
        .query("uploads")
        .withIndex("by_state_lease", (q) => q.eq("state", state).lt("leaseUntil", now))
        .take(50);
      for (const upload of uploads) await ctx.db.patch(upload._id, { state: "failed" });
    }
  },
});

// The list is another module's, and the rows are handled after the loop.
export const expireLinks = internalMutation({
  args: {},
  handler: async (ctx) => {
    const pages = await Promise.all(
      LINK_KINDS.map((kind) =>
        ctx.db
          .query("links")
          .withIndex("by_kind_expiresAt", (q) => q.eq("kind", kind).lte("expiresAt", Date.now()))
          .collect(),
      ),
    );
    for (const link of pages.flat()) await ctx.db.delete(link._id);
  },
});
