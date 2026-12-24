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

Not run yet.
