# Shard catalog: a bucketed directory (#218)

> **Status:** design, not implemented (revision 4). Part of epic #250 (Hyperscale 0). Supersedes, once its slices land, the "Targets = catalog" paragraph of contracts.md "Replicated tables", the "Shard catalog" bullet of contracts.md "Telemetry, registry, and dashboard", and the catalog parts of "`ctx.shards`", "Deploy: … `ember shards`", "Dashboard", "PITR / `ember restore`", "Embedding the runtime in an existing Worker" and "E2EE: migrations" (#203). Until then contracts.md describes the code. Each slice updates contracts.md for what it ships. Review rounds 1–4 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions) (revision 4: [Round 4](#round-4)). **The new operator and API surface is listed in [§15](#15-public-surface) and needs the project owner's approval before implementation**, because #218 says "DX contract: None".
>
> **Goal:** in the `buckets` layout, the catalog and registry cost O(1) per shard lifetime, nothing is periodic per shard, no singleton is on the path of a shard's first write except a one-time first contact per (kind, bucket) (D16, #221), and 100M (and 1B) shards fit. **New environments** use the `buckets` layout by default; **existing environments** keep today's `global` layout until they opt in (§9.1). The #218 acceptance criteria are measured on a new environment in the `buckets` layout, where a shard's boot, registration and first write make **0 RPCs to `global:main`**. `ctx.shards.list/fanOut` keep shape, order and cursor; `ember shards ls` keeps its columns. Stated exceptions:
> - **Replication targets stay in `global:main` until #220.** A new shard whose kind receives `.replicated()` tables (including every app using `@freecorps/ember-flags`) announces itself once to `global:main`, and `global:main` keeps one `_ember_bcast_targets` row per receiving shard (≈ 90 B): 100M receiving shards ≈ 9 GB, above `global:main`'s 7 GB alert, so until #220 replaces broadcast targets with snapshot pulls the 100M goal holds only for receiving kinds up to ≈ 70M shards, and every replicated write still fans out per target (§8). The "0 RPCs to `global:main`" criterion is measured on a schema without `.replicated()` tables.
> - **Environments migrating from `global` keep a bounded path to `global:main` until retirement:** the buckets' legacy mirror (≤ 1 RPC per bucket per minute while rows are queued, and ≤ 1 per 1,000 rows), one extra source per reader page (the legacy table), and a forward for shards that do not know the layout yet (§9.2). It ends at retirement and is tested separately from the new-environment criterion (§12).
> - **A new shard's first commit waits for one bucket RPC** (its registration, F1): a new shard cannot commit while its bucket (1/N of new shards) is unavailable, and the first shard of a kind in a bucket also waits for the directory root's first contact (§5). Reads never wait.
> - **A documented `fanOut` limit change.** If Durable Object RPCs count as subrequests (R18), a page of `ctx.shards` costs 1 + k + R subrequests instead of 1 (plus 1 until retirement), so one `fanOut` over a kind that occupies every bucket fits ≈ 9,660 shards on Paid (≈ 9,990 today) and ≈ 17 on Free (≈ 49 today) at the default N = 32 (§6.1). The audit component's daily archive fan-out has the same ceiling. This is a DX regression, stated in contracts.md "`ctx.shards`" and in the release notes. Existing environments see it only after they opt in.
> - **Older CLIs and dashboards stop working on a bucketed environment's whole-catalog commands** (they fail closed, §9.4); the release notes give the minimum versions.

## 0. Decisions

