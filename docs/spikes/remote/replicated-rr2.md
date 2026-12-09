# Replicated snapshots R-r2: the pull layout at 10,000 targets (issue #220)

**Status: run three times on Cloudflare (2026-12-09).** Run 1 was in D-78's shape, run 2 in D-79's (4 writes), and
run 3 in D-81's (2 writes, C2 only). **Verdict:**

> R-r2: **C1 met** (run 1: 0 push targets, so 0 RPCs from `global:main` to targets; `global:main` wrote 9 rows per
> write at 0 targets and at 10,100, on 5 of 5 plain turns each); **C2 met** (run 3, each read timed inside its poll
> action: **20,000 of 20,000 polled pairs within 35 s**, upper bound p50 / p99 / max 9.7 / 29.5 / **29.8 s**;
> subscribers 200 of 200, 9.7 / 14.5 / 14.6 s); **E1 met** (run 1: 9 rows per write and 525 R2 PUTs for ≈ 277 writes,
> at any target count; runs 2 and 3: 9 rows per write before any target, 5 of 5 each).

How C2 got there:
- **Run 1** could not show it, because of how reads were timed, not because a read was late. The upper bound used the
  end of the poll **action** (500 reads, up to ≈ 30 s), and every pair over 35 s has a lower bound ≤ 12.5 s.
- **Run 2** times each read inside its action, but its rows watch stopped the drive at 126 s, before any latency was
  computed. The analytics were ≈ 8 min behind, and the watch read the warm-up's rows landing late as the drive's rate.
