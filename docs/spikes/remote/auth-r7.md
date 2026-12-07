# Auth on today's path: R7 re-measured, and the single Auth DO's ceilings (issue #217, slice a)

Run on 2026-12-06 between 23:15 and 23:26 UTC on the FreeCorps account (`<ACCOUNT_ID>`), against
`https://ember-bench-auth-r7.<subdomain>.workers.dev`. Every resource was named `ember-bench-*` and deleted at the
end (see "Teardown").

R7 (`RESULTS.md`, 2026-11-04) measured a copy of Better Auth before `packages/auth/src/password.ts` moved password
hashing into the Worker ahead of the DO transaction. This run measures the real `@freecorps/ember-auth` path of today:
R7 at its documented size, and the throughput of the one `Auth` Durable Object for the two calls every signed-in client
keeps making, JWT refresh and `sensitive` session checks. Loads beyond the bench envelope are written up in
[#283 "Remote scale proofs"](https://github.com/freecorps/ember/issues/283), not run.

**Headline.**

- **Sign-up is no longer serialized by the Auth DO.** 200 sign-ups at concurrency 20: 74 ops/s, p50 187 ms, 0 errors.
  Sign-in: 67 ops/s, p50 216 ms. On 2026-11-04 these were 6.5/s and 39/s.
- **One Auth DO tops out at about 390 JWT refreshes/s.** Throughput stays at 390/s from c = 50 to c = 100 while p50
  doubles. The bound is the single Auth DO; its measured CPU is about 57–75 % of its time at that rate.
- **`sensitive` checks over HTTP did not saturate.** They reached about 1,200/s at c = 100 with p50 flat at 75–81 ms. The Auth
  DO spends about 0.15 ms of CPU on each.
- **Better Auth's rate limiter was off.** It is off in every deployed Ember app today. This is a bug, filed as
  [#285](https://github.com/freecorps/ember/issues/285). All numbers here are without its per-request row write.

## Setup

- **Target.** The script writes a real Ember project with `ember init --auth` (project `bench-auth`, env `r7`, so the
  Worker is `ember-bench-auth-r7`) and deploys it with the CLI's own `deploy()`, i.e. `ember deploy`:
  - `registry: false` (no D1);
  - metrics on (Analytics Engine dataset `ember_bench_metrics`).

  The deploy created the `Shard`, `System` and `Auth` DO classes. It also generated `EMBER_AUTH_SECRET` and embedded
  the JWKS (1 key). It took 11.6 s, with a 1,484 KiB bundle (main module 48.7 KiB + 42 chunks).
- **What the sample was given.** The sample's `auth.config.ts` (`emailAndPassword`, `organization()`), `users.ts` and
  profile sync are unchanged. On top of them:
  - **a shard kind `u`** (`locationHint: "enam"`), with a `hits` table;
  - **`bench:touch`**, a `sensitive: true` mutation that writes one row in the caller's shard;
  - **one auth setting**, `advanced.ipAddress.ipAddressHeaders: ["x-bench-ip"]`. Better Auth then reads the client's
    IP from a header the load agents set, so each synthetic client is a distinct client to its per-IP rate limit, as
    real clients are, instead of all sharing the load generator's few egress addresses. It turned out not to matter:
    the limiter is off (see "Better Auth's rate limiter is off").
- **Password hashing.** Today's default: Better Auth's scrypt (`@better-auth/utils` 0.5.1, native `node:crypto`
  scrypt, N = 16384, r = 16, p = 1, dkLen = 64). `password.ts` runs it in the Worker:
  - a sign-up is hashed before the request reaches the DO;
  - a sign-in reads the stored hash (`Auth.credentialHash`) and verifies it in the Worker;
  - the DO then runs Better Auth with the precomputed `PasswordPlan`.
- **Load generator.** [`workers/authgen.js`](workers/authgen.js), deployed as `ember-bench-auth-loadgen`, reuses
  `loadgen.js`'s pattern:
  - each client is a Durable Object agent (`locationHint: "enam"`) that drives the target over its public
    workers.dev URL, so the laptop's link bounds nothing;
  - **concurrency c = c agents, each running one client loop.** A Worker invocation holds at most 6 open connections,
    so c loops in one agent would not be c concurrent clients;
  - the agents ran in ATL, EWR, IAD, MIA and ORD. The `Auth` DO ran in **EWR**, and the user shards in ATL, EWR, IAD,
    MIA and ORD (Cloudflare's `coloCode`);
  - a probe of 1,200 sequential `GET /health` from one agent hit no subrequest limit.
- **Users.** 200 synthetic users (`bench-<run>-<i>@example.com`, random 24-character passwords), plus one smoke user.
  Each user's sign-up and sign-in carried its own client address from 198.18.0.0/15 (RFC 2544). Passwords, session
  tokens and JWTs lived only in the script's memory and the agents'; none were written to disk or logged.
- **Steps.** Each step started 5 s into its own minute, so Cloudflare's per-minute counters separate the steps. All the
  agents of a step started together (`startAt`). In order:
  1. **R7.** Sign-up of the 200 users at c = 20 (each agent signs up 10 users, one after the other), then sign-in of
     the same 200 at c = 20, keeping the session tokens.
  2. **Baseline.** 50 sequential `GET /api/auth/ok` from one agent: the Worker → Auth DO round trip with no work.
  3. **JWT refresh.** `GET /api/auth/token` with `Authorization: Bearer <session token>`, the endpoint the clients use
     to get a fresh 5-minute JWT (`packages/react-native/src/auth.ts`). Run at c = 20, 50 and 100 for 20 s each.
     - Every agent cycles through all 200 sessions from its own offset.
     - Each request comes from one of 1,000 client addresses (198.19.0.0/22).
     - A request counts as OK on a 200 carrying a 3-part JWT.
  4. **`sensitive` checks.** First, one JWT per session (`/token`) and one untimed call per user shard (first contact
     of 200 shards `u:0` … `u:199`). Then `POST /api/mutation` of `bench:touch` with `Authorization: Bearer <JWT>`,
     run at c = 20, 50 and 100 for 20 s each, every agent cycling through the 200 users and their 200 shards.
     - The Worker verifies the JWT and, because the function is `sensitive`, looks the session up in the Auth DO by
       its `sid` (`Auth.lookupSession`) before the shard runs the mutation.
     - The Auth DO is the only resource every call shares.
  5. **Stop rule.** A ramp stops at the first step whose p50 is more than twice the previous step's, or whose errors
     exceed 1 %.
- **Envelope.** R7 at 200 / c = 20; refresh and sensitive at 3 steps of 20 s, at most 100 concurrent; 201 users; a
  hard cap of 40,000 requests per step. The pre-run estimate (in the log) was ≤ 240,000 timed requests and ≤ ~0.6M DO
  rows written.
- **Clocks and counters.**
  - Latencies are the agents' wall clocks, from request sent to body read.
  - "Steady rate" is the median of Cloudflare's per-second Worker request counts over the step (first and last
    second dropped).
  - CPU comes from Cloudflare's GraphQL analytics: `workersInvocationsAdaptive` for the Worker,
    `durableObjectsInvocationsAdaptiveGroups` and `durableObjectsPeriodicGroups` for the DOs.
  - **GraphQL counts are estimates.** These datasets are sampled, as in `queues-burst.md`. That covers the per-second
    steady rates, which is why c = 20's 332/s differs from the agents' exact 346.6/s, and the `__unknown__` totals.
  - **Two reads.** The analytics were read twice after the teardown, at 23:38 and at 23:41. The Worker figures are
    identical in both. The DO invocation quantiles differ, so the tables give DO values as the range over both reads.
    The JSON holds the 23:41 read in `analytics.steps` and the 23:38 read in `analytics.stepsRead2338` (also in the
    log, lines 57–66).
- **Raw numbers.** [`evidence/auth-r7.json`](evidence/auth-r7.json); the log is
  [`evidence/auth-r7-log.txt`](evidence/auth-r7-log.txt). Account id, subdomain, admin token and emails are redacted,
  and no token or JWT is in either.

### Reproduce

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r7.ts
# or: dry (local codegen + bundle, no Cloudflare write) | run | destroy | analytics
```

- **Token.** The script first drops `CLOUDFLARE_API_TOKEN` from its environment, then resolves a token with the CLI's
  `resolveToken`: `CF_API_TOKEN`, else the wrangler OAuth login. OAuth tokens expire within the hour, so it resolves a
  fresh one before every phase.
- **Harness hardening after the run.** After review, the harness was hardened (PR #286); no measured number depends
  on these changes:
  - the load generator refuses all calls when its token is unset;
  - a sign-in answering 200 without `set-auth-token` counts as a failure;
  - a heavy lock left without a pid file is treated as stale;
  - a step whose agents report no end time gets no negative wall time;
  - an unknown task kind is reported as an agent failure with its name;
  - the script picks the FreeCorps account by name, and refuses to start when the token sees several accounts and not exactly one FreeCorps.
- **Guards.** It refuses any resource not named `ember-bench-*` and any size outside the envelope. It holds the heavy
  lock (`/tmp/ember-heavy.lock`) through the teardown, and tears down in a `finally`.
- **`analytics`.** This phase also works after teardown. Cloudflare then reports the deleted Worker's invocations under
  `scriptName = "__unknown__"`, so the script reads both names. In the run's windows the only other deleted script with
  traffic is the load generator, whose Worker gets one `/run` request per step.

## Results

### R7 at its documented size (200 at c = 20)

| Op | n / c | OK | Errors | CPU exceeded | ops/s | p50 | p95 | p99 | Worker CPU p50 / p99 | Auth DO CPU p50 / p99 |
|---|---|---|---|---|---|---|---|---|---|---|
| sign-up | 200 / 20 | 200 | 0 | 0 | **74.1** | 187 ms | 482 ms | 638 ms | 71.5 / 143 ms | 2.8 / 7.0–8.5 ms per call (1 DO call per sign-up) |
| sign-in | 200 / 20 | 200 | 0 | 0 | **67.2** | 216 ms | 458 ms | 721 ms | 72.1 / 147 ms | 1.3–1.5 / 4.8–10.7 ms per call (2 DO calls per sign-in) |

- **ops/s** = OK ÷ (last response − start): 2.70 s for sign-up, 2.98 s for sign-in.
- **CPU exceeded: 0.** The Worker status was `success` for every invocation, and the DOs' `exceededCpuErrors` was 0.
- **Worker CPU is the scrypt.** p50 71.5–72.1 ms per sign-up or sign-in, against 0.5 ms for a call with no password
  work (baseline). It was 96.5 ms on 2026-11-04 (R7), and is about 36 ms locally.
- **The Auth DO's share is small.**
  - **Sign-up.** One DO call (`Auth.handle`): 2.8 ms of CPU (p50) and 55 ms of wall time (p50). That includes the
    profile-sync outbox: each sign-up then runs `internal.users.sync` in `global:main`.
  - **Sign-in.** Two DO calls, `Auth.credentialHash` (the stored hash, for the Worker to verify) and `Auth.handle`:
    398 Worker subrequests for 199 sign-ins. Per call: 1.3–1.5 ms of CPU (p50), 32–77 ms of wall time (p50). That is
    roughly 3 ms of DO CPU per sign-in.

**Against R7 (2026-11-04).**

| | R7 DO-hash | R7 Worker-hash | **Today** |
|---|---|---|---|
| sign-up, 200 / c = 20 | 10.4/s, p50 1,786 ms | 6.5/s, p50 3,002 ms | **74.1/s, p50 187 ms** |
| sign-in, 200 / c = 20 | 10.7/s, p50 1,739 ms | 39.3/s, p50 441 ms | **67.2/s, p50 216 ms** |
| Worker CPU p50 (hashing) | 0.7 ms (in the DO) | 96.5 ms | 71.5–72.1 ms |

- **Clients differ.** R7 ran from the laptop in Campinas, about 130 ms from the Worker's colo (MIA). This run's
  clients were DO agents in eastern North America. At a fixed concurrency of 20, throughput is about 20 ÷ latency, so
  part of the gain is the shorter round trip.
- **What does not depend on the client is the shape.**
  - On 2026-11-04, Worker-hash sign-up was 6× slower than sign-in (3,002 vs. 441 ms p50). Better Auth's sign-up held
    `ctx.storage.transaction` open across the hash RPC, so the DO served one sign-up at a time.
  - Today sign-up and sign-in cost the same (187 vs. 216 ms p50), and the DO spends 2.8 ms of CPU per sign-up. The
    transaction hold is gone.
- **The bound at R7's size is the client.** At 74 sign-ups/s the DO used about 2.8 ms of CPU and 55 ms of wall time
  per sign-up: about 0.2 s of CPU per second. Each of the 20 clients spent most of its time on the Worker's scrypt and
  the network. The Auth DO is not near its limit.
- **Not measured.** The sign-up or sign-in rate at which the single DO saturates. Its CPU (about 3 ms per sign-up or
  sign-in) suggests a few hundred per second, the same order as a refresh. See #283.

### Baseline: Worker → Auth DO round trip

50 sequential `GET /api/auth/ok` from one agent in MIA: p50 49 ms, p95 51 ms. That is about 45 ms of Worker wall time
(MIA → EWR and back), with 0.5 ms of Worker CPU and 1.0 ms of DO CPU (p50).

### JWT refresh (`GET /api/auth/token`), 20 s per step

| c | OK | Errors | ops/s (agents) | Steady rate (Cloudflare, per s) | p50 | p95 | p99 | Worker CPU p50 / p99 | Auth DO CPU p50 / p99 | Auth DO wall p50 |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 6,943 | 0 | 346.6 | 332 | 62 ms | 91 ms | 167 ms | 0.61 / 1.9 ms | 1.49–1.60 / 7.1–7.2 ms | 46–47 ms |
| 50 | 7,768 | 0 | 387.3 | 391 | 115 ms | 182 ms | 280 ms | 0.54 / 2.0 ms | 1.44–1.45 / 7.7–7.8 ms | 102–103 ms |
| 100 | 7,797 | 0 | 387.2 | 391 | 231 ms | 395 ms | 444 ms | 0.58 / 2.4 ms | 1.41 / 14.3–14.9 ms | 208–210 ms |

DO columns: the range over the 23:38 and 23:41 reads.

- **The stop rule triggered at c = 100**, where p50 reached 231 ms, more than twice c = 50's 115 ms. c = 100 was the
  last planned step, so all three steps ran.
- **The knee is between c = 20 and c = 50.**
  - Going from 20 to 50 clients added 12 % throughput (347 → 387/s) and 85 % latency (62 → 115 ms).
  - Going from 50 to 100 added nothing (387/s both) and doubled the latency.
  - Past the knee, latency is queueing in the DO: its wall p50 tracks the client's (about 102 → 209 ms).
- **Why it saturates at about 390/s.**
  - **Per-invocation CPU.** The Auth DO spends 1.4–1.6 ms of CPU (p50) on a refresh, with a long tail: p99 7–15 ms.
    The refresh verifies the session, then signs the JWT (EdDSA) with a key it decrypts under `EMBER_AUTH_SECRET`.
  - **Per-minute counters.** The 23:38 read of Cloudflare's per-minute counters gave the c = 50 minute 14.8 s of Auth
    DO CPU in 20.0 s of activity: about 1.9 ms per refresh (mean) over 7,800 refreshes, in a single-minute sample. It
    also gave 23,423 rows read (3 per refresh) and 0 rows written.
  - **Conclusion.** The bound is the single Auth DO. At 390/s its measured CPU is about 57 % (1.45 ms p50 × 390) to
    75 % (1.9 ms mean × 390) of its time. SQLite runs synchronously inside the object, so its reads are already in
    that CPU time. What fills the rest of the time is not measured here: awaits, the input gate, the RPC.
  - **Caveat.** The per-minute dataset was not stable for the deleted namespace:
    - the 23:41 read no longer returned the c = 50 minute;
    - the same 23:38 read reported only 628 ms of CPU and 3.6 s of activity for the c = 100 minute, which is
      impossible for about 7,800 refreshes;
    - the evidence keeps both reads (`durableObjectsPerMinuteEarlierRead` = 23:38, `durableObjectsPerMinute` =
      23:41), and the 1.9 ms mean rests on one minute of one read.
- **The Worker is not the bound**: 0.6 ms of CPU per refresh.

### `sensitive` session checks (`POST /api/mutation` of a `sensitive: true` mutation over 200 shards), 20 s per step

| c | OK | Errors | ops/s (agents) | Steady rate (Cloudflare, per s) | p50 | p95 | p99 | Worker CPU p50 / p99 | Auth DO CPU p50 / p99 | Auth DO wall p50 / p99 | Shard CPU p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 5,072 | 0 | 252.3 | 265 | 75 ms | 144 ms | 207 ms | 1.34 / 5.1 ms | 0.20–0.21 / 0.45–0.54 ms | 9–12 / 47 ms | 0.6–0.8 ms |
| 50 | 12,640 | 0 | 603.9 | 633 | 80 ms | 121 ms | 158 ms | 1.32 / 5.3 ms | 0.16 / 0.44 ms | 9–21 / 45–46 ms | 0.6–0.7 ms |
| 100 | 24,361 | 0 | 917.2 | **1,197** | 81 ms | 130 ms | 166 ms | 1.29 / 5.3 ms | 0.15 / 0.39–0.43 ms | 22–24 / 71–73 ms | 0.55–0.62 ms |

DO columns: the range over the 23:38 and 23:41 reads.

- **No saturation within the envelope.**
  - Throughput rose almost linearly with the clients (265 → 633 → 1,197/s), and p50 stayed at 75–81 ms. The ramp
    never triggered its stop rule.
  - At c = 100 Cloudflare counted 1,080–1,340 requests in every second of the step's steady part.
  - The agents' "ops/s" (917) is lower only because the 100 agents started late: about 2 s before the first requests,
    then a ramp of about 4 s (per-second counts 8 → 233 → 529 → 908 → 1,242), about 6 s in all. Each agent then ran its
    full 20 s, so the step's wall time grew to 26.6 s.
- **What a check costs the Auth DO.** `Auth.lookupSession` by session id (one SQL join) takes 0.15–0.21 ms of CPU
  (p50). At that cost the DO's CPU is far from its limit at 1,200/s, and the platform's ~1k req/s soft limit per DO
  (PLAN §18) was passed without errors.
- **Queueing.** The Auth DO's wall p99 per lookup rose from about 46 ms (c = 20, 50) to 71–73 ms at c = 100, and its
  p50 was 22–24 ms there. The p50s at lower concurrency are not consistent across the two reads (9–21 ms), so this is
  at most a hint of contention. The client's p50 did not move.
- **The rest of the call** is the user's shard: one write, 0.6 ms of CPU, 24–45 ms of wall time including the
  durable write.

### Single-Auth-DO ceilings (today's path, rate limiter off)

| Call | Single Auth DO | Bound | Auth DO CPU per call | Needed at 10M connected clients |
|---|---|---|---|---|
| JWT refresh (`/token`) | **≈ 390/s** (saturated from c = 50) | the single Auth DO (CPU ≈ 57–75 % of its time) | 1.4–1.6 ms p50 | ≈ 33,000/s (5-minute TTL): **≈ 85× short** |
| `sensitive` check (`lookupSession`) | **about 1,200/s, unsaturated** at c = 100 | not reached | 0.15–0.21 ms p50 | depends on how many calls are `sensitive` |
| sign-up / sign-in | 67–74/s at c = 20 (client-bound) | not reached | 2.8 ms per sign-up (1 call); 1.3–1.5 ms per call, 2 calls per sign-in | — |

**Coverage.**

- **Only HTTP `sensitive` calls were measured.** Over a WebSocket the Shard re-checks the session itself
  (`packages/runtime/src/shard.ts:4327`), from the Shard instead of the Worker. That path was not measured.
- **Refresh used bearer session tokens.** Cookie clients with Better Auth's `cookieCache` may skip the session read,
  but still pay for the JWT signing in the DO.

## Better Auth's rate limiter is off

The smoke check, from the laptop, ran 4 sign-ins back to back with the same email, password and client IP. All 4
answered 200. Better Auth's rule for `/sign-in*` is 3 per 10 s per IP, so the 4th should have been 429.

- **Why.** Better Auth 1.7.28 enables its limiter only when `NODE_ENV === "production"`
  (`context/create-context.mjs:172`), read at runtime from `globalThis.process.env`. Ember sets neither that nor
  `rateLimit.enabled`:
  - `resolveAuthOptions` sets only `rateLimit.storage` (`packages/auth/src/options.ts:193`);
  - the deploy's `NODE_ENV` define does not reach Better Auth's runtime read (`packages/cli/src/build.ts:667-669`);
  - `ember deploy` uploads no `NODE_ENV` binding.

  PLAN §9 and `packages/auth/README.md` say rate limits live in the Auth DO's SQLite. In a deployed app nothing is
  rate-limited. Filed as [#285](https://github.com/freecorps/ember/issues/285), not fixed in this branch.
- **What it means for these numbers.** With the limiter on (database storage), every auth request also reads and
  writes one `rateLimit` row in the Auth DO. That includes each refresh: the refresh steps wrote 0 rows. The refresh
  and sign-in ceilings with the limiter on will be lower than the ones above. Measuring them needs another ramp, which
  is outside this run's envelope (3 steps per measure). It is specified in #283.

## Other observations

- **Auth DO RPCs reported as `clientDisconnected`.**
  - Cloudflare's DO analytics count a third to all of the Auth DO's sampled invocations as errors in the sign-up,
    sign-in, baseline and refresh steps. Per step (sign-up, sign-in, baseline, refresh c = 20, 50, 100): 68/33/100/85/
    52/37 % in the 23:38 read and 69/48/100/82/51/36 % in the 23:41 read (`analytics.stepsRead2338` and
    `analytics.steps`, `errors ÷ requests` of the Auth namespace; sampled).
  - An ad hoc query by `status`, transcribed in the JSON as `analytics.authDoInvocationsByStatus`, shows that every
    one of these errors is status `clientDisconnected`.
  - Every one of those requests answered 200 to its client, with a JWT for refreshes.
  - The label appears in the steps with `Auth.handle` calls, the RPC that returns a `Response`. It never appears in
    the `sensitive` steps, whose Auth DO calls are `lookupSession`: 0 errors in 28,714 sampled invocations (23:38) and
    in 9,472 (23:41).
  - Probably the label Cloudflare gives an RPC whose returned `Response` body is still being streamed when the
    invocation ends, not a failure. It inflates the DO error count in dashboards. Not filed.
- **First contact of 200 user shards** (the untimed warm-up) took p50 234 ms per call and wrote 6,800 rows, 34 per new
  shard (its schema and registration).
- **Deploy.** One `ember deploy` created the three DO classes, the auth secret and the embedded JWKS in 11.6 s. The
  smoke user then went through sign-up, sign-in, `/token` (a 3-part JWT) and a `sensitive` mutation, all 200.

## What the numbers show, and what they do not

- **Shown:**
  - PLAN §20's "sign-up requires restructuring" is done. Hashing in the Worker before the `PasswordPlan` reaches the DO
    removed the transaction hold: sign-up and sign-in now cost the same, with 0 errors and 0 CPU-limit errors at R7's
    size.
  - The single Auth DO caps JWT refresh at about 390/s; its measured CPU is about 57–75 % of its time at that rate.
    That is the ceiling #217's slice (b) (mint and refresh in the Worker) would remove: about 33,000/s are needed at
    10M connected clients with a 5-minute TTL.
  - `sensitive` checks are about 10× cheaper for the Auth DO than a refresh (0.15 vs. 1.5 ms CPU p50) and reached
    about 1,200/s, unsaturated. They are not the first singleton limit.
- **Not shown:**
  - **The sign-up and sign-in ceilings of one Auth DO.** R7's size (c = 20) is bounded by its clients.
  - **The `sensitive` ceiling.** It is above about 1,200/s and needs more than 100 concurrent clients.
  - **Any number with Better Auth's rate limiter on** (#285).
  - **The refresh rate a client population generates.** The 33,000/s figure is arithmetic (10M ÷ 300 s), not a
    measurement.

  The runs that would show the first three, and their costs, are in
  [#283](https://github.com/freecorps/ember/issues/283).

## Cost

All counts are Cloudflare's own (GraphQL), over the whole session including the deploy, the smoke check and the
warm-ups.

- **Rows written break down as follows.**
  - About 3,400 in the Auth DO for the 201 sign-ups (users, accounts, sessions, journal; about 17 per sign-up).
  - About 6,800 for the first contact of 200 user shards.
  - The remaining 35,800–39,800 rows (the measured total of 46,024–49,995 minus the two items above) belong to the 42,273 `sensitive` mutations, the only other step that writes. That is 0.85–0.94 rows per mutation, while each mutation writes at least one row. So these counters undercount by roughly 6–15 %: they are the unstable, sampled ones described under "JWT refresh". Read the total as a lower bound; at one row per mutation, the session wrote about 52,500 rows, which is still about $0.05.
- **The refresh steps wrote nothing.** Refreshes only read (3 rows each), because the rate limiter is off.

| Item | Measured | Price | Cost |
|---|---|---|---|
| DO rows written | 46,024–49,995 (two reads of the per-minute counters) | $1 per million (PLAN §18, R16) | $0.05 |
| DO rows read | 153,580–193,769 | $0.001 per million beyond the included 25 billion per month | < $0.001 |
| Worker requests (target) | 66,587 | $0.30 per million beyond the included 10M per month | $0.02 at list price |
| DO requests (Auth, Shard, agents) | ≈ 110,000 (from the call counts: ≈ 66,000 Auth, ≈ 42,500 Shard) | $0.15 per million beyond the included 1M per month | $0.02 at list price |
| DO duration | ≈ 4,600 s of `activeTime` (23:38 per-minute read) ≈ 575 GB-s at 128 MB | $12.50 per million GB-s | $0.01 |
| **Total** | | | **≈ $0.10** |

- **DO duration.** The `activeTime` sums the agents, the user shards and the Auth DO. Some minutes were missing from
  the unstable per-minute counters, so it is a lower bound; at this price it stays a cent or two.
- **Inside the envelope.** 201 users, at most 100 concurrent, 3 steps of 20 s per measure. 66,587 timed and untimed
  Worker requests, against a cap of 240,000. About 50,000 rows written, against a limit of ~1M.

## Teardown

`ember destroy` (the CLI's `destroy()`) ran at 23:25:36–23:25:49 and deleted the Worker `ember-bench-auth-r7` with
its three DO namespaces. It reported no warning and kept nothing. The script then deleted the load generator
`ember-bench-auth-loadgen` (`DELETE /workers/scripts/…?force=true`) and listed the account's resources:

| Resource | `ember-bench-*` before | `ember-bench-*` after | Account total before → after |
|---|---|---|---|
| Workers | `ember-bench-auth-loadgen`, `ember-bench-auth-r7` | none | 29 → 27 |
| DO namespaces | `…-loadgen_Agent`, `…-r7_Auth`, `…-r7_Shard`, `…-r7_System` | none | 21 → 17 |
| Queues | none | none | 6 → 6 |
| R2 buckets | none | none | 9 → 9 |
| D1 databases | none | none | 6 → 6 |

`GET /workers/scripts/<name>/settings` answered 10007 (not found) for both Workers. Log line at 23:25:56: "teardown
verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace remains". The account had 27
Workers before the run, as after it.
