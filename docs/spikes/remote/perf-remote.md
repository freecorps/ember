# Production Performance: Platform Probe, Group Commit A/B, and Convex Cloud × Ember (2026-11-12)

Follow-up to `../local-bench/RESULTS.md`, which measured raw cost without network. Here everything runs on Cloudflare and Convex
cloud.

- **Account:** FreeCorps; all resources were named `ember-spike-perf-*` or `ember-spike-cvx-*` and deleted at the end
  (empty inventory, `evidence/perf-remote-cleanup.txt`).
- **Convex:** the same `ember-bench` project (Professional, aws-us-east-1) from `convex-vs-ember.md`.
- **Scripts:**
  - `scripts/perf-remote.ts`: probe, variant deploys, and in-Cloudflare load with `workers/loadgen.js`;
  - `scripts/convex-vs-ember.ts`: laptop → both backends, round 7.
- **Evidence:**
  - `evidence/perf-remote.json`: `probe`, `timer#1..4`, `auto#1..2`, `frame#2`, `max500#4`;
  - `evidence/convex-vs-ember.json`: `convex#7`, `ember-us#7`, `f`, `convex-inregion`.

## 1. Platform probe (DO in MIA/EWR, p50 of 50–100 reps)

| Measurement | Production | local workerd |
|---|---|---|
| `setTimeout(0)` | **~0 ms** (below clock resolution) | 1.6 ms |
| `queueMicrotask` | ~0 ms | ~0 ms |
| 1 INSERT + `storage.sync()` (durable confirmation) | **23–30 ms** | ~0.03 ms |
| 100 INSERTs in one transaction + `sync()` | 25–33 ms | — |
| 2 back-to-back commits + 1 `sync()` | 24–30 ms (platform coalesces) | — |

- **The 1.6 ms `setTimeout(0)` is a local workerd artifact.** In production the group-commit timer is practically free.
- **The production floor for a mutation is the durable flush:** ~25–30 ms. It costs the same for 1 or 100 rows and
  absorbs consecutive commits.
- Measuring CPU via wall clock does not work in production: the clock only advances on subrequests, and even 100k JSON round trips
  "took" 2 ms. Real CPU came from Cloudflare metrics (GraphQL `durableObjectsPeriodicGroups`, section 3).

## 2. Group commit A/B, in-region

All variants run the same app (`items` with `by_n`, `bench:put`), each in its own Worker:
- `timer`: `main` runtime (`setTimeout(drain, 0)`);
- `auto`: commit at end of frame and next batch waits for the previous `storage.sync()` (branch, commit `6c07e55`);
- `frame`: commit at end of frame without waiting for `sync()`;
- `max500`: same as `timer`, with default `maxBatch` of 500 instead of 100.

Load comes from loadgen DO agents (IAD/EWR/MIA, near the shards), 15 s per case, alternating variant order.
The loadgen speaks "raw" v1 protocol: 1 mutation per frame, no `batch`/`ack`.

| Scenario (throughput; ack p50) | timer | auto | frame |
|---|---|---|---|
| sequential, 4 shards × 1 in flight (round 1 / 2) | 95/s; 36 ms / 61/s; 61 ms | 93/s; 36 ms / 61/s; 62 ms | — / 61/s; 63 ms |
| hot shard 6×1 (r1 / r2) | **129/s; 35 ms** / **110/s** | 96/s; 63 ms / 100/s | — / 120/s; 58 ms |
| hot shard 6×10 (r1 / r2) | **885/s** / **1,077/s; 47 ms** | 666/s / 732/s; 73 ms | — / 707/s; 85 ms |
| hot shard 6×100 (r1 / r2) | **3,487/s** / **3,160/s; 153 ms** | 3,339/s / 2,508/s; 201 ms | — / 1,131/s; 471 ms |
| 8 shards × 50 (r1 / r2) | 4,586/s / 5,108/s | 4,341/s / 4,695/s | — / 6,187/s |
| fan-out 100, writer ack p50 (r1 / r2) | **37 / 41 ms** | 67 / 76 ms | — / 85 ms |
| mutations per commit, hot shard 6×10 | 13–16 | 25–27 | **1** |

- **`timer` wins.**
  - `auto` serializes what the platform would overlap: the platform already coalesces flushes, so waiting for the ~30 ms `sync()`
    before the next batch only adds stall time.
  - `frame` does not batch mutations across frames and does 1 commit per mutation, dragging the hot shard down to
    1.1k/s. Each commit carries ~0.9 ms of fixed overhead in production.
