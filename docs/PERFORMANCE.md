# Performance: 0.8.1 → 0.9.0

0.9.0 brings together waves 1–4 of the performance and cost audit (#123–#162) and the email `onScreen` hook (#163). This document compares both versions using the same benchmarks, on the same machine, and lists what each PR measured.

**How it was measured (2026-11-25):** Apple M3 laptop (8 cores, 16 GB, load ~2), no network. `0.8.1` is tag `v0.8.1`; `0.9.0` is `main` at `ea1b683a`. The benchmarks are the ones in this repository, run on both trees. Raw numbers and logs are in `spikes/local-bench/evidence/release-0.9.{json,txt}`.

## End-to-end (`spikes/local-bench/bench.ts`, Ember only)

Worker from `ember deploy` running in Miniflare/workerd, DO SQLite on disk, official `EmberClient`, 8 s closed loop. Server CPU is the workerd process CPU (`ps`) divided by operations.

| Scenario | 0.8.1 | 0.9.0 | Gain |
|---|---|---|---|
| noop, 6×100 in flight: throughput | 84,311/s (p50 6.5 ms) | **273,102/s** (p50 2.0 ms) | **3.2×**; CPU 12 → 4 µs/op |
| hot doc (`incr`), 6×10: throughput | 28,151/s (p50 1.93 ms) | **35,179/s** (p50 1.55 ms) | **+25%**; CPU 37 → 29 µs/op |
| hot doc, 6×100: throughput | 38,354/s (p99 25.9 ms) | **45,151/s** | **+18%**; CPU 27 → 23 µs/op |
| hot doc, 60 clients × 1: throughput | 15,727/s (p50 3.5 ms) | **20,261/s** (p50 2.7 ms) | **+29%**; CPU 68 → 51 µs/op |
| spread inserts, 8×50: throughput | 48,629/s | **54,758/s** | **+13%**; CPU 20 → 17 µs/op |
| spread inserts, 32×50: throughput | 46,799/s (p50 33 ms) | **52,723/s** (p50 27.5 ms) | **+13%** |
| HTTP query, 8×50: throughput | 16,566/s | 17,917/s | +8% (ceiling is the harness connection pool: 52 and 120 refused connections on loopback) |
| fan-out to 1,000 subscribers: p99 delivery | 58.1 ms | 54.0 ms | −7% |

- **1 operation in flight** (noop, `incr`, insert with 1 in flight; WS or HTTP query with 1–4 clients; first result for a new client) is unchanged within noise. Locally, latency is floored by the workerd timer (~1.6 ms in group commit) and loopback, not the engine. An initial run of 0.8.1 gave `incr` 1×1 at 1.61 ms vs. 2.45 ms on 0.9.0. Repeated while alternating versions, it gave 2.16 / 2.46 ms (0.8.1) vs. 2.47 / 2.27 ms (0.9.0): noise. Under load, repeating confirms the gain: `incr` 6×10 gave 30.5k / 30.1k vs. 35.4k / 35.4k per second.
- In production, the floor of a mutation is the durable flush (~25–30 ms). What these numbers show is CPU per operation and throughput per shard, which directly translates to cost (`spikes/remote/perf-remote.md`).

## Engine (`scripts/bench-hot-path.ts`, Node/V8)

| Path | 0.8.1 (ns/op) | 0.9.0 (ns/op) | |
|---|---|---|---|
| single-field `patch` in a mutation | 23,324 | **11,889** | −49% |
| `db.increment` | 24,341 | **13,794** | −43% |
| query `db.get` | 11,259 | **5,903** | −48% |
| query `withIndex().take(10)` | 44,618 | **27,040** | −39% |
| query `db.sql` | 5,546 | **3,565** | −36% |
| `matchIndex.match` (off-key update, 1,000 keys) | 167,983 | **90,600** | −46% |
| `matchIndex.set` (same read set) | 1,637 | **42** | −97% |
| `rowDiffJson` 50 docs | 7,470 | **5,608** | −25% |
| `encodeParts` object without docs | 984 | **438** | −55% |
| `encodeKey` / `decodeKey` / `rangeFor` | 62–535 | 62–305 | −15% to −74% |
| `bytesToBase64` 1 KiB | 5,348 | **1,210** | −77% |
| empty mutation / empty query | 1,833 / 541 | 1,608 / 559 | −12% / unchanged |

## Client and offline (`packages/*/bench`, "before" = 0.8.1 sources)

| Metric | 0.8.1 | 0.9.0 |
|---|---|---|
| `patch` frame with 5,000 subscriptions (main thread) | 0.063 ms | **0.024 ms** |
| recompute of an optimistic edit (40 lists × 50 rows) | 24.30 ms | **1.19 ms** |
| `snapshotCache` flush (100 queries × 50 rows, 1 changed) | 1,018.5 KiB | **15.3 KiB** (reader tab: 0) |
| burst of 20 changed queries (SQLite) | 20 transactions, 10.7 ms | **1 transaction, 3.1 ms** |
| burst of 20 changed queries (IndexedDB) | 20 transactions, 2.1 ms | **1 transaction, 1.6 ms** |
| bridge per patch (500 rows, 1 changed) | 92.8 KiB | **298 B** |

## What each PR measured (Cloudflare cost)

DO rows read and written, jobs, and requests, measured in each PR's counter tests:

- **Shard wake (#123):** boot + first query 47 → 14 SQL statements; no-op `migrate()`: up to 3 statements; idle `System` writes 1 row per minute instead of one per cron; `reportShard` 1 D1 query instead of 2.
- **Components (#129, #147):** 40-step workflow: rowsRead 985 → 95, rowsWritten 182 → 102, jobs 40 → 2. Email: new conversation ingest 18 → 10 rows written, compose 11 → 9, Sent folder 96 → 46 rows read. Workpool: item without `onComplete` 8 → 4 rows written, `cancelAll` of 49 items 247 → 199.
- **Mutations (#157):** no `SELECT *` and read-your-own-writes cache within the mutation: 15–28% fewer rows read (e.g. 447 → 333); same rows written.
- **Replication (#151):** 7 targets across 2 kinds: snapshot reads 12 → 3, one log read per round instead of 7.
- **Bundles (#154):** `import()` on cold paths: `chat` example Worker 399 → 380 KiB, source maps 1.8 MiB → 566 KiB.
- **Client (#146, #160, #162):** ack every 30 s instead of a frame 2 s after each mutation; batched `httpFirst` (`POST /api/query/batch`, one request per turn and shard); `multiTab`: one WebSocket per shard across all tabs of the same identity.
- **Offline (#155):** a frame settling mutations between updates: 3 commits → 1; cold record compared by fingerprint without reading rows.
- **Auth DO at 1M users (B1, #217/#283, remote, N = 1, slice (b) and the rate limiter on):**
  - Auth DO CPU per operation at 10k / 50k / 1M users: `/get-session` 2.81 / 2.86 / 3.14 ms; DO-path refresh 2.79 / 3.04 / 3.18; sign-in 2.74 / 3.10 / 3.67; sign-up 3.99 / 4.16 / 5.18; `sensitive` check 0.25 / 0.29 / 0.32; limiter `consume` 0.26 / 0.42 / 0.35.
  - 1M against 50k: `/get-session` +10 %, refresh +5 %, sign-in +19 %, **sign-up +25 %** (over the "within 20 %" the note expected: the sign-up cost measured on a small table understates it at 1M users; no consequence for Q2, D-64), `sensitive` check +11 % on the real path (the isolated `lookupSession` call +27 %, for information).
  - "DO time" is measured as Auth DO CPU (billed, unsampled); `activeTime` reads ≈ 1 s/s whenever a request is in flight. One Auth DO saturates at 0.71 / 0.69 / 0.61 CPU-s/s under Q2's mix, so the DO never reaches 0.9 s/s of CPU.
  - Q2's switch rule gives (i), B = 1.06 against C / 2 = 0.31 CPU-s/s at f = 4 with Q12 (D-64).
  - Rows written: 12 per seeded user (15 with profile sync's journal triggers); a sign-in 9 and a sign-up 22, each plus ≈ 3 for its limiter bucket, deleted later; a limiter `consume` ≈ 5; `/get-session`, refresh and a `sensitive` check 0.
  - Cost: 12.7M rows written, ≈ $13.34.
  - Details in `spikes/remote/auth-b1.md`.
- **Auth throughput across Auth shards (R8, #250, remote, N = 1 and 8, 40,000 users, D-104): does not scale.**
  - N = 1 saturates at T1 = 405.1 ok/s under Q2's mix. At N = 8 the verdict step (offered 2,576 ops/s) served 1,813
    ok/s, 0 errors: **4.48× T1** (efficiency 0.56) in the re-run (attempt 4), **3.6×** in run 1. D-104's bar: sustain
    ≥ 6 × T1 (2,430.6 ok/s), i.e. serve ≥ 95 % of a step offering ≥ 6 × T1 / 0.95.
  - Two causes, in both runs. Some shards land on hosts where an Auth operation costs 2–4× N = 1's CPU (two of eight
    in run 1, four in the re-run), and they serve least (33–66 % at the verdict step); a fixed CPU calibration rates
    them only 1.2–1.4× slower. The other shards still pay N > 1's own cost, 1.1–1.3× N = 1's CPU per operation at
    u = 0.8 and 1.3–1.5× at the verdict rate, enough on its own to miss 6×; the session paths (`/get-session`,
    refresh, `sensitive` checks), which write no rows at either N, carry 1.25–1.4×.
  - D-109 (owner): the bar is kept; N > 1's per-operation cost is profiled and cut next, then one more remote run.
  - Cost: ≈ $5.5 over all of R8's runs. Details in `spikes/remote/auth-shards-r8-results.md`.
- **Replicated tables, pull layout at 10,000 targets (R-r2, #220, remote, D-78's shape: 5 writes, the second writer on its own group):**
  - `global:main` rows written per replicated write: 9 at 0 targets and 9 at 10,100 (5 plain turns each); 0 push targets, so 0 RPCs from `global:main` to targets; 525 R2 PUTs for ≈ 277 writes.
  - Targets: ≈ 73 rows at a target's first boot (schema, catalog and snapshot), ≈ 4 per replicated write it receives, 0 for writes to another group; R2: 10,370 GETs for 10,100 targets (the Cache API served the rest).
  - Write → visible (run 1): subscribers p50 / p99 / max 17.0 / 27.9 / 28.2 s; polled targets 15.7 / 27.8 / 42.5 s as upper bounds (the bound included the poll action's duration; run 3 times each read, below).
  - Cost: 974k rows written, ≈ $1.11. Details in `spikes/remote/replicated-rr2.md`.
  - Run 2 (each read timed, 4 writes) stopped on its rows watch after 2 writes, before measuring latency: the analytics lagged ≈ 8 min and the warm-up's late rows read as the drive's rate. It wrote 828,677 rows ($0.91).
  - Run 3 (each read timed, the watch fixed, 2 writes, C2 only): polled targets 20,000 of 20,000 within 35 s, upper bound p50 / p99 / max 9.7 / 29.5 / 29.8 s; subscribers 200 of 200, 9.7 / 14.5 / 14.6 s. 4 rows per target per write; 850,794 rows in all, $0.96.

## Post-0.9.0: sparse indexes and one write per document (0.10 PR 3a)

Package test counters (`node:sqlite`: rows returned / modified, excluding index entries) and, for sparse indexes, billed DO rows in workerd (`spikes/rows-written.md`, "Sparse index"):

- **Sparse index** (`.index(name, fields, { sparse: true })`): insert without the optional field 4 → 3 billed DO rows (the index entry is omitted); with the field present, unchanged.
- **Email:** `send` without key or thread 4 → 3 rows written and 6 → 3 index entries on the email (in DO, ~10 → 6); `reply` 6 → 5, `compose` 9 → 8 (the email is written once, already carrying the job and thread message).
- **Agent:** `send` with prompt and reply 4 → 3 writes and 3 → 2 reads; `toolResults` 2 → 1 read; default install has no FTS5 index (search is opt-in, `{ search: true }`): zero FTS rows per message.
- **Migrations:** `start` 2 → 1 row written. **Workpool:** item without `key` has no `by_key` entry.

## Post-0.9.0: engine hot path and SQLite filter pushdown (0.10 PR 3b)

**How it was measured (2026-11-25):** same laptop (Apple M3, load ~2 with another heavy process), `scripts/bench-hot-path.ts` on both trees, `main` at `268a7f63` vs. the PR, three rounds alternating trees, taking the fastest time for each row. The benchmark added filter, batch, and string rows (also run on `main`, same public API). The `.filter()` and group-commit rows were re-measured after review (three alternating rounds, load ~3): the filter was updated to inspect `_json` on every row (below) and the 1-`patch` group commit had been measuring a no-op `patch` (which writes nothing; it was 10,382 → 8,398 ns).

| Path | `main` (ns/op) | PR 3b (ns/op) | |
|---|---|---|---|
| `validate` object (string with `max`, email, regex) | 505 | **216** | −57% |
| `validate` string `min`/`max` (40 chars) | 56 | **12** | −79% |
| `validate` string regex | 123 | **42** | −66% |
| query `db.get` | 5,884 | **5,156** | −12% |
| query `withIndex().take(10)` | 27,116 | **22,900** | −16% |
| query `.filter()` `take(10)` (1 in 10 passes; ~540 rows read) | 711,500 | **496,654** | −30% |
| query `.filter()` `collect()` (1,000 rows, 12 pass) | 1,222,114 | **808,282** | −34% |
| query `withIndex` + `.filter()` `collect()` | 365,596 | **281,683** | −23% |
| mutation `.filter()` `first()` (reads 1,000) | 1,225,699 | **943,670** | −23% |
| group commit of 1 `patch` that changes the value, as the shard does | 15,478 | **13,758** | −11% |
| group commit of 10 `patch`es | 119,111 | 115,705 | −3% |
| empty mutation / empty query | 1,858 / 568 | 1,806 / 550 | −3% / −3% |
| `patch` / `increment` / `db.sql` / keys / JSON | — | — | unchanged (±1%) |

`valueSize doc` came out +21% in the full run and equal (626 vs. 633 ns) when run standalone on both trees: JIT ordering effect in the file, code did not change. Workerd counter (`packages/runtime/test/perf-counters.test.ts`): transactions per mutation **3 → 1**; statements, rows read, and rows written unchanged (2.17 / 3.88 / 2).

- **Single-transaction group commit** (`engine.commitMutationBatch`, `shard.ts` `commitBatch`): previously there was the shard transaction, the `runMutationBatch` transaction, and a savepoint (per item or per batch). Now the items and commit bookkeeping rows (ring, dedup, jobs) share one transaction without a savepoint; a failing item rolls back that transaction and the next one commits (alone, with its error, without re-running; in a batch, with one savepoint per item, as before).
- **`.filter()` pushdown to SQLite** (`pushdown.ts`): comparisons of a typed column against a literal become a computed column in the scan (1 / 0 / NULL). Rows rejected by SQLite are neither decoded nor evaluated in JS and, in a query, omit `_json` and text columns. The scan itself is identical (range, `LIMIT`, batches), so `rowsRead`, `documentsRead`, read set, and pagination do not change: the workerd test compares pushdown on vs. off on DO SQLite, including the DO-billed rows read. In the first version, the expression was repeated for each hidden column (SQLite flattens the subquery) and the filter was 18% slower than JS; wrapping it as a coroutine (`LIMIT -1` outside) turned that into the gain above. Any row whose `_json` mentions the field falls back to JS even when the column is populated (the decoder reads `_json` first, and a column added after rows exist, or an older `patch`, can leave the value in both): reading `_json` on every row costs ~8% compared to reading it only when the column is NULL (the first version), ensuring SQLite's verdict always matches the document. Filters are capped at 256 nodes and 32 KiB of SQL (a flat `or` builds a deep tree in SQLite, which rejects depth above 1,000; DO rejects statements above 100 KB); beyond that, evaluation stays in JS.
- **Rows as arrays** (`SqlDriver.execRaw`, `DoSqlDriver` over `cursor.raw()`): scans and query `db.get` decode directly from the array (`decodeValues`), without allocating an object per row. Measured with filter pushdown off: −24% on a filtered `take(10)`, −29% on a 1,000-row `collect()`.
- **`validate`:** string length is checked via UTF-16 `length` (between `ceil(L/2)` and `L` code points) without counting, except when that interval straddles a bound; `RegExp` is compiled once per validator rather than looked up in a keyed cache on every value.
- **Allocations:** `docKey` reuses its key-parts array, `withIndex` uses a class for `q` (previously 5 closures per call), `deliverFlush` writes `"mids":[]` without serializing an empty array per socket, mutation `ctx` builds `storage` and `scheduler` without object spread, and `ctx.db.sql` uses a single closure.
- **Rejected: lazy `ctx` with getters.** An object literal with `get`/`set` takes V8's slow path: ~300 ns for the first pair, ~50 ns per additional one (measured), which costs more than constructing the members eagerly. With getters on `ctx` and `db.sql`, empty query became 96% slower and empty mutation 44% slower; they went back to plain data properties.

## 0.10, PR 4a: client (multiTab, bundle, batching, upload, `zframe`)

Measured on 2026-11-25, same laptop (Apple M3), "before" = `main` at `6a0b8e20`.

| Metric | Before | After |
|---|---|---|
| Bundle, `new EmberClient(...)` (esbuild `--minify`), loaded with code splitting (Vite/Rollup/webpack) | 90.8 KiB (gzip 28.0) | **73.3 KiB** (gzip 23.3, each file compressed separately), −19%; multitab hub + upload in a dynamic `import()` chunk (28.8 KiB) downloaded only by users who enable them |
| Bundle, single file (bundler without code splitting) | 90.8 KiB (gzip 28.0) | 102.5 KiB (gzip 32.6): multitab dedup (+5 KiB), upload retry, `zframe`, and HTTP batching are bundled together |
| Bundle with `multiTab: multiTab()`, loaded with code splitting | 90.8 KiB | 96.8 KiB (the hub is static again, with dedup) |
| N tabs on the same query: `sub` on the shard | N | **1** (ref-counted; the 2nd tab gets the value from the leader without hitting the shard) |
| Frames from the leader tab to itself | 2 `BroadcastChannel` messages per frame | **0** (in-process) |
| HTTP `query()` / `fetchForHydration` in one turn, same shard | 1 request per query | **1 request** (`POST /api/query/batch`, up to 32) |
| `patch` for another query with a pending optimistic update, 1,000 / 5,000 subscriptions | 0.042 / 0.100 ms | **0.004 / 0.015 ms** (the update does not re-run; only what changed is rebuilt) |
| JWT decodes per token (`fromAuth`: watch, query, multitab keys) | 1 per call | **1** |
| Multipart part with 5xx/429/network error | entire upload aborted | up to 3 retries (`Retry-After` or backoff) before aborting |
| 120-row `snap` with `zframe` | 21,638 B (text) | **2,498 B** (11.5%, binary deflate-raw) |

- The "single file" bundle grows because a bundler without code splitting inlines the dynamic `import()` (and wraps modules for lazy initialization). To avoid wrapping the entire `values` package, `multitab.ts`, `files.ts`, and their imports (`jwt.ts`, whose one import is the values package's small `/token-end`, `zframe.ts`, `protocol.ts`, `errors.ts`) do not import `values` at runtime (diffs reach the leader through `MultiTabHost.applyDiff`).
- `zframe` is opt-in on the client (`zframe: true`): compression spends shard CPU, which is billed, to save egress bytes, which are not; worth enabling on slow links or when measured. No effect in React Native (no `DecompressionStream`).

## Workflows: one read per action step (0.10 PR 5c)

`packages/workflows/test/component.test.ts` (node:sqlite, rows returned): `actions` workflow with 10 action steps and 10 mutation steps. The `lib:runAction` job reads both the step and the journal in a single query (`lib:actionStep`) before the action, instead of `lib:pendingStep` before and `lib:load` after:

| | before | after |
| --- | --- | --- |
| rows read (entire workflow) | 165 | **145** |
| reads (internal queries) | 21 | **11** |
| rows written / jobs | 62 / 10 | 62 / 10 |

Parallel steps (`Promise.all`) cost no extra jobs: one job per action in the batch and, at the end, no `lib:drive` (the last one to finish replays and advances), unless two finish simultaneously (one `lib:drive`).

## Offline and actions out of Shard cold start (0.10 PR 4b)

`packages/offline/bench/cold.ts` (node:sqlite, fake-indexeddb, in-memory TinyBase; before = `main` at `268a7f63`, on the same machine) and the test `packages/cli/test/lazy-actions.test.ts`:

| | before | after |
| --- | --- | --- |
| boot with 20 shards (5 queries × 50 rows): databases opened before `hello` | 21 | **1** |
| same: ms until `hello` can be sent / until 1st local result for a shard | 4.9 / 5.0 | **0.5 / 1.3** |
| `clear()`: databases on disk (main + shards) | 21 | **1** |
| burst of 40 queue puts + 40 removes: write transactions (SQLite, IndexedDB, TinyBase) | 80 | **2** |
| same, file-backed SQLite | 18.5 ms | **0.8 ms** |
| same value again (200 rows, N tabs), client objects / structured clone | 57 / 98 µs | **4.3** / 111 µs |
| bridge: burst of 20 updates, page→Worker / Worker→page messages | 20 / 21 | **1 / 2** |
| bridge: watched result (500 rows, 1 changed), Worker→page bytes | 102 KB | **404 B** |
| Worker with an actions-only module importing ~195 KiB: modules evaluated at startup | 896 KiB | **702 KiB** |

- **Per-shard lazy cold start:** `SqliteBackend.open()` reads only the main database (meta, queue, shard list), and `openShard()` loads a shard's records on first use. `hello` waits for load + clientId + queue: main DB only.
- **Empty shards:** a shard database with no records, rows, log, or pending items is deleted (`remove`; `unlink` on `opfs-sahpool`; `deleteDatabaseSync` on expo-sqlite). New databases use `auto_vacuum = INCREMENTAL` with an `incremental_vacuum(256)` every 32 commits that free pages; existing databases only change mode on `VACUUM` (contracts.md, "Offline").
- **Structural fingerprint:** 53-bit hash memoized per object (`WeakMap`) instead of `encodeJson` + hash; an equal fingerprint only skips the write after `sameValue` (full equality check, identity first). The structured-clone case (value from another tab) is ~13% more expensive (~16 µs for the full comparison, the price of ensuring a collision never skips a write); the common case (the client reuses unchanged row objects) drops 13×.
- **`batchPending`:** flushes the queue batch (the latest write for each mutation) in a single transaction on SQLite, IndexedDB, and TinyBase (one persister `save()`).
- **Bridge:** microtask batching in both directions (`batch` feature) and diffs on `watch` streams (re-running the store returns the same objects for rows it already read, so the diff is computed by reference identity).
- **Rows cached in the store LRU** (`maxCachedRows`, 50,000): `get` without hitting IndexedDB, identical objects across re-runs, and after reopening, the first server snapshot rewrites only the rows that changed (previously all of them, because row signatures only existed for writes in the current session). Descending IndexedDB scans run in a single request using `getAllRecords({ direction: "prev" })` (Chrome 141+), falling back to a cursor.
- **Actions out of cold start:** an `ember/*.ts` module containing only actions is loaded via `import()` (`lazyActions`); `examples/chat` does not have one (Worker unchanged); in the fixture, the module and SDK leave `index.js` (241 → 45 KiB) and the set evaluated by every isolate at startup (896 → 702 KiB, unminified).
- Unchanged (machine noise aside): burst of 20 changed queries, 10.1 → 2.6 ms (SQLite) and 2.0 → 1.4 ms (IndexedDB), same as 3B-1; bytes per patch over the bridge, ~300 B.

## Post-0.9.0: PR 3c (v0.10)

Measured in counter tests (workerd), before → after:

| Metric | Before | After | Test |
|---|---|---|---|
| Lease RPCs per Queue batch (11 action jobs across 2 shards) | 22 (one claim + one settle per message) | **4** (one `claimActionJobs` + one `settleActionJobs` per shard) | `runtime/test/lease-batch.test.ts` |
| Change log row for a commit with a 141 KB document | ~141 KB in `_ember_changes.changes` | **4 characters** (`null`: resume falls back to snapshot) | `runtime/test/change-log-cap.test.ts` |
| Rows written per commit, large vs. small document | 4 / 4 | 4 / 4 (unchanged: the cap cuts bytes, not rows) | same |
| Rows written per scheduled mutation job (schedule + run + settle) | 7.4 + maintenance DELETE | **6.4** with `retainMs: 0`, nothing left for maintenance | `runtime/test/job-retain.test.ts` |
| Anonymous `GET /api/query/<fn>` for a query with `cache`, fresh copy | 1 RPC to the shard (DO request + rows read) | **0** (served from `caches.default`) | `runtime/test/http-cache.test.ts` |

## Scale harness (#233, local, 1/1000): baseline

> **Baseline.** 3 runs per mode at commit `a7ea496d` (the head of PR #263, whose parent is `main` at `7bfc6587`, after #262 and #260 merged; runtime code identical to that `main`). Cells are the median, with the range (min–max) where it matters; every run is in the evidence. Command: `cd bench/megatenant && RUNS=3 bun run bench` (see the end of this section).

`bench/megatenant` loads the issue's megatenant shape at SCALE 1/1000, generated by `@freecorps/ember-testing/synthetic`: one org with customers, products, orders with 10–20 lines, invoices, stock movements and audit rows, about 1B rows at full size. It serves the app on Miniflare with DO SQLite on disk and imports through a batched loader mutation. Ids are kept, so storage is compact, as in a running app. The import is then checked against the generator: random orders with their lines are read back by id, and every tenant's dashboard aggregates are compared with sums over its generated documents. Synthetic data only.

Two layouts:
- `mega`: the org in one shard (`org:mega`), today's architecture.
- `spread`: the same shape and table sizes over 16 tenant shards. It is not the same rows: the generator draws per tenant.

Method:
- **Open loop.** Every operation in the mix and in the step load arrives at a fixed target rate, whatever the server does. Latency runs from each request's intended send time, so a slow server delays the schedule and the delay counts (no coordinated omission). Each stream reports achieved vs target. A stream is *saturated* when any of these holds (`saturatedBy` in the JSON names which):
  - it achieved under 95 % of its target;
  - it left requests unsent, or sent them over 100 ms late at p99;
  - its median request waited over 100 ms, i.e. the server queued the arrivals;
  - (steps) its p50 is over 5 × the lowest p50 among the steps no other criterion saturated (none: skipped);
  - the p50 of its last third is over 2 × the p50 of its first third (latency still rising).
- **The workload is drawn per arrival.** Each arrival of each stream has its own PRNG stream, seeded from (seed, stream, arrival), so the same seed sends the same operations whatever the timing. A post bills the order made by the create due 1 s earlier in the create stream's schedule, waiting for it if it is not sent yet or still in flight. During the window's first second, or when that create was not sent or failed, it bills a seed order the import did not invoice.
- **Mix:** 30 s at fixed rates, all streams concurrent:
  - order create: 150/s, each with ≈15 lines, a stock reserve per line and an audit row (32 documents and 15 counter increments in one transaction);
  - invoice post: 75/s;
  - `paginate` pages: 40/s;
  - dashboard aggregates: 20/s;
  - 50 board subscribers, 5 on each of 10 watched boards in both layouts, with patch latency measured from the create's intended send time.
- **Idle window:** 10 s after the mix with the same counter polling and no load. It measures the server's background CPU.
- **Step load:** order creates alone at 100, 200, 400 and 800/s, 10 s each. Server CPU per create is reported net of the idle rate: (window CPU − idle CPU rate × window time) ÷ creates. The *marginal* CPU per create is the rise in CPU rate over the rise in create rate from the step below. The raw figure, process CPU ÷ creates, includes background and is in the evidence.
- **The import is closed loop:** 500-document batches, 8 in flight. Its rate is a throughput, not a latency under load.
- **Percentiles** are nearest-rank. Error latencies are recorded apart, and every run here had 0 errors.
- **Validity.** A run is valid only with no error, every patch delivered, no WebSocket opened inside a measured window, and no shard instance restarted. Before each window, every client that uses WebSockets subscribes once on every shard the window uses and waits until that shard's connection is open (`ready`). `httpFirst` is off, so the first result comes over the socket. Each warm-up attempt times out after 10 s and is retried up to 3 times. Every WebSocket the clients open is counted; HTTP keep-alive connections (the one-shot queries) are not. The loader and the mix's clients are closed after their phase. The engine counters (`inspect`) are sampled every second through each window, and a counter going backwards is a restart. The polling also keeps idle shards from being evicted by workerd mid-window, and its own reads are included in the counters. A run that throws is recorded as not valid with the phases it had measured, the next one still runs, and `run.ts` exits non-zero. Medians and ranges cover the valid runs only ("n valid of N").
- **Server CPU** is the workerd process tree's. Client CPU is the harness's own. CPU is null (never 0) when it cannot be read.

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| valid runs | 3 of 3 | 3 of 3 |
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s (closed loop: 500-doc batches, 8 in flight) | 44,386 (43,246–44,778) | 54,963 (53,982–55,259) |
| import batch p50 / p99 ms | 64.3 / 227 (225–244) | 64.1 / 122 (119–125) |
| import: process CPU ÷ rows, µs (includes background) | 21 | 18 |
| DO rows written per document loaded | 2.37 | 2.37 |
| DO size (status / SQLite files on disk) | 387 / 397 MiB | 389 / 452 MiB |
| mix: order create (≈15 lines + stock reserve), achieved / target per s, p50 / p99 ms | 150 / 150, 3.7 / 13.7 | 150 / 150, 3.4 / 11.3 (10.2–18.9) |
| mix: invoice post, achieved / target per s, p50 / p99 ms | 75 / 75, 1.2 / 12.9 | 75 / 75, 1.1 / 9.3 (8.6–18.7) |
| mix: paginate page (50), achieved / target per s, p50 / p99 ms | 40 / 40, 2.1 / 14.9 | 40 / 40, 1.9 / 12.7 (10.5–20.4) |
| mix: dashboard aggregates, achieved / target per s, p50 / p99 ms | 20 / 20, 2.6 / 14.8 | 20 / 20, 2.1 / 12.1 (11.8–20.4) |
| mix: invoices actually posted per s | 74.5 | 74.6 |
| mix: board patch p50 / p99 ms (delivered ÷ expected) | 3.6 / 13.5 (1) | 3.6 / 13.0 (1) |
| mix: server / client CPU % | 47 / 7 | 44 / 5 |
| idle window (polling only): server CPU % | 0 | 1 |
| step 100/s: achieved creates/s, p50 / p99 ms | 100, 5.0 / 17.6 | 100, 5.1 / 14.5 |
| step 200/s: achieved creates/s, p50 / p99 ms | 200, 3.4 / 12.8 | 200, 3.4 / 12.2 |
| step 400/s: achieved creates/s, p50 / p99 ms | 400, 2.9 / 16.9 (13.5–29.0) | 400, 2.3 / 25.1 (16.9–44.9) |
| step 800/s: achieved creates/s, p50 / p99 ms | 795, 85 (83–101) / 168 (136–256), saturated in 3 of 3 runs | 792, 120 (113–143) / 194 (192–238), saturated in 3 of 3 runs |
| server CPU % per step, 100 → 800/s | 34 → 46 → 66 → 88 | 34 → 47 → 59 → 93 |
| server CPU µs per create, net of idle, 100 → 800/s | 3,340 → 2,260 → 1,645 → 1,105 | 3,300 → 2,275 → 1,438 → 1,157 |
| marginal server CPU µs per extra create, 100→200, 200→400, 400→800/s (the last a lower bound: saturated step) | 1,196, 1,030, ≥ 563 | 1,221, 595, ≥ 874 |
| creates per write batch, 100 → 800/s | 1 → 1.07 → 1.25 → 24.6 | 1 → 1 → 1.01 → 2.59 |
| DO rows written per create (step load) | 97.1–98 | 97.4–98 |

Run: commit `a7ea496d` with a clean tree, 2026-12-06, Apple M3 (8 cores, 16 GiB), macOS (Darwin 27.2.0), bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta. Alone under the heavy lock, seed 233, ids end 2026-12-06T00:00:00.000Z. The 1-minute load average before the six runs was 3.01, 1.68, 0.96, 1.67, 1.59 and 1.49 (other agents' targeted tests were running outside the lock before the first one). The whole run took 627 s. All six runs are valid: 0 errors in every phase, every patch delivered, 0 WebSockets opened inside any measured window. Every 800/s step is saturated by the relative criterion (p50 over 5 × the 400/s step's), and in 4 of the 6 runs also by the 100 ms median. Raw numbers are in `bench/megatenant/evidence/megatenant.{json,md,txt}`: every run, the SQL statements and rows by kind for every window, send lag, error latencies, the latency trend per stream, WebSockets per window, the options and the shape config.

What the baseline shows:

- **At the mix rates, both layouts kept every target in every run.**
  - p99 was at most 14.9 ms (mega) and 20.4 ms (spread, worst run) for every operation.
  - Every patch was delivered.
  - The server used 44–47 % of a core.
- **Step load (order creates alone):**
  - Up to 400/s, both layouts kept the rate with a median of at most 5.1 ms. The 400/s tail is noisy: p99 ranged 13.5–29.0 ms (mega) and 16.9–44.9 ms (spread) across runs.
  - At 800/s, both achieved 792–795/s but queued, with the server at 88–93 % CPU: median 85 ms (mega) and 120 ms (spread). The ranges do not overlap (83–101 vs 113–143 ms), so locally, at that point, one shard queues less than 16 shards sharing the same process.
  - In this local setup, the ceiling for these 32-document creates is therefore between 400 and 800/s in both layouts.
- **Server CPU per create falls as the rate rises, in both layouts: 3.30–3.34 ms at 100/s, 1.11–1.16 ms at 800/s, net of idle.**
  - Background does not explain it: the idle window used 0–1 % of a core.
  - CPU per create does not track batching: in `spread`, writes stayed at about one create per batch up to 400/s (1.01), yet CPU per create fell from 3,300 to 1,438 µs. At 800/s, `mega` packed 24.6 creates per batch and `spread` 2.59, at similar CPU per create (1,105 vs 1,157 µs).
  - Each extra create cost 563–1,221 µs of CPU on the margin, below the average cost at the step below. The 400→800/s figures are lower bounds (saturated step).
  - A create writes about 97–98 DO rows: 32 documents with their index entries, the 15 product counters and the aggregates.
- **The import writes 2.37 DO rows per document in both layouts** (the document plus its index entries).
  - Throughput was 44.4k rows/s (mega) and 55.0k rows/s (spread), closed loop; the ranges do not overlap.
  - Batch p99 was 227 ms (mega) and 122 ms (spread): one shard's batches queue behind each other, 16 shards' do not.

Caveats:

- **Locally, the server is one workerd process: about one core, shared by all 16 shards.** So `spread` vs `mega` measures per-shard overhead here, not parallelism. On Cloudflare, each shard is its own DO. Parallelism and the per-DO ceiling are for the deployed runs of #233.
- **Server CPU is CPU time, not cycles.** On the M3, frequency scaling, and whether workerd ran on performance or efficiency cores, change how much work a CPU-second does. So the per-create CPU figures, and their fall with the rate, can move with the machine's state as well as with the work. Three runs on one machine cannot separate the two.
- **Local latencies are a floor, not production latencies.** Local DO SQLite does not wait for production's durable flush, which is about 25–30 ms per write (see "End-to-end" above and `spikes/remote/perf-remote.md`).
- **Subscriber fan-out differs between the layouts.** Both have 5 watchers on each of 10 watched boards.
  - In `mega`, those 10 boards are all the boards, so every create reaches 5 subscribers: 22,500 patches.
  - In `spread`, they are 10 of 160 boards, so 5.5 % of the creates reach subscribers: 1,240 patches.
  - The patch latencies compare per patch, not the total fan-out cost.
- **A restart between phases is not sampled.** The counters are polled only inside measured windows, not during the spot checks, the dashboard comparison or the subscriber setup. Each window starts from fresh samples, so its deltas stay right, but a shard evicted in between starts that window cold.
- **Replaying a run:** `IDS_END` (recorded in the evidence) reproduces the ids. The oldest id is `IDS_END` − 7 days and the engine accepts ids up to 30 days old, so a replay works for about 23 days after the original run, not 30.
- **Assumptions, not measured customer data** (listed in the header of `bench/megatenant/shape.ts`):
  - audit at 50M rows, which brings the full size near the issue's ~1B rows;
  - Zipf 1.1 for customer references and 1.0 for product references, each scattered over the table;
  - uniform picks of tenants, customers, products and boards by the workload;
  - an order's line count and total, and an invoice's amount and dates, are independent draws. An invoice copies its order's customer, and an order has an invoice exactly when its status is `invoiced` or `shipped`;
  - the mix rates are chosen, below saturation.

```sh
cd bench/megatenant && bun run bench           # one pass of both modes (RUNS=1): about 3.5 min on an Apple M3, within the 10-minute criterion
cd bench/megatenant && RUNS=3 bun run bench    # the baseline above: 3 runs per mode, median and range: 627 s there
```

Run either one alone, under the heavy lock (`mkdir /tmp/ember-heavy.lock` with your shell's pid in it). `run.ts` warns when no lock is held, and refuses to start while the lock is held by a process that is not one of its ancestors.

## Storage: bytes per document (#251, local)

`bench/megatenant/storage.ts`: one tenant's table of 50,000 rows with 14 indexes, 12 of them led by the shard field, loaded through the engine on `node:sqlite` in each storage format. SQLite's files are the same as in a Durable Object, so the bytes carry over. The times are the engine's alone, in memory: compare them with each other. Full table, per index: [evidence/storage.md](../bench/megatenant/evidence/storage.md).

| 50k rows, commit `b9d198025`, Apple M3, median of 5 | compact 4 (new) | compact 4, without `.shard()` | compact 3 (older) | compact 2 (older still) | imported from Convex | imported, without `.shard()` | classic, Convex ids (older imports) |
|---|---|---|---|---|---|---|---|
| **bytes per document** | **1,133.7** | **2,160.8** | **3,692.5** | **3,692.5** | **1,185.1** | **2,208.3** | **3,680.3** |
| of that, the indexes' B-trees | 454.5 | 946.4 | 1,636.4 | 1,636.4 | 506.5 | 998.4 | 1,627.3 |
| index key columns, in the row | 231.5 | 639.5 | 1,238.1 | 1,283.1 | 231.5 | 639.5 | 1,254.5 |
| without the empty space of pages | 1,024.1 | 1,864.8 | 3,091.7 | 3,137.7 | 1,069.3 | 1,910 | 3,087.9 |
| **documents in 10 GB** (10^10 bytes) | **8.82 M** | **4.63 M** | **2.71 M** | **2.71 M** | **8.44 M** | **4.53 M** | **2.72 M** |
| insert, µs per document | 26 | 30.8 | 37.8 | 38.3 | 52.1 (importer) | 75.8 (importer) | 104.9 (importer) |
| `db.get` / `.unique()`, µs | 5.5 / 19.5 | 5.7 / 19.1 | 5.5 / 18.6 | 5.6 / 18.3 | 6.6 / 19.3 | 7.1 / 19.2 | 6.8 / 18.8 |
| `withIndex().take(50)`, µs | 122.8 | 122.5 | 121.4 | 121 | 122.7 | 122.8 | 119.1 |
| `paginate(50)` / the same page by its `endCursor`, µs | 144.5 / 139.1 | 146.1 / 140 | 142 / 132.9 | 140.7 / 132 | 143.8 / 137.7 | 146.5 / 141 | 138.8 / 130.3 |
| `patch` over 4 indexes, µs | 27.5 | 30.1 | 33 | 32.3 | 28.8 | 33.3 | 36 |

- **Format 4 holds 3.26 times the documents of format 3** in a `.shard()` table, and 1.71 times in another ([key-format-4.md](design/key-format-4.md)). An index entry leaves out the creation time and the id, 45 B in the row and about as much again in the B-tree, and the shard key that leads it, here 34 B twice (an id of 32 characters). The index on nothing but the shard key takes no bytes.
- **Imported documents take 3.1 times less room than before #216** in a `.shard()` table, 1.67 times less in another, and are imported in half the time and in 72% of it. Against new documents they cost 52 B more: the index of the ids that Convex made. `db.get` by such an id is as fast as in classic storage: 3% faster to 4% slower here, and 5% slower when the two take turns in one process. It takes 1.1 to 1.4 µs more than by an id of Ember, which says where its row is.
- **A page after a cursor is a little dearer in format 4**: 2 to 4%, and 5 to 9% from run to run for the page that a list on screen reads again, which has a cursor at each end (7 to 12 µs for 50 documents). `.unique()` is 2 to 7% dearer (about 1 µs). SQLite compares two columns at a cursor instead of one, and gives the cursor's own row, which is left out by its whole key. In workerd a read bills at most one row more than in format 3 for each statement (one for a page of this size; two with a range on `_creationTime` that has both ends), and never a group of equal keys (`packages/runtime/test/format-4-rows.test.ts`).
- **A table that `ember shards upgrade` took from format 3 to 4 is, byte for byte, as large as a new one**, and reads and writes at the same speed (commit `2a8d854c4`, columns "upgraded" of [the evidence](../bench/megatenant/evidence/storage.md)). The upgrade takes 18 to 20 µs per document in steps of at most 16 ms, writes 15 or 16 rows per document, and the database is at most 1.31 times as large meanwhile (1.59 without `.shard()`). `--dry-run` was within 5% of the real bytes.
- **Index keys took 7.4 times the rest of the row** in format 3, and take 1.8 times in format 4 (4.2 without `.shard()`): 455 B in B-trees and 232 B more as copies in the row, against 372 B for everything else in it.
- **Page fit hides small savings.** A 4 KiB page holds two of the older formats' rows, whether they have 1,624 or 1,670 bytes, so formats 2 and 3 cost the same here. Compare formats by the line without empty space too.
- **Classic was not larger than format 3 here**, against the 137 B per document that #216 measured on an older version. Its two additional indexes take 147 B (104 B in B-trees, 43 B in the row), and its other entries are smaller: ids 2 characters shorter, and a small `_rowid`, where compact storage has one of 8 bytes in every index entry.
- **Assumptions**: the shape is made up (`storage-shape.ts` lists what was picked). Another ratio of indexes to document gives another capacity.

### Full keys with native ids for the range preview (#225, local)

The [range design](design/ranges.md) keeps complete logical keys so two owners can later merge rows with the same creation time.
The classic import above changes the ids and the loading path. Here both layouts use the same native ids, shard key, batched
inserts and 14 declared indexes. Only the table layout changes. This measures the table and its indexes before the range
token index, forwarding, routing and extra runtime state.

On 2027-01-01, five interleaved runs per format at `569fe01048` on the same Apple M3, Node 24.22.1, in-memory SQLite 3.54.1.
Seed 251, 50,000 synthetic entries per run. All ten full readbacks returned the same count and `DocSetHash`. Bytes matched exactly
across repetitions. Each run timed 2,000 calls per operation, 500 for each pagination case, after a 10% warmup.
[All runs and hashes](../bench/megatenant/evidence/storage-native.json) · [Per-index bytes and timing ranges](../bench/megatenant/evidence/storage-native.md).

| Per document or call | Compact 4 | Classic with native ids |
|---|---:|---:|
| Allocated bytes including indexes | 1,133.7 | 3,711.5 |
| Key columns in the row, bytes | 231.5 | 1,283.1 |
| Index B-trees, bytes | 454.5 | 1,658.4 |
| Insert, median µs/doc in batches of 100 | 26.3 | 45.1 |
| Get, median p50 µs | 6.2 | 6.6 |
| Patch moving four indexes, median p50 µs | 28.4 | 34.0 |

Full keys and the extra indexes cost **3.27× the space** here. Insertion took 71% longer and the patch took 20% longer.
These are local engine times. The application's index mix, page occupancy and placement skew matter.
At this fixture's measured density, 1B rows would take at least 743 perfectly balanced classic ranges to keep each
strictly below 5 GB, versus 227 at the compact density. For a strict limit the minimum is `floor(1,000,000,000 × measured bytes per row / 5,000,000,000) + 1`. A 1,024-way split would average 3.62 GB of classic data per range
before other state. These are projections. The full workload and maximum range size remain [unmeasured](https://github.com/freecorps/ember/issues/283#issuecomment-8284621227).

### Full keys with an indexed root token (#225, local)

Heitor accepted the full-key cost above **only for the opt-in preview**. To isolate the token index, we
repeated the comparison with a third layout. All three use the same synthetic documents and supplied ids.
The local SQLite adapter wraps all three insert paths during loading. For the third, it computes
`groupToken(id)` and binds a 16-bit integer in the same INSERT. An additional SQLite B-tree indexes
that column. The adapter is removed before the read and patch timings. This measures the root-only
prototype, including the adapter's binding work. It excludes id generation, child placement, forwarding,
movement and RPCs. Repeat with the integrated write path before drawing conclusions about deployed costs.

On 2027-01-01 at `8f3c3a1a66` (base `6bd32a68a`), Apple M3, Node 24.22.1, SQLite 3.54.1 in memory.
At that commit, under the heavy lock, run `cd bench/megatenant && ROWS=50000 RUNS=5 SEED=251 FORMATS=compact4,classicNative,classicToken bun run bench:storage`.
Five interleaved rounds per layout. Each loaded 50,000 entries in batches of 100, then measured 2,000 calls
per operation (500 for each pagination case) after 10% warm-up. All 15 full readbacks matched by count
and `DocSetHash`. Each token scan checked all 50,000 rows through the index before and after patches.
[Raw rounds and p99s](../bench/megatenant/evidence/storage-token.json) · [All timings and index sizes](../bench/megatenant/evidence/storage-token.md).

| Per document or call | Format 4 | Full keys | Full keys and token index |
|---|---:|---:|---:|
| Allocated bytes | 1,133.7 | 3,711.5 | 3,723.4 |
| Row payload, bytes | 603.4 | 1,670.3 | 1,673.8 |
| Insert, median µs/doc (min–max) | 26.6 (25.6–27.6) | 44.8 (44.0–47.0) | 46.3 (46.1–47.2) |
| Get, median p50 µs (min–max) | 6.5 (6.0–6.6) | 6.8 (6.3–6.9) | 6.7 (6.5–6.8) |
| Patch, median p50 µs (min–max) | 29.7 (29.0–31.4) | 35.8 (34.7–37.9) | 35.6 (35.1–37.7) |

The token index added **11.96 allocated bytes per document** (0.32%, from unrounded totals).
The integer increased row payload by 3.5 bytes on average, fitting in previously unused table space.
Median insert time rose 3.3% versus full keys alone. Patch times overlapped, and those patches leave
the token unchanged. Against format 4, the indexed layout used **3.28× the space** with 74% higher
insert time and 20% higher patch time. At this density, 1B documents would require at least 745 perfectly
balanced ranges to stay strictly below 5 GB each. At 1,024 ranges the projected mean is 3.64 GB before
other state. Skew and the actual maximum remain [unmeasured](https://github.com/freecorps/ember/issues/283#issuecomment-8284621227).

### Indexed roots in the engine (#225, local)

On 2027-01-01 we replaced the prototype adapter with the engine's own insert on a fresh single-owner
database. We repeated the three-way experiment at `8325006565` (base `b31d490f2`) with the same
machine, in-memory SQLite, seed, supplied ids, 14 indexes, batch size, warm-up and sample counts.
All 15 readbacks agreed by count and `DocSetHash`. Every indexed run verified all 50,000 tokens before
and after patches. The three layouts allocated exactly the same bytes as in the prototype.
[Raw rounds and p99s](../bench/megatenant/evidence/storage-roots.json) · [Index sizes and timings](../bench/megatenant/evidence/storage-roots.md).

| Per document or call | Format 4 | Full keys | Indexed root engine |
|---|---:|---:|---:|
| Allocated bytes | 1,133.7 | 3,711.5 | 3,723.4 |
| Insert, median µs/doc (min–max) | 26.7 (26.0–26.9) | 45.2 (44.2–46.3) | 47.8 (46.4–49.0) |
| Get, median p50 µs (min–max) | 6.0 (5.9–6.6) | 6.4 (6.2–7.2) | 9.1 (8.8–9.4) |
| Patch, median p50 µs (min–max) | 28.0 (27.1–30.8) | 33.9 (33.5–35.0) | 33.9 (33.6–35.0) |
| Take 50, median p50 µs (min–max) | 121.8 (121.5–125.2) | 117.5 (117.3–118.7) | 188.1 (187.7–188.5) |

Against format 4 the root engine used **3.28× the space**. Median insert time rose 79% and patch p50
rose 21%. Against ordinary full keys the corresponding changes were +5.8% and 0% at displayed precision.
The prototype measured +3.3% on insert. The root engine also runs the range SQL checks and detaches
object answers before they leave the call. The first three layouts alone cannot separate that work
from the cost of the token.

At `a84356c7a1` we added a fourth path, the same classic table with range SQL refusal enabled and
no token. All 20 runs passed the same checks. The control had byte-for-byte identical size measurements
to ordinary classic tables. Its median get p50 increased from 6.2 to 8.9 µs and take(50) from 118.3 to
187.6 µs. With the token those times were 8.8 and 188.0 µs, within the control's run-to-run variation
for take(50) and with overlapping ranges for get. The read cost is already visible without the token.
This comparison includes the whole range call path and does not time answer copying in isolation.
The guarded insert medians were 46.0 µs without the token and 46.7 µs with it.
[Control rounds and p99s](../bench/megatenant/evidence/storage-guard.json) · [All timings](../bench/megatenant/evidence/storage-guard.md).

To reproduce, take the heavy lock for each run separately. From `bench/megatenant` at the indicated
commit, use the first command for the three-way comparison and the second for the control.

```sh
ROWS=50000 RUNS=5 SEED=251 FORMATS=compact4,classicNative,classicToken bun run bench:storage
ROWS=50000 RUNS=5 SEED=251 FORMATS=compact4,classicNative,classicGuard,classicToken bun run bench:storage
```

These local timings exclude id generation, child placement, movement, RPCs and coordinator work.
The projected minimum of 745 balanced ranges above is unchanged. No billion-row workload ran.

### Direct point calls on fixed root ranges (#225, local)

In each range run, **99,998 of 100,000 operations** used one owner RPC and no directory RPC.
The first get filled the Worker cache with one directory read before calling the owner.
Before patch 25,001 we advanced its owner's epoch in place. The owner refused the old route
before execution, the Worker read the directory again and one retry applied the increment.
Counting both exceptions against the hit rate gives 99.998% in every run (median and worst).
Every other get and patch took one call. The ordinary engine used one call throughout.

| Path | Direct calls (%) | Owner RPCs | Directory RPCs | Elapsed seconds, median (worst) |
|---|---:|---:|---:|---:|
| Ordinary compact engine | 100 | 100,000 | 0 | 6.474 (6.601) |
| 1 fixed owner | 99.998 | 100,001 | 2 | 7.222 (7.310) |
| 4 fixed owners | 99.998 | 100,001 | 2 | 7.390 (7.431) |
| 64 fixed owners | 99.998 | 100,001 | 2 | 7.849 (7.865) |

[All twelve runs](../bench/megatenant/evidence/points.json) on 2027-01-01 at `dc6205a0e`
(base `fea145855`), Apple M3, Node 24.22.1, Miniflare 5.20261103.0-beta, workerd 1.20261103.1.
Run `cd bench/megatenant && bun run bench:points` under the heavy lock. One bundle, fresh local
Worker and DO SQLite stores per run, seeds 225000–225002 in matched rounds, reverse order in round two.
Get then increment by patch, cycling over 1,024 seeded native roots with distinct microseconds in one
tenant. Each run checked every reply and route, reconciled the recipients' counters, and verified row
counts and all final values. Zero failed operations or duplicate effects. Only owner and directory
bindings exist in this fixture, so singleton traffic is zero by construction.

Counts per run were identical for each path. Host elapsed time includes 400 batches of 250 serial
operations, validation in the loop and the two epoch control calls on range paths. Setup and final
verification are outside the timer. All three kinds of auxiliary RPC are separate from the table's
traffic counts. The range medians took 12–21% longer than the control. This includes the different
storage layout, admission and routing. It does not isolate any one cost or measure production latency.

This exercises internal direct routing on a hot tenant. Public opt-in, auth, socket forwarding,
foreign ids, multi-tenant eviction, online movement and the forced runtime suite remain unproven.

#### Point calls with retained patch results

Across three matched rounds, every range run served **19,998 of 20,000** initial operations
with one owner call and no directory read (99.99%). The first get filled the cache. Before
patch 5,001 the fixture advanced the target epoch in place. The old route produced one
write-free refusal, one refresh and one successful retry. Each of the 10,000 subsequent
patch replays used one owner call and returned the original bytes without executing the
mutation or writing any rows, including guard rows. That totals 30,001 owner and two
directory calls per range run. The ordinary control used 30,000 owner calls.

| Path | Get/patch, ms | Paired time vs control | Replay, ms | Paired time vs control |
|---|---:|---:|---:|---:|
| Ordinary compact engine + direct SQL | 1,555 (1,568) | 1.00× | 361 (366) | 1.00× |
| 1 fixed owner | 1,755 (1,785) | 1.13× (1.15×) | 473 (494) | 1.31× (1.35×) |
| 4 fixed owners | 1,810 (1,826) | 1.16× (1.17×) | 480 (505) | 1.34× (1.40×) |
| 64 fixed owners | 2,045 (2,051) | 1.30× (1.32×) | 507 (526) | 1.39× (1.46×) |

Medians with maxima in parentheses. Each ratio divides times for the same seed before
aggregation. [Raw runs](../bench/megatenant/evidence/points-retained.json) on 2027-01-02 at
`ba666594a` (packages at `531b24958`), Apple M3, Node 24.22.1, Miniflare 5.20261103.0-beta,
workerd 1.20261103.1. Run `cd bench/megatenant && bun run bench:points --retained` under
the heavy lock. Same seeds, path order and fresh stores as above. Host time includes
serial calls in batches of 250, per-call validation and the two epoch control calls on
the range paths. Setup and final audits are separate.

Each get precedes an increment, cycling over 1,024 roots. Replays repeat those patch
requests in order after the entire first pass, so 8,976 answers per run predate later
edits to their document. The fixture checks each route and response, reconciles sends
with per-owner execution, refusal and replay counts, and audits every final value.
The control uses the two ordinary SQL tables below. The range path uses the internal
dispatcher, owner admission and guarded result storage. Both use one user and client
and a fixed retention clock. There is no rotation, socket ring or actual network loss.

This shorter trace met the local call target. The 100,000-operation runs above omit
result retention. Elapsed time exceeded the control in both retained phases. The
mixed phase combines reads and writes and cannot isolate patch cost. Keep cost parity
open before public activation. This adds no coverage of live movement, multi-tenant
cache pressure or the public transport.

#### Registered query and retained patch on the same cache

A separate [correctness test](../bench/megatenant/test/points.test.ts) routes the registered
query from its tagged arguments through the [one-shot dispatcher](design/ranges.md#one-shot-native-root-queries).
The earlier timing trials above supply the read token in the fixture. Their times do not cover
the new query path, which checks the storage layout on every admitted read.

On 2027-01-02 one local Miniflare run (seed 225000, four fixed ranges) served **4,093 of 4,096**
initial operations with one owner RPC and no directory call (99.93%). The first query loaded
the map. Halfway through, the fixture advanced one owner's epoch immediately before a query
and again before the patch of the same document. The query used epochs 1 and 2, then the
patch used 2 and 3, with matching map versions. Each stale call got one refusal, one directory
read and one successful retry. All 2,048 patch replays needed one owner call each.

The Worker and recipients agreed on 6,146 owner calls and three directory reads. Setup, four
control calls and final audits are separate. The test checked 2,048 query handler executions,
all original and replayed answers, zero application and guard writes on queries, refusals and
replay, and all 1,024 final rows. Run `cd bench/megatenant && bunx vitest run test/points.test.ts`.
The fixture supplies one verified user. Public transport, real authentication, competing tenants,
live moves and performance parity remain open.

#### Private RPC on fixed roots

On 2027-01-02 the [point test](../bench/megatenant/test/points.test.ts) repeated the
[#1265 trace](#registered-query-and-retained-patch-on-the-same-cache) through
[private RPC](design/ranges.md#private-rpc-on-fixed-intervals) for both registered
functions. One fresh local Miniflare instance per size on Apple M3, Darwin 27.2.0
arm64, Node 24.22.1, Miniflare 5.20261103.0-beta, workerd 1.20261103.1.
Run `cd bench/megatenant && bunx vitest run test/points.test.ts --bail 1`.

| Fixed owners | Direct gets / 2,048 | Direct patches / 2,048 | Direct replays / 2,048 | Owner calls | Directory calls |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2,046 | 2,047 | 2,048 | 6,146 | 3 |
| 4 | 2,046 | 2,047 | 2,048 | 6,146 | 3 |
| 64 | 2,046 | 2,047 | 2,048 | 6,146 | 3 |

Each run used seed 225000 and matched the earlier four-owner result of
4,093/4,096 direct calls (99.93%) before replay. Include the cold read and
both stale calls in that denominator. A stale get and then a stale patch each
needed one directory refresh and one retry. The two Worker snapshots agreed
with the observed sends and the objects' counters. The Worker verified and
authorized 6,144 logical requests and the owners did so for every delivery,
including the two refusals. All 1,024 final values and replay answers matched.
Queries, refusals and replays wrote zero rows including guard writes.

Setup and audit each added one call per owner and one to the directory.
Four control calls advanced the epochs and map versions. These counts cover
serial traffic with one synthetic credential and a fixed clock. They do not
measure throughput, latency, production authentication, fleet cache behavior
or online movement.

#### Bound Worker point calls on resident objects

The [local trace](../bench/megatenant/points/worker.ts) uses the
[bound Worker](design/ranges.md#binding-the-private-objects) and observes
the actual namespace, location hint, physical destinations and RPC order.
Each run starts with a fresh Miniflare instance, empty Worker map cache
and 1,024 documents. Alternate 50,000 gets with 50,000 patches, then
replay every patch. Seeds 225000, 225001 and 225002 use the same bundle
for the ordinary control and 1, 4 and 64 fixed owners. Reverse the order
in round two. The [raw results](../bench/megatenant/evidence/points-bound.json)
include both Worker snapshots for each split run.

Every split run served **99,997 of 100,000** initial calls directly
(99.997%, both median and worst). Each of 49,998 direct gets and 49,999
direct patches used one owner RPC. The cold get loaded the directory.
A stale get and a stale patch each needed one refresh and one retry.
All 50,000 replays per run used one owner RPC and returned the original
bytes without writing rows or running the handler again. That makes
150,002 owner and three directory calls per split run. The Worker
snapshots matched the observed paths and recipient counts. All final
values matched. No singleton was available to the fixture.

| Path | Get/patch, ms | Replay, ms |
|---|---:|---:|
| Ordinary control | 7,606 (7,728) | 1,763 (1,813) |
| 1 fixed owner | 15,727 (15,757) | 3,545 (3,564) |
| 4 fixed owners | 15,962 (16,047) | 3,585 (3,613) |
| 64 fixed owners | 16,463 (16,503) | 3,632 (3,644) |

Times in milliseconds for each phase, median (maximum) across three runs.
Both phases include host batch calls and checks inside the trace.
The initial split phase also includes four epoch control calls. Setup and final audit each make one
call per owner plus one per directory outside the timers. The ordinary
control uses the compact engine and direct SQL retention. Only the split
runs verify a synthetic credential at both ends and dispatch both
registered functions. The times describe these different paths. They
cannot isolate routing overhead or establish write latency parity.

The first experiment at `c19097550` stopped at seed 225000 with one
owner. The directory had restarted before the final audit and lost its
counters. Discard that attempt including its ordinary control. In the
reported runs the [harness](../bench/megatenant/points.ts) sets Miniflare's
`unsafePreventEviction` on the local namespace for all four paths. It
adds no keepalive RPCs. A restart, missing call, wrong result or mismatched
counter still invalidates the run. Eviction is tested
[separately](design/ranges.md#reopening-after-eviction).

Run `cd bench/megatenant && bun run bench:points --bound` under the heavy
lock. Measured on 2027-01-02 at `0ec520c8a` (runtime `2250ce690`) on
Apple M3, Darwin 27.2.0 arm64, Node 24.22.1, Miniflare 5.20261103.0-beta, workerd 1.20261103.1. These serial calls use a fixed clock and instrumented
SQLite recipients. Fleet cache churn, old sockets, foreign ids, production
authorization, online moves and public routing remain unmeasured here.

### Direct mutation results on a static owner (#225, local)

The [internal adapter](design/ranges.md#direct-outcome-retention-experiment) missed parity
with the ordinary SQL control. Median database growth per answer rose **19%**, write time
**54%** and replay time **170%**. Every reply matched the expected document id and effect
number. Replaying all 20,000 calls added zero effects and wrote zero rows in each run.

| Measurement | Ordinary SQL control | Static range |
|---|---:|---:|
| Database growth, bytes per result | 123.49 (123.49) | 146.84 (147.66) |
| 20,000 effects with direct inserts, ms | 467.60 (492.68) | 719.13 (723.96) |
| 20,000 replays, ms | 159.51 (166.30) | 430.52 (438.29) |
| First new effect expiring 10,000 results, ms | 1.22 (1.36) | 1.37 (1.51) |
| 20,000 standalone schema inspections, ms | — | 239.68 (241.50) |
| First new effect after four windows, ms | — | 0.84 (1.07) |

Medians with maxima in parentheses, five matched rounds on 2027-01-02. See the
[raw measurements](../bench/megatenant/evidence/outcomes.json) at `9d82cbb0f`, same
packages as `bf5905678`. Apple M3, Node 24.22.1, Miniflare 5.20261103.0-beta,
workerd 1.20261103.1. Run `cd bench/megatenant && bun run bench:outcomes` under the
heavy lock. Seeds 225000–225004, reversing path order every other round. Each path
gets a fresh local Worker and SQLite object. The two paths use the same 64 synthetic
users, 128 client ids and 20,000 native document ids as encoded mutation ids.
A guarded counter increment returns the id and new count. Insert 10,000 results
per simulated week, replay both weeks, then reuse the first expired id. The range
also jumps from generation 4 to 8 and replaces both tables. Each path verifies
generation numbers and row counts, the durable counter and every reply.

Growth uses the difference in DO database size between setup and the two full tables.
The ordinary control uses the direct generation table layout and lookup SQL from
`shard.ts`, with both generations known. It rotates synchronously at the boundary
without maintaining the shard's metadata. The range path includes owner admission,
schema validation, the tenant and generation in its key, and a stored token. It reads
both live tables to detect duplicates. The control stops at the first hit. The timed
write phase includes the first rotation of an empty predecessor. Each path wrote
40,002 rows plus 40,000 guard rows. Replay took 30,000 statements and 20,000 row
reads on the control versus 80,000 statements and 180,000 row reads on the range.

A separate loop through the range schema check and generation plan took 140,000 row
reads on this small schema. Its time was close to the extra write time, but the
standalone loop cannot attribute the whole difference. Test reducing repeated work
while preserving rejection of damaged tables and unexpected triggers before enabling
the public path. The host timed batches of 250 calls including local dispatch and
validation. Each final rotation was one dispatch per round. These samples do not
establish tail latency, production throughput or the cost of a full mutation. They
exclude application handlers, the socket ring, acknowledgements and network traffic.

#### Combined result lookup

One `UNION ALL` reads both live generations and keeps identical duplicates visible.
The driver now returns arrays for schema and result rows. In five matched rounds
this reduced median time for 20,000 writes by **5.1%** and for 20,000 replays by
**9.6%** against the previous range adapter. Both times improved in every round.
The cost gap to the SQL control remains open (+47% for writes, 2.46× for replay,
+19% for database growth). No ordinary shard uses the range lookup.

| Local time in ms, median (maximum) | Ordinary SQL | Previous range | Combined lookup |
|---|---:|---:|---:|
| 20,000 effects with inserts | 463.10 (479.99) | 718.09 (747.37) | 681.15 (693.32) |
| 20,000 replays | 158.51 (163.40) | 430.82 (437.43) | 389.39 (391.69) |
| 20,000 schema inspections | — | 235.47 (239.42) | 232.82 (235.68) |
| One effect expiring 10,000 results | 1.23 (1.35) | 1.44 (1.47) | 1.47 (1.51) |
| One effect after four windows | — | 0.84 (0.87) | 0.89 (0.94) |

[All 15 samples](../bench/megatenant/evidence/outcomes-lookup.json), 2027-01-02,
same workload, machine and software as above. At `176e7e0b0` in a checkout with
`5b84b0f25` available, run `cd bench/megatenant && bun run bench:outcomes --lookup`
under the heavy lock. The runner builds the previous adapter from that base in the
same fixture and rejects other changes to package code or the lockfile. Order was
control, previous, combined for even seeds and the reverse for odd seeds.

The two adapters produced identical database sizes, effect counts, row reads and
row writes for each seed. All 300,000 replays returned the expected bytes without
writes. Range replays took 60,000 statements instead of 80,000. The write phase
saved 19,999 statements because one call found only one live table. Standalone
schema inspection still accounts for 140,000 row reads in this small database.
Both final single-call rotations had slightly higher median times. Five individual
dispatches per case are insufficient to establish a change in rollover latency.

#### Validate outcome definitions in SQLite

The owner now compares each stored definition inside SQLite. It returns only a
table name for an exact match and a null for a mismatch. An unexpected trigger
still stops the call. The two prefix patterns are constant parts of the query.
Nothing about the database is cached between calls.

| Local time in ms, median (maximum) | Ordinary SQL | Combined lookup | SQLite check |
|---|---:|---:|---:|
| 20,000 effects with inserts | 458.00 (475.11) | 679.46 (692.57) | 543.88 (550.28) |
| 20,000 replays | 154.52 (166.22) | 381.97 (394.55) | 266.96 (274.43) |
| 20,000 schema inspections | — | 227.10 (240.39) | 112.16 (115.57) |
| One effect expiring 10,000 results | 1.10 (1.38) | 1.32 (1.57) | 1.35 (1.43) |
| One effect after four windows | — | 0.76 (0.89) | 0.76 (0.87) |

[All 15 samples](../bench/megatenant/evidence/outcomes-schema.json), 2027-01-02,
same local fixture, environment, seeds and alternating order as the combined
lookup comparison. At `f8f82a2f9` with base `f4e84d9b7` available, run
`cd bench/megatenant && bun run bench:outcomes --schema` under the heavy lock.
The previous range path is the combined lookup. The comparison measures the
definition check and the fixed patterns together.

Against that base, median schema inspection time fell **50.6%**, write time
**20.0%** and replay time **30.1%**. Both range paths had identical database
sizes, statement counts, row reads and writes for each matched seed. Inspection
still read 140,000 rows for 20,000 calls on this small schema. Every replay
returned the expected answer with zero writes. Single-call samples do not
establish a change in rotation latency.

Ordinary SQL parity remains open. Growth was 146.84 versus 123.49 bytes per
answer (+19%). Writes took 19% longer and replay took 1.73× as long. The control
still excludes ordinary metadata maintenance, and neither path measures a full
application mutation, sockets or network traffic.

### Catalog reservations for split tenants (#225, local)

A separate [reservation](design/ranges.md#when-the-catalog-can-admit-a-first-creation)
protects the name if the registration row disappears. In the compact prototype the median
cost rose by **85.93 bytes per logical name** (+67%). Both prototypes fit below the
[7 GB catalog alert](design/catalog.md#2-bucket-layout) in the 100M-name projection.
At 1B names, text exceeds even 10 GB and compact leaves just 284 MB below the alert in
the worst run, before other uses of the bucket.

| Layout | Measured B/name | Projected MB/bucket, 100M names | Projected GB/bucket, 1B names |
|---|---:|---:|---:|
| Ordinary #218 | 128.37 (129.02) | 401 (403) | 4.01 (4.03) |
| Text pair | 439.62 (440.20) | 1,374 (1,376) | 13.74 (13.76) |
| Compact pair | 214.30 (214.92) | 670 (672) | 6.70 (6.72) |

Each cell gives the median and maximum in parentheses. Projections multiply the unrounded
bytes per name by the logical population divided evenly over 32 buckets, in decimal units.
They exclude skew, reports in flight, other namespaces, per-bucket counters and recovery
space. Neither population was loaded. A tenant with 1B documents still has one logical name.

[All nine runs](../bench/megatenant/evidence/catalog.json) on 2027-01-02 UTC at
`acc7a1461` (base `1fb167f3f`), Apple M3, Node 24.22.1, SQLite 3.54.1.
Run `cd bench/megatenant && bun run bench:catalog` under the heavy lock. Each run uses a
fresh in-memory database with 100,000 fully reported `org` registrations, 26-byte ULID keys,
the size index and 32 schema versions. Three shuffled insertion orders (seeds 225000–225002),
rotating the layout order. Every registration and reservation matched the generated input.
The size index used the same bytes for a given seed. The sum of all B-tree sizes from
`dbstat` matched the page count times page size, including the schema dictionary and SQLite
metadata. These are storage measurements only. No RPC or write latency was measured.

Both prototypes repeat the immutable creation identity on the registration and a separate
reservation. Text stores the UUID, 64-character schema version and plan name. Compact uses
16 UUID bytes, a reference to the initial version in the same dictionary as reports and an
integer plan. Every report names a different version from the one at creation. Both compact
copies depend on the same dictionary. The verifier has the original input and detects missing
or reassigned entries. A deployed reader would need an independent integrity check.
These experiments cover homogeneous buckets only.

### Mixed catalog buckets (#225, local)

With one in ten names split, keeping both creation records in separate tables cost
**1.97 more bytes per logical name** at the median than putting one copy on the
registration. The separate tables left the registration tree the same size as #218
in every matched run. With no split names they cost just two empty pages (8,192 bytes)
in this fixture. The nullable column increased the median by 1.84 bytes per name even
when every value was null.

| Split share | Layout | Measured B/name | Projected MB/bucket, 100M names | Projected GB/bucket, 1B names |
|---|---|---:|---:|---:|
| 0% | Ordinary | 128.37 (129.02) | 401 (403) | 4.01 (4.03) |
| 0% | Inline | 130.21 (130.33) | 407 (407) | 4.07 (4.07) |
| 0% | Separate | 128.45 (129.11) | 401 (403) | 4.01 (4.03) |
| 10% | Ordinary | 128.45 (128.94) | 401 (403) | 4.01 (4.03) |
| 10% | Inline | 145.98 (146.10) | 456 (457) | 4.56 (4.57) |
| 10% | Separate | 147.95 (148.28) | 462 (463) | 4.62 (4.63) |
| 100% | Ordinary | 128.37 (129.02) | 401 (403) | 4.01 (4.03) |
| 100% | Inline | 286.06 (286.23) | 894 (894) | 8.94 (8.94) |
| 100% | Separate | 320.27 (321.13) | 1,001 (1,004) | 10.01 (10.04) |

Median (maximum) over three rounds. Projections use unrounded bytes per name and an even
distribution across 32 buckets in decimal units. The worst projection at 100M names stays
below the [7 GB alert](design/catalog.md#2-bucket-layout). At **1B names, all split**, both
cross the alert and separate tables exceed 10 GB. Allow for skew, other bucket data and recovery
space before choosing the bucket count. These are projections for logical names. A tenant
with 1B documents contributes one name.

[All 27 runs](../bench/megatenant/evidence/catalog-mixed.json) on 2027-01-02 UTC at
`fb565d47e` (base `bd7e4e432`), Apple M3, Node 24.22.1, SQLite 3.54.1.
Run `cd bench/megatenant && bun run bench:catalog --mixed` under the heavy lock.
Each run starts with a fresh in-memory database and the same 100,000 fully reported
registrations as the earlier test, rotating the three layouts for seeds 225000–225002.
The share selects the `org` kind. At 10% that is every tenth name before shuffling.
The remaining `usr` names are of an unenrolled kind. The ordinary control stores both
kinds as #218 does today. Each prototype stores two independent copies for each `org`
name, one byte for the plan, 16 for the UUID and 32 for the original schema digest.
Inline uses a nullable column and a reservation table. Separate uses two tables keyed
by kind and key. Neither copy depends on the report dictionary.

All 2.7M registrations and 660,000 pairs matched their inputs. The size index matched
across layouts for each share and seed. Page totals matched `dbstat`. The 100% control
also reproduced the earlier ordinary page totals. [Small tests](../bench/megatenant/test/catalog.test.ts)
cover adding storage to populated tables, the old insert, changed reports, dictionary reuse
and damaged copies. No existing names of a newly enrolled kind were backfilled. This does
not measure their reservations, guard writes, latency or production migration.

### Generating a root id in its assigned range (#225, local)

A root id must hash into the interval that owns the mutation. The [preview allocator](design/ranges.md#ids-groups-and-storage)
draws native ids until one fits. With 1,024 equal intervals, the median request drew 710 candidates.
A skewed map raised the p99 to 8,098 candidates. This is work inside a synchronous handler for **each** new root.

| Owners | Width ratio | Draws p50 | Draws p99 | Time p50 (µs) | Time p99 (µs) | Most draws |
|---:|:---:|---:|---:|---:|---:|---:|
| 1 | equal | 1 | 1 | 0.67 | 0.79 | 1 |
| 4 | equal | 3 | 16 | 2.00 | 11.17 | 33 |
| 4 | 1:3 | 3 | 31 | 2.04 | 20.79 | 68 |
| 64 | equal | 45 | 294 | 30.08 | 197.63 | 513 |
| 64 | 1:3 | 48 | 501 | 31.63 | 334.21 | 1,050 |
| 1,024 | equal | 710 | 4,932 | 472.42 | 3,240.21 | 9,122 |
| 1,024 | 1:3 | 781 | 8,098 | 519.13 | 5,434.33 | 20,899 |

On 2027-01-01, Apple M3, Node 24.22.1, `0ee797a91` with allocator unchanged from `3c523ffd3`.
Run `cd bench/megatenant && bun run bench:roots` under the heavy lock. [Per-round evidence](../bench/megatenant/evidence/roots.json)
covers powers of two from 1 through 1,024. Each pair of adjacent owners divides its space equally or 1:3.
Requests rotate evenly across owners so narrow intervals receive as many requests as wide ones. A workload
uniform over tokens would hit narrow owners less often. Each shape gets the same seeds and times.
After a 2,048-request warm-up, three rounds of 2,048 per shape, reversing shape order in round two.
Percentiles are medians of nearest ranks across rounds. The maximum covers all three. The timer surrounds
only `drawRangeRoot`, excluding PRNG setup, verification, database work and RPCs. All 129,024 requests
returned an id with the expected time, prefix and hash in the selected interval.

**Separate stress case.** With only token zero available, 72 of 128 requests exhausted the experimental
32,768-draw limit. The p99 was 22.34 ms with failed attempts included. Under independent uniform draws
the probability of exhausting this limit is approximately `(1 − 1/65536)^32768 ≈ 61%` for that interval.
Replaying a failed request with the same inputs repeats the failure. The preview still needs a way to
handle very narrow owners before activation. This experiment sets no production budget or minimum width.

### Reusing root candidate bytes on narrow intervals (#225, local)

On 2027-01-02 the [same benchmark](../bench/megatenant/roots-run.ts) on the same
Apple M3 with Node 24.22.1 compared [the original generator](../bench/megatenant/evidence/roots-before.json)
at `2fca9f285` with [the byte buffer](../bench/megatenant/evidence/roots-after.json)
at `e847dbc69`. Run `bun run bench:roots` in `bench/megatenant` at each revision under
the heavy lock and save each generated `evidence/roots.json` separately. The workload,
timer and three-round median above apply to both runs. The target was at least 25%
less p99 time on both 1,024-owner layouts with unchanged draw summaries. These
times cover only local root id generation.

| Owners | Width ratio | Original p99 (µs) | Buffer p99 (µs) |
|---:|:---:|---:|---:|
| 1 | equal | 0.792 | 0.833 |
| 4 | equal | 11.167 | 11.167 |
| 4 | 1:3 | 20.208 | 20.792 |
| 64 | equal | 196.875 | 66.875 |
| 64 | 1:3 | 330.875 | 106.917 |
| 1,024 | equal | 3,215.250 | 1,038.792 |
| 1,024 | 1:3 | 5,356.458 | 1,718.375 |

Both 1,024-owner shapes took about 68% less time at p99. All 129,024 normal
requests per revision succeeded and every round matched on draw p50, p99 and
maximum. In the separate single-token stress case, p99 fell from 23.16 to
7.02 ms but **72 of 128 requests still exhausted the budget** on both builds.
The allocator preserves the entire random stream. A narrow owner still needs
an availability solution before activation.

Small increases in some broad shapes prompted a [paired follow-up](../bench/megatenant/evidence/roots-wide.md).
Across shapes too wide to use the buffer, the median paired p99 change ranged
from −2.34% to +0.88%. No shape was slower in nine of ten pairs. No production
write throughput or remote latency was measured here.

### Sparse split proposals and root draws (#225, local)

With 2 GB of simulated weight on each of tokens 0 and 65,535, the original
proposal left token 65,535 alone. In a [local replay](../bench/megatenant/evidence/roots-sparse.md)
of 128 requests per side, that owner exhausted its draw budget 81 times.
The [revised planner](design/ranges.md#split-signals) kept each weight on the
same side and proposed two equal intervals. All 256 allocations succeeded
with at most eight draws each.

Moving the first weight to 65,534 left only one possible cut. The isolated
owner still exhausted 81 of 128 requests in both builds. The earlier 72 of
128 result used the other end of the token space, token 0. Narrow intervals
remain an availability risk. This experiment exercised advisory planning
and local id generation only.

## The large tenant before and after Hyperscale 1 (#251, local)

The scale harness (#233) on v0.12.4 (`78d7bdab8`) and on `69808439e`, which has key format 4 (#212 to #214), `.within()` (#224) and the archive (#222). AMD Ryzen 7 9800X3D in WSL, SQLite on disk, two runs of each in turn, all valid; both values are given. Not to be compared with the baseline above, which is of another machine. No table here has `.retain()`.

| | mega, v0.12.4 | mega, after | spread, v0.12.4 | spread, after |
|---|---:|---:|---:|---:|
| size of the 1.04M rows, MiB | 387, 387 | **259, 259** | 390, 390 | **263, 263** |
| loaded by a mutation, rows/s | 43,258, 43,611 | 42,552, 42,449 | 50,606, 51,070 | **46,523, 45,707** |
| a batch of 500 of it, p50 ms | 69.5, 69.2 | **81.9, 82.2** | 68.3, 67.8 | **80.8, 82.0** |
| mix: order create, p50 ms | 4.9, 5.1 | 4.7, 5.0 | 4.6, 4.7 | 4.4, 4.4 |
| mix: a page of 50, p50 ms | 3.9, 4.0 | 3.7, 4.1 | 3.6, 3.4 | 3.3, 3.4 |
| 400 creates/s, p50 ms | 9.8, 9.5 | 8.1, 8.2 | 26.9, 36.6 | 21.2, 19.9 |
| 800 creates/s (saturated), p50 ms | 67.7, 65.8 | **34.7, 35.0** | 376, 428 | 268, 280 |
| server CPU per create at 400/s, µs | 1,745, 1,752 | 1,670, 1,700 | 1,625, 1,665 | 1,585, 1,607 |

- **A third smaller**, 1.49 times the rows in the same space. An index-heavy table gains more: 3.26 times (`bench:storage`, docs/design/key-format-4.md).
- **What an app does all day is as fast or a little faster.** Under more load than it can take, one shard keeps orders waiting half as long.
- **Dearer: a mutation that inserts 500 documents** takes 18 to 21% longer at the median, which is 2% fewer rows a second into one shard and 9% fewer into 16. That is `.within("orders", "orderId")`, which the order lines have since #224: each line reads its order. Without it the same commit loads 47,238 and 52,153 rows/s (two runs each, 67 and 68 ms a batch), more than v0.12.4. `ember import convex` does not load this way (below).

## Old rows to R2 (#222, local)

`bench/megatenant/cold-run.ts`: a shard of 1,000,000 rows (orders with four lines, two years, `hot: "30d"`) on Miniflare; AMD Ryzen 7 9800X3D in WSL, one run with SQLite and R2 [in memory](../bench/megatenant/evidence/cold.md) and one with them [on its disk](../bench/megatenant/evidence/cold-disk.md). What it means: [cold-tier.md](design/cold-tier.md) §7.8.

| | in memory | on disk |
|---|---:|---:|
| rows that left | 958,905 (95.9%), 480 files, 29 bytes a row in R2 | the same |
| the shard, before / after | 283.4 / 51.5 MB | the same |
| the move | 59 s | 88 s |
| **no turn of the mover is longer than** (11,986 times from one of its timers to the next) | **31 ms** | **42 ms**; three earlier runs had one of 67 to 87 each |
| a query of one row meanwhile, p50 / p99 / slowest | 18.6 / 35.4 / 69.7 ms | 28.9 / 49.5 / 81.4 ms |
| the same query at rest | 1.6 / 2.6 / 7.6 ms | 1.6 / 2.8 / 7.3 ms |
| a page of 500 orders, before / after, p50 | 4.1 / 18.7 ms | 4 / 20 ms |
| reads of R2 for a page of 50 old orders, first / again / after a restart | 2 / 0 / 0 | 2 / 0 / 0 |

## Import from Convex (#223, local)

`bench/megatenant/import-run.ts`: `ember import convex` with 100,000 documents of the scale harness as a Convex snapshot, against a target that answers after 30 ms and stores nothing, up to 64 requests at once. Full table: [evidence/import.md](../bench/megatenant/evidence/import.md).

| Commit `d481212407`, Apple M3, one run | 1 shard | 100 shards | 5,000 shards | 4 M documents, 50,000 shards | 4 M documents, 2,000 shards of very different sizes |
|---|---|---|---|---|---|
| requests | 202 | 357 | 10,001 | 100,001 | 10,959 |
| documents a request | 498 | 392 | 22.9 | 80 | 447 |
| load, documents/s | 13,454 | 295,817 | 36,552 | 129,773 | 121,921 |
| the import as a whole | 8.0 s | 0.9 s | 6.4 s | 73 s | 49 s |
| `verify` | 0.8 s | 0.9 s | 3.6 s | 54 s | 30 s |
| largest RSS of the import | 377 MB | 420 MB | 450 MB | 1,111 MB | 1,280 MB |

In the last case one shard has 8% of the documents, and half of the shards have 21% of them together.

Into a real runtime (Miniflare, SQLite on disk, the same machine): 100,282 documents in 100 shards at 35,027 documents/s, 635 ms a request with 64 at once, and `verify` then finds no difference in 700 pairs of table and shard, in 1.8 s.

- **Memory levels off.** 12 million documents in 50,000 shards took 1.73 GB, in one run apart with a target that answers at once (72 s, commit `471ab3005c`, whose case of 4 million took 1,384 MB). What grows with the documents is what finds the shard of a parent, 17 to 34 bytes for each, while the plan is made: 3 million of them there. A snapshot with many times more was not tried.

- **One shard is bound by the round trip**: its requests go one after another, 500 documents each.
- **A small shard gets two requests**: its documents, of all its tables (`import/load`), and `finish`. With `begin` and one table in each request (commit `634a520ec2`) it was 15 a shard: 75,000 for the 5,000 shards, 3,007 documents/s, and 116,607 documents/s with 100 shards. The importer before that sent 123,159, one after another ([spike](spikes/import-at-scale/README.md)): an hour at 30 ms each, against 3.2 s here and 2.7 s for `finish`.
- **On Cloudflare, small** ([R31](spikes/remote/import-scale.md), from a laptop in Brazil to shards in `enam`): 358 to 577 ms (p50) a request, 28,414 documents/s with 64 shards and as many requests at once (perhaps the laptop's upload: 6.4 MB/s), about 3.15 rows written a document and 390 a new shard with these tables.
- **Not measured**: hundreds of millions of documents. **Deferred — full scale unmeasured** (#283).

## Auth shards: Worker routing (#217 c4a, local)

> Local Miniflare (one workerd process: every shard shares this laptop's cores), commit `8cc9bb84` plus the bench's own fixes, one run per configuration under the heavy lock, 16 requests in flight, 6 s per operation, Better Auth's limiter on (database storage; at N > 1 each client's key counted on its own shard, D-c9), each request from its own address. Rates are completions per second; the median and range are over the run's 1-second windows. These measure the routing's cost on one machine, not a deployment's scale-out. Command: `bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards.ts`.

| Operation | N = 1 | N = 4 | N = 16 |
|---|---|---|---|
| sign-up | 27/s (32, 18–32), p50 545 ms | 27/s (32, 16–32), p50 553 ms | 27/s (32, 17–32), p50 551 ms |
| sign-in | 29/s (32, 17–32), p50 543 ms | 27/s (32, 17–32), p50 552 ms | 27/s (32, 16–32), p50 547 ms |
| `sensitive` check | 2,872/s (2,880, 2,817–2,960), p50 4.9 ms | 2,502/s (2,496, 2,465–2,576), p50 5.6 ms | 2,520/s (2,534, 2,400–2,624), p50 5.6 ms |

- Sign-up and sign-in are bound by the Worker's password hash (scrypt, one per request, on the same cores as every shard), so N does not move them; a sign-in at N > 1 makes three DO calls where N = 1 makes two (the credential lookup on the email's directory shard, a second lookup, and the sign-in itself): the second lookup is the user's home when it is another shard, else A18's timing pad on a fixed other shard (auth-sharding.md c4a-11), invisible next to the hash.
- The `sensitive` check (a session lookup on the token's shard) costs ≈ 13 % more throughput at N = 4 and 16 than at N = 1 here, the same at 4 and at 16.
- N = 1 (Q12, `bun run bench:get-session` in `packages/auth`, main `806b006b` → this branch, µs per request): Worker `/get-session` and Worker `/token` (refresh) unchanged within noise in every cookie cache mode and request shape (e.g. cache off, bearer: 254 → 254 and 154 → 152; JWE, cookie: 317 → 316 and 340 → 346), Better Auth's own `/get-session` 424 → 423.

## Auth shards: per-shard refresh (#217 c4b, local)

> Plain Node 24 (V8, the engine workerd runs), one isolate's refresh paths over fake Auth shards serving MACed pages and filters byte for byte as the DO does (`packages/auth/test/node/refresh-fake-do.ts`), every window full (shard 0: 16 pages; shard k > 0: P = min(16, 256 / N) pages, each with its filter of 2¹⁹·P bits), each path having read its whole window and its filter. One run under the heavy lock. Heap: the V8 heap and array buffers the paths retain after a full GC (the heap with them, less the heap once they are dropped). `/token`: one Worker refresh whose grant sits at the window's floor (every page checked), median (range) of 5 rounds of 2,000. Command: `bun run bench:refresh-shards` in `packages/auth`.

| N | P (k > 0) | Pages held | Rows + filters | Heap retained | `/token`, shard 0 | `/token`, shard N − 1 |
|---|---|---|---|---|---|---|
| 1 | — | 16 | 1,966,080 B (2.0 MB) | 2.0 MB | 118 µs (118–119), index since #384; 1,733 µs (1,723–1,807) with (b)'s scan | — |
| 4 | 16 | 64 | 7,864,320 B (7.9 MB) | 8.0 MB | 117 µs (116–126) | 116 µs (115–118) |
| 16 | 16 | 256 | 31,457,280 B (31.5 MB) | 31.7 MB | 116 µs (114–122) | 114 µs (113–116) |
| 32 | 8 | 264 | 32,440,320 B (32.4 MB) | 32.8 MB | 117 µs (114–131) | 112 µs (111–114) |
| 64 | 4 | 268 | 32,931,840 B (32.9 MB) | 33.6 MB | 118 µs (117–123) | 110 µs (108–113) |

- **Measured limit (D-47): isolate memory at N = 64 with every window full is 33.6 MB**, 32.9 MB of it the pages' rows and filters (auth-sharding.md §7.2's 268 × 122,880 B), ≈ 26 % of the isolate's 128 MB. Past N = 16 it stays flat (P = 256 / N), so **the Worker refresh's window stops growing at N = 16**: each shard k > 0 covers N·P / (3.37·f) times the #217 target, ≈ 9.5× at f = 8 for every N ≥ 16 (§7.2). Refresh throughput keeps growing with N past that, a growing share of it on the shards' DO paths (spill filter at its cap, then `feed-floor`).
- **What the limit covers:** the pages and filters every path holds in steady state. What is kept beside it is bounded apart: the sessions whose older colo grants are refused after a reset (b6-22) are capped at 10,000 per isolate whatever N (10,000 / N per shard's path), ≈ 2.2 MB at most; admission's queue is per shard (4 DO fallbacks in flight per path).
- A Worker refresh costs the same at every N and on every shard (≈ 110–118 µs with the grant at the floor), since the compact index makes a page check a bisection.
- **N = 1 on the compact index** (#384): N = 1 kept (b)'s scan through c4b (D-84), and now indexes its pages as every shard does. `bun run bench:refresh-shards` at N = 1 (full 16-page window, grant at the floor, 5 rounds × 2,000 refreshes, 3 runs each, base `a95b7017`): `/token` 1,878 µs (1,738–1,927) with the scan → 118 µs (118–119) with the index, heap retained 2.0 MB both. `bench:get-session` (Q12's empty feed) unchanged within noise in every cookie cache mode and request shape (e.g. cache off, bearer: `/get-session` 256 → 253 µs, `/token` 154 → 153 µs; JWE, cookie: 319 → 324 and 340 → 342). What the scan cost, for the record: the same 2.0 MB, but a grant at the bottom of a full 16-page window cost ≈ 1.7 ms. On a loaded feed the scan takes 45–59 µs for 1 page, 113–121 µs for 2 and 924–1,026 µs for 16, against 0.2–0.8 µs and 1.3–7.9 µs by bisection; building the index costs 0.77–0.83 ms per full page, once per page copy (a microbench of `rowsHit` against `compactHit`, 3 runs). `rowsHit` stays as the reference `refresh-compact.test.ts` checks `compactHit` against.
- N = 1 unchanged (Q12, `bun run bench:get-session` in `packages/auth`, main `fb5a531a` → this branch, µs per request): Worker `/get-session` and Worker `/token` within noise in every cookie cache mode and request shape (cache off, bearer: 254 → 252 and 153 → 153; compact, cookie: 267 → 265 and 212 → 210; JWE, cookie: 319 → 317 and 340 → 339), Better Auth's own `/get-session` 430 → 428.

## Auth shards: rows per user (#217 c6a, local)

> Local Miniflare, this branch, one run per configuration under the heavy lock, 2,000 sign-ups through the Worker per run (8 in flight, each from its own address), Better Auth's limiter on (database storage), profile sync off. Each Auth DO sums workerd's `rowsWritten` over its SQL statements (index entries and trigger writes included); the count starts after a warm-up and ends once every queue between shards is empty. Command: `bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-rows.ts`.

| `ember.refresh` mode | N = 1 | N = 8 |
|---|---|---|
| `"do"` | 15.00 rows per sign-up | 19.00 (2.21–2.55 per shard) |
| `"worker"` | 16.00 | 20.00 (2.36–2.61 per shard) |

- N = 8 adds exactly 4 rows per user, the same at every run. Per statement (`rowsWritten` per sign-up, mode `"do"`, 300 sign-ups; review A's probe on #415):

| Statement | N = 1 | N = 8 | Why |
|---|---|---|---|
| `INSERT INTO "user"` | 4 | 5 | +1: at N > 1 a trigger bumps the user's meta row (`uver`, c5a2) |
| `INSERT INTO "session"` | 4 | 4 | |
| `INSERT INTO "rateLimit"` (the limiter) | 4 | 4 | |
| `INSERT INTO "account"` | 3 | 3 | |
| `INSERT INTO "_ember_auth_dir"` (the email's entry) | – | 2 | the row and its `(state, at)` index entry, written final (co-located: no queue message) |
| `INSERT INTO "_ember_auth_bindings"` | – | 1 | |
| **Total** | **15** | **19** | |

  auth-sharding.md §13 predicted +2 (the entry and the binding) and is corrected to +4. An import seed (`importAuthTables`) at N = 8 was not measured.
- B1's remote sign-up cost (22 rows, auth-sharding.md "B1 as run") counted the session's first grant with it; this counts the sign-up alone.

## A cold shard (#243, local)

> Local workerd (Miniflare), shards' SQLite on disk, the app built as `ember deploy` builds it, one run under the heavy lock on a busy laptop (load average 32 at the start, 20 at the end). Synthetic apps (`docs/spikes/local-bench/cold-shard-app.ts`): 5 tables and 20 functions, 27 and 183, 271 and 1,830. Milliseconds, median (range); 12 wakes per cell, 24 for a new shard and for the next deploy. workerd's clock has a resolution of 1 ms here. Command: `bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/cold-shard.ts`; the evaluation was measured right after it, outside the lock (load average 18). Evidence with every part of the boot: `docs/spikes/local-bench/evidence/cold-shard.json`.

| `Shard.warm()` on a shard that is asleep | 5 tables | 27 tables | 271 tables |
|---|---|---|---|
| in an isolate that just started (without evaluating the modules, next table) | 6 (6–7) | 13 (11–26) | 48 (31–90) |
| in a running isolate, this shard's first time there | 2 (2–3) | 4 (3–9) | 24 (13–32) |
| in a running isolate that had it before (an idle eviction) | 3 (2–5) | 3 (2–5) | 13 (11–28) |
| a new shard: its tables are created | 8 (6–21) | 26 (18–56) | 452 (200–680) |
| the first wake after a deploy that adds an index to 5 tables of 200 rows | 19 (10–34) | 26 (17–36) | 123 (103–179) |

| Worker | 5 tables | 27 tables | 271 tables |
|---|---|---|---|
| Size, minified | 1,029 KiB | 1,244 KiB | 3,380 KiB |
| Parsing and evaluating it (Node's V8, 15 processes; `cold-shard-eval.mjs`) | 76 (67–103) | 101 (89–123) | 384 (344–435) |

- **The schema check is not what a wake pays.** With an unchanged schema it takes 0 to 2 ms at every size. At 271 tables the engine (tables, codecs, functions) is 5 to 10 ms of the wake, and what comes before the constructor 6 to 7.
- **Evaluating the Worker is the largest part of a start with 271 tables**, and it is paid once per isolate, by whichever request comes first.
- **A deploy that changes the schema is paid by each shard's first request.** Creating or altering tables is 98 of the 123 ms, and 362 of the 452 ms of a new shard. The new indexes were not built by that wake: the first query on one answered `IndexNotReady` in 24 of 24 shards at every size. Since #503 it answers ("Small indexes in the migration" below).
- **The two slow rows are the least certain.** In an earlier run of the same bench on the same laptop, with the largest app, a new shard took 303 ms and the wake after the deploy 357.
- **What the pre-warm does about it** (#243): the Worker wakes the tenant's shard when it hands out a JWT, in `waitUntil`. The wake is as long as before, but it runs while the token travels to the client and the first query comes back. A laptop has no network for the wake to hide behind, so what a user gains was measured on Cloudflare ([R30](spikes/remote/prewarm-shipped-r30.md), a small app, one place in South America, shards in eastern North America). A new client that learns its shard from the token gets its first value 14 ms sooner (95 % interval 4 to 25): the cold penalty goes from 65 to 51 ms. It is **not halved**. A client that knows its shard gains nothing: its penalty is 6 to 7 ms either way.

## Small indexes in the migration (#503, local)

> The engine in a Durable Object (workerd through Miniflare, SQLite on disk), one run under the heavy lock (load average 17 at the start, so a busy laptop). A shard with rows, then `migrate()` to a schema with new indexes, with the runtime's budget (2,000 rows, 2 MiB over all the indexes) and without it. Milliseconds, median (range) of 7. "Durable" is until the storage confirmed the commit, with the mark that is stored before a build. Command: `bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/index-build.ts`; evidence: `docs/spikes/local-bench/evidence/index-build.json`.

| New index over | every index staged | built by the migration | durable |
|---|---|---|---|
| 1 row | 1 (1–2) | 2 (1–2) | 1 → 2 |
| 100 small rows | 1 (0–1) | 3 (2–3) | 1 → 3 |
| 1,995 small rows (the budget in rows) | 2 (1–2) | 26 (23–45) | 3 → 31 |
| 950 rows of 1 KB (the budget in bytes) | 1 (1–2) | 14 (13–16) | 2 → 18 |
| 250 rows of 4 KB | 1 (1–2) | 9 (8–13) | 1 → 15 |
| 1 row of 1 MB | 1 (1–2) | 3 (3–3) | 2 → 7 |
| 1,995 small rows, a key of 16 numbers | 2 (2–3) | 51 (50–68) | 3 → 59 |
| 950 rows, a key of 1 KB | 2 (1–2) | 58 (54–90) | 2 → 103 |
| 59 rows, 16 indexes with a key of 1 KB each | 5 (5–6) | 76 (66–93) | 6 → 106 |
| 1,875 small rows, aggregate with a group each, 1 `min`/`max` field | 1 (1–8) | 54 (48–86) | 1 → 64 |
| 397 small rows, aggregate of 8 fields (`sum`, `min` and `max`) | 1 (1–7) | 42 (34–77) | 2 → 46 |
| 114 small rows, aggregate of 30 fields | 1 (1–2) | 44 (40–66) | 2 → 45 |
| 838 small rows, aggregate of 30 sums | 1 (1–1) | 49 (41–76) | 1 → 54 |
| 135 rows, aggregate of 8 fields, groups of 1 KB | 1 (1–9) | 68 (63–79) | 1 → 78 |
| 1,995 small rows, search | 1 (1–2) | 12 (12–14) | 2 → 14 |
| 90 rows of 4 KB, search | 1 (1–2) | 24 (22–29) | 1 → 27 |
| 9 rows of 4 KB, trigram search | 1 (1–2) | 14 (12–15) | 1 → 14 |
| 100 tables of 1 row | 81 (77–96) | 110 (106–126) | 82 → 113 |

- **The most a full budget adds is some 70 ms** to the request that wakes the shard, once per deploy that adds an index: the median of 16 indexes with a key of 1 KB each. An ordinary index adds up to some 25. The target was 100 ms. Until the build is durable it is 106 ms at most. (100 tables take longer, but 82 of those 113 ms are the migration without any build.) Hundreds of tables of a row each may pass 100 ms, most of it the migration's own cost.
- **A full budget costs a kind up to some three times a plain index of short keys** (76 ms at most, 26 for that one) in the shapes of the table, because the kinds count differently (`IndexKind.buildWeight`): fewer rows of the dear ones fit. A byte counts 2 times for a plain index, whose key may be most of the row, 5 for search and 50 for trigrams. An aggregate counts by the rows it writes, one for each `min`/`max` field and one for the group. Before those two weights were raised, 443 rows in groups of 1 KB took 275 ms and 1,995 keys of 1 KB took 142 (`RUNS=3`, load average 16, not kept as evidence). Since #740 an aggregate's bytes count 1.5 times for each of those rows, the group's row twice.
- **Two shapes cost more than their weight said, until #740.** Before and after, one run each, one after the other (median of 7, load average 50 at the start, so slower than the table above; not kept as evidence):

  | A full budget of | before | after |
  |---|---|---|
  | an aggregate without `min`/`max`, groups of 1 KB | 1,010 rows, 178 ms (149–296) | 680 rows, 98 (71–159) |
  | an aggregate with `min` and `max`, 1 KB of text that JSON escapes | 505 rows, 124 (111–198) | 455 rows, 71 (59–108) |
  | 135 rows, aggregate of 8 fields, groups of 1 KB (the same rows in both) | 59 (52–68) | 92 (60–113) |
  | 100 tables of 1 row: what the build adds to the migration, rows read in all | 30 ms, 24,525 rows | 22 ms, 19,574 rows |
  | 330 tables of 1 row | 127 ms, 232,445 rows | within the noise, 178,159 rows |

  A full budget of a plain index took 20 ms (18–24) in the second run. The third row is the noise between the two runs, and it went against the second. The rows read are exact: each index built looked at all those still staged, and now none does. The rest of what many tables read is the migration's own.
- **The first query after the deploy answers.** The bench of "A cold shard" on this version (an index more on 5 tables of 200 rows; `evidence/cold-shard-503.json`, `STARTS=2`): the first query on a new index answered in 24 of 24 shards at each of the three app sizes, where all of them gave `IndexNotReady` before. The wake that migrates took 20 (17–24), 29 (23–41) and 79 ms (63–108) with 5, 27 and 271 tables. The earlier run had 19, 26 and 123 under a higher load, so the two do not show what the build costs; the table above does.
- **Past the budget nothing changes**: three times the rows takes 4 ms with and without it, and 30 rows of 1 MB take 11 against 9.
- **Not measured:** the same on Cloudflare. An earlier try on a busy laptop (load average 22; its evidence was not kept) had plain indexes at 1.5 to 2 times these numbers, and search far noisier, above the target (158 to 272 ms).

## Simulation fault search (#234, local)

On 2027-01-02, the [checker](design/simulation.md#5-planted-bugs) on `2fb16e616` started
four processes per fault. Sharing the four workers across searches cut the median time
for six faults from 12.6 to 7.9 seconds. The times include the clean control and the
faulty replay for each witness. These are local runner times on an Apple M3 with
Node 24.22.1 and Bun 1.4.2. The full CI sweep runs more faults on different hardware.

| Scheduler | Elapsed seconds in run order | First failing seeds in argument order |
|---|---|---|
| Per fault | 13.0, 12.5, 12.6 | 0, 0, 0, 7, 56, 161 |
| Shared workers | 7.9, 7.8, 7.9 | 0, 0, 0, 7, 56, 161 |

Run three times per version in `bench/simulation` with the same seed window and compare
the output except the last timing line. All six runs agreed on every symptom and seed.

```sh
bun run sim --faults range-self-confirm,range-trust-restart,range-drop-resident,batch-dedup,stale-resume,log-gap --seeds 10000 --jobs 4
```

## Reproducing

```sh
# end-to-end (one tree at a time; machine idle)
BACKENDS=ember ROUND=x bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/bench.ts
# engine
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings scripts/bench-hot-path.ts
# client/offline: see the header of each file in packages/client/bench and packages/offline/bench
bun packages/client/bench/bundle-size.ts            # client bundle (esbuild --minify), with and without code splitting
# zframe: packages/runtime/test/zframe.test.ts prints snap size as text and compressed
bun --conditions=@freecorps/ember-source packages/offline/bench/cold.ts
# actions out of startup (prints bundle sizes)
bun run --cwd packages/cli vitest run test/lazy-actions.test.ts --disableConsoleIntercept
# Auth shards (#217 c4a): sign-up, sign-in and sensitive rates at N = 1, 4, 16 (env: SHARDS, CONCURRENCY, SECONDS, OUT)
bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards.ts
# Auth shards (#217 c6a): rows written per sign-up at N = 1 and 8, refresh "do" and "worker" (env: SHARDS, REFRESH, USERS, CONCURRENCY, OUT)
bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-rows.ts
# Auth shards (#217 c4b): isolate memory and Worker refresh at N = 1 … 64 with every window full (env: REFRESH_BENCH_N)
(cd packages/auth && bun run bench:refresh-shards)
# Auth refresh spill (#330): the prune's worst case and the filter rebuild in workerd against 100 ms each; numbers in docs/design/auth-refresh.md b3-4 (env: PRUNE_BENCH_RUNS)
(cd packages/auth && bun run bench:refresh-prune)
# scale harness (#233): writes bench/megatenant/evidence/; env in the header of bench/megatenant/run.ts (RUNS, SCALE, MODES, MIX_RATES, STEP_RATES, ...)
(cd bench/megatenant && FORMATS=compact4,classicNative ROWS=50000 RUNS=5 SEED=251 bun run bench:storage)  # native ids (#225)
(cd bench/megatenant && bun run bench:storage)    # storage formats (#251): bytes per document; env in the header of storage.ts (ROWS, RUNS, FORMATS)
(cd bench/megatenant && bun run bench:import)     # ember import convex (#223): requests, documents/s, memory; env in the header of import-run.ts (ROWS, SHARDS, RTT, REAL, LARGE)
(cd bench/megatenant && bun run bench:cold)       # old rows to R2 (#222): env in the header of cold-run.ts (ROWS, STATE)
(cd bench/megatenant && bun run bench)            # RUNS=1; the baseline is RUNS=3 (see "Scale harness")
```

`bench.ts` requires the Convex client in `docs/spikes/remote/convex-bench/node_modules` even with `BACKENDS=ember` (static import). Its `summary` no longer uses `Math.max(...xs)`, which overflowed Bun's call stack on the ~700k samples of noop 6×100 in 0.8.1.
