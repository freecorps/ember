# Bucketed catalog: R18 probe against a real subrequest budget (issue #218, slice 3b)

Run on 2026-12-08 between 02:02 and 03:02 UTC on the FreeCorps account (`<ACCOUNT_ID>`, Workers Paid), against one
disposable Worker, `ember-bench-r18-r33b91`. Every resource was named `ember-bench-*` and deleted at the end (see
"Teardown").

This is the remote run that docs/design/catalog.md §12 asks for before slice 3b merges: "against a real exhausted
budget (DD3) … with … the subrequest limit set to 50 at N = 32 (if the pinned Miniflare cannot enforce one, R18 runs
the same test on a disposable … Worker)". The pinned Miniflare does not enforce `limits.subrequests` (found while
writing slice 3b), so this is the one run that shows the platform's own behaviour. It also measures three cheap rows of
§14: whether Durable Object RPCs count against the subrequest limit, whether they share the 6 simultaneous
connections, and the CPU time of one reader page.

**The headline: Durable Object RPCs do not count against `limits.subrequests`.** They have a cap of their own, 1,000
calls per invocation, which the configured limit of 50 did not change. So §12's test cannot happen as written: a page of
1,000 does not exhaust a 50-subrequest budget, because its scheduling calls are DO RPCs. The same mechanics did run
against the real cap of 1,000 instead: a page that ran out recorded nothing, the open attempt halved the page, and the
run settled at **962 = 1,000 − 38** after 4 failed pages. Details and the other contradictions of the note are in
"What this changes in the note".

## Setup

