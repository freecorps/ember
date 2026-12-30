# Blob fields: large bodies in R2 (#244)

Status: **decided, revision 2** (after an independent review; what it changed is at the end of §1). Slices 1 to 4 and the first PR of slice 5 are in code (§12). "Measured" means run locally in workerd for this document; "read" means read in the code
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
3. **Built on `_files`:** a blob is a row there with two states of its own (`local`, `stored`), so reference counts and metadata
   are the ones that exist. It is never a file: `v.file()` and `ctx.storage` do not take it, and `ctx.blobs` takes no file.
4. **Bodies of up to 16 KB stay in the shard.** The document looks the same either way.
5. **Content never changes under an id.** Writing the field again makes another blob.

**Which one to use.** A mutation that receives or computes a body: `v.blob()`. An action that already has the bytes, a
browser upload, anything over 2 MiB, or content that needs its own type or a `Range` request: `ctx.storage.store` or an
upload, with a `v.file()` field. The documentation of the two stands side by side. **A short text stays a `v.string()`:** a body of
200 bytes costs 5 rows written as a blob and 4 more when it goes, against none beyond its document's row (§6).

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
| About 8 rows written for each blob | 10 (§6) | The outline left out part of the delete. 13 if the collector stayed as it is |
| One table for the bytes | Two: to copy, and to keep (§4) | What waits is then counted without an index or a scan of the small ones |

### Changed by the review

| Before | Now | Why |
|---|---|---|
| A copied blob was `ready`, as a file | `stored`, a state of its own (§4) | A client could pass a blob's id as a file's, and take or delete a body that is being collected |
| 31 days from the delete, or from the upload | And 31 days from the shard's last restore (§7) | Undoing a restore could find the document and not its body |
| No `deleting` step, and nothing in its place | What takes its place (§5) | An import writes a key again, and the alarm would have fired without a pause |
| An older CLI refuses a newer export | The shard refuses an older CLI (§7) | The older CLI is the one that writes the export: it would have left the bodies out and said nothing |
| – | How an existing shard gets the column and the tables (§4) | A new `RUNTIME_SCHEMA` would make a rollback refuse every shard |
| 16 MiB of bodies in one mutation | 8 MiB (§6) | The worst case in memory was 152 MiB, not the 58 written here |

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

**`ctx.blobs.get(ref)` and `ctx.blobs.url(ref)` take any id of a blob in the shard of the call,** as `ctx.storage.get` and `getUrl`
do for files. Nothing in them knows which document the caller may read. So **a function takes the document's id from its
caller, reads the document, decides, and uses the reference that it finds there. It never takes a reference as an argument.**
The documentation says so where it introduces the two. Both ignore `size` except as a hint for where to look first.

**A blob's id is no file's id, and the other way round:**

| Given the id of | `v.file()`, `_e2ee.files` | `ctx.storage.*` | `ctx.blobs.*`, `v.blob()` |
|---|---|---|---|
| a file (`pending`, `ready`, `failed`, `deleting`) | as today | as today | `null`; `BlobRefUnknown` |
| a blob (`local`, `stored`) | `FileNotFound` | as for an id that does not exist: `null`, and `delete` does nothing | yes |

**A copy of a document is not a document.** An app that keeps deleted rows as JSON in a `v.any()` field and inserts them again
later gets `BlobRefUnknown`: the copy did not count as a reference, and the body goes after 31 days. Such an app keeps the row
and marks it deleted, or moves it to a table with the same `v.blob()` field, in one transaction. The documentation shows the second.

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

The route looks in R2 and in the shard: up to 16 KB in the shard first, above that in R2 first. The size class is part of the signed
query; whether the copy has happened is not, since the query's value would then change once, with nothing written. What one does not have, the
other is asked for, so a URL signed before the copy works after it. Headers are written by the
route and never read from the object:

| Header | From R2 | From the shard |
|---|---|---|
| `Content-Type` | `text/plain;charset=utf-8` or `application/octet-stream`, by the kind | the same |
| `Content-Disposition` | `attachment`, with `download` as the name when given | the same |
| `X-Content-Type-Options` | `nosniff` | the same |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | the same |
| `ETag` | `"<id>"` (the content of an id never changes) | the same |
| `Cache-Control` | `private, max-age=<the whole hours that the URL has left, one at least>, immutable` | the same |
| `Access-Control-Allow-Origin` | `*`, as the other storage routes | the same |

Status codes are equal too: 200, `HEAD`, 304 for a matching `If-None-Match`, 403 for a bad or expired signature, 404 when
neither has it. `Range` is ignored in both (a body has at most 2 MiB). One test asks for the same blob before and after the
copy and compares status and headers.

**An HTML body is never a page of the app's origin.** A mail client fetches the URL and puts the text in its own sandboxed
frame. There is no option for another content type: that is a file.

**Rejected: R2's presigned URL when there are credentials.** It has no `nosniff` and no policy, cannot serve a body that is
not there yet, and would make the two ways differ. The price is one Worker request for each body read.

**During `ember deploy --gradual`** the older Worker version does not have this route and answers 404. The deploy's text says so:
send the first version that uses `ctx.blobs.url` to everybody at once.

## 4. Storage and the transaction

A blob has one row in `_files`: its id, `size`, `content_type`, `refcount`, `state`, and
`key = b/<b64url(shard)>/<id>`, with a random part after it when an import made the row (§7). No `sha256`. `token` cannot be null, and an empty one would match an empty one, so it is random and
never leaves the shard. A new column `tbl` names the table it was first written in (§9). The row is inserted with its final count, not with
0 and then raised: that would write it twice, and `_files_gc_due` too.

```sql
CREATE TABLE _ember_blobs_new  (id TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT, WITHOUT ROWID;  -- to copy
CREATE TABLE _ember_blobs_kept (id TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT, WITHOUT ROWID;  -- up to 16 KB
```

| State of `_files` | Bytes |
|---|---|
| `local` | in one of the two tables |
| `stored` | in R2 |

Both are new, and **a blob is never `ready`.** What exists names the states it works on, read in the code: a write to a `v.file()`
field takes `pending` and `ready`, `getUrl` takes `ready`, the collector takes `pending`, `ready` and `failed`. So none of these touches a
blob, in this runtime or in an older one after a rollback. The exception is `ctx.storage.delete`, which takes every state but `deleting` and ends the
grace: it gets a check. In an older runtime it has none, so a blob without references that is "deleted" there by its id goes at the next turn of a newer one.

**How a shard that exists gets this.** `RUNTIME_SCHEMA` does not change, as it did not for due indexes: an older runtime
refuses every shard with a higher one, also in apps without blobs. Boot runs DDL only for objects that are missing, so it would never add a column.
Therefore the first write of a blob does it, in its own transaction: it looks whether `_files` has `tbl`, and if not runs
`ALTER TABLE "_files" ADD COLUMN "tbl" TEXT` and creates the two tables. After that the answer is kept in memory. A shard without blobs
never gets any of it, and whatever reads the column or the tables looks first whether they are there. An older runtime ignores them, since its statements name their columns.
It ignores the references too: the end of an import counts them all again, and there 0.11 finds none to a body. The next start of a runtime that knows bodies
notices and counts again before it collects any (contracts.md "Files", "While an import is open").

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

1. Read bodies in id order, up to 4 of them and 8 MiB. An object may have 6 connections open, and two stay free for everything else.
2. `bucket.put(key, bytes, { sha256 })`, all at once, each with 30 s to answer. One that hangs counts as failed, so it does not stop the queue;
   if it lands later, it writes the same bytes. Until it ends it keeps its place among the 4, or puts that hang would take every connection of
   the object. So when 4 hang, the copy waits for one of them, or for the object's next start. R2 checks the hash and refuses a body that differs. Writes are
   strongly consistent once the promise resolves, so no `HEAD` follows.
3. In one transaction, for those that succeeded and whose row still has the key that was written: `_files.state = 'stored'`, and the row in `_ember_blobs_new` goes.
4. Again, until the table is empty.

**When it fails.** A failed one stays and has a pause of its own: 1 s, doubled up to 5 minutes, with jitter. The copy goes on with the others, so one bad body
holds back nobody, and a stream of good ones does not shorten its pause. A round in which every put failed is followed by the same pause for the whole shard,
because then it is R2 that fails. A pause of over 5 s is the alarm's: a timer would keep the object awake, and billed. When only puts that hang are left, the alarm comes back every 5 minutes, and the end of one asks at once.

**When the migration was refused,** nothing is copied or deleted, but the alarm keeps its times, at least 5 minutes ahead. The next deploy may migrate nothing, and then no start would set
an alarm.

