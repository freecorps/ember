# Auth commands and Auth triggers (#235)

Status: **Proposed**, waiting for the owner's decisions in §16. This is design only. The code comes in the slices of §15, once the owner has approved the design.

Issue #235 (L15, epic #255, roadmap #256). This note builds on [`auth-sharding.md`](auth-sharding.md) (#217, accepted), on c5c's profile sync as built (§Appendix C there) and on #396's outbox lineage as built (#462). It refines that note's §10.1 sketch. Where it departs from that sketch, the departure is listed in §16. Code is cited at ce9c5327 as `path:line`.

The protocol is checked by an exhaustive model in `packages/auth/test/commands-model/` (§14), which runs in CI's `test (auth models)` row.

## 1. Summary

**Commands, shard → Auth.**
- A mutation calls `ctx.authCommands.<model>.<op>(…)`. That writes a row to `_ember_auth_commands` in the mutation's own transaction and returns the command's id, drawn at insert.
- The Shard alarm sends the rows **per (app shard, Auth shard) pair**, as a FIFO. It never parks: retries back off up to 5 minutes, and a pair whose head has failed for 10 minutes is reported. This is c2's queue discipline, reused; c2's tables are not (§4.5).
- On the Auth shard, `applyCommands(source, batch)` runs each command in its own transaction, through Better Auth's adapter, with hooks and the replica journal. The command's effect and a **seen entry** `(source, id) → result` commit together.
- A re-sent command finds its seen entry and gets the stored result back without running again. Dedup is by id, not by a sequence mark, so a restore of the app shard cannot make the Auth shard drop a new command (§5.3).
- Results come back in the RPC's answer. The app shard records them in one transaction: it deletes each answered row and schedules its `onComplete`.
- A command addressed by a directory key (email, slug, Stripe id) goes first to the key's directory shard D. If the row lives elsewhere, D answers `redirect` with the holder and its binding's `bid`, and the app shard moves the row, with the same id, to the holder's pair. The holder applies it only under that `bid`; a key that moved meanwhile sends the row back to D, which re-resolves it only by a compare-and-set on its cached redirect, so at most one holder ever applies it (§4.3).
- A uniqueness conflict is a result (`ok: false`), reported only when the directory's entry is **active** (§6.2). A permanent failure is written only after `seen` is checked again in its own transaction, so a command never reports its own effect as a failure (§4.4).

**Tenant isolation.** The Auth shard checks each command against the source shard's name and its own stored rows, inside the command's transaction (§7):
- an org shard `org:X` may write only X's org-tier rows, and only the fields Better Auth accepts as input (no Stripe id: those are system-only);
- it may write a user's row only if the app opts in (`ember.commands.orgMemberUsers`), and then only while O's own member rows hold that user in X. Without the opt-in it may not: org authority can create members, so it could make any user a member of X and then write that user's row;
- a session's new active org or team passes Better Auth's `set-active` checks, read at the org's home O. Org authority may only clear it. The JWT's `org` claim comes from that field, so it is a tenant boundary;
- `global:main`, and any shard kind the app lists as system, may write any row a command can write, except credential rows (accounts, verifications, two-factor secrets, JWKS).

**Triggers, Auth → shards.**
- **`session` events** travel on c5c's per-target drain and the app shard's per-user inbox. They are applied in commit order per user (`sev`). A gap is closed by an automatic resync, and an app-shard restore by the audit. Nothing parks. #396's epoch resets every user on a switch (§9).
- **`subscription` changes** with `replicate: true` join the org replica set, from the org's home O. Their app triggers fire in the org shard like any replica table's (§10).

**`ctx.authAdmin`**, in actions only, is a routed RPC with a 2 s deadline. Its reads and writes follow the same authority classes as a command, its reads pass the public filter, and secrets never leave the Auth shard. It fails with `Unavailable` (§11).

## 2. Public surface (proposed; each name is an approval point, §16)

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
| `ember.replicate.events` in `auth.config.ts` | | `{ session?: { to, fn, kinds? }, subscription?: { to?, fn?, replicate?: true } }` | §9, §10 |
| `ember.commands` in `auth.config.ts` | | `{ system?: string[]; userShard?: string; orgMemberUsers?: boolean }` | §7.1. `global` is always a system kind. `orgMemberUsers` is off by default. |
| `CommandNotRoutable` | `EmberError` code | thrown at insert | §4.2. Thrown at N > 1. At N = 1 it is a dev-time warning (auth-sharding.md §10.1, Q9) |
| `CommandRefused` and the other result codes | the `error.code` of a result | — | §6.1 |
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

