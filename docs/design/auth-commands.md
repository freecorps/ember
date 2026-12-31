# Auth commands and Auth triggers (#235)

Status: **Accepted**, with the decisions of §16. **All of it is built**, in the slices of §15. contracts.md's "Auth commands", "`ctx.authAdmin`", "Session events" and "Organizations in the org shard" say what they do.

Issue #235 (L15, epic #255, roadmap #256). This note builds on [`auth-sharding.md`](auth-sharding.md) (#217, accepted), on c5c's profile sync as built (§Appendix C there) and on #396's outbox lineage as built (#462). It refines that note's §10.1 sketch. Where it departs from that sketch, the departure is recorded in §16. Code is cited at ce9c5327 as `path:line`.

The protocol is checked by an exhaustive model in `packages/auth/test/commands-model/` (§14), which runs in CI's own `test (auth commands model)` job.

## 1. Summary

**Commands, shard → Auth.**
- A mutation calls `ctx.authCommands.<model>.<op>(…)`. That writes a row to `_ember_auth_commands` in the mutation's own transaction and returns the command's id, drawn at insert.
- The Shard alarm sends the rows **per (app shard, Auth shard) pair**, as a FIFO. It never parks: retries back off up to 5 minutes, and a pair whose head has failed for 10 minutes is reported. This is c2's queue discipline, reused; c2's tables are not (§4.5).
- On the Auth shard, `applyCommands(source, batch)` runs each command in its own transaction, through Better Auth's adapter, with hooks and the replica journal. The command's effect and a **seen entry** `(source, id) → result` commit together.
- A re-sent command finds its seen entry and gets the stored result back without running again. Dedup is by id, not by a sequence mark, so a restore of the app shard cannot make the Auth shard drop a new command (§5.3).
- Results come back in the RPC's answer. The app shard records them in one transaction: it deletes each answered row and schedules its `onComplete`.
- A command addressed by a directory key (email, slug, Stripe id) goes first to the key's directory shard D. If the row lives elsewhere, D answers `redirect` with the holder and its binding's `bid`, and the app shard moves the row, with the same id, to the holder's pair. The holder applies it only under that `bid`; a key that moved meanwhile sends the row back to D, which re-resolves it only by a compare-and-set on its cached redirect, so at most one holder ever applies it. A key that keeps moving fails the command with `KeyUnstable` after eight moves (§4.3).
- Every target refuses a command older than 24 days that it has no `seen` entry for (`CommandExpired`), so no re-send outlives the 31-day retention of its results (§5.2).
- A uniqueness conflict is a result (`ok: false`), reported only when the directory's entry is **active** (§6.2). A permanent failure is written only after `seen` is checked again in its own transaction, so a command never reports its own effect as a failure (§4.4).

**Tenant isolation.** The Auth shard checks each command against the source shard's name and its own stored rows, inside the command's transaction (§7):
- an org shard `org:X` may write only X's org-tier rows, and only the fields Better Auth accepts as input (no Stripe id: those are system-only);
- it may write a user's row only if the app opts in (`ember.commands.orgMemberUsers`), and then only while O's own member rows hold that user in X. Without the opt-in it may not: org authority can create members, so it could make any user a member of X and then write that user's row;
- a session's new active org or team passes Better Auth's `set-active` checks, read at the org's home O. Org authority may only clear it. The JWT's `org` claim comes from that field, so it is a tenant boundary;
- `global:main`, and any shard kind the app lists as system, may write any row of the nine models a command can name (§7.1), so never one that carries a credential (accounts, verifications, two-factor secrets, JWKS, passkeys, API keys).

**Triggers, Auth → shards.**
- **`session` events** travel on c5c's per-target drain and the app shard's per-user inbox. They are applied in commit order per user (`sev`). A gap is closed by an automatic resync, and an app-shard restore by the audit. Nothing parks. #396's epoch resets every user on a switch (§9).
- **`subscription` changes** with `ember.replicate.subscription` join the org replica set, from the org's home O. Their app triggers fire in the org shard like any replica table's (§10).

**`ctx.authAdmin`**, in actions only, is a routed RPC with a 2 s deadline. Its reads and writes follow the same authority classes as a command, its reads pass the public filter, and secrets never leave the Auth shard. It fails with `Unavailable` (§11).

## 2. Public surface (decided in §16)

```ts
// ember/billing.ts: a mutation on the org shard org:<orgId>
export const rename = mutation({
  args: { orgId: v.string(), name: v.string() },
  handler: (ctx, { orgId, name }) => {
    const { id } = ctx.authCommands.organization.update(
      [{ field: "id", value: orgId }],
      { name },
      { onComplete: internal.billing.renamed },
    );
    // `id` names the command; the update shows in auth:organization once applied (typically < 1 s).
  },
});

export const renamed = internalMutation({
  args: authCommandResult, // { id, ok, error?: { code, message }, result? }
  handler: (ctx, r) => { /* … */ },
});
```

| Name | Where | Shape | Notes |
|---|---|---|---|
| `ctx.authCommands.<model>.create(data, opts?)` | mutations | → `{ id, rowId }` | `rowId` is the new row's id, drawn at insert (tagged at N > 1), so later commands in the same mutation can name it (§4.2). With `opts.key`, both come from the key's hash (§6.3) |
| `ctx.authCommands.<model>.update(where, data, opts?)` | mutations | → `{ id }` | Better Auth's `updateOne`: one row, by a routable `where` (§4.2) |
| `ctx.authCommands.<model>.delete(where, opts?)` | mutations | → `{ id }` | `deleteOne` |
| `ctx.authCommands.<model>.deleteMany(where, opts?)` | mutations | → `{ id }` | Only by a placement field (`userId`, `organizationId`, `referenceId`): one owner, one shard (§8) |
| `opts.onComplete` | | an internal mutation reference | Runs once in the source shard with `{ id, ok, error?, result? }` (§6.1) |
| `opts.key` | | string, ≤ 128 chars | Replaces the random id: dedup across the app's own re-issues (§6.3) |
| `authCommandResult` | `@freecorps/ember-server` | `v.*` validator | For `onComplete`'s `args` |
| `ctx.authAdmin.<model>.findOne/findMany/count/create/update/delete/deleteMany` | actions | async, with the result | §11 |
| `ember.replicate.events` in `auth.config.ts` | | `{ session?: { to, fn, kinds? } }` | §9 |
| `ember.replicate.subscription` in `auth.config.ts` | | `true \| { indexes }` | §10. Needs `ember.replicate.organization` |
| `ember.commands` in `auth.config.ts` | | `{ system?: string[]; userShard?: string; orgMemberUsers?: boolean }` | §7.1. `global:main` is always a system source. `orgMemberUsers` is off by default. |
| `CommandNotRoutable` | `EmberError` code | thrown at insert | §4.2. Thrown at N > 1. At N = 1 it is a dev-time warning (auth-sharding.md §10.1, Q9) |
| `CommandRefused` and the other result codes | the `error.code` of a result | — | §6.1. Another tenant's row answers `NotFound`, never `CommandRefused` (§7.2) |
| `Unavailable` | `EmberError` code from `ctx.authAdmin` | — | §11 |

`ctx.authCommands` does not exist in queries, in actions (they have `ctx.authAdmin`) or in component functions in v1. In a local run of a mutation (offline, optimistic), calling it records nothing and returns placeholder ids: the server's run writes the command.

## 3. What exists, and what each part reuses

| Need | Existing piece | Reused as is? |
|---|---|---|
| Shard → Auth channel | none: `ActionAuth` has only `getUserIdentity` and `require` (`packages/server/src/functions.ts:143-147`) | New |
| Per-pair durable FIFO that never parks | Auth ⇄ Auth queues (`packages/auth/src/shards/queues.ts`, c2) | The discipline only (§4.5) |
| Running a write through Better Auth on the owning shard | the adapter's router, owner rule, re-run wrapper (c3a, c3b) | Yes |
| Uniqueness | the directory and its reservation protocol (auth-sharding.md §5.2, c2) | Yes, plus the entry state in the conflict answer (§6.2) |
| Auth → app shard durable delivery, never parked, per user | c5c's `drainTargets` (`packages/runtime/src/auth-sync-out.ts`), the inbox (`auth-inbox.ts`), #396's lineage (#462) | Yes, with a new message kind `session` (§9) |
| Org replicas from the org's home | c5b2's replica family `auth:<k>` (`packages/runtime/src/auth-replicas.ts`) | Yes, plus `subscription` (§10) |
| App triggers on replica tables | contracts.md "Triggers" | Yes |

## 4. Commands: the row, the target, the delivery

### 4.1 The row

`_ember_auth_commands(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, target INTEGER NULL, key_kind TEXT NULL, key TEXT NULL, model TEXT, op TEXT, where TEXT, data TEXT, on_complete TEXT NULL, created_at INTEGER, attempts INTEGER, next_at INTEGER, retry_since INTEGER NULL, bid TEXT NULL, not_held TEXT NULL)` is written on the app shard, in the mutation's transaction.
- `id` is 128 random bits, or the hash of `opts.key` (§6.3). A create's `rowId` is drawn with it, from the same hash when there is a key.
- `target` is the Auth shard, or NULL until the alarm resolves a directory key (§4.2).
- `created_at` is the command's **issuance time**: set at insert, never changed (a redirect or a `notHeld` keeps it), and sent with every try. Every target checks its age (§5.2).
- `attempts` and `next_at` are the command's own backoff. They stay with the row when it moves between pairs (§4.3).
- `retry_since` is when the command's wait for a user no home knows started (§4.2's create-then-reference wait), NULL while it is not waiting for one. No other `retry` sets it. `bid` and `not_held` carry a redirect's binding and a `notHeld` answer's (§4.3).
- **Types.** `bid` and `not_held` are `TEXT`: a bid is D's request id, 128 random bits as 32 hex digits (`newRequestId`, `packages/auth/src/shards/reservations.ts:126`), stored `TEXT` in `_ember_auth_bindings` and D's entry (`packages/auth/src/shards/directory.ts:28-36`). As `INTEGER`, SQLite's type affinity would store an all-digit bid as a REAL (`12345678901234567890123456789012` reads back as `1.2345678901234567e+31`), which never equals the binding, so even a key that never moves would loop. Bids are compared as strings only. The other columns hold what their names say: `id`, `key_kind`, `key` and the JSON columns `TEXT`; `seq`, `target` (an Auth shard's index), the times (ms) and `attempts` `INTEGER`. On the Auth side, `_ember_auth_cmd_seen(source TEXT, id TEXT, result TEXT, rr INTEGER, at INTEGER, PRIMARY KEY (source, id))`, where `result` is the JSON result (a cached redirect's `bid` inside it as a string) and `rr` is D's re-resolution count (§4.3). `_ember_auth_cmd_hook_fails(source TEXT, id TEXT, n INTEGER, since INTEGER, at INTEGER, PRIMARY KEY (source, id))` counts the tries of a command that has no result yet in which the app's own hook threw (§4.4 step 3); the transaction that writes the command's result deletes it.
- **The pair's own state.** `_ember_auth_cmd_pairs(target INTEGER PRIMARY KEY, attempts INTEGER, next_at INTEGER, failing_since INTEGER NULL, error TEXT NULL)` holds, per target, what §4.3 needs that belongs to no one command: the failed calls' backoff (`attempts`, `next_at`), when the pair's head started failing and the last error (`stuckAuthCommands`). A pair has a row only while it fails: the call that answers its last failure deletes it. It is kept on disk, not in memory, so an eviction neither resets a backoff nor restarts the 10 minutes of the report.
  - **A restore of the app shard** takes it back to the bookmark with the commands, in the same SQLite. Neither column decides whether a command applies, so nothing can be lost or run twice. A restored `next_at` is at most 5 minutes past the bookmark, so it delays the pair by no more than the backoff's cap. A restored `failing_since` may report the pair as stuck at once, for a failure that has since ended, until the pair's next answered call clears it. A failure that began after the bookmark is counted from its next failed call.
  - Both tables are created by the first command a shard writes, in that mutation's transaction: a shard that never issues one has neither.
- The insert schedules the alarm; the mutation's commit makes the row durable with the app's own writes. A rolled-back mutation leaves no command.
- The table is internal (`_ember_*`): hidden from the Data Browser and ignored by replication, like every `_ember_*` table.
- The insert counts in the mutation's `rowsWritten` and `bytesWritten` (UTF-8 bytes). A command's `data` and its `where` are each capped at 64 KiB of JSON.

### 4.2 The target

At N = 1 every command targets shard 0. At N > 1 the target comes from the command's own fields, in this order. This is auth-sharding.md §4.1's owner rule.
1. **A tagged id** in `where` (`id = …`), or a create's placement field (`organizationId`, `referenceId` or `userId` in `data`; `teamId` for a `teamMember`, whose team's id carries O's tag). The target is the tag's shard, fixed at insert, and a create's `rowId` is drawn in the owner's bucket. A `deleteMany` is routed by the same placement field of its model in `where`.
2. **A root create** (`user.create`, `organization.create`). Its `rowId` is drawn at insert, with a random bucket, so its home is a random shard, fixed at insert. The directory key (email, slug) is reserved from there by §5.2's remote path.
3. **A directory key** in `where` (`user` by `email`, `organization` by `slug`, `subscription` by `stripeSubscriptionId`, `user` by `stripeCustomerId`). The row stores the key, and the alarm computes `D(key)` before the first send. That needs `K_place`'s HMAC, which is async WebCrypto, so it cannot run in the synchronous mutation. The target is fixed the first time it is computed, in the alarm's transaction that records it.
   - **Order.** A keyed row belongs to no pair until then, so the alarm resolves every such row before it reads any pair, rows added meanwhile included. A command never overtakes an earlier one of its pair.
   - **Failure.** The HMAC is local, with no call to another object. If it cannot be computed (no `K_place`), nothing is sent, since any pair may have a row among those. The wait backs off like a pair's and is reported as `stuckAuthCommands` with `target: -1`.
4. **Anything else** (`where role = "x"`, `deleteMany member where createdAt < …`, a `where` with two clauses that name two owners) throws `CommandNotRoutable` at insert at N > 1. At N = 1 it is a dev-time warning and the command runs.

**A row never moves to another shard.** An update that sets the row's placement field (rule 1's) to an owner on another Auth shard would leave the row where it is, and commands and requests by the new owner would not find it. It is refused with `CommandNotRoutable`:
- in the mutation, when `where` names the row's id;
- on the Auth shard for every other one, a keyed command's or a write by the app's own hook: the router, which sees what the hooks made of the data, refuses the write on the shard that holds the row.
At N = 1 there is one shard, and the update runs. An app that moves a row creates it under the new owner and deletes the old one.

**Departure from §10.1.** §10.1 fixed rule 3's target at insert as "a pure function of the key". It is a pure function, but an async one. §10.1 also homed a command-created user at `D(email)`. Rule 2 homes it on a random shard instead. Such a user pays one redirect on keyed sign-ins, the same three calls A18's pad already costs every sign-in at N > 1 (c4a-11). The alternative is a synchronous HMAC in JavaScript on the app shard, which would put `K_place` in app-shard code. Decision 4.

