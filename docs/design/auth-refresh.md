# Worker-side JWT refresh: a signed refresh grant and an invalidation feed (#217 slice b)

> **Status:** design, not implemented (revision 2). Slice (b) of #217, part of epic #250 (Hyperscale 0). Slice (a) measured today's path (`docs/spikes/remote/auth-r7.md`, PR #286). Slice (c) (sharding the `Auth` DO) is out of scope. Until the slices in §10 land, contracts.md "Auth" describes the code; each slice updates it for what it ships. The public surface (§11) is option C of #217's own proposal, approved by the manager; §13 lists only what changes a PLAN decision. Review round 1 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions). Code is cited at `origin/main` a5841121; `BA:` is `better-auth@1.7.28/dist/`.

**Goal.** A signed-in client refreshes its 5-minute JWT without a call to the single `Auth` DO in steady state, so refresh throughput scales with Worker isolates (33,000/s for 10M clients) instead of stopping at ≈ 390/s. Revocation stays bounded and stated; `sensitive` stays exact; no routine event sends the fleet back to the DO at once (D-b9).

## 0. Decisions

Manager's decisions (2026-12-06):

| # | Decision |
|---|---|
| D-b1 | **Option C: a signed refresh grant plus an invalidation feed.** Option A (the Worker signs; the DO checks liveness with a direct SQL read, like `lookupSession`) is C's fallback path, which every failed check takes. *(Revision 2: the DO path of §2.2 checks liveness through Better Auth's `/token`; a direct-SQL re-grant is §6.3's follow-up.)* Option B (per-isolate liveness cache) and option D (sharded session index) are rejected; D belongs to slice (c). |
| D-b2 | **Opt-in:** `ember.refresh.mode: "worker"` in `auth.config.ts`, off by default (`"do"`). Flipping the default is a later slice outside this note. The `/token` wire contract is unchanged: it answers `{ token }` with the same status codes. The grant response header, request header and cookie are additive. |
| D-b3 | **`sensitive` stays exact:** every check still goes through `Auth.lookupSession`, and PLAN §9's 5-minute TTL text stays. PLAN §9 gains one sentence: *in `worker` mode a revoked session can be refreshed for at most the feed bound B (§3.5, default 11 s), and every token the Worker mints sets `iat` no later than the feed snapshot it checked, so `revokeSockets`' "issued before" rule still refuses it.* That sentence lands with the slice that ships the mode (b4 since revision 2); this PR only adds a pointer to this note. |
| D-b4 | **`claims` in `worker` mode** must be a function of the session, user and member rows, or the app accepts staleness up to `reconfirmAfter` (default 24 h). This is a contract item (§2.6), with the cheap dev-time check of §2.5. *(Revision 2 narrows it to the session and user columns other than `session.expiresAt`/`updatedAt`: `claims` receives only `{ session, user }`, and a slide writes no row, B-m4.)* |
| D-b5 | **The Cache API is an optimisation, never required for correctness.** Every cache miss, stale feed or thrown error falls back to the DO path. On `*.workers.dev` (no Cache API) client-carried grants still cost 0 DO calls per refresh; feed reads cost isolates / (A/2) instead of ≈ colos / (A/2) (§3.4). |
| D-b6 | **The grant and feed MAC key is random, generated and stored in the Auth DO** (§2.1), not derived from `EMBER_AUTH_SECRET` nor tied to its generations. It travels to isolates with the signing key (`signingKey()`), carries its own `kid`, and rotates with the emergency rotation. A leaked env secret forges no grant and no feed page. Residual: code running in the Worker can still mint, as today. |
| D-b7 | **workerd serializes the DO's async `transaction()`** (review A's probe: a second RPC waited for a transaction that awaited a timer or a `fetch`), so open-transaction interleaving cannot happen today. The defense stays and is made correct: a feed answer's freshness time is the time its head became safe, not the read time (§3.2); b2 ships the probe as a regression test; the bound's proof holds in both cases (§3.5). |
| D-b8 | **The Auth DO is the authority on the mode, not the Worker's flag.** The DO serves the feed, keys and grants only while its own boot installed the triggers; dropping the triggers deletes the feed epoch in the same transaction; a Worker that finds the DO refusing falls back to the DO path. Mode off bounds revocation at once, across gradual deploys and rollbacks (§6.2, I12). |
| D-b9 | **No routine event sends the fleet back to the DO at once**, as a requirement with a stated bound (§6.3): an atomic trigger re-create keeps the epoch, only a real gap changes it (§3.2); a burst that overflows the page cap degrades in proportion to what it touched (§3.3); fallbacks after a real gap are spread and their DO load and recovery time stated; the colo cache coalesces per isolate with jittered expiry (§3.4). |

Design decisions this note makes (R = refresh):

| # | Decision |
|---|---|
| R1 | The grant is an HMAC token (`eg1.<kid>.<payload>.<mac>`) under the DO-held grant key `kid` (§2.1). The DO builds the first grant itself from the session row Better Auth loaded (§2.2); it carries the JWT payload the DO signed, so the Worker never runs `claims` or loads Better Auth. |
| R2 | The DO reads its **safe point** (head, time) **before** it reads the session (§2.2), and every feed answer carries a safe point: no row at or below the head can still commit, and every row above it commits at or after the time (§3.2). |
| R3 | The Worker accepts a feed snapshot only by its own age check on the DO time it carries (`now − at ≤ A`), never by a cache TTL. The bound does not depend on the Cache API (§3.5). |
| R4 | Every feed row on the wire is a keyed hash, never an id; every page is MACed; pages are pruned whole, and rows past the cap are folded into a spill filter, never dropped (§3.3). |
| R5 | Worker-minted `iat` = `floor((at − S) / 1000)` for the snapshot's `at`, never below the grant's own `iat` (§5). |
| R6 | A **feed epoch** changes only at a boot that finds a real gap: the epoch or a feed trigger missing, or a coverage version older than the code's (§3.2). |
| R7 | The client can force the DO path (`x-ember-grant: none`) after a revocation-driven `authExpired`, and a DO answer that changed the caller's own rows resets the caller's grant (§5.1). |

## 1. Today

`GET <basePath>/token` with `Authorization: Bearer <session token>` (the RN client, `packages/react-native/src/auth.ts:315-331`, and the examples, `examples/files-auth-jobs/web/src/auth.ts`) or with the session cookie:

1. **Worker** (`packages/auth/src/worker.ts:707-722`; the lazy path does the same without Better Auth, `lazy.ts:217-253`): `/jwks` from the verifier's cache, the Turnstile gate, the password plan (none for `/token`), then `stub.handle()`. The Worker checks nothing about the session.
2. **Auth DO** `handle` → `strictSessionRequest` forces `disableCookieCache=true` on `/token` and `/get-session` (`options.ts:134-151`), so a JWT is never minted from the cookie cache (`options.ts:161-163`).
3. Better Auth's `/token` (`BA:plugins/jwt/index.mjs:141-158`) runs `sessionMiddleware`: the bearer plugin turns a bearer that verifies into a signed cookie, and otherwise leaves the request alone, so the session cookie is used (`BA:plugins/bearer/index.mjs:30-45`); `findSession` reads the session and user (`BA:api/routes/session.mjs:155`); once per `updateAge` (1 day, `BA:context/create-context.mjs:147`; `0` means every request) it slides `expiresAt` with a write (`session.mjs:181-213`); every answer re-sets the `session_data` cookie cache (`session.mjs:224`).
4. `getJwtToken` (`BA:plugins/jwt/sign.mjs:123-132`): `definePayload` builds `sid`, `email`, `name`, `emailVerified`, `org` and the app's `ember.claims(session)` (`options.ts:213-232`); `resolveSigningKey` runs on **every** refresh: `findMany(jwks)`, XChaCha20-Poly1305 decryption under SHA-256 of the secret (`BA:crypto/index.mjs:30-58`), `importJWK` (`sign.mjs:24-79`); then EdDSA signing (`sign.mjs:112-121`).

| Measure (auth-r7, 2026-12-06, limiter off) | Value |
|---|---|
| Refresh ceiling of the one `Auth` DO | **≈ 390/s** (flat from c = 50 to c = 100 while p50 doubles) |
| Auth DO CPU per refresh | 1.4–1.6 ms p50, 1.9 ms mean (one sampled minute); p99 7–15 ms |
| Rows per refresh | 3 read, 0 written |
| Worker CPU per refresh | 0.6 ms p50 |
| `sensitive` checks (`Auth.lookupSession`, direct SQL, `worker.ts:507-529`) | ≥ 1,200/s unsaturated, 0.15–0.21 ms DO CPU |
| Target: 10M clients at a 5-minute TTL | ≈ 33,000/s (≈ 37,000/s offered with the 30 s early refresh), about 85× the ceiling |

TTLs: JWT 5 min (`options.ts:18`); cookie cache 300 s (`options.ts:19`); Worker JWKS 15 min (`verify-core.ts:180`), refetched on an unknown `kid` with a 30 s cooldown (`verify-core.ts:282-297`); `/jwks` served by the Worker at ≤ 60 s age (`verify-core.ts:421-426`); retired keys published for 30 days (`BA:plugins/jwt/index.mjs:124-129`). The Worker already verifies JWTs and the signed cookie cache on its own; opaque tokens and every `sensitive` check go to `Auth.lookupSession` (`verify-core.ts:306-311,353-364`). Cookie-authenticated HTTP (`verifyRequestDetailed`, `verify-core.ts:386-401`) is answered from `session_data` while it is valid, else by a `lookupSession`.

Crypto cost in workerd (proposal micro-benchmark, 2,000 warm ops, laptop): full EdDSA JWT mint 12.5–13 µs; HMAC-SHA256 verify ≈ 1 µs; grant check + mint 13.5 µs; private Ed25519 `importKey` 12 µs (once per isolate). The Worker path adds ≈ 15 µs to the 0.6 ms a refresh already costs there. Keep EdDSA.

## 2. The grant

### 2.1 Format and keys

`eg1.<kid>.<payload>.<mac>`, all base64url without padding.

