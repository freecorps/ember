# Sharded Auth DO (#217 slice c)

Status: design, not implemented. Part of epic #250 ("Hyperscale 0: no singleton on the hot path"). This note decides whether, when and how the `Auth` Durable Object becomes N Auth shards. It builds on slice (b) as merged ([`auth-refresh.md`](auth-refresh.md), commit 73e81c95). Every slice of (b) lands before any slice of (c). Code is cited at ad84e792 as `path:line`, Better Auth 1.7.28 as `BA:<path>` under `packages/auth/node_modules/better-auth/dist/`.

**Goal.** Raise the Auth tier's ceiling for the load that (b) leaves on the DO: sign-ups, sign-ins, `sensitive` checks, reconfirmations and the fallbacks after a real gap. The ceiling should grow with N, without breaking Better Auth's guarantees: one account per email, OAuth account key, username, phone, passkey, slug and SSO domain. Plugins work, refuse to start, or are documented.

**Non-goal.** Moving JWT refreshes off the DO. (b) does that.

**Default.** `ember.shards` = 1 is the default and changes nothing. An app that leaves the option out keeps one `Auth` DO named `instance` (`packages/auth/src/worker.ts:52-53,237`). It also keeps untagged 32-character ids and tokens, no directory table, no new DO calls, no new rows and the same cost. Everything below applies only when `ember.shards` > 1.

## 0. Decisions

