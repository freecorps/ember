# Blob fields: large bodies in R2 (#244)

Status: **proposed**. No code yet. "Measured" means run locally in workerd for this document; "read" means read in the code
of `main` (`98f19038b`) or in Cloudflare's documentation. Nothing here ran on Cloudflare.

A shard holds 10 GB. In an app that syncs messages, most of that is not business data but bodies: tens of KB of text and
HTML in each row. This document adds a field kind, `v.blob()`, whose content ends up in R2 while the row keeps a small
reference. A mutation writes it like any other field.

## 1. Summary

```ts
// ember/schema.ts
messages: defineTable({ subject: v.string(), html: v.optional(v.blob()) });

// a mutation: the content, a string or bytes
ctx.db.insert("messages", { subject, html: "<p>…</p>" });

// a query: the document holds a reference, and a URL can be signed for it
const m = ctx.db.get(id); // m.html is { id: "_storage_…", size: 248113 }
return { ...m, htmlUrl: m.html && ctx.blobs.url(m.html) };

// an action: the content
const html = await ctx.blobs.get(m.html); // string | Uint8Array | null
```

1. **The bytes go into the shard's SQLite first,** in the mutation's own transaction. After the commit the shard copies
   them to R2 and deletes its own copy. A rollback leaves nothing and a crash loses nothing. The wire protocol and the
   meaning of an acknowledged mutation stay as they are.
2. **The document holds `{ id, size }`, never a string.** A string written to the field is always content.
3. **Built on `_files`:** a blob is a file with a state more (`local`), so reference counts, metadata and the garbage
   collector are the ones that exist.
4. **Bodies of up to 16 KB stay in the shard.** The document looks the same either way.
5. **Content never changes under an id.** Writing the field again makes another blob.

**Which one to use.** A mutation that receives or computes a body: `v.blob()`. An action that already has the bytes, a
browser upload, anything over 2 MiB, or content that needs its own type or a `Range` request: `ctx.storage.store` or an
upload, with a `v.file()` field. The documentation of the two stands side by side.

**Rejected:**
- *Writing to R2 after the commit with no local copy.* A crash in between loses bytes that were acknowledged.
- *The Worker uploading before the call.* It covers only the arguments, adds R2's latency to each call, and leaves an
  orphan at each rollback.
