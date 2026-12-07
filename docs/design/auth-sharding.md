# Sharded Auth DO (#217 slice c)

Status: design, not implemented. Revision 6, after the re-checks of revision 5 (A5-1–A5-13, RB5-1–RB5-18) and Mira's three findings on revision 5. Revision 5 answered the re-checks of revision 4 (A4-1–A4-16, RB4-1–RB4-19), CodeRabbit's and Mira's follow-ups on revision 4, and Mira's first-round threads still open. Revision 4 answered the re-checks of revision 3 (RC1–RC23, RB3-1–RB3-18), CodeRabbit's ten findings on revision 3 and Mira's review of Appendix A. Revision 3 answered the re-checks of revision 2 (RA1–RA20, RB1–RB17), and revision 2 answered reviews A and B, CodeRabbit and freecorps-review on PR #300. Appendix A has one row per finding of every round.

Revision 3 specified and model-checked the move protocol behind the rebalance (§11.3). Revision 4's main changes:
- **The directory side of the move** (RC1, RB3-1): a moving user's bindings move with it, `moveIn` is exempt from the commit triggers, and a `query` never answers `free` for a key the user holds. Model R checks it with a rival user and the invariant "no key bound to two users" (§11.3.6).
- **A frozen user cannot sign in** (RB3-2), **API keys are forwarded by id** (RC3), and **`refAdd` never runs inside a transaction** (RC2).
- **Feed windows have fixed per-shard sizes** (RC4, §7.2), and `enable` is live and incremental (RB3-4).
- **The owner section is restated** at one sessions-per-user assumption (RC5–RC7). **c8 becomes an owner question** (Q13), and the sequencing against #283 is offered as Q14.

Revision 5's main changes:
- **c7's rebuild boots in every intermediate state** (A4-1, RB4-2). Each table's rebuild state is recorded, boot's `planMigration` expects each table's own DDL, and the N > 1 indexes of the four rebuilt tables have names of their own. Neither the final transaction nor the next `migrate()` builds an index (§6.2).
- **D's rehome epoch belongs to the binding** (A4-2). It is reset whenever the entry changes hands, and `markerCheck` names the binding it asks about (§11.3.2). Model R gains two more users: V, who takes U's key and moves, and W, who then signs up with it.
- **Refresh coverage in the Worker grows with N** (A4-3). Each shard k > 0 gets P = min(16, 256 / N) pages, held in a compact isolate index: ≈ 33 MB at N = 64. Coverage grows N-fold up to N = 16 and stays at ≈ 9.5× the #217 target at an 8× peak beyond that, which Q2 states (§1, §7.2).
- **No user's message waits at a queue head** (A4-4, RB4-3, RB4-4). A protocol message that must wait for a user is held per user on the receiver (`_ember_auth_waiting`). Session events and profile sync are recorded in a per-user inbox on the app shard before app code runs, never park, and are put in order per user (§5.2, §10.1). Model R checks it with two users on shared queues (W8).
- **Remote runs fit the bench envelope** (RB4-1): every run writes ≤ ≈ 1M rows, with the arithmetic shown. The larger runs are a #283 proposal (Appendix B), and durations are indexed by sessions (§11.3.9).

Revision 6's main changes:
- **A lost session event never stalls a user** (A5-1, RB5-2). A gap that outlives 10 minutes is closed by a resync of the user's live sessions from its home, and a point-in-time restore of an app shard triggers an audit that resyncs every user it may have lost an event for. No operator step; each resync is recorded. The ordering contract gains the resync case (§10.1, §15 row 21). Model R adds a lost event and a restore, with three jobs and three seeds. The app shard's deliveries move into a slice of their own, c5c, which ships the restore test.
- **Only B1 can choose (ii)** (A5-2, RB5-1). The envelope's 10k and 50k users may confirm (i), never choose (ii); Q14 recommends authorizing B1 (1M users, ≈ $11) in the same week (§21 Q2, Q14).
- **React Native adopts a re-issued token only for the session still signed in** (A5-3, RB5-3), keeping the answer's JWT and firing no identity listener (§11.3.8, §15 row 23).
- **Smaller fixes**: profile sync applies the newest `uver` and never waits for a gap (A5-5); `userGone` bounds the `sev` rows (A5-6); c7's final transaction renames the old table and drains it, with a downgrade floor (RB5-7, RB5-8); the control queue is defence in depth (A5-8, RB5-12); `enable` has one price, ≈ $21 per million users (RB5-6); and §7.2's memory table shows one page cost per row (Mira).
- **Known open points** are listed at the end of §21, one line each with its effect on the owner's decision; no re-check round follows this revision.

Part of epic #250 ("Hyperscale 0: no singleton on the hot path"). Whether its implementation stays in #250 is Q2 in §21.

This note decides whether, when and how the `Auth` Durable Object becomes N Auth shards. It builds on slice (b) as merged ([`auth-refresh.md`](auth-refresh.md), commit 73e81c95), and every slice of (b) lands before any slice of (c). Code is cited at ad84e792 as `path:line`, Better Auth 1.7.28 as `BA:<path>` under `packages/auth/node_modules/better-auth/dist/`, and its scoped packages as `@better-auth/<name>`.

**Goal.** Make the Auth tier's throughput scale with N for the load that (b) leaves on the DO: sign-ups, sign-ins, `/get-session`, `sensitive` checks, reconfirmations, and the fallbacks after a real gap. That includes existing deployments, by moving their users with a model-checked protocol (§11.3) if the owner approves it (Q13). Their organizations stay on shard 0 in v1 (§11.3.7, Q11). Better Auth's guarantees are kept:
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
| D-c4 | **A uniqueness directory co-located in the Auth shards.** `_ember_auth_dir` on `D(key) = place(kind + ":" + key) mod N` maps each globally unique key to its holder. The reservation protocol (§5) has these rules:<br>• **No cross-shard call ever runs inside a transaction.** A reservation is made before Better Auth's transaction opens, and the transaction only checks a grant that already exists.<br>• **Request ids are random 128-bit values, never reused**, and a binding is identified by the request id that acquired it.<br>• **The entry's `owner` is set by the confirm**, which names the committed row. Ids are also pinned per (request, transaction index, model, ordinal), so a re-run commits the id the reserve named (RA9, RB6, RB3-11).<br>• **A key is reserved by the shard that commits its row**, including a remote write: an existing user's new account is reserved by its home (RB3-3).<br>• **A user's move carries its bindings**, leaves moved markers, and never lets a `query` answer `free` for a key the user holds (§11.3.3, RC1, RB3-1). The entry's rehome epoch belongs to its binding, and is reset when the key changes hands (A4-2).<br>• A rollback for a re-run keeps its grants. A request that ends without using a grant, by an abort or otherwise, fences and cancels it (RB4).<br>• D keeps a tombstone set of answered request ids for 10 minutes. It refuses a reserve whose `sentAt` is more than 60 s old. `sentAt` is fixed when the id is drawn, and every re-send carries it.<br>Model-checked with a bounded clock and skew. 17 seeded bugs, including every review's counterexample, are caught, and one optimisation that must pass does pass. The directory across a move is checked by model R (§11.3.6). No new DO class (PLAN D4). | Better Auth relies on SQL `UNIQUE`, which a single DO gives for free (PLAN §9). Revision 1 reserved inside the transaction, so a rollback reused request ids and broke uniqueness (A1, B1). It also held the shard across a round trip (A6). |
| D-c5 | **Each request executes on one shard.** The Worker routes it with a static per-endpoint table (§3), in the pattern of `PASSWORD_RULES` (`packages/auth/src/password-rules.ts:32`). A keyed request whose key's shard is not the home gets one redirect. A moved user's id or old token gets at most 2 redirects, and 3 during a move's handoff (§11.3.2). A key lookup for a moved user adds D's answer, 3 in all (RB3-17); the Worker follows up to 3. Token-only links are found with a fan-out probe across N shards. | Better Auth stays unmodified and runs in one DO per request. Routing a tagged request costs zero extra DO calls; keyed requests cost at most one redirect. Only rare emailed-link clicks cost N parallel calls. |
| D-c6 | **Cross-shard adapter operations are narrow, and none runs inside a transaction.**<br>• Outside a transaction: remote point reads, routed by a placement field (§4.1) or by the directory.<br>• Inside a transaction: reads are served from a per-request prefetch cache. A miss is recorded in the request's ALS state, not signalled by an exception that Better Auth could catch. The wrapper rolls back, runs the read, the reservation or the `refAdd` outside, and re-runs, at most K + 1 runs for K distinct needs (RB4, RB5, RC2). The app's send callbacks run once, after the committing run (RC17).<br>• Writes to another shard are deferred until after the local commit.<br>• Four listed scatter reads are allowed.<br>Anything else fails with `AuthNotRoutable`. | Workerd serializes a DO's async transaction (auth-refresh D-b7). An RPC inside a transaction would freeze the shard for the round trip, and two shards could deadlock (A6, B1). There is no distributed transaction. |
| D-c7 | **Each Auth shard is a complete slice-(b) instance:** its own `Kr`, JWT keys, invalidation feed, epoch, admission state and `claimsVersion` rollout. The Worker keeps one snapshot and one key cache per shard, chosen by the token's tag. JWKS is the union of all shards' keys, merged one live key per shard first (§7.1). Two changes to (b), both made by (c)'s slices: a feed's window, filter and spill cap become parameters fixed per epoch, read by a compact isolate index (c4), and the feed triggers carry the move's guard (c7) (§7.2). Neither changes (b)'s wire format, so b2 needs no version field (RB4-5). | (b)'s proofs hold per shard with those sizes as parameters, which its model already takes. A size change is an epoch change (RC4). Only key and secret rotations fan out (§7.3). |
| D-c8 | **Organizations are sharded by org**, with these parts:<br>• O keeps a **member-user copy** (`_ember_auth_member_users`) of every member's user row, versioned by the user's `uver`. It serves Better Auth's member→user joins and `user where id IN (…)` reads locally.<br>• Cross-shard foreign keys are dropped at N > 1, by a data-preserving rebuild (RA8). Each cross-shard `ON DELETE CASCADE` becomes a fan-out from H. O registers with H by a synchronous `refAdd` before it commits a member, never inside a transaction: the route pre-registers the user it names, and any other first reference is a recorded need (RA7, RB7, RC2). So a user delete cannot miss it.<br>• H keeps a **membership mirror** of full org and team rows, which serves "my orgs" and "my teams" exactly as Better Auth returns them (RB3-6).<br>• Each org's replicas come from one source, O. Shard 0 keeps the name `auth`, and shard k > 0 is `auth:<k>`. The replica applier matches a source family (RA12, RB10, CodeRabbit r4828417060). | `get-full-organization` runs on every app load (`BA:plugins/organization/client.mjs:52`). It must be one data shard and no scatter at any N (A2, A5, B2, B5). |
| D-c9 | **The rate limiter keeps one counter per key, cluster-wide.** Ember supplies Better Auth's `rateLimit.customStorage`, whose 1.7.28 interface is one atomic `consume(key, rule)` (`BA:api/rate-limiter/index.mjs:196-293`). Each key's call goes to `place("rl:" + key) mod N`. | Per-shard counters would multiply a client's budget by N. One atomic call keeps the counter exact under concurrency (A-N3, B11). |
| D-c10 | **Refused at N > 1 in v1:**<br>• SCIM;<br>• `oauthProvider`/`oidcProvider`, and `mcp`;<br>• `deviceAuthorization`;<br>• `oauthProxy` and `oauthPopup`, until audited;<br>• any unaudited plugin id;<br>• a custom `advanced.database.generateId`;<br>• a custom `generateRandomEmail` for anonymous users.<br>`defineAuth` throws, naming the plugin and the follow-up. | Each one needs a multi-user transaction, an untaggable hard-coded code, rows shared by two parties, or ids Ember cannot place. Refusing at config time beats a runtime `AuthNotRoutable`. |
| D-c11 | **N is sticky; moving to N > 1 is a migration with three phases** (§11), run by `ember auth shards enable` and `ember auth shards rebalance`:<br>1. Enable: a live, throttled preparation at N = 1 (§11.2), then new users go to their natural homes.<br>2. Backfill the directory from shard 0, throttled, resumable and outside the boot (RB3-4).<br>3. **Rebalance** (c8, Q13): move legacy and misplaced users off their shards in the background, at a rate bounded by the source's DO time and feed (≈ 3.5 nights at 10M sessions on shard 0 with one session per user, ≈ 9 at 20M; §11.3.9 indexes them by sessions). Each move is freeze, copy, handoff, activate. One copy serves at a time, no trigger fires, and the org-tier state and the directory bindings move with the user. It is model-checked (§11.3).<br>User, account, API key and org-tier ids are kept. Session ids and tokens change: sessions are re-keyed, their old tokens and ids stay valid as aliases for the session's lifetime, and #235's session triggers get `sessionRekeyed`. Legacy orgs stay on shard 0 (Q11). N → N' is refused in v1. | Without the rebalance, an existing app's users stay on one DO, and (c) gives the apps most likely to need it no relief (A3). Whether to build it is Q13. Aliases sign nobody out, including shipped clients that never adopt a new token (§11.3.8). |
| D-c12 | **The singleton guard (D16).** At N > 1, Auth shards are not singletons. A session check or JWKS fetch goes to the shard the token names. The allowlist entries `sessionCheck` and `jwksFetch`, today marked "removed by #217", are re-labelled by c6 to "by design at N = 1 (D-b3: `sensitive` stays exact); sharded at N > 1 (#217 c)". | Neither (b) nor (c) removes those calls: `sensitive` checks stay exact by design, and a cold isolate still needs keys. (c) removes their single target (A4). |
| D-c13 | **Scope versus #250** is the owner's call (§21 Q2), with two options. The recommendation is to keep (c) in #250, after `/get-session` moves to the Worker (Q12) and the N = 1 per-operation costs are measured with (b) on. Amend the criterion instead only if #283's run at 1M users (B1) shows the full mix at the #217 target fitting in half of one DO at the assumed peak; the envelope's small tables may confirm (i) but never choose (ii) (A5-2, RB5-1). | #250's exit criterion requires Auth throughput to scale with the number of Auth shards. With app launches counted, one DO is over its budget at the #217 target at any peak (§1, RB9). |
| D-c14 | **Errors.** A uniqueness conflict surfaces as Better Auth's own error (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, …). `AUTH_BUSY` (HTTP 503, `Retry-After: 1`) covers four cases: a reservation or remote call that cannot finish, a retry budget exhausted on `stale` answers, a write, sign-in, slide or API-key verification (which writes) for a user whose move is frozen (RB3-2, A4-8), and any request for a user in a move's handoff window. | The conflict errors are the ones apps already handle. A stale answer does not mean the key is taken (B15). |
| D-c15 | **N ≤ 64, and each shard's feed window has a fixed size chosen from N.** Shard 0 keeps (b)'s 16 pages for good. Shard k > 0 gets P = min(16, 256 / N) pages (16 up to N = 16, 8 at N = 32, 4 at N = 64), with its filter and spill cap scaled by P. A shard's sizes never change within an epoch. At N > 1 the isolate keeps pages in a compact index (§7.2). | Every isolate holds one (b) snapshot per shard it sees: 16 + (N − 1) × P pages, at most 268, ≈ 33 MB at N = 64, whatever the load, under the 128 MB limit. The windows' total coverage grows N-fold up to N = 16 and stays at ≈ 9.5× the #217 target at an 8× peak beyond that (A4-3). Revision 4's P = clamp(pow2ceil(27 / N), 1, 16) capped it at ≈ 1.2× for every N from 2 to 32 (A4-3). Revision 2's 1/N sizing starved shard 0 (RA2). Revision 3's sizing by load changed a filter's size while caches held it (RC4). |
| D-c16 | **Profile sync off `global:main` at N > 1.** `ember deploy` warns when an app with N > 1 keeps the default profile-sync target `global:main` (`packages/runtime/src/auth-outbox.ts:33,193`), and §1 states that sign-up throughput is capped by it. | Otherwise a sign-up burst that Auth can now absorb lands as one mutation per user in a single DO (B8). The option already exists: `shard` can be a function of the user. |
| D-c17 | **One location for every shard.** Every Auth shard is created with the same location hint: `ember.locationHint` if set, else none. | Cross-shard calls (redirects, reservations, the limiter, the member-user copy) should stay in one region (B12). |
| D-c18 | **Per-user meta that moves with the user**, `_ember_auth_user_meta(userId, hv, uver, epoch, deletedAt)`:<br>• `hv`, the home bucket, which every placement hook reads;<br>• `uver`, a per-user version that orders profile sync and the org copies across homes;<br>• `epoch`, which orders moves, incremented by the freeze (RC21);<br>• a 30-day delete tombstone.<br>The forwarding row of a moved user lives on G = `shardOf(id)` and is rewritten in place by every move (§11.3.2). The forwarding of a deleted user is dropped after 30 days (RC22). A moved marker is not: 30 days is when its former home first sends `markerCheck` to D, and the marker stays until D answers `ok` (§11.3.2, CodeRabbit r4830965246, r4832083814). | A moved user's id cannot change, but its home can, more than once (RA1, RB3). A per-shard sequence restarts on the new home (RA5, RB1). Placing the forwarding on G costs a never-moved user nothing. |
| D-c19 | **Protocol messages travel in per-pair queues**: durable, FIFO, deduplicated by sequence at the receiver, never parked. **No user's message waits at a queue head**: one that must wait for its user is acknowledged and held per user on the receiver (`_ember_auth_waiting`, RB4-4). That rule is what prevents the move's head-of-line deadlock. The move's control messages also have a queue of their own per pair, as defence in depth (A5-8, RB5-12). Session events and profile sync to app shards never park either: the app shard's runtime records them per user before app code runs, and a session-event gap closes by itself through a resync from the user's home (§5.2, §10.1, A4-4, RB4-3, A5-1, RB5-2). | Today's Auth outbox is one global FIFO that parks a row after 10 attempts (`auth-outbox.ts:35-38,177-180,358`). One down shard would stall every target, and a parked `release`, `userDeleted` or `refDel` would be lost (RA15). Revision 3's model found a deadlock when a waiting user message held a shared FIFO in front of the `activate`. The waiting table removes it: model R's probe with one FIFO per pair and the waiting tables passes (§11.3.6). Revision 4 let a waiting message hold its pair's FIFO, which stalls every other user on that pair, and let a parked session event wedge its user (RB4-3, RB4-4, A4-4, A4-5). Revision 5 left a lost session event to an operator (A5-1, RB5-2). |
| D-c20 | **Ember's React Native client adopts `set-auth-token`**, from c1 on, **only from an answer for the session still signed in**, as a re-issue that keeps the answer's JWT and fires no identity listener (A5-3, RB5-3). | A shipped client that never adopts a re-issued token still works through the alias, but pays a forward on each auth request (§11.3.8, RA4, RB2). |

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
| `/get-session` in the Worker (auth-refresh's follow-up; the DO keeps only its fallback, already counted as reconfirmations, and the limiter's `consume` for each launch, 0.34 ms) | 0.30 + 0.180 f | f ≈ 3.8 |
| The first grant minted in the sign-in call (sign-in ≈ 5.4 ms instead of 7.9) | − 0.029 f | f ≈ 1.5 |
| Both | 0.30 + 0.151 f | f ≈ 4.5 |

**The limiter stays** (RC11). Better Auth's rate limiter covers `/get-session` today, so the Worker's `/get-session` still calls the DO's `consume` for each launch: no change in behaviour, and the lever is 0.180 f, not revision 3's 0.141 f. Dropping the limiter for `/get-session` (0.141 f, f ≈ 4.8) would be a behaviour change for the owner to decide, and this note does not assume it.

`/get-session` in the Worker is the cheapest lever by far: it is needed at any N, and it cuts every shard's load (Q12). It does not replace (c): with it, f = 4 is at the edge of one DO and f = 8 needs N = 2, and the same app with 20M sessions doubles every term.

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

**With N shards, each limit grows ≈ N times** (refresh coverage in the Worker only up to N = 16, below) for any population whose users spread over the shards:
- new users, by D-c3;
- existing users, after the rebalance (§11.3);
- B2B tenants, since SSO users are homed by email (§6.6).

Four limits do not grow with N, or stop growing:
- **One user, or one org's org-tier rows.** An org's endpoints run on O (§6). `get-full-organization` reads the org, up to `membersLimit` (100) members joined to their user copies, the invitations and the teams. It costs an estimated 1–3 ms, not a `sensitive` check's 0.34 ms. So one O serves an estimated **≈ 330–1,000 such calls/s** (RA18, RB13), which c5 measures. A single tenant's sign-ins spread with its users. Its org endpoints load one shard.
- **Legacy orgs.** Orgs created before `enable` stay on shard 0 in v1 (§11.3.7, Q11).
- **Profile sync.** Every user create or update is delivered as one `internal.users.sync` mutation to `opts.shard ?? "global:main"` (`packages/runtime/src/auth-outbox.ts:33,193`). A single app shard sustains ≈ 0.8–1.5k mutations/s (PLAN §20, `docs/spikes/remote/bench.md`). With the default target, **sign-ups plus profile updates above ≈ 1,000/s are capped by `global:main`, not by Auth**, whatever N is. That figure is an upper bound, shared with everything else `global:main` serves (RB15). `shard` already accepts a function of the user (for example `user => "user:" + user.id`), which removes the cap. At N > 1, `ember deploy` warns when the default is kept (D-c16, B8).
- **Refresh coverage in the Worker past N = 16** (A4-3). Every isolate holds every shard's window, so their total size is bounded by isolate memory, not by N. With §7.2's sizes it grows N-fold up to N = 16, then stays at ≈ 9.5× the #217 target at an 8× peak with 600 s of cover (≈ 38× at a 2× peak). N = 16 is where ≈ 33 MB of isolate memory runs out, a budget choice (64 MB would move it to N = 32), not a hard limit (A5-4). Refreshes stay in the Worker up to ≈ 21× the target, where the window still covers the ≈ 270 s cadence; past that the spill filter serves ≈ 78 % of them, and the rest go to the DO path, which does grow with N but costs ≈ 7× a Worker refresh. Without Q12 the DOs saturate first at every N ≤ 32, so the window binds only at N = 64. With Q12 the DOs go further, and the window binds from N ≈ 16 at an 8× peak and N ≈ 32 at a 2× peak.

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
- A request for a moved user by id or token takes at most 2 `moved` answers while the user is active, and 3 during a move's handoff, which then answers `AUTH_BUSY` (§11.3.2). A key lookup starts at D(key), which adds one answer before the key's `rehome` lands: D → S → G → T, 3 answers (RB3-17).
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
| `/callback/:id`, `/oauth2/callback/:id` | flow cookie, else probe | 1 for a user homed on the executing shard. A user homed at H ≠ X adds 1–2 reads and 1–2 writes on H (directory read, account read, account-token update, session create): 3–5 (B17). **Linking a new provider for an existing user** (Google on a new device for an email-and-password user) adds the account create on H, which reserves the account key as its home (§4.2, RB3-3): one remote write plus H's reserve, 4–6. N + 1 more without the cookie. |
| `/sso/callback/:providerId`, `/sso/saml2/sp/acs/:providerId` | flow cookie; else (IdP-initiated SAML) providerId through the directory | 2–3: the executing shard, the provider read on O, and the deferred member provisioning on O |
| `/sign-in/social` with `idToken` (`BA:api/routes/sign-in.mjs:155-215`) | home hint, else a random shard. The flow runs there with remote reads (§4.2) and creates new users there (D-c3). An existing user's new account is created on H (RB3-3). | 1–6, as for the callback |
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
- **A remote write that sets a directory key reserves on the shard that commits it** (RB3-3). §5 runs where the row is committed, so the target H reserves the key as the row's home before it opens its own transaction (co-located when H is D(key), a remote `reserve` otherwise), and H's commit trigger checks H's own grant. The executing shard X does not pre-reserve keys of rows it writes remotely: a grant recorded on X would not be H's. The case that matters is an existing user linking a provider, or signing in by SSO for the first time, on a shard other than home: Google on a new device for an email-and-password user (the callback runs on a random shard), and IdP-initiated SAML for an existing user. `linkAccount` for an existing user runs outside any transaction (`BA:oauth2/link-account.mjs:150-196`; only line 316 opens one, for a new user), so the account create is a plain remote write to H. The reservation protocol is unchanged (the home is the committing shard, as in every create), so the reservation model needs no new job. §3.2 counts the account create on H, and c3a tests both flows.
- **Reservations**: `reserve`, before the transaction that will use the grant (§5.2).
- **Reference registrations**: `refAdd`, before the transaction that stores O's first row referencing a user (§6.2, RC2).

**Inside a transaction: record the need, roll back, re-run** (RB4, RB5, RA14). Ember's adapter wraps Better Auth's transaction callback (`adapter.ts:100-103`). Inside it:
- **A remote read** is served from the request's cache.
- **A create or update that sets a directory key** K on a local row needs a grant for K recorded for this request (§5.2). The commit trigger is the backstop for any path that skips the check.
- **A write to a row on another shard** is queued and sent after the local commit, before the answer (below).
- **A create on O that references a user O has not registered** (a member or team member whose `refAdd` the route did not pre-register) records a `refAdd` need. The re-run registers it outside the transaction and keeps the registration for the request, under §6.2's 60 s rule (RC2).

**The need is recorded, not thrown.** On a cache miss or a missing grant, the adapter records the need (the read, or K) in the request's ALS state before it raises anything. Revision 2 relied on a `NeedsRemote`/`NeedsReservation` exception reaching the wrapper, and Better Auth catches exceptions inside the callback:
- Sign-up's `createUser` catch (`BA:api/routes/sign-up.mjs:222-238`) turns any non-`APIError` into 422 `FAILED_TO_CREATE_USER`.
- The delete hooks' snapshot read (`BA:db/with-hooks.mjs:207-216`) is `try { findMany } catch {}`. A swallowed miss there skipped the `delete.before` hooks and let the delete commit (RB5).

The adapter then throws a signal. It is an `APIError` subclass so that Better Auth's catches rethrow it (`isAPIError(e) → throw e`), with status 503. It is not 403, because sign-up turns a 403 into its generic duplicate response (`sign-up.mjs:232`). But the wrapper never depends on the signal arriving.

**After the callback returns or throws**, the wrapper checks the ALS flag before it lets the transaction commit. If a need is recorded:
1. It throws inside the transaction, so the transaction rolls back whatever the callback did with the error. A swallowed miss therefore cannot commit, and the delete that skipped its hooks is rolled back.
2. Outside any transaction, it satisfies every recorded need: the reads (cached), the reservations (grants recorded) and the `refAdd` registrations.
3. It runs Better Auth's callback again.

**A rollback for a re-run is not an abort** (RB4). It keeps the request's grants, unfenced and unused, for the next run. Only the end of the request fences and cancels the grants no commit used (§5.2 step 4). Revision 2's text fenced them at every rollback, so a new OAuth user's second re-run met its own fenced email grant and answered `AUTH_BUSY` every time. Seeded in the model as `rerun-fences`.

**Ids are pinned per (request, transaction index, model, ordinal)** (RA9, RB6, RB3-11). Ember's `generateId` under the ALS scope returns the same id for the n-th create of a model in a given transaction of a request, on every run of that transaction. A request with two transactions, or with a create that commits before a transaction that later re-runs, keeps its ordinals per transaction, so a re-run never re-issues an id another transaction committed. So the reserve names the id the commit will use, and the confirm names it too (§5.2).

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
| Organization create, delete-member, delete-org | `BA:plugins/organization/adapter.mjs:312,378` | the slug (pre-reserved); the others none | 1, all local on O |
| accept-invitation, add-member, add-team-member, SSO member provisioning (RC2, RB3-8) | `BA:plugins/organization/routes/crud-invites.mjs:295`, `adapter.mjs:641,665` | none; the route pre-registers the user's `refAdd` before the endpoint runs (§6.2) | 1; 2 if a create references a user the route did not name |
| A flow whose app hook reads a remote row | any | K distinct reads | ≤ K + 1 |

**What re-runs.** Better Auth gives each run a fresh `pendingHooks` list (`@better-auth/core` `context/transaction.mjs:81-87`), so after-commit work runs once, after the run that commits. That includes the queued `create.after` hooks (`with-hooks.mjs:32-39`). `*.before` hooks, Better Auth's and the app's, run again on every run. The documentation of `databaseHooks` at N > 1 says so: an external effect belongs in an `*.after` hook. c3b adds a test per catch site above (sign-up's `createUser`, the delete hooks' snapshot), each with a need recorded and the exception swallowed.

**Better Auth's own side effects inside the callback** (RC17). Some endpoints call the app's send callbacks from inside a transaction: `sendVerificationEmail`, `sendResetPassword`, the email-OTP and phone-number senders, `sendMagicLink`, `sendInvitationEmail`. A re-run would call them twice, and a run rolled back for a re-run would have sent a link to a row that never committed. Ember wraps each send callback the app configures: inside a re-runnable transaction, the call is queued in the run's ALS state and runs after the run that commits, like a `pendingHooks` entry, and a run rolled back for a re-run drops its queue. Outside a transaction it runs at once, as today. §15 row 25 lists it, and c3b audits every send call site of the audited plugins.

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
- `owner`: the id of the row that holds the key. The reserve names the id the request will commit, which is pinned per (request, transaction index, model, ordinal) (§4.2, D-c4; Mira r4832036356). **The confirm and a `held` answer name the committed row, and D sets `owner` from them** (RA9, RB6). So an entry's owner is the holder's row id even if a create path drew another id. The model checks it as part of U2 (`stale-owner`). It is used in three places (B19):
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
- **`_ember_auth_bindings(kind, key, owner, bid, PRIMARY KEY (kind, key))`**: the key bindings of the rows on this home. `bid` is the binding id. It is written in the same transaction as the row change that sets or clears the key, and by a user's move, which carries the binding to the new home and leaves a moved marker on the old one (§11.3.3, RC1, RB3-1). Nothing else touches it. A profile update that leaves the key alone does not change the binding (A9).

