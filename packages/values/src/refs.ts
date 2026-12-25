// Function references and their contract (docs/design/dx.md §3.1), shared by @freecorps/ember-server,
// @freecorps/ember-client and the generated `_generated/api.d.ts` (which declares a structurally identical type, so a
// client never imports server code). Every `_*` field is phantom: at runtime a reference is a Proxy or a plain object
// carrying `Symbol.for("ember.functionName")`.

import { base64ToBytes } from "./json.ts";

export type FunctionType = "query" | "mutation" | "action";
export type Visibility = "public" | "internal";

/** One application error a function may throw (`defineErrors`): its stable code and the type of its payload. */
export type ErrorSpec<Code extends string = string, Data = unknown> = { readonly code: Code; readonly data: Data };

/**
 * Where a function runs (docs/design/dx.md §3.6). `kind`: the shard kind from `defineSchema({ shards })`;
 * `fromArg`: the argument holding the shard key (the client routes by it); `fromClaim`: the claim of the verified
 * identity holding it (`fromAuth("org")`: the Worker and the client route by it). Neither: the caller names the shard.
 */
export type ShardSpec = { readonly kind: string; readonly fromArg?: string; readonly fromClaim?: string; readonly operator?: OperatorSpec };

/**
 * Who may run a `fromAuth` function on a shard that is not their own (docs/design/operator-routing.md): the claim `claim`
 * equals one of `in`. `keepClaims`: the claims it sees then, besides the ones about the person. Server side only: no
 * generated client file has it.
 */
export type OperatorSpec = { readonly claim: string; readonly in: readonly (string | true)[]; readonly keepClaims: readonly string[] };

/** Made on first use: importing this module must not need `TextDecoder` (absent from older Hermes builds). */
let utf8: TextDecoder | undefined;

/**
 * The payload of a JWT, NOT verified (null: not a JWT). Only for routing hints: the client picks the shard of a
 * `fromAuth` function from it, and the shard checks the verified claim.
 */
export function unverifiedJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const p = JSON.parse((utf8 ??= new TextDecoder()).decode(base64ToBytes(parts[1]))) as unknown;
    return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The shard key a claim gives (`String` of a string or finite number; anything else is no key). Shared by the engine
 * check, the Worker's routing and the client, so all three read a claim the same way.
 */
