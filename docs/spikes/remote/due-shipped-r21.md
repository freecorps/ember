# R21: due indexes as shipped, on Cloudflare (#247 slice 6)

R20 ([`due-alarm-r20.md`](due-alarm-r20.md)) measured what the platform does with an alarm turn, on a prototype of the
turn. The engine that shipped ([`docs/design/due-indexes.md`](../../design/due-indexes.md)) had run on Miniflare only. This
run deploys a small Ember app with the CLI's own `deploy` and this branch's runtime, and asks whether due indexes do on
Cloudflare what the design says.

Driver and app: [`scripts/due-shipped.ts`](scripts/due-shipped.ts) (`local | remote | idle | destroy`). Evidence:
`evidence/due-shipped-r21*`.

## Plan (written before the run)

**The app.** One shard kind `org` (`locationHint: "enam"`), one table per question, each with a due index over `at`.
Every handler records its committed deliveries in a `calls` table, so a delivery that rolled back leaves nothing and two
that committed leave two rows. Version 1 has the table `late` without `.due()`; version 2 adds it. The driver calls
internal functions through the admin API; the Workers tail gives each invocation's outcome.

**Questions and pass rules.** A failed rule is a result: it is reported with its cause, not run again until it passes.

| # | Question | Passes when |
|---|---|---|
| 1 | 10,000 rows due at the same instant, `batch: 100`, one shard, a handler that sets `at` to `null` | every row delivered exactly once; 100 batches of 100; 100 distinct turn clocks with no request from the driver from 2 s before the due time to 45 s after it; nothing left retrying, parked or due. The wall time is a report, not a gate (R20 predicts ≥ 19 s) |
| 2 | A row its handler always leaves due (`maxAttempts` 5, the default) | 5 committed deliveries, then parked with `left due`. In the 5 minutes after, with no request: no due time, no function run by any alarm in the tail, and the shard's stored alarm unchanged, still ahead and equal to a time another subsystem wants. The tail must show events after the window, or the window proves nothing |
| 3 | A handler that exceeds the CPU limit (`limits.cpuMs` 1,000), and one that exceeds memory, each in a batch with 3 healthy rows (`maxAttempts` 2) and beside another binding due at the same instant | the killer alone parks, after 2 charged attempts, its error starting with `crashed: `; the 3 others are delivered once. Other binding: the healthy row is delivered once, and a row always left due parks after exactly 2 committed deliveries, so no crash was charged to it. CPU: the tail names every failed alarm `exceededCpu`. Memory: failed alarms, none named a CPU kill or an exception; the cause is *named* only if the tail says `exceededMemory`, else *inferred* (R20 got no reason) |
| 4 | A `{ leaseJob }` handler whose action takes 30 s, through the queue, while another binding's row reschedules itself every second | one delivery; ≥ 10 other turns between the delivery and the job's end; `leased` 1 meanwhile; nothing leased, retrying, parked or due after |
| 5 | An idle shard with 5 rows due since before version 2, and a shard with a row but nothing due | the deploy's arm walk reaches every shard and none fails; the 5 rows are delivered before the driver's first request to that shard; the empty shard has no due time, and its alarm is absent or a time another subsystem wants. Then, ≥ 2 h 10 min after the last request (`idle`): its alarm is `null` |

*Another subsystem* is the hourly maintenance tick (set by a shard's first commit, gone after an hour without one) and the
report each shard owes the catalog within an hour of a new schema. Both are read from the shard's own state next to the
alarm. The `idle` step waits for both to pass.

**Order.** The two shards of question 5 first (they sit idle meanwhile), then 1, 3 (CPU, then memory), 4, 2, then
version 2 and 5: one at a time, so that a kill cannot reset another question's object and the quiet window is not shared
with a question that is still running.

**Invalid run** (recorded with its reason, and not a result): a deploy or request fails; the rows of question 1 are loaded
less than 2 s before their due time; the tail is dead after the quiet window. One more attempt at most, after the cause is
fixed in the harness and checked locally.

**Rows written.** Measured by the local run, per shard: 40,600 for question 1 (10,000 rows inserted, delivered and
indexed), 162 for one kill shard, 387 for the lease shard, under 100 for each of the others: about 41,500. With the
catalog, the registry and rows Cloudflare counts and the engine does not (alarms), under 60,000 are expected; the ceiling
is 100,000.

**Resources and cleanup inventory.** A fresh random `<r>` per run; the driver refuses to start if any
`ember-bench-due-*` resource exists, and it only ever deletes names that start with this run's own prefix.

| Resource | Name | Deleted by |
|---|---|---|
| Worker, with its Durable Object namespaces | `ember-bench-due-<r>-run` | `ember destroy` |
| Queue (question 4) | `ember-bench-due-<r>-run-actions` | `ember destroy` |
| R2 bucket, if the deploy creates one | `ember-bench-due-<r>-run-*` | `ember destroy` |
| D1 database: this run's own registry, so the account's is not touched | `ember-bench-due-<r>-registry` | the driver, by id |

No dashboard, no custom domain, no analytics dataset, no new paid resource type. The real list is read from the account
after the first deploy, before any load, and written to the evidence. The teardown runs after a failure, an error or a
signal, and after `idle`; it is verified by listing Workers, queues, buckets, databases and namespaces.

**Duration and cost.** About 15 minutes active, 10,000 deliveries, up to about 10 kills of at most 1 s of CPU, then at
least 2 h 10 min idle.

**Local check.** `due-shipped.ts local` runs the same app and rules against `ember dev` (all pass). It checks the driver,
not the platform: the killer throws instead, the action runs inside the shard's alarm (there is no queue, so no other turn
to count), and the quiet window is 5 s.

