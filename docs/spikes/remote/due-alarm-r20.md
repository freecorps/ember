# R20: alarm writes in a failed invocation, and one `storage.sync()` per turn (#247 slice 0)

Due indexes ([`docs/design/due-indexes.md`](../../design/due-indexes.md) §4.4) make every alarm turn that delivers a
batch write a durable in-flight marker and a **fallback alarm** (`setAlarm(t + DUE_FALLBACK_MS)`, 60 s), then one
`await ctx.storage.sync()`, before any handler runs. If a handler kills the isolate, the fallback is meant to wake the
shard after the platform's own alarm retries are spent. R5 found that a throwing alarm's SQL and KV writes are not
rolled back; nobody measured whether a `setAlarm` the failing invocation made itself survives, under a thrown error and
under a kill by the CPU limit, nor how that interacts with the platform's retries. §4.3's drain time (5–7 s for 100
turns) also rests on X2's 22–34 ms per `sync()`, measured from a request, not from an alarm turn that re-arms itself.

Code: [`workers/due-alarm.js`](workers/due-alarm.js) (one SQLite Durable Object class, `Probe`), driver
[`scripts/due-alarm.ts`](scripts/due-alarm.ts). Evidence: `evidence/due-alarm-r20*.json`.

## Plan (written before the run)

**Questions.**
1. A handler sets the alarm (`now + F`), optionally awaits `sync()`, then fails. Is that alarm kept, and does it fire
   at its time? Failures: a thrown error; a kill by the CPU limit (`limits.cpu_ms`); a kill by the memory limit.
2. With and without such a set, does the platform retry the failed invocation, when, how many times, and with what
   `AlarmInvocationInfo` (`isRetry`, `retryCount`)? Does a fallback-fired invocation start a fresh retry budget?
3. What does one turn cost: a small meta write + `setAlarm(+60 s)` + `await sync()` inside an alarm handler, against
   X2's request-path number, and the alarm's start-to-start period when each turn re-arms at `Date.now()` (§4.3)?

**Setup.** One Worker `ember-bench-due-r20-<random>` (OPERATIONS: unique `ember-bench-*`, created by this run only),
class `Probe` (SQLite), `limits.cpu_ms` 1,000, compatibility date 2026-10-01, `workers.dev` only, every route guarded by
a random bearer token held in the driver's memory (a `secret_text` binding, never written). Uploaded with the CLI's
`CfClient` (REST, as `latency-gate.ts`), deleted with `wrangler delete --force` (REST `DELETE ?force=true` only if
wrangler fails), the account's script list checked for the name afterwards. Cleanup inventory: that one Worker and its
DO namespace; nothing else is created. Every object has a fresh name per case. Every invocation's start is written to
SQL and made durable (`sync()`) before the case acts, so a kill keeps the record; a boot record per instance shows
resets.

**Cases** (3 objects each unless said; F = 20 s; "fail first k" = the first k invocations fail, later ones succeed):

| Case | What the failing invocation does | Fail |
|---|---|---|
| `throw-none` | marker write, throw | all (the full retry schedule; 2 objects) |
| `throw-set` | marker + `setAlarm(now+F)`, no `sync()`, throw | first 2 |
| `throw-set-sync` | marker + `setAlarm(now+F)` + `sync()`, throw | first 2 |
| `cpu-none` | marker + `sync()`, loop until killed | first 2 |
| `cpu-none-all` | same | all (1 object: retries after kills until the platform stops) |
| `cpu-set-sync` | marker + `setAlarm(now+F)` + `sync()`, loop | first 2 |
| `cpu-set` | marker + `setAlarm(now+F)`, no `sync()`, loop | first 1 |
| `oom-set-sync` | marker + `setAlarm(now+F)` + `sync()`, allocate until killed | first 1 |

Sync cost, on 3 fresh objects, each 100 alarm turns per variant (variant order alternated per object), then 100
request-path samples per variant:
- `turn-sync`: meta upsert (~100 B) + `setAlarm(now+60 s)` + `await sync()` timed in the handler, then one
  `transactionSync` (a sample row, the marker deleted) and `setAlarm(Date.now())`.
