# Worker-side JWT refresh: a signed refresh grant and an invalidation feed (#217 slice b)

> **Status:** design, not implemented (revision 1). Slice (b) of #217, part of epic #250 (Hyperscale 0). Slice (a) measured today's path (`docs/spikes/remote/auth-r7.md`, PR #286). Slice (c) (sharding the `Auth` DO) is out of scope. Until the slices in §10 land, contracts.md "Auth" describes the code; each slice updates it for what it ships. The new public surface is in §11 and needs the owner's approval before slice b3. Code is cited at `origin/main` a5841121; `BA:` is `better-auth@1.7.28/dist/`.

**Goal.** A signed-in client refreshes its 5-minute JWT without a call to the single `Auth` DO in steady state, so refresh throughput scales with Worker isolates (33,000/s for 10M clients) instead of stopping at ≈ 390/s. Revocation stays bounded and stated; `sensitive` stays exact.

## 0. Decisions

Manager's decisions (2026-12-06):

| # | Decision |
|---|---|
| D-b1 | **Option C: a signed refresh grant plus an invalidation feed.** Option A (the Worker signs; the DO checks liveness with a direct SQL read, like `lookupSession`) is C's fallback path, which every failed check takes. Option B (per-isolate liveness cache) and option D (sharded session index) are rejected; D belongs to slice (c). |
| D-b2 | **Opt-in:** `ember.refresh.mode: "worker"` in `auth.config.ts`, off by default (`"do"`). Flipping the default is a later slice outside this note. The `/token` wire contract is unchanged: it answers `{ token }` with the same status codes. The grant response header, request header and cookie are additive. |
| D-b3 | **`sensitive` stays exact:** every check still goes through `Auth.lookupSession`, and PLAN §9's 5-minute TTL text stays. PLAN §9 gains one sentence: *in `worker` mode a revoked session can be refreshed for at most the feed bound B (§3.5, default 11 s), and every token the Worker mints sets `iat` no later than the feed snapshot it checked, so `revokeSockets`' "issued before" rule still refuses it.* That sentence lands with slice b3, which ships the mode; this PR only adds a pointer to this note. |
| D-b4 | **`claims` in `worker` mode** must be a function of the session, user and member rows, or the app accepts staleness up to `reconfirmAfter` (default 24 h). This is a contract item (§2.3), with the cheap dev-time check of §2.5. |
| D-b5 | **The Cache API is an optimisation, never required for correctness.** Every cache miss, stale feed or thrown error falls back to the DO path. On `*.workers.dev` (no Cache API) client-carried grants still cost 0 DO calls per refresh; feed reads cost isolates / (A/2) instead of colos / (A/2) (§3.4). |

Design decisions this note makes (R = refresh):

| # | Decision |
|---|---|
| R1 | The grant is an HMAC token (`eg1.<gen>.<payload>.<mac>`) under a key derived from the auth secret generation `gen` (§2.1). It binds the session token by hash, and carries the JWT payload the DO signed, so the Worker never runs `claims` or loads Better Auth. |
| R2 | The DO reads the feed position **before** it reads the session (§2.2), and only ever answers a **safe head**: no row at or below it can still commit (§3.2). |
| R3 | The Worker accepts a feed snapshot only by its own age check on the DO timestamp it carries (`now − at ≤ A`), never by trusting a cache TTL. This makes the bound independent of the Cache API (§3.5). |
| R4 | Every row in a feed page carries a keyed hash, never a session or user id, and every page is MACed. Pages are pruned whole, so a page is complete or absent (§3.3). |
| R5 | Worker-minted `iat` = `floor((at − S) / 1000)` for the snapshot's `at`, and never below the grant's own `iat` (§5). |
| R6 | A boot that (re)installs the feed triggers starts a new **feed epoch**; grants and cached pages of another epoch are ignored (§3.2). This covers rollbacks that dropped triggers. |

## 1. Today

`GET <basePath>/token` with `Authorization: Bearer <session token>` (the RN client, `packages/react-native/src/auth.ts:315-331`, and the examples, `examples/files-auth-jobs/web/src/auth.ts`) or with the session cookie:

1. **Worker** (`packages/auth/src/worker.ts:707-722`; the lazy path does the same without Better Auth, `lazy.ts:217-253`): `/jwks` from the verifier's cache, the Turnstile gate, the password plan (none for `/token`), then `stub.handle()`. The Worker checks nothing about the session.
2. **Auth DO** `handle` → `strictSessionRequest` forces `disableCookieCache=true` on `/token` and `/get-session` (`options.ts:134-151`), so a JWT is never minted from the cookie cache (`options.ts:161-163`).
3. Better Auth's `/token` (`BA:plugins/jwt/index.mjs:141-158`) runs `sessionMiddleware`: the bearer plugin turns the token into a signed cookie (`BA:plugins/bearer/index.mjs:34-38`), `findSession` reads the session and user (`BA:api/routes/session.mjs:155`), once per `updateAge` (1 day, `BA:context/create-context.mjs:147`) it slides `expiresAt` with a write (`session.mjs:183-213`), and on every answer it re-sets the `session_data` cookie cache (`session.mjs:224`).
4. `getJwtToken` (`BA:plugins/jwt/sign.mjs:123-132`): `definePayload` builds `sid`, `email`, `name`, `emailVerified`, `org` and the app's `ember.claims(session)` (`options.ts:213-232`); `resolveSigningKey` runs on **every** refresh: `findMany(jwks)`, XChaCha20-Poly1305 decryption under SHA-256 of the secret (`BA:crypto/index.mjs:30-58`), `importJWK` (`sign.mjs:24-79`); then EdDSA signing (`sign.mjs:112-121`).

| Measure (auth-r7, 2026-12-06, limiter off) | Value |
|---|---|
| Refresh ceiling of the one `Auth` DO | **≈ 390/s** (flat from c = 50 to c = 100 while p50 doubles) |
| Auth DO CPU per refresh | 1.4–1.6 ms p50, 1.9 ms mean (one sampled minute); p99 7–15 ms |
| Rows per refresh | 3 read, 0 written |
| Worker CPU per refresh | 0.6 ms p50 |
| `sensitive` checks (`Auth.lookupSession`, direct SQL, `worker.ts:507-529`) | ≥ 1,200/s unsaturated, 0.15–0.21 ms DO CPU |
| Target: 10M clients at a 5-minute TTL | ≈ 33,000/s, about 85× the ceiling |

