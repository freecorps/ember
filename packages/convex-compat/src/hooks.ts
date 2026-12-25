// The hooks of `convex/react` (1.52.0) over @freecorps/ember-react's. Internal: `/react` exports them.
import {
  EmberProvider,
  usePaginatedQuery as useEmberPaginatedQuery,
  useQueries as useEmberQueries,
  useQuery as useEmberQuery,
  useQueryState,
} from "@freecorps/ember-react";
import { getFunctionName, unsafeRef, type HydratedQuery } from "@freecorps/ember-client";
import { createContext, createElement, useCallback, useContext, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { ConnectionState, ConvexReactClient, MutationOptions } from "./client.ts";
import { copy, wire } from "./copy.ts";
import { refHere } from "./refs.ts";
import type {
  Any,
  CallableHere,
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  OptimisticUpdate,
  OptionalRestArgs,
  OptionalRestArgsOrSkip,
  PaginatedQueryArgs,
  PaginatedQueryItem,
  PaginatedQueryReference,
} from "./types.ts";

const ConvexContext = createContext<ConvexReactClient | undefined>(undefined);

/** Ember's own hooks work below it too: it is an `EmberProvider` as well. */
export function ConvexProvider({ client, children }: { client: ConvexReactClient; children?: ReactNode }): ReactNode {
  return createElement(ConvexContext.Provider, { value: client }, createElement(EmberProvider, { client: client.ember }, children));
}

/** The client, or `undefined` outside a `ConvexProvider`. */
export function useConvex(): ConvexReactClient {
  return useContext(ConvexContext) as ConvexReactClient;
}

function useClient(hook: string): ConvexReactClient {
  const client = useConvex();
  if (!client) throw new Error(`Could not find Convex client! \`${hook}\` must be used under \`ConvexProvider\`.`);
  return client;
}

// Ember's hooks, as these call them: the types were checked by Convex's signatures.
type Hook = (...args: unknown[]) => Any;
/** (`wire` leaves a text as it is: `"skip"` too.) */

/** The live value: `undefined` while it loads or with `"skip"`. An error is thrown to the error boundary. */
export function useQuery<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgsOrSkip<Query>): FunctionReturnType<Query> | undefined {
  return (useEmberQuery as Hook)(refHere(useClient("useQuery"), query), wire(args[0]));
}

export type UseQueryResult<QueryResult, ThrowOnError extends boolean = false> =
  | { status: "pending" }
  | { status: "success"; data: QueryResult }
  | (ThrowOnError extends true ? never : { status: "error"; error: Error });

/** `useQuery` with a state to `switch` on in place of a value or a throw. */
export function useQuery_experimental<Query extends FunctionReference<"query">, ThrowOnError extends boolean = false>(options: {
  query: Query & CallableHere<Query>;
  args: FunctionArgs<Query> | "skip";
  throwOnError?: ThrowOnError;
}): UseQueryResult<FunctionReturnType<Query>, ThrowOnError> {
  const { status, data, error } = (useQueryState as Hook)(refHere(useClient("useQuery_experimental"), options.query), wire(options.args));
  if (status === "error") {
    if (options.throwOnError) throw error;
    return { status, error } as UseQueryResult<FunctionReturnType<Query>, ThrowOnError>;
  }
  return status === "success" ? { status, data } : { status: "pending" };
}

export type RequestForQueries = Record<string, { query: FunctionReference<"query">; args: Record<string, Any> }>;

/** A value for each entry: `undefined` while it loads, an `Error` if it failed (never thrown). */
export function useQueries(queries: RequestForQueries): Record<string, Any | undefined | Error> {
  const client = useClient("useQueries");
  const requests = useMemo(() => Object.fromEntries(Object.entries(queries).map(([key, { query, args }]) => [key, { query: refHere(client, query), args: wire(args) }])), [client, queries]);
  return (useEmberQueries as Hook)(requests);
}

export type UsePaginatedQueryResult<Item> = {
  results: Item[];
  /** Asks for the next page. Nothing unless `status` is `"CanLoadMore"`. */
  loadMore: (numItems: number) => void;
} & ({ status: "LoadingFirstPage"; isLoading: true } | { status: "CanLoadMore"; isLoading: false } | { status: "LoadingMore"; isLoading: true } | { status: "Exhausted"; isLoading: false });
export type PaginationStatus = UsePaginatedQueryResult<unknown>["status"];
export type UsePaginatedQueryReturnType<Query extends PaginatedQueryReference> = UsePaginatedQueryResult<PaginatedQueryItem<Query>>;

