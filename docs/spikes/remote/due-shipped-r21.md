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
