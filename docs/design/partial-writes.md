# Half-written turns after a memory kill (#493)

Status: **accepted; slice 1 implemented** (`packages/runtime/src/turn-guard.ts`). Evidence: R22 ([`memory-kill-r22.md`](../spikes/remote/memory-kill-r22.md)) and R23
([`partial-writes-r23.md`](../spikes/remote/partial-writes-r23.md)), both on Cloudflare without Ember, and trials in Ember with
patches that are not in the repository.

## 1. The problem, and the decision

A Durable Object killed by the memory limit keeps the writes its transaction had made so far (R22: 300 of 300). Every Ember
write runs in `transactionSync`, so a killed mutation can leave half of itself, with no version, no change record and no error.
A kill by the CPU limit leaves nothing.

**Do not repair the half turn, refuse it.** The engine violates a *deferred foreign key* before a transaction's first write and
satisfies it after the last. SQLite does not commit in between, so the platform rolls the turn back and resets the object, as
after a CPU kill. If a half turn is found at boot all the same, the shard **stops and waits for an operator** (§5).

**The evidence, stated exactly.** R23's 120 repeats with the guard did not meet the plan's rule for a counted repeat. They end as
`exception`, not `exceededMemory`, so the evidence file calls them "too few". That nothing was left is what their state shows; that
the guard is why is read from the constraint error they ended with.

**The cost**, in rows written. "Now" and both guard forms were measured in Ember on Miniflare, the guard forms with trial patches:

| Operation | Now | Slice 1 (guard row) | Slice 2 (target) |
|---|---|---|---|
| Insert, no index, client acks | 2 | 4 | **3** |
| The same, client without acks | 3 | 5 | **4** |
| Mutation that writes nothing or fails, client acks | 0 | 0 | 0 |
| The same, client without acks | 1 | 3 | **1** |
| Mutation that only schedules a job | 4 | 6 | 6 |
| Schedule a job and run it (inserts a row) | 8.13 | 12.13 | **11.13** |
| Write to a replicated table, in `global:main` | 12 | 20 | to measure |

Statements per small mutation: 2.17 now, 4.17 in slice 1, about 3.2 in slice 2. One row is $1 per million. Slice 1 also reads
4 rows more per transaction that writes. Every boot runs 2 more statements and reads 3 more rows.

No change to the wire protocol, nor to what an acknowledged mutation means.

### Why it happens (a hypothesis)

