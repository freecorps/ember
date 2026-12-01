# Rows Written per Operation

Cloudflare bills **$1 per million rows written** on Durable Object SQLite. The benchmark against Convex (PR #14,
`docs/spikes/remote/convex-vs-ember.md`) estimated ~6–8 rows per insert from the DDL and arrived at a marginal write
cost of ~$6–8 per million inserts, versus Convex's $2. This document measures the actual number, breaks down where each
row comes from, and details what changed to cut it down.

## How It Was Measured

- **Counter:** `cursor.rowsWritten` from every `ctx.storage.sql.exec`, the counter Cloudflare exposes to track billing.
  Verification against account analytics is in the last section. `DoSqlDriver` sums all cursors on the shard, and
  `Shard.inspect().rows` exposes the instance total.
- **Test:** `packages/runtime/test/rows-written.test.ts` measures the counter delta around each operation, averaged over
  40 executions. Each execution is its own group-commit batch, the worst case: under load, per-commit cost is amortized
  across the batch. Before measuring, the test warms the shard past the change-log window (270 versions), so the numbers
  reflect steady state. To view the table: `bunx --bun vitest run test/rows-written.test.ts --reporter=verbose`.
- **Before:** the same test ran on `origin/main` (`8ceaf8e`), with only `inspect().rows` added.
- **What workerd counts** (probed in the same runtime):
  - `INSERT` counts 1 row plus 1 per index entry. A `UNIQUE` column index counts too, including for `NULL`.
  - `UPDATE` counts 1, plus 1 per index whose key changed.
  - `DELETE` counts 1 per deleted row, with or without indexes.
  - Upsert (`ON CONFLICT DO UPDATE`) and `INSERT OR REPLACE` count 1.
  - `DROP TABLE` counts 0, regardless of row count. `CREATE TABLE` counts 2.
  - A partial index `WHERE k IS NOT NULL` writes nothing when `k` is `NULL`.

## Results

| Operation | Before | After |
|---|---:|---:|
| Insert, 0 user indexes (WebSocket, with dedup) | 8 (+1 later)¹ | **5** |
| Insert, 0 user indexes (HTTP, no dedup) | 6 | **4** |
| Insert, 1 index + search index (WebSocket) | 10 (+1)¹ | **7** |
| Insert, 3 user indexes (WebSocket) | 11 (+1)¹ | **8** |
| Patch of field with search index (WebSocket) | 10 (+1)¹ | **7** |
| Delete, 1 index + search index (WebSocket) | 7 (+1)¹ | **4** |
| Subscription start | 2 | **0** (1 for client without `ident`) |
| Subscription resume on reconnect | 1 | **0** |
| Subscription end | 1 | **0** |
| Mutation scheduling 1 job 60 s out (no insert) | 6 (+1)¹ | **4** |
| Schedule 1 job and run it (job inserts 1 row) | 13 (+1)¹ | **9** |

¹ The dedup row was deleted by maintenance 7 days later: +1 row per deduped mutation, outside the measured window. Now
cleanup is a `DROP TABLE` and costs nothing.

**In dollars, per million WebSocket inserts:** on a table with no user indexes, from ~$9 down to **$5**. In PR #14's
case (one `by_n` index), from ~$10 down to **$6**. Under load, the change-log upsert is amortized across the
group-commit batch (97 mutations per commit in bench B2), bringing the floor to **4 rows** per WebSocket insert (3 over
HTTP). Convex bills $2 per million calls.

### Where the 8 (+1) Rows of a WebSocket Insert Came From

| Row | Before | After |
|---|---:|---:|
| Document | 1 | 1 |
| Unique index on `_id` (engine) | 1 | 1 |
| Index on `_creationTime` (engine) | 1 | 1 |
| Dedup row `_ember_dedup` | 1 | 1 (`_ember_dedup_<n>`) |
| Index `_ember_dedup_at` (cleanup only) | 1 | 0 |
| Dedup cleanup `DELETE` (7 days later) | 1 | 0 (`DROP TABLE`) |
| Meta `version` | 1 | 0 |
| Change-log insert | 1 | 1 (ring upsert) |
| Change-log `DELETE` beyond 256 versions | 1 | 0 |
| **Total** | **9** | **5** |

## What Changed

