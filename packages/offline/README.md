# @freecorps/ember-offline

Optional offline-first storage for the [Ember](https://github.com/freecorps/ember) client. A `StorageAdapter` keeps
the last server results and their rows on the device, runs the same `query()` definitions locally (same index
ranges, filters, pagination, and FTS5 search where SQLite is used) until the server answers, re-renders local
results when replicated rows change, and persists the queue of mutations made offline (replayed with server-side
dedup).

```sh
npm install @freecorps/ember-offline @freecorps/ember-client
```

Optional peers, by backend: `@sqlite.org/sqlite-wasm` (OPFS, SQLite-Wasm), `expo-sqlite`, `tinybase`.

## Example

From [`examples/todo/web`](https://github.com/freecorps/ember/tree/main/examples/todo/web) (IndexedDB):

```ts
import { EmberClient } from "@freecorps/ember-client";
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";
import schema from "../../ember/schema";
import * as lists from "../../ember/lists";
import * as todos from "../../ember/todos";
import { optimisticUpdates } from "./optimistic"; // the app's own updates, by mutation name

const storage = indexedDbStorage({
  name: "ember-todo",
  schema,
  queries: { "lists:list": lists.list, "todos:list": todos.list }, // these run on the device when offline
});

export const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main", storage, optimisticUpdates });
```

SQLite-Wasm on OPFS runs in a Worker and serves every tab of the origin:

```ts
// ember-offline.worker.ts
import { serveOpfsStorage } from "@freecorps/ember-offline/opfs-worker";
serveOpfsStorage({ name: "chat", schema, queries: { "messages:list": list, "messages:search": search }, sync });

// app
import { opfsStorage } from "@freecorps/ember-offline/opfs";
const client = new EmberClient({
  url,
  storage: opfsStorage({ worker: new Worker(new URL("./ember-offline.worker.ts", import.meta.url), { type: "module" }) }),
});
```

## Entry points

| Import | What it is |
|---|---|
| `@freecorps/ember-offline` | `createOfflineStorage`, `memoryStorage`, `coordinateTabs` (one storage shared by many tabs through Web Locks), `localOptimisticUpdates` (run registered mutations locally as optimistic updates), `serveStorage` / `RemoteStorage` |
| `@freecorps/ember-offline/indexeddb` | `indexedDbStorage` (browsers) |
| `@freecorps/ember-offline/opfs` | `opfsStorage({ worker })`: the page side of the OPFS storage |
| `@freecorps/ember-offline/opfs-worker` | `serveOpfsStorage`, `openOpfsStore`: SQLite-Wasm on OPFS inside a module Worker |
| `@freecorps/ember-offline/sqlite-wasm` | `sqliteWasmStorage`, `wasmSqliteDriver` (SQLite-Wasm without OPFS) |
| `@freecorps/ember-offline/sqlite` | `sqliteStorage` over any `SqlDriver` |
| `@freecorps/ember-offline/expo-sqlite` | `expoSqliteStorage` (React Native / Expo; pass it as `storage` to `createEmberClient`) |
| `@freecorps/ember-offline/tinybase` | `tinybaseStorage`, for apps already on TinyBase |

Common options: `schema`, `queries` (functions that run locally, by name), `sync` (queries to keep replicated),
`maxQueries`, `retentionMs`.

## Limits

- Mutations do not run on the device unless you opt in with `localOptimisticUpdates`: offline writes show through
  optimistic layers, and the replica only changes when the server answers.
- Local results are reactive until the first server value; after that the server's live query takes over.
- The replica is partial: local `take`, counts and bm25 ranking can differ from the server until the next answer.
- Queries that are not registered only get their cached value (`source: "cache"`). Inside a local query,
  `ctx.storage`, `ctx.db.aggregate`, `ctx.runQuery`, `ctx.scheduler.get` / `list` and plugin indexes the backend
  cannot serve throw `OfflineUnsupported`.
- IndexedDB, memory and TinyBase reset the replica on any schema change (SQLite only when the migration planner
  refuses). OPFS needs a module Worker and `createSyncAccessHandle`; only Chromium is tested here. The OPFS pool keeps
  `capacity` files open (two per database: the main one plus one per shard).
- A shard keeps the offline values of one signed-in user. Signing out keeps them on the device for the same user, and no
  local query shows them to anybody else. When another user signs in, the first one's go from each shard that the second
  one uses; the rest stays on the disk. `clear()` on the storage removes all of them at once: call it at sign-out on a
  shared device.
- An app that reads the TinyBase tables itself reads what is in them, whoever stored it: it must call `clear()` at
  sign-out.
- Stored values are kept per person, not per org: at the next start, and without a network, the same person sees the
  pages of the org used last until the shard answers. An app that must keep two orgs apart on one device calls
  `setAuth(undefined)`, `setAuth` with the new org's source, and then `clear()`, in that order, at the switch. The
  `snapshotCache` option is kept per person too, and the first of these calls empties it.
- With tokens that do not say who the user is (not a JWT with `sub`), two users cannot be told apart: two such tokens in a
  row from one source count as one user's. End each session with `setAuth(undefined)`, and only then set the new source:
  that takes the user's values off the screen and out of the storage. `clear()` alone leaves the screen as it is, and an
  app without a storage has nothing to call it on. `setAuth(undefined)` also refuses a write that still waits
  (`identity_changed`); where one source just goes over to the next user's token, it is sent as the next user. A token
  that names the user needs none of this. An app that goes from JWTs to such tokens calls `clear()` once: what a JWT's
  user stored stays that user's, and nothing after says who that was.
- The first start on a store of 0.12.3 or older looks through each shard once, when it is first used, and drops the values
  whose rows may have somebody else's content by now, and the pages seen signed out where somebody has signed in. On a
  device that one user uses, with a JWT, their own lists stay. On one that several use, some pages are missing offline, or
  a registered query gives a shorter list there, until they are opened online again. The first time a query is opened
  online after the update, the server sends its whole value. Pending mutations are not touched.
- An app that starts before its token source has answered, or without a network, runs local queries as the last user
  who was signed in and did not sign out. `setAuth(undefined)` is a sign-out: do not call it while your session is still
  loading, or a start without a network shows nothing.
- Local identity comes from the JWT's `sub` / `iss`, unverified. A queued mutation only goes out under the identity
  that issued it.

Contract and limits: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md),
"Offline" and "Client-side mutations". Examples: [`examples/todo`](https://github.com/freecorps/ember/tree/main/examples/todo)
(IndexedDB); the browser tests in [`packages/offline/test/browser`](https://github.com/freecorps/ember/tree/main/packages/offline/test/browser)
(OPFS and multi-tab in Chromium).

License: MIT.
