# Imported documents in compact storage (#216)

> **Status:** decided and implemented on 2026-12-29 (`packages/server/src/fine.ts`, `importer.ts`, `storage.ts`). It ships in the same release as format 4 ([key-format-4.md](key-format-4.md)), under the same storage marker. What the implementation changed in the design is in it.

A document that comes from Convex keeps its `_id`, which does not say where its row is. So `ember import convex` put the tables it fills in classic storage and pinned them there. Each of their documents cost 141 bytes more than a native one (515 against 374, [measured](../spikes/compact-import/README.md)), two index rows were written besides the document, and format 4 could not reach them. These are the largest tables of the largest apps.

## 1. The decision

1. **Imported documents live in compact tables.** Native and imported rows are in one table, in the order of `_creationTime`.
2. **Such a table counts time in 1/4096 ms, not in µs:** `_rowid = _creationTime × 4096`. That is Convex's own step, so documents keep their exact `_creationTime` and their order.
3. **An imported id is found by the partial unique index `<table>__by_id`,** which exists today for converted tables. No side table.
4. **Two documents with the same `_creationTime`:** one of them moves to the next free step, 0.24 µs on, and may push the ones right behind it. The shard remembers the original times, so that `verify` still compares with the source.
5. **The loader sends each shard its documents sorted by time.** This is a condition of the release, not only a matter of speed (§4).

| | Classic (before) | Compact, imported |
|---|---|---|
| Bytes a document, 300-byte body, no app index | 515 | 426 |
| Rows written a document | 3 | 2 |
| Rows read by a `get` | 1 | 1 |
| Rows read a document, by the import | 1 | 7 (a read costs 1/1,000 of a write) |
| Keys of the app's indexes | The full key, with time and id | Format 4: the fields only |

Native documents written after the import cost what they cost in any compact table.

## 2. Why the unit changes

A compact row has one `_rowid` for each step of time, and today a step is 1 µs. Convex gives the documents of one mutation times that are 0.244 µs apart, and exports them in the order of their random ids. In µs, 65% to 86% of the documents of such mutations would have to move, and a third of neighbours would change places. Two things in an app would break:

- **Order.** A list by `_creationTime` would show the messages of one mutation shuffled.
- **Times stored elsewhere.** An app that keeps "read up to `message._creationTime`" in another document would find the message a few µs later than that, and show it as unread.

In 1/4096 ms neither happens. `_creationTime × 4096` is a whole number for every float64 from 2004 to 2039, and the product and its inverse are exact, with no rounding. Where no two transactions start at the same time, the simulation moves no document at all. With 1% of such starts, 1.0% to 1.8% move, by less than 50 µs ([measured](../spikes/compact-import/README.md)).

**Native inserts** keep ids in µs. A new document takes a µs `m`, its row is at `rowidOf(m / 1000)`, and its `_creationTime` is that of the row: `m / 1000`, as today. The id still says where the row is, with one multiplication more.

`m = max(now, last + 1, µs of the top row + 1)`, as today, with one difference: **the top row is the last one at or before `now` + 60 s** (`MAX_ID_SKEW_MS`), and when the place of `m` is taken, the next free µs is used. Without this, one imported document dated 2096 would date every later insert of the shard 2096, in every table, because they share the clock. In classic storage it does not, and it must not start to.

**Range.** An imported `_creationTime` must be at least 0 and more than a minute before 2^41 ms (2039-09-07): the minute is room for documents that a tie moves on. Outside of that the document is refused as invalid, and reported.

- *Before 2004* a float64 can be finer than a step. The time is rounded to the step, for imported and native rows alike, and an imported one counts as moved. Only a test's fake clock gives a native row such a time.
- *From 2039-09-07 on* a rowid would be above 2^53. The values themselves are safe in workerd (measured), but code around them is not: `rowidBound` and the refill of search stop at `MAX_SAFE_INTEGER`, `node:sqlite` refuses to read them, and two µs can fall on one step. **These tables need a release that widens those places before then.** Tables in µs do not have this limit.

### Why not everywhere

New tables that never see an import stay in µs. Changing the unit of an existing table rewrites every row of it, and gains nothing where every id is native.

## 3. How a table says it

By its own `CREATE TABLE` text, as storage does today:

```sql
CHECK ("_rowid" = "_creationTime" * 4096)
```

The check is the marker, and it also refuses a row at a wrong place, whoever writes it. It cost nothing that could be measured. `TableStorage.perMs` is 4096 for such a table and absent for one in µs, read from that text.

