# Auth: JWT refresh in the Worker, remote proof (issue #217, slice b8)

**Status: PENDING.** The script and this plan are written; the run waits for the owner's go-ahead (PLAN §18), since
another remote run held the account when slice b6 was opened. This page gets the numbers, the analytics and the
teardown listing once it runs.

It re-runs [`auth-r7.md`](auth-r7.md)'s refresh steps with `ember.refresh.mode: "worker"`, as the design note's §12
"Remote proof" asks ([`docs/design/auth-refresh.md`](../../design/auth-refresh.md)). auth-r7 measured one Auth DO
topping out at about 390 JWT refreshes/s; the claim here is that, with the grant and the invalidation feed, the Worker
serves the refreshes and the DO sees only the first grants.

## Run it

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts          # run, destroy, analytics
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts dry      # build only, no Cloudflare write
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts destroy  # teardown alone
```

It takes the heavy lock (`/tmp/ember-heavy.lock`) for the run, deploys with the CLI's own `deploy()`, and writes
`evidence/auth-refresh.json` and `evidence/auth-refresh-log.txt` (secrets never printed, output redacted).

## Setup

- Project `bench-auth`, env `rf`: Worker `ember-bench-auth-rf` on `*.workers.dev`, made by `ember init --auth`, with
  `ember.refresh.mode: "worker"` at the defaults (`feedMaxAge` 10 s, so B = 11 s; `reconfirmAfter` 24 h). Load
  generator `ember-bench-auth-loadgen` ([`workers/authgen.js`](workers/authgen.js)), agents in `enam`, as auth-r7.
- **Setup step:** 200 synthetic users (`@example.com`) signed up and signed in at c = 20, then one `/token` per session
  (the DO path, which issues its first grant).
- **Refresh steps:** `GET /api/auth/token` with `x-ember-grant` at c = 20, 50 and 100, 20 s each, 200 sessions; each
  agent keeps the newest grant per session from `set-auth-grant` and drops it on an empty one. At most 40,000 requests
  per step.
- **Revocation:** at c = 50, 8 s into the step, sessions 0–9 are signed out through `POST /api/auth/sign-out`; every
  agent records per watched session its last 200, its first 401, and any 200 after a 401.
- **Envelope:** ≤ 240,000 requests in all (asserted by the script before it starts), ≈ $0.10, `ember-bench-*` only,
  teardown verified by listing the account.

`*.workers.dev`'s Cache API stores nothing, and the Worker builds no colo tier there: this run measures the isolate tier only. The colo tier, the colo grant and the
cookie transport are measured by the custom-domain proof drafted for
[#283](https://github.com/freecorps/ember/issues/283) (the note's §12 draft).

## Expected

From the note's §12:

- Throughput tracks the agents, with no plateau at 390/s.
- DO renewals = the 200 first grants, then none, although each session refreshes every 0.1–0.5 s; `iat-behind` and
  `feed-floor` ≈ 0.
- Auth DO requests during the steady part ≈ isolates / 5 s (feed reads) plus isolates / 600 s (keys), well under 1 % of
  refreshes.
- Worker CPU per refresh ≈ 0.6 ms (+ ≈ 15 µs).
- Revocation: every signed-out session's last 200 ≤ B = 11 s after its sign-out's answer, every request after it 401.

## Results

Pending.
