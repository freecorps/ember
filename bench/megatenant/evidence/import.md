# Import benchmark (#223): `ember import convex` from a snapshot

Commit `471ab3005c`, 2026-12-29; Apple M3, Node v24.22.1. One run of each case, up to 64 requests at once.

## The command alone

The target answers after 30 ms and stores nothing.

| Shards | Documents | Requests | Documents a request | Most at once | Plan, documents/s | Load, documents/s | Files and `finish` | Verify, documents/s | Largest RSS |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 99,668 | 202 | 498.3 | 1 | 227,034 | 13,487 | 0.1 s | 122,593 | 380 MB |
| 100 | 100,282 | 357 | 391.7 | 64 | 215,197 | 300,246 | 0.1 s | 115,799 | 418 MB |
| 5,000 | 114,517 | 10,001 | 22.9 | 64 | 205,228 | 35,575 | 2.7 s | 31,846 | 449 MB |
| 50,000 | 4,000,000 | 100,001 | 80 | 64 | 270,544 | 121,098 | 26.9 s | 74,416 | 1,384 MB |

## Into a real runtime

Miniflare with SQLite on disk, on the same machine: what a shard writes in production is not this.

| Shards | Documents | Documents a request | A request | Load, documents/s | Verify | Pairs of table and shard compared | That differ |
|---|---|---|---|---|---|---|---|
| 100 | 100,282 | 391.7 | 647 ms | 35,224 | 1.8 s | 700 | 0 |
