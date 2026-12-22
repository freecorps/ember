# R25: what R24 did not measure (#493 slice 3)

R24 ([`turn-guard-r24.md`](turn-guard-r24.md)) killed Ember's own transactions on Cloudflare. Its verdict stays as its driver gave it: 12 rules
passed, 7 failed, 1 not shown. This is an experiment of its own, for what R24 did not measure or could not judge:

1. `import` with documents. R24's were refused as invalid, so its transaction was one delete.
2. The due batch under CPU kills. One of R24's 5 repeats booted in a state that nobody could explain, and it was not saved.
3. A job that is killed on every try, and whether Ember arms its alarm again after the platform's last try.

It also has a new judge, checked against R24's saved databases. R24's eight misjudged repeats are not run again.

App hook: [`workers/turn-guard-2-hook.ts`](workers/turn-guard-2-hook.ts). Judge: [`scripts/turn-guard-judge.ts`](scripts/turn-guard-judge.ts).
Driver: [`scripts/turn-guard-2.ts`](scripts/turn-guard-2.ts) (`local | remote | destroy <run id>`). Evidence: `evidence/turn-guard-r25*`.

## Plan (written before the run)

**The builds.** `on` is this branch's runtime with no change. In `off`, the app turns the guard off when it loads, as in R24. `late`
and `early` are `on` again, on Workers of their own, because a kill ends every object of its isolate. All four carry the same hook.

**The kills** are R24's: `heap` and `buffer` in turn for memory, `cpu` for a loop past `limits.cpuMs` (2,000). A dry run of each case first records
the writes of its transaction, and must end whole: for `import`, with all its documents written and none refused. The cuts are
`first`, `mid`, `last` (before the last write) and `after` (the transaction has returned).

**What is saved.** Every table, the in-flight marker and the alarm, in full: when a repeat is armed, right before its kill, at the start of
every boot (before the boot writes), and at the end. R24 kept digests of most of these. Two tails listen to each Worker, and
the new instance also keeps what it found, for the driver to read, in case both tails lose a line.

**The judge** reads the rows and nothing else. It does not compare digests. A stored database is

- *absent*: nothing of the transaction is there;
- *whole*: all of it. For a due batch: every row delivered once, and the batches' notes add up to the rows delivered;
- *some*, for a due batch only: batches that are each whole, with rows still to deliver. After a crash the engine splits a batch in
  two ([due-indexes.md](../../design/due-indexes.md) §4.4), so 3 rows are delivered as 2 and 1;
- *half-written*: anything else. That includes a document that is not what its last change record says, a delivered row the marker
  still holds, and a guard stored open.

### The rules

**1. `import`.** 3 documents, 1 delete and the epoch, in one transaction. With the guard: 8 memory kills at each of the 4 cuts, and 5 CPU kills at `last`.
Without it: 3 at each of `first`, `mid` and `last`, and 2 by CPU. After each kill the same batch is sent again. *Pass:* with the
guard no boot finds a half-written state, no answer is `ok` for a batch that is not there, no batch killed inside its transaction is there, the
batch sent again is whole with every document written, and at least 75% of the repeats are counted. *Control:* without the guard at
least half of the memory repeats are half-written. If they are not, the rule is *not shown*.

**1b. Its caller.** Every memory kill inside the transaction, with the guard, is answered with 503, `Retry-After: 1`, the code `unavailable` and
exactly "the shard was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved: retry".
R24 found a 500 here, fixed since (aea4c39e).

**2. The due batch.** 60 CPU kills at `last`, with the guard. *Pass:* no boot finds a half-written state, the killed batch is never there, every
row is delivered exactly once in the end, and at least 90% are counted. A fault that shows in 1 of 20 repeats is missed by 60 with a
chance of 4.6%.

R24's `on/due/last/cpu/1` stays *unexplained*, unless a repeat here boots in the same kind of state (the three rows delivered once,
not the state at the kill nor one from before) and its saved states show why. A pass does not explain it.

