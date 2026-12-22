# R23: detecting, undoing and refusing a half-written turn (#493)

R22 ([`memory-kill-r22.md`](memory-kill-r22.md)) showed that a memory kill keeps the writes made before it, also inside
`transactionSync` (300 of 300). This run asks what a runtime can do about it. It supports
[`docs/design/partial-writes.md`](../../design/partial-writes.md).

Worker: [`workers/partial-writes.js`](workers/partial-writes.js) (one SQLite Durable Object class, no Ember). Driver:
[`scripts/partial-writes.ts`](scripts/partial-writes.ts) (`local | remote`). Evidence: `evidence/partial-writes-r23*`.

## Plan (written before the run)

**One repeat.** A fresh object, prepared and synced. In one turn: a row `pre` and `sync()`; a finished transaction of its own
(`by`); then the transaction under test, which writes `first` (the version, 1 to 2), an update that moves a row in an index,
and `n` rows; the kill; `last` (the change record of version 2), never reached. The driver then reads everything back. `n` is 2,
or 150 rows of 16 KB (2.4 MB).

**What the platform's source suggests** (workerd, public, `transactionSync` in `actor-state.c++` and `actor-sqlite.c++`). A
turn's writes are in an implicit transaction, committed at the next turn of the event loop unless the object is marked broken.
`transactionSync` is a savepoint inside it, rolled back in a JavaScript `catch`, which a terminated isolate does not run. So
the open savepoint would be committed with the rest. Two consequences can be tested:

1. `COMMIT` fails, and SQLite's documentation says so, while a *deferred foreign key* is violated. A turn that violates one
   first and satisfies it last could not be committed halfway.
2. The asynchronous `storage.transaction()` is an object whose destructor rolls back if it was not committed.

This is a reading of public source, not a statement about what runs in production. The run decides.

**Shapes**

| Shape | What is different | Rule: every repeat must show |
|---|---|---|
| `order` | nothing | `first`, the update and all `n` rows, and no `last` (so "a version without its change record" is reliable evidence) |
| `tx` | `storage.transaction(async)`; `txwait` also awaits 50 ms before the kill | no write of the killed transaction |
| `fkrow` | a guard row violates a deferred foreign key before `first`, and is cleared after `last` | no write of the killed transaction, and no violation left |
| `fkring` | the same through a column of the change record's own row, which is then written twice | the same |
| `bmidle` | `getCurrentBookmark()` before the turn, kept with a digest of the whole database in the transaction's first row; everything before it was synced | what `order` must show; then, after `onNextSessionRestoreBookmark()` and `abort()`, the same digest as before the turn |
| `bmbusy` | the same, with `by` written and not synced right before the bookmark is read | the same; the digest includes `by` |

**Variants** (23, 15 repeats each, one of each per round, one object at a time). `order`: `heap`, `buffer`, `heap` with 150
rows, nested, and in an alarm. `tx`: the same five, `txwait`, and `cpu` as a control. `fkrow`: the same five. `fkring`: `heap`, `buffer`, 150 rows.
`bmidle`: `heap`. `bmbusy`: `heap`, and 150 rows. `heap` and `buffer` are R22's two ways to reach the memory limit.

**Rule.** A variant *holds* if no repeat breaks its rule and at least 10 repeats are counted. A repeat is counted when the tail
shows the line logged right before the kill and the expected outcome (`exceededMemory`, or `exceededCpu`). A failure counts
whatever the tail says. Fewer than 10 is *too few*. A shape holds if all its variants do.

**Also measured, without a rule:** whether `by` is kept; the time from the kill to the first good read, and from the restore to
the first good read; `getCurrentBookmark()` 150 times with nothing pending and 150 right after an unsynced write, against
`sync()` after the same write; and for 200 commits of the cheapest shape (one row and its change record), five times each,
the rows written per commit and the time up to the final `sync()`, with no guard, with a marker row, with both
foreign-key guards and with `storage.transaction()`.

**Stopping rule.** One run, at most 38 minutes. A repeat that cannot be prepared, read or restored is recorded as invalid and
not replaced. Results are reported as counts, whatever they are; no shape is tuned and run again.

**Cost and limits.** Under 75,000 rows written. 330 kills by memory and 15 by CPU, each at most 2 s of CPU. One Worker, no
other resource.

**Cleanup inventory.** The Worker `ember-bench-pw-<random>` and its Durable Object namespace, nothing else. The driver refuses
to start if an `ember-bench-pw-*` Worker exists, deletes its own by exact name in a `finally` (also on a signal), and lists
Workers and namespaces afterwards.

