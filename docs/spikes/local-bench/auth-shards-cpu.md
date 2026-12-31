# Where N > 1's Auth DO CPU per operation goes (#250, D-109)

R8 (docs/spikes/remote/auth-shards-r8-results.md, attempt 4) measured on Cloudflare that an Auth Durable Object operation
costs more billed CPU on an ordinary shard at `ember.shards` = 8 than at N = 1: 1.25–1.4× for `get-session` (gs),
`/token` (r), the session lookup (lk, se), 1.9–2.4× for sign-in (si) and sign-up (su). This slice measures, locally and
deterministically, the Auth DO's own CPU per operation at N = 1 and N = 8, attributes the N = 8 delta to code, and
checks how much of the remote ratio that explains. Research only: nothing under `packages/*/src` changed.

## Answer in short

- **Per-request work that only N > 1 does is real, but small**: locally +8% (gs), +13% (r), +25% (si), +26% (su)
  of the Auth DO's CPU per operation (lk's ~14 µs is below the drift between its two N = 1 passes, so no lk ratio is
  claimed); the R8 mix's Auth DO CPU goes from 486 to 540 µs per mix operation
  (1.11×). Most of it is plumbing around the request (the `#handle` header strip, the reservation scope's
  `sqlite_sequence` reads, the router's and adapter's wrappers, `place()`'s HMAC), not the sharding protocol itself.
- **Per-shard background CPU (hypothesis 2) is not it**: R8's idle minute and the minutes between steps have no Auth DO
  invocation at N = 1 or N = 8, and the ratio is the same for operations whose per-shard rates differ 2.5× (lk at 18.75/s,
  gs at 7.5/s per shard). A fixed per-shard cost per second would hit the slower one harder.
- **The extra DO invocations are the second source**: N = 8 calls the Auth DO 4 times per si (the request, the routed
  limiter `consume`, the credential hash and A18's pad hash) instead of 2, and 2 times per su instead of 1. Each costs
  ~0.22 ms of billed CPU on Cloudflare regardless of what it runs (fitted below).
- **Together they predict remote ratios of 1.08 (gs), 1.12 (r), 1.34 (si), 1.30 (su)**, a mix ratio of 1.11
  (lk's 1.03 is the model's, not measured).
  R8's matched-rate comparison (`scripts/auth-r8-analyze.ts`, `matchedRate`: each N = 8 shard against N = 1's ramp at
  the *same* per-shard ok rate) found the ordinary shards at **1.20–1.32×** (attempt 4, u = 0.8, 109–111 ok/s per shard
  against N = 1's 109.5 ok/s point) and 1.10–1.32× (run 1). The code explains ~1.11× of it; **the remaining
  ~1.08–1.19× at matched rates points to the hosts**. The per-isolate rate is equal there, so rate effects (cold caches
  between requests, slower JIT tier-up in time) cannot explain it; they can only add to the fixed steps' per-op ratios
  (1.25–1.4 for gs, r, lk; 1.9–2.4 for si, su), where each N = 8 shard serves 1/8 of N = 1's rate. N = 1's host was
  never calibrated, and across attempt 4's eight shards the matched-rate ratio follows the calibration (`cal-ramp`: ordinary
  shards at 1.27–1.40 Cloudflare CPU ms per unit: 1.20–1.32×; the other four at 1.74–2.15: 2.37–3.73×). So N = 8's ordinary
  hosts may be slower than N = 1's, or contended (attempt 4 put three shards in ATL and three in MIA). The remote check
  below is an N = 1 run with the same calibration.
- **Fixes**: three code changes (A–C) remove at most ~21 µs of the 53 µs local mix delta, about −73 µs of billed CPU
  per mix operation on Cloudflare (≈ −3% at N = 8), each bounded by the attribution rows it removes. A fourth idea (D)
  has no measured gain. None of them touches a security property. On their own they do not get N = 8 to D-104's bar
  (see "Expected total").

## Method

`docs/spikes/local-bench/auth-shards-cpu.ts` builds R8's bench app exactly as `scripts/auth-r8.ts` does (the CLI's
project with R8's schema, the bench shim `auth-r8/shim.ts` without its probe, `ember.shards` N, `refresh.mode` `worker`,
`jwtTtl` 30m, location hint `enam`, the production Worker build: minified, `NODE_ENV` production, no `keepNames`) and
serves it on Miniflare 5 with two changes:

1. **The Auth DO class runs in a Worker of its own** (`auth-iso`), so it has its own V8 isolate, as on Cloudflare
   where an Auth shard never shares the app Worker's isolate. The app Worker's `AUTH` binding points to it, and its own
   DO bindings point back to the app (the Shard, System and Auth namespaces it calls).
2. **The Auth isolate is profiled through the V8 inspector** (`Profiler.setSamplingInterval` 50 µs; the effective tick
   on macOS is 77 µs). Operations are sent one at a time, never overlapping, so each operation's CPU is its own.

