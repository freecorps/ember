# Megatenant harness (#233), local, SCALE 0.001

Commit `65c8dc1c45`, 2026-12-06, Apple M3 (8 cores, 16 GiB), load 1.6 2 3.1, bun 1.4.2. Whole run: 186 s.

| | mega (1 shard) | spread (16 shards) |
|---|---|---|
| rows loaded | 1,040,963 | 1,040,782 |
| import rows/s | 44,817 | 55,374 |
| import seconds | 23.23 | 18.8 |
| import batch p50 / p99 ms (500 docs) | 64.16 / 217.69 | 62.75 / 124.93 |
| import server CPU µs/row (server / client CPU %) | 21 (96 / 22) | 18 (101 / 26) |
| DO rows written (per doc) | 2,463,432 (2.37) | 2,321,789 (2.23) |
| DO size (status / files on disk) | 387.1 MiB / 399.9 MiB | 389.0 MiB / 448.7 MiB |
| mix: order create (15 lines + reserve) /s, p50 / p99 ms | 425, 7.41 / 21.86 | 481, 7.46 / 15.86 |
| mix: invoice post /s, p50 / p99 ms | 213, 7.41 / 21.85 | 241, 7.45 / 15.97 |
| mix: paginate page (50) /s, p50 / p99 ms | 112, 15.14 / 32.3 | 130, 14.78 / 24.92 |
| mix: dashboard aggregates /s, p50 / p99 ms | 56, 15.07 / 32.32 | 65, 14.79 / 24.37 |
| mix: board patch latency p50 / p99 ms (50 subscribers) | 7.11 / 21.51 (63,790 / 63,790 delivered) | 7.5 / 15.69 (4,644 / 4,644 delivered) |
| mix: server / client CPU % | 90 / 11 | 94 / 7 |
| mix: DO rows written | 1,305,269 | 1,492,203 |
| mix: errors | 0 | 0 |
| step 1 in flight: creates/s, p50 / p99 ms, server CPU µs/op (server / client CPU %) | 263, 3.2 / 11.85, 2,113 (55 / 3 %) | 282, 3.27 / 9.41, 2,033 (57 / 4 %) |
| step 4 in flight: creates/s, p50 / p99 ms, server CPU µs/op (server / client CPU %) | 510, 5.88 / 18, 1,639 (84 / 3 %) | 643, 5.44 / 13.04, 1,417 (91 / 5 %) |
| step 16 in flight: creates/s, p50 / p99 ms, server CPU µs/op (server / client CPU %) | 647, 26.52 / 40.37, 1,301 (84 / 4 %) | 618, 24.89 / 65.4, 1,444 (89 / 6 %) |
| step 64 in flight: creates/s, p50 / p99 ms, server CPU µs/op (server / client CPU %) | 814, 77.81 / 98.24, 1,068 (87 / 4 %) | 716, 92.59 / 151.94, 1,293 (93 / 6 %) |

Raw numbers: `megatenant.json`; log: `megatenant.txt`.
