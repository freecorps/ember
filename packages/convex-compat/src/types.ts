// The types that `convex/server` and `convex/react` give a client, over Ember's references (convex 1.52.0). Internal:
// the entry points export them under Convex's names.
import type {
  FunctionArgs,
  FunctionReference as EmberReference,
  FunctionReturnType,
  FunctionType,
  NamedShardKind,
  PaginationOptions,
  PaginationResult,
  Visibility as FunctionVisibility,
} from "@freecorps/ember-client";

export type { FunctionArgs, FunctionReturnType, FunctionType, FunctionVisibility, PaginationOptions, PaginationResult };

/** What Convex types as `any`: the arguments and results of a reference that says nothing of them. */
export type Any = FunctionReturnType<EmberReference>;

/**
 * Convex's `FunctionReference`: a reference of `_generated/api` is one, whatever its errors and its shard. (Convex's
 * fifth parameter says which component a function is of. No client calls one, so nothing depends on it.)
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export type FunctionReference<Type extends FunctionType, Visibility extends FunctionVisibility = "public", Args = Any, ReturnType = Any, _ComponentPath = string | undefined> = EmberReference<Type, Visibility, Args, ReturnType>;

/**
 * `unknown`, or, for a function whose caller names the shard (`shard: "org"`), a text that no argument matches: none of
 * Convex's calls has a place for `{ shard }`.
 */
export type CallableHere<F> = [NamedShardKind<F>] extends [never] ? unknown : `Runs in "${NamedShardKind<F>}" shards: call it with { shard } through @freecorps/ember-react (useQuery, useMutation, ...) or client.ember`;

export type EmptyObject = Record<string, never>;
// (As Convex writes them: with arguments of any type the two sides make a union, and both calls are good.)
export type OptionalRestArgs<F extends EmberReference> = FunctionArgs<F> extends EmptyObject ? [args?: EmptyObject] : [args: FunctionArgs<F>];
export type OptionalRestArgsOrSkip<F extends EmberReference> = FunctionArgs<F> extends EmptyObject ? [args?: EmptyObject | "skip"] : [args: FunctionArgs<F> | "skip"];
export type ArgsAndOptions<F extends EmberReference, Options> = FunctionArgs<F> extends EmptyObject ? [args?: EmptyObject, options?: Options] : [args: FunctionArgs<F>, options?: Options];

export type QueryOptions<Query extends FunctionReference<"query">> = { query: Query; args: FunctionArgs<Query> };

/** A query that takes `paginationOpts` and returns a `PaginationResult`. */
export type PaginatedQueryReference = FunctionReference<"query", "public", { paginationOpts: PaginationOptions }, PaginationResult<Any>>;
export type PaginatedQueryArgs<Query extends PaginatedQueryReference> = { [K in keyof FunctionArgs<Query> as K extends "paginationOpts" ? never : K]: FunctionArgs<Query>[K] };
export type PaginatedQueryItem<Query extends PaginatedQueryReference> = FunctionReturnType<Query>["page"][number];

/** What an optimistic update reads and writes: Convex's three methods (Ember's store has more). */
export interface OptimisticLocalStore {
  getQuery<Query extends FunctionReference<"query">>(query: Query, ...args: OptionalRestArgs<Query>): FunctionReturnType<Query> | undefined;
  getAllQueries<Query extends FunctionReference<"query">>(query: Query): Array<{ args: FunctionArgs<Query>; value: FunctionReturnType<Query> | undefined }>;
  setQuery<Query extends FunctionReference<"query">>(query: Query, args: FunctionArgs<Query>, value: FunctionReturnType<Query> | undefined): void;
}
export type OptimisticUpdate<Args = Record<string, unknown>> = (localQueryStore: OptimisticLocalStore, args: Args) => void;
