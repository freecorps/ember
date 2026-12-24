/**
 * The workerd test app: the workpool component installed twice (`aiPool`, and `globalPool` used pinned to global:main),
 * a work action that measures how many calls run at once, and an onComplete that records results. Action jobs are
 * not sent to a Queue: `dispatchAction` records them and the test delivers them to the Worker's queue consumer
 * (concurrently, or never: a stalled queue), as the runtime's own lease tests do.
 */
import { AppError, anyComponents, actionGeneric, defineApp, defineSchema, defineTable, internalActionGeneric, internalMutationGeneric, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { createEmberWorker, type ActionJobMessage } from "@freecorps/ember-runtime";
import { NonRetryableError, vOnCompleteArgs as vConvexOnCompleteArgs, Workpool as ConvexWorkpool, type OnCompleteArgs as ConvexOnCompleteArgs, type WorkpoolComponent } from "../../src/convex.ts";
import { Workpool, vOnCompleteArgs, workpool, type OnCompleteArgs } from "../../src/index.ts";
import type { ActionCtx, FunctionReference, MutationCtx, QueryCtx } from "@freecorps/ember-server";

export { Shard } from "@freecorps/ember-runtime";

export const probes = { actions: [] as ActionJobMessage[], inFlight: 0, max: 0, started: [] as string[], commands: [] as Array<{ source: string; id: string; rowId: unknown }>, failures: 0 };

export const schema = defineSchema({ tables: { done: defineTable({ workId: v.string(), label: v.string(), result: v.any() }) } });

const call = unsafeRef<"action">("work:call");
const adminWrites = unsafeRef<"action">("work:adminWrites");
const done = unsafeRef("work:done") as FunctionReference<"mutation", "internal", OnCompleteArgs>;
const pool = (maxParallelism: number) => new Workpool(anyComponents.aiPool, { maxParallelism });
/** `/convex` (#239) over the same install. */
const convexPool = new ConvexWorkpool(anyComponents.aiPool as WorkpoolComponent, { retryActionsByDefault: true, defaultRetryBehavior: { maxAttempts: 2, initialBackoffMs: 10, base: 2 } });
const fails = unsafeRef<"action">("work:fails");
const convexDone = unsafeRef("work:convexDone") as FunctionReference<"mutation", "internal", ConvexOnCompleteArgs>;
const big = unsafeRef<"action">("work:big");
const convexEnd = unsafeRef("work:convexEnd") as FunctionReference<"mutation", "internal", ConvexOnCompleteArgs>;
const globalPool = new Workpool(anyComponents.globalPool, { maxParallelism: 2, shard: "global:main" });

export const functions = {
  work: {
    call: internalActionGeneric({
      args: { label: v.string(), ms: v.optional(v.number()) },
      handler: async (_ctx: unknown, a: { label: string; ms?: number }) => {
        probes.inFlight++;
        probes.max = Math.max(probes.max, probes.inFlight);
        probes.started.push(a.label);
        try {
          await new Promise((r) => setTimeout(r, a.ms ?? 25));
          return `done:${a.label}`;
        } finally {
          probes.inFlight--;
        }
      },
    }),
    fails: internalActionGeneric({
      args: { label: v.string(), forGood: v.boolean() },
      handler: async (_ctx: unknown, a: { label: string; forGood: boolean }) => {
        probes.started.push(a.label);
        throw a.forGood ? new NonRetryableError("synthetic: no use") : new AppError("Synthetic", "synthetic: failed", { n: 7 });
      },
    }),
    /** Returns more than a row holds. */
    big: internalActionGeneric({ args: {}, handler: async () => (probes.started.push("big"), "x".repeat(3 * 1024 * 1024)) }),
    /** Two writes through `ctx.authAdmin`, then a failure, `probes.failures` times in all. */
    adminWrites: internalActionGeneric({
      args: {},
      handler: async (ctx: ActionCtx) => {
        for (const userId of ["u1", "u2"]) await ctx.authAdmin.member.create({ organizationId: "o", userId, role: "member" });
        if (probes.failures > 0) {
          probes.failures--;
          throw new Error("synthetic: dies after its writes");
        }
        return null;
      },
    }),
    done: internalMutationGeneric({
      args: vOnCompleteArgs,
      handler: (ctx: any, a: any) => void ctx.db.insert("done", { workId: a.workId, label: a.context.label, result: a.result }),
    }),
    convexEnd: internalMutationGeneric({
      args: vConvexOnCompleteArgs(),
      handler: (ctx: any, { workId, result: r }) => void ctx.db.insert("done", { workId, label: "end", result: r.kind === "success" ? { kind: r.kind, length: String(r.returnValue).length } : r }),
    }),
    convexDone: internalMutationGeneric({
      args: vConvexOnCompleteArgs(v.object({ label: v.string() })),
      handler: (ctx: any, a) => void ctx.db.insert("done", { workId: a.workId, label: a.context.label, result: a.result }),
    }),
  },
  api: {
    /** `/convex`, not retried: one that takes `ms`, or one whose result is 3 MiB. */
    enqueueOnce: mutationGeneric({
      args: { ms: v.optional(v.number()) },
      handler: (ctx: MutationCtx, a) => {
        const o = { retry: false, onComplete: convexEnd };
        return a.ms === undefined ? convexPool.enqueueAction(ctx, big, {}, o) : convexPool.enqueueAction(ctx, call as never, { label: "slow", ms: a.ms }, o);
      },
    }),
    enqueue: mutationGeneric({
      args: { labels: v.array(v.string()), max: v.number() },
      handler: (ctx: any, a: { labels: string[]; max: number }) => a.labels.map((label) => pool(a.max).enqueueAction(ctx, call, { label }, { onComplete: done, context: { label } })),
    }),
    enqueueAdmin: mutationGeneric({ args: {}, handler: (ctx: any) => pool(1).enqueueAction(ctx, adminWrites, {}, { retry: { maxAttempts: 2, initialBackoffMs: 10, base: 2 } }) }),
    /** `/convex`: one in a while, one that fails for good and one that fails twice. */
    enqueueConvex: mutationGeneric({
      args: { runAfter: v.number() },
      handler: (ctx: MutationCtx, a) => {
        const later = convexPool.enqueueAction(ctx, call as never, { label: "later" }, { runAfter: a.runAfter, onComplete: convexDone, context: { label: "later" } });
        for (const forGood of [true, false]) convexPool.enqueueAction(ctx, fails, { label: `${forGood}`, forGood }, { onComplete: convexDone, context: { label: `${forGood}` } });
        return later;
      },
    }),
    convexStatus: queryGeneric({ args: { id: v.string() }, handler: (ctx: QueryCtx, a) => convexPool.status(ctx, a.id as never) }),
    /** On any shard: enqueues into the pool pinned to global:main (one cap for every shard). */
    enqueueGlobal: actionGeneric({
      args: { labels: v.array(v.string()) },
      handler: async (ctx: any, a: { labels: string[] }) => globalPool.enqueueActionBatch(ctx, call, a.labels.map((label) => ({ label, ms: 40 }))),
    }),
    status: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, a: { id: string }) => pool(1).status(ctx, a.id) }),
    stats: queryGeneric({ args: {}, handler: (ctx: any) => pool(1).stats(ctx) }),
    globalStats: queryGeneric({ args: {}, handler: (ctx: any) => globalPool.here.stats(ctx) }),
    done: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("done").collect().map((d: any) => ({ workId: d.workId, label: d.label, result: d.result })) }),
  },
};

export const app = defineApp()
  .use(workpool, { name: "aiPool", config: { reclaimIntervalMs: 300 } })
  .use(workpool, { name: "globalPool" });

export default createEmberWorker({
  schema,
  functions,
  app,
  // Stands in for the Auth DO: records the commands of `ctx.authAdmin`.
  auth: {
    verify: () => null,
    commands: {
      apply: async (_env, _target, source, batch) => {
        for (const c of batch) probes.commands.push({ source, id: c.id, rowId: c.data.id });
        return batch.map((c) => ({ id: c.id, ok: true as const, result: {} }));
      },
      read: async () => ({ ok: true, value: null }),
    },
  },
  dispatchAction: async (_env, msg) => void probes.actions.push(msg),
});