/** The live pages of a query that takes `paginationOpts`. New arguments start over from the first page. */
export function usePaginatedQuery<Query extends PaginatedQueryReference>(
  query: Query & CallableHere<Query>,
  args: PaginatedQueryArgs<Query> | "skip",
  options: { initialNumItems: number },
): UsePaginatedQueryReturnType<Query> {
  const n: unknown = options?.initialNumItems;
  if (typeof n !== "number" || n < 0) throw new Error(`\`options.initialNumItems\` must be a positive number. Received \`${String(n)}\`.`);
  const list = (useEmberPaginatedQuery as Hook)(refHere(useClient("usePaginatedQuery"), query), wire(args), { initialNumItems: n }) as UsePaginatedQueryReturnType<Query>;
  const { results, status, loadMore: more } = list;
  const uses = useRef(0);
  // As on Convex: a new function for each state of the last page (an effect that lists it runs again), and each loads
  // one page. The last row is another object when its page changed.
  const loadMore = useMemo(() => {
    let ready = status === "CanLoadMore";
    return (numItems: number) => {
      if (!ready) return;
      ready = false;
      uses.current++;
      more(numItems);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [more, status, results[results.length - 1], uses.current]);
  // The app's own list, as its rows are (Ember's is read-only in development).
  const own = useMemo(() => [...results], [results]);
  return useMemo(() => ({ ...list, results: own, loadMore }), [list, own, loadMore]);
}

/** Who a preloaded value is of: the first user the client had while it was shown. */
const shownTo = new WeakMap<object, string>();

/**
 * The live value of a query that was read on the server (Ember's `preloadQuery`); until it comes, the one read there. A
 * value that was shown to somebody else is not: the component suspends.
 */
export function usePreloadedQuery<Query extends FunctionReference<"query">>(preloaded: HydratedQuery<FunctionReturnType<Query>>): FunctionReturnType<Query> {
  const client = useClient("usePreloadedQuery");
  const { fn, args, shard, value } = preloaded;
  const ref = useMemo(() => unsafeRef<"query">(fn), [fn]);
  const { status, data, error } = (useQueryState as Hook)(ref, args, { shard });
  const get = () => client.who();
  // (Its own to change, as on Convex: `value` may be shown again.)
  const rendered = useMemo(() => copy(value), [value]) as FunctionReturnType<Query>;
  const who = useSyncExternalStore(client.onToken, get, get);
  // (Before the token says who it is, it may well be them.)
  const known = who !== "?" && who !== "anon";
  if (known && !shownTo.has(preloaded)) shownTo.set(preloaded, who);
  if (status === "success") return data;
  if (status === "error") throw error;
  if ((shownTo.get(preloaded) ?? who) === who) return rendered;
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw client.first(ref, args, { shard }).catch(() => {});
}

// (The properties of a React event: a mutation given to `onClick` as it is.)
function notAnEvent(x: unknown): void {
  if (typeof x === "object" && x !== null && "bubbles" in x && "persist" in x && "isDefaultPrevented" in x)
    throw new Error("Convex function called with SyntheticEvent object. Wrap it: `onClick={() => mutate()}`.");
}

export interface ReactMutation<Mutation extends FunctionReference<"mutation">> {
  (...args: OptionalRestArgs<Mutation>): Promise<FunctionReturnType<Mutation>>;
  /** The mutation with an optimistic update, rolled back once the server answered. */
  withOptimisticUpdate<T extends OptimisticUpdate<FunctionArgs<Mutation>>>(optimisticUpdate: T & (ReturnType<T> extends Promise<Any> ? "Optimistic update handlers must be synchronous" : unknown)): ReactMutation<Mutation>;
}

function createMutation<Mutation extends FunctionReference<"mutation">>(client: ConvexReactClient, ref: Mutation, optimisticUpdate?: OptimisticUpdate<FunctionArgs<Mutation>>): ReactMutation<Mutation> {
  const run = client.mutation.bind(client) as (ref: Mutation, args: unknown, options: MutationOptions<FunctionArgs<Mutation>>) => Promise<FunctionReturnType<Mutation>>;
  const mutation = (args?: unknown) => {
    notAnEvent(args);
    return run(ref, args, { optimisticUpdate });
  };
  mutation.withOptimisticUpdate = (update: OptimisticUpdate<FunctionArgs<Mutation>>) => {
    if (optimisticUpdate) throw new Error(`Already specified optimistic update for mutation ${getFunctionName(ref)}`);
    return createMutation(client, ref, update);
  };
  return mutation as unknown as ReactMutation<Mutation>;
}

/** The same function until the client or the mutation changes. */
export function useMutation<Mutation extends FunctionReference<"mutation">>(mutation: Mutation & CallableHere<Mutation>): ReactMutation<Mutation> {
  const client = useClient("useMutation");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => createMutation<Mutation>(client, refHere(client, mutation)), [client, getFunctionName(mutation)]);
}

export interface ReactAction<Action extends FunctionReference<"action">> {
  (...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>>;
}

/** The same function until the client or the action changes. */
export function useAction<Action extends FunctionReference<"action">>(action: Action & CallableHere<Action>): ReactAction<Action> {
  const client = useClient("useAction");
  return useMemo(() => {
    const ref = refHere(client, action);
    const run = client.action.bind(client) as (ref: Action, args: unknown) => Promise<FunctionReturnType<Action>>;
    return (...args: unknown[]) => run(ref, args[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, getFunctionName(action)]) as ReactAction<Action>;
}

export function useConvexConnectionState(): ConnectionState {
  const client = useClient("useConvexConnectionState");
  const get = () => client.connectionState();
  return useSyncExternalStore(
    useCallback((listener) => client.subscribeToConnectionState(listener), [client]),
    get,
    get,
  );
}
