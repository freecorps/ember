# R28: projections as shipped, with a named target, on Cloudflare (#249 slice B5)

A projection keeps one row per shard for the operator, and with `to: "global:main"` those rows are a table there
([`docs/design/projections.md`](../../design/projections.md)). The path is: a tenant's commit, its send window, an index
bucket, a notice to `global:main`, and `global:main`'s pull. So far it has run on Miniflare and in the model only. This
run deploys a small Ember app with the CLI's own `deploy` and this branch's runtime, and asks whether that path does on
Cloudflare what the design says.

Driver and app: [`scripts/proj-shipped.ts`](scripts/proj-shipped.ts) (`local | plan | remote | destroy`). Evidence:
`evidence/proj-shipped-r28*`. `-raw.jsonl` has each probe, ping, answer and call of the tail as it was seen, a line each, with its time, bucket and colo:
R29 kept aggregates only, and they could not say where its slow probes were.

## Plan (written before the run)

**The app.** One shard kind `org` (`locationHint: "enam"`) with a table `orders` and an aggregate over it. The projection
`stats` (`from: ["orders"]`, `to: "global:main"`, `orderBy: ["sum"]`, `maxRows` 1,000) holds each tenant's count and sum,
and `v`, the version of the code that ran `map`. A table with a due index makes the load inside the shards: each tick
changes an order and arms the next one, so the load needs no request of the driver. The driver calls internal functions
through the admin API, and one WebSocket subscriber watches the table. All data is synthetic.

**Questions and pass rules.** A failed rule is a result: it is reported with its cause, not run again until it passes.

| # | Question | Passes when |
|---|---|---|
| 1 | Freshness: 20 new tenants commit once each, 0.7 s apart | each row reaches the subscriber within 10 s of the request that made it (the send window is 5 s of them) |
| 2 | Load: 500 tenants change every 2 s, 40 times (250 changes/s), over 32 buckets | `global:main` commits at most 32 pages a second (one per bucket), whatever the number of tenants; no mutation of its other work fails, and their p95 is at most twice the idle p95 plus 50 ms (idle: at least 100 requests, in the same run right before the load, that came in at the same colo); within 30 s of the end the table and the list equal the tenants' own numbers, and the list and the table's status both say `complete` |
| 3 | Erase and restore: a tenant deletes its rows and `ember index forget` runs; then `global:main` goes back to a bookmark from before that | `forget` says it is done and the table lacks the tenant; **from the return of `ember restore`**, for 60 s, no answer and no push shows it (over 50 answers read); within 30 s more the table is whole again, without it |
| 4 | Version 2 is deployed while 100 tenants change every 2 s, 60 times | no answer and no push mixes a row of one version with code of the other; no list that says `complete` lacks a tenant; within 30 s of the end everything is of version 2 and `complete` |
| 5 | Idle: 75 s of quiet, then 5 minutes with no change | `global:main` commits nothing, and the tail shows no call of a projection. The tail must show events after the window, or the window proves nothing |

**What question 3 does not promise.** `ember restore` restarts `global:main` at the bookmark and then finishes the restore, in a
transaction that empties the table for good. Between the two, `global:main` starts with an empty table in the isolate that
scheduled the restore; in another one the table is as it was at the bookmark, with the tenant (projections.md §2.1). The driver reads the table without a pause from before the restore, and the run records how many
answers and pushes in that time had the tenant, the first and the last of them, and when the command returned.

Reported, not gates: the lag's percentiles, the pages and rows a second in `global:main`, the notices in the tail, how
long the restored table took to be whole, and how many lists said they were not complete during the deploy.

**Not asked here.** The restore of a bucket, a lost notice, and a tenant's late delivery after an erase are held by the
model and by the workerd tests: a driver outside cannot place them. Nor does the run measure a table near `maxRows`.

**Order.** 1 to 5, one at a time: 3 needs the tenants of 2, and 5 needs all of them quiet.

**Invalid run** (recorded with its reason, and not a result): a deploy or a request that a rule does not count fails; the
500 tenants are not ready before the load's start; `global:main` starts again during the load, since its counters then do
not cover it; fewer than 100 idle requests, or idle and loaded ones that came in at different colos; the tail is dead after the quiet window. One more attempt at most, after the cause is fixed in the harness
and checked locally.

**Rows written.** From the local run, by the engine's counters: 14 rows a change in the tenant (the order, its aggregate,
the due index and the projection's own state), about 120 for a new tenant, and 5 to 6 in `global:main` for each row it
takes. The buckets' and the alarms' rows are estimates.

| Where | Rows |
|---|---|
| Question 2, tenants: 500 × 40 × 14, plus 500 × 120 for their first boot | 340,000 |
| Question 4, tenants: 100 × 60 × 14 | 84,000 |
| `global:main` and the buckets: about 12,000 rows delivered, 5 to 6 in each | 135,000 |
| Alarms, which Cloudflare counts and the engine does not: one or two a change | 26,000 to 52,000 |
| **Expected** | **about 600,000** |

The load is fixed, so it cannot run on: the ceiling is 900,000. Cloudflare's own count is read before the teardown, each minute until three
reads in a row are equal (at most 15), and every read is written to the evidence.

**Resources and cleanup inventory.** A fresh random `<r>` per run; the driver refuses to start if any
`ember-bench-proj-*` resource exists, and it only ever deletes names that start with this run's own prefix.

| Resource | Name | Deleted by |
|---|---|---|
| Worker, with its Durable Object namespaces | `ember-bench-proj-<r>-run` | `ember destroy` |
| Queues, if the deploy creates any | `ember-bench-proj-<r>-run-*` | `ember destroy` |
| R2 buckets, if the deploy creates any | `ember-bench-proj-<r>-run-*` | `ember destroy` |
| D1 database: this run's own registry, so the account's is not touched | `ember-bench-proj-<r>-registry` | the driver, by id |

