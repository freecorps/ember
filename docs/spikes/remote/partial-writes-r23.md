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
