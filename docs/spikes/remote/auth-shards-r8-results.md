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

## Re-run, attempt 1 (aborted)

The N = 8 re-run under D-107's harness ([#423](https://github.com/freecorps/ember/pull/423)) started on 2026-12-14 at
06:09 UTC. Seeding (40,000 users) and the first seven fixed steps completed. At 07:03:59 the abort rule "> 1 % of a
step's ticks lagged by the agents themselves" stopped it in `rW`. The analytics were read, the placements recorded,
and the teardown verified (no `ember-bench-*` resource left). Cost: ≈ 0.67M rows written, ≈ $0.74. The product code
was the same as run 1's: `git log db16f170..567b7111 -- packages/` shows only harness changes. Evidence:
`evidence/auth-r8-n8-run2-attempt1.json` and `-attempt1-log.txt` (see the plan's "Evidence" for how they were
recovered). There is no verdict and no N = 8 number from this attempt.

| Step | ok | failed | skipped | lagged | p50 / p99 (ms) |
|---|---|---|---|---|---|
| `gs` | 10,205 | 0 | 0 | 0 | 42.5 / 84.5 |
| `r` | 10,205 | 0 | 0 | 0 | 36.5 / 79.5 |
| `si` | 1,705 | 0 | 0 | 0 | 251.5 / 342.5 |
| `su` | 680 | 0 | 0 | 0 | 199.5 / 427.5 |
| `lk` | 25,510 | 0 | 0 | 0 | 34.5 / 77.5 |
| `se` | 25,387 | **15** (12 × `500 error code: 1101`, 3 × `401 invalid token`) | 103 (shards 0: 47, 4: 7, 5: 49) | 0 | 49.5 / 142.5 |
| `gsW` | 10,204 | 0 | 0 | 0 | 4.5 / 8.5 |
| `rW` (aborted) | 9,091 | 0 | 1,111 (all shard 3) | **1,116** of 10,202 | 5.5 / 10.5 |

`rW`'s numbers come from the log. The harness threw before saving the step, so the JSON has no `steps.rW`. It now
saves an aborted step first (`abortedSteps`).

### The `se` failures (15, not an abort rule)

A fixed step's errors are recorded, not stopped on. Under D-104, a verdict needs 0 errors only at the verdict step.
13 of the 15 failures fell on the sessions homed on Auth shards 0, 4 and 5 (4, 6 and 3; shards 2 and 6 had one each).
The same three shards had every skip, and a p99 of 354–394 ms against 100–128 ms on the others.

**The 401s × 3: most likely, the Auth Durable Object's `lookupSession` RPC threw, and the Worker's `verify` turned the
throw into "invalid token" (inferred, the mechanism reproduced).**

- A sensitive check (`fn: "bench:check"`) asks the session store: `fromSession` → `lookupSession` on the session's
  home. `lookupSession` throws on a router failure or a reset object; it never returns null for those. The
  runtime's `verify` (`packages/runtime/src/worker.ts`) catches every exception and returns null, which answers
  401 `unauthenticated`, "invalid token".
- During `se`, Auth shards 0 and 5 spent 24–31 s of active time per minute (4: higher than the rest), against 9–16 s
  for the others, with no more CPU: their calls waited.
