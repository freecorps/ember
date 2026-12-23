# R26: a job that is always killed, on Cloudflare (#505)

Ember with the fix of [partial-writes.md](../../design/partial-writes.md) §11, on a real deployment. Driver:
[`scripts/killed-jobs.ts`](scripts/killed-jobs.ts) (`selftest | local | remote | destroy <run id>`), its rules: [`scripts/killed-jobs-rules.ts`](scripts/killed-jobs-rules.ts). App hook: [`workers/killed-jobs-hook.ts`](workers/killed-jobs-hook.ts).
Evidence: `evidence/killed-jobs-r26*`, each run in files of its own.

## Plan (written before the run)

**Not measured before:** that a platform retry which sets an alarm and ends well gets a new set of retries; the marker's `sync()` inside an
alarm; that an alarm turn has a CPU limit of its own; that one turn of the event loop commits what ran before it; and the whole case.

One Worker, `limits.cpuMs` 2,000, the runtime as it ships. The hook changes nothing of what a turn does, but for two shards below. It logs each alarm
turn and each alarm set, and each handler logs its start before it does anything, so a killed one is heard. Shards run **one after the
other**: a kill ends every object of its isolate.

| Shard | Jobs, all due at one moment |
|---|---|
| `cpu-0..3` | a killer (endless loop), then 69 good ones; 5 due rows |
| `mem-0..3` | a killer (allocates without end), then 69 good ones; 5 due rows. The CPU limit may end some of its tries: both are kills |
| `acted` | an action that ends at once, a killer by CPU, then 20 good ones |
| `act` | an action that runs in the shard and loops for ever before any I/O, then 20 good mutations. The hook gives it 2 attempts instead of 5: each is found lost 5 minutes after it began |
| `eight` | 8 killers by CPU, then 42 good ones |
| `together` | 50 good ones that take about 100 ms of CPU each: 5 s, over the limit together |
| `timed` | 100 good ones, 250 ms apart. The hook gives this shard one suspect that does not exist, so that every turn writes its marker |

The first group holds 50 jobs, so 20 of the 70 are behind it. `cpu-0`, `cpu-1`, `mem-0` and `mem-1` also hold one row due a day later. An alarm set for
that row alone would stall the shard and fail rule 3. The row itself is left out of the checks of what is due and delivered, but it must still be there.

### The rules

1. **A killer fails.** Every killer ends `failed` with `JobKilled` after 5 counted attempts, and starts at most 7 times (`eight`: all together at most 42;
   `acted`: 8, because the alarm set for the action that ended stands in for the platform's retry, so one more start leaves no sign: partial-writes.md §11.2;
   `act`: 2 attempts, at most 3 starts). For memory this and rule 2 are *not shown* unless the tail names `exceededMemory` as the end of at least
   one turn of the `mem-*` shards.
2. **The others run.** Every good job of these shards ends `success` with 1 attempt, and saved its row exactly once. Every due row is delivered exactly once.
3. **The alarm is never lost.** No shard is left with work and no alarm: each ends by itself, with no request between the scheduling and the end.
   The driver listens to the tail, and sends the first request when 60 s have passed without a line. That request finds no unfinished job and no
   row still due, and no job starts after it. This holds for all 13 shards. In `together` alone a counted attempt is allowed (rule 4).
4. **Nobody pays for others.** In `together` all 50 succeed and none fails. An attempt may be counted. With no kill at all, the 50 were not over the limit: *not shown*.
5. **The marker's `sync()`** in an alarm: p50, p95, no limit. Reported, with the rows written as Cloudflare counts them.
6. **What ended is committed.** In `acted` the action that ended before the killer ran in the same turn started once, and no attempt more is counted.

A shard that is not over 8 minutes after its jobs were due (`eight`: 12, `act`: 15) fails rules 1 to 3. So does a shard whose run ended in an error; if it
could not be prepared, the run is also invalid.

**Reported, with no rule: what each boot read from `getAlarm()`,** per shard: null, overdue or ahead, and whether an alarm turn followed at once. Nobody has measured
what an alarm turn's own boot reads on Cloudflare after a kill, and the fault that the row a day later is there for needs a null.

**Invalid:** the tail heard nothing; a shard could not be prepared. A failed rule is a result: it is reported and not run again.

**The run stops itself,** its shard fails and no other starts, when one shard passes 500 alarm turns, when all of them have written 20,000 rows as
Cloudflare counts them (asked once a minute; it lags by minutes, and the cap on turns does not), or after 60 minutes. The teardown runs whatever the
rules or the evidence do.