- **Run 3** ran with that watch fixed (D-81: the drive's rate only from its own analytics minutes, the lag measured)
  and 2 writes. The analytics first had to catch up with the warm-up, and the planned rows had to fit under 0.95M.
  The run ended `ok`.

Evidence (counts, timings and SHA-256 digests only):
- run 1 (kept as recorded, renamed `-run1`): [`evidence/replicated-rr2-run1.json`](evidence/replicated-rr2-run1.json), log [`evidence/replicated-rr2-run1-log.txt`](evidence/replicated-rr2-run1-log.txt) (the
  JSON is byte-identical to what the run wrote: SHA-256
  `23df36ebf38c52ec79c0978ae3d71e67b652512b4e436d99a834688c4f81b5b5`; how to read its `rows` block, whose sampled
  fields read 0 on Cloudflare: [`evidence/replicated-rr2-run1.NOTE.md`](evidence/replicated-rr2-run1.NOTE.md));
- its teardown: [`evidence/replicated-rr2-run1-teardown.json`](evidence/replicated-rr2-run1-teardown.json), log [`evidence/replicated-rr2-run1-teardown-log.txt`](evidence/replicated-rr2-run1-teardown-log.txt);
- its usage from the account's analytics: [`evidence/replicated-rr2-run1-usage.json`](evidence/replicated-rr2-run1-usage.json); a note on the account's counts: [`evidence/replicated-rr2-run1-account-note.txt`](evidence/replicated-rr2-run1-account-note.txt);
- run 2: [`evidence/replicated-rr2-run2.json`](evidence/replicated-rr2-run2.json) (SHA-256
  `eb756523bb520d319f30cc61cc003a40cd0ad8c1a1f39ae761945c240d95545b`), log
  [`evidence/replicated-rr2-run2-log.txt`](evidence/replicated-rr2-run2-log.txt); its teardown and its usage read are in
  the JSON (`teardown`, `account`, `usage`); a second usage read 3 min after the teardown:
  [`evidence/replicated-rr2-run2-usage-after.json`](evidence/replicated-rr2-run2-usage-after.json);
- run 3: [`evidence/replicated-rr2-run3.json`](evidence/replicated-rr2-run3.json) (SHA-256
  `8014d37fe84c643113524a215117e58aeafdac49d9b382dcabc03ae46ce85451`), log
  [`evidence/replicated-rr2-run3-log.txt`](evidence/replicated-rr2-run3-log.txt); its teardown and usage read in the JSON;
  a second usage read 1 min after the teardown, equal to the run's own:
  [`evidence/replicated-rr2-run3-usage-after.json`](evidence/replicated-rr2-run3-usage-after.json);
- the dry run (Miniflare): [`evidence/replicated-rr2-fake.json`](evidence/replicated-rr2-fake.json), log [`evidence/replicated-rr2-fake-log.txt`](evidence/replicated-rr2-fake-log.txt).

R-r2 is the remote measurement that [`docs/design/replicated-snapshots.md`](../../design/replicated-snapshots.md)
§16 asks for once the pull layout is deployable (slice 3). It measures, on Cloudflare, what the workerd tests measure
at 5 and 50 targets:
- **C1:** with 10,000 targets, a write makes 0 RPCs to targets, and `global:main`'s rows written per write do not depend
  on the number of targets;
- **C2:** an active target sees a write within 35 s (p50, p99 and max), while a second writer keeps the publisher busy;
- **E1:** a write to a replicated table costs O(1) at the source.

## Change from the §16 plan (D-78)

§16 planned 20 writes with the second writer on the same group as the measured table. Measured on the dry run, that
shape writes ≈ 2.3M rows: every target's check (one per 25 s) became a catch-up of the noise writer's row (≈ 5 rows),
on top of ≈ 59 rows per target at its first boot. The bench envelope is ≈ 1M rows (the owner's rule; larger runs go to
#283), so the manager decided **D-78** (on #250):
- **`noise` is its own group:** replicated to a kind `n` that has no shard. The publisher still runs a turn every
  second (a delta PUT and a head CAS for `noise`'s group), which is what the second writer is for: the publish path's
  contention behind C2. Targets (kind `t`) catch up only on `rates`. A 55 s noise-only window before the first write
  checks that the noise group writes no row on targets.
- **5 `rates` writes**, 45 s apart, instead of 20: 50,000 polled latency samples and 500 from subscribers.
- 10,000 targets and 100 subscribers, as planned (C1 is stated at 10k). The caps follow the new plan (twice it).

## Run it

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts --fake     # Miniflare, no account call
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts run        # remote: heavy lock, deploy, drive, destroy
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts teardown   # tears down the run in the state file (own evidence files)
bun test docs/spikes/remote/scripts/replicated-rr2-lib.test.ts                                     # the harness's pure helpers
```

## What it does

1. **Deploy.** A tiny app (shard kinds `t` and `n`; `.replicated()` tables `rates` to `t` and `noise` to `n`, one row
   each) deployed with the CLI's own `deploy()`, registry off. A Worker-creating deploy with replicated tables is a new
   environment, so the deploy itself creates the bucket `ember-bench-rr2-<run>-replicas` and binds it with
   `EMBER_REPLICAS_LAYOUT=pull`: the run also exercises slice 3's new-environment path (it did: "pull layout (new
   environment)", bucket created). The dry run serves the CLI's build on Miniflare with a local bucket and the same
   two bindings.
2. **Warm.** Every target `t:0` … `t:9999` is read once (its first check loads the snapshot). 100 more targets each
   get a live WebSocket subscription to `rr2:sub` and nothing else (D-55: their alarm keeps them checking).
3. **Drive.** A driver reads every active target through `rr2:poll` actions (500 targets per action, 32
   `ctx.onShard(t).runQuery` at a time), all 20 actions of a round at once, a round every 5 s at most; a second writer
   writes `noise` once per second. First the noise-only window (55 s), then 5 writes of `rates`, 45 s apart.
4. **Latency.** A polled target's latency for a write is an **upper bound**: the end of the first read holding it,
   less the write's acknowledgement. The first run took the end of the poll action that read it (the action's answer
   arriving at the client); the harness now has each read's own end (`readWindow`). The **lower bound** is the start
   of the read before it (which did not hold the write), less the acknowledgement; the gap between the two is what the
   polling adds (the poll period plus, in the first run, the action's own duration). A subscriber's latency is the
   arrival of the first result holding the write: its own push, with no poll term.
5. **Costs.** `global:main`'s rows written per `rates` write: single writes between quiet reads of the admin
   `inspect` counters, 5 at 0 targets and 5 at the end with 10,100; a turn that merged (past 64 deltas) is told apart
   from a plain one by the group's delta count and reported apart (`c1Rows`). The push targets `global:main` holds
   (`GET /api/_ember/replicas`): 0, so there is nothing to deliver to (the runtime counts deliveries only in tests).
6. **Rows envelope.** A watch every minute projects the rows written to the planned end and stops the drive past 1M.
7. **Teardown** in `finally` (and on SIGINT): `ember destroy`, then the replicas bucket emptied and deleted (`ember
   destroy` sends only the bucket's DELETE, which R2 refuses while it holds objects: #375), then the account's Workers,
   R2 buckets, DO namespaces and queues listed (every page): nothing named `ember-bench-rr2-<run>*` may remain, and
   the account totals (counts) are recorded before and after. Then the usage, from the account's analytics.

**Account and scope.** The run uses the account `ember deploy` resolves for the generated project, which names none:
`CLOUDFLARE_ACCOUNT_ID`, else the token's only account (one, checked before the run); a token that reaches several
accounts without `CLOUDFLARE_ACCOUNT_ID` is refused. It deploys to `*.workers.dev` only: it reads or writes no zone,
DNS record, route or custom domain (D-66). It creates only resources named `ember-bench-rr2-<run>*` (the Worker, its
Durable Objects and the replicas bucket). The analytics reads use account-level datasets.

## Run 1 (remote, 2026-12-09, run `r84c21`, 13:41:50–14:00:58 UTC, then the teardown until 14:06:13)

| | |
|---|---|
| Deploy | new environment, pull layout chosen, bucket created by the deploy |
| Warm-up | 10,000 targets in 649 s (0 failed reads) |
| **C1:** push targets in `global:main` | **0** (layout `pull`): 0 RPCs from `global:main` to targets |
| **C1/E1:** `global:main` rows written per write, 0 targets / 10,100 | **9, 9, 9, 9, 9 / 9, 9, 9, 9, 9** (all plain turns; equal) |
| Noise-only window (55 s, every target checked ≥ twice) | **0** rows on targets (analytics: ≈ 0 for the window; the sampled counters below) |
| Rows on targets per `rates` write | ≈ 40,600 (≈ 4 per target, as the dry run's 4) |
| **C2, polled:** pairs seen / missed / failed reads | 50,000 / 0 / 0 |
| C2, polled, upper bound p50 / p99 / max | 15.7 s / 27.8 s / **42.5 s**; 49,979 of 50,000 within 35 s |
| C2, polled, lower bound p50 / p99 / max | 0 s / 3.7 s / 12.5 s |
| Polling's share (upper − lower) p50 / p99 / max | 15.7 s / 24.1 s / 30.3 s |
| **C2, subscribers:** pairs seen / missed; p50 / p99 / max | 500 / 0; 17.0 s / 27.9 s / **28.2 s** (500 of 500 within 35 s) |
| Noise writes (one per second) | 260 |
| Driver cadence | 480 poll actions in 308 s: a round every ≈ 12.8 s, not 5 s (each 500-read action took up to ≈ 30 s) |
| Budget used (caps) | 308 s of 560 s, 480 of 2,240 poll actions, 0 of 28,001 failed reads; rows: see below |
| Teardown | 0 Workers, 0 R2 buckets, 0 DO namespaces, 0 queues named `ember-bench-rr2-r84c21*` left; 253 bucket objects deleted |
| Account totals before / after (Workers, R2 buckets, DO namespaces, queues) | 27, 9, 17, 6 / 28, 9, 17, 6 (the extra Worker is not this run's: its own count is 0; other sessions use the account) |

**Rows written and cost** ([`evidence/replicated-rr2-run1-usage.json`](evidence/replicated-rr2-run1-usage.json), the account's
analytics for the run's two DO namespaces, at list price with no monthly allowance left):

| | Estimate (before the run) | Actual |
|---|---|---|
| Rows written | ≈ 0.80M ($0.80) | **974,267** ($0.97): ≈ 731k at the targets' first boots (≈ 73 each), ≈ 203k for the 5 writes, ≈ 33k in `global:main`, ≈ 7k subscribers' boots |
| DO requests | ≈ 0.58M ($0.09) | 262,864 ($0.04): the driver ran a round every ≈ 12.8 s, not 5 s |
| DO duration | ≈ 1.4k–13k GB-s ($0.02–0.17) | 35,006 active s ≈ 4,376 GB-s ($0.05) |
| Rows read | n/a | 30.7M ($0.03) |
| R2 class A / class B | ≈ 700 / ≤ 0.7M ($0.25 at most) | 528 / 10,370 ($0.006): the Cache API served the heads and deltas (R-r1) |
| Workers requests | ≈ 2k | ≈ 1,000 by the client's count (the dataset returned no row for the deleted script) |
| **Total** | **≈ $1.0–1.3** | **≈ $1.11** |

The rows came in at 974k, inside the ≈ 1M envelope but over the 0.80M estimate: a target's first boot writes ≈ 73 rows
on Cloudflare against 59 on Miniflare. `global:main`'s ≈ 30k rows during the warm-up are the shard catalog's
registrations (each new target's `registerShard`, a target-to-`global:main` RPC, O(1) per shard lifetime, #218), not
replication; its rows per replicated write stayed at 9 throughout.

**C2's reading.** The subscribers' latencies, exact (their own push arrives), stay under 28.2 s: the bound's shape
(§6.7: a check at most `S` = 25 s after the publish, plus the head's age, the debounce and the publish) under a
publisher running a turn every second. The polled targets' upper bounds include the poll: a round every ≈ 12.8 s and,
in this run, the whole action's duration (up to ≈ 30 s), since each of an action's 500 reads was given the action's
end. Their lower bounds never pass 12.5 s. So no read was seen late, but the run cannot show the 21 pairs whose upper
bound passed 35 s were within it: C2 is **not met as measured** for polled targets.

## Run 2 (remote, 2026-12-09, run `r84c21` again, 15:35:09–15:56:25 UTC, then the teardown until 15:58:41)

D-79's shape: 4 `rates` writes 45 s apart, `POLL_CHUNK` 200 (50 actions a round), each read timed inside its action,
the rows watch fed by the account's analytics with a gate before the drive, the boot floor at 73 rows. The harness was
commit `8a4a5d0d` (the run's checkout, `e89f7693`, adds only the dry run's evidence). The run id came from the state
file, as run 1's did: before the run the account held 0 resources of that name.

| | |
|---|---|
| Deploy | new environment, pull layout chosen, bucket created by the deploy |
| **C1/E1:** `global:main` rows written per write, 0 targets | **9, 9, 9, 9, 9** (plain turns); the 10,100-target samples come after the drive and were not reached |
| Warm-up | 10,000 targets in 672 s (0 failed reads) |
| Gate (the analytics must show ≥ 25 % of the warm-up's 730k rows) | passed after 375 s: 256,809 rows shown, ≈ 35 % of what the warm-up had written by then |
| Noise-only window | 15:54:27–15:55:22; the analytics show 508 rows in its first minute (≈ 0 per target) |
| Writes | 1 at 15:55:22, 2 at 15:56:07; then the stop |
| Rows watch | +62 s: analytics 336,503, projection 737,775; +126 s: analytics 676,522, projection **2,234,127 > 1,000,000**: **budget stop** |
| Outcome | `stopped`; C2 not computed (the stop comes before the latencies), C1's 10,100-target samples not taken |
| Teardown | verified: 0 Workers, 0 R2 buckets, 0 DO namespaces, 0 queues named `ember-bench-rr2-r84c21*` left; 111 bucket objects deleted |
| Account totals before / after (Workers, R2 buckets, DO namespaces, queues) | 28, 9, 17, 6 / 28, 9, 17, 6 |

**Usage** (the run's own read after its teardown, `usage` in the JSON: `durableObjectsPeriodicGroups` and
`durableObjectsInvocationsAdaptiveGroups` for the run's two namespaces, `r2OperationsAdaptiveGroups` for its bucket; list
price, no allowance left):

| | Actual |
|---|---|
| Rows written | **828,677** ($0.83): Shard 828,669, System 8 |
| DO requests | 217,285 (3 errors) ($0.03) |
| DO duration | 28,161 active s ≈ 3,520 GB-s ($0.04) |
| Rows read | 5.0M ($0.005) |
| R2 class A / class B / free | 227 / 4,899 / 24 |
| **Total** | **$0.91** |

Rows written per minute (`usage.rowsWrittenPerMinute`): 63–67k a minute through the warm-up (15:37–15:47, ≈ 737k in
all, ≈ 73 per target as in run 1), 0 from 15:49 to 15:53, 508 at 15:54 (the noise-only window), **80,885 at 15:55**
(write 1, ≈ 8 per target), 495 at 15:56 (write 2 at 15:56:07: the drive stopped 18 s later and a target pulls only when
read, so few pulled it). The second read, 3 min after the teardown (`-run2-usage-after.json`), gives 806,690 rows. Its
per-minute values are multiples of 10 or 730, as if sampled, and it matched 1 namespace, not 2: the System
namespace's 8 rows were not in it. The script refused the expected count of 2 and was run again with 1. The run's own
read is the figure.

**Why the watch stopped.** Between its two checks the analytics went from 336,503 to 676,522 rows: +340k in 63 s.
Those were the warm-up's minutes (15:37–15:48) arriving late: the per-minute read shows the drive itself wrote
≈ 81k by then. The watch takes the rate between two checks as the drive's rate and extrapolates it over the time left
plus a 3 min lag allowance. The analytics were in fact ≈ 8 min behind: at the gate, 6 min after the warm-up ended,
they showed 256,809 of its ≈ 737k rows. So the 2.23M projection was the backlog, not the drive.

**Would the run have stayed under 1M?** Not certainly, by what was known then. Run 1's writes averaged ≈ 40.6k rows
(≈ 4 per target), while run 2's first write showed 80,885 in its minute (≈ 8 per target). The full run would have
written ≈ 737k + ≈ 33k in `global:main` + ≈ 7k for the subscribers' boots + 4 writes at 40–81k, so ≈ 0.94–1.10M. The
stop came for the wrong reason, but the run's shape had no margin left under the envelope.

Run 3 reads that 80,885 differently. Its sampled targets read 4 rows per target per write (20 of 20; the counters
worked this time), yet the analytics put both of its writes' rows, 16:31:31 and 16:32:16, in one minute: 80,971 at
16:31, 735 at 16:32. An analytics minute is not a write's minute. Run 2's 80,885 most likely held both of its writes
(write 2 at 15:56:07, then 18 s of polling of every target) at ≈ 4 per target each.

## Run 3 (remote, 2026-12-09, run `r84c21` again, 16:14:26–16:33:05 UTC, then the teardown until 16:36:05)

D-81's shape: C2 only.
- **Scale:** 10,000 targets and 100 subscribers. **Drive:** 2 `rates` writes 45 s apart, `POLL_CHUNK` 200, each read
  timed inside its action, after the 55 s noise-only window.
- **C1:** no C1 samples at 10,100 targets (run 1's stand, and they cost target applies). The 0-target check before any
  target stays: it writes only `global:main`'s rows.
- **Watch:** the drive's rate from its own analytics minutes, the lag measured.
- **Gate and fit:** the gate waits until the analytics have caught up with the warm-up. The fit is the warm-up + 2 ×
  80,885 rows with 10 % on the writes, ≤ 0.95M.
- **Harness:** commit `28174dfd` (the checkout, `c066263c`, adds only the dry run's evidence). The SIGINT fix
  (`275f3463`, `markInterrupted`) landed while the run was going; the run received no SIGINT, so the old handler never
  ran and the evidence carries no `interrupted`.

| | |
|---|---|
| Deploy | new environment, pull layout chosen, bucket created by the deploy |
| **E1:** `global:main` rows written per write, 0 targets | **9, 9, 9, 9, 9** (plain turns) |
| Warm-up | 10,000 targets in 710 s (0 failed reads) |
| Gate | caught up after 126 s (15 minutes shown); the warm-up's rows: **768,616** |
| Fit | 768,616 + 2 × 80,885 × 1.1 = **946,563 ≤ 950,000**: drive |
| Noise-only window (55 s) | 0 rows per sampled target (20 of 20); the analytics show 472 rows in its minute |
| Writes | 16:31:31 and 16:32:16 |
| Rows watch | lag measured 30 s and 32 s; no drive minute visible during the 157 s drive, so it held the fit's 946,563: no stop |
| **C2, polled:** pairs seen / missed / failed reads | **20,000 / 0 / 0** |
| **C2, polled, upper bound p50 / p99 / max** | **9.7 s / 29.5 s / 29.8 s; 20,000 of 20,000 within 35 s** |
| C2, polled, lower bound p50 / p99 / max | 4.0 s / 23.9 s / 24.0 s |
| Polling's share (upper − lower) p50 / p99 / max | 5.5 s / 6.2 s / 7.0 s |
| **C2, subscribers:** pairs seen / missed; p50 / p99 / max | **200 / 0; 9.7 s / 14.5 s / 14.6 s** (200 of 200 within 35 s) |
| Driver | 26 rounds, one every 6.0 s; poll actions (200 reads) p50 / p99 / max 4.8 / 8.2 / 22.1 s |
| Noise writes (one per second) | 133 |
| Rows on targets per `rates` write | 4 per target (sampled counters, 20 of 20; ≈ 81.7k for the 2 writes in the analytics) |
| Outcome | **`ok`**, teardown verified |
| Teardown | 0 Workers, 0 R2 buckets, 0 DO namespaces, 0 queues named `ember-bench-rr2-r84c21*` left; 140 bucket objects deleted |
| Account totals before / after (Workers, R2 buckets, DO namespaces, queues) | 28, 9, 17, 6 / 28, 9, 17, 6 |

**C2's reading.** Every polled pair's upper bound is the end of the first read holding the write, less the write's
acknowledgement, now per read. All 20,000 are within 35 s; the slowest is 29.8 s. The bound's shape (§6.7) allows 33 s
at the defaults: a check at most `S` = 25 s after the publish, plus the head's age, the debounce and the publish. Every
lower bound is within 24.0 s, and the polling adds 5.5–7.0 s. The subscribers, exact, stay within 14.6 s.

**Usage** (the run's own read after its teardown, `usage` in the JSON; a second read a minute later,
`-run3-usage-after.json`, gives the same 850,794 rows and 2 of 2 namespaces; list price, no allowance left):

| | Fit (planned) | Actual |
|---|---|---|
| Rows written | ≤ 946,563 | **850,794** ($0.85): Shard 850,786, System 8; warm-up 768,616, the drive ≈ 82k |
| DO requests | | 281,961 (3 errors) ($0.04) |
| DO duration | | 35,467 active s ≈ 4,433 GB-s ($0.06) |
| Rows read | | 6.3M ($0.006) |
| R2 class A / class B / free | | 291 / 4,143 / 41 |
| **Total** | ≈ $1 | **$0.96** |

## Harness findings (fixed in the PR, with tests in `replicated-rr2-lib.test.ts`)

Before the run (dry runs on main):
- **C1's comparison was confounded by merges.** Main's dry run read 9 rows per write at 0 targets and 13 at the end:
  past 64 deltas the publisher merges the oldest in some turns, so a single write's rows depend on where the merge
  cadence falls. Now 5 samples per end between quiet reads, merge turns told apart (`c1Rows`).
- **The teardown could not delete the replicas bucket** (R2 refuses a non-empty bucket, and `ember destroy` sends only
  its DELETE: #375). The teardown empties it, then deletes it.
- **Listings followed only the first page**, and nothing recorded the account's totals: every page now, counts before
  and after.
- **A rows-envelope stop**, the dry run holding the heavy lock, no run id or admin token shared between runs, polled
  lower bounds, usage from the analytics.

From the run:
- **An expired token failed the in-run teardown.** The run resolved the cached wrangler OAuth token (valid an hour)
  with ≈ 19 min left; it expired at ≈ 14:00, and every API call of the teardown failed ("listing the account's Workers
  failed"), so the script stopped before its usage read. The `teardown` mode, a minute later with a fresh token,
  removed everything (verified). Now every Cloudflare request after the deploy (teardown, listings, the analytics,
  the usage read and `replicated-rr2-usage.ts`) takes the token from one place at the moment it is sent
  (`TokenSource` + `tokenFetch`): resolved again every minute and right after a 401/403, so an expiry costs one
  refused request (a test expires the first token mid-teardown). Review fixes with it: `emptyBucket` refuses any bucket
  but an R-r2 run's replicas bucket before a request (`^ember-bench-rr2-[a-z0-9]+-replicas$`) and checks its deadline
  before each listing; R2 operations are classed per [R2's pricing](https://developers.cloudflare.com/r2/pricing/)
  (DeleteObject and DeleteBucket are free; run 1's 528 class A / 10,370 class B stand); one minute window serves every
  analytics query; a GraphQL answer carrying any error is a failed read, never partial totals; the usage script refuses
  when the namespaces it matches are not the expected count (2).
- **The `teardown` mode overwrote the run's evidence** and did not redact the account id (R2's "bucket not empty"
  message carries it). It writes its own files now, and the scrub removes any 32-hex id (`scrub`); the run's files
  were restored from a copy, the teardown's scrubbed.
- **The polled upper bound was per action, not per read** (C2 above). The action now returns each read's start and end
  offsets and its own duration; the client places each read without trusting the server's clock (`readWindow`).
- **The rows watch was blind on Cloudflare.** The sampled targets' `inspect` counters read 0 there (in-memory, per
  instance; the Miniflare dry run read them). So run 1's `rows` block in `replicated-rr2-run1.json`
  (`perRatesWritePerTarget`, `perTargetAtWarm`, `perTargetAtEnd`: all 0) is not a measurement of the targets' rows:
  those fields are blind there. The targets' rows above (≈ 73 at boot, ≈ 4 per target per `rates` write, 0 in the
  noise-only window) come from the account's analytics, `durableObjectsPeriodicGroups.sum.rowsWritten`, transcribed in
  `replicated-rr2-run1-usage.json` as `shardPerMinute` and summed by phase in `phases`. Run 2's `rows` block carries
  that analytics figure with its source (`rows.analytics`) and labels the sampled ones as per-instance counters. The
  watch therefore projected only the boot floor and `global:main`'s rows, ≤ 691k, while the run wrote 974k. It now
  reads the run's namespaces' rows from the analytics every minute (with 3 min of lag allowance; 2 checks in a row
  without them stop the drive), a gate before the drive waits until the analytics show the warm-up's rows (or stops
  the run rather than drive blind), and the boot floor is Cloudflare's 73.
- **The analytics drop a deleted namespace's rows** some minutes after its deletion (there 6 min after, gone 20 min
  after). The usage here comes from a read at 14:07–14:09 UTC; `replicated-rr2-usage.ts` says to run it at once.

## From run 2, fixed for run 3 (D-81, with tests)

- **The rows watch read the warm-up's backlog as the drive's rate** (run 2's stop). It now takes the drive's rate only
  from analytics minutes that start at or after the drive's start, without the latest (possibly filling) minute. It
  measures the lag from the latest minute present (run 2: ≈ 8 min; run 3: 30 s) and holds its estimate (at first the
  fit's planned rows) until a drive minute is visible. Fixtures: run 2's backlog does not stop it; a real over-rate
  does.
- **The gate waits until the analytics have caught up with the warm-up** (a minute after its last present), so the fit
  uses measured rows. **The fit** is the warm-up (the larger of the measured rows and 73 × every target) + 2 × the
  worse of 80,885 or 8 per target, with 10 % on the writes, ≤ 0.95M; otherwise the run stops before driving. The 1M
  hard stop stays above it.
- **A stop records the latencies of the writes already made** (`endDrive`, `partial: true`) before throwing.
- **SIGINT keeps the outcome already recorded** (`markInterrupted`): a budget stop's or an error's stands, and the
  interrupt is recorded apart.

## The dry run (Miniflare)

40 active targets, 4 subscribers, 3 writes 40 s apart after the 55 s noise-only window, noise once per second; same
code path as the remote run. Its timings are a laptop's and say nothing about Cloudflare. Result (2026-12-09,
`evidence/replicated-rr2-fake.json`):

| | |
|---|---|
| C1/E1: `global:main` rows written per write, 0 targets / 40 | 9, 9, 9 / 9, 9, 9 (plain turns, equal) |
| Noise-only window: rows per sampled target | 0 (8 of 8) |
| Rows per `rates` write per target | 4 |
| C2: pairs seen / missed / failed reads | 120 / 0 / 0 |
| C2: polled upper bound p50 / p99 / max | 15.1 s / 20.1 s / 20.1 s (each read timed inside its action; lower bound max 15.1 s) |
| Driver | a round every 5.0 s, actions 12–22 ms |
| Subscribers: pairs seen / missed, p50 / max | 12 / 0, 15.0 s / 20.2 s |
| Fit before the drive | 269,768 planned (the margin on the writes) |
| Outcome | `ok` (on run 3's harness, `28174dfd`) |
