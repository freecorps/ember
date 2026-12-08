# Auth: JWT refresh in the Worker, remote proof (issue #217, slice b8)

**Status: run on 2026-12-08, passed** for what `*.workers.dev` can show: the isolate tier, the cookie transport and
revocation within B. The colo tier needs a custom domain and stays with
[#283](https://github.com/freecorps/ember/issues/283) (the note's §12 draft). Raw numbers:
[`evidence/auth-refresh.json`](evidence/auth-refresh.json), log: [`evidence/auth-refresh-log.txt`](evidence/auth-refresh-log.txt).

It re-runs [`auth-r7.md`](auth-r7.md)'s refresh steps with `ember.refresh.mode: "worker"`, as the design note's §12
"Remote proof" asks ([`docs/design/auth-refresh.md`](../../design/auth-refresh.md)). auth-r7 measured one Auth DO
topping out at about 390 JWT refreshes/s. The claim here: with the grant and the invalidation feed, the Worker serves
the refreshes, and the DO sees only the first grants.

## Run it

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts            # run, revocation, destroy, analytics
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts dry        # build only, no Cloudflare write
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts destroy    # teardown alone
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts analytics  # Cloudflare's numbers again
```

The script:

- takes the heavy lock (`/tmp/ember-heavy.lock`) for the run, the teardown and the analytics;
- refuses to start while any `ember-bench-*` resource is on the account;
- deploys with the CLI's own `deploy()`;
- writes `evidence/auth-refresh.json` and `evidence/auth-refresh-log.txt`, never printing a secret, with its output redacted.

## Setup

- **Project:** `bench-auth`, env `rf`, on `*.workers.dev`.
  - The Worker is `ember-bench-auth-rf`, made by `ember init --auth`.
  - It runs `ember.refresh.mode: "worker"` at the defaults: `feedMaxAge` 10 s, so B = 11 s; `reconfirmAfter` 24 h.
  - `session.cookieCache` is on (`maxAge` 300 s, compact), so cookie answers re-issue `session_data`.
- **Load generator:** `ember-bench-auth-loadgen` ([`workers/authgen.js`](workers/authgen.js)). Its agents are Durable
  Objects with location hint `enam`. They ran in ATL, EWR, IAD, MIA and ORD.
- **Setup step:** 200 synthetic users (`@example.com`), signed up and then signed in at c = 20. Each session then made
  one `/token`, the DO path, which issues its first grant.
- **Bearer steps:** `GET /api/auth/token` with `x-ember-grant` at c = 20, 50 and 100.
  - Each step is planned for 20 s over the 200 sessions.
  - Each agent keeps the newest grant per session from `set-auth-grant` and drops it on an empty one.
  - A step stops at 40,000 requests.
- **Cookie step:** the cookie transport (b7). `GET /api/auth/token` as a browser sends it: no bearer, and one cookie
  jar per session.
  - Each jar starts with the sign-in's Set-Cookie and is updated from every answer's.
  - The step runs at c = 50 over the 190 sessions still signed in. Each agent owns its sessions.
  - It stops at 40,000 requests.
- **Revocation:** its own phase, with 50 more users.
  - Agents: c = 10 for 20 s.
  - Sign-out: sessions 0–9 through `POST /api/auth/sign-out`, 5 s into the step.
  - Recorded by every agent, per signed-out session: its last 200, its first 401, and any 200 after a 401.
  - The script refuses a verdict when the window after the last sign-out is shorter than B + 2 s.
- **Envelope:** ≤ 240,000 requests in all, asserted by the script before it starts; ≈ $0.10; `ember-bench-*` only;
  teardown verified by listing the account.

`*.workers.dev`'s Cache API stores nothing, so the Worker builds no colo tier there (`#tierFor`, b6's m2). This run
measures the isolate tier and the cookie transport. The colo tier and the colo grant are left to the custom-domain
proof drafted for #283 (the note's §12).

## Expected

From the note's §12:

- **Throughput** tracks the agents, with no plateau at 390/s.
- **DO renewals** are the first grants, then none, although each session refreshes every 0.1–0.5 s. `iat-behind` and
  `feed-floor` ≈ 0.
- **Auth DO requests** during the steady part ≈ isolates / 5 s (feed reads) plus isolates / 600 s (keys), well under
  1 % of refreshes.
- **Worker CPU** per refresh ≈ 0.6 ms (+ ≈ 15 µs).
- **Revocation:** every signed-out session's last 200 comes ≤ B = 11 s after its sign-out's answer, and every request
  after it gets a 401.

## Results

The steps ran on 2026-12-08: the run at 18:51–18:59 UTC, the revocation phase at 19:04–19:09 UTC.

- **Setup:** 200 sign-ups, 200 sign-ins and 200 first grants, 0 errors. The smoke check passed before each phase.
- **Bearer and cookie steps:** 0 errors, apart from the 2,000 expected 401s at c = 100 (explained under the table).

Latencies are wall-clock ms at the agents. The other columns:

- **Agent rate:** `ok ÷ wall`.
- **Peak second:** Cloudflare's per-second count of the target Worker's requests.
- **Worker CPU:** Cloudflare's p50/p99 for the step's invocations.
- **Auth DO calls:** the target Worker's `subrequests` in the step's window. `/token`'s only outbound calls are to the
  Auth DO: renewals, feed reads and keys.

| Step | Requests (agents) | Agent rate | Peak second | p50 / p95 / p99 | Worker CPU p50 / p99 | Auth DO calls |
| --- | --- | --- | --- | --- | --- | --- |
| bearer c = 20 | 40,000 (all 200) | 2,253/s | 4,727/s | 4 / 9 / 12 ms | 0.60 / 4.5 ms | 48 (0.12 %) |
| bearer c = 50 | 40,000 (all 200) | 3,444/s | 12,652/s | 4 / 12 / 20 ms | 0.57 / 5.0 ms | 61 (0.15 %) |
| bearer c = 100 | 40,000 (38,000 200 + 2,000 401) | 3,060/s | 8,252/s | 5 / 10 / 17 ms | 0.67 / 5.2 ms | 2,160: 2,000 the 401s + 160 |
| cookie c = 50 | 40,000 (all 200) | 3,996/s | 10,749/s | 5 / 11 / 17 ms | 0.78 / 4.8 ms | 252: 190 first grants + 62 |
| revocation c = 10 | 23,097 (20,827 200 + 2,270 401 on the signed-out sessions; Cloudflare counts 23,239) | 1,040/s | 2,197/s | 5 / 9 / 14 ms | 0.77 / 5.4 ms | 2,278 (401s, as at c = 100) |

### Throughput

The request cap, not the Auth DO, ended every step. Every agent hit its share of the 40,000 before the 20 s ran out:
at c = 20 after 17.8 s, at c = 50 after 11.6 s, at c = 100 after 12.4 s, and on the cookie step after 10.0 s.

- The peak second is 12,652/s, 32 × auth-r7's 390/s plateau.
- The agents drew the rate down unevenly: each stops at its cap. The median second therefore says little, and the
  JSON keeps every second.
- c = 100 peaks lower than c = 50. Its 100 agents ramped up over ≈ 3 s (Cloudflare's seconds), and its Worker CPU and
  latency did not move.

### DO renewals

Steady state needs ≈ 1.2–1.5 Auth DO calls per 1,000 refreshes:

- 48 and 61 DO calls served 40,000 refreshes each, at c = 20 and c = 50;
- no grant was dropped (`grantsDropped` 0);
- the 200 first grants were issued in the setup, before the steps' windows.

The run's setup cannot show them in Cloudflare's numbers: its grants task had no start time, so the agents sent the
grants before the window the script recorded. The JSON's `setup-grants` window ends before it starts, and comes back
empty. The script now starts the grants task at its window. The revocation phase ran with that fix: its 50 first
grants show as 47 Worker requests and 47 subrequests (`revocation-setup-grants`; Cloudflare's count is sampled).

This matches the expected feed reads and keys, ≪ 1 %. Cloudflare's GraphQL returned no Durable Object rows for this
run's namespaces after the teardown, not even the load generator's, so the DO calls are counted from the Worker side.

### Cookie transport

40,000 cookie refreshes, all 200, and every answer set the grant cookie and re-issued `session_data`:

- `grantCookie` 40,000 and `sessionData` 40,000;
- `grantCookieCleared` 0, and no answer set the session cookie again;
- 190 requests went without a grant cookie: each session's first, the DO path;
- the Auth DO calls in the window: 252, i.e. those 190 plus 62.

Worker CPU is 0.78 ms p50, against 0.57–0.67 ms for bearer requests. The extra ≈ 0.2 ms covers re-signing
`session_data` and setting the grant cookie.

### Worker CPU

The bearer steps cost 0.57–0.67 ms of Worker CPU at p50, as expected (≈ 0.6 ms).

### Revocation: pass

10 of 10 sessions were signed out (200). The window after the last sign-out was 14.4 s ≥ B + 2 s. Per session:

| Measure | Range | Bound |
| --- | --- | --- |
| First 401 after the sign-out's answer | 0.34–0.53 s | — |
| Last 200 after the sign-out's answer | 1.56–2.30 s | ≤ B = 11 s |
| 200s after that agent's own 401 | 0 | — |
| 401s per session | 225–230 | — |

The last 200 comes after the first 401 because each agent's requests land on different isolates. An isolate whose
snapshot predates the sign-out serves the session until its next feed read: the staleness B bounds.

In the run itself, the c = 50 step also signed out sessions 0–9, but its request cap ended it 3.6 s after the
sign-out. It saw every session's last 200 at 2.5–3.0 s and no 401: within B, but not a proof. That is why the
revocation now runs as its own phase, with a rate the cap does not cut.

The c = 100 step, a minute after that sign-out, refused every request of those 10 sessions: 2,000 of 2,000 got a 401,
and none got a 200.

### Teardown

Teardown was verified by listing after each phase. The account totals were the same at three points: before the run,
after its teardown, and after the revocation phase's teardown. They were 27 Workers, 6 queues, 9 R2 buckets, 6 D1
databases and 17 DO namespaces, with no `ember-bench-*` resource.

### Cost

- **Target Worker:** 184,091 requests, by Cloudflare's count of the session. This is within the 240,000 envelope.
- **List price:** ≈ $0.06 in Worker requests ($0.30/M), plus well under $0.01 of agent DO duration. That is below the
  ≈ $0.10 planned.
- **Rows:** Cloudflare's DO analytics came back empty for these namespaces, so this run has no DO row counts.

### Notes

- **Refused requests.** A 401 carries no `set-auth-grant`, so a client that keeps refreshing a signed-out session sends
  its old grant each time. Each such request goes to the Auth DO: the 2,000 and 2,278 calls above. Real clients stop:
  `EmberAuthClient` drops the stored token on a 401 (`packages/react-native/src/auth.ts`). The agents here keep
  hammering on purpose.
- **Exceptions outside the steps.** Cloudflare reports 13 `scriptThrewException` invocations of the deleted scripts
  (`__unknown__`):
  - one at 18:52, during the first deploy;
  - twelve at 19:04–19:05, during the second deploy's wait for shard migration, where the log shows "status endpoint
    answered HTTP 500; retrying" for 30 s until the shard was ready.

  None falls in a step window: every step reports 0 errors. A fresh deploy's status endpoint answering 500 before its
  shard migrates belongs to the CLI and the runtime, not to the refresh, and is outside this proof.
- **The colo tier is not measured.** On `*.workers.dev` the Worker builds none, so neither the colo grant (a client
  that ignores `set-auth-grant`) nor the shared feed snapshot per colo is exercised. Both are #283's custom-domain proof.
