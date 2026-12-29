# Import at scale: plan, load, verify (#223)

> **Status:** decided on 2026-12-29. Not implemented yet. The CLI's part does not depend on format 4; both ship in one release, because imported tables need documents in the order of time ([compact-import.md](compact-import.md) §4).

`ember import convex` reads the snapshot once and sends as it reads. That is right and simple, and too slow for a large app: with 5,000 shards it sends 1.4 documents a request, one request after another ([measured](../spikes/import-at-scale/README.md)). A billion documents would take months.

## 1. The decision

The same command works in stages, and each one ends on disk:

```
plan     read the snapshot once → every document in a local file, by shard        (no request)
load     each shard's documents sorted by (table, time, id) → full batches, shards in parallel
files    _storage, in parallel
finish   each shard, in parallel
```

1. **Nothing is sent before the plan is complete.** Loading then follows the plan and runs no code of the app.
2. **Each shard has one request under way.** Shards go in parallel.
3. **A request is on disk before it is sent, and its answer after.** Resume goes by these two, for each shard and table.
4. **A shard writes a request once.** Sent again after a lost answer, it is recognized. So a resumed import never writes over what the app changed since.
5. **`import.config.ts` runs as today:** in one thread, line by line, in the same order of tables.

Nothing changes in the command, `import.config.ts` or the result. New options, none of them needed:

| Option | Default | |
|---|---|---|
| `--plan` | | Makes the plan, prints it with its digest, sends nothing |
| `--concurrency N` | 64 | Requests under way |
| `--partition i/N --digest d` | | This machine loads one of N parts of the shards (§5) |
| `parallel: true` in `import.config.ts` | false | `route` and `transform` depend on their arguments alone, so several threads may run them |

## 2. Plan

