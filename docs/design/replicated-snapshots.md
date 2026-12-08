# Replicated tables as pulled snapshots (#220)

> **Status:** design, not implemented (revision 1). Part of epic #250 (Hyperscale 0: no singleton on the hot path). Until the slices in §13 land, contracts.md "Replicated tables" describes the code; each slice updates it for what it ships. Code is cited at `origin/main` 3f71e7aa. The protocol core is model-checked by [`docs/spikes/replicated-snapshots/model.ts`](../spikes/replicated-snapshots/model.ts) (§12); slice 1 moves it into `packages/runtime/test/replicated-model/` with a CI row. Owner questions: §17.

**Goal.** A write to a `.replicated()` table costs `global:main` the same work whether 10 or 100M shards receive the table, a deploy that changes the replicated set costs it O(replicated rows), and an active target sees a write within a stated bound (35 s at the defaults). Targets that serve no request cost nothing. `.replicated({ to })`, local reads and `ctx.db.replicaStatus` are unchanged for app code.

**How, in one paragraph.** `global:main` keeps today's log (`_ember_bcast_log`) and publishes it, debounced, to a private R2 bucket as immutable snapshot and delta objects named by a version `(lineage, seq)`, plus one small `head` object that names the current ones. A target reads the head through the Cache API (at most once per `staleness`, when a request arrives) and, when behind, fetches the deltas it lacks, or a snapshot after a gap, and applies them through the existing applier. The lineage is the part the issue's `rv` lacks: a restored `global:main` reuses seq numbers for different rows, and R2, which a restore does not roll back, is how it finds out (§5.1). Below a target threshold (default 1,000 targets) `global:main` also pushes deltas, as a latency fast path that correctness never relies on.

## 0. Decisions

| # | Decision |
|---|---|
| D-r1 | **Publish, don't push, past a threshold.** With the R2 binding `EMBER_REPLICAS` present, `global:main` publishes every change of a `.replicated()` table to R2 (§4) and targets pull it (§6). With at least `pushTargets` (default **1,000**) receiving shards, `global:main` keeps **no per-target row** and makes **no RPC to targets** (§7). Without the binding, today's push runs unchanged (`replicated.ts`), with today's limits. |
| D-r2 | **The version is `(lineage, seq)`.** `seq` is the existing log seq (`_ember_bcast_log`, `replicated.ts:51`, `currentSeq` `:84-87`). The lineage `tl = (gen, nonce)` names one history of that log: `gen` orders lineages, `nonce` is random. A new lineage starts whenever `global:main` cannot prove that what already left it is a prefix of its own log (§5.1). Targets compare whole versions, never `seq` alone: after a restore the same `seq` names different rows (seeded bugs 1 and 6, §12). |
| D-r3 | **R2 is the witness a restore cannot roll back.** Before every write that names a new seq outside `global:main` (a head PUT), `global:main` commits `intent = seq`. At boot, before it publishes, pushes, collects its log or answers an announcement, it reads the head **uncached** and starts a new lineage when the head is absent, names another lineage, or names a seq above `intent` (§5.1). This replaces the restore signal (`restoreFinish` → `resyncAllTargets`, `shard.ts:5920-5924`) as the safety mechanism; the signal stays as an accelerator. No root RPC is needed (compare catalog C12/V13, which floors push epochs in the root). |
| D-r4 | **Objects.** One bucket `ember-<project>-<env>-replicas` (binding `EMBER_REPLICAS`, never public, never presigned), prefix `rep/v1/`. Immutable NDJSON, gzip, chunked: `snap/<g>/<tl>/<seq>/<i>.ndjson.gz` and `delta/<g>/<tl>/<from>-<to>.ndjson.gz`, plus one mutable `head.json` naming, per set group `g`, the latest snapshot, the deltas after it, their sizes and SHA-256s (§4). |
| D-r5 | **Set groups.** Kinds that receive exactly the same tables share one group `g` = hash of those tables' manifests (`replicatedVersion` restricted to them, `replica.ts:174-177`). A group's objects hold only its tables, so a table `.replicated({ to: ["org"] })` never reaches a `user` shard through a shared object (§10). |
| D-r6 | **Push below the threshold is deltas only, never past the head.** While R2 is bound, the drain sends deltas `(last, head.seq]` and nothing beyond what the head names (I-r2); bootstraps, gaps, parked targets and resyncs are **pulls**, so push snapshots (`replicated.ts:346-363`) are not sent and two snapshot senders never interleave in one target (§7.3). |
| D-r7 | **When a target checks.** At boot (first request after the object starts) and then at most once per `staleness` (default **30 s**), always triggered by a request: HTTP, RPC, a WebSocket message, or an app alarm. That request waits up to `waitMs` (default **250 ms**) for the check and the catch-up; past it, it runs on the copy it has and the pull finishes in the background. No timer, no alarm: a shard that serves nothing costs nothing (§6.1). |
| D-r8 | **The head is cached per colo and per isolate.** Cache API (`caches.default`) entry with `max-age` = `headTtl` (default **3 s**), behind an isolate memo with single-flight, so concurrent checks in one isolate share one read. Immutable objects are cached the same way with a long TTL. The cache is an optimisation, never needed for correctness (I-r4); where it does not exist (`*.workers.dev`, or a Durable Object without one, R-r1) reads cost one R2 GET per isolate per `headTtl` (§9). |
| D-r9 | **The snapshot switch is atomic up to `atomicBytes`** (32 MiB decoded): the target fetches every chunk first and applies them in one synchronous run of applier pages, so no request observes a partial copy. Larger snapshots apply page by page under today's `syncing` state; meanwhile pushed deltas are refused by today's rule (`replica.ts:430`) and the applier refuses a non-first page of a different snapshot id (a new rule, §6.4). |
| D-r10 | **Catch-up is one transaction, coalesced.** A target that fetched several deltas applies them in one applier call, keeping only the last op per `(table, _id)`: a row changed 50 times while the shard was idle is written once (§6.3). |
| D-r11 | **The publisher is debounced and incremental.** A commit that logs a replicated change arms `global:main`'s alarm at `now + 1 s` (unless armed earlier). A publish turn writes one delta per touched group plus the head: **≤ (groups touched + 1) class A operations, independent of targets**. A snapshot is written when a group is new or its set changed, when an object the head names is missing, or by compaction (§4.3). Large tables are snapshotted across alarm turns as a fuzzy snapshot closed by a delta (§4.4). |
| D-r12 | **Crossing the threshold** never loses or duplicates a row, because correctness never depends on push: the pull floor converges every target and the per-source mark makes every apply exactly-once. Up: at `pushTargets` rows `global:main` stops the drain, publishes `mode: "pull"` and deletes its rows in pages. Down: only when `pushTargets` is raised by a deploy and the catalog counts fewer than half of it; `global:main` publishes `mode: "push"` with a new push epoch and targets announce their marks (§7.2). |
| D-r13 | **A changed replicated set** publishes one snapshot per changed group (O(rows), no transaction over target rows). A target applies only objects of the group its own manifest computes, so during a gradual deploy each side waits for a publisher on its own version (§8.1). |
| D-r14 | **A target restored behind is merely behind.** Its rows match its `(lineage, seq)`, so it pulls deltas or a snapshot like any lagging target; nothing is announced (§8.3). |
| D-r15 | **Rollout.** Opt-in until slice 4: slices 1–3 activate only with the binding **and** the internal var `EMBER_REPLICATED_PULL=1`; slice 4 makes the binding alone enough and `ember deploy` provisions the bucket for every app with `.replicated()` tables. No manual step for existing deployments (§11). |
| D-r16 | **Singleton guard (D16).** The pull path makes no RPC to `global:main`, `System` or `Auth`. In pull mode the replica-target announcement (catalog §8, allowlist entry `replicationTargetAnnouncement`) is not sent at all; in push mode it stays, bounded by `pushTargets` (§14). |
| D-r17 | **The model** lands with this note in `docs/spikes/replicated-snapshots/` (docs-only PR); slice 1 moves it to `packages/runtime/test/replicated-model/` with its CI row and keeps every seeded bug (§12). |

