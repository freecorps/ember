# Replicated tables as pulled snapshots (#220)

> **Status:** accepted 2026-12-08 (D-61 on #250: Q2, Q5, Q6 and Q7 as recommended, §17); slices 1 (the publisher), 2 (targets pull) and 3 (deploy and `ember replicas migrate`: the layout live outside tests) implemented (revision 2). Part of epic #250 (Hyperscale 0: no singleton on the hot path). Until the slices in §13 land, contracts.md "Replicated tables" describes the code; each slice updates it for what it ships. Code is cited at `origin/main` 3f71e7aa. The protocol core is model-checked by [`packages/runtime/test/replicated-model/model.ts`](../../packages/runtime/test/replicated-model/model.ts) (§12), moved there from `docs/spikes/replicated-snapshots/` by slice 1 with its CI rows. Slice 1 as built: Appendix C; slice 2: Appendix D; slice 3: Appendix E. Owner decisions: §17. Follow-ups, each with its issue: §18.
>
> **Revision 2** answers the independent review of revision 1 (3 blockers, 8 majors, 7 minors, 3 nits; the changes are listed in Appendix B), and applies four decisions taken on #250 since:
> - **D-53:** an existing environment migrates with a short planned downtime, not a live cutover.
> - **D-55:** live subscribers of replicated data are served by an alarm.
> - **D-56:** an explicit `ember replicas migrate` step, and no crossing back from pull to push.
> - **The owner's scope rule:** build only what #220's acceptance criteria and #250's exit criterion ("a write to a replicated table costs O(1) at the source") need; the rest becomes follow-ups.
>
> Under that rule, the push fast path and the support for very large replicated groups move to follow-ups. Their design stays in §7 and §4.4, because it constrains the core, and the model keeps checking it.

**Goal.** A write to a `.replicated()` table costs `global:main` the same work whether 10 or 100M shards receive the table. A deploy that changes the replicated set costs it O(replicated rows). An active target, and every shard holding a live subscription to replicated data, sees a write within a stated bound: 33 s at the defaults, under the issue's 35 s. Targets that serve nothing and watch nothing cost nothing. `.replicated({ to })`, local reads and `ctx.db.replicaStatus` are unchanged for app code.

**How, in one paragraph.** `global:main` keeps today's log (`_ember_bcast_log`) and publishes it, debounced, to a private R2 bucket. It writes immutable snapshot and delta objects, versioned by `(lineage, seq)` per set group, and one small `head` object that names the current ones. A target reads the head through the Cache API, at most once per `staleness`. The read is triggered by a request, or by an alarm while the shard holds a live subscription that reads a replicated table. When behind, the target fetches the deltas it lacks, or a snapshot after a gap, and applies them through the existing applier in one transaction. The lineage is the part the issue's `rv` lacks: a restored `global:main` reuses seq numbers for different rows. R2, which a restore does not roll back, is how it finds out (§5.1). A fence written at every boot makes sure a head PUT sent before the restore cannot land after it.

## 0. Decisions

| # | Decision |
|---|---|
| D-r1 | **Publish, don't push.** An environment in the **pull layout** (the R2 binding `EMBER_REPLICAS` plus the layout marker, §11) publishes every change of a `.replicated()` table to R2 (§4), and targets pull it (§6). `global:main` keeps **no per-target row** and makes **no RPC to targets**, at any number of targets. An environment without the layout runs today's push unchanged (`replicated.ts`), with today's limits. The layout never goes back: there is no crossing from pull to push (D-56). |
| D-r2 | **The version is `(lineage, seq)`.** `seq` is the existing log seq (`_ember_bcast_log`, `replicated.ts:51`; `currentSeq` `:84-87`). The lineage `tl = (gen, nonce)` names one history of that log: `gen` orders lineages, and `nonce` is random. A new lineage starts whenever `global:main` cannot prove that what already left it is a prefix of its own log (§5.1). Targets compare whole versions, never `seq` alone, because after a restore the same `seq` names different rows (seeded bugs 1 and 6, §12). |
| D-r3 | **R2 is the witness a restore cannot roll back, and every boot fences it.** Before every head PUT, `global:main` commits `intent = seq`. Every head carries a unique stamp (`put`: boot id plus counter), and every head PUT is a compare-and-swap on the etag `global:main` last read or wrote. At boot, before it publishes, collects its log or answers anything, it does three things. (1) It reads the head **uncached**. (2) It starts a new lineage when the head is absent, names another lineage, or names a seq above `intent`. (3) It **rewrites the head it read under CAS with a fresh stamp (the fence)**, so a PUT sent by an earlier incarnation and still in flight fails its CAS (B2; seeded bugs 20 and 21). Only a successful fence counts as booted. The restore signal (`restoreFinish` → `resyncAllTargets`, `shard.ts:5920-5924`) is no longer needed for safety. No root RPC is needed. |
| D-r4 | **Objects.** One bucket per environment, `ember-<project>-<env>-replicas` (binding `EMBER_REPLICAS`; never public, never presigned), under the prefix `rep/v1/`. Objects are immutable gzip NDJSON chunks: `snap/<g>/<tl>/<boot>/<seq>/<i>.ndjson.gz` and `delta/<g>/<tl>/<boot>/<from>-<to>.ndjson.gz`. The boot id in the key means two incarnations never write one key. One mutable `head.json` names, per set group `g`, its version, its latest snapshot, the deltas after it, and their sizes and SHA-256s (§4). |
| D-r5 | **Set groups with their own version.** Kinds that receive exactly the same tables share one group, `g` = the hash of those tables' manifests (`replicatedVersion` restricted to them, `replica.ts:174-177`). A group's objects hold only its tables, so a table `.replicated({ to: ["org"] })` never reaches a `user` shard through a shared object (§10). A group's version is the seq of its last row (not the publish cut), and its deltas chain from that version. Today's applier, whose mark moves only with rows (`replica.ts:445`), then never sees a hole and never a phantom lag (M7, seeded bug 25). |
| D-r6 | **Push is not in #220** (owner scope rule). No criterion needs it: criterion 2's bound is met by pull, and the issue's own DX contract documents freshness as `staleness` plus the fetch. The design of the push fast path below a target threshold is kept in §7 as follow-up F1, because it constrains the core. It sends deltas only, capped at the head, carrying the lineage, with re-announcements. The model keeps checking it. |
| D-r7 | **When a target checks.** At boot (the first request after the object starts), then at most once per `staleness` (default **25 s**), on a request: HTTP, RPC, a WebSocket message or an app alarm. A shard holding at least one live subscription whose read set includes a `.replicated()` table it receives also arms an alarm at `staleness`. The alarm is disarmed when the last such subscription goes (D-55). The triggering request waits up to `waitMs` (default **250 ms**) for the check and the catch-up. Past that, it runs on the copy it has and the pull finishes in the background. A shard that serves nothing and watches nothing costs nothing (§6.1). |
| D-r8 | **The head is cached per colo and per isolate, by its read time.** The Cache API entry gets `Expires` = the time of the R2 read + `headTtl` (default **3 s**), **rounded up to the next whole second**, and carries the exact read time in a header; a reader treats an entry older than `headTtl` by that read time as a miss. (`Expires` is an HTTP date: truncated to the second, the entry would live 2–3 s and cost one more GET per colo inside `headTtl`, R-r1.) The isolate memo expires with the entry (its age comes from the entry's read time), behind a single-flight. So a head is never older than `headTtl` + the read's own latency, whichever layer served it (M5). The cache is an optimisation, never needed for correctness (I-r4). R-r1 measured `caches.default` inside Durable Objects on custom domains and on `*.workers.dev` alike, shared by the namespace's DOs within one colo. Entries are keyed under a host the app does not own, scoped per app: `https://ember-replicas.invalid/<scope>/head`, objects under the same host by key, `<scope>` the id of `global:main` (R-r1: works on both hosts, scopes kept apart). The store is still separate per hostname the DO was reached through, so a shard served on two hostnames fills once per hostname per colo. Where it is off, reads cost one R2 GET per isolate per `headTtl` (§9). |
| D-r9 | **A switch is one applier call, re-validated after the fetch.** The target fetches every chunk and verifies the hashes. It then re-checks, synchronously, that its own lineage and mark still call for this snapshot (M3, seeded bug 24). It applies everything in **one** `_ember:replicaApply` call, the existing single-page path (`replica.ts:362`, `first` + `end`): one transaction, so a refused row aborts the whole switch (M8). In #220 a snapshot always fits one call (the size cap, D-r11). The paged switch for larger groups is part of follow-up F2. |
| D-r10 | **Catch-up is one transaction, coalesced.** A target that fetched several deltas drops the entries at or below its mark, keeps the last op per `(table, _id)` with that op's own seq, and applies them in one applier call. A row changed 50 times while the shard was idle is written once, and a trigger on a replicated table fires once per row per catch-up (m2, documented in contracts.md). |
| D-r11 | **The publisher is debounced and incremental.** A commit that logs a replicated change arms `global:main`'s alarm at `now + 1 s`, unless it is armed earlier. A publish turn writes one delta per touched group plus the head: **at most (groups touched + 1) class A operations, independent of the targets.** Past 64 deltas the publisher **merges** small deltas into one (O(delta bytes)). It snapshots a group only when the group is new, its set changed, an object is missing, the log has a gap, or its deltas outgrow half the snapshot (M6). A snapshot is read and written in one turn. A group above **20,000 rows or 32 MiB decoded** cannot be snapshotted that way, so in the pull layout a commit that would grow a group past that cap fails (Q6). Fuzzy multi-turn snapshots are part of follow-up F2. |
| D-r12 | **No crossing.** Pull is the only mode of the pull layout, so there is no threshold, no push epoch, and no old-target guard (D-56). With the push fast path (F1), the only crossing is up (push → pull, for a growing app), and pull stays pull (§7.2). |
| D-r13 | **A changed replicated set** publishes one snapshot per changed group: O(rows), with no transaction over target rows. A target applies only objects of the group its own manifest computes, so during a gradual deploy each side waits for a publisher on its own version (§8.1). |
| D-r14 | **A target restored behind is merely behind.** Its rows match its `(lineage, seq)`, so it pulls deltas or a snapshot like any lagging target (§8.3). |
| D-r15 | **Rollout.** Slices 1–2 are inert outside tests, behind a test-only build flag like catalog W24. From slice 3 on, a **new** environment starts in the pull layout (`ember deploy` provisions the bucket). An **existing** one moves with `ember replicas migrate --env <e> --yes` (§11.3): PITR bookmark, a short pause of replicated writes, the first lineage published and verified (counts and `DocSetHash` per group), resumable, downtime measured and recorded. Afterwards `ember deploy` refuses a runtime below the layout, and the publisher's log-gap check (seeded bug 19) makes an out-of-CLI rollback lose nothing (B1). |
| D-r16 | **Singleton guard (D16).** The pull path makes no RPC to `global:main`, `System` or `Auth`. In the pull layout, targets of replicated tables do not register with `global:main` at all (§14). |
| D-r17 | **The model** lands with this note in `docs/spikes/replicated-snapshots/` (a docs-only PR). Slice 1 moves it to `packages/runtime/test/replicated-model/` with its CI row and keeps every seeded bug (§12). *Done in slice 1: `job.ts` there splits it into CI jobs (Appendix C).* |
| D-r18 | **`EMBER_REPLICAS` is internal.** It is stripped from `ctx.env` for app and component code, like the runtime's other internal bindings. One `put` of `head.json` would rewrite every target's replicated tables, so no dependency's action may hold it (m6). |

## 1. Today

Numbers below are at 3f71e7aa.

- **Source.** A commit in `global:main` that changes a `.replicated()` table appends one log row per change in the same transaction (`logReplicated`, `replicated.ts:73-81`, called at `shard.ts:3533`). The alarm drains the log (`shard.ts:4470`; `drainReplicated` `:2534-2556`; `drainBroadcast` `replicated.ts:302-436`):
  - 50 targets per turn (`:285`, `:321`), 8 in flight (`:287`, `:425`);
  - up to 100 rows per call (`:281`);
  - one `_ember:replicaApply` RPC per batch per target (`shard.ts:2542`).
- **Targets.** `_ember_bcast_targets` holds one row per receiving shard (`replicated.ts:52-55`). `nextBroadcastAt` (`:196-199`) and the GC's `MIN(scan_seq)` (`:431`) scan it every turn. With no row, the GC deletes the whole log (`:431-433`). Catalog §8 prices the table at ≈ 150 B per target, which reaches `global:main`'s 7 GB alert at ≈ 46M receiving shards.
- **Deploys and restores.** A deploy that changes `replicatedVersion` marks every catalog row for a snapshot in one transaction at boot (`syncBroadcastTargets`, `replicated.ts:143-170`, from `catalogBoot` `shard.ts:1782-1806`). A restore of `global:main` does the same (`resyncAllTargets`, `replicated.ts:173-184`, from `shard.ts:5923`). Snapshots go out in 200-row pages per target (`replicated.ts:356-359`).
- **Target side.**
  - Reads are local and synchronous.
  - The applier (`replica.ts:293-450`) keeps one `(source, seq, at, snapshot)` row per source in `_ember_replicas`. It skips rows at or below the mark, answers `resync` on a gap (`:430`), moves the mark only when rows were applied (`:446`), and finishes a resync by deleting rows no page carried.
  - `ctx.db.replicaStatus` reads that row (`readReplicaStatus`, `replica.ts:213-217`; engine `engine.ts:1145`).
  - Applier calls go through the shard's group-commit queue (`mutation`, `shard.ts:5408`; `enqueue`, `:3496`).
- **Estimate, not measured:** at ≈ 8 × 200 deliveries/s, one write reaches 100M shards in ≈ 17 h, a resync takes days, and the 100M-row `UPDATE` of a deploy cannot finish in one transaction. A target's freshness has no bound under load.

## 2. Goals and non-goals

- **Goals:**
  - the issue's acceptance criteria and #250's exit criterion (restated in §15, with how each is met);
  - no singleton RPC on the pull path;
  - existing environments migrate with one explicit, verified step;
  - the two existing test files pass unchanged.
- **Non-goals:**
  - the push fast path (follow-up F1, §7);
  - replicated groups above the one-turn snapshot cap (follow-up F2, Q6);
  - the L3 Auth replicas (point-to-point, one org shard per change: push is right there, §10.3);
  - projections (#249, §10.4);
  - consistency across targets (still eventual, ordered per target).

## 3. Model of the protocol, in words

- **Source state** (`global:main`, durable unless noted):
  - the tables and the log;
  - `_ember_bcast_meta` rows: `pub_tl` (lineage), `pub_intent`, `pub_layout` (the pull layout marker, §11), `rep_paused` (the migration's write pause);
  - `_ember_rep_groups(g, kinds, set_hash, seq, base, last_at)`, the version of each group;
  - an object ledger `_ember_rep_objects(key, g, kind, tl, from_seq, to_seq, bytes, sha256, created_at, unref_at)`;
  - volatile: `boot` (a random id per incarnation), `booted` (lineage checked and fenced since this incarnation started), and `etag` (the head's, as last read or written).
- **R2 state:** `head.json` and immutable objects. No key is ever written twice (I-r1: the boot id is in every object key).
- **Target state:**
  - the replica tables;
  - `_ember_replicas('global:main')`, today's mark `seq`;
  - a new row in the same table, `source = 'global:main#pull'`, whose `snapshot` column holds `{tl, g, checkedAt}` as JSON. This means no DDL change to a system table every shard has. `readReplicaStatus` reads only the `'global:main'` row, so `replicaStatus` is unaffected.
- **Version order:** `(tl, seq)`. Two versions are comparable only within one lineage. A target never decides that a different lineage is "older" from a cached head (§6.2).

## 4. Publishing

### 4.1 The head

```json
{ "v": 1, "tl": [7, "9f2c…"], "seq": 18422, "at": 1765200000000, "put": "b41e…:12",
  "groups": {
    "<g>": { "set": "<replicatedVersion of the group's tables>", "kinds": ["org", "team"], "seq": 18311,
             "base": 18000, "snap": { "seq": 18000, "rows": 1204, "chunks": [{ "key": "…/0.ndjson.gz", "bytes": 81233, "sha256": "…" }] },
             "deltas": [{ "from": 18000, "to": 18311, "at": 1765199990000, "key": "…", "bytes": 2210, "sha256": "…" }, …],
             "retainFrom": 17400, "older": [ …deltas from retainFrom to base… ] } } }
```

- There is one head per environment. With delta merging (§4.3) it holds ≤ 64 deltas per group, typically a few KiB.
- `kinds` lets a target find its group without hashing other groups' manifests. The target still checks `g` against its own manifest (§6.2). The bucket's readers therefore see the kind names (n2): the bucket is private and its readers are the runtime (D-r18).
- **Versions:**
  - a group's `seq` is the seq of the last row the group has published (D-r5);
  - its deltas chain `from` the previous group `seq`;
  - `snap.seq` = `base` = the group's last row seq when the snapshot was read;
  - the head's top-level `seq` is the publish cut, which is what `intent` bounds (§5.1).
- **Written with a compare-and-swap** (`put(head, { onlyIf: { etagMatches } })`) on the etag `global:main` last read or wrote. R2's etag is the body's MD5, so the CAS is only as good as the body's uniqueness: **`put` is the boot id plus a counter, fresh on every head PUT**. Without it, a head rebuilt byte for byte (the same snapshot after a restore) lets a zombie's CAS pass (seeded bug 21).
- A failed CAS means another writer exists: an earlier incarnation's PUT in flight that landed before the fence, or a second instance during a platform failover. `global:main` drops `booted` and re-runs the boot check and its fence (§5.1).

### 4.2 Objects

- **Rows** are NDJSON lines:
  - an upsert is `{"t":"<table>","id":"<_id>","op":"upsert","doc":{…}}`, with `doc` as `replicatedSnapshot` gives it (`replica.ts:180-196`, with `_id` and `_creationTime`);
  - a delete is `{"t","id","op":"delete"}`;
  - deltas are in seq order, with `"s":<seq>` on every line.

  The encoding is `wire.ts`'s `stringify` (the log's own, `replicated.ts:77`), so bytes, ids and numbers round-trip as today's RPC payload does.
- **Chunks:** ≤ 8 MiB decoded or 20,000 rows, gzipped with `CompressionStream`. One object per chunk keeps every PUT under the Worker's memory and the 5 GiB single-PUT limit, with a wide margin.
- **Integrity:** the head carries each object's SHA-256. A target verifies before applying and treats a mismatch as a missing object (§6.5).
- **Keys** contain `g`, the lineage, the publisher's boot id and seqs, never a kind name. Two incarnations of `global:main` never write the same key, even when a crash between the object PUTs and the head PUT is followed by a restore below `intent` (m7). The Cache API's long-lived entries for immutable objects (§6.3) therefore never serve other bytes under a key.
- **The form of a key** is in one place, `packages/server/src/replica-keys.ts`: the runtime writes with its functions, and `ember destroy` empties the bucket only when `isReplicaKey` knows every key in it (#375, contracts.md). A new kind of object gets its line there, and a form that was released stays.

### 4.3 The publish turn, compaction and retention

A publish turn runs in `global:main`'s alarm, after the boot check and its fence, in this order:
1. **Intent.** Read `cut = currentSeq()`. Commit `pub_intent = cut` (one meta row) before any PUT (D-r3).
2. **Gap check (B1).** The log must still hold every seq in `(head.seq, cut]`: `MIN(seq)` of the log ≤ `head.seq + 1`, or the range is empty. A gap means something other than this publisher collected the log. Pre-#220 code after an out-of-CLI rollback is one example: its GC finds no push row and deletes the whole log (`replicated.ts:431-433`). On a gap, every group gets a snapshot **in the same lineage**: its rows are read from the tables, not the log, so nothing is lost (seeded bug 19 skips the check and publishes deltas with rows missing).
3. **Deltas.** Read the log `(head.seq, cut]` (one indexed range read) and split it by group (`receivesReplicated`, `replica.ts:144-146`). PUT one delta per group that has rows, `from` the group's `seq` `to` its last row's seq. A group with no rows keeps its entry and its version.
4. **Snapshots when needed:**
   - a group not in the head;
   - a group whose `set` hash changed (§8.1);
   - a group whose named object is missing (repair, §5.3);
   - a gap (step 2);
   - or the deltas since `base` are larger than half the snapshot (min 256 KiB).

   A snapshot is read in one synchronous pass and written in the same turn. The cap of D-r11 keeps it within one turn's memory.
5. **Merging.** A group with more than 64 deltas gets one merged delta in their place, covering the oldest ones: the last op per row with its own seq, O(delta bytes). This replaces revision 1's count-triggered re-snapshot, which would have rewritten a 1M-row group every minute under sustained writes (M6).
6. **Head** CAS PUT (with a fresh `put`). Objects the new head no longer names get `unref_at = now` in the ledger.
7. **GC.** Delete objects whose `unref_at` is older than `grace` (default 1 h; `delete` is free in R2). A target that read an older head and fetches a collected object retries from a fresh head (§6.5). Grace makes that rare, but it does not make it safe: the model collects with no grace at all.

**Retention.**
- The head keeps the deltas between the previous snapshot's base and the current one as `older`, so a target one compaction behind catches up with deltas instead of a full snapshot.
- **The log** is collected up to the published `head.seq`, and only after the boot check in the same incarnation. A restored `global:main` must not trust the head's seq to collect its own log (found by the model in revision 1, §12).

**Debounce and cost per write.** A burst of writes within the 1 s window costs one turn. Per turn:
- **Rows written:** 1 meta row, the touched groups' version rows, and the ledger rows of the objects written and unreferenced (n1).
- **Reads:** 1 log range read.
- **R2:** `t + 1` class A PUTs (`t` groups touched, usually 1).

All of it is independent of the number of targets (criterion 1, #250's exit criterion, §15).

### 4.4 Large groups (follow-up F2)

In #220 a group's snapshot is read in one turn, so a group is capped (D-r11, Q6). Follow-up F2 lifts the cap with two pieces of work, designed here because the model checks them (facet `fuzzy`).

**Fuzzy snapshots.**
- At `c0 = currentSeq()`, the publisher starts walking the group's tables in creation order (`replicatedSnapshot`'s order, made resumable by a keyset cursor on `(by_creation_time, _id)`), one chunk per turn, while writes continue.
- **The group's deltas keep publishing on its old entry meanwhile** (M2). Freezing the entry during a 50-turn walk would break the freshness bound on every compaction of a large group.
- When the walk ends at `c1`, the snapshot and its **closing delta** `(c0, c1]` are one unit: the head names the snapshot with `closedAt: c1` and that delta.
- A target applies the chunks **and** the closing delta together and sets its mark to the group's version at `c1`. Chunks read across `(c0, c1]` mix row versions from different commits; replaying every log entry of the window over them gives the state at `c1`. Applying the chunks alone as `ready` at `c0` would show a torn transaction (M1, seeded bug 26).
- The log keeps `(c0, c1]` until the unit is published.

**Paged switches** (above 32 MiB decoded).
- The chunks are applied one call at a time under `syncing`, which stays until the closing delta is applied.
- The applier refuses a non-first page whose snapshot id differs from the one in progress (today it clears the seen set and continues, `replica.ts:363-366`).

## 5. Lineage, restores of `global:main`, and losses

### 5.1 The boot check and the fence

At boot, and after a failed head CAS, `global:main` reads `head.json` directly from R2, uncached, before it publishes, collects its log or answers anything, and decides:

| Head | Decision |
|---|---|
| absent | new lineage |
| names another lineage than `pub_tl` | new lineage |
| same lineage, `seq > pub_intent` | new lineage (the head comes from a future this database does not have) |
| same lineage, `seq ≤ pub_intent` | keep the lineage |

Then, **the fence**:
- `global:main` rewrites the head it read, under CAS on that read's etag, with a fresh `put` stamp (or with the first head of the new lineage).
- On a CAS failure, the head changed between the read and the fence, so it reads and decides again.
- It is booted only once a fence has succeeded.
- After a later CAS failure, it re-runs the whole check. As a defence in depth, that check compares the head with the `intent` recorded at its last successful fence, not with its current `intent`, which already counts its own unpublished attempts.

**Why it is enough.**
- `intent` is committed before every head PUT, and only with values ≤ the log's seq at that moment. So in any restored database `intent ≤ seq_at_restore_point`, and every seq ≤ `intent` names the same log rows in the restored database as in the one that published it.
- Within a lineage, the head's seq never decreases (I-r3). So a head whose seq is ≤ the restored `intent` proves that nothing beyond `intent` ever left; a higher one proves the opposite.
- **What the read alone cannot see** is a head PUT that an earlier incarnation already sent and R2 applies after the read. One example is the alarm of the instance a PITR restore aborts, awaiting `put(head)`. The fence closes that window: the in-flight PUT is a CAS on an etag the fence has replaced, and the stamp makes the new etag differ even when the bytes would otherwise recur.
- The reviewer reproduced the scenario with the fence removed (seeded bug 20). The head `(L, 1)` names row `a`, written by the zombie after the restored `global:main` had kept `L` and written `b` at seq 1. That gives two histories under one lineage, permanently.
- The restore needs no signal: a `restoreFinish` that never ran, a restore by hand, or a platform rollback are all caught at the next boot.

**A new lineage:**
- has `gen = max(head.gen, pub_tl.gen) + 1` and a fresh random nonce;
- resets `intent`;
- forces a snapshot of every group.

**A free detector.** An **uncached** head of the target's own lineage below the target's mark can only come from a split history. Targets count it and report it through `onError`.

**Cost:** one uncached class B GET and one class A PUT per `global:main` boot.

### 5.2 What targets see

A target holding the old lineage sees a head of another lineage and loads its group's snapshot (§6.2). Its rows from the abandoned writes disappear in that switch, exactly as a push resync removes them today.

A target never applies a delta of a lineage it does not hold. Seeded bug 6 is the issue's "rv ahead → resync" rule alone: a target at old seq 150 and a new head at 160 would apply 151–160 on top of rows that no longer exist.

### 5.3 R2 losses

- **Head lost:** treated as "absent", so a new lineage starts. Keeping the lineage is unsafe when a restore also happened (seeded bug 5: two histories under one name), and `global:main` cannot tell, so every target reloads a snapshot. This is rare and loud: `global:main` logs it through `onError`.
- **Object lost** (named by the head):
  - the publisher HEADs every object the head names at boot and hourly (≤ 65 class B per group per hour);
  - on a miss, it forces a snapshot of that group in the same lineage (seeded bug 13 removes the repair, and targets never converge);
  - targets meanwhile keep their copy and retry with backoff (§6.5).
- **Bucket deleted or unbound:**
  - the publisher fails its PUTs, logs once per boot, keeps the log (bounded by the existing 10 GB alert) and retries with backoff;
  - targets keep their copies and report `ready` with an old `seq`;
  - re-binding the bucket starts a new lineage (head absent).
- **Orphans** (objects a restored `global:main`'s ledger forgot) cost storage only. A sweep is follow-up F7.

### 5.4 What a restore of `global:main` no longer needs

In the pull layout, `resyncAllTargets` in `restoreFinish` (`shard.ts:5923`) does nothing:
- the boot check already starts a new lineage when one is needed;
- a restore whose point is after the last publish changes nothing, because targets hold a prefix of the restored log.

Catalog C10's resync epoch and V13's `bcast_floor` keep serving environments still on push (§10.2).

## 6. Pulling

### 6.1 When

- **Boot:** the first request after the target's Durable Object starts begins a check. Cold DOs are frequent (an idle shard is evicted within minutes), so "boot" covers most occasionally used shards.
- **Then:** a request arriving `staleness` or more after the last completed check begins one. There is one check at a time per object (single-flight); requests arriving meanwhile join its wait.
- **Live subscriptions (D-55):**
  - While the shard holds at least one live subscription whose read set includes a `.replicated()` table it receives, it keeps an alarm at the last check + `staleness`. The engine already records read sets, so this is exact.
  - A check that finds new rows applies them, and the subscriptions see ordinary `RowChange`s, as they do with today's push.
  - The alarm is disarmed when the last such subscription closes or the shard hibernates with none left. Hibernated WebSocket subscriptions still count, because their subscriptions are restored from storage.
  - A new instance (after an eviction) does not know this time until a request makes its puller, and no instance knows it while a check runs. Until the check ends, with such a subscription, `armAlarm` only moves the stored alarm earlier: it never postpones or deletes it (#482). The boot reads the stored alarm once for this. An alarm turn's own arm is not held back, because the alarm that woke it is spent.
  - Shards with live subscriptions to other tables only, and idle shards, are not woken.
  - Cost: ≈ 3,456 wake-ups per such shard per day, ≈ $0.57/day per 1,000 such shards with duration (§9). An opt-out `.replicated({ live: false })` is follow-up F5.
- **The wait:**
  - The triggering request, and those that joined, wait up to `waitMs` for the head read and, when behind, the fetch and the apply.
  - A switch past `waitMs` keeps running in the background; the request runs on the copy it has.
  - The wait happens in the request's entry, before the engine runs anything, so there is no I/O inside a mutation (D6). An alarm-triggered check has no request to hold.
- **Kinds that receive nothing** (`kindReceivesReplicated` false) never check; `global:main` itself never checks.

### 6.2 The decision

The target finds its group (the head's `kinds`, then `g` recomputed from its own manifest), then acts on the group's entry:

| Head (for its group) | Target holds | Action |
|---|---|---|
| no entry for its `g` | anything | wait: the publisher runs another version (§8.1) |
| lineage = its own, group `seq` = its mark | — | current; record `checkedAt` |
| lineage = its own, mark in `[retainFrom, seq)` | — | fetch and apply the deltas after the mark |
| lineage = its own, mark < `retainFrom` | — | snapshot, then deltas |
| other lineage, read **uncached** | — | snapshot, then deltas |
| other lineage with a lower `gen`, read **from cache** | — | stale cache: re-read uncached once, then act on what R2 says |
| same lineage, mark > group `seq`, cached **or not** | — | stale: nothing to do (heads never move back within a lineage, I-r3); uncached: count it (§5.1's detector) |
| none (no head yet) | — | wait; `replicaStatus` stays `pending` for a new shard |

**Notes on the table:**
- R2 is authoritative for lineages. The rule that ignores a cached head of a lower `gen` never ignores an uncached one (seeded bug 18 removes it, and the target moves back to an older version). So a lineage legitimately started below the target's after an R2 head loss is still adopted.
- Within a lineage nothing moves the mark back. "Ahead → resync", the issue's rule, is not used: with any second delivery path (follow-up F1's push), a head read before a push lands puts the target ahead legitimately. Resyncing it regresses it (seeded bug 15 together with 24; bug 15 alone is masked by D-r9's re-validation).

### 6.3 Applying deltas

All fetched deltas are applied in **one** `_ember:replicaApply` call, run locally (`this.mutation(target, REPLICA_APPLY_FN, …)` as the drain's RPC does today, `shard.ts:2541-2542`, but in-process). That call has:
- `prev` = the target's own mark;
- the entries at or below the mark dropped first;
- the rest coalesced to the last op per `(table, _id)`, each with its own seq (D-r10).

The applier's rules are unchanged:
- rows at or below the mark are skipped;
- the mark moves in the same transaction;
- triggers fire;
- reactivity sees ordinary `RowChange`s.

One catch-up is bounded by `atomicBytes` (32 MiB decoded). Past that, deltas are applied in consecutive calls, each its own transaction, in order: each leaves the target at a state of the source.

Immutable objects (deltas and snapshot chunks) are cached in the Cache API under their key with a long TTL. A colo's targets then fetch a delta from R2 once.

### 6.4 Applying a snapshot (the switch)

1. **Fetch.** Fetch every chunk and verify its hash.
2. **Re-validate** (M3), synchronously, right before applying:
   - the switch still makes sense: the target's lineage differs from the snapshot's, or its mark is below the snapshot's seq;
   - otherwise drop the snapshot and apply only the deltas past the mark.

   This matters with any second delivery path. With follow-up F1's push, a push can land during the fetch and move the mark past the snapshot's seq; applying the snapshot would then set the mark back and rewrite rows to an older state (seeded bug 24). As a defence in depth, the snapshot's `end` carries `pull: { tl, g }`, and the applier refuses an `end` whose cut is below the current mark of the same lineage.
3. **Apply in one call:** the existing single-page path (`replica.ts:362`: `first` and `end` together, with every row), followed by the deltas past the snapshot in the same call's transaction. This is one transaction through the queue, so:
   - a refused row (a document the target's schema refuses, an `ownId` failure) aborts the whole switch, and the target keeps its old copy;
   - readers see the old copy or the new one.

   Revision 1 fed pages through the group-commit queue. Pages landed in separate `commitBatch` transactions (`shard.ts:3496-3520`), and a failing page still let `end` delete rows it never carried (M8).
4. **Record the pull row.** The `end` writes the `global:main#pull` row in the same transaction as the mark. It sits inside `snapshot`, which the applier's validator takes as `v.any()` (`replica.ts:455-456`), so the wire is unchanged. A target never holds rows of one lineage under the record of another.

A snapshot fits one call because of the size cap (D-r11). Paged switches are part of follow-up F2 (§4.4).

### 6.5 Failures on the target

| Failure | Behaviour |
|---|---|
| head GET fails or times out | keep the copy; the next request or alarm after `min(staleness, backoff)` retries (backoff 1 s → 60 s) |
| an object is missing (collected after the head was read, or lost), or its hash differs | abandon this catch-up (deltas already applied stay, each was a prefix); re-read the head uncached at the next check; the publisher repairs a lost object within the hour (§5.3) |
| the applier throws (a malformed row, a set mismatch the group check missed) | the call rolls back entirely; back off; log once per boot through `onError`; a switch waits up to an hour and the shard is listed (Appendix D, #812) |
| the object is evicted or killed mid-switch | the switch never committed; the next instance finds its trace, counts it as a failure and waits as above (Appendix D, #812) |
| the object is reset while others of its isolate wait for its read or its switch | it runs nothing any more, so what it shares never settles: each of the others waits by a timer of its own and goes on without it (Appendix D) |
| restored behind | an older `(tl, seq)` with matching rows: §8.3 |

### 6.6 `replicaStatus`

The type and states are unchanged (`replica.ts:199-210`):
- `pending`: no `_ember_replicas('global:main')` row, so no copy is loaded yet;
- `syncing`: never seen in the pull layout of #220, since every switch is one transaction;
- `ready`, `off`, `source`.

`seq` is the log seq of the last change applied, as today, so "sees the write and reports it" (criterion 2) is `seq ≥` the write's seq. `updatedAt` is the time of the last apply, as today. A `ready` target is as fresh as its last check. Exposing that check's time (`checkedAt`) is public API beyond the issue and no criterion needs it: follow-up F3.

### 6.7 The freshness bound

The terms, with defaults:
- **`D`** = debounce, 1 s.
- **`A`** = the alarm's lateness budget, 2 s. The publish alarm shares `global:main`'s alarm with jobs and the catalog.
- **`P`** = the publish turn's tail, 2 s: the snapshot-free case, with a delta PUT and a head CAS PUT at p99.
- **`H`** = `headTtl`, 3 s. Since D-r8 this is the age of the head itself, whichever layer served it.
- **`S`** = `staleness`, 25 s.

A write committed at `w` is in a published head by `w + D + A + P`. A shard depends on its last check before time `r`. That check started no earlier than `r − S`, when the shard is active or holds a live replicated subscription. It read a head no older than `H`. So:

**every request starting at or after `w + S + H + D + A + P` = `w + 33 s` sees the write, provided the check it depends on completed within `waitMs`.**

The 2 s left under criterion 2's 35 s is slack for R2's tail beyond p99. "Active" in the criterion means a shard serving requests, or holding a live subscription that reads replicated data (D-55). The bound is per request, needs no minimum request rate, and is the same with follow-up F1's push.

Revision 1's 35 s had no slack and missed several terms:
- a memo over a cache entry, which could be `2H` old;
- late cache fills;
- alarm lateness;
- the PUTs' tail;
- a group frozen during a fuzzy walk;
- push-mode targets waiting for a second check (M5).

A check that misses `waitMs` (a slow R2 read, a large catch-up) delays visibility to the first request after it completes. R-r2 reports p99 and max under a concurrent publisher load.

## 7. The push fast path (follow-up F1)

Not in #220 (D-r6). It is designed here because the core must not preclude it and because the model checks it: facets `push`, `pushRestore`, `switch` and `crossing`. It would keep small apps at today's latency, which the issue's proposal mentions and no criterion measures.

### 7.1 Push mode (fewer than `pushTargets` receiving shards, default 1,000)

- **Registration.** Targets register as today (`registerShard`, `shard.ts:2252-2267`; in the `buckets` layout, `announceTarget`, catalog §8). A new row starts with `snapshot = 1`, which now means "mark unknown": the drain sends it nothing until the target, after its first pull, announces `(tl, g, seq)`.
- **Announcements.** `global:main` refuses an announcement whose lineage is not its own (review seed 201, here bug 22: masked by the next rule, caught together with bug 27).
- **Delivery.** The drain sends deltas `(last_seq, group seq]`, capped at what the head names (I-r2), never a snapshot.
  - Every push carries the lineage, and a target whose `global:main#pull` row names another lineage answers `resync` (m1, seeded bug 27). Without it, a target restored into an older lineage, or a push in flight from a replaced instance, applies another history's rows.
  - A target whose `last_seq` is below the collected log, or that answers `resync`, gets `snapshot = 1` again and pulls (seeded bug 16 sends across the collected gap with the stale `prev`).
- **Re-announcement** (M4). A target re-announces when its applier answered `resync` to a push, or when a check finds a lag in deltas published more than a grace (2 s, the delta's `at`) earlier, because push stopped serving it. Revision 1 announced once per key, so a target that fell out of push stayed out (seeded bug 23, invariant I4). An announcement is one RPC to `global:main`, rate-limited to one per `staleness` per target and bounded by `pushTargets`.
- **Catch-up.** A push-mode target acts on any lag at its first check, like a pull-only one, and fetching a delta push also delivers is harmless (the mark skips it). Revision 1 waited for a second check, which put push-mode freshness at ≈ 65 s (M4).
- **Two delivery paths, one mark.** Push and pull call the same applier under the same source and mark. Deltas from either are contiguous (`prev` ≤ mark), and snapshots come only from pull.

### 7.2 Crossing up only

When an announcement or registration would make the row count reach `pushTargets`, `global:main`:
1. waits for the drain in flight (`bcastDraining`);
2. commits `pub_mode = 'pull'`;
3. publishes a head with `mode: "pull"`;
4. deletes `_ember_bcast_targets` in pages of 10,000 rows per alarm turn.

Nothing is lost or duplicated, because pull alone converges every target (I2) and both paths apply through one mark. **Pull stays pull** (D-56): there is no crossing down, so there is no push epoch, and a new lineage alone changes the announcement key.

## 8. Deploys and restores

### 8.1 A changed replicated set

- **On `global:main`.** Its boot sees `replicatedVersion` changed (today's check, `replicated.ts:155-156`). In the pull layout it records the version and nothing else. The next publish snapshots every group whose `set` hash changed and drops groups that receive nothing.
  - **Cost:** O(rows of the changed groups) reads and chunk PUTs. No target row is touched, because none exists.
- **On a target.** Its own migration rebuilds an incompatible copy empty and clears its mark (contracts.md "Replicated tables", Migrations), so its next check loads the new group's snapshot. A compatible change keeps the rows, and the switch rewrites the copy.
- **Gradual deploys.** A target applies only a group whose `g` it computes from its own manifest. A target on a version `global:main` does not run finds no entry for its `g` and keeps its copy (no regression, no mixing) until both run the same version; then it switches. Seeded bug 12 (a changed set reusing the old snapshot) is caught by the target's set check.

### 8.2 `global:main` restored

See §5. In short, the boot check compares R2's head with the restored `intent` and fences it:
- when anything past `intent` had left, a new lineage starts and every target switches to its snapshot at its next check;
- when nothing had, nothing changes.

Targets that are "ahead" are handled by the lineage, not by comparing seqs.

### 8.3 A target restored

Its rows and mark roll back together, so it holds an older version of one lineage and catches up by deltas or a snapshot, like any lagging target. If the restore point predates a set change, the post-restore migration rebuilds the copy empty (§8.1). In the pull layout, today's re-registration with `resync` after a target restore (`shard.ts:5924`) is skipped.

### 8.4 Admin resync

`POST /api/_ember/replicas/resync`:
- `{ all: true }` starts a new lineage and answers `targets: null` (unknown) in the pull layout (#811). It is what a restore of `global:main` starts, so a target needs nothing new for it: at its next check it loads the snapshot in place of its copy, whatever its mark, and records the lineage in the same transaction, so it does that once. A snapshot in the same lineage, as before #811, is only read by a target whose mark the head's deltas do not reach. On disk before the answer: a stopped object does it at its next turn. Refused while a group is above the cap (it would be in no head of the new lineage). Cost: in each target one load of the snapshot, as in "Deploy: pull" (§9), with every row of it written. After a resync, a restore of `global:main` to a point where `ember replicas migrate` had it paused keeps the pause until a verify and a resume: `rep_verified` names the lineage from before the resync (§11.3 step 6);
- `{ shard }` answers `NotSupported` in the pull layout, since targets are not enumerable there. A per-target resync through the target's own RPC is follow-up F6.

## 9. Costs

**These are estimates, not measurements** (the R-r* runs measure them).

**Prices:**
- R2: class A $4.50/M, class B $0.36/M, storage $0.015/GB-month, egress free;
- Cache API: free;
- DO: requests $0.15/M, rows written $1/M, duration $12.50/M GB-s.

**Scenario:**
- flags: 100 replicated writes a day to 20 distinct rows;
- 10% of receiving shards are active on a given day, each serving requests for 2 h;
- `S` = 25 s, so 288 checks per active target per 2 h.

| Per day | 10k targets | 1M targets | 100M targets |
|---|---|---|---|
| **Push today:** RPCs to targets (100 writes × N) | 1M ($0.15) | 100M ($15) | 10B ($1,500); ≈ 1,700 h of drain: cannot keep up |
| Push today: rows written on targets | 1M ($1) | 100M ($100) | 10B ($10,000) |
| Push today: `global:main` CPU (≈ 0.5 ms per delivery) | ≈ 8 min | ≈ 14 h | ≈ 58 days |
| **Pull:** `global:main` class A (≤ 100 publishes × 2 PUTs, + merges, + one fence per boot) | ≈ 200 ($0.001) | same | same |
| Pull: head GETs, Cache API working (≤ colos with active targets × 28,800) | ≤ 50 colos: 1.4M ($0.52) | ≤ 300 colos: 8.6M ($3.1) | ≤ 300 colos: 8.6M ($3.1) |
| Pull: head GETs, isolate memo only (≤ min(isolates × 2,400, active targets × 288); R-r1 measured ≈ 0.5 isolates per active DO, so the second term binds) (m3) | 1k active: ≤ 288k ($0.10) | 100k: ≤ 28.8M ($10) | 10M: ≤ 2.9B ($1,040): **needs the Cache API**, which DOs have (R-r1) |
| Pull: delta GETs (each active target fetches ≤ 100 deltas; with the Cache API, once per colo) | ≤ 100k ($0.04) | ≤ 10M ($3.6) | ≤ 1B ($360); with the Cache API ≈ 30k |
| Pull: rows written on active targets (≤ 20 coalesced rows each) | 20k ($0.02) | 2M ($2) | 200M ($200) |
| Pull: idle targets with no live replicated subscription | 0 | 0 | 0 |
| **Live-subscription alarms (D-55):** per 1,000 shards holding one, 3,456 wake-ups each (≈ 10 ms of duration at 128 MB) | 3.5M requests ($0.52) + ≈ 4,400 GB-s ($0.05) | linear in such shards, not in targets | same |
| **Deploy changing the set:** push today | 1 txn over 10k rows + 10k snapshot deliveries | 1M | 100M-row txn: cannot finish |
| Deploy: pull | O(rows) on `global:main`; each target loads one snapshot at its next activity | same | same |

- **DO time on targets.** A check is a memo or Cache API read (≈ 1 ms wall, ≪ 1 ms CPU) once per `staleness` per active shard, folded into a request that was running anyway, so it adds no DO request. Catch-ups take a few ms. Only the D-55 alarms add requests, and only for shards that show replicated data live: at 30 s, the reviewer's estimate is ≈ $0.43/day per 1,000; at 25 s it is $0.52 plus ≈ $0.05 of duration.
- **Storage.** A snapshot per group, plus ≤ its size in deltas, plus the grace window: kilobytes for flags-sized data.
- **The criterion "100 head reads from one colo within the TTL cause ≤ 1 R2 GET"** has two conditions:
  - It holds where `caches.default` works for the target's Durable Object. **R-r1: it does, on a custom domain and on `*.workers.dev`, per colo** (every DO of the namespace in the colo sees the entry; DOs in other colos and the Worker entry do not). Within one isolate it holds everywhere (single-flight + memo).
  - **`caches.default` does not coalesce concurrent misses.** Concurrent reads in several isolates of one colo while no entry is cached (right after it expires, or before the first fill lands) each go to R2. So the criterion holds for reads staggered after the first fill, and for a burst it holds per isolate (m3; Q5).
- **Measured (R-r1, [`replicated-rr1.md`](../spikes/remote/replicated-rr1.md)):** 100 DOs on 88 isolates in three US colos.
  - Staggered over ≈ 2.4 s: per colo, 1 GET for the fill plus 0–4 for reads that started during it (fill 40–220 ms), then **0 GETs** for the rest of `headTtl` in 30 of 30 colo-rounds, with `Expires` rounded up (D-r8). With `Expires` truncated, 3 of 30 colo-rounds paid one more GET 2.1–2.3 s after the fill.
  - A true burst (100 reads within ≈ 50 ms): 88 GETs, **1 per isolate**, the same with and without the Cache API.
  - Slice 2's fixed key (`https://ember-replicas.invalid/<scope>/head`): the same per-colo behaviour on both hosts (0 GETs after the fill in 10 of 10 rounds, 425 of 500 reads served by the cache), two scopes kept apart; entries put through one hostname are not seen through another, even by the same DO.
  - 1,000 idle-then-active DOs: 444–498 isolates, so the memo-only cost is ≈ 0.5 GETs per active DO when they all read within one `headTtl`.
- **No fallback is needed.** The Worker-entry fallback (F11, #347) was for a DO without the Cache API; R-r1 found none.

## 10. Relations

### 10.1 Security and tenancy

- **Groups.** A shard reads only its own group's objects, and a group's objects hold only the tables every kind of that group receives (D-r5). `to` is enforced by construction, not by filtering on the target.
- **The bucket** is separate from `EMBER_FILES` on purpose: an operator may give the files bucket a public domain, and the files code presigns URLs by key (`files.ts`). `EMBER_REPLICAS`:
  - gets no public domain, no `r2.dev` access and no CORS from `ember deploy`;
  - is never presigned. The publisher's keys are in its ledger, so nothing lists them. Since #812 the admin status and `global:main`'s hourly turn list one prefix, `rep/v1/failed/`;
  - holds the rows of the replicated tables, and since #812 one object for each shard that cannot apply them: the shard's name (so its key: a tenant, a user), and its error. The error's text is stored only when it is the runtime's own; a trigger's may hold data of the shard's other tables, so only its code is;
  - **is stripped from `ctx.env`** for app and component code (D-r18). `checkedEnv` passes undeclared bindings through today (`packages/server/src/components.ts:403-404`), and a component's action holding it could rewrite every target's replicated tables with one PUT of a self-consistent head (m6). Signing the head with a key only the runtime holds is follow-up F4.
- **Integrity.** The head carries a SHA-256 per object (§4.2). The head itself is trusted as the bucket is.
- **`.e2ee()` + `.replicated()`** stays refused at schema time (`schema.ts:361`): an envelope is bound to the shard it was written in. Nothing changes, and the objects hold the same plaintext today's RPC payloads carry. A bucket reader sees what `global:main`'s storage already holds.

### 10.2 #218's catalog

The pull layout needs no target list. So it removes what catalog §8 kept "until #220":
- the size bound V14 (≈ 46M receiving shards);
- the `targets-full` refusal;
- the per-write fan-out;
- the `replicationTargetAnnouncement` registrations.

**Shared:** the catalog still serves `ctx.shards` and the dashboard. C10's resync epoch and V13's `bcast_floor` remain for environments still on push.

**Done (slice 3, D-72):** catalog §8 is rewritten; #218's slice 5b′ was never built.

Catalog Q4 ("skip target seeding if #220 lands with the flip") is answered: an environment in the pull layout seeds no target.

### 10.3 Sharded Auth (#300, `auth-sharding.md` §6.5)

Auth replicas are point-to-point (one org shard per change, one source per org), so push is the right primitive, and this note leaves them to `replication.ts`. Nothing here touches the source family (`auth`, `auth:<k>`):
- The pull row uses the source key `global:main#pull`, which the family match (`sourceMatches`) never confuses with `auth:*`.
- The applier's new refusal of an `end` below the mark of the same pull lineage (§6.4) reads the pull row, which only `global:main`'s replicas have.

### 10.4 #249 projections

Projections are many → one (or one → one): every source shard pushes to its target, which is push's case. Reusing the publisher (§4) as a generic "publication", for a projection to every shard, is follow-up F8. Nothing is built for #249 now.

## 11. Compatibility and migration

### 11.1 App code and tests

- `.replicated({ to })`, `ReadOnlyTable`, local reads, ids, indexes and `ctx.db.replicaStatus` are unchanged (§6.6).
- One behaviour changes in the pull layout. A commit that grows a replicated group past the cap fails (D-r11, Q6), and the error is planned to be `LimitExceeded`. Its code and message go in contracts.md with slice 1.
- Freshness changes in the pull layout:
  - for small apps: from push's seconds to ≤ 33 s (D-r6; F1 restores seconds if it is built);
  - for large apps: from unbounded to ≤ 33 s.
- **`packages/flags`' workerd tests and `examples/files-auth-jobs/test/replicated.test.ts` run in both layouts** (F9, #345): a second Vitest project of each (`pull`) builds the same Worker with `__EMBER_REPLICAS_TEST__`, over the same `EMBER_REPLICAS` binding, which without the flag stays inert (push). The tests are the same; the pull project only takes the debounce and the staleness out through `replicasTest`, since their `settle()` loops expect push-speed delivery. What differs is the admin resync, which the pull layout answers as §8.4 says.
- `emberTest`'s `t.syncReplicas()` keeps its in-memory semantics. Slice 2 adds an internal pull variant for this repository's tests only.

### 11.2 Versions after the migration

- `ember deploy` refuses to deploy a runtime below the pull layout to an environment whose `global:main` reports `publish.layout` (the **layout floor**). The CLI reads it from the admin status before uploading. There is no `ember rollback`, so a rollback means redeploying an older CLI version or using the Cloudflare dashboard, and neither reads the floor.
- **An out-of-CLI rollback loses nothing:**
  - Pre-#220 code in `global:main` finds no push row, and its GC deletes the whole log (`replicated.ts:431-433`).
  - When the new code comes back, the publisher's gap check (§4.3, step 2) sees the log below `head.seq + 1` missing and snapshots every group in the same lineage from the tables.
  - Targets on pre-#220 code meanwhile keep their copies and receive nothing until the roll forward.
  - Without the gap check, the next delta would silently miss the rows written under the old code (B1, seeded bug 19, facet `crossing`).
- A gradual deploy (`--gradual`) of a runtime at or above the layout is ordinary: §8.1's group check keeps each side on its own version. `ember replicas migrate` refuses to run while a gradual split exists.

### 11.3 Existing environments: `ember replicas migrate --env <e> --yes` (D-56)

New environments with `.replicated()` tables get the bucket and the layout at creation (slice 3). An existing environment moves with one explicit step; per D-53 it may take a short planned downtime. The production apps are small, so the step is routine.

1. **Preconditions:**
   - the deployed runtime has pull support;
   - R2 is available to the token;
   - no gradual split;
   - every group is within the cap;
   - the deploy registry's plain lock is held.
2. **PITR bookmark** of `global:main`, recorded in the registry.
3. **Pause replicated writes.** `POST /api/_ember/replicas/migration { pause }` sets `rep_paused` in `global:main`'s meta. While it is set, a commit that writes a `.replicated()` table fails with `Unavailable` (a new `UnavailableReason`, `"maintenance"`, with `retryAfterMs`; `errors.ts:56`). Other writes and all reads continue. The pause is durable: a crash of the CLI leaves it set, and `--resume` clears it.
4. **Provision and deploy** with `EMBER_REPLICAS` bound, at 100%. `global:main`'s boot check finds no head and starts lineage 1. Its first publish writes a snapshot per group. The tables are paused, so the snapshot is exact.
5. **Verify.** `global:main` re-reads each group's objects from R2 and compares `{ rows, DocSetHash }` (`importer.ts:64`) with the source tables at `head.seq`. `POST /api/_ember/replicas/migration/verify` returns both per group. A mismatch stops the step with the pause still set; `--abort` or a retry follows.
6. **Commit the layout and resume.**
   - Write `pub_layout`.
   - Delete `_ember_bcast_targets` in pages, and stop the push drain.
   - Clear `rep_paused`.

   Every existing target holds push rows under `global:main` and no pull row. Its next check sees "another lineage" and switches to lineage 1's snapshot (§6.2): the same path as a restore of `global:main`, which is steady state.
7. **Record** `paused_at`, `resumed_at`, the refused write count and the verify result in the registry, and release the lock.

**Resumable.** Each step is idempotent on `(lineage, group)`. A re-run reads the registry and the admin status and continues from the first step not recorded.

**Abort before step 6.** Redeploy without the binding and clear the pause. Targets were never told about lineage 1, so nothing changes for them, and the bucket's objects are inert.

**Downtime.** With flags-sized groups (≤ 10k rows), the snapshot and re-hash take ≈ 1–3 s, plus one deploy (≈ 10–30 s). The replicated-write pause is ≈ 15–35 s; other writes and reads are not paused. Step 7 records the measured value, and contracts.md documents the procedure.

### 11.4 Public surface

Nothing changes for app code beyond §11.1. The operator and internal surface:

| # | Surface | Kind | Slice |
|---|---|---|---|
| 1 | R2 bucket `ember-<project>-<env>-replicas`, binding `EMBER_REPLICAS`, provisioned by `ember deploy` (new environments) and `ember replicas migrate` (existing ones) | deploy resource (Q2) | 3 |
| 2 | `ember replicas migrate --env <e> --yes [--resume \| --abort]`, and the layout floor in `ember deploy` | CLI | 3 |
| 3 | `POST /api/_ember/replicas/migration { pause \| resume }`, `POST …/migration/verify` | admin, `ADMIN_API_LEVEL` + 1 | 3 |
| 4 | `UnavailableReason` `"maintenance"` (replicated writes during the migration pause) | error data | 3 |
| 5 | `LimitExceeded` when a replicated group would pass the cap | error | 1 |
| 6 | `GET /api/_ember/replicas`, source `global:main`: additive `publish: { layout, lineage, seq, publishedAt, groups: [{ g, kinds, seq, base, deltas, bytes, rows }], lastError }`; `targets` empty and `targets: null` in resync answers in the pull layout | admin, `ADMIN_API_LEVEL` + 1 | 1, 3 |
| 7 | `ember deploy` / `ember dev` cost notes (`replicatedDeployNotes`, `replicatedWriteAdvice`, `replica.ts:464-504`): "each write costs one publish" in the pull layout | CLI text | 3 |
| 8 | runtime exports `syncBroadcastTargets`, `resyncAllTargets`, `BroadcastTargetRow` | unchanged signatures; push semantics; deprecated with catalog §15 row 50 | — |

Gone since revision 1:
- `EMBER_REPLICATED_PULL`, replaced by a test-only build flag;
- the protocol marker on `registerShard`/`announceTarget` (no mixed-version cutover);
- `ember.json` `replicated` keys (follow-up F10);
- `ReplicaStatus.checkedAt` (follow-up F3).

## 12. Model check

`packages/runtime/test/replicated-model/model.ts` (≈ 820 lines; a filter that names nothing fails). Run it with:

```
node --experimental-transform-types --no-warnings packages/runtime/test/replicated-model/model.ts [facet|bugN|maskedN] [ms]
bun run --cwd packages/runtime test:model:replicated <job>|all   # CI's jobs (job.ts), each under 2 minutes
```

The search is breadth-first and hash-compacted, like `packages/auth/test/refresh-model/check.ts`. It models the protocol, not the code. It checks the core of #220 and, under facets marked F1/F2, the follow-ups' designs, which constrain it.

**Actors:**
- **`global:main`:** table, log with GC, intent, lineage, at most one push row; checkpoint and restore of its durable state, with the restore signal kept or lost; eviction; one alarm of pre-#220 code.
- **R2:**
  - the head, written under CAS with stamps and fenced at boot;
  - a head PUT **in flight across a restore**;
  - immutable objects, collected with **no grace**;
  - loss of the head or of any named object.
- **The cache:** one colo cache entry (stale reads and late fills).
- **One target:**
  - a pull in three steps (check, fetch, apply), with pushes allowed between the fetch and the apply;
  - pushed deltas with lost acks;
  - announcements and re-announcements;
  - checkpoint and restore;
  - its own deploy.
- **A second set group**, which the target does not receive.

**Invariants:**
- **I1, no divergence:** every apply leaves the target holding a state its lineage had at that seq, in its own set version, checked against ghost copies.
- **I2, convergence:** from every reachable state, a fault-free schedule reaches the source's rows at the group's version.
- **I3, no regression:** never back within a lineage; to a lower `gen` only on an uncached read.
- **I4, push liveness (F1):** from the settled state, one more write reaches the target by push alone.

**Facets (bounds):**

| Facet | Bounds | Covers |
|---|---|---|
| `restore` | 2 writes, 1 restore, late cache fills, one head of GC grace | core |
| `steady` | 3 writes with deletes and writes to the other group, 1 eviction | core, M7 |
| `loss` | 2 writes, 1 restore, 1 loss | core |
| `zombie` | 2 writes, 1 restore, an in-flight head PUT | core, B2 |
| `crossing` | 2 writes, the crossing up, log GC, one alarm of pre-#220 code | core's gap check (B1), F1 |
| `deploy` | 2 writes, set change on either side first, 1 target restore | core, F1 |
| `push` | 3 writes, 1 restore | F1 |
| `pushRestore` | 3 writes with alternating keys, a restore of each side | F1, m1 |
| `switch` | 4 writes to one key, compaction at every delta | M3 |
| `fuzzy` | 3 writes with deletes, compaction at every delta, multi-turn snapshots | F2, M1, M2 |

**Not modelled:**
- time (§6.7's bound is argued and measured);
- the applier's transaction (M8 is a workerd test: a refused row aborts the whole switch, §16);
- paged switches (F2);
- more than one target (targets do not interact);
- the D-55 alarm (time).

**Results** (laptop, revision 2; revision 1's figures for comparison). Every facet is explored completely with no violation; every seeded bug yields a counterexample of an invariant it names; every masked seed holds. One run of everything takes ≈ 6 min (facets 132 s, bugs 99 s, masked seeds 129 s) under the heavy lock.

| Facet | Revision 1 | Revision 2 |
|---|---|---|
| `restore` | 21,340 states, 2.0 s | 18,162 states, 1.5 s |
| `steady` | 27,412, 2.2 s | 52,240, 3.7 s (second group) |
| `loss` | 122,471, 9.6 s | 98,161, 7.3 s |
| `zombie` | — | 35,237, 3.1 s |
| `crossing` | 32,653, 3.3 s (both crossings) | 21,819, 1.9 s (up only, pre-#220 code) |
| `deploy` | 81,107, 8.0 s | 111,663, 10.9 s |
| `push` | 277,267, 27.1 s | 395,679, 38.8 s (fetch/apply split, re-announcements) |
| `pushRestore` | — | 565,535, 62.8 s |
| `switch` | — | 4,393, 0.4 s |
| `fuzzy` | — | 18,222, 1.3 s |

| Seeded bug | Facet | Revision 1 | Revision 2 |
|---|---|---|---|
| 1 the version is the seq alone | restore | I2, 7 steps | I2, 7 steps, 0.05 s |
| 2 the boot check uses the log's seq, not `intent` | restore | I2, 8 | I2, 8, 0.1 s |
| 4 push delivers past the head (F1) | push | I2, 11 | I2, 12, 2.7 s |
| 5 a lost head republished under the same lineage | loss | I2, 9 | I2, 10, 0.9 s |
| 6 the target compares seqs only (the issue's `rv` rule alone) | restore | I2, 8 | I2, 4, < 0.01 s |
| 8 the push drain runs before the boot check (F1) | push | I1, 15 | I1, 18, 29 s |
| 9 the announced row starts at the head (F1) | push | masked | **I4**, 9, 0.5 s |
| 12 a changed set reuses the old snapshot | deploy | I1, 4 | I1, 4, < 0.01 s |
| 13 no repair of a lost object | loss | I2, 5 | I2, 5, < 0.01 s |
| 16 push across a collected log gap (F1) | crossing | I1, 11 | I1, 12, 0.5 s |
| 18 the target acts on a cached head of a lower `gen` | restore | I3, 11 | I3, 13, 1.0 s |
| 19 no log-gap check (B1) | crossing | — | I1, 6, 0.01 s |
| 20 the boot check only reads (no fence) (B2) | zombie | — | I2, 8, 0.2 s |
| 21 the fence stamps, publishes don't: an etag ABA (B2) | zombie | — | I2, 9, 0.3 s |
| 23 no re-announcement after push stops serving (M4, F1) | push | — | I4, 9, 0.5 s |
| 24 the switch is not re-validated after the fetch (M3) | switch | — | I3, 16, 0.2 s |
| 25 a group's version is the publish cut (M7) | steady | — | I2, 5, 0.02 s (the target never becomes current) |
| 26 a fuzzy snapshot applied as ready at `c0` (M1, F2) | fuzzy | — | I1, 4, < 0.01 s |
| 27 push carries no lineage (m1, F1) | pushRestore | — | I1, 20, 43.8 s |
| 17 + 27 a new lineage keeps old push rows, push without lineage | push | (17 alone: I1, 14) | I1, 15, 12.9 s |
| 22 + 27 the reviewer's seed 201 with push without lineage | push | — | I1, 14, 6.3 s |
| 15 + 24 "rv ahead → resync" with no re-validation | switch | (15 alone: I3, 10) | I3, 12, 0.06 s |

| Masked seed (one layer removed, must hold) | Facet | Revision 2 |
|---|---|---|
| 14 the applier's gap check alone | push | 395,679 states, 40.1 s |
| 15 "rv ahead → resync" alone (re-validation drops the older snapshot) | switch | 4,537, 0.4 s |
| 17 a new lineage keeps old push rows (the push's lineage refuses them) | push | 470,069, 45.8 s |
| 22 an announcement accepted without its lineage (same) | push | 421,425, 42.3 s |

**Seed numbers** are stable ids; gaps are seeds dropped from drafts before revision 1 (3, 7, 10, 11) or merged into combined seeds (14 alone is masked; 109 is gone, see below).

**Changed in revision 2:**
- **Bugs 17 and 22 are now masked.** A new lineage keeping old push rows (17), and an announcement accepted without its lineage (22, the reviewer's seed 201), are both refused by the lineage every push now carries (m1). Each is caught together with bug 27, which drops that lineage (seeds 1727 and 2227).
- **Bug 9 is no longer masked.** With re-announcements (M4), a row that starts at the head makes the target re-announce forever without ever being served by push: a liveness bug (I4), not a divergence. The combined seed 109 is gone.
- **Bug 15 is masked.** The issue's "rv ahead → resync" decision alone is now caught by the apply's re-validation (M3); seed 1524 removes both.
- **New seeds:** B2 (20, 21, reproducing the reviewer's trace and the ABA the reviewer hit with the fence alone), B1 (19), M1 (26), M3 (24), M4 (23), M7 (25), m1 (27).

**Found while modelling (revision 1, still rules):**
- **The log's GC waits for the boot check** (§4.3). A restored `global:main` that collected its log up to the old lineage's head seq lost rows its new lineage needed.
- **Push waits for the boot check** (seeded bug 8). A restored log holds *different* rows below the head's seq.
- **"Ahead of the head → resync" is wrong once a second path delivers** (seeded bugs 15 and 24).

## 13. Slices

**Rules.** Every item names the criterion that needs it (C1–C5 are #220's acceptance criteria in §15's order; E1 is #250's exit criterion, "a write to a replicated table costs O(1) at the source"), or it is a follow-up (§18). Estimates are non-test lines (× 1.5 high, D-40). Slices 1–2 are inert outside tests (test-only build flag) until slice 3.

| Slice | Content (criterion) | Revision 1 | After D-53/D-56 | After review fixes | **Revision 2** |
|---|---|---|---|---|---|
| **1. Publisher** | **Publish path:** `replicated-publish.ts`; groups and their versions (C1, E1); codec (NDJSON gzip chunks, SHA-256, boot id in keys) (C1); head CAS with stamps, intent, boot check, lineage, **fence** (C5: restore → resync); log-gap check (C5, safety of E1 after a rollback); one-turn snapshots with the cap and `LimitExceeded` (C3); merging, retention, object ledger and GC (E1: bounded cost per write); repair of lost objects (C2: targets keep converging); log GC rule (C5). **Also:** admin status `publish: {…}` (C1's test reads it); the model moved to `packages/runtime/test/replicated-model/` with its CI row (C5). | 1,300 (with fuzzy snapshots) | 1,300 | +170 (fence 40, gap check 20, versions 30, merging 60, cap 20); −250 fuzzy → F2 | **≈ 1,220** |
| **2. Pull** | **Checks:** the target's check (single-flight, wait, staleness, backoff) (C2); the D-55 subscription alarm (C2, "active"); head memo and Cache API by read time (C4). **Applying:** decision table (C2, C5); coalesced catch-up (C2); the switch as one re-validated applier call, the `end` check, the pull row (C5: gap → snapshot). **Also:** `EMBER_REPLICAS` stripped from `ctx.env` (security of C2's data); singleton-guard `pull` scenario (C1, D16); `emberTest` internal pull variant; contracts.md | 1,400 (with paged switch) | 1,400 | +155 (alarm 80, cache/memo 20, re-validation and one call 30, strip 15, coalescing 10); −200 paged switch → F2 | **≈ 1,355** |
| **3. Layout and migration** | **New environments:** `ember deploy` provisions and binds the bucket and writes the layout (C1–C4). **Existing environments:** `ember replicas migrate` with bookmark, pause, verify (`DocSetHash`), record, resume and abort (E1 for them, D-56); the layout floor in `ember deploy` (B1). **Pull layout:** the push drain and target registrations off (C1: 0 RPCs; D16), with paged deletion of the old rows; admin resync in the pull layout (`{ all }`); cost notes (C1, E1). **Acceptance item (owner, D-61):** `packages/flags/README.md` and `docs/design/contracts.md` ("Replicated tables") document the freshness change, ≤ 33 s in the pull layout instead of push's seconds. It lands in this slice, with the behaviour, so the docs never describe what is not shipped. **Also:** catalog §8 rewrite and allowlist update (D16); PLAN §5, §22 L5 and contracts.md; remote R-r1, R-r2 (C2, C4) | 700 + remote ("default on") | ≈ 810 (no auto-switch −40, migrate +150) | +90 (floor 40, registrations off 50) | **≈ 900 + remote** |
| ~~Push hybrid and crossing~~ | → follow-up F1 (no criterion) | 1,200 | ≈ 1,040 (no old-target guard or marker −60, no crossing down −100) | — | **0** (F1 ≈ 1,040) |
| **Total in #220** | | **4,600, 4 PRs** | **≈ 4,550, 4 PRs** | | **≈ 3,475, 3 PRs** |

**Where the savings come from:**
- **The downtime rule (D-53/D-56):** about −50 lines. It removes crossing down, the old-target guard and the auto-switch (−200), but `migrate` itself adds +150. #220's pull floor already made switching an existing environment a steady-state event.
- **The owner's scope rule:** −1,490 lines. Push hybrid and crossing (F1) is −1,040; fuzzy snapshots and the paged switch (F2) are −450.
- **The review's fixes:** +415 lines.

**Order.** With the owner's decisions taken (§17), nothing in the slices is open:
- slices 1 and 2 can start at once;
- **R-r1 runs before slice 2's cache code** (m3), as an independent bench task;
- slice 3 follows slice 2.

## 14. Singleton guard (D16)

> Corrected by D-73 (Appendix E): `registerShard` stays the catalog's RPC in the pull layout and writes no target row; only the replication-only calls (a target's post-restore resync, the 4a1 announcement) stop, and `firstRegistration`/`dailyRegistration` keep `removedBy` "#218".

- **Pull path:** R2 and the Cache API only. A check, a catch-up or a switch, cold or warm, makes 0 RPCs to `global:main`, `System` or `Auth`. Slice 2 adds a `pull` scenario to `test/singleton-guard.test.ts` asserting `NONE`. `scripts/check-singletons.ts` needs no change (no new stub).
- **Pull layout:** targets of replicated tables do not register with `global:main`:
  - `firstRegistration`/`dailyRegistration` in the `global` layout and catalog's `replicationTargetAnnouncement` in the `buckets` layout are skipped;
  - their allowlist entries' `removedBy` becomes "#220 slice 3, pull layout";
  - environments still on push keep them.
- **`global:main`'s own work** (publishing, boot check and fence, repair, GC) runs in its own alarm, so it is not a singleton call from anyone.

## 15. Acceptance criteria

| Criterion | How | Test |
|---|---|---|
| **C1** With 10k targets, a write makes 0 RPCs to targets, and its rows written do not depend on the number of targets | The pull layout keeps no target row and makes no RPC at any count. Per write: one log row (today's). Per publish turn: meta, group and ledger rows (§4.3) | workerd: 10k synthetic targets is too heavy locally, so the test counts RPCs and `global:main`'s rows written per write at 5 and 50 targets (0 and equal); R-r2 at 10k: **met** (0 push targets; 9 rows per write at 0 and at 10,100 targets) |
| **C2** An active target sees the write within 35 s and `replicaStatus` reports it | §6.7: 33 s at the defaults, 2 s of slack; "active" includes live replicated subscriptions (D-55) | workerd with a fake clock for `staleness`/`headTtl` (request-triggered and alarm-triggered); R-r2 measures p50, p99 and max under a concurrent publisher load: **met** (run 3, each read timed inside its poll action, 10,000 targets: polled 20,000 of 20,000 pairs within 35 s, upper bound p50 / p99 / max 9.7 / 29.5 / 29.8 s; subscribers 200 of 200, 9.7 / 14.5 / 14.6 s). Run 1's polled upper bounds (max 42.5 s) included the poll action's duration; run 2 stopped on its rows watch before measuring |
| **C3** A deploy changing replicated tables costs O(replicated rows), with no transaction over per-target rows | §8.1 | rows read and written by `global:main` at boot with 5 and 500 targets: equal |
| **C4** (restated, Q5) Head reads within the TTL cause ≤ 1 R2 GET per colo when staggered, ≤ 1 per isolate in a simultaneous burst | §9 (Cache API by read time + memo + single-flight) | Miniflare: 100 targets in one isolate and in separate objects, staggered and as one burst, with an R2 GET counter; R-r1 in production (§9) |
| **C5** Gap → snapshot and restore → resync covered; flags and `replicated.test.ts` unchanged | §5, §6.2, §8.2–8.3, §11.1 | §16's tests; the model |
| **E1** (#250) A write to a replicated table costs O(1) at the source | §4.3: one log row per change, one debounced turn per burst, ≤ groups + 1 PUTs per turn, independent of targets | C1's test; R-r2: **met** (9 rows per write at 0 and at 10,100 targets; 525 R2 PUTs for ≈ 277 replicated writes) |

## 16. Test plan

- **Unit (Node, `node:sqlite` + a fake R2 with MD5 etags and CAS):**
  - codec round trip (ids, numbers, `_creationTime`, deletes);
  - groups for `to` combinations;
  - group versions and their chains with another group's writes interleaved;
  - the boot check table (§5.1), case by case;
  - **the fence:** a PUT held in flight across a simulated restore fails its CAS; a byte-identical head still gets a new etag;
  - intent before PUT: a crash between intent and PUT, and between PUT and ledger;
  - the log-gap check: the log emptied as pre-#220 code does, then the next publish snapshots in the same lineage;
  - merging (count) and snapshot (size) thresholds;
  - retention and GC with grace;
  - the cap's `LimitExceeded`;
  - the log GC runs after the boot check only.
- **workerd (`packages/runtime`, Miniflare R2 + `caches.default`):**
  - **Basics:**
    - first load (`pending` → `ready`);
    - deltas;
    - gap (mark below `retainFrom`) → snapshot;
    - hash mismatch.
  - **Restores and losses:**
    - `global:main` restored past the head → new lineage → targets switch, with `seq` and rows checked;
    - restored before the last publish → no switch;
    - target restored → catches up;
    - head deleted → new lineage;
    - a named object deleted → repair.
  - **The switch:**
    - observed by a concurrent query: never partial;
    - **a refused row in a switch aborts it whole** (M8);
    - **a delta landing between fetch and apply** (a hook in the test) → the snapshot is dropped, the mark never moves back (M3).
  - **Checks:**
    - **a live subscription to a replicated table arms the alarm, and its last close disarms it**; a subscription to other tables arms nothing (D-55);
    - `waitMs` exceeded → background completion;
    - the cache entry's `Expires` follows the read time.
  - **Deploys and migration:**
    - gradual: a target with another `g` waits;
    - **`ember replicas migrate` end to end on Miniflare:** existing push targets → pause → verify → resume → every target on lineage 1; abort before step 6; resume after a crash at each step;
    - the layout floor refuses an older runtime.
  - **Guards:**
    - `EMBER_REPLICAS` absent from `ctx.env`;
    - the singleton guard's `pull` scenario.
- **Unchanged:** `packages/flags` (all), `examples/files-auth-jobs/test/replicated.test.ts`.
- **Remote (bench envelope, ≤ ≈ 1M rows written, an `ember-bench-*` Worker):**
  - **R-r1** (before slice 2's cache code), **done** ([`replicated-rr1.md`](../spikes/remote/replicated-rr1.md)):
    - `caches.default` from a Durable Object on a custom domain and on `workers.dev`: **works on both, per colo**;
    - 100 targets reading the head within `headTtl`, staggered and as one concurrent burst → R2 GETs: **per colo, 1 + the reads overlapping the fill when staggered (0 after it, with `Expires` rounded up); 1 per isolate in a burst**;
    - how many isolates host 1,000 idle-then-active DOs (the memo-only fallback's real cost): **444–498**.
  - **R-r2**, **run three times** ([`replicated-rr2.md`](../spikes/remote/replicated-rr2.md), 2026-12-09, in D-78's shape: the second writer on its own group, fewer writes than 20, inside the ≈ 1M-row envelope; run 2 in D-79's, 4 writes; run 3 in D-81's, 2 writes, C2 only). The figures below are run 1's, then runs 2 and 3:
    - 10,000 targets, each kept active by a driver (a round every ≈ 12.8 s in the run, not 5 s), plus 100 holding a live subscription and otherwise idle: **974k rows written in all** (≈ 73 per target at its first boot, ≈ 4 per target per write; 0 on targets while only the other group changed);
    - write → visible latency while a second writer keeps the publisher running a turn every second: **subscribers p50 / p99 / max 17.0 / 27.9 / 28.2 s; polled targets 15.7 / 27.8 / 42.5 s as upper bounds** (21 of 50,000 pairs over 35 s, all with lower bounds ≤ 12.5 s: the bound took the end of the 500-read poll action; the harness now times each read). **C2 not shown for polled targets**;
    - RPCs from `global:main` to targets: **0** (0 push targets);
    - rows written by `global:main` per write: **9 at 0 targets and 9 at 10,100** (5 plain turns each): C1 and E1 met;
    - run 2, each read timed inside its action: **stopped by its rows watch after 2 of 4 writes**, before any latency was computed. The analytics it reads lagged ≈ 8 min, and the warm-up's rows arriving late projected to 2.23M. It wrote 828,677 rows ($0.91), with 9 rows per write at 0 targets;
    - run 3, each read timed, the watch fixed (the drive's rate from its own analytics minutes, the lag measured), 2 writes: **polled targets 20,000 of 20,000 pairs within 35 s (upper bound p50 / p99 / max 9.7 / 29.5 / 29.8 s; lower bound max 24.0 s); subscribers 200 of 200, 9.7 / 14.5 / 14.6 s: C2 met**. 4 rows per target per write, 850,794 rows in all ($0.96).
  - **R-r3** (with F2 only): a 100k-row group's fuzzy snapshot and 5 targets switching to it (≈ 500k rows written).

## 17. Owner decisions (D-61, 2026-12-08)

- **Q1, closed by D-55.** Live subscribers of replicated data are served by an alarm that exists only while such a subscription does (§6.1):
  - its cadence is `staleness`: 25 s here rather than D-55's 30 s, so criterion 2 keeps 2 s of slack (§6.7);
  - its cost is $0.52/day per 1,000 such shards in requests, plus ≈ $0.05 of duration.
- **Q2, accepted: one private R2 bucket per environment** (`ember-<project>-<env>-replicas`). `ember deploy` creates it for new environments, and `ember replicas migrate` for existing ones. Accounts without R2 keep today's push, with today's limits and a deploy warning. A separate bucket keeps replicated rows out of any public files setup (§10.1).
- **Q3, a follow-up** (F3, #340). `replicaStatus.checkedAt` is public API beyond the issue, and no criterion needs it.
- **Q4, a follow-up** (F10, #346). #220 adds no `ember.json` setting: `staleness`, `headTtl` and `waitMs` stay internal constants, as `pushTargets` would with F1.
- **Q5, accepted: criterion 4 is restated** as "≤ 1 R2 GET per colo when reads are staggered, ≤ 1 per isolate in a simultaneous burst" (§15; #220's issue body is updated). `caches.default` does not coalesce misses: in a burst, each isolate's first read goes to R2. R-r1 found the Cache API in Durable Objects on both hosts (§9), so the per-colo half holds per colo and the Worker-entry fallback F11 (#347) is not needed.
- **Q6, accepted: a size cap on replicated groups in the pull layout** (D-r11): 20,000 rows or 32 MiB decoded per group, and a commit that would pass it fails with `LimitExceeded`. Large groups (fuzzy snapshots, paged switches) are F2 (#339). That issue notes F2 may become a prerequisite of the Convex epic. Today's push has no such cap: it pages snapshots per target.
- **Q7, accepted: the push fast path is deferred** (D-r6, F1, #338). In the pull layout, small apps see writes within ≤ 33 s instead of push's seconds, and live subscribers within the same bound through D-55's alarm. Slice 3 documents the change (§13). F1's design (§7) and its model facets are ready if an app needs seconds of latency.

**Acceptance criteria and the issue's proposal.**
- C4 as first worded does not hold for a simultaneous burst across isolates. It is restated (Q5), and its per-colo half depends on the Cache API in DOs, which R-r1 measured (§9).
- The proposal's point 4 ("a target whose `rv` is ahead of the head resyncs") is insufficient, and with a second delivery path, harmful:
  - A restored `global:main` writes new rows under seq numbers targets already hold, so a target can be behind *and* wrong, which only the lineage (D-r2) detects (seeded bugs 1, 2 and 6).
  - A target legitimately ahead of a head it read before a delivery must not resync (seeded bugs 15 + 24).

## 18. Follow-ups (not needed by a criterion)

| # | Follow-up | Issue | Design here | ≈ lines |
|---|---|---|---|---|
| F1 | Push fast path below `pushTargets`: deltas only, capped at the head, lineage in every push, re-announcements, crossing up only (Q7) | #338 | §7; facets `push`, `pushRestore`, `switch`, `crossing`, `deploy` | 1,040 |
| F2 | Large replicated groups: fuzzy snapshots with their closing delta as one unit, deltas kept publishing during the walk, paged switches, the applier's foreign-page refusal (Q6) | #339 | §4.4; facet `fuzzy` | 450 |
| F3 | `ReplicaStatus.checkedAt?: number` | #340 | §6.6 | 30 |
| F4 | Sign `head.json` with a key only the runtime holds | #341 | §10.1 | 80 |
| F5 | `.replicated({ live: false })`: opt a table out of D-55's alarm | #342 | §6.1 | 20 |
| F6 | Per-target admin resync in the pull layout, through the target's own RPC | #343 | §8.4 | 60 |
| F7 | Orphan sweep: a daily `list` of the prefix, deleting keys unknown to the ledger, unnamed by the head and older than 24 h | #344 | §5.3 | 60 |
| F8 | The publisher as a generic publication for #249 | a comment on #249 | §10.4 | — |
| F9 | The flags and example test files run a second time with R2 bound (done) | #345 | §11.1 | test only |
| F10 | `ember.json` `replicated: { staleness?, pushTargets? }` | #346 | §11.4 | 40 |
| F11 | The Worker entry passes a cached head with the request (only if R-r1 finds no Cache API in DOs): **not needed**, R-r1 found the Cache API in DOs | #347 | §9 | 60 |

## Appendix A: invariants

- **I-r1 (immutable names):** an object key, and a version `(tl, seq)` of a group, name one content forever. Every lineage has a fresh nonce, and keys include the lineage, the publisher's boot id and seqs.
- **I-r2 (nothing past the head):** no row leaves `global:main` at a seq above the head's: not in an object named by a head, not in a push (F1), not as a mark answered to an announcement (F1). Every head PUT follows the commit of an `intent` ≥ its seq. (Seeded bug 4.)
- **I-r3 (monotone head, one writer):** within a lineage, the head's seq never decreases. A CAS failure or a missing head never republishes a lower seq under the same lineage. No head PUT sent before a fence lands after it. (Seeded bugs 5, 20, 21.)
- **I-r4 (lineage-consistent apply):** a target applies a delta only on top of a mark of the same lineage and group, a snapshot only of its own group, and never a snapshot at or below its mark in the same lineage. The cache never makes it act on an older version, because uncached reads are authoritative. (Model I1 and I3; seeded bugs 6, 12, 15 + 24, 18, 24, 27.)
- **I-r5 (exactly-once effect):** every row reaches a target's tables through one mark per source. Rows below the mark are skipped. Coalescing keeps the last op per row of a contiguous range, with its own seq. A snapshot and its closing delta are one unit (F2). (Model I1; bugs 8, 16, 19, 25, 26, 1727, 2227.)
- **I-r6 (convergence):** with R2 reachable and no new faults, every target that serves requests or holds a live replicated subscription reaches the source's rows at its group's version. (Model I2 and I4; bugs 9, 13, 23.)
- **I-r7 (bound):** §6.7.
- **I-r8 (cost):** `global:main`'s work per write and per deploy is independent of the number of targets in the pull layout.
- **I-r9 (D16):** §14.

## Appendix B: revision 2 against the review

| Finding | Change |
|---|---|
| B1 pre-#220 GC empties the log in pull mode | The log-gap check (§4.3 step 2, seeded bug 19, facet `crossing` runs pre-#220 code once) and the layout floor in `ember deploy` (§11.2). There is no sentinel row: under D-53 there is no live cutover to survive. |
| B2 an in-flight head PUT lands after a restore | The fence at boot, a unique `put` stamp in every head, and the boot id in object keys (D-r3, D-r4, §5.1). Facet `zombie`; seeded bugs 20 (no fence) and 21 (fence without stamps on publishes, the reviewer's ABA). |
| B3 Q1 framed toward a regression for live subscribers | D-55: the subscription alarm (D-r7, §6.1, §9). Q1 is closed. |
| M1 fuzzy snapshot shown `ready` at `c0` | The snapshot and its closing delta are one unit (§4.4); seeded bug 26. Moved to F2 with Q6. |
| M2 a group's writes frozen during a fuzzy walk | Deltas keep publishing on the old entry (§4.4); facet `fuzzy`. In F2. |
| M3 a switch moves a target back within its lineage | Pull split into check, fetch and apply in the model; re-validation before the apply and the applier's `end` check (D-r9, §6.4); seeded bug 24, with 15 masked. |
| M4 push-mode targets never re-announce; ≈ 65 s freshness | Re-announcement on `resync` or a lag past grace, and action on any lag at the first check (§7.1); I4 and seeded bug 23. In F1. |
| M5 the 35 s bound has no slack and missing terms | Cache `Expires` by read time, memo expiry from the entry's age, alarm and PUT-tail terms, `staleness` 25 s: 33 s (§6.7). |
| M6 compaction re-snapshots every 64 publishes | Delta merging by count, snapshots by size only (§4.3). |
| M7 group versions underspecified | A group's version is its last row's seq, and deltas chain from it (D-r5, §4.1); facet `steady` has a second group; seeded bug 25. |
| M8 the "atomic" switch through the queue | One applier call: one transaction (D-r9, §6.4); a workerd test (§16). |
| m1 push carries no lineage | Lineage in every push (§7.1); seeded bug 27, facet `pushRestore`. In F1. |
| m2 coalescing defeats the per-row skip | Drop entries at or below the mark first, keep each row's own seq, document trigger cardinality (D-r10). |
| m3 memo-only cost overstated; no miss coalescing | The cost row is corrected (§9); a concurrent burst is in C4's test; R-r1 runs before slice 2; Q5. |
| m4 old-target guard rarely sees old targets | Gone (D-56: no mixed-version cutover). |
| m5 slices 1–2 run today's push beside pull | Slices 1–2 are inert outside tests, and the pull layout has no push (F1). |
| m6 `EMBER_REPLICAS` writable by component actions | Stripped from `ctx.env` (D-r18); head signing is F4. |
| m7 I-r1 after a crash and a restore below `intent` | The boot id in object keys (§4.2). |
| n1 the ledger in the per-turn cost | Counted (§4.3). |
| n2 `kinds` in the head | Said (§4.1). |
| n3 a model consistency check thrown as a crash | The gap is now a design rule; a hole is an I2 `Violation`; the remaining throws are only for non-`Violation` errors. |
| Review seed 201 (an announcement accepted without its lineage) | Bug 22, masked by m1's lineage in pushes, caught with bug 27 (seed 2227); the rule is stated (§7.1). |

## Appendix C: slice 1 as built (#220)

**What shipped.** `packages/runtime/src/replicated-publish.ts` (the publisher: groups, codec, head CAS, boot check and fence, log-gap check, snapshots, merging, ledger and GC, repair, the cap), wired into `shard.ts` for `global:main` only; `LimitExceeded` in `@freecorps/ember-server`'s and the client's error codes; the admin status `publish` (level 27, feature `replicas/publish`); the model in `packages/runtime/test/replicated-model/` with `job.ts` and its CI rows. Targets do not pull (slice 2); deploy, layout and migration are slice 3.

**Inert outside tests.** The publisher runs only when the build defines `__EMBER_REPLICAS_TEST__` (`REPLICAS_TEST_FLAG`), as the catalog's `__EMBER_DIR_TEST__` (W24): only the runtime's `replicas` Vitest project defines it, and `scripts/build.ts` folds it to `false` in the runtime's `dist/` (`DIST_CONSTANTS`), so neither a published build nor an app bundler's `define` can turn it on. Without it `Shard.publisher` is `null` and every changed line is behind a `null` check: today's push path runs as before, `EMBER_REPLICAS` is never read, no `_ember_rep_*` table or `pub_*` meta row is created, the admin status has no `publish` and `capabilities` leaves the feature out (`test/replicated-publish-inert.test.ts`, run in the flag-off `runtime` project with the bucket bound). `examples/files-auth-jobs/test/replicated.test.ts` and `packages/flags` are unchanged and pass.

**Departures and clarifications** (each decided where the note was silent or underspecified; none changes a protocol rule the model checks, except the first, which the model now follows):

| Where | As built | Why |
|---|---|---|
| §4.3 step 4, the snapshot's version | A snapshot's `seq` (and its group's `seq` and `base`) is the group's last row's seq when it is known (the group is in this lineage's head and no gap is open), and the cut otherwise. | The note says "cut at the latest log seq" (§4.3) and "a group's version is its last row's seq" (D-r5). The two agree only when the last row is known; after a gap or in a new lineage it is not, and the cut is the only safe version. **The model was updated to match** (`publish()` in `model.ts`), and every facet, seeded bug and masked seed still passes (below). |
| §4.2, the SHA-256 | Computed over the decoded NDJSON text, not the gzip bytes. | gzip output is not canonical across runtimes; the hash checks what the applier reads. |
| §4.2, deltas | One object per delta (not chunked). | A delta is one debounced turn of writes, bounded by the cap; chunking is kept for snapshots (8 MiB of UTF-8 or `CHUNK_MAX_ROWS` per chunk). |
| §4.3, merging | Past 64 deltas the oldest `len − 32` merge into one. | The note gives the trigger (count), not the amount; this keeps a turn's merge bounded and leaves the recent tail intact. |
| §4.3, size compaction | A snapshot by size keeps the replaced chain (the old deltas and this turn's) as `older` from the old base (`retainFrom` = the old base). A snapshot for repair, a gap or a new group drops `older`. | A target at a mark inside the old chain still catches up by deltas; after a repair or a gap the old chain is not trusted. |
| §4.3, the ledger | Ledger rows are inserted (unreferenced) before the PUTs, so there is no "between PUT and ledger" window (§16): a crash after the insert leaves rows for objects that may not exist, which the next reconcile marks unreferenced and GC deletes after the grace. `_ember_rep_groups` keeps three more columns (`deltas`, `bytes`, `rows`). After a head PUT only the keys the previous head named or written since it (a turn that failed before its head included) are reconciled and only the groups that changed are written (a full pass after a fence). | Same safety, one fewer crash window; the columns serve the admin status without reading R2; a publish costs the touched groups' rows (§4.3, review n2). |
| §5.1, the boot id | Regenerated at every boot check (not only per incarnation): a CAS failure re-runs the boot check, which takes a new id. | After a CAS failure another writer may exist; new keys mean no object written before it is ever overwritten. |
| §5.1, an R2 error on a head PUT (review m2) | The note names a failed CAS, not a PUT whose answer is lost (it threw). Such a PUT re-runs the boot check at the next turn (with the alarm's backoff), and the check keeps the lineage when the head it reads carries this incarnation's stamp: the stamp of its last confirmed head, or of the PUT whose answer was lost (the head did not land, or landed). Only a head with any other stamp is compared with the intent of the last fence. | Without it, a transient 5xx on a head that did land read as "a head from a future this database does not have" (`seq` above the last fence's intent) and started a new lineage: a snapshot reload for every target. A stamp is unique to this incarnation and kept in memory only, so a restored database (a new incarnation) never claims one: §5.1's protection against a restore is unchanged. |
| §4.3, a turn's memory (review M2) | Snapshot rows are read at the cut, each table once per turn whatever its groups (a table without `to` is in every group); once the turn holds `SNAPSHOT_TURN_BYTES` (32 MiB, UTF-8 of the lines) the groups still waiting for a snapshot wait for the next turn, scheduled at once; a new or gapped group waiting has no head entry yet (its targets wait, §6), a repair or a compaction keeps its entry. Chunks are joined, encoded and written one at a time and a table's lines are dropped after the last group using it is written. **Peak:** the lines of less than `SNAPSHOT_TURN_BYTES` plus one group (≤ 32 MiB of documents by the cap, plus the line framing, about 50 bytes a row, ≤ 20,000 rows), so about 65 MiB of lines, plus one chunk (≤ 8 MiB) being joined and gzipped, plus one table's decoded rows while it is read. A restart redoes at most one such turn. The bound assumes the groups are under the cap, as commits keep them; a group a deploy put above it is counted before it is read, so one above the row cap is never read, but one under the row cap and above the byte cap is read (≤ 20,000 rows) before it is found, once an hour, until slice 3's deploy refusal makes it impossible. | The note bounds one group (the cap) but a turn snapshotting every group (a new lineage) held them all at once. |
| §5.3, a lost or corrupt merge input (review M1) | A merge input that is missing, or whose SHA-256 does not match, is that group's loss: its merge is skipped, its chain stays whole (a few deltas past `MAX_DELTAS`), the other groups publish in the same turn, and the group is snapshotted at the next turn, scheduled at once. An R2 error reading it (a throw) only skips the merge until a later turn. The hourly check also compares each object's stored size with the head's `bytes`. | A missing input used to fail the whole turn until the hourly check: no group published for up to an hour. |
| §6 and D-r11, a group above the cap (review m4) | A deploy can make a group above the cap (commits cannot). The publisher does not snapshot it: it counts the group's rows first (and reads them only under the row cap), leaves it out of the head (or keeps its entry when it needs no snapshot), names it in the admin status's `publish.oversize`, logs it once, and checks it again hourly. Refusing such a manifest at `ember deploy` is slice 3. | A group above the cap was snapshotted anyway (and only logged), breaking the bound the cap exists for. |
| §4.2, a snapshot's key | `snap/<g>/<tl>/<boot>/<seq>-<n>/<i>`, `n` counting this boot's snapshots. | A repair at the version of an earlier snapshot of the same boot (no write since) would have rewritten its key; I-r1 is now literal (review n6). |
| §11.4, the admin `publish` | Adds `intent` and `oversize`; `seq` is the head's, null before this instance read or wrote it (review n1: it reported the intent, above the head after a crash between the intent and the head). | The status names what is published, and what is not. |
| §4.1, `set` | `set` equals `g` (both are `replicatedVersion` of the group's tables). §4.3's "set hash changed" case is then "the group is not in the head". | One hash per group is enough while `g` already covers the tables' shapes, indexes and `to`. |
| §5.3, a lost head | Logged with `console.error`, not reported through `onError`. | `onError` is the app's hook for its own errors; a lost head is the runtime's, and it repairs it (new lineage). |
| D-r11, the cap | Counted by an in-memory per-table counter (rows and UTF-8 bytes of the wire JSON), seeded by a scan inside the first commit's transaction. A check's totals are kept with the log seq its commit ends at; the next check adopts them only if the log before its own rows ends there (a rolled-back commit takes its log rows and the AUTOINCREMENT counter with it), and scans again otherwise (review m1: a version can be reused by a commit without replicated changes, a log seq cannot). Only a write that grows a group above it fails. In a group commit the failing item fails alone: a batch of socket mutations re-runs its items one by one, each with its dedup followers, which share its outcome (`commitBatch`, review n4); a batch of jobs runs its first half alone, halved again while it fails, and leaves the rest pending for the next pass, as a `BatchCut` (`runMutationJobs`: O(n) job runs to drain n, review n4). | Group commit would otherwise fail every write of the batch for one item's growth. |
| Slice 3's "push drain off" | While the publisher runs (test flag only), `global:main`'s push drain, `syncBroadcastTargets` and `nextBroadcastAt` are skipped; target registrations and `restoreFinish` are unchanged. | The log's GC rule (≤ head) and C1/C3 (no deliveries, no per-target rows) cannot hold with push also reading the log. Slice 3 still owns turning registrations off and the deletion of the old rows. |
| §10.1, admin level | Level 27 is the publish status (26 went to the catalog's copy, #218 R); the feature is advertised only under the flag. | As `shards-migration-start`: a dashboard must never see a feature the Worker does not serve. |
| §16, unit tests | Run on workerd (a Durable Object's SQLite in a test box, `FakeR2` with MD5 etags and CAS at landing), not `node:sqlite`. | The publisher reuses the runtime's broadcast tables and engine; workerd runs them as deployed. |

**Tests** (§16 rows): `test/replicated-publish.test.ts` (unit, 28 tests: groups for `to` combinations, the codec round trip, group versions and their chains with another group's writes interleaved, ≤ groups + 1 PUTs, the boot check table case by case, the fence with a PUT held across a restore and the stamp (mutation-checked: removing the stamp makes it fail), a zombie landing before the boot check, a crash between intent and head, a lost ack, the log-gap check, the log GC after the boot check only, merging, size compaction, GC with grace, repair and a lost head, the cap at 20,000 rows; after review A: an R2 error on a head PUT keeps the lineage, a merge input lost (P1) or corrupt leaves the other groups publishing and is repaired at the next turn, an object of another size found hourly, a turn's held bytes and table reads counted with a one-byte budget across a restart, a group above the cap left out and reported, a one-seq log gap (P2), a turn failing before its head PUT whose objects the next head unreferences (Gitar), the cap counter after a rolled-back commit (P3, directly and on the Shard's path)); `test/replicated-publish-shard.test.ts` (the `replicas` project, flag on: a write published as a delta, C1/E1 at 5 and 50 targets, C3 at 5 and 500 targets, the cap through the commit queue, the admin status at level 27); `test/replicated-publish-inert.test.ts` (flag off). The workerd rows of §16 about targets (first load, switch, checks, gradual deploy, migration, guards) are slices 2 and 3.

**Model** (`bun run --cwd packages/runtime test:model:replicated all`, one laptop run under the heavy lock): every facet complete with no violation, every seeded bug caught on an invariant it names, every masked seed complete with no violation.

| Job | Cases | Time |
|---|---|---|
| `core` | facets restore, steady, loss, zombie, crossing, deploy, switch, fuzzy; bugs 1, 2, 4, 5, 6, 9, 12, 13, 16, 18, 19, 20, 21, 23, 24, 25, 26, 1524; masked 15 | 37 s |
| `push` | facet push (395,679 states); bugs 1727, 2227 | 50 s |
| `push-restore` | facet pushRestore (565,535 states) | 63 s |
| `push-lineage` | bug 27 | 43 s |
| `push-drain` | bug 8 (moved out of `core` after a CI run of `core` took 125 s, bug 8 alone 54 s) | 29 s |
| `masked-14`, `masked-17`, `masked-22` | one masked seed each | 39 s, 45 s, 41 s |

Ten facets, 22 seeded bugs and four masked seeds: 36 cases, each in exactly one job (`job.ts` refuses to start otherwise). Each job is a CI row `test (replicated-model, <job>)` gated on its own paths (`REPLICATED_MODEL_PATHS` in `scripts/ci-changes.mjs`: the model, the runtime's `package.json`, `replicated-publish.ts`, `replicated.ts`, `shard.ts`, the server's `replica.ts`), required through `Check`, and a row of the weekly `model-check.yml`. A job over 2 minutes fails. `bun run check` and `check:changed` run `all`.

## Appendix D: slice 2 as built (#220)

**What shipped.** `packages/runtime/src/replicated-pull.ts` (the head source per isolate: memo by read time, single-flight, its own pacing, in front of the Cache API layer `cacheApiLayer`; the decision table; the `Puller`: checks, the wait, staleness, backoff, coalesced catch-up and the switch), wired into `shard.ts` for every shard whose kind receives a `.replicated()` table (never `global:main`); the applier's pull variant, the pull row, coalescing and the group lookup (`replicatedGroups`, moved from the runtime, and `replicatedGroupOf`) in `packages/server/src/replica.ts`; `appEnv` (`config.ts`), which removes `EMBER_REPLICAS` from the `env` of actions and of `defineApp({ onError })`; `harnessReplicas` (`packages/testing/src/replicas-layout.ts`, internal), `emberTest`'s pull delivery; contracts.md "Replicated tables". The deploy, the layout, `ember replicas migrate` and turning push off are slice 3.

**Inert outside tests.** As slice 1: every line of the pull path is behind `REPLICAS_TEST_FLAG` (folded to `false` in `dist/`). Without it `Shard.puller` is `null`, no request waits, no alarm candidate is added, no pull row or `pull_fns` meta row is written, the applier's `pull` variant is never called, and today's push (registration, drain, resync, `replicaStatus`) runs unchanged (`test/replicated-publish-inert.test.ts` now also checks that a push target has no puller and no pull row). Only `appEnv` runs without the flag: a live view of the `env` it is given (memoized per object, always a view, so a binding added later never shows through it) that hides `EMBER_REPLICAS`, which no deployed Worker binds before slice 3; every other binding reads through unchanged. `packages/flags` and `examples/files-auth-jobs/test/replicated.test.ts` are unchanged and pass.

**Departures and clarifications** (decided where the note was silent or underspecified; none changes a rule the model checks):

| Where | As built | Why |
|---|---|---|
| §6.4 steps 2 and 4, D-r9: where the re-validation and the pull row live | The applier takes a third variant, `{ source, pull: { tl, g, snapshot?: { seq, rows }, prev, rows } }`, instead of `pull: { tl, g }` inside a snapshot's `end`. Inside its transaction it reads the mark and the pull row once. A snapshot of the lineage and group the shard holds, at or below its mark, is dropped and only the rows past the mark apply. Any other snapshot runs the existing single-page resync (`first` and `end`), then the rows past it. A plan without a snapshot that no longer fits the copy (another lineage or group, or a mark below its `prev`) applies nothing and answers `stale: true`; the check then records nothing, and the next one starts over. The pull row is written with the mark whenever rows applied or a switch ran. | The re-validation must also cover a plan of deltas only (a switch or a restore between the read and the apply), and the snapshot's `end` cannot carry that. The push wire is unchanged: `pull` is one more optional field of an internal function, sent only in-process. |
| §6.3: how the applier is called | The pull's call goes through the shard's group-commit queue (one item, `quiet`), not `this.mutation(...)`. | The same transaction and serialization with the shard's other writes; `quiet` keeps the queue from reporting the failure a second time (the puller reports it, below). |
| §6.2: `checkedAt` | Kept in memory only. The pull row (`at`) moves only when a check applies something; a check that finds the copy current writes no row. | A row per check would cost every active target a row write per `staleness` (§9 counts none). After a restart, the first request checks anyway (§6.1's boot). |
| §6.2: "re-read uncached once, then act" | The re-read happens inside the same check: the head source reads R2 again, ignoring any memo older than the check's start. **"Uncached" means an R2 read begun during the asking check** (review A1): a memo hit (another check's read, up to `headTtl` old) and a Cache API hit are cached reads, whatever their source was, so a lower gen they show is re-read before it is adopted, and a head below the copy they show counts no split. | One check, one outcome; a target never waits `staleness` to adopt a lineage it already suspects. A memo from before a restore of `global:main` must not move a target already on the new lineage back (the reviewer's probe, now a test). |
| §6.5: "a head GET fails or times out" | Every R2 read has a timeout: the head's GET 5 s (`HEAD_GET_TIMEOUT_MS`), an object's 30 s (`OBJECT_GET_TIMEOUT_MS`). A timed-out read rejects the isolate's shared read (so the next check reads again), counts as a failed read for the isolate's pacing, and fails the check into its backoff; the check's end re-arms the alarm as after any failure (review A2). | One GET that never answers would otherwise hold the single-flight, and every check of every target in the isolate, forever. |
| §6.4, D-r11: memory of switches | An isolate runs switches to **one snapshot at a time** (`HeadSource.exclusive`, keyed by lineage, group and seq): switches to that snapshot run together and share its decoded chunks, fetched once for the window; a switch to another snapshot waits until the last of them ends. Outside a switch, an object read is shared per key while in flight (review A3). | Memory: a decoded snapshot is at most the cap (D-r11, 32 MiB of wire JSON, more as JS objects). Without the window, N targets switching at once in one isolate (a deploy that changes the group, a new lineage) would each hold their own copy, N × the cap against the isolate's 128 MB. With it the isolate holds one decoded snapshot, plus each switching target's row array (references to the shared documents, which the applier only reads) and its transaction. Deltas are bounded per call by `atomicBytes` and are not serialized. |
| §6.5, §6.4: an object that is reset holds nobody | What a Durable Object began and others of its isolate share (the head's read, an object's, the window of switches) is waited for by each of them **with a timer of its own** (`Shared`, `joined`). A shared read is lost once it is older than the timeouts of its steps and a second of slack; the first to notice reads, the others join that read, and one whose timer fires only after all of it takes its outcome too (an object's by `next`, the head's from the memo). A window in which no switch took a step for as long and a second more is given to who waits (the start of each read that a switch waits for is a step, so one that joined a lost read keeps the window), and a window left behind goes at the isolate's next read of the head, so it keeps no decoded snapshot. The colo cache's lookups have a timeout too (the head's, 5 s; then a miss). | A reset (`ctx.abort()`, as `ember restore` does) runs no continuation, no timer and no `finally`. The timeouts of review A2 are the owner's own, so they ended with it, and every other target of the isolate then waited with no end and no error (`test/replicated-pull-shard.test.ts`, "a shard reset … in the middle of its pull"). A switch that was only slow goes on beside the new one: two decoded snapshots for that while, and each plan is validated again in its transaction. |
| §7, §6.4: push and pull on one target | Every push delivery (a delta or a resync page) deletes the pull row in its own transaction (review A4). The next pull then holds no lineage and loads the full snapshot. | A push resync page rewrites the copy and the mark; a pull row left behind would describe rows it no longer matches (a resync cut at the head's version would read as "current"). Push and pull on one target occur only during the migration (slice 3) and in tests. |
| §6.5 and gotcha 10: a failing R2 | Besides each target's `min(staleness, backoff)`, the isolate's head source paces its own head GETs after a failure (1 s doubling to 60 s, not capped by `staleness`): a check inside that window fails at once, with no GET. | Without it, N targets in one isolate each GET on their own schedule: N GETs per step. With it a failing R2 costs at most one head GET per isolate per step. The 7th consecutive failure of one target is then answered by the isolate's pacing (the test counts 6 GETs over 7 checks). |
| §6.1, D-55: when the alarm goes | Every socket drop re-arms (`dropSocket`: a client close, `webSocketError`, a server-side cut such as a revoked or expired session), so the last live replicated subscription gone takes the pull's alarm with it (review A6). `pullLive` scans the shard's query entries on each arm; a counter kept on subscribe, unsubscribe and read-set change is slice 3's, when the pull runs outside tests (review A8). | D-55: "never run without one". |
| §6.1, D-55: hibernated subscriptions | A dormant subscription (restored from storage by a wake, not run since) has no read set. The shard records in its meta (`pull_fns`) each function whose subscription read a replicated table here, and a dormant subscription of such a function counts as live. | Exact for the subscriptions that ran; an over-approximation for a function whose read set depends on its arguments (one extra alarm per `staleness` until it runs). |
| §6.1: which entries begin a check | A query, a query batch and a mutation (the Worker's RPCs; actions reach a shard through them), a new WebSocket (it begins the check; its first messages wait for it), each WebSocket message (chained after the previous one), and the shard's alarm (an alarm turn awaits a due check before its jobs). | Every way a request reaches a target. |
| §6.5: an applier failure | Reported once per object instance through `onError` (`kind: "mutation"`, `fn: "_ember:replicaApply"`, `code: "PullFailed"`) and logged with `console.error`, then backed off like a failed read. A failed read is logged once per object instance, not reported; each kind has its own "once", so an earlier R2 failure never hides an applier failure. | "Once per boot"; R2's failures are the platform's, not the app's (as slice 1's lost head). |
| §6.5, since #812 (`pull-failures.ts`) | A shard that could not apply said so only in its own log, and a switch that killed the object began again at every start, with a backoff that was in memory and never above `staleness`. Now: the trace of a switch is on disk before its chunks are read; a switch that failed waits 1 s doubling to an hour, by snapshot (lineage, group, seq, objects), Worker version and, after a refusal, the seq of the last delta; the shard writes one object to the bucket, `rep/v1/failed/<kind>/<hash of its name>.json`, and the admin status lists these. | A row in `global:main` per failing shard would be a call per shard to the singleton (D16), and the most when all fail together. A list of the bucket is one request for up to 1,000 shards. The wait is by what is applied because the same rows under the same code give the same result; after a kill it is by snapshot alone, since steady writes would otherwise end every wait. `global:main` sweeps by age what no shard writes again (24 h): a lifecycle rule of the bucket would be a setting that `ember deploy` has to keep on every environment. |
| §6.3: `atomicBytes` | The UTF-8 bytes of the decoded NDJSON lines (as slice 1's turn budget). A catch-up above it is applied in consecutive calls, each a prefix; a snapshot (≤ the cap) is always in the first call. | The note's "32 MiB decoded", made exact. |
| §6.2: finding the group | The target computes its group from its own manifest (`replicatedGroupOf`: the group naming its kind, else the group of the tables without `to`) and looks up that `g` in the head. | Equivalent to "the head's `kinds`, then `g` recomputed": a head without that `g` means "wait" either way, and the lookup needs no hashing of other groups. |
| §14: the `pull` scenario | In its own file, `test/singleton-guard-pull.test.ts` (the `replicas` project, flag on), with the same allowlist (`test/singleton-allowlist.ts`) and `NONE` as `test/singleton-guard.test.ts`. | The scenario needs the flag-on build; `singleton-guard.test.ts` runs in the flag-off `runtime` project. |
| D-r18: where `EMBER_REPLICAS` is removed | `appEnv(env)` (a live view without it, memoized per `env` object) feeds `checkedEnv` for actions (app and component), `onError`, `config.externalIndexes.env` and the env external indexes see (`indexEnv`); `defineAuth`'s factory gets the same view (`resolveAuthConfig` in `packages/auth/src/define.ts`, review A7). Mutations and queries never see `env`. It runs with or without the flag. **The strip is advisory:** any module can `import { env } from "cloudflare:workers"` and reach every binding. The real guard against a forged head is F4 (a signed head, #341). | The binding is the runtime's in every build; the view closes the paths Ember hands out. |
| D-r8, §9: the Cache API | **R-r1's verdict** (#363, `docs/spikes/remote/replicated-rr1.md`): `caches.default` works in a Durable Object, on a custom domain and on `workers.dev`, shared by the namespace's objects in one colo and never across colos; C4 per colo is met; F11 (#347) is not needed. Built as D-r8 with two changes R-r1 measured (`cacheApiLayer`): **`Expires` is the R2 read time + `headTtl` rounded up to the next whole second** (D-r8's truncation made entries live 2–3 s: 3 of 30 colo-rounds paid one more GET; rounded up, 0 of 30), and **the entry's exact read time** (header `x-ember-read-at`) is checked on every hit, so the head's age is bounded by `headTtl` whatever `Expires` says. The memo stays in front: a fresh memo is served without asking the cache, and an entry older than what the isolate holds never replaces it. Immutable objects are cached by key (`max-age` one day), put only once their SHA-256 passed; a cached copy that fails it is deleted and read again from R2 in the same check, never served again (review A9); after an object missing from R2 the next check reads the head and the objects from R2. Puts (the head's with the configured `headTtl`) run off the single-flight, so readers never wait for them (review N2). The keys live under a fixed host (`https://ember-replicas.invalid/`) and a **scope**: the id of `global:main` in the deployment's Shard namespace (`replicasCacheScope` in `stubs.ts`, computed locally, no stub), so two apps whose objects share a colo never read each other's entries. The exact keys: `https://ember-replicas.invalid/<encodeURIComponent(scope)>/head.json` and `…/<encodeURIComponent(scope)>/o/<encodeURIComponent(key)>` (`replicasCacheKeys`; the host is one constant, `REPLICAS_CACHE_ORIGIN`). **R-r1's variant for this key** (#363, "Slice 2's key"): the fixed `.invalid` host works on the custom domain and on `workers.dev` and behaves per colo like a key on the request's host; two scopes stayed apart (14/14), objects under the host alike; staggered rounds made 0 GETs after a colo's fill, at most 1 per isolate, the oldest hit 2.28 s old. **One store per incoming hostname:** `caches.default` in a Durable Object keeps a separate store per hostname the request arrived on (most likely per zone), so a shard reached through two hostnames fills once per hostname per colo: at most one more head GET per colo per `headTtl` per extra hostname, correctness unchanged. **Not measured:** alarms and RPCs that did not arrive over HTTP (which store, if any, they see); they keep the memo and the single-flight either way. | R-r1 (C4); the scope is ours: a foreign head would be another lineage (a switch to another app's rows). |
| §11.1: `emberTest` | `harnessReplicas.layout = "pull"` (internal, not an entry point, like `harnessCatalog`) makes `t.syncReplicas()` deliver through the applier's pull variant: one lineage (`[1, "harness"]`), a snapshot at a shard's first sync or after its group changed, then coalesced deltas. No R2, no checks: the harness syncs when the test says so, as with push. | The runtime's tests own restores, losses and caches. |

**Tests** (§16 rows):
- `test/replicated-pull.test.ts` (the `replicas` project; a target's engine in one Durable Object, `global:main`'s publisher in another, over slice 1's `FakeR2`, the pull's clock fake):
  - the decision table, row by row, and coalescing;
  - the applier's pull variant: a switch recording the pull row, M3 (a snapshot at or below the mark dropped), a stale plan, M8 (a refused row aborts the switch and its transaction);
  - end to end: first load (`pending` → `ready`), deltas, a coalesced catch-up in one call, a gap → snapshot, a missing or corrupt object (hash mismatch) → the copy kept, an uncached re-read, the repair, `global:main` restored past the head → new lineage, restored with nothing new → no switch, a target restored → deltas, the head lost → new lineage, a gradual deploy (another `g`) waits, M3 end to end, a failing R2 with exact head GETs (6 over 7 checks).
- `test/replicated-pull-shard.test.ts` (the `replicas` project; real Shard DOs, Miniflare R2, the pull clock fake):
  - first load waits for the check;
  - C2 by request with exact bounds (seen at the last check + `staleness`, not 1 ms before) and by `headTtl` (the memo until `headTtl`, R2 from then on);
  - a coalesced catch-up (a row changed five times while idle is written once, in one applier call);
  - `waitMs` exceeded → background completion;
  - a switch observed by concurrent queries: never partial;
  - M3 (a delivery in a hook between fetch and apply) and M8 (a refused row in a switch);
  - a failing R2 across three targets in one isolate: exact head GETs per backoff step;
  - C4: 100 targets in one isolate (50 staggered, then 50 as one burst after `headTtl`), one head GET each time;
  - D-55: a live replicated subscription arms the alarm at the last check + `staleness`, the alarm's check reaches the subscriber, and a subscription to other tables arms nothing;
  - `EMBER_REPLICAS` absent from `ctx.env`.
- `test/singleton-guard-pull.test.ts`: a check, a catch-up and a switch on a warm, a cold (evicted) and a warm-again shard, each `NONE`.
- `test/replicated-publish-inert.test.ts`: the flag-off push target has no puller and no pull row.
- `packages/testing/test/testing.test.ts`: the harness's pull layout.
- **The head's cache** (R-r1's verdict, its own commit): `test/replicated-pull.test.ts` checks `cacheApiLayer` (the `Expires` header rounded up, the read time carried, a round trip through Miniflare's `caches.default`, two scopes apart), two isolates over one colo's entry (served by the fill's read time, refused at `headTtl` after it, the memo in front, an older entry never replacing the memo), a cached head below the target's copy (it stays: rows, mark, no split), the decision table never moving a copy back nor skipping a seq whatever the head's source (4,000 generated heads, holes included), and a cached object failing its SHA-256 deleted and replaced from R2 within the check (A9); `test/replicated-pull-shard.test.ts` checks a cold isolate served by the colo's entry until `headTtl` after the fill, then R2, on Miniflare.
- **Review A** (each probe a test): in `test/replicated-pull.test.ts`, A1 (a memo hit from an earlier read is not uncached: a lower gen is re-read, and a Cache API hit is never uncached), A2 (a hung head GET and a hung object GET each time out, free the shared read, back off with the alarm armed, exact GETs), A3 (two targets switching to one snapshot share one fetch; a switch to another waits for them; exact order and GETs), A4 (the reviewer's scenario: a push resync page after a pull switch, then a pull, gives the full copy; a push delta likewise), A5 (the applier's gap check `mark < prev` → `stale`, and end to end: the copy restored lower between the plan and its apply → stale, then deltas from the real mark), and the randomized code-level check below; in `test/replicated-pull-shard.test.ts`, D-55 with exact `getAlarm()` after a client close and after `webSocketError` (A6).
- **Not in this slice:** `ember replicas migrate` and the layout floor (slice 3).

**Model.** Unchanged: the pull side refines it. `tFetch`/`tApply` are the decision table and the applier's re-validation as built. The model's apply skips a delta of another lineage and stops at a hole; the applier refuses the whole stale plan, and the next check starts over. The model's next check may be cached or uncached; the check as built re-reads uncached at once, which is one of those schedules. The isolate's pacing, the wait and the alarm only decide *when* a check runs, which the model leaves free. `replicated-pull.ts` joins `REPLICATED_MODEL_PATHS`. One laptop run of `test:model:replicated all` under the heavy lock, at this slice's head: every facet complete with no violation, every seeded bug caught on its invariant, every masked seed complete. Times: `core` 37 s, `push` 50 s, `push-restore` 63 s, `push-lineage` 44 s, `push-drain` 29 s, `masked-14` 39 s, `masked-17` 45 s, `masked-22` 41 s, each under the 2-minute limit.

**The model's blind spot, and the code-level check (gotcha 11, review A5).** The model imports no runtime code: it checks the protocol, not the head source's memo, which is where review A's blocker lived (A1: a memo hit labelled "uncached" let a target adopt a lower gen from a head up to `headTtl` old, while the model's "uncached" read always reached R2). `test/replicated-pull.test.ts` "the pull as code, randomized" closes that gap: 150 seeded runs of 70 steps over the real `HeadSource` (two isolates on one fake R2), `decide` and `coalesceReplicaRows`, with a stand-in for the applier's pull variant (its re-validation included); writes, compactions, restores of `global:main` to an earlier state (a new lineage of a higher gen) and clock moves, and checks of a random target in a random isolate (an eviction re-creates a target anywhere). After every check: the copy never moves to a lower gen, and it equals a state the source had at its lineage and mark. Seeded, each review bug is caught: A1's `uncached: m.r2` by this check (run 34: a target held gen 8 and moved to gen 3, from a memo of an earlier check), by the A1 probe test and by the two-isolate cache test; the applier's gap check removed (`seq < p.prev`) by the A5 unit test and the end-to-end case; A6 (a re-arm on a client close only) by the D-55 test's `webSocketError` step.

## Appendix E: slice 3 as built (#220)

**What shipped.** The pull layout is live outside tests: an environment runs it once `ember deploy` binds `EMBER_REPLICAS` with `EMBER_REPLICAS_LAYOUT=pull` (a new environment) or `ember replicas migrate` committed it (an existing one). The runtime: the layout var and the commit (`pub_layout`, `replicasLayoutOf` in `config.ts`, the publisher's `commitLayout` in `replicated-publish.ts`), marked heads (`layout: "pull"`) and the targets' rule to act on marked heads only (`decide` in `replicated-pull.ts`), the durable pause (`rep_paused`, `refuseIfPaused` in `shard.ts`, `UnavailableReason` `"maintenance"` in the server's `errors.ts`), the migration's admin endpoints (`replicasMigrationEndpoint` in `admin-api.ts`, the `replicaMigration` RPC in `shard.ts`), push off in the committed layout (the drain, the target rows of `registerShard` (`noTarget`), the post-restore resync and the 4a1 announcement), the paged deletion of push's rows, the admin resync `{ all }` in the pull layout, and the cost notes (`replicatedDeployNotes(…, "pull")` in the server's `replica.ts`). The CLI: `src/deploy/replicas.ts` (the decision, the floor, the bucket), `src/deploy/plan.ts` (the two bindings), the registry columns (`environments.rep_layout`, `environments.rep_migrate`, `deployments.replicated`), `src/replicas-migrate.ts` (`ember replicas migrate`), and the replicas bucket in `ember destroy`. The model: `test/replicated-model/migrate.ts` (below).

**Where the test-only flag still decides.** `__EMBER_REPLICAS_TEST__` (`REPLICAS_TEST_FLAG`) no longer gates the publisher, the puller or anything a deployed Worker runs: the layout var and `pub_layout` decide. The flag now holds only (1) the test knobs (`replicasTest`: clocks, debounce, the cap, hooks, the push RPC counter) and (2) the default layout of the runtime's `replicas` Vitest project, where every object runs the pull layout unless a test sets `replicasTest.layout` (`null` stands for "no var": push). Every runtime test project binds `EMBER_REPLICAS` (`wrangler.test.jsonc`), so the binding alone stays inert there, as in a deployed Worker without the var (`test/replicated-publish-inert.test.ts`).

**Departures and clarifications** (D-73 answered the three questions raised while building; the rest were decided where the note was silent):

| Where | As built | Why |
|---|---|---|
| §14 (D-73 Q1): registrations in the pull layout | **Corrected:** `global:main.registerShard` stays the catalog's RPC in both layouts (the `global` layout's first and daily registration, the `buckets` layout's 4a1 forward); in the pull layout it writes the catalog's row only, no target row. What stops is what only replication used: a target's post-restore `registerShard(…, { resync: true })` and the 4a1 announcement (`bcast_pending` stays owed, unsent). `firstRegistration`/`dailyRegistration` stay in the allowlist (`removedBy` "#218"); `test/singleton-guard-pull.test.ts` holds the two replication-only calls at 0 and shows them back under `migrating` without a pull copy. | `ctx.shards` and the dashboard read the catalog; only the target list is replication's. |
| §11.3 steps 4–6 (D-73 Q2): how targets tell "migrating" from "committed" | Heads carry `layout: "pull"` once `pub_layout` is committed, and a target acts only on a marked head (an unmarked one is "wait"). Resume writes `pub_layout`, waits (at most two publisher turns) for a marked head in R2, then clears `rep_paused`; without one it answers `not_published` and the CLI retries. At boot, a marked head re-commits (a restore of `global:main` to before step 6, after it, under `migrating` or under `pull`) and clears a stale pause only when it is of the lineage `rep_verified` records (below, Gitar on #370). After the wait, resume checks that the marked head is still of the verified lineage (review A-m3): a turn of the wait that started a new lineage answers `lineage_changed` with the pause kept, and the CLI verifies again. The log is collected only once committed and no push row is left (below). | Abort before step 6 must leave targets as they were, and a restore after step 6 must not strand the pause. Both edges are tested (`test/replicated-migrate.test.ts`) and are seeded bugs of the model. |
| §11.3 step 4: the layout during the migration | A third value of the var, `EMBER_REPLICAS_LAYOUT=migrating`: the publisher runs beside push and does not commit; push keeps serving (its drain waits for the publisher's boot check, so it never delivers from a log the boot check would reject). | Step 4 needs the publisher without the commit; the binding alone cannot say it, since every test project binds it. |
| D-73 Q3: what a "new" environment is | `environments.rep_layout` and the deployments' `replicated` column decide; when the registry cannot tell (no registry, or deploys an older CLI recorded), `global:main`'s admin status; when neither answers, a deploy that creates the Worker. Anything else stays on push with the migrate note. No R2 for the token: a new environment warns and stays on push. `EMBER_REPLICAS_LAYOUT` is stripped from `ctx.env` like `EMBER_REPLICAS`. | As approved. |
| §11.4 row 3: the admin endpoints | Level 31 (30 went to #218 slice 6a′, `shards-buckets`) also adds `GET /api/_ember/replicas/migration` (the status the CLI reads before every step and after a lost answer) and `{ abort: true }` (clears the pause, refused once committed). Refusals are 409 with `error.code`. Every call first runs the publisher's boot check if it has not run in this instance, so a marked head re-commits before the status or an abort can see "migrating"; a boot check that could not read R2 leaves the layout unknown, so every call but the status is refused with `not_booted` and the status says `booted: false` (review A-m2). `replicas/publish` is advertised by every runtime from level 31. | The CLI must be resumable from the runtime's own answer, and abort is a step the note names. |
| §11.3 step 3: the pause and group commit | A replicated write refused by the pause fails alone in its group-commit batch (as the cap's `LimitExceeded`): the batch's other items commit. `refused` counts commit attempts, a client's retry included, written after the rollback. Whether the pause is set is memoized per object (set by the pause, corrected by the first commit that reads it absent; a restore restarts the object), so a push environment that never migrated reads nothing extra per replicated commit (review A-n1). | "Other writes … continue" includes writes batched with a refused one. |
| §11.3 step 3: the pause and scheduled jobs (review A-M1) | A scheduled or cron mutation job whose replicated write the pause refuses is not charged an attempt: it goes back to `pending`, due after the refusal's `retryAfterMs` (30 s), with `attempts` unchanged, as a job deferred on the catalog gate (`deferMutationJobs`) or a failed dispatch. The cap's `LimitExceeded` stays charged (it is deterministic). | The pause is transient and may last longer than a job's retries (a verify mismatch keeps it); no client is there to retry a job. |
| §11.3 step 6: deleting push's rows, and the log's GC (review A-M3) | `global:main`'s alarm deletes `_ember_bcast_targets` in pages of 10,000 (one page per turn) once committed, after the pause is cleared; no RPC to their targets. The publisher collects the log only once committed **and** no push row is left: until the last page, the log keeps every row a push row's cursor needs. A push that comes back (a Worker deployed without the bucket by an older CLI or a dashboard rollback, §11.2) before the last page delivers from where each row stopped; after it, it finds no target, each shard registers again (daily, or at its next start) and gets a full copy. | §7.2's page size; the note's order (delete, then resume) would lengthen the pause with the number of targets, and the gate gives the same guarantee without it. |
| §11.3 step 7: recording | `environments.rep_migrate` holds the record (steps, bookmark, previous version, bundle hash, pause, lineage, verify, `pauseMs`, `refused`); the lock is the directory lock (`dir_op`, operation `replicas-migrate`), so `ember deploy` and `ember shards directory migrate` refuse while it is held. The lock is kept after a failure past step "locked" (the pause may be set with its answer lost); `--unlock --yes` frees only this operation's lock. | One lock for the registry's whole-environment operations. |
| §11.3 abort | `--abort` deploys the version deployed before the migration again (`previousVersion`, recorded at step 2) when step 4 may have run, then clears the pause. Resumable. Refused after the resume, or when the runtime answers `pull` (a resume whose answer was lost). After an abort, a restore of `global:main` into the window brings the pause back; `--abort --yes` again clears it (the runtime cannot tell it from step 3's pause). | "Redeploy without the binding" made exact: the previous bundle, not a rebuild. |
| §11.2: the floor's input | `@freecorps/ember-runtime`'s `package.json` declares `"ember": { "replicasLayout": 1 }`; the CLI reads it from the bundled runtime (`runtimeReplicasLayout`). | No version arithmetic. |
| §11.2: when the registry may lag `global:main` (Gitar and review A-M2 on #370) | **The floor's registry input is written before the commit:** migrate records `rep_layout = 'pull'` under its lock before it sends the resume, so a lost answer, a CLI that dies after it or a registry write that fails after it cannot leave `global:main` committed while the registry says push; `--abort`, the one path that can still find the runtime uncommitted, reads the status first and clears `rep_layout` before it deploys. While `rep_migrate` holds an unfinished migration (any step but `done` and `aborted`, its lock broken with `--unlock`), an ordinary deploy reads `global:main`'s status whatever the registry records: committed, it sends `pull` and warns to run migrate to record it; not committed or unreadable, it is refused. Otherwise, unless `rep_layout` is `pull`, a deploy to an existing Worker reads the status whenever an earlier deploy may have had replicated tables, and a `pull` there is the floor. A deploy carrying `pull` writes `rep_layout` before its deployment row. After a migration ended, a deploy reads `GET …/replicas/migration` and warns when the pause is set (a restore into the window, review A-m6). These reads send the admin token only where `checkCredentialUrl` allows (review A-m5). A `global:main` with `pub_layout` committed and no binding logs an error at boot. | The floor must not depend on a registry write that a crash or a broken lock can separate from the commit. |
| §11.3 step 4: the migration's deploys and the stale-upload check | `ember replicas migrate`'s deploys (step 4 and the abort's) run under the directory lock with the directory migration's deploy checks: the deployed bundle's hash, 100%, and the stale-upload re-check before the deploy call and after it (another upload since its own stops the step; a re-run resumes). | Step 4 must deploy the version it recorded, never over a newer upload another tool made: the same rule as the directory's `migrate`. |
| §11.3 step 6: resume answering `not_published` (Mira on #370) | The resume commits, then runs at most two publisher turns for a marked head; without one it answers `not_published` (committed, pause kept). The CLI tries 15 times in all, 2 s apart, before it stops with the pause kept and the lock held (a re-run resumes). | A turn that defers a group or meets an R2 error must not leave the pause to the operator. |
| §11.3 step 6, after the commit: a lineage that moves, and the pause (Mira's second review on #370) | **No change to the runtime's order:** a turn of resume's wait that starts a new lineage (R2 lost the head, so its CAS failed) answers `lineage_changed` with the layout committed and the pause kept, and only a resume of a verified lineage clears it. Verify is answered in the committed layout as before it (pause and abort are refused there, verify is not), so the CLI verifies again and resumes with that lineage, also from `--resume` after a lost answer; the message says the layout is committed. `not_published` after the commit likewise keeps the pause until a resume finds a marked head (the CLI's 15 attempts, then a re-run). Clearing the pause on the commit, or on the boot's own new head, was rejected: writes would resume on a lineage nobody verified. The model's `migrate-lineage` facet (R2 losing the head once) found one double fault the runtime leaves to the operator: after the migration, R2 loses the marked head and a restore of `global:main` brings the pause back; the pause stays until a verify and a resume, which `ember deploy`'s warning names (below). | A lineage that moves after the commit must not strand the pause, and the verify must stay of the committed lineage. Tests: `replicated-migrate.test.ts`'s A-m3 case (pause and abort refused, verify and resume finish), `replicas-migrate.test.ts`'s "a lineage that moved after the commit"; model bug 33 (verify refused once committed: I2). |
| §11.3 step 6 and the boot: the pause clears only on a verified lineage (Gitar on #370) | **`rep_verified`** in `global:main`'s meta, beside the pause: the lineage a matching verify recorded, kept after the commit; a fresh pause and the abort delete it with the pause's write, so a verify never carries over to a later run (manager's review and Gitar on #370; model facet `migrate-rerun`, bug 35). Resume also refuses `not_paused` before a commit when the pause is gone (a restore to before it: writes since are in no verify), and the CLI pauses and verifies again (model bug 36). The boot check re-commits on any marked head but clears the pause only when that head is of the recorded lineage; resume acts on the record only: without a `lineage` it uses it, and the CLI's `lineage` must equal it (an assertion, never a substitute), before the commit and after it, else `not_verified` and the CLI verifies again; the status reports `verified`. A restart after a lineage moved during resume's wait therefore keeps the pause for the CLI's verify and resume. A restore can roll the record back: to a point after the verify (review P2's case, and D-73's restore to before step 6), it comes back with the pause and the boot clears it; to a point between the pause and the verify, the boot re-commits and keeps the pause, the status shows it with `verified: null`, and `ember deploy` warns and names `POST …/migration/verify`, then `{ resume: true }`. Gitar's suggested rule (unpause only when not committed locally) was not taken: under the `pull` var the Shard commits before the fence, so P2's restore would stay paused, and a restore to before the commit after a lineage moved would still unpause on an unverified head. | Writes resume only on a verified lineage, on every path, without losing P2. Tests: `replicated-migrate.test.ts` "a lineage moved after the commit, then a restart before the resume" (failed before: the boot cleared the pause) and "a restore … to before the verify"; P2 and D-73's restore unchanged; model invariant I6 and bug 34. |
| §11.3 step 6: the CLI's lineage asserts `rep_verified`, never stands in for it (Gitar on #370, r4856503900) | Resume used `op.lineage ?? rep_verified`, and wrote the CLI's lineage into `rep_verified` before the commit. A CLI that paused again after `not_paused`, then died before saving its step, came back at `verified` and sent the old run's lineage: the fresh pause had deleted the record, and the commit went through with no verify of the writes in between. Now resume commits or unpauses only when `rep_verified` equals the lineage it resumes, checked before the commit and again before the pause is cleared (a verify the wait let in may have recorded another), else `not_verified`; it no longer writes the record. After the commit the rule is the same: pause and abort are refused there, so only a verify rewrites the record, and the CLI's answer to `not_verified` is that verify. The CLI saves `step: "deployed"` before it pauses again, and treats `not_verified` like `lineage_changed` (verify again). Each other step transition was checked: the record never says more than the runtime holds (the PR lists them). | A resume stands only on a verify of the current pause, whatever the caller's record says. Tests: `replicated-migrate.test.ts` "the CLI's lineage asserts the record" (failed before: 200, committed), `replicas-migrate.test.ts` "a crash between that pause again and the record" and "a resume refused `not_verified`" (each failed before its fix); model bug 37 in `migrate-rerun`. |
| §11.3 step 5: what `verify` replays | The snapshot, then `chainFrom(e, e.snap.seq)`: the chain a target's switch applies (`chainFrom` moved to replicated-publish.ts, shared). A group absent from the head whose snapshot waits for a later turn (`SNAPSHOT_TURN_BYTES`) makes the verify answer `ready: false` ("group g's snapshot is pending"), so the CLI waits instead of reporting a mismatch (review A-m1); a group above the cap is reported with `r2: null`. | The publisher's heads always start a group's deltas at its snapshot, so the two agreed already; sharing the function keeps them from diverging. |
| §8.4: admin resync | `{ all }` starts a new lineage (`resyncAll`; before #811 a new snapshot of every group in the same one) and answers `targets: null`; `{ shard }` is refused (`NotSupported`). | Targets are not enumerable in the pull layout, and one that is up to date reads no snapshot of its own lineage. |
| D-55 (slice 2's review A8) | Unchanged: `pullLive` still scans the query entries on each arm. | The scan is per arm, not per request, and bounded by the shard's live subscriptions; no measurement asked for the counter. |

**C1 and E1, exact** (`test/replicated-publish-shard.test.ts`, all 50 targets through real `registerShard` calls (review A-n3), the drain's RPC counter): global:main writes 12 rows per replicated write at 5 targets and 12 at 50 (asserted exactly); push RPCs: 0; target rows: 0.

**Tests** (§16 rows):
- `packages/runtime/test/replicated-migrate.test.ts` (the `replicas` project, real Shard DOs and Miniflare R2, through the admin routes the CLI calls): the whole migration from push targets (status, `not_bound`, the pause's idempotence, `Unavailable`/`maintenance` with `retryAfterMs` 30,000 on a replicated write while a note commits, also batched, unmarked heads under `migrating` with the targets on push's copy, refused attempts counted, verify, `lineage_changed`, resume, `pub_layout`, `layout_committed`, every target switching to `global:main#pull`, 0 push RPCs, 0 target rows, resync `{ all }`); abort before step 6 (targets ignore the unmarked heads, push keeps delivering every row, nothing collected); a restore of `global:main` to before step 6 after the commit (the boot re-commits and clears the pause), under `migrating` and under `pull` (review P2); a scheduled job whose replicated write the pause refuses, pending with 0 attempts throughout the pause and run once it ends (A-M1); the log kept while 25,000 push rows remain after the commit, then collected (A-M3); a boot check that cannot read R2 (`booted: false`, `not_booted`, A-m2); a new lineage during resume's wait (`lineage_changed`, the pause kept, A-m3; pause and abort refused once committed, verify answered, and the resume of the new lineage clears the pause: Mira on #370); a restart after that lineage moved keeps the pause, and a restore to before the verify re-commits and keeps it until a verify and a resume (`not_verified` before the verify) (Gitar on #370); a restore to before the pause refuses `not_verified`, then `not_paused` after a verify without the pause; after a fresh pause with no verify, a resume of the old run's lineage refuses `not_verified` with nothing committed (Gitar on #370). `test/replicated-publish.test.ts`: verify waits for a deferred group's snapshot and reports a group above the cap (A-m1).
- `test/replicated-publish-shard.test.ts`: C1/E1 above; the paged deletion (25,000 rows: 15,000, 5,000, 0) and the alarm's deletion with no RPC; C3 with no target row.
- `test/singleton-guard-pull.test.ts`: D-73's guard test (no replication-only RPC from a pull target; both back under `migrating` without a copy).
- `test/replicated-publish-inert.test.ts`: the binding without the var is push, unchanged.
- `packages/cli/test/replicas-deploy.test.ts` (the fake account): a new environment's bucket and bindings and the layout recorded; a re-deploy is a no-op; a never-replicated environment adding a table is new; an environment already on push stays on push with the note; the status-based decision; no R2; a schema without replicated tables; the floor (registry, then status, and a commit the registry missed); an unfinished migration refusing an ordinary deploy; a resume committed whose answer was lost, `--unlock`, then a deploy that keeps `pull`, and one never committed that is refused (A-M2, through the real `replicasMigrateCommand` and `deploy`); the pause after an ended migration reported (A-m6); the status reads' URL check (A-m5); the reserved vars; the lock; migrate's `migrating` deploy; `ember destroy` deleting the bucket.
- `packages/cli/test/replicas-migrate.test.ts` (an in-memory runtime with failure injection): the whole command with the measured pause; a crash or a lost answer after each step, resumed; a verify mismatch (pause kept, lock held); a lineage change re-verified; verify never ready; every precondition refusal; no recorded bundle; the lock and `--unlock`; the PITR window; abort at each point, a crashed abort resumed, the pause a restore brings back after an abort; `rep_layout` recorded before the resume is sent and taken back by the abort before its redeploy, and a re-run after a resume that never committed (A-M2); `--dry-run`.
- Unchanged and passing: `packages/flags`, `examples/files-auth-jobs/test/replicated.test.ts` (no var: push).

**Model** (`test/replicated-model/migrate.ts`, job `migrate`). A small state machine of its own over model.ts's search: `global:main`'s storage (writes, the log's GC mark, one push row, `pub_layout`, `rep_paused`, its lineage), the deployed var, the CLI's steps and abort, R2's head (marked or not) and one target; two writes, two crashes of `global:main` at any step, one point-in-time restore of it, which rolls back its storage only (`pub_intent` with it: slice 1's boot rule then starts a new lineage, which the model checks too; so does a missing head), and, after the migration, one deploy of a Worker without the bucket (an older CLI or a rollback, §11.2: no publisher, so push drains again from the push row while the alarm has not deleted it; review A-M3). The fault-free schedule that I2 runs includes the operator's next `ember deploy` after such a deploy (it sends `pull`, the floor), since without a publisher no boot check clears a pause a restore brought back; `ember deploy` warns about that pause meanwhile (A-m6). A second facet, `migrate-lineage` (Mira on #370), lets R2 lose the head once, before or after the commit, with one write, one crash, the abort and one restore: the CLI's record keeps the verified lineage, and resume answers `lineage_changed` before the commit or after the wait, with the pause kept, so the CLI verifies again. Its fault-free schedule includes the operator's steps once R2 lost a marked head and a restore brought the pause back: the next `ember deploy`, then the resume RPC its warning names. Invariants: I1 (push never leaves the target off the source's state), I2 (convergence: the pause ends and the target holds the source's rows, by pull from a marked head once committed, by push otherwise), I5 (abort safety: before `pub_layout` was ever written the target keeps push's copy) and I6 (Gitar and the manager's review on #370: resume commits a lineage, and once committed the pause is cleared on a marked head, only when a verify checked that lineage against `global:main`'s rows as they are then, same seq and same rows; `global:main` keeps `rep_verified`, which a restore rolls back and a fresh pause and the abort delete, and the fault-free schedule includes the operator's verify and resume after the migration when the boot keeps a pause). A third facet, `migrate-rerun`, runs a second migration after an abort, with a write between, a restore, and the operator's resume without a lineage; it also puts the CLI's record behind `global:main`'s: the CLI may die between stepping back to `deployed` after `not_paused` and pausing again (it then verifies again from its record), and the operator may pause by hand while the record says `verified` (a fresh pause: `rep_verified` deleted under the CLI's lineage). With the CLI's order fixed, that crash alone never reaches a resume on the old lineage, so the hand pause is what lets I6 check the runtime's rule on its own. Seeded bugs, each caught: 28 (a target acts on an unmarked head: I5), 29 (the log collected before the commit: I1 or I2), 30 (the boot does not re-commit on a marked head: I2) and 31 (resume clears the pause before a marked head is in R2: I2, through a restore) 32 (review A-M3: the log collected while a push row is left: I1, a push deployed again after the commit sends past the hole) 33 (Mira on #370: verify refused once committed, so a lineage that moves after the commit is never verified again: I2, in `migrate-lineage`) 34 (Gitar on #370: the boot unpauses on any marked head: I6, in `migrate-lineage`, through a lineage moved during resume's wait and a restart before the CLI verifies again), 35 (a fresh pause and the abort keep `rep_verified`: I6, in `migrate-rerun`, a second run's resume without a lineage commits on the aborted run's verify) 36 (resume commits without the pause held: I6, a restore to before the pause, then a write after the verify) and 37 (Gitar on #370: resume trusts the CLI's lineage without `rep_verified`: I6, in `migrate-rerun`, a verify without the pause after a restore, a write, the operator's fresh pause, then the CLI's resume of the old lineage commits). Bug 35's shortest trace is now that hand pause too (a fresh pause that keeps the record). The facets: `migrate` 1,021,025 states, complete, 43.7 s (a missing head now starts a lineage at the first boot too); `migrate-lineage` 363,618 states, complete, 13.4 s; `migrate-rerun` 82,354 states, complete, 2.9 s; job `migrate` 62.3 s on the laptop, about 93 s at 1.5× on a slow runner (limit 120 s); bugs 28–37 caught after 4, 8, 13, 10, 13, 12, 11, 11, 10 and 11 steps (1, 2,209, 20,374, 5,909, 50,561, 1,197, 9,734, 3,948, 6,499 and 3,963 states). A trace is the path to the state plus the steps that broke the invariant there. Crashes are bounded: the model's boot check does not PUT a head (the code's does, for a new lineage), so a crash between it and the next publish starts one more lineage, a fresh nonce, each time.

**A bug seeded in the code** (gotcha 11): D-73's own edge, model bug 28, in `replicated-pull.ts`'s decision (`if (!h || !e || h.layout !== "pull") return { kind: "wait" }` with the marker test removed, so a target acts on an unmarked head). The `replicas` project then fails 4 tests, among them `replicated-pull.test.ts`'s "a head without the layout marker … is wait" (it decides `apply` instead) and `replicated-migrate.test.ts`'s migration (each target holds `global:main#pull` beside push's `global:main` under `migrating`, before the commit); restored, both pass. Review A's seed, one level down: the boot's re-commit on a marked head no longer clears a pause when the layout is already committed (`(!this.committed || readPause(this.db))` reduced to `(!this.committed)` in `bootCheck`). Under the `pull` var the Shard commits before the fence, so a restore of `global:main` into the pause after the migration stays paused for good. `replicated-migrate.test.ts`'s "a restore … into the pause after the commit, deployed with `pull`" (review P2) catches it (`pub_layout` and `rep_paused` both left); restored, it passes. Run against the code before review A's fixes, each new runtime test fails on its own assertion: the job `failed` after 3 attempts (A-M1), the log empty with 40,002 push rows left (A-M3), the status without `booted` (A-m2), the resume answering 200 after a new lineage (A-m3), and the verify `ready: true` with a deferred group (A-m1).

**Not in this slice:** R-r2's remote run (the script and its Miniflare dry run are in `docs/spikes/remote/`, `replicated-rr2.md`; run three times since: C1 and E1 met by run 1, C2 by run 3: §16), and the follow-ups F1–F10.
