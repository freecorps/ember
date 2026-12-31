# @freecorps/ember-convex-compat

The names of Convex's client packages, over [Ember](https://github.com/freecorps/ember). An app that moves from Convex
changes its imports and keeps its components.

It is a step, not a destination: the package adds bytes and hides what Ember's own names give you (a shard per call,
typed errors, offline). When the app runs on Ember, move to [`@freecorps/ember-react`](../react) and
[`@freecorps/ember-react-query`](../react-query) at your own pace: both work side by side, under one provider
("Leaving this package", below).

```sh
npm install @freecorps/ember-convex-compat
```

| Convex | Here |
|---|---|
| `convex/react` | `@freecorps/ember-convex-compat/react` |
| `convex/browser` | `@freecorps/ember-convex-compat/browser` |
| `convex/server`, in a client | `@freecorps/ember-convex-compat/server` |
| `convex/values`, in a client | `@freecorps/ember-convex-compat/values` |
| `@convex-dev/react-query` | `@freecorps/ember-convex-compat/react-query` (with `@freecorps/ember-react-query` and `@tanstack/react-query` installed) |
| `@convex-dev/better-auth/react`, `/react-start` and `/client/plugins` | `@freecorps/ember-convex-compat/better-auth/react`, `/better-auth/react-start` and `/better-auth/client/plugins` (with `@freecorps/ember-auth` installed) |

Names, options and types are those of `convex` 1.52.0, `@convex-dev/react-query` 0.1.0 and `@convex-dev/better-auth` 0.13.1. The backend's own imports
(`defineSchema`, `query`, `mutation`) are the work of `ember migrate convex`, not of this package. `ember migrate convex-client` moves the clients' imports
to the table's right side, and lists what it does not know.

## Example

```tsx
import { ConvexProvider, ConvexReactClient, useMutation, usePaginatedQuery, useQuery } from "@freecorps/ember-convex-compat/react";
import { api } from "../ember/_generated/api";

const convex = new ConvexReactClient("https://my-app.example.com");

export const App = () => (
  <ConvexProvider client={convex}>
    <Messages channel="general" />
  </ConvexProvider>
);

function Messages({ channel }: { channel: string }) {
  const unread = useQuery(api.messages.unread, { channel });
  const { results, status, loadMore } = usePaginatedQuery(api.messages.list, { channel }, { initialNumItems: 20 });
  const send = useMutation(api.messages.send);
  // ...
}
```

Everything Convex has no name for is one step away: `convex.ember` is the `EmberClient`, its options go in
`new ConvexReactClient(url, { ember: { ... } })`, and the hooks of `@freecorps/ember-react` work below `ConvexProvider`.

## The address

Convex answers a page on any origin. Ember's WebSocket does too, but its HTTP API (`/api/query`, `/api/mutation`,
`/api/action`) only answers the pages of the origins that the app lists. From any other page queries and mutations of the
hooks work, since they go over the socket, but **an action, and any call of a `ConvexHttpClient`, fails**. (On a server, or
in React Native, both work.) List the page's origin:

```ts
// ember/ember.config.ts
export default defineApp({ env: { WEB_URL: v.string() }, origins: (env) => [env.WEB_URL] });
```