- `turn-nosync`: the same turn without the marker, the 60 s set and the sync (the re-fire floor).
- `req-meta` / `req-meta-alarm`: inside one request, meta upsert (+ `setAlarm(+60 s)`) + `await sync()`, timed (X2's
  method on the same objects).

**Aggregation.** Nearest-rank p50/p95/max per variant, per object and pooled; the DO's colo (`cdn-cgi/trace`) per object.
Failure cases are reported per object (run times, `info`, alarm read after, boots).

**Kept** (question 1) means: after the failed invocation, a request's `getAlarm()` reads the time the handler set, or
the next invocation starts at that time (±1 s) with `isRetry` false.

**Invalid run** (recorded with its reason, never retried blindly): deploy or reachability fails; a case's first
invocation does not start within 10 s of arming; a throw case's object reboots (eviction, an isolate killed by another
case); a sync chain does not finish 100 turns within 120 s, or its colo changes; a driver request gets a 5xx outside a
kill case. Kill cases run one object at a time, after every other case, so a kill cannot reset another case's object.

**Stopping rule.** One run. A case whose objects disagree is rerun once on 3 fresh objects; a split that remains is the
result. An invalid run: fix the harness, check it on Miniflare, at most one more remote attempt, then report. The Worker
is deleted in a `finally` whatever happens; at most 30 min deployed.

