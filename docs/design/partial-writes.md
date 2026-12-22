# Half-written turns after a memory kill (#493)

Status: **proposal**, for the owner's decision. Nothing here is implemented. Evidence: R22
([`memory-kill-r22.md`](../spikes/remote/memory-kill-r22.md)) and R23
([`partial-writes-r23.md`](../spikes/remote/partial-writes-r23.md)), both on Cloudflare without Ember.

## 1. The problem, and the decision

A Durable Object killed by the memory limit keeps the writes its transaction had made so far (R22: 300 of 300). Every Ember
write runs in `transactionSync`, so a killed mutation can leave half of itself, with no version, no change record and no error.
A kill by the CPU limit leaves nothing.

**Recommendation: do not repair the half turn, refuse it.** The engine violates a *deferred foreign key* before a transaction's
first write and satisfies it after the last. SQLite does not commit while a deferred key is violated, so a transaction that was
cut has nothing to commit, and the platform rolls the turn back and resets the object, as after a CPU kill. In R23, 120 of 120
memory kills left nothing behind. It costs one more statement and one more row per mutation commit.

If a half turn is ever found at boot all the same, the guard's own row says so, and the shard **stops and waits for an
operator** (§4, c).

No change to the wire protocol, nor to what an acknowledged mutation means.

### Why it happens (a hypothesis)

Read in workerd's public source at 4e3dfb4d; the memory limiter itself is not public. Reported to Cloudflare as
[workerd issue 9102](https://github.com/cloudflare/workerd/issues/9102).

- `transactionSync` is a savepoint, undone in a `catch`. When the isolate is terminated, `jsg::Lock::tryCatch` rethrows
  without running that handler, so the savepoint stays open.
- The turn's implicit transaction, whose commit was scheduled at its first write, still commits unless the object is already
  marked broken. SQLite's `COMMIT` with a savepoint open commits that too.

R23 fits it: the asynchronous `storage.transaction()`, whose destructor rolls back, left nothing, and a `COMMIT` that must fail
failed. It does not prove it. If Cloudflare changes this, the guard becomes unnecessary and is removed in one place (§6).

**What stays is the whole turn so far**, not only the open transaction. Transactions of the same turn that had finished are
whole, and are not damage. Only the one that was open is.

## 2. Detection

Today's cost, from `perf-counters.test.ts`: **2.17 statements and 2 rows written** per small mutation (its row, and one upsert
of `_ember_changes` holding the version, the change record and the outcome).

| Option | Extra per commit | Verdict |
|---|---|---|
| a. A marker row, written first and removed last | 2 statements, 2 rows | Works for every transaction. Detects only |
| b. Reorder existing writes: version first, change record last | 1 statement, 1 row | **There is no such pair.** Version and change record are one row, written last, on purpose. Splitting it costs the row again, and covers mutation commits only |
| **Guard: a marker the database enforces** | 2 and 2 with a row of its own; **1 and 1 through the change record's row** | Refuses the commit; is also marker (a) if it ever does not |
| `storage.transaction(async)` | none | Also left nothing (R23). See below |

R23 confirms (b)'s premise: first write and all rows present, last write absent, 75 of 75. So a marker would be reliable
evidence.

### Every kind of write turn

| Turn | Transactions | Version and change record? | With the guard |
|---|---|---|---|
| Client mutations, group commit (`commitBatch`), admin edits of rows | one per batch | one row, last | covered, 1 + 1 |
| Scheduled mutations (`runMutationJob`, `runMutationJobs`) | one per job or group | one row; the job's own update comes after it | covered, 1 + 1 |
| Alarm: a due batch | selection, marker (synced), then one per batch | in the batch only | covered: the synced marker survives, the batch does not |
| Alarm: Auth inbox and commands, file GC, maintenance, index outbox, action dispatch and settling | one per step | only when an inbox row runs a mutation | covered, 2 + 2 per step that writes |
| Replica appliers (push and pull), replicated log and publisher | one per page or delta | no | covered, 2 + 2 |
| Imports (`importer.ts`) | one per batch of documents | no (a new epoch at the end) | covered, 2 + 2 |
| Migrations at boot, backfill chunks | one | no | covered, 2 + 2; DDL runs under an open guard |
| Shard catalog, Auth outbox, System, Auth DO, KT witness | their own `storage.transactionSync` | no | only once they call the shared helper (§6) |
| Better Auth's adapter | `storage.transaction(async)` | no | not needed: rolls back by itself (R23) |

