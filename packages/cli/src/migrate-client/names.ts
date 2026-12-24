// What `ember migrate convex-client` moves: a closed list of modules, and of the names each one gives. Anything that is
// not here is an item of the report. test/migrate-client-names.test.ts holds the lists against the packages' real
// exports, Convex's (every name is here or an item) and Ember's (every name here is there).

export const COMPAT = "@freecorps/ember-convex-compat";
const AUTH = "@freecorps/ember-auth";

export interface Moved {
  /** The module the import names from now on. */
  to: string;
  /** Values and types that are the same there. */
  names: ReadonlySet<string>;
  /** Packages the app needs for it. */
  needs: readonly string[];
}
const list = (names: string): ReadonlySet<string> => new Set(names.trim().split(/\s+/));

export const MODULES: Readonly<Record<string, Moved>> = {
  "convex/react": {
    to: `${COMPAT}/react`,
    needs: [COMPAT],
    names: list(`
      AuthLoading AuthRefreshing Authenticated ConvexProvider ConvexProviderWithAuth ConvexReactClient Unauthenticated
      insertAtBottomIfLoaded insertAtPosition insertAtTop optimisticallyUpdateValueInPaginatedQuery useAction useConvex
      useConvexAuth useConvexConnectionState useMutation usePaginatedQuery usePreloadedQuery useQueries useQuery
      useQuery_experimental
      AuthTokenFetcher ConvexAuthState ConvexReactClientOptions MutationOptions OptionalRestArgsOrSkip PaginatedQueryArgs
      PaginatedQueryItem PaginatedQueryReference PaginationStatus Preloaded QueryOptions ReactAction ReactMutation
      RequestForQueries UsePaginatedQueryResult UsePaginatedQueryReturnType UseQueryResult Watch`),
  },
  "convex/browser": {
    to: `${COMPAT}/browser`,
    needs: [COMPAT],
    names: list(`
      ConvexHttpClient
      AuthTokenFetcher ConnectionState HttpMutationOptions MutationOptions OptimisticLocalStore OptimisticUpdate
      PaginationStatus QueryOptions`),
  },
  "convex/server": {
    to: `${COMPAT}/server`,
    needs: [COMPAT],
    names: list(`
      anyApi getFunctionName makeFunctionReference
      AnyApi ArgsAndOptions FunctionArgs FunctionReference FunctionReturnType FunctionType FunctionVisibility
      OptionalRestArgs PaginationOptions PaginationResult`),
  },
  "convex/values": {
    to: `${COMPAT}/values`,
    needs: [COMPAT],
    names: list(`
      ConvexError compareValues v
      GenericId GenericValidator Infer JSONValue NumericValue ObjectType OptionalProperty PropertyValidators VAny VArray
      VBoolean VBytes VFloat64 VId VInt64 VLiteral VNull VObject VOptional VRecord VString VUnion Validator Value`),
  },
  "@convex-dev/react-query": {
    to: `${COMPAT}/react-query`,
    needs: [COMPAT, "@freecorps/ember-react-query"],
    names: list(`
      ConvexQueryClient convexAction convexQuery optimisticallyUpdateValueInPaginatedQuery useConvex useConvexAction
      useConvexAuth useConvexMutation useConvexPaginatedQuery useConvexQueries useConvexQuery
      ConvexQueryClientOptions`),
  },
  "@convex-dev/better-auth/react": { to: `${COMPAT}/better-auth/react`, needs: [COMPAT, AUTH], names: list("AuthBoundary ConvexBetterAuthProvider AuthClient") },
  "@convex-dev/better-auth/react-start": { to: `${COMPAT}/better-auth/react-start`, needs: [COMPAT, AUTH], names: list("convexBetterAuthReactStart") },
  "@convex-dev/better-auth/client/plugins": { to: `${COMPAT}/better-auth/client/plugins`, needs: [COMPAT, AUTH], names: list("convexClient") },
  "@convex-dev/agent/react": {
    to: "@freecorps/ember-agent/convex/react",
    needs: ["@freecorps/ember-agent"],
    names: list(`
      SmoothText optimisticallySendMessage toUIMessages useSmoothText useStreamingThreadMessages useStreamingUIMessages
      useThreadMessages useUIMessages
      SmoothTextOptions StreamQuery ThreadMessagesQuery UIMessage UIMessagesQuery`),
  },
};

/**
 * `--native`: the names that are the same in Ember's own packages. The compat package's tests hold them to it
 * (packages/convex-compat/test/native.test.tsx: the same component over both; native.typecheck.ts: the types).
 */
export const NATIVE: Readonly<Record<string, { to: string; names: ReadonlySet<string> }>> = {
  // (And only in the forms that ./native.ts knows.)
  "convex/react": { to: "@freecorps/ember-react", names: list("useMutation useQuery") },
  "convex/server": { to: "@freecorps/ember-client", names: list("getFunctionName FunctionArgs FunctionReturnType FunctionType PaginationOptions PaginationResult") },
  "convex/values": {
    to: "@freecorps/ember-values",
    names: list(`
      compareValues v
      GenericId GenericValidator Infer ObjectType PropertyValidators VAny VArray VBoolean VBytes VFloat64 VId VInt64
      VLiteral VNull VObject VOptional VRecord VString VUnion Validator`),
  },
};

