# Half-written turns after a memory kill (#493)

Status: **accepted; slices 1, 2, 4, 5 and 6 implemented** (`packages/runtime/src/turn-guard.ts`, `accept.ts`, `packages/server/src/turn-guard.ts`). Evidence: R22 ([`memory-kill-r22.md`](../spikes/remote/memory-kill-r22.md)) and R23
([`partial-writes-r23.md`](../spikes/remote/partial-writes-r23.md)), both on Cloudflare without Ember, trials in Ember with
patches that are not in the repository, R24 ([`turn-guard-r24.md`](../spikes/remote/turn-guard-r24.md)), and R25
([`turn-guard-r25.md`](../spikes/remote/turn-guard-r25.md)), slice 3's runs of Ember on Cloudflare. What slice 3 leaves open is in §9.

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

**In Ember (R24):** 176 memory kills inside a guarded transaction left no half-written state, and 52 of 60 did with the guard off. The
driver flagged 9 repeats, so four of the eight cases do not pass by the plan's rule. Eight of the nine are whole states when their stored
database is read, and one CPU kill is unexplained. The control says nothing about a cut after `setAlarm`: there nothing stays, guard or not.

**R25** measured what R24 did not, and passed its 5 rules: an import with documents (nothing left by 24 of 24 memory kills; 9 of 9 half-written without
the guard) and a due batch under CPU kills (nothing left by 60 of 60). The state that R24 could not explain did not show again.

**The cost,** measured in Ember on Miniflare. Rows written:

| Operation | Before | Slice 1 (guard row) | Slice 2 |
|---|---|---|---|
| Insert, no index, client acks | 2 | 4 | **3** |
| The same, client without acks | 3 | 5 | **4** |
| Mutation that writes nothing or fails, client acks | 0 | 0 | 0 |
| The same, client without acks | 1 | 3 | **1** |
| Mutation that only schedules a job | 4 | 6 | 6 |
| Schedule a job and run it (inserts a row) | 8.13 | 12.13 | **11.13** |
| Write to a replicated table, in `global:main` | 12 | 20 | **19** |

Rows written / rows read / statements of one turn, in the steady state, for a table without indexes:

| Turn | Before | Slice 1 | Slice 2 |
|---|---|---|---|
| Mutation that inserts a row | 2 / 2 / 2 | 4 / 6 / 4 | 3 / 5 / 3 |
| The same, with an outcome kept in the dedup table | 3 / 2 / 4 | 5 / 6 / 6 | 4 / 5 / 5 |
| Mutation that writes nothing | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |
| The same, with an outcome kept | 1 / 0 / 2 | 3 / 4 / 4 | 1 / 0 / 2 |
| Inserts a row, then a nested mutation inserts one and rolls back | 3 / 3 / 3 | 5 / 7 / 5 | 4 / 6 / 4 |
| A nested mutation inserts a row and rolls back, then it inserts one | 3 / 3 / 3 | 6 / 9 / 6 | 5 / 8 / 5 |
| Only the nested mutation that rolls back | 1 / 1 / 1 | 2 / 3 / 2 | 2 / 3 / 2 |
| Alarm turn that runs one job (inserts a row) | 4 / 41 / 14 | 6 / 45 / 16 | 5 / 44 / 15 |
| Alarm turn with nothing due | 0 / 25 / 9 | 0 / 25 / 9 | 0 / 25 / 9 |
| Boot, cached | 0 / 36 / 5 | 0 / 39 / 7 | 0 / 39 / 7 |
| Boot, not cached | 0 / 38 / 7 | 0 / 41 / 9 | 0 / 41 / 9 |

**On Cloudflare (R24)** the analytics give 3 rows for an insert, 5 for a nested rollback and an insert, and 0 for a mutation that writes
nothing, as above. They give 5 for a scheduled job and 10 for one that also runs, not 6 and 11.13: the first table counts each
`setAlarm` as a row, and the analytics show none.

A row written is $1 per million. A savepoint that rolls back with the guard's opening in it (§4) adds a row, a statement and 2 rows
read, since the next write opens it again.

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
| That upgrade, then the `deploy:` bookmark taken before it, with its marks and `deploy_version` | the next boot records the bookmark of upgraded tables: `ember restore --to deploy:<v>` lands on tables the older runtime refuses |
| **A commit's jobs, files, index outbox and Auth commands, and the alarm that runs them** | the rows wait with no alarm. Publishing ran in between, which re-runs subscriptions: a likely place for a memory kill |
| A migration, and the report the shard owes its catalog bucket | the bucket never hears of the new schema |
| A registration's ack, and the announcement of the replica target it created | nobody announces it before the next re-registration |
| The boot's migration, then `due.migrated` | the due state is never reset: the next boot sees no migration |
| An import's documents, its deletes, and the new epoch | clients resume from a version that no longer describes the data |
| `importFinish`: indexes staged for backfill, then the `backfill` flag and the epoch | the indexes are never filled |
| A job's end or cancellation (`succeedJob`, `cancelRow`) and the due lease it releases, when called outside a transaction | the lease outlives its job, until it runs out or the next arm walk |
| A bookmark and its Auth inbox marks | a restore without its audit marks |

Joining an import's documents and deletes means that the replicated tables' cap now refuses both or neither.

One value in memory has the same problem. The boot notes in `verifiedInIsolate` that the shard's storage matches the schema, before
the migration is durable. If the commit is refused and the isolate lives on, the next boot trusts the note and skips the migration.
Slice 1 sets it only after a `sync()`, and only when the boot migrated.

### The alarm

