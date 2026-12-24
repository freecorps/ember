// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/usage_tracking/usageHandler.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports, no async/await in a mutation, and
// `!` and `as never` where this repo's `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` ask for them.
// See the docs at https://docs.convex.dev/agents/usage-tracking
import { internalMutation } from "../_generated/server.ts";
import { v } from "@freecorps/ember-server";
import { type UsageHandler, vProviderMetadata } from "../../../src/convex.ts";
import { internal } from "../_generated/api.ts";

export function getBillingPeriod(at: number) {
  const now = new Date(at);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth());
  return startOfMonth.toISOString().split("T")[0]!;
}

export const usageHandler: UsageHandler = async (ctx, args) => {
  if (!args.userId) {
    console.debug("Not tracking usage for anonymous user");
    return;
  }
  await ctx.runMutation(internal.usage_tracking.usageHandler.insertRawUsage, {
    userId: args.userId,
    agentName: args.agentName!,
    model: args.model,
    provider: args.provider,
    usage: args.usage as never,
    providerMetadata: args.providerMetadata!,
  });
};

export const insertRawUsage = internalMutation({
  args: {
    userId: v.string(),
    agentName: v.optional(v.string()),
    model: v.string(),
    provider: v.string(),
    usage: v.object({
      totalTokens: v.optional(v.number()),
      inputTokens: v.optional(v.number()),
      outputTokens: v.optional(v.number()),
      reasoningTokens: v.optional(v.number()),
      cachedInputTokens: v.optional(v.number()),
      // AI SDK v7 additional fields
      inputTokenDetails: v.optional(v.any()),
      outputTokenDetails: v.optional(v.any()),
      raw: v.optional(v.any()),
    }),
    providerMetadata: v.optional(vProviderMetadata),
  },
  handler: (ctx, args) => {
    return ctx.db.insert("rawUsage", {
      ...args,
      billingPeriod: getBillingPeriod(Date.now()),
      usage: {
        promptTokens: args.usage.inputTokens ?? 0,
        completionTokens: args.usage.outputTokens ?? 0,
        totalTokens: args.usage.totalTokens ?? 0,
        reasoningTokens: args.usage.reasoningTokens!,
        cachedInputTokens: args.usage.cachedInputTokens!,
      },
    });
  },
});
