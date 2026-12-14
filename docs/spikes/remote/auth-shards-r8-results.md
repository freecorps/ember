# R8's first remote run: results and diagnosis (issue #250, D-74, D-104)

The first remote run of [`auth-shards-r8.md`](auth-shards-r8.md)'s harness, on the FreeCorps Cloudflare account, on
2026-12-14: N = 1, then N = 8, 40,000 seeded users each (D-103), Durable Objects placed in `enam`. Everything was
torn down and the teardown verified after each run. Evidence: `evidence/auth-r8-n1*.json`, `evidence/auth-r8-n8.json`,
their logs, and `evidence/auth-r8-analysis.json`.

**Verdict under D-104: "does not scale".** T8 = 1,456.8 ok/s against T1 = 405.1 ok/s: 3.6×, efficiency 45 %, below
the 6× bar. That verdict stands as measured. The diagnosis below finds that two of the eight shards ran about 2×
slower from their first second, and that the load generator turned those two shards into a limit on all eight. It
finds no cause in the product code. A re-run under a fixed harness follows (D-107, below); its result is published
next to this one, whatever it is.

## Numbers

| | N = 1 | N = 8 |
|---|---|---|
| Best throughput | T1 = 405.1 ok/s, saturated (u = 0.4: 405.1 of 438.3 offered) | 876.1 of 876.7 served at u = 0.8 |
| Verdict step (u = 2.35, 2,576.5 ops/s offered; 2,430.6 required) | — | 1,456.8 ok/s served (56.5 %), 0 errors, the rest skipped by the load generator |
| Per-op scaling, fixed steps | — | `gs` 4.9×, `r` 5.0×, `si` 3.7×, `su` 3.4×, `lk` 5.1×, `se` 5.2× |
| Shard CPU at saturation | 0.69 CPU-s/s | shards 0 and 7: 0.75–0.76; shards 1–6: 0.35–0.40 |
| Rows written (incl. seed) | 551k | 775k |
| Cost (list prices) | $0.61 (plus $0.54 for the first attempt) | ≈ $0.95 |

**Rows per seeded user: 12 at N = 1 and 16 at N = 8**, as measured locally before the run (D-103): 480,000 and
640,000 rows for 40,000 users, from Cloudflare's per-object counters read after the run (`seedRowsSettled` in the
analysis). The harness's own reading during the N = 8 run says 2.02 (`rowsPerSeededUser`, and the N = 8 log): it was
taken while only one shard's seed minute had reached the counters. The harness now waits until every shard has
reported. The same lag means the budget checks during seeding read 0 rows from the counters: the hard stop held there
on the harness's estimate of the rows ahead, not on counters. The first reading after the seed (642,896 rows at N = 8)
was on counters and within the plan.

**Errors in Cloudflare's invocation counts.** `analytics.authInvocations` (Cloudflare's per-minute Durable Object
invocations, `durableObjectsInvocationsAdaptiveGroups`) shows `errors` in many minutes: 48,942 of 158,057 at N = 1 and
48,560 of 263,079 at N = 8. They are not failed requests:

- The load generator recorded 0 failed requests in every fixed step at both N, and every Auth op's response was
  checked (status and body) before it counted as ok.
- The errors follow the op, not the load: every invocation in the `gs`, `r` and `su` minutes, about a third in the
  `si` minutes, none in the `lk` and `se` minutes, the same at both N.
- Queried again after the run with the `status` and `type` dimensions, Cloudflare's sample (it returned the N = 8
  namespace only, 27,760 invocations; none for N = 1's) has one non-success status: `clientDisconnected` on `jsrpc`
  invocations, 4,984 of them, and no exception, CPU or memory limit.
- So they are RPC invocations that Cloudflare ends as `clientDisconnected`: the calling Worker finished before the
  Durable Object's side of the call was closed. The requests themselves were served. Why those ops' RPCs end that way
  is not established here. The next run records the `status` dimension (D-107), and the result is reported there.

The first N = 1 attempt ended 41 minutes in on an expired OAuth token (a 401 from the Durable Objects namespace
list). Its teardown was verified. Its evidence is kept as `evidence/auth-r8-n1-attempt1*`. The harness now refreshes
the token every 10 minutes and on any 401; the N = 8 run needed one refresh, handled.

## Diagnosis

An independent investigation read the evidence and ran one local experiment (Miniflare, the bench app as built,
8,000 users, N = 1, 8, 1, 8 under the heavy lock). "Measured" means read from the evidence or the local run;
"inferred" means derived from it by a stated model.

**1. Two shards ran about 2× slower, from the first boot (measured).**

- Shards 0 and 7 spent 2.0× and 2.14× the CPU of shards 1–6 per unit of work, in every kind of work: the first boot
  (the same 164 rows written and 794 read: 212 ms against 91–109 ms), the seed import (the same ≈ 80k rows per
  shard, 640k in all),
  all six ops, and the feed reads behind `gsW`/`rW`.
