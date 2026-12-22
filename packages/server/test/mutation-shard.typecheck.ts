// `ctx.shard` in a mutation: the shard's name, as an action's, but absent in a local (offline or optimistic) run, so the
// type makes the caller say what happens then. Checked by `tsc -b`.
import { type ActionBuilder, type AnyDataModel, type MutationBuilder, type QueryBuilder } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

declare const query: QueryBuilder<AnyDataModel, "public">;
declare const mutation: MutationBuilder<AnyDataModel, "public">;
declare const action: ActionBuilder<"public", AnyDataModel>;

export const m = mutation({
  handler: (ctx) => {
    assert<Equal<typeof ctx.shard, string | undefined>>();
    // @ts-expect-error a local run has none
    ctx.shard.startsWith("org:");
    // @ts-expect-error read-only
    ctx.shard = "org:other";
    return ctx.shard?.startsWith("org:") ?? false;
  },
});

export const a = action({
  handler: async (ctx) => {
    assert<Equal<typeof ctx.shard, string>>();
    return ctx.shard;
  },
});

export const q = query({
  // @ts-expect-error a query's answer does not name its shard
  handler: (ctx) => ctx.shard,
});
