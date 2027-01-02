# @freecorps/ember-client

The framework-agnostic client of [Ember](https://github.com/freecorps/ember): live queries over WebSocket (one
connection per shard, deduplicated subscriptions), mutations with optimistic updates and a pending queue replayed
with server-side dedup, actions, typed errors and file uploads. Works in browsers, React Native and workerd.

```sh
npm install @freecorps/ember-client
```

React apps use it through `@freecorps/ember-react`, `@freecorps/ember-react-query` or
`@freecorps/ember-react-native`.

## Example

```ts
import { EmberClient, isError, optimistic, optimisticUpdatesFor } from "@freecorps/ember-client";
import { api } from "../ember/_generated/api";

const client = new EmberClient({
  url: window.location.origin,            // the Worker (same origin, or its URL)
  defaultShard: "global:main",
  auth: async () => session?.token ?? null, // optional: a JWT or session token for ctx.auth
  optimisticUpdates: optimisticUpdatesFor(optimistic(api.messages.send, addMessageOptimistically)),
});

const stop = client.subscribe(api.messages.list, { roomId, paginationOpts: { numItems: 30, cursor: null } }, undefined, (snap) => {
  if (snap.status === "success") render(snap.value);
});

try {
  await client.mutation(api.messages.send, { roomId, author: "ana", body: "hi" });
} catch (e) {
  if (isError(e, api.messages.send, "MessageTooLong")) alert(`max ${e.data.max}`);
}

const once = await client.query(api.rooms.list, {});
const { storageId } = await client.files.upload(file, { mutation: api.files.generateUploadUrl });
```

The optimistic update itself (`store.getAllQueries` / `store.setQuery`) is in
[`examples/chat/web/src/optimistic.ts`](https://github.com/freecorps/ember/blob/main/examples/chat/web/src/optimistic.ts).

## Main entry points

- `EmberClient` options: `url`, `auth`, `defaultShard`, `storage` (a `PendingStorage` or an offline
  `StorageAdapter`), `optimisticUpdates`, `connectivity`, `snapshotCache`, `onError`, `WebSocket` / `fetch` (to
  inject), `backoff`, `heartbeat`, `idleTimeoutMs`, `multiTab`, `files`, `zframe`, `tokenInUpgrade`, `plugins`.
- Methods: `query` (one shot), `subscribe` / `watchQuery` (live), `mutation`, `action`, `setAuth` / `clearAuth`,
  `connectionState` / `onConnectionStateChange`, `discardPending`, `fetchForHydration` / `hydrate` / `dehydrate` (SSR; `WebSocket: null` on the server),
  `files.upload` / `files.url`, `close`.
- `watchPaginatedQuery` for paginated queries (what `usePaginatedQuery` is built on). When the server refuses a page's
  cursor (`InvalidCursor`: a deploy or the query's own data gave the query another index, order or `eq` value) the list
  starts over from its first page, with no error shown.
- `setAuth(source)` replaces the token source. The client cannot know whose the new one is before it answers, so **say it
  when your app knows**:

  | The new source is | Call | Until it answers |
  | --- | --- | --- |
  | another user's | `setAuth(source, { otherPerson: true })` | the values of the one before are gone, and nobody is given them |
  | the same user's, with other claims (another active organization, a role) | `setAuth(source, { samePerson: true })` | what is on the screen stays, also in a React Query cache |
  | not known whose | `setAuth(source)` | taken for the same user's: subscriptions keep the values they have, **up to date, and a component that subscribes meanwhile is given them** |
  | nobody's | `setAuth(undefined)` or `clearAuth()` | signed out |

  - A plain `setAuth` for another user therefore shows values of the one before for as long as the new source takes, which
    is long when it fails and is asked again. After `clearAuth()` there is nothing left to show, so an app whose users
    always sign out first needs no option.
  - `otherPerson` signs nobody out in between, as `clearAuth()` before `setAuth` would (which leaves `fromAuth` queries with
    an error until the source answers): what is asked meanwhile waits for the new token. What the device has stored stays
    there, as with a plain `setAuth`. If it is the same person after all, the values are read again.
  - `samePerson` is checked: when the source answers for somebody else, everything of the one before goes then. Until then
    it is on the screen, so say it only when you know it. Calls wait for the new token.
  - `EmberAuthProvider` (`@freecorps/ember-auth/react`) and `bindEmberAuth` (`@freecorps/ember-react-native`) say it for you.
- `watchAuth(client)`: whether the client is signed in, as a store (`subscribe`, `getSnapshot`) of
  `{ status: "loading" | "authenticated" | "unauthenticated" | "refused", refreshing }`. It opens no connection, so
  `"authenticated"` means "there is a token and every request carries it"; one that the server then refuses, with
  nothing newer to send, is `"refused"`. A token past its `exp` that the source did not renew yet is `"authenticated"`
  with `refreshing: true` (the source is asked again, later each time). "Past" is by the token's own life (`exp - iat`)
  when it has an `iat`: a device whose clock is wrong renews its tokens on time. When the source starts to answer for someone
  else, the open sockets are given the new token before anybody is told, and the status is `"loading"` until each has it.
- `watchClaim(client, "activeOrganizationId")`: one claim of the token in use, as a store of
  `{ status: "loading" | "known" | "signedOut" | "opaque", value }`. Its listeners hear of a change in the same turn in which
  the subscriptions of `fromAuth` functions move to another shard, so the screen changes with them. It is `"loading"` until the
  token source answers (again after `setAuth`, but for `samePerson`), and `"opaque"` for a token that is not a JWT. It gives no right: the client
  reads the token without checking it, and what somebody may do is decided by `ctx.auth` in the function.
- `connectionState()`: `online`, `connected`, the state of each shard's socket (`shards`), `hasEverConnected` (false: still
  loading, and not a lost connection), `pendingMutations`, and `pendingActions` (to ask before the tab is closed).
- `mutateOverHttp(client, ref, args, { shard }?)`: a mutation as one `POST`, for scripts, servers and a page about to
  go. See "Mutations over HTTP".
- Errors: `EmberError` (`code`, `data`, `kind: "app" | "system"`), `isError(e, ref, code)`, `isAppError`, `errorRef`.
  The codes `unavailable` and `auth_unavailable` (an HTTP 503 with `Retry-After`, or a 429 when too many tokens from one address were refused) are the platform's, not the caller's:
  the call may be sent again, and the session is still valid (only a 401 `unauthenticated` renews the token).
- Storage: `MemoryPendingStorage`, `KeyValuePendingStorage` (over any `KeyValueStore`: a key per mutation, so tabs over one
  `localStorage` keep each other's; a store that cannot list its keys, with no `key`/`length` nor `getAllKeys`, holds the
  queue under one key. It also keeps who was signed in last, see "Offline and identity"), `memorySnapshotCache`,
  `keyValueSnapshotCache` (one key per query plus a small index, only what changed written; the old single-blob format
  is not migrated: it is removed, so the first load after upgrading is cold). One writer per store across tabs, elected with Web Locks over a `BroadcastChannel`: only in a page that
  has both, and over a store other than `sessionStorage` (two stores in one origin need different `prefix`es).
  Otherwise (React Native, Node, workers, a browser without either API, or `sessionStorage`) the instance writes its
  store from the start, so it must be that store's only cache instance (or pass `tabs` to coordinate them yourself);
  `browserConnectivity()`.
- Every call takes `{ shard }` to pick a shard explicitly; otherwise the function's declared routing (an argument or a
  token claim) or `defaultShard` decides.
