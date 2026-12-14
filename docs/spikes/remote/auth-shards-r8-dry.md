# R8's local dry run (issue #250)

The dry run of [`auth-shards-r8.md`](auth-shards-r8.md)'s harness, on Miniflare, on 2026-12-13. Nothing was deployed
and no Cloudflare API was called.

`scripts/auth-r8.ts dry` ran the whole harness at a tiny scale: N = 1, then N = 8, 500 seeded users each. It ran every
step of the remote run except:

- the deploy, and the teardown's Cloudflare side (the same `finish` runs, with the Miniflares as the account: below);
- Cloudflare's counters, which the dry run replaces with a probe in the app (below);
- DNS, which the plan does not use.

**Re-run on `ember.shards` (2026-12-14, after c6d, #420).** The adapter was switched to the public option
(`auth-shards-r8.md`, "The N > 1 adapter"), and the dry run was run again, one run under the heavy lock. It gave the
same outcome:

- every step at both N served everything offered: 0 failed, skipped, lagged or late;
- 12 rows per seeded user at N = 1 and 16 at N = 8, as D-104 measured;
- at N = 8, 56–67 users per shard, and the smoke reached all 8 shards;
- the verdict was "incomplete" with T1 = 22.2 unsaturated, as it must be locally;
- the teardown was verified at both N.

**Re-run with D-107's harness (2026-12-14).** The harness changed before the N = 8 re-run: agents partitioned by
home shard, per-shard calibration, placements in the evidence, the known-rows budget check (`auth-shards-r8.md`,
"The harness" and "Budget and cost"). The dry run was run again, one run under the heavy lock, after the PR's first
review round (per-call isolation of the calibration's burn calls, draw failures with no shard), and exited 0:

- N = 1 (build `cde7a77e…7bdf`) and N = 8 (build `bff298e5…7daa`) both ran to the end. Every fixed step served all
  it was offered: 186 ok of 186 at N = 1, 215 of 215 at N = 8. None failed, skipped, lagged or ran late.
- **The ramp.** At N = 1 it served 5.8, 11.2 and 22.2 ops/s, all offered. At N = 8 it served 51.5 and 145.2 ops/s
  fully. The last row (u = 0.171) served 99.65 %: 4 skips (shards 0, 3, 4), when the laptop's p99 reached
  ≈ 590 ms. That is laptop noise, not part of the verdict: the verdict step is u = 0.129, served 100 % on every
  shard. As before, the verdict is "incomplete", with T1 = 22.2 unsaturated.
- **The calibration** (`cal-smoke`, `cal-ramp`) ran at both N. At N = 8 it read 0.84–0.95 ms per unit locally, with
  max/median at most 1.11. No shard was named, and no burn call failed.
- **The budget's seed check** counted the known rows. It was 6,008 rows after seeding at N = 1 (12 per user) and
  8,008 at N = 8 (16 per user), against counters that read 0 locally.
- **Placements were recorded at N = 8.** Homes were 55–70 per shard. Pads and limiter keys were per step, under a
  SHA-256 digest. The key file was deleted after the analysis, with the teardown verified.
- **The teardown test** passed again for all seven faults (exit codes 1, 2, 1, 143, 3, 143, 3 forced), on this
  harness before the review round, which did not change `finish` or the fault paths.

## After the re-run's attempt 1 (2026-12-14)

The harness changed after the N = 8 re-run's first attempt aborted
([`auth-shards-r8-results.md`](auth-shards-r8-results.md), "Re-run, attempt 1"). The changes:

- at least 2 agents per shard in a fixed step;
- the restart detection;
- the yielding catch-up;
- per-agent timing;
- the 16 app shards' first contact;
- the exceptions' capture, folded locally from Miniflare's structured logs, behind its self-test;
- `abortedSteps`;
- `--label`.

Each local check below ran once, under its own acquisition of the heavy lock, and exited 0. They were run again
after PR #425's first review round, with the app's Cache API off (Miniflare's no-op cache, as on `workers.dev`:
below); the numbers are that run's.

- **The Cache API off** (PR #425's review). The remote runs serve the app on `workers.dev`. There the auth refresh
  path has no colo tier (`#tierFor`), so every `/token` without a grant (`r`) takes the Auth DO. Miniflare's cache is
  on by default. With it, a session whose grant an earlier no-grant `/token` had cached was served by the Worker: the
  sample check's 6–10 users and repeated draws. The probe then counted fewer DO `handle`s than `r`'s ok: 21 for 24 at
  N = 1, and 23 for 24 in the first dry run's evidence. Those counts were correct, but for a path the remote run does
  not have. With the cache off, `r`'s `handle` equals its ok at both N (24 of 24, 32 of 32).

- **`dry`** (N = 1, then N = 8, one process; the same builds `cde7a77e44cd` and `bff298e535bb`):
  - **Fixed steps.** They served everything offered: 186 of 186 ok at N = 1 and 252 of 252 at N = 8. None
    failed, skipped, lagged or ran late.
  - **Agents.** There were now 2 per shard in every fixed step: 16 agents at N = 1, 128 at N = 8 (each step 16).
    Every agent reported its timing. The alarm fired at most 5 ms after it was armed for, and the first tick left
    at most 10 ms after `startAt`.
  - **App shards' first contact.** All 16 answered `200 ok` at both N.
  - **The ramp.**
    - At N = 1 it served 5.8, 11.2 and 22.2 ops/s, all offered.
    - At N = 8 it served 50.7, 144.8 and 189.3 of 190 ops/s. The last row is 99.65 %: 4 skips on shards 0, 4 and
      7, laptop noise as before.
    - The verdict is "incomplete" with T1 = 22.2 unsaturated, as it must be locally (verdict step u = 0.129,
      served 100 %).
  - **The exceptions' capture.** Its self-test passed. It folded 161 events (N = 1) and 241 (N = 8) into 3 messages
    each, and every event fell in a window but one. Better Auth's `WARN` lines from the timing pairs' wrong-password
    sign-ins, `Invalid password` and `User not found`, all fell in the `timing` window. The remaining event is the
    startup's "Rate limiting could not determine a client IP" warning, outside any step. There were no capture
    problems.
- **`decouple`**: its three rules held with 2 agents per shard.
  - The slow shard (5) saturated at 0.53 of what it was offered, and every other shard served all of it in the
    partitioned step.
  - In the coupled step the others served 0.79–0.87.
  - The calibration named shard 5 alone, at 3.02× the median, and none in the even case (max/median 1.07).
- **`teardown-test`**: all seven faults behaved as expected: exit codes 1, 2, 1, 143, 3, 143 and 3 forced.
- **The analysis** (`auth-r8-analyze.ts --dry`) ran on the new evidence (`auth-r8-dry-analysis.json`). It also gives
  `--label` (the re-run's N = 8 file) a path.
- **Two product tests** that reproduce the attempt's failure modes, `it.fails` today, are in
  `packages/runtime/test/http-failure-status.test.ts` (run on workerd: 1 passed, 2 expected fails).

The evidence files (`evidence/auth-r8-dry-*.json`, `-log.txt`, `-analysis.json`, `-dry-decouple*`,
`-dry-teardown*`) are this run's; the teardown test's log appends to its earlier runs'. The tables below are the
first run's, on the `testShards` flag, kept for comparison: same code paths, with the key delivered by a
define instead of the secret.

`scripts/auth-r8.ts seedrows` measured D-103's prerequisite, rows per seeded user, at 4,000 users per N. Both ran
under the heavy lock, one run per acquisition.

**Result.**

- **Every step passed at both N:** 0 errors, 0 skipped, 0 lagged, 0 late requests.
- **The seeded users landed on their real home shards.** At N = 8 they spread 51–77 per shard over 500 users, and
  the sample check reached all 8 shards.
- **The verdict path ran end to end.** It answered "incomplete", as it must: a dry N = 1 ramp at 22 ops/s never
  saturates.
- **The teardown test passed** for all seven faults: a failure mid-seed, the hard stop, a failed analytics read, a
  SIGTERM, a failure whose teardown leaves a resource (exit 3, the failure still recorded), a SIGTERM during the
  teardown (143, one teardown, verified), and two (forced exit 3, recorded). Its first try found a sixth bug, in the SIGTERM path (below).
- **The dry run found five bugs, all fixed** (last section). One was in #413's probe Worker: as committed, it would
  have failed on Cloudflare too.

## The decoupling test (D-107)

Run 1's load generator let two slow shards cap all eight (`auth-shards-r8-results.md`, diagnosis 4). The harness
now partitions its agents by home shard (`auth-shards-r8.md`, "The harness"). `scripts/auth-r8.ts decouple` checks
that locally, on 2026-12-14, under the heavy lock, one run (re-run after the PR's first review round: the numbers
below are that run's). Evidence: `evidence/auth-r8-dry-decouple.json` and
`-decouple-log.txt`.

**Setup.**

- N = 8 on Miniflare, the R8 app as built (probe build), 400 seeded users (40–64 per shard).
- One shard made slow by the probe build's knob (`/_bench/slow`, shard 5): its `handle` and `lookupSession` calls
  wait their turn, 250 ms each. So it serves at most 4 per second, and it is offered ≈ 11 (134 ticks in 12 s; in proportion to its users). A wait, not a CPU burn:
  locally all eight Auth objects run in one isolate on one thread, so a burn on one would stall all eight.
- The same step twice, 12 s each, `gs` 48/s + `lk` 48/s (≈ 12 ticks/s per shard, in proportion to its users):
  - **partitioned:** the harness as it runs now;
  - **coupled:** run 1's shard-agnostic agents (`coupled: true`), the contrast.
- The knob is reset between the steps, so the queued calls drain and each step starts clean.

**Result (measured).** Ticks per shard, `gs` + `lk`:

| Shard | Partitioned: offered / ok / skipped | Served | Coupled (run 1's agents): offered / ok / skipped | Served |
|---|---|---|---|---|
| 0 | 136 / 136 / 0 | 100 % | 128 / 89 / 39 | 69.5 % |
| 1 | 170 / 170 / 0 | 100 % | 166 / 119 / 47 | 71.7 % |
| 2 | 120 / 120 / 0 | 100 % | 110 / 73 / 37 | 66.4 % |
| 3 | 168 / 168 / 0 | 100 % | 177 / 133 / 44 | 75.1 % |
| 4 | 116 / 116 / 0 | 100 % | 125 / 98 / 27 | 78.4 % |
| **5 (slow)** | 134 / 55 / 75 (4 late) | 41.0 % | 127 / 54 / 37 (36 late) | 42.5 % |
| 6 | 186 / 186 / 0 | 100 % | 174 / 127 / 47 | 73.0 % |
| 7 | 130 / 130 / 0 | 100 % | 145 / 111 / 34 | 76.6 % |

- **Partitioned:** the slow shard skipped 75 of its 134 ticks and served 55, about its 4 per second. The other
  seven served every tick they were offered: 0 skipped, 0 failed, 0 late.
- **Coupled:** the slow shard served about the same (54), and every other shard lost 22–34 % of its ticks to
  skips. That is run 1's mechanism, reproduced.
- On every shard in both steps, offered = ok + skipped + failed + late: each tick is charged to one shard, once.
- 0 failed requests in either step, 0 lagged ticks.

**The rules** (the phase fails otherwise; counts only, no time is asserted):

- the slow shard skipped ticks (it saturated, so the step tested something): yes;
- with the partitioned agents, each of the 7 other shards served every tick offered, with 0 skipped, failed or
  late: yes;
- with run 1's agents, the other shards skipped ticks (the coupling this test exists to catch): yes.

The margins are wide by design: the slow shard is offered ≈ 3× what it can serve, and the others ≈ 12 ticks per
second of a few ms each.

**The calibration** ran before the knob and with it (the knob also makes the slow shard's units cost 3×, a slow
host). Wall time per unit, the local stand-in for Cloudflare's CPU counter (inferred: a laptop's wall time, one
shard at a time):

| | Median | Max / median | Named (> 1.4× the median) |
|---|---|---|---|
| Before the knob | 0.85 ms | 1.06 | none |
| With the knob | 0.84 ms | 3.02 (shard 5) | **shard 5** |

The first dry run showed shard 0 at 1.1–1.25× in every calibration: it is measured first and paid the JIT's
warm-up, which all shards share locally. Each shard's first call is now left out of the wall time.

## What ran

- **The app.** The CLI's `init()` sample, with the plan's patches, built by the CLI's `codegen` + `buildWorker`
  exactly as `deploy()` builds it (minified, the shim aliased, the adapter's define), and served by the CLI's
  `miniflareOptions`.
  - Two of its vars are overridden: `EMBER_LOCAL_DEV` = `0`, so Better Auth's rate limiter is on, as deployed; and
    the admin token.
  - Build digests (SHA-256 of the bundle, `evidence/auth-r8-dry-n*.json` `build`): N = 1 `2ca3aee9…2e40`, N = 8
    `ae54845c…9dd8`. Mechanism: `ember.shards` (c6d, #420): N = 8's `auth.config.ts` carries `shards: 8` and
    `locationHint: "enam"`, and the CLI's `miniflareOptions` binds `EMBER_AUTH_SHARDS` and the place key, as `ember
    dev` does. The earlier `testShards` dry run's digests were `5299a767…d971` and `7f24924b…2f45`.
- **The load generator** is `auth-r8/loadgen.ts`, bundled by esbuild and served by a second Miniflare. Its agents
  are Durable Objects, as deployed, driving the app over HTTP.
- **#413's probe** is `workers/alarm-probe.js` on a third Miniflare.
- **The probe** replaces the counters that only Cloudflare has. Only in the dry run's build, it counts three things:
  - each Auth shard's rows written (every SQL cursor's `rowsWritten`, PR #415's probe);
  - each Auth shard's method calls;
  - every call through the package's Auth stubs: the Worker's and one shard's to another. That is the Auth
    namespace's requests, which Cloudflare's invocation dataset counts remotely.
- **The dry plan.** 500 users, 40 timing samples per class, 6-s steps, ramp u = 0.005, 0.01, 0.02 at N = 1, and the
  hard stop scaled to 60,000 rows (`DRY` in the script).
- **N = 8's ramp** was sized by the same formula as the remote run, from N = 1's T1. The dry T1 is only a lower
  bound, so N = 8's steps are flagged `t1LowerBound`.

## Rows per seeded user (D-103's prerequisite)

`seedrows`: 4,000 users through the seed route (each home shard's `importAuthTables`), after a warm-up import outside
the count, profile sync off, `refresh.mode` `worker`. Evidence in `evidence/auth-r8-seedrows.json`.

| | Rows per user | Auth requests per 4,000 users | Notes |
|---|---|---|---|
| N = 1 | **12** | 16 `importAuthTables` (one per 250-user half-batch) | B1's 12, exactly |
| N = 8 | **16** | 128 (16 batches × 8 shards) | +4: the directory entry and its index, the binding, the user-meta row. Per shard: 1.90–2.13 rows per seeded user |
| N = 8, `elsewhere` | 27.4 | + 8 `importAuthTables`, 20 `reserve`, 8 `deliver` | the directory reservation on another shard; the timing pairs' 40 users only |

**D-103's 40k users is confirmed** (the plan's "Rows per seeded user" and "Budget and cost").

## The steps

Per step: offered = ok at every step (0 failed, skipped, lagged or late), p50 / p99 in ms on the agents' clocks, and
the probe's rows and Auth requests per completed operation.

| Step | N = 1: p50 / p99 | rows/op | Auth req/op | N = 8: p50 / p99 | rows/op | Auth req/op |
|---|---|---|---|---|---|---|
| `gs` (DO path) | 3.5 / 4.5 | 0 | 1 | 9.5 / 13.5 | 0 | 1 |
| `r` (DO-path refresh) | 4.5 / 4.5 | 0 | 1 | 12.5 / 20.5 | 0 | 1 |
| `si` | 38.5 / 39.5 | **9** | 2 | 59.5 / 73.5 | **9** | **3.92** |
| `su` | 37.5 / 39.5 | **16** | 1 | 60.5 / 66.5 | **20** | 2 |
| `lk` | 3.5 / 5.5 | 0 | 1 | 3.5 / 5.5 | 0 | 1 |
| `se` | 7.5 / 21.5 | 0 | 1 | 6.5 / 20.5 | 0 | 1.17 |
| `gsW` (Q12's Worker path) | 4.5 / 11.5 | 0 | **0.083** | 4.5 / 11.5 | 0 | **0.33** |
| `rW` (Worker refresh) | 4.5 / 17.5 | 0 | **0.083** | 5.5 / 12.5 | 0 | **0.33** |
| wrong-password sign-in (timing) | | **4** | 2 | | **4** | 3.88 |

**What the probe says about the paths:**

- **Sign-in at N = 8 is ≈ 4 Auth requests against 2.** The extra two are the pad's second `credentialHash` (24 for
  12 sign-ins) and the limiter's `consume` on the address's shard (11 of 12 remote).
  - This is the operation the plan expects to scale worst.
  - Its rows are the same: 9, B1's 9. B1's ≈ 3 deferred bucket rows fall outside a 6-s step.
- **Sign-up: 16 rows at N = 1 and 20 at N = 8**, PR #415's numbers for `refresh.mode` `worker`. At N = 8 a remote
  `consume` makes it 2 requests.
- **`se` at N = 8:** 6 `getJwks` for 36 checks. The Worker reads the shards' JWKS union once per isolate.
- **Q12 (D-74).** The Worker paths make no Auth request per operation, and every answer carried a grant:
  - 24 of 24 per step, 0 renewals;
  - their only Auth calls are the refresh tier's `invalidations` feed reads (plus one `handle` in N = 1's `rW`):
    2 at N = 1, 8 at N = 8 (one per shard), per tier refresh, not per request;
  - 0 rows (D-67: no `consume` on the Worker `/get-session`);
  - p50 4.5–5.5 ms. The DO path's was 3.5–4.5 at N = 1 and 9.5–12.5 at N = 8; on one laptop that is noise
    as much as path, and the remote run is what measures it.
- **Locally the tier is per isolate**, as on `workers.dev`. Remotely, the feed reads per operation fall as the rate
  rises.

## The timing pairs

40 per class, interleaved in a seeded order, each from its own address. Every one of the samples per vantage (120 at N = 8, three classes of 40; 80 at N = 1)
answered 401 (statuses in the evidence). Medians in ms, Mann-Whitney U (two-sided, tie-corrected):

| Pair | Agent (workerd clock): medians, z, p | Orchestrator (µs clock): diff, z, p |
|---|---|---|
| N = 1 here − unknown | 33 / 33, z −1.15, p 0.25 | +0.262 ms, z 1.35, p 0.18 |
| N = 8 elsewhere − unknown | 33 / 33, z 0.01, p 0.995 | −0.064 ms, z −1.60, p 0.11 |
| N = 8 elsewhere − here | 33 / 33, z −0.52, p 0.60 | +0.036 ms, z 0.91, p 0.36 |
| N = 8 here − unknown | 33 / 33, z 0.53, p 0.59 | −0.100 ms, z −2.60, p 0.009 |

**This is plumbing, not a result.** 40 samples per class, the whole stack on one laptop, and a 1-ms agent clock.

- **The agent's samples are all 33 ms.** That is the 1-ms granularity of workerd's clock, which only advances on
  I/O. Its samples cannot separate sub-ms classes locally; remotely its value is the coarse view an attacker inside
  Cloudflare would have.
- **On the orchestrator's clock the gaps move between runs.** This run: N = 8's here − unknown at −0.10 ms
  (p 0.009), nothing elsewhere. The PR's first dry run: unknown ≈ 0.15–0.19 ms slower than registered at both N,
  N = 1 included. At 40 samples on a shared laptop that is noise, not a property of a path.
  - D-83's local measurement found 0.04 ms at N = 1 over 1,200 samples per class.
- **The registered-elsewhere pairs**, the sharded path's own, show nothing in either run.
- **Remotely the run takes 1,000 per class.** It compares the elsewhere pairs against N = 1's here − unknown, as
  D-83 does.

## #413's probe on workerd

The probe Worker as committed answered **500**:

```
DataCloneError: Could not serialize object of type "AlarmInvocationInfo". This type does not support serialization.
```

It stored the handler's `info` argument and returned it over RPC (`stub.state()`). The fix copies the two fields
(`{ isRetry, retryCount }`). Cloudflare's runtime would have refused it the same way, so the remote probe would have
failed.

Workerd's answers after the fix, ms relative to each read (`evidence/auth-r8-dry-n1.json` `alarmProbe`). They match
the probe's header comment:

| Case | `getAlarm()` as the handler starts | mid-run, from a request | at the handler's end | left after it returns |
|---|---|---|---|---|
| `plain` | null | null | null | null |
| `setDuringRun` (a request sets +60 s mid-run) | null | null, then 60,000 after the set | 60,000 | kept (58,985) |
| `setDuringRunThenThrow` | null | null, then 60,000 | 60,000 | kept (44,937 at the read 15 s later), **no retry** |
| `rearmSameTime` (the handler sets its own start time) | null | | 0 after the set | the alarm **ran again** (2 runs), then null |

Every `info` was `{ isRetry: false, retryCount: 0 }`. The remote run records Cloudflare's answers in the same shape,
for `docs/design/auth-sharding.md` c2-15.

## The ramp and the verdict

| N | u | offered / ok per s | Auth requests per op | ok per shard, max / mean |
|---|---|---|---|---|
| 1 | 0.005, 0.01, 0.02 | 5.8, 11.2, 22.2, all served | 1.06, 1.04, 1.02 | 1 |
| 8 | 0.043 (warm), **0.129 (verdict)**, 0.171 (efficiency) | 47.3, 141.7, 189.3, all served | 1.12, 1.11, 1.09 | 1.32, 1.31, 1.29 |

- **The verdict.** `scripts/auth-r8-analyze.ts --dry` (`evidence/auth-r8-dry-analysis.json`):
  - T1 = 22.2, flagged unsaturated;
  - u_v = ⌈6 · 22.2 / (1,095.6 · 0.95)⌉ = 0.129;
  - required 133.2 ok/s, served 141.7 (100 %);
  - result **"incomplete"**, because T1 is a lower bound. That is the rule's own guard, and it fired.
- **The dry run cannot measure CPU** (no counter). `perOpScaling` is null, and the ramp's CPU columns are empty.
- **Ok per shard: max / mean 1.29–1.32** over a few hundred operations (this run's seed key put 77 of 500 users on
  shard 0, the most loaded). The keyed hash spreads them; at 40k users and
  thousands of operations per step, it narrows.

## The teardown test

PR #417's first review found that a failed analytics read skipped the teardown. Every run now ends through one
`finish` (the plan's "Teardown and its verification"), and `scripts/auth-r8.ts teardown-test` checks it locally. It
runs one child `dry --n 1 --inject <fault>` per fault, each its own process, with that run's three Miniflares as its
account (a Miniflare is a live resource while its URL answers). Each child must:

- exit with its fault's code;
- record its own outcome (`outcome`), whatever the teardown did;
- run exactly one teardown, whatever signals arrived, with a signal recorded in the phase it arrived in (the run or
  the teardown);
- report exactly what its teardown left: nothing (every Miniflare live before, none after), or the leftover case's one;
  or, when a second signal forced the exit, record the interruption;
- leave none of them answering once it has exited, as the parent checks from outside.

| Fault | Where | Exit (expected) | Outcome recorded | Live before | Live after | Answering after exit |
|---|---|---|---|---|---|---|
| `seed` | an exception after the first seed batch | 1 (1) | `failure` | 3 | 0 | 0 of 3 |
| `budget` | `BudgetStop` at the "before seeding" check | 2 (2) | `budgetStop` | 3 | 0 | 0 of 3 |
| `analytics` | the analytics read throws, after a run that succeeded | 1 (1) | `analyticsFailure` | 3 | 0 | 0 of 3 |
| `sigterm` | a real SIGTERM to the process after the first seed batch | 143 (143) | `signal` | 3 | 0 | 0 of 3 |
| `leftover` | the `seed` failure, and a teardown that leaves the load generator running | **3** (3) | `failure` | 3 | **1** (the load generator) | 0 of 3 |
| `sigterm-teardown` | the `seed` failure, and a SIGTERM during its teardown | **143** (143) | `failure`, signal during the teardown | 3 | 0 | 0 of 3 |
| `sigterm-twice` | the same, and a second SIGTERM 0.5 s later | **3** (3) | `failure`, plus `forcedExit` (SIGTERM, 3) | 3 | not verified | 0 of 3 |

All seven passed, each with one teardown run (`evidence/auth-r8-dry-teardown.json`). The leftover case shows the exit-code precedence (the plan's
"Reproduce"): the leftover takes the exit (3), and the run's own failure is still printed next to it and recorded:

```
TEARDOWN INCOMPLETE: ember-bench-auth-r8n1-loadgen
the run's own outcome: failure (injected fault: a failure mid-seed), exit 1 without the leftover
```

The load generator it left stopped when the child exited (Miniflare's exit hook), so nothing answered afterwards.

**Signals during the teardown** (PR #417's review: the first version let such a signal's code be lost). The
`sigterm-teardown` child's log, in order: the teardown's inventory; the SIGTERM ("it runs to its end first"); "teardown
verified"; then "SIGTERM arrived during the teardown, which ran to its end: exit 143 (the run's own outcome:
failure)". In `sigterm-twice` the second SIGTERM forced the exit with 3 and "teardown interrupted: verify the account
by hand", and the evidence keeps both the run's own `outcome` (`failure`, from the same source as a normal end) and
`forcedExit`: the plan's "Reproduce" says why 3 and not 143.

The SIGTERM case failed on its first try, and that failure was a real bug. The child exited 143 with no teardown:
Miniflare's own exit hook calls `process.exit(143)` synchronously on SIGTERM, before an async teardown can start. So
while a run is open, the teardown now owns SIGINT, SIGTERM and SIGHUP, and any other module's listener for them is
held back. Remote runs create no Miniflare, but the rule covers any module that does the same.

## What the dry run does not check

These need Cloudflare and run only remotely:

- Cloudflare's counters, and the analytics reading them: GraphQL periodic events per object, invocations per
  minute, totals. The probe stands in for them, and the budget's local check runs on the probe's rows.
- **The deploy.** The build is the same code path. `deploy()` is the CLI's own, as B1's harness used it.
- **The teardown's Cloudflare side:** `ember destroy`, the deletes by name and the account's inventory
  (`cloudflareDestroy`, `inventory`: B1's, with the probe Worker's name added). The path around them, `finish`, is the
  one the teardown test exercises.
- **Placement:** the agents' and shards' colos, which are null locally (the shards' `cdn-cgi/trace` is not fetched
  from Miniflare).
- **The calibration's CPU per unit** (D-107): Cloudflare's per-object CPU in the calibration minutes. Locally its
  wall time per unit stands in, and the analysis runs the same 1.4× rule on it.
- **Invocations by `status` and `type`** (D-107): Cloudflare's dataset only.
- **The `build` phase** (`deploy({ dryRun: true })`). The harness connects to the account first, so it needs a
  token. It is the manager's first remote step.
- **The deploy's side of `ember.shards`:** drawing the place key, writing `--place-key-out` and the
  `EMBER_AUTH_SHARDS` record. Those are `deploy()`'s, so the remote run covers them. Locally, the CLI's `miniflareOptions`
  binds the record and a key, as `ember dev` does, and the re-run above exercised the app's side of the option.

## Bugs the dry run found, all fixed in this PR

1. **The probe mixin read the lazy Auth class's private `inner` getter off the prototype.** It threw a private-field
   `TypeError` at module load. It now wraps methods only.
2. **The relay task carried no K_place**, and the agent built its layout before handling `relay`. It now handles
   `relay` first.
3. **The probe's counts lived on each DO instance**, and workerd evicts idle objects, so some deltas came out
   negative. They now live in module scope per object id, and a count going backwards voids its delta.
4. **#413's probe Worker:** `DataCloneError` (above). Fixed in `workers/alarm-probe.js`.
5. **N = 8's ramp refused to start after an unsaturated N = 1 ramp.** That is right remotely, where it stays. The
   dry run alone sizes N = 8 from the lower bound, flagged.

One remote gap the dry run made visible: at N = 1 the Auth shard has no location hint, and `/api/auth/ok` may never
reach it. `ready()` now also relays a DO-path `/get-session` from the agents' location, so the Auth object is created
where the load comes from. The dry run exercised it (200).

## Evidence

| File | Content |
|---|---|
| `evidence/auth-r8-dry-n1.json`, `evidence/auth-r8-dry-n8.json` | the remote run's format: build digest, smoke, #413 (N = 1), seeding with the probe's rows, seed digest, sample checks, every step with its probe delta, timing (medians, tests, raw samples in ms and their SHA-256), ramp plan and rows, local budget checks |
| `evidence/auth-r8-dry-analysis.json` | `auth-r8-analyze.ts --dry` |
| `evidence/auth-r8-dry-log.txt` | the log |
| `evidence/auth-r8-seedrows.json`, `evidence/auth-r8-seedrows-log.txt` | rows per seeded user |
| `evidence/auth-r8-dry-teardown.json`, `evidence/auth-r8-dry-teardown-log.txt` | the teardown test: per fault, the exit, the teardown's inventories (names), what answered after the exit |
| `evidence/auth-r8-dry-decouple.json`, `evidence/auth-r8-dry-decouple-log.txt` | the decoupling test (D-107): per shard, both steps, the rules, the calibrations, the placements |

- Counts and digests only.
- The synthetic users' emails, ids and tokens are derived from a seed key drawn per process and never written.
- The logs are redacted as the remote run's: tokens, keys, JWTs, emails, addresses, local paths.
