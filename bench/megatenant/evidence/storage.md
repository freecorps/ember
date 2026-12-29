# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `9ffaf029a9` (uncommitted changes: bench/megatenant/storage.ts, bench/megatenant/test/storage.test.ts, packages/email/test/cost.test.ts, packages/rate-limit/test/component.test.ts, packages/runtime/test/accept-sweep.ts, packages/runtime/test/batched-sql.test.ts, packages/runtime/test/compact-format.test.ts, packages/runtime/test/cut-turns.ts, packages/runtime/test/metrics.test.ts, packages/runtime/test/ops.test.ts, packages/runtime/test/rows-written.test.ts, packages/runtime/test/sqlite-text-bytes.test.ts, packages/runtime/test/turn-guard.test.ts, packages/workpool/test/component.test.ts), 2026-12-29; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | compact format 3 (older tables) | compact format 2 (older still) | classic with Convex ids (imported tables) |
|---|---|---|---|---|
| **bytes per document** | **2,160.8** | **3,692.5** | **3,692.5** | **3,680.3** |
| the table's B-tree | 1,214.4 | 2,056.1 | 2,056.1 | 2,053.1 |
| of that, the rows | 1,015.1 | 1,624.3 | 1,670.3 | 1,639.6 |
| of the rows, index key columns | 639.5 | 1,238.1 | 1,283.1 | 1,254.5 |
| of the table, left empty in its pages | 180.8 | 408.8 | 362.8 | 398.4 |
| the indexes' B-trees | 946.4 | 1,636.4 | 1,636.4 | 1,627.3 |
| bytes per document without the empty space of pages | 1,864.8 | 3,091.7 | 3,137.7 | 3,087.9 |
| index bytes (both) ÷ the rest of the row | 4.22× | 7.44× | 7.54× | 7.48× |
| **documents in 10 GB** | **4,627,907** | **2,708,220** | **2,708,220** | **2,717,141** |
| insert, per document (batches of 100) | 32.5 (31.7–33.4) | 38 (37.6–38.5) | 38.6 (38.5–38.7) | 105.3 (104.8–105.8) |
| `db.get` | 6.3 (6–6.7) | 6.2 (6–6.5) | 6.2 (6.2–7) | 7 (6.9–7.4) |
| `withIndex` on 2 fields, `.unique()` | 19 (18.8–20.6) | 18.5 (18.4–19.2) | 18.6 (18.4–19.4) | 18.6 (18.1–18.9) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 124.5 (122.6–128.2) | 121.7 (120.8–125.5) | 121.5 (120.9–123.7) | 119.8 (118.5–121) |
| `paginate`, 50 per page, newest first | 159.9 (158.9–165.1) | 142.7 (142.3–145) | 142.7 (141.1–143.5) | 141 (139.3–141.8) |
| `patch` that moves the row in 4 indexes | 30.7 (30.4–32.4) | 34.2 (33.4–35.7) | 33.3 (32.9–36.8) | 35.5 (34.8–37.6) |

Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only between the compact formats. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.

Bytes per document of each index, as B-tree + column in the row:

| index | compact4 | compact3 | compact2 | classic |
|---|---|---|---|---|
| `by_org_customer_issued` | 109.8 + 81 | 166.1 + 126 | 166.1 + 126 | 155.9 + 124 |
| `by_org_customer` | 100.4 + 72 | 153 + 117 | 153 + 117 | 144.8 + 115 |
| `by_org_seller` | 84.4 + 59.5 | 135.2 + 104.5 | 135.2 + 104.5 | 126.2 + 102.5 |
| `by_org_payment_due` | 75 + 51.3 | 127.4 + 96.3 | 127.4 + 96.3 | 118.9 + 94.3 |
| `by_org_status_issued` | 71.8 + 49.1 | 124.8 + 94.1 | 124.8 + 94.1 | 115.4 + 92.1 |
| `by_org_archived_issued` | 66 + 44 | 118.2 + 89 | 118.2 + 89 | 109 + 87 |
| `by_org_number` | 65.1 + 43 | 117.3 + 88 | 117.3 + 88 | 109 + 86 |
| `by_org_due` | 64.6 + 43 | 118.9 + 88 | 118.9 + 88 | 109.4 + 86 |
| `by_org_region` | 62.8 + 40.5 | 110.8 + 85.5 | 110.8 + 85.5 | 102.5 + 83.5 |
| `by_org_status` | 62.3 + 40.1 | 110.9 + 85.1 | 110.9 + 85.1 | 102.5 + 83.1 |
| `by_customer` | 59.1 + 38 | 114.2 + 83 | 114.2 + 83 | 103.1 + 81 |
| `by_org_priority` | 58.3 + 37.4 | 102.7 + 82.4 | 102.7 + 82.4 | 102.6 + 80.4 |
| `by_org` | 54.8 + 34 | 108 + 79 | 108 + 79 | 98.5 + 77 |
| `by_external` | 12.1 + 6.6 | 28.8 + 20.2 | 28.8 + 20.2 | 25.4 + 19.6 |
| `by_creation_time` | – | – | 0 + 45 | 59 + 43 |
| `sqlite_autoindex_entries_1` | – | – | – | 45.2 + 0 |
