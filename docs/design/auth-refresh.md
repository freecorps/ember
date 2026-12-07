# Worker-side JWT refresh: a signed refresh grant and an invalidation feed (#217 slice b)

> **Status:** design, not implemented (revision 4). Slice (b) of #217, part of epic #250 (Hyperscale 0). Slice (a) measured today's path (`docs/spikes/remote/auth-r7.md`, PR #286). Slice (c) (sharding the `Auth` DO) is out of scope. Until the slices in §10 land, contracts.md "Auth" describes the code; each slice updates it for what it ships. The public surface (§11) is option C of #217's own proposal, approved by the manager; §13 lists only what changes a PLAN decision. Review rounds 1–3 and how each finding was resolved: [Appendix A](#appendix-a-review-resolutions). Code is cited at `origin/main` a5841121; `BA:` is `better-auth@1.7.28/dist/`.

**Goal.** A signed-in client refreshes its 5-minute JWT without a call to the single `Auth` DO in steady state, so refresh throughput scales with Worker isolates (33,000/s for 10M clients) instead of stopping at ≈ 390/s. Revocation stays bounded and stated; `sensitive` stays exact; no routine event sends the fleet back to the DO at once (D-b9).

## 0. Decisions

Manager's decisions (2026-12-06; D-b10–D-b19 on 2026-12-07):