**Create, then reference** (auth-sharding.md §10.1, kept). A mutation that creates a user, then a member naming its `rowId`, sends two commands to two targets.
- If the member create arrives first, O does not find the user by its tag on its home. The home says it has no trace of the id (`unknown`), and O keeps no tombstone for it (auth-sharding.md §6.2). O answers `{ retry, unknownUser }`, naming the id.
- **The wait is 60 s, and the app shard starts it**, by setting the row's `retry_since` in the transaction that records an `unknownUser` answer, then sending it with every later try. It starts only once the app shard holds no command of its own that creates that user and was issued before this one (a smaller `seq`): while one is unanswered, the answer leaves `retry_since` NULL. No other `retry` starts it, and one that comes later does not stop it.
- After 60 s the result is `ok: false`, `USER_NOT_FOUND`. A user its home has deleted (`gone`) is not coming back: that is the result at once.
- **So a member naming a user its own app shard created before it fails only if that create failed.** The create may come arbitrarily late: H down, its pair backing off for up to 5 minutes after H is back, or a head before it in the pair. Each simpler clock fails a member whose user is then created:
  - from `created_at`, or from the first `retry` of any kind: an outage of H longer than 60 s uses the wait up before the first `unknown` (model R's seed `busyStarts`);
  - from the first `unknown`: H is back and answers O, but the create's own pair is still in its backoff, which can be five times the wait (seed `createIgnored`).
- **If H goes down after an `unknown`, with the create still unsent**, nothing changes: O's tries answer `retry` for the outage, the create stays on the app shard, and the wait has not started. If the create was answered before that (it failed, or the wait is for a user no command here creates), the wait goes on through the outage: a try after it that still gets `unknown` ends the command.
- A user created by another app shard, or by a request, is one no command here creates: the wait is 60 s from the first `unknown`.
- **A reference issued before its create** gets the plain 60 s too. An app can do that with `opts.key`, which gives a `rowId` again and again (§6.3): a first create under the key failed, and a later mutation issues the member, then the create again. If that create held the wait, a member ahead of it in the same pair would block it, and itself, until the 24-day cutoff.
- **No two pairs wait on each other for ever.** A command waits without a limit only for a create with a smaller `seq`. A create's row never moves, so it keeps its `seq`, and a row that moves goes behind every row there is. In a cycle, each waiting row is ahead of the next pair's create, so each create would have to be older than itself.
- **A mixed deployment.** An H on the version before `gone` and `unknown` answers a bare `{ deleted: true }` for both. For a command, O takes it as not known yet: no tombstone, and the wait above. A request is refused and keeps its tombstone, as before.
- While O answers `retry`, its pair's later commands wait behind it: the pair is a FIFO. That includes the time the user's create waits on its own pair.

### 4.3 Delivery

The Shard alarm, per pair:
- **Send.** It sends the pair's first `batch` rows, 32 by default and at most 1 MiB of `where` and `data` (one row always goes), in `seq` order, as `applyCommands(source, rows)` on that Auth shard through `authStub`. `source` is the app shard's name, which the runtime takes from the Durable Object's own name, not from app code. One call per pair is outstanding. A call past its 10 s timeout is treated as failed, and the same rows are sent again: two calls for one row can then be in flight.
- **Record.** The answer is one result per command, up to the first `retry`. It is recorded in **one** transaction:
  - each result, `ok: true` or `ok: false`, deletes its row and schedules the row's `onComplete` with the result;
  - each `redirect { holder, bid }` moves its row to the holder's pair with that `bid`: same `id`, a new `seq`, so the row goes behind that pair's rows;
  - each `notHeld` moves its row back to D's pair the same way, with `not_held` set to the `bid` that failed (with no target, so the alarm computes `D(key)` again: the same shard);
  - the first `retry` stops the batch, and that row and the rows after it stay as they are, so the FIFO is kept.
  An answer to a call the alarm no longer waits on, because it timed out, is dropped. The rows it answered are sent again and deduped (§5).
- **Backoff and report.** A failed call backs the pair off: 1 s, doubling, capped at 5 minutes. A command's own failed attempts back it off the same way, through its row's `attempts` and `next_at`: every `retry` and every `notHeld` is one, and a redirect is not. The row keeps both when it moves between pairs, so a command going back and forth between D and holders is paced as a whole, not per hop, and a pair's head holds its pair until its `next_at`. The pair is never parked. An answer the app shard could not record is a failed call too. A pair whose head has failed for 10 minutes is reported on the status page as `stuckAuthCommands { target, since, head, error }`. Another pair never waits for that pair's backoff, only for a call in the same alarm turn (next point).
- **What a turn waits for.** `alarm()` arms the shard's next alarm after the sends, because that time depends on what they recorded. So an Auth shard that hangs delays the shard's next alarm (its next jobs, its due rows, the other pairs' next batches) by up to the call timeout, 10 s, on each attempt, with the pair's backoff between attempts. The other work of the same turn is not held up. The pairs of a turn are sent side by side, one call each, so with several Auth shards hanging a turn still waits one timeout, not one per target.
- **Redirect.** It comes only from a directory shard D answering for a key it does not hold locally:
  - **D's answer names the binding.** D answers `redirect { holder, bid }` from its active entry, where `bid` is the binding's id (auth-sharding.md §5.2 binds with bid = r, the reservation's request id, which is never reused). D writes the redirect to `seen` like any result, so a re-send gets the same answer.
  - **The holder applies only under that `bid`.** In the command's transaction it checks that it still holds the key under that binding. If the key changed, the row was deleted, or the key was bound again under another `bid` between D's answer and the delivery, it answers `notHeld`. A `notHeld` is not cached, so a later delivery is checked against the binding again.
  - **D re-resolves by compare-and-set.** A row sent back by `notHeld` carries the `bid` that failed. D re-resolves it only if its cached redirect still names that `bid`; otherwise its cache is already newer, and it answers the cached redirect. Re-resolving, in one transaction:
    - **the failed binding is still D's entry**: the holder released the key (it drops its binding and queues `release` to D, `packages/auth/src/shards/directory.ts:141`), and the release has not arrived. D answers `retry`, not the same redirect, so the row waits out its backoff instead of bouncing between D and the holder until the release lands (seed `notHeldRedirectsSameBid`);
    - **the entry is pending** (the key is being bound again): `retry`;
    - **the entry is gone**: `NotFound`, cached (a key of a field this Auth DO does not have, its plugin not installed, is a `ValidationError` before D looks, as at N = 1);
    - **another binding is active**: a validated transition. D counts it in the `seen` row (`rr`) and caches a redirect to that binding, or, past **N = 8** validated transitions for the command, caches the terminal `KeyUnstable` (`ok: false`, through `onComplete`).
  - So the cache moves past a holder only once that holder can never apply the command (bids are never reused), and at most one holder ever applies it. Each validated transition needs the key's binding to have changed while the command was in flight, so a command under a key that keeps moving visits at most N + 1 holders and then fails, instead of chasing the key for ever (each hop also backs it off). N = 8: a key moves on an email or slug change, or a delete and re-create; eight such moves inside one command's life is churn no app means, and eight hops with the backoff take minutes, not hours.
  - **A pending entry answers `retry`.** While the key is moving (D's entry pending), D answers `retry`, which is not cached, ends the batch and backs the command off like any `retry`.
  - Model C's `move` and `moveRestore` jobs check this (§14.1), with the release on its way to D as a step of its own; its invariants C-term and C-unstable check the bound. Caching `notHeld` at the holder instead would bounce the row for ever once the key came back to that holder under a new binding. Re-resolving without the compare-and-set lets a stale `notHeld`, from a restored app shard, redirect a command that another holder already applied (seed `redirectNoCas`).

Ordering is per (source shard, target Auth shard) (§10.1, kept). Two commands from one mutation that go to two Auth shards apply independently. A keyed command and an id-addressed command about the same row, from the same source, are ordered only once both are on the holder's pair.

### 4.4 Applying on the Auth shard

`applyCommands(source, batch)` runs the commands one at a time, in order. For each command:
1. **Prepare, outside any transaction.** It looks up `(source, id)` in `_ember_auth_cmd_seen`; if present, it answers the stored result and moves on. Otherwise it runs the command's awaits: the authority read for user rows (§7.2), and the remote work c3b's re-run wrapper does outside the transaction (reservations, `refAdd`, point reads on other shards).
2. **Commit, one transaction.** It looks up `seen` again, since another call carrying the same rows may have committed meanwhile. It checks authority and fields against the stored row (§7), applies the effect through the adapter (Better Auth's `databaseHooks`, the replica journal, the directory bindings, the outbox rows), and writes `seen(source, id, result, at)`.
   - **The deadline.** The transaction holds the Durable Object's input gate while the app's hooks run, and the platform resets an object that holds it for 30 s. So a command's hooks have 8 s in all, below the sender's 10 s timeout, and their own fetches are bounded as in every other entry point (`ember.fetchTimeoutMs`). Past the deadline the transaction rolls back, and the command answers `retry` and counts a failure of its hook (step 3). The hook left running can write nothing more through the transaction's adapter. An `after` hook runs once the command is committed: past the deadline the answer no longer waits for it, and it goes on.
3. **A transient failure** (a reservation not settled, a remote shard down, `AUTH_BUSY`, a `create then reference` wait) answers `retry` and ends the batch.
   - **A failure of the app's own hook or plugin** (a `before` hook that threw, or that was still running at the deadline) is transient at first: a remote it calls may be down. (An API error below 500 is the app's answer instead: permanent at once, with its code.) Once the command has failed that way **at least 10 times and for at least 10 minutes**, it becomes the permanent `HookFailed`, and the pair moves on. Otherwise a hook that always throws or hangs would hold its pair until the 24-day cutoff, and a hanging one the Auth DO's input gate too, for up to 8 s a try. With the sender's backoff that is the 11th try, about 14 minutes after the first.
   - **What counts:** any error a `before` hook threw, the timeout of its own fetch included, and the deadline above. An `after` hook never does: the command's effect is already committed. At N > 1, more than 8 needs count too (below).
   - **At most 8 answers of other shards.** At N > 1 a command's transaction runs again after each new answer it needs from another Auth shard: a row read there, a key reserved, a user registered. It may need 8 in all (`MAX_NEEDS`, auth-sharding.md §4.2). A command needs at most four itself (a user's directory keys), so more come from a hook, such as one that reads a user of another shard for each row of a `deleteMany`. Trying again needs as many, so this counts as the hook's failure, whether or not the hook swallowed it, and ends as `HookFailed`. For a request it stays `AUTH_BUSY`.
   - **The re-runs share the deadline.** The 8 s are the command's, not each run's, so at N > 1 a hook that takes 3 s and runs three times passes the deadline, and at N = 1 it does not. The contract tells hook authors so.
   - **What never counts,** so never ends a command: the app shard's call to Auth failing or timing out, a reset of the object, a storage error or an `AUTH_BUSY` other than the 8 answers above, even when a hook passes one of the last two on.
   - **Where the count lives:** on the Auth side, in `_ember_auth_cmd_hook_fails` (§4.1), written in a transaction of its own after the command's rolled back. That transaction checks `seen` first, as step 4 does, so `HookFailed` can never contradict an effect another call committed. Model C's `hook` jobs check it, with the seeds `hookNoRecheck` and `transientCounts` (§14.1).
   - **Restores:** a restored app shard sends the command again under its id, and the count goes on from where it was (or `seen` already holds `HookFailed`). A command its restored timeline no longer has leaves a row that is pruned with `seen` after 31 days. An Auth DO restored on its own takes the count back with `seen` (§5.5), which only delays `HookFailed`.
4. **A permanent failure** (conflict, not found, refused, validation, not routable) is written as the result in `seen`, in a transaction of its own that first checks `seen` again, and the batch goes on. If another call carrying the same row committed the command's effect meanwhile (a re-send after a timeout), that stored result is answered instead. If `seen` has nothing and the command is past the age cutoff (§5.2), the answer is `CommandExpired`, not the failure: the command's own result may have expired. Without this, a command could report its own effect as a conflict, a refusal or `NotFound`. Seed `failNoRecheck`, in models C and U (§14).

**A user's delete reaches the referencing shards before the answer, when it can** (#404's rule for requests, D-100). After the commit, H sends `userDeleted` to the shards that hold rows naming the users the command deleted, within what is left of the command's 8 s and at most 2 s for all the commands of one call, so a call stays within the sender's 10 s.
- The result does not depend on it: the delete is committed, and the answer is `ok` either way.
- What remains when a send fails or the time is up: the message stays in H's queue and its alarm sends it with the usual backoff. Until it arrives, that shard still serves the member rows and the user copy it holds, and still accepts a new row naming the user. The delivery then deletes them all.
- Only the deletes are flushed. The membership mirror's messages of a command are sent by the alarm, right after it.

**No deferred cross-shard writes.** Inside a transaction, c3b defers a write to another shard until after the local commit, and nothing makes the deferred write durable (§4.2 there). A command never relies on one. A command whose effect, or whose hook, needs a remote write inside its transaction fails with `CommandNotRoutable`, a permanent result, even if the hook swallows the refusal. The router's write-first need (D-77: an `account` linked across shards) cannot come from a command: account creates are refused (§7.3).

### 4.5 Why not reuse an existing channel

- **c2's Auth ⇄ Auth queues.** Their receiver mark is `_ember_auth_queue_in(source INTEGER)`: a per-source sequence number, keyed by an Auth shard index. App shards are named, not numbered. A sequence mark is also the wrong dedup here: §5.3 shows why.
- **The replication primitive** (`replication.ts`). It targets Shards, not the Auth DO, and it parks.
- **The Auth outbox** (`auth-outbox.ts`). It is Auth-side (Auth → app), and at N = 1 it parks after 10 attempts.
- **What is reused:** c2's discipline (never park, capped backoff, `stuck*` report), the adapter's router and re-run wrapper, the directory, c5c's drain and inbox for triggers.

## 5. Exactly once

### 5.1 The rule

A command's effect is applied at most once, across every Auth shard and every crash, as long as no Auth shard is restored on its own (§5.5), because:
- every send of a command carries the id drawn at insert;
- the target applies it only in a transaction that also writes `seen(source, id)`, after checking `seen` inside that transaction;
- a redirect keeps the id. The redirecting shard (D) applies nothing, and a holder applies only under the binding D named, so the id's one effect can only be on one holder (§4.3);
- no target applies a command old enough for any of its `seen` entries to have expired (§5.2).

It is applied at least once, because the app shard deletes the row only in the transaction that records its result, and re-sends it until then.

### 5.2 Retention

`seen` rows (and the hook failures' counts, §4.4) are kept 31 days after their last write. That is the platform's 30-day point-in-time recovery window plus a day, so a restored app shard's re-sends of rows it already had answered are still deduped.

**Retention alone is not enough.** A command's `seen` entries live on several shards (D's cached redirect, the holder's result), each written once. Day 0: H1 applies a keyed command, and the app shard records the result. The key then moves to H2. Day 29: the app shard is restored to just before its first send. Its re-send is delayed to day 32, after D's entry expired: D redirects to H2, which applies the command a second time. That takes three days of delay, not a target down for 31 days.

**So every target refuses an old command.** Each try carries the command's issuance time (`created_at`, §4.1). A target, D or holder, that has no `seen` entry for the command and finds it older than **24 days** (the retention minus a 7-day margin) answers the terminal `CommandExpired`, cached, and never applies it.
- Every `seen` entry of a command is written after its issuance, so it lives at least until day 31 of the command's life. From day 24 every target refuses it, so no target ever finds a command's entry expired and treats it as new.
- The 7-day margin covers the clocks of the app shard that stamped the command and of the target that checks it, and calls in flight across the cutoff. A larger margin fails more slow commands; a smaller one leaves less room.
- `CommandExpired` claims only that this delivery applied nothing: an earlier delivery may have applied the command, and its stored result is gone. **After `CommandExpired` the outcome is unknown**, and the command system has no signal left that settles it:
  - the command's row is deleted in the transaction that records the `CommandExpired` result, like every answered row (§4.3);
  - an earlier delivery's `onComplete`, if one ran, was erased by the same app-shard restore that made the re-send possible, or never ran because its answer was lost.
  - The app re-checks its own view of the effect: the Auth state the command would have changed (the user, organization or member, through its org shard's Auth replica where it has one, or `ctx.authAdmin`'s reads from an action), and its own domain state that depends on it. `onComplete` gets the code so the app can do that, not a verdict.
- A command never delivered within 24 days (its target down that long, or its pair stuck behind a head) fails with `CommandExpired` and is never applied. §17 lists it.
- Model C's job `expiry` has a clock, the retention sweep and the cutoff; its seed `noAgeCheck` is the scenario above (§14.1).

### 5.3 Why by id, not by sequence

A per-source sequence mark, as c2's queues use, is #396's hazard in reverse.
- A point-in-time restore of the app shard rewinds its AUTOINCREMENT.
- The restored shard's new commands reuse sequence numbers the Auth shard has already seen, and a mark drops them silently.
- The model's seed `seqDedup` shows the loss (§14).

Ids are random, so a restored timeline's new commands are new ids, and its re-sent ones are deduped by id. Commands need no lineage epoch.

### 5.4 Crash boundaries

| Crash | What survives | What happens |
|---|---|---|
| App shard, before commit | nothing | No command, no app write |
| App shard, after commit, before the send | the row | The alarm sends it on restart |
| App shard, during a send or before recording the answer | the row; maybe the effect and `seen` on the target | Re-sent; the target answers `seen`'s result; recorded once |
| App shard, after recording | no row; the `onComplete` job | The scheduler runs it once (its own exactly-once) |
| Auth shard, mid-batch, before a command's commit | the commands before it, with their `seen` | The call fails, and is re-sent: the applied ones are deduped, the rest run |
| Auth shard, inside a command's commit | all or nothing of that command (one transaction) | As above |
| Auth shard, after the commit, before answering | effect and `seen` | The re-send gets the stored result |
| An answer lost in transit | — | As a timeout: re-sent, deduped |
| Two calls with the same rows in flight (a timeout) | — | The second commit finds `seen` (checked inside the transaction) |
| A redirect's answer lost | the row on the old pair | Sent to D again, which answers its cached redirect; the holder dedups |
| The key moves between D's redirect and the delivery | the row, with the redirect's `bid` | The holder answers `notHeld`; D re-resolves by compare-and-set (§4.3) |

### 5.5 Restores

- **App shard restored** (platform PITR, or Ember's own restore). The restored timeline keeps the rows it had at the bookmark, with their ids.
  - Rows the Auth side already applied are deduped and answered with their stored results. The restored timeline then runs their `onComplete`, once: its earlier run was erased with the app's data.
  - Commands the erased timeline wrote after the bookmark keep their effects on the Auth side, as any external effect of erased work does. A call from the erased timeline still in flight may still land. That is the residual (§14: C-order exempts erased commands).
  - New commands of the restored timeline are new ids.
- **Auth shard restored.** No Auth restore path exists outside `enable --abort` (auth-sharding.md H5, #332), and this design depends on none.
  - If one happens anyway, the shard's `seen` rewinds with its effects. Commands re-sent afterwards re-apply in the restored timeline, which is correct, since their effects were erased too.
  - Applied commands the app shard had already recorded are lost, like any Auth write in the erased window.
  - **"At most one effect" (§5.1) holds only without independent Auth-shard restores.** A keyed command's state spans D and its holders. Restoring D alone forgets its cached redirect (and a cached `KeyUnstable` or `CommandExpired`), so a re-send can be redirected to a newer holder after an older one applied it. Restoring a holder alone brings back a binding it had released, so a delayed call redirected under that binding applies, though another holder may have applied the command since. #396's epoch fences Auth → app deliveries only, not incoming commands or D's cache. Supporting independent Auth restores needs a coordinated recovery across D and the holders, or a command fence (an epoch carried by redirects and checked by holders): a follow-up for #332, which owns Auth restores. Model C has no Auth restore (§14.6).
- **#332.** Existing environments cannot move to N > 1. The protocol runs unchanged at N = 1, with every target 0 and no directory, so nothing here waits for #332.

## 6. Results

### 6.1 `onComplete`

The payload is `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`:
- `result`: the row after the command, its public fields only (as `plainUser` filters: no `password`, `twoFactorSecret`, `backupCodes`, no `returned: false` field, no `hiddenUserFields`), or `{ count }` for `deleteMany`;
- `error.code`: Better Auth's code where it has one (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, `USER_NOT_FOUND`, …), else Ember's: `NotFound` (a row that does not exist, or one outside the source's authority: §7.2), `CommandRefused` (what the source may not do, whatever exists: §7), `CommandNotRoutable` (no single owner, §4.2; a new owner on another shard, §4.2; a write to another shard, §4.4), `ValidationError`, `CommandUnsupported` (§7.3, #408), `KeyUnstable` (a keyed command whose key moved more than N = 8 times while it was in flight, §4.3; nothing applied), `HookFailed` (the app's own database hook or plugin threw, or ran past the command's 8 s, on at least 10 tries over at least 10 minutes, §4.4; nothing applied, and the message names the hook and its last error), `CommandExpired` (older than 24 days and not in `seen`, §5.2; nothing applied by this delivery).

`onComplete` runs as an internal mutation in the source shard, scheduled in the transaction that records the result, so it runs at most once per result recorded. A command without `onComplete` is fire-and-forget: its failures are logged (`AuthCommandFailed`, with its code) and counted on the status page.

### 6.2 Uniqueness conflicts

The directory decides them (auth-sharding.md §5.2).
- A create, or a key change, by command runs the reservation like any request. Its result is `conflict` only when D's entry for the key is **active**, held by another owner.
- A pending entry is not a result: the command answers `retry`. Otherwise a command whose own earlier try crashed after its grant would see its own pending entry, for up to 30 s, and report `USER_ALREADY_EXISTS` for the row it is creating. The model's seed `pendingIsConflict` shows this (§14).
- **This changes c2's conflict answer**, which today carries no state; a request that gets it twice answers the conflict error (§5.2 step 5 there). The answer gains the state: a command's reserve asks for it (`state: true`), and D then answers `"active"` or `"pending"` in place of `"conflict"`. Requests keep today's behavior. A bare `"conflict"`, from an Auth shard not yet on this version, is a `retry`. Decision 5.
- **An active entry whose holder just gave the key up.** The holder's release takes a moment to reach D, so a refused key may be free. A reserve sent to D is sent again after 200 ms and 800 ms, while D asks the holder (auth-sharding.md §5.2 step 5). When the command's own shard is D there is no reserve to send: the command itself runs again after the same waits, in the same call, and D asks the holder at the end of each try. So an email used again right after its user was deleted works on every shard, and a key really held is the permanent conflict after about a second.
- **A command's own active entry.** A re-sent call can prepare while the first call commits. Its reservation then finds the entry active, and the holder is the command's own row. The answer does not need to name the owner. The effect, its binding and its `seen` row commit in one transaction on the command's home, and an entry turns active only after that binding exists, through the confirm the commit queues or through D's check, which reads the binding. So when the active entry is the command's own, the failure's transaction (§4.4 step 4) always finds the command's `seen` row and answers `ok`. Model U's `resend` job runs two tries of one command at once. Its seed `failNoRecheck` reports the false conflict.

### 6.3 `opts.key`

A key replaces the random id with `sha256(source ‖ key)`, so an app that issues "the same" command twice (two mutations, a mutation re-run after the app's own restore) gets one effect and the first result. A key names one command. Reused for a different one, it is refused with `CommandKeyReused` if both go to the same Auth shard (always at N = 1), and the first command's result stays. (Before slice 4 it got that result: a write that was not applied, answered as done.) At N > 1 a different command may go to another shard, which has no `seen` entry for it, and it runs there: the same command always goes to the same shard, so the promise above does not depend on this.
- **A create's `rowId`** also comes from that hash (its tag's bucket too), so both issues name the same row, and a later command in the second mutation that names `rowId` reaches the row the first one created.
- **A duplicate still pending.** If the table already holds a row with that id, the insert is a no-op that returns the same `{ id, rowId }`. Once the first row has been answered and deleted, the second insert is a new row with the same id, and the Auth side answers it from `seen`.
- **What makes a command different.** The model, the operation, `where` and `data`, without the row id a create drew. A date counts only as set or null, since a re-issue draws it again (`createdAt: Date.now()`). `seen` keeps two digests with the result (`print` in its JSON): of the whole content, which a command sent again always has, even if a deploy changed a field's type in between, and of the content without its dates, which an app's re-issue has. Either one equal is the same command. A row of an older version has none and is answered as before. The app shard makes the same check against a row still pending and throws in the mutation; it does not know the fields' types, so there a date is what looks like one (ms since 1973 or later, an ISO string). The refusal is not stored. The models of §15 give each id one content, so this check is outside them: it only ever turns a stored answer into a refusal, and never for a command sent again.
- **The window is 31 days.** The key deduplicates only while the Auth side keeps the first command's result in `seen` (§5.2: 31 days after it was written). A re-issue after that is a new command and runs again: an update applies twice, and a create fails with a conflict if its row is still there. An app that needs "once ever" keeps a row of its own.
- **The shard's name.** The hash is bound to the source, so a shard that does not know its name yet refuses a keyed command.

Decision 3.

## 7. Tenant isolation

### 7.1 Authority classes

The Auth shard derives the source's class from its name and the config:

| Class | Source | May write |
|---|---|---|
| system | `global:main`, or a shard of a kind listed in `ember.commands.system` | any row of the nine models below, never a credential row (§7.3); a session's new active org or team still passes `set-active`'s checks (§7.2) |
| org | `<kind>:X` with `kind` = `ember.replicate.organization.shard` (default `org`) | X's org-tier rows (§7.2), through §7.3's field filter; sessions whose stored `activeOrganizationId` is X, or was when their user's membership in X ended (§7.2): delete, or clear that field (with `activeTeamId`), never set it; with `ember.commands.orgMemberUsers`, the user rows of X's members (§7.2) |
| user | `<kind>:U` with `kind` = `ember.commands.userShard` | U's user row (§7.3's fields), U's sessions (delete; `activeOrganizationId`/`activeTeamId` update through `set-active`'s checks) |
| none | any other shard | nothing: every command answers `CommandRefused` |

**The models, for every class.** Auth accepts commands on nine models only, the names of `ctx.authCommands` (`AuthCommandModelName`): `user`, `session`, `organization`, `member`, `invitation`, `team`, `teamMember`, `organizationRole` and `subscription`. It is an allowlist the Auth DO enforces, whatever the source: any other model answers `CommandRefused`. A list of refused models would let through each credential table it did not name (`passkey`, `apikey`, an approved `deviceCode`) and those of plugins not written yet. Decision 18.

**As built (slice 3).** A kind has one class: a config that lists the organizations' kind or `userShard` in `system`, or names one kind for both, is an error, as is an option `ember.commands` does not have. Of the kind `global`, only `global:main` is a system source, unless the app lists `global` in `system`. The source's name is what the runtime states, and an app shard learns its name from its callers, so the sender first checks that the name it holds is its own Durable Object's (`isShardId`); when it is not, it sends nothing and the pair shows as stuck. An app whose commands all come from `global:main` sees no change, except that a session's active org or team may now be set, through `set-active`'s checks.

**`ember.commands.orgMemberUsers`** (off by default) gives org authority over the user rows of X's members. Its consequence, which the option's documentation states: org authority may create member rows of X (§8 pattern 10), so with the option on, an org shard can make any user a member of X and then write that user's row. An app turns it on only if it trusts every org shard's code with every user's profile fields. The alternative keeps org authority over member users and refuses member creates from org authority instead: members then come only from invitations the user accepts, or from a system source. That breaks pattern 10 from org shards. Decision 17.

Trust boundary: app code runs in the same Worker as the runtime and holds `env`, so it could reach the Auth DO directly. The check therefore guards against app logic acting on an untrusted id, such as a mutation on `org:X` that passes along a member id from its arguments. It does not guard against malicious app code. That threat is not in Ember's model, and the issue does not ask for it.

### 7.2 What the Auth side checks, and against what

Each check runs on the target, against **authoritative** rows (A11), never against the command's own claims:
- **Org-tier rows** (organization, member, invitation, team, teamMember, organizationRole, org-referenced subscription), from org authority over X:
  - checked in the command's transaction, against the **stored** row: its `organizationId` (`referenceId` for a subscription; its own `id` for the organization) must be X;
  - a `teamMember` row has no `organizationId`. Its org is its team's: the check resolves `team.organizationId` on O, by the row's `teamId` (a create's `teamId`), which also routes it (§4.2 rule 1);
  - an update must not change that field to another value (no reparenting);
  - a create's `data` must carry X;
  - a row in another org answers `NotFound`, exactly as a row that does not exist (decision 8), so a command learns nothing about other tenants' rows;
  - these rows all live on X's home O, so the check is local to O.
  - an update never changes the `userId` of a `member` (from org authority) or the `teamId` or `userId` of a `teamMember` (from any source): delete the row and create the new one.
- **A user row** from org authority over X, only with `ember.commands.orgMemberUsers` (§7.1); without it the command answers `CommandRefused`. The user must be a member of X, read from **O's own member rows**, never from the membership mirror on H (auth-sharding.md §6.4), which can lag a removal by the outbox delay.
  - When H = O, the read is in the command's transaction.
  - Otherwise it is a remote point read by X's tag. H makes it outside any transaction, in the prepare step, after the command committed at its source.
  - Residual: a removal at O that commits between that read and H's write lets one in-flight command through, the one already admitted. Closing it would need a lock across two shards. §17 lists it.
  - If O is down, the command answers `retry`. It is never authorized from a stale copy.
- **Sessions**, checked on H against the stored session row: its `userId`, for user authority, or its `activeOrganizationId`, for org authority. Org authority may only clear `activeOrganizationId` (and `activeTeamId` with it).
  - **After the end of a membership** a trigger clears the field on H (`active-org.ts`), and writes the session and its organization to `_ember_active_org_ended`, in the same statement. Org authority over X also covers a session whose active organization is null and that has such a row of X, so an organization still signs out whom it has just removed. The row goes with the session, and with any later write of the session's active organization: another organization, none, or X's own clear. The rule is `orgSessions` in `command-authority.ts`; it answers one clause joined by AND, the ids of X's sessions among those the command names, since an OR would join the command's own. A clause of the command `activeOrganizationId = X` says no more than the authority itself, and is left out.
- **`set-active`'s checks**, for every source, system included. A session's `activeOrganizationId` becomes the JWT's `org` claim (`packages/auth/src/options.ts:360-366`), which app functions read as tenant access, so a command may set it only where Better Auth's `/organization/set-active` would:
  - a non-null new `activeOrganizationId` needs the member row of (the session's `userId`, the new org), read at O, the new org's home, by the org's tag, exactly as `set-active` reads it (auth-sharding.md §6.4: "The mirror is not authoritative for access"). The read is made like the user-row check above: outside the transaction, in the prepare step, after the command committed at its source, with the same residual;
  - a non-null new `activeTeamId` needs a team of that org (its `organizationId`, read at O) and a `teamMember` row of the user in that team, read with it, as `/organization/set-active-team` checks;
  - otherwise the command answers `CommandRefused`.
- **System**: no row check, except `set-active`'s.

**`NotFound` or `CommandRefused`** (decision 8). A command that names a row outside its source's authority answers `NotFound`, whether or not the row exists: another org's org-tier row (a team member row by its team's org), a session of another user or, for org authority, of another active org, and a user row whose user is not in X. `CommandRefused` is kept for what the source may not do whatever exists, so it reveals nothing either: a field outside §7.3's filter, a reparent or a create into another org, a session's active org set by org authority, a user row without `orgMemberUsers`, a failed `set-active` check, a model outside the class, and every command from a source of class none.

At N = 1, the same checks run on the one shard, the member read inside the transaction.

**As built (slice 3)**, in `packages/auth/src/command-authority.ts`. What the text above leaves open:
- **The remote reads use c3b's re-run**, not a separate prepare step: the transaction rolls back at the first read of another shard's row, the row is read outside it, and the transaction runs again with the answer. The guarantee and the residual are the same.
- **The authority is part of the search.** The source's clause (`organizationId = X`, `userId = U`, …) joins the command's `where`. A check of the first row found would not do at N = 1, where a `where` may match rows of several tenants: another tenant's row, found first, would hide the source's own, and `NotFound` instead of a result would tell that it exists and what it holds. No column of a `teamMember` or a `user` row names the organization, so org authority names those rows by `id`, a team member also by `teamId` and a user by `email`; anything else is `CommandNotRoutable`, at N = 1 too.
- **`deleteMany`** deletes and counts the source's rows only. For another tenant's owner the count is 0, as for one with no rows.
- **A `where` names only fields the source can see**: a field no result carries (a session's `token`), or one org authority does not see (next point), answers `CommandRefused`. Otherwise a `starts_with` per command would read it out. The names are the schema's keys: a renamed column (`fieldName`), which Better Auth's own `getDefaultFieldName` would take for its key, `_id` and an unknown name are a `ValidationError` before anything is read, for `ctx.authAdmin`'s `where`, `sortBy` and `select` too (`auth-aliases.test.ts`).
- **What org authority sees of its members' own rows.** A result carries, of a `user` row, what Better Auth shows an organization of its members and little more (`id`, `name`, `email`, `image`, `emailVerified`, `createdAt`, `updatedAt`); of a `session` row, `id`, `userId`, `activeOrganizationId`, `activeTeamId`, `createdAt`, `updatedAt`, `expiresAt`, so neither the address nor the device; and the fields the command set, unless hidden.
- **A team belongs to the active organization.** A command that changes `activeOrganizationId` without naming a team clears `activeTeamId`; so does clearing the organization, except from a system source, which clears what it names, as slices 1 and 2 did.
- **Integer ids** (`generateId: "serial"`): Better Auth converts an id's value with `Number` on its way to SQLite, so `org:05`, `org:5.0`, `org: 5` and `org:0x5` would all name organization 5. A source whose key is not the canonical text of a safe integer has no class. And `subscription.referenceId`, the one column of the organization tier that holds a user's id or an organization's, does not say whose 5 is: with integer ids an organization's shard neither reads nor writes `subscription` rows (a user's shard never does); random ids never meet. For the same reason `set-active`'s checks accept, in every id mode, only a value identical to the id of the row they read: it is stored as given and goes into the JWT's `org` claim. With text ids nothing on that path folds case, trims or collates (the columns are `TEXT` with SQLite's binary comparison, and `Number` applies to integer ids only); the one folding is a user's email in lower case, in `where` and `data`, which only finds a row that is then checked. A lone surrogate in a shard's name does become U+FFFD in SQLite, which could only name an id that holds that character: no generator makes one.
- **What Better Auth looks up before it writes a `member` or an `invitation`** (`command-members.ts`, #585): that the user is no member yet, that the address has no open invitation. No unique index holds either, so a command looks them up in its own transaction, after the hooks and before the write, and answers `Conflict`. Addresses are compared without case. Rows doubled before that keep every other update. An `update`, a `delete` or a `findOne` that matches several invitations takes the open one (`oneRow`): the first match may be a closed one, or an expired one, whose status is still `pending`, and the open one would stay to be accepted. Its invite endpoint also refuses the address of a member; a command does not (#596): the member's user may live on another Auth shard, which the command would have to read. Every other writer of a `member` row is held to the same rule by the table's own triggers (`one-member.ts`, #611): they let a write through that changes neither field, so rows doubled before them keep their other updates. A unique index could not be built over such rows.
- **What Better Auth keeps beside a `teamMember` row** (`command-teams.ts`). It looks a membership up first by `membershipKey`, a unique hash of (team, user), and checks `maximumMembersPerTeam` against `team.memberCount`, which it only ever raises to the rows there are. A raw write would leave both wrong: a moved row keeps the old pair's key (hence no move; nor does a team move to another organization, #605: the journal sends the team's own row to the new organization's shard, and its members' rows, which did not change, would stay in the old one), a row without its key could be doubled, and a delete that left the count alone would keep a full team full for ever. So a command creates the row with its key, answers `Conflict` for a pair that has one, and sets the count to the rows in the same transaction. The limit itself is not checked: a command is a raw write.
- **Deleting a `member` row deletes that row only**: a command deletes the row it names, with no hidden cascade. Better Auth's `remove-member` also deletes the user's team memberships in the organization, and an app that removes a member by command has to, for security. A `teamMember` row left behind has two effects (checked in Better Auth 1.7.28, whose `list-team-members` and `list-user-teams` do require membership of the organization):
  - `/organization/set-active-team` checks only the session's active organization and the `teamMember` row, not `member`. So a removed user whose session still has the organization active can still make that team active;
  - the row stays in the org shard's `auth:teamMember` replica, and if the user is added to the organization again, their old teams come back.

  The two commands go together, the teams first (`commands-tenant.test.ts` holds it, from an org shard at N = 1 and 4):
  ```ts
  // On the organization's shard, with its teams replicated (or from ids of your own).
  for (const team of ctx.db.query("auth:team").collect()) {
    ctx.authCommands.teamMember.deleteMany([{ field: "teamId", value: team.id }, { field: "userId", value: userId }]);
  }
  ctx.authCommands.member.delete([{ field: "id", value: memberId }]);
  ```
- **An older Auth DO.** Commands from every source but `global:main` go by an RPC of their own, `applyTenantCommands`, which a version without these checks does not have: the call fails, the rows wait (and show as stuck after 10 minutes) and apply once it is updated. That version would have refused them for good, and kept the refusal for 31 days under their `opts.key`. `global:main`'s keep `applyCommands`; the one command of its own that an older Auth DO refuses for good is setting a session's active organization or team.
- **The app's database hooks** run with the app's authority, not the source's, and are not told the source. The checks come before them, so no hook runs for a row the source may not write. A `before` hook may still change any field of the row, but not whose it is: when the written row's organization, team, user or active organization is not what was checked, the command rolls back and answers `CommandRefused` (at N > 1, where a new user is another shard's to register, `CommandNotRoutable`). A system source's row is held to this only when the command sets a session's active org or team, or updates a `teamMember`. What a hook throws reaches the source's `onComplete`, so a hook must not put another tenant's data in an error message.

### 7.3 Models and fields (for non-system sources)

| Model | org authority | user authority |
|---|---|---|
| user | update, only with `orgMemberUsers` (§7.1) | update |
| session | delete; clear `activeOrganizationId` and `activeTeamId` | delete; update of `activeOrganizationId`, `activeTeamId` (§7.2's `set-active` checks) |
| organization | update (not `slug`), delete | — |
| member, invitation, team, teamMember, organizationRole | create, update, delete | — |
| subscription (org-referenced) | update | — |
| account, verification, twoFactor, passkey, apikey, jwks, walletAddress, ssoProvider | — | — |

- **The field filter, for every model.** A non-system source writes only fields Better Auth's schema, plugins included, marks `input !== false`, on every model in the table, not only `user`. Plugin fields that are `input: false` are refused, such as `organization.stripeCustomerId` and `user.stripeCustomerId` (`@better-auth/stripe` 1.7.28, `packages/auth/node_modules/@better-auth/stripe/dist/index.mjs:1760-1768`). `organization.stripeCustomerId` is not a directory key, so without the filter `org:X` could point X at another org's Stripe customer.
- **Stripe ids are system-only**, whatever their `input` flag: `stripeCustomerId` on user and organization, and the subscription's `stripeCustomerId`, `stripeSubscriptionId` and `stripeScheduleId`. A Stripe id names a payment account.
- Never writable from a non-system source: the user's `email`, `emailVerified`, `phoneNumber`, `phoneNumberVerified`, `username`, `role`, `banned`, `banReason` and `banExpires`. The phone number and the username were added in slice 3: each signs a user in, as the email does, is a directory key at N > 1, and its plugin leaves it `input: true` (`immutableUsername` is checked on `/update-user` only). `displayUsername` stays writable: the plugin never derives the username from it. A `user.create` and an `organization.create` need system authority.
- **What a system source may not write.** A system source may also create users and organizations. It may never create, update or delete a row outside §7.1's nine models (`account`, `verification`, `twoFactor`, `jwks`, `passkey`, `apikey`, `deviceCode` and any other plugin table), and it may never create sessions. Such rows carry credentials (password hashes, provider tokens, secrets, keys) or the link between a user and a provider identity, and Better Auth's endpoints write them. An `account` written by command would also link an identity to a user outside the link registry #408 plans. Decision 18.
- Decision 7.

**#408.** `ssoProvider` and `account` are outside §7.1's nine models, so every command on them answers `CommandRefused`, whatever the source class. That covers `ssoProvider` delete and any update of its identity (`issuer`, `domain`, `providerId`), just as `/sso/delete-provider` and `/sso/update-provider` are refused today (c5b5). `account` `deleteMany where providerId = …`, which has no single owner, is refused the same way. A command opens no path around #408.

## 8. The 17 write patterns

The issue's count, from a large multi-tenant B2B app: `updateOne` ×8, `create` ×5, `deleteOne` ×1, `deleteMany` ×2 (sessions among them), and one custom component mutation. The examples below are generic Better Auth patterns of each kind, with synthetic names. Each gets its target and its authority.

| # | Pattern | Target at N > 1 | Authority (source) | Codemod |
|---|---|---|---|---|
| 1 | `updateOne user where id` (profile fields) | the id's home H | user (`user:U`), or system; org only with `orgMemberUsers` (member, §7.1) | rewritten |
| 2 | `updateOne organization where id` (name, logo, metadata) | O | org `org:X` (X = id; not `slug`, not `stripeCustomerId`), or system | rewritten |
| 3 | `updateOne member where id` (role) | the id's tag: O | org | rewritten |
| 4 | `updateOne session where id` (`activeOrganizationId`) | H | user, through `set-active`'s checks (§7.2); org only to clear it (stored `activeOrganizationId` = X); system, through the same checks | rewritten |
| 5 | `updateOne subscription where stripeSubscriptionId` | `D(key)`, then a redirect to the holder (O) | system (`global:main`, e.g. a billing job); org only for fields the filter accepts (§7.3: no Stripe id) | rewritten |
| 6 | `updateOne invitation where id` (status) | O | org | rewritten |
| 7 | `updateOne organization where slug` | `D(slug)`, then a redirect to O | org (stored id = X), or system | rewritten |
| 8 | `updateOne user where email` | `D(email)`, then a redirect to H | system | rewritten |
| 9 | `create organization` | random home, slug reserved from there | system | rewritten |
| 10 | `create member` (`organizationId`, `userId`) | O | org, or system; the user must exist (§4.2's wait). With `orgMemberUsers` on, this is how an org shard reaches any user's row (§7.1) | rewritten |
| 11 | `create invitation` | O | org | rewritten |
| 12 | `create user` | random home, email reserved from there | system | rewritten |
| 13 | `create team` or `subscription` (org-referenced) | O | org for a team; a subscription, system only (§7.3) | rewritten |
| 14 | `deleteOne member where id` | O | org | rewritten |
| 15 | `deleteMany session where userId` | H, by the placement field | user; or org, which deletes only sessions whose active org is X, or was when the membership ended (§7.1); or system | reported: one page of Convex's may leave rows (§13) |
| 16 | `deleteMany invitation where organizationId` | O | org | reported: one page of Convex's may leave rows (§13) |
| 17 | a custom component mutation (an app function inside the Better Auth component, e.g. a multi-row write) | — | — | reported: its body runs inside Convex's component and has no Auth-side counterpart; the app ports it as commands or as an Auth hook. Decision 15 |

A `where` that matches none of the routable forms throws `CommandNotRoutable` at N > 1 (§4.2), and the codemod reports it (§13).

## 9. Session events (Auth → shards)

### 9.1 What the app declares

```ts
ember: { replicate: { events: { session: { to: (s) => `user:${s.userId}`, fn: internal.sessions.onEvent, kinds: ["create", "delete"] } } } }
```

`fn` receives:
- `{ kind: "create" | "update" | "delete", userId, session }`, with `session` holding the session's id, `userId`, `createdAt`, `expiresAt`, `ipAddress`, `userAgent`, `activeOrganizationId` and `activeTeamId`, and never the token;
- `{ kind: "sessionsResync", userId, sessions, reason }`;
- `{ kind: "userGone", userId }`.

**What an event never shows.** Those eight fields are all there is, for a single event and for each session of a resync or an audit's answer: no token, and no other column of the table, one a plugin or the app added included. `ipAddress` and `userAgent` are shown, on purpose: a list of a user's devices is a common use, and the subscriber is the app's own internal mutation. An app that must not keep them drops them there. The limit is applied twice, on H when the row is written and on T before it is stored, so a field one side forgets stops at the other. No event is ever logged, only a user's id; the subscriber's own error text is kept (500 characters), for the operator.

**No order between a user's profile and their sessions.** The profile row (`internal.users.sync`, the `auth:user` replica) and the session events travel in different queues. A `create` event may come before the user's row is there, and `userGone` before or after the user's delete. A subscriber must not assume the row exists.

**`to` reads immutable fields only.** It receives `{ id, userId, createdAt }`, not the whole session, so every event of one session goes to one target. A `to` that read `activeOrganizationId` would send a session's update to one shard and its delete to another, with nothing ordering them. Decision 19.

`kinds` defaults to create and delete. Updates are opt-in, because a session slides on most requests. A kind not in `kinds` is not journaled at all, so it takes no `sev` and leaves no gap: with updates off, a `set-active` is not an event. Decision 10.

### 9.2 Production on H

- **The journal.** A SQLite trigger on `session`, in the same transaction as the write, journals each create and delete, and each update when `kinds` includes `update`. Each journal row holds the row's image: the new row for a create or an update, the old row for a delete, without the token. A deleted session has no current state for the conversion to read, and an updated one may have changed again by then. This is how the replica journal works today, so a write through any path is seen: endpoints, commands, cascades.
- **Conversion.** The drain converts journal rows into outbox rows in journal order. Per row it computes the target `to(image)`, increments `sev` for (user, target) and writes `_ember_auth_session_sev(userId, target, sev, pseq)`, all in one transaction. A user deleted on H gets `userGone` to every target that has a row for it (auth-sharding.md §10.1).
- **Why at conversion.** §10.1 wrote the counter in the event's own transaction. Here that transaction writes only the journal row, and the counter follows at conversion.
  - The journal's order is the commit order, so `sev` is the same, and a restore of H rewinds the journal and the counters together.
  - The reason is that `to` is app code, which a SQLite trigger cannot run.
  - A Better Auth hook could run it, but it would have to cover every write path: endpoints, `deleteMany` cascades, commands. The trigger sees every row by construction.
- **As built (slice 5b; `packages/auth/src/session-journal.ts`, `packages/runtime/src/auth-session-out.ts`):**
  - **The image is made in SQL**, by one function for the triggers and for a resync's answer: eight fields by name, so a new column of the table is never in it. The user agent is cut at 512 characters and the address at 64, since a client chooses them. A date that does not parse is 0: a `null` there would make the event unreadable on T.
  - **An update is journaled only when one of the eight fields changed.** Better Auth's own touch of `updatedAt`, or a rotated token, is no event.
  - **The user's delete is a trigger too** (`gone`). It runs after the cascade that deletes their sessions, so it is their last journal row.
  - **The journal has no `AUTOINCREMENT`**, one row less per write. Nothing remembers a journal number past the transaction that takes it.
  - **`to` throwing, or naming no shard or one of a kind the schema does not declare, stops the conversion** for every user of that H, in order, with a durable backoff that a log line and `authStatus().sessionEvents` tell. Passing over the event would lose it for good, and the user's next event would hide that.
  - **The drain sends the subscriber's current name**, not the one the event was queued under, so a renamed function gets what waited.
  - **A resync is written behind the user's own journal rows**, converted first in its transaction. The other users' rows stay in the journal: users are not ordered with each other.
  - **A resync lists at most 500 sessions**, and a delivery carries at most 4 MB of events.
  - **The two promises 5a needs** (§9.3): an announcement goes only to a target with nothing waiting in the queue, whose rows bring the epoch themselves; and a `deleted` answer is dated the user's deletion, 0 when H no longer knows it.
  - **A deleted user's numbering stays 37 days**, a week past T's tombstone. The last row to a target is never pruned: the next row's `prev` is read from it, and T reads a `prev` below its mark as a numbering that went back. With `to` naming a shard per user, each deleted user's row is the last one to its target, so it stays for good: one row of about 100 bytes, dated again every 37 days. H cannot tell a target that will never be sent to again from one that will.
  - **A call never fails because its alarm could not be set**: what it wrote is committed, so that is logged, and the next call or start finds the row.
  - **Every method of the Auth class looks at the journal when it ends**, not a list of those that write: two lists in a row missed one (#584, and `lookupSession`, which deletes an expired session it finds). The exceptions are named with their reasons in the test that holds this.
  - **A pass of the queue is bounded** (`drainTargets`, profile sync's too): 300 targets that never failed since they last answered, 100 that did, 100 deliveries under way. It goes on without one that takes longer than a second, whose answer still counts for 10 s (#597, auth-sharding.md §5.2, "A target that does not answer"). A partial index has one entry per waiting target, its first row's due time; the rows behind it hold no due time of their own. The next pass follows at once, unless a full one mostly failed: then what is left of that kind waits 1 s. Measured with app shards that answer in 20 ms and failing ones in 5 ms, on a laptop (`lookupSession` on the same object meanwhile): 0, 20,000 and 50,000 failing targets, median 1, 2 and 1 ms, p95 3, 4 and 4 ms (before, as the review measured: 2, 44 and 405 ms). Healthy targets: about 700 a second with and without that backlog, and the same with no bound at all: each acknowledgement is a commit of its own, which is the limit.
  - **Turning the subscription off** drops the triggers and the tables at H's next boot, in one transaction, and marks the lineage as rebuilt. So does an Auth class that knows no subscription (`@freecorps/ember-auth` alone rolled back): triggers left without their table would fail every sign-in. A boot that finds them so creates the table again. On again, H starts from 1 under a newer epoch. **What happens to sessions in between is not sent**, nor what the queue still held: as after unsubscribing, the app is not told of a session created or ended then. An app shard asks for the sessions of the users it holds once H reaches it under the newer epoch (with the next event to that shard: the numbering that said where to announce it is gone), and never hears of a user it did not hold until their next event. Each of the two boots logs a warning.
  - **Measured on H** (`packages/auth/test/plugins/session-events.test.ts`): one row more per session write that is an event, none without a subscription (no trigger exists). Converting and delivering a session's create and delete together writes 21 rows, in the alarm.

### 9.3 Delivery and apply on T

- **Delivery.** c5c's `drainTargets` delivers per target, never parked, under #396's lineage: the epoch in every delivery, announcements, the self-check.
- **The inbox.** The app shard records each delivery in a transaction that runs no app code.
- **A queue of their own** (decision 36). Session events have their own queue on H, and their own RPC, mark, epoch and inbox on T (`_ember_auth_session_hw`, `_ember_auth_session_inbox`). This note first put them in profile sync's tables under a kind `session`. The rules are the same ones; only the tables are apart, because:
  - at N = 1 profile sync's queue is a global FIFO that parks, so session events need another table there anyway (§9.5);
  - an app shard on a runtime before this slice would read a session row in the shared inbox as a malformed profile row and acknowledge it, which loses the event. An RPC it does not have fails, and is retried;
  - nothing in one queue can hold or reset the other. So each notices a restore, of H or of T, by its own mark and epoch, and owes its own audit: neither is ever told by the other.
- **Apply.** `_ember_auth_sev(userId, source, last)` holds the last `sev` applied. It is keyed by the exact source (`auth`, or `auth:<k>`), not by the source family as auth-sharding.md §10.1 wrote: a user's events come from its one home (users do not move in v1), and §9.4's switch must find exactly the rows of the source that switched. The runtime applies entry `last + 1` in the subscriber's transaction together with the new `last`, then the next entry if it is there. An entry after a gap waits in the user's inbox. A failing subscriber is retried with backoff for that user only. After 10 failures it is reported as `stuckSessionEvents` and kept until it succeeds or an operator runs `ember auth events skip --kind session`.
- **Gaps and restores** follow auth-sharding.md §10.1, unchanged:
  - after 10 minutes, a gap sends `sevResync(userId)` to H, which answers `sessionsResync` behind everything it queued;
  - after a restore of T, `sevAudit(target, marks with their epochs)` is answered with one resync per user with a row above the mark, or with **every** user H sent to T when the mark's epoch is not H's current one;
  - a resync applies only above `last`; `_ember_auth_resyncs` records it.

- **As built on T (slice 5a; `packages/runtime/src/auth-session-inbox.ts`):**
  - A user's turn is one row, `_ember_auth_sev`: `last`, when it is next due, its failures, how long a gap has lasted, when a resync was asked for.
  - **A resync is asked for again** every 10 minutes while none has come. An Auth object that does not take the request backs off alone (at most 10 minutes), one call for up to 500 users.
  - **The event before the resync.** With `last + 1` and a resync both waiting, the event goes first; a resync it catches up with is dropped.
  - **`reason`** is `gap`, or `restore` for the audit and for a new epoch, which is a restore of H or a rebuild of its queue.
  - **A row T cannot read** (an unknown kind, no `sev`) has its user's sessions asked for in its place; one that names no user is logged and passed over. Nothing behind either waits. When the row it cannot read is the answer itself, the user waits the usual 10 minutes before the next request (asking at once would bring the same answer), and `status()` lists them under `unreadable`.
  - **A lost row is noticed as soon as anything follows it from the same H**: a row's `prev`, or the `tip` of a delivery without rows, above T's mark names a row T does not hold. T then audits that Auth object from its mark, as after a restore. On a shard of many users the next event of any of them does it. On a `user:<id>` shard only that user's next event, or a `tip`, can: see "When a `tip` is sent" below. H sends a `tip` for session events only when nothing waits in its queue for T. A loss at the very end of the queue is audited twice, as the first audit's own answer follows the lost row too.
  - **When a `tip` is sent** (decision 42): with a newer epoch of H, to every target, and at no other time. Nothing is sent to a shard because time passed.
    - *What can still be lost unseen.* A loss needs T to forget rows it had acknowledged. Two things do that on purpose, and both end in an audit T owes by itself: Ember's restore, and an operator's `ember shards accept` of half-saved data, which asks every H for every user (their profile rows too), as both inboxes and what they applied may be cut. What is left is a storage put back outside Ember, by the platform. Then T learns of it at the next row from that H, or its next epoch; for a user who never has another session event, on a shard of their own, that is never.
    - *Why not on a timer.* It would wake every idle user's shard and cost H a call for each, for ever: at a million users and one a day, 12 calls per second on H, against a loss nobody has seen. T asking as it wakes costs H a call per active user, on an object whose steady state has none (PLAN D16).
    - *What idle users cost*: nothing on either side while H keeps its epoch. A newer one (a restore of H, a rebuild of its queue, or the platform's own, which comes at nearly every start of H after 80 s or more without activity, so at the first call after a pause of more than 10 to 15 minutes, since an alarm keeps H awake while it is in use: contracts.md "What moves the generation", #1011) is told to every app shard H ever sent an event to, 50 per pass: with a shard per user, that wakes the shard of every user, idle or not, once, and each asks H for its user's sessions, which the app's subscriber then gets as a `sessionsResync`.
  - **A re-send over entries without their mark** (a half-written delivery, accepted by the operator) replaces them, in profile sync's inbox too.
  - **A deleted user** is told to the app once: after `userGone`, an answer that says `deleted` again only moves `last`. So does one for a user the app never got an event of, which is also what a user is once their tombstone is over. The tombstone counts 30 days from the event's own time, and is ignored once it is older, pruned or not, so a user imported again under the same id starts over. **So `at` on an answer that says `deleted` is the deletion's time**, not the answer's, and 0 when H no longer knows it: a later date would hide the first events of that new user, whose numbers start at 1 again.
  - **A skip** passes the one event the user is stuck on; the ones after it go on. A `userGone`, and a session's `delete`, are skipped only with `--force`: the app would keep the user's data, or go on showing a session that ended.
  - **An app that stops subscribing**: what waited here (IP addresses and user agents included) is deleted at the shard's next alarm, which a waiting entry always has. The marks then belong to no known epoch, so subscribing again, or a rollback, gives every user held a resync.
  - **Retention is the maintenance's**, and an idle shard has none: rows kept 30 days stay longer there, until the shard is written to again. The same holds for profile sync.
  - **A subscriber that kills the shard** (out of memory or CPU time) is contained as a killed job is (#556, partial-writes.md §11), and so is profile sync's `users.sync`, by the same code:
    - *The sign.* The platform says the alarm turn is a retry, some entry was due before this instance of the shard started, the entry was over 5 s late when the turn began, or its last failure was a kill. Without one, nothing is written. The second stands in for the first when a delivery sets the alarm anew right after a kill: the next turn is then no retry to the platform. An entry that waits for its next attempt while the shard is evicted gives that sign too, and costs a marker. Late is counted from the entry's arrival on T: a backlog of an Auth shard that was down is no sign, nor is what the turn itself waited for.
    - *After it*, each entry runs under a marker (one row, `auth_inflight`), made durable with `storage.sync()` before the subscriber runs. The outcome of the entry before it is durable with it.
    - *A limit.* Under markers an inbox starts no further entry after 5 s, as a turn of job suspects does; the next turn goes on, under markers too. Else many slow healthy entries could reach the CPU limit together, and the last one would be blamed.
    - *The turn that finds a marker* counts the kill as a failed attempt of that entry alone, which backs off. It runs no subscriber, and no job, so the shard's Auth commands, maintenance, file GC and outbox get that turn whole. A turn that finds a job's marker runs no subscriber either. So the platform never sees more than two failed turns in a row, far from the 7 at which it drops the alarm. Jobs that kill the shard have an exception of their own (partial-writes.md §11.2).
    - *It goes last.* Each inbox takes its entries by how long they have been due. Those whose last failure was a kill, of both inboxes, wait for the end of the turn and run there in one list, the longest due first, under the same markers and a limit of 5 s of their own. One that is due again before the next turn (a short `backoffBaseMs`, a late alarm) would else kill each turn before the others had theirs, a healthy one that a deploy had cost an attempt among them.
    - *An entry is never given up.* A deploy or a restart at the wrong moment costs it one attempt and one backoff.
    - *Rows written per event on T* (measured, `killed-subscribers.test.ts`): 4 at apply (the app's own row, the change log's, the user's, the entry's delete), where the first version of this slice wrote 5; one more, and a `sync()`, only after a sign of a kill.

**What changed on main since this note, and what it means here:**
  - **A transaction is saved whole or refused** (#493, #510 to #545). Every write here goes through the shard's guarded driver, so a killed turn leaves no half-recorded delivery and no `last` without its subscriber's writes. It costs two rows per transaction.
  - **No alarm earlier than 1 ms from now** (#565). T only names when it is due; `armAlarm` sets it.
  - **Killed jobs are counted and isolated** (#556), and so are now these events and profile sync's rows, with the same means (above).
  - **`defineComponent({ jobFailed })`** (#564) and #562's test change nothing here.

### 9.4 The lineage

#396 adds one rule for session events: **a switch to a newer epoch resets every user from that source**: every `_ember_auth_sev` row whose `source` is the shard that switched, and every user with a waiting `session` inbox entry from it, which may have no row yet:
- their `last` is set to "awaiting a resync";
- their waiting entries are dropped;
- a resync is requested at once.

As built, the switch itself drops the waiting entries and counts one more epoch for the source; each user carries the count it was last seen under, and one that is behind is awaiting, whether the sweep (500 users per turn) has reached it or an event touched it first. So the recording transaction does not grow with the users held.

The reason is that a restore or a rebuild of H restarts `sev` with the restored state, so the old `last` would refuse the new timeline's events, or mix two timelines' histories. The seed `switchKeepsSev` shows it (§14). Profile sync's switch (#462) already resets `uver` the same way.

### 9.5 At N = 1

The Auth DO uses the same path for session events: per-target drain, inbox, `sev`. Today's global FIFO outbox parks after 10 attempts, which would break the ordering contract's "never parked". Decision 11. Profile sync at N = 1 is unchanged.

### 9.6 The ordering contract (auth-sharding.md §15 row 21), restated

- For one user, session events reach a subscriber in the order they committed on the user's home.
- Events of different users are not ordered with each other.
- Each event reaches a subscriber at most once, deduplicated by `(userId, sev)`, and a delivery never parks.
- A `sessionsResync` replaces the events a restore of the app shard or a 10-minute gap lost. It comes after every event already delivered and before every later one.
- A user's last event is `userGone`.

**Residuals.**
- A lost inbox entry with no later event for that user is noticed only at the user's next event. The model's E-quiescent exempts it; E-final, which writes one more event per user, shows that the next event closes it.
- An Auth shard restored, outside Ember, to a point before its first row to T leaves nothing that names T (#396's residual 1). The model exempts that case.
- After a restore of H, the rows its restored queue still held are sent behind the epoch, so a subscriber may get a resync and then the events before it, in order. What it holds goes back for a moment and ends right.
- A subscription turned off and on again is told to no app shard that gets no further event: what that one holds stays as it was.

## 10. Subscription changes (Auth → org shard)

`ember.replicate.subscription: true` (or `{ indexes }`), next to the other copied models, adds the `subscription` rows of `@better-auth/stripe` to the org replica set (auth-sharding.md §6.5). It is off by default and needs `ember.replicate.organization`.

- **What is copied.** An organization's subscriptions only: those whose `referenceId` is an organization's id. The table is `auth:subscription` in `<kind>:<orgId>`. The source is the org's home O at N > 1, which is also where a subscription lives (`referenceId` places it).
- **Reacting to a change.** `defineTriggers({ "auth:subscription": … })`, as for any replica table: it fires on the replica's applier, in the org shard, once per row per catch-up (two quick changes may arrive as one). There is no `fn` option: one way to say it.
- **Whose it is, is decided in the journal's trigger**, in the transaction of the write: `subscription`'s triggers journal a row only if an organization with that `referenceId` exists. A user's subscription costs no row and never names a shard `<kind>:<user id>`. A snapshot applies the same rule, so a resync that a shard of that name asks for carries no subscription.
- **A subscription written before its organization.** Better Auth's plugin has no such path: an upgrade for an organization reads the organization first, and the webhook that records a subscription made in Stripe's dashboard finds its owner by `stripeCustomerId`. An import does (`importAuthTables` in several calls, or in one where the plugin order puts `subscription` first: it declares no foreign key to `organization`), and so may an `authorizeReference` that accepts an id not used yet. The **organization's insert trigger** therefore journals the subscriptions that already name it, found by the index on `referenceId`. A resync reads them too.
- **Deleting an organization.** Better Auth keeps its ended subscriptions (it refuses to delete an organization with an active one). A `BEFORE DELETE` trigger on `organization` journals their deletes, as the one on `team` does for its members, so nothing stays in the org shard. A later write to such a row is no organization's, and is not journaled.
- **An update that changes `referenceId`** (never by the plugin) journals a delete for the old organization and an upsert for the new one. An earlier journal row may still name the old one, and the conversion reads the row as it is now: it sends it only while it is that organization's, a rule for every copied model (`member`, `invitation`, `team`, `teamMember` too).
- **Integer ids** (`generateId: "serial"`) are refused at codegen: `referenceId` 5 is user 5's or organization 5's, and nothing in the row says which (§7.3's rule for commands). With text ids, a user and an organization of one id are the same ambiguity, and only an import makes them: `importAuthTables` refuses the second (one read by id per imported user or organization, in the import's transaction, so within one import too). Rows from before the option and an id set by a system command are not checked; the public docs say so.
- **The Stripe ids** (`stripeCustomerId`, `stripeSubscriptionId`, `stripeScheduleId`) are copied. The org shard can already read them (§6.1's filter does not hide them; only writing them is the system's, §7.3). The public docs name them, so that an app does not return the whole row to a browser.
- **Turning it on** changes the replica spec's version, which resyncs every organization once, as any change to the set does. An app that does not turn it on keeps its version: no resync. A boot that finds the subscriptions' triggers missing also journals a `resync`, so writes made while it was off are never lost. It looks for the organization's triggers too: a version from before this option, rolled back to for a while without replication, drops those and leaves the subscriptions'. What it leaves writes a journal row per write of an organization's subscription, into a table that is still there; nothing reads them until this version is back, which converts them and then resyncs.
- **An organization deleted meanwhile.** Its shard kept its rows, Stripe ids included. A resync of every organization also asks for the known targets with no organization now (at N > 1, those homed on the shard): their snapshot is empty and deletes them.
- **An older runtime** converts the journal's rows, but its snapshot leaves the subscriptions out, and a snapshot deletes what it does not carry. The runtime's package.json says it copies them (`"ember": { "subscriptionReplica": 1 }`), and the build refuses one that does not.
- **User-referenced subscriptions** are not copied in v1: they have no org shard. Decision 12. An app reads them with `ctx.authAdmin.subscription`.

## 11. `ctx.authAdmin` in actions

- **The call.** `await ctx.authAdmin.<model>.<op>(…)` is a routed RPC from the action's shard to the target Auth shard. It uses the same target rules (§4.2), applied at call time, so a directory key is resolved in the call, and the same authority, with source = the action's shard.
- **Reads** (`findOne`, `findMany`, `count`) take a routable `where`. Scans are limited to auth-sharding.md §4.4's listed scatters. They follow §7.1's classes, as writes do:
  - **system** reads any model, except as below;
  - **org** authority over X reads X's org-tier rows, checked against the stored row as in §7.2 (a `findMany` is filtered to X's rows). With `orgMemberUsers` it also reads its members' user rows, under the same member read at O;
  - **user** authority over U reads U's user row;
  - `session`, `account`, `verification`, `twoFactor` and `jwks` reads are **system-only**;
  - **every result passes §6.1's public filter**, whatever the class. Secrets never leave the Auth shard, even for a system source: password hashes, session tokens, provider tokens (`accessToken`, `refreshToken`, `idToken`), two-factor secrets and backup codes, JWKS private keys, verification values, and every field marked `returned: false`.
- **Writes.** They run as a command applied synchronously: the same seen-set and the same checks. They return the result or throw it.
  - **The id.** It is `opts.key`'s hash when there is a key. Otherwise, in an action run by a job (a scheduled function, a workpool step), it is derived from (the job's id, the call, its ordinal among the run's like calls), so a retried run re-sends the same ids and gets the first results. A run that makes a different call in the place of the first gets `CommandKeyReused`, the rule of a reused key (§6.3). Elsewhere it is random.
  - **A `retry` answer** (a pending reservation, a remote shard down, create-then-reference's wait) is re-sent by the call itself, after 100 ms and doubling, until the 2 s deadline. Then the call throws `Unavailable`. Nothing is queued: a command that answered `retry` applied nothing.
- **Errors.** A target that does not answer within 2 s, or is down, throws an `EmberError` with code `Unavailable`, and no retry is implied. The write may still have committed if its answer was lost: a re-run with the same id (a key, or the same job) gets its result, and a re-run without one writes again. A result `ok: false` throws an `EmberError` with its code.
- **Singleton guard** (PLAN D16). Every call this note adds to an Auth shard goes through `authStub` (`packages/auth/src/stub.ts`), which reports it to the runtime's count: the alarm's `applyCommands` sender, `sevResync`, `sevAudit` and `ctx.authAdmin`. An Auth shard is a singleton for the users and orgs it holds, at N = 1 (the Auth DO) and at N > 1 (the target's shard) alike, so the guard counts these calls at every N, under two new allowlist entries:
  - `authCommands`: `auth.applyCommands`, one call per pair per batch, "by design": a command is an Auth write, which has to reach its Auth shard;
  - `authAdmin`: `auth.<op>`, one per call, "by design", for the same reason.
  `sevResync` and `sevAudit` are recovery calls (a 10-minute gap, a restore), at 0 in the steady state the guard measures, and get no entry. **PLAN D16 amendment**: D16's list of what singletons serve by design gains "Auth commands from a mutation's alarm, and `ctx.authAdmin` from actions (#235)". Decision 13.

**As built (slice 4)**, in server `auth-admin.ts` (types, a read's checks and target, a job's ids), runtime `auth-admin.ts` (the calls) and `read` in `packages/auth/src/commands.ts`. contracts.md has the public contract. What the text above leaves open:
- **One decision for reads and writes.** A read goes through slice 3's own functions: `commandAuthority`, `refusal` (which knows the three read operations), `ownRows`, `owns`, and the public filter of a command's result. The source's clause joins the `where`, first, so the router goes by it. A row outside it is `null`, `[]` or 0, where a write answers `NotFound`.
- **A hidden field is refused where it is asked**, for a system source too, in a read as in a write's `where` (an `update` that answers the row or `NotFound` is as good a probe): in `where`, `sortBy` and `select`, equality included, by the set that filters the results. Otherwise a `starts_with` per call, or an order, would read a password hash out. Two fields joined the list: `verification.identifier` (Better Auth puts reset, magic-link and deletion tokens in it) and `oauthRefreshToken.rotationReplayResponse`.
- **`session` and the credential models are system-only**, a user's own included, as are the models no command writes. The refusal says where to run the action.
- **`limit`** is 100 by default and at most 1000, refused beyond: one call never reads a whole table into the Auth DO's memory, nor cuts a result in silence.
- **Routing.** The call goes to the shard its `where` names, and that shard's router routes the read itself (§4.1 of auth-sharding.md: the directory, the membership mirror, `in` lists, the listed scatters), so a wrong first guess costs a hop, not a wrong answer. One read may be stale: `member` or `teamMember` by `userId` alone, from the membership mirror, which can lag an awaited delete. An app that decides access names `organizationId` (`teamId`) too, and reads the rows themselves. `verification` and `jwks`, which the router answers from the shard it runs on, are read only by an `id` of that shard. `CommandNotRoutable` names the fields that would route the read.
- **The ordinal is counted per model, operation and `where`** (a create: per model), not over all the run's writes: two different writes started in another order then never take each other's place, nor does the first write of a run that skips what the last one did take that one's. A loop that removes members, records each and crashes would otherwise be told, on its next run, that the second is gone when only the first is. A create has no `where`: one with other data at the same place is refused, not guessed at.
- **What fails on every try is a `ValidationError`**, never `Unavailable`: a `where` past 64 KiB, an answer past 8 MiB, a statement past one of SQLite's limits (known by its message: any other SQLite error stays `Unavailable`). `select` goes into the SQL, except where the app's own `transform.output` on another field would be called without its value.
- **"A workpool step" is not one job.** Every attempt of a workpool item or a workflow step is a job of its own, so the two components say what their attempts have in common (`runActionAs`: the item's id, the workflow's and the step's index), and the ids derive from that.
- **The issuance time** (§5.2) of a call is when it is sent: nothing waits to be delivered, so `CommandExpired` cannot happen, and dedup is good for the 31 days of `seen`, whether by key or by job.
- **The source's name** is the shard the action runs on. The Worker reached the shard by it; an action a shard runs itself is checked against the shard's own id, as its commands are (decision 28).
- **Not in v1:** component functions, `join`, `updateMany`, and `onComplete` on a write.

## 12. Interactions with #396, #332 and #408

- **#396.**
  - Commands need no lineage (§5.3).
  - Session events take the lineage as profile sync does, plus the per-user reset (§9.4).
  - Subscription replication is c5b2's replica family, which has its own lineage (`replication.ts` resync).
- **#332.** Nothing depends on N > 1 for existing environments, or on an Auth restore path. N = 1 runs the same protocol. #332's planned pause, which moves an environment from N = 1 to N > 1, must drain every app shard's `_ember_auth_commands` first, or re-target its rows in place. A row's target is fixed at insert (rules 1 and 2) or at its first resolution (rule 3), and at N = 1 it is shard 0, which after the switch may no longer hold the row. #332's checklist gains that step.
- **#408.** No command reaches the SSO delete or the identity update at N > 1 (§7.3).

## 13. The codemod (`ember migrate convex`; slice 7, shipped with #238: `packages/cli/src/migrate/better-auth.ts`)

| Input | Output |
|---|---|
| `await ctx.runMutation(components.betterAuth.adapter.create, { input: { model, data } })` | `authCommands(ctx, "<model>").create(data)` |
| `… adapter.updateOne, { input: { model, where, update } }` | `authCommands(ctx, "<model>").update(where, update)` |
| `… adapter.deleteOne, { input: { model, where } }` | `authCommands(ctx, "<model>").delete(where)` |
| `… adapter.deleteMany, { input: { model, where }, paginationOpts }` | `authCommands(ctx, "<model>").deleteMany(where)`, where the page held every match |

- **`authCommands(ctx, model)`** is `ctx.authCommands[model]` behind a check, generated in the app's `authCompat.ts`. The Auth DO refuses a command its shard may not send (§7) only after the mutation committed, so the app would keep its half of the change. Convex's call had every organization's rows, so the helper throws `WrongShard` first, and nothing commits: outside `global:main` (`ctx.shard`), unless the write names the shard's own organization or a row its copy has, and always for `user`, `session` and `subscription`, whatever else the write names. In every shard it also refuses, with `ValidationError`, what the Auth DO finds wrong only later: a field Better Auth does not have with the app's plugins (the generated `AUTH_FIELDS`), one it sets itself (`input: false`, on the organization's rows), a unique one, a value of another type, a new row without a field it needs, and an update of the row's id or of what places it. For an app whose component threw on an `updateOne` that matched no row (up to 0.12.7), an update looks the row up in the shard's copy: `NotFound` when it is not there, `Unavailable` while the copy is not complete, and `WrongShard` on `global:main`, which has none. In an action, `ctx.authAdmin` has the same check where it would answer `NotFound`, or count 0, for another organization's row.
- **What is reported** (findings of kind `manual`):
  - a call whose result is used: Convex returns the row, while a command returns `{ id }` and the row arrives in `onComplete`;
  - a `where` the codemod cannot prove routable (§4.2);
  - `updateMany` (no counterpart);
  - a call in an action that `ctx.authAdmin` does not answer alike: a delete whose result is used. The others become `ctx.authAdmin` (§11, which this table was written before), through helpers that give the component's answers: for an update that matched no row, an error up to 0.12.7 of the component and null from 0.13.0 (a delete did nothing in every version);
  - a custom component mutation (pattern 17);
  - a `model` that is a variable, or one no command writes (§7.3), a session's create included;
  - data whose field names are not all in sight (a static type is not enough: the value may have more), that names a field Better Auth does not have here, one with `input: false` on the organization's rows or, in a mutation, a unique one, or that names the row's id or, in an update, its placement field (a row never moves);
  - a `where` with more than equalities joined by AND, or on a secret field;
  - a `where` on `_creationTime`, which Better Auth's rows do not have;
  - a call whose failure something would catch, which now comes after the commit: a `try` with `catch` or `finally`, a `.catch`, a two-argument `.then`, or a function it is handed to, around the call or around any function that leads to it;
  - an update in a mutation of a row the shard's copy cannot tell of, when the component threw for a missing one (a `user`, a `session`, a role, a row not named by its id, an app without organizations): the target is an action;
  - a create or update for which the app has `databaseHooks`, a create with a `generateId` of the app's, an update of a session's active organization: Better Auth may refuse it after the commit;
  - a `deleteMany` whose one page may leave rows that match, since the command deletes them all: all but a `member` or `teamMember` named by its organization or team and its user, with a page of `{ cursor: null, numItems }`, both literal, of 100 or more. A loop until `isDone` is one of those: its item names the one call that replaces it;
  - a call a trigger of the app reaches: Ember's triggers run for commands too, and it could set itself off again;
  - a call with a read of the same model after it in the transaction (later in the function, in a loop around it, in a function it calls or that calls it, through any reference to one) or in a function the transaction schedules or hands on, before the write too, since that may run before the command is sent, or one that cannot be told (after a delete, a read of any model, since deletes cascade): the read would see the row as it was, so a membership just deleted would still pass a check.
- The component and its operations are followed through other names (`const ba = components.betterAuth`, `const { updateOne } = …adapter`), as for the reads.
- A rewritten call loses `await`, since `ctx.authCommands` is synchronous, and gains a `// TODO(ember): onComplete` note. It is also listed under "To review" (`auth-write`): when it is applied, with what authority, what happens when no row matches, what a delete takes with it, how long the old access holds after a write that takes it away, and that no match is a success for `deleteMany`.

## 14. The model (`packages/auth/test/commands-model/`)

Five models over one BFS checker (`checker.ts`). They run through `bun run --cwd packages/auth test:model:commands` (`vitest.commands-model.config.ts`), in a CI job of their own, gated on the model's paths (`AUTH_COMMANDS_MODEL_PATHS` in `scripts/ci-changes.mjs`). Every state of each job is explored. Invariants are checked after each step. The final invariants are checked from every state by a deterministic completion with every fault off. Every seeded bug is caught.

The seven test files took about 77 s of wall time on the dev laptop, and about 255 s of CPU time in total, before the two `hook` jobs, which add about 20 s of CPU time to `commands.test.ts`. A CI runner is about three times slower: there `commands-redirect.test.ts` alone took 175 s, which is why the model is not in the `test (auth models)` job, and why it is split in two.

### 14.1 Model C: command delivery (`commands.ts`)

**The setup.** One app shard S writes commands to Auth shards:
- A, a direct target;
- D, the directory shard of a key;
- H and G, the homes that may hold that key: the binding `(holder, bid)`, H's at first.

S sends per pair, as §4.3 describes. It waits on one call per pair, and a timed-out call is re-sent while the first may still run. Each Auth shard applies a delivered call in two steps per command: a prepare step outside any transaction, then a commit step in one transaction. Two appliers on one shard interleave at their awaits. After its await, a command may fail for good (§4.4 step 4); the model enables that exactly when the command's own effect already committed on that shard, the one case in which a permanent failure can contradict the command's own result. The app's hook may throw (or hang past the deadline: the same step) in a commit that found nothing in `seen`: the commit rolls back, and a later transaction checks `seen` again and counts the throw, `retry` at first and `HookFailed` from the second one on (10 in the design; the 10 minutes are not modeled, since they only delay it). The model never clears a count, so the re-check alone has to protect the result. D redirects with the binding's `bid`, re-resolves a `notHeld` by compare-and-set, answers `retry` while the failed binding is still its entry or the entry is pending, and past N re-resolutions (N = 1 in the model) caches `KeyUnstable` (§4.3). A holder's release is two steps: the holder drops its binding, and later the release reaches D. With a clock (`ticks`), each `seen` entry is swept two ticks after it was written, and every target refuses a command one tick old that it has no entry for (§5.2: 31 days, and 24).

**Faults.** An app-shard crash, an Auth-shard crash, a lost answer, a transient failure, a hook that throws, a bookmark of S with a restore to it, anywhere, a holder releasing the key (the release's arrival at D and the new binding are the system's own progress), and a clock tick. There is no Auth-shard restore: "at most one effect" holds only without independent Auth restores (§5.5).

**Invariants.**
- **C-once** (every step): no command's effect is applied twice, over every shard and every timeline of S.
- **C-result** (every step): in S's current timeline, each `onComplete` ran at most once, with the result the effect recorded.
- **C-order** (every step): per pair, the commands of S's current timeline apply in `seq` order. Commands erased by a restore are exempt; that exemption is the residual of §5.5.
- **C-final** (from every state, completed): S's table and its jobs are empty, and every command of the current timeline was applied once (none after `KeyUnstable` or `HookFailed`, at most once after `CommandExpired`) and its `onComplete` ran once.
- **C-term** (every step): D redirects a command to at most N + 1 bindings. This is the termination check: a command whose key keeps moving ends with a result after a bounded number of hops.
- **C-unstable** (every step): D caches `KeyUnstable` only after redirecting the command to N + 1 bindings, so a key that did not really move never fails a command.
- **C-hook** (every step): `HookFailed` is written only after the command's own hook failed often enough, over every timeline of S. No other failure counts, and a restore of S does not start the count over.

`CommandExpired` is exempt from C-result: it claims only that this delivery applied nothing (§5.2).

| Job | Script, bounds | States | Result |
|---|---|---|---|
| `exact` | two commands to A; batch 2; 4 sends; S crash, A crash, lost answer, transient failure, each once | 67,040 | every invariant holds |
| `restore` | two commands to A; batch 1; 4 sends; S restored anywhere; lost answer; A crash | 138,939 | every invariant holds |
| `hook` | two commands to A; batch 2; 4 sends; the hook throws up to 3 times; A crash, transient failure | 216,600 | every invariant holds; `HookFailed` reached |
| `hookRestore` | one command to A; batch 1; 5 sends; the hook throws up to 3 times; S restored anywhere; lost answer | 93,724 | every invariant holds; `HookFailed` reached |
| `redirect` | a keyed command (D → H), then one to A; batch 2; 4 sends; S crash, an Auth crash, lost answer | 452,686 | every invariant holds |
| `redirectRestore` | two keyed commands; batch 1; 4 sends; S restored anywhere; lost answer | 574,586 | every invariant holds |
| `move` | one keyed command; batch 1; 5 sends; the binding moves twice (H → G → H, each release reaching D late, then pending); lost answer | 169,155 | every invariant holds; `KeyUnstable` reached |
| `moveRestore` | one keyed command; batch 1; 5 sends, one in flight; the binding moves twice; S restored anywhere | 52,905 | every invariant holds; `KeyUnstable` reached |
| `expiry` | one keyed command; batch 1; 4 sends, one in flight; the binding moves once; S restored anywhere; two clock ticks | 165,902 | every invariant holds; `CommandExpired` reached |

| Seeded bug | Caught in | By | Shortest path |
|---|---|---|---|
| `seen` written outside the effect's transaction | `exact` | C-once | insert → send → deliver → prepare → commit → crash A |
| `seen` not checked again inside the transaction | `exact` | C-once | a timed-out call re-sent, both prepared before either commits |
| the answered rows deleted apart from their `onComplete` | `exact` | C-final | the answer recorded, then crash S |
| `seen` forgotten once answered | `exact` | C-once | insert → send → timeout |
| the id drawn at send, not at insert | `exact` | C-once | insert → send → timeout |
| a transient failure skipped (the batch goes on) | `exact` | C-order | the second command applies first |
| dedup by the source's sequence, not by id (§5.3) | `restore` | C-result | bookmark S → insert → send → restore S: the restored timeline's new command gets the erased one's result |
| a redirect deleting the row, then inserting it on H's pair in a later transaction | `redirect` | C-final | the redirect recorded, then crash S |
| a redirect under a new id | `redirectRestore` | C-once | the restored timeline still holds the old id on D's pair |
| a permanent failure written without checking `seen` again (M1) | `exact` | C-result | a timed-out call re-sent; both prepared; the first commits, the second fails: the command's `onComplete` gets the failure of its own effect |
| `HookFailed` written without checking `seen` again | `hook` | C-result | the hook threw once; two calls in flight; one's hook throws, the other commits, then the throw is counted: the command's `onComplete` gets `HookFailed` for its own effect |
| every transient failure counted, not only a hook's | `hook` | C-hook | the hook threw once, then a transient failure: `HookFailed` after one throw |
| `notHeld` answered from D's cache again (M2's loop) | `move` | the completion does not converge | the key released after D's redirect: the row bounces between D and H |
| D answering the same redirect while the failed binding is still its entry | `move` | C-unstable | H releases; its `notHeld` reaches D before the release: the row bounces between D and H, each bounce counted, and the command fails `KeyUnstable` though its key never moved |
| no terminal result after N re-resolutions | `move` | C-term | the key moves twice under the command: D redirects it to a third binding |
| a holder applying without checking the `bid` | `moveRestore` | C-once | H applies after releasing; the key moves to G; S restored: its re-send applies on G too |
| D's redirect not cached | `moveRestore` | C-once | H applies, the key moves, S restored: D resolves the row afresh to G |
| D re-resolving without the compare-and-set | `moveRestore` | C-result | S restored with a row carrying H's old `notHeld` after G applied: D re-resolves it past G, into a `KeyUnstable` that contradicts G's effect |
| no age check (§5.2) | `expiry` | C-once | H applies while S has stopped waiting; time passes beyond the retention; S's re-send finds no `seen` entry and is applied as new |

`seqDedup` is not caught in `exact` or `redirect`, which have no restore. A test pins that, so the reason the seed needs `restore` stays visible.

### 14.2 Model U: uniqueness results (`conflicts.ts`)

**The setup.** Homes A and B each run a command that creates a row holding key K, whose directory shard D is a third shard.
- This is c2's protocol, reduced to what a command adds: each try is a new request with a fresh r, and a command is retried until it has a result.
- D's conflict answer names the entry's state (§6.2).
- With `concurrent: 2`, one command has two tries at once (a re-send while the first delivery prepares). A commit, and the permanent failure an active conflict is, check the result (`seen`) again in their transaction first (§4.4).

**Faults.** A crash of a home, and an exogenous abort.

**Invariants.**
- **U1** (every step): at most one home holds K.
- **U-final** (completed): every command has a result, exactly one home holds K and its result is `ok`, and every other command's result is `conflict`.

The reservation model (`../directory-model/`) checks the protocol itself at larger bounds. Slice 2 re-ran it with the state in the answer (jobs `S2 …`, rows d7 and d8, up to 393,058 states), under a fourth property: a conflict answered as active names a binding its home committed (U4). Its seed `pending-as-active` is caught by U4. Slice 2 changes no rule of models C and U.

| Job | Bounds | States | Result |
|---|---|---|---|
| `alone` | A only; 3 tries; a crash, an abort; 2 checks | 6,119 | every invariant holds |
| `race` | A and B; 2 tries each; a crash, an abort; 2 checks | 464,057 | every invariant holds |
| `resend` | A only; 3 tries, two at once; a crash, an abort; 2 checks | 25,267 | every invariant holds |

| Seeded bug | Caught in | By |
|---|---|---|
| a pending entry read as a conflict | `alone` (try A → crash A → try A) | U-final: A reports its own entry as a conflict, and no home holds K |
| the commit not needing its grant in `g` | `race` | U1 |
| the holder answering `free` without fencing | `race` | U1 |
| a permanent failure written without checking the result again (M1) | `resend` (two tries; the first commits) | U-final: A holds K with the result `conflict` |

### 14.3 Model T: the tenant check (`tenant.ts`)

**The setup.** Orgs X and Y share one Auth shard O, with member rows mX (U in X) and mY (W in Y), teams tX and tY, U in tX, and each org's `stripeCustomerId`. Users U and W, and their sessions sU (active X) and sW (active Y), live on the users' homes. Commands come from `org:X`, `user:U` and `global:main`. Each is applied as §7.2 places it: a check outside any transaction that reads O's rows (a user row's member read; `set-active`'s member and team reads), then the transaction, which reads the stored row and writes. Where membership matters, a removal of U from X and the membership mirror catching up interleave anywhere.

**I-tenant** (at every write) is the property, not the rule:
- `org:X` writes an org-tier row only when its organization is X before and after (a team member row's is its team's), sets no system-only field, writes a session only to clear its own org, and writes a user row only under `orgMemberUsers`, with the user in X when the write commits;
- `user:U` writes only U's rows;
- from `user:U` or `global:main` alike, a session's new active org has the session's user as a member when the write commits, its new team being of that org with the user in it (`set-active`'s checks bind system sources too);
- whoever writes it, a session's active team is a team of its active organization;
- "a member when the write commits" exempts exactly §7.2's residual: a read of O's own rows after the command committed saw the membership, and the removal came after that read.

| Job | Commands | States | Result |
|---|---|---|---|
| `rows` | X updates mY; X moves mX to Y; X updates mX; X renames X; X sets X's `stripeCustomerId`; `global:main` updates mY and sets X's `stripeCustomerId` | 128 | I-tenant holds: X's own rows applied; Y's row, the reparent and the Stripe id refused |
| `members` | X creates member(X, W); X updates W; X creates member(Y, W); X adds U to tY | 52 | I-tenant holds: member(X, W) applied; W's row refused (no opt-in); member(Y, W) and U in tY refused |
| `sessions` | U points sU at X/tX, at Y, at X/tY; X clears sU, clears sW, points sU at Y; `global:main` points sW at X and sU at X/tX; U's removal from X | 35,586 | I-tenant holds: only X/tX applied, from U or `global:main`, and only while U is in X (or within the residual); W's session never pointed at X; X clears only sU |
| `teams` | U in X and Y, sU at X/tX: U points sU at Y; U and `global:main` set sU's team alone to tX; X clears sU; U's removal from X | 919 | I-tenant holds: tX applied only while sU is active in X, and the team goes with the organization |
| `hooked` | X updates mX and X creates member(X, W), each moved to Y by a `before` hook of the app | 4 | I-tenant holds: both refused |
| `optIn` | with `orgMemberUsers`: X updates U; X creates member(X, W); X updates W; U's removal from X | 169 | I-tenant holds; the option's documented consequence is reached: W's row written after member(X, W) |

| Seeded bug | Caught in | By |
|---|---|---|
| an org row authorized by the shard it lives on, not by its stored org | `rows` | I-tenant (X writes Y's member row) |
| the new `organizationId` not checked | `rows`; `members` | I-tenant (the reparent; member(Y, W)) |
| a row checked against the command's own `where` | `rows`; `sessions` | I-tenant (Y's member row; sW cleared by X) |
| no field list (M5) | `rows` | I-tenant (X sets its own `stripeCustomerId`) |
| org authority over user rows without the opt-in (M3) | `members` | I-tenant (W's row, after member(X, W)) |
| a team member row authorized without its team's org | `members` | I-tenant (U added to tY) |
| a session pointed at any org (B1) | `sessions` | I-tenant (sU active in Y) |
| a session pointed at any team (B1) | `sessions` | I-tenant (sU's team tY, of Y) |
| `set-active`'s checks skipped for system sources only | `sessions` | I-tenant (`global:main` points sW at X, W not in X) |
| a new team checked against an organization the session has left | `teams` | I-tenant (sU active in Y with tX) |
| a new organization keeps the old one's team | `teams` | I-tenant (the same) |
| a row a hook moved is written | `hooked` | I-tenant (X's member row, now Y's) |
| a membership read from the mirror | `sessions`; `optIn` | I-tenant (remove U from X → check: the mirror still says yes) |

### 14.4 Model E: session events (`sessions.ts`)

**The setup.** Auth shard H, home of users U and V, delivers their session events to app shard T:
- over c5c's per-target drain and inbox;
- with `sev` per (user, target);
- with the gap timer, `sevResync`, the restore audit with its epoch, and `userGone`;
- with #396's lineage, plus §9.4's per-user reset on a switch.

This is auth-sharding.md §10.1's R17–R19, which D-89 moved to #235, without moves.

**Faults.** A lost delivery or answer, a lost inbox entry, a throwing subscriber, and an app-shard restore and an Auth-shard restore, each once, anywhere.

**Invariants.**
- **E-hist** (every apply): the subscriber's state is H's at that `sev`, and `sev` only moves forward.
- **E-final** (completed, then one more event per live user, completed again): T's view of every user is H's.
- **E-quiescent**: the same, without the extra event. It exempts a lost inbox entry, the residual of §9.6.
- **E-head** (completed with U's subscriber failing for ever): V's view is H's.

| Job | Script, bounds | States | Result |
|---|---|---|---|
| `gap` | U+a, V+b, U+c; batch 2; lost delivery, lost entry, a throw | 1,069 | every invariant holds |
| `resync` | U+a, U+b, U+c; lost entry; 2 resync requests outstanding | 339 | every invariant holds |
| `appRestore` | U+a, U+b, V+c; lost delivery; T restored anywhere | 10,208 | every invariant holds |
| `gone` | U+a, U deleted; lost delivery; T restored anywhere | 1,275 | every invariant holds |
| `authRestore` | U+a, V+b, U−a; lost delivery; H restored anywhere | 59,301 | every invariant holds |
| `both` | V+a, U+b; H bookmarked at start, restored; T restored after H | 5,687 | every invariant holds |
| `doubleRestore` | V+a, U+b; both restored, in either order, anywhere | — | #396's double-restore residual reached: T restored and audited, then H restored to before the audit's answers |

| Seeded bug | Caught in | By |
|---|---|---|
| no gap timer (`gap-waits-for-operator`) | `gap` | E-final |
| a failing subscriber's entry dropped (`session-event-parks`) | `gap` | E-quiescent |
| a gap refused at the head of the pair (`sev-refuse-at-head`) | `gap`; `appRestore` | E-final (no convergence); E-head (V held up) |
| the lowest entry applied without waiting for `last + 1` | `gap` | E-hist |
| a resync applied whatever its `sev` (`resync-overwrites-newer`) | `resync` | E-hist: `sev` goes back from 3 to 2 |
| no audit after T's restore (`restore-without-audit`) | `appRestore` | E-quiescent |
| the switch keeping each user's `last` | `authRestore` | E-final |
| the epoch ignored (one mark per source) | `authRestore` | E-final |
| the audit ignoring the epoch | `both` | E-quiescent: U's first row under H's restored numbering sits below T's restored mark |

### 14.5 Model R: create, then reference (`references.ts`)

**The setup.** One app shard S issued a user's create, to H, and a member naming that user, to O (§4.2). When S sends a row is free, which stands for any backoff and any head before it. H applies the create once, or fails it for good. O answers `busy` while H is down, `unknown` while H has no trace of the user, and the permanent failure one tick after the `since` a try carried. S records `since` by §4.2's rule. Models C and U have neither the reference nor its clock, so the rule has a model of its own.

**Faults.** H down (coming back is the system's own step), a call timed out, a clock tick, a bookmark of S with a restore to it, anywhere.

**Invariants.** **R-fail** (every step): the member fails only if the user's create did. **R-final** (from every state, completed): both commands are answered, and the member's result is the create's.

| Job | Bounds | States | Result |
|---|---|---|---|
| `outage` | H down twice; 2 timeouts; 3 ticks | 19,486 | every invariant holds |
| `restore` | H down once; S restored anywhere; 3 ticks | 9,864 | every invariant holds |
| `behind` | the member issued before the create, ahead of it in one pair; H down once; a timeout; S restored anywhere; 3 ticks | 17,338 | both commands are answered (the member's failure is then its own) |

| Seeded bug | Caught in | By | Shortest path |
|---|---|---|---|
| an outage's retry starts the wait (`busyStarts`) | `outage` | R-fail | H down → the member's `busy` recorded → H up, a tick later: the first `unknown` fails the member |
| the first `unknown` starts the wait though S's create is unanswered (`createIgnored`) | `outage` | R-fail | the member's `unknown` recorded → a tick → the member fails, the create not sent yet |
| a create issued after the member holds its wait (`orderIgnored`) | `behind` | the completion does not converge | the member, at the head, waits for the create behind it |
| nothing starts the wait (`neverStarts`) | `outage` | the completion does not converge | the create fails for good; the member is never answered |

### 14.6 What the models leave out

- **The Auth-side transaction is one step.** The models do not interleave Better Auth's adapter calls, its hooks or c3b's re-runs inside it. c3b's own tests cover the re-runs.
- **`onComplete`'s scheduler is not modeled.** C-final checks that the job was written; the scheduler's own exactly-once is the engine's.
- **The authority read of a removal is modeled; time is not.** Create-then-reference's wait has a model of its own (R, §14.5), which does not model the rest of the delivery.
- **Model C's key moves between two homes**, under bids that are never reused. A key deleted for good (D answering `NotFound`) is a permanent result, which the model's `fail` covers.
- **Model C has no Auth-shard restore**, since "at most one effect" holds only without independent Auth restores (§5.5). Its clock is discrete: two ticks of retention, one of cutoff. The backoff's timing is not modeled; the release's arrival at D is a step the completion runs before any re-send, standing for a backoff that outlasts it.
- **Model U's permanent failure is the conflict.** Model C's `fail` stands for the others (refused, not found), which need the same re-check.
- **Model T's commands are given.** It checks one system-only field (`stripeCustomerId`) and the opt-in, not the whole of §7.3's field lists. It records a command as applied or refused, not the code a refusal answers (`NotFound` or `CommandRefused`, decision 8), and each command names one row: neither a `where` that matches several tenants' rows nor what a result shows is modeled. `packages/auth/test/plugins/commands-tenant.test.ts` tests those, at N = 1 and N = 4.
- **Model E has one target.** Multiple targets are per-target copies of the same machinery, and c5c's tests cover the drain across targets.

## 15. Slice plan

**As built.** Every slice shipped in its own PR; the packages' READMEs document it for apps, and contracts.md is the reference. What changed on the way is in §16 (decisions 23 to 46 were made while building).

| # | Slice | Size (est. lines, code + tests) | Tests |
|---|---|---|---|
| 1 | `_ember_auth_commands`, `ctx.authCommands` (server: types, routability, ids, `opts.key` with its `rowId`), the Shard alarm's per-pair sender, `applyCommands` at N = 1 with `seen` and the permanent failure's re-check, the issuance time and `CommandExpired`, `onComplete`, `stuckAuthCommands`, the `authCommands` allowlist entry | ≈ 1,850 | server unit (routability, ids, a pending duplicate key); runtime workerd: exactly once across an app-shard crash after commit and an Auth crash mid-batch (the acceptance criterion), a lost answer, a timeout's duplicate call, a re-send's failure after its own commit |
| 2 | N > 1 targets: tags (`teamId` for team members), root creates, `D(key)` at delivery, redirects with their `bid` (`TEXT`), `notHeld` and D's compare-and-set, `retry` on a pending entry or a release not yet arrived, the per-command backoff, `KeyUnstable` after N = 8, the conflict state in D's answer, create-then-reference's wait, #408's refusals | ≈ 1,750 | auth workerd at N = 4, a key moving under a redirected command, a 32-digit all-numeric bid round-tripping; the reservation model (`directory-model`) re-run with the conflict state |
| 3 | Tenant checks: classes, `ember.commands` with `orgMemberUsers`, the field filter on every model, Stripe ids system-only, system's credential refusals, the member read at O, `set-active`'s checks | ≈ 1,100 | the acceptance criterion (another org's row refused), a reparent refused, a removed member refused, a session pointed at another org refused, an org's Stripe id refused |
| 4 | `ctx.authAdmin`: reads by class with the public filter, writes with the job-derived id and the `retry` loop | ≈ 800 | routed reads and writes, a system-only model refused to org authority, no secret in any result, `Unavailable`, the `authAdmin` allowlist entry |
| 5a | Session events, the app shard: the wire format, the inbox, `_ember_auth_sev` by source, `_ember_auth_resyncs`, timer, `sevResync` and the audit as asked, `userGone`, the lineage reset, `ember auth events skip --kind session`. Inert until 5b: no Auth object sends one, and the tables come with the first delivery | ≈ 1,300 | runtime workerd, over a scripted Auth object: ordering per user, a gap's resync, a restore's audit, a switch, a failing subscriber not holding others, a session deleted after an update, each queue noticing a restore on its own |
| 5b | Session events, the Auth object: `ember.replicate.events.session`, the journal with the row image, `sev` at conversion, the drain, the answers to `sevResync` and the audit, codegen's warning | ≈ 1,300 | end to end at N = 1 and N = 2, a random walk over both halves; the rows written per session write, with and without a subscriber |
| 6 | `ember.replicate.subscription`, triggers on `auth:subscription` | ≈ 600 | an org shard's trigger fires on a subscription update (the acceptance criterion) |
| 7 | The codemod | ≈ 600 | fixtures per pattern of §8 |
| 8 | The public docs and this note's "as built". contracts.md is not left for here: each slice that ships updates its "Auth commands" section in the same PR | docs | — |

The model lands with this note and stays in CI. Each slice that changes a rule it describes updates the model in the same PR.

## 16. Decisions

The owner delegated these design-level decisions to the manager, who recorded them on PR #468. Each is decided as proposed above, except point 8.

1. **The API's shape** (§2): decided as proposed.
2. **The `onComplete` payload** (§6.1): decided as proposed.
3. **`opts.key`** (§6.3), with the create's `rowId` from the same hash and a pending duplicate as a no-op: decided as proposed.
4. **The departures from auth-sharding.md §10.1** (§4.2, §4.3): the alarm computes a keyed command's target; a root create is homed on a random shard; create-then-reference's 60 s counts from the first `retry` (changed in slice 2's review: point 23); a keyed command is redirected through the source, with the binding's `bid` and D's compare-and-set. Decided as proposed.
5. **D's conflict answer gains `state`** (§6.2), with no owner field: decided as proposed.
6. **The authority classes and their config** (§7.1): decided as proposed.
7. **The model and field lists for non-system sources** (§7.3), including the field filter on every model, Stripe ids system-only, org authority over sessions only to clear, and `set-active`'s checks on every source: decided as proposed.
8. **Another tenant's row answers `NotFound`, whether or not it exists** (§7.2). **Changed from the proposal**, which answered `CommandRefused` for a row that exists: other tenants' rows stay fully hidden. `CommandRefused` stays for what a source may not do whatever exists.
9. **`CommandNotRoutable` at N = 1 as a dev-time warning** (§4.2): decided as proposed.
10. **Session event kinds**: create and delete by default, update opt-in, a kind not delivered not journaled (§9.1). Decided as proposed.
11. **Session events at N = 1 on the per-target inbox path** (§9.5): decided as proposed.
12. **Subscription replication for org-referenced subscriptions only** in v1 (§10): decided as proposed.
13. **The allowlist entries `authCommands` and `authAdmin`**, counted at every N, and the PLAN D16 amendment (§11): decided as proposed. The amendment goes into PLAN.md with slice 1, where the first entry lands.
14. **`ctx.authAdmin`'s deadline and surface** (§11): decided as proposed.
15. **The custom component mutation** (§8 row 17): reported by the codemod, as proposed. Auth-side custom command handlers are not part of v1.
16. **`seen` retained 31 days and `data` capped at 64 KiB** (§5.2, §4.1): decided as proposed.
17. **`ember.commands.orgMemberUsers`, off by default** (§7.1): decided as proposed.
18. **What a system source may not write** (§7.3): decided as proposed, then tightened in slice 1's review (PR #477): an allowlist of nine models, enforced in the Auth DO, instead of a list of refused ones (§7.1).
19. **Session events' `to` on immutable fields only, and `_ember_auth_sev` keyed by the exact source** (§9.1, §9.3): decided as proposed.

Decided by the manager after the review of the redirect protocol on PR #468:

20. **Progress under a moving key** (§4.3): D answers `retry` while the failed binding is still its entry; a command's backoff stays with it across redirects and moves; after N = 8 validated re-resolutions D caches the terminal `KeyUnstable`.
21. **An age cutoff** (§5.2): every command carries its issuance time, and every target refuses one older than 24 days (the 31-day retention minus a 7-day margin) that it has no `seen` entry for, with the terminal `CommandExpired`, never applied.
22. **Independent Auth-shard restores are not supported** (§5.5): "at most one effect" holds only without them. Supporting them needs a coordinated recovery or a command fence, a follow-up for #332.

Decided by the manager after slice 2's review on PR #485:

23. **Create-then-reference's wait** (§4.2) starts at the first `unknown`, never at another `retry`. As built, and approved, it also does not start while the app shard's own earlier create of that user is unanswered, since that create's backoff can outlast the wait.
24. **An update never gives a row an owner on another shard** (§4.2): `CommandNotRoutable`, in the mutation or against the stored row.
25. **More than 8 answers of other shards** count towards `HookFailed` (§4.4). **A user's delete is flushed** to the referencing shards after the commit, best effort (§4.4). **A refused key is tried again** for about a second on D itself too (§6.2).

Made in slice 3 and confirmed by the manager on PR #487, whose security review added `username`, the limits on `userId`, and points 29 and 30:

26. **What §7 left open** (§7.2 "As built"): the authority as part of the search; the fields a `where` may name and a result shows org authority; the hooks' limit, and no new user for a membership; the active team that goes with its organization; integer ids by their canonical text only; `count: 0` for another tenant's `deleteMany`.
27. **System-only fields added** (§7.3): `phoneNumber`, `phoneNumberVerified`, `username`, `stripeScheduleId`. **A subscription is created by a system source only**: §7.3 said so and §8's row 13 said otherwise.
28. **The runtime checks the source's name against the shard's own id** before it sends (§7.1).
29. **A `teamMember` row is never moved**, by any source, nor is a `team` row to another organization (#605; a trigger holds that for every other writer), and a command keeps its `membershipKey` and the team's `memberCount` (§7.2).
30. **An RPC of its own for tenant sources**, so an older Auth DO holds their commands instead of refusing them (§7.2).

Decided by the manager for slice 4:

31. **The read surface is §11's**, without `join` or `updateMany`; secret fields are never returned, nor accepted in `where`, `sortBy` or `select`; `session` and the credential models stay system-only, a user's own included, and the refusal says where to run the action; `limit` has a default and a maximum, refused beyond.
32. **A `member` delete does not cascade** (§7.2): the docs give the two commands, as a security instruction.

Made in slice 4 (§11 "As built"), for the review of its PR:

33. **The ordinal per model, operation and `where`** (after the security review; a create's per model, with `CommandKeyReused` for other data), and **the workpool item or workflow step in place of the job**, whose attempts are jobs of their own.
34. **`verification.identifier` and `oauthRefreshToken.rotationReplayResponse` are hidden fields.**
35. **After the security review:** `CommandKeyReused` for commands too, thrown by the mutation while the first is pending; no command looks a row up by a hidden field, from a system source either; `subscription` is system-only with integer ids.

Made in slice 5, confirmed by the manager:

36. **Session events in a queue, a mark, an epoch and an inbox of their own** (§9.3), instead of a kind `session` in profile sync's tables. The order per pair, the lineage's rules and the ordering contract are unchanged.
37. **Slice 5 in two halves** (§15), the app shard's first.
38. **No order between a user's profile row and their session events** (§9.1), said in the public docs.

Made in slice 5b (§9.2 "As built"), for the review of its PR:

39. **A `to` that fails stops the conversion** of its Auth object instead of passing the event over.
40. **Client-chosen strings are cut**, unparsable dates are 0, and an update that shows nothing new is no event.
41. **No event for the sessions that existed before the subscription.** An app that needs them reads them once, with `ctx.authAdmin.session` on a system shard.
42. **A `tip` goes with a newer epoch only** (§9.3), never on a timer, and an acceptance of half-saved data owes both audits.

Made in slice 6, confirmed by the manager (§10):

43. **`ember.replicate.subscription`**, next to the other copied models, instead of `ember.replicate.events.subscription: { replicate: true }`, and no `fn`: `defineTriggers` is the one way to react.
44. **The journal's trigger decides whose a subscription is**, instead of the conversion: a user's costs no row. The organization's insert picks up the subscriptions older than it, and its delete takes them away.
45. **Integer ids are refused at codegen** with `ember.replicate.subscription`.
46. **The Stripe ids are copied**, and the public docs name them.
47. **An import refuses a user and an organization of one id** while subscriptions are copied; not the trigger, which would refuse a sign-up's write.
48. **A resync of every organization includes the shards of organizations deleted since** (the admin's `all` too): their snapshot is empty.

## 17. Open risks

- **The authority TOCTOU** (§7.2): one command already admitted can pass a concurrent membership removal when H ≠ O. The same holds for `set-active`'s checks: a session can be pointed at an org the user was removed from after the read, as with Better Auth's own `set-active` at N > 1.
- **What a source can still learn.**
  - *While an Auth shard is down*, whether another tenant's row exists: a command that finds the row waits for the shard (`retry`) where one that finds none answers `NotFound`, and the shard sending it sees which. This needs no opt-in for an organization by `slug` and a subscription by `stripeSubscriptionId`, from an organization's shard: the key's directory shard redirects to a holder that does not answer. With `ember.commands.orgMemberUsers`, also for a user by `id` (its home asks the organization's shard for the member row only if the user exists) or by `email`; with `userShard`, for a user by a directory key. Accepted: hiding it would cost every command an extra round trip. `KeyUnstable` tells the same of a key.
  - *Whether a user id exists*, by creating a member with it (`USER_NOT_FOUND`). The ids are random. With `orgMemberUsers` at N > 1, probably also by the time a `NotFound` takes (not measured): an existing user costs one more call between Auth shards, the member read.
- **A member create hands over the user's public profile** (§8 pattern 10): the new member's `user` row (its public fields) is replicated to `org:X` as `auth:user`, without `orgMemberUsers`. An app that lets a request choose the `userId` must check it; an invitation the user accepts is the usual way.
- **`orgMemberUsers` when on** (§7.1): an org shard reaches any user's row through a member create. The option documents it; Ember cannot close it while org authority creates members.
- **`ctx.authAdmin` without an id** (§11): an action not run by a job, with no key, that gets `Unavailable` after its write committed and calls again writes twice.
- **`ctx.authAdmin` in an action any caller can place** (§11): with no `shard:`, a caller names `global:main` and the action has the system's authority. The same holds for a mutation with `ctx.authCommands`. The same again for an HTTP route without a `shard`, and, for one organization at a time, for a plain `shard: "org"`, whose key the caller picks. contracts.md says to take the shard from the identity (`fromAuth`), check access or be internal.
- **`CommandExpired` after 24 days** (§5.2): a command not delivered within 24 days is never applied, and a re-send after its results expired learns only that it may have applied.
- **Independent Auth-shard restores** (§5.5): restoring D or a holder alone can apply a keyed command twice. Not supported today; a follow-up for #332.
- **`KeyUnstable`** (§4.3): a keyed command fails after its key moved eight times while it was in flight.
- **A failing `retry` holds its pair** (§4.3): a member create waiting for its user, for as long as the user's own create is unanswered and 60 s more, delays that pair's later commands from the same app shard. So does a keyed command whose key is moving, until D's entry is active again.
- **Erased commands' late calls** after an app-shard restore (§5.5) land in the Auth shard's timeline. This is the same as any external effect of erased work.
- **A subscriber that kills the isolate** (§9.3) is contained, but its first kill takes back the turn it happened in: subscribers already run in that turn run again, as a rolled-back transaction's do.
- **The journal's cost on H**: one more trigger on `session` writes, one `_ember_auth_user_sev` row per event and target (auth-sharding.md §10.1's cost, unchanged). Slice 5 measures it.
- **Subscription replication's first resync** (§10): turning it on resyncs every organization once, every copied table of each, not the subscriptions alone.
- **The model is a model** (§14): it checks the rules with small bounds, not the code. Each slice's workerd tests check the code against the same cases.
