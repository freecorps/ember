# Replicated snapshots R-r1: the Cache API in Durable Objects (issue #220)

**Status: run on 2026-12-08.** Three complete measurement runs, all torn down and verified:
- the baseline (D-r8 exactly as written);
- a variant (`Expires` rounded up to the next second, the entry's read time checked on match, bursts fanned out so
  they are simultaneous), which is what slice 2 should build;
- a short run with slice 2's own cache key, a fixed `.invalid` host scoped per app (#362).

Raw numbers:
- the baseline run (D-r8 exactly as written): [`evidence/replicated-rr1.json`](evidence/replicated-rr1.json), log
  [`evidence/replicated-rr1-log.txt`](evidence/replicated-rr1-log.txt);
- the variant run (`Expires` rounded up, bursts fanned out): [`evidence/replicated-rr1-expires-up.json`](evidence/replicated-rr1-expires-up.json),
  log [`evidence/replicated-rr1-expires-up-log.txt`](evidence/replicated-rr1-expires-up-log.txt);
- the fixed-host run (slice 2's key): [`evidence/replicated-rr1-fixed-host.json`](evidence/replicated-rr1-fixed-host.json),
  log [`evidence/replicated-rr1-fixed-host-log.txt`](evidence/replicated-rr1-fixed-host-log.txt);
- an earlier full run, before the per-colo analysis existed: [`evidence/replicated-rr1-run2.json`](evidence/replicated-rr1-run2.json);
- the logs of the attempts that failed and tore down (see "Attempts").

R-r1 is the remote measurement that [`docs/design/replicated-snapshots.md`](../../design/replicated-snapshots.md)
§16 asks for before slice 2's cache code. Its answer decides how slice 2 caches `head.json`: per colo by read time
(D-r8) if `caches.default` works inside a Durable Object, otherwise an isolate memo with the Worker-entry fallback
(F11, #347).

## Verdict for slice 2

**Cache API in DOs: yes on custom domain, yes on workers.dev; C4 per colo: met (staggered: 0 GETs after a colo's
fill in 30 colo-rounds, with `Expires` rounded up; burst: ≤ 1 GET per isolate); fixed `.invalid` host: works; slice 2
uses D-r8 (the Cache API entry by read time, the isolate memo and single-flight) with `Expires` rounded up to the next
whole second and the entry's exact read time checked on match, keyed under `https://ember-replicas.invalid/<scope>/…`.
F11 (#347) is not needed.**

- `caches.default` works inside a Durable Object on both hosts. It is shared by every DO of the namespace **in one
  colo**, across isolates and requests, and never across colos.
- **Staggered**, per colo: 1 GET for the fill, plus one GET for each read that started while the fill was in flight
  (40–220 ms; 0–4 such reads per colo here, each an isolate's first read). Then 0 GETs for the rest of `headTtl`, if
  the entry lives the whole `headTtl` (the variant). D-r8 as written truncates `Expires` to the second, so the entry
  lives 2–3 s, and 3 of 30 colo-rounds paid one more GET 2.1–2.3 s after the fill.
- **Burst** (100 reads started within 27–54 ms): one GET per isolate, 88 of 88, up to 40 in one colo. The Cache API
  saves nothing in a true burst; the memo and single-flight are what bound it. That is C4's restated burst half (Q5).
- **Slice 2's key** (`https://ember-replicas.invalid/<scope>/head`, objects under the same host by key) works on
  both hosts: entries are stored and served inside the DO, shared per colo and never across colos, and two scopes
  stay apart. Entries are also kept apart **by the hostname the request reached the DO through**: an entry put
  while the DO was reached through the custom domain is not seen when the same DO is reached through workers.dev.
- **Memo only** (the fallback): one GET per isolate per `headTtl`. 1,000 idle-then-active DOs sat on 444–496 isolates,
  so the fallback costs ≈ 0.5 GETs per active DO when they all read within one `headTtl`, against ≈ 1 per colo
  (plus the fill's overlap) with the Cache API.

The counts are the bench Worker's own, per read. R2's analytics agree on the totals (1,795 = 1,795 in the variant).

## Run it

```sh
bun docs/spikes/remote/scripts/replicated-rr1.ts preflight                     # read only: zone, DNS, Custom Domains, totals
bun docs/spikes/remote/scripts/replicated-rr1.ts run                           # the baseline run (D-r8 as written)
bun docs/spikes/remote/scripts/replicated-rr1.ts run --expires-up --tag=expires-up   # the variant run
bun docs/spikes/remote/scripts/replicated-rr1.ts run --fixed-host --tag=fixed-host   # slice 2's key (#362)
bun docs/spikes/remote/scripts/replicated-rr1.ts teardown [--no-lock]          # tears down the run in the local state file
bun docs/spikes/remote/scripts/replicated-rr1.ts --fake [--inject=error@<point>|sigint@<point>] [--budget-do=<n>] [--leave-dns]
```

`--fake` runs the whole script on Miniflare with an in-memory account. It exercises the deploy, the D-66 steps, the
measurements, the budget stop, and teardown on an injected error, SIGINT, SIGTERM, and a DNS record left behind. It
never calls Cloudflare. `RR1_FORCE_CURL=1` also sends every request through the curl path the custom domain uses.

What the script does:

- takes the heavy lock (`/tmp/ember-heavy.lock`) for the run, the teardown and the analytics;
- creates only `ember-bench-rr1-<run>` resources, with `<run>` drawn at random per process: one Worker
  ([`workers/rr1.js`](workers/rr1.js)), its Durable Object namespace and one R2 bucket;
- attaches the Custom Domain `ember-bench-rr1-<run>.freecorps.com.br` (owner authorization D-66);
- stops at a budget (≤ 12,000 DO requests, ≤ 100 R2 PUTs, ≤ 600 API calls, ≤ 75 min), exiting 3 after the teardown;
- tears down in a `finally`, also on an error, a budget stop, SIGINT or SIGTERM;
- writes the evidence with the account ID, the zone ID, resource IDs, the workers.dev subdomain and the bench token
  redacted;
- never writes the zone's DNS records to the evidence: only their count, their distinct hostnames' count and a
  SHA-256 of the normalized listing (see "D-66 and teardown"), plus the bench hostname's own record.

**Tools.** Every D-66 DNS step went through the `cf` CLI, logged in by the owner:
- `cf dns records list -q` for the listings;
- `cf dns records delete -f` as the teardown's last resort, which no run needed.

`cf` has no Workers Custom Domain command. The Worker upload, the Custom Domain attach and detach, R2 and GraphQL used
the Cloudflare REST API through `packages/cli`'s `CfClient` and the wrangler login, as the earlier remote spikes did.

## The bench Worker

[`workers/rr1.js`](workers/rr1.js) implements D-r8's head read and nothing of slice 2:

- **The Cache API entry.** On a miss the reader GETs `head.json` from R2 and puts it in `caches.default` with
  `Expires` = read time + `headTtl` (3 s). `x-rr1-read-at` carries the exact read time.
- **The isolate memo.** A module-scope map that expires with the entry: its age is the entry's read time, not the
  time of the match.
- **Single-flight.** One read per key and isolate; concurrent reads in the isolate join it (`inflight`).
- **Reports.** Each read says which layer served it (`memo`, `inflight`, `cache`, `r2`). It also reports:
  - the isolate, a random id drawn on the isolate's first request;
  - the colo the DO runs in, from one `cdn-cgi/trace` per isolate;
  - its start and end times.

The Worker entry is the driver:
- `POST /drive` runs a plan of pings, reads or cache probes against named DOs;
- `POST /seed` writes a synthetic head to R2 (`rr1/…` keys only);
- `POST /wipe` empties the bucket before the teardown.

Durable Objects never write storage: 0 rows written in every run.

## Setup

- **Driver.** The laptop is in Brazil, and the Worker entry ran in **VCP** (Campinas) in every run.
- **Placement.** The Durable Objects were created by name from there and landed in **three US colos**, not one:
  - baseline run: MIA, ORD, EWR;
  - run 2: MIA, EWR, ORD;
  - the failed run 4: EWR, MIA, ATL;
  - variant run: MIA, EWR, ORD.

  "100 targets in one colo" cannot be arranged from one entry point, so every count below is per colo.
- **Targets.** 100 DOs (`c4-0` … `c4-99`), pinged first so they are awake. They sat on **88–90 isolates**: DOs of one
  namespace rarely share an isolate.
- **A round.** A fresh head key per round (`rr1/<run>/<host>/<mode>/<round>/head.json`), so every round starts cold,
  then 100 reads of it within `headTtl`:
  - **staggered:** the first read completes (the fill), then one read every 20 ms (≈ 2.4 s in all);
  - **burst:** all 100 reads at once (see "Why the baseline's bursts are not bursts").
- **Rounds per host:** 5 staggered and 5 burst, on the custom domain and on `workers.dev`.
- **Memo-only rounds:** 2 staggered and 2 burst with the Cache API off, on the custom domain.
- **Expiry check:** a key read again 4.5 s after its fill.
- **Isolates step:** 1,000 more DOs (`iso-*`) pinged, left idle 180 s, then all read one fresh head at once with the
  Cache API off: D-r8's memo-only fallback.

## Results

### Does `caches.default` work from a Durable Object?

**Yes, on the custom domain and on `workers.dev` alike.** The probe and the C4 rounds agree. In the baseline run:

| Check | Custom domain | workers.dev |
|---|---|---|
| put, then match in the same DO request | hit | hit |
| match from the same DO, a later request | hit | hit |
| match from other DOs **in the putter's colo** (MIA) | 3/3 hit | 3/3 hit |
| match from DOs in other colos (ORD, EWR) | 0/9 | 0/9 |
| C4 rounds: reads served by the Cache API from another isolate | 808 of 1,000 | 788 of 1,000 |

Run 2 (2 of 2 in MIA), the failed run 4 (6 of 6 in EWR) and the variant run (6 of 6 in MIA) saw the same, on both
hosts: every DO in the putter's colo hit, and none elsewhere. The cache is **per colo** and works whichever hostname the Worker was called on;
the fixed-host run shows the entries are also kept apart per hostname ("Slice 2's key"). A DO's cache is not the
Worker entry's either: the
entry ran in VCP, the DOs in the US, and neither saw the other's entry. That is the colo difference again, not a
separate rule.

The DO's `caches.default` stores and serves on `*.workers.dev` too. That differs from the Worker entry on `workers.dev`,
where earlier spikes found the Cache API stores nothing (`auth-refresh.md`). Here a put then match within one
Worker-entry request hit on both hosts; across requests the entry was not tested.

### C4, staggered: R2 GETs per colo

The baseline run, D-r8 as written. Each cell is a colo-round: 3 colos × 5 rounds per host.

| Host | GETs per round (of 100 reads) | Per colo: mean, max | GETs while the colo's fill was in flight | GETs after the colo's fill, within `headTtl` |
|---|---|---|---|---|
| Custom domain | 5, 9, 5, 6, 7 | 2.1, 4 | 31 of 32 | **1** (ORD, 2.34 s after the fill's read) |
| workers.dev | 5, 9, 6, 6, 7 | 2.2, 4 | 31 of 33 | **2** (ORD 2.29 s, EWR 2.14 s) |
| Memo only (custom domain) | 89, 89 | = isolates | – | – |

Two effects add up to the GETs per colo.

**1. Reads that overlap the fill.** A colo's first R2 GET plus its put took **120–210 ms** (median 120–131 ms). With
reads arriving about every 60 ms per colo, 1–3 more reads started in that window, and each went to R2. That is Q5's
"`caches.default` does not coalesce misses", per isolate.

**2. The entry lives less than `headTtl`.** Every GET that started after its colo's fill came **2.1–2.3 s** after it.
None came earlier, in 30 colo-rounds. `Expires` is an HTTP date, in whole seconds: written as
`new Date(readAt + headTtl).toUTCString()`, the milliseconds are truncated. So the entry lives between 2 and 3 s,
depending on where in its second the read fell. The oldest cache hit per colo-round ranged from 1.7 to 2.5 s, which
fits.

So D-r8 as written gives, per colo, **1 GET + the reads overlapping the fill + one more GET once the truncated entry
expires inside the nominal TTL**. Strictly, C4's staggered half ("≤ 1 R2 GET per colo") is not met. 

The variant run rounds `Expires` up to the next whole second, so the entry outlives `headTtl`. A reader that matches
it checks the exact read time it carries (`x-rr1-read-at`) and treats an entry older than `headTtl` as a miss. Same
100 targets, same three colos (MIA, EWR, ORD):

| Host | GETs per round (of 100 reads) | Per colo: mean, max | GETs while the colo's fill was in flight | GETs after the colo's fill, within `headTtl` |
|---|---|---|---|---|
| Custom domain | 6, 9, 5, 6, 6 | 2.1, 5 | 32 of 32 | **0** |
| workers.dev | 6, 9, 5, 7, 7 | 2.3, 5 | 34 of 34 | **0** |
| Memo only (custom domain) | 88, 88 | = isolates | – | – |

- Fill (a colo's first R2 GET plus its put): median 107–121 ms, max 220 ms.
- The oldest cache hit was 2.55 s old; no entry was rejected as older than `headTtl` (the check never fired, which
  fits: rounding up adds at most 1 s, and every round ended within 2.6 s).
- 0 errors, 0 stale hits.

So with `Expires` rounded up, a staggered colo costs **1 GET + the reads that overlap its fill**. The overlap is the
burst half of C4 in small: those reads came from different isolates (≤ 1 GET per isolate in every round), before any
entry existed. §9 of the design note already defines the per-colo half for reads "staggered after the first fill";
under that definition it is met in all 30 colo-rounds.

### C4, bursts

In the variant run, a burst is 20 concurrent `/drive` requests from the laptop, five targets each. The 100 reads
started within **27–54 ms** of each other (one round 237 ms), against 2.1 s for the baseline's serialized "bursts".

| Host | GETs per round | Isolates | Max per isolate | Max per colo | Served by |
|---|---|---|---|---|---|
| Custom domain | 88, 88, 88, 88, 88 | 88 | 1 | 40 (MIA) | 88 R2, 12 `inflight` |
| workers.dev | 79, 88, 88, 88, 88 | 88 | 1 | 40 (MIA) | 88 R2, 12 `inflight` (the 237 ms round: 79 R2, 9 cache) |
| Memo only (custom domain) | 88, 88 | 88 | 1 | 40 | 88 R2, 12 `inflight` |

- Every isolate's first read went to R2. The other 12 reads were DOs sharing an isolate, which joined that isolate's
  read in flight. The Cache API served nothing: no fill had finished when the last read started.
- **C4's burst half (≤ 1 GET per isolate) holds** in all 15 rounds. The per-colo bound does not, and Q5 says it
  cannot: `caches.default` does not coalesce misses.
- With and without the Cache API a burst costs the same. What a burst costs is the number of isolates, which is
  close to the number of DOs (88 isolates for 100 DOs).

### Expiry

A key read again 4.5 s after its fill went back to R2. Every run, both hosts: never a stale hit. The third reader often
hit the cache entry its colo's new fill had just written (age 244–285 ms). `Expires` is honoured: an entry is never
served past it.

### How many isolates host 1,000 idle-then-active DOs

1,000 more DOs (`iso-*`) were pinged, left idle 180 s, then read one fresh head with the Cache API off.

- **Isolates per DO.** 1,000 DOs sat on 444–498 isolates: about two DOs per isolate (median 1–2, max 5–15). The
  idle did not consolidate them: after 180 s, 2–6 fewer isolates, and only 159–204 of them the same isolates as
  before (115 in the failed run 4). A DO's isolate is not stable across an idle.
- **Memo-only cost.** The variant's activation took 2.42 s (fanned out from the laptop, as its bursts), so every
  read fell within one `headTtl`: **496 GETs for 1,000 reads, 1 per isolate**, never more. The baseline's activation
  was serialized over 8.8 s, so its isolates re-read after their memo expired: 620 GETs on 444 isolates (280 isolates
  read once, 152 twice, 12 three times: `isolates.r2GetsPerIsolate`). Its per-colo block (`isolates.colos`, 267 GETs)
  counts only the 398 reads within one `headTtl` of the first read, so it does not sum to 620.
- **Colos.** The isolates spread over three or four colos per run (the variant: MIA 201, EWR 174, IAD 72, ORD 49).

| | Run 2 | Baseline | Variant |
|---|---|---|---|
| Isolates for 1,000 DOs, before the idle | 473 | 446 | 498 |
| Isolates after 180 s idle | 467 | 444 | 496 |
| … of them, the same isolates as before | 204 | 199 | 159 |
| DOs per isolate: median, max | 1, 5 | 2, 15 | 2, 8 |
| Colos | EWR, MIA, ORD | ORD, MIA, EWR | MIA, EWR, IAD, ORD |

### Slice 2's key: a fixed `.invalid` host, scoped per app

Slice 2 (#362) keys its entries inside the DO under a host it does not own, scoped per app:
- **Head:** `https://ember-replicas.invalid/<scope>/head`, with `<scope>` the id of `global:main` in the app's Shard
  namespace. The bench draws a random 64-hex id per scope.
- **Objects:** under the same host, by object key. The bench used `https://ember-replicas.invalid/<scope>/<objectKey>`.
  #362's builder was not on `feat/220-pull` yet (`d4868012` has only the `HeadCacheLayer` interface), so these are
  the forms from the brief, written out.

The run (`--fixed-host`) used the same Worker, 100 DOs on 89 isolates in two colos (MIA, EWR), `Expires` rounded up
and the read-time check. Each host got its own scopes. It ran on both hosts:

| Check | Custom domain | workers.dev |
|---|---|---|
| a fresh scope's head: cold miss | miss | miss |
| put, then match in the same DO request; again in a later request | hit, hit | hit, hit |
| match from other DOs in the putter's colo (MIA) | 6/6 hit | 6/6 hit |
| match from DOs in the other colo (EWR) | 0/6 | 0/6 |
| scope B while scope A is cached | miss | miss |
| A and B both cached: each DO of the colo reads A's value under A and B's under B | 14/14 | 14/14 |
| an object key under the same host: put, then match from the putter's colo; from the other colo | 6/6; 0/6 | 6/6; 0/6 |

Staggered rounds (5 per host, all under one fixed key per host, a fresh R2 head per round, 4.5 s apart so the
previous round's entry has lapsed):

| Host | GETs per round (of 100 reads) | GETs after a colo's fill | Served by the Cache API | Max per isolate |
|---|---|---|---|---|
| Custom domain | 6, 3, 3, 3, 5 | **0** | 425 of 500 | 1 |
| workers.dev | 6, 3, 3, 2, 6 | **0** | 425 of 500 | 1 |

- No entry was rejected as older than `headTtl` or as belonging to another round's head. The oldest cache hit was
  2.28 s old.
- Fills took 49–152 ms.
- R2's analytics agree with the Worker's count: 40 = 40, on every key.

**Verdict: fixed `.invalid` host: works**, on the custom domain and on workers.dev. Per colo, it behaves like the
request-host key of the earlier runs.

**The hostname still separates entries.** After the custom-domain probes, the workers.dev probe matched the custom
domain's scope-A head from the same DO (`probe-a`). It ran in the same colo (MIA), on the same isolate, within about
6 s of the put (the entry lives 120 s). It **missed**. So `caches.default` inside a DO keeps one store per hostname
the request came in on (most likely per zone), even with a fixed key.

For slice 2:
- A shard reached through two hostnames (for example the app's custom domain and its workers.dev URL) fills the
  cache once per hostname per colo: at most one extra GET per colo per `headTtl` for each extra hostname.
- Correctness is unaffected: the cache is never needed for it (I-r4), and the read-time check holds in each store.
- Alarms and RPCs that do not arrive over HTTP were not measured here; they get the memo and single-flight in any
  case.

### Counting R2 GETs, and which count to trust

- **The bench Worker's count.** Every read reports whether it went to R2, and the script sums them per object key. That
  is exact by construction: a GET happens only on the `r2` path, and the read's answer carries it.
- **R2's own analytics** (`r2OperationsAdaptiveGroups`, GetObject per object name, read after the teardown until two
  readings a minute apart agreed):

  | Run | Worker | R2 analytics | Keys that differ |
  |---|---|---|---|
  | Run 2 | 1,228 | 1,226 | 3 of 27, by ±2 |
  | Baseline | 1,164 | 1,165 | 4 of 27, by ±1–2 |
  | Variant | 1,795 | 1,795 | 17 of 27, by 1–19 |
  | Fixed host | 40 | 40 | 0 of 10 |

  Each file's `analytics.r2.perKey` lists the keys without the run's own `rr1/<run>/` prefix, which
  `analytics.r2.perKeyPrefixStripped` names. Each file's own `analytics.workerCountedGets` and `getObjectTotal` are
  the two totals in its row.

  The per-key differences fall where 85–620 GETs land within a second or two: the memo-only, isolates and (in the
  variant) burst keys, plus three staggered keys off by 1–2. The totals still agree. R2's adaptive analytics sample,
  and their attribution of a GET to an object name looks approximate.
- **Trusted:** the Worker's per-read count, for every number in this note. R2's analytics confirm the totals within
  0.2%.
- **Not used:** the per-isolate counters. Isolates come and go between rounds, so their sums undercount.

## Why the baseline's bursts are not bursts

In the baseline run and run 2, the Worker entry drove all 100 reads of a "burst" from one invocation. Their start
times spread evenly over **≈ 2.1 s**: a Worker invocation keeps only about six outgoing calls open at once. Those
rounds measured a fast stagger, not a simultaneous burst. Their numbers stay in the evidence:
- 7–25 GETs per round;
- never more than 1 per isolate;
- 0 GETs after a colo's fill.

They are not C4's burst. The isolates step had the same limit: its activation took 8.8 s. The variant run sends a
burst as 20 concurrent `/drive` requests from the laptop, five targets each, so no invocation queues; its isolates
step is fanned out the same way (2.4 s).

## Cost and envelope

| Run | DO requests | Rows written | R2 GETs (class B) | R2 PUTs (class A) | Wall |
|---|---|---|---|---|---|
| Run 2 | 4,828 | 0 | 1,228 | 27 | 7.2 min |
| Baseline | 4,842 | 0 | 1,164 | 27 | 14.2 min (incl. the lock wait) |
| Variant | 4,842 | 0 | 1,795 | 27 | 41.4 min (35 of them the lock wait) |
| Fixed host | 1,289 | 0 | 40 | 10 | 28.3 min (26 of them the lock wait) |
| Attempts 1, 3, 4, 6, 7, 8 | ≈ 4,900 (attempt 4) + a few hundred (attempt 7) | 0 | ≈ 1,120 | ≈ 30 | – |

Altogether: about 20,800 DO requests ($0.15/M) and 5,350 R2 GETs ($0.36/M), plus a few hundred class A
operations ($4.50/M). **Under $0.01.** Far inside the envelope (≤ ≈ 1M rows written; these runs wrote none).

## D-66 and teardown

Every run followed the same sequence:
- **Before:** it listed the zone's DNS records through `cf` (72 records, 42 distinct hostnames) and checked that the
  bench hostname had no DNS record, no Custom Domain and no matching route.
- **Attach:** it attached the Custom Domain. Each attach added exactly **one** record, an `AAAA` of the bench hostname;
  the script refuses to go on if any other record appears.
- **Teardown:** it detached the Custom Domain and verified the record gone (Cloudflare removes it with the detach; no
  run had to delete it). Then it deleted the Worker (its DO namespace goes with it) and emptied and deleted the bucket.
- **Verification:** it listed again:
  - account totals: 27 Workers, 9 R2 buckets, 17 DO namespaces, 6 queues, 6 D1 databases, before and after every run;
  - `ember-bench-*` resources: none before or after;
  - the zone's DNS listing: the same 72 records (42 distinct hostnames) before and after, with equal digests (below);
  - the bench hostname's own record: one `AAAA`, created by the attach (`deploy.dnsAppearedAfterAttach`) and gone
    after the teardown.

**What the evidence keeps of the zone.** The repository is public, so the evidence never lists the zone's other
records. Each listing is reduced to its record count, its distinct-hostname count and a SHA-256 digest, in
`preflight.dnsBefore` and `teardown.dnsAfter`:
- **From now on** the script emits this form itself. The digest covers the normalized listing, i.e. the sorted
  `type name content` lines, so equal digests mean the zone is unchanged, contents included.
- **The committed runs** recorded hostnames only, so their digest (`sha256OfSortedHostnames`) covers the sorted
  hostname lines. Before and after are equal in every run, and all runs share one digest:

  | Listing | Records | Hostnames | SHA-256 |
  |---|---|---|---|
  | Every run, before and after (sorted hostnames) | 72 | 42 | `d754d481dbff48d9fe89d144f87dd89629196767d10b0757a631690efa872513` |
  | Read-only check after the last run (sorted hostnames) | 72 | 42 | `d754d481dbff48d9fe89d144f87dd89629196767d10b0757a631690efa872513` |
  | The same check (sorted `type name content`) | 72 | 42 | `36a36e46d70b175f092ba68a090af4d623f75e98957765bcc25f90b5f9be34b6` |

  The read-only check ran after the last teardown through `cf`; no `ember-bench-*` record was listed.

The account audit log shows the bench record created and deleted by `system` (the Custom Domain's own management). No
other record was touched.

## Attempts

Ten runs in all: the baseline is run 5, the variant run 9 and the fixed-host run 10. Six attempts failed. Each that had created anything tore
down and was verified empty afterwards. They shaped the script:

1. **Attempt 1** (log [`evidence/replicated-rr1-attempt1-log.txt`](evidence/replicated-rr1-attempt1-log.txt)).
   - **What happened:** the custom domain never resolved from the laptop. The first health check ran about 1 s after
     the attach, and the local resolver most likely cached the NXDOMAIN.
   - **Fix:** the script now reaches the custom domain with `curl --doh-url`. The detach was also reported as failed
     because Cloudflare answers 204 with no body; the script now reads that as success.
2. **Run 2** (evidence `replicated-rr1-run2.json`).
   - **What happened:** a complete run. Its verdict was wrong: it judged the cache across DO instances in *all* colos,
     and it did not separate GETs during and after each colo's fill. Its file keeps the printed line as
     `verdict.lineAsPrinted`. `verdict.line` was re-derived after the run from the file's own data: the Cache API works
     on both hosts (776 and 790 of 1,000 reads served by it; 2 of 2 DOs hit in the putter's colo). The staggered half of
     C4 **cannot be recomputed** from that file, because its per-read rows carry no read times.
   - **Fix:** probes now compare within the putter's colo, and rounds split the GETs per colo at the fill.
3. **Attempt 3** (log `replicated-rr1-attempt3-log.txt`).
   - **What happened:** after the custom domain first answered, DoH answered NXDOMAIN again.
   - **Fix:** the address from the first successful answer is pinned with `curl --resolve`.
4. **Attempt 4** (log `replicated-rr1-run4-log.txt`).
   - **What happened:** the measurements completed, but the teardown got **401** from the wrangler login partway
     through; the token was rotated or expired under the run. The script also printed "teardown verified" although its
     verification step had failed.
   - **Recovery:** `teardown --no-lock` from the state file, with a fresh token, 6 minutes later (log
     `replicated-rr1-run4-recovery-teardown-log.txt`). It did not queue behind another session's heavy lock and never
     touched it. It detached the domain, the record went away, and it deleted the Worker. The bucket ended deleted:
     - the bucket DELETE was refused because it wasn't empty;
     - the 27 objects were deleted one by one;
     - the final DELETE answered 404 (the audit log records it as a failure);
     - the bucket is absent from the listing, and a GET answers 404.
   - **Fixes:**
     - every 401 re-resolves the token and retries once;
     - a failed step, verification included, makes the teardown incomplete (exit 1);
     - `workerExists` no longer reads an auth error as "gone";
     - the bench token is kept in the local, git-ignored state file, so a later `teardown` can wipe through the Worker;
     - the `teardown` and `analytics` phases write their own evidence files. The recovery overwrote attempt 4's JSON,
       so its per-DO tables are lost; its log survives.

5. **Run 5, the baseline** (evidence `replicated-rr1.json`). Complete. Its "bursts" turned out serialized (see "Why the
   baseline's bursts are not bursts"), and three colo-rounds paid a GET 2.1–2.3 s after the fill, which led to the variant.
6. **Attempt 6.** Stopped while it waited for the heavy lock, before it created anything.
7. **Attempt 7** (log [`evidence/replicated-rr1-attempt7-log.txt`](evidence/replicated-rr1-attempt7-log.txt)).
   - **What happened:** one cache probe got a transient `internal error` from a Durable Object; the run stopped and
     tore down.
   - **Fix:** pings and probes retry such errors (`retryable`, internal error, overloaded) up to twice. Reads are never
     retried: a retried read would count twice.
8. **Attempt 8** (log [`evidence/replicated-rr1-attempt8-log.txt`](evidence/replicated-rr1-attempt8-log.txt)).
   - **What happened:** after 25 minutes queued behind another session's heavy lock, the first API call got **403**
     `[9109] Invalid access token`: the token resolved before the wait had expired. Nothing had been created.
   - **Fix:** the account client is created after the lock is taken, and a 403 with an auth code (9109, 10000) renews
     the token and retries once, as a 401 does.
9. **Run 9, the variant** (evidence `replicated-rr1-expires-up.json`). Complete.
10. **Run 10, the fixed host** (evidence `replicated-rr1-fixed-host.json`). Complete. It is the first run to write
    the zone's listings in the counts-and-digest form, with the full `type name content` digest
    (`36a36e46…`, equal before and after).

## What this means for the design note

[`docs/design/replicated-snapshots.md`](../../design/replicated-snapshots.md) is updated with this answer:

- **D-r8:** the Cache API exists in Durable Objects on both hosts, per colo. `Expires` is rounded up to the next whole
  second, and a reader checks the entry's own read time (a header written with it) and treats an older entry as a
  miss. Truncating `Expires` costs one more GET per colo inside `headTtl`. Slice 2's fixed key
  `https://ember-replicas.invalid/<scope>/…` works; entries are still kept apart per hostname the DO was reached
  through.
- **§9:** the memo-only cost row notes the measured isolate count (≈ 0.5 isolates per active DO), and the
  criterion's bullets carry the measured answer. The Worker-entry fallback is not needed.
- **§16:** R-r1 is done, with a link here.
- **F11 (#347):** not needed; the issue can be closed as such.

Slice 2's own Miniflare test (C4's row in §15) should keep the two things R-r1 found:
- the read-time check, with an entry whose `Expires` is a second past its read time;
- a burst driven from many requests, not from one invocation, which serializes its outgoing calls.
