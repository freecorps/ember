// `@convex-dev/react-query` (0.1.0) over @freecorps/ember-react-query. README, "Differences".
import { getFunctionName, stableStringify, unsafeRef } from "@freecorps/ember-client";
import { EmberQueryClient, emberQuery, emberQueryOneShot, type EmberQueryKey } from "@freecorps/ember-react-query";
import { hashKey, type QueryClient, type QueryFunction, type QueryFunctionContext, type QueryKey, type UseQueryOptions, type UseSuspenseQueryOptions } from "@tanstack/react-query";
import { wire } from "./copy.ts";
import { ConvexReactClient, type ConvexReactClientOptions } from "./client.ts";
import { ConvexHttpClient } from "./http-client.ts";
import { refHere } from "./refs.ts";
import type { Any, CallableHere, FunctionArgs, FunctionReference, FunctionReturnType } from "./types.ts";

export {
  useQuery as useConvexQuery,
  useQueries as useConvexQueries,
  usePaginatedQuery as useConvexPaginatedQuery,
  useMutation as useConvexMutation,
  useAction as useConvexAction,
  useConvex,
} from "./hooks.ts";
export { useConvexAuth } from "./auth.ts";
export { optimisticallyUpdateValueInPaginatedQuery } from "./optimistic.ts";

type Query = FunctionReference<"query">;
type Action = FunctionReference<"action">;
type ArgsOrSkip<F extends Query | Action> = keyof FunctionArgs<F> extends never ? [args?: Record<string, never> | "skip"] : Record<string, never> extends FunctionArgs<F> ? [args?: FunctionArgs<F> | "skip"] : [args: FunctionArgs<F> | "skip"];
/** (The same, for an app with `exactOptionalPropertyTypes` too.) */
type Exact<T> = { [K in keyof T]: Exclude<T[K], undefined> };
type Options<Kind extends string, F extends Query | Action> = UseQueryOptions<FunctionReturnType<F>, Error, FunctionReturnType<F>, [Kind, F, FunctionArgs<F>]>;

/**
 * The references that `convexQuery` and `convexAction` were called with, by name: a key holds the name alone, and the
 * reference says in which shard the function runs. One entry for each function of the app.
 */
const refs = new Map<string, Query | Action>();
function named(ref: Query | Action | string): string {
  const name = getFunctionName(ref);
  if (typeof ref !== "string") refs.set(name, ref);
  return name;
}
const refOf = (name: string) => refs.get(name) ?? unsafeRef<"query" | "action">(name);

const kindOf = (key: QueryKey): "query" | "action" | undefined => (key.length < 2 ? undefined : key[0] === "convexQuery" ? "query" : key[0] === "convexAction" ? "action" : undefined);

/** The Ember key of a `convexQuery` key: how the function is routed comes with it, when its reference was seen. */
function readKey(client: ConvexReactClient, key: QueryKey): EmberQueryKey | undefined {
  if (kindOf(key) !== "query") return undefined;
  const name = named(key[1] as Query | string);
  const args = wire(key[2] ?? {}) as Record<string, unknown> | "skip";
  const ref = refs.get(name);
  return ref ? emberQuery(refHere(client, ref) as Query, args).queryKey : ["ember", null, name, args];
}

export interface ConvexQueryClientOptions extends ConvexReactClientOptions {
  /** Can also be given later, to `connect`. */
  queryClient?: QueryClient;
  /** No effect: a server render on Ember reads each query's latest state, in one round trip. */
  dangerouslyUseInconsistentQueriesDuringSSR?: boolean;
}

/** Keeps the Convex queries in a TanStack QueryClient's cache live. */
export class ConvexQueryClient {
  readonly convexClient: ConvexReactClient;
  /** On a server only: what the queries and actions of the render go through. `setAuth(token)` on it signs them in. */
  readonly serverHttpClient: ConvexHttpClient | undefined;
  private readonly ember: EmberQueryClient;
  private connected: QueryClient | undefined;

  constructor(client: ConvexReactClient | string, options: ConvexQueryClientOptions = {}) {
    this.convexClient = typeof client === "string" ? new ConvexReactClient(client, options) : client;
    const { ember, url, defaultShard, logger, fetch } = this.convexClient;
    const server = typeof window === "undefined";
    this.ember = new EmberQueryClient(ember, { subscribeTo: "cached", readKey: (key) => readKey(this.convexClient, key) });
    if (server) this.serverHttpClient = new ConvexHttpClient(url, { defaultShard, logger, ...(fetch && { fetch }) });
    if (options.queryClient) this.connect(options.queryClient);
  }

  get queryClient(): QueryClient {
    if (!this.connected) throw new Error("ConvexQueryClient not connected to TanStack QueryClient.");
    return this.connected;
  }

