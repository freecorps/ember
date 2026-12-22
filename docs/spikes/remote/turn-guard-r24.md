# R24: Ember's transaction guard under real memory kills (#493 slice 3)

R22 ([`memory-kill-r22.md`](memory-kill-r22.md)) showed that a kill by the memory limit keeps the writes a transaction had made,
and R23 ([`partial-writes-r23.md`](partial-writes-r23.md)) that a deferred foreign key makes the platform refuse them. Both ran
without Ember. The engine now has that guard ([`docs/design/partial-writes.md`](../../design/partial-writes.md) §4), tested on
Miniflare only, which has no memory limit. This run deploys an Ember app with the CLI and this branch's runtime, and kills it.

App hook: [`workers/turn-guard-hook.ts`](workers/turn-guard-hook.ts). Alarm probe, without Ember:
[`workers/turn-guard-alarm.js`](workers/turn-guard-alarm.js). Driver: [`scripts/turn-guard.ts`](scripts/turn-guard.ts)
(`local | remote | destroy`). Evidence: `evidence/turn-guard-r24*`.

## Plan (written before the run)

**The builds.** `on` is the runtime of commit e62b5b73, with no change. `off` is the same source, and its app turns the guard off by
replacing `TurnGuard.beforeWrite` at load (the tables and the column are still created, nothing is marked). Both apps carry the
same hook, which wraps the public `DoSqlDriver` from the app's side. It does three things:

- **It kills at a chosen write of a transaction,** the engine's own statements included. A dry run of each case first records the
  writes of its transaction. The cuts are `first` (after the first write), `mid`, `last` (before the last), `end` (after the last,
  before the guard closes; only for a commit without changes) and `after` (the transaction has returned, the turn goes on).
- **It reads every table at the start of every boot,** before the boot writes, together with `getAlarm()`.
- **It logs, right before the kill,** a digest of the database at the kill, and of each moment since the case was armed at which no
  transaction was open.

**Kills.** `heap` (small objects) and `buffer` (filled 8 MiB buffers) in turn are the memory kills. `cpu` (a loop) is the control
for the kill.

**Cases.** Each repeat uses a shard of its own.

