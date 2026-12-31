# @freecorps/ember-server

The app-facing API of [Ember](https://github.com/freecorps/ember), a Convex-style backend on Cloudflare: declare the
schema, write `query` / `mutation` / `action` functions, and the `ember` CLI (`@freecorps/ember-cli`) generates the
types and deploys them. This package also holds the engine itself (query compiler, read sets, schema → DDL and the
migration planner) as pure TypeScript with no Cloudflare or Node APIs; `@freecorps/ember-runtime` runs it inside
Durable Objects.

```sh
npm install @freecorps/ember-server @freecorps/ember-runtime
npm install -D @freecorps/ember-cli
```

## Example

From [`examples/chat`](https://github.com/freecorps/ember/tree/main/examples/chat):

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    rooms: defineTable({ name: v.string() }).index("by_name", ["name"]),
    messages: defineTable({ roomId: v.id("rooms"), author: v.string(), body: v.string() })
      .index("by_room", ["roomId"]) // every index ends with _creationTime
      .searchIndex("search_body", { searchField: "body", filterFields: ["roomId"] }), // SQLite FTS5
  },
});

// ember/messages.ts
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";
import { errors } from "./errors"; // defineErrors({ EmptyMessage: { message: "Empty message" }, ... })

export const list = query({
  args: { roomId: v.id("rooms"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { roomId, paginationOpts }) =>
    ctx.db.query("messages").withIndex("by_room", (q) => q.eq("roomId", roomId)).order("desc").paginate(paginationOpts),
});

export const send = mutation({
  args: { roomId: v.id("rooms"), author: v.string(), body: v.string() },
  errors: [errors.EmptyMessage, errors.RoomNotFound],
  handler: (ctx, { roomId, author, body }) => {
    if (!body.trim()) throw errors.EmptyMessage();
    if (!ctx.db.get(roomId)) ctx.fail.RoomNotFound({ roomId });
    return ctx.db.insert("messages", { roomId, author, body: body.trim() });
  },
});
```

`ember codegen` (run by `ember dev`) writes `ember/_generated/`: `server` (builders typed by your schema), `api`
(typed function references for clients) and the manifest the runtime deploys.

## Main entry points

- **Schema**: `defineSchema`, `defineTable` (`.index`, `.searchIndex`, `.vectorIndex`, `.aiSearchIndex`,
  `.aggregate`, `.shard(kind, field)`, `.within(parent, field, { onDelete? })`, `.replicated({ to? })`), `defineShard({ key, locationHint? })`, `v` (from
  `@freecorps/ember-values`).
- **Functions**: `query`, `mutation`, `action`, their `internal*` variants and `httpAction` / `httpRouter` (typed
  routes with `params`, `query`, `body`, `returns`). Options include `args`, `returns`, `errors` and `shard`
  (`shard: "org"`, `shard: { org: "orgId" }` or `shard: { org: fromAuth("org") }` to route by a token claim;
  `fromAuth("org", { operator: { claim: "platformRole", in: ["support"] } })` also lets staff who are no member run it on a
  shard they name, with `ctx.auth.operator` set and the claims of their own organization absent:
  [`operator-routing.md`](https://github.com/freecorps/ember/blob/main/docs/design/operator-routing.md)). Import
  them from `./_generated/server` in an app so `ctx.db` is typed.
- **Pages on another origin**: `defineApp({ origins: ["https://app.example.com"] })` or `origins: (env) => [env.WEB_URL]`
  in `ember/ember.config.ts` lets them call actions and one-shot queries and mutations over HTTP. Exact origins only. It
  also adds them to Better Auth's `trustedOrigins`, which is more than CORS: read
  ["Origins"](https://github.com/freecorps/ember/tree/main/packages/auth#origins) before you list one. Pages served from
  Ember's own origin, the WebSocket, servers and React Native do not need it.
- **Which shards a client may reach**: a shard is made by its first contact, so an invented name costs storage. With
  `defineApp({ admitShard: (identity, { kind, key }) => kind !== "org" || identity?.claims?.org === key })` the Worker
  asks before it reaches the shard: only `true` admits. It adds to the functions' own checks and replaces none. Give the
  clients `tokenInUpgrade: true`, or a socket is anonymous there. For visitors who are not signed in, `organizationExists(key, { limit })`
  asks whether Better Auth has the organization (a yes is kept, and `limit` counts only what has to be looked up). An upload is not asked about: it needs the ticket that
  the shard signed.
- **Errors**: `defineErrors({ Code: { data?, message?, status? } })`; thrown errors reach clients typed.
- **Scheduling and triggers**: `ctx.scheduler.runAfter` / `runAt` in mutations and actions, `cronJobs()` in
  `ember/crons.ts`, `defineTriggers` in `ember/triggers.ts` (run in the writing transaction).
- **Components**: `defineApp().use(component, options)` in `ember/ember.config.ts`, `defineComponent` to write one.
- **Convex import**: `defineImport` in `ember/import.config.ts` (used by `ember import convex`).
- **Local execution**: `runLocalQuery`, `runLocalMutation` and friends, used by `@freecorps/ember-offline` to run the
  same `query()` definitions on the device.
- **`@freecorps/ember-server/testing`**: `createNodeSqliteDriver()`, a `node:sqlite` `SqlDriver` for tests in Node
  (kept out of the main entry so it stays free of Node-only APIs). Node 24 is what is supported and tested. It opens on
  Node 22.16 and later too, with known gaps: global indexes, external indexes and staged index backfills fail there with
  "column index out of range" (the others are in the JSDoc of the function). For app tests, prefer
  `@freecorps/ember-testing`, which needs Node 24.

## Context

- Queries and mutations: `ctx.db` (get, query with `withIndex` / `withSearchIndex` / `filter` / `paginate`, and in
  mutations insert, patch, replace, delete, increment), `ctx.auth`, `ctx.storage`, `ctx.blobs` (below), `ctx.scheduler`;
  mutations also have `ctx.sql` (private SQL tables) and `ctx.random()`.
- `ctx.tokens`: `mint` in mutations and actions, `verify` in actions and HTTP actions. For what the app hands out (an
  invitation, a share link, OAuth `state`): the token leads a request with no session back to the shard that minted it.
  The row that holds its `hash` decides access and one-time use
  ([`routing.md`](https://github.com/freecorps/ember/blob/main/docs/design/routing.md)).
- Actions: `ctx.runQuery` / `runMutation` / `runAction`, `ctx.onShard(shard)`, `ctx.shards` (`list`, `fanOut`),
  `ctx.env`, `ctx.storage` (bytes, whole or in parts with `open`, and URLs), `ctx.blobs` (bytes and URLs), `ctx.images`, `ctx.browser`, vector and AI search.
- `ctx.auth.getUserIdentity()` / `ctx.auth.require()` return an `Identity<Claims>`. With `ember/auth.config.ts`,
  `ember codegen` prints the claims it signs in (`ember/_generated/claims.d.ts`: Better Auth's `sid`, `email`, `name`,
  `emailVerified`, `org?` with the organization plugin, and what `ember.claims` returns, optional) and the builders of
  `./_generated/server` use them: `claims.role` is typed, `claims.nope` and `fromAuth("nope")` are type errors. Without
  one (or the generic builders of this package) the claims are `Record<string, unknown>`.

## Large text and bytes: `v.blob()`

A page's HTML, a mail's source, a transcript: content that belongs to one document and that a mutation has in hand. In
`v.string()`, every read of the document loads it. `v.blob()` writes it with the same mutation, all or nothing, and the
document holds a small reference. A body above 16 KB moves to the files bucket (R2) right after the commit.

```ts
// ember/schema.ts
pages: defineTable({ url: v.string(), owner: v.string(), html: v.blob() }).index("by_url", ["url"]),
archive: defineTable({ url: v.string(), html: v.blob() }),
```

```ts
export const save = mutation({
  args: { url: v.string(), html: v.blob() }, // a string or bytes
  handler: (ctx, args) => ctx.db.insert("pages", { ...args, owner: ctx.auth.require().subject }),
});
export const bodyUrl = query({
  args: { page: v.id("pages") }, // the document's id, never the reference
  handler: (ctx, { page }) => {
    const doc = ctx.db.get(page);
    if (!doc || doc.owner !== ctx.auth.require().subject) return null;
    return ctx.blobs.url(doc.html, { expiresIn: 600 });
  },
});
export const archive = mutation({
  args: { page: v.id("pages") },
  handler: (ctx, { page }) => {
    const doc = ctx.db.get(page);
    if (!doc) return;
    ctx.db.insert("archive", { url: doc.url, html: doc.html }); // the same body: its bytes are not copied
    ctx.db.delete(page);
  },
});
```

- **Reading.** Queries return the reference, `{ id, size }`. `ctx.blobs.url(ref)` is a signed URL to its content, and in an action
  `ctx.blobs.get(ref)` gives it back as it was written, a string or a `Uint8Array`. Both answer `null` for one that is gone.
- **Access is the function's to decide.** `ctx.blobs` takes the reference of any body of the shard. So take the document's id from the
  caller, read the document, check, and use the reference that it holds.
- **The URL serves a download**, never a page: `text/plain` or `application/octet-stream`, with `nosniff` and a policy that runs nothing.
  To show HTML, fetch it and put it in a sandboxed `<iframe srcdoc>`. Before a first deploy with `ctx.blobs.url` do not use `--gradual`:
  the version before it does not know the route.
- **Writing.** Content makes a new body. A reference keeps the one it names, when this mutation has read it from a document: so
  `replace(id, { ...doc, title })` leaves the body alone, and one from a client's arguments is refused (`BlobRefUnknown`). A
  document that was copied into a `v.any()` field does not keep its body.
- **Limits.** 2 MiB for a body, 8 MiB for a mutation. No index, search or aggregate on the field, no `.replicated()` table, and not
  under `.e2ee()`. It needs `resources.files` in `ember.json`.
- **Deleting.** A body goes 31 days after the last document that held it, and not within 31 days of a restore, so that `ember restore`
  finds it. An app that must erase sooner sets the Worker variable `EMBER_BLOB_GRACE_MS`, in milliseconds (`environments.<env>.vars` in `ember.json`), or
  `createEmberWorker({ files: { blobGraceMs } })` in a Worker of its own. **With less than 31 days a restore to before the delete finds the
  document without its body:** `ctx.blobs.get` then gives `null`, and its URL a 404. The same can happen when a restore is undone, and a
  longer time helps only 31 days after it was set.
- **Erasing for good.** A body up to 16 KB is in the shard's database until it goes, and point-in-time recovery keeps the database's
  past for 30 days more: about 61 days in all. `EMBER_BLOB_GRACE_MS` shortens the first part only.

| | `v.file()` | `v.blob()` |
|---|---|---|
| The bytes come from | a client's upload, or an action | the arguments or the code of a mutation |
| Size | up to what R2 takes | 2 MiB |
| Content type | any, with image transforms | text or bytes |
| Shared by documents | by content, in a shard | by reference, in a shard |
| Deleted after | 24 h | 31 days |

A `v.blob()` can also be one of the encrypted fields of an `.e2ee()` table: see `@freecorps/ember-e2ee`, "Encrypted `v.blob()` fields".

Rules and reasons: [`blob-fields.md`](https://github.com/freecorps/ember/blob/main/docs/design/blob-fields.md).

## Limits worth knowing

- **Query and mutation handlers are synchronous**: no `await`, no I/O. A mutation is one SQLite transaction in one
  shard; network calls belong in actions, which run outside any transaction and call back in through
  `ctx.runQuery` / `ctx.runMutation`.
- **A mutation is atomic**: all of its writes are saved, or none, whether it returns, throws, or is stopped by the CPU or
  memory limit (128 MB). When it is stopped, the shard restarts, and a client that sends it again meets the same limit. A
  scheduled one is tried again up to `maxAttempts` times, then fails with `JobKilled`, and the shard's other jobs go on.
  Keep mutations small, and do large work in actions or in pages
  ([`partial-writes.md`](https://github.com/freecorps/ember/blob/main/docs/design/partial-writes.md)).
- A shard is one Durable Object (`<kind>:<key>`, default `global:main`); a transaction never spans shards. Replicated
  tables are written only in `global:main` and are eventually consistent copies elsewhere.
- Plan limits (rows read and written, result size, timeouts) are enforced per function; see `limits.ts` and
  `defineApp({ limits })`.
- `.index(name, fields, { sparse: true })` keeps only the documents that have every indexed field (an SQLite partial
  index): a document without an optional field costs no index row. A query sees only documents with every indexed
  field, so it reads as a plain index only when every matching document has every indexed field. Otherwise it differs:
  an upper bound without a lower one (`lt`/`lte`; `undefined` sorts first on a plain index, e.g. `eq("name", "a")
  .lt("tag", "z")` also returns `{ name: "a" }` there), a prefix of a compound index (`eq` on its first field only) or
  a scan without bounds leaves out the documents missing any of its fields. Turning it on or off rebuilds the index
  (staged backfill).
- `ctx.db.insert(table, (id) => doc)` builds the document from its new id (a job scheduled for it, a row that points
  back at it): one write instead of an insert and a patch. The callback and the row are one savepoint: if it throws,
  or the document it returns is refused, none of what it wrote or scheduled stays, even when the caller catches.
- `defineApp({ storage: { compactFormat: 3 } })` makes migrations create format 3 compact tables from then on (the
  way back from format 4, the default); existing tables keep their format. The first table with an index that a shard
  makes in format 4 closes that shard to an Ember from before it: set this first if you may roll a deploy back that far.
- `defineApp({ storage: { fileIds: "unique" } })` gives each stored file an id of its own, also when the shard has the
  same bytes (Convex's behaviour; the bytes are kept once). The default, `"shared"`, answers the id of the file that has them.
- `defineApp({ storage: { unreferenced: "keep" } })` leaves a stored file until `ctx.storage.delete` (Convex's behaviour). The
  default, `"collect"`, deletes one that no `v.file()` field names after 24 hours: an id in a `v.string()` does not count.
- `defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } })` lets `ctx.storage.delete` take a file that a `v.file()` field
  names (Convex's behaviour): the documents keep the id, which gives null from then on. The default, `"refuse"`, throws `FileInUse`.
- `defineApp({ storage: { knownUploads: "skip" } })` spares a client the upload of bytes that the shard has already: the ticket says
  `exists: true`. Within a shard, whoever knows the SHA-256 of a file gets the file then. The default, `"send"`, has the bytes sent,
  and stores them once.
- `ctx.storage.store(data, { collect: "unused" })` (and `generateUploadUrl`) stores a file that goes when no `v.file()` field names
  it, also in such an app: for what a component stores for itself. `"abandoned"`: only if no document ever names it.
  `ctx.storage.delete(id, { only: "abandoned" })` takes such a file back, and leaves any other alone.

Contracts: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md),
sections "Engine", "Function contract", "Crons", "Cross-shard replication", "Components".
Typing rules: [`docs/design/dx.md`](https://github.com/freecorps/ember/blob/main/docs/design/dx.md). Examples:
[`examples/`](https://github.com/freecorps/ember/tree/main/examples).

License: MIT.
