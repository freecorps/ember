# Megatenant harness (#233), local, SCALE 0.001

All runs valid. 3 runs per mode; cells are the median (min–max) over the valid runs only (mega: 3 valid of 3, spread: 3 valid of 3).

Commit `a7ea496d90`, 2026-12-06; Apple M3 (8 cores, 16 GiB), Darwin 27.2.0 arm64, bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta; load before each run 3.01, 1.68, 0.96, 1.67, 1.59, 1.49. Seed 233, ids end 2026-12-06T00:00:00.000Z. Whole run: 627 s.

Command: `RUNS=3 bun --conditions=@freecorps/ember-source run bench/megatenant/run.ts`

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| valid runs | 3 of 3 | 3 of 3 |
| rows loaded | 1,040,963 (1,040,963–1,040,963) | 1,040,782 (1,040,782–1,040,782) |
| import rows/s (closed loop, `loadWindow` batches in flight) | 44,386 (43,246–44,778) | 54,963 (53,982–55,259) |
| import batch p50 ms (500 docs) | 64.26 (64.2–64.46) | 64.07 (63.37–64.3) |
| import batch p99 ms | 227 (225–244) | 122 (119–125) |
| import: process CPU ÷ rows, µs (includes background) | 21 (21–22) | 18 (18–18) |
| import DO rows written per doc | 2.37 (2.37–2.37) | 2.37 (2.37–2.37) |
| DO size MiB (status) | 387 (387–387) | 389 (389–389) |
| SQLite files MiB (on disk) | 397 (397–400) | 452 (449–453) |
| mix: order create (15 lines + reserve): target /s | 150 (150–150) | 150 (150–150) |
| mix: order create (15 lines + reserve): achieved /s | 150 (150–150) | 150 (150–150) |
| mix: order create (15 lines + reserve): p50 ms (open loop) | 3.67 (3.63–3.68) | 3.37 (3.34–3.4) |
| mix: order create (15 lines + reserve): p99 ms (open loop) | 13.7 (13.39–14.16) | 11.29 (10.16–18.93) |
| mix: invoice post: target /s | 75 (75–75) | 75 (75–75) |
| mix: invoice post: achieved /s | 75 (75–75) | 75 (75–75) |
| mix: invoice post: p50 ms (open loop) | 1.23 (1.23–1.38) | 1.13 (1.12–1.22) |
| mix: invoice post: p99 ms (open loop) | 12.92 (12.75–13.29) | 9.33 (8.61–18.73) |
| mix: paginate page (50): target /s | 40 (40–40) | 40 (40–40) |
| mix: paginate page (50): achieved /s | 40 (40–40) | 40 (40–40) |
| mix: paginate page (50): p50 ms (open loop) | 2.14 (2.12–2.25) | 1.86 (1.82–1.9) |
| mix: paginate page (50): p99 ms (open loop) | 14.91 (14.9–16.05) | 12.68 (10.47–20.4) |
| mix: dashboard aggregates: target /s | 20 (20–20) | 20 (20–20) |
| mix: dashboard aggregates: achieved /s | 20 (20–20) | 20 (20–20) |
| mix: dashboard aggregates: p50 ms (open loop) | 2.58 (2.52–2.67) | 2.06 (2.03–2.16) |
| mix: dashboard aggregates: p99 ms (open loop) | 14.82 (14.23–15.82) | 12.07 (11.84–20.4) |
| mix: invoices actually posted /s | 74.5 (74.5–74.5) | 74.6 (74.6–74.6) |
| mix: board patch p50 ms (from the create's send time) | 3.6 (3.56–3.61) | 3.64 (3.63–3.68) |
| mix: board patch p99 ms | 13.52 (13.23–13.94) | 13.03 (9.55–21.1) |
| mix: patches delivered / expected | 1 (1–1) | 1 (1–1) |
| mix: server CPU % | 47 (47–47) | 44 (43–44) |
| mix: client CPU % | 7 (7–7) | 5 (5–5) |
| idle (polling only, no load): server CPU % | 0 (0–0) | 1 (1–1) |
| step 100/s: achieved creates/s | 100 (100–100) | 100 (100–100) |
| step 100/s: p50 ms (open loop) | 5.03 (4.98–5.1) | 5.08 (5.06–5.11) |
| step 100/s: p99 ms (open loop) | 17.55 (17.3–18.02) | 14.47 (13.54–15.66) |
| step 100/s: saturated runs | 0 (0–0) | 0 (0–0) |
| step 100/s: server CPU µs/create, net of idle | 3,340 (3,320–3,350) | 3,300 (3,220–3,330) |
| step 100/s: marginal server CPU µs per extra create (from the step below) | – | – |
| step 100/s: process CPU ÷ creates, µs (includes background) | 3,370 (3,360–3,380) | 3,420 (3,360–3,470) |
| step 100/s: server CPU % | 34 (34–34) | 34 (34–35) |
| step 100/s: DO rows written/create | 98 (98–98) | 98 (98–98) |
| step 100/s: creates per write batch | 1 (1–1) | 1 (1–1) |
| step 200/s: achieved creates/s | 200 (200–200) | 200 (200–200) |
| step 200/s: p50 ms (open loop) | 3.39 (3.39–3.4) | 3.39 (3.36–3.41) |
| step 200/s: p99 ms (open loop) | 12.77 (12.76–12.86) | 12.24 (11.01–12.48) |
| step 200/s: saturated runs | 0 (0–0) | 0 (0–0) |
| step 200/s: server CPU µs/create, net of idle | 2,260 (2,225–2,270) | 2,275 (2,215–2,290) |
| step 200/s: marginal server CPU µs per extra create (from the step below) | 1,196 (1,099–1,199) | 1,221 (1,210–1,279) |
| step 200/s: process CPU ÷ creates, µs (includes background) | 2,280 (2,240–2,285) | 2,345 (2,285–2,350) |
| step 200/s: server CPU % | 46 (45–46) | 47 (46–47) |
| step 200/s: DO rows written/create | 97.9 (97.9–97.9) | 98 (98–98) |
| step 200/s: creates per write batch | 1.07 (1.06–1.07) | 1 (1–1) |
| step 400/s: achieved creates/s | 400 (400–400) | 400 (400–400) |
| step 400/s: p50 ms (open loop) | 2.86 (2.78–2.89) | 2.27 (2.24–2.31) |
| step 400/s: p99 ms (open loop) | 16.89 (13.49–28.99) | 25.08 (16.85–44.91) |
| step 400/s: saturated runs | 0 (0–0) | 0 (0–0) |
| step 400/s: server CPU µs/create, net of idle | 1,645 (1,623–1,660) | 1,438 (1,435–1,443) |
| step 400/s: marginal server CPU µs per extra create (from the step below) | 1,030 (976–1,095) | 595 (584–670) |
| step 400/s: process CPU ÷ creates, µs (includes background) | 1,655 (1,630–1,667) | 1,470 (1,468–1,478) |
| step 400/s: server CPU % | 66 (65–67) | 59 (59–59) |
| step 400/s: DO rows written/create | 97.8 (97.8–97.8) | 98 (98–98) |
| step 400/s: creates per write batch | 1.25 (1.22–1.28) | 1.01 (1.01–1.01) |
| step 800/s: achieved creates/s | 795 (795–795) | 792 (792–792) |
| step 800/s: p50 ms (open loop) | 85.48 (83.31–101) | 120 (113–143) |
| step 800/s: p99 ms (open loop) | 168 (136–256) | 194 (192–238) |
| step 800/s: saturated runs | 1 (1–1) | 1 (1–1) |
| step 800/s: server CPU µs/create, net of idle | 1,105 (1,080–1,115) | 1,157 (1,109–1,179) |
| step 800/s: marginal server CPU µs per extra create (from the step below) | 563 (507–581) | 874 (768–914) |
| step 800/s: process CPU ÷ creates, µs (includes background) | 1,109 (1,085–1,119) | 1,175 (1,126–1,194) |
| step 800/s: server CPU % | 88 (86–89) | 93 (89–95) |
| step 800/s: DO rows written/create | 97.1 (97.1–97.1) | 97.4 (97.3–97.4) |
| step 800/s: creates per write batch | 24.62 (24.02–28.17) | 2.59 (2.51–2.9) |

Open loop: requests arrive at the target rate whatever the server does, and latency runs from each request's intended send time (a slow server delays the schedule and the delay counts). A step is saturated when it achieved under 95 % of its target, left requests unsent, sent them over 100 ms late at p99, its median request waited over 100 ms (the server queued the arrivals), its p50 was over 5 × the lowest p50 among the steps no other criterion saturated, or the p50 of its last third was over 2 × its first third's; `saturatedBy` in the JSON says which. Server CPU per create is net of an idle window (the same counter polling, no load, one step long): (window CPU − idle rate × window time) ÷ creates; the marginal figure is the rise in CPU rate over the rise in create rate from the step below. Medians and ranges cover the valid runs only; every run is in the JSON, a thrown one with the phases it had measured. Raw numbers (every run, engine counters by SQL statement kind, error latencies, send lag, WebSockets opened per window): `megatenant.json`; log: `megatenant.txt`.