The Auth DO's CPU per operation is the **number of busy samples × the tick** / operations. The tick is the
sampler's, one per run: the sample-weighted median of every round's own median short delta, pooled over all ops of
that run. lk's rounds have too few consecutive samples for a tick of their own (null in 4 of 5 rounds at N = 1, 3 of
5 at N = 8), so they use the run's. The per-round ticks are 77 or 78 µs: integer medians of an interval near 77.5 µs.
With each op's own tick instead, gs's ratio is 1.076 instead of 1.083 and every other op's is unchanged to three
decimals. Summing the samples' time
deltas is wrong here: workerd runs every isolate on one thread under V8 lockers, V8 skips a sample while the profiled
isolate is not locked, and the next sample's delta then spans the other isolate's work (the app Worker's 35 ms scrypt
showed up as `place()` time before this was fixed). Busy samples count only the time the Auth isolate actually ran:
JavaScript, the SQLite and WebCrypto calls made from it, GC; not workerd's C++ outside V8 (the "workerd µs/op" column,
the whole process's CPU from `ps`, includes the Worker, the scrypt and the RPC transport).

Operations (R8's mix, synthetic users from `auth-r8/derive.ts`, 4000 seeded through the shim's `_bench/seed`):

| op | request | DO invocations N = 1 → N = 8 |
|---|---|---|
| gs | `GET /api/auth/get-session`, bearer, `x-ember-grant: none` | 1 → 1 |
| r | `GET /api/auth/token`, bearer | 1 → 1 |
| si | `POST /api/auth/sign-in/email`, a fresh `x-bench-ip` each | 2 → 4 (request, `consume`, `credentialHash`, A18 pad) |
| su | `POST /api/auth/sign-up/email`, a new email each | 1 → 2 (request, `consume`) |
| lk | the DO's session lookup (`_bench/lookup`, what `se` reaches) | 1 → 1 |

(The invocation counts come from the R8 shim's dry-run probe.) Each operation gets 400 warm-up operations, then 5
rounds of 400 (si, su: 200; lk: 1200), each round its own profile. N = 1, then N = 8, then N = 1 again (`ORDER=aba`) to
check drift. The two N = 1 passes' medians agree within 2% on gs, r and si and 3% on su; **lk's do not (9 vs
18 µs/op, 2.07×)**. At ~14 µs per op, lk is ~0.2 busy samples per operation, so its local ratio is not a measured effect
and no conclusion here rests on it (see the drift table below).

Attribution maps each sample's stack through the bundle's source map to `packages/auth/src/<file>:<line>` and charges
the sample to its **innermost Ember auth frame** (Better Auth's, the platform's and GC samples without one are "no
Ember auth frame"); the per-function diff N = 8 − N = 1 is the delta's breakdown. The script's `owned` subcommand prints
it, `stacks` prints the full stacks under a given frame.

Environment: Apple M3, macOS 27.2.1, Bun 1.4.2, workerd 1.20261103.1, Miniflare 5.20261103.0-beta, Better Auth 1.7.28.

### Reproduce

`/tmp/claude-501/heavy.sh <cmd…>` is the local helper this work ran under. It takes the heavy-suite lock for one command
and waits while another holder's process is alive (AGENTS.md: the dev laptop is modest, avoid running more than one heavy
test suite or build at a time). It is not in the repository. On a machine without it, run the same command without
the prefix, with nothing else heavy running, e.g.
`LABEL=min ORDER=aba K=400 WARMUP=400 bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts`.
`analyze`, `owned` and `stacks` only re-read saved files and need no lock.

```sh
# the main run (≈ 15 min; heavy: under the lock)
LABEL=min ORDER=aba K=400 WARMUP=400 /tmp/claude-501/heavy.sh \
  bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts
# re-read its summary and profiles: the tables, the drift check and the mix, then the attribution by innermost Ember frame
LABEL=min bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts analyze
LABEL=min bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts owned
# the warm-up curves (fresh isolate, no warm-up)
LABEL=warm OPS=gs WINDOWS=50,50,100,200,400,800,1600,3200 /tmp/claude-501/heavy.sh bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts
LABEL=warm-si OPS=si WINDOWS=25,25,50,100,200,400 /tmp/claude-501/heavy.sh bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts
# the unminified, keepNames build
MINIFY=0 LABEL=main ORDER=aba K=400 WARMUP=400 /tmp/claude-501/heavy.sh bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts
```

Profiles go to `packages/cli/.tmp/auth-cpu/profiles/` (not committed); summaries to
`docs/spikes/local-bench/evidence/auth-shards-cpu-<LABEL>.json`. Evidence of this write-up:

- `evidence/auth-shards-cpu-min-analysis.txt`: the output of `analyze` then `owned` on the main run's saved summary and
  profiles. **Every local number in the tables below comes from this file.** Every frame in it is source-mapped:
  `stacks` finds no stack with an unmapped frame for any op at either N, so its N = 8 − N = 1 rows compare the same
  source positions.
- `evidence/auth-shards-cpu-min.{json,txt}`: the main run's summary (per round: operations, busy samples, tick, workerd
  CPU) and its log. The log's per-pass progress lines and its first table were printed before two fixes in the script.
  The progress lines counted the current op's rounds twice in the tick median, which changed one pass's tick from 77 to
  78 µs; that is where the log's gs 824 (793–914) differs from 814 (783–903). The table took the upper middle value as
  the median of the 10 N = 1 rounds. The attribution in the log is byte-identical to the re-run's.
