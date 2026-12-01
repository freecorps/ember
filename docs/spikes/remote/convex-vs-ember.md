# Convex vs Ember, Side by Side (PLAN §19)

Run on 2026-11-05 between 06:17 and 06:57 UTC, from this laptop in Campinas (SP), against:

- **Convex**: project `ember-bench` in the FreeCorps team (**Convex Professional** plan, S256 deployment class),
  dev deployment in **aws-us-east-1** (team default region; the deployment URL has no region suffix).
  Traffic enters Cloudflare at VCP (Campinas) and routes to Virginia.
- **Ember**: project `spike-cvx`, env `test`, Worker `ember-spike-cvx-test` on the FreeCorps account (`<ACCOUNT_ID>`),
  deployed with `ember deploy` from the `origin/main` runtime, metrics disabled. `us:*` shards with
  `locationHint: "enam"`. Edge at VCP; DOs landed in the US (see "Where each backend runs").

Every Cloudflare resource was named `ember-spike-cvx-*` and deleted at the end (`evidence/convex-vs-ember-cleanup.txt`).
Convex data was cleared; the project remains there (see "Cleanup").

## Round 7 (2026-11-12)

In `perf-remote.md` §5, alongside the platform probe, the in-Cloudflare group commit A/B, and the batched protocol.
Same harness and `main` runtime. Summary:
- hot doc: Ember 1,765/s vs. Convex 31/s (57×; p99 536 ms vs. 47 s);
- spread 32×50: Ember 7,774/s vs. 1,234/s;
- fan-out 430: Ember 100% of updates vs. 66%, p50 197 vs. 524 ms;
- queries: tie (RTT);
- new client: Ember 1.3× faster.

## 2026-11-09 round (after PRs #31–#34)

Same harness, same laptop (load ~2 across 8 cores, much calmer than on 2026-11-05), and same projects. Keys in
`evidence/convex-vs-ember.json`:
- `convex#3` and `ember-us#3`: both sides, round 3, with the `main` runtime after #31–#33;
- `ember-us#4`: Ember only, with #34;
- `ember-us#5`: repeat of `a` and `b` with #34, because in round 4 `b 8x50` hit a laptop network drop (all 8
  shards paused together for ~20 s and recovered via reconnect);
- `ember-us#6`: `d` rerun over actual HTTP (see table note ²);
- `f#3` and `f#4`: first result for a new client;
- `convex-inregion`: in-region measurement rerun (the 2026-11-05 run is in `convex-inregion#1`).

What changed in Ember since the 2026-11-05 round:
- **#31:** one-shot query over the socket (`q`) and pre-encoded patch frames.
- **#32:** compact storage (1 row per inserted document).
- **#33:** mutation results in the change-log ring, with client ack (no dedup row).
- **#34:**
  - batched frames (`batch` feature): from ~3 frames per mutation down to ~0.03 under load;
  - `patch` writes only changed columns;
  - mutation read cache;
  - bundle without `keepNames`.

