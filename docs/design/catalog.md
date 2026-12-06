# Shard catalog: a bucketed directory (#218)

> **Status:** design, not implemented. Part of epic #250 (Hyperscale 0). Supersedes, once its slices land, the "Targets = catalog" paragraph of contracts.md "Replicated tables", the "Shard catalog" bullet of contracts.md "Telemetry, registry, and dashboard", and the catalog parts of "`ctx.shards`", "Deploy: … `ember shards`", "Dashboard", "PITR / `ember restore`", "Embedding the runtime in an existing Worker" and "E2EE: migrations" (#203). Until then contracts.md describes the code. Review round 1 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions).
>
> **Goal:** the catalog and registry cost O(1) per shard lifetime, nothing periodic per shard, no singleton on the path of a shard's first write, and 100M (and 1B) shards fit. No DX change: `ctx.shards.list/fanOut` keep shape, order and cursor; `ember shards ls` keeps its columns. **Exception until #220:** a shard whose kind receives `.replicated()` tables (including every app using `@freecorps/ember-flags`) still announces itself once to `global:main` (§8). The #218 acceptance criterion "0 RPCs to `global:main`" is measured on a schema without `.replicated()` tables.

## 0. Decisions

| # | Decision |
|---|---|
| C1 | **Buckets are `Shard` instances** named `_dir:<b>` (`b` = 0..N−1, decimal, unpadded). D4 is unchanged (no new DO class). `_dir` cannot be an app kind (`isValidShardName` requires a kind starting with a letter), so the Worker, `ctx.onShard`, `fanOut` and **every** admin endpoint refuse the name, PITR endpoints included. The runtime reaches a bucket only through `dirStub(env, b)`, which always uses `idFromName` and never a location hint. The Shard takes its role from `ctx.id.name` in its constructor (populated for `idFromName` ids, §14), so a bucket never creates an app engine. |
| C2 | **`b = murmur3_x86_32(utf8(routeKey), seed 0) mod N`**: pure integer JS (`Math.imul`), synchronous (usable inside mutations, which #248 needs), in `packages/server`, with SMHasher reference vectors pinned in tests. Catalog `routeKey` = the full shard name. |
| C3 | **One layout record per environment, sticky:** `{ layout: "buckets", n, incarnation }`. Its authority is `global:main`'s meta. It is mirrored into the registry and into the Worker **secret** `EMBER_DIR_LAYOUT`, and each bucket stores `n` and `incarnation`. Once `buckets`, an environment never returns to `global`. N defaults to 256 and is fixed at the flip; a different N is refused at every layer (§4.1). |
| C4 | **One generic keyspace per bucket:** namespaces `shards` (this issue), `gidx` (#248) and `proj` (#249), each its own table with its own route key and order key (§3). |
| C5 | **Register once.** No 24 h re-registration in `buckets` mode. A shard calls its bucket again only when it never registered, or when the environment's **directory generation** for its bucket is higher than the one it recorded (§4.3). |
| C6 | **Buckets are never restored.** They hold a derived index, not app data: they take no bookmarks, refuse the PITR RPCs, and are outside `ember restore --all`. Recovery is a CLI-owned generation bump (`ember shards reregister`) plus a durable **lossy** mark, which keeps the #203 guard from calling itself complete until `ember shards ack-loss` (§4.3, §4.4). |
| C7 | **The `.e2ee()` gate is unchanged in rule and failure mode** (registered before the first commit, fail closed). Only the RPC target changes: the shard's bucket. |
| C8 | **Readers merge only occupied buckets.** `global:main` keeps the set of occupied `(kind, bucket)` pairs; one RPC per page returns it, and the page is a k-way merge of those buckets in code-point order (= SQLite `BINARY` over UTF-8). Output and both cursor formats are identical to today's, so cursors need no versioning. A page succeeds on every source or fails: never a partial page. |
| C9 | **Registry:** no per-shard D1 row in `buckets` mode; existing rows are frozen, never deleted. Each bucket keeps incremental per-kind counters and writes ≤ 1 D1 row per hour, only when they changed. |
| C10 | **Replication targets until #220:** `global:main.announceTarget`, once per receiving shard. A deploy that changes the replicated set seeds targets by walking occupied buckets (§8). |
| C11 | **Migration:** a resumable, idempotent copy run by `global:main`'s alarm; dual-read until an explicit retirement; `global:main.registerShard` forwards to the bucket, or refuses, but never acks without forwarding (§9). The flip is a 100% deployment, never gradual. `global` mode stays supported indefinitely (embedded runtimes without the CLI). |

## 1. Today (numbers this note removes)

- Re-registration every 24 h of activity: at 100M active shards, 100M / 86,400 s ≈ **1,157 RPC/s** to `global:main` (one DO, ~1k req/s).
- `_ember_shard_directory` at ~150 B/row: 100M rows ≈ **15 GB** in one DO (limit 10 GB).
- D1 upsert per active shard at most every 50 min: 100M / 3,000 s ≈ **33k writes/s** to one D1, plus one forced upsert per shard per schema-changing deploy.
- `.e2ee()` first writes, due jobs and imports of a new shard wait on one RPC to `global:main`.
- `ctx.shards.list` (including `list("global")`) is one RPC to `global:main` per page (`actions.ts:374` → `shard.ts:1795`).
- The CLI loads the whole D1 list in one query (`ember shards ls`, `restore --all`, `e2ee migrate --all`, `migrations --all`, `export --all`, the #203 guard's union).

## 2. Bucket layout

**Hash.** Murmur3 x86_32 because it is synchronous (SHA-256 through WebCrypto is async; #248 computes buckets inside the mutation transaction), fully specified on 32-bit integers (identical in V8, JSC, Hermes and Node), and its final avalanche makes the low bits uniform. It is unkeyed: an attacker who can create shards can aim at one bucket, but every created shard costs them one registration, and a bucket absorbs ~1k req/s (Q1). `isValidShardName` gains `isWellFormed()`, so no two names share a UTF-8 encoding. Existing shards whose names contain lone surrogates are quarantined by the copy (§9) and named in the release note.

**N.** `ember.json` `directory: { buckets }` (a power of two, 16..4096, default 256) is honored only before the environment's flip; afterwards a different value is refused with `DirectoryLayoutError`. Free-plan accounts should pick N ≤ 32 if DO RPCs count as subrequests (§6.1, §14).

**Catalog row** (`_ember_dir_shards`, `WITHOUT ROWID`, `PRIMARY KEY (kind, key)`): `kind, key, registered_at, schema_id, db_size, last_write, reported_at`. `schema_id` → `_ember_dir_schemas(id, version)`, since a schema version is a 64-char hex hash. A secondary index `(db_size DESC, kind, key)` serves the dashboard's largest-shards view. **Counters** (`_ember_dir_stats(kind, schema_id, shards, bytes, newest)`) are updated in the same transaction as every registration and report. **Kinds held** (`_ember_dir_kinds(kind)`) back occupancy (§4.5).

**Sizes.** Row ≈ 8 (header) + 3 (kind) + 26 (ULID key) + 4 integers × ~5 B + 1 (schema id) ≈ 58 B → ~78 B on disk at 75% page fill, plus ≈ 60 B for the size index: **≈ 140 B per shard**.

| Shards | Total | Per bucket (N = 256) | Share of 10 GB |
|---|---|---|---|
| 100M | 14 GB | 55 MB | 0.5% |
| 1B | 140 GB | 550 MB | 5.5% |
| Ceiling at the 70% alert | 7 GB × 256 / 140 B | **≈ 12.8B shards** | — |

The `gidx` and `proj` namespaces share each bucket's 7 GB, including their per-source watermarks and outbox cursors (§3). An environment that expects more picks a larger N before its flip.

**Request rates per bucket** (ceiling ≈ 1k req/s per DO, so ≈ 256k req/s per environment):
- registrations, 100M shards created over a year: 3.2/s total = **0.012/s per bucket**; a 10k/s sign-up burst = **39/s per bucket**;
- schema reports after a schema-changing deploy, 10M shards waking in the first hour: 2,778/s total = **10.9/s per bucket**;
- the last re-registration of legacy shards (§9), 100M active shards spread over 24 h: **4.5/s per bucket**;
- re-registration after a generation bump: spread over a window W that the CLI sizes from the bucket's shard count, at ≤ 100/s per bucket (§4.3).

## 3. The generic bucketed keyspace

A **namespace** declares a table, a **route key** (bytes → bucket by C2), an **order key** (bytes, compared with `memcmp`), an **occupancy group** (§4.5), and the bucket RPCs that write and page it. For every namespace, the bucket offers `page(ns, range, after, limit) → { rows, more }` in order-key order.

| Namespace | Owner | Route key | Order key | Occupancy group | Writer |
|---|---|---|---|---|---|
| `shards` | #218 | shard name | `(kind, key)` | kind | the shard (registration, rare reports) |
| `gidx` | #248 | `fmt ‖ indexId ‖ 0x00 ‖ encodedKey`: `fmt` is a frozen format byte for the key encoding of `packages/values`; `indexId` is a stable index id, not the physical table or index name | `(indexId, encodedKey, shard, _id)` | `indexId` | the source shard's replication outbox |
| `proj` (opt-in, unbounded) | #249 | source shard name (same bucket as its catalog row) | `(projection, source shard)` | projection | the source shard's replication outbox |

- **Point reads** (`ctx.directory.lookup` with a full key, or one projection row) touch one bucket. Partial-prefix lookups and ordered reads use the merge (§6) over the group's occupied buckets.
- **Writes from mutations go through the outbox** (D6). The mutation computes `b` synchronously and enqueues; delivery uses the replication primitive with the bucket as target. The bucket implements the target side of the wire (per-source watermark, `prev` gap → `resync`, snapshot pages) in its directory role, not through `_ember:replicaApply`, since a bucket has no app engine.
- **Rule for #248 and #249:** do not write per-shard or per-key rows for an **unbounded** set into `global:main` or any other single DO; hash only with the shared function; never assume N = 256; add no DO class. A projection with a bounded, enforced `maxRows` targeting `global:main` stays reactive there, as #249 specifies. The bucketed `proj` namespace is the opt-in path for unbounded cardinality, read by actions through the merge. That choice belongs to #249; this note only reserves the layout.

## 4. Layout, generation and occupancy

### 4.1 Where each fact lives

| Fact | Authority | Mirrors | Never |
|---|---|---|---|
| `{ layout, n, incarnation }` | `global:main` meta (sticky) | registry `environments.dir_layout`, `dir_buckets`, `dir_incarnation`; secret `EMBER_DIR_LAYOUT` = `buckets:<n>:<incarnation>`; each bucket's meta | goes back to `global`; changes `n` |
| directory generation | registry `environments.dir_gen` (+ per-bucket map) | secret `EMBER_DIR_GEN`; `global:main` meta | decreases |
| lossy mark | registry `environments.dir_lossy` = `{ since, acked }` | `global:main` meta | lives in a bucket |
| occupancy | `global:main` table `_ember_dir_occupancy(ns, grp, bucket)` | each bucket's `_ember_dir_kinds` (a cache) | shrinks |

- **Secrets, not vars.** Uploads keep secrets (`keep_bindings: ["secret_text", "secret_key"]`, `plan.ts`), so an older CLI or a dashboard deploy cannot erase them. Every `ember deploy` re-sends both secrets from the registry, after reconciling the registry with the runtime: it adopts `global:main`'s layout and takes the maximum of each generation and lossy field. Names `EMBER_DIR*` are reserved: `ember.json` `vars` and `ember env set` refuse them. A plain var with a secret's name would delete the secret (§14).
- **Incarnation.** The CLI mints it at the flip (random, base32). A deploy that creates the Worker (none exists yet) and `ember destroy` reset the environment's `dir_*` columns, so a recreated environment or preview never inherits a stale layout. The registry row itself is kept (history).
- **Buckets learn `n` and `incarnation` from `global:main`, never from a caller.** A bucket's first write of a group calls `global:main.dirOccupy` (§4.5), which returns the authoritative record. The bucket refuses a caller whose record differs (`DirectoryLayoutMismatch`).
- **Protocol version.** Every bucket RPC carries `p`. A bucket on older code answers `DirectoryProtocolTooOld`, and the caller fails the page or the registration, never silently. Bucket table changes are additive only.

### 4.2 Routing with and without the secret

- **Secret present** (the normal path after the flip): the shard routes with the secret and calls `dirRegister` on its bucket. That is 0 singleton RPCs per boot and 1 bucket RPC per registration.
- **Secret absent** (an older CLI never sent it, a version rollback, an embedded runtime): the shard calls `global:main.registerShard`. In `global` mode this is today's call. In `buckets` mode `global:main` awaits `dirRegister` on the shard's bucket and only then acks, returning the layout and current generation. If it cannot forward, it refuses. That is one singleton RPC per registration, never per boot: a registered shard makes no call at boot. The singleton guard test shows this path only in its absent-secret case.
- **Readers never depend on the secret.** Every page starts with the `global:main` occupancy RPC (§6.1), which also returns the layout. A reader in `buckets` mode can therefore never read only the legacy table.

### 4.3 Directory generation (`ember shards reregister`)

`ember shards reregister [--bucket <b>…] --yes` recovers a directory that lost rows (a bug, a storage incident, an operator mistake). It:
1. allocates `g = dir_gen + 1` in the registry, and records it either as the environment-wide value or per bucket;
2. sets the lossy mark `since = g` in the registry, then in `global:main` (`POST /api/_ember/shards/lossy`);
3. updates the secret `EMBER_DIR_GEN` through the secrets API, which creates and deploys a new version at 100% (§14). The command refuses while a gradual split is active.

`EMBER_DIR_GEN` is `{"all":[g,W],"b":{"<b>":[g,W]}}`, where W is the spread window in seconds. The CLI keeps it ≤ 1 KiB by coalescing per-bucket entries into `all`. It sizes W = max(600, shards_b / 100) from the bucket counters (§7), so re-registrations stay ≤ 100/s per bucket. That is ≈ 65 min for a bucket at 100M shards and ≈ 11 h at 1B, counting only the shards that are active. Absent = generation 0.

Shard side: `need(b) = max(all.g, b[b].g)`. At boot and in the hourly tick, if `need(b) > dir_gen` (meta) and no `dir_rereg_at` is set, the shard writes `dir_rereg_at = now + hash(name) mod W` (absolute, in meta) and arms its alarm for it. When that time comes (at boot, tick or alarm), it re-registers once and records `dir_gen = need(b)`. Every registration records the generation it saw: the secret's, or the one `global:main` returned. A lower value in the secret (a version rollback) is ignored. `gidx`/`proj` sources resync their rows into `_dir:<b>` on the same signal and the same window; the owning issues size W for their volume.

Cost: 0 per shard in steady state (an env read). After a bump, 1 registration per shard that becomes active.

### 4.4 The lossy mark

The directory is **lossy** while `since > acked`. Merges keep the maximum of each field, so a mark is never lost and never resurrected. While lossy:
- `GET /api/_ember/shards` answers 503 `directory_lossy` unless the caller sends `lossy=ok`, and then marks each page `lossy: true`. An older CLI treats 503 as an unread directory, which fails closed. The new CLI passes `lossy=ok` and does not count the result as `complete` (§6.3).
- `ctx.shards` keeps answering (it is a best-effort listing, as today).

`ember shards ack-loss` sets `acked = since` in `global:main`, then in the registry. The operator runs it when the active shards have had time to re-register, or accepts that idle shards are missing until their next activity. For `.e2ee()`, a missing shard costs availability, not safety: a shard the guard did not ask never records the deploy's arm token and keeps refusing.

### 4.5 Occupancy

Before a bucket acks the first write of a group it does not hold yet (registration, forward or copy), it awaits `global:main.dirOccupy(ns, grp, b)`, which also checks and returns the layout record. Then it commits the row and `_ember_dir_kinds`. Concurrent first writes both await the same idempotent call. A crash after the occupy and before the row leaves an occupied, empty bucket, which is harmless. That is at most N × groups RPCs per environment ever, allowlisted in #221 as "directory occupancy (first contact)".

Readers fetch occupancy once per page (1 RPC). `ctx.shards` may cache it per isolate for ≤ 5 s; admin and guard reads never use the cache. A 3-shard app pays 1 + 3 RPCs for `list("org")`, and `ember dev` creates only the buckets it uses.

### 4.6 A restore of `global:main`

PITR of `global:main` (it holds app data, so it stays restorable) would roll back the layout, generation, lossy mark and occupancy:
- `restorePrepare` of `global:main` adds `dirFacts = { layout, n, incarnation, gen, lossy }` to the System journal entry, next to the bookmark rows it already carries. `restoreFinish` merges them back (sticky and maximum rules) in the transaction that writes `applied`, and sets occupancy `rebuilding`. The alarm then rebuilds occupancy from the buckets: N `dirKinds` RPCs, unioned.
- To close the window between the restart and the finish, `global:main` in `buckets` mode asks System once per instance, at boot, whether a restore of itself is pending. If one is, it merges that entry's `dirFacts` before answering any directory RPC. Until occupancy is rebuilt and the pending check has answered (System down counts as unanswered), the occupancy RPC answers "all buckets" and "lossy unknown" (treated as lossy). Readers then merge every bucket: correct, just costlier.
- The secret and the registry are floors for the layout: `global:main` adopts the secret's record at boot when its meta is older.

## 5. Register once, and the `.e2ee()` gate

Shard meta: `dir_registered` (bucket clock, ms) and `dir_gen`. Bucket RPC: `dirRegister(p, n, incarnation, shard) → { registeredAt, gen }`:
```sql
INSERT INTO _ember_dir_shards (kind, key, registered_at) VALUES (?, ?, ?)
ON CONFLICT (kind, key) DO UPDATE SET registered_at = MIN(registered_at, excluded.registered_at)
```
`MIN` makes registration, forwarding and the copy commute, and keeps today's `registeredAt`. The counters change in the same transaction, only when a row is new. The shard writes its meta after the ack. A shard instance has at most one registration in flight (today's `registering` promise).

When the shard checks (never on the request path, except a gated first write):
- **at boot**, in `waitUntil`: not registered → register; registered → compare generations (§4.3);
- **in the hourly maintenance tick** (only while active) and at `dir_rereg_at`: the same check.

In `buckets` mode the 24 h `CATALOG_REREGISTER_MS` path and the hourly `registrationDue()` retry go away; a failed registration is retried by the next boot or tick. `global` mode keeps today's behavior unchanged.

**The gate.** Unchanged rule: a named shard of a schema with `.e2ee()` tables commits nothing (mutation, scheduled mutation, import batch) before it is registered. `gatedOnCatalog()` reads `dir_registered` (or legacy `catalog_registered`, §9). `openCatalogGate`, `catalogReadyForJobs`, `deferMutationJobs` and `importGate` register through §4.2. Failure behavior is unchanged: the waiting mutations resolve `Unavailable` (nothing written), due jobs wait `CATALOG_JOB_RETRY_MS`, imports answer `Unavailable`. A first `.e2ee()` mutation of a new shard costs **1 bucket RPC**, 0 singleton RPCs, plus the bucket's one-time occupy if it is the first of its kind there. A bucket that is down blocks first writes only for the new `.e2ee()` shards that map to it (1/N of them).

## 6. Readers

### 6.1 The merge

```
page(ranges, after, L):                          // ranges: one kind, or several kinds (admin)
  o = global:main.dirOccupancy(ranges, after)    // 1 RPC: layout, n, incarnation, occupied buckets B,
                                                 //   lossy, legacy state + the legacy table's first page
  if o.layout = global: return o.page            // today's answer, same RPC
  sources = B (+ legacy while o.legacy ≠ retired); k = |sources|
  m = min(L + 1, ceil(2L / k) + 2)
  fetch dirPage(b, p, n, inc, ranges, after, m) for b in B, ≤ 32 in flight
  out = []
  loop:
    r = pop the smallest buffered row (refill a source that ran dry and has more: 1 RPC)
    if none: break
    if out ≠ [] and r.key = last(out).key:       // dual-read duplicate
      last(out).registeredAt = MIN(last(out).registeredAt, r.registeredAt); continue
    if |out| = L: put r back; break              // a distinct row follows
    out.push(r)
  next = (|out| = L and a row was put back) ? cursorOf(last(out)) : null
```
- **Order:** `(kind, key)` compared by Unicode code point, which is what SQLite's `BINARY` collation gives over UTF-8. JS `<` compares UTF-16 units and differs for astral characters, so the comparator is pinned by a test with astral and U+E000–U+FFFF keys. Kinds are ASCII.
- **Same rows, same order, same `next` rule** as `listDirectory` (`next` iff a distinct row follows). Duplicates are merged before `next` is decided, so a duplicate at a page boundary cannot produce a `next` with nothing after it. `ctx.shards.list` keeps the last key as cursor. `GET /api/_ember/shards` keeps `<kind index>.<key>`, and **reproduces today's kind-boundary quirk** (`admin-api.ts:704-718`): when a page fills exactly on the last row of kind *i* and *i + 1* < |kinds|, `next` = `"<i+1>."` even if no row follows. A test pins it. With `kinds=all` (§6.2) the cursor is the last shard name, and there is no quirk.
- **All or nothing:** any failed source fails the page (`ctx.shards.list` throws `Unavailable`, now documented in contracts.md and simulated by `emberTest`; the admin endpoint answers 503 `directory_unavailable`).
- **Cost per page:** 1 (occupancy, with the first legacy page) + k + R refills. With Poisson(L/k) rows per source, R = k·P(X ≥ m): **R ≈ 1.78** for L = 1000, k = 256 (m = 10), **≈ 1.90** for L = 100 (m = 3), ≈ 0 for k ≤ 64. Rows read ≈ k·m. A full pass over 100M shards = 100k pages × ~259 RPCs ≈ 26M bucket RPCs (≈ $4 of DO requests), against 100k RPCs today: that is the price of removing the singleton, paid only by scans.
- **Subrequests:** `fanOut` over S shards costs S + ⌈S/1000⌉ · (1 + k + R). If DO RPCs count as subrequests (unverified, §14), the Paid default of 10,000 fits S ≈ 7,930 at k = 256 and S ≈ 9,960 at k = 3. Today's figure is ≈ 9,990. Free (50) fits a page only with k ≤ 47, hence N ≤ 32 there. `concurrency` and the 32-in-flight bound keep within the 6-connection limit's queueing (it delays, it does not fail).

### 6.2 `ctx.shards`, admin and the CLI

- `ctx.shards.list(kind)` and `fanOut` keep their signatures, validation, `limit` bounds and order. `list("global")` now answers locally, without an RPC.
- `GET /api/_ember/shards` keeps its query, response and cursor. Level 20 adds:
  - `kinds=all`: every occupied kind, including kinds dropped from the schema;
  - `lossy=ok` (§4.4);
  - `fields=report`: per row `schemaVersion, dbSize, lastWrite, reportedAt`;
  - `order=size&q=`: each bucket returns its top `limit` by the size index, filtered by `instr(lower(kind || ':' || key), lower(q))`, which matches today's case-insensitive `LIKE`; results merged by size;
  - `GET /api/_ember/shards/stats`: the per-kind counters, 1 + k RPCs;
  - `GET /api/_ember/shards/migration` (§9);
  - capabilities `directory: { layout, legacy, lossy }`.
- **Whole-catalog loads** (`restore --all`, `e2ee migrate --all`, `migrations --all`, `export --all`, the guard) stream `kinds=all` and **prepend `global:main`**, which the endpoint never lists. They do this only when capabilities report `layout = buckets` and `legacy ∈ { copied, retired }`. Otherwise they keep today's D1 ∪ directory union, which covers idle shards that predate #102 and runtimes below level 19.

### 6.3 The #203 guard

`directoryShards` keeps paging; the runtime makes each page complete or failed. `complete` holds when the directory was read to the end, there is no `--shard` filter, nothing is `unchecked`, it is not `tooOld`, and one of:
- **(a)** the registry list was read too (today's rule, D1 ∪ directory, valid in either mode); or
- **(b)** the version the guard pinned reports `layout = buckets` and `legacy ∈ { copied, retired }`, and the directory is not lossy (registry and endpoint). Only then is the directory alone authoritative.

An unread directory, a failed page or a lossy directory makes the guard not complete. With `--allow-e2ee-*` that is `E2eeCoverageError` (fail closed); without it, the existing warning. This keeps the r4734185124 fix (no directory read, not complete). The #203 coverage tests run unchanged against both modes.

## 7. Registry and D1

- **Rare per-shard reports.** `dirReport(p, n, inc, shard, { schemaVersion, dbSize, lastWrite })` replaces `reportShard` in `buckets` mode. It is sent once after each schema migration of the shard, and from the hourly tick only when `databaseSize ≥ 2 × reported` or `≤ reported / 4` (floor 1 MiB), at most once a day. It is fire-and-forget; meta `dir_report_due` is retried by the next boot or tick. Growth from 1 MiB to 10 GB costs ≤ 14 reports.
- **Per-bucket aggregates.** The counters (§2) are exact and incremental; there is no scan. A bucket whose counters changed arms its alarm for ≤ 1 h and then upserts one row `shard_buckets(project, env, bucket, stats, at)`. That table's DDL is created by the CLI registry and self-healed by the runtime, like `SHARDS_TABLE_DDL`. **D1 writes ≤ N per hour**, 0 for an idle environment, and no per-shard D1 write. Existing `shards` rows are **frozen, never deleted**: older CLIs and dashboards keep reading a stale but non-empty catalog.
- **Readers.**
  - `ember shards ls`: same columns and total. With an admin token and `layout = buckets`, it streams `kinds=all&fields=report` and walks kinds in `kind + ":"` order, so the output order equals today's `ORDER BY shard`. SIZE and REPORTED are the last report (within 2×, then ¼); LAST WRITE is `max(reported, latest sampled mutation in Analytics Engine)` when `EMBER_METRICS` is configured. Approximate columns carry a `~`. Without a token, or on a `global` runtime, it falls back to the D1 rows, labeled "registry snapshot". The MCP `shards` tool follows the same rules.
  - Counts by kind (deploy notes for Vectorize namespaces and `.replicated()` cost): `SUM` over `shard_buckets` (≤ 1 h stale, advisory as today).
  - `ember deploy --wait`: also prints, per kind, "n of m registered shards on the new schema" from `/shards/stats`.
  - **Dashboard:** detects per environment through `capabilities.directory.layout` plus named features (`shards-report`, `shards-stats`, `shards-size`), never by level alone. `global` environments keep the D1 queries. `buckets` environments get the env list, Cost and health (`bySchema`) from `shard_buckets` and `/shards/stats`; the Shards screen (top 500 by size, search debounced ≥ 300 ms) from `order=size&q=`. `order=lastWrite` is dropped.
  - **"Sign out everywhere":** `POST /api/_ember/auth/revoke` gains runtime-picked targets. The runtime adds, to the shards the caller sends, the shards it derives from the user's claims: `<kind>:<value>` for every `fromAuth` kind. An older dashboard that sends frozen or empty D1 targets still cuts the derived shards.
- **What is O(1) per shard lifetime:** 1 registration; 1 announcement to `global:main` if its kind receives `.replicated()` tables (§8); 1 last re-registration if it predates the migration. **Per schema migration:** 1 report. **Per size doubling or quartering:** ≤ 1 report per day. **Per generation bump that covers its bucket:** 1 re-registration if active. **Periodic per shard: nothing.** **Periodic per bucket:** ≤ 1 D1 row per hour, only when changed.

## 8. Replication targets until #220

Today `registerShard` in `global:main` also creates the `_ember_bcast_targets` row (`snapshot = 1`), and `syncBroadcastTargets`/`resyncAllTargets` walk `_ember_shard_directory`. In `buckets` mode:
- A shard whose kind receives `.replicated()` tables calls `global:main.announceTarget(shard, { resync? })` (today's `registerShard` minus the directory insert). It calls when meta `bcast_version` ≠ `replicatedVersion(manifest)`, or with `resync` after its own restore (today's rule). The call runs in the background and never gates a write.
- **Seeding (chosen over lazy announcement).** When the replicated set changes (a deploy), or after `global:main` is restored, `global:main`'s alarm walks the occupied buckets of the receiving kinds in pages of 1,000 (the §6.1 merge) and inserts missing targets with `snapshot = 1`. Known targets are handled as today. So an idle shard still finds its copy loaded when it wakes, as it does today. Lazy announcement would leave a newly receiving idle shard with an empty, `pending` table on its first mutation, which is a visible DX change. The walk costs one scan of the receiving kinds per such deploy, ⌈S/1000⌉ · (1 + k + R) RPCs, off the hot path. Its per-target rows are #220's to remove.
- Kinds that receive nothing make no call. The #221 allowlist gains "replication target announcement (until #220)" and "directory occupancy (first contact)", and loses "first registration (until #218)". #220 deletes this section.

## 9. Migration without downtime

**Phases** (`legacy` in `global:main` meta, reported by capabilities and `GET /api/_ember/shards/migration`):

1. **`global`:** today's behavior. Bucket code is present; in the shadow test mode (slice 2) it is also written.
2. **Flip.** It happens only in a deploy that is a 100% script PUT. A deploy with `--gradual` skips the flip with a notice, like a settings change, and the next 100% deploy flips. `ember deploy` mints the incarnation, uploads the version with `EMBER_DIR_LAYOUT`, then records the registry columns. `global:main` adopts the record from the secret (or from `POST /api/_ember/shards/migration { start }`) into its sticky meta. A crash between those steps is repaired by the next deploy's reconciliation (§4.1).
3. **`legacy = copying`.** Shards register in buckets. `global:main.registerShard`, still called by shards without the secret, awaits `dirRegister` and then acks (§4.2). `global:main`'s alarm runs the copy:
   - `_ember_shard_directory` by `rowid`, then the environment's D1 `shards` rows by `shard`, adding report fields where the bucket row has none;
   - in batches of ~25,600 rows (≈ 100 rows per RPC, ≈ N RPCs per batch, ~4 MB in memory), grouped by bucket into `dirImport` RPCs (same `MIN` upsert), ≤ 32 in flight;
   - the cursor advances in meta only after every RPC of the batch succeeded;
   - rows that fail the new validation (lone surrogates, a D1 row for `global:main`) go to `_ember_dir_quarantine`, are counted in `/migration` and never wedge the copy. Unknown (dropped) kinds are copied, and `kinds=all` lists them.
4. **`legacy = copied`.** Readers still merge the legacy table as an extra source until retirement. **Every** new-code boot of `global:main` checks `max(rowid) > cursor` and copies the tail, so rows written by old-code `global:main` instances (the seconds of a deploy, or an out-of-CLI rollback) come in. The check is one indexed query and stays even after retirement.
5. **`legacy = retired`.** `ember deploy` calls `POST /api/_ember/shards/migration/finish` only when every active version reports bucket support **and** the sticky layout through its secret, and `legacy = copied`. `global:main` copies the tail, stops writing `_ember_shard_directory`, and readers drop the extra source. Its rows are deleted one release later. D1 rows stay frozen. After retirement, `global:main.registerShard` still forwards or refuses (§4.2).

**Legacy shards.** A shard with `catalog_registered` and no `dir_registered` is not gated. On its first activity under the new runtime it re-registers once, after a delay of `hash(name) mod 24 h` persisted as `dir_rereg_at`. This replays today's daily re-registration one last time, which recovers shards whose `global:main` row an earlier `global:main` restore lost and the D1 copy did not cover.

**Older runtimes and CLIs.** A pinned old-version shard keeps calling `global:main.registerShard` (forwarded) and upserting D1 (copied, then frozen). Old runtimes never address a bucket. No runtime-table schema bump is needed: app shards gain only meta keys, and bucket tables exist only in buckets. An older CLI's guard reads the merged endpoint (complete, or 503 when lossy). Its `ember shards ls` reads the frozen D1 rows.

**Rollback to a runtime older than the flip release.** `ember deploy` refuses it before retirement without `--allow-directory-rollback`, and always after retirement. With the flag, old code sees only legacy rows: `ctx.shards` misses shards created since the flip, old guards may call themselves complete without them (those shards never record the arm token and keep refusing: fail closed), and shards register in `global:main` again. On roll-forward, the boot check copies them. A rollback done outside the CLI (the Cloudflare dashboard) has the same effect and the same repair.

**Embedded runtimes** (no CLI, no registry): `global` mode, supported indefinitely and never broken by retirement. To opt in, an operator sets the secret `EMBER_DIR_LAYOUT` (and later `EMBER_DIR_GEN`) by hand, as documented in contracts.md "Embedding the runtime". Absent `EMBER_DIR_GEN` = generation 0.

## 10. Failure analysis

| Event | Outcome |
|---|---|
| Shard crashes before `dirRegister`, or after it but before its meta write | Next boot registers again; the upsert is a no-op (`MIN`). Gated writes never committed. |
| Bucket crashes inside a transaction | Rolled back; the caller retries (gate: `Unavailable`). |
| Bucket unavailable | Its new `.e2ee()` shards refuse first writes (1/N); every page over an occupied source fails; the guard is not complete. Other buckets unaffected. |
| Bucket loses rows (bug, incident) | Unknown to the system until an operator runs `reregister`. Then: lossy (guard incomplete), active shards re-register within W, idle ones at their next activity, `ack-loss` by the operator. |
| Registration races the copy or a forward | Same commutative upsert; final row = `MIN(registered_at)`. |
| Copy crashes mid-batch | Cursor not advanced; the batch is re-sent; idempotent. |
| Bucket crashes between `dirOccupy` and its row | Occupied empty bucket; readers merge it (empty). |
| Secret absent (old CLI, rollback, embedded) | Registration through `global:main` (forwarded); readers unaffected (§4.2). |
| Secret older than the registry (version rollback) | Lower generation ignored; layout sticky; the next deploy re-sends. |
| Old-code `global:main` accepts a registration after the flip | Legacy row; merged by readers and copied at the next new-code boot. |
| Restore of `global:main` | Facts carried through the System journal; occupancy rebuilt; readers merge all buckets meanwhile (§4.6). Copy cursor rolls back and re-copies (idempotent). Targets reseeded (§8). |
| Restore of an app shard | Meta rolls back: it re-registers if the bookmark predates its registration (no-op upsert); a replica target re-announces with `resync`. |
| `ember destroy`, then recreate | Worker, DOs and secrets gone; registry `dir_*` reset; new incarnation. |

## 11. Invariants

- **I1 (coverage):** a shard that committed a write under a `.e2ee()` schema has a row in its bucket, or in the legacy table while `legacy ≠ retired`, unless a loss happened after it registered, the lossy mark covers it (`since > acked`), and it has not re-registered since. Once that loss is acked, the shard is exempt until its next activity.
- **I2 (reads):** a page either fails, or equals the sorted, deduplicated union of every source for its range at some instant within the page's window. Every registration acked before the page's occupancy read is included; nothing that was never registered appears. `next` is non-null iff a distinct row follows (admin: plus the reproduced kind-boundary rule).
- **I3 (routing):** every writer and reader of an environment uses the same N, incarnation and hash; a mismatch is an error, never a silent misroute.
- **I4 (no singleton):** with the secret present, a shard's boot, first write, due jobs and steady state make 0 RPCs to `global:main`, `System` or `Auth`. Two exceptions: `announceTarget` for kinds receiving `.replicated()` tables (until #220), and a bucket's first-contact `dirOccupy`.
- **I5 (cost):** nothing in the catalog or registry is periodic per shard; per-bucket periodic work is ≤ 1 D1 row per hour.
- **I6 (occupancy):** a row in bucket b for group g ⇒ `(g, b)` is in `global:main`'s occupancy, or occupancy is `rebuilding` and readers merge every bucket.
- **I7 (stickiness):** layout never leaves `buckets`; N and incarnation never change; generation, `since` and `acked` never decrease in any store after reconciliation.

## 12. Test plan

| #218 acceptance criterion | Test |
|---|---|
| 10k shards booted → 0 RPCs to `global:main`, spread across every bucket | `packages/runtime/test/directory.test.ts` (workerd, secret present, no `.replicated()`): boot 10k named shards (non-`.e2ee()` and `.e2ee()`). #221 counters: shard-originated `global = 0`; bucket-originated `dirOccupy` = exactly one per occupied bucket (allowlisted). A second boot round → 0 everywhere. Spread, for each of 8 seeded name sets: every bucket holds 8..83 shards (Binomial(10⁴, 1/256) quantiles at ≈ 5·10⁻¹⁰ per bucket and side, so a uniform hash fails any of the 8 sets with probability < 2·10⁻⁶). |
| A registered shard booted daily for 30 simulated days → 0 directory RPCs; exactly 1 after a bump | Injected clock: 30 boots → `dir = 0`. Raise `EMBER_DIR_GEN` for its bucket → exactly 1 `dirRegister`, at `dir_rereg_at`, including when the shard only lives for one short boot (the alarm fires it). A lower value → 0. |
| First `.e2ee()` mutation of a new shard = 1 bucket RPC | `examples/e2ee` workerd, kind already occupied: `dir = 1`, `global = 0`. With the bucket failing, the mutation resolves `Unavailable` and nothing is committed. With the secret absent: `global = 1` (forward), counted under the absent-secret case. |
| D1 writes per hour ≤ N + kinds, independent of shard count | Fake D1: 10k shards active for 3 simulated hours (sizes doubling on some) → ≤ 256 `shard_buckets` writes per hour, 0 `shards` writes, no full-table read in buckets (statement log). |
| `ctx.shards.list` over 5k shards = the same sequence as today | 5k names (ASCII, astral, U+E000–U+FFFF, kind-prefix pairs like `org`/`org2`) in a legacy `global:main` and in buckets, with overlaps (dual-read). For every `limit` in {1, 7, 100, 1000} and every cursor from the legacy run: identical `shards` and `next`. Same for `GET /api/_ember/shards` across kinds, including the kind-boundary page. `emberTest` uses the same comparator. |
| #203 coverage tests pass | CLI guard tests and the e2ee workerd coverage tests unchanged, plus: a failing bucket → not `complete`; lossy → not `complete` until `ack-loss`; old CLI + lossy → 503 → not `complete`; rule (b) only with `layout = buckets` and `legacy ≥ copied`. |

Plus: merge property test (random contents, `m`, duplicates at boundaries, failures) against a sorted array; hash vectors; layout, incarnation and protocol mismatch refusals; copy crash/resume and quarantine; bucket PITR refusal; `global:main` restore (facts carried, occupancy rebuilt, the pending window); `kinds=all` with a dropped kind; revoke targets; dashboard and CLI against level 19 and level 20 runtimes in both modes.

**Exhaustive small-scope model** (`packages/runtime/test/directory-model.test.ts`, Node, pure state machine, like e2ee's `review2` property test).
- **Actors:**
  - shards S1 (`.e2ee()`) and S2, both in bucket b0;
  - a legacy row L3 that routes to b1 (a pre-flip shard, idle);
  - buckets b0 and b1;
  - `global:main`, running old or new code;
  - the secret, present or absent;
  - the copy job;
  - a reader and a guard, each pinned to the new or old version (a gradual split, or a flagged rollback);
  - the System journal;
  - the CLI, running `reregister` (bump + lossy) and `ack-loss`.
- **Steps** (each a DO transaction or one RPC delivery; awaits are separate steps):
  - registration send / occupy / land / meta write;
  - forward through `global:main`;
  - gated write commit;
  - copy batch (per-bucket RPC, cursor write);
  - bucket row loss;
  - generation bump, lossy mark, ack;
  - `dir_rereg_at` firing;
  - `global:main` restore (prepare / restart / pending check / finish / rebuild);
  - version change of `global:main` or of a reader;
  - a crash of any actor between any two steps;
  - reader and guard page start and end;
  - retirement.
- **Checked after every step:**
  - I1 with its lossy carve-out;
  - I2 against the page window (start = the occupancy read);
  - I3, I6 and I7;
  - guard `complete` ⇒ every shard registered before the guard started is in its set;
  - a shard applies a relaxed `.e2ee()` plan only if it recorded the arm token;
  - retirement is reachable only after the copy passed every legacy row and every version runs new code.
- **Reductions:**
  - states memoized by a canonical hash (sets sorted, clock abstracted to event order, `dir_rereg_at` to armed or fired);
  - ≤ 1 message in flight per actor;
  - DO transactions atomic (single-threaded DO), so interleavings happen only at await points;
  - a scenario budget instead of a raw depth: ≤ 2 crashes, ≤ 1 restore of `global:main`, ≤ 1 bucket loss, ≤ 1 bump, ≤ 1 version change each way, ≤ 2 pages per reader.

  The test prints the state count and must finish in < 2 min in the runtime CI row. If it grows past that, the budget splits into scenario files run in parallel; the budget is never cut silently.

## 13. PR slicing

Each slice < ~1,500 non-test lines. `main` is releasable after each. Behavior is opt-in until slice 7, and `global` mode is unchanged throughout.

1. **Keyspace core:** hash + `bucketOf` in `packages/server` (vectors); bucket role on `Shard` (`dirRegister`, `dirPage`, `dirImport`, `dirKinds`, protocol version, layout checks, PITR refusal, tables and counters); `global:main` occupancy and layout meta (`dirOccupy`, `dirOccupancy`); `dirStub` and a `dir` counter next to #221's. PLAN §18 gains remote test R9 (§14). No caller.
2. **Shadow registration and copy** (test flag only, not user-reachable): shards register in the bucket **and then** in `global:main` (dual write; the gate requires both), so the legacy table stays complete for every existing reader. Copy job with quarantine; `/shards/migration`.
3. **Readers:** merge with occupancy; `ctx.shards` (`list("global")` local, `Unavailable` documented); admin `kinds=all`, `lossy=ok`, capabilities `directory`; guard rule (b); CLI conditional whole-catalog loads that prepend `global:main`; `emberTest` comparator and `Unavailable`. In `global` mode everything still reads legacy; tests run the merge in shadow mode.
4. **Flip (opt-in, `ember.json` `directory: { layout: "buckets" }`, experimental):**
   - secret `EMBER_DIR_LAYOUT`, sticky meta and reconciliation, reserved names, incarnation reset on create/destroy;
   - 100%-only flip; `global:main` forward-or-refuse; legacy write dropped in `buckets` mode;
   - `global:main` restore safety (§4.6); buckets excluded from `restore --all`; `--allow-directory-rollback`;
   - `announceTarget` and target seeding (§8);
   - per-shard D1 upserts **kept** until slice 6.

   Must follow slice 3 (readers) and R9.
5. **Recovery:** `EMBER_DIR_GEN`, `dir_rereg_at`, `ember shards reregister`, lossy mark, 503 `directory_lossy`, `ember shards ack-loss`. Opt-in stops being experimental.
6. **Registry:** `dirReport` with hysteresis, `shard_buckets`, D1 frozen in `buckets` mode, `ember shards ls` and MCP with fallback, deploy notes, `--wait`, admin level 20 (`fields=report`, `order=size`, `stats`), runtime-picked revoke targets. Dashboard screens in **6b**.
7. **Default flip:** new environments at creation, existing ones at their next 100% deploy; #221 allowlist update; PLAN §5, D4 (System no longer "catalog") and contracts.md rewritten.
8. **Retirement** (a later release): `migration/finish`, dual-read removed, legacy rows deleted one release after.

**Compatibility.** Existing data is copied, never rewritten in place, and `registeredAt` is preserved. Clients (web, RN, offline adapters) are unaffected: the catalog never reaches a client and no wire format changes. Older CLIs and dashboards keep working against the admin contract and the frozen D1 rows (§7, §9). Apps need no code change.

## 14. Platform facts

| Fact | Status | Where it matters | Measured by |
|---|---|---|---|
| `ctx.id.name` is set inside a DO reached through `idFromName` (undefined through `idFromString`, or for names > 1,024 bytes) | **Verified:** developers.cloudflare.com/durable-objects/api/id/ | C1 (role at construction; `dirStub` always uses `idFromName`). Closes former Q1. | slice 1 test |
| Subrequest limit: Free 50, Paid 10,000 (configurable up to 10M through `limits`) | **Verified:** developers.cloudflare.com/workers/platform/limits/ | §6.1 budget | — |
| DO RPC / stub calls count as subrequests | **Assumption** (not stated; the page defines a subrequest as "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1"). The design budgets as if they count. | §6.1, Free-plan N | R9, before slice 4 |
| DO RPC counts against the 6 simultaneous connections | **Assumption** (DO calls are not in the page's list). If they count, they queue (latency only). | §6.1 concurrency | R9 |
| A version captures its bindings; changing a secret creates a version; `wrangler secret put` deploys it immediately | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/ and …/configuration/secrets/ | §4.3 (bump = new version) | — |
| A rollback (or gradual split) serves the old version's secret values, or none | **Assumption**, consistent with the above but not stated (the rollbacks page only says resources are unchanged). The design is safe either way: absent → §4.2; lower → ignored. | §4.2, §4.3 | R9 |
| Uploads with `keep_bindings: ["secret_text"]` keep existing secrets | **Relied on in production** (`EMBER_AUTH_SECRET`, `EMBER_E2EE_SEEN`); the API reference text was not confirmed | §4.1 | R9 |
| A plain var with a secret's name deletes the secret | **Verified:** developers.cloudflare.com/workers/configuration/secrets/ | §4.1 (reserved names) | — |

**R9** (new row in PLAN §18, run on a disposable Worker): an action making 60 and 10,100 DO RPCs on Free and Paid; 64 concurrent DO RPCs timed against 6; a secret set, then a rollback and a gradual split to a version without it, reading the secret from both; an upload with `keep_bindings`.

## 15. Open questions

- **Q1** Keyed hash (SipHash with a per-environment secret recorded like N) against adversarial shard names? It costs one more value that must never change. This note says no.
- **Q2** Should new environments on a Free-plan account default to N = 32 (ceiling ≈ 1.6B shards) instead of 256, decided by R9?
- **Q3** #249: bounded reactive projection in `global:main` versus the bucketed `proj` namespace for its operator console. This is #249's decision (§3).
- **Q4** Should target seeding (§8) be skipped when #220 lands in the same release as the default flip?

## Appendix A: review resolutions

Round 1 = manager decisions M1–M10 plus reviews B (correctness) and C (compatibility).

| Finding | Resolution | Section |
|---|---|---|
| B1 restored bucket served without carry; markers rolled back | Removed: buckets are never restored (M1); `global:main`'s own restore carries its facts through the System journal, with a boot check for the window | C6, §4.6 |
| B2 carry window wrong for `undo:` targets | Removed with the carry (M1) | C6 |
| B3 head epoch can go backwards | Removed (no head); generation is a CLI-owned monotonic integer, lower values ignored | §4.3 |
| B4 missing head = all "0" loops; `legacy` from cache | Removed (no head); `legacy` lives in `global:main` meta, read uncached by admin | §4.1, §9 |
| B5 `lossy` in bucket meta rolled back | Lossy mark lives in the registry and `global:main` (journal-carried), max-merged | §4.4, §4.6 |
| B6 carry does not fit DO memory/CPU | Removed with the carry; copy batches bounded (~4 MB) | §9 |
| B7 retirement checks versions not mode; ack without forwarding | Retirement needs bucket support **and** the sticky layout via the secret; `registerShard` forwards or refuses, forever | §4.2, §9 |
| B8 gradual flip: guard pinned to legacy-only version | Flip is 100% only; rule (b) needs the pinned version to report `buckets` + `legacy ≥ copied` | §6.3, §9 |
| B9 re-registration load at 1B saturates a bucket | No restore storms; bump window W sized from the bucket count at ≤ 100/s | §4.3 |
| B10 model misses windows, versions, clocks; depth not CI-feasible | Model redone with those actors, I1 carve-out, I2 window, reductions and a scenario budget | §11, §12 |
| B11 random delay per boot never fires for short-lived shards | Absolute `dir_rereg_at` in meta + alarm | §4.3 |
| B12 merge boundary duplicate, MIN, admin quirk, R | Duplicates merged before `next`; MIN into `last(out)`; quirk reproduced and pinned; R ≈ 1.78 | §6.1 |
| B13 cache TTLs, cache poisoning, head contention | Removed (no Cache API, no head) | — |
| B14 hourly scan, report oscillation, copy batch, subrequests, spread flake | Incremental counters; hysteresis 2× / ¼ / daily; ~25,600-row batches; budget formula; binomial quantiles over 8 seeded sets | §2, §6.1, §7, §9, §12 |
| B15 `list("global")` is an RPC today | Stated; now answered locally | §1, §6.2 |
| C1 layout in plain vars erased by old CLI, rollback, user vars | Sticky record in `global:main`, secrets, reserved names, absent-secret path | §4.1, §4.2 |
| C2 `destroy` leaves a stale R2 head | No head; incarnation and `dir_*` reset on destroy and first deploy | §4.1 |
| C3 R2 mandatory for every environment | No R2 use at all | — |
| C4 `--all` commands drop `global:main` and dropped kinds | CLI prepends `global:main`; `kinds=all` | §6.2 |
| C5 CLI switches loads before the copy finished | Only with `layout = buckets` and `legacy ≥ copied`; else D1 ∪ directory | §6.2 |
| C6 slice 2 registers where readers do not read | Shadow slice dual-writes (bucket, then legacy); flip needs the readers slice | §13 |
| C7 gradual flip; old buckets lack new RPCs | 100%-only flip; protocol version with `DirectoryProtocolTooOld` | §4.1, §9 |
| C8 embedded envs: first write sets N; head-only legacy; retirement breaks them | Buckets take N from `global:main`; `global` mode supported indefinitely | §4.1, §9 |
| C9 dashboard detection, revoke targets empty, lastWrite, search case, health | Per-env layout + named features; runtime-picked revoke targets; frozen D1; `lower()`; `bySchema` | §6.2, §7 |
| C10 256 RPCs per page regardless of size | Occupancy: 1 + k + R; lazy buckets in `ember dev`; `Unavailable` documented and in `emberTest` | §4.5, §6.1 |
| C11 §3 forbids #249's reactive projection | Rule narrowed to unbounded sets; bounded `maxRows` stays reactive in `global:main` | §3 |
| C12 gidx route key on physical name; budget; flags apps | Stable index id + format byte; watermarks counted; flags caveat in Goal | Goal, §2, §3 |
| C13 replicated tables lazy for idle shards | Seeding by walking occupied buckets (chosen, justified) | §8 |
| C14 old CLIs ignore `lossy` | 503 `directory_lossy` unless `lossy=ok` | §4.4 |
| C15 copy wedges on invalid legacy rows | Quarantine + count + release note | §2, §9 |
| C16 `shards ls` credentials and MCP | D1 fallback labeled; approximate columns marked; MCP follows | §7 |
| C17 relaxed complete only with `buckets` | Rule (b) | §6.3 |
| C18 location hints receive bucket names | `dirStub` never uses a hint | C1 |
| C19 `emberTest` UTF-16 sort, limits, `registeredAt` 0 | Pinned comparator, limit validation and creation time in slice 3 | §12, §13 |
| C20 nits (`list("global")`, D4, "as today", deleting registry rows) | Fixed; D4 updated in slice 7; rows frozen | §1, §3, §7, §13 |
