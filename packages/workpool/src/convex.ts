/**
 * `@freecorps/ember-workpool/convex`: the names, option shapes and types of `@convex-dev/workpool` 0.5.1 over this
 * package's component, so that a Convex app keeps its calls. The install is the same component, one per pool name:
 *
 *   // ember/ember.config.ts
 *   import { workpool } from "@freecorps/ember-workpool/convex";
 *   export default defineApp().use(workpool, { name: "emailPool" }).use(workpool, { name: "scrapePool" });
 *
 *   // ember/emails.ts
 *   import { vOnCompleteArgs, Workpool } from "@freecorps/ember-workpool/convex";
 *   const pool = new Workpool(components.emailPool, { maxParallelism: 10, retryActionsByDefault: true });
 *
 * In a query or a mutation the calls return their value (PLAN D6), in an action a Promise. What else is not as in
 * Convex: README.md, "Coming from Convex".
 */
import {
  AppError,
  functionHandleFrom,
  internalMutationGeneric,
  v,
  type AnyDataModel,
  type FunctionReference,
  type GenericDataModel,
  type GenericValidator,
  type Infer,
  type AppClaims,
  type MutationCtx,
  type RegisteredMutation,
  type Visibility,
} from "@freecorps/ember-server";
import type { VString } from "@freecorps/ember-values";
import { DEFAULT_RETRY, retryValidator, type RetryBehavior, type WorkState } from "./component.ts";
import type { AsyncCtx, SyncReadCtx, SyncWriteCtx, WorkItem, WorkpoolComponentApi } from "./index.ts";
import { NON_RETRYABLE, nonRetryable } from "./non-retryable.ts";

export { workpool } from "./component.ts";
export type { RetryBehavior } from "./component.ts";

// ---------------------------------------------------------------------------------------------------- validators

export type WorkId = string & { __isWorkId: true };
export const vWorkId = v.string() as VString<WorkId>;

const unsafeAny = () => v.unsafeAny();
type VUnsafeAny = ReturnType<typeof unsafeAny>;

/** The validator of a result whose `returnValue` is `returnValue`'s. */
export function vRunResult<Return extends GenericValidator = VUnsafeAny>(returnValue: Return) {
  return v.union(
    v.object({ kind: v.literal("success"), returnValue }),
    v.object({ kind: v.literal("failed"), error: v.string(), errorData: v.optional(v.unsafeAny()) }),
    v.object({ kind: v.literal("canceled") }),
  );
}
export const vResult = vRunResult(v.unsafeAny());

export type RunResult<Returns = unknown> =
  | { kind: "success"; returnValue: Returns }
  /** `errorData`: the payload, when the work threw an application error (`defineErrors`, Convex's `ConvexError`). */
  | { kind: "failed"; error: string; errorData?: unknown }
  | { kind: "canceled" };

export type OnCompleteArgs<Context = unknown, Returns = unknown> = { workId: string; context: Context; result: RunResult<Returns> };

/**
 * The same as the reference of an `onComplete` has them: of `vOnCompleteArgs()` with no validator for the context, or for the result,
 * codegen writes `context?: any` and `returnValue?: any`, which is what they are.
 */
type OnCompleteRefArgs<Context, Returns> = { workId: string; context?: Context; result: Exclude<RunResult, { kind: "success" }> | { kind: "success"; returnValue?: Returns } };
/** Any `onComplete`. */
type AnyDone = FunctionReference<"mutation", Visibility>;
/** That it takes a `context`, and the `returnValue` of a success, optional or not: a validator without one refuses the call when it runs. */
type TakesBoth<Done> = Done extends FunctionReference<"mutation", Visibility, infer Args>
  ? "context" extends keyof Args
    ? "result" extends keyof Args
      ? "returnValue" extends keyof Extract<Args["result"], { kind: "success" }>
        ? unknown
        : { "the onComplete's `result` has no `returnValue`: vOnCompleteArgs(context, returnValue)": never }
      : unknown
    : { "the onComplete's args have no `context`: vOnCompleteArgs(context)": never }
  : unknown;

