# Megatenant harness (#233), local, SCALE 0.001

All runs valid. 1 run per mode, cells are the median (min–max) over the runs that finished.

Commit `5707b6e881`, 2026-12-06; Apple M3 (8 cores, 16 GiB), Darwin 27.2.0 arm64, bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta; load before each run 2.03, 1.3. Seed 233, ids end 2026-12-06T00:00:00.000Z. Whole run: 208 s.

Command: `bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts`

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s (closed loop, `loadWindow` batches in flight) | 44,662 | 54,862 |
| import batch p50 ms (500 docs) | 65.03 | 64.41 |
| import batch p99 ms | 221 | 114 |
| import: process CPU ÷ rows, µs (includes background) | 22 | 18 |
| import DO rows written per doc | 2.37 | 2.37 |
| DO size MiB (status) | 387 | 389 |
| SQLite files MiB (on disk) | 397 | 453 |
| mix: order create (15 lines + reserve): target /s | 150 | 150 |
| mix: order create (15 lines + reserve): achieved /s | 150 | 150 |
| mix: order create (15 lines + reserve): p50 ms (open loop) | 3.68 | 3.4 |
| mix: order create (15 lines + reserve): p99 ms (open loop) | 12.94 | 10.98 |
| mix: invoice post: target /s | 75 | 75 |
| mix: invoice post: achieved /s | 75 | 75 |
| mix: invoice post: p50 ms (open loop) | 1.36 | 1.17 |
| mix: invoice post: p99 ms (open loop) | 12.49 | 8.81 |
| mix: paginate page (50): target /s | 40 | 40 |
| mix: paginate page (50): achieved /s | 40 | 40 |
| mix: paginate page (50): p50 ms (open loop) | 2.1 | 1.92 |
| mix: paginate page (50): p99 ms (open loop) | 14.94 | 11.67 |
| mix: dashboard aggregates: target /s | 20 | 20 |
| mix: dashboard aggregates: achieved /s | 20 | 20 |
| mix: dashboard aggregates: p50 ms (open loop) | 2.71 | 2.07 |
| mix: dashboard aggregates: p99 ms (open loop) | 15.08 | 12.14 |
| mix: invoices actually posted /s | 74.5 | 74.6 |
| mix: board patch p50 ms (from the create's send time) | 3.61 | 3.85 |
| mix: board patch p99 ms | 12.84 | 9.53 |
| mix: patches delivered / expected | 1 | 1 |
| mix: server CPU % | 47 | 44 |
| mix: client CPU % | 7 | 5 |
| idle (polling only, no load): server CPU % | 0 | 1 |
| step 100/s: achieved creates/s | 100 | 100 |
| step 100/s: p50 ms (open loop) | 5.05 | 5.04 |
| step 100/s: p99 ms (open loop) | 17.9 | 15.27 |
| step 100/s: saturated runs | 0 | 0 |
| step 100/s: server CPU µs/create, net of idle | 3,350 | 3,230 |
| step 100/s: marginal server CPU µs per extra create (from the step below) | – | – |
| step 100/s: process CPU ÷ creates, µs (includes background) | 3,380 | 3,360 |
| step 100/s: server CPU % | 34 | 34 |
| step 100/s: DO rows written/create | 98 | 98 |
| step 100/s: creates per write batch | 1 | 1 |
| step 200/s: achieved creates/s | 200 | 200 |
| step 200/s: p50 ms (open loop) | 3.38 | 3.39 |
| step 200/s: p99 ms (open loop) | 13.22 | 12.11 |
| step 200/s: saturated runs | 0 | 0 |
| step 200/s: server CPU µs/create, net of idle | 2,260 | 2,295 |
| step 200/s: marginal server CPU µs per extra create (from the step below) | 1,169 | 1,359 |
| step 200/s: process CPU ÷ creates, µs (includes background) | 2,275 | 2,360 |
| step 200/s: server CPU % | 46 | 47 |
| step 200/s: DO rows written/create | 97.9 | 98 |
| step 200/s: creates per write batch | 1.06 | 1 |
| step 400/s: achieved creates/s | 400 | 400 |
| step 400/s: p50 ms (open loop) | 2.66 | 2.27 |
| step 400/s: p99 ms (open loop) | 15.29 | 30.06 |
| step 400/s: saturated runs | 0 | 0 |
| step 400/s: server CPU µs/create, net of idle | 1,593 | 1,435 |
| step 400/s: marginal server CPU µs per extra create (from the step below) | 925 | 575 |
| step 400/s: process CPU ÷ creates, µs (includes background) | 1,600 | 1,468 |
| step 400/s: server CPU % | 64 | 59 |
| step 400/s: DO rows written/create | 97.8 | 98 |
| step 400/s: creates per write batch | 1.21 | 1.01 |
| step 800/s: achieved creates/s | 795 | 793 |
| step 800/s: p50 ms (open loop) | 84.35 | 106 |
| step 800/s: p99 ms (open loop) | 144 | 169 |
| step 800/s: saturated runs | 1 | 1 |
| step 800/s: server CPU µs/create, net of idle | 1,109 | 1,155 |
| step 800/s: marginal server CPU µs per extra create (from the step below) | 619 | 870 |
| step 800/s: process CPU ÷ creates, µs (includes background) | 1,112 | 1,171 |
| step 800/s: server CPU % | 88 | 93 |
| step 800/s: DO rows written/create | 97.1 | 97.4 |
| step 800/s: creates per write batch | 23.81 | 2.39 |

Open loop: requests arrive at the target rate whatever the server does, and latency runs from each request's intended send time (a slow server delays the schedule and the delay counts). A step is saturated when it achieved under 95 % of its target, left requests unsent, sent them over 100 ms late at p99, its median request waited over 100 ms (the server queued the arrivals), its p50 was over 5 × the lowest step's, or the p50 of its last third was over 2 × its first third's; `saturatedBy` in the JSON says which. Server CPU per create is net of an idle window (the same counter polling, no load, one step long): (window CPU − idle rate × window time) ÷ creates; the marginal figure is the rise in CPU rate over the rise in create rate from the step below. Raw numbers (every run, engine counters by SQL statement kind, error latencies, send lag, sockets opened per window): `megatenant.json`; log: `megatenant.txt`.