| # | Decision |
|---|---|
| D-b1 | **Option C: a signed refresh grant plus an invalidation feed.** Option A (the Worker signs; the DO checks liveness with a direct SQL read, like `lookupSession`) is C's fallback path, which every failed check takes. *(Revision 2: the DO path of §2.2 checks liveness through Better Auth's `/token`; a direct-SQL re-grant is §6.3's follow-up.)* Option B (per-isolate liveness cache) and option D (sharded session index) are rejected; D belongs to slice (c). |
| D-b2 | **Opt-in:** `ember.refresh.mode: "worker"` in `auth.config.ts`, off by default (`"do"`). Flipping the default is a later slice outside this note. The `/token` wire contract is unchanged: it answers `{ token }` with the same status codes. The grant response header, request header and cookie are additive. *(Revision 3, D-b13: the Worker never answers a status the DO path would not; overload is absorbed by holding requests, not by a 503.)* |
| D-b3 | **`sensitive` stays exact:** every check still goes through `Auth.lookupSession`, and PLAN §9's 5-minute TTL text stays. PLAN §9 gains one sentence: *in `worker` mode a revoked session can be refreshed for at most the feed bound B (§3.5, default 11 s), and every token the Worker mints sets `iat` no later than the safe point it checked (the snapshot's or the grant's own, §5), so `revokeSockets`' "issued before" rule still refuses it.* That sentence lands with the slice that ships the mode (b5 since revision 3); this PR only adds a pointer to this note. |
| D-b4 | **`claims` in `worker` mode** must be a function of the session and user columns other than `session.expiresAt`/`updatedAt`, `user.updatedAt` and the app's `ignoreColumns` (`claims` receives only `{ session, user }`, and a slide writes no row), or the app accepts staleness up to `reconfirmAfter` (default 24 h). This is a contract item (§2.6), with the cheap dev-time check of §2.5. A change to the `claims` **code** is D-b10's. |
| D-b5 | **The Cache API is an optimisation, never required for correctness.** Every cache miss, stale feed or thrown error falls back to the DO path. On `*.workers.dev` (no Cache API) client-carried grants still cost 0 DO calls per refresh; feed reads cost isolates / (A/2) instead of ≈ colos / (A/2) (§3.4). |
| D-b6 | **The grant and feed MAC key is random, generated and stored in the Auth DO** (§2.1), not derived from `EMBER_AUTH_SECRET`. It travels to isolates with the signing key (`signingKey()`), carries its own `kid`, and is replaced only by the emergency rotation. A leaked env secret forges no grant and no feed page. Residual: code running in the Worker can still mint, as today. At rest it is wrapped under the secret's newest generation, which D-b12 keeps current. |
| D-b7 | **workerd serializes the DO's async `transaction()`** (review A's probe: a second RPC waited for a transaction that awaited a timer or a `fetch`), so open-transaction interleaving cannot happen today. The defense stays and is made correct: a feed answer's freshness time is the time its head became safe, not the read time (§3.2); b2 ships the probe as a regression test; the bound's proof holds in both cases (§3.5). |
| D-b8 | **The Auth DO is the authority on the mode, not the Worker's flag.** The DO serves the feed, keys and grants only while its own boot installed the triggers; dropping the triggers deletes the feed epoch in the same transaction; a Worker that finds the DO refusing falls back to the DO path. Mode off bounds revocation at once, across gradual deploys and rollbacks (§6.2, I12). |
| D-b9 | **No routine event sends the fleet back to the DO at once**, as a requirement with a stated bound (§6.3): an atomic trigger re-create keeps the epoch, only a real gap changes it (§3.2); a burst that overflows the page cap degrades in proportion to what it touched (§3.3); fallbacks after a real gap are spread and their DO load and recovery time stated; the colo cache coalesces per isolate with jittered expiry (§3.4). |
| D-b10 | **An app-declared `claimsVersion`** (integer in `ember.refresh`, default 0) is carried in every grant (`cv`). The Worker refreshes only a grant whose `cv` equals the DO's current one (served in every page); any other grant takes the DO path, spread over `claimsRollout` (§2.3 check 7, §2.6). b7 folds `session.cookieCache.version` into the same value. Contract: **bump `claimsVersion` when a `claims` change must reach tokens before `reconfirmAfter`.** A bump is a planned fleet-wide renewal, admitted and spread like D-b9, with its load and recovery time stated (§6.3). The deploy's version id is not used: every deploy would send every client back to the DO. |
| D-b11 | **Every DO fallback goes through admission, whatever its reason** (§2.3). A cold isolate first fetches its key and snapshot (single-flight; the snapshot from the colo cache when it has one) before it decides any request, so a deploy costs about one key fetch and one feed read per isolate, not one DO renewal per request (§6.3). *(Revision 4: the key answer carries the open page, so a cold isolate makes one DO call, §4.1.)* |
| D-b12 | **The grant key `Kr` follows secret rotation.** Every `--auth-secret` rotation re-wraps `Kr` and the newest live JWT key under the newest generation in one DO transaction, and the CLI deletes old generations only after the DO confirms it; a boot that finds either wrapped under an older generation re-wraps it. *(Revision 4: the boot re-wrap is the safety mechanism, since a DO learns a new generation only by booting with it; `rotateJwks` re-wraps `Kr` and reports `wrappedUnder` as the CLI's confirmation, §4.3.)* A `Kr` that cannot be unwrapped is a real gap (D-b14): logged, counted, shown by `ember keys status`, recovered by an emergency rotation (§4.3). |
| D-b13 | **No new status from `/token`.** `examples/files-auth-jobs/web/src/auth.ts:86-88` turns every non-401 answer into `null`, which `EmberClient` treats as a sign-out (`client.ts:1393-1402`), so a 503 is not transient for all clients. Admission holds an excess request in the Worker for a bounded, jittered time and then sends it to the DO anyway (§2.3). b4 makes that example throw on a non-401, as the e2ee example and the RN client already do, because today's DO overload errors hit the same code. |
| D-b14 | **Recovery after a real gap at 10M clients (≈ 7 h) is a stated limitation of slice (b).** Slice (c), sharded Auth, lifts it: the fallback ceiling scales with the number of Auth shards. The events that cause a real gap, each with its operator note, are listed in §6.3. (b) does not try to solve it. |
| D-b15 | **Convergence.** Revision 4 is the last full design round. After it, one targeted re-check verifies only the round-3 fixes and the text they changed; later rounds fix only the specific defect reported; extending the model goes to the slices' reviewers. |
| D-b16 | **The page that holds the head is never pruned** (§3.3 prune, I16). A quiet hour, a prune and one unrelated write is seeded bug 28, reachable in the protocol job (§8). |
| D-b17 | **A Worker mint's `iat` comes from what the snapshot provably covers, not only from its age.** Every grant carries its own safe point (`seq`, `at`); the Worker mints from the effective point `E = (max(seq, P.head), max(at, P.at))`, the grant's own when the snapshot does not reach `seq` (§2.3 checks 7 and 9, §5). The same rule covers keys (§4.2). No normally refreshing client is sent to the DO: the DO path is first grants only at every refresh interval (§5, simulation). |
| D-b18 | **Cookies follow the transport** (§2.4). A request whose bearer verifies is a bearer request whatever cookies it carries: the Worker ignores `session_data` and sets no cookie. b5–b6 serve bearer requests only; the cookie transport, with the exact session-cookie name, arrives in b7. A cookie request with the cookie cache on whose `session_data` is missing takes the DO path once (`cookie-cache-missing`), which re-creates it. |
| D-b19 | **`claimsRollout` defaults to `"auto"`**: `W = min(n / 150 s⁻¹, reconfirmAfter)`, `n` the DO's session-count estimate at the boot that records the new version, so a bump adds at most 150 renewals/s. An explicit window shorter than that is warned about by the DO at boot and by `ember deploy` (§2.6, §6.3). |

Design decisions this note makes (R = refresh):

| # | Decision |
|---|---|
| R1 | The grant is an HMAC token (`eg1.<kid>.<payload>.<mac>`) under the DO-held grant key `kid` (§2.1). The DO builds the first grant itself from the session row Better Auth loaded (§2.2); it carries the JWT payload the DO signed, so the Worker never runs `claims` or loads Better Auth. |
| R2 | The DO reads its **safe point** (head, time) **before** it reads the session (§2.2), and every feed answer carries a safe point: no row at or below the head can still commit, and every row above it commits at or after the time (§3.2). |
| R3 | The Worker accepts a feed snapshot only by its own age check on the DO time it carries (`now − at ≤ A`), never by a cache TTL. The bound does not depend on the Cache API (§3.5). |
| R4 | Every feed row on the wire is a keyed hash, never an id; every page is MACed; pages are pruned whole; rows past the cap are folded into a spill filter, never dropped, and leave the spill by folded page, so its size is bounded (§3.3). |
| R5 | Worker-minted `iat` = `floor((E.at − S) / 1000)` for the effective safe point E of the grant and the snapshot (D-b17), never below the grant's `iat` (§5). |
| R6 | A **feed epoch** changes only at a boot that finds a real gap: the epoch or a feed trigger missing, or a coverage version different from the code's (§3.2). |
| R7 | The client can force the DO path (`x-ember-grant: none`) after a revocation refusal, and a DO answer that wrote the caller's own `s:`/`u:` rows resets the caller's grant (§5.1). |
| R8 | A grant is issued only for a session that is a row of `session` with that id and token, checked by SQL at issuance, never by the token's shape (§2.2). |
| R9 | A snapshot takes its head only from a response that contains the head's page, and covers a grant only when every page between the grant's `seq` and the head is present (§3.3). |

## 1. Today

`GET <basePath>/token` with `Authorization: Bearer <session token>` (the RN client, `packages/react-native/src/auth.ts:315-331`, and the examples, `examples/files-auth-jobs/web/src/auth.ts`) or with the session cookie:

1. **Worker** (`packages/auth/src/worker.ts:707-722`; the lazy path does the same without Better Auth, `lazy.ts:217-253`): `/jwks` from the verifier's cache, the Turnstile gate, the password plan (none for `/token`), then `stub.handle()`. The Worker checks nothing about the session.
2. **Auth DO** `handle` → `strictSessionRequest` forces `disableCookieCache=true` on `/token` and `/get-session` (`options.ts:134-151`), so a JWT is never minted from the cookie cache (`options.ts:161-163`).
3. Better Auth's `/token` (`BA:plugins/jwt/index.mjs:141-158`) runs `sessionMiddleware`: the bearer plugin turns a bearer that verifies into a signed cookie, and otherwise leaves the request alone, so the session cookie is used (`BA:plugins/bearer/index.mjs:30-45`); `findSession` reads the session and user (`BA:api/routes/session.mjs:155`); once per `updateAge` (1 day, `BA:context/create-context.mjs:147`; `0` means every request) it slides `expiresAt` with a write (`session.mjs:181-213`); every answer re-sets the `session_data` cookie cache (`session.mjs:224`). `getSessionFromCtx` then stores the answer's session, the slid one after a slide, in `ctx.context.session` (`session.mjs:249-277`).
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

- **Grant key** `Kr` (D-b6): 32 random bytes generated by the Auth DO at the first install of the feed (§3.2; in b1, at the first `signingKey()` under the internal test flag, §10) and stored in `_ember_auth_meta('grant_keys')` as `{ kid, key }` (`kid` = 8 random hex characters). At rest it is wrapped in Better Auth's `symmetricEncrypt` envelope, exactly like the JWK private keys (`sign.mjs:65-70`), so the stored row alone forges nothing either; the key itself is random, not derived from any secret generation. The envelope names the generation that wrapped it (`$ba$<v>$`), and `symmetricDecrypt` refuses a generation that is no longer bound (`BA:crypto/index.mjs:49-54`), so D-b12 keeps it on the newest one (§4.3). `Kg`, `Kc`, `Kf` = HKDF-SHA256(ikm = `Kr`, salt = `"ember"`, info = `"ember/refresh-{grant,cache,feed}/v1/" + project`), derived once per isolate per `kid`. Only `--emergency` (§4.3) replaces `Kr`; then the old `kid` is deleted at once.
- `mac` = HMAC-SHA256(`Kg`, `"eg1." + kid + "." + payload`). An unknown `kid` is a fallback (`bad-grant`), never an error.
- `payload` = UTF-8 JSON:

| Field | Meaning |
|---|---|
| `v` | 1 |
| `sid`, `sub` | session id and user id, from the row Better Auth loaded (§2.2) |
| `th` | first 16 bytes of SHA-256 of that row's `token` |
| `cd` | first 16 bytes of SHA-256 of the `session_data` content the same DO answer set (§2.4), or absent |
| `cv` | the DO's claims version when it signed `p` (D-b10, §2.6) |
| `ep` | feed epoch (§3.2) |
| `seq` | feed position at which liveness and claims were last established |
| `at` | DO time (ms) paired with `seq` as a safe point: every row above `seq` commits at or after `at` (§3.2, §5) |
| `iat` | floor (seconds) for Worker mints: the last Worker token's `iat`; after a DO renewal `floor((at − S)/1000)`, after a `client-fresh` one the DO JWT's own `iat` (§5) |
| `exp` | session `expiresAt`, ms |
| `slide` | DO time (ms) at which the session is next due to slide; 0 = never slides on a GET (§2.2) |
| `conf` | DO time (ms) of the last DO confirmation; never moved by the Worker |
| `p` | the JWT payload the DO signed, minus registered claims (§2.6) |

A grant is ≈ 575 bytes with Ember's default claims. It is not a credential: without the session token it is useless (`th`). It holds the JWT's claims plus session timing (`exp`, `slide`, `conf`, `seq`), nothing secret. It is not encrypted.

### 2.2 Issuing (the DO path)

In `worker` mode the Worker forwards every auth request with one RPC option: `stub.handle(request, plan, { refresh, prev? })`, `refresh: true` on `/token` and `false` elsewhere (`prev`: the grant the request carried, for §2.5). The DO adds internal headers only when the option is present, so an older Worker never receives one. With it, and only while the DO itself serves the mode (D-b8, §3.2), the Auth DO:

1. reads the **safe point** `(h0, at0)` synchronously, **before** Better Auth runs (R2). A revocation that commits after `at0` but before the session read makes the read fail (401, no grant); one that commits after the session read has a row above `h0`.
2. runs the endpoint unchanged (hooks, slide, cookie cache, rate limiter, all as today). Ember's session plugin captures, in an after-hook, the session object Better Auth actually used (`ctx.context.session`, which holds the slid session after a slide, `session.mjs:218-222,277`).
3. on a 200 of `/token`, or of `/get-session` when Better Auth's JWT plugin set `set-auth-jwt` (its after-hook signs a JWT there, `BA:plugins/jwt/index.mjs:193-206`), builds and MACs the grant itself and returns it in the internal header `x-ember-refresh`, with `sid`, `sub`, `th` from the captured session's row (never from the request), `seq` = `h0`, `at` = `conf` = `at0`, `cv` = its current claims version, `p` from the JWT it signed, `iat` = `floor((at0 − S)/1000)` (the JWT's own `iat` on a `client-fresh` request, §5), `cd` from the `session_data` it set. **No grant** unless `SELECT 1 FROM session WHERE id = ? AND token = ?` finds the captured `(id, token)` (R8): that excludes the api-key plugin's synthetic session, whose `token` is the key itself (`@better-auth/api-key/dist/index.mjs:2466-2470`), and any plugin that synthesizes a session, whatever the key's shape or the header it came in. No grant either when `p` would exceed 3,000 bytes.
4. sets `slide`: 0 only when Better Auth never slides this session on a GET: `dontRememberMe`, `disableSessionRefresh`, `deferSessionRefresh` (`session.mjs:172-192`). Otherwise `slide = max(expiresAt − expiresIn + updateAge, at0)` (`session.mjs:183`), so with `updateAge: 0` a slide is due at once and every refresh takes the DO path, which slides it, as today.
5. on any answer during which the head advanced, adds `x-ember-grant-reset` when the caller wrote its own rows (§5.1).
6. **Final check.** As the answer leaves (after the endpoint's last await, synchronously, so no other event runs in between), re-runs R8's `SELECT 1 FROM session WHERE id = ? AND token = ?` on the captured row. A miss means a session end committed after the session read: `/token` answers Better Auth's 401 and `/get-session` its no-session answer, without `set-auth-jwt` and without a grant. This closes the race in which the app's `claims` awaits a `fetch` while a sign-out commits (§5 step 1).

The Worker strips both internal headers from every DO answer and moves the grant to the transports (§2.4). An older DO ignores the extra argument and sends no header: no grant. An older Worker never passes it, so no header is produced. The grant leaves the DO only with its answer, after the answer's writes are durable (output gate; §8 seeded bug 3). The lazy DO forwards every argument (`...args`, §10 b1; today it forwards fixed arguments, `lazy.ts:171-191`).

### 2.3 Refreshing in the Worker

A `/token` request (GET, after the Turnstile gate, in `worker` mode, with a static issuer) is served by the Worker when **every** check below holds, in this order (cheapest first). The first failure sends the request down the DO path of §2.2, through admission (below), and counts the reason (`RefreshFallbackReason`, §11):

1. **Token.** `x-ember-grant: none` → `client-fresh` (§5.1). One of the api-key plugin's headers (`apiKeyHeaders`, every configuration's) → `api-key`; with a `customAPIKeyGetter` configured the Worker path is off (`api-key` for every request, logged once at boot), since the Worker cannot tell what the getter reads. Then the token Better Auth would use, by the bearer plugin's own precedence: a bearer that verifies (signed `<token>.<sig>` under the secret, URL-decoded; raw only when the app's bearer plugin lacks `requireSignature`) makes a **bearer request**, whatever cookies it also carries (D-b18); else, from slice b7, the signed session cookie under the exact name of the static `cookie` settings makes a **cookie request**. A cookie request with the cookie cache on (static `cookieCache`) and no `session_data` → `cookie-cache-missing`; one whose `session_data` b7 cannot re-issue → `cookie-cache` (§2.4). None, or a session cookie before b7 → `no-token`.
2. **Grant.** One grant from, in order: the `x-ember-grant` header, the grant cookie, the colo cache entry `Kc(token)` (§2.4). Else `no-grant`.
3. **MAC** valid under a known `kid`, `v` = 1, JSON well formed. Else `bad-grant`.
4. **Binding.** `th` = SHA-256(token)[0..16]. Else `token-mismatch`.
5. **Session time.** `exp > now + S`, and `slide` = 0 or `slide > now + S`. Else `expired` or `slide-due`.
6. **Reconfirm.** `now − conf ≤ reconfirmAfter`. Else `reconfirm`.
7. **Feed snapshot** P (§3.3–3.4): P's epoch and `kid` are current and the grant's; `−S ≤ now − P.at ≤ A`. Then the **effective point** E (D-b17, §5): when `seq > P.head`, P holds nothing after `seq` and `E = (seq, at)`, the grant's own; otherwise P must cover the grant (R9, §3.3): every page from `page(max(seq, P.floor))` to `page(P.head) − 1` present as a closed copy, and, when `seq < P.floor`, `seq` in the spill range of the filter that matches P's `spill` with neither bit set; then `E = (P.head, max(at, P.at))`. Finally `now − E.at ≤ A`. Else `feed-stale`, `feed-epoch`, `feed-floor` (a missing page or a filter that does not match: the next fetch fixes it) or `spilled`. **Claims version:** `grant.cv = P.cv`, or `now < P.cvAt + frac(Kc("cv:" + sid)) · P.cvW` (the grant's turn in the rollout has not come). Else `claims-version`.
8. **Invalidations.** No row in `(seq, E.head]` for `Kf("s:" + sid)`, `Kf("u:" + sub)` (an empty range when `E` is the grant's own point). Else `invalidated`.
9. **`iat`.** `iat' = floor((E.at − S) / 1000) ≥ grant.iat` (R5). By construction this fails only for a grant a `client-fresh` renewal issued less than about A + S earlier (§5). Else `iat-behind`.
10. **Key.** A cached signing key valid by §4.2. Else `no-key` (the fetch runs single-flight).

Then the Worker mints the JWT (§4.4) with `iat'`, `exp = iat' + jwtTtl`, and returns the grant `{…grant, seq: E.head, at: E.at, iat: iat'}` MACed under the current `kid`. Sliding `seq` is sound by induction: liveness and claims held at `seq`, every change to them writes a row (§3.1), and none was found up to `E.head`; `(E.head, E.at)` is a safe point (§5). `conf` and `cv` do not slide, so a session meets the DO at least every `reconfirmAfter` and at every slide (about one DO call per session per day) and after a `claimsVersion` bump.

**Cold isolates** (D-b11). Checks 1–2 run first, so a request they send to the DO never waits. An isolate with no key starts its single-flight `signingKey()` fetch, whose answer carries the open page (§4.1) and so is a snapshot by itself; closed pages that a grant below the open page needs come from the colo cache, else the DO (§3.4). Every request waits for the fetches it needs, up to 500 ms (250 ms per tier, §3.6), polling the plain values the fetch publishes (`verify-core.ts:170-176`'s rule: never another request's promise). Only then are checks 3–10 run; a request whose wait ends without what it needs takes the DO path through admission.

**Admission** (D-b11, D-b13). Every `/token` request that falls back in `worker` mode, whatever its reason, takes one of 4 admission slots of its isolate (other auth routes are forwarded as today). With none free it waits, up to 10 s plus a jitter uniform in [0, 5) s, then goes to the DO anyway. Two FIFO classes: a request whose grant passed checks 3–4 (a MACed grant bound to its token) is admitted before one that did not (`no-token`, `no-grant`, `bad-grant`, `token-mismatch`, `api-key`, `cookie-cache*`, which need no credential to produce); the second class holds at most 64 waiting requests per isolate, and the excess goes to the DO at once, as today. A flood of junk therefore never delays a credentialed renewal, and delays first grants by at most the hold. The Worker never answers a status the DO path would not (I11). Admission spreads each isolate's share and turns a burst into latency; it does not cap the fleet's total (≈ 4 × busy isolates in flight), so under a real gap the DO's own overload errors, as today, are what sheds load, and those reach clients as today's errors do (§6.3, D-b14).

### 2.4 Transports

| Client | Gets the grant | Sends it |
|---|---|---|
| Bearer: any request whose bearer verifies, cookies or not (RN `EmberAuthClient`, whose native cookie jar also replays Better Auth's cookies; the examples' web clients, same-origin) | response header `set-auth-grant` on every 200 of `/token` (DO or Worker path) and on a DO `/get-session` that issued one; empty = drop the grant (§5.1) | request header `x-ember-grant` |
| Cookie, from b7 (a browser on the app's origin, Better Auth's browser and Expo clients) | `Set-Cookie: <prefix>.session_grant`, `HttpOnly`, `Path=<basePath>`, the session cookie's `Secure`, `SameSite`, `Domain` and `Partitioned` (from the static `cookie` settings, §11 row 2, so the lazy Worker needs no Better Auth), `Max-Age` up to the session's expiry; expired by any answer that expires the session cookie; not set when the grant exceeds 3,800 bytes | automatically |
| Unchanged bearer clients (older SDKs, any bearer client that ignores the header; from b6), and cookie clients whose jar drops the grant cookie (from b7) | the Worker puts the grant in `caches.default` under `https://<issuer host>/__ember/auth/grant/<instance>/<b64url Kc(token)>`, `max-age` = min(`reconfirmAfter`, session expiry) | nothing: the Worker looks it up |

The cache key is keyed by `Kc`, so it neither reveals nor confirms a token; the grant's MAC stops another Worker on the zone from planting one. Every colo key uses the static issuer's host, not the request's (§3.4), so an app on several hostnames shares one entry per colo. The Worker re-puts a cached grant only when its `seq` is in the older half of the feed's retention. A cross-origin bearer client (the RN client under Expo web, a web app calling another origin) needs the app's CORS to allow `x-ember-grant` and expose `set-auth-grant`; Ember sets no CORS on `/api/auth/*`, so the RN client and the examples send the header only same-origin or when the app opts in (`grantHeader`, §11 row 11), and after a network or CORS failure retry once without it and stop sending it. Ember ships no browser auth SDK: cookie clients gain from b7 (grant cookie, then the colo grant).

**`session_data` (the cookie cache)** (D-b18). Today every `/token` answer re-signs it, so a browser refreshing every ≈ 4.5 min keeps a valid cookie cache and its cookie-authenticated HTTP requests cost 0 DO calls. The rule follows the transport:

- **Bearer requests** ignore it. The verifier resolves a request with `Authorization: Bearer` before any cookie (`verify-core.ts:386-388`), so a bearer client's Ember calls never read `session_data`; the Worker neither checks nor re-issues it and sets no cookie. An RN or same-origin client that replays cookies is therefore served by the Worker from b5 with no client change (no `credentials: "omit"` needed).
- **Cookie requests** (from b7). A request that carries `session_data` gets it re-issued: decoded with the reader the verifier already uses (`getCookieCache`, `verify-core.ts:313-322`), checked `SHA-256(session, user, version)[0..16] = cd`, re-encoded in the same strategy (compact HMAC or JWE, `BA:cookies/index.mjs:76-115`) and chunking with a fresh `maxAge`, all from the static `cookieCache` settings; ≈ 5 µs (compact) to ≈ 40 µs (JWE) of Worker CPU. When `cookieCache.version` is a function (`session.mjs:61-66`) it cannot be embedded, and b7 never re-issues (`cookie-cache`). A request with the cookie cache on and **no** `session_data` (it lapsed after `cookieCacheMaxAge`, 300 s, while the tab slept) takes the DO path once (`cookie-cache-missing`), whose answer re-creates it, exactly as today's next `/token` does; the Worker cannot rebuild it, since the grant holds the JWT claims, not the session and user rows. The `cd` binding stops a client from extending an older cookie cache (a demoted `role`) next to a newer grant; a `cookieCache.version` bump reaches it through `cv` (D-b10). The cookie cache's revocation window grows from `cookieCacheMaxAge` to `cookieCacheMaxAge + B`. `account_data` is re-set only by DO answers.
- Dropping `session_data` instead would cost one `lookupSession` per cookie-authenticated HTTP request once it ages out, more DO load than the mode saves for cookie apps; rejected.

DO calls per request by client kind (after the first grant; every kind also meets the DO about once a day for its reconfirmation or slide):

| Client | b5–b6 | From b7 |
|---|---|---|
| Bearer with a grant (RN `EmberAuthClient`, the examples), with or without cookies | refresh 0; its Ember calls carry the JWT | same |
| Older bearer SDK (ignores `set-auth-grant`) | b5: refresh 1, as today; b6 on a custom domain: 0 (colo grant) | same |
| Browser cookie client, cookie cache on (the default); Expo client | refresh 1, cookie HTTP 0 (today) | refresh 0, plus 1 on the first refresh after `session_data` lapsed; cookie HTTP 0 while it is valid (today) |
| Browser cookie client, cookie cache off | refresh 1; cookie HTTP 1 `lookupSession` each (today) | refresh 0; cookie HTTP as today |

### 2.5 Dev-time `claims` check

On a DO renewal the Worker forwards the grant the request carried (`prev`, verified). The DO, which holds the feed in memory, compares `prev.p` with the payload it just signed when `prev.sid` and `prev.th` match the captured session, `prev.ep` and `prev.cv` are current, `prev.seq ≥ floor` and no `s:`/`u:` row for it lies in `(prev.seq, h0]`. A difference means `claims` read something the triggers do not cover, or its code changed without a `claimsVersion` bump. Under `ember dev` it logs a warning naming the changed claim names and both causes; in production it increments `claimsDrift` (§11) and logs once per DO wake. It runs only when a reconfirmation or slide happens, which is why it is a check and not a guarantee.

### 2.6 Contract items in `worker` mode

- **`claims` inputs** (D-b4) are only `{ session, user }` (`define.ts:21-29`); a claim derived from anything else (time, `session.expiresAt`/`updatedAt` and `user.updatedAt`, which write no row, a fetch, other tables) can be up to `reconfirmAfter` stale.
- **`ignoreColumns`** (`{ user?: string[]; session?: string[] }`): columns no claim reads and the app writes often (`lastSeenAt`, a login counter, billing metadata). They leave the triggers' column lists (§3.1), so writing them invalidates no grant; otherwise every such write sends that user's grants to the DO, and one written by a `/token` hook invalidates the grant of the same answer. Changing the list re-creates the triggers atomically (epoch kept, §3.2); a column a claim starts reading leaves the list together with a `claimsVersion` bump. The drift check (§2.5) catches a claim that reads an ignored column, and the DO counts `/token` answers that wrote their own session's `s:`/`u:` row (`AuthStats.tokenSelfInvalidations`, logged once per wake under `ember dev`), the signature of an unlisted hot column.
- **`claims` code** (D-b10). A deploy that changes what `claims` (or Ember's `definePayload`, release-noted when it does) returns reaches Worker-minted tokens only at each session's next DO renewal, up to `reconfirmAfter`. Bump `ember.refresh.claimsVersion` when the change must arrive sooner: every grant then renews at the DO within the rollout window W + B. The DO records the version, the time it first booted with it and W (`_ember_auth_meta('claims_version')`), and pages carry all three (`cv`, `cvAt`, `cvW`), so the DO, not each Worker's build, is the authority (D-b8). `claimsRollout` defaults to `"auto"` (D-b19): `W = min(n / 150 s⁻¹, reconfirmAfter)`, with `n` = `max(rowid)` of `session` read at that boot (O(log n); it over-counts deleted sessions, which only lengthens W), so a bump adds at most 150 renewals/s to the ≈ 116/s of steady reconfirmations, under the ≈ 390/s ceiling; past `reconfirmAfter` the reconfirmations carry the change anyway. At 10M sessions W ≈ 18.5 h; at 100k, ≈ 11 min; at 1k, 7 s. An explicit `claimsRollout` shorter than `n / 150 s⁻¹` is logged by the DO at that boot, and `ember deploy` warns before deploying a changed `claimsVersion` with such a window, reading `n` from `ember keys status`'s endpoint (§11 row 10). §6.3 states the load.
- **Registered claims.** `definePayload` (`options.ts:213-232`) drops registered names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) from the app's claims in every mode (it is always on from b1), logging once under `ember dev`, so DO and Worker tokens agree (today they override Better Auth's, `sign.mjs:83-92,123-131`).
- **`/token` hooks.** Better Auth's `hooks.before`/`after` and plugin hooks on `/token` run only on DO renewals. Under `ember dev`, `defineAuth` warns once when the mode is `worker` and the app defines `hooks.before` or `hooks.after` ("if your hooks act on `/token`, …"): Better Auth runs them for every path (`BA:api/dispatch.mjs`, `matcher: () => true`), so a production warning would fire for most apps with hooks.
- **Durations.** `feedMaxAge`, `reconfirmAfter`, `feedRetention`, `claimsRollout` (also `"auto"`) take an `AuthDuration`: a string (`"10s"`, `"24h"`) or a number of **seconds**, the unit of Better Auth's own `expiresIn`/`updateAge`; checked by `assertEmberExtras`. A numeric `jwtTtl` is refused in `worker` mode (Better Auth reads a number as an absolute `exp`, `BA:plugins/jwt/utils.mjs:15-18`; the same trap in `"do"` mode is pre-existing). `jwtTtl ≥ 4 · (A + S + 1 s)` is required, since Worker tokens are born up to A + S + 1 s old (§5).

## 3. The feed

### 3.1 Table, triggers, completeness

`_ember_auth_invalidations(seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL)` in the Auth DO, written by SQLite triggers in the same transaction as the change, the pattern of the user journal (`ddl.ts:293-319`). Triggers fire for every writer, including FK cascades and `deleteMany`, so no endpoint list has to stay in sync. Their install and drop are D-b8's (§3.2).

| Trigger | Row |
|---|---|
| `session` AFTER DELETE | `s:<OLD.id>` |
| `session` AFTER UPDATE WHEN any column other than `expiresAt`, `updatedAt` and `ignoreColumns.session` differs (`OLD.c IS NOT NEW.c`, column list generated from `tableSpecs`), **or** `julianday(NEW.expiresAt) < julianday(OLD.expiresAt)` | `s:<NEW.id>` |
| `user` AFTER UPDATE WHEN any column other than `updatedAt` and `ignoreColumns.user` differs; AFTER DELETE | `u:<id>` |
| `jwks` AFTER UPDATE WHEN `OLD.expiresAt IS NOT NEW.expiresAt` (a retirement; a re-wrap of `privateKey`, D-b12, writes nothing) | `k:<id>` (§4.2) |
| `jwks` AFTER DELETE (an emergency deletion) | `kx:<id>` (§4.2) |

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
| API-key enable, disable, delete | no grant is ever issued for a key (§2.2, R8) | — |

An organization removal behaves as today: Better Auth clears `activeOrganizationId` only when you leave yourself (`BA:plugins/organization/routes/crud-members.mjs:221`), and both paths mint the same `org` claim.

### 3.2 Safe point, epoch, and who serves the mode

**Head.** The head is `sqlite_sequence`'s value for the table (the last allocated `seq`), which AUTOINCREMENT keeps across deletes, so pruning never moves it back.

**Safe point** (D-b7). Ember owns the adapter's transaction function (`sqlStorageExecutor(..., (fn) => ctx.storage.transaction(...))`, `worker.ts:281`). When the outermost transaction opens it records `(h_open, t_open)` = (head, DO clock). The safe point is `(head, now)` when no transaction is open, else `(h_open, t_open)` of the oldest open one. Every feed answer (page, `x-ember-refresh`'s `seq`/`at`, `signingKey()`'s page) carries a safe point, and the DO's in-memory open page appends only rows at or below the safe head (a rolled-back row is never served, even though AUTOINCREMENT reuses its `seq`). Its property: **every row above the head commits at or after the time**. With no open transaction, every row allocated later commits at or after `now`; with one open, every row above `h_open` was allocated at or after `t_open`. Today workerd runs no other event during a transaction (D-b7), so the second case never arises; b2's regression test fails CI if that changes, and the rule is already correct then. Cost: two numbers.

**Epoch.** `_ember_auth_meta('feed_epoch')`, 16 random bytes. Grants and pages of another epoch are ignored. At the **start** of boot (inside `blockConcurrencyWhile`, before `migrate()`), the DO reads whether the epoch exists, whether every feed trigger exists, and `feed_cov` (the coverage version the triggers were written for). A **real gap** is: the epoch missing, a feed trigger missing, or `feed_cov` **different from** the code's `FEED_COVERAGE`, in either direction (a fix to the triggers raises it; a rollback to older triggers lowers it, and the roll-forward is a gap again). Then the DO writes a new epoch in the same transaction that creates the triggers. Every feed (re)create writes the creating code's own `FEED_COVERAGE`, even a lower one. Otherwise it keeps the epoch, even when `migrate()` rebuilds a table or the trigger bodies change (a new session column re-creates the UPDATE trigger): boot runs before any event, and the feed triggers' DROP and CREATE are one `transactionSync`, so no write escapes. The feed DDL has its own `triggersCurrent` check, separate from the journal triggers' (`worker.ts:355-369`), so a journal change never touches it. A DO that crashes between a table rebuild and the feed re-create finds a trigger missing at the next boot and counts a gap (conservative, rare).

**Restores.** Ember's point-in-time restore covers shards only (`packages/runtime/src/restore.ts`); the Auth DO has none, and a DO restore runs only from code inside that DO (`ctx.storage.onNextSessionRestoreBookmark`). A restore rewinds `sqlite_sequence` with the epoch, so `seq`s would be reused under the same epoch. Any future Auth restore path (an Ember command, an app subclass) must therefore run with the mode off: the first boot after the restore then drops the restored triggers and epoch (D-b8), and turning the mode on again starts a new epoch, a real gap (§6.3).

**Who serves the mode** (D-b8). The DO serves the mode only when its own config says `worker` and its own boot installed the triggers. Otherwise its boot drops the feed triggers, the table, the spill and `feed_epoch` in one transaction (the grant key stays: no grant verifies without a current epoch), and `invalidations()` and `signingKey()` throw `RefreshDisabled` and `handle` adds no header. The Worker treats that as fallback `do-disabled` and does not ask again for 30 s. An older pre-feed DO answers the same RPCs with a missing-method error: same fallback.

### 3.3 Pages, retention, and the spill

- **Pages** of 4,096 sequence numbers: page `n` holds `seq ∈ [4096n, 4096(n+1))`. A page is **closed** when the safe head has passed its end, else **open**.
- **Rows on the wire** are `(seq − 4096n as u16, Kf(k)[0..12])`, 14 bytes; the DO keeps the hashed form of recent pages in memory, so a page read costs no hashing. Pages carry no ids.
- **A page response** is `{ ep, kid, n, closed, head, at, floor, spill, cv, cvAt, cvW, rows, mac }`, `mac` = HMAC(`Kf`, all other fields); `(head, at)` is the safe point for the whole response; `spill` names the current spill (`{ from, to }`, or null); `cv`, `cvAt`, `cvW` are the DO's claims version, its start and its rollout window (§2.6).
- **Snapshot composition** (R9). A Worker snapshot P is `{ep, kid, head, at, floor, spill, cv, cvAt, cvW}` taken only from a response that **contains `page(head)`** (the open page, or the closed page that ends at the head), plus closed copies of earlier pages, all of that epoch and `kid`. A response truncated at 8 pages before `page(head)` only adds closed copies: the isolate fetches on from the next page and adopts the new head only from the response that reaches it. P **covers a grant** with `P.floor ≤ seq ≤ P.head` only when every page from `page(seq)` to `page(P.head) − 1` is present as a closed copy (below `floor`, also the matching spill filter, §2.3 check 7); a grant with `seq > P.head` needs no page (D-b17); a page copy taken while it was open is never used below the newest page (it may lack rows). A missing page sends the grants it affects (every grant with `seq` at or below that page, not only those inside it) to `feed-floor` until the closed copy arrives.
- **Exact window and spill** (D-b9). The table keeps the newest 16 pages (65,536 rows). An AFTER INSERT trigger on the first row of each page folds pages older than that into `_ember_auth_feed_spill(k TEXT PRIMARY KEY, seq, b)` (an upsert keeping the max `seq`; `b`, the key's 23-bit filter index, is filled by the DO at its next read, 4,096 HMACs ≈ 5 ms per fold), records the folded page in `_ember_auth_feed_folded(n, max_at)`, and deletes it. It runs in any release that has the table, so even an older release that never prunes loses no information. The DO exposes the spill as a 2²³-bit filter (1 MiB) over `b`, `{ ep, kid, from, to, bits, mac }`, with `to` = `floor`; it rebuilds the filter from `b` by a scan, no HMAC, after any change. `floor` is the first `seq` of the oldest exact page.
- **Filter pinning.** A snapshot uses only the filter whose `(from, to)` equals its own `spill`; an older filter (cached for an earlier `floor`) misses every key folded since, so any other filter means `feed-floor` for grants below `floor` until the matching one arrives.
- **Prune** (inside `invalidations()`, at most once a minute, not in an alarm: the runtime's outbox wrapper owns the Auth DO's alarm, `packages/runtime/src/auth-outbox.ts:290-293`). **The page that holds the head, `page(head)`, is never pruned** (D-b16): AUTOINCREMENT keeps the head, so the next row lands in that page again, and a page deleted under it would come back exact but missing its pruned rows (seeded bug 28). A quiet app therefore keeps at most 4,096 rows. In order:
  1. a folded page whose `max_at` is older than `feedRetention` (default 1 h) leaves the spill: with `n_min` the oldest folded page still retained, spill rows with `seq < 4096 · n_min` are deleted and `spill.from` = `4096 · n_min`. A key also written in a newer page carries that newer `seq` and stays, so `[spill.from, floor)` has no hole: a deleted key's last write lies below `spill.from`, where no usable grant looks;
  2. while the spill holds more than 2²⁰ keys, its oldest folded page leaves it the same way;
  3. exact pages other than `page(head)` whose newest row is older than `feedRetention` are deleted whole (by then every folded page has left the spill, which is dropped).

  A page is complete or absent, so a closed page cached before a prune is still exact. **Cost per call:** steps 1–2 remove at most 16 folded pages (≤ 65,536 spill rows, through an index on `_ember_auth_feed_spill(seq)`), and the filter is rebuilt at most once per call (≤ 2²⁰ integer reads); the rest waits for the next call. b3 measures the worst case in workerd against a 100 ms budget, lowering the per-call page limit if it is exceeded.
- **RPC:** `Auth.invalidations({ from })` returns pages `from`, `from + 1`, … up to 8 pages or up to the head's page; `Auth.invalidations({ spill: to })` returns the spill filter.

**The spill's bound.** It holds only keys of folded pages younger than `feedRetention` (plus those the per-call limit has not reached yet), at most 2²⁰. Folding starts only when more than 65,536 rows are written within `feedRetention` (18.2/s at 1 h). So the spill holds at most `min(rows written in the last feedRetention − 65,536, 2²⁰)` keys, and after a burst it drains within `feedRetention` + 16 min (2²⁰ keys = 256 folded pages at 16 per minute). The filter holds keys, not sequence numbers, so a grant below `floor` whose own key was written anywhere in the folded range (its sign-in's `u:` row, say) is `spilled` too; this over-approximation, like the hash collisions, only costs a DO call. Each lookup checks two keys, so the hash false-positive share for a grant below `floor` is `1 − (1 − d)²`, `d = 1 − e^(−R/2²³)` for R spilled keys: 17,464 → 0.42 %; 262,144 → 6 %; 2²⁰ (the cap) → 22 %. Grants with `seq` at or above `floor` are not affected at all. Without the spill, every grant below the new floor would fall back at once; past the cap, grants below the moved `spill.from` do (`feed-floor`), which is the degradation a burst that large has paid for already.

**Sizing.** `seq` slides on every Worker refresh, so retention matters only for clients idle longer than it, each paying one DO call. At 10M users with 1M session ends and 1M user writes on sign-in per day (≈ 23/s), 1 h holds ≈ 83,000 rows: 16 exact pages (≈ 920 KB on the wire, ≈ 6 MB per isolate as an index) plus a spill of ≤ 17,464 keys (≈ 0.4 % false positives), steady. Genuine mass changes (a SCIM sync that changes 1M users) cost one DO renewal per changed user, spread over one refresh period, and queue above the ceiling (§6.3).

### 3.4 Caching tiers

1. **Isolate:** the snapshot of §3.3 as one index. An isolate refreshes it when `now − P.at > A/2 + j`, with `j` drawn uniformly in `[0, A/4)` per isolate and per refresh: in the background with `ctx.waitUntil` when the runtime passes `ctx` to `auth.fetch` (§11), inline otherwise. Single-flight per isolate with the verifier's pattern: a request never awaits another request's promise, only plain values published by the fetch (`verify-core.ts:170-176`).
2. **Colo:** `caches.default`, keys `https://<issuer host>/__ember/auth/feed/<instance>/<ep>/<n>` and `…/spill/<from>-<to>`, where `<instance>` is the Auth DO id and the host is the static issuer's (§4.4), never the request's, so every hostname of the app shares one entry per colo. Closed pages and the spill: `max-age` = retention. The open page: `max-age` = A (each copy validates itself by its own `at`). A refreshing isolate first reads the colo entry and uses it when its `at` is newer than its own snapshot's and within its threshold; only otherwise it calls the DO, then puts the answer. A response whose `spill` differs from the isolate's filter is adopted only once the matching filter is fetched (colo first), the previous snapshot serving meanwhile while within age, so a fold sends no grant to `feed-floor`. Every MAC, epoch and `kid` is checked on read; a bad entry is ignored and the tier skipped. Keys are never put in the colo cache.
3. **DO:** `Auth.invalidations`, a memory read.

**DO feed-read load.** With jitter, the first isolate of a colo to cross its threshold refreshes the colo entry, and the others find it, except those crossing within the DO round trip plus put, δ ≈ 100 ms. Per colo that is ≈ `1 + I_c · δ / (A/4)` DO reads per ≈ A/2, with `I_c` the colo's busy isolates. At the #217 target (330 colos, a few thousand busy isolates in all): ≈ (330 + 0.04 · 3,000) / 5 s ≈ **90/s**, plus closed pages once per colo per page closure (≈ 3/s), the 1 MiB spill filter once per colo per fold (at §3.3's sizing every page closure folds one page: ≈ 330 / 180 s ≈ 2/s, ≈ 2 MiB/s from the DO's memory) and keys (≈ isolates / 600 s ≈ 5/s): ≈ 0.3 % of 33,000/s. `*.workers.dev` (no Cache API): ≈ isolates / (A/2) plus closed pages once per isolate, which approaches the DO's ceiling at a few thousand isolates, so the 33k/s proof uses a custom domain (§12).

### 3.5 The bound

Let a revocation commit at DO time `c` with row `seq_r`. **Every effective point E (§2.3 check 7) a mint uses for that session has `E.head < seq_r`, hence `E.at ≤ c`:** no grant has `seq ≥ seq_r` (§5, lemma L), check 8 found no row in `(seq, E.head]`, and `E` is a safe point (§5, lemma M), so `seq_r`, above `E.head`, commits at or after `E.at`. The safe-point property holds when transactions serialize (`at` is the read time and the row was not committed then) and when they interleave (`at` is the oldest open transaction's start, §3.2). The Worker mints only while `now_W − E.at ≤ A`, and its clock trails the DO's by at most `S`. So the last Worker mint for that session happens at DO time ≤ `c + A + S`:

**B = A + S** = 10 s + 1 s = **11 s** by default (`feedMaxAge` = A, from 2 to 60 s; `S` = 1 s, fixed). It holds whatever the Cache API does, because the age check is the Worker's own, and whatever the DO's mode (§6.2). Expiry is exact up to the Worker's clock, which check 5's `+ S` absorbs. JWTs already minted live ≤ `jwtTtl`, as today. Claims staleness has the same bound B for the session and user columns, `reconfirmAfter` for anything else, and `claimsRollout` + B after a `claimsVersion` bump.

`S` is a platform assumption: Cloudflare machines keep clocks within NTP accuracy, well under 1 s. It bounds the skew of **every pair** of clocks involved (Worker isolates, the Auth DO, shards, and a DO that moved machines), so B holds in true time and §5's step 4 holds between the shard and the DO. A Worker clock more than `S` behind a snapshot's `at` (check 7's lower bound) treats it as unusable. Across a DO restart on another machine the argument runs in true time: every answer of the old instance precedes every commit of the new one, so only the pairs (Worker, old DO) and (shard, old DO) enter the bound and §5, each within `S`; B stays A + S.

### 3.6 Fail closed

Every condition below means **the DO path** for that request, through admission, never a refusal and never a token without the checks:

- no snapshot within age, an effective point older than A, epoch or `kid` mismatch, `seq` below `floor` (outside the spill), a missing page, a filter that does not match the snapshot, a spill bit set, MAC mismatch on a page or a grant, a page fetch that throws or times out (250 ms per tier), the DO refusing (`do-disabled`);
- no signing key, a key fetch that fails, an `importKey` that throws;
- any exception in the Worker path (caught; counted as `error`);
- the static settings do not say `worker`, or no static issuer.

A request that fails a check is never retried in the Worker: one DO call, as today.

## 4. Signing in the Worker

### 4.1 Key handoff

`Auth.signingKey()` returns `{ kid, alg, jwk, grant: { kid, key }, page }`: the newest live JWT key, decrypted in the DO with Better Auth's own `symmetricDecrypt` (`sign.mjs:65-70`, so Ember never re-implements the `$ba$<v>$` envelope), minted first if none exists (as `resolveSigningKey` does); the current grant key (D-b6); and the open page response (§3.3), whose safe point `(head, at)` is read before the key read and becomes the key's `(seq, at)`. Because the answer contains `page(head)`, it is a snapshot (R9): a cold isolate needs no separate feed read, and the isolate adopts it when it is newer than its own snapshot. The DO keeps the decrypted answer in memory until a key or the grant key changes, so a call costs about a `lookupSession`. The Worker imports `jwk` as a non-extractable `CryptoKey` (`["sign"]`), imports the grant key as non-extractable HMAC/HKDF keys, and drops the JSON.

### 4.2 Isolate cache

A key is used while all hold: the snapshot's epoch is the key's; the key is covered exactly as a grant is (§2.3 checks 7–8 with the key's `(seq, at)`: when `key.seq ≤ P.head`, exact pages from `key.seq`, or the matching spill filter and the pages above `floor`; when `key.seq > P.head`, the key's own safe point, with `now − key.at ≤ A`, D-b17); and no `kx:<kid>` row, nor a spill bit for it, in `(key.seq, E.head]`. Since the key answer is itself a snapshot that the isolate adopts, a fresh key is usable at once.

- **`kx:<kid>`** (an emergency deletion) drops the key at once.
- **`k:<kid>`** (a planned retirement) starts a single-flight refetch. The isolate keeps signing with the retired key only while P₀, its newest snapshot *without* the row, is within age (`now − P₀.at ≤ A`); since `P₀.at ≤ c_k` (§3.2), its last mint is by `c_k + B` (I7). A busy isolate sees the row when P₀ is 5–7.5 s old, so the remaining 2.5–5 s cover the refetch; an isolate that saw the row late drops the key at once.
- **K = 10 min** (Worker clock) starts a background refetch, and the isolate keeps signing with the current key until the answer arrives: the key's validity rests on the feed check, not on K.
- An isolate without a usable key makes its requests wait for the single-flight fetch, as a cold isolate does (§2.3), before the DO path. A page or grant under a `kid` the isolate does not know triggers the same refetch.

Cost: one `signingKey` RPC per isolate per 10 minutes, plus one per isolate per rotation; no DO renewal.

### 4.3 Rotation, emergency rotation, and secret rotation

- **Rotation** (`ember keys rotate --jwt`, `rotateJwks`, `worker.ts:377-391`) sets `expiresAt` on the live keys, which writes `k:<kid>` rows, and mints a new key. Isolates switch to the new key within B, with no DO renewal (§4.2). Tokens signed with the old key keep verifying: it stays published for 30 days, and verifiers fetch an unknown `kid` (cooldown 30 s). The grant key is unchanged: no grant is invalidated.
- **Emergency rotation** (`--emergency`, §11 row 10) also deletes the retired JWT key rows (`kx:` rows), so `/jwks` stops publishing them, replaces the grant key (deleting the old `kid`) and empties the spill (its `b` indexes are under the old `Kf`). No Worker signs with the old JWT key after B. Every grant and cached page under the old grant key is refused, so every client's next refresh takes the DO path: at 10M clients that is §6.3's real-gap load, accepted for an incident. It must never degrade silently to a normal rotation:
  - `rotateJwks({ emergency: true })` answers `{ emergency: true, deletedKids, grantKid }`; an answer without `emergency: true` (an older Auth DO during a rollback or gradual deploy) is a failure.
  - The runtime admin endpoint takes `{ emergency: true }` and is listed as the admin feature `keys/rotate-emergency` (`packages/runtime/src/admin-api.ts`, `ADMIN_FEATURES`); the CLI, which calls that endpoint (`packages/cli/src/keys.ts:88`), refuses up front when the runtime does not list the feature, refuses success unless the answer confirms it, and checks that `/jwks` no longer lists `deletedKids`.
  - The lazy DO forwards every argument (`...args`; today `rotateJwks()` drops it, `lazy.ts:189-191`).
  - **The embedded `EMBER_AUTH_JWKS`.** Every new isolate starts from it and trusts its keys for 15 min, refetching only on an unknown `kid` (`verify-core.ts:182-184,262-297`), so a deleted key keeps verifying in fresh isolates until the embedded set is rewritten. The CLI's emergency path always rewrites it (`keys.ts:98-108`) and fails loudly when it cannot. `EmberAuth.rotateKeys(env, { emergency: true })` cannot rewrite a Worker secret: it answers `{ embeddedJwksStale: true }`, and its docs require `ember keys rotate --jwt --emergency` or a redeploy. The dashboard offers no emergency rotation. Satellites that embed the origin's `jwks` (`SsoSettings`) need a redeploy, stated in the command's output.
  - Verifiers drop the old JWT key at their next JWKS refresh (≤ 15 min, or 60 s for `/jwks` readers), as for any key removal today. It ships in slice b4, before the mode exists (§10).
- **Secret rotation** (D-b12; `ember keys rotate --auth-secret`, `keys.ts:120-132`). `planRotation` keeps the current and new generations and generation 0, and deletes the rest (`keys.ts:48-55`), so a `Kr` wrapped under an older generation would become unreadable two rotations later (`symmetricDecrypt` refuses a retired version, `BA:crypto/index.mjs:54`). So:
  1. **Boot re-wrap, the safety mechanism.** A DO learns a new generation only by booting with it (env is bound at construction, and adding a secret deploys a new version). At every boot, in the boot transaction, the DO re-wraps `Kr` and the newest live JWT key when their envelope names an older generation than the newest bound one, or has no envelope at all while a versioned generation is bound (with only the legacy secret, `symmetricEncrypt` writes bare hex, `BA:crypto/index.mjs:42-44`). The `jwks` trigger ignores the re-wrap (§3.1).
  2. **Confirmation.** The CLI adds the new generation, waits for the new version as today, and calls the rotation endpoint; `rotateJwks` mints the new JWT key under the newest generation (as today), re-wraps `Kr` if the boot has not, and answers `wrappedUnder`, the generation `Kr` is now wrapped under. The rotation endpoint's JSON and `EmberAuthHook.rotateKeys`' answer type (`packages/runtime/src/worker.ts:681-684`, `config.ts:78`) carry it.
  3. **Deletion last.** Only then does the CLI delete the old generations (today it deletes them before step 2). A `wrappedUnder` naming an older generation (an old Worker version still serving the call) is retried like today's loop, 20 attempts 1.5 s apart (`keys.ts:83-91`); a missing one (an older runtime) stops the CLI before any deletion, with a message. The rotation call itself wakes the DO with the new version, so its boot (step 1) has already run.

  A `Kr` that cannot be unwrapped anyway (a secret deleted by hand) is a real gap (D-b14), never silent: `signingKey()` and `handle` log `grant key unreadable` once per wake and count it (`AuthStats.grantKeyUnreadable`), no grant is issued, every refresh takes the DO path, and `ember keys status` shows it. Recovery is an emergency rotation, which generates a new `Kr`.

### 4.4 Parity with `getJwtToken`

The Worker builds what `sign.mjs:112-132` builds: protected header `{ alg, kid }` (no `typ`); payload `{ iat, ...p, sub }`; `exp = iat + jwtTtl`; `iss` and `aud` = the static issuer (`settings.ts:19-22,174`). `worker` mode needs a static issuer (`EMBER_AUTH_URL`, which `ember deploy` always sets, or `baseURL`); without one the Worker path is off (fallback `no-issuer`, logged once). `jwtTtl` comes from the static settings (§11), as a string duration (§2.6). Slice b1's differential test holds the two minters equal modulo `iat`/`exp`, with registered names in `claims` dropped on both (§2.6).

### 4.5 Threat model

- **Env secret leak** (a CI log, `.dev.vars`): forges no grant and no page, since `Kr` is random and wrapped at rest (D-b6). It still forges the cookie cache, as today. A leak of the DO's storage alone forges nothing either (the wrapped `Kr` and JWKs need the secret). Both together: the attacker can mint JWTs, as today with the JWK.
- **Code running in the Worker** can mint, as today through `AuthRpc.api("signJWT")` (`worker.ts:100-105`). It is not "exactly" today's exposure: `signingKey()` hands out the decrypted JWT key and `Kr`, which keep working after the code is gone, until an emergency rotation. Another Worker that binds the `Auth` namespace has the same reach.
- **Key in every isolate.** The private JWT key and `Kr` live in every Worker isolate's memory instead of one DO's. Non-extractable import stops JavaScript from exporting them; the RPC answer is dropped after import. A runtime memory-disclosure bug would expose them; emergency rotation (slice b4) bounds new mints with the JWT key to B and kills every grant under the old `Kr`.
- **Forged or replayed grants.** Forging needs `Kr`. A replayed grant without its session token fails check 4. A stolen token **with** its grant refreshes until the session ends, as a stolen token does today through the DO; ending the session stops it within B. The binding comes from the DO's own session row (§2.2), so a request carrying a bad bearer next to a victim's cookie gets a grant bound to the victim's cookie token, which script cannot read.
- **Cache poisoning.** Every cached object is MACed under `Kr`'s subkeys; a planted entry is ignored; a stale authentic one is caught by the age check (pages), the filter pinning (spill) or the feed check (grants).
- **Forged requests cost what they cost today**, plus ≈ 1 µs of HMAC: a bad grant goes to the DO path, today's exempt `/token` (`options.ts:79`), in admission's second class, so it never delays a credentialed renewal (§2.3).
- **Satellites** (`remoteAuth`, `remote.ts:39-60`) keep today's bound `jwtTtl`: every Worker token minted after a session end `c` has `exp ≤ (c − S)/1000 + jwtTtl` (§5 step 5), and the origin's session-end hook can reach them through `POST auth/revoke-sockets` (contracts.md "Dashboard").

## 5. The `iat` rule

`Shard.revokeSockets(shard, match, { forMs })` (`packages/runtime/src/shard.ts:4731-4770`) refuses, for `forMs` (default 10 min), every token of the identity with `iat × 1000 ≤ r.at`, where `r.at` is the **shard's** clock at the revocation (`isRevoked`, `shard.ts:4776-4799`; contracts.md "Auth": "Server-side revocation"). An app's session-end hook (Better Auth `databaseHooks.session.delete.after`, the dashboard's revoke) calls it after the Auth DO's write.

**Claim.** In `worker` mode, every token minted after a session-end commit `c` is refused by every shard that recorded the hook's revocation, for `forMs ≥ jwtTtl`. A DO token's mint time is its final check (§2.2 step 6); a Worker token's is its signing.

**Lemma M (safe points combine).** A safe point `(h, t)` means: every row with `seq > h` commits at DO time ≥ `t` (§3.2). If `(h₁, t₁)` and `(h₂, t₂)` are safe points, so are `(max(h₁, h₂), max(t₁, t₂))` and, when `h₂ ≥ h₁`, `(h₂, t₁)`: a row above the larger head is above both. Every grant's `(seq, at)` is a safe point: the DO issues `(h0, at0)`, its safe point (§2.2 step 1), and a Worker issues `E`, built from the grant's point and P's `(head, at)` by this lemma. Nothing else about the run is used, so the lemma holds for serialized and interleaved runs alike (§3.2 gives the safe-point property for both).

**Lemma L (no grant reaches a session end).** No grant for session `s` has `seq ≥ seq_r`, where `seq_r` is the row of `s`'s session end. A DO grant has `seq = h0`; a row at or below `h0` was committed before the session read (no row at or below the safe head can still commit), which then finds no session: 401, no grant. A Worker grant has `seq = E.head`; check 8 found no row in `(seq_prev, E.head]`, and `seq_prev < seq_r` by induction.

**Proof.**

1. *DO path:* a session end committed before the session read gives 401; one committed between the session read and the final check (the app's `claims` awaiting a `fetch`, say) makes the final check miss: 401 (§2.2 step 6). One committed after the final check is after the mint. (Today the second case can return a token; `worker` mode closes it.)
2. *Worker path:* by lemma L and check 8, `seq_r > E.head`, so by lemma M, `c ≥ E.at`.
3. The Worker sets `iat' = floor((E.at − S)/1000)`, so `iat' × 1000 ≤ E.at − S ≤ c − S`.
4. The hook's RPC leaves the DO only after the commit is durable (output gate), so on the DO's clock `r.at` is taken after `c`; with shard and DO clocks within `S` (§3.5), `r.at ≥ c − S ≥ iat' × 1000`. The shard refuses the token.
5. The token's `exp = iat' + jwtTtl ≤ (c − S)/1000 + jwtTtl`, and the revocation is remembered until `r.at + forMs`. With `forMs ≥ jwtTtl` it outlives the token. (Default 10 min ≥ 5 min; an app with `jwtTtl > forMs` is exposed today too.)

The same two lemmas give §3.5's bound (a mint needs `now − E.at ≤ A`) and §6.2's (every `at` of the old regime precedes `t_off`, grants' included). Using the grant's own point when `seq > P.head` is what removes the rev-3 failure: right after a DO renewal every isolate's snapshot is older than the grant, and the old rule sent every such refresh to the DO (`feed-floor` for `seq > P.head`, else `iat-behind`), pinning a session refreshed more often than about A to the DO for good.

**The seeded bugs** "`iat` from the Worker clock" (§8, bug 2) and "`iat'` rounded up" (bug 25) break step 3; "page `at` = read time while the head is held back" (bug 17) and "a grant's `at` from the Worker clock" (bug 29) break lemma M, hence step 2; "final check skipped" (bug 31) breaks step 1.

**Grant `iat` and new sessions (I9).** Check 9 keeps every Worker `iat` at or above `grant.iat`. A non-fresh DO renewal records `grant.iat = floor((at0 − S)/1000)`, so check 9 holds by construction (`E.at ≥ at0`, and E.at never decreases along a grant's derivations). A `client-fresh` renewal (§5.1) records the DO JWT's own `iat`, so a token the revoking shard just accepted is never followed by a Worker token below it; for up to about A + S after it, until a snapshot passes that `iat` by S, a refresh fails check 9 and takes one more DO call (a non-fresh renewal), then the Worker serves it. The trade-off: a `{ subject }` revocation at `r.at` also refuses Worker tokens of a session whose DO renewal came within ≈ 2S + 1 s after it (backdated below `r.at`); such a refusal carries `revoked: true`, and `fresh` recovers it (I14). Sessions renewed later are not caught (I9; bug 10 lets a Worker `iat` drop below a fresh grant's).

**DO-path share** (review B's simulation extended to the rules of both revisions: 50 isolates refreshing their snapshot per §3.4, 200 sessions, each request to a random isolate, a feed of 23 rows/s and a quiet one; `docs/spikes/auth-refresh/iat-sim.mjs`):

| Per-session refresh interval | 300 ms | 1 s | 3 s | 6 s | ≥ 10 s |
|---|---|---|---|---|---|
| Revision 3, busy feed (mostly `feed-floor` for `seq > P.head`) | 99.1 % | 90.6 % | 35.4 % | 6.3 % | first grants only |
| Revision 3, quiet feed (`iat-behind`) | 99.1 % | 89.2 % | 26.7 % | 6.1 % | first grants only |
| Revision 4, either feed | first grants only | first grants only | first grants only | first grants only | first grants only |

Cost of R5: Worker tokens are born up to A + S + 1 s ≈ 12 s old (the floor adds up to 1 s), so they live ≈ 4 min 48 s; hence §2.6's `jwtTtl` lower bound. The RN client refreshes 30 s before `exp` (`auth.ts:295`).

### 5.1 Refresh after a revocation or an own write

**After a revocation of a live session's identity** (an app's "member removed" hook: `revokeSockets({ subject })`), the shard refuses tokens with `iat × 1000 ≤ r.at` on sockets **and** on HTTP and action calls (`checkRevoked`, `shard.ts:4809-4811`, which the Worker turns into a 401 `unauthenticated`). A Worker refresh from a snapshot older than `c` is backdated before `r.at` and refused again. So:

- **The refusal says so.** The shard marks every revocation refusal `revoked: true`: the `authExpired` frame when `isRevoked`, not plain expiry, caused it (`shard.ts:2671-2679,4767`), the error of a refused `hello`, and the HTTP 401 body's `error` (`checkRevoked`'s answer).
- **`EmberClient` asks for a fresh token.** On any `revoked` refusal it calls its fetcher with `{ fresh: true }` (the `AuthTokenFetcher` type gains an optional argument): `post` retries its 401 with that token instead of a plain `fetchToken()` (`client.ts:2481-2487`); a refused `hello` restarts the socket with it instead of running signed out (`client.ts:3816-3829`); a refused `auth` frame is re-sent with it. `EmberAuthClient.fetchToken({ fresh: true })` (RN) and the examples' fetchers (b4) skip their JWT cache and send `/token` with `x-ember-grant: none`, which the Worker sends to the DO path (`client-fresh`); the DO mints with its own clock and current claims.
- **Retries.** A retry refused again with `revoked` (the DO path's same-second floor, or a fetcher that ignores `fresh`) is retried: a socket with backoff 1, 2, 4, 8, 16, 32 s (63 s ≥ A at its maximum + S + 2 s) while the identity is unchanged; an HTTP call once more after 1 s, then the app sees `unauthenticated` with `revoked: true`.
- **Plain fetchers** (Better Auth's `authClient.token()`, an app's own) ignore `fresh`. With them a live revocation can fail HTTP calls for up to A + S + 1 s after `r.at` (≈ 12 s by default); sockets recover through the backoff. Today's DO path fails them only within the same second. Stated in contracts.md "Auth" (b5).
- **Gate.** A client sends `x-ember-grant: none` only after it has received a grant from this server; without one the request takes the DO path anyway (`no-grant`), and a cross-origin client never sends a header its CORS may refuse.

Cost: one DO call per revoked client, a rare event; a client that forces the DO path gets today's cost and nothing else.

**After the caller's own write** (`/organization/set-active`, `/update-user`, `/verify-email`, which is a GET, `BA:api/routes/email-verification.mjs:125-126`; `/delete-user/callback`; OAuth callbacks with `overrideUserInfoOnSignIn`), the next refresh must carry the new claims, or the client keeps routing to the old org. On any answer, whatever its method, during which the head advanced past `h0`, the DO resolves the request's own session token (by the same precedence as check 1) to `(sid, sub)` with one SQL read and adds `x-ember-grant-reset` when an `s:<sid>` or `u:<sub>` row lies in `(h0, head]`. `/token` is excluded (its expired-session delete answers 401 anyway). The Worker strips it and answers with the grant cookie expired, `set-auth-grant` empty, and the `Kc(token)` colo entry deleted. New SDKs drop their grant **and** their cached JWT, and discard the answer of any `/token` they sent before the reset arrived (a generation counter, as the RN client already does for a session switch, `auth.ts:190-205`). The next `/token` takes `no-grant` to the DO. Read-your-writes then holds for the session that made the request, for a `/token` sent after the write's answer, with new SDKs and cookie clients. A `/token` already in flight when the write ran may still answer the old claims and, for a cookie client, plant its older grant cookie again after the reset expired it; that grant is refused once the isolate's snapshot holds the row, so the old claims last at most B after the write (I2); another session of the same user (an email link opened on a phone) sees the change within B (I2); an older bearer SDK can meet a stale colo grant in another colo, bounded by B, and keeps its own JWT cache as today.

## 6. Failure analysis

### 6.1 Failures

| Failure | Effect | Why safe |
|---|---|---|
| **Auth DO down or overloaded** | Worker refreshes continue while snapshots are younger than A, then every refresh takes the DO path, held by admission, and fails as today. | No mint without a snapshot younger than A. |
| **Feed fetch fails, colo cache empty or stale** | Isolate refetches from the DO; past A, DO path. | §3.6. |
| **Cache poisoned** | Entry ignored (MAC). | §4.5. |
| **Clock skew** of any pair ≤ S | Bound B = A + S; `iat` margin S. A Worker clock behind by more than S refuses snapshots "from the future" (check 7); ahead only makes them look older. | §3.5, §5. Shard vs DO skew > S weakens §5 step 4 by the excess. |
| **Grant replayed** with its stolen token / without it | Refreshes until the session ends, then ≤ B / `token-mismatch`. | As a stolen token today / check 4. |
| **Two credentials** (bad bearer + cookie, multi-session switch) | The grant binds the token Better Auth used; a request whose precedence picks another token gets `token-mismatch`. | §2.2, check 1. |
| **Old grant replayed** after a revocation | `invalidated`, `feed-floor` or `spilled`. | Checks 7–8. |
| **DO crashes mid-renewal** | No answer, no grant. | Grants only from answers. |
| **Env secret rotation** (`--auth-secret`) | `Kr` and the newest JWT key re-wrapped under the new generation before the old ones are deleted; grants and pages unaffected. Cookie sessions end as today; their grants go with them. | §4.3, D-b12, I15. |
| **`Kr` unreadable** (a generation deleted by hand) | No grant; every refresh on the DO path; logged, counted, shown by `ember keys status`. A real gap until an emergency rotation. | §4.3, §6.3. |
| **JWT key rotation** / **emergency** | Within B, no renewal / within B, and every grant to the DO once (§6.3). | §4.2, §4.3. |
| **Emergency rotation not honoured** (lazy DO, older runtime or DO) | The CLI and `rotateKeys` fail loudly; nothing reports success. | §4.3. |
| **Burst over the exact window** | Touched keys plus a false-positive share fall back; the spill drains within `feedRetention`. | §3.3. |
| **Mixed versions** | Newer Worker + older DO: no grant, the RPCs throw (fallback). Older Worker + newer DO: never passes the option, no internal header. | §2.2. |
| **Static settings diverge** (`lazy.ts:124-131`; a lazy isolate on the Worker path never loads Better Auth) | Build says `worker`, DO says `"do"`: the DO refuses (§6.2). Build says absent, DO says `worker`: that isolate never asks (no gain until the next deploy). The claims version comes from the DO's pages, not the build. | D-b8, D-b10. |
| **Auth DO storage restored** | Only with the mode off: the boot after it drops the restored feed; mode on again = new epoch. | §3.2. |

### 6.2 Mode off, gradual deploys and rollbacks (D-b8)

**Claim.** Once a DO boot with the mode off (or a pre-feed release, or a boot that finds a real gap) completes at DO time `t_off`, no Worker mints for a session later than `c + B` after any commit `c` that should block it, whatever Worker versions still run.

**Proof.** Boot runs before any event, so every feed answer and every grant of the old regime was served before `t_off`, with `at < t_off`; a Worker-derived grant's `at` is one of those (lemma M, §5). From `t_off` the DO refuses (or serves a new epoch, which old grants and pages do not match). A commit at `c ≥ t_off` writes no row the old Workers can see, but any Worker mint needs an effective point with `now − E.at ≤ A`, and `E.at < t_off ≤ c`, so the mint happens by `c + B`. A commit before `t_off` wrote its row while the triggers existed (§3.5 applies). `iat' × 1000 ≤ E.at − S ≤ c − S`, so §5 holds too. ∎

This covers a gradual deployment (old `worker`-mode Worker versions beside a DO that booted `"do"`), `wrangler rollback` to a feed-era release with the mode off, and a rollback to a pre-feed release: the old Worker ignores grants, and the old DO either keeps the triggers (no gap: the feed stays complete, the cap trigger folds instead of dropping) or rebuilds a table (the next new boot finds the trigger missing: new epoch). Turning the mode on again starts a new epoch, and in each of these cases the fleet was already on the DO path, so the new epoch adds no herd.

### 6.3 Herds (D-b9, D-b11, D-b14)

Numbers at the #217 target: 10M sessions, ≈ 3,000 busy isolates, 330 colos, a DO ceiling of ≈ 390 renewals/s, of which steady reconfirmations and slides use ≈ 116/s (one per session per day).

| Event | Clients sent to the DO | DO load and recovery |
|---|---|---|
| Deploy (every isolate cold; triggers re-created, a column added, a table rebuilt) | none | Epoch kept (§3.2). Each new isolate waits ≤ 500 ms for one `signingKey` call, which carries the open page (§4.1), then the closed pages its grants need (D-b11): ≈ 3,000 `signingKey` calls (memory reads, ≈ 0.2 ms each, ≈ 0.6 s of DO CPU over the rollout) and a few closed-page reads per colo, the rest from the colo cache. A grant newer than the isolate's snapshot is served from its own safe point (D-b17). 0 renewals, except requests whose wait times out, which are admitted. |
| Journal or replication trigger change | none | Separate `triggersCurrent`. |
| Planned JWT rotation | none | ≈ 3,000 `signingKey` calls within B (≈ 270/s for 11 s, memory reads); isolates keep the retired key while their last snapshot without the `k:` row is within A (§4.2). K expiry costs one background `signingKey` call per isolate per 10 min and no fallback. |
| Colo open-page expiry | none | ≈ 1 + `I_c`·δ/(A/4) DO reads per colo per A/2 (§3.4). |
| Burst of R keys over the exact window | touched + `1 − (1 − d)²` of older grants | §3.3; the spill drains within `feedRetention`. |
| Genuine change of N users or sessions | N, over one refresh period | The app's own write. |
| `claimsVersion` bump (D-b10, D-b19) | every active session, spread over the window W | ≈ N / W extra renewals/s. With `"auto"`, W = min(n / 150 s⁻¹, `reconfirmAfter`): ≤ 150/s extra, ≈ 266/s in all at 10M (W ≈ 18.5 h), under the ceiling. An explicit W below N / 274 s (274/s being the spare ceiling) saturates the DO, and recovery is then as for a real gap; the DO and `ember deploy` warn (§2.6). |
| Auth DO outage longer than A | all, as today's path fails anyway | — |
| Real gap | all | Below. |

**Real gap at the #217 target** (D-b14, a stated limitation of slice (b)). 10M grants become useless; refreshes arrive over one JWT period, ≈ 37,000/s offered against ≈ 390/s. Admission holds each isolate's excess (§2.3) and spreads the DO's arrivals; the DO's own overload errors shed the rest, as today. Each DO renewal re-grants one client: the DO re-grants ≈ 23,000 clients per minute, so the last client recovers after ≈ 10M / 390 ≈ **7.1 h** (median ≈ 3.6 h). A client that cannot get through keeps its JWT until `exp` (≤ 4.5 min), then has none until a later refresh gets through. That is an outage at 10M. Slice (c) lifts it: with N Auth shards the fallback ceiling is ≈ N × 390/s. A lighter re-grant RPC (D-b1's direct SQL liveness read plus `claims`, without Better Auth's router or key decryption) would raise it within (b); it is a follow-up, not in these slices. The events that cause a real gap, each with its operator note (docs, b8):

| Event | Operator note |
|---|---|
| Mode turned off, then on again | Off already puts every refresh on the DO path; at scale, turning it off is itself the outage. Turn it on again off-peak. |
| Rollback to a pre-feed release that rebuilt a table, then forward | As above: the rollback already put the fleet on the DO path. |
| Auth DO restore (only with the mode off, §3.2) | As mode off and on. |
| A release that changes `FEED_COVERAGE` (a trigger coverage fix), or a rollback across one, and the roll-forward after it | Release-noted as "every grant renews at the DO once"; deploy off-peak; above ≈ 100k active sessions expect `N / 390 s` of degraded refreshes. |
| Emergency rotation | An incident: the herd is accepted (§4.3). |
| `Kr` unreadable (D-b12: a secret generation deleted by hand) | `ember keys status` shows it; recover with `ember keys rotate --jwt --emergency`. Never delete `EMBER_AUTH_SECRET_R<n>` by hand. |
| A crash between a table rebuild and the feed re-create | Rare and automatic; nothing to do. |

### 6.4 Older clients and existing deployments

- **Existing deployment turns the mode on:** no grants exist yet. Each client's next refresh takes the DO path, which issues a grant; from the one after, the Worker serves it. No migration, no client release.
- **Browsers on the app's origin** (cookie transport) gain from slice b7, with or without the cookie cache (§2.4's cost table).
- **Older bearer SDKs** ignore `set-auth-grant`. On a custom domain the colo-cached grant serves them (b6), and the Worker re-puts it as it slides, so they reach the DO about once per `reconfirmAfter` or slide, or when the entry is evicted or they change colo. On `*.workers.dev` they keep today's cost. They never break.
- **Better Auth's Expo client** (`@better-auth/expo`) sends `credentials: "omit"` and a manual `Cookie` header (`@better-auth/expo/dist/client.js:687`); once a `Set-Cookie` header carries any cookie under its prefix (`hasBetterAuthCookies`, `:551-563`, a gate), it stores every cookie of that header (`getSetCookie`, `:464-485,640-642`). The app must configure Ember's prefix, so it stores and replays `<prefix>.session_grant` and `session_data`: a cookie client, which gains from b7, like a browser.
- **The RN client at launch** validates the session through `/get-session` (`auth.ts:264-279`), a DO call today; from b3 that answer carries a grant (§2.2 step 3) and the RN client reads it (b4), so the next `/token` is served by the Worker without a persisted grant or the colo grant. `grantStore` stays in memory by default.
- **New SDKs against an older server** never send `x-ember-grant` (they send it only after a server sent a grant). No effect.
- **`session.updateAge: 0`** (slide on every request): every refresh takes the DO path, which slides it: correct, no gain.
- **Satellites (`remoteAuth`)**: they verify the origin's JWTs against its JWKS; Worker-minted tokens are signed by the same keys. Their revocation bound stays `jwtTtl` (§4.5).

## 7. Invariants

Stated over the model's state (sessions, users, keys, secret generations, the claims version, the DO's mode), not over the feed, so the feed is checked, not assumed. `c` below is the DO time of a commit.

| # | Invariant |
|---|---|
| I1 | **Revocation bound.** No token is minted for session `s` at DO time later than `c + B`, where `c` deleted `s`, changed a claim column of `s`, shortened `s.expiresAt`, or changed or deleted its user. |
| I2 | **Claims bound.** Every minted token's claims equal those computed from `s` and its user at some DO time ≥ mint − B by the claims function of the DO's current claims version, or, during the rollout of a version started at `cvAt`, by the previous version's function until the grant's turn in `[cvAt, cvAt + W]` (≥ mint − `reconfirmAfter` for inputs outside `s` and its user). |
| I3 | **`revokeSockets`.** Every token minted after a session-end commit (a DO token's mint time being its final check, §2.2 step 6) has `iat × 1000 ≤ r.at` for every revocation its hook recorded (§5). |
| I4 | **Expiry.** No token is minted at or after `s.expiresAt` as it is in the DO at the mint. |
| I5 | **Binding.** No Worker mint for `s` without `s`'s row token in the request, picked by Better Auth's precedence. |
| I6 | **Provenance.** Every accepted grant was built by the DO in a durable answer, or derived by Worker refreshes from one, under a current grant key and epoch. |
| I7 | **Keys.** No Worker signs with key `k` later than `c_k + B` after `c_k` deleted or retired `k`. |
| I8 | **Snapshot completeness.** For every snapshot a Worker uses for a grant, every row with `seq` in `(grant.seq, head]` that ever commits is in it, in an exact page or in the spill filter it uses. |
| I9 | **Monotone `iat`.** Worker `iat` ≥ the grant's `iat`; a revocation at `r.at` does not refuse tokens minted from a grant that `client-fresh` issued after `r.at`, nor from one a DO renewal issued more than 2S + 1 s after `r.at` (§5). |
| I10 | **Fail closed.** Every failed check ends at the DO path; no check failure produces a token or a 401 by itself. |
| I11 | **Wire compatibility.** `/token`'s status codes and body are those of the DO path for the same session state, except for ≤ B after a revocation (I1), when the Worker may still answer 200. Admission adds latency, never a status. |
| I12 | **Mode authority.** After a DO boot that turns the mode off or finds a gap completes at `t_off`, no Worker mint uses a snapshot or grant of the earlier regime later than `t_off + B`. |
| I13 | **Stability** (D-b9, D-b17). On a trace without faults, a refresh of a grant whose session and user rows were not written since its `seq`, with `conf` within `reconfirmAfter`, no slide due, the DO's current claims version, not issued by `client-fresh` within A + S, and, when its `seq` is below `floor`, none of its keys written in the folded range, is served by the Worker with no DO call, whatever DO renewals, atomic trigger re-creates, folds into the spill, age prunes within `feedRetention`, colo cache expiries, planned key rotations, key expiries (K) and isolate cold starts came before it. (The model's spill is a key set: it reproduces the key-level over-approximation, not hash collisions.) |
| I14 | **Fresh after revocation.** After a revocation of a live session's identity, a refused socket frame or HTTP call retried with `fresh` gets a token the revoking shard accepts, and the retry succeeds. |
| I15 | **Grant key availability.** After any sequence of `--auth-secret` rotations the CLI completes, every DO boot can unwrap `Kr`. |
| I16 | **Head page kept** (D-b16). No prune deletes `page(head)`; within an epoch `floor` never decreases, and every page from `page(floor)` to `page(head)` holds every committed row of its range. |

## 8. Model check

An explicit-state model checker in `packages/auth/test/refresh-model/`, landing in slice b2 (before the Worker path it checks), Node, pure state machines, like catalog.md §12.1 and e2ee's `review2` property test. It models the protocol, not the code; slice b5 adds a conformance test that replays the model's interesting traces against the implementation with fake clock, cache and DO faults.

**Actors.** The Auth DO (sessions, user, the feed rows, the spill (a key set, §3.3) and its folded pages, the safe point, the epoch, its mode and trigger state, keys, the grant key and the generation that wraps it, the bound secret generations, the claims version with its start and window, the clock); two Worker isolates (snapshot, page copies, key cache, in-flight fetch, a static mode flag each); one colo cache (any page, filter or grant ever served, plus forged entries); one client holding every grant ever issued to it (replay is free) and making socket and HTTP calls; one attacker holding a stolen token on some runs; one shard (revocations with its own clock); the CLI (secret rotations as separate add, rotate and delete steps, with `Kr` created either before or after the first rotation).

**Steps.** A DO transaction (sign-in, sign-out, user update, org switch, slide, shortened expiry, key rotation, emergency rotation, `claimsVersion` bump); opening and committing a transaction separately, with rows allocated inside and other transactions committing meanwhile (**interleaved runs**), or not (**serialized runs**); a DO boot (unchanged, atomic trigger re-create, mode off, pre-feed release with or without a table rebuild, coverage change, mode on again); a fold into the spill, a spill prune and an exact-page prune; a DO answer (page, truncated page run, spill filter, `signingKey` with its open page, `/token`, `/get-session`), with the safe-point read, the session read and the final check (§2.2 step 6) as **separate steps** of `/token`, and a sign-out able to commit between them; one RPC delivery; a cache put, get, eviction or poisoning; a Worker key fetch and a page fetch as separate steps, either one completing after other refreshes (a key newer than the snapshot is reachable); a K expiry; a Worker refresh (all checks of §2.3, in one step); a `client-fresh` refresh; a socket or HTTP call refused with `revoked` and its retry; a hook's `revokeSockets` delivery; a secret generation added, `Kr` re-wrapped, a generation deleted; a clock tick. Faults: DO crash (open transaction lost), RPC failure, cache miss, skew within ±S per actor, a transaction held open longer than B.

**Time.** One tick is 250 ms; `iat` has a granularity U = 4 ticks (1 s), so `floor` and `ceil` in R5 differ. A = 4, S = 2, B = 6, `jwtTtl` = 4 · (A + S + U) = 40 (the smallest §2.6 allows), `forMs` = 40, `feedRetention` = 8, `reconfirmAfter` = 24, K = 16, `claimsRollout` = 8 ticks. A tick step jumps to the next instant at which a guard changes, so the 64-tick horizon adds few states, and a quiet period longer than `feedRetention` followed by a prune and one write (bug 28) fits in it with `conf` still within `reconfirmAfter`.

**Checker.** Breadth-first search over canonical states (isolates symmetric, grant sets sorted), in two CI jobs, each under 2 minutes:

- **Protocol:** 1 user, 2 sessions, 2 isolates, 1 colo, 1 shard, ≤ 2 keys, ≤ 4 secret generations (deleting generation 1 takes a third rotation with generation 0 kept, `keys.ts:48-55`), page size 2, exact window 2 pages, responses capped at 1 page, ≤ 6 DO writes, clock ≤ 64 ticks.
- **Assembly:** 1 session, 1 isolate, the colo cache, no shard, page size 2, exact window 2 pages, responses capped at 1 page, ≤ 12 DO writes, so that two folds, a spill prune, truncated runs and an older cached filter are all reachable.

Safety: I1–I8, I10, I12, I13 (on fault-free traces), I15 and I16 in every state, for serialized and interleaved runs. Liveness, on the fault-free suffix: a live session's refresh is eventually served by the Worker with no DO call; I9, I14.

**Seeded bugs.** The model describes the design, not one slice's code, so all 31 ship with it in b2, including those whose behavior later slices implement. Each must produce a counterexample within 30 s; one that does not means the model is too weak, and the run fails:

1. a feed check that skips `u:<sub>` (I2; I1 on a user delete);
2. `iat` taken from the Worker clock (I3);
3. a grant issued from a DO answer produced before its commit, with a crash in between (I6, then I1);
4. a stale feed treated as fresh: the age check removed, or done on the cache's TTL (I1);
5. a key cache that ignores the `kx:` entry of an emergency rotation (I7);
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
19. a key cache that ignores the spill after a fold pruned the `kx:` row (I7);
20. `client-fresh` served by the Worker path (I14);
21. an HTTP 401 with `revoked` retried without `fresh` (I14);
22. an older spill filter used with a newer `floor` (I8, then I1);
23. the head of a truncated response adopted (I8, then I1);
24. a missing page treated as empty for a grant below it (I8, then I1);
25. `iat'` rounded up instead of down (I3);
26. `Kr` re-wrapped neither at boot nor by `rotateJwks`, with `Kr` created after the first rotation (I15; either re-wrap alone masks the other, so the rotation-time one is a confirmation channel, §4.3);
27. the claims-version check skipped (I2);
28. a prune that deletes `page(head)`: a revocation, a quiet period past `feedRetention`, a prune, one unrelated write, then a refresh of the pre-revocation grant (I16, I1);
29. a Worker-issued grant's `at` set to the Worker's clock instead of `E.at`, then refreshed in the other isolate, whose snapshot is older than the grant (I1, I3);
30. the retired-key grace measured from when the isolate first saw the `k:` row (I7);
31. the DO path's final check (§2.2 step 6) skipped, with a sign-out between the session read and the answer (I3).

## 9. Test plan

| Slice | Tests |
|---|---|
| b1 | **Differential property test** (Node, real `betterAuth` with the DO SQLite adapter over `node:sqlite`): random sessions, users, organizations and `claims` functions; Better Auth's `getJwtToken` vs the Worker minter: same header, same payload modulo `iat`/`exp`, both verify against the same JWKS; registered names in `claims` dropped on both. `signingKey()` under `EMBER_AUTH_SECRET_R<n>` and the legacy secret, behind the internal test flag; a missing key minted; the grant key generated once, wrapped at rest, stable across boots; imports non-extractable. Rotation while an isolate holds the old key: its tokens verify, the next fetch returns the new key, the grant key unchanged. **Secret rotation:** three `--auth-secret` rotations (CLI against a fake runtime): `Kr` and the newest JWT key re-wrapped each time, old generations deleted only after `wrappedUnder`; an older `wrappedUnder` retried, a missing one stops before any deletion; a boot with `Kr` under an older bound generation, or as legacy bare hex once a versioned generation exists, re-wraps it; `Kr` under a deleted generation logs, counts and shows in `ember keys status` (its admin endpoint and feature). The lazy DO forwards every argument (`signingKey`, `rotateJwks(opts)`). `ClaimsOf` drops registered names. |
| b2 | **Completeness matrix** in workerd (real `Auth` DO): every row of §3.1's writer table through its real endpoint or RPC writes its row in the same transaction; a rolled-back write leaves none; a slide, a no-op user write, a member change, a write of an `ignoreColumns` column and a `jwks` re-wrap write none; a shortened expiry writes one. **Serialization probe** (review A's, as a regression test): a transaction that awaits a timer and a `fetch` delays a concurrent RPC; the safe point never passes an open transaction and its time is the transaction's start. **Epoch**: kept on an unchanged boot, a re-create with a new session column, a table rebuild inside boot, a journal trigger change; changed when the epoch or a trigger was missing or `feed_cov` differed, including a rollback to a lower coverage and the roll-forward after it. **Mode authority**: a `"do"` boot drops the triggers, table, spill and epoch in one transaction; `invalidations`/`signingKey` throw `RefreshDisabled`. **Pages**: composition and truncation at 8 pages; `cv`/`cvAt`/`cvW` after a bump (`"auto"` from `max(rowid)`); `signingKey()` carries the open page. **Head page** (D-b16): a quiet hour, a prune, one write, and a grant from before a revocation inside that page still finds the row. Mixed versions. **The model** (§8), both jobs, all seeded bugs. |
| b3 | **Spill**: folding, the filter's bits and pinning, prune by folded page (sustained load of 2 × 65,536 rows per `feedRetention`: row count stays at its bound), the 2²⁰ cap, the cap trigger under an older release (no prune), the per-call prune limit and its worst-case time against the 100 ms budget. **Issuance**: `x-ember-refresh` binding from the loaded row (bad-signature bearer + valid cookie → bound to the cookie's token), no grant for an api-key session (header, a second header, a custom getter reading the bearer with a 32-character key generator: the SQL check refuses all), `slide` for `updateAge: 0`, `dontRememberMe`, `deferSessionRefresh` and after a slide (the captured session is the slid one); internal headers only with the option. `x-ember-grant-reset` on an own write, `/verify-email` (GET) included, none for another session's write. A grant on `/get-session`. **Final check**: a sign-out committed while `claims` awaits a `fetch` turns `/token` into a 401 with no grant. Claims drift with and without a `claimsVersion` bump, none for a `prev` of another session. |
| b4 | `ember keys rotate --jwt --emergency` (CLI test with a fake runtime): the key gone from `/jwks`, the grant key replaced, the spill emptied, `EMBER_AUTH_JWKS` rewritten; refused against a runtime without `keys/rotate-emergency`, against an answer without `emergency: true` (an older DO), and through the lazy entry point when it drops the argument. `rotateKeys({ emergency })` answers `embeddedJwksStale`. Shard: `revoked` on `authExpired`, on a refused `hello` and in the HTTP 401 body, only for a revocation. `EmberClient`: `{ fresh: true }` on each, `post`'s retry, the hello restart, the socket backoff, the HTTP second retry; `none` only after a grant. RN `EmberAuthClient`: `grantStore`, `set-auth-grant` handling on `/token` and `/get-session`, empty = drop grant and JWT, a `/token` sent before a reset discarded, `fresh`, `grantHeader`; everything dormant against a server that sends no grant. The examples' fetchers: `fresh`, the reset discard, a non-401 throws. |
| b5 | **Worker path** units: each check of §2.3 in order, each fallback reason, MAC tampering per field, skew at ±S and beyond, snapshot composition and coverage (truncated runs, a missing page below a grant, a spill-range grant with a missing exact page), the effective point (a grant and a key above the head, `iat'` from `max(at, P.at)`, a refresh every 300 ms after a DO renewal served by the Worker, `iat-behind` only after `client-fresh`), the spill check and filter pinning, the claims-version rollout, the cold-isolate wait (checks 1–2 first), admission (slots, the two classes, the class-2 cap, forward after the hold, no new status), the retired-key grace bounded by P₀, `workerStats` counters; `emberAuthLazy` and `emberAuth` give identical answers (one shared module). **Check 1 differential** against Better Auth's bearer plugin: a bearer with two dots, a raw bearer without `requireSignature`, a bearer plus `session_data` and session cookies (served, no cookie set), a session cookie alone (`no-token` until b7). **Workerd e2e** in `examples/files-auth-jobs/test/singletons.test.ts`: "refresh with grant: `auth` 0" (exact counts warm; cold: `signingKey` 1, `invalidations` 1), an old client without a grant (DO path), a bearer client that keeps a cookie jar (Worker path). **Revocation**: sign-out with a session-end hook calling `revokeSockets`; with `feedMaxAge: "2s"` a token minted inside the window is refused by the shard; the first refresh after B answers 401; a "member removed" `{ subject }` revocation followed by `fresh` re-auths a socket and an HTTP mutation. **Mode off** with a `worker`-mode Worker still running: no mint after B. **Conformance** replay of the model's traces. |
| b6 | **Colo coalescing**: N fake isolates with a fake cache and clock; DO reads per colo per A/2 within §3.4's bound; two hostnames share one entry. Colo grant: put, re-put in the older half, delete on reset, cache poisoning. |
| b7 | **Check 1 differential** against `getSignedCookie`: `__Secure-` and plain names (a tossed plain-name cookie never wins). Grant cookie attributes mirror the session cookie from the static settings, cleared with it; a cookie request without `session_data` takes `cookie-cache-missing` once and the DO answer restores it; `session_data` re-issued in both strategies and chunked, refused on a `cd` mismatch, never re-issued with a function `version`, absent cookie cache not created; a cookie-authenticated request after 10 Worker refreshes still verifies in the Worker; a `cookieCache.version` change sends grants to the DO through `cv`. |

## 10. PR slicing

Each slice is ≤ ~1,500 non-test lines (tests, the model and docs excluded) and leaves `main` releasable. The estimates below count the code each slice touches, against existing code of the same kind: the journal DDL and triggers in `packages/auth/src/ddl.ts` (428 lines), the verifier with its JWKS cache tiers in `verify-core.ts` (444), `lazy.ts` (277), `runtime/src/auth-outbox.ts` (509). Nothing reaches users until b5 exposes the public option, with one exception: b1's `definePayload` drops registered claim names (`iss`, `aud`, `exp`, `iat`, …) from `claims` in every mode. That is a fix: today such a `claims` function can override the 5-minute expiry (§11 row 14, release-noted).

| Slice | Ships | Always on (why compatible) | Lines (breakdown) |
|---|---|---|---|
| **b1. Keys and minter** | `Auth.signingKey()` (JWT key, grant key; `page` absent until b2), behind the internal `EmberAuthSettings` test flag that b2 also uses, `Kr` generated lazily at its first call; `Kr` wrapping and D-b12's re-wrap at boot (bare hex included) and in `rotateJwks`; `wrappedUnder` through `rotateJwks`, `EmberAuthHook.rotateKeys`' answer type (`config.ts:78`) and the rotation endpoint's JSON (`worker.ts:681-684`); the admin endpoint `GET /api/_ember/auth/status` in `admin-api.ts` with its `ADMIN_FEATURES` entry `auth/status` and a contracts.md "Dashboard" row; the CLI's secret-rotation reordering and retry, and `ember keys status`; the Worker minter (`refresh/mint.ts`: import, cache, parity); static `jwtTtl` and issuer helpers; registered claims dropped in `definePayload` and in `ClaimsOf`; the lazy DO forwarding `...args` and `signingKey` | the RPC method (refused without the test flag; reachable only through the binding, like `api("signJWT")`); the re-wrap (a no-op without `Kr`; the newest JWT key re-wrapped, which Better Auth reads as before); `wrappedUnder` and the status endpoint are additive; the CLI deleting old generations after the rotation instead of before; `definePayload` dropping registered names changes tokens only for an app whose `claims` set `iss`/`aud`/`exp`/… (release note) | ~830 (`signingKey` + memo 150, `Kr` storage, wrap, re-wrap 150, `wrappedUnder` plumbing 30, status endpoint 70, CLI ordering, retry and `keys status` 130, minter 200, static settings 60, `definePayload` and `ClaimsOf` 20, lazy 20) |
| **b2. Feed core (DO side)** | table, triggers generated from `tableSpecs` minus `ignoreColumns`, safe point, epoch, gap and coverage detection, mode authority, the claims version record with `"auto"` W, pages and their MACs, the exact-page prune that keeps `page(head)`, `Auth.invalidations({ from })`, `signingKey()`'s open page, the lazy DO's `invalidations`; the probe test; the model; enabled by the test flag only | the boot's separate feed `triggersCurrent` check (one read; drop DDL when absent is a no-op) | ~1,000 (DDL and triggers 310, epoch, coverage, mode authority 180, safe point 60, pages, HKDF, MAC, in-memory index, RPC 340, claims version and W 70, flag 30) |
| **b3. Spill and grant issuance (DO side)** | spill table with its `seq` index, cap trigger, folded pages, bounded prune, filter and `invalidations({ spill })`; `handle(…, { refresh, prev })`, `x-ember-refresh` on `/token` and `/get-session` (capture, SQL row check, `slide`, `cd`, `cv`, `at`), the final check, `x-ember-grant-reset`, the claims drift check, `tokenSelfInvalidations` | `handle`'s optional argument, which older Workers never pass; the internal headers and the final check, only when it is passed; all still behind the test flag | ~1,120 (spill 420, issuance 400, final check 30, reset 120, drift 100, plumbing 50) |
| **b4. Emergency rotation and client liveness** | `rotateJwks({ emergency })` with its confirming answer, the admin endpoint and `keys/rotate-emergency`, `ember keys rotate --jwt --emergency` (feature check, confirmation, `/jwks` check, `EMBER_AUTH_JWKS` rewrite), `EmberAuth.rotateKeys(env, { emergency })`; shard `revoked` on `authExpired`, `hello` and HTTP 401s; `AuthTokenFetcher({ fresh })` and `EmberClient`'s retries; RN `grantStore`, grant handling (`/token` and `/get-session`, the reset discard), `fresh`, `grantHeader`; the examples' fetchers (`fresh`, the reset discard, throw on a non-401) | `--emergency` is a new flag; `revoked` is an additive field older clients ignore; SDKs send `x-ember-grant` (and `none`) only after a server sent a grant (none does yet); the examples throwing on a non-401 is what the e2ee example and RN already do | ~1,030 (DO 80, admin endpoint 60, CLI 140, `rotateKeys` 30, shard 50, `EmberClient` 220, RN 280, examples 170) |
| **b5. Worker refresh (bearer requests, isolate tier)** | the public `ember.refresh` option (`ignoreColumns`, `claimsRollout: "auto"`) and its static settings (with the CLI embedding); `ember deploy`'s `claimsRollout` warning; Worker checks (§2.3) for bearer requests only (no cookie name needed: a session cookie is `no-token` until b7) in one module shared by `worker.ts` and `lazy.ts`; the effective point; snapshot index, coverage and spill check; isolate page and key fetches with the cold wait; key cache with the P₀ grace and background K refetch; admission with two classes; `set-auth-grant`/`x-ember-grant`; `auth.fetch(request, env, ctx?)`; counters; the status endpoint's `sessions`; contracts.md "Auth"; PLAN §9's D-b3 sentence | `sameStaticSettings` treats an absent `refresh` as equal (older CLIs; the DO decides, §6.1); the Worker strips the internal headers from every DO answer; the runtime passes `ctx` to `auth.fetch` (ignored by older auth packages) | ~1,450 (option, `assertEmberExtras`, static settings, CLI and deploy warning 280, checks with the effective point 440, snapshot and spill 240, fetches and cold wait 170, key cache 110, admission 90, transport 30, counters 40, runtime `ctx` and status 50) |
| **b6. Colo tier and colo grant** | colo feed tier with jitter, read-before-fetch, filter adoption and issuer-host keys (§3.4); colo grant for bearer requests: put, get, re-put and delete (§2.4) | only in `worker` mode | ~470 (feed tier 270, grant 200) |
| **b7. Cookie transport** | static `cookie` (exact session-cookie name, secure name and flag, attributes) and `cookieCache` settings; cookie requests in check 1; the grant cookie and the colo grant for cookie requests (§2.4); `session_data` re-issue bound by `cd`; `cookie-cache-missing`; `cookieCache.version` folded into `cv`; contracts.md | only in `worker` mode | ~730 (settings 110, check 1 cookie branch 60, cookie 150, re-issue in two strategies with chunking 350, colo grant reuse 10, `cv` 50) |
| **b8. Proof and docs** | the remote proof write-up (§12), docs pages with §6.3's operator notes, release notes | — | ~0 code (≈ 400 lines of docs) |

## 11. Public surface

Rows marked *behavior* add no name but change what an existing name does. Option C as proposed in #217, approved by the manager.

| # | Surface | What | Slice |
|---|---|---|---|
| 1 | `EmberAuthExtras.refresh?: RefreshSettings` | `type RefreshSettings = { mode: "do" \| "worker"; feedMaxAge?: AuthDuration; reconfirmAfter?: AuthDuration; feedRetention?: AuthDuration; claimsVersion?: number; claimsRollout?: AuthDuration \| "auto"; ignoreColumns?: { user?: string[]; session?: string[] } }`, `type AuthDuration = string \| number` (number = seconds, Better Auth's unit for `expiresIn`/`updateAge`). Defaults `"10s"` (2–60 s), `"24h"`, `"1h"`, `0`, `"auto"` (D-b19), none. `ignoreColumns` names must be columns of the table, never `id`, `token`, `userId`, `expiresAt` or a column Ember's own claims read. Checked by `defineAuth` (`assertEmberExtras`) with §2.6's rules; embedded in the static settings. | b5 |
| 2 | `AuthStaticSettings.refresh?: { mode: "worker"; feedMaxAgeMs: number; reconfirmAfterMs: number; jwtTtlS: number; requireSignature: boolean; apiKeyHeaders: string[]; apiKeyCustomGetter: boolean; cookie?: { name: string; secureName: string; attributes: { sameSite: string; secure: boolean; domain?: string; partitioned?: boolean; path: string } }; cookieCache?: { maxAge: number; strategy: "compact" \| "jwe"; version: string \| null } }` | What the Worker needs without Better Auth. Absent: the Worker path is off. `cookie` and `cookieCache` from b7 (`version: null` when it is a function: no re-issue); the rollout window comes from the DO's pages (`cvW`), not from these settings. | b5, b7 |
| 3 | `EmberAuthHook.fetch(request, env, ctx?)` / `EmberAuth.fetch`, `EmberAuthLazy.fetch` | Optional `ExecutionContext` for background feed refreshes. | b5 |
| 4 | HTTP: response header `set-auth-grant`, request header `x-ember-grant` (a grant, or `none`), cookie `<prefix>.session_grant` | §2.4, §5.1. The app's CORS must allow and expose them for cross-origin clients. | b5, b7 |
| 5 | *behavior* `GET <basePath>/token` in `worker` mode | Served by the Worker when §2.3 holds; `/token` hooks run only on DO renewals (§2.6); excess DO-path requests held by admission; `session_data` re-issued by the Worker from b7. Status codes and body unchanged (I11). | b5 |
| 6 | `AuthRpc.signingKey(): Promise<AuthSigningKey>` | `{ kid: string; alg: string; jwk: JsonWebKey; grant: { kid: string; key: string }; page?: AuthFeedPage }` (`page`, the open page, from b2). Internal. | b1 |
| 7 | `AuthRpc.invalidations(q: { from: number } \| { spill: number }): Promise<AuthFeedPage[] \| AuthFeedSpill>` | Page: `{ ep; kid; n; closed; head; at; floor; spill: { from; to } \| null; cv: string; cvAt: number; cvW: number; rows: string; mac: string }` (`rows` base64url of 14-byte records). Spill: `{ ep; kid; from; to; bits: string; mac }`. Throws `RefreshDisabled` when the DO does not serve the mode. Internal. | b2, b3 |
| 8 | `AuthRpc.handle(request, plan?, opts?: { refresh: boolean; prev?: string })` | §2.2. Internal. | b3 |
| 9 | `EmberAuth.workerStats()` | Gains `refreshes`, `refreshFallbacks: Record<RefreshFallbackReason, number>`, `feedReads: { do: number; colo: number }`, `admissionHeld`, `claimsDrift`, with `type RefreshFallbackReason = "client-fresh" \| "api-key" \| "cookie-cache" \| "cookie-cache-missing" \| "no-token" \| "no-grant" \| "bad-grant" \| "token-mismatch" \| "expired" \| "slide-due" \| "reconfirm" \| "feed-stale" \| "feed-epoch" \| "feed-floor" \| "spilled" \| "claims-version" \| "invalidated" \| "iat-behind" \| "no-key" \| "no-issuer" \| "do-disabled" \| "error"`. `AuthStats` gains `grantKeyUnreadable` (b1) and `tokenSelfInvalidations` (b3). | b5 (b1, b3 for `AuthStats`) |
| 10 | `ember keys rotate --jwt --emergency`; `ember keys status`; `AuthRpc.rotateJwks(opts?: { emergency?: boolean })` answering `{ keys, emergency?: true, deletedKids?, grantKid?, wrappedUnder? }`; `EmberAuthHook.rotateKeys`' answer and the rotation endpoint's JSON gain `wrappedUnder?`; admin endpoint `GET /api/_ember/auth/status` (`{ grantKey: "ok" \| "unreadable"; wrappedUnder; claimsVersion?; sessions? }`) with feature `auth/status`; admin feature `keys/rotate-emergency`; `EmberAuth.rotateKeys(env?, opts?)` answering `embeddedJwksStale?: true` | §4.3. Destructive: tokens signed with the old key stop verifying as verifiers refresh their JWKS; every grant falls back once. The CLI fails unless the answer confirms the emergency. | b4 (`keys status`, the status endpoint, `wrappedUnder`: b1; `claimsVersion`, `sessions`: b5) |
| 11 | `AuthTokenFetcher` gains `(opts?: { fresh?: boolean })`; shard frame `authExpired`, the `hello` refusal and the HTTP 401 `error` gain `revoked?: true`; RN `EmberAuthClientOptions.grantStore?: GrantStore \| false` (default: memory; `/get-session` brings a grant at launch, §6.4) with `interface GrantStore { get(): Promise<string \| null>; set(grant: string): Promise<void>; clear(): Promise<void> }` and `grantHeader?: "same-origin" \| "always" \| "never"` (default `"same-origin"`, for Expo web) | §5.1, §2.4. A grant is not a credential, so it needs no SecureStore; `TokenStore` (`packages/react-native/src/storage.ts:22-26`) is unchanged. Ember ships no browser auth SDK; the examples' fetchers show the pattern. | b4 |
| 12 | *behavior* PLAN §9, contracts.md "Auth" | D-b3's sentence; the refresh contract and §2.6's items (`claimsVersion` included); read-your-writes for the writing session (§5.1); plain fetchers after a live revocation (§5.1). | b5 |
| 13 | Singleton test scenarios | `refreshRenew` (`auth.handle`), `refreshFeed` (`auth.invalidations`), `refreshKey` (`auth.signingKey`), with exact counts in `singletons.test.ts` (§13). | b5 |
| 14 | *behavior* `definePayload` | Registered names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) returned by `claims` are dropped in every mode (§2.6); release note. | b1 |

All new types use `unknown` over `any` and are exported from `@freecorps/ember-auth` and `/lazy` (dx.md §3.4).

## 12. Remote proof

**Inside the bench envelope** (slice b8, needs the owner's authorization, PLAN §18): re-run auth-r7's refresh steps (`docs/spikes/remote/scripts/auth-r7.ts`, `workers/authgen.js`) on `*.workers.dev` with `ember.refresh.mode: "worker"`:

- c = 20, 50 and 100, 20 s each, 200 sessions, agents in `enam`; every agent keeps a grant per session from `set-auth-grant` and sends it.
- **Expected:** throughput tracks the agents (no plateau at 390/s); DO renewals = the 200 first grants, then none, although each session refreshes every 0.1–0.5 s (D-b17; `iat-behind` and `feed-floor` ≈ 0); Auth DO requests during the steady part ≈ isolates / 5 s for feed reads plus isolates / 600 s for keys, ≪ 1 % of refreshes; Worker CPU per refresh ≈ 0.6 ms (+ ≈ 15 µs).
- **Revocation:** mid-step at c = 50, sign out 10 sessions through `/sign-out`; record per session the time from the sign-out's response to its last 200 and its first 401 across agents. Expected: last 200 ≤ B = 11 s, every request after it 401.
- Same envelope as slice (a): ≤ 240,000 requests, cost ≈ $0.10.

**Draft for #283** (replaces (C) once b6 lands; needs a custom domain on an `ember-bench-*` zone of the FreeCorps account):

> ### #217 (C): JWT refresh at 10M-client rate, Worker-side
>
> **Claim.** With `ember.refresh.mode: "worker"` on a custom domain, refresh throughput is bound by Worker isolates, not by the `Auth` DO: 33,000 refreshes/s held, and a session ended during the hold stops refreshing within B = 11 s.
>
> **Expected result.** 33,000/s held for 5 minutes with p99 < 100 ms. Auth DO requests: feed reads ≈ Σ over colos of (1 + busy isolates/25) per 5 s (agents in `enam` hit few colos with many isolates each: ≈ 15/s at 5 colos and 1,500 busy isolates), key fetches ≈ isolates / 600 s, renewals = the 10,000 first grants during the ramp, then ≈ 0 (no session reaches its slide or `reconfirmAfter` in 7 minutes; one refresh per session every 0.3 s is served by the Worker, §5). Revoked sessions: last 200 ≤ 11 s after sign-out. A second agent group that ignores `set-auth-grant` (older SDKs) is served from the colo-cached grant after its first refresh.
>
> **Setup.** As slice (a)'s script, plus a custom domain (route to the Worker, so the Cache API works); 10,000 sessions signed up in advance; ≈ 1,700 agents, one loop each (90 % carrying grants, 10 % not); a 2-minute ramp, a 5-minute hold; during the hold sign out 100 sessions and measure, per session, the last 200 and the first 401 of refresh and the first `unauthenticated` of a `sensitive` call (expected immediate). Read analytics before teardown: Worker per-second counts, Auth DO requests and CPU, and through a debug route each isolate's `workerStats` (fallback reasons, `feedReads`, `admissionHeld`) with its `cf.colo`.
>
> **Expected cost.** 13.9M Worker requests ($4.20 at $0.30/M); Auth DO requests ≈ 0.1M ($0.02); rows written ≈ 0 (`/token` is exempt from the rate limiter; Worker refreshes touch no DO); agents ≈ 714k agent-seconds ≈ 90k GB-s ($1.10). Total ≈ **$6**. **Cap: $15**; abort if the first 30 s project above it.
>
> **Pass/fail rule.** Pass when, over the hold: every second serves ≥ 33,000 refreshes with < 0.1 % errors and 0 CPU-exceeded invocations; p99 < 100 ms; Auth DO requests < 0.5 % of refreshes; per colo, DO feed reads per 5 s average ≤ 1 + its busy isolates / 25 (§3.4's coalescing bound with δ = 100 ms); `iat-behind` + `feed-floor` < 0.1 % of refreshes; every revoked session's last 200 is ≤ 11 s after its sign-out and its `sensitive` calls fail at once; teardown verified by listing. Fail otherwise, with the numbers that show what bound it (Worker CPU, isolate count, feed reads per colo, fallback reasons). Invalid, re-run at most once: the agents did not offer 33,000/s.

## 13. Open questions

Only what changes a PLAN decision:

1. **D16.** The proposal asked for a D16 allowlist entry. This note's reading: D16 covers requests routed to non-global shards, and `/api/auth/token` is not one (both reviews agree), so the counts go into new `singletons.test.ts` scenarios (§11 row 13) and D16's allowlist is unchanged.

Follow-ups, not in these slices: verifiers consulting `kx:` rows for emergency-rotated `kid`s (bound B instead of ≤ 15 min, and no reliance on rewriting `EMBER_AUTH_JWKS`); `/get-session` returning a grant and its `set-auth-jwt` from the Worker (`auth.ts:268`); the lighter re-grant RPC of §6.3; a DO-advertised admission budget that caps the fleet's total, not each isolate's; an `ember deploy` warning when the `claims` source changed and `claimsVersion` did not; numeric `jwtTtl` in `"do"` mode (§2.6); #243 (pre-warm on "refresh (JWT mint)") moves to the Worker minter, and #235's auth commands write through the adapter, so the triggers cover them.

## Appendix A: review resolutions

### Round 1

Manager decisions D-b6–D-b9 plus reviews A and B of revision 1 (8def85ca). Section and slice names refer to revision 2; B's nits are numbered n1–n6 in the order of its list.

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

### Round 2

Manager decisions D-b10–D-b14 plus reviews A and B of revision 2 (c60b9fcc). Section and slice names refer to revision 3 (slices re-cut into b1–b8; old b3 → b4, b4 → b5 + b6, b5 → b7, b6 → b8).

| ID | Defect | Resolution | Sections |
|---|---|---|---|
| A2-M1 | After a `{ subject }` revocation HTTP calls retry with a backdated Worker token and fail for ≈ 12 s; a refused `hello` runs signed out | `revoked: true` on the HTTP 401 body and the `hello` refusal too; `post`, the hello path and the `auth` frame retry with `fresh`; socket backoff, HTTP second retry; plain fetchers' window stated; I14 covers HTTP; bug 21 | §5.1, §7, §8, §9, §11 |
| A2-M2 | A deploy that changes `claims` reaches no grant for up to 24 h | D-b10: `claimsVersion` in every grant (`cv`), the DO's version and start in every page, rollout spread, load stated; I2 extended; bug 27 | §0, §2.1, §2.3, §2.5, §2.6, §3.3, §6.3, §7, §8 |
| A2-M3 | Cold isolates and key drops send unthrottled traffic to the DO on every deploy and rotation | D-b11: admission for every fallback; cold isolates wait for one key and feed fetch; planned retirements keep the old key ≤ 2 s; key validity checked against the spill, not only `floor`; deploy and rotation rows with numbers | §2.3, §3.6, §4.2, §4.3, §6.3, §7 |
| A2-M4 | I13 unsatisfiable as safety or not violated by bug 15 as liveness | I13 restated as a safety property on fault-free traces with no `no-key` exception (A2-M3 removed its cause); bugs 15 and 16 violate it | §7, §8 |
| A2-M5 | The spill is never pruned at the note's own load and grows without bound | Spill rows leave by folded page once it is older than `feedRetention`, hard cap 2²⁰; bound and false-positive rates stated (≤ 17,464 keys, 0.42 %; 22 % at the cap); sustained-load test | §3.3, §9 |
| A2-M6 | Truncated responses and missing pages can hide rows from a snapshot; the model never reaches the cap | R9: head only from a response containing its page, usability over every page between `seq` and the head; model responses capped at 1 page plus an assembly job; bugs 23, 24 | §0, §2.3, §3.3, §8 |
| A2-m1 | Spill filter version not pinned to the snapshot | Filter used only when its `(from, to)` equals the snapshot's `spill`; bug 22; the assembly job reaches an older cached filter | §3.3, §2.3, §8 |
| A2-m2 | Model ticks hide the `iat` floor; `jwtTtl` = 4 breaks §2.6 | Tick 250 ms, `iat` in 4-tick units, `jwtTtl` = `forMs` = 40, 64-tick horizon with deadline jumps; bug 25 | §8 |
| A2-m3 | `x-ember-grant-reset` limited to non-GET; `/verify-email` is a GET | Reset on any answer that wrote the caller's own `s:`/`u:` rows, by SQL lookup of the request's session; GET writers listed; b3 test | §2.2, §5.1, §9 |
| A2-m4 | The 503 contradicts D-b2/I11 and does not cap global load | D-b13: no 503; hold then forward; I11 kept with "latency, never a status"; the DO's overload errors stated as the actual limiter; a fleet-wide budget is a follow-up | §0, §2.3, §6.3, §7, §13 |
| A2-m5 | API-key exclusion relies on token shape and one header | R8: `SELECT 1 FROM session WHERE id = ? AND token = ?` at issuance; `apiKeyHeaders: string[]`; a custom getter turns the Worker path off | §2.2, §2.3, §11 |
| A2-m6 | `feed_cov` on rollback unspecified; a coverage fix is an outage | Gap on `≠`, every create writes its own value; a coverage change stays a real gap (a targeted backfill cannot know which keys a missed event class touched), with an operator note | §3.2, §6.3, §9 |
| A2-m7 | PITR can reuse `seq`s under the same epoch | Ember has no Auth DO restore and a restore runs only from code in the DO; any future one must run with the mode off, so the next boot drops the feed; failure row | §3.2, §6.1, §6.3 |
| A2-m8 | Grant timing taken from the pre-slide session | Rejected: `getSessionFromCtx` overwrites `ctx.context.session` with the endpoint's answer, the slid session after a slide (`session.mjs:218-222,277`), which review B also verified; the citation is now in §2.2; b3 test after a slide | §1, §2.2, §9 |
| A2-n1 | Check 1 needs a differential test | b5 differential against the bearer plugin and `getSignedCookie` (two-dot bearer, `__Secure-` vs plain names) | §2.3, §9 |
| A2-n2 | `revokeSockets` citation | `shard.ts:4731-4770`; `isRevoked` at `:4776-4799` | §5 |
| A2-n3 | S is pairwise | Stated once: S bounds every pair of clocks | §3.5 |
| B2-M1 | `Kr` unreadable after two `--auth-secret` rotations | D-b12: re-wrap in the rotation transaction and at boot, the CLI deletes generations only after `wrappedUnder`; unreadable `Kr` logged, counted, shown, recovered by `--emergency`; I15, bug 26; failure rows | §0, §2.1, §4.3, §6.1, §6.3, §7, §8, §9, §10 |
| B2-M2 | `claims` code changes and `cookieCache.version` bumps reach Worker tokens only after `reconfirmAfter` | As A2-M2 (D-b10), `cookieCache.version` folded into `cv` in b7; the drift check names a missing bump as a cause | §2.4, §2.5, §2.6 |
| B2-M3 | Spill never shrinks; filter saturates | As A2-M5 | §3.3 |
| B2-M4 | `x-ember-grant-reset` misses GET writers | As A2-m3, using B's rule (the caller's own keys in `(h0, head]`), which also removes false resets | §5.1 |
| B2-M5 | Emergency rotation silently downgraded by the lazy DO, an older runtime, an older DO | Confirming answer, admin feature `keys/rotate-emergency`, CLI refuses unconfirmed results and checks `/jwks`; lazy forwards `...args` and gains `signingKey`/`invalidations`; b4 tests | §2.2, §4.3, §6.1, §9, §10, §11 |
| B2-M6 | Embedded `EMBER_AUTH_JWKS` keeps trusting the deleted key in new isolates | The CLI's emergency path always rewrites it; `rotateKeys` answers `embeddedJwksStale`; no dashboard emergency; satellites told to redeploy; verifier-side check is a follow-up | §4.3, §11, §13 |
| B2-M7 | b2 and b4 line budgets not credible | Re-cut into b1–b8 with breakdowns against comparable code; each ≤ ~1,400 | §10 |
| B2-m1 | `apiKeyHeader` cannot represent the plugin; shape heuristic | As A2-m5 | §2.2, §2.3, §11 |
| B2-m2 | `feed_cov` uses `<` | As A2-m6 | §3.2 |
| B2-m3 | Static settings lack cookie data for the lazy Worker | `cookie` and `cookieCache` in row 2; a function `version` means no re-issue | §2.4, §11 |
| B2-m4 | Plain fetchers and HTTP calls stuck after a live revocation | As A2-M1; backoff for sockets; plain fetchers' window stated rather than retried for 63 s on HTTP | §5.1 |
| B2-m5 | 503 changes status codes; no slice ships `Retry-After` handling | As A2-m4 (D-b13): no new status; b4 ships the examples' fetcher fix | §0, §2.3, §10 |
| B2-m6 | b1 contradicts §2.1 and D-b8 | b1's `signingKey()` runs behind the internal test flag, generates `Kr` lazily, and omits `ep`/`seq`/`at` until b2 | §2.1, §10, §11 |
| B2-m7 | Colo cache keys use the request host | Keyed by the static issuer's host | §2.4, §3.4, §9 |
| B2-m8 | §11 row 11's "web SDK" does not exist | Dropped; `grantHeader` on RN `EmberAuthClientOptions` (Expo web); browsers gain through cookies and colo grants; the examples' fetchers ship the pattern | §2.4, §11 |
| B2-m9 | `fresh` sends `none` regardless of the grant gate | `none` only after this client received a grant | §5.1, §10 |
| B2-n1 | `x-ember-grant-reset` leaks to older Workers | Internal headers only when `opts` is passed | §2.2, §10 |
| B2-n2 | Hooks warning fires for most apps | Under `ember dev` only, worded "if your hooks act on `/token`" | §2.6 |
| B2-n3 | Better Auth's Expo client never stores the grant cookie | Named in §6.4: served by the colo grant | §6.4 |
| B2-n4 | `Duration` name collision; seconds unexplained | `AuthDuration`; seconds as Better Auth's unit | §2.6, §11 |

### Round 3

Manager decisions D-b15–D-b19 plus reviews A and B of revision 3 (f76fdcac). Section and slice names refer to revision 4. Review A's nits are A3-n11–n15, review B's B3-n1–n6, in the order of their lists.

| ID | Defect | Resolution | Sections |
|---|---|---|---|
| A3-B1 | Prune step 3 deletes the open page; one later write makes it exact again without its rows, and a revoked session's grant is served until `reconfirmAfter` | D-b16: `page(head)` is never pruned; I16; seeded bug 28, reachable with `feedRetention` = 8 and `reconfirmAfter` = 24 ticks in the 64-tick horizon; b2 test | §0, §3.3, §7, §8, §9 |
| A3-M2 | A fresh key has `key.seq > P.head`, so cold starts, K expiry and rotations leave isolates keyless and send their traffic to the DO | D-b17's rule for keys (a key above the head is covered by its own safe point); `signingKey()` carries the open page, a snapshot the isolate adopts, so a key is usable on import; K refetches in the background and keeps the current key; deploy and rotation rows restated; the model splits key and page fetches and has K | §0, §2.3, §4.1, §4.2, §6.3, §8 |
| A3-M3 | A browser whose `session_data` lapsed never gets it back; its cookie HTTP goes to `lookupSession` until the next DO renewal | D-b18: `cookie-cache-missing` sends that cookie request to the DO once, which re-creates it (today's cost); cost table per client kind; b7 test | §2.3, §2.4, §9, §11 |
| A3-m4 | Bug 26 unreachable with ≤ 3 generations, and the boot re-wrap masks the rotation-time one | ≤ 4 generations, `Kr` created before or after the first rotation; bug 26 removes both re-wraps; D-b12 and §4.3 state that the boot re-wrap is the safety mechanism and `wrappedUnder` a confirmation | §0, §4.3, §8 |
| A3-m5 | The retired-key grace counts from when the isolate first saw the row, breaking I7 | Grace only while P₀, the newest snapshot without the `k:` row, is within A, so the last mint is by `c_k + B`; I7 is `c_k + B` for both cases; bug 30 | §4.2, §4.3, §6.1, §6.3, §7, §8 |
| A3-m6 | The DO path can mint after a sign-out that commits while `claims` awaits | Final check: R8's SQL check re-run synchronously as the answer leaves, 401 on a miss; §5 step 1 and I3 define a DO token's mint time; the model splits read, check and final check; bug 31 | §2.2, §5, §7, §8, §9 |
| A3-m7 | Check 7's spill branch omits the exact pages above `floor` | Check 7 requires every page from `page(max(seq, floor))`, spill branch included; §4.2 refers to it | §2.3, §4.2 |
| A3-m8 | Read-your-writes fails under a concurrent refresh | Restated: holds for a `/token` sent after the write's answer; an in-flight one is bounded by B (I2); new SDKs and the examples discard a `/token` answer sent before a reset | §5.1, §9, §10 |
| A3-m9 | Credential-free junk fills the admission FIFO ahead of real renewals | Admission covers `/token` only, with two classes: a MACed grant bound to its token first; the rest behind it, at most 64 waiting per isolate, the excess forwarded at once as today; §4.5 says "cost what they cost today" | §2.3, §4.5, §9 |
| A3-m10 | A hot user or session column no claim reads invalidates every grant | `ignoreColumns` in `ember.refresh`, removed from the triggers' lists, contract item; `AuthStats.tokenSelfInvalidations` flags an unlisted one | §0, §2.6, §3.1, §10, §11 |
| A3-n11 | The `jwks` UPDATE trigger fires on a re-wrap | `WHEN OLD.expiresAt IS NOT NEW.expiresAt`; b2 test | §3.1, §9 |
| A3-n12 | `user.updatedAt` missing from D-b4 | Added to D-b4 and §2.6 | §0, §2.6 |
| A3-n13 | §3.4 omits spill-filter refetches; cold steps are serial | Filter refetch per fold added to the load; a snapshot whose spill changed is adopted only with its filter; the key answer carries the open page, so no serial dependency remains | §2.3, §3.4, §4.1 |
| A3-n14 | §3.5 and §6.2 compare `at` and `c` across DO instances: bound A + 2S | Rejected: the bound is stated in true time with S bounding every pair, including "a DO that moved machines" (§3.5); an old instance's answers precede the new instance's commits in true time, so only (Worker, old DO) and (shard, old DO) enter; one sentence added | §3.5 |
| A3-n15 | An older `wrappedUnder` is a rollout, not an old runtime | Retried as today's loop (20 × 1.5 s); a missing one stops | §4.3 |
| B3-M1 | Check 9 pins any session refreshed more often than ≈ 1 s + snapshot age to the DO; §12 and I13 fail | D-b17: each grant carries its safe point `(seq, at)`; the Worker mints from `E = (max(seq, P.head), max(at, P.at))`; a non-fresh DO renewal records `grant.iat = floor((at0 − S)/1000)`; lemmas M and L prove §3.5, §5 and §6.2 for serialized and interleaved runs; I9 narrowed (≈ 2S + 1 s, recovered by `fresh`); I13 restated. Simulation (`docs/spikes/auth-refresh/iat-sim.mjs`, B's model plus check 7's `seq ≤ P.head`, which made rev 3 worse on a busy feed): rev 3 99.1 / 90.6 / 35.4 / 6.3 % DO path at 0.3 / 1 / 3 / 6 s; rev 4 first grants only at every interval, busy or quiet feed. §12 expects first grants only and bounds `iat-behind` + `feed-floor` | §0, §2.1, §2.2, §2.3, §3.5, §5, §7, §12 |
| B3-M2 | RN and the examples replay Better Auth's cookies, so `cookie-cache` catches them in b5–b6 | D-b18: check 1 follows the transport; a bearer that verifies makes a bearer request whatever cookies it carries (the verifier never reads `session_data` next to a bearer, `verify-core.ts:386-388`), so no `credentials: "omit"` client change is needed; b5 e2e with a cookie jar | §2.3, §2.4, §9 |
| B3-m1 | Check 1 needs the exact cookie name in b5/b6 | b5–b6 serve bearer requests only (a session cookie is `no-token`); b7 ships the exact name with the cookie transport and the cookie differential, so no tossed cookie is ever read by name guess | §2.3, §2.4, §9, §10 |
| B3-m2 | The Expo client claim is wrong both ways | Corrected: it stores every cookie of a prefixed header and replays `session_data` and the grant cookie, so it is a cookie client that gains from b7 | §2.4, §6.4 |
| B3-m3 | The satellite bound `jwtTtl + B` contradicts §5 | Satellites keep `jwtTtl` (§5 step 5); `POST auth/revoke-sockets` reaches them | §4.5, §6.4 |
| B3-m4 | The `jwks` trigger marks re-wraps; `rotateJwks`' re-wrap of the newest JWT key is a no-op | As A3-n11; D-b12 step 2 re-wraps only `Kr` and reports `wrappedUnder` | §3.1, §4.3 |
| B3-m5 | The spill is key-level, so I13 fails for spill-range grants, hidden by an exact model spill | Stated in §3.3; the model's spill is a key set; I13 excludes a below-`floor` grant whose keys were written in the folded range | §3.3, §7, §8 |
| B3-m6 | Prune cost per call unbounded | Index on `seq`, ≤ 16 folded pages per call, one filter rebuild per call, b3 measures it against 100 ms; drain bound restated | §3.3, §9, §10 |
| B3-m7 | `claimsRollout: "0s"` turns a claims change into a real gap | D-b19: default `"auto"`, `W = min(n / 150 s⁻¹, reconfirmAfter)` from `max(rowid)` (≈ 18.5 h at 10M, 11 min at 100k); pages carry `cvW`; DO and `ember deploy` warn about a shorter explicit window | §0, §2.6, §3.3, §6.3, §11 |
| B3-m8 | RN starts every launch without a grant | The DO issues a grant on `/get-session` too (the JWT plugin signs there), which RN reads at launch; `grantStore` stays in memory, since a persisted grant older than `feedRetention` falls back anyway | §2.2, §2.4, §6.4, §10, §11 |
| B3-m9 | `wrappedUnder` and `ember keys status` need runtime surface | b1 lists `rotateKeys`' type, the endpoint JSON, `GET /api/_ember/auth/status` in `admin-api.ts` with `auth/status` and a contracts.md row; CLI retry as A3-n15 | §4.3, §10, §11 |
| B3-n1 | A `Kr` wrapped under the legacy secret has no envelope | The boot re-wraps bare hex once a versioned generation is bound | §4.3, §9 |
| B3-n2 | Drift check fires on another session's `prev` | Requires `prev.sid` and `prev.th` to match | §2.5, §9 |
| B3-n3 | Cold requests wait even when checks 1–2 fail | Checks 1–2 run before the wait | §2.3 |
| B3-n4 | Admission's scope is ambiguous | `/token` fallbacks only | §2.3 |
| B3-n5 | Check 7's spill branch | As A3-m7 | §2.3 |
| B3-n6 | `ClaimsOf` still types registered names; b5 near its cap | `ClaimsOf` drops them in b1; cookie work moved to b7, b5 re-estimated at ~1,450 | §10 |
