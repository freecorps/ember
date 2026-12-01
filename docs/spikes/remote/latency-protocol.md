# Latency and Protocol: Where Ember Still Loses and What Can Be Done (2026-11-14)

Investigation against `main` at `7e57209`, plus one change that came out of it: lazy-loaded auth (§3).

**Number labels:**
- **measured:** run here, with output in `evidence/` or `../local-bench/evidence/`;
- **read from code;**
- **extrapolated:** inference, not measured.

**Where it ran:**
- **Local:** Apple M3, workerd `1.20261103.1`, Miniflare `5.20261103.0-beta`.
- **Production:** FreeCorps account, 22:43 to 23:44 UTC.
  - Laptop in Campinas, edge at VCP.
  - DOs in MIA and EWR.
  - `ember-spike-lat-*` resources, all deleted (`evidence/latency-cleanup.txt`, empty inventory).

## Summary

| Hypothesis | Verdict | Decisive number |
|---|---|---|
| **S1.** WebSocket deflate doubles shard send cost | **Disproved in production** (true only in local workerd) | DO CPU per send: 3–5 µs with or without compression, for 472 B and 8.7 KB. Locally it was 30–103 µs. |
| **S2.** A read waits on another write's flush | **Confirmed** (measured) | At 100 SQL writes/s, every read pays +~27 ms (p50 3 → 30). At 20/s, p95 rises +30. At 5/s, p99 rises +30. |
| **S3.** The auth bundle weighs down cold isolates | **Confirmed and cut in half** | Before: `startup_time_ms` 53 vs. 6 without auth, and first shard call +98 ms. With lazy auth: 32 ms and +48 ms. |
| **S4.** +24 ms RTT and heavier tail | **Does not reproduce today** (measured, without Convex on the same day) | Query p50 of 139 ms over HTTP and 127 ms over socket, vs. 177–179 and 169–172 in round 7. Tail comes from the laptop's last mile (`/health` p95 = 104 ms). |
| **S5.** Production follow-ups from PRs #77 and #79 | **Not measured in this round** | — |
| **S6.** Real-user telemetry | **Implemented** in v0.10 (PR 6a-2; contract in contracts.md "Telemetry", RUM) | — |

## 1. S1: WebSocket compression (`permessage-deflate`)

### 1.1 Local (measured): who negotiates it and what it costs in workerd

Harness: `../local-bench/ws-compress.mjs`.
- Raw workerd, with the entry Worker and the DO in separate services, each with its own flags. Miniflare was also
  measured.
- The DO accepts with hibernation and only runs the `ws.send` loop.
- Node clients using the `ws` package.
- workerd process CPU, N = 300, 100 broadcasts per size, median of 3 (`ws-compress-1.txt`, `-2.txt`).

| Variant | 101 to client | CPU per send, 415 B / 8.7 KB |
|---|---|---|
| default flags, client requests | `permessage-deflate; client_max_window_bits=15` | **30 / 103 µs** |
| default flags, client does not request | (none) | **3.3 / 5.3 µs** |
| `no_web_socket_compression` on entry Worker only | (none) | 3.3 / 5.0 µs |
| flag on DO Worker only | compressed | 29 / 102 µs |
| entry **strips** `Sec-WebSocket-Extensions` before DO | compressed | 29 / 103 µs |
| Miniflare with flag on Worker | **compressed** | 30 / 103 µs |

- **Negotiation happens at the hop holding the client's HTTP connection.** The DO passes plaintext to that hop, which
  handles compression.
- **The flag did not take effect in Miniflare** because its own entry worker holds the socket using default flags.
- **In the real runtime, locally** (`reactive.ts DEFLATE=0`, `ws-compress-reactive.txt`):
  - `fanout-anon` drops from 8.5 to 3.4 ms per commit;
  - `fanout-page` drops from 9.1 to 3.35 ms.
- **RSS:** +114 MB vs. +36 MB for 300 sockets, i.e. ~260 KB per socket with zlib.