/** The args of an `onComplete` mutation: `internalMutation({ args: vOnCompleteArgs(v.object({ ... })), handler })`. */
export function vOnCompleteArgs<Context extends GenericValidator = VUnsafeAny, Return extends GenericValidator = VUnsafeAny>(context?: Context, runResult?: Return) {
  // The optional fields are typed as required, as in Convex: a handler reads `context` whether or not one was given.
  const anything = v.optional(v.unsafeAny()) as unknown;
  return v.object({ workId: vWorkId, context: context ?? (anything as Context), result: vRunResult(runResult ?? (anything as Return)) });
}
/** `vOnCompleteArgs(<your context's validator>)`. */
export const vOnComplete = vOnCompleteArgs(v.unsafeAny());

export {
  retryValidator as vRetryBehavior,
  DEFAULT_RETRY as DEFAULT_RETRY_BEHAVIOR,
  vResult as resultValidator,
  vResult as vResultValidator,
  vWorkId as workIdValidator,
  vWorkId as vWorkIdValidator,
  vOnCompleteArgs as vOnCompleteValidator,
};

export const vLogLevel = v.union(v.literal("DEBUG"), v.literal("TRACE"), v.literal("INFO"), v.literal("REPORT"), v.literal("WARN"), v.literal("ERROR"));
export type LogLevel = Infer<typeof vLogLevel>;

// ---------------------------------------------------------------------------------------------------- errors

