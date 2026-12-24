// The types of `/convex`, as Convex's: checked by `tsc -b`, never run.
import { v, type ActionCtx, type AnyDataModel, type FunctionReference, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { vOnCompleteArgs, Workpool, type OnCompleteArgs, type RunResult, type Status, type WorkId, type WorkpoolComponent } from "../src/convex.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
declare const component: WorkpoolComponent;
declare const m: MutationCtx;
declare const q: QueryCtx;
declare const a: ActionCtx;
declare const id: WorkId;
declare const summarize: FunctionReference<"action", "internal", { docId: string }, number>;
declare const write: FunctionReference<"mutation", "internal", { n: number }, null>;
declare const numberDone: FunctionReference<"mutation", "internal", OnCompleteArgs<{ docId: string }, number>, null>;
declare const stringDone: FunctionReference<"mutation", "internal", OnCompleteArgs<{ docId: string }, string>, null>;

const pool = new Workpool(component, { maxParallelism: 3, retryActionsByDefault: true, defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 100, base: 2 }, logLevel: "INFO" });

const inMutation = pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: numberDone, context: { docId: "d" }, retry: false, runAfter: 10 });
const inAction = pool.enqueueAction(a, summarize, { docId: "d" });
const batch = pool.enqueueActionBatch(m, summarize, [{ docId: "d" }]);
const state = pool.status(q, id);
const states = pool.statusBatch(a, [id]);
assert<Equal<typeof inMutation, WorkId>>();
assert<Equal<typeof inAction, Promise<WorkId>>>();
assert<Equal<typeof batch, WorkId[]>>();
assert<Equal<typeof state, Status>>();
assert<Equal<typeof states, Promise<Status[]>>>();

// As codegen writes the references of `vOnCompleteArgs(v.object({ … }))` and of `vOnCompleteArgs()`.
type Any = ReturnType<typeof JSON.parse>;
type Generated<C> = C & { workId: string; result: { kind: "success"; returnValue?: Any } | { kind: "failed"; error: string; errorData?: Any } | { kind: "canceled" } };
declare const ofContext: FunctionReference<"mutation", "internal", Generated<{ context: { docId: string } }>, null>;
declare const ofNone: FunctionReference<"mutation", "internal", Generated<{ context?: Any }>, null>;
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: ofContext, context: { docId: "d" } });
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: ofNone, context: 1 });
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: ofNone });
// @ts-expect-error the onComplete takes another context
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: ofContext, context: { docId: 1 } });
// Those whose validator would refuse what the pool gives them.
type Finished = Generated<unknown>["result"];
declare const noContext: FunctionReference<"mutation", "internal", { workId: string; result: Finished }, null>;
declare const noReturnValue: FunctionReference<"mutation", "internal", { workId: string; context?: Any; result: { kind: "success" } | { kind: "failed"; error: string } | { kind: "canceled" } }, null>;
declare const untyped: FunctionReference<"mutation", "internal", Any, null>;
// @ts-expect-error the onComplete takes no context
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: noContext, context: { docId: "d" } });
// @ts-expect-error nor when it is given none, as in Convex's types
pool.enqueueMutationBatch(m, write, [{ n: 1 }], { onComplete: noContext });
// @ts-expect-error the onComplete's success has no returnValue
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: noReturnValue });
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: untyped, context: 1 });

// @ts-expect-error the arguments are the function's
pool.enqueueAction(m, summarize, { docId: 1 });
// @ts-expect-error an action is no mutation
pool.enqueueMutation(m, summarize, { docId: "d" });
// @ts-expect-error the work returns a number
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: stringDone });
// @ts-expect-error the onComplete takes another context
pool.enqueueAction(m, summarize, { docId: "d" }, { onComplete: numberDone, context: 1 });
// @ts-expect-error only actions are retried
pool.enqueueMutation(m, write, { n: 1 }, { retry: true });
// @ts-expect-error one of the two
pool.enqueueMutation(m, write, { n: 1 }, { runAt: 1, runAfter: 1 });
// @ts-expect-error a query ctx enqueues nothing
pool.enqueueMutation(q, write, { n: 1 });
// @ts-expect-error a string is no WorkId
pool.cancel(m, "id");

pool.defineOnComplete({
  context: v.object({ docId: v.string() }),
  returnValue: v.number(),
  handler: (_ctx, args) => {
    assert<Equal<(typeof args)["context"], { docId: string }>>();
    assert<Equal<(typeof args)["result"], RunResult<number>>>();
  },
});
// @ts-expect-error a mutation's handler is synchronous (PLAN D6)
pool.defineOnComplete({ handler: async () => {} });

const args = vOnCompleteArgs(v.string());
assert<Equal<NonNullable<(typeof args)["type"]>["context"], string>>();

// A helper of the app takes the app's own `MutationCtx`, whose claims are typed (`_generated/claims.d.ts`).
declare function note(ctx: MutationCtx<AnyDataModel, { sid: string; org?: string }>): null;
pool.defineOnComplete({ handler: (ctx) => note(ctx) });
