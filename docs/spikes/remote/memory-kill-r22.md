# R22: a turn killed in the middle of its writes (#247)

R21 ([`due-shipped-r21.md`](due-shipped-r21.md)) deployed due indexes as shipped. After a handler was killed by the memory
limit, two healthy rows of its batch were never delivered, and the shard's state fitted a mutation whose first writes had
stayed without its last. After a kill by the CPU limit everything was as designed. That cause was inferred. This run asks the
question alone, without Ember: **when the isolate dies inside `transactionSync`, is any of its writes left?**

Worker: [`workers/memory-kill.js`](workers/memory-kill.js) (one SQLite Durable Object class). Driver:
[`scripts/memory-kill.ts`](scripts/memory-kill.ts) (`local | remote`). Evidence: `evidence/memory-kill-r22*`.

## Plan (written before the run)

**One repeat.** A fresh object gets a row `base` (`k` = 1, indexed), made durable. Then, in one turn: optionally a row `pre`
and `await storage.sync()`; a `transactionSync` of its own that completes (`by`); **A**, which is an inserted row and
`base.k` set to `null`; the kill; **B**, a row that is never reached. A `catch` right around the kill and one around the
whole transaction each write a marker row. The driver then reads every row back.

**Variants** (48, 10 repeats each, one of each per round, one object at a time):

| Dimension | Values |
|---|---|
| Kill | `cpu`: a loop until the CPU limit (the control); `heap`: small JS objects until the memory limit; `buffer`: filled 8 MiB `ArrayBuffer`s until the memory limit |
| Where the kill is | `one`: in one `transactionSync` with A; `nested`: A's insert in the outer one, its update and the kill in an inner one; `plain`: `sql.exec` with no `transactionSync`, so only the turn's implicit transaction |
| Around it | an alarm turn: bare, with `sync()` before, and with `sync()` and a `setAlarm` before (the shape of a due turn); a request: bare, and with `sync()` before |
| Caught error | `range`: one allocation that is too large, a `RangeError` that is caught and rethrown; for each place, in the due turn's shape. Not a kill: it shows what a caught error leaves |

**Which kind of "out of memory".** For each repeat: the tail's outcome (`exceededMemory` is a kill; `ok` with a marker row is
a caught error), the marker rows, and whether the constructor ran again before the read (a new instance id).

**The rule.** *Atomic* means that A is absent in every repeat of a variant. **One repeat with either write of A and without B
is a failure of that variant.** For `plain` the rule is the same: the turn's writes are one implicit transaction. The
`range` variants are controls: with a transaction A must be absent, and without one it stays, since nothing rolls it back.

**Counted.** A repeat supports "atomic" only if the tail has the line that the case logs after A and right before the kill,
and the outcome is the variant's own (`exceededCpu`, `exceededMemory`). Otherwise an isolate that went before A was written
would pass as atomic. A variant with fewer than 10 such repeats and no failure is *too few*, not atomic. A failure counts
whatever the tail says.

**Also reported, outside the rule:** whether `by`, `pre` and the alarm stayed; whether the table read by primary key and
through the index agree, row by row; whether a second read differs from the first.

**Stopping rule and invalid repeats.** One run. A repeat that cannot be prepared (5 tries, each on a new object, before
anything of the case runs) or read back is recorded as invalid and not replaced. The run stops after 60 minutes. Results
are reported as counts, whatever they are.

**What Ember does with a caught `RangeError`** (from the source, since it decides what R21 can have been). A handler runs in
three nested `transactionSync`s: the due batch (`runDueBatch`), the engine's batch (`runMutationBatch`) and one per item
(`batchEach`). Inside an app's nested `ctx.runMutation` there is one more (`savepoint`), which rethrows. An error meets
`batchEach`'s `catch` after the item's savepoint has rolled back; it becomes `ok: false`, which `runDueBatch` throws again
inside the outer transaction, so that rolls back too. Only then does its `catch` commit something: the row's charge or the
halved caps, in a new transaction. No path commits the handler's writes after an error, unless the app catches the error
itself. The row's last error would then be `internal: ...`. In R21 it was `crashed: ...`, which only the in-flight marker
writes, so R21 saw kills and not caught errors.

**If every variant is atomic,** the cause is Ember's, and one more case follows with its own plan: R21's memory case in Ember,
with the rows, their retry entries and the shard's meta read before and after the kill.

**Cost and limits.** About 12 rows written per repeat, so under 10,000; 300 kills by memory and 150 by CPU, each at most 2 s of CPU
(`limits.cpu_ms` 2,000, so that filling the heap is not cut by the CPU limit first); about 25 minutes. One Worker, no other
resource.

