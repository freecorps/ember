# R8's local dry run (issue #250)

The dry run of [`auth-shards-r8.md`](auth-shards-r8.md)'s harness, on Miniflare, on 2026-12-13. Nothing was deployed
and no Cloudflare API was called.

`scripts/auth-r8.ts dry` ran the whole harness at a tiny scale: N = 1, then N = 8, 500 seeded users each. It ran every
step of the remote run except:

- the deploy and the teardown;
- Cloudflare's counters, which the dry run replaces with a probe in the app (below);
- DNS, which the plan does not use.

`scripts/auth-r8.ts seedrows` measured D-103's prerequisite, rows per seeded user, at 4,000 users per N. Both ran
under the heavy lock, one run per acquisition.

**Result.**

- **Every step passed at both N:** 0 errors, 0 skipped, 0 lagged, 0 late requests.
- **The seeded users landed on their real home shards.** At N = 8 they spread 54–69 per shard over 500 users, and
  the sample check reached all 8 shards.
- **The verdict path ran end to end.** It answered "incomplete", as it must: a dry N = 1 ramp at 22 ops/s never
  saturates.
- **The dry run found five bugs, all fixed** (last section). One was in #413's probe Worker: as committed, it would
  have failed on Cloudflare too.

## What ran

- **The app.** The CLI's `init()` sample, with the plan's patches, built by the CLI's `codegen` + `buildWorker`
  exactly as `deploy()` builds it (minified, the shim aliased, the adapter's define), and served by the CLI's
  `miniflareOptions`.
  - Two of its vars are overridden: `EMBER_LOCAL_DEV` = `0`, so Better Auth's rate limiter is on, as deployed; and
    the admin token.
  - Build digests (SHA-256 of the bundle, `evidence/auth-r8-dry-n*.json` `build`): N = 1 `903feb49…68a0`, N = 8
    `707c82ce…83a5`, 52 modules each. Mechanism: `testShards` (the adapter's today).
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
| N = 8, `elsewhere` | 27.4 | + 20 `reserve`, 8 `deliver` | the directory reservation on another shard; the timing pairs' 40 users only |

**D-103's 40k users is confirmed** (the plan's "Rows per seeded user" and "Budget and cost").

## The steps

Per step: offered = ok at every step (0 failed, skipped, lagged or late), p50 / p99 in ms on the agents' clocks, and
the probe's rows and Auth requests per completed operation.

| Step | N = 1: p50 / p99 | rows/op | Auth req/op | N = 8: p50 / p99 | rows/op | Auth req/op |
|---|---|---|---|---|---|---|
| `gs` (DO path) | 8.5 / 12.5 | 0 | 1 | 7.5 / 15.5 | 0 | 1 |
| `r` (DO-path refresh) | 11.5 / 16.5 | 0 | 0.96 | 13.5 / 16.5 | 0 | 1 |
| `si` | 52.5 / 66.5 | **9** | 2 | 58.5 / 67.5 | **9** | **3.83** |
| `su` | 59.5 / 66.5 | **16** | 1 | 55.5 / 65.5 | **20** | 2 |
| `lk` | 3.5 / 4.5 | 0 | 1 | 3.5 / 5.5 | 0 | 1 |
| `se` | 6.5 / 25.5 | 0 | 1 | 7.5 / 21.5 | 0 | 1.19 |
| `gsW` (Q12's Worker path) | 4.5 / 13.5 | 0 | **0.083** | 5.5 / 14.5 | 0 | **0.33** |
| `rW` (Worker refresh) | 3.5 / 14.5 | 0 | **0.125** | 4.5 / 13.5 | 0 | **0.29** |
| wrong-password sign-in (timing) | | **4** | 2 | | **4** | 3.9 |

**What the probe says about the paths:**

- **Sign-in at N = 8 is ≈ 4 Auth requests against 2.** The extra two are the pad's second `credentialHash` (24 for
  12 sign-ins) and the limiter's `consume` on the address's shard (10 of 12 remote).
  - This is the operation the plan expects to scale worst.
  - Its rows are the same: 9, B1's 9. B1's ≈ 3 deferred bucket rows fall outside a 6-s step.
- **Sign-up: 16 rows at N = 1 and 20 at N = 8**, PR #415's numbers for `refresh.mode` `worker`. At N = 8 a remote
  `consume` makes it 2 requests.
- **`se` at N = 8:** 7 `getJwks` for 36 checks. The Worker reads the shards' JWKS union once per isolate.
- **Q12 (D-74).** The Worker paths make no Auth request per operation, and every answer carried a grant:
  - 24 of 24 per step, 0 renewals;
  - their only Auth calls are the refresh tier's `invalidations` feed reads: 2 at N = 1, 7–8 at N = 8 (one per
    shard), per tier refresh, not per request;
  - 0 rows (D-67: no `consume` on the Worker `/get-session`);
  - p50 4.5–5.5 ms against the DO path's 7.5–13.5.