**One line at a time.** The pipeline of today (Convex values, `transform`, `route` or the parent's shard, bodies, files, the check of the document) appends each document to a file, with its line number in the snapshot. This is about 280,000 documents a second.

A config may keep state: a `transform` that fills a `Map` from `users`, and a `route` that reads it for `posts`. That works today, so it goes on working. Only a config that says `parallel: true` is run by worker threads, each with its own copy of it. One thread then inflates and hands out blocks of whole lines.

**Tables are planned one by one.** The documents of a table go to `<table>/<part>`, where the part is `hash(shard) mod P`. P is up to 1,024, for parts of about 64 MB over all tables. `--only` reads every table that is not done, as today, because a config may keep state, and keeps the documents of the tables that it sends. A later run adds the others. Write buffers together take at most 256 MB.

**Sorting.** To load a part, its documents are read and sorted by (shard, table, time, id), parents' tables first. A part that is larger than 64 MB is sorted in pieces, which are merged from disk.

**Routes of parents.** A child finds its shard by its parent's (`via`, `.within()`). Routes are kept in one flat table of numbers (a 64-bit hash of the id, and the shard), about 17 bytes a parent. A `Map` takes 190 to 450. Two ids with the same hash are found when the table is built and kept apart. Above 10 M parents, children are written by a hash of the parent's id and joined with the routes one file at a time. A child that is a parent too is joined before its own children are.

**Bodies** of `v.blob()` fields go to a file beside the part, and the document's entry says where. They are not in JSON.

**The end of a plan.** Every file is synced, then the folder, then `plan.json` is put in place whole. It has a random id, the length and hash of each file, and the documents and bytes of each shard and table. A plan without `plan.json` does not exist. A file of another length or hash stops the import.

**What it prints** before the first request: totals, the largest shards, what is invalid, skipped or without a parent, and

- a warning for each shard expected above 8 GB. The estimate is the bytes of its documents and keys, times a factor from `bench:storage`. Where shards can split (#225), split points are made here;
- the disk that is missing. A plan takes about 1.3 times the *uncompressed* tables, which the ZIP's directory tells before it starts. Files of `_storage` do not count. A part larger than 64 MB takes its size once more while it is merged.

The issue proposed a sample of 1%. The whole pass is needed for the sort, and gives exact numbers.

**When a plan is used again.** Only when a request of it was sent, or when `--digest` names it. Otherwise every run plans anew, so a `route` that was fixed after `--plan` counts. A plan that is used again says when it was made.

- *Same ZIP, schema and config text:* the plan is followed. If the config reads a file that has changed since, that has no effect: every document still goes where the plan says, and none can be in two shards.
- *Schema or config changed:* first the requests that are in the log without an answer are sent again, by the old plan, so that each document is either sent or not. Then the tables that are not done are planned again, and the new places are compared with those of the documents already sent, as today: a document that would move stops the run, before anything of the new plan is sent, unless `--fresh`. Documents already sent are not sent again. So a new table, a comment, or a `transform` that is fixed after a `--strict` stop do not need `--fresh`.

## 3. Load

**The cut.** A request has documents of one shard, of one or more tables: up to 500, 1.5 MB, or 16 MB of bodies.

**The log** (`log.jsonl`) has the plan's id in its first line. Each request writes:

1. *before it is sent:* its number in the shard, and for each table the place in the sorted order where it begins and ends. The line is synced to disk first. Requests that wait for a sync share the next one;
2. *after its answer:* what was written, moved and invalid, or that it was refused whole (`--strict`) and nothing was written. Reports add these up, so they hold the totals of all runs.

A document counts as sent when an answer covers its place in (shard, table). That does not depend on how requests were cut. So `--only orgs` moves the place of `orgs` alone, and a later run sends the rest, also with another size of batch. A last line that was cut short is dropped.

**After a stop**, requests without an answer are sent again exactly as they were, then the load goes on.

**`POST /api/_ember/import/load`** `{ shard, foreignIds, plan, number, tables: [{ table, docs }] }` does what `begin` and `batch` do, in one transaction. The shard keeps the plan's id, the last number and its answer, in one row. When the same number comes again, it writes nothing and gives the same answer.

- Tables are prepared on the way, and the engine takes in the map of table numbers inside the transaction, before the documents are checked. A rollback undoes that too.
- With `--strict`, one invalid document refuses the whole request.
- A shard with few documents costs one request instead of fourteen.
- A runtime that does not list it in `ADMIN_FEATURES` gets `begin` and `batch`. There a request that is sent again writes its documents again, as today. With 64 requests under way that is up to 32,000 documents in all, against 5,000 lines today, so the CLI says it and names `--concurrency`.

**Bodies** are sent before the request that names them, through `import/bodies` as today, in the shard's own turn. Their bytes count in the window.

**The window** holds at most `--concurrency` requests and 256 MB. Shards of the next part start before the last ones of a part end.

**Errors.** 429, 5xx and a lost connection are repeated with a growing wait, for up to five minutes a request. (Today a 429 is final, and a 5xx is after 3.5 seconds.) When several shards answer that way at once, the window halves, and grows again. Any other error is final. Then no new request starts, those under way are waited for and logged, and the run ends with the command to go on.

**Storms.** In the bucketed catalog (#218) a new shard registers once and writes no row to D1. In the older `global` layout each new shard writes one, so the plan warns above 10,000 new shards and names `ember shards directory migrate`.

## 4. State

What a later run knows, and from where:

| Today, in the state file | From now on |
|---|---|
| `tables[t].line`, `done` | While a table is loaded: the plan and the log. Afterwards `done`, in the state file |
| `imported`, `invalid` | Added up from the answers in the log, and in the state file when the table is done |
| `begun`, `prepared` | Not needed: `import/load` prepares. With an older runtime, from the log |
| `finished` | A line in the log. A request to that shard after it opens the shard again |
| `again` (shards that lack files or bodies) | The state file. Their files and bodies are read from the ZIP again, as today, and no document is sent |
| `left` (`--fresh`) | The state file, and every later run repeats its warning, as today |
| `sent.jsonl` (#813) | The same file and format. It means sent, or about to be |

**When a table is done**, its places go to `sent.jsonl` in the order of lines, then it is marked `done`, then its files of the plan are deleted. When a plan is replaced before that, the documents that were sent by it go to `sent.jsonl` first. With `--fresh` so do those of requests without an answer: they may be in the old shard, so the run names them among the copies that stay. The file may then have gaps, and a line without an entry was not sent.

**After a successful import** the state file and `sent.jsonl` stay, and the plan and the log are gone. The same command then sends nothing.

**`--fresh`** writes a new plan with a new id and a new log beside the old ones, and only then changes the state file, which names both. A stop before that leaves the old import as it was.

**A state file of the CLI before this one** is read once: lines up to a table's checkpoint are sent, and the rest is planned. What `refuseCopies` checks today is checked then.

**`--dry-run`** runs the plan's checks and writes no file, as today.

## 5. Several machines

`--partition i/N` loads the shards with `hash(shard) mod N = i`. That does not depend on P or on the version of the CLI. Each machine makes the whole plan and keeps its own shards.

They must agree. The digest is a count and a sum over (table, id, shard) of every document, whatever the order. `--plan` prints it, and a run with `--partition` needs it in `--digest`. A machine whose own plan has another digest stops before it sends anything, so a config that depends on the clock or on a local file is found.

Each partition has its own state. A run without `--partition` stops when it finds one of them, for the same snapshot and target. Each machine finishes its own shards.

## 6. Files, finish, verify

**Files.** The plan writes (file, shard) for each reference. This list and the snapshot's list of files are both sorted by id on disk and then joined, since neither promises an order. The ZIP's directory is read as a stream: the places of the files' bytes go through the same sort, and only the tables' stay in memory. Files go up through the same window, after the documents.

**Finish** is called for a shard when its documents and files are there. What the shard says it lacks is reported as today.

**Verify** recomputes everything from the ZIP, never from the plan, and always in one thread. So it finds a fault of the plan, and a config that says `parallel: true` and is not. `import/hash` takes several tables and answers for as many documents as a short turn can read, with a place to go on from. Shards are asked in parallel. Like today, it asks the shards that the config names, so it does not see a stray copy in another one.

## 7. Limits

| | |
|---|---|
| Memory | Meant to stay under 2 GB: 256 MB of write buffers, 256 MB of requests, up to 170 MB of routes, two parts being sorted. The prototype took 642 MB for 1 M documents, without routes, files or checks |
| Disk | 1.3 times the uncompressed tables, and more for parts above 64 MB |
| One shard | One request after another: about 500 documents for each round trip and write. A shard of 10 GB is bound by that, and only splitting it helps |
| 1 billion documents in 1.5 hours | With `parallel: true`: plan 15 to 20 minutes, load 70 minutes at 240,000 documents/s. In one thread the plan alone takes about an hour. What the network and shards do at that rate is unknown |
| Verify no slower than load | Expected: an hour to read, against 70 minutes. Not measured |

A delta from a deployment (`--from-deployment`) is not part of this. It sorts what it sends, and otherwise stays as it is.

## 8. Alternatives

- **Keep reading and sending together, with more requests at once.** Batches stay nearly empty with many shards, documents arrive in the order of ids, and imported tables need the order of time.
- **Resume by request number.** Another `--only`, or another size of batch, cuts requests elsewhere, and documents would be skipped.
- **Run the config in several threads for everybody.** A config that keeps state would send documents to no shard, and call them skipped.
- **A fingerprint that decides whether a run may go on.** It stops runs that are fine, and does not see a file that the config reads.
- **A database on disk (SQLite) for the plan.** A billion inserts by random key are far slower than appending to files.
- **Compress the parts.** Less disk, more CPU in the step that is close to its limit. It can be added when disk turns out to be the problem.
- **Build index B-trees after the load.** Not decided here. Sorted input already makes the table's own pages sequential, and format 4 halves the keys. To be measured on the 14-index table of `bench:storage` once format 4 is there.

## 9. Implementation and its proofs

Four pull requests:

1. **Plan, log and load** in the CLI, over today's `begin` and `batch`, with the state of §4 and the errors of §3. This alone removes the nearly empty batches.
2. **`import/load`, and `import/hash` for several tables,** in the runtime, with the CLI using them. After format 4, since it writes the same files.
3. **Files, finish and verify** in parallel, and routes and files on disk.
4. **`parallel: true` and `--partition`.**

Tests:

- **The import suites of today** pass. A change in one is explained in its pull request, and only checkpoints and the number of batches may change.
- **Killed at random:** `kill -9` at random moments of every stage, against a real local runtime, with the seed printed. In the end `verify` finds 0 differences, and a look at *all* shards finds each document in exactly one.
- **Power cuts:** any prefix of the unsynced writes is lost: a part cut short, a torn log, a new plan beside an old log.
- **The app writes between runs:** nothing that was answered is written again, a repeated `import/load` changes nothing, and a finished import sends 0 requests.
- **Lost answers** of loads, bodies and files.
- **`--only orgs`, then everything, then `--only _storage`**, with other sizes of batch in between: every document is sent once.
- **A changed config:** a kill with requests under way, then another `transform`: no document is lost. `--plan`, then another `route`, then an import. An early stop, then another `route`. A new table after a finished import. A config with state, and one that reads a file that changes.
- **An import half done by the released CLI**, gone on with by the new one.
- **Partitions:** all of them together give what one run gives, and a machine with another plan is refused.
- **The same rows:** the staged import and the one before it give the same documents in the same shards, on random snapshots with `via` over several levels, `.within()`, unions, files in any order, bodies and invalid documents.
- **Order:** a shard gets each table by `(_creationTime, _id)`, also when its part was sorted in pieces.
- **Requests:** at most two a shard for 5,000 small shards.
- **Cut turns:** `import/load` has its entry in `packages/runtime/test/cut-turns.ts`.
- **Memory:** a run of 10 M documents with routes and files stays under 2 GB. For the bench, not for CI.

`bench/megatenant` gets `bench:import`: the CLI alone against a target that stores nothing, and a real import into workerd with bytes a document and time a batch.

The rates of §7 need a remote run beyond the bench envelope. The plan goes to #283: **Deferred — full scale unmeasured**.