- HTTP one-shots of the same turn for one shard (`query()` without a socket, `fetchForHydration`) go out as one
  `POST /api/query/batch`, each answered with its own result (an older runtime: one request per query).
- **`zframe: true`** (opt-in): the shard sends frames above 2 KiB compressed (raw DEFLATE, binary WebSocket messages),
  decoded with the platform's `DecompressionStream`; a large `snap` is typically 5–10× smaller on the wire. It costs
  the shard CPU (billed) to save bytes that are not billed: worth it on slow or metered links. Announced only where
  the platform can decode it (not React Native); a runtime without the feature keeps sending text.
- **`tokenInUpgrade: true`**, for an app with `defineApp({ admitShard })`: the token also goes with the request that opens
  a socket (as a WebSocket subprotocol, never in the URL), so the Worker knows who asks before it reaches the shard. The
  socket then waits for the token before it opens. Only a JWT goes, since the Worker's logs may keep that header. Deploy a runtime of 0.13.1 or later first.
- **`@freecorps/ember-client/files`**: `files()` (option `files`), `ClientFiles`, `uploadFile`. Multipart parts that
  fail with 5xx, 429 or a network error are sent again (`partAttempts`, default 3, honouring `Retry-After`, else
  exponential backoff from `retryDelayMs`) before the upload is aborted; `signal` cancels the waits too.
- **`@freecorps/ember-client/testing`**: `FakeEmberServer` and `FakeSocket`, an in-process fake speaking the WebSocket
  protocol, for testing client SDKs (it is not a database; app tests belong in `@freecorps/ember-testing`); and
  `FakeBrowser`, fake tabs (BroadcastChannel + Web Locks, with crash and freeze) for testing `multiTab`.