- The excess is multiplicative: over the 74 minutes where all eight shards were active, shard 0 ≈ 2.00 × the mean of
  shards 1–6 and shard 7 ≈ 2.14 ×, with no positive constant term. A background loop on those shards would show one.
- The work itself was equal. Requests per shard (Cloudflare's invocation counts) are proportional to the ops each
  shard served, and rows read and written per op are the same on every shard.
- That includes `lk`, a single `SELECT … JOIN` by session id on the shard the id names, with no limiter, directory,
  pad or Better Auth on its path: it costs 1.7–2.2× more on shards 0 and 7 too.

**2. Nothing in the code singles out shards 0 and 7 (measured locally, and by the balanced counts above).**

- Shard 0's roles (the legacy name, the replica source, the boot record that shards k > 0 read once) run at boot or
  never in this mix. None could make shard 7 slow.
- Keyed placements (the directory, the limiter buckets, A18's pad) follow per-request keys and would show as extra
  requests and rows on their target. None shows.
- Locally, at N = 8, `lookupSession` costs the same on every shard (9.0–10.0 µs per call in the Durable Object,
  shards 0 and 7 included).

**3. The cause is the platform (inferred, strong).**

- The eight shards ran in four colos, split 3/2/2/1 (measured: Cloudflare's per-colo request counts are 3/8, 2/8,
  2/8 and 1/8 of the total).
- A fit of per-colo requests against per-shard ops, over all 1,680 assignments, puts shards 0 and 7 together, alone,
  in one colo (P = 0.89). The N = 1 shard ran in the colo of two ordinary shards.
- The slow shards' non-CPU time per request was also about 2× N = 1's. The whole request path ran slower there, not
  only our JavaScript.
- Not measured: the colo of each object (the harness did not record it), and whether the cause is host speed or
  co-tenancy.

**4. The load generator coupled the shards (measured, mechanism derived).**

- Each load-generator agent allows 6 requests in flight and skips a tick when they are taken, whatever shard the tick
  would have named (`auth-r8/loadgen.ts`). Each agent draws users from all eight shards.
- At the verdict step the slow shards saturated (`gs` p50 64.5 ms, p95 4.6 s). Their queued requests filled every
  agent's slots, so the skips (45.6 % of ticks) fell on all eight shards alike.
- So every shard served about 182 ops/s, what shards 0 and 7 could serve, and 8 × 182 = 1,456.8. Shards 1–6 sat at
  half their CPU.
- Of the 1,119.7 ops/s not served, about 280 (25 %) are the two slow shards' own shortfall and about 840 (75 %) the
  coupling. The two slow shards alone, uncoupled, would still have failed the bar: about 2,296 ops/s, 5.67×.

**5. What N > 1 costs per op on an ordinary shard (measured).**

- The code that N > 1 adds per call (the router scope, the tag check) costs about 3 µs on `lookupSession` (7.0 →
  9.5 µs locally) and about +10 % on `/get-session` end to end.
- At matched per-shard rates (the ramp: N = 8 at u = 0.8 and N = 1 at u = 0.1, about 110 ops/s per shard each),
  an ordinary N = 8 shard spends 1.20× N = 1's CPU per mix op; at the verdict step's rate, 1.15×. That includes the
  costs the design plans for (A18's pad, the remote limiter `consume` and the directory on `si`/`su`).
- The fixed steps show more (1.36–1.41× on `gs`, `r`, `lk`) because each N = 8 shard gets 1/8 of the rate there,
  and fixed per-call costs weigh more at low rates (inferred; N = 1 shows the same trend along its ramp).

**6. Counterfactual (inferred).** Had shards 0 and 7 cost what shards 1–6 did, the verdict step would have served
about 100 % of 2,576.5 ops/s, 6.36× T1, "scales". The predicted ceiling is 6.6–7.2× T1. The margin is thin: the
hottest shard would need about 0.67 CPU-s/s against a knee of 0.69–0.75.

## D-107: what follows

- **This run's verdict stands** and is published as "does not scale (3.6×)".
- **No product change.** Nothing in `packages/auth` explains the 2×.
- **The harness is fixed, then N = 8 runs once more** (≈ $1.15, ≈ 0.85M rows):
  - the load generator's agents are partitioned by home shard, so a slow shard skips only its own ticks, and skips
    and latency are counted per shard;
  - every shard reports its CPU per unit of a fixed calibration workload, after the smoke and after the ramp, and its
    colo; the analysis names any shard over 1.4× the median;
  - the analysis compares N = 1 and N = 8 at matched per-shard rates;
  - the placement key is kept until the analysis is written, so placements can be recomputed.
- **Hosts are not re-drawn.** A slow host is a condition a real deployment meets too, so the re-run keeps whatever
  placement it gets and only reports it. If a slow shard fails the bar again, the owner decides whether D-104 needs a
  host-noise allowance, with the calibration's data.
- Both runs are published, in `docs/PERFORMANCE.md` and PLAN §9, with the re-run.
