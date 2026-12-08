# B1: per-operation Auth DO times at 1M users, and one Auth DO's capacity (issue #217, #283)

Run on 2026-12-08 between 12:22 and 18:41 UTC on the FreeCorps account (`<ACCOUNT_ID>`), against
`https://ember-bench-auth-b1.<subdomain>.workers.dev`. Every resource was named `ember-bench-*` and deleted at the
end (see "Teardown").

B1 is the run Appendix B of the sharded-Auth note (`docs/design/auth-sharding.md`, PR #300) proposes for #283. At
N = 1, with slice (b) and Better Auth's rate limiter on, it measures:
- the Auth DO's time for each of Q2's five operations (`/get-session`, sign-in, sign-up, a `sensitive` check, a
  DO-path refresh) at 10k, 50k and 1M users;
- one Auth DO's capacity C under the full mix;
- the switch rule of Q2 (§21) from those numbers.

**Headline.**

- **Verdict (i): implement (c) inside #250**, the owner's choice unless B1 chose (ii) (D-47, D-48; the note's
  D-c13). At 1M users, with `/get-session` in the Worker (Q12) and f = 4,
  Q2's budget is **B = 1.06 against C / 2 = 0.31**, 3.5× over. It fails at every point and under every variant
  measured: f = 2, without Q12, and with or without the first grant in sign-in and sign-up. The reconfirmations alone
  (116/s × t_r, not scaled by f) take 0.37, 0.39 with the feed's 0.02: 1.27× C / 2 = 0.307 before any peak-scaled
  term. No peak factor gives (ii) at the #217 target.
- **The note's per-operation estimates are low by 1.4–2.0× at 1M** (k = 0.99–1.54 at 10k, 1.12–1.77 at 50k: the
  k table). The note's margin with Q12 needed them to be 2.1× too high to choose (ii).
- **One Auth DO saturates at 0.61–0.71 CPU-s/s** under the full mix: about 310–380 operations/s of Q2's mix. The rest
  of a saturated DO's second is time CPU does not count.