- **Grant key** `Kr` (D-b6): 32 random bytes generated by the Auth DO at the first install of the feed (§3.2) and stored in `_ember_auth_meta('grant_keys')` as `{ kid, key }` (`kid` = 8 random hex characters). At rest it is wrapped in Better Auth's `symmetricEncrypt` envelope, exactly like the JWK private keys (`sign.mjs:65-70`), so the stored row alone forges nothing either; the key itself is random, not derived from any secret generation. `Kg`, `Kc`, `Kf` = HKDF-SHA256(ikm = `Kr`, salt = `"ember"`, info = `"ember/refresh-{grant,cache,feed}/v1/" + project`), derived once per isolate per `kid`. Only `--emergency` (§4.3) replaces `Kr`; then the old `kid` is deleted at once.
- `mac` = HMAC-SHA256(`Kg`, `"eg1." + kid + "." + payload`). An unknown `kid` is a fallback (`bad-grant`), never an error.
- `payload` = UTF-8 JSON:

| Field | Meaning |
|---|---|
| `v` | 1 |
| `sid`, `sub` | session id and user id, from the row Better Auth loaded (§2.2) |
| `th` | first 16 bytes of SHA-256 of that row's `token` |
| `cd` | first 16 bytes of SHA-256 of the `session_data` content the same DO answer set (§2.4), or absent |
| `ep` | feed epoch (§3.2) |
| `seq` | feed position at which liveness and claims were last established |
| `iat` | `iat` (seconds) of the last token minted from this grant; Worker mints never go below it |
| `exp` | session `expiresAt`, ms |
| `slide` | DO time (ms) at which the session is next due to slide; 0 = never slides on a GET (§2.2) |
| `conf` | DO time (ms) of the last DO confirmation; never moved by the Worker |
| `p` | the JWT payload the DO signed, minus registered claims (§2.6) |

A grant is ≈ 550 bytes with Ember's default claims. It is not a credential: without the session token it is useless (`th`). It holds the JWT's claims plus session timing (`exp`, `slide`, `conf`, `seq`), nothing secret. It is not encrypted.

### 2.2 Issuing (the DO path)

In `worker` mode every refresh that the Worker cannot serve goes to the DO exactly as today, plus one RPC option: `stub.handle(request, plan, { refresh: true, prev? })` (`prev`: the grant the request carried, for §2.5). With it, and only while the DO itself serves the mode (D-b8, §3.2), the Auth DO:

1. reads the **safe point** `(h0, at0)` synchronously, **before** Better Auth runs (R2). A revocation that commits after `at0` but before the session read makes the read fail (401, no grant); one that commits after the session read has a row above `h0`.
2. runs `/token` unchanged (hooks, slide, cookie cache, rate limiter, all as today). Ember's session plugin captures, in an after-hook on `/token`, the session object Better Auth actually used (`ctx.context.session`).
3. on a 200, builds and MACs the grant itself and returns it in the internal header `x-ember-refresh`, with `sid`, `sub`, `th` from the captured session's row (never from the request), `seq` = `h0`, `conf` = `at0`, `iat` from the JWT it signed, `cd` from the `session_data` it set. **No grant** when the request carries the api-key plugin's header, when the captured session's `token` is not session-token shaped (`isSessionTokenShape`, `worker.ts:158`; an API key's synthetic session, `worker.ts:559-574`), or when `p` would exceed 3,000 bytes.
4. sets `slide`: 0 only when Better Auth never slides this session on a GET: `dontRememberMe`, `disableSessionRefresh`, `deferSessionRefresh` (`session.mjs:172-192`). Otherwise `slide = max(expiresAt − expiresIn + updateAge, at0)` (`session.mjs:183`), so with `updateAge: 0` a slide is due at once and every refresh takes the DO path, which slides it, as today.

The Worker strips `x-ember-refresh` from every DO answer (also when it did not ask) and moves the grant to the transports (§2.4). An older DO ignores the extra argument and sends no header: no grant. An older Worker never asks, so the header never reaches a client. The grant leaves the DO only with its answer, after the answer's writes are durable (output gate; §8 seeded bug 3).

### 2.3 Refreshing in the Worker

A `/token` request (GET, after the Turnstile gate, in `worker` mode, with a static issuer) is served by the Worker when **every** check below holds, in this order (cheapest first). The first failure sends the request down the DO path of §2.2 and counts the reason (`RefreshFallbackReason`, §11):