### 1.2 Production (measured): compression does not land on the DO's bill

Harness: `scripts/latency-ws.ts`, with `workers/wsbench.js` and `workers/wsagent.js`.
- Broadcast DO with 300 sockets, held by 60 DO agents inside Cloudflare (IAD/EWR/MIA).
- Each agent either requests the extension or does not (upgrade via `fetch`, with or without the header).
- 10 frames/s per socket, for a full UTC minute per case.
- CPU comes from GraphQL `durableObjectsPeriodicGroups` for that minute, divided by sends.
- 2 rounds, with variant order reversed.

| DO CPU µs per send (round 1 / 2) | 472 B patch | 8.7 KB frame |
|---|---|---|
| client requests deflate (101 confirms extension on all 300) | 2.0* / 4.3 | 2.9 / 3.4 |
| client does not request | 4.0 / 4.4 | 3.1 / 3.1 |
| Worker with `no_web_socket_compression` | 4.8 / 4.2 | 4.1 / 3.1 |

\* `outboundWebsocketMsgCount` for that minute came back partial (43k vs. 170k sent). The number is CPU divided
by the sends counted by the driver.

- **The 101 seen from the laptop** (`check` in `evidence/latency-ws.json`):
  - default flags: `permessage-deflate; client_max_window_bits=15`, with 100 patches of ~490 B taking **15.2 KB** on the wire,
    vs. 50 KB uncompressed;
  - with `no_web_socket_compression`: no extension. The flag works in production.
- **Conclusion:** in production the edge handles compression. For the shard, compression is free bandwidth: 3.3× fewer bytes, same
  CPU. **Keep it enabled.**
- **Round 2 map corrected:** the "17–21 µs per socket of native `ws.send`" was local workerd's deflate. In
  production, sending costs 3–5 µs per socket of DO CPU.

## 2. S2: read waiting on another write's flush (measured)

- **Read from code:**
  - The read path (`q`, `snap`, `POST /api/query` → `Shard.query`) does not write.
  - No response calls `await storage.sync()`.
  - What holds output back is the output gate.