1. **Generational dedup tables** (`_ember_dedup_<n>`). Dedup protects client mutation retries: on reconnect, on a
   restored offline queue, and on multi-tab leader handoff. It also protects auth outbox keys.
   - **How it works:** one row per mutation, `WITHOUT ROWID`, primary key `(identity, client_id, mid)`, and no secondary
     index. Writes go to the newest generation and lookups check the two newest generations (reads cost $0.001/M).
     Hourly maintenance opens a new generation once the current one reaches 7 days and drops the previous one with
     `DROP TABLE`.
   - **Trade-off:** the dedup window changes from "exactly 7 days" to "7 to 14 days". Everything is still committed in
     the same transaction as the mutation's effects, so it survives restarts and hibernation. Contract in
     `docs/design/contracts.md`.
   - **Rejected alternatives:**
     - *Per-client watermark*, i.e. highest `(clientId, seq)`: does not store each `mid`'s outcome, and a retry must
       return the original `value` (e.g., the inserted id). Nor are `mid`s sequential numbers in the protocol.
     - *Map of recent outcomes in one row per client:* rewrites a growing JSON blob on every mutation.
     - *In-memory only:* loses exactly-once guarantees when the DO restarts.
   - **Migration:** the legacy `_ember_dedup` table (runtime < 3) serves as generation 0 until the first rotation.
2. **Ring-buffer change log** (`_ember_changes`, `slot = version % changeLogVersions`). A single upsert per commit
   instead of an insert, an overflow `DELETE`, and a meta `version` update. The shard's version is the newest entry's
   version (the ring always holds at least 1). `resume` reads all versions after the client's and requires none to be
   missing, just as before. Upgrade copies the last N entries from `_ember_changelog` and drops the old table.
3. **Subscriptions in the WebSocket attachment.** `serializeAttachment` survives hibernation and is not billed as rows
   written. Each socket stores `[qid, fn, args]` for its subscriptions up to 16 KB. Subscriptions that don't fit (e.g.,
   huge args) spill to `_ember_subs` as before. On wake, the shard rebuilds its registry from both. Each `qid` lives in
   only one of the two: moving from table to attachment (or on `unsub`) deletes the row. The shard tracks in memory
   which `qid`s have table rows, so the common case (nothing in the table) neither queries nor writes a row. A row
   duplicating an attachment `qid` (left over from an older version) is deleted on wake and the attachment wins.
4. **Protocol `ident` feature (v1.1).** `resume` needed to know under which identity the client received a value, so the
   shard wrote `_ember_sub_ident` on every `snap`. Now `snap` carries `ik`, a 53-bit tag of the identity, and the client
   echoes it in `resume.ik`.
   - **Security:** the tag is not a secret. Forging it only leaves the client with a value it already has. An honest
     client that switched accounts sends the old account's tag and gets a full `snap`.
   - **Compatibility:** clients without the feature stay on the old path, and older servers don't advertise the feature,
     so the client doesn't send `ik`.
   - **Pipelined reconnect:** `sub` goes out before `ready`, so the client sends `ik` whenever it has a tag (only a
     server with `ident` from the same epoch issued it). If `ready` does not confirm `ident` (rolled-back runtime), the
     server rejected those `sub`s and the client resends them without the tag.
5. **Partial unique index on `_jobs.dedup_key`** (`WHERE dedup_key IS NOT NULL`). The `UNIQUE` column previously wrote
   an index entry even for the `NULL` present on most jobs. Upgrade rebuilds `_jobs` once.

## What Didn't Change (and Why)

- **User indexes:** 1 row per index on insert, and on update when the key changes. That is the inherent cost of having
  an index and cannot be avoided.
- **Search index (FTS5):** an insert into a table with `searchIndex` costs +1 row beyond the `db` index.
- **`_id` and `_creationTime` indexes (engine):** removed later with compact storage (section below).
- **External-index outbox** (`_ember_ext_outbox`): row + `(sent, sent_at)` index per written document, plus ack. Only
  present with Vectorize/AI Search and left untouched.
- **Auth outbox** (`_ember_outbox`, in the `Auth` DO): row + unique index on `key`, per user change. Rare and left
  untouched.
- **Bookmarks, maintenance meta, and catalog:** a handful of rows per hour per active shard. Negligible.

## Unverified on Cloudflare

The step to double-check with an `ember-spike-rows-*` Worker and the analytics GraphQL API
(`durableObjectsStorageGroups`, `rowsWritten`) was not completed. The same API rejected the query due to budget limits
in PR #14. The numbers above come from the runtime counter (local workerd), not the invoice. Worth repeating once the
API responds.

## Compact Storage (No Engine Indexes)