1. **Token.** `x-ember-grant: none` → `client-fresh` (§5.1). The api-key plugin's header → `api-key`. A request carrying `session_data` before slice b5 → `cookie-cache` (§2.4). Then the token Better Auth would use, by the bearer plugin's own precedence: a bearer that verifies (signed `<token>.<sig>` under the secret, URL-decoded; raw only when the app's bearer plugin lacks `requireSignature`), else the signed session cookie. None → `no-token`.
2. **Grant.** One grant from, in order: the `x-ember-grant` header, the grant cookie, the colo cache entry `Kc(token)` (§2.4). Else `no-grant`.
3. **MAC** valid under a known `kid`, `v` = 1, JSON well formed. Else `bad-grant`.
4. **Binding.** `th` = SHA-256(token)[0..16]. Else `token-mismatch`.
5. **Session time.** `exp > now + S`, and `slide` = 0 or `slide > now + S`. Else `expired` or `slide-due`.
6. **Reconfirm.** `now − conf ≤ reconfirmAfter`. Else `reconfirm`.
7. **Feed snapshot** P (§3.3–3.4): P's epoch and `kid` are current and the grant's; `−S ≤ now − P.at ≤ A`; `P.floor ≤ seq ≤ P.head`, or `seq` in the spill range with neither bit set. Else `feed-stale`, `feed-epoch`, `feed-floor` (also for a `seq` above the head: the next snapshot fixes it) or `spilled`.
8. **Invalidations.** No row in `(seq, P.head]` for `Kf("s:" + sid)`, `Kf("u:" + sub)`. Else `invalidated`.
9. **`iat`.** `iat' = floor((P.at − S) / 1000) ≥ grant.iat` (R5). Else `iat-behind`.
10. **Key.** A cached signing key valid by §4.2. Else `no-key` (the fetch runs single-flight; this request takes the DO path).

Then the Worker mints the JWT (§4.4) with `iat'`, `exp = iat' + jwtTtl`, and returns the grant `{…grant, seq: P.head, iat: iat'}` MACed under the current `kid`. Sliding `seq` is sound by induction: liveness and claims held at `seq`, every change to them writes a row (§3.1), and none was found up to `P.head`. `conf` does not slide, so a session meets the DO at least every `reconfirmAfter` and at every slide: about one DO call per session per day.

A DO path taken for a mass reason (`feed-epoch`, `spilled`, `bad-grant` with an unknown `kid`) is admitted at most 4 at a time per isolate; the excess, and any DO overload error, answers 503 with `Retry-After` uniform in [5, 30] s, which the SDKs honor (§6.3).

### 2.4 Transports

| Client | Gets the grant | Sends it |
|---|---|---|
| Bearer (RN, the examples' web client, new SDKs) | response header `set-auth-grant` on every 200 of `/token` (DO or Worker path); empty = drop the grant (§5.1) | request header `x-ember-grant` |
| Cookie (browser on the app's origin) | `Set-Cookie: <prefix>.session_grant`, `HttpOnly`, `Path=<basePath>`, the session cookie's `Secure`, `SameSite`, `Domain` and `Partitioned` (`ctx.context.authCookies.sessionToken.attributes`), `Max-Age` up to the session's expiry; expired by any answer that expires the session cookie; not set when the grant exceeds 3,800 bytes | automatically |
| Unchanged clients (older SDKs, any client that ignores the header) | the Worker puts the grant in `caches.default` under `https://<host>/__ember/auth/grant/<instance>/<b64url Kc(token)>`, `max-age` = min(`reconfirmAfter`, session expiry) | nothing: the Worker looks it up |

The cache key is keyed by `Kc`, so it neither reveals nor confirms a token; the grant's MAC stops another Worker on the zone from planting one. The Worker re-puts a cached grant only when its `seq` is in the older half of the feed's retention. A cross-origin bearer web client needs the app's CORS to allow `x-ember-grant` and expose `set-auth-grant`; Ember sets no CORS on `/api/auth/*`, so web SDKs send the header only same-origin or when the app opts in, and after a network or CORS failure retry once without it and stop sending it (§11 row 11).

**`session_data` (the cookie cache).** Today every `/token` answer re-signs it, so a browser refreshing every ≈ 4.5 min keeps a valid cookie cache and its cookie-authenticated HTTP requests cost 0 DO calls. The Worker path keeps that:

- **Slice b4** serves no request that carries `session_data` (`cookie-cache`): such clients cost one DO call per refresh and 0 per cookie request, exactly today. Bearer clients and cookie clients without a cookie cache gain.
- **Slice b5** re-issues the request's own `session_data`: decoded with the reader the verifier already uses (`getCookieCache`, `verify-core.ts:313-322`), checked `SHA-256(session, user, version)[0..16] = cd`, re-encoded in the same strategy (compact HMAC or JWE, `BA:cookies/index.mjs:76-115`) and chunking with a fresh `maxAge`. Cost: 0 DO calls per refresh and per cookie request, as today; ≈ 5 µs (compact) to ≈ 40 µs (JWE) of Worker CPU. The `cd` binding stops a client from extending an older cookie cache (a demoted `role`) next to a newer grant. The cookie cache's own revocation window grows from `cookieCacheMaxAge` to `cookieCacheMaxAge + B`. `account_data` is re-set only by DO answers (Better Auth reads the account when it is absent).
- Dropping `session_data` instead would cost one `lookupSession` per cookie-authenticated HTTP request once it ages out (up to `reconfirmAfter`), more DO load than the mode saves for cookie apps; rejected.

### 2.5 Dev-time `claims` check

On a DO renewal the Worker forwards the grant the request carried (`prev`, verified). The DO, which holds the feed in memory, compares `prev.p` with the payload it just signed when `prev.ep` is current, `prev.seq ≥ floor` and no `s:`/`u:` row for it lies in `(prev.seq, h0]`. A difference means `claims` read something the triggers do not cover. Under `ember dev` it logs a warning naming the changed claim names; in production it increments `claimsDrift` (§11) and logs once per DO wake. It runs only when a reconfirmation or slide happens, which is why it is a check and not a guarantee.

### 2.6 Contract items in `worker` mode

- **`claims`** (D-b4) receives only `{ session, user }` (`define.ts:21-29`); a claim derived from anything else (time, `session.expiresAt`/`updatedAt`, which a slide changes without a row, a fetch, other tables) can be up to `reconfirmAfter` stale.
- **Registered claims.** `definePayload` (`options.ts:213-232`) drops registered names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) from the app's claims in every mode (it is always on from b1), logging once under `ember dev`, so DO and Worker tokens agree (today they override Better Auth's, `sign.mjs:83-92,123-131`).
- **`/token` hooks.** Better Auth's `hooks.before`/`after` and plugin hooks on `/token` run only on DO renewals. `defineAuth` warns at boot when the mode is `worker` and the app defines `hooks.before` or `hooks.after`.
- **Durations.** `feedMaxAge`, `reconfirmAfter`, `feedRetention` take a string (`"10s"`, `"24h"`) or a number of **seconds**, checked by `assertEmberExtras`. A numeric `jwtTtl` is refused in `worker` mode (Better Auth reads a number as an absolute `exp`, `BA:plugins/jwt/utils.mjs:15-18`; the same trap in `"do"` mode is pre-existing). `jwtTtl ≥ 4 · (A + S + 1 s)` is required, since Worker tokens are born up to A + S + 1 s old (§5).

## 3. The feed

### 3.1 Table, triggers, completeness

`_ember_auth_invalidations(seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL)` in the Auth DO, written by SQLite triggers in the same transaction as the change, the pattern of the user journal (`ddl.ts:293-319`). Triggers fire for every writer, including FK cascades and `deleteMany`, so no endpoint list has to stay in sync. Their install and drop are D-b8's (§3.2).

| Trigger | Row |
|---|---|
| `session` AFTER DELETE | `s:<OLD.id>` |
| `session` AFTER UPDATE WHEN any column other than `expiresAt` and `updatedAt` differs (`OLD.c IS NOT NEW.c`, column list generated from `tableSpecs`), **or** `julianday(NEW.expiresAt) < julianday(OLD.expiresAt)` | `s:<NEW.id>` |
| `user` AFTER UPDATE WHEN any column other than `updatedAt` differs; AFTER DELETE | `u:<id>` |
| `jwks` AFTER UPDATE, AFTER DELETE | `k:<id>` (§4.3) |

A slide writes nothing; a no-op user write (only `updatedAt`) writes nothing; session INSERT writes nothing (a new session has no grant). There is no `member` or `organization` trigger: `claims` cannot read those rows (§2.6), and `org` comes from the session's `activeOrganizationId`.

Completeness by writer (Better Auth 1.7.28 and Ember):

| Writer | Change | Row(s) |
|---|---|---|
| `/sign-out`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions` | session DELETE | `s:` |
| `/change-password` with `revokeOtherSessions` (`BA:api/routes/update-user.mjs:174`), `/reset-password` with `revokeSessionsOnPasswordReset` (`BA:utils/password.mjs:34`) | session DELETE (+ account UPDATE, not a claim) | `s:` |
| `/update-user`, `/change-email`, `/verify-email`; sign-ins that write the user (`last-login-method` with `storeInDatabase`, `overrideUserInfoOnSignIn`, Stripe's customer id) | user UPDATE | `u:` |
| `/delete-user` (`update-user.mjs:231-233`), admin `remove-user` | user DELETE, then `deleteUserSessions` | `u:`, `s:` per session |
| admin `ban-user` (`BA:plugins/admin/routes.mjs:551`), `update-user` with `banned` (`:316`) | user UPDATE, `deleteUserSessions` | `u:`, `s:` |
| admin `set-role` (`routes.mjs:78`) | user UPDATE | `u:` |
| admin `set-user-password` (`routes.mjs:846`) | account only | — (not a claim, no session ends) |
| admin `revoke-user-session(s)` | session DELETE | `s:` |
| admin `impersonate-user` / `stop-impersonating` (`routes.mjs:607,656`) | session INSERT / DELETE | — / `s:` |
| organization `set-active` (`adapter.mjs:405`), `set-active-team` (`:585`), `/update-session` | session UPDATE of a claim column | `s:` |
| organization member changes, organization delete | member / organization writes | — (no claim reads them) |
| SCIM (`@better-auth/scim`): user update, deactivation (`active: false` → `deleteUserSessions`), delete; groups in `scimGroupMember` | through the adapter | `u:`, `s:` |
| Ember `adminRevoke` (`worker.ts:687`, which calls `revokeSessions`, `admin.ts:108-110`, a `deleteMany`) | session DELETE | `s:` |
| `importUsers` / `importAuthTables` | INSERT of new ids only | — |
| #235's future auth commands | through the adapter | as above |
| Better Auth's expired-session delete on read (`session.mjs:156-163`) | session DELETE | `s:` (harmless) |
| `Shard.revokeSockets` | no Auth DO write | — (§5) |
| API-key enable, disable, delete | no grant is ever issued for a key (§2.2) | — |

An organization removal behaves as today: Better Auth clears `activeOrganizationId` only when you leave yourself (`BA:plugins/organization/routes/crud-members.mjs:221`), and both paths mint the same `org` claim.

### 3.2 Safe point, epoch, and who serves the mode

**Head.** The head is `sqlite_sequence`'s value for the table (the last allocated `seq`), which AUTOINCREMENT keeps across deletes, so pruning never moves it back.

**Safe point** (D-b7). Ember owns the adapter's transaction function (`sqlStorageExecutor(..., (fn) => ctx.storage.transaction(...))`, `worker.ts:281`). When the outermost transaction opens it records `(h_open, t_open)` = (head, DO clock). The safe point is `(head, now)` when no transaction is open, else `(h_open, t_open)` of the oldest open one. Every feed answer (page, `x-ember-refresh`'s `seq`/`conf`, `signingKey()`'s `seq`/`at`) carries a safe point, and the DO's in-memory open page appends only rows at or below the safe head (a rolled-back row is never served, even though AUTOINCREMENT reuses its `seq`). Its property: **every row above the head commits at or after the time**. With no open transaction, every row allocated later commits at or after `now`; with one open, every row above `h_open` was allocated at or after `t_open`. Today workerd runs no other event during a transaction (D-b7), so the second case never arises; b2's regression test fails CI if that changes, and the rule is already correct then. Cost: two numbers.

**Epoch.** `_ember_auth_meta('feed_epoch')`, 16 random bytes. Grants and pages of another epoch are ignored. At the **start** of boot (inside `blockConcurrencyWhile`, before `migrate()`), the DO reads whether the epoch exists, whether every feed trigger exists, and `feed_cov` (the coverage version the triggers were written for). A **real gap** is: the epoch missing, a feed trigger missing, or `feed_cov` below the code's `FEED_COVERAGE` (a definition that missed events, which only a fix to the triggers raises). Then the DO writes a new epoch in the same transaction that creates the triggers. Otherwise it keeps the epoch, even when `migrate()` rebuilds a table or the trigger bodies change (a new session column re-creates the UPDATE trigger): boot runs before any event, and the feed triggers' DROP and CREATE are one `transactionSync`, so no write escapes. The feed DDL has its own `triggersCurrent` check, separate from the journal triggers' (`worker.ts:355-369`), so a journal change never touches it. A DO that crashes between a table rebuild and the feed re-create finds a trigger missing at the next boot and counts a gap (conservative, rare). Any restore of the Auth DO's storage must delete the epoch (Ember has none today).

**Who serves the mode** (D-b8). The DO serves the mode only when its own config says `worker` and its own boot installed the triggers. Otherwise its boot drops the feed triggers, the table, the spill and `feed_epoch` in one transaction (the grant key stays: no grant verifies without a current epoch), and `invalidations()` and `signingKey()` throw `RefreshDisabled` and `handle` adds no header. The Worker treats that as fallback `do-disabled` and does not ask again for 30 s. An older pre-feed DO answers the same RPCs with a missing-method error: same fallback.

### 3.3 Pages, retention, and the spill

- **Pages** of 4,096 sequence numbers: page `n` holds `seq ∈ [4096n, 4096(n+1))`. A page is **closed** when the safe head has passed its end, else **open**.
- **Rows on the wire** are `(seq − 4096n as u16, Kf(k)[0..12])`, 14 bytes; the DO keeps the hashed form of recent pages in memory, so a page read costs no hashing. Pages carry no ids.
- **A page response** is `{ ep, kid, n, closed, head, at, floor, spill, rows, mac }`, `mac` = HMAC(`Kf`, all other fields); `(head, at)` is the safe point for the whole response; `spill` names the current spill (`{ from, to }`, or null).
- **Snapshot composition.** A Worker snapshot P is `{ep, kid, head, at, floor}` from its newest page response, plus a **closed** copy of every page from `page(P.floor)` to `page(P.head) − 1`, all of that epoch and `kid`. A page copy taken while it was open is never used below the newest page (it may lack rows); such a gap makes the grants it covers fall back (`feed-floor`) until the closed copy arrives.
- **Exact window and spill** (D-b9). The table keeps the newest 16 pages (65,536 rows). An AFTER INSERT trigger on the first row of each page folds pages older than that into `_ember_auth_feed_spill(k TEXT PRIMARY KEY, seq, at)` (an upsert keeping the max) and deletes them, recording `spill_from`. It runs in any release that has the table, so even an older release that never prunes loses no information; the spill is bounded by the number of distinct sessions and users. The DO exposes the spill as a 2²³-bit filter (1 MiB) over `Kf(k)`'s first 23 bits, `{ ep, kid, from, to, bits, mac }`, updated at the first read after each fold (one page, 4,096 HMACs ≈ 5 ms of DO CPU). `floor` is the first `seq` of the oldest exact page.
- **Prune by age.** The spill is dropped once its newest row is older than `feedRetention` (default 1 h), then exact pages whose newest row is older than that are deleted whole; spill rows are older than every exact row, so `[spill.from, floor)` never has a hole. This runs inside `invalidations()` at most once a minute, not in an alarm (the runtime's outbox wrapper owns the Auth DO's alarm, `packages/runtime/src/auth-outbox.ts:290-293`). A page is complete or absent, so a closed page cached before a prune is still exact.
- **RPC:** `Auth.invalidations({ from })` returns pages `from`, `from + 1`, … up to 8 pages or the open one; `Auth.invalidations({ spill: to })` returns the spill filter.

**Overflow degrades in proportion.** A burst of R distinct keys beyond the exact window sends to the DO only the grants whose `s:`/`u:` key it wrote plus a false-positive share `1 − (1 − d)²`, `d = 1 − e^(−R/2²³)`: 262,144 keys → 6 %, 1M → 21 %. Grants with `seq` at or above `floor` are not affected at all. Without the spill, every grant below the new floor would fall back at once.

**Sizing.** `seq` slides on every Worker refresh, so retention matters only for clients idle longer than it, each paying one DO call. At 10M users with 1M session ends and 1M user writes on sign-in per day (≈ 23/s), 1 h holds ≈ 83,000 rows: 16 exact pages (≈ 920 KB on the wire, ≈ 6 MB per isolate as an index) plus a small spill. Genuine mass changes (a SCIM sync that changes 1M users) cost one DO renewal per changed user, spread over one refresh period, and queue above the ceiling (§6.3).

### 3.4 Caching tiers

1. **Isolate:** the snapshot of §3.3 as one index. An isolate refreshes it when `now − P.at > A/2 + j`, with `j` drawn uniformly in `[0, A/4)` per isolate and per refresh: in the background with `ctx.waitUntil` when the runtime passes `ctx` to `auth.fetch` (§11), inline otherwise. Single-flight per isolate with the verifier's pattern: a request never awaits another request's promise, only plain values published by the fetch (`verify-core.ts:170-176`).
2. **Colo:** `caches.default`, keys `https://<host>/__ember/auth/feed/<instance>/<ep>/<n>` and `…/spill/<to>`, where `<instance>` is the Auth DO id. Closed pages and the spill: `max-age` = retention. The open page: `max-age` = A (each copy validates itself by its own `at`). A refreshing isolate first reads the colo entry and uses it when its `at` is newer than its own snapshot's and within its threshold; only otherwise it calls the DO, then puts the answer. Every MAC, epoch and `kid` is checked on read; a bad entry is ignored and the tier skipped.
3. **DO:** `Auth.invalidations`, a memory read.

**DO feed-read load.** With jitter, the first isolate of a colo to cross its threshold refreshes the colo entry, and the others find it, except those crossing within the DO round trip plus put, δ ≈ 100 ms. Per colo that is ≈ `1 + I_c · δ / (A/4)` DO reads per ≈ A/2, with `I_c` the colo's busy isolates. At the #217 target (330 colos, a few thousand busy isolates in all): ≈ (330 + 0.04 · 3,000) / 5 s ≈ **90/s**, plus closed pages once per colo per page closure (≈ 3/s) and keys (≈ isolates / 600 s ≈ 5/s): ≈ 0.3 % of 33,000/s. `*.workers.dev` (no Cache API): ≈ isolates / (A/2) plus closed pages once per isolate, which approaches the DO's ceiling at a few thousand isolates, so the 33k/s proof uses a custom domain (§12).

### 3.5 The bound

Let a revocation commit at DO time `c` with row `seq_r`. **Every snapshot P without `seq_r` has `P.at ≤ c`:** `seq_r` lies above P's head, and by §3.2 every row above the head commits at or after P's time. This holds when transactions serialize (`P.at` is the read time and the row was not committed then) and when they interleave (`P.at` is the oldest open transaction's start). The Worker uses P only while `now_W − P.at ≤ A`, and its clock trails the DO's by at most `S`. So the last Worker mint for that session happens at DO time ≤ `c + A + S`:

**B = A + S** = 10 s + 1 s = **11 s** by default (`feedMaxAge` = A, from 2 to 60 s; `S` = 1 s, fixed). It holds whatever the Cache API does, because the age check is the Worker's own, and whatever the DO's mode (§6.2). Expiry is exact up to the Worker's clock, which check 5's `+ S` absorbs. JWTs already minted live ≤ `jwtTtl`, as today. Claims staleness has the same bound B for the session and user columns, and `reconfirmAfter` for anything else.

`S` is a platform assumption: Cloudflare machines keep clocks within NTP accuracy, well under 1 s. A Worker clock more than `S` behind a snapshot's `at` (check 7's lower bound) treats it as unusable.

### 3.6 Fail closed

Every condition below means **the DO path** for that request, never a refusal and never a token without the checks:

- no snapshot within age, epoch or `kid` mismatch, `seq` below `floor` (outside the spill) or above `head`, a spill bit set, MAC mismatch on a page or a grant, a page fetch that throws or times out (250 ms per tier), the DO refusing (`do-disabled`);
- no signing key, a key fetch that fails, an `importKey` that throws;
- any exception in the Worker path (caught; counted as `error`);
- the static settings do not say `worker`, or no static issuer.

A request that fails a check is never retried in the Worker: one DO call, as today, subject to §2.3's admission for mass reasons.

## 4. Signing in the Worker

### 4.1 Key handoff

`Auth.signingKey()` returns `{ kid, alg, jwk, ep, seq, at, grant: { kid, key } }`: the newest live JWT key, decrypted in the DO with Better Auth's own `symmetricDecrypt` (`sign.mjs:65-70`, so Ember never re-implements the `$ba$<v>$` envelope), minted first if none exists (as `resolveSigningKey` does); the current grant key (D-b6); the epoch; and the safe point read before the key read. The Worker imports `jwk` as a non-extractable `CryptoKey` (`["sign"]`), imports the grant key as non-extractable HMAC/HKDF keys, and drops the JSON.

### 4.2 Isolate cache

A key is used while all hold: fetched less than K = 10 min ago (Worker clock); the snapshot's epoch is the key's `ep`; `key.seq ≥ P.floor` (the snapshot covers everything since the key was read); no `k:<kid>` row in `(key.seq, P.head]`. Otherwise it is dropped and refetched single-flight; requests meanwhile take the DO path. A page or grant under a `kid` the isolate does not know triggers the same refetch. Cost: one `signingKey` RPC per isolate per 10 minutes, plus one per isolate after a floor move past its key.

### 4.3 Rotation and emergency rotation

- **Rotation** (`ember keys rotate --jwt`, `rotateJwks`, `worker.ts:377-391`) sets `expiresAt` on the live keys, which writes `k:<kid>` rows, and mints a new key. Isolates stop signing with the old key within B. Tokens they signed keep verifying: the old key stays published for 30 days, and verifiers fetch an unknown `kid` (cooldown 30 s). The grant key is unchanged: no grant is invalidated.
- **Emergency rotation** (`--emergency`, §11) also deletes the retired JWT key rows, so `/jwks` stops publishing them, and replaces the grant key, deleting the old `kid`. No Worker signs with the old JWT key after B. Every grant and cached page under the old grant key is refused, so every client's next refresh takes the DO path: at 10M clients that is §6.3's real-gap load, accepted for an incident. Verifiers drop the old JWT key at their next JWKS refresh (≤ 15 min, or 60 s for `/jwks` readers), as for any key removal today. It ships in slice b3, before the mode exists (§10).

### 4.4 Parity with `getJwtToken`

The Worker builds what `sign.mjs:112-132` builds: protected header `{ alg, kid }` (no `typ`); payload `{ iat, ...p, sub }`; `exp = iat + jwtTtl`; `iss` and `aud` = the static issuer (`settings.ts:19-22,174`). `worker` mode needs a static issuer (`EMBER_AUTH_URL`, which `ember deploy` always sets, or `baseURL`); without one the Worker path is off (fallback `no-issuer`, logged once). `jwtTtl` comes from the static settings (§11), as a string duration (§2.6). Slice b1's differential test holds the two minters equal modulo `iat`/`exp`, with registered names in `claims` dropped on both (§2.6).

### 4.5 Threat model

- **Env secret leak** (a CI log, `.dev.vars`): forges no grant and no page, since `Kr` is random and wrapped at rest (D-b6). It still forges the cookie cache, as today. A leak of the DO's storage alone forges nothing either (the wrapped `Kr` and JWKs need the secret). Both together: the attacker can mint JWTs, as today with the JWK.
- **Code running in the Worker** can mint, as today through `AuthRpc.api("signJWT")` (`worker.ts:100-105`). It is not "exactly" today's exposure: `signingKey()` hands out the decrypted JWT key and `Kr`, which keep working after the code is gone, until an emergency rotation. Another Worker that binds the `Auth` namespace has the same reach.
- **Key in every isolate.** The private JWT key and `Kr` live in every Worker isolate's memory instead of one DO's. Non-extractable import stops JavaScript from exporting them; the RPC answer is dropped after import. A runtime memory-disclosure bug would expose them; emergency rotation (slice b3) bounds new mints with the JWT key to B and kills every grant under the old `Kr`.
- **Forged or replayed grants.** Forging needs `Kr`. A replayed grant without its session token fails check 4. A stolen token **with** its grant refreshes until the session ends, as a stolen token does today through the DO; ending the session stops it within B. The binding comes from the DO's own session row (§2.2), so a request carrying a bad bearer next to a victim's cookie gets a grant bound to the victim's cookie token, which script cannot read.
- **Cache poisoning.** Every cached object is MACed under `Kr`'s subkeys; a planted entry is ignored; a stale authentic one is caught by the age check (pages) or the feed check (grants).
- **Forged requests cost nothing.** A bad grant costs ≈ 1 µs of HMAC and goes to the DO path, today's exempt `/token` (`options.ts:79`).
- **Satellites** (`remoteAuth`, `remote.ts:39-60`) get no session-end `revokeSockets`, so their revocation bound becomes `jwtTtl + B` instead of `jwtTtl`.

## 5. The `iat` rule

`Shard.revokeSockets(shard, match, { forMs })` refuses, for `forMs` (default 10 min), every token of the identity with `iat × 1000 ≤ r.at`, where `r.at` is the **shard's** clock at the revocation (`packages/runtime/src/shard.ts:4776-4799`, contracts.md "Auth": "Server-side revocation"). An app's session-end hook (Better Auth `databaseHooks.session.delete.after`, the dashboard's revoke) calls it after the Auth DO's write.

**Claim.** In `worker` mode, every token minted after a session-end commit `c` is refused by every shard that recorded the hook's revocation, for `forMs ≥ jwtTtl`.

**Proof.**

1. *DO path:* a mint after `c` reads the session and gets 401. (Unchanged.)
2. *Worker path:* the mint used a snapshot P without `seq_r` (otherwise check 8 fails), so `P.at ≤ c` (§3.5, both cases).
3. The Worker sets `iat' = floor((P.at − S)/1000)`, so `iat' × 1000 ≤ P.at − S ≤ c − S`.
4. The hook's RPC leaves the DO only after the commit is durable (output gate), so on the DO's clock `r.at` is taken after `c`; with shard and DO clocks within `S`, `r.at ≥ c − S ≥ iat' × 1000`. The shard refuses the token.
5. The token's `exp = iat' + jwtTtl ≤ (c + jwtTtl)/1000`, and the revocation is remembered until `r.at + forMs`. With `forMs ≥ jwtTtl` it outlives the token. (Default 10 min ≥ 5 min; an app with `jwtTtl > forMs` is exposed today too.)

**The seeded bug** "`iat` from the Worker clock" (§8, bug 2) breaks step 3; "page `at` = read time while the head is held back" (bug 17) breaks step 2.

**New sessions are not caught.** A `{ subject }` revocation also refuses the user's **new** sessions' tokens issued before `r.at`. A new session's first grant comes from the DO with the DO JWT's `iat`, after `r.at`; check 9 keeps every Worker `iat` at or above the grant's (bug 10).

Cost of R5: Worker tokens are born up to A + S + 1 s ≈ 12 s old (the floor adds up to 1 s), so they live ≈ 4 min 48 s; hence §2.6's `jwtTtl` lower bound. The RN client refreshes 30 s before `exp` (`auth.ts:295`).

### 5.1 Refresh after a revocation or an own write

- **After a revocation of a live session's identity** (an app's "member removed" hook: `revokeSockets({ subject })`), the shard refuses tokens with `iat × 1000 ≤ r.at`. A Worker refresh from a snapshot older than `c` is backdated before `r.at` and would be refused (`shard.ts:4281-4286`), leaving the socket stuck. So the shard's `authExpired` frame gains `revoked: true` when `isRevoked`, not plain expiry, caused it (`shard.ts:2671-2679,4767`); `EmberClient` then calls its fetcher with `{ fresh: true }` (the `AuthTokenFetcher` type gains an optional argument; plain fetchers ignore it); `EmberAuthClient.fetchToken({ fresh: true })` skips its JWT cache and sends `/token` with `x-ember-grant: none`, which the Worker sends to the DO path (`client-fresh`). The DO mints with its own clock and current claims. A refused `auth` frame right after such a refresh is retried once after 1 s with `fresh`, which also covers the same-second floor of today's DO path. Cost: one DO call per revoked socket, a rare event; a client that forces the DO path gets today's cost and nothing else.
- **After the caller's own write** (`/organization/set-active`, `/update-user`, `/verify-email`), the next refresh must carry the new claims, or the client keeps routing to the old org. The DO adds the internal header `x-ember-grant-reset` to any non-GET answer during which its feed head advanced (an over-approximation: a false reset costs one DO renewal). The Worker strips it and answers with the grant cookie expired, `set-auth-grant` empty, and the `Kc(token)` colo entry deleted. New SDKs drop their grant **and** their cached JWT. The next `/token` takes `no-grant` to the DO. Read-your-writes then holds for new SDKs and cookie clients; an older bearer SDK can meet a stale colo grant in another colo, bounded by B (I2), and keeps its own JWT cache as today.

## 6. Failure analysis

### 6.1 Failures

| Failure | Effect | Why safe |
|---|---|---|
| **Auth DO down or overloaded** | Worker refreshes continue while snapshots are younger than A, then every refresh takes the DO path and fails as today. | No mint without a snapshot younger than A. |
| **Feed fetch fails, colo cache empty or stale** | Isolate refetches from the DO; past A, DO path. | §3.6. |
| **Cache poisoned** | Entry ignored (MAC). | §4.5. |
| **Clock skew** Worker vs DO ≤ S | Bound B = A + S; `iat` margin S. A Worker clock behind by more than S refuses snapshots "from the future" (check 7); ahead only makes them look older. | §3.5, §5. Shard vs DO skew > S weakens §5 step 4 by the excess. |
| **Grant replayed** with its stolen token / without it | Refreshes until the session ends, then ≤ B / `token-mismatch`. | As a stolen token today / check 4. |
| **Two credentials** (bad bearer + cookie, multi-session switch) | The grant binds the token Better Auth used; a request whose precedence picks another token gets `token-mismatch`. | §2.2, check 1. |
| **Old grant replayed** after a revocation | `invalidated`, `feed-floor` or `spilled`. | Checks 7–8. |
| **DO crashes mid-renewal** | No answer, no grant. | Grants only from answers. |
| **Env secret rotation** (`--auth-secret`) | No effect on grants or pages (D-b6). Cookie sessions end as today; their grants go with them. | §2.1. |
| **JWT key rotation** / **emergency** | Within B / within B, and every grant to the DO once (§6.3). | §4.3. |
| **Burst over the exact window** | Touched keys plus a false-positive share fall back. | §3.3. |
| **Mixed versions** | Newer Worker + older DO: no grant, the RPCs throw (fallback). Older Worker + newer DO: never asks, no internal header. | §2.2. |
| **Static settings diverge** (`lazy.ts:124-131`; a lazy isolate on the Worker path never loads Better Auth) | Build says `worker`, DO says `"do"`: the DO refuses (§6.2). Build says absent, DO says `worker`: that isolate never asks (no gain until the next deploy). | D-b8. |

### 6.2 Mode off, gradual deploys and rollbacks (D-b8)

**Claim.** Once a DO boot with the mode off (or a pre-feed release, or a boot that finds a real gap) completes at DO time `t_off`, no Worker mints for a session later than `c + B` after any commit `c` that should block it, whatever Worker versions still run.

**Proof.** Boot runs before any event, so every feed answer of the old regime was served before `t_off`, with `at < t_off`. From `t_off` the DO refuses (or serves a new epoch, which old grants and pages do not match). A commit at `c ≥ t_off` writes no row the old Workers can see, but any Worker mint needs a snapshot with `now − P.at ≤ A`, hence `P.at < t_off ≤ c` and the mint happens by `c + B`. A commit before `t_off` wrote its row while the triggers existed (§3.5 applies). `iat' × 1000 ≤ P.at − S ≤ c − S`, so §5 holds too. ∎

This covers a gradual deployment (old `worker`-mode Worker versions beside a DO that booted `"do"`), `wrangler rollback` to a feed-era release with the mode off, and a rollback to a pre-feed release: the old Worker ignores grants, and the old DO either keeps the triggers (no gap: the feed stays complete, the cap trigger folds instead of dropping) or rebuilds a table (the next new boot finds the trigger missing: new epoch). Turning the mode on again starts a new epoch, and in each of these cases the fleet was already on the DO path, so the new epoch adds no herd.

### 6.3 Herds (D-b9)

| Event | Clients sent to the DO | Bound |
|---|---|---|
| Deploy that re-creates feed triggers, adds a column, rebuilds a table | none | epoch kept (§3.2) |
| Journal or replication trigger change | none | separate `triggersCurrent` |
| Colo open-page expiry | none; ≈ 1 + `I_c`·δ/(A/4) DO reads per colo per A/2 | §3.4 |
| Burst of R keys over the exact window | touched + `1 − (1 − d)²` of older grants | §3.3 |
| Genuine change of N users or sessions | N, over one refresh period | the app's own write |
| Auth DO outage longer than A | all, as today's path fails anyway | — |
| Real gap; emergency rotation | all | below |

**Real gap or emergency rotation at the #217 target.** 10M grants become useless; refreshes arrive over one JWT period, ≈ 37,000/s offered against ≈ 390/s. §2.3's per-isolate admission (4 in flight) and the 503 with `Retry-After` uniform in [5, 30] s keep the DO at its ceiling instead of collapsing, and spread retries. Each DO renewal re-grants one client: the DO re-grants ≈ 23,000 clients per minute, so the last client recovers after ≈ 10M / 390 ≈ **7.1 h** (median ≈ 3.6 h). A client that cannot get through keeps its JWT until `exp` (≤ 4.5 min), then has none until its retry succeeds. That is an outage at 10M, which is why routine events never cause a real gap: it happens only after the operator turned the mode off, rolled back to a pre-feed release that rebuilt a table, restored storage, shipped a trigger coverage fix, or ran `--emergency`; in the first two, the fleet was already on the DO path. A lighter re-grant RPC (D-b1's direct SQL liveness read plus `claims`, without Better Auth's router or key decryption) would raise the ceiling for this case; it is a follow-up, not in these slices.

### 6.4 Older clients and existing deployments

- **Existing deployment turns the mode on:** no grants exist yet. Each client's next refresh takes the DO path, which issues a grant; from the one after, the Worker serves it. No migration, no client release.
- **Browsers on the app's origin** (cookie transport): with the cookie cache on (the default), they gain from slice b5 (§2.4); without it, from b4.
- **Older bearer SDKs** ignore `set-auth-grant`. On a custom domain the colo-cached grant serves them, and the Worker re-puts it as it slides, so they reach the DO about once per `reconfirmAfter` or slide, or when the entry is evicted or they change colo. On `*.workers.dev` they keep today's cost. They never break.
- **New SDKs against an older server** never send `x-ember-grant` (they send it only after a server sent a grant). No effect.
- **`session.updateAge: 0`** (slide on every request): every refresh takes the DO path, which slides it: correct, no gain.
- **Satellites (`remoteAuth`)**: they verify the origin's JWTs against its JWKS; Worker-minted tokens are signed by the same keys. Their revocation bound is `jwtTtl + B` (§4.5).

## 7. Invariants

Stated over the model's state (sessions, users, keys, the DO's mode), not over the feed, so the feed is checked, not assumed. `c` below is the DO time of a commit.

| # | Invariant |
|---|---|
| I1 | **Revocation bound.** No token is minted for session `s` at DO time later than `c + B`, where `c` deleted `s`, changed a claim column of `s`, shortened `s.expiresAt`, or changed or deleted its user. |
| I2 | **Claims bound.** Every minted token's claims equal those computed from `s` and its user at some DO time ≥ mint − B (≥ mint − `reconfirmAfter` for inputs outside them). |
| I3 | **`revokeSockets`.** Every token minted after a session-end commit has `iat × 1000 ≤ r.at` for every revocation its hook recorded (§5). |
| I4 | **Expiry.** No token is minted at or after `s.expiresAt` as it is in the DO at the mint. |
| I5 | **Binding.** No Worker mint for `s` without `s`'s row token in the request, picked by Better Auth's precedence. |
| I6 | **Provenance.** Every accepted grant was built by the DO in a durable answer, or derived by Worker refreshes from one, under a current grant key and epoch. |
| I7 | **Keys.** No Worker signs with key `k` later than `c_k + B`, where `c_k` retired or deleted `k`. |
| I8 | **Snapshot completeness.** For every snapshot a Worker uses, every row with `seq ≤ head` that ever commits is in it, in an exact page or the spill. |
| I9 | **Monotone `iat`.** Worker `iat` ≥ the grant's `iat`; tokens of a session created after a revocation are not refused by it. |
| I10 | **Fail closed.** Every failed check ends at the DO path; no check failure produces a token or a 401 by itself. |
| I11 | **Wire compatibility.** `/token`'s status codes and body are those of the DO path for the same session state, except for ≤ B after a revocation (I1), when the Worker may still answer 200. |
| I12 | **Mode authority.** After a DO boot that turns the mode off or finds a gap completes at `t_off`, no Worker mint uses a snapshot or grant of the earlier regime later than `t_off + B`. |
| I13 | **Stability** (D-b9). An atomic trigger re-create, a fold into the spill, or a colo cache expiry never makes the Worker stop serving a grant whose session and user were not written (spill false positives aside, which the model's exact spill excludes). |
| I14 | **Fresh after revocation.** A `client-fresh` refresh after a revocation of a live session's identity yields a token the revoking shard accepts. |

## 8. Model check

An explicit-state model checker in `packages/auth/test/refresh-model/`, landing in slice b2 (before the Worker path it checks), Node, pure state machines, like catalog.md §12.1 and e2ee's `review2` property test. It models the protocol, not the code; slice b4 adds a conformance test that replays the model's interesting traces against the implementation with fake clock, cache and DO faults.

**Actors.** The Auth DO (sessions, user, the feed rows, the spill, the safe point, the epoch, its mode and trigger state, keys, the grant key, the clock); two Worker isolates (snapshot, key cache, in-flight fetch, a static mode flag each); one colo cache (any page or grant ever served, plus forged entries); one client holding every grant ever issued to it (replay is free); one attacker holding a stolen token on some runs; one shard (revocations with its own clock).

**Steps.** A DO transaction (sign-in, sign-out, user update, org switch, slide, shortened expiry, key rotation, emergency rotation); opening and committing a transaction separately, with rows allocated inside and other transactions committing meanwhile (**interleaved runs**), or not (**serialized runs**); a DO boot (unchanged, atomic trigger re-create, mode off, pre-feed release with or without a table rebuild, mode on again); a fold into the spill and an age prune; a DO answer (page, spill, `signingKey`, `/token`), with the safe-point read and the session read as **separate steps** of `/token`; one RPC delivery; a cache put, get, eviction or poisoning; a Worker refresh (all checks of §2.3 in one step); a `client-fresh` refresh; a hook's `revokeSockets` delivery; a clock tick. Faults: DO crash (open transaction lost), RPC failure, cache miss, skew within ±S per actor, a transaction held open longer than B.

**Checker.** Breadth-first search over canonical states (isolates symmetric, grant sets sorted), time in integer ticks with A = 2, S = 1, B = 3, `reconfirmAfter` = 6, `jwtTtl` = 4, `forMs` = 8. Bounds: 1 user, 2 sessions, 2 isolates, 1 colo, 1 shard, ≤ 2 keys, page size 2, exact window 2 pages, ≤ 6 DO writes, clock ≤ 12 ticks; the spill is exact (no false positives). Safety: I1–I8, I10 and I12 in every state, for serialized and interleaved runs. Liveness, on the fault-free suffix: a live session's refresh is eventually served by the Worker with no DO call; I9, I13, I14. Target: under 2 minutes in CI.

**Seeded bugs.** The model describes the design, not one slice's code, so all 20 ship with it in b2, including those about behavior that later slices implement (14 and 20). Each must produce a counterexample within 30 s; one that does not means the model is too weak, and the run fails:

1. a feed check that skips `u:<sub>` (I2; I1 on a user delete);
2. `iat` taken from the Worker clock (I3);
3. a grant issued from a DO answer produced before its commit, with a crash in between (I6, then I1);
4. a stale feed treated as fresh: the age check removed, or done on the cache's TTL (I1);
5. a key cache that ignores the `k:` entry of an emergency rotation (I7);
6. the safe point read after the session read in `/token` (I1);
7. a safe head that ignores the open transaction (I8, interleaved runs);
8. a prune that deletes rows inside a page, with a cached page kept (I8);
9. a page or a cached grant accepted without its MAC (I5, I1);
10. a Worker `iat` allowed below the grant's (I9);
11. a session UPDATE trigger that ignores a shortened `expiresAt` (I4);
12. a boot after a pre-feed rollback that rebuilt a table keeps the epoch (I1);
13. the DO keeps serving pages after a mode-off boot dropped the triggers, epoch kept (I12, I1);
14. a Worker that ignores `RefreshDisabled` and keeps its last snapshot alive (I12);
15. the epoch bumped on an atomic trigger re-create (I13);
16. a cap prune that drops rows without folding them into the spill (I13 by the floor jump; I1 if `floor` is not moved);
17. a page's `at` = read time while the head is held back by an open transaction (I1, I3, interleaved runs);
18. an open copy of an older page combined with a newer head (I8, then I1);
19. a key cache that ignores `floor` after a fold pruned the `k:` row (I7);
20. `client-fresh` served by the Worker path (I14).

## 9. Test plan

| Slice | Tests |
|---|---|
| b1 | **Differential property test** (Node, real `betterAuth` with the DO SQLite adapter over `node:sqlite`): random sessions, users, organizations and `claims` functions; Better Auth's `getJwtToken` vs the Worker minter: same header, same payload modulo `iat`/`exp`, both verify against the same JWKS; registered names in `claims` dropped on both. `signingKey()` under `EMBER_AUTH_SECRET_R<n>` and the legacy secret; a missing key minted; the grant key generated once, wrapped at rest, stable across boots; imports non-extractable. Rotation while an isolate holds the old key: its tokens verify, the next fetch returns the new key, the grant key unchanged. |
| b2 | **Completeness matrix** in workerd (real `Auth` DO): every row of §3.1's writer table through its real endpoint or RPC writes its row in the same transaction; a rolled-back write leaves none; a slide, a no-op user write and a member change write none; a shortened expiry writes one. **Serialization probe** (review A's, as a regression test): a transaction that awaits a timer and a `fetch` delays a concurrent RPC; the safe point never passes an open transaction and its time is the transaction's start. **Spill**: folding, the filter's bits, age prune, the cap trigger under an older release (no prune). **Epoch**: kept on an unchanged boot, a re-create with a new session column, a table rebuild inside boot, a journal trigger change; changed when the epoch or a trigger was missing or `feed_cov` was lower. **Mode authority**: a `"do"` boot drops the triggers, table, spill and epoch in one transaction; `invalidations`/`signingKey` throw `RefreshDisabled`; `handle` adds no header. `x-ember-refresh`: binding from the loaded row (bad-signature bearer + valid cookie → bound to the cookie's token), no grant with an api-key header, `slide` for `updateAge: 0`, `dontRememberMe`, `deferSessionRefresh`; `x-ember-grant-reset` on an own write. Mixed versions. **The model** (§8), all seeded bugs. |
| b3 | `ember keys rotate --jwt --emergency` (CLI test with a fake runtime; the key gone from `/jwks`, the grant key replaced). Shard: `authExpired` carries `revoked` only for a revocation. `EmberClient` passes `{ fresh: true }` on it and retries a refused `auth` once. RN `EmberAuthClient`: `grantStore`, `set-auth-grant` handling, empty = drop grant and JWT, `fresh`; everything dormant against a server that sends no grant. |
| b4 | **Worker path** units: each check of §2.3 in order, each fallback reason, MAC tampering per field, cache poisoning, skew at ±S and beyond, snapshot composition, the spill check, the per-isolate admission and 503, `workerStats` counters; `emberAuthLazy` and `emberAuth` give identical answers (one shared module). **Colo coalescing**: N fake isolates with a fake cache and clock; DO reads per colo per A/2 within §3.4's bound. **Workerd e2e** in `examples/files-auth-jobs/test/singletons.test.ts`: "refresh with grant: `auth` 0" (exact counts warm; cold: `signingKey` 1, `invalidations` 1), an old client without a grant, a cookie client with `session_data` (DO path). **Revocation**: sign-out with a session-end hook calling `revokeSockets`; with `feedMaxAge: "2s"` a token minted inside the window is refused by the shard; the first refresh after B answers 401; a "member removed" `{ subject }` revocation followed by `fresh` re-auths. **Mode off** with a `worker`-mode Worker still running: no mint after B. **Conformance** replay of the model's traces. |
| b5 | Grant cookie attributes mirror the session cookie, cleared with it; `session_data` re-issued in both strategies and chunked, refused on a `cd` mismatch, absent cookie cache not created; a cookie-authenticated request after 10 Worker refreshes still verifies in the Worker. |

## 10. PR slicing

Each slice is ≤ ~1,500 non-test lines (tests and the model excluded) and leaves `main` releasable. Nothing reaches users until b4 exposes the public option, with one exception: b1's `definePayload` drops registered claim names (`iss`, `aud`, `exp`, `iat`, …) from `claims` in every mode. That is a fix: today such a `claims` function can override the 5-minute expiry (§11 row 14, release-noted).

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **b1. Keys and minter** | `Auth.signingKey()` (JWT key, grant key, safe point); grant key generation and wrapping; the Worker minter (`refresh/mint.ts`: import, cache, parity); static `jwtTtl` and issuer helpers; registered claims dropped in `definePayload` | the RPC method (reachable only through the binding, like `api("signJWT")`); `definePayload` dropping registered names changes tokens only for an app whose `claims` set `iss`/`aud`/`exp`/… (release note) | ~550 |
| **b2. Feed (DO side)** | table, triggers, safe point, epoch and gap detection, mode authority, spill, pages, `Auth.invalidations()`, `handle(…, { refresh, prev })`, `x-ember-refresh` (binding, `slide`), `x-ember-grant-reset`, the DO-side claims check; the probe test; the model; enabled by an internal `EmberAuthSettings` test flag only | the boot's separate feed `triggersCurrent` check (one read; drop DDL when absent is a no-op); `handle`'s optional argument, which older Workers never pass; the internal headers, which no current Worker asks for and b4's Worker strips | ~950 |
| **b3. Emergency rotation and client liveness** | `rotateJwks({ emergency })`, `ember keys rotate --jwt --emergency`, `EmberAuth.rotateKeys(env, { emergency })`; shard `authExpired.revoked`; `AuthTokenFetcher({ fresh })`; RN `grantStore`, grant handling and `fresh`; the examples' web clients | `--emergency` is a new flag; `revoked` is an additive frame field older clients ignore; SDKs send `x-ember-grant` only after a server sent a grant (none does yet) | ~650 |
| **b4. Worker refresh (bearer and colo)** | the public `ember.refresh` option and its static settings; Worker checks (§2.3) in one module shared by `worker.ts` and `lazy.ts`; feed tiers with coalescing (§3.4); `set-auth-grant`/`x-ember-grant` and the colo grant; `cookie-cache` fallback; admission and 503; `auth.fetch(request, env, ctx?)`; counters; contracts.md "Auth"; PLAN §9's D-b3 sentence | `sameStaticSettings` treats an absent `refresh` as equal (older CLIs; the DO decides, §6.1); the Worker strips the internal headers from every DO answer; the runtime passes `ctx` to `auth.fetch` (ignored by older auth packages) | ~1,300 |
| **b5. Cookie transport** | the grant cookie (§2.4), `session_data` re-issue bound by `cd`; contracts.md | only in `worker` mode | ~450 |
| **b6. Proof and docs** | the remote proof write-up (§12), docs pages, release notes | — | ~200 |

## 11. Public surface

Rows marked *behavior* add no name but change what an existing name does. Option C as proposed in #217, approved by the manager.

| # | Surface | What | Slice |
|---|---|---|---|
| 1 | `EmberAuthExtras.refresh?: RefreshSettings` | `type RefreshSettings = { mode: "do" \| "worker"; feedMaxAge?: Duration; reconfirmAfter?: Duration; feedRetention?: Duration }`, `type Duration = string \| number` (number = seconds). Defaults `"10s"` (2–60 s), `"24h"`, `"1h"`. Checked by `defineAuth` (`assertEmberExtras`) with §2.6's rules; embedded in the static settings. | b4 |
| 2 | `AuthStaticSettings.refresh?: { mode: "worker"; feedMaxAgeMs: number; reconfirmAfterMs: number; jwtTtlS: number; requireSignature: boolean; apiKeyHeader: string \| null }` | What the Worker needs without Better Auth. Absent: the Worker path is off. | b4 |
| 3 | `EmberAuthHook.fetch(request, env, ctx?)` / `EmberAuth.fetch`, `EmberAuthLazy.fetch` | Optional `ExecutionContext` for background feed refreshes. | b4 |
| 4 | HTTP: response header `set-auth-grant`, request header `x-ember-grant` (a grant, or `none`), cookie `<prefix>.session_grant` | §2.4, §5.1. The app's CORS must allow and expose them for cross-origin web clients. | b4, b5 |
| 5 | *behavior* `GET <basePath>/token` in `worker` mode | Served by the Worker when §2.3 holds; `/token` hooks run only on DO renewals (§2.6); `session_data` re-issued by the Worker from b5. Status codes and body unchanged (I11). | b4 |
| 6 | `AuthRpc.signingKey(): Promise<AuthSigningKey>` | `{ kid: string; alg: string; jwk: JsonWebKey; ep: string; seq: number; at: number; grant: { kid: string; key: string } }`. Internal. | b1 |
| 7 | `AuthRpc.invalidations(q: { from: number } \| { spill: number }): Promise<AuthFeedPage[] \| AuthFeedSpill>` | Page: `{ ep; kid; n; closed; head; at; floor; spill: { from; to } \| null; rows: string; mac: string }` (`rows` base64url of 14-byte records). Spill: `{ ep; kid; from; to; bits: string; mac }`. Throws `RefreshDisabled` when the DO does not serve the mode. Internal. | b2 |
| 8 | `AuthRpc.handle(request, plan?, opts?: { refresh?: boolean; prev?: string })` | §2.2. Internal. | b2 |
| 9 | `EmberAuth.workerStats()` | Gains `refreshes`, `refreshFallbacks: Record<RefreshFallbackReason, number>`, `feedReads: { do: number; colo: number }`, `claimsDrift`, with `type RefreshFallbackReason = "client-fresh" \| "api-key" \| "cookie-cache" \| "no-token" \| "no-grant" \| "bad-grant" \| "token-mismatch" \| "expired" \| "slide-due" \| "reconfirm" \| "feed-stale" \| "feed-epoch" \| "feed-floor" \| "spilled" \| "invalidated" \| "iat-behind" \| "no-key" \| "no-issuer" \| "do-disabled" \| "error"`. | b4 |
| 10 | `ember keys rotate --jwt --emergency`; `AuthRpc.rotateJwks(opts?: { emergency?: boolean })`; `EmberAuth.rotateKeys(env?, opts?)` | §4.3. Destructive: tokens signed with the old key stop verifying as verifiers refresh their JWKS; every grant falls back once. | b3 |
| 11 | `AuthTokenFetcher` gains `(opts?: { fresh?: boolean })`; shard frame `authExpired` gains `revoked?: true`; RN `EmberAuthClientOptions.grantStore?: GrantStore \| false` (default: memory) with `interface GrantStore { get(): Promise<string \| null>; set(grant: string): Promise<void>; clear(): Promise<void> }`; web SDK option `grantHeader?: "same-origin" \| "always" \| "never"` (default `"same-origin"`) | §5.1, §2.4. A grant is not a credential, so it needs no SecureStore; `TokenStore` (`packages/react-native/src/storage.ts:22-26`) is unchanged. | b3 |
| 12 | *behavior* PLAN §9, contracts.md "Auth" | D-b3's sentence; the refresh contract and §2.6's items; read-your-writes for new SDKs (§5.1). | b4 |
| 13 | Singleton test scenarios | `refreshRenew` (`auth.handle`), `refreshFeed` (`auth.invalidations`), `refreshKey` (`auth.signingKey`), with exact counts in `singletons.test.ts` (§13). | b4 |
| 14 | *behavior* `definePayload` | Registered names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) returned by `claims` are dropped in every mode (§2.6); release note. | b1 |

All new types use `unknown` over `any` and are exported from `@freecorps/ember-auth` and `/lazy` (dx.md §3.4).

## 12. Remote proof

**Inside the bench envelope** (slice b6, needs the owner's authorization, PLAN §18): re-run auth-r7's refresh steps (`docs/spikes/remote/scripts/auth-r7.ts`, `workers/authgen.js`) on `*.workers.dev` with `ember.refresh.mode: "worker"`:

- c = 20, 50 and 100, 20 s each, 200 sessions, agents in `enam`; every agent keeps a grant per session from `set-auth-grant` and sends it.
- **Expected:** throughput tracks the agents (no plateau at 390/s); Auth DO requests during the steady part ≈ isolates / 5 s for feed reads plus isolates / 600 s for keys, ≪ 1 % of refreshes; Worker CPU per refresh ≈ 0.6 ms (+ ≈ 15 µs).
- **Revocation:** mid-step at c = 50, sign out 10 sessions through `/sign-out`; record per session the time from the sign-out's response to its last 200 and its first 401 across agents. Expected: last 200 ≤ B = 11 s, every request after it 401.
- Same envelope as slice (a): ≤ 240,000 requests, cost ≈ $0.10.

**Draft for #283** (replaces (C) once b4 lands; needs a custom domain on an `ember-bench-*` zone of the FreeCorps account):

> ### #217 (C): JWT refresh at 10M-client rate, Worker-side
>
> **Claim.** With `ember.refresh.mode: "worker"` on a custom domain, refresh throughput is bound by Worker isolates, not by the `Auth` DO: 33,000 refreshes/s held, and a session ended during the hold stops refreshing within B = 11 s.
>
> **Expected result.** 33,000/s held for 5 minutes with p99 < 100 ms. Auth DO requests: feed reads ≈ Σ over colos of (1 + busy isolates/25) per 5 s (agents in `enam` hit few colos with many isolates each: ≈ 15/s at 5 colos and 1,500 busy isolates), key fetches ≈ isolates / 600 s, renewals ≈ 0 (no session reaches its slide or `reconfirmAfter` in 7 minutes). Revoked sessions: last 200 ≤ 11 s after sign-out. A second agent group that ignores `set-auth-grant` (older SDKs) is served from the colo-cached grant after its first refresh.
>
> **Setup.** As slice (a)'s script, plus a custom domain (route to the Worker, so the Cache API works); 10,000 sessions signed up in advance; ≈ 1,700 agents, one loop each (90 % carrying grants, 10 % not); a 2-minute ramp, a 5-minute hold; during the hold sign out 100 sessions and measure, per session, the last 200 and the first 401 of refresh and the first `unauthenticated` of a `sensitive` call (expected immediate). Read analytics before teardown: Worker per-second counts, Auth DO requests and CPU, and through a debug route each isolate's `workerStats` (fallback reasons, `feedReads`) with its `cf.colo`.
>
> **Expected cost.** 13.9M Worker requests ($4.20 at $0.30/M); Auth DO requests ≈ 0.1M ($0.02); rows written ≈ 0 (`/token` is exempt from the rate limiter; Worker refreshes touch no DO); agents ≈ 714k agent-seconds ≈ 90k GB-s ($1.10). Total ≈ **$6**. **Cap: $15**; abort if the first 30 s project above it.
>
> **Pass/fail rule.** Pass when, over the hold: every second serves ≥ 33,000 refreshes with < 0.1 % errors and 0 CPU-exceeded invocations; p99 < 100 ms; Auth DO requests < 0.5 % of refreshes; per colo, DO feed reads per 5 s average ≤ 1 + its busy isolates / 25 (§3.4's coalescing bound with δ = 100 ms); every revoked session's last 200 is ≤ 11 s after its sign-out and its `sensitive` calls fail at once; teardown verified by listing. Fail otherwise, with the numbers that show what bound it (Worker CPU, isolate count, feed reads per colo, fallback reasons). Invalid, re-run at most once: the agents did not offer 33,000/s.

## 13. Open questions

Only what changes a PLAN decision:

1. **D16.** The proposal asked for a D16 allowlist entry. This note's reading: D16 covers requests routed to non-global shards, and `/api/auth/token` is not one (both reviews agree), so the counts go into new `singletons.test.ts` scenarios (§11 row 13) and D16's allowlist is unchanged.

Follow-ups, not in these slices: verifiers consulting `k:` rows for emergency-rotated `kid`s (bound B instead of ≤ 15 min); `/get-session` returning a grant and its `set-auth-jwt` from the Worker (`auth.ts:268`); the lighter re-grant RPC of §6.3; numeric `jwtTtl` in `"do"` mode (§2.6); #243 (pre-warm on "refresh (JWT mint)") moves to the Worker minter, and #235's auth commands write through the adapter, so the triggers cover them.

## Appendix A: review resolutions

### Round 1

Manager decisions D-b6–D-b9 plus reviews A and B of revision 1 (8def85ca). Section numbers refer to revision 2; B's nits are numbered n1–n6 in the order of its list.

| ID | Defect | Resolution | Sections |
|---|---|---|---|
| A-B1 | Grants keyed on the env secret: a leaked secret mints JWTs for anyone, and generation 0 is never removed | D-b6: random grant key in the DO, wrapped at rest like the JWKs, sent with `signingKey()`, own `kid`, replaced by `--emergency`; threat model restated | §0, §2.1, §4.1, §4.3, §4.5 |
| A-M1 | `th` hashed from the request's bearer while Better Auth may use the cookie: XSS binds the victim's session to a known string | The DO builds the grant from the session row Better Auth loaded; check 1 follows the bearer plugin's precedence; b2 test | §2.2, §2.3, §4.5, §9 |
| A-M2 | Mode off or divergence: Workers keep minting with no tracking | D-b8: DO authority, epoch deleted with the triggers, `RefreshDisabled` → fallback; proof; I12; bugs 13–14 | §3.2, §6.1, §6.2, §7, §8 |
| A-M3 | Safe head with a fresh `at` breaks the bound under interleaving | D-b7: safe point's time is when the head became safe; probe shipped as a regression test; proof for both cases; bug 17 | §0, §3.2, §3.5, §5, §8, §9 |
| A-M4 | Invariants over feed rows: bugs 11–12 cannot fail | Invariants restated over the model's state; I12–I14 added | §7, §8 |
| A-M5 | Key cache ignores `floor`: a leaked key is used for K after a mass revocation | `key.seq ≥ P.floor` required, refetch otherwise; bug 19 | §4.2, §8 |
| A-M6 | Routine deploys and mass invalidations stampede the DO | D-b9: epoch only on a real gap, separate feed check, spill, herd table with loads | §3.2, §3.3, §6.3 |
| A-M7 | Refresh after a live session's revocation is backdated and refused | `authExpired.revoked` → `fetchToken({ fresh })` → `x-ember-grant: none` → DO path; retry once; I14, bug 20 | §5.1, §7, §8, §11 |
| A-m1 | Dev claims check flags legitimate changes | The DO runs the comparison over its own feed up to `h0` | §2.5 |
| A-m2 | Expiry not exact (Worker clock) | Check 5 uses `now + S`; I4 against the DO's `expiresAt` | §2.3, §3.5, §7 |
| A-m3 | `AuthSigningKey` has no epoch | `ep` added | §4.1, §11 |
| A-m4 | `max(seq)` can go backwards after a prune | Head from `sqlite_sequence` | §3.2 |
| A-m5 | Skipped `/token` hooks are a contract | Contract item and boot warning | §2.6 |
| A-m6 | Claims from the organization row stale for 24 h | Rejected: `claims` receives only `{ session, user }` (`define.ts:21-29`), so an org read needs I/O, the "anything else" class that `reconfirmAfter` bounds; no member or org trigger | §2.6, §3.1 |
| A-m7 | Colo cache has no coalescing | D-b9: jittered thresholds, read-before-fetch, recomputed load, #283 rule | §3.4, §12 |
| A-n1 | Expiry comparison depends on the date format | `julianday` | §3.1 |
| A-n2 | Registered claims stripped from the grant only | Dropped in `definePayload` for both paths | §2.6, §4.4 |
| A-n3 | CORS wording; `adminRevoke` citation | Fixed | §2.4, §3.1 |
| B-B1 | Safe head paired with a fresh `at` | As A-M3 (D-b7) | §3.2, §3.5 |
| B-B2 | Mode off or rollback leaves a feed recording nothing | As A-M2 (D-b8) | §3.2, §6.2 |
| B-M1 | Any trigger re-creation bumps the epoch; herd at scale | As A-M6 (D-b9); real-gap recovery stated (≈ 7.1 h at 10M) with admission and jittered 503 | §2.3, §3.2, §6.3 |
| B-M2 | Colo tier stampedes | As A-m7 (D-b9) | §3.4, §12 |
| B-M3 | `session_data` no longer renewed | b4 sends cookie-cache clients to the DO (today's cost); b5 re-issues `session_data` bound by `cd`; costs both ways | §2.4, §10 |
| B-M4 | `updateAge: 0` signs active users out | `slide` = 0 only for the never-slide cases; otherwise due at once | §2.2, §6.4, §9 |
| B-M5 | No read-your-writes for own claim changes; stuck re-auth | `x-ember-grant-reset` on own writes; SDKs drop grant and JWT; `fresh` after `authExpired.revoked` | §5.1 |
| B-M6 | Grant not bound to the session the DO used; api-key | As A-M1; no grant with the api-key header or a non-session token | §2.2, §2.3 |
| B-M7 | Snapshot assembly across pages unspecified | Composition rule: closed copies below the newest page; bug 18 | §3.3, §8 |
| B-m1 | Registered claims: Worker and DO tokens diverge | As A-n2 | §2.6 |
| B-m2 | Numeric `jwtTtl` is an absolute `exp` | One `Duration` type (string or seconds); numeric `jwtTtl` refused in `worker` mode | §2.6, §11 |
| B-m3 | No lower bound tying `jwtTtl` to B | `jwtTtl ≥ 4 · (A + S + 1 s)`; "+ 1 s" stated | §2.6, §5 |
| B-m4 | Slide columns and member rows in the claims contract | Contract excludes `expiresAt`/`updatedAt`; member triggers dropped | §0, §2.6, §3.1 |
| B-m4b | `/token` hooks skipped | As A-m5 | §2.6 |
| B-m5 | `x-ember-grant` breaks cross-origin preflight | Sent same-origin by default, opt-in otherwise, retry without it once | §2.4, §11 |
| B-m6 | Grant cookie attributes; not cleared at sign-out | Mirrors the session cookie; expired with it | §2.4 |
| B-m7 | RN `TokenStore` holds one string | Separate `GrantStore`, memory by default | §11 |
| B-m8 | Writer table errors; sizing ignores sign-in user writes | Rows corrected; user trigger ignores `updatedAt`-only writes; sizing redone | §3.1, §3.3 |
| B-m9 | The Auth DO's alarm belongs to the outbox | Age prune runs in `invalidations()`; the cap is a trigger | §3.3 |
| B-m10 | `signingKey()` is not "exactly" `api("signJWT")`; satellites | Restated; emergency rotation ships in b3, before the mode; satellites `jwtTtl + B` | §4.5, §6.4, §10 |
| B-m11 | Page MACs carry no secret generation | Moot under D-b6: pages carry the grant key's `kid` | §2.1, §3.3 |
| B-n1 | I11 contradicts I1 | I11 qualified | §7 |
| B-n2 | "Expiry is exact" | As A-m2 | §3.5 |
| B-n3 | "Holds nothing the JWT does not" | Restated | §2.1 |
| B-n4 | Colo grant cost for older SDKs | Restated | §6.4 |
| B-n5 | Citations (`sign.mjs`, `apiKeyById`) | Fixed | §2.2, §4.1 |
| B-n6 | `sameStaticSettings` vs "absent = do" | The Worker path needs `worker` in the static settings; the DO decides the rest | §6.1, §10, §11 |
| Slicing | b3 not releasable; emergency rotation late; b3 over budget | Re-cut into b1–b6; emergency rotation and client liveness (b3) before the mode (b4); cookie transport split out (b5) | §10 |