Read in workerd's public source at 4e3dfb4d; the memory limiter itself is not public. Reported as
[workerd issue 9102](https://github.com/cloudflare/workerd/issues/9102). `transactionSync` is a savepoint undone in a `catch`. When
the isolate is terminated, `jsg::Lock::tryCatch` rethrows without running that handler, so the savepoint stays open. The turn's
implicit transaction was scheduled to commit at its first write, and still does, savepoint included. R23 fits this and does not
prove it.

## 2. What is damage

What stays is the whole turn so far. A transaction that had finished is whole. **It is still damage when it has to agree with a
later write of the same turn,** which today is atomic only because the turn is. These pairs exist, and each becomes one transaction:

| Pair | A cut between them |
|---|---|
| The runtime-table upgrade (a raw `transactionSync`: `DROP TABLE _jobs`, then the rename) | loses every job |
| The boot's migration, then `due.migrated` | the due state is never reset: the next boot sees no migration |
| An import's documents, its deletes, and the new epoch | clients resume from a version that no longer describes the data |
| `importFinish`: indexes staged for backfill, then the `backfill` flag and the epoch | the indexes are never filled |
| A job's end or cancellation (`succeedJob`, `cancelRow`) and the due lease it releases, when called outside a transaction | the lease outlives its job, until it runs out or the next arm walk |
| A bookmark and its Auth inbox marks; the boot's `deploy:` bookmark and `deploy_version` | a restore without its audit marks; a second, later `deploy:` bookmark |

Joining an import's documents and deletes means that the replicated tables' cap now refuses both or neither.

One value in memory has the same problem. The boot notes in `verifiedInIsolate` that the shard's storage matches the schema, before
the migration is durable. If the commit is refused and the isolate lives on, the next boot trusts the note and skips the migration.
Slice 1 sets it only after a `sync()`, and only when the boot migrated.

## 3. Coverage

| Turn | Guarded by |
|---|---|
| Mutations (group commit), admin edits, scheduled mutations, due batches, Auth inbox and commands, file GC, maintenance, index outbox, action dispatch, replica appliers, replicated log and publisher, imports, migrations, backfill | the driver, `DoSqlDriver.transaction` (slice 1) |
| The runtime-table upgrade | the same helper, called directly (slice 1) |
| Shard catalog (`directory.ts`), Auth outbox, `replication.ts`, System, Auth DO, KT witness: their own `storage.transactionSync` | the helper (slice 5) |
| Better Auth's adapter: `storage.transaction(async)` | not needed: it left nothing in 90 of 90 (R23) |

Detection alone was considered. A marker row costs the same and only detects. Reordering existing writes is not possible: the
version and its change record are one row, written near the end. A search for a form with no extra row found none: a trigger saves a
statement and keeps the row, and a document that references its change record breaks when the ring reuses the slot.

`storage.transaction(async)` costs no row, but it would make more than 100 call sites asynchronous, and code relies on nothing
running between a commit and its publication. `blockTransaction`, which the implicit commit waits for, is reached from JavaScript
only by storing a stub in key-value storage.

## 4. The guard

```sql
CREATE TABLE _ember_never (id INTEGER PRIMARY KEY);              -- always empty
CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY,
  open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED);
```

**Slice 1, in the driver.** Open before the first write of an outermost transaction; close as its last statement. A nested
savepoint that rolls back takes the guard's opening with it, so the driver's flag goes back too. So does its "tables created" flag.
The tables are created on first use, without a new `rt_schema`, which would lock older runtimes out. Committed data never has an
open guard, so rollbacks of the deploy and restores need nothing.

**Slice 2, 1 + 1 on the commit path.** The same column on `_ember_changes`: mark the next version's slot, and let the change
record's upsert clear it.

- The mark is an upsert, since an `UPDATE` of a slot that does not exist opens nothing. A new slot gets `version = 0`, or a
  transaction without changes would raise `MAX(version)`.
- The change record's upsert clears the column in its conflict branch as well.
- Without changes there is no change record, so a transaction with only jobs or a dedup row closes the guard itself.
- Every write goes before the change record: dedup spills, job inserts and cancellations, `succeedJob`, `inboxApplied`,
  `next_maint`, the due operator's updates. **The driver enforces the order:** a write after the close opens the guard again, which
  is safe but costs 2 rows, and is counted. The suite fails if a commit ever does it.
- **Skipping the guard** is sound for a transaction that writes nothing, and for one that is a single statement, since a kill does
  not split a statement. The caller declares it, and the driver throws at a second write, before running it. Nothing else is
  skipped. This is what keeps a failed mutation at 1 row.

Trials: the full runtime suite passed with the guard row but for 6 tests that assert row or statement counts. Creating, copying,
dropping and renaming tables, FTS5, cascades and nested rollbacks work under an open guard.

**What can switch it off.** `PRAGMA foreign_keys = OFF`, and `PRAGMA defer_foreign_keys = OFF`, which clears an open violation: a
cut transaction then commits (checked on Miniflare). No package uses either today. The boot refuses to serve if `foreign_keys`
reads 0, and a lint like `lint:singletons` rejects both pragmas and any raw `transactionSync` outside the helper, with today's
callers listed until slice 5.

**What the developer sees.** Nothing of the mutation is saved and the shard restarts. HTTP and RPC callers get an error. A WebSocket
client gets none: it reconnects and sends the mutation again, so one that always exceeds the limit fails again each time. The
platform's text blames "constraints" and the logs show `exception`. The runtime's own text must not promise a cause, since a
deferred key in an app's private SQL tables ends the same way: "the shard was reset before a transaction finished, possibly by its
memory limit; nothing of it was saved".

## 5. The fallback: stop the shard

**Check first.** On every boot, cached or not, right after the first read and before any write: is a guard open? The order matters.
The next guarded transaction closes a stored guard, which erases the evidence, and today's boot writes early (runtime tables, the
`deploy:` bookmark).

**Then read-only.** A refused migration still writes, so its state is not enough. The shard uses what a too-new runtime schema uses:
`driver.readOnly`, no engine work, a re-armed alarm that reads nothing, and an error to every caller, here `PartialWrite`. Stopping
`global:main` affects the whole environment: replicated tables stop changing everywhere, and in the `global` catalog layout new
shards cannot register.

**Two ways out,** both the operator's:

- **Restore** to a bookmark, through the route that already restores a shard without writing to it (`restorePrepareAhead`).
  Bookmarks are hourly, so later acknowledged writes are lost.
- **Accept the data.** One transaction sets a new epoch, stages aggregates and search indexes for a rebuild, records who accepted, and
  closes the guard last. Documents stay as they are.

Automatic repair was rejected. Restoring to a bookmark taken before each turn works (45 of 45 exact, 0.7 s), but needs an `await`
before every write turn and 2 rows to keep the bookmark. An undo record repeats what the transaction already is. Bumping the version
and serving on hides wrong data.

## 6. Prevention

