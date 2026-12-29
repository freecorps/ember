# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `a7cec49f39`, 2026-12-29; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | compact format 4, without `.shard()` | compact format 3 (older tables) | compact format 2 (older still) | classic with Convex ids (imported tables) |
|---|---|---|---|---|---|
| **bytes per document** | **1,133.7** | **2,160.8** | **3,692.5** | **3,692.5** | **3,680.3** |
| the table's B-tree | 679.2 | 1,214.4 | 2,056.1 | 2,056.1 | 2,053.1 |
| of that, the rows | 603.4 | 1,015.1 | 1,624.3 | 1,670.3 | 1,639.6 |
| of the rows, index key columns | 231.5 | 639.5 | 1,238.1 | 1,283.1 | 1,254.5 |
| of the table, left empty in its pages | 60.2 | 180.8 | 408.8 | 362.8 | 398.4 |
| the indexes' B-trees | 454.5 | 946.4 | 1,636.4 | 1,636.4 | 1,627.3 |
| bytes per document without the empty space of pages | 1,024.1 | 1,864.8 | 3,091.7 | 3,137.7 | 3,087.9 |
| index bytes (both) ÷ the rest of the row | 1.84× | 4.22× | 7.44× | 7.54× | 7.48× |
| **documents in 10 GB** | **8,820,746** | **4,627,907** | **2,708,220** | **2,708,220** | **2,717,141** |
| insert, per document (batches of 100) | 26.6 (26–27.9) | 31.4 (31.2–31.8) | 38.2 (37.7–39.3) | 38.4 (37.8–39.8) | 104.1 (103.8–105) |
| `db.get` | 6.5 (6.1–6.8) | 6.5 (6.1–6.9) | 6.5 (6–6.7) | 6.5 (6.2–6.8) | 7.6 (6.9–7.8) |
| `withIndex` on 2 fields, `.unique()` | 19.7 (19–20.8) | 19.1 (18.8–20.5) | 18.8 (18.7–19.3) | 18.6 (18.5–19.3) | 18.5 (18.2–19.5) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 125.4 (124.5–128.2) | 125.2 (123.6–128) | 123.8 (123.2–124.4) | 123.6 (123–125.8) | 121 (119–122) |
| `paginate`, 50 per page, newest first | 146.3 (144.9–152) | 149.3 (146.7–152.1) | 144 (142.8–145.7) | 144.4 (141.6–145.8) | 141.5 (140.4–143.5) |
| the same page again, by its `endCursor`, as a list on screen reads it after a change | 142.2 (137.7–148.8) | 143.8 (141.9–145.2) | 135.5 (134.2–136.5) | 134.9 (130–137.6) | 133.3 (130–135.7) |
| `patch` that moves the row in 4 indexes | 28.8 (27.6–29.9) | 31.1 (30.6–32.4) | 35.5 (32.8–35.6) | 33.9 (32.8–36) | 36.6 (34.7–37.4) |

Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only between the compact formats. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.

Bytes per document of each index, as B-tree + column in the row:

| index | compact4 | compact4tied | compact3 | compact2 | classic |
|---|---|---|---|---|---|
| `by_org_customer_issued` | 67.6 + 47 | 109.8 + 81 | 166.1 + 126 | 166.1 + 126 | 155.9 + 124 |
| `by_customer` | 59.1 + 38 | 59.1 + 38 | 114.2 + 83 | 114.2 + 83 | 103.1 + 81 |
| `by_org_customer` | 59.1 + 38 | 100.4 + 72 | 153 + 117 | 153 + 117 | 144.8 + 115 |
| `by_org_seller` | 45.4 + 25.5 | 84.4 + 59.5 | 135.2 + 104.5 | 135.2 + 104.5 | 126.2 + 102.5 |
| `by_org_payment_due` | 35.1 + 17.3 | 75 + 51.3 | 127.4 + 96.3 | 127.4 + 96.3 | 118.9 + 94.3 |
| `by_org_status_issued` | 32.4 + 15.1 | 71.8 + 49.1 | 124.8 + 94.1 | 124.8 + 94.1 | 115.4 + 92.1 |
| `by_org_archived_issued` | 26.4 + 10 | 66 + 44 | 118.2 + 89 | 118.2 + 89 | 109 + 87 |
| `by_org_number` | 26.6 + 9 | 65.1 + 43 | 117.3 + 88 | 117.3 + 88 | 109 + 86 |
| `by_org_due` | 25.5 + 9 | 64.6 + 43 | 118.9 + 88 | 118.9 + 88 | 109.4 + 86 |
| `by_org_region` | 23.5 + 6.5 | 62.8 + 40.5 | 110.8 + 85.5 | 110.8 + 85.5 | 102.5 + 83.5 |
| `by_org_status` | 22 + 6.1 | 62.3 + 40.1 | 110.9 + 85.1 | 110.9 + 85.1 | 102.5 + 83.1 |
| `by_org_priority` | 19.7 + 3.4 | 58.3 + 37.4 | 102.7 + 82.4 | 102.7 + 82.4 | 102.6 + 80.4 |
| `by_external` | 12.1 + 6.6 | 12.1 + 6.6 | 28.8 + 20.2 | 28.8 + 20.2 | 25.4 + 19.6 |
| `by_org` | – | 54.8 + 34 | 108 + 79 | 108 + 79 | 98.5 + 77 |
| `by_creation_time` | – | – | – | 0 + 45 | 59 + 43 |
| `sqlite_autoindex_entries_1` | – | – | – | – | 45.2 + 0 |
