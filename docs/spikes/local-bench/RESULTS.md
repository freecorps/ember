# Local Benchmark: Ember × Convex (Raw Performance)

> **0.8.1 → 0.9.0 (2026-11-25):** the Ember-only cross-version comparison is in `../../PERFORMANCE.md`
> (evidence in `evidence/release-0.9.{json,txt}`).

> **Update (same day): the remote benchmark supersedes this document.** See `../remote/perf-remote.md`.
> - The 1.6 ms `setTimeout(0)` is specific to local workerd; in production it is ~0.
> - Timerless group commit (`auto`) **lost** to the timer in the A/B test inside Cloudflare and was reverted (`6180145`).
> - In production the floor of a mutation is the durable flush (~25–30 ms) and a mutation costs ~200 µs of CPU (~6×
>   local), so the CPU items in the roadmap matter more there.
> - Two new measured items: larger `maxBatch` (+29% on the hot shard) and batched frames across every client (2.2×).
>
> - ✅ Done 0a, 2, 3, and 4: in production, CPU per mutation 163 → 107 µs and hot shard +28–42% (`../remote/perf-remote.md` §7).
>
> - ✅ Done (2026-11-14, section "Reactivity, wake, and DX" at the end): query cache shared across identities and
>   `authorize`, per-document JSON on re-execution, compiled validators (#12, partial), wake without re-execution, `resume`
>   memo, per-frame attachment, per-frame client recompute, HTTP-first, batch without per-item savepoint (#6), SQL
>   counters in `inspect()` (#15).
>
> - ✅ Done (2026-11-14, round 2, section "Pagination, patches, and client" at the end): fixed-boundary pagination, `vdiff`
>   for lists inside objects, `resume` from values the client already has (offline, SSR, lightweight cache, HTTP), nested
>   `ctx.runQuery` reused across identities, counter-based regression guard.
>
> The `ember#2` rows below are from the reverted `auto` mode; Ember on `main` locally is `ember#1`.

Run on 2026-11-12 on this laptop (Apple M3, 8 cores, 16 GB, load ~2), with no network: both backends and the harness on
the same machine. Goal: measure engine overhead without the Brazil→US RTT that dominates `../remote/convex-vs-ember.md`,
find where Ember spends its time, and map out what can be sped up. The remote benchmark comes next (end of this file).

- **Convex:** the open-source backend (`convex-local-backend`, the binary downloaded by `npx convex dev --local`,
  `precompiled-2026-10-22-1447815`), SQLite on disk, `convex@1.49.0` client. Round 2 used the Pro-plan S256 knobs
  (`CONVEX_KNOBS=s256`: 256 concurrent queries and mutations, 8 isolate threads). The local default is 16 concurrent
  queries, and round 1 hit that ceiling.
- **Ember:** the `ember deploy` Worker (minified, without `keepNames`) on Miniflare/workerd, DO SQLite on disk,
  `EmberClient` from this tree.
- **Same app** (`./convex` and `EMBER_BENCH` in `bench.ts`): the one from `../remote`, plus `noop` (fixed per-call cost).
- **Load:** 8 s closed loop (`clients × window` in flight). `serverCpu` is the backend process CPU (`ps`); `clientCpu`
  is the harness process CPU.

Reproduce:

```sh
CONVEX_KNOBS=s256 docs/spikes/local-bench/up-convex.sh &      # Convex on :3210
ROUND=2 bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/bench.ts
# partial run: BACKENDS=ember ONLY=n,a DUR_MS=4000
# shard CPU profile (V8 via inspector): bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/profile-shard.ts incr 60000 100 6
```

Raw numbers in `evidence/local.json`:
- `convex#1` and `ember#1`: round 1, Convex with default knobs and Ember with timer-based group commit (`main`);
- `convex#2` and `ember#2`: round 2, Convex S256 with a fresh database and Ember with this branch's `auto` group commit.

Logs in `evidence/local-{1,2}.txt`.

## Results (Round 2)

| Scenario | Local Convex (S256) | Ember (`auto`) | Ember ÷ Convex |
|---|---|---|---|
| noop, 1 in flight: ack p50 | 1.04 ms | **0.10 ms** | **10×** |
| noop, 6×100: throughput | 1,525/s (p50 383 ms) | **68,549/s** (p50 8 ms) | **45×** |
| hot doc (`incr`), 1 in flight: ack p50 | 1.63 ms | **0.13 ms** | **12.5×** |
| hot doc, 6×10: throughput / p99 | 493/s / 2,574 ms | **24,444/s / 6 ms** | **50× / 420×** |
| hot doc, 6×100: throughput / p99 | 345/s / 14,840 ms | **32,065/s / 29 ms** | **93× / 510×** |
| hot doc, 60×1: throughput | 360/s | **14,215/s** | **39×** |
| spread inserts, 1 in flight: ack p50 | 1.31 ms | **0.13 ms** | **10×** |
| spread inserts, 8×50 | 1,377/s | **29,572/s** | **21×** |
| spread inserts, 32×50 | 1,763/s | **30,900/s** ¹ | **17.5×** |
| point query (`counter`), 1 / 4 concurrent: p50 | 0.59 / 1.52 ms | **0.06 / 0.16 ms** | **10×** |
| `recent(10)` over WebSocket, 8×50: throughput | 507/s ² | **15,578/s** | 31× ² |
| fan-out, 100 subscribers: delivery p50 / p99 | 26.1 / 34.3 ms | **6.6 / 11.5 ms** | **4×** |
| fan-out, 1,000 subscribers: delivery p50 / updates | 117.6 ms / **26%** | **25.9 ms / 100%** | **4.5×** |
| new client, first result p50 | 0.33 ms | 0.35 ms | 1× |
| bytes per update | 474 | **255** | 1.9× |
| server CPU per mutation under load | ~1,800–2,200 µs | **15–34 µs** | **60–140×** |
| errors | 0 (many `OptimisticConcurrencyControlFailure` + reconnects on hot doc) | 0 | |

¹ Locally all Miniflare DOs share a single workerd thread: 8 or 32 shards give the same throughput as 1 shard (~31k/s).
In production each DO gets its own thread; horizontal scaling can only be measured remotely (`../remote/bench.md`:
23k/s across 32 shards).

² Convex's local SQLite persistence scans `by_n` in descending order in time linear in table size:
- 1 in flight: 5.5 ms with 2k rows and ~106 ms with ~45k rows, even with `limit: 1`;
- `latest` (by `_creationTime`) and `counter` stay below 1 ms.

This is specific to the local backend and does not represent Convex Cloud (there, query p50 ≈ RTT; see `../remote`).
Therefore the fair query comparison is the point read: 10×.

### What `auto` Group Commit Changed in Ember (Round 1 → 2, Same Harness)

| Scenario | Ember `main` (timer) | Ember `auto` | |
|---|---|---|---|
| noop 1 in flight: p50 | 1.77 ms | **0.10 ms** | 17× |
| `incr` 1 in flight: p50 | 2.19 ms | **0.13 ms** | 17× |
| `put` 1 in flight: p50 | 2.32 ms | **0.13 ms** | 18× |
| fan-out 100 / 1,000: delivery p50 | 9.6 / 32.0 ms | **6.6 / 25.9 ms** | 1.2–1.5× |
| new client (warm / cold shard) p50 | 0.83 / 3.44 ms | **0.35 / 2.52 ms** | 1.4–2.4× |
| throughput under load (noop, `incr`, `put`) | 73.5k / 32.0k / 30.5k/s | 68.5k / 32.1k / 29.6k/s | same (±7%, noise) |

With the timer, Ember was **slower** than Convex on a single mutation (1.77 vs. 1.04 ms). Now it is 10× faster.

## Where the Time Goes

### 1. Fixed Latency: `setTimeout(0)` in workerd Costs ~1.6 ms

Floor measured on the same workerd (`floor`, WebSocket echo with 1 in flight, p50):

| Path | p50 |
|---|---|
| Bun ⇄ Bun | 0.018 ms |
| Bun ⇄ Worker | 0.027 ms |
| Bun ⇄ Worker → DO (hibernation) | 0.034 ms |
| + `transactionSync` with 1 INSERT per message | **0.067 ms** |
| + `setTimeout(0)` before replying | **1.649 ms** |

Group commit on `main` schedules the commit with `setTimeout(drain, windowMs ?? 0)`, and that alone accounted for the
entire latency of a mutation.

**Implemented on this branch** (`shard.ts`, `auto` mode, the default when `groupCommit.windowMs` is not set):
- an idle shard commits at the end of the frame that carried the mutation, or in a microtask for RPC;
- while the previous commit's writes are being synced (`storage.sync()`), incoming mutations wait and flush together
  once it resolves.

The result is classic leader/follower group commit:
- **minimum latency when idle;**
- **batch size grows with load**, and throughput matches the timer;
- an explicit `windowMs` preserves the old behavior. The runtime test suite passes in both modes (`GROUP_COMMIT=auto`,
  180/180).

In production, `sync()` waits for replication (a few ms), so batches should grow larger than locally. This needs to be
measured (see "Remote").

Ember sits at 0.10 ms against a 0.067 ms floor. In a sequential profile, ~35 µs of JS remain per mutation:
- dedup: the `noop` mutation changes nothing, so it has no change-log row and its outcome goes to the dedup table
  (`spill`, 1 INSERT) and is looked up there afterwards (`dedupLookup`);
- `armAlarm`;
- `deserializeAttachment`, called 2× per frame.

### 2. Under Load: The Shard Saturates One Core; SQL and Engine JS Split the Time

Profiles with 6×100 in flight (`profile-shard.ts`, in-memory Miniflare):

| Mutation | µs/op | Where |
|---|---|---|
| `noop` | 14 | 45% in dedup SQL (`spill` + `dedupLookup`); per-item `SAVEPOINT` 9% |
| `incr` (`unique()` + `patch`) | 29 | `unique()` SELECT 31%; UPDATE 7% |
| `put` (insert, 1 index) | 35 | INSERT ~46% per the profile; the rest is engine JS (validation, `encodeFields`, `docKey`, ULID, change-log `toJSONValue`/`stringifyValue`) |

DO SQLite microbenchmark in workerd (per row):

| Operation | µs |
|---|---|
| INSERT, 1 statement | 3.85 |
| INSERT, same statement via `DoSqlDriver` wrapper (`columnNames`, `raw()`, counters) | 4.05 |
| 100-row INSERT via `json_each` | 2.2 per row |
| SELECT by index | 4.4 |
| `SAVEPOINT` + `RELEASE` | 1.05 |
| In-memory `Map.get` | **0.05** |

Caveat: V8 sampling profiling at 100 µs appears to exaggerate the native share. From the direct difference between `put`
and `noop` (~21 µs), an insert costs ~4 µs of SQL and ~15 µs of JS. The exact split requires driver counters (see
roadmap).

### 3. Fan-out: ~3.3 µs per Subscriber per Update on the Shard

With 500 subscribers, 40% of shard time is native `ws.send` (called inside `flushSockets`) and 11% is `rerun`:
- `split` per subscriber;
- patch assembly per socket.

In the harness, the wall-clock bottleneck is the client (500 `EmberClient` instances in one process).

## Roadmap: What Can Be Sped Up

Ordered by expected gain ÷ effort. "Evidence" is what was measured here.

| # | What | Evidence | Expected gain | Effort / risk |
|---|---|---|---|---|
| ~~0~~ | ~~Timerless group commit~~ | **reverted**: the 17× gain is local workerd only; in production `setTimeout(0)` ≈ 0 and `auto` lost in the A/B test (`../remote/perf-remote.md` §2) | — | — |
| **0a** ✅ | **Larger default `maxBatch`** (done: 500) (500, or adaptive by queue length) | production: with batched frames the hot shard hits 100 per commit; 500 gives +29% and p50 109 → 80 ms | +29% on hot shard | low (one larger transaction: ~30 ms CPU per batch in production) |
| **0b** | **Batched frames in every client** (third-party SDKs, burst HTTP, loadgen) | production: 2,585 → 5,715/s on hot shard | 2.2× on hot shard | low |
| 1 | **No-change mutation outcome in the ring**, not the dedup table: keep the outcome in memory and attachment until `ack`, or write the ring row even with no `changes` | noop: 45% of shard; 1 row written per mutation (billed) | 1.8× on idempotent or rejected mutations (`markRead` already read, business validation); −1 row written | low |
| 2 ✅ | **Fixed per-commit SQL kept in memory** (done): `getMeta("next_maint")` on every `recordCommit`; `armAlarm` → `nextGcAt` + `getMeta` on every commit. Next alarm and maintenance timestamp can live in memory, recomputed only when `_jobs`/`_files` change | `armAlarm` 11.9% inclusive in the sequential profile (timer) | ~10% on latency and CPU per commit | low |
| 3 ✅ | **Single-pass JSON** (done) (`encodeJson`/`decodeJson`): currently `toJSONValue` (copy) + `JSON.stringify`, and `JSON.parse` + `fromJSONValue` (copy). Fast path: direct `JSON.stringify` when there are no bigint/bytes/non-finites (cheap check or replacer), and zero-copy parse when the text has no `"$` | `toJSONValue` 3–3.5% + `stringifyValue` 2% + `parseValue`/`fromJSONValue` ~2% under load; also on the client | 5–8% shard CPU; more in fan-out and large snapshots | low |
| 4 ✅ | **`deserializeAttachment` once per frame** (done: per-socket cache) (currently 2×: `webSocketMessage` and `handleOne`); the `attachments` map by `sid` already exists | 2.9% of sequential | 2–3% | low |
| 5 | **Lazy mutation context:** `writer()` creates `reader`, `FileStore` (2×: in `writer` and `mutateIn`), `scheduler`, `runQuery`, `runMutation`, `ctx.sql`, `storage`, and `maintainers` on every call; create on first access (getters) instead | GC 3–5% under load | 5–10% | low/medium |
| 6 ✅ | **Batch without per-item `SAVEPOINT`** (done: one savepoint for the batch; replayed item by item only if one fails; `put` 6×100 27.2 → 18.1 µs/op): run the batch in a single transaction and, if an item fails, roll back and replay without it (failures are rare) | `transactionSync` 6–9% under load; 1.05 µs + JS per item | 5–9% | medium (same error semantics, `group-commit` tests) |
| 7 | **In-memory write-through row and index cache:** the DO is the sole writer of its SQLite, so reads by id and recent ranges can be served from memory. Mutations (hot-doc `unique()`), subscription re-executions, and one-shot queries stop hitting SQLite | SELECT 4.4 µs vs. `Map.get` 0.05 µs; `incr`: 31% in SELECT | 1.3–1.5× on read-modify-write; 2–5× on fan-out re-executions with many distinct queries | high (128 MB budget, eviction, savepoint rollback, invalidation on migration/restore) |
| 8 | **Result cache for one-shot queries** (`q` and HTTP): currently only reuses if someone is subscribed to the same key. LRU by `(fn, args, identity)` invalidated by the existing read-set index | `q` 8×50 = 15.6k/s, ~65 µs/op CPU | 3–10× on repeated reads (lists, profiles) | medium |
| 9 | **Cheaper fan-out:** pre-encode the patch per entry (body only varies in `qid` and `mids`), drop `split("\n")` per subscriber (store `{sid, qk}`), coalesce slow subscribers (backpressure, send only the latest value) | 3.3 µs per subscriber per update; 40% in `ws.send` (fixed) and 11% in `rerun` | 1.3–1.5× on fan-out | medium |
| 10 | **Incremental View Maintenance (IVM)** (deferred on 2026-11-14: with the shared cache, a list viewed by N users is 1 entry; the query is 44 of 57 µs per re-execution on `take(50)`, vs. ~8.5 ms of sends to 300 subscribers; only pays off with many distinct variations per commit) for `withIndex` + `take`/`paginate`: an insert or delete within the range updates the cached result without re-running the query | `rerun` grows with the number of distinct affected queries | 5–20× when many users subscribe to variations of the same list (chat, inbox) | high |
| 11 | **Batched writes per commit (write-behind)** (deferred: depends on #7's overlay for reads within the batch): combine the batch's INSERTs into one statement (`json_each`); requires #7's overlay for reads within the batch | INSERT 3.85 → 2.2 µs/row | ~1.2× on `put` under load (JS dominates) | high; do after #7 |
| 12 (partial ✅) | **Insert JS:** compiled validation from `Shape` (done: predicate per Shape, interpreter only on failure; `returns` on `take(50)` 17.1 → 8.8 µs) (generated per-schema function, no tree interpretation), cheaper ULID (`ulid` + `makeIdMicros` ~4%), allocation-free `docKey`/`encodeKey` | ~15 µs of JS per insert | 1.3–1.5× on `put` | medium |
| 13 | **Client:** piggyback `ack` on the next outgoing frame (currently sent in its own `setTimeout(0)`: ~1.1 frames sent per sequential mutation, and each frame is a DO event, 1/20 of a billed request); O(n) `pending.indexOf` + `splice` per `settle`; `emitState` per mutation | ~16 µs client CPU per mutation | fewer DO events and less browser/RN CPU | low |
| 14 | **Binary protocol** (msgpack or CBOR, planned in PLAN §4) | `parseFrame` 1–3%; 255 bytes vs. Convex's 474 | 1.3–2× on bandwidth; little on CPU | medium (both sides and compatibility) |
| 15 (partial ✅) | **Continuous measurement:** counters in `DoSqlDriver` (done: statements and rows by type and transactions in `inspect()` and `GET /api/_ember/inspect`; not per-type timing since the clock doesn't advance in production), batch sizes and `sync()` latency in `inspect()`/metrics, and this bench in local CI as a regression guard | V8 profile distorts native share | guides the rest with real numbers | low |

In production, CPU per mutation is ~200 µs (`../remote/perf-remote.md` §3), so #1–#6 and #12 matter ~6× more than here.

**Expected combined shard gain** (local, under load):
- #1–#6 together: ~1.4–1.8× CPU per mutation;
- #7 + #12: another 1.5–2× on read-modify-write and insert.

The hot doc would go from 32k/s to ~60–80k/s, versus local Convex's 345/s: 170–230×.

### "100× Faster": Where It Works and Where It Doesn't

- **Already past 100×:**
  - hot-doc tail latency (p99 420–510×: Convex enters an OCC storm);
  - server CPU per mutation (60–140×).
- **Close, and the roadmap pushes it past:** throughput under load (45–93× today). With #1–#7, hot doc and inserts per
  shard pass 100×.
- **Physical ceiling of ~15×: single-call latency.**
  - The workerd floor is 0.067 ms (DO echo + INSERT), versus Convex's ~1 ms.
  - In production both pay the RTT to the datacenter, so perceived latency comes from placing the shard close to the
    user (PLAN §5: there are currently no DOs in South America), optimistic updates, and local queries
    (`@freecorps/ember-offline`: 0 RTT).
- **Fan-out (4–4.5×):** per-socket `ws.send` is fixed. Improves with #9/#10 and already delivers 100% of updates versus
  Convex's 26% at 1,000 subscribers.
- **First result (1×):** local tie (0.33 ms). In production DO cold start matters and needs to be re-measured.

## Caveats

- **Local Convex is not Convex Cloud:** local SQLite instead of production persistence, and a single node. Descending
  index queries degrade with table size (note ²). Mutation and OCC numbers match remote (hot doc: 18–45/s in the cloud).
- **Local Ember shares one thread across all DOs:** horizontal scaling does not show up here.
- **Same machine:** client and server compete for CPU. The Ember client used up to 33% of one core; the Convex server
  up to 365% (multithreaded).
- **Limited repetition:** 8 s per case and one run per configuration. Differences of 10× or more are well above noise;
  ±10% differences are not.

## Remote

Done: `../remote/perf-remote.md` has the platform probe, the group commit A/B test inside Cloudflare, CPU per mutation
from account metrics, the batched protocol, `maxBatch`, and Convex Cloud × Ember from the laptop (round 7).

## Reactivity, Wake, and DX (2026-11-14)

Analysis against `main` (`a572660`): the write path was already lean; the leverage was in reactivity with authenticated
users (the cache key included identity: N users on the same list = N re-executions per commit), then wake and mass
reconnection, then perceived latency. All run on the same laptop (Apple M3), same harness before and after, median of at
least 3 runs. Evidence in `evidence/`:

- `reactive.ts` (Miniflare, raw sockets, workerd process CPU per commit): `reactive-baseline.txt`,
  `reactive-1-shared.txt`, `reactive-2-docjson.txt`, `reactive-3-wake.txt`, `reactive-final.txt`;
- `rerun.ts` (engine over `node:sqlite`): `rerun-baseline.txt`, `rerun-2a-compiled-validators.txt`, `rerun-2b-doc-json.txt`;
- `ab-shard.sh` (`profile-shard.ts`, now with 0.1 µs precision and median of 5): `ab-baseline-pr.txt`, `ab-pre-6.txt`, `ab-post-6.txt`;
- `client-frame.ts`: `client-frame.txt`; `first-data.ts` (proxy with simulated RTT): `first-data.txt`.

| Step | Scenario | Before | After | |
|---|---|---|---|---|
| 1. Shared cache across identities | 300 logged-in users on the same `take(50)` list, CPU per commit | 52.0 ms | **8.45 ms** | **6.2×** (19 → 104 commits/s; p50 52.7 → 9.4 ms) |
| 1. `authorize` | same list with access check: `authorize` vs. check in handler | 53.5 ms | **8.65 ms** | **6.2×** |
| 2. Per-document JSON | `take(50)` / `take(200)` re-execution | 70.9 / 247 µs | **57.4 / 198 µs** | −19% / −20% (JSON + diff 28.4 → 13.9 µs) |
| 2. Compiled validators | `returns` on `take(50)` / typed re-execution | 17.1 / 88.0 µs | **8.8 / 67.2 µs** | −48% / −24% (with the previous item) |
| 2. (end to end) | 300 per-identity entries, CPU per commit | 52.35 ms | 49.1 ms | −6% |
| 3. Wake without re-execution | 2,000 distinct subscriptions, first response after hibernation | 232 ms | **4.0 ms** | **58×** |
| 3. (shifted cost) | same, first message is a commit: until last patch | 482 ms | 494 ms | +2.5% (ranges 478–488 × 479–499; 510 ms CPU on both) |
| 4. `resume` memo | 500 sockets × 4 lists reconnecting together | 138 ms | **43 ms** | **3.2×** (CPU 140 → 40 ms) |
| 5. Per-frame attachment | 10 sockets × 200 `sub` in one frame, CPU per subscription | 50 µs | **35 µs** | −30% (resume: 43 → 34 ms) |
| 5. Per-frame recompute (client) | 200-patch frame with 20 optimistic / 500 with 50 | 1,944 µs / 12.4 ms | **165 µs / 0.69 ms** | **12× / 18×** |
| 6. HTTP-first | new client, 180 ms RTT: anonymous / token in storage / token over HTTP | 396 / 397 / 396 ms | **189 / 189 / 376 ms** | 2.1× / 2.1× / −5% |
| 7. Batch without per-item savepoint (#6) | `put` / `incr` / `noop` 6×100 | 27.2 / 26.5 / 12.8 µs | **18.1 / 24.6 / 11.7 µs** | −33% / −7% / −9% |

Notes:
- **1:** the engine flags any execution that reads `ctx.auth` (middlewares, `authorize`, nested `runQuery`). A shared
  entry that starts reading identity is split before anything is sent; the fuzzer (`shared-cache.test.ts`, 3 seeds)
  compares every socket against a per-identity execution. Checking inside the handler remains correct, just per-user
  (`ember dev` warns).
- **3:** boot time no longer scales with the number of queries; the work shifts to the first commit (or background
  batches when the first message is not a commit). Production pays the same total; the win is on wakes triggered by
  `sub`, `q`, HTTP, or `ack`.
- **6:** the edge terminates TCP/TLS near the client, so what is saved is the WebSocket upgrade round trip to the DO.
  When the token is fetched over HTTP, the token already costs that round trip: almost nothing to gain, and the client
  only uses HTTP-first if the socket still hasn't opened when the token arrives.
- **Left out:** IVM (#10, see roadmap), single INSERT per commit (#11, needs #7's overlay), and **shorter index keys
  (item 8)**. Measured on `node:sqlite` (20k rows, 1 index): the `by_n` key is 52 B, of which 43 B are the
  `_creationTime, _id` suffix, and `_k_by_creation_time` writes another 43 B per row (242 B row, 76 B index entry):
  cutting both would save ~35% of storage size. However, it changes the storage format of production shards and offline
  replicas (same DDL) and invalidates pagination cursors already held by clients (the cursor is the encoded key); safe
  conversion and migration testing didn't fit in this round.
- **Pending in production:** CPU per commit of authenticated fan-out (account metrics), real DO wake in production,
  HTTP-first against the real edge (VCP → MIA), `put` under load with one savepoint per batch. Extrapolation, not
  measured: if production CPU is ~4× the laptop per operation, 300 logged-in users on a list would drop from ~200 ms to
  ~35 ms of CPU per commit.

## Pagination, Patches, and Client (2026-11-14, Round 2)

After the previous round the shard was close to the platform floor (in fan-out, most of the time is native `ws.send`: a
DO that only runs the send loop to 300 sockets spends 5.2–6.3 ms out of Ember's 8.2 ms; pre-encoding frames changes less
than 7%, so it was left alone). The remaining big wins were in pagination, patch format for lists inside objects, and the
client. Same laptop (Apple M3), same harness before and after, median of at least 3 runs; "before" is `main` at
`32eb80f`, and harnesses that gained metrics after the baseline were re-run against it in a separate worktree. New
harnesses: `pagination.ts` (real React hook in happy-dom + `EmberClient` + Miniflare through the simulated-RTT proxy
from `first-data.ts`, now in `lib.ts`), `client-apply.ts` and `client-render.ts` (apply a patch; apply + React render of
`memo` rows), `reopen.ts` (reopen with cached value, SSR), `bundle.mjs`; new scenarios in `reactive.ts` (`fanout-page`,
`fanout-obj`, `fanout-liked`; raw sockets now request `vdiff`). Evidence in `evidence/`: `*-baseline*.txt` and
`ab-round2-before.txt` (before), `pagination-1-fixed.txt`, `*-2-vdiff.txt`, `offline-persist-2-vdiff.txt`,
`reopen-3-resume.txt`, `reactive2-4-nested.txt`, `*-final.txt` and `ab-round2-after.txt` (final tree), `bundle.txt`.

| Step | Scenario | Before | After | Delta | How |
|---|---|---|---|---|---|
| 1. Fixed boundary | 6 pages of 20 loaded, new item at top (180 ms RTT): `sub`/`unsub` sent | 5 / 5 | **0 / 0** | −100% | `pagination.ts` |
| 1. | same: full snapshots received | 5 | **0** | −100% | `pagination.ts` |
| 1. | same: time until full list is back | 1,017 ms (5.65 RTT) | **97 ms (0.54 RTT)** | **10.5×** (one-way patch only) | `pagination.ts` |
| 1. | same: smallest exposed list length during transition | 20 | **120** (never shrinks) | — | `pagination.ts` |
| 1. | same, 3 pages: resubscriptions / time | 2 / 463 ms | **0 / 96 ms** | 4.8× | `pagination.ts` |
| 1. | load all 6 pages (boundary pinning included): bytes / full snapshots | 32,293 B / 4 | 32,613 B / 4 | +1% (5 `unchanged` frames) | `pagination.ts` (`load*`) |
| 1.+2. | 6 pages, new item: bytes received | 48,053 B | **522 B** | **92×** | `pagination.ts` |
| 2. `vdiff` | 300 subscribers on a `paginate()` of 50: shard CPU per commit | 15.5 ms | **9.1 ms** | **−41%** (8.75 in the step's run; top-level array: 8.55) | `reactive.ts fanout-page` |
| 2. | same: bytes per patch | 9,099 | **425** | **21×** | `reactive.ts fanout-page` |
| 2. | 300 subscribers on `{ title, items }`: CPU per commit / bytes per patch | 15.0 ms / 9,011 | **8.65 ms / 329** | −42% / 27× | `reactive.ts fanout-obj` |
| 2. | client apply of 1 new item in a `{page}` of 50 | 14.2 µs, 50 of 50 docs with new identity | **5.2 µs, 1 of 50** | 2.7× | `client-apply.ts` |
| 2. | full value of 50 docs (resubscription, server/client without diff): apply only | 14.2 µs | 27.2 µs | **+92%** (comparison that reuses identity) | `client-apply.ts page/full` |
| 2. | full value of 500 docs: apply only | 125.8 µs | 219.4 µs | **+74%** | `client-apply.ts big/full` |
| 2. | same, apply + React render of `memo` rows | 630 µs, 500 rows rendered | **485 µs, 1 row** | −23% (470 in the step's run) | `client-render.ts` |
| 2. | offline: 100 single-row changes in a `{page}` of 500 (cache only, SQLite) | 15,146 KiB written | **202 KiB** | **75×** | `persist-size.test.ts` |
| 3. `resume` from client value | reopen with offline cache: bytes until confirmed value | 19,798 | **323** | **61×** (same 1 RTT: 190 → 191 ms) | `reopen.ts offline-reopen` |
| 3. | repeat visit with `snapshotCache`: first paint / bytes | 188 ms / 19,798 | **1 ms / 323** | 0 RTT / 61× | `reopen.ts repeat-visit` |
| 3. | hydrated SSR: first paint / bytes in browser | 190 ms / 19,798 | **0 ms / 217** | 0 RTT / 91× | `reopen.ts ssr-hydrate` |
| 4. Reused `ctx.runQuery` | 300 users, per-user query over shared list + "liked by me": CPU per commit | 58.5 ms | **25.9 ms** | **2.3×** (17 → 38 commits/s; 28.9 ms in the step's run) | `reactive.ts fanout-liked` |
| 4. | same, per-user copy cost (defensive isolation) | — | ~15 µs/user (24.3 ms without copy) | +11% over no-copy | temporary no-copy variant |
| — | no regression: anonymous fan-out / 300 users / `authorize` / handler authz | 8.35 / 8.2 / 8.4 / 49.0 ms | 8.55 / 8.6 / 8.75 / 49.15 ms | +2–5% (see note) | `reactive.ts` |
| — | no regression: wake (1st response / with commit), mass resume, sub-burst | 3.88 / 491 / 41.8 / 71.2 ms | 3.89 / 487 / 38.4 / 70.6 ms | same | `reactive.ts` (`reactive-final.txt` from #77) |
| — | no regression on write path: `noop` / `put` 60,000 × window 100 × 6 clients; `put` with 100 subscribers | 11.9 / 18.4 / 3,107 µs | 12.0 / 21.1 / 3,053 µs | interleaved: `put` 20.3 → 19.4 µs | `ab-shard.sh`, `ab-round2-interleaved.txt` |
| — | bundle, app with `EmberClient` only (min / gzip) | 38.9 / 12.7 KB | 47.5 / 14.9 KB | **+8.6 / +2.2 KB** | `bundle.mjs` |
| — | bundle, app with hooks and `usePaginatedQuery` | 41.6 / 13.8 KB | 54.3 / 17.1 KB | +12.7 / +3.3 KB | `bundle.mjs` |
| 5. Counters | per mutation (insert, WS + ack): statements / rows read / written / transactions | — | 2.15 / 3.6 / 2 / 3 | locked at ≤ 2.5 / 4 / 2 / 3 | `perf-counters.test.ts` |
| 5. | re-executions per commit, 10 users: list without `ctx.auth` / `authorize` / handler check / per-user view over `ctx.runQuery` | — | 1 / 1 / 10 / 10 (9 nested from memo) | locked | `perf-counters.test.ts` |
| 5. | frames per subscriber per commit; bytes per patch (array rowdiff, `paginate()` vdiff; older clients) | — | 1; 209 / 367 (7,209 / 6,919) | locked | `perf-counters.test.ts` |

Notes:
- **Labels:** everything in the table is **measured** on this laptop. "Read from code" and "extrapolation" are marked
  explicitly below.
- **1:** the "after" time is the one-way patch delivery (RTT/2 = 90 ms + processing): the new item lands in page 1,
  which grows, and the other pages are not even re-executed (their read sets don't contain the row). Pinning a page is a
  `sub` with `resume` of the value the client already has, answered with `unchanged`; the old page is dropped in the
  same turn. Splitting (a page exceeding 2× size) and merging (an empty page) download full pages, but only once every
  `n` new items (**extrapolation**: ~2 documents downloaded per new item in steady state, versus 1 for `vdiff`; not
  measured, as the harness doesn't trigger a split). Tests: `packages/client/test/paginate.test.ts` (includes an
  insert/delete/`loadMore` fuzzer, 4 seeds in `check`, 60 separate runs), the hook in
  `packages/react/test/hooks.test.tsx`, and workerd E2E against the real shard (`client.workerd.test.ts`: 0 `sub`/`unsub`,
  0 snapshots, 1 change per new item).
- **2:** the shard spends less because it sends 21× fewer bytes (`ws.send` cost scales with frame size, as measured
  before this round: 31 µs vs. 17–19 µs per socket between full page and diff) and doesn't encode the full page per
  subscriber. Reusing object identity on a full value costs a comparison (+13 µs on 50 docs, +94 µs on 500: +92% and
  +74% over applying without it; with `vdiff` this path only runs on `snap` and non-diff clients) and saves re-rendering
  unchanged rows; in happy-dom it already breaks even (−145 µs); in a real DOM rendering costs more (**extrapolation**:
  bigger win). `vdiff` is only sent when smaller than the full value; the `valuediff.test.ts` fuzzer compares the
  reconstructed value (exact JSON text) against the full value, and runtime `rowdiff.test.ts` does the same through the
  real shard alongside a legacy client (which never receives `vdiff`).
- **3:** with `httpFirst`, `POST /api/query` sends the same `resume` and gets back `unchanged` with no payload: the
  confirmed value arrives in the same 1 RTT as before. Without this, the cache would only be confirmed after the socket
  opens (measured: 397 ms, 2 RTT), hence the additive field. Under SSR, "confirmed" is the server-rendered value (the
  socket later confirms it with `unchanged`). Security tests in `packages/client/test/resume-cache.test.ts` (account
  switch, expired token, token rejected by shard, sign-out, errors, size limit, new epoch),
  `packages/offline/test/resume.test.ts` (per-record owner, 4 backends), and workerd E2E (HTTP and socket `unchanged`
  against the real shard).
- **4:** the hypothesis paid off. What remains per user (~85 µs): copying the list (~15 µs), the user's join, JSON
  encoding of their value, diffing, and sending. Fuzzer in `shared-cache.test.ts` (3 seeds, now with four nested
  queries, one mutating the result in place) comparing each socket against a fresh per-identity execution, and
  `nested-memo.test.ts` in the engine.
- **No regression:** array fan-outs came out 2–5% above the same-day baseline (8.35 → 8.55 ms). In the interleaved A/B
  (`ab-round2-interleaved.txt`: before, after, before, after, in the same session, with heavier machine load),
  `fanout-anon` was 10.4 and 11.1 ms before and 11.1 and 8.8 ms after (per-pass medians), with no trend, and `put` went
  20.3 → 19.4 µs (medians of 6 runs per side): noise, not regression. The 21.1 µs `put` in `ab-round2-after.txt` had a
  28.7 µs outlier run between 18.2 and 23.6. The write path did not change in this round (the nested memo is created
  once per version, only when a query runs).
- **Bundle:** the client grew by 2.2 KB gzip for apps without pagination (cache `resume`, hydration, and
  `applyValueDiff`) and 3.3 KB with the new pagination. **Not done, optional item:** removing `validate.ts` (6.9 KB min)
  from the path of apps that don't use the `validate` option requires changing the option's shape (a function from
  `_generated/validators`) or a registration import; both break callers passing today's shapes (they would either stop
  validating or throw).
- **Pending in production:** CPU per commit of `fanout-page`/`fanout-obj`/`fanout-liked` in account metrics (CPU per
  operation there was ~4–6× local); pagination and reopen over the real edge (VCP → MIA: here RTT is a TCP proxy; the
  shape — 0 vs. K round trips, 1 RTT to confirm a cache — should hold, though not the exact milliseconds); lightweight
  cache in browsers and React Native (cost of writing a blob of up to 512 KiB every 250 ms to
  `localStorage`/AsyncStorage); `reuseUnchanged` on low-end phones.

### Roadmap After Round 2

1. **Per-socket send** remains the bulk of fan-out (17–21 µs per socket in native `ws.send`). Same way out as before:
   fewer sockets (multiplex shards over a single client socket, PLAN §10) or broadcast DOs (out of scope).
   **Corrected on 2026-11-14** (`../remote/latency-protocol.md` §1):
   - those µs are local workerd's `permessage-deflate`: with a client that does not request the extension, `fanout-anon`
     drops from 8.5 to 3.4 ms per commit;
   - in production the edge handles compression, and sending costs 3–5 µs per socket on DO CPU with or without
     compression.
2. **Per-user view** (`fanout-liked`, 25.9 ms): what remains is per user and is mostly encoding (JSON of their value,
   diff). A next step would be letting nested queries return a frozen, zero-copy value (opt-in), allowing per-document
   JSON to be reused across users (**extrapolation**: ~24 ms measured without copying; per-user JSON would still remain).
3. **Page splitting** downloads a probe and half a page: a midpoint cursor returned by the server (an additive field on
   `paginate()`) would avoid the probe, but a hand-written `returns` validator would reject the new field; not done.
4. **Client bundle:** `validate.ts` (6.9 KB) only leaves the default path with a change to the `validate` option (next
   major version).
5. **Offline before token:** the offline adapter uses the saved identity from the previous session until the token
   arrives (as before); if the token identifies a different user, the displayed values are cleared. The lightweight
   cache waits for the token.
