# Key format 4: index keys without their tiebreakers and without the shard key (#212, #213, #214)

> **Status:** decided on 2026-12-28 (§9). Built: the helper, `_t_*` and `_s_*` for new tables, and the upgrade of those that exist. Numbers: [docs/spikes/index-storage](../spikes/index-storage/README.md).

## 1. The format

Today every index entry is `[fields…, _creationTime, _id]`, encoded, in a `_k_<index>` column of the row and again in the SQLite index over it. In format 4:

1. **The key ends at the last field.** SQLite already orders equal keys by `_rowid`, and on compact tables `_rowid` is `_creationTime` in microseconds, unique per table. That is the order the two tiebreakers give.
2. **A leading shard key is left out** where the table has `.shard(kind, field)` and every row of the shard is known to hold it ([shard-key.md §4](shard-key.md)).
3. **The key stays in a column of the row.** The other places for it are smaller, and cost more on every page and every delete (§3).
4. **The logical key does not change.** Everything above the scan (cursors, read sets, subscriptions, `mergeStreams`, the wire, offline stores, optimistic inserts) still sees `[fields…, _creationTime, _id]`. Only `query.ts` and the code that writes rows know what is stored.

| 50k documents, 14 indexes, 12 of them led by `orgId` | Bytes per document | In 10 GB | Against today |
|---|---:|---:|---:|
| Today (format 3) | 3,692 | 2.71 M | 1× |
| Format 4, table without `.shard()` | 2,161 | 4.63 M | 1.7× |
| Format 4, table with `.shard()` | 1,134 | 8.82 M | **3.3×** |

The target of #251 is about 2×. The issues propose telling clients the key format of each table; point 4 makes that unnecessary.

## 2. What is stored