| Scenario | Convex (#3) | Ember #3 (before #34) | **Ember with #34** (#4 / #5) |
|---|---|---|---|
| a. Hot document, 6×10 in flight | 44/s, p99 7,240 ms | 298/s, p99 322 ms | **335/s**, p99 276 ms |
| a. Hot document, 6×100 in flight | 45/s, p99 36,168 ms | 1,459/s, p50 381 ms | **2,750/s**, p50 205 ms, p99 356 ms |
| a. Hot document, 60×1 | 38/s, p99 7,837 ms | 259/s | **275–301/s**, p99 ≤ 441 ms |
| b. Spread inserts, 8×50 | 402/s, p50 973 ms | 2,113/s | **2,205/s**, p99 273 ms |
| b. Spread inserts, 32×50 | 1,293/s, p50 1,207 ms | 7,815/s | **8,493–8,560/s**, p99 ≤ 313 ms |
| b. Spread inserts, 256×1 | 1,125/s, p99 1,305 ms | 1,279/s | **1,430/s**, p99 263 ms |
| c. Fan-out, 100 subscribers (delivery p50/p99) | 206 / 426 ms | 184 / 234 ms | 176 ms / 1,114 ms¹ |
| c. Fan-out, 430 subscribers (delivery p50/p99, updates) | 512 / 1,597 ms, 65% | 216 / 534 ms, 100% | **213 / 302 ms, 100%** |
| d. Socket query `recent` (p50/p95/p99) | 168 / 196 / 260 | 137 / 218 / 385 | **132 / 145 / 216** (#6) |
| d. Socket query `page` | 167 / 218 / 273 | 139 / 242 / 313 | **131 / 140** / 327 (#6) |
| d. HTTP query `recent` | 159 / 230 / 236 | —² | **146** / 230 / 253 (#6) |
| d. HTTP query `page` | 157 / 227 / 232 | —² | **146** / 234 / 239 (#6) |
| e. Bytes per update | 477 | 255 | **255** |
| f. New client, warm backend (p50) | 673 ms | 351 ms | **355 ms** |
| f. New client after 100 s idle (p50) | 621 ms | 494 ms | **365 ms** |
| Convex in-region (action, no network) | hot doc 56/s (60 in flight), 18/s (600); put 4,472–5,124/s | | |

² In rounds #3 and #4, the Ember "HTTP" rows did not measure HTTP: with the scenario's open subscription, Ember's
`client.query` (`query` feature) went over the socket. The harness now forces `transport: "http"`, and `d` was
rerun in round `ember-us#6`, which also re-measured the socket.

¹ One of the 20 writes stalled ~0.9 s for all subscribers (p95 = p99 = max); with 430 subscribers, the same round gave
p99 302 ms.

- **Laptop RTT** (HTTP keep-alive p50): Convex 147–158 ms (GRU edge), Ember 164–167 ms (VCP edge, DO in MIA/EWR).
  Ember starts with a ~10–17 ms network disadvantage.
- **Hot document:** 61× Convex from the laptop and 150× Convex in-region (18/s with 600 in flight). With 600 in
  flight and ~190 ms RTT, the ceiling imposed by the network alone is ~3,150/s, and Ember reaches 2,750/s. Before #34 the shard was the
  bottleneck (fixed per-frame runtime overhead); now it barely is.
- **Scale:** 8.5k/s across 32 shards from the laptop, client-bound (21% CPU, 1,600 in flight × RTT). Convex
  Professional caps around ~5k/s even in-region.
- **Queries:**
  - Ember wins p50 in all 4 cases, even with worse RTT.
  - Over the socket, it also wins p95 (145 vs. 196–218 ms) and `recent` p99. It loses `page` p99 (327 vs.
    273 ms); with 200 samples, p99 is the 2nd worst sample.
  - Over HTTP, which hops through the Worker before the DO, p95 ties and p99 trails by 7–17 ms.
  - Neither backend places data in Brazil: the tail is network.
- **Errors:** zero across all Ember runs; Convex had 11,511 OCC conflicts in-region on the hot document
  and client reconnects.

### Cost per operation (2026-11-05 pricing)

Rows written measured in workerd (`packages/runtime/test/rows-written.test.ts`), at $1 per million:

| Operation | Convex Professional | Ember, 1 mutation per commit | Ember under load (group commit) |
|---|---|---|---|
| Insert with no user index (WS, with `ack`) | $2.00/M calls + I/O (~$0.05/M) | $2/M (2 rows) | **~$1/M** |
| Insert with 1 index (`bench:put`) | $2.05/M | $3/M (3 rows) | ~$2/M |
| Hot counter (`unique()` + `patch`, 1 index; `bench:incr`) | $2.05/M, and 45/s max | **$2/M** (2 rows; was 3 before #34) | **~$1/M** |
| Query, subscription update | $2.00/M each | rows read at $0.001/M; outbound WS free | same |
| Fan-out of 1 write to 430 subscribers | up to 431 calls (~$0.00086) | 1 mutation | same |
| Monthly base | $25 per developer (25M calls) | $5 per account (50M rows written) | |

- **Where Ember still does not win:** inserting into an indexed table, one mutation at a time. Each user index is a
  row written (Cloudflare bills the index entry), whereas Convex bills the whole call at a flat rate. Under load,
  the change log amortizes across the batch, and Ember ties (1 index) or wins (no index).
- **On a real app's bill, Ember is far cheaper:** every write triggers subscription re-executions, which Convex
  bills as function calls and Ember delivers for free. The base is also $5 vs. $25 per developer.

### Verdict

- **Ember wins:** hot document (61–150×); spread writes (5–7× at 8×50 and 32×50; 1.3× at 256×1, RTT-bound on both sides); fan-out (2.4× on p50, 5× on p99, 100% of
  updates); query p50; new client (1.7–1.9×); bandwidth (1.9×); read, reactivity, and base cost.
- **Ties:**
  - HTTP query tail from Brazil (network, plus the Worker → DO hop);
  - time to subscribe 430 clients (~4.8–5 s on both, because the harness opens sockets in batches of 20 spaced
    200 ms apart).
- **Loses:** marginal cost of an indexed insert at one mutation at a time ($3 vs. $2.05 per million).

The sections below are the 2026-11-05 round (runtime before #31) and are kept for historical reference.

## Method

- **Same app on both sides.**
  - **Tables:** `items { n, sentAt, body }`, with index `by_n`, and `counters { name, value }`, with index `by_name`.
  - **Functions:**
    - `bench:put` inserts a 64-byte row;
    - `bench:incr` does a read-modify-write on a counter: `withIndex("by_name").unique()` followed by `patch`;
    - `bench:recent` runs `withIndex("by_n").order("desc").take(10)`;
    - `bench:page` runs `.paginate({ numItems: 20 })`;
    - `bench:latest` returns the newest row;
    - `bench:counter` reads the counter.
  - **Locations:**
    - Convex: `convex-bench/convex/{schema,bench}.ts`;
    - Ember: `EMBER_SCHEMA` and `EMBER_BENCH` in `scripts/convex-vs-ember.ts`.
  - **API difference:** in Ember handlers are synchronous. `ctx.db` is synchronous, and the type rejects `async`. In
    Convex handlers are `async`.
- **Same harness and official clients.** `scripts/convex-vs-ember.ts` drives both backends with the same logic:
  - Convex uses `ConvexClient` (`convex/browser` 1.49.0) for mutations, subscriptions, and socket queries, and
    `ConvexHttpClient` for HTTP queries.
  - Ember uses `EmberClient` (`@freecorps/ember-client`, from source in this repo) with `mutation`, `subscribe`, and `query`
    (HTTP).
  - Each `WebSocket` is wrapped to count bytes and frames.
  - Bun 1.4.2.
  - Latency is `performance.now()` in the same process. Fan-out does not involve another machine's clock, unlike
    B4 in `bench.md`.
- **Closed-loop load.** `clients` sockets, each with `window` calls in flight, for 20 s. Throughput is `ok /
  wall`, where wall time includes draining calls still in flight at the end.
- **In-region (Convex only).** `convex-bench/convex/inregion.ts` is an action that keeps `parallel`
  `ctx.runMutation` calls in flight for 20 s. It measures Convex without the Brazil→US link and without the laptop. It is the counterpart to
  Ember's in-Cloudflare load generator (`bench.md`, same day, 01:30 UTC).
- **Reproducing.**
  - Run `npx convex dev --once` in `convex-bench/`. This creates `.env.local`, which is gitignored.
  - Then run `bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/convex-vs-ember.ts deploy
    where inregion bench cleanup`.
  - Use `BACKENDS=convex,ember-us`, `ONLY=a,b,c,d,f`, `ROUND=2`, and `SPREAD=8x50,32x50,256x1` to run a subset.
- **Raw numbers.** Stored in `evidence/convex-vs-ember.json`:
  - keys `convex`, `ember-us`, `convex#2`, and `ember-us#2` are rounds 1 and 2;
  - `convex-inregion` and `f` are there too;
  - `evidence/convex-vs-ember-where.json` has DO placement;
  - the `.txt` files are the logs from the last run of each phase.
- **Machine.** 8-core laptop shared with another heavy agent (mobile build).
  - Load average stayed between 37 and 109 during the runs. Each run records its own in `machine.loadavg`.
  - The harness ran with `nice` and used 1–8% of one core.
  - Machine load weighs on tails (p95/p99) on both sides. That is why b, c, and d were repeated,
    alternating backends. Round 2 caught a quieter machine (load 37–64) and is used in the tables unless
    noted.
- **Volume.** Roughly 344k function calls on Convex (`npx convex deployment usage`: 0.136 GB-h of
  query/mutation, 0.007 GB-h of action, 0.084 GB of I/O), within Pro's included allowance. On Ember, roughly 300k
  mutations. No single run exceeded 20 s of load.

### Where each backend runs

| Metric | Convex | Ember `us:*` (enam) |
|---|---|---|
| Data region | aws-us-east-1 (Virginia) | DO in MIA, EWR, or IAD |
| Ingress edge | VCP | VCP |
| HTTP keep-alive p50 (ms) | 151–153 | 159–164 |

- **The `where` probe** (temporary Worker `ember-spike-cvx-where`, deleted at the end) created 3 DOs per hint and read
  `/cdn-cgi/trace` from inside each one:
  - no hint: EWR, MIA, EWR;
  - `enam`: MIA, MIA, MIA;
  - **`sam`: IAD, ORD, MIA.**
- **Cloudflare ignored the `sam` hint from this laptop.** Today no DO lands in South America, so Ember
  cannot place data in Brazil either. `sa:*` shards were measured in the smoke run (`d`) and gave the same latency as
  `us:*`. They were omitted from the tables accordingly.
- **Both backends sit ~150 ms from the laptop.** The comparison below is, in practice, Virginia vs. Miami/New
  Jersey.

## Results

### a. Hot document: counter with read-modify-write (20 s)

| In flight (sockets × window) | Convex mutations/s | Convex ack p50 / p95 / p99 (ms) | Ember mutations/s | Ember ack p50 / p95 / p99 (ms) |
|---|---|---|---|---|
| 60 (6×10) | 45 | 239 / 5,709 / 9,677 | **212** | 219 / 582 / 1,184 |
| 600 (6×100) | 38 | 2,481 / 40,575 / 41,815 | **1,454** | 397 / 558 / 592 |
| 60 (60×1) | 26 | 803 / 7,677 / 14,293 | **127** | 217 / 1,118 / 5,185 |

In-region (Convex: action with `ctx.runMutation`; Ember: `bench.md` B2, same hot shard but with inserts):

| In flight | Convex ok/s | Convex OCC failures | Ember (B2) mutations/s |
|---|---|---|---|
| 60 | 53 | 1,314 (54% of attempts) | 660 |
| 600 | **18** | **11,768 (97%)** | **1,479** |

- **Convex does not scale on a hot document.** Concurrent mutations on the same document conflict (OCC). Convex
  retries and gives up with `Documents read from or written to the "counters" table changed while this mutation
  was being run and on every subsequent retry`.
  - With higher concurrency throughput drops: 53/s at 60 in flight and 18/s at 600.
  - Through `ConvexClient`, the failure never surfaces to the app. The client drops the WebSocket (`WebSocket reconnected … after
    disconnect due to OptimisticConcurrencyControlFailure`), reconnects, and retries. The mutation eventually confirms, but
    with p99 of 10 to 42 s.
- **Ember serializes on the shard and group-commits.** At 600 in flight it reaches 1,454/s, the same throughput as B2 measured
  inside Cloudflare (1,479/s). The hot-shard ceiling is DO CPU, not the network link.
  - The ~400 ms ack p50 is queue time on the shard plus RTT.
  - **Ember: 38× Convex's throughput from the laptop, and 80× in-region.**
- **Zero lost increments on either side.** Final counter equals ack count
  (`lostOrExtra: 0`).
- **Here Ember uses the same read-modify-write as Convex.** `ctx.db.increment` exists, but was not used.
- **When Convex wins:** there is no hot-document scenario where Convex wins. Convex's recommendation for
  this case is a sharded counter (component), which shifts the work to the app.

### b. Spread writes: independent inserts (20 s)

In Convex everything hits one deployment. In Ember each socket writes to its own shard (`us:sp-…-i`).

| Sockets × window (in flight) | Convex mutations/s | Convex ack p50 / p99 (ms) | Ember mutations/s | Ember ack p50 / p99 (ms) |
|---|---|---|---|---|
| 8×50 (400) | 276 | 1,312 / 3,804 | **1,778** | 190 / 712 |
| 32×50 (1,600) | 623 | 1,576 / 9,007 | **4,483** | 252 / 2,360 |
| 256×1 (256) | 410 | 271 / 6,457 | **1,065** | 180 / 1,738 |

In-region:

| In flight | Convex (action) mutations/s | Convex ack p50 / p99 (ms) | Ember (`bench.md` B1) mutations/s | Ember ack p50 / p99 (ms) |
|---|---|---|---|---|
| 256 (4 actions × 64) | 4,547 | 56 / 84 | — | — |
| 800 (8 × 100) | **5,166** | 150 / 550 | — | — |
| 400 (8 shards × 50) | — | — | 5,683 | 59 / 137 |
| 1,600 (32 shards × 50) | — | — | **23,158** | 59 / 152 |

- **Convex's Pro ceiling sits around ~5k inserts/s**, near the S256 class limit of 256 concurrent mutations:
  - going from 256 to 800 in flight raises throughput by only 14%;
  - ack p50 climbs from 56 to 150 ms as calls queue up.
- **Ember scales with shard count:** 5.7k/s on 8 shards and 23k/s on 32 (`bench.md`). With enough shards it beats
  Convex Pro by ~4.5×. **There is no plan ceiling:** the limit is shard count and client budget.
- **From the laptop, Convex is bounded by connection count, not window size.** 8×50 gives ~280/s, or ~35/s per
  connection. 32×50 gives ~620–790/s, or ~20–25/s per connection. This is consistent with Convex executing
  mutations from a single client in order.
  - Ember pipelines over a single connection: ~220/s per socket at 50 in flight.
  - With the same socket and in-flight budget, **Ember achieved 2.6–7× more**.
- **Round 1 of 32×50 on Ember hit 1,836/s, with machine load at 109.** Round 2, at load 37, hit 4,483/s.
  The client suffers under machine load, and that spread is the laptop's margin of error.

### c. Reactive fan-out: N subscribers on `bench:latest`, one writer (20 writes, 500 ms apart)

Socket opens were staggered, 20 every 200 ms. "Delivery" is the time from the writer sending the mutation
until the update arrives at each subscriber, on the same clock.

| Subscribers | Backend | Updates received / expected | Subscribers at final value | Delivery p50 / p95 / p99 / max (ms) | Writer ack p50 (ms) |
|---|---|---|---|---|---|
| 100 | Convex | 2,000 / 2,000 | 100 | 210 / 417 / 459 / 483 | 190 |
| 100 | Ember | 2,000 / 2,000 | 100 | **198 / 274 / 275** / 276 | 200 |
| 430 | Convex | **5,679 / 8,600 (66%)** | 430 | 587 / 2,003 / 2,234 / 2,614 | 174 |
| 430 | Ember | **8,600 / 8,600** | 430 | **208 / 542 / 1,223** / 1,233 | 214 |

- **At 100 subscribers both tie on p50** (~200 ms, i.e. RTT plus commit). Ember has a tighter tail.
- **At 430 subscribers Convex coalesces states.** Everyone reaches the final value, but a third of intermediate values
  never reach subscribers.
  - This matches Convex's semantics: the client gets the latest consistent state, not every transition.
  - It is not data loss. Still, an app that needs every event must read a log rather than a `latest` query.
  - Delivery p50 rises to 587 ms (round 1: 627 ms).
- **Ember delivered all 8,600 updates, with a 208 ms p50.**
- **"From ack to update" means different things on the two systems.**
  - On Convex, the update arrives 15–300 ms after the writer's ack.
  - On Ember, it arrives with or before the writer's `mres` (p50 ≈ 0 ms). The shard sends patches on the same turn
    as the commit, before or alongside the ack.
  - The JSON records `deliveryFromAckMs`, but the fairest comparison is from send time.

### d. Query latency from Brazil (4 concurrent, 200 per case, distinct args, no cache)

| Case | Convex p50 / p95 / p99 (ms) | Ember p50 / p95 / p99 (ms) |
|---|---|---|
| socket, `recent` (take 10) | **168 / 354 / 827** | 229 / 538 / 1,197 |
| socket, `page` (paginate 20) | **155 / 348 / 637** | 228 / 659 / 759 |
| HTTP, `recent` | **159 / 223 / 289** | 230 / 739 / 1,169 |
| HTTP, `page` | 158 / 225 / 282 | 162 / 295 / 354 |

Numbers are from round 2. Round 1 is in the JSON: Convex 163–204 p50, Ember 164–205.

- **Statistical tie on p50.** Both sit between RTT and RTT + 70 ms, and round 1 flipped half the positions.
- **Convex had lower tails in both rounds.**
  - In Ember, "query over the socket" is `subscribe` → snapshot → `unsubscribe`. That inserts and deletes a subscription row in
    `_ember_subs`, a write on the shard, whereas Convex's `client.query` is an in-memory subscription.
  - Ember HTTP passes through the Worker before hitting the DO.
- **Ember does not win here.** To cut latency, Ember would need to place the shard close to the user, and today there are no DOs
  in South America.

### e. Bandwidth per update (fan-out, c)

| Backend | Bytes per update per subscriber | Frames per update |
|---|---|---|
| Convex | 476 | 1.00 |
| Ember | **255** | 1.03 |

- **This is the received frame payload**, counted in `onmessage` after any decompression. Whether
  permessage-deflate was active on the wire was not measured.
- **Ember sends ~46% less for a 64-byte document:**
  - Convex: a `Transition` containing version, `modifications`, `QueryUpdated`, and the full value;
  - Ember: a `patch` with the value.
- **On lists the gap widens:** Ember's `rowdiff` sends only changed rows (PLAN §19, ~400× on a 500-doc
  list). That case was not measured here.

### f. First result for a new client

Each measurement opens a client, completes the socket and handshake, runs `bench:latest`, and waits for the first result.

| Situation | Convex p50 / max (ms) | Ember p50 / max (ms) |
|---|---|---|
| Warm backend, 10 sequential clients | 681 / 825 | **379** / 1,409 |
| After 100 s idle (6 samples; Ember: fresh shards, already hibernated or evicted) | 774 / 843 | **508** / 512 |

- **Ember opens faster:** the socket carries subscriptions right alongside `hello`.
- **After 100 s idle, Ember pays ~130 ms waking the DO**, and Convex ~90 ms. Both stay under 1 s.
- **Convex has no shard cold start.** The deployment stays up, and the extra cost is connection setup and initial
  sync.

## Cost (public pricing read on 2026-11-05)

Sources:
- Convex: https://www.convex.dev/pricing and https://docs.convex.dev/production/state/limits
- Cloudflare: https://developers.cloudflare.com/durable-objects/platform/pricing/ and
  https://developers.cloudflare.com/workers/platform/pricing/

| Item | Convex Professional | Ember on user's account (Workers Paid) |
|---|---|---|
| Base | $25 per developer/month; 25M calls, 50 GB I/O, and 50 GB storage included | $5/month; 1M DO requests, 400k GB-s, 50M rows written, 25B rows read, and 5 GB included |
| Mutation (marginal) | **$2.00 per million calls**, plus I/O at $0.20/GB (measured: ~0.25 KB per call, or ~$0.05/M) | Inbound WS message to DO: 1/20 of a request at $0.15/M = $0.0075/M. Rows written at $1.00/M: **$6 per million inserts via WS** ($5 via HTTP) on this bench's table, which has index `by_n`; measured after PR #15; previously ~$10 |
| Query or subscription update | $2.00/M: limits state "subscription updates" count as calls | Client request: $0.0075/M. Outbound DO message to client: **free**. Rows read: $0.001/M |
| Fan-out of 1 write to 430 subscribers | up to 431 calls, or ~$0.00086 if each update counts as a call | 1 mutation, plus 430 free outbound messages |
| Storage | $0.20/GB-month above 50 GB | $0.20/GB-month above 5 GB |
| Duration & compute | query/mutation free; action at $0.30/GB-h | DO at $12.50 per million GB-s; 128 MB × active time; hibernated sockets pay nothing. Busy 24/7 shard: ~$4/month |
| Throughput ceiling | 256 concurrent mutations; ~5k inserts/s measured; 10,000 concurrent sessions | Per shard (~1.5k/s hot); no plan ceiling when summing shards |

- **Rows written per insert in Ember (measured after PR #15, `docs/spikes/rows-written.md`).** Counted via
  `cursor.rowsWritten`, the same counter Cloudflare bills, in local workerd (the account analytics API refused the
  query due to budget limits, so it was not checked on the bill).
  - **Before:** 8 rows per insert over WebSocket without user indexes (+1 dedup row deletion 7 days later); 6 over HTTP. This bench's table has index `by_n`, adding 1 row: 9 (+1) and 7.
  - **After:** **5** over WebSocket and **4** over HTTP without user indexes; **6** and **5** on the bench table. Under load, the changelog amortizes across the batch and WS inserts
    drop to 4. What remains is the document, the engine's `_id`/`_creationTime` indexes, and the dedup row (unindexed; the
    entire table is dropped weekly at zero row cost). Subscriptions no longer write anything.
  - **Result:** on this bench workload, Ember's marginal write cost is ~2.5–3× Convex's $2/M (down from ~5×); without user indexes, ~2–2.5×.
  - **Included headroom:** the 50M included rows cover ~8M mutations/month (with 1 index) in the $5 base, vs. 25M
    calls in Convex Pro's $25 base.
- **Reads, subscriptions, and fan-out:** Ember is 2–3 orders of magnitude cheaper. Outbound WS messages are free,
  and rows read cost $0.001/M.
- **This experiment cost $0 extra on both.** Everything fit within included allowances: ~344k calls on Convex, and
  under 1M rows written on Ember.

## Where Ember wins and where it loses

**Wins**
- **Hot document or shard:** 1,454/s vs. 38/s (laptop) and 1,479/s vs. 18/s (in-region), with zero conflict
  errors. The single largest measured gap.
- **Horizontal scale:** 23k/s on 32 shards vs. Convex Pro's ~5k/s ceiling. With the same client budget on the
  laptop, 2.6–7× higher.
- **Large fan-out:** 430 subscribers at 208 ms p50 and 100% of updates, vs. 587 ms and 66% of
  intermediate states.
- **Bandwidth:** 255 vs. 476 bytes per update, and `rowdiff` widens the gap on lists.
- **Read and reactivity cost:** outbound WS is free, whereas Convex bills each subscription update as a
  function call.
- **First response for a new client:** 379 vs. 681 ms, warm.

**Loses or ties**
- **Query latency from Brazil:** ties on p50, and Convex has a lower tail. Ember's socket `query`
  creates and deletes a subscription, and HTTP goes through the Worker.
- **Marginal write cost:** $5–6 per million inserts on the bench table (1 index) vs. $2 (was ~$10 before PR #15). What
  remains is the document, engine indexes, and the per-mutation dedup row; removing engine indexes would require changing the
  id format.
- **Region:** neither puts data in Brazil. The `sam` hint did not take effect, and DOs landed in MIA/IAD/ORD, so
  PLAN §19's "close to the user" does not apply to South America today.
- **Programming model:** OCC with `async` handlers in Convex vs. synchronous handlers on a shard in Ember.
  Convex has globally serializable transactions; Ember does not (PLAN §19).

## Caveats

- **Loaded machine.** The laptop had load 37–109 across 8 cores due to another agent. Client-side tails are
  inflated on both backends, and two alternating rounds were run. Within each round, backends ran
  back-to-back rather than interleaved.
- **Convex dev deployment.** S256 class, same as the plan. Prod was not measured.
- **Inserts in Ember's in-region B1/B2.** Ember's "in-region" uses `bench.md` (inserts in B2, load
  generator in IAD/EWR). Convex's uses `ctx.runMutation` from an action, one hop from the database with no
  WebSocket—the most favorable measurement possible for Convex.
- **Different clients.** The clients have different semantics: Convex runs a single client's mutations in order,
  while Ember pipelines with group commit. The harness is identical, but "8 sockets × 50" produces different
  server-side parallelism on each.
- **Decompressed frame bytes.** Bytes count frame payloads after decompression; on-wire compression was
  not measured.
- **Items left to verify.** Cross-check the workerd-measured rows written against the bill (DO SQL analytics); socket
  subscriptions no longer write to `_ember_subs` (PR #15).

## Cleanup

- **Cloudflare.** Deleted `ember-spike-cvx-test` (Worker and DOs), `ember-spike-cvx-where`, and D1
  `ember-spike-cvx-registry`. Final `ember-spike*` inventory is empty: no scripts, namespaces, or D1s.
- **Convex.**
  - `items` and `counters` were emptied (`npx convex import --replace` with an empty file; `bench:clear` returns 0).
  - The `ember-bench` project in the FreeCorps team and its dev deployment still exist (the CLI does not delete deployments).
  - The owner can delete both at Dashboard → ember-bench → Settings → Delete project.