- **Accordingly, the branch reverted timerless group commit** (`6180145`). The optimization only helped `ember dev`, where
  1.6 ms of latency does not matter.
- Between rounds sequential latency shifted from 36 to 61 ms across all three variants together: placement and platform
  conditions. Only within-round comparisons are valid.

## 3. CPU and rows per mutation in production (Cloudflare analytics)

During the hot-shard minutes (round 1), summing `cpuTime` and `rowsWritten` per minute per namespace:
- **timer:** 29.4 s CPU for ~139k outbound messages (~1 `mres` per mutation);
- **auto:** 22.7 s for ~117k;
- **result:** **~200 µs CPU per mutation** and **~2.7 rows written per mutation**.

This includes per-WebSocket-event overhead, since that protocol sends 1 frame per mutation. In local Miniflare the
same `put` costs ~30 µs. Production CPU costs ~6–7× the laptop per operation, so **CPU optimizations on the roadmap
carry ~6× more weight in production**. With full batches, the hot shard is CPU-bound (~3.3k/s × 200 µs ≈ 66% of one
core).

## 4. Official client protocol (batched frames + `ack`) and `maxBatch`

The loadgen gained `batch: true` (`batch` and `ack` features: all `mut`s in a turn packed into one frame, piggybacked acks), matching
what `EmberClient` does.

| Scenario (`timer` variant) | 1 frame per mutation | batched frames | batch + `maxBatch` 500 |
|---|---|---|---|
| hot shard 6×10 (r3 / r4) | 947/s; 54 ms | 1,044/s; 68 ms / 1,657/s; 32 ms | 1,134/s; 39 ms |
| hot shard 6×100 (r3 / r4) | 2,585/s; p50 198 ms | **5,715/s; 95 ms** / 5,193/s; 109 ms | **6,689/s; 80 ms**, 157 per commit |
| 8 shards × 50 (r3 / r4) | 5,759/s; 69 ms | **7,305/s; 46 ms** / 5,968/s | 6,235/s |

- **Batched frames more than double the hot shard** (2.2×) and cut p50 in half: per-WebSocket-event overhead in
  production is substantial. First-party clients already use `batch`; third-party SDKs and the old loadgen did not.
- **With batching, the hot shard hits the `maxBatch = 100` cap** (100.0 per commit). Raising it to 500 boosts throughput by 29% and drops p50
  from 109 to 80 ms. In unqueued cases (6×1, 6×10) run-to-run variance exceeds the difference.

## 5. Laptop (Campinas) → Convex cloud × Ember, round 7 (official clients)

Same harness as `convex-vs-ember.md`, runtime identical to `main` (after the revert). HTTP p50 RTT:
- Convex 155 ms (GRU edge);
- Ember 179 ms (VCP edge, DO in MIA/EWR).

Ember starts ~24 ms behind on the network.

