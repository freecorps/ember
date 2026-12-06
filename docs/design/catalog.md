# Shard catalog: a bucketed directory (#218)

> **Status:** design, not implemented. Part of epic #250 (Hyperscale 0). Supersedes, once its slices land, the "Targets = catalog" paragraph of contracts.md "Replicated tables", the "Shard catalog" bullet of contracts.md "Telemetry, registry, and dashboard", and the catalog parts of "`ctx.shards`", "Deploy: … `ember shards`" and "E2EE: migrations" (#203). Until then contracts.md describes the code.
> **Goal:** the catalog and registry cost O(1) per shard lifetime, nothing periodic per shard, no singleton on the path of a shard's first write, and 100M (and 1B) shards fit. No DX change: `ctx.shards.list/fanOut` keep shape, order and cursor; `ember shards ls` keeps its columns.

## 0. Decisions

| # | Decision |
|---|---|
| C1 | **Buckets are `Shard` instances** named `_dir:<b>` (`b` = 0..N−1, decimal). D4 is unchanged (no new DO class). `_dir` cannot be an app kind: `isValidShardName` requires a kind starting with a letter, so the Worker, `ctx.onShard`, `fanOut` and every admin endpoint refuse the name (except the restore, bookmark and status endpoints, which accept `_dir:<b>` for operators, §4.3); the runtime reaches a bucket only through `dirStub(env, b)`. |
| C2 | **`b = murmur3_x86_32(utf8(routeKey), seed 0) mod N`**, pure integer JS (`Math.imul`), synchronous (usable inside mutations, which #248 needs), in `packages/server` with SMHasher reference vectors pinned in tests. Catalog `routeKey` = the full shard name. |
| C3 | **N defaults to 256, fixed per environment at its first bucketed deploy**, recorded in three places (registry `environments.dir_buckets`, R2 head `n`, each bucket's meta `dir_n`). Changing it is **refused** (CLI `DirectoryLayoutError`; bucket `DirectoryLayoutMismatch`). Re-bucketing is a future migration, not part of this note. |
| C4 | **One generic keyspace per bucket**: namespaces `shards` (this issue), `gidx` (#248), `proj` (#249), each its own table with its own route key and order key. Nothing per shard or per key ever goes into the single `global:main`. |
| C5 | **Register once.** No 24 h re-registration. A shard calls its bucket again only when (a) it never registered, (b) its bucket's `dir_epoch` (published in R2, read through the Cache API) differs from the one it recorded, or (c) it is a legacy shard on its first activity under the new runtime (one last re-registration, §9). |
| C6 | **A bucket restore carries its own rows forward** (rows written after the bookmark go to R2 before the restore and are re-imported by `restoreFinish`) **and bumps `dir_epoch`**. A restore that cannot carry (no R2, `--discard-newer`) needs `--allow-catalog-loss` and leaves the bucket `lossy` until acknowledged (§4.3). |
| C7 | **The `.e2ee()` gate is unchanged in rule and failure mode** (registered before the first commit, fail closed); the RPC goes to the shard's bucket. |
| C8 | **Readers do a k-way merge** of N buckets in code-point order (= SQLite `BINARY` over UTF-8). The output sequence and both cursor formats are identical to today's, so no cursor versioning. A page either succeeds on every bucket or fails: never a partial page. |
| C9 | **Registry:** no per-shard D1 row. Each bucket writes ≤ 1 D1 row per hour (its per-kind aggregates, only when changed). Per-shard `schema_version`, `db_size`, `last_write` live in the bucket row and change only on rare events (a schema migration, a size doubling or halving). |
| C10 | **Replication targets until #220:** a shard whose kind receives `.replicated()` tables announces itself to `global:main` once (`announceTarget`), allowlisted in the #221 guard until #220. Apps without `.replicated()` make no call. |
| C11 | **Migration:** a resumable, idempotent copy (global:main's `_ember_shard_directory`, then the env's D1 `shards` rows) run by `global:main`'s alarm; dual-read (buckets + legacy table) until an explicit retirement step; `global:main.registerShard` keeps answering older shards and forwards to the bucket before acking. |

## 1. Today (numbers this note removes)

- Re-registration every 24 h of activity: at 100M active shards, 100M / 86,400 s ≈ **1,157 RPC/s** to `global:main` (one DO, ~1k req/s).
- `_ember_shard_directory` at ~150 B/row: 100M rows ≈ **15 GB** in one DO (limit 10 GB).
- D1 upsert per active shard at most every 50 min: 100M / 3,000 s ≈ **33k writes/s** to one D1, plus one forced upsert per shard per schema-changing deploy.
- `.e2ee()` first writes, due jobs and imports of a new shard wait on one RPC to `global:main`.
- The CLI loads the whole D1 list in one query (`ember shards ls`, `restore --all`, `e2ee migrate --all`, `migrations --all`, `export --all`, the #203 guard's union).

## 2. Bucket layout

**Naming.** `_dir:<b>`, `b` without padding. The Shard learns its role from the name: `ctx.id.name` when the platform provides it, else the first `dir*` RPC (which carries the name) writes meta `role = dir`. A bucket instance creates no app engine, runs no app migration, never registers itself, never reports to D1 as a shard, and keeps the PITR machinery (`deploy:<v>`, `hourly` bookmarks, restore state machine). If `ctx.id.name` is unavailable, a bucket's very first boot runs the ordinary boot once (empty app tables, a few KB); every later boot skips it (open question Q1).

**Hash.** Murmur3 x86_32 because it is synchronous (SHA-256 through WebCrypto is async; #248 computes buckets inside the mutation transaction), fully specified on 32-bit integers (identical in V8, JSC, Hermes, Node), and its final avalanche makes `mod 256` (the low 8 bits) uniform. Unkeyed: an attacker who can create shards could aim at one bucket, but registration costs one RPC per created shard and a bucket absorbs ~1k req/s (Q2). Shard names with lone surrogates hash as U+FFFD (`TextEncoder`); `isValidShardName` gains `isWellFormed()` so two names never share an encoding.

**N.** `ember.json` `directory: { buckets }` (power of two, 16..4096) is honored only before the env's first bucketed deploy; afterwards a different value is refused. The runtime reads N from the Worker var `EMBER_DIR_BUCKETS` (written by `ember deploy` from the registry), sends it on every bucket RPC, and the bucket refuses a value other than its recorded `dir_n`. The R2 head carries `n`; a shard refuses to register when the head's `n` differs from its own.

**Catalog row** (`_ember_dir_shards`, `WITHOUT ROWID`, `PRIMARY KEY (kind, key)`): `kind, key, registered_at, schema_id, db_size, last_write, reported_at, at` (`schema_id` → `_ember_dir_schemas(id, version)`, since a schema version is a 64-char hex hash; `at` = last write of the row, for the restore carry). Secondary index `(db_size DESC, kind, key)` for the dashboard's largest-shards view.

**Sizes.** Row ≈ 8 (header) + 3 (kind) + 26 (ULID key) + 5 integers × ~5 B (four times, the size) + 1 (schema id) ≈ 62 B → ~90 B on disk at 75% page fill; the size index ≈ 60 B; **≈ 150–160 B per shard**.

| Shards | Total | Per bucket (N = 256) | Share of 10 GB |
|---|---|---|---|
| 100M | 16 GB | 62.5 MB | 0.6% |
| 1B | 160 GB | 625 MB | 6% |
| Ceiling at the 70% alert | 7 GB × 256 / 160 B | **≈ 11B shards** | — |

#248/#249 share the same 7 GB per bucket: at ~150 B per entry, N = 256 holds ≈ 12B rows across all namespaces. An env that expects more picks a larger N before its first bucketed deploy.

**Request rates per bucket** (ceiling ≈ 1k req/s per DO, so ≈ 256k req/s per env):
- registrations, 100M shards created over a year: 3.2/s total = **0.012/s per bucket**; a 10k/s sign-up burst = **39/s per bucket**;
- schema reports after a schema-changing deploy, 10M shards waking in the first hour: 2,778/s total = **10.9/s per bucket**;
- one last re-registration of legacy shards (§9), 100M active spread over 24 h: **4.5/s per bucket**;
- after a bucket restore, its ~390k shards (at 100M) re-register as they become active, each delayed by a random 0–10 min: ≤ 650/s if all were active in the same 10 minutes, 0 for idle ones.

## 3. The generic bucketed keyspace

A **namespace** declares: its table, a **route key** (bytes → bucket by C2), an **order key** (bytes, compared with `memcmp`), and the bucket RPCs that write and page it. The bucket offers, for every namespace, `page(ns, range, after, limit) → { rows, more }` in order-key order, the restore carry (every row has `at`), and the `dir_epoch`.

| Namespace | Owner | Route key | Order key | Writer |
|---|---|---|---|---|
| `shards` | #218 | shard name | `(kind, key)` | the shard itself (registration, rare reports) |
| `gidx` | #248 | `utf8(<physical table>.<index>) ‖ 0x00 ‖ encodedKey` (order-preserving key encoding of `packages/values`) | `(index, encodedKey, shard, _id)` | the source shard's replication outbox, target `_dir:<b>` |
| `proj` (target `"global"`) | #249 | source shard name (same bucket as its catalog row) | `(projection, source shard)` | the source shard's replication outbox |

- **Point reads** (`ctx.directory.lookup`, one projection row) touch one bucket. **Ordered reads** (`list`, scans of a global index, listing a projection) use the merge of §6 with the same cursor rules.
- **Writes from mutations go through the outbox** (D6): a mutation computes `b` synchronously and enqueues; delivery is the replication primitive with the bucket as target. The bucket implements the target side of the wire (per-source watermark, `prev` gap → `resync`, snapshot pages) in its directory role, not through `_ember:replicaApply` (a bucket has no app engine).
- **#248 and #249 must not:** write per-shard or per-key rows into `global:main` (or any single DO) for an unbounded set; read a whole namespace reactively as a table in `global:main` (a projection with `to: "global"` is read by an action through the merge; a reactive per-tenant view uses `to: (change) => "org:" + …` as today); hash with anything but the shared function; assume N = 256; add a DO class.

## 4. Register once

### 4.1 Protocol

Shard meta: `dir_registered` (bucket clock, ms), `dir_epoch`, `dir_n`. Bucket RPC: `dirRegister(bucket, n, shard) → { registeredAt, epoch }`:
```sql
INSERT INTO _ember_dir_shards (kind, key, registered_at, at) VALUES (?, ?, ?, ?)
ON CONFLICT (kind, key) DO UPDATE SET registered_at = MIN(registered_at, excluded.registered_at)
```
(`MIN` makes registration and the migration copy commute and keeps today's `registeredAt`.) The shard writes the three meta rows after the ack. A shard instance has at most one registration in flight (today's `registering` promise).

When the shard checks (never on the request path, except a gated first write, §5):
- **on boot**, after the name is known, in `waitUntil`: not registered → register; registered → read the head (§4.2), and if the head's epoch for its bucket ≠ `dir_epoch`, re-register after a random 0–10 min delay (an instance evicted first repeats the check at its next boot);
- **in the hourly maintenance tick**, which already runs only while the shard is active: the same head check.

The 24 h `CATALOG_REREGISTER_MS` path and the hourly `registrationDue()` retry go away; a failed registration is retried by the next boot or tick.

### 4.2 The epoch head

`dir_epoch` is the bucket's meta value; `"0"` for a bucket never restored. `restoreFinish` of a bucket writes a new epoch (`<restore nonce>`, compared by equality only) in the restored database, in the same transaction as outcome `applied`, then publishes it.

- **Object:** `_ember/dir/head.json` in the env's R2 bucket: `{ v: 1, n: 256, epochs: { "<b>": "<epoch>" }, targets: "<epoch>", legacy: "copying" | "copied" | "retired" }` (sparse: only buckets ever restored; `targets` is §8's, `legacy` is §9's). Written with a conditional PUT (`onlyIf` etag, retry on conflict) by `restoreFinish` (non-transactional step, idempotent, retried by the System journal like the other finish steps) and by `global:main` (migration state, its own restores). Created on the first bucketed deploy with `onlyIf: { etagDoesNotMatch: "*" }`, so `n` is set exactly once.
- **Read path:** isolate memo (60 s) → `caches.default.match("https://ember.internal/dir/<project>/<env>/head")` (TTL 60 s) → R2 GET, then `cache.put`. Missing object = every epoch `"0"`.
- **R2 binding:** bucketed mode binds the env's bucket as `EMBER_SYSTEM` (the files bucket, created even when the app stores no files). The orphan sweep already skips keys that are not Ember file keys; lifecycle rules must exclude `_ember/` (checked in slice 2). Without any R2 binding (the runtime embedded in a foreign Worker), the shard asks its own bucket `dirEpoch()` through the same Cache API entry: 1 RPC per colo per bucket per 60 s, which still does not grow with shards but is not 0 per shard (documented; the acceptance tests use R2).

**Cost.** Steady state per shard boot or hourly tick: 1 Cache API lookup (or an isolate memo hit), 0 DO RPCs, 0 R2 operations. R2: ≤ 1 GET per (colo hosting the shard's DOs, 60 s) = ≤ 1,440 Class B GETs per colo per day, independent of the shard count (50 colos ≈ 72k GETs/day ≈ $0.03/day). If the Cache API turns out to be a no-op inside DOs (Q3), the isolate memo alone bounds it at 1 GET per isolate per 60 s.

### 4.3 What a bucket restore loses and how it comes back

1. **Carry (normal path).** `restorePrepare` of a bucket (a) refuses new bucket writes with `Unavailable` (registrants retry: the `.e2ee()` gate fails closed, background registrations retry at the next boot or tick), (b) writes every row of every namespace with `at ≥ T − 5 min` (T = the bookmark's `at`; unknown → every row) to `_ember/dir/carry/<b>/<nonce>.ndjson.gz` and verifies the PUT. `restoreFinish` step 1 reads it and re-imports it (`INSERT … ON CONFLICT` keeping the newer `at`) in the transaction that writes `applied`. The catalog therefore loses nothing; `gidx`/`proj` lose only deletes made after T (stale claimants: #248 callers re-check in the shard; #249 rows are rewritten on the source's next change).
2. **Epoch (backstop, every restore).** The new epoch reaches active shards within 60 s (cache) + their next boot or tick (≤ 1 h) + 0–10 min of jitter; each re-registers once (idempotent). Sources of `gidx`/`proj` whose replication targets include `_dir:<b>` schedule a resync to it on the same signal.
3. **Lossy restore** (no R2 binding, `--discard-newer` from an older runtime, or `--no-carry`): refused without `--allow-catalog-loss`. With it, the bucket records meta `lossy = <T>` and every page it serves is marked lossy, so the #203 guard is not `complete` (§6.3) until `ember shards ack-loss --bucket <b>` clears it. Bound: shards registered after T and idle since are missing until their next activity; for `.e2ee()` this is an availability cost, not a hole, because a shard the guard did not ask never records the deploy's arm token and keeps its refusal.

Buckets are restored with `ember restore --directory <b|all> --to <target>` (admin `POST /api/_ember/restore` accepts `_dir:<b>` names; `restore --all` stays the app catalog).

## 5. The `.e2ee()` gate, due jobs and imports

Unchanged rule: a named shard of a schema with `.e2ee()` tables commits nothing (mutation, scheduled mutation, import batch) before it is registered. `gatedOnCatalog()` reads `dir_registered` (or legacy `catalog_registered`, §9). `openCatalogGate`, `catalogReadyForJobs`, `deferMutationJobs` and `importGate` call `dirRegister` on the shard's own bucket instead of `global:main.registerShard`. Failure behavior unchanged: the waiting mutations resolve `Unavailable` (nothing written), due jobs wait `CATALOG_JOB_RETRY_MS`, imports answer `Unavailable`. First `.e2ee()` mutation of a new shard: **1 R2-or-cache head read + 1 bucket RPC**, 0 singleton RPCs. A bucket that is down blocks first writes of new `.e2ee()` shards of that bucket only (1/N of them).

## 6. Readers

### 6.1 The merge

```
page(ranges, after, L):                       // ranges: one kind, or every kind (admin)
  m = ceil(2·L / N) + 2                       // L = 1000, N = 256 → m = 10; L = 100 → m = 3
  in parallel, for every bucket b: buf[b], more[b] = dirPage(b, n, ranges, after, m)
  heap of buckets ordered by their first buffered row
  out = []
  while |out| < L and heap not empty:
    b = pop; r = buf[b].shift()
    if r ≠ last(out): out.push(r)             // equal keys only during dual-read (§9): keep MIN(registeredAt)
    if buf[b] empty and more[b]: buf[b], more[b] = dirPage(b, n, ranges, lastFetched(b), m)   // 1 RPC
    if buf[b] not empty: push b
  next = (|out| = L and heap not empty) ? cursorOf(out[L−1]) : null
```
- **Order:** `(kind, key)` compared by Unicode code point, which is what SQLite's `BINARY` collation gives over UTF-8 (`<` on JS strings compares UTF-16 units and differs for astral characters; the comparator is pinned by a test with astral and U+E000–U+FFFF keys). Kinds are ASCII, so their JS sort and SQLite order agree.
- **Same rows, same order, same `next` rule** as `listDirectory` today (`key > cursor ORDER BY key`, `next` iff a row follows): the cursor stays the last key for `ctx.shards.list`, and `<kind index>.<key>` for `GET /api/_ember/shards`, whose bucket query takes the multi-kind range `(kind, key) > (?, ?) AND kind IN (…)` so one merge serves a page that spans kinds. Old cursors are new cursors: no versioning.
- **All or nothing:** any bucket RPC that fails fails the page (`ctx.shards.list` throws `Unavailable`; the admin endpoint answers 503 `directory_unavailable`). Every RPC must also return the caller's `n` (else `DirectoryLayoutMismatch`).
- **Cost per page:** N initial RPCs + R refills (a bucket refills when it supplies ≥ m rows of the page; with Poisson(L/N) per bucket, R = N·P(X ≥ m) ≈ 1.6 for L = 1000 and ≈ 1.9 for L = 100) and ≈ N·m rows read (2,560 for L = 1000; 768 for L = 100), plus 1 legacy RPC during dual-read. A full pass over 100M shards = 100k pages × ~258 RPCs ≈ 26M bucket RPCs (≈ $4 of DO requests), against 100k RPCs today; this is the price of removing the singleton, paid only by scans. `fanOut` over S shards = S calls + ⌈S/1000⌉·(N + R) (Q4: subrequest budget per action).

### 6.2 `ctx.shards.list/fanOut` and admin

`ctx.shards.list(kind)` and `fanOut` keep their signatures, validation, `limit` bounds and order; `list("global")` still answers `global:main` without an RPC. `GET /api/_ember/shards` keeps its query, response and cursor; level 20 adds `fields=report` (per row `schemaVersion, dbSize, lastWrite, reportedAt`), `order=size&q=` (each bucket returns its top `limit` by the size index, filtered by `instr(kind || ':' || key, q)`; merged by size), `GET /api/_ember/shards/stats` (live per-kind aggregates, N RPCs) and `GET /api/_ember/shards/migration` (§9).

### 6.3 The #203 guard

`directoryShards` keeps paging `GET /api/_ember/shards`; the runtime makes each page complete or failed. The `complete` rule becomes: **directory read to the end, no page marked lossy (§4.3), no `--shard` filter, nothing `unchecked`, not `tooOld`**. The registry list stays an optional union while legacy D1 rows exist (§9) and is no longer required for `complete` (with `registry: false` the directory alone is authoritative, which keeps the r4734185124 fix: no directory read, not complete). Unreadable bucket → unreadable directory → with `--allow-e2ee-*`, `E2eeCoverageError` (fail closed); without, the existing warning. The #203 coverage tests run unchanged against the bucketed runtime.

## 7. Registry and D1

- **Rare per-shard reports.** `dirReport(bucket, n, shard, { schemaVersion, dbSize, lastWrite })` replaces `reportShard`: once after each schema migration of the shard (where `reportCatalog(true)` runs today), and from the hourly tick only when `databaseSize ≥ 2 × reported` or `≤ reported / 2` (floor 1 MiB). Fire-and-forget with meta `dir_report_due` retried by the next boot or tick. Growth from 1 MiB to 10 GB = log2(10,240) ≈ **14 reports**; shrink reports need real deletions of half the data each.
- **Hourly aggregates.** Each bucket's alarm computes `{ <kind>: { shards, bytes, bySchema: { <version>: n }, newest } }` and upserts one row `shard_buckets(project, env, bucket, stats, at)` **only when `stats` changed** (DDL created by the CLI registry and self-healed by the runtime, like `SHARDS_TABLE_DDL`). **D1 writes ≤ N per hour** (≤ N + kinds), 0 for an idle env. No per-shard D1 write in bucketed mode.
- **Readers.**
  - `ember shards ls`: same columns and total, streamed from `GET /api/_ember/shards?fields=report` (now needs the admin token, like `shards inspect`), kinds walked in `kind + ":"` order with one `kind=` query each, so the output order equals today's `ORDER BY shard`. SIZE and REPORTED are the last report (≤ 2× off); LAST WRITE is `max(reported last_write, latest sampled mutation in Analytics Engine for the page's shards)` when `EMBER_METRICS` is configured.
  - Whole-catalog loads (`restore --all`, `e2ee migrate --all`, `migrations --all`, `export --all`, the guard, `preflight`): stream the admin endpoint instead of `SELECT shard FROM shards`.
  - Counts by kind (deploy notes for Vectorize namespaces and `.replicated()` cost): `SUM` over `shard_buckets` (≤ 1 h stale, advisory as today).
  - `ember deploy --wait`: the sampled status polling is unchanged; it also prints, per kind, "n of m registered shards on the new schema" from `GET /api/_ember/shards/stats` (one N-RPC read per poll interval). Shards that never wake never migrate and are counted as such, as today.
  - Dashboard (feature-detected through `capabilities` level 20; older runtimes keep the D1 queries): env list and Cost screen from `shard_buckets`; Shards screen (top 500 by size, search) from `order=size&q=` (search debounced, ≥ 300 ms); "sign out everywhere" targets from Analytics Engine's hot shards (last 24 h), falling back to `order=lastWrite` (a bucket scan) without metrics.
- **What is O(1) per shard lifetime:** 1 registration; 1 announcement to `global:main` if its kind receives `.replicated()` tables (§8); 1 last re-registration if it predates the migration. **Per schema migration:** 1 report (when the shard wakes under the new schema). **Per size doubling or halving:** 1 report. **Per restore observed while active:** 1 re-registration (its bucket's) or 1 re-announcement (`global:main`'s). **Periodic per shard: nothing** (the head check is a cache lookup). Periodic per bucket: ≤ 1 D1 row per hour and hourly bookmarks while active.

## 8. Replication targets until #220

Today `registerShard` in `global:main` also creates the `_ember_bcast_targets` row (`snapshot = 1`), and `syncBroadcastTargets` walks `_ember_shard_directory` when the replicated set changes. After the move:
- A shard whose kind receives `.replicated()` tables (`kindReceivesReplicated` on the deployed manifest) calls `global:main.announceTarget(shard, { resync? })` (today's `registerShard` minus the directory insert) when meta `bcast_version` ≠ `replicatedVersion(manifest)`, when the head's `targets` epoch differs from its meta `bcast_epoch`, or with `resync` after its own restore (today's `registerInCatalog(true)`). Background only; it never gates a write.
- `syncBroadcastTargets` and `resyncAllTargets` walk `_ember_bcast_targets` instead of the directory. A kind that starts receiving tables gets its shards as they announce (non-blocking initial load, `replicaStatus` `pending`, as today for new shards). A restore of `global:main` bumps the head's `targets` epoch, and active receiving shards re-announce.
- Kinds that receive nothing make no call, so apps without `.replicated()` pay nothing. The #221 allowlist gains "replication target announcement (until #220)" and loses "first registration (until #218)". #220 deletes this section.

## 9. Migration without downtime

**Phases** (the env's mode lives in the Worker var `EMBER_DIRECTORY = global | buckets` and the registry's `environments.dir_layout`; the head's `legacy` field tracks the copy).

1. **`global` (default until the flip slice):** today's behavior; bucket code is present and dormant.
2. **`buckets`, `legacy = copying`:** new-code shards register in buckets. `global:main.registerShard` (still called by shards pinned to the old version during a gradual deploy) inserts its legacy row, **awaits `dirRegister` on the shard's bucket**, then acks; so an old shard that believes itself registered is in a bucket. `global:main`'s alarm runs the copy: `_ember_shard_directory` by `rowid` in batches of 500, rows grouped by bucket, one `dirImport` RPC per bucket touched (same `MIN(registered_at)` upsert), cursor advanced in meta only after every RPC of the batch succeeded; then the env's D1 `shards` rows by `shard` (keyset, 500 per page), adding the report fields where the bucket row has none. Idempotent and resumable at any point.
3. **`legacy = copied`:** the copy reached the end. Readers still merge the legacy table as an extra source (dedup on equal keys) because an old-version `global:main` (a gradual split can move it back) may still add rows the forward path did not cover; each new-code boot of `global:main` copies rows past its `rowid` cursor.
4. **`legacy = retired`:** `ember deploy` calls `POST /api/_ember/shards/migration/finish` only when every active Worker version runs a runtime ≥ the flip release. `global:main` copies the tail, sets `retired`, stops reading and writing `_ember_shard_directory` (dropped one release later) and deletes the env's D1 `shards` rows (one-time). Readers stop the extra RPC.

**Legacy shards.** A shard with `catalog_registered` and no `dir_registered` is not gated, and on its first activity under the new runtime re-registers once in its bucket after a random 0–24 h delay. This replays today's daily re-registration one last time, which recovers a shard whose `global:main` row was lost by an earlier `global:main` restore and that the D1 copy did not cover.

**Older runtimes.** A pinned old-version shard keeps calling `global:main.registerShard` (forwarded, phase 2–3) and upserting D1 (copied by phase 2, ignored after retirement). Old runtimes never address a bucket. No runtime-table schema bump is needed: app shards gain only meta keys, and bucket tables exist only in buckets. Older CLIs: the admin endpoint keeps its contract, so an old guard reads the complete directory; an old `ember shards ls` reads D1 and shows only legacy rows (documented).

**Rollback to a runtime older than the flip** after the env is `buckets`: `ember deploy` refuses without `--allow-directory-rollback`. With it: the old `global:main` sees only legacy rows, so `ctx.shards` misses shards created since the flip, old `.e2ee()` guards may call themselves complete while missing them (those shards never record the arm token and keep refusing: fail closed), and shards register in `global:main` again. Rolling forward resumes the copy from its `rowid` cursor; a rollback after retirement starts from an empty legacy table, so the next roll-forward resets `legacy` to `copying`.

## 10. Failure analysis

| Event | Outcome |
|---|---|
| Shard crashes before `dirRegister` | No meta; next boot registers. Gated writes never committed. |
| `dirRegister` committed, shard crashes before its meta write | Next boot registers again; the upsert is a no-op (`MIN`). |
| Bucket crashes inside the transaction | Rolled back; the shard sees an error and retries (gate: `Unavailable`). |
| Bucket unavailable | Its new `.e2ee()` shards refuse first writes (1/N of new shards); every reader page fails; the guard is not complete. Other buckets unaffected. |
| Two registrations of one shard | One DO instance, one promise in flight; across instances the upsert serializes in the bucket. |
| Registration races the copy | Both are the same commutative upsert; final row = `MIN(registered_at)`. |
| Copy crashes mid-batch | Cursor not advanced; the batch is re-sent; idempotent. |
| Old-version `global:main` accepts a registration after `copied` | The row is read through the legacy source until retirement and copied at the next new-code boot. |
| Epoch bump: crash after `applied`, before the R2 PUT | Outcome stays `applied`; the System journal re-runs finish step 2 (idempotent, conditional PUT). Until published, rows are already back through the carry. |
| Restore of a bucket | §4.3: carry (no loss) + epoch; lossy only with `--allow-catalog-loss`, then `lossy` until acked. |
| Restore of `global:main` | Copy cursor rolls back and re-copies (idempotent). Targets lost after T come back through the `targets` epoch (active shards); idle targets re-announce when active and get a snapshot then. After retirement it holds no catalog. |
| Restore of an app shard | Meta rolls back: re-registers if the bookmark predates its registration (no-op upsert); a replica target re-announces with `resync` (today's rule). |
| Head missing or unreadable | Treated as all epochs `"0"` (no re-registration storm); a registration with no readable head proceeds (the bucket's `dir_n` check still guards N). |
| Two buckets restored at once | Conditional PUTs on the head retry on etag conflict; both epochs land. |

## 11. Invariants

- **I1 (coverage):** a shard that committed a write under a `.e2ee()` schema is in exactly one bucket, or in the legacy table while `legacy ≠ retired`.
- **I2 (reads):** a page either fails or equals the sorted, deduplicated union of every source for its range; `next` is non-null iff a row follows.
- **I3 (routing):** every writer and reader of an env uses the same N and the same hash; a mismatch is an error, never a silent misroute.
- **I4 (no singleton):** after retirement, a shard's boot, first write, due jobs and steady state make 0 RPCs to `global:main`, `System` or `Auth`, except `announceTarget` for kinds receiving `.replicated()` tables (until #220).
- **I5 (cost):** nothing in the catalog or registry is periodic per shard; per-bucket periodic work is ≤ 1 D1 row and 1 bookmark per hour.

## 12. Test plan

| #218 acceptance criterion | Test |
|---|---|
| 10k shards booted → 0 RPCs to `global:main`, spread across every bucket | `packages/runtime/test/directory.test.ts` (workerd): boot 10k named shards (non-`.e2ee()` and `.e2ee()`), #221 counters `global = 0`; `dirStub`'s `dir` counter per bucket: all 256 non-empty and max ≤ 1.6 × mean (10k / 256 = 39 per bucket; the expected max of 256 Poisson(39) draws is ≈ 57; the spread of a fixed name set is deterministic, so the test cannot flake). |
| A registered shard booted daily for 30 simulated days → 0 directory RPCs; 1 after an epoch bump | Same file, injected clock, R2 head + Cache API: 30 boots → `dir = 0`; publish a new epoch for its bucket → exactly 1 `dirRegister` over the next boots and ticks. |
| First `.e2ee()` mutation of a new shard = 1 bucket RPC | `examples/e2ee` workerd: `dir = 1`, `global = 0`; with the bucket failing, the mutation resolves `Unavailable` and nothing is committed (today's tests, retargeted). |
| D1 writes per hour ≤ N + kinds, independent of shard count | Fake D1 counting statements: 10k shards active for 3 simulated hours (with sizes doubling on some) → ≤ 256 `shard_buckets` writes per hour, 0 `shards` writes. |
| `ctx.shards.list` over 5k shards = the same sequence as today | Register 5k names (ASCII, astral, U+E000–U+FFFF, kind-prefix pairs like `org`/`org2`) in both a legacy `global:main` and the buckets; every `limit` in {1, 7, 100, 1000} and every cursor taken from the legacy run → identical `shards` and `next`; same for `GET /api/_ember/shards` across kinds. |
| #203 coverage tests pass | `packages/cli` guard tests and the e2ee workerd coverage tests unchanged, plus: one bucket failing → not `complete`; a lossy bucket → not `complete` until `ack-loss`; `registry: false` + full directory → `complete`. |

Plus: merge property test (random bucket contents, `m`, failures) against a sorted array; hash vectors; N mismatch refusals at the three layers; bucket restore with carry (no row lost) and lossy (flag, guard incomplete); copy crash/resume; dashboard and CLI against level 19 and level 20 runtimes.

**Exhaustive small-scope model** (`packages/runtime/test/directory-model.test.ts`, Node, pure state machine, like e2ee's `review2` property test). Actors: 2 shards (one per bucket, one `.e2ee()`), 2 buckets, `global:main` with old or new code (the version can flip between steps), the copy job, one reader. Steps: registration send / land / meta write; gated write commit; copy batch (per bucket RPC, cursor write); `global:main` forward; R2 head publish; bucket restore (carry on or off) with its prepare / restart / finish substeps; `global:main` restore; crash of any actor between any two steps; a reader page; retirement. DFS over every interleaving up to depth 14, states memoized by a canonical hash. Checked after every step: I1, I2, I3, plus "retirement is only reachable after the copy cursor passed every legacy row and no old-code `global:main` remains".

## 13. PR slicing

Each slice < ~1,500 non-test lines; `main` releasable after each; behavior opt-in (`EMBER_DIRECTORY=buckets`) until slice 6.

1. **Keyspace core:** hash + `bucketOf` in `packages/server` (vectors); bucket role on `Shard` (`dirRegister`, `dirPage`, `dirImport`, `dirEpoch`, `n` checks, tables); `dirStub` choke point and a `dir` counter next to #221's. No caller.
2. **Registration:** head (R2 + Cache API, `EMBER_SYSTEM` binding in deploy and `ember dev`); register once and epoch checks; `.e2ee()`/jobs/import gates on the bucket; `announceTarget` (§8); `global:main` forward; copy job; `GET /api/_ember/shards/migration`. Behind the var.
3. **Readers:** merge; `ctx.shards`; admin `GET /api/_ember/shards` (+ legacy source); guard `complete` rule; CLI whole-catalog loads stream the admin endpoint.
4. **Registry:** `dirReport`, hourly `shard_buckets`, no per-shard D1 in bucketed mode; `ember shards ls`, deploy notes, `--wait` progress; admin level 20 (`fields=report`, `order=size`, `stats`). Dashboard screens in **4b** if 4 exceeds the budget.
5. **Restore:** carry, epoch bump, `--directory`, `--allow-catalog-loss`, `lossy` + `ember shards ack-loss`; CLI `--allow-directory-rollback` refusal.
6. **Flip:** `ember deploy` sets `EMBER_DIRECTORY=buckets` (new envs at creation, existing envs on their next deploy), records `dir_layout`/`dir_buckets`; #221 allowlist update; PLAN §5 and contracts.md rewritten to the new behavior.
7. **Retirement** (a later release): `migration/finish`, dual-read removed, `_ember_shard_directory` dropped.

**Compatibility.** Existing data: copied, never rewritten in place; `registeredAt` preserved. Clients (web, RN, offline adapters): unaffected, the catalog never reaches a client and no wire format changes. Older CLIs and dashboards: keep working against the admin contract (§9); they show legacy D1 data on their D1-only screens. Apps: no code change; `ctx.shards` keeps shape, order and cursor.

## 14. Open questions

- **Q1** Is `ctx.id.name` populated inside a DO for `idFromName` ids on the deployed compatibility date? If not, accept one ordinary boot per bucket (empty app tables), or route the first contact through a `dir*` RPC before any boot work (constructor-level check of `role` meta)?
- **Q2** Keyed hash (SipHash with a per-env secret recorded like N) against adversarial shard names? It costs one more secret that must never change; this note says no.
- **Q3** Cache API inside Durable Objects and on workers.dev: does `caches.default` persist there? If not, the isolate memo bounds R2 at 1 GET per isolate per 60 s; the slice-2 test measures it in workerd and the remote check belongs to PLAN §18.
- **Q4** Subrequest budget: a `ctx.shards.list` page costs ~N + R subrequests and `fanOut` over 5k shards ≈ 5,000 + 5·258. Should N be capped lower (e.g., 64) for envs that declare no `.e2ee()`, #248 or #249, at the price of a smaller ceiling (64 × 43.7M ≈ 2.8B shards)?
- **Q5** #249 reads: is "an action reads a `to: "global"` projection through the merge" acceptable for the operator console, or does #249 need a reactive bucket subscription? This note only fixes the write layout.
- **Q6** Should `ember restore --all` include buckets with an explicit flag (a runtime rollback that must restore everything), or stay separate as specified?