  /** Follows the cache of `queryClient` from now on. */
  connect(queryClient: QueryClient): void {
    if (this.connected) throw new Error("already subscribed!");
    this.connected = queryClient;
    const own = queryClient.getDefaultOptions().queries?.queryKeyHashFn;
    this.ember.connect(queryClient);
    this.keepForTheSameUser();
    // (In place of Ember's, which `connect` sets; an app that set `hashFn(other)` keeps its `other`.)
    queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, queryKeyHashFn: own ?? this.hashFn() } });
  }

  /**
   * Ember empties the cache as soon as there is another source of tokens. Convex's stays, and here it does until the
   * source says who it is: the same user's stays for good.
   */
  private keepForTheSameUser(): void {
    const ember = this.ember as unknown as { identityChanged(): void };
    const empty = ember.identityChanged;
    let owed = false;
    let of: string | undefined;
    const settle = () => {
      const who = this.convexClient.who();
      if (who === "?") return;
      if (owed && who !== of) {
        empty.call(ember);
        // Ember's client does not know the actions' keys. One on the screen runs again, as who is signed in now.
        const action = (q: { queryKey: QueryKey }) => kindOf(q.queryKey) === "action";
        this.connected!.removeQueries({ predicate: (q) => action(q) && q.getObserversCount() === 0 });
        void this.connected!.resetQueries({ predicate: action });
      }
      owed = false;
      of = who;
    };
    ember.identityChanged = () => {
      owed = true;
      settle();
    };
    this.convexClient.onToken(settle);
    settle();
  }

  /** For the QueryClient's `queryFn`: runs the queries and actions of Convex, and `otherFetch` for other keys. */
  queryFn(otherFetch: QueryFunction<unknown, QueryKey> = notConvex) {
    return async <Q extends Query>(context: QueryFunctionContext<readonly unknown[]>): Promise<FunctionReturnType<Q>> => {
      const { queryKey } = context;
      const kind = kindOf(queryKey);
      if (!kind) return otherFetch(context);
      if (queryKey[2] === "skip") throw new Error("Skipped query should not actually be run, should { enabled: false }");
      const http = this.serverHttpClient;
      const args = (queryKey[2] ?? {}) as Record<string, unknown>;
      const ref = refHere(this.convexClient, refOf(named(queryKey[1] as Query | string)));
      if (kind === "action") return (http ?? this.convexClient).action(ref as Action, args);
      if (!http) return this.ember.fetch(queryKey);
      // What the browser needs to go on from this value goes into the cache with it.
      const { queryFn } = emberQueryOneShot(http.ember, ref as Query, args);
      return (queryFn as QueryFunction<unknown, EmberQueryKey>)({ ...context, queryKey: readKey(this.convexClient, queryKey)! } as QueryFunctionContext<EmberQueryKey>);
    };
  }

  /** For the QueryClient's `queryKeyHashFn`; `otherHashKey` is for the keys that are not Convex's. */
  hashFn(otherHashKey: (queryKey: readonly unknown[]) => string = hashKey) {
    return (queryKey: readonly unknown[]): string => {
      const kind = kindOf(queryKey);
      if (!kind) return String(queryKey[0]).startsWith("ember") ? this.ember.hashKey(queryKey) : otherHashKey(queryKey);
      // By the arguments as they are sent. (The very key when it has them already: Ember knows it by the array.)
      const args = wire(queryKey[2]);
      if (kind === "action") return stableStringify([queryKey[0], getFunctionName(queryKey[1] as Action | string), args]);
      return this.ember.hashKey(args === queryKey[2] ? queryKey : [queryKey[0], queryKey[1], args]);
    };
  }

  /** `convexQuery`, with this client's `queryFn` in it. */
  queryOptions = <Q extends Query>(funcRef: Q & CallableHere<Q>, queryArgs: FunctionArgs<Q>): Exact<Pick<Options<"convexQuery", Q>, "queryKey" | "queryFn" | "staleTime">> => ({
    queryKey: ["convexQuery", named(funcRef) as unknown as Q, wire(queryArgs)],
    queryFn: this.queryFn(),
    staleTime: Infinity,
  });
}

function notConvex(context: QueryFunctionContext<readonly unknown[]>): never {
  throw new Error(`Query key is not for a Convex Query: ${String(context.queryKey)}`);
}

const options = (kind: string, ref: Query | Action, args: unknown, skipped: unknown): Any => ({ queryKey: [kind, named(ref), args === "skip" ? skipped : wire(args ?? {})], staleTime: Infinity, ...(args === "skip" && { enabled: false }) });

/** TanStack options for a live query. The QueryClient's `queryFn` must be `convexQueryClient.queryFn()`. */
export function convexQuery<Q extends Query, A extends ArgsOrSkip<Q>>(
  funcRef: Q & CallableHere<Q>,
  ...argsOrSkip: A
): A[0] extends "skip" ? Exact<Pick<Options<"convexQuery", Q>, "queryKey" | "queryFn" | "staleTime" | "enabled">> : Exact<Pick<UseSuspenseQueryOptions<FunctionReturnType<Q>, Error, FunctionReturnType<Q>, ["convexQuery", Q, FunctionArgs<Q>]>, "queryKey" | "queryFn" | "staleTime">> {
  return options("convexQuery", funcRef, argsOrSkip[0], "skip");
}

/** TanStack options for an action's result. It is not live: refetch it as any other query. */
export function convexAction<A extends Action>(funcRef: A & CallableHere<A>, ...argsOrSkip: ArgsOrSkip<A>): Exact<Pick<Options<"convexAction", A>, "queryKey" | "queryFn" | "staleTime" | "enabled">> {
  return options("convexAction", funcRef, argsOrSkip[0], {});
}
