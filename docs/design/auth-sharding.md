# Sharded Auth DO (#217 slice c)

Status: design, not implemented. Revision 3, after the re-checks of revision 2 (RA1–RA20, RB1–RB17) and CodeRabbit's follow-ups. Revision 2 answered reviews A and B, CodeRabbit and freecorps-review on PR #300. Appendix A has one row per finding of every round.

Revision 3's main change: the move protocol behind the rebalance is specified end to end and model-checked (§11.3). Both re-checks found revision 2's five-step move unsound, and Q1 and Q4 rest on it.

Part of epic #250 ("Hyperscale 0: no singleton on the hot path"). Whether its implementation stays in #250 is Q2 in §21.

This note decides whether, when and how the `Auth` Durable Object becomes N Auth shards. It builds on slice (b) as merged ([`auth-refresh.md`](auth-refresh.md), commit 73e81c95), and every slice of (b) lands before any slice of (c). Code is cited at ad84e792 as `path:line`, Better Auth 1.7.28 as `BA:<path>` under `packages/auth/node_modules/better-auth/dist/`, and its scoped packages as `@better-auth/<name>`.

**Goal.** Make the Auth tier's throughput scale with N for the load that (b) leaves on the DO: sign-ups, sign-ins, `/get-session`, `sensitive` checks, reconfirmations, and the fallbacks after a real gap. That includes existing deployments, by moving their users with a model-checked protocol (§11.3). Their organizations stay on shard 0 in v1 (§11.3.7, Q11). Better Auth's guarantees are kept:
- one account per email, OAuth account key, username, phone, passkey, slug and SSO domain;
- the cascades of user deletion;
- the organization plugin's reads.

Plugins either work or refuse to start.

**Non-goal.** Moving JWT refreshes off the DO. (b) does that.

**Default.** `ember.shards` = 1 is the default and changes nothing. An app that leaves it out keeps:
- one `Auth` DO named `instance` (`packages/auth/src/worker.ts:52-53,237`);
- untagged 32-character ids and tokens;
- no directory, no router, no new DO calls, no new rows, the same DDL (foreign keys included), and the same cost.

Everything below applies only when `ember.shards` > 1, except c1's acceptance of 33-character tokens (§15 row 1).

## 0. Decisions

| # | Decision | Reason |
|---|---|---|
| D-c1 | **Shard by the user's home.** Each user lives on one Auth shard, its *home* H, with every user-keyed row: sessions, accounts, two-factor rows, passkeys, user-owned API keys, user-referenced subscriptions. Organization rows live on the org's home O (D-c8). | Every hot flow touches one user (session check, refresh, sign-in) or one org. Better Auth runs 5–15 queries per flow (PLAN §9); they stay local. |
| D-c2 | **Ids and tokens carry a virtual bucket.** A tagged id or session token is 33 characters: `e` + `v` in 3 base-36 characters + 29 random characters (≈ 172 bits). `v` is a virtual bucket in [0, 4096). The physical shard is `v mod N`, with N a power of two. A key-placed value takes `v = place(key)`, a keyed hash (§2.2, B22). API keys carry the same tag as a suffix (§2.2). Legacy (untagged) ids, tokens and keys route to shard 0. A moved user's id keeps its tag. The shard it names, G, forwards to the user's current home (D-c18). | The Worker routes a session token, a JWT `sid`, an API key or an org id without asking anyone. 4,096 virtual buckets leave room for a later split. |
| D-c3 | **A new user's home is its email's directory shard** `D(email) = place("email:" + email) mod N` whenever the creating request can run there: every email sign-up, admin create and SSO or social flow whose start carried the email. A flow that must run elsewhere homes the user on the executing shard X, with a `v` that keeps the email bucket's high bits. That covers an OAuth callback that runs where its state is, IdP-initiated SAML, and phone or SIWE sign-up. Anonymous users take a random shard. The rebalance later moves misplaced users to `D(email)` (§11.3). Every placement hook reads the user's stored home bucket `hv`, not its id's tag (D-c18). | Sign-up commits the directory entry and the user in one local transaction, and sign-in keeps today's two DO calls. Tenants spread across shards (review A8). |
| D-c4 | **A uniqueness directory co-located in the Auth shards.** `_ember_auth_dir` on `D(key) = place(kind + ":" + key) mod N` maps each globally unique key to its holder. The reservation protocol (§5) has these rules:<br>• **No cross-shard call ever runs inside a transaction.** A reservation is made before Better Auth's transaction opens, and the transaction only checks a grant that already exists.<br>• **Request ids are random 128-bit values, never reused**, and a binding is identified by the request id that acquired it.<br>• **The entry's `owner` is set by the confirm**, which names the committed row. Ids are also pinned per (request, model, ordinal), so a re-run commits the id the reserve named (RA9, RB6).<br>• A rollback for a re-run keeps its grants. A request that ends without using a grant, by an abort or otherwise, fences and cancels it (RB4).<br>• D keeps a tombstone set of answered request ids for 10 minutes. It refuses a reserve whose `sentAt` is more than 60 s old. `sentAt` is fixed when the id is drawn, and every re-send carries it.<br>Model-checked with a bounded clock and skew. 17 seeded bugs, including every review's counterexample, are caught, and one optimisation that must pass does pass. No new DO class (PLAN D4). | Better Auth relies on SQL `UNIQUE`, which a single DO gives for free (PLAN §9). Revision 1 reserved inside the transaction, so a rollback reused request ids and broke uniqueness (A1, B1). It also held the shard across a round trip (A6). |
| D-c5 | **Each request executes on one shard.** The Worker routes it with a static per-endpoint table (§3), in the pattern of `PASSWORD_RULES` (`packages/auth/src/password-rules.ts:32`). A keyed request whose key's shard is not the home gets one redirect. A moved user's id or old token gets at most 2 redirects, and 3 during a move's handoff (§11.3.2). Token-only links are found with a fan-out probe across N shards. | Better Auth stays unmodified and runs in one DO per request. Routing a tagged request costs zero extra DO calls; keyed requests cost at most one redirect. Only rare emailed-link clicks cost N parallel calls. |
| D-c6 | **Cross-shard adapter operations are narrow, and none runs inside a transaction.**<br>• Outside a transaction: remote point reads, routed by a placement field (§4.1) or by the directory.<br>• Inside a transaction: reads are served from a per-request prefetch cache. A miss is recorded in the request's ALS state, not signalled by an exception that Better Auth could catch. The wrapper rolls back, runs the read or reservation outside, and re-runs, at most K + 1 runs for K distinct needs (RB4, RB5).<br>• Writes to another shard are deferred until after the local commit.<br>• Four listed scatter reads are allowed.<br>Anything else fails with `AuthNotRoutable`. | Workerd serializes a DO's async transaction (auth-refresh D-b7). An RPC inside a transaction would freeze the shard for the round trip, and two shards could deadlock (A6, B1). There is no distributed transaction. |
| D-c7 | **Each Auth shard is a complete slice-(b) instance:** its own `Kr`, JWT keys, invalidation feed, epoch, admission state and `claimsVersion` rollout. The Worker keeps one snapshot and one key cache per shard, chosen by the token's tag. JWKS is the union of all shards' keys. | (b)'s proofs hold per shard unchanged. Only key and secret rotations fan out (§7.3). |
| D-c8 | **Organizations are sharded by org**, with these parts:<br>• O keeps a **member-user copy** (`_ember_auth_member_users`) of every member's user row, versioned by the user's `uver`. It serves Better Auth's member→user joins and `user where id IN (…)` reads locally.<br>• Cross-shard foreign keys are dropped at N > 1, by a data-preserving rebuild (RA8). Each cross-shard `ON DELETE CASCADE` becomes a fan-out from H. O registers with H by a synchronous `refAdd` before it commits a member, so a user delete cannot miss it (RA7, RB7).<br>• H keeps a **membership mirror** with org summaries, which serves "my orgs" and "my teams".<br>• Each org's replicas come from one source, O. Shard 0 keeps the name `auth`, and shard k > 0 is `auth:<k>`. The replica applier matches a source family (RA12, RB10, CodeRabbit r4828417060). | `get-full-organization` runs on every app load (`BA:plugins/organization/client.mjs:52`). It must be one data shard and no scatter at any N (A2, A5, B2, B5). |
| D-c9 | **The rate limiter keeps one counter per key, cluster-wide.** Ember supplies Better Auth's `rateLimit.customStorage`, whose 1.7.28 interface is one atomic `consume(key, rule)` (`BA:api/rate-limiter/index.mjs:196-293`). Each key's call goes to `place("rl:" + key) mod N`. | Per-shard counters would multiply a client's budget by N. One atomic call keeps the counter exact under concurrency (A-N3, B11). |
| D-c10 | **Refused at N > 1 in v1:**<br>• SCIM;<br>• `oauthProvider`/`oidcProvider`, and `mcp`;<br>• `deviceAuthorization`;<br>• `oauthProxy` and `oauthPopup`, until audited;<br>• any unaudited plugin id;<br>• a custom `advanced.database.generateId`;<br>• a custom `generateRandomEmail` for anonymous users.<br>`defineAuth` throws, naming the plugin and the follow-up. | Each one needs a multi-user transaction, an untaggable hard-coded code, rows shared by two parties, or ids Ember cannot place. Refusing at config time beats a runtime `AuthNotRoutable`. |
| D-c11 | **N is sticky; moving to N > 1 is a migration with three phases** (§11), run by `ember auth shards enable` and `ember auth shards rebalance`:<br>1. Enable: new users go to their natural homes.<br>2. Backfill the directory from shard 0, throttled.<br>3. **Rebalance**: move legacy and misplaced users off their shards in the background, at a rate bounded by the source's DO time and feed (≈ 3–4 nights at 10M users). Each move is freeze, copy, handoff, activate. One copy serves at a time, no trigger fires, and the org-tier state moves with the user. It is model-checked (§11.3).<br>Ids are kept. Sessions are re-keyed, and their old tokens stay valid as aliases for the session's lifetime. Legacy orgs stay on shard 0 (Q11). N → N' is refused in v1. | Without the rebalance, an existing app's users stay on one DO, and (c) gives the apps most likely to need it no relief (A3). Aliases sign nobody out, including shipped clients that never adopt a new token (§11.3.8). |
| D-c12 | **The singleton guard (D16).** At N > 1, Auth shards are not singletons. A session check or JWKS fetch goes to the shard the token names. The allowlist entries `sessionCheck` and `jwksFetch`, today marked "removed by #217", are re-labelled by c6 to "by design at N = 1 (D-b3: `sensitive` stays exact); sharded at N > 1 (#217 c)". | Neither (b) nor (c) removes those calls: `sensitive` checks stay exact by design, and a cold isolate still needs keys. (c) removes their single target (A4). |
| D-c13 | **Scope versus #250** is the owner's call (§21 Q2), with two options. The recommendation is to keep (c) in #250, after `/get-session` moves to the Worker (Q12) and #283 measures the N = 1 per-operation costs with (b) on. If the full mix at the #217 target fits in half of one DO at the assumed peak, amend the criterion instead. | #250's exit criterion requires Auth throughput to scale with the number of Auth shards. With app launches counted, one DO is over its budget at the #217 target at any peak (§1, RB9). |
| D-c14 | **Errors.** A uniqueness conflict surfaces as Better Auth's own error (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, …). `AUTH_BUSY` (HTTP 503, `Retry-After: 1`) covers four cases: a reservation or remote call that cannot finish, a retry budget exhausted on `stale` answers, a write to a user whose move is frozen, and any request for a user in a move's handoff window. | The conflict errors are the ones apps already handle. A stale answer does not mean the key is taken (B15). |
| D-c15 | **N ≤ 64, and each shard's feed window is sized by its own feed rate.** Shard 0 keeps (b)'s full window until the rebalance ends. | Every isolate holds one (b) snapshot per shard it sees. Sized by load, the worst case at N = 64 is ≈ 47 MB at an 8× peak, under the 128 MB limit (§7.2, RA2, CodeRabbit r4826898080). Revision 2's 1/N sizing starved shard 0, which still carries every legacy session (RA2). |
| D-c16 | **Profile sync off `global:main` at N > 1.** `ember deploy` warns when an app with N > 1 keeps the default profile-sync target `global:main` (`packages/runtime/src/auth-outbox.ts:33,193`), and §1 states that sign-up throughput is capped by it. | Otherwise a sign-up burst that Auth can now absorb lands as one mutation per user in a single DO (B8). The option already exists: `shard` can be a function of the user. |
| D-c17 | **One location for every shard.** Every Auth shard is created with the same location hint: `ember.locationHint` if set, else none. | Cross-shard calls (redirects, reservations, the limiter, the member-user copy) should stay in one region (B12). |
| D-c18 | **Per-user meta that moves with the user**, `_ember_auth_user_meta(userId, hv, uver, epoch, deletedAt)`:<br>• `hv`, the home bucket, which every placement hook reads;<br>• `uver`, a per-user version that orders profile sync and the org copies across homes;<br>• `epoch`, which orders moves;<br>• a 30-day delete tombstone.<br>The forwarding row of a moved user lives on G = `shardOf(id)` and is rewritten in place by every move (§11.3.2). | A moved user's id cannot change, but its home can, more than once (RA1, RB3). A per-shard sequence restarts on the new home (RA5, RB1). Placing the forwarding on G costs a never-moved user nothing. |
| D-c19 | **Protocol messages travel in per-pair queues**: durable, FIFO, deduplicated by sequence at the receiver, never parked. The move's control messages have a queue of their own per pair. | Today's Auth outbox is one global FIFO that parks a row after 10 attempts (`auth-outbox.ts:35-38,177-180,358`). One down shard would stall every target, and a parked `release`, `userDeleted` or `refDel` would be lost (RA15). The model found the deadlock that a shared move queue causes (§11.3.6). |
| D-c20 | **Ember's React Native client adopts `set-auth-token` from every answer**, from c1 on. | A shipped client that never adopts a re-issued token still works through the alias, but pays a forward on each auth request (§11.3.8, RA4, RB2). |

## 1. What is left on the single DO after (b), and the knee

After (b), with `ember.refresh.mode: "worker"`, JWT refreshes are minted in the Worker. These still reach the Auth DO:

| Load | Rate driver | DO time each (source) |
|---|---|---|
| Reconfirmations and slides | n / `reconfirmAfter` (D-b22) | ≈ 2.56 ms (the measured refresh: R7, 390/s ≈ 1 DO-second/s) |
| First grants after sign-in | sign-in rate | ≈ 2.56 ms |
| `claimsVersion` rollouts | ≤ 150/s during W (D-b19) | ≈ 2.56 ms |
| Feed pages, keys, spill | ≈ 90–100/s at 330 colos (auth-refresh §3.4) | memory reads, ≈ 0.2 ms (est.) |
| Sign-ups | sign-up rate | 2.8 ms CPU p50, 1 call (PLAN §9, R7); ≈ 5 ms wall time (est.: 2.8 ms × the refresh's time-to-CPU ratio 2.56 / 1.45) |
| Sign-ins | sign-in rate | 1.3–1.5 ms CPU per call, 2 calls (`credentialHash`, `handle`); ≈ 5 ms wall time for both (est.) |
| `sensitive` checks, session-token verifies | app traffic | 0.15–0.21 ms CPU (R7); ≈ 0.34 ms wall time (est., the same ratio) |
| Rate limiter `consume` | **every** `/api/auth/*` request Better Auth's limiter covers, `/get-session` included (#285/#287; `BA:api/rate-limiter/index.mjs:196-293`) | one row read and one written, ≈ 0.34 ms (est.) |
| `/get-session` (RB9) | every app launch: `EmberAuthClient` (auth-refresh.md:448) and Better Auth's `useSession` | ≈ 2.56 ms (it signs a JWT and a grant like a refresh) plus the limiter's 0.34 ms: ≈ 2.9 ms (est.) |
| Org endpoints | app traffic; `get-full-organization` at every app load of an org app | ≈ 1–3 ms for `get-full-organization` (est., RA18; c5 measures it) |
| Admin, outbox and replica alarms | app traffic | not measured |
| Fallbacks after a real gap | D-b14: ≈ 7.1 h at 10M | 2.56 ms each, at the ceiling |

The ceiling is one DO executing serially. R7's refresh ceiling of 390/s at 2.56 ms each is ≈ 1 DO-second per second, so this note uses 1 DO-s/s as the budget. "Est." marks per-call times derived rather than measured. R7's re-measure (2026-12-06) saw ≈ 1,200 `sensitive` checks/s without saturating the DO, which is consistent with the estimate.

**The cost of one sign-in** is ≈ 5 ms for the two calls, plus 2.56 ms for the first grant, plus 0.34 ms for the limiter's `consume`: **≈ 7.9 ms**. A sign-up costs the same, plus ≈ 0.7 ms on a directory shard (a reserve and a confirm, §5) when it has a second unique key whose shard is not the home (a username): ≈ 7.9–8.6 ms. Revision 1 left out the limiter (B10).

**No shard is held across a round trip** (D-c4, D-c6). A remote step therefore costs the calling shard no DO time while it waits. Its costs are:
- the callee's DO time (≈ 0.34 ms for a reserve, a confirm, a point read or a limiter `consume`);
- one round trip of latency, a few milliseconds with one location for every shard (D-c17).

Revision 1 reserved inside the transaction, which froze the home for the round trip and could deadlock two shards for 2 s (A6). The only flows that spend DO time twice are the transaction re-runs of §4.2. Those are the exception, because the router pre-reserves the keys it can see in the body, and the keys whose lookups missed earlier in the request: a new OAuth user's email and account key commit in the first run. Re-runs remain for an app hook that reads a remote row, or a flow that reads a row it did not name. Each costs one more run of the transaction, ≈ 1–3 ms.

**The full mix at the #217 target** (RB9, RA16). Revision 2's knee counted sign-ins only. `/get-session` is still a DO call under (b), which lists moving it to the Worker as a follow-up (auth-refresh.md:608). It signs a JWT and a grant like a refresh, and both clients call it at launch:
- `EmberAuthClient` at every app launch (auth-refresh.md:448);
- Better Auth's `useSession` on load.

**Inputs.** Items marked "assumption" are not sourced, and the results below are shown across them:
- 10M live sessions, with `reconfirmAfter` = 24 h.
- 1M sign-ins a day (auth-refresh §3.3), ≈ 11.6/s on average.
- Sign-ups at 10 % of sign-ins (assumption).
- One app launch per session per day, ≈ 116/s on average (assumption).
- One `sensitive` check per session per day, ≈ 116/s (assumption).
- Refresh in the Worker (b). The DO sees only its fallback, which is the reconfirmations: 116/s × 2.56 ms ≈ 0.30 DO-s/s, spread over the day. This is conservative, since a launch served by the DO also reconfirms its session.
- Feed, keys and spill: ≈ 0.02 DO-s/s per shard.
- **The peak factor f**, the peak hour's rate over the daily average. It is **an assumption, not sourced**; revision 2's 4–8× was one too. The tables show f = 2, 3, 4 and 8.

| Load | Average rate | DO time each | DO-s/s at the average |
|---|---|---|---|
| `/get-session` at launch | 116/s | ≈ 2.9 ms (2.56 + the limiter's 0.34) | 0.336 |
| Sign-ins | 11.6/s | ≈ 7.9 ms | 0.092 |
| Sign-ups | 1.2/s | ≈ 8.6 ms | 0.010 |
| `sensitive` checks | 116/s | ≈ 0.34 ms | 0.039 |
| **Peak-scaled total** | | | **0.477 f** |
| Reconfirmations (not scaled) | 116/s | 2.56 ms | 0.30 |
| Feed, keys, spill | | | 0.02 per shard |

**Utilization per shard**, (0.30 + 0.477 f) / N + 0.02, assuming the users and their load are spread evenly (new users by D-c3, existing ones after the rebalance):

| f | Load (DO-s/s) | N = 1 | N = 2 | N = 4 | N = 8 | N = 16 |
|---|---|---|---|---|---|---|
| 1 (the average) | 0.78 | 0.80 | 0.41 | 0.21 | 0.12 | 0.07 |
| 2 | 1.25 | **1.27** | 0.65 | 0.33 | 0.18 | 0.10 |
| 3 | 1.73 | **1.75** | 0.89 | 0.45 | 0.24 | 0.13 |
| 4 | 2.21 | **2.23** | **1.12** | 0.57 | 0.30 | 0.16 |
| 8 | 4.12 | **4.14** | **2.08** | **1.05** | 0.53 | 0.28 |

Bold cells are over one DO's budget.
- **One DO saturates at f ≈ 1.4** with the full mix at the target, so any peak saturates it. Revision 2 put the target's peak "at the knee", which understated it.
- The smallest N with ≈ 50 % headroom is 4 at f = 2–3, 8 at f = 4 and 16 at f = 8.

**Levers that raise N = 1's limit without (c)** (RA16):

| Lever | Effect on the load | N = 1 saturates at |
|---|---|---|
| None (today with (b)) | 0.30 + 0.477 f | f ≈ 1.4 |
| `/get-session` in the Worker (auth-refresh's follow-up; the DO keeps only its fallback, already counted as reconfirmations) | 0.30 + 0.141 f | f ≈ 4.8 |
| The first grant minted in the sign-in call (sign-in ≈ 5.4 ms instead of 7.9) | − 0.029 f | f ≈ 1.5 |
| Both | 0.30 + 0.112 f | f ≈ 6.1 |

`/get-session` in the Worker is the cheapest lever by far: it is needed at any N, and it cuts every shard's load (Q12). It does not replace (c): with it, f = 8 still needs N = 2, and the same app with 20M sessions doubles every term.

**The sign-in-only ceilings** (revision 2's table) still bound a sign-in burst on top of the rest. With reconfirmations and the feed taken out, and nothing else running:

| N | Sign-ins/s at 10M sessions (7.9 ms each) | `sensitive` checks/s instead (0.34 ms) |
|---|---|---|
| 1 | ≈ 86 | ≈ 2,000 |
| 4 | ≈ 460 | ≈ 10,600 |
| 16 | ≈ 1,950 | ≈ 45,000 |
| 64 (the maximum, D-c15) | ≈ 7,900 | ≈ 184,000 |

A `claimsVersion` rollout takes 0.38 DO-s/s per shard while it runs, since each shard runs its own at ≤ 150/s. Two other N = 1 limits are unchanged:
- ≈ 33.7M sessions in steady state (D-b22);
- a real gap at 10M sessions takes ≈ 7.1 h to drain (D-b14).

**Where the #217 target sits.** With launches counted, one DO is at ≈ 80 % of its budget at the daily average and over it at any peak factor ≥ 1.4. Sign-ins alone (1M a day) would be ≈ 23–93/s at f = 2–8, under the sign-in-only ceiling of ≈ 86/s only at f ≲ 7. That is review A's point in RA16: the conclusion now rests on the launch rate, not on the peak factor alone.

**With N shards, each limit grows ≈ N times** for any population whose users spread over the shards:
- new users, by D-c3;
- existing users, after the rebalance (§11.3);
- B2B tenants, since SSO users are homed by email (§6.6).

Three limits do not grow with N:
- **One user, or one org's org-tier rows.** An org's endpoints run on O (§6). `get-full-organization` reads the org, up to `membersLimit` (100) members joined to their user copies, the invitations and the teams. It costs an estimated 1–3 ms, not a `sensitive` check's 0.34 ms. So one O serves an estimated **≈ 330–1,000 such calls/s** (RA18, RB13), which c5 measures. A single tenant's sign-ins spread with its users. Its org endpoints load one shard.
- **Legacy orgs.** Orgs created before `enable` stay on shard 0 in v1 (§11.3.7, Q11).
- **Profile sync.** Every user create or update is delivered as one `internal.users.sync` mutation to `opts.shard ?? "global:main"` (`packages/runtime/src/auth-outbox.ts:33,193`). A single app shard sustains ≈ 0.8–1.5k mutations/s (PLAN §20, `docs/spikes/remote/bench.md`). With the default target, **sign-ups plus profile updates above ≈ 1,000/s are capped by `global:main`, not by Auth**, whatever N is. That figure is an upper bound, shared with everything else `global:main` serves (RB15). `shard` already accepts a function of the user (for example `user => "user:" + user.id`), which removes the cap. At N > 1, `ember deploy` warns when the default is kept (D-c16, B8).

Revision 1's example of a 10k/s sign-up burst at N = 64 was wrong (A-N1, B10). At ≈ 7.9 ms each that is ≈ 79 DO-s/s plus 0.30 for reconfirmations, ≈ 1.26 DO-s/s per shard at N = 64: over the ceiling, not at it.

**These numbers are estimates.** R7 measured the per-call costs with the limiter off. #283 measures them at N = 1 with (b) and the limiter on, and Q2's switch rule is written as a budget for the full mix that #283 can measure (§21).

## 2. Shards, tags and placement

### 2.1 Shards

- `ember.shards: N` in `auth.config.ts` (`EmberAuthExtras`, checked in `assertEmberExtras`, `packages/auth/src/define.ts:156`). N is a power of two from 1 to 64 (D-c15); the default is 1.
- It is part of the static settings embedded in the Worker, so the Worker and the DO always agree. `sameStaticSettings` refuses a deploy that changes it outside the migration command (§11).
- Shard 0 is the existing DO, `idFromName(instance)`. Shard k > 0 is `idFromName(instance + ":" + k)`.
  - Every stub still comes from `authStub`/`uncountedAuthStub` (`packages/auth/src/stub.ts:29-33`), which gains a shard argument.
  - Every shard's stub is created with the same location hint: `ember.locationHint` if the app sets one (one of Cloudflare's hint values), and none otherwise (D-c17, B12). With a hint, every shard is created in that region. Without one, the shards are placed near their first callers, and §13 prices the inter-region round trips that can follow.
  - The runtime's own hints (`locationHintFor`, `packages/runtime/src/stubs.ts:10-23`) are for app shards and are unchanged.
- `lazy.ts:106-108` builds the stubs and `worker.ts:261` (`stubOf`) picks one. Both take the shard from the routing step (§3).
- Each shard runs the same boot (`worker.ts:354-370`), DDL, triggers, journal and outbox (`packages/auth/src/ddl.ts:293-318,364-384`, `packages/runtime/src/auth-outbox.ts`). One exception: at N > 1 the DDL omits cross-model foreign keys (§6.2).
- Shards never share rows, except the org tier's member-user copies (§6.3).
- A shard learns its own index from its name at boot. It refuses a request routed to another index with `AuthMisrouted`, a 500 logged with both indexes.

### 2.2 Tags

- `tag(v) = "e" + v.toString(36).padStart(3, "0")`, with v a virtual bucket in [0, 4096).
- An id is `tag(v) + random(29)`.
- `bucketOfTag(id) = id.length === 33 && id[0] === "e" ? parseInt(id.slice(1, 4), 36) : undefined`.
- `shardOf(id) = bucketOfTag(id) mod N`, or shard 0 for a legacy value. For a user id, that shard is G. It serves the user, or, once the user has moved, forwards to the current home from its forwarding row (§11.3.2).
- **The home bucket `hv`** (D-c18). Each user's `_ember_auth_user_meta` row stores a bucket of its current home. Every hook that places a user-owned row reads `hv`, not the user id's tag: sessions (id and token), accounts, factors, passkeys, user-owned API keys and wallets. A user that never moved has `hv` = its id's bucket, so nothing changes for it. After a move, new rows carry T's tag (RA1). c1 adds the row.

**The placement hash is keyed** (B22). The catalog's `bucketOf` is unkeyed Murmur3 (`packages/server/src/directory.ts:13-16`), and Murmur3 has seed-independent multicollisions. An attacker could therefore pick emails or usernames that all land on one shard and aim a sign-up or sign-in flood at 1/N of the users. Auth placement uses its own hash instead:
- `place(key) = uint16(HMAC-SHA-256(K_place, key)[0..2]) mod 4096`.
- `K_place` is 32 random bytes drawn by `ember auth shards enable`, or at the first deploy with N > 1.
- It is stored in every shard's `_ember_meta` and embedded in the Worker as the secret binding `EMBER_AUTH_PLACE_KEY`.
- It never rotates: placement is sticky, so it is not derived from the auth secret, whose generations rotate (D-b12).

In this note, "the key's shard" for a directory key K of kind `kind` is `place(kind + ":" + K) mod N`, written `D(K)`.

The tag stores the virtual bucket, not the physical shard. With N a power of two, the shard of a tagged value is its bucket's low bits, and the shard of a key is the same function of `place`. The Worker's routing (by the tag) and the directory's placement (by the key) therefore always agree. A later split from N to 2N changes only the `mod`, not the tags (freecorps-review on line 78).

**Ids.** Better Auth calls the id generator as `fn({ model })` only (`@better-auth/core` `db/adapter/get-id-field.mjs:66-68`; `BA:context/create-context.mjs:107-120`), so it does not see the row. Ember's `advanced.database.generateId` therefore reads the placement from an `AsyncLocalStorage` scope that the adapter sets for each create (§2.3). A create outside such a scope takes the executing shard's own bucket.

**Ids drawn outside the adapter.** Better Auth 1.7.28 calls `ctx.generateId({ model })` outside a create in a few places (B4). Each has its own handling:

| Call site | When | Handling |
|---|---|---|
| `session`, `BA:db/internal-adapter.mjs:327` | only with `secondaryStorage` and not `storeSessionInDatabase` | Ember refuses `secondaryStorage` (`INJECTED_OPTIONS`, `packages/auth/src/define.ts:72`), so this branch never runs. The id then comes from the adapter's create, under the ALS scope. Ember's `session.create.before` hook still sets **both** `id` and `token` from the user's bucket, so a session created on another shard is placed by its user in any case. |
| `user`, `BA:api/routes/sign-up.mjs:161` | the synthetic user answered for an existing email when `requireEmailVerification` hides duplicates | The id is never stored. No placement needed. |
| `invitation`, organization plugin | without a custom invitation id generator | The create runs on O under the org's ALS scope. |
| `apikey` | with secondary storage only | Refused with it. |

c1 adds a test that fails when Better Auth gains another such call site.

**Session tokens.** A session token is not an id: `createSession` draws `generateId(32)` (`BA:db/internal-adapter.mjs:343`). Ember's `session.create.before` hook replaces the token with `tag(hv) + random(29)`, with `hv` the user's home bucket. Better Auth lets a create-before hook return new data, which is merged over the generated row before the insert (`BA:db/with-hooks.mjs:19-21`); the token is generated at line 343, before that hook runs, so the hook's value wins. That answers freecorps-review's question on line 82. c1 tests it against 1.7.28.

**The Worker must accept 33-character tokens.** `isSessionTokenShape` (`worker.ts:158`) checks for 32 characters today and gains 33. This is a *behavior* row in §15. It ships in c1, before any shard exists, so a rollback to c1's Worker still accepts tagged tokens.

**API keys** (A16). The apiKey plugin's `customKeyGenerator` receives only `{ length, prefix }`, before the adapter's create (`@better-auth/api-key/dist/index.mjs:779,852`), and legacy key lengths vary with `defaultKeyLength`. A tagged key therefore ends with a fixed suffix: `<prefix><random>-e<v in 3 base-36 characters>`. A key without that 5-character suffix is legacy and routes to shard 0 (§11.3). The default generator draws from `a-z` and `A-Z` only (`index.mjs:2398-2399`), so a legacy key from it never ends with that suffix.

**An app's own `customKeyGenerator`** (RA17) is wrapped, not refused. Ember's generator calls the app's and appends the suffix. A legacy key from an app generator could end like a tag, and stored keys are hashed, so `enable` cannot scan for them. So a suffixed key that misses on its tag's shard is retried on shard 0. That lasts while shard 0 holds any legacy API key, a count it publishes. The retry costs one more call per invalid suffixed key, which the limiter bounds. The bucket comes from the endpoint's own context, read through Better Auth's endpoint ALS (`getCurrentAuthEndpointContext`):
- `organizationId` in the body gives an org-owned key, on the org's bucket;
- otherwise the session's user.

**Magic-link tokens and JWT key ids.**
- Magic-link tokens come from `generateToken` and carry the tag at the front, like ids.
- JWT key ids: a `jwks` row id is the JWS `kid` (`BA:plugins/jwt/index.mjs:137`), so a tagged row id is a tagged `kid`.

At N = 1 none of these hooks is installed. Ids, tokens and keys stay exactly as they are.

### 2.3 Placement

| Row | v |
|---|---|
| user, created by email sign-up, admin create, or an SSO or social flow whose start carried the email (§3.2) | `place("email:" + lower(email))`. The request runs on that shard (§3). |
| user, created by a flow that runs on X for another reason (an OAuth callback that runs where its state is, IdP-initiated SAML, phone or SIWE sign-up routed by another key) | `(v_k − v_k mod N) + X`, with `v_k` the bucket of the flow's first unique key: email, phone or wallet. The high bits are kept, so the rebalance (§11.3) can later move the user to its natural shard. |
| user, anonymous | a random v with `v mod N = X`, the random shard the request was sent to |
| session, account, twoFactor, passkey, user-owned apiKey, walletAddress, user-referenced subscription | the user's home bucket `hv` (D-c18), which is the user id's v until the user moves |
| organization | `(v_slug − v_slug mod N) + H`, with H the creator's home |
| member, invitation, team, teamMember, organizationRole, org-owned apiKey, org-referenced subscription, ssoProvider | the org's v. An ssoProvider without an org takes the creating user's v. |
| jwks | the executing shard's own index |
| verification | the executing shard. Routing puts every verification flow on the shard that will consume it (§3). |
| rateLimit | `place("rl:" + key)` (D-c9) |

The adapter sets the ALS placement from the row it creates, its `organizationId`, `referenceId` or `userId` field in that order (the owner rule of §4.1), and for a user from the rule above. Only then does Better Auth's `generateId` run.

**A create whose owner is on another shard** is a remote write (§4.2): direct outside a transaction, deferred until after the commit inside one. For example, an OAuth callback on X creates a session for a user homed at H.

## 3. Routing

The Worker routes each `/api/auth/*` request before it reaches a DO. Two modules hold the rules:
- `packages/auth/src/routing.ts`. Like `password-rules.ts`, it has no imports, so `lazy.ts` and `worker.ts` share it. It holds the static table `AUTH_ROUTES` keyed by path, with one rule per endpoint. Each rule names the route key and the keys the endpoint may create, which are pre-reserved (§4.2).
- The DO's `handle`. It checks the rule and may answer `x-ember-auth-route: <k>`, once, when the key's directory shard is not the home.

The Worker buffers the body (JSON or form, capped at Better Auth's 1 MiB limit), so it can re-send after a redirect.
- A keyed request takes at most one redirect, as in revision 2.
- A request for a moved user takes at most 2 `moved` answers while the user is active, and 3 during a move's handoff, which then answers `AUTH_BUSY` (§11.3.2).
- The Worker follows up to 3 redirects. A fourth is a 500 (`AuthRouteLoop`).

### 3.1 Route keys, in the order they are tried

**Precedence** (CodeRabbit r4826897962). A request runs where the row it acts on lives. Each rule names at most one route key, and these are tried in order: the id the endpoint names (step 1a), then the session (step 1b), then the steps below. The session of a request that runs elsewhere is read from its home by tag, outside any transaction (§4.2).

Example: `accept-invitation` names `invitationId`, so it runs on O, and O reads the caller's session from H.

1. **A tagged credential or id.**
   1. An id in the path, query or body that the endpoint's rule names: `organizationId`, `invitationId`, `memberId`, `teamId`, `referenceId`, `userId`, `id`.
   2. Otherwise, the caller's own credential:
      - the session token from the cookie or the bearer header;
      - the JWT `sid` (for the `sensitive` path, `lookupSession`, `worker.ts:503-546`);
      - an API key (`x-api-key`, `apiKeyById`, `worker.ts:559-571`).

   A legacy, untagged value routes to shard 0. Shard 0 serves it, or, for a user the rebalance moved, answers `moved` with the user's current home. A tagged value of a moved user is answered the same way by the shard its tag names: G for a user id, or the former home for an old session token. The Worker caches the answer per isolate as a hint, and evicts it on a `moved` or `AuthMisrouted` answer (§11.3.2).
2. **A directory key** from the body, for endpoints acting on an identity that is not yet in a session:
   - email (`/sign-in/email`, `/sign-up/email`, `/request-password-reset`, `/send-verification-email`, `/email-otp/*`, `/sign-in/magic-link`, `/sign-in/sso` with an email);
   - username (`/sign-in/username`);
   - phone number (`/phone-number/*`);
   - wallet address and chain (`/siwe/*`);
   - org slug (`/organization/check-slug`);
   - SSO providerId or domain (`/sign-in/sso` without an email, `/sso/saml2/sp/acs/:providerId` for IdP-initiated SAML);
   - the Stripe customer or subscription id, read from an unverified webhook body (`/stripe/webhook`; the DO verifies the signature).

   The Worker sends the request to `D(key)`. That shard looks the key up and either runs the request (no entry, or the entry's home is itself) or answers the redirect to the home. During the migration's backfill, a miss is first checked against shard 0 (§11.2, B7).

   **Sign-in by email** keeps today's two calls in the common case. The Worker's `credentialHash` RPC (`worker.ts:440-501`) goes to `D(email)`, which answers either:
   - the hash, when the user is local; the Worker then sends the sign-in to the same shard;
   - or `{ home }` (with the entry's `owner`), when the user lives elsewhere. The Worker then calls `credentialHash` at the home and sends the sign-in there. That is 3 DO calls, the third being the redirect target (freecorps-review on line 139).

   The `credentialHash` answer type gains the `{ home }` variant in c4.
3. **The email-verification JWT** (B6, A13). `/verify-email?token=` carries a JWT that the Worker reads without verifying, only to route; the DO verifies it.
   - When the payload has `userId`, the request routes by that id's tag. It always does for an email change: Better Auth requires it with `updateTo` (`BA:api/routes/email-verification.mjs:183-193`).
   - Otherwise it routes by `email`.
4. **The route cookies.** Both are `k.mac`: the shard index, with an HMAC under a key derived from the auth secret. A forged value can only misroute, and the misrouted shard refuses or answers Better Auth's normal error.
   1. **`<cookiePrefix>.auth_route`**, a 10-minute flow cookie. The Worker sets it on the answer of each flow that continues in the same browser without a session:
      - the OAuth start (`/sign-in/social`, `/sign-in/oauth2`, `/link-social`, `/sign-in/sso`), whose state, in the database strategy (`BA:state.mjs:57-80`), is a verification row on the executing shard;
      - `/expo-authorization-proxy` (A7, below);
      - a sign-in that answers `twoFactorRedirect`, whose `2fa-` cookie names a verification row on H;
      - `/passkey/generate-authenticate-options`.

      A request whose flow cookie and session tag disagree follows the session.
   2. **`<cookiePrefix>.auth_home`**, a long-lived hint (400 days, the cookie maximum), set with every session cookie. It is **not cleared at sign-out** and names only a shard index, the user's home (RB12). A start with no other key goes there:
      - social and generic OAuth starts;
      - passkey `generate-authenticate-options`;
      - anonymous sign-in.

      So a returning user's OAuth callback creates its session locally, not by a remote write (B17). That includes a user who signed out or whose session expired, which is the common case for a sign-in start. A start without the hint (a new browser or device) goes to a random shard. A hint that names a former home costs one redirect.
   3. **`<cookiePrefix>.auth_org`** names the shard of the session's active org. It is set by `set-active` and org create, and lets the Worker send an active-org request straight to O (§6.3). O checks it against the session it reads from H and redirects once if it is stale. Bearer clients have no cookie jar and pay one more call.
5. **The fan-out probe**, for token-only links that arrive in another browser or app:
   - `/reset-password/:token` and `/reset-password` (token `generateId(24)`, identifier `reset-password:<token>`, `BA:api/routes/password.mjs:59,74-77`);
   - `/delete-user/callback`;
   - `/expo-authorization-proxy`, by the `state` parameter of its `authorizationURL` (A7);
   - the OAuth or SSO callback when the flow cookie is missing;
   - `/one-time-token/verify`;
   - `/magic-link/verify` with a legacy (untagged) token.

   **The probe is the routing decision, not a redirect** (freecorps-review on line 154):
   1. The Worker calls `ownsVerification(kind, token)` on all N shards in parallel. Each shard computes the stored identifier exactly as Better Auth would: plain, hashed or custom, by `verification.storeIdentifier`. It answers whether an unexpired row exists.
   2. The Worker then sends the request once, to the owner. A shard that owns nothing never gets it, so there is no redirect. With no owner, the request goes to shard 0, where Better Auth answers its usual `INVALID_TOKEN`; two owners (a ≈ 2⁻¹⁴³ collision) also get `INVALID_TOKEN`.

   That is N + 1 DO calls and N + 1 subrequests (the Paid plan allows ≈ 10,000 per request; N ≤ 64).

   **The Expo proxy** opens in the system browser with no cookie and no session (`@better-auth/expo/dist/client.js:671-672`). The endpoint reads the verification rows of the start shard (`@better-auth/expo/dist/index.js:24-62`). It is probed by the `state` in `authorizationURL`. Its answer sets the flow cookie in the system browser, so the callback that follows (in the same browser) needs no second probe. Revision 1 sent the proxy to shard 0, which broke Expo OAuth with probability (N−1)/N (A7).
6. **Otherwise, shard 0.** This covers `/ok`, `/error`, `/jwks` (answered from the union, §7.1) and a request with no credential and no key.

### 3.2 Routing table (Better Auth core and audited plugins)

"DO calls" counts every DO request the request makes in the common case: the executing shard, the session read when it runs elsewhere, and remote reads and writes. The limiter's `consume` is counted separately in §13 (one more call with probability (N−1)/N).

| Endpoints | Rule | DO calls |
|---|---|---|
| `/get-session`, `/token`, `/sign-out`, `/list-sessions`, `/revoke-session(s)`, `/revoke-other-sessions`, `/update-user`, `/change-password`, `/verify-password`, `/update-session`, `/delete-user`, `/list-accounts`, `/unlink-account`, `/link-social`, `/get-access-token`, `/refresh-token`, `/account-info` | session tag | 1, as today. `/delete-user` adds the deferred cascade (§6.2). |
| `/sign-up/email` | email. Pre-reserves the email (co-located) and any username (remote with probability (N−1)/N). | 1, plus 2 directory calls (reserve, confirm) for a remote username |
| `/sign-in/email` | email, then `credentialHash` redirect | 2, as today (3 for a user homed away from its email's shard) |
| `/request-password-reset`, `/send-verification-email` | email, redirect | 1 (2) |
| `/reset-password`, `/reset-password/:token`, `/delete-user/callback` | probe | N + 1 |
| `/verify-email` | the JWT's `userId` tag, else its email (redirect) | 1 (2). A change of email also reserves the new email (§5.2). |
| `/change-email` | session tag. The new email is reserved here only when `updateEmailWithoutVerification` is on; otherwise at `/verify-email` (A13, B6). | 1, plus 2 directory calls when the new email's shard ≠ H |
| `/sign-in/social`, `/sign-in/oauth2` (start) | session tag if any, else the home hint, else a random shard. Sets the flow cookie. | 1 |
| `/sign-in/sso` (start) | session tag if any; else the email (§6.6); else providerId or domain through the directory. Sets the flow cookie. The provider row is read from O. | 2 (1 when the start runs on O) |
| `/expo-authorization-proxy` | probe by `state`. Sets the flow cookie. | N + 1 |
| `/callback/:id`, `/oauth2/callback/:id` | flow cookie, else probe | 1 for a user homed on the executing shard. A user homed at H ≠ X adds 1–2 reads and 1–2 writes on H (directory read, account read, account-token update, session create): 3–5 (B17). N + 1 more without the cookie. |
| `/sso/callback/:providerId`, `/sso/saml2/sp/acs/:providerId` | flow cookie; else (IdP-initiated SAML) providerId through the directory | 2–3: the executing shard, the provider read on O, and the deferred member provisioning on O |
| `/sign-in/social` with `idToken` (`BA:api/routes/sign-in.mjs:155-215`) | home hint, else a random shard. The flow runs there with remote reads (§4.2) and creates new users there (D-c3). | 1–5, as for the callback |
| `/two-factor/*` | session tag, else flow cookie | 1 |
| `/passkey/generate-register-options`, `/passkey/verify-registration`, list, delete, update | session tag | 1 |
| `/passkey/generate-authenticate-options` | home hint, else a random shard (A15). Sets the flow cookie. | 1 |
| `/passkey/verify-authentication` | flow cookie. The credential is read from its home through the directory; the session is created on H. | 1, plus 2–3 remote calls when H ≠ the executing shard |
| `/sign-in/username`, `/is-username-available` | username, redirect | 1 (2) |
| `/phone-number/send-otp`, `/phone-number/verify`, `/sign-in/phone-number`, `/phone-number/request-password-reset`, `/phone-number/reset-password` | phone, redirect | 1 (2) |
| `/email-otp/send-verification-otp`, `/email-otp/verify-email`, `/sign-in/email-otp`, `/email-otp/request-password-reset`, `/email-otp/reset-password`, `/forget-password/email-otp`, `/email-otp/check-verification-otp` | email, redirect. The send and the check resolve to the same home. | 1 (2) |
| `/email-otp/request-email-change`, `/email-otp/change-email` | session tag. The new email is reserved at `/email-otp/change-email`, where the update commits. | 1, plus 2 directory calls when the new email's shard ≠ H |
| `/sign-in/magic-link` | email, redirect | 1 (2) |
| `/magic-link/verify` | the token's tag; probe for a legacy token | 1 |
| `/sign-in/anonymous` | home hint, else a random shard. The anonymous user is homed there. | 1 |
| `/siwe/nonce`, `/siwe/verify` | wallet key (`walletAddress:chainId`), redirect | 1 (2) |
| `/multi-session/list-device-sessions`, `/multi-session/set-active`, `/multi-session/revoke` | the active session's tag. The other tokens come from their own cookies and are read by tag (§4.4). | 1, plus 1 per other shard |
| `/api-key/*` | session tag, or the `organizationId` named in the body. `/api-key/verify` and API-key-authenticated requests use the key's suffix tag (legacy keys: shard 0, which forwards a moved owner's keys). | 1 (2 for an org key created from another shard) |
| `/one-time-token/generate` | session tag | 1 |
| `/one-time-token/verify` | probe | N + 1 |
| `/organization/create` | session tag. The org is homed at H; the slug is pre-reserved (§5). | 1, plus 2 directory calls when the slug's shard ≠ H |
| `/organization/check-slug` | slug | 1 |
| `/organization/*` naming `organizationId`, `organizationSlug`, `invitationId`, `memberId` or `teamId` | that tag, or the slug through the directory. The session is read from H. Each endpoint's clauses are in §6.9. | 2 (1 when H = O). Member and user reads are local to O (§6.3). Exceptions: add-member and accept-invitation add the `refAdd` RPC for a user new on O (+1). Invite-member to an email that is not a member's adds a directory lookup (+2). |
| `/organization/*` naming none of these (the active org: `get-full-organization` from `useActiveOrganization`, …) | the `auth_org` cookie, else the session tag (H redirects to O) | 2 with the cookie, 3 without (1 when H = O) |
| `/organization/list`, `/organization/list-user-teams` | session tag. Served from H's membership mirror (§6.4). | 1 |
| `/organization/list-user-invitations` | session tag. Scatter by email (§4.4). | N + 1 |
| `/organization/set-active` | session tag. The member row is read at O by the org's tag. | 2 |
| `/admin/list-users` | shard 0, which coordinates the scatter (§9) | N + 1 |
| `/admin/create-user` | email | 1 |
| `/admin/*` acting on a user (`set-role`, `ban-user`, `unban-user`, `impersonate-user`, `list-user-sessions`, `revoke-user-session(s)`, `remove-user`, `set-user-password`, `update-user`) | the `userId` tag. The admin's own session is read from its home. | 2 (1 when both are on one shard) |
| `/admin/stop-impersonating` | session tag | 1 |
| `/sso/register`, `/sso/providers`, `/sso/update-provider`, `/sso/delete-provider`, `/sso/request-domain-verification`, `/sso/verify-domain` | `organizationId` tag, else session tag | 2, plus 2 directory calls for a new providerId or domain whose shard ≠ O |
| `/stripe/webhook` | customer or subscription id, through the directory | 1 (2) |
| `/subscription/*` | `referenceId` tag, else session tag | 1–2 |
| Any other path | refused at N > 1 when it belongs to an unaudited plugin (D-c10). Otherwise Better Auth's own 404, on shard 0. | — |

**Redirect rate.** A redirect happens only for a user whose home is not its email's shard:
- users created by OAuth or idToken flows on a random shard;
- users created by IdP-initiated SAML or by phone or SIWE;
- users whose email changed;
- legacy users before the rebalance (§11);
- moved users reached by their id or an old token, which take one or two `moved` hops (§11.3.2).

The rebalance moves all of them back to their email's shard (§11.3). A user's session-tagged endpoints, which are the hot ones, never redirect.

## 4. Execution on one shard, and cross-shard adapter operations

### 4.1 The adapter's router and the owner rule

Ember's adapter (`packages/auth/src/adapter.ts`, `createAdapterFactory`; transactions at 100-103) gains a router in front of each operation. The router sits in the inner adapter that `createAdapterFactory` wraps, so Better Auth's fallback joins, which call the inner instance directly (`@better-auth/core` `db/adapter/factory.mjs:349-395`), pass through it too (B2).

**The owner rule** (CodeRabbit r4826897983, B2). Every model has one placement field, and a clause routes by that field's value whatever other tagged fields it carries:

| Model | Placement field |
|---|---|
| user | `id` |
| session, account, twoFactor, passkey, walletAddress | `userId` (a session also by `token`, which carries the same tag) |
| organization | `id` |
| member, invitation, team, organizationRole, ssoProvider with an org | `organizationId` |
| teamMember | `teamId` (a team carries its org's tag) |
| apikey, subscription | `referenceId` |
| verification, rateLimit, jwks | none (local) |

Consequences:
- `checkMembership({ userId, organizationId })` routes to O. So do `member where userId = ? and organizationId = ?` and `teamMember where teamId = ? and userId = ?`.
- `member where userId = ?` alone, with no `organizationId`, is not a placement clause. It is served by H's membership mirror when it is one of the rewritten reads (§6.4), and is `AuthNotRoutable` otherwise.

**Row ids and derived keys** (RB8, RA13). Revision 2's rule routed only by the placement field, so the organization plugin's core clauses were `AuthNotRoutable`. Every org-scoped row carries its org's tag (§2.3), so:
- **A row's own `id` is a placement clause.** That covers `member where id` (`findMemberById`, `updateMember`, `deleteMember`, `BA:plugins/organization/adapter.mjs:271-276,301-330`) and `invitation where id` (`findInvitationById`, `updateInvitation`, `adapter.mjs:753-760,802-815`). It also covers `team where id`, with or without `memberCount < …`, including `incrementOne` (`adapter.mjs:33-91`, `findTeamById` 505-512).
- **Any tagged id of an org-scoped row routes by its tag**, whichever field holds it: `invitation where teamId` (`findInvitationsByTeamId`, `adapter.mjs:714-720`).
- **A unique key derived from org-scoped rows is local on O.** That covers:
  - `teamMember where membershipKey`, an untagged base64url SHA-256 of `(teamId, userId)`, tried before `(teamId, userId)` by `findOrCreateTeamMember` and `addTeamMemberWithLimit` (`adapter.mjs:13-31,640-699`);
  - `organization where slug`;
  - `organizationRole where organizationId and role`.

  Each endpoint that issues one runs on O (§6.9). Off O, a slug goes through the directory and a `membershipKey` is `AuthNotRoutable`, which c3a's test asserts never happens.
- **`user where email` on O** (`findMemberByEmail`, `adapter.mjs:157-175`, used by invite-member and by remove-member by email). It is answered from the member-user copy when the email is a member's. Otherwise it goes through the directory: 2 more DO calls, D(email) and then the home. Invite-member to a non-member pays that, and §3.2 prices it.

§6.9 walks every organization endpoint of Better Auth 1.7.28 to the shard it runs on and the clauses it issues.

The router classifies each `where` clause:

| Where clause | Target |
|---|---|
| The model's placement field, the row's own `id`, or any tagged id of an org-scoped row, equal to a tagged value, possibly with other conditions (AND) | the tag's shard (served locally when the row is local, below) |
| A unique key derived from org-scoped rows (`teamMember.membershipKey`, `organization.slug`, `organizationRole(organizationId, role)`) | local on O; elsewhere, a slug through the directory and anything else `AuthNotRoutable` |
| The placement field `IN (…)` | split by tag; each shard's part goes to that shard, and the results are merged in input order |
| `user where id IN (…)` or a join from member to user, on O | local, served from O's member-user copy (§6.3) |
| A directory key: `user.email`, `user.username`, `user.phoneNumber`, `account(providerId, accountId)`, `passkey.credentialID`, `walletAddress(address, chainId)`, `organization.slug`, `ssoProvider.providerId`, `ssoProvider.domain`, `user.stripeCustomerId`, `subscription.stripeSubscriptionId` | the directory's `(home, owner)` for that key: a local read on D(key), then a point read by `owner` at the home |
| `member where userId`, `teamMember where userId` (the organization plugin's `listOrganizations`, `listTeamsByUser`, `BA:plugins/organization/adapter.mjs:483,615`) | H's membership mirror (§6.4) |
| `verification.identifier` | local. Routing (§3) put the request on the owning shard. |
| Scans of models with no placement field: `deleteMany verification where expiresAt < now` (`BA:db/internal-adapter.mjs:836-842`), the expired-key sweep, rate-limit rows | local. These models are partitioned, not replicated, and each shard's scan cleans its own part (A-N5). |
| A listed scatter read (§4.4) | every shard |
| Anything else | `AuthNotRoutable`, with the model and the fields of the clause |

**Values whose tag does not name the executing shard** (RA1). A user id keeps its tag when the user moves. So the router checks local presence first: a placement value whose row is local (`_ember_auth_user_meta` for a user, the session or alias table for a token) is served locally. Otherwise it goes to its tag's shard, which serves it or answers `moved` (§11.3.2). Legacy values work the same way, with shard 0 as their tag's shard. The router is the only code that knows N. At N = 1 it is not installed (§15 *behavior*).

### 4.2 Remote operations and transactions (R-remote)

**Rule: no cross-shard call while a transaction is open** (A6, B1). Workerd serializes a DO's async `transaction()` (auth-refresh D-b7). An RPC awaited inside one would freeze the shard for the round trip, and two shards each waiting on the other would deadlock until the 2 s deadline. The router enforces the rule. c3's tests assert that no outgoing Auth RPC starts while the adapter's transaction flag is set, and a workerd test runs two shards reserving on each other under load.

**Outside a transaction:**
- **Remote point read**: `Auth.remote({ op: "findOne" | "findMany" | "count", model, where })`, sent to the target shard. The target checks that the clause routes to itself, which refuses a confused caller, and answers the rows. Each answer is cached for the rest of the request.
- **Remote write**: `Auth.remote({ op: "create" | "update" | "updateMany" | "delete" | "deleteMany" | "incrementOne" | "consumeOne", … })`. That is every write operation of Better Auth's adapter (`@better-auth/core` `db/adapter/factory.mjs:434-808`; RB8 found `incrementOne` and `updateMany` missing). The target runs it in its own transaction with its own triggers: the user journal, the (b) feed and the outbox. It answers the rows and **the feed rows the write produced** (`s:`, `u:`, §7.2).
- **Reservations**: `reserve`, before the transaction that will use the grant (§5.2).

**Inside a transaction: record the need, roll back, re-run** (RB4, RB5, RA14). Ember's adapter wraps Better Auth's transaction callback (`adapter.ts:100-103`). Inside it:
- **A remote read** is served from the request's cache.
- **A create or update that sets a directory key** K on a local row needs a grant for K recorded for this request (§5.2). The commit trigger is the backstop for any path that skips the check.
- **A write to a row on another shard** is queued and sent after the local commit, before the answer (below).

**The need is recorded, not thrown.** On a cache miss or a missing grant, the adapter records the need (the read, or K) in the request's ALS state before it raises anything. Revision 2 relied on a `NeedsRemote`/`NeedsReservation` exception reaching the wrapper, and Better Auth catches exceptions inside the callback:
- Sign-up's `createUser` catch (`BA:api/routes/sign-up.mjs:222-238`) turns any non-`APIError` into 422 `FAILED_TO_CREATE_USER`.
- The delete hooks' snapshot read (`BA:db/with-hooks.mjs:207-216`) is `try { findMany } catch {}`. A swallowed miss there skipped the `delete.before` hooks and let the delete commit (RB5).

The adapter then throws a signal. It is an `APIError` subclass so that Better Auth's catches rethrow it (`isAPIError(e) → throw e`), with status 503. It is not 403, because sign-up turns a 403 into its generic duplicate response (`sign-up.mjs:232`). But the wrapper never depends on the signal arriving.

**After the callback returns or throws**, the wrapper checks the ALS flag before it lets the transaction commit. If a need is recorded:
1. It throws inside the transaction, so the transaction rolls back whatever the callback did with the error. A swallowed miss therefore cannot commit, and the delete that skipped its hooks is rolled back.
2. Outside any transaction, it satisfies every recorded need: the reads (cached) and the reservations (grants recorded).
3. It runs Better Auth's callback again.

**A rollback for a re-run is not an abort** (RB4). It keeps the request's grants, unfenced and unused, for the next run. Only the end of the request fences and cancels the grants no commit used (§5.2 step 4). Revision 2's text fenced them at every rollback, so a new OAuth user's second re-run met its own fenced email grant and answered `AUTH_BUSY` every time. Seeded in the model as `rerun-fences`.

**Ids are pinned per (request, model, ordinal)** (RA9, RB6). Ember's `generateId` under the ALS scope returns the same id for the n-th create of a model in a request, on every run. So the reserve names the id the commit will use, and the confirm names it too (§5.2).

**Pre-reservation makes the re-runs rare.** Before the request's first transaction opens, the shard reserves:
- the keys `AUTH_ROUTES` names in the body:
  - sign-up: email and username;
  - phone verify: the phone;
  - SIWE verify: the wallet;
  - org create: the slug;
  - SSO register: the providerId and domain;
  - `/verify-email` with `updateTo`: the new email;
- **the keys whose directory lookups missed earlier in the same request**. This is what covers OAuth. `handleOAuthUserInfo` looks up the account owner (`findAccountOwnerByKey`, `BA:oauth2/link-account.mjs:111`) and the user by email before it opens its transaction (`link-account.mjs:316-329`, `createUser` then `createAccount`). Both lookups miss for a new user, so the email and the account key are reserved before the transaction, and the first run commits.

A miss that never reaches a transaction reserves nothing. A sign-in to an unknown email opens none, so lookups still never reserve (B13).

**Bound.** Every re-run satisfies at least one need that stays satisfied: a grant kept, a read cached. So an endpoint with K distinct unmet needs completes in **at most K + 1 runs**, without contention and without `AUTH_BUSY`. The wrapper allows K ≤ 8, and a ninth distinct need is a bug (`AUTH_BUSY`, logged). Revision 2's fixed limit of 3 runs was used up exactly by a new OAuth user (RB4).

| Endpoint (Better Auth 1.7.28) | Transaction | Keys | Runs |
|---|---|---|---|
| `/sign-up/email` | `BA:api/routes/sign-up.mjs:144` | email (co-located), username (pre-reserved) | 1 |
| OAuth and SSO callbacks, idToken sign-in | `BA:oauth2/link-account.mjs:316-329` | email and account key, reserved from the lookups' misses at 111-130 | 1 |
| `/siwe/verify` | `BA:plugins/siwe/index.mjs:190` | wallet (pre-reserved), email of a new SIWE user (lookup miss) | 1 |
| `/admin/create-user` | `BA:plugins/admin/routes.mjs:198` | email (routed to D(email), co-located) | 1 |
| `/change-password` | `BA:api/routes/update-user.mjs:173` | none | 1 |
| `/update-user` with a username, `/verify-email` with `updateTo`, `/email-otp/change-email` | the update | the new key (pre-reserved from the body or the token) | 1 |
| Organization create, delete-member, delete-org, team member adds | `BA:plugins/organization/adapter.mjs:312,378,641,665` | the slug (pre-reserved); the others none | 1, all local on O |
| A flow whose app hook reads a remote row | any | K distinct reads | ≤ K + 1 |

**What re-runs.** Better Auth gives each run a fresh `pendingHooks` list (`@better-auth/core` `context/transaction.mjs:81-87`), so after-commit work runs once, after the run that commits. That includes the queued `create.after` hooks (`with-hooks.mjs:32-39`). `*.before` hooks, Better Auth's and the app's, run again on every run. The documentation of `databaseHooks` at N > 1 says so: an external effect belongs in an `*.after` hook. c3b adds a test per catch site above (sign-up's `createUser`, the delete hooks' snapshot), each with a need recorded and the exception swallowed.

**Reservations that end unused.** When a request ends, the shard cancels every grant it holds that no commit used (§5.2), so an abandoned pre-reservation holds its key only for the request's lifetime. B13 asked which lookups reserve: none do on their own. Only a request that goes on to open a transaction reserves its missed keys, plus the creates listed above, plus a create or update that sets a key. `/is-username-available` and a sign-in to an unknown email read the directory and reserve nothing.

**Deferred writes** (a write to another shard's row inside a transaction). They are sent just after the local commit, **before the answer is returned**, and reads of them later in the request are served from the request's write cache. A failure (a timeout or an error from the target) turns the answer into a 500 (`AuthPartialCommit`, logged with the flow), while the local part stays committed. Each such flow, and what a retry does:
- **accept-invitation** (`BA:plugins/organization/routes/crud-invites.mjs:295`) runs on O. The member and the invitation are on O, plus `setActiveTeam` on H's session. A retry of `set-active` fixes the session. The accept itself answers `ALREADY_MEMBER`.
- **SSO callbacks** (`@better-auth/sso/dist/index.mjs` transactions at 3001/3020 for SAML, 3945/3965 for OIDC) run on the user's home (§6.6). The member provisioning on O is deferred. On failure the user signs in again: the user and account exist, and provisioning checks the member row before it creates one.
- **Deletes that cascade across shards** (§6.2) are written to the outbox, not deferred, so they survive a crash.

**Hooks.** `databaseHooks` run on the executing shard, where Better Auth calls them.
- Ember's own profile-sync hook skips a row whose owner is not local.
- The owner's journal trigger and its `rowOp` hand the row to the owner's outbox, with the user's `uver` (D-c18). H is the only writer of that user's journal while it is the home. Across a move, per-user ordering holds by `uver`, which the receivers compare (§11.3.4), not by one outbox's order (PLAN §9, contracts.md "Auth").
- An app hook that writes Auth rows through the adapter goes through the same router.

**Calls are bounded.** A remote call has a 2 s deadline. Its failure surfaces through Better Auth's normal error path, a 500 with `AuthRemoteUnavailable`. No remote call is made from the hot path: session checks and refreshes are local to H.

### 4.3 Request lifetime

A request's grants, cache, pinned ids and deferred writes live in the executing shard's memory for the request, across its transaction re-runs (§4.2). A crash loses them. Grants are also recorded in SQLite outside any transaction (§5.1), so D's timeout check finds and fences them. Deferred writes of a crashed request are lost with its answer, which the client sees as a failed request. The flows above say what a retry does.

### 4.4 Listed scatter reads

| Read | Where | Merge | Cost |
|---|---|---|---|
| Invitations by email (`list-user-invitations`) | every shard's `invitation where email = ?` | union | N calls |
| Admin user listing and search (`/admin/list-users`, the dashboard) | every shard, each sorted and limited | k-way merge, cursor | §9 |
| Sessions of the multi-session cookies | by each token's tag | union | 1 per distinct shard |

Each is named in the router. A new scatter needs a design change, not a code change. Revision 1 listed "the organization plugin's check on sign-up" as a scatter; 1.7.28 has no such check (B20).

**Per-shard load** (A19). A scatter or a probe costs every shard one call per request, so each shard sees the global rate of that request, which does not shrink with N. Each call is a cheap read (≈ 0.2–0.34 ms), so the shared ceiling is ≈ 3,000 such calls/s across all of them, at any N. A mobile app hits the probe once per Expo OAuth sign-in (the proxy) and never on its other flows. Invitations and admin listings are pages, not per-request work.

## 5. Uniqueness directory

### 5.1 Tables

**On every shard, the entries for the keys whose shard it is:**

`_ember_auth_dir(kind TEXT, key TEXT, home INTEGER, owner TEXT, state INTEGER, req BLOB, disputed INTEGER, at INTEGER, PRIMARY KEY (kind, key))`
- `state`: 1 pending, 2 active.
- `home`: the shard that holds, or will hold, the row.
- `owner`: the id of the row that holds the key. The reserve names the id the request will commit, which is pinned per (request, model, ordinal) (§4.2). **The confirm and a `held` answer name the committed row, and D sets `owner` from them** (RA9, RB6). So an entry's owner is the holder's row id even if a create path drew another id. The model checks it as part of U2 (`stale-owner`). It is used in three places (B19):
  - a directory lookup answers `(home, owner)`, so the home reads the row by id (§4.1);
  - the commit trigger of the co-located path checks it;
  - `query` asks the holder about that row.
- `req`: the **binding id**, the 128-bit id of the request that acquired the key (below).
- `at`: the time of the last state change. It drives the timeout of a pending entry.

Revision 1's `ver` column is gone (A9, B3, CodeRabbit r4826898059).

| Kind | Key (normalized) | Owner model |
|---|---|---|
| `email` | lowercased email | user |
| `username` | the username plugin's normalized form | user |
| `phone` | E.164 | user |
| `account` | `providerId ‖ accountId` | account (password accounts excluded: their key is the user id) |
| `passkey` | `credentialID` | passkey |
| `wallet` | `address ‖ chainId` | walletAddress |
| `slug` | organization slug | organization |
| `ssoProvider` | providerId | ssoProvider |
| `ssoDomain` | domain | ssoProvider |
| `stripeCustomer`, `stripeSubscription` | Stripe ids | user or organization, subscription |

**Tombstones:** `_ember_auth_dir_seen(kind, key, req, at, PRIMARY KEY (kind, key, req))`. These are the request ids D has answered for a key, kept 10 minutes after the answer. The set outlives the entry, and it replaces revision 1's per-home high-water mark (§5.2).

**On every home:**
- **`_ember_auth_req_grants(req BLOB PRIMARY KEY, kind, key, state, at)`**, with state granted (`g`), fenced (`f`) or used (`u`). A grant is written **outside any transaction**, when the reserve's answer arrives, before Better Auth's transaction opens. Fencing (`f`) is also written outside any transaction. Only the commit's `g → u` runs inside the transaction, and an abort rolls it back to `g`, after which the abort fences it.
- **`_ember_auth_bindings(kind, key, owner, bid, PRIMARY KEY (kind, key))`**: the key bindings of the rows on this home. `bid` is the binding id. It is written in the same transaction as the row change that sets or clears the key, and nothing else touches it. A profile update that leaves the key alone does not change the binding (A9).

**The binding id.** Each acquisition of a key draws a fresh 128-bit random request id r (`crypto.getRandomValues`), in memory, outside any transaction. If the row commits, r becomes its binding id. This holds for the co-located path too, which draws an r it never sends.
- Ids are never reused, after an abort or a crash, because nothing that can roll back produces them. Revision 1 drew `(home, seq)` from a counter inside the transaction (A1, B1); freecorps-review's "counter reset" concern no longer applies.
- A release, a `held` answer and a `free` answer all name the binding id, so a message about one binding can never act on another (B3's VREUSE, CodeRabbit r4826898059).

**Commit triggers.** Each owner model gets a trigger on INSERT and on UPDATE of a key column. The commit refuses (`RAISE(ABORT)`) unless `_ember_auth_bindings` has `(kind, new key, owner = NEW.id, bid)` with one of these:
- a grant `(req = bid, kind, key)` in state `g`, which the trigger sets to `u`; or
- when this home is D(key), a local entry `(kind, key, home = self, owner = NEW.id, req = bid)` written in the same transaction.

The grant is therefore bound to its own request, not to any grant for the key (CodeRabbit r4826898018). A fenced or used grant cannot be reused, and a path that skips the adapter's check cannot commit a key it does not hold (the `commit-without-grant` seeded bug).

**Exemptions.** The generated email of an anonymous user is `anon-<tagged id>@<domain>`. It is unique by construction, so it has no entry and the trigger exempts that exact form (A17). At N > 1, `defineAuth` refuses a custom `generateRandomEmail` (D-c10).

### 5.2 Protocol

For key K, directory shard D = D(K), and home h creating or changing a row that holds K:

1. **Co-located (h = D).** The entry `(home h, owner, req r)` and the row commit in one local transaction. An existing entry for K is a primary-key conflict, answered as Better Auth's error for the model (`USER_ALREADY_EXISTS`, …). This covers every email sign-up (D-c3).
2. **Remote (h ≠ D), before the transaction.**
   1. h draws r, notes the time as `sentAt`, and sends `reserve(h, r, owner, sentAt)` to D. **`sentAt` belongs to r**: every re-send of the same r carries the same `sentAt`. Revision 3's clock model found that a re-send stamped with the current time defeats the age rule (below).
   2. D answers in this order:
      - **duplicate**: a reserve naming the entry's own `(h, r)` gets the grant again;
      - **stale**: a reserve whose r is in the tombstone set, or whose `sentAt` is more than 60 s old on D's clock, gets `stale`, and nothing changes (the `reserve-without-tombstone` seeded bug);
      - **new**: otherwise D adds r to the tombstone set, then either writes `pending(h, r, owner)` and answers `grant` (no entry), or answers `conflict`. Only an **active** entry is marked disputed by a conflict, so D asks its holder at once. A pending entry is asked only after its timeout (B14). That keeps a competitor from fencing an in-progress create.

      An entry that is active for the same home h with another r is a conflict like any other. That covers a re-create whose release has not arrived yet: D asks the holder, which answers `free` once the old binding is gone, and the retry wins (freecorps-review on line 285).
   3. h records the grant (unless r is already fenced) **outside any transaction**.
3. **Commit.** Better Auth's transaction runs. The create or update writes the binding `(kind, key, owner, r)`, and the trigger turns grant r into `u`. In the same transaction, h writes `confirm(r, owner)` to its queue for D. The queue sends it until D answers, and D turns `pending(h, r)` into active with that `owner`. A confirm naming any other request is ignored (the `confirm-without-request` seeded bug).
4. **Abort, and the end of a request.** A rollback **for a re-run** (§4.2) keeps the grant for the next run: no fence, no cancel (RB4; seeded as `rerun-fences`). When the request ends, by an abort or by finishing, every grant it holds that no commit used is fenced, outside any transaction, and `cancel(r)` goes to D's queue. D clears `pending(h, r)` on a cancel. Without the cancel the protocol is still safe and live: D's timeout check finds the entry, and h answers `free` because r is fenced. But a retry of the same sign-up with another username would then see `USER_ALREADY_EXISTS` for its own email for 30 s (A14). The `abort-without-cancel` variant checks that the cancel is only an optimisation: it passes.

   **A request that ends with an unused grant** (a pre-reservation whose create never ran) is handled like an abort when the request ends.
5. **On `conflict` or `stale`.** h retries with a **new** r, up to twice with backoff (200 ms, 800 ms), while D resolves the dispute.
   - If the last answer was `conflict`, h answers the model's conflict error.
   - If it was `stale`, h answers `AUTH_BUSY` (B15). A stale answer means this request's own message was late, not that the key is taken.

   The model treats `stale` as a conflict, because the home's next step is the same for both, a retry with a fresh id (A-N6). The user-visible mapping is D-c14's.
6. **Release.** A delete, or a change of the key (a new email), removes the binding and writes `release(kind, key, h, bid)` to h's queue for D, both in the row change's transaction. D clears the entry only if its `req` is `bid`, whatever its `home`. A user's move (§11.3) changes an entry's `home` and keeps its binding id, so a release from the new home still matches (the `release-without-binding` seeded bug).
7. **Check (D's query).** For a pending entry older than 30 s, or a disputed one, D asks its holder `query(kind, key, r)`. The holder answers in one atomic step:
   - `held`, naming the owner, when `_ember_auth_bindings` has `(kind, key, owner, bid = r)` and the owner row still holds K;
   - `moved(T)` when the binding is a moved marker (§11.3.3): D asks T. A move never answers `free` for a binding it carried (seeded in model R as `free-after-handoff`);
   - otherwise it **fences** r, so a transaction that has not committed yet can never commit with that grant, and answers `free` (the `free-without-fence` seeded bug).

   On `held`, D activates the entry and clears `disputed`. On `free`, D clears the entry if it is still `(h, r)`; a reply about an older binding changes nothing. D never frees a pending entry without asking (the `gc-without-asking` seeded bug) and never replaces a conflicting one (the `takeover-without-asking` seeded bug).
8. **Atomicity.** The Auth DO serializes RPCs against its own transactions (auth-refresh D-b7). A `query` handler runs synchronous SQL only, so "check the binding and fence" cannot interleave with a commit under that grant. This is the one place the note relies on D-b7. No step awaits I/O while a transaction is open.

**Tombstones and message age** (CodeRabbit r4826898040 and r4828402788, B21). A reserve can arrive late: a duplicate in the network, or an RPC queued behind a busy shard's input gate after its caller gave up. D refuses it in either of two cases:
- its r is in the tombstone set, which is kept 10 minutes after D's last answer about r;
- its `sentAt` is more than 60 s old on D's clock.

**The argument.** Every copy of a reserve for r carries r's own `sentAt`, which is no later than D's first answer about r, plus the sender's clock skew. When the tombstone is dropped, 10 minutes after that answer, every copy is more than 10 min − skew old. With skew under 9 minutes, that is over the 60 s limit, so the copy is refused by age.
- The model checks this with a bounded clock (§5.4): tombstones expire `tomb` ticks after the answer, reserves older than `age` are refused, and the sender's clock may run up to `skew` ahead. Correct runs pass with age + skew < tomb.
- Three seeded bugs fail: expiry without the age check, skew beyond the margin, and a re-send stamped with the current time.

Cloudflare's clocks are NTP-synchronised, so a 9-minute margin is ample. Only fencing protects safety, and fencing does not depend on clocks. The age rule protects only liveness, by preventing an orphaned entry. Revision 1's mark was justified by "a request lives at most its 10 s deadline", a deadline the note never defined (B21).

**Queues** (RA15, D-c19). The protocol's messages, here and in §6 and §11, travel in **per-pair queues**: one per (source shard, target shard), durable in SQLite, FIFO, and deduplicated at the receiver by a per-source sequence number.
- They **never park**. Retries back off to at most 5 minutes and continue for as long as the row exists. A queue whose head has failed for 10 minutes is reported in `GET /api/_ember/auth/status` (`stuckQueues`).
- Today's Auth outbox is one FIFO across targets, which parks a row after 10 attempts (`auth-outbox.ts:35-38,177-180,358`). Under it, one down shard would stall every other target, and a parked `release`, `confirm`, `userDeleted` or `refDel` would be lost.
- Deliveries to app shards (profile sync, replicas, #235 triggers) keep today's semantics, made per target.
- The move's control messages have their own queue per pair (§11.3.3).

**Multiple keys.** A create that sets several keys (a sign-up with an email and a username; an org with a slug and an SSO domain) runs the protocol once per key. It commits only when it holds a grant for every key, which the trigger checks per key. On an abort, every grant is fenced and cancelled.

**What the user sees.**
- Two simultaneous sign-ups for one email: one succeeds, and the other gets `USER_ALREADY_EXISTS`, as today.
- An OAuth sign-up racing an email sign-up for the same email: one wins. The OAuth one then follows Better Auth's account-linking rules against the winner, found through the directory.
- A shard down during a reservation: `AUTH_BUSY` after the deadline (D-c14).
- A home that crashed after its grant and before its commit or cancel: the next reserve for that key waits for D's check, ≤ 30 s plus one round trip. A retry inside that window gets the conflict error.

**Abuse.** A pending entry lasts only as long as its request, unless its home crashes. An unauthenticated client can still hold a chosen username for the length of its own sign-up requests. While it does, a competing sign-up retries and may get the conflict error. Better Auth's rate limiter bounds the attempts per client (cluster-wide, D-c9), as it bounds sign-up spam today.

### 5.3 Orphans

There are three kinds:
- **A pending entry whose create never committed.** The cancel clears it. After a crash, D's check finds it after 30 s, and the home answers free and fences.
- **A row whose confirm was lost.** The outbox re-sends it, as with any outbox row.
- **An entry whose row was deleted.** The release is in the outbox, written in the delete's transaction.

There is no background sweep over all entries. A daily alarm per shard audits a bounded sample of active entries (`query`) and logs any mismatch (`AuthDirectoryMismatch`). With bindings, the audit can no longer free a held key because of a profile update (A9). Normal operation produces no mismatch, so one means a bug.

### 5.4 Model check

`docs/spikes/auth-sharding/reservation-model.ts` checks the protocol with the explicit-state checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`).

**What it models.**
- One key, its directory shard D, and two homes A and B.
- A network that can lose or duplicate any message.
- Home crashes: a crash loses the home's in-memory request state and keeps its SQLite (grants, bindings, outbox).
- Two scenarios:
  - `colo`: A is D, with a local atomic entry and row; B is remote;
  - `remote`: D is a third shard.

**Revision 2 steps.**
- The reserve is sent before the transaction.
- Grants are written outside it.
- Each create, and each retry, draws a fresh request id.
- The row holds its binding id.
- **commit and abort** are alternative outcomes of one transaction. An abort rolls back, then fences and cancels. The model deliberately lets either happen at any point, which is intended nondeterminism (freecorps-review on line 180).
- D keeps a tombstone set. Without the clock option, the age rule is abstracted to "a tombstone is kept until no copy of the message can arrive": the set is never pruned.

**Revision 3 steps** (RA9, RB4, RB6, CodeRabbit r4828402788):
- **The owner.** A reserve names the id its run would commit. The confirm and `held` name the committed row, and D sets the entry's owner from them.
- **The re-run.** `reruns: k` lets a granted transaction roll back for a re-run up to k times. The rollback keeps its grant, and the next run may commit with it or roll back again. With `mustCommit` (no competitor, no exogenous abort) and `timely` (D queries a pending entry only after its request has ended), every quiescent state has A's row committed. That is RB4's requirement: a K-key re-run completes without `AUTH_BUSY`.
- **The clock** (`clock: { age, tomb, skew, tmax }`):
  - time advances in ticks, an environment step, up to `tmax`;
  - D drops a tombstone `tomb` ticks after its answer and refuses a reserve older than `age` by its `sentAt`;
  - a sender's clock may run up to `skew` ahead (each reserve is sent in both variants);
  - a re-send carries the request id's own `sentAt`.

**Properties**, checked in every reachable state:
- **U1**: at most one home holds K.
- **U2**: a home that holds K with binding b is named by the entry as `(home, req) = (h, b)`, pending or active, and an active entry's `owner` is the holder's row id (RB6).

**Liveness** (the checker's F12 pass): from every non-quiescent state, the progress steps reach a quiescent state without a cycle, faults excluded. Every quiescent state satisfies **U3**:
- no message, outbox row or request in flight;
- no pending or disputed entry;
- the entry is active exactly when its home holds K with that binding: no orphaned reservation and no unregistered row.

**Symmetry.** In `remote`, A and B are interchangeable. The canonical form of a state is the smaller of its encoding and the encoding with A and B swapped, request ids relabelled. It applies when both homes have the same bounds, and never to a seeded-bug run, whose trace must name the real actors. This was A10's first suggestion.

**Reviewers' counterexamples.** Both now fail on the old protocol and pass on the new one, at the same bounds:

| Counterexample | Old protocol (revision 1) | Revision 2 |
|---|---|---|
| A1/B1, id reused after a rollback. A's `300-review-A-variant-rollback.ts`, `remote 1/2/1`, no faults | U2 violated: "B holds K v2 but the entry does not name it" (A's file, run unchanged) | pass, 74,996 states |
| Same class, seeded as `reservation-in-transaction` | caught: U2, 8 steps | — |
| B3 "VREUSE", a binding that restarts per row, `remote 2/0/2`, no faults | seeded as `binding-restarts-per-row`: U2, 14 steps | pass, 2,905 states |
| A9, a profile update bumps the version the query compares, seeded as `binding-bumped-by-update` | U2, 8 steps | pass (bindings are untouched by updates) |
| B's ROLLBACK variant, `remote 2/1/1`, no faults | U2 in 8 steps (B's run) | pass, 74,996 states |

**Jobs** (one heavy-lock acquisition per job, 5M-state budget, `--job <label>`):

| Scenario | Creates A / B, tries | Faults | States | Time | Result |
|---|---|---|---|---|---|
| colo | 2 / 1, 2 | loss, duplicate, crash | 52,242 | 2.6 s | pass (safety and liveness) |
| colo | 2 / 2, 1 | all three | 421,929 | 25 s | pass |
| colo | 1 / 2, 2 | all three | 2,221,139 | 139 s | pass |
| colo | 2 / 2, 2 | loss, crash | 507,614 | 26 s | pass |
| remote | 1 / 1, 2 | all three | 380,999 | 28 s | pass |
| remote | 2 / 1, 1 | all three | 4,935,612 | 390 s | pass |
| remote | 2 / 0, 2 | duplicate | 39,266 | 1.8 s | pass |
| remote | 2 / 0, 2 | all three | 215,677 | 11 s | pass |
| remote | 2 / 1, 2 | duplicate | > 5M | — | **unchecked at these bounds** |
| remote | 2 / 2, 1 (symmetric) | duplicate | > 5M | — | **unchecked at these bounds** |

**Revision 3's jobs** add the owner, the re-run and the clock. The rows above ran on revision 2's model. Revision 3's additions are inert without re-runs and without the clock, and `colo 2/1/2 all` re-ran on revision 3's model at the same 52,242 states.

| Job | Bounds | Faults | States | Time | Result |
|---|---|---|---|---|---|
| `R3 remote 1/1/1 rerun2 all` | 1 / 1, 1; up to 2 re-runs per request | all three | 448,876 | 43 s | pass |
| `R3 colo 1/1/2 rerun1 all` | 1 / 1, 2; 1 re-run | all three | 31,736 | 1.6 s | pass |
| `R3 remote 2/0/2 rerun1 dup` | 2 / 0, 2; 1 re-run | duplicate | 107,912 | 6.1 s | pass |
| `R3 remote 1/0/1 rerun2 must-commit` | 1 / 0, 1; 2 re-runs; `timely`, `mustCommit` | loss, duplicate | 420 | 0.02 s | pass: A always commits, no `AUTH_BUSY` (RB4) |
| `R3 remote 1/0/2 clock dup` | 1 / 0, 2; clock age 1, tomb 3, skew 1, tmax 5 | duplicate | 28,063 | 1.2 s | pass |
| `R3 remote 1/1/1 clock dup` | 1 / 1, 1; same clock | duplicate | 1,644,502 | 150 s | pass |
| `R3 remote 2/0/1 clock all` | 2 / 0, 1; clock tmax 4 | all three | 2,684,705 | 195 s | pass (it failed before re-sends carried their own `sentAt`) |
| `R3 remote 1/0/1 clock loss dup` | 1 / 0, 1; clock tmax 4 | loss, duplicate | 21,191 | 1.1 s | pass |
| `R3 remote 1/0/1 clock all` | 1 / 0, 1; clock tmax 4 | all three | 24,101 | 1.2 s | pass |

The clock bounds keep `age + skew < tomb`, the margin §5.2's argument needs. A competitor with a clock and retries (`remote 1/1/2` or `2/1/1` with the clock) was not run. With the clock, `remote 1/1/1` alone is 1.6M states, so a competitor with retries is expected over the budget, and it stays **unchecked at these bounds**.

**A10's class** is a duplicate, a delete and re-create, and a retry on one home. It is covered by `remote 2/0/2`, with duplicates and with all faults. There A's re-create conflicts with its own old entry until the release lands, so it retries while late copies of earlier messages arrive. The class is checked with a competitor only without retries (`remote 2/1/1`) or without re-creates (`remote 1/1/2`). The full combination with a competitor (`remote 2/1/2` and `2/2/1` with duplicates) exceeds the budget even with the symmetry reduction, and stays **unchecked at these bounds**. No violation was found before the budget ran out. Per the heavy-lock rule, these jobs were not widened further. Closing the gap needs partial-order reduction with per-channel steps, which is c2's follow-up (§18).

The target bounds (`S_BOUNDS`: 2 / 2, 2 with all faults) are unchecked in both scenarios.

**Seeded bugs**, each at its own smallest bounds, run once under the heavy lock (`--seeded`):

| Bug | Scenario | Caught by | Time |
|---|---|---|---|
| `gc-without-asking`: D frees a pending entry on timeout without asking | remote | U2 (5 steps) | 3 ms |
| `free-without-fence`: the home answers free without fencing the request | remote | U2 (7 steps) | 3 ms |
| `release-without-binding`: D clears the entry on any release from its home | remote | U2 (13 steps) | 339 ms |
| `commit-without-grant`: the commit does not check the recorded grant | remote | U2 (7 steps) | 2 ms |
| `confirm-without-request`: D activates on a confirm naming any request | remote | U2, the owner (13 steps; liveness in 18 before the owner was modeled) | 7 ms |
| `takeover-without-asking`: D replaces a conflicting entry | remote | U2 (6 steps) | 1 ms |
| `delete-without-release`: the delete writes no release | remote | liveness (7 steps) | 1 ms |
| `colo-checks-row-only`: the co-located create checks the user table, not the entry | colo | U1 (5 steps) | 1 ms |
| `reserve-without-tombstone`: D grants a reserve it already answered (revision 1's high-water bug, in its revision 2 form) | remote | liveness (12 steps) | 9 ms |
| `reservation-in-transaction`: revision 1's protocol, the reserve inside the transaction with a rolled-back id (A1, B1) | remote | U2 (8 steps) | 4 ms |
| `binding-restarts-per-row`: a per-row version that restarts at 1 (B3's VREUSE) | remote | U2 (14 steps) | 8 ms |
| `binding-bumped-by-update`: a profile update bumps the version the query compares (A9) | remote | U2 (8 steps) | 3 ms |
| `stale-owner`: D keeps the owner of the first reserve after a re-run commits another id (RA9, RB6) | remote | U2, the owner (7 steps) | 1 ms |
| `rerun-fences`: a rollback for a re-run fences its grant like an abort (RB4) | remote | liveness (9 steps) | 2 ms |
| `tomb-expiry-without-age`: D drops tombstones on time but grants a reserve of any age (CodeRabbit r4828402788) | remote | liveness (15 steps) | 304 ms |
| `skew-beyond-margin`: a sender's clock runs ahead by more than the margin between `age` and `tomb` | remote | liveness (15 steps) | 355 ms |
| `resend-refreshes-sentat`: a re-send is stamped with the current time, not its request's `sentAt` | remote | liveness (18 steps) | 425 ms |
| `abort-without-cancel`: an abort leaves its entry to D's timeout | remote | **passes**, as expected: the cancel is an optimisation (3.5 s) | — |

**Not covered by the model** (RB16). These go to c2's reviewers (§18):
- multiple keys per row, where each key runs its own instance and the trigger requires every grant;
- more than one request in flight per home for the same key. Each request has its own id and grant row, and the commit trigger checks the binding's own grant, so at D two such requests look like two homes. That is an argument, not a check;
- a crash of D: D's state is all SQLite and every step is one transaction, so a crash is a delay, which the interleavings cover;
- the deferred writes of §4.2, which are not part of uniqueness;
- a user's move, which changes an entry's `home` and never its binding. Model R checks it (§11.3.6).

Revision 2 listed the owner and the re-run here. Both are now modeled.

## 6. Organizations

### 6.1 Where org rows live

An organization is homed at O, its creator's home at creation (§2.3). Its member, invitation, team, teamMember and organizationRole rows carry the org's tag. So does every org-scoped plugin row: org-owned API keys, org-referenced subscriptions and SSO providers.

Every organization endpoint that names the org runs on O (§3.2). Its reads are local, by the owner rule (§4.1) and the member-user copy (§6.3). The only remote call is the caller's session, read from H outside the transaction.

`/organization/create` runs on H = O. It pre-reserves the slug when the slug's shard is not H (§5). It creates the org and the creator's member row in one local transaction, and adds the creator to O's member-user copy (local, since H = O) and to H's mirror (local too).

### 6.2 Foreign keys and the cascade replacement

Ember creates Better Auth's tables `withReferences = true` by default (`packages/auth/src/ddl.ts:115-124,190,213,242,259,269`), which emits `REFERENCES user(id) ON DELETE CASCADE`. In 1.7.28 four org-tier columns reference `user`:
- `member.userId`, `teamMember.userId` and `invitation.inviterId` (`BA:plugins/organization/organization.mjs:636-645,755-761,828-834`);
- `ssoProvider.userId`.

At N > 1 these rows live on O while the user lives on H, so the foreign keys would fail on insert, and DO SQLite enforces them (A2).

**At N > 1 the DDL omits exactly these four references.** Every other reference stays, because both of its models share a placement field and therefore a shard:
- session, account, twoFactor, passkey and walletAddress → user;
- member, invitation, team and organizationRole → organization;
- teamMember → team.

**An existing deployment's shard 0 changes its DDL at enable time, keeping its data** (RA8). Revision 2 cited `ddl.ts`'s "foreign keys changed" path, which does not keep the data. It records a problem (`ddl.ts:213-224`), `migrate()` throws `AuthMigrationError` on it, and with `destructive` it drops each table and re-creates it empty (`ddl.ts:259-270`). Followed as cited, `enable` would have deleted every member, team member, invitation and SSO provider.

c7 adds `rebuildWithoutUserFks(table)` instead. It runs once per table, each in one transaction:
1. drop the table's replica journal triggers (`ddl.ts:364-384`);
2. `CREATE TABLE <t>__ember_new` with the N > 1 DDL (no user foreign key);
3. `INSERT INTO <t>__ember_new (<columns>) SELECT <columns> FROM <t>`;
4. `DROP TABLE <t>`, then `ALTER TABLE <t>__ember_new RENAME TO <t>`;
5. re-create the table's indexes and its journal triggers.

The triggers are dropped first, so the copy is not journaled as deletes and inserts, and the replicas see nothing. None of the four tables is referenced by another table's foreign key, so the drop cascades nowhere. `PRAGMA foreign_keys` is not touched, since DO SQLite does not allow changing it inside a transaction. The new table's remaining foreign keys (to `organization`, `team`) are checked as the rows are inserted, and they hold already.

**Test** (c7): a populated N = 1 database (members, teams, team members, invitations and SSO providers, with foreign keys) is rebuilt by the function. The test then checks that:
- the row sets are identical, by a digest of every row;
- `PRAGMA foreign_key_list` lists exactly the expected keys;
- the indexes and triggers exist;
- no journal row was written;
- the organization plugin's flows pass against the result.

A workerd test runs the same rebuild on a real DO.

**The cascade they gave**, replaced by an outboxed fan-out. `internalAdapter.deleteUser` (`BA:db/internal-adapter.mjs:292-316`) deletes sessions and accounts itself and relies on the cascade for the rest. That path is reached from `/delete-user`, admin `remove-user` and the anonymous plugin's delete-on-link.
1. **H knows every shard that references a user.** `_ember_auth_refs(userId, shard, PRIMARY KEY (userId, shard))` on H lists each O that holds a row referencing the user: a member, a teamMember, an invitation by the user, or an SSO provider the user registered.
   - **O registers before it commits** (RA7, RB7). Before the transaction that stores the first row referencing U, O sends a synchronous `refAdd(U, O, v)` RPC to U's home, routed by U's id like any request (through G for a moved user). `v` is O's ref counter. H records O in `_ember_auth_refs`, in its own transaction, and answers with one of:
     - U's row and `uver`;
     - `userDeleted`, when U's meta row is a tombstone;
     - `AUTH_BUSY`, when U is being moved.

     This replaces revision 2's outboxed `refAdd`, written with the member row. When H = O, the call is local (RB17).
   - It removes itself with `refDel(U, O, v)` through its queue when the last such row goes. H keeps the newest `v` per (U, O), so a late `refAdd` cannot undo a `refDel`.
2. **The user delete on H** writes `userDeleted(userId)` to its queue for each shard in `_ember_auth_refs`, in the delete's transaction. U's meta row stays as a tombstone for 30 days (D-c18).
3. **O applies it** in one transaction:
   - delete `member` and `teamMember where userId`, `invitation where inviterId`, and `ssoProvider where userId`;
   - delete the member-user copy (§6.3), and journal every delete for the replicas;
   - keep a tombstone for U for 10 minutes.

   Applying it twice changes nothing.

**The race of RA7 and RB7, closed.** A delete either commits before H registered O, or after.
- **Before**: the `refAdd` RPC answers `userDeleted`, and O commits nothing.
- **After**: O is in H's refs, so the delete sends `userDeleted` to O. If it arrives before O's commit, O's tombstone refuses the commit. If it arrives after, O deletes what it committed.

The commit must follow its registration within 60 s on O's clock, or O registers again. The tombstone outlives that window by 9 minutes, so a delivery during the window always refuses the commit.

So no member row and no copy of a deleted user's personal data survives the `userDeleted` delivery, which takes seconds, or longer while O is down. Revision 2 left them forever. The model seeds the old protocol as `refadd-async` (model R, §11.3.6).

**A registration without a commit** (O crashed, or its request failed) leaves an extra entry in H's refs. It is harmless. H's updates to O are dropped, because O does not reference U, and O answers them with `refDel`. A delete sends a `userDeleted` that changes nothing.

**Consistency.** Between H's commit and O's apply (the outbox delay: seconds, longer while O is down), O still has the member rows of a deleted user. That is harmless:
- The user's sessions are gone with the user on H, so it cannot act.
- O's member-user copy still holds its row, since the copy goes in the same apply. `listMembers` and `findFullOrganization` therefore never meet a member without a user, so the `"User not found for member"` error A2 describes cannot happen.
- The org's replicas lag by the same delay.

### 6.3 The member-user copy on O

`_ember_auth_member_users` on O holds a copy of the user row of every user that a row on O references, with the columns Better Auth reads plus `uver`, the user's per-user version (D-c18). Its users are the ones in `_ember_auth_refs` on their homes.

**What it serves** (A5, B2). On O, the adapter answers from the copy:
- `user where id IN (…)`: `listMembers` and `findFullOrganization`, `BA:plugins/organization/adapter.mjs:221,449`;
- member → user joins: `findMemberByOrgId`, `findMemberById` with `join: { user: true }`, `adapter.mjs:247-258,270-279`. These go through Ember's `IN` join (`packages/auth/src/adapter.ts:183-217`) or Better Auth's fallback join, and the router sees both (§4.1).

A user read on O by an id that is not in the copy goes to the user's home by tag. In practice that is the session's own user, read with the session.

**`get-full-organization`**, which `useActiveOrganization` calls on every app load (`BA:plugins/organization/client.mjs:52`), therefore runs entirely on O:
- the org, its members, invitations and teams, and the members' users, from the copy;
- plus the caller's session from H.

That is **2 DO calls** (1 when H = O), whatever the number of members m and the number of shards N, and never a scatter.

**How the copy is fed.** H is the only writer of a user row while it is the home. Every change increments the user's `uver`, which moves with the user (D-c18). Revision 2 used `hseq`, a per-shard sequence, which restarts low on a move's target (RA5, RB1 case 3).
1. **A row referencing user U is added on O** (accept-invitation, add-member, SSO provisioning, an invitation by U, a team member). The `refAdd` RPC of §6.2 answers U's current row with its `uver`. O writes the copy row in the same transaction as the member row, unless O already references U.
2. **While that request is pending**, O keeps the newest user row it receives for U. Model R found this: without it, an update that H sent between the registration and O's commit was dropped as "not referenced", and the copy stayed stale.
3. **Every later change of U on its home** is sent, with its `uver`, to each shard in `_ember_auth_refs`, through the home's queue for that shard (§5.2). A move carries the refs to the new home (§11.3.5).
4. **O applies a user row only if U is still referenced on O, or has a pending add, and the row's `uver` is higher than the copy's.** Re-deliveries, reorders, deliveries from a former home and the `refAdd` answer all converge to the newest row.
5. **The last row referencing U leaves O** (leave, remove-member, org deletion). O deletes the copy row and writes `refDel(U, O, v)` in the same transaction. A user row that arrives after that is dropped by step 4's first test, so **a removed member cannot reappear** (B5).

   A later re-add goes back to step 1 with a higher `v`, so H keeps the newer reference whatever order the `refDel` and the new `refAdd` arrive in.

**Staleness.** A profile change on H reaches O's copy within the outbox delay (seconds; longer while O is down). Until then O shows the member's old name, email or image. Access decisions never read the copy: they read the member row (role) and the caller's session, both exact.

**Cost.**
- One more row write on O per member added, and per user update per org of the user (≈ $1 per million).
- One delivery per user update per org shard.
- One RPC to the user's home per first reference on O. That is +1 DO call for add-member and accept-invitation, except when H = O, and it replaces revision 2's prefetch.

### 6.4 The membership mirror on H

`_ember_auth_memberships(userId, orgId, orgName, orgSlug, orgLogo, role, teamIds, oseq, PRIMARY KEY (userId, orgId))` on each user's home H.

O writes it through its queue to U's home, in the transaction that creates, changes or deletes the member row or the user's team memberships. It sends the same row again when the org's name, slug or logo changes. `oseq` is O's journal sequence: orgs do not move in v1, so it only grows. H keeps the newest row per (user, org).

**Deletes leave a tombstone** (RB14). A delete keeps the mirror row as a tombstone with its `oseq` and no columns. "My orgs" skips tombstones, and an upsert with a lower `oseq` is dropped. Two channels can bring an old upsert after the delete: the direct send before the answer (below) and the queue's re-send. A direct send carries its `sentAt` and is refused after 60 s. The tombstone is kept 10 minutes, so it outlives any direct send, and the per-pair queue is FIFO, so it cannot reorder. The tombstones move with the user (§11.3.5).

For a flow that answers the acting user, the row is sent right after the commit, before the answer, so the next request from that client sees it. Those flows are:
- accept-invitation;
- create;
- leave;
- remove-member, when it acts on oneself.

The outbox also re-sends the row after a crash.

**What it serves:**
- **`/organization/list`** ("my orgs"). The plugin's `listOrganizations` reads `member where userId` with `join organization` (`BA:plugins/organization/adapter.mjs:483`). On H the router answers it from the mirror, with the org summary columns: **1 DO call**, local.
- **`/organization/list-user-teams`** (`listTeamsByUser`, `teamMember where userId`, `adapter.mjs:615`). Also from the mirror: 1 call.
- **The cascade's target list**, a subset of `_ember_auth_refs` (§6.2).

**What it does not serve:**
- **`set-active`**. It reads the member row at O, by the org's tag (2 calls). The mirror is not authoritative for access.
- **#235's authorization** (§10.1).

**Staleness.** Another user's membership change (an admin removing a member) reaches that user's mirror within the outbox delay, which is seconds. "My orgs" for that user can be stale for that long. Every access check reads the member row on O, which is exact.

### 6.5 L3 replicas

Today the single Auth DO journals the organization, member, invitation, team, teamMember and user rows. It turns them into replica deliveries to the org's app shard under the source name `"auth"` (`packages/runtime/src/auth-replicas.ts:1-15`, `auth-outbox.ts:323`; journal triggers at `packages/auth/src/ddl.ts:364-384`).

The applier does not compare row versions. It orders each source by its outbox sequence with a `prev` continuity check, replaces accepted rows unconditionally, and on resync deletes rows the page did not carry (`packages/server/src/replica.ts:299-306,321-334,426-445`). Revision 1 had two senders per org (O for member rows, H for user rows) and assumed per-row versions that do not exist (B5, CodeRabbit r4826898074).

**At N > 1 each org's replicas have one source, O.**
- **A source name per shard** (RA12, RB10, CodeRabbit r4828417060). **Shard 0 keeps the source name `auth`, and shard k > 0 drains under `auth:<k>`.** No source sequences ever interleave in one stream. Keeping `auth` for shard 0 means there is no `auth` → `auth:0` transition:
  - every org replicated today keeps its source, its watermark and its rows;
  - `enable` triggers no resync, which RB10 priced at one full resync per org shard.
- **The server matches a source family** (c5b). Today a replica table binds exactly one source:
  - codegen declares `source: "auth"` (`packages/auth/src/codegen.ts:245`);
  - the applier's `tableOf` refuses a delivery whose source is not that string (`packages/server/src/replica.ts:304-306`);
  - the resync selection `replicaTablesOf` filters the same way (`replica.ts:126-130`).

  So deliveries from `auth:3` would be refused. c5b adds `sourceMatches(declared, actual)`, true when `actual` equals `declared` or starts with `declared + ":"`. `tableOf` and `replicaTablesOf` use it, and codegen keeps `source: "auth"`, now meaning the family.
- **The applier's state stays per actual source.** The state row, the `prev` continuity check and the resync delete are keyed by the source a delivery names (`auth`, or `auth:3`), so they are unchanged. Each org shard receives from exactly one source, its O, and that never changes in v1, since orgs do not move.
- **Contracts.** contracts.md "Auth" gains the family rule. `REPLICATED_SOURCE` (`global:main`) is unaffected.
- **One source per org.** Every replica row of org X comes from O alone, in O's commit order:
  - the organization, member, invitation, team and teamMember rows;
  - the members' user rows.

  O journals its member-user copy (§6.3) like any other table. A change of user U on H reaches `org:X` as: H updates U, H's outbox delivers to O, O updates its copy, O journals the copy, O's converter delivers to `org:X`.
- **Resync** of `org:X` from O's snapshot covers every row of the org, users included, since the copy is complete for the org's members. It deletes nothing another source wrote, because there is no other source.
- **Removal.** On a member delete, O deletes the member row and, when U has no other row on O, the copy row, both in one transaction, and journals both. The "remove `auth:user` when the user has no other membership" rule (`auth-replicas.ts:9`) is evaluated on O, which holds every member row of the org.
- **Order.** The user row reaches `org:X` before or with the member row, since both are journaled on O and the copy row commits with the member row. That is today's guarantee (freecorps-review on line 416).

**H does not journal its own user rows for replicas** (RB17). At N > 1, H's replica trigger on `user` is off. O's member-user copy journals the `user` model instead, so H is never a second source for `auth:user`. At N = 1 nothing changes.

The replica contract (contracts.md "Auth": which models, which shard, ordered per source) changes in two ways: the source names, and the family match. That is §15 row 16 and §20 item 10.

### 6.6 SSO tenants

An SSO tenant's users are homed **by email**, like everyone else's. Only the org's rows (the provider, members, invitations, teams) live on O. Revision 1 homed them at O, which put a whole tenant on one shard (A8).
- **SP-initiated sign-in with an email** (`/sign-in/sso` with `email`, the "enter your work email" form) routes by the email (§3.1). The start runs on the user's home (an existing user) or on D(email) (a new user), and reads the provider row from O by its domain through the directory. The callback follows the flow cookie back to that shard. `handleOAuthUserInfo` creates or updates the user and the account locally. The member provisioning on O is a deferred write (§4.2), checked first by a read of the member row at O (prefetched). Better Auth's `assignOrganization…` checks for an existing member before it creates one (`@better-auth/sso/dist/index.mjs:220-230`).
- **IdP-initiated SAML, and starts by domain or providerId without an email**, run on O, the only shard that can find the provider. They create a new user on O, with a `v` that keeps its email bucket's high bits (§2.3). Those users are tenant-concentrated until the rebalance moves them to their email's shard (§11.3), which `ember auth shards rebalance` does for every misplaced user, not only legacy ones.

**The per-tenant ceiling** (RA18, RB13). One shard carries a tenant's org endpoints, plus the first sign-ins of its IdP-initiated users until the rebalance. `get-full-organization` reads:
- the org;
- up to `membersLimit` (100) members joined to their user copies;
- the invitations and the teams.

That costs an estimated 1–3 ms per call, not the 0.34 ms of a session read, so one O serves an estimated **≈ 330–1,000 such calls/s**. c5's bench measures it at 10, 100 and 1,000 members.

Its users' sessions, reconfirmations and `sensitive` checks spread across the shards. #243's morning-burst scenario (thousands of members of one tenant at 9:00) is therefore bound by O only for org-endpoint calls, at a few hundred to a thousand per second. That is the same per-org ceiling as today's single DO, without the rest of the app's load on it.

### 6.7 Invitations to an email with no user yet

The invitation lives on O with its email. The invitee signs up, homed at its email's shard (D-c3).
- `/organization/list-user-invitations` is the listed scatter by email (§4.4).
- `get-invitation`, `accept-invitation` and `reject-invitation` route by the invitation id's tag to O. O checks the invitation's email against the session's user, read from H with the session.

A user who never asks for the list still gets an invitation emailed as a link that carries its id, which routes by tag.

**Cost.** The scatter costs N calls per list. It is a page that lists pending invitations, not a hot path. If an app calls it on every render, a follow-up can add a pointer from the email's directory shard (§19).

### 6.8 Org deletion

`deleteOrganization` deletes the org's rows on O, which is local. Its queues then send:
- a mirror delete to each member's home;
- `refDel` for each user who has no other row on O.

Both are batched per home.

Sessions on other homes whose `activeOrganizationId` names the org keep the dangling id, as today with one DO. Better Auth clears only the caller's session. The `auth_org` cookie of such a session sends its next active-org request to O, which no longer has the org and answers as Better Auth does today.

### 6.9 Every organization endpoint of Better Auth 1.7.28 (RB8)

The table follows each endpoint of the organization plugin (`BA:plugins/organization/organization.mjs:21` and `routes/crud-*.mjs`) to the shard it runs on and the adapter clauses it issues (`adapter.mjs` line numbers), classified by §4.1.
- "Active org" means the route takes the `auth_org` cookie, else the session's `activeOrganizationId` read on H.
- "O-local" means every clause is served on O by the owner rule, a row's own id, a derived key, or the member-user copy.
- The caller's session is always read from H, outside the transaction: +1 DO call when H ≠ O.

| Endpoint | Runs on | Clauses (adapter.mjs) | Remote |
|---|---|---|---|
| `create` | H (= O) | `organization` create (142), slug (132, pre-reserved), `member` create (292) | slug reservation when D(slug) ≠ H |
| `check-slug` | D(slug) | `organization where slug` (132), a directory key | none |
| `update` | O (`organizationId` or active org) | `organization where id` (358-366), `member where userId and organizationId` (417-428) | a new slug is reserved |
| `delete` | O | `member`/`invitation where organizationId`, `organization where id` (377-401) | mirror deletes and `refDel` through queues (§6.8) |
| `get-full-organization`, `get-organization` | O (`organizationId`, `organizationSlug` through the directory, or active org) | `organization where id` or `slug` (432-447), `member where organizationId`, `user where id IN` (450, copy), `invitation`/`team where organizationId` | none |
| `list` | H | `member where userId` joined to `organization` (482-492): the mirror | none |
| `set-active` | H | `member where userId and organizationId` (417, routes to O); `updateSession` (404) local | 1 point read on O |
| `get-active-member`, `get-active-member-role` | O (active org) | `member where userId and organizationId` with `join: user` (247-258) | none |
| `list-members` | O | `member where organizationId` (188-215), `user where id IN` (222, copy) | none |
| `leave` | O | `member where userId and organizationId` (417); `member where id` (311-330, own id); `team where organizationId`; `teamMember where userId and teamId` (335-350) | mirror delete and maybe `refDel` |
| `remove-member` | O | `member where id` (271-276, own id), or by email: `user where email` (160, copy), then `member where organizationId and userId` (168-175) | as `leave` |
| `update-member-role` | O | `member where id` (301-309, own id) | mirror update |
| `invite-member` | O | `user where email` (160: the copy for a member, else the directory, +2 calls); `invitation where email and organizationId and status` (762-779); `invitation` create (736-751) | the inviter's `refAdd` if new on O |
| `accept-invitation` | O (`invitationId` tag) | `invitation where id` (753-760); `member` create; `updateInvitation` (802-815); `setActiveTeam` on H deferred (§4.2) | `refAdd` RPC to H (§6.2); mirror upsert |
| `reject-invitation`, `cancel-invitation`, `get-invitation` | O (`invitationId` tag) | `invitation where id` (753-760), `updateInvitation` (802) | none |
| `list-invitations` | O | `invitation where organizationId` (793-800) | none |
| `list-user-invitations` | every shard | `invitation where email` (723-734): the listed scatter (§4.4) | N calls |
| `create-team` | O | `team` create (494-503) | none |
| `update-team`, `remove-team` | O (`teamId` tag) | `team where id` (524-555, own id); `teamMember where teamId` (539-547) | none |
| `list-teams` | O | `team where organizationId` (556-566) | none |
| `list-team-members` | O (`teamId` tag) | `teamMember where teamId` (587-595) | none |
| `add-team-member` | O (`teamId` tag) | `teamMember where membershipKey` (13-20, derived key, local), then `where teamId and userId` (23-31); `incrementOne team where id and memberCount < …` (41-91, own id); `findOrCreateTeamMember`/`addTeamMemberWithLimit` (640-699) | the user's `refAdd` if new on O; mirror upsert |
| `remove-team-member` | O (`teamId` tag) | `teamMember where teamId and userId` (700-712); `team where id` decrement | mirror upsert |
| `set-active-team` | H | `team where id and organizationId` (505-522, routes to O); `updateSession` (584) local | 1 point read on O |
| `list-user-teams` | H | `teamMember where userId` (614-626): the mirror | none |
| `create-role`, `update-role`, `delete-role`, `get-role`, `list-roles` | O | `organizationRole where organizationId` (`routes/crud-access-control.mjs:95-654`), plus `and role`, a derived key | none |
| `has-permission` | O (active org) | `member where userId and organizationId` (417); `organizationRole where organizationId and role` | none |

No endpoint issues a clause that the rules of §4.1 answer with `AuthNotRoutable`. c5b turns this table into a test: it runs every endpoint at N = 4 with the router's trace on, and asserts the shard each clause went to.

## 7. Slice (b) at N > 1

Each Auth shard runs (b) as written (D-c7). This section lists only what crosses shards.

### 7.1 Keys and JWKS

- Each shard has its own JWT keys. Their `kid` is the tagged `jwks` row id (§2.2), so the Worker's verifier (`packages/auth/src/verify-core.ts`) fetches an unknown `kid` from the shard its tag names, not from a fixed DO.
- The isolate keeps one key cache per shard it has seen.
- `EMBER_AUTH_JWKS`, embedded by the CLI, is the union of every shard's published keys.
- `GET /api/auth/jwks`, which third parties read, is answered by the Worker from the union. The Worker fetches the union from all N shards in parallel and caches it like the embedded set (15 min, colo cache).
- Each shard's grant key `Kr` has a tagged `kid` too. The Worker checks a grant with its session's shard's `Kr`, taken from that shard's `signingKey()` answer.

### 7.2 Feed, snapshots, admission, claimsVersion

- **Feed.** Each shard's feed holds the rows of its own sessions and users. A session's revocation, a user's change and a grant all live on H, so (b)'s bound B holds per session unchanged.
  - The isolate keeps one snapshot per shard, chosen by the grant's tag.
  - The colo cache keys already name the Auth DO (`…/feed/<instance>/…`, auth-refresh §3.4), so each shard has its own entries.
- **Each shard's window is sized by its own feed rate** (RA2, A12, CodeRabbit r4826898080). (b) gives one snapshot a window of 16 pages of 4,096 rows, a spill filter of 2²³ bits (1 MiB) and a spill cap of 2²⁰ keys (auth-refresh §3.3). Revision 2 cut all three to 1/N per shard, on the grounds that each shard writes 1/N of the rows. That is false for shard 0 between `enable` and the end of the rebalance, since it carries every legacy session. At 1/N sizing, shard 0's window covered less than the ≈ 270 s refresh cadence. About 22 % of its refreshes then fell to the DO path, ≈ 18 DO-s/s at the #217 target (RA2).

  Revision 3 sizes each shard k by load:
  - **Window:** `pages_k = clamp(ceil(r_k × 600 / 4096), 1, 16)`, with `r_k` the shard's measured feed rate in rows/s (an hourly maximum of 10-minute averages). The window then covers 600 s, twice the refresh cadence. A shard publishes `pages_k` in its feed head, and the Worker sizes that shard's snapshot from it. The size grows at once and shrinks only after an hour below the threshold.
  - **Filter and spill cap:** 2¹⁹ bits and 2¹⁶ keys per window page. That is (b)'s ratio, so the false-positive share at the cap stays at auth-refresh's 22 %, and a window that covers the cadence rarely consults the spill.
  - **Shard 0 is pinned at 16 pages**, (b)'s N = 1 sizing, from `enable` until the rebalance reports done, whatever its rate says. The CLI clears the pin at the end of the rebalance.

  **Worst-case isolate memory**: the window pages at ≈ 375 KB each, plus their filters at 64 KiB per page, ≈ 440 KB per page. Over all shards that is at most 16 pinned pages plus one page per other shard, plus the pages the total feed rate R needs: `16 + (N − 1) + ceil(R × 600 / 4096)`. The #217 target writes R ≈ 23 rows/s on average (auth-refresh §3.3), and f × that at a peak:

  | N | Target (R ≈ 23/s) | Peak 4× (R ≈ 92/s) | Peak 8× (R ≈ 184/s) |
  |---|---|---|---|
  | 1 (today) | 16 pages, ≈ 7 MB | 16 pages, ≈ 7 MB | 16 pages, ≈ 7 MB |
  | 4 | 23 pages, ≈ 10 MB | 33 pages, ≈ 15 MB | 46 pages, ≈ 20 MB |
  | 16 | 35 pages, ≈ 15 MB | 45 pages, ≈ 20 MB | 58 pages, ≈ 26 MB |
  | 64 | 83 pages, ≈ 37 MB | 93 pages, ≈ 41 MB | 106 pages, ≈ 47 MB |

  After the pin is cleared, the 16 drop to shard 0's own pages, ≈ 6 MB less. Key caches add a few KB per shard. 47 MB is under 40 % of the isolate's 128 MB. That bound, more than the floors, is why D-c15 caps N at 64. c4 measures isolate memory at N = 64 with every window full, and shard 0 at N = 16 with legacy traffic and the rebalance running.

  **A burst confined to one shard** (one tenant's mass change) grows that shard's window to the 16-page cap, like today's single window, before any grant falls back. Above the cap, its grants fall back to that shard's DO path. That is (b)'s documented degradation, on that shard's sessions.
- **The rebalance's feed budget.** A move writes one `u:` row on its source (§11.3.3). With shard 0 pinned at 16 pages, the window covers 600 s while shard 0 writes ≤ 109 rows/s. That leaves ≈ 100 moves/s off-peak, which is the rebalance's default rate (§11.3.9).
- **Grant reset (auth-refresh §5.1).** The DO adds `x-ember-grant-reset` when the caller's `s:` or `u:` row lies in its own feed's new range. A remote write (§4.2) lands on another shard's feed. So every remote write answers the feed rows it produced, and the executing shard adds those to its reset check. Example: accept-invitation on O updates the session on H.
- **Admission** (D-b11, D-b13) runs per (isolate, shard), against each shard's own ceiling. The DO-path capacity grows N times.
- **`claimsVersion`.** The value is one per app, set in `auth.config.ts`. Each shard records it at its own boot and runs its own rollout, at ≤ 150/s and over `W_k = n_k / 150`. With sessions spread evenly, a bump finishes N times sooner. Each shard's rollout costs that shard 0.38 DO-s/s while it runs (§1).
- **D-b22's supported scale** becomes ≈ 20M sessions per shard. `beyondSupportedScale` is reported per shard. `GET /api/_ember/auth/status` lists shards with the highest first.
- **D-b14.** A real gap on one shard (its epoch changes) sends only that shard's sessions to its DO path. A fleet-wide event (an emergency rotation, §7.3) drains in ≈ 7.1 h / N at 10M sessions.

### 7.3 Rotations

`rotateJwks` (`worker.ts:377-391`) and the runtime's rotation endpoint fan out to every shard.

- **Normal rotation.** Each shard retires its keys and mints a new one. The CLI rewrites `EMBER_AUTH_JWKS` with the union.
- **Emergency rotation.** Every shard must confirm `{ emergency: true }`. `deletedKids` is the union. The CLI's `/jwks` check checks the union. A shard that fails to confirm fails the command, which names the shard. Re-running it is safe: a shard that already rotated rotates again, which is an accepted cost in an incident.
- **Secret rotation (D-b12).** The CLI deletes the old generations only after **every** shard answers a `wrappedUnder` equal to the newest generation. The rotation call wakes each shard, so its boot re-wrap runs (auth-refresh §4.3 step 1), including on shards that served nobody yet. The answer type carries `{ wrappedUnder, shards: [{ shard, wrappedUnder, deletedKids? }], missingShards? }`. Its top-level `wrappedUnder` is the oldest generation among the shards that answered, or `null` when any shard is missing.

  **A shard that cannot be reached** (freecorps-review on line 466) appears in `missingShards`. The CLI then keeps every old generation, exits non-zero naming the shard, and tells the operator to re-run the command when the shard is back. Old generations are deleted only after a run in which every shard answered. A down shard therefore delays the clean-up and never strands a session.

## 8. Plugin audit

The classes:
- **per shard**: the plugin's rows are user- or org-keyed, and its flows run on the owner's shard;
- **directory**: it adds keys to §5;
- **fan-out**: it needs a probe or a scatter;
- **unsupported**: `defineAuth` throws at N > 1 (D-c10) with `defineAuth: plugin "<id>" is not supported with ember.shards > 1 (<reason>); see docs/design/auth-sharding.md §8`.

| Plugin | Class | How |
|---|---|---|
| `organization` | per shard (by org), directory (slug), fan-out (invitations by email) | §6: owner rule, member-user copy on O, membership mirror on H, the four cross-shard foreign keys dropped with the outboxed cascade, one replica source per org. Teams and dynamic roles are org rows. `setActiveOrganization` is `updateSession(token)` on H (`BA:plugins/organization/adapter.mjs:404-405`). Accept-invitation defers `setActiveTeam` (§4.2). |
| `admin` | per shard, fan-out (listing) | User actions route by the `userId` tag. Impersonation creates a session on the target user's H: the request runs on H, and the admin's session is read from its own home. `listUsers` and its `total` are the scatter of §9. |
| `twoFactor` | per shard | Rows on H. The `2fa-<random>` verification row is on H, reached by the flow cookie (§3.1). TOTP, OTP and backup codes are local. |
| `passkey` | per shard, directory (`credentialID`) | Registration runs on H by session. Discoverable sign-in starts on the home hint or a random shard (A15) and follows the flow cookie to `verify-authentication`, which reads the credential from its home through the directory. The session is created on H by a remote write outside any transaction. `credentialID` is not unique in Better Auth's schema; the directory makes it unique, which WebAuthn's random ids already ensure. |
| `apiKey` | per shard | Ember injects `customKeyGenerator`, so a key ends with its owner's tag as a fixed suffix (§2.2). Lookup by SHA-256 hash runs on the tag's shard. Legacy keys go to shard 0. The expired-key sweep is local. An org-owned key carries the org's tag, taken from `organizationId` in the endpoint's body. |
| `sso` | per shard (users by email), directory (`providerId`, domain), org rows on O | §6.6. SP-initiated starts with an email run on the user's home. IdP-initiated SAML and starts without an email run on O. Member provisioning on O is a deferred write. Domain verification is local to O. |
| `scim` | **unsupported** | Group mutations and reconcile batches change many users in one transaction (`@better-auth/scim`, batches of 51), and the users of one org may live on many homes. Follow-up (§19). |
| `oauthProvider` / `oidcProvider` (and `mcp`) | **unsupported** | Authorization codes are hard-coded `generateRandomString(32)`, so they cannot carry a tag. A code is created on the user's shard and redeemed by a client with no route key. A probe on every `/oauth2/token` would cost N calls on a hot path. Follow-up (§19). |
| `deviceAuthorization` | **unsupported** | Its rows are shared by two parties: the device, which has no user, and the approving user. Polling by `deviceCode` and approval by `userCode` from two sessions need a single owner for the pair. Follow-up. |
| `oauthProxy`, `oauthPopup` (`BA:plugins/oauth-proxy`, `BA:plugins/oauth-popup`) | **unsupported until audited** | They forward OAuth callbacks between origins (preview deployments, popups) with state Ember has not traced. Refused at N > 1 rather than routed by guess (A-N7). Follow-up (§19). |
| `magicLink` | per shard, fan-out (legacy tokens) | Sending routes by email to the home. Ember injects `generateToken`, so the link's token carries the home's tag and verification routes by tag. Legacy untagged tokens use the probe until they expire. |
| `emailOTP` | per shard | The identifier is `${type}-otp-${email}`. Every endpoint routes by email to the same home, so send and check meet. If a user is created elsewhere between a send and its check, the check fails as an invalid OTP, and a resend fixes it. An email change reserves the new email at `/email-otp/change-email`. |
| `phoneNumber` | per shard, directory (phone) | The OTP is hard-coded but keyed by phone, and every endpoint routes by phone. Sign-up on verify homes the user at the phone's shard and pre-reserves the phone. |
| `username` | per shard, directory (username) | The username is pre-reserved at sign-up (remote with probability (N−1)/N, §4.2). Sign-in routes by username. `is-username-available` reads the directory and reserves nothing. |
| `anonymous` | per shard | Users are homed on the home hint or a random shard. Their generated email `anon-<tagged id>@<domain>` is exempt from the directory (§5.1, A17). A custom `generateRandomEmail` is refused at N > 1. Linking on a later sign-in deletes the anonymous user by tag: a remote write outside any transaction, with the cascade of §6.2. |
| `multiSession` | per shard, scatter by tag | Each `session_token_multi-*` cookie carries its own token and tag. Listing and revoking read or write each one on its shard (§4.4). |
| `jwt` | per shard | Injected by Ember. Keys and JWKS per §7.1. |
| `bearer` | per shard | Injected by Ember. The bearer token is the session token, routed by its tag. A moved user's new token is sent in `set-auth-token`, and the old one stays valid as an alias for the session's lifetime (§11.3.8). |
| `expo` | per shard, fan-out | `/expo-authorization-proxy` is probed by `state` and sets the flow cookie in the system browser, so the callback needs no second probe (§3.1, A7). The trusted-origin and cookie handling is local. |
| `stripe` (`@better-auth/stripe`) | per shard, directory (customer id, subscription id) | Subscriptions take their `referenceId`'s tag (user or org). Webhooks route by customer or subscription id through the directory; the customer id is reserved when the plugin stores it on the user or org. |
| `siwe` | per shard, directory (wallet) | The nonce identifier is `siwe:<address>:<chainId>`. Both endpoints route by wallet; verify pre-reserves the wallet. |
| `genericOAuth`, social providers, `oneTap`, `idToken` sign-in | per shard, directory (account, email) | §3.2. The callback runs where its state is: the user's home for a returning user with the home hint, a random shard otherwise. Existing users are found through the directory. A new user's email and account key are reserved on demand (§4.2). |
| `oneTimeToken` | per shard, fan-out | Generated on H. Verification uses the probe. |
| `customSession`, `haveIBeenPwned`, `captcha`, `openAPI`, `lastLoginMethod`, `additionalFields`, `twoFactor` hooks | per shard | No cross-user state. |
| Any other plugin id | **unsupported** until audited | Its routes are unknown to `AUTH_ROUTES`. |

## 9. Admin and listing

- **`/admin/list-users` and the dashboard's user list** (`packages/runtime/src/admin-api.ts:1035-1038`, `auth/users`). At N > 1 the cursor becomes an opaque vector of per-shard positions, `(createdAt, id)` per shard.
  - A page asks every shard for `limit` rows after its position and merges them: N calls, ≤ N × limit rows read.
  - Better Auth's offset form (`offset`, `limit`) costs `N × (offset + limit)` rows. Above 10,000 it is refused with a message pointing to the cursor.
  - `total` sums N counts. Each count scans one shard's user table, as the single count does today, with the same total of rows read.
  - A shard that does not answer within 2 s is left out of the page, and the answer lists `missingShards`. The dashboard shows a warning. The admin view alone may be partial.
  - A user moved by the rebalance (§11.3) is listed by its current home only. G and former homes keep forwarding rows, not users.
- **Search.** An exact email, username or phone routes through the directory (1–2 calls). A substring search scatters: N calls, each a local scan. That is today's total cost, spread over N.
- **Per-user admin actions** route by the user id's tag (§3.2).
- **Data Browser** (`auth:*` tables). It gains a shard picker and shows one shard at a time.
- **`ember auth shards status`** (c6) lists, per shard:
  - user and session counts;
  - directory entries, and pending entries older than the timeout;
  - outbox depth;
  - D-b22's reconfirmation rate and `beyondSupportedScale`;
  - the rebalance's progress (§11.3).

**Limits.** An admin page costs N DO calls. At N = 64 and `limit` = 50 that is 64 calls and ≤ 3,200 rows read, under 50 ms of parallel latency on warm shards. Bulk exports scatter the same way and stream per shard.

## 10. #235 and #243

### 10.1 #235: Auth commands and Auth triggers

Both stay implementable.

**Commands (shard → Auth).**
- **Target, fixed at insert** (B18). `_ember_auth_commands` gains a `target` column, computed when the command is inserted, in the mutation, from the command's own fields:
  - a tagged id in its `where` (by the owner rule, §4.1), or the placement field of the row it creates (`organizationId` for a member, invitation or team), takes that tag's shard;
  - a directory key (an email for `user.update where email`, a slug), or a create keyed by one (`user.create({ email })`, `organization.create({ slug })`), takes `D(key)`. That is a pure function of the key, with no lookup at insert.
- **Delivery and forwarding.**
  - The source shard's alarm delivers batches **per target**, in order. `Auth.applyCommands(shard, batch)` dedups on `(source shard, id)` at the target.
  - A create runs on its target: `D(email)` is the natural home of a new user (D-c3), and `D(slug)` becomes the home of an org created by a command, which has no creator.
  - A keyed update whose holder lives elsewhere is forwarded once by `D(key)` to the home, through D's queue, keeping the source's dedup key. Commands about one row therefore take one path, and per-row order holds.
  - A command naming a moved user's id goes to G, which forwards it to the current home (§11.3.2). It waits while the user is frozen or in a handoff, then applies once, by its dedup key.
  - **This changes #235.** Its ordering guarantee becomes per (source shard, target Auth shard), not per source shard. Two commands from one mutation that touch rows on two Auth shards apply independently. One may apply while the other waits for a down shard.
- **Create, then reference** (B18). A mutation that creates a user and then adds it to an org sends the user create to `D(email)` and the member create to O.
  - The user's id is drawn at insert, tagged with `place("email:" + email)`, so the member create can name it.
  - O may receive the member create first. O then reads the user by tag from its home (§6.3), finds nothing, and retries the command with backoff for up to 60 s, until the user exists.
  - After that it fails with `USER_NOT_FOUND` in `onComplete`. #235's contract should state that commands to different targets are not ordered, and that a reference waits a bounded time for its target.
- **Unroutable commands.** A `where` that is neither tagged nor a directory key (`update user where role = "x"`, `deleteMany member where createdAt < …`) cannot be routed. At N > 1, `ctx.authCommands` throws `CommandNotRoutable` at insert, in the mutation.
  - **Recommendation for #235.** Apply the rule at N = 1 too, at least as a dev-time warning, so an app does not break when it moves to N > 1.
- **Uniqueness failures** already arrive in `onComplete` in #235's DX contract. A directory conflict is one of them (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`).
- **"Rows routed to the calling shard"** is checked on the target, against authoritative rows only (A11):
  - an org row is checked against its org, locally on O;
  - a user row commanded from `org:X`'s shard is checked against the member row of (X, user) on X's home O. This is a remote point read by X's tag, made by the target H outside any transaction, before it applies the batch.

  The mirror on H is not used: it can lag a removal by the outbox delay. If O is down, the command waits and retries; it is never authorized from a stale copy.
- **`ctx.authAdmin.*`** in actions uses the same routing. Scans are limited to §4.4's listed scatters.

**Triggers (Auth → shards).**
- `session` events come from H's outbox, which already owns that user's ordering.
- `subscription` events come from the subscription's home: H for a user reference, O for an org reference.
- `replicate: true` adds the model to O's replica set (§6.5).

No change to #235's trigger design beyond "the source is the row's Auth shard", named `auth:<k>` (§6.5).

### 10.2 #243: Auth-driven pre-warm of org shards

Pre-warms stay implementable.
- Session create and `set-active` run on H, which knows `activeOrganizationId` locally and can call `ctx.waitUntil(warm)` as #243 proposes.
- The refresh path in worker mode is in the Worker, so its pre-warm moves to the Worker minter. That is consistent with auth-refresh's follow-up on #243.

**What changes.** #243's rate limit is "once per minute per Auth DO isolate". With N Auth shards it allows up to N warms per org per minute, because members of one org live on up to N homes. That includes SSO members since they are homed by email (§6.6).

**Recommendation for #243.** Keep the limit in the Worker, per isolate and keyed by org, with a colo-cache marker. Then it is independent of N and of the minter's location. A warm is one DO request (≈ $0.15/M), so N times a small number is still cheap. The recommendation is about keeping the dashboard's "pre-warms per shard" stat meaningful.

## 11. Changing N

### 11.1 A new environment

A new environment sets `ember.shards` before its first deploy. N is sticky:
- each shard records `(N, its index, K_place)` in `_ember_meta` at its first boot and refuses to boot with another (`AuthShardsChanged`);
- `ember deploy` refuses a change of `ember.shards` outside the commands below.

**Recommendation:** an app whose expected full mix at peak is over half of one DO (§1) should start at N > 1. With daily launches and an assumed 4× peak, that is above ≈ 2M sessions. Starting there costs no migration.

### 11.2 Enable: N = 1 → N > 1 (`ember auth shards enable --shards N`)

The migration is opt-in and one-way. It is flagged for the owner (§21 Q4).

1. **Preconditions.** The CLI refuses unless all of these hold:
   - The deployed runtime lists the admin feature `auth/shards` (c7), and every (b) slice is deployed.
   - The app has no custom `advanced.database.generateId` (D-c10). Under `"serial"`, ids are integers, so tagged string ids cannot be added at all. Under `"uuid"` or a function, the app must remove the option first. Legacy rows keep their ids either way (A20).
   - **No legacy id or session token has the tagged shape** (33 characters starting with `e` and three base-36 characters). Shard 0 scans for them, and the CLI lists any it finds. Default 32-character ids never match; a custom generator's could (B23). API keys are stored hashed and cannot be scanned (RA17). Instead, a key with the tag suffix that misses on its tag's shard is retried on shard 0, for as long as shard 0 holds any legacy key (§2.2).
   - c1's acceptance of 33-character tokens has been in every Worker since c1 shipped, so a rollback of the Worker after step 2 still accepts tagged tokens.
2. **DDL.** Shard 0 rebuilds `member`, `teamMember`, `invitation` and `ssoProvider` without their user foreign keys, with c7's data-preserving rebuild (§6.2, RA8), not `ddl.ts`'s destructive path. The cost is one row written per row of those tables, plus their index entries. It also builds the rest from its own rows, as local inserts, since at N = 1 every user is local:
   - `_ember_auth_refs`, the member-user copy and the memberships;
   - `_ember_auth_user_meta`, with `uver` = 1 for every user.

   The replica source stays `auth` (§6.5), so no org shard resyncs. Shard 0's feed window is pinned at 16 pages (§7.2).
3. **Deploy with `ember.shards: N` and `migration: "backfill"`.** Shard 0 keeps every legacy row. New users are homed by D-c3 on any shard, including 0.
   - **Legacy probe** (B7). Until the backfill is done, a directory miss is not trusted. D(key) asks shard 0 (`findOne` by the key) before it either **routes** or **grants**:
     - a key found on shard 0 is routed there (a redirect) or refused (a conflict);
     - only a key missing on both is treated as free.

     This covers sign-in, reset, OTP and magic-link lookups as well as sign-ups, so a legacy user signs in, resets a password or uses a link at any point of the backfill.
   - The probe costs one more DO call, on shard 0, per keyed request whose key has no entry yet: ≈ 0.2 ms of shard 0's time per call, and only during the backfill.
4. **Backfill.** Shard 0's alarm walks its rows holding directory keys in `rowid` order, in batches of 2,000. It is throttled like the rebalance: batches run while shard 0's DO time stays under its budget, by default half of its measured spare time (RA18):
   - users: email, username, phone;
   - accounts, passkeys, wallets;
   - organizations: slugs;
   - SSO providers;
   - Stripe ids.

   For each key, in one transaction, it writes the binding `(kind, key, owner, bid)` with a fresh random bid, and an `adopt(kind, key, home = 0, owner, bid)` row to its outbox. The outbox is FIFO per target, so an adopt is never overtaken by a later release of the same key from shard 0.

   A target writes the entry as active, unless an entry for the key already names another home. In that case D asks shard 0 `query(kind, key, bid)` before deciding (B16):
   - **`free`**: the legacy row was deleted, or its key changed, after the batch was read, and a new user took the key legitimately under the legacy probe. The adopt is dropped.
   - **`held`**: two homes hold the key, which the legacy probe should have prevented. D logs `AuthDirectoryMismatch` and the backfill stops.
5. **Completion.** When the walk reaches the end and the outbox is empty, shard 0 tells each shard `legacyProbe: off`. The CLI reports the time and the numbers, and recommends the rebalance.

**Numbers** (estimates; c7 measures them in the bench envelope). About 2 keys per user (an email, an account), so 1M users ≈ 2M entries. Corrected for A20 and RB15:

| Item | 1M users | 20M users |
|---|---|---|
| Rows written by the backfill | ≈ 8M: on the targets, 2M entries; on shard 0, 2M bindings plus 2M queue inserts and 2M queue deletes | ≈ 160M |
| Rows written by step 2 (RB15) | ≈ 3 per membership (a ref, a copy row, a mirror row), the 4 rebuilt tables with their indexes (≈ 3 per org-tier row), and 1 meta row per user: ≈ 1–2M for a B2B app with one membership per user | ≈ 20–40M |
| Cost of those rows | ≈ $10 | ≈ $200 |
| Replica resync | none: shard 0 keeps the source name `auth` (§6.5, RB10) | none |
| DO calls | ≈ 1,000 batches × up to N targets (16,000 at N = 16) | ≈ 20,000 × N |
| Shard 0's DO time | ≈ 0.5 ms per user (est.: 2 keys, ≈ 8 rows written) ≈ 500 DO-s | ≈ 10,000 DO-s |
| Time at half of shard 0's off-peak spare (≈ 0.23 DO-s/s, §11.3.9) | ≈ 40 min | ≈ 12 h of off-peak time, ≈ 2 nights |

Revision 2's "about an hour" at 20M users assumed an idle shard 0 (RA18).

### 11.3 Rebalance: moving users to their natural shard (`ember auth shards rebalance`)

After the backfill, every legacy user still lives on shard 0. With the backfill alone, an existing app that hit the knee gets relief only for users created afterwards: its morning burst of existing users still lands on shard 0 (A3). The rebalance moves those users to `D(email)`, with every row that belongs to them. It also moves every user whose home differs from `D(email)` for another reason:
- OAuth users created on a random shard;
- IdP-initiated SSO users (§6.6);
- users whose email changed, as often as it changes (a user can move more than once, RB3).

Revision 2 specified the move in five steps and left its model to c8. Both re-checks found it unsound as written (RA1, RA3–RA6, RB1, RB3). Revision 3 replaces it with the protocol below, which is model-checked (model R, `docs/spikes/auth-sharding/move-model.ts`), with one seeded bug per reviewer scenario.

#### 11.3.1 Per-user state the move relies on

`_ember_auth_user_meta(userId PRIMARY KEY, hv, uver, epoch, deletedAt)` lives on the user's home and moves with the user:
- **`hv`, the home bucket**: a virtual bucket whose shard is the current home (`hv mod N` = H). A new user's `hv` is its id's bucket. A move sets it to a bucket of T: `place("email:" + email)`, since T = D(email). c1 adds the column and makes every placement hook read it instead of `bucketOfTag(user.id)`: the session hook (id and token), and the placement of accounts, factors, passkeys, user-owned API keys and wallets (§2.3). So a session created after a move is tagged with T (RA1).
- **`uver`, the per-user version.** It goes up by one in the transaction of every change of the user row (the journal trigger increments it). It is copied by the move, so it never restarts. It replaces revision 2's per-shard `hseq` everywhere: the member-user copy (§6.3), profile sync (below) and the move itself (RA5, RA6, RB1).
- **`epoch`**: the number of moves the user has started. Every message of a move carries it.
- **`deletedAt`**: set when the user is deleted. The row is kept for 30 days as a tombstone (RA7, below).

#### 11.3.2 Routing after any number of moves (RA1, RB3)

A user id is never rewritten, so its tag keeps naming the shard G = `shardOf(id)` (shard 0 for a legacy id). **G holds the user's forwarding row, `_ember_auth_moved(userId, home, epoch)`, and every move rewrites it in place**, by epoch. G is the user's `uid` directory, placed at the shard its own id names.

Why on G, and not a `uid` directory keyed by `place("uid:" + id)`, as RA1 and B suggested:
- **A user that never moved pays nothing.** Every user created at N > 1 is created on the shard its id names (D-c3), so its home is G, and its id routes with no lookup. A `uid` directory on another shard would add an entry, a reservation or a hop for every user, moved or not.
- **Ids never conflict.** They are unique by construction, so G's row needs no reservation protocol, only an epoch-ordered pointer. That is the part of §5 that a `uid` directory would have reused.
- **The cost is a cold hop for moved users.** A lookup by a moved user's id (an admin action, a #235 command, `/verify-email`'s `userId`, O's read of a member by id) pays one redirect through G. Hot traffic does not: sessions are re-keyed on T, and the hook tags new ones with `hv`.

**The forwarding rules.**
- A shard that holds no copy of U and is G answers `moved(home)` from its row.
- A **former home** that is not G forwards to G. Reached from G, it forwards to its successor. It keeps one row per moved user, plus one per live session it had re-keyed (old token hash and old session id).
- An **INCOMING copy** (a move's target before activation) is invisible to routing. Only G's row, or a former home's successor pointer, names it, and it answers `AUTH_BUSY` until it is active. The model found that an INCOMING copy on G must not hide G's own row (§11.3.6).
- **The router** (§4.1) checks local presence first for a placement value whose tag does not name the executing shard: T serves U's rows although U's id names G.
- **Bound.** While a copy is active, every entry point reaches it within 2 redirects. A session token tagged with a former home F ≠ G goes F → G → T. G's row names the home before the home activates, so G is never stale for an active copy. During a handoff window (below), an entry point reaches `AUTH_BUSY` within 3 redirects. The Worker therefore follows up to 3 `moved` answers, and a fourth is `AuthRouteLoop`. Revision 2's single redirect was not enough (RB3).
- **The Worker's per-isolate cache is a hint.** It is evicted on a `moved` or `AuthMisrouted` answer, so a user moved twice is followed, not misrouted (RB3).

#### 11.3.3 The move of one user U from S to T

S's alarm drives it, at the operator's rate (§11.3.9). Each step is one SQLite transaction on one shard, plus the messages it writes to its queues. Messages go through per-pair queues that are durable, FIFO, deduplicated by sequence at the receiver, and never parked (RA15, §5.2). The move's control messages have a queue of their own per pair, apart from the user messages a shard forwards. The model found a deadlock without that split (§11.3.6).

| Step | Shard | What it does |
|---|---|---|
| 1. **Freeze** | S | Records `moving(U, T, e)` with e = `epoch + 1`. From here, a write to U's rows on S answers `AUTH_BUSY` (`Retry-After: 1`), and reads are served. A message about U (a `refDel`, a `query`) waits. Sends `moveIn(e, snapshot)` to T. |
| 2. **moveIn** | T | Applied only if T serves no copy of U (none, or a former home, or an INCOMING copy of an older epoch) and e is newer than any copy T holds. Otherwise it is refused as stale (§11.3.6). T writes an **INCOMING** copy of the snapshot, which serves nothing. Sessions get new tagged ids and tokens. Their old tokens (by hash) and old ids are kept on T as **aliases** of the new session, for the new session's lifetime (RA4). Answers `prepared(e)` to S. |
| 3. **Handoff** | S | On `prepared(e)`, in one transaction: deletes U's rows, writes forwarding rows, and writes **one `u:` row to S's feed**, which invalidates every grant S issued for U (b's grant check). The forwarding rows cover U's id, the old token hash and id of every live session, and the hash of every API key U owns. U's bindings stay as **moved markers** `(kind, key, owner, bid, movedTo = T)`, so a directory `query` about them gets `moved`, never `free`. If S = G, it sets G's row to T and sends `activate(e)` to T. Otherwise it sends `fwdSet(e, T)` to G. |
| 4. **fwdSet** | G | Sets G's row to T if e is newer than the row's epoch, and answers `fwdAck(e)` to S. |
| 5. **fwdAck** | S | Sends `activate(e)` to T. |
| 6. **Activate** | T | The copy becomes **ACTIVE**: it serves reads and writes. T sends `rehome(e)` to each D(K) of U's keys. |
| 7. **Rehome** | each D(K) | `rehome(e, kind, key, b)`: the entry keeps its binding id b and changes only its `home`, to T, if its `req` is still b and e is newer than the entry's last rehome. A release from T that arrives first (it travels in another queue) has already cleared the entry, and the rehome then changes nothing. Before it lands, a lookup through the entry reaches S, which forwards through G to T. |
| **Abandon** | S | **Only while frozen**, before the handoff. S unfreezes and sends `abort(e)` to T, which drops an INCOMING copy of epoch e and returns to the state it had before (a former home stays a former home). The abort follows the `moveIn` in the same FIFO queue, so a "late `moveIn`" after the abort cannot happen. S does not time out a `moveIn`, which was revision 2's B21-class race (RB1 case 5). After the handoff the move only rolls forward. |

The CLI abandons a move that has stayed frozen for 10 s. A frozen user can sign in, refresh and read; only writes wait.

**One writer** (W1; RA3, RB1 cases 4–5). S serves until step 3 and T from step 6. Step 6 happens only after step 3 has committed and G's row names T, so no two copies ever serve at once. A revocation, a password change or a ban therefore commits on exactly one copy. A grant S issued earlier is invalidated by S's `u:` row, which commits before T can serve (W3). No write is lost, because S refuses writes while frozen and the snapshot is taken under the freeze (W2). An abandon happens only before the handoff, while S is the only copy that ever served, so it discards no committed write and leaves no second copy with a stale password.

**The handoff window.** Between step 3 and step 6, U is served by no copy. Requests get `AUTH_BUSY` and retry: sign-in, `get-session` and refreshes that need the DO path. A refresh within its grant continues in the Worker, because the `u:` row affects only grants S issued. The window is two or three message deliveries (milliseconds when T and G are up). If T or G is down, the window lasts until they are back, and the user cannot act meanwhile. That is the price of one writer, and §14 lists it. With S = G (every legacy user), the window is one delivery.

#### 11.3.4 What fires, and what the app sees (RB1 case 1, RA6)

- **No trigger fires for the move.** Every journal and replica trigger on the moved tables gets `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving WHERE user_id = …)`. Step 2's inserts and step 3's deletes run with a `_ember_auth_moving` row present (written first and removed last in the same transaction).
  - So neither profile sync, nor the L3 replicas, nor (b)'s session feed (except the one `u:` row), nor the `userDeleted` cascade see a create or a delete.
  - Step 3 deletes with plain SQL, not through Better Auth's `deleteUser`, so no `databaseHooks` run.
- **The app sees nothing.** Its `users` row is keyed by the user id, which does not change, and the next profile change from T carries a higher `uver`.
  - RB1 proposed one `moved` sync event. It is not needed: nothing in the app depends on where the user lives.
- **Per-user order holds through `uver`** (W5). The runtime's `internal.users.sync` handler (c5a) keeps `_ember_auth_sync(userId, uver, deleted, at)` on the receiving app shard. It is checked in the same transaction as the app's mutation:
  - a row with a `uver` not newer than the stored one is dropped;
  - a delete leaves a tombstone with its `uver`, so a late older update cannot re-create a deleted user;
  - the ordering is per user, not per Auth shard. A row from S's queue that is delivered after T's newer row is dropped.
- **Why no drain.** RB1 and RA6 proposed handing over only after S's queues hold no row for U. With versions that is unnecessary, and a drain would freeze U for as long as an app shard is down, which turns an app outage into an Auth write outage.
- **Age rule.** Sync rows carry `at`, the commit time on the home. A receiver drops a row older than 7 days, and keeps tombstones for 30 days. The 23-day margin covers any clock skew and any queue backlog the outbox can hold.

#### 11.3.5 The org tier follows the move (RA5, RB1 cases 3–4)

- **The snapshot carries U's org-tier state**:
  - `_ember_auth_refs`;
  - the membership mirror rows, with their delete tombstones (§6.4);
  - `_ember_auth_user_meta` (`hv`, `uver`, `epoch`);
  - the aliases;
  - user-referenced subscriptions.

  A delete of U on T therefore fans out to every O, and "my orgs" works from T's activation.
- **Ref operations carry O's counter.** The home keeps the newest per (U, O). Orgs do not move in v1 (§11.3.7), so O's counter is monotonic.
- **Messages to U follow U.** A `refDel`, a `userRow` request or a directory `query` that reaches a former home is forwarded like a request (through G). A user message that reaches an INCOMING copy waits until activation. It waits in the user-message queue, so it never blocks the `activate` behind it.
- **O's member-user copy compares `uver`**, which survived the move. Revision 2's per-shard `hseq` would have dropped every update from T (RA5 (a), RB1 case 3).
- **Verification rows are not moved.** A pending reset or email-verification token stays on the shard that issued it, which the probe still finds (§3.1). The flow that consumes it reaches U through the router (a remote write to T). These tokens expire within an hour by default.

#### 11.3.6 Model R

`move-model.ts` reuses the checker of §5.4.
- **Actors**: three Auth shards A, B and C (A is G, where U starts), an org shard O, the app shard APP and the email's directory shard DIR.
- **Copy states**: none, ACTIVE, FROZEN, INCOMING, GONE (a former home) and DELETED.
- **Environment steps** (faults, excluded from liveness), concurrent with the move:
  - sign-in (a new session, tagged with `hv`);
  - a refresh grant;
  - revocation;
  - a password change;
  - a profile update;
  - a delete;
  - add-member and remove-member on O;
  - a crash of O's add-member request;
  - the operator's moves and abandons.

  Email change is a profile update followed by a move to the new D(email), which R4 and R5 exercise. Uniqueness is §5's model.
- **Crashes.** Every step is one transaction with its messages in a durable queue, so a crash between steps is a delay, which the interleavings cover. A request in progress is what a crash loses, and that is modeled for O's add-member.

**Properties**, checked in every reachable state:
- **W1, one writer**: at most one copy serves (ACTIVE or FROZEN).
- **W2, no lost write**: the serving copy holds the latest committed password, sessions, `uver` and references.
- **W3, revocation reaches every session**: no grant the Worker would honour names a revoked session.
- **W4, routing resolves**: while U lives, U's id, the email's entry and every token a client still holds reach the serving copy within 2 redirects. During a handoff they reach `AUTH_BUSY` within 3. There is never a dead end or a loop.
- **W5, per-user order**: APP never applies an older `uver` over a newer one, and never re-creates a deleted user.

**Liveness**: the protocol's own steps always reach a quiescent state, and every quiescent state satisfies **W6**:
- while U lives: one ACTIVE copy; APP holds U's latest `uver`; the email's entry names the home; O's member row, if any, has U's latest row and is in the home's refs (org refs complete);
- once U is deleted: APP holds the tombstone, and O holds no member row and no copy of U.

**Gaps the model found in this protocol's first draft**, each fixed above:
1. An INCOMING copy on G hid G's forwarding row, so routes answered `AUTH_BUSY` while U was ACTIVE elsewhere after an abandon (R1, R5).
2. A profile update between add-member's `refAdd` and O's commit was dropped by O as "not referenced". O now keeps the newest `userRow` with its pending request (R3).
3. A `moveIn` of an abandoned move, delivered after a later move had activated a copy on T, overwrote it. `moveIn` now applies only if T serves no copy and the epoch is newer (R5).
4. A forwarded `refDel` waiting at an INCOMING copy blocked the `activate` behind it in the same FIFO: a deadlock. The move's control messages now have their own queue (R5).

**Jobs** (one heavy-lock acquisition each, 5M-state budget):

| Job | Bounds | States | Time | Result |
|---|---|---|---|---|
| R1 one move, user actions | 2 moves, 2 sign-ins, 1 revoke, 1 password change, 1 update, 1 delete, 1 abandon | 3,631,202 | 200 s | pass (safety and liveness) |
| R2 one move, org member | 1 move, 1 sign-in, 2 updates, 1 delete, 1 remove; U starts as a member | 58,666 | 3.6 s | pass |
| R3 one move, add-member | 1 move, 1 update, 1 delete, 2 adds, 1 remove, 1 crash | 196,091 | 12.6 s | pass |
| R4 two moves, sessions | 2 moves, 2 sign-ins, 1 revoke, 1 update, 1 delete | 492,392 | 25.5 s | pass |
| R5 two moves, org member, abandon | 3 moves, 1 update, 1 delete, 1 remove, 1 abandon; U starts as a member | 467,559 | 34.2 s | pass |

**Seeded bugs**, one per reviewer scenario, all run once under the heavy lock (`--seeded`), each caught in ≤ 4 ms:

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
| `free-after-handoff`: the handoff drops U's bindings, so D's `query` gets `free` | the directory during a move | W4 (3 steps) |

**What model R does not cover**, for c8's reviewers:
- the uniqueness of U's keys during a move, which §5's model covers: a move changes an entry's `home` only, never its binding;
- more than one user, and moves of different users interleaving (each move touches only its own user's rows);
- the Worker's isolate caches, beyond the eviction rule (a cached hint is followed like a `moved` answer).

#### 11.3.7 Existing organizations stay on shard 0 in v1 (RA10)

The rebalance moves users, not orgs. An org created before `enable` keeps its legacy id, its rows and its replica source `auth` on shard 0. Every org created after `enable` is homed by D-c8.

**What that leaves on shard 0**, for an existing B2B app at the #217 target where every session belongs to a legacy org:
- `get-full-organization` at every app launch: ≈ 116/s on average (one launch per session per day, §1);
- at an estimated 1–3 ms each (RA18; c5 measures it), that is ≈ 0.12–0.35 DO-s/s on average, and f times that at a peak of f times the average.

It is not new load: shard 0 serves the same reads today. After the rebalance, shard 0 keeps 1/N of the users plus these reads. They fit at a peak factor up to:
- ≈ 2.5, if a read costs 3 ms;
- ≈ 7, if it costs 1 ms.

A B2B app whose launches exceed that peak still saturates on its legacy orgs.

**Why not move orgs in v1.** An org move needs its own protocol:
- a replica-source handover for `org:X` from `auth` to `auth:<k>`, with a resync;
- every member's refs rewritten to the new O;
- forwarding for the org id and for every tagged org-scoped id (members, invitations, teams), along with the sessions' `activeOrganizationId`.

That is another model and ≈ 1,200 lines, which would push c8 past its budget. It is Q11 and a follow-up (§19). New orgs spread from `enable`, so the residue shrinks as orgs churn.

#### 11.3.8 Clients: nobody is signed out (RA4, RB2)

**The alias lives as long as the new session.** A moved session's old token and old session id stay on T as aliases. They are removed with the session itself, when it expires, is revoked or signs out. The forwarding row on S stays until T tells S that the alias is gone (`aliasGone`, through T's queue). There is no separate expiry, so the forwarding never ends while the session lives. That was the defect in revision 2 (RA4, RB2), seeded as `token-fwd-expires`. A request that arrives with an old token is served as the new session, which slides on T as usual.

**API keys cannot be re-issued**, since the app holds them. A key that names S (legacy, or tagged with S) keeps working through S's forwarding row by key hash. That row is kept until the key is deleted on T, which tells S. New keys carry T's tag.

**What each client gets:**
- **Browsers (Better Auth's cookie).** T answers the first request that uses an old token with `Set-Cookie` for the new token. The browser adopts it, so its next request is tagged and costs one call. Nothing to ship.
- **Ember's React Native client.** Today it adopts `set-auth-token` only in `establish()`, which handles the sign-in and sign-up answers (`packages/react-native/src/auth.ts:212-224`), and `request()` reads only `set-auth-jwt` (`auth.ts:203-204`). **c1 changes `request()` to adopt `set-auth-token` from any answer.** It stores the new token in SecureStore, as `establish()` does.
  - Better Auth's bearer plugin sends that header only with a session cookie, which carries the current token. Adopting it is therefore idempotent at N = 1, and the change is always on.
  - Shipping it in c1, eight slices before c8, gives apps that time to release a new build.
- **Shipped RN builds and pinned bearer tokens** (server-to-server clients, apps that capture the token only at sign-in). They keep sending the old token. It keeps working through the alias for the session's whole lifetime, sliding included, so **they are not signed out**.
  - Each auth request from such a client pays the forward: up to 2 redirects, so 3 DO calls instead of 1, until the user signs in again.
  - The status page counts aliased requests per shard (`aliasedRequests`), so an operator sees how many old clients remain.
- **A JWT with an old `sid`.** Its next refresh fails (b)'s grant check against S's `u:` row and takes the DO path once. S forwards it to T, which grants the new session. Its `sensitive` checks follow the alias.

No shipped client is signed out by a move. The remaining cost is the forward for clients that never adopt the new token, priced below. This is not an owner question.

#### 11.3.9 Numbers (estimates; c8 measures them in the bench envelope)

**Rows written per user.** The figures assume ≈ 8 rows of the user's own (the user, 1–2 accounts, ≈ 3 sessions, a factor, a membership and a ref) and ≈ 2 index entries per row.

| Where | Rows |
|---|---|
| T: the copy with its index entries; the aliases (2 per session); user meta; the moving marker | ≈ 33 |
| S: the delete with its index entries; forwarding rows (1 + 2 per session); the `u:` feed row; the moving record; G's row | ≈ 35 |
| Messages (`moveIn`, `prepared`, `activate`, 2 `rehome`s, `fwdSet` and `fwdAck` when S ≠ G): an outbox insert and delete each, plus the receiver's dedup row | ≈ 12–20 |

That totals **≈ 80–90 rows per user, ≈ $80–90 per million users**, once. Revision 2 said ≈ 17 (RB11).

**DO requests per user**:
- ≈ 6 for the move itself;
- ≈ 3 later forwards, one per old session until its client adopts the new token;
- ≈ 3 DO-path renewals, one per moved session.

That is ≈ 12 requests, ≈ $1.80 per million users. The renewals cost ≈ 7.7 ms of T's DO time per user, and they land when clients return, so they are concentrated in the morning after a night's rebalance (RA11).

**Rate** (RA11). Two bounds on S, whichever is lower:
- **S's DO time.** A move costs ≈ 2 ms of S's time per user (a snapshot read and the handoff's writes).
  - Off-peak, a shard 0 at the #217 target with launches spends ≈ 0.54 DO-s/s (§1, at 0.3 × the average rate), which leaves ≈ 0.46 DO-s/s.
  - Half of that, ≈ 0.23 DO-s/s, is ≈ 115 users/s.
- **S's feed.** Shard 0 keeps (b)'s N = 1 window of 16 pages (65,536 rows) until the rebalance ends (§7.2).
  - For the window to cover 600 s, which is twice the refresh cadence, S may write ≈ 109 rows/s in total.
  - Off-peak legacy traffic writes ≈ 7 rows/s, which leaves ≈ 100 rows/s. A move writes one `u:` row, so the bound is ≈ 100 users/s.

`--rate` defaults to the lower bound, ≈ 100 users/s. The command pauses while S's DO time or feed rate is over its budget, so in practice it runs off-peak.

**Duration.** 10M users at ≈ 100 users/s is ≈ 28 h of off-peak time, **≈ 3–4 nights** with an 8-hour window. Revision 2's ≈ 11 h assumed an idle shard 0 (RA11, RB11).

**What an existing app gets** (Q1, Q4), in order:
1. **`enable`** (§11.2): new users spread over N shards after one deploy and a throttled backfill (≈ 2 nights at 20M users).
2. **`rebalance`**: every user spreads, over ≈ 3–4 nights at 10M users. §1's N-fold ceilings then hold for sign-ins, sessions, refreshes and `sensitive` checks of the whole population. Legacy orgs' reads stay on shard 0 (§11.3.7, Q11).

Nobody is signed out and no id changes. Clients that never adopt a re-issued token pay one forward per auth request. The one-off cost is ≈ $90–100 per million users: ≈ $10 for `enable`, ≈ $80–90 for the rebalance.

### 11.4 What is not supported

- **One-way.** After the first user is homed on a shard other than 0, going back to N = 1 strands that user. The CLI says so and asks for `--yes`. A deploy with `ember.shards: 1` after that is refused.
- **N → N' (N > 1).** Refused in v1. The 4,096 virtual buckets and the rebalance's move protocol are the pieces a split needs: moving a bucket is moving its users. A split still needs its own plan for directory entries and org rows, and is a follow-up (§19).

## 12. Singleton guard (D16)

- **The hot path is unchanged.** A query, mutation, action or subscription on an app shard verifies its JWT in the Worker and calls no Auth shard. The guard tests' hot-path scenarios still expect 0.
- **The allowlist entries `sessionCheck` and `jwksFetch`** (`packages/runtime/test/singleton-allowlist.ts:20-29`) are marked `removedBy: "#217"` today. Neither (b) nor (c) removes them (A4):
  - `sessionCheck` covers session-token verifies and `sensitive` checks. Both stay exact by design: D-b3 keeps `sensitive` on the DO.
  - `jwksFetch` covers a cold isolate's key fetch, and an isolate with no keys has to fetch them.

  **Decision:** c6 re-labels both as "by design (D-b3); one Auth DO at N = 1, the token's Auth shard at N > 1 (#217 c)", and moves their `removedBy` to that wording. At N > 1 they no longer name a singleton, and they are still counted under the `auth` kind (`packages/runtime/src/singletons.ts`). #250's criterion 1 then reads true only with that exemption, which Q2 states.
- **`jwksFetch` per isolate.** Its count becomes "one per shard seen, at most N". It comes from the embedded union (`EMBER_AUTH_JWKS`) and from unknown tagged `kid`s.
- **New exact-count scenarios.** c4 adds N = 4 scenarios to `examples/files-auth-jobs/test/singletons.test.ts`, with their own exact counts.
- **New RPCs are counted.** Each is counted per operation, like every Auth RPC, and none of them is on the hot path:
  - `remote`, `reserve`, `cancel`, `ownsVerification` and `applyDirectory`;
  - `refAdd`;
  - the queue deliveries, including the move's `moveIn`, `prepared`, `activate`, `fwdSet`, `fwdAck` and `rehome`;
  - the limiter's `consume`;
  - the redirect and `moved` re-sends.
- **`lint:singletons`.** Every Auth stub still comes from `authStub`/`uncountedAuthStub`, which take the shard index. `scripts/check-singletons.ts` needs no change.

## 13. Costs

Prices are Cloudflare's Workers Paid plan as published (re-check at implementation):

| Item | Price | Included per month |
|---|---|---|
| Workers requests | $0.30/M | 10M |
| DO requests | $0.15/M | 1M |
| DO duration | $12.50/M GB-s (billed at 128 MB while active) | 400k GB-s |
| DO SQLite rows read | $0.001/M | 25B |
| DO SQLite rows written | $1.00/M | 50M |
| DO SQLite storage | $0.20/GB-month | 5 GB |

At N = 1 nothing changes. Every row below applies only at N > 1.

| Item | Cost at N > 1 |
|---|---|
| An idle shard | storage only; a hibernated DO bills no duration |
| **Rate limiter** (B11, A-N3) | one `consume` RPC per `/api/auth/*` request, remote with probability (N−1)/N: ≈ +$0.15 per 1M auth requests, `/get-session` included. The row read and write exist today; they move. |
| Email sign-up (co-located) | +2 rows written (the entry, the binding): +$2 per 1M sign-ups |
| Remote reservation (a remote username at sign-up, an OAuth or SSO new user off its email's shard, change-email, a remote slug) | +2 DO requests (reserve, confirm) and ≈ +9 rows written: the entry, its activation, the tombstone, the grant, its use and its clean-up, the binding, the confirm outbox insert and delete (A-N4). ≈ $9.30 per 1M. |
| Sign-in | unchanged in the common case. +1 DO call for a user homed off its email's shard, until the rebalance. |
| OAuth sign-in, returning user (home hint) | unchanged |
| OAuth sign-in, user homed elsewhere, no hint (B17) | +3–4 DO requests: a directory read, account and user reads, an account-token update and a session create on H. ≈ $0.60 per 1M. |
| Expo OAuth sign-in (A7, B17) | the proxy's probe: N + 1 DO requests. $2.55 per 1M Expo sign-ins at N = 16. |
| Token-only link click (probe) | N + 1 DO requests: $4.95 per 1M clicks at N = 32 |
| Org endpoint naming an org | +1 DO request (the session read from H) with probability (N−1)/N |
| Active-org request without the `auth_org` cookie (bearer clients) | +1 more (H's redirect) |
| Member-user copy | +1 row written on O per member added, and per user update per org of the user; one outbox delivery each |
| Membership mirror | +1 row written on H per membership change and per org rename |
| User delete | one `userDeleted` delivery per org shard of the user |
| "My orgs", "my teams" | 1 call, local on H |
| Invitations by email | N calls per list |
| Admin user page | N calls |
| Directory storage | ≈ 2 entries and 2 bindings per user, ≈ 200 B each: ≈ 0.8 GB per 1M users, ≈ $0.16/month |
| **(b)'s feed reads** | **× N.** Every colo reads every shard's head every A/2 once traffic spreads. At the #217 target that is ≈ 100/s per shard (auth-refresh §3.4): ≈ 263M requests a month ≈ $39, plus ≈ 329k GB-s ≈ $4 of duration, per shard. ≈ $1,400/month at N = 32. |
| Enable (backfill and step 2), once | ≈ $10 per 1M users (§11.2) |
| Rebalance, once | ≈ $80–90 per 1M users in rows, plus ≈ $1.80 in DO requests (§11.3.9; revision 2 said $17, RB11) |
| Moved users afterwards | one forward per old session until its client adopts the new token. Clients that never adopt pay 2 more DO requests per auth request (§11.3.8). |
| Add-member, accept-invitation | +1 DO request (the `refAdd` RPC) when the user is new on O and H ≠ O; it replaces revision 2's prefetch |
| Shards in different regions (no `ember.locationHint`, B12) | every cross-shard step above pays an inter-region round trip (≈ 70–150 ms across continents) instead of a few milliseconds. No DO time, since no shard waits inside a transaction (§4.2). Recommended: set the hint. |

**Scale check on the feed reads.** The same target serves 33,000 refreshes/s through the Worker, ≈ 87B Worker requests a month ≈ $26,000. The feed reads at N = 32 are ≈ 5 % of that. They are the main cost of (c) and the reason to keep N as small as the load needs.

Choose N from §1's full-mix table at the app's own launch rate and peak factor, per shard:
- the full mix over ≈ 50 % of one DO;
- a sign-in or sign-up burst over ≈ 86/s;
- a `sensitive` rate over ≈ 2,000/s;
- sessions over 20M.

Do not choose it from the session count alone.

## 14. Failure analysis

| Failure | Effect | Bound or recovery |
|---|---|---|
| One Auth shard down | Its users cannot sign in or pass `sensitive` checks. Their refreshes continue in the Worker until its snapshot ages past A, then fail as (b)'s DO-down case. Keys whose directory entry is on that shard cannot be signed up or looked up. Org endpoints of the orgs homed there fail. Other shards' users are unaffected, except remote reads into the down shard (`AuthRemoteUnavailable`). | Platform restart. The blast radius is 1/N of users, where it is all users today. |
| A remote call fails or times out | Outside a transaction: the flow fails with a 500 and nothing is committed. A deferred write after the commit: `AuthPartialCommit`, with the local part committed. | Each flow's retry is idempotent (§4.2's list). |
| A transaction needs more than 8 distinct re-runs | `AUTH_BUSY`, nothing committed, logged as a bug | An endpoint with K distinct needs completes in K + 1 runs without contention (§4.2). Past 8, a hook or flow reads an unbounded set of remote rows, which is a bug to fix, not a load condition. |
| A crash between grant and commit | A pending entry holds the key; the grant is recorded. | D's check after 30 s: the home fences and answers free (§5.2). Model-checked. |
| An abort | The grant is fenced and cancelled at once. | Model-checked, including the abort step itself. |
| A lost confirm, cancel or release | The entry stays pending, or active for a deleted row. | The outbox re-sends. D's check covers a pending entry. Model-checked. |
| Cross-shard deadlock | Not possible: no shard awaits another while a transaction is open (§4.2). | c3's assertion and the workerd cross-reservation test. |
| A forged or stale route cookie | The request reaches a shard without the flow's row, which answers Better Auth's normal invalid-state error. A forged MAC is ignored. | The user restarts the flow. |
| A misroute bug | The shard refuses (`AuthMisrouted`) and logs both indexes. | A bug, caught by tests. |
| A redirect loop | `AuthRouteLoop` after one redirect. | A bug: logged. |
| An outbox lag (mirror, member-user copy, cascade, replicas) | "My orgs" of another user, an org's view of a member's profile, a deleted user's member rows, or a replica are stale for seconds, longer while the receiving shard is down. Access checks read O's member rows and H's sessions, which are exact. | Outbox retries, as today. |
| O down while a user is deleted | The `userDeleted` delivery waits. The org keeps the deleted user's member row, with its copy, until O is back. The user cannot act: its sessions are gone. | Outbox retries. |
| A shard down during a move | **Before the handoff** (T down): the user is frozen on S. Its writes answer `AUTH_BUSY` and its reads still work. **After the handoff** (T or G down): no copy serves the user, and every request for it answers `AUTH_BUSY` until T and G are back (§11.3.3). | Before the handoff, the CLI abandons after 10 s, and S serves again. After it, the move only rolls forward; this is the price of one writer. With S = G, the window is one delivery to T. |
| A user's old session token, from a client that never adopts the new one | Every auth request pays the forward: up to 2 redirects (§11.3.8). | The alias lives as long as the session, so the client is not signed out. `aliasedRequests` in the status page counts them. |
| A protocol queue stuck at its head | Messages to that one target wait. Other targets are unaffected, since queues are per pair (§5.2, RA15). | Retried with backoff for as long as the row exists. Reported as `stuckQueues` after 10 min. |
| Deploy skew: an old Worker and new DOs | An old Worker sends everything to shard 0. A shard refuses requests that are not its own. Shard 0 serves legacy and its own users and refuses the rest with `AuthMisrouted`. | `ember.shards` is a static setting. `sameStaticSettings` holds the deploy until Workers match, as (b) does for `refresh`. Gradual deploys therefore need the CLI's version gate: N > 1 is enabled only by the migration command or at an environment's first deploy. |
| Rollback after enabling | Users homed on shards other than 0 are stranded. | Refused by the CLI (§11.4). |
| Clock skew | Pending timeouts and the reserve age are measured on D's own clock, against the `sentAt` drawn with the request id. Sync rows and mirror sends use the same rule. Fencing makes all of these liveness parameters, not safety ones. | Safe at any skew. Live while skew stays under 9 min for reserves (§5.2) and 23 days for profile sync (§11.3.4). The model checks the reserve's rule with a bounded clock and skew (§5.4). |
| **Enumeration side channel** (A18) | Sign-in for a user homed off its email's shard makes one more intra-region RPC (≈ 1–5 ms) than for a local user or an unknown email. That could reveal "this email exists and was created by OAuth or SSO, or changed". The difference sits next to the Worker's ≈ 72 ms scrypt, whose own spread is larger. | The rebalance shrinks the set of such users to those created since its last run. c4 measures both distributions and, if they can be told apart, pads the unknown-email path with one dummy call to a random shard. |
| **Targeted hash flood** (B22) | An attacker who could choose keys of one shard could aim sign-up or sign-in floods at 1/N of the users. | Prevented: placement is keyed (`place`, §2.2), so keys cannot be aimed. The limiter is cluster-wide per key (D-c9). |
| **Scatter and probe load** (A19) | Probes and scatters hit every shard once per call, so each shard sees their global rate. | They share a ≈ 3,000 cheap calls/s ceiling at any N (§4.4). A mobile app pays one probe per Expo OAuth sign-in. |
| **Profile-sync bottleneck** (B8) | Sign-ups above ≈ 1,000/s queue in `global:main`'s profile sync while Auth keeps up. | A per-user `shard` for profile sync (D-c16). The deploy warns at N > 1. |

## 15. Public surface

Rows marked *behavior* add no name but change what an existing name does. Every row is opt-in at N > 1 except c1's token shape, which is compatible.

| # | Surface | Type / values | Default | What | Slice |
|---|---|---|---|---|---|
| 1 | *behavior* `isSessionTokenShape` | — | — | Accepts 32- and 33-character tokens, so a Worker rolled back to c1 still accepts tagged tokens. | c1 |
| 2 | `ember.shards` in `auth.config.ts` / `emberAuth({ shards })` | power of two, 1 to 64 | 1 | The number of Auth shards (§2.1, D-c15). Sticky. | c6 |
| 3 | `ember.locationHint` | a Cloudflare location hint | none | One location for every Auth shard (D-c17). | c6 |
| 4 | *behavior* `defineAuth` at N > 1 | throws | — | Refuses `scim`, `oauthProvider`, `oidcProvider`, `mcp`, `deviceAuthorization`, `oauthProxy`, `oauthPopup`, any unaudited plugin id, `advanced.database.generateId` and a custom anonymous `generateRandomEmail` (D-c10). | c6 |
| 5 | *behavior* ids, session tokens, magic-link tokens and JWT `kid`s at N > 1 | 33-character tagged form | — | Apps that parse ids or tokens must not assume 32 characters. Release note. | c1 (behind the test flag), public with c6 |
| 6 | *behavior* API keys at N > 1 | `…-e<3 base-36>` suffix, appended to the app's own `customKeyGenerator` output too | — | §2.2 (RA17). Release note. | c1, public with c6 |
| 7 | `AUTH_BUSY` | Better Auth API error, HTTP 503, `Retry-After: 1` | — | D-c14: a reservation or remote call that cannot finish, retries exhausted on `stale`, a write to a frozen user, any request in a move's handoff window, a re-run past 8 needs | c2 |
| 8 | *behavior* Better Auth's rate limiter at N > 1 | — | — | One counter per key across shards (D-c9). | c4 |
| 9 | Cookies `<cookiePrefix>.auth_route`, `.auth_home`, `.auth_org` | HttpOnly, Secure, SameSite=Lax; 10 min / 400 days, kept at sign-out (RB12) / the session's lifetime | — | §3.1 rule 4 | c4 (route, home), c5b (org) |
| 10 | *behavior* `/api/auth/jwks` and `EMBER_AUTH_JWKS` | — | — | The union of every shard's keys. | c4 |
| 11 | Secret binding `EMBER_AUTH_PLACE_KEY` | 32 bytes, set by the CLI | — | The placement key (§2.2). Never rotated. | c6 |
| 12 | `EmberAuthHook.rotateKeys` answer, rotation endpoint JSON | `+ shards: Array<{ shard, wrappedUnder, deletedKids? }>`, `missingShards?`; `wrappedUnder` is the oldest, or `null` | — | §7.3 | c6 |
| 13 | `GET /api/_ember/auth/status` | `+ shards: Array<{ shard, sessions, reconfirmRate, beyondSupportedScale, directoryPending, outboxDepth, stuckQueues, feedPages, moved, aliasedRequests }>`, `+ rebalance?: { moved, remaining, rate, paused }` | — | §9, §5.2, §7.2, §11.3 | c6 (c8 for `rebalance`, `aliasedRequests`) |
| 14 | `/api/_ember/auth/users` | opaque cursor; `missingShards?: number[]` | — | §9. The numeric cursor still works at N = 1. | c6 |
| 15 | `ember auth shards status` | CLI | — | §9 | c6 |
| 16 | *behavior* L3 replica source names at N > 1, and the applier's source family | shard 0: `auth`; shard k > 0: `auth:<k>`; a table declaring `source: "auth"` accepts `auth` and `auth:*` (server `replica.ts` `tableOf`, `replicaTablesOf`) | `auth` | One source per org, its home O (§6.5, RA12, RB10). No rename at `enable`. contracts.md note. | c5b |
| 17 | *behavior* DDL at N > 1 | the four org-tier user foreign keys omitted | — | §6.2. Cascade by outbox. | c5 |
| 18 | *behavior* `ember deploy` at N > 1 | warning | — | Profile sync left on `global:main` (D-c16). | c6 |
| 19 | `ember auth shards enable --shards N [--yes]` | CLI, admin feature `auth/shards` | — | §11.2 | c7 |
| 20 | `ember auth shards rebalance [--rate R] [--abandon-after S]` | CLI | feed-safe rate; 10 s | §11.3 | c8 |
| 21 | *behavior* re-issued session tokens for moved users | `Set-Cookie`, `set-auth-token`; the old token stays valid as an alias for the session's lifetime | — | §11.3.8. A client that never adopts the new token keeps working and pays a forward per auth request. | c8 |
| 22 | *behavior* `ctx.authCommands` at N > 1 (when #235 lands) | throws `CommandNotRoutable` | — | §10.1 | #235 |
| 23 | *behavior* `EmberAuthClient.request()` (React Native) | adopts `set-auth-token` from any answer and stores it like `establish()` | — | §11.3.8 (RA4, RB2). Idempotent at N = 1. | c1 |
| 24 | Errors seen by clients at N > 1 (RA19) | HTTP 500 with Better Auth's error shape and a `code`: `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable`, `AuthMisrouted`, `AuthRouteLoop` | — | §3, §4.1, §4.2. Each is a bug or an outage, logged with the shard and the flow. Clients treat them as any 500. | c3a, c4 |
| 25 | *behavior* `databaseHooks` `*.before` at N > 1 | may run more than once per request, once per transaction re-run | — | §4.2. Documented: external effects belong in `*.after`. | c3b |
| 26 | *behavior* `internal.users.sync` on app shards | drops a row whose `uver` is not newer than the last applied one for that user; keeps delete tombstones 30 days (`_ember_auth_sync`) | — | §11.3.4. At N = 1 the rows arrive in order, so nothing is dropped. | c5a |
| 27 | *behavior* Better Auth's `organization` plugin's `membershipKey`, row-id and `incrementOne` clauses | routed by the row's own tag or served on O | — | §4.1, §6.9 (RB8) | c3a |

## 16. PLAN decisions changed

Each change lands with the slice that makes it true. This PR adds only a pointer to this note in PLAN §9's list of designs.

| Where | Today | Change | Slice |
|---|---|---|---|
| D8 | "first-party Better Auth running in a dedicated `Auth` DO" | "… in the `Auth` DO, optionally N ≤ 64 Auth shards keyed by the user's home (`ember.shards`, [`auth-sharding.md`](design/auth-sharding.md))" | c6 |
| D16 and §5 (line 175) | "`global:main`, `System` and `Auth` are single DOs" | "… `System` and `Auth` (one DO, or the token's Auth shard when `ember.shards` > 1) …". The JWKS fetch count becomes "per Auth shard seen". The allowlist's `sessionCheck` and `jwksFetch` become "by design" (§12). | c6 |
| §9 Design, "strong uniqueness on email and slug" | from the single DO's SQL `UNIQUE` | "… by SQL `UNIQUE` at N = 1, and by the uniqueness directory (§5 of the note) at N > 1" | c2 (text), c6 (public) |
| §9, rate limiter | per DO | "one counter per key across Auth shards" | c4 |
| §9 measured ceilings | single DO | adds the knee of §1 and "scales with `ember.shards`" once c6's bench measures it | c6 |
| §22 L3 | one source `auth` | "one source per Auth shard: `auth` for shard 0, `auth:<k>` for the others; a replica table accepts its declared source's family; an org's rows all come from its home" | c5b |
| D4 | fixed classes | unchanged: Auth shards are instances of `Auth` | — |

## 17. Slice plan

Each slice is ≤ ~1,500 non-test lines (tests, models and docs excluded) and leaves `main` releasable. Nothing is reachable at N > 1 before c6 exposes `ember.shards`. Until then N > 1 exists only behind the internal `EmberAuthSettings.testShards` flag, as (b) did with its test flag.

N = 1 stays the default after c6, and no slice flips a default. Estimates are against code of the same kind: `adapter.ts`, `worker.ts`, `lazy.ts`, `ddl.ts` (428 lines), `auth-outbox.ts` (509), `auth-replicas.ts`, server `replica.ts`. c4 builds per-shard (b) on (b)'s code, which is not merged yet, so its estimate carries (b)'s uncertainty (A21).

Revision 3 adds the work the re-checks found. c3 and c5 are each split in two to stay under the cap, which gives 10 PRs.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **c1. Layout and tags** | `routing.ts` (tag, `shardOf`, keyed `place`, `AUTH_ROUTES` skeleton); shard-aware `authStub` with the location hint; shard index self-check; `_ember_auth_user_meta` with `hv`, and every placement hook reading it; ALS placement and the tagged, pinned `generateId`; the session hook (id and token); `kid`; the API-key suffix wrapping the app's generator; magic-link `generateToken`; the RN client's `request()` adopting `set-auth-token`; `testShards` flag | `isSessionTokenShape` accepts 33 (row 1). The RN change (row 23) is idempotent at N = 1. Everything else only under the flag. | ~1,100 (routing helpers and `place` 250, stubs and hint 100, self-check 60, placement, `hv` and generators 360, hooks 100, API-key wrap 40, RN client 60, flag and settings 130) |
| **c2. Directory, reservation and queues** | `_ember_auth_dir`, tombstones, grants, bindings and the commit triggers; `reserve`/`grant`/`confirm(r, owner)`/`cancel`/`release`/`query` with `sentAt` fixed per id; **per-pair queues** that never park (D-c19), used by every later slice; the co-located path; fence-and-cancel at request end; the daily audit sample; `AUTH_BUSY`; the model moved from `docs/spikes` into `packages/auth/test/directory-model/` | DDL only under the flag | ~1,500 (DDL and triggers 350, RPCs with owner 330, per-pair queues 250, queue wiring 150, co-located path 150, request end 100, audit 60, errors 110) |
| **c3a. Adapter router** | the owner rule with row ids, tagged ids of org rows and derived keys (§4.1); the clause classifier (`IN` split, join path, local presence); `Auth.remote` with every adapter operation; deferred post-commit writes; hook locality; `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable` | only under the flag | ~1,000 (classifier and owner rule 450, remote RPC 300, deferral 150, hooks and errors 100) |
| **c3b. Re-run wrapper** | the need recorded in ALS and the signal; rollback for re-run keeping grants; pre-reservation from the body and from lookup misses; ids pinned per (request, model, ordinal); the K + 1 bound; the no-RPC-in-transaction assertion; feed rows from remote writes into the reset check | only under the flag | ~800 (wrapper and flag 250, pre-reservation 200, pinned ids 120, request end 80, assertion 70, reset rows 80) |
| **c4. Worker routing and per-shard (b)** | the full `AUTH_ROUTES` (Expo proxy included); redirects with body buffering, up to 3 `moved` hops, and the hint cache with eviction; `credentialHash`'s `{ home }`; route cookies and the long-lived home cookie; the probe; routed `consume`; per-shard snapshots, keys, admission and colo keys; windows sized by each shard's feed rate, with shard 0's pin; tagged-`kid` fetch; singleton scenarios at N = 4 | only under the flag | ~1,500 (routes table 400, redirects, `moved` and probe 300, cookies 130, limiter 120, per-shard (b) state 330, sizing by load 220) |
| **c5a. Org tier: refs, copy, versions** | FK omission at N > 1 for new shards; `_ember_auth_refs` with the `refAdd` RPC, its tombstones and the 60 s commit rule; the `userDeleted` cascade; `uver`; the member-user copy fed by `uver`; the app-side `_ember_auth_sync` check with tombstones and the age rule | only under the flag (the sync check drops nothing at N = 1) | ~1,050 (DDL 60, `refAdd` RPC and tombstones 250, cascade 150, copy and feed 280, `uver` 80, app-side sync check 230) |
| **c5b. Org tier: mirror, endpoints, replicas** | the membership mirror with tombstones and the rewritten reads; org endpoints (session read from H, the `auth_org` cookie, accept-invitation deferral) and §6.9's endpoint walk as a test; the replica source family in server `replica.ts` and codegen; O as single source, H's `user` replica trigger off; SSO homed by email; invitation scatter; org deletion | the family match accepts exactly `auth` when no `auth:<k>` source exists, so N = 1 is unchanged | ~1,000 (mirror 260, endpoints 150, source family 120, replicas 200, SSO 100, scatter and deletion 170) |
| **c6. Public option, admin, key ops** | `ember.shards`, `ember.locationHint`, `EMBER_AUTH_PLACE_KEY` and their checks; `defineAuth` refusals; admin listing merge and cursor; dashboard shard picker and warning; rotation fan-out with per-shard answers and `missingShards`; the JWKS union; status per shard; `ember auth shards status`; the profile-sync warning; allowlist re-label; contracts.md "Auth" and "Dashboard"; PLAN D8, D16, §9, §22 edits | the public option, default 1. At 1, every path is today's (tests assert byte-identical DDL and tokens at N = 1). | ~1,230 (options and refusals 200, admin merge 300, dashboard 200, rotation fan-out 200, JWKS union 130, status and CLI 200) |
| **c7. Enable (N = 1 → N)** | `ember auth shards enable`; `auth/shards` admin feature; precondition scan; the data-preserving FK rebuild on shard 0 and the org-tier tables and user meta from its own rows; shard 0's window pin; the legacy probe for routing and grants; the throttled backfill walker with bindings and `adopt`, and the adopt check of B16; completion; the CLI's one-way guard; the model extended with `adopt` and the legacy probe | the command is new | ~1,100 (CLI 250, preconditions 70, data-preserving rebuild 220, org tables and meta 80, probe 150, walker, adopt and throttle 230, completion and guard 100) |
| **c8. Rebalance** | `ember auth shards rebalance`; freeze, `moveIn`, handoff, `fwdSet`/`fwdAck`, activate, `rehome`, abandon; trigger suppression; forwarding on G and on former homes; aliases, `aliasGone` and token re-issue; moved binding markers; the org-tier state in the snapshot; the feed-safe rate and pause; the status fields; model R moved into `packages/auth/test/` | the command is new | ~1,500 (move steps and abandon 600, trigger suppression 80, forwarding 200, aliases and re-issue 200, rehome and markers 100, org-tier snapshot 80, CLI, rate and pause 240) |

Total ≈ **11,800** non-test lines over 10 PRs. Revision 2 said ≈ 9,800 over 8. The ≈ 2,000 added lines are:
- the move protocol as specified (c8, +400);
- the re-run wrapper's flag, pinned ids and lookup-miss pre-reservation (c3b);
- per-pair queues (c2);
- `hv` and the RN client (c1);
- `refAdd` as an RPC, `uver` and the app-side sync check (c5a);
- the source family (c5b);
- the data-preserving rebuild and the throttle (c7);
- sizing by load (c4).

**c8 is conditional.** Approve it only on two conditions: model R passes in CI's `auth` row, and its implementation is reviewed against model R before merge. This follows review A's recommendation, now that the model exists.

## 18. Test plan

Remote runs stay inside the bench envelope (≤ ~1M rows). Anything larger is a proposal for #283.

| Slice | Node | workerd | Model | Bench |
|---|---|---|---|---|
| c1 | tag round-trips; `shardOf` for legacy, tagged and malformed values; `place(·) mod N` consistent for every power of two ≤ 64; generators under the ALS scope and outside it; the session hook sets id and token from `hv`; every placement hook reads `hv`; the API-key wrap of an app generator; the RN client adopts `set-auth-token` from a `/get-session` answer; a test that fails when Better Auth adds a `generateId` call outside the adapter; N = 1 tokens and ids byte-identical to today | 33-character tokens verify in `lookupSession`; a misrouted request is refused; the flag off gives today's DDL | — | — |
| c2 | the protocol over N in-process shards on `node:sqlite` with a fault-injecting transport (loss, duplicate, crash, delay, abort): every Better Auth flow that creates a unique key, two racers per key, U1 and U2 asserted after each step; a commit without its own grant refused by the trigger; a profile update leaves the binding alone; the confirm sets the owner; a re-send keeps `sentAt`; per-pair queues: one stuck target does not block another, and nothing parks | N = 4 real Auth DOs: concurrent sign-ups for one email (1 winner); an abort releases at once; a crash between grant and commit (`ctx.abort`), the entry cleared by D's check; the outbox re-sending a confirm | `reservation-model.ts` at §5.4's jobs in CI's `auth` row (clock, owner and re-run jobs included); multi-key creates as a third scenario; the unchecked bounds with partial-order reduction | — |
| c3a | Better Auth's adapter suite (460 tests) unchanged at N = 1, and at N = 2 through the router for the routable tests; the owner rule for every clause the organization plugin issues (§6.9: row ids, `membershipKey`, `incrementOne`), each asserted to its shard; `AuthNotRoutable` for each unlisted scan; accept-invitation and SSO deferral with an injected failure | the OAuth callback on X with a user on H; local presence for a moved user's tagged id | — | — |
| c3b | a re-run of every audited transaction (no duplicated after-commit hook); one test per Better Auth catch site (sign-up's `createUser`, `with-hooks.mjs:207-216`) with a need recorded and the exception swallowed: nothing commits, then the re-run commits; a new OAuth user commits in one run; K remote needs complete in K + 1 runs; pinned ids are equal across runs | the grant reset after a remote write; **two shards reserving on each other under load, no stall** | the reservation model's re-run jobs in CI | — |
| c4 | the routing table against Better Auth's endpoint list (a test fails on an unrouted endpoint of an audited plugin, `/expo-authorization-proxy` included); probe ownership with plain, hashed and custom `storeIdentifier` | every endpoint of §3.2 end to end at N = 4 (`examples/files-auth-jobs` with `testShards: 4`); Expo OAuth through the proxy; singleton exact counts at N = 4; isolate memory at N = 64 with full windows; shard 0 at N = 16 with legacy traffic and its pinned window; a `moved` chain of 2 hops and the cache eviction | — | local Miniflare (`docs/spikes/local-bench`): sign-up, sign-in and `sensitive` rates at N = 1, 4 and 16, with the limiter on |
| c5a | copy convergence by `uver` under reordered and duplicated deliveries; a profile update between `refAdd` and O's commit; **a user delete racing add-member** at each interleaving (RA7, RB7): no member row or copy survives; the removed-member-does-not-reappear case; the cascade after a user delete with O down; the app-side sync check drops an older `uver` and keeps a deleted user deleted | org create, invite to a new email, sign-up, accept and `get-full-organization` at N = 4 (2 DO calls, asserted); delete a member user | model R's org jobs (R2, R3) in CI | — |
| c5b | mirror convergence with tombstones under a duplicated direct send; §6.9's endpoint walk at N = 4 with the router's trace; the source family accepts `auth` and `auth:<k>` and refuses anything else; resync selection by family | replicas reach `org:<id>` from O only, with the user row before or with the member row; a shard-0 org keeps source `auth` with no resync after `enable` | — | `get-full-organization` at 10, 100 and 1,000 members (RA18, RB13) |
| c6 | `defineAuth` refusals; cursor merge with ties on `createdAt`; `missingShards` | rotation fan-out (normal, emergency, secret) with one shard failing; dashboard browser test with the shard picker | — | remote, in the envelope: N = 8 with 1M users and a sign-in burst, against N = 1 on the same data; the `sensitive` rate per shard |
| c7 | the precondition scan; **the data-preserving rebuild** (row digests equal, foreign keys as expected, indexes and triggers present, no journal rows, org flows pass; RA8); backfill ordering against concurrent email changes and deletes on shard 0; the B16 interleaving; the throttle | enable on a populated N = 1 deployment (10k users); legacy users sign in and reset passwords **during** the backfill; legacy and new users sign in after it; legacy tokens keep working | the model extended with an initial row and no entry, `adopt`, the adopt check and the legacy probe, with seeded bugs (adopt overtaking a release, a probe skipped on routing) | remote, in the envelope: backfill of 1M users, time and rows written |
| c8 | the move steps with a crash between each; trigger suppression (no sync, replica or cascade row for a move); forwarding after 1, 2 and 3 moves, by id, old token and email; aliases for cookie, bearer and RN clients that never adopt the new token, across the session's sliding expiry; a JWT with an old `sid`; abandon before and refusal after the handoff | rebalance 10k legacy and misplaced users while they sign in, refresh, change email, revoke and are deleted; nobody is signed out; the org tier follows; the app's `users` table sees no create or delete | **model R** (`move-model.ts`, §11.3.6) in CI's `auth` row, all jobs and its 15 seeded bugs | remote, in the envelope: rebalance of 1M users at the feed-safe rate, time, rows written, shard 0's DO time and feed window |

Beyond the envelope (10M users, N = 64 at its ceiling, the real-gap drain at N = 32, a 10M-user rebalance) the runs are proposals for #283, not part of any slice.

## 19. Out of scope and follow-ups

- **SCIM at N > 1.** Its batches change many users in one transaction, whose homes are spread by email. A SCIM design needs per-user steps or per-home batches.
- **`oauthProvider` / `oidcProvider` / `mcp`.** They need a tagged authorization code. That means an upstream option for the code generator, or a code-to-shard pointer written by the issuing shard.
- **`deviceAuthorization`.** A single owner for the device/user pair.
- **`oauthProxy`, `oauthPopup`.** An audit of their cross-origin state.
- **Resharding N → N'.** Bucket moves with the rebalance's move protocol, plus a plan for directory entries and org rows.
- **App-declared routes for unaudited plugins** (`ember.authRoutes`), the escape hatch for D-c10's refusal.
- **An email-keyed pointer for invitations,** if the invitations scatter shows up in profiles.
- **A secondary index for substring search over users at scale.**
- **A per-user default for profile sync at N > 1** (D-c16 warns today; Q10).
- **Moving legacy organizations off shard 0** (§11.3.7, Q11): a replica-source handover with a resync per org, refs rewritten on every member's home, and forwarding for the org's tagged ids. It needs its own model, like model R. It is needed when a B2B app's launches exceed shard 0's legacy-org ceiling.
- **`/get-session` in the Worker** (auth-refresh's follow-up, Q12). It is the cheapest lever on the N = 1 knee (§1), and it helps at any N.
- **Partial-order reduction in the checker**, to close the reservation model's unchecked bounds (§5.4).

## 20. Tensions found in #217, #235, #243, #250 and auth-refresh.md

1. **D-b22 budgets the whole DO for refresh work.** It gives the ≈ 390/s ceiling to reconfirmations (240/s) plus a rollout (150/s). That leaves nothing for sign-ins, `sensitive` checks, feed reads or the limiter on the same DO. Its "≈ 20M supported" therefore holds only with near-zero sign-in traffic. §1 states the combined budget. Suggested fix: auth-refresh's D-b22 text should say that its budget excludes sign-ins and `sensitive` checks.
2. **auth-refresh §4.3 assumes one DO.** Secret-rotation confirmation (`wrappedUnder`) and the emergency rotation do. At N > 1 they must fan out and confirm every shard (§7.3).
3. **auth-refresh §5.1's grant reset reads only the executing DO's feed.** A write that lands on another shard is invisible to it. Remote writes must return their feed rows (§7.2).
4. **auth-refresh §3.3's window, filter and spill cap are per DO.** 16 pages and 1 MiB per snapshot do not scale to N snapshots per isolate. They are divided by N, and N is capped at 64 (§7.2).
5. **#217 (option 3) proposes `auth:<hash(userId) % N>` with the directory as "a separate DO set".**
   - `hash(userId)` cannot route a sign-in, a sign-up or a reset by email: the user id is unknown until the user is found. Even with a directory, every sign-in would pay a directory call before reaching the user's shard.
   - This note places a new user at its email's directory shard (D-c3) and tags its ids. A sign-up then commits the entry and the user in one local transaction, and a sign-in makes today's two calls.
   - A separate directory DO set would be a new DO class (PLAN D4), and every sign-up would cross DOs.
6. **#235's ordering and dedup are per source shard.** At N > 1 they become per (source shard, target Auth shard). A non-routable `where` must be refused (`CommandNotRoutable`), and creates need a target rule (§10.1). Recommended at N = 1 too, as a warning.
7. **#243's "once per minute per Auth DO isolate"** becomes up to N per org per minute. Moving the limit to the Worker, which auth-refresh's follow-up already does for the refresh path, makes it independent of N (§10.2).
8. **PLAN §9's "strong uniqueness on email and slug"** comes from one DO's SQL and does not survive sharding by itself (§5).
9. **PLAN D16 and §5 call `Auth` a single DO** (§16).
10. **The L3 replica pipeline has one source name, `auth`, and orders by source sequence** (`auth-outbox.ts:323`, `replica.ts:426-445`). At N > 1 it needs a source per shard and a single source per org (§6.5). contracts.md should say so.
11. **#250's exit criterion** ("Auth throughput … scales with the number of auth shards, re-measured and published") needs (c). The allowlist's `removedBy: "#217"` on `sessionCheck` and `jwksFetch` cannot be met by (b) or (c), since both calls stay by design (§12). Q2.
12. **Profile sync's default target is the singleton `global:main`** (`auth-outbox.ts:33,193`). Sign-up throughput past ≈ 1,000/s needs a per-user target, whatever Auth does (§1, D-c16).
13. **The Auth outbox is one FIFO across targets and parks a row after 10 attempts** (`auth-outbox.ts:35-38,177-180,358`). Protocol messages need per-pair queues that never park (§5.2, D-c19, RA15).
14. **Ember's React Native client adopts `set-auth-token` only at sign-in and sign-up** (`packages/react-native/src/auth.ts:212-224`; `request()` reads only `set-auth-jwt`, 203-204). Any server-side token re-issue needs `request()` to adopt it (§11.3.8, RA4, RB2).
15. **`/get-session` is still a DO call under (b)**, at every app launch, and #283(A) measures sign-ins only. The N = 1 decision needs the full mix (§1, Q2, RB9).
16. **The organization plugin issues row-id and derived-key clauses** (`membershipKey`, `incrementOne`), which an owner rule on placement fields alone cannot route (§4.1, §6.9, RB8).

## 21. Decisions for the owner

| # | Question | Recommendation | Reason |
|---|---|---|---|
| Q1 | **Go or no-go** on this design, and what an existing app gets. | **Go on c1–c7. Go on c8 on two conditions**: model R passes in CI, and c8's implementation is reviewed against model R. Under Q2's option (i), implementation starts after #283 measures the N = 1 per-operation costs; c1–c3b may start while it runs. An existing app gets, in order:<br>• `enable`: new users spread over N shards. The backfill is throttled to half of shard 0's off-peak spare time: ≈ 40 min at 1M users, ≈ 2 nights at 20M.<br>• `rebalance`: every user spreads, at ≈ 100 users/s bounded by shard 0's feed and DO time, so 10M users take ≈ 3–4 nights.<br>Nobody is signed out, including shipped clients that never adopt a new token (they pay a forward per auth request), and no id changes. The one-off cost is ≈ $90–100 per million users. After both, §1's N-fold ceilings hold for the whole population's sign-ins, sessions, refreshes and `sensitive` checks. **Legacy orgs stay on shard 0** (Q11). | With launches counted, one DO is over its budget at the #217 target at any peak (§1). The move protocol behind the rebalance is now specified and model-checked: 5 jobs pass, and 15 seeded bugs reproduce every reviewer scenario (§11.3.6). Revision 2's figures (≈ 11 h, ≈ $25 per million) assumed an idle shard 0 and left out rows (RA11, RB11). |
| Q2 | **Scope versus #250.** Its exit criterion: "Auth throughput (sign-in, sign-up, JWT refresh, `sensitive` checks) scales with the number of auth shards, re-measured and published". (b) alone does not meet it. | **(i) Implement (c) inside #250**, unless #283's measurement meets the budget below. In that case take (ii).<br><br>**The switch rule, as a full-mix budget #283 can measure** (RB9). #283 measures at N = 1, with (b) and the limiter on:<br>• the DO time of `/get-session`, a sign-in, a sign-up, a `sensitive` check and a DO-path refresh (t_gs, t_si, t_su, t_se, t_r);<br>• one DO's capacity C, in DO-s/s.<br>Take (ii) only if, at the #217 target and a peak factor f = 4, B = 116 · t_r + 0.02 + f · (116 · t_gs + 11.6 · t_si + 1.2 · t_su + 116 · t_se) ≤ C / 2. f = 4 is an assumption the owner may change.<br>With this note's estimates, B ≈ 2.2 DO-s/s against C / 2 ≈ 0.5. With `/get-session` in the Worker (Q12), B ≈ 0.9: still (i). #283(A) should add a `/get-session` ramp to its sign-in run, since a sign-in-only figure cannot decide this.<br><br>**(i) In #250.** Order: (b)'s slices, `/get-session` in the Worker (Q12), #283's measurement, then c1–c8 (≈ 11,800 lines, 10 PRs). c1–c3b (≈ 3,900 lines) can start while #283 runs. They are at risk only if #283 finds the per-operation costs about 4× lower than estimated. "Re-measured and published" means:<br>• local Miniflare rates at N = 1, 4 and 16 (c4);<br>• remote runs in the ≤ ~1M-row envelope: N = 1 vs N = 8 with 1M users for the full mix, and the enable and rebalance of 1M users (c6–c8);<br>• the results in `docs/PERFORMANCE.md` and PLAN §9.<br>10M users and N = 64 are a #283 proposal. #217 closes with c8. The allowlist's `sessionCheck` and `jwksFetch` are re-labelled "by design" (§12), and #250's criterion 1 says so.<br><br>**The ongoing costs of (i)** (RA16):<br>• the feed reads, ≈ $43 per shard per month at the target (§13);<br>• a permanent second code path, behind `ember.shards`;<br>• the migration commands, which existing apps must run.<br><br>**(ii) Amend.** The criterion becomes "JWT refresh scales in the Worker; the Auth tier's remaining ceilings are measured at N = 1 (#283) and published". "Scales with the number of auth shards" moves to a "Hyperscale 1" epic with (c). #217 closes with (b) plus this note, and the allowlist entries are re-labelled the same way. | The recommendation is unchanged, and the numbers now support it more strongly. With the full mix, one DO saturates at a peak factor of ≈ 1.4 at the target (§1), so the conclusion no longer rests on the 4–8× peak factor (RA16). Revision 2's switch rule measured sign-ins alone, which could have chosen (ii) while launches alone saturate the DO (RB9). |
| Q3 | **PLAN changes** (§16): D8, D16 and §5, §9 uniqueness, §9 rate limiter, §9 ceilings, §22 L3. | Accept, each landing with its slice. | Each change only describes what the slice makes true. D4 is unchanged. |
| Q4 | **Migration** for existing deployments (§11): one-way `enable` with a throttled backfill, then `rebalance` with the model-checked move. | Accept both, as opt-in commands. Recommend that new environments start at N > 1 when their expected full mix at peak is over half of one DO. With daily launches and an assumed 4× peak, that is above ≈ 2M sessions (§1). | The rebalance gives existing users the same ceilings as new ones, with no sign-out. Its cost (≈ $90–100 per million users, once) is small next to the feed reads' monthly cost. Its duration (nights, not hours) is set by shard 0's feed and spare DO time (§11.3.9). |
| Q5 | **N ≤ 64, and N → N' refused** in v1. | Accept. | Sized by load, isolate memory stays ≤ ≈ 47 MB at N = 64 and an 8× peak (§7.2), and 64 shards give ≈ 7,900 sign-ins/s at 10M sessions. A split reuses the move protocol, but needs its own plan. |
| Q6 | **Plugins refused at N > 1** (D-c10): SCIM, `oauthProvider`/`oidcProvider`/`mcp`, `deviceAuthorization`, `oauthProxy`, `oauthPopup`, unaudited ids, a custom `generateId`, a custom anonymous `generateRandomEmail`. | Accept, with the follow-ups in §19. | A clear refusal at config time beats a runtime failure. N = 1 is unaffected. |
| Q7 | **Public API beyond #217** (§15):<br>• `ember.shards` and `ember.locationHint`;<br>• `AUTH_BUSY` and the five 500 codes;<br>• the three cookies (`auth_home` long-lived);<br>• `EMBER_AUTH_PLACE_KEY`;<br>• `ember auth shards status|enable|rebalance`;<br>• per-shard status, rotation and users fields;<br>• the replica source family (`auth`, `auth:<k>`);<br>• token re-issue with aliases;<br>• the RN client's `request()` adopting `set-auth-token`;<br>• `*.before` hooks re-running;<br>• the app-side `uver` check. | Accept. Keep `ember.authRoutes` out of v1. | Each is needed to run, migrate or observe N > 1. The escape hatch for unaudited plugins can wait for a user who needs one. |
| Q8 | **Feed-read cost × N** (§13): ≈ $43 per shard per month at the #217 target. | Accept, and document "choose N from load, not sessions". | It is ≈ 5 % of the Worker request bill at that scale and buys a ceiling N times higher. |
| Q9 | **#235 and #243 adjustments** (§10): per-target ordering, create targets, bounded waits for cross-target references, `CommandNotRoutable` (recommended as a warning at N = 1 too), authorization by the member row on O, and the pre-warm limit in the Worker. | Accept. Post them as comments on #235 and #243. | Both issues stay implementable. Adopting the rules before (c) avoids breaking apps later. |
| Q10 | **Profile sync at N > 1** (D-c16): warn when it targets `global:main`, or default it to a per-user shard. | Warn in v1. Revisit the default once #283 measures the sign-up rate that `global:main` sustains. | Changing the default moves app data (the `users` table) between shards, which is the app's decision. |
| Q11 | **Legacy organizations stay on shard 0 in v1** (§11.3.7, RA10). The rebalance moves users, not orgs. | Accept for v1, and keep the org move as a follow-up (§19), started when an app needs it. | For a B2B app at the #217 target where every session belongs to a legacy org, `get-full-organization` at each launch costs shard 0 ≈ 0.12–0.35 DO-s/s on average (1–3 ms each, est.). That fits a peak factor up to ≈ 2.5 at 3 ms and ≈ 7 at 1 ms. It is the same load shard 0 carries today, without the rest. New orgs spread from `enable`.<br>An org move needs a replica-source handover with a resync per org, every member's refs rewritten, and forwarding for every tagged org-scoped id. That is ≈ 1,200 more lines and its own model, which would break c8's budget. c5b's measurement of `get-full-organization` decides when an app needs it. |
| Q12 | **`/get-session` in the Worker** (auth-refresh's follow-up) **before (c)**. | Schedule it in #250 ahead of c1. | It is the cheapest lever on the N = 1 knee: at the target it moves one DO's saturation from f ≈ 1.4 to f ≈ 4.8 (§1). It also cuts every shard's load at N > 1. It does not replace (c): at f = 8 the target still needs N = 2, and a 20M-session app doubles every term. |

## Appendix A. Review resolutions

One row per finding. On revision 1 (head 5213b68d): review A (A1–A21, A-N1–A-N7), review B (B1–B23), CodeRabbit review 6223231041 (7 threads) and freecorps-review (19 comments). On revision 2 (head f1d5116e): re-check A (RA1–RA20), re-check B (RB1–RB17) and CodeRabbit's two follow-ups, at the end. "Fixed" means the note or the model now does what the finding asks. "Partly" means part of it remains, as stated. "Answered" means the note explains why the finding does not apply.

### Review A

| ID | Finding | Resolution | Where |
|---|---|---|---|
| A1 | Request ids and grants roll back with the transaction, so an id is reused and U2, then U1, break | Fixed. Ids are random 128-bit values drawn in memory. Grants are written outside any transaction, and the reserve happens before the transaction. An abort fences and cancels. The seeded bug `reservation-in-transaction` reproduces A's counterexample, which fails on the old protocol and passes on the new one (A's variant run unchanged). | D-c4, §4.2, §5.1, §5.2, §5.4 |
| A2 | Cross-shard foreign keys fail on insert, and dropping them loses the cascade | Fixed. At N > 1 the DDL omits exactly four references. An outboxed `userDeleted` fan-out to every shard in `_ember_auth_refs` replaces the cascade. The member-user copy is deleted in the same apply, so `"User not found for member"` cannot happen. | §6.2, §11.2 |
| A3 | Legacy users stay on shard 0, so an existing app gets no relief | Partly (revision 3). `rebalance` moves every user to its email's shard with a model-checked protocol (model R). It keeps ids, re-keys sessions with aliases, and signs nobody out. It takes ≈ $80–90 per million users and ≈ 3–4 nights per 10M users (revision 2's ≈ $17 and ≈ 11 h were wrong, RA11, RB11). Legacy orgs stay on shard 0 (Q11, RA10). | D-c11, §11.3, Q1, Q4, Q11 |
| A4 | Moving (c) out of #250 contradicts its exit criterion; the allowlist entries cannot be removed | Fixed. Q2 gives options (i) and (ii) and recommends (i) with the numbers. `sessionCheck` and `jwksFetch` are re-labelled "by design" by c6. | D-c12, D-c13, §12, §20.11, Q2 |
| A5 | `IN` reads and member→user joins span homes, and `get-full-organization` becomes a scatter | Fixed. The member-user copy on O serves both, so `get-full-organization` costs 2 DO calls at any m and N. The call counts are corrected. | §3.2, §4.1, §6.3 |
| A6 | Remote calls inside a transaction hold the shard and can deadlock | Fixed. No cross-shard call is made while a transaction is open. Pre-reservation and prefetch, with re-runs on a miss, replace them. Deadlock is impossible, and a workerd test covers two shards reserving on each other. The knee is recomputed. | D-c6, §1, §4.2, §14 |
| A7 | `/expo-authorization-proxy` is not routed | Fixed. It is probed by `state` and sets the flow cookie, so the callback needs no second probe. | §3.1, §3.2, §8, §18 c4 |
| A8 | SSO and "org at the creator's home" put a tenant on one shard | Fixed. SSO users are homed by email, and only org rows live on O. IdP-initiated first sign-ins land on O until the rebalance. The per-tenant ceiling is stated. | D-c3, §2.3, §6.6 |
| A9 | `ver` is undefined; a version bumped by updates frees a held key | Fixed. `ver` is replaced by the binding id, the acquiring request's id, kept in a home-side binding table that profile updates never touch. Seeded as `binding-bumped-by-update`. | §5.1, §5.2, §5.4 |
| A10 | The checked bounds leave out duplicate × re-create × retry in `remote` | Partly (RA20). The class is checked on one home (`remote 2/0/2`, with duplicates and with all faults) with symmetry reduction. With a competitor, `remote 2/1/2 dup`, `remote 2/2/1 dup` and `S_BOUNDS` exceed 5M states and remain unchecked at these bounds; none was widened. | §5.4, model `JOBS` |
| A11 | #235 authorizes through the non-authoritative mirror | Fixed. The member row on O, read by tag, authorizes. If O is down, the command waits. | §10.1 |
| A12 | Isolate memory holds only in steady state; the floors break at large N | Fixed. N ≤ 64. The window, filter and spill cap all scale by 1/N, and the worst case is ≈ 25 MB. | D-c15, §7.2 |
| A13 | `/verify-email` routing and the `/change-email` reservation are aimed at the wrong place | Fixed. Routing is by the JWT's `userId` tag. The new email is reserved where the update commits. | §3.1 rule 3, §3.2 |
| A14 | A multi-key abort leaves pending entries, so retries see "already exists" for 30 s | Fixed. An abort fences and cancels every grant, and a request that ends with unused grants does the same. | §5.2 step 4 |
| A15 | `/passkey/generate-authenticate-options` always starts on shard 0 | Fixed. It starts on the home hint or a random shard, and sets the flow cookie. | §3.2, §8 |
| A16 | API-key tags are ambiguous, and the generator has no placement | Fixed. A fixed `-e<v>` suffix carries the tag (legacy keys have no `-`). Placement comes from the endpoint's ALS context (`organizationId`). | §2.2, §8 |
| A17 | Anonymous users and `generateRandomEmail` | Fixed. The `anon-<tagged id>@` form is exempt from the trigger. A custom generator is refused at N > 1. | §5.1, D-c10, §8 |
| A18 | The extra hop is an enumeration side channel | Fixed. Listed in §14, with the size of the difference. c4 measures it and pads if it is distinguishable. The rebalance shrinks the affected set. | §14 |
| A19 | Scatters and probes have a per-shard load equal to the global rate | Fixed. The ceiling is stated, with what a mobile app hits per sign-in. | §4.4, §14 |
| A20 | Migration preconditions and numbers are incomplete | Fixed. Custom or serial `generateId` and tagged-shaped legacy values are refused. The numbers now count N target calls and shard 0's outbox and binding rows (≈ $8 per 1M users). | §11.2 |
| A21 | The slice estimate omits the gaps | Fixed. ≈ 9,800 lines over 8 slices. c4's dependence on (b) is stated. | §17 |
| A-N1 | 10k sign-ups/s at N = 64 is not "at the ceiling" | Fixed. The example is removed, and §1 states N = 64's ≈ 7,900/s. | §1 |
| A-N2 | 7,000 vs 7,500 lines | Fixed: one number, ≈ 9,800. | D-c13, §17 |
| A-N3 | The limiter is one atomic `consume` | Fixed. D-c9 and §13 use one call. | D-c9, §13 |
| A-N4 | A remote create writes more than 4 rows | Fixed: ≈ 9 rows, each listed. | §13 |
| A-N5 | verification, rateLimit and jwks are partitioned, not complete | Fixed: "partitioned; each shard's scan cleans its own part". | §4.1 |
| A-N6 | `stale` in the text, `conflict` in the model | Answered. The home's step is the same for both (retry with a fresh id), so the model merges them. The user-visible mapping differs (D-c14) and is stated. | §5.2 step 5 |
| A-N7 | `oauthProxy`, `oauthPopup` not named | Fixed: refused at N > 1 until audited. | D-c10, §8, §19 |

### Review B

| ID | Finding | Resolution | Where |
|---|---|---|---|
| B1 | Reservations inside the transaction: id reuse, and the home held for the round trip | Fixed, as for A1 and A6. B's ROLLBACK variant scenario (`remote 2/1/1`, no faults) passes on the new model (74,996 states). | D-c4, D-c6, §4.2, §5 |
| B2 | Org endpoints are not local on O | Fixed. The owner rule routes member, invitation and teamMember by `organizationId`/`teamId`. The router sits under Better Auth's fallback joins, and `IN` lists are split by tag. The member-user copy serves joins, and the mirror serves `listOrganizations` and `listTeamsByUser`. Costs are corrected. | §3.2, §4.1, §6.3, §6.4 |
| B3 | `ver` is undefined, and both natural meanings break | Fixed. Binding ids replace `ver`. VREUSE is seeded as `binding-restarts-per-row`: it fails on the old protocol and passes on the new one at B's bounds (2,905 states). | §5.1, §5.4 |
| B4 | A session id drawn outside the adapter takes the executing shard's tag | Partly incorrect: `internal-adapter.mjs:327` runs only with `secondaryStorage`, which Ember refuses (`define.ts:72`), so the id comes from the adapter's create. Adopted anyway: the session hook sets the id as well as the token, and every outside-the-adapter `generateId` call site is listed and tested. | §2.2 |
| B5 | Replicas: no per-row version, a shared source name, and a removed member reappears | Fixed. Each shard drains under its own source name `auth:<k>`, and each org has a single source, O. User rows come from O's member-user copy, which drops H's updates once the user is no longer referenced. | §6.3, §6.5, §20.10 |
| B6 | Change-email verification routes to the new email's shard | Fixed. `/verify-email` routes by `userId`, and the new email is reserved at the update. | §3.1 rule 3, §3.2 |
| B7 | Legacy users cannot sign in or reset during the backfill | Fixed. The legacy probe applies to routing lookups as well as grants. | §3.1 rule 2, §11.2 |
| B8 | Profile sync into `global:main` caps sign-ups | Fixed. Stated in the knee: ≈ 1,000/s with the default. A per-user `shard` removes the cap, and the deploy warns at N > 1. | D-c16, §1, §14, Q10 |
| B9 | Q2 conflicts with #250's criterion | Fixed: options (i) and (ii), with a recommendation. | Q2 |
| B10 | Small errors in §1 | Fixed: sign-up ≈ 5 ms; the limiter is in the per-sign-in cost (≈ 7.9 ms); N = 64 is over the ceiling for 10k/s; one line count. | §1, §17 |
| B11 | The limiter's cost is counted for sign-in only, with the wrong call count | Fixed: one `consume` per `/api/auth/*` request, `/get-session` included. | §1, §13 |
| B12 | No placement for Auth shards | Fixed. One location hint for every shard (`ember.locationHint`), and the cost without it is priced. | D-c17, §2.1, §13 |
| B13 | Reserve-on-miss is scoped by one example | Fixed. Reserve-on-miss is removed. Only creates and key changes reserve, listed per endpoint, and lookups never reserve. Abuse is bounded. | §4.2, §5.2 |
| B14 | Pending entries marked disputed: the note and the model differ | Fixed. Only active entries are disputed; pending ones are asked after their timeout. | §5.2 step 2 |
| B15 | `stale` surfaces as "already exists" | Fixed: exhausted retries after `stale` give `AUTH_BUSY`. | §5.2 step 5, D-c14 |
| B16 | A legitimate interleaving stops the backfill | Fixed. D asks shard 0 about the adopt's binding and drops it when shard 0 answers `free`. | §11.2 step 4 |
| B17 | OAuth costs are understated | Fixed. The costs are listed, and the home-hint cookie makes a returning user's callback local. | §3.1 rule 4, §3.2, §13 |
| B18 | #235 creates and per-target ordering | Fixed. Targets are fixed at insert from the command's fields, with forwarding for keyed updates and bounded waits for cross-target references. | §10.1 |
| B19 | `owner` in the directory is unused | Fixed. It is used by lookups (a read by id at the home), by the co-located trigger and by `query`. | §5.1 |
| B20 | The organization plugin's "check on sign-up" scatter does not exist | Fixed: removed. | §4.4 |
| B21 | The mark's lifetime argues from an undefined deadline | Fixed. Reserves carry `sentAt`, D refuses those older than 60 s, and tombstones are kept 10 min. | §5.2 |
| B22 | Unkeyed Murmur3 lets an attacker aim floods at one shard | Fixed: placement uses a keyed HMAC (`place`, `EMBER_AUTH_PLACE_KEY`). | §2.2, §14 |
| B23 | Legacy custom ids could look tagged | Fixed: `enable` scans and refuses. | §11.2 |

### CodeRabbit (review 6223231041)

| Thread | Finding | Resolution | Where |
|---|---|---|---|
| r4826897962 | Routing precedence between tagged targets is undefined | Fixed. The id the endpoint names wins over the session, and the session is read from its home. | §3.1 |
| r4826897983 | No owner rule for composite clauses | Fixed. The placement field per model decides, so `checkMembership({ userId, organizationId })` routes to O. | §4.1 |
| r4826898018 | The commit trigger does not bind a grant to its request | Fixed. The trigger requires the binding's own grant, `req = bid`, in state `g`. | §5.1 |
| r4826898040 | Delayed duplicate reserves after the mark expires | Fixed. Reserves carry `sentAt` and are refused after 60 s; tombstones are kept 10 min. Revision 3 model-checks it with a clock (follow-up r4828402788 below). | §5.2, §5.4 |
| r4826898059 | A release can clear a later holder's entry | Fixed. Releases name the binding id, which is unique. | §5.1, §5.2 step 6 |
| r4826898074 | The replica version protocol is undefined | Fixed. Source names are per shard and each org has a single source. The applier needs no row versions. Revision 3 adds the source family (follow-up r4828417060 below). | §6.5 |
| r4826898080 | Snapshot memory at N = 4096 | Fixed: N ≤ 64, with a ≈ 25 MB worst case. | D-c15, §7.2 |

### freecorps-review

| Comment | Finding | Resolution | Where |
|---|---|---|---|
| 4826761640 | `held` does not clear `disputed` | Answered, a false positive. The `held` case sets `disputed: false` (model, `case "held"`). | model |
| 4826761648 | Per-shard floors exceed the isolate at large N | Fixed, as for r4826898080. | §7.2 |
| 4826761660 | The commit step also pushes an abort from the same pre-state | Answered. Commit and abort are intended alternatives: a transaction may abort for a reason outside the model (a hook throws, another key conflicts). Revision 2 makes abort a named step, with rollback, fence and cancel. | §5.4, model |
| 4826761667 | `shardOf` versus the virtual bucket | Fixed. The tag stores the bucket and the shard is `bucket mod N`; both are stated. | §2.2 |
| 4826761701 | A request-id counter reset makes every reserve stale | Answered. There is no counter any more: ids are random. | §5.1 |
| 4826761711 | `process.env` read without the `globalThis` cast | Fixed in the model. | model |
| 4826761721 | The state-vector domain omits `seen` | Fixed. The `dir` domain includes the tombstone set; the vector is reporting only. | model |
| 4826761733 | Grants sorted by request id only | Fixed: the sort ties on state. | model |
| 4826761743 | `free` requires a `req` match | Answered. The query carries the entry's own `req`, so a `free` for another request is about an older entry and must be ignored. Revision 2 matches the binding too. | §5.2 step 7, model |
| 4826761752 | The session-token hook contract is unverified | Fixed. Cited: the token is drawn at `internal-adapter.mjs:343`, and the create-before hook's data is merged over it (`with-hooks.mjs:19-21`). c1 tests it. | §2.2 |
| 4826761761 | `query` answers `held` on version alone | Fixed. `held` checks the binding, a unique request id. | §5.2 step 7 |
| 4826761775 | The `credentialHash` redirect contract | Fixed. The `{ home }` answer and the third call are described. | §3.1 rule 2 |
| 4826761791 | The reserve answer order for an active entry of the same home | Fixed: it is a conflict, and D asks the holder. | §5.2 step 2 |
| 4826761826 | Secret rotation with an unreachable shard | Fixed. `missingShards` is reported, the old generations are kept, and the command exits non-zero. | §7.3 |
| 4826761844 | The probe's owner hop and subrequest cost | Fixed. The probe is the routing decision (no redirect): N + 1 calls and subrequests. | §3.1 rule 5 |
| 4826761864 | What happens to the user row on a member delete | Fixed. It is removed on O with the member, and later updates are dropped. | §6.3, §6.5 |
| 4826761881 | The duplicate-reserve branch bypasses the mark without a comment | Fixed: commented in the model. | model |
| 4826761896 | The stale branch leaves `seen` unchanged without a comment | Fixed: commented. | model |
| 4826761907 | Budget or timeout reported as an error | Fixed: reported as INCONCLUSIVE. | model |
| 4826761920 | Dead `ph === undefined` check | Fixed: removed. | model |

### Re-check A of revision 2 (head f1d5116e)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RA1 (blocker) | Moved tagged users keep ids naming the old shard; nothing forwards them; the session hook tags with the old shard; "moves only once" | Fixed by RA1's option (b). Every placement hook reads a stored home bucket `hv`. The forwarding row lives on G = `shardOf(id)` for every user, tagged or legacy, and every move rewrites it, by epoch. Former homes forward through G. The Worker follows ≤ 3 `moved` hops and evicts its hint. Seeded as `fwd-only-legacy` (W4) and `fwd-not-rewritten` (W4). | D-c18, §2.2, §3.1, §4.1, §11.3.2 |
| RA2 (blocker) | 1/N feed sizing starves shard 0, which carries every legacy session: ≈ 22 % of its refreshes fall to the DO path | Fixed. Each shard's window, filter and spill are sized by its own feed rate to cover 600 s, and shard 0 is pinned at 16 pages until the rebalance ends. Worst case ≈ 47 MB at N = 64 and an 8× peak. The rebalance rate is bounded by the feed. | D-c15, §7.2, §11.3.9 |
| RA3 | Two live copies between flip and delete; revocations on T miss S; abandon after a partial flip loses writes | Fixed. S stops serving at the handoff, and T starts only at activation, after G's row names it (W1). S's handoff writes one `u:` row that invalidates its grants (W3). Abandon is allowed only before the handoff. Seeded as `activate-before-handoff`, `handoff-without-feed-row` and `abandon-after-handoff`. The price is a short window with no copy serving (`AUTH_BUSY`). | §11.3.3, §11.3.6, §14 |
| RA4 | The RN client adopts `set-auth-token` only at sign-in; forwarding expires with the old session | Fixed. The old token stays on T as an alias for the new session's lifetime, and S forwards until T reports it gone. c1 changes `EmberAuthClient.request()` to adopt `set-auth-token`. Shipped clients are not signed out; they pay a forward. Seeded as `token-fwd-expires`. | D-c20, §11.3.8, §15 rows 21, 23 |
| RA5 | `hseq` is per shard; refs and the mirror stay on S | Fixed. `uver` is per user and moves with the user. The snapshot carries refs, mirror rows with tombstones, meta and aliases. Seeded as `movein-without-refs` (W2) and `per-shard-version` (liveness). RA5's `(moveGen, hseq)` pair is replaced by the simpler per-user version. | D-c18, §6.3, §11.3.5 |
| RA6 | S's undelivered sync rows can arrive after T's, and re-create a deleted user | Fixed by versions, not by RA6's drain. The app-side sync check compares `uver` and keeps delete tombstones for 30 days. Seeded as `delete-without-tombstone` and `sync-without-version`. A drain would freeze a user for as long as an app shard is down. | §11.3.4, §15 row 26 |
| RA7 | A `refAdd` arriving after the user's delete leaves a ghost member | Fixed. `refAdd` is a synchronous RPC before O commits, answered with the row or `userDeleted`. `userDeleted` leaves a 10-minute tombstone on O, and the commit must follow the registration within 60 s. Seeded as `refadd-async`. The window is the `userDeleted` delivery. | §6.2, §6.3 |
| RA8 | The cited DDL path drops the four org tables | Fixed. c7's data-preserving rebuild (create, copy, drop, rename, re-create indexes and triggers, no journaling), with its test. | §6.2, §11.2, §17 c7, §18 c7 |
| RA9 | The directory's `owner` is unknown at pre-reservation and changes on a re-run | Fixed. Ids are pinned per (request, model, ordinal), and the confirm and `held` carry the committed owner, which D sets. U2 checks the owner. Seeded as `stale-owner`. | D-c4, §4.2, §5.1, §5.4 |
| RA10 | Legacy orgs stay on shard 0 for good | Answered with numbers. They stay in v1: ≈ 0.12–0.35 DO-s/s on average for a B2B app at the target, which fits a peak factor up to ≈ 2.5–7, and is today's load. The org move is Q11 and a follow-up. | §1, §11.3.7, §19, Q11 |
| RA11 | The rebalance's duration and cost leave out shard 0's budget, the feed and the forwards | Fixed. The rate is ≈ 100 users/s, bounded by the feed and half the off-peak spare time, so 10M users take ≈ 3–4 nights. Forwards and renewals are counted, and `--rate` defaults to the feed-safe rate. | §11.3.9, Q1, Q4 |
| RA12 | `auth:<k>` needs server, codegen and migration changes | Fixed. Shard 0 keeps `auth`, so nothing is renamed. The applier and the resync selection match a source family, and per-source state is unchanged. | §6.5, §15 row 16, §16, §17 c5b |
| RA13 | Own-id clauses and `membershipKey` are not routable; `findMemberByEmail`'s cost is missing | Fixed. A row's own id, and any tagged id of an org row, route by tag. Derived keys are local on O. `user where email` on O comes from the copy, else the directory, priced. | §4.1, §6.9 |
| RA14 | Catch blocks, the 3-run bound, `*.before` re-runs, abort versus re-run | Fixed. The need is recorded in ALS, and the signal is also an `APIError`. The bound is K + 1, a rollback for a re-run keeps its grants, and the `*.before` re-runs are documented. | §4.2, §15 row 25 |
| RA15 | The outbox is one FIFO that parks | Fixed. Protocol messages use per-pair queues that never park. Deliveries to app shards keep today's semantics, per target. | D-c19, §5.2, §14 |
| RA16 | The (i)/(ii) choice rests on an unsourced peak factor; costs of (i) and cheaper levers are missing | Fixed. The full-mix table across f = 2–8, labelled as an assumption. The costs of (i) are in Q2. The levers are listed: `/get-session` in the Worker (Q12) and the first grant in the sign-in call. The recommendation stands and is stronger. | §1, Q2, Q12 |
| RA17 | API keys cannot be scanned; an app's `customKeyGenerator` is not handled | Fixed. The app's generator is wrapped, and a suffixed key that misses is retried on shard 0 while legacy keys remain. The scan precondition is limited to ids and tokens. | §2.2, §11.2 |
| RA18 | The per-tenant org ceiling and the backfill's DO time are assumed | Fixed. ≈ 330–1,000 `get-full-organization`/s per O, as an estimate that c5b measures. The backfill is ≈ 0.5 ms per user and throttled. | §1, §6.6, §11.2 |
| RA19 (nit) | Client-visible errors and the RN change are not in §15 | Fixed: rows 23–24. | §15 |
| RA20 (nit) | A10 and A3 are marked "Fixed" too strongly | Fixed: A10 is now "Partly" (bounds unchecked), and A3 points to model R, with legacy orgs left to Q11. | Appendix A |

### Re-check B of revision 2 (head f1d5116e)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RB1 (blocker), case 1 | The journal and replica triggers fire on the move | Fixed. A `_ember_auth_moving` guard suppresses every trigger, and the handoff deletes with plain SQL, so no hooks and no cascade run. The app sees nothing. Seeded as `move-fires-triggers` (W5). RB1's single `moved` sync event is not needed (disagreement). | §11.3.4 |
| RB1, case 2 | Per-user ordering breaks across the move | Fixed by `uver` and the app-side check, not by a drain (disagreement). Seeded as `sync-without-version`. | §11.3.4 |
| RB1, case 3 | `hseq` is per shard | Fixed: `uver`. Seeded as `per-shard-version`. | §6.3 |
| RB1, case 4 | The move omits refs, the mirror, subscriptions and verification rows; late messages to S are not forwarded | Fixed. The snapshot carries refs, mirror rows, meta, aliases and subscriptions. Verification rows stay and are reached through the router. Messages about U are forwarded like requests, and wait at an INCOMING copy in their own queue. Seeded as `serve-at-movein` and `movein-without-refs`. | §11.3.5 |
| RB1, case 5 | A late `moveIn` after an abandon creates a second copy with a stale password | Fixed. `moveIn` and `abort` travel in one FIFO queue, so no `moveIn` arrives after its abort. `moveIn` applies only when T serves no copy and its epoch is newer, a rule the model found necessary. S never times out a `moveIn`. | §11.3.3, §11.3.6 |
| RB2 | "Nobody is signed out" is false for the RN client and pinned tokens | Fixed, as RA4. | §11.3.8 |
| RB3 | Users move more than once, and forwarding assumes one move | Fixed, as RA1: G's row is rewritten in place, with ≤ 2 hops while active and ≤ 3 in a handoff, and the cache is evicted. Seeded as `fwd-not-rewritten` and `activate-before-g-ack`. | §11.3.2 |
| RB4 | Abort fences the re-run's grants, and OAuth uses up the 3-run budget | Fixed. A rollback for a re-run keeps its grants, OAuth commits in one run through lookup-miss pre-reservation, and the bound is K + 1. Modeled: re-run jobs, `rerun-fences` seeded, a must-commit job. | §4.2, §5.2, §5.4 |
| RB5 | Better Auth swallows the signals | Fixed. The need is recorded in ALS and checked after the callback returns or throws, so a swallowed miss rolls back. Each catch site gets a test. | §4.2 |
| RB6 | The `owner` is wrong after a re-run | Fixed, as RA9. | §5.1 |
| RB7 | `userDeleted` races `refAdd` | Fixed, as RA7. | §6.2 |
| RB8 | Row-id clauses are not routable, and `incrementOne`/`updateMany` are missing | Fixed, as RA13. Every adapter operation is listed, and every organization endpoint is walked. | §4.1, §4.2, §6.9 |
| RB9 | The knee and Q2 leave out `/get-session` | Fixed. `/get-session` is in §1's table, Q2's rule is a full-mix budget, and a `/get-session` ramp is asked of #283(A). | §1, Q2 |
| RB10 | One source per replica table; the `auth` → `auth:0` resync is unpriced | Fixed, as RA12: no rename, no resync. | §6.5 |
| RB11 | The rebalance's numbers are low | Fixed. ≈ 80–90 rows per user, ≈ 3–4 nights at 10M users. | §11.3.9 |
| RB12 | `auth_home` dies with the session | Fixed: 400 days, kept at sign-out. | §3.1 |
| RB13 | The org ceiling borrows a `sensitive` check's cost | Fixed, as RA18. | §6.6 |
| RB14 | Mirror deletes have no tombstone | Fixed: a tombstone with its `oseq` for 10 minutes, and direct sends refused after 60 s. | §6.4 |
| RB15 | Enable's numbers and the profile-sync cap | Fixed. Step 2's rows are counted, there is no resync, and the cap is stated as shared with updates and other traffic. | §1, §11.2 |
| RB16 (nit) | §5.4's "not covered" list | Fixed. Owner and re-run are now modeled; one request per home and no D crash are listed. | §5.4 |
| RB17 (nit) | H = O `refAdd` and H's replica trigger | Fixed: the `refAdd` is local when H = O, and H's `user` replica trigger is off at N > 1. | §6.2, §6.5 |

### CodeRabbit follow-ups on revision 2

| Comment | Thread | Finding | Resolution | Where |
|---|---|---|---|---|
| r4828402788 | r4826898040 | The model never prunes tombstones, so the age check after expiry is unverified | Fixed. The model has a bounded clock: tombstones expire, reserves are aged, and the sender's skew is bounded. The correct clock jobs pass, and three seeded bugs fail: expiry without the age check, skew beyond the margin, and a re-send stamped with the current time. The last is a gap this check found: `sentAt` now belongs to the request id. | §5.2, §5.4 |
| r4828417060 | r4826898074 | `authReplicaSpec` declares `source: "auth"`, and the applier and resync require an exact match | Fixed. A source family in `tableOf` and `replicaTablesOf`, with shard 0 keeping `auth`, so there is no `auth` → `auth:0` transition. | §6.5, §17 c5b |