- `-unminified.json` with `-unminified-analysis.txt` (the `keepNames` build), `-warm.{json,txt}`, `-warm-si.{json,txt}`,
  `-warm-su.{json,txt}` (warm-up curves; their window tables never used either code path).

## Local result: Auth DO CPU per operation

Main run (`min`), median (range) over 5 rounds; N = 1 pools both passes (10 rounds; the median of an even count is
the mean of the two middle values). Source: `evidence/auth-shards-cpu-min-analysis.txt`.

| op | N = 1 µs/op | N = 8 µs/op | N8 / N1 | Δ µs/op | workerd µs/op N = 1 → 8 | remote N8 / N1 (run 1 / attempt 4) |
|---|---|---|---|---|---|---|
| gs | 822 (766–903) | 890 (854–972) | **1.08** | +68 | 1348 → 1510 | 1.40 / 1.32 |
| r | 789 (767–894) | 892 (864–1008) | **1.13** | +103 | 1418 → 1620 | 1.35 / 1.25 |
| si | 1022 (983–1265) | 1281 (1243–1434) | **1.25** | +259 | 38075 → 38810 | 2.04 / 1.91 |
| su | 1195 (1147–1376) | 1508 (1494–1743) | **1.26** | +313 | 38460 → 39040 | 2.36 / 2.29 |
| lk | 14 (8–18) | 16 (14–23) | (1.19, below drift) | (+3) | 215 → 238 | 1.36 / 1.36 |

The unminified `keepNames` build gives the same ratios (1.10, 1.13, 1.25, 1.29; `-unminified-analysis.txt`). Its N = 8
profiles carry 11–24 µs per op under `set scheduledTime` (gs 24.1, r 24.1, si 21.8, su 11.2; none in lk), which its N = 1 profiles and both minified builds do not have.
That is why the main run is minified. This run's source maps did not survive (later runs reused its build
directories), so its per-function sections are pooled by function name, not source-attributed. The write-up uses only
its ratios.

R8's mix per second (464 gs, 116 r, 46.4 si, 4.8 su, 464 lk + se on the lk path) weighs this into **486 → 540 µs of Auth
DO CPU per mix operation, 1.11×**. Share of the mix's delta: gs 54%, r 21%, si 21%, su 3%, lk 2% (lk's within drift).

The drift check, N = 1's two passes (same file):

| op | pass 1 | pass 2 | larger / smaller median |
|---|---|---|---|
| gs | 830 (766–875) | 814 (783–903) | 1.02 |
| r | 778 (767–885) | 793 (788–894) | 1.02 |
| si | 1019 (983–1265) | 1045 (986–1262) | 1.02 |
| su | 1212 (1182–1376) | 1177 (1147–1362) | 1.03 |
| lk | 9 (8–15) | 18 (13–18) | 2.07 |

gs's N = 8 − N = 1 delta (+68 µs) is ~4× the gap between the N = 1 passes (16 µs), r's (+103) ~7×, si's ~10×, su's ~9×.

### Warm-up from a fresh isolate

Same shape at both N, per operation served (µs/op per window, gs; evidence `-warm.txt`):

| ops before | 0 | 50 | 100 | 200 | 400 | 800 | 1600 |
|---|---|---|---|---|---|---|---|
| N = 1 | 1304 | 987 | 921 | 882 | 900 | 809 | 831 |
| N = 8 | 1474 | 1041 | 1023 | 964 | 966 | 875 | 890 |

si and su settle after ~25 operations (si 1574/2054 µs for the first 25, then ~1050–1130 / ~1340–1390; su
1796/2369, then ~1210–1270 / ~1580–1690). Warm-up is the same per operation at both N, so in time an N = 8 shard, at 1/8
of the rate, takes 8× longer: at R8's gs rate of 7.5/s per shard, ~800 operations is the first ~2 minutes of a step.
That explains why R8's per-minute ratios at the fixed steps (each N = 8 shard at 1/8 of N = 1's rate) are higher in minute 1 (gs 1.39–1.45, si 2.26–2.37, su 2.69–2.98) than in
minutes 2 and 3 (gs 1.29–1.38, si 1.74–1.84, su 1.88–1.96); it does not explain minutes 2 and 3.

## The N = 8 delta, attributed

µs per operation, N = 8 − N = 1, by innermost Ember auth frame (`evidence/auth-shards-cpu-min-analysis.txt`, `owned`; totals: gs 835 → 909, r 804 →
925, si 1069 → 1303, su 1223 → 1558, lk 13 → 18). Ranked by their weight in the mix (µs per mix operation, the R8
mix's per-op weights; shares are of the profile's mix delta, 57.7 µs).

