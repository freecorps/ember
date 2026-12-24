// `convex/browser` (1.52.0): `ConvexHttpClient`. (`ConvexClient` and `BaseConvexClient` are not provided: `EmberClient`
// of @freecorps/ember-client is Ember's client without a framework.)
export { ConvexHttpClient, type HttpMutationOptions } from "./http-client.ts";
export type { AuthTokenFetcher, ConnectionState, MutationOptions } from "./client.ts";
export type { PaginationStatus } from "@freecorps/ember-client";
export type { OptimisticLocalStore, OptimisticUpdate, QueryOptions } from "./types.ts";
