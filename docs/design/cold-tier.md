# Old rows leave the shard: time partitions or an archive (#215)

> **Status:** decided on 2026-12-28 (§6). #222 implements it in the four steps of §7.7. §7 is how it is built, and where it changes §3 and §4 it says so.

A tenant's shard only grows, and a Durable Object holds 10 GB. Splitting (#225) spreads the rows that are in use. This is about the rows that nobody changes any more: closed orders, paid invoices, last year's events.

## 1. The decision

1. **An archive in R2, declared on the table.** `.retain()` moves old, finished rows out of the shard in whole groups.
2. **No time partitions.** `.partitionBy()` is out of the plan (PLAN §5).
3. **No archive objects** (a second Durable Object per tenant that holds the old rows). Section 6 says what would bring them back.

```ts
orders: defineTable({ orgId: v.string(), status: v.string(), closedAt: v.number() })
  .shard("org", "orgId")
  .index("by_status_closed", ["status", "closedAt"])
  .retain({ hot: "2y", by: "closedAt", where: { status: "closed" } }),
orderLines: /* … */ .within("orders", "orderId"),   // goes with its order
```

## 2. The three ways compared

| | Time partitions | Archive objects | Archive in R2 |
|---|---|---|---|
| What it is | One Durable Object per tenant and period, written directly | Old rows moved to another Durable Object | Old rows moved to files in R2 |
| Ceiling | 10 GB per period | 10 GB per archive object | None |
| Storage price per GB and month | $0.20 | $0.20 | $0.015 |
| Bytes per document (§5) | 3,692 today, 1,134 expected in format 4 | The same | 163, compressed |
| A mutation over an open order and an old one | Impossible: two objects | Impossible once moved | Impossible once moved |
| A list over both sides, in a query | Impossible: queries do no I/O (D6) | The same | The same |
| Old rows by any index | Yes, in their object | Yes, in their object | By `by` order. Anything else reads files |
| A row whose period changes | Has to move between objects | Stays until it is finished | Stays until it is finished |
| Needs a mover | Yes, for that case and for existing tables | Yes | Yes |
| Work with #225 | A second rule for where a row lives | None | None |

- **Partitions put the difficulty on rows in use.** An order opened in December and paid in January is in one period or the other, and every mutation has to know which. #225 already divides the rows in use, and never separates a group.
- **The archive only touches rows that can no longer change.** That is why no transaction across objects is needed.
- **R2 against a second object:** the mover, the paging and the rules are the same. An object adds indexes over old rows. It costs 13 times more per GB, takes 22 times more bytes per document today (7 times in format 4), and has the same 10 GB ceiling.

## 3. What an app sees

| | |
|---|---|
| Queries and mutations | See the rows in the shard only. An archived row leaves a subscribed list as a deleted one would |
| `usePaginatedQuery` | Goes on into the archive after the last row in the shard. Those pages are not reactive. They cannot change either, except by a restore |
| Actions | `ctx.runQuery(ref, args, { cold: true })` reads both sides |
| `ctx.db.get(id)` of an archived row | Throws `ArchivedDocument`, not `null`: a `null` would say it was deleted |
| A `v.id()` field that points at an archived row | Keeps its value. Reading it throws as above |
| A write to a row that is old enough to go | `RetainedRowImmutable`, from the moment it is old enough and not from when the mover gets to it. Otherwise the same write would pass or fail by the mover's timing |
| Triggers | Do not run: nothing was deleted |
| Files of an archived row | Stay. The archive holds their references |
| `.e2ee()` rows | Are copied as stored. The archive cannot read them |

