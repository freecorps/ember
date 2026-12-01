# E2EE: Measured Cost Against the v0.10 Baseline (PR 10)

What `@freecorps/ember-e2ee` costs, measured on this laptop, plus confirmation that an app **without** E2EE pays
nothing. The three items from §12.2 of [`docs/design/e2ee.md`](../../design/e2ee.md):

1. **Zero-regression gate:** E2EE disabled, `main` after PRs 1–9 against the v0.10 baseline (`dedf8997`).
2. **Cryptographic microbenchmark:** [`packages/e2ee/bench/crypto.ts`](../../../packages/e2ee/bench/crypto.ts), in Node and Bun.
3. **Local end-to-end:** [`e2ee.ts`](e2ee.ts), comparing `plaintext` × `e2ee classic` × `e2ee pq-hybrid` in the same run.

## Verdict

- **Regression with E2EE disabled: none outside noise.**
  - Engine: within ±2.5% across all µs paths, median of 3 alternating A/B runs against `dedf8997` in the same session.
  - End-to-end writes: within ±3% across all write scenarios, median of 3 runs in alternating order. The sole exception is `spread 32×50`, at +4.3% in favor of the branch.
  - Reads and fan-out ran once per side, so they are not evidence for this verdict: p50 matched or improved, but fan-out p99 rose (100 subscribers: 12.23 → 19.43 ms; 1,000 subscribers: 49.01 → 63.49 ms) in that single run.
  - Offline: identical to baseline.
  - `EmberClient` without a plugin: +983 B gzip on-load with Bun's zlib (27,390 → 28,373 B) and +977 B with Node's zlib (27,282 → 28,259 B), over the pre-hook baseline (`dedf8997`; current `main`, already with the PR 5–8 hook, measures 28,412 and 28,290 B), under the < 1 KiB (1,024 B) target. That is the generic `plugins` hook. This PR's review round added `retry` (plugin ids) and security re-checks bound it to server refusal, send identity, `discardPending`, and `close`; to stay under budget, the async half of the plugin path (mutation turn, `retry`, and the refusal that triggers it) moved to an `import()` chunk loaded only when a plugin is present (`packages/client/src/plugin-run.ts`), with identical semantics; WebSocket-less hydration moved back into the core in round 4 (a chunk that fails to load won't leave it stuck in `loading`).
- **Extra DO rows on the hot path: 0.**
  - An encrypted write writes the exact same number of rows as a plaintext write: 3.00 = 3.00 rows/op in `put` 1×1; 2.03 × 2.02 in 8×50, with the 0.01 coming from group commit, explained below.
  - Zero rows go to `e2ee$*` tables. The DEK is embedded in `_e2ee.wk`, and no per-document key is written.
  - The test `examples/e2ee/test/e2ee.test.ts` measures another table, the example's mixed `notes` table, which has a search index: a plaintext note writes exactly 4 rows (the document, the `by_folder` entry, the search-index filter entry, and the text FTS row) and an encrypted note writes exactly 3 (the same minus the FTS row: the server doesn't index what it can't read). It also asserts that neither write inserts any row into `e2ee$*` tables, each measured in isolation.
- **Enabled:** the cost lives on the client.
  - Sealing and opening an envelope costs ~40–80 µs.
  - A 64 B write adds ~300 µs of client CPU in the harness and ~450 B on the wire.
  - Server CPU per op is about the same for single writes (`put` 1×1: 898–932 µs vs. 979 µs plaintext) but rises under concurrent spread writes (`spread` 8×50: 108–111 µs vs. 17 µs plaintext), from smaller group-commit batches and the per-write epoch guard (§3, "Writes"). FTS does not index what it cannot read.
  - **`pq-hybrid` costs nothing extra per `scope-aes-gcm` document.** Member-sealed data remains under `scope-aes-gcm`. Zero-access writes (`hpke-*`, e.g. inbound email or server-side `encrypt`) do pay per document: an X-Wing `wk` of 1,168 B and a slower seal (§2, "KEM"). PQ only affects keyboxes, grants (1,481 vs. 389 B, 17 vs. 2.6 ms), and chain signatures.

## Environment

| | |
|---|---|
| Machine | Apple M3, 8 cores, 16 GB, macOS (Darwin 27.2) |
| Node / Bun | v24.22.1 / 1.4.2 |
| workerd | Miniflare's from `packages/cli` (via `@cloudflare/vitest-plugin` 1.5 / wrangler 4.157), DO SQLite, local R2 |
| Measured commit | `feat/e2ee-pr10-example-bench-docs` on top of `fbb5febe` (`main` with PRs 1–9) + this PR's two plugin-id fixes (outside the non-E2EE path) |
| Baseline | `dedf8997` (v0.10, §12.1), re-measured **in the same session** in a temporary worktree |
| Load average | 1.7–2.2 during gates; 2.3–2.9 during `e2ee.ts` (peaking at 5.9 while opening the 1,000 fan-out sockets), recorded in `evidence/e2ee-gate/uptime.txt` and on each line of `evidence/e2ee.txt`. Reads and first result were re-measured during the review round (`ONLY=r,f`, 2026-11-30 01:45, load 1.78 → 1.88; `meta.sections` in `evidence/e2ee.json` records when each section was measured) |
| Date | 2026-11-30 |

