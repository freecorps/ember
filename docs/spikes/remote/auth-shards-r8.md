# R8: the sharded-Auth remote run, plan (issue #250, D-74, D-83, D-101, D-103)

**Status: plan, not run.** Nothing here was deployed. The harness is in this PR and was run end to end on Miniflare
at a tiny scale ([`auth-shards-r8-dry.md`](auth-shards-r8-dry.md)). The manager runs the remote part. Everything below
that says "the run" is what the harness does when started with `run --n 1`, then `run --n 8`.

R8 is the exit criterion of #250 for Auth: **does the sharded Auth DO scale?** It folds in three remote checks the
earlier slices deferred to it:

- Q12's Worker-path `/get-session` (D-74);
- c4a-11's timing pairs (D-83);
- #413's `getAlarm()` probe.

It reuses B1's method ([`auth-b1.md`](auth-b1.md), D-64) and B1's harness, extended to N shards.

## At a glance

**First remote run (2026-12-14): "does not scale", 3.6×.** Two of the eight shards ran about 2× slower and the load
generator let them cap all eight. Results, diagnosis and what follows (D-107): [`auth-shards-r8-results.md`](auth-shards-r8-results.md).

**The re-run (D-107): N = 8 only, ≈ $1.15, ≈ 0.85M rows, under the 1.0M hard stop.** N = 1's evidence (T1 = 405.1)
stands and sizes it. The harness changed before it, the pass condition did not:

