# Shard catalog: a bucketed directory (#218)

> **Status:** design, not implemented. Part of epic #250 (Hyperscale 0). Supersedes, once its slices land, the "Targets = catalog" paragraph of contracts.md "Replicated tables", the "Shard catalog" bullet of contracts.md "Telemetry, registry, and dashboard", and the catalog parts of "`ctx.shards`", "Deploy: … `ember shards`", "Dashboard", "PITR / `ember restore`", "Embedding the runtime in an existing Worker" and "E2EE: migrations" (#203). Until then contracts.md describes the code. Review rounds 1–3 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions) (revision 3: [Round 3](#round-3)).
>
> **Goal:** in the `buckets` layout, the catalog and registry cost O(1) per shard lifetime, nothing is periodic per shard, no singleton is on the path of a shard's first write (PLAN D16), and 100M (and 1B) shards fit. **New environments** use the `buckets` layout by default; **existing environments** keep today's `global` layout until they opt in (§9.1). The #218 acceptance criteria are measured on the `buckets` layout. `ctx.shards.list/fanOut` keep shape, order and cursor; `ember shards ls` keeps its columns. Three stated exceptions:
> - **Replication targets stay in `global:main` until #220.** A new shard whose kind receives `.replicated()` tables (including every app using `@freecorps/ember-flags`) announces itself once to `global:main`, and `global:main` keeps one `_ember_bcast_targets` row per receiving shard (≈ 90 B): 100M receiving shards ≈ 9 GB, above `global:main`'s 7 GB alert, so until #220 replaces broadcast targets with snapshot pulls the 100M goal holds only for receiving kinds up to ≈ 70M shards, and every replicated write still fans out per target (§8). The "0 RPCs to `global:main`" criterion is measured on a schema without `.replicated()` tables.
> - **A documented `fanOut` limit change.** If Durable Object RPCs count as subrequests (R18), a page of `ctx.shards` costs 1 + k + R subrequests instead of 1, so one `fanOut` over a kind that occupies every bucket fits ≈ 9,660 shards on Paid (≈ 9,990 today) and ≈ 17 on Free (≈ 49 today) at the default N = 32 (§6.1). This is a DX regression, stated in contracts.md "`ctx.shards`" and in the release notes. Existing environments see it only after they opt in.
> - **Older CLIs and dashboards stop working on a bucketed environment's whole-catalog commands** (they fail closed, §9.4); the release notes give the minimum versions.

## 0. Decisions