- **Locally the tier is per isolate**, as on `workers.dev`. Remotely, the feed reads per operation fall as the rate
  rises.

## The timing pairs

40 per class, interleaved in a seeded order, each from its own address. Every one of the 200 samples per vantage
answered 401 (statuses in the evidence). Medians in ms, Mann-Whitney U (two-sided, tie-corrected):

| Pair | Agent (workerd clock): medians, z, p | Orchestrator (µs clock): diff, z, p |
|---|---|---|
| N = 1 here − unknown | 33 / 33, z −0.30, p 0.76 | −0.145 ms, z −2.64, p 0.008 |
| N = 8 elsewhere − unknown | 33 / 33, z −0.20, p 0.85 | −0.173 ms, z −3.64, p 0.0003 |
| N = 8 elsewhere − here | 33 / 33, z 1.06, p 0.29 | +0.018 ms, z −0.11, p 0.92 |
| N = 8 here − unknown | 33 / 33, z −1.30, p 0.19 | −0.191 ms, z −2.86, p 0.004 |

**This is plumbing, not a result.** 40 samples per class, the whole stack on one laptop, and a 1-ms agent clock.

- **The agent's samples are all 33 ms.** That is the 1-ms granularity of workerd's clock, which only advances on
  I/O. Its samples cannot separate sub-ms classes locally; remotely its value is the coarse view an attacker inside
  Cloudflare would have.
- **On the orchestrator's clock, unknown emails answered ≈ 0.15–0.19 ms slower than registered ones**, at both N.
  - Here − unknown is N = 1's own gap, the yardstick of D-83, and it appears at N = 1 too. So it is not the sharded
    path.
  - D-83's local measurement found 0.04 ms at N = 1 over 1,200 samples per class.
- **The registered-elsewhere − here pair**, the sharded path's own, shows nothing (p 0.92).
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
| `setDuringRun` (a request sets +60 s mid-run) | null | null, then 59,999 after the set | 59,997 | kept (58,964) |
| `setDuringRunThenThrow` | null | null, then 60,000 | 59,998 | kept (44,940 at the read 15 s later), **no retry** |
| `rearmSameTime` (the handler sets its own start time) | null | | 0 after the set | the alarm **ran again** (2 runs), then null |

Every `info` was `{ isRetry: false, retryCount: 0 }`. The remote run records Cloudflare's answers in the same shape,
for `docs/design/auth-sharding.md` c2-15.

## The ramp and the verdict

| N | u | offered / ok per s | Auth requests per op | ok per shard, max / mean |
|---|---|---|---|---|
| 1 | 0.005, 0.01, 0.02 | 5.8, 11.2, 22.2, all served | 1.06, 1.04, 1.05 | 1 |
| 8 | 0.043 (warm), **0.129 (verdict)**, 0.171 (efficiency) | 47.3, 141.7, 189.3, all served | 1.12, 1.10, 1.08 | 1.18, 1.20, 1.13 |

- **The verdict.** `scripts/auth-r8-analyze.ts --dry` (`evidence/auth-r8-dry-analysis.json`):
  - T1 = 22.2, flagged unsaturated;
  - u_v = ⌈6 · 22.2 / (1,095.6 · 0.95)⌉ = 0.129;
  - required 133.2 ok/s, served 141.7 (100 %);
  - result **"incomplete"**, because T1 is a lower bound. That is the rule's own guard, and it fired.
- **The dry run cannot measure CPU** (no counter). `perOpScaling` is null, and the ramp's CPU columns are empty.
- **Ok per shard: max / mean 1.13–1.20** over a few hundred operations. The keyed hash spreads them; at 40k users and
  thousands of operations per step, it narrows.

## What the dry run does not check

These need Cloudflare and run only remotely:

- Cloudflare's counters, and the analytics reading them: GraphQL periodic events per object, invocations per
  minute, totals. The probe stands in for them, and the budget's local check runs on the probe's rows.
- **The deploy.** The build is the same code path. `deploy()` is the CLI's own, as B1's harness used it.
- **The teardown and its inventory.** `destroyPhase` is B1's, with the probe Worker's name added.
- **Placement:** the agents' and shards' colos, which are null locally.
- **The `build` phase** (`deploy({ dryRun: true })`). The harness connects to the account first, so it needs a
  token. It is the manager's first remote step.
- **The adapter's `ember.shards` branch.** It is c6d's, not merged. The switch checklist re-runs this dry run.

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

- Counts and digests only.
- The synthetic users' emails, ids and tokens are derived from a seed key drawn per process and never written.
- The logs are redacted as the remote run's: tokens, keys, JWTs, emails, addresses, local paths.
