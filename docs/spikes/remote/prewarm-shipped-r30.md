# R30: the pre-warm as shipped, on Cloudflare (#243)

When the Worker hands out a JWT it wakes the shard of the organization that the token names
([contracts.md](../../design/contracts.md), "Pre-warm of the tenant's shard"). On a laptop there is no network for the wake to hide
behind, so whether a user gains anything can only be seen on Cloudflare. This run signs users in to organizations whose shards are
asleep and measures the time to the first value, with the pre-warm on and off, in one deployed version of the Worker.

Driver and app: [`scripts/prewarm-shipped.ts`](scripts/prewarm-shipped.ts) (`local | plan | remote | destroy`).

**Status: run on 2026-12-24, valid. Three of the four rules pass; 1b, that the pre-warm halves the cold penalty, fails.**

## Result

520 trials, all requests through one Cloudflare location, no failed request. Medians in ms, cold / awake:

| Client | Pre-warm on | Pre-warm off | Cold penalty, on / off |
|---|---|---|---|
| **unknown** (200 each) | 341 / 289 | 355 / 291 | 51 / 65 |
| **known** (60 each) | 297 / 291 | 297 / 291 | 6 / 7 |

| # | Verdict | Read, with its 95 % interval |
|---|---|---|
| 1a | **pass** | the first value comes 14.4 ms sooner (3.7 to 24.6) |
| 1b | **fail: more than half of the penalty is left** | 50.8 ms are left of 65.2; half would be 32.6. Over half by 18.2 ms (11.4 to 25.0) |
| 2 | **pass** | the known client's difference is 0.6 ms (−5.0 to 5.9) |
| 3 | **pass** | the token request takes as long: 0.0 ms (−0.8 to 0.6) |

All 520 shards were asleep. With the pre-warm on, the Worker woke all 200 of the unknown client's shards, and 55 of the 60 of the known
client's; with it off, none.

**Why more than half is left (inferred, not isolated by a test).** The wake starts when the Worker sends the token's answer. The client's
first request for the shard starts when that answer arrives, and goes through the same location. So the wake is ahead by about one round
trip between the client and Cloudflare, plus what the client does in between, and the gain cannot be much larger than that. The known
client shows the other end: its socket opens with the token request, 142 ms earlier, and nearly all of the wake is hidden. To halve the
penalty for the unknown client, the wake has to start before the token is handed out, for example at the sign-in or at the change of
organization. Nothing here tests that.

**How far to trust the gain.** It was not even over the run: 2.0 ms (−5.1 to 15.1) in the first half of the trials and 25.7 (13.6 to 35.3)
in the second. This split was looked at after the run, and is no rule of the plan. The sign of the gain is shown, its size only roughly.

**Also read.** The sign-in takes as long in both groups (difference −0.8 ms, −3.0 to 2.4), which is expected: nothing is woken at it.
The shards were left alone for 212 to 711 s, longer than the 100 s that the plan asks for.

**Rows.** Cloudflare's own count is 55,740 rows written, read twice after the teardown with the same answer; the driver's reading, 5 minutes
after the last trial, was 39,968 and came too early. The shards' own counters say 67,080 for the setup alone. The difference is
not explained; both are far under the limit.

**Teardown.** Verified by listing: no Worker, queue, bucket, database or namespace of any run of this driver is left.

Evidence: [`evidence/prewarm-shipped-r30.json`](evidence/prewarm-shipped-r30.json), every trial raw, with the commit that was deployed.

## Plan (written before the run)

**The app.** Better Auth with organizations, one shard kind `org` (`locationHint: "enam"`), one table with 20 synthetic rows for each
organization, and one query that reads them (`fromAuth("org")`). 520 users, each with an organization of their own.

**A trial.** The organization has been left alone for at least 100 s. The user signs in and makes the organization the active one.
Then the clock starts: a new `EmberClient` asks for its token, subscribes, and the clock stops at the first value (**cold**). A second
new client does the same at once (**warm**). The difference of the two medians is the **cold penalty**.

**On and off** are the same requests to the same version of the Worker, and the app's own mapping tells them apart: `ember.claims`
gives a claim `warmOrg` (the active organization) to the users of the group "on" only, and `prewarm: { org: "warmOrg" }` maps the shard
to that claim. A token of the group "off" names no shard to wake. The two groups take turns: 20 blocks, each with its share of every
combination in a shuffled order.

**Two clients**, because they differ in what they know:

| Client | How it finds its shard | What to expect |
|---|---|---|
| **unknown** | from the token's claim (`fromAuth`), so nothing reaches the shard before the token is there | the wake runs while the token travels back and the query comes in |
| **known** | the app names it, so the socket opens during the token request and wakes the shard by itself | **no gain is a valid result** |

The trials run one at a time.

**Pass rules.** A failed rule is a result: it is reported with its cause, and the experiment ends.

