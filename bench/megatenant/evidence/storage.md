# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `2a8d854c48`, 2026-12-29; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | compact format 4, without `.shard()` | format 3 upgraded to 4 | format 3 upgraded to 4, without `.shard()` | compact format 3 (older tables) | compact format 2 (older still) | classic with Convex ids (imported tables) |
|---|---|---|---|---|---|---|---|
| **bytes per document** | **1,133.7** | **2,160.8** | **1,133.7** | **2,160.8** | **3,692.5** | **3,692.5** | **3,680.3** |
| the table's B-tree | 679.2 | 1,214.4 | 679.2 | 1,214.4 | 2,056.1 | 2,056.1 | 2,053.1 |
| of that, the rows | 603.4 | 1,015.1 | 603.4 | 1,015.1 | 1,624.3 | 1,670.3 | 1,639.6 |
| of the rows, index key columns | 231.5 | 639.5 | 231.5 | 639.5 | 1,238.1 | 1,283.1 | 1,254.5 |
| of the table, left empty in its pages | 60.2 | 180.8 | 60.2 | 180.8 | 408.8 | 362.8 | 398.4 |
| the indexes' B-trees | 454.5 | 946.4 | 454.5 | 946.4 | 1,636.4 | 1,636.4 | 1,627.3 |
| bytes per document without the empty space of pages | 1,024.1 | 1,864.8 | 1,024.1 | 1,864.8 | 3,091.7 | 3,137.7 | 3,087.9 |
| index bytes (both) ÷ the rest of the row | 1.84× | 4.22× | 1.84× | 4.22× | 7.44× | 7.54× | 7.48× |
| **documents in 10 GB** | **8,820,746** | **4,627,907** | **8,820,746** | **4,627,907** | **2,708,220** | **2,708,220** | **2,717,141** |
| insert, per document (batches of 100) | 26.5 (26.1–27.3) | 31.1 (30.7–31.5) | 37.9 (37.7–41.1) | 38.1 (37.7–38.3) | 38.2 (37.7–39.5) | 38.8 (38.8–40) | 104.6 (104.4–104.9) |
| `db.get` | 6.5 (6.2–6.8) | 6.4 (6.2–6.9) | 6.5 (6.1–6.6) | 6.4 (6–6.9) | 6.1 (6.1–6.6) | 6.3 (6.1–6.5) | 7.1 (6.9–7.6) |
| `withIndex` on 2 fields, `.unique()` | 19.7 (19.2–20.9) | 19.2 (18.7–20.4) | 19.4 (19–20.3) | 19.1 (18.7–20) | 18.7 (18.3–19.1) | 18.7 (18.3–19.1) | 18.5 (18.2–19.1) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 123.1 (122–128.6) | 122.4 (121.2–126.9) | 122.8 (121.8–124.5) | 123.5 (122.2–125) | 121.7 (121.1–124.3) | 121.6 (121–123.1) | 118.8 (118.2–119.3) |
| `paginate`, 50 per page, newest first | 144.7 (142.9–150.7) | 146.6 (145.3–149.8) | 143.3 (141.4–146.6) | 146.1 (145.4–149) | 141.9 (139.7–144.8) | 141.5 (140.5–143.4) | 139.4 (138.2–141.8) |
| the same page again, by its `endCursor`, as a list on screen reads it after a change | 138.3 (136.5–146.8) | 141.3 (139.2–144) | 138.5 (135.9–142) | 140.5 (137–149.7) | 132.8 (130.5–135.9) | 133.6 (130.8–138.4) | 128.4 (127.9–132.4) |
| `patch` that moves the row in 4 indexes | 28.2 (27.5–30.1) | 30.6 (30.2–33.3) | 29 (28–30.4) | 30.9 (30.2–34.2) | 33.5 (33–35.8) | 33.2 (32.8–34.4) | 35.2 (34.2–36.8) |

Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only between the compact formats. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.