| Scenario | Convex (#7) | Ember (#7) | Ember ÷ Convex |
|---|---|---|---|
| a. hot doc 6×10 | 45/s, p99 12,419 ms | **337/s, p99 292 ms** | 7.5× (p99 43×) |
| a. hot doc 6×100 | 31/s, p50 6,240 ms, p99 47,463 ms | **1,765/s, p50 309 ms, p99 536 ms** | **57×** (p99 **88×**) |
| a. hot doc 60×1 | 24/s, p99 7,888 ms | **269/s, p99 353 ms** | 11× |
| b. spread inserts 8×50 | 388/s, p50 941 ms | **2,057/s, p50 183 ms** | 5.3× |
| b. spread inserts 32×50 | 1,234/s, p50 1,187 ms | **7,774/s, p50 195 ms** | 6.3× |
| b. spread inserts 256×1 | 1,217/s | 1,338/s | 1.1× (RTT on both) |
| c. fan-out 100 (p50 / p99) | 189 / 297 ms | **181 / 221 ms** | ~1× / 1.3× |
| c. fan-out 430 (p50, updates) | 524 ms, **66%** | **197 ms, 100%** | 2.7× |
| d. socket query (p50) | 165–166 ms | 169–172 ms | tie (RTT) |
| d. HTTP query (p50) | 163–165 ms | 177–179 ms | Convex −14 ms (Ember's RTT is 24 ms worse) |
| e. bytes per update | 477 | **255** | 1.9× |
| f. new client, warm / after 100 s idle (p50) | 622 / 673 ms | **480 / 519 ms** | 1.3× |

Convex in-region today (action → `ctx.runMutation`, its most favorable measurement):
- `incr` on hot doc: 59/s at 60 in flight (1,348 OCC failures) and **26/s at 600 in flight (12,737 failures)**;
- `put`: 3,949/s at 256 in flight and 4,165/s at 800.

Ember in-region:
- **one shard** hits 5.7–6.7k/s inserts with the official protocol;
- 8 shards hit 7.3k/s;
- 32 shards hit 23k/s (`bench.md`, with the raw protocol).

Hot doc with read-modify-write was not measured in-region on Ember (the loadgen only has `put`); from the laptop it
hits 1.8k/s vs. Convex's 31/s.

## 6. How this updates the roadmap (`../local-bench/RESULTS.md`)

- **#0 (timerless group commit):** reverted; does not help in production and `auto` hurts.
- **New, cheap, and measured:**
  - **higher default `maxBatch`** (500, or adaptive based on queue depth): +29% on a hot shard;
  - **every client speaking `batch`** (third-party SDKs, `loadgen`, burst HTTP): 2.2×.
- **CPU per mutation becomes the primary lever for a hot shard:** ~200 µs in production vs. ~30 µs locally.
  Items #1–#6 and #12 (no-change dedup, fixed SQL per commit, single-pass JSON, lazy context, savepoint-free batch,
  compiled validation) cut CPU that is worth ~6× more in production. Estimate: −40–50% CPU, lifting a
  hot shard from ~6k/s to ~10k/s.
- **Latency:** the floor per mutation is the durable flush (~25–30 ms) plus RTT.
  - From Brazil, RTT (~150–180 ms) dominates both backends.
  - Remaining levers: placement (no DO in South America today), optimistic updates, and local queries (offline).
  - Ember does not get 100× lower end-to-end latency. It wins where Convex stalls: hot doc (57× throughput, 88×
    p99 from the laptop; not measured in-region on Ember, so there is no in-region multiple) and large fan-out (100% vs. 66% of
    updates).
- **Bill:** ~2.7 rows written per mutation today. Larger batches amortize the change-log row across more mutations.

## 7. Before × after the cheap optimizations (rounds 5 and 6, same day)

- **`before`:** `main` (4dbc7dc).
- **`after`:** commit 2454c61 on this branch:
  - default `maxBatch` 500;
  - `armAlarm()` only when the commit touched jobs, `_files`, outbox, or `next_maint`;
  - `next_maint` in memory;
  - single-pass JSON;
  - cached socket attachment.

Same loadgen, alternating order per group, 15 s per case.

| Scenario (in-region) | before r5 → after r5 | before r6 → after r6 |
|---|---|---|
| hot shard 6×100, batched frames | 5,193 → **7,390/s** (+42%); p50 107 → 72 ms | 4,286 → **5,492/s** (+28%); p50 131 → 105 ms |
| hot shard 6×10, batched frames | 1,155 → 1,353/s (+17%); p50 43 → 32 ms | 1,163 → 1,436/s (+23%); p50 45 → 37 ms |
| 8 shards × 50, batched frames | 6,805 → 6,956/s | 7,183 → 8,437/s (+17%) |
| hot shard 6×100, 1 frame per mutation | 2,767 → 3,145/s (+14%) | 1,816 → 2,860/s (+57%) |
| hot shard 6×10, 1 frame per mutation | 833 → 1,048/s (+26%) | 762 → 1,029/s (+35%) |
| 8 shards × 50, 1 frame per mutation | 5,161 → 5,814/s (+13%) | 5,170 → 5,454/s (+5%) |
| sequential 1 in flight, ack p50 | 40 → 36 ms | 41 → 36 ms |
| fan-out 100 / sub→snap | tie (44 / 37 ms) | tie within variance |

Account metrics (`durableObjectsPeriodicGroups`, `Shard` namespace, 17:19–17:34 UTC) divided by confirmed
benchmark mutations:

| | before | after | |
|---|---|---|---|
| CPU per mutation | 163 µs | **107 µs** | **−34%** |
| rows read per mutation | 1.02 | **0.75** | −26% (no `armAlarm` reads) |
| rows written per mutation | 1.62 | **1.49** | −8% (larger batches amortize the change log) |
| mutations in the same window | 648k | 771k | +19% |

In local Miniflare (`../local-bench/evidence/ab-{before,after}.txt`, median of 3, official client, 6×100):
- `put`: 33 → 28 µs/op;
- `incr`: 29 → 27 µs/op;
- `noop`: 14 → 13 µs/op.

The production gain is larger because SQL statements and fixed per-commit overhead cost more there.