A transaction that writes nothing pays nothing: the guard opens at the first write.

**(c) What stays undetected.** Writes of one turn made *outside* a transaction, which today are atomic only because the turn is:
`claimActionJobs` and `settleActionJobs` (a job's removal and the release of its due lease), the two meta rows of a catalog
registration, the boot's `deploy:` bookmark and its `deploy_version`. Each statement is whole; two of them can be cut apart
between them. The first slice wraps those that must agree.

### Three ways to stop the commit

- **A constraint that fails it:** the guard. Synchronous, and in one method.
- **`storage.transaction(async)`:** free in rows, and it held in R23. But it makes every write turn asynchronous: more than 100
  call sites, a driver interface shared with browsers and Node, and code that relies on nothing running between a commit and its
  publication. It also took longer per commit (12 to 152 ms per 200 commits, against 8 to 22; five runs each). If rows ever matter more than that, it is there and tested.
- **`blockTransaction`,** which the implicit commit waits for. From JavaScript it is reached only by storing a stub in key-value
  storage, and it blocks only until that stub's token exists. Not usable.

One row is $1 per million commits, so the guard is preferred.

## 3. The guard

```sql
CREATE TABLE _ember_never (id INTEGER PRIMARY KEY);              -- always empty
CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY,
  open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED);
```

- **Open** (`open = 1`) before the first write of an outermost `DoSqlDriver.transaction`; **close** (`open = NULL`) as its last
  statement. Opened inside a nested savepoint that rolls back, the guard is rolled back too, so the next write must open it again.
- **Cheaper on the commit path:** the same column on `_ember_changes`. The slot of the next version is marked first, and
  `recordCommit`'s upsert, already the last write of most commits, clears it. Jobs move before that upsert.
- **Compatibility.** Committed data never has an open guard, so older runtimes ignore it, and a rollback of the deploy or a
  point-in-time restore needs nothing. The tables are created on first use, without a new `rt_schema` (which would lock older
  runtimes out).
- **Checked on Miniflare:** creating, copying, dropping and renaming tables, FTS5 tables, `ON DELETE CASCADE` and nested rollbacks
  work under an open guard.
- **Tried in Ember, with a throwaway patch** (the guard row in `DoSqlDriver.transaction`, not committed): 4.17 statements and 4
  rows per small mutation, 0 for one that writes nothing. The full runtime suite, 1,246 passed and 6 failed: all 6 assert
  exact or maximum statement or row counts, and no foreign-key error appeared. A write to a replicated table goes from 12 rows to 20 in
  `global:main`, because it takes four transactions; slice 2 should join or exempt what it can there.

**What the developer sees.** The same as for a CPU kill today. Nothing of the mutation is saved, the caller gets an error, and
the shard restarts. The platform's text then blames the application ("left the database in a state where constraints were
violated") and the logs show `exception`, not `exceededMemory`. The runtime must translate it: "the shard was stopped in the
middle of a transaction, most likely by its memory limit; nothing of it was saved".

**What it does not fix.** It makes a memory kill as good as a CPU kill, and no better. A scheduled mutation that always kills its
isolate still counts no attempt, and a client still resends a mutation that got no answer. That is a separate issue; due
batches already handle it.

## 4. Repair, if a half turn is found

| Option | Judgement |
|---|---|
| a. Point-in-time recovery to a bookmark from before the turn | **Works, and is not needed.** R23: the exact state came back 45 of 45 times, in 0.7 s at the median. Reading a bookmark is cheap (p95 1 ms), but it needs an `await` before every write turn and must be stored in the transaction itself (2 rows), since memory is gone |
| b. An undo record | At least one more row per changed row, and it must cover indexes, aggregates, search and components. SQLite already has one: the transaction |
| **c. Stop the shard, wait for an operator** | **The fallback.** Uses the existing refused state: a clear error, and an alarm that keeps checking. The operator picks `ember restore`, or accepts the data as in (d) |
| d. Keep the data, bump the version, make everyone read again | Subscribers agree with each other on wrong data. Aggregates and search indexes may be half updated for good. Only as an operator's explicit choice |

What (a) would lose and touch, had it been chosen: only the killed turn. A kill leaves no later turn, and the turn's answers
are held until its writes are durable, so nothing acknowledged is lost. Replication and index outboxes return to the same
point, and nothing was sent from the cut turn: R2 snapshots and queue messages leave in later turns. The epoch would change, as
in every restore, so all clients would read again. This holds only if the restore is the first thing the next boot does.

The developer sees: (a) a failed call and about a second of delay; (b) a failed call; (c) every call to that shard failing with a code
that names the cause, until someone acts; (d) nothing, which is the problem.

## 5. Prevention

Today's limits per mutation: 16 MiB of documents read and 16 MiB written (ceiling 64 each), 16,384 documents and 65,536 rows read,
8,192 rows written, 2 MiB per document. Two gaps:

- **A group commit has no limit as a whole.** Up to 500 mutations share one transaction, and each may use its full 16 + 16 MiB.
  Their changes and results stay in memory until the commit. **Proposed default: close the batch once its mutations have read and
  written 32 MiB together;** the rest go in the next batch. No mutation fails because of it.
- **The ceilings do not fit the isolate.** 64 MiB read and 64 written is the whole 128 MB, which every object in the isolate
  shares, and a decoded document takes more than its counted bytes. Measure that ratio before changing the ceilings.

No limit can bound what a handler allocates by itself. That is why the guard is needed and limits are not enough.

## 6. The guarantee, for the public docs

**Until the change:** "A mutation is atomic: all of its writes are saved, or none, whether it returns, throws or exceeds the CPU
limit. There is one exception on Cloudflare: if the shard runs out of memory (128 MB) while a mutation is running, the writes it
had already made can be saved without the rest, with no error in the data. Keep mutations small, and do large work in actions or
in pages."

**After it:** "A mutation is atomic: all of its writes are saved, or none, whether it returns, throws, or is stopped by the CPU or
memory limit. A stopped mutation returns an error and the shard restarts. If Ember ever finds a transaction that was saved
halfway, the shard refuses work with `PartialWrite` instead of serving it."

## 7. Testing it, and the slices

Miniflare has no memory limit, but it does have the commit rule. **The hook:** in a test build, `transaction()` can stop at its *k*-th
write and return as if it had succeeded, after which the object is aborted. Without the guard that commits exactly what R22 saw;
with it, workerd refuses the commit with production's error (R23's local mode does this).