**The upgrade: format 3 upgraded to 4.** 18.1 µs per document over 123 steps, the longest 13.1 ms; 15 rows written per document; the database took 1.31× its bytes at the most. What `--dry-run` said of the bytes: 0.99× the real ones before, 1.05× after.

**The upgrade: format 3 upgraded to 4, without `.shard()`.** 20.1 µs per document over 123 steps, the longest 16.1 ms; 16 rows written per document; the database took 1.59× its bytes at the most. What `--dry-run` said of the bytes: 0.99× the real ones before, 1.02× after.

Bytes per document of each index, as B-tree + column in the row:

| index | compact4 | compact4tied | upgraded | upgradedtied | compact3 | compact2 | classic |
|---|---|---|---|---|---|---|---|
| `by_org_customer_issued` | 67.6 + 47 | 109.8 + 81 | 67.6 + 47 | 109.8 + 81 | 166.1 + 126 | 166.1 + 126 | 155.9 + 124 |
| `by_customer` | 59.1 + 38 | 59.1 + 38 | 59.1 + 38 | 59.1 + 38 | 114.2 + 83 | 114.2 + 83 | 103.1 + 81 |
| `by_org_customer` | 59.1 + 38 | 100.4 + 72 | 59.1 + 38 | 100.4 + 72 | 153 + 117 | 153 + 117 | 144.8 + 115 |
| `by_org_seller` | 45.4 + 25.5 | 84.4 + 59.5 | 45.4 + 25.5 | 84.4 + 59.5 | 135.2 + 104.5 | 135.2 + 104.5 | 126.2 + 102.5 |
| `by_org_payment_due` | 35.1 + 17.3 | 75 + 51.3 | 35.1 + 17.3 | 75 + 51.3 | 127.4 + 96.3 | 127.4 + 96.3 | 118.9 + 94.3 |
| `by_org_status_issued` | 32.4 + 15.1 | 71.8 + 49.1 | 32.4 + 15.1 | 71.8 + 49.1 | 124.8 + 94.1 | 124.8 + 94.1 | 115.4 + 92.1 |
| `by_org_archived_issued` | 26.4 + 10 | 66 + 44 | 26.4 + 10 | 66 + 44 | 118.2 + 89 | 118.2 + 89 | 109 + 87 |
| `by_org_number` | 26.6 + 9 | 65.1 + 43 | 26.6 + 9 | 65.1 + 43 | 117.3 + 88 | 117.3 + 88 | 109 + 86 |
| `by_org_due` | 25.5 + 9 | 64.6 + 43 | 25.5 + 9 | 64.6 + 43 | 118.9 + 88 | 118.9 + 88 | 109.4 + 86 |
| `by_org_region` | 23.5 + 6.5 | 62.8 + 40.5 | 23.5 + 6.5 | 62.8 + 40.5 | 110.8 + 85.5 | 110.8 + 85.5 | 102.5 + 83.5 |
| `by_org_status` | 22 + 6.1 | 62.3 + 40.1 | 22 + 6.1 | 62.3 + 40.1 | 110.9 + 85.1 | 110.9 + 85.1 | 102.5 + 83.1 |
| `by_org_priority` | 19.7 + 3.4 | 58.3 + 37.4 | 19.7 + 3.4 | 58.3 + 37.4 | 102.7 + 82.4 | 102.7 + 82.4 | 102.6 + 80.4 |
| `by_external` | 12.1 + 6.6 | 12.1 + 6.6 | 12.1 + 6.6 | 12.1 + 6.6 | 28.8 + 20.2 | 28.8 + 20.2 | 25.4 + 19.6 |
| `by_org` | – | 54.8 + 34 | – | 54.8 + 34 | 108 + 79 | 108 + 79 | 98.5 + 77 |
| `by_creation_time` | – | – | – | – | – | 0 + 45 | 59 + 43 |
| `sqlite_autoindex_entries_1` | – | – | – | – | – | – | 45.2 + 0 |