- the load generator's agents are partitioned by home shard, so a slow shard skips only its own ticks, and every
  step counts offered, served, skipped, failed and latency per shard ([The harness](#the-harness));
- every shard runs a fixed calibration workload after the smoke and after the ramp, and reports its colo; the
  analysis names any shard over 1.4× the median CPU per unit, and hosts are not re-drawn
  ([Calibration and colo](#calibration-and-colo));
- the analysis adds a matched-rate comparison and each shard's state at the verdict step;
- the keyed placements are recorded before the place key is deleted; the budget counts the seed's rows as it
  imports them; Cloudflare's invocations are read by `status` and `type`.

Proved locally first ([`auth-shards-r8-dry.md`](auth-shards-r8-dry.md), "The decoupling test").

| | N = 1 | N = 8 |
|---|---|---|
| Seeded users (D-103) | 40,000 | 40,000 |
| Rows written per seeded user (measured locally, seed route) | 12 | 16 |
| Planned rows written, whole run (all namespaces) | ≈ 0.60M (≤ 0.70M) | ≈ 0.83–0.85M (≤ 0.97M with the optional step) |
| Hard stop (Cloudflare's counters) | 1.0M rows | 1.0M rows |
| Planned cost | ≈ $0.75 | ≈ $1.15 |
| Custom Domain / DNS | none (`workers.dev`) | none (`workers.dev`) |

- **Pass condition, fixed before the run:** N = 8 serves ≥ 95 % of Q2's full mix, with ≤ 1 % errors, offered at
  6 × T1, where T1 is the most operations per second the N = 1 ramp served. That is ≥ 75 % scaling efficiency,
  Appendix B's B2 rule. See "The scaling statement".
- **D-103's 40k: confirmed.** 40k users fit the 1.0M hard stop at both N, with profile sync off. See "Rows per
  seeded user".

## Contents

1. [What is measured](#what-is-measured)
2. [The scaling statement](#the-scaling-statement)
3. [Q12: the Worker-path `/get-session`](#q12-the-worker-path-get-session)
4. [c4a-11: the timing pairs](#c4a-11-the-timing-pairs)
5. [#413's probe](#413s-probe)
6. [The harness](#the-harness)
7. [Calibration and colo](#calibration-and-colo)
8. [The N > 1 adapter and the switch to `ember.shards`](#the-n--1-adapter-and-the-switch-to-embershards)
9. [Seeding](#seeding)
10. [Rows per seeded user (D-103)](#rows-per-seeded-user-d-103)
11. [Budget and cost](#budget-and-cost)
12. [Step order](#step-order)
13. [Abort rules](#abort-rules)
14. [Resources, DNS and D-66](#resources-dns-and-d-66)
15. [Teardown and its verification](#teardown-and-its-verification)
16. [Evidence](#evidence)
17. [Reproduce](#reproduce)
18. [Files](#files)

## What is measured

R8 runs twice, as two separate deployments: N = 1, then N = 8. Each run stays under its own hard stop. The
N = 8 ramp is sized from N = 1's evidence, so N = 1 runs first.

Both deployments are the same app:

- `ember init --auth`'s sample, written by the CLI's own `init()`;
- the organization plugin kept, as a sample of a real config;
- profile sync off (D-103);
- `ember.refresh.mode: "worker"`, so b5's Worker refresh and Q12's Worker `/get-session` run their real code;
- Better Auth's rate limiter on, with each synthetic client's address from `x-bench-ip`, as in B1;
- built and deployed by the CLI's `deploy()`.

At N = 8 every Auth shard is created with the location hint `enam`, where the load agents run (D-c17). At N = 1 the
shard is placed by its first request, which the load generator relays from `enam`. The status route records each
shard's Durable Object id, and the analysis reads each shard's colo from Cloudflare's invocation dataset.

**Fixed steps.** Each operation runs alone, at a fixed rate, in its own minutes (B1's method, D-64). Each step
starts 5 s into a minute and ends 5 s before a minute ends, so the per-minute counters separate the steps.

| Step | Request | Rate | Length |
|---|---|---|---|
| idle | none | | 1 min |
| `gs` | `GET /api/auth/get-session` with `x-ember-grant: none`: the DO path, a renewal each | 60/s | 3 min |
| `r` | `GET /api/auth/token` without a grant: the DO-path refresh | 60/s | 3 min |
| `si` | `POST /api/auth/sign-in/email`, a random seeded user, a new client address per request | 10/s | 3 min |
| `su` | `POST /api/auth/sign-up/email`, a new user per request | 4/s | 3 min |
| `lk` | the Auth DO's part of a `sensitive` check alone (`lookupSession` by session id, on the session's shard) | 150/s | 3 min |
| `se` | `POST /api/mutation` of a `sensitive: true` mutation, JWTs of 6,000 random users, 16 app shards | 150/s | 3 min |
| `gsW` | `GET /api/auth/get-session` with the session's grant: Q12's Worker path | 60/s | 3 min |
| `rW` | `GET /api/auth/token` with the session's grant: b5's Worker refresh | 60/s | 3 min |
| timing | c4a-11's pairs (below) | one at a time | ≈ 2–4 min |
| ramp | Q2's full mix in its proportions, 1 min per step | rising | until saturation |

- The `se` step's JWTs are minted in a minute of their own before it.
- The `gsW` and `rW` sessions get their first grant in a minute of their own before each step (the `prime`: one
  DO-path `/get-session` each, 3,600 sessions per step).
- B1's `okL` and `ok` steps (the limiter's `consume` alone) are dropped. B1 measured them, and Q12's step measures
  the real path the `consume` sits on.

**The ramp.** Q2's full mix per unit u, B1's proportions:

- `gs` 464·u/s, `si` 46.4·u, `su` 4.8·u, `lk` 464·u, `r` 116·u;
- 1,095.6·u operations per second in all;
- one minute per step (55 s of load, from :02).

A ramp stops at the first step that serves < 95 % of its offered load, or has more than 1 % errors. A `gs` p50 over
5 × the first step's is a guard only.

- **N = 1:** u = 0.1, 0.2, … 0.8. B1 saturated one Auth DO at u = 0.3–0.4 (310–380 ops/s).
- **N = 8:** three steps sized from N = 1's T1 (next section): a warm step, the verdict step and the efficiency
  step. The efficiency step runs only if it fits the budget.

**Per-operation DO time** is B1's unit: Auth DO CPU per operation.

- The source is `durableObjectsPeriodicGroups.cpuTime`, unsampled, per object, per ≈ 60 s period.
- One period inside a step is one sample. The step's value is the median, with the range.
- At N = 8 an operation's work is not all on its user's home shard: the limiter's remote `consume`, the directory,
  the pad. So the per-operation figure is **every shard's CPU over the step's operations**.
- The per-shard split is reported beside it: each shard's CPU-s/s, and its CPU over its own operations. The load
  generator counts each completed request under the shard the request named (`okByShard`).

**Capacity.** C per shard is B1's: the shard's CPU-s/s in the ramp step where the deployment stopped keeping up.
The analysis reports:

- each shard's CPU-s/s at every ramp step, with max over mean;
- the operation count per shard, with max over mean;
- so a failure names the shard and the operation that saturated first (Appendix B, B2's fail clause).

Also recorded: client latency p50/p99 per step, the agents' colos, rows written and read per operation, DO requests
per operation (invocation dataset), grants and renewals on the Worker paths.

**Per shard (D-107, the re-run).** Every step and ramp row also records, per Auth shard: the ticks offered, served,
skipped, failed and late, and the latency p50/p95/p99 (`byShard`, `offeredByShard`, `skippedByShard`,
`failedByShard`, `servedByShard`). Run 1 counted completions per shard only, so a skip could not be placed. A
failure with no shard to charge (a coupled agent's draw that threw) counts in `failed` and `unattributed`, never as a
shard.

**Cloudflare's invocation errors are not failures.** `durableObjectsInvocationsAdaptiveGroups`' `errors` counts every
invocation whose status is not `success`, `clientDisconnected` included: on `jsrpc`, the caller's side of an RPC that
had already returned. Run 1's 48,560 "errors" were that (≈ every `gs`, `r` and `su` invocation, with 0 failed
operations). The analysis's `invocationStatus` therefore marks each `status|type` key with `failure` (null when the
status was not queried, as in run 1), sums `failureErrors` over the keys that are failures, and puts the load
generator's own `ok` and `failed` beside each step's figures; the failure count is the load generator's.

## The scaling statement

Written before the run. The analysis (`scripts/auth-r8-analyze.ts`) computes it and nothing else decides it.

- **T1** = the most operations per second the N = 1 ramp served, over all its steps. The N = 1 ramp must have
  saturated: if it never did, T1 is a lower bound and the verdict is "incomplete". The N = 1 ramp goes to u = 0.8,
  twice B1's knee.
- **The verdict step at N = 8** offers the mix at u_v = ⌈6 · T1 / (1,095.6 × 0.95)⌉, rounded up to 0.05. So even
  served at exactly 95 %, it serves ≥ 6 × T1.
- **"Scales"** = the verdict step serves ≥ 95 % of its offered operations, with ≤ 1 % errors. Then N = 8 sustained
  ≥ 6 × T1: aggregate throughput ≥ 6× N = 1's, i.e. ≥ 75 % scaling efficiency.
- **"Does not scale"** = the verdict step serves < 95 %, or errs > 1 %. The report names the shard whose CPU-s/s
  is highest at the step before, and the operation whose per-op CPU grew most from N = 1 to N = 8.

**Why 6×, not 8×.** This is Appendix B's B2 rule. At N = 8 every operation pays costs N = 1 does not:

- the pad: a dummy credential lookup on another shard for a sign-in whose email is not on the shard asked (c4a);
- the limiter's `consume` on the address's shard, remote for 7/8 of requests;
- the directory entry, its index and the binding a sign-up writes on the email's shard (+4 rows, D-103);
- the Worker refresh tier reading N feeds instead of one;
- the imbalance of a keyed hash over 40k users and random client addresses.

B2's note predicted ≈ 7×. 6× leaves room for those costs and for the noise between two deployments. Below 6×, one of
them is larger than the design assumed, and that is the finding.

**Why an aggregate rate, not per-shard load.** The question #250 asks is the app's capacity. The per-shard load at
the verdict step (CPU-s/s, max over mean) is reported as the diagnostic.

**Reported, not part of the verdict:**

- T8, the most the N = 8 ramp served, and T8 / T1. A lower bound if N = 8 never saturated, which is the expected
  case unless the efficiency step runs.
- Per-operation scaling: 8 × t(N = 1) / t(N = 8) for each operation's Auth CPU. Flagged below 6. Sign-in, with the
  pad and a remote `consume`, is the likeliest to flag. It is labelled **"at 1/N the per-shard rate"**
  (`perOpScalingBasis`): a fixed step runs one rate at both N, so each N = 8 shard serves 1/8 of it, where fixed
  per-call costs weigh more (run 1: `gs`, `r`, `lk` at 1.36–1.41× N = 1's CPU per op, against 1.15–1.20× at matched
  rates).
- **Matched rates** (`matchedRate`, D-107): each N = 8 ramp step's per-shard CPU per mix op against N = 1's ramp
  interpolated at the same per-shard rate; the median over shards, with and without the calibration's slow shards.
  On run 1's evidence: 1.22× at u = 0.8 and 1.17× at the verdict step.
- **Each shard at the verdict step** (`verdict.shards`): offered, served, skipped, failed, its CPU-s/s against the
  knee (`kneeCpuSPerS`: N = 1's CPU-s/s at the step where it stopped keeping up, 0.69 in run 1), its calibration
  factor and colo. `saturatedShards` names a shard that served < 95 % of its ticks or ran at ≥ 90 % of the knee. The
  knee is a CPU-s/s level, the same for every shard: run 1's slow shards saturated at 0.75–0.76 CPU-s/s, about
  N = 1's, with half the ops. On run 1's evidence it names shards 0 and 7.
- Whether a shard's CPU-s/s at the verdict step exceeds B1's C (0.61–0.71), which would mean it was at its knee.

**Comparability.** N = 1 and N = 8 run the same build, at the same user count (40k), from the same agents' location,
one after the other. B1's 1M numbers are not the baseline: B1's knee moved 12 % between 50k and 1M users, and R8 does
not seed 1M (D-103). The N = 1 run's per-operation CPU and C are compared with B1's 50k row as a check of the harness.
A difference over 25 % is flagged in the report, not used.

## Q12: the Worker-path `/get-session`

D-74 folds Q12's remote proof into this run. The app runs `ember.refresh.mode: "worker"`. The `gsW` step sends
each session's newest grant (`x-ember-grant`), which the Worker answers from the grant and the refresh tier's
snapshot without the Auth DO. The `gs` step sends `x-ember-grant: none`: the DO path. The `rW` and `r` steps do the
same for `/token`.

Recorded per step:

| Measure | Expected (Q12, D-67, D-70) | Source |
|---|---|---|
| Auth DO requests per operation | `gsW`, `rW`: ≈ 0, apart from the tier's feed reads per isolate. `gs`, `r`: ≈ 1 | invocation dataset per minute ÷ the step's operations (dry run: the probe) |
| Auth DO CPU per operation | `gsW` far below `gs` | periodic events |
| Grants answered, renewals | every answer carries a grant; renewals only where a grant was dropped | `set-auth-grant` on each answer, counted by the agents |
| Rows written | 0. D-67: no limiter `consume` on the Worker `/get-session` | periodic events |
| Client latency p50/p99 | `gsW` below `gs` | agents |

- **The tier caveat.** `workers.dev` has no Cache API tier, so the refresh tier is per isolate. The feed reads per
  operation are an upper bound on what a Custom Domain would see.
- **The prime.** It is the client's first `/get-session` after the grant expires: one DO request each. It runs in
  its own minute, so it does not count against the Worker step.
- **The state-change bump (D-70)** is not exercised: no user changes state during the step.

## c4a-11: the timing pairs

D-83 joins c4a-11's pairs to this run, with the same classes and test as the local measurement
(`docs/spikes/local-bench/auth-shards-timing.ts`, c4a as built). Each sample is a wrong-password sign-in, sent one at
a time, the classes interleaved in a seeded random order, each from its own client address.

**Classes:**

- `here`: a seeded user whose email's directory shard D is its home;
- `elsewhere` (N = 8 only): users seeded on D + 1 mod 8, so the email's shard answers through the redirect (the
  `x` prefix of `derive.ts`);
- `unknown`: an email nobody registered.

**Pairs:**

| N | Pairs |
|---|---|
| 8 | elsewhere − unknown (A18's pair); elsewhere − here |
| 1 | here − unknown (N = 1's own gap, the yardstick) |

- 1,000 samples per class (80 in the dry run).
- **Users are reused within a class:** every class cycles the same number of users, 40 (at N = 1 `PLAN.elsewhere`,
  20 in the dry run; at N > 1 5 per directory shard, see below): 1,000 samples is 25 wrong-password sign-ins per
  user, `here` and `unknown` included. That times the
  same path every time: Better Auth has no per-account lockout (only the two-factor plugin counts failures, and the
  app does not enable it), and its limiter keys by client address, which is new per sample. The local c4a-11
  measurement reused its 40 users per class the same way. **Until the re-run's attempt 3** the harness did not do
  what this said: `here` and `unknown` drew 1,000 distinct emails each, and only `elsewhere` reused its 40, so only
  `elsewhere` met warm rows (run 1's pairs and attempts 2 and 3 were measured that way; see the results' "Re-run,
  attempt 3").
- **The test:** two-sided Mann-Whitney U, normal approximation with tie correction (`auth-r8/stats.ts`).
  "Distinguishable" = p < 0.01. Reported with both medians, their difference and z.

**Two vantages:**

- **An agent in `enam`.** Its clock (workerd's) advances only on I/O, at ms resolution: the samples are coarse,
  closer to an attacker's view.
- **The orchestrator's machine**, µs clock, over the public Internet: the network's jitter, also an attacker's view.

Local results, for reference: elsewhere − unknown 0.07 ms, z 10.3 (after review B, N = 4, 1,200 per class), against
N = 1's own 0.04 ms.

**Answer statuses.** Every sample must be a 401. Any other answer (a 429 from the limiter, a 5xx) stops the step,
since then the samples do not time the wrong-password path. Each request has its own address, so the limiter's
per-address rule never fires.

Raw samples are in the evidence (numbers only); their SHA-256 sits next to each table.

### Balanced per shard, attributed per sample, tested within shards (D-113)

D-111's draw 2 read every pair distinguishable at both vantages (`here − unknown` +18 ms at the agent, p = 2·10⁻⁸),
where draw 1, on the same code, read +2 ms (p = 0.47). Each class's sign-ins go to the shards their emails hash to,
and the shards sit in different colos on hosts of different speeds (up to 1.6× in CPU per operation): in draw 2,
with the agent in MIA, `here` had 20 of its 40 users on EWR shards and `unknown` 16. The samples did not record which
user or shard each one hit, so the evidence could not tell an account-existence oracle from placement
([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-111's draw 2" and "D-112 and D-113"). Since D-113:

**Balanced classes (N > 1).** Each class's users are chosen so that every directory shard holds the same number,
`timingPerShard` = 5 (40 per class at N = 8):

- `here`: among the seeded users, in index order, the first 5 whose email's directory shard is D, for every D;
- `unknown`: the same over the never-created `z` emails;
- `elsewhere`: the run seeds the fewest `x` users, from index 0, that put 5 on every directory shard
  (`elsewhereTarget`; 69 on average at N = 8, 51–94 in 90 % of draws; before D-113 a fixed 40), then picks 5 per D.
  Their homes are D + 1, so the homes balance too.

A shard a class cannot fill refuses the step before anything is armed. Both vantages cycle the same lists, every user
equally often (1,000 / 40 = 25 times; the harness refuses a count that does not divide). N = 1 is unchanged: users
0 … 39 of `here` and `unknown`.

**Attribution.** For every sample the evidence records, per vantage and class, in arrays parallel to `samples`
(`timing.attribution.<agent|orchestrator>.<class>`):

| Field | Meaning |
|---|---|
| `i` | the user's index in its class (`derive.ts`'s `emailOf(run, i, class)`) |
| `pos` | the sample's position in that vantage's interleaved order (0 … 2,999) |
| `dir` | the email's directory shard |
| `home` | the user's home shard: `dir` for `here`, `dir + 1` for `elsewhere`, null for `unknown` |
| `pad` | A18's pad shard (the one more `credentialHash` a sign-in its directory shard answered itself makes: `here` and `unknown`); null for `elsewhere` (redirected, no pad) and at N = 1 |
| `rl` | the shard of the sample's limiter bucket (`rl:<address>\|/sign-in/email`; the address is new per sample) |

Beside them: `timing.users` (each class's list: `i`, `dir`, `home`, `pad`), `timing.balance` (samples per directory
and home shard, per class and vantage), `timing.agentSeed` (the agent's order is reproducible from it) and
`timing.design`. Shard numbers and user indices only: no email, key or token. The agent records `i` and `pos` itself
and derives each user's `dir` and `home` with its own copy of `derive.ts`; the orchestrator refuses the result if any
of them differs from its own lists, or if any user was not sampled exactly as often as the others.

**The stratified test.** Each pair, at each vantage, is tested within directory shards with van Elteren's stratified
rank-sum test (`auth-r8/stats.ts` `stratifiedPair`): per shard s, the same Mann-Whitney U as the unstratified test
(normal approximation, tie correction); then T = Σ_s (U_s − n1_s·n2_s/2) / (N_s + 1), with variance
Σ_s σ_s² / (N_s + 1)², z = T / √Var, two-sided p. Ranks are only compared within a shard, so a slower colo or host
cannot read as a class difference. It reports, per pair and vantage (`timing.stratified.<vantage>.<pair>`):

- `byDir`: per shard, both medians, their difference, z and p (`strata`, diagnostics: one test per shard, no
  multiplicity correction); pooled, the difference (the shards' median differences weighted n1·n2/(N + 1), as the
  test weighs them), the median of the shards' differences, z, p and "distinguishable" at p < 0.01;
- `byHome` (the pairs with `elsewhere`): the same, by home shard. `unknown` has no home; it is grouped by the shard
  that answers it, its directory shard.

**Which test decides.** The stratified test by directory shard (`byDir`), per pair and vantage, at p < 0.01 (the same
alpha as before). `here − unknown` and `elsewhere − unknown` distinguishable there, at either vantage, is the reading
D-113 calls an existence oracle. The unstratified tables (`timing.agent`, `timing.orchestrator`) stay as they were,
beside it, so the size of the placement confound is visible: the two disagree by about that much. `byHome` and the
per-shard rows are diagnostics. Older evidence has no attribution: its stratified tables read null.

The statistic is checked on synthetic samples (fixed seeds; `bun test docs/spikes/remote/auth-r8/stats.test.ts`, and
`stratifiedSelfTest` in every dry run, recorded in the evidence JSON as the top-level `timingStatsSelfTest`, not
in the log): shard offsets alone with uneven class
mixes read distinguishable unstratified and not stratified (and ≤ 6 of 200 draws stratified, alpha 0.01); a 2-ms
per-class shift reads distinguishable stratified in 50 of 50 draws.

**The timing-only mode** (`auth-r8.ts timing --n 8 --label <x>`): D-113's remote run. The same refusals (existing
`ember-bench-*` resources, existing evidence or log), deploy, smoke, `cal-smoke` (each shard's colo and CPU per unit),
D-66, budget hard stop, `runWithTeardown`, teardown verification and evidence names as `run`; it seeds 4,000 users
(`TIMING_USERS`) and the `elsewhere` users the shards need, runs the pairs exactly as `run` does, reads the analytics
and the exceptions, and tears down. No fixed step, no ramp, no `cal-ramp`, no #413 probe. Its abort rule is the
same: any non-401 answer makes the timing invalid and the run fails. Estimated at the start and recorded
(`costEstimate`): remotely, with 4,000 users, ≈ 110k rows written, ≈ $0.15, against the full run's ≈ $1.03;
≈ 45 minutes. Its local twin is `dry --n 8 --timing-only`, which keeps the dry plan's 500 users (`DRY.users`), so the
estimate it prints is lower (≈ $0.043, 32,160 rows, in `auth-r8-dry-n8-timing-only-log.txt`).

## #413's probe

Deployed once, during the N = 1 run, as `ember-bench-auth-r8n1-alarm`:

- the Worker [`workers/alarm-probe.js`](workers/alarm-probe.js), class `AlarmProbe`, with one fix from the dry
  run: as committed it answered 500 on workerd. It stored the alarm handler's `AlarmInvocationInfo` and returned it
  over RPC, which cannot serialize it (`DataCloneError`). It now copies `isRetry` and `retryCount`. Cloudflare's
  runtime would have failed the same way;
- uploaded by the harness under the `ember-bench-*` name;
- one `GET /probe` (≈ 20 s), which returns the four cases' `getAlarm()` answers as JSON;
- then the Worker is deleted.

The answers go into the evidence verbatim, and into `docs/design/auth-sharding.md`'s "c2 as built", c2-15, next to
workerd's (#413). Workerd's own answers come from the same Worker on Miniflare in the dry run.

## The harness

Extended from B1's harness, file by file:

| File | Role | From B1 |
|---|---|---|
| [`scripts/auth-r8.ts`](scripts/auth-r8.ts) | The orchestrator: dry run, seed-rows probe, deploy, seed, steps, budget, analytics, teardown | `scripts/auth-b1.ts` |
| [`auth-r8/adapter.ts`](auth-r8/adapter.ts) | **The one place N > 1 is turned on** (next section) | new |
| [`auth-r8/shim.ts`](auth-r8/shim.ts) | Bench-only stand-in for `@freecorps/ember-auth/lazy`: the bench routes, the adapter's settings, the dry run's probe | `auth-b1/shim.ts` |
| [`auth-r8/derive.ts`](auth-r8/derive.ts) | Synthetic users: emails, ids, tokens, home and directory shard, from a seed key. Shared by the shim, the load generator and the orchestrator | B1's derivation, plus placement |
| [`auth-r8/loadgen.ts`](auth-r8/loadgen.ts) | The open-loop load generator (Durable Object agents) | `workers/authgen-b1.js` |
| [`auth-r8/stats.ts`](auth-r8/stats.ts) | Mann-Whitney U, the latency histogram, the calibration's 1.4 × median rule | `local-bench/auth-shards-timing.ts` |
| [`auth-r8/calibration.ts`](auth-r8/calibration.ts) | The calibration workload (D-107) | new |
| [`auth-r8/tail.ts`](auth-r8/tail.ts) | The exceptions' capture: Cloudflare's tail of both Workers (Miniflare's structured logs locally), folded into scrubbed counts per message | new (re-run, attempt 1) |
| [`scripts/auth-r8-analyze.ts`](scripts/auth-r8-analyze.ts) | Offline analysis and the verdict | `scripts/auth-b1-analyze.ts` |

**How it builds and deploys.**

- `writeProject` runs the CLI's `init()` and patches the sample's `auth.config.ts`, `schema.ts` and `users.ts`. The
  patches are printed in the script.
- The build is the CLI's own `buildWorker`, through `deploy()`. The shim is aliased over
  `@freecorps/ember-auth/lazy`, as B1 did.
- The only build input outside the CLI is the adapter's esbuild `define` (`__EMBER_R8__`).
- The deploy is `deploy(project, { env, adminToken, registry: false, token, wait })`, as an operator's
  `ember deploy` runs it.

**The load generator.** Open loop, as B1's:

- **Fixed rate.** Request k leaves at startAt + k / rate, whatever the earlier ones are doing. Latency is measured
  from the intended send time.
- **At most 6 requests in flight per agent.** A tick that finds them all busy is `skipped`: the target is not
  keeping up.
- **Agents are partitioned by home shard (D-107).** Run 1's agents drew users from every shard under one in-flight
  cap, so requests stuck on two slow shards filled every agent's slots and the skips fell on all eight alike: one
  slow shard capped all N. Now each agent of an op serves one shard k (`shard` in its task):
  - per shard, ⌈rate_k / 12⌉ agents (15 for `lk` and `se`, 3–4 for sign-in and sign-up) at rate_k = rate × share_k,
    so a saturated shard skips only its own agents' ticks;
  - share_k is what a uniform draw over the op's targets gives shard k: the seeded users per home (`gs`, `r`, `si`,
    `lk`), the minted sessions' homes (`se`), the primed sessions' homes (`gsW`, `rW`), 1/N for sign-ups. The rates,
    the op mix, the step order and the users' distribution are the plan's; the agent count grows by the rounding up
    per shard (≈ 96 agents for `gs` at the verdict step instead of 91);
  - an agent draws its users uniformly among shard k's (it redraws until the user's home is k), so the users of
    each shard are drawn as before;
  - Each request is charged to one shard, known before it is sent: a session's or user's home (`gs`, `r`, `lk`,
    `gsW`, `rW`, `se`: the shard of the session the check looks up). **Sign-in** is charged to the user's home (its
    email's directory shard: the seeded users live there), where the session is written. **Sign-up** is charged to
    its new email's directory shard D: the agent derives D before the request (`dirOf`), and the user, its directory
    entry and its session are created there. Their secondary calls (A18's pad, the limiter's `consume` on the
    address's shard, a remote directory step) go to other shards, by design, so a slow shard still slows other
    shards' sign-ins a little: a property of the product, not of the harness;
  - every tick is counted under its shard: offered, ok, failed, skipped, late, and a latency histogram;
  - **at least 2 agents per shard in a fixed step** (`FIXED_MIN_AGENTS`, after the re-run's attempt 1), so an
    agent's own fault shows on one agent of the pair and a shard's on both, and a lost agent leaves half of its
    shard's load running. The ramp keeps ⌈rate_k / 12⌉: only `su` changes there, and the per-shard in-flight
    capacity is part of the verdict step's sizing. About +48 agents per run, ≈ 400 rows.
- **Run 1's shard-agnostic agent** is kept as `coupled: true`, for the local decoupling test's contrast only.
- **A tick the agent itself sends over 50 ms late is `lagged`.** A step with > 1 % lagged ticks is invalid, because
  it measured the load generator.
- **Requests in flight 2 s after the end are aborted** and counted `late`.
- **A tick the agent is behind on yields to the event loop** (one `sleep(0)` per tick) instead of skipping the
  whole backlog in one synchronous burst, so a late agent's in-flight requests can complete as it catches up.
- **A restarted agent is reported, not measured** (after the re-run's attempt 1). Cloudflare retries a Durable
  Object's alarm after the object is reset. The retried alarm would replay the step from `startAt`, with the
  first invocation's counts lost. Each alarm now counts its invocations in storage (`attempt:<step>`) before any
  load. A second invocation, or `alarmInfo.isRetry`, writes a `restarted` result
  (`{ attempt, retryCount, at, intoStepMs }`) and sends nothing. The orchestrator reports it as a failed agent.
- **The timing agent runs in chunks** (after D-110's N = 8 run, attempt 1, whose single timing alarm passed
  Cloudflare's 15-minute wall limit on an alarm). Each invocation stops starting samples after 5 minutes (1 s in the
  dry run), stores its progress (`timing:<step>`) and re-arms the alarm at once; the next goes on in the same seeded
  order. Each chunk counts its own attempts (`attempt:<step>:c<chunk>`), so a reset inside a chunk is still
  `restarted`. Its result carries `chunks` and `chunkEnds`; the orchestrator waits up to an hour for it.
- **Each agent's result carries its timing**: `alarmFor`/`alarmAt`/`alarmLateMs` (when the alarm fired, against
  when it was armed for), `loopAt`/`loopLateMs` (the first tick against `startAt`), `firstLagAt`/`lastLagAt`; its
  errors per minute (`errorsByMinute`) and, for `se`, per app shard (`failedByTarget`). The colo lookup runs beside
  the step, with a 3 s timeout, instead of before it.

The agents are Durable Objects with the location hint `enam`. They drive the target over its public URL, so every
request goes through the Worker. At N = 8 each request's user lands on its real home shard: the Worker routes it,
and the agents only count where it went. New in R8:

- `okByShard`, and since D-107 every tick per shard (above);
- the `gsW`/`rW`/`prime` kinds (grants kept in each agent's storage; each agent primes and then serves its own
  shard's sessions, `ids`);
- the `timing` kind;
- `relay` (the first contact from the agents' location). Since the re-run's attempt 1, the smoke also relays one
  `POST /api/mutation` to each of the 16 app shards (`u:0`–`u:15`). Each must answer `200 ok`
  (`appShardsFirstContact`), so no app shard first boots inside a measured step. In attempt 1, 2 of the 16 did,
  inside `se`, because the warm step's 32 random draws missed them.

**The exceptions' capture** (`auth-r8/tail.ts`, after the re-run's attempt 1):

- Before the measurement, `run` opens Cloudflare's tail on the app Worker and on the load generator, as
  `wrangler tail --status error` does, plus `canceled` (`POST …/workers/scripts/<w>/tails` filtered on every
  outcome but `ok`; a `trace-v1` WebSocket; reopened after an unexpected close). `ok` events never leave Cloudflare.
- It keeps only counts, per script, entry point, outcome, status and scrubbed message. Each key also records its
  first and last time, its minutes, and up to 5 frame function names. `console.error` and `console.warn` lines
  count too.
- Scrubbing applies the run's redaction, then replaces URLs (path kept), IPv4 addresses, long hex ids and long
  tokens, and truncates to 300 characters. No request or stack path is kept.
- In `finish`, after the analytics, the capture stops into `exceptions`, with `byWindow` (events per step window,
  by each event's time) and `problems` (the capture's own failures). The tail is deleted by id. A failure there is
  `exceptionsFailure` and does not stop the teardown.
- Locally, the same fold runs over Miniflare's structured logs, behind a self-test (`exceptionsSelfTest`) that
  must pass before the measurement.

**The dry run's app runs with the Cache API off** (Miniflare's no-op cache; PR #425's review). That is what
`workers.dev`, where the remote runs serve it, gives the auth refresh path: no colo tier, so `r`'s `/token` without a
grant always takes the Auth DO (`auth-shards-r8-dry.md`, "After the re-run's attempt 1").
- The capture is evidence, not an abort rule. Cloudflare may sample a tail under load (open question).

## Calibration and colo

D-107, after run 1: two shards spent ≈ 2× the CPU of the others per unit of work, from their first boot, and the
harness could not tell a slow host from a code path. The re-run measures it.

- **The workload** ([`auth-r8/calibration.ts`](auth-r8/calibration.ts)): one unit is 500,000 xorshift steps (pure
  JS) and one recursive CTE of 1,000 rows (SQLite, no table, no write). Each Auth shard runs it on demand
  (`benchBurn`, in the shim: every R8 build, behind the bench routes' admin token, never in a package).
- **When:** after the smoke (and #413's probe), and after the ramp, in otherwise idle minutes. It starts at :05 of a
  minute at least 65 s after the last work, the shards one after another, 20 calls of 100 units each (2,000 units
  per shard; a unit took 1.25 ms of wall time on the dry run's laptop, so ≈ 2.5 CPU-s per shard), and the run waits
  65 s after it. So no other work shares a shard's ≈ 60-s periods with it.
- **What it gives:** Cloudflare's per-object CPU (`durableObjectsPeriodicGroups`) in those periods over the units:
  **CPU per unit per shard**. The analysis reports the median, max / median, and names every shard over 1.4× the
  median (`calibration.<label>.slowShards`). It flags a shard whose periods overlap another window (`sharedWith`).
- **Colo:** each shard's Durable Object fetches `https://cloudflare.com/cdn-cgi/trace` once and returns its `colo`.
  These are the objects' datacenter codes, kept in the evidence. The orchestrator's own colo is never asked or
  recorded (#413's probe already drops it).
- **It only reports.** A slow shard is named, never aborted on or re-drawn: a slow host is a condition a real
  deployment meets too (D-107). If one fails the bar again, the owner decides whether D-104 needs a host-noise
  allowance, with this data.
- **Cost:** ≈ 40 CPU-s and 320 calls over both calibrations; 0 rows written. Rows read, if Cloudflare counts a
  CTE's: ≤ 32M ≈ $0.03. Wall time: ≈ 2 × 3 min, mostly the idle gaps.
- **Locally** the shards have no CPU counter: the dry run reports the wall time per unit, timed by the Worker around
  each call, and null colos (no Internet request from Miniflare).

## The N > 1 adapter and the switch to `ember.shards`

D-101 shipped `ember.shards` last (c6d, #420). Before it, only the internal `testShards` flag
(`packages/auth/src/shards/flag.ts`) enabled N Auth shards, so the one place that enables N > 1 was isolated in
[`auth-r8/adapter.ts`](auth-r8/adapter.ts), behind `MECHANISM`. It is now switched: `MECHANISM = "ember.shards"`.

**As switched:**

- `authConfigEmber` writes `shards: 8, locationHint: "enam"` into the sample config's `ember: { … }`. At N = 1 it
  writes nothing.
- `deployExtras` passes `placeKeyOut` to `deploy()`. The CLI then:
  - draws K_place;
  - uploads it as `EMBER_AUTH_PLACE_KEY`;
  - writes the `EMBER_AUTH_SHARDS` record (`8@enam`);
  - writes the key to the file, which must not exist yet.
- `placeKeyAfterDeploy` reads the key back for the agents, and the run adds it to its redaction list. A dry-run
  `build` reads nothing.
- The shim passes the settings through untouched. `benchLayout` reads K_place from `env.EMBER_AUTH_PLACE_KEY` for the
  bench routes.
- **Locally (the dry run):** the CLI's `miniflareOptions` binds `EMBER_AUTH_SHARDS` and the key kept in the project's
  state directory, as `ember dev` does. The harness writes the run's own key there first, so the load generator knows
  it.
- R8 no longer imports the `testShards` flag.

**The switch, as done** (the follow-up PR after c6d):

1. `MECHANISM = "ember.shards"`.
2. c6d's `deploy()` option is `placeKeyOut` and its CLI flag is `--place-key-out`, as the adapter assumed.
3. c6d's `auth.config.ts` options are `ember.shards` and `ember.locationHint`, as assumed.
4. The `withTestShards` import and the testShards branches are deleted.
5. The dry run is re-run, and `auth-shards-r8-dry.md` gets the new build's digest.
6. The remote run deploys exactly what an operator deploys. N = 1 does not change, since no option is written.

Nothing outside `adapter.ts` reads `MECHANISM`, and the evidence records it. The shim's bench routes, the probe and
the seed route did not change at the switch.

## Seeding

**Path: the shim's seed route, which calls each home shard's own `importAuthTables`.** That is the Auth DO's import
RPC, the one `ember import` uses: Better Auth's adapter writes, the directory's reservations, the triggers.

- `POST /api/auth/_bench/seed` takes a range of user indices.
- It derives each user's email, ids and session token (`derive.ts`).
- It groups the users by home shard and calls each shard's `importAuthTables` in parallel, one transaction per
  shard per batch (2,000 users per batch).
- Each user gets one user row, one credential account (the password's scrypt hash, computed once per run) and one
  session (7 days, Better Auth's default; no slide during the run).

**Real home and directory shards.** At N = 8:

- each user's ids and session token are tagged with a bucket on its email's directory shard,
  D(email) = place(`email:` + email) mod N (D-c3);
- the user is imported into that shard, so home = directory shard, as a sign-up would place it;
- `withId` (placement.ts) accepts an imported id only in the row's bucket, so a wrongly placed user fails the
  import, not the run;
- the `elsewhere` users of the timing pairs are imported on D + 1.

**The checks, before any load:**

- the seed digest: SHA-256 over `i:home:dir` for every user, and the count per home;
- a sample of users, at least one per shard, through the real endpoints: sign-in, a new session on the user's home
  shard, `/get-session` (same user, a grant), `/token` (a JWT), `lookupSession` on the session's shard.

**Why this path, not sign-ups or B1's route.**

- **Sign-ups** cost 19 rows each at N = 8 (D-103), 3 rows of limiter buckets more, a Worker scrypt hash each, and
  the limiter's per-address rule.
- **B1's seed route** imported at N = 1 only.
- **The import route** writes what an operator's import writes, at N shards, at 16 rows per user (measured, next
  section). It needs no hook the packages lack.

## Rows per seeded user (D-103)

D-103 sized the seed from sign-up rows: 15 at N = 1, 19 at N = 8. R8 seeds through the import path, so the
prerequisite was to measure that path's rows at N = 1 and N = 8 locally, with PR #415's probe. The probe wraps the
Auth DO's `ctx.storage.sql.exec` and sums every cursor's `rowsWritten`.

- `scripts/auth-r8.ts seedrows`: SEEDROWS_USERS users after a warm-up import, the probe read before and after.
- Evidence in [`evidence/auth-r8-seedrows.json`](evidence/auth-r8-seedrows.json).

| | Rows per user | Per shard (N = 8) | Elsewhere users |
|---|---|---|---|
| N = 1 | **12** | | |
| N = 8 | **16** | 1.90–2.13 per seeded user on each of the 8 shards | 27.4 (40 users, the timing pairs only) |

- **N = 1: 12 rows per user**, exactly B1's 12 with profile sync off: a user, an account, a session, and their
  index entries.
- **N = 8: 16 rows per user** (+4): the email's directory entry and its index, the user's binding, and the user-meta
  row. The 8 shards' shares are 1.90–2.13 rows per seeded user each: the keyed hash spreads the users within ±7 %.
- **An `elsewhere` user costs 27.4 rows**: its directory reservation is remote (`reserve` and `deliver`, two more
  shards touched). Only the 40 timing users pay it.
- The warm-up import (first boot of each shard: the schema and the first-boot record) is outside these counts. It
  is ≈ 100 rows per shard.

**D-103's 40k is confirmed.** It holds at both N with profile sync off:

- **Seed:** 480,000 rows at N = 1; 640,000 at N = 8, plus 1,100 for the `elsewhere` users.
- **N = 8 total:** ≈ 0.83–0.85M with the ramp's mandatory steps.
- **Headroom under the 1.0M stop (less the 30k margin):** ≈ 120,000–140,000 rows. That is roughly the optional
  efficiency step, which runs only if the live counters leave room for it.
- **The most N = 8 could seed:** with T1 = 380 (the high end of B1's knee), the mandatory traffic is ≈ 212,000 rows,
  which leaves room for ≈ 47,000 users at 16 rows each.
- **Profile sync on** adds ≈ 3 rows per user (B1: 15 against 12), so 19 at N = 8. 40k users would project
  ≈ 0.97M, over the line with the margin. D-103's 35k for that case also holds (≈ 0.88M).

## Budget and cost

**Formula.** One run at N:

```
rows(N) = U · s_N                                   seeding (U users, s_N rows each, measured above)
        + Σ_step Σ_op rate_op · len_step · w_op,N   traffic (w: rows written per operation)
        + T_timing                                  timing pairs (wrong-password sign-ins: their limiter buckets)
        + A                                         the load generator's agents (≈ 10 rows per agent per step since
                                                    the restart mark; 8 before)
        + K                                         smoke, sample checks, the mint and the prime (≈ 20k, a margin)
```

The rows per operation are B1's, measured again at N = 8 in the dry run with the probe:

| Operation | B1, N = 1 | Dry run N = 1 | Dry run N = 8 | Used |
|---|---|---|---|---|
| `gs`, `r`, `lk`, `se`, `gsW`, `rW` | 0 | 0 | 0 | 0 |
| sign-in | 9 + ≈ 3 deferred | 9 | 9 | 13 |
| sign-up | 22 + ≈ 3 deferred (profile sync on) | 16 | 20 | 22 (N = 1), 26 (N = 8) |
| wrong-password sign-in (timing) | | 4 | 4 | 4 |

**The ramp's rows.** Only sign-in and sign-up write. The mix writes 46.4u · 13 + 4.8u · 22 ≈ 709u rows/s at N = 1
and 46.4u · 13 + 4.8u · 26 ≈ 728u at N = 8. A 55-s step writes ≈ 39,000·u (N = 1) or ≈ 40,000·u (N = 8) rows.

**Planned rows:**

| Item | N = 1 | N = 8 |
|---|---|---|
| Seed, 40k users | 480,000 | 640,000 + 1,100 (the 40 `elsewhere` users) |
| Fixed steps (si 10/s and su 4/s for 170 s) | ≈ 22,100 + 15,000 = 37,100 | ≈ 22,100 + 17,700 = 39,800 |
| Timing (1,000 per class, 2 vantages) | ≈ 16,000 | ≈ 24,000 |
| Ramp | u = 0.1 … 0.4 (B1's knee): ≈ 39,000; to 0.8 if it never saturates: ≈ 140,000 | warm + verdict for T1 = 310–380 (B1's knee; u_w 0.6–0.75, u_v 1.8–2.2): ≈ 96,000–118,000; the efficiency step (u 2.4–2.95) as much again, only if it fits |
| Agents, smoke, samples, mint, prime, the margin `K` | ≈ 25,000 | ≈ 30,000 |
| **Total** | **≈ 0.60M**; ≈ 0.70M if the ramp ran to u = 0.8 | **≈ 0.83–0.85M**; ≈ 0.93–0.97M with the efficiency step |

**The re-run (D-107): N = 8 only.** N = 1's evidence stands (T1 = 405.1, saturated at u = 0.4) and sizes it:
u = 0.8 (warm), 2.35 (verdict), 3.1 (efficiency, only if it fits).

| Item | Rows | Basis |
|---|---|---|
| Seed, 40k users + 40 `elsewhere` | ≈ 641,000 | 16 per user (run 1: 642,896 on the counters after the seed) |
| Fixed steps, timing, agents, smoke, samples, mint, prime | ≈ 95,000 | run 1 |
| Ramp: warm + verdict | ≈ 95,000 | ≈ 40,000·u per 55-s step |
| Calibration (two) | 0 | reads only |
| **Total** | **≈ 0.83–0.85M**, under the 1.0M hard stop (less the 30k margin) | run 1 at N = 8 wrote ≈ 775k |
| Cost | **≈ $1.15** | run 1 at N = 8 ≈ $0.95; ≈ $0.10 of agents more (partitioned) and the calibration's idle minutes |

The efficiency step (≈ 125,000 rows at u = 3.1) runs only if the live counters leave room for it, as before.

**Cost formula** (PLAN §18's list prices, no allowance left, as B1):

```
$ = rows_written / 1e6 · $1.00
  + DO_requests  / 1e6 · $0.15
  + Σ activeTime_s · 0.125 GB / 1e6 · $12.50
  + Worker_requests / 1e6 · $0.30
  + rows_read / 1e6 · $0.001
```

| Item | N = 1 | N = 8 | Basis |
|---|---|---|---|
| Rows written | 0.60–0.70M: $0.60–0.70 | 0.83–0.97M: $0.83–0.97 | above |
| DO requests | ≈ 0.25M | ≈ 0.6M | fixed steps ≈ 120k operations, a DO request each, 2 for sign-in and sign-up; the ramp's operations; the agents' alarms |
| DO duration | ≈ 15,000 s ≈ 1,900 GB-s | ≈ 40,000 s ≈ 5,000 GB-s | B1: the agents dominate (each agent is active for its whole step) |
| Worker requests | ≈ 0.25M | ≈ 0.55M | one per operation |
| **Total** | **≈ $0.75** (≤ $0.85) | **≈ $1.15** (≤ $1.30) | both runs ≈ $2, under the $3 cap each |

**The hard stop.** 1.0M rows written per run, all namespaces of the run's Workers (Auth, Shard, System, the load
generator, the probe), by Cloudflare's own counters (GraphQL `durableObjectsPeriodicGroups`), as in B1.

- **Checked before seeding**: the projection of the whole run.
- **Every 10k users during seeding.**
- **After every step, and before every ramp step.**
- The check is rows so far + rows ahead > 1.0M − 30k (the margin), or ≈ $ so far + ahead > $3.
- **Rows so far = max(Cloudflare's counters, the rows the run knows it wrote).** The counters lag by minutes. In
  run 1 they read 0 during the whole seed, so the stop held there on the projection of the rows ahead alone. The
  known rows now count every batch as it is imported: imported users × the measured rows per seeded user (12 at
  N = 1, 16 at N = 8, 28 for an `elsewhere` user; locally the probe's exact count replaces the estimate at the
  seed's end), plus each finished step's estimate and its agents. The rows per user for projections never go below
  the measured value: run 1's N = 8 reading during the run said 2.02, taken while one shard's seed minute alone had
  reached the counters. Each check records which side it used (`budget[].basis`: `known` or `counters`).
- **The calibration is outside the projection:** it writes no row (its SQL burn is a recursive CTE over no table)
  and is bounded (2 × 8 shards × 20 calls × 100 units ≈ 40 CPU-s, 320 calls, ≤ 32M rows read ≈ $0.03), so it adds
  nothing to the rows side; its cost is in the re-run's ≈ $1.15 below.
- A projection over the line stops the run: `BudgetStop`, then analytics and teardown. The N = 8 efficiency step
  is skipped instead, since it is optional.

## Step order

Per run, `run --n 1`, then `run --n 8` once N = 1's evidence is in:

1. Refuse to start if any `ember-bench-*` Worker, DO namespace, queue, R2 bucket, D1 database or KV namespace exists
   on the account. List and record the inventory.
2. Upload the load generator `ember-bench-auth-r8n<N>-loadgen` (its token a secret), enable `workers.dev`.
3. `deploy()` the app as `ember-bench-auth-r8n<N>` (environment `r8n<N>`, `registry: false`), with the adapter's
   options.
4. Read the DO namespaces' ids (the counters' filter).
5. **First contact from `enam`:** 5 consecutive 200s of `/api/auth/ok` relayed by an agent. Then a DO-path
   `/get-session` of an unknown token, also relayed, so the Auth object is created from `enam` even if `/ok` never
   reaches it (at N = 1 the shard has no location hint). Then 15 s.
6. **Smoke:**
   - a sign-up;
   - 4 sign-ins from one address: the 4th must be 429, so the limiter is on;
   - `/token` with and without its grant;
   - a `sensitive` mutation;
   - every shard's status. Each shard's object id is recorded.
   - Then the 16 app shards' first contact (not timed).
7. **N = 1 only:** #413's probe, deployed, asked, deleted.
8. **Calibration** (D-107): 65 s idle, every shard's calibration workload and colo, 65 s idle.
9. **Budget check** (projection of the whole run).
10. **Seed** 40k users in batches of 2,000, with a budget check every 10k (on the rows imported so far, see "Budget
    and cost"). At N = 8, then the 40 `elsewhere` users. Read the settled rows per seeded user from the counters.
11. Seed digest and the sample check (≥ 1 user per shard).
12. Idle minute.
13. Fixed steps `gs`, `r`, `si`, `su`, `lk`, then the mint and `se`, then the prime and `gsW`, the prime and `rW`. A
    budget check after each.
14. Timing pairs: the agent, then the orchestrator.
15. Ramp. N = 1: u = 0.1 … 0.8 until saturation. N = 8: warm, verdict, then efficiency if it fits.
16. **Calibration** again, as in 8.
17. Wait 3 min, read the analytics (per object, per period; invocations per minute, colo, `status` and `type`;
    totals).
18. Record the keyed placements while the place key is still there (see "Teardown").
19. Teardown and its verification.

`resume` continues from the state file (`packages/cli/.tmp`, outside the repo) at the first step not done:

- a seed resumes at its last finished batch, since the import skips existing ids;
- a step already measured is kept.

`analytics` and `destroy` can run alone.

## Abort rules

Any of these stops the run. The script then reads the analytics, tears down and verifies the teardown, whatever
stopped it: the body of a run is wrapped in one `runWithTeardown`, so a return, an exception, the hard stop, and
SIGINT, SIGTERM or SIGHUP all reach the same `finish` (see [Teardown and its verification](#teardown-and-its-verification)).

The one exception is the start check: when `ember-bench-*` resources already exist, `run` refuses before it creates
anything and exits 1 **without** tearing down, since those resources are not this run's (an earlier run's leftovers
are removed with an explicit `destroy --n <N>`).

| Rule | Where |
|---|---|
| Rows written so far + ahead > 1.0M − 30k, or $ > 3 (the hard stop). Rows so far = max(Cloudflare's counters, the rows the run knows it wrote, every seed batch included) | before seeding, every 10k users, after every step, before every ramp step |
| Smoke fails: the 4th sign-in is not 429, a grant is missing, the `sensitive` call fails, a shard misses its status | smoke |
| A seed batch fails or imports fewer users than asked | seeding |
| A sampled seeded user fails any check (its new session not on its home, a missing grant, `lookupSession` not found on its shard) | sample |
| An agent not armed, never reporting, or failed (a `restarted` agent is a failed one) | every step |
| > 1 % of a step's ticks lagged by the agents themselves | every step |
| A timing sample answered anything but 401: the pairs are invalid (`timing.invalid`), and the run fails on it **after the ramp and `cal-ramp` are recorded** (since attempt 3, which lost its ramp to one 503 in 6,000) | timing, applied at the run's end |
| Any `ember-bench-*` resource exists before a run (refused, nothing torn down) | start |
| SIGINT, SIGTERM or SIGHUP to the orchestrator | everywhere (exit 130, 143 or 129 after the teardown) |
| An exception anywhere (the harness stops rather than measure around a fault) | everywhere |

**What an aborted step keeps** (after the re-run's attempt 1, whose `rW` numbers were lost):

- runStep collects and summarizes every op before checking the rules, then stores `abortedSteps[<label>]`
  (`reasons`, every op's summary with `agentsDetail`) and flushes before it throws;
- the reasons name the agents: each failed one with its shard and colo, and for the lag rule the agents that
  lagged (`laggards`). The rules and their thresholds are unchanged.

**Not abort rules.**

- A fixed step's errors are recorded, not stopped on: B1 saw none.
- A ramp step over 1 % errors ends the ramp; that is the saturation rule.

**After an abort:**

- the evidence keeps what was measured and the reason (`failure` or `budgetStop`);
- re-seeding is ≈ 0.48M (N = 1) or ≈ 0.64M (N = 8) rows, so a re-run after a fix is a new run under its own hard stop, never a continuation of an
  aborted one's budget;
- `resume` is for an orchestrator crash with the deployment intact.

## Resources, DNS and D-66

**No Custom Domain, no DNS record.** `workers.dev` suffices, as B1 used. The plan touches nothing on the
`freecorps.com.br` zone.

The one thing a Custom Domain would add is the Cache API tier for the Worker refresh path. It is noted under Q12 as
a caveat on the feed reads (an upper bound), not something R8 needs.

D-66's rules are binding for any bench run that attaches one. They are quoted here in full, and **not exercised by
this plan**:

> - "Confirm the exact `ember-bench-<run>.freecorps.com.br` hostname is free before attaching."
> - "Never touch, modify, or delete any pre-existing DNS record or Custom Domain on the zone."
> - "Detach/remove the Custom Domain and its DNS record in teardown (including on error/abort) and verify by
>   listing the zone's DNS records before and after."
> - DNS goes through `cf`.
> - Only `ember-bench-*` resources on the FreeCorps account, torn down and verified.

The last rule applies to R8. Every resource is named `ember-bench-*` on the FreeCorps account:

- the account is picked by name, and the script refuses if it is ambiguous;
- `assertBench` refuses any Worker name that is not `ember-bench-*` before an upload or a delete.

**Resources per run:**

| Resource | Name |
|---|---|
| Worker (the app) | `ember-bench-auth-r8n<N>`, with its DO namespaces `Auth`, `Shard`, `System` |
| Worker (load generator) | `ember-bench-auth-r8n<N>-loadgen`, DO namespace `Agent` |
| Worker (#413's probe, N = 1 only) | `ember-bench-auth-r8n1-alarm`, DO namespace `AlarmProbe`, deleted right after its probe |
| Analytics Engine dataset | `ember_bench_metrics`: the shared bench dataset R7 and B1 write to. Not created by R8, no delete API, rows expire in 3 months |

**Not created:** no queue, R2 bucket, D1 database (`registry: false`), KV namespace or DNS record. The sample app has
no files, no component and no action queue. The deploy creates only the Worker and its DO namespaces; the
inventory before and after proves it.

## Teardown and its verification

At the end of every run, and on every abort, one function (`finish` in `scripts/auth-r8.ts`) runs, once, whatever
ended the run: the body returning, an exception, the hard stop (`BudgetStop`), or SIGINT/SIGTERM/SIGHUP. It never throws. While a run is open the teardown owns
these signals: any other module's listener is held back, since Miniflare's exit hook, for one, exits synchronously on
SIGTERM, before an async teardown could start (the teardown test's SIGTERM case found it):

1. Wait for the armed agents to finish.
2. Read the analytics (3 min after the last step, so the last periods are in), **in its own try**: a failure there
   is recorded (`analyticsFailure`) and the teardown runs anyway.
3. Record the keyed placements (D-107), **in its own try**: the post-mortem of run 1 could not recompute them,
   since the place key was gone. With K_place still in memory, `placements` in the evidence holds, as counts per
   shard and one SHA-256 (never the key, an email or an address):
   - each seeded user's home and A18's pad target for its sign-in;
   - the limiter's shard (`place("rl:" + ip + "|" + path)`) of every client address the sign-in and sign-up agents
     used, per step (`ipRanges` in each step's evidence);
   - the fixed keys: the smoke user and address, the sample check's addresses, the timing pairs' addresses.
4. List the account: Workers, DO namespaces, queues, R2 buckets, D1 databases, KV namespaces. Record the totals and
   every `ember-bench-*` name.
5. `ember destroy` (the CLI's `destroy()`, `yes: true`) for the environment. Then `DELETE` each of the three Worker
   names by name (`?force=true`), which reports "already gone" for the ones destroy removed. Each in its own try.
6. List the account again. "Teardown verified" only if no `ember-bench-*` name remains in any of them; a failed
   listing counts as not verified.
7. Only when verified: delete the local project directory, and the place-key file (mode 0600, in the gitignored
   `packages/cli/.tmp`, outside the evidence) if the placements are in the evidence. Both conditions are needed: an
   unverified teardown keeps both (a later `destroy --n <N>` may need the project; the key stays with it), and a
   verified one without placements keeps the key until `placements --n <N>` records them and deletes it.

**Loud on failure, and nothing lost.** The run's own outcome is recorded first, whatever the teardown does: the
evidence's `outcome` (`ok`, `failure`, `budgetStop`, `analyticsFailure` or `signal`, with its message and its own exit
code). Anything left is then printed as `TEARDOWN INCOMPLETE: <names>` on stderr, next to that outcome ("the run's own
outcome: failure (…), exit 1 without the leftover"), and written in the evidence (`teardown.left`). The exit code
follows the precedence under "Reproduce": a leftover takes it (3), because resources left on the account are what an
operator must act on first, but the outcome stays in the log and the evidence.

**Tested locally** (`teardown-test`, in the dry run's write-up): the same `finish`, with this machine's Miniflares as
the account (a Miniflare is a live resource while its URL answers), run in a child process per injected fault: a
failure mid-seed, the hard stop, an analytics failure, a SIGTERM mid-seed, and a failure whose teardown leaves one
Miniflare. Each must exit with its code, record its own outcome, report exactly what was left (nothing, or the
leftover), and leave no Miniflare answering once it exited.

The manager also lists the account once more, independently, a few minutes later, as B1 did.

## Evidence

Counts and SHA-256 digests only: no user data, no secret.

**Redacted** from every file and log: the account id, the `workers.dev` subdomain, the tokens, the seed key, the
password, K_place, JWTs, emails, client addresses, local paths. (The client-address pattern matched no
`198.18.0.0/15` address before the re-run's attempt 1: a five-octet typo that the tail's self-test found. A search
of every committed R8 file found no such address. Fixed.)

**Not recorded:** synthetic emails, ids and tokens. They are derived from a seed key that stays in a file outside the
repo (`R8_SECRETS`, mode 0600).

| File | Content |
|---|---|
| `evidence/auth-r8-n1.json`, `evidence/auth-r8-n8.json` | One run each: plan and mechanism, build digest, deploy log, smoke, #413's answer (N = 1), seeding (per batch: users per shard, wall time), rows per seeded user (counters), seed digest (SHA-256 of `i:home:dir`, count per home), sample checks (statuses and booleans), every step (rates, ok/failed/skipped/lagged/late, p50/p95/p99, ok per minute and per shard, grants, renewals, agents' colos), timing (medians, U, z, p, raw samples in ms and their digest), ramp rows, ramp plan (T1, u_v), budget checks, analytics (per Auth shard per period: CPU, active time, rows; invocations per minute and colo; totals), teardown inventories. **New for the re-run (D-107):** per step and ramp row, per shard: offered, ok, skipped, failed, late, p50/p95/p99 (`byShard`, `*ByShard`), and the sign-in and sign-up agents' address ranges (`ipRanges`); `calibration` (per label: per shard units, wall ms per call, colo); `placements` (counts per shard and a SHA-256); invocations by `status` and `type`; `budget[].basis` |
| `evidence/auth-r8-n8-<label>.json` (`run --label`) | **New after the re-run's attempt 1** (additive; run 1's and attempt 1's files lack them): `exceptions` (the tail's counts per scrubbed message, `byWindow`, `problems`), `exceptionsSelfTest` (local), `exceptionsFailure`; `abortedSteps` (an aborted step's reasons and summaries); `appShardsFirstContact`; per step and op `agentsDetail` (per agent: shard, colo, counts, lagged, `maxLagMs`, `firstLagAt`/`lastLagAt`, `alarmLateMs`, `loopLateMs`, or `failedAgent`/`restarted`, or `reported: false`), `lagByShard`, `errorsByMinute`, `failedByTarget` (`se`: per app shard); analytics `workerInvocations` (Worker invocations per minute and status) and `otherInvocations` (the non-Auth Durable Object namespaces, the load generator's agents included) |
| `evidence/auth-r8-n1-log.txt`, `evidence/auth-r8-n8-log.txt` | The logs, redacted |
| `evidence/auth-r8-n8-run2-attempt1.json`, `-attempt1-log.txt` | The re-run's attempt 1 (aborted at `rW`, torn down). It was written by the harness before `--label`, as `auth-r8-n8.json` over run 1's, and renamed by hand, with run 1's restored. Its log appended to run 1's: the 76 duplicated lines of run 1 were removed. It has no `steps.rW` ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Re-run, attempt 1") |
| `evidence/auth-r8-n8-run2-attempt2.json`, `-attempt2-log.txt` | The re-run's attempt 2 (`--label run2`, failed at the ramp, torn down), renamed by hand from `auth-r8-n8-run2*` so the re-run's attempts share a prefix; nothing inside names the file. Every fixed step, the calibration, the timing and the exceptions are complete; there is no ramp (`rampPlan` empty) and no verdict ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Re-run, attempt 2"). Runs after it also record `n1Reference` (the N = 1 file, its SHA-256, T1 and the verdict step) |
| `evidence/auth-r8-n8-run2-attempt3.json`, `-attempt3-log.txt` | The re-run's attempt 3 (`--label run2-attempt3`, as written by the harness; failed at the timing pairs, torn down). Every fixed step, the calibration (`cal-smoke`), the timing (with its one 503) and the exceptions; `n1Reference` names `auth-r8-n1.json`; no ramp and no verdict ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Re-run, attempt 3") |
| `evidence/auth-r8-n8-run2-attempt4.json`, `-attempt4-log.txt`, `auth-r8-analysis-run2-attempt4.json` | The re-run's attempt 4: complete (outcome `ok`), the verdict "does not scale (4.48×)" ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Re-run, attempt 4", and D-109) |
| `evidence/auth-r8-n1-cal.json`, `-cal-log.txt` | The calibrated N = 1 diagnostic's attempt 1 (`--label cal`, D-109; failed before the steps, torn down) |
| `evidence/auth-r8-n1-cal2.json`, `-cal2-log.txt`, `auth-r8-analysis-run2-attempt4-n1-cal2.json` | The calibrated N = 1 diagnostic's attempt 2 (`--label cal2`): complete; the same CPU per operation as run 1's N = 1, a 31 % lower ceiling (277.7 ok/s); the analysis against attempt 4's N = 8 with `--n1-label cal2` ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Calibrated N = 1 diagnostic (D-109), attempt 2") |
| `evidence/auth-r8-n1-draw3.json`, `-draw3-log.txt`, `auth-r8-analysis-run2-attempt4-n1-unlabelled-cal2-draw3.json` | D-110's third N = 1 draw (`--label draw3`): complete, T 358.7 ok/s, the median of the three and so T1 (2,152.2 ok/s to sustain at N = 8, u_v = 2.10); the analysis of the three draws against attempt 4 ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-110's third N = 1 draw") |
| `evidence/auth-r8-n8-d110.json`, `-d110-log.txt` | D-110's N = 8 run, attempt 1 (`--label d110`): every fixed step served, then failed at the timing pairs because the timing agent's single alarm passed Cloudflare's 15-minute limit (a harness defect, now chunked); no ramp, no verdict ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-110's N = 8 run, attempt 1") |
| `evidence/auth-r8-dry-n8-chunks.json`, `-chunks-log.txt` | The chunked timing agent's local `dry --n 8` (1 s chunks): 4 chunks, 120 samples, all 401, teardown verified; kept apart from `auth-r8-dry-n8.json`, which `auth-shards-r8-dry.md` cites |
| `evidence/auth-r8-dry-n8-timing-attr.json`, `auth-r8-dry-n8-timing-attr-log.txt`, `auth-r8-dry-analysis-timing-attr.json`; `evidence/auth-r8-dry-n8-timing-only.json`, `auth-r8-dry-n8-timing-only-log.txt`, `auth-r8-dry-analysis-timing-only.json` | D-113's harness on Miniflare: `dry --n 8 --label timing-attr` (the whole run) and `dry --n 8 --timing-only --label timing-only` (the timing-only mode's twin). Balanced timing users (5 per directory shard per class), every sample attributed and 401, the stratified tables beside the unstratified ones, `timingStatsSelfTest`, teardown verified; the analyses recompute the stratified tables from the samples (`stratifiedMatchesHarness`). New, additive fields in `timing`: `design`, `usersPerShard`, `users`, `agentSeed`, `decides`, `stratified`, `balance`, `attribution`; and `costEstimate` (timing only) |
| `evidence/auth-r8-n8-d110-attempt2.json`, `-d110-attempt2-log.txt`, `auth-r8-analysis-d110-attempt2-n1-unlabelled-cal2-draw3.json` | D-110's N = 8 run, attempt 2 (`--label d110-attempt2`): complete; T8 2,058.7 ok/s at u = 2.10 (89.4 % served, 0 errors) against T1 358.7: 5.74×, **does not scale** under D-104 with D-110's T1 ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-110's N = 8 run, attempt 2") |
| `evidence/auth-r8-n8-d111-draw2.json`, `-d111-draw2-log.txt`, `auth-r8-analysis-d111-draw2-n1-unlabelled-cal2-draw3.json` | D-111's draw 2 (`--label d111-draw2`): complete; 2,173.4 ok/s at u = 2.10 (6.06× T1) but 94.4 % served, so **does not scale** under D-104's rule; shards 2 and 4 at 1.62–1.63× N = 1's CPU per op; timing pairs distinguishable at both vantages, open ([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-111's draw 2") |
| `evidence/auth-r8-n8-d113-timing.json`, `-d113-timing-log.txt`, `auth-r8-analysis-d113-timing.json`, `auth-r8-power-d113-timing.json` | D-113's timing-only run (`timing --n 8 --label d113-timing`): classes balanced per directory shard (5 users each), every sample attributed and 401; no c4a-11 difference detected at either vantage, stratified or not (every p ≥ 0.10); 95 % intervals of the existence pairs end at +1.3 to +3.8 ms, detectable at 80 % from 4–4.5 ms (agent) and 7.5 ms (orchestrator), so draw 2's +6 to +18 ms is excluded; placement the likely cause (`scripts/auth-r8-timing-power.ts`; [`auth-shards-r8-results.md`](auth-shards-r8-results.md), "D-113's timing-only run") |
| `evidence/auth-r8-n1-attempt1.json`, `-attempt1-log.txt` | The first N = 1 attempt, ended on an expired OAuth token, torn down |
| `evidence/auth-r8-analysis.json` | The analysis: per-op CPU at both N, ramps, the verdict, Q12, the timing pairs. New, additive (D-107): `calibration` (CPU per unit per shard, max / median, `slowShards`), `colos`, `invocationStatus` (per fixed step and in all; `errors` there are Cloudflare's non-`success` invocations, see "Per shard": `failure`, `failureErrors` and the load generator's `failed` say which are failures), `matchedRate`, `verdict.perOpScalingBasis`, `verdict.shards`, `verdict.saturatedShards`, `verdict.kneeCpuSPerS`. Run 1's evidence lacks their inputs: they read null (or `unknown` statuses) there |
| `evidence/auth-r8-dry-decouple.json`, `-dry-decouple-log.txt` | The local decoupling test (D-107): per shard, both steps, its rules, and the calibration before and with the knob |
| `evidence/auth-r8-dry-*.json`, `-dry-log.txt`, `-dry-analysis.json` | The dry run (this PR) |
| `evidence/auth-r8-seedrows.json`, `-seedrows-log.txt` | D-103's prerequisite (this PR) |
| `evidence/auth-r8-dry-teardown.json`, `-dry-teardown-log.txt` | The teardown test: per fault, the exit, the teardown, what answered after (this PR) |

## Reproduce

```sh
# Local, no Cloudflare: under the heavy lock (one run per acquisition).
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts seedrows
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts dry   # or dry --n 1
# --label <x> writes auth-r8-dry-n<N>-<x>.json and its log instead of the committed dry evidence (D-113); --timing-only
# is the timing phase's local twin:
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts dry --n 8 --timing-only --label timing-only
bun test docs/spikes/remote/auth-r8/stats.test.ts   # the stratified timing test on synthetic samples
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts teardown-test
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts decouple
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --dry
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --dry --label timing-only   # a labelled dry run → auth-r8-dry-analysis-timing-only.json

# Remote (the manager): a Cloudflare token for the FreeCorps account; R8_SECRETS a file outside the repo.
export R8_SECRETS=~/.config/ember-bench/r8-secrets.json
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts build --n 8   # dry-run deploy, no write
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts run --n 1
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts run --n 8 --label run2-attempt4   # the re-run: N = 8 only
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label run2-attempt4   # N = 8 from auth-r8-n8-run2-attempt4.json → auth-r8-analysis-run2-attempt4.json
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label run2-attempt4 --n1-label cal2   # N = 1 from auth-r8-n1-cal2.json → …-run2-attempt4-n1-cal2.json
# An N > 1 run's ramp is sized from N = 1's evidence: auth-r8-n1.json (run 1's), whatever its --label;
# --n1-label <x> takes auth-r8-n1-<x>.json instead. `run` checks it before anything is created and records it (n1Reference).
# D-110: --n1-label unlabelled,cal2,draw3 (an odd number of distinct labels; `unlabelled` is auth-r8-n1.json): T1 is the
# median of their T1s, every one must have saturated, and n1Reference records each file, its SHA-256 and T1. The
# analyzer takes the same list: bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label <x> --n1-label unlabelled,cal2,draw3
# D-111: T8 is the median of three N = 8 draws, each analysed as above; then:
# bun docs/spikes/remote/scripts/auth-r8-t8.ts --labels d110-attempt2,d111-draw2,d111-draw3 --n1-label unlabelled,cal2,draw3
# D-113: the timing pairs alone (balanced per directory shard, attributed per sample, tested within shards), ≈ $0.15:
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts timing --n 8 --label <x>
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label <x>   # its timing pairs (no verdict: timingOnly)
# after a crash: resume --n <N>; analytics --n <N>; placements --n <N> (no Cloudflare call); destroy --n <N>
# (with the run's --label; a timing run's resume adds --timing-only). A run whose evidence or log exists refuses to
# start: a new attempt needs a new label.
```

**Exit codes**, one per run, by precedence (the highest that applies). The evidence keeps the run's own outcome
(`outcome`) and the teardown (`teardown`) separately, so a 3 never hides why the run ended:

| Precedence | Code | Meaning |
|---|---|---|
| 1 | 3 | The teardown left something (or could not list the account): act on it first. The run's own outcome is printed next to it |
| 2 | 130 / 143 / 129 | SIGINT / SIGTERM / SIGHUP, after the teardown, whether it ended the run or arrived during the teardown |
| 3 | 2 | The hard stop (`BudgetStop`) |
| 4 | 1 | A failure: the run's (an abort rule, an exception) or the analytics read's |
| 5 | 0 | A clean run, teardown verified |

**Signals.** The first signal never starts a second teardown or interrupts the one running:

- during the run, it starts the teardown, and the run's outcome is that signal;
- during the teardown, it is recorded (`signal.during: "teardown"`), the teardown runs to its end and is verified,
  and the exit takes the signal's code (or 3); the run's own outcome stays recorded.

A **second signal of the same kind** forces the exit at once and logs `teardown interrupted: verify the account by
hand` (`forcedExit` in the evidence, beside the run's own `outcome`: a failed run's forced exit records both). It exits **3**, not the signal's code: the teardown did not reach its
verification, so the account's state is unknown, and 3 is the code that says "act on the account first". A signal's
own code would tell a wrapper the teardown had completed. After a forced exit run `destroy --n <N>`, which inventories
the account before and after.

`run` refusing to start (existing `ember-bench-*` resources) exits 1 before creating anything; nothing is torn down.
A usage error exits 64.

The remote runs hold the heavy lock only while building (the deploy's bundle). The load runs on Cloudflare.
The script's own `withHeavyLock` (used when `R8_HEAVY_HELD` is unset) applies `heavy.sh`'s rule exactly: a lock is
stale only when its `pid` file names a dead process. A lock directory without a pid is held (its owner may be between
the `mkdir` and the pid write), never removed: a lock is removed only by the process that created it.

## Files

- [`scripts/auth-r8.ts`](scripts/auth-r8.ts): the orchestrator.
- [`scripts/auth-r8-analyze.ts`](scripts/auth-r8-analyze.ts): the analysis.
- [`auth-r8/`](auth-r8/): the adapter, the shim, the derivation, the load generator, the statistics, the
  calibration workload (`calibration.ts`), the exceptions' capture (`tail.ts`).
- [`auth-shards-r8-results.md`](auth-shards-r8-results.md): run 1's results and diagnosis, and the re-run's attempts.
- [`auth-shards-r8-dry.md`](auth-shards-r8-dry.md): the local dry run.
- `evidence/auth-r8-*`: as above.
