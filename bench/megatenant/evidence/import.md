# Import benchmark (#223): `ember import convex` from a snapshot

Commit `d481212407`, 2026-12-29; Apple M3, Node v24.22.1. One run of each case, up to 64 requests at once.

## The command alone

The target answers after 30 ms and stores nothing.

| Shards | Documents | Requests | Documents a request | Most at once | Plan, documents/s | Load, documents/s | Files and `finish` | Verify, documents/s | Largest RSS |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 99,668 | 202 | 498.3 | 1 | 192,409 | 13,454 | 0.1 s | 120,810 | 377 MB |
| 100 | 100,282 | 357 | 391.7 | 64 | 208,921 | 295,817 | 0.1 s | 116,202 | 420 MB |
| 5,000 | 114,517 | 10,001 | 22.9 | 64 | 202,327 | 36,552 | 2.7 s | 32,051 | 450 MB |
| 50,000 | 4,000,000 | 100,001 | 80 | 64 | 265,604 | 129,773 | 26.9 s | 74,527 | 1,111 MB |
| 2,000, skewed | 4,000,000 | 10,959 | 446.5 | 64 | 281,551 | 121,921 | 2.2 s | 135,144 | 1,280 MB |

## Into a real runtime

Miniflare with SQLite on disk, on the same machine: what a shard writes in production is not this.

| Shards | Documents | Documents a request | A request | Load, documents/s | Verify | Pairs of table and shard compared | That differ |
|---|---|---|---|---|---|---|---|
| 100 | 100,282 | 391.7 | 634.7 ms | 35,027 | 1.8 s | 700 | 0 |