export function claimKey(claims: Readonly<Record<string, unknown>> | null | undefined, claim: string): string | undefined {
  const v = claims?.[claim];
  if (typeof v === "string") return v.length ? v : undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

export interface FunctionReference<
  Type extends FunctionType = FunctionType,
  Vis extends Visibility = Visibility,
  Args = any,
  Returns = any,
  Errors extends ErrorSpec = ErrorSpec,
  Shard extends ShardSpec | null = ShardSpec | null,
> {
  readonly _type: Type;
  readonly _visibility: Vis;
  readonly _args: Args;
  readonly _returnType: Returns;
  /** The application errors it may throw (`never`: none). Absent on hand-written references (= any error). */
  readonly _errors?: Errors;
  /** The shard kind it runs in (`null`: any shard). Absent on hand-written references. */
  readonly _shard?: Shard;
}

export type AnyFunctionReference = FunctionReference<any, any, any, any, any, any>;
export type FunctionArgs<F extends AnyFunctionReference> = F["_args"];
export type FunctionReturnType<F extends AnyFunctionReference> = F["_returnType"];
/** The application errors of a function (`ErrorSpec` union); `never` when it declares and infers none. */
export type FunctionErrors<F> = F extends { readonly _errors?: infer E } ? (unknown extends E ? ErrorSpec : Exclude<E, undefined>) : ErrorSpec;
export type FunctionShard<F> = F extends { readonly _shard?: infer S } ? (unknown extends S ? ShardSpec | null : Exclude<S, undefined>) : ShardSpec | null;

/** Short names for app code: `Args<typeof api.messages.send>`, `Returns<...>`, `Errors<...>`. */
export type Args<F extends AnyFunctionReference> = F["_args"];
export type Returns<F extends AnyFunctionReference> = F["_returnType"];
export type Errors<F extends AnyFunctionReference> = FunctionErrors<F>;
/** The item type of a paginated function (`Returns<F>["page"][number]`). */
export type Item<F extends AnyFunctionReference> = F["_returnType"] extends { page: Array<infer T> } ? T : never;

/** Whether `{}` (no arguments) is a valid call. */
type NoArgs<A> = {} extends A ? true : false;

/** A shard name of a kind: `"room:<key>"`. */
export type ShardKey<K extends string = string> = `${K}:${string}`;
type ShardOf<F> = F extends { readonly _shard?: infer S } ? S : undefined;
/** A spec that routes by itself: by an argument (`{ room: "roomId" }`) or by a claim (`{ org: fromAuth("org") }`). */
type SelfRouted = { readonly kind: string; readonly fromArg: string } | { readonly kind: string; readonly fromClaim: string };
/** The shard kind a function routes to by itself (`shard: { room: "roomId" }`, `{ org: fromAuth("org") }`), or `never`. */
export type RoutedShardKind<F> = ShardOf<F> extends infer S ? (S extends SelfRouted & { readonly kind: infer K extends string } ? (string extends K ? never : K) : never) : never;
/** The shard kind a caller must name (`shard: "org"` → `{ shard: "org:<key>" }`), or `never`. */
export type NamedShardKind<F> = ShardOf<F> extends infer S
  ? S extends SelfRouted
    ? never
    : S extends { readonly kind: infer K extends string }
      ? string extends K
        ? never
        : K
      : never
  : never;
/** `O` with `shard` typed by the function's shard kind (and required when the caller must name it). */
export type OptionsFor<F, O> = [NamedShardKind<F>] extends [never]
  ? [RoutedShardKind<F>] extends [never]
    ? O
    : Omit<O, "shard"> & { shard?: ShardKey<RoutedShardKind<F>> }
  : Omit<O, "shard"> & { shard: ShardKey<NamedShardKind<F>> };
/** `[args?]` when the function takes no (required) arguments, `[args]` otherwise. */
export type OptionalRestArgs<F> = F extends AnyFunctionReference
  ? NoArgs<F["_args"]> extends true
    ? [args?: F["_args"]]
    : [args: F["_args"]]
  : [args?: Record<string, unknown>]; // a function name (server-side scheduling by name): untyped
/** `[args?, options?]` / `[args, options?]`; `[args, options]` when the caller must name the shard. */
export type ArgsAndOptions<F, O> = F extends AnyFunctionReference
  ? [NamedShardKind<F>] extends [never]
    ? NoArgs<F["_args"]> extends true
      ? [args?: F["_args"], options?: OptionsFor<F, O>]
      : [args: F["_args"], options?: OptionsFor<F, O>]
    : [args: F["_args"], options: OptionsFor<F, O>]
  : never;
/** Like `ArgsAndOptions`, with `"skip"` (React hooks) in place of the args. */
export type ArgsOrSkipAndOptions<F, O> = F extends AnyFunctionReference
  ? [NamedShardKind<F>] extends [never]
    ? NoArgs<F["_args"]> extends true
      ? [args?: F["_args"] | "skip", options?: OptionsFor<F, O>]
      : [args: F["_args"] | "skip", options?: OptionsFor<F, O>]
    : [args: F["_args"] | "skip", options: OptionsFor<F, O>]
  : never;

/**
 * The shard a call goes to: the option, else the function's routing argument (or, for `fromAuth`, the claim in
 * `claims`: the caller's identity), else the default. A function routed by a claim never falls back to the default:
 * without `claims` it is undefined, so a caller that has no identity at hand must resolve the claim itself. In
 * `EmberClient` every call site does (`shardOf`, and the optimistic store's `keyOf`/`getAllQueries` through
 * `currentClaimShard`, which reads the current token's claim), never this function's fallback.
 */
export function routeShard(
  ref: AnyFunctionReference | string,
  args: unknown,
  explicit: string | undefined,
  fallback: string | undefined,
  claims?: Readonly<Record<string, unknown>> | null,
): string | undefined {
  if (explicit) return explicit;
  const spec = getFunctionShard(ref);
  if (spec?.fromArg !== undefined) {
    const key = (args as Record<string, unknown> | null | undefined)?.[spec.fromArg];
    if (key !== undefined && key !== null) return `${spec.kind}:${String(key)}`;
  }
  if (spec?.fromClaim !== undefined) {
    const key = claimKey(claims, spec.fromClaim);
    return key === undefined ? undefined : `${spec.kind}:${key}`;
  }
  if (spec && fallback && !fallback.startsWith(`${spec.kind}:`)) return undefined;
  return fallback;
}

export const FUNCTION_NAME = Symbol.for("ember.functionName");
export const FUNCTION_SHARD = Symbol.for("ember.functionShard");

/** A reference to `"module:export"` (or `"dir/module:export"`) with the types you give it. */
export function makeFunctionReference<Type extends FunctionType, Args = Record<string, unknown>, Returns = unknown, Vis extends Visibility = Visibility>(
  name: string,
): FunctionReference<Type, Vis, Args, Returns> {
  return { [FUNCTION_NAME]: name } as unknown as FunctionReference<Type, Vis, Args, Returns>;
}

/**
 * An untyped reference by name: args are `Record<string, unknown>` and the result `unknown`. Typed APIs take only
 * references (`api.x.y`); this is the explicit way out (tests, dynamic dispatch, a function outside the generated api).
 * Never of a name that a client sent: on the server a reference reaches internal functions too. Map a key to references of your own.
 */
// The kind defaults to any kind (it is a reference by name: the server checks it).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function unsafeRef<Type extends FunctionType = any>(name: string): FunctionReference<Type, Visibility, Record<string, unknown>, unknown> {
  if (typeof name !== "string" || !name.includes(":")) throw new Error(`Ember: unsafeRef expects "module:export", got ${JSON.stringify(name)}`);
  return makeFunctionReference<Type>(name);
}