- *A key of our own around the bytes (envelope encryption on the server).* R2 encrypts every object and its metadata at
  rest with AES-256, with nothing to configure ([R2, data security](https://developers.cloudflare.com/r2/reference/data-security/)).
  A second key held by the same Worker does not stop anyone who can run code in that Worker or read its secrets, and it has
  to be rotated and backed up. An app that must keep the server out uses `.e2ee()` (§10).

### Changed since the outline

| Outline | Now | Why |
|---|---|---|
| A URL is R2's own once the body is there | Always the Worker's route (§3) | One place sets the headers, so both ways of serving are equal |
| Garbage collection after 24 h, as files | After 31 days (§7) | A body in a row comes back with a point-in-time restore. A blob must too |
| About 8 rows written for each blob | 10, measured (§6) | The outline left out part of the delete. 13 if the collector stayed as it is |
| One table for the bytes | Two: to copy, and to keep (§4) | What waits is then counted without an index or a scan of the small ones |

## 2. Values and references

### What a write accepts

| Written to the field | Result |
|---|---|
| A string, `Uint8Array` or `ArrayBuffer` | A new blob |
| A reference **this transaction has read** from a document of this shard | The same blob, counted once more if it is another row or field |
| Any other object, with a valid id or not | `BlobRefUnknown`; nothing is written |
| `null`, `undefined` | As the validator says (`v.optional`, `v.union(v.null(), v.blob())`) |

"Has read" is a set of ids for each transaction. A document that is decoded adds its references, also when it comes from
the read cache, and nested calls, triggers and components share the set. So:

- `replace(id, { ...doc, x })` works, and leaves the body alone: same id, no count changes.
- Copying a reference to another row adds one to its count, and the bytes are not copied.
- **`size` is never taken from the caller.** The reference is written again from `_files`, by its id.
- **A reference in a client's arguments reaches nothing.** `v.blob()` in `args` accepts content only, so an object is refused
  by validation. Through a `v.any()` it gets to `insert`, which refuses it, since this transaction has not read it.
- **What is left:** a function that reads a row and then writes an object from its arguments into a blob field. The caller
  would have to know the id of that very row's blob. Ids carry 80 random bits and are only seen in documents, so it is a
  body that the caller was already given. A function that takes such an object is wrong whatever we do; the check makes
  the mistake harmless in every other case.

`ctx.blobs.get(ref)` and `ctx.blobs.url(ref)` look the id up in the shard of the call, as `ctx.storage.get` and `getUrl`
do. Which documents a caller may read is the app's decision, made on the document. Both ignore `size` except as a hint
for where to look first.

### String or bytes

What was written is what `get` gives back. The kind is in the blob's `_files` row, in `content_type`:
`text/plain;charset=utf-8` for a string and `application/octet-stream` for bytes. Nobody else can set that column, and it
is not in the reference, so it cannot be claimed.

- A string is stored as UTF-8 in a BLOB, so a NUL in it does not cut it short.
- A string with a lone surrogate has no UTF-8 form, and would come back changed. It is refused with `ValidationError`.
- `get` returns `string | Uint8Array | null`; `null` when the blob is not there any more.

### Where the kind can stand

As `v.file()`: at the top level, in objects, arrays and records, and optional. In a union only with `v.null()`: with another
member, a string or an object would not say what it is. In `args` it is the content's type, in `returns` the reference's.
In TypeScript a document has `BlobRef`, and a write takes `string | Uint8Array | ArrayBuffer | BlobRef`.

## 3. What a URL serves

`ctx.blobs.url(ref, { expiresIn?, download? })` signs `/api/storage/blob` of the Worker, **with and without S3
credentials**: HMAC with `EMBER_STORAGE_SECRET`, as proxy downloads. The signature covers the shard, the id, the expiry, the
kind and the file name. The time is rounded as in `getUrl`, so the query's value stays the same while it re-runs.

The route looks in R2 and in the shard. Which one first is part of the signed query (small or not yet copied: the shard).
What one does not have, the other is asked for, so a URL signed before the copy works after it. Headers are written by the
route and never read from the object:

| Header | From R2 | From the shard |
|---|---|---|
| `Content-Type` | `text/plain;charset=utf-8` or `application/octet-stream`, by the kind | the same |
| `Content-Disposition` | `attachment`, with `download` as the name when given | the same |
| `X-Content-Type-Options` | `nosniff` | the same |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | the same |
| `ETag` | `"<id>"` (the content of an id never changes) | the same |
| `Cache-Control` | `private, max-age=3600, immutable` | the same |
| `Access-Control-Allow-Origin` | `*`, as the other storage routes | the same |

Status codes are equal too: 200, `HEAD`, 304 for a matching `If-None-Match`, 403 for a bad or expired signature, 404 when
neither has it. `Range` is ignored in both (a body has at most 2 MiB). One test asks for the same blob before and after the
copy and compares status and headers.

**An HTML body is never a page of the app's origin.** A mail client fetches the URL and puts the text in its own sandboxed
frame. There is no option for another content type: that is a file.

**Rejected: R2's presigned URL when there are credentials.** It has no `nosniff` and no policy, cannot serve a body that is
not there yet, and would make the two ways differ. The price is one Worker request for each body read.

## 4. Storage and the transaction

A blob has one row in `_files`: its id, `size`, `content_type`, `refcount`, `state`, and
`key = b/<b64url(shard)>/<id>`. No token and no `sha256`. A new column `tbl` names the table it was first written in (§9).

```sql
CREATE TABLE _ember_blobs_new  (id TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT, WITHOUT ROWID;  -- to copy
CREATE TABLE _ember_blobs_kept (id TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT, WITHOUT ROWID;  -- up to 16 KB
```

| State of `_files` | Bytes |
|---|---|
| `local` | in one of the two tables |
| `ready` | in R2 |

`local` is new. The collector of an older runtime names the states it takes, so after a rollback it leaves such rows
alone; `getUrl` of an older runtime answers `null` for them.

- **The key is the blob's own.** There is no dedup by content, so a write never meets the collection of the same content,
  and two rows with an equal body are two objects.
- **Rollbacks and reruns.** A mutation that fails undoes the row, the count and the bytes together. A batch that runs
  its items a second time (`runMutationBatch`) makes new ids; the first ones were rolled back.
- **Threshold.** `BLOB_KEEP_BYTES = 16 * 1024`, a constant with this arithmetic beside it: the copy costs 2 rows written
  ($1.00 per million) and one R2 write ($4.50 per million), $6.50 per million. Kept in SQLite, a GB costs $0.20 a month
  against $0.0185, so 16 KB takes about 2 months to pay for its copy, 4 KB about 9, and 60 KB about 18 days.

## 5. The copy to R2

After a commit that wrote to `_ember_blobs_new`, the shard starts a copy without holding back the answer (`waitUntil`).
One copy runs at a time:

1. Read bodies in id order, up to 6 of them and 8 MiB. An object may have 6 connections open.
2. `bucket.put(key, bytes, { sha256 })`, all at once. R2 checks the hash and refuses a body that differs. Writes are
   strongly consistent once the promise resolves, so no `HEAD` follows.
3. In one transaction, for those that succeeded: `_files.state = 'ready'`, and the row in `_ember_blobs_new` goes.
4. Again, until the table is empty.

**When it fails.** The failed ones stay, and the copy goes on to the next ids, so one bad put does not hold back the others.
A round with a failure is followed by a pause: 1 s, doubled up to 5 minutes, with jitter. The pause is the shard's, not
the blob's, because what fails is R2.

**When the shard dies.** Between the put and the transaction, the bytes are still in SQLite. The next start writes the same
bytes to the same key again. That costs one R2 write and changes nothing. Before the put, the same.

**Waking.** The commit arms the shard's alarm 60 s ahead when `_ember_blobs_new` was empty. It is the safety net for a
shard that dies before it has copied. A shard with nothing to copy never wakes for blobs.

| Case | Alarms | Cost |
|---|---|---|
| Idle, nothing to copy | none | nothing |
| A burst of writes, copied | one, which finds nothing | 1 row written, 1 request |
| R2 fails for an hour | at most 12 after the first minutes | the same for each |

**Without a bucket** nothing can be copied: `ember deploy` refuses a schema with `v.blob()` when `resources.files` is off.

## 6. Limits, errors and cost

| Limit | Value | Error |
|---|---|---|
| One body | 2 MiB, as a document's limit today. SQLite takes 8 MB in a row | `BlobTooLarge`, which names `v.file()` |
| Bodies of one mutation | They count in `bytesWritten`: 16 MiB, at most 64 | `TooManyBytesWritten` |
| A client's call | The protocol's message, 1 MiB. Bytes travel as base64, so about 750 KB of them | As today |
| Waiting for the copy, for each shard | 1 GiB (`BLOB_BACKLOG_BYTES`), a tenth of the shard | `BlobBacklogFull`, retryable |
| A document | `documentSize` counts the reference, not the body | `DocumentTooLarge` |

- **The backlog** is counted from `_ember_blobs_new` at the start and kept in memory. At the cap only writes of bodies over
  16 KB fail; everything else goes on. The alternative is a shard that fills up and then refuses every write.
- **Memory.** A mutation holds a body as a JavaScript string (up to 2 bytes a character) and as UTF-8. With 16 MiB written
  that is some 50 MB, plus the 8 MiB a copy holds, inside 128 MB. An app that raises `bytesWritten` to 64 MiB cannot do that
  with bodies: the blobs of one mutation are capped at 16 MiB whatever the limit, with the same error. A group commit
  already stops taking items at a number of bytes (`maxBytes`), and counts them.

**Rows written for one blob over 16 KB** (measured in workerd, 40 bodies of 250 KB, each number the same for all):

| Step | Rows | What |
|---|---|---|
| Write | 5 | `_files` 4 (the row, its primary key, `_files_sha`, `_files_key`), the bytes 1 |
| Copied | 2 | `_files` 1, the bytes' delete 1 |
| The last reference goes | 2 | `_files` 1, `_files_gc_due` 1 |
| Collected | 1 | `_files`' delete |

Ten, and the document's own. What can go:

- **The collector's `deleting` step, 3 rows: gone.** It keeps other writes away from a key that is about to be deleted. A
  blob's key is never written again, and no transaction can take a reference to a blob without references (§2). So the
  object is deleted first and the row after it. Dying in between repeats the delete.
- **`_files_sha`, 1 row: stays.** Blobs have no hash there, so the index could leave them out. Every shard that has files
  would build the index again, one row for each file, to save $1 per million blobs.
- **`_files_key`, 1 row: stays**, for the same reason.
- **A queue: there is none.** `_ember_blobs_new` is the queue.

**Cost.** $14.50 per million blobs written and deleted (10 rows and one R2 write), estimated from list prices. Against a
body that stays in its row, that is paid back after about 5 months at 16 KB, 6 weeks at 60 KB and 10 days at 250 KB. R2's
price is $0.0185 per GB-month from 2027 ($0.015 until then). The point of the feature is the 10 GB, not the bill.

## 7. Restore, export, import, deletion

| | Files today | Blobs |
|---|---|---|
| **Restore to before the copy** | – | The bytes come back in SQLite and are copied again to the same key. Same bytes, nothing lost |
| **Restore to before a delete** | Rows come back. An object collected meanwhile does not; the grace is 24 h | **Not enough.** The grace is 31 days (`BLOB_GRACE_MS`), one more than a restore can reach, so the object is there |
| **Restore to before the write** | The object has no row. The orphan sweep finds it | The sweep learns the `b/` keys. For them its grace is at least 31 days, so undoing the restore finds the object again |
| **`ember export`** | `ready` rows, bytes once for each content under their hash | Blobs in their own list, `_blobs/documents.jsonl` with id, size, kind and table, and `blobs/<shard>/<id>` with the bytes, `local` ones included. The bytes are read through the same lookup as a URL |
| **`ember import`** | The Worker writes the object, then the rows | The same, with the ids kept: the documents name them. Rows are `ready`, small ones go into the shard. Counts are recounted at the end, as today |
| **Import from Convex** | `_storage` | A string or bytes in a field that is now `v.blob()` becomes a blob |
| **An older export, or an older CLI** | – | An export with blobs has another `version`, so an older CLI refuses it instead of leaving bodies out |
| **Rebuild of a table** (`rebuild.ts`) | Counts are made again from the documents | The same walk |
| **Deleting a tenant** | There is no such operation in the runtime. Documents deleted one by one release their files | The same. Emptying a shard's storage by hand leaves its objects: the sweep finds them, as it does files |

**31 days of deleted bodies.** For an app that must erase sooner, `files.blobGraceMs` in the config lowers it, and its text
says what is given up: a restore to before the delete finds the document without its body. `ctx.blobs.get` then gives
`null` and the URL 404. The same happens when an object is deleted by hand.

**Files keep their 24 h.** A restore over a day back can miss a file. That is so today and is not changed here.

## 8. Where it can be used

| | |
|---|---|
| **App tables, sharded or global** | Allowed |
| **Component tables** | Allowed: one engine, the same `_files` |
| **Union tables** | Allowed when every variant that has the field makes it a blob |
| **Triggers** | Allowed. `before` and `after` hold references; a trigger cannot read the body |
| **`auditTriggers`** | Allowed. The log holds `{ id, size }`: **that** the body changed, not the body. The log's copy does not count as a reference |
| **Scheduled functions** | Allowed. Content in arguments is stored with the job, as today; pass the document's id instead |
| **`.index()`, also `global`, on the field** | Refused by `defineSchema`. Other fields of the table: allowed |
| **`.due()` on the field** | Refused. On the table: allowed, and the way to do retention: the handler deletes the row, and the blob goes with it |
| **Aggregates, search, vector and AI Search indexes on the field** | Refused. An app that searches its bodies keeps a text field with what should be found |
| **`.shard()` by the field** | Refused |
| **`.replicated()` tables** | Refused: the copies in other shards would name bytes that are not theirs |
| **A projection's value** | Refused, as `v.file()`: give its URL or a summary |
| **`.e2ee()`, the field in `fields`** | Refused in the first version, with an error that names `@freecorps/ember-e2ee/files` (§10) |
| **`.e2ee()`, the field in clear** | Allowed |
| **The offline adapter** | Documents and references: allowed. `ctx.blobs` throws `OfflineUnsupported`, as `ctx.storage`. An optimistic mutation that writes content gets a reference marked as pending, without a URL; the pending call holds the content |

Every refusal is at `defineSchema`, so `ember codegen` says it before a deploy, and names the table and the field.

**Changing a field.** On a table with rows, `v.string()` to `v.blob()` and back is refused by the migration (`MigrationRefused`).
The message gives the way: a new optional field, a run of `@freecorps/ember-migrations` that writes it, and the old one
dropped later. Doing it in the migration would rewrite the whole table in a shard's first request.

**The codemod changes nothing.** `v.string()` stays `v.string()`: turning it into a blob changes what each query returns. At
most a review item: a table whose field name and use look like a body (`html`, `body`, `raw`, with no index on it) gets a line
that names this document. It counts as information, not as `manual`.

## 9. Dashboard and `ember dev`

- **Per table:** the number of blobs and their bytes, in R2 and in the shard, beside the SQLite size of the shard. From
  `_files` grouped by `tbl`. That reads every row of `_files`, so it runs only when the page asks, stops after 100,000 rows and
  then says "at least".
- **For the shard:** the bytes waiting for the copy, the age of the oldest one and the last error, in `inspect` and the
  shard's page. Above half of the backlog the shard's health says so.
- **`ember dev`** prints the same line for each table when it changes, and one when a copy fails. It has a local R2, so the
  copy runs there as in production.
- **The Data Browser** shows a blob as its kind and size, with a button that loads the body as text in a box. It is never
  rendered. Editing the field writes new content.

## 10. How `.e2ee()` comes in the second PR

The issue stays open until this is done. The client seals the body with the document's key into its own ciphertext, and
writes the ciphertext as the content of the blob field. The envelope in the row keeps the small fields, and carries the
ciphertext's digest.

- **The server sees bytes**, stores them as any blob, and never learns the text or the kind. The kind is inside.
- **What the ciphertext is bound to** is the document's id, the field and the epoch, never the blob's id: the server makes that
  one, after the seal.
- **Reading:** the query returns the envelope and the reference; the client's plugin fetches the URL, checks the digest and
  opens it.

For this, the first PR must keep three things: content may be bytes and stays opaque, the reference stays outside anything
signed, and counting is by position in the document's shape, as it is for the ids in `_e2ee.files` today.

## 11. Measurements

**The issue's first criterion** (local, slice 4): a shard in workerd with SQLite on disk and a local R2 writes 10,000 rows
of 250 KB, in mutations of 10. It reports `databaseSize` before, at its highest and after, the bytes in R2, and the time.

- **Passes when** all bodies are in R2, `_ember_blobs_new` is empty, and the database holds less than 1 KB for each row.
- **Bounded:** 3 minutes, after which it stops and reports what it has. It writes 2.5 GB to a temporary folder and
  deletes it.
- The writer goes faster than the copy, so it will meet `BlobBacklogFull` and has to wait. That is part of the test.

**So far** (one run each): 400 bodies of 250 KB took 1.7 ms each to store for good, and the database went from 95.5 MB back
to 0 after the deletes. 40 bodies with the tables of §4: 2.8 ms each, 10.1 MB, then 33 KB.

**Not shown, for one remote run later:** whether `databaseSize` shrinks on Cloudflare after the deletes, how long a put takes
from an object, and how many bodies a second a shard copies. If the database does not shrink, its free pages are still used
again, so the shard stops growing but does not get smaller.

## 12. Slices

| Slice | What | Independent review |
|---|---|---|
| **1** | `v.blob()` in values, codegen and the validators; the engine's writes, references and refusals; `local` in `_files` and the two tables; the test harness. `defineSchema` refuses the kind without an internal flag, so nobody ships a table whose bodies never leave the shard | **Yes:** §2, who can reach a body |
| **2** | The copy, the collector, `ctx.blobs`, the route, the deploy's check. A kill at every step of the copy and the collection. The flag goes | **Yes:** §3 and §5 |
| **3** | Export, import, the import from Convex, the sweep, the rebuild, restores against the fake point-in-time recovery | **Yes:** it can lose bodies |
| **4** | Dashboard, `ember dev`, the codemod's line, the documentation beside `v.file()`, the measurement of §11 | No |
| **5** | `.e2ee()` (§10), with its own design first | **Yes** |

Slice 2 must not be released before slice 3: an export would leave the bodies out.

## 13. Decisions

Decided on 2026-12-24, as proposed:

1. **31 days instead of 24 h** before a deleted body goes. Without it, moving a body out of the row takes away the restore
   that the row had. It costs one more month of R2 storage for each deleted body.
2. **1 GiB for each shard as the cap** on bytes that wait for the copy. Some 4,300 bodies of 250 KB: an app that writes one a
   second gets through more than an hour without R2.
3. **Lone surrogates are refused** instead of stored changed.
