# Import benchmark (#223): `ember import convex` from a snapshot

Commit `634a520ec2`, 2026-12-29; Apple M3, Node v24.22.1. One run of each case, up to 64 requests at once.

## The command alone

The target answers after 30 ms and stores nothing.

| Shards | Documents | Requests | Documents a batch | Most batches at once | Plan, documents/s | Load, documents/s | Files and `finish` | Largest RSS |
|---|---|---|---|---|---|---|---|---|
| 1 | 99,668 | 211 | 491 | 1 | 196,197 | 12,988 | 0.1 s | 374 MB |
| 100 | 100,282 | 1,600 | 125.4 | 64 | 169,110 | 116,607 | 0.1 s | 407 MB |
| 5,000 | 114,517 | 75,000 | 3.3 | 64 | 179,494 | 3,007 | 2.7 s | 433 MB |

## Into a real runtime

Miniflare with SQLite on disk, on the same machine: what a shard writes in production is not this.

| Shards | Documents | Documents a batch | A batch | Load, documents/s | Verify | Pairs of table and shard compared | That differ |
|---|---|---|---|---|---|---|---|
| 100 | 100,282 | 125.4 | 127.8 ms | 29,126 | 2.6 s | 700 | 0 |
