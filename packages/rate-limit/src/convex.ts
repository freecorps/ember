/**
 * `@freecorps/ember-rate-limit/convex`: the names, option shapes and types of `@convex-dev/rate-limiter` 0.5.0 over
 * this package's algorithms, tables and GC, so that a Convex app keeps its calls:
 *
 *   // ember/ember.config.ts
 *   import { rateLimiter } from "@freecorps/ember-rate-limit/convex";
 *   export default defineApp().use(rateLimiter);
 *
 *   // ember/limits.ts
 *   import { MINUTE, RateLimiter } from "@freecorps/ember-rate-limit/convex";
 *   const limiter = new RateLimiter(components.rateLimiter, { send: { kind: "token bucket", rate: 10, period: MINUTE } });
 *   limiter.limit(ctx, "send", { key: userId, throws: true });
 *   limiter.limit(ctx, `ai:${model}`, { config: { kind: "fixed window", rate: 5, period: MINUTE } });
 *
 * In a query or a mutation the calls return their value (PLAN D6), in an action a Promise. What else is not as in
 * Convex: README.md, "Coming from Convex".
 */
import {
  AppError,
  defineComponent,
  EmberError,
  mutationGeneric,
  queryGeneric,
  stableHash,
  v,
  type AnyDataModel,
  type FunctionReference,
  type GenericDataModel,
  type AppClaims,
  type QueryCtx,
} from "@freecorps/ember-server";
import { DAY, type RateLimitConfig as Config, type RateLimitState } from "./algorithms.ts";
import { dashboard, dashboardFunctions, edgeBindingsOf, functions, installConfigValidator, mutation, query, row, save, schema, type ReadCtx } from "./component.ts";

export { SECOND, MINUTE, HOUR, DAY } from "./algorithms.ts";
export const WEEK = 7 * DAY;

// ---------------------------------------------------------------------------------------------------- shapes

type Common = {
  /** Tokens added per `period`. */
  rate: number;
  /** ms. */
  period: number;
  /** The most tokens that accumulate (default `rate`). */
  capacity?: number;
  /** How far below zero reservations may go (default: any). */
  maxReserved?: number;
  /** Ember keeps one row per name and key: only 1 is accepted. */
  shards?: 1;
  /** `"asynchronously"` is refused: a limit is always exact. */
  applyUpdates?: "transactionally";
};
export type RateLimitConfig =
  | ({ kind: "token bucket"; start?: null } & Common)
  | ({
      kind: "fixed window";
      /** What the windows are aligned to (ms, UTC). Default: a phase of its own for each name and key. */
      start?: number;
    } & Common);
/** As the component receives it: `shards` and `applyUpdates` are refused there, with a message that says why. */
type AnyConfig = (({ kind: "token bucket"; start?: null } | { kind: "fixed window"; start?: number }) & Omit<Common, "shards" | "applyUpdates">) & {
  shards?: number;
  applyUpdates?: "transactionally" | "asynchronously";
};

export type RateLimitArgs = {
  name: string;
  /** Omitted: one bucket for the whole `name`. */
  key?: string | undefined;
  /** Tokens to take (default 1). */
  count?: number | undefined;
  /** Takes the tokens ahead of time: `ok` with the `retryAfter` to wait before doing the work. */
  reserve?: boolean | undefined;
  /** Throws (`isRateLimitError`) whenever there is a `retryAfter`, a reservation's included: nothing is taken then. */
  throws?: boolean | undefined;
  config: RateLimitConfig;
};
export type CreditArgs = Pick<RateLimitArgs, "name" | "key" | "count" | "config">;
export type RateLimitReturns = { ok: true; retryAfter?: number } | { ok: false; retryAfter: number };
export type RateLimitError = { kind: "RateLimited"; name: string; retryAfter: number };
export type GetValueReturns = { value: number; ts: number; shard: number; config: RateLimitConfig };