**Local check.** Miniflare has no memory limit. `local` ends the transaction at the kill's place as if it had succeeded, then
aborts the object, which gives the state R22 saw. There, `order` leaves its writes and both guards refuse them ("the
application left the database in a state where constraints were violated"). `tx` and `txwait` keep theirs, as they must: the
stand-in commits. Miniflare has no point-in-time recovery, so the restore is first exercised in the real run.

## Results

One run on 2026-12-22, 05:00-05:23 UTC, account `<ACCOUNT_ID>`, Worker `ember-bench-pw-6457d4`, from the commit that added this
plan. 345 repeats, **0 invalid**. Evidence: [`evidence/partial-writes-r23.json`](evidence/partial-writes-r23.json) (the table and
every repeat), [`evidence/partial-writes-r23-log.txt`](evidence/partial-writes-r23-log.txt).

**No repeat broke its shape's rule.** All 345 logged the line before the kill, restarted the object, and ran no `catch`.

| Shape | Memory kills | Found afterwards | Tail | By the plan's rule |
|---|---|---|---|---|
| `order` (5 variants) | 75 | `first`, the update and every row, no `last`: **75 of 75** | `exceededMemory` 75 | holds |
| `tx`, `txwait` (6) | 90 | **nothing of the transaction: 90 of 90** | `exceededMemory` 90 | holds |
| `tx`, CPU kill (1) | 15 by CPU | nothing: 15 of 15 | `exceededCpu` 15 | holds |
| `fkrow` (5) | 75 | **nothing: 75 of 75**, no violation left | `exception` 75 | **too few** (below) |
| `fkring` (3) | 45 | **nothing: 45 of 45**, no violation left | `exception` 45 | **too few** (below) |
| `bmidle` (1) | 15 | as `order`; after the restore, **exactly the state before the turn: 15 of 15** | `exceededMemory` 15 | holds |
| `bmbusy` (2) | 30 | the same, with the unsynced earlier write: **30 of 30** | `exceededMemory` 30 | holds |

Each variant gave the same count in all of its 15 repeats: requests and alarms, heap and buffers, 2 rows and 2.4 MB, one level
and nested.

**A deviation: the guard shapes are "too few" by the plan's own rule.** The rule counts a repeat only if the tail says
`exceededMemory`. With the guard, the failed commit replaces that outcome: the tail says `exception` and the caller gets "Durable
Object was reset and rolled back to its last known good state because the application left the database in a state where
constraints were violated: FOREIGN KEY constraint failed". The plan did not foresee this. The rule was not changed, and the
evidence file keeps its verdict. Our reading is that the guard held in 120 of 120: each repeat logged the line right before the
same endless allocation that gave `exceededMemory` in the other 210, no `catch` ran, and that message can only come from a commit made
between the guard's two writes.

- **The earlier transaction of the turn (`by`)** is kept with `order`, `tx` and the bookmarks, and lost with the guards, whose
  rollback takes everything since the last `sync()`, as a CPU kill does. With `tx` it is kept even after the CPU kill, because
  starting an asynchronous transaction first commits what came before. What was synced stayed in all 345, and the
  alarm in all 45 repeats that set one.
- **Time back.** From the kill's answer to the first good read: medians of 311 to 345 ms for requests, the same with and
  without a guard. In an alarm, 2.3 to 2.8 s, counted from half a second after the alarm's time and including the kill itself.
- **The restore** took 700 ms at the median (614 to 1,046, 45 restores) from the request to the first good read.
- **Reading a bookmark:** p50 0 ms, p95 0 ms with nothing pending; p50 0 ms, p95 1 ms, at most 4 ms, right after an unsynced
  write (150 each). `sync()` after the same write: p50 7 ms, p95 18 ms.
- **The tail's other failed invocations** (`otherDeaths` in the evidence) are 53. 45 are `aborted`: the restores' own `abort()`,
  as intended; the script has since been changed to count those apart. The other eight (5 `exception`, 3 `exceededMemory`) are
  dated 0.10 to 0.15 s after a repeat began, which is its preparation call. Every preparation had answered at the first try, and
  each outcome is that of the repeat's own kill, so we read them as preparation calls still open in the platform when the kill
  came. No rule depends on them.

**Cost per commit** (200 commits per run, five runs each):

| Shape | Rows written per commit | Milliseconds per 200 commits, up to the final `sync()` |
|---|---|---|
| no guard | 2 | 22, 21, 8, 16, 19 |
| marker row | 4 | 3, 21, 23, 23, 17 |
| `fkrow` | 4 | 16, 17, 25, 25, 16 |
| `fkring` | **3** | 27, 26, 2, 1, 1 |
| `storage.transaction()` | 2 | 74, 152, 39, 44, 12 |

The times are mostly the final `sync()`. They show no cost of the guards at this size, and a higher one for `storage.transaction()`;
five runs are too few for more. The rows are this Worker's, not Ember's.

**What this does not show:** that the reading of the source above is the cause, only that three predictions from it came true;
other regions, dates, plans or compatibility dates (one Worker, date 2026-10-01, one day); or anything inside Ember.
`fkring` was not killed in an alarm or in a nested transaction.

### Cleanup

Created: the Worker and its Durable Object namespace. Deleted by exact name at the end; listing Workers and namespaces shows
no `ember-bench-pw-*` left.