**When the shard dies.** Between the put and the transaction, the bytes are still in SQLite. The next start writes the same
bytes to the same key again. That costs one R2 write and changes nothing. Before the put, the same.

**Waking.** A commit that finds `_ember_blobs_new` empty sets the time of the safety net, 60 s from then, for a shard that dies before it
has copied. **That time stays fixed** until the alarm has fired, also when the table is empty by then: made from the clock at each arm, it would write
the alarm again in every commit, and to move it once the copy is done costs the same row as the turn that finds nothing. Besides that, a shard wakes for blobs only for a deletion: 31 days later, and once at 30, because no alarm is set further ahead than that.

| Case | Alarms | Cost |
|---|---|---|
| Idle, nothing to copy | none | nothing |
| A burst of writes, copied | one, which finds nothing | 1 row written, 1 request |
| R2 fails for an hour | at most 12 after the first minutes | the same for each |

### The collection

A deleted blob's row waits with `refcount = 0` and `zero_since`. The collector takes the rows of the two states apart from the files:

1. **When.** Each state has its own seek on `_files_gc_due`, and its own grace: `zero_since` plus 31 days, and not before the shard may delete
   at all (§7). With one grace for both, a blob would be "due" after a day and not collectable for thirty, and the alarm would fire without a pause.
2. **Which.** Up to 100 rows that are due. Their ids are kept in memory while the turn runs, so that no second turn takes them. An import needs no
   refusal: it gives the body another key (§7, "A key is never used twice"). Before R2 is asked, the shard writes down the latest `zero_since` among them,
   in one row for the whole turn (§7, "When a body is gone").
3. **The objects** are deleted, in one call. If it fails nothing changes, and the next turn is 1 minute later, doubled up to an hour. The pause is
   kept beside the seek, so the alarm does not come back at once. The objects of `local` bodies above 16 KB go too: their put may have landed.
   A body with a put that has not ended is left for a later turn, since that put could write the object after its delete. The others go on without a pause.
4. **The rows,** in one transaction: `DELETE … WHERE id = ? AND refcount = 0 AND zero_since = ?`, with the value read in step 2, and the
   bytes of those that are in the shard.

**When the shard dies** between 3 and 4, the row is still there and due, and the next turn deletes the object again, which does nothing.
A put or a delete of the shard that died may land after all that. Neither can lose a body: §7, "A key is never used twice".

**Why no transaction can take such a blob back:** a reference is taken only from a document that this transaction has read (§2). Only an import makes a document that
names a body without a reference, when it brings the document and not the body, and then the rule of §7, "When a body is gone", decides. A file field cannot take it,
since it is no file. An import that has the bytes writes the row, and then the row gets another key (§7).

**Without a bucket** nothing can be copied: `ember deploy` refuses a schema with `v.blob()` when `resources.files` is off.

## 6. Limits, errors and cost

| Limit | Value | Error |
|---|---|---|
| One body | 2 MiB, as a document's limit today. SQLite takes 8 MB in a row | `BlobTooLarge`, which names `v.file()` |
| Bodies of one mutation | 8 MiB (`BLOB_MUTATION_BYTES`), whatever `bytesWritten` is. They count in that, too | `TooManyBytesWritten` |
| A client's call | The protocol's message, 1 MiB. Bytes travel as base64, so about 750 KB of them | As today |
| Waiting for the copy, for each shard | 1 GiB (`BLOB_BACKLOG_BYTES`), a tenth of the shard | `BlobBacklogFull`, retryable |
| A document | `documentSize` counts the reference, not the body | `DocumentTooLarge` |

- **The backlog** is counted from `_ember_blobs_new` at the start and kept in memory. At the cap only writes of bodies over
  16 KB fail; everything else goes on. The alternative is a shard that fills up and then refuses every write.
- **Memory.** An isolate has 128 MB, and may hold more than one shard. A body takes up to 3 times its size: 2 bytes a character as a
  JavaScript string, and its UTF-8. The worst case is a group commit. It starts no further item once it has used 8 MiB (`GROUP_BYTES`), so the last one
  comes on top, and if an item fails the batch runs again, perhaps before the first pass is freed. So a blob's bytes **count
  twice** in that limit, and one mutation writes at most 8 MiB of them:

  | | MiB |
  |---|---|
  | Bodies of the items before the last one | 4 |
  | Bodies of the last one | 8 |
  | As strings and as UTF-8 (× 3) | 36 |
  | A second pass beside the first (× 2) | 72 |
  | And what the copy holds | **80** |

  With the 16 MiB of before and no double count it was 152, more than there is. 8 MiB are 4 bodies of the largest size or 32 of 250 KB.

  **Measured** (slice 2, `docs/spikes/local-bench/blob-memory.ts`: the real shard in workerd on macOS, a process for each run, 5 runs, load
  average 7; the most memory the process ever had, less what it had with the shard open and no body yet, median and range):

  | | MiB |
  |---|---|
  | One mutation with 8 MiB of bodies | 37 (37–38) |
  | The batch above, no item fails | 37 (37–40) |
  | The last item fails, so the batch runs again | 58 (51–61) |
  | And the copy holds 4 bodies of 2 MiB whose puts hang | **73** (72–78) |

  V8 has no limit there and collects when it likes. Not shown: the same under the limit of Cloudflare.

**Rows written for one blob over 16 KB** (measured in workerd, 40 bodies of 250 KB, each number the same for all):

| Step | Rows | What |
|---|---|---|
| Write | 5 | `_files` 4 (the row, its primary key, `_files_sha`, `_files_key`), the bytes 1 |
| Copied | 2 | `_files` 1, the bytes' delete 1 |
| The last reference goes | 2 | `_files` 1, `_files_gc_due` 1 |
| Collected | 1 | `_files`' delete |

Ten, and the document's own. **Up to 16 KB** nothing is copied: 5 to write, and 4 when it goes (the same 2 for the last reference, then `_files` and
the bytes). What can go:

- **The collector's `deleting` step, 3 rows: gone.** It keeps other writes away from a key that is about to be deleted. For blobs
  only an import can write one, and ids in memory with a check in the last delete do that for no row (§5).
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
| **Restore to before a delete** | Rows come back. An object collected meanwhile does not; the grace is 24 h | **Not enough.** The grace is 31 days (`BLOB_GRACE_MS`), one more than a restore can reach, and it starts anew with each restore of the shard (below), so the object is there |
| **Restore to before the write** | The object has no row. The orphan sweep finds it | The sweep learns the `b/` keys, and leaves them alone until 31 days after the shard's last restore, so undoing it finds the object again |
| **`ember export`** | `ready` rows, bytes once for each content under their hash | Blobs in their own list, `_blobs/documents.jsonl` with id, size, text or bytes, and table. A body of 16 KB or less has its bytes in its line; a larger one in `blobs/<shard>/<id>`, read through the same lookup as a URL, `local` ones included. The list is read after the documents. Each page of documents comes with the ids that they name, by the shard's own schema, and the CLI asks by its id for a body that the list has not: one that was let go of since. No clock is in it. What is then without bytes, body or file, is named in `missing` and in a warning, and the command ends with 1 once the ZIP is written, or with 0 when it was given `--allow-missing` |
| **`ember import`** | The Worker writes the object, then the rows, and looks for the object again | The Worker writes the object under a new key, then the row, with the ids kept: the documents name them. Rows are `stored`; small ones go into the shard and are `local`. The rest is below |
| **Import from Convex** | `_storage` | A string or bytes in a field that is now `v.blob()` becomes a blob. Its id is made from the document's id, the field and the content, so an import that is repeated, and `ember import verify`, make the same document. A snapshot has bytes as base64 text and does not say so: `transform` decodes them |
| **An older CLI** | – | `import/meta`, `import/export` and `import/begin` of a shard that has blobs, or a schema with a blob field, answer 409 `BlobsNotUnderstood` and "update the CLI", unless the request says `blobs=1` (`begin`: `blobs: true`). The CLI is what writes an export's version, so an older one would make a backup without bodies that looks complete. An export with blobs has another `version` too, which an older CLI refuses to import |
| **Rebuild of a table** (`rebuild.ts`) | Counts are made again from the documents | The same walk |
| **Deleting a tenant** | There is no such operation in the runtime. Documents deleted one by one release their files | The same. Emptying a shard's storage by hand leaves its objects: the sweep finds them, as it does files |

### No object goes until 31 days after a restore

31 days from the delete are enough for one restore, not for two. Both of these lose a body with a fixed grace of any length, because
restores can be chained, and `restoreFinish` keeps the bookmarks of the history that it undoes:

- **The sweep.** Day 0, written and copied. Day 29, restored to before the write: the object has no row. Day 32, the sweep
  deletes it, as it is 32 days old. Day 33, the restore is undone: the document is back without its body.