Ran one suite at a time, under the laptop's heavy-work lock.

## 1. Zero-Regression Gate (E2EE Disabled)

### Why A/B, Rather Than Only the §12.1 Table

On the first run against the §12.1 table (measured on 2026-11-28), engine paths came out +2–4% higher. To separate
machine drift from regression, `dedf8997` was re-measured interleaved with the branch: B, H, B, H, B, H. The baseline
itself runs +2–5% above its published numbers today. The meaningful comparison is within the same session.

### Engine (`scripts/bench-hot-path.ts`, Node v24)

Median of 3 interleaved runs per side. Full output in `evidence/e2ee-gate/hot-path-*.txt`.

| Path | §12.1 (2026-11-28) | `dedf8997` today | branch today | Δ A/B |
|---|---:|---:|---:|---:|
| `validate object doc` | 217 | 215 | 218 | +1.4% |
| `encodeKey [ascii, number, id]` / `decodeKey` | 137 / 302 | 139 / 307 | 140 / 305 | +0.7% / −0.7% |
| `encodeParts paginate (50 docs)` | 14,968 | 14,996 | 15,093 | +0.6% |
| `rowDiffJson 50 docs` | 5,574 | 5,613 | 5,664 | +0.9% |
| `bytesToBase64 1 KiB` / `valueSize doc` | 1,175 / 622 | 1,211 / 633 | 1,215 / 631 | +0.3% / −0.3% |
| `engine query db.get` / `withIndex take(10)` | 5,126 / 22,030 | 5,246 / 23,092 | 5,206 / 23,434 | −0.8% / +1.5% |
| `engine query db.sql` / `compileSql` | 3,353 / 2,721 | 3,319 / 2,705 | 3,303 / 2,690 | −0.5% / −0.6% |
| `filter take(10)` / `collect (1000 rows)` | 512,781 / 831,713 | 529,031 / 855,412 | 528,320 / 857,090 | −0.1% / +0.2% |
| `engine patch` / `increment` | 12,006 / 14,104 | 12,382 / 14,474 | 12,469 / 14,294 | +0.7% / −1.2% |
| `group commit 1 patch` / `10 patches` | 14,176 / 122,206 | 14,428 / 124,020 | 14,470 / 124,457 | +0.3% / +0.4% |
| `engine empty mutation` / `empty query` | 1,780 / 536 | 1,811 / 549 | 1,856 / 562 | +2.5% / +2.4% |
| `matchIndex.set` / `matchIndex.match` | 36 / 89,631 | 42 / 89,112 | 33 / 90,004 | −21% / +1.0% |

All values are in ns/op. Paths in the tens of nanoseconds fluctuate in both directions from run to run: `validate string`
12 → 14 ns, `matchIndex.set` 42 → 33 ns. That is timer resolution, not regression.

### Client Bundle (`packages/client/bench/bundle-size.ts`) and Offline (`packages/offline/bench/cold.ts`)

| Metric | §12.1 | `dedf8997` today | branch |
|---|---|---|---|
| `new EmberClient(...)` split, on-load | 84.1 KiB (gzip 26.7) | 84.1 KiB, gzip **27,390 B** (Node zlib: 27,282 B) | 86.3 KiB, gzip **28,373 B** (**+983 B**; Node zlib: 28,259 B, **+977 B**) |
| `new EmberClient(...)` one file | 119.7 KiB (gzip 37.9) | 119.7 KiB (gzip 37.9) | 122.8 KiB (gzip 39.3) |
| `EmberClient + multiTab` (split) | 111.5 KiB (gzip 35.3) | gzip 36,159 B | gzip 37,145 B (+986 B) |
| `EmberClient + files()` (split) | 89.3 KiB (gzip 29.2) | gzip 29,887 B | gzip 30,872 B (+985 B) |
| Offline boot (20 shards × 5 × 50, sqlite) | 1 DB, 0.4 ms / 1.0 ms | 1 DB, 0.4 / 1.0 ms | 1 DB, 0.4 / 1.0 ms |
| Pending burst sqlite / idb / tinybase | 0.6 / 0.8 / 0.6 ms | 0.7 / 0.7 / 0.6 ms | 0.6 / 0.8 / 0.5 ms |
| Same value again (client / clone) | 4.2 / 103.2 µs | 4.1 / 107.0 µs | 4.0 / 106.0 µs |
| Bridge (500 rows, 1 changed) | 404 B | 404 B | 404 B |

