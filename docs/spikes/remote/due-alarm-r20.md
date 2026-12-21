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

_Filled in after the run._