- **Harness:** `scripts/latency-gate.ts` with `workers/gatebench.js`.
  - A "shard" DO running a write loop internally.
  - A neighboring client DO runs 200 sequential reads over WebSocket and over RPC (Ember's HTTP path).
  - 2 rounds.

| Concurrent writes (p50 / p95 / p99, ms) | 0/s | 5/s | 20/s | 100/s |
|---|---|---|---|---|
| SQL `INSERT`, client in same colo (round 1) | 3 / 4 / 4 | 3 / 4 / **32** | 3 / **34** / 36 | **30 / 31 / 32** |
| SQL, client 36 ms away (round 2) | 36 / 37 / 38 | 36 / **56** / 57 | **50** / 52 / 53 | **60** / 62 / 68 |
| KV `put` with `allowUnconfirmed` (control) | — | 2 / 3 / 4 | 1 / 2 / 3 | 1 / 3 / 4 |

- **An unrelated read waits for the previous commit's flush,** over both socket and RPC. Starting around ~30
  writes/s this affects every read, adding +~25–30 ms.
- **The control confirms the mechanism is the output gate.** `allowUnconfirmed` removes the delay, but only exists for KV API's
  `put`. For `sql.exec` there is no documented option
  ([SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), checked
  2026-11-14).
- **What to do:** document it as a platform limit. No runtime fix can preserve the read guarantee, because the gate
  holds all output from the object.
  - The alternative would be a storage-less follower (a DO receiving the change log and serving bounded-staleness queries).
  - That changes the guarantee (read-your-writes) and the architecture: high payoff only for constant-write apps, at
    high effort.

## 3. S3: Worker size and lazy-loaded auth

### 3.1 Local (measured): where the size comes from

Harness: `../local-bench/worker-bundle.ts` (`evidence/worker-bundle.txt`). Startup is spawn to first response,
minus a trivial Worker.

| Bundle | min / gzip | Startup in workerd (− trivial) | Largest slices |
|---|---|---|---|
| `init` without auth | 280 / 95 KiB | +8 ms | `runtime/shard.ts` 61, `ember-values` 26, `server/engine.ts` 22 KiB |
| `examples/email-lite` | 465 / 152 KiB | +18 ms | `postal-mime` 89, `ember-email` 84 KiB |
| `init` with local auth | 1,183 / 335 KiB | **+39 ms** | `better-auth` 314, `kysely` 186, `@better-auth/core` 124, `zod` 100 KiB |

- **Read from code:** `Shard` and the Worker only need `verify(token)`, which uses `jose` and `better-auth/cookies`
  (153 KiB). Yet every isolate was evaluating all of Better Auth and `auth.config.ts`.
- **Measured, manual:** putting Better Auth and the config behind `import()` in the same bundle (no code splitting) drops local
  startup from 45 to **31 ms**; without auth it is 16.5 ms.
- **Where the rest goes:** workerd still parses/compiles the script text. Removing all of it would require moving `Auth` to a separate script,
  which changes the auth DO namespace for deployed projects. Out of scope.

### 3.2 Production (measured): before, after, and without auth

Harness: `scripts/latency-cold.ts`.
- The `ember init` app, minified as in `ember deploy`, behind a probe module measuring in the Worker the RPC that
  wakes a shard.
- On every trial all three scripts are re-uploaded with a nonce, so every version is new and every isolate is cold.
- Rotating order, 10 trials, 9 of which measure cold starts.

| | without auth | auth before (eager) | **lazy auth** |
|---|---|---|---|
| upload API `startup_time_ms`, p50 (range) | 6 (6–14) | 53 (47–76) | **32** (24–60) |
| Worker → existing shard, first call on new version, p50 | 144 ms | 242 ms | **192 ms** |
| same, samples (ms) | 116–271 | 122, 235–320 | 115–198 |
| penalty over no auth | — | **+98 ms** | **+48 ms** |
| warm | 112 ms | 118 ms | 112 ms |
| new shard (creation + DDL) | 515 ms | 637 ms | 617 ms |

The previous 5-trial before/after run gave the same result: startup 55 → 35, cold 241 → 190.

**The change** (this PR) is the generated entry for `ember/auth.config.ts`, which now uses `emberAuthLazy` from
`@freecorps/ember-auth/lazy`:
- **The `Auth` DO** loads Better Auth and the config inside boot's `blockConcurrencyWhile`, before any event.
  Migration then runs as before.
- **`/api/auth/*`** loads on the first request to that path. Other paths load nothing.
- **`verify`** (JWT, cookie cache, session), `rotateKeys`, `admin`, `api`, and routing use static settings
  (`{ basePath, baseURL?, cookieStrategy }`). The CLI computes them at build time by evaluating the config in Node just as codegen already
  does.
  - The verifier is identical to `emberAuth`: `settings.ts` is shared, and a test compares both outputs.
  - With the function form `defineAuth((env) => …)`, the first `verify` loads everything, as before.
  - If the runtime-resolved config diverges from what build time saw, `console.error` warns.
- **An older `@freecorps/ember-auth`**, without `/lazy`, gets the previous entry.

Tests:
- `packages/auth/test/lazy.test.ts` (workerd): sign-up and sign-in via the lazy path; all three `verify` modes without
  loading Better Auth; parity with the full verifier; rotation and admin without loading; function form;
  divergence warning.
- `packages/cli/test/auth.test.ts`: full flow in Miniflare with the real bundle and eager fallback.
- `examples/files-auth-jobs`: end-to-end, with the dashboard.

## 4. S4: query latency from Brazil today (measured)

Harness: `scripts/latency-query.ts`.
- The `ember init` app on `main`, without auth.
- The shard landed in MIA (proxy: a `Where` DO created the same way read `cdn-cgi/trace`), and the Worker ran in VCP.
- 2 rounds of 200 sequential calls, interleaved.

| ms (p50 / p95 / p99) | round 1 | round 2 |
|---|---|---|
| laptop ↔ edge (`GET /health`, Worker only) | 24 / 104 / 129 | 23 / 103 / 113 |
| Worker (VCP) → shard (MIA), measured in Worker | 114 / 116 / 121 | 113 / 116 / 120 |
| HTTP query (`POST /api/query`, `messages:list` take 10) | **139** / 198 / 211 | **139** / 202 / 210 |
| socket query (`q` on an open socket) | **127** / 210 / 215 | **127** / 200 / 208 |

- **Round 7's extra 24 ms do not appear.**
  - HTTP: 139 vs. 177–179 ms.
  - Socket: 127 vs. 169–172 ms.
  - Both beat Convex from that round (163–166).
  - **Not a valid comparison:** Convex was not measured on the same day (`ember-bench` needs the
    owner's `.env.local`). Network routes shift day to day, and `perf-remote` itself saw 36 → 61 ms between rounds.
- **The in-Cloudflare leg is stable and expensive.** The ~114 ms from the VCP Worker to the MIA DO is the ocean: p99
  is only 7 ms above p50.
- **The tail measured here is last-mile.** `/health`, which never touches the DO, already has a 104 ms p95.
- **Without a DO in South America, what remains is better colo selection** (MIA vs. EWR, +~40 ms in R8) **and measuring
  real users (S6).**
- **Read from code:** every authenticated HTTP call makes two DO RPCs (`warm()` in `waitUntil`, plus the call itself,
  `worker.ts:345`). Since `verify` is local, `warm` saves nothing and doubles billed DO requests on the HTTP
  path. That is cost, not latency. Left unchanged.

## 5. S5: follow-ups from PRs #77 and #79 (not measured)

These require an auth-enabled app and a load generator that speaks the authenticated protocol (`loadgen.js` does not). Deferred
to a dedicated round:
- CPU per commit for authenticated fan-out;
- wake with dormant subscriptions;
- `httpFirst` and cache `resume` through the real edge;
- `put` under load with one savepoint per batch;
- fixed-boundary pagination.

## 6. S6: real-user telemetry (design; implemented in v0.10)

> Implemented in PR 6a-2 with these differences from the design: `rum: { sampleRate }` (not `sample`), no server-side
> override in `ready`; one data point per bucket (`double10` bucket, `double11` samples, `double12` weight) instead of buckets
> across columns; DO colo kept in memory only (not in `_ember_rt_meta` or the catalog), via `ready.colo` or `{t:"colo"}`;
> the screen shows summary cards and the country × colo heatmap (no time series with deploy markers). Contract: contracts.md, RUM.

**What to collect on the client** (`EmberClient`, zero cost when disabled):

| Metric | How to measure | Notes |
|---|---|---|
| `connect` | `new WebSocket` → `ready` (and → first `snap`) | separates socket setup from first value |
| `first_value` | `subscribe()` → first value | with source: `cache`/`http`/`snap` |
| `ack` | `mutate` → `mres` | RTT + flush; tail reveals queuing and group commit |
| `rtt` | existing heartbeat (`ping` → `pong`, auto-response that does not wake the DO) | pure RTT to the DO |
| `reconnect` | count, reason (close code, heartbeat, `offline`), and time to `ready` | — |
| `resume` | `unchanged` vs. full value, and bytes | shows whether the cache pays off |

**Shipping:**
- **No new socket frame.** A batched `POST /api/_ember/rum` every 60 s or on `pagehide` (`sendBeacon`), capped at
  ~2 KB.
- **Format:** client-aggregated histograms (log₂ ms buckets) per metric and shard.
- **Per-session sampling:** `rum: { sample: 0.05 }`, drawn once per app load. The server may override it via
  `ready` (`rumSample`).
- **No personal data.** No user id, IP, `clientId`, or args.
  - Sends the shard *kind*; *key* only when the app marks the shard as non-sensitive.
  - Sends function name, platform, and SDK version.
  - Country comes from `request.cf.country` and ingress colo from `request.cf.colo`, both in the Worker. IPs are never stored.

**Storage:**
- Same Analytics Engine dataset (`EMBER_METRICS`), with `blob5 = "rum"`.
- `blob4` = metric, `blob8` = shard (or kind), `blob10`–`12` = country, ingress colo, and DO colo.
- `double1`–`n` = buckets or p50/p90/p99 and batch count, with weight in `double5`.
- **DO colo:** the shard reads `/cdn-cgi/trace` once in its lifetime, stores it in `_ember_rt_meta`, and publishes it in the catalog
  (`colo` column in `shards`) and in `ready`.

**Dashboard screen (`apps/dashboard`):** a "Real Latency" page alongside `health.tsx` and `shards.tsx`.
1. **Cards:** 24 h p50/p95 for `first_value`, `ack`, and `rtt`, plus reconnect rate.
2. **Country × DO colo heatmap**, showing `rtt` p50 and session count.
3. **Per-shard table:** colo, `ack` and `first_value` p50/p95, subscribers, and last write.
4. **Time series** of p95 with deploy markers.

Query reuses `metrics-sql.ts` with `WHERE blob5 = 'rum'`.

## 7. Resources and cost

**Created and deleted** (`evidence/latency-cleanup.txt`; final inventory empty of scripts, namespaces, and D1):
- Workers `ember-spike-lat-ws`, `-ws-nocomp`, `-agent`, `-gate`, `-cold-noauth`, `-cold-auth`, `-cold-eager`, and `-q`.
- Their DO namespaces.
- No D1, route, domain, R2, or Queue.
- Secrets generated per process, stored as Worker secrets, kept out of logs and tracked files. Evidence
  is redacted (account, subdomain).

**Volume** (extrapolated from counts): ~2M WebSocket sends (unbilled), ~30k DO requests, and
~20k rows written. Stayed inside Workers Paid included allowances, marginal cost ~$0.

## 8. Recommendations (ordered by impact per effort)

1. **Done in this PR, S3:** lazy Better Auth. Cuts cold-isolate auth overhead in half (+98 → +48 ms
   p50) and startup time (53 → 32 ms), without changing storage or public APIs.
2. **S6, real-user telemetry + shard colo:** medium effort. Without it, latency conclusions keep
   coming from a single laptop in Campinas. Colo detection (one `cdn-cgi/trace` read per shard lifetime) is the cheapest part and
   can land first.
3. **`warm` only when `verify` hits the network:** minimal effort. Cuts DO requests in half on authenticated HTTP paths.
4. **S3, the remainder:** moving `Auth` to a separate script would eliminate the remaining 48 ms, but requires migrating the auth DO namespace
   for existing projects. Only worth doing with a safe migration path.
5. **S2:** documented as a platform limit with these numbers. A storage-less follower is only warranted if a real
   constant-write app actually hits this.
6. **S1:** nothing to do. Keep compression on.
7. **S4 and S5:** rerun the Convex side on the same day and cover the §5 follow-ups in a dedicated round.

## Caveats

- **P1 agents:** byte counts and JSON on the agent side (`ev.data` on a Workers client WebSocket)
  did not match what the laptop received. DO CPU and message counts do not depend on that, and payload contents were
  verified from the laptop (`check`).
- **P3:** ~115 ms "cold" samples—matching warm latency—showed up in all three variants. Likely the new version
  had not yet propagated to the DO isolate. Medians include all samples.
- **P2:** platform micro-benchmark, not the Ember runtime. The effect applies to any output from the object, which
  includes Ember.
- **Local:** the S1 payload is synthetic (pseudorandom ids and text), and local startup includes spawning the
  workerd process.