/** `"module:export"` of a reference (or of a name, returned as is). */
export function getFunctionName(ref: AnyFunctionReference | string): string {
  if (typeof ref === "string") return ref;
  const name = (ref as unknown as Record<symbol, unknown> | null)?.[FUNCTION_NAME];
  if (typeof name !== "string") throw new Error("Ember: not a function reference");
  return name;
}

/** The routing spec the generated `api.js` attaches to a reference (`undefined` for hand-made references). */
export function getFunctionShard(ref: AnyFunctionReference | string): ShardSpec | null | undefined {
  if (typeof ref === "string") return undefined;
  return (ref as unknown as Record<symbol, ShardSpec | null | undefined> | null)?.[FUNCTION_SHARD];
}

// ------------------------------------------------------------------------------------------------ results

/** `{ ok: true, value } | { ok: false, error }`: a call that does not throw (`toResult`, `mutation.safe()`). */
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** Awaits `p` and returns a `Result` instead of throwing. */
export async function toResult<T, E = unknown>(p: Promise<T>): Promise<Result<T, E>> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error: error as E };
  }
}

// ------------------------------------------------------------------------------------------------ pagination

/**
 * What a paginated query receives in `args.paginationOpts`. `maximumRowsRead`/`maximumBytesRead` (Convex's) end a page
 * early, as does the transaction's remaining `bytesRead`: the page then has fewer than `numItems` items.
 */
export type PaginationOptions = { numItems: number; cursor: string | null; endCursor?: string | null; maximumRowsRead?: number; maximumBytesRead?: number };
/** What a paginated query returns (`.paginate()`). */
export type PaginationResult<T> = { page: T[]; isDone: boolean; continueCursor: string };
