// Queries and mutations read only `publicEnv` vars (APP_NAME): they are deterministic and their results reach clients.
import { internalMutation, mutation, query, env } from "./_generated/server";

export const appName = query({
  handler: () => env.APP_NAME,
});

/** A secret read in a query: refused with EnvNotPublic. */
export const leak = query({
  handler: () => env.STRIPE_KEY,
});

/** And in a mutation. */
export const leakFromMutation = mutation({
  handler: () => env.STRIPE_KEY.length,
});

/** What the conditional digest cron runs (crons.ts). */
export const digest = internalMutation({
  handler: (ctx) => {
    ctx.db.insert("digests", { app: env.APP_NAME, at: ctx.now });
    return null;
  },
});