- **The collector.** Day 0, the document is deleted. Day 20, restored to the day before. Day 25, undone: `zero_since` is day 0
  again. Day 31, collected. Day 40, restored to the bookmark of day 24, when the document was alive.

**The rule:** for `b/` keys neither the sweep nor the collector deletes anything until 31 days after the shard's last restore, on top of
their own grace. Both sequences are tests of slice 3.

**What it counts from.** Not from the time at which the restore was asked for: it takes effect when the object next starts, which can be later. It counts from
the later of these:

1. **The outcome** that `restoreFinish` writes for each restore (`restore:<nonce>` in the shard's meta table, with `at`), after the restart. One that `failed` does not count.
2. **The time at which this database first heard of the restore,** from a mark in R2 (below). For a mark whose nonce its meta table does not have, the shard writes `blob_restored:<nonce>` with the time of
   that moment, and the wait starts there.

The second is for the time before `restoreFinish`. That call may come late: the System object repeats it, with pauses, when the one who asked is gone. Until then the shard has the old
database and nothing in it says that it was restored, deleted rows of a month ago are due at once, and the alarm may fire first. No restore undoes what is in R2. A database from before the restore cannot
have the nonce, so it always hears of it anew. The first alone covers a restore done by an older runtime, which writes no mark, from its `restoreFinish` on.

**The mark** is an empty object, `b/<b64url(shard)>/_restored/<nonce>`, one for each restore, so that a put that lands late hides no other one.

- **It is there before the restore can take effect.** The shard writes it, waits until R2 has confirmed it, and only then calls `onNextSessionRestoreBookmark`. If R2 refuses or takes over 30 s, the restore
  is **refused** (`StorageError`, "nothing was scheduled, retry"). One exception: it goes on, and logs that, when neither the shard nor a state it can be restored to had a body. The shard knows that from its own
  database when all of these hold: no blob field in the schema; the two tables of bodies are not there (they are made with the first body and never dropped, also when their app table is, so no earlier state of this history
  had one); and no restore is recorded in it (one leaves another history, which it does not know). In any other case, and when it cannot tell, it refuses.
- **Nobody removes it.** The sweep does not take it for an orphan: its key has not the form of a body's. It is one empty object for each restore. A mark of a restore that was then not scheduled stays too, and
  can only make a shard wait longer.
- **When it is read:** once for each start of the object, before its first delete or its first answer to the sweep, and when `restoreFinish` ends. The last is so that the wait for marks of older restores, which the
  database may not know either, starts then and not a month later. Only the shard itself writes marks, and a restart follows, so one list for each start is enough.
- **When it cannot be read,** nothing is deleted. The collector pauses (§5) and the sweep gets `StorageError` for that shard and goes on with the others.
- **While a restore is reserved or scheduled,** the shard deletes nothing.

**A restore that Ember does not do.** Cloudflare documents no other way than `onNextSessionRestoreBookmark`, which only code inside the object can call: no API, dashboard or wrangler command (its database export reads
only; checked December 2026). So only another class deployed under the same namespace could do it, or somebody who edits rows by hand in Data Studio. **The shard does not notice that, and this is a stated limit:** no
bookmark or counter is compared at the start, since a restore takes back any counter in the database too. Whoever adds such code leaves a mark of its own first. If Cloudflare adds a restore from outside, this has to be
looked at again.

### Why a restore cannot land in between

A restore may land after the shard has decided on a delete, and before R2 carries it out: in the collector, between the list and the delete; in the sweep, between the shard's answer and the Worker's
delete. Neither checks again, and no time limit on the delete is needed. The bound is on the states, not on the time.

Say the shard decides at time A. While a restore is prepared or scheduled and the object has not restarted yet, it decides nothing, so a restore that it does not know of is asked for after A. **It cannot see the older states, but it knows how it got here:** not restored since A − 31 days, so
every state since then came from the one before it by the shard's own transactions. A restore reaches back 30 days from when it is asked for. So it can only bring back a state later than A − 30 days, one of that chain. (The
day between is for clocks.) In that chain:

- **The collector's key** is in a row whose `zero_since` is A − 31 days or earlier. A reference taken since then would have cleared it, and a loss of that reference made it later. So at every state since A − 30 days
  the row had this same `zero_since` and no reference, unless an import gave the row another key.
- **The sweep's key** is in no row now. A row loses its key in two ways only. The collector deletes the row, after 31 days without a reference. An import gives the row another key, and then the old
  key is in a row of its own in the same transaction, which again only the collector deletes. So at every state since A − 30 days the key was in no row, or in one without a reference for 31 days or since an import.

So a restored state may have a row with the key, but none with a reference. From such a state on nothing gives it one: its `zero_since` is 31 days ago by then, or a little less by another clock, so the body is gone ("When a body is gone"), and an import uses another key. Wherever the delete lands, nobody can miss the object.
Two rules in the code carry this, and each has its test: only the collector deletes a row with a body, and an import never drops a key.

### When a body is gone

An import can bring a document back without its body: from an export that lacked it, or because the operator sent the documents alone. The document then names a row that has no reference. A mutation that reads it
may copy the reference, `finish` counts it, and so does the rebuild after half-saved data. Whether they may is decided by what is true of the body, and not by who asks:

> **A delete can only be under way for a body whose grace is over. A body whose grace is not over may be taken back by any write, recount or `finish`. One whose grace is over is gone for all of them, whether or not its
> row and its object are still there: only an import that brings the bytes gives it back, under a new key.**

| | Not over | Over |
|---|---|---|
| **A mutation adds a reference** | It counts, and `zero_since` is cleared | `BlobRefUnknown`, as for a body that does not exist |
| **`finish`** | The references are counted, and `zero_since` is cleared | The row stays as it is, and the body is in `missingFiles` |
| **The document that names it is deleted** | Nothing changes: it has no reference to lose, and `zero_since` stays | The same |
| **An import with the bytes** | A new key | A new key |

**"Over"** is the later of two times. A body with a `zero_since` at or before it is gone:

1. **What the shard wrote down.** Before each request to R2, in a transaction of its own, the collector stores the latest `zero_since` among the bodies that it is about to delete (`blobs_gone` in `_ember_meta`; it only grows). The output gate
   holds the request until that is stored.
2. **The clock:** 30.5 days ago, or the grace if that is shorter. A delete is sent at 31 days, and a restore reaches back 30: with 31 here, a start whose clock is a moment behind the last one's would call a body alive
   that a delete is under way for. So from 30.5 days on, a body is gone although the collector takes it only at 31.

**Why the first: the grace may change between the delete and the write.** With a grace of an hour, a delete is sent for a body that lost its document two hours ago. The next deploy says 31 days. By the clock alone the grace
would not be over, and a write would take back a body whose object is about to go. The same with a clock that goes back. The alternative was a mark in each row, one more row written for each collected body. This is one row for each turn that
deletes, up to 100 bodies. Its price: a body that lost its document before the latest of a turn, and was not in that turn, is gone as well, and the collector takes it as due, whatever the new grace is. These are bodies whose old grace was over.

**Why the second: a restore takes the note back too.** In every state that a restore can reach, a body whose delete was sent has the `zero_since` that it had then, and that is at least 31 days ago by the time anybody writes (the argument above). So the clock says of it what
the note said. A longer grace does not move this limit: it may have been shorter when the delete was sent. So with a grace of 60 days a body can be 40 days old, still there, and gone all the same. It stays for a restore, and
not for a document without its body.

**The exceptions:**

- **One transaction** may take away the last reference and add another, a move, whatever the grace is: no delete can be sent in between.
- **Accepted half-saved data** ("Transaction guard" in contracts.md) is counted by the note alone. There a document can name a row that says that nobody does, since only one of the two was saved. A shard that was stopped, or slept, has deleted
  nothing in the meantime, and the clock would give up a body that is there. After a restore that took the note back, it can count a body whose object is gone. That reads as missing, and an import with the bytes repairs it (below).

**What is given up with a grace under 31 days,** besides what a restore loses: for 31 days after the grace was made longer, a restore to before a delete that was sent under the short one takes the note away, and the clock does not say it. And an import has to end within the grace: until
`finish` its bodies have no reference, and one that the app copies and lets go of meanwhile is due after it.

### A key is never used twice

R2 may carry out a request after the shard that sent it has died, and nothing says when. The shard that starts next does not know of it: what
was being put or deleted was in memory. Two things can land late, and one rule makes both harmless:

> **An object key is given to a row once. A key that a row has had is never given to a row again, nor written with another body.**

**What is stored, and when.** The key is in `_files.key`, written in the transaction that makes the row. All else (copy, delete, URL) uses the
row's key and never builds one.