**Groups.** `.retain()` goes on the top table of a group (`.within()`, [#224](https://github.com/freecorps/ember/issues/224)). The rows below follow it and cannot declare their own. A new child of an order that is old enough to go is refused.

**Search** covers the rows in the shard only.

**Aggregates are the trap.** Moving rows out would lower a total without anyone having changed the data. So a table with an aggregate index is refused with `.retain()`, unless it says `aggregates: "hot"`: the total is of the rows in the shard. An app that needs the total of all time keeps it in a row of its own, by a trigger.

## 4. How a row moves

A due index (#247) on `by` wakes the mover, so a shard without old rows pays nothing.

1. **Claim.** One transaction writes the segment as `pending`: its range of groups, the row count and their `DocSetHash`.
2. **Write** the file (its name: §7.3), if it is not there yet.
3. **Verify.** Read it back and compare the hash.
4. **Delete** in turns of whole groups. Each turn moves the segment's mark in the same transaction, and a reader of the archive reads up to that mark. So a row is on one side at any moment, never on both or neither.

- **A crash** at any step starts again from the segment's state, as `@freecorps/ember-audit` does. A file without rows deleted is harmless.
- **`get` of an archived id** needs to know that the row was there. The segment keeps 8 bytes of a hash of each id in the shard: 8 MB for a million rows.
- **Restore:** `ember cold restore --table --range` brings groups back with their ids and creation times, parents first. They can be written to for `--for 7d`, and then go again.
- **Point in time recovery** may bring back a shard from before a move. Its rows are there again and the file is of no use. So a file that a segment no longer names is deleted only after 30 days, the longest a shard can go back.
- **Erasing a tenant** deletes its files. Erasing one archived row writes its file again without it. `ember export` includes the archive.

## 5. Measured

The table of `bench:storage` (one wide row, 14 indexes), 50,000 rows, `docs/spikes/cold-tier/segments.ts`:

| | |
|---|---:|
| Bytes per document in the shard, today | 3,692 |
| The same in format 4 with `.shard()` (#1019, a spike) | 1,134 |
| In the file: NDJSON / gzip | 534 / 163 |
| A file of 2,000 rows | 326 KB |
| Writing it / reading it | 9.4 ms / 3.5 ms |
| Deleting 100 / 250 / 500 rows in a mutation | 1.8 / 4.3 / 8.4 ms |

- **2,000 rows a file and 250 a turn** is the starting point. It is far from the 50 ms that #222 allows for a turn. These are times of one machine; §7.8 has the turns in workerd.
- The documents are synthetic, so real ones may compress less.
- **It is not about the bill.** A deleted row is one row written ($1 per million). A million documents free 3.7 GB, which is $0.74 a month today and $0.23 in format 4. What it buys is the ceiling.
- Prices: [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), [R2](https://developers.cloudflare.com/r2/pricing/), read on 2026-12-28.

## 6. Decisions

Heitor left these to the manager of #251 on 2026-12-28. The recommendations stand.

| | Chosen | The other way |
|---|---|---|
| **A. The surface** | `.retain()` to R2 only | Partitions or archive objects. Worth another look if an app has to query old rows by many indexes, often |
| **B. What says that a row is finished** | `where: { status: "closed" }`: literal values, as in `.due()`. It is in the manifest, and an index finds the rows | `when: (doc) => boolean`, as #222 proposes. It says more, but finding the rows means running it on each one, and a changed function changes which rows are frozen without the schema showing it |
| **C. `get` of an archived id** | Throws `ArchivedDocument`, for 8 bytes a row | Answers `null`, for nothing |
| **D. Aggregates** | Refused unless `aggregates: "hot"` | Kept over all time: their entries would stay in the shard for ever |

**E. The file format: gzip NDJSON**, compared with Parquet and Iceberg by #222 ([formats.mjs](../spikes/cold-tier/README.md)). The same 2,000 documents, one machine, medians:

| | NDJSON, gzip | Parquet, snappy | Parquet, gzip | Iceberg |
|---|---:|---:|---:|---:|
| Bytes a document | 165 | 202 | 127 | as its Parquet files, and 6 to 9 more of metadata |
| Writing 2,000 / reading them, ms | 9.2 / 3.2 | 9.6 / 3.3 | 13.3 / 3.5 | 13 to 28 for a commit and a read of it |
| Objects written for a file of rows | 1 | 1 for each table of the group | the same | 5 |
| Reads of R2 for a page of 50 rows, of 1 file / of 20 | 1 / 1, by the shard's list | the same | the same | 5 / 24, by its own metadata |
| Code in the Worker, minified and gzip | 0 | 37 KB | 37 KB | 146 KB |

- **Parquet with gzip is 23% smaller**, at 45% more time to write. In R2 that is $0.0006 a month for a million documents. It is made to read a few columns of many rows, and a page needs every column of a few.
- **A Parquet file has one schema.** A group has several tables, so it would be several files, and what makes a move safe is that one file has whole groups in order. What a column cannot say would be JSON inside it: a field that may be absent or null, `v.any()`, unions, int64 beside numbers.
- **Iceberg adds a second truth.** The shard's own list (`_ember_cold`) already says which files count and up to which line, in the transaction that takes the rows out. A catalog would have to be kept the same without one. Without that list a page reads one more object for each commit (icebird 0.10.9 reads every manifest).
- **SQL over many shards is not what this is for**, and was not measured. An export (§7.6) has the old rows, from which a job can make Parquet or an Iceberg table for such a tool.
- **Not measured:** the reads of NDJSON and Parquet follow from the shard's list, which names the one file of a page; only those of Iceberg were counted. Its catalog was icebird's own, on a store in memory, and not Basin Catalog, whose service would add its requests to each commit.

## 7. How it is built (#222)

### 7.1 What changed from §3 and §4

| | Decided before | Now | Why |
|---|---|---|---|
| `ctx.db.get(id)` of an archived row, in a query | Throws `ArchivedDocument` | Answers the document. In a mutation it still throws | The page of an old order has to work without a second path in the app. §7.4 says how a synchronous query can |
| Children of an archived row, read by the field of `.within()` | Not said | Answered in a query | An order without its lines would be a wrong answer, not a missing one |
| `usePaginatedQuery` | Goes on over a second endpoint of the client | The same subscription goes on. No client changes | Old clients, HTTP and server rendering read the archive too |
| What wakes the mover | A due binding, with a lease for each row | The first key of the same index range (`dueKeys`), and one record for each segment | A lease writes a row for each archived row, and a batch of a binding is no contiguous range |
| Rows that are old and still in the shard | Refuse every write | Refuse every write but those of `writeRetained(ctx, …)`, which the migrations component and the E2EE data migrations use | A new required field needs every row, and `MigrationRefused` asks for that data migration. Erasing a tenant is one too |
| A segment's ids | 8 bytes each in the segment | A row of `_ember_cold_ids` each | `get` finds one with one read, whatever the number of segments. It costs about 14 bytes and one row written for each document |

### 7.2 The declaration

`.retain({ hot, by, where?, aggregates? })`. `hot` is a time: `"30d"`, `"12h"`, `"2y"` (365 days a year) or milliseconds. The manifest has `retain: { hot, by, where?, index }`, where `index` is a db index whose fields begin with those of `where`, and then `by`. `by` may be `_creationTime`.

Refused by `defineSchema`, each with its own message:

- no such index; `by` that is not a number, may be missing without an index over it, or is encrypted; a value of `where` that its field cannot have;
- a table `.within()` another (the declaration goes on the top table), and `.replicated()`, replica and projection tables;
- an aggregate index in the group, without `aggregates: "hot"`;
- a projection over the group, without `aggregates: "hot"` (by `composeApp`);
- `v.blob()` or a `{ global: true }` index in the group, and a component's table: **not yet** ([#1066](https://github.com/freecorps/ember/issues/1066)).

A row is **old enough** when it has the values of `where` and `by + hot <= now`. A row whose top row is old enough is too. A stored row that is old enough refuses `patch`, `replace` and `delete` with `RetainedRowImmutable`, and an insert below it. Inserting a top row that is old enough already is allowed: it goes with the next move. The importer is not refused, as it is not by `.within()`.

`writeRetained(ctx, () => …)` lets writes through while the row is still in the shard. After that nobody writes it but the operators' commands (§7.6): `patch`, `replace`, `delete` and an insert below it are `RetainedRowImmutable`, an insert with its id is `DocumentExists`, and `get` in a mutation is `ArchivedDocument`. All of them ask `_ember_cold_ids`.

Two kinds of rows never leave: those whose parent is gone, and those of a table that was put `.within()` this one after their parent left. The second kind is refused as the rows of an archived group are, but it is in the shard, so `writeRetained` changes and deletes it. Nothing is inserted below an archived parent, whoever asks.

### 7.3 What the shard keeps

| Table | A row for each | Holds |
|---|---|---|
| `_ember_cold` | file | Its table, `by` and `where` as they were, its key, its state, the shape that its documents had, the first and last value of `by`, its number of rows, `upto`, the `DocSetHash` of the rows up to there, `back` (how many of those are in the shard again, §7.6), since when it has that state, and, inside a move or a restore, which rows are leaving or coming |
| `_ember_cold_ids` | archived document | 53 bits of a hash of its id, and its file. **A line of a file counts only if there is a row with its hash and that file** |
| `_ember_cold_held` | group that has to stay | Until when, and why. `restored`: it may be written until then. `size`: it is too large to leave in one transaction. It is as frozen as before, and is measured again after 30 days |
| `_ember_cold_times` | file | The values of `by` in it, 8 bytes each. For a page to know where the file has rows |
| `_ember_cold_shapes` | shape of a group's documents | The document shape of each of its tables as it is stored, and its `.within()`, once for all the files that have it |
| `_ember_cold_refs` | stored file that archived documents name, archive file and move | How often. A recount of files adds it. A restore has rows of its own, below zero |

A file is `c/<b64url(shard)>/<table>/<uuid>.ndjson.gz`: a line for each document, group after group, as `encodeJson` writes it. Up to 2,000 documents or 8 million characters, and a group is never divided. One of more than 2,000 documents or 4 million characters stays in the shard, and `ember cold status` counts it. Files are read by what `_ember_cold` says of them and not by the schema, so a table that loses its `.retain()`, or gets another `by`, keeps its archive.

### 7.4 Reading

A query stays synchronous (D6). It reads files from memory. When a file it needs is not there, the run ends with `ColdMiss`, the shard fetches the file, and the query **runs again** from the start. A query has no effects, so nobody can tell.

- **What needs a file:** `get` of an archived id; a read by the field of `.within()` whose value is an archived id; and `paginate` over an index that has `by` right after its `eq` fields, or as the last of them, where the range that the page covers meets the file's (not `paginate` of `mergeStreams`). A read by the field of `.within()` may be part of `mergeStreams`. The rows are merged with the shard's by index key, so order, filters, cursors and read sets are those of any page.
- **What does not:** `collect`, `take`, `first`, `unique`, search, aggregates, and pages in another order. They see the shard's rows, as §3 says. Neither does anything in a mutation.
- **Newest first costs nothing more** until the page reaches the archive: the ranges are compared in memory.
- **A bound:** a run opens at most 8 files, and 16 MB of them, but always one. (Sizes here are of the text in memory, where a character counts as two bytes unless the whole file is ASCII.) Their sizes are in `_ember_cold`, so it is known before the first fetch. A page that would need more ends early, with a cursor, as at `maximumRowsRead`. It may be empty: over `[customer, closedAt]` the files of that time have the orders of everybody, and those of this customer may be in none of them. Any other read is `ArchiveTooWide`.
- **Files whose times overlap.** An order that was closed late, by when it was made, makes the file of that move reach over years. So a page does not go by the first and last value of `by` alone: the shard has each value that a file holds (`_ember_cold_times`), and a file is opened only where it has a row. A list gets on however they overlap. Its pages get shorter where each row is in another file, so `by` is best the time at which a row was finished.
- **One value of `by` in many files.** Invoices by the day they were due, each paid late, are in a file for each of those payments, and a page that starts at that day needs all of them to know which row is next. So the files that have rows where a page starts do not count to the 8: there may be 64 of them, and the 16 MB hold. Most are small. A day with more than that ends the list there, with `ArchiveTooWide`. A `by` with the time of day in it does not get there.
- **The files of a page** are asked for 1, 1, 2 and 4 at a time, so that a short page reads one and a long one does not take eight turns.
- **A run always gets further:** its files are held, outside the cache, until the query is over, so a fetch never pushes out what the next run needs. Each run needs one more than the run before, or is the last. A query that waits for files first sets aside all that a run may hold, 16 MB, of the 32 MB that a shard has for this. So two of them fetch at a time, the others wait in line, and none waits for room while it holds some.
- **`ColdMiss` cannot be caught.** The run is marked as failed when it is thrown, and its answer is thrown away whatever the function does with the error (as `syncValue` does).
- **A mutation never gets less than there is without being told.** `get` of an archived id throws `ArchivedDocument`, and so does a read by the field of `.within()` whose value is an archived id. A mutation that adds up the lines of an archived order would otherwise store a wrong total.
- **A subscriber** gets its answer when the file is there, and no write waits for that. It stays subscribed as any other, and a move changes nothing for it: the same rows come from the other side. While R2 fails it is told so once, and it is tried again for some minutes. One that waits when its connection drops gets the whole value when it comes back, and never `unchanged`: it took what it had for as new as the patches of its other queries. The shard keeps no list of who waited, so in one that has an archive no query is `unchanged` for a client whose version is from before the shard started, or before the last wait ended, and none while somebody waits.
- **`readShardRows(ctx, () => …)`** in a query sees what a mutation sees, and needs no file. It is for what reads rows in order to write them: the data migrations of E2EE read their pages so.
- **Nothing reads both sides of a whole table yet.** An action that asks for `{ cold: true }`, for `collect` and the others within a bound of 64 files, is a follow-up ([#1066](https://github.com/freecorps/ember/issues/1066)).
- **The cache** is of 16 MB in the shard, so that the archive never takes more than 48 of its 128. Behind it is the data centre's cache, where the platform has one (not on workers.dev), so another page of the same file reads nothing from R2.
- **The schema of then.** An archived document is given as it was stored. A change that archived rows may not fit, such as a new required field or a narrower type, is `MigrationRefused` while the table has an archive: the types would promise what a query does not give. A field of the document may go, though archived documents still have it (one inside an object is a narrower type, as it is for the rows in the shard). The new schema is compared with the shape of every file (`_ember_cold_shapes`), and not with the schema before: a field may have gone and come back as something else, and so may a table. Another `.within()` of a table that has archived rows, or none, is refused too: its rows are found by that field. Rewriting the files of an archive for a schema is a follow-up.
- **Encrypted rows** (`.e2ee()`) are archived as they are stored. A migration that encrypts a table, or seals it under a new key, does not reach the archive, and passes over what leaves while it runs: what left in clear stays in clear in R2, and what left under an old key needs that key. `mode: "required"` is refused while there may be such documents. So is every change of `.e2ee()` that rows in the shard refuse (e2ee.md §7.1), whether or not a document in the archive is encrypted, which nobody looks up. (Not a sealed field that the schema has no more, as with one in clear.) `--allow-e2ee-downgrade` works as it does there, and what the operator allowed once is not refused again. `--allow-e2ee-migration` does not, since the migration after it would not reach the archive: `restore` first. Turn encryption on before `.retain()`, or `restore` first.

### 7.5 Moving

One file at a time for each shard. Every step is safe to be cut, and to be done twice.

1. **Read** the groups in the order of `by`, 250 rows or 500,000 characters at a time, with other work between. A row of more than 20,000 bytes is read by itself, and a group that is too large is given up before it is all read, so a shard of large documents does not run out of memory here. Groups in `_ember_cold_held` are passed over.
2. **Claim:** a row of `_ember_cold`, `writing`, with the file's name. The name is random, so no two attempts share a file.
3. **Write** the file, and read it back. It must have the same bytes.
4. **Delete** 250 rows or 500,000 characters at a time, whole groups. The transaction reads each group again and compares it with its lines. In the same transaction: their ids come, `upto` moves, the rows go, and subscribers and indexes hear of it as of any commit. Triggers do not run, and references to files stay. The writes come in that order, after a note of which rows are leaving: when an operator accepts what a transaction left that was saved halfway ([partial-writes.md](partial-writes.md) §5), the rows go if `upto` says that they have left, and otherwise their ids and references do. So no document is lost, or there twice (`finishMove`).
5. **A group that is not as its lines say** (an operator, a restore, `writeRetained`, a longer `hot` since) ends the file there. What was moved stays moved. So does a group with an id whose hash the file has already (1 in 10^10 files): it goes to the next one, so that a group can be restored without another of its file.

**When it runs.** Not at the ms at which a row is old: that would make a file for each row. It wakes when the oldest row that is not held is `linger` older than it has to be (a tenth of `hot`, at most 30 days), and then moves everything that is old. A held group counts from the end of its hold.

**When it waits:** for an import; while the shard is not in the catalog; while the index it finds the rows by, or that of a `.within()` in the group, is being built, since it would leave rows behind; while an export or `ember import verify` reads the shard, also in the middle of a file; and with a growing pause after a failure. An import holds it until one day after its end, since `ember import verify` reads the rows of the shard, or for 7 days after its last call when nobody ends it. What it waits for, and why it last failed, is `oldRows` in the shard's status.

**What it costs** (rows of 0.5 KB, two indexes each and the creation index, SQLite in memory on a laptop): the transaction that takes 250 rows out runs for 2 to 5 ms, and that of one group of 2,000 rows, the largest there is, for 13 ms at most. Reading 250 rows takes 1 to 6 ms. The bytes of a real disk are not in these numbers. Its changes are often over the change log's 128 KiB for one commit, so a client that was away during a move gets whole answers when it comes back, and not only what changed.

**After a crash:** a file that was `writing` is given up, and one that was `moving` is read again and goes on from `upto`.

**Files that nothing names** are deleted 30 days after the last thing that named them went, not after they were written: a recovery to a day before that has to find them. After a recovery to a point in time, the shard knows nothing of the files made since. So 30 days after it, when no undo of it can name them either, the mover lists `c/<b64url(shard)>/` once and deletes what has no name in the shard. It does the same 30 days after an operator accepted a half-saved transaction, which may have been the one that gives a file its new name. A deletion that fails is tried again later, and no row waits for it. (Not in a shard that has neither `.retain()` nor an archive any more: `ember files orphans` does not look there.)

**Lines that count no more** do not stay in a file: of groups that came back, or that were still in the shard when the file ended early. Such a row may be deleted in the shard later, and nobody would look for it in R2. An hour after the last change of a file the mover writes it again without them, under a new name. In one transaction the file's row gets that name, and the one of before goes with a row that is `gone`. No document that stays has anything written for it. The file is compared with its hash before that, so one that R2 did not keep is not made to look whole. Such a file is left alone for a day and holds back no other. The shard's status says which one it is, after a start once it was looked at again; `ember cold verify` says it at any time. If its rows were still leaving, the others leave by the next file.

### 7.6 Operators

- **`ember cold status <kind:key> | --kind k | --all`** ✅: files, documents and bytes by table, their first and last `by`, the groups that are held, the files that wait to be deleted, when rows leave next, and why they do not.
- **`ember cold verify`** (the same shards) ✅ reads every file from R2, 16 of them or 16 MB a request. The first `upto` lines have to give the file's `DocSetHash`. Then the shard's side: as many documents have to count as the file has less `back`, and none of them may be a row of the shard too. A file that was written again meanwhile is read again under its new name.
- **`ember cold restore <kind:key> --id | --table --from --to [--for 7d]`** ✅ puts groups back, those of one file a request, 250 rows or a group at a time. In one transaction the rows come, their ids go from `_ember_cold_ids`, `back` counts them, and their groups are held. So their lines in the old file count no more, and when they leave again they do not come twice. No file is written again. One that nothing counts in any more is let go.
  - **As they were:** each row has its `_id`, its `_creationTime` and its place, and is in every index. No trigger runs, and references to files stay. A table that was stored anew meanwhile may have given a place to another row: then the document gets the next free one, and a time that is some µs later. The answer says how many. A table that is stored anew with all its rows in the archive keeps the column and the index of ids that do not say their place (`_legacy`), without which such a row could not come back. A row that does not hold the shard key which the index keys leave out by now (`.shard()` names another field since) is refused with `WrongShard`, and stays where it is. It stops a restore by `--from` and `--to` there: name the others by `--id`, or a range without it.
  - **Until `--for` is over** the group may be written as any other row: this is how an old row is corrected. Then it leaves again, as it is by then.
  - **A row that is old and has not left yet** is as frozen as one that has. `--id` with it, or with one that came back already (also while it is open again for a correction), holds its group for as long as is said now. A range does not: it is of the files.
  - **With the mover:** a restore goes first. The mover stops at its next step and goes on after it.
  - **A cut in the middle** of the transaction, accepted by an operator, undoes it: the rows go, and the lines count again (`undoReturn`).
- **`ember cold erase <kind:key> --id | --table --from --to | --all`** ✅ deletes groups for good, those of one file a request. The file is written again without them, as above, and the same transaction removes their ids, lowers the references to stored files, and tells the subscribers who had read them. A cut in the middle of it, accepted by an operator, undoes it.
  - **Whole groups only.** `--id` of a row below the top is refused, and names the top one.
  - **The object of before stays for 30 days**, and there is no way to delete it at once (this note had a `--now`). Every other delete in Ember is like that: a restore to a point in time brings back any row of the last 30 days, and the platform has no way to forget one. An erased row is no worse off.
  - **No trigger runs**, and the aggregates lost the rows when they left. Rows that are still in the shard are not touched, old ones included.
  - **A file that R2 has lost or changed** does not stop the command: it goes on with the others, names that one, and exits 1. With `--all` the shard lets go of it whole. It forgets the ids of its documents and the stored files that they named, and every subscriber starts over, since nobody can say which documents those were. An error of R2 that says nothing of the file fails the command.
  - **To erase a tenant:** delete the rows of its shard with a function of the app (`writeRetained` for the old ones), and then `ember cold erase <kind:key> --all`. In that order, since a row may leave in between.
- **`ember export`** includes the archive. ✅, as lines of each table after those of the shard, so `ember import ember` takes it as any other. No row leaves while the shard is read, so none is missed or given twice; a file that is open stays open.
  - **What holds the mover** is each page of the export, for 10 to 15 minutes: one that died holds nothing for longer. Each page also says what the archive was at the page before (`cold.mark`: the files and how many of their lines count). If it is not that any more, because of an `ember cold restore` or `erase`, or a pause of more than 10 minutes in which rows left, the page is refused (`ArchiveChanged`) and so the export fails: a ZIP cannot take back what it has. Run it again.
  - **A field that the schema has no more** may still be in archived documents (§7.4). The export leaves it out and says of how many, as it does with a table that was dropped: an import into this schema would refuse the document. Put back as `v.optional(...)`, it is exported.
  - **A file that R2 has lost** does not stop it. The export has the rest, says so, and exits 1 (`--allow-missing`).
  - **An older CLI**, which would leave the old rows out without a word, is refused (`ArchiveNotUnderstood`).
  - The old rows of the shard are on the disk of whoever exports for as long as that shard takes, unpacked. An import puts all of them in the shard, from where they leave again: a shard and its archive that are over 10 GB together do not come back that way (#1066).
- **`ember import verify`** ✅ adds the `DocSetHash` of the documents in R2 to that of the shard's rows, in the same way, and asks a shard again from its start when its archive changed.
- **An import** into any table of a group that has an archive is refused: a document could be on both sides, and a line would have an archived order above it.

### 7.7 Steps

1. The declaration and the rule for writes. ✅
2. The mover, with a crash at every step, and `get` of an archived id in a mutation. ✅
3. Reading, and the marker of the runtime without which `ember deploy` refuses `.retain()`. ✅
4. Operators:
   - `status`, `verify` and `restore`. ✅
   - `erase`, the sweep of files that a recovery left without a name, and erasing a tenant. ✅
   - `export`, and `ember import verify` of a shard with an archive. ✅
   - The comparison of formats (§6, E) and the case of 1 million rows (§7.8). ✅

### 7.8 One million rows

`bench/megatenant/cold-run.ts`: 200,000 orders with four lines each, closed evenly over two years, `hot: "30d"`, on Miniflare. AMD Ryzen 7 9800X3D in WSL, one run with SQLite and R2 [in memory](../../bench/megatenant/evidence/cold.md) and one with them [on its disk](../../bench/megatenant/evidence/cold-disk.md).

| What #222 asks for | Measured |
|---|---|
| The shard is smaller by the share that left | **Not to the letter:** 95.9% of the rows left, and the file went from 283.4 to 51.5 MB, 81.8% less. The two tables and their indexes are 12.8 MB of it, 4.5% of what the file was; the rest is below |
| No turn of the mover over 50 ms | None in these two runs: at most 31 ms in memory and 42 on the disk, of 11,986. **Earlier runs on the disk may have had one each** (below) |
| The same rows in the same order | 200,000 orders, the same hash before and after, through `paginate` and through the client's `watchPaginatedQuery`, which `usePaginatedQuery` is made of |
| `DocSetHash` of shard and archive | As before the move, in both tables |
| A page read again reads no R2 | 2 reads the first time, 0 after it, and 0 after a restart (the data center's cache) |

- **What stays in the shard for the old rows:** 17 bytes each in `_ember_cold_ids` (16.6 MB), and 2 for the times of the files. They are what lets a read know what is in R2 without asking it. Beside them the file has 20 MB of the change log, which has the last 256 commits, of 128 KiB at most: a move fills it, and it does not grow with the archive. A shard of a few thousand rows can therefore be larger after its first move.
- **How long a turn is:** a timer starts a turn, and the mover waits for one after each piece of work. So the time from one to the next holds each of its turns whole, and what else ran or was waited for: it is never shorter than the turn. The bench stops unless it saw every piece of work that the rows need, 3,836 commits among them, and unless a turn made to be long is seen as such. From the commit that wakes the mover to its first timer it was 23 ms, and 41 on the disk. Not covered is what comes after its last timer: it notes that the last file has no more to give, and finds no other row.
- **On the disk one may be over 50 ms:** three earlier runs there, whose output was not kept, had one such time each, of 87, 73 (rows taken out) and 67 ms (a file written to R2 and compared, or rows hashed). None of the three runs in memory had one over 35. It came with different work and once in 12,000, so a pause of the disk is the likely cause and not the size of a slice, but nothing shows it directly.
- **What an app sees meanwhile:** a query of one row takes 19 ms at the median and 49 at p99.9, at most 70, instead of 1.6 and 7. It waits for the turns before it. On the disk, which confirms each turn before an answer leaves, 29 ms at the median, 65 at p99.9 and at most 81. The move takes 59 s, and 88 with the disk.
- **The pages of an archive are slower:** 500 orders take 19 ms instead of 4 at the median.
- **Not measured:** Cloudflare, and a shard with subscribers. Each commit of the mover runs the queries that it affects again in the same turn, which makes it longer.
