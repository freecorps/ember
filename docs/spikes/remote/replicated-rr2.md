# Replicated snapshots R-r2: the pull layout at 10,000 targets (issue #220)

**Status: the script is ready and its Miniflare dry run passed; the remote run has not been done** (#220 slice 3 ships
the script, not the run). Dry-run evidence: [`evidence/replicated-rr2-fake.json`](evidence/replicated-rr2-fake.json),
log [`evidence/replicated-rr2-fake-log.txt`](evidence/replicated-rr2-fake-log.txt). The remote run writes
`evidence/replicated-rr2.json` and `-log.txt`.

R-r2 is the remote measurement that [`docs/design/replicated-snapshots.md`](../../design/replicated-snapshots.md)
§16 asks for once the pull layout is deployable (slice 3). It measures, on Cloudflare, what the workerd tests measure
at 5 and 50 targets:
- **C1:** with 10,000 targets, a write makes 0 RPCs to targets, and `global:main`'s rows written per write do not depend
  on the number of targets;
- **C2:** an active target sees a write within 35 s (p50, p99 and max), while a second writer keeps the publisher busy;
- **E1:** a write to a replicated table costs O(1) at the source.

## Run it

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts --fake     # Miniflare, no account call
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts run        # remote: heavy lock, deploy, drive, destroy
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts teardown   # tears down the run in the state file
```

## What it does

1. **Deploy.** A tiny app (shard kind `t`; `.replicated()` tables `rates` and `noise`, one row each) deployed with the
   CLI's own `deploy()`, registry off. A Worker-creating deploy with replicated tables is a new environment, so the
   deploy itself creates the bucket `ember-bench-rr2-<run>-replicas` and binds it with `EMBER_REPLICAS_LAYOUT=pull`:
   the run also exercises slice 3's new-environment path. The dry run serves the CLI's build on Miniflare with a
   local bucket and the same two bindings (`miniflareOptions(…, { replicas: true })`).
2. **Warm.** Every target `t:0` … `t:9999` is read once (its first check loads the snapshot). 100 more targets each
   get a live WebSocket subscription to `rr2:sub` and nothing else (D-55: their alarm keeps them checking).
3. **Drive.** 20 writes of `rates`, 45 s apart. A driver reads every active target once per 5 s through `rr2:poll`
   actions (500 targets per action, 32 `ctx.onShard(t).runQuery` at a time: under the platform's 1,000 RPCs per
   invocation), and a second writer writes `noise` once per second, so the publisher always has a turn in flight.
   A target's latency for a write is the end of the first poll answer holding it, less the write's acknowledgement:
   an upper bound, since the read began before its answer ended. A subscriber's is the arrival of the first result
   holding it.
4. **Costs.** `global:main`'s rows written per `rates` write (the admin `inspect` counters around a single write with
   no noise and nothing else running), before the targets exist and again at the end with 10,100 of them: equal is
   C1's second half. The push targets `global:main` holds (`GET /api/_ember/replicas`): 0, so there is nothing to deliver to (the runtime counts deliveries only in tests: the evidence reports targets, not deliveries).
5. **Teardown** in `finally` (on an error too), and on SIGINT before the script exits 130 (a second SIGINT exits at once; `teardown` recovers what is left). The heavy lock is taken with the script's pid (a dead pid's lock is taken over) and released on every exit. Teardown: `ember destroy` (the Worker and the replicas bucket), then
   the account's Workers and R2 buckets listed; nothing named `ember-bench-rr2-<run>*` may remain.

**Envelope.** 10,000 targets × (1 snapshot + 20 catch-ups) ≈ 210k replica rows written, plus the writes in
`global:main`: under the bench envelope's ≈ 1M rows. The driver issues ≈ 2,000 target reads per second from 20
actions per round. **Budget stop:** the drive stops, and the run fails and tears down, once its wall time passes twice
the planned 15 min, its poll actions twice the planned 3,600, or its failed reads 5% of the planned 1.8M reads
(`BUDGET` in the script; the evidence's `budget` holds the caps and what was used).

**Account and scope.** The run uses the account `ember deploy` resolves for the generated project, which names none:
`CLOUDFLARE_ACCOUNT_ID`, else the token's only account; a token that reaches several accounts without
`CLOUDFLARE_ACCOUNT_ID` is refused. It deploys to `*.workers.dev` only: it reads or writes no zone, DNS record, route
or custom domain, so no hostname check or zone listing applies (D-66). It creates only resources named
`ember-bench-rr2-<run>*` (the Worker, its Durable Objects and the replicas bucket). **Evidence** holds counts, timings and SHA-256 digests only (the lineage, the log): no account id,
subdomain, token, shard id or document; the admin token is random per process and never printed.

## The dry run (Miniflare)

40 active targets, 4 subscribers, 3 writes 40 s apart, noise once per second; same code path as the remote run. Its
purpose is to show the script works end to end before it spends anything; its timings are a laptop's and say nothing
about Cloudflare.

Result (`bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts --fake`, 2026-12-09,
2 min 6 s; `evidence/replicated-rr2-fake.json` and `-log.txt`):

| | |
|---|---|
| C1/E1: `global:main` rows written per write, before any target / with 40 | 9 / 9 (equal) |
| Push targets (push deliveries: 0 by construction, no target row) | 0 (layout `pull`) |
| C2: (target, write) pairs seen / missed / failed reads | 120 / 0 / 0 |
| C2: staleness p50 / p99 / max | 20.1 s / 25.2 s / 25.2 s (all 120 within the 33 s bound) |
| Subscribers: pairs seen / missed, p50 / max | 12 / 0, 20.1 s / 25.2 s |
| Budget used (caps) | 121 s of 240 s, 48 of 96 poll actions, 0 of 49 failed reads |
| Noise writes on unrelated keys | 119 |

The shape is §6.7's: a target sees a write at its first check after the publish, and checks are at most `S` = 25 s
apart, so the staleness spreads up to `S` plus the head's age, the debounce and the publish (the bound's 33 s); the
subscribers' come through their live query the same way.