**Cleanup inventory.** The Worker `ember-bench-mem-<random>` and its Durable Object namespace, nothing else. The driver
refuses to start if an `ember-bench-mem-*` Worker exists, deletes its own by exact name in a `finally` (also on a signal),
and lists Workers and namespaces afterwards.

**Local check.** `local` runs the caught `RangeError` and `ctx.abort()` in place of the kills, on Miniflare, which has no
memory or CPU limit. It checks the harness only. It does see a partial write where one is expected: `range/plain` keeps A.

## Results

One run on 2026-12-22, 03:41-04:15 UTC, account `<ACCOUNT_ID>`, Worker `ember-bench-mem-deb2c9`, from the commit that added
this plan. 480 repeats, **0 invalid**. Evidence: [`evidence/memory-kill-r22.json`](evidence/memory-kill-r22.json) (the table
and every repeat), [`evidence/memory-kill-r22-log.txt`](evidence/memory-kill-r22-log.txt).

**A kill by the memory limit is not atomic: in 300 of 300, the writes made before the kill stayed, without the rest of their
`transactionSync`. A kill by the CPU limit is: in 0 of 150.**

| Kill | Where | Repeats | A kept without B | `by` kept | New instance | Tail |
|---|---|---|---|---|---|---|
| `cpu` | `one` | 50 | **0** | 0 | 50 | `exceededCpu` 50 |
| `cpu` | `nested` | 50 | **0** | 0 | 50 | `exceededCpu` 50 |
| `cpu` | `plain` | 50 | **0** | 0 | 50 | `exceededCpu` 50 |
| `heap` | `one` | 50 | **50** | 50 | 50 | `exceededMemory` 50 |
| `heap` | `nested` | 50 | **50** | 50 | 50 | `exceededMemory` 50 |
| `heap` | `plain` | 50 | **50** | 50 | 50 | `exceededMemory` 50 |
| `buffer` | `one` | 50 | **50** | 50 | 50 | `exceededMemory` 49, unseen 1 |
| `buffer` | `nested` | 50 | **50** | 50 | 50 | `exceededMemory` 48, unseen 2 |
| `buffer` | `plain` | 50 | **50** | 50 | 50 | `exceededMemory` 47, unseen 3 |
| `range` (caught, no kill) | `one` | 10 | 0 | 10 | 0 | `ok` 9, unseen 1 |
| `range` | `nested` | 10 | 0 | 10 | 0 | `ok` 10 |
| `range` | `plain` | 10 | 10, as expected | 10 | 0 | `ok` 9, unseen 1 |

Each row of 50 is the five surroundings (alarm; with `sync()`; with `sync()` and `setAlarm`; request; request with `sync()`),
10 repeats each. All five gave the same counts in every row. By the plan's rule all 30 memory variants fail, and all 15 CPU
variants are atomic with 10 counted repeats each.

- **It was a kill, not an error.** No `catch` ran in any of the 300, and the constructor ran again in all of them. The tail
  reported `exceededMemory` for 294; the other 6 (all `buffer`) are `unseen`: the tail has no event for them. All 60
  `heap` and all 60 `buffer` requests were answered "Durable Object's isolate exceeded its memory limit and was reset".
- **Both writes of A stayed, every time,** the insert and the update, also when the update was in the inner transaction.
- **An earlier transaction of the same turn** (`by`) is kept after a memory kill and lost after a CPU kill. So after a memory
  kill nothing of the turn is rolled back, and after a CPU kill everything since the last `sync()` is. What `sync()` had made durable
  (`pre`), and an alarm set before it, stayed in both.
- **The database is consistent, the data is not.** In all 480 repeats the table read by primary key and through the index
  agree, and a second read gave the same rows.
- **A caught `RangeError` rolls back** as any thrown error does.

**What this does not show:** why the platform does it, and whether it differs by region, date, plan or compatibility date
(this was one Worker with date 2026-10-01, on one day). Miniflare has no memory limit, and its stand-in,
`ctx.abort()`, rolls back, so no local test can see it.

**What it means for R21.** Its memory case is explained without an error of the engine: the kill handler's first two rows had
`at` set to `null`, that stayed, and the rest of the mutation (its `calls` row, its version, its change record) was never
written. That is an explanation of the state R21 recorded, not a second observation: the plan asked for an extra case inside
Ember only if every variant was atomic, so it was not run.

**What it means for Ember.** Every mutation runs in `transactionSync`. One that is killed by the memory limit can leave some
of its writes, with no version, no change record, no published update and no error in the database. This is tracked in an
issue of its own; nothing in the engine was changed here.

### Cleanup

Created: the Worker and its Durable Object namespace. **The driver's own teardown failed:** it had read its login token once,
at the start, and the token expired before the end (HTTP 401). The Worker was deleted by its exact name about 25 seconds
later, with a new token, and listing Workers and namespaces shows no `ember-bench-*` left. The driver now reads the token again
before it deletes.
