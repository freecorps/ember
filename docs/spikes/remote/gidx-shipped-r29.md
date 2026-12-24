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

**The steady phase fails rule 1: p99 from the send is 1,009 ms, and the rule is under 1 s.** Rules 2 and 3 pass in it, and all
three pass in the burst. (2026-12-24, on `a4bc21dda`; the run is valid. The experiment ends here: there is no second try and
no other rule.)

| | steady, 100 writes/s for 120 s | burst, 5,000 writes/s for 10 s |
|---|---|---|
| **1. From the send** (the rule) | p50 259 ms, **p99 1,009 ms: fails**, max 6,293 (1,200 probes) | p50 270 ms, **p99 493 ms: passes**, max 742 (2,019 probes) |
| From the answer (reported) | p50 117, p99 417, max 6,160 | p50 126, p99 302, max 594 |
| Probes not found in 10 s | 0 | 0 |
| **2. Every row found after 30 s**, in its tenant only | 13,200 of 13,200: passes | 52,019 of 52,019: passes |
| **3. `complete: true` without a row, then** | 0: passes | 0: passes |
| `complete: true` without the row just after a commit (recorded, no rule) | 14 probes, up to **6,020 ms** after the write's answer | 34 probes, up to 250 ms |
| Lookups | p50 117, p99 289, max 4,392; 0 errors | p50 126, p99 300, max 343; 0 errors |
| Load | 12,000 rows, 96 written late | 50,000 rows, 5,000 in each of the 10 seconds |
| Load average of the laptop that ran the driver | 17, 16, 14 | 7, 8, 11 |

**The window of `complete: true`.** contracts.md says that an entry may arrive after its row, and that a lookup may say
`complete: true` meanwhile. Most often that takes a quarter of a second. Once here it took 6 s, with nothing refused and no
error shown to anyone. An app that must not miss a row cannot take that window for short.

### Where the slow probes come from

The times are two populations, not one with a tail. The table is Cloudflare's own count per object
([`evidence/gidx-shipped-r29-invocations.json`](evidence/gidx-shipped-r29-invocations.json)):

| Seconds of the steady phase | Calls to a bucket: p50, p90, p99, max (ms) | Calls cut off by their caller | Tenants' alarm turns: p90, max (ms) |
|---|---|---|---|
| 0–50 | 80–83, 114–116, 121–327, 1,424 | 0 | 191–195, 2,250 |
| 50–60 | 128, 1,071, 12,195, 20,821 | 5 | 1,000, 20,673 |
| 60–70 | 374, 971, 12,056, 12,353 | 4 | 1,000, 16,384 |
| 70–80 | 101, 639, 1,843, 12,521 | 2 | 1,000, 13,166 |
| 80–110 | 90–105, 329–662, 2,165–3,955, 8,647 | 0 | 216–503, 14,798 |
| 110–120 | 87, 116, 686, 1,159 | 0 | 208, 2,219 |
| the burst, 14 minutes later | 126–131, 142–338, 214–620, 835 | 0 | 255–282, 975 |

The driver kept no list of its probes, only totals (a fault of this harness; later runs keep each probe). The stored rows give
one back: a prober writes its next row once it has found the last one. 14 of the 1,200 gaps are over 0.7 s where a normal one is
about 0.3. From the answer, at most 12 probes took over 417 ms.

| Split by | What the evidence shows |
|---|---|
| **Place in the 120 s** | **11 of the 14 are between 57 and 110 s, when calls were slow everywhere.** Three are before 26 s, among 550 probes of the first 50 s |
| **Bucket** | Not one bucket: from 50 to 110 s, 29 of the 32 had a call over 1 s, in both locations where buckets were. Which bucket a probe's key is in is not known: keys are hashed with the environment's secret |
| **First contact of a tenant with a bucket** | Not the cause. In the first 10 s about 85 % of the deliveries were a first contact, and no probe was slow; by 50 s, four fifths of all first contacts had happened, with 3 slow probes |
| **Start of an object** | Tenants were stopped: 23 of their alarm turns were cut off, in groups at 60–62, 71, 80 and 101 s, and groups of tenants in one location stood still and went on together. That fits objects that were moved or started again, and is not proven. In three of the 14 gaps it was the *next* write that waited for such a tenant: the time from the send has this in it, the time from the answer has not |
| **The sender's alarm** | Not involved: a commit starts its own delivery in memory, and the alarm is only behind it |
| **The sender's time-out and backoff** | It ran in this phase: 11 calls to buckets were cut off after 12 to 21 s, which fits the sender's time-out of 10 s. No probe can have met all of one: a time-out and the first backoff are at least 10.8 s, and the slowest probe took 6.3. One that found its lane already waiting could have met the end of one |

**The 6 s probe** (tenant `t2`, second 71.2). The row was committed and answered, and its bucket did not have it for 6.0 s. The request
that wrote it stayed open for 6.5 s. It stays open only while the shard's sender is running, and a sender whose lanes all wait
for a backoff does not run. The tenant itself was well: it committed its row on time in each of those seconds, and its turns just before took 0.19 s, so no
earlier call was left hanging. So **a call that
stayed under way is what fits, not a late alarm and not a backoff alone.** Four of the other gaps look the same (`t27`, `t55`,
`t83` and `t1`: the write's request was open for about as long as the gap).

**What this does not show.** That the call under way was the one with this row: another bucket's call would keep the sender
running too, and a refused call with a backoff beside it would look the same. The bucket's side has no call of about 6 s in those
seconds, so the call seems to have waited before the bucket ran it, but the count of calls is not complete enough to
say so. Ember keeps nothing that would tell: a delivery that ends well erases the lane's attempts and last error (#706). Nor is
it shown why calls were slow for a minute, or for six of the other gaps whether the row or the lookup was late. The laptop was
busy, and the calls between objects do not pass through it.

**What is Ember's part.** The slow minute is outside Ember's code: the same code, with 50 times the writes, was under 1 s fourteen minutes
later. But a shard waits up to 10 s for a call that takes 0.1 s when all is well, and sends that bucket nothing
meanwhile. #706 has that. The target itself, p99 under 1 s, is #228's, and stays open there (#705).

**Rows written:** 807,616 by Cloudflare's count, read 5 minutes after the last lookup: more than the 775,000 the plan expected at most, and
under the ceiling of 900,000. Before the burst the driver took the count as settled when it had gone *down* between two reads (276,632, then
265,102), which is not settled. It did no harm here, since the higher number would have started the burst too.

**Resources created and deleted:** the Worker `ember-bench-gidx-262ae1-run` with its namespaces `Shard` and `System`, and the D1 database
`ember-bench-gidx-262ae1-registry`. No queue and no R2 bucket. All deleted, and verified by listing
([log](evidence/gidx-shipped-r29-log.txt)).
