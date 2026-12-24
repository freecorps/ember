// The types of `/convex`, as Convex's: checked by `tsc -b`, never run.
import type { ActionCtx, AnyDataModel, MutationCtx, QueryCtx } from "@freecorps/ember-server";
import { RateLimiter, type GetValueReturns, type RateLimiterComponent, type RateLimitReturns } from "../src/convex.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
declare const component: RateLimiterComponent;
declare const m: MutationCtx;
declare const q: QueryCtx;
declare const a: ActionCtx;
const l = new RateLimiter(component, { post: { kind: "token bucket", rate: 1, period: 1000 } });
const config = { kind: "fixed window", rate: 1, period: 1000, start: 0 } as const;

const limitSync = l.limit(m, "post");
const limitAsync = l.limit(a, "post", { key: "k", throws: true });
const checkSync = l.check(q, "post", { reserve: true });
const inline = l.limit(m, `ai:${"model" as string}`, { config });
const creditSync = l.credit(m, "post");
const resetAsync = l.reset(a, "other");
const value = l.getValue(q, "post");
assert<Equal<typeof limitSync, RateLimitReturns>>();
assert<Equal<typeof limitAsync, Promise<RateLimitReturns>>>();
assert<Equal<typeof checkSync, RateLimitReturns>>();
assert<Equal<typeof inline, RateLimitReturns>>();
assert<Equal<typeof creditSync, void>>();
assert<Equal<typeof resetAsync, Promise<void>>>();
assert<Equal<typeof value, GetValueReturns>>();
if (!limitSync.ok) assert<Equal<typeof limitSync.retryAfter, number>>();

l.hookAPI("post", { key: (ctx) => ctx.auth.getUserIdentity()?.subject ?? "anonymous" });

// @ts-expect-error a name of the constructor's, or the config with it
l.limit(m, "pots");
// @ts-expect-error the same for a hook
l.hookAPI("pots");
// @ts-expect-error a limiter with no limits takes the config in every call
new RateLimiter(component).check(q, "post", { key: "k" });
// @ts-expect-error a query takes no tokens
l.limit(q, "post");
// @ts-expect-error Ember keeps one row per name and key
l.limit(m, "x", { config: { ...config, shards: 10 } });
// @ts-expect-error a limit is always exact
l.limit(m, "x", { config: { ...config, applyUpdates: "asynchronously" } });
// @ts-expect-error a query's handler, and so its key, is synchronous (PLAN D6)
l.hookAPI("post", { key: async () => "k" });

// A helper of the app takes the app's own `QueryCtx`, whose claims are typed (`_generated/claims.d.ts`).
declare function orgOf(ctx: QueryCtx<AnyDataModel, { sid: string; org?: string }>): string;
l.hookAPI("post", { key: (ctx) => orgOf(ctx) });
