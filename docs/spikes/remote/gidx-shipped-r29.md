# R29: global indexes as shipped, on Cloudflare (#248 slice 2d)

`.index(name, fields, { global: true })` lets `ctx.directory.lookup` find the shards that have a key
([`docs/design/routing.md`](../../design/routing.md) §3). A commit puts its change into the shard's outbox, the shard sends it to
one of 32 index buckets, and a lookup asks that bucket. How long this takes has been measured on Miniflare only. This run
deploys a small Ember app with the CLI's own `deploy` and this branch's runtime, and measures it at 100 indexed writes a
second, and in a burst of 10 seconds at 5,000.

Driver and app: [`scripts/gidx-shipped.ts`](scripts/gidx-shipped.ts) (`local | remote | destroy`). Evidence:
`evidence/gidx-shipped-r29*`.

## Plan (written before the run)

**The app.** One shard kind `org` (`locationHint: "enam"`) with a table `items`, whose `key` has a global index. A table with a
due index makes the load inside the shards: each tenant writes its rows once a second, and arms the next second from the time
this one was due, so a late turn does not slow the load down. A turn that is more than a second late writes the seconds it missed in
its own commit; the run counts them, and the rules on the load below judge what that does to the rate. The driver sends no request per write. All data is synthetic.

| Phase | Tenants | Load | Probes |
|---|---|---|---|
| **steady** | 100 | 1 row a second each, 120 s: **100 writes/s**, each a commit of its own | 3 at a time |
| **burst** | 500, of which 400 write to the index in earnest for the first time | 10 rows a second each, 10 s: **5,000 writes/s**, in 500 commits/s | 60 at a time |

The second phase is a **burst**. It says what 10 seconds at that rate do, and nothing about a load that stays there.

**A probe** is an internal action. It writes one more row into a tenant of the load and looks its key up every 20 ms until the
answer has it. All its times are of one clock. The commit happens between the moment the write is sent and the moment its answer
comes back, so the time from commit to lookup is between *from the answer* and *from the send*. The rule uses the longer one:
it includes the write itself and the lookup's own way.

**Questions and pass rules.** The same for both phases. A failed rule is a result: it is reported with its cause, and the
experiment ends.

| # | Question | Passes when |
|---|---|---|
| 1 | Commit to lookup | p99 under 1 s, from the send, over at least 300 probes; every probe is found (it looks for 10 s). If only the time from the answer is under 1 s, the rule **fails**, and the result says so |
| 2 | Is every row found? | from 30 s after the last write, one lookup of each row, probes included: all are found, in their own tenant and in no other |
| 3 | Does a lookup say `complete: true` without a committed row? | none of the lookups of question 2 does |

**Why question 3 starts after 30 s.** `complete` speaks of what the bucket has heard. For a moment after a commit the bucket has
not heard of it, and says `complete: true` without the row; contracts.md ("What `complete: true` does not cover") tells apps so.
The probes meet this moment on purpose. The run records how many of them did and how long after the write's answer it still
happened, with no rule.

Reported, not gates: p50, both ways of measuring; the lookups' own p50 and p99; lookups that failed; where the requests came in.

**Not asked here.** Lookups while one key is flooded, and what the admission limits should be (routing.md §6): they stay open.

**The load has to be the load that is claimed**, or the run is **invalid**, not passed and not failed. Each row has the time of its
commit, and the driver counts the committed rows per second of the plan:

- every planned row was committed (12,000 and 50,000);
- at least 95 % of them inside the planned seconds, and in each of those seconds at least 80 % of the rate.

Also invalid: a deploy or a request of the driver fails; the index is not complete before the load; a phase has fewer than 300
probes; the tenants were not ready before a phase's start; the burst was not started (below). One more attempt at most, after the cause is fixed in the harness and
checked locally.

**Rows written.** The tenants' part is from the local run, by the engine's counters. A bucket writes an entry per row and a mark
per batch (measured in `packages/runtime/test/index-sender.test.ts`). The first contact of a tenant and a bucket is from routing.md §3.10.

| Where | Rows |
|---|---|
| steady, tenants: 12,000 commits of 1 row, about 14 each | 168,000 |
| steady, buckets: 2 for each | 24,000 |
| burst, tenants: 5,000 commits of 10 rows, about 57 each | 285,000 |
| burst, buckets: 10 entries and about 9 marks for each | 95,000 |
| first boot of 500 tenants, about 120 each, and their first contact with 32 buckets, 3 each | 108,000 |
| probes, at most 4,800 (5 a second for each prober), about 9 each | 43,000 |
| alarms, which Cloudflare counts and the engine does not: about 2 a commit | 34,000 |
| **Expected, at most** | **about 775,000** |

**The ceiling is 900,000, and it is checked before the burst.** After the steady phase the driver waits until Cloudflare's own count
of the rows written stops growing. That count has the tenants, the buckets and the alarms in it. It is divided by what this table
expected up to there, and the burst's estimate grows by the same factor. If what is written and that estimate together pass
900,000, the burst does not start, and the run ends as invalid with that reason. The same if the count does not settle in 12
minutes, or is below the tenants' own counters. The count is read again before the teardown. About 62,000 rows are looked up once, and lookups write nothing.

**Resources and cleanup inventory.** A fresh random `<r>` per run; the driver refuses to start if any
`ember-bench-gidx-*` resource exists, and it only ever deletes names that start with this run's own prefix.

| Resource | Name | Deleted by |
|---|---|---|
| Worker, with its Durable Object namespaces | `ember-bench-gidx-<r>-run` | `ember destroy` |
| Queues, if the deploy creates any | `ember-bench-gidx-<r>-run-*` | `ember destroy` |
| R2 buckets, if the deploy creates any | `ember-bench-gidx-<r>-run-*` | `ember destroy` |
| D1 database: this run's own registry, so the account's is not touched | `ember-bench-gidx-<r>-registry` | the driver, by id |

No dashboard, no custom domain, no analytics dataset, no new paid resource type. The real list is read from the account
after the first deploy, before any load, and written to the evidence. The teardown runs after a failure, an error or a
signal too, and it is verified by listing Workers, queues, buckets, databases and namespaces.

**Duration and cost.** About 25 minutes, much of it waiting for that count, one `ember deploy` (two versions, since it builds an index). At list price, as if nothing of
the plan's allowance were left: 775,000 rows written are $0.78, and the requests, rows read and duration a few cents more. Under $1.

**The first attempt (2026-12-24) was invalid, before anything was deployed.** The CLI refused the driver's own project file, which did
not declare the environment that it deploys to ([`evidence/gidx-shipped-r29-attempt1.json`](evidence/gidx-shipped-r29-attempt1.json)):
nothing was created, and no row written. The driver now declares it, and `gidx-shipped.ts plan` runs the deploy's dry run on the
account. The next local check, on a busy laptop, was invalid too: a turn that ran more than a second late left its row at a time
that had passed, which Ember puts off with a backoff (`left due`, due-indexes.md), so the load fell behind for good. The load
app now writes the missed seconds at once, as said above. Phases and pass rules are the same.

**Local check.** `gidx-shipped.ts local` runs the same app and rules against `ember dev` with a small load
([`evidence/gidx-shipped-r29-local.json`](evidence/gidx-shipped-r29-local.json): all pass). It checks the driver and gives the rows,
not the times.

## Results

Not run yet.
