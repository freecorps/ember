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
2. **Write** the file (`cold/<shard>/<table>/<segment>.ndjson.gz`), if it is not there yet.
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

- **2,000 rows a file and 250 a turn** is the starting point. It is far from the 50 ms that #222 allows for a turn. These are times of this machine: #222 measures them in workerd.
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

The file format (NDJSON, Parquet or Iceberg) is left to #222, which compares them. NDJSON is the one to start with.

## 7. How it is built (#222)

### 7.1 What changed from §3 and §4

| | Decided before | Now | Why |
|---|---|---|---|
| `ctx.db.get(id)` of an archived row, in a query | Throws `ArchivedDocument` | Answers the document. In a mutation it still throws | The page of an old order has to work without a second path in the app. §7.4 says how a synchronous query can |
| Children of an archived row, read by the field of `.within()` | Not said | Answered in a query | An order without its lines would be a wrong answer, not a missing one |
| `usePaginatedQuery` | Goes on over a second endpoint of the client | The same subscription goes on. No client changes | Old clients, HTTP and server rendering read the archive too |
| What wakes the mover | A due binding, with a lease for each row | The first key of the same index range (`dueKeys`), and one record for each segment | A lease writes a row for each archived row, and a batch of a binding is no contiguous range |
| A segment's ids | 8 bytes each in the segment | A row of `_ember_cold_ids` each | `get` finds one with one read, whatever the number of segments. It costs about 14 bytes and one row written for each document |

### 7.2 The declaration

`.retain({ hot, by, where?, aggregates? })`. `hot` is a time: `"30d"`, `"12h"`, `"2y"` (365 days a year) or milliseconds. The manifest has `retain: { hot, by, where?, index }`, where `index` is a db index whose fields begin with those of `where`, and then `by`. `by` may be `_creationTime`.

Refused by `defineSchema`, each with its own message:

- no such index; `by` that is not a number, may be missing without an index over it, or is encrypted; a value of `where` that its field cannot have;
- a table `.within()` another (the declaration goes on the top table), and `.replicated()`, replica and projection tables;
- an aggregate index in the group, without `aggregates: "hot"`;
- `v.blob()` in the group, and a component's table: **not yet** (follow-up issues).

A row is **old enough** when it has the values of `where` and `by + hot <= now`. A row whose top row is old enough is too. A stored row that is old enough refuses `patch`, `replace` and `delete` with `RetainedRowImmutable`, and an insert below it. Inserting a top row that is old enough already is allowed: it goes with the next move. The importer is not refused, as it is not by `.within()`.

### 7.3 What the shard keeps

| Table | A row for each | Holds |
|---|---|---|
| `_ember_cold` | file | Its table, `by` and `where` as they were, its key, its state, the first and last value of `by`, its number of rows, `upto`, and the `DocSetHash` of the rows up to there |
| `_ember_cold_ids` | archived document | 63 bits of a hash of its id, and its file |
| `_ember_cold_held` | restored group | Until when it may be written |
| `_ember_cold_refs` | stored file that archived documents name | How often. A recount of files adds it |

A file is `cold/<shard>/<table>/<file>.ndjson.gz`: a line for each document, group after group, as `encodeJson` writes it. Up to 2,000 documents or 8 MB, and a group is never divided. Files are read by what `_ember_cold` says of them and not by the schema, so a table that loses its `.retain()`, or gets another `by`, keeps its archive.

### 7.4 Reading

A query stays synchronous (D6). It reads files from a cache in memory. When a file it needs is not there, the run ends with `ColdMiss`, the shard fetches the file, and the query **runs again** from the start. A query has no effects, so nobody can tell.

- **What needs a file:** `get` of an archived id; a read by the field of `.within()` whose value is an archived id; and `paginate` over an index that has `by` right after its `eq` fields, where the range that the page covers meets the file's. Its rows are merged with the shard's by index key, so order, filters, cursors and read sets are those of any page.
- **What does not:** `collect`, `take`, `first`, `unique`, search, aggregates, and pages in another order. They see the shard's rows, as §3 says. Neither does anything in a mutation.
- **Newest first costs nothing more** until the page reaches the archive: the ranges are compared in memory.
- **A bound:** a run opens at most 8 files. A page that would need more ends early, with a cursor, as at `maximumRowsRead`. Any other read is `ArchiveTooWide`.
- **A subscriber** gets its answer when the file is there. It stays subscribed as any other, and a move changes nothing for it: the same rows come from the other side.
- **An action** can ask for `{ cold: true }`: then `collect` and the others read both sides too, within a bound of 64 files.
- **The cache** is of 16 MB in the shard. Behind it is the data centre's cache, where the platform has one (not on workers.dev), so another page of the same file reads nothing from R2.

### 7.5 Moving

One file at a time for each shard. Every step is safe to be cut, and to be done twice.

1. **Read** the groups in the order of `by`, 250 rows at a time, with other work between.
2. **Claim:** a row of `_ember_cold`, `writing`, with the file's name. The name is random, so no two attempts share a file.
3. **Write** the file, and read it back. It must have the same bytes.
4. **Delete** 250 rows at a time, whole groups. The transaction reads each group again and compares it with its lines. In the same transaction: the rows go, their ids come, `upto` moves, and subscribers and indexes hear of it as of any commit. Triggers do not run, and references to files stay.
5. **A group that is not as its lines say** (an operator, a restore, a longer `hot` since) ends the file there. What was moved stays moved.

After a crash: a file that was `writing` is given up, and one that was `moving` is read again and goes on from `upto`. A file that nothing names any more is deleted after 30 days. The mover waits while an import runs, while the shard is not in the catalog, and with a growing pause after a failure.

### 7.6 Operators

`ember cold status`, `ember cold restore --table --id | --from --to [--for 7d]`, `ember cold erase --table --id` (writes the file again without the group), and `ember cold verify` (every file against its hash). `ember export` includes the archive. An import into a shard with an archive of the same table is refused: a document could be on both sides.

### 7.7 Steps

1. The declaration and the rule for writes. ✅
2. The mover, with a crash at every step, and `get` of an archived id in a mutation.
3. Reading.
4. Operators, `export`, erasing a tenant, the comparison of formats and the case of 1 million rows.