| # | Decision |
|---|---|
| C1 | **Buckets are `Shard` instances** named `_dir:<b>` (`b` = 0..N−1, decimal, unpadded). D4 is unchanged (no new DO class). `_dir` cannot be an app kind (`isValidShardName` requires a kind starting with a letter), so the Worker, `ctx.onShard`, `fanOut` and **every** admin endpoint refuse the name, PITR endpoints included. The runtime reaches a bucket only through `dirStub(env, b)`, which always uses `idFromName` and never a location hint. The bucket role is **persisted before anything else runs** and never inferred twice (§2.1): a bucket never creates an app engine, runs no DDL, migration or bookmark, and pre-bucket code refuses to boot it. |
| C2 | **`b = murmur3_x86_32(utf8(routeKey), seed 0) mod N`**: pure integer JS (`Math.imul`), synchronous (usable inside mutations, which #248 needs), in `packages/server`, with SMHasher reference vectors pinned in tests. Catalog `routeKey` = the full shard name, canonicalized with `toWellFormed()` (§2). |
| C3 | **One layout record per environment, sticky:** `{ layout: "buckets", n, incarnation }`. Its authority is `global:main`'s meta, which **adopts it before any secret exists** (§9.1). The CLI reserves the incarnation in the registry with a compare-and-set and mirrors the record into the Worker **secret** `EMBER_DIR_LAYOUT`; buckets and shards learn it from `global:main` or from each other's acks. Once `buckets`, an environment never returns to `global`. **N defaults to 32** and is fixed at the flip; a different N is refused at every layer (§2, §4.1). |
| C4 | **One generic keyspace per bucket:** namespaces `shards` (this issue), `gidx` (#248) and `proj` (#249), each its own table with its own route key and order key (§3). |
| C5 | **Register once.** A shard calls its bucket again only when it never registered, or when the environment's **directory generation** for its bucket is higher than the one it recorded (§4.3). The 24 h re-registration stays (against the bucket) until the recovery slice lands (§13). |
| C6 | **Buckets are never restored.** They hold a derived index, not app data: they take no bookmarks, refuse the PITR RPCs, and are outside `ember restore --all`. Recovery is a CLI-owned generation bump (`ember shards reregister`). **Every loss is a named object** with its own number from a monotonic loss counter, independent of generations; the directory is lossy while an unacknowledged loss exists, and `ember shards ack-loss <loss>` acknowledges a loss only once its recovery demonstrably ran (§4.4). |
| C7 | **The `.e2ee()` gate is unchanged in rule and failure mode** (registered before the first commit, fail closed). Only the RPC target changes: the shard's bucket. The same registration also gates every write a shard makes under an install-wide R2 prefix (the audit archive, §5). |
| C8 | **Readers merge only occupied buckets.** `global:main` keeps the set of occupied `(kind, bucket)` pairs; one uncached RPC per page returns it, and the page is a k-way merge of those buckets in code-point order (= SQLite `BINARY` over UTF-8). Output and both cursor formats are identical to today's, so cursors need no versioning. Each source call is retried a bounded number of times; then the page succeeds on every source or fails: never a partial page. |
| C9 | **Registry:** no per-shard D1 write in `buckets` mode. Existing D1 rows stay where they are, frozen in practice, and the new CLI keeps reading them as one more source (D1 ∪ directory). There is **no D1 copy phase and no move**. Per-kind **sentinel rows** with invalid names make older CLIs fail closed (§7.3). Each bucket keeps incremental per-kind counters and writes ≤ 1 D1 row per hour, only when they changed. |
| C10 | **Replication targets until #220:** `global:main.announceTarget` once per new receiving shard (plus `resync` after its own restore). A change of the replicated set seeds targets by walking occupied buckets; resyncs of known targets are paged through the alarm (§8). |
| C11 | **Migration:** existing environments opt in explicitly (`directory.layout: "buckets"` or `ember shards migrate --yes`); new environments start bucketed. The flip runs only against a **deployed** version that already supports buckets: `global:main` adopts the layout first, then the CLI uploads the secret (§9.1). A resumable, idempotent copy of the legacy table runs in `global:main`'s alarm; buckets mirror new registrations back into the legacy table until retirement; dual-read until an explicit retirement; `global:main.registerShard` forwards to the bucket, or refuses, but never acks without forwarding. While `buckets`, a `--gradual` deploy whose versions differ in bucket support or directory protocol is refused. `global` mode stays supported indefinitely (embedded runtimes without the CLI). |

## 1. Today (numbers this note removes)

- Re-registration every 24 h of activity: at 100M active shards, 100M / 86,400 s ≈ **1,157 RPC/s** to `global:main` (one DO, ~1k req/s).
- `_ember_shard_directory` at ~150 B/row: 100M rows ≈ **15 GB** in one DO (limit 10 GB).
- D1 upsert per active shard at most every 50 min: 100M / 3,000 s ≈ **33k writes/s** to one D1, plus one forced upsert per shard per schema-changing deploy.
- `.e2ee()` first writes, due jobs and imports of a new shard wait on one RPC to `global:main`.
- `ctx.shards.list` (including `list("global")`) is one RPC to `global:main` per page (`actions.ts:374` → `shard.ts:1795`).
- Whole-catalog loads read the whole D1 list in one query: `ember shards ls`, `restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight` (`main.ts:486,736,914,997,1169`). Only the #203 guard (`preflight.ts:495`) and the `--purge-audit` archive check (`e2ee.ts:585`) also read `global:main`'s directory.

## 2. Bucket layout

**Hash.** Murmur3 x86_32 because it is synchronous (SHA-256 through WebCrypto is async; #248 computes buckets inside the mutation transaction), fully specified on 32-bit integers (identical in V8, JSC, Hermes and Node), and its final avalanche makes the low bits uniform. It is unkeyed: an attacker who can create shards can aim at one bucket, but every created shard costs them one registration, and a bucket absorbs ~1k req/s (§15 Q1). Routing validation is **not** tightened: a name with a lone surrogate stays a valid, routable shard. Only the catalog canonicalizes: its route key and stored key use `toWellFormed()` (U+FFFD, which is what `TextEncoder` produces). R18 records whether `idFromName` and DO SQLite merge such names and what today's legacy table stores for them; the bucket must store the same.

**N.** `ember.json` `directory: { buckets }` (a power of two, 16..4096, **default 32**) is honored only before the environment's flip; afterwards a different value is refused with `DirectoryLayoutError`. Why 32 (P6): it is the largest power of two for which one `ctx.shards` page fits the Free plan's 50 subrequests even if DO RPCs count (1 + k + R ≤ 50 needs k ≤ 47), so no plan detection is needed; it keeps 1B shards under each bucket's alert; and it cuts the cost of scans 8× against N = 256. What it costs: each bucket carries 1/32 of the traffic and of the outage blast radius, the recovery window W after a bump is 8× longer than at N = 256 (§4.3), and the ceiling is ≈ 1.5B shards. An environment expecting more than 1B shards, heavy `gidx`/`proj` use, or a short W picks a larger N before its flip.

**Catalog row** (`_ember_dir_shards`, `WITHOUT ROWID`, `PRIMARY KEY (kind, key)`): `kind, key, registered_at, gen, origin, schema_id, db_size, last_write, reported_at, report_seq`. `gen` = the highest directory generation a registration of this row carried (§4.3). `origin` = `shard` (a registration by the shard or a forward) or `legacy` (copied from `_ember_shard_directory` and not re-registered since); a registration sets `shard`. `schema_id` → `_ember_dir_schemas(id, version)`, since a schema version is a 64-char hex hash. A secondary index `(db_size DESC, kind, key)` serves the dashboard's largest-shards view. **Counters** (`_ember_dir_stats(kind, schema_id, shards, bytes, newest)`, plus rows at or above the current generation and rows with `origin = legacy`) are updated in the same transaction as every registration, import and report; a row is counted once, when it is **inserted**, never on an update. **Kinds held** (`_ember_dir_kinds(grp, state)`, `state` ∈ `pending | held`) back occupancy (§4.5).

**Sizes.** Row ≈ 8 (header) + 3 (kind) + 26 (ULID key) + 5 integers × ~5 B + 3 small integers ≈ 65 B → ~85 B on disk at 75% page fill, plus ≈ 60 B for the size index: **≈ 145 B per shard**.

| Shards | Total | Per bucket, N = 32 | Share of 10 GB | Per bucket, N = 256 |
|---|---|---|---|---|
| 100M | 14.5 GB | 453 MB | 4.5% | 57 MB |
| 1B | 145 GB | 4.5 GB | 45% | 566 MB |
| Ceiling at the 70% alert | 7 GB × N / 145 B | **≈ 1.5B shards** | — | ≈ 12.4B shards |

The `gidx` and `proj` namespaces share each bucket's 7 GB, including their per-source watermarks and outbox cursors (§3). `GET /api/_ember/shards/buckets` shows each bucket's size against the alert (§6.2).

**Request rates per bucket** at N = 32 (ceiling ≈ 1k req/s per DO, so ≈ 32k req/s per environment):
- registrations, 100M shards created over a year: 3.2/s total = **0.1/s per bucket**; a 10k/s sign-up burst = **312/s per bucket**;
- schema reports after a schema-changing deploy, 10M shards waking in the first hour: 2,778/s total = **87/s per bucket**;
- the last re-registration of legacy shards (§9.3), 100M active shards spread over 24 h: **36/s per bucket**;
- re-registration after a generation bump: ≤ 100/s per bucket by construction of W (§4.3), and an overloaded bucket pushes callers back (`retry-after`);
- the legacy mirror (§9.2): outgoing, ≤ 1 RPC per ~1,000 new rows.

The worst coincidence (burst + reports + bump) is ≈ 500/s per bucket, half the ceiling.

### 2.1 The bucket role

A `Shard` decides its role in `boot()`, before `bootCurrent` creates runtime tables or takes the `deploy:` bookmark:
1. If `_ember_rt_meta.rt_schema` holds the **bucket marker** (`"dir"`, a non-numeric value), it is a bucket. Pre-bucket code reads any non-numeric `rt_schema` as `RuntimeSchemaTooNew` and refuses before any DDL (`runtimeSchemaAhead`, `shard.ts:253`), so an old pinned or rolled-back version woken by a bucket's alarm writes nothing.
2. Else, if `ctx.id.name` starts with `_dir:`, it is a bucket: its first transaction writes the marker, then the bucket tables.
3. Else, if `ctx.id.name` is undefined (§14) **and storage is empty**, the boot is deferred: no table is created until the first call says which role it is (an app request, or a bucket RPC whose `b` passes `idFromName("_dir:" + b).equals(ctx.id)`).
4. Else it is an app shard (today's boot, unchanged).

A bucket RPC that reaches an app shard (the `equals` check fails) is refused; an app request that reaches a bucket is refused.

## 3. The generic bucketed keyspace

A **namespace** declares a table, a **route key** (bytes → bucket by C2), an **order key** (bytes, compared with `memcmp`), an **occupancy group** (§4.5), and the bucket RPCs that write and page it. For every namespace, the bucket offers `page(ns, range, after, limit) → { rows, more }` in order-key order.

| Namespace | Owner | Route key | Order key | Occupancy group | Writer |
|---|---|---|---|---|---|
| `shards` | #218 | shard name | `(kind, key)` | kind | the shard (registration, rare reports) |
| `gidx` | #248 | `fmt ‖ indexId ‖ 0x00 ‖ encodedKey`: `fmt` is a frozen format byte for the key encoding of `packages/values`; `indexId` is a stable index id, not the physical table or index name | `(indexId, encodedKey, shard, _id)` | `indexId` | the source shard's replication outbox |
| `proj` (opt-in, unbounded) | #249 | source shard name (same bucket as its catalog row) | `(projection, source shard)` | projection | the source shard's replication outbox |

- **Point reads** (`ctx.directory.lookup` with a full key, one projection row, or `dirGet(shard)`) touch one bucket. Partial-prefix lookups and ordered reads use the merge (§6) over the group's occupied buckets.
- **Writes from mutations go through the outbox** (D6). The mutation computes `b` synchronously and enqueues; delivery uses the replication primitive with the bucket as target. The bucket implements the target side of the wire (per-source watermark, `prev` gap → `resync`, snapshot pages) in its directory role, not through `_ember:replicaApply`, since a bucket has no app engine.
- **Recommendation for #248 and #249** (each issue decides): do not write per-shard or per-key rows for an **unbounded** set into `global:main` or any other single DO; hash only with the shared function; never assume a particular N; add no DO class. A projection whose row count is bounded and enforced could stay reactive in `global:main`; one with a row per source (for example an `orgSummary` per org) is unbounded and fits the bucketed `proj` namespace, read by actions through the merge. This note only reserves the layout.

## 4. Layout, generation, losses and occupancy

### 4.1 Where each fact lives

| Fact | Authority | Mirrors | Never |
|---|---|---|---|
| `{ layout, n, incarnation }` | `global:main` meta (sticky), with the incarnation it adopted | registry `environments.dir_layout`, `dir_buckets`, `dir_incarnation` (reserved by compare-and-set); secret `EMBER_DIR_LAYOUT` = `buckets:<n>:<incarnation>`; each bucket's meta; each shard's meta (`dir_layout`, from an authoritative ack, §4.2) | goes back to `global`; changes `n` or incarnation |
| `legacy` (`global < copying < copied < retired`) | `global:main` meta | registry `environments.dir_legacy` (written by `global:main` at each transition); the System journal entry of a `global:main` restore | decreases |
| directory generation, per bucket | registry `environments.dir_gen` (+ per-bucket map, W floors, bump progress) | secret `EMBER_DIR_GEN`; `global:main` meta | decreases |
| losses | registry `environments.dir_loss_since`, `dir_loss_acked` (integers) and table `dir_losses` (one row per loss, §4.4) | `global:main` meta (same counters and rows, merged by maximum and union) | are derived from a generation; live in a bucket |
| `flip_at` | registry `environments.dir_flip_at` | `global:main` meta | changes once set within an incarnation |
| a pending restore of `global:main` | the System journal entry, when `SYSTEM` is bound | registry `environments.dir_restoring = <nonce>`, **written and cleared by the runtime** (§4.6) | is set by the CLI |
| the Worker's creation time | the live script's `created_on` (Cloudflare API) | registry `environments.worker_created_at`, compared at every deploy (§9.1) | — |
| occupancy | `global:main` table `_ember_dir_occupancy(ns, grp, bucket)` | each bucket's `_ember_dir_kinds` (`pending` before, `held` after `dirOccupy`) | shrinks |
| directory protocol `p` | the bundled runtime (a constant; the build marker, §9.1) | capabilities `directory.protocol` (advisory) | — |

- **Secrets, not vars.** Uploads keep secrets (`keep_bindings: ["secret_text", "secret_key"]`, `plan.ts`), so an older CLI or a dashboard deploy cannot erase them. Every `ember deploy` re-sends both secrets from the registry, after reconciling the registry with the runtime: it adopts `global:main`'s layout and takes the maximum of each generation and loss counter and the union of loss rows. Reconciliation pushes registry facts into `global:main` **only when** the registry's `worker_created_at` equals the live script's `created_on` (P3). Names `EMBER_DIR*` are reserved: `ember.json` `vars` and `ember env set` refuse them. A plain var with a secret's name would delete the secret (§14).
- **Incarnation.** The CLI reserves it before uploading: `UPDATE environments SET dir_incarnation = ? WHERE … AND dir_incarnation IS NULL`; a deploy that loses the race adopts the winner's value. A recreated environment never inherits stale `dir_*` columns: §9.1 resets them whenever the live Worker's `created_on` differs from the registry's record, whoever recreated it. The registry row itself is kept (history).
- **Buckets learn `n` and `incarnation` from `global:main`, never from a caller.** A bucket's first write of a group calls `global:main.dirOccupy` (§4.5), which returns the authoritative record, or "not adopted". The bucket refuses a caller whose record differs (`DirectoryLayoutMismatch`), and a caller that gets that refusal falls back to the forward path (§4.2). It is never a hard failure for a registration. `dirOccupy` refuses `b ≥ n`.
- **Protocol negotiation.** `dirRegister`, `dirPage` and `dirOccupy` carry the caller's highest `p`; the callee answers with its own and both use the lower one. Only a common `p` below `P_FLOOR` (the oldest protocol still served) is refused (`DirectoryProtocolTooOld`), and the caller fails the page or the registration, never silently. Bucket tables change additively only. `global:main` gains `_ember_dir_occupancy` and `_ember_dir_quarantine` without a runtime-schema change (new tables, ignored by older code); the only marker older code must see is the one written when the legacy rows are deleted (§9.2).
- **Who decides what the layout is.** The dashboard reads `environments.dir_layout` from the registry, or `GET /api/_ember/shards/migration` (authoritative, from `global:main`). The CLI uses `/shards/migration` or the registry. `capabilities.directory` is advisory: it reports the bundled protocol and what the secret says, without an RPC, and its meaning per version is documented in contracts.md (P8).

### 4.2 Routing

- **Known layout** (the normal path after the flip): the shard calls `dirRegister` on its bucket. It knows the layout from the secret, or from its own meta `dir_layout`, which it writes from any **authoritative** ack (a bucket's, or `global:main`'s forward ack, both carrying `{ layout, n, incarnation, legacy }`). That is 0 singleton RPCs per boot and 1 bucket RPC per registration. The shard trusts a secret only once a bucket or `global:main` acked the same incarnation; until then, and on any `DirectoryLayoutMismatch`, it uses the next path. A persisted `dir_layout` came from an ack, so it is trusted as is, which also makes a rollback to a version without the secret harmless for shards that already registered (§10).
- **Unknown layout** (an older CLI never sent the secret, a version rollback, an embedded runtime, a shard that never registered): the shard calls `global:main.registerShard`. In `global` mode this is today's call. In `buckets` mode `global:main` awaits `dirRegister` on the shard's bucket and only then acks, returning the layout and current generation. If it cannot forward, it refuses. That is one singleton RPC per registration, never per boot. The singleton guard test shows this path only in its absent-secret case.
- **Readers never depend on the secret.** Every page starts with the `global:main` occupancy RPC (§6.1), which also returns the layout. A reader in `buckets` mode can therefore never read only the legacy table.

### 4.3 Directory generation (`ember shards reregister`)

`ember shards reregister [--bucket <b>…] --yes` recovers a directory that lost rows (a bug, a storage incident, an operator mistake). It is resumable: each step is recorded in the registry, and a re-run continues from the last one. It:
1. refuses while a gradual split is active, or unless the latest uploaded version is the deployed one;
2. in one D1 transaction: allocates `g = dir_gen + 1` (compare-and-set), for the whole environment or per bucket, computes each bucket's W, and **records a loss** `L` (§4.4) with scope = those buckets and `gen = g`;
3. sends the loss to `global:main` (`POST /api/_ember/shards/lossy`);
4. uploads a new version built from the **deployed** version's script and metadata with the new `EMBER_DIR_GEN`, deploys exactly that version to 100% of traffic, records the loss's `deployed_at`, and re-checks that it is still the deployed version. It does not use the secrets API, which may build on a newer upload (§14). Like any deployment to 100%, this **resets every Durable Object and drops every WebSocket** (clients reconnect); the command says so before asking for `--yes`.

`EMBER_DIR_GEN` is `{"all":[g,W],"b":{"<b>":[g,W]}}`. The CLI keeps it ≤ 1 KiB by coalescing per-bucket entries into `all`. Absent = generation 0. The window is

&nbsp;&nbsp;&nbsp;&nbsp;`W_b = max(600 s, max(counter_b, D1 shard_buckets row of b, registry total / N) / 100 s⁻¹)`,

never lower than the bucket's previous W. Taking the maximum of the three sources means a bucket whose own counters were wiped still gets a window sized for its real population. At N = 32 that is ≈ 8.7 h per bucket at 100M shards and ≈ 3.6 days at 1B (≈ 65 min and ≈ 10.9 h at N = 256); the actual load is lower, since only active shards re-register.

Shard side: `need(b) = max(all.g, b[b].g)`. At boot and in the hourly tick, if `need(b) > dir_gen` (meta) and no `dir_rereg_at` is set, the shard writes `dir_rereg_at = now + hash(name) mod W` (absolute, in meta) and arms its alarm for it. When that time comes (at boot, tick or alarm), it re-registers once, records `dir_gen = need(b)`, and **deletes `dir_rereg_at` in the same meta write**; a later bump computes a fresh value, never reusing a stale one. A bucket above its admission rate answers `retry-after: s`, and the shard moves `dir_rereg_at` to `now + s` plus jitter. Every registration records the generation it saw: the secret's, or the one `global:main` returned. A lower value in the secret (a version rollback) is ignored. `gidx`/`proj` sources resync their rows into `_dir:<b>` on the same signal and the same window; the owning issues size W for their volume.

Progress: `/shards/buckets` reports, per bucket, the rows at or above `g` and the rows still `origin = legacy`, against the bucket's total. Cost: 0 per shard in steady state (an env read). After a bump, 1 registration per shard that becomes active.

### 4.4 Losses

A **loss** is a recorded event after which the directory may miss rows that no source can bring back. Two kinds exist:
- `bump`: recorded by `reregister` (§4.3), with its scope (buckets) and generation `gen`;
- `flip`: recorded when the flip starts lossy (§9.1): the legacy table may already miss rows (no registry, or a past restore of `global:main`).

**Numbering.** Losses have their own counter, never derived from a generation. In the registry:
```sql
UPDATE environments SET dir_loss_since = MAX(dir_loss_since, dir_loss_acked) + 1
WHERE project = ? AND env = ? AND dir_loss_since = ? RETURNING dir_loss_since   -- compare-and-set; retried on a miss
```
The returned value `L` names the loss; the same transaction inserts `dir_losses(project, env, incarnation, loss = L, kind, scope, gen, created_at, deployed_at)`. The directory is **lossy** while `dir_loss_since > dir_loss_acked`. Merges take the maximum of each counter and the union of loss rows, so a loss is never lost and never resurrected. Concrete case (Q1): a flip that starts lossy records loss 1 (`since = 1`); `ack-loss 1` sets `acked = 1`; a later bump records loss 2 (`since = 2 > acked = 1`), so the directory is lossy again. Without a registry (an embedded runtime), `global:main` allocates losses itself with the same rule, in one transaction.

**Acknowledging.** `ember shards ack-loss <L>` prints the re-registration progress, then acknowledges loss `L` only when **every** unacknowledged loss up to `L` is recovered:
- a `bump` loss is recovered when its own bump (or a later bump whose scope covers the same buckets) has a recorded `deployed_at` and `now ≥ deployed_at + max W` over its scope;
- a `flip` loss is recovered when `flip_at` is recorded (the version carrying the secret is deployed to 100% of traffic), `now ≥ flip_at + 24 h` (every legacy shard that has been active since then has re-registered, §9.3), and `legacy ≥ copied` (the legacy copy is complete).

`--force` waives only the time conditions; a loss whose bump never deployed, or a flip whose copy is incomplete, cannot be acknowledged. The write is a compare-and-set that names the loss: `UPDATE environments SET dir_loss_acked = ? WHERE … AND dir_loss_since = ?` with `L` for both, so an ack that races a newer loss fails and says "loss L+1 exists; acknowledge that one". The CLI then sends the ack to `global:main`. The operator runs it once active shards have had time to re-register, or accepts that idle shards are missing until their next activity.

**While lossy:**
- `GET /api/_ember/shards` answers 503 `directory_lossy` unless the caller sends `lossy=ok`, and then marks each page `lossy: true`. An older CLI treats 503 as an unread directory, which fails closed. The new CLI passes `lossy=ok` and does not count the result as `complete` (§6.3).
- `ctx.shards` keeps answering (it is a best-effort listing, as today).

**What a missing shard costs.**
- For the #203 deploy guard: availability, not safety. A shard the guard did not ask never records the deploy's arm token and keeps refusing (`shard.ts:1173`).
- For `e2ee migrate --purge-audit` it **is** a safety problem: the archive scrub (`e2ee.ts:517-592`) covers every shard's history under one prefix, and a shard missing from its list keeps plaintext audit rows that its next archive run writes back to R2 after the scrub. Three layers:
  1. **The CLI refuses the archive scrub when the incarnation has recorded any loss at all**, acknowledged or not, unless `--accept-directory-loss` (I8). No timing rule: an acknowledged loss proves nothing about idle shards.
  2. **The archive itself is gated on registration** in `buckets` mode (§5): a shard writes nothing under an install-wide R2 prefix until its registration is current, so an unregistered shard cannot write plaintext back.
  3. **#261** (an e2ee/audit follow-up, not a #218 slice): the scrub writes an **install-wide per-table scrub marker**, and every shard's archiver checks it before writing plaintext rows of that table; a shard whose own purge of the table has not run since the marker skips those rows. That closes the case `--accept-directory-loss` leaves open.

### 4.5 Occupancy

Before a bucket acks the first write of a group it does not hold yet (registration, forward, import or mirror), it commits `_ember_dir_kinds(grp, 'pending')`, **then** awaits `global:main.dirOccupy(ns, grp, b)` (which also checks and returns the layout record), then commits the row and sets the group `held`. A group already `pending` (a crash, or a concurrent first write) awaits `dirOccupy` again; the call is idempotent. A crash after the occupy and before the row leaves an occupied, empty bucket, which is harmless. That is at most N × groups RPCs per environment ever, allowlisted in #221 as "directory occupancy (first contact)".

Readers fetch occupancy once per page (1 RPC). **Nothing caches it**, so an acked registration is visible to the next page that starts (§11 I2). A 3-shard app pays 1 + 3 RPCs for `list("org")`, and `ember dev` creates only the buckets it uses.

**Rebuild** (after a `global:main` restore, §4.6): occupancy is flagged `rebuilding` with a new rebuild epoch, and the alarm calls `dirKinds(b)` for every b, each its own step. `dirKinds` returns every group of the bucket, **`pending` ones included**, so a first write in flight is either seen by the rebuild or sends its `dirOccupy` after the flag was set, which inserts it. A rebuild only **inserts** pairs; it never deletes or replaces, and `dirOccupy` keeps inserting while it runs. The flag clears only when all N answers whose calls started after the latest flag landed. Until then the occupancy RPC answers "all buckets", and a bucket that was never contacted answers an empty page (creating it costs one empty DO and its marker). A bucket that is **permanently down** keeps the rebuild from clearing: every page then merges every bucket, and fails because of that bucket, until it comes back.

### 4.6 A restore of `global:main`

PITR of `global:main` (it holds app data, so it stays restorable) would roll back the layout, generation, losses, `legacy` and occupancy:
- **Facts carried.** `restorePrepare` of `global:main` captures `dirFacts = { layout, n, incarnation, gen, loss_since, loss_acked, losses, flip_at, legacy }` into the System journal entry **and** into `RestorePrepared`, so the caller's own finish (`RestoreFinishInfo`) carries them too. `restoreFinish` merges them in the transaction that writes `applied`: layout sticky; generation and loss counters by maximum, loss rows by union; `legacy` by maximum over `global < copying < copied < retired`, a missing `legacy` under `buckets` counting as `copying`. It then sets occupancy `rebuilding` (§4.5), reseeds targets (§8), lets the boot check copy the legacy tail again (§9.2), and re-reads the `dir_*` columns from the registry through `EMBER_REGISTRY`. That re-read restores whatever changed between prepare and restart (a bump, an ack, a `legacy` step). The secret is a floor for the layout: `global:main` adopts it synchronously at boot when its meta is older.
- **The flag is owned by the runtime (Q4).** In `buckets` mode, `global:main`'s `restorePrepare` writes `environments.dir_restoring = <nonce>` through `EMBER_REGISTRY` **before it schedules the restore**, and the restore endpoint (`handleRestoreRequest`, `restore.ts`) clears it (compare-and-set on the nonce) after `restoreFinish` and the journal's `restoreSettle`. So every restore is covered, whoever asked for it: the CLI, the dashboard, or a raw call to `POST /api/_ember/restore`. If the registry write fails, `restorePrepare` refuses (with `SYSTEM` bound it proceeds, since the journal covers the window). A stale flag (the endpoint died before clearing it) is ignored by `global:main` once the nonce has a terminal outcome in its meta (`restore:<nonce>`) or a settled journal entry; `ember shards restoring` shows it and `ember shards restoring clear <nonce> --yes` clears it, refusing while `global:main` reports that restore pending unless `--force`.
- **Boot checks never block.** At every boot in `buckets` mode, `global:main` starts two background checks (in `waitUntil`, never in `blockConcurrencyWhile`): System's pending-restore entry for itself (when `SYSTEM` is bound) and the registry's `dir_*` columns, including `dir_restoring` (when `EMBER_REGISTRY` is bound). Until both answered "nothing pending" (or were merged), the occupancy RPC answers "all buckets" and "lossy unknown" (treated as lossy): correct, just costlier. A failed check retries with backoff from the alarm; while System or D1 is down, pages merge every bucket, the guard is not complete and the archive scrub is refused. Registration forwarding is unaffected (it needs only the layout).
- **Without both bindings.** With neither `SYSTEM` nor a registry the window is unprotected, so "Embedding the runtime" requires a `SYSTEM` binding before opting into `buckets`; without a registry, the System journal alone covers it.

## 5. Register once, and the gate

Shard meta: `dir_registered` (bucket clock, ms), `dir_gen`, `dir_layout`. Bucket RPC: `dirRegister(p, n, incarnation, shard, gen) → { registeredAt, gen, p, layout, legacy }`:
```sql
INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin) VALUES (?, ?, ?, ?, 'shard')
ON CONFLICT (kind, key) DO UPDATE SET registered_at = MIN(registered_at, excluded.registered_at),
  gen = MAX(gen, excluded.gen), origin = 'shard'
```
`MIN` makes registration, forwarding, the copy and the mirror commute, and keeps today's `registeredAt`. The counters change in the same transaction (inserts only). The shard writes its meta after the ack. A shard instance has at most one registration in flight (today's `registering` promise).

When the shard checks (never on the request path, except a gated first write):
- **at boot**, in `waitUntil`: not registered → register; registered → compare generations (§4.3);
- **in the hourly maintenance tick** (only while active) and at `dir_rereg_at`: the same check.

Once the recovery slice lands (§13), the 24 h `CATALOG_REREGISTER_MS` path and the hourly `registrationDue()` retry go away whenever the shard knows the layout is `buckets`; a failed registration is retried by the next boot or tick. Until then they stay, aimed at the bucket. `global` mode keeps today's behavior unchanged.

**The `.e2ee()` gate.** Unchanged rule: a named shard of a schema with `.e2ee()` tables commits nothing (mutation, scheduled mutation, import batch) before it is registered. Under a bucket-aware runtime, "registered" means **an ack received by bucket-aware code** (Q3):
- a bucket's ack, or `global:main`'s forward ack, sets `dir_registered`;
- an ack from `global:main` answering in `global` mode (the flip is not adopted yet, or `global:main` runs pre-bucket code in a split made outside the CLI) also sets it, because that row is in the legacy table, which readers merge and the copy brings into the buckets; it counts only while the shard has not seen `legacy = retired` in an ack;
- a legacy `catalog_registered` written by pre-bucket code alone does not open the gate, so a pre-flip `.e2ee()` shard registers once more, before its first commit under the new runtime (one RPC per shard lifetime, usually a no-op upsert over its copied row).

`openCatalogGate`, `catalogReadyForJobs`, `deferMutationJobs` and `importGate` register through §4.2. Failure behavior is unchanged: the waiting mutations resolve `Unavailable` (nothing written), due jobs wait `CATALOG_JOB_RETRY_MS`, imports answer `Unavailable`. A first `.e2ee()` mutation of a new shard costs **1 bucket RPC**, 0 singleton RPCs, plus the bucket's one-time occupy if it is the first of its kind there. A bucket that is down blocks first writes only for the new `.e2ee()` shards that map to it (1/N of them).

**The install-wide R2 gate (Q7).** In `buckets` mode the per-shard D1 reports, which used to give an independent coverage path for shards that the gate does not hold (non-`.e2ee()` writes, for instance before a table became `.e2ee()`), are gone. So every write a shard makes under an **install-wide R2 prefix** requires a **current** registration: `dir_registered` set and `dir_gen ≥ need(b)`. Today that is the audit component's archive (`packages/audit/src/component.ts`, `archiveOnce`): before claiming a batch it asks the runtime (an internal hook between `@freecorps/ember-runtime` and `@freecorps/ember-audit`, not app API) and, when the registration is not current, leaves the batch for the next run; the rows stay in the shard's log. Any future install-wide writer must use the same hook. Cost: none in steady state (meta reads); after a bump, archives of a shard wait until its `dir_rereg_at` (≤ W).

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
  heap = { s : buf[s] ≠ [] } ordered by id(head(buf[s]))                  // id(r) = (r.kind, r.key)
  out = []
  loop:
    if heap = []: next = null; break
    s = heap.pop(); r = buf[s].shift(); pos[s] = r      // pos[s]: the last row s itself returned
    if buf[s] = [] and more[s]: buf[s], more[s] = await fetch(s, pos[s], m(s))   // refill before re-queuing
    if buf[s] ≠ []: heap.push(s)
    if out ≠ [] and id(r) = id(last(out)):              // dual-read duplicate: same kind AND key
      last(out).registeredAt = MIN(last(out).registeredAt, r.registeredAt); continue
    if |out| = L: next = cursorOf(last(out)); break     // r is a distinct row that follows
    out.push(r)

fetch(s, after, m): dirPage(s, p, n, inc, ranges, after, m), up to 3 attempts (backoff 50, 200 ms), then throw
```
- **Order:** `(kind, key)` compared by Unicode code point, which is what SQLite's `BINARY` collation gives over UTF-8. JS `<` compares UTF-16 units and differs for astral characters, so the comparator is pinned by a test with astral and U+E000–U+FFFF keys. Kinds are ASCII. With `kinds=all` the order is the full shard name (today's `ORDER BY shard`); a bucket produces it natively by walking its kinds sorted by `kind + ":"` (a kind that is a prefix of another, `org`/`org2`, sorts after it), so callers never re-sort. **Duplicates are detected on the full identity** (`kind` and `key`, i.e. the full shard name), never on the key alone, so two kinds sharing a key are two rows.
- **Same rows, same order, same `next` rule** as `listDirectory` (`next` iff a distinct row follows). Equal identities are consumed and merged before `next` is decided, so a duplicate at a page boundary cannot produce a `next` with nothing after it. A source refills from its own last returned row, never from `last(out)`. `ctx.shards.list` keeps the last key as cursor. `GET /api/_ember/shards` keeps `<kind index>.<key>`, and **reproduces today's kind-boundary quirk** (`admin-api.ts:704-718`): when a page fills exactly on the last row of kind *i* and *i + 1* < |kinds|, `next` = `"<i+1>."` even if no row follows. A test pins it. With `kinds=all` the cursor is the last shard name, and there is no quirk.
- **Retries, then all or nothing.** `dirPage` is a read, so retrying it is idempotent. After the third failed attempt the page fails: `ctx.shards.list` throws `Unavailable` (documented in contracts.md, simulated by `emberTest`, §9.6), the admin endpoint answers 503 `directory_unavailable`. With independent per-call success a = 0.9999, a page over k + 1 sources succeeds with probability a^(k+1) without retries (99.7% at k = 32, 97.5% at k = 256) and ≈ 1 − (k + 1)(1 − a)³ with three attempts (1 − 3.3·10⁻¹¹ at k = 32, 1 − 4·10⁻⁹ at k = 4096). Retries mask transient failures only; a bucket that is really down fails every page that merges it, by design.
- **Cost per page:** 1 (occupancy, with the legacy source's rows) + k + R refills (+ retries). The legacy source is fetched with `m = L + 1` because it holds a large share of the range; the buckets hold an equal expected share each (uniform hash), so with Poisson(λ) rows per bucket R = Σ_j k·P(X ≥ j·m):

  | k | L = 1000: m, R | L = 100: m, R | rows read (L = 1000) |
  |---|---|---|---|
  | 16 | 88, 0.02 | 15, 0.03 | 1.4k |
  | 32 (default N) | 50, 0.03 | 10, 0.05 | 1.6k |
  | 64 | 29, 0.10 | 7, 0.08 | 1.9k |
  | 256 | 11, 0.61 | 4, 0.18 | 2.8k |
  | 1024 | 5, 3.4 | 3, 0.15 | 5.1k |
  | 4096 | 3, 8.3 | 2, 1.2 | 12.3k |

  A full pass over 100M shards at N = 32 = 100k pages × ~34 RPCs ≈ 3.4M bucket RPCs (≈ $0.50 of DO requests; ≈ 26M at N = 256), against 100k RPCs today: that is the price of removing the singleton, paid only by scans.
- **Subrequests and the `fanOut` limit change (P6).** `fanOut` passes the remaining `o.limit` (≤ 1000) to each `list` page instead of always 1000 (`actions.ts:387`), and `m` follows that L. `fanOut` over S shards costs S + ⌈S/1000⌉ · (1 + k + R), with k the occupied buckets of the kind (k ≈ N(1 − e^(−S/N)); a large kind occupies all N). If DO RPCs count as subrequests (unverified, §14), the Paid default of 10,000 fits **S ≈ 9,660 at N = 32**, 7,930 at N = 256, 4,900 at N = 1024 and 3,000 at N = 4096, against ≈ 9,990 today; Free (50) fits S ≈ 17 over a kind that occupies all 32 buckets (S + 1 + 32 ≤ 50) and S ≈ 29 over a small kind, against ≈ 49 today. contracts.md "`ctx.shards`" and the release notes state these numbers (slices 3 and 8). R18 measures whether they apply; if DO RPCs do not count, the only limit left is today's. `concurrency` and the 32-in-flight bound keep within the 6-connection limit's queueing (it delays, it does not fail).

### 6.2 `ctx.shards`, admin and the CLI

- `ctx.shards.list(kind)` and `fanOut` keep their signatures, validation, `limit` bounds and order. `list("global")` now answers locally, without an RPC.
- `GET /api/_ember/shards` keeps its query, response and cursor. Level 20 adds:
  - `kinds=all`: every occupied kind, including kinds dropped from the schema, ordered by full shard name;
  - `lossy=ok` (§4.4);
  - `fields=report`: per row `schemaVersion, dbSize, lastWrite, reportedAt`;
  - `order=size&q=`: each bucket returns its top `limit` by the size index, filtered by `instr(lower(kind || ':' || key), lower(q))`, which matches today's case-insensitive `LIKE`; results merged by size. Without `q` a bucket reads `limit` index entries. With `q` it reads at most 100,000 index entries per call (≈ 0.1 s) and returns `partial: true` with a resume cursor when it stopped early, since a rare `q` would otherwise scan the whole bucket (≈ 3M rows at 100M shards, ≈ 31M at 1B, beyond a DO's CPU limit); the dashboard shows "searched x of y" and a "more" button;
  - `GET /api/_ember/shards/stats`: the per-kind counters, 1 + k RPCs;
  - `GET /api/_ember/shards/buckets?from=&limit=` (read-only, ≤ 64 buckets per call): per bucket rows, bytes, share of the 70% alert, rows at or above the current generation, rows still `origin = legacy`;
  - `GET /api/_ember/shards/migration` (§9): layout, `legacy`, losses (counters and rows), `flip_at`, copy progress, quarantine count, a pending restore; `unknown` fields when `global:main` cannot be read;
  - `POST /api/_ember/shards/migration { start, n, incarnation }`, `POST /api/_ember/shards/migration/finish`, `POST /api/_ember/shards/lossy`, `POST /api/_ember/shards/ack-loss`, `GET`/`POST /api/_ember/shards/quarantine` (§9.2);
  - capabilities `directory: { layout, n, protocol }`, advisory (§4.1), with **no RPC** (today `/capabilities` makes no DO call, `admin-api.ts:324-337`, and stays that way).
- **Whole-catalog loads**, from slice 3 and in both modes (`restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight`, the guard, `--purge-audit`, `ember shards ls`): `global:main` ∪ the D1 `shards` rows of the environment ∪ the `kinds=all` stream. D1 is read in keyset pages on its primary key (`shard > ? ORDER BY shard LIMIT 10000`), never in one query, keeping only rows with `reported_at ≥ worker_created_at` and dropping sentinels (invalid names, §7.3); `global:main` is prepended and duplicates are removed by full shard name, so a `global:main` row in D1 is harmless. Against a runtime below level 20 they keep today's D1 ∪ per-kind directory reads.

### 6.3 The #203 guard

`directoryShards` keeps paging; the runtime makes each page complete or failed. One rule, valid in both modes: `complete` holds when
- the D1 ∪ directory list (§6.2) was read to the end, with no `--shard` filter;
- nothing is `unchecked` and the runtime is not `tooOld`;
- the directory has no unacknowledged loss (registry and endpoint agree) and no pending restore of `global:main`;
- the quarantine is empty (each quarantined row is listed as `unchecked`);
- the layout is `global`, or the version the guard pinned reports bucket support (a pinned pre-bucket version would read the legacy table alone).

Why the union is complete, with no D1 copy phase: a shard that registered before the guard started has a bucket row, or a legacy row (merged while `legacy ≠ retired`, copied before `retired`), or lost its legacy row to a restore of `global:main` before the flip. In the last case the flip started lossy (§9.1), and the shard is either in D1 (still read) or covered by that loss until it re-registers. An acknowledged loss is accepted by the guard: for it, a missing shard costs availability, not safety (§4.4).

An unread directory, a failed page, a lossy directory, a pending restore or an unreadable `/migration` makes the guard not complete. With `--allow-e2ee-*` that is `E2eeCoverageError` (fail closed); without it, the existing warning. This keeps the r4734185124 fix (no directory read, not complete). The #203 coverage tests run unchanged against both modes.

## 7. Registry and D1

### 7.1 Reports and aggregates

- **Rare per-shard reports.** `dirReport(p, n, inc, shard, seq, { schemaVersion, dbSize, lastWrite })` replaces `reportShard` in `buckets` mode. `seq = max(last_seq + 1, now_ms)`, kept in meta, so a shard whose meta a restore rolled back still sends a higher value; the bucket applies a report only when `seq > report_seq`, so a delayed older report never overwrites a newer one. A report for a row the bucket does not hold is **not** applied and not acked: the bucket answers `unknown`, and the shard registers again before resending, which also repairs a lost row of an active shard. A report is sent once after each schema migration of the shard, and from the hourly tick only when `databaseSize ≥ 2 × reported` or `≤ reported / 4` (floor 1 MiB), at most once a day. It is fire-and-forget; meta `dir_report_due` is retried by the next boot or tick. Growth from 1 MiB to 10 GB costs ≤ 14 reports.
- **Per-bucket aggregates.** The counters (§2) are exact and incremental; there is no scan. A bucket whose counters changed arms its alarm for ≤ 1 h and then upserts one row `shard_buckets(project, env, incarnation, bucket, stats, at)`, keyed by all four; readers use the current incarnation. That table's DDL is created by the CLI registry and self-healed by the runtime, like `SHARDS_TABLE_DDL`. **D1 writes ≤ N per hour**, 0 for an idle environment, and no per-shard D1 write. Per-shard D1 upserts stop in `buckets` mode only from the release that also ships the bucket-aware dashboard (§13, slice 7).
- **Metrics.** Bucket executions are tagged (`shardKind = "_dir"`) and excluded from cost-by-kind and `ember metrics` totals by default; the dashboard shows them as "directory".

### 7.2 Readers

- `ember shards ls`: same columns and total. With an admin token and `layout = buckets`, it reads the §6.2 union in shard order: the `kinds=all&fields=report` stream merged with the D1 keyset pages (a two-way merge, both in `ORDER BY shard`). SIZE and REPORTED come from the directory's last report (within 2×, then ¼) and fall back to the D1 row; LAST WRITE is `max(reported, latest sampled mutation in Analytics Engine)` when `EMBER_METRICS` is configured. Approximate columns carry a `~`; `--json` lists them per row (`"approx": ["dbSize", "lastWrite", "reportedAt"]`), and a row only D1 knows is flagged `"source": "registry"`. Without a token, or on a `global` runtime, it falls back to the D1 rows, labeled "registry snapshot", and prints how many shards it cannot show (from `/shards/stats` when reachable, else "unknown"). The release notes state that `ember shards ls` needs the admin token on a bucketed environment. The MCP `shards` tool follows the same rules.
- Counts by kind (deploy notes for Vectorize namespaces and `.replicated()` cost): `SUM` over `shard_buckets` of the current incarnation (≤ 1 h stale, advisory as today).
- `ember deploy --wait`: also prints, per kind, "n of m registered shards on the new schema" from `/shards/stats`.
- **Dashboard:** decides per environment from the registry's `environments.dir_layout` (or `/shards/migration`), and per feature by named features (`shards-report`, `shards-stats`, `shards-size`, `shards-buckets`), never by level alone or by capabilities. `global` environments keep the D1 queries. `buckets` environments get the env list, Cost and health (`bySchema`) from `shard_buckets` and `/shards/stats`; the Shards screen (top 500 by size, search debounced ≥ 300 ms, `partial` shown) from `order=size&q=`; bucket sizes from `/shards/buckets`. `order=lastWrite` is dropped.
- **"Sign out everywhere":** `POST /api/_ember/auth/revoke` gains runtime-picked targets. The runtime adds, to the shards the caller sends, the shards it derives from the user's claims (`<kind>:<value>` for every `fromAuth` kind), each only after a point lookup (`dirGet` on its bucket, or the legacy table) finds its row, so revoking never creates a shard. An older dashboard that sends stale D1 targets still cuts the derived shards.

### 7.3 Sentinels, `destroy` and recreated environments

- **Sentinels (P2).** Before any step of a flip (§9.1), the CLI inserts, for every kind of the schema and every kind present in the environment's D1 rows, one row `shards(project, env, shard = "<kind>:_ember catalog moved, upgrade the ember CLI", kind, key, reported_at = 0)`. The key contains spaces, so the name fails `isValidShardName` (`config.ts:266`) while still matching an older CLI's `--kind <kind>` filter (`startsWith("<kind>:")`, `migrations.ts:138`, `e2ee.ts:224`). Every later deploy of the environment adds the sentinel of any new kind. Sentinels stay through retirement and after. Every runtime endpoint answers a sentinel with 400 `bad_shard`; the new CLI drops them when it reads D1. What each older command then does is in §9.4.
- **`ember destroy`** deletes the environment's `shards` (sentinels included) and `shard_buckets` rows and resets `dir_*`, **only after the Worker's deletion succeeded** (today it keeps the rows, `destroy.ts:8`), so a recreated environment imports no dead shards and a failed destroy loses no catalog.
- **Recreated outside the new CLI (P3).** Every `ember deploy` compares `environments.worker_created_at` with the live script's `created_on`. A mismatch (an older CLI's destroy, the Cloudflare dashboard, a manual delete and recreate) means the environment is **new**: the deploy resets every `dir_*` column, deletes the environment's D1 rows with `reported_at < created_on`, records the new `created_on`, and treats the environment as new for §9.1 (so it starts bucketed unless `ember.json` says otherwise). It never pushes a registry layout into a `global:main` that has no record unless the creation times match. A missing `worker_created_at` (environments deployed before this change) is filled from `created_on` without a reset.

### 7.4 What is O(1) per shard lifetime

1 registration; 1 announcement to `global:main` if its kind receives `.replicated()` tables when it first registers (§8); 1 last re-registration if it predates the migration. **Per restore of the shard:** 1 re-registration (a no-op upsert if its row exists) and, for a receiving kind, 1 `resync` announcement. **Per schema migration:** 1 report. **Per size doubling or quartering:** ≤ 1 report per day. **Per generation bump that covers its bucket:** 1 re-registration if active. **Periodic per shard: nothing.** **Periodic per bucket:** ≤ 1 D1 row per hour, only when changed, and (until retirement) ≤ 1 mirror RPC per ~1,000 new rows (§9.2).

## 8. Replication targets until #220

Today `registerShard` in `global:main` also creates the `_ember_bcast_targets` row (`snapshot = 1`), and `syncBroadcastTargets`/`resyncAllTargets` walk `_ember_shard_directory` in **one transaction** (`replicated.ts:119-160`). Shards never compare replication versions themselves. In `buckets` mode:
- **Announcement, once per shard lifetime.** A shard whose kind receives `.replicated()` tables calls `global:main.announceTarget(shard)` (today's `registerShard` minus the directory insert) right after its first registration, and records `bcast_announced` in meta; while `bcast_announced` is unset, boot and the hourly tick retry it. After its own restore it calls `announceTarget(shard, { resync: true })` (today's rule). A forward through `global:main.registerShard` creates the target in the same call. Shards registered before the flip are already targets. The call runs in the background and never gates a write. A new shard's announcement is not delayed (a delay would leave its replicated tables empty on its first request), so its rate is the sign-up rate of receiving kinds, exactly as today's first registration; #220 removes it.
- **Seeding (chosen over lazy announcement).** `global:main`'s alarm walks the occupied buckets of the receiving kinds in pages of 1,000 (the §6.1 merge, cursor in meta) and inserts missing targets with `snapshot = 1`, when:
  - the replicated set changes (a deploy; this includes turning tables back on after they were all turned off, since `syncBroadcastTargets` then forgets the stored version and the targets, `replicated.ts:120-131`);
  - `global:main` is restored;
  - `legacy` reaches `copied` (once), and the flip starts lossy (once): shards whose legacy row was lost may not be targets.
  It writes the stored version only when the walk finishes, so a crash resumes it. So an idle shard still finds its copy loaded when it wakes. The walk costs one scan of the receiving kinds per such event, ⌈S/1000⌉ · (1 + k + R) RPCs, off the hot path.
- **Known targets are paged too (Q8).** In `buckets` mode the resync of known targets (`syncBroadcastTargets` after a set change, `resyncAllTargets` after a restore or an admin `{ all: true }`) runs from the alarm in transactions of 10,000 target rows, by `target` order, cursor in meta, instead of one transaction over every target. `global` mode keeps today's code.
- **Storage and CPU (Q8).** `_ember_bcast_targets` holds one ≈ 90 B row per receiving shard: 100M receiving shards ≈ 9 GB, above `global:main`'s 7 GB alert, and every replicated write is drained once per target. This is the Goal's stated exception; #220 replaces broadcast targets with snapshot pulls and deletes this section.
- Kinds that receive nothing make no call. The #221 allowlist gains "replication target announcement (until #220)", "directory occupancy (first contact)" and "legacy mirror (until retirement)", and loses "first registration (until #218)".

## 9. Migration without downtime

### 9.1 Who flips, and how

**Opt-in for existing environments (P5).** An environment whose Worker existed before the default flip (slice 8) flips only when its operator asks, by `ember.json` `directory: { layout: "buckets" }` (applied by the next `ember deploy`) or by `ember shards migrate --env <e> --yes`. Both print the consequences first: one more deployment to 100% of traffic (every DO resets, WebSockets reconnect), older CLIs and dashboards stop working on the environment's whole-catalog commands (§9.4), the `fanOut` limit change (§6.1), and `ember shards ls` needing the admin token. `ember deploy` on a `global` environment whose D1 lists ≥ 1M shards prints a one-line recommendation to migrate. **New environments** (the Worker is created by this deploy, or §7.3 found it recreated) start bucketed unless `ember.json` says `directory: { layout: "global" }`. The opt-in is reachable from slice 5 and marked experimental until slice 6.

**Preconditions.** All of these must hold, or the flip is skipped with a notice (`ember deploy` continues; `ember shards migrate` fails):
- the **deployed** version supports buckets (Q3): its capabilities, read pinned to that version, report a `directory.protocol`; unreachable capabilities, no admin token, or a prebuilt bundle with no marker count as "no support";
- the **built bundle** the flip will upload declares bucket support: the CLI reads the directory protocol from the resolved `@freecorps/ember-runtime` in the bundle at build time, as it checks `authHasLazy` (`build.ts:55`); an unknown or prebuilt bundle counts as "no support";
- the latest uploaded version is the deployed one, and no gradual split is active;
- `global:main`'s record could be read (an older runtime's 404 means `global`; an error refuses the flip);
- the linked dashboard, if any, has bucket support (feature `shards-buckets`); otherwise the flip needs `--force-dashboard-skew`, which prints that the dashboard will show stale D1 data for this environment.

**Steps** (each recorded in the registry; a re-run resumes):
1. reserve the incarnation (compare-and-set, §4.1) and insert the D1 sentinels (§7.3);
2. if the flip starts lossy, record a `flip` loss (§4.4): the environment has no registry, or `global:main` shows any past restore (`restore:<nonce>` outcomes in meta or `undo:` bookmark rows). A Worker created by this deploy never starts lossy;
3. `POST /api/_ember/shards/migration { start, n, incarnation }` against the deployed version: `global:main` adopts the record into its sticky meta, records the incarnation, sets `legacy = copying`, and from now on forwards registrations to buckets. A 404 or any error aborts the flip here (nothing else changed; the sentinels stay, harmlessly). If it answers with a record it already holds, the CLI adopts it;
4. record `dir_layout`, `dir_buckets`, `dir_incarnation` in the registry;
5. upload a version built from the deployed version's script and metadata with `EMBER_DIR_LAYOUT` (and `EMBER_DIR_GEN`, if any), deploy it to 100% of traffic, re-check it is the deployed version, and record `flip_at` (registry, then `global:main`).

`ember deploy` runs these steps after its own deployment, so the version it just deployed is the deployed version; a deploy that brings the first bucket-aware runtime therefore flips in the same run (two deployments). A new environment's first deploy does the same: its first version, without the secret, creates the Worker, then the flip uploads the second. Between steps 3 and 5 no shard has the secret, so every registration goes through `global:main`'s forward (§4.2): nothing wedges, nothing bypasses `global:main`.

### 9.2 Phases (`legacy` in `global:main` meta)

1. **`global`:** today's behavior. Bucket code is present; in the shadow test mode (slice 2) it is also written.
2. **`copying`** (from step 3). Shards register in buckets, directly or through the forward. `global:main`'s alarm copies `_ember_shard_directory` by its `rowid` (the legacy table is a rowid table; the bucket table is `WITHOUT ROWID`) in batches of ~25,600 rows (~4 MB in memory), grouped by bucket into N `dirImport` RPCs of ≈ 25,600 / N rows each (800 at N = 32) (same `MIN` upsert, `origin = legacy`, never overwriting `origin = shard`), ≤ 32 in flight. The cursor advances in meta only after every RPC of the batch succeeded. Rows the catalog cannot hold (a name that fails the current `isValidShardName`) go to `_ember_dir_quarantine` and are counted in `/migration`; they never wedge the copy and they keep the guard from being complete (§6.3). Unknown (dropped) kinds are copied, and `kinds=all` lists them.
3. **`copied`.** Readers still merge the legacy table as an extra source until retirement. **Every** new-code boot of `global:main` checks `max(rowid) > cursor` and copies the tail, so rows written by old-code `global:main` instances (the seconds of a deploy, or a rollback made outside the CLI) come in.
4. **`retired`.** `ember deploy` calls `POST /api/_ember/shards/migration/finish` only when every active version reports bucket support **and** the sticky layout through its secret, and `legacy = copied`. `global:main` copies the tail, stops writing `_ember_shard_directory`, tells buckets to stop mirroring, and readers drop the extra source. After retirement, `global:main.registerShard` still forwards or refuses (§4.2).
5. **Deletion** (one release after retirement, expand/contract, P4). The transaction that starts deleting the legacy rows also sets `global:main`'s `rt_schema` to `"<n>+catalog"` (n = the current runtime schema), only on `global:main`: pre-bucket code reads it as not a number and refuses with `RuntimeSchemaTooNew` (`runtimeSchemaAhead`, `shard.ts:253`) instead of serving an empty catalog. Every release from the retirement release on parses the suffix, accepts it on `global:main`, and keeps it when it upgrades runtime tables; app shards and buckets never get it. The same transaction records the current `max(rowid)` and resets the copy cursor to 0 (rowids restart once the table is empty). Rows at or below that mark are deleted in batches; any legacy row above it (a restore of `global:main` to an earlier bookmark brings old rows back) is copied, then deleted, and the suffix is written again.

**The legacy mirror (P7).** Until `retired`, each bucket keeps `_ember_dir_mirror(kind, key)`, filled in the registration transaction when the upsert **inserted** a row with `origin = shard`. Its alarm drains it in batches of up to 1,000 to `global:main.legacyMirror(rows)` (`INSERT … ON CONFLICT DO UPDATE SET registered_at = MIN(…)` into `_ember_shard_directory`), when 1,000 rows are queued or 60 s after the oldest. In the same transaction `global:main` advances the copy cursor past the rows it just inserted if the cursor was at `max(rowid)` before, so mirrored rows are not copied back (otherwise the tail copy re-sends them as idempotent no-ops). So the legacy table stays as complete as today, within ~60 s, for any reader that only knows it: a rollback made outside the CLI, an older guard's per-kind read. The cost is ≤ 1 singleton RPC per ~1,000 registrations (10/s during a 10k/s sign-up burst), allowlisted until retirement.

**Quarantine exits (P1).** Daily, while the quarantine is not empty, `global:main`'s alarm re-checks each entry: one whose name is now valid and whose canonical form `dirGet` finds in its bucket (it re-registered) is dropped. `ember shards quarantine ls` lists entries; `ember shards quarantine drop <name>… --yes` (or `--all --yes`) drops them. Each drop is recorded in `global:main` (name, time, reason, caller) and listed by `quarantine ls --dropped`; a drop from the dashboard also enters the dashboard's audit log.

### 9.3 Legacy shards

A shard with `catalog_registered` and no `dir_registered` re-registers once on its first activity under a bucket-aware runtime that knows the layout. An `.e2ee()` shard does it before its first commit (§5). Any other shard does it after a delay of `hash(name) mod 24 h` persisted as `dir_rereg_at`; this replays today's daily re-registration one last time, which recovers shards whose `global:main` row an earlier restore lost, and is what makes a `flip` loss ackable after `flip_at + 24 h` (§4.4).

### 9.4 Older runtimes, CLIs and dashboards

**Older runtimes.** A pinned old-version shard keeps calling `global:main.registerShard` (forwarded, or legacy-registered by old-code `global:main`, and copied) and upserting D1 (still read by the new CLI). Old runtimes never address a bucket, and a bucket refuses to boot under them (§2.1). App shards gain only meta keys.

**Older CLIs** (P2). From step 1 of the flip, the environment's D1 rows include sentinels, which every runtime endpoint refuses with 400 `bad_shard`:

| Older command | Outcome on a bucketed environment |
|---|---|
| `restore --all` | the plan cannot read the sentinel's bookmarks → "n shard(s) cannot be restored to that point; nothing was changed" (`restore.ts:376`). Fails closed. |
| `migrations run/status/cancel --all [--kind k]` | runs on the listed shards; the sentinel's line is `FAILED: invalid shard "<kind>:_ember catalog moved, upgrade the ember CLI"`, and the exit code is 1. Migrations are resumable and idempotent, so the shards it did run are not harmed; the message says what to do. |
| `e2ee migrate --all [--kind k]` | the same per-shard behavior and exit code 1; with `--purge-audit`, the failed sentinel skips the archive scrub ("skipped because one or more shards failed", `e2ee.ts:564`). The scrub fails closed. |
| `export --all` | the export of the sentinel fails with 400 and `exportEmber` throws; the zip stays at `<out>.partial` and nothing is written at `--out`. (Revision 2 wrongly said "an export of 0 shards"; with an empty list it throws "no shard", `export.ts:34`.) |
| `deploy --preflight`, and `deploy` with the #203 guard | the sentinel is `✗ cannot check: HTTP 400 bad_shard` → not complete; `--preflight` exits 1; `--allow-e2ee-*` raises `E2eeCoverageError`; without it, the existing warning. |
| `deploy` (plain) | works; keeps the secrets (`keep_bindings`); cannot re-send them after a reconciliation. Bundling a pre-bucket runtime is a rollback made outside the new CLI (below). A `--gradual` split is covered by negotiation (§4.1). |
| `shards ls`, MCP `shards` | lists the D1 rows, sentinels visible (they tell the operator what to do); the list is the D1 snapshot. |
| `destroy` | deletes the Worker and keeps D1 rows, as today; the next new-CLI deploy detects the recreation (§7.3). |

**Older dashboards** read D1 and show the sentinels and the D1 snapshot. The flip refuses without `--force-dashboard-skew` while the linked dashboard lacks bucket support (§9.1).

### 9.5 Gradual deploys and rollbacks

**Gradual deploys.** A Durable Object runs one version for the whole of a gradual deployment (§14). While `layout = buckets`, `ember deploy` refuses `--gradual` whenever the active and new versions differ in bucket support or in directory protocol, in either direction. Each active version's `directory.protocol` comes from its pinned capabilities; none = no bucket support, and unreachable capabilities, a missing admin token or a prebuilt bundle refuse the gradual deploy (fail closed). A gradual split made outside the CLI is covered by negotiation (§4.1): mixed versions use the common protocol, and only a protocol below `P_FLOOR` fails, loudly.

**Rollback to a runtime older than the flip release.** `ember deploy` refuses a bundle without bucket support on a bucketed environment before retirement without `--allow-directory-rollback`, and always after retirement. With the flag, or done outside the CLI (the Cloudflare dashboard), old code sees the legacy table, which the mirror keeps as complete as today until retirement: `ctx.shards` misses at most the last ~60 s of registrations, old guards read D1 (sentinels → not complete), and shards register in `global:main` again. On roll-forward, the boot check copies them. After retirement and before deletion, old code sees a legacy table that stopped growing at retirement (the D17 case, accepted); after deletion it fails loudly (`RuntimeSchemaTooNew`).

**Rollback to a bucket-aware version without the secret** (the version deployed just before the flip). Shards that already registered keep `dir_layout` in meta and behave as before (§4.2). Shards that never registered pay one forward each. Only a version that predates the persisted `dir_layout` (none, since it ships with the flip) would reinstate the 24 h path through `global:main`: 1,157 RPC/s at 100M active shards, above `global:main`'s ~1k req/s, so `.e2ee()` first writes would slow down or fail `Unavailable` (§10). The CLI refuses such a rollback like any rollback before the flip release.

### 9.6 Embedded runtimes, `ember dev` and `emberTest`

**Embedded runtimes** (no CLI, no registry): `global` mode, supported indefinitely and never broken by retirement. To opt in, an operator binds `SYSTEM`, calls `POST /api/_ember/shards/migration { start, n, incarnation }`, then sets the secret `EMBER_DIR_LAYOUT` (and later `EMBER_DIR_GEN`) by hand, in that order, as documented in contracts.md "Embedding the runtime". Losses and acks go through the admin endpoints, allocated by `global:main`. Absent `EMBER_DIR_GEN` = generation 0.

**`ember dev`** runs the layout `ember.json` asks for; a new `.ember` state starts bucketed from slice 8 (like a new environment), an existing one stays `global` until `directory: { layout: "buckets" }`. The layout reaches the runtime as a binding `EMBER_DIR_LAYOUT = buckets:<n>:dev` (not through `.dev.vars`, which drops `EMBER_*`); the flip of persisted state runs the same `start` and copy. Going back to `global`, or a persisted layout that differs from `ember.json` (N or layout), is refused with a message that names the fix: `ember dev --reset` (drops the local state) or the matching `ember.json` value. Nothing breaks silently.

**`emberTest`** keeps contracts.md's semantics (`ctx.shards` lists shards the test has already touched) and existing suites unchanged: its `limit` handling stays what it is today wherever it already matches the runtime, and a test pins that the existing `emberTest` suites pass unchanged. It gains the pinned comparator, real `registeredAt`, and `t.directory.failNext(n)`, which makes the next n catalog reads throw `Unavailable` so apps can test that path (slice 3).

## 10. Failure analysis

| Event | Outcome |
|---|---|
| Shard crashes before `dirRegister`, or after it but before its meta write | Next boot registers again; the upsert is a no-op (`MIN`). Gated writes never committed. |
| Bucket crashes inside a transaction | Rolled back; the caller retries (gate: `Unavailable`). |
| Bucket unavailable | Its new `.e2ee()` shards refuse first writes (1/N); every page over an occupied source fails after its retries; the guard is not complete. Other buckets unaffected. |
| Bucket permanently down during a rebuild | The rebuild never clears; every page merges every bucket and fails until it returns (§4.5). |
| Bucket overloaded | Answers `retry-after`; re-registrations move their `dir_rereg_at`; pages retry, then fail. |
| Bucket loses rows (bug, incident) | Unknown until an operator runs `reregister` (or an active shard's report gets `unknown` and re-registers, §7.1). Then: loss recorded, lossy (guard incomplete; archive scrub refused for good unless `--accept-directory-loss`), active shards re-register within W, idle ones at their next activity, `ack-loss <L>` after W. |
| Loss acked, then another loss | A new loss number above `acked`: lossy again (§4.4). |
| `ack-loss` races `reregister` | The ack's compare-and-set names `since`; it fails and names the newer loss. |
| Bump upload fails | Loss recorded, `deployed_at` unset: the loss cannot be acked until `reregister` resumes and deploys. |
| Registration races the copy, a forward or the mirror | Same commutative upsert; final row = `MIN(registered_at)`, `origin = shard`. |
| Copy crashes mid-batch | Cursor not advanced; the batch is re-sent; idempotent. |
| Bucket crashes between `dirOccupy` and its row | Group stays `pending`; occupied empty bucket; readers merge it (empty); the next write re-runs `dirOccupy`. |
| `global:main` restored while a first write is in flight | The bucket committed `pending` first, so the rebuild's `dirKinds` sees it, or its `dirOccupy` lands after the flag (§4.5). |
| Two deploys flip at once | The incarnation compare-and-set picks one; the other adopts it. |
| `global:main` unreadable, or answers 404 to `start` | Flip skipped (deploy) or failed (`migrate`), nothing adopted. |
| Secret absent, older than the registry, or not acked | Persisted `dir_layout`, or registration through `global:main` (forwarded); lower generation ignored; layout sticky; readers unaffected (§4.2). |
| Rollback to a version without the secret | Registered shards keep `dir_layout`; unregistered ones forward once each (§9.5). A pre-flip runtime with the 24 h path would push 1,157 RPC/s at 100M active shards into `global:main`; refused by the CLI, and the mirror keeps its catalog complete if it happens outside the CLI. |
| Mixed versions (a gradual split outside the CLI) | Common protocol; below `P_FLOOR`, loud refusal. Never a silent misroute. |
| Old-code `global:main` accepts a registration after the flip | Legacy row; merged by readers, copied at the next new-code boot; a bucket-aware shard counts that ack until it sees `retired` (§5). |
| Old code wakes a bucket (alarm after a rollback) | Refuses on the bucket marker; writes nothing (§2.1). |
| Restore of `global:main` (CLI, dashboard or raw endpoint) | Flag written by `restorePrepare`, facts carried and re-read, occupancy rebuilt, readers merge all buckets meanwhile, copy cursor rolls back and re-copies, targets reseeded (§4.6). |
| Restore endpoint dies before clearing `dir_restoring` | Ignored once the nonce has a terminal outcome or a settled journal entry; `ember shards restoring clear` (§4.6). |
| Restore of an app shard | Meta rolls back: it re-registers if the bookmark predates its registration (no-op upsert); a replica target re-announces with `resync`; `dirReport.seq` stays higher than the stored one. |
| `SYSTEM` or D1 down at `global:main` boot | Background checks retry; meanwhile all buckets and lossy unknown; registration forwarding unaffected (§4.6). |
| `ember destroy`, then recreate | Worker, DOs and secrets gone; then D1 rows and `dir_*` deleted; new incarnation. |
| Environment recreated outside the new CLI | Next deploy sees `created_on` ≠ `worker_created_at`: `dir_*` reset, older D1 rows deleted, treated as new (§7.3). |
| Legacy row with an invalid name | Quarantined; guard not complete until it is re-registered or dropped (§9.2). |

## 11. Invariants

- **I1 (coverage):** a shard that committed a write under a `.e2ee()` schema, or wrote under an install-wide R2 prefix, has a row in its bucket, or in the legacy table while `legacy ≠ retired`, unless a recorded loss postdates its registration and it has not re-registered since. While that loss is unacknowledged the directory is lossy. Once it is acknowledged, the shard may be missing until it re-registers (at `dir_rereg_at`, ≤ W after the bump if it is active, else at its next activity); until then its install-wide R2 writes wait (§5), while its commits do not (the gate opens once per lifetime).
- **I2 (reads):** a page either fails, or contains every row acked before its occupancy read, plus some subset of the rows acked during the page's window (from the occupancy read to its last source answer), sorted by full identity and deduplicated on it; nothing that was never registered appears. `next` is non-null iff a distinct row follows (admin: plus the reproduced kind-boundary rule).
- **I3 (routing):** every writer and reader of an environment uses the same N, incarnation and hash, and a common protocol ≥ `P_FLOOR`; a mismatch is an error or a forward, never a silent misroute.
- **I4 (no singleton, D16):** with the layout known and acked, a shard's boot, first write, due jobs and steady state make 0 RPCs to `global:main`, `System` or `Auth`. Exceptions: `announceTarget` for new shards of kinds receiving `.replicated()` tables (until #220), a bucket's first-contact `dirOccupy`, and the buckets' legacy mirror (until retirement).
- **I5 (cost):** nothing in the catalog or registry is periodic per shard; per-bucket periodic work is ≤ 1 D1 row per hour plus, until retirement, ≤ 1 mirror RPC per ~1,000 new rows.
- **I6 (occupancy):** a row, or a `pending` group, in bucket b for group g ⇒ `(g, b)` is in `global:main`'s occupancy, or the bucket's `dirOccupy` for g has not returned yet, or occupancy is `rebuilding` and readers merge every bucket. A bucket acks no row of g before `(g, b)` is in occupancy or occupancy is `rebuilding`.
- **I7 (stickiness):** within an incarnation, layout never leaves `buckets`; N never changes; generation, `dir_loss_since`, `dir_loss_acked` and `legacy` never decrease in any store after reconciliation; `dir_loss_acked ≤ dir_loss_since`; a loss is acknowledged only when it and every earlier unacknowledged loss is recovered (§4.4).
- **I8 (archive scrub):** the audit-archive scrub of table T runs only when the incarnation has recorded no loss, unless `--accept-directory-loss`; and no shard writes plaintext rows of T under the install-wide prefix after the scrub unless it was missing from the scrub's set **and** the scrub ran with `--accept-directory-loss` (closed by #261's marker).
- **I9 (bucket role):** no app DDL, migration, bookmark or engine ever runs in a bucket's storage, under any version.

## 12. Test plan

| #218 acceptance criterion | Test |
|---|---|
| 10k shards booted → 0 RPCs to `global:main`, spread across every bucket | `packages/runtime/test/directory.test.ts` (workerd, secret present, no `.replicated()`): boot 10k named shards (non-`.e2ee()` and `.e2ee()`). #221 counters: shard-originated `global = 0`; bucket-originated `dirOccupy` = exactly one per occupied bucket and group, and mirror RPCs ≤ ⌈10k / 1000⌉ + N (both allowlisted). A second boot round → 0 everywhere. Spread, for each of 8 seeded name sets and for N = 32 and N = 256: every bucket within exact Binomial(10⁴, 1/N) quantiles at 5·10⁻¹⁰ per bucket and side (≈ 206..419 at N = 32, 8..83 at N = 256), so a uniform hash fails with probability < 2·10⁻⁶. |
| A registered shard booted daily for 30 simulated days → 0 directory RPCs; exactly 1 after a bump | Injected clock, recovery slice: 30 boots → `dir = 0`. Raise `EMBER_DIR_GEN` for its bucket → exactly 1 `dirRegister`, at `dir_rereg_at`, including when the shard only lives for one short boot (the alarm fires it); `dir_rereg_at` is gone afterwards; a `retry-after` moves it; a second bump computes a new one. A lower value → 0. |
| First `.e2ee()` mutation of a new shard = 1 bucket RPC | `examples/e2ee` workerd, kind already occupied: `dir = 1`, `global = 0`. With the bucket failing, the mutation resolves `Unavailable` and nothing is committed. With the secret absent or carrying another incarnation: `global = 1` (forward), counted under the absent-secret case. Before adoption: the legacy ack opens the gate. A pre-flip `.e2ee()` shard: 1 `dirRegister` before its first commit. |
| D1 writes per hour ≤ N + kinds, independent of shard count | Fake D1: 10k shards active for 3 simulated hours (sizes doubling on some, reports reordered, one report for a missing row) → ≤ N `shard_buckets` writes per hour, 0 `shards` writes, no full-table read in buckets (statement log), the newest report kept, the missing row re-registered. |
| `ctx.shards.list` over 5k shards = the same sequence as today | 5k names (ASCII, astral, U+E000–U+FFFF, kind-prefix pairs like `org`/`org2`, two kinds sharing a key) in a legacy `global:main` and in buckets, with overlaps (dual-read). For every `limit` in {1, 7, 100, 1000} and every cursor from the legacy run: identical `shards` and `next`. Same for `GET /api/_ember/shards` across kinds, including the kind-boundary page, and `kinds=all` against `ORDER BY shard`. `emberTest` uses the same comparator. Read-after-write: register, then list → present. |
| #203 coverage tests pass | CLI guard tests and the e2ee workerd coverage tests unchanged, plus: a failing bucket → not `complete`; lossy → not `complete` until `ack-loss`; old CLI + lossy → 503 → not `complete`; a quarantined row → `unchecked`; a `global:main` row in D1 → complete, `global:main` asked once; a pinned pre-bucket version on a bucketed environment → not complete; a pending restore → not complete. |

Plus: merge property test (random contents, `m` down to 1 to force refills, duplicates at boundaries, shared keys across kinds, injected transient and permanent failures) against a sorted array; `fanOut({ limit })` RPC counts at N = 32 and 256; hash vectors; the bucket role (marker before DDL, deferred boot with `ctx.id.name` undefined, old code refusing a marked bucket, I9 by statement log); layout, incarnation and protocol mismatch (forward, negotiation, `P_FLOOR` refusal); the incarnation race; the flip procedure step by step with a crash between every pair of steps (adoption before the secret, 404 on `start`, deployed version without support, prebuilt bundle, dashboard skew); the gradual refusal both ways and when capabilities are unreachable; copy crash/resume and quarantine with its exits (re-registration, `drop --yes`, audit record); the mirror (batching, cursor advance, rollback to a pre-bucket version shows ≤ 60 s of missing registrations); bucket PITR refusal; `global:main` restore through the CLI, the dashboard and a raw `POST /api/_ember/restore`, with and without `SYSTEM` and registry (flag set by `restorePrepare`, cleared by the endpoint, stale flag ignored after a terminal outcome, `restoring clear`, facts carried, occupancy rebuilt with a concurrent first write, non-blocking boot checks with System down); loss numbering (flip-lossy, ack, bump → lossy), ack refusals (bump not deployed, before W, flip before 24 h or copy incomplete, racing a newer loss), `--force` limits; `--purge-audit` refused after any loss and the archive gate holding a shard's archive until its registration is current; `reregister` resume and refusal when the latest upload is not deployed; `destroy` ordering and the `created_on` mismatch path; sentinels against every older-CLI command of §9.4 (the older CLI built from the previous release tag); the deletion marker (`rt_schema` suffix) and a rollback from the deletion release to the retirement release with `global:main` serving; `kinds=all` with a dropped kind; revoke targets only after a found row; capabilities with no DO call; dashboard and CLI against level 19 and level 20 runtimes in both modes; `ember dev` flip, mismatch message and `--reset`; `emberTest` existing suites unchanged and `failNext`.

### 12.1 The model check

The protocols that are not obvious (registration and occupancy under restores, losses and acks, the restore flag, the legacy copy, mirror and retirement, versions) are checked by an explicit-state model checker in `packages/runtime/test/directory-model/`, Node, pure state machines, like e2ee's `review2` property test, with a clock as an explicit step.

**Checker.** Breadth-first search with canonical states (sets sorted, symmetric actors ordered, the clock abstracted to the events that matter: "before W", "W elapsed", "24 h elapsed"). Visited states are stored as **64-bit hashes in typed arrays** (an open-addressing table over two `Uint32Array`s, 8 B per slot at a 0.5 load factor, so 10⁷ states ≈ 160 MB); the collision probability at 10⁷ states is ≈ n²/2⁶⁵ ≈ 3·10⁻⁶, which is stated in the output. Each run prints states, transitions, **transitions per second**, depth and peak memory, and fails if its budget is exceeded. It never cuts a budget silently.

**Steps** are a DO transaction, a D1 statement, one RPC send or one RPC delivery (awaits are separate steps); a single-threaded DO is atomic between awaits, so interleavings happen only there. Each DO has ≤ 1 message in flight, except **buckets, which have ≤ 2** (two concurrent first writes, or a write and a `dirKinds`). Crashes happen between any two steps of an actor. Integers are concrete and bounded: generation, `since` and `acked` range over 0..3, rowids over 0..4 with reuse after deletion.

**Liveness (Q9).** Every step is classed as **fault** (crash, loss, restore, rollback, version change, retry, `retry-after`, an unavailable binding) or **progress**. Under no further faults, every progress step brings the system closer to a goal, by construction of the model. The checker verifies, in one extra depth-first pass with two color bits per state, that the subgraph of progress steps has **no cycle** outside goal states, and that every state with no progress step enabled **is** a goal state. Together these show that, from every reachable state, any schedule without further faults reaches the goals, which is stronger than weak fairness. The goals are: the `.e2ee()` gate of a waiting shard opens; `legacy` reaches `copied`; `rebuilding` clears; `dir_restoring` is cleared or ignored; every loss becomes ackable (after the clock passes its W or 24 h).

**Sub-models.** One model of every actor at once would be far beyond 10⁸ states, so the check is split into five sub-models with stated abstractions (assume-guarantee: each sub-model assumes, as an atomic step, what another one proves):

| Sub-model | Actors and steps | Abstractions | Checks |
|---|---|---|---|
| **A. Registration and occupancy** | S1 (`.e2ee()`) and S2 in b0, S3 in b1 (another kind); buckets b0, b1 (≤ 2 in flight); `global:main` (layout not adopted / adopted, global or bucket mode, old or new code, occupancy, rebuild flag and epoch); the secret (absent, present, other incarnation); **adoption** (`start`) and the secret upload as separate steps; the gate; the archive gate; `dirKinds`; rebuild clear | a restore of `global:main` = "occupancy rows lost, flag set" (its mechanics are model C); no losses (model B) | I3, I6, I9, the gate rule (Q3), the archive gate; liveness: gate opens, rebuilding clears |
| **B. Losses, acks and the archive scrub** | registry counters and `dir_losses`; `global:main` mirror; two CLIs (`reregister` resumable, `ack-loss`, a deploy's reconciliation, a flip that starts lossy); S1 in b0, S2 in b1; bucket row loss; **the audit actor**: each shard's audit log with plaintext rows of T, its archive cron (gated), the R2 archive per shard, the scrub (with and without `--accept-directory-loss`), #261's marker on and off; the guard | registration and occupancy are one atomic step each (model A) | I1 with its carve-out, I7, I8, the purge rule (never a scrub while a shard with plaintext rows of T is outside its set, unless the flag), guard `complete` ⇒ coverage, Q1's trace (flip-lossy 1 → ack 1 → bump → since 2 > acked 1), every ack refusal of §4.4; liveness: every loss becomes ackable |
| **C. Restore of `global:main`** | `global:main` (prepare with the registry flag, restart, background checks, finish, settle); the restore endpoint (clears the flag; may die); the initiator: CLI, dashboard or raw endpoint (same path); System present, absent or down; registry present or absent; facts with concrete integers; occupancy rebuild over b0 and b1 (≤ 2 in flight); a concurrent first write; `restoring clear` | buckets reduced to their occupancy role; losses as two integers | I6, I7, "lossy unknown until both checks answer"; liveness: `dir_restoring` cleared or ignored, rebuilding clears |
| **D. Legacy copy, mirror, retirement, versions** | `global:main` old and new code with its legacy table (rowid reuse), copy cursor and quarantine; buckets with their mirror; two runtime versions with different `p`, each DO pinned (gradual split, flagged or out-of-CLI rollback, rollback to a version without the secret); retirement, deletion and its `rt_schema` marker; a reader with `m = 1` and a guard, each pinned to a version | registrations atomic (model A); no losses | I2 against the page window, I3, legacy completeness within the mirror bound, retirement only after the copy passed every legacy row and every version runs bucket-aware code, pre-bucket code refuses after deletion, the retirement release serves after deletion; liveness: `copied` reached |
| **E. The merge** | a property test, not a model: random sources, refills, duplicates, shared keys across kinds, failures | — | I2's ordering and `next` rule |

**Cost, honestly.** Revision 2's "10⁶–10⁷ states, < 2 min" for one model of everything was not credible and is withdrawn. Rough per-sub-model estimates, with a scenario budget of ≤ 2 crashes, ≤ 1 restore, ≤ 1 loss, ≤ 1 bump, ≤ 1 version change each way and ≤ 2 pages per reader: A ≈ 10⁶–10⁷ states (the 2-in-flight buckets dominate), B ≈ 10⁵–10⁶, C ≈ 10⁵–10⁶, D ≈ 10⁶–10⁷. At the 2–5·10⁵ transitions/s a JS checker of this kind reaches, with a branching factor near 10, A and D take 1–10 minutes each, B and C under a minute, and the liveness pass adds about as much again. Slice 1 builds the checker and model A's skeleton and measures it; each sub-model then gets a hard budget (≤ 2·10⁷ states, ≤ 10 min on a CI runner) and runs as its own job in a new `directory-model` CI row, in parallel. A sub-model that exceeds its budget is reduced in a stated way (one fewer shard, a smaller scenario budget), recorded in its file header, or, for B and C, whose state is small and whose properties are mostly liveness, ported to TLA+ and checked with TLC (decided at the end of slice 1 from the measured numbers). Locally, sub-models run one at a time (the heavy-suite lock applies).

## 13. PR slicing

Each slice < ~1,500 non-test lines. `main` is releasable after each. New behavior is opt-in until slice 8, and `global` mode is unchanged throughout. The 24 h re-registration path stays in `buckets` mode until slice 6 lands its replacement, so no slice drops self-healing before the recovery tools exist.

1. **Keyspace core:** hash + `bucketOf` in `packages/server` (vectors); the bucket role (§2.1: marker, deferred boot, refusal both ways); bucket RPCs (`dirRegister`, `dirPage`, `dirGet`, `dirImport`, `dirKinds` with `pending` groups, protocol negotiation, layout checks, PITR refusal, tables and insert-only counters); `global:main` occupancy and layout meta (`dirOccupy` refusing `b ≥ n`, `dirOccupancy`, rebuild); `dirStub` and a `dir` counter next to #221's; the model checker and model A's skeleton with its measured numbers. PLAN §18 gains remote test R18 (§14). No caller.
2. **Shadow registration, copy and mirror** (test flag only, not user-reachable): shards register in the bucket **and then** in `global:main` (dual write; the gate requires both), so the legacy table stays complete for every existing reader. Legacy copy (rowid cursor, quarantine and its exits, `ember shards quarantine`); the bucket→legacy mirror; `/shards/migration` (read).
3. **Readers:** merge with occupancy, refills, retries and full-identity dedup; `ctx.shards` (`list("global")` local, `fanOut` limit, `Unavailable` and the S ceiling documented); admin `kinds=all`, `lossy=ok`, capabilities `directory` (advisory, no RPC); the single guard rule; whole-catalog loads as `global:main` ∪ D1 (keyset, sentinel-filtered) ∪ `kinds=all` in both modes; `emberTest` comparator and `failNext` with existing suites unchanged. In `global` mode everything still reads legacy; tests run the merge in shadow mode.
4. **Flip core** (behind the test flag): the §9.1 procedure (preconditions, incarnation compare-and-set, sentinels, `start` before the secret, upload from the deployed script, `flip_at`), `ember shards migrate`, `created_on` reconciliation and `dir_*` reset, reserved names, `global:main` forward-or-refuse, the gate under a bucket-aware runtime (§5), persisted `dir_layout`, legacy write dropped in `buckets` mode, `--gradual` and rollback refusals, `destroy` ordering. 24 h re-registration and per-shard D1 upserts **kept**.
5. **Losses and restore safety** (the flip becomes reachable as experimental opt-in): loss counter and `dir_losses`, flip-time loss, `ack-loss <L>` with its criteria and compare-and-set, 503 `directory_lossy`, the `--purge-audit` refusal, the install-wide R2 gate and its hook in `@freecorps/ember-audit`; restore safety (§4.6: facts, runtime-owned `dir_restoring`, non-blocking boot checks, `ember shards restoring`); `announceTarget`, seeding and paged resync (§8). Must follow slice 3 (readers) and R18. If it exceeds the size budget it splits into 5a (losses and the audit gate) and 5b (restore safety and targets), with the opt-in reachable only after 5b.
6. **Recovery:** `EMBER_DIR_GEN`, W, `dir_rereg_at` (cleared after use), `retry-after`, resumable `ember shards reregister`, ack timing on `deployed_at`, `/shards/buckets`; the 24 h path removed in `buckets` mode. Opt-in stops being experimental.
7. **Registry and dashboard**, in one release: **7a** `dirReport` (`seq`, `unknown` → re-register), `shard_buckets` with incarnation, `ember shards ls` and MCP over the union, deploy notes, `--wait`, admin level 20 (`fields=report`, bounded `order=size&q=`, `stats`), runtime-picked revoke targets, metrics tagging; **7b** dashboard screens by registry layout and named features. Per-shard D1 upserts stop in `buckets` mode only once 7b is merged (a one-line switch in 7b), so `main` is releasable between them.
8. **Defaults:** new environments and new `ember dev` state start bucketed with N = 32; the migrate recommendation above 1M D1 rows; #221 allowlist update; release notes (the `fanOut` limit change, the admin token for `ember shards ls`, minimum CLI and dashboard versions); PLAN §5, D4 (System no longer "catalog") and contracts.md rewritten.
9. **Retirement** (a later release): **9a** `migration/finish`, dual-read and mirror removed, and the `rt_schema` suffix accepted on `global:main`; **9b** (one release after) legacy rows deleted, writing the suffix.

Not a #218 slice: #261, the install-wide per-table scrub marker in `@freecorps/ember-audit` (§4.4).

**Compatibility.** Existing data is copied, never rewritten in place, and `registeredAt` is preserved. Clients (web, RN, offline adapters) are unaffected: the catalog never reaches a client and no wire format changes. Existing environments change nothing until they opt in. Older CLIs and dashboards keep working against `global` environments; on bucketed environments they fail closed (§9.4). Apps need no code change; the only API-visible change is the documented `fanOut` limit (§6.1).

## 14. Platform facts

| Fact | Status | Where it matters | Measured by |
|---|---|---|---|
| `ctx.id.name` is set inside a DO reached through `idFromName` (undefined through `idFromString`, `newUniqueId`, names > 1,024 bytes, and alarms created before 2026-03-15) | **Verified:** developers.cloudflare.com/durable-objects/api/id/. Not yet checked across user compatibility dates, the CLI's pinned Miniflare and `vitest-pool-workers` | C1, §2.1 (persisted marker; deferred boot; `equals` fallback) | R18, slice 1 test |
| A Durable Object runs one version for the whole of a gradual deployment | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/ (Durable Objects section) | §9.5 gradual refusal, §4.1 negotiation | — |
| Subrequest limit: Free 50, Paid 10,000 (configurable up to 10M through `limits`) | **Verified:** developers.cloudflare.com/workers/platform/limits/ | §6.1 budget, default N | — |
| DO RPC / stub calls count as subrequests | **Assumption** (not stated; the page defines a subrequest as "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1"). The design budgets as if they count. | §6.1, default N | R18, before slice 5 |
| DO RPC counts against the 6 simultaneous connections | **Assumption** (DO calls are not in the page's list). If they count, they queue (latency only). | §6.1 concurrency | R18 |
| A version captures its bindings; changing a secret creates a version; `wrangler secret put` deploys it immediately | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/ and …/configuration/secrets/ | §4.3, §9.1 (a bump or a flip is a new version) | — |
| Whether the secrets API builds the new version on the latest upload or on the deployed version | **Unknown**; the design avoids it (`reregister` and the flip upload from the deployed version) | §4.3, §9.1 | — |
| A rollback (or gradual split) serves the old version's secret values, or none | **Assumption**, consistent with the above but not stated (the rollbacks page only says resources are unchanged). The design is safe either way: absent → persisted `dir_layout` or §4.2's forward; lower → ignored. | §4.2, §4.3, §9.5 | R18 |
| Uploads with `keep_bindings: ["secret_text"]` keep existing secrets | **Relied on in production** (`EMBER_AUTH_SECRET`, `EMBER_E2EE_SEEN`); the API reference text was not confirmed | §4.1 | R18 |
| A plain var with a secret's name deletes the secret | **Verified:** developers.cloudflare.com/workers/configuration/secrets/ | §4.1 (reserved names) | — |
| A script's `created_on` is stable across Script PUTs, version uploads and deployments, and changes only when the script is deleted and created again | **Assumption** (the API returns it; stability is not stated) | §7.3 recreated-environment detection | R18 |

**R18** (new row in PLAN §18, run on a disposable Worker): an action making 60 and 10,100 DO RPCs on Free and Paid; 64 concurrent DO RPCs timed against 6; a secret set, then a rollback and a gradual split to a version without it, reading the secret from both; an upload with `keep_bindings`; `ctx.id.name` in a DO under the oldest and newest supported compatibility dates, the CLI's Miniflare and `vitest-pool-workers`; whether `idFromName` and DO SQLite merge two names differing only in lone surrogates, and what the legacy table stores for them; `created_on` before and after a Script PUT, a version upload with deployment, a secret change and a delete-and-recreate.

## 15. Open questions

- **Q1** Keyed hash (SipHash with a per-environment secret recorded like N) against adversarial shard names? It costs one more value that must never change. This note says no.
- **Q2** Is N = 32 the right default (P6, §2)? It removes plan detection and fits Free; the costs are a longer W and a 1.5B ceiling. The decision's fallback: keep 256 and require an explicit `directory.buckets` on a new environment whenever R18 shows DO RPCs count, refusing its flip without it.
- **Q3** #249: bounded reactive projection in `global:main` versus the bucketed `proj` namespace for its operator console. This is #249's decision (§3).
- **Q4** Should target seeding (§8) be skipped when #220 lands in the same release as the default flip?

## Appendix A: review resolutions

Section numbers in the round 1 and round 2 tables refer to the revision that resolved them; later revisions moved some sections and replaced some mechanisms (round 3 lists what it superseded, S1–S8).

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

### Round 3

Revision 3. Manager decisions on two reviews of revision 2 (9c6edae6): correctness Q1–Q9 plus minors, compatibility P1–P8 plus minors. Round 1 and 2 decisions stand unless a row below or a simplification (S1–S8) supersedes them.

**Simplifications.** Each one removes a class of problems rather than patching each; every invariant and every round-3 fix is kept.

| # | Simplification | What it removes | Why nothing is lost |
|---|---|---|---|
| S1 | **No D1 copy phase, no move to `shards_frozen`, no `origin = registry`.** D1 rows stay where they are; the new CLI reads `global:main` ∪ D1 ∪ `kinds=all` in both modes. | P1's always-quarantined `global:main` D1 row; P2's "environments flipped in slices 4/5 stuck in `copied`" and the repeated D1 passes; the D1-phase minors (cursor and high-water mark, delete by copied key list, `shards_frozen ON CONFLICT`, indexed paging and re-runs, "post-freeze D1 pass finished" store); round-2 N9's D1 re-run after a restore; N10's import filter (now a read filter); N11's move; ≈ 2 D1 row writes per existing shard at the freeze, and the period in which older CLIs saw a shrinking list. | Coverage: §6.3 argues the union is complete (a shard lost from the legacy table is in D1 or covered by the flip loss). Older CLIs fail closed through sentinels (P2, §9.4); older dashboards are excluded by the flip's dashboard check (P5); D1-only shards never reached `ctx.shards` anyway. |
| S2 | **Sentinels are inserted before any flip step**, not at a freeze. | The window in which an older CLI could act on a partial D1 list. | Older CLIs fail closed from the first moment the directory can diverge from D1 (§9.4). |
| S3 | **Default N = 32** (allowed by P6). | Plan detection (revision 2's §15 Q2) and a plan-dependent default flip; a page that cannot fit the Free plan. | Arithmetic in §2 and §6.1: 100M shards = 453 MB and 312/s (burst) per bucket; 1B = 4.5 GB per bucket, under the 7 GB alert; one page ≤ 34 RPCs. The costs (W 8× longer, 1.5B ceiling) are stated, and an environment picks a larger N at its flip. Kept open as §15 Q2. |
| S4 | **One guard rule** instead of rules (a) and (b). | The rule-(b) preconditions (`copied` reached by a post-freeze D1 pass). | Follows from S1: the union is read in both modes (§6.3). |
| S5 | **Shards persist `dir_layout` from any authoritative ack.** | The 24 h path coming back after a rollback to a version without the secret (a correctness minor), and the secret's role after a shard's first registration. | The ack carries the same record the secret would, from `global:main` or a bucket that adopted it (§4.2, §9.5). |
| S6 | **One flip procedure** for new environments, opt-in deploys and `ember shards migrate`, built like `reregister`'s upload from the deployed script. | Three flip paths; the window between secret upload and adoption (Q3). | §9.1. |
| S7 | **One refusal mechanism for old code:** the bucket marker (`rt_schema = "dir"`) and the deletion marker (`rt_schema = "<n>+catalog"`) both rely on today's refusal of a non-numeric runtime schema. | A new meta marker that pre-bucket code could not understand; P4's global `RUNTIME_SCHEMA` bump. | `runtimeSchemaAhead` (`shard.ts:253`) already refuses before any DDL (§2.1, §9.2). |
| S8 | **The model check is split** into five sub-models with assume-guarantee abstractions. | One model of every actor at once, which would be far beyond 10⁸ states. | Each sub-model states what it takes as atomic from another, and the union of checks covers every protocol (§12.1). |

**Decisions implemented as a variant** (each keeps the decision's intent and is stricter or equivalent):
- **Q2:** a `bump` loss is also recovered by a *later* bump whose scope covers the same buckets, so an abandoned bump cannot block acknowledgements forever; `--force` waives only the time conditions.
- **Q4:** the flag is written inside `global:main`'s `restorePrepare` (runtime code, keyed by its nonce) **before** it schedules the restore, rather than by the endpoint after `restorePrepare` returns: a restart between the two would otherwise apply the restore with no flag. The endpoint clears it.
- **Q7:** the install-wide R2 gate requires a *current* registration (`dir_registered` and `dir_gen ≥ need(b)`), not only `dir_registered`, so it also holds after a bump.
- **P2:** one sentinel per kind (with an invalid key) rather than one per environment, because an older CLI's `--kind k` filter (`startsWith("k:")`) would drop a single `_ember:…` row and act silently on the partial list.

**Open objections:** none. One consequence worth stating: with Q6, an environment that flipped lossy (any past restore of `global:main`) needs `--accept-directory-loss` for every `--purge-audit` archive scrub until #261 ships its marker.

| Finding | Resolution | Section |
|---|---|---|
| Q1 the lossy mark shares numbering with `dir_gen`; after a flip-time ack the first real loss is invisible | Losses have their own counter, allocated by compare-and-set `since = max(since, acked) + 1`, never derived from a generation; the flip loss uses the same counter; the trace "flip lossy (1), ack (1), bump → 2 > 1" is a test and a model-B check | C6, §4.4, §12, §12.1 |
| Q2 `ack-loss` can acknowledge an unrecovered loss or an undeployed bump; the flip mark has no bump | `ack-loss <L>` names the loss; refused unless every unacknowledged loss up to L is recovered (bump: `deployed_at` recorded + W; flip: `flip_at` + 24 h + `legacy ≥ copied`); compare-and-set `acked = L WHERE since = L` | §4.3, §4.4, I7 |
| Q3 the flip window between secret upload and adoption wedges or bypasses the gate | The flip runs only against a deployed version with bucket support; `start` (adoption) before the secret; the gate counts any ack received by bucket-aware code, including `global:main`'s in `global` mode while `legacy ≠ retired`; adoption is a model-A step | §5, §9.1, §12.1 |
| Q4 `dir_restoring` has no owner; non-CLI restores never set it | Written by `global:main`'s `restorePrepare` through `EMBER_REGISTRY`, cleared by the restore endpoint, keyed by the nonce; ignored once the nonce has a terminal outcome or a settled journal entry; `ember shards restoring clear`; dashboard and raw restores covered; without a registry, the System journal | §4.1, §4.6 |
| Q5 the occupancy rebuild can clear while a first write is in flight | The bucket commits `_ember_dir_kinds(g, pending)` before `dirOccupy`; `dirKinds` returns pending groups; buckets have 2 messages in flight in the model | §2, §4.5, I6, §12.1 |
| Q6 the archive-scrub timing rule in I8 is unsound | Any recorded loss refuses the scrub unless `--accept-directory-loss`; timing clause dropped; #261 rescoped to an install-wide per-table scrub marker checked by every archiver (issue #261 edited) | §4.4, I8, §13 |
| Q7 `buckets` mode loses D1's independent coverage path for shards the gate does not hold | Every write under an install-wide R2 prefix (the audit archive) requires a current registration, through an internal runtime hook | C7, §5, I1 |
| Q8 `_ember_bcast_targets` at 100M and single-transaction resyncs | Storage and CPU exception stated in the Goal (≈ 9 GB at 100M receiving shards); known-target resyncs paged through the alarm; #220 is the fix | Goal, §8 |
| Q9 model gaps | Five sub-models; liveness under no further faults (gate opens, `copied`, rebuild clears, `dir_restoring` cleared, losses ackable); adoption; restores from the dashboard and the raw endpoint; the audit actor (archive, R2, scrub, #261 marker) checking I8 and the purge rule; concrete integers 0..3; 2 in-flight messages for buckets; transitions/s printed; 64-bit hashes in typed arrays; honest cost per sub-model and a TLC fallback for B and C | §12.1 |
| Q-minor: bucket role before the app engine boots | Persisted marker in `rt_schema`, deferred boot when the name is unknown and storage empty, old code refuses | §2.1, I9 |
| Q-minor: stale `dir_rereg_at` | Deleted in the same meta write as the re-registration | §4.3 |
| Q-minor: `dirReport.seq` after a shard restore | `seq = max(last + 1, now_ms)` | §7.1 |
| Q-minor: `dirReport` for an unknown row | Not applied, not acked; the shard re-registers | §7.1 |
| Q-minor: D1-phase cursor, high-water mark, delete by key list, `shards_frozen ON CONFLICT` | Removed with the D1 phase (S1) | — |
| Q-minor: "older CLIs stop" claim | Replaced by the per-command outcomes with sentinels | §9.4 |
| Q-minor: a store for "post-freeze D1 pass finished" | Removed (S1, S4) | — |
| Q-minor: System/registry checks at `global:main` boot | In the background, never in `blockConcurrencyWhile`; failure = all buckets, lossy unknown, retried from the alarm | §4.6 |
| Q-minor: `dirOccupy` with `b ≥ n` | Refused | §4.1 |
| Q-minor: never-contacted buckets under "all buckets" | Answer an empty page | §4.5 |
| Q-minor: a permanently down bucket blocks the rebuild | Stated | §4.5, §10 |
| Q-minor: copy counters | Count inserts only | §2 |
| Q-minor: `order=size&q=` at 1B | Bounded to 100,000 index entries per bucket call, `partial` + resume cursor | §6.2 |
| Q-minor: rollback to a pre-secret version reinstates the 24 h load | Persisted `dir_layout` (S5); 1,157 RPC/s quantified for a runtime without it; CLI refusal | §9.5, §10 |
| P1 `global:main`'s D1 row always quarantined, so the guard is never complete | No D1 import at all (S1); the CLI prepends `global:main` and dedups; quarantine only for legacy rows with invalid names; exits: dropped when the name re-registers, `ember shards quarantine ls\|drop --yes` (recorded); a test with a `global:main` D1 row | §6.2, §9.2, §12 |
| P2 older CLIs act silently on partial D1 lists; environments flipped in slices 4/5 stuck in `copied` | Per-kind sentinel rows with invalid names, inserted before any flip step and kept forever; each older command's outcome listed; no D1 phase to get stuck in (S1) | §7.3, §9.4 |
| P3 stale registry `dir_*` and `worker_created_at` after a recreate outside the new CLI | Every deploy compares `worker_created_at` with the live `created_on`; a mismatch resets `dir_*`, deletes older D1 rows and treats the environment as new; no registry layout pushed into a `global:main` without a matching creation time; `created_on` stability in §14 and R18 | §4.1, §7.3, §14 |
| P4 the global `RUNTIME_SCHEMA` bump is unreadable by the previous release | Expand/contract: `rt_schema = "<n>+catalog"` written only on `global:main`, in the deleting transaction; accepted from the retirement release (9a); app shards and buckets unchanged; test: deletion, then rollback to the retirement release with `global:main` serving | §9.2, §12, §13 |
| P5 slice 7 flips existing environments automatically | New environments default to `buckets`; existing ones flip only on `directory.layout: "buckets"` or `ember shards migrate --yes`, consequences printed; recommendation above 1M D1 rows; flip refused when the linked dashboard lacks bucket support unless `--force-dashboard-skew`; flip-loss ack criteria spelled out | Goal, §4.4, §9.1 |
| P6 `fanOut` ceiling drop | "No DX change" dropped; the regression is in the Goal, contracts.md and the release notes; default N = 32 proposed with its arithmetic (S3), the explicit-N alternative kept as §15 Q2 | Goal, §2, §6.1, §15 |
| P7 out-of-CLI rollback leaves `ctx.shards` partial until deletion | Buckets mirror new registrations into the legacy table until retirement (≤ 1 RPC per ~1,000 rows, from the alarm), with the copy cursor advanced past mirrored rows | §9.2, §9.5 |
| P8 capabilities derive the layout from the secret, yet the dashboard and CLI decide on it | The dashboard decides by `environments.dir_layout` or `/shards/migration`; the CLI by `/shards/migration` or the registry; capabilities advisory, documented per version | §4.1, §7.2 |
| P-minor: build marker from the bundle; 404 on `start` | Unknown or prebuilt = no support; a 404 aborts the flip | §9.1 |
| P-minor: "100% deployment" wording | "deployed to 100% of traffic" | §4.3, §9.1 |
| P-minor: `--gradual` refusal when capabilities cannot be read | Fails closed (unreachable, no token, prebuilt) | §9.5 |
| P-minor: pre-bucket `global:main` in an out-of-CLI split | Its legacy ack counts while `legacy ≠ retired` | §5 |
| P-minor: seeding when `copied` is reached and when the flip starts lossy | Added to the seeding triggers | §8 |
| P-minor: `announceTarget` retries | At boot and tick while `bcast_announced` is unset | §8 |
| P-minor: the `export --all` claim | Corrected | §9.4 |
| P-minor: gate the freeze on the dashboard slice | Slices 7a and 7b ship in one release; per-shard D1 upserts stop only once 7b is merged | §7.1, §13 |
| P-minor: `emberTest` semantics and limits | Keeps "shards the test touched"; existing suites unchanged | §9.6 |
| P-minor: `ember dev` layout mismatch | Refused with the fix named (`--reset` or the matching `ember.json`) | §9.6 |
| P-minor: metrics | Bucket executions tagged `_dir`, excluded from cost-by-kind and `ember metrics` totals | §7.1 |
| P-minor: D1 paging on an indexed key; `shards_frozen` re-runs | Keyset pages on the primary key; no `shards_frozen` (S1) | §6.2 |
| P-minor: `destroy` ordering | Registry rows deleted only after the Worker's deletion succeeded | §7.3 |
| P-minor: `kinds=all` comparator and duplicate check | Full identity (kind and key) | §6.1 |
| P-minor: admin token for `ember shards ls` | Release-noted | §7.2, §13 |