## 1. Today

Numbers below are at 3f71e7aa.

- **Source.** A commit in `global:main` that changes a `.replicated()` table appends one log row per change in the same transaction (`logReplicated`, `replicated.ts:73-81`, called at `shard.ts:3533`). The alarm drains it (`shard.ts:4470`, `drainReplicated` `:2534-2556`, `drainBroadcast` `replicated.ts:302-436`): 50 targets per turn (`:285`, `:321`), 8 in flight (`:287`, `:425`), up to 100 rows per call (`:281`), one `_ember:replicaApply` RPC per batch per target (`shard.ts:2542`).
- **Targets.** `_ember_bcast_targets` holds one row per receiving shard (`replicated.ts:52-55`); `nextBroadcastAt` (`:196-199`) and the GC's `MIN(scan_seq)` (`:431`) scan it every turn. Catalog §8 prices it at ≈ 150 B per target, ≈ 46M receiving shards at `global:main`'s 7 GB alert.
- **Deploys and restores.** A deploy that changes `replicatedVersion` marks every catalog row for a snapshot in one transaction at boot (`syncBroadcastTargets`, `replicated.ts:143-170`, from `catalogBoot` `shard.ts:1782-1806`); so does a restore of `global:main` (`resyncAllTargets`, `replicated.ts:173-184`, from `shard.ts:5923`). Snapshots go out in 200-row pages per target (`replicated.ts:356-359`).
- **Target side.** Reads are local and synchronous. The applier (`replica.ts:293-450`) keeps one `(source, seq, at, snapshot)` row per source in `_ember_replicas`, skips rows at or below the mark, answers `resync` on a gap (`:430`) and finishes a resync by deleting rows no page carried. `ctx.db.replicaStatus` reads that row (`readReplicaStatus`, `replica.ts:213-217`; engine `engine.ts:1145`).
- **Estimate, not measured:** at ≈ 8 × 200 deliveries/s one write reaches 100M shards in ≈ 17 h, a resync takes days, and the 100M-row `UPDATE` of a deploy cannot finish in one transaction. A target's freshness has no bound under load.

## 2. Goals and non-goals