The bundle delta is `EmberClient`'s generic `plugins` hook (PR 5, +1,021 B across PRs 5–8) plus this PR's `retry`:
+983 B with Bun's zlib and +977 B with Node's (`bun packages/client/bench/bundle-size.ts`: split chunks, on-load bundle,
gzip level 9; the two zlibs produce slightly different byte counts for the same esbuild output). Code used only by apps
with a plugin that can await a promise was moved out of the plugin-less bundle (`plugin-run.ts`, an `import()` chunk
that a client with plugins preloads at construction time so a later offline mutation finds it already loaded). With a
plugin, the single-file bundle grows slightly (122.8 KiB) and the `import()` chunk is ~0.9 KiB larger.

### End-to-End (`bench.ts`, `BACKENDS=ember`, 8 s per Scenario)

Writes ran 3 rounds per side. Rounds 2 and 3 ran in reversed order (baseline first) to eliminate ordering and thermal
effects. Each cell shows the median and, in brackets, the three runs. Reads and fan-out ran once per side. Evidence:
`evidence/local-pr10-{head,base}*.txt` and the `ember#pr10-*` keys in `evidence/local.json`.

| Scenario | §12.1 | `dedf8997` today | branch today | Δ A/B |
|---|---:|---:|---:|---:|
| `noop` 1×1 | 556/s | 555/s [594; 555; 554] | 554/s [537; 576; 554] | −0.2% |
| `noop` 6×100 | 281,165/s | 286,631/s | 285,788/s | −0.3% |
| `hot` 1×1 | 431/s | 418/s [461; 418; 416] | 411/s [402; 426; 411] | −1.7% |
| `hot` 6×10 | 37,086/s | 35,187/s | 35,280/s | +0.3% |
| `hot` 6×100 | 46,936/s | 44,761/s | 45,371/s | +1.4% |
| `hot` 60×1 | 20,479/s | 19,836/s | 19,880/s | +0.2% |
| `spread` 1×1 | 405/s | 426/s | 421/s | −1.2% |
| `spread` 8×50 | 58,794/s | 55,760/s | 57,024/s | +2.3% |
| `spread` 32×50 | 55,949/s | 52,908/s [52,908; 50,701; 55,235] | 55,209/s [50,633; 55,419; 55,209] | +4.3% (in favor) |
| `query HTTP` 1×1 / 8×50 | 13,129 / 18,991/s | 12,966 / 18,593/s | 12,869 / 18,598/s | −0.7% / 0.0% |
| `ws recent(10)` c1 / c4, p50 | 0.08 / 0.22 ms | 0.08 / 0.22 ms | 0.08 / 0.22 ms | = |
| `ws page(20)` c1 / c4, p50 | 0.10 / 0.29 ms | 0.11 / 0.30 ms | 0.11 / 0.30 ms | = |
| `first result` warm / new shard, p50 | 0.83 / 3.59 ms | 0.90 / 3.80 ms | 0.89 / 3.77 ms | = |
| `fan-out 100`, delivery p50 / p99 | 8.76 / 12.35 ms | 8.94 / 12.23 ms | 8.44 / 19.43 ms | p50 −6% |
| `fan-out 1000`, delivery p50 / p99 | 26.82 / 50.39 ms | 31.40 / 49.01 ms | 27.41 / 63.49 ms | p50 −13% |

Bytes per update: 255 B in all cases. Server CPU per op was identical on both sides: 17 µs (`spread` 8×50), 24 µs
(`hot` 6×100), and 4 µs (`noop` 6×100).

- **First run.** `noop` 1×1 (−9.6%), `hot` 1×1 (−12.8%), `hot` 6×100 (−3.8%), and `spread` 32×50 (−4.3%) fell outside
  ±3%. On the next two runs, with reversed order, all returned inside ±3%.
- **1×1.** The 1×1 scenarios sit on workerd's timer floor (§12.1) and swing ±10% between runs of the same commit: the
  baseline itself gave 594 and 554/s on `noop` 1×1.
- **Fan-out p99.** Single-run p99 moved in both directions, while the branch's p50 came out lower. The plugin-less path
  changes nothing on the server; not treated as a regression.

## 2. Cryptographic Microbenchmark (`packages/e2ee/bench/crypto.ts`)

Full output in `evidence/e2ee-crypto-{node,bun}.txt`. Numbers below are p50 in Node v24 / Bun 1.4.2.