- Cloudflare logged 5 `clientDisconnected` `jsrpc` invocations on Auth at 06:53, in MIA × 4 and EWR × 1. Shards 0
  and 4 ran in MIA, shard 5 in EWR. Run 1 had none in its `se` minutes (above, "Errors in Cloudflare's invocation
  counts").
- **Ruled out:**
  - the JWT's expiry: the TTL is 5 min, the mint ran 06:50:00–06:50:08 and the last tick left by 06:54:01, so the
    margin was ≥ 61 s;
  - an unknown key id: the eight keys were embedded, with no rotation, and a bad JWT fails on every use (each was
    used about 4 times);
  - the session's expiry (7 days) and the clock (a skew fails every request, not 3 of 25k).
- Reproduced in workerd: `packages/runtime/test/http-failure-status.test.ts` ("a sensitive verify that cannot reach the
  session store answers 503, not 401", `it.fails` today) injects a throwing `lookupSession` and gets 401 "invalid
  token".

**The 1101s × 12: an exception from the Shard RPC escapes the Worker's `fetch` (the mechanism is certain, the trigger
unknown).**

- Cloudflare answers `error code: 1101` when a Worker's `fetch` throws. On the `/api/mutation` path, the only await
  outside a `try` is the Shard RPC `s.mutation(...)`. The Worker has no catch-all. A Shard RPC that throws (an
  overloaded or reset object, a broken connection) therefore becomes a 1101, not a structured 5xx.
- Reproduced in workerd: the same test file's "a Shard RPC that throws answers a structured 5xx, not an exception
  out of fetch (Cloudflare's 1101)" (`it.fails` today) patches the Shard's `mutation` to throw. The exception leaves
  `fetch`.
- **The trigger is not established.** The harness had no exception capture, and counted failures neither per app
  shard nor per minute. A contributing condition: 2 of the 16 app shards first booted inside `se`, at 06:51:05
  (51 rows written each, plus the directory's 6), because the warm step's 32 random draws missed them (≈ 2.03
  expected). Run 1 had the same two cold boots in its `se` with 0 failures, so this is not enough on its own. The
  concentration on Auth shards 0, 4 and 5 suggests a time or colo correlation that this evidence cannot separate.

**Proposed product fixes (not in this slice; the tests above turn green with them):**

1. Wrap the Shard RPC in the Worker's `/api/mutation` (and the query, action and batch paths) in a `try` that
   answers a JSON 503 with a code and `Retry-After`, and reports the error to `onError`.
2. Make `verify` tell "invalid" (null) from "could not check" (a throw): answer a sensitive check that cannot reach
   the session store with 503 `auth_unavailable`, and log the cause.

### The `rW` lag: one load-generator agent was reset and its alarm replayed the step (measured)

- `loadgen:Agent`'s periodic counters show exactly one agent with a split period. It ran from 07:03:02 for 29.5 s
  with 0 rows written, and a new period of the same object began at 07:03:31 (3 rows written, 4 read). The other 7
  agents of the step ran ≈ 56 s each.
- That is a reset of the agent's object about 29 s into the step. Cloudflare retries an alarm whose object was
  reset, first after ≈ 2 s. The retried alarm ran the step again from its `startAt`, about 31 s in the past.
- The catch-up loop never yielded. With its 6 in-flight slots taken, it skipped every tick that was already due:
  1,111 skipped and 1,116 lagged. 1,116 ticks ÷ 7.5 ticks/s = 148.8 s, consistent with a replay that started at
  ≈ 07:03:32–34. It served the last ≈ 22 s: 176 ok, all on shard 3. The first invocation's ≈ 1,100 ok were lost
  with its in-memory counts.
- **Not the agent's CPU.** The other agents used 165–334 ms of CPU per 60-s period at 450 ticks each, ≈ 0.4–0.7 ms
  per tick. A tick does one or two HMACs, a memoized placement, a fetch, a JSON parse and a map write, with
  nothing that grows over the step.
- Why Cloudflare reset the object is not established (the platform). The new capture tails the load generator too,
  and its invocation statuses are now read (`otherInvocations`).

### Other harness defects found

- `run` wrote over run 1's `auth-r8-n8.json` and appended to its log. Both were recovered from git and the attempt's
  copies renamed. Now `--label` names a run's files, and `run` refuses to start where they exist.
- An aborted step's numbers were not saved (above).
- `maxLagMs` read 0 for every agent remotely. That is expected: workerd's clock advances only on I/O. The lagged
  count is the signal.
- The totals' `workerRequests` read 0 (cause not established; Cloudflare's `workersInvocationsAdaptive` is now read
  per minute and status, `workerInvocations`).
- The redaction's client-address pattern could not match a `198.18.0.0/15` address. A search found none leaked.
  Fixed.

### What changed for attempt 2

The plan's "The harness", "Abort rules" and "Evidence" sections list the changes:

- the exceptions' capture;
- the restart detection;
- the yielding catch-up;
- per-agent timing (`agentsDetail`) and errors per minute and per app shard;
- at least 2 agents per shard in a fixed step;
- the 16 app shards' first contact in the smoke;
- `abortedSteps`;
- `--label`;
- the redaction fix.

The abort rules and the acceptance targets are unchanged: a restarted agent falls under "an agent … failed". A
restart like this one would abort attempt 2 too, so attempt 2 would end in an abort that names its cause rather
than in a lag rule. Whether to re-run a fixed step once after a load-generator restart is an open question for the
owner. The local checks of the changes are in [`auth-shards-r8-dry.md`](auth-shards-r8-dry.md), "After the re-run's
attempt 1".

## Re-run, attempt 2 (failed at the ramp: harness)

Attempt 2 (`run --n 8 --label run2`, from ef2641fb: the product code was still run 1's, `git log db16f170..ef2641fb -- packages/` touches only `packages/runtime/test/`, without #427's fix for attempt 1's `se` failures) ran on 2026-12-14
from 08:55 to 10:32 UTC. It seeded 40,000 users (16 rows each, 640,000 rows), ran the calibration, every fixed step
and the timing step, then stopped where the ramp starts: the harness looked for N = 1's evidence under the run's own
label (`auth-r8-n1-run2.json`), found none, and could not size the ramp. The analytics were read, the exceptions
captured, and the teardown verified (no `ember-bench-*` resource left). Cost: 697,318 rows written, ≈ $0.82. There
is no ramp, so **no verdict and no N = 8 number** from this attempt either. Evidence:
`evidence/auth-r8-n8-run2-attempt2.json` and `-attempt2-log.txt`.

What it did measure, all on the same 8 shards:

| Step | ok | failed | skipped | lagged | late | p50 / p99 (ms) |
|---|---|---|---|---|---|---|
| `gs` | 10,210 | 0 | 0 | 0 | 0 | 39.5 / 91.5 |
| `r` | 10,210 | 0 | 0 | 0 | 0 | 43.5 / 96.5 |
| `si` | 1,704 | 0 | 0 | 0 | 0 | 250.5 / 402.5 |
| `su` | 688 | 0 | 0 | 0 | 0 | 202.5 / 438.5 |
| `lk` | 25,510 | 0 | 0 | 0 | 0 | 42.5 / 92.5 |
| `se` | 25,508 | 0 | 0 | 0 | 0 | 58.5 / 105.5 |
| `gsW` | 10,205 | 0 | 0 | 0 | 0 | 5.5 / 11.5 |
| `rW` | 10,205 | 0 | 0 | 0 | 0 | 4.5 / 8.5 |

- **Every fixed step was fully served**: each offered op was answered, with 0 failed, skipped, lagged or late,
  including `se` (15 failures in attempt 1; #427, merged after this attempt started, fixes the status those platform failures got, not their cause, so 0 here is this run's placement, not the fix) and `rW` (aborted in attempt 1 by a load-generator reset,
  which did not recur).
- **Calibration** (`cal-smoke`, 2,000 units per shard): 2.15–2.91 ms per unit, the slowest shard (0, ORD) at 1.17×
  the median. No shard is over D-107's 1.4×: unlike run 1, no slow host was drawn. Colos: 0 ORD, 1 EWR, 2 MIA, 3 ATL,
  4 MIA, 5 MIA, 6 EWR, 7 MIA.
- **Timing**: here, elsewhere and unknown are not distinguishable (1,000 samples each; agent medians 244–248 ms,
  every p > 0.2).
- **Exceptions**: the tail saw 8,832 events, all `rpc(Auth)` with outcome `canceled`, which is the caller going away
  after its answer (run 1's `clientDisconnected`, "Errors in Cloudflare's invocation counts"), not a failure. 5,662
  of them fell in the timing step and carry Better Auth's expected warnings for its probes ("Invalid password"
  3,778, "User not found" 1,884); 3,146 carry no message, mostly in `gs`, `r`, `si` and `su`; 24 carry Better Auth's
  "could not determine a client IP" warning. `problems` is empty.

The cause is a #425 bug: `--label` named the N = 8 run's files and, through the same helper, the N = 1 file its ramp
reads. Nothing checked it until the ramp. The fix: an N > 1 run reads `auth-r8-n1.json` unless `--n1-label` names
another, refuses to start before anything is created when that file has no saturated ramp, and records which file it
used (`n1Reference`: name, SHA-256, T1, the verdict step). Attempt 3 runs as `--label run2-attempt3` on a main that has #427, with the same
acceptance targets. R8's spend so far: run 1 ≈ $2.1, attempt 1 ≈ $0.74, attempt 2 ≈ $0.82.

## Re-run, attempt 3 (failed at the timing pairs)

Attempt 3 (`run --n 8 --label run2-attempt3`, from 84519061: #427 and #429 in) ran on 2026-12-14 from 10:46 to
12:22 UTC. It found its N = 1 reference before creating anything (`n1Reference`: `auth-r8-n1.json`, T1 405.1 ok/s,
verdict step u = 2.35), seeded 40,000 users (16 rows each), ran the calibration and every fixed step, then stopped at
the timing pairs' abort rule: one of the 6,000 samples answered 503, not 401. The analytics were read, the
exceptions captured, and the teardown verified, by the harness and by a separate listing of the account (0
`ember-bench-*` scripts, 0 Durable Object namespaces). Cost: 697,334 rows written, ≈ $0.82. **No ramp, no verdict.**
Evidence: `evidence/auth-r8-n8-run2-attempt3.json` and `-attempt3-log.txt`.

| Step | ok | failed | skipped | lagged | late | p50 / p99 (ms) |
|---|---|---|---|---|---|---|
| `gs` | 10,210 | 0 | 0 | 0 | 0 | 34.5 / 58.5 |
| `r` | 10,210 | 0 | 0 | 0 | 0 | 34.5 / 65.5 |
| `si` | 1,706 | 0 | 0 | 0 | 0 | 257.5 / 396.5 |
| `su` | 688 | 0 | 0 | 0 | 0 | 211.5 / 475.5 |
| `lk` | 25,510 | 0 | 0 | 0 | 0 | 39.5 / 49.5 |
| `se` | 25,504 | 0 | 0 | 0 | 0 | 48.5 / 92.5 |
| `gsW` | 10,205 | 0 | 0 | 0 | 0 | 4.5 / 11.5 |
| `rW` | 10,207 | 0 | 0 | 0 | 0 | 4.5 / 11.5 |

- **Every fixed step fully served** again, on a new placement.
- **Calibration** (`cal-smoke`): 2.20–2.58 ms per unit, the slowest shard (2) at 1.08× the median; no slow host.
  Colos: 0 MIA, 1 MIA, 2 MIA, 3 ATL, 4 EWR, 5 IAD, 6 MIA, 7 EWR.

### The 503 (one sample, a platform failure)

The orchestrator's `unknown` class had 999 × 401 and 1 × 503; the agent's 3,000 samples were all 401. The tail holds
the cause, the only two `console.error` lines of the run: `auth rate limit: Auth shard 7 could not count
"<ip>|/sign-in/email": Network connection lost`, then `the rate limit's Auth shard 7 did not answer`. The sign-in's
limiter could not reach the shard that counts its bucket, and the request answered the retryable 503 #427 gives a
platform failure, rather than guessing. That is the product doing what it should. The harness's rule ("a timing
sample answered anything but 401") is right that such a sample did not time the wrong-password path, but it threw at
once, and the ramp comes after the timing pairs, so one transient connection loss cost the run its verdict.

**Fix:** the rule is unchanged in what it rejects. A non-401 sample marks the pairs invalid (`timing.invalid`), the
run goes on to the ramp and `cal-ramp`, and then fails with the same message and exit code. Checked locally: the dry
run at N = 1 and 8 (all timing samples 401, ramp and teardown as before), and a dry run at N = 8 with a non-401
forced into the pairs by a temporary, uncommitted patch: the ramp and `cal-ramp` were recorded, then the run failed
with the timing message, exit 1, teardown verified.

### `elsewhere − here` read "distinguishable" (a harness confound)

| Vantage | elsewhere − unknown | elsewhere − here | here − unknown |
|---|---|---|---|
| agent (MIA) | −10 ms, p = 0.042 | −11 ms, **p = 0.0098** | +1 ms, p = 0.47 |
| orchestrator | −3.4 ms, p = 0.068 | −4.7 ms, **p = 0.00998** | +1.2 ms, p = 0.40 |

`elsewhere` users answered faster than both other classes, just under the 0.01 line on `elsewhere − here`; the
enumeration pair (`elsewhere − unknown`, A18's) stays above it. The cause found in the harness: the plan says every
class cycles 40 users, as the local c4a-11 measurement does, but `here` and `unknown` drew 1,000 distinct emails each
while `elsewhere` reused its 40 about 25 times. `elsewhere` was the only class that met warm rows, and the only one
that was faster. Attempt 2 (same harness) read nothing distinguishable, so the effect is small against the noise.
**Fix:** every class now cycles `PLAN.elsewhere` users (40; 20 in the dry run), as the plan and D-83 say. Run 1's
pairs (N = 1 and 8) and attempts 2 and 3 were measured the old way, and are reported as such.

Attempt 4 runs as `--label run2-attempt4`. R8's spend so far: run 1 ≈ $2.1, attempts 1–3 ≈ $0.74 + $0.82 + $0.82.

## Re-run, attempt 4: the verdict (does not scale, 4.5×)

Attempt 4 (`run --n 8 --label run2-attempt4`, from 0a2e67f5: #427, #429 and #430 in) ran on 2026-12-14 from 12:57 to
14:45 UTC and completed (outcome `ok`, exit 0). N = 1 reference: `auth-r8-n1.json` (T1 405.1 ok/s, verdict step
u = 2.35). Teardown verified by the harness and by a separate listing of the account (0 `ember-bench-*` scripts, 0
Durable Object namespaces). Cost: 781,187 rows written, ≈ $1.02. Evidence: `evidence/auth-r8-n8-run2-attempt4.json`,
`-attempt4-log.txt`; analysis: `evidence/auth-r8-analysis-run2-attempt4.json`
(`bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label run2-attempt4`).

**Verdict (D-104): does not scale.** At the verdict step (u = 2.35) the 8 shards were offered 2,576.2 ops/s and
served 1,813 ok/s (70.4 %), with 0 errors: **T8 / T1 = 4.48×**, efficiency 0.56. The bar: the verdict step offers
≥ 6 × T1 / 0.95 and must serve ≥ 95 % of it with ≤ 1 % errors, i.e. sustain **≥ 6 × T1 = 2,430.6 ok/s** (the
analysis' `requiredOkPerSec`). Run 1's was 3.6×.

| Step | ok | failed | skipped | p50 / p99 (ms) |
|---|---|---|---|---|
| `gs` | 10,208 | 0 | 0 | 38.5 / 76.5 |
| `r` | 10,208 | 0 | 0 | 43.5 / 74.5 |
| `si` | 1,706 | 0 | 0 | 271.5 / 611.5 |
| `su` | 688 | 0 | 0 | 239.5 / 741.5 |
| `lk` | 25,510 | 0 | 0 | 27.5 / 61.5 |
| `se` | 25,502 | 1 (503 `auth_unavailable`, #427's retryable answer) | 5 | 62.5 / 488.5 |
| `gsW` | 10,209 | 0 | 0 | 5.5 / 17.5 |
| `rW` | 10,207 | 0 | 0 | 5.5 / 15.5 |

| Ramp u | offered (ops/s) | ok/s | served | served per shard (0 … 7) |
|---|---|---|---|---|
| 0.8 | 877.1 | 863.5 | 98.5 % | 99.7, 96.7, 100, 99.6, 98.8, 99.8, 100, 92.7 % |
| **2.35** | **2,576.2** | **1,813** | **70.4 %** | 82.7, 45.9, 92.9, 66.3, 54.1, 89.9, 96.7, 32.8 % |

- **Timing pairs: valid, nothing distinguishable** (all 6,000 samples 401; every p ≥ 0.17 at both vantages), with
  every class now cycling the same 40 users (#430). Attempt 3's `elsewhere − here` reading did not recur.
- **Calibration**: no shard over D-107's 1.4× (Cloudflare CPU per unit: max / median 1.33 at `cal-smoke`, 1.37 at
  `cal-ramp`); colos 0 ATL, 1 ORD, 2 MIA, 3 MIA, 4 ATL, 5 MIA, 6 EWR, 7 ATL.

### Why: two causes, both in run 1 too

Auth DO CPU per mix op at matched per-shard rates, N = 8 ÷ N = 1 (the analysis' `matchedRate`):

| | u | shards near N = 1's cost | shards far from it | median |
|---|---|---|---|---|
| Run 1 | 0.8 | 1, 2, 3, 4, 5, 6: 1.10–1.32× | 0, 7: 2.32×, 2.82× | 1.22× |
| Run 1 | 2.35 | 1.09–1.26× | 0, 7: 2.31×, 2.35× | 1.17× |
| Attempt 4 | 0.8 | 0, 2, 5, 6: 1.20–1.32× | 1, 3, 4, 7: 2.37–3.73× | 1.85× |
| Attempt 4 | 2.35 | 0, 2, 5, 6: 1.32–1.53× | 1, 3, 4, 7: 1.95–3.96× | 1.74× |

1. **Hosts that are slow for this workload, invisible to the calibration.** In both runs a set of shards paid 2–4×
   N = 1's CPU per Auth operation from the start (two in run 1, four here), and they are the shards that served
   least (7: 32.8 %, 1: 45.9 %, 4: 54.1 %). The calibration (a fixed JS and SQLite loop) rates the same shards only
   1.2–1.4× slower than the median, so D-107's 1.4× rule flags none of them: the calibration does not stand for the
   Auth workload's sensitivity to the host.
2. **N > 1's own cost per operation.** On the shards near N = 1's cost, an operation costs 1.1–1.3× N = 1's at
   u = 0.8 and 1.3–1.5× at u = 2.35. Part of it is rows: at N > 1 a seeded user writes 16 rows (12 at N = 1), a
   sign-in 13 (9) and a sign-up 26 (16): the directory entry, the bindings and the reservations, which are what
   sharding adds (auth-sharding.md §13, PERFORMANCE.md "rows per user"). But `gs`, `r`, `lk` and `se` write 0 rows
   at both N and still cost 1.25–1.4× N = 1's on these shards, and they are ≈ 86 % of the mix's CPU. The product
   code is the same at both N but for #427 (error paths only): N = 1 is run 1's (db16f170), N = 8 is 0a2e67f5. At ≈ 1.4×, eight shards that all behaved like the best ones would serve
   ≈ 8 × 405.1 / 1.4 ≈ 2,315 ok/s, under the 2,430.6 bar; at run 1's 1.17× they would serve ≈ 2,770 and pass. So a
   host-noise allowance alone would not make the target true.

### D-109 (owner, 2026-12-14)

- The verdict stands and is published: **does not scale (4.5×)**, beside run 1's 3.6×.
- D-104's bar is kept (N = 8 sustains ≥ 6 × T1 at the verdict step: ≥ 95 % served of ≥ 6 × T1 / 0.95 offered). #250 stays open; v0.11.0 waits.
- Next: profile and cut N > 1's CPU per Auth operation (a bounded local investigation), then one more remote run.
- No host-noise allowance: no shard crossed the calibration's line, and the rule would be set after seeing the data.

R8's spend: run 1 ≈ $2.1, the re-run's attempts ≈ $0.74, $0.82, $0.82 and $1.02; ≈ $5.5 in total.

## Calibrated N = 1 diagnostic (D-109), attempt 1 (failed before the steps: harness)

The profiling slice ([`docs/spikes/local-bench/auth-shards-cpu.md`](../local-bench/auth-shards-cpu.md), #432) found
that N > 1's code explains ≈ 1.11× of the mix's CPU per operation, and that the rest of the matched-rate ratio
(≈ 1.08–1.19×) points to the hosts: N = 1's was never calibrated. An N = 1 run with the calibration
(`run --n 1 --label cal`, 2026-12-14 19:03–19:36 UTC) answers it. It does not replace run 1's N = 1 as T1's reference.

It stopped after seeding: the check that reads rows per seeded user from Cloudflare's counters did not settle in
20 minutes. The seed ran as one 38-s period of the single Auth DO, whose periodic event Cloudflare had not served by
then; the run's final analytics read had it (480,000 rows, 12 per user, as run 1). That number is a statistic (the
budget counts the rows the run knows it wrote, and the analysis recomputes it after the run), so a settle timeout
now records `settled: false` and the run goes on. Teardown verified (also by a separate listing). Cost: 481,117 rows,
≈ $0.48. Its only measurement: `cal-smoke` on a MIA host, 2.41 wall ms per unit (attempt 4's ordinary N = 8 shards:
2.25–2.45). Evidence: `evidence/auth-r8-n1-cal.json`, `-cal-log.txt`. Attempt 2 runs as `--label cal2`.

## Calibrated N = 1 diagnostic (D-109), attempt 2: same code, same CPU per operation, a 31 % lower ceiling

`run --n 1 --label cal2` (2026-12-14 19:47–21:12 UTC, main at 2843087d, the code attempt 4 ran plus harness-only
changes) completed: outcome `ok`, every fixed step 0 failed, timing valid (all 4,000 samples 401), teardown verified
(also by a separate listing). Cost: 540,209 rows, ≈ $0.64. It does not replace run 1's N = 1 as T1's reference
(D-104); it measures how much one N = 1 draw can move. Analysis: `auth-r8-analyze.ts --label run2-attempt4
--n1-label cal2` (`--n1-label` is new: N = 1 from `auth-r8-n1-cal2.json`), → `auth-r8-analysis-run2-attempt4-n1-cal2.json`.

| | Run 1's N = 1 (T1, D-104) | `cal2`'s N = 1 |
|---|---|---|
| Fixed steps, Auth DO CPU per op (ms): gs / r / si / su / lk / se | 3.018 / 3.118 / 3.038 / 3.270 / 0.266 / 0.264 | 3.024 / 3.056 / 2.982 / 3.838 / 0.215 / 0.212 |
| Ramp u = 0.1: ok/s, CPU-s/s, CPU per op | 109.5, 0.199, 1.82 ms | 109.5, 0.205, 1.87 ms |
| Ramp u = 0.2 | 219.2 (100 %), 0.379, 1.73 ms | 218.0 (99.5 %), 0.364, 1.67 ms |
| Ramp u = 0.3 | 328.7 (100 %), 0.542, 1.65 ms | **277.7 (84.5 %, saturated)**, **0.449**, 1.62 ms |
| Ramp u = 0.4 | **405.1 (92.4 %, saturated)**, **0.693**, 1.71 ms | (not run) |
| Saturation: T, the Auth DO's CPU-s/s there | 405.1 ok/s, 0.693 | 277.7 ok/s, 0.449 |
| Calibration (Cloudflare CPU ms per unit; wall ms per unit) | none (run 1 predates it) | `cal-smoke` 1.733, 3.08; `cal-ramp` 1.271, 2.37; MIA |

What it shows:

- **The CPU per operation is the same** (within 2–4 % in the ramp mix and in gs, r, si; su +17 %, lk and se −20 %,
  small operations). The code did not change between the runs, and neither did what it costs.
- **The ceiling is not**: 277.7 against 405.1 ok/s (−31 %). One Auth DO stopped keeping up at 0.449 CPU-s/s of
  billed CPU on `cal2`'s host and at 0.693 on run 1's, both well below the 1.0 a CPU-bound single-threaded object
  would reach. This data does not establish why: a smaller share of a core on `cal2`'s host is one hypothesis;
  waits outside billed CPU (storage, the input and output gates, the runtime's queueing, throttling) are others. What
  it does establish is that the ceiling moved with the code and its CPU per operation unchanged.
- **The calibration did not see it.** `cal2`'s host was among the cheapest per unit (1.271 CPU ms per unit at
  `cal-ramp`; attempt 4's eight shards: 1.265–2.147, median 1.571). The calibration measures what a unit costs, not
  the share of a core the object gets under sustained load, so it cannot flag a host like this one.
- **At N = 8 every shard reached run 1's level, not `cal2`'s**: at the verdict step each shard burned 0.681–0.733
  CPU-s/s (run 1's N = 1 knee: 0.693). Attempt 4's shortfall against run 1 is the CPU per operation on some of its
  hosts (matched rate, per shard, against run 1: 1.20–3.96×), not a lower CPU-s/s ceiling.

What it means for the verdict, stated, not applied (D-104 fixes T1 = 405.1; D-109 keeps the bar and grants no
host-noise allowance; changing either is the owner's):

| N = 1 reference | T1 | T8 / T1 (attempt 4, T8 = 1,813) | 6 × T1 |
|---|---|---|---|
| Run 1 (the bar) | 405.1 | **4.48×** | 2,430.6 |
| `cal2` | 277.7 | 6.53× | 1,666.2 |
| The two draws' mean | 341.4 | 5.31× | 2,048.4 |

The analysis file's `verdict` block is computed against `cal2`'s T1, but attempt 4's verdict step (u = 2.35) was
sized before the run from run 1's: the block records both (`n1Reference` with the file and its SHA-256,
`verdictStepSizedFromT1` 405.1, `t1Consistent: false`) and its `result` reads "not a verdict: T1 differs from the T1
the verdict step was sized from" (the analyzer now says so whenever the two differ). R8's verdict stays "does not
scale (4.48×)" against run 1's T1. Nor would `cal2`'s T1 alone make attempt 4 pass: the pass rule is the verdict
step's served share, 70.4 % < 95 %, not the ratio. What the two N = 1 draws show is that T1 from one
host moves by about a third with the code and its cost unchanged, while T8 is the sum of eight draws.

Timing (`here` vs `unknown`, N = 1, so Better Auth's own wrong-password path and no A18 pad): the agent's vantage reads
nothing (medians 202 / 201 ms, p = 0.65); the orchestrator's, over the public Internet, reads `here` 4.5 ms faster
(p = 0.006, below α = 0.01). Run 1's N = 1, same vantage, read the opposite sign (`here` 2.1 ms slower, p = 0.015);
attempt 4 at N = 8 read nothing at either vantage (every p ≥ 0.17). An effect that changes sign between runs at the
noisiest vantage only, and that the in-Cloudflare vantage does not see in either run, is noise at that vantage, not a
timing leak; it is recorded as measured. (The orchestrator's sample order comes from a random-comparator sort, which
is not a uniform shuffle: simulated, it moves the classes' mean positions by ≈ 2 % of the run, too little to make
4.5 ms from drift.)

Evidence: `evidence/auth-r8-n1-cal2.json`, `-cal2-log.txt`, `auth-r8-analysis-run2-attempt4-n1-cal2.json`.

### D-110 (owner, 2026-12-14): T1 is the median of three N = 1 draws

Asked with the table above, before any further run: R8's T1 becomes the median of three N = 1 runs on the same code:
run 1's (405.1 ok/s), `cal2`'s (277.7) and one new N = 1 run (`run --n 1 --label draw3`), the rule fixed before that
run starts. Then one N = 8 run, after #434 (the N > 1 CPU cuts) merges, judged at 6 × that T1, D-104's rule otherwise
unchanged: its verdict step sized from that T1 (u_v = ⌈6 · T1 / (1095.6 · 0.95)⌉), ≥ 95 % of the offered load served,
≤ 1 % errors. A draw outside [277.7, 405.1] makes T1 the nearer of the two. This amends D-104's single-run T1 and
D-109's "the bar is kept"; the 6× target, the mix and the pass rule are D-104's.

The harness and the analyzer take it as `--n1-label unlabelled,cal2,draw3` (`unlabelled` is run 1's
`auth-r8-n1.json`): the N = 8 run's verdict step is sized from the median, refused before anything is created unless
every named N = 1 ramp saturated, and `n1Reference` records each file's SHA-256 and T1; the analysis records them as
`t1Draws`. Checked before `draw3` finished: one label or none prints the reference as before (run 1: T1 405.1,
u_v = 2.35, attempt 4's); three saturated files give their median; an unsaturated, missing, repeated or even-numbered
list is refused (exit 1 or 64), nothing created.

## D-110's third N = 1 draw (`draw3`): T1 = 358.7 ok/s

`run --n 1 --label draw3` (2026-12-14 21:20–22:53 UTC, main at 2843087d, the code run 1 and `cal2` ran): complete,
outcome `ok`, timing valid (4,000 samples, all 401), teardown verified (also by a separate listing). Cost: 551,151
rows, ≈ $0.61. Its ramp saturated at u = 0.4: **358.7 ok/s**. D-110's T1 is the median of the three draws:

| N = 1 run | T (ok/s) | Ramp CPU per op (u = 0.2) | CPU-s/s at the knee | `cal-ramp` CPU ms / unit |
|---|---|---|---|---|
| Run 1 | 405.1 | 1.73 ms | 0.693 | (none) |
| `cal2` | 277.7 | 1.67 ms | 0.449 | 1.271 |
| `draw3` | **358.7 (the median, T1)** | 1.96 ms | 0.712 | 1.577 |

So the N = 8 run D-110 allows must sustain **≥ 6 × 358.7 = 2,152.2 ok/s**: its verdict step u_v = ⌈2,152.2 /
(1,095.6 · 0.95) / 0.05⌉ · 0.05 = 2.10 (≈ 2,300.8 ok/s offered), ≥ 95 % served, ≤ 1 % errors. Against this T1, attempt 4's
1,813 ok/s would be 5.05× (`auth-r8-analysis-run2-attempt4-n1-unlabelled-cal2-draw3.json`, whose `result` reads "not a
verdict": attempt 4's step was sized from run 1's T1; its `uVerdict` 2.35 and `offeredAtVerdict` 2,576.2 are the step attempt 4
ran, and `stepThisT1Sizes` beside them, u = 2.10 and 2,300.8 ok/s, is the step this T1 sizes, the D-110 run's).

What the third draw adds to `cal2`'s finding: the N = 1 ceiling is the product of two host properties, and they move
independently. `draw3`'s host gave the Auth DO run 1's CPU-s/s at the knee (0.712 against 0.693) but cost ≈ 15 % more
CPU per operation (1.96 against 1.73 ms in the mix at u = 0.2; gs 3.63 against 3.02 ms in the fixed step); `cal2`'s
cost about the same per operation as run 1's and stopped at 0.449 CPU-s/s. The calibration follows the first property
(Cloudflare CPU per unit: `draw3` 1.577 against `cal2` 1.271, 1.24×, for 1.18× the CPU per operation) and not the
second, which is why it could not flag `cal2`'s host.

Two blemishes, neither a verdict input: the `r` fixed step had 4 failures (503 `unavailable`, all in one minute,
21:51 UTC) and 354 skipped with p99 613 ms, a short stall of the single Auth DO (the tail recorded only canceled RPCs
then, no exception); and Cloudflare's analytics totals read `workerRequests: 0` while the per-minute Worker invocations
sum to 165,890 (the totals' Worker read came back empty; nothing in the verdict or the per-operation CPU reads it). The tail
session dropped once during `cal-ramp` (1006, reopened in 5 s), recorded as a `problem`.

Timing (`here` vs `unknown`, N = 1): nothing distinguishable at either vantage (agent p = 0.98; orchestrator p = 0.26).
Across the three N = 1 draws the orchestrator's vantage read +2.1 ms (p = 0.015), −4.5 ms (p = 0.006) and +1.1 ms
(p = 0.26): `cal2`'s reading was that vantage's noise.

Evidence: `evidence/auth-r8-n1-draw3.json`, `-draw3-log.txt`, `auth-r8-analysis-run2-attempt4-n1-unlabelled-cal2-draw3.json`.

## D-110's N = 8 run, attempt 1 (failed at the timing pairs: harness)

`run --n 8 --label d110 --n1-label unlabelled,cal2,draw3` (2026-12-14 22:53 to 2026-12-15 00:06 UTC, main at dda769da,
#434's CPU cuts in) found its N = 1 reference before creating anything (`n1Reference`: the three draws' files and
SHA-256, rule "median (D-110)", T1 358.7 ok/s, u_v = 2.10). It seeded 40,000 users, ran the calibration and every
fixed step, then failed at the timing pairs. The analytics were read, the exceptions captured, and the teardown
verified, by the harness and by a separate listing of the account (0 `ember-bench-*` scripts, 0 Durable Object
namespaces). Cost: 684,951 rows written, ≈ $0.79. **No ramp, no verdict.**

| Step | ok | failed | skipped | lagged | late |
|---|---|---|---|---|---|
| `gs`, `r`, `si`, `su`, `lk`, `se`, `gsW`, `rW` | all offered | 0 | 0 | 0 | 0 |

- **Calibration** (`cal-smoke`): 2.39–3.25 wall ms per unit, the slowest shard at 1.23× the median.
- **The failure**: the load generator's timing agent ran all 3,000 sequential samples (3 classes × 1,000) in one
  alarm invocation. Cloudflare reset its object 899.1 s into the step, which is the 15-minute wall limit on an
  alarm, and retried the alarm. The retry reported `restarted` (attempt 2, retry 1), as the re-run's attempt 1 fix
  intended: nothing was replayed, and the run failed on it. The tail saw 2,830 wrong-password sign-ins (1,882
  `Invalid password`, 948 `User not found`) before the reset, so ≈ 318 ms per sample. Attempts 3 and 4's agents took
  ≈ 693 s and ≈ 657 s for the same 3,000 samples, under the limit; this host's loop was ≈ 37 % slower, over it.
- **The fix** (`loadgen.ts`): `timing` runs in chunks. Each alarm invocation stops starting samples after 5 minutes,
  stores its progress (the next index in the seeded order, the samples, the statuses) and re-arms the alarm at once;
  the next invocation goes on from there. Each chunk marks its own attempt, so a reset inside a chunk is still
  reported as `restarted` and never replayed. The result records `chunks` and `chunkEnds`, and the evidence's
  `timing.agentChunks` and `timing.agentChunkEnds`. The orchestrator waits up to an hour for the agent (was ≈ 33
  minutes). The dry run uses 1 s chunks so it crosses several: `dry --n 8` ran 4 chunks (ends at 30, 60, 91 of 120
  samples, all 401), kept as `evidence/auth-r8-dry-n8-chunks.json` and `-chunks-log.txt` (the dry run's usual files
  stay those `auth-shards-r8-dry.md` cites).

The run is re-attempted with the fix as `--label d110-attempt2`, the same D-110 run (the same T1 and the same step).

Evidence: `evidence/auth-r8-n8-d110.json`, `-d110-log.txt`; the fix's dry run `evidence/auth-r8-dry-n8-chunks.json`,
`-chunks-log.txt`.

## D-110's N = 8 run, attempt 2: the verdict (does not scale, 5.74×)

`run --n 8 --label d110-attempt2 --n1-label unlabelled,cal2,draw3` (main at 36a87997: #434's CPU cuts and #439's
chunked timing agent in) ran on 2026-12-15 from 00:27 to 02:26 UTC and completed (outcome `ok`, exit 0). N = 1
reference: the median of the three draws (`n1Reference`: files, SHA-256, rule "median (D-110)"), **T1 = 358.7 ok/s**,
verdict step u = 2.10. Teardown verified by the harness and by a separate listing of the account (0 `ember-bench-*`
scripts, 0 Durable Object namespaces). Cost: 784,071 rows written, ≈ $1.03. Evidence:
`evidence/auth-r8-n8-d110-attempt2.json`, `-d110-attempt2-log.txt`; analysis:
`evidence/auth-r8-analysis-d110-attempt2-n1-unlabelled-cal2-draw3.json`
(`bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label d110-attempt2 --n1-label unlabelled,cal2,draw3`).

**Verdict (D-104 with D-110's T1): does not scale.** At the verdict step (u = 2.10) the 8 shards were offered 2,302.1
ops/s and served 2,058.7 ok/s (89.4 %), with 0 errors: **T8 / T1 = 5.74×**, efficiency 0.72. The bar: ≥ 95 % served,
≤ 1 % errors, **≥ 6 × T1 = 2,152.2 ok/s**. Against the same T1, attempt 4's 1,813 ok/s was 5.05×; against its own T1,
4.48×. The analysis' `t1Consistent` is true (the step was sized from this T1).

| Step | ok | failed | skipped | p50 / p99 (ms) |
|---|---|---|---|---|
| `gs` | 10,208 | 0 | 0 | 45.5 / 70.5 |
| `r` | 10,208 | 0 | 0 | 40.5 / 74.5 |
| `si` | 1,708 | 0 | 0 | 291.5 / 506.5 |
| `su` | 688 | 0 | 0 | 256.5 / 682.5 |
| `lk` | 25,510 | 0 | 0 | 38.5 / 64.5 |
| `se` | 25,508 | 0 | 0 | 61.5 / 106.5 |
| `gsW` | 10,210 | 0 | 0 | 6.5 / 60.5 |
| `rW` | 10,206 | 0 | 0 | 5.5 / 12.5 |

| Ramp u | offered (ops/s) | ok/s | served | served per shard (0 … 7) |
|---|---|---|---|---|
| 0.7 | 767.4 | 766.4 | 99.9 % | 99.8, 99.9, 99.9, 100, 99.4, 99.9, 100, 100 % |
| **2.10** | **2,302.1** | **2,058.7** | **89.4 %** | 83.7, 85.2, 79.8, 99.5, 91.0, 87.6, 88.7, 99.8 % |

Every failure to serve was a skip (the load generator's in-flight cap), none an error.

- **Timing pairs: valid**, in 3 chunks (ends at 1,007 and 2,011 of 3,000 samples; #439's fix, its first remote use),
  all 6,000 samples 401. At the agent's vantage (near the shards) nothing is distinguishable (every p ≥ 0.47). At the
  orchestrator's (this process, over the public Internet, medians ≈ 545 ms) `elsewhere − unknown` read +5.1 ms
  (p = 0.0012) and `elsewhere − here` +4.3 ms (p = 0.019). Across the four N = 8 runs that recorded it the
  orchestrator's `elsewhere − unknown` read +1.1, −3.4, +4.1 and +5.1 ms, and the agent's +2, −10 (p = 0.04), −4
  and +2 ms: a difference whose sign changes from run to run, not a stable one. One harness defect found on the
  way and fixed here: the orchestrator shuffled its order with `sort(() => Math.random() - 0.5)`, a biased shuffle
  (in Bun its classes' mean positions differed by up to ≈ 180 of 3,000), now a Fisher–Yates.
- **Calibration**: no slow shard (Cloudflare CPU per unit: max / median 1.16 at `cal-smoke`, 1.14 at `cal-ramp`);
  colos 0 EWR, 1 EWR, 2 EWR, 3 MIA, 4 IAD, 5 EWR, 6 MIA, 7 EWR. The tail session dropped once (1006, reopened in
  5 s), recorded as a `problem`.

### Why: what the shards that served less have in common

Auth DO CPU per mix op at matched per-shard rates, N = 8 ÷ N = 1 (`matchedRate`; N = 1's CPU per op ≈ 2.0 ms):

| u | near N = 1's cost | above it | median |
|---|---|---|---|
| 0.7 | 3, 6, 7: 1.05–1.07× | 0, 1, 2, 4, 5: 1.22–1.38× | 1.26× |
| 2.10 | 3, 6, 7: 0.85–1.00× | 0, 1, 2, 4, 5: 1.28–1.51× | 1.32× |

| Shard | colo | served at u = 2.10 | CPU per op (ms) | CPU-s/s | calibration factor |
|---|---|---|---|---|---|
| 0 | EWR | 83.7 % | 2.74 | 0.672 | 1.14 |
| 1 | EWR | 85.2 % | 2.78 | 0.684 | 1.08 |
| 2 | EWR | 79.8 % | 2.99 | 0.686 | 1.01 |
| 3 | MIA | 99.5 % | 2.08 | 0.609 | 0.96 |
| 4 | IAD | 91.0 % | 2.61 | 0.687 | 1.02 |
| 5 | EWR | 87.6 % | 2.77 | 0.681 | 0.99 |
| 6 | MIA | 88.7 % | 1.72 | 0.437 | 0.96 |
| 7 | EWR | 99.8 % | 1.93 | 0.548 | 0.97 |

1. **#434's cut shows on some hosts, not on others.** Shards 3, 6 and 7 ran the mix at N = 1's CPU per operation
   (0.85–1.07×): on them N > 1's own overhead is gone, as the local measurement after #434 predicted (1.07×). Shards
   0, 1, 2, 4 and 5 ran the same code and the same mix at 1.22–1.51×. Their calibration factors (0.99–1.14) do not
   separate them from shards 3 and 7 (0.96–0.97): as in `cal2` and `draw3`, the calibration does not follow the
   Auth workload's cost on a host.
2. **The costlier shards stopped at N = 1's CPU ceiling.** Shards 0, 1, 2, 4 and 5 used 0.67–0.69 CPU-s/s at the
   verdict step, against `draw3`'s knee of 0.712, and served 80–91 %. Shards 3 and 7, cheaper per operation, served
   ≥ 99.5 % below that ceiling (0.61 and 0.55 CPU-s/s).
3. **One shard stopped below it.** Shard 6 served 88.7 % at 0.437 CPU-s/s, with the cheapest operations of all:
   like `cal2`'s single Auth DO (0.449), a host that gave the object less than the others did, whatever the cost per
   operation.

**Counterfactual (inferred, not measured).** Had every shard served as shards 3 and 7 did (99.5 and 99.8 %, mean
99.65 %), the verdict step would have served ≈ 2,294 ok/s, over the 2,152.2 bar; had every shard cost what shards 0, 1, 2, 4 and 5 did and
stopped where they did (≈ 85 %), ≈ 1,960 ok/s. So the result turns on which hosts the eight objects land on, the
same finding as the N = 1 draws (`cal2`, `draw3`), now inside one N = 8 run.

### D-111 (owner, 2026-12-15): T8 is the median of three N = 8 draws

After this verdict the owner chose to treat T8 as D-110 treats T1: **the median of three N = 8 draws**, this run
(`d110-attempt2`) counting as draw 1. Each draw is one `run --n 8 --label <x> --n1-label unlabelled,cal2,draw3` on the
same T1 (358.7 ok/s) and the same verdict step (u = 2.10), analysed alone by `auth-r8-analyze.ts`, and judged by
D-104's rule at that step; `scripts/auth-r8-t8.ts` reads the three analyses, refuses draws with different T1s, N = 1
files or steps, and takes the median of the three outcomes: the result scales when at least two of the three draws
do (counted, since a draw can serve ≥ 95 % and still fail on errors), and T8 is reported as the draws' median. With
draw 1 at 5.74×, **both new draws must pass** (≥ 95 % served at u = 2.10, ≤ 1 % errors, so ≥ 2,152.2 ok/s). D-104's rule is otherwise unchanged. Draws 2 and 3 run as `--label d111-draw2`
and `--label d111-draw3`, one after the other, each torn down and verified before the next.

## D-111's draw 2 (`d111-draw2`): does not scale (6.06× T1, but 94.4 % served)

`run --n 8 --label d111-draw2 --n1-label unlabelled,cal2,draw3` (main at 36a87997, the code draw 1 ran) ran on
2026-12-15 from 02:35 to 04:33 UTC and completed (outcome `ok`, exit 0), on the same T1 (358.7 ok/s, the same three
N = 1 files and digests) and the same verdict step (u = 2.10). Teardown verified by the harness and by a separate
listing of the account (0 `ember-bench-*` scripts, 0 Durable Object namespaces). Cost: 785,719 rows written,
≈ $1.03. Evidence: `evidence/auth-r8-n8-d111-draw2.json`, `-d111-draw2-log.txt`, analysis
`evidence/auth-r8-analysis-d111-draw2-n1-unlabelled-cal2-draw3.json`.

**Verdict (D-104's rule, D-110's T1): does not scale.** At u = 2.10 the 8 shards were offered 2,301.7 ops/s and
served **2,173.4 ok/s (94.4 %)**, with 0 errors. That is **6.06× T1**, above 6 × 358.7 = 2,152.2 ok/s, but the rule
written before the run ("The scaling statement") is that the verdict step serves ≥ 95 % of what it offers, and u_v is
rounded up to 0.05 so that 95 % served implies ≥ 6 × T1: at u = 2.10, 95 % is 2,186.6 ok/s. The draw missed it by
13.2 ok/s (0.6 points). The analysis' `result` is "does not scale" and `t1Consistent` true.

| Step | ok | failed | skipped | p50 / p99 (ms) |
|---|---|---|---|---|
| `gs` | 10,206 | 0 | 0 | 36.5 / 147.5 |
| `r` | 10,206 | 0 | 0 | 41.5 / 149.5 |
| `si` | 1,708 | 0 | 0 | 275.5 / 649.5 |
| `su` | 688 | 0 | 0 | 230.5 / 541.5 |
| `lk` | 25,510 | 0 | 0 | 28.5 / 57.5 |
| `se` | 25,510 | 0 | 0 | 56.5 / 107.5 |
| `gsW` | 10,204 | 0 | 0 | 6.5 / 13.5 |
| `rW` | 10,206 | 0 | 0 | 5.5 / 13.5 |

| Ramp u | offered (ops/s) | ok/s | served | served per shard (0 … 7) |
|---|---|---|---|---|
| 0.7 | 767.4 | 767.0 | 99.95 % | 99.9, 100, 100, 100, 99.7, 100, 100, 100 % |
| **2.10** | **2,301.7** | **2,173.4** | **94.4 %** | 100, 99.7, 78.7, 99.4, 79.1, 99.7, 98.8, 99.9 % |

| Shard | colo | served at u = 2.10 | N = 8 ÷ N = 1 CPU per op | CPU-s/s | calibration factor (`cal-ramp`) |
|---|---|---|---|---|---|
| 0 | ATL | 100 % | 0.85× | 0.509 | 0.98 |
| 1 | MIA | 99.7 % | 0.92× | 0.534 | 1.00 |
| 2 | MIA | 78.7 % | 1.62× | 0.725 | 1.53 |
| 3 | EWR | 99.4 % | 0.97× | 0.574 | 0.95 |
| 4 | MIA | 79.1 % | 1.63× | 0.728 | 1.33 |
| 5 | EWR | 99.7 % | 0.70× | 0.426 | 1.00 |
| 6 | MIA | 98.8 % | 1.11× | 0.657 | 1.08 |
| 7 | EWR | 99.9 % | 0.85× | 0.511 | 1.00 |

- **Five shards ran below N = 1's CPU per operation** (0.70–0.97×) and served 99.4–100 %; shard 6 ran at 1.11× and
  served 98.8 %. The median over all eight is 0.94× at u = 2.10 and 1.05× at u = 0.7. N > 1's own overhead does not
  show on the five; shard 6 paid 11 % more, against 62–63 % on shards 2 and 4.
- **Two shards, 2 and 4, cost 1.62–1.63×** and stopped at N = 1's CPU ceiling (0.725 and 0.728 CPU-s/s against
  `draw3`'s 0.712), serving 79 %. This time the calibration did see them: `cal-ramp` rates shard 2 at 1.53× the
  median (over D-107's 1.4×: the analysis' `n.8.calibration.cal-ramp.slowShards` is `[2]`, and so is
  `verdict.slowShards`) and shard 4 at 1.33×.
- Draw 1 had five such shards out of eight, draw 2 two. In both, the shards that kept N = 1's cost per operation
  served ≥ 98.8 %, except draw 1's shard 6, which stopped at 0.437 CPU-s/s (a host that gave the object less CPU, a
  different symptom).

**Timing pairs: valid (3 chunks, ends at 1,056 and 2,096; all 6,000 samples 401), and this time distinguishable at
both vantages.** Agent (colo MIA): `here − unknown` +18 ms (medians 292 against 274, p = 2.1 · 10⁻⁸),
`elsewhere − unknown` +12 ms (p = 0.00043), `elsewhere − here` −6 ms (p = 0.012). Orchestrator: `here − unknown`
+7.0 ms (p = 4.4 · 10⁻⁶), `elsewhere − unknown` +5.9 ms (p = 0.00024). Draw 1, on the same code, read +2 ms
(p = 0.47) at the agent. Each class's sign-ins go to the shard its email hashes to, and the three classes cover
different mixes of shards and so of colos: in draw 2, with the agent in MIA, `here`'s 40 users had 20 on EWR shards
and 15 on MIA ones, `unknown`'s 16 and 19. A class whose users sit farther from the agent is slower whatever the
code does, so these readings do not separate an existence oracle from that placement. The samples do not record
which user or shard each one went to, so this evidence cannot settle it: c4a-11's reading is **open** (reported,
not part of the verdict, per "The scaling statement").

**What D-111 now says.** Draws 1 and 2 both do not scale, so at most one of the three can: **R8's result under D-111
is "does not scale"**, whatever draw 3 would read. Draw 3 has not been run.

### D-112 and D-113 (owner, 2026-12-15)

- **D-112: R8 ends "does not scale".** Under D-104's rule with D-110's T1 and D-111's majority of draws, draws 1
  (5.74×, 89.4 % served) and 2 (6.06× T1, 94.4 % served) both miss the bar, so R8's result is "does not scale" and
  draw 3 is not run. #250 closes with this exit criterion recorded as unmet. What the draws show is carried to a
  milestone-2 issue: the Auth DO's sensitivity to the host (on the shards whose host kept N = 1's cost per operation,
  N = 8 served ≥ 98.8 %, with one exception; the hosts whose CPU per operation at the verdict step was 1.28–1.63×
  N = 1's, by the analysis' `matchedRate`, capped their shard at N = 1's ceiling).
- **D-113: c4a-11's open reading is settled before v0.11.0 ships.** The timing harness records each sample's user,
  directory shard and home shard, and draws each class's users so that every shard holds the same number of each;
  one timing-focused remote run then compares the classes within each shard. If existing and unknown users are
  distinguishable within a shard, that is a security finding, fixed before the release.

## D-113's timing-only run (`d113-timing`): no c4a-11 difference detected, draw 2's size excluded

`timing --n 8 --label d113-timing` (main at 69d88c9c, #443's harness: each class's users balanced per directory
shard, every sample attributed, the van Elteren test within directory shards deciding) ran on 2026-12-15 from 14:02
to 14:55 UTC and completed (outcome `ok`, exit 0). Teardown verified by the harness and by a separate listing of the
account (0 `ember-bench-*` scripts, 0 Durable Object namespaces). Cost: 92,285 rows written, ≈ $0.12 (estimated
≈ $0.15). Evidence: `evidence/auth-r8-n8-d113-timing.json`, `-d113-timing-log.txt`, analysis
`evidence/auth-r8-analysis-d113-timing.json` (`bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label
d113-timing`; its recomputation of the stratified tables from the raw samples matches the harness'). Users: 4,000
seeded, 63 `elsewhere`; each class had 5 users on every directory shard, so 125 samples per class per shard at each
vantage; all 6,000 samples answered 401. Agent in MIA (3 chunks); shards 0 ATL, 1 EWR, 2 EWR, 3 ATL, 4 MIA, 5 ORD,
6 ORD, 7 ATL.

| Pair | agent, by directory shard (decides) | agent, unstratified | orchestrator, by directory shard | orchestrator, unstratified |
|---|---|---|---|---|
| `here − unknown` | +0.25 ms, p = 0.34 | +5 ms, p = 0.37 | +1.1 ms, p = 0.79 | −1.3 ms, p = 0.69 |
| `elsewhere − unknown` | −1.6 ms, p = 0.71 | +1 ms, p = 0.94 | −1.8 ms, p = 0.14 | −4.8 ms, p = 0.12 |
| `elsewhere − here` | −1.9 ms, p = 0.29 | −4 ms, p = 0.32 | −2.9 ms, p = 0.27 | −3.4 ms, p = 0.24 |

By home shard (the pairs with `elsewhere`) nothing reads either (every p ≥ 0.10).

**The size of each difference** (#444's review: a test that does not reject does not show the absence of a
difference). `bun docs/spikes/remote/scripts/auth-r8-timing-power.ts --label d113-timing` writes
`evidence/auth-r8-power-d113-timing.json`. Per pair and vantage it gives three things, all seeded:
- the stratified shift by directory shard: each shard's Hodges–Lehmann shift, averaged with van Elteren's weights;
- its 95 % bootstrap interval, resampling each class within each shard, 2,000 draws;
- the smallest shift the deciding test (α 0.01) detects with 80 % power on these samples. For this, each class is
  drawn from its shard's pooled samples, and the first class is moved by δ, 400 draws per δ.

| Pair | agent: shift, 95 % interval | agent: detectable at 80 % | orchestrator: shift, 95 % interval | orchestrator: detectable at 80 % |
|---|---|---|---|---|
| `here − unknown` | +0.9 ms, [−1.5, +3.5] | 4 ms | −0.5 ms, [−4.9, +3.8] | 7.5 ms |
| `elsewhere − unknown` | −0.8 ms, [−3.1, +1.6] | 4.5 ms | −3.3 ms, [−7.8, +1.3] | 7.5 ms |
| `elsewhere − here` | −1.9 ms, [−4.3, +0.5] | 4.5 ms | −2.7 ms, [−7.1, +2.3] | 7.5 ms |

**c4a-11: no difference detected** at either vantage: by directory shard (the deciding test), by home shard, or
unstratified (every p ≥ 0.10). This is absence of detection, not proof of equivalence. What the run does bound is
the size of the gap:
- The existence pairs (`here − unknown`, `elsewhere − unknown`) have 95 % intervals with upper ends of +1.3 to +3.8 ms.
- The deciding test would have caught, with 80 % power, a shift of 4 to 4.5 ms at the agent and 7.5 ms at the
  orchestrator.

So draw 2's existence readings are excluded with the classes balanced per shard. Those readings were, at the agent,
+18 ms and +12 ms, and at the orchestrator, +7.0 ms and +5.9 ms. A gap under the intervals' upper ends (+3.8 ms at most)
is not ruled out by this run. It resolves shifts down to 4–4.5 ms at the agent and 7.5 ms at the orchestrator, so
resolving smaller gaps would take a larger run, down to the floor that remote jitter sets.

**Draw 2's cause is a hypothesis this run supports, not one it tested.** The hypothesis is placement: the classes'
uneven mixes of shards, and so of colos and hosts. In draw 2, `here` had 20 of its 40 users on EWR shards and
`unknown` had 16, the agent was in MIA, and two shards cost 1.6× per operation. This run balanced the classes and the
gap went away. No run re-created draw 2's unbalanced design to bring the gap back, so the cause is the likely one,
not a measured one.

**D-113 is settled with no security fix** on this evidence: no difference within shards, and draw 2's size excluded.
D-113's rule, set before the run, was a difference detected within a shard; it set no equivalence margin, so the
intervals above are the bound this run gives, not a margin it meets.
v0.11.0 can ship. The account-existence question stays as c4a-11 left it: a residual gap smaller than this run's
resolution (4–4.5 ms at the agent, 7.5 ms at the orchestrator) is not excluded.

