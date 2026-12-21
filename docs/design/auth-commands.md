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
- A command addressed by a directory key (email, slug, Stripe id) goes first to the key's directory shard D. If the row lives elsewhere, D answers `redirect`, and the app shard moves the row, with the same id, to the holder's pair (§4.3).
- A uniqueness conflict is a result (`ok: false`), reported only when the directory's entry is **active** (§6.2).

**Tenant isolation.** The Auth shard checks each command against the source shard's name and its own stored rows, inside the command's transaction (§7):
- an org shard `org:X` may write only X's org-tier rows;
- it may write a user's row only while O's own member rows hold that user in X;
- `global:main`, and any shard kind the app lists as system, may write any row.

**Triggers, Auth → shards.**
- **`session` events** travel on c5c's per-target drain and the app shard's per-user inbox. They are applied in commit order per user (`sev`). A gap is closed by an automatic resync, and an app-shard restore by the audit. Nothing parks. #396's epoch resets every user on a switch (§9).
- **`subscription` changes** with `replicate: true` join the org replica set, from the org's home O. Their app triggers fire in the org shard like any replica table's (§10).

**`ctx.authAdmin`**, in actions only, is a routed RPC with a 2 s deadline. It checks the same authority as a command and fails with `Unavailable` (§11).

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
| `ctx.authCommands.<model>.create(data, opts?)` | mutations | → `{ id, rowId }` | `rowId` is the new row's id, drawn at insert (tagged at N > 1), so later commands in the same mutation can name it (§4.2) |
| `ctx.authCommands.<model>.update(where, data, opts?)` | mutations | → `{ id }` | Better Auth's `updateOne`: one row, by a routable `where` (§4.2) |
| `ctx.authCommands.<model>.delete(where, opts?)` | mutations | → `{ id }` | `deleteOne` |
| `ctx.authCommands.<model>.deleteMany(where, opts?)` | mutations | → `{ id }` | Only by a placement field (`userId`, `organizationId`, `referenceId`): one owner, one shard (§8) |
| `opts.onComplete` | | an internal mutation reference | Runs once in the source shard with `{ id, ok, error?, result? }` (§6.1) |
| `opts.key` | | string, ≤ 128 chars | Replaces the random id: dedup across the app's own re-issues (§6.3) |
| `authCommandResult` | `@freecorps/ember-server` | `v.*` validator | For `onComplete`'s `args` |
| `ctx.authAdmin.<model>.findOne/findMany/count/create/update/delete/deleteMany` | actions | async, with the result | §11 |
| `ember.replicate.events` in `auth.config.ts` | | `{ session?: { to, fn, kinds? }, subscription?: { to?, fn?, replicate?: true } }` | §9, §10 |
| `ember.commands` in `auth.config.ts` | | `{ system?: string[]; userShard?: string }` | §7.1. `global` is always a system kind. |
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

`_ember_auth_commands(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, target INTEGER NULL, key_kind TEXT NULL, key TEXT NULL, model TEXT, op TEXT, where TEXT, data TEXT, on_complete TEXT NULL, created_at INTEGER, attempts INTEGER, next_at INTEGER)` is written on the app shard, in the mutation's transaction.
- `id` is 128 random bits, or the hash of `opts.key` (§6.3).
- `target` is the Auth shard, or NULL until the alarm resolves a directory key (§4.2).
- The insert schedules the alarm; the mutation's commit makes the row durable with the app's own writes. A rolled-back mutation leaves no command.
- The table is internal (`_ember_*`): hidden from the Data Browser and ignored by replication, like every `_ember_*` table.
- The insert counts in the mutation's `rowsWritten` and `bytesWritten`. A command's `data` is capped at 64 KiB.

### 4.2 The target