| # | cause (code) | gs | r | si | su | mix µs | share of the mix delta |
|---|---|---|---|---|---|---|---|
| 1 | `#handle`'s header strip: `new Headers` + `new Request` to drop the routed-shard, route-key and active-org headers (`worker.ts:1664`) | +17 | +27 | +37 | +33 | 11.8 | 20% |
| 2 | Better Auth, GC and the platform (no Ember frame; GC ≈ half of r's) | +10 | +62 | −7 | +23 | 10.6 | 18% |
| 3 | the router's per-request scope and read wrappers (`shards/router.ts`: `route` 1012, `inRequest`'s ALS 1499/1502, `joining` 1698, owner checks 704/709) | +12 | +11 | +40 | +56 | 8.2 | 14% |
| 4 | the reservation scope's `queueSeq()` (`shards/reservations.ts:243`: `SELECT seq FROM sqlite_sequence`, read at the scope's start and end) + `inRequest` | +11 | +7 | +37 | +78 | 7.5 | 13% |
| 5 | `joinedReads`' wrapper (`adapter.ts:152`: `of(args)` builds the join list, `joining` scope) and `aroundCreate`'s (`adapter.ts:584`) | +7 | +8 | +22 | +46 | 4.9 | 8% |
| 6 | the directory lookups of the credential hash and A18's pad (`shards/directory.ts:305` `dirHome`/`entryOf`) and a create's `colocate`/`bind` (292, 319) | 0 | 0 | +46 | +24 | 2.0 | 3% |
| 7 | `place()`'s HMAC-SHA-256 (`routing.ts:134`, WebCrypto) and its callers | +2 | +1 | +35 | +37 | 2.5 | 4% |
| 8 | the outgoing DO RPC (`stub.ts:86` `apply`, the routed `consume`) | 0 | 0 | +22 | +27 | 1.1 | 2% |
| 9 | placement's `aroundCreate` (`shards/placement.ts:140`) | 0 | 0 | +23 | +12 | 1.0 | 2% |
| 10 | `#bodyKeys`' `request.clone().json()` (`worker.ts:959`) | 0 | 0 | 0 | +25 | 0.1 | 0% |
| — | the refresh feed (`refresh/feed.ts`, mostly 369) | +5 | −3 | −16 | −18 | 1.2 | 2% (noise, shifts between lines) |
| — | lk's whole delta (router scope 1499/1502, `#Ce` `worker.ts:2309`; within drift) | | | | | 2.1 | 4% |
| — | other (the rest of `worker.ts` at si/su, `shards/rate-limit.ts`, …) | | | | | 4.8 | 8% |
| | **total (profile)** | +74 | +121 | +234 | +335 | 57.7 | 100% |

Rows 1, 3, 4, 5 — request plumbing — are ~55% of the local delta; rows 6–9 are the sharding protocol's own work (the
key's directory entry, its placement, the routed limiter) and are small in the mix because only si and su do them.
lk's delta (+3–5 µs: the router's scope at 1499/1502 and `#Ce` at `worker.ts:2309`) is within its drift.

## Does local reproduce the remote ratios?

Not alone. A two-parameter model, fitted on R8's N = 1 gs and lk (attempt 4: 3.018 and 0.266 ms billed per op),
**remote ≈ 3.405 × local Auth DO CPU + 0.219 ms per DO invocation**, predicts:

| | gs | r | si | su | lk | mix |
|---|---|---|---|---|---|---|
| predicted remote N = 1 (ms) | 3.02 | 2.91 | 3.92 | 4.29 | 0.27 | 1.88 |
| observed remote N = 1 (ms, attempt 4) | 3.02 | 3.12 | 3.04 | 3.27 | 0.266 | ~1.67–1.82 |
| predicted N8 / N1 | 1.08 | 1.12 | 1.34 | 1.30 | 1.03 | 1.107 |
| observed N8 / N1, fixed steps (run 1 / attempt 4) | 1.40 / 1.32 | 1.35 / 1.25 | 2.04 / 1.91 | 2.36 / 2.29 | 1.36 / 1.36 | — |
| observed N8 / N1, matched rate, ordinary shards (run 1 / attempt 4, u = 0.8) | | | | | | 1.10–1.32 / 1.20–1.32 |

The fit uses lk's N = 1 value only for the per-invocation term. Taking lk at either pass's value (9 or 18 µs) moves it
to 0.236 or 0.204 ms. With lk's N = 8 value set equal to N = 1's (no lk delta at all), the predicted mix ratio is
1.104–1.105 instead of 1.107, and gs, r, si, su are unchanged to two decimals. The predicted lk ratio (1.03) is the
model's, not a measurement.

