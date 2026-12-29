# Old rows leave the shard: time partitions or an archive (#215)

> **Status:** decided on 2026-12-28 (§6). Not implemented yet: that is #222, after #216, #224 and format 4 (#212, #213).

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