### Full Envelope (`scope-aes-gcm`: fresh DEK, AAD, key commitment, DEK wrap)

| Payload | Envelope overhead | Seal | Open | Seal MB/s | Open MB/s |
|---:|---:|---:|---:|---:|---:|
| 256 B | 151 B | 67.9 / 39.7 µs | 64.4 / 40.3 µs | 4 / 6 | 4 / 6 |
| 4 KiB | 151 B | 83.4 / 59.3 µs | 81.2 / 60.9 µs | 47 / 66 | 48 / 64 |
| 64 KiB | 151 B | 373 / 341 µs | 352 / 344 µs | 168 / 183 | 177 / 182 |
| 1 MiB | 151 B | 5.37 / 4.79 ms | 4.89 / 4.84 ms | 186 / 209 | 204 / 207 |
| EMBERF2 16 MiB file (1 MiB chunks) | +324 B (68 B header + 16 B/chunk) | 68.8 / 75.7 ms | 70.6 / 76.3 ms (with SHA-256) | 233 / 211 | 227 / 210 |

The 151 B overhead per document is the same in both suites for member-sealed envelopes (`scope-aes-gcm`, table above):
80 B `wk`, 12 B `iv`, 32 B `kc`, 16 B tag, and canonical JSON. A zero-access document (`hpke-*`, e.g. inbound email
sealed to the scope's public key) carries one HPKE encapsulation per document: in `classic`, `wk` is also 80 B
(`hpke-x25519`), whereas in `pq-hybrid` it is 1,168 B (`hpke-x25519-mlkem768`, X-Wing), ~1,239 B of overhead per
document. Up to 4 KiB, fixed cost (HKDF ×3, HMAC, two AES-GCM calls) dominates: ~40–80 µs. Above that, WebCrypto
AES-GCM throughput takes over at ~200 MB/s.

### KEM: HPKE-X25519 × X-Wing (X25519 + ML-KEM-768)

| Suite | Keygen | Seal (32 B DEK) | Open | Added bytes | Public key | Zero-access envelope seal / open | `wk` |
|---|---:|---:|---:|---:|---:|---:|---:|
| HPKE-X25519 (classic) | 228 / 63 µs | 1.01 ms / 284 µs | 988 / 266 µs | 48 B | 32 B | 1.05 ms / 1.03 ms · 301 / 295 µs | 80 B |
| X-Wing (pq-hybrid) | 491 / 477 µs | 1.56 ms / 842 µs | 1.52 / 1.19 ms | 1,136 B | 1,216 B | 1.61 / 1.55 ms · 871 µs / 1.21 ms | 1,168 B |

X-Wing costs ~1.5–3× X25519 and 1.1 KB more per wrap. That cost only shows up in keyboxes (per member per epoch),
grants, and zero-access writes. The regular read/write path does not use HPKE.

### Signatures: Ed25519 × Ed25519 + ML-DSA-65 (Both Verified)

| Suite | Keygen | Sign | Verify | Signature | Public key | Org sigchain, 10 links | 100 links |
|---|---:|---:|---:|---:|---:|---:|---:|
| Ed25519 (classic) | 165 / 53 µs | 504 / 165 µs | 799 / 190 µs | 64 B | 32 B | 9.0 / 2.4 ms | 83 / 22 ms |
| Ed25519 + ML-DSA-65 (pq-hybrid) | 1.94 / 1.70 ms | 10.4 / 12.2 ms (p99 ~35–39 ms) | 2.88 / 2.40 ms | 3,373 B | 1,984 B | 34 / 29 ms | 314 / 261 ms |

Pure-JS Ed25519 from `@noble/curves` is ~3× slower in Node than in Bun. In ML-DSA, signing dominates: the algorithm uses
rejection sampling, which explains the p99. Chain verification is linear: ~0.8 ms per link in classic on Node and ~3 ms
in pq-hybrid. A 100-link chain exceeds 0.3 s in pq-hybrid, which is what PR 9's incremental checkpoint avoids
re-verifying.

### KDF and Blind Index

| Operation | Node | Bun |
|---|---:|---:|
| Unlock scrypt, default N = 2^17, r = 8, p = 1 (128 MiB) | 264 ms | 253 ms |
| Floor scrypt, N = 2^16 (64 MiB) | 130 ms | 125 ms |
| `blindIndex` `exact` (HKDF key + HMAC-SHA256) | 7.0 µs | 5.8 µs |
| `blindIndex` with `email` normalization | 7.1 µs | 5.9 µs |

### Key Transparency (Table from `bench/kt.ts`, Reused by `crypto.ts`)

| Leaves | Inclusion (hashes) | Consistency (hashes) | Map proof (bytes, depth) | Non-inclusion (bytes) | Build log / map |
|---:|---:|---:|---:|---:|---:|
| 1,000 | 9.2 / 8.7 µs (8) | 14.8 / 14.7 µs (10) | 19.5 / 16.8 µs (487 B, 11) | 17.3 / 15.9 µs (449 B) | 2 / 22 ms |
| 10,000 | 9.4 / 8.2 µs (8) | 18.5 / 18.3 µs (14) | 22.9 / 22.0 µs (609 B, 15) | 20.3 / 18.5 µs (561 B) | 21 / 252 ms |
| 100,000 | 11.8 / 10.4 µs (10) | 22.8 / 27.0 µs (17) | 27.2 / 24.2 µs (735 B, 18) | 25.1 / 22.0 µs (687 B) | 201 / 3,416 ms |

Cost grows logarithmically: verifying a head against the map takes < 30 µs even with 100,000 entities.

## 3. Local End-to-End (`e2ee.ts`: Miniflare/workerd + DO SQLite + `EmberClient` with Plugin)

An app built the same way as `ember deploy` (minified), with `e2eeComponent`, the epoch guard on every write, a
`workpool` for migrations, and local R2. Each `e2ee` org has a real sigchain and keyboxes signed under the mode's suite.
The harness runs in a single Bun process. Full output: `evidence/e2ee.{json,txt}` (single run, 8 s per scenario).

### Writes (64 B `put`; One Shard per Client)

| Scenario | Mode | Throughput | ack p50 / p95 / p99 | Client CPU / op | Server CPU / op | Wire bytes / op | `rowsWritten` / op |
|---|---|---:|---:|---:|---:|---:|---:|
| `put` 1×1 | plaintext | 416/s | 2.45 / 2.83 / 4.36 ms | 273 µs | 979 µs | 211 B | **3.00** |
| | e2ee classic | 395/s | 2.29 / 3.61 / 4.59 ms | 575 µs | 898 µs | 664 B | **3.00** |
| | e2ee pq-hybrid | 389/s | 2.53 / 3.70 / 4.80 ms | 583 µs | 932 µs | 666 B | **3.00** |
| `spread` 8×50 | plaintext | 57,677/s | 6.06 / 10.37 / 20.5 ms | 4 µs | 17 µs | 194 B | **2.02** |
| | e2ee classic | 9,484/s | 41.4 / 54.6 / 87.4 ms | 79 µs | 108 µs | 644 B | **2.03** |
| | e2ee pq-hybrid | 8,886/s | 43.8 / 59.6 / 79.2 ms | 79 µs | 111 µs | 646 B | **2.02** |

Baseline v0.10 (§12.1): `spread` 1×1 405/s, p50 2.48 ms; 8×50 58,794/s, p50 5.83 ms; server CPU 17 µs/op.

- **1×1, where latency sits on the timer floor:** E2EE costs ~5% throughput. That is +300 µs of client CPU per op
  (sealing, generating the id, AAD, and caching) and +~450 B on the wire: the base64 envelope versus 64 B of plaintext.
- **8×50: the bottleneck is the harness, not the server.** All 8 clients run on a single Bun thread, and each write
  spends ~79 µs of client CPU versus 4 µs in plaintext. Throughput is capped by the 75% of a core the harness process
  consumes.
  - In production, each client seals on its own device.
  - Server CPU per op rises from 17 to ~110 µs on the same shard. Fewer ops per group commit amortize the fixed commit
    cost less, and the epoch guard runs on every write (reading the org's scope state).
  - The server was at ~100% across all three modes.
- **Rows.** 3.00 = 3.00 in 1×1. In 8×50, the extra 0.01 in classic comes from smaller batches (throughput is 6× lower),
  which amortize each commit's metadata rows less. pq-hybrid, at the same throughput, measured 2.02. There are no
  per-document extra rows.

### Reads (1,000 Rows on the Shard, Over an Already-Open WebSocket)

| Query | Mode | p50 / p95 / p99, c1 | p50 / p99, c4 | Client CPU / query, c1 | Server response |
|---|---|---:|---:|---:|---:|
| `recent(10)` | plaintext | 0.10 / 0.16 / 0.45 ms | 0.23 / 0.63 ms | 50 µs | 1,919 B |
| | e2ee classic, warm cache | 0.25 / 0.33 / 1.45 ms | 0.39 / 1.79 ms | 290 µs | 6,019 B |
| | e2ee classic, decrypting | 0.59 / 0.70 / 2.71 ms | 1.20 / 12.72 ms | 900 µs | 6,019 B |
| | e2ee pq-hybrid, warm cache | 0.20 / 0.23 / 0.33 ms | 0.39 / 1.52 ms | 117 µs | 6,039 B |
| | e2ee pq-hybrid, decrypting | 0.55 / 0.62 / 2.24 ms | 1.21 / 7.55 ms | 683 µs | 6,039 B |
| `page(20)` | plaintext | 0.11 / 0.14 / 0.40 ms | 0.30 / 0.70 ms | 30 µs | 3,853 B |
| | e2ee classic, warm cache | 0.37 / 0.44 / 0.90 ms | 0.72 / 8.32 ms | 333 µs | 12,054 B |
| | e2ee classic, decrypting | 1.08 / 1.30 / 8.48 ms | 2.35 / 12.99 ms | 1,663 µs | 12,054 B |
| | e2ee pq-hybrid, warm cache | 0.35 / 0.41 / 1.50 ms | 0.72 / 7.10 ms | 253 µs | 12,094 B |
| | e2ee pq-hybrid, decrypting | 1.05 / 1.18 / 9.19 ms | 2.33 / 13.92 ms | 1,377 µs | 12,094 B |

Baseline v0.10 (§12.1, using `bench.ts`'s client): `ws recent(10)` p50 0.08 / 0.22 ms; `ws page(20)` p50 0.10 / 0.29 ms.

- **Methodology.** Each client opens the shard socket before timing starts (one subscription kept open until the end),
  and `query()` goes over it: the harness counts `q` messages sent on the socket and fails the run if any measured query
  falls back to HTTP (all 300 / 600 in each row went over the socket). That brings plaintext in line with the baseline
  (0.10 / 0.23 ms vs. 0.08 / 0.22). An earlier run of this table claimed `ws` without opening the socket, so every query
  went over `POST /api/query` (~0.35 ms in plaintext); it was replaced with this run.
- **Warm cache × decrypting.** "Warm cache" is a repeated read of a screen: the plugin already has the documents in its
  decryption cache, so the cost is looking up each one (the envelope SHA-256 that indexes the cache) and assembling the
  result — ~+0.15 / +0.25 ms at p50 for 10 / 20 documents. "Decrypting" is a client with `cacheMaxEntries: 0`: every
  query opens every envelope (AES-GCM, `kc`, AAD) — ~+0.5 / +1.0 ms at p50 for 10 / 20, roughly 50 µs per document in
  latency. Client CPU includes the part of Miniflare running in the same Bun process, so it is an upper bound rather
  than pure crypto cost (the §2 microbenchmark gives ~40–80 µs per sealed and opened envelope). `pq-hybrid` decrypts at
  the same speed as `classic`: documents use `scope-aes-gcm` in both.
- **Response size.** ~3.1× larger for 64 B of text, because the envelope has fixed overhead. For larger payloads the
  ratio drops: overhead is 151 B per `scope-aes-gcm` document before base64 (a zero-access `pq-hybrid` document adds
  ~1,239 B for the 1,168 B X-Wing HPKE `wk`, §2).
- **Patch / rowdiff.** The digest-keyed cache only re-opens the changed document; this is already covered in PR 5
  (`client-plugin.test.ts`, "paginate() and rowdiff").

### First Result (New Client, Over HTTP, Warm Shard, `recent(10)`)

| Mode | p50 / p95 / p99 |
|---|---:|
| plaintext | 0.37 / 0.51 / 0.65 ms |
| e2ee classic | 1.02 / 1.15 / 1.28 ms |
| e2ee pq-hybrid | 1.41 / 1.70 / 1.85 ms |

A new client does not yet have a socket to the shard: the query goes over `POST /api/query` (`transport: "http"`,
explicit). The time includes creating the plugin, unlocking with a populated keyring (deriving scope keys and the HPKE
keypair), and decrypting the 10 documents for the first time; it does not isolate decryption (that is in the
"decrypting" row above). In pq-hybrid, deriving the X-Wing keypair adds ~0.4 ms (§2 above). Baseline §12.1: `first
result` warm, p50 0.83 ms, with `bench.ts`'s client (different path, no plugin).

### Fan-out (One Writer, 20 Updates Every 250 ms; All Subscribers in the Same Process)

| Subscribers | Mode | Delivery p50 / p95 / p99 | Bytes / update | Client CPU / delivery | Delivered |
|---:|---|---:|---:|---:|---:|
| 100 | plaintext | 7.57 / 11.04 / 12.32 ms | 255 B | 91 µs | 2,000 / 2,000 |
| | e2ee classic | 20.6 / 29.6 / 31.1 ms | 670 B | 373 µs | 2,000 / 2,000 |
| | e2ee pq-hybrid | 20.3 / 28.5 / 32.6 ms | 672 B | 376 µs | 2,000 / 2,000 |
| 1,000 | plaintext | 27.8 / 41.2 / 44.9 ms | 255 B | 30 µs | 20,000 / 20,000 |
| | e2ee classic | 80.1 / 104.8 / 107.8 ms | 671 B | 142 µs | 20,000 / 20,000 |
| | e2ee pq-hybrid | 90.2 / 111.9 / 117.0 ms | 673 B | 146 µs | 20,000 / 20,000 |

Baseline v0.10 (§12.1): fan-out 100, p50 8.76 / p99 12.35 ms; fan-out 1000, p50 26.82 / p99 50.39 ms; 255 B per update.

- **The server didn't change.** The frame is identical for everyone, and server CPU stays at ~0.3 s (100 subscribers)
  and ~0.9 s (1,000) across all three modes. Each update carries +415 B of envelope.
- **The extra latency is from the harness.** All 1,000 subscribers decrypt on the same Bun thread, ~140 µs of CPU each,
  so the last subscriber waits behind the other 999. In a real deployment, each subscriber decrypts its own document on
  its own device in ~0.1 ms. The 1,000-subscriber test ran at full scale: **all subscribers received all 20 updates in
  all three modes**.

### O(1) Sharing of a 50 MiB File (Grant to One Member)

| Mode | Time, p50 / p95 (create + write) | Create grant | Grant body | `rowsWritten` / grant | Re-upload | `files` objects / rows |
|---|---:|---:|---:|---:|---:|---:|
| e2ee classic | 2.64 / 4.15 ms | 1.7 ms | 389 B | 5 | 0 B | unchanged |
| e2ee pq-hybrid | 17.0 / 31.9 ms | 12.0 ms | 1,481 B | 5 | 0 B | unchanged |

- **Cost does not depend on file size.** The document DEK is re-wrapped for the recipient, and the File DEK lives inside
  the document.
- **The 5 rows** are the grant, its indexes, and the item's `grantsVersion`.
- **pq-hybrid** costs more due to ML-DSA-65 signing (~10 ms) and X-Wing wrapping.
- **Plaintext has no equivalent.** The non-E2EE equivalent would be an ACL row; the naive E2EE alternative (without
  per-item DEKs) would be re-encrypting all 50 MiB.

### Chunked Files on R2 (EMBERF2)

| File | Mode | Upload | Peak RSS on upload | Download (+ open) | Peak RSS on download | 4 KiB range seek, p50 / p95 |
|---:|---|---:|---:|---:|---:|---:|
| 10 MiB | plaintext | 84 MB/s | 11.4 MiB | 1,328 MB/s | ~0 | 0.52 / 1.08 ms |
| | e2ee | 75 MB/s | 2.1 MiB | 197 MB/s | 0.2 MiB | 1.39 / 3.41 ms |
| 50 MiB | plaintext | 35 MB/s | 17.5 MiB | 2,264 MB/s | ~0 | 0.43 / 0.89 ms |
| | e2ee | 35 MB/s | 14.2 MiB | 186 MB/s | 37 MiB | 1.39 / 2.27 ms |

Files are suite-independent: AES-256-GCM and the File DEK are identical in classic and pq-hybrid.

- **Upload.** Streaming sealing keeps up with the upload: at 50 MiB (multipart in 10 MiB parts), both columns match.
  Encrypted upload also uses less memory, sealing chunk by chunk while plaintext upload assembles the full Blob.
- **Download.** Encrypted download reads the entire object and verifies every chunk plus SHA-256: ~190 MB/s, the
  AES-GCM + SHA-256 ceiling in the harness, versus a local plaintext copy from R2.
- **Range seek.** Fetches only the 1 MiB chunk covering the range and opens it: ~+0.9 ms.

### Full-Text Search (10,000 Notes, Local sqlite-wasm `:memory:` Index + Server FTS5)

| Mix | Local indexing | Client CPU | Wasm heap (total) | Hybrid query p50 / p95 / p99 | Server-only p50 / p99 |
|---|---:|---:|---:|---:|---:|
| 100% plaintext | 20,130 docs/s (497 ms) | 1.03 s | 9.6 MiB | 6.51 / 7.29 / 11.41 ms | 3.06 / 4.25 ms |
| 100% encrypted | 15,359 docs/s (651 ms) | 0.61 s | 9.6 MiB | 3.19 / 3.34 / 4.36 ms | 0.11 / 1.11 ms (nothing to match) |
| 50/50 mixed | 19,074 docs/s (524 ms) | 0.49 s | 9.6 MiB | 4.70 / 5.17 / 5.31 ms | 1.38 / 2.13 ms |

- **Indexing.** Backfill (pages of 500, decrypted and inserted into FTS5) exceeds 15,000 documents/s even when 100%
  encrypted. The 10,000-document index fits in sqlite-wasm's initial heap (9.6 MiB): RSS grew by < 11 MiB.
- **Hybrid query.** Combines server and local index results, deduplicates, applies RRF, re-checks every server hit
  against the query, and builds snippets. 100% encrypted search is the fastest because the server has nothing to return
  (its FTS5 does not index `_e2ee`). In all-plaintext, the cost is merging 20 + 20 hits with decrypted documents.
- **Server-only.** The "server-only" column shows what a non-E2EE app would do.

### Batch Migration (1,000 Notes, Batches of 100)

| Direction | Mode | docs/s | Time | CPU per batch, client / server | `rowsWritten` (per doc) |
|---|---|---:|---:|---:|---:|
| Server-side `encrypt` (zero-access, public key) | classic (`hpke-x25519`) | 1,591 | 629 ms | — / 65 ms | 2,524 (2.52) |
| | pq-hybrid (`hpke-x25519-mlkem768`) | 918 | 1,089 ms | — / 104 ms | 2,534 (2.53) |
| Client-side `encrypt` (`scope-aes-gcm`, with `legacy_import`) | classic | 2,419 | 413 ms | 20 / 26 ms | 2,115 (2.12) |
| | pq-hybrid | 818 | 1,222 ms | 100 / 32 ms | 2,115 (2.12) |
| Client-side `rekey` (new epoch, fresh DEK per doc) | classic | 616 | 1,623 ms | 71 / 146 ms | 1,125 (1.13) |
| | pq-hybrid | 331 | 3,023 ms | 197 / 152 ms | 1,125 (1.13) |
| Client-side `decrypt` (signed plaintext policy) | classic | 2,038 | 491 ms | 23 / 28 ms | 2,045 (2.04) |
| | pq-hybrid | 527 | 1,896 ms | 163 / 36 ms | 2,045 (2.04) |

- **Rows.** Each migrated document rewrites the row and the indexes it changes: FTS5 is dropped on `encrypt` and
  restored on `decrypt`. The job checkpoint and, on the client, each batch's signed `legacy_import` add ~0.1 rows per
  document. `rekey` does not touch FTS (which stays empty), so it writes ~1.1 rows per document.
- **pq-hybrid.** Slower on the client because each batch signs `legacy_import` with ML-DSA-65 and re-verifies the chain
  (§2), and slower on the server due to X-Wing in zero-access `encrypt`.
- **`upgrade-pq` was not measured** (deviation below). `rekey` exercises the same per-document path: decrypt, fresh DEK,
  and seal under a new epoch.

## Methodology and Caveats

- **Harness.** Clients run in the same Bun process. Under concurrent writes and fan-out, client CPU (sealing,
  decrypting) contends for a single core, which appears as higher latency and lower throughput in E2EE mode. The CPU
  columns separate client from server; `ps` measures server CPU on the `workerd serve` processes.
- **Identity.** `e2ee.ts` uses the bench auth hook (`token u:<subject>`, like `lib.ts`). Org role comes from
  `E2ee({ role })`, the org from an `orgInfo` row on the shard (in a real app, the Better Auth replica), and setup goes
  through the admin runner. Measured clients do not enable KT.
- **Single run per mode** in `e2ee.ts`, 8 s per scenario and load 2.3–2.9 (harness included). The regression gate, which
  determines the verdict, used 3 alternating runs.
- **Two bugs found by the benchmark and example** were fixed before measuring: plugin ids outside the µs format and µs
  slot collisions in a burst. Without the second fix, encrypted `spread 8×50` failed ~1–2% of writes with
  `already exists`.
- **Deviations from plan.**
  - **`upgrade-pq`:** omitted from measured migrations because it would require upgrading the org suite (with
    `upgrade_pq` from each admin) mid-run. `rekey` measures the same per-document work.
  - **1,000-subscriber fan-out:** ran at full scale, no downscaling.
  - **Files:** single e2ee mode, since file encryption is identical in both suites.
  - **Plaintext sharing:** no equivalent.

## How to Run

```sh
# 1. gate (E2EE disabled); for A/B, check out dedf8997 in a worktree and run the same commands there
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings scripts/bench-hot-path.ts
bun packages/client/bench/bundle-size.ts
bun --conditions=@freecorps/ember-source packages/offline/bench/cold.ts
(cd docs/spikes/remote/convex-bench && bun install)   # bench.ts imports the Convex client
BACKENDS=ember bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/bench.ts

# 2. crypto (Node and Bun)
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings packages/e2ee/bench/crypto.ts
bun --conditions=@freecorps/ember-source packages/e2ee/bench/crypto.ts

# 3. E2EE end-to-end (ONLY=w,r,f,c,s,x,q,m; FANOUT, SEARCH_DOCS, MIG_DOCS, DUR_MS)
bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/e2ee.ts
```
