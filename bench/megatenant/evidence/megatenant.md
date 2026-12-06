# Megatenant harness (#233), local, SCALE 0.001

All runs valid. 1 run per mode; cells are the median (min–max) over the valid runs only (mega: 1 valid of 1, spread: 1 valid of 1).

Commit `87eebb9d78`, 2026-12-06; Apple M3 (8 cores, 16 GiB), Darwin 27.2.0 arm64, bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta; load before each run 4.43, 2.23. Seed 233, ids end 2026-12-06T00:00:00.000Z. Whole run: 208 s.

Command: `RUNS=1 bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts`

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| valid runs | 1 of 1 | 1 of 1 |
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s (closed loop, `loadWindow` batches in flight) | 45,238 | 54,757 |
| import batch p50 ms (500 docs) | 64.24 | 64.15 |
| import batch p99 ms | 216 | 119 |
| import: process CPU ÷ rows, µs (includes background) | 21 | 18 |
| import DO rows written per doc | 2.37 | 2.37 |
| DO size MiB (status) | 387 | 389 |
| SQLite files MiB (on disk) | 400 | 452 |
| mix: order create (15 lines + reserve): target /s | 150 | 150 |
| mix: order create (15 lines + reserve): achieved /s | 150 | 150 |
| mix: order create (15 lines + reserve): p50 ms (open loop) | 3.67 | 3.37 |
| mix: order create (15 lines + reserve): p99 ms (open loop) | 13.07 | 10.51 |
| mix: invoice post: target /s | 75 | 75 |
| mix: invoice post: achieved /s | 75 | 75 |
| mix: invoice post: p50 ms (open loop) | 1.42 | 1.19 |
| mix: invoice post: p99 ms (open loop) | 12.69 | 9.38 |
| mix: paginate page (50): target /s | 40 | 40 |
| mix: paginate page (50): achieved /s | 40 | 40 |
| mix: paginate page (50): p50 ms (open loop) | 2.02 | 1.8 |
| mix: paginate page (50): p99 ms (open loop) | 15.05 | 12.13 |
| mix: dashboard aggregates: target /s | 20 | 20 |
| mix: dashboard aggregates: achieved /s | 20 | 20 |
| mix: dashboard aggregates: p50 ms (open loop) | 2.33 | 1.96 |
| mix: dashboard aggregates: p99 ms (open loop) | 13.78 | 12.04 |
| mix: invoices actually posted /s | 74.5 | 74.6 |
| mix: board patch p50 ms (from the create's send time) | 3.6 | 3.65 |
| mix: board patch p99 ms | 12.96 | 9.71 |
| mix: patches delivered / expected | 1 | 1 |
| mix: server CPU % | 47 | 43 |
| mix: client CPU % | 7 | 5 |
| idle (polling only, no load): server CPU % | 0 | 1 |
| step 100/s: achieved creates/s | 100 | 100 |
| step 100/s: p50 ms (open loop) | 4.88 | 4.9 |
| step 100/s: p99 ms (open loop) | 17.71 | 12.09 |
| step 100/s: saturated runs | 0 | 0 |
| step 100/s: server CPU µs/create, net of idle | 3,120 | 3,050 |
| step 100/s: marginal server CPU µs per extra create (from the step below) | – | – |
| step 100/s: process CPU ÷ creates, µs (includes background) | 3,150 | 3,190 |
| step 100/s: server CPU % | 32 | 32 |
| step 100/s: DO rows written/create | 98 | 98 |
| step 100/s: creates per write batch | 1 | 1 |
| step 200/s: achieved creates/s | 200 | 200 |
| step 200/s: p50 ms (open loop) | 3.36 | 3.33 |
| step 200/s: p99 ms (open loop) | 13.62 | 14.29 |
| step 200/s: saturated runs | 0 | 0 |
| step 200/s: server CPU µs/create, net of idle | 2,230 | 2,185 |
| step 200/s: marginal server CPU µs per extra create (from the step below) | 1,336 | 1,318 |
| step 200/s: process CPU ÷ creates, µs (includes background) | 2,245 | 2,255 |
| step 200/s: server CPU % | 45 | 45 |
| step 200/s: DO rows written/create | 97.9 | 98 |
| step 200/s: creates per write batch | 1.06 | 1 |
| step 400/s: achieved creates/s | 400 | 400 |
| step 400/s: p50 ms (open loop) | 2.8 | 2.25 |
| step 400/s: p99 ms (open loop) | 15.64 | 12.11 |
| step 400/s: saturated runs | 0 | 0 |
| step 400/s: server CPU µs/create, net of idle | 1,635 | 1,423 |
| step 400/s: marginal server CPU µs per extra create (from the step below) | 1,041 | 660 |
| step 400/s: process CPU ÷ creates, µs (includes background) | 1,643 | 1,457 |
| step 400/s: server CPU % | 66 | 58 |
| step 400/s: DO rows written/create | 97.8 | 98 |
| step 400/s: creates per write batch | 1.24 | 1.01 |
| step 800/s: achieved creates/s | 795 | 792 |
| step 800/s: p50 ms (open loop) | 89.47 | 117 |
| step 800/s: p99 ms (open loop) | 151 | 202 |
| step 800/s: saturated runs | 1 | 1 |
| step 800/s: server CPU µs/create, net of idle | 1,102 | 1,151 |
| step 800/s: marginal server CPU µs per extra create (from the step below) | 564 | 874 |
| step 800/s: process CPU ÷ creates, µs (includes background) | 1,106 | 1,169 |
| step 800/s: server CPU % | 88 | 93 |
| step 800/s: DO rows written/create | 97.1 | 97.4 |
| step 800/s: creates per write batch | 25.81 | 2.55 |

Open loop: requests arrive at the target rate whatever the server does, and latency runs from each request's intended send time (a slow server delays the schedule and the delay counts). A step is saturated when it achieved under 95 % of its target, left requests unsent, sent them over 100 ms late at p99, its median request waited over 100 ms (the server queued the arrivals), its p50 was over 5 × the lowest p50 among the steps no other criterion saturated, or the p50 of its last third was over 2 × its first third's; `saturatedBy` in the JSON says which. Server CPU per create is net of an idle window (the same counter polling, no load, one step long): (window CPU − idle rate × window time) ÷ creates; the marginal figure is the rise in CPU rate over the rise in create rate from the step below. Medians and ranges cover the valid runs only; every run is in the JSON, a thrown one with the phases it had measured. Raw numbers (every run, engine counters by SQL statement kind, error latencies, send lag, WebSockets opened per window): `megatenant.json`; log: `megatenant.txt`.