TTLs: JWT 5 min (`options.ts:18`); cookie cache 300 s (`options.ts:19`); Worker JWKS 15 min (`verify-core.ts:180`), refetched on an unknown `kid` with a 30 s cooldown (`verify-core.ts:282-297`); `/jwks` served by the Worker at ≤ 60 s age (`verify-core.ts:421-426`); retired keys published for 30 days (`BA:plugins/jwt/index.mjs:124-129`). The Worker already verifies JWTs and the signed cookie cache on its own; opaque tokens and every `sensitive` check go to `Auth.lookupSession` (`verify-core.ts:306-311,353-364`).

Crypto cost in workerd (proposal micro-benchmark, 2,000 warm ops, laptop): full EdDSA JWT mint 12.5–13 µs; HMAC-SHA256 verify ≈ 1 µs; grant check + mint 13.5 µs; private Ed25519 `importKey` 12 µs (once per isolate). The Worker path adds ≈ 15 µs to the 0.6 ms a refresh already costs there. Keep EdDSA.

## 2. The grant

### 2.1 Format and keys

`eg1.<gen>.<payload>.<mac>`, all base64url without padding:

- `gen`: the auth secret generation that keys the MAC: 0 for `EMBER_AUTH_SECRET`, `n` for `EMBER_AUTH_SECRET_R<n>` (`settings.ts:43-54`). The newest generation signs; every generation present verifies; an unknown `gen` is a fallback (§2.3), never an error.
- `mac` = HMAC-SHA256(`Kg`, `"eg1." + gen + "." + payload`), where `Kg` = HKDF-SHA256(ikm = secret of generation `gen`, salt = `"ember"`, info = `"ember/refresh-grant/v1/" + project`). `Kc` (cache keys) and `Kf` (feed hashes and page MACs) use the infos `ember/refresh-cache/v1/…` and `ember/refresh-feed/v1/…`, always from the newest generation. Keys are derived once per isolate and per generation set.
- `payload` = UTF-8 JSON:

| Field | Meaning |
|---|---|
| `v` | 1 |
| `sid`, `sub` | session id and user id |
| `th` | first 16 bytes of SHA-256 of the raw 32-character session token (the part before any `.` signature) |
| `ep` | feed epoch (§3.2) |
| `seq` | feed position at which liveness and claims were last established |
| `iat` | `iat` (seconds) of the last token minted from this grant; Worker mints never go below it |
| `exp` | session `expiresAt`, ms |
| `slide` | DO time (ms) at which the DO would next slide the session; 0 = never on a GET (`dontRememberMe`, `disableSessionRefresh`, `deferSessionRefresh`) |
| `conf` | DO time (ms) of the last DO confirmation; never moved by the Worker |
| `p` | the JWT payload the DO signed, minus registered claims (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) |

A grant is ≈ 500 bytes with Ember's default claims. It is not a credential: without the session token it is useless (`th`), and it holds nothing the JWT does not already hold. It is not encrypted.

### 2.2 Issuing (the DO path)

In `worker` mode every refresh that the Worker cannot serve goes to the DO exactly as today, plus one RPC option: `stub.handle(request, plan, { refresh: true })`. With it, the Auth DO:

1. reads the **safe head** `h0` and its clock `at0` synchronously, **before** Better Auth runs (R2). A revocation that commits after `h0` but before the session read makes the read fail (401, no grant); one that commits after the session read has a row above `h0`.
2. runs `/token` unchanged (hooks, slide, cookie cache, rate limiter, all as today);
3. on a 200 that came from a session row (not an API key: those have no row, `worker.ts:558-571`), adds the internal header `x-ember-refresh: {"ep","seq":h0,"exp","slide","conf":at0}`. `slide` = `expiresAt − expiresIn + updateAge` (`session.mjs:183`) when that is in the future, else 0: an answer that was due to slide and did not will never slide from a GET.

The Worker strips `x-ember-refresh` (always, also when it did not ask), decodes the JWT the DO returned (it came over the binding, so it is trusted), and builds the grant with `iat` = the JWT's `iat`. An older DO ignores the extra RPC argument and sends no header: the Worker then issues no grant. An older Worker never asks, so the header never reaches a client.

The grant is issued only from the DO's answer, which leaves the DO only after its writes are durable (output gate). The model check makes this an explicit step (§8, seeded bug 3).

### 2.3 Refreshing in the Worker

A `/token` request (GET, after the Turnstile gate, in `worker` mode, with a static issuer) is served by the Worker when **every** check below holds, in this order (cheapest first). The first failure sends the request down the DO path of §2.2 and counts the reason (`RefreshFallbackReason`, §11):

1. **Token.** A session token is present: bearer (raw or signed `<token>.<sig>`, URL-decoded like the bearer plugin) or the session cookie. A signed form must verify under the secret; a raw bearer is refused when the app's bearer plugin has `requireSignature`. Else `no-token`.
2. **Grant.** One grant from, in order: the `x-ember-grant` header, the grant cookie, the colo cache entry `Kc(token)` (§2.4). Else `no-grant`.
3. **MAC** valid for its `gen`, `v` = 1, JSON well formed. Else `bad-grant`.
4. **Binding.** `th` = SHA-256(raw token)[0..16]. Else `token-mismatch`.
5. **Session time.** `exp > now`, and `slide` = 0 or `slide > now`. Else `expired` or `slide-due`.
6. **Reconfirm.** `now − conf ≤ reconfirmAfter`. Else `reconfirm`.
7. **Feed snapshot** P (§3.4): same epoch as the grant; `−S ≤ now − P.at ≤ A`; `P.floor ≤ seq ≤ P.head`. Else `feed-stale`, `feed-epoch` or `feed-floor` (also for a `seq` above the head: the next snapshot fixes it).
8. **Invalidations.** No row in `(seq, P.head]` for `Kf("s:" + sid)`, `Kf("u:" + sub)`. Else `invalidated`.
9. **`iat`.** `iat' = floor((P.at − S) / 1000) ≥ grant.iat` (R5). Else `iat-behind` (the next snapshot fixes it).
10. **Key.** A cached signing key, valid by §4.2. Else `no-key` (the key fetch runs single-flight; this request takes the DO path).

Then the Worker mints the JWT (§4.4) with `iat'`, `exp = iat' + jwtTtl`, and returns the new grant `{…grant, seq: P.head, iat: iat'}`. Sliding `seq` is sound by induction: liveness and claims held at `seq`, every change to them writes a row (§3.1), and none was found up to `P.head`. `conf` does not slide, so a session meets the DO at least every `reconfirmAfter`, and at every slide (once per `updateAge`): about one DO call per session per day.