- **Goals:** the issue's acceptance criteria (restated in §15 with how each is met); no singleton RPC on the pull path; existing deployments migrate by deploying; the two existing test files pass unchanged.
- **Non-goals:** the L3 Auth replicas (point-to-point, one org shard per change: push is right there, §10.3); projections (#249, §10.4); live updates for subscribers of a shard that serves no request (owner question Q1); consistency across targets (still eventual, ordered per target).

## 3. Model of the protocol, in words

- **Source state** (`global:main`, durable unless noted): the table, the log, and `_ember_bcast_meta` rows `pub_tl` (lineage), `pub_intent`, `pub_mode`, `pub_pe` (push epoch); an object ledger `_ember_rep_objects(key, g, kind, tl, from_seq, to_seq, bytes, sha256, created_at, unref_at)`; volatile `booted` (lineage checked since this instance started).
- **R2 state:** `head.json` and immutable objects. Nothing in R2 is ever rewritten under the same key with other bytes (I-r1).
- **Target state:** the replica tables, `_ember_replicas('global:main')` (today's mark `seq`), and a new row in the same table, `source = 'global:main#pull'`, whose `snapshot` column holds `{tl, g, checkedAt}` as JSON (no DDL change to a system table every shard has; `readReplicaStatus` reads only the `'global:main'` row, so `replicaStatus` is unaffected).
- **Version order:** `(tl, seq)`; two versions are comparable only within one lineage. Targets never decide that a different lineage is "older" from a cached head (§6.2).

## 4. Publishing

### 4.1 The head

```json
{ "v": 1, "tl": [7, "9f2c…"], "seq": 18422, "mode": "pull", "pe": 3, "at": 1765200000000,
  "groups": {
    "<g>": { "set": "<replicatedVersion of the group's tables>", "kinds": ["org", "team"],
             "base": 18000, "snap": { "seq": 18000, "rows": 1204, "chunks": [{ "key": "…/0.ndjson.gz", "bytes": 81233, "sha256": "…" }] },
             "deltas": [{ "from": 18000, "to": 18311, "key": "…", "bytes": 2210, "sha256": "…" }, …],
             "retainFrom": 17400, "older": [ …deltas from retainFrom to base… ] } } }
```

- One head for the environment, ≤ 64 deltas per group (compaction, §4.3), typically a few KiB. `kinds` lets a target find its group without hashing other groups' manifests; the target still checks `g` against its own manifest (§6.2).
- **Written with a compare-and-swap:** `put(head, { onlyIf: { etagMatches } })` on the etag `global:main` last read or wrote. A failed CAS means another writer exists (a stale instance during a platform failover, a restored copy): `global:main` drops `booted` and re-runs the boot check (§5.1).
- `at` is the publish time; `seq` is the newest seq any group covers. A group untouched by a publish keeps its entry; the head's `seq` still moves, which is how a target learns it is current.

### 4.2 Objects

- **Rows** are NDJSON lines `{"t":"<table>","id":"<_id>","op":"upsert","doc":{…}}` (`doc` as `replicatedSnapshot` gives it, `replica.ts:180-196`, with `_id` and `_creationTime`) or `{"t","id","op":"delete"}`, in seq order for deltas, with `"s":<seq>` on delta lines. Encoding is `wire.ts`'s `stringify` (the log's own, `replicated.ts:77`), so bytes, ids and numbers round-trip as today's RPC payload does.
- **Chunks:** ≤ 8 MiB decoded or 20,000 rows, gzip via `CompressionStream`. One object per chunk keeps every PUT under the Worker's memory and the 5 GiB single-PUT limit with a wide margin.
- **Integrity:** the head carries each object's SHA-256; a target verifies before applying and treats a mismatch as a missing object (§6.5).
- **Keys** contain `g`, the lineage and seqs, never a kind name, so the bucket listing reveals no tenancy shape beyond table-set hashes.

### 4.3 The publish turn, compaction and retention

A publish turn runs in `global:main`'s alarm, after the boot check, in this order:
1. **Intent.** Read `cut = currentSeq()`; commit `pub_intent = cut` (one meta row) before any PUT (D-r3).
2. **Deltas.** Read the log `(head.seq, cut]` (one indexed range read), split it by group (`receivesReplicated`, `replica.ts:144-146`), PUT one delta per group that has rows. A group with no rows in the range gets no object.
3. **Snapshots when needed:** a group not in the head, a group whose `set` hash changed (§8.1), a group whose named object is missing (repair, §5.4), or compaction: more than 64 deltas, or deltas since `base` larger than half the snapshot (min 256 KiB). A snapshot of up to 20,000 rows is read and written in the same turn; a larger one is fuzzy (§4.4).
4. **Head** CAS PUT. Objects the new head no longer names get `unref_at = now` in the ledger.
5. **GC.** Delete objects with `unref_at` older than `grace` (default 1 h; `delete` is free in R2). A target that read an older head and fetches a collected object retries from a fresh head (§6.5); grace makes that rare, it does not make it safe (the model collects with no grace at all).

**Retention:** the head keeps the deltas between the previous snapshot's base and the current one as `older`, so a target one compaction behind catches up with deltas instead of a full snapshot. **The log** is collected up to `min(published seq, MIN(push rows' last_seq))`, and only after the boot check in the same instance (a restored `global:main` must not trust the head's seq to collect its own log: found by the model, §12).

**Debounce and cost per write.** A burst of writes within the 1 s window costs one turn. Per turn: 1 meta row written, 1 log range read, `t + 1` class A PUTs (`t` groups touched, usually 1). This is independent of the number of targets (criterion 1, §15).

### 4.4 Fuzzy snapshots of large tables

A group whose tables exceed 20,000 rows is snapshotted across alarm turns: at `c0 = currentSeq()` the publisher starts walking the group's tables in creation order (`replicatedSnapshot`'s order, made resumable by a keyset cursor on `(by_creation_time, _id)`), one chunk per turn, while writes continue. When the walk ends at `c1`, the publisher writes the delta `(c0, c1]` and a head whose group names the snapshot with `seq = c0` and that delta. A target applies the chunks, sets its mark to `c0`, then applies the delta; because every log entry carries the row's full state at its write (or a delete), replaying `(c0, c1]` over chunks read anywhere in that window yields the state at `c1`. The log keeps `(c0, c1]` until it is published (§4.3). Memory stays one chunk. Deltas keep publishing for other groups meanwhile; the group under snapshot keeps its old entry until the new snapshot closes.

## 5. Lineage, restores of `global:main`, and losses

### 5.1 The boot check

At boot (and after a failed head CAS), before it publishes, drains, collects the log or answers `registerShard`/`announceTarget` with a target row, `global:main` reads `head.json` directly from R2 (uncached) and decides:

| Head | Decision |
|---|---|
| absent | new lineage |
| names another lineage than `pub_tl` | new lineage |
| same lineage, `seq > pub_intent` | new lineage (the head comes from a future this database does not have) |
| same lineage, `seq ≤ pub_intent` | keep the lineage |

**Why it is enough.** `intent` is committed before every head PUT, and only values ≤ the log's seq at that moment, so in any restored database `intent ≤ seq_at_restore_point`, and every seq ≤ `intent` names the same log rows in the restored database as in the one that published it. Within a lineage the head's seq never decreases (I-r3), so a head whose seq is ≤ the restored `intent` proves nothing beyond `intent` ever left; a higher one proves the opposite. Push never sends past the head (I-r2), so the head bounds what left by push too. The restore needs no signal: a `restoreFinish` that never ran, a restore by hand or a platform rollback are all caught at the next boot. **A new lineage** has `gen = max(head.gen, pub_tl.gen) + 1` and a fresh random nonce, resets `intent`, bumps the push epoch, drops every push row (they name the old lineage's seqs; seeded bug 17), and forces a snapshot of every group.

**Cost:** one uncached class B GET per `global:main` boot.

### 5.2 What targets see

A target holding the old lineage sees a head of another lineage and loads its group's snapshot (§6.2); its rows from the abandoned writes disappear in that switch, exactly as a push resync removes them today. A target never applies a delta of a lineage it does not hold (seeded bug 6 is the issue's "rv ahead → resync" rule alone: a target at old seq 150 and a new head at 160 would apply 151–160 on top of rows that no longer exist).

### 5.3 R2 losses

- **Head lost:** treated as "absent" (new lineage). Keeping the lineage is unsafe when a restore also happened (seeded bug 5: two histories under one name), and `global:main` cannot tell, so every target reloads a snapshot. Rare and loud: `global:main` logs it through `onError`.
- **Object lost** (named by the head): the publisher HEADs every object the head names at boot and hourly (`≤ 1 + 64` class B per group per hour), and on a miss forces a snapshot of that group in the same lineage (seeded bug 13 removes the repair: targets never converge). Targets meanwhile keep their copy and retry with backoff (§6.5).
- **Bucket deleted or unbound:** the publisher fails its PUTs, logs once per boot, keeps the log (bounded by the existing 10 GB alert) and retries with backoff; targets keep their copies and report `ready` with an old `seq`. Re-binding the bucket starts a new lineage (head absent).
- **Orphans** (objects a restored `global:main`'s ledger forgot): a daily `list` of the prefix (class A, one per 1,000 keys) deletes keys that are unknown to the ledger, unnamed by the head and older than 24 h.

### 5.4 What a restore of `global:main` no longer needs

`resyncAllTargets` in `restoreFinish` (`shard.ts:5923`) stays for push mode (bounded by `pushTargets`); in pull mode it does nothing, because the boot check already starts a new lineage when one is needed, and a restore whose point is after the last publish changes nothing (targets hold a prefix of the restored log). Catalog C10's resync epoch and V13's `bcast_floor` keep serving push mode only (§10.2).

## 6. Pulling

### 6.1 When

- **Boot:** the first request after the target's Durable Object starts begins a check (cold DOs are frequent: an idle shard is evicted within minutes, so "boot" covers most occasionally used shards).
- **Then:** a request arriving `staleness` or more after the last completed check begins one. One check at a time per object (single-flight); requests arriving meanwhile join its wait.
- **The wait:** the triggering request (and those that joined) waits up to `waitMs` for the head read and, when behind, the fetch and the apply. An atomic snapshot switch past `waitMs` keeps running in the background; the request runs on the copy it has. The wait happens in the request's entry, before the engine runs anything: no I/O inside a mutation (D6).
- **A push refused for a gap** (§7.3) or a `snapshot` row in push mode begins a check at once, ignoring `staleness`.
- **No alarm.** A shard with no request makes no check. Hibernated WebSockets do not wake it (pings are auto-answered, `shard.ts:1113`), so a subscriber of an idle shard sees the change on the shard's next request (Q1).
- **Kinds that receive nothing** (`kindReceivesReplicated` false) never check; `global:main` itself never checks.

### 6.2 The decision

The target finds its group (the head's `kinds`, then `g` recomputed from its own manifest), then:

| Head (for its group) | Target holds | Action |
|---|---|---|
| no entry for its `g` | anything | wait: the publisher runs another version (§8.1) |
| lineage = its own, `seq` = its mark | — | current; record `checkedAt` |
| lineage = its own, mark in `[retainFrom, seq)` | — | fetch and apply the deltas after the mark |
| lineage = its own, mark < `retainFrom` | — | snapshot, then deltas |
| other lineage, read **uncached** | — | snapshot, then deltas |
| other lineage with a lower `gen`, read **from cache** | — | stale cache: re-read uncached once, then act on what R2 says |
| same lineage, mark > `seq`, cached **or not** | — | stale: nothing to do. Heads never move back within a lineage (I-r3), so this head was read before a push (or a fresher read) moved the target past it. **Not** "rv ahead → resync": that rule regresses the target to an older snapshot, and with the push row still at the newer mark the next delta needs the applier's gap check to avoid a hole (seeded bug 15) |
| none (no head yet) | — | wait; `replicaStatus` stays `pending` for a new shard |

R2 is authoritative for lineages: the rule that ignores a cached head of a lower `gen` (seeded bug 18 removes it and the target moves back to an older version) never ignores an uncached one, so a lineage legitimately started below the target's after an R2 head loss is still adopted. Within a lineage nothing moves the mark back.

### 6.3 Applying deltas

All fetched deltas are applied in **one** `_ember:replicaApply` call, run locally (`this.mutation(target, REPLICA_APPLY_FN, …)` as the drain's RPC does today, `shard.ts:2541-2542`, but in-process), with `prev` = the target's own mark and the rows coalesced to the last op per `(table, _id)` with the seq of the last delta (D-r10). The applier's rules are unchanged: rows at or below the mark are skipped, the mark moves in the same transaction, triggers fire, reactivity sees ordinary `RowChange`s. One catch-up is bounded by `atomicBytes`; more deltas than that are applied in consecutive calls, each its own transaction, in order.

### 6.4 Applying a snapshot (the switch)

- **Atomic (≤ 32 MiB decoded, the common case):** fetch every chunk, verify hashes, then call the applier with one `snapshot` page per chunk, `first` on the first and `end: { cut: seq }` on the last, **in one synchronous run without awaiting between pages**. No other event runs in the object between them, so readers see the old copy or the new one. `replica.ts:362`'s single-page path is used when one chunk holds everything.
- **Paged (larger):** chunks are fetched and applied one by one under the snapshot id `pull:<tl>:<seq>`; `replicaStatus` says `syncing` (today's meaning: reads may see part of it). Pushed deltas meanwhile get `resync` (`replica.ts:430`), and **the applier now refuses a non-first page whose id differs from the snapshot in progress** (today it clears the seen set and continues, `replica.ts:363-366`, which is harmless with one sender and corrupting with two: the end of one would delete rows the other carried and move the mark back). The refusal is a thrown `ValidationError`; today's push source answers it by restarting its snapshot from `first` (`fail`, `replicated.ts:329-344`, then `serve` restarts it, `:366-372`). This rule changes no single-sender behaviour, including Auth's.
- After the snapshot the target applies the group's deltas past its seq (§6.3). The last page's `end` carries `pull: { tl, g }` (inside `snapshot`, which the applier's validator takes as `v.any()`, `replica.ts:455-456`, so the wire is unchanged), and the applier writes the `global:main#pull` row in the same transaction as the mark: a target never holds rows of one lineage under the record of another.

