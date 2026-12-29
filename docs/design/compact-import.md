# Imported documents in compact storage (#216)

> **Status:** decided on 2026-12-29. Not implemented yet: it ships in the same release as format 4 ([key-format-4.md](key-format-4.md)), under the same storage marker.

A document that comes from Convex keeps its `_id`, which does not say where its row is. So `ember import convex` puts the tables it fills in classic storage and pins them there. Each of their documents costs 141 bytes more than a native one (515 against 374, [measured](../spikes/compact-import/README.md)), two index rows are written besides the document, and format 4 cannot reach them. These are the largest tables of the largest apps.

## 1. The decision

1. **Imported documents live in compact tables.** Native and imported rows are in one table, in the order of `_creationTime`.
2. **Such a table counts time in 1/4096 ms, not in µs:** `_rowid = _creationTime × 4096`. That is Convex's own step, so documents keep their exact `_creationTime` and their order.
3. **An imported id is found by the partial unique index `<table>__by_id`,** which exists today for converted tables. No side table.
4. **Two documents with the same `_creationTime`:** the later one moves to the next free step, 0.24 µs on. The shard remembers its original time, so that `verify` still compares with the source.

| | Classic (today) | Compact, imported |
|---|---|---|
| Bytes a document, 300-byte body, no app index | 515 | 426 |
| Rows written a document | 3 | 2 |
| Rows read by a `get` | 1 | 1 |
| Keys of the app's indexes | The full key, with time and id | Format 4: the fields only |

Native documents written after the import cost what they cost in any compact table.

## 2. Why the unit changes

A compact row has one `_rowid` for each step of time, and today a step is 1 µs. Convex gives the documents of one mutation times that are 0.244 µs apart, and exports them in the order of their random ids. In µs, 65% to 86% of the documents of such mutations would have to move, and a third of neighbours would change places. Two things in an app would break:

- **Order.** A list by `_creationTime` would show the messages of one mutation shuffled.
- **Times stored elsewhere.** An app that keeps "read up to `message._creationTime`" in another document would find the message a few µs later than that, and show it as unread.

In 1/4096 ms neither happens. `_creationTime × 4096` is a whole number for every float64 from 2004 to 2039, and the product and its inverse are exact, with no rounding. The simulation moves no document unless two have the same time.

**Native inserts** keep ids in µs. A new document takes `m = max(now, µs of the last row + 1)`, its `_creationTime` is `m / 1000` as today, and its row is at `(m / 1000) × 4096`. The id still says where the row is, with one multiplication more.

**Range.** From 2^41 ms (2039-09-07) a float64 step is 1/2048 ms, so rowids are even numbers above 2^53. JavaScript and workerd hold those exactly (measured). "The next step" is therefore the next float64, never `+ 1`. An imported time before 0 or from 2^42 ms (2109) on is refused as an invalid document. A time finer than a step (before 2004) is rounded to one, and counts as moved.

### Why not everywhere

New tables that never see an import stay in µs. Changing the unit of an existing table rewrites every row of it, and gains nothing where every id is native.

## 3. How a table says it

By its own `CREATE TABLE` text, as storage does today:

```sql
CHECK ("_rowid" = "_creationTime" * 4096)
```

The check is the marker, and it also refuses a row at a wrong place, whoever writes it. It cost nothing that could be measured. `TableStorage` gets `perMs: 1000 | 4096`, read from that text.

**One pair of functions** in `storage.ts` turns a time into a rowid and an id into a rowid, for a given storage. Everything that writes `* 1000` or `idMicros(id)` as a rowid today goes through it: `selectById` and `selectByIds`, the insert, supplied-id and replica-insert paths of `engine.ts`, and the conversions of `migrate.ts`. The scans of format 4 that start at a time (`key = ? AND _rowid > ?`) use it too. The `lint:stored-keys` script refuses a new one outside.

`_legacy` keeps its meaning: 1 for a row whose id does not say its `_rowid`. A document from another Ember app (`ember export`) has a native id and needs no entry in `<table>__by_id`.

**Supplied ids** (`insert(table, doc, { id })`): the slot of an id stays its whole µs in both units. The server looks for any row in it, as the client's optimistic insert does, so both give the same answer.

## 4. The import

**`begin()`** prepares each table, in one transaction:

| The table | What happens |
|---|---|
| Missing or empty | Created in 1/4096 ms |
| Compact in µs, with rows | Rewritten with the new rowids. Today it is rewritten too, into classic |
| Classic, up to 100,000 rows | Converted, and no longer pinned |
| Classic, more rows | Stays classic, and the import goes on as today |
| A `.replicated()` table | Stays classic, in the source too |

A rewrite changes rowids, so it ends as the conversion of today does: what holds a rowid (search, backfills, due indexes, global indexes) is rebuilt or told.

**A batch**, in its one transaction:

1. Sort the documents by `(_creationTime, _id)`.
2. Find the ones that are there already, by id. They keep their row.
3. For the others, ask which of the wanted rowids are taken, and give a document whose place is taken the next free step after it.
4. Write, with `_legacy` where the id does not say the rowid.

Sending a batch again writes the same rows, so an import that was killed goes on by repeating. A document that comes with another time than the one it had is moved: its row is deleted and written again under the same id.

**Moved documents** go into `_import_moved(table, id, time)`, with the time they came with. The hash that `verify` compares uses that time. The import's report counts them. `ctx.db` and `ember export` give the stored time.

**Order of the file.** The result is right in any order, with one exception: documents that tie are in the order of their arrival. Speed is not the same: from a file by id, a batch touches a page of the table for each document (21 µs and 467 bytes a document, against 6 µs and 426 from a file by time). So the loader sorts what it sends to a shard by time. That is part of the plan step of #223, which splits the file by shard anyway. With a sorted file, ties are also in the order of `(_creationTime, _id)`.

## 5. Tables that are classic today

They go on working and change only by the explicit upgrade command of format 4, never on boot:

- up to 100,000 rows: converted in one transaction, times and order exact;
- more: they stay classic, and the command says so. A fresh import into an empty shard gives a compact table. Converting a large one online would need a second copy of the whole table beside the first, and waits for somebody who needs it.

## 6. Compatibility

| | |
|---|---|
| Ids, documents, references | Unchanged. `v.id()` checks the table number, as today |
| Cursors, read sets, subscriptions | Unchanged: they hold the logical key `[fields…, _creationTime, _id]` |
| Clients and their caches | Unchanged: they store documents, not rowids |
| An older runtime on such a shard | Refused by the storage marker (`"4"`), as for format 4 |
| Convex's `_creationTime` | Exact, but for ties, which move by 0.24 µs a step |
| Splitting (#225) and archival (#222) | The rows of a group are found by its keys as in any table. A split copies documents, and the target must have the same unit: it is created from the source's storage |

## 7. Alternatives

- **A side table from id to rowid** (what the issue proposed). The same bytes as the partial index, one more row read by a `get`, and one more read and written by a delete.
- **A 53-bit hash of the id in an indexed column.** 27 bytes a document less than the partial index. It reads two rows for a `get` instead of one, and the database no longer refuses a second row with the same id. It can replace the index later without touching rows' places.
- **Keep µs and sort the file.** The order is right, but 75% to 99.9% of the documents of large mutations still move, by up to 1.3 ms.
- **Keep µs, and let `_rowid` differ from the time.** Every scan that starts at a time needs `_rowid` and `_creationTime` to agree.
- **Repair the order of ties at `finish()`.** Not needed when the file is sorted.

## 8. Implementation and its proofs

After the slices of format 4 for new tables, in one pull request with one independent review:

1. `perMs` in `TableStorage` and the pair of functions. No table uses 4096 yet, and no stored byte changes.
2. `begin()`, the batch, `_import_moved`, the hash, `preflight` and the export's manifest (`classicTables`).
3. The upgrade of small classic tables.

Tests, on the real engine:

- **Against classic:** the same random documents and operations on a classic and on a compact table give the same results for every scan, page and cursor. The times include ties, steps of one float64, 0, the limits of §2, and native inserts between batches.
- **The unit:** for random times and ids, rowid → time → rowid is exact, and a native id finds its row in both units.
- **Interrupted:** batches in any order, repeated, cut after any statement: no document lost, none twice, `verify` finds zero differences, and with a sorted file the rows are the same as without the cut.
- **Afterwards:** native inserts, supplied ids, patch, delete, references, `.within()`, `.unique()`, search, due and global indexes on a table that holds both kinds of ids.
- **Size and speed:** `bench:storage` gets a row for imported documents. It must be at least 80 bytes a document below classic. A `get` by an imported id must be no more than 5% slower.