| Who makes the row | Key | Why it is new |
|---|---|---|
| A write | `b/<b64url(shard)>/<id>` | The id is new: the time and 80 random bits. Two writes of the same content are two ids |
| An import | `b/<b64url(shard)>/<id>/<random>` | The id may have had a row before, here or in a state that a restore undid. The 128 random bits are drawn for each upload |

So a number for each write is not needed: only an import writes an id a second time.

**A late put** writes the bytes that its key always had. If the row is still there, nothing changes. If the row is gone, or has another key by then, it leaves an object that no row
names, and the sweep takes that. The transaction after a put marks the row `stored` only if the row still has the key that was
written. Otherwise a put to the old key would drop the bytes of a body whose new key has no object yet.

**A late delete** removes an object that no document can name. The collector sent it for a body without a reference for 31 days, in a shard not restored for
31 days, so no state that a restore can reach has a reference to it. No write can add one ("When a body is gone"), and an import uses another key. With a lower `blobGraceMs` a restore can reach such a
state, and the config's text says so.

**What the sweep may delete.** An object under `b/<b64url(shard)>/` whose key is that of a body, when all three hold:

1. no row of the shard has its key, in any state;
2. R2 has had it for over 24 h (its `uploaded` time), also when the operator asks for less;
3. the shard was last restored over 31 days ago, as it counts that itself (above). If not, it refuses with `restored` and the day from which it will answer.

It needs no tombstone, which files have because a file's key comes back with its content. Here no row can get the key between the answer and the delete, except in an
import, which takes no object older than 12 h (below). A put that lands after the sweep's own delete has a new `uploaded` time, and the next sweep finds it.

### What an import does to the rows

`POST import/bodies` writes the rows and answers with the ids whose content it needs (`need`). The CLI asks first with no content for a body above 16 KB, so that one that is there is not sent. For those needed,
`PUT import/body` writes the object under a new key and answers with it, and the row then names that key. The shard needs the content again if R2 has no such object, has it with another size or has had it
for longer than 12 h, or if a row has or had the key. The CLI then uploads it again, under another key, and gives up after a few times. So a
key whose row was collected does not return in a call that somebody repeats: its object is gone. (With a grace under 12 h, a call that hangs for longer than the grace between the look at R2 and the row could bring one. The document would be there, and its body not.)
If R2 fails at the upload, the answer is 503 and the CLI repeats it. A wrong hash is 400. A key of another shard or id is an error. A body of 16 KB or less goes into the shard with the call, under the key that a write would have
given it: it never has an object. These are endpoints of their own, not `import/blob` and `import/files`: a runtime without blobs answers 404, where it would have taken a body for a file.

| The id has | What the import does |
|---|---|
| No row | Makes it, with the new key |
| A row with a reference, or with `zero_since` null | Leaves it as it is. No delete can be under way for it. This is also what makes a repeated call harmless. If the row is `stored` and R2 does not have its object, the import brings it again: its content is in `need`, and the row takes the new key, with its references as they are. The Worker looks at R2 only for rows that were there before the call. Another size, or bytes instead of text, under the same id is `ImportConflict` |
| A row with `zero_since` | **A delete may be under way,** from this shard or a dead one. The row takes the new key and the new bytes, and `zero_since` is cleared |

In the last case the same transaction puts the **old key into a row of its own**, unless the body is of 16 KB or less and so never had an object. The collector takes its object after the grace.
Without that row the sweep could take it at once, and a restore to before the delete would find the document and not its body. That goes for a row that was `local` too, though a restore brings
its bytes back: the restored shard copies them to the old key again, and the sweep's delete could land after that copy.

**The row of the old key:**

- **Its id is `_old_<26 characters>`,** new and random. It has no reference, `zero_since` is the import's time, `state` is `stored`, `tbl` is null, and `size` is the old body's.
- **No document can name it, now or after a restore.** The import tells nobody the id. It also has not the form of a storage id, so `v.blob()`, `v.file()`, `_e2ee.files`, `ctx.blobs.*`, `ctx.storage.*` and
  `import/bodies` refuse it, and an imported document that names it is invalid. A restored state either has the row, and then the same holds, or is from before the import. There the old key is back in the
  document's own row.
- **Nobody reads it by its id:** `import/body` answers 404 and `ctx.blobs.url` `null`.
- **It is not a second blob.** `ember export` takes the bodies with `zero_since` null. The number of blobs of a table and their bytes (§9) count rows with a reference. The rows that wait for the collector, this one and
  those of deleted documents, are one line of their own for the shard, "deleted, kept until", with their bytes, since they cost storage.

- **Clearing `zero_since`** matters because the counts are made only at `finish`: a turn of the collector before that would take the body from
  under an imported document. A turn that is running finds another `zero_since` and leaves the row.
- **`finish` does not bring back a body that is gone** ("When a body is gone"). It reports it as missing, as it does a file. One with a `zero_since` whose grace is not over gets its references: perhaps this import brought it, and the app
  copied its document and deleted the copy in the meantime.
- **What `finish` says is missing, the next `finish` says again,** also when nothing was written in between. The CLI does not note such a shard as finished. The same command then sends the bodies and files of that shard that it does not have, and
  no document, since the app may have changed it.
- **`finish` starts the grace** of a blob that no document names after the recount (`zero_since` null and no reference). A file is kept in that case,
  since `ctx.storage.delete` can remove it. For a blob there is no such call, so it would stay for ever.

**What it costs:** an import that is repeated uploads again what it had not yet written as rows, and the sweep removes the rest.

**Tests of slice 3,** each with the late request held back and let go at every later step: a put after its row was collected; a put to the old key after an
import gave the row a new one; a delete after an import of the same id, by the same shard and by the next one; a restore to before such an import, of a `stored` and of a `local` row; a
restore between the shard's answer and the sweep's delete, and between the collector's list and its delete; a restart long after a restore was scheduled; a sweep between an import's upload and its row; and all of them in the random histories of slice 2's model.

**31 days of deleted bodies.** For an app that must erase sooner, `files.blobGraceMs` in the runtime's config, else the variable `EMBER_BLOB_GRACE_MS` (`environments.<env>.vars` in `ember.json`), lowers it, for the time after a delete and after a restore alike, and its text
says what is given up ("When a body is gone" has the rest): a restore to before the delete finds the document without its body. `ctx.blobs.get` then gives
`null` and the URL 404. The same happens when an object is deleted by hand. It holds for the row of an old key as well: with a grace of a day, a restore to before an import that was
two days ago finds the document as it was, and the object of its old key gone. If the restored body was still `local`, the shard copies its bytes again, but a delete that lands late may take that copy. So with less than 31
days, no restore over the grace back is sure of any body that was deleted or imported again.

Three more things go with it:

- **A restore that is undone.** With a grace of an hour, a body is written, and the shard is restored to a time before that. No row has the body's key any more. The sweep takes objects that are a day old, so 25 h after the write it
  deletes this one. Undoing the restore then finds the document without its body, although nobody ever deleted, replaced or imported it. With 31 days the sweep waits until no undo can reach that far.
- **A longer grace helps only 31 days after it was set.** Until then a restore can go back to a time when the short one held, and what that one let go is not in R2.
- **Point-in-time recovery keeps some bytes 30 days longer.** A body up to 16 KB is in the shard's database until it is collected, so a restore can bring its bytes back for 30 days after that: about 61 days
  after the delete in all. A larger body is in the database only until its copy to R2, soon after it was written. `EMBER_BLOB_GRACE_MS` shortens the first part and not the 30 days. Whoever erases a tenant has to count with that.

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
| **`.e2ee()`, the field in `fields`** | Refused until the second PR of slice 5 (§10.12): the error names `@freecorps/ember-e2ee/files`. In code behind an internal flag |
| **`.e2ee()`, the field in clear** | Allowed |
| **The offline adapter** | Documents and references: allowed. `ctx.blobs` throws `OfflineUnsupported`, as `ctx.storage`. An optimistic mutation that writes content gets a reference marked as pending, without a URL; the pending call holds the content |

Every refusal is at `defineSchema`, so `ember codegen` says it before a deploy, and names the table and the field.

**Changing a field.** On a table with rows, `v.string()` to `v.blob()` and back is refused by the migration (`MigrationRefused`).
The message gives the way: a new optional field, a run of `@freecorps/ember-migrations` that writes it, and the old one
dropped later. Doing it in the migration would rewrite the whole table in a shard's first request. Refused in the same way, on a table with rows:

- **`v.blob()` to `v.any()`,** and to anything else that is no blob. The migration takes everything to `v.any()` as a widening today. The references would
  stay in the documents and count no more.
- **`v.object({ id, size })` to `v.blob()`,** though the stored values look alike: nothing there is a reference.
- **`v.blob()` to `v.optional(v.blob())`** is a widening, as for any kind, and allowed.