At N = 1 every command targets shard 0. At N > 1 the target comes from the command's own fields, in this order. This is auth-sharding.md §4.1's owner rule.
1. **A tagged id** in `where` (`id = …`), or a create's placement field (`organizationId`, `referenceId` or `userId` in `data`). The target is the tag's shard, fixed at insert.
2. **A root create** (`user.create`, `organization.create`). Its `rowId` is drawn at insert, with a random bucket, so its home is a random shard, fixed at insert. The directory key (email, slug) is reserved from there by §5.2's remote path.
3. **A directory key** in `where` (`user` by `email`, `organization` by `slug`, `subscription` by `stripeSubscriptionId`, `user` by `stripeCustomerId`). The row stores the key, and the alarm computes `D(key)` before the first send. That needs `K_place`'s HMAC, which is async WebCrypto, so it cannot run in the synchronous mutation. The target is fixed the first time it is computed, in the alarm's transaction that records it.
4. **Anything else** (`where role = "x"`, `deleteMany member where createdAt < …`, a `where` with two clauses that name two owners) throws `CommandNotRoutable` at insert at N > 1. At N = 1 it is a dev-time warning and the command runs.

**Departure from §10.1.** §10.1 fixed rule 3's target at insert as "a pure function of the key". It is a pure function, but an async one. §10.1 also homed a command-created user at `D(email)`. Rule 2 homes it on a random shard instead. Such a user pays one redirect on keyed sign-ins, the same three calls A18's pad already costs every sign-in at N > 1 (c4a-11). The alternative is a synchronous HMAC in JavaScript on the app shard, which would put `K_place` in app-shard code. Approval point 4.

**Create, then reference** (auth-sharding.md §10.1, kept). A mutation that creates a user, then a member naming its `rowId`, sends two commands to two targets.
- If the member create arrives first, O does not find the user by its tag on its home. It answers `retry` for up to 60 s, measured from the command's `created_at`.
- After 60 s the result is `ok: false`, `USER_NOT_FOUND`.
- While O answers `retry`, its pair's later commands wait behind it: the pair is a FIFO.

### 4.3 Delivery

The Shard alarm, per pair:
- **Send.** It sends the pair's first `batch` rows, 32 by default, in `seq` order, as `applyCommands(source, rows)` on that Auth shard through `authStub`. `source` is the app shard's name, which the runtime takes from the Durable Object's own name, not from app code. One call per pair is outstanding. A call past its 10 s timeout is treated as failed, and the same rows are sent again: two calls for one row can then be in flight.
- **Record.** The answer is one result per command, up to the first `retry`. It is recorded in **one** transaction:
  - each result, `ok: true` or `ok: false`, deletes its row and schedules the row's `onComplete` with the result;
  - each `redirect { holder }` moves its row to the holder's pair: same `id`, a new `seq`, so the row goes behind that pair's rows;
  - the first `retry` stops the batch, and that row and the rows after it stay as they are, so the FIFO is kept.
  An answer to a call the alarm no longer waits on, because it timed out, is dropped. The rows it answered are sent again and deduped (§5).
