# Megatenant harness (#233), local, SCALE 0.001

All runs valid. 1 run per mode, cells are the median (min–max) over the runs.

Commit `e73a4061a9`, 2026-12-06; Apple M3 (8 cores, 16 GiB), Darwin 27.2.0 arm64, bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta; load before each run 1.72, 2.08. Seed 233, ids end 2026-12-06T00:00:00.000Z. Whole run: 188 s.

Command: `RUNS=1 bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts`

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s (closed loop, `loadWindow` batches in flight) | 44,929 | 54,990 |
| import batch p50 ms (500 docs) | 64.35 | 63.36 |
| import batch p99 ms | 222 | 120 |
| import server CPU µs/row | 21 | 18 |
| import DO rows written per doc | 2.37 | 2.37 |
| DO size MiB (status) | 387 | 389 |
| SQLite files MiB (on disk) | 400 | 452 |
| mix: order create (15 lines + reserve): target /s | 150 | 150 |
| mix: order create (15 lines + reserve): achieved /s | 150 | 150 |
| mix: order create (15 lines + reserve): p50 ms (open loop) | 3.64 | 3.35 |
| mix: order create (15 lines + reserve): p99 ms (open loop) | 14.49 | 10.85 |
| mix: invoice post: target /s | 75 | 75 |
| mix: invoice post: achieved /s | 75 | 75 |
| mix: invoice post: p50 ms (open loop) | 1.35 | 1.18 |
| mix: invoice post: p99 ms (open loop) | 14.39 | 9.98 |
| mix: paginate page (50): target /s | 40 | 40 |
| mix: paginate page (50): achieved /s | 40 | 40 |
| mix: paginate page (50): p50 ms (open loop) | 2.16 | 1.76 |
| mix: paginate page (50): p99 ms (open loop) | 15.69 | 12.42 |
| mix: dashboard aggregates: target /s | 20 | 20 |
| mix: dashboard aggregates: achieved /s | 20 | 20 |
| mix: dashboard aggregates: p50 ms (open loop) | 2.73 | 1.81 |
| mix: dashboard aggregates: p99 ms (open loop) | 15.57 | 10.8 |
| mix: invoices actually posted /s | 75 | 75 |
| mix: board patch p50 ms (from the create's send time) | 3.46 | 3.47 |
| mix: board patch p99 ms | 13.78 | 11.59 |
| mix: patches delivered / expected | 1 | 1 |
| mix: server CPU % | 46 | 43 |
| mix: client CPU % | 7 | 5 |
| step 100/s: achieved creates/s | 100 | 100 |
| step 100/s: p50 ms (open loop) | 4.63 | 5.02 |
| step 100/s: p99 ms (open loop) | 17.56 | 13.58 |
| step 100/s: saturated runs | 0 | 0 |
| step 100/s: server CPU µs/create | 2,820 | 3,210 |
| step 100/s: DO rows written/create | 98 | 98 |
| step 100/s: creates per write batch | 1 | 1 |
| step 200/s: achieved creates/s | 200 | 200 |
| step 200/s: p50 ms (open loop) | 3.36 | 3.37 |
| step 200/s: p99 ms (open loop) | 13.56 | 11.41 |
| step 200/s: saturated runs | 0 | 0 |
| step 200/s: server CPU µs/create | 2,245 | 2,300 |
| step 200/s: DO rows written/create | 98 | 98 |
| step 200/s: creates per write batch | 1.05 | 1 |
| step 400/s: achieved creates/s | 400 | 400 |
| step 400/s: p50 ms (open loop) | 2.87 | 2.78 |
| step 400/s: p99 ms (open loop) | 16.62 | 37.52 |
| step 400/s: saturated runs | 0 | 0 |
| step 400/s: server CPU µs/create | 1,702 | 1,533 |
| step 400/s: DO rows written/create | 97.8 | 98 |
| step 400/s: creates per write batch | 1.25 | 1.04 |
| step 800/s: achieved creates/s | 795 | 793 |
| step 800/s: p50 ms (open loop) | 90.97 | 110 |
| step 800/s: p99 ms (open loop) | 147 | 174 |
| step 800/s: saturated runs | 0 | 1 |
| step 800/s: server CPU µs/create | 1,123 | 1,175 |
| step 800/s: DO rows written/create | 97.1 | 97.4 |
| step 800/s: creates per write batch | 25.64 | 2.46 |

Open loop: requests arrive at the target rate whatever the server does, and latency runs from each request's intended send time (a slow server delays the schedule and the delay counts). A step is saturated when it achieved under 95 % of its target, left requests unsent, sent them over 100 ms late at p99, or its median request waited over 100 ms (the server queued the arrivals); `saturatedBy` in the JSON says which. Raw numbers (every run, engine counters by SQL statement kind, error latencies, send lag): `megatenant.json`; log: `megatenant.txt`.
