# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `b9d1980257`, 2026-12-29; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | compact format 4, without `.shard()` | format 3 upgraded to 4 | format 3 upgraded to 4, without `.shard()` | compact format 3 (older tables) | compact format 2 (older still) | imported from Convex | imported from Convex, without `.shard()` | classic with Convex ids (older imports) |
|---|---|---|---|---|---|---|---|---|---|
| **bytes per document** | **1,133.7** | **2,160.8** | **1,133.7** | **2,160.8** | **3,692.5** | **3,692.5** | **1,185.1** | **2,208.3** | **3,680.3** |
| the table's B-tree | 679.2 | 1,214.4 | 679.2 | 1,214.4 | 2,056.1 | 2,056.1 | 678.6 | 1,209.9 | 2,053.1 |
| of that, the rows | 603.4 | 1,015.1 | 603.4 | 1,015.1 | 1,624.3 | 1,670.3 | 602.4 | 1,014.1 | 1,639.6 |
| of the rows, index key columns | 231.5 | 639.5 | 231.5 | 639.5 | 1,238.1 | 1,283.1 | 231.5 | 639.5 | 1,254.5 |
| of the table, left empty in its pages | 60.2 | 180.8 | 60.2 | 180.8 | 408.8 | 362.8 | 60.6 | 177.3 | 398.4 |
| the indexes' B-trees | 454.5 | 946.4 | 454.5 | 946.4 | 1,636.4 | 1,636.4 | 506.5 | 998.4 | 1,627.3 |
| bytes per document without the empty space of pages | 1,024.1 | 1,864.8 | 1,024.1 | 1,864.8 | 3,091.7 | 3,137.7 | 1,069.3 | 1,910 | 3,087.9 |
| index bytes (both) ÷ the rest of the row | 1.84× | 4.22× | 1.84× | 4.22× | 7.44× | 7.54× | 1.99× | 4.37× | 7.48× |
| **documents in 10 GB** | **8,820,746** | **4,627,907** | **8,820,746** | **4,627,907** | **2,708,220** | **2,708,220** | **8,437,845** | **4,528,334** | **2,717,141** |
| insert, per document (batches of 100) | 26 (25.5–26.2) | 30.8 (30.7–31.9) | 37.5 (37–37.9) | 37.6 (37.6–38.9) | 37.8 (37.6–38.6) | 38.3 (38.1–39.5) | 52.1 (51.9–54.1) | 75.8 (75.6–76.8) | 104.9 (104–105.2) |
| `db.get` | 5.5 (5.5–6.2) | 5.7 (5.5–6.1) | 5.7 (5.6–6.3) | 5.7 (5.5–5.8) | 5.5 (5.5–6) | 5.6 (5.5–5.8) | 6.6 (6.5–6.7) | 7.1 (6.9–7.1) | 6.8 (6.7–7.1) |
| `withIndex` on 2 fields, `.unique()` | 19.5 (19–21) | 19.1 (18.7–19.8) | 19.2 (19.1–20.8) | 19 (18.7–19.5) | 18.6 (18.2–19.1) | 18.3 (18.2–18.8) | 19.3 (19.1–19.6) | 19.2 (19.1–19.6) | 18.8 (18.1–19) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 122.8 (122.4–126.9) | 122.5 (121.6–125) | 122.9 (121.8–124.2) | 122.5 (121.6–123) | 121.4 (120.5–122) | 121 (120.5–122.3) | 122.7 (122.2–123.1) | 122.8 (122.1–123.5) | 119.1 (118.2–119.5) |
| `paginate`, 50 per page, newest first | 144.5 (142.3–151) | 146.1 (144.8–151.5) | 144.2 (142.7–146.2) | 146 (145–147) | 142 (140–142.3) | 140.7 (140.5–141.7) | 143.8 (142.1–144.2) | 146.5 (144.5–148.2) | 138.8 (138.2–140.2) |
| the same page again, by its `endCursor`, as a list on screen reads it after a change | 139.1 (136.1–146.5) | 140 (136.6–144.2) | 138.7 (137–140) | 140.9 (139.9–143.7) | 132.9 (129.7–135) | 132 (128.9–134.6) | 137.7 (136.7–144.5) | 141 (138.3–145) | 130.3 (128–131.5) |
| `patch` that moves the row in 4 indexes | 27.5 (26.8–29.5) | 30.1 (29.2–31.6) | 27.7 (27.1–29.8) | 30.5 (29.8–32.2) | 33 (32.2–34) | 32.3 (31.7–33.4) | 28.8 (28–30.4) | 33.3 (33–34) | 36 (35–37) |

Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only between the compact formats. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.