Each document's `_rowid` became `_creationTime` in microseconds, and the id embeds that rowid (contract in
`docs/design/contracts.md`, "Compact storage"). Reading by id and in creation order became primary-key lookups, and both
engine indexes disappeared. Measured with the same test (`packages/runtime/test/rows-written.test.ts`):

| Operation | PR #15 | Compact |
|---|---:|---:|
| Insert, 0 user indexes (WebSocket, with dedup) | 5 | **3** |
| Insert, 0 user indexes (HTTP, no dedup) | 4 | **2** |
| Insert, 1 index + search index (WebSocket) | 7 | **5** |
| Insert, 3 user indexes (WebSocket) | 8 | **6** |
| Patch of field with search index (WebSocket) | 7 | **6** |
| Delete, 1 index + search index (WebSocket) | 4 | 4 |
| Mutation scheduling 1 job 60 s out | 4 | 4 |
| Schedule 1 job and run it (job inserts 1 row) | 9 | **7** |

- **Of the 3 rows for a WebSocket insert**, only the document, the dedup row, and the change-log upsert remain (the
  latter is amortized across the batch under load).
- **Existing tables** are converted by `migrate()` on first boot under the new runtime, one transaction per table (up to
  100k rows). Legacy ids remain valid via a partial index that new rows never touch.

## Outcome in the Change-Log Ring (`ack` Feature)

A WebSocket mutation's outcome now rides on its commit's change-log row, which is already being written, and the client
acknowledges with `{t:"ack", mids}` once it removes the mutation from its queue. Only unacknowledged outcomes spill to a
dedup row when the ring slot is reused (contract in `docs/design/contracts.md`, "Feature `ack`").

| Operation | Compact | Compact + `ack` |
|---|---:|---:|
| Insert, 0 user indexes (WebSocket) | 3 | **2** |
| Insert, 0 user indexes (HTTP) | 2 | 2 |

- **A WebSocket insert** drops from 5 rows in PR #15 to **2**: the document and the change-log upsert. Under load, the
  upsert is amortized across the group-commit batch, bringing the floor to ~1 row.
- **In dollars, per million inserts:** $2 at one mutation per commit, near $1 under load. Convex bills $2 per million
  calls, plus I/O.

## Patch Writes Only Changed Columns

An `UPDATE` that rewrites an indexed column with the **same** value still rewrites the index entry, and
`cursor.rowsWritten` counts it. Measured in workerd: on a table with 2 indexes,
`UPDATE ... SET k = <same>, v = 1, w = <same>` = 3 rows; `UPDATE ... SET v = 2` = 1. The engine used to write all
document columns on every `patch`/`replace`. It now diffs against the read row and writes only what changed
(`changedValues` in `engine.ts`).

| Operation (WebSocket, with dedup) | Before | After |
|---|---:|---:|
| Patch of field with search index | 6 | **5** |
| Patch of 1 of 3 indexed fields, after a query | 6 | **4** |
| Counter read-modify-write (`unique()` + value `patch`, 1 index; bench `a`), with `ack` | 3 | **2** |

- **Per index:** patching an unindexed field no longer pays 1 row per table index. On a table with N indexes, the
  document costs 1 instead of 1 + N.
- **The benchmark's hot counter** (`bench:incr`) drops to 2 rows at one mutation per commit (document + change log), and
  near 1 under load: $1–2 per million, versus Convex's $2.
- **Shipped together (same PR), without affecting row counts:**
  - `patch` after a query reuses the row already read (per-mutation read cache);
  - per-mutation dedup lookup hits SQL only for clients with outcomes spilled to generation tables (an `ack` client
    never has any);
  - batched frames (`batch` feature).

## Sparse Index (0.10, PR 3a)

`.index(name, fields, { sparse: true })`: the key is `NULL` when a field is missing and the SQLite index is partial
(`WHERE "_k_<index>" IS NOT NULL`), so a document without the optional field gets no index entry. Measured in workerd
(`packages/runtime/test/rows-written.test.ts`, 40 ops each, WebSocket with dedup), on a table with one indexed optional
field:

| Operation | Regular index | Sparse |
|---|---:|---:|
| Insert without the field | 4 | **3** (same as a table with no user index) |
| Insert with the field | 4 | 4 |
| Patch adding the field to a document without it | 4 | 4 |

- The win is on insert (and storage): a regular index stores an entry keyed on `undefined` for every document. In a
  component with several indexes on optional fields this adds up: an `ember-email` `send` without an idempotency key or
  thread previously wrote 6 index entries on the email and now writes 3.
- A patch that brings a document into the index costs the same in both (in a regular index the entry's key changes; in a
  sparse index the entry is created).
