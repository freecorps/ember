# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `569fe01048`, 2027-01-01; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | classic with native ids |
|---|---|---|
| **bytes per document** | **1,133.7** | **3,711.5** |
| the table's B-tree | 679.2 | 2,053.1 |
| of that, the rows | 603.4 | 1,670.3 |
| of the rows, index key columns | 231.5 | 1,283.1 |
| of the table, left empty in its pages | 60.2 | 367.8 |
| the indexes' B-trees | 454.5 | 1,658.4 |
| bytes per document without the empty space of pages | 1,024.1 | 3,149.2 |
| index bytes (both) ÷ the rest of the row | 1.84× | 7.6× |
| **documents in 10 GB** | **8,820,746** | **2,694,352** |
| insert, per document (batches of 100) | 26.3 (25.8–27.5) | 45.1 (44.5–45.5) |
| `db.get` | 6.2 (5.8–6.6) | 6.6 (6.2–7.3) |
| `withIndex` on 2 fields, `.unique()` | 18.8 (18.5–20.8) | 18.3 (17.8–18.6) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 121.1 (120.4–124.9) | 117.5 (116.9–117.9) |
| `paginate`, 50 per page, newest first | 143 (142–146.8) | 137.5 (136.4–140.2) |
| the same page again, by its `endCursor`, as a list on screen reads it after a change | 137.1 (134.8–141.7) | 128.2 (126.1–134.6) |
| `patch` that moves the row in 4 indexes | 28.4 (27.8–30.3) | 34 (33.5–36.1) |

Both layouts use identical native ids and batched inserts. The classic layout includes full keys and the id index. This comparison excludes the range token index, routing and other range metadata.

Bytes per document of each index, as B-tree + column in the row:

| index | compact4 | classicNative |
|---|---|---|
| `by_org_customer_issued` | 67.6 + 47 | 158.8 + 126 |
| `by_customer` | 59.1 + 38 | 105.7 + 83 |
| `by_org_customer` | 59.1 + 38 | 144.6 + 117 |
| `by_org_seller` | 45.4 + 25.5 | 129.2 + 104.5 |
| `by_org_payment_due` | 35.1 + 17.3 | 120.7 + 96.3 |
| `by_org_status_issued` | 32.4 + 15.1 | 117.9 + 94.1 |
| `by_org_archived_issued` | 26.4 + 10 | 112.1 + 89 |
| `by_org_number` | 26.6 + 9 | 111.9 + 88 |
| `by_org_due` | 25.5 + 9 | 111.2 + 88 |
| `by_org_region` | 23.5 + 6.5 | 106.7 + 85.5 |
| `by_org_status` | 22 + 6.1 | 101.8 + 85.1 |
| `by_org_priority` | 19.7 + 3.4 | 101.3 + 82.4 |
| `by_external` | 12.1 + 6.6 | 25.8 + 20.2 |
| `by_org` | – | 100.9 + 79 |
| `by_creation_time` | – | 61 + 45 |
| `sqlite_autoindex_entries_1` | – | 48.6 + 0 |