**One pair of functions** in `storage.ts` turns a time into a rowid (`rowidOf`) and an id into a rowid, for a given storage. Everything that writes `* 1000` or `idMicros(id)` as a rowid today goes through it: `selectById` and `selectByIds`, `rowidBound` in `query.ts`, the insert, supplied-id and replica-insert paths of `engine.ts`, and the conversions of `migrate.ts`. The scans of format 4 that start at a time (`key = ? AND _rowid > ?`) use it too. The `lint:stored-keys` script refuses a new one outside.

**A deploy keeps the unit.** `planTable` rebuilds an empty table when a field changes its type, and writes a new `CREATE TABLE`. The rebuild takes `perMs` from the table that was there, as the pin of classic tables survives it today.

**The storage marker** `"4"` is written in the same transaction that creates such a table, in `begin()` and in a migration, also when the table has no index of the app and so no column of format 4. Otherwise an older runtime would take it for a table in µs, and its scans by time would come back empty.

**`_legacy`** is 1 for every row whose id does not give exactly its `_rowid`. That is asked of the two values, never of the form of the id: a native id made in a classic table carries random digits in the place of the µs, and 97% of them name another µs than the document's own. Those are the documents that an app wrote after its import from Convex.

**The importer's own statements** (`delete`, `docsById`, the check of floats) find rows by `"_id" IN (…)`. On a compact table that reads the whole table. They go through `selectByIds`.

**Supplied ids** (`insert(table, doc, { id })`): the slot of an id stays what the client's optimistic insert checks, half a µs to each side of its time. The server looks for any row in that range of rowids, in both units, so both give the same answer.

## 4. The import

**`begin()`** prepares each table, in one transaction. The first line that fits applies:

| The table | What happens |
|---|---|
| A `.replicated()` table, in its source too | Classic, as today |
| The app asks for `compactFormat` 2 or 3, or classic tables of the shard still wait for their conversion | Classic, as today: neither may write the marker `"4"` |
| Missing or empty | Created in 1/4096 ms |
| In 1/4096 ms already | Nothing |
| Its columns are not those of the schema, or it holds a document from after 2039 | Classic, as today |
| It has no column left among the 100 of a Durable Object for `_legacy` | Its index keys keep the shard key, if it has one, which frees that column. Else the import is refused, and names the table: classic storage has as many columns |
| Compact in µs, with rows | Rewritten with the new rowids. Today it is rewritten too, into classic |
| Classic, up to 100,000 rows | Converted, and no longer pinned |
| Classic, more rows | Stays classic, and the import goes on as today |

**A rewrite changes rowids, and today's does not** (`toClassic` keeps them). So in the same transaction:

- Local indexes that hold rowids (search) are rebuilt, as `toClassic` does.
- **An aggregate or external index with a backfill under way** (a row in `_ember_indexes`) starts again from the first row, emptied first where it is an aggregate. Its cursor is a rowid of the old table: kept, it would point before every new row, and the index would be called ready with documents missing.
- Due and global indexes are reset, as `importBegin` does today.

`documents()` and `delete()` check that the table is one that `begin()` prepared, by its unit or its pin, and answer `ImportNotBegun` otherwise. Each run of the CLI calls `begin()` for a table before its first batch, whatever an earlier run did.

**A batch**, in its one transaction:

1. Sort the documents by `(_creationTime, _id)`.
2. Find the ones that are there already, by id. They keep their row.
3. For the others, ask which of the wanted rowids are taken, and give a document whose place is taken the next free step after it.
4. Write, with `_legacy` where the id does not give the rowid, and forget the cached top row.

Sending a batch again writes the same rows, so an import that was killed goes on by repeating.

**Moved documents** go into `_import_moved(table, id, time, at)`: the time they came with, and the one they are stored with. An entry counts only for a document that stands at `at`, in any storage, so also after a table went back to classic.

