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
leaves such a boot out to save its reads ([partial-writes.md](../../design/partial-writes.md) §2, which said then: "A cached boot reads nothing for it").
Whether Cloudflare's isolate lives on after a refused commit is what the report above is for.

**The second full local pass, committed with this plan:** 8 of 8 rules, no invalid repeat. All four planted faults were refused. With the isolate's
memory cleared, the shard armed at the request and ran its job once, 7 ms after it.

## Results

One run on 2026-12-22, 11:40-12:14 UTC, account `<ACCOUNT_ID>`, Workers `ember-bench-tg-108120-*`, harness and plan of 7a1b7041, the runtime of
4ea08503. **5 of 5 rules passed; none of the 108 repeats is invalid.** Evidence: [`evidence/turn-guard-r25.json`](evidence/turn-guard-r25.json),
[`-log.txt`](evidence/turn-guard-r25-log.txt), every saved state in `-states.json.gz`, and
[`-teardown.txt`](evidence/turn-guard-r25-teardown.txt).

| Rule | Result | |
|---|---|---|
| 1. `import` | **pass** | 24 of 24 memory kills inside the transaction left nothing of it, and 8 of 8 after it left all of it. 5 of 5 CPU kills left nothing. Sent again, all 37 batches were whole. 35 of 37 counted. Without the guard, 9 of 9 memory kills were half-written |
| 1b. Its caller | **pass** | 24 of 24 got the 503, `Retry-After: 1`, `unavailable` and the exact text |
| 2. The due batch, by CPU | **pass** | 60 of 60 left nothing of the batch, and every row was delivered once. 60 of 60 counted |
| 3. The job, asked after 330 s | **pass** | 3 of 3 ran once, 243 to 280 ms after the request |
| 3. The job, asked after 100 s | **pass** | 3 of 3 ran once, 198 to 247 ms after the request |

- **`import`.** Of the 24, 22 ended as `exception` with the violated key. For the other two both tails lost the lines, so they are not
  counted; their stored state is *absent* too. A kill after the transaction, a CPU kill, and a kill without the guard are all answered 503 "the shard could not be
  reached: retry", which does not say whether the batch is there. In the first case it is.
- **The due batch.** All 60 boots found the same picture: no row delivered, the in-flight marker, and the fallback alarm 2 s after the kill. The
  engine then delivered 2 rows and 1, as designed. **R24's `on/due/last/cpu/1` is still unexplained:** its state did not show again here, and nothing in this run says what caused it. 60 repeats would miss a fault of 1 in
  20 with a chance of 4.6%, and a rarer one more often.
- **The job.** The platform tried 7 times in 6 of 6, the last after 156 to 168 s, and then `getAlarm()` gave `null`. The first request made Ember set an
  alarm. This job no longer killed its shard by then. One that still does is tried 7 more times and is dropped again: no attempt is counted (#505).

### Found: an isolate can outlive a CPU kill

Each kill and boot named its isolate. After a memory kill it was a new one, wherever both lines were read (39 of 39 `import` repeats), and so it was after each of
the 42 tries of the jobs, of which 9 ended by the CPU limit. **After 8 of the 60 CPU kills of a due batch, the object booted in the same isolate.**

So the gap that the first local pass showed can be reached on Cloudflare. Ember looks for work without an alarm only at a boot in
an isolate that has not verified the shard. If the kill that ends the platform's last try leaves the isolate alive, and the next request boots there, no alarm is set, and a due job waits
for the shard's next commit. **No repeat here did that:** in all 6 shards the request reached a new isolate. The first local pass did, in its one shard.
A fix would let a cached boot without an alarm look too, for the reads of one arm. It is not made here. **Fixed after this run (#522):** such a boot looks
as well, for 2 rows read. This run does not cover the fix; its tests are local.

### The network

This laptop lost its connection twice. The first time, about 11:43:51, was during the deploy of `late`, before any load: one step tried
again, and **the deploy's own check of that Worker's directory setting was skipped**. The second, 12:14:20-12:14:51 (probed every 5 s from
11:44 on), was after the last repeat and the rules. No repeat was cut.

The skipped check could not have changed `late`'s results. It reads the live version's setting, compares it with the registry and prints a
warning; it repairs nothing (`verifyDirectory`, `packages/cli/src/deploy/directory.ts`). And the setting was right where the results come from: the
saved states of all 3 `late` shards hold the layout, the bucket count and the incarnation that the registry had issued (`dir_layout` in
`_ember_rt_meta`: buckets, 32, the incarnation in the deploy's log), each shard registered under them, and apart from times the directory keys of the 3 `early` shards,
whose check ran, differ in the incarnation only. The states do not show two things that the check compares too: the `born` mark and the Worker's
instance id. Neither has a part in rule 3.

### Cleanup

Created: 4 Workers with 8 Durable Object namespaces, and the registry database; no queue and no bucket. **The run's own teardown failed,** because the
second outage came while it asked for a token. `destroy 108120`, run right after, deleted everything by 12:16:53, and the listing of Workers,
namespaces, queues, buckets and databases shows no `ember-bench-tg-108120-*`. Cloudflare had counted 22,005 rows written when it was asked, 1 minute after the
last repeat; these figures lag.