### 6.5 Failures on the target

| Failure | Behaviour |
|---|---|
| head GET fails or times out | keep the copy; next request after `min(staleness, backoff)` retries (backoff 1 s → 60 s) |
| an object is missing (collected after the head was read, or lost) or its hash differs | abandon this catch-up (deltas already applied stay; each was a prefix); re-read the head uncached on the next check; the publisher repairs a lost object within the hour (§5.3) |
| the applier throws (a malformed row, a set mismatch the group check missed) | roll back that call; back off; log once per boot through `onError` |
| the object is evicted mid-switch | an atomic switch never committed; a paged one resumes from `first` at the next check (today's interrupted-resync rule) |
| restored behind | an older `(tl, seq)` with matching rows: §8.3 |

### 6.6 `replicaStatus`

Unchanged type and states (`replica.ts:199-210`): `pending` (no `_ember_replicas('global:main')` row: no copy loaded yet), `syncing` (a paged switch in progress), `ready`, `off`, `source`. `seq` is the log seq of the last change applied, as today, so "sees the write and reports it" (criterion 2) is `seq ≥` the write's seq. `updatedAt` is the time of the last apply, as today. A `ready` target is as fresh as its last check; the time of that check is not exposed (Q3).

### 6.7 The freshness bound

Let `D` = debounce (1 s), `P` = publish turn duration (≤ 1 s: a delta and a head PUT), `H` = `headTtl` (3 s), `S` = `staleness` (30 s). A request that starts at time `r`:
- either triggers a check (its last one completed before `r − S`), which reads a head no older than `H`, so it sees every publish completed before `r − H`;
- or rides on a check completed after `r − S`, which saw every publish completed before `r − S − H`.

A write committed at `w` is published by `w + D + P`. **So every request starting at or after `w + S + H + D + P` = `w + 35 s` sees it, provided the check that request depends on completed within `waitMs`.** "Active" in the issue's criterion means exactly this: the target is serving requests; the bound is per request, needs no minimum request rate and no alarm. Push mode (§7) adds nothing to the bound and usually beats it by an order of magnitude. A check that misses `waitMs` (a slow R2 read, a large snapshot) delays visibility to the first request after it completes; the remote run measures how often (R-r2).

## 7. The push fast path and the threshold

### 7.1 Push mode (fewer than `pushTargets` receiving shards)

Push keeps today's latency for small apps:
- Targets register as today (`registerShard`, `shard.ts:2252-2267`; in the `buckets` layout `announceTarget`, catalog §8). With R2 bound, a new row starts with `snapshot = 1`, which now means "mark unknown": the drain sends it nothing until the target, after its first pull, announces `(tl, g, seq)` (`announceTarget(shard, { mark })`, one RPC per target per push epoch, lineage and group).
- The drain sends deltas `(last_seq, head.seq]` of the target's group (I-r2), never a snapshot. A target whose `last_seq` is below the collected log, or that answers `resync`, gets `snapshot = 1` again and pulls (seeded bug 16 sends across the collected gap with the stale `prev`).
- Targets in push mode still check the head on their own schedule (§6.1), but a lag is acted on only when it persists across two checks (push should have closed it), so in steady state a push-mode target fetches no object from R2.
- Without R2 bound, push is today's code, snapshots included.

### 7.2 Crossing

- **Up** (an announcement or registration that would make the row count reach `pushTargets`): `global:main` waits for the drain in flight (`bcastDraining`), commits `pub_mode = 'pull'`, publishes a head with `mode: "pull"`, and deletes `_ember_bcast_targets` in pages of 10,000 rows per alarm turn (no transaction over all rows; the count is bounded by `pushTargets` anyway). Targets see `mode: "pull"` at their next check and pull on every lag. Registrations and announcements above the threshold write no row and return at once; in the `buckets` layout targets stop sending `announceTarget` when the head says `pull`.
- **Down** (a deploy raised `pushTargets`, and the catalog counts fewer than half of it among receiving kinds; evaluated at `global:main`'s boot and daily): `pub_mode = 'push'`, `pub_pe + 1`, head published with them. Each target announces its mark once for the new epoch; until its row exists, it is served by pull.
- **Why nothing is lost or duplicated:** pull alone converges every target (I2 in the model), and both paths apply through one mark per source, so a row arriving by both is skipped the second time. A push row starts at the mark the target announced, and the applier's `prev` check catches a row that starts too high (seeded bug 9 alone is masked by it; bugs 9 + 14 together are caught). Removing the gap check alone (masked seed 14) holds within the push facet's bounds, where a row always starts at the target's own mark; it is still what turns a target whose mark fell below its push row (its own restore, §8.3) into a pull.

### 7.3 Interleaving push and pull on one target

Both paths call the same applier under the same source `global:main` with the same mark. Deltas from either are contiguous by construction (`prev` ≤ mark). Snapshots come only from pull (D-r6) and the applier refuses a foreign mid-snapshot page (§6.4), so the only snapshot interleaving left is a pre-#220 `global:main` (mixed version, §11.2) pushing pages into a target that is pull-switching, which the refusal turns into a restart of the push snapshot.

## 8. Deploys and restores

### 8.1 A changed replicated set

- `global:main`'s boot sees `replicatedVersion` changed (today's check, `replicated.ts:155-156`). In pull mode it records the version and nothing else; the next publish snapshots every group whose `set` hash changed (and drops groups that receive nothing). **Cost:** O(rows of the changed groups) reads and chunk PUTs; no target row is touched, because none exists. In push mode `syncBroadcastTargets` still marks rows (≤ `pushTargets`), now meaning "re-announce after the new snapshot".
- A target's own migration rebuilds an incompatible copy empty and clears its mark (contracts.md "Replicated tables", Migrations): its next check loads the new group's snapshot. A compatible change keeps rows; the snapshot switch then rewrites only what differs (`replace` writes nothing for an unchanged row).
- **Gradual deploys:** a target applies only a group whose `g` it computes from its own manifest. A target on the version `global:main` does not run finds no entry for its `g` and keeps its copy (no regression, no mixing) until both run the same version; then it switches. Seeded bug 12 (a changed set reusing the old snapshot) is caught by the target's set check.

### 8.2 `global:main` restored

§5. In one sentence: the boot check compares R2's head with the restored `intent`; when anything past `intent` had left, a new lineage starts and every target switches to its snapshot on its next check; when nothing had, nothing changes. Targets "ahead" are handled by the lineage, not by comparing seqs.

### 8.3 A target restored

Its rows and mark roll back together, so it holds an older version of one lineage and catches up by deltas or a snapshot like any lagging target. In push mode, its next pushed delta has `prev` above its mark: the applier answers `resync` and it pulls (today the restored target also re-registers with `resync`, `shard.ts:5924`; that call stays for push mode and is skipped in pull mode). If the restore point predates a set change, the post-restore migration rebuilds the copy empty (§8.1).

### 8.4 Object loss and admin resync

R2 losses: §5.3. `POST /api/_ember/replicas/resync { shard }` in pull mode sets a per-target "next check is a snapshot" flag through the target's own RPC (it is an admin call, off the hot path) instead of a row in `global:main`; `{ all: true }` forces a new snapshot of every group without a new lineage and returns `targets: null` (unknown) in pull mode.

## 9. Costs

**Estimates, not measurements** (R-r* measure them). Prices: R2 class A $4.50/M, class B $0.36/M, storage $0.015/GB-month, egress free; Cache API free; DO requests $0.15/M, rows written $1/M, duration $12.50/M GB-s. Scenario: 100 replicated writes a day to 20 distinct rows (flags), 10% of receiving shards active on a given day, each active shard serving requests during 2 h.

| Per day | 10k targets | 1M targets | 100M targets |
|---|---|---|---|
| **Push today:** RPCs to targets (100 writes × N) | 1M ($0.15) | 100M ($15) | 10B ($1,500); ≈ 1,700 h of drain: cannot keep up |
| Push today: rows written on targets | 1M ($1) | 100M ($100) | 10B ($10,000) |
| Push today: `global:main` CPU (≈ 0.5 ms per delivery) | ≈ 8 min | ≈ 14 h | ≈ 58 days |
| **Pull:** `global:main` class A (≤ 100 publishes × 2 PUTs, + compaction) | ≈ 200 ($0.001) | same | same |
| Pull: head GETs, Cache API working (≤ colos with active targets × 28,800) | ≤ 50 colos: 1.4M ($0.52) | ≤ 300 colos: 8.6M ($3.1) | ≤ 300 colos: 8.6M ($3.1) |
| Pull: head GETs, isolate memo only (≤ isolates hosting active targets × 2,400 per 2 h) | ≈ 1k targets in ≈ 1k isolates (worst case): 2.4M ($0.9) | 100k: 240M ($86) | 10M: 24B ($8,600): **needs the Cache API** (R-r1) |
| Pull: delta GETs (each active target fetches ≤ 100 deltas; cached per colo when the Cache API works) | ≤ 100k ($0.04) | ≤ 10M ($3.6) | ≤ 1B ($360); with the Cache API ≈ 30k |
| Pull: rows written on active targets (≤ 20 coalesced rows each) | 20k ($0.02) | 2M ($2) | 200M ($200) |
| Pull: idle targets | 0 | 0 | 0 |
| **Deploy changing the set:** push today | 1 txn over 10k rows + 10k snapshot deliveries | 1M | 100M-row txn: cannot finish |
| Deploy: pull | O(rows) on `global:main`; each target loads one snapshot at its next activity | same | same |

- **DO time on targets:** a check is a memo or Cache API read (≈ 1 ms wall, ≪ 1 ms CPU) once per `staleness` per active shard, folded into a request that was running anyway: no extra DO request. Catch-ups are a few ms.
- **Storage:** a snapshot per group plus ≤ its size in deltas, plus the grace window: for flags-sized data, kilobytes.
- **The criterion "100 head reads from one colo within the TTL cause ≤ 1 R2 GET"** holds where `caches.default` works for the target's Durable Object (a custom domain; R-r1 checks that DOs have it) and within one isolate everywhere (single-flight + memo). On `*.workers.dev`, or if R-r1 finds no Cache API in DOs, it holds per isolate, not per colo, and the 100M column's head GETs need either the Cache API or a longer `headTtl` (Q4, §17).

## 10. Relations

### 10.1 Security and tenancy

- **Groups:** a shard reads only its own group's objects; a group's objects hold only the tables every kind of that group receives (D-r5). `to` is enforced by construction, not by filtering on the target.
- **The bucket** is separate from `EMBER_FILES` on purpose: an operator may give the files bucket a public domain, and the files code presigns URLs by key (`files.ts`); `EMBER_REPLICAS` gets no public domain, no `r2.dev` access and no CORS from `ember deploy`, and no runtime path presigns or lists it outside the publisher. Action code can see the binding in `ctx.env`, as it sees `EMBER_FILES` today (`checkedEnv` passes undeclared bindings through, `packages/server/src/components.ts:403-404`); that is the app's own code reading the app's own reference data, which it can already read in `global:main`. The tenancy guarantee is about what a shard's replica tables receive, and groups give it.
- **Integrity:** SHA-256 per object in the head (§4.2); the head itself is trusted as the bucket is. An attacker with write access to the bucket already controls the app's account.
- **`.e2ee()` + `.replicated()`** stays refused at schema time (`schema.ts:361`): an envelope is bound to the shard it was written in. Nothing changes; the objects hold the same plaintext today's RPC payloads carry.

### 10.2 #218's catalog

Pull mode needs no target list, so it removes what catalog §8 kept "until #220": the size bound V14 (≈ 46M receiving shards), the `targets-full` refusal, the per-write fan-out, and the `replicationTargetAnnouncement` allowlist entry for pull mode. **Shared:** the catalog still serves `ctx.shards`, the dashboard and push mode's registrations; C10's resync epoch and V13's `bcast_floor` remain push-mode machinery, bounded by `pushTargets`. **Deferred:** catalog §8's text is rewritten by slice 3 here, not by #218. Catalog Q4 ("skip target seeding if #220 lands with the flip") is answered: seeding runs only in push mode, which has at most `pushTargets` targets.

### 10.3 Sharded Auth (#300, `auth-sharding.md` §6.5)

Auth replicas are point-to-point (one org shard per change, one source per org): push is the right primitive and this note leaves them to `replication.ts`. Nothing here touches the source family (`auth`, `auth:<k>`): the pull row uses the source key `global:main#pull`, which the family match (`sourceMatches`) never confuses with `auth:*`. The applier's new refusal of a foreign mid-snapshot page (§6.4) holds for every source and changes no single-sender behaviour, so #300's c5b needs nothing from this note.

### 10.4 #249 projections

Projections are many → one (or one → one): every source shard pushes to its target, which is push's case. What is shareable is the publisher (§4): a projection "to every shard" would be a replicated table, and the publisher is written as a generic "publication" (rows source, groups, lineage meta) so #249 can reuse it if it ever needs a global fan-out. Nothing is built for #249 now.

## 11. Compatibility

### 11.1 App code and tests

- `.replicated({ to })`, `ReadOnlyTable`, local reads, ids, indexes and `ctx.db.replicaStatus` are unchanged (§6.6).
- **`packages/flags` tests and `examples/files-auth-jobs/test/replicated.test.ts` pass unchanged.** Their Workers bind no `EMBER_REPLICAS` (`packages/flags/test/workerd/wrangler.jsonc`; the example's test config), so they run today's push path byte for byte. Slice 4 also runs both files, unchanged, in a second vitest project that binds a Miniflare R2 bucket and `EMBER_REPLICATED_PULL=1` with `pushTargets` at its default: push mode, deltas pushed, bootstraps and the gap of the second test pulled (§7.1 makes a gap answer trigger an immediate pull, so the tests' `settle()` loop converges as before). A failure there is a bug in the hybrid, not a reason to edit the tests.
- `emberTest`'s `t.syncReplicas()` keeps its in-memory semantics; slice 2 adds an internal pull variant for this repository's tests only.

### 11.2 Mixed versions and `--gradual`

- **Old `global:main`, new targets** (a rollback, or a gradual split where `global:main` runs the old version): the old code pushes as today and does not publish; the head freezes. New targets keep applying pushes; their pulls find nothing newer. Push snapshots from old code are refused mid-way only when they would interleave with a pull switch (§7.3).
- **New `global:main`, old targets:** below `pushTargets`, push deltas reach them as today (wire unchanged). Above it, old targets receive nothing until they run the new version; a gradual deploy's window bounds that. `global:main` refuses to cross up while it has seen a registration from a target older than slice 2's protocol marker in the last hour (the marker rides on `registerShard`/`announceTarget` options).
- **Wire:** `_ember:replicaApply` args are unchanged; pulls call it in-process.

### 11.3 Existing deployments

- Slice 4's `ember deploy` provisions the bucket for any app with `.replicated()` tables, like `resources.files` does for files (`packages/cli/src/deploy/plan.ts:321-325`), and binds it. With a token lacking R2 rights, or an account without R2 enabled, it prints a warning and deploys without the binding: today's push, today's limits.
- At the first boot with the binding, `global:main` finds no head, starts lineage 1 and publishes; if it already has `pushTargets` rows or more, it crosses up (§7.2), deleting its rows in pages. Targets need nothing: their next check finds the head. **No manual step.**
- Removing the binding later freezes the head; targets keep their copies; push resumes only after `global:main` re-collects targets through registrations (daily re-registration in the `global` layout; in the `buckets` layout a crossing down). Documented as "don't".

### 11.4 Public surface

Nothing changes for app code. Operator and internal surface:

| # | Surface | Kind | Slice |
|---|---|---|---|
| 1 | R2 bucket `ember-<project>-<env>-replicas`, binding `EMBER_REPLICAS`, provisioned by `ember deploy` for apps with `.replicated()` tables | deploy resource (Q2) | 4 |
| 2 | `ember.json` `replicated: { pushTargets?, staleness? }` (defaults 1,000 and 30 s) | config (Q4) | 4 |
| 3 | `ReplicaStatus.checkedAt?: number` | optional field (Q3) | 2 |
| 4 | `GET /api/_ember/replicas`, source `global:main`: additive `publish: { mode, lineage, seq, publishedAt, groups: [{ g, kinds, base, deltas, bytes }], lastError }`; `targets` empty and `targets: null` in resync answers in pull mode | admin, `ADMIN_API_LEVEL` + 1 | 1, 3 |
| 5 | `ember deploy` / `ember dev` cost notes (`replicatedDeployNotes`, `replicatedWriteAdvice`): "each write costs one publish" above `pushTargets` | CLI text | 4 |
| 6 | `announceTarget(shard, { mark })`, `registerShard` option carrying the protocol marker | internal RPC | 3 |
| 7 | the applier refuses a non-first snapshot page of a different id | internal behaviour | 2 |
| 8 | `EMBER_REPLICATED_PULL` | internal var, removed in slice 4 | 1–3 |
| 9 | runtime exports `syncBroadcastTargets`, `resyncAllTargets`, `BroadcastTargetRow` | unchanged signatures; push-mode semantics; deprecated with catalog §15 row 50 | — |

## 12. Model check

`docs/spikes/replicated-snapshots/model.ts` (≈ 600 lines; `node --experimental-transform-types --no-warnings docs/spikes/replicated-snapshots/model.ts [facet|bugN]`). Breadth-first, hash-compacted, like `packages/auth/test/refresh-model/check.ts`. It models the protocol, not the code.

- **Actors:** `global:main` (table, log with GC, intent, lineage, mode, push epoch, one push row; checkpoint and restore of its durable state, with the restore signal kept or lost; eviction), R2 (head, immutable objects, collection with **no grace**, loss of the head or of any named object), one colo cache entry (stale reads), one target (pull with a pending head between read and fetch, pushed deltas with lost acks, announcements, checkpoint and restore, its own deploy).
- **Invariants:** **I1** no divergence (every apply leaves the target holding a state its lineage had at that seq, in its own set version, checked against ghost copies); **I2** convergence (from every reachable state a fault-free schedule reaches the source's rows and seq); **I3** no regression (never back within a lineage; to a lower `gen` only on an uncached read).
- **Facets** (bounds): `restore` (2 writes, 1 restore, late cache fills that put an older head back, R2 GC with one head of grace), `steady` (3 writes with deletes, 1 eviction), `loss` (2 writes, 1 restore, 1 loss), `push` (3 writes, push mode, 1 restore), `crossing` (2 writes, both crossings, log GC), `deploy` (2 writes, set change on either side first, 1 target restore).
- **Not modelled:** time (§6.7's bound is argued and measured), fuzzy snapshots (§4.4, a property test in slice 1), paged switches (today's applier, unchanged), more than one target (targets do not interact).

**Results** (laptop, revision 1):

Every facet is explored completely with no violation; every seeded bug yields a counterexample of an invariant it names; both masked seeds hold. One run of everything ≈ 3.5 min on a laptop (under the heavy lock).

| Facet | States | Time |
|---|---|---|
| `restore` | 21,340 | 2.0 s |
| `steady` | 27,412 | 2.2 s |
| `loss` | 122,471 | 9.6 s |
| `push` | 277,267 | 27.1 s |
| `crossing` | 32,653 | 3.3 s |
| `deploy` | 81,107 | 8.0 s |

| Seeded bug | Facet | Found | Steps | Time |
|---|---|---|---|---|
| 1 the version is the seq alone (no lineage after a restore) | restore | I2 | 7 | 0.06 s |
| 2 the boot check compares the head with the log's seq, not `intent` | restore | I2 | 8 | 0.14 s |
| 4 push delivers past the head | push | I2 | 11 | 2.6 s |
| 5 a lost head is republished under the same lineage | loss | I2 | 9 | 0.5 s |
| 6 the target compares seqs only (the issue's `rv` rule alone) | restore | I2 | 8 | 0.08 s |
| 8 the push drain runs before the boot check | push | I1 | 15 | 20 s |
| 12 a changed set reuses the old snapshot | deploy | I1 | 4 | < 0.01 s |
| 13 no repair of a lost object | loss | I2 | 5 | < 0.01 s |
| 15 a target ahead of its lineage's head resyncs ("rv ahead → resync") | push | I3 | 10 | 1.4 s |
| 16 push across a collected log gap | crossing | I1 | 11 | 0.6 s |
| 17 a new lineage keeps the old push rows | push | I1 | 14 | 14.6 s |
| 18 the target acts on a cached head of a lower `gen` | restore | I3 | 11 | 0.7 s |
| 9 + 14 the announced row starts at the head, and the applier drops its gap check | push | I1 | 10 | 1.4 s |

| Masked seed (one layer removed, must hold) | Facet | States | Time |
|---|---|---|---|
| 9 the announced row starts at the head (the applier's `prev` check turns it into a pull) | push | 304,013 | 29.9 s |
| 14 the applier's gap check alone removed (rows start at the target's own mark) | push | 277,267 | 27.0 s |

**Found while modelling** (each now a rule of this note and a seeded bug):
- **The log's GC waits for the boot check** (§4.3). A restored `global:main` that collected its log up to the old lineage's head seq lost rows its new lineage needed (the model's own consistency check caught it).
- **The push drain waits for the boot check too** (D-r3, seeded bug 8). Capping push at the head's seq is not enough: a restored log holds *different* rows below that seq, and pushing them under the old lineage's name corrupts targets. A first draft listed this as a masked seed; the model refuted it.
- **"Ahead of the head → resync" is wrong once push and pull mix** (§6.2, seeded bug 15). A pull decided on a head read before a push landed sees the target ahead of it; resyncing moves the target back. A first draft kept that rule as a defence in depth for uncached reads and listed the applier's gap check as redundant (masked seed 14); the model refuted both.

## 13. Slices

New behaviour is inert (binding and `EMBER_REPLICATED_PULL=1`) until slice 4. Estimates are non-test lines (× 1.5 high, D-40).

| Slice | Content | ≈ lines |
|---|---|---|
| **1. Publisher** | `replicated-publish.ts`: groups, codec (NDJSON gzip chunks, SHA-256), head CAS, intent, boot check, lineage, compaction, retention, object ledger and GC, repair, fuzzy snapshots, log GC rule; admin status `publish: {…}` (additive, `ADMIN_API_LEVEL` + 1); the model moved to `packages/runtime/test/replicated-model/` with its CI row | 1,300 |
| **2. Pull** | the target's check (single-flight, wait, staleness, backoff), head memo and Cache API, decision table, coalesced catch-up, atomic and paged switch, the applier's foreign-page refusal (`replica.ts`), the pull row; `emberTest` internal pull variant; contracts.md | 1,400 |
| **3. Push hybrid and crossing** | deltas-only drain capped at the head, `snapshot = 1` as "mark unknown", `announceTarget({ mark })`, gap → immediate pull, crossing up/down with paged row deletion, the old-target guard, admin resync in pull mode, catalog §8 rewrite, allowlist update | 1,200 |
| **4. Default on** | `ember deploy` provisions and binds the bucket; `ember.json` `replicated` keys (§17); `ember deploy`/`ember dev` cost notes rewritten (`replica.ts:464-504`); the two test files' second project with R2 bound; PLAN §5, §22 L5 and contracts.md; remote run R-r1..R-r3 | 700 + remote |

## 14. Singleton guard (D16)

- **Pull path:** R2 and the Cache API only; 0 RPCs to `global:main`, `System` or `Auth` for a check, a catch-up or a switch, cold or warm. Slice 2 adds a `pull` scenario to `test/singleton-guard.test.ts` asserting `NONE` and `scripts/check-singletons.ts` needs no change (no new stub).
- **Push mode:** today's `firstRegistration`/`dailyRegistration` (global layout) and catalog's `replicationTargetAnnouncement` (buckets layout) stay, now bounded by `pushTargets` targets per epoch; their `removedBy` becomes "#220 above `pushTargets`".
- **`global:main`'s own work** (publishing, boot check, repair, GC) runs in its own alarm: not a singleton call from anyone.

## 15. Acceptance criteria

| Criterion (#220) | How | Test |
|---|---|---|
| With 10k targets, a write makes 0 RPCs to targets, and its rows written do not depend on the number of targets | 10k ≥ `pushTargets` (1,000): pull mode; per write one log row (today's) and, per publish turn, one meta row (§4.3) | workerd: 10k synthetic targets is too heavy locally; the test sets `pushTargets: 3` with 5 targets and counts RPCs and `global:main`'s rows written per write at 5 and 50 targets (equal); R-r2 at 10k |
| An active target sees the write within 35 s and `replicaStatus` reports it | §6.7 (`S + H + D + P` = 35 s) | workerd with a fake clock for `staleness`/`headTtl`; R-r2 measured |
| A deploy changing replicated tables costs O(replicated rows), no transaction over per-target rows | §8.1 | rows read/written by `global:main` at boot with 5 and 500 targets in pull mode: equal |
| 100 head reads from one colo within the TTL cause ≤ 1 R2 GET | §9 (Cache API + memo) | Miniflare: 100 targets in one isolate and in separate objects, R2 GET counter; R-r1 in production (see the caveat, §9, §17) |
| Gap → snapshot and restore → resync covered; flags and `replicated.test.ts` unchanged | §5, §6.2, §8.2–8.3, §11.1 | §16's tests; the model |

## 16. Test plan

- **Unit (Node, `node:sqlite` + a fake R2 with etags and CAS):** codec round trip (ids, numbers, `_creationTime`, deletes); groups for `to` combinations; boot check table (§5.1) case by case; intent before PUT (crash between intent and PUT, between PUT and ledger); compaction thresholds; retention and GC with grace; fuzzy snapshot property test (random writes interleaved with chunk turns, the target's result equals the source at `c1`); log GC after the boot check only.
- **workerd (`packages/runtime`, Miniflare R2 + `caches.default`):** first load (`pending` → `ready`); deltas; gap (mark below `retainFrom`) → snapshot; `global:main` restored past the head → new lineage → targets switch, `seq` and rows checked; restored before the last publish → no switch; target restored → catches up; head deleted → new lineage; a named object deleted → repair; hash mismatch; atomic switch observed by a concurrent query (never partial); paged switch with a push refused; foreign mid-snapshot page refused; gradual: target with another `g` waits; crossing up and down with counts of RPCs and rows; `waitMs` exceeded → background completion; singleton guard `pull` scenario.
- **Unchanged:** `packages/flags` (all), `examples/files-auth-jobs/test/replicated.test.ts`; plus slice 4's second project with R2 bound.
- **Remote (bench envelope, ≤ ≈ 1M rows written, an `ember-bench-*` Worker):**
  - **R-r1:** `caches.default` from a Durable Object on a custom domain and on `workers.dev`; 100 targets in one colo reading the head within `headTtl` → R2 GETs (≤ 1 expected with the Cache API); how many isolates host 1,000 idle-then-active DOs (the memo-only fallback's real cost).
  - **R-r2:** 10,000 targets (10k rows written per write; 20 writes ≈ 200k rows), each kept active by a driver at one request per 5 s: write → `replicaStatus.seq` visible latency distribution (p50, p99, max ≤ 35 s), RPCs from `global:main` (0), rows written by `global:main` per write.
  - **R-r3:** a 100k-row replicated group (100k rows written once in `global:main`): fuzzy snapshot duration, `global:main` CPU and memory, chunk count; 5 targets switching to it (≈ 500k rows written; more targets would leave the envelope); the atomic switch's duration at 32 MiB decoded.

## 17. Decisions for the owner

- **Q1. Subscribers of an idle shard.** Pull is triggered by requests (D-r7); a shard whose only activity is hibernated WebSocket subscriptions is not woken, so its subscribers see a flag change only when some request reaches the shard. Today's push does wake it (below the scale where push still works). Polling such shards every `staleness` costs ≈ 2,880 DO wake-ups per shard per day: at 1M subscribed-but-idle shards ≈ $430/day in requests plus duration (estimate). **Recommendation:** accept for v1 and document; an opt-in `.replicated({ to, live: true })` (public API beyond the issue) can follow if an app needs it.
- **Q2. A new R2 bucket per environment** (`ember-<project>-<env>-replicas`), created by `ember deploy` for apps with `.replicated()` tables. Accounts without R2 enabled keep push with today's limits and a deploy warning. **Recommendation:** accept (a separate bucket keeps replicated rows out of any public files setup, §10.1).
- **Q3. `replicaStatus` freshness.** `ready` no longer implies "pushed within seconds"; the time of the last check is not exposed. Adding `checkedAt?: number` is public API beyond the issue. **Recommendation:** add it (optional field, additive) in slice 2.
- **Q4. Knobs in `ember.json`:** `replicated: { pushTargets?: 1000, staleness?: 30, headTtl?: 3, waitMs?: 250 }`. The issue names `staleness` and a threshold; `headTtl` and `waitMs` are new. **Recommendation:** expose `pushTargets` and `staleness` only; keep `headTtl` and `waitMs` internal unless R-r1 shows the Cache API unavailable in DOs, in which case `headTtl` must be exposed and the criterion "≤ 1 R2 GET per colo" restated per isolate.

**Acceptance criteria and the issue's proposal.** No criterion is wrong as far as this note can tell, with one dependency: criterion 4 holds per colo only if the Cache API works for the target's Durable Object (R-r1). The proposal's point 4 ("a target whose `rv` is ahead of the head resyncs") is insufficient and, with push, harmful: a restored `global:main` writes new rows under seq numbers targets already hold, so a target can be behind *and* wrong, which only the lineage (D-r2) detects (seeded bugs 1, 2 and 6); and a target legitimately ahead of a head it read before a push must not resync (seeded bug 15).

## Appendix A: invariants

- **I-r1 (immutable names):** an object key, and a version `(tl, seq)` of a group, name one content forever. (Fresh nonce per lineage; keys include lineage and seqs.)
- **I-r2 (nothing past the head):** no row leaves `global:main` (push, object named by a head, mark answered to an announcement) at a seq above the head's, and every head PUT follows the commit of an `intent` ≥ its seq. (Seeded bug 4.)
- **I-r3 (monotone head):** within a lineage the head's seq never decreases; a CAS failure or a missing head never republishes a lower seq under the same lineage. (Seeded bug 5.)
- **I-r4 (lineage-consistent apply):** a target applies a delta only on top of a mark of the same lineage and group, and a snapshot only of its own group; the cache never makes it act on an older version (uncached reads are authoritative). (Model I1, I3; seeded bugs 6, 12, 15, 18.)
- **I-r5 (exactly-once effect):** every row reaches a target's tables through one mark per source; push and pull rows below the mark are skipped; coalescing keeps the last op per row of a contiguous range. (Model I1, bugs 8, 9 + 14, 16, 17.)
- **I-r6 (convergence):** with R2 reachable and no new faults, every target that serves requests reaches the source's rows at its seq. (Model I2, bug 13.)
- **I-r7 (bound):** §6.7.
- **I-r8 (cost):** `global:main`'s work per write and per deploy is independent of the number of targets above `pushTargets`.
- **I-r9 (D16):** §14.