## Results are read-only

The value of a live query is shared: every component that reads the query gets the same object, optimistic updates
build on it, and the server's changes are applied to it. Changing it in place would show up later, somewhere else, as a
wrong list. In development (`NODE_ENV` is anything but `"production"`, so in tests too) the client freezes it, and
the change throws where it is made:

- `TypeError: Cannot assign to read only property '0' of object '[object Array]'`
- `TypeError: Cannot add property 3, object is not extensible`
- in Firefox `0 is read-only`, in Safari `Attempted to assign to readonly property.`

Make a new value instead:

```ts
rows.sort(byDate); // throws
[...rows].sort(byDate);

row.done = true; // throws
const mine = { ...row, done: true };

store.updateQuery(api.todos.list, args, (xs) => (xs.push(row), xs)); // reported as `optimistic_update_failed`
store.updateQuery(api.todos.list, args, (xs) => [...xs, row]);
```

`structuredClone(rows)` gives a copy that is yours all the way down. Lists and plain objects are frozen, at every depth;
bytes (`Uint8Array`, `ArrayBuffer`) cannot be, and are shared all the same. The `results` of a paginated query are
frozen too: write `[...results].reverse()`, not `results.reverse()`. What you give to `setQuery`, what a plugin
returns, and the results of `query()`, `mutation()` and `action()` are not frozen. A state you hand to `hydrate()` is,
once a subscription shows it: copy it before `hydrate` if your code goes on to change it. A production build freezes
nothing. A plain `<script type="module">` page with no build has no `NODE_ENV`, and counts as
production.

## Redirects

No request of the client over HTTP follows a redirect: the token and the arguments (or a file) go to the `url` that the
client was given, and what another address answers is never a result. A call gets `bad_response`, with
`outcome: "unknown"` for a mutation or an action, and a first value (`httpFirst`) comes over the socket. So `url` has to
be the final address: `https:` where `http:` redirects to it, and the host that a redirect would end at. On a server the
error names the origin that the redirect goes to; a browser does not tell it.

- A `fetch` of your own has to pass `init.redirect` on.
- React Native's own `fetch` knows no `redirect`: it follows one before the client can tell. The answer of another
  origin is still refused, but a 307 or a 308 has taken the arguments there by then. Expo's `fetch`, which Expo
  installs as the global one, stops at the redirect.
- That refusal compares the address that answered with `url`, and only for the global `fetch`. Behind a `fetch` of your
  own (`fetch: (input, init) => fetch(input, init)`), which may send to an address of its own, an answer is refused only
  when it says `redirected`, and React Native's never does. So in React Native without Expo's `fetch`, give the client
  none of your own.
- Better Auth's client is not this one, and it does follow: see "Redirects" in `@freecorps/ember-auth`'s README.

## Mutations over HTTP

`client.mutation` goes over the socket: it is queued, kept while offline, and sent again after a lost answer, because
the shard knows it by its id. `mutateOverHttp` has none of that. It is sent **once**, and an answer that is lost leaves
its outcome unknown:

```ts
try {
  await mutateOverHttp(client, api.orders.place, { cartId });
} catch (e) {
  // "rejected": nothing was written. "unknown": it may have run, so look before you call again.
  if (e instanceof EmberError && e.outcome === "unknown") await checkOrder(cartId);
}
```

`"rejected"` covers known refusals before commit and application errors (`defineErrors`).
The [HTTP outcome check](src/http-mutation.ts) also recognizes a 400 `RangeCoordinatorRequired`
from the private range preview with `ok: false`, a string `error.message` and a nonlocal id, scan or aggregate
in `error.data.operation`. The owner rolled back the
write. Other answers, including a lost response, leave the outcome `"unknown"`.

It runs as who called it, or not at all: a `setAuth` or `clearAuth` between the call and the request, or a token source
that now answers for someone else, rejects it with `identity_changed`, and a source that fails, with no token still good,
with `auth_failed`. Nothing was sent in either case. `client.action` keeps the same rule, and so does a one-shot
`client.query` for who asked it: it rejects with `identity_changed` (a source that fails does not stop it).

The only case it is sent again by itself is a token that the server refused before anything ran, with a newer token of
the same user, where the tokens say who that is (JWTs). With session tokens or API keys it rejects with
`unauthenticated`, and nothing ran. It runs no optimistic update, keeps no order with other calls, and refuses a client
whose plugin transforms mutations (E2EE).

## Real-user latency: `rum`

```ts
new EmberClient({ url, rum: { sampleRate: 0.05 } });
```