- **Target.** The script writes a real Ember project (`ember init`, project `bench-r18`, env `r33b91`) and deploys it
  with the CLI's own `deploy()` (`ember deploy`):
  - `resources.actions: true`, so actions run in the Worker's queue consumer, a Worker invocation the limits apply to;
  - `registry: false` (no D1), metrics off;
  - shard kinds `a` (the fan-out's) and `t` (the CPU page's), placed with `locationHint: "enam"`;
  - the audit component (`@freecorps/ember-audit`, from the repo's source) with `shardKinds: ["a"]`, `archive: false`
    (no R2: the fan-out does not depend on it, only each shard's batch does) and its daily cron at 12 UTC, away from
    the run.
- **The catalog's test flag is compiled in.** The probe Worker is the one Worker that carries `__EMBER_DIR_TEST__`:
  - Without it the runtime ignores `EMBER_DIR_LAYOUT` and never reads the buckets (`DIR_TEST_FLAG` in
    `packages/runtime/src/directory.ts`: "never a Worker var or secret, so no deployed Worker carries it"). A real
    budget at N = 32 cannot be shown on any other build.
  - The script sets it in-process on the CLI's `WORKER_BUILD_OPTIONS.define` before `deploy()`. An esbuild plugin points
    `@freecorps/ember-runtime/worker-entry` at [`workers/catalog-r18-entry.ts`](workers/catalog-r18-entry.ts): the
    runtime's own entry plus a few admin-token routes under `/r18/` (adopt, import, occupancy, the RPC and fetch
    counters, one reader page, a no-op).
  - Nothing in `packages/` was changed for it.
- **After the deploy**, through the Cloudflare API:
  - the secret `EMBER_DIR_LAYOUT = buckets:32:r18-<random>:60` (a new version, deployed at once);
  - `limits.subrequests = 50` through `PATCH …/settings`, read back as `{"subrequests":50}`.
  - The PATCH must restate the Worker's Durable Object `exports`. Without them Cloudflare answered 100402
    `Durable Object exports reconciliation failed: [provisioned_class_missing_from_config] class 'Shard' …`. That is a
    note for any tool that patches an Ember Worker's settings.
  - `EMBER_SUBREQUESTS` was left unset, so the platform's own limit is what fires (DD3), not the reader's count.
- **The catalog.** The root adopted the layout record (`adopt`, as `directory-reader.test.ts`'s `beforeAll` does).
  Synthetic rows went straight into the 32 buckets through `dirImport`:
  - kind `t`: 2,400 shards, 57–93 per bucket;
  - kind `a`: 320 shards (6–16 per bucket), later grown to 5,000 (133–179 per bucket).
  - The root listed all 32 buckets as occupied for both kinds. No row holds user data.
- **What the laptop did.** It deployed, then drove the `/r18/` routes and the admin API (`/api/_ember/run` of
  `@audit/lib:archive`, `@audit/lib:fanBegin` and `@audit/lib:fanState`). It polled the `fanout` row every 1.5–3 s.
  Every page of the fan-out ran inside Cloudflare, in the queue consumer.
- **Raw numbers.** [`evidence/catalog-r18.json`](evidence/catalog-r18.json); the log is
  [`evidence/catalog-r18-log.txt`](evidence/catalog-r18-log.txt) (account id, subdomain, admin token and resource ids
  redacted).

### Reproduce

```sh
bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/catalog-r18.ts
# or phases, in order: deploy | setup | rpc | concurrency | page | fanout | grow | fanout2 | resume | analytics | destroy
```

The script resolves the token the way `ember deploy` does. It refuses any resource not named `ember-bench-*`, and when
`destroy` is among the phases it tears down in a `finally`. The run recorded here went phase by phase in separate
processes; the state file (git-ignored) keeps the id and admin token between them:

1. `deploy`, then `setup rpc`.
2. `deploy rpc` again, after adding the `par` and `mixed` routes.
3. `page fanout`, `analytics`, `grow fanout2`.
4. A scratch copy of `resume` with a tail session open (its events were not needed; the results came from the `fanout`
   row). Then the concurrency series by hand (now the `concurrency` phase).
5. `destroy`, then `analytics` after the teardown.

## Results

### What counts against `limits.subrequests = 50`

Each route makes its calls in one invocation, then one more DO RPC and one more fetch after the first failure.

| Calls in one invocation | Succeeded | First failure | A DO RPC after it | A fetch after it |
|---|---|---|---|---|
| 60 external fetches | 50 | call 51: `Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits` | ok | same error |
| 60 DO RPCs, one stub | 60 | none | — | — |
| 60 DO RPCs, a fresh stub per call | 60 | none | — | — |
| 60 DO RPCs, the 32 buckets in turn | 60 | none | — | — |
| 45 DO RPCs, then 55 fetches | 95 | call 96 (the 51st fetch): `Too many subrequests …` | ok | same error |
| 1,100 DO RPCs, 32 in flight | 1,000 | call 1,001: `Too many API requests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits` | same error | ok |
| 10,100 DO RPCs, 50 in flight | 1,000 | call 1,001: `Too many API requests …` | same error | ok |

- **The configured limit counts fetches only.** 45 DO RPCs before the fetches left all 50 fetches available.
- **DO RPCs have a separate cap of 1,000 per invocation**, with its own message ("API requests"). Once it is reached,
  every later DO RPC of the invocation fails, and fetches still work. The reverse holds for the fetch limit. With
  calls in flight, the "succeeded" column of the raw data reads 969 and 951, because calls still in flight when the
  first one failed are not counted. The 1,001st call is the first refused. The fan-out below confirms 1,000 on its own.
- **Not measured here**: whether a higher `limits.subrequests` raises the 1,000 cap, and the Free plan's caps (no Free
  account was used).
- **Cloudflare still reports DO RPCs as "subrequests"** in GraphQL (`workersInvocationsAdaptive.sum.subrequests`):
  2,720 for the 80 reader pages, exactly 34 per page.

### DO RPCs share the 6 simultaneous connections

96 DO RPCs (the 32 buckets in turn, about 120 ms each from the Worker's colo to `enam`), with 1 to 32 in flight:

| In flight | 1 | 2 | 4 | 6 | 8 | 12 | 32 |
|---|---|---|---|---|---|---|---|
| Time (ms) | 11,819 | 5,554 | 2,781 | 1,928 | 1,812 | 1,834 | 1,814 |

The speedup stops at 6: beyond it, calls queue. The 1,000-call runs agree: 1,000 calls at 32 or 50 in flight took
19–21 s, about 1,000 / 6 × 120 ms. For the reader, `MERGE_IN_FLIGHT = 32` therefore runs 6 at a time. A 34-call page
took 0.83–0.85 s from the laptop (latency only, as §14 expected).

### CPU time of one reader page

The reader page was `GET /r18/page?kind=t&limit=1000`, i.e. the runtime's `readCatalogPage` over kind `t` with a fresh
`SubrequestBudget(50)`:
- 1 occupancy read, 32 bucket pages and 1 legacy page: **34 calls** (`spent: 34`, so it fits a 50-call budget with 2 in
  reserve);
- ≈ 1,568 rows fetched (m = 49 per bucket), merged into 1,000 rows.

80 pages in one quiet window, then 80 no-op requests; Worker CPU from Cloudflare's `workersInvocationsAdaptive`
(Workers Paid, the same isolate CPU accounting as Free):

| Window | Requests | CPU p25 | p50 | p75 | p90 | p99 |
|---|---|---|---|---|---|---|
| Reader page (34 calls, 1,000 rows out of ≈ 1,568) | 80 | 9.26 ms | **10.36 ms** | 11.17 ms | 12.52 ms | 28.18 ms |
| No-op | 83 | 0.24 ms | 0.29 ms | 0.30 ms | 0.35 ms | 102 ms |

- The page's median is above the Free plan's 10 ms. Most of it is receiving ≈ 1,568 rows over RPC and merging them;
  the no-op baseline is 0.29 ms.
- The no-op window's p99 and its 3 extra requests are the fan-out's first admin call, which started in the window's
  last second.
- Every one of the 80 pages returned 1,000 rows with `spent: 34` and no error.

### The audit fan-out against the real budget (§12, DD3)

Three runs of the cron's fan-out (`archive { fanOut: true }` on `global:main`), followed through the `fanout` row:

| Attempt | Page | From | Outcome | Time |
|---|---|---|---|---|
| **Run 1: 320 shards of `a`** | | | | |
| 1 | 1,000 | start | **fits**: lists 320, schedules 320 (≈ 38 + 320 DO calls), short page so the size is kept, run ends | 92 s |
| **Run 2: 5,000 shards of `a`** | | | | |
| 2 | 1,000 | start | **runs out**: the 1,001st DO call is refused, and so is the end mutation, so **nothing is recorded** | — |
| | | | 5 min later the attempt is found open (the job's lease re-ran it; the watchdog was due within 0.1 s): a budget failure, **page halved to 500** | 300 s |
| 3 | 500 | start | fits (full: `good` 500) | 71 s |
| 4 | 750 | a00499 | fits | 170 s |
| 5 | 875 | a01249 | fits | 202 s |
| 6 | 937 | a02124 | **a recorded non-budget failure** (`other`): cursor and size kept, the kind waits for the next daily run | 253 s |
| **Run 3: the same run resumed (`fanBegin` → `resumed`, lap 2)** | | | | |
| 7 | 937 | a02124 | fits (so attempt 6's failure was transient) | 201 s |
| 8 | 968 | a03061 | runs out, nothing recorded; found open after 5 min → 952 (midpoint of 937 and 968) | 300 s |
| 9 | 952 | a03061 | fits | 165 s |
| 10 | 960 | a04013 | fits | 207 s |
| 11 | 964 | a04973 | the kind's short last page (27 shards): ok, size kept; lap 2 goes round once more from the start | 4 s |
| 12 | 964 | start | runs out → 962 | 300 s |
| 13 | 962 | start | fits | 155 s |
| 14 | 963 | a00961 | runs out → **962** (`good` 962, `bad` 963): **settled** | 300 s |

Teardown stopped run 3 at attempt 15, a page of 962. Then:

- **The mechanics hold against the real platform:**
  - a page that runs out records nothing (its end mutation is refused like every later DO call);
  - the next run of the page finds the attempt open and treats it as a budget failure;
  - the page halves, regrows on full pages only, and keeps its size on a short last page;
  - a resumed run goes round once more (lap 2).
- **It settled at 962 after 4 failed pages** (1,000, 968, 964, 963), within §9.6's bound of ⌈log₂ 1000⌉ = 10.
- **The 38 other calls of a page**, checked arithmetically: 962 + 38 = 1,000. They are 1 job claim by the queue
  consumer, the write-ahead `fanStart`, the listing's 34 calls (occupancy, 32 buckets, legacy), the end `fanEnd`, and 1
  job settle. The note's arithmetic counted the write-ahead and end mutations but not the consumer's claim and settle,
  which share the same invocation.
- **The open attempt was found by the job's lease, not the watchdog.** A page that runs out cannot settle its own job,
  so the job's 5-minute lease re-runs it. Its `fanStart` sees the attempt open and cancels the watchdog. That watchdog
  was due within 0.1 s of the re-run (job row "canceled" at +299.9 s), so either path gives the same result.
- **Attempt 6 failed with something other than the budget.** It was recorded as `other`, which stops the kind until
  the next daily run, as §9.6 specifies. The error string is not stored in the job row. The Workers Observability query
  answered 403 with the wrangler OAuth token, so the cause is unknown. The listing it would have made was read again
  afterwards (34 calls, 937 rows), and the same page fitted on the resumed run.

## What this changes in the note

The note is not redesigned here; these are the measured facts the design rests on:

1. **DO RPCs do not count against `limits.subrequests`** (§14 row "DO RPC / stub calls count as subrequests"). The
   design budgets them against the Free 50 / Paid 10,000 subrequest limit. On this Paid account they have their own
   cap of 1,000 per invocation, which the 50 did not change. Consequences, not fixed here:
   - **§12's DD3 test cannot fail at 14 against a 50-subrequest limit.** A page of 1,000 over 320 shards fitted, since
     its 358 calls are DO RPCs.
   - **The fan-out's settle point is set by the 1,000 cap**: 962 at N = 32 here, not 14.
   - **The reader's `SubrequestBudget` defaults to 10,000** (`subrequestCap` without `EMBER_SUBREQUESTS`), above the
     real 1,000. A `ctx.shards` page that meets the cap gets the platform's refusal, which `attempt()` retries (refused
     again) and then reports as `reason: "directory"`, not `subrequests`.
   - **`isBudgetError` (audit `fanout.ts`) matched only `/too many subrequests/i`**, not the DO cap's "Too many API
     requests". The fan-out still classified every exhaustion as a budget failure during this run, but only because
     the end mutation could not be recorded: the open attempt counts as one. Fixed in the same PR after this run:
     `isBudgetError` now matches both messages.
   - **§6.1's "≈ 17 shards per `fanOut` on Free"** assumed 50 DO calls on Free. Free's own caps were not measured here.
2. **One 34-call page costs 10.4 ms of CPU at the median, 12.5 ms at p90** (§14 row "CPU time of one page"). That is
   above the Free plan's 10 ms, so §2's fallback (smaller `m`, a page cap) is what Free needs.
3. **DO RPCs share the 6 simultaneous connections** (§14 row "DO RPC counts against the 6 simultaneous connections"):
   latency only, as the note expected. A full page is ≈ 6 round trips deep, not 1.
4. **The limits' errors** (§14 row "When an invocation exceeds its subrequest limit…"):
   - the fetch limit's message is `Too many subrequests by single Worker invocation. …`, and the DO cap's is
     `Too many API requests by single Worker invocation. …`;
   - after either, every later call of that type fails, and the other type still works.
   - Miniflare's enforcement was not tested here (slice 3b found the pinned Miniflare does not enforce it).
5. **The plan cannot be read with the wrangler OAuth token** (§14 row "The account's Workers plan can be read through
   the API"): `GET /accounts/{id}/subscriptions` answered 403. An API token with billing read was not tried.

## Cost

Cloudflare's own counters (GraphQL `durableObjectsPeriodicGroups`, both namespaces), from the first deploy to the
teardown:

| Item | Measured | Price | Cost |
|---|---|---|---|
| DO rows written | 511,575 | $1 per million (PLAN §18) | **$0.51** |
| DO rows read | 3,744,417 | $0.001 per million beyond the included 25 billion | ≈ $0.00 |
| Worker requests | ≈ 6,000 | included | $0 |
| **Total** | | | **≈ $0.51** |

- **Where the rows went:**
  - run 1: 26,584;
  - run 2 (fan-out over 5,000 shards, each of them booting and taking an archive job): 256,135;
  - run 3: 212,228;
  - the catalog import and the probes: the rest.
- **About 50 rows written per scheduled shard.** Each one is a new shard booting, registering in its bucket and in
  `global:main`, then running one archive job.
- **Within the envelope**: synthetic data only, one Worker, under 1M rows written.

## Teardown

`ember destroy` (the CLI's `destroy()`) ran at 03:01:32–03:01:46:

1. It detached the Worker from `ember-bench-r18-r33b91-actions`.
2. It deleted the Worker and the queue, with no warning and nothing kept.

The script then listed the account's resources (before → after):

| Resource | `ember-bench-*` before | `ember-bench-*` after | Account total before → after |
|---|---|---|---|
| Workers | `ember-bench-r18-r33b91` | none | 28 → 27 |
| Queues | `ember-bench-r18-r33b91-actions` | none | 7 → 6 |
| DO namespaces | `…_Shard`, `…_System` | none | 19 → 17 |
| R2 buckets | none | none | 9 → 9 |
| D1 databases | none | none | 6 → 6 |

- `GET /workers/scripts/ember-bench-r18-r33b91/settings` answered 10007 (not found).
- Neither of the two namespace ids recorded after the deploy is listed any more.
- Log line at 03:01:52: "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace
  remains".
- The gate Worker used before the run, to check that the account accepts `limits.subrequests: 50` (an empty script
  with `{"subrequests":50}` read back), was deleted through the API (10007 afterwards).

## R18 rows this settles (catalog.md §14)

| Row | Result |
|---|---|
| DO RPC / stub calls count as subrequests | **Measured: no.** A separate cap of 1,000 per invocation ("Too many API requests"), unchanged by `limits.subrequests = 50` |
| DO RPC counts against the 6 simultaneous connections | **Measured: yes.** At most 6 in flight; more queue |
| CPU time of one page (1 + 32 RPCs, k-way merge of ≈ 1,600 rows) on the Free plan's 10 ms | **Measured: p50 10.4 ms, p90 12.5 ms, p99 28.2 ms** (34 calls, 1,000 rows of ≈ 1,568) |
| When an invocation exceeds its subrequest limit, the platform throws an error the code can recognise, and every later subrequest of that invocation fails too; Miniflare … | **Measured for both limits** (messages above; later calls of the same type fail, the other type works). Miniflare not tested here |
| The account's Workers plan can be read through the API | **Not settled**: 403 with the wrangler OAuth token |

R18's other items (the Free daily quotas, secrets across rollbacks and gradual splits, `keep_bindings`, version
modules, deployments history, `ctx.id.name` across compatibility dates, lone surrogates, `created_on` and namespace
ids, D1 reads from a DO, `unixepoch('subsec')`, read replication, a bucket's hibernation) were not part of this run.

## After the run: D-41

The manager's decision D-41 (on #250) brought the code and the note in line with these results in the same PR (#312),
without redesigning. The note's Appendix A "R18" lists the changes; in short:

- **The reader's budget is the DO RPC cap.** It is the constant `DO_RPC_CAP` = 1,000. The `EMBER_SUBREQUESTS` var this
  run left unset is removed, and `SubrequestBudget` is renamed `RpcBudget`. The probe Worker
  (`workers/catalog-r18-entry.ts`) is kept as it ran, apart from that import.
- **The runtime counts every RPC an invocation makes,** including the queue consumer's claim and settle. A shard-run
  action's calls to its own shard aren't RPCs and aren't counted.
- **The tests lower the cap with a stand-in** that throws the platform's error past it, since Miniflare enforces none.
- **The audit fan-out's continuations name the attempt they follow.** A job whose settle the cap refused runs again
  after its lease and now starts nothing.
- **The repository's exhausted-budget test runs the real fan-out through the real queue consumer**
  (`packages/audit/test/workerd/budget.workerd.test.ts`) and settles at the cap less the page's fixed calls.
- **The "962 = 1,000 − 38" arithmetic above is not exact.** The page of 963 ran out although its claim, write-ahead,
  34 listing calls, 963 scheduling calls and end make exactly 1,000. A queue batch is one invocation and shares the
  cap with its other jobs (here, the scheduled shards' own archive jobs). The likeliest explanation is that one such
  job shared the batch. So the note states 962 as measured, not derived.
- **The cap also bounds `fanOut`:** about 1,000 targets per invocation, which predates #218 (#316). It bounds a page
  too: at N ≥ 1024 a kind occupying more than about 996 buckets cannot be listed in one invocation, which the note
  leaves open in §16 Q2.