(si and su at N = 1 are over-predicted: remotely their scrypt runs in the Worker, and the Auth DO's sign-in under Better
Auth's own `await`s is cheaper than here; the ratios are what matters.) The predicted N = 8 − N = 1 difference is
0.201 ms per mix operation (1.884 → 2.085). The extra invocations are 0.0195 ms of it (10%). A mix operation averages
(46.4 × 2 + 4.8 × 1) / 1095.2 = 0.089 extra invocations (si 2 → 4 and su 1 → 2, weighted by their share of the
mix), × 0.219 ms. The other 0.181 ms (90%) is rows 1–10's code: 3.405 × the 53.3 µs local delta.

**The residual at matched rates points to the hosts.** The per-op ratios above come from R8's fixed steps, where each
N = 8 shard serves 1/8 of N = 1's rate. R8's `matchedRate` (`scripts/auth-r8-analyze.ts:336–376`) removes that
difference: it compares each N = 8 shard's Cloudflare CPU per mix operation with N = 1's ramp interpolated at the
same per-shard ok rate. From the analysis JSONs (`evidence/auth-r8-analysis.json` for run 1,
`auth-r8-analysis-run2-attempt4.json` for attempt 4):

| | N = 1 point | N = 8 ordinary shards | ratio | N = 8 other shards | ratio |
|---|---|---|---|---|---|
| attempt 4, u = 0.8 | 109.5 ok/s, 1.817 ms/op | 0, 2, 5, 6: 109.2–111.1 ok/s, 2.18–2.41 ms/op | 1.20–1.32 | 1, 3, 4, 7: 97.9–110.9 ok/s, 4.31–6.77 ms/op | 2.37–3.73 |
| run 1, u = 0.8 | 109.5 ok/s, 1.817 ms/op | 1–6: 108.1–113.0 ok/s, 2.00–2.40 ms/op | 1.10–1.32 | 0, 7: 2.32, 2.82 | |
| attempt 4, u = 2.35 | interpolated, 1.66–1.69 ms/op | 0, 2, 5, 6: 267–310 ok/s, 2.20–2.59 ms/op | 1.32–1.53 | 1, 3, 4, 7 | 1.95–3.96 |
| run 1, u = 2.35 | interpolated, 1.76 ms/op | 1–6: 178–185 ok/s | 1.09–1.26 | 0, 7: 2.31, 2.35 | |

At u = 0.8 the ordinary shards ran at N = 1's own lowest ramp rate, so the per-isolate rate, warm-up per second and
the time between requests are the same on both sides. Rate effects (cold caches and branch predictors between
requests, V8's tier-up taking 8× longer in time) can still add to the fixed steps' ratios, and the warm-up curves show
they do in a step's first minute. They cannot explain 1.20–1.32× at a matched rate. The code accounts for ~1.11×;
the remaining **~1.08–1.19×** is not in the code path that this profile measures, and it does not reproduce
locally, where both N run on the same core.

What R8 measured of the hosts supports this. N = 1's host was never calibrated, and on attempt 4's eight shards the
matched-rate ratio follows the calibration (Cloudflare CPU ms per calibration unit, `cal-smoke` / `cal-ramp`):

| shard (colo) | 6 (EWR) | 2 (MIA) | 5 (MIA) | 0 (ATL) | 3 (MIA) | 7 (ATL) | 1 (ORD) | 4 (ATL) |
|---|---|---|---|---|---|---|---|---|
| ms per unit | 1.289 / 1.265 | 1.241 / 1.326 | 1.346 / 1.400 | 1.292 / 1.396 | 1.854 / 1.742 | 1.873 / 1.982 | 1.993 / 2.074 | 2.130 / 2.147 |
| matched-rate ratio, u = 0.8 | 1.20 | 1.27 | 1.25 | 1.32 | 2.37 | 3.73 | 3.19 | 2.79 |

Between the two groups, a calibration unit **~1.49× costlier** goes with an Auth operation **~2.37× costlier**. That is
the `cal-ramp` medians, 2.028 ms for shards 1, 3, 4, 7 against 1.361 ms for shards 0, 2, 5, 6 (`cal-smoke` gives the
same 1.50×: 1.933 against 1.291 ms), and the matched-rate medians at u = 0.8, 2.987 against 1.260. So the Auth workload
is more sensitive to the host than the calibration loop, as auth-shards-r8-results.md notes. Read as a power law, the
Auth cost goes as the calibration unit to the power ln 2.37 / ln 1.49 ≈ 2.2. Two groups of four shards are a thin basis
for that exponent, so take it as a rough guide. At that exponent, the residual's 1.08–1.19× needs N = 1's calibration
unit only ~4–8% cheaper than the ordinary shards'. If the cost scaled one for one with the host, it would need 8–19%.
Either is a plausible difference between hosts. Two forms fit: N = 8's ordinary hosts are
slower than N = 1's, or they are contended (attempt 4 put shards 0, 4 and 7 in ATL and 2, 3 and 5 in MIA, though a
shared colo does not mean a shared machine). The ratio rising from u = 0.8 to u = 2.35 on attempt 4's ordinary shards
(1.20–1.32 → 1.32–1.53, while N = 1's cost per op falls with rate) fits contention better than a fixed host speed,
but one run cannot tell.

**Recommended remote check** (no code change): an N = 1 run with the calibration the N = 8 runs have (`cal-smoke`
and `cal-ramp`), then N = 1's Cloudflare CPU per calibration unit compared with attempt 4's ordinary shards
(1.24–1.35 ms at `cal-smoke`, 1.27–1.40 at `cal-ramp`). If N = 1's unit is ~4–19% cheaper (the range above), the host explains the
residual: normalized per calibration unit, the ordinary shards' matched-rate ratio falls to the code's ~1.1×, and
R8's comparison should be made between like hosts. If N = 1's unit is the same as theirs, the hosts are not slower,
and the residual is contention or something not yet found. A run that places N = 8's shards in distinct colos would
separate that next.

## Proposed fixes, in recommended order

Savings are local Auth DO µs per op; ×3.4 for billed CPU on Cloudflare (the model above).

**A. Pass the routing facts as `AuthHandleOptions`, not headers** (`packages/auth/src/worker.ts` `#handle`, and the
Worker's `withRoutedShard`/`keyShardOf` callers in `shards/route.ts`). Today the Worker sets `x-ember-routed-shard`,
the route key and the active-org header, and the DO copies the headers and rebuilds the `Request` to drop them before
Better Auth sees it. The DO RPC already takes `opts`; the three values can travel there and the `Request` stays as it
came. Keep the misroute self-check exactly as it is (it reads the value from `opts`); keep reading and stripping the
headers when present for one release (a Worker of the previous version during a gradual deploy). *Saves* at most `#handle`'s
whole N > 1 delta (`worker.ts:1664`: gs 16.8, r 27.4, si 36.5, su 33.0 µs), 11.7 µs per mix op (≈ −40 µs billed), plus
part of row 2's GC (not counted). *Risk*:
low; version skew is the one case to test. *Security*: none weakened — an RPC argument is no more forgeable by a client
than the Worker-set header (the Worker already strips client-sent ones), and the check stays.

**B. Read `sqlite_sequence` only when the request could have queued** (`shards/reservations.ts` `queueSeq`, used by
`inRequest`/`end` and `#serveOrg`'s flush). A request that ran no write statement cannot have fired the commit trigger
that queues, so the scope can take its `queued` baseline lazily at the request's first write (the adapter's `exec`
knows when it runs one) and `end` can skip the comparison when none ran. gs/r/lk run no write in the common case.
*Saves* at most `queueSeq`'s delta (`reservations.ts:243`) on the requests that write nothing: gs 8.6, r 5.5 µs. si and su
write (a session, a user), so both reads stay there: 0 counted. 4.2 µs per mix op (≈ −14 µs billed).
*Risk*: medium — a missed queue means a membership-mirror pair waits for the alarm instead of the answer (§6.4's send
before the answer); covered by the reservations and mirror tests, which must stay as they are. *Security*: none.

**C. Make the router's and the adapter's read wrappers pay only when they apply** (`shards/router.ts` `route`/`on`/
`joining`, `adapter.ts` `joinedReads`). `joinedReads` builds the join list (`Object.entries`/`flatMap`) and enters
`joining` for every joined read; it only changes anything for a membership-mirror model, so it can check the model
first. The router's per-call closures and AsyncLocalStorage scope can be skipped for a model whose rows are always
local (the owner rule decides it from the model alone). *Saves* at most the
wrapper's and `joining`'s deltas (`adapter.ts:152` + `router.ts:1698`: gs 8.6, r 11.0, si 13.9, su 7.0 µs; su's
`joining` row is outside the printed top 30, counted 0), 5.4 µs per mix op (≈ −18 µs billed). The router's other rows
(row 3) are not counted. *Risk*: low–medium (the owner rule's coverage tests must stay as they are). *Security*: none, provided the
fast path is decided by the same owner rule, not a second list.

**D. Compute `place()` once per key per request** (`routing.ts` `place`, its callers in `worker.ts` `#homeOf`/
`credentialHash`/the `consume` misroute check, `shards/placement.ts`). A request-scoped memo (a `Map` in the request's
scope) would remove repeated HMACs of the same key within one request. *Saves*: nothing measured. The `stacks` of
`routing.ts:134` (si and su at N = 8) show the same `rl:` key placed twice, but in two DOs: the sender's routing
(`shards/rate-limit.ts:137`) and the receiver's misroute check (`worker.ts:2274`, 1.2–2.5 µs per op). A memo in one
request scope does not reach the other DO. Kept as an idea, not counted. *Risk*: low. *Security*: keep it per request. A cache that survives across requests would make a hit faster than a miss
and tell a caller that a key (an email) was recently placed on this shard — a timing signal of the kind A18's pad
exists to hide. Not trusting a bucket the Worker sends either: the misroute check exists to catch a Worker with a
different key or layout.

**E. Parse a sign-up's body once** (`worker.ts` `#bodyKeys`). `request.clone().json()` tees the stream and parses the
body that Better Auth parses again. Reading the text once and handing Better Auth a `Request` built from it (or the
parsed keys from the route's own body parsing) saves ~20 µs per su, ~0.1 µs per mix op. Only worth it with A, which
already touches the same lines.

**Not proposed: removing the extra invocations or the pad.** si's 2 → 4 invocations are the routed limiter `consume`
(D-c9) and A18's pad hash on another shard (`shards/route.ts` `pad()`); su's 1 → 2 is the `consume`. At ~0.22 ms billed
each they are si's largest N > 1 cost (~0.44 ms of si's ~1.3–2.9 ms delta) but only ~20 µs per mix op. Merging the
pad into another call, or skipping it when the real key's shard is local, would make a sign-in's cost depend on where
the email lives: that is the timing difference A18 removes. Any change there needs its own security review; this
slice does not recommend one. Rows 6 and 8 (the directory lookups, the RPC) are the same work for the real key and the
pad, and must stay symmetric if made cheaper.

**Expected total**: A–C at most 11.7 + 4.2 + 5.4 = 21.4 µs of the 53.3 µs local mix delta (D: 0 measured; GC not
counted). Each is (464 × gs + 116 × r + 46.4 × si + 4.8 × su) / 1095.2 over the per-op rows above, all from
`evidence/auth-shards-cpu-min-analysis.txt`. Billed, ≈ 3.405 × 21.4 ≈ −73 µs per mix operation at N = 8, ≈ −3%.

Measured against D-104's bar, which is N = 8 sustaining ≥ 6 × T1 = 2,430.6 ok/s (≥ 95 % served of a step offering
≥ 6 × T1 / 0.95): suppose eight shards that all behave alike, each CPU-bound at T1 / ρ, where ρ is N = 8's CPU per mix
operation over N = 1's at the verdict rate. They sustain 8 × 405.1 / ρ ok/s, which meets the bar only if ρ ≤ 8 × 405.1 /
2,430.6 ≈ 1.33. That assumes perfect balance and capacity inversely proportional to CPU per operation, the same
estimate auth-shards-r8-results.md makes. At attempt 4's ordinary shards at the verdict step (ρ = 1.32–1.53), A–C move ρ
by about −0.04: at ρ = 1.40 over N = 1's ~1.68 ms there, 2.35 − 0.073 = 2.28 ms, ρ ≈ 1.36. That alone does not get there. Run 1's ordinary shards (1.09–1.26) were already
under it. Which of the two is the real baseline is the host question above, so the remote check should come before
more code is changed for the residual.

## What could not be reproduced locally

- The ~1.08–1.19× residual at matched rates (the hosts; see the recommended remote check). Locally both N run on one core.
- Cloudflare's per-invocation billing (~0.22 ms here is fitted, not measured) and the 2–4× shards (attempt 4's 1, 3, 4,
  7; run 1's 0, 7), which are excluded from the ordinary ratios above and are a separate effect.
- `se` was not driven separately: its DO side is lk's lookup. lk itself is too small (~14 µs) to give a local ratio
  above the drift between passes.
- Absolute values: local Auth DO CPU is ~1/3.4 of billed CPU; only ratios and deltas transfer.

## After the fixes

Implemented fixes **A**, **B**, **C**, and **E**, plus the N > 1-only plumbing reductions the profiles exposed:

- **A (routing options + two-release gradual-deploy transition)**: Worker routing passes `shard`, `routeKey`, and `activeOrg` through `AuthHandleOptions` (`packages/auth/src/routing.ts`, `shards/route.ts`, `refresh/worker-path.ts`, `lazy.ts`, `worker.ts`) and `#handle` parses `new URL(request.url).pathname` lazily once instead of three times. The misroute self-check is unchanged; legacy `x-ember-auth-*` headers are still honored when `opts?.shard === undefined` (old Worker → new DO) and ignored when `opts.shard` is set (disagreement on shard still fails closed with 500). For this release, the Worker also continues to send `withRoutedShard` headers alongside `opts` so a new Worker works against an older Auth DO pinned during `ember deploy --gradual`; the next release drops those headers from the Worker so `#handle` stops rebuilding `Headers`/`Request`.
- **B (lazy `sqlite_sequence` reads)**: `createDirectory`'s reservation scope (`shards/reservations.ts`) initializes its collections and `queued` lazily (`null`). `own()` reads `sqlite_master` once to compute the transitive closure of tables whose `INSERT`/`UPDATE` triggers reach `_ember_auth_queue` (all `DELETE` statements, `ON CONFLICT`/`OR <conflict>` statements, and remote key writes remain tracked) and skips `queueSeq()` for plain non-trigger writes and `"TX"` wrappers. Read-only requests (`gs`, `r`, `lk`) execute 0 `sqlite_sequence` reads and skip `end()`. `doSqliteAdapter` runs read-only `SELECT` statements (`findOne`, `findMany`, `count`) directly on `raw.exec` without traversing `ownWrites`.
- **C (router & adapter fast paths)**: Replaced `busySink` and the router's ALS with a single `requestFrame` ALS and made `RequestState` collections lazy; `joinedReads` gates `joining()` on `needsJoin(model)` (derived from `MIRROR` + `invitation`) without `...rest`/`.bind` allocations; `router.wrap` fast-paths `LOCAL_MODELS` and single-clause local reads decided by `ROUTE_FIELDS` (the exact same owner rule as `classify()`, still running `verify()` on `session` and `ssoFlow === "callback"` capture on `user`); `bucketOf`/`aroundCreate` run synchronously when no `place()` HMAC is required; `lookupSession({ sessionId })` answers directly via SQL before entering `bounded`/`#routed`; `dirHome` selects only `"home"`.
- **E (single sign-up body parse)**: Worker routing forwards `bodyFields` (`email`, `username`, `slug`) from its buffered JSON body so `#handle` pre-reserves without `request.clone().json()` (falling back to `#bodyKeys` when absent).
- **Rejected (D and cross-shard call merging)**: Did not cache `place()` across requests (would leak recency timing against A18), and did not remove or merge `place()`, A18's timing pad, routed rate-limit `consume`, or uniqueness directory lookups.

Measured with the same bench (`ORDER=aba K=400 WARMUP=400`) both **with** the transitional headers kept for this release (`LABEL=after3`, `evidence/auth-shards-cpu-after3.json` and `auth-shards-cpu-after3-analysis.txt`) and **without** them as in the next release (`LABEL=after2`, `evidence/auth-shards-cpu-after2.json` and `auth-shards-cpu-after2-analysis.txt`):

(The headers were dropped in #436. `/__seed` of `auth-shards-worker.ts` still sets one, which a shard ignores.)

| op | Before (`min`): N = 1 → N = 8 | This release (`after3`, with transitional headers): N = 1 → N = 8, median (range) | Next release (`after2`, headers dropped): N = 1 → N = 8, median (range) |
|---|---|---|---|
| gs | 822 → 890 (1.08×, +68 µs) | 798 (774–896) → 839 (820–940) (**1.05×**, +41 µs) | 797 (777–928) → 817 (806–931) (**1.03×**, +20 µs) |
| r | 789 → 892 (1.13×, +103 µs) | 789 (777–895) → 852 (841–967) (**1.08×**, +63 µs) | 787 (777–977) → 837 (807–942) (**1.06×**, +50 µs) |
| si | 1022 → 1281 (1.25×, +259 µs) | 1021 (1002–1275) → 1242 (1192–1415) (**1.22×**, +221 µs) | 1010 (979–1250) → 1176 (1149–1257) (**1.16×**, +166 µs) |
| su | 1195 → 1508 (1.26×, +313 µs) | 1172 (1134–1377) → 1448 (1418–1676) (**1.24×**, +276 µs) | 1184 (1136–1383) → 1421 (1401–1636) (**1.20×**, +237 µs) |
| lk | 14 → 16 µs (1.19×) | 14 (12–18) → 10 (8–14) (0.69×, below pass drift) | 13 (12–20) → 10 (8–12) (0.75×, below pass drift) |

- **R8 mix (464 gs, 116 r, 46.4 si, 4.8 su, 464 lk)**:
  - Before (`min`): **486.2 → 539.5 µs/op (1.110×, +53.3 µs)**.
  - **This release (`after3`, with transitional headers)**: **475.9 → 509.0 µs/op (1.070×, +33.1 µs)** — removes **20.2 µs (−38%)** of the local N > 1 delta immediately while keeping identical client-visible behavior during `ember deploy --gradual` in both directions (old Worker → new DO and new Worker → old DO; note that when `refresh.mode === "worker"`, an older DO whose `#serve` checks `typeof opts === "object"` enters `#handleRefresh` on disabled-path or non-`deliver` calls carrying `opts`, returning the same response with internal headers stripped at slightly higher DO CPU during the rollout window only).
  - **Next release (`after2`, once transitional headers are removed from the Worker)**: **474.6 → 495.2 µs/op (1.044×, +20.6 µs)** — removes another **12.5 µs** (matching A's 11.7 µs upper bound), for **−32.7 µs (−61%)** total.
- **N = 1 drift (`ORDER=aba`, pass 1 vs pass 2)**: `after3`: gs 1.01×, r 1.01×, si 1.01×, su 1.02×, lk 1.10×; `after2`: gs 1.03×, r 1.01×, si 1.02×, su 1.06×, lk 1.02×.
- **Attribution shifts (`owned`)**: without transitional headers (`after2`), `#handle` (`worker.ts:1676`) drops from 16.8 / 27.4 / 36.5 / 33.0 µs to 0.7 / 1.4 / 6.9 / 6.3 µs (gs / r / si / su); with transitional headers (`after3`), `#handle` still pays the header strip (~17 µs on gs, ~28 µs on su), while `reservations.ts` (~1 µs on gs/r, 0 `sqlite_sequence` reads) and `router.ts` (~4 µs on gs/r) stay eliminated. The remaining N > 1 cost on si and su is the sharding protocol and security work (`place()` HMAC, directory lookups + A18 pad, routed rate-limit `consume`, cross-shard RPCs, and placement/directory writes).
- **Q12 N = 1 check (`bun run bench:get-session` in `packages/auth`)**: unchanged within noise across all six modes (e.g. off/bearer Worker `/get-session` 247 → 259 µs, Worker `/token` 155 → 156 µs, Better Auth `/get-session` 398 → 420 µs; compact/bearer 235 → 238 / 154 → 154 / 461 → 465 µs; JWE/cookie 319 → 317 / 335 → 341 / 473 → 463 µs).
