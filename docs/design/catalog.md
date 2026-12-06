# Shard catalog: a bucketed directory (#218)

> **Status:** design, not implemented. Part of epic #250 (Hyperscale 0). Supersedes, once its slices land, the "Targets = catalog" paragraph of contracts.md "Replicated tables", the "Shard catalog" bullet of contracts.md "Telemetry, registry, and dashboard", and the catalog parts of "`ctx.shards`", "Deploy: … `ember shards`", "Dashboard", "PITR / `ember restore`", "Embedding the runtime in an existing Worker" and "E2EE: migrations" (#203). Until then contracts.md describes the code. Review rounds 1 and 2 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions).
>
> **Goal:** the catalog and registry cost O(1) per shard lifetime, nothing periodic per shard, no singleton on the path of a shard's first write, and 100M (and 1B) shards fit. No DX change: `ctx.shards.list/fanOut` keep shape, order and cursor; `ember shards ls` keeps its columns. **Exception until #220:** a new shard whose kind receives `.replicated()` tables (including every app using `@freecorps/ember-flags`) announces itself once to `global:main` (§8). The #218 acceptance criterion "0 RPCs to `global:main`" is measured on a schema without `.replicated()` tables.

## 0. Decisions

| # | Decision |
|---|---|
| C1 | **Buckets are `Shard` instances** named `_dir:<b>` (`b` = 0..N−1, decimal, unpadded). D4 is unchanged (no new DO class). `_dir` cannot be an app kind (`isValidShardName` requires a kind starting with a letter), so the Worker, `ctx.onShard`, `fanOut` and **every** admin endpoint refuse the name, PITR endpoints included. The runtime reaches a bucket only through `dirStub(env, b)`, which always uses `idFromName` and never a location hint. The Shard takes the bucket role from `ctx.id.name`; when the name is undefined it defaults to the app role, and every bucket RPC carries `b` and switches the role only if `idFromName("_dir:" + b).equals(ctx.id)` (§14). A bucket never creates an app engine. |
| C2 | **`b = murmur3_x86_32(utf8(routeKey), seed 0) mod N`**: pure integer JS (`Math.imul`), synchronous (usable inside mutations, which #248 needs), in `packages/server`, with SMHasher reference vectors pinned in tests. Catalog `routeKey` = the full shard name, canonicalized with `toWellFormed()` (§2). |
| C3 | **One layout record per environment, sticky:** `{ layout: "buckets", n, incarnation }`. Its authority is `global:main`'s meta. The CLI reserves the incarnation in the registry with a compare-and-set, mirrors the record into the Worker **secret** `EMBER_DIR_LAYOUT`, and each bucket learns it from `global:main`. Once `buckets`, an environment never returns to `global`. N defaults to 256 and is fixed at the flip; a different N is refused at every layer (§4.1). |
| C4 | **One generic keyspace per bucket:** namespaces `shards` (this issue), `gidx` (#248) and `proj` (#249), each its own table with its own route key and order key (§3). |
| C5 | **Register once.** A shard calls its bucket again only when it never registered, or when the environment's **directory generation** for its bucket is higher than the one it recorded (§4.3). The 24 h re-registration stays (against the bucket) until the recovery slice lands (§13). |
| C6 | **Buckets are never restored.** They hold a derived index, not app data: they take no bookmarks, refuse the PITR RPCs, and are outside `ember restore --all`. Recovery is a CLI-owned generation bump (`ember shards reregister`) plus a durable **lossy** mark, which keeps the #203 guard and the audit-archive scrub from calling themselves complete until `ember shards ack-loss` (§4.3, §4.4). |
| C7 | **The `.e2ee()` gate is unchanged in rule and failure mode** (registered before the first commit, fail closed). Only the RPC target changes: the shard's bucket (§5). |
| C8 | **Readers merge only occupied buckets.** `global:main` keeps the set of occupied `(kind, bucket)` pairs; one uncached RPC per page returns it, and the page is a k-way merge of those buckets in code-point order (= SQLite `BINARY` over UTF-8). Output and both cursor formats are identical to today's, so cursors need no versioning. Each source call is retried a bounded number of times; then the page succeeds on every source or fails: never a partial page. |
| C9 | **Registry:** no per-shard D1 row in `buckets` mode. Existing rows are copied into the buckets, then moved to `shards_frozen` (never deleted), so an older CLI fails closed instead of reading a partial list. Each bucket keeps incremental per-kind counters and writes ≤ 1 D1 row per hour, only when they changed. |
| C10 | **Replication targets until #220:** `global:main.announceTarget` once per new receiving shard (plus `resync` after its own restore). A change of the replicated set seeds targets by walking occupied buckets (§8). |
| C11 | **Migration:** a resumable, idempotent copy run by `global:main`'s alarm; dual-read until an explicit retirement; `global:main.registerShard` forwards to the bucket, or refuses, but never acks without forwarding (§9). The flip happens only when the **built bundle** declares bucket support and the deployment is 100%; while `buckets`, a `--gradual` deploy whose versions differ in bucket support or directory protocol is refused. `global` mode stays supported indefinitely (embedded runtimes without the CLI). |

## 1. Today (numbers this note removes)

- Re-registration every 24 h of activity: at 100M active shards, 100M / 86,400 s ≈ **1,157 RPC/s** to `global:main` (one DO, ~1k req/s).
- `_ember_shard_directory` at ~150 B/row: 100M rows ≈ **15 GB** in one DO (limit 10 GB).
- D1 upsert per active shard at most every 50 min: 100M / 3,000 s ≈ **33k writes/s** to one D1, plus one forced upsert per shard per schema-changing deploy.
- `.e2ee()` first writes, due jobs and imports of a new shard wait on one RPC to `global:main`.
- `ctx.shards.list` (including `list("global")`) is one RPC to `global:main` per page (`actions.ts:374` → `shard.ts:1795`).
- Whole-catalog loads read the whole D1 list in one query: `ember shards ls`, `restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight` (`main.ts`). Only the #203 guard (`preflight.ts:495`) and the `--purge-audit` archive check (`e2ee.ts:585`) also read `global:main`'s directory.

## 2. Bucket layout

**Hash.** Murmur3 x86_32 because it is synchronous (SHA-256 through WebCrypto is async; #248 computes buckets inside the mutation transaction), fully specified on 32-bit integers (identical in V8, JSC, Hermes and Node), and its final avalanche makes the low bits uniform. It is unkeyed: an attacker who can create shards can aim at one bucket, but every created shard costs them one registration, and a bucket absorbs ~1k req/s (Q1). Routing validation is **not** tightened: a name with a lone surrogate stays a valid, routable shard. Only the catalog canonicalizes: its route key and stored key use `toWellFormed()` (U+FFFD, which is what `TextEncoder` produces). R18 records whether `idFromName` and DO SQLite merge such names and what today's legacy table stores for them; the bucket must store the same.

**N.** `ember.json` `directory: { buckets }` (a power of two, 16..4096, default 256) is honored only before the environment's flip; afterwards a different value is refused with `DirectoryLayoutError`. Per-page cost grows with N (§6.1), so N > 256 is for environments past ≈ 12B shards. The default per plan is settled before slice 7 (§6.1, §14).

**Catalog row** (`_ember_dir_shards`, `WITHOUT ROWID`, `PRIMARY KEY (kind, key)`): `kind, key, registered_at, gen, origin, schema_id, db_size, last_write, reported_at, report_seq`. `gen` = the highest directory generation a registration of this row carried (§4.3). `origin` = `shard` (a registration by the shard or a forward), `legacy` (copied from `_ember_shard_directory`) or `registry` (copied from D1 only, §9); a registration sets `shard`. `schema_id` → `_ember_dir_schemas(id, version)`, since a schema version is a 64-char hex hash. A secondary index `(db_size DESC, kind, key)` serves the dashboard's largest-shards view. **Counters** (`_ember_dir_stats(kind, schema_id, shards, bytes, newest)`, plus rows at or above the current generation) are updated in the same transaction as every registration and report. **Kinds held** (`_ember_dir_kinds(kind)`) back occupancy (§4.5).

**Sizes.** Row ≈ 8 (header) + 3 (kind) + 26 (ULID key) + 5 integers × ~5 B + 3 small integers ≈ 65 B → ~85 B on disk at 75% page fill, plus ≈ 60 B for the size index: **≈ 145 B per shard**.

| Shards | Total | Per bucket (N = 256) | Share of 10 GB |
|---|---|---|---|
| 100M | 14.5 GB | 57 MB | 0.6% |
| 1B | 145 GB | 566 MB | 5.7% |
| Ceiling at the 70% alert | 7 GB × 256 / 145 B | **≈ 12.4B shards** | — |

The `gidx` and `proj` namespaces share each bucket's 7 GB, including their per-source watermarks and outbox cursors (§3). An environment that expects more picks a larger N before its flip. `GET /api/_ember/shards/buckets` shows each bucket's size against the alert (§6.2).

**Request rates per bucket** (ceiling ≈ 1k req/s per DO, so ≈ 256k req/s per environment):
- registrations, 100M shards created over a year: 3.2/s total = **0.012/s per bucket**; a 10k/s sign-up burst = **39/s per bucket**;
- schema reports after a schema-changing deploy, 10M shards waking in the first hour: 2,778/s total = **10.9/s per bucket**;
- the last re-registration of legacy shards (§9), 100M active shards spread over 24 h: **4.5/s per bucket**;
- re-registration after a generation bump: ≤ 100/s per bucket by construction of W (§4.3), and an overloaded bucket pushes callers back (`retry-after`).

## 3. The generic bucketed keyspace

A **namespace** declares a table, a **route key** (bytes → bucket by C2), an **order key** (bytes, compared with `memcmp`), an **occupancy group** (§4.5), and the bucket RPCs that write and page it. For every namespace, the bucket offers `page(ns, range, after, limit) → { rows, more }` in order-key order.

| Namespace | Owner | Route key | Order key | Occupancy group | Writer |
|---|---|---|---|---|---|
| `shards` | #218 | shard name | `(kind, key)` | kind | the shard (registration, rare reports) |
| `gidx` | #248 | `fmt ‖ indexId ‖ 0x00 ‖ encodedKey`: `fmt` is a frozen format byte for the key encoding of `packages/values`; `indexId` is a stable index id, not the physical table or index name | `(indexId, encodedKey, shard, _id)` | `indexId` | the source shard's replication outbox |
| `proj` (opt-in, unbounded) | #249 | source shard name (same bucket as its catalog row) | `(projection, source shard)` | projection | the source shard's replication outbox |

- **Point reads** (`ctx.directory.lookup` with a full key, one projection row, or `dirGet(shard)`) touch one bucket. Partial-prefix lookups and ordered reads use the merge (§6) over the group's occupied buckets.
- **Writes from mutations go through the outbox** (D6). The mutation computes `b` synchronously and enqueues; delivery uses the replication primitive with the bucket as target. The bucket implements the target side of the wire (per-source watermark, `prev` gap → `resync`, snapshot pages) in its directory role, not through `_ember:replicaApply`, since a bucket has no app engine.
- **Recommendation for #248 and #249** (each issue decides): do not write per-shard or per-key rows for an **unbounded** set into `global:main` or any other single DO; hash only with the shared function; never assume N = 256; add no DO class. A projection whose row count is bounded and enforced could stay reactive in `global:main`; one with a row per source (for example an `orgSummary` per org) is unbounded and fits the bucketed `proj` namespace, read by actions through the merge. This note only reserves the layout.

## 4. Layout, generation and occupancy

### 4.1 Where each fact lives

| Fact | Authority | Mirrors | Never |
|---|---|---|---|
| `{ layout, n, incarnation }` | `global:main` meta (sticky), with the incarnation it adopted | registry `environments.dir_layout`, `dir_buckets`, `dir_incarnation` (reserved by compare-and-set); secret `EMBER_DIR_LAYOUT` = `buckets:<n>:<incarnation>`; each bucket's meta | goes back to `global`; changes `n` or incarnation |
| `legacy` (`global < copying < copied < retired`) | `global:main` meta | registry `environments.dir_legacy` (written by `global:main` at each transition); the System journal entry of a `global:main` restore | decreases |
| directory generation, per bucket | registry `environments.dir_gen` (+ per-bucket map, W floors, bump progress) | secret `EMBER_DIR_GEN`; `global:main` meta | decreases |
| lossy mark | registry `environments.dir_lossy` = `{ since, acked, acked_at }` | `global:main` meta | lives in a bucket |
| occupancy | `global:main` table `_ember_dir_occupancy(ns, grp, bucket)` | each bucket's `_ember_dir_kinds` | shrinks |
| directory protocol `p` | the bundled runtime (a constant; the build marker, §9) | capabilities `directory.protocol` | — |

- **Secrets, not vars.** Uploads keep secrets (`keep_bindings: ["secret_text", "secret_key"]`, `plan.ts`), so an older CLI or a dashboard deploy cannot erase them. Every `ember deploy` re-sends both secrets from the registry, after reconciling the registry with the runtime: it adopts `global:main`'s layout and takes the maximum of each generation and lossy field. Names `EMBER_DIR*` are reserved: `ember.json` `vars` and `ember env set` refuse them. A plain var with a secret's name would delete the secret (§14).
- **Incarnation.** The CLI reserves it before uploading: `UPDATE environments SET dir_incarnation = ? WHERE … AND dir_incarnation IS NULL`; a deploy that loses the race adopts the winner's value. A deploy that creates the Worker and `ember destroy` reset the environment's `dir_*` columns (and record the Worker's creation time, §9), so a recreated environment or preview never inherits a stale layout. The registry row itself is kept (history).
- **Buckets learn `n` and `incarnation` from `global:main`, never from a caller.** A bucket's first write of a group calls `global:main.dirOccupy` (§4.5), which returns the authoritative record, or "not adopted" before the flip finished. The bucket refuses a caller whose record differs (`DirectoryLayoutMismatch`), and a caller that gets that refusal falls back to the forward path (§4.2). It is never a hard failure for a registration.
- **Protocol negotiation.** `dirRegister`, `dirPage` and `dirOccupy` carry the caller's highest `p`; the callee answers with its own and both use the lower one. Only a common `p` below `P_FLOOR` (the oldest protocol still served) is refused (`DirectoryProtocolTooOld`), and the caller fails the page or the registration, never silently. Bucket tables change additively only. `global:main` gains `_ember_dir_occupancy` and `_ember_dir_quarantine` without a `RUNTIME_SCHEMA` bump (new tables, ignored by older code); the bump comes only with the deletion of the legacy rows (§9).

### 4.2 Routing with and without the secret

- **Secret present** (the normal path after the flip): the shard calls `dirRegister` on its bucket with the secret's record. That is 0 singleton RPCs per boot and 1 bucket RPC per registration. The shard trusts the secret only once its bucket acked the same incarnation; until then, and on any `DirectoryLayoutMismatch`, it uses the next path.
- **Secret absent or not acked** (an older CLI never sent it, a version rollback, an embedded runtime, a flip not yet adopted): the shard calls `global:main.registerShard`. In `global` mode this is today's call. In `buckets` mode `global:main` awaits `dirRegister` on the shard's bucket and only then acks, returning the layout and current generation. If it cannot forward, it refuses. That is one singleton RPC per registration, never per boot: a registered shard makes no call at boot. The singleton guard test shows this path only in its absent-secret case.
- **Readers never depend on the secret.** Every page starts with the `global:main` occupancy RPC (§6.1), which also returns the layout. A reader in `buckets` mode can therefore never read only the legacy table.

### 4.3 Directory generation (`ember shards reregister`)

`ember shards reregister [--bucket <b>…] --yes` recovers a directory that lost rows (a bug, a storage incident, an operator mistake). It is resumable: each step is recorded in the registry, and a re-run continues from the last one. It:
1. refuses while a gradual split is active, or unless the latest uploaded version is the deployed one;
2. allocates `g = dir_gen + 1` in the registry (compare-and-set), for the whole environment or per bucket, and computes each bucket's W;
3. sets the lossy mark `since = g` in the registry, then in `global:main` (`POST /api/_ember/shards/lossy`);
4. uploads a new version built from the **deployed** version's script and metadata with the new `EMBER_DIR_GEN`, deploys exactly that version at 100%, records `bump_deployed_at`, and re-checks that it is still the deployed version. It does not use the secrets API, which may build on a newer upload (§14). Like any 100% deploy, this **resets every Durable Object and drops every WebSocket** (clients reconnect); the command says so before asking for `--yes`.

`EMBER_DIR_GEN` is `{"all":[g,W],"b":{"<b>":[g,W]}}`. The CLI keeps it ≤ 1 KiB by coalescing per-bucket entries into `all`. Absent = generation 0. The window is

&nbsp;&nbsp;&nbsp;&nbsp;`W_b = max(600 s, max(counter_b, D1 shard_buckets row of b, registry total / N) / 100 s⁻¹)`,

never lower than the bucket's previous W. Taking the maximum of the three sources means a bucket whose own counters were wiped still gets a window sized for its real population: ≈ 65 min per bucket at 100M shards and ≈ 10.9 h at 1B (N = 256), counting only the shards that are active.

Shard side: `need(b) = max(all.g, b[b].g)`. At boot and in the hourly tick, if `need(b) > dir_gen` (meta) and no `dir_rereg_at` is set, the shard writes `dir_rereg_at = now + hash(name) mod W` (absolute, in meta) and arms its alarm for it. When that time comes (at boot, tick or alarm), it re-registers once and records `dir_gen = need(b)`. A bucket above its admission rate answers `retry-after: s`, and the shard moves `dir_rereg_at` to `now + s` plus jitter. Every registration records the generation it saw: the secret's, or the one `global:main` returned. A lower value in the secret (a version rollback) is ignored. `gidx`/`proj` sources resync their rows into `_dir:<b>` on the same signal and the same window; the owning issues size W for their volume.

Progress: `/shards/buckets` reports, per bucket, the rows at or above `g` against the bucket's total. Cost: 0 per shard in steady state (an env read). After a bump, 1 registration per shard that becomes active.

### 4.4 The lossy mark

The directory is **lossy** while `since > acked`. Merges keep the maximum of each field, so a mark is never lost and never resurrected. It is set by `reregister` and at the flip when the legacy table may already miss rows (§9). While lossy:
- `GET /api/_ember/shards` answers 503 `directory_lossy` unless the caller sends `lossy=ok`, and then marks each page `lossy: true`. An older CLI treats 503 as an unread directory, which fails closed. The new CLI passes `lossy=ok` and does not count the result as `complete` (§6.3).
- `ctx.shards` keeps answering (it is a best-effort listing, as today).

`ember shards ack-loss` sets `acked = since` and `acked_at = now` in `global:main`, then in the registry. It refuses before `bump_deployed_at + max W` unless `--force`, and prints the re-registration progress first. The operator runs it when the active shards have had time to re-register, or accepts that idle shards are missing until their next activity.

**What a missing shard costs.** For the #203 deploy guard, availability, not safety: a shard the guard did not ask never records the deploy's arm token and keeps refusing (`shard.ts:1173`). For `e2ee migrate --purge-audit` it **is** a safety problem: the archive scrub (`e2ee.ts:517-592`) covers every shard's history under one prefix, and a shard missing from its list keeps plaintext audit rows that its next archive run writes back to R2 after the scrub. So the CLI refuses the archive scrub while the directory is lossy, or when a loss was acked (`acked_at`) after the oldest archived batch still in R2, unless `--accept-directory-loss`. Defense in depth on the shard side (the audit cron refuses to archive a table whose encrypt job is `done` on that shard until that shard's own purge ran) is a separate e2ee/audit follow-up, not a #218 slice.

### 4.5 Occupancy

Before a bucket acks the first write of a group it does not hold yet (registration, forward or copy), it awaits `global:main.dirOccupy(ns, grp, b)`, which also checks and returns the layout record. Then it commits the row and `_ember_dir_kinds`. Concurrent first writes both await the same idempotent call. A crash after the occupy and before the row leaves an occupied, empty bucket, which is harmless. That is at most N × groups RPCs per environment ever, allowlisted in #221 as "directory occupancy (first contact)".

Readers fetch occupancy once per page (1 RPC). **Nothing caches it**, so an acked registration is visible to the next page that starts (§11 I2). A 3-shard app pays 1 + 3 RPCs for `list("org")`, and `ember dev` creates only the buckets it uses.

**Rebuild** (after a `global:main` restore, §4.6): occupancy is flagged `rebuilding` with a new rebuild epoch, and the alarm calls `dirKinds(b)` for every b, each its own step. A rebuild only **inserts** pairs; it never deletes or replaces, and `dirOccupy` keeps inserting while it runs. The flag clears only when all N answers whose calls started after the latest flag landed. Until then the occupancy RPC answers "all buckets".

### 4.6 A restore of `global:main`

PITR of `global:main` (it holds app data, so it stays restorable) would roll back the layout, generation, lossy mark, `legacy` and occupancy:
- `restorePrepare` of `global:main` captures `dirFacts = { layout, n, incarnation, gen, lossy, legacy }` into the System journal entry **and** into `RestorePrepared`, so the caller's own finish (`RestoreFinishInfo`) carries them too. `restoreFinish` merges them in the transaction that writes `applied`: layout sticky; generation and lossy by maximum; `legacy` by maximum over `global < copying < copied < retired`, a missing `legacy` under `buckets` counting as `copying`. It then sets occupancy `rebuilding` (§4.5), re-runs the D1 copy phase from its `reported_at` watermark while `legacy ≠ retired` (§9), reseeds targets (§8), and re-reads the `dir_*` columns from the registry through `EMBER_REGISTRY`. That re-read restores whatever changed between prepare and restart (a bump, an ack, a `legacy` step); without a registry, a lost `legacy` step only re-runs the idempotent copy.
- **The window between the restart and the finish.** With a `SYSTEM` binding, `global:main` in `buckets` mode asks System once per instance, at boot, whether a restore of itself is pending; if so it merges that entry's `dirFacts` before answering any directory RPC. Without `SYSTEM`, that check answers "nothing pending". In every case the CLI writes `environments.dir_restoring = <nonce>` before `restorePrepare` of `global:main` and clears it after the finish, and `global:main` reads the registry at every boot in `buckets` mode (one D1 read per instance, never on a shard's path), so the registry covers the window when `SYSTEM` is absent. While a restore is pending, or until occupancy is rebuilt, or while the pending check is unanswered (System down counts), the occupancy RPC answers "all buckets" and "lossy unknown" (treated as lossy): correct, just costlier. With neither `SYSTEM` nor a registry (a hand-opted embedded runtime) the window is unprotected; "Embedding the runtime" requires a `SYSTEM` binding before opting into `buckets`.
- The secret and the registry are floors for the layout: `global:main` adopts the secret's record at boot when its meta is older.

## 5. Register once, and the `.e2ee()` gate

Shard meta: `dir_registered` (bucket clock, ms) and `dir_gen`. Bucket RPC: `dirRegister(p, n, incarnation, shard, gen) → { registeredAt, gen, p }`:
```sql
INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin) VALUES (?, ?, ?, ?, 'shard')
ON CONFLICT (kind, key) DO UPDATE SET registered_at = MIN(registered_at, excluded.registered_at),
  gen = MAX(gen, excluded.gen), origin = 'shard'
```
`MIN` makes registration, forwarding and the copy commute, and keeps today's `registeredAt`. The counters change in the same transaction. The shard writes its meta after the ack. A shard instance has at most one registration in flight (today's `registering` promise).

When the shard checks (never on the request path, except a gated first write):
- **at boot**, in `waitUntil`: not registered → register; registered → compare generations (§4.3);
- **in the hourly maintenance tick** (only while active) and at `dir_rereg_at`: the same check.

Once the recovery slice lands (§13), the 24 h `CATALOG_REREGISTER_MS` path and the hourly `registrationDue()` retry go away in `buckets` mode; a failed registration is retried by the next boot or tick. Until then they stay, aimed at the bucket. `global` mode keeps today's behavior unchanged.

**The gate.** Unchanged rule: a named shard of a schema with `.e2ee()` tables commits nothing (mutation, scheduled mutation, import batch) before it is registered. In `buckets` mode `gatedOnCatalog()` reads `dir_registered`; a legacy `catalog_registered` alone does not open it, so a pre-flip `.e2ee()` shard registers in its bucket before its first commit under the new runtime (one bucket RPC per shard lifetime, usually a no-op upsert over its copied row). `openCatalogGate`, `catalogReadyForJobs`, `deferMutationJobs` and `importGate` register through §4.2. Failure behavior is unchanged: the waiting mutations resolve `Unavailable` (nothing written), due jobs wait `CATALOG_JOB_RETRY_MS`, imports answer `Unavailable`. A first `.e2ee()` mutation of a new shard costs **1 bucket RPC**, 0 singleton RPCs, plus the bucket's one-time occupy if it is the first of its kind there. A bucket that is down blocks first writes only for the new `.e2ee()` shards that map to it (1/N of them).

## 6. Readers

### 6.1 The merge

```
page(ranges, after, L):                          // ranges: one kind, several kinds, or all (admin)
  o = global:main.dirOccupancy(ranges, after, L) // 1 RPC: layout, n, incarnation, p, occupied buckets B,
                                                 //   legacy state, and (legacy ≠ retired) its first L+1 rows
  if o.layout = global: return o.page            // today's answer, same RPC
  S = B ∪ ({legacy} if o.legacy ≠ retired);  k = |B|;  λ = L / k
  m(s) = (s = legacy) ? L + 1 : min(L + 1, ⌈λ + 3√λ⌉ + 1)
  for s in S, ≤ 32 in flight: buf[s], more[s] = fetch(s, after, m(s))    // legacy: already in o
  heap = { s : buf[s] ≠ [] } ordered by head(buf[s])
  out = []
  loop:
    if heap = []: next = null; break
    s = heap.pop(); r = buf[s].shift(); pos[s] = r      // pos[s]: the last row s itself returned
    if buf[s] = [] and more[s]: buf[s], more[s] = await fetch(s, pos[s], m(s))   // refill before re-queuing
    if buf[s] ≠ []: heap.push(s)
    if out ≠ [] and r.key = last(out).key:              // dual-read duplicate (last(out): last row appended)
      last(out).registeredAt = MIN(last(out).registeredAt, r.registeredAt); continue
    if |out| = L: next = cursorOf(last(out)); break     // r is a distinct row that follows
    out.push(r)

fetch(s, after, m): dirPage(s, p, n, inc, ranges, after, m), up to 3 attempts (backoff 50, 200 ms), then throw
```
- **Order:** `(kind, key)` compared by Unicode code point, which is what SQLite's `BINARY` collation gives over UTF-8. JS `<` compares UTF-16 units and differs for astral characters, so the comparator is pinned by a test with astral and U+E000–U+FFFF keys. Kinds are ASCII. With `kinds=all` the order is the full shard name (today's `ORDER BY shard`); a bucket produces it natively by walking its kinds sorted by `kind + ":"` (a kind that is a prefix of another, `org`/`org2`, sorts after it), so callers never re-sort.
- **Same rows, same order, same `next` rule** as `listDirectory` (`next` iff a distinct row follows). Equal keys are consumed and merged before `next` is decided, so a duplicate at a page boundary cannot produce a `next` with nothing after it. A source refills from its own last returned row, never from `last(out)`. `ctx.shards.list` keeps the last key as cursor. `GET /api/_ember/shards` keeps `<kind index>.<key>`, and **reproduces today's kind-boundary quirk** (`admin-api.ts:704-718`): when a page fills exactly on the last row of kind *i* and *i + 1* < |kinds|, `next` = `"<i+1>."` even if no row follows. A test pins it. With `kinds=all` the cursor is the last shard name, and there is no quirk.
- **Retries, then all or nothing.** `dirPage` is a read, so retrying it is idempotent. After the third failed attempt the page fails: `ctx.shards.list` throws `Unavailable` (documented in contracts.md, simulated by `emberTest`, §12), the admin endpoint answers 503 `directory_unavailable`. With independent per-call success a = 0.9999, a page over k + 1 sources succeeds with probability a^(k+1) without retries (97.5% at k = 256, 66% at k = 4096) and ≈ 1 − (k + 1)(1 − a)³ with three attempts (1 − 2.6·10⁻¹⁰ at k = 256, 1 − 4·10⁻⁹ at k = 4096). Retries mask transient failures only; a bucket that is really down fails every page that merges it, by design.
- **Cost per page:** 1 (occupancy, with the legacy source's rows) + k + R refills (+ retries). The legacy source is fetched with `m = L + 1` because it holds a large share of the range; the buckets hold an equal expected share each (uniform hash), so with Poisson(λ) rows per bucket R = Σ_j k·P(X ≥ j·m):

  | k | L = 1000: m, R | L = 100: m, R | rows read (L = 1000) |
  |---|---|---|---|
  | 16 | 88, 0.02 | 15, 0.03 | 1.4k |
  | 64 | 29, 0.10 | 7, 0.08 | 1.9k |
  | 256 | 11, 0.61 | 4, 0.18 | 2.8k |
  | 1024 | 5, 3.4 | 3, 0.15 | 5.1k |
  | 4096 | 3, 8.3 | 2, 1.2 | 12.3k |

  A full pass over 100M shards at N = 256 = 100k pages × ~258 RPCs ≈ 26M bucket RPCs (≈ $4 of DO requests), against 100k RPCs today: that is the price of removing the singleton, paid only by scans.
- **Subrequests.** `fanOut` passes the remaining `o.limit` (≤ 1000) to each `list` page instead of always 1000 (`actions.ts:387`), and `m` follows that L. `fanOut` over S shards costs S + ⌈S/1000⌉ · (1 + k + R), with k the occupied buckets of the kind (k ≈ N(1 − e^(−S/N))). If DO RPCs count as subrequests (unverified, §14), the Paid default of 10,000 fits **S ≈ 9,660 at N = 32, 7,930 at N = 256, 4,900 at N = 1024, 3,000 at N = 4096**, against ≈ 9,990 today. Free (50) fits one page only with k ≤ 47, so even `fanOut({ limit: 5 })` over a large kind needs N ≤ 32 there. contracts.md "`ctx.shards`" documents the ceiling (slice 3). Before the default flip (slice 7), R18 settles the question: if DO RPCs count, the default flip picks N by plan (N = 32 on Free) or, when the plan is unknown, is skipped with a notice until `directory.buckets` is set explicitly. `concurrency` and the 32-in-flight bound keep within the 6-connection limit's queueing (it delays, it does not fail).

### 6.2 `ctx.shards`, admin and the CLI

- `ctx.shards.list(kind)` and `fanOut` keep their signatures, validation, `limit` bounds and order. `list("global")` now answers locally, without an RPC. Rows with `origin = registry` (§9) are excluded: `ctx.shards` lists what it lists today, shards that registered themselves. Admin listings include them in every form, so an older guard still sees them once D1 is frozen.
- `GET /api/_ember/shards` keeps its query, response and cursor. Level 20 adds:
  - `kinds=all`: every occupied kind, including kinds dropped from the schema and `origin = registry` rows, ordered by full shard name;
  - `lossy=ok` (§4.4);
  - `fields=report`: per row `schemaVersion, dbSize, lastWrite, reportedAt`;
  - `order=size&q=`: each bucket returns its top `limit` by the size index, filtered by `instr(lower(kind || ':' || key), lower(q))`, which matches today's case-insensitive `LIKE`; results merged by size;
  - `GET /api/_ember/shards/stats`: the per-kind counters, 1 + k RPCs;
  - `GET /api/_ember/shards/buckets?from=&limit=` (read-only, ≤ 64 buckets per call): per bucket rows, bytes, share of the 70% alert, rows at or above the current generation;
  - `GET /api/_ember/shards/migration` (§9): `legacy`, lossy, copy progress, quarantine count; `unknown` fields when `global:main` cannot be read;
  - capabilities `directory: { layout, n, protocol }`, taken from the secret (`global` when absent; `/migration` has `global:main`'s authoritative value) and the bundled constant with **no RPC** (today `/capabilities` makes no DO call, `admin-api.ts:324-337`, and stays that way).
- **Whole-catalog loads**, from slice 3 and in both modes (`restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight`, the guard, `--purge-audit`): the D1 `shards` rows ∪ the `kinds=all` stream, plus `global:main`, which the endpoint never lists. Against a runtime below level 20 they keep today's D1 ∪ per-kind directory reads.

### 6.3 The #203 guard

`directoryShards` keeps paging; the runtime makes each page complete or failed. `complete` holds when the D1 ∪ `kinds=all` list was read to the end, there is no `--shard` filter, nothing is `unchecked`, it is not `tooOld`, the directory is not lossy (registry and endpoint), the quarantine is empty (each quarantined row is listed as `unchecked`), and one of:
- **(a)** the environment's D1 rows are live (not frozen, §9): today's rule, D1 ∪ directory, valid in either mode; or
- **(b)** the version the guard pinned reports `layout = buckets`, and `/migration` reports `legacy ∈ { copied, retired }` reached by a D1 pass that ran after the freeze. Only then is the directory alone authoritative.

An unread directory, a failed page, a lossy directory or an unreadable `/migration` makes the guard not complete. With `--allow-e2ee-*` that is `E2eeCoverageError` (fail closed); without it, the existing warning. This keeps the r4734185124 fix (no directory read, not complete). The #203 coverage tests run unchanged against both modes.

## 7. Registry and D1

- **Rare per-shard reports.** `dirReport(p, n, inc, shard, seq, { schemaVersion, dbSize, lastWrite })` replaces `reportShard` in `buckets` mode. `seq` is a per-shard counter in meta; the bucket applies a report only when `seq > report_seq`, so a delayed older report never overwrites a newer one. It is sent once after each schema migration of the shard, and from the hourly tick only when `databaseSize ≥ 2 × reported` or `≤ reported / 4` (floor 1 MiB), at most once a day. It is fire-and-forget; meta `dir_report_due` is retried by the next boot or tick. Growth from 1 MiB to 10 GB costs ≤ 14 reports.
- **Per-bucket aggregates.** The counters (§2) are exact and incremental; there is no scan. A bucket whose counters changed arms its alarm for ≤ 1 h and then upserts one row `shard_buckets(project, env, incarnation, bucket, stats, at)`, keyed by all four; readers use the current incarnation. That table's DDL is created by the CLI registry and self-healed by the runtime, like `SHARDS_TABLE_DDL`. **D1 writes ≤ N per hour**, 0 for an idle environment, and no per-shard D1 write.
- **`ember destroy`** now deletes the environment's `shards`, `shards_frozen` and `shard_buckets` rows (today it keeps them, `destroy.ts:8`), so a recreated environment imports no dead shards.
- **Readers.**
  - `ember shards ls`: same columns and total. With an admin token and `layout = buckets`, it streams `kinds=all&fields=report` in the endpoint's order (= today's `ORDER BY shard`). SIZE and REPORTED are the last report (within 2×, then ¼); LAST WRITE is `max(reported, latest sampled mutation in Analytics Engine)` when `EMBER_METRICS` is configured. Approximate columns carry a `~`; `--json` lists them per row (`"approx": ["dbSize", "lastWrite", "reportedAt"]`). Without a token, or on a `global` runtime, it falls back to the D1 rows, labeled "registry snapshot", and prints how many shards it cannot show (from `/shards/stats` when reachable, else "unknown"). The MCP `shards` tool follows the same rules.
  - Counts by kind (deploy notes for Vectorize namespaces and `.replicated()` cost): `SUM` over `shard_buckets` of the current incarnation (≤ 1 h stale, advisory as today).
  - `ember deploy --wait`: also prints, per kind, "n of m registered shards on the new schema" from `/shards/stats`.
  - **Dashboard:** detects per environment through `capabilities.directory.layout` plus named features (`shards-report`, `shards-stats`, `shards-size`, `shards-buckets`), never by level alone. `global` environments keep the D1 queries. `buckets` environments get the env list, Cost and health (`bySchema`) from `shard_buckets` and `/shards/stats`; the Shards screen (top 500 by size, search debounced ≥ 300 ms) from `order=size&q=`; bucket sizes from `/shards/buckets`. `order=lastWrite` is dropped.
  - **"Sign out everywhere":** `POST /api/_ember/auth/revoke` gains runtime-picked targets. The runtime adds, to the shards the caller sends, the shards it derives from the user's claims (`<kind>:<value>` for every `fromAuth` kind), each only after a point lookup (`dirGet` on its bucket, or the legacy table) finds its row, so revoking never creates a shard. An older dashboard that sends frozen or empty D1 targets still cuts the derived shards.
- **What is O(1) per shard lifetime:** 1 registration; 1 announcement to `global:main` if its kind receives `.replicated()` tables when it first registers (§8); 1 last re-registration if it predates the migration. **Per restore of the shard:** 1 re-registration (a no-op upsert if its row exists) and, for a receiving kind, 1 `resync` announcement. **Per schema migration:** 1 report. **Per size doubling or quartering:** ≤ 1 report per day. **Per generation bump that covers its bucket:** 1 re-registration if active. **Periodic per shard: nothing.** **Periodic per bucket:** ≤ 1 D1 row per hour, only when changed.

## 8. Replication targets until #220

Today `registerShard` in `global:main` also creates the `_ember_bcast_targets` row (`snapshot = 1`), and `syncBroadcastTargets`/`resyncAllTargets` walk `_ember_shard_directory` (`replicated.ts:120-146`). Shards never compare replication versions themselves. In `buckets` mode:
- **Announcement, once per shard lifetime.** A shard whose kind receives `.replicated()` tables calls `global:main.announceTarget(shard)` (today's `registerShard` minus the directory insert) right after its first registration, and records `bcast_announced` in meta; after its own restore it calls `announceTarget(shard, { resync: true })` (today's rule). Nothing else triggers it: shards registered before the flip are already targets, and every change of the replicated set is covered by seeding. The call runs in the background and never gates a write. A new shard's announcement is not delayed (a delay would leave its replicated tables empty on its first request), so its rate is the sign-up rate of receiving kinds, exactly as today's first registration; #220 removes it.
- **Seeding (chosen over lazy announcement).** When the replicated set changes (a deploy; this includes turning tables back on after they were all turned off, since `syncBroadcastTargets` then forgets the stored version and the targets, `replicated.ts:120-131`), or after `global:main` is restored, `global:main`'s alarm walks the occupied buckets of the receiving kinds in pages of 1,000 (the §6.1 merge, cursor in meta) and inserts missing targets with `snapshot = 1`. It writes the stored version only when the walk finishes, so a crash resumes it. Known targets are handled as today. So an idle shard still finds its copy loaded when it wakes. The walk costs one scan of the receiving kinds per such event, ⌈S/1000⌉ · (1 + k + R) RPCs, off the hot path. Its per-target rows are #220's to remove.
- Kinds that receive nothing make no call. The #221 allowlist gains "replication target announcement (until #220)" and "directory occupancy (first contact)", and loses "first registration (until #218)". #220 deletes this section.

## 9. Migration without downtime

**Phases** (`legacy` in `global:main` meta, reported by `GET /api/_ember/shards/migration`):

1. **`global`:** today's behavior. Bucket code is present; in the shadow test mode (slice 2) it is also written.
2. **Flip.** All of these must hold, or the deploy skips the flip with a notice and the next eligible deploy flips:
   - the **built bundle declares bucket support**: the CLI reads the directory protocol from the resolved `@freecorps/ember-runtime` at build time, as it checks `authHasLazy` (`build.ts:55`). A new CLI building an older pinned runtime never flips;
   - the deployment is a 100% script PUT (not `--gradual`);
   - `global:main`'s record could be read (an older runtime's 404 means `global`; an error refuses the flip).

   Then `ember deploy` reserves the incarnation (§4.1), uploads the version with `EMBER_DIR_LAYOUT`, calls `POST /api/_ember/shards/migration { start, n, incarnation }` (`global:main` adopts the record into its sticky meta and records the incarnation it adopted, or answers with the one it already holds, which the CLI adopts), then records the registry columns. A crash between those steps is repaired by the next deploy's reconciliation. The flip **starts lossy** (`since = 1`, cleared only by `ack-loss`) when there is no registry, or when `global:main` shows any past restore (`restore:<nonce>` outcomes in meta or `undo:` bookmark rows): its legacy table may already miss rows that no source can bring back.
3. **`legacy = copying`.** Shards register in buckets. `global:main.registerShard`, still called by shards without the secret, awaits `dirRegister` and then acks (§4.2). `global:main`'s alarm runs the copy:
   - `_ember_shard_directory` by its `rowid` (the legacy table is a rowid table; the bucket table is `WITHOUT ROWID` and only written through `dirImport`), with `origin = legacy`;
   - then the **D1 phase**: the environment's D1 rows with `reported_at` ≥ the current Worker's creation time (recorded in `environments.worker_created_at` by the deploy that creates it; for existing Workers, the script's `created_on` from the Cloudflare API), adding report fields where the bucket row has none; a row that only D1 knows is inserted with `origin = registry`. Rows from before the Worker's creation belong to a destroyed environment and are never imported. From slice 6, each D1 batch is copied **and then moved** from `shards` to `shards_frozen` (every row of the environment is moved, imported or not), so D1 ∪ directory stays complete for older guards at every moment. Once the move finishes the environment is **frozen**, and one more D1 pass copies and moves whatever reached `shards` meanwhile;
   - in batches of ~25,600 rows (≈ 100 rows per RPC, ≈ N RPCs per batch, ~4 MB in memory), grouped by bucket into `dirImport` RPCs (same `MIN` upsert, never overwriting `origin = shard`), ≤ 32 in flight;
   - each cursor (legacy `rowid`, D1 `reported_at` watermark) advances in meta only after every RPC of the batch succeeded;
   - rows the catalog cannot hold (a D1 row for `global:main`, an unparseable name) go to `_ember_dir_quarantine`, are counted in `/migration`, never wedge the copy, and keep the guard from being complete (§6.3). Unknown (dropped) kinds are copied, and `kinds=all` lists them.
4. **`legacy = copied`.** Readers still merge the legacy table as an extra source until retirement. **Every** new-code boot of `global:main` checks `max(rowid) > cursor` and copies the tail, so rows written by old-code `global:main` instances (the seconds of a deploy, or an out-of-CLI rollback) come in; after a restore of `global:main` the D1 phase also re-runs (§4.6). `copied` enables guard rule (b) only once that post-freeze D1 pass finished (from slice 6).
5. **`legacy = retired`.** `ember deploy` calls `POST /api/_ember/shards/migration/finish` only when every active version reports bucket support **and** the sticky layout through its secret, and `legacy = copied`. `global:main` copies the tail, stops writing `_ember_shard_directory`, and readers drop the extra source. One release later the legacy rows are deleted: the transaction that starts the deletion bumps `global:main`'s `RUNTIME_SCHEMA` (pre-bucket code then refuses with `RuntimeSchemaTooNew` instead of serving an empty catalog), records the current `max(rowid)`, and resets the copy cursor to 0 (rowids restart once the table is empty). Rows at or below that mark are deleted in batches; any legacy row above it (a restore of `global:main` to an earlier bookmark brings old rows back) is copied, then deleted. After retirement, `global:main.registerShard` still forwards or refuses (§4.2).

**Legacy shards.** A shard with `catalog_registered` and no `dir_registered` re-registers once on its first activity under the new runtime. An `.e2ee()` shard does it before its first commit (§5). Any other shard does it after a delay of `hash(name) mod 24 h` persisted as `dir_rereg_at`; this replays today's daily re-registration one last time, which recovers shards whose `global:main` row an earlier restore lost.

**Gradual deploys.** A Durable Object runs one version for the whole of a gradual deployment (§14). While `layout = buckets`, `ember deploy` refuses `--gradual` whenever the active and new versions differ in bucket support or in directory protocol, in either direction (each active version's `directory.protocol` comes from its pinned capabilities; none = no bucket support). A gradual split made outside the CLI is covered by negotiation (§4.1): mixed versions use the common protocol, and only a protocol below `P_FLOOR` fails, loudly.

**Older runtimes and CLIs.** A pinned old-version shard keeps calling `global:main.registerShard` (forwarded) and upserting D1 (copied; after the freeze those rows appear in `shards` again, which the new CLI reads and the next D1 pass copies). Old runtimes never address a bucket. App shards gain only meta keys. Older CLIs: their whole-catalog commands read only D1 `shards`, so once the environment is frozen `restore --all`, `migrations --all` and `e2ee migrate --all` stop ("the registry catalog lists no shards", `restore.ts:352`, `migrations.ts:139`, `e2ee.ts:225`) instead of acting on a partial list, and `export --all` writes and reports an export of 0 shards; while the move runs (minutes for 10M rows) they see a shrinking list. Older dashboards show no shards for a frozen environment. The release note states this and the minimum CLI and dashboard versions. An older CLI's guard reads D1 (shrinking) ∪ the merged endpoint (complete, or 503 when lossy).

**Rollback to a runtime older than the flip release.** `ember deploy` refuses it before retirement without `--allow-directory-rollback`, and always after retirement. With the flag, old code sees only legacy rows: `ctx.shards` misses shards created since the flip, old guards may call themselves complete without them (those shards never record the arm token and keep refusing: fail closed), and shards register in `global:main` again. On roll-forward, the boot check copies them. A rollback done outside the CLI (the Cloudflare dashboard) has the same effect and the same repair; after the legacy rows are deleted it fails loudly (`RuntimeSchemaTooNew`).

**Embedded runtimes** (no CLI, no registry): `global` mode, supported indefinitely and never broken by retirement. To opt in, an operator binds `SYSTEM` and sets the secret `EMBER_DIR_LAYOUT` (and later `EMBER_DIR_GEN`) by hand, as documented in contracts.md "Embedding the runtime". Absent `EMBER_DIR_GEN` = generation 0.

**`ember dev` and `emberTest`.** `ember dev` runs the layout `ember.json` asks for (`global` by default). With `directory: { layout: "buckets" }` it passes `EMBER_DIR_LAYOUT = buckets:<n>:dev` as a binding (not through `.dev.vars`, which drops `EMBER_*`), flips the persisted `.ember` state once with the same copy, and refuses to go back to `global` without `ember dev --reset`. `emberTest` keeps one in-memory catalog with the pinned comparator, real `registeredAt` and `limit` validation; `t.directory.failNext(n)` makes the next n catalog reads throw `Unavailable`, so apps can test that path (slice 3).

## 10. Failure analysis

| Event | Outcome |
|---|---|
| Shard crashes before `dirRegister`, or after it but before its meta write | Next boot registers again; the upsert is a no-op (`MIN`). Gated writes never committed. |
| Bucket crashes inside a transaction | Rolled back; the caller retries (gate: `Unavailable`). |
| Bucket unavailable | Its new `.e2ee()` shards refuse first writes (1/N); every page over an occupied source fails after its retries; the guard is not complete. Other buckets unaffected. |
| Bucket overloaded | Answers `retry-after`; re-registrations move their `dir_rereg_at`; pages retry, then fail. |
| Bucket loses rows (bug, incident) | Unknown to the system until an operator runs `reregister`. Then: lossy (guard and archive scrub incomplete), active shards re-register within W, idle ones at their next activity, `ack-loss` by the operator after W. |
| Registration races the copy or a forward | Same commutative upsert; final row = `MIN(registered_at)`, `origin = shard`. |
| Copy crashes mid-batch | Cursor not advanced; the batch is re-sent; idempotent. |
| Bucket crashes between `dirOccupy` and its row | Occupied empty bucket; readers merge it (empty). |
| Two deploys flip at once | The incarnation compare-and-set picks one; the other adopts it. |
| `global:main` unreadable at a flip | Flip skipped with a notice. |
| Secret absent, older than the registry, or not acked | Registration through `global:main` (forwarded); lower generation ignored; layout sticky; readers unaffected (§4.2). |
| Mixed versions (a gradual split outside the CLI) | Common protocol; below `P_FLOOR`, loud refusal. Never a silent misroute. |
| Old-code `global:main` accepts a registration after the flip | Legacy row; merged by readers and copied at the next new-code boot. |
| Restore of `global:main` | Facts carried (journal and finish info) and re-read from the registry; occupancy rebuilt; readers merge all buckets meanwhile; copy cursors roll back and re-copy (idempotent); targets reseeded (§4.6). |
| Restore of an app shard | Meta rolls back: it re-registers if the bookmark predates its registration (no-op upsert); a replica target re-announces with `resync`. |
| `SYSTEM` absent or down | Restore window covered by the registry's `dir_restoring`, else unprotected (embedded, documented); System down = pending unanswered = all buckets, lossy unknown. |
| `ember destroy`, then recreate | Worker, DOs and secrets gone; registry `dir_*`, `shards`, `shards_frozen`, `shard_buckets` rows deleted; new incarnation; no dead shard imported. |

## 11. Invariants

- **I1 (coverage):** a shard that committed a write under a `.e2ee()` schema has a row in its bucket, or in the legacy table while `legacy ≠ retired`, unless a loss happened after it registered (or before the flip), the lossy mark covers it (`since > acked`), and it has not re-registered since. Once that loss is acked, the shard is exempt until its next activity, which re-registers it before its next commit.
- **I2 (reads):** a page either fails, or contains every row acked before its occupancy read, plus some subset of the rows acked during the page's window (from the occupancy read to its last source answer), sorted and deduplicated; nothing that was never registered appears. `next` is non-null iff a distinct row follows (admin: plus the reproduced kind-boundary rule).
- **I3 (routing):** every writer and reader of an environment uses the same N, incarnation and hash, and a common protocol ≥ `P_FLOOR`; a mismatch is an error or a forward, never a silent misroute.
- **I4 (no singleton):** with the secret present and acked, a shard's boot, first write, due jobs and steady state make 0 RPCs to `global:main`, `System` or `Auth`. Two exceptions: `announceTarget` for new shards of kinds receiving `.replicated()` tables (until #220), and a bucket's first-contact `dirOccupy`.
- **I5 (cost):** nothing in the catalog or registry is periodic per shard; per-bucket periodic work is ≤ 1 D1 row per hour.
- **I6 (occupancy):** a row in bucket b for group g ⇒ `(g, b)` is in `global:main`'s occupancy, or occupancy is `rebuilding` and readers merge every bucket.
- **I7 (stickiness):** within an incarnation, layout never leaves `buckets`; N never changes; generation, `since`, `acked` and `legacy` never decrease in any store after reconciliation.
- **I8 (archive scrub):** the audit-archive scrub runs only when no loss is unacked and no acked loss postdates the oldest archived batch, unless `--accept-directory-loss`.

## 12. Test plan

| #218 acceptance criterion | Test |
|---|---|
| 10k shards booted → 0 RPCs to `global:main`, spread across every bucket | `packages/runtime/test/directory.test.ts` (workerd, secret present, no `.replicated()`): boot 10k named shards (non-`.e2ee()` and `.e2ee()`). #221 counters: shard-originated `global = 0`; bucket-originated `dirOccupy` = exactly one per occupied bucket (allowlisted). A second boot round → 0 everywhere. Spread, for each of 8 seeded name sets: every bucket holds 8..83 shards (Binomial(10⁴, 1/256) quantiles at ≈ 5·10⁻¹⁰ per bucket and side, so a uniform hash fails any of the 8 sets with probability < 2·10⁻⁶). |
| A registered shard booted daily for 30 simulated days → 0 directory RPCs; exactly 1 after a bump | Injected clock, recovery slice: 30 boots → `dir = 0`. Raise `EMBER_DIR_GEN` for its bucket → exactly 1 `dirRegister`, at `dir_rereg_at`, including when the shard only lives for one short boot (the alarm fires it); a `retry-after` moves it. A lower value → 0. |
| First `.e2ee()` mutation of a new shard = 1 bucket RPC | `examples/e2ee` workerd, kind already occupied: `dir = 1`, `global = 0`. With the bucket failing, the mutation resolves `Unavailable` and nothing is committed. With the secret absent or carrying another incarnation: `global = 1` (forward), counted under the absent-secret case. A pre-flip `.e2ee()` shard: 1 `dirRegister` before its first commit. |
| D1 writes per hour ≤ N + kinds, independent of shard count | Fake D1: 10k shards active for 3 simulated hours (sizes doubling on some, reports reordered) → ≤ 256 `shard_buckets` writes per hour, 0 `shards` writes, no full-table read in buckets (statement log), the newest report kept. |
| `ctx.shards.list` over 5k shards = the same sequence as today | 5k names (ASCII, astral, U+E000–U+FFFF, kind-prefix pairs like `org`/`org2`) in a legacy `global:main` and in buckets, with overlaps (dual-read), plus `origin = registry` rows (never listed). For every `limit` in {1, 7, 100, 1000} and every cursor from the legacy run: identical `shards` and `next`. Same for `GET /api/_ember/shards` across kinds, including the kind-boundary page, and `kinds=all` against `ORDER BY shard`. `emberTest` uses the same comparator. Read-after-write: register, then list → present. |
| #203 coverage tests pass | CLI guard tests and the e2ee workerd coverage tests unchanged, plus: a failing bucket → not `complete`; lossy → not `complete` until `ack-loss`; old CLI + lossy → 503 → not `complete`; a quarantined row → `unchecked`; rule (b) only with `layout = buckets`, `legacy ≥ copied` after the freeze; an older CLI against a frozen environment → "registry catalog lists no shards". |

Plus: merge property test (random contents, `m` down to 1 to force refills, duplicates at boundaries, injected transient and permanent failures) against a sorted array; `fanOut({ limit })` RPC counts; hash vectors; layout, incarnation and protocol mismatch (forward, negotiation, `P_FLOOR` refusal); the incarnation race; the gradual refusal both ways; the build-marker check against an older pinned runtime; copy crash/resume, D1 `worker_created_at` filter and quarantine; bucket PITR refusal; `global:main` restore with and without `SYSTEM` (facts carried, registry re-read, occupancy rebuilt with a concurrent `dirOccupy`, the pending window); `--purge-audit` refused while lossy and after a late ack; `reregister` resume and refusal when the latest upload is not deployed; `ack-loss` before W; `destroy` deleting D1 rows; `kinds=all` with a dropped kind; revoke targets only after a found row; capabilities with no DO call; dashboard and CLI against level 19 and level 20 runtimes in both modes; `ember dev` flip and `emberTest` `failNext`.

**Exhaustive small-scope model** (`packages/runtime/test/directory-model.test.ts`, Node, pure state machine, like e2ee's `review2` property test).
- **Actors:**
  - shards S1 (`.e2ee()`) and S2, both in bucket b0;
  - a legacy row L3 that routes to b1 (a pre-flip shard, idle), and a pre-flip `.e2ee()` shard L4 with no legacy row (lost to a restore) and a D1 row only;
  - buckets b0 and b1;
  - `global:main`, running old or new code, with its legacy table (rowids reused after deletion);
  - D1: `shards`, `shards_frozen`, the `dir_*` columns, `worker_created_at`;
  - the secret, present, absent, or with another incarnation;
  - the copy job (legacy phase, D1 phase, move);
  - two runtime versions with different `p`, each DO pinned to one (a gradual split or a flagged rollback);
  - a reader with `m = 1` (refills) and a guard, each pinned to a version;
  - the System journal, present, absent or down;
  - two CLIs: deploys racing the incarnation, `reregister` (resumable), `ack-loss`, and a `--purge-audit` run.
- **Steps** (each a DO transaction, a D1 statement or one RPC delivery; awaits are separate steps):
  - registration send / occupy / land / meta write; forward through `global:main`;
  - gated write commit;
  - copy batch (per-bucket RPC, cursor write), D1 batch copy and move;
  - bucket row loss;
  - generation bump steps, lossy mark, ack;
  - `dir_rereg_at` firing, `retry-after`;
  - `dirReport` send and delivery, reordered;
  - `global:main` restore (prepare / restart / pending check / finish / registry re-read) and each `dirKinds` of the rebuild;
  - version change of `global:main` or of a reader;
  - a crash of any actor between any two steps;
  - reader and guard page start, each source fetch and refill, page end;
  - retirement and legacy deletion.
- **Checked after every step:**
  - I1 with its lossy carve-out; I2 against the page window; I3, I6, I7, I8;
  - guard `complete` ⇒ every shard registered before the guard started is in its set;
  - a shard applies a relaxed `.e2ee()` plan only if it recorded the arm token;
  - the purge scrub never runs while a shard with plaintext audit rows is outside its set, unless loss was accepted;
  - the stored report of a shard is its newest;
  - retirement is reachable only after the copy passed every legacy row and every version runs new code.
- **Reductions:**
  - states memoized by a canonical hash (sets sorted, clock abstracted to event order, `dir_rereg_at` to armed or fired);
  - ≤ 1 message in flight per actor;
  - DO transactions atomic (single-threaded DO), so interleavings happen only at await points;
  - a scenario budget instead of a raw depth: ≤ 2 crashes, ≤ 1 restore of `global:main`, ≤ 1 bucket loss, ≤ 1 bump, ≤ 1 version change each way, ≤ 2 pages per reader, ≤ 1 deploy race.
- **Size.** Rough estimate: ~20 actors with 2–6 local states each, cut by the scenario budget and canonical hashing to about 10⁶–10⁷ reachable states; at the ~10⁵ states/s a pure JS checker reaches, that is 10 s to a few minutes. Slice 1 measures it on a skeleton (actors and steps, I3 only) before the rest is written. The test prints its state count and must finish in < 2 min in the runtime CI row; past that, the budget splits into scenario files run in parallel. The budget is never cut silently.

## 13. PR slicing

Each slice < ~1,500 non-test lines. `main` is releasable after each. Behavior is opt-in until slice 7, and `global` mode is unchanged throughout. The 24 h re-registration path stays in `buckets` mode until slice 5 lands its replacement, so no slice drops self-healing before the recovery tools exist.

1. **Keyspace core:** hash + `bucketOf` in `packages/server` (vectors); bucket role on `Shard` (`dirRegister`, `dirPage`, `dirGet`, `dirImport`, `dirKinds`, protocol negotiation, layout checks, the `ctx.id` fallback, PITR refusal, tables and counters); `global:main` occupancy and layout meta (`dirOccupy`, `dirOccupancy`, rebuild); `dirStub` and a `dir` counter next to #221's; the model skeleton and its state count. PLAN §18 gains remote test R18 (§14). No caller.
2. **Shadow registration and copy** (test flag only, not user-reachable): shards register in the bucket **and then** in `global:main` (dual write; the gate requires both), so the legacy table stays complete for every existing reader. Copy job (legacy and D1 phases, `origin`, quarantine); `/shards/migration`.
3. **Readers:** merge with occupancy, refills and retries; `ctx.shards` (`list("global")` local, `origin = registry` excluded, `fanOut` limit, `Unavailable` and the S ceiling documented); admin `kinds=all`, `lossy=ok`, capabilities `directory` (no RPC); guard rules; whole-catalog loads as D1 ∪ `kinds=all` in both modes; `emberTest` comparator and `failNext`. In `global` mode everything still reads legacy; tests run the merge in shadow mode.
4. **Flip (opt-in, `ember.json` `directory: { layout: "buckets" }`, experimental):**
   - build marker, 100%-only flip, `--gradual` refusal on a bucket-support or protocol difference;
   - secret `EMBER_DIR_LAYOUT`, sticky meta and reconciliation, incarnation compare-and-set and ack, reserved names, `dir_*` reset and D1 row deletion on create/destroy, `worker_created_at`;
   - `global:main` forward-or-refuse; legacy write dropped in `buckets` mode; the `.e2ee()` legacy gate;
   - lossy mark (flip-time lossy, 503 `directory_lossy`, `ack-loss`) and the `--purge-audit` refusal;
   - `global:main` restore safety (§4.6); buckets excluded from `restore --all`; `--allow-directory-rollback`;
   - `announceTarget` and target seeding (§8);
   - 24 h re-registration and per-shard D1 upserts **kept**.

   Must follow slice 3 (readers) and R18.
5. **Recovery:** `EMBER_DIR_GEN`, W, `dir_rereg_at`, `retry-after`, resumable `ember shards reregister`, `ack-loss` timing, `/shards/buckets`; the 24 h path removed in `buckets` mode. Opt-in stops being experimental.
6. **Registry:** `dirReport` with hysteresis and `seq`, `shard_buckets` with incarnation, the D1 move to `shards_frozen` (freeze), guard rule (b), `ember shards ls` and MCP with fallback, deploy notes, `--wait`, admin level 20 (`fields=report`, `order=size`, `stats`), runtime-picked revoke targets. Dashboard screens in **6b**.
7. **Default flip:** new environments at creation, existing ones at their next eligible deploy, N chosen per plan from R18 (§6.1); #221 allowlist update; PLAN §5, D4 (System no longer "catalog") and contracts.md rewritten.
8. **Retirement** (a later release): `migration/finish`, dual-read removed; one release after, legacy rows deleted with the `RUNTIME_SCHEMA` bump.

Not a #218 slice: the shard-side audit-archive defense (§4.4), filed as an e2ee/audit follow-up.

**Compatibility.** Existing data is copied, never rewritten in place, and `registeredAt` is preserved. Clients (web, RN, offline adapters) are unaffected: the catalog never reaches a client and no wire format changes. Older CLIs and dashboards keep working against the admin contract until the freeze, then fail closed (§9). Apps need no code change.

## 14. Platform facts

| Fact | Status | Where it matters | Measured by |
|---|---|---|---|
| `ctx.id.name` is set inside a DO reached through `idFromName` (undefined through `idFromString`, `newUniqueId`, names > 1,024 bytes, and alarms created before 2026-03-15) | **Verified:** developers.cloudflare.com/durable-objects/api/id/. Not yet checked across user compatibility dates, the CLI's pinned Miniflare and `vitest-pool-workers` | C1 (role default app; `idFromName("_dir:" + b).equals(ctx.id)` fallback on bucket RPCs) | R18, slice 1 test |
| A Durable Object runs one version for the whole of a gradual deployment | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/ (Durable Objects section) | §9 gradual refusal, §4.1 negotiation | — |
| Subrequest limit: Free 50, Paid 10,000 (configurable up to 10M through `limits`) | **Verified:** developers.cloudflare.com/workers/platform/limits/ | §6.1 budget | — |
| DO RPC / stub calls count as subrequests | **Assumption** (not stated; the page defines a subrequest as "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1"). The design budgets as if they count. | §6.1, N per plan | R18, before slice 4 |
| DO RPC counts against the 6 simultaneous connections | **Assumption** (DO calls are not in the page's list). If they count, they queue (latency only). | §6.1 concurrency | R18 |
| A version captures its bindings; changing a secret creates a version; `wrangler secret put` deploys it immediately | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/ and …/configuration/secrets/ | §4.3 (a bump is a new version) | — |
| Whether the secrets API builds the new version on the latest upload or on the deployed version | **Unknown**; the design avoids it (`reregister` uploads from the deployed version) | §4.3 | — |
| A rollback (or gradual split) serves the old version's secret values, or none | **Assumption**, consistent with the above but not stated (the rollbacks page only says resources are unchanged). The design is safe either way: absent → §4.2; lower → ignored. | §4.2, §4.3 | R18 |
| Uploads with `keep_bindings: ["secret_text"]` keep existing secrets | **Relied on in production** (`EMBER_AUTH_SECRET`, `EMBER_E2EE_SEEN`); the API reference text was not confirmed | §4.1 | R18 |
| A plain var with a secret's name deletes the secret | **Verified:** developers.cloudflare.com/workers/configuration/secrets/ | §4.1 (reserved names) | — |

**R18** (new row in PLAN §18, run on a disposable Worker): an action making 60 and 10,100 DO RPCs on Free and Paid; 64 concurrent DO RPCs timed against 6; a secret set, then a rollback and a gradual split to a version without it, reading the secret from both; an upload with `keep_bindings`; `ctx.id.name` in a DO under the oldest and newest supported compatibility dates, the CLI's Miniflare and `vitest-pool-workers`; whether `idFromName` and DO SQLite merge two names differing only in lone surrogates, and what the legacy table stores for them.

## 15. Open questions

- **Q1** Keyed hash (SipHash with a per-environment secret recorded like N) against adversarial shard names? It costs one more value that must never change. This note says no.
- **Q2** How does slice 7 learn the account's plan (the Cloudflare subscriptions API, or an explicit `directory.buckets` required when R18 shows DO RPCs count)? Decided with R18's result.
- **Q3** #249: bounded reactive projection in `global:main` versus the bucketed `proj` namespace for its operator console. This is #249's decision (§3).
- **Q4** Should target seeding (§8) be skipped when #220 lands in the same release as the default flip?

## Appendix A: review resolutions

### Round 1

Manager decisions M1–M10 plus reviews B (correctness) and C (compatibility).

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
| B9 re-registration load at 1B saturates a bucket | No restore storms; bump window W sized at ≤ 100/s per bucket | §4.3 |
| B10 model misses windows, versions, clocks; depth not CI-feasible | Model redone with those actors, I1 carve-out, I2 window, reductions and a scenario budget | §11, §12 |
| B11 random delay per boot never fires for short-lived shards | Absolute `dir_rereg_at` in meta + alarm | §4.3 |
| B12 merge boundary duplicate, MIN, admin quirk, R | Duplicates merged before `next`; MIN into `last(out)`; quirk reproduced and pinned; R recomputed | §6.1 |
| B13 cache TTLs, cache poisoning, head contention | Removed (no Cache API, no head) | — |
| B14 hourly scan, report oscillation, copy batch, subrequests, spread flake | Incremental counters; hysteresis 2× / ¼ / daily; ~25,600-row batches; budget formula; binomial quantiles over 8 seeded sets | §2, §6.1, §7, §9, §12 |
| B15 `list("global")` is an RPC today | Stated; now answered locally | §1, §6.2 |
| C1 layout in plain vars erased by old CLI, rollback, user vars | Sticky record in `global:main`, secrets, reserved names, absent-secret path | §4.1, §4.2 |
| C2 `destroy` leaves a stale R2 head | No head; incarnation and `dir_*` reset on destroy and first deploy | §4.1 |
| C3 R2 mandatory for every environment | No R2 use at all | — |
| C4 `--all` commands drop `global:main` and dropped kinds | CLI prepends `global:main`; `kinds=all` | §6.2 |
| C5 CLI switches loads before the copy finished | Superseded in round 2 (N11): D1 ∪ `kinds=all` in both modes | §6.2 |
| C6 slice 2 registers where readers do not read | Shadow slice dual-writes (bucket, then legacy); flip needs the readers slice | §13 |
| C7 gradual flip; old buckets lack new RPCs | 100%-only flip; protocol version, negotiated in round 2 | §4.1, §9 |
| C8 embedded envs: first write sets N; head-only legacy; retirement breaks them | Buckets take N from `global:main`; `global` mode supported indefinitely | §4.1, §9 |
| C9 dashboard detection, revoke targets empty, lastWrite, search case, health | Per-env layout + named features; runtime-picked revoke targets; `lower()`; `bySchema` | §6.2, §7 |
| C10 256 RPCs per page regardless of size | Occupancy: 1 + k + R; lazy buckets in `ember dev`; `Unavailable` documented and in `emberTest` | §4.5, §6.1 |
| C11 §3 forbids #249's reactive projection | Rule narrowed to unbounded sets, reworded as a recommendation in round 2 | §3 |
| C12 gidx route key on physical name; budget; flags apps | Stable index id + format byte; watermarks counted; flags caveat in Goal | Goal, §2, §3 |
| C13 replicated tables lazy for idle shards | Seeding by walking occupied buckets (chosen, justified) | §8 |
| C14 old CLIs ignore `lossy` | 503 `directory_lossy` unless `lossy=ok` | §4.4 |
| C15 copy wedges on invalid legacy rows | Quarantine + count; lone surrogates canonicalized instead (round 2, D11) | §2, §9 |
| C16 `shards ls` credentials and MCP | D1 fallback labeled; approximate columns marked; MCP follows | §7 |
| C17 relaxed complete only with `buckets` | Rule (b) | §6.3 |
| C18 location hints receive bucket names | `dirStub` never uses a hint | C1 |
| C19 `emberTest` UTF-16 sort, limits, `registeredAt` 0 | Pinned comparator, limit validation and creation time in slice 3 | §9, §12, §13 |
| C20 nits (`list("global")`, D4, "as today", deleting registry rows) | Fixed; D4 updated in slice 7; rows frozen | §1, §3, §7, §13 |

### Round 2

Manager decisions N1–N16 plus reviews E (correctness) and D (compatibility), on b01ebefe.

| Finding | Resolution | Section |
|---|---|---|
| E1 a missing shard is a safety hole for `--purge-audit` | N1: safety sentence rewritten; CLI refuses the scrub while lossy or after a late ack unless `--accept-directory-loss`; I8; shard-side defense filed as a follow-up | §4.4, §11, §13 |
| E2 rule (b) trusts the directory despite rows lost before the flip | N9: the flip starts lossy without a registry or after any past `global:main` restore; rule (b) only after a post-freeze D1 pass | §6.3, §9 |
| E3 boot check misses rows after legacy deletion and after a post-flip restore | N9: cursor reset in the deleting transaction; later legacy rows copied then deleted; D1 phase re-run after a restore | §4.6, §9 |
| E4 protocol bump + gradual → outage | N2: negotiation; `--gradual` refused on a protocol or bucket-support difference | §4.1, §9 |
| E5 legacy source fetched with m = 10 → ~100 refills per page | N7: legacy `m = L + 1`, buckets by expected share | §6.1 |
| E6 W sized from the damaged bucket's own counters | N8: W from the max of bucket counters, D1 row and registry total / N, never decreasing; `retry-after` | §4.3 |
| E7 `announceTarget` on every replicated-set change | N6: once per shard lifetime + restore resync; seeding covers every set change | §8 |
| E8 concurrent deploys mint different incarnations; unreadable `global:main` | N3: compare-and-set reservation; flip refused when unreadable; secret trusted only once acked | §4.1, §4.2, §9 |
| E9 occupancy rebuild "unioned" unspecified | N5: insert-only, `dirOccupy` keeps inserting, cleared after all N answers started after the flag | §4.5 |
| E10 5 s occupancy cache breaks read-after-write | N4: no cache anywhere | §4.5 |
| E11 I2 "union at some instant" cannot hold | N4: I2 restated | §11 |
| E12 `dirFacts` lose writes after prepare; `legacy` not carried; no-`SYSTEM` undefined | N12: `legacy` carried by max; registry re-read after finish; finish info carries facts; no-`SYSTEM` path stated | §4.6 |
| E13 secret bump resets DOs; secrets API base version; races | N13: upload from the deployed version, refusal unless latest = deployed, re-check, DO reset documented | §4.3 |
| E14 `ack-loss` without progress, early-ack guard or resumability | N13: per-bucket gen counts, refusal before W unless `--force`, resumable `reregister` | §4.3, §4.4 |
| E15 `destroy` keeps D1 rows; recreated env imports dead shards | N10: destroy deletes them; copy filtered by Worker creation; `origin = registry` hidden from `ctx.shards` | §7, §9 |
| E16 quarantined `.e2ee()` shard in no source | N14: quarantine listed as `unchecked`, guard not complete | §6.3, §9 |
| E17 all-or-nothing availability a^(k+1) | N7: three attempts per source; availability stated | §6.1 |
| E18 `dirReport` can be overwritten by an older one | N14: per-shard `seq` | §7 |
| E19 slice 4 drops the 24 h path before recovery exists | N15: 24 h path kept until slice 5 | §5, §13 |
| E20 model omissions; "< 2 min" without an estimate | N16: actors and steps added; 10⁶–10⁷ estimate, measured in slice 1 | §12 |
| E21 R values L-dependent; N = 4096 unanalyzed | N7: R table for k up to 4096 and two L; S ceilings per N | §6.1 |
| E22 `shard_buckets` lacks incarnation | N10: keyed by `(project, env, incarnation, bucket)` | §7 |
| D1 flip decided by the CLI, not the bundled runtime | N2/N3: build-time marker, 100% only, incarnation acked before shards trust the secret | §4.2, §9 |
| D2 freezing D1 makes older CLIs' `--all` silently partial; §1 premise wrong | N11: §1 corrected; D1 ∪ `kinds=all` in both modes from slice 3; freeze moves rows to `shards_frozen` | §1, §6.2, §9 |
| D3 protocol bump in a later gradual deploy → outage | N2: negotiation, capabilities `directory.protocol`, gradual refusal | §4.1, §9 |
| D4 copy imports D1-only rows of destroyed envs | N10: Worker-creation filter, `origin = registry`, destroy deletes D1 rows | §7, §9 |
| D5 announcement storm in flags apps | N6 | §8 |
| D6 `fanOut` always lists 1000; Free plan; slice 7 with Q2 open | N7: remaining limit passed; S ceiling in contracts; N per plan settled by R18 before slice 7 | §6.1, §13 |
| D7 occupancy cache breaks "registered ⇒ listed" | N4 | §4.5 |
| D8 capabilities would depend on `global:main` | N14: layout/protocol with no RPC; `legacy`/lossy in `/migration`, `unknown` on failure | §6.2 |
| D9 older dashboards show false "behind" | N11: rows leave `shards` at the freeze; older dashboards show no shards (release note) | §9 |
| D10 `shard_buckets` without incarnation | N10 | §7 |
| D11 tightening `isValidShardName` changes routing | N14: validation unchanged; only the catalog key canonicalized; R18 checks merging | §2, §14 |
| D12 `shards ls` credentials, silent omissions, contradictory ordering | N11: `kinds=all` natively by name; `--json` approximate fields; fallback prints the missing count | §6.1, §7 |
| D13 derived revoke targets create shards | N14: point lookup first | §7 |
| D14 no `SYSTEM` → pending check never answers | N12 | §4.6 |
| D15 slice order drops the 24 h path early | N15 | §13 |
| D16 `legacy` not carried by a restore | N12 | §4.6 |
| D17 out-of-CLI rollback after retirement serves an empty catalog | N9: `RUNTIME_SCHEMA` bump when legacy rows are deleted | §9 |
| D18 `ember dev` and `emberTest` unspecified | N14: specified (`buckets:<n>:dev` binding, `--reset`, `failNext`) | §9 |
| D19 `ctx.id.name` across compat dates and tooling | N14: default app role + `equals` fallback; R18 checks | C1, §14 |
| D20 `reregister` restarts every DO; deploys the latest upload | N13 | §4.3 |
| D21 §3 misquotes #249 | N14: reworded as a recommendation | §3 |
| D22 I7 vs destroy; new `global:main` tables; no bucket-size view | I7 "within an incarnation"; tables stated, no bump needed; `/shards/buckets` | §4.1, §6.2, §11 |
| Remote test named R9 (PLAN §18 has R9) | Renamed R18 | §13, §14 |