- **Backoff and report.** A failed call or a `retry` backs the pair off: 1 s, doubling, capped at 5 minutes. The pair is never parked. A pair whose head has failed for 10 minutes is reported on the status page as `stuckAuthCommands { target, since, head, error }`. The app's other pairs are not delayed.
- **Redirect.** It comes only from a directory shard D answering for a key it does not hold locally. The holder's home is in D's entry. If the holder no longer holds the key when the redirected row arrives (the key changed, or the row was deleted, between D's answer and the delivery), that home answers `notHeld`, and the alarm moves the row back to D's pair, same id, in the transaction that records the answer. D then answers from its current entry: a redirect to the new holder, or `NotFound`.

Ordering is per (source shard, target Auth shard) (§10.1, kept). Two commands from one mutation that go to two Auth shards apply independently. A keyed command and an id-addressed command about the same row, from the same source, are ordered only once both are on the holder's pair.

### 4.4 Applying on the Auth shard

`applyCommands(source, batch)` runs the commands one at a time, in order. For each command:
1. **Prepare, outside any transaction.** It looks up `(source, id)` in `_ember_auth_cmd_seen`; if present, it answers the stored result and moves on. Otherwise it runs the command's awaits: the authority read for user rows (§7.2), and the remote work c3b's re-run wrapper does outside the transaction (reservations, `refAdd`, point reads on other shards).
2. **Commit, one transaction.** It looks up `seen` again, since another call carrying the same rows may have committed meanwhile. It checks authority and fields against the stored row (§7), applies the effect through the adapter (Better Auth's `databaseHooks`, the replica journal, the directory bindings, the outbox rows), and writes `seen(source, id, result, at)`.
3. **A transient failure** (a reservation not settled, a remote shard down, `AUTH_BUSY`, a `create then reference` wait) answers `retry` and ends the batch.
4. **A permanent failure** (conflict, not found, refused, validation, not routable) is written as the result in `seen`, in a transaction of its own, and the batch goes on.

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
| A redirect's answer lost | the row on the old pair | Sent to D again, which redirects again; the holder dedups |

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

### 6.3 `opts.key`

A key replaces the random id with `sha256(source ‖ key)`, so an app that issues "the same" command twice (two mutations, a mutation re-run after the app's own restore) gets one effect and the first result. A key reused for a different command is answered with the first command's result. Approval point 3.

## 7. Tenant isolation

### 7.1 Authority classes

The Auth shard derives the source's class from its name and the config:

| Class | Source | May write |
|---|---|---|
| system | `global:main`, or a shard of a kind listed in `ember.commands.system` | any row any command can write (§7.3's model list still applies) |
| org | `<kind>:X` with `kind` = `ember.replicate.organization.shard` (default `org`) | X's org-tier rows (§7.2); a member user's row (§7.2); sessions whose stored `activeOrganizationId` is X (delete, or clearing that field) |
| user | `<kind>:U` with `kind` = `ember.commands.userShard` | U's user row (§7.3's fields), U's sessions (delete, `activeOrganizationId`/`activeTeamId` update) |
| none | any other shard | nothing: every command answers `CommandRefused` |

Trust boundary: app code runs in the same Worker as the runtime and holds `env`, so it could reach the Auth DO directly. The check therefore guards against app logic acting on an untrusted id, such as a mutation on `org:X` that passes along a member id from its arguments. It does not guard against malicious app code. That threat is not in Ember's model, and the issue does not ask for it.

### 7.2 What the Auth side checks, and against what

Each check runs on the target, against **authoritative** rows (A11), never against the command's own claims:
- **Org-tier rows** (organization, member, invitation, team, teamMember, organizationRole, org-referenced subscription), from org authority over X:
  - checked in the command's transaction, against the **stored** row: its `organizationId` (`referenceId` for a subscription; its own `id` for the organization) must be X;
  - an update must not change that field to another value (no reparenting);
  - a create's `data` must carry X;
  - a row that does not exist answers `NotFound`, and one that exists in another org answers `CommandRefused` (approval point 8: `NotFound` for both would hide other tenants' rows entirely);
  - these rows all live on X's home O, so the check is local to O.
- **A user row** from org authority over X. The user must be a member of X, read from **O's own member rows**, never from the membership mirror on H (auth-sharding.md §6.4), which can lag a removal by the outbox delay.
  - When H = O, the read is in the command's transaction.
  - Otherwise it is a remote point read by X's tag. H makes it outside any transaction, in the prepare step, after the command committed at its source.
  - Residual: a removal at O that commits between that read and H's write lets one in-flight command through, the one already admitted. Closing it would need a lock across two shards. §17 lists it.
  - If O is down, the command answers `retry`. It is never authorized from a stale copy.
- **Sessions**, checked on H against the stored session row: its `userId`, for user authority, or its `activeOrganizationId`, for org authority.
- **System**: no row check.

At N = 1, the same checks run on the one shard, the member read inside the transaction.

### 7.3 Models and fields (for non-system sources)

| Model | org authority | user authority |
|---|---|---|
| user | update of fields Better Auth marks `input !== false` | the same |
| session | delete; update of `activeOrganizationId`, `activeTeamId` | the same |
| organization | update (not `slug`), delete | — |
| member, invitation, team, teamMember, organizationRole | create, update, delete | — |
| subscription (org-referenced) | update | — |
| account, verification, twoFactor, passkey, apikey, jwks, walletAddress, ssoProvider | — | — |

- Never writable from a non-system source: the user's `email`, `emailVerified`, `role`, `banned`, `banReason` and `banExpires`. A `user.create` and an `organization.create` need system authority.
- A system source may also create users and organizations. It may never create sessions, accounts, verifications or JWKS rows. Those carry credentials, and Better Auth's endpoints create them.
- Approval point 7.

**#408.** At N > 1, `ssoProvider` delete and any update of its identity (`issuer`, `domain`, `providerId`) answer `CommandUnsupported`, whatever the source class, exactly as `/sso/delete-provider` and `/sso/update-provider` are refused today (c5b5). `account` `deleteMany where providerId = …` has no single owner and is `CommandNotRoutable`. A command opens no path around #408.

## 8. The 17 write patterns

The issue's count, from a large multi-tenant B2B app: `updateOne` ×8, `create` ×5, `deleteOne` ×1, `deleteMany` ×2 (sessions among them), and one custom component mutation. The examples below are generic Better Auth patterns of each kind, with synthetic names. Each gets its target and its authority.

| # | Pattern | Target at N > 1 | Authority (source) | Codemod |
|---|---|---|---|---|
| 1 | `updateOne user where id` (profile fields) | the id's home H | user (`user:U`), org (member, §7.2), or system | rewritten |
| 2 | `updateOne organization where id` (name, logo, metadata) | O | org `org:X` (X = id), or system | rewritten |
| 3 | `updateOne member where id` (role) | the id's tag: O | org | rewritten |
| 4 | `updateOne session where id` (`activeOrganizationId`) | H | user, or org (stored `activeOrganizationId` = X) | rewritten |
| 5 | `updateOne subscription where stripeSubscriptionId` | `D(key)`, then a redirect to the holder (O) | system (`global:main`, e.g. a billing job) or org | rewritten |
| 6 | `updateOne invitation where id` (status) | O | org | rewritten |
| 7 | `updateOne organization where slug` | `D(slug)`, then a redirect to O | org (stored id = X), or system | rewritten |
| 8 | `updateOne user where email` | `D(email)`, then a redirect to H | system | rewritten |
| 9 | `create organization` | random home, slug reserved from there | system | rewritten |
| 10 | `create member` (`organizationId`, `userId`) | O | org, or system; the user must exist (§4.2's wait) | rewritten |
| 11 | `create invitation` | O | org | rewritten |
| 12 | `create user` | random home, email reserved from there | system | rewritten |
| 13 | `create team` or `subscription` (org-referenced) | O | org, or system | rewritten |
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

`kinds` defaults to create and delete. Updates are opt-in, because a session slides on most requests. Approval point 10.

### 9.2 Production on H

- **The journal.** A SQLite trigger on `session`, in the same transaction as the write, journals each create, delete and update. It skips an update whose only change is `expiresAt`/`updatedAt`, unless `kinds` includes `update`. This is how the replica journal works today, so a write through any path is seen: endpoints, commands, cascades.
- **Conversion.** The drain converts journal rows into outbox rows in journal order. Per row it computes the target `to(session)`, increments `sev` for (user, target) and writes `_ember_auth_user_sev(userId, target, "session", sev, source, pseq)`, all in one transaction. A user deleted on H gets `userGone` to every target that has a `session` row for it (auth-sharding.md §10.1).
- **Why at conversion.** §10.1 wrote the counter in the event's own transaction. Here that transaction writes only the journal row, and the counter follows at conversion.
  - The journal's order is the commit order, so `sev` is the same, and a restore of H rewinds the journal and the counters together.
  - The reason is that `to` is app code, which a SQLite trigger cannot run.
  - A Better Auth hook could run it, but it would have to cover every write path: endpoints, `deleteMany` cascades, commands. The trigger sees every row by construction.

### 9.3 Delivery and apply on T

- **Delivery.** c5c's `drainTargets` delivers per target, never parked, under #396's lineage: the epoch in every delivery, announcements, the self-check.
- **The inbox.** The app shard records each delivery in `_ember_auth_inbox`, kind `session`, in a transaction that runs no app code.
- **Apply.** `_ember_auth_sev(userId, source family, last)` holds the last `sev` applied. The runtime applies entry `last + 1` in the subscriber's transaction together with the new `last`, then the next entry if it is there. An entry after a gap waits in the user's inbox. A failing subscriber is retried with backoff for that user only. After 10 failures it is reported as `stuckSessionEvents` and kept until it succeeds or an operator runs `ember auth events skip --kind session`.
- **Gaps and restores** follow auth-sharding.md §10.1, unchanged:
  - after 10 minutes, a gap sends `sevResync(userId)` to H, which answers `sessionsResync` behind everything it queued;
  - after a restore of T, `sevAudit(target, marks with their epochs)` is answered with one resync per user with a row above the mark, or with **every** user H sent to T when the mark's epoch is not H's current one;
  - a resync applies only above `last`; `_ember_auth_resyncs` records it.

### 9.4 The lineage

#396 adds one rule for session events: **a switch to a newer epoch resets every user from that source**, including users with only waiting inbox entries:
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
- **Reads.** `findOne` and `findMany` take a routable `where`. Scans are limited to auth-sharding.md §4.4's listed scatters.
- **Writes.** They run as a command applied synchronously: the same seen-set, so a write with `opts.key` dedups across the action's own retries. They return the result or throw it.
- **Errors.** A target that does not answer within 2 s, or is down, throws an `EmberError` with code `Unavailable`, and no retry is implied. A result `ok: false` throws an `EmberError` with its code.
- **Singleton guard** (PLAN D16). At N = 1 every call goes to the Auth DO, like `routedToGlobal` calls go to `global:main`. It gets an allowlist entry `authAdmin`, "by design", counted per operation (`authStub` already reports each call). At N > 1 it is not a singleton. Approval point 13.

## 12. Interactions with #396, #332 and #408

- **#396.**
  - Commands need no lineage (§5.3).
  - Session events take the lineage as profile sync does, plus the per-user reset (§9.4).
  - Subscription replication is c5b2's replica family, which has its own lineage (`replication.ts` resync).
- **#332.** Nothing depends on N > 1 for existing environments, or on an Auth restore path. N = 1 runs the same protocol.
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

The six test files take about 50 s of wall time on the dev laptop, and about 145 s of CPU time in total.

### 14.1 Model C: command delivery (`commands.ts`)

**The setup.** One app shard S writes commands to Auth shards:
- A, a direct target;
- D, the directory shard of a key;
- H, that key's holder.

S sends per pair, as §4.3 describes. It waits on one call per pair, and a timed-out call is re-sent while the first may still run. Each Auth shard applies a delivered call in two steps per command: a prepare step outside any transaction, then a commit step in one transaction. Two appliers on one shard interleave at their awaits.

**Faults.** An app-shard crash, an Auth-shard crash, a lost answer, a transient failure, and a bookmark of S with a restore to it, anywhere.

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

`seqDedup` is not caught in `exact` or `redirect`, which have no restore. A test pins that, so the reason the seed needs `restore` stays visible.

### 14.2 Model U: uniqueness results (`conflicts.ts`)

**The setup.** Homes A and B each run a command that creates a row holding key K, whose directory shard D is a third shard.
- This is c2's protocol, reduced to what a command adds: each try is a new request with a fresh r, and a command is retried until it has a result.
- D's conflict answer names the entry's state (§6.2).

**Faults.** A crash of a home, and an exogenous abort.

**Invariants.**
- **U1** (every step): at most one home holds K.
- **U-final** (completed): every command has a result, exactly one home holds K, and every other command's result is `conflict`.

The reservation model (`../directory-model/`) checks the protocol itself at larger bounds. Slice 2 re-runs it with the state in the answer.

| Job | Bounds | States | Result |
|---|---|---|---|
| `alone` | A only; 3 tries; a crash, an abort; 2 checks | 6,119 | every invariant holds |
| `race` | A and B; 2 tries each; a crash, an abort; 2 checks | 464,057 | every invariant holds |

| Seeded bug | Caught in | By |
|---|---|---|
| a pending entry read as a conflict | `alone` (try A → crash A → try A) | U-final: A reports its own entry as a conflict, and no home holds K |
| the commit not needing its grant in `g` | `race` | U1 |
| the holder answering `free` without fencing | `race` | U1 |

### 14.3 Model T: the tenant check (`tenant.ts`)

**The setup.** Orgs X and Y share one Auth shard O. Five commands run, from `org:X` and from `global:main`:
- X updates Y's member row;
- X moves its own member row to Y;
- X updates its own member row;
- X updates user U's row (U is a member of X);
- `global:main` updates Y's member row.

A removal of U from X, and the membership mirror catching up, interleave anywhere.

**I-tenant** (at every apply) is §7.2's rule. The model has 208 states, and the invariant holds: X's own rows are applied, and Y's row and the reparent are refused.

| Seeded bug | By |
|---|---|
| an org row authorized by the shard it lives on, not by its stored org | I-tenant (X writes Y's member row) |
| the update's new `organizationId` not checked | I-tenant (the reparent) |
| an org row checked against the command's own `where` | I-tenant |
| a user row authorized from the membership mirror | I-tenant (remove U from X → check: the mirror still says yes) |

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
- **The holder does not change in model C.** A `notHeld` answer (§4.3) moves the row back to D's pair under the same id, by the same one-transaction rule as a redirect, which `redirectDeleteFirst` and `redirectNewId` check.
- **Model T's commands are given.** It checks the rule's inputs, not how §7.3's field lists are enforced.
- **Model E has one target.** Multiple targets are per-target copies of the same machinery, and c5c's tests cover the drain across targets.

## 15. Slice plan

| # | Slice | Size (est. lines, code + tests) | Tests |
|---|---|---|---|
| 1 | `_ember_auth_commands`, `ctx.authCommands` (server: types, routability, ids), the Shard alarm's per-pair sender, `applyCommands` at N = 1 with `seen`, `onComplete`, `stuckAuthCommands` | ≈ 1,800 | server unit (routability, ids); runtime workerd: exactly once across an app-shard crash after commit and an Auth crash mid-batch (the acceptance criterion), a lost answer, a timeout's duplicate call |
| 2 | N > 1 targets: tags, root creates, `D(key)` at delivery, redirects, the conflict state in D's answer, create-then-reference's wait, #408's refusals | ≈ 1,500 | auth workerd at N = 4; the reservation model (`directory-model`) re-run with the conflict state |
| 3 | Tenant checks: classes, `ember.commands`, fields, the member read at O | ≈ 900 | the acceptance criterion (another org's row refused), a reparent refused, a removed member refused |
| 4 | `ctx.authAdmin` | ≈ 700 | routed reads and writes, `Unavailable`, the singleton allowlist entry |
| 5 | Session events: journal, `sev`, kind `session` in the drain and inbox, `_ember_auth_sev`, `_ember_auth_resyncs`, timer, `sevResync`, audit, `userGone`, the lineage reset, `ember auth events skip --kind session` | ≈ 2,000 | runtime workerd: ordering per user, a gap's resync, a restore's audit, a switch, a failing subscriber not holding others |
| 6 | Subscription `replicate: true`, triggers on `auth:subscription` | ≈ 600 | an org shard's trigger fires on a subscription update (the acceptance criterion) |
| 7 | The codemod | ≈ 600 | fixtures per pattern of §8 |
| 8 | contracts.md, the public docs, this note's "as built" | docs | — |

The model lands with this note and stays in CI. Each slice that changes a rule it describes updates the model in the same PR.

## 16. Owner approval points

These are listed for the owner to decide. This note does not decide them.

1. **The API's shape** (§2): `ctx.authCommands.<model>.create(data, opts)`, `update(where, data, opts)`, `delete(where, opts)` and `deleteMany(where, opts)`; `create` returns `{ id, rowId }`, the others `{ id }`; `where` in Better Auth's clause form; in a local run (offline, optimistic) it records nothing. The issue wrote `create|update|delete(where, data, { key? })`.
2. **The `onComplete` payload** (§6.1): `{ id, ok, error?: { code, message }, result? }`, `result` filtered like profile sync (`{ count }` for `deleteMany`), the `authCommandResult` validator, and fire-and-forget failures only logged and counted.
3. **`opts.key`** (§6.3): an app key replacing the random id per source shard, and a reused key answering the first command's result.
4. **Two departures from auth-sharding.md §10.1** (§4.2): a directory-key command's target computed by the alarm, not at insert; a root create homed on a random shard rather than `D(key)`. Also: a keyed command is redirected back through the source, not forwarded by D's queue.
5. **D's conflict answer gains `state`** (§6.2), a change to c2's answer; requests keep today's behavior.
6. **Authority classes and their config** (§7.1): `ember.commands.system` (shard kinds with system authority, `global` always), `ember.commands.userShard` (the user-keyed shard kind), and org authority from `ember.replicate.organization.shard`. The issue says "global:main or a system role".
7. **The model and field lists for non-system sources** (§7.3), including org authority over member users' rows, and over sessions by their active organization.
8. **Refusals answer `NotFound` for a row that does not exist and `CommandRefused` for one that does** (§7.2). The alternative is `NotFound` for both, which hides other tenants' rows completely.
9. **`CommandNotRoutable` at N = 1 as a dev-time warning** (§4.2), as auth-sharding.md §10.1 recommended. Confirm that warning, rather than a throw, is the shipped behavior.
10. **Session event kinds**: create and delete by default, update opt-in (§9.1).
11. **Session events at N = 1 on the per-target inbox path** (§9.5), not on today's parking outbox.
12. **Subscription replication for org-referenced subscriptions only** in v1 (§10), and the one-time resync when it is turned on.
13. **The singleton allowlist entry `authAdmin`** "by design" (§11).
14. **`ctx.authAdmin`'s deadline and surface** (§11): 2 s, `Unavailable`, reads limited to §4.4's scatters, writes deduped by `opts.key`.
15. **The custom component mutation** (§8 row 17): reported by the codemod. Should Ember later offer Auth-side custom command handlers, so such a mutation can run on the Auth shard?
16. **The `seen` retention of 31 days** (§5.2) and the `data` cap of 64 KiB (§4.1).

## 17. Open risks

- **The authority TOCTOU** (§7.2): one command already admitted can pass a concurrent membership removal when H ≠ O.
- **A re-send after 31 days re-applies** (§5.2). It needs a target down that long.
- **A failing `retry` holds its pair** (§4.3): a member create waiting 60 s for its user delays that pair's later commands from the same app shard.
- **Erased commands' late calls** after an app-shard restore (§5.5) land in the Auth shard's timeline. This is the same as any external effect of erased work.
- **The journal's cost on H**: one more trigger on `session` writes, one `_ember_auth_user_sev` row per event and target (auth-sharding.md §10.1's cost, unchanged). Slice 5 measures it.
- **Subscription replication's first resync** on a large tenant set (§10).
- **The model is a model** (§14): it checks the rules with small bounds, not the code. Each slice's workerd tests check the code against the same cases.