1. For each write turn of §2, kill at every *k* and compare the whole database with the state before and after. Only those two are
   allowed. The same test with the guard off must fail, so that it is known to see the damage.
2. An open guard forced into a stored database must stop the shard at boot.
3. The counters: 1 statement and 1 row more per mutation, 0 for a transaction that writes nothing.
4. Once, on Cloudflare: a real memory kill in an Ember mutation, a scheduled job, a due batch (R21's failed case) and an import.

Slices: (1) the hook, the guard in the driver, the boot check and the error text, at 2 + 2; (2) the commit path at 1 + 1; (3) the
objects with their own `transactionSync`, through one shared helper, and the sequences of §2 (c); (4) the batch limit; (5) the Cloudflare
run and the public text. Slice 1 closes the hole for app data. All of it lives in one file, so it can be deleted if the platform changes.

## 8. Unknown

- 1 statement and 1 row per commit was measured in R23's Worker, not in Ember. In Ember only the 2 + 2 form was tried.
- The cause is a reading of public code. The guard relies on SQLite's documented rule, but also on the platform committing the
  way it does today. Slice 5's run is worth repeating when workerd issue 9102 moves.
- One Worker, one day, one compatibility date, one region hint; R23 had no Ember code in it.
- How much memory a decoded document takes against its counted bytes (§5).
- Whether a kill can fall inside the commit itself. No repeat of R22 or R23 showed it, and neither aimed at it.
