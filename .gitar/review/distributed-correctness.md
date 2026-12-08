# Distributed Systems, Storage, and Concurrency Correctness

Apply this checklist whenever a PR modifies `packages/runtime/`, `packages/server/`, `packages/values/`, `packages/auth/`, `packages/client/`, or `packages/offline/`.

For every changed state transition, actively trace the concrete failure modes below in the diff and cite the exact file, line, and interleaving when a defect exists.

## 1. Crash and Partial-Failure Atomicity

- **Split writes across boundaries:** when an operation writes to DO SQLite and also writes to R2, enqueues a Queue message, schedules an alarm, or calls another DO (e.g., `global:main`, directory bucket, `Auth`, `System`), trace what happens if the isolate crashes or the RPC fails *after* the first side effect and *before* the second.
  - Can a retry insert duplicates, skip work permanently, leak an unreferenced object, or leave a durable row stuck in an in-progress state with no recovery path?
- **Alarm and queue recovery:** if work relies on an alarm or Queue consumer, verify that a missed or retried delivery is idempotent and cannot starve or advance a watermark past uncommitted data.
- **Write-before-ack / ack-before-durable:** verify clients and callers never receive a committed acknowledgment or new version/cursor before the state is durably committed in SQLite.

## 2. Concurrency, Ordering, and Stale State

- **DO input/output gates and `await` boundaries:** in Cloudflare Durable Objects, any `await` (fetch, R2, RPC to another DO) yields control and allows concurrent requests to interleave inside the same DO unless serialized. Trace whether in-memory fields, caches, sequence numbers, or cursors read before an `await` can become stale by the time it resolves.
- **Epochs, versions, and fencing:** wherever a protocol uses epochs, generation numbers, `claimsVersion`, leases, or sequence numbers, trace what happens when a stale writer, stale Worker isolate, or delayed network message arrives after an advance or rotation. Verify comparisons are strict and reject stale updates rather than overwriting newer state.
- **Retry and reconnect loops:** in `packages/client/` (WebSocket reconnect, 1013 retry, optimistic rebase, `multiTab`) and `packages/runtime/` (replication pulls, queue consumers), check that retries are bounded/backed off, preserve message/mutation ordering, and do not replay already-committed mutations with new side effects.

## 3. Storage, Index Keys, and Read-Sets

- **Order-preserving key encoding (`packages/values/`):** any change to key encoding must preserve byte-wise sort order across all value types (null, boolean, number including `-0`/`NaN`/negatives/floats, string, bytes, arrays, objects) and remain compatible with keys already stored in existing SQLite databases.
- **Read-set soundness (`packages/server/`, `packages/runtime/`):** if a query optimization, pagination path, replica read, or index scan changes, verify that the recorded read-set still covers every row/range whose modification could change the query result (including empty-range scans and deletions), so live subscriptions cannot miss invalidations.
- **SQL safety and parameter binding:** check every dynamic SQL string for identifier validation/quoting and parameterized values; verify `LIMIT`/cursor boundaries handle ties and empty pages without skipping or duplicating rows.

## 4. Isolate-Level Caches and Lazy Initialization

- **Never cache rejected promises permanently:** if module-level or isolate-level state caches an async initialization, dynamic `import()`, JWKS fetch, or metadata load, verify that a rejection or thrown error clears the cache entry so subsequent requests can retry.
- **Bounded memory and TTLs:** verify in-memory maps/LRU caches in Worker isolates and DOs have explicit size bounds or eviction and respect revocation/TTL invalidation.
