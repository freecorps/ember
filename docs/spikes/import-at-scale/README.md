# Spike: import at scale (#223)

Evidence for [docs/design/import-at-scale.md](../../design/import-at-scale.md). The documents are `bench/megatenant`'s (#233), about 280 bytes each as JSON, written as a Convex snapshot by [`import-snapshot.ts`](../../../bench/megatenant/import-snapshot.ts): Convex ids, each table in the order of its ids. Take the heavy lock first.

```sh
bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/baseline.ts   # the importer as it was at 4a8450ba2; ROWS, SHARDS=1,100,5000
bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/staged.ts     # the prototype; ROWS, SHARDS, RTT, WINDOW, PARTS
bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/read.ts       # what bounds the plan step; ROWS
```

Both importers send to a target that stores nothing, so these are numbers of the CLI and of the protocol, not of shards. Apple silicon laptop, Bun 1.4.2, 2026-12-29, one run of each.

## The importer as it was

At commit `4a8450ba2`, before the plan. (The command measures the importer of the commit that it runs in; `bun run bench:import` in `bench/megatenant` is what measures it from now on.)

The target answers at once.

| Shards | Documents | Batches | Documents a batch | Requests | Documents/s | Largest RSS |
|---|---|---|---|---|---|---|
| 1 | 99,668 | 203 | 491 | 211 | 330,638 | 152 MB |
| 100 | 100,282 | 2,300 | 43.6 | 3,100 | 209,869 | 151 MB |
| 5,000 | 114,517 | 83,159 | 1.4 | 123,159 | 2,127 | not measured |

Every 5,000 lines the importer sends what it holds for every shard, so that its checkpoint is one line number. A snapshot is in the order of random ids, so with many shards each of those sends is one or two documents. The requests also go one after the other: 123,159 of them at 30 ms are an hour, for 114,517 documents. The rate at 5,000 shards is low without any network too. For each (shard, table) the importer writes its whole state file again, with the list of all shards.

## The prototype

First every document goes through the importer's own pipeline to one of 64 files, by a hash of its shard. Then each file is read, sorted by (shard, table, time, id) and sent, one request at a time for each shard. The target answers after 30 ms. No resume, no checks.

| Shards | Documents | Window | Plan, documents/s | Load, documents/s | Requests | Documents a request | Largest RSS |
|---|---|---|---|---|---|---|---|
| 1 | 99,668 | 64 (1 used) | 558,212 | 15,268 | 200 | 498 | 191 MB |
| 100 | 100,282 | 64 (6 used) | 497,127 | 39,042 | 256 | 392 | 266 MB |
| 5,000 | 114,517 | 64 | 472,405 | 45,180 | 5,000 | 22.9 | 283 MB |
| 5,000 | 114,517 | 512 (182 used) | 485,224 | 103,074 | 5,000 | 22.9 | 270 MB |
| 5,000 | 1,007,784 | 512 (182 used) | 452,982 | 757,152 | 5,000 | 201.6 | 642 MB |

- A request carries documents of several tables. With one table a request, the last-but-one row would need up to seven times as many.
- One shard takes one batch after another, so it is bound by the round trip: 500 documents in 30 ms and the time to write them.
- The window was not full where 2 of the 64 files held fewer shards than it has places.
- The plan takes 285 MB on disk: 1.27 times the 225 MB of uncompressed tables. These documents compress well, to a ZIP of 77 MB.
- The plan's rate leaves out what the importer does with files, bodies and the check of a document. An independent review measured 1.4 µs a document for that, on top of about 2.1: some 280,000 documents/s.
- Larger parts (about 71 MB) took 725 MB of memory, in the same review.

## Reading the snapshot

About 300,000 documents (`ROWS`), one process.

| | Documents/s | |
|---|---|---|
| Inflate and split into lines | 1,299,036 | 290 MB/s |
| The same, and `JSON.parse` | 1,445,878 | 323 MB/s |
| Inflate alone, repetitive data | | 1,332 MB/s |

The first two are the same within noise: parsing is not what costs. The rest of the plan step (the pipeline, encoding, writing) is about two thirds of its time.

## Not measured

Shards that write, the network, the Worker's CPU for a request, more than 1M documents, routes that do not fit in memory, and a part larger than memory.
