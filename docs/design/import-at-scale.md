# Import at scale: plan, load, verify (#223)

> **Status:** decided on 2026-12-29. The plan, the log, the state and the parallel load are implemented, over `import/load` (§9, the first two parts), files go up and verify asks many shards at once (the third part), and several machines can share an import (`--plan`, `--digest`, `--partition`, the fourth). `parallel: true` was measured and is not built (§8). It ships in one release with format 4, because the tables of an import want documents in the order of time ([compact-import.md](compact-import.md) §4).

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
3. **A request is on disk before it is sent, and its answer after.** Only an answer lets a later run leave a document out.
4. **A shard writes a request once.** Requests have numbers, and one that comes again or late is recognized. So a resumed import never writes over what the app changed since.
5. **`import.config.ts` runs as today:** in one thread, line by line, in the same order of tables.

Nothing changes in the command, `import.config.ts` or the result. New options, none of them needed (all there):

| Option | Default | |
|---|---|---|
| `--plan` | | Makes the plan, prints it with its digest, sends nothing |
| `--concurrency N` | 64 | Requests under way |
| `--partition i/N --digest d` | | This machine loads one of N parts of the shards (§5) |

## 2. Plan

**One line at a time.** The pipeline of today (Convex values, `transform`, `route` or the parent's shard, bodies, files) appends each document to a file, with its line number in the snapshot. This is about 280,000 documents a second. The shard checks each document against the schema, as today: the plan's `invalid` are the ones that the config or the pipeline refuses.

A config may keep state: a `transform` that fills a `Map` from `users`, and a `route` that reads it for `posts`. That works today, so it goes on working. One thread runs it (§8).

**A pass reads every table,** in the order of today, whatever `--only` says and whatever is done. A config may keep state from any of them, children need their parents' shards, and files need the references. It writes to the plan the documents that are not known to be sent, of the tables that this run sends. They go to parts by `hash(shard) mod P`, with P up to 1,024 for parts of about 64 MB. Write buffers together take at most 256 MB.

**Every pass compares.** The place of each document is compared with where it may be already (§4). One that is somewhere else stops the run before anything is sent, as today, unless `--fresh`. One that had no shard before and has one now is new: it is planned and sent. (Today that stops the run too, although nothing of it is in any shard.)

**Sorting.** To load a part, its documents are read and sorted by (shard, table, time, id), parents' tables first. A part that is larger than 64 MB is sorted in pieces, which are merged from disk.

**Routes of parents.** A child finds its shard by its parent's (`via`, `.within()`). Routes are kept in a flat table of numbers for each parent table (a 64-bit hash of the id, and the shard), 17 to 34 bytes a parent (`src/import-routes.ts`). A `Map` takes 190 to 450. Two ids with the same hash are found when the table is built and kept apart, with their text. So 2 GB have room for about 50 M parents. A join on disk, for more of them, is not written: nobody has such a snapshot yet, and then `route` can also give a child its shard from a field of its own.

**Bodies** of `v.blob()` fields go to a file beside the part, and the document's entry says where. They are not in JSON.

**The end of a plan.** Every file is synced, then the folder, then `plan.json` is put in place whole. It has a random id, the length and hash of each part, of its bodies, and of `refs.jsonl` and `places.jsonl`, and the documents of each shard and table. A plan without `plan.json` does not exist. A file of another length or hash stops the import.

**What it prints** before the first request: totals, the largest shards, what is invalid, skipped or without a parent, and

- a warning for each shard expected above 8 GB. The estimate is the size of its documents as JSON, and for each index 47 bytes a document, or 120 in a table without `.shard()`: what `bench:storage` measured with 14 indexes. Where shards can split (#225), split points are made here;
- the disk that is missing. A plan takes about 1.3 times the *uncompressed* tables, which the ZIP's directory tells before it starts. Files of `_storage` do not count. A part larger than 64 MB takes its size once more while it is merged.

The issue proposed a sample of 1%. The whole pass is needed for the sort, and gives exact numbers.

**When a plan is used again.** When it was sent from, sends the same tables as this run, and the ZIP, the schema and the app's code are the same. Or, under the same conditions, when `--digest` names it: the plan of a `--plan` before it. With other code or another schema a new pass is made and its digest compared, since the digest says nothing of what is in a document. Else no pass is needed, and the run says when the plan was made. If the config reads a file that has changed since, that has no effect: every document goes where the plan says.

In every other case a new pass makes a new plan, with what is left to send. So these need no `--fresh`: a `route` fixed after `--plan`, a new table, a comment, a `transform` fixed after a `--strict` stop, or `--only` before a full run. The same command after a finished import reads the ZIP, as today, and sends nothing.

## 3. Load

**The cut.** A request has documents of one shard, of one or more tables: up to 500, 1.5 MB, or 16 MB of bodies.

**The log** (`log.jsonl`) has the plan's id in its first line. Each request writes:

1. *before it is sent:* its shard, its number there, and for each table the place in the sorted order where it begins and ends. The line is synced to disk first. Requests that wait for a sync share the next one;
2. *after its answer:* what was written and invalid, or that it was refused. Reports add these up, so they hold the totals of all runs.

A document is known to be sent when an answer covers its place in (shard, table). A last line that was cut short is dropped.

**`POST /api/_ember/import/load`** `{ shard, foreignIds, plan, replaces, number, tables: [{ table, docs }] }` does what `begin` and `batch` do, in one transaction. The shard keeps one row for each plan, with the last number and its answer:

- the last number again: nothing is written, and the same answer is given;
- a lower number, which can only be a late copy: nothing is written, and it says so;
- a request that is refused leaves nothing, and its number is free;
- `replaces` names the plan that this one takes the place of. From then on the shard refuses the old one's requests, which may still be on their way. Another import into the same shard has its own row.

Tables are prepared on the way, and the engine takes in the map of table numbers inside the transaction, before the documents are checked. A rollback undoes that too. With `--strict`, one invalid document refuses the whole request. A shard with few documents costs one request instead of fourteen.

**After a stop,** the run asks each shard about its request without an answer (`{ plan, number, close: true }`). Either it was applied, and its answer is given again, or the number is closed, so that a late copy is ignored. The log is flushed before it asks: a power cut that lost the line of a closed number would have the next run use it again. `--fresh` asks too, since its plan may send nothing to that shard, and only a request of it has the shard refuse the old plan. Then every document is known to be sent or not, and the load goes on or a new pass is made. A shard that refuses the question stops the run, but not one with `--fresh`: that sends every document again anyway. A shard that the schema does not have (`bad_shard`, from a wrong `route`) is not waited for at the end.

**An older runtime** does not list `import/load` in `ADMIN_FEATURES` and gets `begin` and `batch`. It cannot be asked, so a request without an answer counts as not sent, and its documents are written again, as today. With 64 requests under way that is up to 32,000 documents in all, against 5,000 lines before.

**Bodies** are sent before the request that names them, through `import/bodies` as today, in the shard's own turn. Their bytes count in the window.

**The window** holds at most `--concurrency` requests and 256 MB. Shards of the next part start before the last ones of a part end. What waits is counted in shards and bytes, never in requests: a large shard of the plan has many requests, one after another, so a queue that is short in requests is full of one or two shards, and the window stays empty. (`bench:import` found that: 40 batches a second, where 100 shards now get 950.)

**Errors.** 429, 5xx and a lost connection are repeated with a growing wait, for up to five minutes a request. (Today a 429 is final, and a 5xx is after 3.5 seconds.) When several shards answer that way at once, the window halves, and grows again. A refusal by the shard (a 4xx with its error's code) means that its transaction was rolled back, and is logged as refused; anything else (a 5xx, no answer) says nothing, and the shard is asked. After any final error no new request starts, those under way are waited for and logged, and the run ends with the command to go on.

**Storms.** In the bucketed catalog (#218) a new shard registers once and writes no row to D1. In the older `global` layout each new shard writes one, so the plan warns when it writes to more than 10,000 shards there, and names `ember shards directory migrate`. (It does not know which of them exist.)

## 4. State

Two sets are kept apart, because mixing them loses documents:

| | Holds | Used to |
|---|---|---|
| **Known to be sent** | Documents that an answer covers, by table and line, for this import only | Leave a document out of a plan |
| **May be there** (`sent.jsonl`, #813) | Where each document was sent or about to be, by this import and earlier ones, and those that had no shard | Compare places, and name the copies that `--fresh` leaves |

While a plan is loaded, both follow from the plan and its log. When a plan ends or is replaced, they are written out first: the first set as one bit for each line, and `sent.jsonl` in its format of today. It cannot be read with gaps, so a table's lines are written again whole, in order, and put in place at once. The state file is changed last, and only then are the plan and its log deleted: a stop before that derives both sets again from the same files.

| Today, in the state file | From now on |
|---|---|
| `tables[t].line`, `done` | The first set. A table is done when it has every line that has a shard. A document that was refused as invalid counts as sent, as today: it is reported once, and only `--fresh` sends it again |
| `imported`, `invalid` | Added up from the answers, and kept when a plan ends |
| `begun`, `finished` | *Open shards:* written to and not finished. Kept in the state file when a plan ends, so that a shard is finished even when no later plan has a request for it |
| `prepared` | Not needed with `import/load`. With an older runtime, from the log |
| `files.line`, `done` | The first set, for the snapshot's list of files: a file is known to be sent when every shard that names it has answered |
| `again` (shards that lack files or bodies) | The state file. Their files and bodies are read from the ZIP again, as today, and no document is sent |
| `left` (`--fresh`) | The state file, and every later run repeats its warning, as today |

**After a successful import** the state file and both sets stay, and the plan and the log are gone.

**`--fresh`** starts with an empty first set, and keeps the second. It writes a new plan with a new id and a new log beside the old ones, and only then changes the state file, which names both. A stop before that leaves the old import as it was. The documents that its pass found invalid are in a file of their own until then (`invalid.jsonl.tmp`), and `swap` in the state says that it is to take the old one's place: a stop in between is completed by the next run.

**A state file of the CLI before this one** is read once. Lines up to a table's checkpoint, and up to `files.line`, are known to be sent. The rest of its record only may be there: it runs past the checkpoint. Its shards that were begun and not finished are open. What `refuseCopies` checks today is checked then.

**`--dry-run`** runs the plan's checks and writes no file, as today.

## 5. Several machines

`--partition i/N` loads the shards with `hash(shard) mod N = i − 1`, for i from 1 to N. That does not depend on P or on the version of the CLI. Each machine makes the whole plan and keeps its own shards.

They must agree. The digest is a count and two sums of 32 bits over hashes of (table, id, shard), for every document of the tables that the run sends, and for every file where it sends files, whatever the order and whatever was sent before (`src/import-partition.ts`). `--plan` prints it, and a run with `--partition` needs it in `--digest`. A machine whose own plan has another digest stops before it sends anything, so a `route` that depends on the clock or on a local file is found. A `transform` that does so and changes no shard is not: `verify` finds it.

They must also go on agreeing. A machine's record says where its own documents went, and nothing of a document that goes from one shard of another machine to a shard of this one. So before it sends, a machine writes the digest of each table (and of the files that no document names: the others follow their documents) in its state, with the documents of all machines. A later run without `--fresh` in which one of them is another stops, on every machine that has sent some of that table. This also refuses a `route` that gives a shard to documents that had none, which one machine alone may do: nobody can tell from a sum what has changed. A table that is new in the import is no change, but where its documents name files that `route("_storage", doc)` has sent somewhere: those follow the documents now.

A machine that has sent nothing yet has nothing to compare with. If `route` changes after 1/2 has loaded, and 2/2 runs for the first time with the new digest, it sends documents that 1/2 has in its own shards. 1/2 refuses at its next run, and its `--fresh` names those copies. So after a change of `route`, the machines that have sent something run first.

Each partition has its own state (`convex-<hash>-1of4.json`), so several can also go on side by side on one machine. A run stops when another division of the same snapshot and target, none or another N, has sent something or is going on. It looks before its pass, with its own lock held and then the other's, so of two that start at once one sees the other. The state file says whether something was sent; where it is gone, the record, a plan with a request in its log, and what a later run put aside (`.old`) say it, and stop the run too. The files of a division that only made a plan go, its state file first, once this run has its own plan. A run that only looks at another's files says so in the lock, and every other one waits for it.

**One folder is all that a run sees.** Two divisions on machines that share no folder are not noticed: 1/4 here and 2/3 there have the same digest, and leave out some shards and load others twice. Whoever starts the machines gives them the same N. `verify` finds what is missing.

Each machine sends the files of its own shards, and finishes them. What a machine does not send is `elsewhere` in its report. `verify` is one run, for all.

## 6. Files, finish, verify

**Files** (`src/import-storage.ts`) go up after the documents, in blocks of 1,000 files or 1 GB in the order of the snapshot's list. The bytes of a block go through a window like that of the load, many at once also for one shard, since they go to R2 and not through the shard. At most 64 MB of them are under way, or one larger file: the Worker holds each one whole, and its isolate, with 128 MB, may be serving the app too. When all of them are there, each shard gets the rows that name them. Then the state file says how far the files are, so a stop has one block at most sent again.

Decided otherwise than planned at first:

- **Rows of files have no plan and number.** A file that the app deletes between a stop and the next run comes back when it is of the block that was under way. To send it again is otherwise harmless: the row is the same one.
- **The files that documents name, and the ZIP's directory, stay in memory.** They grow with the number of files, not of documents. Sorting both on disk is left until a snapshot needs it.

**Finish** is called for every open shard, when its documents and files are there. What the shard says it lacks is reported as today.

**Verify** recomputes everything from the ZIP, never from the plan. The hashes cost more than the rest (7.6 µs a document) with the engine's own SHA-256, which also runs in browsers. With Node's they cost 2.2 µs, so the threads that were planned for them are not needed. `import/hash` takes several tables and answers for as many documents as a short turn can read, with a place to go on from. Shards are asked in parallel. Like today, it asks the shards that the config names, so it does not see a stray copy in another one.

## 7. Limits

| | |
|---|---|
| Memory | Under 2 GB ([measured](../PERFORMANCE.md#import-from-convex-223-local)). While it plans: 128 MB of write buffers, and 17 to 34 bytes for each parent, which go when the plan is whole. While it loads: 192 MB of open parts, with the buffers that are kept for the next ones (and up to 64 MB more while a part larger than that is sorted), and 384 MB of requests that wait or are under way. All the time: the lists of files. Node keeps some of what is freed, so the process is larger than their sum |
| Disk | 1.3 times the uncompressed tables, and more for parts above 64 MB |
| One shard | One request after another: about 500 documents for each round trip and write. A shard of 10 GB is bound by that, and only splitting it helps ([#1061](https://github.com/freecorps/ember/issues/1061), after #225 and #226) |
| 100 million documents | By the rates of `bench:import`, whose documents have about 200 bytes: plan 7 minutes, load 7 to 14, on one machine. The target of that bench answers in 30 ms; a shard on Cloudflare took 0.36 s and more ([R31](../spikes/remote/import-scale.md)), so the load needs a higher `--concurrency` than 64 and an upload of some 45 MB/s, and what it reaches then is unknown. About 335 million rows written in 50,000 shards, with the tables of that bench. Wider documents take longer, about in proportion to their bytes |
| 1 billion documents in 1.5 hours | Only with several machines, by the same rates. The plan takes 65 minutes on each, since each makes it whole, and then the load takes each of four 20 to 35. What the network and shards do at that rate is unknown |
| Verify no slower than load | It takes less time than the import in each case of `bench:import` (up to 4 million documents). Not measured at this size |

A delta from a deployment (`--from-deployment`) is not part of this. It sorts what it sends, and otherwise stays as it is.

## 8. Alternatives

- **Keep reading and sending together, with more requests at once.** Batches stay nearly empty with many shards, documents arrive in the order of ids, and imported tables need the order of time.
- **Resume by request number alone.** Another `--only`, or another size of batch, cuts requests elsewhere, and documents would be skipped.
- **One record of what was sent.** It has to be written before a request to be safe for comparing, and after it to be safe for skipping. As one, it loses documents after a `--fresh` that was stopped.
- **Run the config in several threads for everybody.** A config that keeps state would send documents to no shard, and call them skipped.
- **Threads for a config that says `parallel: true`.** This was decided first, for a plan three to four times as fast. A profile of the plan of 2 million documents (255,000 a second) then gave this: about half of the time is what threads could take (parse, convert, `transform`, `route`, encode). The rest has to stay in order in one thread, or costs again to hand over: lines out of the ZIP, a child's shard, the digest, the record of places, the parts. So the plan would be at most twice as fast for documents like those, and there would be two ways to run it, of which one is right only if the app's promise is. Several machines divide the load without a promise, and they compare their plans.
- **A fingerprint that decides whether a run may go on.** It stops runs that are fine, and does not see a file that the config reads.
- **A database on disk (SQLite) for the plan.** A billion inserts by random key are far slower than appending to files.
- **Compress the parts.** Less disk, more CPU in the step that is close to its limit. It can be added when disk turns out to be the problem.
- **Build index B-trees after the load.** Measured on the 14-index table of `bench:storage`: 46 µs a document instead of 58 in a shard of 2,000, and 47 instead of 158 in one of 120,000. It matters for a few large shards and hardly for many small ones, and needs a state in which an index is not there yet: [#1060](https://github.com/freecorps/ember/issues/1060).

## 9. Implementation and its proofs

Four pull requests:

1. **Plan, log and load** in the CLI, over today's `begin` and `batch`, with the state of §4 and the errors of §3. `finish` is parallel already. A request has one table, and each table of a shard one `begin` more: with 5,000 shards of 7 tables that is 15 requests a shard, against 25 before, and one round trip after another in each shard. The second pull request brings the two.
2. **`import/load`, and `import/hash` for several tables,** in the runtime (done), and then, in a pull request of its own, the CLI using them (done).
3. **Files and verify** in parallel, routes in a flat table, and the two warnings of §2 and §3 about large shards and D1 (done).
4. **`--partition`, and `--plan` with `--digest`** (done).

Tests:

- **The import suites of today** pass. A change in one is explained in its pull request, and only checkpoints and the number of batches may change.
- **Killed at random:** `kill -9` at random moments of every stage, against a real local runtime, with the seed printed. In the end `verify` finds 0 differences, and a look at *all* shards finds each document in exactly one.
- **Power cuts:** any prefix of the unsynced writes is lost: a part cut short, a torn log, a new plan beside an old log.
- **The app writes between runs:** nothing that was answered is written again, a repeated `import/load` changes nothing, and a finished import sends 0 requests.
- **Lost and late:** answers of loads, bodies and files are lost, and copies of a request arrive after later ones, or after its plan was replaced.
- **`--only orgs`, then everything, then `--only _storage`**, with other sizes of batch in between: every document is sent once.
- **A changed config:** a kill with requests under way, then another `transform`: no document is lost. `--plan`, then another `route`, then an import. An early stop, then another `route`. A new table after a finished import. A config with state, with `--only` of the table that it keeps, and everything in a new process. One that reads a file that changes between `--only` and a full run. `--fresh`, a kill, another config, and a run without `--fresh`.
- **Shards left open:** a kill between the last answer of a shard and its `finish`, then another config.
- **A file that the app deleted** between two runs stays deleted, unless it was in the block of files that was under way.
- **An import half done by the released CLI**, gone on with by the new one, also after a second stop and another config.
- **A random model** of the plan, the log, both sets and the shard's rows, with kills, lost and late requests, edits of the app, `--only`, `--fresh` and other configs. It runs before the code is written, and then against the CLI's own state code.
- **Partitions:** all of them together give what one run gives, and a machine with another plan is refused.
- **The same rows:** the staged import and the one before it give the same documents in the same shards, on random snapshots with `via` over several levels, `.within()`, unions, files in any order, bodies and invalid documents.
- **Order:** a shard gets each table by `(_creationTime, _id)`, also when its part was sorted in pieces.
- **Requests:** at most two a shard for 5,000 small shards.
- **Cut turns:** `import/load` has its entry in `packages/runtime/test/cut-turns.ts`.
- **Memory:** a run of 10 M documents with routes stays under 2 GB (measured with 12 M). For the bench, not for CI.

`bench/megatenant` gets `bench:import`: the CLI alone against a target that stores nothing, and a real import into workerd with bytes a document and time a batch.

The rates of §7 need a remote run beyond the bench envelope. The plan goes to #283: **Deferred — full scale unmeasured**.