**The upgrade: format 3 upgraded to 4.** 18.1 µs per document over 123 steps, the longest 13 ms; 15 rows written per document; the database took 1.31× its bytes at the most. What `--dry-run` said of the bytes: 0.99× the real ones before, 1.05× after.

**The upgrade: format 3 upgraded to 4, without `.shard()`.** 20 µs per document over 123 steps, the longest 16 ms; 16 rows written per document; the database took 1.59× its bytes at the most. What `--dry-run` said of the bytes: 0.99× the real ones before, 1.02× after.

Bytes per document of each index, as B-tree + column in the row:

| index | compact4 | compact4tied | upgraded | upgradedtied | compact3 | compact2 | imported | importedtied | classic |
|---|---|---|---|---|---|---|---|---|---|
| `by_org_customer_issued` | 67.6 + 47 | 109.8 + 81 | 67.6 + 47 | 109.8 + 81 | 166.1 + 126 | 166.1 + 126 | 67.6 + 47 | 109.8 + 81 | 155.9 + 124 |
| `by_customer` | 59.1 + 38 | 59.1 + 38 | 59.1 + 38 | 59.1 + 38 | 114.2 + 83 | 114.2 + 83 | 59.1 + 38 | 59.1 + 38 | 103.1 + 81 |
| `by_org_customer` | 59.1 + 38 | 100.4 + 72 | 59.1 + 38 | 100.4 + 72 | 153 + 117 | 153 + 117 | 59.1 + 38 | 100.4 + 72 | 144.8 + 115 |
| `by_org_seller` | 45.4 + 25.5 | 84.4 + 59.5 | 45.4 + 25.5 | 84.4 + 59.5 | 135.2 + 104.5 | 135.2 + 104.5 | 45.4 + 25.5 | 84.4 + 59.5 | 126.2 + 102.5 |
| `by_org_payment_due` | 35.1 + 17.3 | 75 + 51.3 | 35.1 + 17.3 | 75 + 51.3 | 127.4 + 96.3 | 127.4 + 96.3 | 35.1 + 17.3 | 75 + 51.3 | 118.9 + 94.3 |
| `by_org_status_issued` | 32.4 + 15.1 | 71.8 + 49.1 | 32.4 + 15.1 | 71.8 + 49.1 | 124.8 + 94.1 | 124.8 + 94.1 | 32.4 + 15.1 | 71.8 + 49.1 | 115.4 + 92.1 |
| `by_org_archived_issued` | 26.4 + 10 | 66 + 44 | 26.4 + 10 | 66 + 44 | 118.2 + 89 | 118.2 + 89 | 26.4 + 10 | 66 + 44 | 109 + 87 |
| `by_org_number` | 26.6 + 9 | 65.1 + 43 | 26.6 + 9 | 65.1 + 43 | 117.3 + 88 | 117.3 + 88 | 26.6 + 9 | 65.1 + 43 | 109 + 86 |
| `by_org_due` | 25.5 + 9 | 64.6 + 43 | 25.5 + 9 | 64.6 + 43 | 118.9 + 88 | 118.9 + 88 | 25.5 + 9 | 64.6 + 43 | 109.4 + 86 |
| `by_org_region` | 23.5 + 6.5 | 62.8 + 40.5 | 23.5 + 6.5 | 62.8 + 40.5 | 110.8 + 85.5 | 110.8 + 85.5 | 23.5 + 6.5 | 62.8 + 40.5 | 102.5 + 83.5 |
| `by_org_status` | 22 + 6.1 | 62.3 + 40.1 | 22 + 6.1 | 62.3 + 40.1 | 110.9 + 85.1 | 110.9 + 85.1 | 22 + 6.1 | 62.3 + 40.1 | 102.5 + 83.1 |
| `by_org_priority` | 19.7 + 3.4 | 58.3 + 37.4 | 19.7 + 3.4 | 58.3 + 37.4 | 102.7 + 82.4 | 102.7 + 82.4 | 19.7 + 3.4 | 58.3 + 37.4 | 102.6 + 80.4 |
| `by_external` | 12.1 + 6.6 | 12.1 + 6.6 | 12.1 + 6.6 | 12.1 + 6.6 | 28.8 + 20.2 | 28.8 + 20.2 | 12.1 + 6.6 | 12.1 + 6.6 | 25.4 + 19.6 |
| `by_org` | – | 54.8 + 34 | – | 54.8 + 34 | 108 + 79 | 108 + 79 | – | 54.8 + 34 | 98.5 + 77 |
| `by_creation_time` | – | – | – | – | – | 0 + 45 | – | – | 59 + 43 |
| `by_id` | – | – | – | – | – | – | 52 + 0 | 52 + 0 | – |
| `sqlite_autoindex_entries_1` | – | – | – | – | – | – | – | – | 45.2 + 0 |