- **1M against 50k** (Appendix B's rule):
  - t_r is within 20 % (+5 %), and so is t_si (+19 %); **t_su is not (+25 %)**, which has no consequence under the
    rule (D-64);
  - t_gs (+10 %) and t_se on the real `sensitive` path (+11 %) rise less than 20 %, so **the 10M-user run is not
    triggered** (D-64). The `lookupSession` call alone rose 27 %, a component microbenchmark reported for
    information only;
  - C fell 12 %.
- **Accepted as D-64 on #250**: verdict (i), and the six ill-defined points decided as in "Ill-defined points, as
  decided".
- **Cost: 12,718,841 rows written, ≈ $13.34** by Cloudflare's own counters, under the hard stop of 13M rows or
  $15. Each seeded user cost 12 rows, not the ≈ 9 of §18, so the ≈ 10M / $11 estimate was low by about a quarter.
  Teardown verified.

## Setup

- **Target.** As R7 ([auth-r7.md](auth-r7.md)), the script writes a real Ember project with `ember init --auth`
  (project `bench-auth`, env `b1`, so the Worker is `ember-bench-auth-b1`) and deploys it with the CLI's own
  `deploy()`, i.e. `ember deploy`, built from `origin/main` at `3f71e7aa`:
  - `registry: false` (no D1); metrics on (Analytics Engine dataset `ember_bench_metrics`);
  - N = 1: one `Auth` Durable Object, as every Ember app has today;
  - bundle 1,613.5 KiB (main module 52.6 KiB + 42 chunks); Better Auth 1.7.28.
- **Slice (b) on, exactly.** At `3f71e7aa`, b5 (the Worker side of the refresh mode) was not merged (it has since
  landed as #324), so nothing in a shipped package turned (b) on. The bench aliases `@freecorps/ember-auth/lazy` to a bench-only shim,
  [`auth-b1/shim.ts`](auth-b1/shim.ts), when it bundles the app (`WORKER_BUILD_OPTIONS.alias`). The shim changes
  three things and only these:
  1. **The internal test flag.** The settings go through `withInternalRefreshForTests`
     (`packages/auth/src/refresh/test-flag.ts`), so the Auth DO boots with slice (b)'s refresh mode: the invalidation
     feed's triggers and safe points, the `session(expiresAt)` index, and grant issuance.
  2. **`/token` and `/get-session` take b5's DO path.** The shim calls `handle(request, undefined, { refresh })`, with
     `refresh: true` on `/token`, as b5's Worker does on its DO path (auth-refresh.md §2.2). The DO then builds and
     MACs the grant and runs the final check. The shim strips the internal headers as b5 would, and sets
     `x-bench-grant: 1|0`. **Every `/get-session` and `/token` answered with a grant** (`grants` = `ok` in every step).
     Every other auth route is today's path.
  3. **Bench routes** under `/api/auth/_bench/`, behind the admin token: `seed` (below), `lookup` (`lookupSession` by
     session id) and `status` (`authStatus()`).

  Nothing else runs in the Worker: refreshes are not minted in the Worker (that is b5), so every `/token` here is a
  **DO-path refresh**, t_r.
- **Better Auth's rate limiter on**, as every deploy has it since #287: storage `"database"`, so each limited request
  reads and writes its `rateLimit` row in the Auth DO's SQLite. Its rules are Better Auth's (3 per 10 s per client
  for `/sign-in*` and `/sign-up*`), with Ember's exemptions: **`/get-session`, `/token` and `/ok` are not limited**
  (`RATE_LIMIT_EXEMPT_PATHS`, `packages/auth/src/options.ts:106`). The smoke check proved it on: the 4th sign-in from
  one address within 10 s answered 429.
- **What the bench app adds** to the sample `auth.config.ts` (`emailAndPassword`, `organization()`), `users.ts` and
  profile sync:
  - `advanced.ipAddress.ipAddressHeaders: ["x-bench-ip"]`, so each synthetic client is its own client to the limiter
    (addresses from 198.18.0.0/15, RFC 2544), as in R7;
  - `rateLimit.customRules["/ok"]`: limited (10 s window, 100 requests) only when the request carries
    `x-bench-limit: 1`. `/ok` does no work in the DO beyond Better Auth's routing, so `/ok` with and without one
    limiter `consume` isolates the `consume`'s cost (see "Method");
  - `ember.jwtTtl: "30m"`, so the JWTs minted before the `sensitive` step stay valid through it;
  - a shard kind `u` and `bench:check`, a `sensitive: true` mutation that writes nothing, so the `sensitive` step's
    rows are the Auth DO's alone.
- **Users.** Synthetic only: `bench-<run>-<i>@example.com`, one credential account and one session each, every
  session from a 198.18.0.0/15 address with the user agent `ember-bench-b1`. Ids and session tokens are 32
  alphanumerics derived from HMAC-SHA256 of a per-run seed key and the user's index, so the load agents can derive
  any user's session token without storing a million of them. Every user has the same password, hashed once with
  Ember's default scrypt.
- **Seeding** goes through the Auth DO's own `importAuthTables` RPC, the one `ember import` uses: Better Auth's
  adapter writes the user, account and session rows and their indexes exactly as a sign-up does, in batches of
  2,000 users per call. The path lives in the shim, not in a shipped package. After each point's seeding, a random
  sample of 6 users (always the first and the last) signed in with the password, called `/get-session` (same user,
  a grant) and `/token` (a 3-part JWT, a grant) through the real endpoints: all passed at 10k, 50k and 1M.
  - **Profile sync was off while seeding** past 10k. With `users:sync` defined, the Auth DO's triggers write one
    `_ember_user_journal` row per imported user, and the import deletes it in the same transaction, which costs
    3 rows written per user and leaves nothing behind. The script deployed the app without `sync` before seeding (the
    boot then drops the triggers, `userJournalDropDDL`) and with it again before measuring. The end state is the same
    rows; every measured step ran with profile sync on.
  - **Rows per seeded user, from the counters:** 15.0 with the journal triggers (0 → 10k: 150,000 rows) and 12.0
    without them (10k → 50k: 480,000 rows; 50k → 1M: 11,400,000 rows, exactly 12.00 again). §18 of the note
    estimated ≈ 9. The 950,000 users took 14.4 min (475 calls, p50 1.7 s each inside the DO).
- **Load generator.** [`workers/authgen-b1.js`](workers/authgen-b1.js), deployed as `ember-bench-auth-b1-loadgen`:
  Durable Object agents (`locationHint: "enam"`) driving the target over its public workers.dev URL, as R7. Unlike
  R7, the load is **open-loop at a fixed rate**: request k is sent at `start + k / rate` whatever the earlier ones
  did, each agent with at most 6 requests in flight (a Worker invocation's connection limit); a request that would
  exceed that is counted as skipped. Each agent carries at most 15/s (`/get-session`, `/token`: 12/s; sign-in 4/s,
  sign-up 3/s). The agents ran in ATL, EWR, IAD, MIA and ORD; the Auth DO in MIA
  (Cloudflare's `coloCode`).

### Reproduce

```sh
B1_SECRETS=/path/outside/the/repo.json \
  bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-b1.ts
# or: dry | run | resume [redeploy] | destroy | analytics
bun docs/spikes/remote/scripts/auth-b1-analyze.ts   # evidence/auth-b1.json → evidence/auth-b1-analysis.json
```

- **Token and account.** As R7: the CLI's `resolveToken` (`CF_API_TOKEN`, else the wrangler OAuth login), the
  FreeCorps account picked by name.
- **`B1_SECRETS`** holds the run's admin and load-generator tokens, the seed key and the password, so a `resume`
  reaches the users already seeded. It must live outside the repo; the script never prints it.
- **Guards.** The hard stop (below) is checked before and during each seeding (every 200k users, with the rows the run
  knows it wrote as a floor, since the counters lag) and after each point, and after every step at 1M. A failure
  other than the hard stop leaves the deployment up for `resume` (the seeded rows are the run's main cost); the hard
  stop and the end of the run tear down. Builds and uploads hold the heavy lock (`/tmp/ember-heavy.lock`); the remote
  load does not.

## Method

- **Points.** 10k, 50k and 1M users. At each point, in order, each operation alone at a fixed rate:

  | Step | Request | Rate | Length (10k, 50k / 1M) |
  |---|---|---|---|
  | idle | none | — | 1 min |
  | `gs` | `GET /api/auth/get-session`, bearer session token of a random user | 60/s | 4 / 10 min |
  | `r` | `GET /api/auth/token` (DO-path refresh), random user | 60/s | 4 / 10 min |
  | `si` | `POST /api/auth/sign-in/email`, random user, a fresh client address per request | 15/s (8/s at 1M) | 4 / 10 min |
  | `su` | `POST /api/auth/sign-up/email`, a new user per request | 6/s (3/s at 1M) | 4 / 10 min |
  | `lk` | the Auth DO's part of a `sensitive` check alone (`lookupSession` by a random user's session id) | 150/s | 4 / 10 min |
  | `se` | `POST /api/mutation` of `bench:check` (`sensitive`) with the JWT of one of 20,000 random users, over 16 shards | 150/s | 4 / 10 min |
  | `okL` | `GET /api/auth/ok` with `x-bench-limit: 1` (one limiter `consume`) | 100/s (50/s at 1M) | 4 / 4 min |
  | `ok` | `GET /api/auth/ok` (no `consume`) | 100/s (50/s at 1M) | 4 / 4 min |
  | ramp | the full mix of Q2 in its proportions (below), 1 min per step | rising | until the DO stops keeping up |

  Every step starts 5 s into its own minute and ends 5 s before a minute ends, with the DO idle in between, so the
  platform's per-minute counters separate the steps. The rates are far below saturation (the busiest, `gs` at 60/s,
  is ≈ 0.17 CPU-s/s, a quarter of C). The 20,000 JWTs of the `se` step are minted in a minute of their own before it
  (one DO-path refresh each). The five operations ran 10 minutes each at 1M, as Appendix B asks, and 4 minutes at 10k
  and 50k, where the minutes agree within a few percent (see the ranges). At 1M, sign-in, sign-up and the `/ok` pair
  ran slower, and the pair shorter, to stay under the hard stop (see "Cost").
- **DO time.** The note (§1) uses "DO time" as the time one operation holds the single Auth DO, with R7's refresh as
  the yardstick: 390 refreshes/s saturate one DO, so 2.56 ms each is ≈ 1 DO-second per second. The platform has no
  counter for "time the DO was busy": `activeTime` in `durableObjectsPeriodicGroups` is wall time while the object is
  active, and it reads ≈ 1 s/s whenever any request is in flight (0.99 s/s at a quarter of the capacity, see the
  ramps), so it does not measure work. What it does count exactly is **CPU time**: `durableObjectsPeriodicGroups.cpuTime`,
  the billed CPU of the one Auth object, reported once per ≈ 60 s period while it is active, unsampled. So B1 measures
  each operation as **Auth DO CPU per operation**:
  - each periodic event inside a step (overlap ≥ 30 s; an event's period ends at the next event's stamp) is one
    sample: its CPU divided by the operations completed in it (rate × overlap × the step's served fraction); the
    step's value is the median of its samples, with their range. Nothing is subtracted for background: the idle
    minutes produced no event of their own (an Auth DO with nothing to do does not run);
  - the samples are mean CPU per operation, everything the object did included (Better Auth's routing, the triggers,
    SQLite, the RPC), unlike R7's per-invocation p50;
  - **C** is in the same unit, measured the same way: the Auth DO's CPU-seconds per second in the ramp step where it
    stopped keeping up (served < 95 % of the offered load). C is a measured CPU-s/s, not 1: the rest of a saturated
    DO's second goes to what CPU does not count (storage I/O, the input gate, the RPC's own transport);
  - **Q2's rule is unit-free.** B and C are both CPU-s/s, so B ≤ C / 2 asks the same question as the note's DO-s/s
    budget. Converting to the note's unit, one operation holds the DO for t_cpu / C DO-seconds; that is t_eff below,
    and k = t_eff / the note's estimate.
  - Client latency (agent wall clock, request sent to body read) gives p50 and p99 per step.
  - Rows written and read per operation come from the same events.
- **t_gs under Q12.** With `/get-session` in the Worker, the DO keeps only the limiter's `consume` for it (note §1). B1
  isolates the `consume`: `okL` − `ok`, the same request with and without one limited rule.
- **The ramp (C).** The full mix of Q2 in its proportions per unit u: `gs` 464·u/s, `si` 46.4·u, `su` 4.8·u, `lk`
  464·u, `r` 116·u (the note's 116 : 11.6 : 1.2 : 116 at f = 4 for the peak-scaled terms, and the reconfirmations at
  116·u), u = 0.1, 0.2, 0.3, … one minute each. It stops at the first step that serves < 95 % of its offered load or
  has more than 1 % errors (`gs` p50 over 5 × the first step's is a guard only).

## Results

### Per-operation Auth DO CPU

Auth DO CPU per operation in ms: the median of the step's minutes, with their range. Client latency p50 / p99 in
ms. "Change" is 1M against 50k.

| Operation | 10k | 50k | 1M | Change | p50 / p99 at 10k | at 50k | at 1M |
|---|---|---|---|---|---|---|---|
| t_gs, `/get-session` (a grant each) | 2.81 [2.71–2.96] | 2.86 [2.81–2.88] | **3.14** [3.06–3.23] | +10 % | 47.5 / 77.5 | 52.5 / 84.5 | 52.5 / 83.5 |
| t_r, DO-path refresh `/token` (a grant each) | 2.79 [2.65–2.86] | 3.04 [2.96–3.09] | **3.18** [3.08–3.37] | +5 % | 31.5 / 67.5 | 40.5 / 76.5 | 51.5 / 83.5 |
| t_si, sign-in (2 DO calls) | 2.74 [2.70–2.79] | 3.10 [2.83–3.39] | **3.67** [3.55–3.94] | +19 % | 205.5 / 292.5 | 215.5 / 374.5 | 210.5 / 284.5 |
| t_su, sign-up (2 DO calls) | 3.99 [3.91–4.41] | 4.16 [4.09–4.67] | **5.18** [4.97–5.97] | **+25 %** | 216.5 / 339.5 | 239.5 / 604.5 | 259.5 / 372.5 |
| t_se, `sensitive` check, real path (`se`) | 0.248 [0.243–0.263] | 0.289 [0.275–0.298] | **0.321** [0.304–0.337] | +11 % | 59.5 / 117.5 | 55.5 / 123.5 | 54.5 / 108.5 |
| `lookupSession` alone (`lk`) | 0.240 [0.236–0.246] | 0.283 [0.279–0.285] | 0.360 [0.308–0.422] | +27 % | 25.5 / 48.5 | 28.5 / 54.5 | 41.5 / 61.5 |
| `/ok` with one `consume` (`okL`) | 1.239 | 1.297 | 1.402 | +8 % | 59.5 / 92.5 | 54.5 / 106.5 | 46.5 / 82.5 |
| `/ok` (`ok`) | 0.976 | 0.879 | 1.049 | +19 % | 27.5 / 59.5 | 37.5 / 64.5 | 34.5 / 63.5 |
| **limiter `consume`** (`okL` − `ok`) | 0.263 | 0.418 | **0.353** | −16 % | | | |
| **C, CPU-s/s at saturation** | 0.709 (u = 0.4) | 0.694 (u = 0.4) | **0.614** (u = 0.3) | −12 % | | | |

- **0 errors in every step at every point.** Skipped requests (an agent at 6 in flight): 965 of 23,004 in the 50k
  `okL` step and 3 of 88,500 in the 1M `se` step, none elsewhere. Every `/get-session` and `/token` carried a
  grant: 13,800 of 13,800 per step at 10k and 50k, 35,400 of 35,400 at 1M.
- **Invocations per operation** (the sampled invocation dataset): 1.00 for `/get-session`, `/token`, `lookupSession`
  and `/ok`; 2.00 for sign-in and sign-up, so both make two DO calls.
- **Rows per operation**, from the same events:

  | Operation | Rows written | Rows read |
  |---|---|---|
  | `/get-session` | 0 | 16 |
  | `/token` | 0 | 15 |
  | sign-in | 9, plus ≈ 3 deferred (below) | 7 |
  | sign-up | 22, plus ≈ 3 deferred | 16 |
  | `lookupSession` | 0 | 2 |
  | `/ok` with one `consume` | 4.8–5.2, some of it earlier steps' deferred rows | 1.8–2.2 |

  The limiter's buckets are the deferred rows. Every sign-in and sign-up came from a new client address, so it
  created a `rateLimit` bucket. Better Auth deletes expired buckets (`DELETE … WHERE lastRequest < ?`,
  `packages/auth/src/ddl.ts:133`) only when an existing bucket's window restarts. The steps' buckets were deleted later,
  in bulk, by the next request that restarted a window. Two examples: 9,755 rows at 17:10:16, and the `okL` steps.
  That is ≈ 3 more rows per bucket, with its two index entries. Their CPU is small: 196 ms for those 9,755 rows.

### The ramps (C)

Q2's mix per unit u, one minute per step (`gs` 464·u/s, `si` 46.4·u, `su` 4.8·u, `lk` 464·u, `r` 116·u). Auth DO
CPU-s/s over the step's load, served / offered operations per second, and `/get-session`'s p50:

| u | 10k | 50k | 1M |
|---|---|---|---|
| 0.1 | 0.189 CPU-s/s, 109.6 / 109.6, 46.5 ms | 0.219, 109.6 / 109.6, 47.5 ms | 0.225, 109.4 / 109.6, 53.5 ms |
| 0.2 | 0.386, 219.3 / 219.3, 55.5 ms | 0.379, 219.3 / 219.3, 54.5 ms | 0.418, 219.3 / 219.3, 68.5 ms |
| 0.3 | 0.571, 326.4 / 328.7, 84.5 ms | 0.575, 325.6 / 328.7, 83.5 ms | **0.614, 309.3 / 328.7 (94.1 %), 115.5 ms: saturated** |
| 0.4 | **0.709, 373.4 / 438.4 (85.2 %), 228.5 ms: saturated** | **0.694, 379.9 / 438.4 (86.6 %), 226.5 ms: saturated** | |

- **What saturates is not the CPU.** The DO stops keeping up at 0.61–0.71 CPU-s/s. Its `activeTime` reads
  0.99–1.0 s/s from u = 0.2, when it still has plenty of headroom, so it counts time with a request in flight, not
  work. The rest of a saturated second is what CPU does not count: storage reads and writes, the input and output
  gates, the RPC transport.
- **The 1M step that saturated served 94.1 %, just under the 95 % threshold.** If 1M's real capacity is nearer 50k's
  0.69, the 1M margin below shrinks from 3.5× (1.06 / 0.307) to 3.1× (1.06 / 0.347). The verdict is the same.
- **The first pass of the 10k ramp** stopped at u = 0.2 on a latency rule (`gs` p50 over 2× the first step's), at
  0.39 CPU-s/s. Its first step had happened to land on fast colos (33.5 ms against 46.5 ms in the re-run). That rule
  measures a latency knee, not the DO's capacity, so it was replaced by the throughput rule above and the ramp re-run
  (`evidence/auth-b1.json`, `repeats.p10k_rampPass1`).

## Analysis

### Q2's switch rule

B = 116 · t_r + 0.02 + f · (116 · t_gs + 11.6 · t_si + 1.2 · t_su + 116 · t_se), in CPU-s/s, against C / 2 in the
same unit. Q12 makes t_gs the limiter's `consume` alone. The note's t_si and t_su (§1: ≈ 7.9 and 7.9–8.6 ms) include
the session's first grant, which a client gets on its first `/token` or `/get-session` after signing in or up. The
measured requests do not include it, so the main rows add one t_r to each. The "bare" rows leave it out.

| Point | C / 2 | B, f = 4 | B, f = 2 | **B, f = 4, Q12** | B, f = 2, Q12 | bare B, f = 4, Q12 | bare B, f = 2, Q12 | Verdict |
|---|---|---|---|---|---|---|---|---|
| 10k | 0.355 | 2.05 | 1.20 | **0.87** | 0.61 | 0.73 | 0.54 | (i) |
| 50k | 0.347 | 2.15 | 1.26 | **1.02** | 0.70 | 0.87 | 0.62 | (i) |
| **1M** | **0.307** | 2.35 | 1.37 | **1.06** | 0.73 | 0.90 | 0.64 | **(i)** |

**The arithmetic at 1M**, f = 4, with Q12 (t in seconds):

- 116 · t_r = 116 × 0.003183 = **0.369** (reconfirmations, not scaled by f)
- \+ 0.02 (feed, keys, spill)
- \+ 4 × (116 × 0.000353 (`consume`) + 11.6 × (0.003671 + 0.003183) + 1.2 × (0.005177 + 0.003183) + 116 × 0.000321)
  = 4 × (0.0409 + 0.0795 + 0.0100 + 0.0372) = 4 × 0.1677 = **0.671**
- **B = 1.060 > C / 2 = 0.614 / 2 = 0.307**: 3.5× over the budget. Without Q12, 116 × t_gs = 0.364 replaces 0.041,
  and B = 2.35.

**Robustness.**

- **The reconfirmations alone break the budget.** Their 0.369 + 0.02 = 0.389 is 1.27× C / 2 = 0.307 before any
  peak-scaled term. So (ii) fails at the #217 target for any f ≥ 0, with or without Q12.
- **The envelope points agree.** Q14's one-sided rule lets 10k and 50k confirm (i), and they do: 0.87 against
  0.355 (2.5×) and 1.02 against 0.347 (2.9×). B1 at 1M can only choose (ii) if its numbers are lower, and they are
  higher.
- **Every variant gives (i).** f = 2, the bare definitions, 50k's C at 1M: the smallest ratio of B to C / 2 at 1M
  is 1.9× (bare, f = 2, with Q12, the table's last B column, against 50k's C: 0.643 / 0.347; against 1M's own C,
  0.643 / 0.307 = 2.1×), and 1.5× at 10k (bare, f = 2, with Q12: 0.535 / 0.355).
- **Against any C a single object can reach.** One Durable Object runs one thread, so C ≤ 1 CPU-s/s and C / 2 ≤ 0.5.
  The smallest B at 1M, 0.643, is still 1.29× that bound, and the main reading, 1.06, is 2.1×.

### Against the note's estimates (k)

One operation holds the DO for t_cpu / C DO-seconds: C CPU-seconds fill one DO-second at saturation. That is the
note's unit, R7's 390 refreshes/s ≈ 1 DO-s/s. k is the measured value over §1's estimate:

| Operation | Note (§1) | t_eff at 10k | at 50k | at 1M | k at 10k | k at 50k | k at 1M |
|---|---|---|---|---|---|---|---|
| `/get-session` | 2.9 ms (2.56 + a 0.34 `consume`) | 3.97 | 4.12 | 5.11 | 1.37 | 1.42 | **1.76** |
| DO-path refresh | 2.56 ms | 3.93 | 4.39 | 5.18 | 1.54 | 1.71 | **2.03** |
| sign-in, first grant included | 7.9 ms | 7.80 | 8.85 | 11.16 | 0.99 | 1.12 | **1.41** |
| sign-up, first grant included | 7.9 ms at N = 1 (8.6 with a directory shard) | 9.56 | 10.37 | 13.62 | 1.21 | 1.31 | **1.72** |
| `sensitive` check | 0.34 ms | 0.35 | 0.42 | 0.52 | 1.03 | 1.22 | **1.54** |
| limiter `consume` | 0.34 ms | 0.37 | 0.60 | 0.58 | 1.09 | 1.77 | **1.69** |

- At 10k the estimates hold for sign-in and the `sensitive` check and are 1.1–1.5× low for the rest (k = 0.99–1.54).
  At 1M every operation costs 1.4–2.0× the estimate.
- Q2's margin needed the opposite for (ii): costs about 2.1× **lower** than estimated with Q12, 4.6× without. In the
  note's unit, B at 1M is 1.73 DO-s/s with Q12 (the note's 1.04 at k = 1) and 3.83 without (the note's 2.23).
- The note's 2.9 ms for `/get-session` includes a `consume` that does not happen on `main` (see "Ill-defined
  points, as decided", 6). The measured `/get-session` is a grant-issuing session read, which costs what a refresh
  costs: 3.14 against 3.18 ms CPU at 1M.

### Against R7

| | R7 (2026-12-06: limiter off, no (b), 201 users) | B1 (limiter on, (b) on) |
|---|---|---|
| Refresh, Auth DO CPU | 1.4–1.6 ms (p50 of sampled invocations) | 2.79 / 3.04 / 3.18 ms (mean, billed) at 10k / 50k / 1M |
| Refresh-only ceiling | ≈ 390/s, measured | ≈ 250 / 230 / 190 per s, implied (C / t_r) |
| `sensitive` check | 0.15–0.21 ms | 0.25 / 0.29 / 0.32 ms |
| Sign-up | 2.8 ms CPU p50, 1 call; ≈ 17 rows | 4.0 / 4.2 / 5.2 ms, 2 calls; 22 rows (+ 3 deferred) |
| Sign-in | 1.3–1.5 ms per call, 2 calls | 2.7 / 3.1 / 3.7 ms for both calls; 9 rows (+ 3 deferred) |

The statistics differ: R7 used the per-invocation p50 of a sampled dataset, B1 the billed mean, which includes
everything. With slice (b) on, each refresh also builds and MACs its grant and runs the final check. The limiter adds
a `consume` to every sign-in and sign-up. The implied ceilings come from the mixed-load C, not from a refresh-only
ramp. Still, both point the same way: the per-operation cost on today's path with (b) and the limiter on is well
above R7's numbers.

### Confidence and biases

- **Noise.** A step's per-minute samples stay within ±10 % of its median, apart from two 1M steps: `lk` (±16 %)
  and one sign-up minute (+15 %). The verdict's margin is 3.5×, far more than any spread seen here.
- **Cold pages.** Users were drawn uniformly from the whole table. Ids and tokens are HMAC-derived, so random, and the
  B-tree pages are as an organic table's. At 1M the session table and its indexes do not fit the DO's cache, and a
  uniform draw touches cold pages. Real traffic is skewed toward recently active users, so 1M's t_gs, t_r and t_se
  may read high against production. That bias works against (i) only if real costs were ≥ 3.5× lower, far more than
  the 10k-to-1M difference (≈ 1.1–1.3×). One exception reads the other way: the 1M `r` step requested the same
  users as the 1M `gs` step (see "The review's findings, checked against the run", 1), so its pages may have been
  warm, which can only make t_r read low.
- **Warm pages.** The 10k and 50k points ran on a DO that had just been seeded or redeployed, with tables that fit
  in memory: the envelope's known optimism (Q14).
- **CPU as DO time.** C and B are in the same unit, so the rule does not depend on how CPU maps to wall time. Only
  the k factors do, and they use the measured C.
- **Mix.** The ramp's `sensitive` part was `lookupSession` alone, not the full JWT path, which costs the same at the
  DO (0.248 vs. 0.240 at 10k). The ramp had no `consume` for `/get-session`, as on `main`.

## Ill-defined points, as decided (D-64)

B1 found six points that Appendix B and Q2 leave open. The manager accepted verdict (i) as D-64 on #250 and decided
each point as below; the note records them in Appendix B, "B1 as run".

1. **The 10M-user run is not triggered.** Appendix B triggers it only on t_gs or t_se rising over 20 % against 50k.
   t_gs rose 10 %, and t_se 11 % on the real `sensitive` path (`se`: the JWT verified by an app shard, then the Auth
   DO's `lookupSession` over RPC). **The real path is the measure that counts.** The isolated `lookupSession` call
   (`lk`, +27 %, with its 1M samples spread over ±16 %) is a component microbenchmark, reported for information only.
2. **t_su +25 % has no consequence.** It exceeds Appendix B's expected "within 20 %", but Q2's switch rule uses B1's
   numbers whatever their distance from 50k, and under (i) sign-ups divide across auth shards. It is recorded as a
   measured fact in `docs/PERFORMANCE.md`: the envelope's sign-up cost understates the cost at 1M users.
3. **"DO time" is measured as CPU-s/s.** The platform has no counter for the time a DO is busy: `activeTime` reads
   ≈ 1 s/s whenever a request is in flight, so it measures presence, not work. B1 measures each operation as the Auth
   DO's billed CPU (`durableObjectsPeriodicGroups.cpuTime`, unsampled). **C is the saturation point in the same unit,
   0.61–0.71 CPU-s/s** under the full mix (served < 95 % of the offered load). **B is in CPU-s/s too**, from the
   per-operation CPU, and the rule compares it with C / 2 in CPU-s/s, so it does not depend on how CPU maps to wall
   time. **Appendix B's "until DO time passes 0.9 DO-s/s" is not reachable as CPU**: a saturated DO spends ≈ 30–40 %
   of its second on what CPU does not count (storage I/O, the input and output gates, the RPC transport). §1's
   2.56 ms is wall time at R7's ceiling, so only the k factors, which convert CPU to the note's DO-s/s through the
   measured C, depend on that mapping.
4. **t_si and t_su include the session's first grant.** Appendix B does not say; §1's 7.9 ms does. The reading used
   for the verdict adds one t_r to each (a client gets its first grant on its first `/token` or `/get-session`
   after signing in or up): B = 1.06 at 1M. The bare reading, without it, gives B = 0.90. **Both give (i).**
5. **Rows per seeded user: 12, or 15 with profile sync**, against §18's ≈ 9. Twelve is the user, account and session
   rows with every index, the session `expiresAt` index included; profile sync's journal triggers add 3 (a journal
   row written and deleted per imported user, with its index). B1's seeding at 1M was ≈ 11.4M rows, not ≈ 9M; §18's
   arithmetic and B2's seeding are corrected with this figure. **The limiter's rows per operation**, measured: a
   sign-in writes 9 rows and a sign-up 22, each plus ≈ 3 deferred (its `rateLimit` bucket and two index entries,
   deleted later in bulk when another bucket's window restarts: `packages/auth/src/ddl.ts:133`), and one `consume`
   writes ≈ 5. A `/get-session`, a `/token` and a `sensitive` check write none.
6. **`/get-session` has no `consume` on `main`.** #287 exempts `/get-session`, `/token` and `/ok` from the limiter by
   default (`RATE_LIMIT_EXEMPT_PATHS`, `packages/auth/src/options.ts`). §1 counts a `consume` for every
   `/api/auth/*` request, and Q12 keeps it ("t_gs is the limiter's `consume` alone"). **B counts it anyway, as the
   note does**: t_gs with Q12 = 0.353 ms, the measured `consume`. With t_gs = 0, B at 1M would be 0.90 against
   0.31, still 2.9× over.

The peak factor f stays an assumption (RB5-9). The verdict does not depend on it: see "Robustness".

## The run

- **Attempts.**
  - The first deploy (run `803d09`, 12:22) failed its smoke check: workers.dev was not serving the new Worker yet
    (sign-up 404). The script now waits for 5 straight 200s first.
  - The run `ba0add` (from 12:23) measured 10k, but its sign-up step collided: two agents of a step used the same
    emails, and 690 of 1,380 sign-ups got `USER_ALREADY_EXISTS`. The 10k point was re-run with one email prefix per
    agent. The first pass is kept in `repeats.p10k_firstPass`.
  - Then 50k and 1M were measured.
- **Harness changes during the run** (`harnessChanges` in the JSON, each with its time):
  - **The `sensitive` step's 413.** Every agent was sent all 20,000 JWTs, making one oversized request. Now each agent
    gets a share.
  - **The ramp's stop rule** (see "The ramps").
  - **The budget at 1M.** The margin went from 0.5M to 0.2M under the hard stop after 50k measured 12.00 rows per
    user. 1M's sign-ins and sign-ups ran at half rate and the `/ok` pair at 50/s for 4 minutes, with a budget check
    after every step against the bound of the steps left.
  - **An expired OAuth token** in a budget check: a GraphQL authentication error now forces a fresh one.
  - **The process was restarted five times** to apply these, each time between steps or with the orphaned step left
    to finish first, and once more after a session pause. No measured step mixes two processes. One orphaned 1M `/get-session`
    step ran 17:00–17:10 with nobody collecting it, and was re-run.
  - **The resume skipped the 50k idle minute**, since its window was saved but still ahead (fixed). The idle DO
    reports no events, so nothing depended on it.
- **One debugging user**, `bench-dbg-1@example.com`, was created by hand with curl during attempt 1. Synthetic, like
  the others.

### The review's findings, checked against the run

Mira's review of the harness (PR #352) raised nine ways the harness could have changed a measured number. Each is
checked here against the evidence: the log, `deploys`, `resumes`, `harnessChanges`, the per-step counts and windows.
One happened (1), with no effect on the verdict. Every one is fixed in the code, for B3 and later runs.

1. **Agents drawing the same users.** Every task had its own seed (`agentSeq × 2654435761 mod 2³²`), so the agent's
   default `seed ?? 1` was never used and no two agents of a step drew the same users. But `agentSeq` restarted at 0
   in every process, so the first step after a restart reused the seeds of the previous process's first step. Among
   the kept steps:
   - **The 1M `r` step**, the first of the 17:22 process, reused the seeds of **the 1M `gs` step**, the first of the
     17:10 process: five agents each, 1M users, 12/s each. So it requested the same 35,400 users in the same order,
     12 minutes after `gs`. Their pages may still have been warm, which can only make the measured t_r read low. B
     grows with t_r, so the true B is at least the measured 1.06, and (i) holds a fortiori. For scale: had t_r risen
     from 50k as much as `/get-session` (+10 %, 3.35 ms), B would be 1.09; as much as `lookupSession` alone (+27 %,
     3.87 ms), 1.17. The measured rise is +5 %. At 1M t_r and t_gs agree within 1.3 % (3.18 and 3.14 ms), as at 10k
     (2.79 and 2.81).
   - The 10k ramp (15:07 process) reused some seeds of the 10k `gs`–`lk` steps (13:01 process). At 10k every table
     fits in the DO's memory, and the ramp gives C, not a per-operation time.
   - No other kept step shares a seed: 50k ran in one process, and the 1M ramp's agents came after 38 others in
     theirs.

   *Fix:* a fresh random 32-bit seed per task, recorded per step (`seeds`); the agent refuses a task without one.
2. **Measuring on the seeding build.** Profile sync was off from 15:17:38 to 15:27:15 and from 16:20:41 to 16:38:39
   (`deploys`). None of the 42 measured windows overlaps either span, and each seeding redeployed with sync on before
   its point was measured. *Fix:* the deployed mode is saved in the state and restored before a point is measured.
3. **A resume discarding ramp rows.** One resume interrupted a ramp: the 15:07 restart that changed the stop rule, on
   purpose. The 10k ramp's first pass (u = 0.1 and 0.2) was re-run under the new rule and kept in
   `repeats.p10k_rampPass1`. The 50k and 1M ramps each ran in one process. *Fix:* a resumed point keeps its ramp rows
   and does not re-run a finished ramp.
4. **The ramp's error rate without skipped requests.** Skipped requests were not ignored: `served` = ok / offered
   counts them as unserved, and that rule stopped every ramp. The two definitions did differ, though. Every request
   ends ok, failed or skipped, so "(failed + skipped) / offered > 1 %" is "served < 99 %". The steps before each stop
   served 99.29 % (10k, u = 0.3), 99.06 % (50k, u = 0.3) and 100 % (1M, u = 0.2), so no ramp would have stopped
   earlier, and C is unchanged. Failed requests were 0 in every ramp step. *Fix:* one definition everywhere:
   `errorRate` = failed / offered, plus `skipRate`, with `served` counting both as unserved.
5. **Requests outliving the step's window.** The last agent of every step ended at most 1.96 s after the step's end
   (10k, u = 0.4, `gs`); every other within 0.3 s. Fixed steps end at :55 and ramp steps at :58, so every completion
   stayed in its own minute, and the minute after each step was idle. *Fix:* in-flight requests are aborted 2 s
   after the end and counted as `late`, not served.
6. **`mint` read before the agents finished.** `mint` runs inline in the agent, and `/start` answers with its JWTs.
   The log shows 20,000 of 20,000 minted at every point (13:30, 14:45, 15:55 and 18:08). *Fix:* each agent's answer
   is checked to carry one JWT entry per id before any is read.
7. **Fractional per-agent rates.** The agent sends request k at start + k · 1000 / rate, so a fractional rate is
   honoured exactly, and the shares sum to the step's rate. Every step offered rate × duration: for example
   46.4/s × 56 s = 2,598 → 2,600 offered over 4 agents, and 8/s × 590 s = 4,720 → 4,720. *Fix:* documented in
   `split`, which keeps the exact shares (rounding them would change the load).
8. **Skipped requests: the agents or the target?** An agent skips a tick only when it already has 6 requests in
   flight, that is, when its requests take longer than 6 / its rate: 400–520 ms at the ramp's 11.6–15/s per agent,
   1.5–2 s for sign-in and sign-up agents. Its own work per request is one HMAC and one fetch, at ≤ 15/s. Several
   things point to the target:
   - The ramps skip more than a handful (7 of 6,136 at 1M, u = 0.1) only from u = 0.3, when the p99 of `gs`, `lk`
     and `r` rose to 450–620 ms (85–290 ms at u ≤ 0.2).
   - At the 10k stop step, 33 % more offered load raised the served rate 14 % (326 → 373/s) and the DO's CPU-s/s
     24 %, with `activeTime` pinned at 1 s/s.
   - The 50k `okL` step's 965 skips fell in its first two minutes (604, then 359), right after that point's sign-ins
     and sign-ups had left ≈ 4,800 expired limiter buckets for the next window restart to delete in bulk (the
     deferred prune, "Rows per operation"). That is a stall at the DO.

   The per-operation times divide CPU by served operations, so skips do not bias them. One indirect effect: 50k's
   `okL` CPU includes that prune, which is why its `consume` (0.418 ms) reads above 10k's and 1M's. B uses 1M's 0.353;
   with 10k's 0.263 it would be 1.02, still (i).

   Even if every skip had been the agents' fault, C would barely move. Counting the 1M stop step's skipped requests as
   served would scale its CPU by at most 18,409 / 17,321, giving C = 0.652, C / 2 = 0.326 and B / (C / 2) = 3.25. No
   C at all can give (ii) ("Robustness": C ≤ 1 CPU-s/s). *Fix:* the agent also counts the ticks it sends over 50 ms
   late (`lagged`, the agent-side cause), and a step with more than 1 % of them is refused as measuring the load
   generator.
9. **Sign-up emails colliding after a restart.** The emails were `bench-<run>-su<users>-<agent>-<k>`, and agent names
   restart at `a0` in every process. A collision is a failed request (422 `USER_ALREADY_EXISTS`). Every kept sign-up
   step had 0 failures: the three fixed steps and the twelve ramp ones. The only collision was the first 10k pass's
   (two agents of one step; 690 of 1,380), discarded and re-run. The 10k ramp's re-run after the 15:07 restart
   happened to give its sign-up agent another name (`a6`, not `a34`). *Fix:* the prefix also carries a random
   per-process nonce.

**Harness fixes with no effect on the numbers** (also from the review):
- A hard stop now leaves the deployment up unless `destroy` was asked for (`analytics destroy` reads the counters and
  tears down; a raised cap can `resume`). It records where it stopped, waits for any armed step's agents to finish,
  and exits non-zero (2; other failures 1). The default `run destroy` still tears down.
- An agent disarms its task even if writing its result fails, so a retried alarm cannot replay a step. The
  orchestrator refuses a step with a missing or failed agent.
- A heavy lock without a pid file is never removed (its holder may not have written it yet); the script waits and
  says so.
- `opsPerSec` divides by the agents' measured window.
- The local project is kept when `ember destroy` failed.
- Seeded ids and tokens take bytes below 248 only (rejection sampling), so each character is uniform over 62. The
  old `byte % 62` gave the first 8 characters 5/256 each instead of 4/256. That never mattered to the measurements:
  tokens are unique opaque keys, and B-tree leaves split by key count, not key value. So a uniform draw of users
  touched the same number of pages either way.

## Cost

All counts are Cloudflare's own (GraphQL, `durableObjectsPeriodicGroups` for rows, the invocation and Worker datasets
for requests). They were read before the teardown, over the whole session from the first deploy (12:21) to the end
(18:40), attempts included.

| Item | Measured | Price (PLAN §18, as if no allowance were left) | Cost |
|---|---|---|---|
| DO rows written | **12,718,841** | $1 per million | $12.72 |
| DO requests | 1,138,823 | $0.15 per million | $0.17 |
| DO duration | 101,148 s of `activeTime`, summed over every object of the deployment's DO namespaces (below) ≈ 12,644 GB-s at 128 MB | $12.50 per million GB-s | $0.16 |
| Worker requests | 943,860 | $0.30 per million | $0.28 |
| DO rows read | 10,166,784 | $0.001 per million | < $0.01 |
| Storage | under 1 GB for about 2 hours | $0.20 per GB-month | < $0.01 |
| **Total** | | | **≈ $13.34** |

- **DO duration, by namespace** (over the measured windows, `analytics.authPerMinute` and `otherNamespaces`): the
  load generator's agents 88,691 s (up to 39 objects at once, each active for its whole step), the Auth DO 9,039 s,
  the app shards 3,414 s, System under 1 s. The sum is over objects, so it exceeds the run's ≈ 22,700 s of wall time;
  the one Auth object was active for 9,039 s of it.
- **Rows written, by phase:**
  - seeding: 150,000 (0 → 10k, journal triggers on) + 480,000 (→ 50k) + 11,400,000 (→ 1M) = 12.03M;
  - everything else: ≈ 0.69M. That covers the measured traffic (the sign-ins, sign-ups and `consume`s, whose rows are
    above), the 10k first pass, the ramps, the smoke checks and the sample checks.
- **The hard stop** (13M rows or $15) was checked from the counters before and during every seeding, after every
  point, and after every 1M step. When the counters lagged, the rows the run knew it had written served as a floor.
  The highest projection was 12.74M, at the checks before and after seeding to 1M; the run ended at 12.72M.

## Teardown

At 18:40–18:41 the script read the analytics, then ran `ember destroy` (the CLI's `destroy()`), which deleted the
Worker `ember-bench-auth-b1` and its three DO namespaces. It then deleted the load generator
`ember-bench-auth-b1-loadgen` and listed the account's resources:

| Resource | `ember-bench-*` before | `ember-bench-*` after | Account total after |
|---|---|---|---|
| Workers | `ember-bench-auth-b1`, `ember-bench-auth-b1-loadgen` | none | 27 |
| DO namespaces | `…-b1_Auth`, `…-b1_Shard`, `…-b1_System`, `…-loadgen_Agent` | none | 17 |
| D1 databases | none | none | 6 |
| KV namespaces | none | none | 2 |
| R2 buckets | none | none | 9 |
| Queues | none | none | 6 |

- **The script's verdict.** Log line at 18:41:15: "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1
  database, KV namespace or DO namespace remains".
- **A second, independent listing** a few minutes later gave the same counts and no `ember-bench-*` name: Workers 27,
  DO namespaces 17, D1 6, KV 2, R2 9, Queues 6.
- **Analytics Engine.** The only `ember-bench` dataset is `ember_bench_metrics`, the shared bench dataset R7 and
  earlier runs write to. B1 did not create it. Datasets have no delete API; their rows expire after 3 months.

## Files

- [`scripts/auth-b1.ts`](scripts/auth-b1.ts): the run (deploy, seed, steps, budget, analytics, teardown).
- [`scripts/auth-b1-analyze.ts`](scripts/auth-b1-analyze.ts): offline analysis, from `evidence/auth-b1.json` to
  `evidence/auth-b1-analysis.json`.
- [`auth-b1/shim.ts`](auth-b1/shim.ts): the bench-only entry described in "Setup".
- [`workers/authgen-b1.js`](workers/authgen-b1.js): the open-loop load generator.
- [`evidence/auth-b1.json`](evidence/auth-b1.json): every step, every budget check, the Auth DO's periodic events
  (CPU, rows, per ≈ 60 s), the sampled invocations per minute, the windows, the seeding, the harness changes and the
  repeats.
- [`evidence/auth-b1-analysis.json`](evidence/auth-b1-analysis.json): the tables above.
- [`evidence/auth-b1-log.txt`](evidence/auth-b1-log.txt): the log, redacted (account, tokens, keys, password).