| # | Decision | Reason |
|---|---|---|
| D-c1 | **Shard by the user's home.** Each user lives on one Auth shard, its *home* H, with every user-keyed row: sessions, accounts, two-factor rows, passkeys, API keys and user-referenced subscriptions. Organization rows live on the org's home O (D-c8). | Every hot flow touches one user (session check, refresh, sign-in) or one org. Better Auth runs 5–15 queries per flow (PLAN §9), and they stay local. |
| D-c2 | **Ids and tokens carry their shard.** A tagged id or session token is 33 characters: `e`, then the virtual bucket v in 3 base-36 characters, then 29 random characters from Better Auth's alphabet (≈ 172 bits). The physical shard is `v mod N`, with v in [0, 4096) and N a power of two ≤ 4096, so `v mod N = bucketOf(key, N)` (`packages/server/src/directory.ts:13-16`). Legacy ids and tokens have 32 characters and live on shard 0. | The Worker routes a session token, a JWT `sid` or `sub`, an API key or an org id without asking anyone. The length tells a tagged value from a legacy one, so existing deployments need no rewrite. 4,096 virtual buckets keep a later split possible (§11). |
| D-c3 | **A new user's home is the shard that holds its email's directory entry**, `bucketOf("email:" + email, N)`, when the creating request runs there, which is the case for every email sign-up. A flow that must run elsewhere (an OAuth or SSO callback runs where its state is) homes the user on the executing shard X. Its v keeps the high bits of the email's bucket, so later splits stay even. | Sign-up and sign-in by email cost what they cost today: the directory entry and the user commit in one local transaction. Only cross-shard flows pay the reservation protocol. |
| D-c4 | **A uniqueness directory co-located in the Auth shards.** The table `_ember_auth_dir` on shard `bucketOf(kind + ":" + key, N)` maps each globally unique key to its home. It is kept by a reservation protocol: reserve, grant, commit only under a grant, confirm, release, fence-on-query, and a per-home high-water mark of request ids that makes stale reserves harmless. The protocol is model-checked (§5.4); the model found the need for the mark. No new DO class (PLAN D4). | Better Auth relies on a SQL `UNIQUE` that a single DO gives for free (PLAN §9: "strong uniqueness on email and slug"). Across shards the guarantee needs a protocol. Co-locating the protocol makes the common case one local transaction. |
| D-c5 | **Each request executes on one shard.** The Worker routes it from a static per-endpoint table (§3), the same pattern as `PASSWORD_RULES` (`packages/auth/src/password-rules.ts:32`). When the shard the Worker picked by key is not the user's home, it answers with a redirect to the home, once. Token-only links (reset password, email change, one-time tokens) are found with a fan-out probe across N shards. | Better Auth stays unmodified and runs in one DO per request, as today. The routing cost is zero DO calls for tagged requests, at most one redirect for keyed ones, and N parallel calls only on a rare emailed-link click. |
| D-c6 | **Cross-shard adapter operations are narrow.** Allowed: point reads routed by a tag or the directory; writes routed by a tag outside a transaction; writes inside a local transaction deferred to just after its commit, before the answer; reservations inside a transaction. Also allowed are three listed scatter reads (§4.3). Any other cross-shard need fails with `AuthNotRoutable`. | The few flows that cross shards stay explicit and testable. There is no distributed transaction. A flow that would need one is refused at N > 1. |
| D-c7 | **Each Auth shard is a complete slice-(b) instance.** It has its own `Kr`, JWT keys, invalidation feed, epoch, admission state and `claimsVersion` rollout. The Worker keeps one snapshot and one key cache per shard, chosen by the token's tag. JWKS is the union of every shard's keys. | (b)'s proofs hold per shard unchanged. A session's grants, feed rows and keys all live on its home. The only (b) mechanisms that need a fan-out are key and secret rotations (§7.3). |
| D-c8 | **Organizations are sharded by org.** An org is homed at its creator's shard. Its member, invitation, team, teamMember and organizationRole rows take the org's tag. The user's home keeps a **membership mirror** (org ids). It is updated after the commit and before the answer, with an outbox for crashes. The mirror serves "my orgs" and replica routing. | Org endpoints touch one org, and the L3 replicas are per org (`packages/runtime/src/auth-replicas.ts:1-15`). The mirror avoids a scatter on every org-switcher render. |
| D-c9 | **The rate limiter keeps one counter per key, cluster-wide.** At N > 1 Ember supplies Better Auth's `rateLimit.customStorage`. Each key's row lives on `bucketOf("rl:" + key, N)`, so a client cannot multiply its budget by spreading over shards. | A sign-in from one IP to many emails lands on many shards. Per-shard counters would give it N times the budget set in `rateLimit` (#285/#287). |
| D-c10 | **Refused at N > 1 in v1:** SCIM, `oauthProvider`/`oidcProvider` (and `mcp`, built on it), `deviceAuthorization`, any plugin id this note does not audit, and a custom `advanced.database.generateId`. `defineAuth` throws, naming the plugin and the follow-up. | Each needs a multi-user transaction, a hard-coded untagged code that cannot be routed, or rows shared by two parties on different shards (§8). Refusing at config time beats a runtime `AuthNotRoutable`. |
| D-c11 | **N is chosen per environment and sticky.** Moving an existing deployment from N = 1 to N > 1 is an opt-in **manual migration** (`ember auth shards enable --shards N`). No row moves: legacy users stay on shard 0, and the directory is backfilled from shard 0. Changing N > 1 to N' is refused in v1. | Moving users would rewrite every session token, id and replica key. Pinning legacy rows to shard 0 keeps their tokens valid. The backfill is bounded (§11). |
| D-c12 | **D16 needs no new allowlist entry.** Auth shards are counted under the `auth` kind as today (`packages/runtime/src/singletons.ts`). The hot path still makes no Auth call. An unknown `kid` is fetched from the shard its tag names, so an isolate's JWKS fetches grow with the shards it sees, at most N. | The guard's meaning ("no call to Auth on the hot path") does not change. Only the D16 text that calls Auth a singleton changes (§16). |
| D-c13 | **The design is ready; implementation waits for #283.** Implementation should go in a later epic (Hyperscale 1), after #283 measures the N = 1 ceilings with (b) on. | §1 puts the knee at ≈ 90 sign-ins/s at 10M sessions on one shard. That is an estimate from R7 numbers measured without the limiter. If #283 confirms it, (c) is needed only for apps beyond it. Seven slices (~7,000 lines) should not ship on an estimate. |
| D-c14 | **Uniqueness conflicts surface as Better Auth's own errors** (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`, …). A reservation that cannot finish within its deadline answers `AUTH_BUSY` (HTTP 503, `Retry-After: 1`). Existing apps never see that code at N = 1. | Apps and Better Auth's clients already handle the conflict errors. The new code covers only a shard that is down or overloaded, which a single DO answers with a platform error today. |

## 1. What is left on the single DO after (b), and the knee

After (b), with `ember.refresh.mode: "worker"`, JWT refreshes are minted in the Worker. These still reach the Auth DO:

| Load | Rate driver | DO time each (source) |
|---|---|---|
| Reconfirmations and slides | n / `reconfirmAfter` (D-b22) | ≈ 2.56 ms (the measured refresh: R7, 390/s ≈ 1 DO-second/s) |
| First grants after sign-in | sign-in rate | ≈ 2.56 ms |
| `claimsVersion` rollouts | ≤ 150/s during W (D-b19) | ≈ 2.56 ms |
| Feed pages, keys, spill | ≈ 90–100/s at 330 colos (auth-refresh §3.4) | memory reads, ≈ 0.2 ms (est.) |
| Sign-ups | sign-up rate | 2.8 ms CPU p50, 1 call (PLAN §9, R7); ≈ 4 ms wall time (est.) |
| Sign-ins | sign-in rate | 1.3–1.5 ms CPU per call, 2 calls (`credentialHash`, `handle`); ≈ 5 ms wall time for both (est.) |
| `sensitive` checks, session-token verifies | app traffic | 0.15–0.21 ms CPU (R7); ≈ 0.34 ms wall time (est., the refresh's CPU-to-time ratio) |
| Rate limiter rows | every non-exempt `/api/auth/*` request (#285/#287) | one row read and one written |
| Org endpoints, `/get-session` without a grant, admin, outbox and replica alarms | app traffic | not measured |
| Fallbacks after a real gap | D-b14: ≈ 7.1 h at 10M | 2.56 ms each, at the ceiling |

The ceiling is one DO executing serially. R7's refresh ceiling of 390/s at 2.56 ms each is ≈ 1 DO-second per second, so this note uses 1 DO-s/s as the budget, with "est." marking per-call times derived rather than measured.

**At 10M live sessions (the #217 target), `reconfirmAfter` = 24 h:**
- reconfirmations: 116/s × 2.56 ms ≈ 0.30 DO-s/s;
- feed, keys and spill: ≈ 0.02 DO-s/s;
- left over: ≈ 0.68 DO-s/s.

That leftover is ≈ **90 sign-ins/s** (5 ms for the sign-in plus 2.56 ms for the first grant ≈ 7.6 ms), or ≈ **2,000 `sensitive` checks/s**, or a mix of the two. A `claimsVersion` rollout takes another 0.38 DO-s/s while it runs, leaving ≈ 40 sign-ins/s.

**The knee.** One Auth DO, with (b) on, saturates at roughly:
- a morning sign-in burst above ≈ 90/s at 10M sessions, or ≈ 130/s with few sessions;
- `sensitive` traffic above ≈ 2,000/s;
- ≈ 33.7M sessions in steady state (D-b22);
- any real gap at 10M, which takes ≈ 7.1 h to drain (D-b14).

With N shards, each limit grows ≈ N times: every load above is per user or per session, and users spread evenly. A 10k/s sign-up burst (≈ 4 ms plus the 2.56 ms first grant ≈ 6.6 ms each ≈ 66 DO-s/s) needs N = 64 at the ceiling and N = 128 with headroom. N > 32 needs the Paid plan's subrequest limit for the fan-out probes (catalog.md §2).

**These numbers are estimates.** R7 measured them with the limiter off. #283 measures the sign-in, sign-up and `sensitive` ceilings at N = 1 with (b) and the limiter on. D-c13 makes that measurement the gate for implementation.

## 2. Shards, tags and placement

### 2.1 Shards

- `ember.shards: N` in `auth.config.ts` (`EmberAuthExtras`, checked in `assertEmberExtras`, `packages/auth/src/define.ts:156`). N is a power of two from 1 to 4096; the default is 1.
- It is part of the static settings embedded in the Worker, so the Worker and the DO always agree. `sameStaticSettings` refuses a deploy that changes it outside the migration command (§11).
- Shard 0 is the existing DO, `idFromName(instance)`. Shard k > 0 is `idFromName(instance + ":" + k)`. Every stub still comes from `authStub`/`uncountedAuthStub` (`packages/auth/src/stub.ts:29-33`), which gains a shard argument.
- `lazy.ts:106-108` builds the stubs and `worker.ts:261` (`stubOf`) picks one. Both take the shard from the routing step (§3).
- Each shard runs the same boot (`worker.ts:354-370`), DDL, triggers, journal and outbox (`packages/auth/src/ddl.ts:293-318,364-384`, `packages/runtime/src/auth-outbox.ts`). Shards never share rows. A shard learns its own index from its name at boot and refuses a request routed to another index (`AuthMisrouted`, a 500 logged with both indexes).

### 2.2 Tags

`tag(v) = "e" + v.toString(36).padStart(3, "0")`; an id is `tag(v) + random(29)`; `shardOf(id) = id.length === 33 && id[0] === "e" ? parseInt(id.slice(1, 4), 36) mod N : 0`.

Better Auth calls the id generator as `fn({ model })` only (`@better-auth/core` `db/adapter/get-id-field.mjs:66-68`; `BA:context/create-context.mjs:107-120`). It does not see the row. Ember's `advanced.database.generateId` therefore reads the placement from an `AsyncLocalStorage` scope that the adapter sets for each create (§2.3). A create outside such a scope takes the executing shard's own v.

**Session tokens.** Session tokens are not ids: `createSession` draws `generateId(32)` (`BA:db/internal-adapter.mjs:343`). Ember's `session.create.before` hook replaces the token with `tag(v_user) + random(29)`. Better Auth allows a create hook to return new data (`BA:db/with-hooks.mjs:19-21`).

**The Worker must accept 33-character tokens.** `isSessionTokenShape` (`worker.ts:158`) checks for 32 characters today and gains 33. This is a *behavior* row in §15. It ships in c1, before any shard exists, so a rollback to c1's Worker still accepts tagged tokens.

**Tagged API keys, magic-link tokens and JWT key ids.** Ember injects the generator for each value Better Auth lets it override:
- API keys, through apiKey's `customKeyGenerator`;
- magic-link tokens, through `generateToken`;
- JWT key ids: a `jwks` row id is the JWS `kid` (`BA:plugins/jwt/index.mjs:137`), so a tagged row id is a tagged `kid`.

At N = 1 none of these hooks is installed. Ids, tokens and keys stay exactly as they are.

### 2.3 Placement

| Row | v |
|---|---|
| user, created by email sign-up or admin create | `bucketOf("email:" + lower(email), 4096)`. The request runs on that shard (§3). |
| user, created by a flow running on X (OAuth or SSO callback, phone or SIWE sign-up routed by another key, anonymous) | `(v_k − v_k mod N) + X`, with `v_k` the bucket of the flow's first unique key: email, phone or wallet. For anonymous, a random v with `v mod N = X`. |
| session, account, twoFactor, passkey, user-owned apiKey, walletAddress, user-referenced subscription | the user's v |
| organization | `(v_slug − v_slug mod N) + H`, with H the creator's home |
| member, invitation, team, teamMember, organizationRole, org-owned apiKey, org-referenced subscription, ssoProvider with an organizationId | the org's v |
| ssoProvider without an org | the creating user's v |
| jwks | the executing shard's own index |
| verification | the executing shard. Routing puts every verification flow on the shard that will consume it (§3). |
| rateLimit | `bucketOf("rl:" + key, 4096)` (D-c9) |

The adapter sets the ALS placement from the row it creates: its `userId`, `organizationId`, `referenceId`, or for a user the rule above. Only then does Better Auth's `generateId` run.

**A create whose owner is on another shard** is a remote write (§4.2). For example, an SSO callback on O creates a session for a user homed at H.

## 3. Routing

The Worker routes each `/api/auth/*` request before it reaches a DO. Two modules hold the rules:
- `packages/auth/src/routing.ts`, which, like `password-rules.ts`, has no imports, so `lazy.ts` and `worker.ts` share it. It holds the static table `AUTH_ROUTES` keyed by path, with one rule per endpoint.
- The DO's `handle`, which checks the rule and may answer `x-ember-auth-route: <k>`, once, when the key's directory shard is not the home.

The Worker buffers the body (JSON or form, capped at Better Auth's 1 MiB limit), so it can re-send after a redirect. A second redirect is a 500 (`AuthRouteLoop`).

### 3.1 Route keys, in the order they are tried

1. **A tagged credential:**
   - the session token from the cookie or the bearer header;
   - the JWT `sid` (for the `sensitive` path, `lookupSession`, `worker.ts:503-546`);
   - an API key (`x-api-key`, `apiKeyById` `worker.ts:559-571`);
   - an id in the path, query or body that the endpoint's rule names: `userId`, `organizationId`, `invitationId`, `memberId`, `teamId`, `referenceId`, `id`.

   A legacy, untagged value routes to shard 0.
2. **A directory key** from the body, for endpoints acting on an identity that is not yet in a session:
   - email (`/sign-in/email`, `/sign-up/email`, `/request-password-reset`, `/send-verification-email`, `/email-otp/*`, `/sign-in/magic-link`);
   - username (`/sign-in/username`);
   - phone number (`/phone-number/*`);
   - wallet address and chain (`/siwe/*`);
   - org slug (`/organization/check-slug`);
   - SSO providerId, domain or slug (`/sign-in/sso`, `/sso/callback/:providerId`, `/sso/saml2/sp/acs/:providerId`);
   - the Stripe customer or subscription id read from an unverified webhook body (`/stripe/webhook`; the DO verifies the signature).

   The Worker sends the request to `bucketOf(kind + ":" + key, N)`. That shard looks the key up and either runs the request (no entry, or the entry's home is itself) or answers the redirect to the home.

   **Sign-in by email** keeps today's two calls in the common case. The Worker's `credentialHash` RPC (`worker.ts:440-501`) goes to the email's shard. That shard answers either the hash, or `{ home }`, after which the Worker asks the home.
3. **The email-verification JWT's payload.** `/verify-email?token=` carries a JWT whose `email` (or, for a change, `updateTo`) the Worker reads without verifying, only to route by email. The DO verifies it.
4. **The route cookie** `<cookiePrefix>.auth_route`. The Worker sets it on the answer of each flow that continues in the same browser without a session:
   - the OAuth start (`/sign-in/social`, `/sign-in/oauth2`, `/link-social`), whose state, in the database strategy (`BA:state.mjs:57-80`), is a verification row on the executing shard;
   - a sign-in that answers `twoFactorRedirect`, whose `2fa-` cookie names a verification row on H;
   - `/passkey/generate-authenticate-options`.

   The value is `k.mac`: the shard index, with an HMAC under a key derived from the auth secret, so a forged value can only misroute, and the misrouted shard refuses. It expires with the flow (10 min). A request whose route cookie and session tag disagree follows the session.
5. **The fan-out probe**, for token-only links that arrive in another browser or app:
   - `/reset-password/:token` and `/reset-password` (token `generateId(24)`, identifier `reset-password:<token>`, `BA:api/routes/password.mjs:59,74-77`);
   - `/delete-user/callback`;
   - the OAuth or SSO callback when the route cookie is missing, as with Expo, where the callback runs in the system browser;
   - `/one-time-token/verify`;
   - `/magic-link/verify` with a legacy (untagged) token.

   The Worker calls `ownsVerification(kind, token)` on all N shards in parallel. Each shard computes the stored identifier exactly as Better Auth would: plain, hashed or custom, by `verification.storeIdentifier`. It answers whether an unexpired row exists. One owner gets the request. No owner gets it on shard 0, where Better Auth answers its usual `INVALID_TOKEN`. Two owners (a ≈ 2⁻¹⁴³ collision) also get `INVALID_TOKEN`.
6. **Otherwise, shard 0.** This covers `/ok`, `/error`, `/jwks` (answered from the union, §7.1) and a request with no credential and no key.

### 3.2 Routing table (Better Auth core and audited plugins)

| Endpoints | Rule | DO calls (common case) |
|---|---|---|
| `/get-session`, `/token`, `/sign-out`, `/list-sessions`, `/revoke-session(s)`, `/revoke-other-sessions`, `/update-user`, `/change-password`, `/verify-password`, `/update-session`, `/delete-user`, `/list-accounts`, `/unlink-account`, `/link-social`, `/get-access-token`, `/refresh-token`, `/account-info` | session tag | 1, as today |
| `/sign-up/email` | email | 1 |
| `/sign-in/email` | email, then `credentialHash` redirect | 2, as today (3 for a user homed away from its email's shard) |
| `/request-password-reset`, `/send-verification-email` | email, redirect | 1 (2) |
| `/reset-password`, `/reset-password/:token`, `/delete-user/callback` | probe | N + 1 |
| `/verify-email` | the JWT's email (or `updateTo`), redirect | 1 (2) |
| `/change-email` | session tag. The new email is reserved remotely (§5). | 1, plus a reservation when the new email's shard ≠ H |
| `/sign-in/social`, `/sign-in/oauth2`, `/sign-in/sso` (start) | session tag if any; otherwise the key's shard for SSO, a random shard for social. Sets the route cookie. | 1 |
| `/callback/:id`, `/oauth2/callback/:id`, `/sso/callback/:providerId`, `/sso/saml2/sp/acs/:providerId` | route cookie, then providerId (SSO), then probe | 1 (N + 1 without the cookie) |
| `/sign-in/social` with `idToken` (`BA:api/routes/sign-in.mjs:155-215`) | a random shard. The flow runs there with remote reads (§4.2) and creates new users there (D-c3). | 1 |
| `/two-factor/*` | session tag, else route cookie | 1 |
| `/passkey/generate-register-options`, `/passkey/verify-registration`, list, delete, update | session tag | 1 |
| `/passkey/generate-authenticate-options`, `/passkey/verify-authentication` | route cookie (set by the first). The credential is read from its home through the directory. | 1 each, plus 1 remote read |
| `/sign-in/username`, `/is-username-available` | username, redirect | 1 (2) |
| `/phone-number/send-otp`, `/phone-number/verify`, `/sign-in/phone-number`, `/phone-number/request-password-reset`, `/phone-number/reset-password` | phone, redirect | 1 (2) |
| `/email-otp/send-verification-otp`, `/email-otp/verify-email`, `/sign-in/email-otp`, `/email-otp/request-password-reset`, `/email-otp/reset-password`, `/forget-password/email-otp`, `/email-otp/check-verification-otp` | email, redirect. Both the send and the check resolve to the same home. | 1 (2) |
| `/email-otp/request-email-change`, `/email-otp/change-email` | session tag. The new email is reserved as for `/change-email`. | 1, plus a reservation when the new email's shard ≠ H |
| `/sign-in/magic-link` | email, redirect | 1 (2) |
| `/magic-link/verify` | the token's tag; probe for a legacy token | 1 |
| `/sign-in/anonymous` | a random shard. The anonymous user is homed there. | 1 |
| `/siwe/nonce`, `/siwe/verify` | wallet key (`walletAddress:chainId`), redirect | 1 (2) |
| `/multi-session/list-device-sessions`, `/multi-session/set-active`, `/multi-session/revoke` | the active session's tag. The other tokens come from their own cookies and are read by tag (§4.3). | 1, plus 1 per other shard |
| `/api-key/*` | session tag. `/api-key/verify` and API-key-authenticated requests use the key's tag (legacy keys: shard 0). | 1 |
| `/one-time-token/generate` | session tag | 1 |
| `/one-time-token/verify` | probe | N + 1 |
| `/organization/create` | session tag. The org is homed at H; the slug is reserved (§5). | 1, plus a reservation when the slug's shard ≠ H |
| `/organization/check-slug` | slug | 1 |
| `/organization/*` with `organizationId`, `organizationSlug`, `invitationId`, `memberId` or `teamId` | that tag, or the slug through the directory | 1 |
| `/organization/*` with none of these (the active org) | session tag. H reads `activeOrganizationId` and redirects to O. | 2 |
| `/organization/list`, `/organization/list-user-teams` | session tag. H reads its mirror and does point reads per O (§6.2). | 1, plus 1 per distinct O |
| `/organization/list-user-invitations` | session tag. Scatter by email (§4.3). | N + 1 |
| `/organization/set-active` | session tag. The member is read at O by tag. | 1, plus 1 remote read |
| `/admin/list-users` | shard 0, which coordinates the scatter (§9) | N + 1 |
| `/admin/create-user` | email | 1 |
| `/admin/*` acting on a user (`set-role`, `ban-user`, `unban-user`, `impersonate-user`, `list-user-sessions`, `revoke-user-session(s)`, `remove-user`, `set-user-password`, `update-user`) | the `userId` tag | 1 |
| `/admin/stop-impersonating` | session tag | 1 |
| `/sso/register`, `/sso/providers`, `/sso/update-provider`, `/sso/delete-provider`, `/sso/request-domain-verification`, `/sso/verify-domain` | `organizationId` tag, else session tag | 1, plus a reservation for a new providerId or domain |
| `/stripe/webhook` | customer or subscription id, through the directory | 1 (2) |
| `/subscription/*` | `referenceId` tag, else session tag | 1 |
| Any other path | refused at N > 1 when it belongs to an unaudited plugin (D-c10). Otherwise Better Auth's own 404, on shard 0. | — |

**Redirect rate.** A redirect happens only for a user whose home is not its email's shard: users created by OAuth, SSO, idToken or anonymous flows, and legacy users after a migration (§11).

**A user's email's shard and home differ for good once its email changes.** That costs one extra DO call on its keyed endpoints, never on its session-tagged ones, which are the hot ones.

## 4. Execution on one shard, and cross-shard adapter operations

### 4.1 The adapter's router

Ember's adapter (`packages/auth/src/adapter.ts`, `createAdapterFactory`, transactions at 100-103) gains a router in front of each operation. It classifies the `where` clause:

| Where clause | Target |
|---|---|
| `id`, `token`, `userId`, `organizationId`, `referenceId`, `inviterId` equal to a tagged value | the tag's shard |
| A directory key: `user.email`, `user.username`, `user.phoneNumber`, `account(providerId, accountId)`, `passkey.credentialID`, `walletAddress(address, chainId)`, `organization.slug`, `ssoProvider.providerId`, `ssoProvider.domain`, `user.stripeCustomerId`, `subscription.stripeSubscriptionId` | the directory's home for that key (a local read on the key's shard, then the home) |
| `verification.identifier` | local. Routing (§3) put the request on the owning shard. |
| Anything else: scans such as `deleteMany verification where expiresAt < now` (`BA:db/internal-adapter.mjs:836-842`), apiKey's expired-key sweep and rate-limit rows | local, for the models whose rows are complete on every shard (verification, rateLimit, jwks), and on the listed scatter reads (§4.3) |
| Any other non-local need | `AuthNotRoutable`, with the model and the fields of the clause |

A legacy, untagged value routes to shard 0. The router is the only code that knows N. At N = 1 it is not installed (§15 *behavior*).

### 4.2 Remote operations (R-remote)

- **Remote point read:** `Auth.remote({ op: "findOne" | "findMany" | "count", model, where })`, sent to the target shard. That shard checks that the clause is routed to itself, which refuses a confused caller, and answers the rows.
- **Remote write outside a transaction:** `Auth.remote({ op: "create" | "update" | "delete" | "deleteMany", … })`. The target runs it in its own transaction with its own triggers: the user journal, the (b) feed and the outbox. It answers the rows and **the feed rows the write produced** (`s:`, `u:`, §7.2).
- **Remote write inside a local transaction:** Better Auth's transaction runs on one shard. A remote write issued inside it is queued and sent just after the local commit, **before the answer is returned**. Failure (a timeout or an error from the target) turns the answer into a 500 (`AuthPartialCommit`, logged with the flow), while the local part stays committed. Each such flow and what a retry does:
  - **accept-invitation** (`BA:plugins/organization/routes/crud-invites.mjs:295`): member and invitation on O, plus `setActiveTeam` on H's session. A retry of `set-active` fixes the session. The accept itself answers `ALREADY_MEMBER`.
  - **SSO OIDC and SAML callbacks with an existing user homed at H ≠ O** (the account link and member provisioning on O in one transaction, the session on H). The session create is post-commit. On failure the user signs in again. The account and member exist, so the second attempt touches only H.
  - **OAuth callback with an existing user at H ≠ X** (`BA:oauth2/link-account.mjs:99-…`): the account update or link, and the session, on H. These are writes outside any transaction in Better Auth, so they are not deferred.
- **Reservations** may run inside a transaction: they are calls to the directory, not writes to another shard's rows (§5).
- **Hooks** (`databaseHooks`) run on the executing shard, where Better Auth calls them.
  - Ember's own profile-sync hook skips a row whose owner is not local.
  - The owner's journal trigger and its `rowOp` hand the row to the owner's outbox. So per-user ordering holds on H, which is the only writer of that user's journal (PLAN §9, contracts.md "Auth").
  - An app hook that writes Auth rows through the adapter goes through the same router.
- **Calls are bounded.** A remote call has a 2 s deadline. Its failure surfaces through Better Auth's normal error path, a 500 with `AuthRemoteUnavailable`. No remote call is made from the hot path: session checks and refreshes are local to H.

### 4.3 Listed scatter reads

| Read | Where | Merge | Cost |
|---|---|---|---|
| Invitations by email (`list-user-invitations`, and the organization plugin's check on sign-up) | every shard's `invitation where email = ?` | union | N calls |
| Admin user listing and search (`/admin/list-users`, the dashboard) | every shard, each sorted and limited | k-way merge, cursor | §9 |
| Sessions of the multi-session cookies | by each token's tag | union | 1 per distinct shard |

Each is named in the router. A new scatter needs a design change, not a code change.

## 5. Uniqueness directory

### 5.1 Table

`_ember_auth_dir(kind TEXT, key TEXT, home INTEGER, owner TEXT, state INTEGER, req TEXT, ver INTEGER, disputed INTEGER, at INTEGER, PRIMARY KEY (kind, key))` on every shard, holding the keys whose bucket is that shard.
- `state`: 1 pending, 2 active.
- `owner`: the row's id.
- `req`: the reservation request.
- `ver`: the holder's row version.
- `at`: the time of the last state change. It drives the timeout of a pending entry.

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

Each home keeps `_ember_auth_req_grants(req TEXT PRIMARY KEY, kind, key, state)`, with state granted, fenced or used. A trigger on each owner model refuses a commit that sets a directory key unless the home holds a granted row for the same `(kind, key)`, or, when the home is the key's directory shard, a local entry naming the row. A remote-homed create can therefore never commit without its grant, whatever the code path (the `commit-without-grant` seeded bug).

**Request ids** are `(home, seq)`, with `seq` from a counter in the home's SQLite, so they increase per home across crashes. **D keeps a high-water mark**, `_ember_auth_dir_seen(kind, key, home, seq, at)`: the newest request id it has seen from each home for each key. The mark outlives the entry, as a tombstone. A mark is dropped one hour after its key's entry is gone. That is safe because only a request in flight sends a reserve, and a request lives at most its 10 s deadline plus its retries.

### 5.2 Protocol

The protocol for key K, directory shard D, and home h creating or changing a row that holds K:

1. **Co-located (h = D).** The entry and the row commit in one local transaction. An existing entry for K is a primary-key conflict, answered as Better Auth's error for the model (`USER_ALREADY_EXISTS`, …). This is every email sign-up (D-c3).
2. **Remote (h ≠ D).**
   1. h sends `reserve(h, r, v)` to D, with r a fresh request id and v the row version it will commit.
   2. D answers in this order:
      - a reserve naming the entry's own `(h, r)` gets the grant again, since it is a duplicate;
      - a reserve **older than the mark** for h, or equal to it once its entry is gone, is **stale**: D answers `stale` and changes nothing (the `reserve-without-high-water` seeded bug);
      - otherwise D raises the mark, and either writes `pending(h, r, v)` and answers grant (no entry), or answers conflict and marks the entry disputed.
   3. h records the grant (unless r is fenced), then its transaction commits the row, with `confirm(r, v)` in its outbox in the same transaction.
   4. The outbox sends confirm until D answers. D turns `pending(h, r)` into active. A confirm naming any other request is ignored.
   5. **On a conflict or `stale`**, h retries with a **new** request id, up to twice with backoff (200 ms, 800 ms), while D resolves the dispute. Then it answers the conflict error. A home that sees `stale` for a request it still waits on (its grant was lost, then fenced by D's check) also starts a new request.
3. **Release.** A delete, or a change of the key (a new email), writes `release(v)` in h's outbox in the same transaction as the row change. D clears the entry only if its `(home, ver)` matches (the `release-without-version` seeded bug).
4. **Check (D's query).** For a pending entry older than its timeout (30 s), or a disputed one, D asks its holder `query(r, v)`. The holder answers in one atomic step:
   - `held` when its row holds K at version v;
   - otherwise it **fences** r, so a transaction that has not committed yet can never commit with that grant, and answers `free` (the `free-without-fence` seeded bug).

   On `held`, D activates. On `free`, D clears the entry if it is still the one asked about. D never frees a pending entry without asking (the `gc-without-asking` seeded bug) and never replaces a conflicting one (the `takeover-without-asking` seeded bug).
5. **Atomicity.** The Auth DO serializes RPCs against its own transactions (auth-refresh D-b7), so "answer and fence" and "commit under a grant" cannot interleave.

**Reserve-on-miss.** A flow on X that looks a key up, finds nothing and may create it (OAuth's `findUserByEmail`, then `createOAuthUser` in a transaction at `BA:oauth2/link-account.mjs:316`) makes the lookup itself a `reserve`. A miss leaves X holding a pending entry. If X then does not create, it sends a release. If it crashes, D's check clears the entry: X answers free and fences. This closes the gap between "no such user" and the create, which Better Auth's own `UNIQUE` closes today.

**What the user sees.**
- Two simultaneous sign-ups for one email: one succeeds and one gets `USER_ALREADY_EXISTS`, as today.
- An OAuth sign-up racing an email sign-up for the same email: one wins. The OAuth one then follows Better Auth's account-linking rules against the winner, found through the directory.
- A shard down during a reservation: `AUTH_BUSY` after the deadline (D-c14).
- A home that crashed after its grant and before its commit: the next reserve for that key waits for D's check (≤ 30 s plus one round trip). A retry inside that window gets the conflict error.

### 5.3 Orphans

There are three kinds:
- **A pending entry whose create never committed.** D's check finds it after 30 s, and the home answers free and fences.
- **A row whose confirm was lost.** The outbox re-sends it, as with any outbox row.
- **An entry whose row was deleted.** The release is in the outbox, written in the delete's transaction.

There is no background sweep over all entries. A daily alarm per shard audits a bounded sample of active entries (`query`) and logs any mismatch (`AuthDirectoryMismatch`). Normal operation produces none, so a mismatch means a bug.

### 5.4 Model check

`docs/spikes/auth-sharding/reservation-model.ts` checks the protocol with the explicit-state checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). It models one key, its directory shard D, two homes A and B, and a network that can lose or duplicate any message. A home can crash: its in-memory request state is lost and its SQLite is kept. There are two scenarios:
- `colo`: A is D, local atomic entry and row. B is remote.
- `remote`: D is a third shard.

Invariants checked in every reachable state:
- **U1**: at most one home holds K.
- **U2**: a holder is named by the entry with its version, pending or active.

Liveness (the checker's F12 pass): from every non-quiescent state the progress steps, faults excluded, reach a quiescent state without a cycle. Every quiescent state satisfies **U3**:
- no message, outbox row or request in flight;
- no pending or disputed entry;
- the entry is active exactly when its home holds K at its version, so there is no orphaned reservation and no unregistered row.

**What the model found.** The first version of the protocol had no high-water mark, and it failed liveness in both scenarios at the smallest bounds with faults (one create per home, one duplicated message, 14 steps):
1. B reserves, and the reserve is duplicated.
2. B commits and then deletes the row.
3. The release clears the entry.
4. The stale duplicate reserve arrives and re-creates `pending(B, r)`.
5. B's late confirm activates it.

The result is an active entry for a row that no longer exists, which no step ever asks about again: an email that can never be used. The mark (§5.1) and the `stale` answer (§5.2) fix it. The unfixed behavior is kept as the seeded bug `reserve-without-high-water`.

**Bounds.** The target is two creates per home (so a delete and a re-create, which a version-blind release would confuse), two reserve attempts per create, and one loss, one duplicate and one crash per trace. Both scenarios exceed the checker's 5M-state budget at the target. The run therefore checks reduced jobs, each lowering one dimension or one fault, with no protocol change between jobs (`JOBS` in the script, ≈ 19 min on the dev laptop, under the heavy lock):

| Scenario | Creates A / B, tries | Faults | States | Time | Result |
|---|---|---|---|---|---|
| colo | 2 / 2, 2 | loss, crash | 360,157 | 19 s | pass (safety and liveness) |
| colo | 2 / 2, 2 | duplicate, crash | 1,564,903 | 87 s | pass |
| colo | 2 / 2, 2 | loss, duplicate | 3,388,985 | 224 s | pass |
| colo | 2 / 1, 2 | all three | 64,506 | 3 s | pass |
| colo | 1 / 2, 2 | all three | 1,644,932 | 97 s | pass |
| colo | 2 / 2, 1 | all three | 478,824 | 27 s | pass |
| remote | 1 / 1, 2 | all three | 670,688 | 34 s | pass |
| remote | 2 / 1, 1 (and 1 / 2, 1, symmetric: the same count) | all three | 3,599,466 | 262 s | pass |
| remote | 2 / 1, 2 | loss, crash | 1,970,232 | 108 s | pass |

**Unchecked at these bounds** (over 5M states, no violation found before the budget ran out):
- both scenarios at the target;
- remote at 2 / 2, 2 with any single fault or any pair;
- remote at 2 / 1, 2 with all faults, duplicate plus crash, or loss plus duplicate;
- remote at 1 / 2, 2 and 2 / 2, 1 with all faults.

The remote scenario is larger because both homes run the message protocol. Closing the gap needs a symmetry reduction (A and B are interchangeable in `remote`) or partial-order reduction with per-channel steps. That is follow-up work for c2 (§18), not something this note claims.

**Seeded bugs.** Each one, run at its own smallest bounds, is caught:

| Bug | Scenario | Caught by | Time |
|---|---|---|---|
| `gc-without-asking`: D frees a pending entry on timeout without asking | remote | U2 (5 steps) | 8 ms |
| `free-without-fence`: the home answers free without fencing the request | remote | U2 (7 steps) | 4 ms |
| `release-without-version`: D clears the entry on any release from its home | remote | U2 (13 steps) | 471 ms |
| `commit-without-grant`: the commit does not check the recorded grant | remote | U2 (7 steps) | 10 ms |
| `confirm-without-request`: D activates on a confirm naming any request | remote | liveness (18 steps) | 67 ms |
| `takeover-without-asking`: D replaces a conflicting entry | remote | U2 (6 steps) | 12 ms |
| `delete-without-release`: the delete writes no release | remote | liveness (7 steps) | 17 ms |
| `colo-checks-row-only`: the co-located create checks the user table, not the entry | colo | U1 (5 steps) | 7 ms |
| `reserve-without-high-water`: D grants a stale reserve | remote | liveness (12 steps) | 23 ms |

The model does not cover multiple keys per row (an org slug and an SSO domain in one create). Each key runs its own instance of the protocol, and a create commits only when it holds a grant for every key. The model also leaves out the D-c6 deferred writes, which are not part of uniqueness. Both are noted in §18 for c2's reviewers.

## 6. Organizations

### 6.1 Where org rows live

An organization is homed at O, its creator's home at creation (§2.3). Its member, invitation, team, teamMember and organizationRole rows carry the org's tag. So does every org-scoped plugin row: org-owned API keys, org-referenced subscriptions and SSO providers.

Every organization endpoint that names the org runs on O with local queries. This holds for invite, members, teams, roles, update and delete (§3.2).

`/organization/create` runs on H = O. It reserves the slug when the slug's directory shard is not H (§5), creates the org and the creator's member row in one local transaction, and adds the mirror row on H. The mirror row is local, because the creator's home is O.

### 6.2 The membership mirror

`_ember_auth_memberships(userId, orgId, role, ver, PRIMARY KEY (userId, orgId))` on each user's home H.

O writes it through its outbox in the same transaction as the member row (create, role change, delete). A flow that answers the acting user sends the outbox row at once, after the commit and before the answer (D-c6), so the next request from that client sees it:
- accept-invitation;
- create;
- leave;
- remove-member, when it acts on oneself.

The outbox re-sends it after a crash. Rows carry `ver`, so applying one twice or out of order converges.

The mirror serves three things:
- **`/organization/list`** ("my orgs"): H reads its mirror, then does one remote point read per distinct O for the organization rows. That is 1 + (distinct org shards) calls instead of N.
- **`set-active`**: H checks membership with one remote point read of the member row at O, routed by the org tag. The mirror is not authoritative for access.
- **Replica routing** (§6.3).

Another user's membership change (an admin removing a member) reaches that user's mirror within the outbox delay, which is seconds. "My orgs" for that user can be stale for that long. The member row on O, which every access check reads, is exact.

### 6.3 L3 replicas

Today the single Auth DO journals the organization, member, invitation, team and teamMember rows and the users that are members, and converts them into replica deliveries to the org's app shard (`packages/runtime/src/auth-replicas.ts:1-15`, the journal triggers at `packages/auth/src/ddl.ts:364-384`).

At N > 1:
- **Org rows** journal on O, and O's converter delivers them to `org:<orgId>` as today.
- **A member's user row:**
  - When a member row is added, O's alarm reads the user row from H by tag (a remote point read outside any request) and ships it in the same batch, before the member row. Today's order, where the user row arrives no later than the member, is kept.
  - When the mirror add arrives, H also sends the user row to the org's app shard.
  - Every later change of the user row on H goes from H's converter to each org in H's mirror.
  - Deliveries carry the user row's version, and the replica applier keeps the newest (`packages/server/src/replica.ts`). Both senders therefore converge when they race. Example: an update on H racing the member add on O, while the mirror on H does not yet list the org. H's resend on the mirror add delivers the newest version.
- **On member delete**, O ships the delete as today.

The replica contract (contracts.md "Auth": which models, which shard, idempotent by version) is unchanged. Delivery is no longer one ordered stream per org: user rows come from H, member rows from O. The applier's per-version rule already makes the order irrelevant for convergence. §20 lists this as a note for contracts.md.

### 6.4 Invitations to an email with no user yet

The invitation lives on O with its email. The invitee signs up, homed at its email's shard (D-c3).
- `/organization/list-user-invitations` is the listed scatter by email (§4.3).
- `get-invitation`, `accept-invitation` and `reject-invitation` route by the invitation id's tag to O. O checks the invitation's email against the session's user, read at H by tag (one remote read).

A user who never asks for the list still gets an invitation emailed as a link that carries its id, which routes by tag.

**Cost.** The scatter costs N calls per list. It is a page that lists pending invitations, not a hot path. If an app calls it on every render, a follow-up can add a pointer from the email's directory shard (§19).

### 6.5 Org deletion

`deleteOrganization` deletes the org's members on O (local). Its outbox sends one mirror delete per member's home, batched per home.

Sessions on other homes whose `activeOrganizationId` names the org keep the dangling id, as today with one DO. Better Auth clears only the caller's session.

## 7. Slice (b) at N > 1

Each Auth shard runs (b) as written (D-c7). This section lists only what crosses shards.

### 7.1 Keys and JWKS

- Each shard has its own JWT keys. Their `kid` is the tagged `jwks` row id (§2.2), so the Worker's verifier (`packages/auth/src/verify-core.ts`) fetches an unknown `kid` from the shard its tag names, not from a fixed DO.
- The isolate keeps one key cache per shard it has seen.
- `EMBER_AUTH_JWKS`, embedded by the CLI, is the union of every shard's published keys.
- `GET /api/auth/jwks`, which third parties read, is answered by the Worker from the union. The Worker fetches it from all N shards in parallel and caches it like the embedded set (15 min, colo cache).
- Each shard's grant key `Kr` has a tagged `kid` too. The Worker checks a grant with its session's shard's `Kr`, taken from that shard's `signingKey()` answer.

### 7.2 Feed, snapshots, admission, claimsVersion

- **Feed.** Each shard's feed holds the rows of its own sessions and users. A session's revocation, a user's change and a grant all live on H, so (b)'s bound B holds per session unchanged.
  - The isolate keeps one snapshot per shard, chosen by the grant's tag.
  - The colo cache keys already name the Auth DO (`…/feed/<instance>/…`, auth-refresh §3.4), so each shard has its own entries.
- **Isolate memory.** (b) gives one snapshot a window of 16 pages and a spill filter of 2²³ bits (1 MiB) (auth-refresh §3.3). N snapshots of that size could reach 64 × (16 pages + 1 MiB) at N = 64, above the isolate's 128 MB. At N > 1 each shard's window is `max(2, 16 / N)` pages and its filter has `max(2¹⁸, 2²³ / N)` bits. Each shard writes about 1/N of the rows, so the fold rate per row is unchanged and the total isolate memory stays near today's. c4 measures it with a workerd test at N = 16.
- **Grant reset (auth-refresh §5.1).** The DO adds `x-ember-grant-reset` when the caller's `s:` or `u:` row lies in its own feed's new range. A remote write (§4.2) lands on another shard's feed. So every remote write answers the feed rows it produced, and the executing shard adds those to its reset check. Example: accept-invitation on O updates the session on H.
- **Admission** (D-b11, D-b13) runs per (isolate, shard), against each shard's own ceiling. The DO-path capacity grows N times.
- **`claimsVersion`.** The value is one per app, set in `auth.config.ts`. Each shard records it at its own boot and runs its own rollout, at ≤ 150/s and over `W_k = n_k / 150`. With sessions spread evenly, a bump finishes N times sooner.
- **D-b22's supported scale** becomes ≈ 20M sessions per shard. `beyondSupportedScale` is reported per shard. `GET /api/_ember/auth/status` lists shards with the highest first.
- **D-b14.** A real gap on one shard (its epoch changes) sends only that shard's sessions to its DO path. A fleet-wide event (an emergency rotation, §7.3) drains in ≈ 7.1 h / N at 10M sessions.

### 7.3 Rotations

`rotateJwks` (`worker.ts:377-391`) and the runtime's rotation endpoint fan out to every shard.

- **Normal rotation.** Each shard retires its keys and mints a new one. The CLI rewrites `EMBER_AUTH_JWKS` with the union.
- **Emergency rotation.** Every shard must confirm `{ emergency: true }`. `deletedKids` is the union. The CLI's `/jwks` check checks the union. One shard that fails to confirm fails the command, which names the shard. Re-running it is safe: a shard that already rotated rotates again, which is an accepted cost in an incident.
- **Secret rotation (D-b12).** The CLI deletes the old generations only after **every** shard answers a `wrappedUnder` equal to the newest generation. The rotation call wakes each shard, so its boot re-wrap runs (auth-refresh §4.3 step 1). This includes shards that served nobody yet. The answer type carries `{ wrappedUnder, shards: [{ shard, wrappedUnder, deletedKids? }] }`, where the top-level `wrappedUnder` is the oldest across shards.

## 8. Plugin audit

The classes:
- **per shard**: the plugin's rows are user- or org-keyed, and its flows run on the owner's shard;
- **directory**: it adds keys to §5;
- **fan-out**: it needs a probe or a scatter;
- **unsupported**: `defineAuth` throws at N > 1 (D-c10) with `defineAuth: plugin "<id>" is not supported with ember.shards > 1 (<reason>); see docs/design/auth-sharding.md §8`.

| Plugin | Class | How |
|---|---|---|
| `organization` | per shard (by org), directory (slug), fan-out (invitations by email) | §6. Teams and dynamic roles are org rows. `setActiveOrganization` is `updateSession(token)` on H (`BA:plugins/organization/adapter.mjs:404-405`). Accept-invitation's transaction defers `setActiveTeam` (§4.2). |
| `admin` | per shard, fan-out (listing) | User actions route by `userId` tag. Impersonation creates a session on the target user's H, through the session tag of the admin's own request plus a remote create. `listUsers` and its `total` are the scatter of §9. |
| `twoFactor` | per shard | Rows on H. The `2fa-<random>` verification row is on H, reached by the route cookie (§3.1). TOTP, OTP and backup codes are local. |
| `passkey` | per shard, directory (`credentialID`) | Registration is on H by session. Discoverable sign-in follows the route cookie from `generate-authenticate-options` to `verify-authentication`, then a remote read of the credential through the directory. The session create on H is a remote write outside any transaction. `credentialID` is not unique in Better Auth's schema; the directory makes it unique, which WebAuthn's random ids already ensure. |
| `apiKey` | per shard | Ember injects `customKeyGenerator`, so a key embeds its owner's tag after the app's prefix. Lookup by SHA-256 hash runs on the tag's shard. Legacy keys go to shard 0. The expired-key sweep is local. Org-owned keys (`referenceId` = org) use the org's tag. |
| `sso` | per shard (by org), directory (`providerId`, domain) | Providers live on O. Start, callback and SAML ACS route by `providerId` through the directory (§3.2). That includes IdP-initiated SAML, whose ACS path names the provider. OIDC and SAML callbacks run `handleOAuthUserInfo` in a transaction with member provisioning; new users are homed at O (B2B co-location), and an existing user elsewhere gets a deferred session write. Domain verification is local to O. |
| `scim` | **unsupported** | Group mutations and reconcile batches change many users in one transaction (`@better-auth/scim`, batches of 51). Users of one org may live on many homes. Follow-up (§19): SCIM homes provisioned users at O, which makes most batches local. |
| `oauthProvider` / `oidcProvider` (and `mcp`) | **unsupported** | Authorization codes are hard-coded `generateRandomString(32)`, so they cannot carry a tag. A code is created on the user's shard and redeemed by a client with no route key. A probe on every `/oauth2/token` would cost N calls on a hot path. Opaque access and refresh tokens have generators, but the code does not. Follow-up (§19). |
| `deviceAuthorization` | **unsupported** | Its rows are shared by two parties, the device (no user) and the approving user. `deviceCode` and `userCode` can be generated with tags, but polling by `deviceCode` and approval by `userCode` from two sessions need a single owner for the pair. Follow-up. |
| `magicLink` | per shard, fan-out (legacy tokens) | Sending routes by email to the home. Ember injects `generateToken`, so the link's token carries the home's tag and verification routes by tag. Legacy untagged tokens use the probe until they expire. |
| `emailOTP` | per shard | The identifier is `${type}-otp-${email}`. Every endpoint routes by email to the same home, so send and check meet. A user created elsewhere between a send and its check makes the check fail as an invalid OTP, and a resend fixes it. |
| `phoneNumber` | per shard, directory (phone) | The OTP is hard-coded but keyed by phone. Every endpoint routes by phone. Sign-up on verify homes the user at the phone's shard. |
| `username` | per shard, directory (username) | The username is reserved like an email. Sign-in routes by username. `is-username-available` reads the directory. |
| `anonymous` | per shard | Users are homed on a random shard, with no directory entry for their generated email (unique by construction). Linking on a later sign-in deletes the anonymous user by tag: a remote write outside any transaction. The app's `onLinkAccount` runs on the sign-in's shard, so its reads of the anonymous user's data are the app's own. |
| `multiSession` | per shard, scatter by tag | Each `session_token_multi-*` cookie carries its own token and tag. Listing and revoking read or write each one on its shard (§4.3). |
| `jwt` | per shard | Injected by Ember. Keys and JWKS per §7.1. |
| `bearer` | per shard | Injected by Ember. The bearer token is the session token, routed by its tag. |
| `expo` | per shard, fan-out | The trusted-origin and cookie handling is local. The OAuth callback in the system browser lacks the route cookie, so it uses the probe (§3.1 rule 5). |
| `stripe` (`@better-auth/stripe`) | per shard, directory (customer id, subscription id) | Subscriptions take their `referenceId`'s tag (user or org). Webhooks route by customer or subscription id through the directory; the customer id is reserved when the plugin stores it on the user or org. |
| `siwe` | per shard, directory (wallet) | The nonce identifier is `siwe:<address>:<chainId>`. Both endpoints route by wallet. |
| `genericOAuth`, social providers, `oneTap`, `idToken` sign-in | per shard, directory (account) | §3.2. The callback runs where its state is. Existing users are reached through the directory (reserve-on-miss, §5.2). |
| `oneTimeToken` | per shard, fan-out | Generated on H. Verification uses the probe. |
| `customSession`, `haveIBeenPwned`, `captcha`, `openAPI`, `lastLoginMethod`, `additionalFields`, `twoFactor` hooks | per shard | No cross-user state. |
| Any other plugin id | **unsupported** until audited | Its routes are unknown to `AUTH_ROUTES`. |

## 9. Admin and listing

- **`/admin/list-users` and the dashboard's user list** (`packages/runtime/src/admin-api.ts:1035-1038`, `auth/users`). At N > 1 the cursor becomes an opaque vector of per-shard positions, `(createdAt, id)` per shard.
  - A page asks every shard for `limit` rows after its position and merges them (N calls, ≤ N × limit rows read).
  - Better Auth's offset form (`offset`, `limit`) costs `N × (offset + limit)` rows. Above 10,000 it is refused with a message pointing to the cursor.
  - `total` sums N counts. Each count scans one shard's user table, as the single count does today, with the same total of rows read.
  - A shard that does not answer within 2 s is left out of the page, and the answer lists `missingShards`. The dashboard shows a warning. The admin view alone may be partial.
- **Search.** An exact email, username or phone routes through the directory (1–2 calls). A substring search scatters (N calls, each a local scan). That is today's total cost, spread over N.
- **Per-user admin actions** route by the user id's tag (one call).
- **Data Browser** (`auth:*` tables). It gains a shard picker and shows one shard at a time.
- **`ember auth shards status`** (c6) lists, per shard: user and session counts, directory entries, pending entries older than the timeout, outbox depth, D-b22's reconfirmation rate, and `beyondSupportedScale`.

**Limits.** An admin page costs N DO calls. At N = 64 and `limit` = 50 that is 64 calls and ≤ 3,200 rows read, under 50 ms of parallel latency on warm shards. Bulk exports scatter the same way and stream per shard.

## 10. #235 and #243

### 10.1 #235: Auth commands and Auth triggers

Both stay implementable.

**Commands (shard → Auth).**
- **Target.** Each command gets its target Auth shard when it is inserted. The target comes from its `where`: a tagged id, user id, org id or reference id, by tag; a directory key (email, slug), by the directory at delivery. `_ember_auth_commands` gains a `target` column.
- **Delivery.** The source shard's alarm delivers batches **per target**, in order. `Auth.applyCommands(shard, batch)` dedups on `(source shard, id)` at the target. Commands about one row always go to one Auth shard, so per-row order holds.
  - **This changes #235.** Its ordering guarantee is per (source shard, target Auth shard), not per source shard. Two commands from one mutation that touch rows on two Auth shards apply independently. One may apply while the other waits for a down shard.
- **Unroutable commands.** A `where` that is neither tagged nor a directory key (`update user where role = "x"`, `deleteMany member where createdAt < …`) cannot be routed. At N > 1, `ctx.authCommands` throws `CommandNotRoutable` at insert, in the mutation.
  - **Recommendation for #235.** Apply the rule at N = 1 too, at least as a dev-time warning, so an app does not break when it moves to N > 1.
- **Uniqueness failures** already arrive in `onComplete` in #235's DX contract. A directory conflict is one of them (`USER_ALREADY_EXISTS`, `ORGANIZATION_ALREADY_EXISTS`).
- **"Rows routed to the calling shard"** is checked on the target:
  - an org row against its org (local on O);
  - a user row against the user's memberships, through the mirror on H (§6.2).
- **`ctx.authAdmin.*`** in actions uses the same routing. Scans are limited to §4.3's listed scatters.

**Triggers (Auth → shards).**
- `session` events come from H's outbox, which already owns that user's ordering.
- `subscription` events come from the subscription's home: H for a user reference, O for an org reference.
- `replicate: true` adds the model to O's replica set (§6.3).

No change to #235's trigger design beyond "the source is the row's Auth shard".

### 10.2 #243: Auth-driven pre-warm of org shards

Pre-warms stay implementable.
- Session create and `set-active` run on H, which knows `activeOrganizationId` locally and can call `ctx.waitUntil(warm)` as #243 proposes.
- The refresh path in worker mode is in the Worker, so its pre-warm moves to the Worker minter. That is consistent with auth-refresh's follow-up on #243.

**What changes.** #243's rate limit is "once per minute per Auth DO isolate". With N Auth shards it allows up to N warms per org per minute, because members of one org live on up to N homes. SSO-provisioned members are co-located at O.

**Recommendation for #243.** Keep the limit in the Worker, per isolate and keyed by org, with a colo-cache marker. Then it is independent of N and of the minter's location. A warm is one DO request (≈ $0.15/M), so N times a small number is still cheap. The recommendation is about keeping the dashboard's "pre-warms per shard" stat meaningful.

## 11. Changing N

- **A new environment** sets `ember.shards` before its first deploy. N is sticky:
  - each shard records `(N, its index)` in `_ember_meta` at its first boot and refuses to boot with another (`AuthShardsChanged`);
  - `ember deploy` refuses a change of `ember.shards` outside the command below.
- **Existing deployment, N = 1 → N > 1: a manual migration**, opt-in and one-way. It is flagged for the owner (§21 Q4). `ember auth shards enable --shards N`:
  1. **Preconditions.** The deployed runtime lists the admin feature `auth/shards` (c7), and every (b) slice is deployed. The CLI refuses otherwise. c1's 33-character token acceptance has been in every Worker since c1 shipped, so a rollback of the Worker after step 2 still accepts tagged tokens.
  2. **Deploy with `ember.shards: N` and `migration: "backfill"`.** Shard 0 keeps every legacy row. New users are homed by D-c3, on any shard including 0.
     - **Legacy probe.** Until the backfill is done, a directory miss is not trusted: the directory shard also asks shard 0 (`findOne` by the key) before granting. That costs one more DO call per miss, which is per sign-up, not per sign-in.
  3. **Backfill.** Shard 0's alarm walks its rows holding directory keys in `rowid` order, in batches of 2,000:
     - users: email, username, phone;
     - accounts, passkeys, wallets;
     - organizations: slugs;
     - SSO providers;
     - Stripe ids.

     For each key it writes an `adopt(kind, key, home = 0, owner, ver)` row into its outbox, in a transaction. The outbox is FIFO per target, so an adopt is never overtaken by a later release of the same key from shard 0. A change committed before the batch read is read at its new version; one committed after is ordered behind the adopt. The target writes the entry as active. An existing entry for the key held by another home is a uniqueness violation that the legacy probe should have prevented: it is logged (`AuthDirectoryMismatch`) and the backfill stops.
  4. **Completion.** When the walk reaches the end and the outbox is empty, shard 0 tells each shard `legacyProbe: off`. The CLI reports the time and the numbers.
- **Numbers (estimates; c7 measures them in the bench envelope).** About 2 keys per user (an email, an account), so 1M users ≈ 2M entries:
  - 2M rows written ≈ $2 at $1.00/M;
  - ≈ 1,000 outbox calls of 2,000 keys;
  - minutes at the alarm's pace.

  At 20M users, ≈ 40M entries ≈ $40 and about an hour.
- **What does not change.**
  - Legacy users stay on shard 0 for good. Their tokens, ids, JWTs and replicas keep working, and nothing is rewritten.
  - **Shard 0 keeps the legacy population's load.** The migration relieves only new users' load. Moving legacy users would rewrite their session tokens, which signs them out, and their ids. That is a separate decision (§19).
- **One-way.** After the first user is homed on a shard other than 0, going back to N = 1 strands that user. The CLI says so and asks for `--yes`. A deploy with `ember.shards: 1` after that is refused.
- **N → N' (N > 1).** Refused in v1. The 4,096 virtual buckets leave room for a later split, where a bucket moves by copy, then flip, then fence. That needs its own model and is a follow-up (§19).

## 12. Singleton guard (D16)

- **The hot path is unchanged.** A query, mutation, action or subscription on an app shard verifies its JWT in the Worker and calls no Auth shard. The guard tests' hot-path scenarios still expect 0.
- **The allowlist entries keep their meaning.** `sessionCheck` (session-token verifies and `sensitive` checks) and `jwksFetch` (`packages/runtime/test/singleton-allowlist.ts`, removed by #217) now go to the shard the token's tag names. They are still counted under the `auth` kind (`packages/runtime/src/singletons.ts`).
- **`jwksFetch` per isolate.** Its count becomes "one per shard seen, at most N". It comes in fact from the embedded union (`EMBER_AUTH_JWKS`) and from unknown tagged `kid`s.
- **New exact-count scenarios.** c4 adds N = 4 scenarios to `examples/files-auth-jobs/test/singletons.test.ts` with their own exact counts.
- **New RPCs are counted.** `remote`, `reserve`, `ownsVerification`, `applyDirectory` and the redirect re-sends are counted per operation like every Auth RPC. None of them is on the hot path.
- **`lint:singletons`.** Every Auth stub still comes from `authStub`/`uncountedAuthStub`, which take the shard index. `scripts/check-singletons.ts` needs no change.
- **No new allowlist entry** (D-c12).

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

| Item | N = 1 | N > 1 |
|---|---|---|
| Anything | unchanged | — |
| An idle shard | — | storage only; a hibernated DO bills no duration |
| Email sign-up (co-located) | — | +1 row written (the entry): +$1 per 1M sign-ups |
| Remote create (OAuth/SSO new user homed off its email's shard; change-email; org create off the slug's shard) | — | +2–3 DO requests, +4 rows written (entry, grant, confirm, grant cleanup): ≈ $4.50 per 1M |
| Sign-in | — | unchanged in the common case. +1 DO call for a user homed off its email's shard. The rate limiter's row is remote with probability (N−1)/N: +2 DO requests ≈ +$0.30 per 1M sign-ins |
| Token-only link click (probe) | — | N DO requests: $4.80 per 1M clicks at N = 32 |
| "My orgs" | — | 1 + distinct org shards |
| Invitations by email | — | N requests per call |
| Admin user page | — | N requests |
| **(b)'s feed reads** | ≈ 100/s at the #217 target (auth-refresh §3.4): ≈ 263M requests/month ≈ $39, plus ≈ 329k GB-s ≈ $4 of duration (always awake) | **× N**: every colo reads every shard's head every A/2 once traffic spreads. ≈ $1,400/month at N = 32 |

**Scale check on the feed reads.** The same target serves 33,000 refreshes/s through the Worker, ≈ 87B Worker requests a month ≈ $26,000. The feed reads at N = 32 are ≈ 5 % of that. They are the main cost of (c) and the reason to keep N as small as the load needs.

Choose N from §1: the sign-in or sign-up burst over ≈ 90/s, the `sensitive` rate over ≈ 2,000/s, and sessions over 20M, per shard. Do not choose it from the session count alone.

## 14. Failure analysis

| Failure | Effect | Bound or recovery |
|---|---|---|
| One Auth shard down | Its users cannot sign in or pass `sensitive` checks. Their refreshes continue in the Worker until its snapshot ages past A, then fail as (b)'s DO-down case. Keys whose directory entry is on that shard cannot be signed up or looked up. Other shards' users are unaffected, except remote reads into the down shard (`AuthRemoteUnavailable`). | Platform restart. The blast radius is 1/N of users, where it is all users today. |
| A remote call times out inside a flow | The flow fails with a 500 (§4.2). The local part may be committed (`AuthPartialCommit`). | Each flow's retry is idempotent (§4.2's list). |
| A crash between grant and commit | A pending entry holds the key. | D's check after 30 s: the home fences and answers free (§5.2). Model-checked. |
| A lost confirm or release | The entry stays pending, or active for a deleted row. | The outbox re-sends. D's check covers a pending entry. Model-checked. |
| A forged or stale route cookie | The request reaches a shard without the flow's row, which answers Better Auth's normal invalid-state error. A forged MAC is ignored. | The user restarts the flow. |
| A misroute bug | The shard refuses (`AuthMisrouted`) and logs both indexes. | A bug, caught by tests. |
| A redirect loop | `AuthRouteLoop` after one redirect. | A bug: logged. |
| An outbox lag (mirror, replicas) | "My orgs" of another user, or a replica, is stale for seconds. Access checks read O and are exact. | Outbox retries, as today. |
| Deploy skew: an old Worker and new DOs | An old Worker sends everything to shard 0. A shard refuses requests that are not its own. Shard 0 serves legacy and its own users and refuses the rest with `AuthMisrouted`. | `ember.shards` is a static setting. `sameStaticSettings` holds the deploy until Workers match, as (b) does for `refresh`. Gradual deploys therefore need the CLI's version gate: N > 1 is enabled only by the migration command or at an environment's first deploy. |
| Rollback after enabling | Users homed on shards other than 0 are stranded. | Refused by the CLI (§11). |
| A clock skew | Pending timeouts are measured on D's own clock. Fencing makes the timeout a liveness parameter, not a safety one. | Safe at any skew. The model has no clocks. |

## 15. Public surface

Rows marked *behavior* add no name but change what an existing name does. Every row is opt-in at N > 1 except c1's token shape, which is compatible.

| # | Surface | Type / values | Default | What | Slice |
|---|---|---|---|---|---|
| 1 | *behavior* `isSessionTokenShape` | — | — | Accepts 32- and 33-character tokens, so a Worker rolled back to c1 still accepts tagged tokens. | c1 |
| 2 | `ember.shards` in `auth.config.ts` / `emberAuth({ shards })` | power of two, 1 to 4096 | 1 | The number of Auth shards (§2.1). Sticky. | c6 |
| 3 | *behavior* `defineAuth` at N > 1 | throws | — | Refuses `scim`, `oauthProvider`, `oidcProvider`, `mcp`, `deviceAuthorization`, any unaudited plugin id, and `advanced.database.generateId` (D-c10). | c6 |
| 4 | *behavior* ids, session tokens, API keys, magic-link tokens and JWT `kid`s at N > 1 | 33-character tagged form | — | Apps that parse ids or tokens must not assume 32 characters. Release note. | c1 (behind the test flag), public with c6 |
| 5 | `AUTH_BUSY` | Better Auth API error, HTTP 503, `Retry-After: 1` | — | A reservation or remote call that cannot finish (D-c14). | c2 |
| 6 | *behavior* Better Auth's rate limiter at N > 1 | — | — | One counter per key across shards (D-c9). | c4 |
| 7 | Route cookie `<cookiePrefix>.auth_route` | HttpOnly, Secure, SameSite=Lax, 10 min | — | Pins a same-browser flow to its shard (§3.1). | c4 |
| 8 | *behavior* `/api/auth/jwks` and `EMBER_AUTH_JWKS` | — | — | The union of every shard's keys. | c4 |
| 9 | `EmberAuthHook.rotateKeys` answer, rotation endpoint JSON | `+ shards: Array<{ shard, wrappedUnder, deletedKids? }>`; `wrappedUnder` is the oldest | — | §7.3 | c6 |
| 10 | `GET /api/_ember/auth/status` | `+ shards: Array<{ shard, sessions, reconfirmRate, beyondSupportedScale, directoryPending, outboxDepth }>` | — | §9 | c6 |
| 11 | `/api/_ember/auth/users` | opaque cursor; `missingShards?: number[]` | — | §9. The numeric cursor still works at N = 1. | c6 |
| 12 | `ember auth shards status` | CLI | — | §9 | c6 |
| 13 | `ember auth shards enable --shards N [--yes]` | CLI, admin feature `auth/shards` | — | The manual migration (§11). | c7 |
| 14 | *behavior* L3 replica delivery order at N > 1 | — | — | User rows come from H, member rows from O. The applier converges by version (§6.3). contracts.md note. | c5 |
| 15 | *behavior* `ctx.authCommands` at N > 1 (when #235 lands) | throws `CommandNotRoutable` | — | §10.1 | #235 |

## 16. PLAN decisions changed

Each change lands with the slice that makes it true. This PR adds only a pointer to this note in PLAN §9's list of designs.

| Where | Today | Change | Slice |
|---|---|---|---|
| D8 | "first-party Better Auth running in a dedicated `Auth` DO" | "… in the `Auth` DO, optionally N Auth shards keyed by the user's home (`ember.shards`, [`auth-sharding.md`](design/auth-sharding.md))" | c6 |
| D16 and §5 (line 175) | "`global:main`, `System` and `Auth` are single DOs" | "… `System` and `Auth` (one DO, or the token's Auth shard when `ember.shards` > 1) …". The JWKS fetch count becomes "per Auth shard seen". | c6 |
| §9 Design, "strong uniqueness on email and slug" | from the single DO's SQL `UNIQUE` | "… by SQL `UNIQUE` at N = 1, and by the uniqueness directory (§5 of the note) at N > 1" | c2 (text), c6 (public) |
| §9, rate limiter | per DO | "one counter per key across Auth shards" | c4 |
| §9 measured ceilings | single DO | adds the knee of §1 and "scales with `ember.shards`" once #283 or c6's bench measures it | c6 |
| D4 | fixed classes | unchanged: Auth shards are instances of `Auth` | — |

## 17. Slice plan

Each slice is ≤ ~1,500 non-test lines (tests, models and docs excluded) and leaves `main` releasable. Nothing is reachable at N > 1 before c6 exposes `ember.shards`. Until then N > 1 exists only behind the internal `EmberAuthSettings.testShards` flag, as (b) did with its test flag.

N = 1 stays the default after c6. No slice flips a default. Estimates are against code of the same kind: `adapter.ts`, `worker.ts`, `lazy.ts`, `ddl.ts` (428 lines), `auth-outbox.ts` (509), `auth-replicas.ts`.

| Slice | Ships | Always on (why compatible) | Lines |
|---|---|---|---|
| **c1. Layout and tags** | `ember-auth` `routing.ts` (tag, `shardOf`, `bucketOf` over 4096, `AUTH_ROUTES` skeleton); shard-aware `authStub`; shard index self-check; ALS placement and the tagged `generateId`, session-token hook, `kid`, `customKeyGenerator`, magic-link `generateToken`; `testShards` flag | `isSessionTokenShape` accepts 33 (row 1). Everything else only under the flag. | ~900 (routing helpers 150, stubs 80, self-check 60, placement and generators 350, hooks 120, flag and settings 140) |
| **c2. Directory and reservation** | `_ember_auth_dir`, `_ember_auth_req_grants` and the commit triggers; `reserve`/`grant`/`confirm`/`release`/`query` RPCs; confirm, release and query in the outbox and alarm; the co-located path; reserve-on-miss; the daily audit sample; `AUTH_BUSY`; the model moved from `docs/spikes` into `packages/auth/test/directory-model/` | DDL only under the flag | ~1,300 (DDL and triggers 300, RPCs 350, outbox and alarm 300, co-located path 150, reserve-on-miss 100, audit 60, error mapping 40) |
| **c3. Adapter router and R-remote** | where-clause classification; `Auth.remote`; deferred post-commit writes; feed rows from remote writes into the reset check; listed scatters; `AuthNotRoutable`/`AuthPartialCommit`/`AuthRemoteUnavailable`; hook locality for profile sync | only under the flag | ~1,200 (classifier 350, remote RPC 250, deferral 200, reset rows 80, scatters 200, hooks 120) |
| **c4. Worker routing and per-shard (b)** | the full `AUTH_ROUTES`; the redirect with body buffering; `credentialHash` redirect; route cookie; probe; routed rate-limit storage; per-shard snapshots, keys, admission and colo keys; window and filter scaling; JWKS union and tagged-`kid` fetch; singleton scenarios at N = 4 | only under the flag | ~1,400 (routes table 350, redirect and probe 250, route cookie 100, limiter 120, per-shard (b) state 350, JWKS 130, scaling 100) |
| **c5. Org tier and replicas** | org placement; membership mirror and its outbox; `list`, `set-active`, accept-invitation deferral; invitations scatter; L3 converter on O with the user row read; H's mirror-driven user deliveries; org deletion fan-out | only under the flag | ~900 (placement 80, mirror 250, endpoints 200, replicas 300, deletion 70) |
| **c6. Public option, admin, key ops** | `ember.shards` and its checks; `defineAuth` refusals; admin listing merge and cursor; dashboard shard picker and warning; rotation fan-out with per-shard answers; status per shard; `ember auth shards status`; contracts.md "Auth" and "Dashboard"; PLAN D8, D16, §9 edits | the public option, default 1. At 1, every path is today's (tests assert byte-identical DDL and tokens at N = 1). | ~1,000 (option and refusals 150, admin merge 250, dashboard 200, rotation fan-out 200, status and CLI 200) |
| **c7. Migration N = 1 → N** | `ember auth shards enable`; `auth/shards` admin feature; legacy probe; backfill walker with `adopt`; completion; the CLI's one-way guard; the model extended with `adopt` and the legacy probe | the command is new | ~800 (CLI 250, probe 100, walker and adopt 300, completion and guard 150) |

Total ≈ 7,500 non-test lines.

## 18. Test plan

Remote runs stay inside the bench envelope (≤ ~1M rows). Anything larger is a proposal for #283.

| Slice | Node | workerd | Model | Bench |
|---|---|---|---|---|
| c1 | tag round-trips; `shardOf` for legacy, tagged and malformed values; `bucketOf(·, 4096) mod N = bucketOf(·, N)` for every power of two; generators under the ALS scope and outside it; N = 1 tokens and ids byte-identical to today | 33-character tokens verify in `lookupSession`; a misrouted request is refused; the flag off gives today's DDL | — | — |
| c2 | the protocol over N in-process shards on `node:sqlite` with a fault-injecting transport (loss, duplicate, crash, delay): every Better Auth flow that creates a unique key, two racers per key, U1 and U2 asserted after each step; a commit without a grant refused by the trigger | N = 4 real Auth DOs: concurrent sign-ups for one email (1 winner); a crash between grant and commit (`ctx.abort`), the entry cleared by D's check; the outbox re-sending a confirm | `reservation-model.ts` at the bounds of §5.4, plus multi-key creates (slug and domain) as a third scenario, in CI's `auth` row; a symmetry or partial-order reduction to close §5.4's unchecked remote bounds | — |
| c3 | Better Auth's adapter suite (460 tests) at N = 1 unchanged, and through the router at N = 2 for the routable tests; `AuthNotRoutable` for each unlisted scan; accept-invitation and SSO deferral with an injected failure | the OAuth callback on X with a user on H; the grant reset after a remote write | — | — |
| c4 | the routing table against Better Auth's endpoint list (a test fails on an unrouted endpoint of an audited plugin); probe ownership with plain, hashed and custom `storeIdentifier` | every endpoint of §3.2 end to end at N = 4 (`examples/files-auth-jobs` with `testShards: 4`); singleton exact counts at N = 4; isolate memory at N = 16 | — | local Miniflare (`docs/spikes/local-bench`): sign-up and sign-in rate at N = 1 vs 4, with the limiter on |
| c5 | mirror convergence under reordered and duplicated deliveries; replica delivery from O and H racing | org create, invite to a new email, sign-up, accept and list at N = 4; replicas reach `org:<id>` with the user row before or with the member row | — | — |
| c6 | `defineAuth` refusals; cursor merge with ties on `createdAt`; `missingShards` | rotation fan-out (normal, emergency, secret) with one shard failing; dashboard browser test with the shard picker | — | remote, in the envelope: N = 8 with 1M users and a sign-in burst, against N = 1 on the same data; the `sensitive` rate per shard |
| c7 | backfill ordering against concurrent email changes and deletes on shard 0 | enable on a populated N = 1 deployment (10k users); legacy and new users sign in; legacy tokens keep working | the model extended with an initial row and no entry, `adopt` and the legacy probe, with seeded bugs (adopt overtaking a release, a probe skipped) | remote, in the envelope: backfill of 1M users, time and rows written |

Beyond the envelope (10M users, a 10k/s sign-up burst at N = 64, the real-gap drain at N = 32) the runs are proposals for #283, not part of any slice.

## 19. Out of scope and follow-ups

- **SCIM at N > 1.** Home provisioned users at O, so an org's SCIM batches are local, with a cross-shard path for users who joined elsewhere.
- **`oauthProvider` / `oidcProvider` / `mcp`.** They need a tagged authorization code. That means an upstream option for the code generator, or a code-to-shard pointer written by the issuing shard.
- **`deviceAuthorization`.** A single owner for the device/user pair.
- **Moving legacy users off shard 0.** It rewrites session tokens (a sign-out) and ids, so it needs its own decision.
- **Resharding N → N'.** Bucket moves with a copy, then flip, then fence protocol, and its own model.
- **App-declared routes for unaudited plugins** (`ember.authRoutes`), the escape hatch for D-c10's refusal.
- **An email-keyed pointer for invitations,** if the invitations scatter shows up in profiles.
- **A secondary index for substring search over users at scale.**

## 20. Tensions found in #217, #235, #243 and auth-refresh.md

1. **D-b22 budgets the whole DO for refresh work.** It gives the ≈ 390/s ceiling to reconfirmations (240/s) plus a rollout (150/s). That leaves nothing for sign-ins, `sensitive` checks, feed reads or the limiter on the same DO. Its "≈ 20M supported" therefore holds only with near-zero sign-in traffic. §1 states the combined budget. Suggested fix: auth-refresh's D-b22 text should say that its budget excludes sign-ins and `sensitive` checks.
2. **auth-refresh §4.3 assumes one DO.** Secret-rotation confirmation (`wrappedUnder`) and the emergency rotation do. At N > 1 they must fan out and confirm every shard (§7.3).
3. **auth-refresh §5.1's grant reset reads only the executing DO's feed.** A write that lands on another shard is invisible to it. Remote writes must return their feed rows (§7.2).
4. **auth-refresh §3.3's window and filter are per DO.** 16 pages and 1 MiB per snapshot do not scale to N snapshots per isolate. They must be divided by N (§7.2).
5. **#217 (option 3) proposes `auth:<hash(userId) % N>` with the directory as "a separate DO set".**
   - `hash(userId)` cannot route a sign-in, a sign-up or a reset by email: the user id is unknown until the user is found. Even with a directory, every sign-in would then pay a directory call before reaching the user's shard.
   - This note places a new user at its email's directory shard (D-c3) and tags its ids. A sign-up then commits the entry and the user in one local transaction, and a sign-in makes today's two calls.
   - A separate directory DO set would be a new DO class (PLAN D4), and every sign-up would cross DOs.
6. **#235's ordering and dedup are per source shard.** At N > 1 they become per (source shard, target Auth shard). A non-routable `where` must be refused (`CommandNotRoutable`). Recommended at N = 1 too, as a warning (§10.1).
7. **#243's "once per minute per Auth DO isolate"** becomes up to N per org per minute. Moving the limit to the Worker, which auth-refresh's follow-up already does for the refresh path, makes it independent of N (§10.2).
8. **PLAN §9's "strong uniqueness on email and slug"** comes from one DO's SQL and does not survive sharding by itself (§5).
9. **PLAN D16 and §5 call `Auth` a single DO** (§16).
10. **The L3 replica contract** implies one ordered stream per org from one DO. At N > 1 user rows and member rows come from two sources. Convergence holds by version, but contracts.md should say so (§6.3).

## 21. Decisions for the owner

| # | Question | Recommendation | Reason |
|---|---|---|---|
| Q1 | **Go or no-go** on this design. | **Go on the design. No-go on implementing now.** Implement after #283 measures the N = 1 ceilings with (b) and the limiter on. | The knee (§1) is an estimate. If #283 confirms ≈ 90 sign-ins/s at 10M sessions, (c) is needed for apps with morning bursts above that; if it lands well above, (c) can wait. |
| Q2 | **Epic.** In #250 or a later one? | **A later epic** ("Hyperscale 1: sharded Auth"), with #283 as its first item. | #250's goal is "no singleton on the hot path", and (b) already meets it: after (b) the hot path calls no Auth DO. (c) raises the ceiling of non-hot paths (sign-in, `sensitive`), a different goal with ~7,500 lines. |
| Q3 | **PLAN changes** (§16): D8, D16 and §5, §9 uniqueness, §9 rate limiter, §9 ceilings. | Accept, each landing with its slice. | Each change only describes what the slice makes true. D4 is unchanged. |
| Q4 | **Manual migration** for existing deployments, N = 1 → N > 1 (§11): one-way, legacy users stay on shard 0, backfill. | Accept as opt-in and one-way. Document that shard 0 keeps the legacy load. | Moving users would sign every user out. Pinning keeps tokens valid at zero cost, and new users get the capacity. |
| Q5 | **N → N' refused** in v1. | Accept. | Virtual buckets keep the option. A split needs its own model and is not needed until an app outgrows its N. |
| Q6 | **Plugins refused at N > 1** (D-c10): SCIM, `oauthProvider`/`oidcProvider`/`mcp`, `deviceAuthorization`, unaudited ids, a custom `generateId`. | Accept, with the follow-ups in §19. | A clear refusal at config time beats a runtime failure. N = 1 is unaffected. |
| Q7 | **Public API beyond #217**: `ember.shards`, `AUTH_BUSY`, the route cookie, `ember auth shards status|enable`, per-shard fields in the status, rotation and users endpoints (§15). | Accept. Keep `ember.authRoutes` out of v1. | Each is needed to run, migrate or observe N > 1. The escape hatch for unaudited plugins can wait for a user who needs one. |
| Q8 | **Feed-read cost × N** (§13): ≈ $43 per shard per month at the #217 target. | Accept, and document "choose N from load, not sessions". | It is ≈ 5 % of the Worker request bill at that scale and buys a ceiling N times higher. |
| Q9 | **#235 and #243 adjustments** (§10): per-target ordering, `CommandNotRoutable` (recommended as a warning at N = 1 too), the pre-warm limit in the Worker. | Accept. Post them as comments on #235 and #243 if go. | Both issues stay implementable. Adopting the rules before (c) avoids breaking apps later. |
