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

- The "single file" bundle grows because a bundler without code splitting inlines the dynamic `import()` (and wraps modules for lazy initialization). To avoid wrapping the entire `values` package, `multitab.ts`, `files.ts`, and their imports (`jwt.ts`, `zframe.ts`, `protocol.ts`, `errors.ts`) do not import `values` at runtime (diffs reach the leader through `MultiTabHost.applyDiff`).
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

## Scale harness baseline (#233, local, 1/1000)

`bench/megatenant` loads the issue's megatenant shape (one org: customers, products, orders with 10–20 lines, invoices, stock movements, audit; about 1B rows at full size) at SCALE 1/1000, generated by `@freecorps/ember-testing/synthetic`. It serves the app on Miniflare with DO SQLite on disk, imports through a batched loader mutation (ids kept, so storage is compact as in a running app), then runs a 30 s mix and a step load. Mode `mega` puts the org in one shard (`org:mega`, today's architecture). Mode `spread` puts the same rows across 16 tenant shards. Synthetic data only.

Commit `65c8dc1c45` (PR 2 of #233), 2026-12-06, Apple M3 (8 cores, 16 GiB), bun 1.4.2, alone on the machine. The whole run took 186 s. Raw numbers are in `bench/megatenant/evidence/megatenant.{json,md,txt}`.

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s (500-doc batches, 8 in flight) | 44,817 | 55,374 |
| import batch p50 / p99 ms | 64.2 / 217.7 | 62.8 / 124.9 |
| import server CPU µs/row | 21 | 18 |
| DO rows written per document loaded | 2.37 | 2.23 |
| DO size (status / SQLite files on disk) | 387 / 400 MiB | 389 / 449 MiB |
| mix: order create (≈15 lines + stock reserve) /s, p50 / p99 ms | 425, 7.4 / 21.9 | 481, 7.5 / 15.9 |
| mix: invoice post /s | 213 | 241 |
| mix: paginate page (50) /s, p50 / p99 ms | 112, 15.1 / 32.3 | 130, 14.8 / 24.9 |
| mix: dashboard aggregates /s | 56 | 65 |
| mix: board patch latency p50 / p99 ms (50 subscribers) | 7.1 / 21.5 (63,790 / 63,790 delivered) | 7.5 / 15.7 (4,644 / 4,644) |
| mix: server / client CPU % | 90 / 11 | 94 / 7 |
| step load, order creates/s at 1 / 4 / 16 / 64 in flight | 263 / 510 / 647 / 814 | 282 / 643 / 618 / 716 |
| step load, p99 ms at 64 in flight | 98 | 152 |
| step load, server CPU µs per create at 1 → 64 in flight | 2,113 → 1,068 | 2,033 → 1,293 |

Errors were 0 in every phase.

How to read it:

- **Locally, the server is one workerd process using about one core** (88–94 % at saturation), and all 16 shards share it. The harness (the clients) uses 3–11 %. So `spread` cannot show cross-shard parallelism here. It differs from `mega` only in index depth per shard, a smaller working set per shard and fan-out cost. On Cloudflare, each shard is its own DO. Parallelism and the per-DO ceiling are for the deployed run (a later epic of #233).
- **One shard holding the 1M-row org does not degrade it at this size.** Per-create latency and CPU are within ~10 % of the spread layout. Group commit halves the CPU per create from 1 to 64 in flight, through batched commits.
- **The import costs about 2.3 DO rows written per document.** That is the document plus its index entries. An order create in the mix inserts 32 documents (the order, 15 lines, 15 stock movements, an audit row) and increments `reserved` on 15 products, in one transaction.

```sh
cd bench/megatenant && bun run bench   # SCALE=0.001 MODES=mega,spread; alone, under the heavy lock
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
# scale harness (#233): writes bench/megatenant/evidence/; SCALE, MODES, TENANTS, MIX_MS, STEP_MS, STEPS, SUBSCRIBERS
(cd bench/megatenant && bun run bench)
```

`bench.ts` requires the Convex client in `docs/spikes/remote/convex-bench/node_modules` even with `BACKENDS=ember` (static import). Its `summary` no longer uses `Math.max(...xs)`, which overflowed Bun's call stack on the ~700k samples of noop 6×100 in 0.8.1.