The column's name says what is in it, so the `CREATE TABLE` text is still the only record of a table's format. It cannot disagree with the data after a half-saved transaction (#493), which a second record could. `POST /api/_ember/storage/upgrade` with `action: "plan"` reports it for each table.

| Column | Holds | Used by |
|---|---|---|
| `_k_<index>` | `[fields…, _creationTime, _id]` | classic tables (Convex imports from before #216, copies of `.replicated()` tables, offline SQLite), compact formats 2 and 3 |
| `_t_<index>` | `[fields…]` | format 4 |
| `_s_<index>` | `[fields…]` without the leading shard key | format 4, `.shard()` table, index led by that field |

- A sparse index keeps `NULL` for "not in the index", and its partial SQLite index.
- An index on the shard key alone has nothing left. It gets no column and no SQLite index: the primary key is its order. That is one row less written per insert, and nothing to build when it is added.
- **The table says what its keys leave out**, in a virtual column: `"_own_orgId" BLOB GENERATED ALWAYS AS (x'076100') VIRTUAL`, the encoded key of the shard `org:a`. It takes no bytes in a row. Every reader completes the keys from it and none asks for the shard's name, which an alarm or a tool may not know. A new `.shard()` table has it also without an index, so that one added later is `_s_*`.
- An index added to an existing table takes the form of the table's other indexes, so an ordinary schema change never moves a shard to a new format.
- `_ember_meta.storage` becomes `"4"` in the transaction that creates the first such column, `_own_*` too. Older runtimes then refuse the shard with `StorageFormatTooNew`, as they do for format 3.

**The shard key may be left out only when all of these hold.** The key's validator takes strings alone. The engine knows its shard's name. The key has no NUL and no half of a surrogate pair, which SQLite may give back as another text. A scan found that every row holds exactly that string (a new table has none to scan). The table has a column left for `_own_*` among the 100 that DO SQLite allows. From then on a write must hold it too, compared with `===`.

A new shard makes its tables before its first request says its name. The migration takes it from the Durable Object's own (`ctx.id.name`, the engine's `bornAs`); without either, the table gets `_t_*`.

## 3. Where the key lives: alternatives

Bytes come from the fixture above, with the shard key left out. Billed rows and times come from workerd: 10 indexes, 20,000 rows of 300 bytes. (Format 4 reaches 1,134 in §1 because it also drops the index on the shard key alone; that index is in every line here.)

| | Bytes per document | Page of 50: rows read | Delete: rows written | Insert |
|---|---:|---:|---:|---:|
| **Column and index (chosen)** | 1,150 | 50 | 1 | 39.7 µs |
| A `WITHOUT ROWID` table per index | 862 | 100 | 11 | 55.9 µs |
| One key table per table | 890 | 100 | 11 | 106.0 µs |
| SQLite indexes on the typed columns | 862 | not measured | not measured | not measured |

- **Key tables** would save another quarter of the bytes. They double the billed reads of every indexed page, and a delete writes a row per index instead of one. Storage is the limit this epic removes; this would move the cost to every read.
- **Typed columns** take the same bytes as key tables and should be billed as today, since they are ordinary indexes. They do not hold our order, though: int64 is stored as text, NaN, -0 and the infinities are NULL in the column, and unions and nested paths are in `_json`. It could work for an index whose fields are all strings, ids or booleans. Because the logical key does not change, it can be added later as a fourth column form without touching a client. Not now: a second way to scan, for a quarter of what is left.
- **Hashing or compressing keys** loses the order or needs a function that Durable Object SQLite cannot have.

So #213 is answered rather than removed: the key is still stored twice, but the copy in the row falls from 1,665 to 288 bytes per document on this fixture.

## 4. Reading

**A row's logical key** is the shard key (when it was left out), then the stored bytes, then `_creationTime` and `_id` encoded from their columns. Format 3 already does this for `by_creation_time`. The stored bytes are used as they are, not computed again from the document: a string with half a surrogate pair reads back changed, and its key must not.

**A logical bound** becomes a bound on the stored key and `_rowid`:

1. Shard key left out: a bound that starts with the shard key loses it. One before it covers every row, one after it covers none. So `eq("orgId", other)` is empty without a read.
2. If the rest ends inside the fields, it is compared with the stored key as it is.
3. If it has all the fields and then a creation time or an id (a cursor, or `gt` on `_creationTime`), it is that key with a `_rowid` range. Rows at the very time of the bound are compared by their logical key, as `creationScan` does today.

Every element of a key says where it ends, so no key's fields are a prefix of another's, and steps 2 and 3 keep the exact order.

**A time becomes a `_rowid` in one place.** Tables that hold imported documents count 1/4096 ms, not µs ([compact-import.md](compact-import.md) §2), so no scan multiplies by 1,000 itself.

**A read is one statement, on the pair of key and `_rowid`.** For `(key, _rowid) > (?, ?)` SQLite seeks by the key alone, and reads a group of equal keys from its start: in a group of 10,000 a page of 50 read 5,175 rows. It leaves the second column out because it seeks a pair only where both sides have a collation, and a `_rowid` has none. With the bound's named, `(?, ? COLLATE BINARY)`, it seeks both (a bound that says no `_rowid` stays on the key alone, which is cheaper): in workerd, 41 rows in the middle of a group of 3,000 bill 42 rows and not 3,000. The rows are the same either way, so tests hold the plan (`test/key-format-4.test.ts`) and the bill (`packages/runtime/test/format-4-rows.test.ts`).

(The first version had up to four statements for a page: the rest of the cursor's group, the keys after it, and the group where it ends. The review of #1027 measured a list on screen, which reads its page again by `endCursor`, 30 to 38% slower, and up to 5 more rows billed.)

## 5. Writing

- An insert encodes fewer fields. Encoding the keys and SQLite's part fall from 28 to 15 µs per document on the fixture (plain SQL, without the engine).
- `keyChanged` compares the fields without the tiebreakers, which no write changes.
- These read or write `_k_*` by name today and go through one helper (`storedKey(table, index)`: column, fields, form): `ddl.ts`, `migrate.ts`, `rebuild.ts`, `engine.ts`, `importer.ts`, `query.ts`, `due-state.ts`, `projection-target.ts`, `replica.ts`, runtime `admin.ts` and `admin-data.ts`. A lint refuses a new `"_k_` outside of it.
- A due index on the `_creationTime` that every index ends in reads the due time from the row, not from the key ([due-indexes.md](due-indexes.md) §3.1). CI found this one through `examples/files-auth-jobs`; `test/due-state.test.ts` now walks the three formats side by side.
- Offline stores stay on `_k_*`. They are rebuilt from the server, hold few rows, and accept ids that tie with the server's.

## 6. Tables that exist

New tables get format 4. An existing table stays as it is, and works, until an operator asks for the upgrade; no deploy and no boot rewrites one. The command is for one shard, a kind, or all of them, with a dry run that gives bytes now, bytes after and rows to write.

`ember shards upgrade <kind:key> | --kind k | --all [--dry-run]` asks each shard for it (`POST /api/_ember/storage/upgrade`), and waits. A shard does it by itself, one step for each turn of its alarm, while its tables are read and written (`upgrade.ts`):

1. **Begin.** A copy of the table is made beside it, empty and of the new format (`_ember_up_<table>`), with its indexes. SQLite triggers on the old table write to the copy whatever is written there. So no code that writes rows knows of the upgrade, and none can forget it. The one thing that does is the limit of rows of a mutation: Durable Objects count what the triggers write, so while there is a copy the limit is 3 + s times `rowsWritten`, where s is the number of sparse indexes of the table, and `rowsRead` with 2 + s times `rowsWritten` more. (Taking a document out of a sparse index is no row for the table, and one for the copy.) A mutation that fitted before still fits.
2. **Copy** in batches by `_rowid`, of at most 1,000 rows and 2 MB of documents. A row that was written meanwhile is there already. The new keys are cut in SQL out of the bytes that the old ones store, and never computed again from the document: a string with half a surrogate pair does not read back as it was written.
3. **Verify** in batches: each row of the copy against the table's, by every column; the number of rows; that each old key ends in the row's own `[_creationTime, _id]`, which is what was cut off; and that the rows are in the order of those two, the order that equal keys have from now on.
4. **Switch** in one transaction, which only changes names: the table becomes `_ember_old_<table>` and the copy takes its name. What hangs on the table by its name (the triggers of a search index) is made again on the new one, whose rows have the same `_rowid`s. This takes under 1 ms, whatever the size.
5. **Clean.** The old indexes are dropped, one in each turn, and then the old rows in batches of 5,000.

Until step 4 only the old table is read, so `--stop` loses nothing. After it, going back means a restore, as with any storage format.

What an upgraded table is, byte for byte, is what a new one is. The indexes of the copy need other names, since SQLite does not rename an index: they end in `__b`, and a comment in the `CREATE TABLE` text says so (`TableStorage.alt`).

**What it takes** (`bench:storage`, 14 indexes): 18 to 20 µs per document, no step over 16 ms (documents of 0.4 KB; with large ones a step ends at 2 MB), and one row written for the document and one for each index that keeps a key, 14 or 15 here, which Cloudflare bills. Over 20,000 rows, the deletion of the old ones adds one each. While it copies, the shard stores both tables: 1.3 times the old one with the shard key left out, 1.6 times without. A shard that would not have 100 MB left is told so, and keeps its table. So does one that grows to within 50 MB of the limit during the copy. This means that a shard over about 7.6 GB cannot be upgraded with the shard key left out, nor one over 6.2 GB without: it needs a split, or rows moved out, first.

**What ends it on the way:**

| | Then |
|---|---|
| A crash | A step is one transaction with its cursor in it: it runs again. |
| A migration changes the table | The copy is thrown away, and the upgrade starts again. |
| An index of the table is being filled, or tables of the shard wait to leave classic storage | It has not begun yet, and waits. |
| A row holds another value than the shard's key | The keys keep the shard key (`_t_*`), and the dry run names the rows. |
| The copy is not the table (step 3), or a step throws | The table stays as it is, with the reason in the answer of the endpoint. Asking again tries again. |
| An import replaces the table | The upgrade ends. |
| The table is classic (an import from before #216) | Up to 100,000 rows: one step makes it a table for imported documents ([compact-import.md](compact-import.md) §5). |
| It is classic and larger, or has copies of another shard's rows | Skipped, and said. |

Live subscriptions see nothing: read sets, versions and cursors are logical, and no document changes. The one exception is a classic table in which any two documents share a `_creationTime`: one of them moves by a 0.24 µs step, and the shard's subscriptions start over ([compact-import.md](compact-import.md) §5).

*The design approved first added the new columns to the table itself and emptied the old ones after the switch.* It would have kept those columns for good on a large table (`DROP COLUMN` rewrites all of it in one statement), gone through a point with the key columns of both formats, which 100 columns do not always hold, and had `ADD COLUMN` and `CREATE INDEX` run over a full table. Its gain was room: about 20% and 50% more than the table against 30% and 60%.

**Taking `.shard()` off, or giving it another kind, field or a type that is not strings alone,** is a change of every index led by the shard key. The migration drops `_s_*` and `_own_*`, and makes those indexes again as `_t_*`, like any index whose fields change: over few rows in the same transaction, else staged, and a query on one waits until it is built. The table's other indexes stay. The same happens to a table that grows to where `_own_*` has no column left.

Dropping a key's column rewrites the table, so over 100,000 rows the migration does not do this while an index that it had is still led by the key. The table keeps leaving the key out, which is right for every row that it has, and a write of another key stays refused (`WrongShard`) until the upgrade makes its keys whole. If the reason was the limit of columns, the deploy refuses the schema and says so.

A table that is not `_s_*` changes nothing ([shard-key.md §2](shard-key.md)). Putting `.shard()` back does not leave the key out again, because a row may be of another shard by then: that is for the upgrade.

## 7. Compatibility

| | Why it holds |
|---|---|
| A cursor from before the upgrade, or from an older client | Cursors hold logical keys. No new version. |
| An old client with a new server, a new client with an old shard | Nothing on the wire changes. |
| Memory, IndexedDB and SQLite caches | Their keys do not change, so no cache is cleared. |
| Optimistic inserts | Compared by logical key, also when two share a creation time. |
| Export and import between formats | Documents only, no keys. |
| An older runtime on an upgraded shard | Refused by the marker, nothing written. |

## 8. How it will be proven

- **Order and ranges:** random schemas, documents and bounds, format 4 against today's encoding on the same data, for keys, scans in both directions, pages and `matchIndex`. Values include int64, NaN, infinities, -0, absent against null, unions, nested paths, NUL, half surrogate pairs, and groups of equal keys larger than a page.
- **Upgrade:** the same random walks as above on a table that is upgraded on the way, step by step between the writes, against one that is not (`test/key-format-4.test.ts`); each thing that ends it, and a stop at each write of each step (`test/upgrade.test.ts`); in workerd, a live subscription that is sent nothing (`packages/runtime/test/storage-upgrade.test.ts`), and its turns in `test/cut-turns.ts`.
- **Old and new together:** cursors made by format 3 read on format 4 and back, and the published client of the last release against the new runtime.
- **Reads:** `rowsRead` of a page must not exceed format 3's by more than 1 row (the cursor's own), as workerd bills it. (A page that is read in several batches has one for each, and a range on `_creationTime` with both ends has two.) `node:sqlite` counts only the rows that a statement gives.
- **Bytes and time:** `bench:storage` before and after. It fails under 3× with `.shard()` or 1.6× without, or if an insert, patch or page is more than 5% slower. One is, and was accepted by the manager of #251 in #1027: the page that a list on screen reads again by `endCursor`, 5 to 9% from run to run (7 to 12 µs for 50 documents), for 1.71 to 3.26 times the capacity. The review of #1028 also saw `.unique()` at 7% in a run (1.3 µs), where the committed one has 5%.
- One independent review of each pull request. No other storage change merges while this one is open.

Order of work: the helper with no change of format; `_t_*` for new tables; `_s_*`; the upgrade. They ship in one release, so there is one marker and one rollback line.

## 9. Decisions

Heitor left these to the manager of #251 on 2026-12-28. The recommendations stand.

1. **The key stays in the row** (§3). A quarter more bytes saved is not worth twice the rows read per page.
2. **New tables get format 4 at once**, as with format 3. From the first one in a shard, that shard refuses older runtimes, so rolling a deploy back to an earlier Ember is refused there. The release notes have to say so. The other way was one release that reads format 4 and writes it only when asked: a safe rollback, for a delayed gain.
3. **Existing tables change only when an operator asks** (§6): the upgrade writes about 15 rows per document, which Cloudflare bills.
