/** Functions that let the platform's staff in (#249, `operator.test.ts`): `tier: "staff"` in `ember.claims`. */
import { action, fromAuth, mutation, query } from "@freecorps/ember-server";

const open = { org: fromAuth("org" as never, { operator: { claim: "tier" as never, in: ["staff"] } }) } as const;
const seen = (ctx: any) => ({ operator: ctx.auth.operator, claims: ctx.auth.getUserIdentity()?.claims ?? null });
const seenLater = async (ctx: any) => ({ operator: ctx.auth.operator, claims: (await ctx.auth.getUserIdentity())?.claims ?? null });

/** The tenant's first row. */
export const create = mutation({ args: {}, handler: (ctx) => void ctx.db.insert("subscriptionLog" as never, { reference: "tenant", change: null } as never) });
export const who = query({ shard: open, args: {}, handler: seen } as never);
export const whoSensitive = mutation({ shard: open, sensitive: true, args: {}, handler: seen } as never);
export const actSensitive = action({ shard: open, sensitive: true, args: {}, handler: seenLater } as never);