Per mutation today: 16 MiB of documents read and 16 written (ceiling 64 each), 16,384 documents and 65,536 rows read, 8,192 rows
written, 2 MiB per document. A group has no limit of its own: up to 500 mutations, or 50 scheduled ones, share a transaction. Two
changes:

- **Close a group once its mutations have read and written 32 MiB together,** in group commits and job groups. The rest run in the
  next one; no mutation fails because of it. 32 MiB is a starting point, not a measurement.
- **Yield between groups.** `drain()` runs all of them in one turn, so a kill in the last one now rolls back the others too.

The 64 + 64 MiB ceilings are the whole 128 MB isolate, and a decoded document takes more than its counted bytes. Measure that before
changing them. No limit bounds what a handler allocates itself, so limits do not replace the guard.

## 7. The guarantee, for the public docs

**Until slice 3 has passed and #505 is fixed:** "A mutation is atomic: all of its writes are saved, or none, whether it returns,
throws or exceeds the CPU limit. There is one exception on Cloudflare: if the shard runs out of memory (128 MB) while a mutation is
running, the writes it had already made can be saved without the rest, with no error in the data. Keep mutations small, and do large
work in actions or in pages."

**After it:** "A mutation is atomic: all of its writes are saved, or none, whether it returns, throws, or is stopped by the CPU or
memory limit. When it is stopped, the shard restarts. An HTTP call returns an error. A WebSocket client reconnects and sends the
mutation again, so a mutation that always exceeds a limit keeps failing. If Ember ever finds a transaction that was saved halfway,
the shard refuses work with `PartialWrite` until an operator restores it or accepts the data."

## 8. Tests

Miniflare has no memory limit, but it has the commit rule. **The hook**, in a test build, stops a transaction at its *k*-th write:

1. It returns from the transaction as if it had succeeded, and freezes the driver, so that no later transaction closes the guard.
2. It awaits `sync()`, which commits what is there. Aborting at once would roll back even without a guard.
3. It aborts the object, if the refused commit has not already reset it.

For every write turn of §3 and every *k*, the whole database must then equal one of two states: the last point at which the turn
yielded to the platform before the cut, or the turn's end. That point is any `await` that leaves JavaScript, not only `sync()`: the
platform commits there (checked: a write before `scheduler.wait(1)` stays, one before `await Promise.resolve()` does not). **The same
test must fail with the guard off,** and with each pair of §2 split again.

Also: a stored open guard stops the shard at boot, cached or not, and is still there after requests, an alarm and a socket; both ways
out; the counters of §1; no reopened guard on the commit path.

## 9. Slices

1. **The guard, safe to ship alone.** The helper and the driver at 2 + 2, every pair of §2, the boot check with the read-only stop
   and the restore route, `verifiedInIsolate`, the past alarm below, the error text, the hook with its tests, the lint. It closes
   the hole for app data in shards.
2. **The cost.** 1 + 1 on the commit path, the order enforced, the single-statement rule, the table of §1 as tests. Released
   together with slice 1 if possible.
3. **Cloudflare.** Real memory kills in an Ember mutation, a nested one, a scheduled job, a due batch (R21's failed case) and an
   import. The change-record form was never killed in an alarm or nested in R23, so both are here. Then the public text.
4. **Accept the data,** with the CLI for both ways out.
5. **The objects with their own `transactionSync`;** the lint's list becomes empty.
6. **The group limit** and the yield.

**A separate problem: a job that is always killed (#505).** The kill leaves no attempt counted, so the job stays first in line, and
the platform drops the alarm after 6 retries (R20). The boot does not arm it again for ordinary jobs, so the shard's jobs wait until
something else does. This follows from today's code for CPU kills too, and the guard does not fix it. Slices 1 and 2 do not depend on
#505. Slice 3 runs the case, and the public text of §7 waits for the fix.

**The guard can add to it: a spent alarm that looks set.** On Miniflare, when each try of an alarm ended in a refused commit and its
handler had returned without awaiting `sync()`, `getAlarm()` still gave the first, past time after the last retry (4 of 4), and
nothing fired. With an awaited `sync()` it gave null (3 of 3), as R20 found for a CPU kill on Cloudflare. `armEarlier`, and the hold
in `armAlarm`, would trust that time and not arm. Slice 1 makes them treat a past time as no alarm. In the 3 runs that
set a new alarm then, it had not fired after 1.5 s either, so slice 3 checks both on Cloudflare.

If Cloudflare changes the behaviour, the guard is removed in one file. The transactions of §2 stay.

## 10. Unknown

- The cause, and whether it differs by region, date or compatibility date. Slice 3's run is worth repeating when workerd issue
  9102 moves.
- A real memory kill inside Ember, with or without the guard.
- How much memory a decoded document takes against its counted bytes.
- Whether a kill can fall inside the commit itself. No repeat of R22 or R23 showed it, and neither aimed at it.