What looks for files by shape has to look for blobs as well: `shapeHasFiles`, `collectFiles`, `fileRefsMayDiffer` and the recount.

**The codemod changes nothing.** `v.string()` stays `v.string()`: turning it into a blob changes what each query returns. At
most a review item: a table whose field name and use look like a body (`html`, `body`, `raw`, with no index on it) gets a line
that names this document. It counts as information, not as `manual`.

## 9. Dashboard and `ember dev`

- **Per table:** the number of blobs and their bytes, in R2 and in the shard, beside the SQLite size of the shard. From
  `_files` grouped by `tbl`. That reads every row of `_files`, so it runs only when the page asks (a button), stops after 100,000
  rows and then says "at least". Deleted and replaced bodies that wait for their collection are a number of their own.
- **For the shard:** the bytes waiting for the copy, the age of the oldest one and the last error, in `inspect` and the
  shard's page. Above half of the backlog the shard's `status` says so, and the Health page with it.
- **`ember dev`** prints the same line for each table when it changes, up to a second later, and one when a copy fails. It has a local R2, so the
  copy runs there as in production.
- **The Data Browser** shows a blob as its kind and size, with a button that loads the body as text in a box. It is never
  rendered. Editing the field writes new content.

## 10. In the encrypted fields of an `.e2ee()` table

Slice 5, with an independent review of its design. What needs the second of its two PRs is marked so (§10.12).

### 10.1 In one paragraph

The client seals each body on its own, with a key made for that body, in the sealed-file format we already have
(`EMBERF2`, `@freecorps/ember-e2ee/files`). The sealed bytes travel and are stored as any other blob: the row keeps the
clear reference. The body's key goes in a descriptor **inside** the document's envelope. Who can open the document can open
its bodies; the server never can.

### 10.2 Why each body has a key of its own

With the document's key it would not work: `sealEnvelope` makes a new document key at every write, so a change of the title
would have to download, encrypt and send the body again.

Rejected: a body with an envelope of its own under the scope key. A grant holds the document key only, so a shared
document would not open its body, and nothing would tie the body to its document.

### 10.3 Who encrypts, and where

| Writer | Where the body is sealed |
|---|---|
| A client with the scope's key | In the client plugin, before the mutation is sent |
| A zero-access writer (`encrypt`, path A) | In the Worker's action, which had the plaintext anyway |
| `runClientMigration` (path B) | On the operator's machine |

The Shard never seals and never opens. What the envelope holds as the value of the covered field is the descriptor.

*Document key* is the DEK of an envelope, *sealed body* the bytes that are stored, *reference* the clear `{ id, size }` in the row, where
`size` is that of the sealed body, and *descriptor* the small record that opens one body:

`{ v, key (32 bytes), fid (16 bytes), chunk, size (plaintext), sha256 (of the sealed bytes), text (string or bytes), sealed: { chainGen, scope, epoch, wkm } }`

`key` and `fid` are random for each seal, and neither is used again for other content. `sealed` says under what the body was
sealed. It does not change when only the envelope is sealed again, and `rekey` works from it (§10.8).

**`sealed` is what the writer claims,** and a member could claim an epoch that comes only after their removal. A body is as old as its envelope or older. So
who opens an envelope (the client, the migrations) does not believe a later epoch or generation, nor another scope: it reads such a claim as epoch 0, which no
scope has. `doc.body` then has that, an edit writes it down, and `rekey` seals the body again. The check has to be there, because after an edit under the
claimed epoch the two are equal. In an envelope that the server made (`hpke-*`), the body counts as the server's.

### 10.4 What the server sees

- Which field of which document has a body, the blob's id (and so when it was made), when it is replaced, and **which edits
  left it alone**.
- The sealed size, which gives the **exact** plaintext size: `68 + size + 16 × chunks`. No padding, as with files today.
- The sealed bytes, and so their digest. That is also the `sha256` in the descriptor; it says nothing about the content.
- `fid`, a random id with no meaning, in the body's header and in the envelope (§10.6).
- That two documents hold the same reference, when they do.
- Who fetches which body, and when.

It does not see the content, the key, or whether the content is text. The content type is always `application/octet-stream`.
`ctx.blobs.url` gives a URL to the sealed bytes, `ctx.blobs.get` gives the sealed bytes.

### 10.5 What the AAD binds

- **Each chunk:** `fid`, its index, the number of chunks, the "last" flag, and the hash of the header, which commits to the
  key. Chunks cannot be reordered, dropped, or moved to another body.
- **The descriptor:** the envelope's AAD, unchanged: shard, table, document id, scope, epoch, mode, files.
- **Descriptor to body:** the key, `fid` and `sha256`. The client always reads the whole body and always checks `sha256`.
- **Not bound: the blob's id.** The server makes it after the seal. If the server points the row at another body, the client
  fails with an error and shows nothing.

**Who can forge a body.** It is the same as for any encrypted field, and no more:

| The reader opens with | Who can make a forged body that opens |
|---|---|
| The scope's key, `scope-aes-gcm` | Only somebody with that key. A person with a grant cannot, also with the server's help |
| A grant or a `#k=` link | Anybody else who has this document's key, together with the server: the reader does not check `wk` (`openEnvelopeWithDek`) |
| `hpke-*` (zero-access) | The server alone. `hpke-*` never says who wrote it (e2ee.md §3.2) |

**Rollback.** The server can show an old envelope with its old body, as with any document today. What is particular here: an
honest client that then copies the body or edits the title puts the old descriptor in a **new** envelope, and the old body
becomes the current one for good. An old title has the same effect today.

### 10.6 The checks of the engine

#### 10.6.1 The race: the wrong body beside an envelope

Client A replaces the body. Client B, who read the document before, changes the title and sends an envelope with the **old**
descriptor. With the last write winning, the row would hold A's body and the key of the old one: **unreadable for good**, and
the old body collected later.

The fix is one new optional clear key in the envelope: `bodies: { <field>: <fid> }`. The engine checks, in the transaction:

1. The fields named in `bodies` are exactly the covered blob fields that have a reference after the write.
2. New content is bytes with an `EMBERF2` header, a length that fits it, and the `fid` named.
3. A kept reference has the `fid` named. The engine knows it from the envelope of a document that this transaction **read or
   wrote**. No new column and no read of R2. If two documents give one id two different `fid`s, the write is refused.

**When they run:** only when the write changes `_e2ee` or a covered blob field. A patch of the status passes also on a row that an
import brought in with a wrong name.

**Where they run:** in every `.e2ee()` table, also one without a covered blob field, and in the local engine. There `bodies` may name
nothing. Otherwise a client could store a name that no import takes, and that would make a clear body look sealed. A name counts only
for a covered blob field: of any other field the reference is to a clear body, whatever the envelope says.

**The errors.** `E2eeBodyConflict { table, id, fields }` when 1 or 3 fails for a body that is kept, or that the write does not
name. Everything else is a plain `ValidationError`.

`bodies` is not authenticated, like `gid` and `fv`. The client opens with the descriptor only. A server that lies there can cause a
refusal, which it can do anyway.

The same checks refuse mixing: a clear body's reference beside `_e2ee`, a sealed body's reference in a clear document or a plain
table, and a string as content beside `_e2ee` (plaintext sent by mistake).

#### 10.6.2 Keeping, replacing and removing a body

These rules hold for every write that brings a **new `_e2ee`**, in `patch` and `replace`, on the server and in the optimistic
local engine:

| The covered blob field in the write | What happens |
|---|---|
| Absent, or `undefined` | **The document's current reference stays** |
| `null` | The reference is removed. Refused when the field is not optional or nullable |
| Bytes | A new body |
| A reference (a copy, §10.6.4) | That one, by check 3 |

So `patch(id, rest)`, `patch(id, { title, body: args.body })` and `replace(id, rest)` all keep it. Without the first row the last two
would drop the reference, and every honest edit would be refused.

- **Beside `_e2ee` the row never holds `null`** for such a field: no reference is no column value. For a nullable field, `null` is in
  the envelope.
- **The client removes with an explicit `null`.** A call that just leaves `body` out of a document that has one is
  refused with `E2eeBodyConflict`, whose text names both ways: pass `doc.body` to keep it, or `null` to remove it. It must not mean
  "remove", or code that does not know the field would delete bodies.
- **A write without `_e2ee`** follows today's rules. `replace` with the whole document in clear is a decryption: the sealed reference is
  not taken over.

#### 10.6.3 The client's side of the exception

§2.2.1 of e2ee.md says "no covered field in clear beside `_e2ee`". The one exception is exact:

- Beside `_e2ee`, a covered `v.blob()` field may hold exactly `{ id, size }`, **only if the opened envelope has a descriptor for that
  field**, and only if `size` is the sealed size that the descriptor gives.
- **An error, never a value:** a reference without a descriptor, a descriptor without a reference (it must not look like "no body"),
  any other shape (a string, more keys), and any other covered field in clear.
- **`openShared` does the same check.**
- **The merged value** is `{ id, size, key, fid, chunk, sha256, text, sealed }`, where `size` is the **plaintext** size, as in an
  `E2eeFileRef`.
- **`openBody` refuses a value without a descriptor,** so a forged clear value never reaches the fetch.

In `required` mode the stored document keeps such a field, for the reference.

#### 10.6.4 Copying a body to another document

This works in one mutation when the function reads X. The client seals Y's envelope with X's descriptor (the app passes `x.body`), and
the function writes `{ ...args, body: x.body }`. Both documents then name one body, and no bytes are sent or copied. The condition is
not new: a reference can be written only if this mutation read a document that holds it (`BlobRefUnknown`).

- **Refused:** a reference the mutation has not read, one from another shard, and one from a sealed document into a clear one or the
  other way round. The way there is to open the body and send it again.
- **On a conflict the app reads X again, not Y.** The error names Y, the document that was written, but it is X's body that has
  changed. With `current` taken from Y the app would repeat for ever. The error's text says so.
- **Shared key.** Who can open Y can open that body, also when Y has another scope. The client chose that when it sealed the
  descriptor. `rekey` of X writes a new body for X only: **Y keeps the old body and its old key** until Y is rekeyed as well. The docs
  of `rekey` say so.

#### 10.6.5 Compatibility

The envelope's validator is strict, so a client or runtime from before this slice refuses an envelope with `bodies`. **One
such document makes the whole query fail on an old client,** not only that document. So every client is upgraded before the first
sealed body, and the operator notes say it. Envelopes without bodies keep their bytes.

### 10.7 Writing and reading

- **Write:** `mutation({ args: { body: v.blob() }, e2ee: { table } })`. On the wire: `{ _e2ee, body: <sealed bytes> }`.
- **Edit that keeps the body:** the app passes back the `doc.body` it read. Its descriptor goes in the new envelope and nothing
  else is sent.
- **A document from before the field was a `v.blob()`** has the text (or bytes) itself in its payload. `doc.body` is that text, `openBody` gives it back
  without fetching anything, and an edit that passes it back makes it a body. So a list opens while `reshape-fields` has not run yet, or when an old client writes one more.
- **Read:** `openBody(bytes or URL, doc.body)` gives the string or bytes. The app gets the URL as in the clear case: from a query that
  takes the document's id.
- **Size.** Two limits, and the docs give both:

| Who writes | Largest plaintext |
|---|---|
| A client: one message is 1 MiB and bytes travel as base64 | about 750 KB, as for a clear body (§6) |
| A function or an action on the server | 2,097,052 bytes (the sealed body may have 2 MiB) |

#### 10.7.1 A descriptor never leaves in clear

- **On the wire.** The plugin never sends a descriptor outside an envelope, for any function, `e2ee` or not. It looks for one (`key`
  and `fid` together) at any depth, and the call fails before it is sent. In an `optional` table whose policy allows plaintext, an edit
  of a sealed document must therefore carry the body's content, not `doc.body`.
- **On disk.** The offline store refuses an object with `key` and `fid`, with or without an `id`. The exception for sealed
  calls accepts only bytes with an `EMBERF2` header and the `fid` that the envelope names.
- **The other way round.** A clear document edited under a policy that encrypts has a reference and no descriptor. The plugin
  refuses `doc.body` there, and the app sends the content.

#### 10.7.2 Offline

- **The queue and the local store hold sealed bytes only.**
- **Sealed again after a rotation:** only the envelope. The sealed bytes that were not sent yet are carried over as they are, with
  their descriptor. (Never the opened fields laid over the arguments: that would put the descriptor in the place of the bytes.)