`_ember_auth_commands(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, target INTEGER NULL, key_kind TEXT NULL, key TEXT NULL, model TEXT, op TEXT, where TEXT, data TEXT, on_complete TEXT NULL, created_at INTEGER, attempts INTEGER, next_at INTEGER, retry_since INTEGER NULL, bid INTEGER NULL, not_held INTEGER NULL)` is written on the app shard, in the mutation's transaction.
- `id` is 128 random bits, or the hash of `opts.key` (§6.3). A create's `rowId` is drawn with it, from the same hash when there is a key.
- `target` is the Auth shard, or NULL until the alarm resolves a directory key (§4.2).
- `retry_since` is when the command first got `retry` (§4.2's create-then-reference wait). `bid` and `not_held` carry a redirect's binding and a `notHeld` answer's (§4.3).
- The insert schedules the alarm; the mutation's commit makes the row durable with the app's own writes. A rolled-back mutation leaves no command.
- The table is internal (`_ember_*`): hidden from the Data Browser and ignored by replication, like every `_ember_*` table.
- The insert counts in the mutation's `rowsWritten` and `bytesWritten`. A command's `data` is capped at 64 KiB.

### 4.2 The target

At N = 1 every command targets shard 0. At N > 1 the target comes from the command's own fields, in this order. This is auth-sharding.md §4.1's owner rule.
1. **A tagged id** in `where` (`id = …`), or a create's placement field (`organizationId`, `referenceId` or `userId` in `data`; `teamId` for a `teamMember`, whose team's id carries O's tag). The target is the tag's shard, fixed at insert.
2. **A root create** (`user.create`, `organization.create`). Its `rowId` is drawn at insert, with a random bucket, so its home is a random shard, fixed at insert. The directory key (email, slug) is reserved from there by §5.2's remote path.
3. **A directory key** in `where` (`user` by `email`, `organization` by `slug`, `subscription` by `stripeSubscriptionId`, `user` by `stripeCustomerId`). The row stores the key, and the alarm computes `D(key)` before the first send. That needs `K_place`'s HMAC, which is async WebCrypto, so it cannot run in the synchronous mutation. The target is fixed the first time it is computed, in the alarm's transaction that records it.
4. **Anything else** (`where role = "x"`, `deleteMany member where createdAt < …`, a `where` with two clauses that name two owners) throws `CommandNotRoutable` at insert at N > 1. At N = 1 it is a dev-time warning and the command runs.

**Departure from §10.1.** §10.1 fixed rule 3's target at insert as "a pure function of the key". It is a pure function, but an async one. §10.1 also homed a command-created user at `D(email)`. Rule 2 homes it on a random shard instead. Such a user pays one redirect on keyed sign-ins, the same three calls A18's pad already costs every sign-in at N > 1 (c4a-11). The alternative is a synchronous HMAC in JavaScript on the app shard, which would put `K_place` in app-shard code. Approval point 4.

**Create, then reference** (auth-sharding.md §10.1, kept). A mutation that creates a user, then a member naming its `rowId`, sends two commands to two targets.
- If the member create arrives first, O does not find the user by its tag on its home. It answers `retry` for up to 60 s, measured from the command's first `retry`: the alarm sets the row's `retry_since` in the transaction that records that answer, and sends it with every later try.
- After 60 s the result is `ok: false`, `USER_NOT_FOUND`.
- Counting from `created_at` instead would fail a command on its first try whenever its pair had been backed off, or held by a stuck head, for a minute: the user's create might not even have been sent yet.
- While O answers `retry`, its pair's later commands wait behind it: the pair is a FIFO.

### 4.3 Delivery

The Shard alarm, per pair:
- **Send.** It sends the pair's first `batch` rows, 32 by default, in `seq` order, as `applyCommands(source, rows)` on that Auth shard through `authStub`. `source` is the app shard's name, which the runtime takes from the Durable Object's own name, not from app code. One call per pair is outstanding. A call past its 10 s timeout is treated as failed, and the same rows are sent again: two calls for one row can then be in flight.
- **Record.** The answer is one result per command, up to the first `retry`. It is recorded in **one** transaction:
  - each result, `ok: true` or `ok: false`, deletes its row and schedules the row's `onComplete` with the result;
  - each `redirect { holder, bid }` moves its row to the holder's pair with that `bid`: same `id`, a new `seq`, so the row goes behind that pair's rows;
  - each `notHeld` moves its row back to D's pair the same way, with `not_held` set to the `bid` that failed;
  - the first `retry` stops the batch, and that row and the rows after it stay as they are, so the FIFO is kept.
  An answer to a call the alarm no longer waits on, because it timed out, is dropped. The rows it answered are sent again and deduped (§5).
- **Backoff and report.** A failed call or a `retry` backs the pair off: 1 s, doubling, capped at 5 minutes. The pair is never parked. A pair whose head has failed for 10 minutes is reported on the status page as `stuckAuthCommands { target, since, head, error }`. The app's other pairs are not delayed.
- **Redirect.** It comes only from a directory shard D answering for a key it does not hold locally:
  - **D's answer names the binding.** D answers `redirect { holder, bid }` from its active entry, where `bid` is the binding's id (auth-sharding.md §5.2 binds with bid = r, the reservation's request id, which is never reused). D writes the redirect to `seen` like any result, so a re-send gets the same answer.
  - **The holder applies only under that `bid`.** In the command's transaction it checks that it still holds the key under that binding. If the key changed, the row was deleted, or the key was bound again under another `bid` between D's answer and the delivery, it answers `notHeld`. A `notHeld` is not cached, so a later delivery is checked against the binding again.
  - **D re-resolves by compare-and-set.** A row sent back by `notHeld` carries the `bid` that failed. D re-resolves it only if its cached redirect still names that `bid`: in one transaction it replaces the cache with a redirect to the current binding, or with `NotFound`. Otherwise its cache is already newer, and it answers the cached redirect. So the cache moves past a holder only once that holder can never apply the command (bids are never reused), and at most one holder ever applies it.
  - **A pending entry answers `retry`.** While the key is moving (D's entry pending), D answers `retry`, which is not cached, ends the batch and backs the pair off like any `retry`.
  - Model C's `move` and `moveRestore` jobs check this (§14.1). Caching `notHeld` at the holder instead would bounce the row for ever once the key came back to that holder under a new binding. Re-resolving without the compare-and-set lets a stale `notHeld`, from a restored app shard, redirect a command that another holder already applied (seed `redirectNoCas`).

Ordering is per (source shard, target Auth shard) (§10.1, kept). Two commands from one mutation that go to two Auth shards apply independently. A keyed command and an id-addressed command about the same row, from the same source, are ordered only once both are on the holder's pair.

### 4.4 Applying on the Auth shard

`applyCommands(source, batch)` runs the commands one at a time, in order. For each command:
1. **Prepare, outside any transaction.** It looks up `(source, id)` in `_ember_auth_cmd_seen`; if present, it answers the stored result and moves on. Otherwise it runs the command's awaits: the authority read for user rows (§7.2), and the remote work c3b's re-run wrapper does outside the transaction (reservations, `refAdd`, point reads on other shards).
2. **Commit, one transaction.** It looks up `seen` again, since another call carrying the same rows may have committed meanwhile. It checks authority and fields against the stored row (§7), applies the effect through the adapter (Better Auth's `databaseHooks`, the replica journal, the directory bindings, the outbox rows), and writes `seen(source, id, result, at)`.
3. **A transient failure** (a reservation not settled, a remote shard down, `AUTH_BUSY`, a `create then reference` wait) answers `retry` and ends the batch.
4. **A permanent failure** (conflict, not found, refused, validation, not routable) is written as the result in `seen`, in a transaction of its own that first checks `seen` again, and the batch goes on. If another call carrying the same row committed the command's effect meanwhile (a re-send after a timeout), that stored result is answered instead. Without this, a command could report its own effect as a conflict, a refusal or `NotFound`. Seed `failNoRecheck`, in models C and U (§14).

**No deferred cross-shard writes.** Inside a transaction, c3b defers a write to another shard until after the local commit, and nothing makes the deferred write durable (§4.2 there). A command never relies on one. A command whose effect needs a remote write inside its transaction fails with `CommandNotRoutable`, a permanent result. The router's write-first need (D-77: an `account` linked across shards) cannot come from a command: account creates are refused (§7.3).

### 4.5 Why not reuse an existing channel

- **c2's Auth ⇄ Auth queues.** Their receiver mark is `_ember_auth_queue_in(source INTEGER)`: a per-source sequence number, keyed by an Auth shard index. App shards are named, not numbered. A sequence mark is also the wrong dedup here: §5.3 shows why.
- **The replication primitive** (`replication.ts`). It targets Shards, not the Auth DO, and it parks.
- **The Auth outbox** (`auth-outbox.ts`). It is Auth-side (Auth → app), and at N = 1 it parks after 10 attempts.
- **What is reused:** c2's discipline (never park, capped backoff, `stuck*` report), the adapter's router and re-run wrapper, the directory, c5c's drain and inbox for triggers.

## 5. Exactly once

### 5.1 The rule

A command's effect is applied at most once, across every Auth shard and every crash, because:
- every send of a command carries the id drawn at insert;
- the target applies it only in a transaction that also writes `seen(source, id)`, after checking `seen` inside that transaction;
- a redirect keeps the id. The redirecting shard (D) applies nothing, so the id's one effect can only be on the holder.

It is applied at least once, because the app shard deletes the row only in the transaction that records its result, and re-sends it until then.

### 5.2 Retention

`seen` rows are kept 31 days after their last write. That is the platform's 30-day point-in-time recovery window plus a day, so a restored app shard's re-sends of rows it already had answered are still deduped.

A re-send more than 31 days after the command was applied runs it again. That needs a command whose answer never reached its app shard for 31 days: a lost answer, then a target down for that long.
- An update would re-apply its values over any later change to those fields.
- A delete would find nothing.
- A create would conflict with the row it made.

`onComplete` would see that second result. §17 lists it as a risk.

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
- **#332.** Existing environments cannot move to N > 1. The protocol runs unchanged at N = 1, with every target 0 and no directory, so nothing here waits for #332.

## 6. Results

### 6.1 `onComplete`

The payload is `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`:
- `result`: the row after the command, its public fields only (as `plainUser` filters: no `password`, `twoFactorSecret`, `backupCodes`, no `returned: false` field, no `hiddenUserFields`), or `{ count }` for `deleteMany`;
- `error.code`: Better Auth's code where it has one (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, `USER_NOT_FOUND`, …), else Ember's: `NotFound`, `CommandRefused` (§7), `CommandNotRoutable`, `ValidationError`, `CommandUnsupported` (§7.3, #408).

`onComplete` runs as an internal mutation in the source shard, scheduled in the transaction that records the result, so it runs at most once per result recorded. A command without `onComplete` is fire-and-forget: its failures are logged (`AuthCommandFailed`, with its code) and counted on the status page.

### 6.2 Uniqueness conflicts

The directory decides them (auth-sharding.md §5.2).
- A create, or a key change, by command runs the reservation like any request. Its result is `conflict` only when D's entry for the key is **active**, held by another owner.
- A pending entry is not a result: the command answers `retry`. Otherwise a command whose own earlier try crashed after its grant would see its own pending entry, for up to 30 s, and report `USER_ALREADY_EXISTS` for the row it is creating. The model's seed `pendingIsConflict` shows this (§14).
- **This changes c2's conflict answer**, which today carries no state; a request that gets it twice answers the conflict error (§5.2 step 5 there). The answer gains `state: "pending" | "active"`. Requests keep today's behavior, and commands read the state. Approval point 5.
- **A command's own active entry.** A re-sent call can prepare while the first call commits. Its reservation then finds the entry active, and the holder is the command's own row. The answer does not need to name the owner. The effect, its binding and its `seen` row commit in one transaction on the command's home, and an entry turns active only after that binding exists, through the confirm the commit queues or through D's check, which reads the binding. So when the active entry is the command's own, the failure's transaction (§4.4 step 4) always finds the command's `seen` row and answers `ok`. Model U's `resend` job runs two tries of one command at once. Its seed `failNoRecheck` reports the false conflict.

### 6.3 `opts.key`

A key replaces the random id with `sha256(source ‖ key)`, so an app that issues "the same" command twice (two mutations, a mutation re-run after the app's own restore) gets one effect and the first result. A key reused for a different command is answered with the first command's result.
- **A create's `rowId`** also comes from that hash (its tag's bucket too), so both issues name the same row, and a later command in the second mutation that names `rowId` reaches the row the first one created.
- **A duplicate still pending.** If the table already holds a row with that id, the insert is a no-op that returns the same `{ id, rowId }`. Once the first row has been answered and deleted, the second insert is a new row with the same id, and the Auth side answers it from `seen`.

Approval point 3.

## 7. Tenant isolation

### 7.1 Authority classes

The Auth shard derives the source's class from its name and the config:

| Class | Source | May write |
|---|---|---|
| system | `global:main`, or a shard of a kind listed in `ember.commands.system` | any row a command can write (§7.3), never a credential row; a session's new active org or team still passes `set-active`'s checks (§7.2) |
| org | `<kind>:X` with `kind` = `ember.replicate.organization.shard` (default `org`) | X's org-tier rows (§7.2), through §7.3's field filter; sessions whose stored `activeOrganizationId` is X: delete, or clear that field (with `activeTeamId`), never set it; with `ember.commands.orgMemberUsers`, the user rows of X's members (§7.2) |
| user | `<kind>:U` with `kind` = `ember.commands.userShard` | U's user row (§7.3's fields), U's sessions (delete; `activeOrganizationId`/`activeTeamId` update through `set-active`'s checks) |
| none | any other shard | nothing: every command answers `CommandRefused` |

**`ember.commands.orgMemberUsers`** (off by default) gives org authority over the user rows of X's members. Its consequence, which the option's documentation states: org authority may create member rows of X (§8 pattern 10), so with the option on, an org shard can make any user a member of X and then write that user's row. An app turns it on only if it trusts every org shard's code with every user's profile fields. The alternative keeps org authority over member users and refuses member creates from org authority instead: members then come only from invitations the user accepts, or from a system source. That breaks pattern 10 from org shards. Approval point 17.

Trust boundary: app code runs in the same Worker as the runtime and holds `env`, so it could reach the Auth DO directly. The check therefore guards against app logic acting on an untrusted id, such as a mutation on `org:X` that passes along a member id from its arguments. It does not guard against malicious app code. That threat is not in Ember's model, and the issue does not ask for it.

### 7.2 What the Auth side checks, and against what

Each check runs on the target, against **authoritative** rows (A11), never against the command's own claims:
- **Org-tier rows** (organization, member, invitation, team, teamMember, organizationRole, org-referenced subscription), from org authority over X:
  - checked in the command's transaction, against the **stored** row: its `organizationId` (`referenceId` for a subscription; its own `id` for the organization) must be X;
  - a `teamMember` row has no `organizationId`. Its org is its team's: the check resolves `team.organizationId` on O, by the row's `teamId` (a create's `teamId`), which also routes it (§4.2 rule 1);
  - an update must not change that field to another value (no reparenting);
  - a create's `data` must carry X;
  - a row that does not exist answers `NotFound`, and one that exists in another org answers `CommandRefused` (approval point 8: `NotFound` for both would hide other tenants' rows entirely);
  - these rows all live on X's home O, so the check is local to O.
- **A user row** from org authority over X, only with `ember.commands.orgMemberUsers` (§7.1); without it the command answers `CommandRefused`. The user must be a member of X, read from **O's own member rows**, never from the membership mirror on H (auth-sharding.md §6.4), which can lag a removal by the outbox delay.
  - When H = O, the read is in the command's transaction.
  - Otherwise it is a remote point read by X's tag. H makes it outside any transaction, in the prepare step, after the command committed at its source.
  - Residual: a removal at O that commits between that read and H's write lets one in-flight command through, the one already admitted. Closing it would need a lock across two shards. §17 lists it.
  - If O is down, the command answers `retry`. It is never authorized from a stale copy.
- **Sessions**, checked on H against the stored session row: its `userId`, for user authority, or its `activeOrganizationId`, for org authority. Org authority may only clear `activeOrganizationId` (and `activeTeamId` with it).
- **`set-active`'s checks**, for every source, system included. A session's `activeOrganizationId` becomes the JWT's `org` claim (`packages/auth/src/options.ts:360-366`), which app functions read as tenant access, so a command may set it only where Better Auth's `/organization/set-active` would:
  - a non-null new `activeOrganizationId` needs the member row of (the session's `userId`, the new org), read at O, the new org's home, by the org's tag, exactly as `set-active` reads it (auth-sharding.md §6.4: "The mirror is not authoritative for access"). The read is made like the user-row check above: outside the transaction, in the prepare step, after the command committed at its source, with the same residual;
  - a non-null new `activeTeamId` needs a team of that org (its `organizationId`, read at O) and a `teamMember` row of the user in that team, read with it, as `/organization/set-active-team` checks;
  - otherwise the command answers `CommandRefused`.
- **System**: no row check, except `set-active`'s.

At N = 1, the same checks run on the one shard, the member read inside the transaction.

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
- **Stripe ids are system-only**, whatever their `input` flag: `stripeCustomerId` on user and organization, and the subscription's `stripeCustomerId` and `stripeSubscriptionId`. A Stripe id names a payment account.
- Never writable from a non-system source: the user's `email`, `emailVerified`, `role`, `banned`, `banReason` and `banExpires`. A `user.create` and an `organization.create` need system authority.
- **What a system source may not write.** A system source may also create users and organizations. It may never create, update or delete `account`, `verification`, `twoFactor` or `jwks` rows, and it may never create sessions. These rows carry credentials (password hashes, provider tokens, secrets, keys) or the link between a user and a provider identity, and Better Auth's endpoints write them. An `account` written by command would also link an identity to a user outside the link registry #408 plans. Approval point 18.
- Approval point 7.

**#408.** At N > 1, `ssoProvider` delete and any update of its identity (`issuer`, `domain`, `providerId`) answer `CommandUnsupported`, whatever the source class, exactly as `/sso/delete-provider` and `/sso/update-provider` are refused today (c5b5). `account` `deleteMany where providerId = …` has no single owner and is `CommandNotRoutable`. A command opens no path around #408.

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
| 13 | `create team` or `subscription` (org-referenced) | O | org (a subscription without Stripe ids), or system | rewritten |
| 14 | `deleteOne member where id` | O | org | rewritten |
| 15 | `deleteMany session where userId` | H, by the placement field | user; or org, which deletes only sessions whose active org is X (§7.1); or system | rewritten |
| 16 | `deleteMany invitation where organizationId` | O | org | rewritten |
| 17 | a custom component mutation (an app function inside the Better Auth component, e.g. a multi-row write) | — | — | reported: its body runs inside Convex's component and has no Auth-side counterpart; the app ports it as commands or as an Auth hook. Approval point 15 |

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

**`to` reads immutable fields only.** It receives `{ id, userId, createdAt }`, not the whole session, so every event of one session goes to one target. A `to` that read `activeOrganizationId` would send a session's update to one shard and its delete to another, with nothing ordering them. Approval point 19.

`kinds` defaults to create and delete. Updates are opt-in, because a session slides on most requests. A kind not in `kinds` is not journaled at all, so it takes no `sev` and leaves no gap: with updates off, a `set-active` is not an event. Approval point 10.

### 9.2 Production on H

- **The journal.** A SQLite trigger on `session`, in the same transaction as the write, journals each create and delete, and each update when `kinds` includes `update`. Each journal row holds the row's image: the new row for a create or an update, the old row for a delete, without the token. A deleted session has no current state for the conversion to read, and an updated one may have changed again by then. This is how the replica journal works today, so a write through any path is seen: endpoints, commands, cascades.
- **Conversion.** The drain converts journal rows into outbox rows in journal order. Per row it computes the target `to(image)`, increments `sev` for (user, target) and writes `_ember_auth_user_sev(userId, target, "session", sev, source, pseq)`, all in one transaction. A user deleted on H gets `userGone` to every target that has a `session` row for it (auth-sharding.md §10.1).
- **Why at conversion.** §10.1 wrote the counter in the event's own transaction. Here that transaction writes only the journal row, and the counter follows at conversion.
  - The journal's order is the commit order, so `sev` is the same, and a restore of H rewinds the journal and the counters together.
  - The reason is that `to` is app code, which a SQLite trigger cannot run.
  - A Better Auth hook could run it, but it would have to cover every write path: endpoints, `deleteMany` cascades, commands. The trigger sees every row by construction.

### 9.3 Delivery and apply on T

- **Delivery.** c5c's `drainTargets` delivers per target, never parked, under #396's lineage: the epoch in every delivery, announcements, the self-check.
- **The inbox.** The app shard records each delivery in `_ember_auth_inbox`, kind `session`, in a transaction that runs no app code.
- **Apply.** `_ember_auth_sev(userId, source, last)` holds the last `sev` applied. It is keyed by the exact source (`auth`, or `auth:<k>`), not by the source family as auth-sharding.md §10.1 wrote: a user's events come from its one home (users do not move in v1), and §9.4's switch must find exactly the rows of the source that switched. The runtime applies entry `last + 1` in the subscriber's transaction together with the new `last`, then the next entry if it is there. An entry after a gap waits in the user's inbox. A failing subscriber is retried with backoff for that user only. After 10 failures it is reported as `stuckSessionEvents` and kept until it succeeds or an operator runs `ember auth events skip --kind session`.
- **Gaps and restores** follow auth-sharding.md §10.1, unchanged:
  - after 10 minutes, a gap sends `sevResync(userId)` to H, which answers `sessionsResync` behind everything it queued;
  - after a restore of T, `sevAudit(target, marks with their epochs)` is answered with one resync per user with a row above the mark, or with **every** user H sent to T when the mark's epoch is not H's current one;
  - a resync applies only above `last`; `_ember_auth_resyncs` records it.

### 9.4 The lineage

#396 adds one rule for session events: **a switch to a newer epoch resets every user from that source**: every `_ember_auth_sev` row whose `source` is the shard that switched, and every user with a waiting `session` inbox entry from it, which may have no row yet:
- their `last` is set to "awaiting a resync";
- their waiting entries are dropped;
- a resync is requested at once.

The reason is that a restore or a rebuild of H restarts `sev` with the restored state, so the old `last` would refuse the new timeline's events, or mix two timelines' histories. The seed `switchKeepsSev` shows it (§14). Profile sync's switch (#462) already resets `uver` the same way.

### 9.5 At N = 1

The Auth DO uses the same path for session events: per-target drain, inbox, `sev`. Today's global FIFO outbox parks after 10 attempts, which would break the ordering contract's "never parked". Approval point 11. Profile sync at N = 1 is unchanged.

### 9.6 The ordering contract (auth-sharding.md §15 row 21), restated

- For one user, session events reach a subscriber in the order they committed on the user's home.
- Events of different users are not ordered with each other.
- Each event reaches a subscriber at most once, deduplicated by `(userId, sev)`, and a delivery never parks.
- A `sessionsResync` replaces the events a restore of the app shard or a 10-minute gap lost. It comes after every event already delivered and before every later one.
- A user's last event is `userGone`.

**Residuals.**
- A lost inbox entry with no later event for that user is noticed only at the user's next event. The model's E-quiescent exempts it; E-final, which writes one more event per user, shows that the next event closes it.
- An Auth shard restored, outside Ember, to a point before its first row to T leaves nothing that names T (#396's residual 1). The model exempts that case.

## 10. Subscription changes (Auth → org shard)

`ember.replicate.events.subscription: { replicate: true }` adds `subscription` to the org replica set (auth-sharding.md §6.5).
- **What is replicated.** Org-referenced subscriptions only: those whose `referenceId` is an organization id. The journal conversion detects that by an organization row with that id on the shard. The source is the org's home O at N > 1, and the table is `auth:subscription` in `<kind>:<orgId>`.
- **App triggers.** Declared as `defineTriggers({ "auth:subscription": … })`, they fire on the replica's applier (contracts.md "Triggers"), once per row per catch-up, in the org shard. `fn`, if set, is a shorthand for that trigger.
- **Turning it on** changes the replica spec's version. That resyncs every org replica once, as any change to the replica set does today. Operator note.
- **User-referenced subscriptions** are not replicated in v1: they have no org shard. Approval point 12.

## 11. `ctx.authAdmin` in actions

- **The call.** `await ctx.authAdmin.<model>.<op>(…)` is a routed RPC from the action's shard to the target Auth shard. It uses the same target rules (§4.2), applied at call time, so a directory key is resolved in the call, and the same authority, with source = the action's shard.
- **Reads** (`findOne`, `findMany`, `count`) take a routable `where`. Scans are limited to auth-sharding.md §4.4's listed scatters. They follow §7.1's classes, as writes do:
  - **system** reads any model, except as below;
  - **org** authority over X reads X's org-tier rows, checked against the stored row as in §7.2 (a `findMany` is filtered to X's rows). With `orgMemberUsers` it also reads its members' user rows, under the same member read at O;
  - **user** authority over U reads U's user row;
  - `session`, `account`, `verification`, `twoFactor` and `jwks` reads are **system-only**;
  - **every result passes §6.1's public filter**, whatever the class. Secrets never leave the Auth shard, even for a system source: password hashes, session tokens, provider tokens (`accessToken`, `refreshToken`, `idToken`), two-factor secrets and backup codes, JWKS private keys, verification values, and every field marked `returned: false`.
- **Writes.** They run as a command applied synchronously: the same seen-set and the same checks. They return the result or throw it.
  - **The id.** It is `opts.key`'s hash when there is a key. Otherwise, in an action run by a job (a scheduled function, a workpool step), it is derived from (the job's id, the call's ordinal among the run's `ctx.authAdmin` writes), so a retried run re-sends the same ids and gets the first results. A run that makes a different call at the same ordinal gets the first call's result, the rule of a reused key (§6.3). Elsewhere it is random.
  - **A `retry` answer** (a pending reservation, a remote shard down, create-then-reference's wait) is re-sent by the call itself, after 100 ms and doubling, until the 2 s deadline. Then the call throws `Unavailable`. Nothing is queued: a command that answered `retry` applied nothing.
- **Errors.** A target that does not answer within 2 s, or is down, throws an `EmberError` with code `Unavailable`, and no retry is implied. The write may still have committed if its answer was lost: a re-run with the same id (a key, or the same job) gets its result, and a re-run without one writes again. A result `ok: false` throws an `EmberError` with its code.
- **Singleton guard** (PLAN D16). Every call this note adds to an Auth shard goes through `authStub` (`packages/auth/src/stub.ts`), which reports it to the runtime's count: the alarm's `applyCommands` sender, `sevResync`, `sevAudit` and `ctx.authAdmin`. An Auth shard is a singleton for the users and orgs it holds, at N = 1 (the Auth DO) and at N > 1 (the target's shard) alike, so the guard counts these calls at every N, under two new allowlist entries:
  - `authCommands`: `auth.applyCommands`, one call per pair per batch, "by design": a command is an Auth write, which has to reach its Auth shard;
  - `authAdmin`: `auth.<op>`, one per call, "by design", for the same reason.
  `sevResync` and `sevAudit` are recovery calls (a 10-minute gap, a restore), at 0 in the steady state the guard measures, and get no entry. **PLAN D16 amendment**: D16's list of what singletons serve by design gains "Auth commands from a mutation's alarm, and `ctx.authAdmin` from actions (#235)". Approval point 13.

## 12. Interactions with #396, #332 and #408

- **#396.**
  - Commands need no lineage (§5.3).
  - Session events take the lineage as profile sync does, plus the per-user reset (§9.4).
  - Subscription replication is c5b2's replica family, which has its own lineage (`replication.ts` resync).
- **#332.** Nothing depends on N > 1 for existing environments, or on an Auth restore path. N = 1 runs the same protocol. #332's planned pause, which moves an environment from N = 1 to N > 1, must drain every app shard's `_ember_auth_commands` first, or re-target its rows in place. A row's target is fixed at insert (rules 1 and 2) or at its first resolution (rule 3), and at N = 1 it is shard 0, which after the switch may no longer hold the row. #332's checklist gains that step.
- **#408.** No command reaches the SSO delete or the identity update at N > 1 (§7.3).

## 13. The codemod (`ember migrate convex`; code in slice 7)

| Input | Output |
|---|---|
| `await ctx.runMutation(components.betterAuth.adapter.create, { input: { model, data } })` | `ctx.authCommands.<model>.create(data)` |
| `… adapter.updateOne, { input: { model, where, update } }` | `ctx.authCommands.<model>.update(where, update)` |
| `… adapter.deleteOne, { input: { model, where } }` | `ctx.authCommands.<model>.delete(where)` |
| `… adapter.deleteMany, { input: { model, where }, paginationOpts }` | `ctx.authCommands.<model>.deleteMany(where)` |

- **What is reported** (findings of kind `manual`):
  - a call whose result is used: Convex returns the row, while a command returns `{ id }` and the row arrives in `onComplete`;
  - a `where` the codemod cannot prove routable (§4.2);
  - `updateMany` (no counterpart);
  - any call in an action: it should use `ctx.authAdmin`;
  - a custom component mutation (pattern 17);
  - a `model` that is a variable.
- A rewritten call loses `await`, since `ctx.authCommands` is synchronous, and gains a `// TODO(ember): onComplete` note when the old result was awaited but unused.

## 14. The model (`packages/auth/test/commands-model/`)

Four models over one BFS checker (`checker.ts`). Each runs in CI's `test (auth models)` row, through `bun run --cwd packages/auth test:model`, like the lineage model. Every state of each job is explored. Invariants are checked after each step. The final invariants are checked from every state by a deterministic completion with every fault off. Every seeded bug is caught.

The seven test files take about 65 s of wall time on the dev laptop, and about 205 s of CPU time in total.

### 14.1 Model C: command delivery (`commands.ts`)

**The setup.** One app shard S writes commands to Auth shards:
- A, a direct target;
- D, the directory shard of a key;
- H and G, the homes that may hold that key: the binding `(holder, bid)`, H's at first.

S sends per pair, as §4.3 describes. It waits on one call per pair, and a timed-out call is re-sent while the first may still run. Each Auth shard applies a delivered call in two steps per command: a prepare step outside any transaction, then a commit step in one transaction. Two appliers on one shard interleave at their awaits. After its await, a command may fail for good (§4.4 step 4); the model enables that exactly when the command's own effect already committed on that shard, the one case in which a permanent failure can contradict the command's own result. D redirects with the binding's `bid`, answers `retry` while the binding is pending, and re-resolves a `notHeld` by compare-and-set (§4.3).

**Faults.** An app-shard crash, an Auth-shard crash, a lost answer, a transient failure, a bookmark of S with a restore to it, anywhere, and the key's binding released (pending, then bound to the other home under a new `bid`, which is the system's own progress).

**Invariants.**
- **C-once** (every step): no command's effect is applied twice, over every shard and every timeline of S.
- **C-result** (every step): in S's current timeline, each `onComplete` ran at most once, with the result the effect recorded.
- **C-order** (every step): per pair, the commands of S's current timeline apply in `seq` order. Commands erased by a restore are exempt; that exemption is the residual of §5.5.
- **C-final** (from every state, completed): S's table and its jobs are empty, and every command of the current timeline was applied once and its `onComplete` ran once.

| Job | Script, bounds | States | Result |
|---|---|---|---|
| `exact` | two commands to A; batch 2; 4 sends; S crash, A crash, lost answer, transient failure, each once | 67,040 | every invariant holds |
| `restore` | two commands to A; batch 1; 4 sends; S restored anywhere; lost answer; A crash | 138,939 | every invariant holds |
| `redirect` | a keyed command (D → H), then one to A; batch 2; 4 sends; S crash, an Auth crash, lost answer | 452,686 | every invariant holds |
| `redirectRestore` | two keyed commands; batch 1; 4 sends; S restored anywhere; lost answer | 574,586 | every invariant holds |
| `move` | one keyed command; batch 1; 5 sends; the binding moves twice (H → G → H, each through pending); lost answer | 124,459 | every invariant holds |
| `moveRestore` | one keyed command; batch 1; 5 sends, one in flight; the binding moves twice; S restored anywhere | 39,079 | every invariant holds |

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
| `notHeld` answered from D's cache again (M2's loop) | `move` | the completion does not converge | the key released after D's redirect: the row bounces between D and H |
| a holder applying without checking the `bid` | `move` | C-once | G applies; the key comes back to H; a delayed delivery redirected under H's first `bid` applies again |
| D's redirect not cached | `moveRestore` | C-once | H applies, the key moves, S restored: D resolves the row afresh to G |
| D re-resolving without the compare-and-set | `moveRestore` | C-once | S restored with a row carrying H's old `notHeld` after G applied: D re-resolves it past G |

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

The reservation model (`../directory-model/`) checks the protocol itself at larger bounds. Slice 2 re-runs it with the state in the answer.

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
- `user:U` writes only U's rows, and a session's new active org has U as a member when the write commits, its new team being of that org with U in it;
- "a member when the write commits" exempts exactly §7.2's residual: a read of O's own rows after the command committed saw the membership, and the removal came after that read.

| Job | Commands | States | Result |
|---|---|---|---|
| `rows` | X updates mY; X moves mX to Y; X updates mX; X renames X; X sets X's `stripeCustomerId`; `global:main` updates mY and sets X's `stripeCustomerId` | 128 | I-tenant holds: X's own rows applied; Y's row, the reparent and the Stripe id refused |
| `members` | X creates member(X, W); X updates W; X creates member(Y, W); X adds U to tY | 52 | I-tenant holds: member(X, W) applied; W's row refused (no opt-in); member(Y, W) and U in tY refused |
| `sessions` | U points sU at X/tX, at Y, at X/tY; X clears sU, clears sW, points sU at Y; U's removal from X | 2,358 | I-tenant holds: only X/tX applied, and only while U is in X (or within the residual); X clears only sU |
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

### 14.5 What the models leave out

- **The Auth-side transaction is one step.** The models do not interleave Better Auth's adapter calls, its hooks or c3b's re-runs inside it. c3b's own tests cover the re-runs.
- **`onComplete`'s scheduler is not modeled.** C-final checks that the job was written; the scheduler's own exactly-once is the engine's.
- **The authority read of a removal is modeled; time is not.** Create-then-reference's 60 s wait is not modeled.
- **Model C's key moves between two homes**, under bids that are never reused. A key deleted for good (D answering `NotFound`) is a permanent result, which the model's `fail` covers.
- **Model U's permanent failure is the conflict.** Model C's `fail` stands for the others (refused, not found), which need the same re-check.
- **Model T's commands are given.** It checks one system-only field (`stripeCustomerId`) and the opt-in, not the whole of §7.3's field lists.
- **Model E has one target.** Multiple targets are per-target copies of the same machinery, and c5c's tests cover the drain across targets.

## 15. Slice plan

| # | Slice | Size (est. lines, code + tests) | Tests |
|---|---|---|---|
| 1 | `_ember_auth_commands`, `ctx.authCommands` (server: types, routability, ids, `opts.key` with its `rowId`), the Shard alarm's per-pair sender, `applyCommands` at N = 1 with `seen` and the permanent failure's re-check, `onComplete`, `stuckAuthCommands`, the `authCommands` allowlist entry | ≈ 1,850 | server unit (routability, ids, a pending duplicate key); runtime workerd: exactly once across an app-shard crash after commit and an Auth crash mid-batch (the acceptance criterion), a lost answer, a timeout's duplicate call, a re-send's failure after its own commit |
| 2 | N > 1 targets: tags (`teamId` for team members), root creates, `D(key)` at delivery, redirects with their `bid`, `notHeld` and D's compare-and-set, `retry` on a pending entry, the conflict state in D's answer, create-then-reference's wait from the first `retry`, #408's refusals | ≈ 1,650 | auth workerd at N = 4, a key moving under a redirected command; the reservation model (`directory-model`) re-run with the conflict state |
| 3 | Tenant checks: classes, `ember.commands` with `orgMemberUsers`, the field filter on every model, Stripe ids system-only, system's credential refusals, the member read at O, `set-active`'s checks | ≈ 1,100 | the acceptance criterion (another org's row refused), a reparent refused, a removed member refused, a session pointed at another org refused, an org's Stripe id refused |
| 4 | `ctx.authAdmin`: reads by class with the public filter, writes with the job-derived id and the `retry` loop | ≈ 800 | routed reads and writes, a system-only model refused to org authority, no secret in any result, `Unavailable`, the `authAdmin` allowlist entry |
| 5 | Session events: journal with the row image, `sev`, kind `session` in the drain and inbox, `_ember_auth_sev` by source, `_ember_auth_resyncs`, timer, `sevResync`, audit, `userGone`, the lineage reset, `ember auth events skip --kind session` | ≈ 2,000 | runtime workerd: ordering per user, a gap's resync, a restore's audit, a switch, a failing subscriber not holding others, a session deleted after an update |
| 6 | Subscription `replicate: true`, triggers on `auth:subscription` | ≈ 600 | an org shard's trigger fires on a subscription update (the acceptance criterion) |
| 7 | The codemod | ≈ 600 | fixtures per pattern of §8 |
| 8 | contracts.md, the public docs, this note's "as built" | docs | — |

The model lands with this note and stays in CI. Each slice that changes a rule it describes updates the model in the same PR.

## 16. Owner approval points

These are listed for the owner to decide. This note does not decide them.

1. **The API's shape** (§2): `ctx.authCommands.<model>.create(data, opts)`, `update(where, data, opts)`, `delete(where, opts)` and `deleteMany(where, opts)`; `create` returns `{ id, rowId }`, the others `{ id }`; `where` in Better Auth's clause form; in a local run (offline, optimistic) it records nothing. The issue wrote `create|update|delete(where, data, { key? })`.
2. **The `onComplete` payload** (§6.1): `{ id, ok, error?: { code, message }, result? }`, `result` filtered like profile sync (`{ count }` for `deleteMany`), the `authCommandResult` validator, and fire-and-forget failures only logged and counted.
3. **`opts.key`** (§6.3): an app key replacing the random id per source shard, a create's `rowId` derived from the same hash, a pending duplicate a no-op returning the same ids, and a reused key answering the first command's result.
4. **Departures from auth-sharding.md §10.1** (§4.2, §4.3): a directory-key command's target computed by the alarm, not at insert; a root create homed on a random shard rather than `D(key)`; create-then-reference's 60 s counted from the first `retry`, not from the insert. Also: a keyed command is redirected back through the source, not forwarded by D's queue, and D's redirect names the binding's `bid`, with `notHeld` re-resolved by compare-and-set.
5. **D's conflict answer gains `state`** (§6.2), a change to c2's answer; requests keep today's behavior. It does not name the owner: the permanent failure's re-check of `seen` covers a command's own entry.
6. **Authority classes and their config** (§7.1): `ember.commands.system` (shard kinds with system authority, `global` always), `ember.commands.userShard` (the user-keyed shard kind), and org authority from `ember.replicate.organization.shard`. The issue says "global:main or a system role".
7. **The model and field lists for non-system sources** (§7.3): the `input !== false` filter on every model, Stripe ids system-only, org authority over sessions only to clear their active org, and `set-active`'s checks on every source (§7.2).
8. **Refusals answer `NotFound` for a row that does not exist and `CommandRefused` for one that does** (§7.2). The alternative is `NotFound` for both, which hides other tenants' rows completely.
9. **`CommandNotRoutable` at N = 1 as a dev-time warning** (§4.2), as auth-sharding.md §10.1 recommended. Confirm that warning, rather than a throw, is the shipped behavior.
10. **Session event kinds**: create and delete by default, update opt-in, a kind not delivered not journaled (§9.1).
11. **Session events at N = 1 on the per-target inbox path** (§9.5), not on today's parking outbox.
12. **Subscription replication for org-referenced subscriptions only** in v1 (§10), and the one-time resync when it is turned on.
13. **The singleton allowlist entries `authCommands` and `authAdmin`**, "by design", counted at every N, and the PLAN D16 amendment that names them (§11).
14. **`ctx.authAdmin`'s deadline and surface** (§11): 2 s, `Unavailable`, a `retry` re-sent within the deadline, reads limited to §4.4's scatters and to §7.1's classes (session, account, verification, twoFactor and jwks reads system-only; no secret in any result, even for system), writes deduped by `opts.key` or by (job, call ordinal).
15. **The custom component mutation** (§8 row 17): reported by the codemod. Should Ember later offer Auth-side custom command handlers, so such a mutation can run on the Auth shard?
16. **The `seen` retention of 31 days** (§5.2) and the `data` cap of 64 KiB (§4.1).
17. **`ember.commands.orgMemberUsers`, off by default** (§7.1): org authority over its members' user rows only by opt-in, with its consequence documented (an org shard can make any user a member, then write that user's row). The alternative: org authority over member users by default, and no member creates from org authority.
18. **What a system source may not write** (§7.3): no `account`, `verification`, `twoFactor` or `jwks` write and no session create by any command.
19. **Session events' `to` on immutable fields only** (`{ id, userId, createdAt }`, §9.1), and `_ember_auth_sev` keyed by the exact source rather than the source family (§9.3), a departure from auth-sharding.md §10.1.

## 17. Open risks

- **The authority TOCTOU** (§7.2): one command already admitted can pass a concurrent membership removal when H ≠ O. The same holds for `set-active`'s checks: a session can be pointed at an org the user was removed from after the read, as with Better Auth's own `set-active` at N > 1.
- **`orgMemberUsers` when on** (§7.1): an org shard reaches any user's row through a member create. The option documents it; Ember cannot close it while org authority creates members.
- **`ctx.authAdmin` without an id** (§11): an action not run by a job, with no key, that gets `Unavailable` after its write committed and calls again writes twice.
- **A re-send after 31 days re-applies** (§5.2). It needs a target down that long.
- **A failing `retry` holds its pair** (§4.3): a member create waiting 60 s for its user delays that pair's later commands from the same app shard. So does a keyed command whose key is moving, until D's entry is active again.
- **Erased commands' late calls** after an app-shard restore (§5.5) land in the Auth shard's timeline. This is the same as any external effect of erased work.
- **The journal's cost on H**: one more trigger on `session` writes, one `_ember_auth_user_sev` row per event and target (auth-sharding.md §10.1's cost, unchanged). Slice 5 measures it.
- **Subscription replication's first resync** on a large tenant set (§10).
- **The model is a model** (§14): it checks the rules with small bounds, not the code. Each slice's workerd tests check the code against the same cases.
