# Import at scale: plan, load, verify (#223)

> **Status:** decided on 2026-12-29. Not implemented yet. The CLI's part does not depend on format 4; both ship in one release, because imported tables need documents in the order of time ([compact-import.md](compact-import.md) §4).

`ember import convex` reads the snapshot once and sends as it reads. That is right and simple, and too slow for a large app: with 5,000 shards it sends 1.4 documents a request, one request after another ([measured](../spikes/import-at-scale/README.md)). A billion documents would take months.

## 1. The decision

The same command works in stages, and each one ends on disk:

```
plan     read the snapshot once → every document in a local file, by shard        (no request)
load     each file sorted by (shard, table, time, id) → full batches, in parallel
files    _storage, in parallel
finish   each shard, in parallel
verify   the same command as today, in parallel
```

1. **The plan is complete before anything is sent.** It has every routed document, so loading reads neither the ZIP nor `import.config.ts` again.
2. **One request carries documents of several tables**, and prepares them (`begin`) on the way.
3. **Each shard has one request under way.** Shards go in parallel.
4. **Resume is by acknowledged batch**, not by line.

Nothing changes in the command, `import.config.ts` or the result. New flags are optional:

| Flag | Default | |
|---|---|---|
| `--plan` | | Makes the plan, prints it, sends nothing |
| `--concurrency N` | 64 | Requests under way |
| `--partition i/N` | | This machine loads the i-th of N parts of the shards |

## 2. Plan

**Reading.** One thread inflates each table's entry and hands blocks of whole lines to worker threads. Each worker runs the pipeline of today (Convex values, `transform`, `route` or the parent's shard, bodies, the check of the document) and appends to files. The reader is the limit: about 1.3 M documents a second on a laptop.

**Parts.** A document goes to part `hash(shard) mod P`. P is chosen so that a part is about 64 MB. All write buffers together take at most 256 MB. A part that is larger, because one shard is, is sorted in pieces that are then merged from disk.

**Routes of parents.** A child finds its shard by its parent's (`via`, `.within()`). Up to 2 M parents the routes stay in a `Map`, as today. Above that, routes and children are both written to files by a hash of the parent's id, and joined one file at a time. A child is then written twice.

**`plan.json`** has: a fingerprint of the ZIP, the schema and `import.config.ts`; the parts; the documents and bytes of each shard and table; and what was invalid, skipped or without a parent. Before the first request the import prints:

- the totals, and the largest shards;
- a warning for each shard expected above 8 GB, which one Durable Object may not hold. The estimate is the bytes of its documents and index keys, times a factor measured by `bench:storage`. When shards can split (#225), this is where split points are made;
- the disk that is needed, before writing: about four times the ZIP. It stops when the disk does not have it.

The issue proposed a sample of 1%. The whole pass is needed for the sort, costs minutes, and gives exact numbers.

**`import/…sent.jsonl`**, the record of where each document went (#813), stays as it is and is written by the plan. So a later run with another `route` is still found out, and `--fresh` still names what it leaves behind.

## 3. Load

A part is read, sorted, and cut into requests: up to 500 documents or 1.5 MB of one shard, of one or more tables, parents first. The cut depends on the plan alone, so a repeated run makes the same requests.

**`POST /api/_ember/import/load`** `{ shard, foreignIds, tables: [{ table, docs }] }` does what `begin` and `batch` do, in one transaction for the request: it prepares the tables that need it and writes the documents. It answers, for each table, what was written, moved or invalid. A shard with few documents costs one request instead of fourteen. A runtime that does not list it in `ADMIN_FEATURES` gets `begin` and `batch`, as today.

**The window** holds at most `--concurrency` requests and 256 MB. Shards of the next part start before the last ones of a part end, so that one large shard does not leave the window empty. A 429 or 5xx is repeated with a growing wait, as today; when several shards answer that at once, the window halves, and grows back by one for each second without one.

**Resume.** After each answer, `(part, shard, request)` is appended to `done.jsonl`. A killed process loses only what was under way: those requests are sent again and write the same rows. After a power cut the last second may be missing from the file, with the same result. Today a resumed run sends up to 5,000 lines again, over what the app may have changed since; now it is at most one request a shard.

A run whose plan has another fingerprint than its inputs stops and says what changed. `--fresh` makes a new plan. A plan that was cut short is made again.

**`--partition i/N`** loads the parts whose number is `i` modulo N. Every machine makes the plan and keeps only its own parts, so they share nothing. Each one finishes the shards it loaded.

**Storms.** In the bucketed catalog (#218) a new shard registers once, in one of N buckets, and writes no row to D1. An environment still in the `global` layout writes one D1 row for each new shard, so the plan warns above 10,000 new shards and names `ember shards directory migrate`.

## 4. Files and finish

`_storage` goes after the documents, as today, with the same window. Which shards name a file is written by the plan, sorted by the file's id, and joined with the snapshot's list. So no map of all files is held in memory.

`finish` is called for each shard when its documents and files are there, through the same window. What a shard says it lacks is reported as today.

## 5. Verify

- The expected counts and hashes are computed from the ZIP again, never from the plan, so a fault of the plan is found. It uses the plan's worker threads.
- One request asks a shard for several tables: `import/hash` takes a list, and answers for as many documents as a short turn can read, with a place to go on from.
- Shards go in parallel, through the same window.

A shard hashes faster than it writes, and the ZIP is read once in both, so verifying is no slower than loading.

## 6. Limits

| | |
|---|---|
| Memory | Under 2 GB whatever the size: 256 MB of write buffers, 256 MB of requests, two parts being sorted, and the workers. The prototype took 642 MB for 1 M documents |
| Disk | About four times the ZIP. The plan is deleted after a successful import, the record of #813 is kept |
| One shard | One request after another: about 500 documents for each round trip and write. A shard of 10 GB is limited by this, and only splitting it helps |
| 1 billion documents in 1.5 hours | Plan 15 minutes and load 70 minutes, at 240,000 documents/s. The CLI sent 757,000 a second in the prototype. What the network and the shards do at that rate is unknown |

A delta from a deployment (`--from-deployment`) is not part of this. It sorts what it sends, and otherwise stays as it is.

## 7. Alternatives

- **Keep reading and sending together, with more requests at once.** Batches stay nearly empty with many shards, documents arrive in the order of ids, and imported tables need the order of time.
- **A database on disk (SQLite) for the plan.** A billion inserts by random key are far slower than appending to files.
- **Compress the parts.** It would take the disk from four times the ZIP to about one. It costs CPU in the step that is close to its limit. It can be added when disk turns out to be the problem.
- **Build index B-trees after the load.** Not decided here. Sorted input already makes the table's own pages sequential, and format 4 halves the keys. To be measured on the 14-index table of `bench:storage` once format 4 is there.

## 8. Implementation and its proofs

Three pull requests:

1. **Plan and load** in the CLI, over today's `begin` and `batch`. This alone removes the nearly empty batches.
2. **`import/load`, and `import/hash` for several tables,** in the runtime, with the CLI using them. After format 4, since it writes the same file.
3. **Files, finish and verify** in parallel, `--partition`, and routes on disk.

Tests:

- The import suites of today pass unchanged, but for what they say about checkpoints.
- **Killed at random:** an import process gets `kill -9` at random moments, in each stage, against a real local runtime. After the last run `verify` reports 0 differences. Each run's seed is printed.
- **The same rows:** the staged import and the one before it give the same documents in the same shards, on random snapshots with `via`, `.within()`, unions, files, bodies and invalid documents.
- **Order:** a shard gets each table by `(_creationTime, _id)`, also when its part was larger than memory.
- **Memory:** RSS stays under 2 GB and does not grow from 1 M to 10 M documents. A run of 10 M is for the bench, not for CI.
- **Requests:** the number of requests for 5,000 small shards is at most two a shard.

`bench/megatenant` gets `bench:import`: the CLI alone against a target that stores nothing, and a real import into workerd with bytes a document and time a batch.

The rates of §6 need a remote run beyond the bench envelope. The plan goes to #283: **Deferred — full scale unmeasured**.