## Results

One run on 2026-12-22, 03:18-03:33 UTC, account `<ACCOUNT_ID>`, Worker `ember-bench-due-7f14e6-run`, from the commit that
added this plan. **Valid (0 invalid conditions), and one rule failed: question 3, the memory kill.** It was not run again.
Evidence: [`evidence/due-shipped-r21.json`](evidence/due-shipped-r21.json),
[`evidence/due-shipped-r21-log.txt`](evidence/due-shipped-r21-log.txt).

| # | Result | Read |
|---|---|---|
| 1 | **pass** | 10,000 rows, each delivered once, in 100 batches of 100 with 100 clocks and no request. First batch 60 ms after the due time, last at **19.8 s**; from turn to turn p50 199 ms, p95 212 ms, max 215 ms (R20's prototype: ~190 ms) |
| 2 | **pass** | delivered at 0.03, 1.1, 3.1, 7.2 and 15.2 s, then parked. Then 300 s without a request: no alarm of any shard, the stored alarm (the hourly tick) unchanged |
| 3, CPU | **pass** | 4 alarms, all `exceededCpu`. The killer parked after 2 charged attempts, 13.3 s after the due time; its 3 batch-mates delivered once; nothing charged to the other binding |
| 3, memory | **FAIL** | 5 alarms, all `exceededMemory` (the platform does name it). The killer parked after 2 charged attempts, at 33.5 s, and the other binding was right, but **2 of the 3 healthy batch-mates have no delivery and will get none** (below) |
| 4 | **pass** | one delivery; 31 other turns during the 33.3 s lease |
| 5 | **pass**, as far as it ran | the arm walk reached 8 shards, none failed; the idle shard's 5 rows were delivered 27 s after the deploy command started, with no request. The empty shard had no due time, and the alarm it had was its catalog report. **Not run:** the `idle` step (a `null` alarm after two idle hours): a failed check tears the deployment down |

### The memory kill: two rows lost

*Written before R22, which has since shown the cause: a kill by the memory limit keeps the writes made before it, also
inside `transactionSync` ([`memory-kill-r22.md`](memory-kill-r22.md)). The text below is what this run alone could say.*

The kill handler sets `at` to `null` row by row, in batch order (healthy, healthy, killer, healthy), and inserts its
`calls` row last. All of it is one mutation, in one `transactionSync`. What the shard held afterwards:

- **Two `retry` entries and no next due time** (`retrying: 2`, `next: null`, `ready: true`, read by a fresh object, so from
  disk). `DueStore.next` leaves a retry entry out only when its row is not in the binding, which here means that `at` is not
  a number (or the row is gone; nothing in the app deletes one). Only the kill handler changes `at` on those rows.
- **No `calls` row for those two rows,** which the same mutation writes last.

The likeliest reading is that the mutation's first writes became durable without its last one. It is an inference.

Two more observations agree:

- **The next turn.** After the CPU kill, the next turn of this binding took the first two rows (cap 2) and delivered them.
  After the memory kill the same turn died as well. That is what happens if the first two rows had already left the index
  and the batch was the killer and the fourth row. The rest of the timeline follows from that by the rules of
  §4.4: the killer dies without the fourth row at 6.2 and 14.3 s, the fourth row is delivered at 30.5 s, and the killer dies
  again at 31.4 s and parks.
- **The other binding's batch of the killed turn.** §4.4 expects a kill to take back the batches that the turn had committed
  before it. The CPU kill did (delivered again at 4.0 s). The memory kill did not: its delivery at +44 ms stayed.

**What is not shown.** The two rows' `at` was not recorded, so this is a deduction from the engine's state and not a
reading. It is not known whether the cause is in the platform or in how the runtime uses it, whether a request behaves
like an alarm, or how often it happens (one object, one run). R20's memory case synced before the kill and had no
transaction open, so it says nothing here. Tests use `ctx.abort()` as the kill, which rolls back.

**What follows.** The cause is not known, so nothing is concluded here about the platform's or Ember's transactions. The
question is not special to due indexes, since every mutation runs in such a transaction. R22 asks it alone, with a minimal
Worker without Ember.

### Cleanup

Created: the Worker with its `Shard` and `System` namespaces, the queue `-actions` and the registry database. No bucket was
created. All were deleted after the failure; listing Workers, queues, buckets, databases and namespaces shows no
`ember-bench-due-7f14e6-*`. Rows written were not read from the analytics (the `idle` step does it); the local run of the
same work wrote about 41,500.