**The binding id.** Each acquisition of a key draws a fresh 128-bit random request id r (`crypto.getRandomValues`), in memory, outside any transaction. If the row commits, r becomes its binding id. This holds for the co-located path too, which draws an r it never sends.
- Ids are never reused, after an abort or a crash, because nothing that can roll back produces them. Revision 1 drew `(home, seq)` from a counter inside the transaction (A1, B1); freecorps-review's "counter reset" concern no longer applies.
- A release, a `held` answer and a `free` answer all name the binding id, so a message about one binding can never act on another (B3's VREUSE, CodeRabbit r4826898059).

**Commit triggers.** Each owner model gets a trigger on INSERT and on UPDATE of a key column. The commit refuses (`RAISE(ABORT)`) unless `_ember_auth_bindings` has `(kind, new key, owner = NEW.id, bid)` with one of these:
- a grant `(req = bid, kind, key)` in state `g`, which the trigger sets to `u`; or
- when this home is D(key), a local entry `(kind, key, home = self, owner = NEW.id, req = bid)` written in the same transaction.

The grant is therefore bound to its own request, not to any grant for the key (CodeRabbit r4826898018). A fenced or used grant cannot be reused, and a path that skips the adapter's check cannot commit a key it does not hold (the `commit-without-grant` seeded bug).

**Exemptions.**
- The generated email of an anonymous user is `anon-<tagged id>@<domain>`. It is unique by construction, so it has no entry and the trigger exempts that exact form (A17). At N > 1, `defineAuth` refuses a custom `generateRandomEmail` (D-c10).
- **A move's inserts** (RC1, RB3-1). Every commit trigger carries the move's guard, `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving WHERE user_id = …)` (§11.3.4). A move creates no binding: it copies rows with their keys and their binding ids, which D's entries already name. Without the exemption the trigger would refuse the snapshot, and no move would complete (seeded in model R as `guard-skips-commit-triggers`).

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
6. **Release.** A delete, or a change of the key (a new email), removes the binding and writes `release(kind, key, h, bid)` to h's queue for D, both in the row change's transaction. D clears the entry only if its `req` is `bid`, whatever its `home`. A user's move (§11.3) changes an entry's `home` and keeps its binding id, so a release from the new home still matches (the `release-without-binding` seeded bug). A move's `rehome(e, b)` is guarded the same way: it changes the `home` only while the entry's `req` is still b, so a rehome that arrives after a release, and after the key went to another user, changes nothing (CodeRabbit r4830239313, `rehome-without-req-guard` in model R).
7. **Check (D's query).** For a pending entry older than 30 s, or a disputed one, D asks its holder `query(kind, key, r)`. The holder answers in one atomic step:
   - `held`, naming the owner, when `_ember_auth_bindings` has `(kind, key, owner, bid = r)` and the owner row still holds K;
   - `moved(T)` when the binding is a moved marker (§11.3.3): D asks T. A move never answers `free` for a binding it carried (seeded in model R as `free-after-handoff`);
   - nothing yet, when the holder is an INCOMING copy of a move. The holder acknowledges the query and keeps it in its per-user waiting table (below) until the copy activates, or until the move aborts, when the query is answered from the state the shard returns to (`query-incoming-free`, A4-15, RB4-4). A FROZEN copy answers `held`, naming the binding b (RB4-12);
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
- The move's control messages have their own queue per pair (§11.3.3). It is defence in depth, not what keeps the move live: that is the waiting-table rule below. Model R passes with one FIFO per pair and the waiting tables (probe `one-fifo-per-pair`, §11.3.6), so c2 may merge the two queues if that simplifies it, and the model keeps checking both (A5-8, RB5-12).
- **No user's message waits at a queue head** (RB4-4, A4-5). A message about one user that its receiver cannot handle yet is acknowledged and stored in `_ember_auth_waiting(userId, seq, source, msg)` on the receiver, in arrival order, so the pair's FIFO moves on for every other user. Such messages are a `query`, `refDel`, `userRow` or forwarded #235 command at an INCOMING copy, and a `refDel` or command at a FROZEN one. The rows are replayed in order in the transaction that ends the wait: activation applies them, an abort (§11.3.3) handles them from the state the shard returns to, and a handoff forwards them to the new home. Model R checks the rule with another user's message behind the waiting one on every pair the two share (W8, seeded as `wait-at-queue-head`).

**Deliveries to app shards, by kind** (A4-4, RB4-3, Q9). Today's outbox parks a delivery after 10 attempts (`auth-outbox.ts:35,357-360`). At N > 1 they are per target, and:
- **Never parked: session events (#235's `session` triggers, `sessionRekeyed` included) and profile sync (`internal.users.sync`).** The app shard's runtime records each delivery in a per-user inbox, `_ember_auth_inbox(source, userId, seq, msg)`, in a transaction of its own that runs no app code, and acknowledges it. A delivery therefore never fails on app code, and the pair's queue never waits for it. The two kinds then apply differently (A5-5, RB5-4):
  - **Session events wait for gaps.** They carry `sev`, dense per (user, target), and apply in `sev` order (§10.1). A gap that does not fill within 10 minutes, or one left by a restore of the app shard, is closed automatically by a resync from the user's home, with no operator step (§10.1, A5-1, RB5-2).
  - **Profile sync never waits for a gap.** It carries `uver`, which has gaps at a receiver by design (a `shard` function that sends some of a user's rows elsewhere, a crash recovery that sends the current row). The runtime applies the newest `uver` present for the user and drops older entries, under §11.3.4's check: last writer by `uver`, never strict order.
  - **A failing subscriber.** One that throws is retried for that user with backoff, which delays only that user's later entries of the same kind. After 10 failures the entry is reported on the status page, `stuckSessionEvents` or `stuckProfileSync` by kind, and retried until it succeeds or an operator skips it with `ember auth events skip <userId> --kind session|profile`, which records the skip. A newer profile row supersedes a failing older one by itself, so `stuckProfileSync` lists only a user whose newest row fails. The skip is the last resort for a subscriber that keeps throwing; a gap is never skipped by hand. Nothing is lost silently.
- **Parked as today, per target: replica deliveries and the other #235 model triggers**, which carry no per-user order. A parked row blocks nothing behind it.

The inbox's rows and its per-user sequence rows have the retention §10.1 states. The inbox costs a transaction of its own per delivery on the app shard (§13, A5-11).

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
| `release-without-binding`: D clears the entry on any release from its home | remote, 2 / 0, 2 with duplicates (revision 4; it ran at 2 / 1, 2 before, where the correct model is over the budget) | U2 (13 steps) | 50 ms |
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
- a user's move, which changes an entry's `home` and never its binding. Model R checks it, with a rival's sign-up and the invariant "no key bound to two users" (§11.3.6, RC1, RB3-1).

Revision 2 listed the owner and the re-run here. Both are now modeled.

**Revision 4** (CodeRabbit r4830239443). Each seeded run now first runs the correct model at the seed's own bounds, which must pass, and a seed counts as caught only if it violates the property in the table above. Run once under the heavy lock, all 17 seeds are caught for their named property, each after a passing baseline, and `abort-without-cancel` passes. Two seeds needed a stated change:
- `release-without-binding` moved to 2 / 0, 2 with duplicates. Its old bounds, 2 / 1, 2 with duplicates, are the unchecked job above, so its baseline could not finish. The bug needs no competitor: a stale release clears the re-created entry of the same home.
- `skew-beyond-margin` is its bounds: the correct protocol with a sender clock outside the margin. Its baseline runs the same shape at the margin (skew 1), which passes, so the seed shows the margin is needed.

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

c7 adds `rebuildWithoutUserFks(table)` instead. It runs once per table, live and in chunks, from shard 0's alarm (§11.2 step 2, RB3-4). Each table's progress is a row of `_ember_auth_enable(table, state, cursor)`, with state `pending`, `copying` (from step 1 to the final transaction) or `rebuilt`, written in the same transaction as the step that changes it.

**Index names** (A4-1, RB4-2). SQLite index names are global to the schema, and there is no `ALTER INDEX … RENAME`. `ddl.ts` names indexes `<model>_<col>_idx` and `<model>_<col>_unique` (`ddl.ts:148,247`), so the new table cannot take the old table's names while the old table exists. **The N > 1 DDL gives the indexes of the four tables names of their own, with an `_s` suffix** (`member_userId_idx_s`, …), at every N > 1 and on every shard. Step 1 builds them on the empty new table, and the copy maintains them row by row. The old names stay with the old table, renamed away in the final transaction and dropped when it is drained, and never collide with the `_s` names. So the final transaction builds no index, and the rebuilt table's index set is exactly what the N > 1 DDL expects: the next `migrate()` creates nothing. Revision 4 said "with the table's indexes" and named neither choice: building the final names in the final transaction is O(rows) inside the one transaction that holds shard 0, and temporary names would make the next `migrate()` build the final ones at boot, inside `blockConcurrencyWhile`, beside duplicates.

**The boundary** (A5-7). The omitted foreign keys and the `_s` names exist only in the SQL the N > 1 DDL emits. `tableSpecs` stays as it is: `codegen.ts` derives replica indexes from `f.references || f.unique || indexed`, so a change there would change every org shard's replica schema.

The steps:
1. `CREATE TABLE <t>__ember_new` with the N > 1 DDL (no user foreign key) and its `_s` indexes, and the state `copying`;
2. a temporary capture trigger, `<t>__ember_capture`, on `<t>` applies every insert, update and delete to `<t>__ember_new`;
3. `INSERT INTO <t>__ember_new (<columns>) SELECT <columns> FROM <t>` in throttled chunks by `rowid`, each an upsert, with the cursor in `_ember_auth_enable`. An upsert is safe here, unlike the meta backfill of §11.2 (A4-11): it writes the row's current value, which is what the capture trigger last wrote;
4. one short final transaction, in this order (CodeRabbit r4830965179):
   1. collect **every trigger and view whose body references `<t>`**, with #303's `dependents()` (`packages/auth/src/refresh/keys.ts:642-690`; module-private today, so c7a exports it or moves it to a shared module, RB5-15), which matches identifiers by name, transitively, and returns them in `sqlite_master` order. That covers the table's own journal triggers (`ddl.ts:364-384`) and other tables' triggers alike: `team`'s BEFORE DELETE replica trigger (`bdel`) reads `teamMember` (RC14). The indexes on `<t>` that `dependents()` also returns are not re-created: they go with the table, and the new table has its own. No second trigger scanner is written (A4-1, RB4-2);
   2. drop the capture trigger and every one of those triggers and views, including the ones on other tables;
   3. `ALTER TABLE <t> RENAME TO <t>__ember_old` (RB5-7);
   4. `ALTER TABLE <t>__ember_new RENAME TO <t>`;
   5. re-create the triggers and views from the SQL read in 1, **except the capture trigger**, which named `<t>__ember_new` and would make every write to `<t>` fail (RB5-15), then the cascade trigger (below), and set the state `rebuilt`.

   **Draining the old table** (RB5-7). Revision 5 dropped `<t>` inside the final transaction. Nothing references the four tables, so no cascade runs, but `DROP TABLE` still frees every page of the table and its indexes, O(its size), inside the one transaction that holds shard 0, at N = 1, where shard 0 is the whole Auth tier. As #303's `recover()` does for `jwks` (`refresh/keys.ts:706-776`), the final transaction renames the old table away instead, which is O(1): its dependents are already dropped, so the rename has nothing to re-parse. Shard 0's alarm then deletes `<t>__ember_old`'s rows in throttled batches of 2,000 and drops the empty table. Its N = 1 index names stay with it until then and collide with nothing, since the new ones are `_s`. `__ember_old` is covered by boot's reserved `__ember_` infix, and the drain resumes after a restart and may run past the deploy to N > 1. c7's workerd test measures the final transaction's duration at a representative size (100k members).

   **Why this order.** With `legacy_alter_table` off, SQLite's default since 3.26, `ALTER TABLE … RENAME` re-parses every trigger and view in the schema and rewrites their references to the renamed table. A trigger that still names `<t>` would be rewritten to name `<t>__ember_old` (with the pragma off) or would fail the second rename (`bdel` naming a missing `teamMember`). With every referencing trigger gone at the renames, no trigger names `<t>`, `<t>__ember_old` or `<t>__ember_new`, the renames have nothing to rewrite, and they succeed with the pragma on or off. The rebuild never sets the pragma. The re-created triggers name `<t>`, the rebuilt table. If a step fails, the transaction rolls back, and the old table, its foreign keys and its triggers are intact.

**Boot during the rebuild** (A4-1). The rebuild runs over hours or nights at N = 1, and any deploy meanwhile may change the auth schema: an app field on `user`, a plugin, an Ember upgrade. `boot()` runs `migrate()` when the schema fingerprint changes, and `planMigration` compares each table with the DDL it expects. A foreign-key mismatch is a problem `migrate()` throws on without `destructive` (`ddl.ts:213-224`), inside `blockConcurrencyWhile`, which would take the whole Auth tier down. c7 therefore makes the expectation per table, from `_ember_auth_enable`, read at the start of boot:
- `pending`, or no row: the N = 1 DDL for `<t>`;
- `copying`: the N = 1 DDL for `<t>`, and the N > 1 DDL for `<t>__ember_new`. Objects with the reserved `__ember_` infix (the new table, its `_s` indexes, the capture trigger) are never reported as unknown or dropped;
- `rebuilt`: the N > 1 DDL for `<t>`, with its `_s` indexes and the cascade trigger, at N = 1 as well.

Every other table keeps the expectation of the configured N. A deploy that changes the schema mid-rebuild then boots:
- **An additive change** (a new column or index, a plugin's new table) is applied as today. On a `copying` table the same column is added to `<t>__ember_new` in the same boot transaction, and the capture trigger is re-created with the new column list. **A new index on a `copying` table is also created on `<t>__ember_new` under its `_s` name** (A5-7, RB5-16), while the new table is still small; otherwise the first N > 1 boot would build it on the full table inside `blockConcurrencyWhile`. The next chunk reads the column list from the schema, and the cursor is kept.
- **One of the four tables created mid-enable** (RB5-8). While `_ember_auth_enable` exists, a table of the four that does not exist yet (the app adds the organization or SSO plugin after step 2 started) is created empty with the N > 1 DDL, `_s` names and cascade trigger included, and marked `rebuilt`. Step 4's verify asserts that every present table of the four is `rebuilt` before the CLI moves to step 3.
- **A change `migrate()` refuses today** without `destructive` (a changed type or key, a dropped column) is refused as today, and the error names the rebuild in progress. With `destructive`, a `copying` table's `<t>__ember_new` and capture trigger are dropped with it, and its state goes back to `pending`.

The state of each table is part of what `planMigration` compares, not of the fingerprint: a rebuild that finishes between two deploys changes no fingerprint, and the next boot that runs `migrate()` expects `rebuilt` for that table.

**The downgrade floor** (RB5-8). Only c7a's boot reads the per-table states. A Worker below c7a runs today's `planMigration`, so on a `rebuilt` table whose schema it changes it reports "foreign keys changed" and `migrate()` throws inside `blockConcurrencyWhile`. So once any table is `copying` or `rebuilt`, no Worker below c7a may be deployed: `ember deploy`'s preflight reads the states through the `auth/shards` admin feature and refuses an older runtime, naming the floor. §11.2 step 1's rollbacks are to versions at or above c7a.

The copy writes only to `<t>__ember_new`, which has no journal triggers, so it is not journaled as deletes and inserts, and the replicas see nothing. None of the four tables is referenced by another table's foreign key, so the drop cascades nowhere.

**The cascade from the moment the foreign key is gone** (CodeRabbit r4830965233). Until step 4, `<t>`'s foreign key still cascades a user delete, and SQLite fires triggers for foreign-key actions, so the capture trigger carries the cascaded deletes into `<t>__ember_new`. Step 4's transaction also creates `<t>__ember_user_cascade`, an `AFTER DELETE ON user` trigger that deletes the rows of `<t>` naming the deleted user: `member`, `teamMember` and `ssoProvider` by `userId`, `invitation` by `inviterId`, which is what the four `ON DELETE CASCADE` clauses did. A user delete at N = 1 in the preparation window, between that table's step 4 and the move to N > 1, therefore removes the same rows as before. The trigger stays at N > 1, on shard 0 and in the N > 1 DDL of every shard: it is the local half of the cascade, for the org rows on the user's own home, and the `userDeleted` fan-out below is the remote half. Both deletes are idempotent, so a row reached by both is deleted once. Like the journal triggers, it carries the `_ember_auth_moving` guard (§11.3.4): a move's handoff deletes U's user row on S without deleting the member rows of legacy orgs that stay on shard 0 (§11.3.7). `PRAGMA foreign_keys` is not touched, since DO SQLite does not allow changing it inside a transaction. The new table's remaining foreign keys (to `organization`, `team`) are checked as the rows are inserted, and they hold already.

**Test** (c7): a populated N = 1 database (members, teams, team members, invitations and SSO providers, with foreign keys) is rebuilt by the function. The test then checks that:
- the row sets are identical, by a digest of every row;
- `PRAGMA foreign_key_list` lists exactly the expected keys;
- **the index set** (names and SQL from `sqlite_schema`) equals what the N > 1 DDL expects: every `_s` index present, no N = 1 name, no `__ember_` object and no duplicate left (A4-1, RB4-2);
- **the set of triggers (names and bodies) is identical** to the set before the rebuild, plus the cascade triggers (RC14, CodeRabbit r4832057497);
- the final transaction succeeds with `legacy_alter_table` off and on, with `team`'s `bdel` present, and a deliberately failed step rolls everything back (CodeRabbit r4830965179);
- **the next `migrate()` is a no-op**: running `planMigration`'s statements leaves `sqlite_schema` byte-for-byte unchanged, both with the N > 1 options after every table is rebuilt and with the N = 1 options and the per-table states at every point in between (A4-1, RB4-2). `planMigration` itself always emits `CREATE INDEX IF NOT EXISTS` for every existing table, so "returns no statement", revision 5's wording, cannot hold (A5-7);
- an index added to a `copying` table reaches `<t>__ember_new` under its `_s` name, and a table of the four created mid-enable is `rebuilt` (A5-7, RB5-16, RB5-8);
- the capture trigger is not re-created, `<t>__ember_old` is drained by the alarm, and a deploy of a runtime below c7a is refused once a table is `copying` (RB5-7, RB5-8, RB5-15);
- **a schema change deployed mid-rebuild boots**: with one table `rebuilt`, one `copying` and two `pending`, a boot with a new `user` column and a new column on the `copying` table succeeds, the column reaches `<t>` and `<t>__ember_new`, the copy resumes from its cursor, and the final digests match; a non-additive change is refused with the rebuild named (A4-1);
- a user deleted after a table's final transaction, before N > 1, leaves no row of that table naming them (CodeRabbit r4830965233);
- no journal row was written;
- the organization plugin's flows pass against the result.

A workerd test runs the same rebuild, and the boot between two rebuilt tables, on a real DO.

**The cascade they gave**, replaced by an outboxed fan-out. `internalAdapter.deleteUser` (`BA:db/internal-adapter.mjs:292-316`) deletes sessions and accounts itself and relies on the cascade for the rest. That path is reached from `/delete-user`, admin `remove-user` and the anonymous plugin's delete-on-link.
1. **H knows every shard that references a user.** `_ember_auth_refs(userId, shard, PRIMARY KEY (userId, shard))` on H lists each O that holds a row referencing the user: a member, a teamMember, an invitation by the user, or an SSO provider the user registered.
   - **O registers before it commits** (RA7, RB7, RC2, RB3-8). Before the transaction that stores the first row referencing U, O sends a synchronous `refAdd(U, O, v)` RPC to U's home, routed by U's id like any request (through G for a moved user), never from inside a transaction:
     - **from the route**, before the endpoint runs, for the user the route names: accept-invitation registers the session's user; add-member and add-team-member the body's `userId`; SSO provisioning the provisioned user; invite-member the inviter. Better Auth creates those rows inside its transaction (`BA:plugins/organization/routes/crud-invites.mjs:295-337`, `adapter.mjs:640-699`), so a registration there would be a cross-shard call inside a transaction. accept-invitation marks the invitation accepted before its transaction (`crud-invites.mjs:289-294`), and the route registers before that, so a failed registration (`AUTH_BUSY`, H down) answers before the invitation changes, and the user can retry;
     - **as a recorded need** for any other create on O that references a user not registered for this request: the wrapper rolls back, calls `refAdd` outside the transaction, and re-runs (§4.2). It counts as one of the K needs.

     `v` is O's ref counter. H records O in `_ember_auth_refs`, in its own transaction, and answers with one of:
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

The route's registration and the recorded need give the same message sequence as add-member's: register, then commit within 60 s. That is the sequence model R checks for add-member, with a delete at every interleaving (R2, R3), so the race argument above covers them. It is argued, not modeled per endpoint (RC2). A `refAdd` for a user H has never heard of, or whose tombstone has expired, is answered `userDeleted` (RC22), since ids are never reused.

So no member row and no copy of a deleted user's personal data survives the `userDeleted` delivery, which takes seconds, or longer while O is down. Revision 2 left them forever. The model seeds the old protocol as `refadd-async` (model R, §11.3.6).

**A registration without a commit** (O crashed, or its request failed, including a request Better Auth then refused for lack of permission, since the route registers before the endpoint runs) leaves an extra entry in H's refs. It is harmless. The refs are a deliberate superset of the shards that reference U. The mirror is never written ahead: O writes a mirror row only in the transaction that commits the member row, so a refused request shows no org in "my orgs" (RB4-11). H's updates to O are dropped, because O does not reference U, and O answers them with `refDel`. A delete sends a `userDeleted` that changes nothing.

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

Two tables on each user's home H (RB3-6):
- `_ember_auth_memberships(userId, orgId, org, role, oseq, PRIMARY KEY (userId, orgId))`, where `org` is the full organization row as Better Auth outputs it (JSON, the app's `additionalFields` included);
- `_ember_auth_team_memberships(userId, teamId, orgId, team, oseq, PRIMARY KEY (userId, teamId))`, where `team` is the full team row (JSON, `additionalFields` included).

Revision 3 kept only the org's name, slug and logo, which cannot answer what `/organization/list` returns: Better Auth returns full organization rows, with every app-defined field (RB3-6).

O writes both through its queue to U's home, in the transaction that creates, changes or deletes the member row or the user's team memberships. **It sends them again when an output column of the org row or the team row changes**, batched per home: one message per home carries every member's row of that org. A column that Better Auth strips from its outputs does not count. `team.memberCount` is one: every team-member add and remove updates it (`BA:plugins/organization/adapter.mjs:34-92`), and re-sending on it would cost O(m²) mirror rows to build a team of m members (A4-7). `oseq` is O's journal sequence: orgs do not move in v1, so it only grows. H keeps the newest row per key.

**The cost of full rows.** An org update writes one mirror row per member on their homes: up to `membersLimit` (100) rows by default, spread over the members' homes, ≈ 100 rows and N messages per org update. Org updates are rare next to member changes.

**Deletes leave a tombstone** (RB14, RC12, RB3-9). A delete keeps the mirror row as a tombstone with its `oseq` and no columns. "My orgs" skips tombstones, and an upsert with a lower `oseq` is dropped. Old upserts can arrive after the delete by three channels: the direct send before the answer (below), the queue's re-send, and, after a move, a message forwarded through G, whose path can reorder it. **The tombstone is kept 30 days**, the user tombstone's lifetime (revision 3 kept it 10 minutes, which a shard down for longer on one path defeated). The tombstones move with the user (§11.3.5).

**Old upserts are reconciled, not applied** (CodeRabbit r4830965196). 30 days bounds the tombstone, not the messages: a queue never parks, so a shard down for longer could deliver an upsert after the tombstone it should be compared with is gone. Every mirror message therefore carries `sentAt`, O's commit time, fixed when it is first written and kept by every re-send and every forward, as a reserve's `sentAt` is (§5.2). H applies a message younger than 7 days under the `oseq` check. One older than 7 days is not applied: H asks O for the current rows of (U, org), its member row, its team memberships and O's current `oseq`, or "none", and applies that answer under the `oseq` check. The bound holds because an upsert overtaken by a delete was committed before it: if it arrives younger than 7 days, it arrives less than 7 days plus the clock skew after the delete, well inside the tombstone's 30 days. O is authoritative and never moves in v1, so the answer is current. If O is down, the message waits in the queue and the read is retried. This is the rule of the profile sync (§11.3.4, RB3-18), applied to the mirror.

For a flow that answers the acting user, the row is sent right after the commit, before the answer, so the next request from that client sees it. Those flows are:
- accept-invitation;
- create;
- leave;
- remove-member, when it acts on oneself.

The outbox also re-sends the row after a crash.

**What it serves:**
- **`/organization/list`** ("my orgs"). The plugin's `listOrganizations` reads `member where userId` with `join organization` (`BA:plugins/organization/adapter.mjs:483`). On H the router answers it from the mirror's full org rows, exactly as Better Auth returns them: **1 DO call**, local.
- **`/organization/list-user-teams`** (`listTeamsByUser`, `teamMember where userId`, `adapter.mjs:615`), for the caller. Also from the mirror's full team rows: 1 call.
- **`/organization/list-user-teams?userId=<another member>`** (RB3-6). The clause `teamMember where userId = other` routes to the other user's home by that id's tag (through G for a moved user), as a remote read outside any transaction, and that home answers from its mirror. 3–4 DO calls: the request on H, Better Auth's reads of the requester's and the target's member rows on O (`BA:plugins/organization/routes/crud-team.mjs:470-496`), and the read on the other user's home (A4-14).

c5b compares the response bodies of these three at N = 1 and N = 4, app-defined fields included.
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
| `list` | H | `member where userId` joined to `organization` (482-492): the mirror's full org rows, app fields included (RB3-6) | none |
| `set-active` | H | `member where userId and organizationId` (417, routes to O); `updateSession` (404) local | 1 point read on O |
| `get-active-member`, `get-active-member-role` | O (active org) | `member where userId and organizationId` with `join: user` (247-258) | none |
| `list-members` | O | `member where organizationId` (188-215), `user where id IN` (222, copy) | none |
| `leave` | O | `member where userId and organizationId` (417); `member where id` (311-330, own id); `team where organizationId`; `teamMember where userId and teamId` (335-350) | mirror delete and maybe `refDel` |
| `remove-member` | O | `member where id` (271-276, own id), or by email: `user where email` (160, copy), then `member where organizationId and userId` (168-175) | as `leave` |
| `update-member-role` | O | `member where id` (301-309, own id) | mirror update |
| `invite-member` | O | `user where email` (160: the copy for a member, else the directory, +2 calls); `invitation where email and organizationId and status` (762-779); `invitation` create (736-751) | the inviter's `refAdd` if new on O |
| `accept-invitation` | O (`invitationId` tag) | `invitation where id` (753-760); `member` create; `updateInvitation` (802-815); `setActiveTeam` on H deferred (§4.2) | `refAdd` RPC to H, pre-registered by the route before the endpoint runs (§6.2, RC2, RB3-8); mirror upsert |
| `reject-invitation`, `cancel-invitation`, `get-invitation` | O (`invitationId` tag) | `invitation where id` (753-760), `updateInvitation` (802) | none |
| `list-invitations` | O | `invitation where organizationId` (793-800) | none |
| `list-user-invitations` | every shard | `invitation where email` (723-734): the listed scatter (§4.4) | N calls |
| `create-team` | O | `team` create (494-503) | none |
| `update-team`, `remove-team` | O (`teamId` tag) | `team where id` (524-555, own id); `teamMember where teamId` (539-547) | none |
| `list-teams` | O | `team where organizationId` (556-566) | none |
| `list-team-members` | O (`teamId` tag) | `teamMember where teamId` (587-595) | none |
| `add-team-member` | O (`teamId` tag) | `teamMember where membershipKey` (13-20, derived key, local), then `where teamId and userId` (23-31); `incrementOne team where id and memberCount < …` (41-91, own id); `findOrCreateTeamMember`/`addTeamMemberWithLimit` (640-699) | the body user's `refAdd`, pre-registered by the route (RC2); mirror upsert |
| `remove-team-member` | O (`teamId` tag) | `teamMember where teamId and userId` (700-712); `team where id` decrement | mirror upsert |
| `set-active-team` | H | `team where id and organizationId` (505-522, routes to O); `updateSession` (584) local | 1 point read on O |
| `list-user-teams` | H | `teamMember where userId` (614-626): the mirror's full team rows (RB3-6) | none |
| `list-user-teams?userId=<other>` | H, then the other user's home | `teamMember where userId = other`: a remote read by the id's tag, outside any transaction, answered from that home's mirror (RB3-6); Better Auth first reads the requester's and the target's member rows on O (`crud-team.mjs:470-496`) | 3–4 calls (A4-14) |
| `create-role`, `update-role`, `delete-role`, `get-role`, `list-roles` | O | `organizationRole where organizationId` (`routes/crud-access-control.mjs:95-654`), plus `and role`, a derived key | none |
| `has-permission` | O (active org) | `member where userId and organizationId` (417); `organizationRole where organizationId and role` | none |

No endpoint issues a clause that the rules of §4.1 answer with `AuthNotRoutable`. c5b turns this table into a test: it runs every endpoint at N = 4 with the router's trace on, and asserts the shard each clause went to.

## 7. Slice (b) at N > 1

Each Auth shard runs (b) as written (D-c7). This section lists only what crosses shards.

### 7.1 Keys and JWKS

- Each shard has its own JWT keys. Their `kid` is the tagged `jwks` row id (§2.2), so the Worker's verifier (`packages/auth/src/verify-core.ts`) fetches an unknown `kid` from the shard its tag names, not from a fixed DO.
- The isolate keeps one key cache per shard it has seen.
- `EMBER_AUTH_JWKS`, embedded by the CLI, is the union of every shard's published keys, under #303's 4,800-byte budget (`EMBER_AUTH_JWKS_BUDGET`, contracts.md "Auth"), which holds about 36 Ed25519 keys (A4-6). The CLI merges one live key per shard first, then retired keys still in their grace window by age, newest first, and stops at the budget. Every live key fits up to N = 32, and live and retired keys together up to about N = 16. A key left out costs a cold isolate one fetch from the shard its `kid` names, once per isolate per `kid` (the unknown-`kid` path above): fetches, not failures. At N = 64 the live keys alone exceed the budget, and about 28 shards' keys are fetched that way (Q5).
- `GET /api/auth/jwks`, which third parties read, is answered by the Worker from the union. The Worker fetches the union from all N shards in parallel and caches it like the embedded set (15 min, colo cache).
- Each shard's grant key `Kr` has a tagged `kid` too. The Worker checks a grant with its session's shard's `Kr`, taken from that shard's `signingKey()` answer.

### 7.2 Feed, snapshots, admission, claimsVersion

- **Feed.** Each shard's feed holds the rows of its own sessions and users. A session's revocation, a user's change and a grant all live on H, so (b)'s bound B holds per session unchanged.
  - The isolate keeps one snapshot per shard, chosen by the grant's tag.
  - The colo cache keys already name the Auth DO (`…/feed/<instance>/…`, auth-refresh §3.4), so each shard has its own entries.
- **Each shard's window has a fixed size, chosen from N** (RC4, RA2, A12, A4-3, CodeRabbit r4826898080 and r4830239293). (b) gives one snapshot a window of 16 pages of 4,096 rows, a spill filter of 2²³ bits (1 MiB) over a 23-bit index, and a spill cap of 2²⁰ keys (auth-refresh §3.3). Revision 2 cut all three to 1/N per shard, which starved shard 0: it carries every legacy session until the rebalance ends, and its window covered less than the ≈ 270 s refresh cadence (RA2). Revision 3 sized each shard by its measured feed rate, so a shard's sizes could change while (b)'s caches held a filter of the old size (RC4). Revision 4 chose P from N so that all shards together covered the #217 target, which capped the total at ≈ 1.2× the target for every N from 2 to 32 (A4-3). Revision 5:
  - **Shard 0 keeps (b)'s sizes for good**: 16 pages, 2²³ bits, 2²⁰ keys, at every N. It never has to change them, at `enable` or at the end of the rebalance.
  - **Shard k > 0 gets P = min(16, 256 / N) pages**: 16 up to N = 16, 8 at N = 32 and 4 at N = 64. Up to N = 16 each shard covers what one DO covers today, and the isolate never holds more than 268 pages.
  - **Filter and spill cap**: 2¹⁹·P bits, over the low `19 + log₂ P` bits of (b)'s 23-bit index, and 2¹⁶·P keys (16·P folded pages). That is (b)'s ratio, so the false-positive share at the cap stays at auth-refresh's 22 %.
  - **The size is part of the feed's identity.** N is sticky (§11.4), so no shard's sizes change in v1: shards k > 0 are created at `enable` with their sizes, and shard 0 never changes. A later change of N that changes P is a real gap: the shard takes a new epoch (auth-refresh D-b14), so no cached page or filter of the old size is ever used.
  - **No sizing by load.** Revision 3's growth and shrink by measured rate are withdrawn.
  - **A compact isolate index at N > 1** (c4). (b) keeps a window page in an isolate-side index of ≈ 375 KB (16 pages ≈ 6 MB, auth-refresh §3.3). At N > 1 the isolate keeps each page as its 4,096 wire rows `(seq − 4096n, Kf(k)[0..12])`, 14 bytes each, sorted by key: ≈ 57 KB per page, searched by bisection (12 steps). It is built once per page per isolate from the page the DO already sends, so nothing changes on the wire or in the DO. At N > 1 every shard's pages use it, shard 0's 16 included; N = 1 keeps (b)'s index.

  **Coverage and memory** (A4-3; recomputed in revision 6 for Mira r4832637587 and r4832637620). At a peak factor f the #217 target writes ≈ 23·f feed rows/s in all (184/s at f = 8), so 3.37·f pages cover 600 s, twice the refresh cadence. With users spread evenly, each shard k > 0 carries 1/N of that and covers N·P / (3.37·f) times the target.
  - **One page cost for every row at N > 1**: 122,880 bytes (≈ 123 KB), the 57,344-byte compact index and its 65,536-byte filter share (2¹⁹ bits per page, (b)'s ratio). Shard 0's pages cost the same: at N > 1 they use the compact index too, and its 2²³-bit filter over 16 pages is the same 64 KiB per page.
  - **Pages in the isolate**: shard 0's 16 plus (N − 1) × P, and memory = pages × 122,880 bytes (MB below are 10⁶ bytes).
  - **N = 1** keeps (b)'s index, ≈ 375 KB per page plus the same 64 KiB filter share, ≈ 440 KB per page. It is the only row at that cost.

  The last column is §1's DO capacity, N / (0.30 + 0.477·f) times the target, or N / (0.30 + 0.180·f) with `/get-session` in the Worker (Q12):

  | N | P | Pages: shard 0 + others | Page cost | Memory | Coverage, f = 8 (× target) | Coverage, f = 2 | DO capacity, f = 8 (without / with Q12) |
  |---|---|---|---|---|---|---|---|
  | 1 (today) | 16 | 16 + 0 | ≈ 440 KB ((b)'s index) | ≈ 7.0 MB | 0.59 | 2.4 | 0.24 / 0.57 |
  | 2 | 16 | 16 + 16 = 32 | 122,880 B | ≈ 3.9 MB | 1.2 | 4.7 | 0.49 / 1.15 |
  | 4 | 16 | 16 + 48 = 64 | 122,880 B | ≈ 7.9 MB | 2.4 | 9.5 | 0.97 / 2.3 |
  | 8 | 16 | 16 + 112 = 128 | 122,880 B | ≈ 15.7 MB | 4.7 | 19 | 1.9 / 4.6 |
  | 16 | 16 | 16 + 240 = 256 | 122,880 B | ≈ 31.5 MB | 9.5 | 38 | 3.9 / 9.2 |
  | 32 | 8 | 16 + 248 = 264 | 122,880 B | ≈ 32.4 MB | 9.5 | 38 | 7.8 / 18.4 |
  | 64 | 4 | 16 + 252 = 268 | 122,880 B | ≈ 32.9 MB | 9.5 | 38 | 15.5 / 36.8 |

  Key caches add a few KB per shard. **≈ 33 MB at N = 64 is confirmed** (268 × 122,880 B = 32.9 MB), under 30 % of the isolate's 128 MB, and it does not depend on which shards are at their peak. Revision 4's ≈ 35 MB was a different sizing at (b)'s ≈ 440 KB per page (≈ 79 pages). The N = 2 row is smaller than N = 1 because the compact index replaces (b)'s. c4 measures isolate memory at N = 64 with every window full. What the table says:
  - **Coverage grows N-fold up to N = 16**, then stays at ≈ 9.5× the #217 target at f = 8 (≈ 38× at f = 2). Growing it further would need P = 16 at every N: 16 + 63 × 16 = 1,024 pages at the same 122,880 B, ≈ 126 MB at N = 64, against the 32.9 MB of the table's last row at that same page cost.
  - **N = 16 is a memory-budget choice, not a hard limit** (A5-4). P = min(16, 256 / N) spends ≈ 33 MB; the trade is page for page, coverage against isolate memory: a 64 MB budget, P = min(16, 512 / N), moves the knee to N = 32 (≈ 63 MB at N = 32, ≈ 64 MB at N = 64).
  - **Where refresh actually leaves the Worker** (A5-4). The windows are sized for 600 s, twice the ≈ 270 s refresh cadence, so up to ≈ 2.2 × 9.5 ≈ 21× the target at f = 8 every refresh still finds its grant in the window. Past that, a refresh below the floor goes to the spill filter, which still serves ≈ 78 % of them in the Worker at its cap (22 % false positives) and sends the rest to the DO path. That path grows with N but costs ≈ 7× a Worker refresh, so refresh throughput keeps growing with N past N = 16, a growing share of it at the DO path's price (§1).
  - Without Q12, the DOs saturate before the window at every N ≤ 32, so the window is the first limit only at N = 64. With Q12 the DOs go further, and the window is the first limit from N ≈ 16 at f = 8 and N ≈ 32 at f = 2.
  - Without the compact index, (b)'s ≈ 440 KB pages would allow ≈ 79 pages in 35 MB, ≈ 2.9× the target at f = 8 at best.

  **A burst confined to one shard** (one tenant's mass change) folds into that shard's spill, as in (b): grants below the floor pass unless their key was written or a hash collides (≤ 22 % at the cap), and past the cap (2¹⁶·P keys, 262,144 at N = 64) older grants get `feed-floor`. That is (b)'s documented degradation, on that shard's sessions, and the DO path that absorbs it is that shard's own. A population above what a shard's P pages cover shortens its cover in proportion. The status page reports a shard whose measured rate exceeds what its P pages cover at 600 s (`beyondSupportedScale`).

  **The changes to (b), and what b2 needs** (RB4-5, A4-10). b2 implements (b) as merged, and nothing of (c) goes into it before the owner approves (c). (c)'s slices change (b) in two places:
  - **c4: the per-shard sizes and the compact index.** auth-refresh §3.3's window, filter and cap become parameters of a feed (16, 2²³ and 2²⁰ on shard 0 and at N = 1; P-scaled on shards k > 0), and the isolate's page index becomes the compact one at N > 1. **This needs no field on the wire, so b2 needs no page-format version field and no `pages` field.** A page always holds 4,096 sequence numbers, whatever P is. The window's extent is the MACed `floor` the DO already sends, so the isolate never needs P, and a disagreement about P could only gain or lose coverage, which the DO's `floor` decides. A filter's size is the length of its MACed bytes, from which the isolate takes the index width, so a filter of another size is read at its own width. And a size changes only with a new epoch, which (b)'s caches already keep apart. Revision 4's "c4 adds `pages` to the page response, the filter and the cache key" is withdrawn: it versioned what the epoch already versions. A later version that changed P without a new epoch would add the field then; v1 never does.
  - **c7: the move's guard on the feed triggers.** A move's `moveIn` and handoff write and delete `session` and `user` rows, which (b)'s feed triggers would publish as revocations and new entries on both shards (A4-10, RB4-5). c7 creates `_ember_auth_moving`, empty, in `enable`'s `preparing` deploy (§11.2), and from then on the feed DDL emits every feed trigger with the same `WHEN NOT EXISTS (SELECT 1 FROM _ember_auth_moving …)` guard as the journal, replica, uniqueness and cascade triggers (§11.3.4). The feed's own `triggersCurrent` check at boot sees the new text and re-creates the triggers in one `transactionSync`, which keeps the epoch: auth-refresh §3.2 counts a body change as no gap. `FEED_COVERAGE` is not raised, so no grant renews. The guard changes what the triggers write only inside a move's transaction, and moves exist only from c8, after the guard is in place. The one feed row a move must write, S's `u:` row at the handoff, is written explicitly (§11.3.3). Without `enable` the table does not exist, and the triggers are (b)'s, byte for byte. Requiring the guard from b2, as RB4-5 asked, would put (c)'s table into (b) before the owner decides (c), and buys nothing.

  (b)'s model (`packages/auth/test/refresh-model/`, which lands with slice b2) runs with a 2-page window and a spill cap of 2, so its proofs are parametric in the sizes. A size fixed per epoch needs no new job, since a size change is an epoch change, which its real-gap steps already cover (I13, seeded bugs 12 and 15). The model is not in the repository yet, so this revision could not run it. c4's review re-runs it with the per-feed parameters.
- **The rebalance's feed budget.** A move writes one `u:` row on its source (§11.3.3). With shard 0 at 16 pages, the window covers 600 s while shard 0 writes ≤ 109 rows/s. That leaves ≈ 100 moves/s off-peak, which is the rebalance's default rate (§11.3.9).
- **Grant reset (auth-refresh §5.1).** The DO adds `x-ember-grant-reset` when the caller's `s:` or `u:` row lies in its own feed's new range. A remote write (§4.2) lands on another shard's feed. So every remote write answers the feed rows it produced, and the executing shard adds those to its reset check. Example: accept-invitation on O updates the session on H.
- **Admission** (D-b11, D-b13) runs per (isolate, shard), against each shard's own ceiling. The DO-path capacity grows N times.
- **`claimsVersion`.** The value is one per app, set in `auth.config.ts`. Each shard records it at its own boot and runs its own rollout, at ≤ 150/s and over `W_k = n_k / 150`. With sessions spread evenly, a bump finishes N times sooner. Each shard's rollout costs that shard 0.38 DO-s/s while it runs (§1).
- **D-b22's supported scale** becomes ≈ 20M sessions on shard 0, and on each shard k > 0 what its P pages cover at 600 s (above). `beyondSupportedScale` is reported per shard. `GET /api/_ember/auth/status` lists shards with the highest first.
- **D-b14.** A real gap on one shard (its epoch changes) sends only that shard's sessions to its DO path. A fleet-wide event (an emergency rotation, §7.3) drains in ≈ 7.1 h / N at 10M sessions.

### 7.3 Rotations

`rotateJwks` (`worker.ts:377-391`) and the runtime's rotation endpoint fan out to every shard.

- **Normal rotation.** Each shard retires its keys and mints a new one. The CLI rewrites `EMBER_AUTH_JWKS` with the union.
- **Emergency rotation.** Every shard must confirm `{ emergency: true }`. `deletedKids` is the union. The CLI's `/jwks` check checks the union. A shard that fails to confirm fails the command, which names the shard. Re-running it is safe: a shard that already rotated rotates again, which is an accepted cost in an incident.
- **Secret rotation (D-b12).** The CLI deletes the old generations only after **every** shard answers a `wrappedUnder` equal to the newest generation. The rotation call wakes each shard, so its boot re-wrap runs (auth-refresh §4.3 step 1), including on shards that served nobody yet. The answer type carries `{ wrappedUnder, shards: [{ shard, wrappedUnder, deletedKids? }], missingShards? }`. Its top-level `wrappedUnder` is the oldest generation among the shards that answered, or `null` when any shard is missing.

  **What the CLI compares** (Mira r4832613447, point 2): the **top-level** `wrappedUnder`, against the newest generation. Because it is the oldest of every shard's value, and `null` when a shard is missing, it equals the newest generation exactly when every shard answered and every shard's own value is the newest. The CLI deletes nothing unless that holds and `missingShards` is empty. It reads `shards[].wrappedUnder` only to name, in its error, the shards that lag behind. At N = 1 the top-level value is shard 0's, as today.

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
  - A command naming a moved user's id goes to G, which forwards it to the current home (§11.3.2). It waits while the user is frozen or in a handoff, then applies once, by its dedup key. **The dedup rows of a command about a user move with the user** (CodeRabbit r4830965208). A dedup row is `(source shard, id, userId)`: `userId` is the user whose id or key routed the command, and it is null for an org row. The move's snapshot carries U's rows (§11.3.3), and the handoff deletes them on S with U's other rows. A command that S applied, whose answer was lost, and that the source re-sends after the move reaches G, which forwards it to T, not to S. T finds the row and answers it as applied. Revision 4's first text kept the rows on S and had S check them before forwarding, which the re-send never reaches: G's row names T. The rows live as long as #235 keeps a dedup row, which outlives the source's re-sends. Model R checks it (W7, seeded as `movein-without-dedup`).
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
- **A move re-keys sessions** (§11.3.3), and its triggers are suppressed, so a subscriber that keys state by session id would never see the old id end or the new one begin (RC16, RB3-13). At activation, T emits one `sessionRekeyed { userId, oldId, newId }` event per moved session to the `session` trigger subscribers. It is the only event a move emits.
- **Session events for one user are applied in their home commit order, across moves** (CodeRabbit r4830965226, A4-4, RB4-3). S's events are committed before the handoff, but they travel in S's queues and T's in T's, so T's `sessionRekeyed` could arrive first, and a subscriber would re-key a session it has not yet seen created, or see the old id end after the new one began. Session events for a user therefore carry `(userId, sev)`: `sev` is a per-(user, target shard) sequence in U's meta (`_ember_auth_user_meta`, D-c18), which moves with U. The app shard handles a delivery in two steps:
  1. **Inbox, never parked** (§5.2). The runtime records the delivery in `_ember_auth_inbox`, in a transaction that runs no app code, and acknowledges it. A duplicate (a `sev` already applied or already in the inbox) is dropped. The pair's queue never waits for it, whatever the state of the user.
  2. **Apply in order, per user.** `_ember_auth_sev(userId, family, last)` holds the last `sev` applied for the user from that source family. The runtime applies the inbox entry `last + 1`, in the subscriber's transaction together with the update of `last`, then the next one if it is already there. An entry after a gap stays in the inbox, which is a per-user reorder buffer: T's `sessionRekeyed` waits there for S's earlier events and holds up no one else. A subscriber that throws is retried for that user with backoff (§5.2).

  Revision 4 refused a gap at the head of the pair's queue, which stopped every user's deliveries on that pair behind one user, and today's parking after 10 attempts would then have wedged that user's events for good (A4-4, RB4-3).
  3. **Gap recovery, automatic** (A5-1, RB5-2). Waiting is right while the missing event is in flight. It is wrong once the event is gone for good: the home deletes an event when the inbox acknowledges it, so an acknowledged entry that the app shard then loses never comes back. Two things lose one: a point-in-time restore of the app shard (`restore.ts`), which rewinds `_ember_auth_sev`, `_ember_auth_inbox` and `_ember_auth_sync` with the rest of its SQLite, and any loss of an inbox row (a runtime bug, a dev reset of the shard's storage). Revision 5 left both to a per-user operator skip, so a restore stalled every user with an event in the rewound window. Revision 6 recovers both without an operator:
     - **What the home keeps.** U's per-target counters are rows `_ember_auth_user_sev(userId, target, kind, sev, source, pseq)`, part of U's meta, so they move with U: for each target and kind (`session`, `profile`), the last `sev` sent (session events only), and the queue it travelled in, as its source shard and that pair's sequence `pseq`. The row is written in the event's own transaction, which already wrote the counter, plus one index entry on `(target, source, pseq)`.
     - **A gap that outlives its bound.** When an inbox entry for U has waited 10 minutes for `last + 1`, the receiver sends `sevResync(userId)` by U's id. It is routed like any message about U (§11.3.2): it waits in U's waiting table at a FROZEN or INCOMING copy, and a former home forwards it. 10 minutes is the queues' `stuckQueues` bound (§5.2): an event delayed by a down home normally arrives first, and a resync that comes early is still correct, only coarser.
     - **After a restore.** The runtime knows when a restore was applied. The app shard's restored inbox keeps, per source shard, the last `pseq` it had recorded (`_ember_auth_inbox_hw(source, pseq)`, rewound with the rest). It sends `sevAudit(target, hw)` with those marks to every Auth shard. Each shard scans its `_ember_auth_user_sev` rows for that target with `pseq` above the mark of their source: exactly the users with an event or a profile row the restored shard may not have, the first event of a user it never knew included. It answers each user once: a session resync if it has a `session` row in the range, and the current profile row if it has a `profile` row there. A user whose rows are mid-move is handled by its copies as any message about U is. Profile sync needs nothing else: §11.3.4's `uver` check applies the re-sent row over the rewound one.
     - **The answer.** The serving copy answers in one transaction, through its queue to the target, behind every event it has already sent there: `sessionsResync { userId, sev, sessions, reason }`, with `sev` the current counter for the target and `sessions` U's live sessions (id and the fields #235's session payload carries). For a deleted user it answers `{ deleted: true }`, from its meta tombstone or G's deleted row; the receiver then treats every later event for U as a duplicate.
     - **Applying it.** If the answer's `sev` is above `last`, the runtime runs the subscribers once with the `sessionsResync` event, in the transaction that sets `last` to that `sev`. It drops the inbox entries at or below it and applies the later ones in order. It records the resync in `_ember_auth_resyncs(userId, fromSev, toSev, reason, at)`, kept 30 days and reported on the status page as `sessionResyncs { count, users (the last 100), reason }`, where `reason` is `gap` or `restore`. An answer with `sev` at or below `last` is stale, and is dropped.
     - **What the app sees.** During the wait, U's later session events wait in the inbox, up to 10 minutes for a gap, and until the audit's answers arrive after a restore, about one round trip per Auth shard. Other users are unaffected. After it, the subscriber gets one `sessionsResync { userId, sessions, reason }` in place of the events it missed, and later events in order. The missed events are not replayed, since no home keeps them. A subscriber that keys state by session id rebuilds U's state from the list: it drops ids not listed and adds the new ones. Codegen warns about a `session` trigger subscriber with no `sessionsResync` handler.
     - **The cost.** One round trip per gap, and gaps are rare. After a restore, one indexed range scan per (Auth shard, source shard) and one answer per affected user. On every session event, one more index entry on the home.
     - **`ember auth events skip`** stays as the last resort for a subscriber that keeps throwing (§5.2). It is no longer the way past a gap.
  - **The first event.** A home's first event for U to a target has `sev` 1, and T continues U's sequence from the snapshot. A receiver with no `_ember_auth_sev` row for U expects 1. A stray event for a user with no row, after the row's retention, waits as a gap, and its resync answers `deleted`.
  - **Retention** (A5-6, RB5-5). U's deletion does not reach every receiver: a shard that gets only session events gets no profile sync. So the home that deletes U sends a final `userGone { userId, sev }` session event, in the deletion's transaction, to every target it holds a `_ember_auth_user_sev` row for. The receiver applies it in order (subscribers see it as U's last event), keeps U's `_ember_auth_sev` row as a tombstone, and deletes it 30 days later. A delivery for U after that waits as a gap and its resync answers `deleted`, so nothing waits for ever. An inbox row is deleted when it is applied, when a resync passes it, or when an operator's skip passes it (§5.2).
  - **The cost of waiting.** While S cannot deliver, U's later session events wait in the receiver's inbox, for at most the 10-minute bound before a resync. Nothing else waits: no other user's events, no profile sync, no replica, no sign-in or request.

  Model R checks it with two users: U's events wait in APP's per-user buffer while V's message on the same pair is applied (W8; the refusal at the queue head is seeded as `sev-refuse-at-head`), a parked event leaves APP without the current session ids (`session-event-parks`, liveness), and APP applies events in `sev` order and must end with the current session ids (`rekey-unordered`). Revision 6 adds the faults and the recovery (§11.3.6): a lost acknowledged event and a restore of APP to a bookmark, with jobs R17 and R18, and three seeds: without the timer, a gap waits for an operator (`gap-waits-for-operator`); without the audit, a restore loses events silently (`restore-without-audit`); and a resync applied whatever its `sev` overwrites a newer state (`resync-overwrites-newer`).
- **The ordering contract, public API** (§15 row 21, Q7). For one user, session events reach a subscriber in the order they committed on the user's homes, across any number of moves. `sessionRekeyed { userId, oldId, newId }` follows every event about `oldId` and precedes every event about `newId`. Events of different users are not ordered with each other. Each event reaches a subscriber at most once, deduplicated by `(userId, sev)`, and a delivery never parks: a subscriber that keeps failing delays only that user's later events. **The resync case** (A5-1, RB5-2): when events for a user are lost (a restore of the app shard, or a gap that outlives 10 minutes), the subscriber gets one `sessionsResync { userId, sessions, reason }` with the user's live sessions in place of the missed events, ordered after every event it already got and before every later one. A user's last event is `userGone`.
- `subscription` events come from the subscription's home: H for a user reference, O for an org reference.
- `replicate: true` adds the model to O's replica set (§6.5).

#235's trigger design changes in four ways: "the source is the row's Auth shard", named `auth:<k>` (§6.5); the `sessionRekeyed` event; session events that never park and are ordered per user (§5.2); and the `sessionsResync` and `userGone` events, the first in place of events lost to a restore or a long gap (A5-1, A5-6).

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
2. **Prepare, live and incremental** (RB3-4). Step 2 runs at N = 1 while the app serves traffic. Nothing in it runs in the boot's `blockConcurrencyWhile`, whose 30 s limit a large shard 0 would exceed and turn into a boot loop, and nothing in it is one long transaction:
   1. **Triggers first.** A deploy with `ember.shards: 1` and `migration: "preparing"` installs triggers on shard 0 that keep `_ember_auth_user_meta` (`uver` = 1 for a new row), `_ember_auth_refs`, the member-user copy and the memberships current for every write from then on. The same deploy creates `_ember_auth_enable` and an empty `_ember_auth_moving`, and the journal, replica and feed triggers are re-created with the move's guard (§7.2, §11.3.4). At N = 1 they change no behaviour.
   2. **Backfill in throttled batches.** Shard 0's alarm fills those tables for the rows that existed before the triggers, in batches of 2,000 rows, each one short transaction, at half of shard 0's spare time (§11.3.9). The cursor `(table, rowid)` is stored in a settings row, so a restart or a deploy resumes where it stopped. **Each batch inserts only what is absent**: `INSERT … ON CONFLICT DO NOTHING`, keyed by the source row's own key, for `_ember_auth_user_meta` and every derived table (A4-11, RB4-10). A trigger writes the derived row from the current source row whenever the app writes, so a row the app creates, updates or deletes during the backfill converges whichever writes it first, and a batch never overwrites what a trigger wrote. An upsert would: it would reset a `uver` that a sign-in or a profile update had already raised, and the app's `uver` check would then drop that user's next real update. A delete removes the derived row, and a batch skips a source row that is gone. The backfill is therefore race-free with users, members and orgs created while it runs.

      **No replica delivery** (RB4-10). The derived `_ember_auth_*` tables and `<t>__ember_new` have no journal or replica triggers, the batches write nothing else, and the rebuild's final transaction does not journal its swap (§6.2). Step 2 writes no outbox row, which the numbers below reflect.
   3. **The foreign-key rebuild, per table, in chunks.** For `member`, `teamMember`, `invitation` and `ssoProvider`, c7's data-preserving rebuild (§6.2, RA8) creates `<t>__ember_new` with the N > 1 DDL, without the user foreign key and with index names of its own (`_s`), and a temporary capture trigger on `<t>` that applies every insert, update and delete to it. It copies the rows in throttled chunks by `rowid`, and finishes with one short transaction in §6.2's order (CodeRabbit r4832017377): collect every trigger and view that references `<t>`, other tables' included (`team`'s `bdel` replica trigger references `teamMember`, RC14); drop the capture trigger and all of them; drop `<t>`; rename `<t>__ember_new` to `<t>`; re-create them; create the cascade trigger. The final transaction builds no index. Each table's state (`pending`, `copying`, `rebuilt`) is recorded, and boot accepts every combination of states, so a deploy that changes the schema mid-rebuild boots (§6.2, A4-1). c7's test asserts that the trigger set after the rebuild is the set before it plus the cascade triggers (CodeRabbit r4832057497), that the index set is the N > 1 DDL's, and that the next `migrate()` is a no-op.
   4. **Verify.** Row counts and a checksum per rebuilt table, and the derived tables against a full recount. The CLI then moves to step 3.

   The cost is one row written per row of the rebuilt tables, plus their index entries, plus the derived rows. The replica source stays `auth` (§6.5), so no org shard resyncs. Shard 0's feed keeps (b)'s 16 pages (§7.2).
3. **Deploy with `ember.shards: N` and `migration: "backfill"`.** Shard 0 keeps every legacy row. New users are homed by D-c3 on any shard, including 0.
   - **Legacy probe** (B7). Until the backfill is done, a directory miss is not trusted. D(key) asks shard 0 (`findOne` by the key) before it either **routes** or **grants**:
     - a key found on shard 0 is routed there (a redirect) or refused (a conflict);
     - only a key missing on both is treated as free.

     This covers sign-in, reset, OTP and magic-link lookups as well as sign-ups, so a legacy user signs in, resets a password or uses a link at any point of the backfill.
   - The probe costs one more DO call, on shard 0, per keyed request whose key has no entry yet: ≈ 0.2 ms of shard 0's time per call, and only during the backfill.
4. **Backfill.** Shard 0's alarm walks its rows holding directory keys in `rowid` order, in batches of 2,000, with a resumable cursor, outside the boot (RB3-4). It is throttled like the rebalance: batches run while shard 0's DO time stays under its budget, by default half of its measured spare time (RA18, §11.3.9). The legacy probe of step 3 makes it race-free with keys created meanwhile:
   - users: email, username, phone;
   - accounts, passkeys, wallets;
   - organizations: slugs;
   - SSO providers;
   - Stripe ids.

   For each key, in one transaction, it writes the binding `(kind, key, owner, bid)` with a fresh random bid, and an `adopt(kind, key, home = 0, owner, bid)` row to its outbox. The outbox is FIFO per target, so an adopt is never overtaken by a later release of the same key from shard 0.

   **A target creates the entry, as active, only when no entry exists for the key** (CodeRabbit r4830239313, r4830991778). An existing entry wins, whatever home it names, because the binding decides, not the home (§11.3.3):
   - an entry with the adopt's own binding (a re-sent adopt) is left as it is;
   - an entry with another binding, on any home, shard 0 included, makes D ask shard 0 `query(kind, key, bid)` before deciding (B16):
     - **`free`**: the legacy row was deleted, or its key changed, after the batch was read, and a new user took the key legitimately under the legacy probe. The adopt is dropped.
     - **`held`**: two bindings hold the key, which the legacy probe should have prevented. D logs `AuthDirectoryMismatch` and the backfill stops.

   Revision 3 compared only the home, so an entry on shard 0 with another binding (a new user homed on shard 0 who took the key under the probe) would have been overwritten by the adopt. Model R seeds it as `adopt-checks-home-only`.
5. **Completion.** When the walk reaches the end and the outbox is empty, shard 0 tells each shard `legacyProbe: off`. The CLI reports the time and the numbers, and, where c8 is deployed, recommends the rebalance, which it refuses before this point (§11.3).

**Numbers** (estimates; c7 measures them in the bench envelope). About 2 keys per user (an email, an account), so 1M users ≈ 2M entries. Corrected for A20 and RB15:

| Item | 1M users | 20M users |
|---|---|---|
| Rows written by the backfill | ≈ 8M: on the targets, 2M entries; on shard 0, 2M bindings plus 2M queue inserts and 2M queue deletes | ≈ 160M |
| Rows written by step 2 (RB15) | ≈ 3 per membership (a ref, a copy row, a mirror row), the 4 rebuilt tables with their indexes (≈ 3 per org-tier row), and 1 meta row per user: ≈ 1–2M for a B2B app with one membership per user | ≈ 20–40M |
| With their index entries and the receivers' dedup rows (RB5-6) | ≈ 19M, ≈ 19 per user (≈ 8 for the backfill and its queues, ≈ 2 for step 2, their index entries and dedup rows), as §18 and Appendix B count them | ≈ 380M |
| Cost | **≈ $21**: ≈ $19 in rows plus ≈ 10 % in DO requests. Revision 5 also said ≈ $10 here, without index entries and dedup rows (RB5-6) | ≈ $420 |
| Replica resync | none: shard 0 keeps the source name `auth` (§6.5, RB10) | none |
| DO calls | ≈ 1,000 batches × up to N targets (16,000 at N = 16) | ≈ 20,000 × N |
| Shard 0's DO time | ≈ 0.8 ms per user (est.: ≈ 0.5 for the backfill's 2 keys and ≈ 8 rows, ≈ 0.3 for step 2) ≈ 800 DO-s | ≈ 16,000 DO-s |
| Time at half of shard 0's off-peak spare time, which shrinks as its sessions grow (§11.3.9, by sessions) | ≈ 28 min with one session per user | ≈ 95 h, ≈ 12 nights, with one session per user (20M sessions); ≈ 33 h, ≈ 4 nights, with `/get-session` in the Worker (Q12). With two sessions per user (40M sessions) shard 0 has no off-peak spare time left, even with Q12 |

At 10M sessions on shard 0 it is ≈ 8.3 h for 10M users with one session each, and ≈ 4.1 h for 5M users with two, one night either way (§11.3.9). Revision 2's "about an hour" at 20M users assumed an idle shard 0 (RA18). Revision 3's ≈ 40 min and ≈ 2 nights used a shard 0 at 10M sessions for every population and left out step 2 (RC6).

### 11.3 Rebalance: moving users to their natural shard (`ember auth shards rebalance`)

After the backfill, every legacy user still lives on shard 0. With the backfill alone, an existing app that hit the knee gets relief only for users created afterwards: its morning burst of existing users still lands on shard 0 (A3). The rebalance moves those users to `D(email)`, with every row that belongs to them. It also moves every user whose home differs from `D(email)` for another reason:
- OAuth users created on a random shard;
- IdP-initiated SSO users (§6.6);
- users whose email changed, as often as it changes (a user can move more than once, RB3).

Revision 2 specified the move in five steps and left its model to c8. Both re-checks found it unsound as written (RA1, RA3–RA6, RB1, RB3). Revision 3 replaced it with the protocol below, model-checked as model R (`docs/spikes/auth-sharding/move-model.ts`). Revision 4 adds the directory side of the move (RC1, RB3-1): U's bindings move with U, and a directory `query` never answers `free` for a key U holds. It also refuses sign-in while frozen (RB3-2) and forwards API keys by id (RC3). Model R now checks all three, with a rival user V and the invariant "no key bound to two users" (§11.3.6). Revision 5 ties D's rehome epoch to the binding (A4-2), holds a user's waiting messages per user on the receiver instead of at a queue head (RB4-4), and checks both with V moving and a third user W (§11.3.6).

Whether c8, which implements the rebalance, is built at all is the owner's call (Q13).

**Preconditions** (RB3-12). The CLI and S's alarm refuse `rebalance` while `legacyProbe` is on, that is, until the backfill of §11.2 has completed and been verified. Before that, a legacy user's key may have no directory entry, and a move would leave a rival's sign-up with nothing to dispute. This is seeded as `rebalance-before-backfill`.

#### 11.3.1 Per-user state the move relies on

`_ember_auth_user_meta(userId PRIMARY KEY, hv, uver, epoch, deletedAt)` lives on the user's home and moves with the user:
- **`hv`, the home bucket**: a virtual bucket whose shard is the current home (`hv mod N` = H). A new user's `hv` is its id's bucket. A move sets it to a bucket of T: `place("email:" + email)`, since T = D(email). c1 adds the column and makes every placement hook read it instead of `bucketOfTag(user.id)`: the session hook (id and token), and the placement of accounts, factors, passkeys, user-owned API keys and wallets (§2.3). So a session created after a move is tagged with T (RA1).
- **`uver`, the per-user version.** It goes up by one in the transaction of every change of the user row (the journal trigger increments it). It is copied by the move, so it never restarts. It replaces revision 2's per-shard `hseq` everywhere: the member-user copy (§6.3), profile sync (below) and the move itself (RA5, RA6, RB1).
- **`epoch`**: the number of moves the user has started. **The freeze increments it** in its own transaction, and every message of the move carries the new value. An abandoned move keeps its epoch, so the next move is newer than any message of the abandoned one (RC21).
- **`deletedAt`**: set when the user is deleted. The row is kept for 30 days as a tombstone (RA7, below).

#### 11.3.2 Routing after any number of moves (RA1, RB3)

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

#### 11.3.3 The move of one user U from S to T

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

#### 11.3.4 What fires, and what the app sees (RB1 case 1, RA6)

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

#### 11.3.5 The org tier follows the move (RA5, RB1 cases 3–4)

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

#### 11.3.6 Model R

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

#### 11.3.7 Existing organizations stay on shard 0 in v1 (RA10)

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

#### 11.3.8 Clients: nobody is signed out (RA4, RB2)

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

#### 11.3.9 Numbers (estimates; c8 measures them in the bench envelope)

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
| OAuth sign-in, user homed elsewhere, no hint (B17) | +3–4 DO requests: a directory read, account and user reads, an account-token update and a session create on H. ≈ $0.60 per 1M. Linking a new provider adds the account create on H and H's reserve of the account key, +1–2 (RB3-3). |
| Expo OAuth sign-in (A7, B17) | the proxy's probe: N + 1 DO requests. $2.55 per 1M Expo sign-ins at N = 16. |
| Token-only link click (probe) | N + 1 DO requests: $4.95 per 1M clicks at N = 32 |
| Org endpoint naming an org | +1 DO request (the session read from H) with probability (N−1)/N |
| Active-org request without the `auth_org` cookie (bearer clients) | +1 more (H's redirect) |
| Member-user copy | +1 row written on O per member added, and per user update per org of the user; one outbox delivery each |
| Membership mirror | +1 row written on H per membership or team-membership change; an update of an output column of the org or team row re-sends the full row to every member's home, up to 100 rows (`membersLimit`) and N messages per update (RB3-6); `team.memberCount` does not count (A4-7) |
| Per-user inbox on app shards (session events and profile sync, §5.2) | +2 rows written per delivery on the app shard (the inbox row and its delete), ≈ +$2 per 1M deliveries, and **one more transaction per delivery** (record and acknowledge, then apply), ≈ 0.1 ms of the app shard's DO time each (an estimate). On `global:main` as profile sync's target, Q10's v1 default, that is extra time on the app's hottest shard at the sign-up and update rate (A5-11). One `_ember_auth_sev` row per (user, app shard) with session subscribers, kept 30 days after `userGone` |
| Session-event gap recovery (§10.1) | on the home, one index entry per session event (`_ember_auth_user_sev` on `(target, source, pseq)`); per gap, one `sevResync` and one `sessionsResync` (2 DO requests, a few rows); per restore of an app shard, one indexed range scan per (Auth shard, source shard) and one answer per affected user (A5-1, RB5-2) |
| Per-user waiting table (§5.2) | rows only for messages that reach a user mid-move: none in most moves |
| User delete | one `userDeleted` delivery per org shard of the user |
| "My orgs", "my teams" | 1 call, local on H |
| Invitations by email | N calls per list |
| Admin user page | N calls |
| Directory storage | ≈ 2 entries and 2 bindings per user, ≈ 200 B each: ≈ 0.8 GB per 1M users, ≈ $0.16/month |
| **(b)'s feed reads** | **× N.** Every colo reads every shard's head every A/2 once traffic spreads. At the #217 target that is ≈ 100/s per shard (auth-refresh §3.4): ≈ 263M requests a month ≈ $39, plus ≈ 329k GB-s ≈ $4 of duration, per shard. ≈ $1,400/month at N = 32. |
| Enable (backfill and step 2), once | ≈ $21 per 1M users: ≈ 19 rows per user with index entries and the receivers' dedup rows, plus DO requests (§11.2; revision 5 also said ≈ $10 without them, RB5-6) |
| Rebalance, once (Q13) | ≈ $75–80 per 1M users in rows, plus ≈ $1.20 in DO requests, at one session per user; +≈ $10 per 1M users for each extra session per user (§11.3.9; revision 2 said $17, RB11; revision 3 said $80–90 at 3 sessions per user) |
| Moved users afterwards | one forward per old session until its client adopts the new token. Clients that never adopt pay 2 more DO requests per auth request (§11.3.8). |
| Add-member, add-team-member, accept-invitation, SSO provisioning | +1 DO request (the `refAdd` RPC, pre-registered by the route) when the user is new on O and H ≠ O; it replaces revision 2's prefetch (RC2) |
| Shards in different regions (no `ember.locationHint`, B12) | every cross-shard step above pays an inter-region round trip (≈ 70–150 ms across continents) instead of a few milliseconds. No DO time, since no shard waits inside a transaction (§4.2). Recommended: set the hint. |

**Scale check on the feed reads.** The same target serves 33,000 refreshes/s through the Worker, ≈ 87B Worker requests a month ≈ $26,000. The feed reads at N = 32 are ≈ 5 % of that. They are the main cost of (c) and the reason to keep N as small as the load needs.

Choose N from §1's full-mix table at the app's own launch rate and peak factor, per shard:
- the full mix over ≈ 50 % of one DO;
- a sign-in or sign-up burst over ≈ 86/s;
- a `sensitive` rate over ≈ 2,000/s;
- sessions over 20M on one shard (D-b22's supported scale). Raising N for sessions helps the Worker's refresh coverage only up to N = 16 at the ≈ 33 MB memory budget: past ≈ 9.5× the #217 target at an 8× peak the windows lose their 600 s margin, past ≈ 21× refreshes start to leave the window, and the spill filter still serves ≈ 78 % of those, the rest going to the DO path, which still grows with N (§7.2, A4-3, A5-4).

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
| A redirect loop | `AuthRouteLoop` after 3 `moved` hops (§3, §11.3.2; RC20, RB3-16). | A bug: logged. |
| An outbox lag (mirror, member-user copy, cascade, replicas) | "My orgs" of another user, an org's view of a member's profile, a deleted user's member rows, or a replica are stale for seconds, longer while the receiving shard is down. Access checks read O's member rows and H's sessions, which are exact. | Outbox retries, as today. |
| O down while a user is deleted | The `userDeleted` delivery waits. The org keeps the deleted user's member row, with its copy, until O is back. The user cannot act: its sessions are gone. | Outbox retries. |
| A shard down during a move | **Before the handoff** (T down): the user is frozen on S. Its sign-ins, slides, API-key requests (A4-8) and writes answer `AUTH_BUSY`; its reads and refreshes within their grants still work (RB3-2). **After the handoff** (T or G down): no copy serves the user, and every request for it answers `AUTH_BUSY` until T and G are back (§11.3.3). | Before the handoff, the CLI abandons after 10 s, and S serves again. After it, the move only rolls forward; this is the price of one writer. With S = G, the window is one delivery to T. |
| A user's old session token, from a client that never adopts the new one | Every auth request pays the forward: up to 2 redirects (§11.3.8). | The alias lives as long as the session, so the client is not signed out. `aliasedRequests` in the status page counts them. |
| A protocol queue stuck at its head | Messages to that one target wait. Other targets are unaffected, since queues are per pair (§5.2, RA15). | Retried with backoff for as long as the row exists. Reported as `stuckQueues` after 10 min. |
| **A user mid-move with T or G down** (RB4-4, A4-5) | Messages about that user wait in the receiver's per-user waiting table. The pair's queue moves on for every other user, so the 1/N blast radius holds during a move. | Replayed in order at activation or abort (§5.2). Model R checks W8. |
| **A subscriber failing on one user's session event or profile row** (A4-4, RB4-3, A5-5) | That user's later entries of that kind wait in the app shard's inbox; a newer profile row supersedes a failing older one. No other user's events, no replica wait, and nothing parks. | Retried per user with backoff; `stuckSessionEvents` or `stuckProfileSync` after 10 failures; `ember auth events skip <userId> --kind session\|profile` records a skip, the last resort (§5.2). |
| **A session event lost after its acknowledgement** (A5-1, RB5-2): an inbox row lost by a bug or a dev reset | That user's later session events wait in the inbox behind the gap. | After 10 minutes the receiver asks the user's home for a resync (`sevResync`), applies `sessionsResync` and continues; recorded in `sessionResyncs` with reason `gap`. No operator step (§10.1). Model R: R17, R19, seed `gap-waits-for-operator`. |
| **A point-in-time restore of an app shard** (A5-1, RB5-2) | `_ember_auth_sev`, `_ember_auth_inbox` and `_ember_auth_sync` rewind with the shard: the session events and profile rows applied in the rewound window are gone, on both sides. | When the restore is applied, the runtime sends `sevAudit` with its restored per-source marks to every Auth shard, which resync every user with a later event or profile row; recorded with reason `restore`. No operator step (§10.1). Model R: R18, R19, seed `restore-without-audit`. c5c's workerd test restores an app shard and checks that the users' next events apply. |
| Deploy skew: an old Worker and new DOs | An old Worker sends everything to shard 0. A shard refuses requests that are not its own. Shard 0 serves legacy and its own users and refuses the rest with `AuthMisrouted`. | `ember.shards` is a static setting. `sameStaticSettings` holds the deploy until Workers match, as (b) does for `refresh`. Gradual deploys therefore need the CLI's version gate: N > 1 is enabled only by the migration command or at an environment's first deploy. |
| Rollback after enabling | Users homed on shards other than 0 are stranded. | Refused by the CLI (§11.4). |
| Clock skew | Pending timeouts and the reserve age are measured on D's own clock, against the `sentAt` drawn with the request id. Sync rows and mirror sends use the same rule. Fencing makes all of these liveness parameters, not safety ones. | Safe at any skew. Live while skew stays under 9 min for reserves (§5.2). Profile sync does not depend on skew: a row older than 7 days is reconciled, not dropped (§11.3.4). The model checks the reserve's rule with a bounded clock and skew (§5.4). |
| **An app shard or outbox stalled for more than 7 days** (RB3-18) | Profile-sync rows for its users are older than 7 days when they arrive, and the delete tombstones they would be compared with may be gone. | The receiver does not apply such a row. It asks the user's home for the current row (`userForSync`, through G) and applies that, or the deletion (§11.3.4). The app converges on the current row. |
| **A rebalance started before the backfill completed** (RB3-12) | A legacy user moved before its key was adopted would leave its email grantable to someone else. | Refused: the CLI and S's alarm refuse `rebalance` while `legacyProbe` is on (§11.3). Seeded in model R. |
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
| 7 | `AUTH_BUSY` | Better Auth API error, HTTP 503, `Retry-After: 1` | — | D-c14: a reservation or remote call that cannot finish, retries exhausted on `stale`, a write, sign-in, slide or API-key verification for a frozen user (A4-8), any request in a move's handoff window, a re-run past 8 needs | c2 |
| 8 | *behavior* Better Auth's rate limiter at N > 1 | — | — | One counter per key across shards (D-c9). | c4 |
| 9 | Cookies `<cookiePrefix>.auth_route`, `.auth_home`, `.auth_org` | HttpOnly, Secure, SameSite=Lax; 10 min / 400 days, kept at sign-out (RB12) / the session's lifetime | — | §3.1 rule 4 | c4 (route, home), c5b (org) |
| 10 | *behavior* `/api/auth/jwks` and `EMBER_AUTH_JWKS` | — | — | The union of every shard's keys. `EMBER_AUTH_JWKS` merges one live key per shard first, then retired keys by age, under #303's 4,800-byte budget; a key left out is fetched by `kid` (§7.1, A4-6). | c4 |
| 11 | Secret binding `EMBER_AUTH_PLACE_KEY` | 32 bytes, set by the CLI | — | The placement key (§2.2). Never rotated. | c6 |
| 12 | `EmberAuthHook.rotateKeys` answer, rotation endpoint JSON | `+ shards: Array<{ shard, wrappedUnder, deletedKids? }>`, `missingShards?`; `wrappedUnder` is the oldest, or `null` | — | §7.3 | c6 |
| 13 | `GET /api/_ember/auth/status` | `+ shards: Array<{ shard, sessions, reconfirmRate, beyondSupportedScale, directoryPending, outboxDepth, stuckQueues, feedPages, moved, aliasedRequests, waitingMessages }>`, `+ stuckSessionEvents?` (app shards), `+ rebalance?: { moved, remaining, rate, paused }` | — | §9, §5.2, §7.2, §11.3 | c6 (c8b for `rebalance`, `aliasedRequests`) |
| 14 | `/api/_ember/auth/users` | opaque cursor; `missingShards?: number[]` | — | §9. The numeric cursor still works at N = 1. | c6 |
| 15 | `ember auth shards status` | CLI | — | §9 | c6 |
| 16 | *behavior* L3 replica source names at N > 1, and the applier's source family | shard 0: `auth`; shard k > 0: `auth:<k>`; a table declaring `source: "auth"` accepts `auth` and `auth:*` (server `replica.ts` `tableOf`, `replicaTablesOf`) | `auth` | One source per org, its home O (§6.5, RA12, RB10). No rename at `enable`. contracts.md note. | c5b |
| 17 | *behavior* DDL at N > 1 | the four org-tier user foreign keys omitted | — | §6.2. Cascade by outbox. | c5 |
| 18 | *behavior* `ember deploy` at N > 1 | warning | — | Profile sync left on `global:main` (D-c16). | c6 |
| 19 | `ember auth shards enable --shards N [--yes]` | CLI, admin feature `auth/shards` | — | §11.2 | c7a (feature), c7b (command) |
| 20 | `ember auth shards rebalance [--rate R] [--abandon-after S]` | CLI; refused while the backfill's `legacyProbe` is on | feed-safe rate; 10 s | §11.3 (Q13) | c8b |
| 21 | *behavior* re-issued session tokens **and session ids** for moved users; the `sessionRekeyed { userId, oldId, newId }` event and its ordering | `Set-Cookie`, `set-auth-token`; the old token and the old session id stay valid as aliases for the session's lifetime; one event per moved session to #235's `session` trigger subscribers. **Ordering contract** (§10.1): for one user, session events arrive in the order they committed on the user's homes, across moves; `sessionRekeyed` follows every event about `oldId` and precedes every event about `newId`; no order across users; at most once per subscriber, by `(userId, sev)`; never parked; **a `sessionsResync { userId, sessions, reason }` replaces events lost to a restore of the app shard or to a gap that outlives 10 minutes**, ordered after every event already delivered and before every later one; `userGone` is a user's last event | — | §11.3.8, §10.1 (RC16, RB3-13, A4-4, A5-1, RB5-2). A client that never adopts the new token keeps working and pays a forward per auth request. An app that stores session ids sees them change, and is told by the event. | c8b |
| 22 | *behavior* `ctx.authCommands` at N > 1 (when #235 lands) | throws `CommandNotRoutable` | — | §10.1 | #235 |
| 23 | *behavior* `EmberAuthClient.request()` (React Native) | adopts `set-auth-token` **only if the answer belongs to the session still signed in** and the token is new: `sentSession && sentSession === this.sessionToken && token !== sentSession`, checked in the same synchronous section as the adoption. Otherwise the token is dropped and the current one kept: a late answer for a signed-out or switched-away session changes nothing. Adopting is a **re-issue of the same session**: it stores the token, keeps the same answer's `set-auth-jwt` bound to the new token (as `establish()` passes `jwt` to `setSession`), or clears the JWT when the answer has none, since the old one names the old `sid`; it fires no identity listener, so `bindEmberAuth` does not re-authenticate sockets or re-run queries. `/admin/impersonate-user` and `/admin/stop-impersonating` keep their `establish()` path. | — | §11.3.8 (RA4, RB2, RB3-10, A5-3, RB5-3). At N = 1 Better Auth's bearer plugin sends `set-auth-token` on every session slide (`plugins/bearer/index.mjs:55-65`) with the same value, which is a no-op; the value changes only after `change-password` with `revokeOtherSessions` (today such a client is signed out, so this is a fix) and multi-session `set-active`. Release note. | c1 |
| 24 | Errors seen by clients at N > 1 (RA19) | HTTP 500 with Better Auth's error shape and a `code`: `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable`, `AuthMisrouted`, `AuthRouteLoop` | — | §3, §4.1, §4.2. Each is a bug or an outage, logged with the shard and the flow. Clients treat them as any 500. | c3a, c4 |
| 25 | *behavior* `databaseHooks` `*.before` at N > 1; the app's send callbacks | `*.before` hooks may run more than once per request, once per transaction re-run. Send callbacks (`sendVerificationEmail`, `sendResetPassword`, OTP, magic link, invitation email) called inside a re-runnable transaction run once, after the run that commits | — | §4.2 (RC17). Documented: external effects belong in `*.after`. | c3b |
| 26 | *behavior* `internal.users.sync` on app shards | drops a row whose `uver` is not newer than the last applied one for that user; keeps delete tombstones 30 days (`_ember_auth_sync`); reconciles a row older than 7 days through `userForSync` | — | §11.3.4 (RB3-18). At N = 1 the rows arrive in order, so nothing is dropped. | c5a |
| 27 | *behavior* Better Auth's `organization` plugin's `membershipKey`, row-id and `incrementOne` clauses | routed by the row's own tag or served on O | — | §4.1, §6.9 (RB8) | c3a |
| 28 | *behavior* the two-factor plugin's trust-device records | the `verification` rows `trust-device-*` whose value is the user's id move with the user | — | §11.3.3 (RC9). A moved 2FA user is not asked for a code again on a trusted device. | c8b |
| 29 | *behavior* session-event and profile-sync deliveries to app shards at N > 1 | never parked: recorded in a per-user inbox before app code runs; session events applied in `sev` order per user, a gap closed by an automatic resync after 10 minutes or after a restore of the app shard (`sessionResyncs` on the status page); profile sync applied newest `uver` first, never waiting for a gap; a failing subscriber delays only that user | — | §5.2, §10.1 (A4-4, RB4-3, A5-1, A5-5, RB5-2, RB5-4). Replicas and other triggers park as today, per target. | c5a (inbox, resync, audit after a restore), c8b (`sev` across moves) |
| 30 | `ember auth events skip <userId> --kind session\|profile [--app-shard S]` | CLI | — | Skips a user's entry whose subscriber keeps throwing, after it is reported (`stuckSessionEvents`, `stuckProfileSync`), recording the skip (§5.2). The last resort: a gap is resynced automatically, never skipped. | c5a |
| 31 | App-shard tables at N > 1 | `_ember_auth_inbox`, `_ember_auth_inbox_hw`, `_ember_auth_sev`, `_ember_auth_sync`, `_ember_auth_resyncs` | — | Internal, `_ember_*`: the Data Browser hides them and the replica machinery ignores them, like every `_ember_*` table (RB5-11). | c5a |

## 16. PLAN decisions changed

Each change lands with the slice that makes it true. This PR adds only a pointer to this note in PLAN §9's list of designs.

| Where | Today | Change | Slice |
|---|---|---|---|
| D8 | "first-party Better Auth running in a dedicated `Auth` DO" | "… in the `Auth` DO, optionally N ≤ 64 Auth shards keyed by the user's home (`ember.shards`, [`auth-sharding.md`](design/auth-sharding.md))" | c6 |
| D16 and §5 (line 175) | "`global:main`, `System` and `Auth` are single DOs" | "… `System` and `Auth` (one DO, or the token's Auth shard when `ember.shards` > 1) …". The JWKS fetch count becomes "per Auth shard seen". The allowlist's `sessionCheck` and `jwksFetch` become "by design" (§12). | c6 |
| §9 Design, "strong uniqueness on email and slug" | from the single DO's SQL `UNIQUE` | "… by SQL `UNIQUE` at N = 1, and by the uniqueness directory (§5 of the note) at N > 1" | c2 (text), c6 (public) |
| §9, rate limiter | per DO | "one counter per key across Auth shards" | c4 |
| §9 measured ceilings | single DO | adds the knee of §1 and "scales with `ember.shards`" once c6's bench measures it | c6 |
| §9, "User profile in the app … via outbox" | profile rows delivered by the Auth outbox as the mutation call, in order | at N > 1, recorded in the app shard's per-user inbox and applied by its runtime, newest `uver` first, never parked, rows not newer dropped (§5.2, §11.3.4, RB5-11) | c5a |
| §22 L3 | one source `auth` | "one source per Auth shard: `auth` for shard 0, `auth:<k>` for the others; a replica table accepts its declared source's family; an org's rows all come from its home" | c5b |
| D4 | fixed classes | unchanged: Auth shards are instances of `Auth` | — |

## 17. Slice plan

Each slice is ≤ ~1,500 non-test lines (tests, models and docs excluded) and leaves `main` releasable. "c7" elsewhere in this note means c7a and c7b together. Nothing is reachable at N > 1 before c6 exposes `ember.shards`. Until then N > 1 exists only behind the internal `EmberAuthSettings.testShards` flag, as (b) did with its test flag.

N = 1 stays the default after c6, and no slice flips a default. Estimates are against code of the same kind: `adapter.ts`, `worker.ts`, `lazy.ts`, `ddl.ts` (428 lines), `auth-outbox.ts` (509), `auth-replicas.ts`, server `replica.ts`. c4 builds per-shard (b) on (b)'s code, which is not merged yet, so its estimate carries (b)'s uncertainty (A21).

Revision 3 split c3 and c5 in two to stay under the cap. Revision 4 adds the work the re-checks of revision 3 found, and splits c8 in two (RC18), which gives 11 PRs. Revision 5 splits c7 in two, which gives 12. Revision 6 moves the app shard's deliveries out of c5a into c5c, with their gap recovery, which gives 13.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **c1. Layout and tags** | `routing.ts` (tag, `shardOf`, keyed `place`, `AUTH_ROUTES` skeleton); shard-aware `authStub` with the location hint; shard index self-check; `_ember_auth_user_meta` with `hv`, and every placement hook reading it; ALS placement and the tagged, pinned `generateId`; the session hook (id and token); `kid`; the API-key suffix wrapping the app's generator; magic-link `generateToken`; the RN client's `request()` adopting `set-auth-token` only for the session still signed in, as a re-issue that keeps the answer's JWT and fires no identity listener (row 23, A5-3, RB5-3); `testShards` flag | `isSessionTokenShape` accepts 33 (row 1). The RN change (row 23) adopts at N = 1 only what the browser adopts from the cookie: a slide's same value is a no-op, and a late answer for another session is dropped. Everything else only under the flag. | ~1,140 (routing helpers and `place` 250, stubs and hint 100, self-check 60, placement, `hv` and generators 360, hooks 100, API-key wrap 40, RN client 100, flag and settings 130) |
| **c2. Directory, reservation and queues** | `_ember_auth_dir`, tombstones, grants, bindings and the commit triggers; `reserve`/`grant`/`confirm(r, owner)`/`cancel`/`release`/`query` with `sentAt` fixed per id; **per-pair queues** that never park (D-c19), used by every later slice; the co-located path; fence-and-cancel at request end; the daily audit sample; `AUTH_BUSY`; the model moved from `docs/spikes` into `packages/auth/test/directory-model/` | DDL only under the flag | ~1,500 (DDL and triggers 350, RPCs with owner 330, per-pair queues 250, queue wiring 150, co-located path 150, request end 100, audit 60, errors 110) |
| **c3a. Adapter router** | the owner rule with row ids, tagged ids of org rows and derived keys (§4.1); the clause classifier (`IN` split, join path, local presence); `Auth.remote` with every adapter operation; a remote write that sets a directory key reserves on the committing shard (§4.2, RB3-3); deferred post-commit writes; hook locality; `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable` | only under the flag | ~1,050 (classifier and owner rule 450, remote RPC 300, remote-write reservation 50, deferral 150, hooks and errors 100) |
| **c3b. Re-run wrapper** | the need recorded in ALS and the signal, with `refAdd` as a need kind (§6.2); rollback for re-run keeping grants; pre-reservation from the body and from lookup misses; ids pinned per (request, transaction index, model, ordinal); the K + 1 bound; the no-RPC-in-transaction assertion; the app's send callbacks deferred to the committing run (RC17); feed rows from remote writes into the reset check | only under the flag | ~980 (wrapper and flag 250, need kinds 40, pre-reservation 200, pinned ids 140, send deferral 120, request end 80, assertion 70, reset rows 80) |
| **c4. Worker routing and per-shard (b)** | the full `AUTH_ROUTES` (Expo proxy included); redirects with body buffering, up to 3 `moved` hops, and the hint cache with eviction; `credentialHash`'s `{ home }`; route cookies and the long-lived home cookie; the probe; routed `consume`; per-shard snapshots, keys, admission and colo keys; per-shard window sizes P = min(16, 256 / N) and the compact isolate index, with auth-refresh §3.3 amended and no wire change (§7.2, A4-3, RB4-5); tagged-`kid` fetch; singleton scenarios at N = 4 | only under the flag | ~1,430 (routes table 400, redirects, `moved` and probe 300, cookies 130, limiter 120, per-shard (b) state 330, fixed sizes and the compact index 150) |
| **c5a. Org tier: refs, copy, versions** | FK omission at N > 1 for new shards; `_ember_auth_refs` with `refAdd` pre-registered by the route and recorded as a need for any other create (§6.2), its tombstones and the 60 s commit rule; the `userDeleted` cascade; `uver`; the member-user copy fed by `uver` | only under the flag | ~970 (DDL 60, `refAdd` RPC, route registration and tombstones 400, cascade 150, copy and feed 280, `uver` 80) |
| **c5c. App-shard deliveries** (revision 6) | the app-side `_ember_auth_sync` check with tombstones and the reconciliation of late rows (`userForSync`); the app shard's per-user inbox for profile sync and session events, never parked (§5.2, A4-4); profile sync applied newest `uver` first (A5-5, RB5-4); `sev` per (user, target) in `_ember_auth_user_sev` with `source` and `pseq`, per-user order, `stuckSessionEvents`, `stuckProfileSync` and `ember auth events skip --kind`; the automatic gap recovery: the 10-minute timer, `sevResync` and `sessionsResync`, `_ember_auth_resyncs` and `sessionResyncs`; the audit after a restore of the app shard (`_ember_auth_inbox_hw`, `sevAudit`); `userGone` and the `_ember_auth_sev` tombstones (A5-1, A5-6, RB5-2, RB5-5) | only under the flag (the sync check drops nothing at N = 1) | ~820 (app-side sync check and reconciliation 310, per-user inbox 150, `sev` numbering, order, kinds and skip 90, resync and its record 120, audit after a restore 90, `userGone` and retention 40, newest-`uver` apply 20) |
| **c5b. Org tier: mirror, endpoints, replicas** | the membership mirror of full org and team rows, re-sent on every change of an output column (A4-7), with 30-day tombstones, and the rewritten reads; `list-user-teams?userId=` routed to that user's home; org endpoints (session read from H, the `auth_org` cookie, accept-invitation deferral) and §6.9's endpoint walk as a test, with response bodies compared at N = 1 and N = 4; the replica source family in server `replica.ts` and codegen; O as single source, H's `user` replica trigger off; SSO homed by email; invitation scatter; org deletion | the family match accepts exactly `auth` when no `auth:<k>` source exists, so N = 1 is unchanged | ~1,260 (full-row mirror and re-send 460, endpoints and the routed `?userId=` 210, source family 120, replicas 200, SSO 100, scatter and deletion 170) |
| **c6. Public option, admin, key ops** | `ember.shards`, `ember.locationHint`, `EMBER_AUTH_PLACE_KEY` and their checks; `defineAuth` refusals; admin listing merge and cursor; dashboard shard picker and warning; rotation fan-out with per-shard answers and `missingShards`; the JWKS union, merged one live key per shard first under #303's budget (A4-6); status per shard; `ember auth shards status`; the profile-sync warning; allowlist re-label; contracts.md "Auth" and "Dashboard"; PLAN D8, D16, §9, §22 edits | the public option, default 1. At 1, every path is today's (tests assert byte-identical DDL and tokens at N = 1). | ~1,250 (options and refusals 200, admin merge 300, dashboard 200, rotation fan-out 200, JWKS union and merge 150, status and CLI 200) |
| **c7a. Enable: live preparation** | `auth/shards` admin feature; precondition scan; step 2 live and incremental (§11.2, RB3-4): the `preparing` triggers with `_ember_auth_moving` and the move's guard on the journal, replica and feed triggers (behind the feed's `triggersCurrent`, no epoch change, §7.2); the throttled, resumable, insert-if-absent backfill of the org-tier tables and user meta (A4-11, RB4-10); the chunked FK rebuild with a capture trigger, the `_s` index names, and the final transaction that collects dependents with #303's `dependents()` (exported for it), drops them, renames the old table to `<t>__ember_old` and the new one to `<t>`, and re-creates them (RC14, CodeRabbit r4830965179, RB5-7, RB5-15); the throttled drain of `<t>__ember_old`; an additive index created on `<t>__ember_new` too while it is `copying` (A5-7, RB5-16); the user cascade triggers (CodeRabbit r4830965233); the per-table rebuild state and `planMigration`'s per-table expectation at boot (A4-1, RB4-2); the downgrade floor and the tables created mid-enable (RB5-8); verify | runs only from the command | ~940 (preconditions 70, `preparing` triggers and guards 180, chunked rebuild and cascade triggers 330, rename and drain of the old table 40, boot states, index names and the copying index 160, downgrade floor and late tables 40, derived-table backfill and cursor 120) |
| **c7b. Enable: directory backfill** | `ember auth shards enable`; the legacy probe for routing and grants; the throttled backfill walker with bindings and `adopt`, and the adopt check of B16; completion; the CLI's one-way guard; the model extended with `adopt` and the legacy probe | the command is new | ~710 (CLI 250, probe 150, walker, adopt and throttle 230, completion and guard 80) |
| **c8a. Rebalance: the move** | freeze (with the epoch bump and the frozen refusals), `moveIn`, handoff, `fwdSet`/`fwdAck`, activate (with the journal promotion), `rehome`, abandon; trigger suppression and the commit-trigger exemption; forwarding on G and on former homes; the directory side: bindings in the snapshot, moved markers, the query answers, the rehome guard and the rehome epoch per binding (A4-2); the per-user waiting table and its replay at activation, abort and handoff (RB4-4); `setShouldSkipSessionRefresh` while frozen (RB4-6); the `legacyProbe` precondition; model R moved into `packages/auth/test/move-model/`, with **its own row in CI's `test` matrix** (≈ 35 minutes serially as measured on the dev laptop: the jobs ≈ 24, the probes ≈ 10, the seeds under 1; so the row runs as three parallel shards of ≈ 10–13 minutes: R13 with its probe, R18 and R14 with R14's probe, and the rest; past AGENTS.md's couple of minutes, RB5-10) | moves run only under the flag | ~1,220 (move steps and abandon 600, frozen refusals 40, journal promotion 50, trigger suppression and exemption 110, forwarding 200, bindings, markers and rehome 160, waiting table 60) |
| **c8b. Rebalance: clients, keys, command** | aliases, `aliasGone` and token re-issue; API-key forwarding by row id and hash, `keyGone` to every former home (RB4-8); trust-device rows; `sessionRekeyed` events, and U's `_ember_auth_user_sev` rows in the snapshot, so T continues U's `sev` and c5c's per-user order holds across moves (CodeRabbit r4830965226, A4-4, RB4-3, RB4-16); U's command dedup rows in the snapshot (CodeRabbit r4830965208); the org-tier state in the snapshot; expiry of forwarding rows, and of moved markers after D's `markerCheck` (CodeRabbit r4830965246); `ember auth shards rebalance` with the feed-safe rate, the pause and the status fields | the command is new | ~910 (aliases and re-issue 200, API keys 80, trust-device 40, re-key events and `sev` in the snapshot 80, command dedup in the snapshot 50, org-tier snapshot 80, expiry and marker checks 90, CLI, rate, pause and status 290) |

Total ≈ **14,200** non-test lines over 13 PRs: c1–c7b ≈ 12,050, c8a–c8b ≈ 2,130, and c1–c3b ≈ 4,670. Revision 5 said ≈ 13,800 over 12 (c1–c7b ≈ 11,570, c8 ≈ 2,220, c1–c3b ≈ 4,650). Revision 6 adds ≈ 390 lines and moves c5a's app-side deliveries (460) and c8b's `sev` order and skip (90) into c5c, since c5a would otherwise pass the cap:
- the gap recovery: the resync, the audit after a restore, `userGone` and profile sync's newest-`uver` apply (c5c, +270; A5-1, A5-5, A5-6, RB5-2, RB5-4, RB5-5);
- the rename and drain of the old table, the index on a `copying` table, the downgrade floor and the tables created mid-enable (c7a, +100; RB5-7, A5-7, RB5-16, RB5-8);
- the RN client's adoption check and re-issue path (c1, +20; A5-3, RB5-3).

Revision 5 added ≈ 460 lines against revision 4's ≈ 13,330 over 11 (c1–c7 ≈ 11,230, c8 ≈ 2,100), and split c7, which would otherwise pass the 1,500-line cap:
- the boot states, `_s` index names and `dependents()` reuse of the rebuild, the insert-if-absent backfill and the feed triggers' guard (c7a, +120; A4-1, RB4-2, A4-11, RB4-10, RB4-5);
- the app shard's per-user inbox (c5a, +150; A4-4, RB4-3);
- the per-user waiting table, the rehome epoch per binding and the slide skip (c8a, +70; RB4-4, A4-2, RB4-6);
- `sev` order through the reorder buffer, its retention and skip, and `keyGone` to every former home (c8b, +50; A4-4, RB4-8);
- the compact isolate index (c4, +30; A4-3), the JWKS merge order (c6, +20; A4-6) and the RN adoption (c1, +20; RB4-15).

Revision 4's ≈ 1,500 added lines against revision 3 were: the directory side of the move, the frozen refusals, API keys by id, trust-device rows, journal promotion, re-key events in `sev` order, command dedup in the snapshot and marker checks (c8, ≈ +600 against revision 3's ≈ 1,500, A4-16); `refAdd` pre-registration and the reconciliation of late sync rows (c5a); the full-row mirror and the routed `list-user-teams?userId=` (c5b, RB3-6); the live, chunked `enable` step 2 with its cascade triggers (c7, RB3-4, RC14); the send deferral and need kinds (c3b, RC17, RC2); the remote-write reservation (c3a, RB3-3); and fixed window sizes saved ≈ 100 lines in c4 (RC4).

**c8 is an owner question** (Q13). If approved, it lands on three conditions: model R, with its directory side and its two-user jobs, passes in its own CI row: every job except R1, which stays unchecked over the 5M-state budget while R1b and R1c check its classes, its 44 seeded bugs each caught by the property it names, and its probes passing (§11.3.6, RB5-10, A5-10); c8a and c8b are reviewed against model R before merge; and c8b's bench run (10k users, ≈ 0.8M rows, §18) shows the per-user rows, S's time, and the forward and renewal costs of §11.3.9.

## 18. Test plan

Remote runs stay inside #283's bench envelope: **≤ ≈ 1M rows written per run** (RB4-1), with the arithmetic below the table. Anything larger is a proposal for #283 (Appendix B).

| Slice | Node | workerd | Model | Bench |
|---|---|---|---|---|
| c1 | tag round-trips; `shardOf` for legacy, tagged and malformed values; `place(·) mod N` consistent for every power of two ≤ 64; generators under the ALS scope and outside it; the session hook sets id and token from `hv`; every placement hook reads `hv`; the API-key wrap of an app generator; the RN client adopts `set-auth-token` only for the session still signed in, as a re-issue that keeps the answer's JWT and fires no identity listener: an account switch with a late slide for the old account, a sign-out with a slide in flight, a move, a same-value slide, two requests across a move (§11.3.8, A5-3); a test that fails when Better Auth adds a `generateId` call outside the adapter; N = 1 tokens and ids byte-identical to today | 33-character tokens verify in `lookupSession`; a misrouted request is refused; the flag off gives today's DDL | — | — |
| c2 | the protocol over N in-process shards on `node:sqlite` with a fault-injecting transport (loss, duplicate, crash, delay, abort): every Better Auth flow that creates a unique key, two racers per key, U1 and U2 asserted after each step; a commit without its own grant refused by the trigger; a profile update leaves the binding alone; the confirm sets the owner; a re-send keeps `sentAt`; per-pair queues: one stuck target does not block another, and nothing parks | N = 4 real Auth DOs: concurrent sign-ups for one email (1 winner); an abort releases at once; a crash between grant and commit (`ctx.abort`), the entry cleared by D's check; the outbox re-sending a confirm | `reservation-model.ts` at §5.4's jobs in CI's `auth` row (clock, owner and re-run jobs included); multi-key creates as a third scenario; the unchecked bounds with partial-order reduction | — |
| c3a | Better Auth's adapter suite (460 tests) unchanged at N = 1, and at N = 2 through the router for the routable tests; the owner rule for every clause the organization plugin issues (§6.9: row ids, `membershipKey`, `incrementOne`), each asserted to its shard; `AuthNotRoutable` for each unlisted scan; accept-invitation and SSO deferral with an injected failure | the OAuth callback on X with a user on H; **an existing email-and-password user homed on H signs in with Google on a new device whose callback runs on X: the account is created on H, with its key reserved by H, and a second sign-in finds it** (RB3-3); IdP-initiated SAML for an existing user homed elsewhere; local presence for a moved user's tagged id | — | — |
| c3b | a re-run of every audited transaction (no duplicated after-commit hook); one test per Better Auth catch site (sign-up's `createUser`, `with-hooks.mjs:207-216`) with a need recorded and the exception swallowed: nothing commits, then the re-run commits; a new OAuth user commits in one run; K remote needs complete in K + 1 runs; pinned ids are equal across runs, per transaction of a request (RB3-11); a send callback (verification email, reset, OTP, magic link, invitation) runs once, from the committing run, and not from a run rolled back for a re-run (RC17) | the grant reset after a remote write; **two shards reserving on each other under load, no stall** | the reservation model's re-run jobs in CI | — |
| c4 | the routing table against Better Auth's endpoint list (a test fails on an unrouted endpoint of an audited plugin, `/expo-authorization-proxy` included); probe ownership with plain, hashed and custom `storeIdentifier` | every endpoint of §3.2 end to end at N = 4 (`examples/files-auth-jobs` with `testShards: 4`); Expo OAuth through the proxy; singleton exact counts at N = 4; isolate memory at N = 64 with full windows; shard 0 at N = 16 with legacy traffic and its 16 pages; the compact index answers what (b)'s index answers on random pages, a filter of 2¹⁹·P bits is read at its own width, and shards with P = 4 and P = 16 serve the same grants; a `moved` chain of 2 hops and the cache eviction | — | local Miniflare (`docs/spikes/local-bench`): sign-up, sign-in and `sensitive` rates at N = 1, 4 and 16, with the limiter on |
| c5a | copy convergence by `uver` under reordered and duplicated deliveries; a profile update between `refAdd` and O's commit; **a user delete racing add-member, accept-invitation and add-team-member** at each interleaving (RA7, RB7, RC2): no member row or copy survives, and a route that fails to register answers before the invitation is accepted; the removed-member-does-not-reappear case; the cascade after a user delete with O down | org create, invite to a new email, sign-up, accept and `get-full-organization` at N = 4 (2 DO calls, asserted); delete a member user | model R's org jobs (R2, R3), run from `docs/spikes` until c8a moves the model | — |
| c5c | the app-side sync check drops an older `uver` and keeps a deleted user deleted; profile rows apply newest `uver` first, with a `shard` function that changes target and with a crash-recovered row that skips versions (RB5-4); a row older than 7 days is reconciled through `userForSync`; the inbox: a subscriber throwing for one user delays only that user's later deliveries, other users' events and profile sync pass, nothing parks (A4-4); a lost inbox row is resynced after the bound, with the resync recorded and no operator step; a stale `sessionsResync` is dropped; `userGone` reaches a receiver that gets no profile sync, and a stray event after the tombstone's expiry resolves to `deleted` (A5-1, A5-6, RB5-2, RB5-5) | **a point-in-time restore of an app shard** (`restore.ts`) to before a user's sign-in and revocation: the audit resyncs that user and the next event applies, with no operator step; a user first seen after the restore point is resynced too (A5-1, RB5-2) | model R's R17, R18 and R19, run from `docs/spikes` until c8a moves the model | — |
| c5b | mirror convergence with tombstones under a duplicated direct send, and after an org or team update; §6.9's endpoint walk at N = 4 with the router's trace; **`/organization/list`, `list-user-teams` and `list-user-teams?userId=<another member>` return the same bodies at N = 1 and N = 4, with app-defined fields** (RB3-6); the source family accepts `auth` and `auth:<k>` and refuses anything else; resync selection by family | replicas reach `org:<id>` from O only, with the user row before or with the member row; a shard-0 org keeps source `auth` with no resync after `enable` | — | `get-full-organization` at 10, 100 and 1,000 members (RA18, RB13) |
| c6 | `defineAuth` refusals; cursor merge with ties on `createdAt`; `missingShards` | rotation fan-out (normal, emergency, secret) with one shard failing; dashboard browser test with the shard picker | — | remote, in the envelope, two runs of ≤ ≈ 0.7M rows each: the full mix at N = 1 and at N = 8, each on 50k seeded users; the `sensitive` rate per shard |
| c7a, c7b | the precondition scan; **the data-preserving rebuild** (row digests equal, foreign keys as expected, **the index set equal to the N > 1 DDL's, with no `__ember_` object or duplicate left**, **the trigger set identical to the one before** plus the cascade triggers (CodeRabbit r4832057497), `team`'s `bdel` included (RC14), the final transaction passing with `legacy_alter_table` off and on, no journal rows, org flows pass; RA8); **the next `migrate()` is a no-op** (its statements leave `sqlite_schema` unchanged, A5-7) at N > 1 after the rebuild and at N = 1 between tables; the old table renamed and drained, the capture trigger not re-created, an index added to a `copying` table, a table created mid-enable, and the downgrade floor (RB5-7, RB5-8, RB5-15, RB5-16); **a schema change deployed mid-rebuild boots**, with tables in every state (A4-1, RB4-2); the backfill never resets a `uver` a trigger raised (A4-11, RB4-10); a user deleted between a table's rebuild and N > 1 leaves no member, team member, invitation or SSO row (CodeRabbit r4830965233); a mirror upsert older than 7 days reconciled from O (CodeRabbit r4830965196); step 2 resumed after a crash at every batch, with writes racing it; the boot never runs step 2 (RB3-4); backfill ordering against concurrent email changes and deletes on shard 0; the B16 interleaving; the throttle | enable on a populated N = 1 deployment (10k users); legacy users sign in and reset passwords **during** the backfill; legacy and new users sign in after it; legacy tokens keep working | the model extended with an initial row and no entry, `adopt`, the adopt check and the legacy probe, with seeded bugs (adopt overtaking a release, a probe skipped on routing) | remote, in the envelope: `enable --shards 8` of 30k seeded users (≈ 0.84M rows), time, rows written and shard 0's DO time |
| c8a, c8b | the move steps with a crash between each; trigger suppression (no sync, replica or cascade row for a move) and the commit triggers accepting `moveIn`; forwarding after 1, 2 and 3 moves, by id, old token, API key id and hash, and email; a rival's sign-up with a moving user's email at every step answers `USER_ALREADY_EXISTS`; sign-in while frozen answers `AUTH_BUSY`; aliases for cookie, bearer and RN clients that never adopt the new token, across the session's sliding expiry; a JWT with an old `sid`, and an API-key JWT's `sensitive` check; 2FA trust survives; one `sessionRekeyed` event per session, delivered after S's earlier session events with S's queue held back; a command re-sent after a move with its first answer lost applies once; another user's messages pass a user's waiting ones on a shared pair; a key released, re-taken by another user who moves, keeps that user's rehomes (A4-2); `keyGone` reaches every former home; a moved marker kept while D's rehome is held back, dropped after it; abandon before and refusal after the handoff | rebalance 10k legacy and misplaced users while they sign in, refresh, change email, revoke and are deleted; nobody is signed out; the org tier follows; the app's `users` table sees no create or delete | **model R** (`move-model.ts`, §11.3.6) in **its own CI row** (RB5-10): every job except R1 (unchecked over the budget, its classes in R1b and R1c), its 44 seeded bugs and its probes | remote, in the envelope: on c7's environment, rebalance 10k of its users (≈ 0.8M rows) at the feed-safe rate: time, rows written, S's DO time and feed window |

**The envelope's arithmetic** (RB4-1). Rows written, with index entries, as §11.3.9 counts them:
- **Seeding** a user with one session and one account writes ≈ 9 rows (user, account, session, meta, their indexes; at N > 1 the directory entry and binding).
- **Q14's per-operation run, before c1** (N = 1, (b) and the limiter on): seed 10k users (≈ 0.09M), measure the five operations and C (≈ 0.15M rows of traffic: a sign-in writes ≈ 4, a `/get-session` or `sensitive` check ≈ 1 through the limiter), grow to 50k (≈ 0.36M), measure again (≈ 0.15M): **≈ 0.75M**. Its numbers may confirm (i), never choose (ii) (Q2, Q14, A5-2).
- **c6's mix**, one run per N: 50k users (≈ 0.45M) and ≈ 0.25M rows of traffic: **≈ 0.7M** each.
- **c7's `enable`**: ≈ 19 rows per user (§11.2: ≈ 8 for the backfill and its queues, ≈ 2 for step 2, their index entries and the receivers' dedup rows). 30k users: ≈ 0.27M seeded + ≈ 0.57M: **≈ 0.84M**.
- **c8's rebalance**: ≈ 80 rows per user (§11.3.9). 10k of c7's users: **≈ 0.8M**.

Larger runs (1M users and more, N = 64 at its ceiling, the real-gap drain at N = 32) are proposals for #283, written in its terms in Appendix B. None is part of any slice.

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
- **Moving legacy organizations off shard 0** (§11.3.7, Q11): a replica-source handover with a resync per org, refs rewritten on every member's home, and forwarding for the org's tagged ids. It needs its own model, like model R. It is needed when a B2B app's launches exceed shard 0's legacy-org ceiling, and it joins #250's exit for B2B apps if c5b measures a launch's org calls above ≈ 1.5 ms.
- **(b)'s model with per-feed sizes** (§7.2): c4's review runs `packages/auth/test/refresh-model/` with shard k > 0's sizes once it is in the repository.
- **`/get-session` in the Worker** (auth-refresh's follow-up, Q12). It is the cheapest lever on the N = 1 knee (§1), and it helps at any N.
- **Partial-order reduction in the checker**, to close the reservation model's unchecked bounds (§5.4).
- **Refresh coverage in the Worker past N = 16** (A4-3): a smaller per-row index, or isolate memory beyond ≈ 33 MB (§7.2).
- **Best-effort API-key `lastRequest` and `requestCount` while frozen**, instead of `AUTH_BUSY` (A4-8), if users of API keys ask for it.

## 20. Tensions found in #217, #235, #243, #250 and auth-refresh.md

1. **D-b22 budgets the whole DO for refresh work.** It gives the ≈ 390/s ceiling to reconfirmations (240/s) plus a rollout (150/s). That leaves nothing for sign-ins, `sensitive` checks, feed reads or the limiter on the same DO. Its "≈ 20M supported" therefore holds only with near-zero sign-in traffic. §1 states the combined budget. Suggested fix: auth-refresh's D-b22 text should say that its budget excludes sign-ins and `sensitive` checks.
2. **auth-refresh §4.3 assumes one DO.** Secret-rotation confirmation (`wrappedUnder`) and the emergency rotation do. At N > 1 they must fan out and confirm every shard (§7.3).
3. **auth-refresh §5.1's grant reset reads only the executing DO's feed.** A write that lands on another shard is invisible to it. Remote writes must return their feed rows (§7.2).
4. **auth-refresh §3.3's window, filter and spill cap are per DO.** 16 pages and 1 MiB per snapshot do not scale to N snapshots per isolate. Shard 0 keeps them, each shard k > 0 gets P = min(16, 256 / N) pages in a compact isolate index, a size changes only with the epoch, and N is capped at 64 (§7.2, RB3-15, A4-3). c4 amends auth-refresh §3.3. Coverage grows N-fold only up to N = 16 (Q2).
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
13. **The Auth outbox is one FIFO across targets and parks a row after 10 attempts** (`auth-outbox.ts:35-38,177-180,358`). Protocol messages need per-pair queues that never park (§5.2, D-c19, RA15), and no user's message may wait at a queue head. Session events and profile sync to app shards must not park either (§5.2, A4-4, RB4-3, RB4-4).
14. **Ember's React Native client adopts `set-auth-token` only at sign-in and sign-up** (`packages/react-native/src/auth.ts:212-224`; `request()` reads only `set-auth-jwt`, 203-204). Any server-side token re-issue needs `request()` to adopt it, **only if the answer's session is still the signed-in one** (`sentSession && sentSession === this.sessionToken && token !== sentSession`), as a re-issue that keeps the same answer's JWT bound to the new token and fires no identity listener (§15 row 23, §11.3.8, RA4, RB2, A5-3, RB5-3). Better Auth's bearer plugin sends `set-auth-token` on every session slide at N = 1 too, with the same value, which must be a no-op (A5-12). Adopting first through `setSession` would drop the JWT (`setSession` clears `this.jwt`, and the `sentSession` check then fails) and re-run every query; adopting from any answer would let a late answer for a signed-out or switched-away session take over (A5-3).
15. **`/get-session` is still a DO call under (b)**, at every app launch, and #283(A) measures sign-ins only. The N = 1 decision needs the full mix (§1, Q2, RB9).
16. **The organization plugin issues row-id and derived-key clauses** (`membershipKey`, `incrementOne`), which an owner rule on placement fields alone cannot route (§4.1, §6.9, RB8).
17. **(b)'s feed triggers have no move guard, and (b)'s isolate index holds ≈ 375 KB per page.** c7 adds the guard behind the feed's `triggersCurrent`, with no new epoch, and c4 the compact index. Neither changes (b)'s wire format, so b2 needs no version field (§7.2, RB4-5, A4-10).
18. **#303's JWKS budget of 4,800 bytes holds ≈ 36 keys.** Past N ≈ 32 (≈ 16 with retired keys) some shards' keys are fetched by `kid` (§7.1, A4-6).

## 21. Decisions for the owner

| # | Question | Recommendation | Reason |
|---|---|---|---|
| Q1 | **Go or no-go** on this design (c1–c7), and what an existing app gets without the rebalance. | **Go on c1–c7.** Whether to build c8 is Q13, and when to start c1 is Q14.<br><br>**What an existing app gets from c1–c7 alone**: `enable` spreads **new** users over N shards, after a throttled live backfill that runs at half of shard 0's off-peak spare time. Its duration is indexed by the sessions on shard 0 (§11.2, §11.3.9; A4-9), for one and two sessions per user:<br>• 1M sessions: ≈ 28 min, or ≈ 14 min;<br>• 10M: ≈ 8.3 h or ≈ 4.1 h, one night either way;<br>• 20M: ≈ 95 h (12 nights) for 20M users, or ≈ 47 h (6 nights) for 10M users with two sessions each; with `/get-session` in the Worker (Q12), ≈ 33 h (4 nights) or ≈ 16 h (2 nights). Above ≈ 20M sessions, shard 0 has no off-peak spare time left without Q12.<br><br>Existing users stay on shard 0, so its morning burst does not shrink until users churn. That costs ≈ $21 per million users, once (≈ 19 rows per user with index entries and the receivers' dedup rows, plus DO requests; §11.2, RB5-6). | With launches counted, one DO is over its budget at the #217 target at any peak (§1). c1–c7 give new apps and new users the N-fold ceilings. The relief for existing users is c8, which is now its own question (Q13). Revision 3's ≈ 40 min and ≈ 2 nights at 20M used a shard 0 at 10M sessions for every population (RC6). Revision 4 indexed them by users at one session each (A4-9). |
| Q2 | **Scope versus #250.** Its exit criterion: "Auth throughput (sign-in, sign-up, JWT refresh, `sensitive` checks) scales with the number of auth shards, re-measured and published". (b) alone does not meet it. | **(i) Implement (c) inside #250**, unless **B1's** measurement at 1M users meets the budget below. Only then take (ii).<br><br>**Which numbers may decide** (A5-2, RB5-1). The rule is one-sided. Q14's envelope run (10k and 50k users) may **confirm (i)**: if its numbers already put B over C / 2, larger tables only make it worse, since a bigger working set can only raise t_gs and t_se. It may **not choose (ii)**: both its sizes are small enough for the DO's page cache, so their agreement says nothing about 10M sessions, and a small table can only make the operations look cheaper. Choosing (ii) needs B1 (Appendix B: 1M users at N = 1, ≈ $11). So the envelope run ends in (i), or in "(ii) needs B1", and B1 decides between them.<br><br>**The switch rule, as a full-mix budget** (RB9). B1 measures at N = 1, with (b) and the limiter on:<br>• the DO time of `/get-session`, a sign-in, a sign-up, a `sensitive` check and a DO-path refresh (t_gs, t_si, t_su, t_se, t_r);<br>• one DO's capacity C, in DO-s/s.<br>Take (ii) only if, at the #217 target and a peak factor f = 4, B = 116 · t_r + 0.02 + f · (116 · t_gs + 11.6 · t_si + 1.2 · t_su + 116 · t_se) ≤ C / 2. f = 4 is an assumption the owner may change. With `/get-session` in the Worker, t_gs is the limiter's `consume` alone.<br><br>**The margin** (RC5, RB3-5, RC11). With every estimate scaled by k (k = 1 is this note's estimate):<br>• without Q12, B = 0.02 + 2.21·k, so (ii) wins only if the costs are ≈ 4.6× lower than estimated;<br>• **with Q12 first, as scheduled**, B = 0.02 + 1.02·k ≈ 1.04 at k = 1, so (ii) wins if the costs are only **≈ 2.1× lower**. If the limiter were also dropped for `/get-session`, ≈ 1.8×;<br>• at f = 2 with Q12, B ≈ 0.68, and (ii) wins at ≈ 1.4× lower.<br>Revision 3 said "about 4× lower", which holds only without Q12. **The recommendation is unchanged at the thinner margin**: at the estimates, f = 4 needs about twice one DO's half-budget even with Q12. But the margin is thin enough that B1's numbers can flip it, which is why Q14 recommends measuring before c1 and authorizing B1 in the same week.<br><br>**(i) In #250.** Order: (b)'s slices, `/get-session` in the Worker (Q12), the measurements of Q14, then c1–c7 (≈ 12,050 lines, 11 PRs) and, if Q13 approves it, c8a–c8b (≈ 2,130 lines, 2 PRs). "Re-measured and published" means:<br>• local Miniflare rates at N = 1, 4 and 16 (c4);<br>• remote runs in the envelope, each ≤ ≈ 1M rows written (§18, RB4-1): the full mix at N = 1 and N = 8 on 50k users each (c6), the `enable` of 30k users (c7) and, with c8, the rebalance of 10k of them;<br>• the results in `docs/PERFORMANCE.md` and PLAN §9.<br>Runs at 1M users and beyond are a #283 proposal (Appendix B).<br><br>**Refresh in the Worker past N = 16** (A4-3, A5-4). The windows' total coverage grows N-fold up to N = 16, to ≈ 9.5× the #217 target at an 8× peak with 600 s of cover (≈ 38× at 2×). N = 16 is a memory-budget choice, not a hard limit: ≈ 33 MB of isolate memory; at 64 MB the knee is N = 32 (§7.2). Past it, refreshes still find their grant in the window up to ≈ 21× the target (the window covers the ≈ 270 s cadence), and beyond that the spill filter still serves ≈ 78 % of them in the Worker; the rest go to the DO path, which scales with N at ≈ 7× the cost. Two ways to state it under (i):<br>• **reword criterion 1**: "… scales with the number of auth shards, JWT refresh in the Worker up to 16 shards; re-measured and published";<br>• **keep criterion 1 as written, and record refresh's Worker ceiling past N = 16 in `docs/PERFORMANCE.md` as a measured limit**, with c4's isolate-memory measurement at N = 64.<br>**Recommendation: keep the criterion and record the ceiling.** The criterion is about scaling with shards, which refresh still does past N = 16 through the spill filter and the DO path, and the ceiling sits beyond any load this note sizes for: without Q12 the DOs saturate first at every N ≤ 32 anyway. Reviewer A prefers the same. #217 closes with c7, or with c8b if Q13 approves it. The allowlist's `sessionCheck` and `jwksFetch` are re-labelled "by design" (§12).<br><br>**The ongoing costs of (i)** (RA16):<br>• the feed reads, ≈ $43 per shard per month at the target (§13);<br>• a permanent second code path, behind `ember.shards`;<br>• the migration commands, which existing apps must run.<br><br>**(ii) Amend.** The criterion becomes "JWT refresh scales in the Worker; the Auth tier's remaining ceilings are measured at N = 1 (#283) and published". "Scales with the number of auth shards" moves to a "Hyperscale 1" epic with (c). #217 closes with (b) plus this note, and the allowlist entries are re-labelled the same way. | With the full mix, one DO saturates at a peak factor of ≈ 1.4 at the target (§1), or ≈ 3.8 with Q12, so the conclusion does not rest on the peak factor alone (RA16). Revision 2's switch rule measured sign-ins alone, which could have chosen (ii) while launches alone saturate the DO (RB9). Revision 5's rule let the envelope's small tables choose (ii), the direction a small table biases (A5-2, RB5-1). |
| Q3 | **PLAN changes** (§16): D8, D16 and §5, §9 uniqueness, §9 rate limiter, §9 ceilings, §9 profile sync through the app shard's inbox at N > 1 (RB5-11), §22 L3. | Accept, each landing with its slice. | Each change only describes what the slice makes true. D4 is unchanged. |
| Q4 | **Migration** for existing deployments (§11): one-way `enable` with a throttled live backfill, and, if Q13 approves c8, `rebalance` with the model-checked move. | Accept `enable` as an opt-in command. Recommend that new environments start at N > 1 when their expected full mix at peak is over half of one DO. With daily launches and an assumed 4× peak, that is above ≈ 2M sessions (§1). Recommend that an existing app run `enable` before ≈ 15M sessions on shard 0, or after Q12. | `enable` is cheap (≈ $21 per million users, §11.2, RB5-6) and spreads every new user. Its duration grows faster than the sessions on shard 0, because shard 0's spare time shrinks as they grow (§11.3.9, A4-9): at 20M sessions it takes ≈ 95 h with one session per user and ≈ 47 h with two, and above ≈ 20M there is no off-peak spare time without Q12. |
| Q5 | **N ≤ 64, and N → N' refused** in v1. | Accept, with its two ceilings. | With P = min(16, 256 / N) and the compact index, isolate memory stays ≤ ≈ 33 MB at N = 64, whatever the load (§7.2), and 64 shards give ≈ 7,900 sign-ins/s at 10M sessions. Two things stop growing before N = 64 (A4-3, A4-6, A5-4):<br>• **refresh coverage in the Worker** grows N-fold up to N = 16 and is flat beyond, at ≈ 9.5× the #217 target at an 8× peak with 600 s of cover; refreshes stay in the Worker up to ≈ 21×, then ≈ 78 % of them through the spill filter (Q2, §7.2). N = 16 is the ≈ 33 MB memory budget's knee; 64 MB would move it to N = 32;<br>• **#303's 4,800-byte JWKS budget** holds ≈ 36 keys, so past N ≈ 32 (≈ 16 with retired keys) some shards' keys are fetched by `kid`, once per cold isolate per key (§7.1).<br>Neither is a failure: past each, the cost is DO-path refreshes or one key fetch per cold isolate.<br>A split reuses the move protocol, but needs its own plan. |
| Q6 | **Plugins refused at N > 1** (D-c10): SCIM, `oauthProvider`/`oidcProvider`/`mcp`, `deviceAuthorization`, `oauthProxy`, `oauthPopup`, unaudited ids, a custom `generateId`, a custom anonymous `generateRandomEmail`. | Accept, with the follow-ups in §19. | A clear refusal at config time beats a runtime failure. N = 1 is unaffected. |
| Q7 | **Public API beyond #217** (§15):<br>• `ember.shards` and `ember.locationHint`;<br>• `AUTH_BUSY` and the five 500 codes;<br>• the three cookies (`auth_home` long-lived);<br>• `EMBER_AUTH_PLACE_KEY`;<br>• the CLI commands `ember auth shards status`, `ember auth shards enable` and `ember auth shards rebalance` (CodeRabbit r4830239367);<br>• per-shard status, rotation and users fields;<br>• the replica source family (`auth`, `auth:<k>`);<br>• token re-issue with aliases, and the `sessionRekeyed` event;<br>• the RN client's `request()` adopting `set-auth-token` only for the session still signed in, as a re-issue that keeps the answer's JWT (row 23, A5-3);<br>• `*.before` hooks re-running, and send callbacks deferred to the committing run;<br>• the app-side `uver` check;<br>• **API-key requests answer `AUTH_BUSY` while their user is frozen**, since verifying a key writes to it (A4-8);<br>• **the ordering contract of session events** (§10.1, §15 row 21): per user, in home commit order across moves; `sessionRekeyed` after every event about `oldId` and before every event about `newId`; no order across users; at most once per subscriber, by `(userId, sev)`; never parked; **a `sessionsResync` in place of events lost to a restore of the app shard or to a gap that outlives 10 minutes** (A5-1, RB5-2); `userGone` last;<br>• profile sync applied newest `uver` first (A5-5);<br>• `sessionResyncs`, `stuckSessionEvents`, `stuckProfileSync` and `ember auth events skip --kind` (§5.2). | Accept. Keep `ember.authRoutes` out of v1. | Each is needed to run, migrate or observe N > 1. The escape hatch for unaudited plugins can wait for a user who needs one. |
| Q8 | **Feed-read cost × N** (§13): ≈ $43 per shard per month at the #217 target. | Accept, and document "choose N from load, not sessions". | It is ≈ 5 % of the Worker request bill at that scale and buys a ceiling N times higher. |
| Q9 | **#235 and #243 adjustments** (§10): per-target ordering, create targets, bounded waits for cross-target references, `CommandNotRoutable` (recommended as a warning at N = 1 too), authorization by the member row on O, the `sessionRekeyed` event for session triggers, and the pre-warm limit in the Worker. **Which deliveries to app shards never park** (A4-4, RB4-3): session events (`sessionRekeyed` included) and profile sync, which go through a per-user inbox on the app shard, so a failing subscriber delays only that user. Session events apply in `sev` order, and a gap closes automatically by a resync from the user's home after 10 minutes or after a restore of the app shard (A5-1, RB5-2). Profile sync applies the newest `uver` and never waits for a gap (A5-5). Replicas and the other #235 triggers park as today, per target (§5.2). | Accept. Post them as comments on #235 and #243, the resync case and `sessionsResync` included. | Both issues stay implementable. Adopting the rules before (c) avoids breaking apps later. |
| Q10 | **Profile sync at N > 1** (D-c16): warn when it targets `global:main`, or default it to a per-user shard. | Warn in v1. Revisit the default once #283 measures the sign-up rate that `global:main` sustains. | Changing the default moves app data (the `users` table) between shards, which is the app's decision. **The inbox's cost there** (A5-11): each profile row costs the target one more transaction, which records and acknowledges it before the runtime applies it, ≈ 0.1 ms of DO time (an estimate: one small insert, and its delete when applied) at the sign-up and profile-update rate. On `global:main`, the app's hottest shard, that is the warning's main reason. |
| Q11 | **Legacy organizations stay on shard 0 in v1** (§11.3.7, RA10). The rebalance moves users, not orgs. | Accept for v1, with a trigger: **if c5b measures the org calls of one launch of the B2B example above ≈ 1.5 ms, the org move becomes part of #250's exit for B2B apps** rather than a follow-up. | After the rebalance, a legacy B2B app keeps every launch's org calls on shard 0. At f = 4 it stays saturated if they cost more than ≈ 0.9 ms at N = 4, ≈ 1.8 ms at N = 16 and ≈ 2.0 ms at N = 64 (RC7, RB3-14). `get-full-organization` alone is estimated at 1–3 ms, and apps often make more than one org call per launch. At f = 2 the bound is ≈ 2.9–4.1 ms. It is the same load shard 0 carries today, without the rest. New orgs spread from `enable`.<br>An org move needs a replica-source handover with a resync per org, every member's refs rewritten, and forwarding for every tagged org-scoped id: ≈ 1,200 more lines and its own model. |
| Q12 | **`/get-session` in the Worker** (auth-refresh's follow-up) **before (c)**, keeping the limiter's `consume`. | Schedule it in #250 ahead of c1. | It is the cheapest lever on the N = 1 knee: at the target it moves one DO's saturation from f ≈ 1.4 to f ≈ 3.8 (§1). The limiter's call stays, since dropping it would change behaviour (RC11). It also cuts every shard's load at N > 1, and it doubles the migration's spare time at 20M sessions (§11.3.9). It does not replace (c): at f = 4 the target is at the edge of one DO, and at f = 8 it needs N = 2. |
| Q13 | **Build c8, the rebalance?** (new in revision 4). | **Yes, on its gate.** Build c8a and c8b after c7, approved only if: model R with its directory side and its two-user jobs passes in its own CI row (every job except R1, which stays unchecked over the budget while R1b and R1c check its classes; its 44 seeded bugs; its probes; §11.3.6, RB5-10, A5-10); c8a and c8b are reviewed against model R; and c8b's bench run in the envelope (10k users, ≈ 0.8M rows, §18) confirms the per-user costs. | **With c8**, an existing app's users spread too: §1's N-fold ceilings hold for its whole population's sign-ins, sessions, refreshes and `sensitive` checks, with the legacy-org exception of Q11. Nobody is signed out. User ids do not change; session ids do, with the old ones kept as aliases and a `sessionRekeyed` event (§11.3.9). **Without c8**, an existing app gets only Q1's relief for new users, and its legacy users keep saturating shard 0.<br>**Cost**: ≈ $75–80 per million users in rows and ≈ $1.20 in DO requests, once, at one session per user (+ ≈ $10 per million for each extra session per user); ≈ 2,130 lines in two PRs.<br>**Duration**, off-peak, by sessions on shard 0 (§11.3.9, A4-9): with one session per user, ≈ 2.8 h at 1M sessions, ≈ 28 h (3.5 nights) at 10M, ≈ 73 h (9 nights) at 20M, or ≈ 58 h (7 nights) with Q12; with two per user, ≈ 14 h (1.5 nights) at 10M and ≈ 40 h (5 nights) at 20M, ≈ 30 h (4 nights) with Q12.<br>**Its risk**: it is the slice whose numbers moved in every revision, and the one that touches every existing user. The protocol is model-checked, including the directory side, sign-in while frozen and API keys (RC1, RB3-1, RB3-2, RC3), and, in revision 5, a rival who moves and a third user (A4-2) and two users on shared queues (RB4-3, RB4-4), and, in revision 6, lost session events and a restore of the app shard (A5-1, RB5-2); its bounds and what it does not cover are listed (§11.3.6). Review A's re-check asked for this to be the owner's call, and the reviewer brief agreed. |
| Q14 | **Sequencing against #283** (new in revision 4): start c1 now, or measure first? | **Measure first**, for about a week of bench work, then start c1. **Authorize B1 (≈ $11, Appendix B) in the same week**, since only B1 can choose (ii) (A5-2, RB5-1). | **What can be measured before c1, inside the envelope** (RB4-1): the per-operation DO times at N = 1 with (b) and the limiter on (t_gs, t_si, t_su, t_se, t_r) and one DO's capacity C, locally on Miniflare and in one remote run on `ember-bench-*` of ≈ 0.75M rows written: seed 10k users (≈ 9 rows each, ≈ 0.09M), measure (≈ 0.15M rows of traffic), grow to 50k (≈ 0.36M), measure again (≈ 0.15M) (§18).<br>**What the envelope run can decide** (A5-2, RB5-1). The run reports each operation at 10k and at 50k users. Both sizes are small enough for the DO's page cache, so their agreement says nothing about 10M sessions, and a small table can only make an operation look cheaper. So the rule is one-sided: if the envelope's numbers put B over C / 2, they **confirm (i)**; otherwise they decide nothing, and (ii) needs B1's numbers at 1M users (Appendix B). Revision 5's rule let a flat slope between 10k and 50k choose (ii), and revision 4's "per-operation costs depend little on table size" is withdrawn.<br>**What the week buys** (A5-13): a decision on (i) for sure, or the knowledge that (ii) needs B1, before c1 starts. "About a week" is a schedule estimate, not a measured cost.<br>**What only #283 can measure:** 1M users and more (B1–B4), and the spread over colos (Appendix B). **The peak factor f is not one of them** (RB5-9): a synthetic bench chooses f, it does not measure it. f = 4 stays the owner's assumption, unless production telemetry measures it, for instance a launch-rate histogram (launches per minute against the daily mean) from an existing Ember app.<br>**Measure first**: Q2's margin with Q12 is only ≈ 2.1×, so a week of measurement, with B1, can save ≈ 4,670 lines (c1–c3b) if B1 shows (ii). The cost is a week's delay. The envelope's run needs no #283 authorization; B1 needs #283's, which is why it should be asked for in the same week.<br>**Start c1 now**: c1 (≈ 1,100 lines) is useful at any N, since its RN `request()` change lets shipped clients adopt re-issued tokens, and it needs a long lead time before c8. It is the alternative if the owner prefers not to wait. Neither order affects correctness. |

### Known open points

Revision 6 is the last before the owner's decision; there is no further re-check round. These stay open, each with its effect on the decision:
- **Q2's (i)/(ii) cannot be settled before B1.** The envelope run can only confirm (i), and B1 (1M users, ≈ $11) is the only run that can choose (ii). Effect: approving Q14 means approving B1 in the same week, or accepting (i) on the estimates.
- **The peak factor f is an assumption** (f = 4 in Q2's budget; RB5-9). Effect: the knee (f ≈ 1.4, ≈ 3.8 with Q12) and Q2's margin move with it; #283 cannot measure it.
- **The costs and durations are estimates** until c4–c8b measure them: the inbox's ≈ 0.1 ms per delivery (Q10), `enable`'s ≈ $21 and the rebalance's ≈ $75–80 per million users, the backfill's and the move's hours. Effect: Q1's and Q13's numbers can move; none of them changes a recommendation unless off by ≈ 2×.
- **Model R's R1 stays unchecked at its full bounds** (over the 5M-state budget); R1b and R1c check its classes apart, and commands with session events are checked apart (R11, R13). Effect on Q13 only: c8's gate is every job except R1.
- **Model R leaves some of §10.1's recovery argued, not modeled**: the app shard's inbox as a table, the audit's selection by queue sequence, and a lost event with no later event (seen at U's next event). Effect on c5c's tests, not on the design's go/no-go.
- **A message for V is checked on some pairs only** (§11.3.6); the pairs from a former home to G and from O to B and C follow the same waiting-table rule, unchecked there. Effect on Q13's review of c8a only.

## Appendix A. Review resolutions

One row per finding. On revision 1 (head 5213b68d): review A (A1–A21, A-N1–A-N7), review B (B1–B23), CodeRabbit review 6223231041 (7 threads) and freecorps-review (19 comments). On revision 2 (head f1d5116e): re-check A (RA1–RA20), re-check B (RB1–RB17) and CodeRabbit's two follow-ups. On revision 3 (head 397fcc4d): re-check A (RC1–RC23), re-check B (RB3-1–RB3-18), CodeRabbit's ten findings and Mira's review of Appendix A, at the end. Rows of earlier rounds give revision 4's figures where a figure has changed since, and mark the old ones withdrawn. "Fixed" means the note or the model now does what the finding asks. "Partly" means part of it remains, as stated. "Answered" means the note explains why the finding does not apply.

### Review A

| ID | Finding | Resolution | Where |
|---|---|---|---|
| A1 | Request ids and grants roll back with the transaction, so an id is reused and U2, then U1, break | Fixed. Ids are random 128-bit values drawn in memory. Grants are written outside any transaction, and the reserve happens before the transaction. An abort fences and cancels. The seeded bug `reservation-in-transaction` reproduces A's counterexample, which fails on the old protocol and passes on the new one (A's variant run unchanged). | D-c4, §4.2, §5.1, §5.2, §5.4 |
| A2 | Cross-shard foreign keys fail on insert, and dropping them loses the cascade | Fixed. At N > 1 the DDL omits exactly four references. An outboxed `userDeleted` fan-out to every shard in `_ember_auth_refs` replaces the cascade. The member-user copy is deleted in the same apply, so `"User not found for member"` cannot happen. | §6.2, §11.2 |
| A3 | Legacy users stay on shard 0, so an existing app gets no relief | Partly. `rebalance` moves every user to its email's shard with a model-checked protocol (model R). It keeps ids, re-keys sessions with aliases, and signs nobody out. The figures, at one session per user (σ = 1): ≈ $75–80 per million users in rows plus ≈ $1.20 in DO requests, and, indexed by sessions on shard 0 since revision 5, ≈ 3.5 nights at 10M sessions and ≈ 9 at 20M (≈ 1.5 and ≈ 5 with two sessions per user, §11.3.9, RB5-18). Revision 2's ≈ $17 and ≈ 11 h and revision 3's ≈ $80–90 and ≈ 3–4 nights are withdrawn (RA11, RB11, RC6). Whether to build it is now Q13. Legacy orgs stay on shard 0 (Q11, RA10). | D-c11, §11.3, Q1, Q11, Q13 |
| A4 | Moving (c) out of #250 contradicts its exit criterion; the allowlist entries cannot be removed | Fixed. Q2 gives options (i) and (ii) and recommends (i) with the numbers. `sessionCheck` and `jwksFetch` are re-labelled "by design" by c6. | D-c12, D-c13, §12, §20.11, Q2 |
| A5 | `IN` reads and member→user joins span homes, and `get-full-organization` becomes a scatter | Fixed. The member-user copy on O serves both, so `get-full-organization` costs 2 DO calls at any m and N. The call counts are corrected. | §3.2, §4.1, §6.3 |
| A6 | Remote calls inside a transaction hold the shard and can deadlock | Fixed. No cross-shard call is made while a transaction is open. Pre-reservation and prefetch, with re-runs on a miss, replace them. Deadlock is impossible, and a workerd test covers two shards reserving on each other. The knee is recomputed. | D-c6, §1, §4.2, §14 |
| A7 | `/expo-authorization-proxy` is not routed | Fixed. It is probed by `state` and sets the flow cookie, so the callback needs no second probe. | §3.1, §3.2, §8, §18 c4 |
| A8 | SSO and "org at the creator's home" put a tenant on one shard | Fixed. SSO users are homed by email, and only org rows live on O. IdP-initiated first sign-ins land on O until the rebalance. The per-tenant ceiling is stated. | D-c3, §2.3, §6.6 |
| A9 | `ver` is undefined; a version bumped by updates frees a held key | Fixed. `ver` is replaced by the binding id, the acquiring request's id, kept in a home-side binding table that profile updates never touch. Seeded as `binding-bumped-by-update`. | §5.1, §5.2, §5.4 |
| A10 | The checked bounds leave out duplicate × re-create × retry in `remote` | Partly (RA20). The class is checked on one home (`remote 2/0/2`, with duplicates and with all faults) with symmetry reduction. With a competitor, `remote 2/1/2 dup`, `remote 2/2/1 dup` and `S_BOUNDS` exceed 5M states and remain unchecked at these bounds; none was widened. | §5.4, model `JOBS` |
| A11 | #235 authorizes through the non-authoritative mirror | Fixed. The member row on O, read by tag, authorizes. If O is down, the command waits. | §10.1 |
| A12 | Isolate memory holds only in steady state; the floors break at large N | Fixed. N ≤ 64. Each shard's window, filter and spill cap have a fixed size chosen from N: shard 0 keeps 16 pages, and shard k > 0 gets P pages. Revision 5 sets P = min(16, 256 / N) with a compact isolate index: ≈ 33 MB at N = 64, whatever the load, with coverage growing N-fold up to N = 16 (A4-3). Revision 4's P (8 at N = 4, 2 at N = 16, 1 at N = 64) gave ≈ 35 MB. Revision 2's 1/N sizing (≈ 25 MB) starved shard 0 (RA2), and revision 3's sizing by load (≈ 47 MB at an 8× peak) changed sizes under (b)'s caches (RC4). Both are withdrawn. | D-c15, §7.2 |
| A13 | `/verify-email` routing and the `/change-email` reservation are aimed at the wrong place | Fixed. Routing is by the JWT's `userId` tag. The new email is reserved where the update commits. | §3.1 rule 3, §3.2 |
| A14 | A multi-key abort leaves pending entries, so retries see "already exists" for 30 s | Fixed. An abort fences and cancels every grant, and a request that ends with unused grants does the same. | §5.2 step 4 |
| A15 | `/passkey/generate-authenticate-options` always starts on shard 0 | Fixed. It starts on the home hint or a random shard, and sets the flow cookie. | §3.2, §8 |
| A16 | API-key tags are ambiguous, and the generator has no placement | Fixed. A fixed `-e<v>` suffix carries the tag (legacy keys have no `-`). Placement comes from the endpoint's ALS context (`organizationId`). | §2.2, §8 |
| A17 | Anonymous users and `generateRandomEmail` | Fixed. The `anon-<tagged id>@` form is exempt from the trigger. A custom generator is refused at N > 1. | §5.1, D-c10, §8 |
| A18 | The extra hop is an enumeration side channel | Fixed. Listed in §14, with the size of the difference. c4 measures it and pads if it is distinguishable. The rebalance shrinks the affected set. | §14 |
| A19 | Scatters and probes have a per-shard load equal to the global rate | Fixed. The ceiling is stated, with what a mobile app hits per sign-in. | §4.4, §14 |
| A20 | Migration preconditions and numbers are incomplete | Fixed. Custom or serial `generateId` and tagged-shaped legacy values are refused. The numbers now count N target calls and shard 0's outbox and binding rows (≈ $8 per 1M users). | §11.2 |
| A21 | The slice estimate omits the gaps | Fixed. ≈ 14,200 lines over 13 slices in revision 6 (revision 5 said ≈ 13,800 over 12, revision 4 ≈ 13,330 over 11, revision 2 ≈ 9,800 over 8, revision 3 ≈ 11,800 over 10). c4's dependence on (b) is stated. | §17 |
| A-N1 | 10k sign-ups/s at N = 64 is not "at the ceiling" | Fixed. The example is removed, and §1 states N = 64's ≈ 7,900/s. | §1 |
| A-N2 | 7,000 vs 7,500 lines | Fixed: one number, ≈ 14,200 in revision 6 (≈ 13,800 in revision 5, ≈ 13,300 in revision 4) (§17). | D-c13, §17 |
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
| r4826898080 | Snapshot memory at N = 4096 | Fixed: N ≤ 64, with fixed per-shard sizes and a worst case of ≈ 33 MB at N = 64 (revision 5; revision 4's ≈ 35 MB, revision 2's ≈ 25 MB and revision 3's ≈ 47 MB are withdrawn). | D-c15, §7.2 |

### freecorps-review

| Comment | Finding | Resolution | Where |
|---|---|---|---|
| 4826761640 | `held` does not clear `disputed` | Answered, a false positive. The `held` case sets `disputed: false` (model, `case "held"`). | model |
| 4826761648 | Per-shard floors exceed the isolate at large N | Fixed, as for r4826898080: fixed per-shard sizes, ≈ 33 MB at N = 64 in revision 5 (≈ 35 MB in revision 4), whatever the load. | §7.2 |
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
| RA2 (blocker) | 1/N feed sizing starves shard 0, which carries every legacy session: ≈ 22 % of its refreshes fall to the DO path | Fixed. Shard 0 keeps (b)'s 16 pages for good, and each shard k > 0 has a fixed window of P = min(16, 256 / N) pages (revision 5, A4-3). Worst case ≈ 33 MB at N = 64. The rebalance rate is bounded by shard 0's feed. Revision 3 sized windows by load, with shard 0 pinned until the rebalance ended (≈ 47 MB); revision 4 replaces that with fixed sizes (RC4). | D-c15, §7.2, §11.3.9 |
| RA3 | Two live copies between flip and delete; revocations on T miss S; abandon after a partial flip loses writes | Fixed. S stops serving at the handoff, and T starts only at activation, after G's row names it (W1). S's handoff writes one `u:` row that invalidates its grants (W3). Abandon is allowed only before the handoff. Seeded as `activate-before-handoff`, `handoff-without-feed-row` and `abandon-after-handoff`. The price is a short window with no copy serving (`AUTH_BUSY`). | §11.3.3, §11.3.6, §14 |
| RA4 | The RN client adopts `set-auth-token` only at sign-in; forwarding expires with the old session | Fixed. The old token stays on T as an alias for the new session's lifetime, and S forwards until T reports it gone. c1 changes `EmberAuthClient.request()` to adopt `set-auth-token`. Shipped clients are not signed out; they pay a forward. Seeded as `token-fwd-expires`. | D-c20, §11.3.8, §15 rows 21, 23 |
| RA5 | `hseq` is per shard; refs and the mirror stay on S | Fixed. `uver` is per user and moves with the user. The snapshot carries refs, mirror rows with tombstones, meta and aliases. Seeded as `movein-without-refs` (W2) and `per-shard-version` (liveness). RA5's `(moveGen, hseq)` pair is replaced by the simpler per-user version. | D-c18, §6.3, §11.3.5 |
| RA6 | S's undelivered sync rows can arrive after T's, and re-create a deleted user | Fixed by versions, not by RA6's drain. The app-side sync check compares `uver` and keeps delete tombstones for 30 days. Seeded as `delete-without-tombstone` and `sync-without-version`. A drain would freeze a user for as long as an app shard is down. | §11.3.4, §15 row 26 |
| RA7 | A `refAdd` arriving after the user's delete leaves a ghost member | Fixed. `refAdd` is a synchronous RPC before O commits, answered with the row or `userDeleted`. `userDeleted` leaves a 10-minute tombstone on O, and the commit must follow the registration within 60 s. Seeded as `refadd-async`. The window is the `userDeleted` delivery. Revision 4 moves the RPC out of Better Auth's transactions: the route pre-registers, or a recorded need re-runs (RC2). | §6.2, §6.3 |
| RA8 | The cited DDL path drops the four org tables | Fixed. c7's data-preserving rebuild (create, copy, drop, rename, re-create indexes and triggers, no journaling), with its test. | §6.2, §11.2, §17 c7, §18 c7 |
| RA9 | The directory's `owner` is unknown at pre-reservation and changes on a re-run | Fixed. Ids are pinned per (request, model, ordinal), and the confirm and `held` carry the committed owner, which D sets. U2 checks the owner. Seeded as `stale-owner`. | D-c4, §4.2, §5.1, §5.4 |
| RA10 | Legacy orgs stay on shard 0 for good | Answered with numbers, restated in revision 4 (RC7, RB3-14). Legacy orgs stay on shard 0 in v1. At f = 4 a legacy B2B app gets no relief if its org calls per launch cost more than ≈ 0.9–2.0 ms (N = 4–64), and `get-full-organization` alone is estimated at 1–3 ms. If c5b measures more than ≈ 1.5 ms, the org move joins #250's exit for B2B apps (Q11). | §1, §11.3.7, §19, Q11 |
| RA11 | The rebalance's duration and cost leave out shard 0's budget, the feed and the forwards | Fixed, and restated in revision 4 (RC6). The rate is ≈ 100 users/s at 10M sessions, bounded by the feed and half the off-peak spare time, so 10M users take ≈ 3.5 nights; at 20M, ≈ 9 nights (≈ 7 with Q12), since shard 0's spare time shrinks. Forwards and renewals are counted, and `--rate` defaults to the feed-safe rate. | §11.3.9, Q1, Q13 |
| RA12 | `auth:<k>` needs server, codegen and migration changes | Fixed. Shard 0 keeps `auth`, so nothing is renamed. The applier and the resync selection match a source family, and per-source state is unchanged. | §6.5, §15 row 16, §16, §17 c5b |
| RA13 | Own-id clauses and `membershipKey` are not routable; `findMemberByEmail`'s cost is missing | Fixed. A row's own id, and any tagged id of an org row, route by tag. Derived keys are local on O. `user where email` on O comes from the copy, else the directory, priced. | §4.1, §6.9 |
| RA14 | Catch blocks, the 3-run bound, `*.before` re-runs, abort versus re-run | Fixed. The need is recorded in ALS, and the signal is also an `APIError`. The bound is K + 1, a rollback for a re-run keeps its grants, and the `*.before` re-runs are documented. | §4.2, §15 row 25 |
| RA15 | The outbox is one FIFO that parks | Fixed. Protocol messages use per-pair queues that never park. Deliveries to app shards are per target; in revision 5 session events and profile sync never park (a per-user inbox), and replicas and other triggers park as today (A4-4, RB4-3). | D-c19, §5.2, §14 |
| RA16 | The (i)/(ii) choice rests on an unsourced peak factor; costs of (i) and cheaper levers are missing | Fixed. The full-mix table across f = 2–8, labelled as an assumption. The costs of (i) are in Q2. The levers are listed: `/get-session` in the Worker (Q12, revised in revision 4 to keep the limiter: f ≈ 3.8, RC11) and the first grant in the sign-in call. The recommendation stands. | §1, Q2, Q12 |
| RA17 | API keys cannot be scanned; an app's `customKeyGenerator` is not handled | Fixed. The app's generator is wrapped, and a suffixed key that misses is retried on shard 0 while legacy keys remain. The scan precondition is limited to ids and tokens. | §2.2, §11.2 |
| RA18 | The per-tenant org ceiling and the backfill's DO time are assumed | Fixed. ≈ 330–1,000 `get-full-organization`/s per O, as an estimate that c5b measures. The backfill and step 2 cost ≈ 0.8 ms of shard 0's time per user (revision 4) and are throttled. | §1, §6.6, §11.2 |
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
| RB11 | The rebalance's numbers are low | Fixed. Revision 4: ≈ 75–80 rows per user at one session per user (+10 per extra session), ≈ 3.5 nights at 10M users (§11.3.9). Revision 3's ≈ 80–90 rows assumed 3 sessions per user (RB3-7). | §11.3.9 |
| RB12 | `auth_home` dies with the session | Fixed: 400 days, kept at sign-out. | §3.1 |
| RB13 | The org ceiling borrows a `sensitive` check's cost | Fixed, as RA18. | §6.6 |
| RB14 | Mirror deletes have no tombstone | Fixed: a tombstone with its `oseq`, and direct sends refused after 60 s. Revision 4 keeps the tombstone 30 days, since a message forwarded after a move can outlive 10 minutes (RC12, RB3-9). | §6.4 |
| RB15 | Enable's numbers and the profile-sync cap | Fixed. Step 2's rows are counted, there is no resync, and the cap is stated as shared with updates and other traffic. | §1, §11.2 |
| RB16 (nit) | §5.4's "not covered" list | Fixed. Owner and re-run are now modeled; one request per home and no D crash are listed. | §5.4 |
| RB17 (nit) | H = O `refAdd` and H's replica trigger | Fixed: the `refAdd` is local when H = O, and H's `user` replica trigger is off at N > 1. | §6.2, §6.5 |

### CodeRabbit follow-ups on revision 2

| Comment | Thread | Finding | Resolution | Where |
|---|---|---|---|---|
| r4828402788 | r4826898040 | The model never prunes tombstones, so the age check after expiry is unverified | Fixed. The model has a bounded clock: tombstones expire, reserves are aged, and the sender's skew is bounded. The correct clock jobs pass, and three seeded bugs fail: expiry without the age check, skew beyond the margin, and a re-send stamped with the current time. The last is a gap this check found: `sentAt` now belongs to the request id. | §5.2, §5.4 |
| r4828417060 | r4826898074 | `authReplicaSpec` declares `source: "auth"`, and the applier and resync require an exact match | Fixed. A source family in `tableOf` and `replicaTablesOf`, with shard 0 keeping `auth`, so there is no `auth` → `auth:0` transition. | §6.5, §17 c5b |

### Re-check A of revision 3 (head 397fcc4d)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RC1 (major) | The move does not carry U's directory bindings, `moveIn` would be refused by §5.1's commit triggers, and neither model covers the directory across a move | Fixed. The snapshot carries `_ember_auth_bindings`, every commit trigger carries the move's guard, and a `query` answers `held` (ACTIVE or FROZEN), waits (INCOMING) or `moved(T)` (a moved marker), never `free` for a key U holds. A rehome applies only while the entry's binding is unchanged. Model R gains a rival user V, the directory entry, and the invariants U1 (no key bound to two users) and U2 (the entry names the holder). Jobs R7–R10 pass, and the seeds `movein-without-bindings`, `guard-skips-commit-triggers`, `query-incoming-free`, `rehome-without-req-guard` and `free-after-handoff` are caught. c8's gate names model R with its directory side. | §5.1, §5.2, §11.3, §11.3.3, §11.3.6, Q13 |
| RC2 (major) | `refAdd` from inside Better Auth's transaction (accept-invitation, team-member adds) is neither a recorded need nor budgeted | Fixed. The route pre-registers `refAdd` before the endpoint runs, for the user it names (accept-invitation: the session's user; add-member and add-team-member: the body's `userId`; SSO provisioning; invite-member: the inviter). Any other first reference on O is a recorded need: roll back, `refAdd` outside, re-run, counted in K. The race with a delete is argued: the message sequence (register, then commit within 60 s) is model R's add-member, checked at every interleaving in R2 and R3. Not modeled per endpoint. | D-c6, D-c8, §4.2, §6.2, §6.9, §17 c3b and c5a, §18 c5a |
| RC3 (major) | After a move every `sensitive` check of an API-key JWT fails: S forwards keys by hash, the Worker looks them up by id | Fixed. S writes a forwarding row per API key row id as well as per hash, kept until T deletes the key (`keyGone`). Model R's job R9 covers an API key across two moves (W4 includes the key's id), and the seed `apikey-fwd-by-hash-only` is caught. | §11.3.2, §11.3.3, §11.3.8, §17 c8b |
| RC4 (major) | Load-sized windows change slice (b)'s protocol, D-c7's "(b)'s proofs hold unchanged" is not true, and the spill filter's size is not part of its identity | Fixed, by fixed sizes rather than a size in every identity. Shard 0 keeps (b)'s sizes for good, and each shard k > 0 gets a P-page window chosen from N, with filter and cap scaled by P. N is sticky, so no size changes in v1, and a later change would be an epoch change. Revision 4 also put `pages` in the MACed page response, the filter and its cache key; revision 5 withdraws that, since a size changes only with the epoch and the isolate never needs P (§7.2, RB4-5). D-c7 states the changes to (b): sizes as parameters with a compact isolate index (c4), and the feed triggers' move guard (c7). auth-refresh §3.3 is amended by c4. (b)'s model takes the sizes as parameters and its real-gap steps cover an epoch change, so no new job is needed; it is not in the repository yet, so it was not run (c4's review runs it). | D-c7, D-c15, §7.2, §17 c4, §20 item 4 |
| RC5 (major) | Q2's margin with Q12 first is ≈ 1.8×, not 4×, and c1–c3b is ≈ 4,400 lines | Fixed. With the limiter kept for `/get-session` (RC11), the margin is ≈ 2.1× (≈ 1.8× if the limiter were dropped), and ≈ 1.4× at f = 2. c1–c3b is ≈ 4,600 lines in revision 4 (≈ 4,400 in revision 3, misstated as ≈ 3,900). The recommendation (i) is unchanged at the thinner margin, and Q14 recommends measuring before c1 because of it. | Q2, Q14, §17 |
| RC6 (major) | Q1's durations at 20M users and the rebalance's "10M users" use a shard 0 at 10M sessions | Fixed. One assumption, one session per user, for every duration and cost. Shard 0's off-peak spare time is computed at its own load (0.02 + 0.443·s DO-s/s, s in units of 10M sessions): `enable` takes ≈ 28 min at 1M users, ≈ 8.3 h at 10M and ≈ 95 h (≈ 12 nights) at 20M, or ≈ 33 h with Q12; the rebalance ≈ 2.8 h, ≈ 28 h and ≈ 73 h (≈ 58 h with Q12). Above ≈ 20M sessions, shard 0 has no off-peak spare time without Q12. Revision 5 indexes the durations by sessions on shard 0, at one and two sessions per user (A4-9). | §11.2, §11.3.9, Q1, Q13 |
| RC7 (major) | At f = 4, a legacy B2B app gets no relief if `get-full-organization` costs more than ≈ 1.8 ms | Fixed. §11.3.7 gives the condition for c org calls per launch at t ms: c·t ≤ (0.98 − (0.30 + 0.477 f) / N) / (0.116 f), ≈ 0.9 ms at N = 4, ≈ 1.8 ms at N = 16 and ≈ 2.0 ms at N = 64 when f = 4. Q11 states it plainly and adds a trigger: above ≈ 1.5 ms measured by c5b, the org move joins #250's exit for B2B apps. | §11.3.7, Q11, Q13 |
| RC8 | The freeze both allows and refuses sign-ins, and model R never acts on a FROZEN user | Fixed, as RB3-2. Sign-in and slides answer `AUTH_BUSY` while frozen, and grants are issued. Model R runs sign-in and refresh-grant steps against a FROZEN copy (job R6), and `signin-while-frozen` is caught by W2. | §11.3.3, §11.3.6 |
| RC9 | 2FA trust-device rows stay on S, so moved 2FA users are asked for a code again | Fixed. `verification` rows whose identifier starts with `trust-device-` and whose value is U's id move with the snapshot. §15 row 28. | §11.3.3, §11.3.5, §15 |
| RC10 | "A refresh within its grant continues in the Worker" during the handoff is false | Fixed. Every grant S issued for U is invalidated by the handoff's `u:` row, so each client's refresh falls back to the DO path once and may meet `AUTH_BUSY` during the window. | §11.3.3 |
| RC11 | The `/get-session` lever drops the limiter's `consume` | Fixed. The limiter stays (no behaviour change): the lever is 0.30 + 0.180 f, saturating at f ≈ 3.8 (≈ 4.5 with both levers). Q2 and Q12 are recomputed. | §1, Q2, Q12 |
| RC12 | Mirror tombstones (10 minutes) do not protect against reordering through G | Fixed. Mirror tombstones are kept 30 days, with their `oseq`, the user tombstone's lifetime. | §6.4, §11.3.5 |
| RC13 | Pending journal rows on S are promoted after the move from a shard that no longer has U | Fixed. Activation on T promotes U's pending journal rows from the snapshot, re-emitted from T's state with T's current `uver`. | §11.3.3 |
| RC14 | c7's rebuild fails on `teamMember`, because `team`'s `bdel` trigger references it | Fixed. The rebuild drops and re-creates every trigger whose body references the table, and c7's test asserts that the trigger set is identical before and after. | §6.2, §11.2, §18 c7 |
| RC15 | Model R does not keep its gaps, or RB1 case 5's fixes, as seeded regressions | Fixed. Six seeds added: `incoming-hides-g`, `pending-add-drops-row`, `movein-without-epoch-check`, `shared-fifo`, `abort-unordered`, `gone-drops-user-msg`. All are caught. Revision 6 retires `shared-fifo`: since revision 5's waiting tables it tested the same bug as `wait-at-queue-head`, and the probe `one-fifo-per-pair` passes (RB5-12). | §11.3.6 |
| RC16 | Sessions get new ids silently, and session events are suppressed | Fixed, by an event rather than by keeping ids. At activation T emits `sessionRekeyed { userId, oldId, newId }` per moved session to #235's `session` trigger subscribers, and §15 row 21 lists the id change. Keeping ids would leave the session's id naming S, so every session lookup by id would pay the forward for the session's lifetime. | §10.1, §11.3.4, §15 |
| RC17 | Re-runs repeat Better Auth's own side effects inside the callback | Fixed. Ember wraps the app's send callbacks: inside a re-runnable transaction they run once, after the committing run, and a run rolled back for a re-run drops them. c3b audits every send call site of the audited plugins. | D-c6, §4.2, §15 row 25, §17 c3b |
| RC18 | Three slices sit at the cap, and this re-check adds work to them | Fixed. Every slice is re-estimated. c8 grows by ≈ 570 lines (≈ 100 of them for CodeRabbit's review of revision 4) and is split into c8a (the move, ≈ 1,150) and c8b (clients, keys, command, ≈ 950). c4 shrinks to ≈ 1,400 with fixed sizes. The total is ≈ 13,300 lines over 11 PRs. Revision 5: ≈ 13,800 over 12, with c7 split into c7a and c7b; revision 6: ≈ 14,200 over 13, with c5c (§17). c8 is now an owner question (Q13). | §17, Q13 |
| RC19 | Shard 0's residual forwarding load is not priced | Fixed. §11.3.7 adds it as load on shard 0: ≈ 0.09·φ DO-s/s at f = 4 for a fraction φ of launches from clients that never adopt the new token. Legacy API keys and lookups by legacy id are forwarded too; they are a small share of launches. | §11.3.7 |
| RC20 (nit) | §14's redirect loop and §20 item 4 are stale | Fixed: "after 3 `moved` hops", and fixed per-shard sizes. | §14, §20 |
| RC21 (nit) | The freeze does not say that it bumps `meta.epoch` | Fixed: the freeze increments `meta.epoch` in its own transaction. | D-c18, §11.3.1, §11.3.3 |
| RC22 (nit) | Forwarding rows and moved markers are never pruned; a late `refAdd` for an absent user | Fixed. A former home drops its moved-user row 30 days after the handoff, and from then asks D about each moved marker, which stays until D answers `ok` (CodeRabbit r4830965246), G drops a deleted user's forwarding row after 30 days, and a `refAdd` for an absent user is answered `userDeleted`. | D-c18, §6.2, §11.3.2 |
| RC23 (nit) | §11.3.9's 0.54 DO-s/s off-peak does not match §1's terms | Fixed: 0.30 + 0.02 + 0.3 × 0.477 ≈ 0.46 is shown. 0.54 included legacy-org reads. | §11.3.9 |

### Re-check B of revision 3 (head 397fcc4d)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RB3-1 (major) | A moved user's bindings are missing from the snapshot, the commit triggers would refuse `moveIn`, and neither model checks uniqueness across a move | Fixed, as RC1. Both reviewers' scenarios are seeded: `movein-without-bindings` (W2), `guard-skips-commit-triggers` (liveness), `query-incoming-free` and `free-after-handoff` (U1). | §5.1, §11.3.3, §11.3.6 |
| RB3-2 (major) | "A frozen user can sign in" contradicts the freeze, and a session created during the freeze is lost | Fixed by refusal. While frozen, sign-in, sign-up linking and slides answer `AUTH_BUSY`; reads and refresh grants are served. The window runs from the freeze to activation: a few deliveries, milliseconds, and at most the CLI's 10 s abandon before the handoff. Model R's job R6 runs sign-in and refresh grants against a FROZEN copy, W2 holds, and the seed `signin-while-frozen` (the sign-in served) is caught by W2. | D-c14, §11.3.3, §11.3.6, §14, §15 row 7 |
| RB3-3 (major) | A directory key created by a remote write has no grant on the row's home, so linking an account on another shard fails | Fixed. A remote write that sets a directory key reserves on the shard that commits it: H reserves as the home before its own transaction, and X does not pre-reserve keys of remote rows. `linkAccount` for an existing user runs outside any transaction (`BA:oauth2/link-account.mjs:150-196`), so Google on a new device and IdP-initiated SAML for an existing user create the account on H with H's own grant. The protocol is unchanged (the home is the committing shard), so the reservation model needs no new job. §3.2 and §13 count the account create; c3a tests both flows. | D-c4, §3.2, §4.2, §13, §17 c3a, §18 c3a |
| RB3-4 (major) | `enable` step 2 is unthrottled and has no execution context | Fixed. Step 2 is live and incremental at N = 1: triggers first (the `preparing` mode keeps the derived tables current), then a throttled, resumable backfill in an alarm with batches that converge with the triggers (inserts only if absent, revision 5, A4-11), then the FK rebuild per table in chunks with a capture trigger and one short final transaction. Nothing runs in `blockConcurrencyWhile`. Durations are recomputed with shard 0's real spare time (RC6). | D-c11, §6.2, §11.2, §17 c7, §18 c7 |
| RB3-5 (major) | Q2's "4× lower" holds only without Q12 | Fixed, as RC5. | Q2 |
| RB3-6 (major) | The mirror cannot answer what `/organization/list` and `list-user-teams` return, and `?userId=` is not walked | Fixed. The mirror stores the full org and team rows as Better Auth outputs them, app fields included, re-sent on any change of the org or team row, batched per home. `list-user-teams?userId=<other>` routes to that user's home by tag. Both are in §6.9, and c5b compares the response bodies at N = 1 and N = 4. | D-c8, §6.4, §6.9, §13, §17 c5b, §18 c5b |
| RB3-7 | §11.3.9 mixes "10M users" with a 10M-session load | Fixed, as RC6: one session per user for costs, with the cost of each extra session stated; durations by sessions in revision 5 (A4-9). | §11.3.9 |
| RB3-8 | accept-invitation commits the invitation before the transaction, and `refAdd`'s placement is not specified | Fixed, as RC2. The route registers before the endpoint runs, so a failed registration answers before the invitation is marked accepted, and the user can retry. | §6.2, §6.9 |
| RB3-9 | The mirror's 10-minute tombstone can be outlived by a forwarded upsert | Fixed, as RC12: 30 days. | §6.4 |
| RB3-10 | §15 row 23's "idempotent at N = 1" is not exact | Fixed. Row 23 lists `change-password` with `revokeOtherSessions` (a fix), multi-session `set-active`, and the impersonation endpoints. The RN `request()` does not adopt on `/admin/impersonate-user` and `/admin/stop-impersonating`. | §11.3.8, §15 row 23 |
| RB3-11 | Pinned ids need an ordinal scope per transaction | Fixed: ids are pinned per (request, transaction index, model, ordinal). | D-c4, §4.2, §17 c3b, §18 c3b |
| RB3-12 | The rebalance must refuse to start before the backfill completes | Fixed. The CLI and S's alarm refuse `rebalance` while `legacyProbe` is on. Seeded in model R as `rebalance-before-backfill` (U1), and job R10 covers a legacy key's adopt racing a delete and a rival. | §11.3, §14, §15 row 20 |
| RB3-13 | Re-keyed sessions are invisible to #235 session triggers, and command dedup is lost across a move | Fixed, as RC16 for the triggers. For dedup, U's command dedup rows move with U in the snapshot, and a command re-sent after the move goes through G to T, which answers it from its copy of the row (W7, CodeRabbit r4830965208). Revision 4's first text had a former home check its own dedup rows before forwarding, which the re-send never reaches; withdrawn (RB4-7, A4-12, CodeRabbit r4831998714). | §10.1, §11.3.5 |
| RB3-14 | Q11's ceiling counts only `get-full-organization` | Fixed, as RC7: the condition is on the total cost of a launch's org calls. | §11.3.7, Q11 |
| RB3-15 (nit) | §20 item 4 still says "divided by N" | Fixed: fixed per-shard sizes. | §20 |
| RB3-16 (nit) | §14's redirect loop "after one redirect" | Fixed: after 3 `moved` hops. | §14 |
| RB3-17 (nit) | A key lookup adds D's hop: D → S → G → T is 3 answers while U is active | Fixed. §3, D-c5 and §11.3.2 state it: an id or token takes at most 2 hops while active, a key lookup 3, and the Worker follows up to 3. | D-c5, §3, §11.3.2 |
| RB3-18 (nit) | Sync rows older than 7 days are lost for good | Fixed, by reconciliation rather than a stated loss (also CodeRabbit r4830239351). A row older than 7 days is not applied; the receiver asks the home for the current row (`userForSync`, through G) and applies it, or the deletion. §14 lists the case. | §11.3.4, §14, §15 row 26 |

### CodeRabbit on revision 3 (head 397fcc4d)

CodeRabbit is advisory. Each finding was checked against the note and the models.

| Thread | Finding | Resolution | Where |
|---|---|---|---|
| r4830239293 | Isolate memory must be bounded by the retained per-shard peaks, not by a total rate | Fixed. Sizes are fixed per shard, so the bound is static: 16 + (N − 1) × P pages, ≈ 33 MB at N = 64 in revision 5 (≈ 35 MB in revision 4), whatever the load and whichever shards peak. | D-c15, §7.2 |
| r4830239313 | An adopt must check the binding before adopting over a same-home entry; fold it into the move model | Fixed. An adopt creates an entry only when none exists, and an entry with another binding wins whatever its home. A rehome is guarded by the binding too. Model R's job R10 adds the legacy adopt, and the seeds `adopt-checks-home-only` (U2) and `rehome-without-req-guard` (U2) are caught. | §5.2, §11.3.3, §11.3.6 |
| r4830239328 | A sign-in served while frozen is lost at the handoff | Fixed, as RB3-2. | §11.3.3 |
| r4830239351 | Do not discard the last sync because it is older than 7 days | Fixed, as RB3-18: reconciliation through `userForSync`. | §11.3.4 |
| r4830239367 | The pipes in Q7's `status\|enable\|rebalance` break the table | Fixed: the three commands are listed separately. | Q7 |
| r4830239382 | The model should check the old token at the destination | Fixed. W4 now requires a re-keyed token to be one the destination accepts (`ac`), and the seed `movein-without-aliases` is caught by W4. | §11.3.6, `move-model.ts` |
| r4830239396 | Check the directory `query` answer separately | Fixed, as RC1: U1 and U2 check the directory in every state, and the query's answers per copy state are seeded separately. | §11.3.6 |
| r4830239408 | Check APP's version order on deletes too | Fixed. W5 compares against the newest `uver` APP has applied, updates and deletes alike, and keeps the re-create check. | §11.3.6, `move-model.ts` |
| r4830239424 | Check that a move preserves an existing member | Fixed. W2 includes O's member row as committed, and the seed `move-deletes-member` (the handoff sends `userDeleted` to O) is caught by W2. | §11.3.6 |
| r4830239443 | Each seed must fail for its expected reason, against a passing baseline at the same bounds | Fixed in both models. Each seed names its property, the correct model runs first at the seed's bounds and must pass, and a catch for another reason fails the run (`BASELINE FAILS`, `WRONG REASON`). | §5.4, §11.3.6, both models |

### Mira's review of Appendix A (review 6227088602)

| Thread | Finding | Resolution | Where |
|---|---|---|---|
| r4829976881 | A12's row still gives revision 2's ≈ 25 MB and 1/N sizing | Fixed. The row gives revision 4's fixed per-shard sizes and ≈ 35 MB at N = 64 (≈ 33 MB in revision 5, A4-3), and marks revision 2's ≈ 25 MB and revision 3's ≈ 47 MB as withdrawn. The sweep also updated A3, RA2, RA10, RA11, RA16, RA18, RB11 and RB14. | Appendix A |
| r4829976917 | A21 and A-N2 still give ≈ 9,800 lines over 8 slices | Fixed: ≈ 13,300 lines over 11 slices in revision 4, ≈ 13,800 over 12 in revision 5, ≈ 14,200 over 13 in revision 6 (revision 3 said ≈ 11,800 over 10). | Appendix A, §17 |
| r4829976947 | r4826898080 and 4826761648 still give ≈ 25 MB | Fixed: ≈ 35 MB at N = 64 in revision 4, ≈ 33 MB in revision 5. | Appendix A |

### CodeRabbit on revision 4 (review 6228315064, head 8699907a)

CodeRabbit is advisory. Each finding was checked against the note and the models. All eight were valid.

| Thread | Finding | Resolution | Where |
|---|---|---|---|
| r4830965179 (major) | The rebuild's final transaction renames `<t>__ember_new` while `team`'s `bdel` trigger still references the dropped table | Fixed. The final transaction reads, then drops, every trigger that references `<t>` (other tables' included), then drops `<t>`, renames, and re-creates them. With `legacy_alter_table` off, SQLite's default, the rename re-parses every trigger in the schema and fails on one that names a dropped table; `DROP TABLE` removes only the table's own triggers. With no referencing trigger left at the rename, it succeeds with the pragma on or off. c7's test runs both. | §6.2, §11.2, §17, §18 |
| r4830965208 (major) | Command dedup across a move: S applies, the answer is lost, and the re-send reaches T | Fixed. Dedup rows carry the user id and move with U in the snapshot. A re-send goes through G to T, never to S, so revision 4's "former home checks its own rows" could not work. Model R adds the command and W7 (applied at most once), job R11, and the seed `movein-without-dedup`, caught by W7 (9 steps). | §10.1, §11.3.3, §11.3.5, §11.3.6 |
| r4830965226 (major) | A `sessionRekeyed` from T can be delivered before session events still queued on S | Fixed. Session events carry `(userId, sev)`, a per-(user, target) sequence in U's meta that moves with U. The receiver applies the next one, drops a duplicate and refuses a gap, which the queue retries, so T's event waits for S's. Revision 5 replaces the refusal at the queue head with a per-user buffer in an inbox that never parks (A4-4, RB4-3). Model R adds the events to APP and checks that APP ends with the current session ids (W6), job R13, and the seed `rekey-unordered`, caught by liveness (8 steps). | §10.1, §11.3.4, §11.3.6 |
| r4830965233 (major) | After the rebuild drops `member.userId`'s foreign key, a user delete before N > 1 no longer cascades | Fixed. Before the final transaction, the old foreign key cascades, and the capture trigger copies the cascaded deletes. The final transaction creates `<t>__ember_user_cascade` (`AFTER DELETE ON user`), which deletes what the `ON DELETE CASCADE` did, so there is no gap. It stays at N > 1 as the local half of the cascade, guarded by `_ember_auth_moving` so that a handoff does not delete legacy-org members. | §6.2, §11.2, §18 |
| r4830965246 (major) | Moved markers must be kept until the rehome completes, not for a fixed 30 days | Fixed. After 30 days a former home asks D (`markerCheck`). D answers `ok` only when no dispute is open and its entry's last rehome epoch is at least the move's (or the binding is gone), and otherwise `keep`. Revision 5 ties that epoch to the binding and adds "the entry's home is not the asking shard" (A4-2). Model R adds the check, job R12, and the seed `marker-drop-fixed` (a fixed expiry), caught by U1 (7 steps). | §11.3.2, §11.3.9, §11.3.6 |
| r4830965196 | Forwarded or re-sent mirror upserts have no age limit, so the 30-day tombstone does not bound them | Fixed. Mirror messages carry `sentAt`, fixed at the first write, as a reserve's is. One older than 7 days is reconciled from O, which is authoritative and does not move, and the answer is applied under `oseq`. A younger one meets its tombstone, which lives 30 days. It is §5.2's argument, checked by §5's clock model, not model R. | §6.4, §11.3.6 |
| r4830965260 | Say that session ids change on a move | Fixed. §11.3.9, D-c11 and Q13 separate the ids that never change (user, account, API key row, org, member, team, invitation) from session ids and tokens, which change, with aliases and `sessionRekeyed`. | §11.3.9, D-c11, Q13 |
| r4830965274 | Model R's move-in loop caps re-keyed sessions at two, but `Bounds.sessions` has no maximum | Fixed. The loop runs to `b.sessions`, and `moveModel` refuses `sessions > 2`, since `tk` and the alias bits hold two. | `move-model.ts`, README |
| r4830991778 (follow-up on r4830239313) | §11.2 still states the home-only adoption rule, which contradicts §11.3.3's binding guard | Fixed. §11.2 step 4 now says that an adopt creates the entry only when none exists. An entry with the adopt's own binding is left as it is. Any other binding, on any home, shard 0 included, leads to the B16 query. | §11.2 |

### Re-check A of revision 4 (head 1594cd06)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| A4-1 (major) | c7's rebuild leaves schema states that boot's `planMigration` refuses, and its index names collide | Fixed. Each table's rebuild state (`pending`, `copying`, `rebuilt`) is recorded in `_ember_auth_enable`, and `planMigration` expects each table's own DDL from it at boot, `__ember_` objects included; an additive change mid-rebuild reaches both tables and the capture trigger, a refused one names the rebuild. The N > 1 DDL gives the four tables' indexes `_s` names, so step 1 builds them, `DROP TABLE` drops the old ones, and neither the final transaction nor the next `migrate()` builds an index. The final transaction collects dependents with #303's `dependents()`. Tests: the next `migrate()` is a no-op, a schema change mid-rebuild boots, the index set has no orphan or duplicate. | §6.2, §11.2, §17 c7a, §18 |
| A4-2 (major) | D's rehome epoch is not tied to the binding: a later holder's rehome is ignored and its marker dropped, violating U1 | Fixed. `de` belongs to the entry's binding and is reset at every change of binding (grant, adopt, release). `markerCheck` names the binding, and `ok` needs the binding gone, or the binding with `de` ≥ e and a home other than the asking shard. Model R: V moves once and asks about its marker, W signs up after it (job R14, 1,387,027 states, pass); A's scenario is seeded as `rehome-epoch-across-binding`, caught by U1 in 15 steps. | D-c4, §11.3.2, §11.3.3, §11.3.6 |
| A4-3 (major) | A fixed P caps the Worker window's total coverage at ≈ 1.2× the #217 target for every N from 2 to 32 | Fixed within isolate memory. P = min(16, 256 / N), held in a compact isolate index of the wire rows (14 bytes each, ≈ 123 KB per page with its filter share): ≈ 33 MB at N = 64. Coverage grows N-fold up to N = 16 and stays at ≈ 9.5× the target at f = 8 (≈ 38× at f = 2). It cannot grow past N = 16 within memory, which §1 lists as a fourth limit, §13 qualifies, Q2 states as a qualification of #250's criterion, and Q5 and §19 repeat. | D-c15, §1, §7.2, §13, Q2, Q5, §19 |
| A4-4 (major) | `sev`'s gap refusal stalls the S→APP and T→APP pairs, and a parked delivery wedges a user's events | Fixed. Session events (and profile sync) go through a per-user inbox on the app shard, recorded with no app code and acknowledged, so they never park and never hold the pair. Each user's entries apply in `sev` order; a failing subscriber is retried per user, reported, and skippable with a recorded skip. The first `sev` is 1; `_ember_auth_sev` lives as long as U and 30 days after its deletion reaches the receiver. The ordering contract is public (§15 row 21, Q7), and Q9 lists the never-parked deliveries. Model R: two users on shared pairs, W8; seeds `sev-refuse-at-head` (W8, 6 steps) and `session-event-parks` (liveness, 2 steps). | §5.2, §10.1, §11.3.4, §14, §15, Q7, Q9 |
| A4-5 (minor) | A query waiting at an INCOMING copy blocks the pair's head for other users | Fixed, with RB4-4: a waiting message goes to the receiver's per-user waiting table, and §14 states the blast radius during a move. Seed `wait-at-queue-head`, caught by W8 (7 steps). | §5.2, §11.3.3, §11.3.5, §14 |
| A4-6 (minor) | `EMBER_AUTH_JWKS` as the union of every shard's keys conflicts with #303's 4,800-byte cap | Fixed. The cap (≈ 36 keys) and the merge rule are stated: one live key per shard first, then retired keys by age. Past the cap a cold isolate fetches a key by `kid` from its shard, once per key; Q5 says so. The budget is not raised, since the cost is fetches, not failures. | §7.1, §15 row 10, §17 c6, §20 item 18, Q5 |
| A4-7 (minor) | The mirror is re-sent on any change of the team row, and `memberCount` changes on every add | Fixed: only a change of an output column re-sends; `memberCount` is stripped from outputs and does not count. | §6.4, §13, §17 c5b |
| A4-8 (minor) | API-key verification writes, so a frozen user's API-key requests answer `AUTH_BUSY` | Fixed by stating it: verification answers `AUTH_BUSY` while frozen, for milliseconds when T and G are up. Making the write best-effort is a follow-up. | D-c14, §11.3.3, §14, §15 row 7, Q7, §19 |
| A4-9 (minor) | Durations are indexed by users at one session each | Fixed: indexed by sessions on shard 0, with rows for one and two sessions per user, and Q1, Q4 and Q13 restated. | §11.2, §11.3.9, Q1, Q4, Q13 |
| A4-10 (minor) | b2's feed triggers need the `_ember_auth_moving` guard | Fixed in c7, not b2: c7 creates `_ember_auth_moving` and the feed triggers gain the guard behind the feed's `triggersCurrent`, with the epoch kept and `FEED_COVERAGE` unchanged. The optional `pages` field is not needed (RB4-5). | §7.2, §11.2, §11.3.4, §20 item 17 |
| A4-11 (minor) | The meta backfill's upsert must be insert-if-absent | Fixed: `INSERT … ON CONFLICT DO NOTHING` for meta and every derived table. The rebuild's copy stays an upsert, which is safe because it writes the current row. | §6.2, §11.2 |
| A4-12 (nit) | Appendix A's RB3-13 row still describes revision 3's dedup | Fixed. | Appendix A |
| A4-13 (nit) | `deferSessionRefresh` is global and changes `/get-session`'s shape; an expired-session read deletes | Fixed: the wrapper sets `setShouldSkipSessionRefresh` per request (RB4-6), which is the per-request flag A suggested. A read of an expired session is answered without the delete while frozen, and T deletes it after the move. | §11.3.3 |
| A4-14 (nit) | `list-user-teams?userId=` is 3–4 calls, not 2 | Fixed. | §6.4, §6.9 |
| A4-15 (nit) | "Waits until the copy activates" should add "or the move aborts" | Fixed: an abort answers the waiting messages from the state T returns to. | §5.2, §11.3.3 |
| A4-16 (nit) | §17's c8 "+570" against revision 3 is ≈ +600 | Fixed. | §17 |

### Re-check B of revision 4 (head 1594cd06)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RB4-1 (major) | Q14's and §18's runs do not fit ≈ 1M rows written, and "per-op costs depend little on table size" is unsupported | Fixed. Every remote run is ≤ ≈ 1M rows written, with the arithmetic in §18: Q14's run ≈ 0.75M (10k then 50k users), c6 ≈ 0.7M per N on 50k users, c7 ≈ 0.84M on 30k users, c8 ≈ 0.8M for 10k users. Q14 measures each operation at two table sizes and trusts the numbers only when they differ by under 20 %. Larger runs are Appendix B's #283 proposal. Durations are indexed by sessions. Q14 states that the week needs no #283 authorization. | §18, Q2, Q14, §11.3.9, Appendix B |
| RB4-2 (major) | The rebuilt table cannot take the canonical index names, so a later `migrate()` builds them at boot | Fixed as B proposed: `_s` names in the N > 1 DDL, a test that `planMigration` returns nothing after the rebuild, and `dependents()` reused. | §6.2, §11.2, §17 c7a, §18 |
| RB4-3 (major) | The receiver's `sev` refusal conflicts with app-shard delivery and blocks other users | Fixed with B's first option: a per-user buffer at the receiver that acknowledges the queue message, inside an inbox that runs no app code. §5.2 lists the deliveries that never park (session events, profile sync); model R has two users on T → APP. | §5.2, §10.1, Q9 |
| RB4-4 (major) | "Waits in the queue" blocks every other user on the pair | Fixed: `_ember_auth_waiting(userId, seq, source, msg)` on the receiver, replayed at activation, abort or handoff; the rule "no user's message waits at a queue head" is stated. Model R: W8 and jobs R14–R16, seed `wait-at-queue-head` (W8, 7 steps). | D-c19, §5.2, §11.3.3, §11.3.5, §14 |
| RB4-5 (minor) | b2 should ship the feed triggers' guard now, and `pages` should land with b2 | **Not taken as proposed** (a disagreement). The guard lands in c7, which creates `_ember_auth_moving` and regenerates the feed triggers behind `triggersCurrent`. A body change keeps the epoch, and `FEED_COVERAGE` does not change, since the guard only skips rows inside a move transaction and moves start in c8: no grant renews, which was the cost B feared. `pages` is not needed at all: a page always holds 4,096 rows, the window's extent is the MACed `floor`, a filter's size is its own length, and a size changes only with an epoch. b2 needs no version field. | §7.2, §20 item 17 |
| RB4-6 (minor) | `deferSessionRefresh` is the wrong API | Fixed: `setShouldSkipSessionRefresh`. | §11.3.3, §17 c8a |
| RB4-7 (minor) | Appendix A's RB3-13 row contradicts §10.1 | Fixed (as A4-12 and CodeRabbit r4831998714). | Appendix A |
| RB4-8 (minor) | `keyGone` is not modeled, and intermediate homes' API-key rows leak | Fixed. `keyGone` goes to every former home holding rows for the key, recorded in the snapshot. Model R deletes the key after up to two moves (job R9b, 2,317 states, pass), and the seed `keygone-to-origin-only` is caught by liveness (14 steps). The README no longer overclaims. | §11.3.6, §11.3.8, §17 c8b, README |
| RB4-9 (minor) | One table or two for the freeze and the move's guard | Fixed: the freeze is `_ember_auth_moves(userId, target, epoch)`; `_ember_auth_moving` rows exist only inside a `moveIn` or handoff transaction, so no trigger is suppressed during the freeze. | §11.3.3, §11.3.4 |
| RB4-10 (minor) | The backfill's meta upsert can reset `uver`, and its replica rows are uncounted | Fixed: inserts only if absent, and no replica rows, since the derived tables and the new tables have no journal or replica triggers. | §11.2 |
| RB4-11 (minor) | Route pre-registration happens before Better Auth's permission check | Answered, no mechanism change. A refused request leaves an extra ref, which is a deliberate superset and harmless, like a registration without a commit. The mirror is never pre-registered: only O's committing transaction writes it, so a refused request shows no org in "my orgs". | §6.2 |
| RB4-12 (nit) | "A FROZEN copy answers `held`" should name the binding | Fixed. | §5.2, §11.3.3 |
| RB4-13 (nit) | "Waits until activation" should add "or abort" | Fixed. | §11.3.3, §11.3.5 |
| RB4-14 (nit) | `moveIn` must overwrite a former home's moved markers | Fixed, more precisely: the INCOMING copy leaves T's markers in place, activation replaces them, and an abort leaves them. Overwriting at `moveIn` would lose them on an abort. | §11.3.3 |
| RB4-15 (nit) | RN's `request()` must adopt the token before the `sentSession` check | Superseded in revision 6: adopting first drops the JWT and re-runs every query (RB5-3, A5-3). `request()` now adopts only for the session still signed in, as a re-issue that keeps the answer's JWT. | §11.3.8, §15 row 23, §17 c1, §20 item 14 |
| RB4-16 (nit) | §17's c8b row still lists the gap refusal | Fixed. | §17 |
| RB4-17 (nit) | Rounding of nights differs between Q1 and Q13 | Fixed: hours / 8 to the nearest half, one night up to 8 h. | §11.3.9, Q1, Q13 |
| RB4-18 (nit) | The README's job list lacks state counts | Fixed. | README |
| RB4-19 (nit) | §11.3.6 should say that one user hides head-of-line effects | Fixed: model R now has two users on shared pairs, and the uncovered pairs are listed. | §11.3.6 |

### CodeRabbit and Mira on revision 4 (head 1594cd06)

| Thread | Finding | Resolution | Where |
|---|---|---|---|
| r4832017377 | §11.2 drops the table and renames before handling the referencing triggers | Fixed: §11.2 step 2.3 now follows §6.2's order. | §11.2 |
| r4831998714 | The RB3-13 row says a former home checks its own dedup rows | Fixed: the dedup rows move with U, and T answers a re-send. | Appendix A |
| r4832024932 | §11.3.5 relies on the 30-day mirror tombstone | Fixed: it points to §6.4's 7-day `sentAt` check and the reconciliation from O. | §11.3.5 |
| r4832057497 | §11.2's trigger set must be the original set plus the cascade triggers | Fixed in §11.2 and in §6.2's and §18's tests. | §6.2, §11.2, §18 |
| r4832083814 | D-c18 says markers are dropped after 30 days | Fixed: 30 days starts the `markerCheck`, and the marker stays until D answers `ok`. | D-c18 |
| r4832036356 (Mira) | §5.1 pins ids per (request, model, ordinal) | Fixed: per (request, transaction index, model, ordinal), as §4.2 and D-c4 say. | §5.1 |

### Re-check A of revision 5 (head 7ac02fbe)

Counts: 0 blockers, 3 majors, 8 minors, 2 nits. Every model number reproduced, and the reviewer agreed with all four of revision 5's disagreements.

| ID | Finding | Resolution | Where |
|---|---|---|---|
| A5-1 (major) | The `sev` contiguity rule has no gap recovery: a point-in-time restore of an app shard, or any lost inbox row, stops a user's session events until an operator skips them, one user at a time | Fixed, with no operator step. A gap that waits 10 minutes makes the receiver ask the user's home for a resync (`sevResync`, routed by U's id); the home answers `sessionsResync { userId, sev, sessions, reason }` behind every event it has sent, and the receiver applies it if newer, drops the entries it covers, continues in order, and records it (`_ember_auth_resyncs`, `sessionResyncs` on the status page). After a restore, the runtime sends `sevAudit` with its restored per-source marks to every Auth shard, which resync every user with a later event or profile row (`_ember_auth_user_sev(userId, target, kind, sev, source, pseq)`, moved with U). The wait bound, what the app sees, the cost and the public contract's resync case are stated. Model R: faults `losses` and `restores`, jobs R17–R19, seeds `gap-waits-for-operator`, `restore-without-audit` and `resync-overwrites-newer`. The restore test is planned in c5c, the slice that now ships the inbox. `ember auth events skip` stays as the last resort for a subscriber that keeps throwing. | D-c19, §5.2, §10.1, §11.3.6, §13, §14, §15 rows 21, 29–31, §17 c5c, §18, Q7, Q9 |
| A5-2 (major) | Q14's 20 % rule compares two cache-resident sizes and can choose (ii), the direction a small table biases | Fixed. The rule is one-sided: the envelope's numbers may confirm (i), never choose (ii); only B1 at 1M users (≈ $11) may. Q2, Q14 and B1's pass/fail rule say so, and Q14 recommends authorizing B1 in the same week as the envelope run. | Q2, Q14, §18, Appendix B |
| A5-3 (major) | c1's RN adoption drops the JWT (adopt before the check) and lets a late answer for an old session overwrite a new one; the bearer plugin sends `set-auth-token` on every slide | Fixed. `request()` adopts only when `sentSession && sentSession === this.sessionToken && token !== sentSession`, in one synchronous section, as a re-issue of the same session: the token stored, the same answer's JWT bound to it (or the JWT cleared), no identity listener, so no socket re-auth and no query re-run. Otherwise the token is dropped. A same-value slide is a no-op. c1's tests: an account switch with a late slide for the old account, a sign-out with a slide in flight, a move, a same-value slide, two requests across a move. | §11.3.8, §15 row 23, §17 c1, §18 c1, §20 item 14, Q7 |
| A5-4 | Q2's qualification overstates where refresh stops scaling, and N = 16 is a budget choice | Fixed. §7.2 states that N = 16 is the ≈ 33 MB budget's knee (N = 32 at 64 MB), that refreshes stay in the Worker up to ≈ 21× the target (the 600 s window against the ≈ 270 s cadence), and that past it the spill filter still serves ≈ 78 %. Q2 presents both options, rewording #250's criterion or recording the ceiling in PERFORMANCE.md, and recommends the second, as the reviewer prefers. | §7.2, §13, Q2, Q5 |
| A5-5 | Profile sync through the inbox loses self-healing; its order rule is ambiguous | Fixed. Profile sync applies the newest `uver` present and drops older entries (last writer by `uver`), never waiting for a gap; only session events wait. A newer row supersedes a failing older one. Stuck metrics and the command name both kinds: `stuckSessionEvents`, `stuckProfileSync`, `ember auth events skip <userId> --kind session\|profile`. Modeled: APP's `sync` applies newer `uver`s only (W5, seed `sync-without-version`), and a restore rewinds and re-sends it (R18). | §5.2, §14, §15 rows 29–30 |
| A5-6 | `_ember_auth_sev` retention depends on a deletion most receivers never get | Fixed. The deleting home sends a final `userGone { userId, sev }` session event to every target it holds a `_ember_auth_user_sev` row for; the receiver keeps a tombstone 30 days. A stray delivery after that waits as a gap, and its resync answers `deleted`. | §10.1, §13 |
| A5-7 | c7: an impossible test, an index added mid-copy, and the DDL-only boundary | Fixed. The test asserts that running `planMigration`'s statements leaves `sqlite_schema` unchanged; an additive index on a `copying` table is also created on `<t>__ember_new` under its `_s` name; the omitted foreign keys and `_s` names stay in the emitted SQL only, not in `tableSpecs`, which codegen reads for replica indexes. | §6.2, §17 c7a, §18 |
| A5-8 | The control queue no longer prevents the deadlock, but D-c19 and gap 4 present it as the fix | Fixed. The waiting table prevents it; the control queue is defence in depth, and c2 may merge the queues. Model R's probe `one-fifo-per-pair` passes with one FIFO per pair at gap 4's bounds and at R5, R11, R13, R16 and R17 (§11.3.6). The seed `shared-fifo` is retired (RB5-12). | D-c19, §5.2, §11.3.3, §11.3.6 |
| A5-9 | W8 is vacuous in the correct model | Stated, and shown not vacuous: in the correct model no delivery is refused at a queue head, so W8 can fail only in a seed, and two seeds trigger it (`wait-at-queue-head`, `sev-refuse-at-head`). V's message stays inert: a non-inert one would check V's protocol, which model R does not model step by step (V moves atomically). | §11.3.6 |
| A5-10 | R1 at its full bounds is still unchecked; the hidden class is abandon × password change × delete | Fixed by a targeted job: R1c (2 moves, 2 sign-ins, a revoke, a password change, a delete and an abandon; R1 without its profile update) passes with 658,174 states (58.6 s). c8's gate names it. | §11.3.6, §17, Q13 |
| A5-11 | The inbox's DO time on app shards is not costed | Fixed: one more transaction per delivery, ≈ 0.1 ms (an estimate), in §13 and Q10, with `global:main` named. | §5.2, §13, Q10 |
| A5-12 (nit) | Row 23's N = 1 claim | Fixed with A5-3: slides send `set-auth-token` with the same value, a no-op. | §11.3.8, §15 row 23, §20 item 14 |
| A5-13 (nit) | Q14's "about a week" | Fixed: a schedule estimate; it buys a decision on (i), or the knowledge that (ii) needs B1. | Q14 |

### Re-check B of revision 5 (head 7ac02fbe)

Counts: 0 blockers, 2 majors, 10 minors, 6 nits. Every count the reviewer ran matched, and the reviewer agreed with all of revision 5's disagreements.

| ID | Finding | Resolution | Where |
|---|---|---|---|
| RB5-1 (major) | Q14's slope test cannot detect the effect it exists for, and a flat slope lets the envelope choose (ii) | Fixed, as A5-2: only B1 may choose (ii). | Q2, Q14, Appendix B |
| RB5-2 (major) | The `sev` reorder buffer has no recovery from a lost event: a restore wedges every affected user | Fixed, as A5-1. The reviewer's design is close to the one adopted: a resync of the live sessions from the home, applied as one event, recorded, and named in the ordering contract. The audit after a restore adds what a gap timer cannot see: a user whose lost event was its last, or its first. | §10.1, §14, §15, Q7 |
| RB5-3 | Row 23's adoption order drops the JWT and re-runs every query | Fixed, as A5-3: a re-issue path that keeps the answer's JWT and fires no identity listener; `setSession` stays for real identity changes. | §11.3.8, §15 row 23 |
| RB5-4 | Profile sync "applied in order" can be read as gap-ordered | Fixed, as A5-5, with the reviewer's two c5c tests (a `shard` function that changes target, a crash-recovered row). | §5.2, §18 c5c |
| RB5-5 | `_ember_auth_sev` retention depends on a deletion the receiver may never see | Fixed, as A5-6, with the reviewer's `userGone`. A stray `sev` for a user with no row resolves through the resync. | §10.1 |
| RB5-6 | Two prices for `enable` | Fixed: one price, ≈ 19 rows per user with index entries and dedup rows, ≈ $21 per million users with DO requests, in §11.2, §11.3.9, §13, Q1 and Q4; the one-off total becomes ≈ $97–102 per million users. | §11.2, §11.3.9, §13, Q1, Q4 |
| RB5-7 | The final transaction still drops the whole old table | Fixed: it renames the old table to `<t>__ember_old`, O(1), and the alarm drains it in batches, as #303's `recover()` does; c7's workerd test measures the final transaction at 100k members. | §6.2, §17 c7a |
| RB5-8 | Boot's per-table expectation does not cover a rollback below c7a or a table created mid-enable | Fixed: the downgrade floor (no runtime below c7a once a table is `copying` or `rebuilt`, refused by `ember deploy`'s preflight), and a table of the four created mid-enable is created with the N > 1 DDL and marked `rebuilt`; step 4's verify asserts every present table is `rebuilt`. | §6.2, §17 c7a, §18 |
| RB5-9 | #283 cannot measure the real peak factor | Fixed: f stays an owner assumption; a launch-rate histogram from an existing Ember app could measure it. | Q14 |
| RB5-10 | Q13's gate asks for "all jobs" while R1 is unchecked, and the suite is long | Fixed: the gate is every job except R1 (R1b and R1c check its classes), the 44 seeds and the probes, in model R's own CI row, planned in c8a. | §17, §18, Q13 |
| RB5-11 | §16 and the contract changes omit the inbox's change to profile sync | Fixed: a §16 row for PLAN §9's profile sync, Q3 lists it, and §15 row 31 names the app-shard tables. | §15 row 31, §16, Q3 |
| RB5-12 | `shared-fifo` no longer tests a rule of the design | Fixed: the reviewer's probe, run as `one-fifo-per-pair` (one FIFO per pair, with the waiting tables), passes at gap 4's bounds and at R5, R11, R13, R16 and R17 (§11.3.6). The seed tested the same bug as `wait-at-queue-head` and is retired; the control queue stays as defence in depth (A5-8). | D-c19, §5.2, §11.3.6 |
| RB5-13 (nit) | One seed removes both halves of A4-2's fix | Fixed: `rehome-epoch-kept` (the reset alone removed) is caught by liveness in 12 steps; `marker-check-ignores-home` (the home test alone removed) passes as a probe at A4-2's and R14's bounds. The reset is load-bearing and the home test is defence in depth, as the reviewer read. | §11.3.2, §11.3.6 |
| RB5-14 (nit) | No seed drops a waiting table's replay | Fixed: `handoff-drops-waiting` (caught by liveness, 7 steps) and `abort-drops-waiting` (liveness, 12 steps). | §11.3.6 |
| RB5-15 (nit) | Step 5 would re-create the capture trigger; `dependents()` is module-private | Fixed: the capture trigger is excluded, and c7a exports `dependents()` or moves it to a shared module. | §6.2 |
| RB5-16 (nit) | An additive index on a `copying` table | Fixed, as A5-7. | §6.2 |
| RB5-17 (nit) | 42 h rounds to 5.5 nights in one column and 5 in the other | Explained: nights come from the unrounded hours (42.3 h and 41.7 h), so the cells differ; no cell is a tie. | §11.3.9 |
| RB5-18 (nit) | The A3 row still indexes nights by users | Fixed: by sessions, at σ = 1 and σ = 2. | Appendix A, A3 |

### Mira on revision 5 (head 7ac02fbe)

| ID | Finding | Resolution | Where |
|---|---|---|---|
| r4832637587 | §7.2's memory table mixes shard 0's ≈ 440 KB pages with the compact ≈ 123 KB pages, omits shard 0, and keeps revision 4's numbers | Fixed. The table now shows shard 0's pages and the others separately (16 + (N − 1) × P), one page cost for every row at N > 1 (122,880 B: at N > 1 shard 0's pages use the compact index too, with the same 64 KiB filter share), and ≈ 440 KB only at N = 1, which keeps (b)'s index. The memory column was already revision 5's sizing and is unchanged; the table now shows how it is computed. | §7.2 |
| r4832637620 | The ≈ 126 MB figure uses the compact page cost but is compared against the ≈ 33 MB bound | Both figures use the same page cost, 122,880 B: 1,024 pages ≈ 126 MB and 268 pages ≈ 32.9 MB at N = 64. The text now says so. **≈ 33 MB is confirmed** everywhere it appears (D-c15, Q5, Appendix A, the PR body); revision 4's ≈ 35 MB was ≈ 79 pages at (b)'s ≈ 440 KB. | §7.2 |
| r4832613447, point 2 | §7.3 must say which `wrappedUnder` the CLI compares | Fixed: the top-level value, the oldest of every shard's or `null` when one is missing, so it equals the newest generation exactly when every shard does; `shards[]` only names the lagging shards. | §7.3 |

## Appendix B. Proposal for #283: runs beyond the bench envelope (RB4-1)

The envelope allows ≈ 1M rows written per run (§18). These runs are larger, so they need #283's authorization. Each is written as #283 asks: the claim, the expected result, the setup, the expected cost at $1 per million rows written, and the pass/fail rule. Rows are counted as §18 counts them, with index entries, and each run's DO requests add ≈ 10 % to its cost.

| Run | Claim | Expected result | Setup | Rows written and cost | Pass/fail rule | Needs |
|---|---|---|---|---|---|---|
| **B1. Per-operation DO times at 1M users** (N = 1) | The DO times of `/get-session`, a sign-in, a sign-up, a `sensitive` check and a DO-path refresh (t_gs, t_si, t_su, t_se, t_r), with (b) and the limiter on, and one DO's capacity C, at 1M users are what Q14's envelope run measures at 50k | t_si, t_su and t_r within 20 %; t_gs and t_se may rise, since the page cache holds less of a 1M-session working set | `ember-bench-*` at N = 1; 1M users with one account and one session each; each operation at a fixed rate for 10 minutes; C by a ramp until DO time passes 0.9 DO-s/s | seed ≈ 9M, traffic ≈ 1M: **≈ 10M, ≈ $11** | Q2's switch rule uses B1's numbers, whatever their distance from the 50k figure: they are the only ones that may choose (ii) (A5-2, RB5-1). B1 also reports each operation against the 50k figure; a rise over 20 % in t_gs or t_se is the case for the 10M-user run below | (b) only: can run before c1; recommended for authorization in the same week as Q14's envelope run |
| **B2. The full mix at N = 8 against N = 1**, 1M users each | §1's per-shard utilization holds: at the same per-shard load, N = 8 sustains ≥ 6× N = 1's full-mix rate at the knee | ≈ 7× | a second environment at N = 8 seeded with 1M users; the mix at rising rates until one shard's DO time passes 0.8 DO-s/s; N = 1's knee from B1's environment | seed ≈ 9M, traffic ≈ 2M: **≈ 11M, ≈ $12** | Pass: ≥ 6× (75 % scaling efficiency). Fail: c6's report names the shard and the operation that saturate first | c6 |
| **B3. `enable` of 1M users** | ≈ 0.8 ms of shard 0's DO time and ≈ 19 rows per user; the duration of §11.3.9 at B1's session count; a deploy that changes the schema mid-rebuild boots | within the estimates; no boot failure | B1's environment after B1: `ember auth shards enable --shards 8`, with legacy users signing in and resetting passwords during it, and one schema-changing deploy with a table `copying` | **≈ 19M, ≈ $21** | Pass: DO time per user within 2× of 0.8 ms, rows within 30 % of 19M, no boot failure, no legacy sign-in refused. Fail: c7's estimates and Q1 are restated before c7 is released | c7 |
| **B4. Rebalance of 100k users** | ≈ 80 rows and ≈ 2 ms of S's DO time per user; ≈ 100 users/s at the feed-safe rate off-peak; nobody signed out | within the estimates | B3's environment, 100k of its legacy users moved at the feed-safe rate, with 1,000 clients holding sessions, some never adopting re-issued tokens | **≈ 8M, ≈ $9** | Pass: rows within 30 %, S's time within 2×, no client signed out, and a post-run audit finds one serving copy per user and every directory entry naming its user's home. Fail: c8b is not released | c8 |

**Total ≈ 48M rows, ≈ $53.** B1 is useful on its own and costs ≈ $11: it is the only run that can choose Q2's option (ii), so it is the one to authorize first, in the week of Q14's envelope run. B2–B4 follow their slices.

**Not proposed now:**
- **10M users at N = 1** (≈ 90M rows, ≈ $100): only if B1's t_gs or t_se rise over 20 % against the 50k figure, to measure the operations and shard 0's window at the #217 target itself.
- **A 10M-user rebalance** (≈ 800M rows, ≈ $880): its costs extrapolate from B4's per-user figures.
- **N = 64 at its ceiling**: isolate memory with every window full is measured locally on Miniflare (c4, §7.2), which writes no remote rows.