**A commit arms inside its transaction,** as its last step before the guard closes. `setAlarm` is part of the storage's transaction:
on workerd it was rolled back when the transaction threw, when a savepoint around it threw, and with a refused commit. It costs
nothing more. On Cloudflare too (R24): after a memory kill with the guard, the alarm was the one from before in 24 of 24, whether it had been
set or deleted. Without the guard a deleted alarm stays deleted (4 of 4). The file RPCs do the same. `enqueueJob` is one
statement of its own (for a cron, one transaction: the job and the minute it is for, #1096), so it arms first.

**The arm can write,** so it is not a read at the end of a transaction. Everything `alarmCandidates` reaches in
`packages/runtime` and `packages/server` was read, and the writes made while arming were logged over the whole runtime suite. These
are all of them:

| Write | When | Where it happens |
|---|---|---|
| `pull_fns` in `_ember_rt_meta` (`pullLive`) | a live query began to read a replicated table and is not noted yet | inside the transaction, under its guard |
| The broadcast log's tables (`readyBroadcast`; also `layoutCommitted`, on the first use of `publisher`) | the first arm of an instance of `global:main` | before the transaction (`beforeArmInside`), so a rollback cannot take the tables from an instance that counts on them |

If the transaction rolls back, `insideEnded` forgets what the arm noted: the stored alarm, the noted functions, the Auth command
tables and every cached time.

**No alarm is set earlier than 1 ms from now** (`alarmTime`, #561). The alarm that is firing is never later than now, so no arm can name its time again, neither the
turn's own nor one by a request while the turn is open. On Cloudflare an alarm set to the very time that was firing came 26 to 60 s late in 19 of 19 cases. In 8 of 8
turns that began 1 ms or more after their time, where the platform moves the alarm to its own now, the next one came within 56 ms (R26). Why is read from workerd's source, not
isolated: it moves a time in the past to now "to ensure uniqueness of alarm times (which is required for correctness)", and the present millisecond is not in the past. The
rule holds for the shard, the catalog's root and buckets, `System` and Auth. The memo that saves a write (`lastArmed`) keeps the time that was asked for, so an overdue job costs one alarm write and not one with every commit.

**A past alarm is left alone at boot.** The platform is firing it or holds its retry, and that turn arms from every table. The boot
used to move it to the next due row's time, up to 30 days away, while a job was overdue. It does not write `now` either. On
workerd, `setAlarm` restarts the platform's count of 6 retries and its backoff, and since the alarm's own boot sees the past time
too, an alarm that always kills the object fired again every 4 ms or so, without end. Only an alarm older than 5 minutes, which no
retry can explain, is set to `now` (§9).

**A boot that finds no alarm** writes none. It cannot tell whether there is none, or whether the alarm that woke the shard is just running.
If that turn is then killed, the platform's retry brings it back, and an alarm written at the boot would take the retry's place. Until #505 the
boot did write one for due rows and for an index backfill. With a due row 10 minutes away, an overdue job waited 10 minutes. With one due now, a job
that kills at once was started again every 10 ms, hundreds of times. So the shard looks for work once, at its first request or socket event, and
an alarm turn arms as it ends, both from every table. It covers rows left by a runtime from before this design, the first due index of a new
deploy, and an alarm the platform dropped after its last retry. A boot that migrated is the exception, once: it arms from every table. On Cloudflare it worked in 6 of 6 (R25): a job killed on all 7 tries ran once, within 0.3 s of the
next request.

It looks in an isolate that has verified this shard before, too. That was left out at first to save its reads, and a kill was taken to end the isolate. On Cloudflare
the object came back in the same isolate after 8 of 60 CPU kills (R25). If that happens at the platform's last try, a due job waits for the shard's next
commit (seen on Miniflare only). A note in the isolate ("an alarm turn began and did not finish") would cost no read, but an
object can move to another isolate, lose its alarm there, and come back to one that has no such note.

Most wakes of an idle shard have no alarm, so the look must be cheap. As the arm's queries were, it read 79 rows, about as many as the whole
boot; now 2 (up to 1 more where the shard has a catalog time stored, and 2 more with Auth shards), none written: the existence of a table comes from
`pragma_table_info`, not from `sqlite_master`, and a query for the next time reads no row where there is none. Every arm uses the same queries.

**What stays open:** a stored alarm in the future, later than the tables need. Nothing in this design leaves one, an older runtime
could. The next commit of an instance arms from every table, and on a shard with writes the hourly tick does.

### Every other place where a transaction ends

`packages/runtime`, file by file: where a transaction ends and something that must agree with it follows.

| Where | Verdict |
|---|---|
| Commit and its alarm; file RPC and its GC alarm; upgrade, bookmark, marks and `deploy_version`; migration, `due.migrated`, `backfill` flag and bucket report; import's documents, deletes and epoch; `importFinish` and the flag; job end and due lease; bookmark and inbox marks; registration ack and owed announcement; dedup rotation; gate, report and re-fence states; `restoreFinish`'s applied state with the inbox audit and fence debt; the layout commit and its unpause; the publisher's `reconcile` and log GC; inbox apply; `sizeTick` and its flag | **One transaction** |
| `enqueueJob`: the alarm, then the job (a cron's with its minute, in one transaction) | Safe by order: an alarm with nothing to do arms again |
| Import: the hold, then the documents | Safe by order: the hold expires after 15 min |
| Restore: `restore_pending`, then the platform's bookmark; publisher: the ledger row and `pub_intent`, then the R2 PUT | Safe by order: the intent is durable first |
| Commits of an alarm turn (jobs, due batches, inbox, Auth commands, GC, maintenance, backfill, storage upgrade), then the next alarm | Repaired by the platform's retry of the alarm, which arms from every table |
| A due batch and its marker | Repaired by the marker, read at boot |
| Action jobs: claim or dispatch row, then the Queue; settle | Repaired by the lease: the job runs again when it ends |
| File GC: claim, R2 delete, finish | Repaired by the GC: `deleting` rows are taken again |
| Index outbox: claim, Queue, ack | Repaired by the resend time, which the commit's own alarm covers |
| Auth commands: send, then record; Auth inbox: record, then arm | Repaired by the sender, which sends the same rows again; the receiver drops duplicates |
| `authInboxSkip`, then arm | Repaired by the user's own backoff alarm |
| `cancelJob`, `dueRetry`, `importBegin`, `importBatch`, then arm | Repaired by the boot, which arms the due bindings |
| `global:main`: register a target, resync, verify, pause, resume, then arm or send | Repaired by its boot, which arms for pending targets and the publisher |
| Re-registration and report retries; the registration gate | Repaired by the boot, which reads their times and the gate's state |
| The announcement sent, then `bcast_announced` | Repaired by sending again: the source ignores a target it has |
| `restorePrepare`'s failure path, `restoreFinish`'s stage | Repaired by the journal in `System`, which calls again until `done` |
| Legacy catalog markers, then arm | Repaired by the boot, which reads them |
| Replica applier and drain, then the ack | Repaired by redelivery: applying is idempotent by sequence number |
| `System`: `restoreBegin`, a cron tick, then arm | Repaired by the caller's error (nothing was scheduled) or the next tick |
| Catalog bucket: its watch and `agg_due`, then the D1 write | Repaired by the bucket's boot; the retry time is set before the write |
| `revokeSockets`: the row, then closing the sockets | Repaired by the reset, which closes them; the boot reads `_ember_revoked` |
| Actions: the R2 PUT, then `fileRegister` | Repaired by the orphan sweep |
| Module and instance state: `verifiedInIsolate` | Safe by order: set after a `sync()` |
| Instance state: version, ring, caches; publishing to subscribers | Repaired by the reset: the instance and its sockets are gone, and clients resume by version |
| Bookmarks `hourly`, `migrate`, `pre-restore`, after what they mark | Accepted: best effort, the next one is an hour away at most |
| Catalog row in D1 after a migration | Accepted: stale until the next hourly tick with writes |
| Metric points; the local index of `ember dev` | Accepted: lost points, development only |
| Auth outbox `onUserChange`: the row, then its alarm; `appSyncAudit`: its rows, then their alarm; a new lineage: its announcement, then its alarm | **One transaction** each (slice 5): the boot arms only for journal rows |
| Catalog root: what it owes (`id_owed`, `sentinels_owed`, `rebuild_owed`), then its alarm | **One transaction** (slice 5), in `adopt`, a bucket's first contact, a recorded loss, `ack` and every decision that leaves a debt: the root's boot arms nothing |
| Auth shard: a reservation or a queued message, then its alarm | Repaired by the boot, which arms at once |

## 3. Coverage

| Turn | Guarded by |
|---|---|
| Mutations (group commit), admin edits, scheduled mutations, due batches, Auth inbox and commands, file GC, maintenance, index outbox, action dispatch, replica appliers, replicated log and publisher, imports, migrations, backfill, storage upgrades | the driver, `DoSqlDriver.transaction` (slice 1) |
| The runtime-table upgrade | the same helper, called directly (slice 1) |
| Shard catalog (`directory.ts`), Auth outbox, `replication.ts`, System, Auth DO, KT witness: their own `storage.transactionSync` | `guarded(storage)` of `@freecorps/ember-server/turn-guard` (slice 5) |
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
A savepoint that ends well hands both to its parent: one that kept them as its own let a later sibling's rollback mark an open guard
as closed, and the commit was refused. That is also the true bound of the cost: one row and one statement more per savepoint that
rolled back with the opening in it. A mutation that writes first and then calls 3 failing ones pays none; one that calls them before
its first write pays 3.
The tables are created on first use, without a new `rt_schema`, which would lock older runtimes out. Committed data never has an
open guard, so rollbacks of the deploy and restores need nothing.

**On the commit path (slice 2), 1 row.** The same column on `_ember_changes`: the commit marks the slot its version will take, and
its change record, which is written there anyway, clears the mark.

- The mark is an upsert, since an `UPDATE` of a slot that does not exist opens nothing. A new slot gets `version = 0`, or a
  transaction without changes would raise `MAX(version)`.
- The column is added by the first commit, inside its transaction, with no new `rt_schema`. Older runtimes name the columns they
  write, so they leave it NULL.
- Without changes there is no change record, so the driver clears the mark itself, at 2 rows: a transaction with only jobs, for one.
- Every write goes before the change record: dedup spills, job inserts and cancellations, `succeedJob`, `inboxApplied`,
  `next_maint`, the due operator's updates, and the commit's alarm. A write after the record opens the guard again, which is safe but
  costs 2 rows; `inspect().stats.guardReopened` counts it, and in the runtime's own suite it throws.
- **No guard** for a transaction that is a single write, since a kill does not split a statement. The commit declares it
  (`loneWrite`) when all it has is one outcome to keep, after its arm, which may write. This keeps a failed mutation at 1 row. A
  second write after the declaration opens the guard late, at 2 rows, and is counted and thrown like the one above. That is safe: a
  cut before it leaves the first write whole, which is what the declaration accepts, and a cut after it is refused. A missed case
  costs 2 rows in production, never a failed mutation.
- The boot reads the change log's newest version and an open mark in one query, so it reads no more than in slice 1.
- Marking rewrites the slot's old row. With 256 KB in it the turn took the same time as with the guard's own row (0.08 ms), with
  1 MB 0.33 ms against 0.27.

Trials: the full runtime suite passed with the guard row but for 6 tests that assert row or statement counts. Creating, copying,
dropping and renaming tables, FTS5, cascades and nested rollbacks work under an open guard.

**The other objects (slice 5)** have no `DoSqlDriver`. `guarded(ctx.storage, who)` gives them `sql` and `transaction` over the same two
tables, by the same rules: opened before the first write, closed as the last statement, a savepoint's opening gone with its rollback.
2 rows per transaction that issues a write statement, also one that changes nothing (`INSERT OR IGNORE`, a `DELETE` that finds no
row). None for one that only reads, or for a write outside a transaction. What runs on a schedule:

| Turn | How often | Rows more |
|---|---|---|
| System's cron tick | each minute with a cron due | 2; none in a minute with nothing due, which is one write |
| Auth shard's alarm: the retention | when something is past its time | 2; none when there is nothing to prune, which is asked first |
| Auth shard's alarm: the daily audit's mark | once a day | none, one write |
| Catalog bucket: its watch | each minute while one runs | none: each generation's row stands alone, so it has no transaction |
| Catalog bucket: the aggregates' snapshot | after a change, once per delay | 2 |
| Auth object with Worker refresh: the feed's prune | each minute with calls, when a page is past its time | 2; none otherwise |
| Outbox and replication: what was delivered, parked or recovered | each batch with rows | 2 |

A registration that repeats one, and a bucket's pairs told to the root again, read first and write nothing. It creates its tables when the opening finds them missing and does not remember it, because Better
Auth's own transaction can roll them back; the Auth object also creates them when it starts, so a hook runs no DDL.

**The Auth object, the catalog and System do not stop when they find a stored guard.** §5 stops a shard because its operator has two
ways out. Here there is none: `ember restore` reaches app shards only, and a stopped Auth object, catalog or System locks out everybody.
What they hold is mostly rebuilt or asked for again by their own repair paths (above).

**What they found stays recorded.** The next guarded transaction would close the stored guard, so the start turns it into a row of
`_ember_guard` whose `one` is the time it was found (one statement: a kill cannot split it). No transaction touches that row. Every start
logs it again, and no command removes it: it goes when the object's storage does. A start that cannot record it logs that and goes on.
It is reported as `savedHalfway: { first, last, times }` where a status was already asked:

| Object | Where |
|---|---|
| Auth object, each Auth shard (also one that serves nothing) | `GET auth/status`; `ember keys status`, `ember auth shards status` |
| Catalog root | `GET shards/migration`; `ember shards directory status` |
| Catalog bucket | `GET shards/buckets` (no command prints it) |
| System | the log only: its one read is the list of crons, with no place for a field about the object |

**The Key Transparency witness fails closed.** It exists to vouch for what it saw, and half a commit (the log's size without its
entities) could make it cosign what it should refuse. It locks nobody out of the app; it only withholds a signature. So
`sqlWitnessStorage` throws `KtWitnessStorageRefused { half-saved }` at every start, and records nothing, so the evidence stays. The way
out needs no command: the operator restores that storage or starts another witness (`packages/e2ee/README.md`, "A witness saved halfway").

**What can switch it off.** `PRAGMA foreign_keys = OFF`, and `PRAGMA defer_foreign_keys = OFF`, which clears an open violation: a
cut transaction then commits (checked on Miniflare). No package uses either today. The boot refuses to serve if `foreign_keys`
reads 0, and a lint like `lint:singletons` rejects both pragmas, any raw `transactionSync` outside the helpers, and a write on
a storage's own `sql`. Its list holds only the helpers' own calls and the witness's, whose caller brings its own SQLite. It reads names
and written types, file by file: `storage`, anything typed `DurableObjectStorage`, their aliases, and `sql` taken out of them. It does
not follow a storage returned by a function, typed by an alias or an interface of another name, or `any`.

**What the developer sees.** Nothing of the mutation is saved and the shard restarts. HTTP and RPC callers get an error. A WebSocket
client gets none: it reconnects and sends the mutation again, so one that always exceeds the limit fails again each time. The
platform's text blames "constraints" and the logs show `exception`. The runtime's own text must not promise a cause, since a
deferred key in an app's private SQL tables ends the same way: "the shard was reset before a transaction finished, possibly by its
memory limit; nothing of it was saved". A mutation's text adds that it may have run if it had finished before: the reset fails every
pending call, also one whose commit was durable and whose reply the platform still held.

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
- **Accept the data** (`ember shards accept`, `packages/runtime/src/accept.ts`). One transaction, a restart, then a trial start.
  Documents, jobs and files stay as they are. The transaction:
  - finishes what the cut left between two names: a table (or `_jobs`) that was being replaced takes its copy when only the copy is
    there, and a copy whose table still exists is dropped;
  - makes every group of runtime tables whole. Such a group is created together when first used, and the code looks for one of them
    and takes the rest for granted (Auth inbox, Auth commands, due rows, broadcast log, published snapshots, outcomes);
  - stages every aggregate, search and external index of the schema the shard stores (not the deployed one, which it may not have
    migrated to), and has the next boot check each table's indexes against the schema: a migration may be what was cut;
  - stages a plain (`db`) index too when documents may be missing from it. A migration adds the index's key column empty and
    records the backfill later, so a cut between the two leaves an index that looks right and finds nothing. A key is NULL only until
    it is filled, so one NULL is enough to stage it, and the index itself finds the first one with a single seek. In a sparse index
    NULL also means "not in the index", and only a scan of the table would find it: a sparse index is always staged. An index that the
    migration filled itself (`smallIndexes`) has no NULL, and after a rollback it would have the name that the previous schema wants and
    the keys of other fields (#1029): it stays staged until the new manifest is written, so whichever version runs next fills it again.
    (Comparing a stored key with its document's would read every row of a good index: one row may have the same key by chance);
  - counts the file references again. They are statements of their own, and one too low has the GC delete a file a document names;
  - forgets how far the shard's copies of other shards' tables had got, and asks each source for a fresh one. A source that had given
    up on the stopped shard sends nothing until it is asked. In `global:main` it has every shard load the replicated tables again;
  - asks every Auth object again for every user it sent here, their profile rows and their sessions (#235): the inboxes, and what they
    applied, may be cut too;
  - sets a new epoch, so that no client resumes;
  - records who accepted and when, with the bookmark of the stopped shard, and closes the guard last.

  The stored mark already violates the key, so the guard cannot protect this transaction as it does others: a kill inside it may keep
  a part. That part is only ever derived data, the mark is still there, and accepting again ends the same (swept at every write).

**The first start after an acceptance is a trial.** The checks above cover what is known. The review of the first version found
half-made tables they missed: the marks were closed, every boot threw, and the restore was lost with them. So the acceptance leaves
`accept_trial` in the shard, and the boot changes it to `running`, durably, before it migrates. It is removed only when the boot has
finished and has read what every alarm and status call reads. A boot that throws, whose migration fails (`MigrationFailed`), or that
is killed leaves the key, and the next one stops the shard as before, with the reason: `status`, `bookmarks`, a restore and another
acceptance all answer. `MigrationRefused` is no failure of the data: it leaves the shard as it does any other, for a deploy to fix.
That start has proved nothing, so the key goes back to `due`, and the start of the deploy that fixes it is the trial. The mark of a
failed trial survives a rollback to a runtime that does not know it, and stops the shard again at the next roll-forward; accepting
again fixes that and loses nothing.

**What an acceptance promises:**

- the shard starts and takes work, or it is stopped again with both ways out;
- every document in it is found by its id, in lists, indexes and searches, and is counted once in each aggregate;
- no file that a document names is deleted, also when the document is in a table the schema no longer has. Those tables have no
  field types to go by, so any string in them equal to a file's id counts: a file may be kept that nothing uses;
- a copy of another shard's table is not reported complete until its source has filled it again;
- pending jobs are kept.

**What it does not:**

- the writes the cut lost are lost, and nobody can say which mutation they were of. A rule of the app that spans several documents
  (a total and its lines) may be broken;
- a client that was never told its mutation had run sends it again, over what was half saved. A job whose end was not saved runs
  again;
- it is refused, with nothing changed, when a table was dropped and no copy has its rows (a table of copies is made again instead).
  A migration drops one so only when it is empty (an incompatible type change), but nothing left in the shard proves that, so the
  refusal stands and says that the table may have been empty. It is also refused when file references have to be counted over more
  than 1,000,000 documents and files, more than one transaction can take. Very large documents can still reach the CPU limit below
  that. The shard then stays stopped and unchanged, and only a restore is left.

Automatic repair was rejected. Restoring to a bookmark taken before each turn works (45 of 45 exact, 0.7 s), but needs an `await`
before every write turn and 2 rows to keep the bookmark. An undo record repeats what the transaction already is. Bumping the version
and serving on hides wrong data.

## 6. Prevention

Per mutation today: 16 MiB of documents read and 16 written (ceiling 64 each), 16,384 documents and 65,536 rows read, 8,192 rows
written, 2 MiB per document. A group had no limit of its own: up to 500 mutations, or 50 scheduled ones, shared a transaction. Two
changes:

- **A group closes once its mutations have used 8 MiB together,** in group commits and job groups: the documents they read and wrote,
  and the arguments of the jobs they scheduled. The rest run in the next one, in order; no mutation fails because of it. The mutation
  that passes the limit still runs, so a group is at most 8 MiB and one mutation. A group of due jobs also stops at 8 MiB of its own
  arguments, and the arguments of the others are not loaded. **Not counted:** the values the mutations return, whose size nobody
  knows until the commit encodes them.
- **Each group runs in a turn of its own.** They all ran in one, so a kill in the last one took the others back too. This holds for
  `drain()` and for the due mutations of an alarm. A due batch keeps its turn: its marker counts on it (due-indexes.md §4). One exception: when the replicated tables' cap refuses
  a group, its mutations commit one by one in one turn, as before.

**What waits between two groups can lose its identity.** The identity is checked when a mutation is queued, so `revokeSockets` also
takes that identity's mutations out of the queue and refuses them: none of them commits once it has returned. One that had run
before, and was sent again because its answer was lost, gets its own outcome, or the client would undo it and save it twice. Sign-out over the socket
(`auth` with another token or none) and a token that expires do not: a mutation runs as whoever sent it, if they were good when it
arrived, and a `sensitive` one if its session was. That was so before too, for a wait of one turn or `windowMs`; now it holds for as
long as the backlog takes.

**Why 8 and not 32 MiB,** as first proposed. A group holds its documents, decoded, and its change record until it commits. Measured per counted byte
on Node's V8 (`scripts/bench-group-memory.ts`; not on Cloudflare):

| Documents | Inserted | Patched | Read and returned | Read only |
|---|---|---|---|---|
| Text, 4 KB to 1 MiB | 2.0 to 2.2 | 1.5 to 1.6 | 0.7 to 1.1 | 0.1 or less |
| Lists of numbers or small objects | 2.5 to 3.8 | 1.9 to 2.2 | 1.5 to 1.8 | 0 |
| 150 B each | 6.7 | 3.6 | 2.1 | 0.1 |

At 32 MiB a group of writes would hold 64 to 120 MB, the whole isolate, before the mutation that passes the limit. At 8 MiB it holds 16 to 30 MB,
or 54 with the smallest documents. What a smaller group costs is one more commit per 8 MiB.

**A backlog,** before and after, on Miniflare on a laptop (medians of 9, two runs each). Each group now has a commit of its own, about 2 to 3 ms here, and its
callers no longer wait for the groups after it:

| Queued at once | All answered | First answered | Groups | Rows written |
|---|---|---|---|---|
| 60 mutations that write 1 MiB each | 995 to 1,075 → 565 to 706 ms | 652 to 734 → 47 to 66 ms | 1 → 8 | 62 → 79 |
| 3,000 small ones, 100 in a group | 45 to 62 → 97 to 146 ms | 42 to 61 → 5 to 9 ms | 30 → 30 | the same |
| 1 small one | 8 to 9 → 8 to 9 ms | the same | 1 → 1 | the same |

The shipped group holds 500, so 3,000 small ones make 6 groups.

The 64 + 64 MiB ceilings are the whole 128 MB isolate, and a decoded document takes more than its counted bytes. Measure that before
changing them. No limit bounds what a handler allocates itself, so limits do not replace the guard.

## 7. The guarantee, for the public docs

In `docs/migrate-from-convex.md`, since #505:

"A mutation is atomic: all of its writes are saved, or none, whether it returns, throws, or is stopped by the CPU or
memory limit. When it is stopped, the shard restarts. An HTTP call returns an error. A WebSocket client reconnects and sends the
mutation again, so a mutation that always exceeds a limit keeps failing. A scheduled one is tried again up to `maxAttempts` times, then
fails with `JobKilled`, and the shard's other jobs go on. If Ember ever finds a transaction that was saved halfway, the shard refuses work
with `PartialWrite` until an operator restores it or accepts the data."

## 8. Tests

Miniflare has no memory limit, but it has the commit rule. **The hook**, in a test build, stops a transaction at its *k*-th write:

1. It returns from the transaction as if it had succeeded, and freezes the driver, so that no later transaction closes the guard.
2. It awaits `sync()`, which commits what is there. Aborting at once would roll back even without a guard.
3. It aborts the object, if the refused commit has not already reset it.

For every write turn of §3 and every *k*, the whole database must then equal one of two states: the last point at which the turn
yielded to the platform before the cut, or the turn's end. That point is any `await` that leaves JavaScript, not only `sync()`: the
platform commits there (checked: a write before `scheduler.wait(1)` stays, one before `await Promise.resolve()` does not). **The same
test must fail with the guard off,** and with each pair of §2 split again.

**What an acceptance promises (§5) is swept the same way,** with the mark stored: the hook switches the foreign key's check off at the
cut, so the shard really boots stopped. Two sweeps, and a turn, a kind of migration or a group of tables added later belongs in them:

- **On a real shard** (`packages/runtime/test/accept-sweep.ts`), every turn above, cut at every *k*, is accepted. Then the documents are
  the ones the cut left, §5's list holds, the shard takes new work, and the stopped turn runs again. The turns include a backfill step,
  the first and a later delivery of copies, a pull of the replicated tables and its switch to another snapshot, a restore's end and a
  registration in `global:main`. The boots are a new shard's first, a new version's bookmark, an upgrade of the runtime's tables, and
  six deploys. Those six are swept twice more: rolled back before the acceptance and then deployed again, and with the start after the
  acceptance stopped as well, at each of its writes, from every state an acceptance leaves.
- **On the storage alone** (`packages/server/test/rebuild.test.ts`), twelve migrations: indexes, a column and a table added; a search
  index and an aggregate changed; indexes that keep their name and get other fields, one of them sparse; unused fields removed with
  their indexes; an empty table made again for another type; a shard's first migration; both storage conversions, alone and with a new
  schema; the first format 3 table; a table leaving the schema; copies made again; an import that makes a table one for its documents,
  of each kind of table that it finds.
  Each is cut at every *k*, and the migration that repairs is cut at every *k* again, going forward or back; each state that leaves
  must work under both versions. The two that leave a classic table's creation order to fill are also swept with a deploy that takes
  the table away before it is full, and one that brings it back.

Not swept: a change of a union table's variants and the `.e2ee()` toggle, which add no kind of statement; the publisher's side of the
pull layout in `global:main`, whose half-made tables have a test of their own (`replicated-publish-shard.test.ts`); and the fetch from
R2 before a pull, which writes nothing.

**The other objects are swept on their real storage** (`packages/runtime/test/cut-objects.ts`), which the hook takes over from outside:
the catalog's bucket and root, System's tick, the profile outbox and the replication (`turn-guard-objects.test.ts`), and the Auth object's
boots, keys, directory and commands (`packages/auth/test/cut`). They are cut before each alarm they set too, not only before SQL. After
every cut, whatever the catalog root or the outbox owes has its alarm. Each turn also lists what it saves one after the other, by the
tables each step changes: a cut between two steps may leave the state between them, so a transaction split in two would otherwise pass.

Also: a stored open guard stops the shard at boot, cached or not, and is still there after requests, an alarm and a socket; both ways
out; the counters of §1; no reopened guard on the commit path.

## 9. Slices

1. **The guard, safe to ship alone.** The helper and the driver at 2 + 2, every pair of §2, the boot check with the read-only stop
   and the restore route, `verifiedInIsolate`, the past alarm below, the error text, the hook with its tests, the lint. It closes
   the hole for app data in shards.
2. **The cost.** 1 row on the commit path, the order enforced, the single-statement rule, the tables of §1. Released together with
   slice 1.
3. **Cloudflare.** Real memory kills in an Ember mutation, a nested one, a scheduled job, a due batch (R21's failed case) and an
   import. The change-record form was never killed in an alarm or nested in R23, so both are here. Then the public text.
   **Run as R24 and R25.** R24 did not pass its own rules in four cases, by faults of its driver, and left three things open: an import with documents, a job that
   is always killed, and the admin routes' 500, fixed since. R25 measured all three, and passed. R25 also found the cached boot of §2,
   fixed since. **Open:** the one CPU state of R24 that nobody could explain, and the public text, which waited for #505 (§11).
4. **Accept the data** (§5), with the trial start and the sweep of §8, and the CLI for both ways out: `ember restore`, which already
   reached a stopped shard, and `ember shards accept`.
5. **The objects with their own `transactionSync`,** and the two pairs of §2 that were left; the lint's list holds the helpers alone.
6. **The group limit** and the yield.

**A separate problem: a job that is always killed (#505).** The kill left no attempt counted, so the job stayed first in line, and
the platform dropped the alarm after 6 retries (R20). The boot did not arm it again for ordinary jobs, so the shard's jobs waited until
something else did. The guard did not fix it; §11 does.

**The guard can add to it: a spent alarm that looks set.** On Miniflare, when each try of an alarm ended in a refused commit and its
handler had returned without awaiting `sync()`, `getAlarm()` still gave the first, past time after the last retry (4 of 4), and
nothing fired. With an awaited `sync()` it gave null (3 of 3), as R20 found for a CPU kill on Cloudflare. `armEarlier`, and the hold
in `armAlarm`, would trust that time and not arm. Slice 1 makes them treat a time more than 5 minutes past as no alarm: the 6
retries end within 3 minutes of the first try. In the 3 runs that set a new alarm then, it had not fired after 1.5 s either, so
slice 3 checks both on Cloudflare, and that `setAlarm` is rolled back with a killed turn (§2).

**On Cloudflare the spent alarm did not show (R24, without Ember):** after the 7th and last try, 151 to 157 s after the first, `getAlarm()` gave
`null` in 3 of 3, and an alarm set then fired after 0.33 s. So the case there is a boot that finds no alarm (§2). The 5-minute rule stays as a
precaution. Ember's shard then arms and runs the job (R25, 6 of 6: the last try after 156 to 168 s, `null` each time).

If Cloudflare changes the behaviour, the guard is removed in one file. The transactions of §2 stay.

## 10. Unknown

- The cause, and whether it differs by region, date or compatibility date. Slice 3's run is worth repeating when workerd issue
  9102 moves.
- What a CPU kill of one due batch left in R24: its state was not saved. 60 more in R25 did not show it again.
- How much memory a decoded document takes against its counted bytes.
- Whether a kill can fall inside the commit itself. No repeat of R22 or R23 showed it, and neither aimed at it.

## 11. A job that is always killed (#505): decided

**In short.** Nothing is written while nothing went wrong. The first sign of a kill makes the shard write a marker before it runs jobs. A kill
under a marker for several jobs charges nobody, and those jobs then run one at a time. A kill under a marker for one job counts one attempt.
After `maxAttempts` the job fails with `JobKilled`. Code: `packages/runtime/src/killed-jobs.ts`, and `jobTurn` in `shard.ts`.

### 11.1 How a kill is noticed

Two choices were compared. **(a) A marker before every group of jobs** costs a `sync()` per group for every healthy job: 15 ms measured from a
request, 78 ms with an alarm in the same flush (R20). **(b) A marker only after a sign**, chosen. The signs:

| Sign | What it needs from the platform | Known from |
|---|---|---|
| A marker, or a job on the list of suspects | Rows that were synced before the kill survive it | R20, CPU and memory |
| `alarmInfo.retryCount > 0` | The platform retries a kill that left no alarm | R20 (CPU), R25 (memory) |
| The first due job is more than 5 s late | Nothing | The job's own row |
| The job's last attempt was a kill, or a job of this turn ran after a sign | Nothing | The job's own row; the turn itself |

One predicate decides (`careful` in `alarm`), for mutation and action jobs.

**The third sign is why no kill escapes for ever.** A kill leaves the job's row as it was: `pending`, with the same `run_at`. So the job only gets
later, and past 5 s every turn that reaches it writes the marker first. The other signs only make it sooner. They are not enough alone: a commit
between two tries, or an action job in the same turn, sets the alarm again, and the next try then arrives with `retryCount` 0. "Late" counts
from `run_at` or from the last write of the row, whichever is later: `runAt` may name a time long past.

**The marker** is one row in `_ember_rt_meta` (`jobs_inflight`: the jobs a turn is about to run, and the suspects), then `await sync()`, before each
group. The transaction that commits the group removes it. **Once one job of a turn ran under a marker, every later one gets its own trace
too:** a kill in unmarked work would undo the outcome and leave the marker, and the finished job would be charged. For the same reason one
more `sync()` follows the last group, and one the last suspect, before the turn's other tasks. After each `sync()` the jobs are read again,
since a request may have cancelled one. No alarm is written: R20's `cpu-none`
synced a row, set no alarm, was killed, and was retried 6 times.

### 11.2 Finding the guilty job

1. **The turn that finds a marker runs no mutation job.** It records the kill and makes that durable, does the rest of its work, sets the alarm
   and ends. So jobs never cause more than two kills in a row (one without a marker, one with), far from the 7 that make the platform
   drop the alarm. One more, still without a marker, when an action that ran in the shard ended earlier in the first of these turns: the alarm set before
   it ran is durable by then and stands in for the platform's retry, so the next turn sees no sign. It is one however many actions ended, and
   the platform's count starts again with that alarm. An alarm turn whose own boot migrates arms at once too (§2), at the same price, once: 8 starts of
   a killer in a group instead of 7, and still 8 when an action ended as well. A request that sets the alarm anew right after a kill hides
   the sign as well, each time, until the job is 5 s late.
2. **The marker named several jobs:** nobody is charged. Those still pending become suspects.
3. **Suspects run alone,** each with its own marker. Halving is not used: it needs up to 6 more kills, each of which restarts the shard, while
   50 markers cost 50 short waits, once.
4. **The marker named one job:** `attempts + 1`, the usual backoff, or `failed` at the maximum. The job stays a suspect.
5. A suspect leaves the list when it commits, throws or fails for good. A turn that reads the list first drops what is no longer pending:
   cancelled, collected, or run by an older runtime. SQLite gives the row number of a deleted last row to the next job, which would
   otherwise be skipped for ever as that suspect.

**Whose limit was it?** The CPU limit is counted over the whole alarm turn, and memory adds up over it. A suspect that runs last pays for all
that ran before it: 50 innocent jobs of 1 s each kill a 30 s turn, and so would 30 of them run one after the other. So:

- **A suspect that no kill was charged to** runs at the end of a normal turn, one after another, and none starts once the turn has taken 5 s.
  A kill there is charged, and never fails the job for good.
- **A suspect that was charged before** runs in a turn of its own. Only the check for new copies of replicated tables comes before it, as before
  any job. Only a kill in such a turn may be a job's last.
- **The turns alternate:** between two turns of one suspect there is always a normal one, with up to 500 other jobs and every other task.
  With the turns that only record a kill, that is at least one normal turn in four, however many jobs kill. The turns of one suspect also
  take the uncharged ones that found no room, in the order they were due.

**Documented:** the [CPU limit](https://developers.cloudflare.com/durable-objects/platform/limits/#can-i-increase-durable-objects-cpu-limit)
is 30 s "per Durable Objects invocation (HTTP request, WebSocket message, or Alarm)", configurable. **Assumed:** that an alarm turn starts with
all of it. The same page says a request or a WebSocket message resets what is left, and does not name an alarm there. R26 did not show it (11.7).
For memory nothing is documented about when a turn's garbage is freed; a killed isolate starts empty.

**The first kill charged to a job never fails it for good,** as for due rows. A deploy or an eviction just after the `sync()` looks the
same, and with `maxAttempts: 1` it would fail a job that never ran. So a job can start once more than `maxAttempts` says, only after a kill.
The job's own `last_error` tells whether its last attempt was a kill; an ordinary error in between starts over.

**Kills for one bad job:** 1 without a marker, 1 for its group, then `maxAttempts`. That is 7 at the default of 5, or 6 if the job was alone. With the
platform's 6 s before each retry it takes about 1 minute, plus the time each try runs. Each further bad job in the group adds `maxAttempts` kills.

**An innocent job** of the group was rolled back with it, so it left nothing. It then runs alone, once, with its attempts unchanged.

**Action jobs that run in the shard** had the same fault: a row still `running` after 5 minutes was given back uncounted, for ever. Giving it
back now counts an attempt, unless this same instance is still running it. The first loss is never the last here either.

- **That row is a durable marker only after the action's first I/O,** which waits for it. An action that kills before that takes the row and
  the alarm with it. So after a sign (11.1) the turn makes both durable with `sync()` before the action runs, and reads the row again. A healthy
  shard waits for nothing, at the price of one more kill: 1 without a trace, then `maxAttempts`.
- **Each counted kill leaves an alarm of its own** (R20: an alarm that was synced survives the kill), so the platform's tries do not run out.
  Several such actions due together kill the shard one after the other, twice each at most, before the rest of the turn's work gets its turn.
- **An action that ended is committed before anything else runs** (one turn of the event loop, no write and no `sync()`). Undone by a later kill,
  its `running` row would come back and be charged.

### 11.3 The rest of the turn

Suspects go last in a normal turn, so other jobs, due indexes, maintenance and file GC run first, and the suspect's `sync()` makes their work
durable before it starts. If a retry finds suspects and no marker, something else killed the last turn, and one suspect goes first that time: a
task that always dies must not hold them back.

**A part that throws** is no kill: it is logged and waits, and the others go on (#927, `packages/runtime/src/alarm-parts.ts`). Only what needs it is left
out with it: no job, session event or suspect runs while a kill cannot be put on record, and no suspect after a job that failed outside its own handling,
whose marker the next turn has to find.

**The boot of the next turn** must leave the platform's retry alone, or neither the pace of the kills nor the signs of 11.1 hold (§2).

**Due rows** had the fault of 11.1 too: a task that died right after a due batch brought its marker back, and the rows were charged. The due turn
now ends with one turn of the event loop, so its batches are committed first.

### 11.4 After the platform dropped the alarm

Jobs can no longer cause it (11.2, point 1). A boot that finds no alarm looks for work at the first request (#522), and a job more than 5 s late
is then marked at once. The boot still does not arm over a past alarm, which would restart the platform's retries. **Left open:** seven kills in a row by one of Ember's own tasks (maintenance, file GC, the outbox) drop the alarm, and that shard waits for a request.

**An alarm set again to the moment that was firing came up to 60 s late (R26, fixed by #561).** A suspect that was charged is due again at T. The turn at T is a normal
one (the turns alternate), leaves it due, and passed its `run_at`, T, to `setAlarm`. If the turn's clock still said T, that was the time that was running, and the next
turn came 26 to 60 s later, in 19 of 19 cases. Until then the shard's other scheduled work waited too, since the next arm found the same T and wrote nothing. No work was lost.
Now no alarm is set earlier than 1 ms from now (§2).

### 11.5 What the app sees

- **The job:** state `failed`, `JobKilled: the shard stopped while this job was running (its CPU or memory limit, or a restart)`. The platform does not say which.
- **`ctx.scheduler`:** the same `maxAttempts` and backoff as an error. `ctx.scheduler.get` shows it, and leased due rows are released.
- **A cron:** each run is a job of its own. The failed one does not stop the next.
- **A component** names one internal mutation (`jobFailed`, #549), which the transaction that fails one of its jobs schedules. The workpool
  settles the item, and a workflow gets a failed step or ends as `failed`. `onComplete` then runs in a job of its own: if it is what
  kills, only that job fails.

### 11.6 Cost

| Turn | Rows written | Wait |
|---|---|---|
| Healthy | 0 more | 0; the first alarm turn of an instance reads 1 row more |
| After a sign, per group of up to 50 | 2 | 1 `sync()`, about 23 ms in an alarm (R26; 15 ms from a request), and one more at the end |
| A suspect, per try | 2 | the same |
| After a sign, an action that runs in the shard | 0 more | 1 `sync()` |

A backlog more than 5 s late pays the second line: at most 10 groups a turn, so about 20 rows and 0.2 s per 500 jobs. No change of `RUNTIME_SCHEMA`: an older runtime ignores the row.

**What it cannot tell apart:** a request that kills the shard during the marker's `sync()` looks like the job, and so does another object of the same isolate, which every kill ends too. The rule on the first kill covers one such case per job.

**The auth inboxes' subscribers** (profile sync's `users.sync`, session events; #235) run under markers of the same kind since then: `SubscriberKills` in `killed-jobs.ts`, auth-commands.md §9.3. A turn that finds either kind of marker runs neither jobs nor subscribers, so 11.2's bound of two failed turns in a row holds for both together, with
11.2's exceptions when jobs kill the shard. An entry that was due before the instance started is a sign for the inboxes, so theirs has none,
unless the clock was behind at the start and passed the due time before the turn.

### 11.7 Tests, and one run on Cloudflare

`packages/runtime/test/killed-jobs.test.ts` kills the isolate for real, on the platform's own alarms: a job that always kills, alone, first and last
of 60, two in one group, 8 in a row; next to a due row that always kills; an alarm set again between tries; 50 jobs that only together pass the limit;
`maxAttempts: 1`; a late backlog with no kill; a task that dies in the same turn; a cron. An action that kills before its first I/O, also after its
queue lease ran out; next to a late job, and after an action that ended. A suspect that is gone, its row number taken by a new job. Due rows before
a task that dies. A shard asleep or awake, next to a due row far away, one due now, and a backfill: what is behind the killer waits for nothing, with at most 4 kills. One action or four that ended before the first kill: one start more. The sweep of §8 has seven more turns: a group under its marker, the record of a kill (several jobs, and one job's last), a
suspect in its own turn, a suspect that is gone, a lost action job, an action after a sign.

**R26 ran once, on 2026-12-23, after the review and before the merge: 6 rules passed, none failed, 3 not shown.** Results in [`killed-jobs-r26.md`](../spikes/remote/killed-jobs-r26.md).

- **CPU kills:** 78 heard, each ended as `exceededCpu`. All 13 killers failed with `JobKilled` after 5 counted attempts, and the action after 2, none started more often than allowed, and no neighbour was charged or run twice.
- **Memory shards:** 28 killed turns, all ended as `exception`. The killers failed and their neighbours ran as in the CPU shards. But the rule asked for `exceededMemory`, and the driver kept no message, so the run does not show that
  the memory limit is what ended them. R24 had already found that a guarded memory kill mostly ends as `exception`: a fault of the rule, not judged again.
- **Retries:** the shard with 8 killers had 42 kills and never lost its alarm, so a retry that sets an alarm and ends well gets a new set of retries. At most 2 killed turns came in a row.
- **One turn of the event loop commits what ran before it:** in the one case there is, the action that ended before the killer started once.
- **What a boot reads from `getAlarm()`:** the overdue alarm in 127 of 127 boots of an alarm turn, never null. So the fault of a null at the boot (§2) was not seen on Cloudflare. It needs a null, as `ctx.abort()` gives in workerd.
- **After an action that ended: 7 starts, not 8.** The next turn came 7 s after the killer was due, and a job that late is a sign by itself.
- **`sync()` in an alarm:** p50 23 ms, p95 24, max 27 (100 turns). 10,262 rows written, by Cloudflare's count about a minute after the end (it lags).
- **Found:** an alarm up to 60 s late (11.4), fixed since (#561). The fix has not run on Cloudflare.
- **Not shown:** the 50 jobs over the limit together ran in one turn with no kill, so neither that case nor that an alarm turn has a CPU limit of its own.

**The plan, as written before the run.** Not measured until then: that a *retry* which sets an alarm and ends well gets a new set of retries, the `sync()` in an
alarm, that an alarm turn has a CPU limit of its own, that one turn of the event loop commits what ran before it (11.2, 11.3: 60 of 60 on workerd locally, against
0 of 60 without it; on Cloudflare a reading of workerd's source until R26's one case), and the whole case. The plan and the rules are in [`killed-jobs-r26.md`](../spikes/remote/killed-jobs-r26.md). One Worker `ember-bench-505-*`, CPU limit 2 s, synthetic data, about 45 minutes, under 20,000 rows written (the run stops there), no new kind of paid resource.

- 4 shards with a CPU killer and 4 with a memory killer, each first in a group of 50, with 20 jobs behind the group and 5 due rows, half of them next to a row due a day later; 1 shard with 8 killers in one group; 1 with an action that kills before its first I/O, 20 jobs behind it; 1 with an action that ends, then a killer;
  1 shard with 50 jobs that are each well under the limit and together over it; 100 turns under a marker without a kill, timed.
- **Passes if** every killer ends `failed` with `JobKilled` after 5 counted attempts and at most 7 kills (the shard with 8: at most 42; the one after an action that ended: 8, see 11.2; the action: 2 attempts, 3 kills); every other job runs exactly
  once and none of the killers' neighbours is charged; the 50 all succeed and none fails; the due rows are delivered; the action that ended started once; no shard is left with work and no alarm. The `sync()` time is reported, with no limit.