**3. The job that is always killed.** Its shard kills it by memory until 200 s after its time. R24's probe got its last try at 151 to 157 s. Then nothing is
sent to the shard, and then one request. `late`: the request comes 330 s after the last try, longer than any wait R24 or R21
saw between two tries. `early`: 100 s after it. 3 shards each, one after the other. *Pass, for each of the two:* the job had not run
before the request, and runs exactly once within 60 s of it, in 3 of 3. If it had run before, the platform had not given up, and
that shard shows nothing; with fewer than 3 that do, the rule is *not shown*. Also recorded: the tries, their times and outcomes, and what
`getAlarm()` gives at the boot.

**Reported, without a rule: whether the isolate dies.** Every boot and every kill names its isolate. It matters for rule 3, as the first local
pass showed (below): Ember looks for work without an alarm only at a boot in an isolate that has not seen the shard before.

**Counted** means: the line logged right before the kill was read, the boot after it is a new instance that was read before anything was tried again, and
the invocation ended as `exceededMemory` (`exceededCpu` for a CPU kill), or as `exception` with the violated foreign key named in its message or
in the caller's answer. A failure is a failure whether its repeat is counted or not.

### Order, stopping rule, invalid repeats

The four Workers run at the same time; within each, one object at a time. One run.

**A half-written state, a guard stored open, `PartialWrite`, or a killed transaction that is there, with the guard, ends the run.** The states are kept, and it is
reported. It is not run again.

A repeat is invalid if it cannot be prepared, if its kill did not happen, or if it cannot be read within 30 s. It is recorded and not replaced. The
run is invalid if both tails of a Worker heard nothing, or if more than 10% of the repeats are invalid. A failed rule is a result, not
run again. The run stops after 60 minutes.

### Cost, limits, and cleanup inventory

108 repeats and 6 shards with the job. Under 25,000 rows written are expected; the ceiling is 100,000. All documents are synthetic.

| Resource | Name | Deleted by |
|---|---|---|
| 4 Workers with their Durable Object namespaces | `ember-bench-tg-<r>-{on,off,late,early}-run` | `ember destroy`, then by name |
| R2 buckets and queues, if a deploy creates any | `ember-bench-tg-<r>-*` | `ember destroy`, then by name |
| D1 database: this run's own registry | `ember-bench-tg-<r>-registry` | the driver, by id |

No dashboard, domain or analytics dataset, and no new paid resource type. As in R24, the driver refuses to start if any `ember-bench-tg-*`
resource exists, writes the list it reads from the account to the evidence before any load, deletes only names with its own random prefix, on
success, error or signal, and checks by listing Workers, namespaces, queues, buckets and databases.

### Checked before the run

- **The types.** The driver, the hook and the judge typecheck. The driver now stops if the generated app does not: that is what R24 ignored.
- **The judge, offline:** `bun docs/spikes/remote/scripts/turn-guard-judge.ts`. It gives R24's eight misjudged repeats the verdict that was read by hand, calls
  R24's saved states without the guard half-written, and calls 24 states with one planted fault each half-written.
- **Every rule can fail, locally.** `local` runs the same cases and rules on Miniflare, where the kill is a stand-in, and then gives each rule something that is
  wrong: `import` and its callers without the guard, a due batch without the guard, and a shard whose alarm is never set again. Each
  rule must refuse it. Results: `evidence/turn-guard-r25-local*`.

**The first full local pass failed rule 3** (`evidence/turn-guard-r25-local-1*`), and the other rules passed. After the 7th try there was no alarm,
the request did not set one, and the due job stayed pending. The cause: the stand-in resets the object and leaves the isolate, whose
memory says that the shard was verified (`verifiedInIsolate`, `shard.ts`). `bootApp` sets `unarmed` only when it was not. A kill that ends the
isolate also ends that memory, so the stand-in now clears it too. Nothing in the runtime was changed. **This is a gap of the runtime, though, where
an object is reset 7 times in a row and its isolate lives on:** a job that is due then waits for the shard's next commit. The design
leaves such a boot out to save its reads ([partial-writes.md](../../design/partial-writes.md) §2: "A cached boot reads nothing for it").
Whether Cloudflare's isolate lives on after a refused commit is what the report above is for.

**The second full local pass, committed with this plan:** 8 of 8 rules, no invalid repeat. All four planted faults were refused. With the isolate's
memory cleared, the shard armed at the request and ran its job once, 7 ms after it.