/** Why the other names of the compat package stay on it. */
export const HOLDS: ReadonlyArray<readonly [names: ReadonlySet<string>, reason: string]> = [
  [list("AuthLoading AuthRefreshing Authenticated ConvexProvider ConvexProviderWithAuth ConvexReactClient Unauthenticated useConvex useConvexAuth useConvexConnectionState AuthBoundary AuthClient ConvexBetterAuthProvider convexBetterAuthReactStart convexClient AuthTokenFetcher ConvexAuthState ConvexReactClientOptions ConnectionState MutationOptions QueryOptions Watch"), "the client, its provider and the session: the last step, for the whole app at once"],
  [list("useAction ReactAction"), "waits for a connection; Ember's `useAction` rejects without one"],
  [list("usePaginatedQuery PaginatedQueryArgs PaginatedQueryItem PaginatedQueryReference PaginationStatus UsePaginatedQueryResult UsePaginatedQueryReturnType"), "gives a new `loadMore` with each page, and an effect that lists it runs again; Ember's stays the same function"],
  [list("useQueries RequestForQueries"), "gives answers of type `any`; Ember's are typed, with the error and `undefined`"],
  [list("useQuery_experimental UseQueryResult"), "has other states than Ember's `useQueryState`"],
  [list("usePreloadedQuery Preloaded"), "keeps the server's value on the screen for the first user who signs in"],
  [list("insertAtBottomIfLoaded insertAtPosition insertAtTop optimisticallyUpdateValueInPaginatedQuery OptimisticLocalStore OptimisticUpdate ReactMutation"), "optimistic updates write to Convex's store; Ember's has other types"],
  [list("ConvexHttpClient HttpMutationOptions"), "Ember has no client of this shape: `mutateOverHttp`, or an `EmberClient`"],
  [list("ConvexError"), "`instanceof ConvexError` tells the app's own errors; Ember's way is `isAppError`"],
  [list("FunctionReference AnyApi ArgsAndOptions FunctionVisibility OptionalRestArgs OptionalRestArgsOrSkip anyApi makeFunctionReference JSONValue NumericValue OptionalProperty Value"), "its type is another one than Ember's"],
  [list("ConvexQueryClient convexAction convexQuery useConvexAction useConvexMutation useConvexPaginatedQuery useConvexQueries useConvexQuery ConvexQueryClientOptions"), "React Query: the keys of its cache change, so all of it moves at once"],
];

/** What to do with a name that is not on its module's list. */
export const NAME_HINTS: Readonly<Record<string, string>> = {
  ConvexClient: "use `EmberClient` of `@freecorps/ember-client`",
  BaseConvexClient: "use `EmberClient` of `@freecorps/ember-client`",
  usePaginatedQuery_experimental: "use `usePaginatedQuery`",
  WithoutSystemFields: "write `Omit<Doc<\"table\">, \"_id\" | \"_creationTime\">`",
  crossDomainClient: "serve `/api/auth/*` from the web app itself: README of the compat package, \"Better Auth\"",
  components: "Ember has it in `_generated/server`",
  DataModel: "Ember has it in `_generated/server`",
  convexToJson: "use `encodeJson` of `@freecorps/ember-client`",
  jsonToConvex: "use `decodeJson` of `@freecorps/ember-client`",
};

const WITH_AUTH = "use `ConvexProviderWithAuth` of the compat package with a hook over the provider's own";
/** Modules that stay as they are, and why. */
export const LEFT: ReadonlyArray<readonly [RegExp, string]> = [
  [/^convex\/react-clerk$/, WITH_AUTH],
  [/^convex\/react-auth0$/, WITH_AUTH],
  [/^convex\/nextjs$/, "read on the server with `ConvexHttpClient` of the compat package, or with `preloadQuery` of `@freecorps/ember-react`"],
  [/^@convex-dev\/better-auth(\/|$)/, "the compat package has its `/react`, `/react-start` and `/client/plugins`; what a backend uses is the work of `ember migrate convex`"],
  [/^@convex-dev\/auth(\/|$)/, "sign in with `@freecorps/ember-auth` and give its token to `ConvexProviderWithAuth` of the compat package"],
  [/^convex-helpers\/react\/cache/, "drop the cache: Ember's client keeps a query for `unsubscribeGraceMs` after its last component, and `useQuery` of the compat package takes its place"],
  [/^convex-helpers\//, "it is written over Convex's own packages: take what the app needs of it into the app"],
];

/** Names that only a backend imports from `convex/server`: a file with one is no client. */
export const BACKEND = list(`
  actionGeneric componentsGeneric createFunctionHandle cronJobs defineApp defineComponent defineSchema defineTable
  httpActionGeneric httpRouter internalActionGeneric internalMutationGeneric internalQueryGeneric mutationGeneric
  queryGeneric`);
/** The modules that make a file a client whatever else it imports. */
export const CLIENT_MODULES: ReadonlySet<string> = new Set(["convex/react", "convex/browser", "@convex-dev/react-query", "@convex-dev/agent/react", "@convex-dev/better-auth/react", "@convex-dev/better-auth/react-start", "@convex-dev/better-auth/client/plugins"]);

/** The server's side of Better Auth in TanStack Start: without `GUARD` in the app, a page with a token may be cached. */
export const START = "convexBetterAuthReactStart";
export const GUARD = "keepTokenPrivate";
export const GUARD_MODULE = "@freecorps/ember-auth/react-start";

/** A module of Convex's or over it, by its name. */
export const isConvex = (specifier: string): boolean => /^(convex|convex-helpers|@convex-dev\/[^/]+)(\/|$)/.test(specifier);
/** What the tests of Convex's functions run on. */
export const isHarness = (specifier: string): boolean => /^convex-test(\/|$)/.test(specifier);
/** `@scope/name` or `name` of a bare specifier. */
export const packageOf = (specifier: string): string => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