With Ember's own sign-in the origin becomes one that Better Auth trusts too, which is more than CORS:
["Origins"](../auth/README.md#origins). Better Auth's own routes (`/api/auth/*`) stay closed to a page on another origin.
Serve them from the page's origin, by routes of the web app's domain (`/api/*` and `/ws`) that lead to Ember's Worker, or a
proxy, as Vite's in development; then no list is needed.

## Shards

A Convex app has one database. An Ember app has a shard per tenant, and a function says where it runs:

- Functions that say nothing run in the default shard: `global:main`, or `ember: { defaultShard }` (for
  `ConvexHttpClient`, `defaultShard`).
- Functions that route themselves (`shard: { org: "orgId" }`, `shard: { org: fromAuth("org") }`) work as they are.
- For a function whose caller names the shard (`shard: "org"`) Convex's calls have no place for the name. It is a type
  error and an error at run time, and both say what to use: Ember's own hook with `{ shard: "org:<key>" }`, or
  `convex.ember`.

An optimistic update finds the queries of the default shard, and of functions that route themselves, whatever the shard
its mutation runs in.

## Signing in

`ConvexProviderWithAuth` and `setAuth` take the same `fetchAccessToken({ forceRefreshToken })`. The token is one that
the Ember backend accepts, such as Better Auth's of [`@freecorps/ember-auth`](../auth).

`isAuthenticated` is `true` when the client has a token: a little earlier than on Convex, which waits until the server
has confirmed it. What an app can see of that:

- While it is `true`, every query, mutation and action goes out with the token. None runs as nobody.
- A token that the server refuses gives `true`, then `false`. In between `isRefreshing` is `true`: the client asks for
  three more tokens by force, over 7 seconds at most, and the calls wait. Then it is signed out until the next
  `setAuth`. A forced token that is the same as the refused one signs out at once.
  A 429 (`isRateLimited` of `@freecorps/ember-client`) does not: the token is asked for again when the answer said, and
  until then `isAuthenticated` stays `true`, also for a session that has ended. When the client cannot read that time,
  it asks again after 1 s, then later each time, 30 s at most.
- When one shard refuses every token and another shard accepts them, the session goes on. The client asks for seven
  tokens by force in a minute, then leaves that shard alone until its next connection: its queries show their signed-out
  value, its mutations wait, and `isAuthenticated` stays `true`.
- A query that was already on screen before the sign-in shows its signed-out value until the new one arrives. On Convex
  the two change together.
- Another `fetchAccessToken` for the same user (the same issuer and subject in the token) changes no value on the screen.
  `ConvexProviderWithAuth` is `isLoading` until its token came, as on Convex, and what is below `Authenticated` is mounted
  anew. `ConvexBetterAuthProvider` gives one function for a session, so this happens there only for another session.
- Keep the provider at the root of the app: one that unmounts signs its client out. With offline storage, and a token that
  does not say who the user is, the values on the device go with it (in development, strict mode does it at every start).
- When another user's token is here, or the user signs out, a query on the screen is `undefined` until the server answered.
  Convex shows the value of the user before until then. Until that token is here, Ember shows it too, but for
  `ConvexBetterAuthProvider`: see "Another user with no sign-out in between" below.

## Better Auth

An app with `@convex-dev/better-auth` keeps `ConvexBetterAuthProvider`, `AuthBoundary`, `convexClient()` and, on TanStack
Start, `convexBetterAuthReactStart` with `getToken`, `handler`, `fetchAuthQuery`, `fetchAuthMutation` and
`fetchAuthAction`. They stand on [`@freecorps/ember-auth`](../auth), whose README ("TanStack Start") says how the web
app's address, its caches and the visitor's IP address have to be set. Three things are the app's to do:

1. **`src/start.ts`** needs `keepTokenPrivate` as the first of its request middleware, or a page with a visitor's token
   may be cached. Without it a call for a signed-in visitor is an error in development, and a warning in production. The
   second line is needed too: Start checks by itself that server functions are called from the app's own pages, but only
   while there is no `src/start.ts`. If the app has the file, add `keepTokenPrivate` as the first of its list, and look
   whether `createCsrfMiddleware` is in it: without it another site can call the server functions as the visitor.

   ```ts
   import { keepTokenPrivate } from "@freecorps/ember-auth/react-start";
   import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

   export const startInstance = createStart(() => ({
     requestMiddleware: [
       createMiddleware().server(keepTokenPrivate),
       createCsrfMiddleware({ filter: (c) => c.handlerType === "serverFn" }),
     ],
   }));
   ```
2. **`convexUrl` and `convexSiteUrl`** are both the address of the Ember app, with no path. Two that are not the same, and an
   address of Convex, are refused.
3. **On Cloudflare**, give `convexBetterAuthReactStart` a service binding: `fetch: (request) => env.EMBER.fetch(request)`.

What is not the same as in Convex:

- **When the token cannot be had** (Ember is out of reach, a 5xx), `getToken()` and the `fetchAuth` functions throw, and
  the provider asks again. Convex takes the visitor for signed out in both places. The same when the first
  `/get-session` of a page fails: the page's token goes on until it is known who is signed in, and without one
  `isLoading` stays `true` while it is asked again. One case is as on Convex:
  when the server has refused a token, and the next one cannot be had at that moment, the visitor is signed out, and it is
  not asked for again until something of the session changes.
- **When the user or the session changes** (another name, another active organization) a new token is asked for at once,
  and the calls wait for it. What is on the screen stays. Convex goes on with the token it has until that ends. A
  mutation called between two quick changes may be refused (`identity_changed`, `outcome: "rejected"`): nothing was
  written. One that a child calls in `useLayoutEffect` still goes out with the token before, as below
  `EmberAuthProvider`: call it in `useEffect`.
- `jwtCache` and `cookiePrefix` have no effect. The token is asked for once for each page.
- `authClient.convex.token()` asks Ember's `/token`. `authClient.convex.jwks()` and the OpenID configuration are not there,
  and the user of a session has no `userId` field of Convex's.
- The web app has to answer `/api/auth/*` itself, with `handler`. There is no plugin for a client on another domain than
  its auth server's (`crossDomainClient`), and `ConvexBetterAuthProvider` does not read the `?ott=` of one.

## Differences

What is not the same as in Convex, and is not refused either:

- **Consistency.** Queries of one shard change together. Two queries of two shards may not.
- **`outcome` of an error.** A mutation or an action that fails says whether it may have run: `"rejected"` (nothing was
  written) or `"unknown"`. `ConvexHttpClient` sends a mutation once, as Convex's does.
- **Redirects.** `ConvexReactClient` and `ConvexHttpClient` follow none: a 3xx is an error (`bad_response`), and the token
  and the arguments go to the address that the client was given ("Redirects" in `@freecorps/ember-client`'s README, with
  what does not hold in React Native). A `fetch` of your own has to keep the request's `redirect`, or it follows one with
  the token. `authClient.convex.token()` follows none either. The rest of Better Auth's client does, unless you tell it
  ("Redirects" in `@freecorps/ember-auth`'s README).
- **A mutation called while signed in never runs as nobody.** When the session ends first, it waits for the same user
  to sign in again, and is refused (`identity_changed`) when another one does. Mutations queued on a
  `ConvexHttpClient` go as who it was at the call, not as the `setAuth` that came after.
- **`ConvexError`.** `e instanceof ConvexError` and `e.data` hold for the errors that a function throws with
  `defineErrors`, which `ember migrate convex` makes of `throw new ConvexError(data)`. `e.name` is `"EmberError"`, and
  `e.code` is there too. Other error messages are Ember's, not Convex's.
- **Bytes** come back as `Uint8Array`, not as `ArrayBuffer`. An argument may be either; to Ember's own `useQuery`, only
  a `Uint8Array`. For the rest, Ember's own hooks below `ConvexProvider` are held to what these are: an argument that
  Convex refuses (a `Date`, a `Map`, `undefined` in a list) is refused, and `useConvexConnectionState` and the question
  before leaving the page know of their calls.
- **Mutations to two shards** may run in another order than they were called. In one shard they run in call order.
  `await` the first when the second, in another shard, needs it.
- **Actions** go over HTTP. One that is called without a connection waits for it, as on Convex, and one that was sent and
  lost its answer rejects. An action that waited is refused (`identity_changed`) when somebody else is signed in by then.
  An app that has no query on the screen has no socket that says whether the server can be reached: only the browser's
  own "offline" makes an action wait there, and otherwise it rejects.
- **Connection state.** Ember has a socket per shard and closes idle ones: `isWebSocketConnected` is true while any is
  open, and `connectionCount` counts them all.
- **`usePreloadedQuery`** takes what Ember's `preloadQuery` made (`@freecorps/ember-react`). The value of the page stays
  until the live one comes, but only for the first user who signs in with it: for another one the component suspends.
- **Token renewal.** The first token is used until it is about to expire; Convex asks for another one right after the
  first is confirmed. `initialAuthTokenReuse` has no effect.
- **Pages** have no `id`, and a cursor that the server refuses starts the list over, with no warning in the console.
- **`argsToMatch`** of the optimistic helpers compares by value.
- **Logs.** What a function logs does not reach the browser's console. `watchQuery` has no `journal` and its result no
  `localQueryLogs`.
- **References by name** (`makeFunctionReference("messages")`) are not completed with `:default`.
- **`skipConvexDeploymentUrlCheck`** has no effect: an Ember address has no form to check.
- **React Query.** A server render reads each query's latest state, so two queries of one page may be of two moments:
  `dangerouslyUseInconsistentQueriesDuringSSR` has no effect. When another user signs in, or the user signs out, the
  queries of the one before leave the cache, and so do the results of `convexAction`: one on the screen runs again as who
  is signed in now. A result that came with a server render does that too when the client had asked anything before
  `setAuth`: what it was asked then was asked as nobody, and the sign-in is a change of user. Give the page's token first
  (`initialToken`, or `setAuth` before the first call), and the rendered result stays.
- **Another user with no sign-out in between** (a sign-in in another tab, say): until the new `fetchAccessToken` has
  answered it may be the same user's, so live queries keep the previous user's values, up to date (as on Convex). Convex's
  `setAuth` has no way to say whose it is: call `clearAuth()` first where that matters. `ConvexBetterAuthProvider` knows
  both users from Better Auth, so there the previous user's values go at once: such a query is `undefined` until the server
  has answered for the new one. Another session of the same user leaves them.

These throw, and are type errors: `consistentQuery` of `ConvexHttpClient`, and the options `reportDebugInfoToConvex` and
`onServerDisconnectError` of `ConvexReactClient` (`ember: { onError }` hears of every error that is no call's). The
option `baseClient` and the options of `watchQuery` (`journal`) throw.

## Not provided

An import of one of these fails to build:

- `convex/react`: `usePaginatedQuery_experimental` with its types `UsePaginatedQueryOptions` and
  `UsePaginatedQueryObjectReturnType`; the type `WatchQueryOptions`; and what Convex marks as internal:
  `convexQueryOptions`, `includePage`, `page`, `resetPaginationId`, `usePaginatedQueryInternal`, `useSubscription`.
- `convex/browser`: `ConvexClient` and `BaseConvexClient` (use `EmberClient` of `@freecorps/ember-client`), and their
  types `ConvexClientOptions`, `BaseConvexClientOptions`, `SubscribeOptions`, `QueryJournal`, `QueryToken` and
  `FunctionResult`.
- `convex/values`: `convexToJson`, `jsonToConvex`, `getConvexSize`, `getDocumentSize`, `asObjectValidator`, `Base64`,
  `CommitTsPlaceholder`, `VCommitTs`, `VFunction`, and the types `AsObjectValidator`, `ObjectFieldType`,
  `ValidatorJSON`, `RecordKeyValidatorJSON` and `RecordValueValidatorJSON`.
- `convex/server`: what a backend uses.
- `@convex-dev/better-auth/client/plugins`: `crossDomainClient`, `getCookie` and `getSetCookie`; the type
  `AuthClientWithCrossDomain` of `@convex-dev/better-auth/react`; and the entry `/nextjs`.
- `convex/react-clerk`, `convex/react-auth0` (use `ConvexProviderWithAuth` with the provider's own hook) and
  `convex/nextjs`.
- `setAdminAuth` of the clients.

## Size

Minified and gzip, over the same app written with Ember's names. `test/bundle.test.ts` holds each one under a ceiling.

| | |
|---|---|
| The hooks and the auth components | 0.7 KiB |
| `ConvexReactClient` with `ConvexProvider` | 3.2 KiB |
| The optimistic helpers for paginated lists | 1.0 KiB |
| `/browser` | 1.2 KiB |
| `/react-query`, over `@freecorps/ember-react-query` | 0.8 KiB, and 1.0 KiB for the HTTP client of a server render |

An app pays only for what it imports.

## Leaving this package

1. **Let the codemod take what is the same.** `ember migrate convex-client --native`, at the move from Convex or any time
   after it, imports these from Ember's own packages and splits an import where only some of its names move:

   | From | To | Names |
   |---|---|---|
   | `/react` | `@freecorps/ember-react` | `useQuery` where it is called with a function of an imported `api`; `useMutation` where its result is just called |
   | `/values` | `@freecorps/ember-values` | `v`, `compareValues`, `Infer`, `GenericId` and the types of validators |
   | `/server` | `@freecorps/ember-client` | `getFunctionName`, `FunctionArgs`, `FunctionReturnType`, `FunctionType`, `PaginationOptions`, `PaginationResult` |

   It makes the use of this package smaller, and does not remove it: the client and its provider stay. The report says
   how much moved, and lists by reason what holds the app here. A name that a test mocks stays in the files that the test
   imports: the report names the tests that hold the most. A second run changes nothing.
2. **Take the other names one by one**, still below `ConvexProvider`:
   - `useAction`: Ember's rejects without a connection, and does not wait for one.
   - `usePaginatedQuery`: Ember's `loadMore` stays the same function. An effect that lists it to load the next page has to
     list `status` or `results` too.
   - `useMutation(ref).withOptimisticUpdate(...)`: the update writes to Ember's store, which has more methods and other
     types. `FunctionReference` and `useQueries` have other types too.
   - `e instanceof ConvexError`: `isAppError(e)` of `@freecorps/ember-client`.
3. **Change the client last, all at once:** `ConvexReactClient` to `EmberClient({ url, auth })`, `ConvexProvider` and
   `ConvexProviderWithAuth` to `EmberProvider`, `useConvexAuth` to `watchAuth(client)`, and React Query to
   `EmberQueryClient` and `emberQuery` (its cache starts empty: the keys are others). Two things end with this client:
   - A result is the app's own copy. Ember's is shared by all who show it: copy it before you change it in place
     (`rows.toReversed()`, not `rows.reverse()`).
   - Every argument that Convex refuses is refused. Ember's client refuses what JSON would lose (a `Date`, a `Map`, and
     an `ArrayBuffer`: give a `Uint8Array`), and sends the rest: an `undefined` in a list as `null`, an object of a class
     as its own fields.

## License

MIT. `test/convex` has tests of Convex, Inc. (Apache License 2.0, `test/convex/LICENSE`); they are not in the published
package.