/** Thrown by a job: it finishes as failed now, whatever its `retry` says. */
export class NonRetryableError extends AppError<"NonRetryableError", { readonly [NON_RETRYABLE]: true; message: string }> {
  constructor(message: string, options?: ErrorOptions) {
    super("NonRetryableError", message, { [NON_RETRYABLE]: true, message });
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}
/** Also for one that crossed a function call (its payload carries the mark). */
export const isNonRetryableError = (error: unknown): boolean => nonRetryable(error) !== null;

// ---------------------------------------------------------------------------------------------------- options

export type WorkpoolRetryOptions = {
  /** The behavior of `retry: true` and of `retryActionsByDefault` (default `DEFAULT_RETRY_BEHAVIOR`). It turns no retry on. */
  defaultRetryBehavior?: RetryBehavior;
  /** Whether actions are retried when a call has no `retry` (default false). */
  retryActionsByDefault?: boolean;
};
export type WorkpoolOptions = {
  /** Items running at once, per pool and per shard (default 10). 0 (Convex: start nothing) is refused. */
  maxParallelism?: number;
  /** No effect: Ember's pool has no log levels (its counters are `stats` of the main entry, and the dashboard). */
  logLevel?: LogLevel;
} & WorkpoolRetryOptions;

export type RetryOption = {
  /** `true`: the pool's default behavior; `false`: never; a behavior: that one; unset: `retryActionsByDefault`. */
  retry?: boolean | RetryBehavior;
};
export type EnqueueOptions<Context = unknown, ReturnValue = unknown, Done = AnyDone> = {
  /** No effect: the dashboard names an item by its function. */
  name?: string;
  /**
   * A mutation run when the item succeeds, fails for good or is canceled: in the transaction that finishes it, or after
   * the one that cancels it. That of an action or a query has one more try, on its own, if it throws.
   */
  onComplete?: (FunctionReference<"mutation", Visibility, OnCompleteRefArgs<Context, ReturnValue>> & Done & TakesBoth<Done>) | null;
  /** Results `onComplete` is not called for. */
  onCompleteExcludeKinds?: readonly RunResult["kind"][];
  /** Passed back to `onComplete`. */
  context?: Context;
} & ({ /** Not before this time (ms). */ runAt?: number; runAfter?: never } | { /** Not before this many ms from now. */ runAfter?: number; runAt?: never });

export type Status = WorkState;

/** What `components.<name>` of the workpool component looks like. */
export type WorkpoolComponent = { lib: WorkpoolComponentApi["lib"] & { states: FunctionReference<"query", "public", { ids: string[] }, WorkState[]> } };

type ReadCtx = SyncReadCtx | AsyncCtx;
type WriteCtx = SyncWriteCtx | AsyncCtx;
/** A value in a query or a mutation, a Promise in an action. */
type Out<Ctx, T> = Ctx extends { db: object } ? T : Promise<T>;
type Work<Type extends "action" | "mutation" | "query", Args, Return> = FunctionReference<Type, Visibility, Args, NoInfer<Return>>;

/** Items per `lib:enqueue` from an action (its limit). */
const CHUNK = 1000;

const then = <A, B>(x: A | Promise<A>, f: (a: A) => B): B | Promise<B> => (typeof (x as Promise<A>)?.then === "function" ? (x as Promise<A>).then(f) : f(x as A));

/** What `Workpool`'s methods call: enqueues `fn` once per element of `argsArray`. `retryBehavior`: none, not retried. */
export function enqueueBatch<Ctx extends WriteCtx, Type extends "action" | "mutation" | "query", Args, Context, Return, Done = AnyDone>(
  component: WorkpoolComponent,
  ctx: Ctx,
  fnType: Type,
  fn: Work<Type, Args, Return>,
  argsArray: Args[],
  options: EnqueueOptions<Context, Return, Done> & { retryBehavior?: RetryBehavior; maxParallelism?: number; logLevel?: LogLevel } = {},
): Out<Ctx, WorkId[]> {
  const { onComplete, onCompleteExcludeKinds: kinds, context, runAt, runAfter, retryBehavior, maxParallelism } = options;
  const item: WorkItem = { kind: fnType, fn: functionHandleFrom(ctx, fn), convex: kinds ? { excludeKinds: [...kinds] } : {} };
  if (onComplete) {
    item.onComplete = functionHandleFrom(ctx, onComplete);
    if (context !== undefined) item.context = context;
  }
  if (retryBehavior) item.retry = retryBehavior;
  if (runAt !== undefined) item.runAt = runAt;
  else if (runAfter !== undefined) item.runAfter = runAfter;
  const settings = maxParallelism === undefined ? {} : { maxParallelism };
  // One call in a mutation: whatever fails in it, also where the caller catches the error, undoes all of it.
  if ("db" in ctx) return (argsArray.length ? ctx.runMutation(component.lib.enqueue, { items: argsArray.map((args) => ({ ...item, args })), whole: true, ...settings }) : []) as Out<Ctx, WorkId[]>;
  // In an action a transaction per chunk (as Convex's, which splits by size).
  const from = (i: number): string[] | Promise<string[]> => {
    if (i >= argsArray.length) return [];
    const items = argsArray.slice(i, i + CHUNK).map((args) => ({ ...item, args }));
    const ids = ctx.runMutation(component.lib.enqueue, { items, ...settings }) as string[] | Promise<string[]>;
    return then(ids, (a) => then(from(i + CHUNK), (b) => a.concat(b))) as string[] | Promise<string[]>;
  };
  return Promise.resolve(from(0)) as Out<Ctx, WorkId[]>;
}

/** `enqueueBatch` for one item. */
export function enqueue<Ctx extends WriteCtx, Type extends "action" | "mutation" | "query", Args, Context, Return, Done = AnyDone>(
  component: WorkpoolComponent,
  ctx: Ctx,
  fnType: Type,
  fn: Work<Type, Args, Return>,
  fnArgs: Args,
  options?: EnqueueOptions<Context, Return, Done> & { retryBehavior?: RetryBehavior; maxParallelism?: number; logLevel?: LogLevel },
): Out<Ctx, WorkId> {
  return then(enqueueBatch(component, ctx, fnType, fn, [fnArgs], options) as WorkId[] | Promise<WorkId[]>, (ids) => ids[0]!) as Out<Ctx, WorkId>;
}

export class Workpool {
  /** One pool is one install (`components.<name>`); several instances over one component share its slots. */
  constructor(
    public component: WorkpoolComponent,
    public options: WorkpoolOptions = {},
  ) {}

  private actionOptions<O extends RetryOption>(options?: O) {
    const { defaultRetryBehavior = DEFAULT_RETRY, retryActionsByDefault = false, maxParallelism } = this.options;
    const retry = options?.retry ?? retryActionsByDefault;
    return { ...options, retryBehavior: retry === true ? defaultRetryBehavior : retry || undefined, maxParallelism } as O & { retryBehavior?: RetryBehavior; maxParallelism?: number };
  }
  private with<O>(options?: O) {
    return { ...options, maxParallelism: this.options.maxParallelism } as O & { maxParallelism?: number };
  }

