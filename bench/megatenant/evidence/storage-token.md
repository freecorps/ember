# Storage benchmark (#251): `entries`, 50,000 rows, 14 indexes

Commit `8f3c3a1a66`, 2027-01-01; Apple M3, Node v24.22.1, SQLite 3.54.1, in memory, 4 KiB pages. Seed 251. Bytes are the same in every run; times are the median (min–max) of 5 runs' medians, in µs.

| | compact format 4 (new tables) | classic with native ids | classic with native ids and an indexed root token |
|---|---|---|---|
| **bytes per document** | **1,133.7** | **3,711.5** | **3,723.4** |
| the table's B-tree | 679.2 | 2,053.1 | 2,053.1 |
| of that, the rows | 603.4 | 1,670.3 | 1,673.8 |
| of the rows, index key columns | 231.5 | 1,283.1 | 1,283.1 |
| of the table, left empty in its pages | 60.2 | 367.8 | 364.3 |
| the indexes' B-trees | 454.5 | 1,658.4 | 1,670.3 |
| bytes per document without the empty space of pages | 1,024.1 | 3,149.2 | 3,163.6 |
| index bytes (both) ÷ the rest of the row | 1.84× | 7.6× | 7.56× |
| **documents in 10 GB** | **8,820,746** | **2,694,352** | **2,685,697** |
| insert, per document (batches of 100) | 26.6 (25.6–27.6) | 44.8 (44–47) | 46.3 (46.1–47.2) |
| `db.get` | 6.5 (6–6.6) | 6.8 (6.3–6.9) | 6.7 (6.5–6.8) |
| `withIndex` on 2 fields, `.unique()` | 19.3 (18.9–20.6) | 18.6 (18–19) | 18.2 (18.2–18.3) |
| `withIndex` on 2 of 3 fields, `.take(50)` | 124.2 (123.5–128) | 119.2 (118.8–120.3) | 120 (117.9–120.1) |
| `paginate`, 50 per page, newest first | 146.3 (145.9–150.7) | 141.1 (139.8–148.9) | 139.8 (139.2–140.3) |
| the same page again, by its `endCursor`, as a list on screen reads it after a change | 140.9 (140–146.5) | 132.2 (130.3–132.9) | 130.6 (129.8–132.5) |
| `patch` that moves the row in 4 indexes | 29.7 (29–31.4) | 35.8 (34.7–37.9) | 35.6 (35.1–37.7) |

All layouts use identical supplied native ids and batched inserts. The local adapter binds a stored integer root token for classicToken. An extra SQLite index covers that column. Every token is checked through the index before and after patches. Routing, child placement, forwarding and other runtime metadata are excluded.

Bytes per document for each index, as B-tree + duplicated encoded key. The integer token is counted in the table payload. Zero in the second term means there is no separate encoded key.

| index | compact4 | classicNative | classicToken |
|---|---|---|---|
| `by_org_customer_issued` | 67.6 + 47 | 158.8 + 126 | 158.8 + 126 |
| `by_customer` | 59.1 + 38 | 105.7 + 83 | 105.7 + 83 |
| `by_org_customer` | 59.1 + 38 | 144.6 + 117 | 144.6 + 117 |
| `by_org_seller` | 45.4 + 25.5 | 129.2 + 104.5 | 129.2 + 104.5 |
| `by_org_payment_due` | 35.1 + 17.3 | 120.7 + 96.3 | 120.7 + 96.3 |
| `by_org_status_issued` | 32.4 + 15.1 | 117.9 + 94.1 | 117.9 + 94.1 |
| `by_org_archived_issued` | 26.4 + 10 | 112.1 + 89 | 112.1 + 89 |
| `by_org_number` | 26.6 + 9 | 111.9 + 88 | 111.9 + 88 |
| `by_org_due` | 25.5 + 9 | 111.2 + 88 | 111.2 + 88 |
| `by_org_region` | 23.5 + 6.5 | 106.7 + 85.5 | 106.7 + 85.5 |
| `by_org_status` | 22 + 6.1 | 101.8 + 85.1 | 101.8 + 85.1 |
| `by_org_priority` | 19.7 + 3.4 | 101.3 + 82.4 | 101.3 + 82.4 |
| `by_external` | 12.1 + 6.6 | 25.8 + 20.2 | 25.8 + 20.2 |
| `by_org` | – | 100.9 + 79 | 100.9 + 79 |
| `by_creation_time` | – | 61 + 45 | 61 + 45 |
| `sqlite_autoindex_entries_1` | – | 48.6 + 0 | 48.6 + 0 |
| `by_token` | – | – | 12 + 0 |