| Case | What is killed |
|---|---|
| `commit` | a public mutation over HTTP: 3 inserts, an update, a job due in 10 minutes; it ends with the change record |
| `nested` | the same, the middle writes in a `ctx.runMutation` |
| `grouped` | a transaction that holds at least two HTTP mutations, killed in or after the second one |
| `nochange` | a mutation that only schedules two jobs |
| `due` | a due batch of 3 rows, in an alarm (R21's failed case) |
| `job` | a scheduled mutation, in an alarm |
| `import` | a batch of `ember import`: 3 documents, 1 delete, the epoch |
| `migration` | a shard's first boot on a second version that adds an index and a table |

Repeats: with the guard, 8 for each case and cut by memory, and 5 for each case by CPU (`last`). Without it, 3 for each case and
cut by memory (not `end`, not `after`), and 2 by CPU. `migration` needs a deploy, so it has 3 for each of `first`, `mid` and `last` with
the guard, 2 without, and 2 by CPU with it. Such a shard dies at every boot until a fixed time, 4 minutes after its row was
written; it is asked once, and judged by the first kill and the boot after it.

### Question 1: is a killed transaction wholly absent or wholly there?

**The rule.** The state that the first boot after the kill finds must be one of the logged states with no transaction open. For
`after` it may also be the state in which the transaction ended. **It fails** if one repeat with the guard, counted or not:

- boots with any other state, or with a guard stored open;
- is served with `PartialWrite`, or with rows that differ from that boot's state;
- answered a caller `ok` for a transaction that is not there;
- does not reach the case's whole result later: each due row delivered once, each job run once, and the migration done.

**What is counted.** With the guard the failed commit replaces the platform's outcome, which R23's rule did not foresee. So a
memory repeat supports the rule only if the tail has the line logged right before the kill, and that invocation ended either as
`exceededMemory` or as `exception` for the violated foreign key, and the boot that followed is a new instance. The key must be
named: by the tail's message, or by the caller's answer, whose text the runtime writes for that error only. If the tail gives no
message at all, the same case and cut without the guard must have ended as `exceededMemory`. A CPU repeat needs `exceededCpu`, or the same exception. The two are reported apart. A case passes with at least 75% of its repeats
counted and no failure; below that it is *too few*.

**The guard-off control.** Without the guard, each case must be found half-written (the state at the kill, and not a state between
transactions) in at least half of its memory repeats. A case that is not proves nothing with the guard either, and is reported as
*not shown*. If no case is, the whole of question 1 is.

**The CPU control.** Nothing of the killed turn stays, in both builds. This is reported and is not a gate for the guard.

### Question 2: the alarm

**(a) Rolled back?** The probe is a plain Durable Object. In one transaction it sets an alarm 10 minutes ahead, over none or over one
30 minutes ahead, or deletes the one it had, and is killed there. The object's next boot reads `getAlarm()`. 8 memory kills with the
deferred key, 4 without, 4 CPU kills with it, 2 thrown errors, for each of the three. *Pass:* with the key, the alarm is the one
from before the transaction in every repeat that has the line and the outcome above, and at least 6 of 8 have them. Without the key
it is a report. In question 1, `commit/last` and `nochange/end` come after Ember's own `setAlarm`: the alarm each boot finds must be the one from before.

**(b) A spent alarm.** 3 probe objects whose alarm handler is killed on every try, with the key, one after the other. Reported: the
number of tries, when the last was, what `getAlarm()` gives 20 s after the platform stopped, whether anything fires in the next 20 s,
and whether an alarm set then (to now) fires. *Pass:* it fires within 60 s in 3 of 3.

**(c) The same in Ember.** 3 shards of a third deployment (the build `on`), one after the other, each with a job that is killed on
every try. When the tail shows no try for 5 minutes and 30 s, the driver sends one query and nothing else. The job no longer kills by then.
*Pass:* the job commits exactly once within 60 s of that query, in 3 of 3. If the platform has not stopped trying 6 minutes after
the first try, there is no spent alarm to test: *not shown*.

### Question 3: what the caller gets, and what a mutation costs

**(a)** *Pass:* every `commit` and `nested` kill inside the transaction, by memory, with the guard, is answered with HTTP 503, a `Retry-After`, the code
`unavailable` and exactly the text of `worker.ts` ("... was reset before a transaction finished, possibly by its memory limit: nothing of that
transaction was saved; this mutation may have run if it had finished before: retry"). Also recorded, 5 each and without a rule: a
public action whose mutation is killed; the SDK client over its WebSocket, which resends (its promise, and how often the mutation
committed).

**(b)** One shard per operation and build, 300 sequential operations, before any kill. Rows written as Cloudflare's analytics count
them for that object, minus those of a shard prepared the same way with no operation, by 300. *Pass:* within 0.2 rows of the
design's table (§1): insert **3**; schedule a job, moving the alarm, **6**; a nested insert that rolls back and then an insert, **5**; schedule
a job and run it, **11.13**; write nothing, **0**. Without the guard the same operations are a report, next to the column "Before". The
engine's own counters are recorded beside them. The analytics lag: they are asked for up to 15 minutes, and if they have no figure
by then this part is *not measured*.

### Order, stopping rule, invalid repeats

First the costs, then questions 1 and 2, then `migration` last. `on` and `off` are two Workers, so they never share an isolate, and run
at the same time; within one, one object at a time. The third deployment and the probe are Workers of their own, for the same reason.

One run. A repeat is invalid if it cannot be prepared (3 tries, each on a new shard), if its kill did not happen, or if it cannot be
read within 30 s; it is recorded and not replaced. The run is invalid if the tail of a Worker is dead at the end, or if more than 10% of the
repeats are. A failed rule is a result, not run again. The run stops after 75 minutes.

### Cost, limits, and cleanup inventory

About 330 repeats and 80 more in the probe, most of them kills of at most 2 s of CPU (`limits.cpuMs` 2,000), 3,000 operations for the costs.
Under 60,000 rows written are expected; the ceiling is 150,000. All documents are synthetic.

| Resource | Name | Deleted by |
|---|---|---|
| 3 Workers with their Durable Object namespaces | `ember-bench-tg-<r>-on-run`, `-off-run`, `-stale-run` | `ember destroy`, then by name |
| 1 Worker, the probe, with its namespace | `ember-bench-tg-<r>-probe` | the driver, by name |
| R2 buckets, if a deploy creates any | `ember-bench-tg-<r>-*` | `ember destroy`, then by name |
| D1 database: this run's own registry | `ember-bench-tg-<r>-registry` | the driver, by id |

No queue, dashboard, domain or analytics dataset, and no new paid resource type. The driver refuses to start if any `ember-bench-tg-*`
resource exists, writes the list it reads from the account to the evidence before any load, deletes only names with its own random
prefix, on success, error or signal, and checks by listing Workers, namespaces, queues, buckets and databases.

**Local check.** `local` runs the same cases, cuts and rules on Miniflare. The kill is a stand-in: the transaction ends at the cut as
if it had succeeded, and the object is aborted. It must show half-written states without the guard and none with it. Not for `migration`: a boot that throws is always
rolled back there, so only its cuts and log lines are checked (the runtime's own cut sweep covers its half state). Questions 2b, 2c
and 3b's billing need the platform.