  /** Enqueues an action. In a mutation: atomic with it. */
  enqueueAction<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"action", Args, Return>, fnArgs: Args, options?: RetryOption & EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId> {
    return enqueue(this.component, ctx, "action", fn, fnArgs, this.actionOptions(options));
  }
  /** Enqueues an action once per element of `argsArray`, each with its own `onComplete`. */
  enqueueActionBatch<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"action", Args, Return>, argsArray: Args[], options?: RetryOption & EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId[]> {
    return enqueueBatch(this.component, ctx, "action", fn, argsArray, this.actionOptions(options));
  }
  /** Enqueues a mutation (never retried). */
  enqueueMutation<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"mutation", Args, Return>, fnArgs: Args, options?: EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId> {
    return enqueue(this.component, ctx, "mutation", fn, fnArgs, this.with(options));
  }
  enqueueMutationBatch<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"mutation", Args, Return>, argsArray: Args[], options?: EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId[]> {
    return enqueueBatch(this.component, ctx, "mutation", fn, argsArray, this.with(options));
  }
  /** Enqueues a query (its result goes to `onComplete`; never retried). */
  enqueueQuery<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"query", Args, Return>, fnArgs: Args, options?: EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId> {
    return enqueue(this.component, ctx, "query", fn, fnArgs, this.with(options));
  }
  enqueueQueryBatch<Ctx extends WriteCtx, Args, Context, Return, Done = AnyDone>(ctx: Ctx, fn: Work<"query", Args, Return>, argsArray: Args[], options?: EnqueueOptions<Context, Return, Done>): Out<Ctx, WorkId[]> {
    return enqueueBatch(this.component, ctx, "query", fn, argsArray, this.with(options));
  }

  /**
   * Cancels an item. One that has not started, or that waits for a retry, never runs again and finishes as canceled. An
   * action that is running goes on, and finishes with the outcome it has: `success`, `failed`, or `canceled` when it
   * fails and would have been retried.
   */
  cancel<Ctx extends WriteCtx>(ctx: Ctx, id: WorkId): Out<Ctx, void> {
    return then(ctx.runMutation(this.component.lib.cancel, { id }), () => undefined) as Out<Ctx, void>;
  }
  /** Cancels every item enqueued so far, as `cancel` does. `limit` (Convex's page size) has no effect. */
  cancelAll<Ctx extends WriteCtx>(ctx: Ctx, _options?: { limit?: number }): Out<Ctx, void> {
    return then(ctx.runMutation(this.component.lib.cancelAll, {}), () => undefined) as Out<Ctx, void>;
  }

  /** `pending` (also while a retry waits), `running` or `finished` (also an unknown id). Reactive in queries. */
  status<Ctx extends ReadCtx>(ctx: Ctx, id: WorkId): Out<Ctx, Status> {
    return then(this.statusBatch(ctx, [id]) as Status[] | Promise<Status[]>, (s) => s[0]!) as Out<Ctx, Status>;
  }
  statusBatch<Ctx extends ReadCtx>(ctx: Ctx, ids: WorkId[]): Out<Ctx, Status[]> {
    return ctx.runQuery(this.component.lib.states, { ids }) as Out<Ctx, Status[]>;
  }

  /** An `onComplete` mutation: `export const done = pool.defineOnComplete({ context: v.string(), handler: (ctx, { workId, context, result }) => { ... } })`. */
  defineOnComplete<DataModel extends GenericDataModel = AnyDataModel, Context extends GenericValidator = VUnsafeAny, Return extends GenericValidator = VUnsafeAny>(o: {
    context?: Context;
    returnValue?: Return;
    /** Synchronous, as every mutation. */
    handler: (ctx: MutationCtx<DataModel, AppClaims>, args: { workId: WorkId; context: Infer<Context>; result: RunResult<Infer<Return>> }) => void | null;
  }): RegisteredMutation<"internal", OnCompleteArgs<Infer<Context>, Infer<Return>>, null> {
    return internalMutationGeneric({
      args: vOnCompleteArgs(o.context, o.returnValue),
      handler: o.handler as (ctx: MutationCtx<DataModel, AppClaims>, args: unknown) => null,
    }) as unknown as RegisteredMutation<"internal", OnCompleteArgs<Infer<Context>, Infer<Return>>, null>;
  }
}
