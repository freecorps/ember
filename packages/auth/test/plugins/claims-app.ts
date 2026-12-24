/** Functions that go by a claim of the app's (#651, `claims.test.ts`): let in by it, kept out by it, and routed by it. */
import { action, fromAuth, mutation, query } from "@freecorps/ember-server";

type Claims = Record<string, unknown>;
const allow = (c: Claims | undefined) => {
  if (c?.tier !== "gold") throw new Error("gold only");
  return c;
};
/** The check that a missing claim walks past. */
const deny = (c: Claims | undefined) => {
  if (c?.tier === "banned") throw new Error("banned");
  return c ?? null;
};
const byTier = { org: fromAuth("tier" as never) } as const;
const claims = (ctx: any) => ctx.auth.getUserIdentity()?.claims as Claims | undefined;
const claimsLater = async (ctx: any) => (await ctx.auth.getUserIdentity())?.claims as Claims | undefined;

export const queryAllow = query({ args: {}, handler: (ctx) => allow(claims(ctx)) });
export const queryDeny = query({ args: {}, handler: (ctx) => deny(claims(ctx)) });
export const queryRoute = query({ shard: byTier, args: {}, handler: (ctx: unknown) => claims(ctx) ?? null } as never);
export const mutationAllow = mutation({ args: {}, handler: (ctx) => allow(claims(ctx)) });
export const mutationDeny = mutation({ args: {}, handler: (ctx) => deny(claims(ctx)) });
export const mutationRoute = mutation({ shard: byTier, args: {}, handler: (ctx: unknown) => claims(ctx) ?? null } as never);
export const mutationAllowSensitive = mutation({ sensitive: true, args: {}, handler: (ctx) => allow(claims(ctx)) });
export const mutationDenySensitive = mutation({ sensitive: true, args: {}, handler: (ctx) => deny(claims(ctx)) });
export const mutationRouteSensitive = mutation({ shard: byTier, sensitive: true, args: {}, handler: (ctx: unknown) => claims(ctx) ?? null } as never);
export const actionAllow = action({ args: {}, handler: async (ctx) => allow(await claimsLater(ctx)) });
export const actionDeny = action({ args: {}, handler: async (ctx) => deny(await claimsLater(ctx)) });
export const actionRoute = action({ shard: byTier, args: {}, handler: async (ctx: unknown) => (await claimsLater(ctx)) ?? null } as never);
export const actionAllowSensitive = action({ sensitive: true, args: {}, handler: async (ctx) => allow(await claimsLater(ctx)) });
export const actionDenySensitive = action({ sensitive: true, args: {}, handler: async (ctx) => deny(await claimsLater(ctx)) });
export const actionRouteSensitive = action({ shard: byTier, sensitive: true, args: {}, handler: async (ctx: unknown) => (await claimsLater(ctx)) ?? null } as never);
