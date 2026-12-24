// The types, as an app with Convex's calls meets them. Checked by `tsgo -b`, never run.
import type { FunctionReference as EmberReference } from "@freecorps/ember-client";
import { ConvexHttpClient } from "../src/browser.ts";
import { ConvexReactClient, usePaginatedQuery, useAction, useMutation, useQueries, useQuery, useQuery_experimental, type OptionalRestArgsOrSkip, type PaginatedQueryArgs, type PaginatedQueryItem, type QueryOptions, type ReactMutation } from "../src/react.ts";
import { convexAction, convexQuery } from "../src/react-query.ts";
import { anyApi, makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType, type PaginationOptions, type PaginationResult } from "../src/server.ts";
import { v, type GenericId, type Infer, type JSONValue, type NumericValue, type OptionalProperty, type VId, type VObject, type VString, type Validator, type Value } from "../src/values.ts";
import type * as Convex from "convex/server";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(): T | void => {};

type Row = { _id: GenericId<"items">; n: number };
declare const list: FunctionReference<"query", "public", { list: string }, Row[]>;
declare const count: FunctionReference<"query", "public", Record<string, never>, number>;
declare const page: FunctionReference<"query", "public", { list: string; paginationOpts: PaginationOptions }, PaginationResult<Row>>;
declare const add: FunctionReference<"mutation", "public", { n: number }, null>;
declare const run: FunctionReference<"action", "public", { n: number }, string>;
declare const secret: FunctionReference<"query", "internal", { n: number }, null>;
declare const named: EmberReference<"query", "public", { n: number }, null, never, { readonly kind: "org" }>;
declare const client: ConvexReactClient;
declare const http: ConvexHttpClient;

export function Component() {
  const rows = useQuery(list, { list: "a" });
  is<Equal<typeof rows, Row[] | undefined>>();
  useQuery(list, "skip");
  useQuery(count);
  useQuery(count, "skip");
  // @ts-expect-error the arguments are missing
  useQuery(list);
  // @ts-expect-error of the wrong type
  useQuery(list, { list: 1 });
  // @ts-expect-error a mutation is no query
  useQuery(add, { n: 1 });
  // @ts-expect-error an internal function has no caller here
  useQuery(secret, { n: 1 });

  const state = useQuery_experimental({ query: list, args: { list: "a" } });
  if (state.status === "success") is<Equal<typeof state.data, Row[]>>();
  if (state.status === "error") is<Equal<typeof state.error, Error>>();
  const thrown = useQuery_experimental({ query: list, args: "skip", throwOnError: true });
  is<Equal<typeof thrown.status, "pending" | "success">>();
  useQueries({ a: { query: list, args: { list: "a" } } });

  const p = usePaginatedQuery(page, { list: "a" }, { initialNumItems: 5 });
  is<Equal<typeof p.results, Row[]>>();
  if (p.status === "LoadingFirstPage") is<Equal<typeof p.isLoading, true>>();
  usePaginatedQuery(page, "skip", { initialNumItems: 5 });
  // @ts-expect-error `paginationOpts` is the hook's
  usePaginatedQuery(page, { list: "a", paginationOpts: { numItems: 1, cursor: null } }, { initialNumItems: 5 });
  // @ts-expect-error not a paginated query
  usePaginatedQuery(list, { list: "a" }, { initialNumItems: 5 });
  // @ts-expect-error `initialNumItems` is required
  usePaginatedQuery(page, { list: "a" }, {});

  const write = useMutation(add);
  is<Equal<typeof write, ReactMutation<typeof add>>>();
  const written = write({ n: 1 });
  is<Equal<typeof written, Promise<null>>>();
  write.withOptimisticUpdate((store, { n }) => {
    store.setQuery(count, {}, (store.getQuery(count) ?? 0) + n);
    // @ts-expect-error a value of another type
    store.setQuery(count, {}, "one");
  });
  // @ts-expect-error an update is synchronous
  write.withOptimisticUpdate(async () => {});
  // @ts-expect-error the arguments are missing
  void write();
  const answer = useAction(run)({ n: 1 });
  is<Equal<typeof answer, Promise<string>>>();
}

export function shards() {
  // @ts-expect-error Runs in "org" shards
  useQuery(named, { n: 1 });
  // @ts-expect-error the same for each call
  void client.query(named, { n: 1 });
  // @ts-expect-error
  client.watchQuery(named, { n: 1 });
  // @ts-expect-error
  void http.query(named, { n: 1 });
  // @ts-expect-error
  convexQuery(named, { n: 1 });
}

export function clients() {
  is<Equal<ReturnType<typeof http.query<typeof list>>, Promise<Row[]>>>();
  void http.mutation(add, { n: 1 }, { skipQueue: true });
  void client.mutation(add, { n: 1 }, { optimisticUpdate: (store) => void store.getAllQueries(list) });
  client.setAuth(async ({ forceRefreshToken }) => (forceRefreshToken ? "a" : null), (isAuthenticated) => void (isAuthenticated satisfies boolean));
  // @ts-expect-error not supported on Ember
  void http.consistentQuery(count);
  // @ts-expect-error not supported on Ember
  new ConvexReactClient("https://x.test", { onServerDisconnectError: () => {} });
  convexQuery(list, { list: "a" });
  convexQuery(count);
  is<Equal<typeof live.staleTime, unknown> extends true ? false : true>();
  convexAction(run, { n: 1 });
  // @ts-expect-error the arguments are missing
  convexQuery(list);
}
const live = convexQuery(list, "skip");

// References by name, as Convex writes them.
export const byName = makeFunctionReference<"query", { n: number }, string>("items:one");
is<Equal<FunctionArgs<typeof byName>, { n: number }>>();
is<Equal<FunctionReturnType<typeof byName>, string>>();
is<Equal<PaginatedQueryArgs<typeof page>, { list: string }>>();
is<Equal<PaginatedQueryItem<typeof page>, Row>>();
is<Equal<OptionalRestArgsOrSkip<typeof list>, [args: { list: string } | "skip"]>>();
void http.query(anyApi.items!.list!, { any: "thing" });
export const value: Value = { a: [1, 1n, null, new Uint8Array()], b: undefined };
// Types that an app names itself: the fifth parameter, the validators, plain JSON.
declare const inComponent: FunctionReference<"query", "public", { list: string }, Row[], string | undefined>;
is<Equal<typeof inComponent, typeof list>>();
export const nullable = <T extends Validator<any, "required", any>>(inner: T) => v.union(inner, v.null());
is<Equal<Infer<ReturnType<typeof nullable<VString>>>, string | null>>();
export const name: Validator<string> = v.string();
export const maybe: Validator<string | undefined, OptionalProperty> = v.optional(v.string());
export const id: VId<GenericId<"items">> = v.id("items");
export const row: VObject<{ n: number }, { n: ReturnType<typeof v.number> }> = v.object({ n: v.number() });
// @ts-expect-error of another type
export const wrong: Validator<string> = v.number();
export const json: JSONValue = { a: [1, "b", null, true] };
export const numeric: NumericValue[] = [1, 1n];
export const options: QueryOptions<typeof list> = { query: list, args: { list: "a" } };
// The kinds and the visibility are Convex's.
is<Equal<Convex.FunctionType, import("../src/server.ts").FunctionType>>();
is<Equal<Convex.FunctionVisibility, import("../src/server.ts").FunctionVisibility>>();
is<Equal<Convex.PaginationResult<Row>["page"], PaginationResult<Row>["page"]>>();
