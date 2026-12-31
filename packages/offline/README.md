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
import { coordinateTabs } from "@freecorps/ember-offline";
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";
import schema from "../../ember/schema";
import * as lists from "../../ember/lists";
import * as todos from "../../ember/todos";
import { optimisticUpdates } from "./optimistic"; // the app's own updates, by mutation name

const storage = coordinateTabs({
  name: "ember-todo",
  open: () =>
    indexedDbStorage({
      name: "ember-todo",
      schema,
      queries: { "lists:list": lists.list, "todos:list": todos.list }, // these run on the device when offline
    }),
});

export const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main", storage, optimisticUpdates });
```

**An app that can be open in more than one tab must use `coordinateTabs`**, as here: a web app nearly always can. One tab
opens the storage, and the others go through it. Without it each tab writes to the same database and knows only what it
stored itself. In IndexedDB and SQLite each shard then says on the disk whose rows it holds. A tab compares that with
every write and every local query that reads the disk, and never adds a change to a value that another tab has replaced. So
the next user does not see rows of the one before. What still goes wrong:

- Two tabs of the same user lose offline values: one drops a row that the other still needs, and a list is shorter or
  missing offline until it is opened online again.
- Two users at once, each in a tab, drop each other's values. A write or a local query that finds the shard taken six
  times in a row fails with an error ("another tab keeps writing to shard ...").
- In TinyBase, or with a backend of your own without `holder`, nothing on the disk tells: **the next user can see rows of
  the one before**, also after a restart. So it is while a tab with 0.12.3 or older is still open beside a new one, and with
  tokens that do not say who the user is.

Whoever adds it to a published app keeps the `name` of the storage: what is stored, and the mutations that wait, stay.
`opfsStorage` does this by itself, and an app on React Native has no tabs.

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
| `@freecorps/ember-offline/sqlite` | `sqliteStorage` over any `SqlDriver`. A driver of your own: its `transaction` must leave no transaction open when the commit fails (roll the whole one back when `RELEASE` or `COMMIT` throws), or what is stored after it is lost |
| `@freecorps/ember-offline/expo-sqlite` | `expoSqliteStorage` (React Native / Expo; pass it as `storage` to `createEmberClient`) |
| `@freecorps/ember-offline/tinybase` | `tinybaseStorage`, for apps already on TinyBase. **`clear()` empties the tables of your Ember schema in that store, with the rows that your app itself wrote there** (from 0.12.4 on; only while Ember has stored nothing yet does it leave them): keep rows of your own in tables that the schema does not name |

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
  `capacity` files open (two per database: the main one plus one per shard). An OPFS storage is refused when
  it opens if its `name` would put all its databases in one file: a name with `#` or `?`, or with a `/` (or `\`) at its
  start and none after it (`/chat`; `/team/chat` works). So is one that the browser cannot read as part of a URL (`/a<b/c`).
- A shard keeps the offline values of one signed-in user. Signing out keeps them on the device for the same user, and no
  local query shows them to anybody else. When another user signs in, the first one's go from each shard that the second
  one uses; the rest stays on the disk. `clear()` on the storage removes all of them at once, also what another tab
  stored, and keeps the mutations that wait: call it at sign-out on a shared device. In SQLite it deletes the file of a
  shard that is damaged (expo-sqlite, OPFS, and `sqliteStorage` with `remove`); without `remove` it rejects each time. A `remove` of
  your own deletes the `-wal`, `-shm` and `-journal` files too, and is not for files that other connections have open. Where
  the file of a shard stays (a mutation waits for the shard, or nothing can delete the file), `clear()` also writes it
  anew, and the main database each time, so that the text of the deleted rows and of the mutations already sent is not in
  their bytes. The rows of a table that is no longer in your schema go too; a table that Ember did not make in such a file
  is left alone, and where it has no `INTEGER PRIMARY KEY` the file is not written anew, since that would give its rows other
  rowids: keep tables of your own in a file of their own. What somebody who has the files can still read: the mutations that wait, and what one leaves that is sent
  after the `clear()`; that text in a file with such a table of yours, or when the disk (or the OPFS pool) was full or another connection had the file open (the next `clear()` tries
  again); rows of a table that left your schema before 0.12.0, which keeps note of it, where the file stays; the client's id and
  the last user's; and what the file system or the flash keeps of a deleted file. TinyBase: `clear()` leaves the tables
  that your schema no longer names, since those may be your own. Another tab that is open and does
  not share the storage (`coordinateTabs`) can store more after it.
- An app that reads the TinyBase tables itself reads what is in them, whoever stored it: it must call `clear()` at
  sign-out. That also removes rows that the app itself wrote to those tables (see `tinybaseStorage` above).
- Stored values are kept per person, not per org: at the next start, and without a network, the same person sees the
  pages of the org used last until the shard answers. An app that must keep two orgs apart on one device calls
  `setAuth(undefined)`, `setAuth` with the new org's source, and then `clear()`, in that order, at the switch. The
  `snapshotCache` option is kept per person too, and the first of these calls empties it.
- With tokens that do not say who the user is (not a JWT with `sub`), two users cannot be told apart: two such tokens in a
  row from one source count as one user's. End each session with `setAuth(undefined)`, and only then set the new source:
  that takes the user's values off the screen and out of the storage. (A source that answers `null` after such a token does
  the same, also when it does so only for a moment: that user's pages are then missing offline until they are opened
  again.) `clear()` alone leaves the screen as it is, and an app without a storage has nothing to call it on.
  `setAuth(undefined)` also refuses a write that still waits
  (`identity_changed`); where one source just goes over to the next user's token, it is sent as the next user, also when
  the source answers `null` in between in the same page. A token that names the user needs none of this. An app that goes from JWTs to such tokens calls `clear()` once: what a JWT's
  user stored stays that user's, and nothing after says who that was.
- The first start on a store of 0.12.3 or older looks through each shard once, when it is first used, and drops the values
  whose rows may have somebody else's content by now, rows that no value holds (tabs without `coordinateTabs` left them;
  not in TinyBase, where the app may have written them), and the pages seen signed out where somebody has signed in. On a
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