Opt-in. One draw per client (page load): 5% of sessions measure socket connect, heartbeat RTT, mutation ack and the
first value of a subscription, per shard kind and the colo the shard runs in, and post small histograms to the
project's `/api/_ember/rum` every 60 s, on `pagehide` and on `close()`. Nothing personal is sent (no user, client id,
args, shard key or URL). A session that is not drawn loads and measures nothing. The Ember Dashboard shows it under
"Real latency" (country × shard colo, p50/p95). Contract: `docs/design/contracts.md`, RUM.

## Plugins: `plugins`

`plugins: ClientPlugin[]` (types in `@freecorps/ember-client`) sit between the app and the wire: `queryArgs`
(sync), `mutationArgs` (wire args, possibly a promise, plus the args the optimistic update sees, in memory only),
`restoredArgs`, `result` (every value the server hands over, after `patch`/`rowdiff`/`vdiff` are applied to the wire
value; sync or a promise) and `session` (`signOut`, `authExpired`, `identityChanged`, `close`); `attach(host)` gives
a frozen `{ refresh(lock?) }`, never the client (a plugin nearer the wire than another cannot read through it). Mutations keep their call order; the pending queue, the snapshot cache and the offline
storage keep the wire values (what a plugin keeps in memory is its own: the E2EE plugin's decryption cache, and
TanStack Query's cache with `@freecorps/ember-react-query`, hold decoded values until a lock). The client takes one
plugin; compose several with `composePlugins(a, b)` (args in order, results in reverse order; out of the bundle of an
app that does not call it). Without plugins nothing of this runs (the async half of the plugin path is a chunk loaded
with `import()` only by a client given a plugin). The end-to-end encryption plugin
(`@freecorps/ember-e2ee/client`) is one.

`retry(mutation, error)` (optional) hears only the server's refusal of a call's only send (never `discarded`,
`identity_changed`, `closed` or a plugin's own error, nor a call that was sent again after a reconnect): new app args
queue the same call again under a new mid, on the refused call's shard (not routed again: a `fromAuth` claim that
moved on a token refresh, or a routing arg the plugin changed, does not send it elsewhere), only while the client's identity is the one the refused send went out as
(a JWT session's first call, made before its first token answer, is that identity's), and `discardPending()` and
`close()` cancel one in flight (`discarded`, `closed`; `discardPending` counts it). What the app sees changes: the
optimistic update runs again with the new args (an id the plugin generated is a new one), and the call goes after the
mutations queued meanwhile. A write in the retry window is not persisted until the plugin gives its new args (the same
as a fresh plugin mutation, so the E2EE plugin never puts plaintext at rest): a process exit in that window loses it.

## Several tabs: `multiTab`

```ts
import { multiTab } from "@freecorps/ember-client/multitab";
const client = new EmberClient({ url, multiTab: multiTab() }); // or multiTab({ name, openTimeoutMs, ... })
```

`multiTab()` (opt-in) keeps one WebSocket per shard for every tab of the origin instead of one per tab: the tab holding
a Web Lock keeps the real sockets, and the other tabs' clients send the very same frames to it over a
`BroadcastChannel`. Each tab still has its own subscriptions, optimistic updates, mutation queue and identity; only the
transport is shared, and tabs subscribed to the same query share one subscription on the shard (the leader keeps its
last value: a tab that subscribes later gets it at once). The leader's own tab talks to it in-process.

- **Per identity.** Tabs share a socket only when their tokens name the same identity with the same claims (apart from
  `exp`/`iat`/`nbf`/`jti`), or the same opaque token, or are both signed out. A tab signed in as someone else gets a
  socket of its own; `setAuth` to another identity moves that tab, alone, to a socket of the new identity (its socket
  closes before anything of the old one could reach it) and never sends an `auth` frame on the shared one.
- **Expiry per tab.** The leader checks when each tab's own token ends: a tab whose token has expired gets nothing computed
  for the identity and runs nothing through the shared socket (as the shard does for an expired socket) until it
  renews its own token.
- **Mutations.** Tabs without a stored clientId take the leader's, so the shard's dedup key (identity, clientId, mid)
  is the same whichever socket a mutation goes out on. When the leader tab closes, crashes or freezes, the next tab
  leads, every client reconnects through it and resends what had no answer with the same mid: the shard answers those
  from its dedup, so nothing is lost or run twice while the shard still holds that mid's outcome. It holds it at least
  7 days and at most 14 (an outcome still in the change-log ring, with feature `ack`, stays answerable while its ring
  slot exists, even past 14 days); a resend after the outcome is gone (a tab back from a freeze or an offline queue
  older than that) counts as a new mutation and runs again. A tab that read another's queue asks the storage
  right before it sends any of it, and leaves what was answered meanwhile (a `PendingStorage` of your own that several
  tabs share needs `has` for it).
- **Fallback.** Without Web Locks or BroadcastChannel (React Native, older Node, old browsers) it does nothing; a socket
  the leader does not take within `openTimeoutMs` (default 1 s) opens on its own.
- Options: `{ name, openTimeoutMs, clientIdTimeoutMs, lifecycle, locks, BroadcastChannel, onRoleChange }`;
  `client.tabRole` says `"leader"`, `"follower"`, `"starting"`, `"closed"`, or null when not sharing.

### Migrating from `multiTab: true` and `client.files` (0.10)

The multi-tab hub and the upload helper are no longer in the static graph of `EmberClient`: an app that does not use
them does not ship them (with code splitting: −20% of the client on load, `packages/client/bench/bundle-size.ts`).

- `multiTab: true` / `multiTab: { ... }` still work: the hub is loaded with `import()` when the client is built (a chunk
  of its own; the first socket waits for it). To have it in the main bundle, as before, write
  `multiTab: multiTab({ ... })` with `multiTab` from `@freecorps/ember-client/multitab`.
- `client.files.upload(...)` still works: the helper is loaded on the first upload. `client.files` is now typed
  `FilesApi` (`url`, `upload`) and is a stand-in, not a `ClientFiles` instance, unless you pass
  `files: files()` (`@freecorps/ember-client/files`). `uploadFile` and `ClientFiles` are still exported from the main
  entry too.

## Offline and identity

Without a `StorageAdapter` the client keeps results in memory and queues mutations in its `PendingStorage`. With one
(`@freecorps/ember-offline`) it also answers queries from the device. A queued mutation only ever goes out under the
identity that issued it: signed out it waits, another identity signing in drops it (`identity_changed`).
`discardPending()` drops the whole queue and rolls back its optimistic effects.

- Called right after `setAuth`, a mutation waits for the new token source and runs as the user it answers for. If another
  `setAuth` comes before that answer, it is rejected.
- Called signed out and not sent yet, it runs as whoever signs in. Once it went out it is never sent again as someone
  else: `identity_changed` with `outcome: "unknown"` says that it may have run.
- One that went out and lost its answer is sent again. If the shard then refuses it without looking at what became of the
  first try (`auth_expired`, a function removed by a deploy), it also says `outcome: "unknown"`.
- The mutations of a shard run in the order of the calls, also when the token expires with some on their way: the later
  ones wait until the refused ones went out again.
- After a restart, one called under a token that is not a JWT goes out only under that same token (its record has a hash
  of it, never the token). One called before the token source had answered is of the user who was signed in last on this
  device, when there is one: a start with no network, a write, and the app killed lose nothing. In every other case it
  is not sent, and `onRestoredMutationResult` is told `identity_changed` with `outcome: "unknown"`. A `PendingStorage` of
  your own needs `getLastUser` and `setLastUser` for it.
- Signed out (`setAuth(undefined)`, or a source that answers null), what the snapshot cache holds of that user is removed.
- **A token source that cannot tell must throw, not return null.** Null says that nobody is signed in. One that fails says
  nothing: it is asked again, and until it answers everything stays as it is.
- **A token source that is rate limited** (HTTP 429 of an auth endpoint) throws `rateLimited(res)`: an `EmberError` with the
  code `RateLimited`, and `data.retryAfterMs` from `X-Retry-After` (Better Auth's header) or `Retry-After`. The client does
  not call the source again before that time is over (an hour at most), whatever wants a token meanwhile, and nobody is
  signed out: the token there is goes on until it ends. Coming back online, or to the tab, does not end the wait; `setAuth`
  does. Without a time it is the usual backoff, 30 s at most between two questions of the client's own. `isRateLimited(e)` tells
  the error in a sign-in form, also an `AuthError` of `@freecorps/ember-react-native`; an app's own `RateLimited`
  (`defineErrors`, `@freecorps/ember-rate-limit`) is not one. Another origin's answer names no time unless its CORS
  exposes the header (`Access-Control-Expose-Headers`).
- **Session tokens and API keys** do not say whose they are. When the token source gives another one, the client takes it
  for the same user's, and a mutation that waits runs under it. Call `setAuth` when the user changes.

Contracts: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md):
"WS Protocol v1", "Multi-tab", "Function contract", "Files", and "Offline". Examples:
[`examples/chat`](https://github.com/freecorps/ember/tree/main/examples/chat) (optimistic send, pagination),
[`examples/todo`](https://github.com/freecorps/ember/tree/main/examples/todo) (offline queue).

License: MIT.
