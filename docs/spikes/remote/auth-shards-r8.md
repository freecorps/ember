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
7. [The N > 1 adapter and the switch to `ember.shards`](#the-n--1-adapter-and-the-switch-to-embershards)
8. [Seeding](#seeding)
9. [Rows per seeded user (D-103)](#rows-per-seeded-user-d-103)
10. [Budget and cost](#budget-and-cost)
11. [Step order](#step-order)
12. [Abort rules](#abort-rules)
13. [Resources, DNS and D-66](#resources-dns-and-d-66)
14. [Teardown and its verification](#teardown-and-its-verification)
15. [Evidence](#evidence)
16. [Reproduce](#reproduce)
17. [Files](#files)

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
  pad and a remote `consume`, is the likeliest to flag.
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
- `elsewhere` (N = 8 only): 40 users seeded on D + 1 mod 8, so the email's shard answers through the redirect (the
  `x` prefix of `derive.ts`);
- `unknown`: an email nobody registered.

**Pairs:**

| N | Pairs |
|---|---|
| 8 | elsewhere − unknown (A18's pair); elsewhere − here |
| 1 | here − unknown (N = 1's own gap, the yardstick) |

- 1,000 samples per class.
- **Users are reused within a class:** 1,000 samples over 40 `elsewhere` users is ≈ 25 wrong-password sign-ins per
  user (`here` draws from the same 40 indexes). That times the same path every time: Better Auth has no per-account
  lockout (only the two-factor plugin counts failures, and the app does not enable it), and its limiter keys by
  client address, which is new per sample. The local c4a-11 measurement reused its 40 users per class the same way.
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
| [`auth-r8/stats.ts`](auth-r8/stats.ts) | Mann-Whitney U, the latency histogram | `local-bench/auth-shards-timing.ts` |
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
- **A tick the agent itself sends over 50 ms late is `lagged`.** A step with > 1 % lagged ticks is invalid, because
  it measured the load generator.
- **Requests in flight 2 s after the end are aborted** and counted `late`.

The agents are Durable Objects with the location hint `enam`. They drive the target over its public URL, so every
request goes through the Worker. At N = 8 each request's user lands on its real home shard: the Worker routes it,
and the agents only count where it went. New in R8:

- `okByShard`;
- the `gsW`/`rW`/`prime` kinds (grants kept in each agent's storage);
- the `timing` kind;
- `relay` (the first contact from the agents' location).

## The N > 1 adapter and the switch to `ember.shards`

D-101 ships `ember.shards` last (c6d). Until then nothing public enables N Auth shards: only the internal
`testShards` flag (`packages/auth/src/shards/flag.ts`) does. R8 targets c6d's public mechanism, so the one place
that enables N > 1 is isolated in [`auth-r8/adapter.ts`](auth-r8/adapter.ts), behind `MECHANISM`.

**Today (`MECHANISM = "testShards"`):**

- `configureBuild` puts `{ shards, placeKey, locationHint }` in the build's define.
- The shim's `emberAuthLazy` passes `withTestShards(settings, …)` to the real one.
- The orchestrator draws K_place (32 random bytes) and keeps it in this process and the agents.
- `auth.config.ts` carries no shard option.
- This is how `docs/spikes/local-bench/auth-shards-worker.ts` turns N > 1 on.

**After c6d (`MECHANISM = "ember.shards"`):**

- `authConfigEmber` writes `shards: 8, locationHint: "enam"` into the sample config's `ember: { … }`.
- `deployExtras` passes `placeKeyOut` to `deploy()`: the CLI draws K_place, uploads it as `EMBER_AUTH_PLACE_KEY`
  and writes it to the file.
- `placeKeyAfterDeploy` reads it back for the agents.
- The shim passes the settings through untouched. `benchLayout` reads K_place from `env.EMBER_AUTH_PLACE_KEY` for
  the bench routes.

**The switch, exactly.** A follow-up PR after c6d merges:

1. In `adapter.ts`, set `MECHANISM = "ember.shards"`.
2. Check that c6d's `deploy()` option is named `placeKeyOut`, and the CLI flag `--place-key-out`. If not, rename
   them in `deployExtras` (one line).
3. Check that c6d's option names in `auth.config.ts` are `ember.shards` and `ember.locationHint`, as
   `docs/design/auth-sharding.md` §2 and Q7 say. If not, rename them in `authConfigEmber`.
4. Delete the `withTestShards` import and the testShards branches in `adapter.ts`. Then `flag.ts` is no longer
   imported by any bench.
5. Re-run the dry run: `bun … auth-r8.ts dry`. It must pass unchanged, and `auth-shards-r8-dry.md` gets the new
   build's digest.
6. The remote run then deploys exactly what an operator deploys. N = 1 does not change (no option is written).

Nothing outside `adapter.ts` reads `MECHANISM`. The shim's bench routes, the probe and the seed route do not change
at the switch.

**If c6d is not merged when the manager runs R8,** the run as built measures the same code paths. `withTestShards`
sets the same `ShardLayout` that `ember.shards` will. Only the delivery of K_place differs: a define instead of a
secret. The evidence records `mechanism`.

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
        + A                                         the load generator's agents (≈ 8 rows per agent per step)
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
- When the counters lag, the rows the run knows it wrote serve as a floor.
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
8. **Budget check** (projection of the whole run).
9. **Seed** 40k users in batches of 2,000, with a budget check every 10k. At N = 8, then the 40 `elsewhere` users.
   Read the settled rows per seeded user from the counters.
10. Seed digest and the sample check (≥ 1 user per shard).
11. Idle minute.
12. Fixed steps `gs`, `r`, `si`, `su`, `lk`, then the mint and `se`, then the prime and `gsW`, the prime and `rW`. A
    budget check after each.
13. Timing pairs: the agent, then the orchestrator.
14. Ramp. N = 1: u = 0.1 … 0.8 until saturation. N = 8: warm, verdict, then efficiency if it fits.
15. Wait 3 min, read the analytics (per object, per period; invocations per minute; totals).
16. Teardown and its verification.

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
| Rows written so far + ahead > 1.0M − 30k, or $ > 3 (the hard stop) | before seeding, every 10k users, after every step, before every ramp step |
| Smoke fails: the 4th sign-in is not 429, a grant is missing, the `sensitive` call fails, a shard misses its status | smoke |
| A seed batch fails or imports fewer users than asked | seeding |
| A sampled seeded user fails any check (its new session not on its home, a missing grant, `lookupSession` not found on its shard) | sample |
| An agent not armed, never reporting, or failed | every step |
| > 1 % of a step's ticks lagged by the agents themselves | every step |
| A timing sample answered anything but 401 | timing |
| Any `ember-bench-*` resource exists before a run (refused, nothing torn down) | start |
| SIGINT, SIGTERM or SIGHUP to the orchestrator | everywhere (exit 130, 143 or 129 after the teardown) |
| An exception anywhere (the harness stops rather than measure around a fault) | everywhere |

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
3. List the account: Workers, DO namespaces, queues, R2 buckets, D1 databases, KV namespaces. Record the totals and
   every `ember-bench-*` name.
4. `ember destroy` (the CLI's `destroy()`, `yes: true`) for the environment. Then `DELETE` each of the three Worker
   names by name (`?force=true`), which reports "already gone" for the ones destroy removed. Each in its own try.
5. List the account again. "Teardown verified" only if no `ember-bench-*` name remains in any of them; a failed
   listing counts as not verified.
6. Only when verified: delete the local project directory and the place-key file (kept otherwise, for `destroy`).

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
password, K_place, JWTs, emails, client addresses, local paths.

**Not recorded:** synthetic emails, ids and tokens. They are derived from a seed key that stays in a file outside the
repo (`R8_SECRETS`, mode 0600).

| File | Content |
|---|---|
| `evidence/auth-r8-n1.json`, `evidence/auth-r8-n8.json` | One run each: plan and mechanism, build digest, deploy log, smoke, #413's answer (N = 1), seeding (per batch: users per shard, wall time), rows per seeded user (counters), seed digest (SHA-256 of `i:home:dir`, count per home), sample checks (statuses and booleans), every step (rates, ok/failed/skipped/lagged/late, p50/p95/p99, ok per minute and per shard, grants, renewals, agents' colos), timing (medians, U, z, p, raw samples in ms and their digest), ramp rows, ramp plan (T1, u_v), budget checks, analytics (per Auth shard per period: CPU, active time, rows; invocations per minute and colo; totals), teardown inventories |
| `evidence/auth-r8-n1-log.txt`, `evidence/auth-r8-n8-log.txt` | The logs, redacted |
| `evidence/auth-r8-analysis.json` | The analysis: per-op CPU at both N, ramps, the verdict, Q12, the timing pairs |
| `evidence/auth-r8-dry-*.json`, `-dry-log.txt`, `-dry-analysis.json` | The dry run (this PR) |
| `evidence/auth-r8-seedrows.json`, `-seedrows-log.txt` | D-103's prerequisite (this PR) |
| `evidence/auth-r8-dry-teardown.json`, `-dry-teardown-log.txt` | The teardown test: per fault, the exit, the teardown, what answered after (this PR) |

## Reproduce

```sh
# Local, no Cloudflare: under the heavy lock (one run per acquisition).
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts seedrows
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts dry   # or dry --n 1
/tmp/claude-501/heavy.sh env R8_HEAVY_HELD=1 bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts teardown-test
bun docs/spikes/remote/scripts/auth-r8-analyze.ts --dry

# Remote (the manager): a Cloudflare token for the FreeCorps account; R8_SECRETS a file outside the repo.
export R8_SECRETS=~/.config/ember-bench/r8-secrets.json
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts build --n 8   # dry-run deploy, no write
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts run --n 1
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts run --n 8
bun docs/spikes/remote/scripts/auth-r8-analyze.ts
# after a crash: resume --n <N>; analytics --n <N>; destroy --n <N>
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
- [`auth-r8/`](auth-r8/): the adapter, the shim, the derivation, the load generator, the statistics.
- [`auth-shards-r8-dry.md`](auth-shards-r8-dry.md): the local dry run.
- `evidence/auth-r8-*`: as above.
