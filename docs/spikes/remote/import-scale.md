# R31: an import into a real deployment, small (#223)

`ember import convex` was measured against a target on the same laptop ([PERFORMANCE.md](../../PERFORMANCE.md#import-from-convex-223-local)).
Two numbers of the plan for 100 million documents ([#283](https://github.com/freecorps/ember/issues/283)) need Cloudflare: how long a
shard takes to answer a request with up to 500 documents, and how many rows a document writes, which is most of what an import costs.

Driver: [`scripts/import-scale.ts`](scripts/import-scale.ts) (`local | deploy load files destroy | analytics`).

**Status: run on 2026-12-29, inside the bench envelope. It says nothing of the rate at 100 million documents: Deferred — full scale unmeasured.**

## Result

A laptop in Brazil, shards in `enam`, every shard new, the tables of `bench/megatenant`. One run of each load. `verify` found no
difference after any of them.

| | 10 shards | 16 shards | 64 shards | 900 shards |
|---|---|---|---|---|
| documents | 4,969 | 31,973 | 64,195 | 28,859 |
| requests under way, at most | 16 | 16 | 64 | 64 |
| documents a request | 355 | 450 | 391 | 32 |
| `import/load`, p50 / p95 | 577 / 755 ms | 358 / 759 ms | 430 / 1,249 ms | 412 / 595 ms |
| load | 0.9 s | 2.0 s | 2.3 s | 6.4 s |
| documents/s | 5,352 | 15,909 | 28,414 | 4,547 |
| rows written a document | 3.58 | 3.35 | 3.55 | 15.26 |
| `verify` | 0.4 s | 0.7 s | 0.7 s | 2.7 s |

`import/finish` takes about 200 ms, once a shard. A request that ends in the Worker takes 26 ms (p50), but it has no body, so this
does not say how much of a load's time is the upload and how much is the shard's.

- **What it costs, with these tables: about 3.15 rows a document and 390 a new shard.** Worked out from the second and the last load; it gives the other two
  within 10%. 100 million documents in 50,000 shards would be 335 million rows, $335 at $1 a million.
- **What 200,000 documents/s needs: more upload and more requests under way than here.** At 226 bytes a document it is 45 MB/s. The load
  into 64 shards sent 6.4 MB/s, and the files below went at 5.7 MB/s, so that load may show the laptop's upload and not Cloudflare. It is
  also 400 full requests a second. At the medians here, that is at least 145 to 170 under way at any time, where the default is 64. The
  loads are too short to show a steady rate: they last a few times as long as one request.
- **Small shards cost more.** With 32 documents a shard, nearly all of the time and most of the rows are the shard's own.

**Files.** 8 of 15 MB and 30 of 1 MB with the same bytes, in 10 shards, up to 64 at once: 150 MB in 26 s, no error, the slowest 15.7 s. The
laptop's upload is the limit. Shards that put the same bytes at once do not meet in the bucket, since each has keys of its own. Within
a shard three files with the same bytes did, and all passed.

## What went wrong before it went right

All three are Cloudflare being some seconds behind, and #1062 has the details.

- A new workers.dev address answers Cloudflare's own 404 page now and then, after it has answered well. The driver waits for 200 good
  answers in a row.
- A bucket made again under the name of one just deleted refuses its rules. Each run has a name of its own.
- **5 of 8 small runs that began in the first seconds after the deploy failed** at an `import/load` with Cloudflare's own
  `internal error; reference = <id>`. The Worker told it as an error that a retry cannot help, so the import stopped. The four
  whose address took longer to settle passed.

## Rows, and what is left

793,572 rows written by the shards' own count (388 of them by the files), of the million that a run may write. Cloudflare's analytics
had no figure for them 12 minutes later, so its own count is not compared. The live log had five entries `outcome unknown of the
Worker`, and no request of the evidence failed. Twelve small runs, to find the cause of that error, wrote under
20,000 each.

Listed after the last run: no Worker, queue, bucket, database or namespace of this bench is left. The full run's own teardown left its
bucket, which `ember destroy` keeps while it has files (`left` in the evidence); it was emptied and deleted by hand. The driver does so by
itself now, which no run has tried yet.

Evidence: [`evidence/import-scale.json`](evidence/import-scale.json).