const common = {
  rate: v.number(),
  period: v.number(),
  capacity: v.optional(v.number()),
  maxReserved: v.optional(v.number()),
  shards: v.optional(v.number()),
  applyUpdates: v.optional(v.union(v.literal("transactionally"), v.literal("asynchronously"))),
};
const configValidator = v.union(
  v.object({ kind: v.literal("token bucket"), ...common, start: v.optional(v.null()) }),
  v.object({ kind: v.literal("fixed window"), ...common, start: v.optional(v.number()) }),
);
const bucketArgs = { name: v.string(), key: v.optional(v.string()) };
const limitArgs = { ...bucketArgs, count: v.optional(v.number()), reserve: v.optional(v.boolean()), throws: v.optional(v.boolean()), config: configValidator };
const limitReturns = v.union(v.object({ ok: v.literal(true), retryAfter: v.optional(v.number()) }), v.object({ ok: v.literal(false), retryAfter: v.number() }));
const valueReturns = v.object({ value: v.number(), ts: v.number(), shard: v.number(), config: configValidator });

/** Whether `error` is what `throws: true` throws, on the server or on a client. */
export function isRateLimitError(error: unknown): error is { data: RateLimitError } {
  return error instanceof Error && (error as { data?: { kind?: unknown } | null }).data?.kind === "RateLimited";
}

// ---------------------------------------------------------------------------------------------------- the math

const invalid = (message: string) => new EmberError("ValidationError", message);

/** Refuses, by name, the options that Ember has no use for. A number is let be, whatever it is: `step` does with it what Convex's does. */
function checked(name: string, c: AnyConfig): Config {
  if (c.applyUpdates === "asynchronously") throw invalid(`Rate limit ${name}: applyUpdates "asynchronously" is not supported; a limit is exact and its writes are part of the mutation (remove the option)`);
  if (c.shards !== undefined && c.shards !== 1) throw invalid(`Rate limit ${name}: shards is not supported; a limit has one row per name and key in each Ember shard (remove the option)`);
  return c as Config;
}

/**
 * Convex's arithmetic, operation by operation (`calculateRateLimit` in its shared.ts), so that a negative rate, a period of 0
 * and `NaN` come to what they do there. Only the wait is rounded up, to whole ms.
 * A fixed window's `start` counts for the first window alone: from then on each follows the stored one.
 */
function step(c: Config, prev: RateLimitState | null, now: number, count: number, phase: () => number) {
  const { rate, period } = c;
  const max = c.capacity ?? rate;
  const isWindow = c.kind === "fixed window";
  const from = prev ? { value: Number.isFinite(prev.value) ? prev.value : max, ts: prev.ts } : { value: max, ts: isWindow ? (c.start ?? phase()) : now };
  const periods = isWindow ? Math.floor((now - from.ts) / period) : 0;
  const value = Math.min(from.value + (isWindow ? rate * periods : ((now - from.ts) * rate) / period), max) - count;
  const ts = isWindow ? from.ts + periods * period : now;
  const wait = isWindow ? ts + period * Math.ceil(-value / rate) - now : (-value * period) / rate;
  // (With a negative rate the wait is behind: rounded to what is not 0 either.)
  return { value, ts, retryAfter: value < 0 ? (wait < 0 ? Math.floor(wait) : Math.ceil(wait)) : undefined, windowStart: isWindow ? from.ts : undefined };
}

/**
 * The tokens left after taking `count`, and how long until they are not negative (whole ms, rounded up). For a client
 * that keeps `getValue`'s result current without calling the server.
 */
export function calculateRateLimit(
  existing: { value: number; ts: number } | null,
  config: RateLimitConfig,
  now: number = Date.now(),
  count: number = 0,
): { value: number; ts: number; retryAfter: number | undefined; windowStart: number | undefined } {
  return step(checked("", config), existing, now, count, () => now - Math.floor(Math.random() * config.period));
}

// ---------------------------------------------------------------------------------------------------- component

type Bucket = { name: string; key?: string | undefined; config: unknown };

