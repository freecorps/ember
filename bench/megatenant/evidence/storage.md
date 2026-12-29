# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `3e3bbe939a`, 2026-12-29; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 3 (new tables) | compact format 2 (older tables) | classic with Convex ids (imported tables) |
|---|---|---|---|
| **bytes per document** | **3,692.5** | **3,692.5** | **3,680.3** |
| the table's B-tree | 2,056.1 | 2,056.1 | 2,053.1 |
| of that, the rows | 1,624.3 | 1,670.3 | 1,639.6 |
| of the rows, index key columns | 1,238.1 | 1,283.1 | 1,254.5 |
| of the table, left empty in its pages | 408.8 | 362.8 | 398.4 |
| the indexes' B-trees | 1,636.4 | 1,636.4 | 1,627.3 |
| bytes per document without the empty space of pages | 3,091.7 | 3,137.7 | 3,087.9 |
| index bytes (both) ÷ the rest of the row | 7.44× | 7.54× | 7.48× |
| **documents in 10 GB** | **2,708,220** | **2,708,220** | **2,717,141** |
| insert, per document (batches of 100) | 38.9 (38.5–40.3) | 39.7 (38.8–39.8) | 104.5 (104.4–106) |
| `db.get` | 6.6 (6.3–7) | 6.3 (6.2–6.6) | 7.2 (7.2–7.7) |
| `withIndex` on 2 fields, `.unique()` | 19 (18.9–19.7) | 18.8 (18.6–19.1) | 18.5 (18.4–19.1) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 121.9 (120.7–125.5) | 121.2 (120.7–121.9) | 118.7 (117.6–120) |
| `paginate`, 50 per page, newest first | 142 (140.3–145) | 141.6 (141–143) | 139.2 (137.7–140.7) |
| `patch` that moves the row in 4 indexes | 35.7 (33.8–36.1) | 34.1 (33.5–36.3) | 36.8 (35–38.9) |

Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only between the compact formats. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.

Bytes per document of each index, as B-tree + column in the row:

| index | compact3 | compact2 | classic |
|---|---|---|---|
| `by_org_customer_issued` | 166.1 + 126 | 166.1 + 126 | 155.9 + 124 |
| `by_org_customer` | 153 + 117 | 153 + 117 | 144.8 + 115 |
| `by_org_seller` | 135.2 + 104.5 | 135.2 + 104.5 | 126.2 + 102.5 |
| `by_org_payment_due` | 127.4 + 96.3 | 127.4 + 96.3 | 118.9 + 94.3 |
| `by_org_status_issued` | 124.8 + 94.1 | 124.8 + 94.1 | 115.4 + 92.1 |
| `by_org_archived_issued` | 118.2 + 89 | 118.2 + 89 | 109 + 87 |
| `by_org_due` | 118.9 + 88 | 118.9 + 88 | 109.4 + 86 |
| `by_org_number` | 117.3 + 88 | 117.3 + 88 | 109 + 86 |
| `by_customer` | 114.2 + 83 | 114.2 + 83 | 103.1 + 81 |
| `by_org_region` | 110.8 + 85.5 | 110.8 + 85.5 | 102.5 + 83.5 |
| `by_org_status` | 110.9 + 85.1 | 110.9 + 85.1 | 102.5 + 83.1 |
| `by_org` | 108 + 79 | 108 + 79 | 98.5 + 77 |
| `by_org_priority` | 102.7 + 82.4 | 102.7 + 82.4 | 102.6 + 80.4 |
| `by_external` | 28.8 + 20.2 | 28.8 + 20.2 | 25.4 + 19.6 |
| `by_creation_time` | – | 0 + 45 | 59 + 43 |
| `sqlite_autoindex_entries_1` | – | – | 45.2 + 0 |
