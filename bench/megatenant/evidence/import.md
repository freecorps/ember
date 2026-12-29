# Import benchmark (#223): `ember import convex` from a snapshot

Commit `51261184dd`, 2026-12-29; Apple M3, Node v24.22.1. One run of each case, up to 64 requests at once.

## The command alone

The target answers after 30 ms and stores nothing.

| Shards | Documents | Requests | Documents a request | Most at once | Plan, documents/s | Load, documents/s | Files and `finish` | Largest RSS |
|---|---|---|---|---|---|---|---|---|
| 1 | 99,668 | 202 | 498.3 | 1 | 212,060 | 13,394 | 0.1 s | 386 MB |
| 100 | 100,282 | 357 | 391.7 | 64 | 214,278 | 298,458 | 0.1 s | 413 MB |
| 5,000 | 114,517 | 10,001 | 22.9 | 64 | 199,855 | 35,498 | 2.7 s | 455 MB |

## Into a real runtime

Miniflare with SQLite on disk, on the same machine: what a shard writes in production is not this.

| Shards | Documents | Documents a request | A request | Load, documents/s | Verify | Pairs of table and shard compared | That differ |
|---|---|---|---|---|---|---|---|
| 100 | 100,282 | 391.7 | 619.1 ms | 35,064 | 2.4 s | 700 | 0 |