/** The bucket's row, and what it has at `ctx.now` once `count` is taken. */
function bucket(ctx: ReadCtx, a: Bucket, count: number) {
  const config = checked(a.name, a.config as AnyConfig);
  const cur = row(ctx, a.name, a.key ?? "");
  // The same for the same bucket: a random one would start a new window each time the GC deletes a full bucket.
  const { period } = config;
  const phase = () => ctx.now - ((((ctx.now - Math.floor((stableHash(`${a.name}\0${a.key ?? ""}`) / 2 ** 32) * period)) % period) + period) % period);
  const now = step(config, cur, ctx.now, count, phase);
  return { config: config.kind === "fixed window" ? { ...config, start: now.ts } : config, cur, max: config.capacity ?? config.rate, ...now };
}

function checkCount(name: string, count: number, most = Infinity) {
  if (!Number.isFinite(count) || count < 0) throw invalid(`Rate limit ${name} count ${count} must be a finite number >= 0.`);
  if (count > most) throw invalid(`Rate limit ${name} count ${count} exceeds ${most}.`);
}

/** (`retryAfter` may be infinite: with a rate of 0 the tokens never come.) */
function checkState(name: string, count: number, s: RateLimitState) {
  if (!Number.isFinite(s.value) || !Number.isFinite(s.ts)) throw invalid(`Rate limit ${name} count ${count} is too large to track.`);
}

/** `lib:rateLimit` without its write, which is all of `lib:checkRateLimit`. */
function decide(ctx: ReadCtx, a: Bucket & { count?: number | undefined; reserve?: boolean | undefined; throws?: boolean | undefined }) {
  const { count = 1, reserve = false } = a;
  const b = bucket(ctx, a, count);
  const { value, ts, retryAfter, config } = b;
  checkCount(a.name, count, reserve ? b.max + (config.maxReserved ?? Infinity) : b.max);
  checkState(a.name, count, b);
  if (retryAfter && a.throws) throw new AppError("RateLimited", `Rate limit ${a.name} exceeded; retry in ${retryAfter} ms`, { kind: "RateLimited", name: a.name, retryAfter }, 429);
  const isRefused = value < 0 && (!reserve || (config.maxReserved !== undefined && -value > config.maxReserved));
  const status: RateLimitReturns = isRefused ? { ok: false, retryAfter: retryAfter! } : { ok: true, ...(retryAfter !== undefined && { retryAfter }) };
  return { ...b, state: isRefused ? undefined : { value, ts }, status };
}

/**
 * The least time a bucket stays after its last write. Each call brings its config, so the next one may be slower than the
 * one that wrote the row, and still count what was taken; Convex never deletes the row.
 */
const KEEP_MS = DAY;

const lib = {
  rateLimit: mutation({
    args: limitArgs,
    returns: limitReturns,
    handler: (ctx, a) => {
      const { config, cur, state, status } = decide(ctx, a);
      if (state) save(ctx, config, a.name, a.key ?? "", cur, state, KEEP_MS);
      return status;
    },
  }),
  checkRateLimit: query({ args: limitArgs, returns: limitReturns, handler: (ctx, a) => decide(ctx, a).status }),
  creditRateLimit: mutation({
    args: { ...bucketArgs, count: v.number(), config: configValidator },
    returns: v.null(),
    handler: (ctx, a) => {
      checkCount(a.name, a.count);
      const { config, cur, max, value, ts } = bucket(ctx, a, 0);
      if (!cur) return null; // no row: a full bucket
      const credited = Math.min(Math.max(max - value, 0), a.count);
      if (!(credited > 0)) return null;
      // (Convex writes it, and every later call throws, whatever its config, until a reset.)
      checkState(a.name, a.count, { value, ts });
      save(ctx, config, a.name, a.key ?? "", cur, { value: value + credited, ts }, KEEP_MS);
      return null;
    },
  }),
  resetRateLimit: mutation({
    args: bucketArgs,
    returns: v.null(),
    handler: (ctx, a) => {
      const cur = row(ctx, a.name, a.key ?? "");
      if (cur) ctx.db.delete(cur._id);
      return null;
    },
  }),
  /** The stored state, not brought up to now: `calculateRateLimit` does that where it is shown. */
  getValue: query({
    args: { ...bucketArgs, config: configValidator, sampleShards: v.optional(v.number()) },
    returns: valueReturns,
    handler: (ctx, a) => {
      checked(a.name, a.config);
      const cur = row(ctx, a.name, a.key ?? "");
      const config = { ...a.config, shards: 1, capacity: a.config.capacity ?? a.config.rate };
      const { value, ts } = cur ?? { value: config.capacity, ts: 0 };
      if (config.kind === "fixed window" && !config.start) config.start = ts;
      return { value, ts, shard: 0, config };
    },
  }),
  gc: functions.lib.gc,
  /** The dashboard's. */
  reset: functions.lib.reset,
};