**Rows written, estimated:** about 740 jobs at about 12 rows each, and the bookkeeping: about 10,000. **Resources:** one Worker `ember-bench-505-<run>-…`
with its namespaces, and one D1 registry of the same prefix. No new kind of paid resource. The driver lists them before and after, and tears down whatever happens.

**`selftest`** judges 77 made-up results, each with one fault, and four ends of a run (the rules throw, the run throws): no build, no network.

**Local pass** (`local`, workerd without limits): checks the harness and rules 1 and 2 (for memory they stay *not shown*), nothing about the platform. Locally the boot after such a kill reads the overdue
alarm, not null, so this pass cannot show the fault that the row a day later is there for: with the old boot, `local cpu-0` passed too. The kill there is a commit that
SQLite refuses. It lets the turn go on until that commit, so the hook hears nothing more from an object that is already dead. An earlier local pass
did not do so, counted the later killers of a group as started, and gave 56 starts for `eight` where a real kill gives at most 42.

## Results (2026-12-23, run `238ba1`, commit `88656ba48`)

**6 rules passed, none failed, 3 were not shown, no invalid condition.** It ran once. About 56 minutes from the first shard to the last, no cap reached. Everything created was
deleted, checked by listing. Evidence: `evidence/killed-jobs-r26-238ba1.json`, `evidence/killed-jobs-r26-238ba1-log.txt`.

| Rule | Verdict | Measured |
|---|---|---|
| 1, CPU | passed | 13 killers in 6 shards: `JobKilled`, 5 counted attempts. Starts: 7 each, `eight` 42, `acted` 7; `cpu-0` 5 heard |
| 1, action | passed | 2 counted attempts, 3 starts |
| 1, memory | **not shown** | the 4 killers failed with `JobKilled` after 5 attempts and 7 starts, but no turn ended as `exceededMemory` |
| 2, CPU and action | passed | 358 good jobs: 1 attempt and 1 row each. 20 due rows delivered once |
| 2, memory | **not shown** | 276 good jobs and 20 due rows, the same, for the same reason |
| 3 | passed | 13 of 13 shards ended by themselves. The first request found nothing left, and woke nothing |
| 4 | **not shown** | the 50 jobs ran in one turn with no kill |
| 5, reported | | `sync()` of the marker in an alarm: p50 23 ms, p95 24, max 27 (100 turns). 10,262 rows written, read a minute after the end |
| 6 | passed | the action that ended before the killer: 1 start, 1 attempt |

| Shards | Killed turns heard | Ended as | Most in a row |
|---|---|---|---|
| `cpu-0..3` | 26 | `exceededCpu` | 2 |
| `eight` | 42 | `exceededCpu` | 2 |
| `acted` | 7 | `exceededCpu` | 1, with the turn that had set an alarm for the action taken as ended |
| `act` | 3 | `exceededCpu` | |
| `mem-0..3` | 28 | `exception` | 2 |

- **`cpu-0` heard 5 starts, not 7.** Its first line came 16.5 s after its jobs were due, and by then the attempts were at the third turn's step. The tail most likely lost the first two turns; the database has all 5 counted attempts.
- **Memory.** R24 had shown that a memory kill inside a guarded transaction mostly ends as `exception`, with the violated key in its message. The rule here asked for `exceededMemory` only, and the driver kept no message.
  So the kills are real (the attempts were counted by the marker), and what ended them is not shown. That is a fault of the plan. The rule was not changed after the run.
- **`together`.** The rounds of 100 ms were measured from outside, and 50 of them were not over the limit of 2 s in a turn. Why is not isolated.
- **What a boot reads:** 127 boots of an alarm turn read an overdue alarm, none a null and none a time ahead. One other boot read a time ahead (`together`). So the row a day later could not show the old fault here either.
- **`acted`: 7 starts where the local pass had 8.** Locally the turn after the first kill comes at once and sees no sign. Here it came 7.1 s after the killer was due, over the 5 s that count as a sign.

**Found, not looked for: an alarm that comes up to 60 s late.** In 8 of the 10 shards with a mutation that kills the retries of a killer stopped for 26 to 60 s, once to three times. `tries` in the evidence (each turn's time) shows when:

| The normal turn at a suspect's next due time (2, 4 or 8 s after the kill was recorded) | Cases | The next turn came |
|---|---|---|
| began in that same millisecond | 19 | 26 to 60 s later, in 19 |
| began 1 ms or more after it | 8 | 32 to 56 ms later, in 8 |

The late turns of one shard are 60.0 to 60.2 s apart. That turn leaves the suspect due, and arms the alarm at its `run_at`, which in the first line is the very time that is firing. The cause is read from the code of Ember and workerd, not
isolated by an experiment: partial-writes.md §2 and §11.4 (fixed since, #561). No work was lost and rule 3 holds, but the shard's scheduled work can wait that long.