| # | Question | Passes when |
|---|---|---|
| 1a | Does the unknown client gain? | the median of the cold times is lower with the pre-warm, with the whole 95 % bootstrap interval of the difference above 0 |
| 1b | Is its cold penalty at most half of the one without the pre-warm? | the whole 95 % interval of (penalty with it − half of the penalty without it) is at or under 0. All above 0: it is more than half. Across 0: **undecided**, reported as not shown |
| 2 | Does the known client lose? | the 95 % interval of the difference is not all on the slower side |
| 3 | Does the token request take longer? | the median is less than 10 ms longer, or the 95 % interval of the difference has 0 in it |

**Trials: 200 for each half of the unknown client, 60 for each half of the known one.** Simulated before the run, with the times of an
earlier harness that also opened new clients from here (cold 944 ms at the median and 1,254 at p95, awake 839 and 1,028: a penalty of
105 ms). How often rule 1b would pass, by what is really left of those 105 ms:

| Trials per half | 0 ms left | 10 | 20 | 30 | 40 |
|---|---|---|---|---|---|
| 60 | 96 % | 87 % | 76 % | 51 % | 16 % |
| 120 | 100 % | 99 % | 93 % | 81 % | 29 % |
| **200** | 100 % | 100 % | 100 % | 84 % | 44 % |
| 240 | 100 % | 100 % | 100 % | 96 % | 57 % |

(100 simulated runs for each number, so give or take 10 points; the times are drawn from a skewed distribution.) With 60, a true
answer of "a fifth is left" would come out as undecided one time in four. If the spread is a third of the earlier one, 60 would do. A
penalty that really is near half stays undecided with any of these. The known client's rule asks only for the sign of a loss: 60 trials
show one of some 60 ms or more, not a smaller one.

Reported, not gates: p50, p95, minimum and maximum of every combination, the sign-ins' own times, and where the requests came in.
Every trial is kept raw.

**Invalid**, not passed and not failed: a request fails or answers something else than the 20 rows; in any combination fewer than 90 % of
the shards were asleep (told by the object's own counter: an instance that has not written the setup's rows is a new one); with the
pre-warm on, fewer than 95 % of the unknown client's sleeping shards were woken by the Worker (the object's `prewarms` counter); with it off, any did. One more
attempt at most, after the cause is fixed in the harness and checked locally.

**The first attempt was invalid, before any trial** ([`evidence/prewarm-shipped-r30-attempt-1.json`](evidence/prewarm-shipped-r30-attempt-1.json)).
The setup began 1.4 s after the deploy, and one of its requests got a 404 page of Cloudflare's own: a new `workers.dev` name is served
in some places before others. It was torn down at once. The driver now waits, before the setup, until the address has answered every
probe for a minute. The rules, the trials and the app are the same, and no request of the setup or of a trial is ever sent again.

**What it cannot say.** All requests come from one place in South America and all shards are in eastern North America. A wake is
hidden at most for as long as the token's answer and the query travel: a user close to the shard gains less than this run shows.

**Rows written.** From the local run, an organization's shard writes 124 rows with its first boot and its 20 notes: 64,000 for 520. The
Auth object's users, sessions and organizations and the shard catalog are not counted locally: at a generous 200 for each organization,
104,000. **Expected: under 170,000**, a sixth of the limit for a run. Cloudflare's own count is read before the teardown.

**Resources and cleanup inventory.** A fresh random `<r>` per run. The driver refuses to start if any `ember-bench-prewarm-*` resource
exists, and it only ever deletes names that start with this run's own prefix. Other checks' resources (`ember-bench-bip-*` and the like) are
not its own: it neither counts nor touches them.

| Resource | Name | Deleted by |
|---|---|---|
| Worker, with its Durable Object namespaces | `ember-bench-prewarm-<r>-run` | `ember destroy` |
| Queues, if the deploy creates any | `ember-bench-prewarm-<r>-run-*` | `ember destroy` |
| R2 buckets, if the deploy creates any | `ember-bench-prewarm-<r>-run-*` | `ember destroy` |
| D1 database: this run's own registry, so the account's is not touched | `ember-bench-prewarm-<r>-registry` | the driver, by id |

No dashboard, no custom domain, no analytics dataset, no new paid resource type. The real list is read from the account after the
deploy, before any trial, and written to the evidence. The teardown runs after a failure, an error or a signal too, and it is verified
by listing Workers, queues, buckets, databases and namespaces.

**Duration and cost.** About 45 minutes and one `ember deploy`: the trials run one at a time. At list price: 170,000 rows written are $0.17, and
some 12,000 requests, their duration and the rows read a few cents. **Under $0.25.**

**Local check.** `prewarm-shipped.ts local` runs the same trials against `ember dev`, 5 for each combination
([`evidence/prewarm-shipped-r30-local.json`](evidence/prewarm-shipped-r30-local.json)): all shards were asleep, the unknown client's were
woken in every trial with the pre-warm and in none without it. Its times are not judged.