const { limits: _limits, ...installConfig } = installConfigValidator.fields;

/** `components.rateLimiter`. Its install config is `rateLimit`'s without `limits` (they come with each call): the GC, Cloudflare's bindings. */
export const rateLimiter = defineComponent({
  name: "rateLimiter",
  schema,
  functions: { lib, dashboard: dashboardFunctions },
  config: v.optional(v.object(installConfig)),
  bindings: (config) => edgeBindingsOf(config),
  dashboard,
});

type Wire = { name: string; key?: string; config: AnyConfig };
type WireLimit = Wire & { count?: number; reserve?: boolean; throws?: boolean };
/** What `components.<name>` of the rateLimiter component looks like. */
export type RateLimiterComponent = {
  lib: {
    rateLimit: FunctionReference<"mutation", "public", WireLimit, RateLimitReturns>;
    checkRateLimit: FunctionReference<"query", "public", WireLimit, RateLimitReturns>;
    creditRateLimit: FunctionReference<"mutation", "public", Wire & { count: number }, null>;
    resetRateLimit: FunctionReference<"mutation", "public", Omit<Wire, "config">, null>;
    getValue: FunctionReference<"query", "public", Wire & { sampleShards?: number }, Omit<GetValueReturns, "config"> & { config: AnyConfig }>;
  };
};

// ---------------------------------------------------------------------------------------------------- RateLimiter

// Method syntax: any ctx's typed `runQuery`/`runMutation` fits (parameters are compared bivariantly).
type AnyReadCtx = { runQuery(fn: unknown, args?: unknown): unknown };
type AnyWriteCtx = AnyReadCtx & { runMutation(fn: unknown, args?: unknown): unknown };
/** A value in a query or a mutation, a Promise in an action. */
type Out<Ctx, T> = Ctx extends { db: object } ? T : Promise<T>;

type Limited<Limits, Name, Args> = { [K in keyof Args as K extends "name" | "config" ? never : K]: Args[K] } & (Name extends keyof Limits ? unknown : { /** The limit's config: `name` is not one of the constructor's. */ config: RateLimitConfig });
/** The options may be left out for a limit named in the constructor. */
type Options<Limits, Name, Args> = Name extends keyof Limits ? [options?: Limited<Limits, Name, Args>] : [options: Limited<Limits, Name, Args>];
type ValueOptions = { key?: string | undefined; /** No effect (one shard). */ sampleShards?: number };
type HookOptions<DataModel extends GenericDataModel> = {
  /** The bucket's key, or how to get it (synchronous, PLAN D6); a key sent by the client is refused without a function. */
  key?: string | ((ctx: QueryCtx<DataModel, AppClaims>, keyFromClient?: string) => string);
  sampleShards?: number;
};
type Given = { config?: RateLimitConfig; [option: string]: unknown };

/** Named limits, or any name with its `config` in the call. */
export class RateLimiter<Limits extends Record<string, RateLimitConfig> = Record<never, never>> {
  constructor(
    public component: RateLimiterComponent,
    public limits?: Limits,
  ) {}