**The `claims` contract (D-b4).** In `worker` mode the payload rides in the grant, so a claim that depends on anything other than the session, user and member rows (time, another table, a fetch, the team tables) can be up to `reconfirmAfter` stale. A claim name that is a registered JWT claim (`iat`, `exp`, …) is dropped from the grant: today it would override Better Auth's `iat` (`sign.mjs:123-132` spreads the payload over `iat`), which would break §5.

### 2.4 Transports

| Client | Gets the grant | Sends it |
|---|---|---|
| Bearer (RN, the examples' web client, new SDKs) | response header `set-auth-grant` on every 200 of `/token` (DO or Worker path), added to `Access-Control-Expose-Headers` | request header `x-ember-grant` |
| Cookie (browser on the app's origin) | `Set-Cookie: <prefix>.session_grant` (`__Secure-` when the session cookie has it), `HttpOnly; SameSite=Lax; Path=<basePath>`, `Max-Age` up to the session's expiry; not set when the grant exceeds 3,800 bytes | automatically |
| Unchanged clients (older SDKs, any client that ignores the header) | the Worker puts the grant in `caches.default` under `https://<host>/__ember/auth/grant/<instance>/<b64url Kc(token)>`, `max-age` = min(`reconfirmAfter`, session expiry) | nothing: the Worker looks it up |

The cache key is keyed by `Kc`, so it neither reveals nor confirms a token; the grant's own MAC stops another Worker on the zone from planting one. The Worker re-puts a cached grant only when its `seq` is in the older half of the feed's retention, not on every refresh. A cross-origin bearer web client needs the app's CORS to allow `x-ember-grant` (Ember sets no CORS on `/api/auth/*` today).

The Worker path never sets `session_data`. Today every `/token` answer re-sets it (`session.mjs:224`); in `worker` mode only DO answers do, so the cookie cache of a client that refreshes through the Worker ages out after `cookieCacheMaxAge`. Ember function calls carry JWTs and are unaffected; a cookie-authenticated HTTP request (`verifyRequest` without a bearer) then costs one `lookupSession`, the existing `sessionCheck` allowlist entry. Re-signing `session_data` in the Worker is §13 Q5.

### 2.5 Dev-time `claims` check

On every DO renewal in `worker` mode, if the request carried a grant that verifies, whose epoch is current and whose `seq` is still in the feed, and no `s:`/`u:` row for it exists above its `seq`, the Worker compares the grant's `p` with the payload the DO just signed. A difference means `claims` read something the triggers do not cover. Under `ember dev` it logs a warning naming the changed claim names; in production it increments a counter (`claimsDrift`, §11) and logs once per isolate. Cost: one JSON comparison per DO renewal, which already happens; no extra DO work. It catches a violation only when a reconfirmation or slide happens to run, which is why it is a check and not a guarantee.

## 3. The feed

### 3.1 Table, triggers, completeness

`_ember_auth_invalidations(seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL)` in the Auth DO, written by SQLite triggers in the same transaction as the change, the pattern of the user journal (`ddl.ts:293-319`), installed by the boot only in `worker` mode and dropped otherwise (`worker.ts:365-369`'s mechanism, extended to the feed DDL). Triggers fire for every writer, including FK cascades and `deleteMany`, so no endpoint list has to stay in sync.

| Trigger | Row |
|---|---|
| `session` AFTER DELETE | `s:<OLD.id>` |
| `session` AFTER UPDATE WHEN any column other than `expiresAt` and `updatedAt` differs (`OLD.c IS NOT NEW.c`, column list generated from `tableSpecs`), **or** `NEW.expiresAt < OLD.expiresAt` | `s:<NEW.id>` |
| `user` AFTER UPDATE, AFTER DELETE | `u:<id>` |
| `member` AFTER INSERT, UPDATE, DELETE (with the organization plugin) | `u:<userId>`; an update that moves `userId` writes both |
| `jwks` AFTER UPDATE, AFTER DELETE | `k:<id>` (§4.3) |

A session slide (only `expiresAt` grows and `updatedAt` changes) writes nothing. Session INSERT writes nothing: a new session has no grant.

Completeness by writer (Better Auth 1.7.28 and Ember):

| Writer | Change | Row(s) |
|---|---|---|
| `/sign-out`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions` | session DELETE | `s:` |
| `/change-password` with `revokeOtherSessions` (`BA:api/routes/update-user.mjs:174`), `/reset-password` with `revokeSessionsOnPasswordReset` (`BA:utils/password.mjs:34`) | session DELETE (+ account UPDATE, not a claim) | `s:` |
| `/update-user`, `/change-email`, `/verify-email` | user UPDATE (`name`, `email`, `emailVerified`, extra fields) | `u:` |
| `/delete-user` (`update-user.mjs:231-233`), admin `remove-user` | user DELETE, then `deleteUserSessions`; members cascade | `u:`, `s:` per session |
| admin `ban-user` (`BA:plugins/admin/routes.mjs:551`), `set-user-password`, `set-role`, `update-user` with `banned` | user UPDATE, `deleteUserSessions` | `u:`, `s:` |
| admin `revoke-user-session(s)` | session DELETE | `s:` |
| admin `impersonate-user` / `stop-impersonating` (`routes.mjs:607,656`) | session INSERT / DELETE | — / `s:` |
| organization `set-active` (`adapter.mjs:405`), `set-active-team` (`:585`), `/update-session` | session UPDATE of a claim column | `s:` |
| organization member add, remove, leave, role update, invitation accept; organization delete (cascade) | member INSERT / UPDATE / DELETE | `u:` |
| SCIM (`@better-auth/scim`) | user, account, member writes through the adapter | `u:` (and `s:` on user delete) |
| Ember `adminRevoke` (`admin.ts:108-110`, `deleteMany`) | session DELETE | `s:` |
| `importUsers` / `importAuthTables` | INSERT of new ids only (existing ids skipped) | — |
| #235's future auth commands | through the adapter | as above |
| Better Auth's expired-session delete on read (`session.mjs:156-163`) | session DELETE | `s:` (harmless) |
| `Shard.revokeSockets` | no Auth DO write | — (§5) |
| API-key enable, disable, delete | no grant is ever issued for a key (§2.2) | — |

An organization removal behaves as today: Better Auth clears `activeOrganizationId` only when you leave yourself (`BA:plugins/organization/routes/crud-members.mjs:221`); the `u:` row sends the next refresh to the DO, which mints the same `org` claim the DO path mints today.

### 3.2 Safe head and epoch

**Safe head.** A row allocated inside a storage transaction that is still open (an adapter transaction that awaits I/O, which opens the input gate) could commit with a `seq` lower than rows a page already served. Ember owns the adapter's transaction function (`sqlStorageExecutor(..., (fn) => ctx.storage.transaction(...))`, `worker.ts:281`); it records `max(seq)` when the outermost transaction opens. The safe head is `max(seq)` when no transaction is open, else the value recorded at the oldest open one. Feed pages, `x-ember-refresh` and `signingKey()` answer only safe heads. Slice b2's workerd test decides whether the platform can interleave at all; the rule stays either way (cost: one integer).

**Epoch.** `_ember_auth_meta('feed_epoch')`, 16 random bytes, regenerated in the same transaction whenever the boot (re)creates the feed triggers (first install, re-enable after `"do"`, a table rebuild that dropped them, a rollback that lost them). Writes made while triggers were missing are unknown, so every grant and cached page of the previous epoch is ignored. Any restore of the Auth DO's storage must also regenerate it (Ember has no Auth DO restore today).

### 3.3 Retention and pages

- **Pages** of 4,096 sequence numbers: page `n` holds `seq ∈ [4096n, 4096(n+1))`. A page is **closed** when the safe head has passed its end, else **open**.
- **Rows on the wire** are `(seq − 4096n as u16, Kf(k)[0..12])`, 14 bytes; the DO keeps the hashed form of recent pages in memory (closed pages are immutable; the open page appends rows past its last read), so a page read costs no hashing. Pages carry no ids: a cached page reveals nothing about who changed.
- **A page response** is `{ ep, n, closed, head, at, floor, rows, mac }`, `mac` = HMAC(`Kf`, all other fields); `head` is the safe head and `at` the DO clock at the read, both for the whole response.
- **Prune by whole page** (R4): the DO alarm deletes every closed page whose newest row is older than `feedRetention` (default 1 h), and an AFTER INSERT trigger on the table deletes whole pages beyond the newest 64 (262,144 rows). `floor` is the first `seq` of the oldest retained page. A page is complete or absent, so a closed page cached before a prune is still exact.
- **RPC:** `Auth.invalidations({ from })` returns pages `from`, `from + 1`, … up to 8 pages or the open one, whichever comes first.

Why 1 h and not the proposal's 6 h: `seq` slides on every Worker refresh, so retention matters only for clients idle longer than it, and each of those pays one DO call (as they would pay for their first JWT anyway). At 10M users and 1M session ends per day (≈ 12/s), 1 h holds ≈ 43,000 rows: 11 pages, ≈ 600 KB on the wire and ≈ 4 MB per isolate as a `Map<hash, maxSeq>`.

### 3.4 Caching tiers

1. **Isolate:** the newest open-page response and the closed pages it has needed, as one index. Refreshed when `now − P.at > A/2`: in the background with `ctx.waitUntil` when the runtime passes `ctx` to `auth.fetch` (§11), inline otherwise. Single-flight with the verifier's pattern: a request never awaits another request's promise, only plain values published by the fetch (`verify-core.ts:170-176`).
2. **Colo:** `caches.default`, keys `https://<host>/__ember/auth/feed/<instance>/<ep>/<n>`, where `<instance>` is the Auth DO id. Closed pages `max-age` = retention; the open page `max-age` = A/2. Every page's MAC and epoch are checked on read; a bad one is ignored and the tier is skipped.
3. **DO:** `Auth.invalidations`, a memory read.

DO load: custom domain ≈ active colos / (A/2) ≈ 66/s at 330 colos, plus closed pages once per colo; `*.workers.dev` (no Cache API) ≈ isolates / (A/2), plus closed pages once per isolate. At 33,000 refreshes/s on `workers.dev` with a few thousand isolates that approaches the DO's request ceiling, so the 33k/s proof uses a custom domain (§12).

### 3.5 The bound

Let a revocation commit at DO time `c` with row `seq_r`. A snapshot P served after `c` contains `seq_r` (its head is the safe head after the commit). A snapshot that does not contain it was served at `P.at ≤ c`. The Worker uses P only while `now_W − P.at ≤ A`, and the Worker's clock trails the DO's by at most `S`. So the last Worker mint for that session happens at DO time ≤ `c + A + S`:

**B = A + S** = 10 s + 1 s = **11 s** by default (`feedMaxAge` = A, configurable from 2 to 60 s; `S` = 1 s, fixed). It holds whatever the Cache API does, because the age check is the Worker's own. Expiry is exact (check 5). JWTs already minted live ≤ `jwtTtl`, as today. Claims staleness has the same bound B for the session, user and member rows, and `reconfirmAfter` for anything else.

`S` is a platform assumption: Cloudflare machines keep clocks within NTP accuracy, well under 1 s. A Worker clock more than `S` behind a snapshot's `at` (check 7's lower bound) treats it as unusable.

### 3.6 Fail closed

Every condition below means **the DO path** for that request, which is today's cost, never a refusal and never a token without the checks:

- no snapshot within age, epoch mismatch, `seq` below `floor` or above `head`, MAC mismatch on a page or a grant, a page fetch that throws or times out (250 ms per tier);
- no signing key, a key fetch that fails, an `importKey` that throws;
- any exception in the Worker path (caught; counted as `error`);
- the static settings do not say `worker` (older CLI, divergence detected by `lazy.ts`), or no static issuer.

A request that fails a check is never retried in the Worker: one DO call, as today.

## 4. Signing in the Worker

### 4.1 Key handoff

`Auth.signingKey()` returns `{ kid, alg, jwk, seq, at }`: the newest live key, decrypted in the DO with Better Auth's own `symmetricDecrypt` (`sign.mjs:70-73`, so Ember never re-implements the `$ba$<v>$` envelope), minted first if none exists (as `resolveSigningKey` does), with `seq` = the safe head read before the key read. The Worker imports `jwk` as a non-extractable `CryptoKey` (`["sign"]`) and drops the JSON.

### 4.2 Isolate cache

A key is used while all hold: fetched less than K = 10 min ago (Worker clock); no `k:<kid>` row above the key's `seq` in the current snapshot; the snapshot's epoch is the key's. Otherwise it is dropped and refetched single-flight; requests meanwhile take the DO path. Cost: one `signingKey` RPC per isolate per 10 minutes.

### 4.3 Rotation and emergency rotation

- **Rotation** (`ember keys rotate --jwt`, `rotateJwks`, `worker.ts:377-391`) sets `expiresAt` on the live keys, which writes `k:<kid>` rows, and mints a new key. Isolates stop signing with the old key within B (not K). Tokens they signed keep verifying: the old key stays published for 30 days, and verifiers fetch an unknown `kid` (cooldown 30 s), as they already do after a rotation today.
- **Emergency rotation** (`--emergency`, §11) also deletes the retired key rows, so `/jwks` stops publishing them, and is meant for a leaked key. No Worker signs with it after B. Verifiers drop it at their next JWKS refresh (≤ 15 min, or 60 s for `/jwks` readers), as for any key removal today; making verifiers read `k:` rows is §13 Q4.

### 4.4 Parity with `getJwtToken`

The Worker builds what `sign.mjs:112-132` builds: protected header `{ alg, kid }` (no `typ`); payload `{ iat, ...p, sub }`; `exp = iat + jwtTtl`; `iss` and `aud` = the static issuer (`settings.ts:19-22,174`). `worker` mode needs a static issuer (`EMBER_AUTH_URL`, which `ember deploy` always sets, or `baseURL`); without one the Worker path is off (fallback `no-issuer`, logged once). `jwtTtl` comes from the static settings (§11), parsed with Better Auth's `toExpJWT` rules. Slice b1's differential test holds the two minters equal modulo `iat`/`exp`.

### 4.5 Threat model

- **The trust boundary does not move.** The DO class and the Worker are one script with one env. The Worker already holds `EMBER_AUTH_SECRET`, which decrypts the key and signs the cookie cache it accepts as identity (`settings.ts:182`), and any code in the Worker can already mint arbitrary JWTs through `AuthRpc.api("signJWT")` (`worker.ts:100-105`). Another Worker that binds the `Auth` namespace can call `signingKey()` exactly as it can call `api("signJWT")` today.
- **New exposure:** the private key lives in every Worker isolate's memory instead of one DO's. Non-extractable import stops JavaScript from exporting it; the RPC answer is dropped after import. A memory-disclosure bug in the runtime would expose it; emergency rotation bounds the damage to B for new mints.
- **Forged or replayed grants.** Forging needs `Kg`. A replayed grant without its session token fails check 4. A stolen token **with** its grant refreshes until the session ends, exactly what a stolen token does today through the DO; ending the session stops it within B.
- **Cache poisoning.** Every cached object (grant, page) is MACed under a key derived from the secret; a planted or altered entry is ignored. A stale but authentic entry is caught by the age check (pages) or by the feed check (grants).
- **Forged requests cost nothing.** A bad grant costs ≈ 1 µs of HMAC and goes to the DO path, which is today's exempt `/token` (`options.ts:79`): no regression for the rate limiter, which never sees Worker refreshes.

## 5. The `iat` rule

`Shard.revokeSockets(shard, match, { forMs })` refuses, for `forMs` (default 10 min), every token of the identity with `iat × 1000 ≤ r.at`, where `r.at` is the **shard's** clock at the revocation (`packages/runtime/src/shard.ts:4776-4799`, contracts.md "Auth": "Server-side revocation"). An app's session-end hook (Better Auth `databaseHooks.session.delete.after`, the dashboard's revoke) calls it after the Auth DO's write.

**Claim.** In `worker` mode, every token minted after a session-end commit `c` is refused by every shard that recorded the hook's revocation, for `forMs ≥ jwtTtl`.

**Proof.**

1. *DO path:* a mint after `c` reads the session and gets 401. (Unchanged.)
2. *Worker path:* the mint used a snapshot P without `seq_r` (otherwise check 8 fails), so `P.at ≤ c` (§3.5).
3. The Worker sets `iat' = floor((P.at − S)/1000)`, so `iat' × 1000 ≤ P.at − S ≤ c − S`.
4. The hook's RPC leaves the DO only after the commit is durable (output gate), so on the DO's clock `r.at` is taken after `c`; with shard and DO clocks within `S`, `r.at ≥ c − S ≥ iat' × 1000`. The shard refuses the token.
5. The token's `exp = iat' + jwtTtl ≤ (c + jwtTtl)/1000`, and the revocation is remembered until `r.at + forMs`. With `forMs ≥ jwtTtl` it outlives the token. (Default 10 min ≥ 5 min; an app with `jwtTtl > forMs` is exposed today too.)

**The seeded bug** "`iat` from the Worker clock" (§8, bug 2) breaks step 3: a Worker mint in `(c, c + B]` gets `iat > r.at` and passes the shard.

**Liveness: new sessions are not caught.** A `{ subject }` revocation also refuses the user's **new** sessions' tokens issued before `r.at`. A new session's first grant comes from the DO with the DO JWT's `iat`, which is after `r.at`; check 9 keeps every Worker `iat` at or above the grant's, so its tokens stay after `r.at` (seeded bug 10). A snapshot older than the grant waits for the next one (≤ A/2).

Cost of R5: Worker tokens are born up to A + S ≈ 11 s old, so they live ≈ 4 min 49 s. The RN client refreshes 30 s before `exp` (`auth.ts:295`); nothing else changes.

## 6. Failure analysis

| Failure | Effect | Why safe |
|---|---|---|
| **Auth DO down or overloaded** | Worker refreshes continue while snapshots are younger than A, then every refresh takes the DO path and fails as it fails today. Sessions that cannot be checked get no token after B. | No mint without a snapshot younger than A. |
| **Feed fetch fails, colo cache empty or stale** | Isolate refetches from the DO; past A, DO path. | §3.6. Stale pages are caught by their own `at`. |
| **Cache poisoned** (another Worker on the zone) | Entry ignored (MAC). | §4.5. |
| **Clock skew** Worker vs DO ≤ S | Bound B = A + S; `iat` margin S. Skew > S: a Worker clock behind by more than S sees snapshots "from the future" and refuses them (check 7); a clock ahead only makes snapshots look older (more DO calls). | §3.5, §5. Shard vs DO skew > S would weaken §5 step 4 by the excess. |
| **Grant replayed** with its stolen session token | Refreshes until the session ends, then ≤ B. | As a stolen session token today. |
| **Grant replayed** without the token, or with another token | `token-mismatch`, DO path, 401. | Check 4. |
| **Old grant replayed** after a revocation (its `seq` below the revocation's row) | `invalidated` or `feed-floor`. | Check 7–8. |
| **DO crashes mid-renewal** | No answer, no grant; a slide that did not commit is redone next time. | Grants only from answers (output gate). |
| **Secret rotation** (`--auth-secret`, new `R<n>`) | New grants signed with `R<n>`; old grants verify while their generation is still in the env. A generation removed from the env makes its grants `bad-grant` (DO path, once). Feed and cache keys change with the newest generation: cached pages and grants under the old key are ignored; isolates refetch. | §2.1. Cookie sessions end at `--auth-secret` as today; their grants go with them. |
| **JWT key rotation**, emergency or not | §4.3. | Within B. |
| **Mode turned off** (`"do"`) | Boot drops the triggers; Worker ignores grants; stale grant cookies are ignored until they expire. | Today's path. |
| **Mode turned on again** | Boot reinstalls triggers with a new epoch: every earlier grant goes to the DO once. | R6. |
| **Rollback to an older release with the mode on** | Older Worker code ignores grants (DO path). An older DO keeps the triggers if it does not rebuild the tables, so the feed stays complete; the 64-page trigger caps its growth although the older code never prunes. Roll forward: same epoch, still complete. If the older release rebuilt a table (dropping triggers), roll-forward reinstalls them with a new epoch. | R4, R6. |
| **Mixed versions** in a gradual deployment | Newer Worker + older DO: no `x-ember-refresh` (no grant), `invalidations`/`signingKey` throw (fallback). Older Worker + newer DO: the Worker never passes `{ refresh: true }`, so no internal header is produced. | §2.2. |
| **Static settings diverge** (`lazy.ts` detects the config changed at runtime) | That isolate switches to the runtime values; a mode only one side has is treated as `"do"`. | §3.6. |

### 6.1 Older clients and existing deployments (settled)

- **Existing deployment turns the mode on:** no grants exist yet. Each client's next refresh takes the DO path (today's), which issues a grant; from the one after, the Worker serves it. The switch needs no migration and no client release.
- **Browsers on the app's origin** (cookie transport) benefit at once: the grant cookie is set and sent by the browser.
- **Older bearer SDKs** ignore `set-auth-grant`. On a custom domain the colo-cached grant serves them (one DO call per client per half-retention, ≈ 30 min, instead of per refresh, ≈ 4.5 min). On `*.workers.dev` they keep today's cost (one DO call per refresh). They never break: the wire contract is unchanged.
- **New SDKs against an older server** send `x-ember-grant` to a server that ignores it. No effect.
- **Satellites (`remoteAuth`)**: unchanged. They verify the origin's JWTs against its JWKS (`remote.ts:39-60`); Worker-minted tokens are signed by the same keys, published in the same `/jwks`.

## 7. Invariants

| # | Invariant |
|---|---|
| I1 | **Revocation bound.** No token is minted for a session at DO time later than `c + B`, where `c` is the commit of its `s:` row (delete, claim change, expiry shortened) or of a `u:` row of its user. |
| I2 | **Claims bound.** Every minted token's claims equal the claims computed from the session, user and member rows at some DO time ≥ mint − B (or ≥ mint − `reconfirmAfter` for claims outside them). |
| I3 | **`revokeSockets`.** Every token minted after a session-end commit has `iat × 1000 ≤ r.at` for every revocation its hook recorded (§5). |
| I4 | **Expiry.** No token is minted at or after the session's `expiresAt` (as of the grant, or shorter: then I1 applies). |
| I5 | **Binding.** No Worker mint without the session token whose hash the grant holds. |
| I6 | **Provenance.** Every accepted grant was built from a durable DO answer, or derived by Worker refreshes from one, under a current secret generation and the current epoch. |
| I7 | **Keys.** No Worker signs with key `k` later than `c_k + B`, where `c_k` commits its `k:` row. |
| I8 | **Feed completeness.** For every page a Worker uses, all rows with `seq ≤ head` that will ever commit are in it, or the page is absent; a page is never partial. |
| I9 | **Monotone `iat`.** Worker `iat` ≥ the grant's `iat`; tokens of a session created after a revocation are not refused by it. |
| I10 | **Fail closed.** Every failed check ends at the DO path; no check failure produces a token or a 401 by itself. |
| I11 | **Wire compatibility.** `/token`'s status codes and body are those of the DO path for the same session state. |

## 8. Model check

An explicit-state model checker in `packages/auth/test/refresh-model/`, landing in slice b2 (before the Worker path it checks), Node, pure state machines, like catalog.md §12.1 and e2ee's `review2` property test. It models the protocol, not the code; slice b3 adds a conformance test that replays the model's interesting traces against the implementation with fake clock, cache and DO faults.

**Actors.** The Auth DO (sessions, user, members-as-claims-version, the feed rows, the safe head with at most one open transaction, the epoch, keys, the clock); two Worker isolates (snapshot, key cache, in-flight fetch); one colo cache (any page or grant ever served, plus forged entries); one client holding every grant ever issued to it (replay is free); one attacker holding a stolen token on some runs; one shard (revocations with its own clock).

**Steps.** A DO transaction (sign-in, sign-out, user update, member change, org switch, slide, shortened expiry, key rotation, emergency rotation, trigger reinstall); opening and committing a transaction separately (rows allocated inside); a DO answer (page, `signingKey`, `/token`), with the safe-head read and the session read as **separate steps** of `/token`; one RPC delivery; a cache put, get, eviction or poisoning; a Worker refresh (all checks of §2.3 in one step: the Worker is synchronous between awaits); a hook's `revokeSockets` delivery; a clock tick. Faults: DO crash (open transaction lost), RPC failure, cache miss, skew within ±S per actor (a constant chosen per run), rollback (triggers dropped, then reinstalled).

**Checker.** Breadth-first search over canonical states (isolates symmetric, grant sets sorted), time abstracted to integer ticks with A = 2, S = 1, B = 3, `reconfirmAfter` = 6, `jwtTtl` = 4, `forMs` = 8. Bounds: 1 user, 2 sessions, 2 isolates, 1 colo, 1 shard, ≤ 2 keys, page size 2, retention 2 pages, ≤ 6 DO writes, clock ≤ 12 ticks. Safety: I1–I8 and I10 in every state. Liveness, on the fault-free suffix: a live session's refresh is eventually served by the Worker with no DO call (progress), and I9. Run time target: under 2 minutes for the full pass in CI.

**Seeded bugs.** Each must produce a counterexample within 30 s; one that does not means the model is too weak, and the run fails:

1. a feed check that skips `u:<sub>` (I2 on a user update; I1 on a user delete);
2. `iat` taken from the Worker clock (I3);
3. a grant issued from a DO answer produced before its commit, with a crash in between (I6, then I1);
4. a stale feed treated as fresh: the age check removed, or done on the cache's TTL (I1);
5. a key cache that ignores the `k:` entry of an emergency rotation (I7);
6. the safe head read after the session read in `/token` (I1);
7. a safe head that ignores the open transaction (I8, then I1);
8. a prune that deletes rows inside a page, with a cached page kept (I8);
9. a page or a cached grant accepted without its MAC (I5, I1);
10. a Worker `iat` allowed below the grant's (I9: a new session's token refused);
11. a session UPDATE trigger that ignores a shortened `expiresAt` (I4);
12. a trigger reinstall without an epoch bump, across a rollback that dropped the triggers (I1).

## 9. Test plan

| Slice | Tests |
|---|---|
| b1 | **Differential property test** (Node, real `betterAuth` with the DO SQLite adapter over `node:sqlite`): random sessions, users, organizations and `claims` functions; Better Auth's `getJwtToken` vs the Worker minter: same header, same payload modulo `iat`/`exp`, both verify against the same JWKS; registered names in `claims` dropped. `signingKey()` under `EMBER_AUTH_SECRET_R<n>` and the legacy secret; a missing key minted; the import is non-extractable. Rotation while an isolate holds the old key: its tokens verify, the next fetch returns the new key. |
| b2 | **Completeness matrix** in workerd (real `Auth` DO): every row of §3.1's writer table driven through its real endpoint or RPC writes its row in the same transaction; a write rolled back leaves none; a slide writes none; a shortened expiry writes one. **Safe head**: an adapter transaction that awaits a `fetch` while a page read runs (decides whether interleaving exists; the head never passes the open transaction). Prune: whole pages only; the 64-page trigger; floor. Epoch: regenerated on reinstall, not on an unchanged boot. Mixed versions: `handle` without the option adds no header. **The model** (§8), all seeded bugs. |
| b3 | **Worker path** units: each check of §2.3 in order, each fallback reason, MAC tampering per field, cache poisoning, skew at ±S and beyond, `workerStats` counters; `emberAuthLazy` and `emberAuth` give identical answers. **Workerd e2e** in `examples/files-auth-jobs/test/singletons.test.ts`: a new scenario "refresh with grant: `auth` 0" (exact counts warm; cold: `signingKey` 1, `invalidations` 1), an old client without a grant (colo tier unavailable in workerd tests: DO path each time), cookie transport. **Revocation**: sign-out with a session-end hook calling `revokeSockets`; with `feedMaxAge: 2` a token minted inside the window is refused by the shard; the first refresh after B answers 401. **Conformance** replay of the model's traces. |
| b4 | RN `EmberAuthClient`: stores and sends the grant, drops it with the session, keeps working against a server without the mode. The examples' web clients. `ember keys rotate --jwt --emergency` (CLI test with a fake runtime; the key gone from `/jwks`). |

## 10. PR slicing

Each slice is ≤ ~1,500 non-test lines (estimates below; tests and the model excluded) and leaves `main` releasable. Everything is **inert** unless `ember.refresh.mode` is `"worker"`, except the always-on changes listed.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **b1. Key handoff and minter** | `Auth.signingKey()`; the Worker minter (`refresh/mint.ts`: import, cache, parity); static `jwtTtl` and issuer helpers | the RPC method exists on the DO (no caller; reachable only through the binding, like `api("signJWT")`) | ~500 |
| **b2. Feed** | table, triggers, safe head, epoch, prune alarm and cap trigger, in-memory hashed pages, `Auth.invalidations()`, `handle(…, { refresh: true })` and `x-ember-refresh`; enabled by an internal `EmberAuthSettings` test flag, not by the public option | the boot's `triggersCurrent` check also covers the feed's drop DDL (one read, no write when absent); `handle` takes an optional third argument older Workers never pass | ~700 |
| **b3. Worker refresh** | the public `ember.refresh` option and its static settings; grant issue and checks (§2.3); feed tiers (§3.4); transports (§2.4); `auth.fetch(request, env, ctx?)`; fallback counters; the claims check (§2.5); contracts.md "Auth"; PLAN §9's D-b3 sentence | `sameStaticSettings` treats an absent `refresh` as equal (older CLIs); the Worker strips `x-ember-refresh` from every DO answer; the runtime passes `ctx` to `auth.fetch` (ignored by older auth packages) | ~1,300 |
| **b4. Clients, emergency rotation, docs** | RN client and examples store and send the grant; `rotateJwks({ emergency })`, `ember keys rotate --jwt --emergency`, `EmberAuth.rotateKeys(env, { emergency })`; docs; the remote proof write-up (§12) | SDKs send `x-ember-grant` only after a server sent one (no new header against older servers) | ~500 |

## 11. Public surface

Rows marked *behavior* add no name but change what an existing name does.

| # | Surface | What | Slice |
|---|---|---|---|
| 1 | `EmberAuthExtras.refresh?: RefreshSettings` | `type RefreshSettings = { mode: "do" \| "worker"; feedMaxAge?: number; reconfirmAfter?: string \| number; feedRetention?: string \| number }`. `feedMaxAge` in seconds (A, 2–60, default 10); durations as `jwtTtl` takes them (default `"24h"`, `"1h"`). Plain data: checked by `defineAuth` (`assertEmberExtras`), embedded in the static settings. | b3 |
| 2 | `AuthStaticSettings.refresh?: { mode: "worker"; feedMaxAgeMs: number; reconfirmAfterMs: number; jwtTtlS: number; requireSignature: boolean }` | What the Worker needs without Better Auth. Absent = `"do"`. | b3 |
| 3 | `EmberAuthHook.fetch(request, env, ctx?)` / `EmberAuth.fetch`, `EmberAuthLazy.fetch` | Optional `ExecutionContext` for background feed refreshes. | b3 |
| 4 | HTTP: response header `set-auth-grant`, request header `x-ember-grant`, cookie `<prefix>.session_grant` | §2.4. `Access-Control-Expose-Headers` gains `set-auth-grant`. | b3 |
| 5 | *behavior* `GET <basePath>/token` in `worker` mode | Served by the Worker when §2.3 holds; Better Auth's `/token` hooks run only on DO renewals; the Worker path never sets `session_data`. Status codes and body unchanged. | b3 |
| 6 | `AuthRpc.signingKey(): Promise<AuthSigningKey>` | `{ kid: string; alg: string; jwk: JsonWebKey; seq: number; at: number }`. Internal. | b1 |
| 7 | `AuthRpc.invalidations(q: { from: number }): Promise<AuthFeedPage[]>` | `{ ep: string; n: number; closed: boolean; head: number; at: number; floor: number; rows: string; mac: string }` (`rows` base64url of 14-byte records). Internal. | b2 |
| 8 | `AuthRpc.handle(request, plan?, opts?: { refresh?: boolean })` | §2.2. Internal. | b2 |
| 9 | `EmberAuth.workerStats()` | Gains `refreshes: number`, `refreshFallbacks: Record<RefreshFallbackReason, number>`, `claimsDrift: number`, with `type RefreshFallbackReason = "no-token" \| "no-grant" \| "bad-grant" \| "token-mismatch" \| "expired" \| "slide-due" \| "reconfirm" \| "feed-stale" \| "feed-epoch" \| "feed-floor" \| "invalidated" \| "iat-behind" \| "no-key" \| "no-issuer" \| "error"`. | b3 |
| 10 | `ember keys rotate --jwt --emergency`; `AuthRpc.rotateJwks(opts?: { emergency?: boolean })`; `EmberAuth.rotateKeys(env?, opts?)` | §4.3. Destructive: tokens signed with the old key stop verifying as verifiers refresh their JWKS. | b4 |
| 11 | RN `EmberAuthClientOptions.refreshGrant?: boolean` (default `true`) | Store the grant next to the session token (same `TokenStore`) and send it. | b4 |
| 12 | *behavior* PLAN §9, contracts.md "Auth" | D-b3's sentence; the refresh contract. | b3 |
| 13 | Singleton test scenarios | `refreshRenew` (`auth.handle`), `refreshFeed` (`auth.invalidations`), `refreshKey` (`auth.signingKey`), with exact counts in `singletons.test.ts`. `/api/auth/*` is not a request routed to a shard, so D16's guard needs no new allowlist entry (§13 Q2). | b3 |

All new types use `unknown` over `any` and are exported from `@freecorps/ember-auth` and `/lazy` (dx.md §3.4).

## 12. Remote proof

**Inside the bench envelope** (slice b4, needs the owner's authorization, PLAN §18): re-run auth-r7's refresh steps (`docs/spikes/remote/scripts/auth-r7.ts`, `workers/authgen.js`) on `*.workers.dev` with `ember.refresh.mode: "worker"`:

- c = 20, 50 and 100, 20 s each, 200 sessions, agents in `enam`; every agent keeps a grant per session from `set-auth-grant` and sends it.
- **Expected:** throughput tracks the agents (no plateau at 390/s); Auth DO requests during the steady part ≈ isolates / 5 s for feed reads plus isolates / 600 s for keys, ≪ 1 % of refreshes; Worker CPU per refresh ≈ 0.6 ms (+ ≈ 15 µs).
- **Revocation:** mid-step at c = 50, sign out 10 sessions through `/sign-out`; record per session the time from the sign-out's response to its last 200 and its first 401 across agents. Expected: last 200 ≤ B = 11 s, every request after it 401.
- **Workers.dev cost** measured as such: per-isolate feed reads (D-b5).
- Same envelope as slice (a): ≤ 240,000 requests, cost ≈ $0.10.

**Draft for #283** (replaces (C) once b3 lands):

> ### #217 (C): JWT refresh at 10M-client rate, Worker-side
>
> **Claim.** With `ember.refresh.mode: "worker"` on a custom domain, refresh throughput is bound by Worker isolates, not by the `Auth` DO: 33,000 refreshes/s held, and a session ended during the hold stops refreshing within B = 11 s.
>
> **Expected result.** 33,000/s held for 5 minutes with p99 < 100 ms. Auth DO requests: feed reads ≈ active colos / 5 s (a handful: agents in `enam` hit few colos), key fetches ≈ isolates / 600 s, renewals ≈ 0 (no session reaches its slide or `reconfirmAfter` in 7 minutes). Revoked sessions: last 200 ≤ 11 s after sign-out. A second agent group that ignores `set-auth-grant` (older SDKs) is served from the colo-cached grant after its first refresh.
>
> **Setup.** As slice (a)'s script, plus a custom domain on an `ember-bench-*` zone (route to the Worker, so the Cache API works); 10,000 sessions signed up in advance; ≈ 1,700 agents, one loop each (90 % carrying grants, 10 % not); a 2-minute ramp, a 5-minute hold; during the hold sign out 100 sessions and measure, per session, the last 200 and the first 401 of refresh and the first `unauthenticated` of a `sensitive` call (expected immediate). Read analytics before teardown: Worker per-second counts, Auth DO requests and CPU, `workerStats` fallback counters through a debug route.
>
> **Expected cost.** 13.9M Worker requests ($4.20 at $0.30/M); Auth DO requests ≈ 0.1M ($0.02); rows written ≈ 0 (`/token` is exempt from the rate limiter; Worker refreshes touch no DO); agents ≈ 714k agent-seconds ≈ 90k GB-s ($1.10). Total ≈ **$6**. **Cap: $15**; abort if the first 30 s project above it.
>
> **Pass/fail rule.** Pass when, over the hold: every second serves ≥ 33,000 refreshes with < 0.1 % errors and 0 CPU-exceeded invocations; p99 < 100 ms; Auth DO requests < 1 % of refreshes; every revoked session's last 200 is ≤ 11 s after its sign-out and its `sensitive` calls fail at once; teardown verified by listing. Fail otherwise, with the numbers that show what bound it (Worker CPU, isolate count, feed fallback reasons). Invalid, re-run at most once: the agents did not offer 33,000/s.

## 13. Open questions

1. **Safe head on the platform.** Can an RPC interleave a DO `storage.transaction` whose callback awaits I/O? b2's test answers it; the safe head stays either way. If interleaving is impossible, the note will say the rule is defensive.
2. **D16.** The proposal asked for a D16 allowlist entry. This note's reading: D16 covers requests routed to non-global shards, and `/api/auth/token` is not one, so the counts go into a new `singletons.test.ts` scenario (row 13) instead. Owner to confirm.
3. **Custom domain for #283.** Which zone on the FreeCorps account hosts the `ember-bench-*` route.
4. **Verifiers and `k:` rows.** Should the JWT verifier also consult the feed for emergency-rotated `kid`s (bound B instead of ≤ 15 min)? Cheap, but it puts the feed on every verification path; not in these slices.
5. **`session_data` in the Worker.** Re-signing the cookie cache from the grant would keep cookie-authenticated HTTP off `lookupSession`, but the grant would have to carry Better Auth's full session and user output. Follow-up slice if apps need it.
6. **`/get-session` grants.** The RN client calls `/get-session` once per app start (`auth.ts:268`), a DO call per open; it could also return a grant and its `set-auth-jwt` could come from the Worker. Follow-up.
7. **#243** (pre-warm on "refresh (JWT mint)") moves to the Worker minter, rate-limited per isolate; #235's auth commands write through the adapter and are covered by the triggers.