No dashboard, no custom domain, no analytics dataset, no new paid resource type. The real list is read from the account
after the first deploy, before any load, and written to the evidence. The teardown runs after a failure, an error or a
signal too, and it is verified by listing Workers, queues, buckets, databases and namespaces.

**Duration and cost.** About 25 minutes, two deploys. At list price, as if nothing of the plan's allowance were left:
600,000 rows written are $0.60, and the requests, rows read and duration a few cents more. Under $1.

**Local check.** `proj-shipped.ts local` runs the same app and rules against `ember dev` with 40 tenants
([`evidence/proj-shipped-r28-local.json`](evidence/proj-shipped-r28-local.json): all pass). It checks the driver, not the
platform: there is no point-in-time restore, so the second half of question 3 does not run, there is no tail, and the quiet
window is 10 s.

## Results

**9 of 11 rules are passed, and two are not. Rule 5 (idle) fails: 5 calls of a projection in the window, and there had to be none. The last part of rule 2 is
not shown within its 30 s, although the driver printed "pass".** Every other rule passes: freshness, the load on `global:main`, erase and restore, and the
new version. (2026-12-24, on `3e67d3636`. The experiment ends here.)

| # | Rule | Verdict | What was seen |
|---|---|---|---|
| 1 | a row reaches the subscriber within 10 s | **pass** | 20 of 20: p50 6.6 s, max 6.9 s, 5 s of it the send window |
| 2 | at most 32 pages a second in `global:main` | **pass** | 12.8 commits a second, at 250 changes a second in 500 tenants |
| 2 | its other work goes on | **pass** | 191 requests, none failed; p95 167 ms, and 163 ms before the load |
| 2 | within 30 s of the end the table is whole | **not shown** | whole in the look that ended after 37.7 s (below) |
| 3 | `forget` says it is done, and the table lacks the tenant | **pass** | 519 rows, without it |
| 3 | from the return of `ember restore`, for 60 s, nobody sees it | **pass** | 1,407 answers and 23 pushes, none with it |
| 3 | within 30 s more the table is whole | **pass** | 19.2 s, most of it the look itself |
| 4 | no answer mixes versions | **pass** | 33 lists and 787 pushes, of code 1 and 2 |
| 4 | no list that says `complete` lacks a tenant | **pass** | 20 of the 33 said they were not complete, among them each one that was short |
| 4 | within 30 s of the end all is of version 2 | **pass** | 17.5 s |
| 5 | idle: `global:main` commits nothing, and no projection is called | **fail** | 0 commits, **5 calls** |

**Rule 5: the driver's own look woke `global:main`.** For six minutes, the whole quiet time but its last moment, the tail shows alarms of other work and no
call of a projection. Then the driver read `global:main`'s counters to end the window. The object had been put to sleep, so it started, and 49 ms
after that request it began to ask the index buckets whether they had more: 31 `projPull` in the tail, 5 of them before the window's end. This is what the
design says (projections.md §2.1): a start whose last round is over 5 minutes old asks every bucket once, in case one lost its data. So:

- **Nothing in Ember calls by itself while all is idle.** That is what the question was after, and it held.
- **The rule was wrong**, since the plan forgot that its own look can start the object. It is not changed now, and it fails.
- **What it costs:** a request to a `global:main` that slept, more than 5 minutes after the last round, makes 32 calls to buckets. They write no
  commit. An app whose `global:main` is woken at most every few minutes pays them each time. Whether all 32 have to be asked is #711.

**Rule 2: a mistake in the driver's check.** It looks again and again, and tests the 30 s only after a look that was *not* whole. A look reads the
counters of 520 tenants first, and that takes 10 to 15 s. The first look read the table about 14 s after the end and was not whole: the tenants' last ticks
ran up to 10 s after the load's end, the send window is 5 s more, and the tail still shows a row that reaches a bucket after 15 s. The second look
was whole, and read the table 34 s after the end. When the table became whole is not known: between the two. The next run with a projection asks again (#712). In questions 3 and 4 the first look was whole, inside the 30 s.

**The restore's window is real** (reported, no rule). `ember restore` returned after 1.8 s. Before that, at 1.69 s, 4 answers of 16 had the erased tenant,
all within 3 ms, and no push did. It is what §2.1 says: until the command returns, the table can be as it was at the bookmark. The table was whole again 0.6 s after the return.

**The new version** (reported). The deploy took 74 s. The new code started with an empty table and had all 519 rows 29 s later. The lists said that they
were not complete for 58 s.

**By the plan's letter the run is `invalid`, for a request after the last question.** Cloudflare refused the login (401) when the driver read the billed
rows for the first time, 19 minutes in. It had taken its token at the start, and the teardown, which took a new one, worked. The plan allows one more attempt for that. It is not
used: all five questions had been answered by then, neither of the two rules failed for that reason, and a run that is chosen again once its result is known proves
less.

**Two faults stay in the driver**, which is kept as it ran: the check that printed "pass" after 37.7 s, and one token for the whole run. A driver made
from it has to test the time of a look that *was* whole too, and take a new token for each call.

**Rows written:** 548,522 by Cloudflare's count, under the ceiling of 900,000 and the expected 600,000. Read by hand 12 to 14 minutes after the teardown, four times with
the same number, for the namespace `Shard`; `System`'s few rows are not in it. So it is not in the evidence file.

**Resources created and deleted:** the Worker `ember-bench-proj-3bcc1d-run` with its namespaces `Shard` and `System`, and the D1 database
`ember-bench-proj-3bcc1d-registry`. No queue and no R2 bucket. All deleted, and verified by listing
([log](evidence/proj-shipped-r28-log.txt)).