| # | Decision |
|---|---|
| C1 | **Buckets and the directory root are `Shard` instances**: buckets `_dir:<b>` (`b` = 0..N−1, decimal, unpadded) and the root `_dir:root`. D4 is unchanged (no new DO class). `_dir` cannot be an app kind (`isValidShardName` requires a kind starting with a letter), so the Worker, `ctx.onShard`, `fanOut` and **every** admin endpoint refuse these names, PITR endpoints included. The runtime reaches them only through `dirStub(env, b)` and `rootStub(env)`, which always use `idFromName` and never a location hint. The role is **persisted before anything else runs** and never inferred twice (§2.1): neither ever creates an app engine, runs DDL, a migration or a bookmark, and pre-bucket code refuses to boot them. |
| C2 | **`b = murmur3_x86_32(utf8(routeKey), seed 0) mod N`**: pure integer JS (`Math.imul`), synchronous (usable inside mutations, which #248 needs), in `packages/server`, with SMHasher reference vectors pinned in tests. Catalog `routeKey` = the full shard name, canonicalized with `toWellFormed()` (§2). |
| C3 | **One layout record per environment, sticky:** `{ layout: "buckets", n, incarnation }`. Its authority is the **root's** meta, which adopts it before any secret exists (§9.1). The CLI reserves the incarnation in the registry with a compare-and-set and mirrors the record into the Worker **secret** `EMBER_DIR_LAYOUT`. Only three operations write the directory secrets, each under the registry's **directory operation lease** (§4.1): a flip, a new environment's first upload, and `reregister`. Ordinary deploys never re-send them (uploads keep secrets). Once `buckets`, an environment never returns to `global`. **N defaults to 32** and is fixed at the flip; a different N is refused at every layer (§2, §4.1). |
| C4 | **One generic keyspace per bucket:** namespaces `shards` (this issue), `gidx` (#248) and `proj` (#249), each its own table with its own route key and order key (§3). |
| C5 | **Register once.** A shard calls its bucket again only when it never registered, or when the environment's **directory generation** for its bucket is higher than the one it recorded (§4.3). The 24 h re-registration stays (against the bucket) until the recovery slice lands (§13). |
| C6 | **Buckets and the root are never restored.** They hold a derived index and the directory's own facts, not app data: they take no bookmarks, refuse the PITR RPCs, and are outside `ember restore --all`. Recovery is a CLI-owned generation bump (`ember shards directory reregister`). **Every loss is a named object** with its own number from one monotonic loss counter (one allocator per environment, §4.4); the directory is lossy while an unacknowledged loss exists, and `ack-loss <L>` acknowledges a loss only once its recovery demonstrably ran on every active version. |
| C7 | **The gate.** In the `buckets` layout **every** named shard (not only `.e2ee()` schemas) commits nothing before it is registered (F1). In the `global` layout the rule is today's, unchanged (K2). Failure mode unchanged: fail closed, `Unavailable` (§5). |
| C8 | **Readers merge only occupied buckets.** The root keeps the set of occupied `(namespace, group, bucket)` triples; one uncached RPC per page returns it, and the page is a k-way merge of those buckets (plus, until retirement, the legacy table in `global:main`) in code-point order (= SQLite `BINARY` over UTF-8). Output and both cursor formats are identical to today's. Each source call is retried a bounded number of times; then the page succeeds on every source or fails: never a partial page. A reader that does not know the layout uses today's path unchanged (§6.1). |
| C9 | **Registry:** no per-shard D1 write in `buckets` mode. Existing D1 rows stay where they are and the new CLI keeps reading them as one more source (D1 ∪ directory). There is **no D1 copy phase and no move**. Per-kind **sentinel rows** with invalid names make older CLIs fail closed (§7.3); the CLI inserts them, and the root inserts the sentinel of a kind it sees for the first time (K12). Each bucket keeps incremental per-kind counters and writes ≤ 1 D1 row per hour, only when they changed. |
| C10 | **Replication targets until #220:** `global:main.announceTarget` once per new receiving shard (plus `resync` after its own restore). A change of the replicated set bumps an O(1) **resync epoch** and seeds missing targets by walking occupied buckets; known targets resync lazily from the drain (§8). |
| C11 | **Migration:** existing environments opt in explicitly (`directory.layout: "buckets"` per environment, or `ember shards directory migrate --yes`); new environments start bucketed from their first upload. The flip runs only against a **deployed** version that already supports buckets: the root adopts the layout first, then the CLI uploads the secret (§9.1). A resumable, idempotent copy of the legacy table runs in `global:main`'s alarm; buckets mirror new registrations back into the legacy table until retirement; dual-read until retirement. **Retirement and deletion of the legacy rows happen only through an explicit command** with `--yes` (K3). While `buckets`, a `--gradual` deploy whose versions differ in bucket support or directory protocol is refused. `global` mode stays supported indefinitely (embedded runtimes without the CLI). |
| C12 | **`global:main` holds no directory fact that matters across its own restore.** What rolls back with it (the legacy table, the copy cursor, broadcast targets, its cached layout) is re-derived or floored (§4.6), so a restore of `global:main` needs no fact carry, no registry flag and no boot check. |

## 1. Today (numbers this note removes)

- Re-registration every 24 h of activity: at 100M active shards, 100M / 86,400 s ≈ **1,157 RPC/s** to `global:main` (one DO, ~1k req/s).
- `_ember_shard_directory` at ~150 B/row: 100M rows ≈ **15 GB** in one DO (limit 10 GB).
- D1 upsert per active shard at most every 50 min: 100M / 3,000 s ≈ **33k writes/s** to one D1, plus one forced upsert per shard per schema-changing deploy.
- `.e2ee()` first writes, due jobs and imports of a new shard wait on one RPC to `global:main`.
- `ctx.shards.list` (including `list("global")`) is one RPC to `global:main` per page (`actions.ts:374` → `shard.ts:1795`).
- Whole-catalog loads read the whole D1 list in one query: `ember shards ls`, `restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight` (`main.ts:486,736,914,997,1169`). Only the #203 guard (`preflight.ts:495`) and the `--purge-audit` archive check (`e2ee.ts:585`) also read `global:main`'s directory.

## 2. Bucket layout

**Hash.** Murmur3 x86_32 because it is synchronous (SHA-256 through WebCrypto is async; #248 computes buckets inside the mutation transaction), fully specified on 32-bit integers (identical in V8, JSC, Hermes and Node), and its final avalanche makes the low bits uniform. It is unkeyed: an attacker who can create shards can aim at one bucket, but every created shard costs them one registration, and a bucket absorbs ~1k req/s (§16 Q1). Routing validation is **not** tightened: a name with a lone surrogate stays a valid, routable shard. Only the catalog canonicalizes: its route key and stored key use `toWellFormed()` (U+FFFD, which is what `TextEncoder` produces). Because the canonical name may not route to the shard that registered it, a registration whose name differs from its `toWellFormed()` sets the row's `malformed` flag, and such rows are listed **`unchecked`**: the #203 guard is not complete and the archive scrub is refused while one exists (F14), unless R18 shows that `idFromName` already canonicalizes (then the flag is dropped). R18 also records what today's legacy table stores for such names; the copy flags the same rows.

**N.** `ember.json` `directory: { buckets }` (per environment, a power of two, 16..4096, **default 32**) is honored only before the environment's flip; afterwards a different value is refused with `DirectoryLayoutError`. Why 32 (P6): it is the largest power of two for which one `ctx.shards` page fits the Free plan's 50 subrequests even if DO RPCs count (1 + k + R ≤ 50 needs k ≤ 47), so no plan detection is needed for the default; it keeps 1B shards under each bucket's alert; and it cuts the cost of scans 8× against N = 256. What it costs: each bucket carries 1/32 of the traffic and of the outage blast radius, the recovery window W after a bump is 8× longer than at N = 256 (§4.3), and the ceiling is ≈ 1.5B shards. An environment expecting more than 1B shards, heavy `gidx`/`proj` use, or a short W picks a larger N before its flip. **N > 32 and the plan (K8):** the flip reads the account's Workers plan; it refuses N > 32 on a plan confirmed as Free and warns when the plan cannot be read (§14).

**Catalog row** (`_ember_dir_shards`, `WITHOUT ROWID`, `PRIMARY KEY (kind, key)`): `kind, key, registered_at, gen, origin, malformed, schema_id, db_size, last_write, reported_at, report_seq`. `gen` = the highest directory generation a registration of this row carried (§4.3). `origin` = `shard` (a registration by the shard or a forward) or `legacy` (copied from `_ember_shard_directory` and not re-registered since); a registration sets `shard`. `schema_id` → `_ember_dir_schemas(id, version)`, since a schema version is a 64-char hex hash. A secondary index `(db_size DESC, kind, key)` serves the dashboard's largest-shards view.

**Counters (F13).** In the same transaction as every registration, import and report:
- `_ember_dir_stats(kind, schema_id, shards, bytes, newest)`: `shards` is incremented **only when a row is inserted** and never decremented (rows are never deleted), so it is the insert-only total that sizes W (§4.3); `bytes` and `schema_id` move with each applied report;
- `_ember_dir_gen_counts(gen, n)` and `_ember_dir_origin_counts(origin, n)`: updated on **every** transition of a row's `gen` or `origin` (−1 on the old value, +1 on the new one), so "rows at or above g" and "rows still `legacy`" are exact.

**Kinds held** (`_ember_dir_kinds(grp, at)`) records the groups whose occupancy the root acknowledged (§4.5).

**Sizes.** Row ≈ 8 (header) + 3 (kind) + 26 (ULID key) + 5 integers × ~5 B + 4 small integers ≈ 66 B → ~88 B on disk at 75% page fill, plus ≈ 60 B for the size index: **≈ 145 B per shard** (rounded; the extra flag byte changes no figure below).

| Shards | Total | Per bucket, N = 32 | Share of 10 GB | Per bucket, N = 256 |
|---|---|---|---|---|
| 100M | 14.5 GB | 453 MB | 4.5% | 57 MB |
| 1B | 145 GB | 4.5 GB | 45% | 566 MB |
| Ceiling at the 70% alert | 7 GB × N / 145 B | **≈ 1.5B shards** | — | ≈ 12.4B shards |

The `gidx` and `proj` namespaces share each bucket's 7 GB, including their per-source watermarks and outbox cursors (§3). `GET /api/_ember/shards/buckets` shows each bucket's size against the alert (§6.2). The root holds only occupancy (≤ 3 namespaces × groups × N rows) and a few facts: kilobytes.

**Request rates per bucket** at N = 32 (ceiling ≈ 1k req/s per DO, so ≈ 32k req/s per environment):
- registrations, 100M shards created over a year: 3.2/s total = **0.1/s per bucket**; a 10k/s sign-up burst = **312/s per bucket**;
- schema reports after a schema-changing deploy: each shard sends its report at a persisted time `migrated_at + hash(name) mod 1 h` (F11), so 10M shards active in the hour after the deploy send 2,778/s in total = **87/s per bucket** (without the jitter they would all report within minutes of the deploy, which resets every DO);
- the one-time re-registration of legacy shards (§9.3), 100M active shards spread over 24 h: **36/s per bucket**;
- re-registration after a generation bump: ≤ 100/s per bucket by construction of W (§4.3), and an overloaded bucket pushes callers back (`retry-after`);
- the legacy mirror (§9.2): outgoing only, ≤ 1 RPC per minute while rows are queued and ≤ 1 per 1,000 rows.

The worst coincidence (burst + reports + bump + legacy re-registration) is 312 + 87 + 100 + 36 ≈ **535/s per bucket**, about half the ceiling. The root receives at most N × groups `dirOccupy` calls per environment ever, plus one occupancy read per reader page, which is what `global:main` receives per page today.

### 2.1 Roles: bucket and root

A `Shard` decides its role in `boot()`, before `bootCurrent` creates runtime tables or takes the `deploy:` bookmark:
1. If `_ember_rt_meta.rt_schema` holds the **directory marker** (`"dir"`, a non-numeric value), it is a directory DO; its meta `dir_role` (`bucket:<b>` or `root`, written in the same first transaction) says which. Pre-bucket code reads any non-numeric `rt_schema` as `RuntimeSchemaTooNew` and refuses before any DDL (`runtimeSchemaAhead`, `shard.ts:253`), so an old pinned or rolled-back version woken by a directory DO's alarm writes nothing.
2. Else, if `ctx.id.name` is `_dir:root` or starts with `_dir:` followed by a decimal, it is that role: its first transaction writes the marker and `dir_role`, then the role's tables.
3. Else, if `ctx.id.name` is undefined (§14) **and storage is empty**, the boot is deferred: no table is created until the first call says which role it is (an app request, or a directory RPC whose target passes `idFromName("_dir:" + b).equals(ctx.id)` or `idFromName("_dir:root").equals(ctx.id)`).
4. Else it is an app shard (today's boot, unchanged).

A directory RPC that reaches an app shard (the `equals` check fails) is refused; an app request that reaches a directory DO is refused; a bucket RPC that reaches the root, or the reverse, is refused.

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
| `{ layout, n, incarnation }` | the root's meta (sticky) | registry `environments.dir_layout`, `dir_buckets`, `dir_incarnation` (reserved by compare-and-set); secret `EMBER_DIR_LAYOUT` = `buckets:<n>:<incarnation>`; each bucket's meta (from the root); each shard's meta `dir_layout` (from an authoritative ack, §4.2); `global:main`'s meta (a cache used to forward, floored by the secret, §4.6) | goes back to `global`; changes `n` or incarnation |
| `legacy` (`global < copying < copied < retired < deleted`) | `global:main` meta (it runs the copy), reported to the root at each transition | the root (merged by maximum; **readers use the root's value**); registry `environments.dir_legacy` | decreases in the root or the registry |
| directory generation, per bucket | registry `environments.dir_gen` (+ per-bucket map, W floors, bump progress) | secret `EMBER_DIR_GEN`; the root | decreases |
| losses | the registry when `EMBER_REGISTRY` is bound (`dir_loss_since`, `dir_loss_acked`, table `dir_losses`), else the root (§4.4) | the root (same counters and rows, merged by maximum and union) | derived from a generation; live in a bucket or in `global:main` |
| `flip_at` | registry `environments.dir_flip_at` | the root | changes once set within an incarnation |
| the Worker instance | secret `EMBER_INSTANCE_ID` (random, generated by the CLI at creation; its value never leaves the Worker) | registry `environments.instance_id`, `instance_at`; capabilities `directory.instance` = a hash of it (§7.3) | is reused by a recreated Worker |
| occupancy | the root's `_ember_dir_occupancy(ns, grp, bucket)` | each bucket's `_ember_dir_kinds` | shrinks |
| directory protocol `p` | the bundled runtime (a constant; the build marker, §9.1) | capabilities `directory.protocol` (advisory) | — |
| directory operation lease | registry `environments.dir_op` (`<op>:<nonce>:<expires>`, compare-and-set) | — | is held by two operations at once |

- **Secrets, not vars, and only three writers (F2).** Uploads keep secrets: every CLI upload, the Script PUT of a create, an `exports` change or a settings change as well as a version upload, carries `keep_bindings: ["secret_text", "secret_key"]` (`buildMetadata`, `plan.ts:315`; `versionMetadata` keeps it). So an ordinary `ember deploy`, an older CLI and a dashboard deploy cannot erase the directory secrets, and **ordinary deploys never re-send them**. Only the flip, a new environment's first upload (§9.1) and `reregister` (§4.3) write `EMBER_DIR_LAYOUT` and `EMBER_DIR_GEN`, each inside the directory operation lease. A deploy that finds the active versions' capabilities disagreeing with the registry (a secret deleted by hand, a rollback) only prints it and names `ember shards directory reregister`, which re-uploads from the registry. Names `EMBER_DIR*` and `EMBER_INSTANCE_ID` are reserved: `ember.json` `vars` and `ember env set` refuse them. A plain var with a secret's name would delete the secret (§14).
- **The directory operation lease (F2, F15).** Every operation that changes what the deployed versions carry or what the directory is (the flip, `reregister`, `retire`, and a deploy with `--allow-directory-skew`) first takes `environments.dir_op` with a compare-and-set (`WHERE dir_op IS NULL OR <expired>`), with an expiry of 15 minutes computed from D1's `unixepoch()`, renews it while it works, re-checks its preconditions after taking it, and releases it at the end. Two such operations never interleave, so `retire` cannot pass its version check while a rollback deploy is uploading, and a bump cannot be overwritten by a concurrent flip.
- **Incarnation.** The CLI reserves it before uploading: `UPDATE environments SET dir_incarnation = ? WHERE … AND dir_incarnation IS NULL`; a deploy that loses the race adopts the winner's value. A recreated Worker never inherits stale `dir_*` columns once the recreation is confirmed (§7.3). The registry row itself is kept (history).
- **Buckets learn `n` and `incarnation` from the root, never from a caller.** A bucket's first write of a group calls `rootStub.dirOccupy` (§4.5), which returns the authoritative record, or "not adopted". The bucket refuses a caller whose record differs (`DirectoryMismatch`), and a caller that gets that refusal falls back to the forward path (§4.2). It is never a hard failure for a registration. `dirOccupy` refuses `b ≥ n`.
- **Protocol negotiation.** `dirRegister`, `dirPage`, `dirOccupy` and `dirOccupancy` carry the caller's highest `p`; the callee answers with its own and both use the lower one. Only a common `p` below `P_FLOOR` (the oldest protocol still served) is refused (`DirectoryMismatch`, with the reason), and the caller fails the page or the registration, never silently. Directory tables change additively only. `global:main` gains `_ember_dir_quarantine` and copy meta without a runtime-schema change (new tables, ignored by older code); the only marker older code must see on `global:main` is the one written at retirement (§9.2).
- **Who decides what the layout is.** The dashboard reads `GET /api/_ember/shards/migration` (authoritative, from the root) and falls back to `environments.dir_layout` when the runtime is unreachable (K10). The CLI does the same. `capabilities.directory` is advisory: it reports the bundled protocol and what the secrets say (`layout`, `n`, the parsed `gen`, the instance hash), without an RPC, and its meaning per version is documented in contracts.md (P8). It is what `ack-loss` reads, pinned to each active version (§4.4).

### 4.2 Routing

- **Known layout** (the normal path after the flip). A shard that has the secret sends `dirRegister` straight to its bucket with the secret's record (K7). The bucket compares that record with the one it adopted from the root; **the bucket's ack is the confirmation**, and the shard then persists `dir_layout`. A shard that persisted `dir_layout` from an earlier ack uses it without the secret. That is 0 singleton RPCs per boot and 1 bucket RPC per registration. A persisted `dir_layout` makes a rollback to a version without the secret harmless for shards that already registered (§9.5).
- **Unknown layout, or a refusal** (no secret: an embedded runtime before its secret is set, a rollback to a version without it, the flip window; or `DirectoryMismatch`): the shard calls `global:main.registerShard`. In `global` mode this is today's call. In `buckets` mode `global:main` awaits `dirRegister` on the shard's bucket and only then acks, returning `{ layout, n, incarnation, legacy }` and the current generation. If it cannot forward, it refuses. That is one singleton RPC per registration, never per boot. An ack without layout fields means "`global` mode" (K1).
- **Readers do not depend on a shard's knowledge.** A reader that knows `buckets` (the secret, or its runtime's persisted layout) starts every page with the root's occupancy RPC (§6.1), which returns the layout and `legacy`; one that does not uses today's `global:main` path (K1).

### 4.3 Directory generation (`ember shards directory reregister`)

`ember shards directory reregister [--bucket <b>…] --yes` recovers a directory that lost rows (a bug, a storage incident, an operator mistake). It is resumable: each step is recorded in the registry, and a re-run continues from the last one. It:
1. takes the directory operation lease; refuses while a gradual split is active, or unless the latest uploaded version is the deployed one;
2. in one D1 transaction: allocates `g = dir_gen + 1` (compare-and-set), for the whole environment or per bucket, computes each bucket's W, and **records a loss** `L` (§4.4) with scope = those buckets and `gen = g`;
3. sends the loss to the root (`POST /api/_ember/shards/losses { record }`); recording a `bump` loss also starts the root's **occupancy rebuild** for its scope (§4.5);
4. uploads a new version built from the **deployed** version's modules and metadata with the new `EMBER_DIR_GEN` (if the modules cannot be fetched, it rebuilds and refuses unless the bundle hash equals the one the registry recorded for the deployed version, K16, §14), deploys exactly that version to 100% of traffic, records the loss's `deployed_at` (D1 `unixepoch()`), and re-checks that it is still the deployed version. It does not use the secrets API, which may build on a newer upload (§14). Like any deployment to 100%, this **resets every Durable Object and drops every WebSocket** (clients reconnect); the command says so before asking for `--yes`.

`EMBER_DIR_GEN` is `{"all":[g,W],"b":{"<b>":[g,W]}}`. The CLI keeps it ≤ 1 KiB by coalescing per-bucket entries into `all`. Absent = generation 0. The window is

&nbsp;&nbsp;&nbsp;&nbsp;`W_b = max(600 s, max(shards_b, D1 shard_buckets row of b, registry total / N) / 100 s⁻¹)`,

never lower than the bucket's previous W, where `shards_b` is the bucket's insert-only total (§2). Taking the maximum of the three sources means a bucket whose own counters were wiped still gets a window sized for its real population. At N = 32 that is ≈ 8.7 h per bucket at 100M shards and ≈ 3.6 days at 1B (≈ 65 min and ≈ 10.9 h at N = 256); the actual load is lower, since only active shards re-register.

Shard side: `need(b) = max(all.g, b[b].g)`. At boot and in the hourly tick, if `need(b) > dir_gen` (meta) and no `dir_rereg_at` is set, the shard writes `dir_rereg_at = now + hash(name) mod W` (absolute, in meta) and arms its alarm for it. When that time comes (at boot, tick or alarm), it re-registers once, records `dir_gen = need(b)`, and **deletes `dir_rereg_at` in the same meta write**; a later bump computes a fresh value, never reusing a stale one. A bucket above its admission rate answers `retry-after: s`, and the shard moves `dir_rereg_at` to `now + s` plus jitter. Every registration records the generation it saw: the secret's, or the one `global:main` returned. A lower value in the secret (a version rollback) is ignored. `gidx`/`proj` sources resync their rows into `_dir:<b>` on the same signal and the same window; the owning issues size W for their volume.

**What W bounds (F10).** A bump's deployment resets every DO, so an active shard boots, sees `need(b)`, and picks `dir_rereg_at` ≤ W after its first request following `deployed_at` (its alarm fires even if it goes idle). Hence: **every shard that served a request in `[t0, t0 + W]`, where t0 is the start of the bump's holding period (§4.4), has re-registered by `t0 + 2W`.** Shards first active later re-register within W of that activity. Progress: `ember shards directory status` reports, per bucket, the rows at or above `g` and the rows still `origin = legacy` against the bucket's total (the exact counters of §2). Cost: 0 per shard in steady state (an env read). After a bump, 1 registration per shard that becomes active.

### 4.4 Losses

A **loss** is a recorded event after which the directory may miss rows that no source can bring back. Two kinds exist:
- `bump`: recorded by `reregister` (§4.3), with its scope (buckets) and generation `gen`;
- `legacy`: rows that only the legacy table held may be gone. Recorded **by `global:main` itself**: inside its `start` handling when the flip starts lossy (F7: no registry, or any past restore of `global:main`, §9.1), and by its `restorePrepare` when a restore is prepared while `legacy = copying` (§4.6). Its time `at` is `flip_at` or the restore's preparation time.

**Numbering and the one allocator (F8).** Losses have their own counter, never derived from a generation, and **one allocator per environment**: the registry when `EMBER_REGISTRY` is bound, else the root. The runtime never allocates a loss number in DO storage when `EMBER_REGISTRY` is bound; when `global:main` must record a `legacy` loss it runs the same compare-and-set against the registry through that binding. One allocator means two losses can never share a number, every comparison stays an integer comparison, and the merge rule stays maximum and union. (Keying losses by `(allocator, number)` would also avoid collisions, but then "since > acked" no longer orders losses across allocators.)
```sql
UPDATE environments SET dir_loss_since = MAX(dir_loss_since, dir_loss_acked) + 1
WHERE project = ? AND env = ? AND dir_loss_since = ? RETURNING dir_loss_since   -- compare-and-set; retried on a miss
```
The returned value `L` names the loss; the same transaction inserts `dir_losses(project, env, incarnation, loss = L, kind, scope, gen, at, deployed_at)`, with times from `unixepoch()` (F10). If `global:main` cannot reach the registry, the operation that needed the loss (`start`, `restorePrepare`) is refused, so nothing proceeds unrecorded. The directory is **lossy** while `since > acked`. Merges take the maximum of each counter and the union of loss rows, so a loss is never lost and never resurrected. Concrete case (Q1): a flip that starts lossy records loss 1 (`since = 1`); `ack-loss 1` sets `acked = 1`; a later bump records loss 2 (`since = 2 > acked = 1`), so the directory is lossy again.

**Acknowledging (F2, F10).** `ember shards directory ack-loss <L>` prints the re-registration progress, then acknowledges loss `L` only when **every** unacknowledged loss up to `L` is recovered. Time is D1's `unixepoch()`, never the CLI host's clock. For each loss the CLI computes a **holding period start** `t0`:
- `bump`: every active version reports, through its pinned capabilities, `layout = buckets` and `gen(b) ≥ g` for every bucket of the scope (or a later bump covering the same buckets holds). `t0` is the start of the current unbroken stretch in which every deployed version carried it: from the Cloudflare deployments history, the latest deployment since which every deployed version is the bump's version or was created after it (uploads keep secrets, so later versions carry it); if the history cannot be read (R18), the registry's own deployment log since `deployed_at`, and the command says it is relying on it. A rollback to an older version, made anywhere, therefore restarts the clock. Recovered when `now ≥ t0 + 2 · max W` over the scope.
- `legacy`: every active version reports `layout = buckets`, `legacy ≥ copied` (the copy is complete), and `now ≥ max(t0, at) + 48 h`: every legacy shard active in the 24 h after that point re-registered (§9.3), by the same argument as W.

`--force` waives only the time conditions; a loss whose bump never deployed, a version that does not carry the bump, or an incomplete copy cannot be acknowledged. The write is a compare-and-set that names the loss: `UPDATE environments SET dir_loss_acked = ? WHERE … AND dir_loss_since = ?` with `L` for both, so an ack that races a newer loss fails and says "loss L+1 exists; acknowledge that one". The CLI then sends the ack to the root. The operator runs it once active shards have had time to re-register, or accepts that idle shards are missing until their next activity.

**While lossy:**
- `GET /api/_ember/shards` answers 503 `directory_lossy` unless the caller sends `lossy=ok`, and then marks each page `lossy: true`. An older CLI treats 503 as an unread directory, which fails closed. The new CLI passes `lossy=ok` and does not count the result as `complete` (§6.3).
- `ctx.shards` keeps answering (it is a best-effort listing, as today) and never reads loss facts.

**What a missing shard costs.**
- For the #203 deploy guard: availability, not safety. A shard the guard did not ask never records the deploy's arm token and keeps refusing (`shard.ts:1173`).
- For `e2ee migrate --purge-audit` it **is** a safety problem: the archive scrub (`e2ee.ts:517-592`) covers every shard's history under one prefix, and a shard missing from its list keeps plaintext audit rows that its next archive run writes back to R2 after the scrub. Three layers:
  1. **The CLI refuses the archive scrub** when the incarnation has recorded **any** loss (acknowledged or not), when the quarantine is not empty (F1), or when any row is `unchecked` (F14), unless `--accept-directory-loss` (I8). No timing rule: an acknowledged loss proves nothing about idle shards.
  2. **The gate** (§5): in `buckets` mode no shard commits anything, audit rows included, before it is registered, so a shard that registered nowhere has no audit row to archive.
  3. **#261** (an e2ee/audit follow-up, not a #218 slice): the scrub writes an **install-wide per-table scrub marker**, and every shard's archiver checks it before writing plaintext rows of that table; a shard whose own purge of the table has not run since the marker skips those rows. That closes the cases `--accept-directory-loss` leaves open, and the residual below.
- **Residual, identical to today:** a shard that wrote in the `global` layout before the flip, whose global registration and D1 report both failed and are still being retried when the scrub lists shards, is missed. Its writes predate the gate. Both retries continue (§5), the flip starts lossy when there is no registry, and #261 closes it.

### 4.5 Occupancy

The root keeps `_ember_dir_occupancy(ns, grp, bucket)`. It is never restored (C6), so occupancy never rolls back.

**Write path.** Before a bucket acks the first write of a group it does not hold yet (registration, forward, import or mirror), it awaits `rootStub.dirOccupy(ns, grp, b)` (which also returns the layout record), then commits the row and `_ember_dir_kinds(grp)` in one transaction. Concurrent first writes both call `dirOccupy`, which is idempotent. A crash after the occupy and before the row leaves an occupied, empty bucket, which is harmless. That is at most N × groups RPCs per environment ever, allowlisted in #221 as "directory occupancy (first contact)". For a new kind in the `shards` namespace, the root also writes that kind's D1 sentinel through `EMBER_REGISTRY` (K12, §7.3), in the background with retries from its alarm, never on the ack path.

**Readers** fetch occupancy once per page (1 RPC to the root). **Nothing caches it**, so an acked registration is visible to the next page that starts (§11 I2). A 3-shard app pays 1 + 3 RPCs for `list("org")`, and `ember dev` creates only the buckets it uses.

**Rebuild, only after a loss.** Because the root is never restored, the revision-3 rebuild after a `global:main` restore, its `rebuilding` flag and the bucket's `pending` marker are gone. The root can still lose rows to a storage incident like any DO; that is a directory loss, recovered by `reregister`: recording a `bump` loss makes the root's alarm call `dirKinds(b)` for every bucket of the scope (≤ 32 calls per alarm invocation) and **insert** the pairs they return; it never deletes. The loss stays unacknowledged at least until that rebuild finished (`status` shows it), and while it is unacknowledged pages are marked lossy (admin) and the guard is not complete.

### 4.6 A restore of `global:main`

`global:main` holds app data, so it stays restorable. With the facts and occupancy in the root (C12), a restore of `global:main` rolls back only four things, each handled locally:
- **The legacy table and the copy cursor** roll back together, so the copy re-runs from the restored cursor (idempotent `MIN` upserts). The tail copy runs at every new-code boot in every state from `copying` to `deleted` (F15).
- **Rows only the legacy table held.** `restorePrepare` of `global:main` in `buckets` mode (F7):
  - while `legacy = copying` (the copy has not passed every row), records a `legacy` loss **before** it schedules the restore; if it cannot record it, it refuses the restore;
  - while `legacy ≥ copied`, first completes the tail copy (rows above the cursor), then schedules the restore; nothing only-legacy is lost, so no loss is recorded.
- **Its cached layout and `legacy`.** The secret floors the layout synchronously at boot. Without the secret (the flip window), `global:main` answers in `global` mode until the flip's upload arrives: those registrations write legacy rows, which the copy brings in, and their acks open the gate (§5). After its restore, `global:main` re-reads the layout record and `legacy` from the root (maximum) from its alarm, and resumes the copy if `legacy` is below `retired`; readers already use the root's value, so nothing waits on it.
- **Broadcast targets**: `restoreFinish` bumps the resync epoch (O(1), §8).

**Concurrency (F6).** `restorePrepare` sets a reservation (`this.restoring`) **before its first `await`** (today it is set only after the bookmark, the journal call and `onNextSessionRestoreBookmark`, `shard.ts:4901-4929`, so two concurrent prepares can both pass the check). That fix applies to every shard. On `global:main`, `start`, `retire` and the deletion of legacy rows are refused (409 `directory_busy`) while a restore is reserved or pending, and `restorePrepare` is refused while one of them is in progress. Loss records and acks go to the root and are unaffected by a restore of `global:main`.

**What revision 3 needed and this one does not:** the System journal carry of directory facts, the runtime-owned registry flag `dir_restoring` and `ember shards restoring [clear]`, the background boot checks with their "all buckets, lossy unknown" fallback (F9), and the occupancy rebuild after a restore. `/shards/migration` is `unknown` only when the root is unreachable, and the CLI retries an `unknown` answer three times (backoff 0.5, 2, 5 s) before treating it as unread (F9).

## 5. Register once, and the gate

Shard meta: `dir_registered` (bucket clock, ms), `dir_gen`, `dir_layout`, `dir_legacy` (the last `legacy` an ack carried), `dir_reg_due`. Bucket RPC: `dirRegister(p, n, incarnation, shard, gen) → { registeredAt, gen, p, layout, legacy }`:
```sql
INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin, malformed) VALUES (?, ?, ?, ?, 'shard', ?)
ON CONFLICT (kind, key) DO UPDATE SET registered_at = MIN(registered_at, excluded.registered_at),
  gen = MAX(gen, excluded.gen), origin = 'shard', malformed = MAX(malformed, excluded.malformed)
```
`MIN` makes registration, forwarding, the copy and the mirror commute, and keeps today's `registeredAt`. The counters change in the same transaction (§2). The shard writes its meta after the ack. A shard instance has at most one registration in flight (today's `registering` promise).

**The gate, by layout scope (F1, F3, K2).** A shard's *layout knowledge* is `buckets` when it has the secret or a persisted `dir_layout`, else `global`.

| Shard knows | Gated shards | Gated commits | The gate opens on |
|---|---|---|---|
| `global` | named shards of a schema with `.e2ee()` tables (today, unchanged) | mutations, scheduled mutations, import batches (today) | `catalog_registered` (today) |
| `buckets` | **every** named shard except `global:main` | the same commit paths | `dir_registered`; or `catalog_registered` while `dir_legacy ≠ retired` (that row is in the legacy table, which readers merge and the copy brings into the buckets) |

So a runtime upgrade with no opt-in changes nothing (K2): no shard learns `buckets`, and the gate is today's. After the flip, existing shards already hold `catalog_registered` and are not gated; they re-register once in the background, spread over 24 h (§9.3), never in a synchronized wave (F3). Replica applies are not gated, as today: they write only read-only replica tables and run no triggers. Under a bucket-aware runtime, an ack from `global:main` answering in `global` mode (pre-bucket code in a split made outside the CLI, or the flip window) sets `catalog_registered` as today and counts by the rule above.

**When the shard registers** (never on the request path, except a gated first commit):
- **at boot**, in `waitUntil`: not registered → register; registered → compare generations (§4.3);
- **in the hourly maintenance tick** (only while active) and at `dir_rereg_at`: the same check;
- **after a failure**, in `buckets` mode: the shard sets `dir_reg_due` and its alarm retries hourly with jitter **while idle**, like `catalog_due` today (`shard.ts:3780-3786`), until it succeeds (F1).

Once the recovery slice lands (§13), the 24 h `CATALOG_REREGISTER_MS` path goes away whenever the shard knows `buckets`. `global` mode keeps today's behavior unchanged.

`openCatalogGate`, `catalogReadyForJobs`, `deferMutationJobs` and `importGate` register through §4.2. Failure behavior is unchanged: the waiting mutations resolve `Unavailable` (nothing written), due jobs wait `CATALOG_JOB_RETRY_MS`, imports answer `Unavailable`.

**Cost and availability (F1).** A new shard's first commit costs **1 bucket RPC**, 0 singleton RPCs, plus the root's one-time `dirOccupy` if it is the first of its kind in that bucket. Usually the boot's background registration is already in flight and the first mutation awaits it, so the added latency is at most one bucket round trip, once per shard lifetime. The trade: a new shard cannot commit while its bucket is unavailable (1/N of new shards, the same class as `.e2ee()` shards today), and the first shard of a (kind, bucket) pair cannot commit while the root is unavailable. Existing shards never wait (they are registered). Reads never wait.

**The install-wide R2 gate is removed (K5).** Revision 3 gated every write under an install-wide R2 prefix (the audit archive) on a *current* registration, through a hook between `@freecorps/ember-runtime` and `@freecorps/ember-audit`. With the gate on every first commit, a shard that never registered has no audit row, so it has nothing to archive: the first half of that rule is implied. The second half (wait after a bump until the shard re-registers) only delays: a shard missing from the scrub's list writes its plaintext after it re-registers just as well, and the scrub is already refused after any loss unless `--accept-directory-loss` (§4.4). It protected nothing that layer 1 does not, and cost a cross-package hook plus a version-skew rule. So there is no hook, no minimum `@freecorps/ember-audit` version, and no audit build check.

## 6. Readers

### 6.1 The merge

```
page(ranges, after, L):                            // ranges: one kind, several kinds, or all (admin)
  if reader does not know buckets:                 // no secret, no persisted layout (K1)
    return global:main.shardDirectory(...)         // today's RPC and answer, unchanged
  o = rootStub.dirOccupancy(p, ranges)             // 1 RPC: layout, n, incarnation, p, occupied buckets B, legacy,
                                                   //   and (admin) loss facts
  S = B ∪ ({legacy} if o.legacy < retired);  k = |B|;  λ = L / k
  m(s) = (s = legacy) ? L + 1 : min(L + 1, ⌈λ + 3√λ⌉ + 1)
  for s in S, ≤ 32 in flight: buf[s], more[s] = fetch(s, after, m(s))    // legacy: global:main.shardDirectory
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
- **Compatibility of readers (K1).** A reader that does not know `buckets` uses today's `shardDirectory` path and never needs a new `global:main` method. A reader that knows `buckets` reads the legacy source with today's `shardDirectory` per kind (the admin `kinds=all` stream uses `legacyPage`, and fails with 503 `directory_unavailable` against a `global:main` without it). If the root answers without `p` or the method is missing (a split with code that predates the root), the reader falls back to `shardDirectory` while it has not seen `legacy = retired`, and fails loudly (`Unavailable`) after. In `buckets` mode after retirement, `global:main` answers `shardDirectory` with `Unavailable` ("catalog moved"), so a reader without the secret fails loudly instead of reading a frozen table. In `global` mode the root does not exist and nobody calls it.
- **Order:** `(kind, key)` compared by Unicode code point, which is what SQLite's `BINARY` collation gives over UTF-8. JS `<` compares UTF-16 units and differs for astral characters, so the comparator is pinned by a test with astral and U+E000–U+FFFF keys. Kinds are ASCII. With `kinds=all` the order is the full shard name (today's `ORDER BY shard`); a bucket produces it natively by walking its kinds sorted by `kind + ":"` (a kind that is a prefix of another, `org`/`org2`, sorts after it), so callers never re-sort. **Duplicates are detected on the full identity** (`kind` and `key`), never on the key alone.
- **Same rows, same order, same `next` rule** as `listDirectory` (`next` iff a distinct row follows). Equal identities are consumed and merged before `next` is decided. A source refills from its own last returned row, never from `last(out)`. `ctx.shards.list` keeps the last key as cursor. `GET /api/_ember/shards` keeps `<kind index>.<key>`, and **reproduces today's kind-boundary quirk** (`admin-api.ts:704-718`): when a page fills exactly on the last row of kind *i* and *i + 1* < |kinds|, `next` = `"<i+1>."` even if no row follows. A test pins it. With `kinds=all` the cursor is the last shard name, and there is no quirk.
- **Retries, then all or nothing.** `dirPage` is a read, so retrying it is idempotent. After the third failed attempt the page fails: `ctx.shards.list` throws `Unavailable` (documented in contracts.md, simulated by `emberTest`, §9.6), the admin endpoint answers 503 `directory_unavailable`. With independent per-call success a = 0.9999, a page over k + 1 sources succeeds with probability a^(k+1) without retries (99.7% at k = 32, 97.5% at k = 256) and ≈ 1 − (k + 1)(1 − a)³ with three attempts (1 − 3.3·10⁻¹¹ at k = 32, 1 − 4.1·10⁻⁹ at k = 4096). Retries mask transient failures only; a bucket that is really down fails every page that merges it, by design.
- **Cost per page:** 1 (the root) + k + R refills (+ 1 for the legacy source until retirement, + retries). The legacy source is fetched with `m = L + 1` because it holds a large share of the range; the buckets hold an equal expected share each (uniform hash), so with Poisson(λ) rows per bucket R = Σ_j k·P(X ≥ j·m):

  | k | L = 1000: m, R | L = 100: m, R | rows read from buckets (L = 1000) |
  |---|---|---|---|
  | 16 | 88, 0.02 | 15, 0.03 | 1.4k |
  | 32 (default N) | 50, 0.04 | 10, 0.05 | 1.6k |
  | 64 | 29, 0.10 | 7, 0.08 | 1.9k |
  | 256 | 11, 0.61 | 4, 0.18 | 2.8k |
  | 1024 | 5, 3.4 | 3, 0.15 | 5.1k |
  | 4096 | 3, 8.3 | 2, 1.2 | 12.3k |

  A full pass over 100M shards at N = 32 = 100k pages × ~34 RPCs ≈ 3.4M bucket RPCs (≈ $0.50 of DO requests; ≈ 26M at N = 256), against 100k RPCs today: that is the price of removing the singleton, paid only by scans.
- **Subrequests and the `fanOut` limit change (P6, K8).** `fanOut` passes the remaining `o.limit` (≤ 1000) to each `list` page instead of always 1000 (`actions.ts:387`), and `m` follows that L. `fanOut` over S shards costs S + ⌈S/1000⌉ · (1 + k + R), plus ⌈S/1000⌉ until retirement, with k the occupied buckets of the kind (k ≈ N(1 − e^(−S/N)); a large kind occupies all N). If DO RPCs count as subrequests (unverified, §14), the Paid default of 10,000 fits **S ≈ 9,660 at N = 32**, ≈ 7,930 at N = 256, ≈ 4,850 at N = 1024 and ≈ 1,780 at N = 4096, against ≈ 9,990 today; Free (50) fits S ≈ 17 over a kind that occupies all 32 buckets (S + 1 + 32 ≤ 50; 16 until retirement) and S ≈ 29 over a small kind, against ≈ 49 today. The same ceiling applies to any action that pages `ctx.shards.list` and calls `ctx.onShard` per row, including `@freecorps/ember-audit`'s daily archive fan-out (`component.ts:650-665`), which today is bounded at ≈ 9,990 shards per run on Paid. contracts.md "`ctx.shards`", the audit component's docs and the release notes state these numbers (slices 3 and 8). R18 measures whether they apply, and measures the CPU time of one page at N = 32 on the Free plan. `concurrency` and the 32-in-flight bound keep within the 6-connection limit's queueing (it delays, it does not fail).

### 6.2 `ctx.shards`, admin and the CLI

- `ctx.shards.list(kind)` and `fanOut` keep their signatures, validation, `limit` bounds and order. `list("global")` now answers locally, without an RPC.
- `GET /api/_ember/shards` keeps its query, response and cursor. Each addition is a named entry in `ADMIN_FEATURES`, with one `ADMIN_API_LEVEL` bump per slice that adds any (K11, table in §15); the CLI and the dashboard key on features, never on the level alone:
  - `kinds=all` (feature `shards-kinds-all`): every occupied kind, including kinds dropped from the schema, ordered by full shard name;
  - `lossy=ok` (`shards-losses`, §4.4);
  - `fields=report` (`shards-report`): per row `schemaVersion, dbSize, lastWrite, reportedAt`;
  - `order=size&q=` (`shards-size`): each bucket returns its top `limit` by the size index, filtered by `instr(lower(kind || ':' || key), lower(q))`, which matches today's case-insensitive `LIKE`; results merged by size. Without `q` a bucket reads `limit` index entries. With `q` it reads at most 100,000 index entries per call (≈ 0.1 s) and returns `partial: true` with a resume cursor when it stopped early; the dashboard shows "searched x of y" and a "more" button;
  - `GET /api/_ember/shards/stats` (`shards-stats`): the per-kind counters, 1 + k RPCs;
  - `GET /api/_ember/shards/buckets?from=&limit=` (`shards-buckets`, read-only, ≤ 64 buckets per call): per bucket rows, bytes, share of the 70% alert, rows at or above the current generation, rows still `origin = legacy`;
  - `GET /api/_ember/shards/migration` (`shards-migration`): layout, `legacy`, losses (counters and rows), `flip_at`, copy progress, quarantine count, the occupancy rebuild of an open loss, whether a `global:main` restore is pending; `unknown` fields when the root or `global:main` cannot be read;
  - `POST /api/_ember/shards/migration { start, n, incarnation }` (`shards-migration-start`), `POST /api/_ember/shards/migration/retire { deleteLegacy? }` (`shards-retire`), `POST /api/_ember/shards/losses { record | ack }` (`shards-losses`), `GET`/`POST /api/_ember/shards/quarantine` (`shards-quarantine`, §9.2);
  - capabilities `directory: { layout, n, protocol, gen, instance }` (`capabilities-directory`), advisory (§4.1), with **no RPC** (today `/capabilities` makes no DO call, `admin-api.ts:324-337`, and stays that way).
- **Whole-catalog loads**, from slice 3 and in both modes (`restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight`, the guard, `--purge-audit`, `ember shards ls`): `global:main` ∪ the D1 `shards` rows of the environment ∪ the `kinds=all` stream. D1 is read in keyset pages on its primary key (`shard > ? ORDER BY shard LIMIT 10000`), never in one query, keeping only rows with `reported_at ≥ environments.instance_at` (0 unless a recreation was confirmed, §7.3) and dropping sentinels (invalid names); `global:main` is prepended and duplicates are removed by full shard name. Against a runtime without `shards-kinds-all` they keep today's D1 ∪ per-kind directory reads.

### 6.3 The #203 guard

`directoryShards` keeps paging; the runtime makes each page complete or failed. One rule, valid in both modes: `complete` holds when
- the D1 ∪ directory list (§6.2) was read to the end, with no `--shard` filter;
- nothing is `unchecked` (including `malformed` rows, F14) and the runtime is not `tooOld`;
- the directory has no unacknowledged loss (registry and endpoint agree) and no `global:main` restore is pending;
- the quarantine is empty (each quarantined row is listed as `unchecked`);
- the layout is `global`, or the version the guard pinned reports bucket support (a pinned pre-bucket version would read the legacy table alone).

Why the union is complete, with no D1 copy phase: a shard that registered before the guard started has a bucket row, or a legacy row (merged while `legacy < retired`, copied before `retired`), or lost its legacy row to a restore of `global:main`. A loss before the flip makes the flip start lossy (§9.1); a loss during the copy records a `legacy` loss at `restorePrepare` (§4.6); and the shard is either in D1 (still read) or covered by that loss until it re-registers. An acknowledged loss is accepted by the guard: for it, a missing shard costs availability, not safety (§4.4).

An unread directory, a failed page, a lossy directory, a pending restore or an unreadable `/migration` (after its retries) makes the guard not complete. With `--allow-e2ee-*` that is `E2eeCoverageError` (fail closed); without it, the existing warning. This keeps the r4734185124 fix (no directory read, not complete). The #203 coverage tests run unchanged against both modes.

## 7. Registry and D1

### 7.1 Reports and aggregates

- **Rare per-shard reports.** `dirReport(p, n, inc, shard, seq, { schemaVersion, dbSize, lastWrite })` replaces `reportShard` in `buckets` mode. `seq = max(last_seq + 1, now_ms)`, kept in meta, so a shard whose meta a restore rolled back still sends a higher value; the bucket applies a report only when `seq > report_seq`. A report for a row the bucket does not hold is **not** applied and not acked: the bucket answers `unknown`, and the shard registers again before resending, which also repairs a lost row of an active shard. A report is due once after each schema migration of the shard, at `migrated_at + hash(name) mod 1 h` (persisted `dir_report_due`, sent at boot, tick or alarm, F11), and from the hourly tick only when `databaseSize ≥ 2 × reported` or `≤ reported / 4` (floor 1 MiB), at most once a day. It is fire-and-forget; a failed report keeps `dir_report_due` and is retried by the next boot, tick or alarm. Growth from 1 MiB to 10 GB costs ≤ 14 reports.
- **Per-bucket aggregates.** The counters (§2) are exact and incremental; there is no scan. A bucket whose counters changed arms its alarm for ≤ 1 h and then upserts one row `shard_buckets(project, env, incarnation, bucket, stats, at)`, keyed by all four; readers use the current incarnation. **D1 writes ≤ N per hour** for aggregates, plus ≤ 1 sentinel row per new kind, ever (K12), which is the #218 bound "≤ N + kinds"; 0 for an idle environment, and no per-shard D1 write. Per-shard D1 upserts stop in `buckets` mode only from the release that also ships the bucket-aware dashboard (§13, slice 7b).
- **Metrics.** Directory DO executions are tagged (`shardKind = "_dir"`) and excluded from cost-by-kind and `ember metrics` totals by default; the bucket-aware dashboard shows them as "directory". Older dashboards show `_dir` as one more kind; the release notes say so (K20).

### 7.2 Readers

- `ember shards ls`: same columns and total. With an admin token and `layout = buckets`, it reads the §6.2 union in shard order: the `kinds=all&fields=report` stream merged with the D1 keyset pages (a two-way merge, both in `ORDER BY shard`). SIZE and REPORTED come from the directory's last report (within 2×, then ¼) and fall back to the D1 row; LAST WRITE is `max(reported, latest sampled mutation in Analytics Engine)` when `EMBER_METRICS` is configured. Approximate columns carry a `~`; `--json` lists them per row (`"approx": ["dbSize", "lastWrite", "reportedAt"]`), and a row only D1 knows is flagged `"source": "registry"`. Without a token, or on a `global` runtime, it falls back to the D1 rows, labeled "registry snapshot", and prints how many shards it cannot show (from `/shards/stats` when reachable, else "unknown"). The MCP `shards` tool follows the same rules and needs the admin token too. Both are release-noted (K17).
- Counts by kind (deploy notes for Vectorize namespaces and `.replicated()` cost): `SUM` over `shard_buckets` of the current incarnation (≤ 1 h stale, advisory as today).
- `ember deploy --wait`: also prints, per kind, "n of m registered shards on the new schema" from `/shards/stats`.
- **Dashboard (K10):** decides per environment from `GET /shards/migration` when the runtime answers, else from `environments.dir_layout`; per feature by named features (`shards-report`, `shards-stats`, `shards-size`, `shards-buckets`), never by level alone or by capabilities. `global` environments keep the D1 queries. `buckets` environments get the env list, Cost and health (`bySchema`) from `shard_buckets` and `/shards/stats`; the Shards screen (top 500 by size, search debounced ≥ 300 ms, `partial` shown) from `order=size&q=`; bucket sizes from `/shards/buckets`. `order=lastWrite` is dropped. The local dashboard of `ember dev --dashboard` gets the same: its registry sync writes `dir_layout` (`dev-dashboard.ts`).
- **"Sign out everywhere" (K19):** `POST /api/_ember/auth/revoke` gains runtime-picked targets. The source is the **Auth DO's memberships**: the Better Auth `member` table, read inside the Auth DO by the same reader `auth-replicas.ts` uses (`orgsOf`, `auth-replicas.ts:115`). For each organization of the user and each kind declared `fromAuth` on the organization claim, the runtime derives `<kind>:<orgId>` and adds it to the shards the caller sends, each only after a point lookup (`dirGet` on its bucket, or the legacy table) finds its row, so revoking never creates a shard. Without the `member` model (no organization plugin, or an `@freecorps/ember-auth` that does not describe it) nothing is derived and the response says `derived: 0`; the caller's shards are cut as today. An older dashboard that sends stale D1 targets still cuts the derived shards.

### 7.3 Sentinels, `destroy`, recreated Workers and `prune`

- **Sentinels (P2, K12).** Before any step of a flip (§9.1) or a new environment's first upload, the CLI inserts, for every kind of the schema and every kind present in the environment's D1 rows, one row `shards(project, env, shard = "<kind>:_ember catalog moved, upgrade the ember CLI", kind, key, reported_at = 0)`. The key contains spaces, so the name fails `isValidShardName` (`config.ts:266`) while still matching an older CLI's `--kind <kind>` filter (`startsWith("<kind>:")`, `migrations.ts:138`, `e2ee.ts:224`). A kind added later gets its sentinel from the root, through `EMBER_REGISTRY`, the first time any bucket occupies it (§4.5), so a kind introduced by an older CLI's deploy is covered too. Sentinels stay through retirement and after, and are never deleted automatically. Every runtime endpoint answers a sentinel with 400 `bad_shard`; the new CLI drops them when it reads D1. What each older command then does is in §9.4.
- **`ember destroy`** deletes the environment's `shards` (sentinels included) and `shard_buckets` rows and resets `dir_*` and `instance_*`, **only after the Worker's deletion succeeded** (today it keeps the rows, `destroy.ts:8`), so a recreated environment imports no dead shards and a failed destroy loses no catalog. This is an explicit operator command, not an automatic deletion; it is release-noted (K17).
- **Recreated outside the new CLI (K4, F5).** The CLI generates `EMBER_INSTANCE_ID` (a random secret) in a new Worker's first upload, and for a Worker that predates this change at its first deploy by the new CLI (recording `instance_at = 0`, no reset). `keep_bindings` keeps it; only a deletion removes it. Every `ember deploy` compares the registry's `instance_id` with the live Worker: the secret's name in the Worker's secret list (names are listable, values are not) and `capabilities.directory.instance` (a hash of the value). A mismatch, or a missing secret where the registry has one, makes the Worker a **candidate** recreation, never a confirmed one. The CLI then asks the root through `/shards/migration`:
  - the root holds the registry's incarnation → **not recreated** (the secret was removed by hand): the deploy refuses and reports, naming `ember shards directory status`;
  - the root holds a different incarnation, or `global:main` holds data → the deploy warns and requires confirmation with `--yes` (F5). `ember deploy` gains no `--yes` (K14), so the confirmation is `ember shards directory prune --previous-instance --yes` (below), which the warning names; until it runs, the deploy refuses to touch any `dir_*` column;
  - the root and `global:main` are empty (a new Worker) → **confirmed**: the deploy resets every `dir_*` column, records the new `instance_id` and `instance_at = unixepoch()`, and treats the environment as existing for §9.1 (its layout comes from `ember.json`). D1 rows are **not** deleted: readers ignore rows with `reported_at < instance_at` (§6.2).
  The script's `created_on` is at most a warning ("the Worker's creation time changed"), never a trigger, until R18 confirms its stability.
- **`ember shards directory prune`** is the only path that deletes catalog entries other than `destroy`: `--previous-instance --yes` deletes the D1 rows below `instance_at` (sentinels kept) and confirms a candidate recreation; `--quarantined <name…|all> --yes` drops quarantine entries (§9.2). Each prune is recorded (registry `audit_log`, and the dashboard's audit log when run from there).

### 7.4 Registry schema migration (K9)

`REGISTRY_DDL` gains `dir_losses(project, env, incarnation, loss, kind, scope, gen, at, deployed_at, PRIMARY KEY (project, env, incarnation, loss))` and `shard_buckets(project, env, incarnation, bucket, stats, at, PRIMARY KEY (project, env, incarnation, bucket))`. New columns (`environments.dir_layout, dir_buckets, dir_incarnation, dir_legacy, dir_gen, dir_loss_since, dir_loss_acked, dir_flip_at, dir_op, dir_pending_default, instance_id, instance_at, worker_created_at`; `deployments.bundle_hash`) are added with `ALTER TABLE … ADD COLUMN`, one statement per column, each tolerating "duplicate column name", by the CLI when it opens the registry (`D1Registry.open`) and by the runtime before its first registry write, like `SHARDS_TABLE_DDL` today (`metrics.ts:290`). The `ember dev` registry (`dev-dashboard.ts`) applies the same `REGISTRY_DDL`. Readers treat a missing column as `NULL` (an older registry).

### 7.5 What is O(1) per shard lifetime

1 registration; 1 announcement to `global:main` if its kind receives `.replicated()` tables (§8); 1 last re-registration if it predates the migration. **Per restore of the shard:** 1 re-registration (a no-op upsert if its row exists) and, for a receiving kind, 1 `resync` announcement. **Per schema migration:** 1 report. **Per size doubling or quartering:** ≤ 1 report per day. **Per generation bump that covers its bucket:** 1 re-registration if active. **Periodic per shard: nothing.** **Periodic per bucket:** ≤ 1 D1 row per hour, only when changed, and (until retirement) ≤ 1 mirror RPC per minute while rows are queued (§9.2).

## 8. Replication targets until #220

Today `registerShard` in `global:main` also creates the `_ember_bcast_targets` row (`snapshot = 1`), and `syncBroadcastTargets`/`resyncAllTargets` walk `_ember_shard_directory` in **one transaction** (`replicated.ts:119-160`). Shards never compare replication versions themselves. In `buckets` mode:
- **Announcement, once per shard lifetime.** A shard whose kind receives `.replicated()` tables calls `global:main.announceTarget(shard)` (today's `registerShard` minus the directory insert) right after its first registration, and records `bcast_announced` in meta; while `bcast_announced` is unset, boot and the hourly tick retry it. After its own restore it calls `announceTarget(shard, { resync: true })` (today's rule). A forward through `global:main.registerShard` creates the target in the same call. Shards registered before the flip are already targets. The call runs in the background and never gates a write. Its rate is the sign-up rate of receiving kinds, exactly as today's first registration; #220 removes it.
- **Resync epoch (F4).** `_ember_bcast_meta` gains `resync_epoch` (an integer) and each target row gains `synced_epoch`. The drain treats a target with `synced_epoch < resync_epoch` exactly like `snapshot = 1`, and a finished snapshot sets `synced_epoch` to the epoch read when that snapshot started. So "every known target resyncs" is **one O(1) write**: a change of the replicated set (including turning tables back on after they were all off, since `syncBroadcastTargets` then forgets the version and the targets, `replicated.ts:120-131`), a restore of `global:main` (`restoreFinish`), and an admin `{ all: true }` each bump `resync_epoch`. Because the epoch is compared, not the log's `seq`, reused sequence numbers after a restore of `global:main` (the log's `AUTOINCREMENT` counter rolls back with it) can never make a receiver skip rows: every target snapshots first.
- **Seeding and GC (paged).** `global:main`'s alarm walks the occupied buckets of the receiving kinds in pages of 1,000 (the §6.1 merge, cursor in meta) and inserts missing targets with `synced_epoch = 0`, when the replicated set changes, when `global:main` is restored, once when `legacy` reaches `copied`, and once when the flip started lossy. The same alarm deletes, in pages of 10,000 by `target` order, targets whose kind receives nothing any more. That paging is only GC now: a target missed by a page is still resynced by the epoch. A second set change during a walk bumps the epoch again and **restarts** the walk from the beginning. The stored version is written when the walk finishes, so a crash resumes it. The walk costs ⌈S/1000⌉ · (1 + k + R) RPCs per such event, off the hot path.
- **Storage and CPU (Q8).** `_ember_bcast_targets` holds one ≈ 90 B row per receiving shard: 100M receiving shards ≈ 9 GB, above `global:main`'s 7 GB alert, and every replicated write is drained once per target. This is the Goal's stated exception; #220 replaces broadcast targets with snapshot pulls and deletes this section.
- Kinds that receive nothing make no call. The #221 allowlist gains "replication target announcement (until #220)", "directory occupancy (first contact)" (the root) and "legacy mirror (until retirement)", and loses "first registration (until #218)".

## 9. Migration without downtime

### 9.1 Who flips, and how

**Opt-in for existing environments (P5, K14).** An environment whose Worker existed before the default flip (slice 8) flips only when its operator asks: by the per-environment `ember.json` key `directory: { layout: "buckets" }` (applied by the next `ember deploy` of that environment), or by `ember shards directory migrate --env <e> --yes`. Both print the consequences first: one more deployment to 100% of traffic (every DO resets, WebSockets reconnect), older CLIs and dashboards stop working on the environment's whole-catalog commands (§9.4), the `fanOut` limit change (§6.1), and `ember shards ls` needing the admin token. Because the flip cannot be undone, a deploy that would flip asks for confirmation in a terminal; a non-interactive deploy flips only when the environment is named explicitly with `--env`. `ember deploy` on a `global` environment whose D1 lists ≥ 1M shards prints a one-line recommendation to migrate. The opt-in is reachable from slice 5b and marked experimental until slice 6.

**New environments (K6).** When the Worker is created by this deploy (strategy `create`), the deploy, before the first upload: reserves the incarnation (compare-and-set), inserts the sentinels of the schema's kinds, and generates `EMBER_INSTANCE_ID`; the **first** upload (the Script PUT) carries `EMBER_DIR_LAYOUT` and `EMBER_INSTANCE_ID`. The brand-new root and `global:main` adopt the layout from the secret at their first boot; `global:main` starts at `legacy = retired` (there is no legacy table to copy) and writes the retirement marker (§9.2) at once; `flip_at` is the deploy's time. There is no second deployment and no loss. If the built bundle lacks bucket support (see the preconditions below), the environment starts `global` and the registry records `dir_pending_default = 1`; the first later deploy whose bundle supports buckets treats it as an opt-in (with the consequences printed). `ember.json` `directory: { layout: "global" }` keeps a new environment on `global`. A Worker recreated outside the new CLI is not new (§7.3).

**Preconditions** of a flip. All of these must hold, or the flip is skipped with a notice (`ember deploy` continues; `migrate` fails):
- the **deployed** version supports buckets (Q3): its capabilities, read pinned to that version, report a `directory.protocol`; unreachable capabilities, no admin token, or a prebuilt bundle with no marker count as "no support";
- the **built bundle** the flip will upload declares bucket support: the CLI reads the directory protocol from the resolved `@freecorps/ember-runtime` in the bundle at build time, as it checks `authHasLazy` (`build.ts:55`); an unknown or prebuilt bundle counts as "no support";
- the latest uploaded version is the deployed one, and no gradual split is active;
- the root and `global:main` could be read (an older runtime's 404 means `global`; an error refuses the flip);
- N ≤ 32, or the account's plan is not confirmed as Free (K8, §2);
- the linked dashboard, if any, has bucket support (feature `shards-buckets`); otherwise the flip needs `--allow-directory-skew`, which prints what that dashboard will show for this environment (stale D1 data; from slice 7b, no new shards).

**Steps** (each recorded in the registry; a re-run resumes):
1. take the directory operation lease (§4.1); reserve the incarnation (compare-and-set) and insert the D1 sentinels (§7.3);
2. `POST /api/_ember/shards/migration { start, n, incarnation }` against the deployed version. `global:main` handles it with a reservation set before its first `await` (it refuses while a restore of `global:main` is reserved or pending, F6): it decides whether the flip **starts lossy** from its own state (no `EMBER_REGISTRY`, or any past restore: `restore:<nonce>` outcomes in meta or `undo:` bookmark rows; F7), records the `legacy` loss if so (§4.4, refusing if it cannot), calls `rootStub.adopt(record)`, then commits `legacy = copying` and its cached layout. Idempotent: a re-run finds the record adopted and the loss recorded (keyed by incarnation). A 404 or any error aborts the flip here (nothing else changed; the sentinels stay, harmlessly);
3. record `dir_layout`, `dir_buckets`, `dir_incarnation` and `dir_legacy` in the registry;
4. upload a version built from the deployed version's modules and metadata with `EMBER_DIR_LAYOUT` (and `EMBER_DIR_GEN`, if any; K16 fallback as in §4.3), deploy it to 100% of traffic, re-check it is the deployed version, record `flip_at` (registry, then the root), and release the lease.

`ember deploy` runs these steps after its own deployment, so the version it just deployed is the deployed version; a deploy that brings the first bucket-aware runtime therefore flips in the same run (two deployments). Between steps 2 and 4 no shard has the secret, so every registration goes through `global:main`'s forward (§4.2): nothing wedges, nothing bypasses the buckets.

### 9.2 Phases (`legacy`)

1. **`global`:** today's behavior. Bucket code is present; in the shadow test mode (slice 2) it is also written.
2. **`copying`** (from step 2). Shards register in buckets, directly or through the forward. `global:main`'s alarm copies `_ember_shard_directory` by its `rowid` (the legacy table is a rowid table; the bucket table is `WITHOUT ROWID`) in batches of ~25,600 rows (~4 MB in memory), grouped by bucket into `dirImport` RPCs (same `MIN` upsert, `origin = legacy`, never overwriting `origin = shard`; ≈ 800 rows per RPC at N = 32). **At most 32 copy RPCs per alarm invocation, whatever N (K8)**: at N > 32 a batch's bucket groups are sent across several invocations, with the set of buckets already done kept in meta (≤ 512 B at N = 4096), and the cursor advances only after every group of the batch succeeded. Rows the catalog cannot hold (a name that fails the current `isValidShardName`) go to `_ember_dir_quarantine` and are counted in `/migration`; they never wedge the copy and they keep the guard from being complete (§6.3) and the scrub refused (§4.4). Rows whose names are not well formed are imported with `malformed = 1` (§2). Unknown (dropped) kinds are copied, and `kinds=all` lists them. Each transition is reported to the root.
3. **`copied`.** Readers still merge the legacy table as an extra source until retirement. **Every** new-code boot of `global:main` in any state from `copying` on checks `max(rowid) > cursor` and copies the tail, so rows written by old-code `global:main` instances (the seconds of a deploy, or a rollback made outside the CLI) come in (F15).
4. **`retired`**, only through **`ember shards directory retire --yes`** (K3), never as a side effect of a deploy. It takes the directory operation lease, so no rollback deploy can interleave (F15), and requires `legacy = copied` and every active version (pinned capabilities) reporting bucket support **and** `layout = buckets` from its secret. It prints the rollback consequences: after retirement, a version older than the first bucket-aware release makes `global:main` read-only (`RuntimeSchemaTooNew`) and its message's advice to restore with `--discard-newer` must **not** be followed (it would roll back the catalog and app data), and a bucket-aware version without the secret fails `ctx.shards` loudly (§6.1). Then `POST /shards/migration/retire` makes `global:main` copy the tail, set `legacy = retired`, and in the same transaction set its `rt_schema` to `"<n>+catalog"` (n = the current runtime schema): pre-bucket code reads it as not a number and refuses with `RuntimeSchemaTooNew` instead of serving a partial catalog. **Every bucket-aware release, from the first one (slice 1), parses the suffix**, accepts it on `global:main`, and keeps it when it upgrades runtime tables; app shards, buckets and the root never get it. After retirement `global:main.legacyMirror` acks and drops what it receives and answers `retired`; a bucket that gets that answer stops mirroring for good (it persists it) (F15). Readers drop the extra source once the root reports `retired`. `global:main.registerShard` still forwards or refuses (§4.2).
5. **`deleted`**, through `ember shards directory retire --delete-legacy --yes` (in the same run or later). Since pre-bucket code is already locked out by the marker and every release that can run accepts it, deletion is only space reclamation: the transaction that starts deleting records the current `max(rowid)` and resets the copy cursor to 0 (rowids restart once the table is empty). Rows at or below that mark are deleted in batches; any legacy row above it (a restore of `global:main` to an earlier bookmark brings old rows back) is copied, then deleted, and the marker is written again.

**The legacy mirror (P7).** Until `retired`, each bucket keeps `_ember_dir_mirror(kind, key)`, filled in the registration transaction when the upsert **inserted** a row with `origin = shard`. Its alarm drains it in batches of up to 1,000 to `global:main.legacyMirror(rows)` (`INSERT … ON CONFLICT DO UPDATE SET registered_at = MIN(…)` into `_ember_shard_directory`), when 1,000 rows are queued or 60 s after the oldest. In the same transaction `global:main` advances the copy cursor past the rows it just inserted if the cursor was at `max(rowid)` before, so mirrored rows are not copied back. So the legacy table stays as complete as today, within ~60 s, for any reader that only knows it: a rollback made outside the CLI, an older guard's per-kind read. The cost (F16) is ≤ 1 singleton RPC per bucket per minute while rows are queued and ≤ 1 per 1,000 registrations (≈ 10/s during a 10k/s sign-up burst at N = 32, ≤ N/60 s ≈ 0.5/s when registrations trickle), allowlisted until retirement.

**Quarantine exits (P1).** Daily, while the quarantine is not empty, `global:main`'s alarm re-checks each entry: one whose name is now valid and whose canonical form `dirGet` finds in its bucket (it re-registered) is dropped. `ember shards directory status --quarantine` lists entries; `ember shards directory prune --quarantined <name…|all> --yes` drops them. Each drop is recorded in `global:main` (name, time, reason, caller) and listed by `status --quarantine`; a drop from the dashboard also enters the dashboard's audit log. (A restore of `global:main` rolls the quarantine back with the cursor; the re-copy quarantines the same rows again, which is conservative.)

### 9.3 Legacy shards

A shard with `catalog_registered` and no `dir_registered` re-registers once, in the background, on its first activity under a bucket-aware runtime that knows the layout, after a delay of `hash(name) mod 24 h` persisted as `dir_rereg_at` (F3): no synchronized wave, and no gate (its `catalog_registered` opens it, §5). This replays today's daily re-registration one last time, which recovers shards whose `global:main` row an earlier restore lost, and is what makes a `legacy` loss ackable at `max(t0, at) + 48 h` (§4.4). The same delay applies to `.e2ee()` shards (revision 3 registered them before their first commit; F3 removes that wave).

### 9.4 Older runtimes, CLIs and dashboards

**Older runtimes.** A pinned old-version shard keeps calling `global:main.registerShard` (forwarded, or legacy-registered by old-code `global:main`, and copied) and upserting D1 (still read by the new CLI). Old runtimes never address a directory DO, and a directory DO refuses to boot under them (§2.1). App shards gain only meta keys.

**Older CLIs** (P2). From step 1 of the flip (or the first upload of a new environment), the environment's D1 rows include sentinels, which every runtime endpoint refuses with 400 `bad_shard`:

| Older command | Outcome on a bucketed environment |
|---|---|
| `restore --all` | the plan cannot read the sentinel's bookmarks → "n shard(s) cannot be restored to that point; nothing was changed" (`restore.ts:376`). Fails closed. |
| `migrations run/status/cancel --all [--kind k]` | runs on the listed shards; the sentinel's line is `FAILED: invalid shard "<kind>:_ember catalog moved, upgrade the ember CLI"`, and the exit code is 1. Migrations are resumable and idempotent, so the shards it did run are not harmed; the message says what to do. |
| `e2ee migrate --all [--kind k]` | the same per-shard behavior and exit code 1; with `--purge-audit`, the failed sentinel skips the archive scrub ("skipped because one or more shards failed", `e2ee.ts:564`). The scrub fails closed. |
| `export --all` | the export of the sentinel fails with 400 and `exportEmber` throws; the zip stays at `<out>.partial` and nothing is written at `--out`. |
| `deploy --preflight`, and `deploy` with the #203 guard | the sentinel is `✗ cannot check: HTTP 400 bad_shard` → not complete; `--preflight` exits 1; `--allow-e2ee-*` raises `E2eeCoverageError`; without it, the existing warning. |
| `deploy` (plain) | works; keeps the secrets (`keep_bindings`). Bundling a pre-bucket runtime is a rollback made outside the new CLI (§9.5). A `--gradual` split is covered by negotiation (§4.1). |
| `shards ls`, MCP `shards` | lists the D1 rows, sentinels visible (they tell the operator what to do); the list is the D1 snapshot. |
| `destroy` | deletes the Worker and keeps D1 rows, as today; the next new-CLI deploy detects the candidate recreation (§7.3). |

**Older dashboards** read D1 and show the sentinels and the D1 snapshot, and `_dir` as a kind in metrics (K20). The flip refuses without `--allow-directory-skew` while the linked dashboard lacks bucket support (§9.1), and so does every deploy that brings the runtime that stops per-shard D1 upserts (slice 7b) to a bucketed environment (K10).

### 9.5 Gradual deploys and rollbacks

**Gradual deploys.** A Durable Object runs one version for the whole of a gradual deployment (§14). While `layout = buckets`, `ember deploy` refuses `--gradual` whenever the active and new versions differ in bucket support or in directory protocol, in either direction. Each active version's `directory.protocol` comes from its pinned capabilities; none = no bucket support, and unreachable capabilities, a missing admin token or a prebuilt bundle refuse the gradual deploy (fail closed). A gradual split made outside the CLI is covered by negotiation (§4.1): mixed versions use the common protocol, and only a protocol below `P_FLOOR` fails, loudly.

**Rollback to a runtime older than the first bucket-aware release.** `ember deploy` refuses a bundle without bucket support on a bucketed environment unless `--allow-directory-skew` (which takes the directory operation lease, so it cannot race `retire`), and always after retirement. With the flag before retirement, or done outside the CLI (the Cloudflare dashboard), old code sees the legacy table, which the mirror keeps as complete as today until retirement: `ctx.shards` misses at most the last ~60 s of registrations, old guards read D1 (sentinels → not complete), and shards register in `global:main` again. On roll-forward, the boot check copies them. After retirement, pre-bucket code finds `global:main` read-only (`RuntimeSchemaTooNew`, §9.2): loud, never a partial catalog.

**Rollback to a bucket-aware version without the secret** (the version deployed just before the flip). Shards that already registered keep `dir_layout` in meta and behave as before (§4.2). Shards that never registered pay one forward each. Only a version that predates the persisted `dir_layout` (none, since it ships with the flip) would reinstate the 24 h path through `global:main`: 1,157 RPC/s at 100M active shards, above `global:main`'s ~1k req/s. The CLI refuses such a rollback like any rollback before the flip release. After retirement, readers in such a version fail loudly (§6.1).

### 9.6 Embedded runtimes, `ember dev` and `emberTest`

**Embedded runtimes** (no CLI, no registry): `global` mode, supported indefinitely and never broken by retirement. To opt in (K15), an operator: binds `SYSTEM` (`POST /shards/migration { start }` refuses without it, fail closed), calls `POST /api/_ember/shards/migration { start, n, incarnation }`, then sets the secret `EMBER_DIR_LAYOUT` (and later `EMBER_DIR_GEN`) by hand, in that order. Losses are allocated by the root and recorded and acknowledged through `POST /shards/losses`. **Finishing:** once `/shards/migration` reports `legacy = copied`, every active version runs a bucket-aware runtime with the secret, and no gradual split is active, the operator calls `POST /shards/migration/retire` (and later `{ deleteLegacy: true }`); nothing enforces the version check without the CLI, which contracts.md "Embedding the runtime" states. Absent `EMBER_DIR_GEN` = generation 0. (See the open objection on `SYSTEM` in §16.)

**`ember dev`** runs the layout the environment's `ember.json` asks for; a new `.ember` state starts bucketed from slice 8 (like a new environment), an existing one stays `global` until `directory: { layout: "buckets" }`. The layout reaches the runtime as a binding `EMBER_DIR_LAYOUT = buckets:<n>:dev` (not through `.dev.vars`, which drops `EMBER_*`); the flip of persisted state runs the same `start` and copy. Going back to `global`, or a persisted layout that differs from `ember.json` (N or layout), is refused with a message that names both fixes: delete the local state directory (it names the path; local data is lost) or set the matching `ember.json` value. No new flag.

**`emberTest`** keeps contracts.md's semantics (`ctx.shards` lists shards the test has already touched) and existing suites unchanged: its `limit` handling stays what it is today wherever it already matches the runtime, and a test pins that the existing `emberTest` suites pass unchanged. It gains the pinned comparator, real `registeredAt`, and `t.directory.failNext(n)`, which makes the next n catalog reads throw `Unavailable` so apps can test that path (slice 3).

## 10. Failure analysis

| Event | Outcome |
|---|---|
| Shard crashes before `dirRegister`, or after it but before its meta write | Next boot registers again; the upsert is a no-op (`MIN`). Gated writes never committed. |
| Registration fails and the shard goes idle | `dir_reg_due` + alarm retries hourly while idle (§5); it commits nothing meanwhile in `buckets` mode. |
| Bucket crashes inside a transaction | Rolled back; the caller retries (gate: `Unavailable`). |
| Bucket unavailable | Its new shards refuse first commits (1/N of new shards); every page over it fails after its retries; the guard is not complete. Other buckets unaffected. |
| Root unavailable | Every `buckets`-mode page fails; first commits of the first shard of a (kind, bucket) pair wait; registrations of shards whose group is held are unaffected; `/migration` is `unknown` (guard not complete, scrub refused). |
| Bucket overloaded | Answers `retry-after`; re-registrations move their `dir_rereg_at`; pages retry, then fail. |
| Bucket or root loses rows (bug, incident) | Unknown until an operator runs `reregister` (or an active shard's report gets `unknown` and re-registers, §7.1). Then: loss recorded, root rebuilds occupancy for the scope, lossy (guard incomplete; scrub refused for good unless `--accept-directory-loss`), active shards re-register within W, idle ones at their next activity, `ack-loss <L>` after `t0 + 2W`. |
| Loss acked, then another loss | A new loss number above `acked`: lossy again (§4.4). |
| `ack-loss` races `reregister` | The lease serializes them; the ack's compare-and-set names `since` anyway. |
| Bump upload fails, or a rollback removes the bump | `deployed_at` unset, or an active version without `gen ≥ g`: the loss cannot be acked; the holding period restarts (§4.4). |
| Registration races the copy, a forward or the mirror | Same commutative upsert; final row = `MIN(registered_at)`, `origin = shard`. |
| Copy crashes mid-batch | Cursor not advanced; the batch's remaining groups are re-sent; idempotent. |
| Bucket crashes between `dirOccupy` and its row | Occupied empty bucket; readers merge it (empty); the next write calls `dirOccupy` again (idempotent). |
| Two deploys flip at once | The lease admits one; the incarnation compare-and-set backs it up. |
| Root or `global:main` unreadable, or a 404 to `start` | Flip skipped (deploy) or failed (`migrate`), nothing adopted. |
| Secret absent, older than the registry, or mismatched | Persisted `dir_layout`, or registration through `global:main` (forwarded); lower generation ignored; layout sticky; a deploy reports the drift (§4.1). |
| Rollback to a version without the secret | Registered shards keep `dir_layout`; unregistered ones forward once each (§9.5). |
| Mixed versions (a gradual split outside the CLI) | Common protocol; below `P_FLOOR`, loud refusal. Never a silent misroute. |
| Old-code `global:main` accepts a registration after the flip | Legacy row; merged by readers, copied at the next new-code boot; the shard's `catalog_registered` opens its gate while `dir_legacy ≠ retired` (§5). |
| Old code wakes a directory DO (alarm after a rollback) | Refuses on the marker; writes nothing (§2.1). |
| Restore of `global:main` while `legacy = copying` | `legacy` loss recorded before it is scheduled; copy re-runs from the restored cursor; targets resync by epoch (§4.6). |
| Restore of `global:main` while `legacy ≥ copied` | Tail copied first; nothing lost; copy cursor rolls back and re-copies idempotently. |
| Two restores of `global:main` prepared at once, or a restore racing `start`/`retire` | The reservation is set before the first `await`; the second is refused (F6). |
| Restore of an app shard | Meta rolls back: it re-registers if the bookmark predates its registration (no-op upsert); a replica target re-announces with `resync`; `dirReport.seq` stays higher than the stored one. |
| `ember destroy`, then recreate | Worker, DOs and secrets gone; then D1 rows, `dir_*` and `instance_*` deleted; new incarnation and instance. |
| Worker recreated outside the new CLI | Candidate by instance id; confirmed only when the root and `global:main` are empty; `dir_*` reset; D1 rows hidden by `instance_at`, deleted only by `prune` (§7.3). |
| Secret `EMBER_INSTANCE_ID` removed by hand | Candidate; the root still holds the incarnation → refused and reported, nothing reset (§7.3). |
| Legacy row with an invalid name | Quarantined; guard not complete and scrub refused until it re-registers or is pruned (§9.2). |
| Shard name not well formed | Row `malformed`, listed `unchecked`: guard not complete, scrub refused (§2). |

## 11. Invariants

- **I1 (coverage):** in the `buckets` layout, a shard that committed a write has a row in its bucket, or in the legacy table while `legacy < retired` (or in D1, for writes it made in the `global` layout before the flip), unless a recorded loss postdates its registration and it has not re-registered since. While that loss is unacknowledged the directory is lossy. Once it is acknowledged, the shard may be missing until it re-registers (at `dir_rereg_at`, ≤ W after the bump if it is active, else at its next activity). In the `global` layout I1 holds as today for `.e2ee()` schemas.
- **I2 (reads):** a page either fails, or contains every row acked before its occupancy read, plus some subset of the rows acked during the page's window (from the occupancy read to its last source answer), sorted by full identity and deduplicated on it; nothing that was never registered appears. `next` is non-null iff a distinct row follows (admin: plus the reproduced kind-boundary rule).
- **I3 (routing):** every writer and reader of an environment uses the same N, incarnation and hash, and a common protocol ≥ `P_FLOOR`; a mismatch is an error or a forward, never a silent misroute.
- **I4 (no singleton, D16):** in a new environment with the layout known, a shard's boot, registration, first write, due jobs and steady state make 0 RPCs to `global:main`, `System` or `Auth`. Exceptions: `announceTarget` for new shards of kinds receiving `.replicated()` tables (until #220), and the root's first contact per (namespace, group, bucket). In an environment migrating from `global`, also the buckets' legacy mirror and forwards for shards that do not know the layout, until retirement.
- **I5 (cost):** nothing in the catalog or registry is periodic per shard; per-bucket periodic work is ≤ 1 D1 row per hour plus, until retirement, ≤ 1 mirror RPC per minute while rows are queued (and ≤ 1 per 1,000 rows).
- **I6 (occupancy):** a row in bucket b for group g ⇒ `(g, b)` is in the root's occupancy, or the bucket's `dirOccupy` for g has not returned yet (and the row is not committed), or a recorded, unacknowledged loss covers b. A bucket commits no row of g before `(g, b)` is in occupancy.
- **I7 (stickiness):** within an incarnation, layout never leaves `buckets`; N never changes; generation, `dir_loss_since`, `dir_loss_acked` and `legacy` never decrease in the root or the registry; `dir_loss_acked ≤ dir_loss_since`; a loss is acknowledged only when it and every earlier unacknowledged loss is recovered on every active version (§4.4); loss numbers are allocated by one allocator.
- **I8 (archive scrub):** the audit-archive scrub of table T runs only when the incarnation has recorded no loss, the quarantine is empty and no row is `unchecked`, unless `--accept-directory-loss`; and no shard writes plaintext rows of T under the install-wide prefix after the scrub unless it was missing from the scrub's set **and** (the scrub ran with `--accept-directory-loss`, or it is the pre-flip residual of §4.4). #261's marker closes both.
- **I9 (directory roles):** no app DDL, migration, bookmark or engine ever runs in a bucket's or the root's storage, under any version.
- **I10 (lease):** at most one directory operation (flip, `reregister`, `retire`, skew deploy) acts on an environment at a time, and each re-checks its preconditions after taking the lease.

## 12. Test plan

| #218 acceptance criterion | Test |
|---|---|
| 10k shards booted → 0 RPCs to `global:main`, spread across every bucket | `packages/runtime/test/directory.test.ts` (workerd, **new environment**: secret present from the first boot, `legacy = retired`, no `.replicated()`): boot 10k named shards (non-`.e2ee()` and `.e2ee()`), each committing one mutation. #221 counters: `global = 0` from shards, buckets and the root, literally; root `dirOccupy` = exactly one per occupied (group, bucket); bucket RPCs = 10k registrations. A second boot round → 0 everywhere. Spread, for each of 8 seeded name sets and for N = 32 and N = 256: every bucket within exact Binomial(10⁴, 1/N) quantiles at 2.5·10⁻¹⁰ per bucket and side (210..426 at N = 32, 7..84 at N = 256), so a uniform hash fails with probability < (32 + 256) × 2 × 8 × 2.5·10⁻¹⁰ ≈ 1.2·10⁻⁶. **Separately** (`directory-legacy.test.ts`, an environment migrated from `global`): mirror RPCs ≤ ⌈10k / 1000⌉ + N per minute of the run, forwards only for shards without the layout, and both disappear after `retire`. |
| A registered shard booted daily for 30 simulated days → 0 directory RPCs; exactly 1 after a bump | Injected clock, recovery slice: 30 boots → `dir = 0`. Raise `EMBER_DIR_GEN` for its bucket → exactly 1 `dirRegister`, at `dir_rereg_at`, including when the shard only lives for one short boot (the alarm fires it); `dir_rereg_at` is gone afterwards; a `retry-after` moves it; a second bump computes a new one. A lower value → 0. |
| First `.e2ee()` mutation of a new shard = 1 bucket RPC | `examples/e2ee` workerd, kind already occupied: `dir = 1`, `global = 0`. The same for a non-`.e2ee()` schema (F1). With the bucket failing, the mutation resolves `Unavailable` and nothing is committed; after a failure while idle, the alarm retries. With the secret absent or carrying another incarnation: `global = 1` (forward). Before adoption: the legacy ack opens the gate. A pre-flip shard with `catalog_registered`: 0 RPCs before its first commit, 1 `dirRegister` within its 24 h spread. |
| D1 writes per hour ≤ N + kinds, independent of shard count | Fake D1: 10k shards active for 3 simulated hours (sizes doubling on some, reports reordered, one report for a missing row, one new kind) → ≤ N `shard_buckets` writes per hour, 1 sentinel for the new kind, 0 `shards` writes, no full-table read in buckets (statement log), the newest report kept, the missing row re-registered, reports spread over the hour after a migration. |
| `ctx.shards.list` over 5k shards = the same sequence as today | 5k names (ASCII, astral, U+E000–U+FFFF, kind-prefix pairs like `org`/`org2`, two kinds sharing a key) in a legacy `global:main` and in buckets, with overlaps (dual-read). For every `limit` in {1, 7, 100, 1000} and every cursor from the legacy run: identical `shards` and `next`. Same for `GET /api/_ember/shards` across kinds, including the kind-boundary page, and `kinds=all` against `ORDER BY shard`. `emberTest` uses the same comparator. Read-after-write: register, then list → present. A reader without the secret: today's path, unchanged (K1). |
| #203 coverage tests pass | CLI guard tests and the e2ee workerd coverage tests unchanged, plus: a failing bucket → not `complete`; root unreachable → retried, then not `complete`; lossy → not `complete` until `ack-loss`; old CLI + lossy → 503 → not `complete`; a quarantined or `malformed` row → `unchecked`; a `global:main` row in D1 → complete, `global:main` asked once; a pinned pre-bucket version on a bucketed environment → not complete; a pending restore → not complete. |

Plus: merge property test (random contents, `m` down to 1 to force refills, duplicates at boundaries, shared keys across kinds, injected transient and permanent failures) against a sorted array; `fanOut({ limit })` RPC counts at N = 32 and 256; hash vectors; the roles (marker before DDL, deferred boot with `ctx.id.name` undefined, old code refusing a marked bucket and root, I9 by statement log); layout, incarnation and protocol mismatch (forward, negotiation, `P_FLOOR` refusal) and reader fallbacks against a root without the method (K1); the incarnation race and the lease (two flips, `retire` against a skew deploy); the flip procedure step by step with a crash between every pair of steps (adoption before the secret, 404 on `start`, deployed version without support, prebuilt bundle, dashboard skew, a restore reserved during `start`); a new environment's first upload carrying the layout (K6) and the `dir_pending_default` fallback; the gradual refusal both ways and when capabilities are unreachable; copy crash/resume with ≤ 32 RPCs per invocation at N = 4096, quarantine with its exits (re-registration, `prune --quarantined`, audit record); the mirror (batching, cursor advance, `retired` answer stops it, rollback to a pre-bucket version shows ≤ 60 s of missing registrations); bucket and root PITR refusal; `global:main` restore while `copying` (loss recorded first, refused when the registry is unreachable) and while `copied` (tail first, no loss), concurrent `restorePrepare` calls, `start` refused during a pending restore; loss numbering (flip-lossy, ack, bump → lossy) with one allocator (no runtime allocation in DO storage when the registry is bound), ack refusals (bump not deployed, an active version without the bump, a rollback restarting the holding period, before `t0 + 2W`, a `legacy` loss before 48 h or with the copy incomplete, racing a newer loss), `--force` limits, times from `unixepoch()`; `--purge-audit` refused after any loss, with a non-empty quarantine and with an `unchecked` row; `reregister` resume and refusal when the latest upload is not deployed, the K16 hash fallback; occupancy rebuild after a recorded loss; `destroy` ordering; instance id: candidate, confirmed, removed by hand (refused), `prune --previous-instance`; registry `ALTER TABLE` idempotence on an old registry and the dev registry; sentinels against every older-CLI command of §9.4 (the older CLI built from the previous release tag) and a kind added by an older CLI (root writes its sentinel); the retirement marker accepted by every bucket-aware release and a rollback to the first bucket-aware release with `global:main` serving; `--delete-legacy` with rows brought back by a restore; `kinds=all` with a dropped kind; resync epoch (set change, restore with reused `seq`, a second set change restarting the walk); revoke targets only after a found row, and `derived: 0` without the `member` model; capabilities with no DO call; dashboard and CLI against runtimes with and without each feature in both modes; `ember dev` flip and mismatch message; `emberTest` existing suites unchanged and `failNext`.

### 12.1 The model check

The protocols that are not obvious (registration, occupancy and the gate; losses, acks and the scrub; the restore of `global:main`; the legacy copy, mirror and retirement under mixed versions; broadcast targets) are checked by an explicit-state model checker in `packages/runtime/test/directory-model/`, Node, pure state machines, like e2ee's `review2` property test, with a clock as an explicit step.

**Checker.** Breadth-first search with canonical states (sets sorted, symmetric actors ordered, the clock abstracted to the events that matter: "before W", "W elapsed", "2W elapsed", "48 h elapsed"). Visited states are stored as **64-bit hashes in typed arrays** (open addressing over two `Uint32Array`s, 8 B per slot at a 0.5 load factor, so 2·10⁷ states ≈ 320 MB); the collision probability at 2·10⁷ states is ≈ n²/2⁶⁵ ≈ 1.1·10⁻⁵, which is stated in the output. Each run prints its **state vector** (component, domain size), the product, the reachable states found, transitions, **transitions per second**, depth and peak memory, and fails if its budget is exceeded. It never cuts a budget silently.

**Steps** are a DO transaction, a D1 statement, one RPC send or one RPC delivery (awaits are separate steps); a single-threaded DO is atomic between awaits, so interleavings happen only there. **`global:main` and buckets have ≤ 2 messages in flight** (reentrancy across awaits: two forwards, a forward and a `start`, a mirror batch and a page); the root and shards ≤ 2 as well where it matters, as listed. Crashes happen between any two steps of an actor. Integers are concrete and bounded.

**Fault and progress (F12).** Every step is classed as **fault** (a crash, a failed RPC or D1 statement, an unavailable binding, a bucket row loss, a restore, a rollback, a version change, `retry-after`) or **progress** (everything else, **including a retry**: a retry after a failure is progress, the failure was the fault). The checker verifies, in one extra depth-first pass with two color bits per state, that the subgraph of progress steps has **no cycle** outside goal states, and that every state with no progress step enabled **is** a goal state. Since without faults every RPC succeeds, a retry cannot loop. Together these show that, from every reachable state, any schedule without further faults reaches the goals. The goals: every waiting gate opens; every registration that failed is eventually acked; `legacy` reaches `copied`; the occupancy rebuild of a recorded loss finishes; every loss becomes ackable once the clock passes its bound; every target reaches `synced_epoch = resync_epoch` with the source's content.

**Mutation runs.** Each sub-model is also run against seeded bugs and must find a counterexample: the gate limited to `.e2ee()` schemas (F1), an ack that skips the per-version check (F2), a resync paged without the epoch (F4), the reservation set after the first `await` (F6), a runtime loss allocation in DO storage with the registry bound (F8). A sub-model that cannot find its seeded bug is too weak and fails.

**Sub-models and state vectors.** Each sub-model runs as several **jobs**, each fixing the components marked *scenario* (so the fault script and the configuration are enumerated across jobs, not inside one state space). The product of a job's remaining components is a **hard upper bound** on its reachable states, and every job's bound is ≤ 2·10⁷. Slice 1 prints these vectors and the measured counts.

| Sub-model | Actors, steps and checks | State vector of one job (domain sizes) | Bound per job | Jobs (scenario components) |
|---|---|---|---|---|
| **A. Registration, occupancy, gate** | S1, S2 (same kind, bucket b0); b0 (≤ 2 in flight); b1 (receives only misrouted calls, for I3); the root (adoption, occupancy, ≤ 2 in flight); `global:main` (forward, legacy rows, ≤ 2 in flight). Checks I3, I6, I9, the gate table of §5 (F1, F3, K2), the gate opens, failed registrations are retried while idle. | shards S1, S2 symmetric: 13 local states each (registration none / `catalog` / `dir` × request idle / to bucket / to `global:main` / retry armed × gate open / waiting), as a multiset 91; b0 (group held × rows × waits 0..2) 15; b1 2; root (adopted × occupancy × in flight) 12; `global:main` (cached layout × legacy rows × forwards in flight) 32; crashes used 0..2: 3 | 3.1·10⁶ | 10: secret absent / ours / other incarnation × `global:main` code new / old (old only without a matching secret) × version change none / rollback |
| **B1. Losses, acks, deployment** | registry counters and `dir_losses`; the **deployment's secret state, separate from the registry** (active versions and what each carries); the root's mirror; the clock; `reregister`, `ack-loss` and a deploy; S1 in b0, S2 in b1 with their generations. Checks I7, the one allocator, every ack refusal of §4.4 including a rollback restarting the holding period, Q1's trace; losses become ackable. | registry (since, acked ≤ 2) × loss rows 24; active versions 3; root lag 3; clock 3; shards (registered × gen current / stale / re-registration pending × active / idle) 100; bucket rows 4; CLIs (reregister step 0..3 × ack idle / checking) 8; faults (crash 0..1 × row loss 0..1) 4 | 8.3·10⁶ | 12: loss script (none; legacy; bump; legacy then bump) × deployment script (steady; rollback; gradual) |
| **B2. Gate, audit and scrub** | S1, S2 with registration (failing, retried while idle), activity, audit rows (none / plaintext / purged) and R2 plaintext; losses abstracted to none / recorded / acked; quarantine and `unchecked`; the scrub CLI; #261's marker. Checks I1 and I8 (F1: no unregistered shard writes plaintext; the scrub refused on loss, quarantine, `unchecked`). | losses 3; shards 30 each (900); bucket rows 4; quarantine or `unchecked` 2; scrub step 4; faults 4 | 3.5·10⁵ | 8: `--accept-directory-loss` × #261 marker × a pre-flip shard with or without a D1 row |
| **C. Restore of `global:main`** | `global:main` (`legacy` state, cached layout, restore none / reserved / scheduled / restarted, `start` or `retire` in progress, tail behind / caught up, ≤ 2 in flight); the root; legacy rows of S1, S2; their gate state. Checks F6 (reservation), F7 (loss before scheduling while `copying`, tail first while `copied`), I6, I7; liveness: the copy finishes. | `global:main` 1,584; root (adopted × `legacy` max × losses 0..1) 12; legacy rows 9; shard gate states 9; faults (crash 0..2 × restore 0..1) 6 | 9.2·10⁶ | 4: bookmark before / after adoption × secret absent / present |
| **D. Copy, mirror, retirement, versions** | `global:main` old and new code with its legacy table (rowids 0..3 with reuse), copy cursor, quarantine, `legacy` up to `deleted` and the retirement marker; buckets with their mirror (queue, `retired` stop); two runtime versions with different `p`, each DO pinned; a reader (`m = 1`) or a guard. Checks I2 against the page window, I3, legacy completeness within the mirror bound, retirement only after the copy passed every legacy row and every version is bucket-aware with the secret, pre-bucket code refused after retirement, every bucket-aware release serving after it; liveness: `copied`. | `global:main` (code × legacy rows × cursor × state × marker × in flight) 4,480; buckets (rows × mirror queue × stopped) 72; quarantine 2; reader or guard 8; crashes 0..1: 2 | 1.0·10⁷ | 9: DO-to-version pin scripts (gradual, flagged rollback, out-of-CLI rollback, rollback to the version without the secret) × reader / guard |
| **E. The merge** | A property test, not a model: random sources, refills, duplicates, shared keys across kinds, failures. | — | — | — |
| **F. Broadcast targets (F4)** | `global:main`'s log (seq reuse after a restore), `resync_epoch`, replicated-set version, the seeding/GC walk; targets T1, T2 (rows) and their receivers (applied content); ≤ 2 deliveries in flight. Checks that no receiver keeps rows the source no longer has or misses rows it has, across a restore with reused `seq`, a paged resync, and a second set change during a walk (the walk restarts); liveness: every target synced. | `global:main` (seq 0..2 × epoch 0..2 × set 0..1 × walk 4) 72; target rows 19 each (361); receivers 6 each (36); in flight 7 | 6.5·10⁶ | 12: fault script (none; crash; restore; restore and crash) × set change none / once / twice |

**Cost.** Bounds are upper bounds; reachable counts are lower. A job at its bound with a branching factor near 10 is 2·10⁸ transitions, ≈ 7–17 min at the 2–5·10⁵ transitions/s a JS checker of this kind reaches, plus about as much again for the liveness pass. Revision 3's "10⁶–10⁷ states" per sub-model had no derivation and is withdrawn. Slice 1 builds the checker and model A and prints its vectors and measured counts; each later slice adds its sub-model. The jobs run in their own `directory-model` CI row, sharded over runners, on changes to the directory code and nightly. A job that exceeds its budget is reduced in a stated way (recorded in its file header), or, for B1 and C, ported to TLA+ and checked with TLC (decided from the measured numbers). Locally, jobs run one at a time (the heavy-suite lock applies).

## 13. PR slicing

Each slice ≤ ~1,500 non-test lines. `main` is releasable after each. New behavior is opt-in until slice 8, and `global` mode is unchanged throughout. The 24 h re-registration path stays in `buckets` mode until slice 6 lands its replacement, so no slice drops self-healing before the recovery tools exist. Every slice PR carries an **"Operator notes"** section; the release PR aggregates them under "Breaking / operator notes" (K17). Each slice updates contracts.md for what it ships (K13). Admin levels and features per slice are in §15.

1. **Keyspace core:** hash + `bucketOf` in `packages/server` (vectors); roles (§2.1: marker, `dir_role`, deferred boot, refusal both ways); bucket RPCs (`dirRegister`, `dirPage`, `dirGet`, `dirImport`, `dirKinds`, negotiation, layout checks, PITR refusal, tables and counters); the root (`adopt`, `dirOccupy` refusing `b ≥ n`, `dirOccupancy`); `dirStub`, `rootStub` and a `dir` counter next to #221's; **acceptance of the `"<n>+catalog"` marker on `global:main`** (K3); `Unavailable` and `DirectoryMismatch` in `EmberErrorCode`; the model checker, model A and the printed state vectors. PLAN §18 gains remote test R18 (§14); RELEASING.md gains the operator-notes step (K17). No caller.
2. **Shadow registration, copy and mirror** (test flag only, not user-reachable): shards register in the bucket **and then** in `global:main` (dual write; the gate requires both), so the legacy table stays complete for every existing reader. Legacy copy (rowid cursor, ≤ 32 RPCs per invocation, quarantine, `malformed`); the mirror (with the `retired` answer); `/shards/migration` and `/shards/quarantine` (read); `ember shards directory status`; model D.
3. **Readers:** merge with the root, the legacy source, refills, retries and full-identity dedup; reader fallbacks (K1); `ctx.shards` (`list("global")` local, `fanOut` limit, `Unavailable` and the S ceiling documented); admin `kinds=all`, capabilities `directory`; the single guard rule; whole-catalog loads as `global:main` ∪ D1 (keyset, sentinel-filtered) ∪ `kinds=all` in both modes; `emberTest` comparator and `failNext` with existing suites unchanged. Operator note: whole-catalog reads change in both modes.
4. **Flip** (behind the test flag), pre-split (K18):
   - **4a, runtime:** `global:main` `start` (reservation, lossy decision, adoption), forward-or-refuse, the gate table of §5 with the retry while idle, persisted `dir_layout`, legacy write dropped in `buckets` mode, the reservation fix in `restorePrepare`, refusals while a restore is pending.
   - **4b, CLI:** §9.1 procedure (preconditions, lease, incarnation compare-and-set, sentinels, upload from the deployed modules with the K16 fallback, `flip_at`), `ember shards directory migrate`, registry DDL (§7.4), instance id and recreation (§7.3), reserved names, `--gradual` refusal, `--allow-directory-skew`, `destroy` ordering. 24 h re-registration and per-shard D1 upserts **kept**.
5. **Losses and restore safety**, pre-split (K18):
   - **5a, losses and the scrub:** loss counter and `dir_losses` with the one allocator, `legacy` loss in `start`, `/shards/losses`, `ack-loss <L>` with the per-version check and the holding period, 503 `directory_lossy` and `lossy=ok`, the `--purge-audit` refusals; models B1 and B2.
   - **5b, restore and targets:** `restorePrepare`'s loss or tail copy (§4.6), `announceTarget`, seeding, resync epoch and paged GC (§8); models C and F. The flip becomes reachable as an experimental opt-in. Must follow slice 3 and R18.
6. **Recovery:** `EMBER_DIR_GEN`, W, `dir_rereg_at` (cleared after use), `retry-after`, resumable `reregister`, the occupancy rebuild on a recorded loss, `/shards/buckets`; the 24 h path removed in `buckets` mode. Opt-in stops being experimental.
7. **Registry and dashboard**, in one release:
   - **7a1:** `dirReport` (`seq`, `unknown` → re-register, the 1 h jitter), `shard_buckets` with incarnation, the counters' D1 path, metrics tagging, `fields=report`, `/shards/stats`.
   - **7a2:** `ember shards ls` and MCP over the union, deploy notes, `--wait`, `order=size&q=`, runtime-picked revoke targets (K19).
   - **7b:** dashboard screens by `/shards/migration` and named features, the dev-dashboard registry, the deploy-time dashboard check (K10). Per-shard D1 upserts stop in `buckets` mode only here (a one-line switch), so `main` is releasable between them.
8. **Defaults:** new environments (first upload carries the layout, K6) and new `ember dev` state start bucketed with N = 32; the migrate recommendation above 1M D1 rows; #221 allowlist update; release notes (the `fanOut` limit change, the audit fan-out ceiling, the admin token for `ember shards ls` and MCP, minimum CLI and dashboard versions, `_dir` in older dashboards' metrics); PLAN §5, D4 (System no longer "catalog") and contracts.md rewritten.
9. **Retirement:** `ember shards directory retire [--delete-legacy] --yes`, `/shards/migration/retire`, writing the marker, the mirror's stop, the readers' drop of the legacy source. Because every bucket-aware release accepts the marker from slice 1, retirement and deletion need no release in between.

Not a #218 slice: #261, the install-wide per-table scrub marker in `@freecorps/ember-audit` (§4.4).

**Compatibility.** Existing data is copied, never rewritten in place, and `registeredAt` is preserved. Clients (web, RN, offline adapters) are unaffected: the catalog never reaches a client and no wire format changes. Existing environments change nothing until they opt in. Older CLIs and dashboards keep working against `global` environments; on bucketed environments they fail closed (§9.4). Apps need no code change; the API-visible changes are the documented `fanOut` limit (§6.1) and `Unavailable` becoming a typed code (§15).

## 14. Platform facts

| Fact | Status | Where it matters | Measured by |
|---|---|---|---|
| `ctx.id.name` is set inside a DO reached through `idFromName` (undefined through `idFromString`, `newUniqueId`, names > 1,024 bytes, and alarms created before 2026-03-15) | **Verified:** developers.cloudflare.com/durable-objects/api/id/. Not yet checked across user compatibility dates, the CLI's pinned Miniflare and `vitest-pool-workers` | C1, §2.1 (persisted marker; deferred boot; `equals` fallback) | R18, slice 1 test |
| A Durable Object runs one version for the whole of a gradual deployment | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/ (Durable Objects section) | §9.5 gradual refusal, §4.1 negotiation | — |
| Subrequest limit: Free 50, Paid 10,000 (configurable up to 10M through `limits`) | **Verified:** developers.cloudflare.com/workers/platform/limits/ | §6.1 budget, default N | — |
| DO RPC / stub calls count as subrequests | **Assumption** (not stated; the page defines a subrequest as "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1"). The design budgets as if they count. | §6.1, default N | R18, before slice 5b |
| DO RPC counts against the 6 simultaneous connections | **Assumption** (DO calls are not in the page's list). If they count, they queue (latency only). | §6.1 concurrency | R18 |
| CPU time of one page (1 + 32 RPCs, k-way merge of ≈ 1,600 rows) on the Free plan's 10 ms | **Unknown** | §6.1, default N (K8) | R18 |
| The account's Workers plan can be read through the API | **Assumption** (an account subscriptions endpoint exists; the field naming the Workers plan is not confirmed) | §2 N > 32 check (K8); unknown → warning only | R18 |
| A version captures its bindings; changing a secret creates a version; `wrangler secret put` deploys it immediately | **Verified:** developers.cloudflare.com/workers/configuration/versions-and-deployments/ and …/configuration/secrets/ | §4.3, §9.1 (a bump or a flip is a new version) | — |
| Whether the secrets API builds the new version on the latest upload or on the deployed version | **Unknown**; the design avoids it (the flip and `reregister` upload from the deployed version) | §4.3, §9.1 | — |
| A version's modules can be fetched through the API, to re-upload them with new secrets (K16) | **Unknown.** Fallback: rebuild locally and refuse unless the bundle hash equals the one the CLI recorded for the deployed version (`deployments.bundle_hash`); a version uploaded by another tool has no record, so the operator runs `ember deploy` first | §4.3, §9.1 | R18 |
| The deployments list returns past deployments with their times and versions, newest first | **Partly relied on** (`index.ts:206` reads `deployments[0]`); the history and its depth are not confirmed | §4.4 holding period (F2); fallback: the registry's deployment log, stated by the command | R18 |
| A rollback (or gradual split) serves the old version's secret values, or none | **Assumption**, consistent with the above but not stated. The design is safe either way: absent → persisted `dir_layout` or §4.2's forward; lower → ignored; `ack-loss` reads each active version's own values (§4.4). | §4.2, §4.3, §4.4, §9.5 | R18 |
| Uploads with `keep_bindings: ["secret_text", "secret_key"]` keep existing secrets, on a Script PUT as well as a version upload | **Code-verified on our side:** every CLI upload carries it (`plan.ts:315`; `versionMetadata` keeps it; Script PUT and version upload both use `buildMetadata`, `index.ts:643,658`). **Relied on in production** (`EMBER_AUTH_SECRET`, `EMBER_E2EE_SEEN` survive settings changes and version uploads); the API reference text was not confirmed (F2) | §4.1 | R18 |
| A plain var with a secret's name deletes the secret | **Verified:** developers.cloudflare.com/workers/configuration/secrets/ | §4.1 (reserved names) | — |
| Secret names are listable; values are not | **Verified** (`GET …/secrets` returns names and types, `index.ts:228`) | §7.3 instance id (K4) | — |
| A script's `created_on` is stable across Script PUTs, version uploads and deployments, and changes only when the script is deleted and created again | **Assumption**; used only for a warning (F5, K4) | §7.3 | R18 |

**R18** (new row in PLAN §18, run on a disposable Worker): an action making 60 and 10,100 DO RPCs on Free and Paid; 64 concurrent DO RPCs timed against 6; the CPU time of one 33-RPC page on Free; reading the account's plan; a secret set, then a rollback and a gradual split to a version without it, reading the secret from both; a Script PUT and a version upload with `keep_bindings`, reading the secrets after each; fetching a version's modules; the deployments history after five deployments and a rollback; `ctx.id.name` in a DO under the oldest and newest supported compatibility dates, the CLI's Miniflare and `vitest-pool-workers`; whether `idFromName` and DO SQLite merge two names differing only in lone surrogates, and what the legacy table stores for them; `created_on` before and after a Script PUT, a version upload with deployment, a secret change and a delete-and-recreate.

## 15. Public surface

Everything below is new or changed for apps, operators, tools or other packages, with the finding that requires it. #218 says "DX contract: None"; this table goes to the project owner for approval before slice 1. Rows marked *behavior* add no name but change what an existing name does.

**Operator commands: one family, `ember shards directory`** (K13).

| # | Surface | What | Slice | Required by |
|---|---|---|---|---|
| 1 | `ember shards directory status [--env e] [--quarantine] [--json]` | Read-only: layout, N, incarnation, instance check, `legacy` and copy progress, each loss with its recovery progress and whether `ack-loss` would accept it (per active version), per-bucket size and re-registration progress, quarantine count; `--quarantine` lists entries and past drops | 2 (grows with each slice) | K13; P1 (quarantine list); Q2, E14 (progress); F2 (per-version state) |
| 2 | `ember shards directory migrate [--env e] [--allow-directory-skew] --yes` | Flips an existing environment (§9.1) | 4b | P5, C11, K14 |
| 3 | `ember shards directory reregister [--env e] [--bucket b]… --yes` | Generation bump, resumable by re-running (§4.3) | 6 | M2 (round 1), E13/N13, F2 |
| 4 | `ember shards directory ack-loss <L> [--env e] [--force]` | Acknowledges loss L when recovered on every active version (§4.4) | 5a | Q1, Q2, F2, F10 |
| 5 | `ember shards directory prune (--quarantined <name…\|all> \| --previous-instance) [--env e] --yes` | The only deletion of catalog entries besides `destroy`; recorded (§7.3, §9.2) | 2 (`--quarantined`), 4b (`--previous-instance`) | P1, K4, F5 |
| 6 | `ember shards directory retire [--env e] [--delete-legacy] --yes` | Retirement, then (same run or later) deletion of legacy rows; prints rollback consequences (§9.2) | 9 | K3, F15 |

Removed from revision 3: `ember shards migrate`, `ember shards reregister`, `ember shards ack-loss`, `ember shards quarantine ls|drop` (moved under `directory`), `ember shards restoring [clear]` (deleted, §4.6), `ember dev --reset` (never added: the message names the state directory).

**Changed commands.**

| # | Surface | Change | Slice | Required by |
|---|---|---|---|---|
| 7 | `ember deploy` | New flag `--allow-directory-skew` (replaces revision 3's `--force-dashboard-skew` and `--allow-directory-rollback`): accepts a linked dashboard without bucket support, or a bundle without bucket support before retirement; takes the lease. *Behavior:* may flip (a new environment from slice 8; an opted-in one via `ember.json`), asking in a terminal and requiring an explicit `--env` when non-interactive; refuses `--gradual` on a directory protocol or support difference; refuses N > 32 on a confirmed Free plan; prints the migrate recommendation above 1M D1 rows; reports a secret drift; `--wait` adds per-kind progress | 4b, 7b, 8 | P5, K10, K13, F15, K14, N2/E4, K8 |
| 8 | `ember e2ee migrate --purge-audit` | New flag `--accept-directory-loss`. *Behavior:* the archive scrub is refused after any recorded loss, with a non-empty quarantine, or with an `unchecked` row | 5a | E1/N1, Q6, F1, F14 |
| 9 | `ember shards ls`, MCP `shards` tool | *Behavior:* need the admin token on a bucketed environment (else a labeled D1 snapshot); `--json` gains `approx` and `source` | 7a2 | C16, D12, K17 |
| 10 | `restore --all`, `migrations --all`, `e2ee migrate --all`, `export --all`, `deploy --preflight` | *Behavior:* read `global:main` ∪ D1 ∪ directory in both layouts | 3 | C4, D2/N11, S1 |
| 11 | `ember destroy` | *Behavior:* deletes the environment's registry rows after the Worker's deletion succeeded | 4b | E15/N10, K17 |
| 12 | `ember env set`, `ember.json` `vars` | *Behavior:* refuse `EMBER_DIR*` and `EMBER_INSTANCE_ID` | 4b | C1 (round 1) |
| 13 | `ember dev` | *Behavior:* honors the environment's `directory`; new state bucketed from slice 8; a mismatch is refused with the fix named | 4b, 8 | D18, P-minor |

**Configuration, secrets, registry.**

| # | Surface | What | Slice | Required by |
|---|---|---|---|---|
| 14 | `ember.json` per-environment `directory: { layout: "global" \| "buckets", buckets: 16..4096 }` | Opt-in and N (power of two, default 32), honored only before the flip; afterwards a different value raises `DirectoryLayoutError` | 4b | P5, S3, K14 |
| 15 | Secrets `EMBER_DIR_LAYOUT`, `EMBER_DIR_GEN`, `EMBER_INSTANCE_ID` (CLI-managed, reserved); `ember dev` binding `EMBER_DIR_LAYOUT = buckets:<n>:dev` | §4.1, §7.3; set by hand only on embedded runtimes (§9.6) | 4b, 6 | C1, M2, K4 |
| 16 | Registry (D1) schema | `environments` columns and `deployments.bundle_hash` (§7.4), tables `dir_losses`, `shard_buckets`; sentinel rows in `shards`. Read by the dashboard | 4b, 5a, 7a1 | K9, K16, P2, K12 |

**Errors.**

| # | Surface | What | Slice | Required by |
|---|---|---|---|---|
| 17 | `EmberErrorCode` gains `Unavailable` | Already returned as an untyped string by the gate (`shard.ts:1730,5160`); now typed. Also thrown by `ctx.shards.list/fanOut` when a page fails, and by a first commit while the bucket is down | 1 | C10, E17, F1, K13 |
| 18 | `EmberErrorCode` gains `DirectoryMismatch` | Layout, N, incarnation, or a common protocol below `P_FLOOR` (one code with a reason; revision 3 had two) | 1 | N2, N3, K13 |
| 19 | CLI error class `DirectoryLayoutError` | `ember.json` `directory` contradicts the environment's sticky record | 4b | S3, C3 |
| 20 | Admin HTTP errors: 503 `directory_unavailable`, 503 `directory_lossy` (unless `lossy=ok`), 409 `directory_busy`; 400 `bad_shard` for `_dir:*` names and sentinels | §4.4, §4.6, §6.1 | 3, 4a, 5a | E17, C14, F6 |

**Admin API** (one `ADMIN_API_LEVEL` bump per slice that adds features; each addition a named `ADMIN_FEATURES` entry; K11).

| # | Level (slice) | Features and endpoints | Required by |
|---|---|---|---|
| 21 | 20 (2) | `shards-migration`: `GET /api/_ember/shards/migration`; `shards-quarantine`: `GET`/`POST /api/_ember/shards/quarantine` | P1, D8, K10 |
| 22 | 21 (3) | `shards-kinds-all`: `GET /shards?kinds=all`; `capabilities-directory`: capabilities `directory: { layout, n, protocol, gen, instance }` (advisory, no RPC) | C4, P8, F2, K4 |
| 23 | 22 (4a) | `shards-migration-start`: `POST /shards/migration { start, n, incarnation }` (refuses without `SYSTEM` on an embedded runtime, K15) | Q3, K15 |
| 24 | 23 (5a) | `shards-losses`: `POST /shards/losses { record \| ack }` (one endpoint; revision 3 had `/lossy` and `/ack-loss`), `lossy=ok` on `GET /shards` | Q1, C14, K13 |
| 25 | 24 (6) | `shards-buckets`: `GET /shards/buckets` | D22, E14 |
| 26 | 25 (7a1) | `shards-report`: `fields=report`; `shards-stats`: `GET /shards/stats` | C9, rev. 1 |
| 27 | 26 (7a2) | `shards-size`: `order=size&q=` (bounded, `partial`); `auth-revoke-derived`: `POST /auth/revoke` adds runtime-derived targets and returns `derived` | C9, D13, K19 |
| 28 | 27 (9) | `shards-retire`: `POST /shards/migration/retire { deleteLegacy? }` | K3 |

**Testing API and limits.**

| # | Surface | What | Slice | Required by |
|---|---|---|---|---|
| 29 | `emberTest`: `t.directory.failNext(n)` | Next n catalog reads throw `Unavailable`. *Behavior:* pinned code-point comparator, real `registeredAt` | 3 | C19, D18 |
| 30 | `fanOut` ceiling | If DO RPCs count (R18): Paid ≈ 9,660 shards at N = 32 (≈ 9,990 today), Free ≈ 17 over a full kind (≈ 49 today); per N in §6.1 | 3, 8 | P6, F16 |
| 31 | `ctx.shards.list` page cost | 1 + k + R subrequests (+ 1 until retirement), was 1 | 3 | K8 |
| 32 | `@freecorps/ember-audit` daily archive fan-out | Same ceiling as row 30 (documented, no code change) | 8 | K8 |
| 33 | Directory limits | N ∈ 16..4096; ≈ 1.5B shards at N = 32 (≈ 12.4B at N = 256) | 4b | S3 |

**Other packages and process.**

| # | Surface | What | Slice | Required by |
|---|---|---|---|---|
| 34 | Metrics | Directory DO executions tagged `shardKind = "_dir"` (older dashboards show it as a kind; release-noted) | 7a1 | P-minor, K20 |
| 35 | `listDirectory`, `DIRECTORY_TABLE` (runtime exports) | Deprecated in the slice that makes them stale (3 and 9), removed in a later major | 3, 9 | K13 |
| 36 | RELEASING.md | Each slice PR carries "Operator notes"; the release PR aggregates them under "Breaking / operator notes" | 1 | K17 |

Removed from revision 3 and not part of the surface: `ember shards restoring [clear]`, `--force-dashboard-skew`, `--allow-directory-rollback`, `POST /shards/lossy`, `POST /shards/ack-loss`, `DirectoryLayoutMismatch`, `DirectoryProtocolTooOld`, the registry column `dir_restoring`, the audit archive hook and its minimum `@freecorps/ember-audit` version.

**Operator notes the release notes must carry** (K17): whole-catalog reads in both layouts from slice 3; `ember destroy` deleting registry rows; the scrub refused after any loss (and with quarantine or `unchecked` rows); older CLIs exiting 1 on `--all` commands of a bucketed environment; rollback outcomes before and after retirement (read-only `global:main`, and never following the `--discard-newer` advice); the `fanOut` and audit fan-out ceilings; `ember dev`'s new default; the admin token for `ember shards ls` and the MCP `shards` tool; `_dir` in older dashboards' metrics; minimum CLI and dashboard versions. No minimum `@freecorps/ember-audit` version is needed (§5).

## 16. Open questions and objections

- **Q1** Keyed hash (SipHash with a per-environment secret recorded like N) against adversarial shard names? It costs one more value that must never change. This note says no.
- **Q2** Is N = 32 the right default (P6, §2)? It removes plan detection for the default and fits Free; the costs are a longer W and a 1.5B ceiling. The decision's fallback: keep 256 and require an explicit `directory.buckets` on a new environment whenever R18 shows DO RPCs count, refusing its flip without it.
- **Q3** #249: bounded reactive projection in `global:main` versus the bucketed `proj` namespace for its operator console. This is #249's decision (§3).
- **Q4** Should target seeding (§8) be skipped when #220 lands in the same release as the default flip?

> **Open objection (K15, `SYSTEM` for embedded opt-in).** K15 requires `migration start` to refuse without `SYSTEM`, and §9.6 applies it. The reason was revision 3's restore protection: without `SYSTEM` (and a registry) a restore of `global:main` could lose directory facts. Revision 4 moves every fact into the never-restored root (C12, §4.6), so a restore of `global:main` needs neither the System journal nor a registry flag, and nothing in the directory uses `SYSTEM`. The refusal now only adds a binding embedded operators must provide for no protection. Recommendation: drop it; until the owner decides, the note keeps it.

> **Open objection (F18 scope, facts in the root).** F18 moves occupancy into a never-restored DO and keeps loss facts in `global:main`/the registry for admin paths. Revision 4 moves the loss mirror, `flip_at`, the layout authority and the readers' `legacy` into the root as well (C12), because leaving them in `global:main` would keep the whole revision-3 restore protocol (journal carry, `dir_restoring`, boot checks, F6's refusals for loss endpoints, F9) for no remaining benefit. Every F18 consequence still holds (the new-environment test makes 0 RPCs to `global:main` literally; the rebuild protocol is deleted; `ctx.shards` reads no loss facts). This is a scope extension, not a disagreement; it is listed so the manager can veto it.

No other objection: every round-4 decision is applied as written or as the variant stated in Appendix A.

## Appendix A: review resolutions

Section numbers in the round 1–3 tables refer to the revision that resolved them; later revisions moved some sections and replaced some mechanisms (round 3 lists what it superseded, S1–S8; round 4, S9–S15).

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

### Round 4

Revision 4. Manager decisions on two reviews of revision 3 (b2cf93c7): correctness F1–F18, compatibility K1–K20. Earlier decisions stand unless a row below or a simplification (S9–S15) supersedes them. Section numbers refer to revision 4.

**Simplifications.** Each removes a mechanism rather than patching it; every invariant (I1–I9, plus the new I10) and every earlier fix is kept.

| # | Simplification | What it removes | Why nothing is lost |
|---|---|---|---|
| S9 | The never-restored **directory root** `_dir:root` holds occupancy (F18) **and** every directory fact that used to roll back with `global:main`: layout authority, the loss mirror (or the allocator without a registry), `flip_at`, the readers' `legacy` (C12, §4.1) | The occupancy rebuild after a `global:main` restore, its `rebuilding` flag and the bucket's `pending` marker; the System-journal fact carry; the registry flag `dir_restoring` and `ember shards restoring [clear]`; the background boot checks and their "all buckets, lossy unknown" fallback (F9); F6's refusals of loss endpoints during a restore | The root is never restored (C6), so nothing it holds can roll back. What a `global:main` restore still rolls back (legacy table and cursor, broadcast targets, its cached layout) is re-derived or floored locally (§4.6). Occupancy is rebuilt only after a recorded loss, insert-only (§4.5). |
| S10 | In `buckets` mode **every** shard's first commit is gated on registration (F1) | The install-wide R2 gate, the runtime ↔ audit hook, the minimum `@freecorps/ember-audit` version and its build check (K5) | An unregistered shard cannot commit, so it has no audit row; the "current registration after a bump" half only delayed a missing shard's archive, and the scrub is refused after any loss anyway (§5). Stated residual (pre-flip shard whose two reports both failed) is the same as today and closed by #261. |
| S11 | Retirement and deletion happen only through `retire --yes`; every bucket-aware release accepts the `"<n>+catalog"` marker from slice 1 (K3) | The automatic retirement 30 days after `copied`, the "one release between retirement and deletion" rule, and the rollback-window bookkeeping | The operator chooses the moment; the version check and the lease make it safe (§9.2). |
| S12 | Only three operations write the directory secrets, all under one registry **directory operation lease** (F2, F15) | Re-sending `EMBER_DIR_*` on every deploy, the per-strategy re-send rules, the separate retirement CAS | `keep_bindings` keeps secrets on every CLI upload (code-verified, §14); the lease serializes flip, `reregister`, `retire` and skew deploys (I10). |
| S13 | One loss allocator per environment; restore-during-copy is a `legacy` loss (F8) | Runtime allocation in DO storage when the registry is bound, `(allocator, number)` keys, the separate `restore` loss kind | Integer order across all losses is kept, so `since > acked` and the max/union merge stay valid (§4.4). |
| S14 | O(1) `resync_epoch` for broadcast targets (F4) | Correctness of the paged known-target marking (paging is now only GC) | The epoch is compared, not `seq`, so reused sequence numbers cannot skip rows (§8). |
| S15 | One command family `ember shards directory`, one skew flag, one loss endpoint, one mismatch error code (K13) | `ember shards migrate|reregister|ack-loss|quarantine`, `--force-dashboard-skew`, `--allow-directory-rollback`, `/shards/lossy` + `/shards/ack-loss`, `DirectoryLayoutMismatch` + `DirectoryProtocolTooOld`, `ember dev --reset` | Each merged surface keeps every case (§15). |

**Correctness review.**

| Finding | Resolution | Section |
|---|---|---|
| F1 non-gated shard writes audit plaintext; quarantine missing from the purge refusals | Decision (a): in `buckets` mode every named shard except `global:main` gates its first commit on registration; failed registrations retried hourly from the alarm while idle (`dir_reg_due`); availability and latency trade stated (Goal, §5, D16 context in I4); I8 refuses on quarantine (and `unchecked`, F14); model B2 has failing registrations and idle shards; R2 gate removed as redundant (S10) | Goal, §5, §4.4, §11 I1/I8, §12.1 B2 |
| F2 acks rely on a one-time deployed record | Capabilities report parsed `gen` and layout; `ack-loss` checks each active version pinned, and counts from the holding-period start `t0` reconstructed from the deployments history (fallback: registry log); ordinary deploys never re-send secrets; only flip, first upload and `reregister` write them, under the lease. **VERIFY result:** every CLI upload, including the Script PUT of create, exports change and settings change, carries `keep_bindings: ["secret_text", "secret_key"]` (`plan.ts:315`, `buildMetadata` shared by both paths), so no extra re-send path is needed; the API reference text is still in R18. Model B1 keeps the deployment's secret state separate from the registry | §4.1, §4.4, §14, §12.1 B1 |
| F3 synchronized re-registration of `.e2ee()` shards | `catalog_registered` opens the gate while `dir_legacy ≠ retired`; background re-registration spread over 24 h by `dir_rereg_at`; gate table states the layout scope of every rule | §5, §9.3 |
| F4 paged resync drops writes | `resync_epoch` / `synced_epoch`; paging is GC; a second set change restarts the walk; sub-model F | §8, §12.1 F |
| F5 reset keyed on unverified `created_on` | Candidate by `EMBER_INSTANCE_ID`; corroborated with the root and `global:main`: same incarnation → refuse and report; other incarnation or data → warn and require `--yes` through `prune --previous-instance --yes` (deploy has no `--yes`, K14); empty → confirmed. No D1 deletion (filter by `instance_at`); `created_on` warning-only | §7.3 |
| F6 facts lost between prepare and restart; concurrent prepares | Reservation before the first `await` (all shards). Variant: losses and acks live in the root, so a `global:main` restore cannot lose them and their endpoints need no refusal; `start`, `retire` and legacy deletion are refused while a restore is reserved or pending (409 `directory_busy`), and the reverse | §4.6 |
| F7 legacy-only rows lost to a restore without a loss | "Starts lossy" decided inside `global:main`'s `start` under the reservation. Variant of the `restoreFinish` rule: `restorePrepare` records a `legacy` loss while `copying` and copies the tail first while `≥ copied`, so the loss exists before the restore is scheduled (a `restoreFinish` record could be lost to a crash between restart and record) | §4.6, §9.1 |
| F8 loss number collisions | Chose "refuse runtime allocation when `EMBER_REGISTRY` is bound": `global:main` allocates through the binding with the same CAS; without a registry the root allocates. Why: it keeps one integer order (S13) | §4.4 |
| F9 cold `global:main` fails guard/scrub at random | The boot checks no longer exist (S9); `/migration` is `unknown` only when the root is unreachable; the CLI retries `unknown` three times (0.5, 2, 5 s) | §4.6 |
| F10 windows don't bound re-registration; clock | D1 `unixepoch()` for every recorded time; criterion restated: every shard active in `[t0, t0 + W]` re-registered by `t0 + 2W`; per-bucket progress counters in `status` | §4.3, §4.4 |
| F11 schema-report wave | `dir_report_due = migrated_at + hash(name) mod 1 h`, persisted | §2, §7.1 |
| F12 model check | ≥ 2 messages in flight for `global:main`, buckets and the root; retries are progress, failures faults, with an acyclic-progress-subgraph pass; failed registrations and idle shards (B2); deployment secret state (B1); sub-model F; per-job state vectors with hard bounds ≤ 2·10⁷ and their derivation; seeded F1/F2/F4/F6/F8 bugs must be found | §12.1 |
| F13 counter rule contradiction | `shards` insert-only (W); per-gen and per-origin counts on every transition | §2, §4.3 |
| F14 canonical key may not route | `malformed` flag; such rows `unchecked` (guard incomplete, scrub refused) unless R18 shows `idFromName` canonicalizes | §2, §6.3, §4.4, §14 |
| F15 retirement gaps | Tail copy at every new-code boot from `copying` to `deleted`; `legacyMirror` acks-and-drops and answers `retired`, buckets stop for good; `retire` under the lease against skew deploys | §9.2, §4.1 |
| F16/F17 numbers | R at k = 32, L = 1000 → 0.04; `fanOut` ceilings N = 1024 → ≈ 4,850 and N = 4096 → ≈ 1,780; Free ≈ 17 per full kind; spread quantiles recomputed (210..426 and 7..84 at 2.5·10⁻¹⁰ per side, total ≈ 1.2·10⁻⁶); mirror bound ≤ 1 RPC per bucket per minute and per 1,000 rows (I5 fixed); worst coincidence 535/s per bucket | §2, §6.1, §9.2, §11 I5, §12 |
| F18 0 RPCs to `global:main` | Occupancy in `_dir:root` (named `_dir:root` rather than `_dir:occ` because it holds more than occupancy, S9). (1) The new-environment 10k-boot test makes 0 RPCs to `global:main` literally, `dirOccupy` = one per occupied pair. (2) **The occupancy-rebuild-after-restore protocol is deleted**, not shrunk: occupancy is rebuilt only after a recorded loss. (3) `ctx.shards` reads only occupancy; loss facts are read on admin/guard paths, from the root. Legacy mirror kept, bounded and tested separately. §4.2 states the direct path and the bucket's ack as confirmation (K7). Open objection (scope extension: facts moved too) in §16 | §4.1, §4.2, §4.5, §4.6, §12, §16 |

**Compatibility review.**

| Finding | Resolution | Section |
|---|---|---|
| K1 readers against a `global:main` without new methods | Readers that do not know `buckets` use `shardDirectory`; bucket-aware readers fall back to it before retirement and fail loudly after; `global:main` refuses `shardDirectory` after retirement in `buckets` mode | §4.2, §6.1 |
| K2 gate change on upgrade without opt-in | Gate table by layout knowledge: `global` = today's rule | §5 |
| K3 retirement side effects | Explicit `retire [--delete-legacy] --yes` only; marker accepted from slice 1; `--discard-newer` advice release-noted as not to be followed (S11) | §9.2, §15 |
| K4 automatic deletion on `created_on` | `EMBER_INSTANCE_ID`, corroboration, `prune --previous-instance --yes`, sentinels never auto-deleted, `created_on` warning-only (with F5) | §7.3 |
| K5 audit/runtime skew disables the R2 gate | Answered per its note: the R2 gate is no longer needed with F1(a) and is removed (S10), so there is no skew to check and no minimum audit version | §5 |
| K6 bucketed default not durable | First Script PUT carries `EMBER_DIR_LAYOUT` and `EMBER_INSTANCE_ID` after the incarnation CAS and sentinels; root and `global:main` adopt at boot; fallback `dir_pending_default` | §9.1 |
| K7 direct path | Same as F18's clarification | §4.2 |
| K8 plan limits | List paging and audit fan-out named in contracts and release notes; ≤ 32 copy RPCs per alarm invocation; N > 32 refused on a confirmed Free plan, warned when unknown; Free CPU of a page in R18 | §2, §6.1, §9.2, §14, §15 |
| K9 registry migration | Idempotent `ADD COLUMN` (CLI + runtime self-heal), new tables in `REGISTRY_DDL`, dev registry too | §7.4 |
| K10 dashboard skew only at flip | Checked on every deploy that brings the runtime that stops D1 upserts; dashboard prefers `/migration`; dev-dashboard sync writes `dir_layout`; one flag `--allow-directory-skew` | §7.2, §9.4, §15 |
| K11 one level for five slices | One level per slice that adds features, levels 20–27 | §6.2, §15 |
| K12 kind added by an older CLI | The root writes the sentinel through `EMBER_REGISTRY` on first occupancy, in the background | §4.5, §7.3 |
| K13 public surface | Codes in `EmberErrorCode`; deprecations per slice; contracts.md per slice; one command family, merged flags (S15); §15 table | §13, §15 |
| K14 `directory` scope | Per environment; a non-interactive flip requires `--env` (no new deploy `--yes`) | §9.1 |
| K15 embedded runtimes | Finish path with preconditions; `start` refuses without `SYSTEM`. **Open objection** in §16: after S9 `SYSTEM` protects nothing | §9.6, §16 |
| K16 upload from the deployed version | "Fetch a version's modules" in §14 and R18; fallback: rebuild and refuse unless `deployments.bundle_hash` matches | §4.3, §9.1, §14 |
| K17 release notes | Operator notes per slice PR, aggregated in the release PR; RELEASING.md step in slice 1; everything K17 lists is in §15's list, except the minimum audit version, which no longer exists (K5) | §13, §15 |
| K18 slice sizes | 4 → 4a/4b, 5 → 5a/5b, 7a → 7a1/7a2 | §13 |
| K19 revoke targets source | Auth DO `member` table (as `orgsOf` reads it); without it nothing is derived and the response says `derived: 0` | §7.2 |
| K20 `_dir` in older dashboards | Release-noted | §7.1, §15 |
