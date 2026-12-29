# Old rows to R2 (#222): one shard of 1,000,000 rows, `hot: "30d"`

Commit `a9a4178b4d`, 2026-12-29; AMD Ryzen 7 9800X3D 8-Core Processor, Miniflare with SQLite and R2 in memory. One run. 200,000 orders with four lines each, closed evenly over 730 days.

| | |
|---|---:|
| Rows that left | 958,000 (95.8%), in 479 files |
| The shard before / after | 283.4 MB / 51.5 MB (81.8% less) |
| In R2 | 28 MB, 29 bytes a row |
| The move | 61 s, 70.3 µs of workerd's CPU a row |
| Turns that take rows out, p50 / p99 / longest of 3,843 | 9.3 / 12.3 / 28.3 ms |
| Turns that read rows, p50 / p99 / longest of 2,036 | 4.7 / 18.1 / 23.3 ms |
| Turns that hash, pack or compare, p50 / p99 / longest of 4,178 | 1.2 / 5.3 / 19.5 ms |
| A query of one row meanwhile, p50 / p99 / p99.9 / slowest of 14,974 | 19.1 / 36.9 / 48.3 / 61.7 ms |
| The same at rest, of 1,219 | 1.6 / 2.7 / 4.5 / 9.3 ms |
| `DocSetHash` of shard and archive together | as before the move, in both tables |
| All 200,000 orders by `paginate`, 500 a page | the same, in the same order |
| Such a page before / after, p50 | 4 / 18.6 ms |
| Such a page before / after, p99 | 6.7 / 50.2 ms |
| A page of 50 orders of a year ago, just started: reads of R2, time | 2, 44.8 ms |
| The same page again: reads of R2, time (p50 of 20) | 0, 2 ms |
| And once more after another start: reads of R2, time | 0, 38.5 ms |
| The lines of one of its orders: reads of R2, time | 0, 3.7 ms |
