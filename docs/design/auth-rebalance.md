# Rebalance of the sharded Auth DO (#217 slice c8)

Status: **Deferred: not approved for implementation** (owner, 2026-12-08, D-49 on #250); follow-up issue #327. Not part of epic #250. It is to be built when a real app needs to move existing users off shard 0; `ember auth shards enable` already spreads new users over N shards ([`auth-sharding.md`](auth-sharding.md) §11.2).

This note holds the rebalance, slice c8 in two PRs (c8a, the move; c8b, clients, keys and the command), as revision 6 of [`auth-sharding.md`](auth-sharding.md) specified it (commit 25d263f0 on PR #300's branch). The text was moved, not rewritten, when that note was accepted without it. It keeps revision 6's section numbers (§11.3, §11.3.1–§11.3.9, and §17, §18, Appendix B and Q13 for the moved rows), so the references in auth-sharding.md's Appendix A resolve here. Every other section number in this note points into auth-sharding.md.

## What it depends on in auth-sharding.md

The rebalance builds on c1–c7b as accepted, and needs back the parts that the acceptance dropped from them (§R below):
- tags and placement (§2.2–§2.3): a user id's tag names G, the shard that holds the user's forwarding row; the rebalance adds the stored home bucket `hv`, which every placement hook reads instead of the id's tag;
- the per-user meta `_ember_auth_user_meta(userId, uver, deletedAt)` (D-c18), to which it adds `hv` and `epoch`;
- the uniqueness directory with bindings (§5), whose `query`, release and adopt it extends with moved markers, `rehome` and `markerCheck`;
- the per-pair queues that never park (§5.2, D-c19), to which it adds the per-user waiting table and a control queue per pair;
- the org tier (§6): `_ember_auth_refs`, the member-user copy ordered by `uver`, the membership mirror with its tombstones and 7-day age rule;
- c5c's per-user inbox on app shards, `sev` and the gap recovery (§5.2, §10.1), which `sessionRekeyed` and the `sev` rows in the snapshot extend across moves;
- `enable` and its directory backfill (§11.2): no move starts while `legacyProbe` is on;
- (b)'s feed (§7.2): shard 0 keeps 16 pages, which bounds the rebalance's rate;
- the React Native client's adoption of `set-auth-token` (§15 row 23, D-c20), which ships with #328 before c1 (D-51).

## Model R's code

Model R is `docs/spikes/auth-sharding/move-model.ts`, described in `docs/spikes/auth-sharding/README.md`. Its move jobs stay there, and #250 plans no CI row for them. Its no-move part goes to CI with the slices that rely on it (D-52, auth-sharding.md §18): c5a moves it into `packages/auth/test/move-model/` and runs R2 and R3 with `moves: 0` in CI's `auth model` row, and c5c adds R17 and R18 with `moves: 0` and R19 (which has no move), each with the seeds that need no move. c8a would add the move jobs and seeds next to them, with their own CI row (§17 below).


## 11.3 Rebalance: moving users to their natural shard (`ember auth shards rebalance`)

After the backfill, every legacy user still lives on shard 0. With the backfill alone, an existing app that hit the knee gets relief only for users created afterwards: its morning burst of existing users still lands on shard 0 (A3). The rebalance moves those users to `D(email)`, with every row that belongs to them. It also moves every user whose home differs from `D(email)` for another reason:
- OAuth users created on a random shard;
- IdP-initiated SSO users (§6.6);
- users whose email changed, as often as it changes (a user can move more than once, RB3).

Revision 2 specified the move in five steps and left its model to c8. Both re-checks found it unsound as written (RA1, RA3–RA6, RB1, RB3). Revision 3 replaced it with the protocol below, model-checked as model R (`docs/spikes/auth-sharding/move-model.ts`). Revision 4 adds the directory side of the move (RC1, RB3-1): U's bindings move with U, and a directory `query` never answers `free` for a key U holds. It also refuses sign-in while frozen (RB3-2) and forwards API keys by id (RC3). Model R now checks all three, with a rival user V and the invariant "no key bound to two users" (§11.3.6). Revision 5 ties D's rehome epoch to the binding (A4-2), holds a user's waiting messages per user on the receiver instead of at a queue head (RB4-4), and checks both with V moving and a third user W (§11.3.6).

Whether c8, which implements the rebalance, is built at all is the owner's call (Q13).

**Preconditions** (RB3-12). The CLI and S's alarm refuse `rebalance` while `legacyProbe` is on, that is, until the backfill of §11.2 has completed and been verified. Before that, a legacy user's key may have no directory entry, and a move would leave a rival's sign-up with nothing to dispute. This is seeded as `rebalance-before-backfill`.

### 11.3.1 Per-user state the move relies on

`_ember_auth_user_meta(userId PRIMARY KEY, hv, uver, epoch, deletedAt)` lives on the user's home and moves with the user:
- **`hv`, the home bucket**: a virtual bucket whose shard is the current home (`hv mod N` = H). A new user's `hv` is its id's bucket. A move sets it to a bucket of T: `place("email:" + email)`, since T = D(email). c1 adds the column and makes every placement hook read it instead of `bucketOfTag(user.id)`: the session hook (id and token), and the placement of accounts, factors, passkeys, user-owned API keys and wallets (§2.3). So a session created after a move is tagged with T (RA1).
- **`uver`, the per-user version.** It goes up by one in the transaction of every change of the user row (the journal trigger increments it). It is copied by the move, so it never restarts. It replaces revision 2's per-shard `hseq` everywhere: the member-user copy (§6.3), profile sync (below) and the move itself (RA5, RA6, RB1).
- **`epoch`**: the number of moves the user has started. **The freeze increments it** in its own transaction, and every message of the move carries the new value. An abandoned move keeps its epoch, so the next move is newer than any message of the abandoned one (RC21).
- **`deletedAt`**: set when the user is deleted. The row is kept for 30 days as a tombstone (RA7, below).

### 11.3.2 Routing after any number of moves (RA1, RB3)

A user id is never rewritten, so its tag keeps naming the shard G = `shardOf(id)` (shard 0 for a legacy id). **G holds the user's forwarding row, `_ember_auth_moved(userId, home, epoch)`, and every move rewrites it in place**, by epoch. G is the user's `uid` directory, placed at the shard its own id names.

Why on G, and not a `uid` directory keyed by `place("uid:" + id)`, as RA1 and B suggested:
- **A user that never moved pays nothing.** Every user created at N > 1 is created on the shard its id names (D-c3), so its home is G, and its id routes with no lookup. A `uid` directory on another shard would add an entry, a reservation or a hop for every user, moved or not.
- **Ids never conflict.** They are unique by construction, so G's row needs no reservation protocol, only an epoch-ordered pointer. That is the part of §5 that a `uid` directory would have reused.
- **The cost is a cold hop for moved users.** A lookup by a moved user's id (an admin action, a #235 command, `/verify-email`'s `userId`, O's read of a member by id) pays one redirect through G. Hot traffic does not: sessions are re-keyed on T, and the hook tags new ones with `hv`.

**The forwarding rules.**
- A shard that holds no copy of U and is G answers `moved(home)` from its row.
- A **former home** that is not G forwards to G. Reached from G, it forwards to its successor. It keeps one row per moved user, plus one per live session it had re-keyed (old token hash and old session id) and one per API key U owned (the key's **row id** and its hash, RC3).
- An **INCOMING copy** (a move's target before activation) is invisible to routing. Only G's row, or a former home's successor pointer, names it, and it answers `AUTH_BUSY` until it is active. The model found that an INCOMING copy on G must not hide G's own row (§11.3.6).
- **The router** (§4.1) checks local presence first for a placement value whose tag does not name the executing shard: T serves U's rows although U's id names G.
- **Bound.** While a copy is active, every entry point by id or token reaches it within 2 redirects. A session token tagged with a former home F ≠ G goes F → G → T. G's row names the home before the home activates, so G is never stale for an active copy. A **key lookup** starts one hop earlier, at D(key) (RB3-17): before the key's `rehome` lands, a username sign-in goes D → S → G → T, 3 answers while U is active. During a handoff window (below), an entry point reaches `AUTH_BUSY` within 3 redirects. The Worker therefore follows up to 3 `moved` answers, and a fourth is `AuthRouteLoop`. Revision 2's single redirect was not enough (RB3).
- **The Worker's per-isolate cache is a hint.** It is evicted on a `moved` or `AuthMisrouted` answer, so a user moved twice is followed, not misrouted (RB3).
- **Expiry** (RC22). A former home drops its row for a moved user 30 days after the handoff. Its session and API-key forwarding rows live on until T reports them gone (§11.3.8).
- **Moved markers live until the rehome has landed** (CodeRabbit r4830965246, r4832083814). 30 days after the handoff is when a former home first asks, not when it forgets. For each moved marker (§11.3.3 step 3) it sends `markerCheck(kind, key, b, e)` to D(K), with b the marker's binding and e the move's epoch.
  - **The rehome epoch belongs to the binding** (A4-2). D's entry is (home, binding, `de`, disputed), where `de` is the epoch of the last rehome applied **for the entry's current binding**. It is reset to 0 whenever the binding changes: a grant, an adopt, or a release that frees the entry. Move epochs are per user (§11.3.1), so an epoch left by another user's binding means nothing for this one.
  - D answers `ok` only when no dispute is open and the entry no longer depends on this shard: either the entry's binding is not b (released, or the entry is another user's), or it is b, its `de` is at least e (the move's own rehome or a later one landed), and its home is not the asking shard.
  - Otherwise D answers `keep`, and the former home asks again a day later. D never asks a shard about a binding after answering `ok`: its entry names a newer home, a rehome with an older epoch for that binding is ignored, and with no dispute open no `moved(S)` answer from an older former home is in flight.

  Revision 4 kept `de` across a change of binding (A4-2). After U had moved three times, released K, and V had taken K and moved once with epoch 1, V's rehome was ignored (1 < 3), the entry kept naming V's former home X, and X's `markerCheck` got `ok` from the stale 3. X dropped V's marker, and a third user W's sign-up was answered `free` by X: V and W both held K. Model R now has V move, and seeds this as `rehome-epoch-across-binding`, caught by U1.

  **Which half carries it** (RB5-13, revision 6). Model R seeds each half alone. Without the reset (`rehome-epoch-kept`), D ignores the new binding's rehome and its entry never names V's home: caught by liveness (12 steps). Without the home test (`marker-check-ignores-home`), the probe passes at A4-2's bounds and at R14's: a marker of epoch e on the asking shard, while an entry for its binding with `de ≥ e` names that shard, needs a move into that shard that activated, and activation replaces the marker. So the reset is load-bearing, and the home test is defence in depth; with both removed, U1 (15 steps). A fixed 30-day expiry would let an entry whose rehome is still queued (T or D down for a month) name a shard that answers `free` (seeded as `marker-drop-fixed`, caught by U1). The check costs one message per marker, once, for nearly every user. G drops its forwarding row for a deleted user 30 days after the delete, with the user tombstone. Ids are never reused, so a lookup after that finds nothing, which is the answer for a deleted user.

### 11.3.3 The move of one user U from S to T

S's alarm drives it, at the operator's rate (§11.3.9). Each step is one SQLite transaction on one shard, plus the messages it writes to its queues. Messages go through per-pair queues that are durable, FIFO, deduplicated by sequence at the receiver, and never parked (RA15, §5.2). The move's control messages have a queue of their own per pair, apart from the user messages a shard forwards. Revision 3's model found a deadlock without that split; since revision 5 the per-user waiting table prevents it on its own, and the split is defence in depth (§5.2, §11.3.6, A5-8).

| Step | Shard | What it does |
|---|---|---|
| 1. **Freeze** | S | Increments `meta.epoch` to e and records the freeze in `_ember_auth_moves(userId, target, epoch)`, a row that lives until the handoff or the abandon. It is not a `_ember_auth_moving` row: those exist only inside the transaction of a `moveIn` or a handoff, so no trigger is suppressed during the freeze (RB4-9). From here, sign-in, sign-up linking, session slides, API-key verification (which writes, A4-8) and every write to U's rows on S answer `AUTH_BUSY` (`Retry-After: 1`). Reads are served, and so are refresh grants, which write nothing (RB3-2). A message about U that must wait (a `refDel`, a forwarded command) is acknowledged and kept in S's per-user waiting table (§5.2). A directory `query` about U's binding b is answered `held`, naming b. Sends `moveIn(e, snapshot)` to T. |
| 2. **moveIn** | T | Applied only if T serves no copy of U (none, or a former home, or an INCOMING copy of an older epoch) and e is newer than any copy T holds. Otherwise it is refused as stale (§11.3.6). T writes an **INCOMING** copy of the snapshot, which serves nothing. On a former home of U, T's moved markers and forwarding rows for U stay as they are while the copy is INCOMING: activation replaces them with the bindings and the copy, and an abort leaves them in place (RB4-14). The snapshot includes **U's `_ember_auth_bindings` rows**, each with its binding id, owner and key (RC1, RB3-1), and the rows of the next paragraph. Sessions get new tagged ids and tokens. Their old tokens (by hash) and old ids are kept on T as **aliases** of the new session, for the new session's lifetime (RA4). API keys keep their row ids. The snapshot also carries U's command dedup rows (§10.1) and U's meta with its session event sequences. Answers `prepared(e)` to S. |
| 3. **Handoff** | S | On `prepared(e)`, in one transaction: deletes U's rows, writes forwarding rows, and writes **one `u:` row to S's feed**, which invalidates every grant S issued for U (b's grant check). The forwarding rows cover U's id, the old token hash and id of every live session, and the row id and hash of every API key U owns. U's bindings stay as **moved markers** `(kind, key, owner, bid, movedTo = T)`, so a directory `query` about them gets `moved(T)`, never `free`. U's journal rows not yet sent are not deleted with U's other rows: they are left for T (step 6). If S = G, it sets G's row to T and sends `activate(e)` to T. Otherwise it sends `fwdSet(e, T)` to G. |
| 4. **fwdSet** | G | Sets G's row to T if e is newer than the row's epoch, and answers `fwdAck(e)` to S. |
| 5. **fwdAck** | S | Sends `activate(e)` to T. |
| 6. **Activate** | T | The copy becomes **ACTIVE**: it serves reads and writes. In the same transaction T promotes U's pending journal rows from the snapshot: each one is re-emitted from T's state with T's current `uver` (RC13). It emits one `sessionRekeyed` event per moved session (§11.3.4), and applies the messages that waited for U at the INCOMING copy, in arrival order (§5.2). T sends `rehome(e)` to each D(K) of U's keys. |
| 7. **Rehome** | each D(K) | `rehome(e, kind, key, b)`: the entry keeps its binding id b and changes only its `home`, to T, if its binding is still b and e is newer than the entry's `de`, the epoch of the last rehome for b, which was reset when b took the entry (A4-2, §11.3.2). A release from T that arrives first (it travels in another queue) has already cleared the entry, and the rehome then changes nothing. Before it lands, a lookup through the entry reaches S, which forwards through G to T. |
| **Abandon** | S | **Only while frozen**, before the handoff. S unfreezes, applies the messages that waited for U, and sends `abort(e)` to T, which drops an INCOMING copy of epoch e and returns to the state it had before (a former home stays a former home). T handles the messages that waited at the INCOMING copy from that state, in arrival order: a former home forwards them, and a shard with no copy answers as one (RB4-13, A4-15). The abort follows the `moveIn` in the same FIFO queue, so a "late `moveIn`" after the abort cannot happen. S does not time out a `moveIn`, which was revision 2's B21-class race (RB1 case 5). After the handoff the move only rolls forward. |

**What else the snapshot carries:**
- U's org-tier state (§11.3.5);
- the **trust-device verification rows** of the two-factor plugin: rows whose identifier starts with `trust-device-` and whose value is U's id, so a moved 2FA user is not asked for a code again (RC9);
- the API key rows, keyed by their unchanged row ids.

**The commit triggers do not refuse `moveIn`** (RC1, RB3-1). §5.1's uniqueness triggers refuse an INSERT of a key column without a grant on this home. Step 2 inserts under the `_ember_auth_moving` guard of §11.3.4, and every uniqueness trigger carries the same `WHEN NOT EXISTS` clause, so the guard exempts them. The exemption is sound because the moved rows keep their keys and their binding ids, which D's entries already hold: the move creates no new binding. It is seeded as `guard-skips-commit-triggers` (the triggers refuse the snapshot, and no move completes).

**The directory during a move.** For each of U's keys, D(K)'s entry names U's binding b and a home. A rival's sign-up with K (a user V) disputes the entry, and D sends `query(b)` to the home it names:

| U's copy on the queried shard | Answer | D's action |
|---|---|---|
| ACTIVE or FROZEN, with binding b | `held`, naming b (RB4-12) | refuses V (`USER_ALREADY_EXISTS`) |
| INCOMING | none yet: the query waits in T's per-user waiting table until activation or abort, and the pair's queue moves on (RB4-4) | waits |
| GONE (a moved marker for b) | `moved(T)` | asks T |
| DELETED, or no binding b | `free` (b is fenced) | grants K to V |

A query never answers `free` for a key U holds: S keeps a moved marker for every binding it hands off, and T holds the binding before it can be asked. The seeds `movein-without-bindings`, `query-incoming-free` and `free-after-handoff` drop one of these rules each, and U1 or W2 catches them.

**A rehome is guarded by its binding** (CodeRabbit r4830239313). D applies `rehome(e, b)` only while its entry's binding is b, and compares e with that binding's own `de` (A4-2). If U's key was released and then granted to V, a late rehome from U's move does not hand V's key back to U's home (`rehome-without-req-guard`). A release clears the entry only if it names the entry's binding; with a dispute open, the key goes to the disputing user.

**A legacy adopt checks the binding, not only the home** (CodeRabbit r4830239313). While the backfill's `legacyProbe` is on (§11.2), D adopts a legacy user's key from shard 0 by creating an entry, only when none exists. An entry that exists with another binding wins, whatever home it names, and D may query that binding's home. `held` from shard 0 for a key whose entry names another binding is a mismatch, `AuthDirectoryMismatch`, which the backfill's verify pass reports (`adopt-checks-home-only`).

**A frozen user.** Reads, refreshes within the grant and `get-session` reads are served. Sign-in, sign-up linking, sessions' slides, API-key verification and writes answer `AUTH_BUSY`.
- **A slide is skipped per request with Better Auth's `setShouldSkipSessionRefresh`** (exported by `better-auth/api`), which the wrapper sets when U is frozen: it skips the slide and changes nothing else (RB4-6, A4-13). Revision 4 offered `deferSessionRefresh`, a global session option that changes `/get-session`'s answer (`needsRefresh`) and so cannot be used per user.
- A `get-session` on an expired session deletes it in Better Auth, a write. While U is frozen the wrapper answers it as expired without the delete, and the row is deleted on T at the next request after the move (A4-13).
- **API-key verification writes**: `@better-auth/api-key`'s `consumeRateLimit` updates `lastRequest` or `requestCount` in nearly every branch. So every API-key request of a frozen user answers `AUTH_BUSY` for the freeze and the handoff, milliseconds when T and G are up (A4-8; §14, §15 row 7, Q7).

A sign-in therefore never creates a session on S after the snapshot was taken, which would be lost at the handoff (RB3-2, RC8, CodeRabbit r4830239328). The model refuses sign-in on a FROZEN copy and checks W2; the seed `signin-while-frozen` serves it and W2 catches the lost session.

**The frozen window** runs from step 1 to step 6. With every shard up it is a few message deliveries, milliseconds. If T or G is down before the handoff, the CLI abandons the move after 10 s, which bounds the refusals to 10 s. After the handoff, the move only rolls forward (below).

**One writer** (W1; RA3, RB1 cases 4–5). S serves until step 3 and T from step 6. Step 6 happens only after step 3 has committed and G's row names T, so no two copies ever serve at once. A revocation, a password change or a ban therefore commits on exactly one copy. A grant S issued earlier is invalidated by S's `u:` row, which commits before T can serve (W3). No write is lost, because S refuses writes and sign-ins while frozen and the snapshot is taken under the freeze (W2). An abandon happens only before the handoff, while S is the only copy that ever served, so it discards no committed write and leaves no second copy with a stale password.

**The handoff window.** Between step 3 and step 6, U is served by no copy. Requests get `AUTH_BUSY` and retry: sign-in, `get-session` and refreshes that need the DO path. **A refresh during the window falls back once** (RC10): S's `u:` row invalidates every grant S issued for U, so (b)'s grant check sends the refresh to the DO path, which may answer `AUTH_BUSY` until T activates. The window is two or three message deliveries (milliseconds when T and G are up). If T or G is down, the window lasts until they are back, and the user cannot act meanwhile. That is the price of one writer, and §14 lists it. With S = G (every legacy user), the window is one delivery.

### 11.3.4 What fires, and what the app sees (RB1 case 1, RA6)

- **No trigger fires for the move.** Every journal, replica, uniqueness, cascade and feed trigger on the moved tables gets `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving WHERE user_id = …)`; the feed triggers get it from c7 (§7.2). Step 2's inserts and step 3's deletes run with a `_ember_auth_moving` row present, written first and removed last in the same transaction. `_ember_auth_moving` rows exist only inside those two transactions; the freeze is recorded in `_ember_auth_moves` (§11.3.3, RB4-9).
  - So neither profile sync, nor the L3 replicas, nor (b)'s session feed (except the one `u:` row), nor the `userDeleted` cascade see a create or a delete.
  - Step 3 deletes with plain SQL, not through Better Auth's `deleteUser`, so no `databaseHooks` run.
- **The app sees no profile change.** Its `users` row is keyed by the user id, which does not change, and the next profile change from T carries a higher `uver`.
  - RB1 proposed one `moved` sync event. It is not needed for profile sync: nothing in the app's `users` row depends on where the user lives.
- **Session ids do change, and #235's session triggers are told** (RC16, RB3-13). The move re-keys every session, so a trigger subscriber that keys state by session id would otherwise lose track. At activation, T emits one `sessionRekeyed { userId, oldId, newId }` event per moved session to #235's Auth trigger subscribers (§10.1). It is the only event a move emits. It carries U's per-target session event sequence, so it is applied after every session event S queued before the handoff, through the app shard's per-user inbox, which never parks (CodeRabbit r4830965226, A4-4, §10.1). §15 row 21 lists the id change.
- **Per-user order holds through `uver`** (W5). The runtime's `internal.users.sync` handler (c5a) keeps `_ember_auth_sync(userId, uver, deleted, at)` on the receiving app shard. It is checked in the same transaction as the app's mutation:
  - a row with a `uver` not newer than the stored one is dropped;
  - a delete leaves a tombstone with its `uver`, so a late older update cannot re-create a deleted user;
  - the ordering is per user, not per Auth shard. A row from S's queue that is delivered after T's newer row is dropped.
- **Why no drain.** RB1 and RA6 proposed handing over only after S's queues hold no row for U. With versions that is unnecessary, and a drain would freeze U for as long as an app shard is down, which turns an app outage into an Auth write outage.
- **Late rows are reconciled, not dropped** (RB3-18, CodeRabbit r4830239351). Sync rows carry `at`, the commit time on the home, and tombstones are kept for 30 days. A row older than 7 days is not applied blindly, because a tombstone it would have to be compared with may be gone. Instead the receiver asks the user's home for the current row (`userForSync`, routed through G) and applies that answer under the `uver` check. The home answers `userDeleted` from its meta tombstone, or, after that is gone, from G's deleted or absent row, since ids are never reused. An app shard or outbox stalled for more than 7 days therefore converges on the current row. §14 lists it.

### 11.3.5 The org tier follows the move (RA5, RB1 cases 3–4)

- **The snapshot carries U's org-tier state**:
  - `_ember_auth_refs`;
  - the membership mirror rows (full org and team rows, §6.4), with their delete tombstones;
  - `_ember_auth_user_meta` (`hv`, `uver`, `epoch`);
  - the aliases;
  - user-referenced subscriptions.

  A delete of U on T therefore fans out to every O, and "my orgs" works from T's activation.
- **Ref operations carry O's counter.** The home keeps the newest per (U, O). Orgs do not move in v1 (§11.3.7), so O's counter is monotonic.
- **Messages to U follow U.** A `refDel`, a `userRow` request or a directory `query` that reaches a former home is forwarded like a request (through G). A user message that reaches an INCOMING copy, or a FROZEN one that cannot answer it, is acknowledged and held in the receiver's per-user waiting table until activation or abort (§5.2, RB4-4, RB4-13). It waits neither in front of the `activate` nor in front of other users' messages on the pair. U's #235 command dedup rows move with U, so a command applied on S before the move and re-sent after it is answered from T's copy of the row, not applied again (RB3-13, CodeRabbit r4830965208, §10.1).
- **Mirror messages are bounded by age, not by the tombstone alone** (RC12, RB3-9, CodeRabbit r4830965196, r4832024932). A mirror upsert forwarded through G can arrive after a later delete. The mirror keeps delete tombstones with O's `oseq` for 30 days, and every mirror message carries O's `sentAt`: H applies one younger than 7 days under the `oseq` check, which its tombstone still covers, and reconciles an older one from O (§6.4). The tombstone alone would not bound a message delayed past 30 days.
- **O's member-user copy compares `uver`**, which survived the move. Revision 2's per-shard `hseq` would have dropped every update from T (RA5 (a), RB1 case 3).
- **Other verification rows are not moved.** A pending reset or email-verification token stays on the shard that issued it, which the probe still finds (§3.1). The flow that consumes it reaches U through the router (a remote write to T). These tokens expire within an hour by default. Trust-device rows, which last 30 days, do move (§11.3.3).

### 11.3.6 Model R

`move-model.ts` reuses the checker of §5.4.
- **Actors**: three Auth shards A, B and C (A is G, where U starts), an org shard O, the app shard APP, the directory shard DIR of U's key K (the email, or any other key U holds), and, new in revision 4, a **rival user V** who signs up with K. New in revision 5 (A4-2, RB4-3, RB4-4, RB4-19): **V can move** once, from its home to either other shard, with its own epochs, and asks D about its moved marker; a **third user W** signs up with K after V; and **messages for V** travel on the pairs U's messages use, so one user's wait meets another user's traffic. New in revision 6 (A5-1, RB5-2): APP can **lose** an acknowledged session event and can be **restored** to a bookmark, and recovers with a resync from U's home and, after a restore, an audit of every Auth shard.
- **Copy states**: none, ACTIVE, FROZEN, INCOMING, GONE (a former home) and DELETED.
- **The directory side** (revision 4). D's entry for K is (home, binding, `de`, disputed), where `de` is the epoch of the last rehome for the entry's binding, reset at every change of binding (A4-2). A message that must wait for U is held in the receiver's per-user waiting table, and APP keeps a per-user buffer of session events (revision 5). U's binding lives on U's home as a row of `_ember_auth_bindings`. The move copies it, and the handoff leaves a moved marker. V's sign-up gets a free entry, or disputes an entry U holds, in which case D sends `query(b)` to the home it names, with the answers of §11.3.3's table. `rehome` travels in T's control queue and `release` in its user queue, so a release can overtake a rehome. §5's own protocol (reservations, grants, fencing, crashes) is §5's model. This one checks what a move adds to it.
- **Environment steps** (faults, excluded from liveness), concurrent with the move:
  - sign-in (a new session, tagged with `hv`);
  - a refresh grant;
  - revocation;
  - a password change;
  - a profile update;
  - a delete;
  - add-member and remove-member on O;
  - a crash of O's add-member request;
  - the operator's moves and abandons;
  - new in revision 4: a refresh grant and a sign-in on a FROZEN copy (the sign-in is refused), V's sign-ups with K, the creation, use and deletion of U's API key (its id is what an API-key JWT's `sid` names), and a legacy key whose entry the backfill's adopt creates (queued on shard 0);
  - new with CodeRabbit's review of revision 4: a #235 command about U, sent by U's id and re-sent while unacknowledged (a lost answer), with its dedup row in the snapshot (r4830965208); session events to APP (created, revoked, and T's `sessionRekeyed` at activation) carrying U's `sev` (r4830965226); and a former home's `markerCheck` to D before it drops a moved marker (r4830965246);
  - new in revision 5: V's move and V's `markerCheck` (A4-2); W's sign-up with K; a message for V on each pair U's messages use (DIR → A, B and C; G → B and C; O → G; A, B and C → APP), behind which one of U's may wait (RB4-4, RB4-3); the deletion of U's API key after up to two moves, with `keyGone` to every former home (RB4-8); and, under its seed only, a session event parked at APP (A4-4);
  - new in revision 6 (A5-1, RB5-2, bounds `losses` and `restores`): an acknowledged session event lost at APP while a later one is in flight or buffered (a loss with nothing behind it is invisible until U's next event, which then opens the gap), and a bookmark of APP followed by a point-in-time restore to it, which rewinds APP's session ids, `sev`, buffered events and profile together. The protocol's answer is a progress step: while APP holds a gap, its timer may fire at any time (the 10-minute bound is a delay, which the interleavings cover), sending `sevResync` by U's id; the serving copy answers `sessionsResync` on its own pair to APP, behind its events; APP applies it only if its `sev` is newer. A restore sends an audit to A, B and C; a shard that holds U's rows answers it as a resync (a FROZEN or INCOMING copy holds it in U's waiting table, a former home forwards it), and a shard that never held U ignores it. The real audit selects users by each queue's sequence (§10.1); the model's single user is always selected.

  Email change is a profile update followed by a move to the new D(email), which R4 and R5 exercise. Uniqueness of a key between two creates is §5's model.
- **Crashes.** Every step is one transaction with its messages in a durable queue, so a crash between steps is a delay, which the interleavings cover. A request in progress is what a crash loses, and that is modeled for O's add-member.

**Properties**, checked in every reachable state:
- **U1, no key bound to two users** (revision 4; three users in revision 5): no two of U, V and W hold K at once.
- **U2, the entry names the holder** (revision 4): while U lives, D's entry for K is U's binding (or the legacy adopt is still pending); while V or W holds K, it is theirs.
- **W1, one writer**: at most one copy serves (ACTIVE or FROZEN).
- **W2, no lost write**: the serving copy holds the latest committed password, sessions, `uver`, references, U's binding, U's API key, and O's member row as committed (CodeRabbit r4830239424).
- **W3, revocation reaches every session**: no grant the Worker would honour names a revoked session.
- **W4, routing resolves**: while U lives, U's id, the email's entry, every token a client still holds and U's API key id reach the serving copy within 2 redirects. During a handoff they reach `AUTH_BUSY` within 3. There is never a dead end or a loop. A re-keyed token must be one the destination accepts (CodeRabbit r4830239382).
- **W5, per-user order**: APP never applies a `uver` older than the newest it has applied, an update or a delete alike, and never re-creates a deleted user (CodeRabbit r4830239408).
- **W7, a command applies once** (CodeRabbit r4830965208): a #235 command about U is applied at most once, however often it is re-sent and wherever U has moved.
- **W8, no head-of-line wait** (revision 5, RB4-3, RB4-4): no pair's queue holds, at its head, a message its receiver cannot take while another user's message waits behind it. The checker delivers each pair's head in a copy of the state and fails when that delivery is refused with another user's message queued behind it. In the correct model no delivery is refused at a queue head, so W8 can fail only in a seed (A5-9). It is not vacuous: `wait-at-queue-head` and `sev-refuse-at-head` trigger it. V's messages stay inert, since V's own protocol is not modeled step by step (V moves atomically).

**Liveness**: the protocol's own steps always reach a quiescent state, and every quiescent state satisfies **W6**:
- no INCOMING copy is left and no dispute is open; no message waits in a per-user waiting table, and APP's per-user buffer is empty, after any loss or restore too (revision 6);
- while V has moved: D's entry names V's current home with V's binding;
- once U's API key is deleted: no former home keeps a forwarding row for it;
- while U lives: one ACTIVE copy; APP holds U's latest `uver`; the entry for K names the home with U's binding; O's member row, if any, has U's latest row and is in the home's refs (org refs complete); APP knows every live session by its current id (CodeRabbit r4830965226); a sent command has been answered and applied once;
- once U is deleted: APP holds the tombstone, O holds no member row and no copy of U, and the entry for K no longer names U's binding.

**Gaps the model found in revision 3's first draft**, each fixed and now kept as a seeded regression (RC15):
1. An INCOMING copy on G hid G's forwarding row, so routes answered `AUTH_BUSY` while U was ACTIVE elsewhere after an abandon (`incoming-hides-g`).
2. A profile update between add-member's `refAdd` and O's commit was dropped by O as "not referenced". O now keeps the newest `userRow` with its pending request (`pending-add-drops-row`).
3. A `moveIn` of an abandoned move, delivered after a later move had activated a copy on T, overwrote it. `moveIn` now applies only if T serves no copy and the epoch is newer (`movein-without-epoch-check`).
4. A forwarded `refDel` waiting at an INCOMING copy blocked the `activate` behind it in the same FIFO: a deadlock. Revision 3 fixed it with a control queue per pair. Since revision 5 the fix is the per-user waiting table: no message waits at a queue head, so nothing can block the `activate`, and the probe `one-fifo-per-pair` (one FIFO per pair, with the waiting tables) passes. The control queue stays as defence in depth (A5-8, RB5-12). The seed `shared-fifo`, which in revision 5 had to restore the waits at the head as well, tested the same bug as `wait-at-queue-head` and is retired.

RB1 case 5's two fixes are seeded too: the abort travels behind its `moveIn` (`abort-unordered`), and a former home forwards user messages instead of dropping them (`gone-drops-user-msg`).

**Jobs** (one heavy-lock acquisition each, 5M-state budget, revision 6's model):

| Job | Bounds | States | Time | Result |
|---|---|---|---|---|
| R1 one move, user actions | 2 moves, 2 sign-ins, 1 revoke, 1 password change, 1 update, 1 delete, 1 abandon | > 5,000,000 | | **unchecked at these bounds** (3,631,202 states and a pass on revision 3's model) |
| R1b one move, user actions, no abandon | R1 without the abandon, which R5, R6 and R8 cover | 2,106,576 | 206 s | pass |
| R2 one move, org member | 1 move, 1 sign-in, 2 updates, 1 delete, 1 remove; U starts as a member | 64,978 | 7.1 s | pass |
| R3 one move, add-member | 1 move, 1 update, 1 delete, 2 adds, 1 remove, 1 crash | 241,221 | 27.3 s | pass |
| R4 two moves, sessions | 2 moves, 2 sign-ins, 1 revoke, 1 update, 1 delete | 552,752 | 53.1 s | pass |
| R5 two moves, org member, abandon | 3 moves, 1 update, 1 delete, 1 remove, 1 abandon; U starts as a member | 547,975 | 70.3 s | pass |
| R6 frozen user, grants and sign-ins | 2 moves, 2 sign-ins, 1 revoke, 1 client step on a frozen copy, 1 abandon | 38,100 | 3.0 s | pass |
| R7 directory, two moves, rival, delete | 2 moves, 1 delete, 2 rival sign-ups | 3,405 | 0.27 s | pass |
| R8 directory, three moves, abandon, rival | 3 moves, 1 abandon, 1 delete, 1 rival sign-up | 38,090 | 3.8 s | pass |
| R9 API key, two moves | 2 moves, 1 sign-in, 1 API key, 1 delete, 1 rival sign-up | 129,780 | 12.8 s | pass |
| R9b API key deleted after two moves (new, RB4-8) | 2 moves, 1 API key, its deletion, 1 delete | 2,317 | 0.16 s | pass |
| R10 legacy adopt, delete, rival, move | 1 move, 1 delete, 2 rival sign-ups, a legacy key | 646 | 0.05 s | pass |
| R11 command re-sent across two moves | 2 moves, a command sent twice (the second after a lost answer), 1 abandon, 1 delete | 39,300 | 4.0 s | pass |
| R12 moved markers expire, rival, two moves | 2 moves, 1 abandon, 1 delete, 2 rival sign-ups, 2 marker checks | 245,547 | 30.2 s | pass |
| R13 session events across two moves | 2 moves, 2 sign-ins, 1 revoke, session events to APP | 2,636,200 | 427 s | pass |
| R14 two users: moving rival, markers, waiting messages (new, A4-2, RB4-4) | 1 move of U, U's delete, V's sign-up and 1 move of V, W's sign-up, 2 marker checks, 1 message for V | 1,387,027 | 228 s | pass |
| R15 two users: session events and waiting messages (new, A4-4, RB4-3, RB4-4) | 2 moves, 1 sign-in, 1 revoke, session events to APP, 1 message for V | 436,642 | 60.5 s | pass |
| R16 two users: waiting queries across moves and an abandon (new, RB4-4) | 2 moves, 1 abandon, 1 rival sign-up, 1 message for V | 14,271 | 1.4 s | pass |
| R1c abandon, password change, delete across two moves (new, A5-10) | 2 moves, 2 sign-ins, 1 revoke, 1 password change, 1 delete, 1 abandon: R1 without its profile update | 658,174 | 58.6 s | pass |
| R17 session-event gap: a lost event across two moves (new, A5-1, RB5-2) | 2 moves, 1 sign-in, 1 revoke, session events to APP, 1 lost event | 71,649 | 7.5 s | pass |
| R18 restore of APP: profile sync, session events, delete (new, A5-1, RB5-2) | 1 move, 1 sign-in, 1 update, 1 delete, session events to APP, 1 restore of APP | 1,731,073 | 238 s | pass |
| R19 a lost event and a restore of APP, two sessions (new, A5-1) | no move, 2 sign-ins, 1 revoke, session events to APP, 1 lost event, 1 restore of APP | 3,230 | 0.25 s | pass |

Every job was re-run on revision 6's model, one acquisition each. The jobs without a lost event, a restore or a session event count exactly as in revision 5: the new state (APP's bookmark, resync flag and tombstone, the losses and restores) stays constant without them. R13 grew (386,132 → 2,636,200) and R15 too (90,150 → 436,642): APP's gap timer and the resync answers are enabled whenever an event is buffered, so the interleavings of a resync with the rest of the move are explored. The four new jobs check the recovery: R17 a lost event across two moves, R18 a restore of APP with profile sync and a delete, R19 a lost event and a restore with two sessions, and R1c R1's abandon × password change × delete class (A5-10). A first R17 and R18 at larger bounds (2 sessions with a loss and a restore; 2 moves with a restore) went over the 5M-state budget and were split into R17–R19 in a stated way; those larger bounds stay unchecked (§21, Known open points). R13 is the largest job, at about half the budget.

Commands and session events in one job (2 moves, 2 sign-ins, 1 revoke, the command sent twice) exceed the 5M-state budget, so R11 and R13 check them apart. They touch disjoint per-user state (the dedup rows, and APP's session ids), and both read the move's phase. Re-check B ran them together at smaller bounds (2 moves, 1 sign-in, 1 revoke, 2 commands, events: 192,100 states, pass).

**Seeded bugs**, all run once under the heavy lock (`--seeded`). Each seed first runs the correct model at its own bounds, which must pass, and then counts as caught only if it violates the property listed (CodeRabbit r4830239443). All 44 are caught, each in ≤ 55 ms except `rehome-epoch-across-binding` (≈ 0.6 s, 15 steps), `resync-overwrites-newer` (≈ 1.4 s, 15 steps) and `rehome-epoch-kept` (≈ 1.5 s, 12 steps). Revision 6 retires `shared-fifo` (gap 4) and adds six:

| Bug | Scenario | Caught by |
|---|---|---|
| `fwd-only-legacy`: only legacy ids are forwarded, and sessions are tagged with the id's bucket | RA1 | W4 (3 steps) |
| `activate-before-handoff`: T serves while S still serves its frozen copy (revision 2's steps 3–5) | RA3 | W1 (4 steps) |
| `handoff-without-feed-row`: the handoff does not invalidate S's grants | RA3 (the revocation window) | W3 (6 steps) |
| `abandon-after-handoff`: an abandon after the handoff (revision 2's abandon after a partial flip) | RA3 | W1 (5 steps) |
| `token-fwd-expires`: the old token's forwarding expires with the old session | RA4 | W4 (5 steps) |
| `movein-without-refs`: the refs stay on S | RA5 | W2 (4 steps) |
| `delete-without-tombstone`: APP keeps no tombstone | RA6 | W5 (8 steps) |
| `refadd-async`: O commits the member first and sends `refAdd` later | RA7 (§6.2) | liveness (5 steps) |
| `move-fires-triggers`: the copy and the delete reach APP | RB1 case 1 | W5 (5 steps) |
| `sync-without-version`: APP applies rows in arrival order | RB1 case 2 | W5 (8 steps) |
| `per-shard-version`: O compares a per-shard sequence | RB1 case 3 | liveness (8 steps) |
| `serve-at-movein`: T serves as soon as `moveIn` commits | RB1 case 4 (and case 5's second live copy) | W1 (2 steps) |
| `fwd-not-rewritten`: G's row is written on the first move only | RB3 | W4, 3 redirects (11 steps) |
| `activate-before-g-ack`: T activates before G's row names it | RB3, the hop bound | W4, 3 redirects (9 steps) |
| `free-after-handoff`: the handoff drops U's bindings, so D's `query` gets `free` | RB1 case 4, the directory | U1 (6 steps) |
| `movein-without-bindings`: the snapshot omits `_ember_auth_bindings` (new) | RC1, RB3-1 | W2 (4 steps) |
| `guard-skips-commit-triggers`: the move's guard does not exempt §5.1's commit triggers, which refuse the snapshot (new) | RC1, RB3-1 | liveness (2 steps) |
| `query-incoming-free`: an INCOMING copy answers `free` (new) | RC1 | U1 (8 steps) |
| `rehome-without-req-guard`: a rehome applies whatever the entry's binding (new) | RC1, a release before the rehome | U2 (8 steps) |
| `signin-while-frozen`: a FROZEN copy serves a sign-in (new) | RB3-2, RC8 | W2 (5 steps) |
| `apikey-fwd-by-hash-only`: S forwards API keys by hash, not by id (new) | RC3 | W4 (4 steps) |
| `incoming-hides-g` (new as a seed) | RC15, gap 1 | W4 (7 steps) |
| `pending-add-drops-row` (new as a seed) | RC15, gap 2 | liveness (7 steps) |
| `movein-without-epoch-check` (new as a seed) | RC15, gap 3 | W4, a loop (11 steps) |
| `abort-unordered`: the abort does not travel behind its `moveIn` (new) | RC15, RB1 case 5 | liveness (5 steps) |
| `gone-drops-user-msg`: a former home drops a user message (new) | RC15, RB1 case 4 | liveness (15 steps) |
| `movein-without-aliases`: T re-keys sessions but keeps no alias (new) | CodeRabbit r4830239382 | W4 (5 steps) |
| `move-deletes-member`: the handoff sends `userDeleted` to O (new) | CodeRabbit r4830239424 | W2 (4 steps) |
| `adopt-checks-home-only`: D adopts a legacy key over an entry with the same home and another binding (new) | CodeRabbit r4830239313 | U2 (3 steps) |
| `rebalance-before-backfill`: a move starts while the backfill's adopt is in flight (new) | RB3-12 | U1 (4 steps) |
| `movein-without-dedup`: the snapshot omits U's command dedup rows, so a re-send after the move applies again (new) | CodeRabbit r4830965208 | W7 (9 steps) |
| `rekey-unordered`: APP applies session events in arrival order, and T's `sessionRekeyed` overtakes S's `created` (new) | CodeRabbit r4830965226 | liveness (8 steps) |
| `marker-drop-fixed`: a moved marker expires at a fixed age, while D's entry still names that shard (new) | CodeRabbit r4830965246 | U1 (7 steps) |
| `rehome-epoch-across-binding`: D keeps the last rehome's epoch across a change of binding, and `markerCheck` tests the epoch only (revision 5) | A4-2 | U1, V and W both hold K (15 steps) |
| `wait-at-queue-head`: a message for a FROZEN or INCOMING user waits at the head of its pair's queue (revision 5) | RB4-4, A4-5 | W8, V's message waits behind U's query on DIR → B (7 steps) |
| `sev-refuse-at-head`: APP refuses an early session event at the head of the pair's queue, as revision 4 did (revision 5) | A4-4, RB4-3 | W8, V's message waits behind U's event on B → APP (6 steps) |
| `session-event-parks`: a session event delivery parks after its retries (revision 5) | A4-4 | liveness (2 steps) |
| `keygone-to-origin-only`: `keyGone` goes only to the shard the key's id names (revision 5) | RB4-8 | liveness: an intermediate home keeps its rows (14 steps) |
| `gap-waits-for-operator`: revision 5's rule, a gap at APP waits for an operator's skip (no resync timer) (revision 6) | A5-1, RB5-2 | liveness: a lost `created` leaves the later `revoked` buffered (4 steps) |
| `restore-without-audit`: a restore of APP sends no audit, so the events in the rewound window are lost silently (revision 6) | A5-1, RB5-2 | liveness: APP's rewound session state never catches up (4 steps) |
| `resync-overwrites-newer`: APP applies a resync answer whatever its `sev`, so an older answer overwrites a newer state (revision 6) | A5-1 | liveness (15 steps) |
| `handoff-drops-waiting`: the handoff drops S's waiting table instead of forwarding it (revision 6) | RB5-14 | liveness: the command is never answered (7 steps) |
| `abort-drops-waiting`: the abort drops T's waiting table instead of replaying it (revision 6) | RB5-14 | liveness (12 steps) |
| `rehome-epoch-kept`: A4-2's first half removed alone, D keeps the last rehome's epoch across a change of binding (revision 6) | RB5-13 | liveness: D ignores V's rehome as stale, so its entry never names V's new home (12 steps). Not U1: `markerCheck`'s home test still keeps the moved marker, so nobody else takes K; with both halves removed, U1 (`rehome-epoch-across-binding`) |

**Probes** (revision 6, `--probes`): variants that remove a rule the note calls defence in depth, so they must **pass** (RB5-12, RB5-13). Each runs at a job's bounds, one heavy-lock acquisition each:

| Probe | What it removes | At | States | Result |
|---|---|---|---|---|
| `one-fifo-per-pair` | the control queue: control and user messages share one FIFO per pair, with the waiting tables | gap 4's bounds (2 moves, 1 remove; U starts as a member) | 391 | pass |
| | | R5 | 313,223 | pass |
| | | R11 | 27,748 | pass |
| | | R13 | 2,059,556 | pass |
| | | R16 | 14,733 | pass |
| | | R17 | 59,195 | pass |
| `marker-check-ignores-home` | A4-2's second half: `markerCheck` does not test that the entry names another shard (the epoch reset stays) | A4-2's seed bounds | 23,290 | pass |
| | | R14 | 1,387,027 | pass |

So the waiting tables, not the split queue, keep a user's message from blocking the `activate` (gap 4), and A4-2's epoch reset, not the home test, keeps U1 (`rehome-epoch-kept` above is the reset removed alone). c2 may merge the queues; c8a keeps the home test as a cheap second check.

**What model R does not cover**, for c8's reviewers:
- §5's own protocol between two creates (reservations, grants, fencing and crashes), which §5's model covers. Model R adds a rival's sign-up against a moving holder, which §5's model cannot express;
- more than two moving users, and a second move of V (V moves once). Revision 4's single user could not show the head-of-line effects of RB4-3 and RB4-4 at all (RB4-19); two users on shared pairs do, and W8 checks them. A message for V rides DIR → each shard, G → B and C, O → G and each shard → APP. The pairs from a former home to G, and from O to B and C, carry none: a wait there follows the same per-user table rule, unchecked on those pairs;
- the app shard's inbox as a table, and an operator's skip: APP's per-user buffer stands for the inbox, and a skip is an operator step outside the protocol, which revision 6's recovery no longer needs for a gap;
- the audit's selection by queue sequence (`pseq` above the restored mark, §10.1): with one user, the model's audit always selects U, and each shard answers from its copy's state. A user the real scan would miss would be one whose last event's `pseq` is at or below the mark, which the restored shard had recorded;
- a loss with no later event, which no receiver can see until U's next event (§10.1); the model loses only an event with a later one behind it;
- the Worker's isolate caches, beyond the eviction rule (a cached hint is followed like a `moved` answer);
- the `refAdd` that O's route pre-registers (§6.2), whose message sequence is the one model R checks for add-member (register, then commit within 60 s), argued rather than modeled separately;
- (b)'s window and spill sizes, which (b)'s model covers (§7.2);
- the mirror's and the profile sync's 7-day age rule (§6.4, §11.3.4), which is §5.2's `sentAt` argument with a longer bound, checked by §5's clock model (`tomb-expiry-without-age`, `resend-refreshes-sentat`); model R has no clock;
- the cascade trigger, the rebuild's order, its index names and boot's per-table expectation (§6.2), which are SQLite and `ddl.ts` behaviour that c7's tests check on a real DO, not protocol.

### 11.3.7 Existing organizations stay on shard 0 in v1 (RA10)

The rebalance moves users, not orgs. An org created before `enable` keeps its legacy id, its rows and its replica source `auth` on shard 0. Every org created after `enable` is homed by D-c8.

**What that leaves on shard 0**, for an existing B2B app at the #217 target where every session belongs to a legacy org: every org call an app launch makes. With c org calls per launch at t ms each (`get-full-organization` is an estimated 1–3 ms, RA18; `list`, `get-active-member` and `list-user-teams` are cheaper), that is ≈ 0.116·c·t DO-s/s on average, and f times that at a peak of f times the average (RC7, RB3-14). It is not new load: shard 0 serves the same reads today.

**When a legacy B2B app gets relief.** After the rebalance, shard 0 keeps 1/N of the users plus these reads. It stays under one DO's budget only while
`c·t ≤ (0.98 − (0.30 + 0.477 f) / N) / (0.116 f)` ms:

| f | N = 4 | N = 16 | N = 64 |
|---|---|---|---|
| 2 | 2.87 ms | 3.89 ms | 4.14 ms |
| 4 (Q2's peak factor) | **0.92 ms** | **1.81 ms** | **2.04 ms** |

With `/get-session` in the Worker (Q12), the N = 16 cell at f = 4 becomes 1.97 ms. **So at f = 4 a legacy B2B app gets no relief from the migration** if one `get-full-organization` costs more than ≈ 1.8 ms, or if a launch makes more than one org call whose costs add up to that. Its shard 0 stays saturated by its legacy orgs whatever N is. At f = 2 the bound is ≈ 3.9 ms at N = 16, which the estimate fits.

**Residual forwards** (RC19). Clients that never adopt a re-issued token keep sending old tokens tagged with shard 0, and each such request costs shard 0 one forward (≈ 0.34 ms). With a fraction φ of launches from such clients, that adds ≈ 0.09·φ DO-s/s at f = 4: 0.009 at φ = 10 %. It shrinks as those clients sign in again.

**Why not move orgs in v1.** An org move needs its own protocol:
- a replica-source handover for `org:X` from `auth` to `auth:<k>`, with a resync;
- every member's refs rewritten to the new O;
- forwarding for the org id and for every tagged org-scoped id (members, invitations, teams), along with the sessions' `activeOrganizationId`.

That is another model and ≈ 1,200 lines. It is Q11 and a follow-up (§19). New orgs spread from `enable`, so the residue shrinks as orgs churn. **Recommendation:** if c5b measures `c·t` above ≈ 1.5 ms for a launch of the B2B example, the org move becomes part of #250's exit for B2B apps rather than a follow-up (Q11).

### 11.3.8 Clients: nobody is signed out (RA4, RB2)

**The alias lives as long as the new session.** A moved session's old token and old session id stay on T as aliases. They are removed with the session itself, when it expires, is revoked or signs out. The forwarding row on S stays until T tells S that the alias is gone (`aliasGone`, through T's queue). There is no separate expiry, so the forwarding never ends while the session lives. That was the defect in revision 2 (RA4, RB2), seeded as `token-fwd-expires`. A request that arrives with an old token is served as the new session, which slides on T as usual.

**API keys cannot be re-issued**, since the app holds them, and they keep their row ids (RC3). Two lookups name a key:
- the key itself, by hash (`verify-api-key`, a request with the `x-api-key` header);
- its **row id**: a JWT minted from an API key carries the key's row id as `sid` (`worker.ts:559-571`), and the Worker's `sensitive` check looks the key up by that id.

A key that names S (legacy, or tagged with S) keeps working through S's forwarding rows, one by row id and one by hash, S → G → T. Every former home keeps both rows until the key is deleted. The snapshot records which former homes hold rows for each key, so the home that deletes the key sends `keyGone` to each of them, not only to S, and each drops its rows (RB4-8). Model R deletes the key after up to two moves (job R9b) and seeds `keygone-to-origin-only`, which leaves an intermediate home's rows behind (caught by liveness). Revision 3 forwarded by hash only, so every `sensitive` check of an API-key JWT failed after a move (RC3, seeded as `apikey-fwd-by-hash-only`). New keys carry T's tag.

**What each client gets:**
- **Browsers (Better Auth's cookie).** T answers the first request that uses an old token with `Set-Cookie` for the new token. The browser adopts it, so its next request is tagged and costs one call. Nothing to ship.
- **Ember's React Native client.** Today it adopts `set-auth-token` only in `establish()`, which handles the sign-in and sign-up answers (`packages/react-native/src/auth.ts:212-224`), and `request()` reads only `set-auth-jwt` (`auth.ts:203-204`). **c1 changes `request()` to adopt `set-auth-token`, only from an answer that belongs to the session still signed in** (A5-3, RB5-3), except the admin plugin's impersonation endpoints (`/admin/impersonate-user` and `/admin/stop-impersonating`), whose new session an admin app adopts only through `establish()` (RB3-10). Precisely, in `request()`, after the answer:
    1. `current = sentSession && sentSession === this.sessionToken`, with `sentSession` the token the request was sent with (already captured, `auth.ts:191`);
    2. if `current` and the answer's `set-auth-token` is present and differs from `sentSession`, the client **re-issues the session**: in the same synchronous section it sets `this.sessionToken` to the new token, sets `this.jwt` to the same answer's `set-auth-jwt` if there is one (bound to the new token, as `establish()` passes `jwt` to `setSession`) and otherwise to `null`, since the old JWT names the old `sid`; it then writes SecureStore. It fires no identity listener, since the user is the same, so `bindEmberAuth` does not call `client.setAuth`, sockets stay authenticated and queries do not re-run;
    3. otherwise the token is dropped, and the JWT is kept only under today's rule (`current`). An answer for a session that was signed out or switched away while it was in flight changes nothing.

    Revision 5 adopted from any answer, and before the `sentSession` check. Through `setSession` that drops the JWT (it clears `this.jwt`, and the check then fails), fires the identity listeners, which re-authenticate every socket and re-run every query after a move, and lets a late answer for account A take over after a switch to B (A5-3, RB5-3).
  - Better Auth's bearer plugin sends that header on every answer that sets the session cookie with a non-zero `max-age` (`plugins/bearer/index.mjs:55-65`), so on every session slide, at N = 1 too, with the current token (A5-12). Adopting the same value is a no-op by step 2's test. The value changes only after an answer that changes the session on purpose: `change-password` with `revokeOtherSessions` (a new session), multi-session `set-active`, and the impersonation endpoints. Adopting it there is what the browser does with the cookie, so the change is always on, and §15 row 23 lists those endpoints (RB3-10).
  - **c1's tests** (A5-3): an account switch from A to B with a late slide for A in flight (B stays signed in, no identity event, A's token and JWT dropped); a sign-out with a slide in flight (stays signed out, no flapping, no identity event); a move (the new token adopted, the same answer's JWT kept, no identity event, no `setAuth`, no query re-run); a slide at N = 1 with the same token (no store write, no event); two requests in flight across a move (the second answer's token, already adopted, changes nothing).
  - Shipping it in c1, long before c8, gives apps that time to release a new build.
- **Shipped RN builds and pinned bearer tokens** (server-to-server clients, apps that capture the token only at sign-in). They keep sending the old token. It keeps working through the alias for the session's whole lifetime, sliding included, so **they are not signed out**.
  - Each auth request from such a client pays the forward: up to 2 redirects, so 3 DO calls instead of 1, until the user signs in again.
  - The status page counts aliased requests per shard (`aliasedRequests`), so an operator sees how many old clients remain.
- **A JWT with an old `sid`.** Its next refresh fails (b)'s grant check against S's `u:` row and takes the DO path once. S forwards it to T, which grants the new session. Its `sensitive` checks follow the alias.

No shipped client is signed out by a move. The remaining cost is the forward for clients that never adopt the new token, priced below.

### 11.3.9 Numbers (estimates; c8 measures them in the bench envelope)

**Costs per user, durations by sessions** (RC6, RB3-7, A4-9). Costs are per user at σ = 1 live session per user, the ratio of §1's inputs, and each extra session per user adds what is stated. **Durations are indexed by the sessions on shard 0**, which set both shard 0's spare time and, with σ, the number of users to process; the table gives σ = 1 and σ = 2. Revision 3 mixed "10M users" with ≈ 3 sessions each and a 10M-session load, and revision 4 indexed durations by users at σ = 1, which hid the dependence on sessions (A4-9).

**Rows written per user.** ≈ 6 rows of the user's own (the user, 1–2 accounts, 1 session, a factor, a membership, a ref), ≈ 2 bindings, and ≈ 2 index entries per row:

| Where | Rows |
|---|---|
| T: the copy with its index entries and bindings; the aliases (2 per session); user meta; the moving marker | ≈ 30 |
| S: the delete with its index entries; forwarding rows (1, plus 2 per session and 2 per API key); moved markers; the `u:` feed row; the moving record; G's row | ≈ 31 |
| Messages (`moveIn`, `prepared`, `activate`, 2 `rehome`s, `fwdSet` and `fwdAck` when S ≠ G): an outbox insert and delete each, plus the receiver's dedup row | ≈ 14–20 |

That totals **≈ 75–80 rows per user, ≈ $75–80 per million users**, once. The moved markers' later delete was already part of RC22's expiry. The marker check that now precedes it (CodeRabbit r4830965246) is batched per (former home, D shard): the markers of one night's moves come due together, so one message carries hundreds of checks and adds well under one row per user. The command dedup rows and the session event sequences ride in the snapshot: a few rows for a user with recent #235 commands or session subscribers, none for most. Each extra session adds ≈ 10 rows (its copy with index entries, 2 aliases, its delete and 2 forwarding rows). Revision 2 said ≈ 17 (RB11).

**DO requests per user**: ≈ 6 for the move, ≈ 1 later forward until the client adopts the new token, and ≈ 1 DO-path renewal of the moved session. That is ≈ 8 requests, ≈ $1.20 per million users. The renewal costs ≈ 2.6 ms of T's DO time, and it lands when the client returns, so renewals are concentrated in the morning after a night's rebalance (RA11).

**Shard 0's spare time** (RC6, RC23). Off-peak, at 0.3 × the average rate, shard 0 at the #217 target spends 0.30 (reconfirmations) + 0.02 (feed) + 0.3 × 0.477 (the peak-scaled mix) ≈ 0.46 DO-s/s. Revision 3's 0.54 included legacy-org reads, which a B2C app does not have. For an app with s × 10M sessions on shard 0, the load is 0.02 + 0.443·s, or 0.02 + 0.354·s with `/get-session` in the Worker (Q12). The migration may use half of what is left, h = (0.98 − 0.443·s) / 2:

| Sessions on shard 0 | h | h with Q12 |
|---|---|---|
| 1M | 0.468 | 0.472 |
| 10M | 0.269 | 0.313 |
| 15M | 0.158 | 0.225 |
| 20M | 0.047 | 0.136 |

**Rate.** Two bounds on S, whichever is lower:
- **S's DO time.** A move costs ≈ 2 ms of S's time per user at σ = 1 (a snapshot read and the handoff's writes), plus ≈ 0.35 ms per extra session (its ≈ 5 of the ≈ 31 rows on S), so h allows h / 2 ms moves per second at σ = 1: ≈ 134/s at 10M sessions, ≈ 24/s at 20M. The rate rises as shard 0 empties, since its load leaves with its users.
- **S's feed.** Shard 0 keeps (b)'s window of 16 pages (65,536 rows) (§7.2). For the window to cover 600 s, which is twice the refresh cadence, S may write ≈ 109 rows/s in total. Off-peak legacy traffic writes ≈ 7 rows/s at 10M sessions, which leaves ≈ 100 rows/s. A move writes one `u:` row, so the bound is ≈ 100 users/s.

`--rate` defaults to the lower bound. The command pauses while S's DO time or feed rate is over its budget, so in practice it runs off-peak.

**Durations**, in off-peak hours, with nights of 8 hours rounded to the nearest half, and one night for anything up to 8 h (RB4-17). The night counts come from the unrounded hours, so a cell's hours and nights are rounded separately (RB5-17): "≈ 42 h" is 42.3 h (5.29 nights, so 5.5) in the `rebalance` column and 41.7 h (5.21 nights, so 5) in the Q12 column, and "≈ 14 h" is 13.9 h (1.74 nights, so 1.5). No cell falls on a tie, so no tie rule is needed. `enable` costs ≈ 0.8 ms of shard 0's DO time per user (≈ 0.5 for the backfill, ≈ 0.3 for the live triggers and the rebuild, §11.2), whatever its sessions, and it moves no load off shard 0. The rebalance is integrated over shard 0's shrinking load, at the lower of the two rates above:

| Sessions on shard 0 | Users | `enable` | `enable` with Q12 | `rebalance` | `rebalance` with Q12 |
|---|---|---|---|---|---|
| 1M | 1M (σ = 1) | ≈ 28 min (1 night) | ≈ 28 min (1) | ≈ 2.8 h (1) | ≈ 2.8 h (1) |
| 1M | 0.5M (σ = 2) | ≈ 14 min (1) | ≈ 14 min (1) | ≈ 1.4 h (1) | ≈ 1.4 h (1) |
| 10M | 10M (σ = 1) | ≈ 8.3 h (1) | ≈ 7.1 h (1) | ≈ 28 h (3.5) | ≈ 28 h (3.5) |
| 10M | 5M (σ = 2) | ≈ 4.1 h (1) | ≈ 3.6 h (1) | ≈ 14 h (1.5) | ≈ 14 h (1.5) |
| 15M | 15M (σ = 1) | ≈ 21 h (2.5) | ≈ 15 h (2) | ≈ 42 h (5.5) | ≈ 42 h (5) |
| 15M | 7.5M (σ = 2) | ≈ 11 h (1.5) | ≈ 7.4 h (1) | ≈ 22 h (2.5) | ≈ 21 h (2.5) |
| 20M | 20M (σ = 1) | ≈ 95 h (12) | ≈ 33 h (4) | ≈ 73 h (9) | ≈ 58 h (7) |
| 20M | 10M (σ = 2) | ≈ 47 h (6) | ≈ 16 h (2) | ≈ 40 h (5) | ≈ 30 h (4) |

At the same sessions, two sessions per user halve `enable` and roughly halve the rebalance, which has half the users to move at a slightly higher cost each. At the same users, two sessions per user double shard 0's load: 10M users with two sessions each are the 20M-session row, ≈ 47 h and ≈ 40 h. Revision 4's table was the σ = 1 rows indexed by users, and its rounding put 33 h at 4 nights and 58 h at 7 (RB4-17), which the rule above keeps.

**Above about 20M sessions on shard 0**, shard 0 has no off-peak spare time left without Q12, and the migration needs Q12 or a share of peak time. The durations grow faster than the population because shard 0's spare time shrinks as its load grows. Revision 3's "≈ 2 nights at 20M" used the spare time of a shard at 10M sessions (RC6).

**What an existing app gets** (Q1, Q4, Q13), in order:
1. **`enable`** (§11.2): new users spread over N shards after one deploy and a throttled live backfill (durations above).
2. **`rebalance`**, if c8 is built (Q13): every user spreads. §1's N-fold ceilings then hold for sign-ins, sessions, refreshes and `sensitive` checks of the whole population, with the legacy-org exception of §11.3.7: a B2B app whose org calls per launch cost more than ≈ 1.8 ms at f = 4 stays saturated on shard 0.

Nobody is signed out. **What changes and what does not** (CodeRabbit r4830965260): user ids, account ids, API key row ids, org, member, team and invitation ids never change. Session ids and session tokens do: each moved session gets a new tagged id and token on T, its old id and token stay valid as aliases for the session's lifetime (§11.3.8), and #235's subscribers get `sessionRekeyed` (§11.3.4). Clients that never adopt a re-issued token pay one forward per auth request. **The one-off cost is ≈ $97–102 per million users** at σ = 1, plus ≈ $10 per million users for each extra session per user: ≈ $21 for `enable` (§11.2, with index entries and dedup rows, RB5-6), ≈ $75–80 in rows and ≈ $1.20 in DO requests for the rebalance. Revision 2's ≈ 11 h and ≈ $17–25 per million users assumed an idle shard 0 and left out rows (RA11, RB11), and revision 3's ≈ $90–100 assumed 3 sessions per user. Both are withdrawn.


## R. Parts of c1–c7 removed with c8 (needed again if c8 is built)

The acceptance edit dropped these from auth-sharding.md because only the rebalance used them (§17 there gives the lines saved). Each is quoted as revision 6 had it. The slice column is where it lands if c8 is built.

### D-c2: a moved user's id keeps its tag

Slice: c1.

> A moved user's id keeps its tag. The shard it names, G, forwards to the user's current home (D-c18).

### D-c3: placement reads `hv`; the rebalance moves misplaced users

Slice: c1.

> The rebalance later moves misplaced users to `D(email)` (§11.3). Every placement hook reads the user's stored home bucket `hv`, not its id's tag (D-c18).

### D-c4: the directory side of the move

Slice: c8a.

> **A user's move carries its bindings**, leaves moved markers, and never lets a `query` answer `free` for a key the user holds (§11.3.3, RC1, RB3-1). The entry's rehome epoch belongs to its binding, and is reset when the key changes hands (A4-2).

### D-c5: redirects for moved users

Slice: c4.

> A moved user's id or old token gets at most 2 redirects, and 3 during a move's handoff (§11.3.2). A key lookup for a moved user adds D's answer, 3 in all (RB3-17); the Worker follows up to 3.

### D-c7: the move's guard on (b)'s feed triggers

Slice: c7a.

> Two changes to (b), both made by (c)'s slices: a feed's window, filter and spill cap become parameters fixed per epoch, read by a compact isolate index (c4), and the feed triggers carry the move's guard (c7) (§7.2).

### D-c11: the third phase of the migration

Slice: c8b.

> | D-c11 | **N is sticky; moving to N > 1 is a migration with three phases** (§11), run by `ember auth shards enable` and `ember auth shards rebalance`:<br>1. Enable: a live, throttled preparation at N = 1 (§11.2), then new users go to their natural homes.<br>2. Backfill the directory from shard 0, throttled, resumable and outside the boot (RB3-4).<br>3. **Rebalance** (c8, Q13): move legacy and misplaced users off their shards in the background, at a rate bounded by the source's DO time and feed (≈ 3.5 nights at 10M sessions on shard 0 with one session per user, ≈ 9 at 20M; §11.3.9 indexes them by sessions). Each move is freeze, copy, handoff, activate. One copy serves at a time, no trigger fires, and the org-tier state and the directory bindings move with the user. It is model-checked (§11.3).<br>User, account, API key and org-tier ids are kept. Session ids and tokens change: sessions are re-keyed, their old tokens and ids stay valid as aliases for the session's lifetime, and #235's session triggers get `sessionRekeyed`. Legacy orgs stay on shard 0 (Q11). N → N' is refused in v1. | Without the rebalance, an existing app's users stay on one DO, and (c) gives the apps most likely to need it no relief (A3). Whether to build it is Q13. Aliases sign nobody out, including shipped clients that never adopt a new token (§11.3.8). |

### D-c14: `AUTH_BUSY` for a frozen user and in a handoff

Slice: c8a.

> a write, sign-in, slide or API-key verification (which writes) for a user whose move is frozen (RB3-2, A4-8), and any request for a user in a move's handoff window.

### D-c18: `hv`, `epoch` and the forwarding row on G

Slice: c1 (`hv`), c8a.

> | D-c18 | **Per-user meta that moves with the user**, `_ember_auth_user_meta(userId, hv, uver, epoch, deletedAt)`:<br>• `hv`, the home bucket, which every placement hook reads;<br>• `uver`, a per-user version that orders profile sync and the org copies across homes;<br>• `epoch`, which orders moves, incremented by the freeze (RC21);<br>• a 30-day delete tombstone.<br>The forwarding row of a moved user lives on G = `shardOf(id)` and is rewritten in place by every move (§11.3.2). The forwarding of a deleted user is dropped after 30 days (RC22). A moved marker is not: 30 days is when its former home first sends `markerCheck` to D, and the marker stays until D answers `ok` (§11.3.2, CodeRabbit r4830965246, r4832083814). | A moved user's id cannot change, but its home can, more than once (RA1, RB3). A per-shard sequence restarts on the new home (RA5, RB1). Placing the forwarding on G costs a never-moved user nothing. |

### D-c19: the per-user waiting table and the control queue

Slice: c2 (control queue), c8a (waiting table).

> | D-c19 | **Protocol messages travel in per-pair queues**: durable, FIFO, deduplicated by sequence at the receiver, never parked. **No user's message waits at a queue head**: one that must wait for its user is acknowledged and held per user on the receiver (`_ember_auth_waiting`, RB4-4). That rule is what prevents the move's head-of-line deadlock. The move's control messages also have a queue of their own per pair, as defence in depth (A5-8, RB5-12). Session events and profile sync to app shards never park either: the app shard's runtime records them per user before app code runs, and a session-event gap closes by itself through a resync from the user's home (§5.2, §10.1, A4-4, RB4-3, A5-1, RB5-2). | Today's Auth outbox is one global FIFO that parks a row after 10 attempts (`auth-outbox.ts:35-38,177-180,358`). One down shard would stall every target, and a parked `release`, `userDeleted` or `refDel` would be lost (RA15). Revision 3's model found a deadlock when a waiting user message held a shared FIFO in front of the `activate`. The waiting table removes it: model R's probe with one FIFO per pair and the waiting tables passes (§11.3.6). Revision 4 let a waiting message hold its pair's FIFO, which stalls every other user on that pair, and let a parked session event wedge its user (RB4-3, RB4-4, A4-4, A4-5). Revision 5 left a lost session event to an operator (A5-1, RB5-2). |

### D-c20: kept, shipped with #328 before c1 (D-51); its revision 6 reason

Slice: #328, before c1 (kept).

> | D-c20 | **Ember's React Native client adopts `set-auth-token`**, from c1 on, **only from an answer for the session still signed in**, as a re-issue that keeps the answer's JWT and fires no identity listener (A5-3, RB5-3). | A shipped client that never adopts a re-issued token still works through the alias, but pays a forward on each auth request (§11.3.8, RA4, RB2). |

### §1: the N-fold ceilings for existing users

Slice: —.

> - existing users, after the rebalance (§11.3);

### §2.2: `hv` and forwarding by G

Slice: c1.

> For a user id, that shard is G. It serves the user, or, once the user has moved, forwards to the current home from its forwarding row (§11.3.2).
>
> - **The home bucket `hv`** (D-c18). Each user's `_ember_auth_user_meta` row stores a bucket of its current home. Every hook that places a user-owned row reads `hv`, not the user id's tag: sessions (id and token), accounts, factors, passkeys, user-owned API keys and wallets. A user that never moved has `hv` = its id's bucket, so nothing changes for it. After a move, new rows carry T's tag (RA1). c1 adds the row.

### §3: `moved` answers and the hint cache

Slice: c4.

> - A request for a moved user by id or token takes at most 2 `moved` answers while the user is active, and 3 during a move's handoff, which then answers `AUTH_BUSY` (§11.3.2). A key lookup starts at D(key), which adds one answer before the key's `rehome` lands: D → S → G → T, 3 answers (RB3-17).
> - The Worker follows up to 3 redirects. A fourth is a 500 (`AuthRouteLoop`).
>
> Shard 0 serves it, or, for a user the rebalance moved, answers `moved` with the user's current home. A tagged value of a moved user is answered the same way by the shard its tag names: G for a user id, or the former home for an old session token. The Worker caches the answer per isolate as a hint, and evicts it on a `moved` or `AuthMisrouted` answer (§11.3.2).
>
> A hint that names a former home costs one redirect.

### §4.1: local presence for a moved user's tagged id

Slice: c3a.

> **Values whose tag does not name the executing shard** (RA1). A user id keeps its tag when the user moves. So the router checks local presence first: a placement value whose row is local (`_ember_auth_user_meta` for a user, the session or alias table for a token) is served locally. Otherwise it goes to its tag's shard, which serves it or answers `moved` (§11.3.2). Legacy values work the same way, with shard 0 as their tag's shard.

### §5.1: the move's exemption from the commit triggers, and bindings carried by a move

Slice: c8a.

> and by a user's move, which carries the binding to the new home and leaves a moved marker on the old one (§11.3.3, RC1, RB3-1).
>
> - **A move's inserts** (RC1, RB3-1). Every commit trigger carries the move's guard, `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving WHERE user_id = …)` (§11.3.4). A move creates no binding: it copies rows with their keys and their binding ids, which D's entries already name. Without the exemption the trigger would refuse the snapshot, and no move would complete (seeded in model R as `guard-skips-commit-triggers`).

### §5.2: release and rehome across a move; the query's answers for moved, incoming and frozen copies; the control queue and the waiting table

Slice: c2 (control queue), c8a.

> A user's move (§11.3) changes an entry's `home` and keeps its binding id, so a release from the new home still matches (the `release-without-binding` seeded bug). A move's `rehome(e, b)` is guarded the same way: it changes the `home` only while the entry's `req` is still b, so a rehome that arrives after a release, and after the key went to another user, changes nothing (CodeRabbit r4830239313, `rehome-without-req-guard` in model R).
>
>    - `moved(T)` when the binding is a moved marker (§11.3.3): D asks T. A move never answers `free` for a binding it carried (seeded in model R as `free-after-handoff`);
>    - nothing yet, when the holder is an INCOMING copy of a move. The holder acknowledges the query and keeps it in its per-user waiting table (below) until the copy activates, or until the move aborts, when the query is answered from the state the shard returns to (`query-incoming-free`, A4-15, RB4-4). A FROZEN copy answers `held`, naming the binding b (RB4-12);
>
> - The move's control messages have their own queue per pair (§11.3.3). It is defence in depth, not what keeps the move live: that is the waiting-table rule below. Model R passes with one FIFO per pair and the waiting tables (probe `one-fifo-per-pair`, §11.3.6), so c2 may merge the two queues if that simplifies it, and the model keeps checking both (A5-8, RB5-12).
> - **No user's message waits at a queue head** (RB4-4, A4-5). A message about one user that its receiver cannot handle yet is acknowledged and stored in `_ember_auth_waiting(userId, seq, source, msg)` on the receiver, in arrival order, so the pair's FIFO moves on for every other user. Such messages are a `query`, `refDel`, `userRow` or forwarded #235 command at an INCOMING copy, and a `refDel` or command at a FROZEN one. The rows are replayed in order in the transaction that ends the wait: activation applies them, an abort (§11.3.3) handles them from the state the shard returns to, and a handoff forwards them to the new home. Model R checks the rule with another user's message behind the waiting one on every pair the two share (W8, seeded as `wait-at-queue-head`).

### §6.2: `refAdd` through G and while moving; the cascade trigger's guard

Slice: c5a, c7a.

> routed by U's id like any request (through G for a moved user)
>
>      - `AUTH_BUSY`, when U is being moved.
>
> Like the journal triggers, it carries the `_ember_auth_moving` guard (§11.3.4): a move's handoff deletes U's user row on S without deleting the member rows of legacy orgs that stay on shard 0 (§11.3.7).

### §6.3–§6.4: refs, mirror tombstones and mirror messages across a move

Slice: c8b.

> A move carries the refs to the new home (§11.3.5).
>
> and, after a move, a message forwarded through G, whose path can reorder it. The tombstones move with the user (§11.3.5).

### §7.2: the move's guard on the feed triggers, and the rebalance's feed budget

Slice: c7a, c8b.

>   - **c7: the move's guard on the feed triggers.** A move's `moveIn` and handoff write and delete `session` and `user` rows, which (b)'s feed triggers would publish as revocations and new entries on both shards (A4-10, RB4-5). c7 creates `_ember_auth_moving`, empty, in `enable`'s `preparing` deploy (§11.2), and from then on the feed DDL emits every feed trigger with the same `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving …)` guard as the journal, replica, uniqueness and cascade triggers (§11.3.4). The feed's own `triggersCurrent` check at boot sees the new text and re-creates the triggers in one `transactionSync`, which keeps the epoch: auth-refresh §3.2 counts a body change as no gap. `FEED_COVERAGE` is not raised, so no grant renews. The guard changes what the triggers write only inside a move's transaction, and moves exist only from c8, after the guard is in place. The one feed row a move must write, S's `u:` row at the handoff, is written explicitly (§11.3.3). Without `enable` the table does not exist, and the triggers are (b)'s, byte for byte. Requiring the guard from b2, as RB4-5 asked, would put (c)'s table into (b) before the owner decides (c), and buys nothing.
> - **The rebalance's feed budget.** A move writes one `u:` row on its source (§11.3.3). With shard 0 at 16 pages, the window covers 600 s while shard 0 writes ≤ 109 rows/s. That leaves ≈ 100 moves/s off-peak, which is the rebalance's default rate (§11.3.9).

### §8: the bearer plugin after a move

Slice: c8b.

> A moved user's new token is sent in `set-auth-token`, and the old one stays valid as an alias for the session's lifetime (§11.3.8).

### §9: moved users in the admin listing; the rebalance's progress

Slice: c6, c8b.

>   - A user moved by the rebalance (§11.3) is listed by its current home only. G and former homes keep forwarding rows, not users.
>   - the rebalance's progress (§11.3).

### §10.1: #235 commands, `sessionRekeyed` and session-event order across moves

Slice: c8b.

>   - A command naming a moved user's id goes to G, which forwards it to the current home (§11.3.2). It waits while the user is frozen or in a handoff, then applies once, by its dedup key. **The dedup rows of a command about a user move with the user** (CodeRabbit r4830965208). A dedup row is `(source shard, id, userId)`: `userId` is the user whose id or key routed the command, and it is null for an org row. The move's snapshot carries U's rows (§11.3.3), and the handoff deletes them on S with U's other rows. A command that S applied, whose answer was lost, and that the source re-sends after the move reaches G, which forwards it to T, not to S. T finds the row and answers it as applied. Revision 4's first text kept the rows on S and had S check them before forwarding, which the re-send never reaches: G's row names T. The rows live as long as #235 keeps a dedup row, which outlives the source's re-sends. Model R checks it (W7, seeded as `movein-without-dedup`).
> - **A move re-keys sessions** (§11.3.3), and its triggers are suppressed, so a subscriber that keys state by session id would never see the old id end or the new one begin (RC16, RB3-13). At activation, T emits one `sessionRekeyed { userId, oldId, newId }` event per moved session to the `session` trigger subscribers. It is the only event a move emits.
> - **Session events for one user are applied in their home commit order, across moves** (CodeRabbit r4830965226, A4-4, RB4-3). S's events are committed before the handoff, but they travel in S's queues and T's in T's, so T's `sessionRekeyed` could arrive first, and a subscriber would re-key a session it has not yet seen created, or see the old id end after the new one began. Session events for a user therefore carry `(userId, sev)`: `sev` is a per-(user, target shard) sequence in U's meta (`_ember_auth_user_meta`, D-c18), which moves with U. The app shard handles a delivery in two steps:
> It is routed like any message about U (§11.3.2): it waits in U's waiting table at a FROZEN or INCOMING copy, and a former home forwards it.
> A user whose rows are mid-move is handled by its copies as any message about U is.
> and T continues U's sequence from the snapshot.
> - **The ordering contract, public API** (§15 row 21, Q7). For one user, session events reach a subscriber in the order they committed on the user's homes, across any number of moves. `sessionRekeyed { userId, oldId, newId }` follows every event about `oldId` and precedes every event about `newId`. Events of different users are not ordered with each other. Each event reaches a subscriber at most once, deduplicated by `(userId, sev)`, and a delivery never parks: a subscriber that keeps failing delays only that user's later events. **The resync case** (A5-1, RB5-2): when events for a user are lost (a restore of the app shard, or a gap that outlives 10 minutes), the subscriber gets one `sessionsResync { userId, sessions, reason }` with the user's live sessions in place of the missed events, ordered after every event it already got and before every later one. A user's last event is `userGone`.

### §11.2: `_ember_auth_moving` at `enable`; the rebalance recommended at completion

Slice: c7a, c8b.

> The same deploy creates `_ember_auth_enable` and an empty `_ember_auth_moving`, and the journal, replica and feed triggers are re-created with the move's guard (§7.2, §11.3.4).
>
> and, where c8 is deployed, recommends the rebalance, which it refuses before this point (§11.3).

### §12: the move's RPCs

Slice: c8a.

>   - the queue deliveries, including the move's `moveIn`, `prepared`, `activate`, `fwdSet`, `fwdAck` and `rehome`;

### §13: the rebalance's costs, moved users, the waiting table

Slice: c8.

> | Rebalance, once (Q13) | ≈ $75–80 per 1M users in rows, plus ≈ $1.20 in DO requests, at one session per user; +≈ $10 per 1M users for each extra session per user (§11.3.9; revision 2 said $17, RB11; revision 3 said $80–90 at 3 sessions per user) |
> | Moved users afterwards | one forward per old session until its client adopts the new token. Clients that never adopt pay 2 more DO requests per auth request (§11.3.8). |
> | Per-user waiting table (§5.2) | rows only for messages that reach a user mid-move: none in most moves |

### §14: failures during a move

Slice: c8.

> | A shard down during a move | **Before the handoff** (T down): the user is frozen on S. Its sign-ins, slides, API-key requests (A4-8) and writes answer `AUTH_BUSY`; its reads and refreshes within their grants still work (RB3-2). **After the handoff** (T or G down): no copy serves the user, and every request for it answers `AUTH_BUSY` until T and G are back (§11.3.3). | Before the handoff, the CLI abandons after 10 s, and S serves again. After it, the move only rolls forward; this is the price of one writer. With S = G, the window is one delivery to T. |
> | A user's old session token, from a client that never adopts the new one | Every auth request pays the forward: up to 2 redirects (§11.3.8). | The alias lives as long as the session, so the client is not signed out. `aliasedRequests` in the status page counts them. |
> | **A user mid-move with T or G down** (RB4-4, A4-5) | Messages about that user wait in the receiver's per-user waiting table. The pair's queue moves on for every other user, so the 1/N blast radius holds during a move. | Replayed in order at activation or abort (§5.2). Model R checks W8. |
> | **A rebalance started before the backfill completed** (RB3-12) | A legacy user moved before its key was adopted would leave its email grantable to someone else. | Refused: the CLI and S's alarm refuse `rebalance` while `legacyProbe` is on (§11.3). Seeded in model R. |

### §15: public surface of the rebalance

Slice: c2, c6, c8b.

> | 7 | `AUTH_BUSY` | Better Auth API error, HTTP 503, `Retry-After: 1` | — | D-c14: a reservation or remote call that cannot finish, retries exhausted on `stale`, a write, sign-in, slide or API-key verification for a frozen user (A4-8), any request in a move's handoff window, a re-run past 8 needs | c2 |
> | 13 | `GET /api/_ember/auth/status` | `+ shards: Array<{ shard, sessions, reconfirmRate, beyondSupportedScale, directoryPending, outboxDepth, stuckQueues, feedPages, moved, aliasedRequests, waitingMessages }>`, `+ stuckSessionEvents?` (app shards), `+ rebalance?: { moved, remaining, rate, paused }` | — | §9, §5.2, §7.2, §11.3 | c6 (c8b for `rebalance`, `aliasedRequests`) |
> | 20 | `ember auth shards rebalance [--rate R] [--abandon-after S]` | CLI; refused while the backfill's `legacyProbe` is on | feed-safe rate; 10 s | §11.3 (Q13) | c8b |
> | 21 | *behavior* re-issued session tokens **and session ids** for moved users; the `sessionRekeyed { userId, oldId, newId }` event and its ordering | `Set-Cookie`, `set-auth-token`; the old token and the old session id stay valid as aliases for the session's lifetime; one event per moved session to #235's `session` trigger subscribers. **Ordering contract** (§10.1): for one user, session events arrive in the order they committed on the user's homes, across moves; `sessionRekeyed` follows every event about `oldId` and precedes every event about `newId`; no order across users; at most once per subscriber, by `(userId, sev)`; never parked; **a `sessionsResync { userId, sessions, reason }` replaces events lost to a restore of the app shard or to a gap that outlives 10 minutes**, ordered after every event already delivered and before every later one; `userGone` is a user's last event | — | §11.3.8, §10.1 (RC16, RB3-13, A4-4, A5-1, RB5-2). A client that never adopts the new token keeps working and pays a forward per auth request. An app that stores session ids sees them change, and is told by the event. | c8b |
> | 28 | *behavior* the two-factor plugin's trust-device records | the `verification` rows `trust-device-*` whose value is the user's id move with the user | — | §11.3.3 (RC9). A moved 2FA user is not asked for a code again on a trusted device. | c8b |
> | 29 | *behavior* session-event and profile-sync deliveries to app shards at N > 1 | never parked: recorded in a per-user inbox before app code runs; session events applied in `sev` order per user, a gap closed by an automatic resync after 10 minutes or after a restore of the app shard (`sessionResyncs` on the status page); profile sync applied newest `uver` first, never waiting for a gap; a failing subscriber delays only that user | — | §5.2, §10.1 (A4-4, RB4-3, A5-1, A5-5, RB5-2, RB5-4). Replicas and other triggers park as today, per target. | c5a (inbox, resync, audit after a restore), c8b (`sev` across moves) |

### §19: a follow-up of the frozen refusals

Slice: —.

> - **Best-effort API-key `lastRequest` and `requestCount` while frozen**, instead of `AUTH_BUSY` (A4-8), if users of API keys ask for it.

### §20: tension 17's first half

Slice: c7a.

> 17. **(b)'s feed triggers have no move guard, and (b)'s isolate index holds ≈ 375 KB per page.** c7 adds the guard behind the feed's `triggersCurrent`, with no new epoch, and c4 the compact index. Neither changes (b)'s wire format, so b2 needs no version field (§7.2, RB4-5, A4-10).

### §21 Q7: the public surface the rebalance adds

Slice: c8b. Revision 6's Q7 listed these among the public API: `ember auth shards rebalance`; token re-issue with aliases, and the `sessionRekeyed` event; `AUTH_BUSY` for API-key requests while their user is frozen (A4-8); and, in the ordering contract of session events, "in home commit order across moves; `sessionRekeyed` after every event about `oldId` and before every event about `newId`". Its row:

> | Q7 | **Public API beyond #217** (§15):<br>• `ember.shards` and `ember.locationHint`;<br>• `AUTH_BUSY` and the five 500 codes;<br>• the three cookies (`auth_home` long-lived);<br>• `EMBER_AUTH_PLACE_KEY`;<br>• the CLI commands `ember auth shards status`, `ember auth shards enable` and `ember auth shards rebalance` (CodeRabbit r4830239367);<br>• per-shard status, rotation and users fields;<br>• the replica source family (`auth`, `auth:<k>`);<br>• token re-issue with aliases, and the `sessionRekeyed` event;<br>• the RN client's `request()` adopting `set-auth-token` only for the session still signed in, as a re-issue that keeps the answer's JWT (row 23, A5-3);<br>• `*.before` hooks re-running, and send callbacks deferred to the committing run;<br>• the app-side `uver` check;<br>• **API-key requests answer `AUTH_BUSY` while their user is frozen**, since verifying a key writes to it (A4-8);<br>• **the ordering contract of session events** (§10.1, §15 row 21): per user, in home commit order across moves; `sessionRekeyed` after every event about `oldId` and before every event about `newId`; no order across users; at most once per subscriber, by `(userId, sev)`; never parked; **a `sessionsResync` in place of events lost to a restore of the app shard or to a gap that outlives 10 minutes** (A5-1, RB5-2); `userGone` last;<br>• profile sync applied newest `uver` first (A5-5);<br>• `sessionResyncs`, `stuckSessionEvents`, `stuckProfileSync` and `ember auth events skip --kind` (§5.2). | Accept. Keep `ember.authRoutes` out of v1. | Each is needed to run, migrate or observe N > 1. The escape hatch for unaudited plugins can wait for a user who needs one. |

## 17. Slices c8a and c8b (moved from auth-sharding.md §17)

Each slice is ≤ ~1,500 non-test lines and starts after c7b. With the parts of §R that return to c1–c7 (≈ 230 lines: `hv` in c1, the control queue in c2, local presence in c3a, `moved` hops and the hint cache in c4, `refAdd`'s moving answer in c5a, two status fields in c6, the move's guard in c7a), the rebalance costs ≈ 2,360 lines over 2 PRs, plus those changes in the slices they belong to.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|

| **c8a. Rebalance: the move** | freeze (with the epoch bump and the frozen refusals), `moveIn`, handoff, `fwdSet`/`fwdAck`, activate (with the journal promotion), `rehome`, abandon; trigger suppression and the commit-trigger exemption; forwarding on G and on former homes; the directory side: bindings in the snapshot, moved markers, the query answers, the rehome guard and the rehome epoch per binding (A4-2); the per-user waiting table and its replay at activation, abort and handoff (RB4-4); `setShouldSkipSessionRefresh` while frozen (RB4-6); the `legacyProbe` precondition; model R moved into `packages/auth/test/move-model/`, with **its own row in CI's `test` matrix** (≈ 35 minutes serially as measured on the dev laptop: the jobs ≈ 24, the probes ≈ 10, the seeds under 1; so the row runs as three parallel shards of ≈ 10–13 minutes: R13 with its probe, R18 and R14 with R14's probe, and the rest; past AGENTS.md's couple of minutes, RB5-10) | moves run only under the flag | ~1,220 (move steps and abandon 600, frozen refusals 40, journal promotion 50, trigger suppression and exemption 110, forwarding 200, bindings, markers and rehome 160, waiting table 60) |
| **c8b. Rebalance: clients, keys, command** | aliases, `aliasGone` and token re-issue; API-key forwarding by row id and hash, `keyGone` to every former home (RB4-8); trust-device rows; `sessionRekeyed` events, and U's `_ember_auth_user_sev` rows in the snapshot, so T continues U's `sev` and c5c's per-user order holds across moves (CodeRabbit r4830965226, A4-4, RB4-3, RB4-16); U's command dedup rows in the snapshot (CodeRabbit r4830965208); the org-tier state in the snapshot; expiry of forwarding rows, and of moved markers after D's `markerCheck` (CodeRabbit r4830965246); `ember auth shards rebalance` with the feed-safe rate, the pause and the status fields | the command is new | ~910 (aliases and re-issue 200, API keys 80, trust-device 40, re-key events and `sev` in the snapshot 80, command dedup in the snapshot 50, org-tier snapshot 80, expiry and marker checks 90, CLI, rate, pause and status 290) |

**c8 is an owner question** (Q13). If approved, it lands on three conditions: model R, with its directory side and its two-user jobs, passes in its own CI row: every job except R1, which stays unchecked over the 5M-state budget while R1b and R1c check its classes, its 44 seeded bugs each caught by the property it names, and its probes passing (§11.3.6, RB5-10, A5-10); c8a and c8b are reviewed against model R before merge; and c8b's bench run (10k users, ≈ 0.8M rows, §18) shows the per-user rows, S's time, and the forward and renewal costs of §11.3.9.

## 18. Tests (moved from auth-sharding.md §18)

| Slice | Node | workerd | Model | Bench |
|---|---|---|---|---|
| c8a, c8b | the move steps with a crash between each; trigger suppression (no sync, replica or cascade row for a move) and the commit triggers accepting `moveIn`; forwarding after 1, 2 and 3 moves, by id, old token, API key id and hash, and email; a rival's sign-up with a moving user's email at every step answers `USER_ALREADY_EXISTS`; sign-in while frozen answers `AUTH_BUSY`; aliases for cookie, bearer and RN clients that never adopt the new token, across the session's sliding expiry; a JWT with an old `sid`, and an API-key JWT's `sensitive` check; 2FA trust survives; one `sessionRekeyed` event per session, delivered after S's earlier session events with S's queue held back; a command re-sent after a move with its first answer lost applies once; another user's messages pass a user's waiting ones on a shared pair; a key released, re-taken by another user who moves, keeps that user's rehomes (A4-2); `keyGone` reaches every former home; a moved marker kept while D's rehome is held back, dropped after it; abandon before and refusal after the handoff | rebalance 10k legacy and misplaced users while they sign in, refresh, change email, revoke and are deleted; nobody is signed out; the org tier follows; the app's `users` table sees no create or delete | **model R** (`move-model.ts`, §11.3.6) in **its own CI row** (RB5-10): every job except R1 (unchecked over the budget, its classes in R1b and R1c), its 44 seeded bugs and its probes | remote, in the envelope: on c7's environment, rebalance 10k of its users (≈ 0.8M rows) at the feed-safe rate: time, rows written, S's DO time and feed window |

The bench envelope's arithmetic (auth-sharding.md §18):
- **c8's rebalance**: ≈ 80 rows per user (§11.3.9). 10k of c7's users: **≈ 0.8M**.

## Appendix B. Runs beyond the envelope (moved from auth-sharding.md Appendix B)

| Run | Claim | Expected result | Setup | Rows written and cost | Pass/fail rule | Needs |
|---|---|---|---|---|---|---|
| **B4. Rebalance of 100k users** | ≈ 80 rows and ≈ 2 ms of S's DO time per user; ≈ 100 users/s at the feed-safe rate off-peak; nobody signed out | within the estimates | B3's environment, 100k of its legacy users moved at the feed-safe rate, with 1,000 clients holding sessions, some never adopting re-issued tokens | **≈ 8M, ≈ $9** | Pass: rows within 30 %, S's time within 2×, no client signed out, and a post-run audit finds one serving copy per user and every directory entry naming its user's home. Fail: c8b is not released | c8 |

Not proposed:
- **A 10M-user rebalance** (≈ 800M rows, ≈ $880): its costs extrapolate from B4's per-user figures.

## Q13 as revision 6 asked it

| # | Question | Recommendation | Reason |
|---|---|---|---|
| Q13 | **Build c8, the rebalance?** (new in revision 4). | **Yes, on its gate.** Build c8a and c8b after c7, approved only if: model R with its directory side and its two-user jobs passes in its own CI row (every job except R1, which stays unchecked over the budget while R1b and R1c check its classes; its 44 seeded bugs; its probes; §11.3.6, RB5-10, A5-10); c8a and c8b are reviewed against model R; and c8b's bench run in the envelope (10k users, ≈ 0.8M rows, §18) confirms the per-user costs. | **With c8**, an existing app's users spread too: §1's N-fold ceilings hold for its whole population's sign-ins, sessions, refreshes and `sensitive` checks, with the legacy-org exception of Q11. Nobody is signed out. User ids do not change; session ids do, with the old ones kept as aliases and a `sessionRekeyed` event (§11.3.9). **Without c8**, an existing app gets only Q1's relief for new users, and its legacy users keep saturating shard 0.<br>**Cost**: ≈ $75–80 per million users in rows and ≈ $1.20 in DO requests, once, at one session per user (+ ≈ $10 per million for each extra session per user); ≈ 2,130 lines in two PRs.<br>**Duration**, off-peak, by sessions on shard 0 (§11.3.9, A4-9): with one session per user, ≈ 2.8 h at 1M sessions, ≈ 28 h (3.5 nights) at 10M, ≈ 73 h (9 nights) at 20M, or ≈ 58 h (7 nights) with Q12; with two per user, ≈ 14 h (1.5 nights) at 10M and ≈ 40 h (5 nights) at 20M, ≈ 30 h (4 nights) with Q12.<br>**Its risk**: it is the slice whose numbers moved in every revision, and the one that touches every existing user. The protocol is model-checked, including the directory side, sign-in while frozen and API keys (RC1, RB3-1, RB3-2, RC3), and, in revision 5, a rival who moves and a third user (A4-2) and two users on shared queues (RB4-3, RB4-4), and, in revision 6, lost session events and a restore of the app shard (A5-1, RB5-2); its bounds and what it does not cover are listed (§11.3.6). Review A's re-check asked for this to be the owner's call, and the reviewer brief agreed. |

**The owner's decision** (2026-12-08, D-49): not now. c8a–c8b and model R's CI row move to a follow-up issue outside #250, built when a real app needs to move existing users off shard 0.

## Known open points of revision 6 about the rebalance

- **Model R's R1 stays unchecked at its full bounds** (over the 5M-state budget); R1b and R1c check its classes apart, and commands with session events are checked apart (R11, R13). Effect on Q13 only: c8's gate is every job except R1.
- **A message for V is checked on some pairs only** (§11.3.6); the pairs from a former home to G and from O to B and C follow the same waiting-table rule, unchecked there. Effect on Q13's review of c8a only.
- **The costs and durations are estimates** until c4–c8b measure them: the inbox's ≈ 0.1 ms per delivery (Q10), `enable`'s ≈ $21 and the rebalance's ≈ $75–80 per million users, the backfill's and the move's hours. Effect: Q1's and Q13's numbers can move; none of them changes a recommendation unless off by ≈ 2×. (The rebalance's share: its ≈ $75–80 per million users and the move's hours.)
