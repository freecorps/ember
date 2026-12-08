# Auth: `/get-session` served in the Worker, remote proof (issue #217, Q12)

**Status: written, not run.** It waits for the account and the owner's go-ahead (PLAN §18). The design note's §6
"Remote proof" defines it ([`docs/design/get-session-worker.md`](../../design/get-session-worker.md)). Once run, its raw
numbers go to `evidence/auth-q12.json` and its log to `evidence/auth-q12-log.txt`.

## Run it

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-q12.ts            # run, destroy, analytics
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-q12.ts dry        # build only, no Cloudflare write
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-q12.ts destroy    # teardown alone
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-q12.ts analytics  # Cloudflare's numbers again
```

As [`auth-refresh.md`](auth-refresh.md)'s script, it:

- takes the heavy lock for the run, the teardown and the analytics;
- refuses to start while any `ember-bench-*` resource is on the account;
- deploys with the CLI's own `deploy()` and checks that `ember deploy` printed `/get-session` as served in the Worker;
- never prints a secret, and redacts its output.

## What it measures

The setup is an `ember-bench-auth-gs` deployment at N = 1, with `ember.refresh.mode: "worker"` (Q12 on by default) and
Better Auth's rate limiter on. 1,000 users sign up and sign in, and each session takes its first grant from one DO-path
`/get-session`.

The load generator is `workers/authgen.js`, task `getSession`: an open loop at a fixed rate, where each agent owns its
sessions and keeps their grants.

| Step | Load | What it shows |
|---|---|---|
| `gs-L1` | 60/s for 10 min; every request `x-ember-grant: none` | today's cost: every `/get-session` is a DO renewal (L = 1) |
| `gs-L4` | 60/s for 10 min; every 4th request of a session `none`, the others with its grant | L = 4: one renewal, three Worker answers |
| `sign-out` | 60/s for 30 s with grants kept; sessions 0–9 at 2/s each, signed out 5 s in by another client | the last session answer ≤ B (11 s) after the sign-out, then the DO's `null` |

The analytics are read per whole minute inside each step:

- the Auth DO's requests, CPU and rows written;
- the DO CPU per `/get-session`;
- the DO CPU per renewal cycle, which is the DO CPU per session per day at one cycle a day (§5.2's L).

**Expected:**

- gs-L4's DO CPU per cycle ≈ gs-L1's (≈ t_gs = 3.14 ms), since a Worker-served `/get-session` costs the DO ≈ 0;
- gs-L4's DO CPU per request ≈ a quarter of gs-L1's;
- ≈ 0 rows written by `/get-session`;
- the sign-out step passes.

**Envelope:** ≈ 77,000 Worker requests (≤ 100,000), ≈ $0.10, cap $1. `*.workers.dev` has no colo tier, so this proof
measures the isolate tier, as the refresh proof did.

**Departure from the note.** Users are signed up through the real endpoints (≈ 31 rows each) rather than seeded with
B1's shim (≈ 12 rows each). Both fit the budget, and this keeps the script standalone.