**Decision rule for §4.4 and §4.3** (fixed before the run).
- If the synced fallback alarm is kept after a thrown error **and** after a CPU kill, and fires at its time even when the
  platform retries nothing or has stopped retrying: §4.4's marker + fallback alarm stand as written, and the
  maintenance fallback path is not needed. If it is lost in either: the §4.4 fallback path (a meta time read by the
  hourly maintenance's arm) is needed, and the design is updated.
- If the in-alarm `sync()` p50 is ≤ 40 ms and the `turn-sync` period puts 100 turns ≤ 7 s: §4.3 stands; otherwise §4.3's
  numbers are replaced by the measured ones.

**Cost.** < 3,000 rows written, ~2,000 alarm invocations, ≤ 20 CPU kills of ≤ 1 s CPU each, a few minutes of wall
time: far below R3/R5's shape and the envelope (OPERATIONS "Remote work").

## Results

Run on 2026-12-21, 18:15–18:34 UTC, account `<ACCOUNT_ID>`, Worker `ember-bench-due-r20-bbe578` (`*.workers.dev`), from
`ff5c7aae` (this branch's harness commit); the objects ran in MIA and EWR. `bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/due-alarm.ts remote`, under the heavy
lock. **Valid: 0 invalid conditions**, one run, no case split, so no rerun. (The harness as run waited up to 240 s for
an object's two chains and did not test the 120 s rule per chain; the rule holds on the evidence, `turnsFor100` (the sum of a chain's
99 gaps) 7.8–21.0 s per chain, and the harness now checks it.) The Miniflare smoke (`local`) passed before
it. Evidence: [`evidence/due-alarm-r20.json`](evidence/due-alarm-r20.json) (every invocation, poll and sample, redacted)
and [`evidence/due-alarm-r20-log.txt`](evidence/due-alarm-r20-log.txt).

### 1. A failed invocation's own `setAlarm`

Times are ms after the case armed the alarm; `R<n>`: the platform's retry with `retryCount` n; F = 20 s.

| Case (objects) | Invocations (all three objects agree within 20 ms) | Kept? |
|---|---|---|
| `throw-set-sync` (3) | fail @≈40 (sets +F, `sync()`), fail @20,040 (`isRetry` false, `retryCount` 0), ok @40,040 | **kept**, fired at its time ±1 ms; **no platform retry** |
| `throw-set` (3) | the same, without the `sync()` | **kept** (as R5: a throwing alarm's writes commit) |
| `cpu-set-sync` (3) | killed by the CPU limit @≈37, again @20,039, ok @40,039; a new instance after each kill | **kept**; **no platform retry** |
| `oom-set-sync` (3) | killed @≈39 (the memory limit, inferred: the allocation loop and a new instance in the boot count; the platform gives no reason), ok @20,039 | **kept**; no platform retry |
| `cpu-set` (3) | killed @≈35 after an **unsynced** `setAlarm(+F)` and marker; retried @5,772–6,286 as `R1`, ok | **lost**: the alarm, the marker and the `sets` row were all gone |

So an alarm the failing invocation set and made durable with `sync()` survives a throw, a CPU kill and a memory kill,
fires at its own time as a fresh invocation (`isRetry` false, `retryCount` 0), and **replaces** the platform's retry:
none of those nine objects saw a retry (nor did the three `throw-set` objects, whose alarm a throw keeps unsynced). Without the `sync()`, a throw still keeps it (the writes commit as the handler returns), but
a kill loses it with every other unsynced write, and the platform's retry is what comes back.

### 2. The platform's retries (nothing set by the failing invocation)

| Case | Starts of the retries (`R1`…`R6`), ms after the first invocation | After `R6` |
|---|---|---|
| `throw-none` (2) | 2,200–2,495; 6,609–6,702; 15,721–15,894; 34,066–34,644; 72,355–72,442; 140,395–142,617 | no alarm (dropped) |
| `cpu-none-all` (1) | 5,975; 13,932; 26,667; 48,671; 86,521; 159,380 (a new instance each time, 8 boots) | no alarm (dropped) |
| `cpu-none` (3, fail twice) | `R1` 5,990–6,281, `R2` 14,608–14,722, then ok | — |

A thrown invocation is retried 6 times, the delay doubling from about 2 s (2.2, 4.4, 9.1, 18.9, 37.7, 70.3 s), then
the alarm is dropped (R3 had the first retry). A CPU kill is retried the same 6 times with the same doubling plus a few
seconds for the kill and the new instance (6.0, 8.0, 12.7, 22.0, 37.9, 72.9 s), then dropped too. `getAlarm()` read
null as every invocation started, as #413 found. Between retries a request's `getAlarm()` read the first invocation's
time (never the retry's), and null once the last retry failed; where the failing invocation had set an alarm, it read
that alarm. A request queued behind a CPU loop failed with the kill (6 of `cpu-none-all`'s polls), as expected.

### 3. One `sync()` per turn

Per object (MIA, MIA, EWR); `ms`: the timed write + `sync()`, `gap`: alarm start to start; 100 samples each (99 gaps).

| Variant | p50 / p95 (pooled, n = 300) | Per object p50 | 100 turns (sum of 99 gaps) |
|---|---|---|---|
| `turn-sync`: marker + `setAlarm(+60 s)` + `sync()`, timed in the alarm | **78 / 94 ms** | 88 / 78 / 68 | — |
| `turn-sync` period | **188 / 218 ms** | 211 / 188 / 153 | 21.0 / 18.9 / 15.7 s |
| `turn-nosync` period (re-arm at `Date.now()` only) | **94 / 109 ms** | 106 / 94 / 76 | 10.5 / 9.3 / 7.8 s |
| `req-meta`: meta write + `sync()` from a request (X2's method) | **15 / 17 ms** | 16 / 15 / 8 | — |
| `req-meta-alarm`: the same + `setAlarm(+60 s)` | **103 / 121 ms** | 112 / 103 / 75 | — |

From a request, the meta write alone syncs in 8–16 ms (per-object p50s; below X2's 22–34 ms, measured in November on
bigger writes). **A `setAlarm` in the flush makes `sync()` wait 60–100 ms longer** (103 vs 15 ms, both from a
request): the alarm's durable write, not the SQL, is the cost. Inside an alarm turn only the full write was timed
(marker + `setAlarm` + `sync()`, p50 78 ms); a meta-only `sync()` inside an alarm was not measured.
And an alarm that re-arms at `Date.now()` fires again 76–106 ms later (the floor of a turn, as #413's `rearmSameTime`
found once: 98 ms). So one turn of the design (§4.2: marker + fallback alarm + `sync()`, a batch, the re-arm) costs
about **190 ms of wall time** at p50: 100 turns ≈ **16–21 s** with empty handlers, not §4.3's 5–7 s. That is a floor;
the handlers add their own time. Every sync object's boot id differs between the `/where` reads before and after the
chains (`sync.objects` vs `sync.after` in the evidence): each got a new instance during the run, which likely explains
the outliers (187 ms in the alarm, 298 ms gaps).

## Consequences for the design (`docs/design/due-indexes.md`)

- **§4.4 stands.** The decision rule's first branch holds: the synced fallback alarm is kept after a throw, a CPU kill
  and a memory kill, and fires at its time. It does better than §4.4 assumed: with an alarm present in storage after
  the failed invocation (a `sync()`ed one always is; an unsynced one is lost with a kill and the platform retries,
  `cpu-set`), the platform does not retry, so with §4.2's `sync()` the fallback is not a backstop "after the platform's
  retries are spent" but the only wake after a crash. The maintenance fallback path ("a meta time read by the hourly
  maintenance's arm") is not needed and is removed from §4.4.
- **Not measured, inferred** (question 2's last part included): that a platform retry (`retryCount` ≥ 1) that sets and
  syncs an alarm and then dies behaves the same, and that a fallback-fired invocation that dies with no alarm set gets
  a fresh budget of 6 retries (its `retryCount` 0 suggests it). Probes for a later spike: that retry case, and a memory
  kill with no alarm set.
- **The `sync()` before any handler is required** (§4.2 step 2 already says so): without it, a kill loses the marker
  and the fallback alarm, and the crash is redelivered uncharged by the platform's retry (`cpu-set`).
- **A crash costs the fallback's delay** before the next turn, not the platform's 2–6 s. At a flat `DUE_FALLBACK_MS`
  (60 s), a row that always kills the isolate parks after up to ⌈log₂ batch⌉ + `maxAttempts` crashes (§5.3), about 12
  min at the defaults; the design's revision 5 (from this spike's review) backs the fallback off instead, 2 s doubling
  per consecutive crash up to 60 s.
- **§4.3's numbers are replaced** (the decision rule's second branch: the in-alarm `sync()` p50 is 78 ms > 40 ms, and
  100 turns take 16–21 s > 7 s): a turn costs ~190 ms of wall time, half of it the alarm's own re-fire and half the
  fallback alarm's write in the `sync()`; 10,000 due rows at `batch: 100` drain in ≥ 19 s (the alarm floor) + handler
  time. §14's expected value changes with it.
- **A cheaper variant, deferred, not rejected (approval point 4's alternative, design §4.4):** keep the marker in every
  turn (a meta-only `sync()`, 15 ms from a request) but write the fallback alarm only in a turn that starts by finding
  a marker, i.e. the turn after a crash. The first crash is then woken by the platform's retry (~6 s, measured), whose
  turn charges it and sets the fallback before running anything, and later crashes by the fallback. An estimated
  ~110 ms per healthy turn (100 turns ≈ 11 s; not measured as such) at the price of a second protocol path. It changes
  no format; before it: measure the meta-only `sync()` inside an alarm turn, a memory kill with no alarm set (retried
  like a CPU kill?), and `setAlarm` at `retryCount` ≥ 1, and add the two-path protocol to the model with a seed.
- **The bigger lever (approval point 3's measured alternative, after slice 2):** loop several batches inside one alarm
  invocation; every batch after the first skips the re-fire and the fallback's write, about 170 of the 190 ms, at the
  price of longer holds and a wider rollback on a crash.
- **From this spike's review (the design's revision 5):** a kill rolls back every unsynced write (`cpu-set`), so a turn
  with several batches loses all of them and the marker holds them all; the design charges nothing for such a marker
  and runs its batches alone until one crashes alone.

## Resources created and deleted

- Created: the Worker `ember-bench-due-r20-bbe578` and its DO namespace (`Probe`, SQLite), nothing else.
- Deleted at 18:34:08 UTC with `wrangler delete --name ember-bench-due-r20-bbe578 --force` ("Successfully deleted").
  The account's script list and DO namespace list were read afterwards: **0 `ember-bench-due-r20-*` scripts, 0
  namespaces** (`evidence/due-alarm-r20.json` `cleanup`).