- **Order.** Restored calls that were refused as stale are sealed and sent one after another **for each document**, in the order in which
  they were queued (#782). So a title edit does not pass the new body it depends on. Two edits of which only the first was stale are not
  ordered by this: the second was sent already, and the first, sealed again, puts its older title over it. The operator notes say so.
- **Two edits of one's own:** first a new body, then the title. The second must not conflict with the first. The plugin gives the
  optimistic update a **handle**: `{ pending: <random id>, size, text }`, without a key. When the title edit passes it
  back, its seal waits for that of the first and takes the descriptor from it. If the first is refused, the second is too, and
  both reach the app. After a restart no handle is needed: the envelope of the first call has the descriptor, and the offline store shows
  the document with it.

#### 10.7.3 After a conflict: the app reads again and repeats

Sent again as it is, the call would be refused. **The library never repeats it. The app does**, with the body of the document as it is
now: `update({ id, title, body: current.body })`.

| Where the call was made | What the app gets |
|---|---|
| In this session, online or queued offline | The call's promise rejects with `E2eeBodyConflict`, and the optimistic update is undone. The app still has the text |
| Restored after a restart, with `e2eeRestoredMutations` | The call is **kept as refused** (below), and `onRefused(record, error, opened)` |
| Restored, without that helper | `onRestoredMutationResult` with the error, as for any refused call. Nothing is kept |

**A refused call that is kept:**

- **It is never sent again.** Its record gets a durable mark, `refused`, before the client's own removal goes. `load()` never gives a marked
  record to the client. Parking it like a stale one would not do: a later removal, a restore or a copy can bring its `fid` back, and
  the old title would then be written over newer ones.
- **It stays until the app says so:** `discardRefused(record.mid)`. Until then `onRefused` is called for it once in each session. So
  a crash, a handler that fails, or a fetch that does not answer loses nothing. The handler can run more than once for one record,
  so it tells them apart by `record.mid`.
- **Without `e2eeOfflineStorage`** there is nowhere to put the mark, and nothing is kept. If the mark cannot be written, the app is told of the
  call and it is removed, at the next start at the latest: it is never sent again.
- **An app without `onRefused`** gets the refusal in `onResult`, once: in the session in which the call was refused. The record stays.
- **`opened`** is `{ args, keptBodies }`: the app's arguments in clear, without the kept bodies, and the names of the fields whose body
  was kept. So "kept" and "no body" do not look the same.
- **Who may open it.** Only the user that queued it: the record's identity must match the session's. Until that user unlocks, the record is
  left alone, and `onRefused` is not called. A record without an identity is never opened.
- **In which org.** The store writes the org's id into the record (`e2eeOrg`) when the call is queued. While the same user has another org
  unlocked, the record waits, whatever the names of the scopes: two orgs can both have a `user:<id>` or a mailbox of one name.
- **What cannot be opened** in its own org (the key of its scope is gone, or the chain was reset): `onRefused` comes without `opened`,
  and `error` says why: `E2eeKeyMissing`, or `E2eeDecryptFailed` where a scope of the same name has another key now. The record stays.
  Only the current generation of the chain is tried.
- **A record without an org's id** (queued by a version from before this one, or sealed by the app itself), when neither its generated
  id nor an `org:` scope tells the org: a failure to open it
  says nothing, since the org may be the wrong one. Each org that is unlocked is tried once, and `onRefused` is called when one opens
  it. If none ever does, the record stays on the disk and the app is not told.
- **No time limit.** If its owner never unlocks again, the ciphertext stays on that disk. What `opened` hands over in clear is the
  app's, and `lock()` does not reach it.

One mark, one callback, one call to discard. The code is in `@freecorps/ember-e2ee/blobs`.

**Why the plugin does not repeat by itself:** an envelope holds all covered fields. Suppose the client queued T1 (a title) and then T2 (a new
title and a new body). T1 is refused and T2 is accepted. A T1 repeated by itself would put the old title over the new one.

### 10.8 Sharing and `rekey`

- **A grant or a `#k=` link** holds the document key, which opens the descriptor, which opens the body. One row, whatever the
  body's size, and no change to grants. The function that serves the shared document also gives the URL.
- **An edit does not change the body's key.** This is new compared with a covered string, whose key changes at each edit.

**Who that leaves with a key.** A **member who was removed**, and a person whose grant was revoked, may have kept the key of every body that they could open.
Rotating the epoch does not change those keys, and later edits of the documents do not either.

**What `rekey` does.** It seals each body again under a new key and writes it as a new blob, together with the envelope and under the same
comparison as today (the `kc` and the grants version). `upgrade-pq` and `reseal-scope` do the same.

- **It goes by the body, not only by the envelope.** A document whose envelope is of the current epoch is left alone today. With a body it
  is opened, and a descriptor whose `sealed` is of an older epoch, generation, scope or mode is work to do. Otherwise a title edit after the
  rotation would hide the old body's key, and the job would say `done`.

**What `rekey` does not do.** It protects what is read **from now on**. A body that somebody could open before stays readable to them if they have
or get its **old** sealed bytes:

- from a copy of their own;
- through a URL that was signed before, for as long as it lasts: up to 7 days. The route does not ask whether a document still holds the body;
- from a server that helps them and kept the old bytes;
- after a restore of the shard to before the `rekey`, which also takes the `rekey` back;
- through a copy in another document, which keeps the old body and key until that document is rekeyed as well (§10.6.4).

The old object stays in R2 for the grace (31 days). `rekey` prints the dates of §10.8.2, and **how many old bodies other documents still
hold**. The engine knows that in the same transaction: a replaced body whose count did not reach zero.

#### 10.8.1 Bodies in the migrations

- **Every direction takes the bodies with their document.** `encrypt` seals them, `decrypt` opens them, and `rekey`, `upgrade-pq` and `reseal-scope`
  seal each one again under a new key. `reshape-fields` keeps a body that stays a body, with its key, and seals a covered text that has become one. The body goes as
  content in the same mutation as the envelope. So the three checks of §10.6.1, the comparison and the transaction are those of any other write.
- **A batch is cut to what one mutation writes:** 8 MiB of sealed bodies, on both paths. A page that has more is written in parts, and the cursor stands
  at the last document that was written. One body has at most 2 MiB. A single document with more than 8 MiB in several fields does not fit in any
  mutation: the engine refuses it, and the job stops.
- **Path A** runs in the Worker and reads and writes there.
- **Path B, over the CLI,** sends the batch in one `POST /api/_ember/run`, which has no limit of 1 MiB. Bytes travel as base64, so 8 MiB of bodies are about
  11 MiB of JSON. The runner cuts by the size it sends, 16 MiB at most, and not by the bodies alone. The runner reads the bodies one by one through the action
  `readBody`, which the app exports beside the others.
- **Path B, over `/api/mutation` or a WebSocket** (an app that calls `runClientMigration` itself): a request has 1 MiB. The runner learns it from the
  first refusal and cuts smaller. A document that does not fit alone, with a body of more than about 750 KB, stops the job: the error names the document and the
  command that can do it, `ember e2ee migrate`.
- **R2 is behind.** Bodies wait in the shard until they are copied, and past 1 GiB every write of one is refused, the app's too (`BlobBacklogFull`). A
  migration stops at half of that. The batch writes nothing, is sent again after 250 ms and then up to 30 s (in the Worker: sealed again after 30 s), and
  counts as no pass. The job's `lastError` says what it waits for while it runs.
- **What `readBody` gives** for a clear body has to be a string or bytes as long as the reference says. Anything else stops the job, by name: it would replace the content.
- **A document that is refused in every pass** is named in `lastError`, with the code of the refusal.
- **A batch that fails halfway wrote nothing.** The bodies, the envelopes and the checkpoint are one transaction. The next run goes on at the checkpoint.

**Why there are no pieces.** An earlier version of this section sent a body in pieces of 512 KiB through `writeFile`, with a new action to put
them together. That was for a limit of 1 MiB which the CLI's route does not have.

**Measured** (workerd on macOS, one run of each, a script that is not kept): the Worker and the shard in one isolate, a full batch of 4 bodies of
2 MB or 8 of 1 MB, 10.2 MiB sent.

| | |
|---|---|
| Time of the request | 260 to 430 ms |
| V8 heap and buffers at the highest sample | 45 to 68 MiB, with 9 to 47 MiB before |
| Memory of the process | 20 to 67 MiB more |

A sample is taken only between two tasks, 4 to 6 for each batch, so the real peak may be higher. On Cloudflare the Worker and the shard are two
isolates with a limit of 128 MiB each, which the local runtime does not enforce. Not shown: the peak there.

#### 10.8.2 After `encrypt` or `rekey`: until when the old bodies stay

"Done" means that no document of the table holds an old body, not that the bytes are gone:

| What | Gone after |
|---|---|
| A body over 16 KB: its object in R2 | The grace (31 days, or what `EMBER_BLOB_GRACE_MS` says), at the collector's next passes |
| The same, in point-in-time recovery | 30 days after its copy to R2, which was soon after it was written. With a short grace this is the later of the two |
| A body up to 16 KB: its bytes in the shard | The grace |
| The same, in point-in-time recovery | **30 days more**, since it was in the database until it was collected |
| Clear fields that were in the row | 30 days, as today |
| A URL signed before | When it ends, at most 7 days. After `encrypt` it still serves the **clear** text |

The command says the dates for each shard when its job is done, and `ember e2ee status` asks again:

```
  org:acme  pages encrypt (server)  done      read 1204, written 1204, ...
      1,204 clear bodies are no longer used. They are deleted from 2027-01-26 on, and can come back in a point-in-time restore until 2027-02-25.
      Later if this shard is restored before then.
      A URL signed before now works until it ends, 2027-01-02 at the latest.
      3 more were still in another document when they were replaced: they stay until that one is migrated as well, or deleted.
```

- **The dates come from the job and the shard.** The job has its end and how many bodies it replaced, with those of the runs before it, so a second run that
  found nothing to do still says when they go. The number that is shown is at most what the shard still has. `GET /api/_ember/blobs` has the shard's grace, its last
  restore, when the table's last body lost its last document, and whether one of the old bodies is small enough to be in the database.
  - Deleted from: the grace after the last one was replaced, or after the last restore if that is later.
  - Can come back until: 30 days more when a small one is among them. Otherwise 30 days after the replacement, or the deletion if that is later.
- A restore moves them, so `status` does not repeat stored ones. A day in the text is the one after the moment itself. With `--json` the
  moments are in `oldBodies`.
- If the shard cannot answer, the command says that the dates are not known and why, never "done" alone.
- The shard reads at most 100,000 rows of `_files` for this. When it has more, the job's end counts, and a small body is assumed to be there: the
  dates are then late, not early.

### 10.9 Export and import

- **`ember export` and `import ember`** carry the sealed bytes, the reference and the envelope as they are, with no key. The
  document keeps its id and shard name, which the AAD binds. What is missing is reported as for any blob.
- **Of §10.6.1's three checks, an import runs the first,** on each document alone: the names in `bodies` are exactly the covered
  fields with a reference, and each `fid` is well formed. A document that fails is refused, by id.
- **Not the second:** a document of an import holds references only. The bodies come in calls of their own, which know no document, and a
  large one goes to R2 without being read.
- **Not the third:** there is no document read before. The envelope and the reference come as the pair the source shard had checked. So
  the import trusts its file here, as it does for every envelope, which it cannot open either.
- **If the file is wrong:**
  - A wrong body: an error when the client opens it, and never other content.
  - **Only the name in `bodies` is wrong:** the body opens, but every edit that keeps it would conflict for ever. So the client compares
    `bodies` with the descriptor when it opens the document. If they differ, `doc.body.resend` is `true`, a call with that `doc.body` is refused before
    it is sent, and the content has to be sent again. That write repairs the document.
- **`.ember-backup`** holds decrypted documents, so it has the bodies' content too, in the row, in the place of the field. `addRows(table, rows, { openBody })`
  asks the app for it, and `bodies` in the row says which fields they are. The writer refuses a row, by name:
  - without `openBody`, or when what it gives is not as long as the document says, or not text where text was written;
  - with a body that is not sent yet;
  - with a `v.blob()` inside an array, an object or a record, with its path: a clear one may stand there, and a row has no place for its content. A value `{ id, size }`
    with the id of a `v.file()` that is in the row's `files` is none;
  - that is more than 16 MiB as JSON.

  A clear `v.blob()` goes the same way. On the way back `resealRow` seals each body under a new key and gives the bytes to write beside
  `_e2ee`. It needs the generation of the org's chain, `chainGen`, for `rekey` to know the body later.

### 10.10 What stays refused

At `defineSchema`:
- A covered `v.blob()` that is not a top-level field, or is in a union with other types. Optional and nullable are allowed.
- Any index, blind index or aggregate on it, and `.replicated()`, as for a clear blob.

At run time: everything in §10.6 and §10.7.1, and reading a part of a body or as a stream (use `@freecorps/ember-e2ee/files`).

Never possible: the server reading the text. Search in the client does not find a body's text; an app that wants that keeps a
covered text field with what should be found.

### 10.11 What it adds to the client

- **`/blobs`** is an entry of its own, passed to `e2eeClient({ blobs })`: 19.8 KiB gzip, sealing, opening, the handles of §10.7.2 and the
  refused calls of §10.7.3. An app whose manifest has a covered `v.blob()` and that does not pass it is told so when it makes the client.
- The hook points for it are in `/client` and `/offline`, whose ceilings went from 63 to 63.5 KiB and from 12.5 to 13 KiB (13.5 with #788).
- `/migrations`, which no page loads, went from 72 to 75 KiB for §10.8.1.
- An app without covered blobs pays nothing at run time: the search for descriptors of §10.7.1 runs only with `blobs`.

### 10.12 Two PRs

1. **The field:** engine checks, envelope key, client plugin and `/blobs`, codegen types, sharing, offline, export and import, the
   dashboard's badge.
2. **The migrations and `.ember-backup`** (§10.8.1, §10.8.2).

**Between the two, `defineSchema` refused a covered `v.blob()` without an internal flag,** as it did for `v.blob()` in slices 1 to 3. Otherwise an app that used the
field could not have run `rekey`, `upgrade-pq` or `decrypt` on that table: an org that removes a member in that window could not have reacted.

**A deploy that would lose the key of a sealed body is refused, whatever the flags** (`--allow-e2ee-migration`, `--allow-e2ee-downgrade`): the field removed, given
another type, or taken out of `.e2ee()` while documents have a body there. Its key is only inside the envelopes, so the body could never be opened again. A runtime
from before this rule takes the flag and goes ahead, so the guard counts only an answer from a planner that knows it (`E2EE_PLANNER_VERSION` 2): deploy once without the flag first.

### 10.13 Tests that decide

**First PR, the engine**
- The race of §10.6.1, both orders, on the real engine; with check 3 removed the test must fail. The other two conflicts: the body removed, and
  the first body added.
- Keep, replace and remove, each through `patch` with the field named, `patch` with the rest, and `replace` (§10.6.2). Leaving the field out of a
  document that has a body. A status patch on a row whose `bodies` is wrong.
- A copy into another document with and without reading X, from another shard, between clear and sealed, and with X changed meanwhile: the app
  repeats with X. Two writes in one mutation. One id with two `fid`s.
- A property test: random writes by several clients; every committed encrypted document opens, body included.
- An import: names that do not match are refused. A wrong body is an error on opening. Only `bodies` wrong: it opens, the title edit is
  refused before it is sent, and a write with the content repairs it.
- Export and import into an empty environment, then open.

**First PR, the client**
- A server that edits its own SQLite and R2 (`packages/e2ee/test/workerd/blobs.test.ts`): swaps the body, the id, `bodies`, two fields, two
  documents, and cuts the bytes. It adds a string or a reference where the envelope has no descriptor, and removes a reference where it has one.
  All of it through `openShared` too. Each gives an error, never a value.
- A descriptor passed in a call that goes in clear, to a function that is not `e2ee`, and to the offline store with and without an `id`: refused,
  and the key is not in any message. A clear document edited under a policy that encrypts.
- A forged body for a reader with a grant opens: the documented limit of §10.5, asserted. For a member it does not.
- No plaintext and no key in SQLite, R2, the wire or the offline store.
- A grant opens the body. An old client's validator refuses an envelope with `bodies`.

**First PR, offline**
- A queued title edit whose body was replaced: in this session, and restored after a restart. Refused once and never sent again, also when the old `fid` is
  back at the next start. T1 and T2 of §10.7.3: T2's title stays.
- A handler that throws, one that never settles, and a crash before `discardRefused`: the record is there at the next start.
- Another user of the org unlocks on that device: the record is not opened, handed over or deleted. After an epoch change it opens; after a
  lost scope and a chain reset it stays, without `opened`.
- A new body and then a title edit of the same document: both accepted; the first refused, both reach the app; the same after a restart. New content sealed
  again after a rotation keeps its bytes. Two restored edits of one document arrive in order.

**Second PR**
- Remove a member, rotate, edit the title, `rekey` without `--all-documents`: the body has a new key. The same for `upgrade-pq`.
- After `rekey` the old key does not open the new body; the limits of §10.8 as tests: the old bytes are still served and open with the old key, a copy in Y keeps
  the old key and is counted. A grant that is kept opens the body under its new key.
- `rekey` beside an edit, in both orders.
- Bodies near 2 MiB through `encrypt`, then `rekey`, then `decrypt`, on workerd and over the CLI's route: batches full at 8 MiB, one body alone that is larger than
  what is left, a batch that fails at its checkpoint and is run again. Over `/api/mutation`: the error that names the document and the command.
- `.ember-backup`: into an empty shard and read there; each refusal by name.
- The dates: with the default grace, a shorter one, and a restore after the job.

**Both:** `hot-path.test.ts`, the ceilings, and no cost for a table without covered blobs.

## 11. Measurements

**The issue's first criterion** (local, slice 4): a shard in workerd with SQLite on disk and a local R2 writes 10,000 rows
of 250 KB, in mutations of 10. It reports `databaseSize` before, at its highest and after, the bytes in R2, and the time.

- **Passes when** all bodies are in R2, `_ember_blobs_new` is empty, and the database holds less than 1 KB for each row.
- **Bounded:** 3 minutes, after which it stops and reports what it has. It writes 2.5 GB to a temporary folder and
  deletes it.
- If the writer is faster than the copy, it meets `BlobBacklogFull`, waits 200 ms and sends the same mutation again.

**Measured** (`docs/spikes/local-bench/blob-copy.ts`, macOS, load average 12, one run): it passes.

| 10,000 bodies of 250 KB, one writer | |
|---|---|
| Written and copied | 147 s, 68 bodies a second |
| A mutation of 10 bodies | 125 ms (p50), 434 ms (p99) |
| In R2 | 10,000 objects, 2,500 MB, none waiting |
| `databaseSize` | 0.1 MB before, 5.8 MB after: 576 bytes a row |
| SQLite rows written | 8.8 for each document |

The copy kept up: nothing waited at any look, one after every fifth mutation, and no write was refused. So this run measures the copy and says
nothing about the refusal.

**A writer faster than the copy** (the same script, one run): 1,000 bodies, every put 200 ms slower, and a limit of 100 MB in place of the
1 GiB, so that the run ends in a minute. It passes when writes were refused, writes went on after that, and no object is missing.

- The first refusal came after 2.2 s, with 430 rows written and 99.5 MB waiting.
- The writer sent the refused mutation again until it was taken, 142 refusals in all, and wrote the other 570 rows by 37 s.
- All were copied after 61 s: 1,000 rows, 1,000 objects, none missing.
- The database was 101.2 MB at its highest and 1.0 MB at the end.

Not shown: the refusal at the real limit of 1 GiB.

**Before that, for the design** (one run each): 400 bodies of 250 KB took 1.7 ms each to store for good, and the database went from 95.5 MB back
to 0 after the deletes. 40 bodies with the tables of §4: 2.8 ms each, 10.1 MB, then 33 KB.

**Not shown, for one remote run later:** whether `databaseSize` shrinks on Cloudflare after the deletes, how long a put takes
from an object, and how many bodies a second a shard copies. If the database does not shrink, its free pages are still used
again, so the shard stops growing but does not get smaller.

## 12. Slices

| Slice | What | Independent review |
|---|---|---|
| **1** | `v.blob()` in values, codegen and the validators; the engine's writes, references and refusals; `local` in `_files` and the two tables; the test harness; how an existing shard gets the column and the tables. `defineSchema` refuses the kind without an internal flag, so nobody ships a table whose bodies never leave the shard | **Yes:** §2, who can reach a body |
| **2** | The copy, the collector, `ctx.blobs`, the route, the deploy's check. A kill at every step of the copy and the collection. The memory of the worst batch (§6) | **Yes:** §3 and §5 |
| **3** | Export, import, the import from Convex, the refusal of an older CLI, the sweep, the rebuild, the rule after a restore, with both sequences of §7, a restore that undoes the record of the last one, and an alarm before `restoreFinish`, all against the fake point-in-time recovery. **The flag goes** | **Yes:** it can lose bodies |
| **4** | Dashboard, `ember dev`, the codemod's line, the documentation beside `v.file()`, the measurement of §11 | No |
| **5** | `.e2ee()` (§10), with its own design first. Two PRs: the field, behind an internal flag, then the migrations and `.ember-backup`, with which the flag goes | **Yes** |

The flag stayed until slice 3, since before it an export would have left the bodies out and a chain of restores could have lost one.

## 13. Decisions

Decided on 2026-12-24, as proposed:

1. **31 days instead of 24 h** before a deleted body goes. Without it, moving a body out of the row takes away the restore
   that the row had. It costs one more month of R2 storage for each deleted body.
2. **1 GiB for each shard as the cap** on bytes that wait for the copy. Some 4,300 bodies of 250 KB: an app that writes one a
   second gets through more than an hour without R2.
3. **Lone surrogates are refused** instead of stored changed.
