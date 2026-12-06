# Partitioned job queues: envelope-scale remote burst (issue #219)

Run on 2026-12-06 between 21:56 and 22:16 UTC on the FreeCorps account (`<ACCOUNT_ID>`), against
`https://ember-bench-queues-burst.<subdomain>.workers.dev`. Every resource was named `ember-bench-*` and deleted at
the end (see "Teardown").

This is the remote part of #219 that local tests cannot show: real `ember deploy` runs that create and shrink queue
partitions, and a burst of action jobs through real Cloudflare Queues at P = 1 and P = 4. The sustained-throughput
criterion of #219 (≥ 0.8 × P × 5k msgs/s at P = 4) is beyond the bench envelope and was not attempted. It is
written up in [#283 "Remote scale proofs"](https://github.com/freecorps/ember/issues/283).

## Setup

- **Target.** The script writes a real Ember project (`ember init`, project `bench-queues`, env `burst`), so the
  Worker is `ember-bench-queues-burst`. It deploys it with the CLI's own `deploy()` function, i.e. `ember deploy`:
  - `resources.actions: true`, `queues.partitions` 1, 4 or 2 under `environments.burst`;
  - metrics on (Analytics Engine dataset `ember_bench_metrics`);
  - `registry: false` (no D1).
- **Schema and functions.** One shard kind `b`, with `locationHint: "enam"`: every shard is placed in eastern North
  America whatever the first caller's location (the laptop is in Brazil).
  - `bench:enqueue` is an internal mutation that schedules `k` jobs of `bench:work` due at one instant `at`
    (`ctx.scheduler.runAt`).
  - `bench:work` is an internal action that does nothing (`async () => null`). The numbers are therefore the queue
    path's: dispatch, delivery, claim, settle.
- **The consumer.** Each partition queue gets this Worker as its consumer, with the deploy's settings:
  `batch_size: 10`, `max_retries: 3`, `max_wait_time_ms: 1000`, `max_concurrency: null` (the platform's autoscaling,
  up to 250). They were read back from the Queues API after each deploy.
- **A run.** 1,000 new shards (`b:<run>-0` … `b:<run>-999`), each scheduling K = 30 jobs: 30,000 action jobs per run.
  - **Bursts (P = 1, P = 4).** Every job is due at the same instant T0, so all 1,000 shard alarms fire at T0 and each
    dispatches its 30 leased jobs in one `sendBatch` to its partition, `partitionOf(shard, P)`.
  - **Shrink run.** A 60 s stream at P = 4: shard i's 30 jobs are due at T0 + (i mod 60) s, so about 500 jobs fall
    due per second. `ember deploy` with `queues.partitions: 2` starts at T0 + 10 s.
- **What the laptop did.**
  - It ran the deploys.
  - It started each run with one admin call per shard (`POST /api/_ember/run` of `bench:enqueue`, 32 at a time). The
    enqueue window opens 60 s before T0; it took 13.6–13.7 s and ended about 46 s before T0.
  - It sampled each queue's backlog (`GET /queues/{id}/metrics`) every 2.6 s.
  - Once the backlog read 0 three times in a row, it read every shard's `_jobs` rows back
    (`GET /api/_ember/data?table=_jobs`) together with its counters (`GET /api/_ember/inspect`).
  - Dispatch, delivery and execution ran entirely inside Cloudflare, so the laptop's link bounds none of the numbers.
    It held the heavy lock (`/tmp/ember-heavy.lock`) for the runs, so nothing else ran on it.
- **Smoke check.** Before each burst, one shard scheduled 2 jobs and read them back settled (P = 1: both `success`,
  attempts 1, 2.5 s due to settle; P = 4: 4.4 s). These 2 jobs are not counted in the results.
- **Clocks.** Every job's time comes from its own shard: `run_at` of the `success` row minus the due time. The
  per-partition write counts are Cloudflare's (Queues GraphQL), and the DO rows are Cloudflare's billed counter
  (`durableObjectsPeriodicGroups`).
- **Raw numbers.** [`evidence/queues-burst.json`](evidence/queues-burst.json); the log is
  [`evidence/queues-burst-log.txt`](evidence/queues-burst-log.txt) (account id, subdomain and admin token redacted).

### Reproduce

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/queues-burst.ts
# or a subset, in order: p1 | p4 | shrink | recheck | analytics | destroy
```

The script resolves the token the way `ember deploy` does: `CLOUDFLARE_API_TOKEN`, else the wrangler OAuth login.
It refuses any resource not named `ember-bench-*` and tears down in a `finally`. `recheck` must run within the hour
after `shrink` to show the one-hour gate. `analytics` also works after teardown.

The log shows how these runs were done:

1. One process ran `p1 p4 shrink`, then the analytics of `p1` and `p4`. It stopped there, without its own teardown;
   the log has no further line from it.
2. A second process ran `recheck` at 22:06, about 2 minutes after the shrink deploy went live, then `destroy`.
3. `analytics` ran twice more after the teardown. The JSON holds the last pass (22:15:53), whose windows are the runs'
   own: from the first enqueue to 10 s after the last job was read back.

## Results

| Run | Jobs (shards × K) | Settled exactly once | Failed | Jobs/s end to end | Peak 1 s | Due → settle p50 / p90 / p99 / max (s) | Backlog 0 at |
|---|---|---|---|---|---|---|---|
| Burst, P = 1 | 30,000 (1,000 × 30) | 30,000 | 0 | **411** | 1,050 | 55.4 / 69.5 / 72.3 / 73.0 | T0 + 79.5 s |
| Burst, P = 4 | 30,000 (1,000 × 30) | 30,000 | 0 | **587** | 1,820 | 35.1 / 42.9 / 47.3 / 51.1 | T0 + 56.1 s |
| Shrink 4 → 2 under load (60 s stream) | 30,000 (1,000 × 30) | 30,000 | 0 | 459 | 1,020 | 5.9 / 16.9 / 21.9 / 24.3 | T0 + 70.5 s |

- **Backlog 0 at** is the first metrics sample that read 0 on every queue (samples every 2.6 s). The log's "backlog
  drained" line comes two samples later, about 5.3 s after, because the script waits for three zero readings in a row
  before reading the shards back.
- **Jobs/s end to end** = jobs settled ÷ (last settle − T0): 30,000 in 73.0 s (P = 1), 51.1 s (P = 4) and 65.4 s
  (shrink). For the shrink run, T0 is the first cohort's due time. The jobs fell due over 60 s at about 500/s, so 459
  jobs/s is the stream's own rate, not a capacity.
- **P = 4 against P = 1.** 1.43× the jobs per second and 1.73× the peak second. The first jobs to settle show why it
  is not 4×:
  - for the first ~20 s after T0, each queue settled about 33 jobs/s: 30–40 jobs/s at P = 1, 110–140 at P = 4;
  - then Cloudflare scaled the consumers up. P = 1 reached about 1,000 jobs/s by T0 + 68 s; P = 4 reached
    1,500–1,800 jobs/s by T0 + 34 s;
  - Cloudflare's average consumer concurrency per minute rose from 11.7 to 47.8 at P = 1. At P = 4 the minute of
    T0 + 31–90 s read 13.8–28.5 per queue.
- **`send_failed` / `fallback`: 0 in every run.** The runtime writes an Analytics Engine point with `blob5 = "queue"`
  for each send that fails or falls back to partition 0 (`countQueueSend`; nothing on a successful send). The run
  windows hold no such point, only the 30,000 `bench:work` executions and the 1,000 `bench:enqueue` mutations of each
  run.

### Per-partition share at P = 4

| Partition (queue) | Shards (`partitionOf`) | Jobs routed | Routed share | Peak backlog | Cloudflare GraphQL `WriteMessage` | GraphQL write share |
|---|---|---|---|---|---|---|
| 0 (`-actions`) | 254 | 7,620 | 25.4 % | 7,610 | 7,879 | 26.1 % |
| 1 (`-act-1`) | 253 | 7,590 | 25.3 % | 7,560 | 7,085 | 23.5 % |
| 2 (`-act-2`) | 252 | 7,560 | 25.2 % | 7,530 | 7,198 | 23.8 % |
| 3 (`-act-3`) | 241 | 7,230 | 24.1 % | 7,230 | 8,051 | 26.7 % |

- **Every partition got ≥ 15 % by both measures**: 24.1–25.4 % by routing, 23.5–26.7 % by Cloudflare's counts.
- **The routing is exact.** Each queue's peak backlog (Queues API metrics, sampled before consumption caught up) is
  within 30 messages of the jobs `partitionOf` assigns to it. Partition 3's peak equals its 7,230.
- **The GraphQL counts are estimates.** `queueMessageOperationsAdaptiveGroups` is an adaptive (sampled) dataset:
  - at P = 4 it reports 29,368 reads for 30,213 writes, although every message was read at least once;
  - per queue it is off by up to 11 % from the routed count (`-act-3`: 8,051 for 7,230);
  - the run totals are 0.6 % (P = 1), 0.7 % (P = 4) and 4.7 % (shrink) above 30,000.

  The job rows, not these counts, are the exactly-once evidence.

### Exactly once

For every shard of every run, the script read all `_jobs` rows back through the admin API. A job counts as
settled exactly once when all of the following hold:

- its shard has K = 30 distinct `bench:work` job ids;
- every one of them is `success` with `attempts = 1`;
- it settled within its 5-minute lease of its due time.

The lease condition matters because:

- an expired lease is the only way a job the consumer claimed runs a second time (in the shard's alarm);
- a duplicate delivery is refused by the claim: `dispatched` → `claimed` happens once.

| Run | Shards checked | Shards with 30 distinct jobs | Shards all settled once | Jobs settled once | Max due → settle | Within lease |
|---|---|---|---|---|---|---|
| P = 1 | 1,000 | 1,000 | 1,000 | 30,000 / 30,000 | 73.0 s | yes |
| P = 4 | 1,000 | 1,000 | 1,000 | 30,000 / 30,000 | 51.1 s | yes |
| Shrink | 1,000 | 1,000 | 1,000 | 30,000 / 30,000 | 24.3 s | yes |

Every shard was finished on the first verification pass; none was left unfinished.

### Shrink 4 → 2 under load

- **The switch.** The P = 2 deploy started at T0 + 11.0 s. Its version `f9a7a267` went live at 100 % at T0 + 22.0 s.
  Of the 1,000 shards, 513 were in partitions 2 and 3 at P = 4 (`partitionOf(shard, 4) ≥ 2`) and route to partitions
  0 and 1 at P = 2.
- **Removed partitions kept draining.** From Cloudflare's per-second Queues data for `-act-2` and `-act-3`:
  - 6,570 writes before the switch and **0 after it**; the last write was in the second at T0 + 21.6 s;
  - after the switch, 4,112 reads and 3,955 deletes (acks), the last delete in the second at T0 + 37.6 s;
  - the backlog of both read 0 from T0 + 41.2 s.
- **Every job settled exactly once**, with `attempts = 1`. That includes all 15,390 jobs of the 513 shards that
  moved.
- **Nothing was deleted early.**
  - **The deploy that shrank** (22:04:19) made 0 queue or consumer writes. Its prune step kept both removed
    partitions with "a live version still sends to it; a later deploy deletes it once unbound and empty" (explained
    in the next section).
  - **The same P = 2 deploy again** (22:06:31, no load) made 0 queue or consumer writes. It kept both with "too soon
    after the shrink (the deployment that stopped binding it went live 2 min before this deploy's, by Cloudflare's
    clock; it is deleted once that is 60 min)". This is D-16a's one-hour gate.
- **After both deploys**, all four queues still had `ember-bench-queues-burst` as their consumer (backlog 0). The
  Worker's bindings were:

  | Binding | Value |
  |---|---|
  | `EMBER_ACTIONS` | `-actions` |
  | `EMBER_ACTIONS_1` | `-act-1` |
  | `EMBER_QUEUE_DRAINING` | `act-2,act-3` |
  | `EMBER_QUEUE_PARTITIONS` | `2` |

  `EMBER_ACTIONS_2` and `EMBER_ACTIONS_3` were gone.

#### Why the shrink deploy said "a live version still sends to it"

After the shrink deploy, the version serving 100 % was `f9a7a267`, which binds neither `-act-2` nor `-act-3`. Yet the
prune step gave the reason "a live version still sends to it". The code reads the live bindings **before** the upload:

1. **Start of the deploy.** `deploy()` (`packages/cli/src/deploy/index.ts`) reads the Worker's state once, at the
   start (`fetchCurrentState`). Its `current.activeVersions` is the deployment serving at that moment: here the
   P = 4 version `dfacd274`.
2. **Before the upload.** `scanPartitionQueues` (`partitions.ts`) runs before the metadata is built. Through
   `liveQueues` → `liveBindings()`, it reads the bindings of those versions (`GET .../versions/{id}`) and stores the
   removed partitions they bind as `state.stillBound`.
3. **After the deploy went live.** `prunePartitionQueues` checks `state.stillBound` first. For `act-2` and `act-3` it
   stops there with that reason. It never reaches the deployment gate (`readDeploymentGate`), which re-reads the
   deployments after the deploy and would have said "too soon" (age 0).

This is the intended, conservative behavior, not a bug:

- **The tests pin it.** `deploy-partitions.test.ts`'s "shrink 4 → 2" test expects exactly this reason on the
  shrinking deploy ("the previous version still sends to them"). Test "C1" relies on the pre-upload read: a shrink
  whose deployment failed leaves the old version serving, and the rerun must keep the partitions.
- **It can only keep a queue, never delete one.**
- **It is never stuck.** The next deploy reads the then-live P = 2 version, finds them unbound, and goes on to the
  gate, as the recheck did.
- **It does not change the outcome.** The shrinking deploy keeps its removed partitions either way: the gate would
  have refused, since this deploy's own deployment is the one that stopped binding them.

The only inaccuracy is the wording. After a deploy at 100 %, "a live version" describes the version that was live
when the deploy started. "The version live when this deploy started sends to it" would say it exactly. This is a
cosmetic follow-up, not filed.

## Real deploys

| Deploy | Strategy | Queue / consumer writes | Cloudflare calls | Other writes | Time |
|---|---|---|---|---|---|
| P = 1, first deploy | create (new DO classes) | 2: create `-actions`, add its consumer | 11 | Worker upload, cron schedules, workers.dev route | 30.8 s (incl. 19.5 s for the shard migration check) |
| P = 1 → 4 | code-only | 6: create `-act-1..3`, add 3 consumers | 16 | version, deployment, cron schedules | 17.5 s |
| **P = 4 again, identical** | code-only | **0** | 13 | version, deployment, cron schedules | 12.1 s |
| P = 4 again, before the shrink run | code-only | 0 | 13 | version, deployment, cron schedules | 12.0 s |
| P = 4 → 2, under load | code-only | 0 (kept 2: "a live version still sends to it") | 14 | version, deployment, cron schedules | 13.5 s |
| P = 2 again, within the hour | code-only | 0 (kept 2: "too soon after the shrink") | 16 | version, deployment, cron schedules | 14.9 s |

- **What the script counted.** It wrapped the deploy's `fetch` and counted every call to `api.cloudflare.com`. A
  "queue / consumer write" is any non-GET under `/queues`.
- **The identical redeploy made 0 of them.** The log shows `queues (partitions 4): 4 queues (ok)` and no consumer
  line. Its three other writes are what every `ember deploy` does: `POST .../versions`, `POST .../deployments` and
  `PUT .../schedules`. The deploy PUTs the schedules even with no cron triggers (an empty list), so a removed cron is
  cleared; the evidence's `p4.redeploy.writes` lists all three with status 200.
- **After P = 1 → 4**, the Worker had `EMBER_ACTIONS`, `EMBER_ACTIONS_1..3` and `EMBER_QUEUE_PARTITIONS = "4"`. Each
  of the four queues had the Worker as its consumer with the settings above.

## Teardown

`ember destroy` (the CLI's `destroy()`) ran at 22:06:39–22:07:04:

1. It detached the Worker from the four queues.
2. It deleted the Worker `ember-bench-queues-burst` and the queues `-actions`, `-act-1`, `-act-2` and `-act-3`. It
   reported no warning and kept nothing.

The script then listed the account's resources (before → after):

| Resource | `ember-bench-*` before | `ember-bench-*` after | Account total before → after |
|---|---|---|---|
| Workers | `ember-bench-queues-burst` | none | 28 → 27 |
| Queues | `-act-1`, `-act-2`, `-act-3`, `-actions` | none | 10 → 6 |
| DO namespaces | `…_Shard`, `…_System` | none | 19 → 17 |
| R2 buckets | none | none | 9 → 9 |
| D1 databases | none | none | 6 → 6 |

`GET /workers/scripts/ember-bench-queues-burst/settings` answered 10007 (not found). Log line at 22:07:08: "teardown
verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace remains". Teardown was re-verified
at 2026-12-06T22:07 UTC, and no `ember-bench-*` resource remains.

## Cost

All counts are Cloudflare's own (GraphQL), over the three runs (90,000 jobs), and include the deploys, the shard
migrations and the smoke jobs.

| Item | Measured | Per job | Price | Cost |
|---|---|---|---|---|
| DO rows written | 970,502 | 10.78 | $1 per million (PLAN §18, R16) | **$0.97** |
| DO rows read | 2,420,576 | 26.9 | $0.001 per million beyond 25 billion included per month ([Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), SQLite storage backend) | $0.002 |
| Queues billable operations | 271,901 (91,799 writes, 91,078 reads, 89,024 deletes) | 3.02 | $0.40 per million beyond 1M included per month ([Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)) | $0.11 at list price ($0 within the included million) |
| **Total** | | | | **≈ $1.08** |

- **Not measured.** DO requests and duration, and Workers requests. At this scale they are cents. The Queues
  operation counts come from the same sampled dataset as the write counts above, so they are estimates within a few
  percent.
- **Where the rows go.** The P = 1 run has minutes to itself, so it shows the split:
  - the enqueue minute (21:57) wrote 140,068 rows, about 4.7 per job (the job row and its indexes, the change log,
    plus the smoke jobs);
  - the two execution minutes (21:58–21:59) wrote exactly 180,000 rows, **6.0 per job**, for dispatch, claim and
    settle.
- **Not used for cost.** `Shard.inspect().rows` counts only since the object instance started. It read 0 rows
  written for the bursts because the instances had restarted before the read-back. Cloudflare's billed counter is
  the one used.
- **Inside the envelope.** About 1M rows written over three runs (about 320k per run), 30,000 jobs per run, 1,000
  shards, and 51–73 s of load per burst.

## What the numbers show, and what they do not

- **Shown:**
  - `ember deploy` creates the actions queue and partitions with their consumers, binds them, and sets
    `EMBER_QUEUE_PARTITIONS`. An identical redeploy makes 0 queue or consumer writes.
  - The runtime routes every shard's jobs to `partitionOf(shard, P)`: each queue's backlog matched its routed jobs.
    Every partition got ≥ 15 % (24–25 % routed).
  - All 90,000 jobs settled exactly once, with 0 failed, 0 `send_failed` and 0 `fallback`.
  - A shrink under load stops the writes to removed partitions at the switch, while their consumers drain them. The
    prune step keeps them and does not delete them within the hour.
  - P = 4 drains the same burst 1.43× faster than P = 1.
- **Not shown: sustained throughput, or the 5,000 msgs/s per-queue limit.** The script bounds each burst in two ways.
  1. **Size.** A burst is one batch of 30,000 messages (1,000 shards × 30, the envelope), all written at T0 by the
     shard alarms. The metrics read 30 queued at T0 + 3.6 s and 29,990 at T0 + 6.4 s at P = 1. This 2.6 s sampling
     cannot measure the write rate, so it says nothing about the 5,000 msgs/s limit, and no send failed.
  2. **Consumption.** The runs measured how fast a fixed backlog drains. They were dominated by the consumers'
     ramp-up: about 33 jobs/s per queue for the first ~20 s, then Cloudflare's autoscaling.
     - The peak was 1,820 jobs/s across four queues, under 500 per queue.
     - The backlog was gone before the consumers reached a steady state.
     - The 60 s lead time only covers the enqueue (done 46 s before T0) and is not part of the measured time.
     - The shrink run is paced by its own stream, about 500 jobs/s.

  None of these runs held a rate long enough, or high enough, to test #219's "≥ 0.8 × P × 5k msgs/s at P = 4"
  (16,000 jobs/s sustained). That run, with its cost (about $140 at these per-job figures for 12 minutes at
  16,000 jobs/s), is specified in [#283 "Remote scale proofs"](https://github.com/freecorps/ember/issues/283).
- **Planning numbers for that run.**
  - 10.78 DO rows written and 3.02 Queues operations per job.
  - About 33 jobs/s per queue before the consumers scale up.
  - At 16,000 jobs/s, each queue takes 4,000 msgs/s, under its 5,000 limit. Cloudflare must scale each consumer to a
    concurrency that settles 4,000 jobs/s. The burst reached 13.8–28.5 average concurrency per queue (per minute) at
    about 400 jobs/s per queue.