- The hash that `verify` compares uses that time, and the import's report counts these documents. `ctx.db` and `ember export` give the stored time.
- A document sent again is compared with that time, or with the stored one when it has no entry. If it now comes with another time, its row is deleted and written again under the same id, and the entry is replaced or removed.
- The importer's `delete` removes the entry. One that the app's own delete leaves behind says nothing of a new document with that id, which has another time. The next `finish()` of an import into the shard removes it, whatever table that import wrote to.
- A split (#225) copies the entries with the documents.

**Order of the file.** Documents, ids and references are right in any order. Two things are not the same:

| | Sorted by `(_creationTime, _id)` | In the order of the export (ids) |
|---|---|---|
| Order of the documents | Convex's | Convex's, except around ties: a document that arrives late goes behind neighbours of a later time (0.6% of neighbours, with 1% of tied starts) |
| Documents moved, 1% of tied starts | 1.7%; a third of them have a time of their own and were pushed by a tie before them | 1.0% |
| A document, 300 bytes | 6 µs, 426 bytes | 21 µs, 467 bytes: each one touches another page of the table |

So the loader sorts. That is part of the plan step of #223, which splits the file by shard anyway, and both ship in the same release. A delta (`--from-deployment`) sorts what it sends, a page at a time; a document that comes in a later page with the very time of an older one goes behind it. `ember import ember` sends each table in the order of the export, which is that of time unless the table was classic at its source.

**Time 0 has rowid 0.** `ember export` and `verify` ask for rows after 0 on their first page, and would miss it. The first page has no lower bound.

## 5. Tables that are classic today

They go on working and change only by the explicit upgrade command of format 4, never on boot:

- up to 100,000 rows: converted in one transaction, in the order of `(_creationTime, _id)`, by the rules of §4: ties move and are remembered, and a backfill under way starts again. If a document moved, the shard takes a new epoch and closes its sockets, as an import does, and clients read again;
- more: they stay classic, and the command says so. A fresh import into an empty shard gives a compact table. Converting a large one online would need a second copy of the whole table beside the first, and waits for somebody who needs it.

## 6. Compatibility

| | |
|---|---|
| Ids, documents, references | Unchanged. `v.id()` checks the table number, as today |
| Cursors, read sets, subscriptions | Unchanged: they hold the logical key `[fields…, _creationTime, _id]`. When a conversion moves tied documents, subscriptions start over, and a cursor from before it that stood among them may give some of them again |
| Clients and their caches | Unchanged: they store documents, not rowids |
| An older runtime on such a shard | Refused by the storage marker (`"4"`), as for format 4 |
| Convex's `_creationTime` | Exact, except around ties: a tied document, and those right behind it, move by steps of 0.24 µs |
| Splitting (#225) and archival (#222) | The rows of a group are found by its keys as in any table. A split copies documents, and the target must have the same unit: it is created from the source's storage |

## 7. Alternatives

- **A side table from id to rowid** (what the issue proposed). The same bytes as the partial index, one more row read by a `get`, and one more read and written by a delete.
- **A 53-bit hash of the id in an indexed column.** 27 bytes a document less than the partial index. It reads two rows for a `get` instead of one, and the database no longer refuses a second row with the same id. It can replace the index later without touching rows' places.
- **Keep µs and sort the file.** The order is right, but 75% to 99.9% of the documents of large mutations still move, by up to 1.3 ms.
- **Keep µs, and let `_rowid` differ from the time.** Every scan that starts at a time needs `_rowid` and `_creationTime` to agree.
- **Repair the order around ties at `finish()`.** Not needed when the file is sorted.
- **Accept times up to 2109.** Rowids above 2^53 would have to work in every place that §2 names, for documents that no Convex deployment has.

## 8. Implementation and its proofs

After the slices of format 4 for new tables, in one pull request with one independent review:

1. `perMs` in `TableStorage` and the pair of functions. No table uses 4096 yet, and no stored byte changes.
2. `begin()`, the native insert's top row, the batch, `_import_moved`, the hash and pages from the first row, the marker, `preflight` and the export's manifest (`classicTables`).
3. The upgrade of small classic tables.

Tests, on the real engine:

- **Against classic:** the same random documents and operations on a classic and on a compact table give the same results for every scan, page and cursor. The times include ties, tied transactions of different sizes, steps of one float64, 0, the limits of §2, and native inserts between batches, with the file in both orders.
- **The unit:** for random times and ids, rowid → time → rowid is exact, and a native id finds its row in both units, also one made in a classic table.
- **Interrupted:** batches in any order, repeated, cut after any statement: no document lost, none twice, `verify` finds zero differences, and with a sorted file the rows are the same as without the cut.
- **A document from the future:** native inserts in its table and in another one keep the clock's time, also after a restart.
- **Rewrites:** `begin()` and the upgrade with an aggregate and an external backfill half done, with and without a batch after it.
- **Time 0:** export and `verify` see the row.
- **Deploys:** a type change between `begin()` and the first batch, then a CLI run that goes on from its state file. A table without an index of the app, opened by an older runtime, is refused.
- **Cut turns:** `begin()`, a batch with moved documents and the upgrade have their entries in `packages/runtime/test/cut-turns.ts`.
- **Reads:** a batch, a delete and a delta read a number of rows that does not grow with the table.
- **Afterwards:** native inserts, supplied ids, patch, delete, references, `.within()`, `.unique()`, search, due and global indexes on a table that holds both kinds of ids.
- **Size and speed:** `bench:storage` gets a row for imported documents. It must be at least 80 bytes a document below classic. A `get` by an imported id must be no more than 5% slower.
