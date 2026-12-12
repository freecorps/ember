# Sharded Auth DO (#217 slice c)

Status: Accepted 2026-12-08 (owner decisions D-46–D-49 and D-51–D-52 on #250, recorded in §21). Revision 6 plus the acceptance edit, **amended 2026-12-08 under D-53, D-56, D-57 and D-59**: an existing deployment moves to N > 1 through one CLI step under a short Auth write pause (§11.2) instead of a live, throttled migration, and that step (slice c7) is a follow-up, #332, outside #250, so #217 closes with c6 (§17, §21). Q12 amended under D-67 (2026-12-08): no limiter `consume` on `/get-session`, and Q12 built in parallel with c1 (§1, §11.2, §17, §21). Not implemented.

Revisions 2–6 answered the reviews and re-checks on PR #300 (Appendix A has one row per finding), and the acceptance edit moved the deferred rebalance (slice c8) to [`auth-rebalance.md`](auth-rebalance.md) and dropped the parts of c1–c7 that only it needed (§11.3, §17).

Part of epic #250 ("Hyperscale 0: no singleton on the hot path"), where its implementation stays (option (i), D-47, §21 Q2).

This note decides whether, when and how the `Auth` Durable Object becomes N Auth shards. It builds on slice (b) as merged ([`auth-refresh.md`](auth-refresh.md), commit 73e81c95), and every slice of (b) lands before any slice of (c). Code is cited at ad84e792 as `path:line`, Better Auth 1.7.28 as `BA:<path>` under `packages/auth/node_modules/better-auth/dist/`, and its scoped packages as `@better-auth/<name>`.

**Goal.** Make the Auth tier's throughput scale with N for the load that (b) leaves on the DO: sign-ups, sign-ins, `/get-session`, `sensitive` checks, reconfirmations, and the fallbacks after a real gap. For an existing deployment that runs `enable`, that means its new users: its existing users and organizations stay on shard 0 in v1, since the rebalance is deferred (§11.3, D-49). Better Auth's guarantees are kept:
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
| D-c2 | **Ids and tokens carry a virtual bucket.** A tagged id or session token is 33 characters: `e` + `v` in 3 base-36 characters + 29 random characters (≈ 172 bits). `v` is a virtual bucket in [0, 4096). The physical shard is `v mod N`, with N a power of two. A key-placed value takes `v = place(key)`, a keyed hash (§2.2, B22). API keys carry the same tag as a suffix (§2.2). Legacy (untagged) ids, tokens and keys route to shard 0. A user never changes shards in v1, so the tag of a user id names its home (D-c18). | The Worker routes a session token, a JWT `sid`, an API key or an org id without asking anyone. 4,096 virtual buckets leave room for a later split. |
| D-c3 | **A new user's home is its email's directory shard** `D(email) = place("email:" + email) mod N` whenever the creating request can run there: every email sign-up, admin create and SSO or social flow whose start carried the email. A flow that must run elsewhere homes the user on the executing shard X, with a `v` that keeps the email bucket's high bits. That covers an OAuth callback that runs where its state is, IdP-initiated SAML, and phone or SIWE sign-up. Anonymous users take a random shard. Every placement hook reads the bucket of the user id's tag, which names the home (D-c18). Such users stay on their shard in v1: the rebalance that would move them to `D(email)` is deferred ([`auth-rebalance.md`](auth-rebalance.md), D-49). | Sign-up commits the directory entry and the user in one local transaction, and sign-in keeps today's two DO calls (three at N > 1 as built: A18's pad, c4a-11). Tenants spread across shards (review A8). |
| D-c4 | **A uniqueness directory co-located in the Auth shards.** `_ember_auth_dir` on `D(key) = place(kind + ":" + key) mod N` maps each globally unique key to its holder. The reservation protocol (§5) has these rules:<br>• **No cross-shard call ever runs inside a transaction.** A reservation is made before Better Auth's transaction opens, and the transaction only checks a grant that already exists.<br>• **Request ids are random 128-bit values, never reused**, and a binding is identified by the request id that acquired it.<br>• **The entry's `owner` is set by the confirm**, which names the committed row. Ids are also pinned per (request, transaction index, model, ordinal), so a re-run commits the id the reserve named (RA9, RB6, RB3-11).<br>• **A key is reserved by the shard that commits its row**, including a remote write: an existing user's new account is reserved by its home (RB3-3).<br>• A rollback for a re-run keeps its grants. A request that ends without using a grant, by an abort or otherwise, fences and cancels it (RB4).<br>• D keeps a tombstone set of answered request ids for 10 minutes. It refuses a reserve whose `sentAt` is more than 60 s old. `sentAt` is fixed when the id is drawn, and every re-send carries it.<br>Model-checked with a bounded clock and skew. 17 seeded bugs, including every review's counterexample, are caught, and one optimisation that must pass does pass. No new DO class (PLAN D4). | Better Auth relies on SQL `UNIQUE`, which a single DO gives for free (PLAN §9). Revision 1 reserved inside the transaction, so a rollback reused request ids and broke uniqueness (A1, B1). It also held the shard across a round trip (A6). |
| D-c5 | **Each request executes on one shard.** The Worker routes it with a static per-endpoint table (§3), in the pattern of `PASSWORD_RULES` (`packages/auth/src/password-rules.ts:32`). A keyed request whose key's shard is not the home gets one redirect, and no request gets more. Token-only links are found with a fan-out probe across N shards. | Better Auth stays unmodified and runs in one DO per request. Routing a tagged request costs zero extra DO calls; keyed requests cost at most one redirect. Only rare emailed-link clicks cost N parallel calls. |
| D-c6 | **Cross-shard adapter operations are narrow, and none runs inside a transaction.**<br>• Outside a transaction: remote point reads, routed by a placement field (§4.1) or by the directory.<br>• Inside a transaction: reads are served from a per-request prefetch cache. A miss is recorded in the request's ALS state, not signalled by an exception that Better Auth could catch. The wrapper rolls back, runs the read, the reservation or the `refAdd` outside, and re-runs, at most K + 1 runs for K distinct needs (RB4, RB5, RC2). The app's send callbacks run once, after the committing run (RC17).<br>• Writes to another shard are deferred until after the local commit, but one: an account link to a user homed elsewhere is written first, outside the transaction, as a need (D-77, §4.2).<br>• Four listed scatter reads are allowed.<br>Anything else fails with `AuthNotRoutable`. | Workerd serializes a DO's async transaction (auth-refresh D-b7). An RPC inside a transaction would freeze the shard for the round trip, and two shards could deadlock (A6, B1). There is no distributed transaction. |
| D-c7 | **Each Auth shard is a complete slice-(b) instance:** its own `Kr`, JWT keys, invalidation feed, epoch, admission state and `claimsVersion` rollout. The Worker keeps one snapshot and one key cache per shard, chosen by the token's tag. JWKS is the union of all shards' keys, merged one live key per shard first (§7.1). One change to (b), made by c4: a feed's window, filter and spill cap become parameters fixed per epoch, read by a compact isolate index (§7.2). It does not change (b)'s wire format, so b2 needs no version field (RB4-5). | (b)'s proofs hold per shard with those sizes as parameters, which its model already takes. A size change is an epoch change (RC4). Only key and secret rotations fan out (§7.3). |
| D-c8 | **Organizations are sharded by org**, with these parts:<br>• O keeps a **member-user copy** (`_ember_auth_member_users`) of every member's user row, versioned by the user's `uver`. It serves Better Auth's member→user joins and `user where id IN (…)` reads locally.<br>• Cross-shard foreign keys are dropped at N > 1, by a data-preserving rebuild (RA8). Each cross-shard `ON DELETE CASCADE` becomes a fan-out from H. O registers with H by a synchronous `refAdd` before it commits a member, never inside a transaction: the route pre-registers the user it names, and any other first reference is a recorded need (RA7, RB7, RC2). So a user delete cannot miss it.<br>• H keeps a **membership mirror** of full org and team rows, which serves "my orgs" and "my teams" exactly as Better Auth returns them (RB3-6).<br>• Each org's replicas come from one source, O. Shard 0 keeps the name `auth`, and shard k > 0 is `auth:<k>`. The replica applier matches a source family (RA12, RB10, CodeRabbit r4828417060). | `get-full-organization` runs on every app load (`BA:plugins/organization/client.mjs:52`). It must be one data shard and no scatter at any N (A2, A5, B2, B5). |
| D-c9 | **The rate limiter keeps one counter per key, cluster-wide.** Ember supplies Better Auth's `rateLimit.customStorage`, whose 1.7.28 interface is one atomic `consume(key, rule)` (`BA:api/rate-limiter/index.mjs:196-293`). Each key's call goes to `place("rl:" + key) mod N`. | Per-shard counters would multiply a client's budget by N. One atomic call keeps the counter exact under concurrency (A-N3, B11). |
| D-c10 | **Refused at N > 1 in v1:**<br>• SCIM;<br>• `oauthProvider`/`oidcProvider`, and `mcp`;<br>• `deviceAuthorization`;<br>• `oauthProxy` and `oauthPopup`, until audited;<br>• any unaudited plugin id;<br>• a custom `advanced.database.generateId`;<br>• a custom `generateRandomEmail` for anonymous users.<br>`defineAuth` throws, naming the plugin and the follow-up. | Each one needs a multi-user transaction, an untaggable hard-coded code, rows shared by two parties, or ids Ember cannot place. Refusing at config time beats a runtime `AuthNotRoutable`. |
| D-c11 | **N is sticky; moving to N > 1 is one CLI step under an Auth write pause** (§11.2; D-53, D-56, owner point O3 accepted under D-57), run by `ember auth shards enable`: an Auth bookmark, a write pause with a read allowlist, shard 0 converted and the directory backfilled at full speed, a verify, then the deploy at N > 1. Revision 6's two live phases (a throttled preparation at N = 1, then a throttled backfill behind a legacy probe) are gone. The command is slice c7, a follow-up (#332) outside #250 (D-59).<br>Every id and token is kept. Existing users and organizations stay on shard 0 (§11.3, Q11). N → N' is refused in v1. | New users spread over N shards from the first deploy at N > 1. Moving existing users, revision 6's third phase (the rebalance, c8), is deferred to [`auth-rebalance.md`](auth-rebalance.md) (D-49): until it is built, an existing app's legacy users keep their load on shard 0 (A3). |
| D-c12 | **The singleton guard (D16).** At N > 1, Auth shards are not singletons. A session check or JWKS fetch goes to the shard the token names. The allowlist entries `sessionCheck` and `jwksFetch`, today marked "removed by #217", are re-labelled by c6 to "by design at N = 1 (D-b3: `sensitive` stays exact); sharded at N > 1 (#217 c)". | Neither (b) nor (c) removes those calls: `sensitive` checks stay exact by design, and a cold isolate still needs keys. (c) removes their single target (A4). |
| D-c13 | **Scope versus #250: option (i)** (owner, D-47; §21 Q2). (c) is implemented inside #250, with `/get-session` moving to the Worker (Q12) in parallel with c1 (D-67), unless B1 (1M users at N = 1, ≈ $11, authorized as D-48) shows the full mix at the #217 target fitting in half of one DO; only B1 may choose (ii) (A5-2, RB5-1). #250's criterion is kept, and refresh's Worker ceiling past N = 16 is recorded in `docs/PERFORMANCE.md` as a measured limit once c4 measures it (§7.2). | #250's exit criterion requires Auth throughput to scale with the number of Auth shards. With app launches counted, one DO is over its budget at the #217 target at any peak (§1, RB9). |
| D-c14 | **Errors.** A uniqueness conflict surfaces as Better Auth's own error (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, …). `AUTH_BUSY` (HTTP 503, `Retry-After: 1`) covers two cases: a reservation or remote call that cannot finish, and a retry budget exhausted on `stale` answers. `enable`'s write pause (§11.2, c7, #332) adds a third, with `Retry-After` set to the pause's remaining estimate (D-56). | The conflict errors are the ones apps already handle. A stale answer does not mean the key is taken (B15). |
| D-c15 | **N ≤ 64, and each shard's feed window has a fixed size chosen from N.** Shard 0 keeps (b)'s 16 pages for good. Shard k > 0 gets P = min(16, 256 / N) pages (16 up to N = 16, 8 at N = 32, 4 at N = 64), with its filter and spill cap scaled by P. A shard's sizes never change within an epoch. At N > 1 the isolate keeps pages in a compact index (§7.2). | Every isolate holds one (b) snapshot per shard it sees: 16 + (N − 1) × P pages, at most 268, ≈ 33 MB at N = 64, whatever the load, under the 128 MB limit. The windows' total coverage grows N-fold up to N = 16 and stays at ≈ 9.5× the #217 target at an 8× peak beyond that (A4-3). Revision 4's P = clamp(pow2ceil(27 / N), 1, 16) capped it at ≈ 1.2× for every N from 2 to 32 (A4-3). Revision 2's 1/N sizing starved shard 0 (RA2). Revision 3's sizing by load changed a filter's size while caches held it (RC4). |
| D-c16 | **Profile sync off `global:main` at N > 1.** `ember deploy` warns when an app with N > 1 keeps the default profile-sync target `global:main` (`packages/runtime/src/auth-outbox.ts:33,193`), and §1 states that sign-up throughput is capped by it. | Otherwise a sign-up burst that Auth can now absorb lands as one mutation per user in a single DO (B8). The option already exists: `shard` can be a function of the user. |
| D-c17 | **One location for every shard.** Every Auth shard is created with the same location hint: `ember.locationHint` if set, else none. | Cross-shard calls (redirects, reservations, the limiter, the member-user copy) should stay in one region (B12). |
| D-c18 | **Per-user meta on the user's home**, `_ember_auth_user_meta(userId, uver, deletedAt)`:<br>• `uver`, a per-user version that orders profile sync and the org copies (§5.2, §6.3);<br>• a 30-day delete tombstone (§6.2).<br>A user's home is the shard its id's tag names (shard 0 for a legacy id) and does not change in v1, so placement reads the tag (§2.2). | One counter per user orders the member-user copy on O against the `refAdd` answer (§6.3), and lets the app shard apply the newest profile row, a restore's re-sent rows included (§5.2, §10.1). Revision 3 chose it over a per-shard sequence because of moves (RA5, RB1); with one home either would do, and `uver` is kept. The rebalance would add `hv`, `epoch` and a forwarding row on G ([`auth-rebalance.md`](auth-rebalance.md), D-49). |
| D-c19 | **Protocol messages travel in per-pair queues**: durable, FIFO, deduplicated by sequence at the receiver, never parked. Session events and profile sync to app shards never park either: the app shard's runtime records them per user before app code runs, and a session-event gap closes by itself through a resync from the user's home (§5.2, §10.1, A4-4, RB4-3, A5-1, RB5-2). | Today's Auth outbox is one global FIFO that parks a row after 10 attempts (`auth-outbox.ts:35-38,177-180,358`). One down shard would stall every target, and a parked `release`, `userDeleted` or `refDel` would be lost (RA15). A parked session event would wedge its user (A4-4, A4-5), and revision 5 left a lost session event to an operator (A5-1, RB5-2). The per-user waiting table and the separate control queue that revision 6 added for a move's frozen and incoming copies (RB4-4, A5-8) moved with the rebalance to [`auth-rebalance.md`](auth-rebalance.md). |
| D-c20 | **Ember's React Native client adopts `set-auth-token`** **only from an answer for the session still signed in**, as a re-issue that keeps the answer's JWT and fires no identity listener (A5-3, RB5-3). It ships with #328, a standalone fix that lands before c1, not in c1 (D-51). **As built (#328's departures, PR #355):** only from a 2xx answer that names the signed-in user (the body's `user.id` and the `set-auth-jwt` `sub`, each wherever present, at least one present); a device that knows no user yet adopts nothing; a re-issue drops the held grant and takes none from the re-issuing answer (§15 row 23). | At N = 1 an answer already re-issues the token after `change-password` with `revokeOtherSessions` and after multi-session `set-active`, and today such a client is signed out (§15 row 23): Better Auth deletes every session of the user, the current one included, and answers with a new one (`update-user.mjs:173-191`). If the rebalance is built, its re-keyed sessions need the same adoption, and an early release gives apps time to ship a build ([`auth-rebalance.md`](auth-rebalance.md) §11.3.8, RA4, RB2). The user condition comes from Gitar's review of #355: `multi-session/set-active` and magic-link verify can answer **another user's** token, which the `sentSession` condition alone would adopt silently. |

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
| Rate limiter `consume` | **every** `/api/auth/*` request Better Auth's limiter covers (#285/#287; `BA:api/rate-limiter/index.mjs:196-293`). **Not `/get-session`, `/token` or `/ok`**: #287 exempts them by default (`RATE_LIMIT_EXEMPT_PATHS`, `packages/auth/src/options.ts:100-106`). Revisions 1–6 counted one per `/get-session`; D-67 corrects it | one row read and one written, ≈ 0.34 ms (est.) |
| `/get-session` (RB9) | every app launch: `EmberAuthClient` (auth-refresh.md:448) and Better Auth's `useSession` | ≈ 2.56 ms (it signs a JWT and a grant like a refresh) (est.; B1 measured 3.14 ms). Revisions 1–6 added a limiter `consume` of 0.34 ms, which does not exist (D-67): the full-mix estimates below are high by ≈ 0.039 f |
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

**Utilization per shard**, (0.30 + 0.477 f) / N + 0.02, assuming the users and their load are spread evenly: a new environment's users, or an existing app's new users, by D-c3. An existing app's legacy users stay on shard 0 (§11.3):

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
| `/get-session` in the Worker (auth-refresh's follow-up; the DO keeps only its fallback, already counted as reconfirmations; no limiter `consume`, D-67) | 0.30 + 0.141 f | f ≈ 4.8 |
| The first grant minted in the sign-in call (sign-in ≈ 5.4 ms instead of 7.9) | − 0.029 f | f ≈ 1.5 |
| Both | 0.30 + 0.112 f | f ≈ 6.1 |

**No limiter `consume`** (D-67, correcting RC11). Better Auth's rate limiter does not cover `/get-session`: #287 exempts it by default, so a Worker-served `/get-session` keeps today's behaviour by calling nothing. An app that limits `/get-session` keeps it on the DO path ([`get-session-worker.md`](get-session-worker.md) G5, G6). **These levers overstate Q12's gain.** The table keeps the daily renewals in the peak-independent base, but a renewal happens at a session's first request after its mark, which is activity, so it scales with f. With that scaling and B1's measured costs, Q12 changes the N = 1 knee by ≈ 0 at one launch per session per day and by ≈ L× for clients that reach the DO L times a day ([`get-session-worker.md`](get-session-worker.md) §5.2). Q2's verdict (i) is unchanged (D-64).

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
- B2B tenants, since SSO users are homed by email (§6.6).

Four limits do not grow with N, or stop growing:
- **One user, or one org's org-tier rows.** An org's endpoints run on O (§6). `get-full-organization` reads the org, up to `membersLimit` (100) members joined to their user copies, the invitations and the teams. It costs an estimated 1–3 ms, not a `sensitive` check's 0.34 ms. So one O serves an estimated **≈ 330–1,000 such calls/s** (RA18, RB13), which c5 measures. A single tenant's sign-ins spread with its users. Its org endpoints load one shard.
- **Legacy users and orgs.** Users and orgs created before `enable` stay on shard 0 in v1 (§11.3, Q11). An existing app's legacy load does not spread until the deferred rebalance ([`auth-rebalance.md`](auth-rebalance.md)) is built.
- **Profile sync.** Every user create or update is delivered as one `internal.users.sync` mutation to `opts.shard ?? "global:main"` (`packages/runtime/src/auth-outbox.ts:33,193`). A single app shard sustains ≈ 0.8–1.5k mutations/s (PLAN §20, `docs/spikes/remote/bench.md`). With the default target, **sign-ups plus profile updates above ≈ 1,000/s are capped by `global:main`, not by Auth**, whatever N is. That figure is an upper bound, shared with everything else `global:main` serves (RB15). `shard` already accepts a function of the user (for example `user => "user:" + user.id`), which removes the cap. At N > 1, `ember deploy` warns when the default is kept (D-c16, B8).
- **Refresh coverage in the Worker past N = 16** (A4-3). Every isolate holds every shard's window, so their total size is bounded by isolate memory, not by N. With §7.2's sizes it grows N-fold up to N = 16, then stays at ≈ 9.5× the #217 target at an 8× peak with 600 s of cover (≈ 38× at a 2× peak). N = 16 is where ≈ 33 MB of isolate memory runs out, a budget choice (64 MB would move it to N = 32), not a hard limit (A5-4). Refreshes stay in the Worker up to ≈ 21× the target, where the window still covers the ≈ 270 s cadence; past that the spill filter serves ≈ 78 % of them, and the rest go to the DO path, which does grow with N but costs ≈ 7× a Worker refresh. Without Q12 the DOs saturate first at every N ≤ 32, so the window binds only at N = 64. With Q12 the DOs go further, and the window binds from N ≈ 16 at an 8× peak and N ≈ 32 at a 2× peak.

Revision 1's example of a 10k/s sign-up burst at N = 64 was wrong (A-N1, B10). At ≈ 7.9 ms each that is ≈ 79 DO-s/s plus 0.30 for reconfirmations, ≈ 1.26 DO-s/s per shard at N = 64: over the ceiling, not at it.

**These numbers are estimates.** R7 measured the per-call costs with the limiter off. #283's run B1 (authorized, D-48) measures them at N = 1 with (b) and the limiter on, and Q2's switch rule, a budget for the full mix, is B1's decision rule (§21).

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
- `shardOf(id) = bucketOfTag(id) mod N`, or shard 0 for a legacy value. For a user id, that shard is the user's home, for good in v1.
- **The user's bucket** (D-c18). Every hook that places a user-owned row reads the bucket of the user id's tag: sessions (id and token), accounts, factors, passkeys, user-owned API keys and wallets. A legacy user id has no tag and routes to shard 0 (above), so its new rows take a bucket of shard 0, as a create outside a placement scope takes the executing shard's own bucket (below). Revision 6 stored a home bucket `hv` per user for the rebalance, which `auth-rebalance.md` keeps.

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

**Session tokens.** A session token is not an id: `createSession` draws `generateId(32)` (`BA:db/internal-adapter.mjs:343`). Ember's `session.create.before` hook replaces the token with `tag(v) + random(29)`, with `v` the user's bucket. Better Auth lets a create-before hook return new data, which is merged over the generated row before the insert (`BA:db/with-hooks.mjs:19-21`); the token is generated at line 343, before that hook runs, so the hook's value wins. That answers freecorps-review's question on line 82. c1 tests it against 1.7.28.

**The Worker must accept 33-character tokens.** `isSessionTokenShape` (`worker.ts:158`) checks for 32 characters today and gains 33. This is a *behavior* row in §15. It ships in c1, before any shard exists, so a rollback to c1's Worker still accepts tagged tokens.

**API keys** (A16). The apiKey plugin's `customKeyGenerator` receives only `{ length, prefix }`, before the adapter's create (`@better-auth/api-key/dist/index.mjs:779,852`), and legacy key lengths vary with `defaultKeyLength`. A tagged key therefore ends with a fixed suffix: `<prefix><random>-e<v in 3 base-36 characters>`. A key without that 5-character suffix is legacy and routes to shard 0 (§11.2). The default generator draws from `a-z` and `A-Z` only (`index.mjs:2398-2399`), so a legacy key from it never ends with that suffix.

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
| user, created by a flow that runs on X for another reason (an OAuth callback that runs where its state is, IdP-initiated SAML, phone or SIWE sign-up routed by another key) | `(v_k − v_k mod N) + X`, with `v_k` the bucket of the flow's first unique key: email, phone or wallet. The high bits are kept, so a later rebalance ([`auth-rebalance.md`](auth-rebalance.md)) could move the user to its natural shard. |
| user, anonymous | a random v with `v mod N = X`, the random shard the request was sent to |
| session, account, twoFactor, passkey, user-owned apiKey, walletAddress, user-referenced subscription | the user id's v (a bucket of shard 0 for a legacy user, §2.2) |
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
- A keyed request takes at most one redirect, as in revision 2. A user never changes shards in v1, so no other request is redirected.
- The Worker follows one redirect. A second is a 500 (`AuthRouteLoop`). Revision 6 followed up to 3, for the `moved` answers of the deferred rebalance ([`auth-rebalance.md`](auth-rebalance.md) §11.3.2).

### 3.1 Route keys, in the order they are tried

**Precedence** (CodeRabbit r4826897962). A request runs where the row it acts on lives. Each rule names at most one route key, and these are tried in order: the id the endpoint names (step 1a), then the session (step 1b), then the steps below. The session of a request that runs elsewhere is read from its home by tag, outside any transaction (§4.2).

Example: `accept-invitation` names `invitationId`, so it runs on O, and O reads the caller's session from H.

1. **A tagged credential or id.**
   1. An id in the path, query or body that the endpoint's rule names: `organizationId`, `invitationId`, `memberId`, `teamId`, `referenceId`, `userId`, `id`.
   2. Otherwise, the caller's own credential:
      - the session token from the cookie or the bearer header;
      - the JWT `sid` (for the `sensitive` path, `lookupSession`, `worker.ts:503-546`);
      - an API key (`x-api-key`, `apiKeyById`, `worker.ts:559-571`).

   A legacy, untagged value routes to shard 0, which serves it.
2. **A directory key** from the body, for endpoints acting on an identity that is not yet in a session:
   - email (`/sign-in/email`, `/sign-up/email`, `/request-password-reset`, `/send-verification-email`, `/email-otp/*`, `/sign-in/magic-link`, `/sign-in/sso` with an email);
   - username (`/sign-in/username`);
   - phone number (`/phone-number/*`);
   - wallet address and chain (`/siwe/*`);
   - org slug (`/organization/check-slug`);
   - SSO providerId or domain (`/sign-in/sso` without an email, `/sso/saml2/sp/acs/:providerId` for IdP-initiated SAML);
   - the Stripe customer or subscription id, read from an unverified webhook body (`/stripe/webhook`; the DO verifies the signature).

   The Worker sends the request to `D(key)`. That shard looks the key up and either runs the request (no entry, or the entry's home is itself) or answers the redirect to the home.

   **Sign-in by email** keeps today's two calls in the common case. (As built, every sign-in by a directory key at N > 1 makes three: A18's pad adds a discarded lookup on another shard when D answers itself, c4a-11.) The Worker's `credentialHash` RPC (`worker.ts:440-501`) goes to `D(email)`, which answers either:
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

      So a returning user's OAuth callback creates its session locally, not by a remote write (B17). That includes a user who signed out or whose session expired, which is the common case for a sign-in start. A start without the hint (a new browser or device) goes to a random shard.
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
| `/sign-in/email` | email, then `credentialHash` redirect | 3 at N > 1 as built: `credentialHash` on D, then on the home (a user homed away from its email's shard) or A18's pad on a fixed other shard (c4a-11), then the sign-in. 2 at N = 1, as today |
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
| `/api-key/*` | session tag, or the `organizationId` named in the body. `/api-key/verify` and API-key-authenticated requests use the key's suffix tag (legacy keys: shard 0). | 1 (2 for an org key created from another shard) |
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
- legacy users, who stay on shard 0 (§11.3).

They stay where they are in v1; the deferred rebalance would move them to their email's shard ([`auth-rebalance.md`](auth-rebalance.md)). A user's session-tagged endpoints, which are the hot ones, never redirect.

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

**A placement value routes to its tag's shard**, and a legacy value to shard 0. Rows never change shards in v1, so the tag's shard holds the row. Revision 6's router checked local presence first, for the ids of users the rebalance moved (RA1); that check moved with the rebalance ([`auth-rebalance.md`](auth-rebalance.md)). The router is the only code that knows N. At N = 1 it is not installed (§15 *behavior*).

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
- **the keys whose directory lookups missed earlier in the same request, outside any transaction** (D-77: a miss read for a need inside a transaction reserves nothing, since its row may be committed by another shard). This is what covers OAuth. `handleOAuthUserInfo` looks up the account owner (`findAccountOwnerByKey`, `BA:oauth2/link-account.mjs:111`) and the user by email before it opens its transaction (`link-account.mjs:316-329`, `createUser` then `createAccount`). Both lookups miss for a new user, so the email and the account key are reserved before the transaction, and the first run commits.

A miss that never reaches a transaction reserves nothing. A sign-in to an unknown email opens none, so lookups still never reserve (B13).

**Bound.** Every re-run satisfies at least one need that stays satisfied: a grant kept, a read cached. So an endpoint with K distinct unmet needs completes in **at most K + 1 runs**, without contention and without `AUTH_BUSY`. The wrapper allows K ≤ 8, and a ninth distinct need is a bug (`AUTH_BUSY`, logged). Revision 2's fixed limit of 3 runs was used up exactly by a new OAuth user (RB4).

| Endpoint (Better Auth 1.7.28) | Transaction | Keys | Runs |
|---|---|---|---|
| `/sign-up/email` | `BA:api/routes/sign-up.mjs:144` | email (co-located), username (pre-reserved) | 1 |
| OAuth callbacks, idToken sign-in | `BA:oauth2/link-account.mjs:316-329` | email and account key, reserved from the lookups' misses at 111-130 | 1 |
| SSO callbacks (SAML ACS, OIDC) | `@better-auth/sso` `index.mjs:3001`, `3945`: the lookups run inside the transaction | a new user: each key held elsewhere is a lookup need, then a reservation need; an existing user homed elsewhere: its reads, then the account link written first (D-77) | at most 5 (K = 4), a new user with both keys held elsewhere or an existing user whose account key's directory shard is H; an existing user whose account key's directory shard is the executing shard, 4 (its owner lookup answered here, and that answer kept for the re-runs: review A3 on #376); c3b as built, c3b-3 |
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

**Deferred writes** (a write to another shard's row inside a transaction). They are sent just after the local commit, **before the answer is returned**. Within the run that defers them, the run reads its own writes: a deferred update of a row, by its id, is applied to that row in every later answer of the run (the reads a need kept, the lookups, a later deferred update's answer), as one shard's transaction would read it (review A4 on #376). Later in the request, after the commit, a read goes to the target, which has applied them. A failure (a timeout or an error from the target) turns the answer into a 500 (`AuthPartialCommit`, logged with the flow), while the local part stays committed. **After a partial commit the request writes nothing more:** every later write in it is refused (its reads still run), so a compensating write in a caller's `catch` cannot undo what the commit kept (review A-2 on #374). A deferred update answers before the target has run: a listed one (every caller inside a transaction drops its answer) answers `null`; any other reads its row outside the transaction as a need (c3b) and answers the row as the update leaves it. A write on another shard inside a transaction that sets a directory key is refused (`AuthNotRoutable`), with one exception, the write-first need below (D-77). Each such flow, and what a retry does:
- **accept-invitation** (`BA:plugins/organization/routes/crud-invites.mjs:295`) runs on O. The member and the invitation are on O, plus `setActiveOrganization` on H's session (deferred) and, for an invitation to one team, `setActiveTeam`, whose answer Better Auth reads (`setSessionCookie`): c3b's. On a partial commit the member and the `accepted` invitation stay (Better Auth's revert to `pending` is refused), so a retry of the accept finds no pending invitation and adds no second member; `set-active` fixes the session.
- **SSO callbacks** (`@better-auth/sso/dist/index.mjs` transactions at 3001/3020 for SAML, 3945/3965 for OIDC) run on the user's home (§6.6). The member provisioning on O is deferred. On failure the user signs in again: the user and account exist, and provisioning checks the member row before it creates one.
- **Deletes that cascade across shards** (§6.2) are written to the outbox, not deferred, so they survive a crash.

**The write-first need** (D-77, a departure from D-c6's "writes to another shard are deferred"). One write on another shard inside a transaction is not deferred: an `account` create that links a provider identity to an existing user homed elsewhere (SSO's transactions wrap `handleOAuthUserInfo`, so its link to a user on H runs inside a transaction on X). Deferring it would let H reserve the account key after X committed (review A-7 on #374). Instead the create is a need: the run rolls back, the create is sent to the user's home outside the transaction (the home reserves the key as the committing shard and commits the row in its own transaction), and the next run gets the kept answer at the same site, sending nothing. It is narrow and fails closed:
- only that model and operation (`WRITE_FIRST`); every other key-setting write on another shard inside a transaction stays refused;
- not when the app has a `databaseHooks.account.create.before` hook, which could change the row after Better Auth checked the identity it links: that link stays refused (`writeFirst: false`);
- a re-run whose write at that site differs (model, pinned id or data, every column but `createdAt` and `updatedAt`) is refused, never answered with the kept answer of another write;
- a transaction that fails, or commits without reaching the site again, after the write leaves the row committed on its shard and logs `AuthWriteFirstKept`, the mirror of `AuthPartialCommit`.
Every check Better Auth makes on the identity (the provider's trust, the verified local email, the account owner) runs before the write; what can throw after it decides the session, not the link (the admin plugin's ban check and the app's `session.create.before` hooks, a later need that cannot be met, a router failure). So a link left by a failed run is one the same request was allowed to make (c3b as built lists the cases).

**Hooks.** `databaseHooks` run on the executing shard, where Better Auth calls them.
- Ember's own profile-sync hook skips a row whose owner is not local.
- The owner's journal trigger and its `rowOp` hand the row to the owner's outbox, with the user's `uver` (D-c18). H is the only writer of that user's journal. Receivers apply a user's rows by `uver` (§5.2), not only in the outbox's order (PLAN §9, contracts.md "Auth").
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
- **`_ember_auth_bindings(kind, key, owner, bid, PRIMARY KEY (kind, key))`**: the key bindings of the rows on this home. `bid` is the binding id. It is written in the same transaction as the row change that sets or clears the key. Nothing else touches it. A profile update that leaves the key alone does not change the binding (A9).

**The binding id.** Each acquisition of a key draws a fresh 128-bit random request id r (`crypto.getRandomValues`), in memory, outside any transaction. If the row commits, r becomes its binding id. This holds for the co-located path too, which draws an r it never sends.
- Ids are never reused, after an abort or a crash, because nothing that can roll back produces them. Revision 1 drew `(home, seq)` from a counter inside the transaction (A1, B1); freecorps-review's "counter reset" concern no longer applies.
- A release, a `held` answer and a `free` answer all name the binding id, so a message about one binding can never act on another (B3's VREUSE, CodeRabbit r4826898059).

**Commit triggers.** Each owner model gets a trigger on INSERT and on UPDATE of a key column. The commit refuses (`RAISE(ABORT)`) unless `_ember_auth_bindings` has `(kind, new key, owner = NEW.id, bid)` with one of these:
- a grant `(req = bid, kind, key)` in state `g`, which the trigger sets to `u`; or
- when this home is D(key), a local entry `(kind, key, home = self, owner = NEW.id, req = bid)` written in the same transaction.

The grant is therefore bound to its own request, not to any grant for the key (CodeRabbit r4826898018). A fenced or used grant cannot be reused, and a path that skips the adapter's check cannot commit a key it does not hold (the `commit-without-grant` seeded bug).

**Exemptions.**
- None (D-75). The generated email of an anonymous user is reserved like any email: co-located when its directory shard is the user's home, a remote reserve otherwise (c2-4). An earlier revision exempted it as "unique by construction" (A17), but that holds only against other generated emails: a sign-up that types the address in, on another shard, found no entry and committed a second row (review A-1). At N > 1, `defineAuth` still refuses a custom `generateRandomEmail` (D-c10).

Revision 6 also exempted a move's inserts, through the move's guard on every commit trigger; that exemption moved with the rebalance ([`auth-rebalance.md`](auth-rebalance.md)).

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
6. **Release.** A delete, or a change of the key (a new email), removes the binding and writes `release(kind, key, h, bid)` to h's queue for D, both in the row change's transaction. D clears the entry only if its `req` is `bid`, whatever its `home` (the `release-without-binding` seeded bug).
7. **Check (D's query).** For a pending entry older than 30 s, or a disputed one, D asks its holder `query(kind, key, r)`. The holder answers in one atomic step:
   - `held`, naming the owner, when `_ember_auth_bindings` has `(kind, key, owner, bid = r)` and the owner row still holds K;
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
- Revision 6 added two things for a move: a control queue of its own per pair, and a per-user waiting table (`_ember_auth_waiting`) that keeps a message for a frozen or incoming copy from holding its pair's FIFO (RB4-4, A5-8). Only a move's copies make a user message wait, so both moved with the rebalance ([`auth-rebalance.md`](auth-rebalance.md)).

**Deliveries to app shards, by kind** (A4-4, RB4-3, Q9). Today's outbox parks a delivery after 10 attempts (`auth-outbox.ts:35,357-360`). At N > 1 they are per target, and:
- **Never parked: session events (#235's `session` triggers) and profile sync (`internal.users.sync`).** The app shard's runtime records each delivery in a per-user inbox, `_ember_auth_inbox(source, userId, seq, msg)`, in a transaction of its own that runs no app code, and acknowledges it. A delivery therefore never fails on app code, and the pair's queue never waits for it. The two kinds then apply differently (A5-5, RB5-4):
  - **Session events wait for gaps.** They carry `sev`, dense per (user, target), and apply in `sev` order (§10.1). A gap that does not fill within 10 minutes, or one left by a restore of the app shard, is closed automatically by a resync from the user's home, with no operator step (§10.1, A5-1, RB5-2).
  - **Profile sync never waits for a gap.** It carries `uver`, which has gaps at a receiver by design (a `shard` function that sends some of a user's rows elsewhere, a crash recovery that sends the current row). The runtime applies the newest `uver` present for the user and drops older entries, under the app-side check below: last writer by `uver`, never strict order.
  - **A failing subscriber.** One that throws is retried for that user with backoff, which delays only that user's later entries of the same kind. After 10 failures the entry is reported on the status page, `stuckSessionEvents` or `stuckProfileSync` by kind, and retried until it succeeds or an operator skips it with `ember auth events skip <userId> --kind session|profile`, which records the skip. A newer profile row supersedes a failing older one by itself, so `stuckProfileSync` lists only a user whose newest row fails. The skip is the last resort for a subscriber that keeps throwing; a gap is never skipped by hand. Nothing is lost silently.
- **Parked as today, per target: replica deliveries and the other #235 model triggers**, which carry no per-user order. A parked row blocks nothing behind it.

The inbox's rows and its per-user sequence rows have the retention §10.1 states. The inbox costs a transaction of its own per delivery on the app shard (§13, A5-11).

**The app-side check of profile sync** (W5, RB3-18, CodeRabbit r4830239351; revision 6's §11.3.4, kept here). The runtime's `internal.users.sync` handler (c5c) keeps `_ember_auth_sync(userId, uver, deleted, at)` on the receiving app shard. It is checked in the same transaction as the app's mutation:
- a row with a `uver` not newer than the stored one is dropped;
- a delete leaves a tombstone with its `uver`, so a late older update cannot re-create a deleted user;
- the ordering is per user, not per Auth shard.

**Late rows are reconciled, not dropped.** Sync rows carry `at`, the commit time on the home, and tombstones are kept for 30 days. A row older than 7 days is not applied blindly, because a tombstone it would have to be compared with may be gone. Instead the receiver asks the user's home for the current row (`userForSync`, routed by the user's id) and applies that answer under the `uver` check. The home answers `userDeleted` from its meta tombstone, or, after that is gone, from the absence of the row, since ids are never reused. An app shard or outbox stalled for more than 7 days therefore converges on the current row. §14 lists it.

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

`packages/auth/test/directory-model/reservation-model.ts` (moved from `docs/spikes/auth-sharding/` in c2; Appendix C, "c2 as built") checks the protocol with the explicit-state checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`).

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
- the deferred writes of §4.2, which are not part of uniqueness.

A user's move, which changes an entry's `home` and never its binding, is the deferred rebalance's, checked by its model R ([`auth-rebalance.md`](auth-rebalance.md) §11.3.6, RC1, RB3-1).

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

c7 adds `rebuildWithoutUserFks(table)` instead. It runs once per table, in chunks, from shard 0's alarm, while `enable` holds Auth writes paused (§11.2 step 4, RB3-4: never in the boot). Each table's progress is a row of `_ember_auth_enable(step, table, state, cursor)`, with state `pending`, `copying` (from step 1 to the final transaction) or `rebuilt`, written in the same transaction as the step that changes it, so a crash or an eviction resumes from the cursor.

**Index names** (A4-1, RB4-2). SQLite index names are global to the schema, and there is no `ALTER INDEX … RENAME`. `ddl.ts` names indexes `<model>_<col>_idx` and `<model>_<col>_unique` (`ddl.ts:148,247`), so the new table cannot take the old table's names while the old table exists. **The N > 1 DDL gives the indexes of the four tables names of their own, with an `_s` suffix** (`member_userId_idx_s`, …), at every N > 1 and on every shard. Step 1 builds them on the empty new table, and the copy maintains them row by row. The old names stay with the old table, renamed away in the final transaction and dropped when it is drained, and never collide with the `_s` names. So the final transaction builds no index, and the rebuilt table's index set is exactly what the N > 1 DDL expects: the next `migrate()` creates nothing. Revision 4 said "with the table's indexes" and named neither choice: building the final names in the final transaction is O(rows) inside the one transaction that holds shard 0, and temporary names would make the next `migrate()` build the final ones at boot, inside `blockConcurrencyWhile`, beside duplicates.

**The boundary** (A5-7). The omitted foreign keys and the `_s` names exist only in the SQL the N > 1 DDL emits. `tableSpecs` stays as it is: `codegen.ts` derives replica indexes from `f.references || f.unique || indexed`, so a change there would change every org shard's replica schema.

The steps:
1. `CREATE TABLE <t>__ember_new` with the N > 1 DDL (no user foreign key) and its `_s` indexes, and the state `copying`;
2. `INSERT INTO <t>__ember_new (<columns>) SELECT <columns> FROM <t>` in chunks by `rowid`, at full speed, with the cursor in `_ember_auth_enable`. Nothing else writes `<t>` while Auth writes are paused, so revision 6's capture trigger (which applied the app's concurrent writes to the new table, A4-11) is gone (D-53);
3. one short final transaction, in this order (CodeRabbit r4830965179):
   1. collect **every trigger and view whose body references `<t>`**, with #303's `dependents()` (`packages/auth/src/refresh/keys.ts:642-690`; module-private today, so c7 exports it or moves it to a shared module, RB5-15), which matches identifiers by name, transitively, and returns them in `sqlite_master` order. That covers the table's own journal triggers (`ddl.ts:364-384`) and other tables' triggers alike: `team`'s BEFORE DELETE replica trigger (`bdel`) reads `teamMember` (RC14). The indexes on `<t>` that `dependents()` also returns are not re-created: they go with the table, and the new table has its own. No second trigger scanner is written (A4-1, RB4-2);
   2. drop every one of those triggers and views, including the ones on other tables;
   3. `ALTER TABLE <t> RENAME TO <t>__ember_old` (RB5-7);
   4. `ALTER TABLE <t>__ember_new RENAME TO <t>`;
   5. re-create the triggers and views from the SQL read in 1, then the cascade trigger (below), and set the state `rebuilt`.

   **Draining the old table** (RB5-7). Revision 5 dropped `<t>` inside the final transaction. Nothing references the four tables, so no cascade runs, but `DROP TABLE` still frees every page of the table and its indexes, O(its size), inside the one transaction that holds shard 0, at N = 1, where shard 0 is the whole Auth tier. As #303's `recover()` does for `jwks` (`refresh/keys.ts:706-776`), the final transaction renames the old table away instead, which is O(1): its dependents are already dropped, so the rename has nothing to re-parse. Shard 0's alarm then deletes `<t>__ember_old`'s rows in throttled batches of 2,000 and drops the empty table, after the switch (§11.2 step 6), since step 5's verify compares against it. Its N = 1 index names stay with it until then and collide with nothing, since the new ones are `_s`. `__ember_old` is covered by boot's reserved `__ember_` infix, and the drain resumes after a restart and may run past the deploy to N > 1. c7's workerd test measures the final transaction's duration at a representative size (100k members).

   **Why this order.** With `legacy_alter_table` off, SQLite's default since 3.26, `ALTER TABLE … RENAME` re-parses every trigger and view in the schema and rewrites their references to the renamed table. A trigger that still names `<t>` would be rewritten to name `<t>__ember_old` (with the pragma off) or would fail the second rename (`bdel` naming a missing `teamMember`). With every referencing trigger gone at the renames, no trigger names `<t>`, `<t>__ember_old` or `<t>__ember_new`, the renames have nothing to rewrite, and they succeed with the pragma on or off. The rebuild never sets the pragma. The re-created triggers name `<t>`, the rebuilt table. If a step fails, the transaction rolls back, and the old table, its foreign keys and its triggers are intact.

**No deploy during the rebuild** (D-53). Revision 6 ran the rebuild live over hours or nights, so a deploy could change the auth schema mid-rebuild, and boot needed a per-table expectation (`pending`, `copying`, `rebuilt`) with an additive-change path, the tables created mid-enable and a downgrade floor (A4-1, A5-7, RB5-8, RB5-16). Under D-53 the rebuild runs inside `enable`'s pause, and the registry lock that `enable` holds makes every `ember deploy` refuse until the switch (§11.2), so boot keeps the expectation of the configured N, and those cases are gone. Two lines stay: objects with the reserved `__ember_` infix (`<t>__ember_new`, its `_s` indexes, `<t>__ember_old`) are never reported as unknown or dropped by boot, and a deploy made outside the CLI during the pause (which ignores the lock) is the operator's to abort, since `enable --abort` restores shard 0 to its bookmark.

The copy writes only to `<t>__ember_new`, which has no journal triggers, so it is not journaled as deletes and inserts, and the replicas see nothing. None of the four tables is referenced by another table's foreign key, so the drop cascades nowhere.

**The cascade from the moment the foreign key is gone** (CodeRabbit r4830965233). Until step 3, `<t>`'s foreign key still cascades a user delete; no user is deleted while Auth writes are paused. Step 3's transaction also creates `<t>__ember_user_cascade`, an `AFTER DELETE ON user` trigger that deletes the rows of `<t>` naming the deleted user: `member`, `teamMember` and `ssoProvider` by `userId`, `invitation` by `inviterId`, which is what the four `ON DELETE CASCADE` clauses did. The trigger stays at N > 1, on shard 0 and in the N > 1 DDL of every shard: it is the local half of the cascade, for the org rows on the user's own home, and the `userDeleted` fan-out below is the remote half. Both deletes are idempotent, so a row reached by both is deleted once. `PRAGMA foreign_keys` is not touched, since DO SQLite does not allow changing it inside a transaction. The new table's remaining foreign keys (to `organization`, `team`) are checked as the rows are inserted, and they hold already.

**Test** (c7): a populated N = 1 database (members, teams, team members, invitations and SSO providers, with foreign keys) is rebuilt by the function. The test then checks that:
- the row sets are identical, by a digest of every row;
- `PRAGMA foreign_key_list` lists exactly the expected keys;
- **the index set** (names and SQL from `sqlite_schema`) equals what the N > 1 DDL expects: every `_s` index present, no N = 1 name, no `__ember_` object and no duplicate left (A4-1, RB4-2);
- **the set of triggers (names and bodies) is identical** to the set before the rebuild, plus the cascade triggers (RC14, CodeRabbit r4832057497);
- the final transaction succeeds with `legacy_alter_table` off and on, with `team`'s `bdel` present, and a deliberately failed step rolls everything back (CodeRabbit r4830965179);
- **the next `migrate()` is a no-op**: running `planMigration`'s statements leaves `sqlite_schema` byte-for-byte unchanged, both with the N > 1 options after every table is rebuilt and with the N = 1 options before the first table is rebuilt (A4-1, RB4-2). `planMigration` itself always emits `CREATE INDEX IF NOT EXISTS` for every existing table, so "returns no statement", revision 5's wording, cannot hold (A5-7);
- `<t>__ember_old` is drained by the alarm after the switch (RB5-7);
- a crash at every chunk and between every pair of steps resumes from `_ember_auth_enable`'s cursor, and the final digests match;
- a user deleted at N > 1 leaves no row of the four tables naming them on the user's home (CodeRabbit r4830965233);
- no journal row was written;
- the organization plugin's flows pass against the result.

A workerd test runs the same rebuild, and the boot between two rebuilt tables, on a real DO.

**The cascade they gave**, replaced by an outboxed fan-out. `internalAdapter.deleteUser` (`BA:db/internal-adapter.mjs:292-316`) deletes sessions and accounts itself and relies on the cascade for the rest. That path is reached from `/delete-user`, admin `remove-user` and the anonymous plugin's delete-on-link.
1. **H knows every shard that references a user.** `_ember_auth_refs(userId, shard, PRIMARY KEY (userId, shard))` on H lists each O that holds a row referencing the user: a member, a teamMember, an invitation by the user, or an SSO provider the user registered.
   - **O registers before it commits** (RA7, RB7, RC2, RB3-8). Before the transaction that stores the first row referencing U, O sends a synchronous `refAdd(U, O, v)` RPC to U's home, routed by U's id like any request, never from inside a transaction:
     - **from the route**, before the endpoint runs, for the user the route names: accept-invitation registers the session's user; add-member and add-team-member the body's `userId`; SSO provisioning the provisioned user; invite-member the inviter. Better Auth creates those rows inside its transaction (`BA:plugins/organization/routes/crud-invites.mjs:295-337`, `adapter.mjs:640-699`), so a registration there would be a cross-shard call inside a transaction. accept-invitation marks the invitation accepted before its transaction (`crud-invites.mjs:289-294`), and the route registers before that, so a failed registration (`AUTH_BUSY`, H down) answers before the invitation changes, and the user can retry;
     - **as a recorded need** for any other create on O that references a user not registered for this request: the wrapper rolls back, calls `refAdd` outside the transaction, and re-runs (§4.2). It counts as one of the K needs.

     `v` is O's ref counter. H records O in `_ember_auth_refs`, in its own transaction, and answers with one of:
     - U's row and `uver`;
     - `userDeleted`, when U's meta row is a tombstone.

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

The route's registration and the recorded need give the same message sequence as add-member's: register, then commit within 60 s. That is the sequence the rebalance's model R checks for add-member, with a delete at every interleaving (jobs R2 and R3 of `docs/spikes/auth-sharding/move-model.ts`, [`auth-rebalance.md`](auth-rebalance.md) §11.3.6), so the race argument above covers them. It is argued, not modeled per endpoint (RC2). A `refAdd` for a user H has never heard of, or whose tombstone has expired, is answered `userDeleted` (RC22), since ids are never reused.

So no member row and no copy of a deleted user's personal data survives the `userDeleted` delivery, which takes seconds, or longer while O is down. Revision 2 left them forever. Model R seeds the old protocol as `refadd-async` ([`auth-rebalance.md`](auth-rebalance.md) §11.3.6).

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

**How the copy is fed.** H is the only writer of a user row. Every change increments the user's `uver` (D-c18). Revision 2 used `hseq`, a per-shard sequence, which would restart low on a move's target (RA5, RB1 case 3).
1. **A row referencing user U is added on O** (accept-invitation, add-member, SSO provisioning, an invitation by U, a team member). The `refAdd` RPC of §6.2 answers U's current row with its `uver`. O writes the copy row in the same transaction as the member row, unless O already references U.
2. **While that request is pending**, O keeps the newest user row it receives for U. The rebalance's model R found this: without it, an update that H sent between the registration and O's commit was dropped as "not referenced", and the copy stayed stale.
3. **Every later change of U on its home** is sent, with its `uver`, to each shard in `_ember_auth_refs`, through the home's queue for that shard (§5.2).
4. **O applies a user row only if U is still referenced on O, or has a pending add, and the row's `uver` is higher than the copy's.** Re-deliveries, reorders and the `refAdd` answer all converge to the newest row.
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

**Deletes leave a tombstone** (RB14, RC12, RB3-9). A delete keeps the mirror row as a tombstone with its `oseq` and no columns. "My orgs" skips tombstones, and an upsert with a lower `oseq` is dropped. Old upserts can arrive after the delete by two channels: the direct send before the answer (below) and the queue's re-send. (Revision 6 had a third, a message forwarded through G after a move, which went with the rebalance.) **The tombstone is kept 30 days**, the user tombstone's lifetime (revision 3 kept it 10 minutes, which a shard down for longer on one path defeated).

**Old upserts are reconciled, not applied** (CodeRabbit r4830965196). 30 days bounds the tombstone, not the messages: a queue never parks, so a shard down for longer could deliver an upsert after the tombstone it should be compared with is gone. Every mirror message therefore carries `sentAt`, O's commit time, fixed when it is first written and kept by every re-send and every forward, as a reserve's `sentAt` is (§5.2). H applies a message younger than 7 days under the `oseq` check. One older than 7 days is not applied: H asks O for the current rows of (U, org), its member row, its team memberships and O's current `oseq`, or "none", and applies that answer under the `oseq` check. The bound holds because an upsert overtaken by a delete was committed before it: if it arrives younger than 7 days, it arrives less than 7 days plus the clock skew after the delete, well inside the tombstone's 30 days. O is authoritative and never moves in v1, so the answer is current. If O is down, the message waits in the queue and the read is retried. This is the rule of the profile sync (§5.2, RB3-18), applied to the mirror.

For a flow that answers the acting user, the row is sent right after the commit, before the answer, so the next request from that client sees it. Those flows are:
- accept-invitation;
- create;
- leave;
- remove-member, when it acts on oneself.

The outbox also re-sends the row after a crash.

**What it serves:**
- **`/organization/list`** ("my orgs"). The plugin's `listOrganizations` reads `member where userId` with `join organization` (`BA:plugins/organization/adapter.mjs:483`). On H the router answers it from the mirror's full org rows, exactly as Better Auth returns them: **1 DO call**, local.
- **`/organization/list-user-teams`** (`listTeamsByUser`, `teamMember where userId`, `adapter.mjs:615`), for the caller. Also from the mirror's full team rows: 1 call.
- **`/organization/list-user-teams?userId=<another member>`** (RB3-6). The clause `teamMember where userId = other` routes to the other user's home by that id's tag, as a remote read outside any transaction, and that home answers from its mirror. 3–4 DO calls: the request on H, Better Auth's reads of the requester's and the target's member rows on O (`BA:plugins/organization/routes/crud-team.mjs:470-496`), and the read on the other user's home (A4-14).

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
- **IdP-initiated SAML, and starts by domain or providerId without an email**, run on O, the only shard that can find the provider. They create a new user on O, with a `v` that keeps its email bucket's high bits (§2.3). Those users stay tenant-concentrated on O in v1; the deferred rebalance would move them to their email's shard ([`auth-rebalance.md`](auth-rebalance.md)).

**The per-tenant ceiling** (RA18, RB13). One shard carries a tenant's org endpoints, plus the users that IdP-initiated SAML homed on O, with their sign-ins, sessions and refreshes. `get-full-organization` reads:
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
- **Each shard's window has a fixed size, chosen from N** (RC4, RA2, A12, A4-3, CodeRabbit r4826898080 and r4830239293). (b) gives one snapshot a window of 16 pages of 4,096 rows, a spill filter of 2²³ bits (1 MiB) over a 23-bit index, and a spill cap of 2²⁰ keys (auth-refresh §3.3). Revision 2 cut all three to 1/N per shard, which starved shard 0: it carries every legacy session, for good now that the rebalance is deferred, and its window covered less than the ≈ 270 s refresh cadence (RA2). Revision 3 sized each shard by its measured feed rate, so a shard's sizes could change while (b)'s caches held a filter of the old size (RC4). Revision 4 chose P from N so that all shards together covered the #217 target, which capped the total at ≈ 1.2× the target for every N from 2 to 32 (A4-3). Revision 5:
  - **Shard 0 keeps (b)'s sizes for good**: 16 pages, 2²³ bits, 2²⁰ keys, at every N. It never has to change them, at `enable` or later.
  - **Shard k > 0 gets P = min(16, 256 / N) pages**: 16 up to N = 16, 8 at N = 32 and 4 at N = 64. Up to N = 16 each shard covers what one DO covers today, and the isolate never holds more than 268 pages.
  - **Filter and spill cap**: 2¹⁹·P bits, over the low `19 + log₂ P` bits of (b)'s 23-bit index, and 2¹⁶·P keys (16·P folded pages). That is (b)'s ratio, so the false-positive share at the cap stays at auth-refresh's 22 %.
  - **The size is part of the feed's identity.** N is sticky (§11.4), so no shard's sizes change in v1: shards k > 0 are created at `enable` with their sizes, and shard 0 never changes. A later change of N that changes P is a real gap: the shard takes a new epoch (auth-refresh D-b14), so no cached page or filter of the old size is ever used.
  - **No sizing by load.** Revision 3's growth and shrink by measured rate are withdrawn.
  - **A compact isolate index at N > 1** (c4). (b) keeps a window page as its 4,096 wire rows in `seq` order and scans them (57,344 bytes per page, 16 pages ≈ 0.9 MB; corrected by c4b as built: the ≈ 375 KB index per page this note assumed was never built). At N > 1 the isolate keeps each page as the same rows `(seq − 4096n, Kf(k)[0..12])`, 14 bytes each, sorted by key: 57,344 bytes per page, searched by bisection (12 steps). It is built once per page per isolate from the page the DO already sends, so nothing changes on the wire or in the DO. At N > 1 every shard's pages use it, shard 0's 16 included; N = 1 keeps (b)'s scan (D-84).

  **Coverage and memory** (A4-3; recomputed in revision 6 for Mira r4832637587 and r4832637620). At a peak factor f the #217 target writes ≈ 23·f feed rows/s in all (184/s at f = 8), so 3.37·f pages cover 600 s, twice the refresh cadence. With users spread evenly, each shard k > 0 carries 1/N of that and covers N·P / (3.37·f) times the target.
  - **One page cost for every row at N > 1**: 122,880 bytes (≈ 123 KB), the 57,344-byte compact index and its 65,536-byte filter share (2¹⁹ bits per page, (b)'s ratio). Shard 0's pages cost the same: at N > 1 they use the compact index too, and its 2²³-bit filter over 16 pages is the same 64 KiB per page.
  - **Pages in the isolate**: shard 0's 16 plus (N − 1) × P, and memory = pages × 122,880 bytes (MB below are 10⁶ bytes).
  - **N = 1** keeps (b)'s scanned rows, the same 122,880 bytes per page (corrected by c4b as built; this note had ≈ 440 KB for an index (b) never built). Its cost is time, not memory: a grant at the window's bottom scans all 16 pages (`docs/PERFORMANCE.md`).

  The last column is §1's DO capacity, N / (0.30 + 0.477·f) times the target, or N / (0.30 + 0.180·f) with `/get-session` in the Worker (Q12):

  | N | P | Pages: shard 0 + others | Page cost | Memory | Coverage, f = 8 (× target) | Coverage, f = 2 | DO capacity, f = 8 (without / with Q12) |
  |---|---|---|---|---|---|---|---|
  | 1 (today) | 16 | 16 + 0 | 122,880 B ((b)'s scanned rows; corrected by c4b as built) | ≈ 2.0 MB | 0.59 | 2.4 | 0.24 / 0.57 |
  | 2 | 16 | 16 + 16 = 32 | 122,880 B | ≈ 3.9 MB | 1.2 | 4.7 | 0.49 / 1.15 |
  | 4 | 16 | 16 + 48 = 64 | 122,880 B | ≈ 7.9 MB | 2.4 | 9.5 | 0.97 / 2.3 |
  | 8 | 16 | 16 + 112 = 128 | 122,880 B | ≈ 15.7 MB | 4.7 | 19 | 1.9 / 4.6 |
  | 16 | 16 | 16 + 240 = 256 | 122,880 B | ≈ 31.5 MB | 9.5 | 38 | 3.9 / 9.2 |
  | 32 | 8 | 16 + 248 = 264 | 122,880 B | ≈ 32.4 MB | 9.5 | 38 | 7.8 / 18.4 |
  | 64 | 4 | 16 + 252 = 268 | 122,880 B | ≈ 32.9 MB | 9.5 | 38 | 15.5 / 36.8 |

  Key caches add a few KB per shard. **≈ 33 MB at N = 64 is confirmed** (268 × 122,880 B = 32.9 MB), under 30 % of the isolate's 128 MB, and it does not depend on which shards are at their peak. Revision 4's ≈ 35 MB was a different sizing at an assumed ≈ 440 KB per page (≈ 79 pages). c4b measured it: 32,931,840 bytes of rows and filters, 33.6 MB of V8 heap retained at N = 64 with every window full (`docs/PERFORMANCE.md`, "Auth shards: per-shard refresh"). What the table says:
  - **Coverage grows N-fold up to N = 16**, then stays at ≈ 9.5× the #217 target at f = 8 (≈ 38× at f = 2). Growing it further would need P = 16 at every N: 16 + 63 × 16 = 1,024 pages at the same 122,880 B, ≈ 126 MB at N = 64, against the 32.9 MB of the table's last row at that same page cost.
  - **Recorded as a measured limit** (D-47). #250's criterion is kept, and c4b measured this ceiling at N = 64 with every window full and recorded it in `docs/PERFORMANCE.md` ("Auth shards: per-shard refresh"), as part of c4's acceptance (§17, §18).
  - **N = 16 is a memory-budget choice, not a hard limit** (A5-4). P = min(16, 256 / N) spends ≈ 33 MB; the trade is page for page, coverage against isolate memory: a 64 MB budget, P = min(16, 512 / N), moves the knee to N = 32 (≈ 63 MB at N = 32, ≈ 64 MB at N = 64).
  - **Where refresh actually leaves the Worker** (A5-4). The windows are sized for 600 s, twice the ≈ 270 s refresh cadence, so up to ≈ 2.2 × 9.5 ≈ 21× the target at f = 8 every refresh still finds its grant in the window. Past that, a refresh below the floor goes to the spill filter, which still serves ≈ 78 % of them in the Worker at its cap (22 % false positives) and sends the rest to the DO path. That path grows with N but costs ≈ 7× a Worker refresh, so refresh throughput keeps growing with N past N = 16, a growing share of it at the DO path's price (§1).
  - Without Q12, the DOs saturate before the window at every N ≤ 32, so the window is the first limit only at N = 64. With Q12 the DOs go further, and the window is the first limit from N ≈ 16 at f = 8 and N ≈ 32 at f = 2.
  - (b)'s scanned pages cost the same memory as the compact index; what the index buys is time: a refresh whose grant is at the window's bottom checks 16 pages in ≈ 1.7 ms by scan and ≈ 0.12 ms by bisection (c4b as built).

  **A burst confined to one shard** (one tenant's mass change) folds into that shard's spill, as in (b): grants below the floor pass unless their key was written or a hash collides (≤ 22 % at the cap), and past the cap (2¹⁶·P keys, 262,144 at N = 64) older grants get `feed-floor`. That is (b)'s documented degradation, on that shard's sessions, and the DO path that absorbs it is that shard's own. A population above what a shard's P pages cover shortens its cover in proportion. The status page reports a shard whose measured rate exceeds what its P pages cover at 600 s (`beyondSupportedScale`).

  **The change to (b), and what b2 needs** (RB4-5, A4-10). b2 implements (b) as merged, and nothing of (c) goes into it before the owner approves (c). (c)'s slices change (b) in one place:
  - **c4: the per-shard sizes and the compact index.** auth-refresh §3.3's window, filter and cap become parameters of a feed (16, 2²³ and 2²⁰ on shard 0 and at N = 1; P-scaled on shards k > 0), and the isolate's page index becomes the compact one at N > 1. **This needs no field on the wire, so b2 needs no page-format version field and no `pages` field.** A page always holds 4,096 sequence numbers, whatever P is. The window's extent is the MACed `floor` the DO already sends, so the isolate never needs P, and a disagreement about P could only gain or lose coverage, which the DO's `floor` decides. A filter's size is the length of its MACed bytes, from which the isolate takes the index width, so a filter of another size is read at its own width. And a size changes only with a new epoch, which (b)'s caches already keep apart. Revision 4's "c4 adds `pages` to the page response, the filter and the cache key" is withdrawn: it versioned what the epoch already versions. A later version that changed P without a new epoch would add the field then; v1 never does.
  - Revision 6 had a second change, c7's move guard on the feed triggers (A4-10, RB4-5). Only a move needed it, so it moved with the rebalance ([`auth-rebalance.md`](auth-rebalance.md)), and the feed triggers stay (b)'s, byte for byte, at every N.

  (b)'s model (`packages/auth/test/refresh-model/`, landed with slice b2, run by CI's `auth model` row) runs with a 2-page window and a spill cap of 2, so its proofs are parametric in the sizes. A size fixed per epoch needs no new job, since a size change is an epoch change, which its real-gap steps already cover (I13, seeded bugs 12 and 15). This revision did not re-run it with per-feed sizes; c4's review does, with the per-feed parameters.
- **Grant reset (auth-refresh §5.1).** The DO adds `x-ember-grant-reset` when the caller's `s:` or `u:` row lies in its own feed's new range. A remote write (§4.2) lands on another shard's feed. So every remote write answers the feed rows it produced, and the executing shard adds those to its reset check. Example: accept-invitation on O updates the session on H. As built (c4b-2, c4b-3, D-84): the write carries the caller's token, and H answers the reset itself, `Kc(token)` under its own grant key (`"1"` when that key is unreadable), when the write committed a row of that session or its user; O passes it on, and the Worker reads it with the path of the token's shard.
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
| `anonymous` | per shard | Users are homed on the home hint or a random shard. Their generated email is reserved in the directory like any email (§5.1, D-75). A custom `generateRandomEmail` is refused at N > 1. Linking on a later sign-in deletes the anonymous user by tag: a remote write outside any transaction, with the cascade of §6.2. |
| `multiSession` | per shard, scatter by tag | Each `session_token_multi-*` cookie carries its own token and tag. Listing and revoking read or write each one on its shard (§4.4). |
| `jwt` | per shard | Injected by Ember. Keys and JWKS per §7.1. |
| `bearer` | per shard | Injected by Ember. The bearer token is the session token, routed by its tag. |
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
- **Search.** An exact email, username or phone routes through the directory (1–2 calls). A substring search scatters: N calls, each a local scan. That is today's total cost, spread over N.
- **Per-user admin actions** route by the user id's tag (§3.2).
- **Data Browser** (`auth:*` tables). It gains a shard picker and shows one shard at a time.
- **`ember auth shards status`** (c6) lists, per shard:
  - user and session counts;
  - directory entries, and pending entries older than the timeout;
  - outbox depth;
  - D-b22's reconfirmation rate and `beyondSupportedScale`.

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
  - A command naming a user's id goes to that id's shard, the user's home. (Revision 6 also forwarded a moved user's commands through G and moved their dedup rows with the user, CodeRabbit r4830965208; that went with the rebalance.)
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
- **Session events for one user are applied in their home's commit order** (CodeRabbit r4830965226, A4-4, RB4-3). They travel in one per-pair queue, but the app shard records them in its inbox before it applies them, and an acknowledged entry can be lost there (below), so the order and the losses are tracked per user: session events carry `(userId, sev)`, with `sev` a per-(user, target shard) sequence kept with U's meta on its home (D-c18). (Revision 6 also needed `sev` to order the events of a user's former and new homes around a move's `sessionRekeyed`; that part went with the rebalance.) The app shard handles a delivery in steps:
  1. **Inbox, never parked** (§5.2). The runtime records the delivery in `_ember_auth_inbox`, in a transaction that runs no app code, and acknowledges it. A duplicate (a `sev` already applied or already in the inbox) is dropped. The pair's queue never waits for it, whatever the state of the user.
  2. **Apply in order, per user.** `_ember_auth_sev(userId, family, last)` holds the last `sev` applied for the user from that source family. The runtime applies the inbox entry `last + 1`, in the subscriber's transaction together with the update of `last`, then the next one if it is already there. An entry after a gap stays in the inbox, which is a per-user reorder buffer, and holds up no one else. A subscriber that throws is retried for that user with backoff (§5.2).

  Revision 4 refused a gap at the head of the pair's queue, which stopped every user's deliveries on that pair behind one user, and today's parking after 10 attempts would then have wedged that user's events for good (A4-4, RB4-3).
  3. **Gap recovery, automatic** (A5-1, RB5-2). Waiting is right while the missing event is in flight. It is wrong once the event is gone for good: the home deletes an event when the inbox acknowledges it, so an acknowledged entry that the app shard then loses never comes back. Two things lose one: a point-in-time restore of the app shard (`restore.ts`), which rewinds `_ember_auth_sev`, `_ember_auth_inbox` and `_ember_auth_sync` with the rest of its SQLite, and any loss of an inbox row (a runtime bug, a dev reset of the shard's storage). Revision 5 left both to a per-user operator skip, so a restore stalled every user with an event in the rewound window. Revision 6 recovers both without an operator:
     - **What the home keeps.** U's per-target counters are rows `_ember_auth_user_sev(userId, target, kind, sev, source, pseq)`, part of U's meta: for each target and kind (`session`, `profile`), the last `sev` sent (session events only), and the queue it travelled in, as its source shard and that pair's sequence `pseq`. The row is written in the event's own transaction, which already wrote the counter, plus one index entry on `(target, source, pseq)`.
     - **A gap that outlives its bound.** When an inbox entry for U has waited 10 minutes for `last + 1`, the receiver sends `sevResync(userId)` by U's id, to U's home. 10 minutes is the queues' `stuckQueues` bound (§5.2): an event delayed by a down home normally arrives first, and a resync that comes early is still correct, only coarser.
     - **After a restore.** The runtime knows when a restore was applied. The app shard's restored inbox keeps, per source shard, the last `pseq` it had recorded (`_ember_auth_inbox_hw(source, pseq)`, rewound with the rest). It sends `sevAudit(target, hw)` with those marks to every Auth shard. Each shard scans its `_ember_auth_user_sev` rows for that target with `pseq` above the mark of their source: exactly the users with an event or a profile row the restored shard may not have, the first event of a user it never knew included. It answers each user once: a session resync if it has a `session` row in the range, and the current profile row if it has a `profile` row there. Profile sync needs nothing else: §5.2's `uver` check applies the re-sent row over the rewound one.
     - **The answer.** The home answers in one transaction, through its queue to the target, behind every event it has already sent there: `sessionsResync { userId, sev, sessions, reason }`, with `sev` the current counter for the target and `sessions` U's live sessions (id and the fields #235's session payload carries). For a deleted user it answers `{ deleted: true }`, from its meta tombstone or, after that is gone, from the absence of the row, since ids are never reused; the receiver then treats every later event for U as a duplicate.
     - **Applying it.** If the answer's `sev` is above `last`, the runtime runs the subscribers once with the `sessionsResync` event, in the transaction that sets `last` to that `sev`. It drops the inbox entries at or below it and applies the later ones in order. It records the resync in `_ember_auth_resyncs(userId, fromSev, toSev, reason, at)`, kept 30 days and reported on the status page as `sessionResyncs { count, users (the last 100), reason }`, where `reason` is `gap` or `restore`. An answer with `sev` at or below `last` is stale, and is dropped.
     - **What the app sees.** During the wait, U's later session events wait in the inbox, up to 10 minutes for a gap, and until the audit's answers arrive after a restore, about one round trip per Auth shard. Other users are unaffected. After it, the subscriber gets one `sessionsResync { userId, sessions, reason }` in place of the events it missed, and later events in order. The missed events are not replayed, since no home keeps them. A subscriber that keys state by session id rebuilds U's state from the list: it drops ids not listed and adds the new ones. Codegen warns about a `session` trigger subscriber with no `sessionsResync` handler.
     - **The cost.** One round trip per gap, and gaps are rare. After a restore, one indexed range scan per (Auth shard, source shard) and one answer per affected user. On every session event, one more index entry on the home.
     - **`ember auth events skip`** stays as the last resort for a subscriber that keeps throwing (§5.2). It is no longer the way past a gap.
  - **The first event.** A home's first event for U to a target has `sev` 1. A receiver with no `_ember_auth_sev` row for U expects 1. A stray event for a user with no row, after the row's retention, waits as a gap, and its resync answers `deleted`.
  - **Retention** (A5-6, RB5-5). U's deletion does not reach every receiver: a shard that gets only session events gets no profile sync. So the home that deletes U sends a final `userGone { userId, sev }` session event, in the deletion's transaction, to every target it holds a `_ember_auth_user_sev` row for. The receiver applies it in order (subscribers see it as U's last event), keeps U's `_ember_auth_sev` row as a tombstone, and deletes it 30 days later. A delivery for U after that waits as a gap and its resync answers `deleted`, so nothing waits for ever. An inbox row is deleted when it is applied, when a resync passes it, or when an operator's skip passes it (§5.2).
  - **The cost of waiting.** While U's home cannot deliver, U's later session events wait in the receiver's inbox, for at most the 10-minute bound before a resync. Nothing else waits: no other user's events, no profile sync, no replica, no sign-in or request.

  The rebalance's model R (`docs/spikes/auth-sharding/move-model.ts`, [`auth-rebalance.md`](auth-rebalance.md) §11.3.6) checks this with two users: U's events wait in APP's per-user buffer while V's message on the same pair is applied (W8; the refusal at the queue head is seeded as `sev-refuse-at-head`), and a parked event leaves APP without the current session ids (`session-event-parks`, liveness). Revision 6 added the faults and the recovery: a lost acknowledged event and a restore of APP to a bookmark, with jobs R17, R18 and R19 (R19 moves no user), and three seeds: without the timer, a gap waits for an operator (`gap-waits-for-operator`); without the audit, a restore loses events silently (`restore-without-audit`); and a resync applied whatever its `sev` overwrites a newer state (`resync-overwrites-newer`).
- **The ordering contract, public API** (§15 row 21, Q7). For one user, session events reach a subscriber in the order they committed on the user's home. Events of different users are not ordered with each other. Each event reaches a subscriber at most once, deduplicated by `(userId, sev)`, and a delivery never parks: a subscriber that keeps failing delays only that user's later events. **The resync case** (A5-1, RB5-2): when events for a user are lost (a restore of the app shard, or a gap that outlives 10 minutes), the subscriber gets one `sessionsResync { userId, sessions, reason }` with the user's live sessions in place of the missed events, ordered after every event it already got and before every later one. A user's last event is `userGone`.
- `subscription` events come from the subscription's home: H for a user reference, O for an org reference.
- `replicate: true` adds the model to O's replica set (§6.5).

#235's trigger design changes in three ways: "the source is the row's Auth shard", named `auth:<k>` (§6.5); session events that never park and are ordered per user (§5.2); and the `sessionsResync` and `userGone` events, the first in place of events lost to a restore or a long gap (A5-1, A5-6). The rebalance would add a fourth, the `sessionRekeyed` event ([`auth-rebalance.md`](auth-rebalance.md)).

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

**Follow-up, not in #250** (D-59): this step is slice c7, tracked in #332. #250's exit criterion is met on new environments at N > 1 (c4 locally, c6 remotely), and neither production app needs N > 1 (both are well under 100k users, D-59). The design below is kept so #332 starts from it.

**Rewritten under D-53 and D-56** (2026-12-08; owner point O3, accepted under D-57). The migration is opt-in and one-way, and it is **one CLI step under a short Auth write pause**: no throttle, no triggers that keep derived tables current under traffic, no capture trigger, no legacy probe. Revision 6's live two-phase procedure (a throttled preparation at N = 1, then a throttled backfill behind a legacy probe; A4-1, A4-11, A5-7, B7, B16, RB3-4, RB4-10, RB5-7, RB5-8, RB5-15, RB5-16) is in this note's history and Appendix A.

1. **Preconditions and lock.** The CLI refuses unless all of these hold:
   - The deployed runtime lists the admin feature `auth/shards` (c7), and every (b) slice is deployed.
   - The app has no custom `advanced.database.generateId` (D-c10). Under `"serial"`, ids are integers, so tagged string ids cannot be added at all. Under `"uuid"` or a function, the app must remove the option first. Legacy rows keep their ids either way (A20).
   - **No legacy id or session token has the tagged shape** (33 characters starting with `e` and three base-36 characters). Shard 0 scans for them, and the CLI lists any it finds. Default 32-character ids never match; a custom generator's could (B23). API keys are stored hashed and cannot be scanned (RA17). Instead, a key with the tag suffix that misses on its tag's shard is retried on shard 0, for as long as shard 0 holds any legacy key (§2.2).
   - c1's acceptance of 33-character tokens has been in every Worker since c1 shipped, so a rollback of the Worker after the switch still accepts tagged tokens.

   The CLI then takes the environment's registry lock (catalog.md §4.1: `dir_op`, so `ember deploy` refuses until `enable` finishes or aborts) and records its progress in the registry. `--dry-run` prints the user, key and org-row counts and the duration estimate below, and changes nothing.
2. **PITR bookmark of Auth shard 0** (new; owner point O4, H5). The Auth DO has no bookmark or restore path today (`packages/auth/src/` has no `getCurrentBookmark`). c7 adds two internal `auth/shards` admin calls, `bookmark` and `restore(bookmark)`, reusing the runtime's restore mechanics (`runtime/src/restore.ts`), ≈ 100 lines, used only by `enable --abort`. The CLI records the bookmark before anything else changes.
3. **Pause Auth writes** (D-56). `POST auth/shards { pause }` sets a persisted flag on shard 0, the only shard that exists before the switch. No deploy is needed. While it is set:
   - **continue**: every request served without an Auth DO write: JWKS (a cold isolate's key fetch is a DO read, so it is served, and a JWT refresh that needs it proceeds), (b)'s feed reads and JWT refresh in `worker` mode, and `/get-session` served in the Worker (Q12: it makes no limiter `consume` and no DO write, D-67); a cookie-session check that would slide the session (`updateAge`) skips the slide, so the session keeps its unchanged expiry;
   - **refuse**: every request that needs an Auth DO write (sign-up, sign-in, sign-out, password and profile changes, org writes, API-key creation, admin writes) answers **503 `AUTH_BUSY` with `Retry-After`** set to the pause's remaining estimate. That is D-c14's code; no new error.

   c7 derives the exact list from `AUTH_ROUTES`, and **c7's acceptance includes the list, tested** route by route. A DO-path `/get-session` writes only when a slide is due (skipped, as above) or when it deletes an expired session, which the list treats like the slide (U1, H6, settled by D-67; [`get-session-worker.md`](get-session-worker.md) §2).
4. **Convert shard 0 at full speed.** Nothing else writes, so there is no throttle and no trigger. Each step is chunked, with its cursor in `_ember_auth_enable(step, table, state, cursor)`, so a crash or an eviction resumes; nothing runs in the boot's `blockConcurrencyWhile` (RB3-4):
   1. **Derived tables**: `_ember_auth_user_meta` (`uver` = 1), `_ember_auth_refs`, the member-user copy and the memberships, by plain inserts.
   2. **The foreign-key rebuild** of `member`, `teamMember`, `invitation` and `ssoProvider`: c7's data-preserving rebuild (§6.2, RA8) creates `<t>__ember_new` with the N > 1 DDL, without the user foreign key and with index names of its own (`_s`), copies the rows in chunks by `rowid`, and finishes with one short transaction in §6.2's order (CodeRabbit r4832017377): collect every trigger and view that references `<t>` with `dependents()`, other tables' included (`team`'s `bdel` replica trigger references `teamMember`, RC14); drop them; rename `<t>` to `<t>__ember_old` (RB5-7); rename `<t>__ember_new` to `<t>`; re-create them; create the cascade trigger. The final transaction builds no index.
   3. **Initialize shards 1..N−1** by name (`auth:<k>`), with `(N, k, K_place)` recorded as at a first boot (§11.1). They serve nothing yet.
   4. **Directory backfill.** Shard 0 walks its rows holding directory keys in `rowid` order:
      - users: email, username, phone;
      - accounts, passkeys, wallets;
      - organizations: slugs;
      - SSO providers;
      - Stripe ids.

      For each key it writes the binding `(kind, key, owner, bid)` locally with a fresh random bid and sends `adopt(kind, key, home = 0, owner, bid)` to `D(key)`, in RPC batches or through c2's per-pair queues. A target creates the entry, as active, when none exists. An entry with the adopt's own binding (a re-sent adopt) is left as it is. **Any entry with another binding is a verification failure**, not a race: nothing else can create keys while writes are paused and shards k > 0 serve nothing, so `enable` logs `AuthDirectoryMismatch` and stops (revision 6's `query` check of B16 and its legacy probe are gone).

   The replica source stays `auth` (§6.5), so no org shard resyncs, and no step writes an outbox row for the replicas (RB4-10). Shard 0's feed keeps (b)'s 16 pages (§7.2).
5. **Verify** (counts and `DocSetHash`, as catalog.md §9.1 does):
   - each rebuilt table's count and `DocSetHash` against `<t>__ember_old`, the same table at pause time;
   - the derived tables against a full recount;
   - per key kind, `{ count, DocSetHash }` over `(kind, key, owner)` of shard 0's **bindings** (the home side, written in step 4.4) against the union of the N shards' `_ember_auth_dir` **entries** (the directory side): each key has exactly one entry, on `D(key)`, shard 0 included when `D(key)` is 0, and before the switch every key's home is 0, so the two sets must be equal;
   - every present table of the four is `rebuilt`, and no `__ember_` object is left except `<t>__ember_old`.
6. **Switch.** Deploy `ember.shards: N` (100%, one DO reset). The pause flag is in shard 0's storage, so it survives the reset and the deploy does not clear it; once the deploy is at 100%, the CLI clears it with an explicit `POST auth/shards { resume }`. New users are homed by D-c3 from then on. The CLI records `paused_at` and `resumed_at` (D1-stamped), the 503 count and the counts and sums, prints the downtime, and releases the lock. Shard 0's alarm then drains `<t>__ember_old` in batches and drops it (§6.2).

**Abort** (`enable --abort`, any time before step 6): restore shard 0 to the bookmark and clear the pause. Shards 1..N−1 hold only directory entries and their first-boot record `(N, k, K_place)`; at N = 1 they are never addressed. `--abort` deletes their storage (no user is homed there, so nothing is lost), and the deployed `ember.shards` and the registry still say 1, since step 6 never ran, so a re-run, with the same or another `--shards N`, initializes them afresh (the sticky rule of §11.1 applies only after step 6). After step 6 the one-way rule of §11.4 applies.

**Resumable by** `_ember_auth_enable`'s per-step cursor and the idempotent inserts and adopts. **Verified by** step 5, before the only irreversible step, the deploy at N > 1. **Pause enforced by** the persisted flag on shard 0.

**Expected duration** (estimates until c7 measures them; its bench run, B3's 1M users, measures the per-user cost before any production app runs `enable`). Revision 6's cost of ≈ 0.8 ms of shard 0's DO time per user (≈ 0.5 for the directory backfill's 2 keys and ≈ 8 rows, ≈ 0.3 for the derived tables and the rebuild) now runs at full speed instead of half of the off-peak spare time, plus ≈ 20 % for the fan-out and the verify (so ≈ 1 ms per user in all), plus one deploy (≈ 10–30 s):

| Users | Auth write pause |
|---|---|
| 10k | ≈ 20–40 s (mostly the deploy) |
| 100k | ≈ 2 min |
| 1M | ≈ 16–17 min |
| 10M | ≈ 2.7 h |

**An app above about 2M users should start at N > 1** (owner point O3), since its pause would pass half an hour; none exists. **Rows and cost** (corrected for A20, RB15, RB5-6): about 2 keys per user (an email, an account), ≈ 19 rows written per user with their index entries and the receivers' dedup rows, so **≈ $21 per million users**, once (≈ $19 in rows plus ≈ 10 % in DO requests). No replica resync (shard 0 keeps the source name `auth`, RB10). DO calls: ≈ 1,000 batches × up to N targets per million users.

Revision 6's durations (≈ 8.3 h at 10M sessions, ≈ 95 h at 20M, "run before ≈ 15M sessions on shard 0") measured a live migration at half of shard 0's off-peak spare time; they no longer apply (§21 Q1, Q4).

### 11.3 Rebalance: deferred

Revision 6 specified a rebalance, `ember auth shards rebalance` (slice c8, in two PRs c8a and c8b), that moves legacy and misplaced users to their email's shard with a model-checked move protocol (model R). The owner deferred it (2026-12-08, D-49 on #250): it is not built in #250, and a follow-up issue (#327) holds it until a real app needs to move existing users off shard 0. Its text, with model R's spec, the parts of c1–c7 that only it needed, its slices, tests and costs, is in [`auth-rebalance.md`](auth-rebalance.md), under the same section numbers: §11.3.1–§11.3.9, which Appendix A cites, are there. Model R's code stays in `docs/spikes/auth-sharding/move-model.ts`.

**What that leaves in v1.** After `enable`:
- every legacy user stays on shard 0 with its rows, its untagged id and its sessions, and its load stays there. New users spread over N shards (D-c3);
- users homed away from their email's shard stay where they are: OAuth users created on a random shard, IdP-initiated SSO users on their org's shard (§6.6), phone and SIWE users, and users whose email changed. Their keyed requests pay §3.2's one redirect;
- organizations created before `enable` stay on shard 0 too, with their replica source `auth` (§6.5). Moving them needs a protocol of its own, after the rebalance (Q11).

No id, token or session changes, and no client sees anything new.

### 11.4 What is not supported

- **One-way.** After the first user is homed on a shard other than 0, going back to N = 1 strands that user. The CLI says so and asks for `--yes`. A deploy with `ember.shards: 1` after that is refused.
- **N → N' (N > 1).** Refused in v1. The 4,096 virtual buckets and the deferred rebalance's move protocol ([`auth-rebalance.md`](auth-rebalance.md)) are the pieces a split needs: moving a bucket is moving its users. A split still needs its own plan for directory entries and org rows, and is a follow-up (§19).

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
  - the queue deliveries;
  - the limiter's `consume`;
  - the redirect re-sends.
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
| **Rate limiter** (B11, A-N3) | one `consume` RPC per `/api/auth/*` request the limiter covers (not `/get-session`, `/token` or `/ok`, #287, D-67), remote with probability (N−1)/N: ≈ +$0.15 per 1M auth requests. The row read and write exist today; they move. |
| Email sign-up (co-located) | +2 rows written (the entry, the binding): +$2 per 1M sign-ups |
| Remote reservation (a remote username at sign-up, an OAuth or SSO new user off its email's shard, change-email, a remote slug) | +2 DO requests (reserve, confirm) and ≈ +9 rows written: the entry, its activation, the tombstone, the grant, its use and its clean-up, the binding, the confirm outbox insert and delete (A-N4). ≈ $9.30 per 1M. |
| Sign-in | +1 DO call at N > 1 for every sign-in by email, username or phone: the user's home when it is off its email's shard (legacy users included, §11.3), else A18's pad (c4a-11). |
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
| User delete | one `userDeleted` delivery per org shard of the user |
| "My orgs", "my teams" | 1 call, local on H |
| Invitations by email | N calls per list |
| Admin user page | N calls |
| Directory storage | ≈ 2 entries and 2 bindings per user, ≈ 200 B each: ≈ 0.8 GB per 1M users, ≈ $0.16/month |
| **(b)'s feed reads** | **× N.** Every colo reads every shard's head every A/2 once traffic spreads. At the #217 target that is ≈ 100/s per shard (auth-refresh §3.4): ≈ 263M requests a month ≈ $39, plus ≈ 329k GB-s ≈ $4 of duration, per shard. ≈ $1,400/month at N = 32. |
| Enable (backfill and step 2), once | ≈ $21 per 1M users: ≈ 19 rows per user with index entries and the receivers' dedup rows, plus DO requests (§11.2; revision 5 also said ≈ $10 without them, RB5-6) |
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
| A redirect loop | `AuthRouteLoop` on a second redirect (§3; RC20, RB3-16). | A bug: logged. |
| An outbox lag (mirror, member-user copy, cascade, replicas) | "My orgs" of another user, an org's view of a member's profile, a deleted user's member rows, or a replica are stale for seconds, longer while the receiving shard is down. Access checks read O's member rows and H's sessions, which are exact. | Outbox retries, as today. |
| O down while a user is deleted | The `userDeleted` delivery waits. The org keeps the deleted user's member row, with its copy, until O is back. The user cannot act: its sessions are gone. | Outbox retries. |
| A protocol queue stuck at its head | Messages to that one target wait. Other targets are unaffected, since queues are per pair (§5.2, RA15). | Retried with backoff for as long as the row exists. Reported as `stuckQueues` after 10 min. |
| **A subscriber failing on one user's session event or profile row** (A4-4, RB4-3, A5-5) | That user's later entries of that kind wait in the app shard's inbox; a newer profile row supersedes a failing older one. No other user's events, no replica wait, and nothing parks. | Retried per user with backoff; `stuckSessionEvents` or `stuckProfileSync` after 10 failures; `ember auth events skip <userId> --kind session\|profile` records a skip, the last resort (§5.2). |
| **A session event lost after its acknowledgement** (A5-1, RB5-2): an inbox row lost by a bug or a dev reset | That user's later session events wait in the inbox behind the gap. | After 10 minutes the receiver asks the user's home for a resync (`sevResync`), applies `sessionsResync` and continues; recorded in `sessionResyncs` with reason `gap`. No operator step (§10.1). Model R (the spike, [`auth-rebalance.md`](auth-rebalance.md) §11.3.6): R17, R19, seed `gap-waits-for-operator`. |
| **A point-in-time restore of an app shard** (A5-1, RB5-2) | `_ember_auth_sev`, `_ember_auth_inbox` and `_ember_auth_sync` rewind with the shard: the session events and profile rows applied in the rewound window are gone, on both sides. | When the restore is applied, the runtime sends `sevAudit` with its restored per-source marks to every Auth shard, which resync every user with a later event or profile row; recorded with reason `restore`. No operator step (§10.1). Model R (the spike, [`auth-rebalance.md`](auth-rebalance.md) §11.3.6): R18, R19, seed `restore-without-audit`. c5c's workerd test restores an app shard and checks that the users' next events apply. |
| Deploy skew: an old Worker and new DOs | An old Worker sends everything to shard 0. A shard refuses requests that are not its own. Shard 0 serves legacy and its own users and refuses the rest with `AuthMisrouted`. | `ember.shards` is a static setting. `sameStaticSettings` holds the deploy until Workers match, as (b) does for `refresh`. Gradual deploys therefore need the CLI's version gate: N > 1 is enabled only by the migration command or at an environment's first deploy. |
| Rollback after enabling | Users homed on shards other than 0 are stranded. | Refused by the CLI (§11.4). |
| Clock skew | Pending timeouts and the reserve age are measured on D's own clock, against the `sentAt` drawn with the request id. Sync rows and mirror sends use the same rule. Fencing makes all of these liveness parameters, not safety ones. | Safe at any skew. Live while skew stays under 9 min for reserves (§5.2). Profile sync does not depend on skew: a row older than 7 days is reconciled, not dropped (§5.2). The model checks the reserve's rule with a bounded clock and skew (§5.4). |
| **An app shard or outbox stalled for more than 7 days** (RB3-18) | Profile-sync rows for its users are older than 7 days when they arrive, and the delete tombstones they would be compared with may be gone. | The receiver does not apply such a row. It asks the user's home for the current row (`userForSync`) and applies that, or the deletion (§5.2). The app converges on the current row. |
| **Enumeration side channel** (A18) | Sign-in for a user homed off its email's shard makes one more intra-region RPC (≈ 1–5 ms) than for a local user or an unknown email. That could reveal "this email exists and was created by OAuth or SSO, or changed". The difference sits next to the Worker's ≈ 72 ms scrypt, whose own spread is larger. | c4 measures both distributions and, if they can be told apart, pads the unknown-email path with one dummy call to a random shard. As built (c4a-11): measured, and every lookup D answers itself is padded on a shard fixed per key, so every such sign-in at N > 1 makes three DO calls. |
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
| 7 | `AUTH_BUSY` | Better Auth API error, HTTP 503, `Retry-After: 1` | — | D-c14: a reservation or remote call that cannot finish, retries exhausted on `stale`, a re-run past 8 needs | c2 |
| 8 | *behavior* Better Auth's rate limiter at N > 1 | — | — | One counter per key across shards (D-c9). | c4 |
| 9 | Cookies `<cookiePrefix>.auth_route`, `.auth_home`, `.auth_org` | HttpOnly, Secure, SameSite=Lax; 10 min / 400 days, kept at sign-out (RB12) / the session's lifetime | — | §3.1 rule 4 | c4 (route, home), c5b (org) |
| 10 | *behavior* `/api/auth/jwks` and `EMBER_AUTH_JWKS` | — | — | The union of every shard's keys. `EMBER_AUTH_JWKS` merges one live key per shard first, then retired keys by age, under #303's 4,800-byte budget; a key left out is fetched by `kid` (§7.1, A4-6). | c4 |
| 11 | Secret binding `EMBER_AUTH_PLACE_KEY` | 32 bytes, set by the CLI | — | The placement key (§2.2). Never rotated. | c6 |
| 12 | `EmberAuthHook.rotateKeys` answer, rotation endpoint JSON | `+ shards: Array<{ shard, wrappedUnder, deletedKids? }>`, `missingShards?`; `wrappedUnder` is the oldest, or `null` | — | §7.3 | c6 |
| 13 | `GET /api/_ember/auth/status` | `+ shards: Array<{ shard, sessions, reconfirmRate, beyondSupportedScale, directoryPending, outboxDepth, stuckQueues, feedPages }>`, `+ stuckSessionEvents?` (app shards) | — | §9, §5.2, §7.2 | c6 |
| 14 | `/api/_ember/auth/users` | opaque cursor; `missingShards?: number[]` | — | §9. The numeric cursor still works at N = 1. | c6 |
| 15 | `ember auth shards status` | CLI | — | §9 | c6 |
| 16 | *behavior* L3 replica source names at N > 1, and the applier's source family | shard 0: `auth`; shard k > 0: `auth:<k>`; a table declaring `source: "auth"` accepts `auth` and `auth:*` (server `replica.ts` `tableOf`, `replicaTablesOf`) | `auth` | One source per org, its home O (§6.5, RA12, RB10). No rename at `enable`. contracts.md note. | c5b |
| 17 | *behavior* DDL at N > 1 | the four org-tier user foreign keys omitted | — | §6.2. Cascade by outbox. | c5 |
| 18 | *behavior* `ember deploy` at N > 1 | warning | — | Profile sync left on `global:main` (D-c16). | c6 |
| 19 | `ember auth shards enable --shards N [--dry-run \| --abort] [--yes]` | CLI, admin feature `auth/shards` (with the internal `pause`, `resume`, `bookmark` and `restore` calls, D-53, D-56) | — | §11.2 | c7, follow-up #332 (D-59) |
| 20 | *(revision 6: `ember auth shards rebalance`; deferred with c8, [`auth-rebalance.md`](auth-rebalance.md))* | — | — | — | — |
| 21 | *behavior* the ordering contract of session events at N > 1 | **Ordering contract** (§10.1): for one user, session events arrive in the order they committed on the user's home; no order across users; at most once per subscriber, by `(userId, sev)`; never parked; **a `sessionsResync { userId, sessions, reason }` replaces events lost to a restore of the app shard or to a gap that outlives 10 minutes**, ordered after every event already delivered and before every later one; `userGone` is a user's last event | — | §10.1 (A4-4, A5-1, RB5-2). Revision 6's row also re-issued tokens and session ids for moved users, with a `sessionRekeyed` event and its order across moves; that part is deferred with c8 ([`auth-rebalance.md`](auth-rebalance.md)). | #235 (D-89, [moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)) |
| 22 | *behavior* `ctx.authCommands` at N > 1 (when #235 lands) | throws `CommandNotRoutable` | — | §10.1 | #235 |
| 23 | *behavior* `EmberAuthClient.request()` (React Native) | adopts `set-auth-token` **only if the answer belongs to the session still signed in** and the token is new: `sentSession && sentSession === this.sessionToken && token !== sentSession`, checked in the same synchronous section as the adoption. Otherwise the token is dropped and the current one kept: a late answer for a signed-out or switched-away session changes nothing. Adopting is a **re-issue of the same session**: it stores the token, keeps the same answer's `set-auth-jwt` bound to the new token (as `establish()` passes `jwt` to `setSession`), or clears the JWT when the answer has none, since the old one names the old `sid`; it fires no identity listener, so `bindEmberAuth` does not re-authenticate sockets or re-run queries. `/admin/impersonate-user` and `/admin/stop-impersonating` keep their `establish()` path. **#328's departures (as built, PR #355):** (a) the answer is a 2xx; (b) the answer **names the signed-in user**: the body's `user.id` and the `set-auth-jwt` `sub`, each wherever present and at least one present, equal the user the client knows (its state's, else the cached JWT's `sub`), so a switch to another user's session is not a re-issue and changes nothing, as before #328; (c) a device that knows no user yet (`validateOnLoad: false` and neither a `getSession()` nor a JWT since launch) adopts nothing, and keeps today's behavior; (d) the same answer's JWT is kept only if no grant reset came since the request was sent (b4-11's `current`); (e) a re-issuing `/get-session` sets the signed-in user; (f) **grants**: a grant is bound to its session's `(sid, th)` ([`auth-refresh.md`](auth-refresh.md) §2.2 step 3), so a re-issue drops the held grant (memory and `grantStore`) and takes none from the re-issuing answer, whose binding it cannot tell; the next `/token` or `/get-session` under the new token brings one. Sign-in and sign-up answers (`establish()`) are never re-issues. | — | §11.3.8 of [`auth-rebalance.md`](auth-rebalance.md) (RA4, RB2, RB3-10, A5-3, RB5-3). At N = 1 Better Auth's bearer plugin sends `set-auth-token` on every session slide (`plugins/bearer/index.mjs:55-65`) with the same value, which is a no-op; the value changes only after `change-password` with `revokeOtherSessions` (today such a client is signed out, so this is a fix) and multi-session `set-active` (adopted only for the same user's session, (b)). Ships with #328 before c1 (D-51). Release note. (b) answers Gitar's finding on #355 that `multi-session/set-active` and magic-link verify can return another user's token. | #328 (before c1) |
| 24 | Errors seen by clients at N > 1 (RA19) | HTTP 500 with Better Auth's error shape and a `code`: `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable`, `AuthMisrouted`, `AuthRouteLoop` | — | §3, §4.1, §4.2. Each is a bug or an outage, logged with the shard and the flow. Clients treat them as any 500. After `AuthPartialCommit` the request writes nothing more (§4.2). | c3a, c4 |
| 25 | *behavior* `databaseHooks` `*.before` at N > 1; the app's send callbacks | `*.before` hooks may run more than once per request, once per transaction re-run. Send callbacks (`sendVerificationEmail`, `sendResetPassword`, OTP, magic link, invitation email) called inside a re-runnable transaction run once, after the run that commits | — | §4.2 (RC17). Documented: external effects belong in `*.after`. | c3b |
| 26 | *behavior* `internal.users.sync` on app shards | drops a row whose `uver` is not newer than the last applied one for that user; keeps delete tombstones 30 days (`_ember_auth_sync`); reconciles a row older than 7 days through `userForSync` | — | §5.2 (RB3-18). At N = 1 the rows arrive in order, so nothing is dropped. | c5c |
| 27 | *behavior* Better Auth's `organization` plugin's `membershipKey`, row-id and `incrementOne` clauses | routed by the row's own tag or served on O | — | §4.1, §6.9 (RB8) | c3a |
| 28 | *(revision 6: the two-factor plugin's trust-device records moving with a user; deferred with c8, [`auth-rebalance.md`](auth-rebalance.md))* | — | — | — | — |
| 29 | *behavior* session-event and profile-sync deliveries to app shards at N > 1 | never parked: recorded in a per-user inbox before app code runs; session events applied in `sev` order per user, a gap closed by an automatic resync after 10 minutes or after a restore of the app shard (`sessionResyncs` on the status page); profile sync applied newest `uver` first, never waiting for a gap; a failing subscriber delays only that user | — | §5.2, §10.1 (A4-4, RB4-3, A5-1, A5-5, RB5-2, RB5-4). Replicas and other triggers park as today, per target. | c5c (profile sync); #235 (session events, D-89, [moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)) |
| 30 | `ember auth events skip <userId> --kind session\|profile [--app-shard S]` | CLI | — | Skips a user's entry whose subscriber keeps throwing, after it is reported (`stuckSessionEvents`, `stuckProfileSync`), recording the skip (§5.2). The last resort: a gap is resynced automatically, never skipped. | c5c (`--kind profile`, `stuckProfileSync`); #235 (`--kind session`, `stuckSessionEvents`, D-89) |
| 31 | App-shard tables at N > 1 | `_ember_auth_inbox`, `_ember_auth_inbox_hw`, `_ember_auth_sev`, `_ember_auth_sync`, `_ember_auth_resyncs`, `_ember_auth_skips` and `_ember_auth_bookmark_marks` (c5c as built); on Auth shards, `_ember_auth_user_sev` | — | Internal, `_ember_*`: the Data Browser hides them and the replica machinery ignores them, like every `_ember_*` table (RB5-11). | c5c (`_ember_auth_inbox`, `_ember_auth_inbox_hw`, `_ember_auth_sync`, `_ember_auth_skips` and `_ember_auth_bookmark_marks`: c5c as built); #235 (`_ember_auth_sev`, `_ember_auth_resyncs`, D-89) |

## 16. PLAN decisions changed

Each change lands with the slice that makes it true. This PR adds only a pointer to this note in PLAN §9's list of designs.

| Where | Today | Change | Slice |
|---|---|---|---|
| D8 | "first-party Better Auth running in a dedicated `Auth` DO" | "… in the `Auth` DO, optionally N ≤ 64 Auth shards keyed by the user's home (`ember.shards`, [`auth-sharding.md`](design/auth-sharding.md))" | c6 |
| D16 and §5 (line 175) | "`global:main`, `System` and `Auth` are single DOs" | "… `System` and `Auth` (one DO, or the token's Auth shard when `ember.shards` > 1) …". The JWKS fetch count becomes "per Auth shard seen". The allowlist's `sessionCheck` and `jwksFetch` become "by design" (§12). | c6 |
| §9 Design, "strong uniqueness on email and slug" | from the single DO's SQL `UNIQUE` | "… by SQL `UNIQUE` at N = 1, and by the uniqueness directory (§5 of the note) at N > 1" | c2 (text), c6 (public) |
| §9, rate limiter | per DO | "one counter per key across Auth shards" | c4 |
| §9 measured ceilings | single DO | adds the knee of §1 and "scales with `ember.shards`" once c6's bench measures it | c6 |
| §9, "User profile in the app … via outbox" | profile rows delivered by the Auth outbox as the mutation call, in order | at N > 1, recorded in the app shard's per-user inbox and applied by its runtime, newest `uver` first, never parked, rows not newer dropped (§5.2, RB5-11) | c5c |
| §22 L3 | one source `auth` | "one source per Auth shard: `auth` for shard 0, `auth:<k>` for the others; a replica table accepts its declared source's family; an org's rows all come from its home" | c5b |
| D4 | fixed classes | unchanged: Auth shards are instances of `Auth` | — |

## 17. Slice plan

Each slice is ≤ ~1,500 non-test lines (tests, models and docs excluded) and leaves `main` releasable. Revision 6's c7a and c7b are one slice, c7, under D-53 and D-56, and c7 is a follow-up (#332) outside #250 under D-59: **#217 closes with c6**. Nothing is reachable at N > 1 before c6 exposes `ember.shards`. Until then N > 1 exists only behind the internal `EmberAuthSettings.testShards` flag, as (b) did with its test flag.

**Order** (D-46, amended by D-67). c1 starts now: B1 confirmed (i) (D-64). Q12, `/get-session` in the Worker with no limiter `consume` (an auth-refresh follow-up, [`get-session-worker.md`](get-session-worker.md)), is built in parallel with c1 inside #250, as about one PR. It no longer gates c1 or #217(c): §5.2 of that note shows its gain on the N = 1 knee is ≈ 0 at one launch per session per day. #328, the React Native client's adoption of `set-auth-token` (row 23, D-c20, D-51), a standalone fix of today's N = 1 sign-out, lands before c1.

N = 1 stays the default after c6, and no slice flips a default. Estimates are against code of the same kind: `adapter.ts`, `worker.ts`, `lazy.ts`, `ddl.ts` (428 lines), `auth-outbox.ts` (509), `auth-replicas.ts`, server `replica.ts`. c4 builds per-shard (b) on (b)'s code, which is not merged yet, so its estimate carries (b)'s uncertainty (A21).

Revision 3 split c3 and c5 in two to stay under the cap. Revision 4 adds the work the re-checks of revision 3 found, and splits c8 in two (RC18), which gives 11 PRs. Revision 5 splits c7 in two, which gives 12. Revision 6 moves the app shard's deliveries out of c5a into c5c, with their gap recovery, which gives 13. The acceptance edit moves c8a and c8b out of the plan (D-49), which gives 11.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **c1. Layout and tags** | `routing.ts` (tag, `shardOf`, keyed `place`, `AUTH_ROUTES` skeleton); shard-aware `authStub` with the location hint; shard index self-check; every placement hook reading the user id's bucket (§2.2); ALS placement and the tagged, pinned `generateId`; the session hook (id and token); `kid`; the API-key suffix wrapping the app's generator; magic-link `generateToken`; `testShards` flag. The RN client's adoption of `set-auth-token` (row 23) is no longer here: it ships with #328 before c1 (D-51) | `isSessionTokenShape` accepts 33 (row 1). Everything else only under the flag. | ~990 (routing helpers and `place` 250, stubs and hint 100, self-check 60, placement and generators 310, hooks 100, API-key wrap 40, flag and settings 130) |
| **c2. Directory, reservation and queues** | `_ember_auth_dir`, tombstones, grants, bindings and the commit triggers; `reserve`/`grant`/`confirm(r, owner)`/`cancel`/`release`/`query` with `sentAt` fixed per id; **per-pair queues** that never park (D-c19), used by every later slice; the co-located path; fence-and-cancel at request end; the daily audit sample; `AUTH_BUSY`; the model moved from `docs/spikes` into `packages/auth/test/directory-model/` | DDL only under the flag | ~1,470 (DDL and triggers 350, RPCs with owner 330, per-pair queues 220, queue wiring 150, co-located path 150, request end 100, audit 60, errors 110) |
| **c3a. Adapter router** | the owner rule with row ids, tagged ids of org rows and derived keys (§4.1); the clause classifier (`IN` split, join path); `Auth.remote` with every adapter operation; a remote write that sets a directory key reserves on the committing shard (§4.2, RB3-3); deferred post-commit writes; hook locality; `AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable` | only under the flag | ~1,020 (classifier and owner rule 420, remote RPC 300, remote-write reservation 50, deferral 150, hooks and errors 100) |
| **c3b. Re-run wrapper** | the need recorded in ALS and the signal, with `refAdd` as a need kind (§6.2); rollback for re-run keeping grants; pre-reservation from the body and from lookup misses; ids pinned per (request, transaction index, model, ordinal); the K + 1 bound; the no-RPC-in-transaction assertion; the app's send callbacks deferred to the committing run (RC17); the write-first need of an account link (D-77). The feed rows from remote writes into the reset check moved to c4 (D-77) | only under the flag | ~900 (wrapper and flag 250, need kinds 40, pre-reservation 200, pinned ids 140, send deferral 120, request end 80, assertion 70); as built 583 (c3b as built) |
| **c4a. Worker routing** (D-80) | the full `AUTH_ROUTES` (Expo proxy included) with the Worker's route keys (§3.1) in one routing helper for both Worker entry points; redirects with body buffering, one at most (§3); `credentialHash`'s `{ home }`; route cookies (`auth_route` with gotcha 15's treatment, the 400-day `auth_home`); the probe (`ownsVerification`); routed `consume`, finishing c1-11; tagged-`kid` fetch with a key cache per shard, and the Worker's `/jwks` union (D-80: every shard's set or 503, never a partial one); singleton scenarios at N = 4 | only under the flag | ≤ ≈ 1,300 (D-80) |
| **c4b. Per-shard refresh** (D-80, after c4a merges) | per-shard snapshots, keys, admission and colo keys; per-shard window sizes P = min(16, 256 / N) and the compact isolate index, with auth-refresh §3.3 amended and no wire change (§7.2, A4-3, RB4-5); the feed rows a remote write produces, answered by it and added to the executing shard's grant reset check (§7.2, moved from c3b by D-77). **Acceptance** includes isolate memory measured at N = 64 with every window full, and refresh's Worker ceiling past N = 16 recorded from it in `docs/PERFORMANCE.md` as a measured limit (D-47, §7.2); its as-built entry corrects §7.2's N = 1 row and auth-refresh §3.3 (no index of ≈ 375 KB per page was built: N = 1 is ≈ 1.9 MB, unchanged) | only under the flag | ≤ ≈ 700 (D-80) |
| **c5a. Org tier: refs, copy, versions** | FK omission at N > 1 for new shards; the removal of c4a's refusal of accept-invitation and add-team-member for a user homed off O (c4a-9, D-82), the route's `refAdd` registration taking its place; `_ember_auth_refs` with `refAdd` pre-registered by the route and recorded as a need for any other create (§6.2), its tombstones and the 60 s commit rule; the `userDeleted` cascade; `_ember_auth_user_meta` with `uver` and the delete tombstone (D-c18); the member-user copy fed by `uver`; model R's no-move part moved into `packages/auth/test/move-model/` and run in CI's `auth model` row (D-52, §18; test code, not counted) | only under the flag | ~980 (DDL 60, `refAdd` RPC, route registration and tombstones 390, cascade 150, copy and feed 280, meta and `uver` 100) |
| **c5c. App-shard deliveries: profile sync** (revision 6; scope cut by D-89, D-90) | the app-side `_ember_auth_sync` check with tombstones and the reconciliation of late rows (`userForSync`); the app shard's per-user inbox for profile sync, never parked (§5.2, A4-4); profile sync applied newest `uver` first (A5-5, RB5-4); `_ember_auth_user_sev` with `source` and `pseq` for profile rows, `stuckProfileSync` and `ember auth events skip --kind profile`; the audit after a restore of the app shard, profile half (`_ember_auth_inbox_hw`; every Auth shard asked, N from the configuration, D-90). **Moved to #235 by D-89** ([moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)): session events in the inbox, `sev` numbering and order, `stuckSessionEvents` and `--kind session`; the 10-minute gap timer, `sevResync` and `sessionsResync`, `_ember_auth_resyncs` and `sessionResyncs`; the audit's session half (`sevAudit`); `userGone` and the `_ember_auth_sev` tombstones; model R's R17–R19 and their seeds (D-52 as amended by D-89) | only under the flag (the sync check drops nothing at N = 1) | ~820 for both halves (app-side sync check and reconciliation 310, per-user inbox 150, `sev` numbering, order, kinds and skip 90, resync and its record 120, audit after a restore 90, `userGone` and retention 40, newest-`uver` apply 20); the profile half ≤ ≈ 750 (D-90); as built 764 (c5c as built) |
| **c5b. Org tier: mirror, endpoints, replicas** | the membership mirror of full org and team rows, re-sent on every change of an output column (A4-7), with 30-day tombstones, and the rewritten reads; `list-user-teams?userId=` routed to that user's home; org endpoints (session read from H, the `auth_org` cookie, accept-invitation deferral) and §6.9's endpoint walk as a test, with response bodies compared at N = 1 and N = 4; the replica source family in server `replica.ts` and codegen; O as single source, H's `user` replica trigger off; SSO homed by email; invitation scatter; org deletion | the family match accepts exactly `auth` when no `auth:<k>` source exists, so N = 1 is unchanged | ~1,260 (full-row mirror and re-send 460, endpoints and the routed `?userId=` 210, source family 120, replicas 200, SSO 100, scatter and deletion 170) |
| **c6. Public option, admin, key ops** | `ember.shards`, `ember.locationHint`, `EMBER_AUTH_PLACE_KEY` and their checks; `defineAuth` refusals; admin listing merge and cursor; dashboard shard picker and warning; rotation fan-out with per-shard answers and `missingShards`; the JWKS union, merged one live key per shard first under #303's budget (A4-6); status per shard; `ember auth shards status`; the profile-sync warning; allowlist re-label; contracts.md "Auth" and "Dashboard"; PLAN D8, D16, §9, §22 edits | the public option, default 1. At 1, every path is today's (tests assert byte-identical DDL and tokens at N = 1). | ~1,230 (options and refusals 200, admin merge 300, dashboard 200, rotation fan-out 200, JWKS union and merge 150, status and CLI 180) |
| **c7. Enable under a pause** (follow-up #332, not in #250; D-53, D-56, D-59) | `auth/shards` admin feature and `ember auth shards enable` (§11.2): preconditions and scan, the registry lock, the Auth bookmark and restore for `--abort` (O4, H5), the persisted pause flag with the route allowlist and `AUTH_BUSY` refusals (D-56), the derived-table inserts, the chunked FK rebuild without a capture trigger (`_s` index names, `dependents()` exported, rename-away and drain, RC14, RB5-7, RB5-15), the user cascade triggers (CodeRabbit r4830965233), shard initialization, the directory backfill with `adopt`, verify (`DocSetHash`), the switch, the downtime record, `--dry-run` and `--abort`, the CLI's one-way guard | runs only from the command | ~1,050 (preconditions 70, pause flag and route refusal 60, Auth bookmark and restore 100, derived inserts 80, rebuild without capture 200, drain 40, shard init 30, directory backfill 120, verify 80, CLI 250, lock 20) |

**c5b lands before c6** (D-76). Until c5b's membership mirror, `member where userId` and `teamMember where userId` are answered by the user's home alone, from its own part (c3a's interim, c3a-6): a membership written on an org shard other than the home is not listed by `/organization/list` or `list-user-teams`. That gap exists only under the internal `testShards` flag, so it is acceptable until c6 exposes `ember.shards`; c6 must not land before c5b closes it.

**Under D-53, D-56 and D-59** (2026-12-08). Revision 6's c7a (≈ 890, the live preparation) and c7b (≈ 710, the throttled directory backfill and the legacy probe) become one c7 (≈ 1,050): the `preparing` triggers, the capture trigger, the boot states for a mid-rebuild deploy, the downgrade floor, the tables created mid-enable, the throttle, the legacy probe and the model's `adopt`/legacy-probe extension go, and the pause, the allowlist and the Auth bookmark and restore come in. That makes **≈ 11,170 over 10 PRs** (D-56). D-59 then moves c7 out of #250:

| Scope | Slices | Lines | PRs |
|---|---|---|---|
| **#250 (#217 closes with c6)** | c1, c2, c3a, c3b, c4, c5a, c5c, c5b, c6 | **≈ 10,120** | **9** |
| Follow-up #332 | c7 `enable` (≈ 1,050) | ≈ 1,050 | 1 |
| Revision 6 after the acceptance edit, for comparison | c1–c7b | ≈ 11,720 | 11 |

Nothing in c1–c6 exists only because revision 6's `enable` ran live: shard 0's 16 feed pages, legacy ids routing to shard 0, the API-key retry on shard 0 and c1's 33-character acceptance are steady-state compatibility, so c1–c6 keep their estimates.

Revision 6 after the acceptance edit: total ≈ **11,720** non-test lines over 11 PRs (c1–c7b), and c1–c3b ≈ 4,460. **The acceptance edit** (D-49) moved c8a and c8b (≈ 2,130 lines, 2 PRs) to [`auth-rebalance.md`](auth-rebalance.md) and dropped the parts of c1–c7 that only they needed; D-51 then moved the React Native adoption out of c1 to #328. **The plan shrinks by ≈ 330 lines from ≈ 12,050 for c1–c7b**, and by ≈ 2,460 lines and 2 PRs against revision 6's ≈ 14,200 over 13. Each item is estimated the way the table above is, from the slice's own breakdown:

| Dropped (only c8 used it), or moved out | Slice | Lines |
|---|---|---|
| `hv`, the stored home bucket: its column in a meta row created at sign-up, and its read in every placement hook, which now reads the user id's tag (placement and generators 360 → 310) | c1 | −50 |
| the move's control queue per pair (D-c19; per-pair queues 250 → 220) | c2 | −30 |
| local presence for a moved user's tagged id (§4.1; classifier 450 → 420) | c3a | −30 |
| up to 3 `moved` hops, and the per-isolate hint cache with its eviction (§3; redirects, `moved` and probe 300 → 240) | c4 | −60 |
| `refAdd`'s answer for a user being moved (−10); the meta table, now created here with `uver` instead of in c1 with `hv` (+20) | c5a | +10 |
| the status fields `moved` and `waitingMessages` (status and CLI 200 → 180) | c6 | −20 |
| `_ember_auth_moving` and the move's guard on the journal, replica, feed and cascade triggers (§7.2; `preparing` triggers and guards 180 → 130) | c7a (revision 6) | −50 |
| the React Native client's adoption of `set-auth-token` (row 23): not dropped, moved to #328, a standalone fix before c1 (D-51; RN client 100 → 0) | c1 | −100 |
| **c1–c7b: ≈ 12,050 → ≈ 11,720** | | **−330** |

Kept, though revision 6 tied them to moves (§21 lists them): `uver` (it orders the member-user copy and profile sync with one home too), `sev` with the inbox and its gap recovery (they detect lost and restored session events), and the mirror's 30-day tombstones and 7-day age rule (a direct send and a re-send can still reorder). The React Native client's adoption of `set-auth-token` was kept too, as a fix of an N = 1 sign-out (row 23), and ships with #328 before c1 (D-51).

Revision 6 said ≈ 14,200 over 13 PRs: c1–c7b ≈ 12,050, c8a–c8b ≈ 2,130, and c1–c3b ≈ 4,670. Revision 5 said ≈ 13,800 over 12 (c1–c7b ≈ 11,570, c8 ≈ 2,220, c1–c3b ≈ 4,650). Revision 6 added ≈ 390 lines and moved c5a's app-side deliveries (460) and c8b's `sev` order and skip (90) into c5c, since c5a would otherwise pass the cap:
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

**c8 is deferred** (D-49). Its slices, its gate (model R in a CI row of its own, review against model R, and c8b's bench run) and its tests moved to [`auth-rebalance.md`](auth-rebalance.md) §17–§18. #250 plans no CI row for model R.

## 18. Test plan

Remote runs stay inside #283's bench envelope: **≤ ≈ 1M rows written per run** (RB4-1), with the arithmetic below the table. Anything larger is a proposal for #283 (Appendix B).

| Slice | Node | workerd | Model | Bench |
|---|---|---|---|---|
| c1 | tag round-trips; `shardOf` for legacy, tagged and malformed values; `place(·) mod N` consistent for every power of two ≤ 64; generators under the ALS scope and outside it; the session hook sets id and token from the user id's bucket; every placement hook reads it, and a legacy user's rows take a bucket of shard 0; the API-key wrap of an app generator (the RN client's adoption tests of row 23 go with #328: an account switch with a late slide for the old account, a sign-out with a slide in flight, a re-issue by `change-password` with `revokeOtherSessions`, a same-value slide, two requests across a re-issue, A5-3); a test that fails when Better Auth adds a `generateId` call outside the adapter; N = 1 tokens and ids byte-identical to today | 33-character tokens verify in `lookupSession`; a misrouted request is refused; the flag off gives today's DDL | — | — |
| c2 | the protocol over N in-process shards on `node:sqlite` with a fault-injecting transport (loss, duplicate, crash, delay, abort): every Better Auth flow that creates a unique key, two racers per key, U1 and U2 asserted after each step; a commit without its own grant refused by the trigger; a profile update leaves the binding alone; the confirm sets the owner; a re-send keeps `sentAt`; per-pair queues: one stuck target does not block another, and nothing parks | N = 4 real Auth DOs: concurrent sign-ups for one email (1 winner); an abort releases at once; a crash between grant and commit (`ctx.abort`), the entry cleared by D's check; the outbox re-sending a confirm | `reservation-model.ts` at §5.4's jobs in CI's `auth` row (clock, owner and re-run jobs included); multi-key creates as a third scenario; the unchecked bounds with partial-order reduction | — |
| c3a | Better Auth's adapter suite (460 tests) unchanged at N = 1, and at N = 2 through the router for the routable tests; the owner rule for every clause the organization plugin issues (§6.9: row ids, `membershipKey`, `incrementOne`), each asserted to its shard; `AuthNotRoutable` for each unlisted scan; accept-invitation and SSO deferral with an injected failure | the OAuth callback on X with a user on H; **an existing email-and-password user homed on H signs in with Google on a new device whose callback runs on X: the account is created on H, with its key reserved by H, and a second sign-in finds it** (RB3-3); IdP-initiated SAML for an existing user homed elsewhere refused cleanly (nothing commits, the 500 names c3b; D-76); accept-invitation to a team for a user homed elsewhere refused cleanly (`setActiveTeam`'s answer is read: nothing commits, the 500 names c3b, review A-3 on #374) | — | — |
| c3b | a re-run of every audited transaction (no duplicated after-commit hook); one test per Better Auth catch site (sign-up's `createUser`, `with-hooks.mjs:207-216`) with a need recorded and the exception swallowed: nothing commits, then the re-run commits; a new OAuth user commits in one run; K remote needs complete in K + 1 runs; pinned ids are equal across runs, per transaction of a request (RB3-11); a send callback (verification email, reset, OTP, magic link, invitation) runs once, from the committing run, and not from a run rolled back for a re-run (RC17) | **two shards reserving on each other under load, no stall**; IdP-initiated SAML for an existing user homed elsewhere signs in (moved from c3a, D-76); accept-invitation to a team for a user homed elsewhere sets the session's active team (moved from c3a, review A-3 on #374) | the reservation model's re-run jobs in CI | — |
| c4a | the routing table against Better Auth's endpoint list (a test fails on an unrouted endpoint of an audited plugin, `/expo-authorization-proxy` included); probe ownership with plain, hashed and custom `storeIdentifier` | every row of §3.2 in the walk at N = 4, by counter, with the rows a later slice completes (c5a, c5b, c6) refused cleanly and naming their slice, nothing committed (D-80); Expo OAuth through the proxy; singleton exact counts at N = 4 for the routing scenarios; a second redirect answers `AuthRouteLoop`; `/jwks`: a token signed on shard 3 verifies through the Worker's union, one shard unreachable answers 503, N = 1 byte-identical (D-80) | — | local Miniflare (`docs/spikes/local-bench`): sign-up, sign-in and `sensitive` rates at N = 1, 4 and 16, with the limiter on |
| c4b | — | isolate memory at N = 64 with full windows; shard 0 at N = 16 with legacy traffic and its 16 pages; the compact index answers what (b)'s index answers on random pages, a filter of 2¹⁹·P bits is read at its own width, and shards with P = 4 and P = 16 serve the same grants; the grant reset after a remote write (moved from c3b, D-77) | — | isolate memory at N = 64 with full windows, and the refresh ceiling past N = 16, recorded in `docs/PERFORMANCE.md` as a measured limit (D-47, part of c4b's acceptance) |
| c5a | c4a's refusal (c4a-9, D-82) deleted, and the walk's `invitee /organization/accept-invitation` row out of `LATER`, served; copy convergence by `uver` under reordered and duplicated deliveries; a profile update between `refAdd` and O's commit; **a user delete racing add-member, accept-invitation and add-team-member** at each interleaving (RA7, RB7, RC2): no member row or copy survives, and a route that fails to register answers before the invitation is accepted; the removed-member-does-not-reappear case; the cascade after a user delete with O down | org create, invite to a new email, sign-up, accept and `get-full-organization` at N = 4 (2 DO calls, asserted); delete a member user | model R's no-move part, moved from `docs/spikes/auth-sharding/move-model.ts` into `packages/auth/test/move-model/` and run in CI's `auth model` row (D-52; `vitest.model.config.ts` includes it): R2 and R3 with `moves: 0` (as revision 6 defines them, both include a move), and the seeds they rely on at `moves: 0`, each after its baseline: `refadd-async` and `pending-add-drops-row` (already move-free), `delete-without-tombstone` and `sync-without-version` (re-run at `moves: 0`, kept only if still caught). **Budget**: each job under 2 minutes, like the row's refresh-model jobs; a job over it is split in a stated way, as R17 and R18 were. State counts are measured when the jobs move. The move jobs stay in the spike for #327 | — |
| c5c (profile half, D-89) | the app-side sync check drops an older `uver` and keeps a deleted user deleted; profile rows apply newest `uver` first, with a `shard` function that changes target and with a crash-recovered row that skips versions (RB5-4); a row older than 7 days is reconciled through `userForSync`; the inbox: a subscriber throwing for one user delays only that user's later deliveries, other users' profile sync passes, nothing parks (A4-4); the order walk of both sides with its seeds (c5c as built). **Moved to #235 (D-89):** a lost inbox row resynced after the bound, a stale `sessionsResync` dropped, `userGone` and the stray event after the tombstone's expiry (A5-1, A5-6, RB5-2, RB5-5) | **a point-in-time restore of an app shard** (`restore.ts`), profile half (D-90): the audit asks every Auth shard and re-sends the users above the marks recorded with the restored bookmark, a user first seen after the restore point included, a delete lost to the restore re-sent though a delivery reached the shard before the finish (review A B2), in pages resumed after a lost one (`packages/runtime/test/auth-inbox.test.ts`); the session half (a user's sign-in and revocation resynced) moved to #235 | none in c5c (D-52 as amended by D-89): model R's R17–R19 at `moves: 0` and the seeds `gap-waits-for-operator`, `restore-without-audit`, `session-event-parks` and `sev-refuse-at-head` moved to #235 ([moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)); the model's APP `sync` corresponds to the code's `Shard.authInboxTurn` and `applyInboxRow` (`inboxPick`, `internal.users.sync`, `inboxApplied`), without the event rewriting, the late reconcile or the tombstone's 30-day expiry (c5c as built) | — |
| c5b | mirror convergence with tombstones under a duplicated direct send, and after an org or team update; §6.9's endpoint walk at N = 4 with the router's trace; **`/organization/list`, `list-user-teams` and `list-user-teams?userId=<another member>` return the same bodies at N = 1 and N = 4, with app-defined fields** (RB3-6); the source family accepts `auth` and `auth:<k>` and refuses anything else; resync selection by family | replicas reach `org:<id>` from O only, with the user row before or with the member row; a shard-0 org keeps source `auth` with no resync after `enable` | — | `get-full-organization` at 10, 100 and 1,000 members (RA18, RB13) |
| c6 | `defineAuth` refusals; cursor merge with ties on `createdAt`; `missingShards` | rotation fan-out (normal, emergency, secret) with one shard failing; dashboard browser test with the shard picker | — | remote, in the envelope, two runs of ≤ ≈ 0.7M rows each: the full mix at N = 1 and at N = 8, each on 50k seeded users; the `sensitive` rate per shard; the sign-in timing pairs of c4a-11 at N = 8 (registered on another shard, registered on D, unknown; the method of `docs/spikes/local-bench/auth-shards-timing.ts`), so A18's residual is measured over a real network (D-83) |
| c7 (follow-up #332) | the precondition scan; **the data-preserving rebuild** (row digests equal, foreign keys as expected, **the index set equal to the N > 1 DDL's, with no `__ember_` object or duplicate left**, **the trigger set identical to the one before** plus the cascade triggers (CodeRabbit r4832057497), `team`'s `bdel` included (RC14), the final transaction passing with `legacy_alter_table` off and on, no journal rows, org flows pass; RA8); **the next `migrate()` is a no-op** (its statements leave `sqlite_schema` unchanged, A5-7) at N > 1 after the rebuild; the old table renamed and drained (RB5-7, RB5-15); a user deleted at N > 1 leaves no member, team member, invitation or SSO row on its home (CodeRabbit r4830965233); a mirror upsert older than 7 days reconciled from O (CodeRabbit r4830965196); **a crash and resume at every step and chunk** from `_ember_auth_enable`; **a verify mismatch** (a row removed from a rebuilt table, a directory entry with another binding) stops `enable` before the switch; **`--abort` restores shard 0 to the bookmark** and clears the pause; the boot never runs a step (RB3-4) | enable on a populated N = 1 deployment (10k users); **the pause allowlist route by route** (D-56: JWKS, the feed, JWT refresh in `worker` mode and, with Q12, `/get-session` served; every write answering 503 `AUTH_BUSY` with `Retry-After`; a slide skipped); legacy and new users sign in after the switch; legacy tokens keep working; `paused_at`, `resumed_at` and the 503 count recorded | the reservation model unchanged: no `adopt` or legacy-probe extension, since an adopt meeting another binding is a verify failure | remote, in the envelope: `enable --shards 8` of 30k seeded users (≈ 0.84M rows): pause duration, rows written and shard 0's DO time per user; B3's 1M users measures the per-user cost before a production app runs it |

**The envelope's arithmetic** (RB4-1). Rows written, with index entries, as §11.2 counts them, corrected with B1's measurements (D-64):
- **Seeding** a user with one session and one account writes **12 rows** at N = 1 (user, account and session, each with every index, the session's `expiresAt` index included), **15 with profile sync** (its journal triggers write and delete a journal row per imported user); at N > 1 add the directory entry and binding. Revision 6 counted ≈ 9 (B1, D-64).
- **Traffic**, per operation at N = 1 with the limiter on (B1): a sign-in writes 9 rows and a sign-up 22, each plus ≈ 3 for its limiter bucket, deleted later in bulk; a limiter `consume` ≈ 5; a `/get-session`, a DO-path refresh or a `sensitive` check none (`/get-session` and `/token` are exempt from the limiter on `main`, #287). Revision 6 counted ≈ 4 per sign-in and ≈ 1 per `/get-session` or `sensitive` check.
- **The 10k and 50k points, before c1** (N = 1, (b) and the limiter on): seed 10k users (0.15M with profile sync), measure the five operations and C, grow to 50k (0.48M), measure again. **≈ 1.14M rows as run**, the 10k point's repeated passes included (revision 6 estimated ≈ 0.75M). Their numbers may confirm (i), never choose (ii) (Q2, A5-2), and they did. Revision 6 proposed them as Q14's separate run; with B1 authorized (D-48), B1 measured them on its way up to 1M users (Appendix B, "B1 as run").
- **c6's mix**, one run per N: 50k users (≈ 0.6M without profile sync, ≈ 0.75M with it) and its traffic at the per-operation rows above, sized to stay ≤ ≈ 1M: **≈ 0.85M** each with revision 6's ≈ 0.25M of traffic.
- **c7's `enable`** (follow-up #332): ≈ 19 rows per user (§11.2: ≈ 8 for the directory backfill and its queues, ≈ 2 for the derived tables and the rebuild, their index entries and the receivers' dedup rows). 30k users: ≈ 0.36M seeded + ≈ 0.57M: **≈ 0.93M**.

Larger runs (1M users and more, N = 64 at its ceiling, the real-gap drain at N = 32) are proposals for #283, written in its terms in Appendix B. None is part of any slice.

## 19. Out of scope and follow-ups

- **SCIM at N > 1.** Its batches change many users in one transaction, whose homes are spread by email. A SCIM design needs per-user steps or per-home batches.
- **`oauthProvider` / `oidcProvider` / `mcp`.** They need a tagged authorization code. That means an upstream option for the code generator, or a code-to-shard pointer written by the issuing shard.
- **`deviceAuthorization`.** A single owner for the device/user pair.
- **`oauthProxy`, `oauthPopup`.** An audit of their cross-origin state.
- **`enable` for existing deployments (c7)**: §11.2, follow-up #332 outside #250 (D-59), with the Auth bookmark and restore (O4, H5) and the pause allowlist (D-56, H6). Built when an existing app needs N > 1.
- **The rebalance (c8)**: [`auth-rebalance.md`](auth-rebalance.md), deferred outside #250 (D-49, follow-up issue #327). It is built when a real app needs to move existing users off shard 0. Owner point O5 (accepted under D-57) adds a note to #327: with a write pause allowed (D-53), the rebalance may become an offline re-homing under a pause, which could be much smaller than c8; moved users' tokens would still change.
- **Resharding N → N'.** Bucket moves with the deferred rebalance's move protocol, plus a plan for directory entries and org rows.
- **App-declared routes for unaudited plugins** (`ember.authRoutes`), the escape hatch for D-c10's refusal.
- **An email-keyed pointer for invitations,** if the invitations scatter shows up in profiles.
- **A secondary index for substring search over users at scale.**
- **A per-user default for profile sync at N > 1** (D-c16 warns today; Q10).
- **Moving legacy organizations off shard 0** ([`auth-rebalance.md`](auth-rebalance.md) §11.3.7, Q11): a replica-source handover with a resync per org, refs rewritten on every member's home, and forwarding for the org's tagged ids. It needs its own model, like model R. Revision 6 made it part of #250's exit for B2B apps if c5b measured a launch's org calls above ≈ 1.5 ms; that trigger assumed the rebalance had moved the app's users, so with the rebalance deferred it follows the rebalance (§21 Q11).
- **(b)'s model with per-feed sizes** (§7.2): c4's review runs `packages/auth/test/refresh-model/` with shard k > 0's sizes.
- **`/get-session` in the Worker** (auth-refresh's follow-up, Q12). It is the cheapest lever on the N = 1 knee (§1), and it helps at any N.
- **Partial-order reduction in the checker**, to close the reservation model's unchecked bounds (§5.4).
- **Refresh coverage in the Worker past N = 16** (A4-3): a smaller per-row index, or isolate memory beyond ≈ 33 MB (§7.2).
- **N = 1's Worker refresh on the compact index** (#384, D-84): same bytes, a bisection instead of (b)'s scan (c4b-1).

## 20. Tensions found in #217, #235, #243, #250 and auth-refresh.md

1. **D-b22 budgets the whole DO for refresh work.** It gives the ≈ 390/s ceiling to reconfirmations (240/s) plus a rollout (150/s). That leaves nothing for sign-ins, `sensitive` checks, feed reads or the limiter on the same DO. Its "≈ 20M supported" therefore holds only with near-zero sign-in traffic. §1 states the combined budget. Suggested fix: auth-refresh's D-b22 text should say that its budget excludes sign-ins and `sensitive` checks.
2. **auth-refresh §4.3 assumes one DO.** Secret-rotation confirmation (`wrappedUnder`) and the emergency rotation do. At N > 1 they must fan out and confirm every shard (§7.3).
3. **auth-refresh §5.1's grant reset reads only the executing DO's feed.** A write that lands on another shard is invisible to it. Remote writes must return their feed rows (§7.2).
4. **auth-refresh §3.3's window, filter and spill cap are per DO.** 16 pages and 1 MiB per snapshot do not scale to N snapshots per isolate. Shard 0 keeps them, each shard k > 0 gets P = min(16, 256 / N) pages in a compact isolate index, a size changes only with the epoch, and N is capped at 64 (§7.2, RB3-15, A4-3). c4 amends auth-refresh §3.3. Coverage grows N-fold only up to N = 16 (Q2).
5. **#217 (option 3) proposes `auth:<hash(userId) % N>` with the directory as "a separate DO set".**
   - `hash(userId)` cannot route a sign-in, a sign-up or a reset by email: the user id is unknown until the user is found. Even with a directory, every sign-in would pay a directory call before reaching the user's shard.
   - This note places a new user at its email's directory shard (D-c3) and tags its ids. A sign-up then commits the entry and the user in one local transaction, and a sign-in makes today's two calls (three at N > 1 as built, with A18's pad: c4a-11).
   - A separate directory DO set would be a new DO class (PLAN D4), and every sign-up would cross DOs.
6. **#235's ordering and dedup are per source shard.** At N > 1 they become per (source shard, target Auth shard). A non-routable `where` must be refused (`CommandNotRoutable`), and creates need a target rule (§10.1). Recommended at N = 1 too, as a warning.
7. **#243's "once per minute per Auth DO isolate"** becomes up to N per org per minute. Moving the limit to the Worker, which auth-refresh's follow-up already does for the refresh path, makes it independent of N (§10.2).
8. **PLAN §9's "strong uniqueness on email and slug"** comes from one DO's SQL and does not survive sharding by itself (§5).
9. **PLAN D16 and §5 call `Auth` a single DO** (§16).
10. **The L3 replica pipeline has one source name, `auth`, and orders by source sequence** (`auth-outbox.ts:323`, `replica.ts:426-445`). At N > 1 it needs a source per shard and a single source per org (§6.5). contracts.md should say so.
11. **#250's exit criterion** ("Auth throughput … scales with the number of auth shards, re-measured and published") needs (c). The allowlist's `removedBy: "#217"` on `sessionCheck` and `jwksFetch` cannot be met by (b) or (c), since both calls stay by design (§12). Q2.
12. **Profile sync's default target is the singleton `global:main`** (`auth-outbox.ts:33,193`). Sign-up throughput past ≈ 1,000/s needs a per-user target, whatever Auth does (§1, D-c16).
13. **The Auth outbox is one FIFO across targets and parks a row after 10 attempts** (`auth-outbox.ts:35-38,177-180,358`). Protocol messages need per-pair queues that never park (§5.2, D-c19, RA15). Session events and profile sync to app shards must not park either (§5.2, A4-4, RB4-3, RB4-4).
14. **Ember's React Native client adopts `set-auth-token` only at sign-in and sign-up** (`packages/react-native/src/auth.ts:212-224`; `request()` reads only `set-auth-jwt`, 203-204). Any server-side token re-issue needs `request()` to adopt it, **only if the answer's session is still the signed-in one** (`sentSession && sentSession === this.sessionToken && token !== sentSession`), as a re-issue that keeps the same answer's JWT bound to the new token and fires no identity listener (§15 row 23, [`auth-rebalance.md`](auth-rebalance.md) §11.3.8, RA4, RB2, A5-3, RB5-3). Better Auth's bearer plugin sends `set-auth-token` on every session slide at N = 1 too, with the same value, which must be a no-op (A5-12). Adopting first through `setSession` would drop the JWT (`setSession` clears `this.jwt`, and the `sentSession` check then fails) and re-run every query; adopting from any answer would let a late answer for a signed-out or switched-away session take over (A5-3). The rule ships with #328, a standalone fix before c1, not in c1 (D-51). **#328's departures (as built, PR #355; §15 row 23):** adoption also needs a 2xx answer that names the signed-in user (the body's `user.id` and the JWT's `sub`, wherever present), since `multi-session/set-active` and magic-link verify can return another user's token (Gitar's finding); a device that knows no user yet (`validateOnLoad: false`, nothing fetched since launch) adopts nothing; a re-issue drops the held grant, bound to the old token, and takes none from the re-issuing answer.
15. **`/get-session` is still a DO call under (b)**, at every app launch, and #283(A) measures sign-ins only. The N = 1 decision needs the full mix (§1, Q2, RB9).
16. **The organization plugin issues row-id and derived-key clauses** (`membershipKey`, `incrementOne`), which an owner rule on placement fields alone cannot route (§4.1, §6.9, RB8).
17. **(b)'s isolate index holds ≈ 375 KB per page.** c4 adds the compact index, which does not change (b)'s wire format, so b2 needs no version field (§7.2, RB4-5, A4-10). Revision 6 also had c7 add a move guard to (b)'s feed triggers; it went with the rebalance.
18. **#303's JWKS budget of 4,800 bytes holds ≈ 36 keys.** Past N ≈ 32 (≈ 16 with retired keys) some shards' keys are fetched by `kid` (§7.1, A4-6).

## 21. Decisions

The owner answered revision 6's questions on 2026-12-08, and the manager recorded them on #250 as D-46 to D-49:
- **D-46**: go on c1–c7, with Q12 first; c1 starts once B1 confirms (i); meanwhile the work goes on #218, #217's slice (b) and #220 (Q12's order amended by D-67: in parallel with c1).
- **D-47**: option (i), unless B1 chooses (ii); #250's criterion kept; refresh's Worker ceiling past N = 16 recorded in `docs/PERFORMANCE.md` as a measured limit, from c4's isolate-memory measurement at N = 64.
- **D-48**: B1 (≈ $11) authorized; it runs separately.
- **D-49**: c8 (the rebalance) not now: c8a–c8b and model R's CI row go to a follow-up issue outside #250, built when a real app needs to move existing users off shard 0. Parts of c1–c7 that exist only for c8 are dropped (§17 gives the shrink).
- **D-51**: the React Native client's adoption of `set-auth-token` (§15 row 23, D-c20) fixes an N = 1 sign-out today, so it ships as a standalone fix, #328, before c1; c1 drops it (§17).
- **D-52**: model R's no-move jobs get CI with their slices: c5a moves the no-move part into `packages/auth/test/` with R2 and R3, c5c adds R17–R19, in CI's `auth model` row (§18); the move jobs stay in the spike for #327. **Amended by D-89:** R17–R19 and their seeds move to #235 with the session half; c5c adds no R job.
- **D-89** (manager, on c5c's plan, 2026-12-12): c5c ships profile sync end to end in one PR; the session half (§15 row 21, the session halves of rows 29–31, `sev` and its order, the gap timer, the resyncs, `userGone`, R17–R19 and their seeds) moves to #235, which builds session events ([moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)).
- **D-90** (manager, same day): the restore audit's profile half stays in c5c; the app shard asks every Auth shard, N from the configuration, never from its own marks' list (#386 A-M2), for the rows above its restored mark, a user first seen after the restore point included.
- **D-53** (owner): existing environments may take a short planned downtime; a migration is an explicit CLI step with a brief write pause, or an export and import, never a live mirror, dual write or cutover-only lease, fence or freeze. **D-56** (manager, on the re-plan): `enable` becomes one step under an Auth write pause with a stated allowlist (§11.2 step 3), and c7 adds the internal Auth bookmark and restore (≈ 100 lines). **D-57** (owner): owner points O1–O5 accepted as applied; for this note O3 (one paused step, pause ≈ 0.8 ms per user, apps above ≈ 2M users start at N > 1), O4 (the Auth bookmark) and O5 (a note on #327). **D-59** (manager, on the owner's rule to build only what #250's exit criteria and each issue's acceptance criteria need): c7 moves to follow-up #332, and #217 closes with c6 (§17).
- **D-67** (owner, on #250): **Q12 makes no limiter `consume`**: a Worker-served `/get-session` keeps #287's exemption, makes no Auth DO write and continues during `enable`'s pause (OQ1 of [`get-session-worker.md`](get-session-worker.md)). **Q12 runs in parallel with c1** inside #250, as about one PR, and no longer gates #217(c) (OQ3). The owner also approved that note's defaults: the RN grant store stays in memory, with a persistent store opt-in, and the Worker path is off for apps with Better Auth `hooks` unless they set `getSession: true`.
- **D-64** (manager, on B1's results, PR #352): B1 confirms (i), B = 1.06 against C / 2 = 0.31 CPU-s/s at 1M users (f = 4, Q12), so c1 may start (D-46); the 10M-user run is not triggered; the points B1 found ill-defined are decided as in Appendix B, "B1 as run".
- **D-76** (owner, on c3a's questions, 2026-12-09): (1) IdP-initiated SAML for an existing user homed elsewhere needs a read of the user inside the provisioning transaction, so it moves to c3b's tests; c3a refuses it cleanly (nothing commits, the 500 names c3b). The SSO deferral test asserts that a provisioning write failing after the commit answers 500 `AuthRemoteUnavailable`, the user and account stay committed, and a retried sign-in provisions the member. A read cache inside a transaction only if needed, under strict conditions; otherwise `AuthNotRoutable` naming c3b. (2) The membership mirror's interim is flag-only: `<model> where userId` served by the user's home until c5b, with a test showing the gap, and a §17 note that c5b lands before c6. (3) Ids split by tag until c5a; `invitation where email` is `AuthNotRoutable` until c5b. Better Auth's adapter suite at N = 2 runs with an exact `disableTests` list, each entry with its kind, pinned by a test, with an `AuthNotRoutable` assertion per kind. Profile sync's journal row lands in the home's outbox exactly once and nothing in the executing shard's.
- **D-77** (parent, on c3b's questions, 2026-12-09): (1) the write-first need, narrow and fail-closed: only an `account` create linking a provider identity to an existing user homed elsewhere; every other key-setting remote write inside a transaction stays `AuthNotRoutable`; a re-run whose write differs fails closed; a failure after the write is logged as the mirror of `AuthPartialCommit` (`AuthWriteFirstKept`), its leftover state in the operator notes; a departure from D-c6 (§4.2). (2) The reset rows and their workerd test move to c4 (§17, §18). (3) Only lookup misses outside a transaction are pre-reserved; SSO taking several runs is a departure; §18's "a new OAuth user commits in one run" is about social OAuth and stays. (4) Sends: the core and organization callbacks are wrapped; an audit test pins every send call site; `dispatchVerificationEmail` inside SSO's transaction is sent once. Pinned session ids and tokens, and a read cache only inside the transaction, accepted.

The owner approved c1–c7 as designed, so a question that D-46 covers is "accepted as recommended". Revision 6's questions, recommendations and full reasons are in this note's history (commit 25d263f0 on PR #300's branch); Q13's row is quoted in [`auth-rebalance.md`](auth-rebalance.md).

| # | Question | Decision | Reason, short | D |
|---|---|---|---|---|
| Q1 | Go or no-go on c1–c7 | **Go** (owner), c1 after B1 confirms (i) (it did, D-64), Q12 in parallel with c1 (D-67, which replaces D-46's "Q12 first"). An existing app that runs `enable` (c7, follow-up #332, D-59) gets its **new** users spread over N shards; its existing users and organizations stay on shard 0 (§11.2, §11.3). `enable` costs ≈ $21 per million users, once. **Changed under D-53 and D-56** (O3, accepted under D-57): it runs as one step under an Auth write pause of ≈ 0.8 ms of shard 0's time per user, ≈ 1 ms with the fan-out and the verify, plus one deploy: about 20–40 s at 10k users, 2 min at 100k, 16–17 min at 1M and 2.7 h at 10M (estimates, §11.2), instead of revision 6's live run at half of shard 0's off-peak spare time (≈ 8.3 h at 10M sessions, ≈ 95 h at 20M). | With launches counted, one DO is over its budget at the #217 target at any peak (§1); c1–c7 give new apps and new users the N-fold ceilings. | D-46 |
| Q2 | Scope versus #250 | **(i): implement (c) inside #250, unless B1 chooses (ii)** (owner). **B1 confirmed (i)** (D-64): B = 1.06 against C / 2 = 0.31 CPU-s/s at 1M users (Appendix B, "B1 as run"). **The switch rule stays only as B1's decision rule**: from B1's numbers at N = 1 with (b) and the limiter on (t_gs, t_si, t_su, t_se, t_r and one DO's capacity C), take (ii) only if B = 116 · t_r + 0.02 + f · (116 · t_gs + 11.6 · t_si + 1.2 · t_su + 116 · t_se) ≤ C / 2 at f = 4, with t_gs 0 once Q12 is in (no `consume`, D-67). The 10k and 50k points may confirm (i), never choose (ii) (A5-2, RB5-1). **Criterion 1 is kept** as written, and **refresh's Worker ceiling past N = 16 is recorded in `docs/PERFORMANCE.md` as a measured limit**, from c4's isolate-memory measurement at N = 64 (§7.2, part of c4's acceptance). "Re-measured and published" means: local Miniflare rates at N = 1, 4 and 16 (c4); remote runs in the envelope, each ≤ ≈ 1M rows (§18): the full mix at N = 1 and N = 8 on 50k users (c6); the results in `docs/PERFORMANCE.md` and PLAN §9. #217 closes with c6 (D-59): the criterion is met on new environments at N > 1, and the `enable` run of 30k users moves with c7 to #332. If B1 chooses (ii), the criterion is amended to "JWT refresh scales in the Worker; the Auth tier's remaining ceilings are measured at N = 1 (#283) and published", and (c) moves to a "Hyperscale 1" epic. | One DO saturates at a peak factor of ≈ 1.4 at the target, ≈ 3.8 with Q12 (§1). With Q12 the margin is thin: at the estimates B ≈ 1.04 DO-s/s, about 2.1× one DO's half-budget, so B1's numbers can flip it (RC5, RB3-5, RC11). The criterion is about scaling with shards, which refresh still does past N = 16 through the spill filter and the DO path. Ongoing costs of (i): the feed reads (≈ $43 per shard per month at the target, §13), a second code path behind `ember.shards`, and `enable` for existing apps. | D-47, D-64 |
| Q3 | PLAN changes (§16) | Accepted as recommended: each lands with its slice. | Each change describes only what its slice makes true; D4 is unchanged. | D-46 |
| Q4 | Migration for existing deployments (§11) | **`enable` as one CLI step under an Auth write pause** (D-53, D-56; O3 accepted under D-57), opt-in and one-way, replacing revision 6's live two-phase `enable` that D-46 had accepted. New environments start at N > 1 when their expected full mix at peak is over half of one DO (above ≈ 2M sessions with daily launches and a 4× peak, §1), and **an app above about 2M users should start at N > 1**, since its pause would pass half an hour (≈ 1 ms per user with the fan-out and the verify, ≈ 32 min at 2M, §11.2). **`enable` is not built in #250**: it is c7, follow-up #332 (D-59). **The rebalance is not built in #250** either (D-49, Q13). | `enable` is cheap and spreads every new user; a pause makes it simpler and verifiable, and both production apps are small (D-59). | D-46, D-49, D-53, D-56, D-57, D-59 |
| Q5 | N ≤ 64, and N → N' refused in v1 | Accepted as recommended, with its two ceilings: refresh coverage in the Worker grows N-fold up to N = 16, then stays at ≈ 9.5× the #217 target at an 8× peak (recorded as a measured limit, Q2), and #303's 4,800-byte JWKS budget holds ≈ 36 keys, so past N ≈ 32 some keys are fetched by `kid` (§7.1, §7.2). | Isolate memory stays ≤ ≈ 33 MB at N = 64 whatever the load; past each ceiling the cost is DO-path refreshes or one key fetch per cold isolate, not a failure. A split would reuse the deferred rebalance's move protocol. | D-46 |
| Q6 | Plugins refused at N > 1 (D-c10) | Accepted as recommended, with the follow-ups of §19. | A refusal at config time beats a runtime failure; N = 1 is unaffected. | D-46 |
| Q7 | Public API beyond #217 (§15) | **Accepted as recommended, without the items only c8 needed** (the `rebalance` command, token re-issue with aliases and `sessionRekeyed`, `AUTH_BUSY` for API-key requests of a frozen user, and session-event order across moves; quoted in [`auth-rebalance.md`](auth-rebalance.md) §R). What remains: `ember.shards` and `ember.locationHint`; `AUTH_BUSY` and the five 500 codes; the three cookies (`auth_home` long-lived); `EMBER_AUTH_PLACE_KEY`; `ember auth shards status` and `ember auth shards enable`; per-shard status, rotation and users fields; the replica source family (`auth`, `auth:<k>`); the React Native client's `request()` adopting `set-auth-token` only for the session still signed in (row 23; it ships with #328 before c1, D-51); `*.before` hooks re-running and send callbacks deferred to the committing run; the app-side `uver` check; the ordering contract of session events per user, with `sessionsResync` in place of lost events and `userGone` last (§10.1, row 21); profile sync applied newest `uver` first; `sessionResyncs`, `stuckSessionEvents`, `stuckProfileSync` and `ember auth events skip --kind`. `ember.authRoutes` stays out of v1. | Each is needed to run, migrate or observe N > 1. | D-46, D-49 |
| Q8 | Feed-read cost × N (§13) | Accepted as recommended; documented as "choose N from load, not sessions". | ≈ 5 % of the Worker request bill at the target, for an N times higher ceiling. | D-46 |
| Q9 | #235 and #243 adjustments (§10) | Accepted as recommended, without the `sessionRekeyed` event (D-49): per-target ordering, create targets, bounded waits for cross-target references, `CommandNotRoutable` (a warning at N = 1 too), authorization by the member row on O, session events and profile sync through the app shard's per-user inbox with the automatic resync, and the pre-warm limit in the Worker. Posted as comments on #235 and #243. | Both issues stay implementable, and adopting the rules before (c) avoids breaking apps later. | D-46 |
| Q10 | Profile sync at N > 1 (D-c16) | Accepted as recommended: warn in v1 when it targets `global:main`; revisit the default once #283 measures what `global:main` sustains. | Changing the default moves app data, which is the app's decision; the inbox adds ≈ 0.1 ms per delivery there (A5-11). | D-46 |
| Q11 | Legacy organizations stay on shard 0 in v1 | **Accepted as recommended for v1** (D-46). **Flagged**: its trigger, the org move joining #250's exit for B2B apps if c5b measures a launch's org calls above ≈ 1.5 ms, was computed for an app whose users the rebalance had moved. With c8 deferred, a legacy B2B app keeps its legacy users on shard 0 as well, so moving its orgs alone relieves nothing, and the org move follows the rebalance, #327 ([`auth-rebalance.md`](auth-rebalance.md) §11.3.7, §19). c5b still measures the cost. | New orgs spread from `enable`; an org move needs a replica-source handover, refs rewritten and forwarding, ≈ 1,200 lines and its own model. | D-46, D-49 |
| Q12 | `/get-session` in the Worker before (c), keeping the limiter's `consume` | **Yes, in parallel with c1** (owner, D-67, replacing D-46's "first"): about one PR inside #250, designed in [`get-session-worker.md`](get-session-worker.md). **No limiter `consume`**: there was none to keep, since #287 exempts `/get-session`; "no `consume`" is "no behaviour change", RC11's intent. | It cuts every DO call a session makes beyond its daily renewal, at any N: ≈ L× for clients that reach the DO L times a day, ≈ 0 at one launch a day (that note's §5.2, which corrects §1's levers). A Worker-served `/get-session` writes nothing in the DO, so it stays served during `enable`'s pause (§11.2 step 3). | D-46, D-67 |
| Q13 | Build c8, the rebalance? | **Not in #250** (owner): c8a–c8b, model R's CI row and B4 move to a follow-up issue outside #250 (#327), built when a real app needs to move existing users off shard 0. The spec is [`auth-rebalance.md`](auth-rebalance.md). | `enable` already spreads new users over N shards. | D-49 |
| Q14 | Sequencing against #283 | **Superseded by B1's authorization** (D-48): B1 runs now and measures the 10k and 50k points on its way up to 1M users, and c1 starts once B1 confirms (i) (D-46). | Only B1 can choose (ii), so measuring first with B1 settles Q2 before c1. | D-46, D-48 |

### Known open points

These stay open after the acceptance, each with its effect:
- **Closed: B1 confirmed (i)** (D-64). c1 may start (D-46); #250's criterion stands as written.
- **The peak factor f is an assumption** (f = 4 in Q2's budget; RB5-9). Effect: the knee (f ≈ 1.4; Q12's gain in [`get-session-worker.md`](get-session-worker.md) §5.2) and Q2's margin move with it; #283 cannot measure it.
- **The costs and durations are estimates** until c4–c6, and c7 in #332, measure them: the inbox's ≈ 0.1 ms per delivery (Q10), `enable`'s ≈ $21 per million users and its pause of ≈ 0.8 ms per user. Effect: Q1's and Q4's numbers can move.
- **H5: the Auth DO has no PITR path today** (D-53 exposes it: `enable`'s "bookmark first" needs one). Effect: c7 adds an internal `bookmark` and `restore(bookmark)` on the `auth/shards` feature (≈ 100 lines, O4, accepted under D-57), used only by `enable --abort`; outside `enable` an Auth DO still cannot be restored.
- **H6 / U1: the pause's read allowlist** (D-56). Requests the Worker serves without an Auth DO write continue (JWKS, the feed, JWT refresh in `worker` mode, `/get-session` served in the Worker); every request that needs a DO write answers 503 `AUTH_BUSY` with `Retry-After`. **Settled for `/get-session`** (D-67): Q12 makes no limiter `consume`, so a Worker-served `/get-session` continues, and a DO-path one writes only for a due slide (skipped) or an expired session's delete. c7's acceptance tests the list.
- **A third `AUTH_BUSY` case** (D-56): `enable`'s pause answers every Auth DO write with 503 `AUTH_BUSY` and `Retry-After` set to the pause's remaining estimate, where D-c14's two cases use `Retry-After: 1`. Effect: a client that retries after 1 s regardless retries for the whole pause; no new code or mechanism (D-53's circularity rule), c7 documents it with the allowlist.
- **`enable` holds the registry lock** for the pause (§11.2 step 1), so a crashed CLI blocks deploys until a re-run or `--unlock` (catalog.md H7), and Auth writes stay paused until a re-run finishes or aborts. Effect: the operator re-runs `enable` (it resumes) or aborts it.
- **Model R leaves some of §10.1's recovery argued, not modeled**: the app shard's inbox as a table, the audit's selection by queue sequence, and a lost event with no later event (seen at U's next event). Effect on c5c's tests.
- **Model R's move jobs have no CI row in #250** (D-49, D-52). c5a runs its no-move part in CI's `auth model` row (§18), and #235 adds R17–R19 there (D-89); the move cases of R2, R3, R17 and R18 and the seeds that need a move stay in the spike for #327. Effect: c5a's `refAdd` race, and #235's gap recovery once it lands, are checked on every change without moves, and with moves only if #327 is built.
- **Some users stay off their natural shard for good without c8** (D-49): IdP-initiated SAML users, created on their org's shard (§6.6); OAuth users created on a random shard (§2.3); users who changed email. Effect: each pays one redirect on keyed requests (§3), and an IdP-initiated SAML tenant's sign-ins, sessions and refreshes concentrate on its org's shard, which matters for #243's morning burst.
- **The one-redirect cap** (§3: `AuthRouteLoop` on a second redirect) replaced revision 6's three hops, which only the rebalance's `moved` answers needed. Effect: a flow that needs two redirects without a move would fail with a 500; c4's review verifies against the routing table that none does.
- **Q11's trigger now follows #327** (above): the org move comes after the rebalance, outside #250. Effect: a legacy B2B app gets no org relief in #250 beyond new orgs spreading from `enable`.

## Appendix A. Review resolutions

**D-53 amendment (2026-12-08).** The rows below that resolved findings about the live `enable` (A4-1, A4-11, A5-7, B7, B16, RB3-4's live part, RB4-10, RB5-7's capture-trigger part, RB5-8, RB5-15's capture-trigger part, RB5-16) are superseded by §11.2's paused procedure: no deploy runs during the rebuild, nothing else writes, and a directory conflict is a verify failure. The rename-away and drain (RB5-7), `dependents()` (RB5-15), the `_s` index names (A4-1, RB4-2) and the cascade trigger stay, since a correct rebuild needs them whatever the traffic.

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
| A17 | Anonymous users and `generateRandomEmail` | Fixed. A custom generator is refused at N > 1. The generated email was exempt from the trigger until c2's review A-1 showed a typed-in sign-up could duplicate it: it is now reserved like any email (D-75). | §5.1, D-c10, §8 |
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
| **B1. Per-operation DO times at 1M users** (N = 1) | The DO times of `/get-session`, a sign-in, a sign-up, a `sensitive` check and a DO-path refresh (t_gs, t_si, t_su, t_se, t_r), with (b) and the limiter on, and one DO's capacity C, at 1M users are what B1 itself measures at 50k on its way up | t_si, t_su and t_r within 20 %; t_gs and t_se may rise, since the page cache holds less of a 1M-session working set | `ember-bench-*` at N = 1; 1M users with one account and one session each, seeded in steps, with the operations measured at 10k and 50k on the way (§18, D-48); each operation at a fixed rate for 10 minutes; C by a ramp until DO time passes 0.9 DO-s/s | seed ≈ 9M, traffic ≈ 1M: **≈ 10M, ≈ $11** (as run: 12.7M, ≈ $13.34; "B1 as run" below) | Q2's switch rule uses B1's numbers, whatever their distance from the 50k figure: they are the only ones that may choose (ii) (A5-2, RB5-1). B1 also reports each operation against the 50k figure; a rise over 20 % in t_gs or t_se is the case for the 10M-user run below | (b) only; authorized (D-48), runs before c1 and measures the 10k and 50k points on the way up |
| **B2. The full mix at N = 8 against N = 1**, 1M users each | §1's per-shard utilization holds: at the same per-shard load, N = 8 sustains ≥ 6× N = 1's full-mix rate at the knee | ≈ 7× | a second environment at N = 8 seeded with 1M users; the mix at rising rates until one shard's DO time passes 0.8 DO-s/s; N = 1's knee from B1's environment | seed ≈ 12M at B1's measured 12 rows per user, plus N = 8's directory entries and bindings, traffic ≈ 2M: **≥ 14M, ≥ $15** (revision 6: ≈ 9M seeded, ≈ 11M, ≈ $12) | Pass: ≥ 6× (75 % scaling efficiency). Fail: c6's report names the shard and the operation that saturate first | c6 |
| **B3. `enable` of 1M users** | ≈ 0.8 ms of shard 0's DO time and ≈ 19 rows per user; the duration of §11.2 at B1's session count; a deploy that changes the schema mid-rebuild boots | within the estimates; no boot failure | B1's environment after B1: `ember auth shards enable --shards 8`, with legacy users signing in and resetting passwords during it, and one schema-changing deploy with a table `copying` | **≈ 19M, ≈ $21**, plus ≈ 12M (≈ $13) to seed its own 1M users, since B1's environment was torn down (D-64) | Pass: DO time per user within 2× of 0.8 ms, rows within 30 % of 19M, no boot failure, no legacy sign-in refused. Fail: c7's estimates and Q1 are restated before c7 is released | c7 |

**Total ≈ 40M rows, ≈ $44** as proposed; **≈ 58M, ≈ $63 after B1** (D-64): B1 as run 12.7M, B2 ≥ 14M, B3 ≈ 31M with its own seeding (below). B1 costs ≈ $11 and is authorized (D-48): it is the only run that can choose Q2's option (ii), and c1 waits for it to confirm (i) (D-46). B2 and B3 follow their slices. Revision 6 also proposed B4, a rebalance of 100k users (≈ 8M rows, ≈ $9), and listed a 10M-user rebalance as not proposed; both moved with the rebalance to [`auth-rebalance.md`](auth-rebalance.md) (D-49).

**Not proposed now:**
- **10M users at N = 1** (≈ 120M rows at 12 rows per user, ≈ $130; revision 6 said ≈ 90M, ≈ $100): only if B1's t_gs or t_se rise over 20 % against the 50k figure, to measure the operations and shard 0's window at the #217 target itself. **Not triggered** (D-64): t_gs rose 10 % and t_se 11 %.
- **N = 64 at its ceiling**: isolate memory with every window full is measured locally on Miniflare (c4, §7.2), which writes no remote rows.

### B1 as run (2026-12-08, D-64)

B1 ran on an `ember-bench-*` deployment at N = 1, with (b) and the limiter on, at 10k, 50k and 1M users ([`docs/spikes/remote/auth-b1.md`](../spikes/remote/auth-b1.md), PR #352). Auth DO CPU per operation at 1M users, with 50k's in parentheses: t_gs 3.14 ms (2.86), t_r 3.18 (3.04), t_si 3.67 (3.10), t_su 5.18 (4.16), t_se 0.321 (0.289), the limiter's `consume` 0.353 (0.418); C = 0.614 CPU-s/s (0.694). Q2's rule at f = 4 with Q12 gives B = 1.06 against C / 2 = 0.31, 3.5× over the budget, and every variant measured (f = 2, no Q12, the bare t_si and t_su, 10k and 50k) gives (i). **Verdict (i), accepted as D-64.** The measured costs are 1.4–2.0× §1's estimates at 1M users. Cost: 12,718,841 rows written, ≈ $13.34, under the hard stop of 13M rows or $15; teardown verified.

The points Appendix B and Q2 left open, as the manager decided them (D-64):
1. **The 10M-user run is not triggered.** Its trigger is t_gs or t_se rising over 20 % against 50k: t_gs rose 10 %, and t_se 11 % on the real `sensitive` path, which is the measure that counts. The isolated `lookupSession` call (+27 %) is a component microbenchmark, reported for information only.
2. **t_su rose 25 %**, over B1's expected "within 20 %", with no consequence under the rule: Q2's switch rule uses B1's numbers whatever they are, and under (i) sign-ups divide across auth shards. It is recorded as a measured fact in `docs/PERFORMANCE.md`.
3. **"DO time" is measured as CPU-s/s**: the Auth DO's billed CPU, since the platform counts no busy time (`activeTime` reads ≈ 1 s/s whenever a request is in flight). C is the saturation point in that unit, 0.61–0.71 CPU-s/s, where the DO stopped serving 95 % of the offered mix, and B is in the same unit, so the rule does not depend on how CPU maps to wall time. B1's "until DO time passes 0.9 DO-s/s" is not reachable as CPU.
4. **t_si and t_su include the session's first grant** (one t_r each), as §1's 7.9 ms does: B = 1.06. Without it, B = 0.90. Both give (i).
5. **Rows per seeded user are 12, or 15 with profile sync**, not ≈ 9: §18's arithmetic, B2's seeding and the totals above are corrected. The limiter's rows per operation: a sign-in writes 9 and a sign-up 22, each plus ≈ 3 for its bucket, deleted later; a `consume` writes ≈ 5. B1's environment was torn down after the run, so B3 seeds its own 1M users (≈ 12M rows, ≈ $13) before its ≈ 19M.
6. **`/get-session` has no `consume` on `main`** (#287 exempts it from the limiter). B counts one anyway, as §1 and Q12 do (t_gs = 0.353 ms with Q12); with t_gs = 0, B would be 0.90, still (i).

## Appendix C. As built

### c1 as built (layout, tags and placement)

c1 ships §17's row under the internal `testShards` flag (`packages/auth/src/shards/flag.ts`: a symbol-keyed property, like (b)'s test flag, so no published option carries it; `shards` 1 installs nothing). Two changes are always on: §15 row 1 (`isSessionTokenShape` in `packages/auth/src/worker.ts` accepts 32 and 33 alphanumerics), and `apiKey` re-exported from `@freecorps/ember-auth/plugins` (D-71), which is Better Auth's plugin, byte for byte, at N = 1.

- **`routing.ts`** (no imports): `tag`, `bucketOfTag`, `shardOf`, `taggedRandom`, `randomBucketOf`, `keepHighBits`, the API-key suffix (`apiKeySuffix`, `bucketOfApiKey`), the keyed `place` over `K_place`, `requestCredential`, `routeShard`, `queryShard`, `apiShard`, the `AUTH_ROUTES` skeleton, and the `AuthMisrouted` and `AuthNotRoutable` codes.
- **Stubs:** `authStub`/`uncountedAuthStub` take `{ shard, locationHint }` (`packages/auth/src/stub.ts`). Without it the stub is today's. Every shard's RPCs are counted per operation under the one `auth` kind; the hook's `(kind, method)` contract does not change.
- **Placement** (`shards/placement.ts`): Ember's tagged generator is the adapter factory's `customIdGenerator` (`DOSqliteAdapterConfig.placement`), and each create of every adapter the factory makes runs inside a scope that holds the row's bucket. Better Auth's options therefore keep no `advanced.database.generateId`, and its paths gated on that option behave as at N = 1 (review A F2, F3). Ids Better Auth draws outside the adapter (§2.2's table) come from the context's generator, which the `ember-shards` plugin replaces with the tagged one. The session create hook sets id and token from the user id's bucket, after the app's own hook. The magic-link plugin's endpoints are rebuilt with a tagged `generateToken`; the rest of the app's plugin object is kept. Placement follows §2.3 with §4.1's placement field per model.
- **API keys** (D-71, `shards/api-key.ts`): `@freecorps/ember-auth/plugins` re-exports `apiKey` with its arguments recorded. At N > 1 the Auth DO rebuilds it with every configuration's key generator (the app's own `customKeyGenerator`, or Better Auth's default) wrapped to append the owner's suffix `-e<v>`: the body's `organizationId`, else the body's `userId`, else the session's user (§2.2). An `apiKey` imported from `@better-auth/api-key` carries no arguments and is refused at N > 1, naming the import to use.

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c1-1 | §2.2 (RA17): Ember's generator wraps the app's api-key `customKeyGenerator` and appends the `-e<v>` suffix. | **Replaced by D-71** (OQ4 answered (a)): built as the note says, through the `apiKey` re-export above. Not built: retrying a suffixed key that misses on its tag's shard on shard 0 while shard 0 holds legacy keys (§2.2), which is verification routing and goes with c4. Until then a legacy key from an app's own generator that happens to end like a suffix routes to that suffix's shard and is refused there (401), at N > 1 under the flag only. | `@better-auth/api-key` 1.7.28 keeps its configurations in a closure, and no hook sees the raw key (`createApiKey` hashes it before the create), so recorded arguments are the one way in. The first revision of c1 deferred the wrap; its consequence was not "keys verify on shard 0" but "keys of users homed on k > 0 are refused (401)": the key's row is written on the owner's home, and the unsuffixed key routed to shard 0 (review A F6). |
| c1-2 | §2.2: magic-link tokens carry the tag at the front. | Ember's tagged token replaces Better Auth's default; an app's own `magicLink({ generateToken })` is refused under the flag. Open for c4, which routes `/magic-link/verify` by the token's tag. | A tag in front of an app token of another length is not a 33-character tagged value, so `bucketOfTag` would not read it; reading a tag from any length would misroute legacy app tokens that start like one. |
| c1-3 | §2.3: a user placed by "the flow's first unique key: email, phone or wallet". | Email (`email:` + lowercased) by default; a phone sign-up's user by `phone:` + its phone number (the user row carries it; its email is a generated one); a SIWE user by its email. | SIWE's wallet comes from the signed message, not the user row. The shard is the executing shard X either way; only the high bits kept for a later rebalance differ. |
| c1-4 | §2.3: an organization at `(v_slug − v_slug mod N) + H`. | H is the executing shard. | §3.2 routes `/organization/create` by the session tag, to H. A create on another shard is c3a's remote write. |
| c1-5 | §2.2: "a create outside such a scope takes the executing shard's own bucket"; "a legacy user's new rows take a bucket of shard 0". | `jwks` and `verification` rows take v = X exactly. An id drawn outside any create scope (§2.2's table: the synthetic user of a hidden duplicate, through the context's generator) takes a random bucket of X. A legacy owner's rows take v = 0, from any executing shard. | v = X and v = 0 name their shard at every N, so a later split cannot move them. A random bucket for the synthetic user keeps it indistinguishable from a real new user, whose high bits come from the keyed `place`: v = X would have high bits 0 and reveal that the email exists. |
| c1-6 | §17: "the tagged, pinned `generateId`". | Ember's generator is the only one under the flag: an app's `advanced.database.generateId`, and the deprecated `advanced.generateId` that Better Auth's context prefers, are refused. Ember sets neither option: the adapter's `customIdGenerator` draws ids, and the `ember-shards` plugin tags the context's `generateId`. A create that carries its own id keeps it only when it is in the row's bucket (Ember's session ids), for a `verification` row (Better Auth's deterministic per-identifier id), or when it is a legacy (untagged) id on shard 0, where legacy ids route (an import of existing rows, `importAuthTables`; Gitar on #361). An invitation's id, which Better Auth draws before the create, is drawn again in the invitation's bucket. Any other own id (an app hook returning `data.id`) is refused. Pinning ids per (request, transaction, model, ordinal) is c3b's. | Setting `advanced.database.generateId` changed two Better Auth behaviors the note does not allow: the one-verification-row-per-identifier guard of email OTP and phone codes was lost, and accepting an invitation by id started to require a verified email (review A F2, F3, `db/verification.mjs`, `organization/routes/crud-invites.mjs`). An own id outside the row's bucket would route its rows to another shard (F11). `test/node/generate-id-audit.test.ts` lists every read of the id options too. |
| c1-7 | §2.1: "A shard learns its own index from its name at boot. It refuses a request routed to another index." | The index comes from `ctx.id.name` when the runtime gives it, checked against `idFromName`, else from `idFromName(instance:k).equals(ctx.id)` for k < N (`authShardIndexOf`, in `stub.ts`, so `lint:singletons` needs no entry). The Worker names the routed shard in `x-ember-auth-shard`: set on every request it routes, never kept from the client, stripped before Better Auth. A request naming another index, or any request to an object that is none of the N, answers 500 `AuthMisrouted`, logged with both indexes. A request without the header (an internal call) is served. Every RPC that names a row checks that row's tag too: `lookupSession` (its sid, token or credential), `adminSessions` and `adminRevoke` (the user id, and the session id), `api()` (`apiShard`: its credential and the owner ids its body or query names, which must agree). The Worker routes those RPCs by the same tags (§9: per-user admin actions by the user id's tag), and answers `AuthNotRoutable` for an `api()` call naming two shards (c3a's remote write). What needs every shard is refused at N > 1 with `AuthNotRoutable` until c6: the user list (§9's merge), key rotation and the JWKS union (§7.3), the status. | In the first revision these RPCs all went to shard 0, which answered them: revoking a user homed on shard 2 answered `{ revoked: 0 }` while the user stayed signed in (review A F1). A shard must refuse what is not its own, never answer for it. |
| c1-8 | §3: routing by every route key. | c1 routes by the caller's credential (the session tag, or a suffixed API key, also as a bearer) only the routes the table routes by the session, and paths it does not list. Every other listed route (keyed by an email, a username, a slug, the probe, a home hint, or shard 0) goes to shard 0 whatever credential it carries. `AUTH_ROUTES` is the skeleton c4 completes. | An unverified tag must not pick the shard of a keyed route: a crafted bearer could otherwise run a sign-up on any shard, and the same email could exist once per shard before the directory lands (review A F4). §17: the full table, redirects, cookies and the probe are c4's. |
| c1-9 | — | Under the flag at N > 1, `ember.refresh` mode `"worker"` is refused at construction. A JWT minted on shard k > 0 verifies in the Worker only once c4 adds the tagged-`kid` fetch and the JWKS union; c1's tests verify session tokens and API keys. | Per-shard keys, feeds and admission are c4's (§7). |
| c1-10 | D-c17: `ember.locationHint` (c6). | The flag carries `locationHint` until c6. | — |
| c1-11 | §2.3: rateLimit at `place("rl:" + key)` (D-c9). | `(v − v mod N) + X` with v = `place("rl:" + key)`: the high bits kept on the executing shard X, which is `place` itself once c4 routes `consume` to `place mod N`. | Until c4 a rate-limit row is written where the request runs; its tag still names the shard that holds it (Mira on #361). With c1-8, every keyed route runs on shard 0 and shares its counters; a session route runs on the session's shard, and a crafted tag reaches only a shard that answers its miss. |

**Size.** 791 non-test lines added and 39 removed in `packages/auth/src`, against §17's ≈ 990 with the API-key wrap (D-71) and review A's fixes included. `scripts/bench-hot-path.ts` imports nothing from `packages/auth`, so it was not re-run.


### c2 as built (the directory, the reservation protocol and per-pair queues)

c2 ships §17's row under the `testShards` flag. Nothing is installed at N = 1 or with the flag off: no table, trigger, alarm or RPC answer, and the adapter's writes are today's (Appendix C's tests below).

- **`shards/queues.ts`**: per-pair queues (§5.2 "Queues", D-c19). One table `_ember_auth_queue` (an `AUTOINCREMENT` sequence, the target, the message as JSON, attempts, `next_at`, `failing_since`), one receiver mark per source (`_ember_auth_queue_in`). The alarm drains every due pair at once, each on its own; a failure backs off the pair's head (1 s doubling, at most 5 minutes) and never parks; `stuckQueues` lists a head failing for 10 minutes. The receiver applies each message above its mark and moves the mark in the same transaction; a message it does not know throws, so the batch rolls back and stays at the head. The message is any `{ t, … }`: the directory sends `confirm`, `cancel` and `release`; later slices add their kinds.
- **`shards/directory.ts`**: §5.1's tables (`_ember_auth_dir`, `_ember_auth_dir_seen`, `_ember_auth_req_grants`, `_ember_auth_bindings`), the kinds of §5.1 by owner model (a key is its stored columns joined by U+001F), the commit triggers (four per key: insert and key change refuse without the binding's own grant `g` or the co-located entry, and mark the grant `u`; delete and key change clear the binding and drop the co-located entry or queue the release), and every step of D and of the home as one synchronous function: `dirReserve` (duplicate, stale, new), `dirApply` (confirm, cancel, release), `dirDue`/`dirAnswer` (step 7 at D), `answerQuery` (held, or fence and free, at the holder), `recordGrant`, `fence`, `colocate`, `bind`, `pruneDirectory`.
- **`shards/reservations.ts`**: the protocol on one shard. `inRequest` reserves the request's remote keys before Better Auth runs (three ids at most, 200 and 800 ms apart, each re-sent with its own `sentAt` until the 2 s deadline), records each grant outside any transaction, runs the request, and at its end fences every grant no commit used and queues its cancel. `prepareWrite` is the adapter's check before a write that sets a key: co-located, the entry and the binding in the write's transaction (a conflict with another home's active entry disputes it after the request); remote, the binding and the confirm under the request's own grant. D's RPCs `reserve`, `queryKey` and `deliver`, and the alarm: the queues, D's check (local or over the 2 s deadline), the daily audit of 16 active entries (`AuthDirectoryMismatch`), the retention (10 minutes), the stuck queues.
- **The Auth DO** (`worker.ts`): the directory exists on an Auth shard only; its DDL is applied at boot under `triggersCurrent`; `handle`, `api()` and `importAuthTables` run in `inRequest`; the adapter's `create` and `update` call `prepareWrite` and run its binding step atomically with the write (in Better Auth's transaction, or one of their own); `updateMany` refuses to set a key. The alarm is the directory's; the runtime's auth outbox wrap calls it after its own drain (`auth-outbox.ts`). Every directory RPC goes through `authStub`, counted per operation under `auth` (§12).

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c2-1 | §17: pre-reservation of the request's keys (§4.2) is c3b's, with the re-run. | c2 pre-reserves the keys a request names in its body for `/sign-up/email`, `/admin/create-user` and `/organization/create`, and every key of an import. A remote key written any other way (an OAuth account, a passkey, a phone number, a wallet, an SSO provider, a Stripe id, a key change) is refused with `AuthNotRoutable` at N > 1 unless its directory shard is the home; c3b reserves those flows' keys from the re-run's needs. | c1's workerd tests sign users up and import rows on shards 1–3 at N = 4; without the directory's pre-reservation they would have to be refused or weakened. |
| c2-2 | §17/§18: the model at §5.4's jobs in CI's `auth` row. | Rows `auth directory model, d1`–`d6` in the same `test_auth` matrix, run with Bun (about twice Node's speed on the checker), each held under #311's 2-minute ceiling (`job.ts` fails a row that exceeds it) with headroom: a row over ≈ 90 s on CI's runner is split (`d2` took 120.3 s there and became `d2` and `d5`; `d3` took 122.9 s on a slower runner and became `d3` and `d6`; on CI d1 69 s, d2 55 s, d3 79 s with the seeds (the job alone 86.7 s on a slower runner), d4 74 s, d5 66 s, d6 36 s), and the jobs over that ceiling in model-check.yml's weekly `auth directory model (weekly)`. | §5.4's jobs total ≈ 51 minutes on the dev laptop (the per-PR rows 4.2, the weekly row 47); one row would exceed the job's timeout, and #311's ceiling is not raised. |
| c2-3 | §5.1: `_ember_auth_bindings(kind, key, owner, bid)`. | Plus `dir`, the key's directory shard. | The trigger that releases a key on a delete must know where the release goes, inside SQL; the placement key is not available there. |
| c2-4 | §5.1: anonymous users' generated emails need no reservation. | **No exemption (D-75, review A-1).** The generated email is a key like any other: co-located when its directory shard is the home, a remote reserve otherwise; the triggers check it as any email. The anonymous plugin generates it inside `/sign-in/anonymous`, so the body names nothing to pre-reserve: `prepareWrite` reserves it on demand for that create alone (the user table, `isAnonymous` set, no previous row, and no transaction open: Better Auth's `createUser` runs outside one, so the reserve keeps D-c4). No Ember `generateRandomEmail`; D-c10's refusal of an app's own stays. | The first revision exempted the generated form (`temp-<32>@…`, `<32>@…`) when `isAnonymous` was 1. A sign-up typing that address in on another shard found no entry and committed a second row (U1); an admin could also mark any address of that form exempt. |
| c2-5 | §5.1: the reserve names the owner pinned per (request, transaction, model, ordinal). | The reserve names the owner when it is known (an import's row id) and null otherwise; the confirm and `held` name the committed row, as the note says, so an active entry's owner is always the holder's row. | Pinning ids is c3b's (c1-6). |
| c2-6 | §5.2: `stuckQueues` in `GET /api/_ember/auth/status`. | Logged by the alarm (`ember: auth stuckQueues: …`). | The status is refused at N > 1 until c6 (c1-7). |
| c2-7 | §5.1: `req BLOB`. | 32 hexadecimal characters (`TEXT`). | Queue messages are JSON; the ids appear in logs. Still 128 random bits. |
| c2-8 | — | `DirectoryHost.tx` may answer a promise. | The Node harness serializes a shard's transactions and RPCs behind one gate, as the DO's input gate does (§5.2 step 8, D-b7); the DO passes `transactionSync`. |
| c2-9 | §5.4: the unchecked bounds with partial-order reduction. | `remote 2/1/2 dup` and `remote 2/2/1 dup` are checked for safety with the checker's sleep sets (no liveness pass, no symmetry reduction, a 30M-state budget), weekly. | Sleep sets reduce transitions, not states: `2/1/2 dup` is 7,372,736 states (240 s, 4.0 GB peak), `2/2/1 dup` 24,593,050 (18.4 minutes, 8.7 GB peak), too large for a liveness pass. Liveness at these bounds stays unchecked. |
| c2-10 | §17: multi-key creates as a third scenario. | `multi-model.ts`: a create holding two keys K0 and K1 with their own directory shards, and a rival wanting one or both; U1, U2 and U4 (a row holds all its keys or none) checked, liveness to U3. One create per home at bounds 1/1/1 and 1/0/1 per row, the larger ones (a duplicated delivery, two rows of A, a rival wanting both keys) weekly. Two creates per home exceed 3M states and stay unchecked. | The two-key product grows faster than one key's: 1/1/2 is already 2.26M states. |
| c2-11 | — | The adapter's `updateMany` throws on an update that sets a directory key on Auth shards. | A unique key is one row's: a write setting it on many rows has no per-row grant, and the commit triggers would refuse it anyway. |
| c2-12 | §4.2, §5.2 step 2: the request's keys are reserved before Better Auth runs. | At most 16 reserves in flight per request (a pool over the keys); each one's 2 s deadline starts when it is sent, and a key listed twice is reserved once. | An import of thousands of rows sent every reserve at once and timed out at its directory shards (Gitar, r4852942637). |
| c2-13 | §5.2 step 3: the binding runs in the write's transaction. | For an update, the binding step reads the row again inside that transaction and refuses with `AUTH_BUSY` when a column the check used (the table's key columns) changed since the read before it; a row gone binds nothing. Since c2-4 has no exemption, the columns are the table's key columns alone. | `prepareWrite` awaits outside the transaction (Mira). The commit triggers already refused a binding of another key, so this turns a late refusal into a retryable one. |
| c2-14 | §5.2 step 7: D asks the holder of every due entry. | One alarm asks at most 8 pages of 32 due entries, oldest first; the homes in parallel (8 at once), each home's entries one at a time until one fails; a home that fails is skipped for the rest of the round, by the check and by the daily audit (review A-3). | The first revision asked the first 32 in plan order, one at a time: 32 entries of a down shard (which unauthenticated sign-ups can create as disputes) came back every round, and a reachable home's entry was never asked. Both models assume D may check any due entry at any time; their headers now say so, next to this code. |
| c2-15 | §5.2: the directory's alarm and the outbox's share the DO's alarm. | The Auth class's alarm receives the time it runs for from the outbox wrap (read before the drain), or `null` when the drain or replication set the alarm since (the wrap watches `setAlarm`). The record is the alarm's alone: set as it starts, cleared as it ends, never written by a hook (Gitar r4853775695: a hook that set no alarm would have made the running one unrecognisable and the re-arm lost). `#armAt` reads the stored alarm as stale only when it is that time; any other is kept when earlier (review A-2). Measured in workerd: `getAlarm()` answers null as a handler starts, so the record is null there and the guard matters only where `getAlarm()` names the running alarm. | Inside the handler, the first revision read any alarm at or before now as the running one and moved it to the directory's next time (up to 24 h), so an outbox with more than one batch due, or a user change during the alarm, waited that long. The wrap asks the class whether its alarm has work (`OWN_ALARM`, a registered symbol, so not an RPC method): at N = 1 it has none and the wrap reads nothing more. `emberAuthLazy`'s class (the generated Worker's) forwards both, which it did not for the alarm's arguments; the workerd test runs both classes. |
| c2-16 | — | A request that sent no reserve, disputed nothing and queued nothing ends without a transaction or an alarm read (review A-5). The check of "queued nothing" reads the queue's `AUTOINCREMENT` sequence at the start and the end. | Most requests (`/get-session`, `/token`) touch no key; a delete or a key change queues its release in a trigger, which the sequence sees. |
| c2-17 | c2-11. | `updateMany` throws `AuthNotRoutable` when it sets a directory key column to a non-null value; clearing one, or setting other columns, runs as before (review A-6). A co-located value is refused too: there is no per-row binding step, so the trigger would refuse it. | The first revision threw a plain error for any key column named. |
| c2-18 | §5.1: a key is its stored columns. | The empty string is a key, in `keyOf` and in the triggers' `keyExpr` alike; only NULL is no key (review A-8). | `keyOf` read `''` as no key while the trigger reserved it. |
| c2-19 | §5.2 "Queues". | A message whose kind the receiver does not know blocks its pair (and only it) until the receiver learns it; the pair is reported as stuck (review A-7). c3 note: a slice that adds a kind checks that every receiver knows it before sending it. | Skipping it would lose a message; parking it would break the pair's order. |

**Tests.**
- Node (`test/node/directory-protocol.test.ts` over `directory-harness.ts`: N real Better Auth shards on `node:sqlite`, a transport that loses, duplicates, delays and loses answers, crashes that keep SQLite and drop memory; U1 and U2 asserted after every delivered RPC, every request and every alarm round): two racers per key for every kind of §5.1 (sign-up for email and username, the admin's create-user, organization create for the slug; the adapter's create or update in a reservation scope for phone, account, passkey, wallet, SSO provider and domain, Stripe customer and subscription), each as co-located against remote, remote against remote, and two requests on one home; the trigger's refusals; a profile update, a key change and a delete; the confirm's owner; a re-send's `sentAt`; `AUTH_BUSY`; random faults; an abort; a crash between grant and commit; a slow commit fenced by D's check; a dispute; the queues (a stuck target, 30 failures without parking, a lost acknowledgement, an unknown message); the daily audit.
- Seeded in the code: the trigger without its grant check (caught by the refusal test), and the holder's free answer without the fence (caught by U2 after a slow commit); review A's: the confirm, the cancel and the release each without its request id (caught by "stale messages at D": the pair's queue is down while D's check clears the old request's entry and the home reserves again, so the old message's first delivery meets `(home, r2)` pending).
- Review A's other tests: an anonymous user's email reserved, co-located or remote, and refused by the trigger unbound; a typed-in sign-up cannot take it on another shard (the review's probe, which failed on the exemption); D's check of a reachable home is not starved by 80 due entries of a down shard, which is asked once per round (the probe; it fails on the first revision); `updateMany` may clear a key, not set one. workerd (`test/plugins/directory-outbox.test.ts`, an Auth shard wrapped by `authOutbox`, from `emberAuth` and from `emberAuthLazy`): with three outbox rows and a batch of two, the alarm the drain asks for survives the directory's alarm after it (before the fix it was moved to the next audit, 24 h later).
- workerd (`test/directory.test.ts`, N = 4 real Auth DOs): concurrent sign-ups for one email on every shard (one winner); an abort releases at once; `ctx.abort()` between grant and commit, cleared by D's check; the queue re-sends a confirm D refused once; the directory's RPCs counted per operation; N = 1 refuses the RPCs, arms no alarm and creates no table. `test/shards.test.ts`'s DDL test now checks that N > 1 adds exactly the directory's tables and triggers to today's DDL.
- Model (`test/directory-model/`, run by `job.ts <row>`; states as measured on the dev laptop with Bun):
  - `d1` (60 s): `colo 2/1/2` 52,242; `colo 2/2/1` 421,929; `remote 2/0/2 dup` 39,266; `remote 2/0/2 all` 215,677; R3 `colo` 31,736; R3 `remote 2/0/2 rerun1` 107,912; `must-commit` 420; the three clock jobs 28,063, 21,191 and 24,101.
  - `d2` (31 s; 55 s on CI): `colo 2/2/2 loss+crash` 507,614.
  - `d5` (34 s; 66 s on CI): `remote 1/1/2 all` 380,999.
  - `d3` (63 s with the seeds; the job alone 86.7 s on CI): R3 `remote 1/1/1 rerun2 all` 448,876.
  - `d6` (36 s on CI): the 18 seeded bugs: 17 caught (U1, U2 or liveness, in 5–18 steps), `abort-without-cancel` passing as the note expects. Split from `d3` after that row took 122.9 s on CI run 48281185680 (79 s on run 48256482795): runner speed varies by about half, so a row is split rather than its ceiling raised.
  - `d4` (63 s): multi-key `1/1/1 K1 loss` 292,478, `1/1/1 K1 crash` 144,425, `1/0/1 all` 69,205; seeds `commit-checks-first-grant` (U2, 10 steps) and `release-first-key-only` (liveness, 14 steps) caught, `confirm-first-key-only` passing as expected (the confirm only sets the owner).
  - `weekly` (47 minutes): `colo 1/2/2 all` 2,221,139; `remote 2/1/1 all` 4,935,612; R3 `remote 1/1/1 clock dup` 1,644,502; R3 `remote 2/0/1 clock all` 2,684,705; with partial-order reduction, safety only, `remote 2/1/2 dup` 7,372,736 and `remote 2/2/1 dup` 24,593,050; multi-key `1/1/1 K1 dup` 1,682,158, `1/1/2 K1` 2,262,331, `1/1/1 K0K1` 1,397,323.

**Size.** 1,018 non-test lines added and 16 removed after review A (`shards/reservations.ts` 357, `shards/directory.ts` 296, `worker.ts` 144, `shards/queues.ts` 130, `adapter.ts` 42, the runtime's `auth-outbox.ts` 26, `lazy.ts` 17, `own-alarm.ts` 6), against §17's ≈ 1,470. `scripts/bench-hot-path.ts` imports nothing from `packages/auth`, so it was not re-run.

**Found while testing in workerd** (fixed in c2, no protocol change):
- D armed its check only on a dispute, so a home that crashed between grant and commit left a pending entry until the next alarm. D now arms after every reserve it grants; the Node crash test asserts the alarm at `at + 30 s`.
- The alarm handler's running alarm, and what is not known about it. While debugging the workerd test "the queue re-sends a confirm D refused once", one read just after an automatic alarm run found `getAlarm()` null, with the queue's head row failed and due in about 1 s. `#armAt` then gained a branch that re-set an alarm at or before now while the handler ran, on the hypothesis that `getAlarm()` still names the running alarm inside the handler and that alarm is cleared when the handler returns. That hypothesis was not measured. Measured since (review A, Gitar r4853775695): workerd answers `getAlarm()` with null as an alarm handler starts, both when workerd fires the alarm and under `runDurableObjectAlarm`. Under that answer the original `#armAt` (`cur === null || cur > at`) would have re-armed, so the hypothesis does not explain the null read, and nothing recorded does: the lost re-arm that prompted the branch is unexplained. (The same test failed later on a leftover confirm from an earlier test refused by its delivery hook, since fixed by matching only its own key; whether that caused the null read is not known.) The branch was also wrong: it moved an earlier alarm the outbox had just set (review A-2). c2-15 replaces it with the running alarm's own time, read as the handler starts, which is null in workerd, so the stale case never arises there. It stays as a defence for a runtime whose `getAlarm()` keeps naming the running alarm until the handler returns: then only that exact time is read as stale, and any other alarm is kept when earlier, whichever answer the runtime gives.

### c3a as built (the adapter router)

c3a ships §17's row under the internal `testShards` flag, with no always-on change. At N = 1, or with the flag off, the Auth DO builds no router: `doSqliteAdapter` gets no `router` and returns its methods as before, `#routed` calls through, and `onUserChange` is the hook as given.

- **`shards/router.ts`** (new):
  - `classify`, the owner rule and the clause classifier of §4.1, pure. A create goes to the shard of the first owner field in its data (`ROUTE_FIELDS`: the placement field, then the row's id, then other tagged ids such as `invitation.teamId` or the session token), and stays local without one. A read or write goes, in order:
    1. by an `eq` on an owner field;
    2. by an `IN` on one, split per shard;
    3. by every column of a directory key (§5.1);
    4. locally for `teamMember.membershipKey` (a hash names no shard: on X ≠ O it misses, and every caller, `findTeamMemberByKeyOrPair`, then looks the pair up, which routes to O; pinned by an X ≠ O test, review A-6);
    5. to the user's home for `member` and `teamMember where userId` (the mirror's interim, c3a-6).
    
    Otherwise it is refused, with one of five kinds: `scan`, `or`, `insensitive`, `model` or `invitation-email`. `verification`, `rateLimit` and `jwks` are partitioned and local, and so are the api-key plugin's expired-key sweep (a `deleteMany apikey` whose every clause is on `expiresAt`, §4.1's table) and a key's lookup by its hash (§8), answered only when the request's API keys name this shard (`RouterOutcome.apiKeyShard`, from `apiKeyShardOf`: the key header, an untagged bearer, an `api()` body's `key`) and refused otherwise, since a hash names no shard (review A-1).
  - `createRouter`, which wraps the inner adapter of every factory build, so Better Auth's fallback joins pass through it too (B2), as does Ember's own join path (`routedJoins` in `adapter.ts`: one-to-one as `IN` chunks, one-to-many per row).
  - `Auth.remote` (`serve`): any adapter operation runs on its owner's shard. Errors come back as data on every path; one the target cannot serve at all (Better Auth's context failing to resolve) is `AuthRemoteUnavailable`. The target classifies it again and refuses an operation that does not route to it, so a confused caller is refused. A directory lookup answers the key's home when the target is D.
  - Deferred writes: a create, update or delete on another shard inside a transaction is queued and sent after the local commit, before the answer. An update is deferred only when listed (`DEFERRED_UPDATES`: `session` setting `activeOrganizationId`, c3a-4), and a create or update that sets a directory key is refused (c3a-2); both name c3b. After `AuthPartialCommit` the request's writes are refused (§4.2).
  - The errors `AuthNotRoutable`, `AuthPartialCommit` and `AuthRemoteUnavailable` (a 2 s deadline per call). A router failure is recorded in the request's scope and in the transaction's, so a Better Auth `catch` that swallows it neither commits the transaction nor answers 2xx: the request answers 500 `{ code, message }`, or `api()` answers `{ ok: false, error: { status: 500, code } }`.
  - `homeUsersOnly`: hook locality.
- **`adapter.ts`:** the `router` option. Each transaction runs inside `router.transaction`, which checks for a recorded failure before the commit and sends the deferred writes after it.
- **`worker.ts`:** the router on an Auth shard; `AuthRpc.remote`; `#routed` around `handle`, `api()` and `lookupSession` (a router failure there throws, never a silent `null`), each with the shard its API keys name; profile sync through `homeUsersOnly`, which skips a `null` user (review A-5). **`lazy.ts`** forwards `remote`.
- **`shards/reservations.ts`:** `withKeys(wanted, fn)` reserves the given keys in the current scope, or in a scope of its own outside a request (`Auth.remote`). `reserved(kind, key)` tells whether the request holds a key.
- **`routing.ts`:** `apiShard` always answers one shard (c3a-1), and routes a suffixed API key in the body (`verifyApiKey`) to its suffix's shard; `apiKeyShardOf` (review A-1).

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c3a-1 | c1-7: `api()` with owner fields of two shards is refused, since nothing could serve the other shard's rows. | `apiShard` answers the credential's shard, else the first owner field (the body before the query), else 0 (a `number`; the `null` refusal is gone from `worker.ts` and `lazy.ts`). The router reaches the other rows: each adapter operation goes to its owner's shard whatever shard serves the call, so no row is answered from the serving shard's own rows (gotcha 23). A test revokes another shard's session through `api()`: Better Auth's owner check reads it on its shard and leaves it, and the caller's own session on the serving shard is deleted. | The router is what c1-7 waited for. |
| c3a-2 | §4.2, RB3-3: a remote write that sets a directory key reserves on the committing shard; c2-1: other key writes are refused unless their directory shard is the home. | **Lifted:** every key written outside a Better Auth transaction is reserved by the shard that commits it, whether the write arrives through `Auth.remote` (the owner's home) or is local. Examples: an OAuth account linked to an existing user, a key change, a passkey, a wallet or an SSO provider written by a plain adapter call. **Still refused until c3b:** a key written inside a transaction that the request did not pre-reserve, when its directory shard is not the home, and a key set by a write deferred to another shard (it would be reserved by the target after this shard committed, review A-7). The case that matters is a new OAuth or SSO user whose email or account key has D ≠ the executing shard, since `createUser` and `createAccount` share one transaction. | A reserve is an RPC, and D-c4 forbids RPCs inside a transaction; c3b's re-run reserves from the recorded need. Outside a transaction the reserve is c2's remote reserve with the committing shard as its home, so no new protocol is involved. |
| c3a-3 | D-76: no read cache inside a transaction, unless needed and under strict conditions. | A directory lookup of a key the request pre-reserved (sign-up's email, an organization's slug) is answered from this shard's rows, inside a transaction too. Any other directory lookup inside a transaction on a key held elsewhere is refused, naming c3b. | Better Auth's sign-up reads the email inside its transaction (`sign-up.mjs:192`). The request's grant means no other home holds the key, and a refused reserve is enforced by the binding step (c2's duplicate answer). Nothing is cached: the rows read are this shard's own. Only a finished reserve counts (any outcome: the binding step decides the write from it). A reserve still in flight does not count, and one that throws records `unavailable`, so the write is refused `AUTH_BUSY` and never bound (Mira on #374). |
| c3a-4 | §4.2 "Deferred writes". | A deferred create answers its data; a deferred delete answers as if no row matched. A deferred update answers `null`, so only a listed one is deferred (`DEFERRED_UPDATES`): a `session` update setting `activeOrganizationId` (and `updatedAt`), accept-invitation's `setActiveOrganization`, whose answer it drops. Any other update on another shard inside a transaction is refused, naming c3b, among them accept-invitation's `setActiveTeam` (an invitation to one team), whose answer `setSessionCookie` reads. | The answer comes before the target has run. The first version deferred every update on the claim that the audited callers do not read it; that was false for `setActiveTeam`, where Better Auth then read `null` and threw a `TypeError` (review A-3). c3b reads the row outside the transaction and re-runs. |
| c3a-5 | §18: "SSO deferral with an injected failure"; D-76: the provisioning write fails after the commit. | The test uses IdP-initiated SAML (`allowIdpInitiated`) at the ACS on H, with the organization on O. `assignOrganization` runs after the user's transaction and writes on O through `Auth.remote`; with that call lost, the answer is 500 `AuthRemoteUnavailable`, the user and account stay committed on H, and a retried sign-in provisions the member. | `@better-auth/sso` 1.7.28's `defaultSSO` OIDC provider with an `organizationId` fails its own callback (`sso_provider_changed_during_authentication`): the sign-in start leaves `organizationId` out of the provider's fingerprint. SAML computes the reference at the ACS. |
| c3a-6 | §6.4: `member` and `teamMember where userId` read the membership mirror. | Until c5b these clauses go to the user's home, which answers from its own rows; on another shard they are refused, naming c5b. Membership written on an org shard other than the home is therefore missing from the home's `/organization/list` and `list-user-teams`. A test shows the gap (D-76). | The mirror is c5b's. The gap exists only under the internal flag, and §17 requires c5b before c6. |
| c3a-7 | §4.4: `invitation where email` is a listed scatter. | Refused (`invitation-email`) until c5b (D-76). | The scatter is c5b's. |
| c3a-8 | §18: Better Auth's adapter suite at N = 2 "for the routable tests". | At N = 2, with the full directory and the router on each node, 155 of the 460 tests run, and 305 are disabled by exact name, each with a kind: `scan` 148, `serial-id` 101, `or` 21, `model` 18, `insensitive` 11, `transaction-read` 6. A test pins the list (a sha256 of its sorted lines) and asserts `AuthNotRoutable` for each kind (`serial-id`: D-c10's refusal). The suite builds each email from an id it draws (`user-<id>@email.com`); the harness's `customIdGenerator` keeps only ids whose email's directory shard is not the executing shard, so every `transaction-read` test fails on the same c3b refusal every run, and an unfiltered run fails exactly the 305 listed tests (checked over three runs). The suite's cleanup (`deleteMany` with an empty `where`, a scan) is the harness's: it wipes both nodes and their directory tables. | The suite's number-id variant needs serial ids, which Auth shards refuse (D-c10). Sign-up reads the email inside its transaction, which is c3b's when D(email) is not the home (c3a-3). With the suite's own random emails the outcome depended on the draw (2 of the 6 passed in one run); the seeded draw fixes it. |
| c3a-9 | §4.2 "Hook locality". | `onUserChange` runs on the user's home only (`homeUsersOnly`). A home serving a user write through `Auth.remote` runs it itself: it reads the user after the write (before it, for a delete) and hands it to the hook. The executing shard's Better Auth after-hook skips a user homed elsewhere. | The profile-sync journal row is written by the home's trigger, so the home's outbox row has to come from the home. |
| c3a-10 | §4.1: an `IN` split, merged in input order. | `findMany` asks each part for `limit + offset` rows, merges them in the `IN`'s order (or `sortBy`'s, as a stable sort, NULLs first ascending as SQLite has them) and slices; a field the merge orders by that `select` leaves out is read from every part and dropped from the answer (review A-8). `count`, `updateMany` and `deleteMany` add up the parts. Any other operation with an `IN` that spans shards is refused. | A one-row operation names one row. |

**Tests.**
- Node (`test/node/shard-router.test.ts`, `shard-router-sso.test.ts`, over `directory-harness.ts` with a router per node and a `remote` transport that can lose calls):
  - the owner rule for every clause the organization plugin issues (§6.9), each asserted to its shard at N = 4, plus the rest of the rule;
  - `AuthNotRoutable` for each refusal kind, through the classifier and through the routed adapter;
  - the pinned disabled list;
  - an `IN` split merged in input order;
  - accept-invitation from O deferring the session write to H, and its failure: `AuthPartialCommit`, the member and the `accepted` invitation committed on O (Better Auth's revert to pending refused, review A-2), a retry that adds no second member, and `set-active` on H fixing the session;
  - the until-c5b gap;
  - hook locality: the journal row lands in the home's outbox exactly once, and nothing in the executing shard's;
  - RB3-3 on the adapter;
  - the SSO deferral, and the IdP-initiated SAML refusal naming c3b with nothing committed;
  - review A on #374 (`shard-router-review-a.test.ts`, each failing before its fix): `verifyApiKey` routed by its body's key and refused on another shard, through `api()` and the handler (A-1); accept-invitation to a team refused cleanly, naming c3b (A-3); a router failure swallowed inside a transaction stops its commit (A-4); `homeUsersOnly` with `null` (A-5); add-team-member on X ≠ O (A-6); a deferred key write and an unlisted deferred update refused (A-7); an `IN` merge with `select` (A-8); a directory redirect to this shard answered here (A-9).
- Node, Better Auth's adapter suite: unchanged at N = 1 (`adapter.test.ts` in workerd, all 460 tests), and at N = 2 through the router (`test/node/adapter-suite-shards.test.ts`, c3a-8).
- workerd (`test/router.test.ts`, N = 4 real Auth DOs with Google's token endpoint faked):
  - an OAuth callback on X for a user on H writes on H only, and the session cookie X hands out is honored through the Worker;
  - RB3-3: an email-and-password user on H signs in with Google, callback on X. The account is created on H, the binding is on H, and D's entry names H and the account's row. A second sign-in with its callback on shard 0 finds it.
- workerd (`test/shards.test.ts`): a key on shard 2 verifies through `api("verifyApiKey")` (both `emberAuth` and `emberAuthLazy`), and is refused on shard 0 (`AuthMisrouted` from `api()`, `AuthNotRoutable` from the handler), never answered "not found" (A-1).
- **Seeded bugs**, each caught:
  - a classifier that sends a whole `IN` to its first value's shard (the split test);
  - a committing shard that writes without reserving (RB3-3: no directory entry);
  - the profile-sync hook on every shard (hook locality: an executing-shard outbox row);
  - review A's: the transaction's `check()` removed, so a swallowed router failure commits (A-4's test: the row is there).
- **Models:** none added. The committing shard's reservation is the reservation model's `remote` scenario, with the committing shard as the home; c3a adds no message or state to the protocol. The seeded reserve that skips is the code-level counterpart of the model's seeds.

**Size.** 869 non-test lines added and 42 removed (`shards/router.ts` 612, `worker.ts` 96, `adapter.ts` 73, `shards/reservations.ts` 47, `routing.ts` 35, `lazy.ts` 6), against §17's ≈ 1,020. `scripts/bench-hot-path.ts` imports nothing from `packages/auth`, so it was not re-run.

### c3b as built (the re-run wrapper)

c3b ships §17's row under the internal `testShards` flag. At N = 1, or with the flag off, nothing changes: the Auth DO builds no router, no directory and no placement (c3a), and every c3b path hangs off one of them (`createPlacement`'s `pin`, the router's needs, the directory's `need`/`inTransaction`/`scoped`, `deferSends` only `if (router)`).

- **`shards/router.ts`:**
  - Needs, recorded in the run's ALS state before anything is thrown: `read` (a read on another shard), `lookup` (a directory lookup of a key held elsewhere), `reserve` (the directory's binding step found no grant), `refAdd` (§6.2) and `write` (D-77). The signal is an `APIError` 503 with code `AUTH_RERUN`, marked with `Symbol.for("ember.auth.rerun")`; the wrapper never depends on it arriving: `check()` rolls back any run with a recorded need, whatever the callback did with the signal.
  - `transaction()`: runs `go`, and for a run with needs rolls back, satisfies each new need outside the transaction and runs again. A run whose needs were all satisfied already, or a ninth distinct need (`MAX_NEEDS = 8`), stops with `AUTH_BUSY` (503, `Retry-After: 1`), logged with the request's flow. Each run is entered in `sendScope` (`sends.ts`), so a send callback called in it is queued in that run; after the committing run: the deferred writes, then that run's queued sends (RC17); a send that rejects there is logged (`a send callback of … failed after its transaction committed`), never thrown: the transaction committed, and Better Auth's after-commit hooks (`pendingHooks`) run only if it answers (review A1 on #376; Better Auth catches the one send a transaction reaches in 1.7.28 at N = 1 too). Before the first run, the keys whose lookups missed earlier in the request, outside any transaction, are reserved (§4.2). The whole transaction runs in the request's reservation scope (`scoped`), so grants a need reserved outlive the need up to the committing run (RB4).
  - A **read cache per transaction** (a `Span`): what a need read outside the transaction is served to its later runs only, keyed by the operation with its times folded (a `now` moves between runs), and dropped when the transaction ends; a later transaction reads afresh. The span also keeps each directory key's resolution as its first run saw it, `"none"` included, so a key the transaction's own write-first need reserved meanwhile does not send the re-run down another path (review A3 on #376). Each run keeps an **overlay** of its deferred updates by row id, applied to every later answer of the run (review A4).
  - `pin(model, v, draw)`: ids pinned per (request, transaction index, model, ordinal) (RB3-11); outside a transaction, or for a pinned id of another bucket, drawn afresh.
  - Write-first (D-77, below), `refAdd`, `needReservation`, `inTransaction` and `assertNoTx`: every remote call (`call`) asserts that no transaction of this shard is open in its context, and refuses (`AuthNotRoutable`) one that is.
  - c3a's refusals that named c3b: a read or lookup on another shard inside a transaction is a need; an unlisted update on another shard reads its row as a need and answers the row as the update leaves it (c3a-4); an update naming a key's columns is a key write only if the row read shows the key changing (Better Auth's `updateAccount` passes the row's own `providerId` and `accountId` back).
- **`shards/reservations.ts`:** inside a transaction the binding step's missing grant is the router's `reserve` need (`need`), not a refusal; `send` and `ask` refuse inside a transaction (`inTransaction`); `scoped(fn)`; `withKeys` accepts an owner of `null` (a pre-reservation of a missed lookup names no row yet); `bodyKeys` adds `/update-user`'s username.
- **`shards/placement.ts`:** `pin`, used by `generateId`, the session hook's id and token (`session`, `session.token`) and the invitation's redraw.
- **`shards/sends.ts`** (new): `deferSends(options)` wraps the core send callbacks of the options an Auth shard hands to `betterAuth()`, before it does (`emailVerification.sendVerificationEmail`, `emailAndPassword.sendResetPassword`, `user.changeEmail.sendChangeEmailConfirmation`, `user.deleteUser.sendDeleteAccountVerification`), in copies of their sections, and the organization plugin's `sendInvitationEmail` in place, once (`DEFERRED` marks a wrapper; the shards of an isolate share that object). A wrapper holds no router: it finds the open run's queue in the module's `sendScope` (an `AsyncLocalStorage` the router enters per run), queues the send there and answers a resolved promise, and calls the callback as is outside a run. So one wrapper serves every shard and keeps none alive (Gitar on #376).
- **`worker.ts`:** the placement's `pin` through the router; the router's `scoped` and `writeFirst` (false when the app's config has `databaseHooks.account.create.before`); the directory's `need` and `inTransaction`; `deferSends(this.options)` called synchronously before `betterAuth(this.options)`, so Better Auth's context holds the wrappers and a throw there fails the shard's construction (never a shard serving with its senders unwrapped, Mira on #376); each routed request names its flow (`POST /sign-up/email`, `api signUpEmail`) for the logs.

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c3b-1 | D-c6: writes to another shard inside a transaction are deferred until after the local commit. | **The write-first need** (D-77, §4.2): an `account` create linking a provider identity to an existing user homed elsewhere is sent to the home outside the transaction, its answer kept for the next run at the same site. Only that model and operation (`WRITE_FIRST`); not with an `account.create.before` hook, the app's or one a plugin's `init` returns (`watchAccountCreateHooks`, `shards/write-first.ts`, decided once Better Auth's context resolved: refused, as every other key-setting remote write inside a transaction; review A6 on #376); a re-run whose write there differs is refused (`the re-run wrote a different account …`), never answered with another write's answer; a transaction that fails, or commits without reaching the site again, logs `AuthWriteFirstKept` and leaves the row on its home. | Deferring it would let the home reserve the key after X committed (review A-7 on #374). The one flow that reaches it in Better Auth 1.7.28 is SSO's (`index.mjs:3001`, `3945`), whose transaction wraps `handleOAuthUserInfo`. **What can throw after the write there** (`link-account.mjs` 180-392): `account_hook_binding_conflict` (only with `resolveUser`, and only if a hook changed the row: the app's is excluded by `writeFirst: false`, and no first-party plugin of 1.7.28 registers `account.create.before`: admin, last-login-method, phone-number and username hook `user.create.before`, sso a session update, stripe `user.create.after`, oauth-provider `session.delete`); the `emailVerified` and profile updates of the user (deferred writes, after the commit: `AuthPartialCommit`, not a leftover); the session create's `session.create.before` hooks (the admin plugin's ban check, the app's) and `session_hook_user_conflict` (with `resolveUser`); `user_hook_selection_conflict` (`link-account.mjs:290-292`: OIDC `overrideUserInfo` with `resolveUser`, when an app user-update hook changed the selected user: the link is to the user the app's `resolveUser` selected); a later need that cannot be met (`AUTH_BUSY`, a lost call); a router failure. Every check on the identity (the provider's trust and verified domain, the verified local email, the account owner's lookup) runs before the write, so each of these decides the session, not the link: a link left by a failed run is one the same request was allowed to make. Every entry passes D-77's argument. |
| c3b-2 | §17/§18 c3b: feed rows from remote writes into the grant reset check, with a workerd test. | Moved to c4 (D-77), with no plumbing in c3b. | The reset check is per-shard (b) state, c4's. |
| c3b-3 | §4.2: the keys whose lookups missed earlier in the request are pre-reserved; SSO callbacks commit in 1 run. | Only misses outside a transaction are pre-reserved (D-77). SSO runs its lookups inside its transaction, so a new SSO user with both keys held elsewhere takes **5 runs** (K = 4: the email's and the account's lookups, then their reservations); one key held elsewhere, 3. A new social OAuth user commits in one run, as §18 asks (its lookups run before its transaction). | A miss read for a need inside a transaction is not a miss the request may reserve: its row may be committed by another shard meanwhile. The run count stays within K + 1 ≤ 9; the c3b questions had estimated "up to 3" for SSO, measured here as at most 5 (an existing user: 5, or 4 when its account key's directory shard is the executing shard; `shard-router-sso.test.ts` runs the four combinations). |
| c3b-4 | §4.2 pre-reservation from the body: phone verify, SIWE verify, SSO register, `/verify-email` with `updateTo`. | Only `/update-user`'s username is added to c2's sign-up, admin create-user and organization create. The others are reserved by the re-run from their needs. | A pre-reserved key's lookups are answered by this shard (c3a-3), so `/phone-number/verify` would miss a user homed elsewhere it should sign in, and a `/change-email` that only sends a link would miss the email's holder. SIWE's new wallet and SSO register are refused scans at N > 1 anyway (below). |
| c3b-5 | §4.2 (RC17): the email-OTP and phone-number senders and `sendMagicLink` are called inside transactions. | Only the core callbacks and `sendInvitationEmail` are wrapped. `send-sites.test.ts` pins every send call site of Better Auth 1.7.28 and its audited plugins (26) with whether a transaction can reach it (lexically, or through a top-level function called from one, by name); the closure-held senders never can, and the test fails if one moves inside. | In 1.7.28 they run outside any transaction. The one wrapped send a transaction reaches, `dispatchVerificationEmail` in SSO's (no `resolveUser`), is sent once (tested). |
| c3b-6 | §18 c3a's adapter suite at N = 2, and the brief's "the `transaction-read` kind passes at N = 2". | The 6 `transaction-read` entries stay disabled (the list only shrinks: unchanged, digest unchanged). Past the lifted read, the untagged suite's sign-up creates its user on shard 0, the legacy home of an untagged id, setting its email remotely inside the transaction: D-77 refuses that write (`shard-router.test.ts`). A second run of the suite's auth flow at N = 2 (`adapter-suite-rerun.test.ts`), with tagged ids from the executing shard and emails whose directory shard is the other, passes with nothing disabled, through the re-run (7 transactions, 12 re-runs). | The suite draws its own untagged ids; D-77 keeps every key-setting remote write inside a transaction refused but the account link. |
| c3b-7 | c3a's refusal of add-team-member on X ≠ O named c3b (review A-6). | The pair's lookup is served by the re-run; the team's `incrementOne` on O is then refused, as an operation whose answer is the target's is never deferred. Never a duplicate team member. | `incrementOne`'s answer is read; a deferred write answers before the target has run. A route-level fix (run on O) is c4's routing. |
| c3b-8 | — | `MAX_NEEDS = 8`; `AUTH_BUSY` logged with the flow. Pinned ids include the session's id and token and the invitation's redraw. | §4.2's bound; a session row of a re-run keeps its token. |

**Pre-existing gaps found** (c3a's refusals, not c3b's; each stays refused, listed for their slices): SIWE's new wallet (`walletAddress where address`, any chain, a scan); `/sso/register` (it counts a user's providers by `userId`, a scan); `/sso/delete-provider` (it deletes linked accounts by `providerId` inside its transaction, a scan). `shard-rerun-sites.test.ts` pins the first and the last.

**Known limit** (review A10 on #376): the read cache's key folds every `Date` and ISO time string to `<time>`, so two reads in one transaction that differ only by a time bound (`expiresAt < t1`, then `< t2`) share an entry, the second answered with the first's rows. Folding is what lets a re-run, whose `now` has moved, find its first run's read. No Better Auth 1.7.28 flow makes two such cross-shard reads inside one transaction. Telling them apart needs each run's clock reads named (fold only a value the run took from its own clock), which Better Auth does not expose; left as is until a flow needs it.

**Operator notes.**
- `AuthWriteFirstKept` (logged by the Auth shard that ran the transaction): an account link written first on the user's home stays committed while the transaction that wrote it did not commit (a ban check or an app session hook threw, a later need failed), or **may** stay committed: the write's answer was lost (a call that failed after sending; logged at once with the error, before the transaction fails). A write-first whose answer was an error committed nothing and is not logged. The link is one Better Auth's identity checks had allowed; the user signs in again, or the operator deletes the account row on the home shard if the link is unwanted.
- `AUTH_BUSY … stopped re-running`: a transaction needed more than 8 distinct remote reads, reservations or registrations, or a run recorded only needs already satisfied; nothing committed. A flow that hits it is a bug to report.
- Better Auth logs "unable to query your database" when `findAccountOwnerByKey`'s `catch` (`link-account.mjs:113-118`) meets the re-run's signal inside SSO's transaction: harmless, the run rolls back and runs again.
- With `account.encryptOAuthTokens`, an OIDC SSO sign-in linking an existing user homed elsewhere is refused at its re-run (the token ciphertext differs per run, so the write differs), and its first write is logged `AuthWriteFirstKept`. Fail-closed; comparing the decrypted tokens is a follow-up.

**Tests.**
- Node (`test/node/`, over `directory-harness.ts`, a router per node):
  - `shard-rerun-sites.test.ts`: every `runWithTransaction` site of the audited packages pinned by path and line (20); one scenario drives each re-runnable site's flow twice, as is and with every transaction re-run once (`forceRerun`: its first run records a `refAdd` need and runs whole); each ran again, nothing was sent from inside a transaction, and every after-commit hook and send callback ran as often as without the re-run. The refused sites (SIWE's new wallet, SSO's delete-provider) are pinned.
  - `shard-rerun.test.ts`: the two catch sites (sign-up's `createUser`, a need its app hook turned into a plain error, answered 422 inside the run; the delete hooks' snapshot, its swallowed need skipping the `delete.before` hook in a run that rolled back), each committing on the re-run only; a new social OAuth user in one run; K = 3 and K = 8 in K + 1 runs, a ninth need `AUTH_BUSY` with nothing committed; sign-up without pre-reservation in 3 runs; pinned ids across runs and between transactions, and through sign-up (user, account, session, token); an invitation's redrawn id equal across runs when only the first run draws another model's id before it (ordinals are per model); sends once from the committing run, none from a run rolled back for good; write-first's mismatch (in a column, in its user, in its pinned id) refused with the row kept and logged, the commit without the site logged, and a write-first call whose answer was lost logged as possibly committed, with its id; read-your-writes in a run (a read and a second update after a deferred update, equal to N = 1); the no-RPC assertion (the directory's reserve, the router's own call, the base adapter's remote read); a `refAdd` need without c5a refused; `/update-user`'s body key.
  - `send-sites.test.ts`: the send-site audit; `dispatchVerificationEmail` inside SSO's re-run transaction sent once, after the commit; Better Auth's context holds the wrapped callbacks (`DEFERRED`), and the same SSO flow without the wrap sends twice, both from inside the transaction; a send that rejects after the commit answers as at N = 1 (302, the user's `create.after` hook run, the failure logged).
  - `adapter-suite-rerun.test.ts` (c3b-6): the exact runs per transaction, by test: each of the six sign-ups in 3 runs (the email's lookup, then its reservation, then the commit) and the password reset's own transaction in 1 (7 transactions, 12 re-runs); `runMigrations` clears the directory's and queues' tables with the model tables; `shard-router.test.ts`, `shard-router-sso.test.ts` and `shard-router-review-a.test.ts`: every c3a refusal that named c3b, lifted or kept with its reason (A-3, A-4, A-6, A-7, the transaction read, IdP-initiated SAML); SAML for an existing user with each key's directory shard on X or H (5, 5, 4, 4 runs, no `AuthWriteFirstKept`); write-first off with an `account.create.before` hook from a plugin's `init` or from the app.
- workerd (`test/rerun.test.ts`, 2 real Auth DOs of `AUTH_RERUN` with organization teams and SSO): two shards reserving on each other under load, in one `Promise.all`: 12 new users through IdP-initiated SAML (6 per shard, both keys of each directory-held on the other shard, so every ACS transaction rolls back and reserves on the other shard while that shard does the same; review A2 on #376), and 24 cross-shard sign-ups with 4 emails signed up on both shards at once (their emails pre-reserved from the body, c2's path). Every SAML sign-in answers 302, its user and account once on its shard, its transaction committed after more than one run (counted by a test-only observer under the private `testShards` flag, `observeTransactions`); every sign-up answers 200, each duplicated email 200 once and 422 otherwise; never 503 and no retry (§5.2 answers a lost race with the conflict error; `AUTH_BUSY` is for a stale reserve, a deadline or a ninth need); one user per email; IdP-initiated SAML for an existing user homed on the other shard signs in, the account on the home; accept-invitation to a team on the organization's shard for a user homed on the other sets the session's active organization and team (the test rebuilds `member` and `teamMember` on O without their `user` reference first, as c5a's DDL will: the node harness's `withReferences: false`).
- N = 1 byte-identity: unchanged and passing, the N = 1 suites (`test/adapter.test.ts`'s 460 Better Auth adapter tests, `shards.test.ts`'s `AUTH_SHARDS_N1`, the rest of the `auth` and `plugins` projects); no c3b path runs without a router. One pass-through: `deferSends` wraps the organization plugin's `sendInvitationEmail` in place, and the plugin object is the app's, so an N = 1 Auth instance of the same isolate sharing it calls through the wrapper; outside a router's run (`sendScope` empty, always so at N = 1) the wrapper calls the app's callback with the same `this` and arguments and returns its result, so behaviour is identical (review A9 on #376). `Auth.api` builds its routing argument only on an Auth shard (review A8).
- **Seeded bugs** (router test seams, `RouterHost.seeded`), each caught: `unpinned` (a re-run's ids differ from its first run's), `any-write` (a re-run's different write answered from the kept one: X commits on the first write's answer), `eager-sends` (a send callback runs in every run, twice in SSO's re-run). The harness's `forceRerun` is not a bug: it is how every audited transaction is re-run once.
- **Models:** rows d1–d6 of the directory model unchanged (the re-run jobs `R3 … rerun1` and `rerun2` in d1 and d3, the seeded bugs in d6): c3b adds no message or state to the protocol; its grants kept across runs are the model's `rerun` scenario.

**Size.** 712 non-test lines added and 83 removed after the review round on #376 (`shards/router.ts` 510, `shards/sends.ts` 71, `shards/reservations.ts` 40, `shards/write-first.ts` 36, `worker.ts` 26, `shards/placement.ts` 21, `shards/flag.ts` 8), against §17's ≈ 900. `scripts/bench-hot-path.ts` imports nothing from `packages/auth`, so it was not re-run.

### c4a as built (Worker routing)

c4a ships §17's c4a row (D-80 split c4 into c4a and c4b) under the internal `testShards` flag. At N = 1, or with the flag off, nothing changes: `emberAuth` and `emberAuthLazy` build no route host (`routeHost` is null) and take today's branch, byte for byte; the verifier builds one key cache over `jwks.fetch`, as before; the Auth DO answers no redirect and builds no routed limiter (both need `layout`); `credentialHash` answers `{ home }` only on an Auth shard.

- **`routing.ts`:** the full `AUTH_ROUTES` for core and every audited plugin (§8), with `authRouteMatch` for the `:param` paths (exact paths first). A rule lists its route keys in §3.1's order (`session`, `id`, `email`, `username`, `phone`, `slug`, `sso`, `verifyEmailJwt`, `flowCookie`, `homeHint`, `stripe`, `probe`, `shard0`), and marks `redirect` (the key's directory shard checks its home), `flow` (the answer sets `auth_route`), `probe` (the link kind) and `pending` (a route that needs every shard, refused by the Worker until its slice). `ROUTE_REDIRECT_HEADER`, `ROUTE_KEY_HEADER`, `AUTH_ROUTE_LOOP`.
- **`shards/route.ts`** (new, light: `routing.ts` and WebCrypto): `routeRequest` (the keys in the rule's order; the body buffered, JSON or form, ≤ 1 MiB, only when a key needs it; ids by tag, legacy ids to shard 0; directory keys to `D(key)`; the `/verify-email` JWT's `userId` tag, else its email; the route cookies; a random shard for a start without a hint; the probe), `sendRouted` (one redirect, a second or one to itself or out of range is `AuthRouteLoop`; the route cookies on the answer), `routedFetch` (both, with the password plan made against the shard reached: a lookup answered `{ home }` is the redirect, so a sign-in for a user homed away from its email's shard costs `credentialHash` on D, `credentialHash` on H, `handle` on H). Both Worker entry points call `routedFetch` (review A-1 on #374), the lazy one without loading Better Auth.
- **`shards/probe.ts`** (new): the verification identifier of each link kind as Better Auth 1.7.28 writes it (the plugins' `storeToken`, then `findVerificationValue`, which applies `verification.storeIdentifier`), live rows only, never consumed.
- **`shards/rate-limit.ts`** (new): Better Auth's database limiter storage (`createDatabaseStorageWrapper`, not exported) ported over the shard's own `rateLimit` table, and `routedRateLimit`, installed as `rateLimit.customStorage` on an Auth shard when the app uses the database storage and no `customStorage` of its own. This finishes c1-11: a key is counted on `place("rl:" + key) mod N` whichever shard the request reached (the placement's `keyed` is then `place` itself).
- **`worker.ts`:** the `AuthRpc` methods `ownsVerification` and `consume` (each checked against the shard it must reach, `AuthMisrouted` otherwise); `credentialHash`'s `{ home }` (on D, an active entry naming another home); `handle`'s redirect check by the routed key (`x-ember-auth-route-key`, set or removed by the Worker); the route host; the verifier's shards. `lazy.ts`: the same route host and the forwarded RPCs.
- **`verify-core.ts`:** the key cache is a `keyCache` per issuer; on Auth shards one per shard (`jwks.shards`), a token's cache chosen by its `kid`'s tag (untagged: shard 0), each fetched from its own shard. `publicJwks()` at N > 1 is the union of every shard's set, each from its cache under the same 60 s rule as at N = 1 (a shard with no key yet is fetched again on the next request), and throws `JwksUnavailable` when a shard's set cannot be fetched; `jwksFromVerifier` answers that 503 `AuthRemoteUnavailable` (`Retry-After: 1`, `no-store`).
- **`shards/flag.ts`, `stub.ts`:** the flag's test observer `observeRpc(shard, method)`, called with the runtime's count from every stub the package makes (the hook's `(kind, method)` contract is unchanged; the tests assert per shard).

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c4a-1 | §15 row 10: `/api/auth/jwks` is the union of every shard's keys in c4; §17 put "the JWKS union" in c6. | The Worker's `/jwks` union is c4a's (D-80): every shard's set fetched in parallel over the per-shard caches, or 503 `AuthRemoteUnavailable` when one cannot be fetched, never a partial set. c6 keeps `EMBER_AUTH_JWKS`'s merge under #303's budget, the `jwks()` hook (refused at N > 1 until then) and the rotation fan-out. | Answering from shard 0 alone is gotcha 23, and refusing `/jwks` would break every token verifier. |
| c4a-2 | §18 c4: every endpoint of §3.2 end to end at N = 4 in `examples/files-auth-jobs`. | The walk (D-80) runs in `packages/auth`'s workerd suite (`test/shards-walk.test.ts`) over `AUTH_SHARDS` (core, organization with teams, two-factor, magic link, email OTP, API keys, Expo), every row through the Worker and asserted by counter; the other plugins' rows, and every row by each of its keys alone, in `test/node/shard-route-walk.test.ts`. Rows a later slice completes are in one table, `LATER`, with their slice: the shard reached, the clean refusal naming it, nothing committed (every table's count on every shard unchanged). | The same config as every c1–c3b workerd test, with its per-shard observer; a slice that completes a row removes it from `LATER`. |
| c4a-3 | §3.1: SIWE routes by the wallet key, with a redirect. | `/siwe/nonce` and `/siwe/get-nonce` route by the session, else the home hint, and set the flow cookie; `/siwe/verify` by the flow cookie, else the probe of the message's nonce (`siwe:<nonce>`). | In Better Auth 1.7.28 the nonce endpoints take no wallet (their body is empty), and verify reads the nonce from the signed message: the nonce's row, written where the nonce was issued, is what verify needs. |
| c4a-4 | §3.1: a username's directory shard. | The Worker lowercases the username (the plugin's default normalizer). A custom `usernameNormalization` may send a request to another shard than the key's D; that shard serves it, the router reaching the user's rows through the directory (c3a), with no redirect. | The Worker does not load the config's plugins; correctness holds, a custom normalizer only costs the router's lookups. |
| c4a-5 | §12/D-c14: `consume` on an unreachable shard. | Fail closed: `AUTH_BUSY` (503, `Retry-After: 1`), as D-c14 says for a remote call that cannot finish; never a request let through uncounted. | The limiter guards sign-in and sign-up: failing open would remove it whenever a shard is slow. |
| c4a-6 | §12: Auth RPCs counted per operation and per shard. | The runtime's hook keeps `(kind, method)` (counted per operation); per shard, the flag's test observer (`observeRpc`), asserted by the tests. | Changing the hook's contract is the runtime's (c6 exposes `ember.shards`). |
| c4a-7 | §3.1 step 5: none or two owners go to shard 0. | Also: none found while a shard did not answer is 503 `AuthRemoteUnavailable`, nothing sent (that shard's row may be the one); an owner found elsewhere is served. | Shard 0 would answer `INVALID_TOKEN` for a live link. |
| c4a-8 | — | Better Auth 1.7.28 has no generic-OAuth endpoints (`/sign-in/oauth2`, `/oauth2/link`, `/oauth2/callback/:providerId`): the plugin uses the core social routes, so the table has no rows for them. The organization plugin's dynamic access control routes (`create-role` … `list-roles`) are org routes. | The audit test (`shard-route-audit.test.ts`) fails on a stale row and on an unrouted endpoint. |
| c4a-9 (confirmed, D-82; reworked after review A on #381) | §6.2: the route pre-registers the user's `refAdd` before accept-invitation and add-team-member run; c5a omits the user foreign key at N > 1. | Until c5a, a member or team member row for a user homed on another shard than the organization is refused: `AuthNotRoutable` naming #217 c5a, nothing committed on any shard (D-80). The check is Better Auth's own organization hooks (`beforeAcceptInvitation`, `beforeAddMember`, `beforeAddTeamMember`, wrapped around the app's, which run after them; `options.ts` `withRefCheck`), on the shard serving the request: the user's home is the bucket of the user id's tag, the organization's the bucket of its id's tag (an untagged id: shard 0, §2.2), both from ids Better Auth itself read and verified, never from a request parameter; they differ, and a row the hook guards (`member`, `teamMember`) references the user table in the shard's own schema, so the request is refused. The user table's name is Better Auth's (`tables.user.modelName`, a renamed model included); the foreign key is read from `sqlite_master` once per DO instance (the schema changes only at boot) and only with the layout (N > 1); a read that fails or a table that is missing refuses (fail closed). accept-invitation, reject-invitation and cancel-invitation route by `invitationId`'s tag (O). Also (review B on #381): `beforeCreateOrganization` refuses a creator homed elsewhere before the organization row (B-4; in 1.7.28 the endpoint's first read, `listOrganizations`, is refused by the router first until c5b's mirror), and a backstop in the placement's `aroundCreate` refuses every other `member` or `teamMember` create the same way, before its insert, whatever path writes it (SSO's provisioning, a plugin's `adapter.create`, an app hook that rewrote the row after the check; B-2, B-8), recorded through the router's `fail` so the request answers the code. | The hooks run after Better Auth's own checks and before the endpoint's first write, on every organization endpoint that writes those rows: HTTP JSON (a form body is Better Auth's 415 before any of it), `auth.api.addMember` (add-member is server-only in 1.7.28) and any other `api()` call, with the user Better Auth resolved (bearer or cookie, as it reads them). Paths outside the organization plugin meet the backstop instead (c4a-12). The first build (#381's first round) compared the user's home with the serving shard in a pre-check before the endpoint: a request steered off O by `?organizationId` let the accept commit its `accepted` invitation and fail its member insert (review A-2), and `api()` never passed through it (A-3). |
| c4a-10 | §12/D-c14: `AUTH_BUSY` is Better Auth's `APIError`. | The limiter runs in Better Auth's router `onRequest`, outside better-call's catch, so its `AUTH_BUSY` escaped `auth.handler`. The Auth DO answers that one `APIError` as better-call would (`busyAnswer`), rethrowing anything else; at N = 1 nothing throws it. | Found by the workerd test of an unreachable counter shard. |
| c4a-11 (review A-5 on #381) | §14 A18: c4 measures the sign-in timing of an email registered on another shard against an unknown one and, if they can be told apart, pads the unknown path. | Measured (below) and padded: a credential lookup by a directory key (email, username, phone) that its directory shard answers itself, the user homed there or unknown, is followed by one more `credentialHash` on another shard fixed per key (`place("pad:" + key)`), its answer discarded and a failure ignored, so every such sign-in makes the same three DO calls as one for a user homed elsewhere. Not on the redirect's re-send, nor for a session's lookup. The pad never changes the sign-in: a pad lookup that fails is dropped, logged and counted (`workerStats().shardPadFailures`, N > 1 only). What stays measurable on an idle local machine: the Worker's re-send of a redirect (≈ 0.03 ms) and Better Auth's own registered-against-unknown difference, which N = 1 has today (0.04 ms). Accepted as a documented residual (D-83); the remote throughput re-measure after c6 (D-74) runs the same pairs over a real network (§18's c6 row). After review B (B-1: a POST's query no longer chooses the key; B-5: the pad's key normalized, one guard with a 500 ms timeout), re-measured: the A18 pair (elsewhere against unknown) is still distinguishable on the idle local machine, 0.07 ms at z 10.3, as before the fix (0.08 ms, z 13.2); that is the residual D-83 accepts, not a pad that failed. | The extra DO call was the difference (0.10 ms against 0.03 after the pad, below); the pad costs one SQL read on another shard per such sign-in. The email-keyed routes that send a message (reset, verification, OTP, magic link) are not padded: at N = 1 Better Auth already answers a registered email with a write and a send that an unknown one skips. |
| c4a-12 (review B-2 on #381) | §6.2, D-82: a member row for a user homed on another shard is refused with nothing committed. | SSO's organization provisioning (`@better-auth/sso` 1.7.28 `assignOrganization`) writes its member row through the adapter after the SAML ACS or OIDC callback has signed the user in. For a user homed off the provider's organization's shard, the placement's backstop refuses that row (`AuthNotRoutable` naming c5a, 500, never SQLite's foreign key error), but the sign-in's own writes (the SSO account link and the session, on the user's home) are committed. Pinned as c5a's row in `test/node/shard-router-sso.test.ts` ("LATER (#217 c5a)"). | Refusing before the session would need the user before the SAML response is validated, inside the plugin: not a bounded change. After c5a the same sign-in provisions the member (the session stands; only the membership is missing until then). |
| c4a-13 (review B-9 on #381) | — | `workerStats()` (`EmberAuth`, `EmberAuthLazy`) gains an optional `shardPadFailures`, present only at N > 1 (A18's pad failures, D-83). | A public type grows by one optional field; N = 1 answers what it answered. |

**Operator notes.**
- `AuthRouteLoop` (500, logged by the Worker with both shards): a shard answered a second redirect. The directory's entry for the key and its holder disagree; report it.
- `AuthRemoteUnavailable` (503) on `/jwks`: a shard's key set could not be fetched; verifiers retry. On a token-only link: a shard did not answer the probe and no other owns the link; the user retries.
- `AUTH_BUSY` (503) on a limited endpoint: the client's limiter shard did not answer.
- Route cookies hold a shard index and a MAC, no personal data (contracts.md "Auth shards: Worker routing"). Under `dont_remember` both are browser-session cookies (gotcha 15, review r4860517840).
- `AuthBodyTooLarge` (413): a routed request's body passed 1 MiB while the Worker read it; nothing was sent to a shard.
- `AuthRemoteUnavailable` (503) on a keyed request: its directory shard could not read the key's entry (logged on that shard); nothing was served. The client retries.
- `AUTH_MISROUTED` (500, logged) on a limited endpoint: the counter shard refused the count as not its key's, a placement disagreement between the Worker and the shard; report it (an unreachable counter shard is `AUTH_BUSY`).
- `AuthNotRoutable` (500) naming c5a on an SSO sign-in (`/sso/saml2/sp/acs/…`, `/sso/callback/…`): the provider's organization is on another shard than the user's home; the user's session is created, the membership is not (c4a-12). It goes away with c5a.
- `AuthBadRouteKey` (400) from a shard: a malformed `x-ember-auth-route-key` reached it. The Worker sets or removes that header on every request it sends, so this means something other than the Worker called the shard; report it.

**Review fixes** (#381's second round).
- **A client's route key reached a shard** (gotcha 23). `disabledPaths`' forward as is (#358; every path under an unreadable `disabledPaths`) named the shard but kept a client's `x-ember-auth-route-key`, in both entry points; a key naming another home made the shard answer 307 with that home, an oracle on whether an email has an account. One helper, `withRoutedShard` in `routing.ts`, now sets or removes both internal headers on every send; a malformed key reaching a shard is 400 `AuthBadRouteKey` before anything runs (it threw a `URIError` before).
- **The body cap was checked after an unbounded read.** The routed body is read through a running 1 MiB byte cap whatever `Content-Length` says; past it the read stops, the rest is cancelled unread, and the Worker answers 413 `AuthBodyTooLarge`. A declared length over the cap is refused before any byte is read.
- **The shard's limiter consumer** was built after an `await` between `??=`'s check and its assignment, so concurrent first calls each built one. `lazyConsume` memoizes the build's promise (single flight, dropped on failure). No other lazy field this PR adds awaits in its initializer: `placeKey` and `cookieKey` memoize promises, and `#userRefs` is filled synchronously.

**Review fixes** (review A on #381, and Mira's third round). Each blocker and major has a test that failed before its fix.
- **A-1, a client's routing headers:** both entry points strip `x-ember-auth-shard` and `x-ember-auth-route-key` from every client request first, before any branch (`withoutRoutingHeaders`); no shard's `x-ember-auth-route` or 307 reaches a client (`noRouteRedirect` on `disabledPaths`' forward: 500 `AuthRouteLoop`, logged). A malformed key on a shard is 400.
- **A-2, A-3 and A-11:** c4a-9 reworked into Better Auth's organization hooks (the row above). The first build compared the user's home with the serving shard before the endpoint: a request steered off O by a query parameter committed half an accept, and `auth.api.addMember` never passed through it.
- **Gotcha 23's other keys:** `shard-route-audit.test.ts` checks that every field a rule routes by is one its endpoint reads in 1.7.28 (its body and query schema, `ctx.body`/`ctx.query`, destructuring, path params). It moved the SSO admin routes off `organizationId`, which they do not read (`/sso/providers` by the session, the provider routes by `providerId`); get-invitation's `id` is right (its query is `{ id }`).
- **A-4, the walk:** each row's request is built from its endpoint's schema (`auth.api`'s body or query), so none is a validation 400 or 415; each row's shard and status are asserted (`STATUS`); `list-user-invitations` (c5b) is in `LATER`.
- **A-5:** c4a-11 above.
- **A-8:** the probe runs only for a token of the shape Better Auth writes (a reset token: 24 alphanumerics; another: 1–256 printable ASCII); anything else asks no shard and reaches shard 0. Probes are not counted on the routed limiter: the shape check bounds them, and a count would add a `consume` RPC to every link.
- **A-9:** a flow start that drew a random shard sets a browser-session `auth_home` naming it, so two flows started in two tabs reach the same shard; `/passkey/verify-authentication` follows the session before the flow cookie (§3.1 4.1).
- **A-10:** `/organization/set-active` routes by the session (§3.2); the org rules take `memberId` and `memberIdOrEmail` (§3.1 1a).
- **A-12, A-13:** the route cookies' MAC binds N, and is compared in constant time. **A-14:** `#authHandler` catches only with the layout. **A-15:** blank lines and the audit's file name.
- **Mira:** a legacy (untagged) session token sets no `auth_home`, never a guessed one; a directory lookup that fails in `handle` is 503 `AuthRemoteUnavailable` (it was swallowed into "serve here"); a misrouted `consume` is 500 `AUTH_MISROUTED`, logged, and only an unreachable counter shard is `AUTH_BUSY`; the shard answers the misroute as a value (`{ misrouted }`), so it crosses the RPC whatever workerd keeps of a thrown error, never matched on a message (Mira r4861249473; a workerd test sends a real one).

**Review fixes** (review B on #381, and Gitar's r4861441197). Each major has a test that failed before its fix.
- **B-1, a POST's query chose a directory key:** `routeRequest` read every key from the path, then the query, then the body, whatever the method; a client's `?email=` on `/sign-in/email` chose the shard and the redirect check while Better Auth read the body's email, so the DO calls told "registered elsewhere" from "unknown" for the query's email (5 calls against 3), bypassing A18's pad. Every key is now read where the endpoint reads it: the path, then a `GET`'s query or another method's body, never the other (`/reset-password`'s token and a `POST` to `/callback/:id` keep Better Auth's own second place). The route audit checks every routed field against its endpoint's schema at runtime (`auth.api`'s `body` or `query` by its method, every keyed plugin installed), which also caught B-3. Tests: node (each kind of directory key, a GET's query, the reset token), workerd (review B's probe: a real sign-in with `?email=` naming a user registered elsewhere or nobody, the same padded calls either way).
- **B-2, B-8 (c4a-9's paths):** a backstop in the placement's `aroundCreate` refuses a `member` or `teamMember` create for a user homed off the organization's shard, before the insert, whatever path writes it, recorded through the router's `fail` (the request answers `AuthNotRoutable` naming c5a, never SQLite's error). SSO's provisioning is c4a-12.
- **B-3:** `/admin/revoke-user-session` routes by the `sessionToken` it reads (its tag names the session's user's home), not a `userId` it never reads.
- **B-4:** `beforeCreateOrganization` refuses a creator homed elsewhere before the organization row is written (c4a-9).
- **B-5, and Gitar r4861441197:** the pad is one guard (`pad` in `shards/route.ts`): its key normalized as the directory's (an email's or username's case never moves it), its placement, its call and a 500 ms timeout (`PAD_TIMEOUT_MS`); any failure is dropped, logged (the message capped at 200 characters, B-10) and counted, never the sign-in's (a WebCrypto failure in the pad's `place` failed the sign-in before). c4a-11 states the local residual.
- **B-6:** the shards' config has teams; the walk serves the team rows (102 rows pinned). `beforeAddTeamMember` is tested directly (through the endpoint, 1.7.28 asks for a member first).
- **B-7:** no change (two header reads at N = 1). **B-9:** c4a-13.

**Sign-in timing (A18, c4a-11).** `docs/spikes/local-bench/auth-shards-timing.ts`: the bench Worker on local Miniflare (one workerd process), 40 users per registered class signed up on their email's directory shard D or on D + 1 (the Worker's `/__seed`), then 1,200 wrong-password sign-ins per class over real HTTP, one at a time, the classes interleaved in a seeded random order, each from its own address, timed by the client's wall clock; two-sided Mann-Whitney U (normal approximation, tie-corrected), distinguishable when p < 0.01. Medians in ms, differences of medians with z:

| Run | here (homed on D) | elsewhere | unknown | elsewhere − unknown | elsewhere − here | here − unknown |
|---|---|---|---|---|---|---|
| N = 4, before the pad | 34.68 | 34.78 | 34.63 | 0.14 (z 13.2) | 0.10 (z 9.6) | 0.05 (z 4.1) |
| N = 4, padded | 34.51 | 34.54 | 34.46 | 0.08 (z 13.2) | 0.03 (z 6.0) | 0.05 (z 7.4) |
| N = 4, after review B (B-1, B-5) | 34.64 | 34.67 | 34.60 | 0.07 (z 10.3) | 0.03 (z 5.3) | 0.04 (z 5.2) |
| N = 1 (registered against unknown) | 34.24 | — | 34.20 | — | — | 0.04 (z 4.6) |

A first run at 400 per class before the pad gave 0.18 ms, p = 0.017. The pad removes the extra DO call; what stays is Better Auth's registered-against-unknown difference, present at N = 1, and ≈ 0.03 ms of the Worker's redirect re-send, both on an idle loopback with no network between the Worker and its shards.

**Tests.** Node (`vitest.node.config.ts`): `shard-route-walk.test.ts` (36: every `AUTH_ROUTES` row by each of its keys alone; one redirect, `AuthRouteLoop`, the `{ home }` lookup as 3 DO calls; the probe with one, none, two owners and a shard down; the route cookies; the Worker's refusal of a whole-tier route; the c5a routes' check; the limiter's routing and its fail-closed `AUTH_BUSY`; the verifier's per-shard caches, the union, `JwksUnavailable`, the refetch of a shard with no key yet; the body's 1 MiB cap against a chunked body, a lying and a declared `Content-Length`; the limiter consumer built once under concurrent first calls, its failed build retried; review A's: ids from a POST's body, the org and passkey keys, the probe's token shape, a cookie from another N, a legacy token's missing hint, a drawn start's hint, a misrouted against an unreachable `consume`, the header helpers, A18's pad with its key's case, its placement failing and its timeout; review B's: a POST's keys from its body and a GET's from its query, never the other), `shard-route-audit.test.ts` (7: every endpoint Better Auth 1.7.28 and the audited plugins register has a row, `/expo-authorization-proxy` included; no stale row; the D-c10 plugins listed; every field a rule routes by read by its endpoint, and read where the Worker reads it, by the endpoint's runtime schema and method, a seeded misplaced key caught), `shard-ref-user.test.ts` (9: real Better Auth on two shards: A-2's steering, a form body, `api("addMember")`, a renamed user model, each refused naming c5a with nothing changed on either shard; review B's: a member and a team member row written through the adapter, an app hook rewriting the member after the check, create-organization for a creator homed elsewhere, the team member hook; a local user served), `shard-router-sso.test.ts` (c4a-12's pinned outcome: SSO's provisioning for a user homed off the organization's shard, the foreign key in place), `shard-probe.test.ts` (11: real Better Auth over the memory adapter, `storeIdentifier` plain, hashed and custom × the magic link's `storeToken` plain, hashed and custom, expired rows). Workerd (`auth-isolated`): `shards-routing.test.ts` (23 at N = 4, counted per shard: a POST's `?email=` never read (review B-1); a sign-up on D; a sign-in through `credentialHash` on D, then H, then `handle` on H; a sign-in for a user homed on D and for an unknown email through `credentialHash` on D, then on the pad's shard, then `handle` on D; the pad's shards down changing no sign-in; a real `consume` on a shard that does not own the key answered `{ misrouted }`, and `AUTH_MISROUTED` from a limiter that disagrees; a redirect followed once with its body; a conflict answered by D; the reset link's and the magic link's probe; `/verify-email` by its JWT; Expo OAuth through the authorization proxy; `/jwks`'s union and its 503; the flag at N = 1 sending no RPC and setting no cookie; the limiter's one budget and its `AUTH_BUSY`; a client's route key never reaching a shard through either entry point or `disabledPaths`' forward, on a redirect rule, or at N = 1, and a malformed one refused with 400 before anything is created; a directory lookup that fails answered 503), `shards-walk.test.ts` (§3.2's walk as a member and as an invitee homed on another shard, each request built from its endpoint's schema: 102 rows served with their pinned status and shard, the team rows included, `LATER`'s three rows refused with nothing committed). Seeded bugs, each caught: a second redirect followed (the node walk), the probe skipping the magic link's `storeToken` hashing (7 probe tests), `/expo-authorization-proxy`'s row removed (the audit). The full `test:auth` (744 after the second review round) and `test:plugins` pass.

**Benches** (`docs/PERFORMANCE.md`, "Auth shards: Worker routing"; local Miniflare, one run per configuration under the heavy lock, the limiter on). Sign-up 27 / 27 / 27 per second and sign-in 29 / 27 / 27 at N = 1 / 4 / 16, bound by the Worker's password hash; the `sensitive` check 2,872 / 2,502 / 2,520 per second. At N = 1, Q12's Worker `/get-session` and Worker `/token` refresh are unchanged against main within noise. `scripts/bench-hot-path.ts` imports only `packages/server`, which c4a does not touch: not re-run.

**Size.** `packages/auth/src` against main after review B: +1,471 / −109 (net +1,362). Accepted over the ≈ 1,300 cap (D-80) under D-83 at net +1,258 after review A; review B's fixes add ≈ 100 (the backstop, the pad's guard, the keys' place). `shards/route.ts` 462, `routing.ts` +303 / −36, `shards/rate-limit.ts` 168, `worker.ts` +167 / −28, `verify-core.ts` +93 / −25, `shards/placement.ts` +78 / −1, `options.ts` +58 / −2, `lazy.ts` +54 / −14, `shards/probe.ts` 50, the rest ≤ 15 each. Tests +2,296.

### c4b as built (per-shard refresh)

c4b ships §17's c4b row under the internal `testShards` flag, and lifts c1-9: `ember.refresh` mode `"worker"` now builds at N > 1, full and lazy. At N = 1, or with the flag off, nothing changes: the Worker builds (b)'s one `sharedRefreshPath`, as before (no compact index, no `deliver`), the feed's DDL and coverage version are (b)'s byte for byte (a test holds `feedDDL`'s output to main's digest, and every shard at N ≤ 16 and shard 0 at every N to it), and no remote write carries a token (there is no router).

- **`refresh/feed.ts`, `refresh/spill.ts`:** the window, the fold trigger's cap and the filter are parameters of a feed (`feedPagesOf(n, shard)`: 16 at N = 1 and on shard 0, P = min(16, 256 / N) on shard k > 0; `filterBytesOf(P)` = 2¹⁶·P bytes, the index masked to its low `19 + log₂ P` bits; the cap 16·P folded pages). A feed of P ≠ 16 writes the coverage version `1/p<P>` (`coverageOf`), so a change of P is a real gap (new epoch, D-b14); P = 16 writes `1`, as before.
- **`refresh/compact.ts`** (new): the compact index, the page's own wire rows sorted by their key's first 32 bits (a typed sort of `prefix · 4096 + i`), searched by bisection then compared in full (12 bytes) with the `seq` range; a newer copy of the open page sorts only its new rows and merges them (`compactRows(rows, prev)`), and sorts again whenever its rows do not extend the older copy's.
- **`refresh/worker-path.ts`:** `compact` (the index, and a filter accepted at 2²¹, 2²² or 2²³ bits and read at its own width); `shardedRefresh`, one per isolate and key (the lazy Worker and the `emberAuth` it loads share it, so `workerStats` sums every shard's path): one path per shard (`<binding>/<instance>` for shard 0, as at N = 1, `<instance>:k` for shard k: its own snapshot, pages, filter, keys, admission and colo entries, and 10,000 / N refused colo grants, an isolate's 10,000 as at N = 1), `/token` and `/get-session` served on the shard the router names, and every DO answer read by the path of the shard named by the token the DO reads (bearer, then the session cookie: its tag; a legacy token or none: shard 0), never by the routing credential, so a reset deletes that shard's colo grant even when a bad bearer routed the request elsewhere.
- **`shards/route.ts`:** `routedFetch(…, deliver)`, the send to the shard reached through its refresh path; both Worker entry points pass it when the mode is on.
- **`worker.ts`:** the remote write's reset (c4b-2), `#feedPages` at boot and in the filter build.

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c4b-1 (D-84 Q1) | §7.2: the compact index at N > 1 replaces (b)'s ≈ 375 KB per-page index; N = 1 keeps (b)'s index at ≈ 7 MB. | (b) never built that index: it keeps a page as its 14-byte wire rows and scans them (57,344 B per page, ≈ 1.97 MB at N = 1 with the filter). §7.2's N = 1 row and auth-refresh §3.3's "≈ 6 MB as an index" are corrected. The compact index is at N > 1 only; N = 1 keeps the scan, byte for byte. Measured: the scan 45–120 µs for 1–2 pages and ≈ 1 ms for 16 (≈ 1.7 ms for a whole Worker refresh whose grant is at the window's floor), the index ≈ 0.1–8 µs; same bytes. Moving N = 1 to the index is follow-up #384. | D-84: N = 1 stays byte-identical in c4b. |
| c4b-2 (D-84 Q2) | §7.2: a remote write answers the feed rows it produced; the executing shard adds them to its reset check. | The executing shard O, while it serves a request on the Worker's refresh path for a session it does not hold, adds the caller's session token as the optional `RemoteOp.reset` to each write it sends to that token's shard (its tag; legacy: shard 0), never to a read. H strips it before serving (never logged, stored or echoed), takes the safe point and the token's live session in one synchronous step, and after the write answers `reset: Kc_H(token)` when a row of that session or its user committed since (`"1"` when its grant key is unreadable); otherwise nothing, the same answer as without a token. O sets `x-ember-grant-reset` from it; the Worker reads it with the token's shard's path. | Rows hashed under H's `Kf` mean nothing to O, and O cannot compute `Kc_H(token)` (gotcha 14: the authority sends the key). An unknown or forged token, another session's write, an expired session and a read answer exactly as no token does (no oracle). |
| c4b-3 | §7.2: "the feed rows a remote write produces". | No rows cross shards: H answers the reset value itself (c4b-2). | As c4b-2. |
| c4b-4 | §18 c4b, D-47: measure isolate memory at N = 64 on local Miniflare. | Measured in plain Node 24 (V8), over the real path code and fake shards serving MACed pages byte for byte as the DO does (`bun run bench:refresh-shards`). | workerd exposes no isolate heap to a test or a bench, and filling 64 real windows takes ≈ 1.3M real feed rows; the bytes held are counted exactly in both (a Node test pins 268 pages and 32,931,840 bytes at N = 64). |
| c4b-5 | §18 c4b: the reset after D-77's accept-invitation, end to end. | accept-invitation for a member homed elsewhere is still refused by the Worker's routing table until c5a (`LATER`), so the workerd test delivers it to the organization's shard past the table, through the Worker's own per-shard paths (`/__test/shards-refresh-deliver`), as c5a will route it. | The router side is c5a's; the reset path under test is the one production takes. |
| c4b-7 (review A m2) | §7.2: the reset after a remote write is never lost. | O keeps `"1"` when a write that carried the token fails (refused, or its answer lost after H committed it: a deadline, a dropped RPC), and the final check's rerun keeps the first run's reset. **Residual:** a warm isolate (holding H's grant key) turns `"1"` into the caller's `Kc_H(token)` and deletes H's colo grant; a cold one cannot name the entry, which then serves until the snapshot covers the write (A + S), as b6-22 accepts for a failed colo delete. So does a request whose safe point O could not read (no token is sent: no point, no reset, as at N = 1) and a request whose answer never reaches the Worker. At N = 1 the reset is set whenever the rows were written, and only a lost DO answer loses it, with the same A + S bound. | Read-your-writes only, the client's own entry; I2 bounds the staleness by B in every case. |
| c4b-6 | §19: c4's review runs (b)'s model with shard k > 0's sizes. | Not run in c4b: the model's window and cap (`WIN`, `CAP`) are already parameters, a size change is an epoch change (its real-gap steps), and the remote reset is outside the model (it has no reset; losing one costs read-your-writes, bounded by B under I2, which the model checks). | No protocol change of the model; left to the review, as §19 says. |

**Operator notes.**
- At N > 1 each Auth shard has its own colo entries (`…/feed/<project>/<binding>/<instance>:k/…`; shard 0's are N = 1's) and its own snapshot per isolate; isolate memory reaches ≈ 33.6 MB at N = 64 with every window full (`docs/PERFORMANCE.md`).
- A shard k > 0 at N = 32 or 64 records `feed_cov` = `1/p8` or `1/p4` in `_ember_auth_meta`; N is sticky, so it never changes in v1.
- `x-ember-grant-reset` on an answer of the organization's shard for a session homed elsewhere comes from the session's shard; `"1"` there means that shard's grant key or feed was unreadable (as at N = 1), or the write that carried the token failed (c4b-7).
- Failure-path state per isolate does not grow with N: the refused colo grants (b6-22) are capped at 10,000 per isolate, 10,000 / N per shard's path (156 at N = 64), ≈ 1.2 MB at most, outside the 33.6 MB measured limit; one shard's outage never takes another's slots. Admission is per shard (4 DO fallbacks in flight per path, so 4·N per isolate, D-80).

**Tests.** Node: `refresh-compact.test.ts` (the index answers what the scan answers on 12,000 random queries over random pages: empty pages, rows at page edges, duplicate keys, keys sharing their first 32 bits; the suffix merge; a copy that does not extend the older one, or does with other rows), `refresh-shards.test.ts` (a grant refreshed from its own shard's snapshot and keys only, by per-shard counters; another shard's grant refused; a revocation on one shard leaves the others; colo keys per shard, shard 0's as N = 1's; a legacy token is shard 0's; the reset read by the token's shard's path in a warm and a cold isolate, and `"1"`; a forged tag reaches only the forger's own entry; a bad bearer tagged for X beside a valid session cookie of H, the reset still landing on H's entry (`/token` and `/get-session`); the refused colo grants at 10,000 / N per path, one shard's never another's; the lazy and the full Worker sharing one `ShardedRefresh`; a read's cache key never holding `RemoteOp.reset`; P = 4 and P = 16 serve the same grants through the exact pages and the filter; a filter of 2¹⁹·P bits read at its own width (a revoked key whose unmasked index is past it) and refused by N = 1's path; 268 pages and 32,931,840 bytes at N = 64; shard 0's 16 pages at N = 16 with legacy traffic), `refresh-feed-pages.test.ts` (the DDL digest, P = 4 and 8 folds and caps, the coverage version as a real gap, the filter's masked bits: every folded key's set, keys past the width among them, nothing else set), `get-session-shards.test.ts` (c1-9 lifted). Workerd `refresh-shards.test.ts` (`AUTH_SHARDS_REFRESH`, N = 4, real DOs): mode `"worker"` full and lazy, each shard's session refreshed in the Worker with no RPC to another shard, the JWT verified through `/jwks`; every shard's feed DDL and coverage; accept-invitation on O for a member homed on H (warm and cold isolate): `set-auth-grant` empty, H's colo grant gone, read-your-writes, the old grant refused (`invalidated`) by an isolate whose snapshot holds the row, by counters; O's reset equal to H's own-write value, `"1"` while H's grant key is unreadable; the token on writes to H only (a request on O reading on H and writing on H and on X: every `remote` op a shard received recorded); H's answer lost after its write commits, O's `"1"` deleting H's colo grant from a warm isolate; H's reads before the write failing (the safe point, in the step that reads the token's session): the write commits and answers `"1"`; no oracle (an unknown token, another shard's tag, another session's write, a read, an expired session).

**No test races a wall-clock wait.** A path waits on a fetch it needs at most 250 ms per tier and 500 ms when cold (§3.6, D-b11), in real time. Every new test drives those waits instead (`RefreshPathOptions.waits`, set by the Node tests and by the internal `testShards` flag's `refreshWaits` in workerd; absent in production at every N): a cold read decides by what the shard serves, never by how loaded the machine is. A Node test pins both halves with a held key read: production's waits take the DO path (`no-key`), the tests' mint once the read answers.

**Seeded bugs** (each caught, then reverted): the bisection as an upper bound (3 compact tests); every shard's path reading shard 0 (8 Node tests); the reset read by the executing shard's path (2); the filter read at 23 bits (2); the spill filter built at 23 bits (1); the fold window fixed at 16 (3); the remote reset dropped (3 workerd tests); H answering a reset for any write (no oracle); H answering for an expired session (no oracle). Review round 1: review A's seed 2, the token sent with every write to any shard (caught by the token-routing workerd test); DO answers read by the routed shard's path (the bad-bearer test); one refused-colo cap of 10,000 per path (the cap test); a `ShardedRefresh` per caller (the shared-counters test); the Worker's filter probe unmasked (2 Node tests); the compact merge without its prefix hash (1); a failed read before the write answering nothing instead of `"1"` (the fault test).

**Benches** (`docs/PERFORMANCE.md`, "Auth shards: per-shard refresh"): isolate memory 33.6 MB at N = 64 with every window full (32.9 MB of rows and filters), flat past N = 16, which is the refresh window's measured ceiling; a Worker refresh ≈ 110–118 µs at every N; at N = 1 Q12's Worker `/get-session` and `/token` unchanged against main.

**Size.** `packages/auth/src` against main: +490 / −54 (net +436, of which review round 1 +110), under D-80's ≈ 700: `worker-path.ts` +146 / −15, `worker.ts` +131 / −18, `compact.ts` 101, `lazy.ts` +36 / −5, `feed.ts` +22 / −7, `router.ts` +18 / −3, `flag.ts` +16 / −2, `route.ts` +11 / −2, `spill.ts` +9 / −2.

### c5a1 as built (org refs, the cascade and the member-user copy)

D-85 split §17's c5a row in two. **c5a1** (this entry) ships the FK omission at N > 1, the removal of c4a-9's refusal (D-82), `_ember_auth_refs` with `refAdd`, the tombstones and the 60 s rule, the `userDeleted` cascade, and the member-user copy written at the add and served on O. **c5a2** ships `_ember_auth_user_meta` with `uver` and the delete tombstone (D-c18), the copy fed by `uver`, and model R's no-move part in CI's `auth model` row (R2, R3 and their seeds as §18 says; the app side is c5c's, and c5a2's entry says c5c must check the model's app side against its code, gotcha #379 B1). `uver` in the app shard's profile-sync journal row is c5c's (D-85 answer 3; §17's c5c row). All of c5a1 is under the internal `testShards` flag with N > 1. At N = 1, or with the flag off, the DDL is the same statements as before (`schemaDDL(options)` and `migrate` without `shards`, tested), no §6.2 table or trigger is created, no hook registers anything and no `refAdd` RPC exists in practice (`#ref()` refuses on an object that is no Auth shard).

- **`ddl.ts`:** `DDLOptions.shards`, the N > 1 DDL (`ORG_USER_REFS`: `member.userId`, `teamMember.userId`, `invitation.inviterId`, `ssoProvider.userId` without their reference to the user table; every other reference kept; those four tables' index names with `_s`, §6.2 "Index names"); `tableSpecs` unchanged (A5-7). An N = 1 database booted with `shards` still has those references: `migrate` throws `AuthMigrationError`, whose problem names `ember auth shards enable` (#217 c7, #332), and changes nothing (D-85 answer 5, fail closed).
- **`shards/refs.ts`** (new): the tables (`_ember_auth_refs` on H, with `v` and `live`; on O the copy `_ember_auth_member_users`, the registrations `_ember_auth_ref_pending`, the tombstones `_ember_auth_ref_tombs`, the counter `_ember_auth_ref_v`), the commit triggers, `refAdd` (H's answer), `register` (O's side), the queue kinds `userDeleted` and `refDel`, and the retention.
- **The commit triggers**, on each of the four tables: a row naming a tombstoned user is refused (`USER_NOT_FOUND`), and one whose user has neither a copy nor a registration of the last 60 s is refused (`AUTH_BUSY`, fail closed); the row's insert moves the registration into the copy; a user reference changed in place is refused; the last row naming a user deletes the copy and the pending registration, queues `refDel(U, O, v)` to the user's home, and records that `v` in O's own row of `_ember_auth_refs` (dead, pruned after 10 minutes; only while O still references the user, so a user deleted here leaves no such row behind, review B n2). On the user table: the local cascade `<table>__ember_user_cascade` (§6.2's name, the one c7 creates), and `userDeleted` queued to every live shard in the user's refs, with the local tombstone, in the delete's transaction.
- **`options.ts`** (`withRefRegistration`) and **`shards/placement.ts`**: the organization hooks register (c5a1-1). **`shards/router.ts`**: before every create of a row naming a user, whatever path writes it, `ensureRef` registers it unless the copy or a registration under 60 s old exists (outside a transaction: the RPC; inside: a need, one of the K, re-run after the registration; H = O: in the transaction, no RPC); the triggers' refusals answered as the request's error; `user where id IN (…)` served from the copy for the users homed elsewhere that it holds, the rest routed by tag as before. c4a-9's `refUser`, `schemaReferencesUser`, the hooks' refusal and the placement's `aroundCreate` backstop are gone, and so is the router's exported `fail` (its only caller). **`shards/reservations.ts`**: the queue delivers the two new kinds, and the alarm prunes and re-arms for them. **`worker.ts`**: the `refAdd` RPC (an `authStub` call, counted per operation like every Auth RPC), the boot's `migrate({ shards: true })` and the triggers, on Auth shards only.

**What reads the copy** (D-85's condition on the interim). Only these, and none decides access or visibility:
- `user where id IN (…)` from `listMembers` and `getFullOrganization` (`BA:plugins/organization/adapter.mjs:221,449`): the members' `{ id, name, email, image }` in the answer;
- the member → user joins of `findMemberByOrgId` and `findMemberById` (the adapter's `IN` join, the same read): Better Auth's gates read the member row (role) and whether it exists; the joined user is returned for display (`getActiveMember`);
- get-invitation's `inviterEmail`, through the same reads.

`user where email` on O goes through the directory to H, never the copy (remove-member by email, invite-member's "already a member" check), and the session's own user is read with the session on H. So until c5a2 a profile change on H leaves the name, email or image shown on O stale; whether the user exists is exact up to the outbox delay, as §6.2 "Consistency" states, and the user's sessions are gone with the user. Pinned by `shard-refs.test.ts` "LATER (#217 c5a2)".

**Why the copy ships with the cascade** (D-85). Without a foreign key, a member row on O can outlive its user on H, and Better Auth 1.7.28's `listMembers` and `getFullOrganization` throw "User not found for member" when a member's user is missing. The copy answers those reads on O, and it goes in the same transaction as the member rows the cascade deletes, so the two reads never meet a member without its user.

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c5a1-1 (D-85 answer 1) | §6.2: the route pre-registers the user before the endpoint runs; any other create records a need. | The registration is in Better Auth's organization hooks, around the app's (which run after it): `beforeCreateOrganization` (the creator), `beforeCreateInvitation` (the inviter), `beforeAcceptInvitation` (the session's user), `beforeAddMember` and `beforeAddTeamMember` (the row's user), on the organization's shard only. Behind them the router's check before every create (a need inside a transaction, the RPC outside), and behind that the commit triggers. A seed without the hooks is caught by the router (one more run); a seed without both is caught by the triggers (`AUTH_BUSY`, nothing committed). A failed registration on accept-invitation answers `AUTH_BUSY` with the invitation still `pending`. | The hooks are where c4a-9's refusal was: they run after Better Auth's own checks, with the user it resolved, on every organization path (HTTP and `api()`), before the endpoint's first write, so the RPC is outside any transaction. A route-level registration would read ids from the request before Better Auth verifies them (c4a-9's review A-2). |
| c5a1-2 (found while building; review A F1) | §6.2: H keeps the newest `v` per (U, O), so a late `refAdd` cannot undo a `refDel`. | An answer older than a `refDel` from O is `stale`, on either side: H answers `stale` (recording nothing) when it already holds a newer `refDel` from O; and O, which records the `v` of its last `refDel` per user, takes a `user` answer older than it as `stale` too, in the transaction that would write the registration. On `stale` O registers again once with a fresh `v` (newer than any `refDel` it sent); `stale` twice is `AUTH_BUSY`. In the same transaction O refuses to register a user it holds a tombstone for (`USER_NOT_FOUND`), so a `userDeleted` applied while the answer was in flight leaves no registration holding the deleted user's fields (review B n1). | Two registrations from O for one user can cross: A draws `v1`; B registers with `v2`, commits, and its row leaves (`refDel` with `v3`). If `refDel(v3)` reaches H before `refAdd(v1)`, H's check sees it. If H answers `refAdd(v1)` first and the answer reaches O after B's row left (review A F1, its probe), only O can tell: H drops O when `refDel(v3)` arrives, after the answer. Taken as registered, either way O would commit A's row while H no longer lists O, and the user's delete would miss it. O's check alone covers both orders (H holds a newer `refDel` only after O recorded it); H's stays as the RPC's own contract. Every order of these messages is run by `shard-refs-orders.test.ts`, from an empty state and from O's mark of an earlier cycle (so a later `refDel` updates it); the seeds without O's check (F1), without both (the code before c5a1-2) and with the mark frozen at its first `refDel` (review B m1) are each caught by an order. |
| c5a1-3 (found while building) | §6.2: a commit follows its registration within 60 s. | A registration is used up by the row it lets in (the copy takes over), and the last row's delete drops any registration still pending with its `refDel`. | A registration made before a `refDel` would otherwise let a later row commit within its 60 s while H no longer lists O. Seeded (the pending row kept): caught, by its own test and by an order of `shard-refs-orders.test.ts`. |
| c5a1-4 (D-85 answer 2) | §6.2: H keeps the newest `v` per (U, O). | H keeps a removed reference as a 10-minute tombstone with its `v` (`live` 0), then prunes it. A `refAdd` older than a tombstone already pruned can only list O again: a superset, harmless, since at worst H sends O a `userDeleted` that changes nothing (or, after c5a2, an update O answers with `refDel`). | Bounded state; the order that matters (a `refDel` and the registration it raced) is settled within seconds. |
| c5a1-5 | §6.2: `refAdd` answers `userDeleted` when U's meta row is a tombstone (D-c18). | Until c5a2's meta row, H answers `deleted` when the user row is missing: the same answer, since an id is never reused (RC22). O keeps a 10-minute tombstone for it, so a later row for U is refused without an RPC. | The meta row is c5a2's. |
| c5a1-6 (review A F5) | §6.3: the copy holds the columns Better Auth reads, plus `uver`, fed by `uver`. | The copy holds `id`, `name`, `email`, `image` (what the organization reads take: `listMembers`, `getFullOrganization`, the member → user joins) and `emailVerified`, `createdAt`, `updatedAt` (the user schema's other required fields, so a row served from the copy parses as a user), written from `refAdd`'s answer in the transaction of the first row naming the user; no role, ban, plugin or app field leaves H. A read whose `select` names another field goes to the user's home. Written at the add only, and no `uver`, until c5a2. | `uver` and the feed are c5a2's (D-85). |
| c5a1-7 (review A F3) | §6.2: the 60 s window, on O's clock. | The router checks the window on O's clock before each create (and registers again past it); the commit trigger checks it again on the database's clock (`at` within 60 s of SQLite's `now`), so a path past the router meets it too; the alarm prunes registrations after 60 s. | The trigger has no other clock; in the DO the two agree to the I/O gate's skew, which is far under the window. |

**Operator notes.**
- At N > 1 every Auth shard creates the four tables without their user reference and with `_s` index names. An N = 1 database cannot boot as an Auth shard: its `migrate` fails with `AuthMigrationError` naming `ember auth shards enable` (#217 c7, #332), and nothing changes.
- A user delete on H reaches the other shards' rows through H's queue (`userDeleted`, retried while a shard is down, never parked). Until it is applied, the org's member rows of a deleted user remain on O, with their copy, while the user's sessions are already gone.
- A profile change does not reach other shards' copies until c5a2: organization member lists on O show the old name, email or image.
- New tables: `_ember_auth_refs`, `_ember_auth_member_users`, `_ember_auth_ref_pending`, `_ember_auth_ref_tombs`, `_ember_auth_ref_v`, and triggers named `_ember_auth_refs_*` and `<table>__ember_user_cascade`.

**Tests.** Node `shard-refs.test.ts` (two shards, real Better Auth on Ember's adapter and router): accept-invitation (a client's `?organizationId` ignored by the Worker; a form body 415), add-member and add-team-member for a user homed elsewhere served, with one `refAdd` and the copy, a second row with none; a renamed user model; a create through the adapter (SSO's path) and inside a transaction (2 runs); the organization creator's and the inviter's registration; H down and H's answer lost (`AUTH_BUSY`, the invitation pending, a retry served); **a user delete racing accept-invitation, add-member and add-team-member at each interleaving**: before the registration (`USER_NOT_FOUND`, nothing committed, the invitation pending, then no RPC for the others), between the registration and the commit with `userDeleted` delivered first (the app's own hook deletes the user and runs H's alarm: the tombstone refuses, `USER_NOT_FOUND`, the invitation pending), after the commit (the member, team member and copy deleted on O, O's tombstone, `getFullOrganization` without them); the cascade with O down (queued, delivered after the restart); the 60 s window on O's clock; `refDel` and re-add ordered by `v`; a late `refDel` ignored; c5a1-2's crossing (`stale`, 3 RPCs, the delete reaching O) and c5a1-3's; both tombstones pruned after 10 minutes and kept before; the copy serving `getFullOrganization` and `listMembers` with no remote read; the interim (LATER #217 c5a2); a reference changed in place refused; the N = 1 DDL unchanged and the N > 1 DDL (`_s`, references), the fail-closed `AuthMigrationError`. Updated: `shard-router-sso.test.ts` (SSO provisioning for a user homed elsewhere now served, c4a-12's LATER row gone), `shard-rerun.test.ts` (a `refAdd` need registered between the runs), `shard-rerun-sites.test.ts` (the forced re-run's probe is a need of its own, `probe`, and the registrations equal the baseline's). Review A's round: a user's invitation (its `inviterId`) and SSO provider on O cascaded by the user's delete, an SSO provider alone registering (F2); the trigger's 60 s window (F3); the copy's fields and a read naming another one sent to H (F5). Node `shard-refs-orders.test.ts`: §6.2's messages for one user and one organization shard run in every order against `refs.ts` itself on two `node:sqlite` databases, with every step scheduled explicitly (no timer; each run reads the clock once as it starts, and a run that outlasts half the trigger's 60 s window fails the walk, review B m2): A's `refAdd` sent, received by H, its answer received by O, its commit; B's add, commit and removal (its `refDel`); the user's delete on H; each queue's delivery. It walks twice, from an empty state and from O's mark of an earlier cycle (review B m1): 4,822 complete orders each. Each walk is split into one test per prefix of one or two steps (asserted to be every enabled step there), so each test fits the 10 s budget with a wide margin: the largest takes about 0.23 s on the dev laptop. Each prefix's test asserts its exact count of complete orders from a static table (616, 1,443, 10, 1,443, 1,280, 10 and 20, the same in each state), and a test of its own checks that table: one entry per prefix of the partition, summing to exactly 4,822 per state. Each order ends checked: no row, no copy and no registration on O for a deleted user, no row on O without a live reference on H, a copy exactly when a row names the user. The reviewer's probe is one of them, also run by name. Review B's round also adds: a user homed on O, its own entry marked dead at the last row's removal and none left after its delete (n2); the delete arming H's alarm due now for its `userDeleted`, every earlier alarm run first, and that due alarm alone delivering it (m3). Workerd: `org-refs.test.ts` (N = 4: invite a new email, its sign-up on another shard, accept with one `refAdd`, `getFullOrganization` by the owner served by O alone, the member's account deleted and its `userDeleted` removing the member and copy on O, delivered through the queue's own barrier: what H still holds for O is delivered to O and deduplicated there, since workerd fires a due alarm by itself and `runDurableObjectAlarm` does not wait for one already running; then H's own alarm handler, awaited, drains its queue for O, O deduplicating what it already applied). That the delete arms H's alarm due now for the `userDeleted` it queued is pinned in Node (review B m3), where the alarm is the test's: no read from outside a workerd DO can tell a running alarm from none, and a first workerd version of that check raced on CI (run 48439413301). Its seed (the delete's scope end sees nothing queued, so it arms nothing) is caught there; `shards-walk.test.ts` (`invitee /organization/accept-invitation` out of `LATER`, served, walked last); `rerun.test.ts` and `refresh-shards.test.ts` without their hand-made foreign key removal.

**Seeded bugs** (each caught, each a test): an organization hook removed (the router registers: one more run); hooks and router check both removed (the triggers refuse); the commit trigger without its tombstone check (a member committed for a deleted user); the local cascade without `teamMember`'s trigger (a team member outlives its user); `refDel` applied without the `v` check (a late `refDel` undoes a registration); the registration before c5a1-2 (any answer taken: neither H's `stale` nor O's check; a row misses the cascade); O's check of its last `refDel` removed (F1: the probe's row survives the user's delete); the pending registration kept past the `refDel` (c5a1-3: a row commits unregistered and misses the cascade); the last three also caught by an order of `shard-refs-orders.test.ts` (each seed walked until its first failing order), while H's `stale` alone removed fails none in a full walk; O's mark frozen at its first `refDel` (review B m1, caught from an earlier cycle's mark); no tombstone check with the registration (review B n1, caught: a registration holding a deleted user's fields); `userDeleted`'s apply skipping `invitation` (F2: the user's invitation stays); the trigger's window removed (F3: a registration 61 s old lets a row in).

**Size.** `packages/auth/src` against main: +591 / −143 (net +448), under D-85's ≈ 730 (with c4a-9's ≈ −80): `refs.ts` 347 (new), `router.ts` +109 / −22, `worker.ts` +43 / −9, `ddl.ts` +42 / −8, `options.ts` +21 / −23, `reservations.ts` +16 / −5, `placement.ts` +10 / −76, `lazy.ts` +3.

### c5a2 as built (the user meta row and the copy's feed)

**c5a2** (D-85's second half) ships `_ember_auth_user_meta` with `uver` and the 30-day delete tombstone (D-c18), the member-user copy fed by `uver` (§6.3), and model R's no-move part in CI's `auth model` row (§18). `uver` in the app shard's profile-sync journal row is c5c's (D-85 answer 3). Everything is under the internal `testShards` flag with N > 1: at N = 1, or with the flag off, none of c5a1's or c5a2's tables or triggers exists (`schemaDDL` without `shards`, and the workerd N = 1 test in `directory.test.ts` lists no `_ember_auth_ref*`, `_ember_auth_user_meta` or `_ember_auth_member_users` table or trigger, and refuses `refAdd`). `bun run bench:get-session` imports `worker.ts` and `refs.ts` and is unchanged (PR body).

- **`shards/refs.ts`:**
  - `_ember_auth_user_meta(userId, uver, deleted, deletedAt)` on every Auth shard, written by triggers on the user table: an insert writes `uver` 1, every update adds 1, a delete adds 1 and marks the row deleted. A change of a user's id is refused (`AuthRefs: changed`): `uver`, the refs and the copies are keyed by it, and Better Auth never changes it.
  - The update trigger queues `userRow { u, uver, row }` to every shard H lists live (`row`: the copy's seven columns, c5a1-6, nothing else), and updates H's own copy or registration of a user homed and referenced on H in the same transaction.
  - The delete trigger strips the user's fields from every `userRow` still queued (c5a2-3) before the `userDeleted` fan-out of c5a1.
  - `refAdd` answers `{ user, uver }`, or `deleted` from the meta row's tombstone first, then from the row's absence (RC22: the same answer, c5a2-6).
  - O's copy and registrations hold `uver`. `apply(userRow)`: a stripped row or a tombstoned user is dropped; a copy takes it only when newer; a fresh registration or a registration in flight keeps it when newer; otherwise O answers `refDel` (c5a2-2).
  - The registration in flight (c5a2-1), `_ember_auth_ref_inflight(userId, v, row, uver, at)`: written with the `v` that `register()` draws, cleared at the answer whatever it is, by `userDeleted`, and after 60 s (a crash). At the answer, the registration takes the newer of the answer and the row kept in flight.
  - The commit's copy and the registration keep the newer row (c5a2-10).
  - The prune clears in-flight rows after 60 s, stamps any unstamped meta tombstone with the shard's clock, and deletes meta tombstones 30 days after their stamp. `nextPrune` counts both.
- **`adapter.ts`:** `afterDelete(table)` is an optional statement run after a delete, in the same transaction (or in a new one when none is open). The Auth shard uses it to stamp `deletedAt` from its injectable clock (c5a2-5).
- **`shards/reservations.ts`:** `deliver` arms the shard's alarm when the delivery queued a message (O's `refDel` reply) or applied one (the 60 s rule of a row kept in flight). No request scope ends in a delivery (c5a2-9).
- **`worker.ts`:** the adapter's `afterDelete`, on Auth shards only.

**What reads the copy** has not changed since c5a1: display reads only, never an authorization or visibility decision. The feed only makes them current.

**Arming** (the manager's condition 1). A scope's end arms H's alarm when the queue grew (`directory.inRequest`'s `end()` compares the queue's `sqlite_sequence`). Every write of the user table runs in such a scope **by construction**, whatever entry point ran it, because the router puts it there (review A m1 on #392):
- a write outside a transaction (`router.ts` `here`) runs in the running request's reservation scope, or in one of its own (`withKeys` → `inRequest`), even when it sets no key. That covers a write in a scope the router alone opened: `Auth.lookupSession` runs Better Auth's session read in `#routed` only, and an app hook there that writes the user (a `lastSeenAt` on refresh) was armed by nothing before;
- an adapter transaction runs in `h.scoped` (`router.ts` `transaction`);
- a remote write from another shard runs in `serveOp`'s own scope (D-77: `router.serve` → `serveOp` → `withKeys`);
- the `userDeleted` cascade is a delivery, which arms itself (`deliver`, c5a2-9), and the alarm re-arms at its end.

The HTTP handler, `api()` and the import also open a directory scope around the whole request. The import only inserts users: the insert trigger queues nothing.

`shard-user-meta.test.ts` writes through each path and checks that H's alarm is due now and that running only the due alarms delivers the row. The paths: HTTP, `api()`, a plugin's column, the adapter in a request, the adapter in the router's scope alone (the session lookup's scope; the Node harness has no `lookupSession`), a remote write, and a user delete in the router's scope alone. Three seeds are caught: the scope's end seeing nothing queued, a delivery that arms nothing, and a write outside a transaction run with no scope (`seeded: "unscoped-write"`, the code before review A m1). No test reads workerd's alarm state (#372, #382 M2).

**The purge and the dedup** (condition 3). The strip rewrites each queued `userRow` in place (`UPDATE … SET msg`). Seqs, the queue's order, and the head's failure state are kept, so the strip opens no gap.
- A batch read before the strip may still reach O with the user's fields. Its `userDeleted` follows on the same pair with a higher seq, and removes them.
- A re-send after the strip carries the stripped rows under the same seqs. O skips every `seq <= mark` (`queues.ts` `receive`, line 115), and a stripped row applied anew is dropped.
- H deletes only `seq <= ack` (`drainQueues`, line 80), where the ack is O's mark.

No consumer assumes contiguous seqs: `receive` compares `<=`, `drainQueues` deletes `<=`, `nextQueueDue` and the head reads take the `MIN`, and `stuckQueues` reads the head's `failing_since`. Node test: a batch in flight when the strip runs (`userRow` sent, then the strip, then `userDeleted`) ends with nothing on O.

**Departures and choices** (each also in the PR body):

| # | What the note says | As built | Why |
|---|---|---|---|
| c5a2-1 (Q1 a) | §6.3 step 2: "while that request is pending", O keeps the newest user row it receives. | c5a1 had no state on O between drawing `v` and the answer. A row in `_ember_auth_ref_inflight` per registration in flight holds the newest `userRow` received meanwhile. It is cleared at the answer (ok, stale or deleted), by `userDeleted`, and after 60 s, and it never admits a commit. A user deleted while a registration is in flight leaves no field on O. Its seed (`userDeleted` leaving the rows in flight) is caught, and so is a seed removing the keep. | It is the window model R found (`pending-add-drops-row`, which starts at the registration's send: `rq = 1`). |
| c5a2-2 (model alignment 1) | §6.3 step 5: a user row that arrives after the last row left is dropped. | O answers it with a `refDel` (a fresh `v`, the mark of c5a1-2), armed by the delivery. | H otherwise keeps listing O after a registration that never committed (c5a1-4's superset) until the user's delete; with the reply, the next update ends it. Model R (copy) does the same. |
| c5a2-3 (Q4, privacy) | §6.2: the delete's `userDeleted` follows the queued rows. | The delete also strips the user's fields from every `userRow` still queued on H, in its transaction (in place: the purge and dedup paragraph above). | Without it a deleted user's name, email and image stay in H's queue for as long as O is down. |
| c5a2-4 (Q5) | §6.2 and §6.3: c5a1's tables. | `_ember_auth_member_users` and `_ember_auth_ref_pending` gain a `uver NOT NULL` column, with no migration. | Nothing at N > 1 is reachable before c6 (§17: the internal `testShards` flag), so no database holds c5a1's version of these tables. |
| c5a2-5 (condition 2) | D-c18: `_ember_auth_user_meta(userId, uver, deletedAt)`. | The meta row also has `deleted`. The delete trigger sets it and leaves `deletedAt` NULL. The adapter's delete stamps `deletedAt` from the shard's injectable clock in the same transaction (`afterDelete`). A delete by another path (raw SQL) is stamped by the next prune, so it is kept at least 30 days. | A trigger has only SQLite's clock. A test pins the stamp to H's clock with H skewed by 5 days: kept just under 30 days on that clock, gone just over. |
| c5a2-6 (Q3) | §6.2: `refAdd` answers `userDeleted` from the meta tombstone. | Answered from the tombstone, then from the row's absence: the same answer. | The two are indistinguishable from outside: the row and the tombstone go in one transaction, and after 30 days the row's absence answers the same (RC22). A test asserts the identical answer in both windows. There is **no seed** for it: a seed removing the tombstone check changes no observable answer here. The observer of the meta tombstone is c5c's app-side sync check. |
| c5a2-7 | §6.3 step 3: every later change of U is sent. | Every update of the user row, including a change of a column outside the copy (`role`, `banned`, an app field), queues a `userRow` carrying only the copy's columns. | The trigger cannot tell cheaply which change matters to Better Auth's reads. The cost is one delivery per update per org shard, as §6.3 "Cost" counts it (operator notes). |
| c5a2-8 | Not in the note. | A user's id never changes: an update of it is refused. | `uver`, the refs and the copies are keyed by it. |
| c5a2-9 | Not in the note. | `deliver` arms the receiving shard's alarm when it queued or applied something. | O's `refDel` reply and the 60 s rule of a row kept in flight are written by a delivery, and no request scope ends there. |
| c5a2-10 (found by the walk) | §6.3 step 4: O keeps the newest row. | The commit trigger upserts the copy, taking the registration only when newer than a copy already there (c5a1 kept the copy). A registration's answer replaces a registration already there only when newer (two requests' answers can cross an update). | Both regressions were found by the order walk below, which runs both seeds and the two orders that found them. |
| c5a2-12 (c2-19) | c2-19: a slice that adds a queue kind checks that every receiver knows it before sending it. | No version check: N > 1 is enabled only at a migration or a first deploy (§14, the deploy-skew row), so every Auth shard runs c5a1/c5a2 code before any `refDel`, `userDeleted` or `userRow` is sent. A Node test delivers each kind to every shard, and an unknown kind still throws at the receiver with its mark unmoved. | c6 inherits the rule for any kind it adds to a live N > 1 environment (review A on #392). |
| c5a2-13 | D-c18, RC22: an id is never reused. | An operator path (an import with `forceAllowId`, a restored export) can write a deleted id again. The meta row is an upsert, so the re-insert continues from the tombstone's `uver` (never 1 again) and clears the tombstone: `refAdd` answers the user. Within 30 days no row numbered before the delete can win; after 30 days the meta row is gone, and so is every older row on every O (the `userDeleted` was delivered first on each pair). | The operator re-created the data on H; refusing it would make an import fail half-way (review A on #392). |
| c5a2-11 (Q2) | §18: model R's no-move part moved into `packages/auth/test/move-model/`. | Copied whole (`model.ts`) with alignment 1 (c5a2-2) and one type annotation. Alignment 2 changes nothing in the model: its keep from `rq = 1` is the code's in-flight row (c5a2-1). One difference remains: after a crash the model's request is gone at once, while the code keeps its in-flight row for up to 60 s. The spike stays as it was for #327. | c5c (R17–R19) and #327 share the copy. |

**c5c must check the model's app side against its code** (gotcha #379 B1). Model R's APP (profile sync, session events, the inbox, restores) is checked in CI only as the model's own logic: no app-side code exists before c5c. c5a2 checked O's side against `refs.ts` (the alignments above, and the walk running the code itself).

**Operator notes.**
- Every update of a user row on its home (a sign-in that updates the user, an admin's role change, an app field) sends one `userRow` per org shard that references the user, carrying only the copy's columns. Its cost is a queue row on H and a delivery and a row write on O.
- A deleted user's meta row stays 30 days on its home, on the home's clock. `refAdd` answers `deleted` the same way before and after.
- Organization member lists on O now follow a profile change within the queue's delay (seconds, or longer while O is down).
- New on every Auth shard at N > 1: the tables `_ember_auth_user_meta` and `_ember_auth_ref_inflight`; the columns `uver` of `_ember_auth_member_users` and `_ember_auth_ref_pending`; the triggers `_ember_auth_refs_user_i`, `_ember_auth_refs_user_id` and `_ember_auth_refs_user_u`.

**Tests.**
- **Node `shard-user-meta.test.ts`** (39 tests; two shards, real Better Auth on Ember's adapter and router):
  - `uver` 1 at sign-up.
  - Each write path bumps `uver` by 1, queues exactly the copy's columns, arms H's alarm due now, and converges O's copy: HTTP `/update-user`, `api()` `updateUser`, a plugin's column (`username`), the adapter in a request (`role`, no copy column), the adapter in the router's scope alone (a session lookup's), and a remote write from O. A user delete in the router's scope alone is armed the same way.
  - The `refAdd` answer's shape.
  - H = O: the copy follows in the update's own transaction.
  - The delete.
  - An older `uver` and a duplicate delivery.
  - O's `refDel` reply, armed by the delivery.
  - The registration in flight: a row kept and committed; a user deleted while a registration is in flight (no field left, `USER_NOT_FOUND`, the invitation pending); a crash cleared after 60 s on O's clock, frozen at the mark and 1 ms past it (no real-time margin, review A m2).
  - The strip with O down, a batch in flight across the strip, and a strip that queues nothing keeping its row's armed due time (Mira r4898984252).
  - A delete on a shard whose refs are missing fails closed (Mira r4898984246).
  - c2-19: every Auth shard knows `refDel`, `userDeleted` and `userRow`; an unknown kind still throws at the receiver, its mark unmoved.
  - The strip's plan: the trigger's own statement searches the queue by its index.
  - A deleted user's id inserted again within 30 days continues from the tombstone's `uver`.
  - The meta tombstone stamped on H's skewed clock, kept at 30 days exactly and gone 1 ms after on a frozen clock, with the same `refAdd` answer both times. A raw delete is stamped by the prune.
- **`shard-refs.test.ts`:** c5a1's "LATER (#217 c5a2)" is now the behaviour test: a rename reaches O's copy through H's queue, armed by the update, and O serves it with no remote read.
- **Node `shard-refs-feed-orders.test.ts`** (#389 F1; CI row `auth node walk`, `test:node:walk`): c5a1's walk (`shard-refs-walk.ts`, shared) with **P**, a profile update on H.
  - Checks after every step: O's newest row of U never goes back by `uver`, and nothing queued on H carries a deleted user's fields.
  - Checks at the end: c5a1's invariants, no registration in flight left, and the copy equal to H's row and `uver`.
  - The delete runs in every order it is part of, so a second walk without it checks convergence.
  - Each walk runs from an empty state and from O's mark of an earlier cycle: 138,611 complete orders each with the delete (74 prefixes, each split while over 6,000 orders) and 9,829 without (8 prefixes). The counts are pinned per prefix, and their sums are checked.
  - Two local walks run with U homed on O (Mira r4898984234): 275 orders with the delete and 60 without, from both states.
  - It found c5a2-10's two regressions. Their orders run by name, and each fails with its seed.
  - A delivery applies the pair's whole queue at once, through `refs.apply` (not `receive`). So the walk does not cover one message of a pair applied with other steps between it and the next, a batch read before the strip and applied after it, or a redelivery. The last two are covered by Node tests only (`shard-user-meta.test.ts`: "a batch already in flight…" and "…a duplicate delivery…"). Review A on #392 re-ran the walk with one message per delivery: 10,074 complete orders per state without the delete and 179,211 with it, none failing.
  - The slowest test takes 2.3 s on the dev laptop; the file takes about 75 s.
- **Workerd:**
  - `org-refs.test.ts` at N = 4: the member renames themself on H, the `userRow` is delivered through the queue's own barrier, and O alone (one `handle`) serves the new name from the copy.
  - `directory.test.ts` at N = 1: no org-tier table or trigger, and `refAdd` refused.

**Seeded bugs** (each caught, each a test):
- In `shard-user-meta.test.ts`:
  - O applying a row without the `uver` check;
  - no bump at an update;
  - a column beyond the copy's (`role`) in the feed;
  - the write scope's end seeing nothing queued (an update not armed);
  - a delivery that arms nothing (O's `refDel` waits);
  - O dropping a row while its registration is in flight (model R's `pending-add-drops-row`);
  - `userDeleted` leaving the rows in flight;
  - the retention not counting the rows in flight;
  - no strip;
  - the delete's path not stamping the tombstone;
  - `afterDelete` skipping when the refs are missing (Mira r4898984246);
  - a strip left with no arming (`noArming`, Mira r4898984252);
  - a write outside a transaction run with no scope (`seeded: "unscoped-write"`, review A m1);
  - an insert restarting the meta row at `uver` 1 (review A).
- In the walk: a registration's answer replacing a newer one; the commit dropping a newer registration; no keep in flight; no strip; no bump; an answer without `uver`; the update trigger without its registration update (local walk, Mira r4898984234). Each is caught by the invariant it breaks, pinned per seed (review A nit 1).

**Model R** (`packages/auth/test/move-model/`, in `test:model`, CI's `auth model` row, gated by the model, the checker and `refs.ts`). No outcome reads the wall clock: §18's 2 minutes per job is the row's timeout and split rule, and the times are logged. Laptop times, under the heavy lock:
- R2 at `moves: 0`: 1,178 states, 0.14 s.
- R3 at `moves: 0`: 5,547 states, 0.75 s.
- `refadd-async`: caught by liveness, 5 steps.
- `pending-add-drops-row`: caught by liveness, 8 steps.
- `delete-without-tombstone` and `sync-without-version`, at their bounds with `moves: 0`: not caught (13 and 6 states). With one home, APP's profile sync travels one FIFO pair and cannot reorder. They are dropped from the CI row per §18 and stay in the spike for #327.

**Size.** `packages/auth/src` against main: +207 / −49 (net +158), within the plan's ≈ 180:
- `refs.ts` +146 / −32;
- `adapter.ts` +26 / −8;
- `reservations.ts` +19 / −4;
- `router.ts` +12 / −5;
- `worker.ts` +4.

#### Mira on c5a2 (review 6313438502, head 4c87ca59)

| Thread | Finding | Answer |
|---|---|---|
| r4898984234 (warning) | The update trigger's local statements overwrite H's own copy or registration of U without the `uver` check that `apply(userRow)` and the registration follow. | Fixed: both statements are guarded (`AND "uver" < ` the new `uver`). The cross-shard walk could not reach them: with H ≠ O, H holds no registration of U (O's registrations live on O). Two local walks now run with U homed on O (its registration through `registerHere` in its own transaction between A's start and its commit, so P can interleave): 275 orders with the delete and 60 without, from both states, pinned per prefix. Seed: the trigger without its registration update, caught at order 14 of the walk without the delete (the copy left at `uver` 1, H at 2). The guard alone is defence in depth: the trigger bumps `uver` before these statements, so the update is always newer. A test pins that its seed (no guard) rewrites the SQL and passes all 60 orders. |
| r4898984246 (warning) | `afterDelete` reads `this.#refs?.afterDelete(t) ?? null`, and `#refs` is assigned later in the constructor: an unset `#refs` skips the stamp silently. | Fixed: it calls `#ref()`, which throws until the refs exist. The adapter calls `afterDelete` before the delete, so the delete fails closed. The refs exist before any request (both are built in that constructor). Node test: a harness without refs makes `/delete-user` fail with the user row, its meta row and the queue unchanged. Seed: the old `?.` (`refsMissing: "skip"`): the delete succeeds with `deletedAt` NULL, caught. |
| r4898984252 (warning) | `deliver` arms on the `sqlite_sequence` delta: can a stripped or rewritten row be left with nothing armed (#382 M2)? | No. A due time is created only by an insert (the sequence moves, the scope arms), and moved only by the drain (which re-arms with its answer). The strip rewrites rows in place, keeping each row's `next_at`, already armed. It runs only in the delete trigger, never in `deliver`, which applies `refDel`, `userDeleted`, `userRow` and directory messages, and O holds no user row of U to strip. Arming `nextQueueDue` on every applied delivery was tried and broke 10 tests: it arms the rows the shard's own alarm is sending at that moment (an alarm due now with nothing to send). Node test: H updates U (armed); O removes the member and its alarm alone kills the ref on H; the delete strips the row and queues nothing (the sequence does not move). The row keeps its `next_at`, and the due alarms alone deliver it, so O ends with nothing. Seed: no scope arms what it queued (`noArming`): the stripped row stays queued, caught. |
| r4898984255 | The strip also rewrites rows O has already applied. | Kept. H knows only O's ack, not O's mark: `_ember_auth_queue_in` on H holds H's own received marks. An unacked row may be undelivered, so the strip must rewrite every row still queued. A stripped row O already applied is skipped (`seq <= mark`). |
| r4898984257 | The walk's `attempt` counter. | No defect (Mira's own reading): the labels are per process, and the walk resets them per world. |
| r4898984259 | `apply` returns true on an UPDATE that changed nothing. | Intended: `true` means the kind was recognised (the harness and `deliver` throw on `false`), not that a row changed. An older or duplicate row is a recognised no-op. |
| r4898984261 | `afterDelete` runs on deletes that matched nothing. | Kept: one index probe on the partial index `_ember_auth_user_meta_deleted`, for the user table only, inside the delete's transaction (it opens none). |
| r4898984263 | `nodes` skips leaves. | Intended, now commented: a leaf is an order's start whose rest `explore` walks in full (and its count is pinned), so it has no split to check. |

#### Review A on c5a2 (head 4c87ca59; B 0, M 0, m 2, nit 7)

| Item | Finding | Answer |
|---|---|---|
| m1 | `Auth.lookupSession` runs Better Auth's session read in the router's scope alone: a hook there that writes the user queues a `userRow` that nothing arms (O stale up to the daily audit). | Fixed (c77df156), by construction: every adapter write outside a transaction runs in a reservation scope (`router.ts` `here`: the request's, or one of its own), whose end arms. Transactions were scoped already (`transaction` → `h.scoped`), and remote writes by `serveOp`. Tests: the adapter in the router's scope alone (an update, and a user delete) is armed due now and delivered by the due alarms alone. The Node harness has no `lookupSession`; this is its scope. Seed `unscoped-write` (the code before): the row is queued, not armed, and stays queued after the due alarms. Caught. The "Arming" paragraph above lists the rule instead of the paths. |
| m2 | The in-flight crash test's 1 s margin against real time fails with a 1.1 s pause. | Fixed (a5fbbecc): the harness takes a frozen clock per shard (`clock.at`). The crash test checks the 60 s mark exactly (kept) and 1 ms past it (gone); the 30-day test the same at its mark. |
| nit 1 | The walk's feed seeds assert only that some order fails. | Fixed (580a8a7e): each seed's first failing order must show the invariant it breaks, pinned per seed. |
| nit 2 | `move-model.test.ts` asserts on wall-clock duration. | Fixed (c2e350ff): no assertion and no `timeLimitMs`; the state budget bounds each job, and the times are logged and reported. |
| nit 3 | c2-19 not addressed for `userRow`. | Fixed (19ff4b19): c5a2-12 above, and a test. |
| nit 4 | The strip scans the whole queue with `json_extract`. | Fixed (c1b24f8e): a partial expression index on the queue (`_ember_auth_refs_queued_rows`, `json_extract("msg", '$.u')` where `t` is `userRow`), so the strip is O(rows of U). A test reads the plan of the trigger's own statement. Without it the cost was bounded by the queue's size on H: every update of a referenced user adds one row per org shard while that shard is down. |
| nit 5 | The "Arming" list names the import as a queueing path. | Fixed: the import only inserts users, and the insert trigger queues nothing (the paragraph above). |
| nit 6 | A re-import of a deleted id within 30 days clears the tombstone. | Kept, and `uver` pinned monotonic across it (59635671): c5a2-13 above, with a test and a seed (an insert restarting at 1, caught). |
| nit 7 | The walk applies a pair's whole queue at once. | Stated in the walk's entry above, with the reviewer's one-message re-run (10,074 / 179,211 orders per state, none failing) and the Node tests that cover the batch read before the strip and redelivery. |

### c5c as built (profile sync to app shards)

**Scope (D-89).** c5c ships **profile sync end to end** at N > 1, in one PR. The session half moves to #235 ([the moved scope](https://github.com/freecorps/ember/issues/235#issuecomment-7655482454)):
- §15 row 21, and the session halves of rows 29, 30 and 31;
- `sev` and its order, the 10-minute gap timer, `sevResync`, `sessionsResync`, `_ember_auth_resyncs` and `sessionResyncs`, `userGone` and the `_ember_auth_sev` tombstones;
- model R's R17–R19 and their seeds. c5c adds no R job (D-52 as amended by D-89).

What c5c ships, by §15 row: row 26 (the `_ember_auth_sync` check, 30-day tombstones, late rows reconciled through the home); row 29's profile half (the per-user inbox, never parked, newest `uver` first, a failing subscriber backing off its own user only); row 30's `--kind profile`; row 31's profile tables (`_ember_auth_inbox`, `_ember_auth_inbox_hw`, `_ember_auth_sync`, plus `_ember_auth_skips`, a departure below). §16's PLAN §9 line ("User profile in the app … via outbox") is updated in `docs/PLAN.md`. The brief's "§16 rows 21/26/29/30/31" are §15's rows, and its "§9 row marked c5c" is §16's PLAN §9 line (§8.6 of the plan, agreed).

Everything is under N > 1 (the internal `testShards` flag). At N = 1, or with the flag off: the Auth DO's `[APP_SYNC]()` is absent, the outbox's N > 1 branches are never taken (`onUserChange`, `recover` and `drain` are the code before, byte for byte), no app shard creates an inbox table, `status()` has no `authInbox`, and `Shard.authInbox` refuses (workerd test "N = 1 (no auth.appSync)"). Both benches were run against `main` (PR body).

**The pieces.**
- **`@freecorps/ember-auth` `shards/app-sync.ts`:** the consistent read. One SQL statement selects the user row as `json_object` (dates converted to ms exactly: `strftime('%s')` × 1000 + the milliseconds of `strftime('%f')`, not `julianday`, whose float can lose the last millisecond) and the meta row's `uver`. The hook calls it **in the same synchronous SQLite step** that records the outbox row, so a later write's `uver` never pairs with an earlier write's row (the hook race; no retry loop). `_ember_auth_user_sev(userId, target, kind, sev, source, pseq)` is created by the auth DDL (`refsDDL`) and written by the runtime (`recordSync`); `sev` stays NULL for profile rows (#235 fills it for sessions). The prune deletes a user's `user_sev` rows with its expired meta tombstone.
- **`runtime/src/auth-sync-out.ts`** (the sending side, pure SQL): `recordSync` (the row from the consistent read, never from the hook's argument), `auditUsers` (one page of an audit), `drainTargets` (per-target heads, each delivered on its own, never parked: a failing or slow target backs off up to the outbox's cap and holds only its own rows; one warning at `maxAttempts`).
- **`runtime/src/auth-inbox.ts`** (the app side, pure SQL): record and mark (`_ember_auth_inbox_hw` moves only with the insert, in the same transaction; a row it cannot order recorded to be reconciled), the newest-`uver` pick, the check and tombstones, the late-row reconcile, per-user backoff, stuck after 10, skip, the marks recorded with each bookmark and the audit a restore owes, prune.
- **`runtime/src/shard.ts`:** `authInbox` and `authInboxSkip` RPCs, the alarm turn (`authInboxTurn`, isolated from the rest of the alarm: a page of the owed audit first, then the due users, each in a transaction of its own, the app mutation run as a mutation job is), the alarm candidate `nextInboxAt` (the inbox's `MIN(next_at)` and the owed audit's `at`), the bookmarks' marks, the restore's owed audit, the maintenance prune, `status().authInbox`.

**Names.** §5.2's `userForSync` (a user's current state from its home, for a late row) is the runtime's `EmberAuthHook.appSync.row`, served by the Auth shard's `appSyncRow` RPC. The older `userForSync` RPC of the Auth DO is N = 1's loader for the outbox's journal recovery, unrelated. Model R's APP `sync` is `Shard.authInboxTurn` and `applyInboxRow`: `inboxPick`, then the app's `internal.users.sync`, then `inboxApplied`, in one transaction.
- **`runtime/src/admin-api.ts`** level 35, `POST auth/events/skip`; **`cli/src/auth-events.ts`**, `ember auth events skip <userId> --kind profile`.

**Arming by construction.** Every path that leaves a due row resets `nextInboxAt` (the cached candidate) and is followed by `armAlarm`: `authInbox` and `authInboxSkip` arm themselves; the restore's applied transaction owes the audit, and `restoreFinish` arms after it; every turn resets the candidate, and the alarm re-arms at its end (a failed row's `next_at` is in the candidate). The wiring is pinned in Node over `shard.ts`'s syntax tree (`packages/auth/test/app-sync/arm.test.ts`, review A m6): `armAlarm` reads and pushes `nextInboxAt`; `authInbox`, `authInboxSkip`, `authInboxTurn` and `oweInboxAudit` drop it; the two RPCs arm again. Its seeds (the candidate removed, a delivery that keeps the cached time, a delivery that does not arm) are each reported; round 1's manual seed (the candidate removed) also failed the three end-to-end workerd tests. The Node walk's seed "the inbox has no due time" is caught by the walk's alarm-candidate invariant. No test reads workerd's alarm state (#372).

**§8.5: no permanent sentinel.** When a late row's home answers "deleted, no meta left" (the meta tombstone pruned after 30 days), the inbox writes an ordinary tombstone at the row's `uver`, kept 30 days. A later late row still goes through the home (it is older than 7 days by definition), so it cannot resurrect the user; an operator's re-import after the 30 days syncs normally. Both pinned in `packages/auth/test/app-sync/app-sync.test.ts`.

**D-90: the restore audit's profile half.** The restore's applied transaction writes meta `auth_audit { marks, left, at, tries, after }`, and `left` = every Auth shard `0..N−1` with N from `cfg.auth.appSync.shards`, never from the marks' list (#386 A-M2): a source with no mark is asked from 0. The alarm asks each shard in `left` `appSyncAudit(target, mark, cursor)`: the shard re-sends, through its outbox, the current row of every user whose latest row to that target from that shard has `pseq > mark` (`_ember_auth_user_sev`), a user first sent after the restore point included; a deleted user is re-sent as a delete (`{ id }` and the tombstone's `uver`). A shard is cleared from `left` only once its last page answered, when its rows are queued (#382 M2); one that does not answer is retried with backoff from the stored mark and cursor.

- **The marks come with the bookmark (review A B2).** A delivery can reach the restored shard between its restart and `restoreFinish` and raise `_ember_auth_inbox_hw` past rows the restore lost. Reading the marks at the finish then asked from the raised mark, and a delete lost to the restore was never re-sent (the deleted user's live copy survived; the review's probe). Of the two fixes offered, the marks are captured with the data the restore installs: refusing deliveries until `restoreFinish` needs the shard to know a restore is under way, and the restored database cannot know it (only the System journal does). Every bookmark the shard records (`recordBookmark`: hourly, migration, `--mark`, `pre-restore`; the deploy boot's; `restore:`) first reads the inbox's marks, then takes the bookmark, so the marks are at or below those in its state (they only rise in one timeline). They are kept in `_ember_auth_bookmark_marks` and travel with the bookmark rows (`BookmarkRow.inbox`) through `restorePrepare`, the CLI and the System journal into `restoreFinish`, which owes the audit from the restored bookmark's marks; the `undo:` row gets the `pre-restore` row's marks. A bookmark with no marks (a raw bookmark, one taken before any delivery or by an older runtime) owes the audit from 0: every user each Auth shard sent here is re-sent. Workerd test (the probe and its control): the window case fails at 28ff7010 (`{ uver: 1, deleted: 0 }`) and passes now.
- **A second restore merges (m1).** An audit the restored state still owes is kept: an Auth shard it had left to ask is asked from the lower of its stored mark and the new one.
- **Pages (M2).** One page per call, `auditPage` users (default 200) in `pseq` order under a ceiling (the Auth shard's last outbox `seq` when the audit began, so the audit's own re-sends and later ordinary rows never come back in its pages), each page in its own transaction; one page per Auth shard per alarm turn. The cursor is stored on the app shard after the page answered, so a lost answer redoes that page (duplicates, dropped by the check). Workerd test: 7 users at a page of 3, the second page's answer lost once and retried from the same cursor.
- **A moved user** (a per-user `shard` function whose target changed) is re-sent to the old target with its current row (`to: target`): the old target's copy is refreshed, consistent with "a target change leaves a stale copy" (nit 4).

**Departures** (each in the PR body):
1. **The stuck report** is a field of the app shard's own `status()`, `authInbox { stuckProfileSync, stuck }`: the first 100 users by id and the exact count (review A m3), plus one `console.warn` per user as it becomes stuck, at most 10 per alarm turn and then one line for the rest (Q2, accepted). §15 row 29 placed it on the status page.
2. **`_ember_auth_skips`** (`userId, kind, event, uver, at, error`), an app-shard table revision 6 did not have, records each skip for 30 days; row 31 now lists it, with `_ember_auth_bookmark_marks` (B2). Both are `_ember_*`, so hidden as the others. **What a skip leaves (review A m2):** the answer names the skipped row's event. A stuck **delete** is skipped only with `--force` (else `needsForce`, exit 1): the user stays deleted in the sync state (the tombstone at its `uver`), so no older row, no reconcile and no audit re-send brings the profile back, while the app still holds the user's data, which the CLI says, with how to remove it (the operator's own cleanup on that app shard). A skipped **create** leaves the user not held (a tombstone at its `uver`), so the next row reaches the app as a create; a skipped **update** keeps the live copy; a row waiting to be reconciled is removed alone (it has no `uver`).
3. **Retry state on the inbox rows** (`attempts`, `next_at`, `failing_since`, `error`) instead of a separate table. A row recorded for a user backing off takes the user's `next_at`, so deliveries never pace a failing subscriber (Gitar on #395). A newer row still restarts the stuck count: §5.2 clears a report when a newer row supersedes it.
4. **A reconciled row** replaces the late row's content with the home's answer: "deleted" becomes a delete whose payload is `{ id }` (the home no longer has the user's fields), dated at the reconcile; an existing user becomes its current row, as `create` when the app shard never applied the user, else `update`.
5. **The event the app sees is the app shard's, not the row's.** Newest first can drop a user's `create` (superseded in the inbox, or lost to a restore, after which the audit re-sends the user as `update`). `inboxPick` therefore sends a non-delete row as `create` unless the shard holds a live copy (`_ember_auth_sync` not a tombstone), else as `update`, so an app's `users.sync` written for N = 1 sees N = 1's sequence. The walk's I10 pins it (a strict app: `create` only of a user it does not hold, `update` only of one it does), with a seed (the event as sent, caught at a new target), and the workerd restore test sees the audit's `update` of a user the restored shard lacks applied as `create`.
6. **A delete's tombstone is dated at the home's commit** (`min(at, now)`), not at the app shard's apply, so it expires with H's meta tombstone, and a re-import 30 days after the delete syncs on both. **Residual:** a tombstone written by a reconcile ("deleted, no meta") or by an audit-re-sent delete is dated when it was written, so an operator's re-import within the following 30 days is held back until it expires or the re-import's `uver` passes the tombstone's.
7. **Model R:** the model's APP `sync` maps to `Shard.authInboxTurn` and `applyInboxRow` (`inboxPick`, the app's `internal.users.sync`, `inboxApplied`); its session rows are #235's. The model does not have the event rewriting (departure 5), the late-row reconcile, or the 30-day tombstone expiry (its tombstone is permanent); the walk and the scenario tests cover those. The model's bounds are unchanged, and no `losses` or `vmsgs` were added (#379 B1).
8. **Both entry points carry `appSync`.** `emberAuthLazy` (the generated Worker's entry) forwards `[APP_SYNC]` to the full class and builds the same `EmberAuthHook.appSync` (`appSyncHook` in `shards/app-sync.ts`, shared with `emberAuth`). Without it, profile sync at N > 1 would have failed through the generated Worker. Found by `check:changed`'s `plugins` suite; `test/plugins/directory-outbox.test.ts` pins both hooks (and neither at N = 1), and runs the lazy entry's drain into its own app shard's inbox.
9. **No row without its `uver`, and none that blocks (review A B1).** At 28ff7010 the router's remote path (a write another Auth shard routed to the user's home, `profileSync.written`) called the hook without the consistent read; the outbox wrote N = 1's row (no `uver`, no `at`), which the app shard's `inboxRecord` could not insert, so the target's head was retried forever and every later row from that Auth shard to that app shard waited. The cause: the Auth class completes the hook's context itself (`sync` in `worker.ts`), so every caller gets `shard`; the runtime's outbox refuses, loudly, to write a row without it on an Auth shard at N > 1 (`_ember_auth_user_sev` exists): the journal row stays, and the alarm's recovery sends the user's current state after the grace (`record` throws there too). The defence: `inboxRecord` never refuses a row for its content. A row naming a user that it cannot order (no `uver`, no commit time, an unknown event) is recorded at `uver` `RECONCILE_UVER` dated 0, so it is picked first and reconciled through the user's home (a delete with no `uver` numbered past every row of the user there); a row naming no user is logged and passed over. Tests: real Better Auth's remote write at N = 2 syncs as the hook's own row (`test/plugins/directory-outbox.test.ts`, seeded: a hook context without the read is refused, and the change arrives only through the recovery); the refusal and its seed (no layout check: an N = 1 row) in workerd; a malformed row with another user's row behind it, in workerd and in Node (seeded with 28ff7010's record).
10. **A slow app shard (review A m5)** counts as a failed attempt after `sendTimeoutMs` (default 10 s): it backs off like a failing one, and the pass returns for the others. Its late answer is not waited for (a re-send at or below its mark is a duplicate there). `drain` at N > 1 reports the rows acknowledged and the sends failed (nit 1). `authInbox` refuses a `source` outside `0..N−1` (nit 2). `authInboxTurn` runs inside its own `try` (m4).

**Residual, #396 (review A M1; blocks lifting `testShards`).** An Auth shard's numbering or `uver` going backwards makes app shards drop its rows silently: new rows with a `seq` at or below an app shard's mark are acknowledged as duplicates and deleted at the source, and rows at or below the app's `_ember_auth_sync` `uver` are dropped, until the numbers pass the old ones; a delete in that window is lost (the profile stays). Two triggers: **a point-in-time restore of an Auth shard** (it rewinds `sqlite_sequence` and `_ember_auth_user_meta.uver`), and **an empty old-format outbox rebuilt by `ensureOutbox`** (`auth-outbox.ts`), whose AUTOINCREMENT restarts at 1. Neither exists at N = 1 (random keys, no version check). Not reachable today: `ember restore` targets app shards only, and N > 1 is test-only.

**c7's prerequisites (#332, review A m8).** Enabling N > 1 on a live N = 1 deployment must handle: shard 0's leftover N = 1-format outbox rows (pending, or `dead = 1`, which `drainTargets` ignores), which are now reconciled at the app shard (departure 9) but are c7's to drain or convert; and app shards that hold users synced at N = 1 with no `_ember_auth_sync` row, whose first N > 1 row is rewritten to `create` (departure 5) for a user the app already has.

**Out of scope, noted:** a per-user target change (an org move) leaves the old target with a stale copy, as at N = 1.

**The walk** (`packages/auth/test/app-sync/`, `bun run test:node:walk`; Node, `node:sqlite`, the real code of both sides, a virtual clock, every step scheduled explicitly). Invariants after every step: I1 (an app shard's `uver` never goes back), I2 (its copy is H's row at that `uver`), I6 and I6′ (a healthy user's rows are due; a completed turn leaves none due: no head-of-line across users), I7 (newest first), I8 (every due target is sent), the alarm candidate (a non-empty inbox has a due time), I10 (the app sees N = 1's events), and I9 at the end (convergence). Both homings (U on Auth shard 0 and on 1, V on the other). Pinned per homing:
- the tree of U's two updates and its delete with one lost acknowledgement: **7,173 orders**, its leaves enumerated and their counts pinned per prefix (#389 F1), plus a completeness test;
- a failing subscriber (U throws once, V updated on its own home): 182 orders, `{ applied 364, failed 182, reconciled 0, delivered 364, lostAcks 0 }`, V never held;
- two targets (U moves from `app:x` to `app:y`, one lost acknowledgement): 128 orders, `{ 218, 0, 0, 328, 82 }`;
- late rows (the clock jumps 8 days once): 576 orders, `{ 672, 0, 422, 1128, 0 }`.

Seeds, each walked to its first failing order and caught by the invariant it breaks (#376 A2, #385 m5):

| Seed | Caught by |
|---|---|
| the row and its `uver` read across a yield (no consistent read) | I2 |
| the inbox mark recorded apart from its rows (a crash between) | I9 |
| the apply takes the oldest row first | I7 |
| the event as sent, not as the app shard holds the user | I10 |
| the inbox has no due time | the alarm candidate |
| a backing-off user holds the others | I6′ |
| one head for every target | I8 |

The slowest `it` takes 1.07 s (a 9× margin on 10 s). Scenario tests (`app-sync.test.ts`, 25) cover the consistent read (misrouted, meta pruned), the payload equal to N = 1's `plainUser(withoutHidden(user))` with real Better Auth, late rows, §8.5, two sources (with seeds: no version check, tombstone not kept), stuck after the 10th failure without holding V, skip only when stuck, `drainTargets` with one target down 12 times while another flows, the audit's selection and pages, and review A's fixes (rows it cannot order, the owed marks, skips by event, the stuck cap, the send timeout); `arm.test.ts` (4) pins the alarm wiring. The workerd tests (`packages/runtime/test/auth-inbox.test.ts`, 12) run two Auth shards wrapped by the real outbox into real `Shard`s.

**Size.** 1,086 non-test lines added and 51 deleted (most of the deletions are `outboxDDL` and `plainUser` moved from `auth-outbox.ts` to `auth-sync-out.ts`), about 45 % over D-90's ≈ 750 for the profile half, reported to the manager. At review A it was 764 (757 before review round 1, of which the last 13 are the lazy entry's fix, departure 8; round 1 added 7). Review A's fixes added 431 and removed 120 (288 lines of code, 128 of comments, 15 blank): roughly B1 60, B2 70, M2 90, the skip by event with its CLI lines 100, the stuck cap 25, the send timeout and counts 25, the turn's isolation and the nits 20. The row's ≈ 820 covered both halves.
