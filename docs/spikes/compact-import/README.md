# Spike: imported documents in compact storage (#216)

Evidence for [docs/design/compact-import.md](../../design/compact-import.md). Plain SQL without the engine: it compares layouts, not implementations.

```sh
bun --conditions=@freecorps/ember-source docs/spikes/compact-import/times.ts   # creation times, a simulation
bun --conditions=@freecorps/ember-source docs/spikes/compact-import/rows.ts    # bytes, billed rows and time in workerd; take the heavy lock first
```

The machine is an Apple silicon laptop, on 2026-12-29. Times are for comparing layouts with each other.

## What Convex writes

Read in the source of `get-convex/convex-backend` at `4a4efc08`, on 2026-12-29. Facts only: no code of it is here.

- `crates/common/src/document.rs`, `CreationTime::increment`: each insert of a transaction takes the next float64 after the one before. Today that is 1/4096 ms (0.244 µs), and it is so from 2004 to 2039-09-07 (2^40 to 2^41 ms).
- The same file, `CreationTime::for_transaction`: a transaction starts at the wall clock, with its fraction of a ms, or at the next whole ms after its snapshot when that is later. So two transactions that start right after a commit can start at the same time, and their documents tie.
- `crates/exports/src/lib.rs`: a table is exported by its `by_id` index. Ids are random, so the order of a file says nothing of the time.

## Creation times (`times.ts`)

200,000 documents, placed in batches of 500 at the `_rowid` of their time, or at the next free one. A tied start: the transaction starts at the same time as the one before.

| Documents a mutation, tied starts | Unit of `_rowid` | File by | Documents moved | Farthest | Neighbours out of order |
|---|---|---|---|---|---|
| 5, none | 1 µs | id | 65.4% | 8 µs | 34.5% |
| 100, none | 1 µs | id | 84.5% | 99 µs | 42.6% |
| 1,000, none | 1 µs | id | 86.4% | 1,981 µs | 31.0% |
| 1,000, none | 1 µs | time | 99.9% | 1,330 µs | 0 |
| **1 to 1,000, none** | **1/4096 ms** | **id or time** | **0** | **0** | **0** |
| 5, 1% | 1/4096 ms | id | 1.2% | 3.2 µs | 0.6% |
| 5, 1% | 1/4096 ms | time | 1.8% | 2.4 µs | 0 |
| 100, 1% | 1/4096 ms | id | 1.2% | 48.3 µs | 0.6% |
| 100, 1% | 1/4096 ms | time | 1.6% | 24.4 µs | 0 |
| 1 to 100, 1% | 1/4096 ms | id | 1.0% | 45.4 µs | 0.6% |
| 1 to 100, 1% | 1/4096 ms | time | 1.7% | 23.2 µs | 0 |

Of the 1.7% that moved in the last row, about a third (0.6% of all documents) share their time with no other document: a tie right before pushed them. The neighbours out of order in the files by id have different times.

How often starts tie in a real deployment is not known: 1% is an assumption.

## Finding a row by an id that does not say its place (`rows.ts`)

20,000 rows of 300 bytes with Convex ids, one at a time, no index of the app. Billed rows for each document.

| Layout | B/doc | Insert: read, written, µs | `get`: read, µs | Delete: read, written, µs |
|---|---|---|---|---|
| Native ids (the id says the rowid) | 374 | 1, 1, 3.3 | 1, 3.8 | 1, 1, 3.2 |
| Classic, today's import | 515 | 0, 3, 5.7 | 1, 3.7 | 2, 1, 6.4 |
| **Partial unique index on `_id`** (`<table>__by_id`) | 426 | 1, 2, 5.2 | 1, 3.8 | 1, 1, 4.2 |
| A 53-bit hash of the id in a column, with an index | 399 | 1, 2, 4.7 | 2, 4.2 | 1, 1, 2.9 |
| A table from id to rowid, `WITHOUT ROWID` | 426 | 1, 2, 6.5 | 2, 3.9 | 2, 2, 5.6 |

The delete of the compact layouts is given the rowid; the classic one looks it up.

## An import in batches (`rows.ts`)

The same documents, 500 a transaction through `json_each`. Two runs of each; the range is of both.

| Layout | File by | B/doc | Rows read, written | µs a document | Sent again, µs |
|---|---|---|---|---|---|
| Classic | id | 514 | 1, 3 | 6.4–7.4 | 7.9–8.2 |
| Classic | time | 515 | 1, 3 | 6.0–6.1 | 3.1–3.2 |
| Compact | id | 467 | 7, 2 | 21.4–21.7 | 4.1–4.3 |
| Compact | time | 426 | 7, 2 | 6.0 | 3.0 |
| Compact with `CHECK (_rowid = _creationTime * 4096)` | time | 426 | 7, 2 | 6.0 | 2.9–3.1 |

In the order of the ids, the 500 documents of a batch go to about 500 pages of the table, and each page is written whole. Pages also stay half full. In the order of the time, both go away. Not measured: a shard of several GB, and tables with the app's own indexes, whose pages are written at random in either layout.

`rows.ts` also writes, finds and reads rowids above 2^53, which the unit of 1/4096 ms reaches in 2039: workerd keeps the even ones exactly, and those are all that a float64 time can give. `node:sqlite` refuses to read them, so the design stops there.
