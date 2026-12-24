// https://github.com/get-convex/rate-limiter/blob/c69a47597c80e639c72e5e9607896c7ff9a3db1c/example/convex/example.ts (@convex-dev/rate-limiter 0.5.0)
// by Convex, Inc., Apache License 2.0 (./LICENSE). Changed: the imports, and no async/await in queries and mutations
// (they are synchronous, PLAN D6; `ember migrate convex` does that). ../convex-example.test.ts checks that.
import {
  HOUR,
  isRateLimitError,
  MINUTE,
  type RateLimitConfig,
  RateLimiter,
  SECOND,
} from "../../src/convex.ts";
import { v } from "@freecorps/ember-server";
import { components } from "./_generated/api.ts";
import { internalMutation, internalQuery, mutation } from "./_generated/server.ts";

const rateLimiter = new RateLimiter(components.rateLimiter, {
  // A per-user limit, allowing one every ~6 seconds.
  // Allows up to 3 in quick succession if they haven't sent many recently.
  sendMessage: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 3 },
  // One global / singleton rate limit
  freeTrialSignUp: { kind: "fixed window", rate: 100, period: HOUR },
  demoLimit: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 10 },
});

export const { getRateLimit, getServerTime } = rateLimiter.hookAPI(
  "demoLimit",
  {
    key: (ctx) => {
      const user = ctx.auth.getUserIdentity();
      return user?.subject ?? "anonymous";
    },
  },
);

export const consumeTokens = mutation({
  args: {
    count: v.optional(v.number()),
  },
  handler: (ctx, args) => {
    const user = ctx.auth.getUserIdentity();
    const key = user?.subject ?? "anonymous";
    return rateLimiter.limit(ctx, "demoLimit", {
      count: args.count || 1,
      key,
    });
  },
});

export const test = internalMutation({
  args: {},
  handler: (ctx) => {
    const first = rateLimiter.limit(ctx, "sendMessage", {
      key: "user1",
      throws: true,
    });
    assert(first.ok);
    assert(!first.retryAfter);
    const second = rateLimiter.limit(ctx, "sendMessage", {
      key: "user1",
    });
    assert(second.ok);
    assert(!second.retryAfter);
    // third
    rateLimiter.limit(ctx, "sendMessage", {
      key: "user1",
      throws: true,
    });
    let threw = false;
    // fourth should throw
    try {
      rateLimiter.limit(ctx, "sendMessage", {
        key: "user1",
        throws: true,
      });
    } catch (e) {
      threw = true;
      assert(isRateLimitError(e));
    }
    assert(threw);
  },
});

export const check = internalQuery({
  args: { key: v.optional(v.string()) },
  handler: (ctx, args) => {
    return rateLimiter.check(ctx, "sendMessage", { key: args.key });
  },
});

export const throws = internalMutation({
  args: {},
  handler: (ctx) => {
    for (const kind of ["token bucket", "fixed window"] as const) {
      const config = { kind, rate: 1, period: SECOND };
      const rateLimiter = new RateLimiter(components.rateLimiter);
      try {
        rateLimiter.limit(ctx, kind + " throws", { config });
        rateLimiter.limit(ctx, kind + " throws", {
          config,
          throws: true,
        });
      } catch (e) {
        assert(isRateLimitError(e));
      }
    }
  },
});

export const inlineConfig = internalMutation({
  args: {},
  handler: (ctx) => {
    for (const kind of ["token bucket", "fixed window"] as const) {
      const rateLimiter = new RateLimiter(components.rateLimiter);

      const config = {
        kind,
        rate: 1,
        period: SECOND,
      } as RateLimitConfig;
      const before = rateLimiter.limit(ctx, "simple " + kind, { config });
      assert(before.ok);
      assert(before.retryAfter === undefined);
      const after = rateLimiter.check(ctx, "simple " + kind, { config });
      assert(!after.ok);
      assert(after.retryAfter! > 0);
      rateLimiter.reset(ctx, "simple " + kind);
      const after2 = rateLimiter.check(ctx, "simple " + kind, { config });
      assert(after2.ok);
      assert(after2.retryAfter === undefined);
    }
  },
});

export const inlineVanilla = internalMutation({
  args: {},
  handler: (ctx) => {
    for (const kind of ["token bucket", "fixed window"] as const) {
      const config = {
        kind,
        rate: 1,
        period: SECOND,
      } as RateLimitConfig;
      const before = ctx.runMutation(
        components.rateLimiter.lib.rateLimit,
        { name: "simple " + kind, config },
      );
      assert(before.ok);
      assert(before.retryAfter === undefined);
      const after = ctx.runQuery(
        components.rateLimiter.lib.checkRateLimit,
        { name: "simple " + kind, config },
      );
      assert(!after.ok);
      assert(after.retryAfter! > 0);
      ctx.runMutation(components.rateLimiter.lib.resetRateLimit, {
        name: "simple " + kind,
      });
      const after2 = ctx.runQuery(
        components.rateLimiter.lib.checkRateLimit,
        { name: "simple " + kind, config },
      );
      assert(after2.ok);
      assert(after2.retryAfter === undefined);
    }
  },
});

function assert<T extends string | boolean | object | undefined | null>(
  condition: T,
  message?: string,
): condition is Exclude<T, false | undefined | null | ""> {
  if (!condition) {
    throw new Error(message);
  }
  return true;
}
