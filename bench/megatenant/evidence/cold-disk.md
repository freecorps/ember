# Old rows to R2 (#222): one shard of 1,000,000 rows, `hot: "30d"`

Commit `df7df84fa4`, 2026-12-29; AMD Ryzen 7 9800X3D 8-Core Processor, Miniflare with SQLite and R2 on disk. One run. 200,000 orders with four lines each, closed evenly over 730 days.

| | |
|---|---:|
| Rows that left | 958,905 (95.9%), in 480 files |
| The shard before / after | 283.4 MB / 51.5 MB (81.8% less) |
| Of it, by table with its indexes | `_ember_changes` 19.9 MB, `_ember_cold_ids` 16.6 MB, `lines` 10.2 MB, `orders` 2.6 MB, `_ember_cold_times` 2 MB, `_ember_cold` 0.1 MB |
| In R2 | 28.1 MB, 29 bytes a row |
| The move | 88 s, 78.3 µs of workerd's CPU a row, with that of the queries below |
| From the commit that wakes the mover to its first timer, with the first read | 41 ms |
| The mover's work from one timer to the next, and no turn before the last timer is longer: | |
| … to read rows, p50 / p99 / longest of 3,834 | 3 / 7 / 21 ms |
| … to read the last ones of a file, or pack them, p50 / p99 / longest of 480 | 3 / 6 / 10 ms |
| … to pack the last ones, write the file to R2, read it back and hash its first rows, p50 / p99 / longest of 480 | 10 / 17 / 31 ms |
| … to take rows out, p50 / p99 / longest of 3,836 | 15 / 24 / 42 ms |
| … to hash the next rows, p50 / p99 / longest of 3,356 | 2 / 6 / 36 ms |
| (A turn made to keep a query waiting for 176 ms, by the same timers) | 173 ms |
| A query of one row meanwhile, p50 / p99 / p99.9 / slowest of 21,347 | 28.9 / 49.5 / 64.5 / 81.4 ms |
| The same at rest, of 1,218 | 1.6 / 2.8 / 5.6 / 7.3 ms |
| `DocSetHash` of shard and archive together | as before the move, in both tables |
| All 200,000 orders by `paginate`, 500 a page | the same, in the same order |
| And by the client's `watchPaginatedQuery`, which `usePaginatedQuery` is made of, every page live | the same, in the same order |
| Such a page before / after, p50 | 4 / 20 ms |
| Such a page before / after, p99 | 6.1 / 53.8 ms |
| A page of 50 orders of a year ago, just started: reads of R2, time | 2, 55.5 ms |
| The same page again: reads of R2, time (p50 of 20) | 0, 2.1 ms |
| And once more after another start: reads of R2, time | 0, 40.7 ms |
| The lines of one of its orders: reads of R2, time | 0, 3.7 ms |