  /** Whether `limit` would succeed now. Takes nothing. */
  check<Ctx extends AnyReadCtx, Name extends string = keyof Limits & string>(ctx: Ctx, name: Name, ...options: Options<Limits, Name, RateLimitArgs>): Out<Ctx, RateLimitReturns> {
    return ctx.runQuery(this.component.lib.checkRateLimit, this.args(name, options[0])) as Out<Ctx, RateLimitReturns>;
  }

  /** Takes `count` tokens, or says when to come back. */
  limit<Ctx extends AnyWriteCtx, Name extends string = keyof Limits & string>(ctx: Ctx, name: Name, ...options: Options<Limits, Name, RateLimitArgs>): Out<Ctx, RateLimitReturns> {
    return ctx.runMutation(this.component.lib.rateLimit, this.args(name, options[0])) as Out<Ctx, RateLimitReturns>;
  }

  /** Gives `count` tokens back (default 1), up to the capacity. */
  credit<Ctx extends AnyWriteCtx, Name extends string = keyof Limits & string>(ctx: Ctx, name: Name, ...options: Options<Limits, Name, CreditArgs>): Out<Ctx, void> {
    return nothing(ctx.runMutation(this.component.lib.creditRateLimit, this.args(name, { count: 1, ...defined(options[0]) }))) as Out<Ctx, void>;
  }

  /** Back to a full bucket. */
  reset<Ctx extends AnyWriteCtx, Name extends string = keyof Limits & string>(ctx: Ctx, name: Name, args?: { key?: string | undefined; config?: RateLimitConfig }): Out<Ctx, void> {
    return nothing(ctx.runMutation(this.component.lib.resetRateLimit, defined({ name, key: args?.key }))) as Out<Ctx, void>;
  }

  /** The tokens as last stored, when, and the config: what `calculateRateLimit` takes. */
  getValue<Ctx extends AnyReadCtx, Name extends string = keyof Limits & string>(ctx: Ctx, name: Name, ...options: Options<Limits, Name, ValueOptions>): Out<Ctx, GetValueReturns> {
    return ctx.runQuery(this.component.lib.getValue, this.args(name, options[0])) as Out<Ctx, GetValueReturns>;
  }

  /** Public functions for a client that shows the limit: `export const { getRateLimit, getServerTime } = limiter.hookAPI("send")`. */
  hookAPI<DataModel extends GenericDataModel = AnyDataModel, Name extends string = keyof Limits & string>(name: Name, ...options: Options<Limits, Name, HookOptions<DataModel>>) {
    const { key: keyOrFn, ...rest } = (options[0] ?? {}) as HookOptions<DataModel> & Given;
    return {
      getRateLimit: queryGeneric({
        args: { name: v.optional(v.string()), key: v.optional(v.string()), sampleShards: v.optional(v.number()), config: v.optional(configValidator) },
        returns: valueReturns,
        handler: (ctx, args) => {
          if (args.key && !keyOrFn) throw invalid("To allow client-provided key, provide a `key` function in the hook options.");
          const key = typeof keyOrFn === "function" ? keyOrFn(ctx as unknown as QueryCtx<DataModel, AppClaims>, args.key) : keyOrFn;
          return ctx.runQuery(this.component.lib.getValue, this.args(args.name ?? name, { ...rest, ...defined(args), key } as Given) as never);
        },
      }),
      getServerTime: mutationGeneric({ args: {}, returns: v.number(), handler: (ctx) => ctx.now }),
    };
  }

  private args(name: string, options: object | undefined): { name: string; config: RateLimitConfig } {
    const given = options as Given | undefined;
    const config = given?.config ?? this.limits?.[name];
    if (!config) throw new Error(`Rate limit ${name} not defined. You must provide a config inline or define it in the constructor.`);
    return defined({ ...given, name, config });
  }
}

export default RateLimiter;

/** Without the `undefined`s (Convex drops them; an Ember argument must not be one). */
const defined = <T extends object>(o: T | undefined): T => Object.fromEntries(Object.entries(o ?? {}).filter(([, x]) => x !== undefined)) as T;
const nothing = (r: unknown): void | Promise<void> => (r instanceof Promise ? r.then(() => undefined) : undefined);
