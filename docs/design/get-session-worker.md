# `/get-session` served in the Worker (#217 Q12)

> **Status:** proposal, revision 1, for review. Design only, no code. Q12 of [`auth-sharding.md`](auth-sharding.md) §21 ("Yes, first", D-46): it lands before #217's c1. It builds on the Worker refresh of [`auth-refresh.md`](auth-refresh.md) (slices b1–b6 merged; remote proof `docs/spikes/remote/auth-refresh.md`) and implements that note's follow-up "`/get-session` returning a grant and its `set-auth-jwt` from the Worker". Code is cited at `origin/main` 174f7b96. `BA:` is `better-auth@1.7.28/dist/`. `R:` is `auth-refresh.md`, `C:` is `auth-sharding.md`.
>
> **Why a separate note.** `auth-refresh.md` is converged (D-b15: later rounds fix only reported defects) and has 1,000 lines of review history. Q12 adds one route, one grant field and one option over its machinery, and it is reviewed on its own. `auth-refresh.md` gains a pointer from its follow-up list; nothing in it is rewritten.

**Goal.** A signed-in client's `GET <basePath>/get-session` is answered by the Worker, with 0 Auth DO calls, when the client holds a grant: the same answer Better Auth would give, with the freshness bound B of the Worker refresh. `/get-session` is today a full DO renewal at every app launch and on every focus of a Better Auth browser client. B1 measured it at t_gs = 3.14 ms of DO CPU at 1M users (C: Appendix B, "B1 as run").

## 0. Decisions this note makes

G = get-session. Owner questions are in §8; the design below assumes their recommended answers and says where an answer changes it.

| # | Decision |
|---|---|
| G1 | **The Worker serves `GET /get-session` with no query string** through the same checks as `/token` (R: §2.3 checks 1–10), in the same module, on the same snapshot, keys and admission. Any check that fails sends the request to the DO path, where Better Auth answers it exactly as today (§2). |
| G2 | **The rows come from the grant.** The DO puts an optional field `b` in every grant it issues: the `session` and `user` objects of the `session_data` it set in that answer (with the cookie cache off, the session object Better Auth answered with), with `session.token` blanked, deflated and encrypted under a new subkey `Kb` of the grant key. The Worker never reads the rows from anywhere else. A grant without `b`, or with a `b` built for another output schema (`bv`), is `no-body` or `body-version`: the DO path (§1.2). |
| G3 | **The answer matches Better Auth's non-sliding answer**: the same JSON body, byte for byte, and the same headers (`cache-control`, `pragma`, `set-auth-jwt` and its `access-control-expose-headers`, `session_data` created fresh), plus the grant's own transport. A differential test against Better Auth holds every shape (§1.3, §6). |
| G4 | **No slide in the Worker.** A grant whose `slide` is due goes to the DO (`slide-due`), which slides as Better Auth does. A session is never served past its due slide (§1.4). |
| G5 | **The Worker path is off for `/get-session`** (every `/get-session` to the DO, as today, logged once) when a plugin or setting can change the answer in a way the Worker cannot reproduce: `customSession` or any endpoint override, a plugin hook on `/get-session` outside an audited list, `deferSessionRefresh`, `account.storeAccountCookie`, a function `cookieCache.version`, or Better Auth's rate limiter applying to `/get-session` (§1.5). |
| G6 | **No limiter call.** `/get-session` is exempt from Better Auth's limiter on `main` (#287), so there is no `consume` to keep. The Worker path is used only while that exemption applies (G5) and adds none. A Worker-served `/get-session` writes nothing in the DO, so it continues during `enable`'s pause (C: §11.2 step 3, H6/U1). **Owner question OQ1** (§8), because D-46 words Q12 as "keeping the limiter's `consume`". |
| G7 | **Revocation and claims bounds are the refresh's.** The decision is the same function as `/token`'s on the same effective point E, so a session that ended at DO time `c` gets no Worker 200 after `c + B` (B = A + S = 11 s by default), and the JWT in `set-auth-jwt` follows R: §5's `iat` rule (§3). |
| G8 | **Opt-out, not opt-in:** the path is on wherever `ember.refresh.mode` is `"worker"`, with `ember.refresh.getSession: false` to turn it off (§4). |
| G9 | **Clients send the grant on `/get-session` too.** The RN client and the examples send `x-ember-grant` on `/get-session` as on `/token`. Whether the RN client's default grant store becomes persistent is **owner question OQ2** (§8). |
| G10 | **`/token`'s `cookie-cache-missing` is served from `b` as well.** A cookie request whose `session_data` lapsed (the tab slept more than 300 s) gets it created from the grant's `b` instead of a DO call. This changes b6-15's rule; it uses the code G3 adds and can be dropped from the slice on its own (§1.6). |

## 1. What the Worker serves

### 1.1 Requests

`RefreshPath.send` routes only `GET /token` to the Worker path today; every other route, `/get-session` included, is one `handle` call (`packages/auth/src/refresh/worker-path.ts:223-226`). Q12 adds `GET /get-session` with an empty query string, matched exactly as `/token` is (no trailing slash).

- **Query strings go to the DO.** `getSessionQuerySchema` coerces both parameters with `z.coerce.boolean()` (`BA:cookies/session-store.mjs:175-182`), so `?disableRefresh=false` means true. Any query string takes the DO path (`query`). This covers the two callers that use one:
  - `remoteAuth` satellites, which ask `get-session?disableCookieCache=true` for an exact read of an opaque token (`packages/auth/src/remote.ts:61`);
  - a client asking `disableRefresh`.

  Better Auth's browser client sends no query (`BA:client/session-atom.mjs:67-71`), and neither do the RN client (`packages/react-native/src/auth.ts:460`) nor the examples.
- **`POST /get-session`** exists only with `deferSessionRefresh` (`BA:api/routes/session.mjs:37-39`). G5 turns the path off then, so a POST is one `handle` call, as today.
- **Bearer and cookie requests** are told apart by R: §2.3 check 1, unchanged (`worker-path.ts:355-397`):
  - A bearer that verifies makes a bearer request.
  - Otherwise the signed session cookie, under its exact name, makes a cookie request.
  - An api-key header, or an app with a `customAPIKeyGetter`, is `api-key` (R8 below, §3.6).

The table lists what each request needs and what serves it.

| Request | Grant from | Rows from | `session_data` in the answer |
|---|---|---|---|
| Bearer (RN `EmberAuthClient`, the examples), with or without cookies | `x-ember-grant`, else the colo grant `Kc(token)` (custom domain only) | `b` | created from `b` when the request carries the session cookie and the cookie cache is on, as Better Auth's DB path sets it; else none |
| Cookie (a browser with Better Auth's client, `@better-auth/expo`) | the grant cookie, else the colo grant | `b` | created from `b` (cookie cache on), whether or not the request carried one |
| Cookie, `dont_remember` | as above | `b` | none: Better Auth returns before `setCookieCache` for such a session (`session.mjs:172-179`) |

The rows never come from a `session_data` the request carries. That cookie lapses after `cookieCacheMaxAge` (300 s), which is exactly the idle period before an app launch, so it would leave out the launches Q12 is for (§5). `b` is in the grant, which the client keeps as long as the session. So the carried `session_data` is neither decoded nor checked on `/get-session`. The answer overwrites it with content the grant authenticates, as Better Auth's DB path overwrites it with the row (`session.mjs:224`).

### 1.2 The body field `b`

**Issuing (the DO).** `#handleRefresh` already builds the grant on a 200 of `/token` and of `/get-session` with `set-auth-jwt` (`packages/auth/src/worker.ts:1001-1004`). It already decodes the `session_data` the answer set, to compute `cd` (`packages/auth/src/refresh/issue.ts:108-120`, `worker.ts:1264`). Q12 adds two fields to the payload (`packages/auth/src/refresh/grant.ts:8-35`):

| Field | Meaning |
|---|---|
| `bv` | the body version: the first 16 bytes of SHA-256 of the output schema, as JSON `[sessionFields, userFields, sessionHidden]` with the field names Better Auth outputs (`getFields(options, model, "output")`, `BA:db/schema.mjs:24-27,53-56`) in order, and the session fields it drops (`returned: false`). The DO computes it from its Better Auth context, and the build computes it into the static settings from the same config. |
| `b` | base64url of `nonce ‖ AES-256-GCM(Kb, deflate-raw(JSON.stringify({ k, s, u })))`, with AAD `"eb1." + sid + "." + th`. `s` and `u` are the session and user of the `session_data` content the answer set (`setCookieCache` filters them, `BA:cookies/index.mjs:76-94`). `k` is `"cc"`. When the answer set no `session_data` (the cookie cache off, or a `dont_remember` session, `session.mjs:172-179`), `k` is `"out"` and they are the session Better Auth answered with: `ctx.context.session` on `/token`, which `getSessionFromCtx` fills with `/get-session`'s own output (`session.mjs:249-278`), and the answer itself on `/get-session` (`packages/auth/src/options.ts:224-237`). In both, `s.token` is set to `""`, which keeps its key position. |

The key and the size rules:

- **`Kb`** = HKDF-SHA256(`Kr`, `"ember"`, `"ember/refresh-body/v1/" + project`). It is derived beside `Kg`, `Kc` and `Kf` (R: §2.1), once per isolate per `kid`.
- **Size.** `b` is left out when the grant with it would exceed 3,800 bytes: a `b` never costs the grant its cookie (R: §2.4).
- **Older Workers keep `b`.** The payload check accepts extra fields (`grant.ts:73-91`), and a Worker refresh copies them (`{ ...g, seq: E.head, at: E.at, iat }`, `worker-path.ts:540`). So a b5/b6 Worker carries `b` through `/token` refreshes unchanged, and a rollback costs nothing.
- **Session and user rows change only with a feed row.** A Worker refresh never changes `b`. The feed proves the rows behind it unchanged up to E (§3.2).

**Why encrypted.** The grant is not encrypted (R: §2.1) because it holds only the JWT's claims. `b` adds the whole session and user rows: `ipAddress`, `userAgent`, `image`, the app's columns. These would otherwise sit readable:

- in the grant cookie, which persists until the session expires;
- in an RN grant store;
- in `caches.default` (the colo grant).

Better Auth's default compact `session_data` holds the same rows unencrypted, but only for 300 s. AES-GCM over ≈ 1 KB costs a few µs. The grant's MAC already authenticates `b`; the encryption is for confidentiality at rest. A key-committing AEAD is not needed for the same reason: only `Kb` holders produce or accept `b`.

**Size.** Ember's default schema has:

- a session of 9 columns, ≈ 450 bytes of JSON with a browser `userAgent`;
- a user of 7 columns, ≈ 300 bytes.

Deflated (≈ 2×) and encrypted, `b` adds ≈ 0.5–0.7 KB to the payload, ≈ 0.7–1 KB after the grant's own base64url. A grant grows from ≈ 575 bytes to ≈ 1.3–1.6 KB. An app with large user rows (a long `image` data URL, many columns) goes past 3,800 bytes. Its grants then carry no `b`, and its `/get-session` stays a DO call (`no-body`), counted. These are estimates; the slice measures them on the examples' schemas.

### 1.3 The answer

On a pass, the Worker answers what Better Auth's DB path answers for a session that does not slide (`session.mjs:155-157,167,180-185,224-230`):

- **Status** 200.
- **Body.** `JSON.stringify({ session, user })`:
  - `session` is `b.s` with `token` set to the request's token, minus the `sessionHidden` fields;
  - `user` is `b.u`.

  The order of keys is the decoded JSON's, which is Better Auth's (`filterOutputFields` keeps insertion order, `@better-auth/core/dist/utils/db.mjs:6-13`). Dates are the ISO strings `JSON.stringify` makes of Better Auth's `Date`s. Before answering, the Worker checks `b.s.id = g.sid`, `b.s.userId = b.u.id = g.sub` and `hash16(token) = g.th` (check 4 already did the last); a mismatch is `no-body`.
- **`cache-control: no-store`, `pragma: no-cache`** (`session.mjs:34-35`).
- **`set-auth-jwt`** with the JWT minted from `g.p` (R: §4.4, the same minter as `/token`). **`access-control-expose-headers: set-auth-jwt`**: the JWT plugin's after-hook sets both (`BA:plugins/jwt/index.mjs:193-206`). Ember adds `jwt()` itself and an app cannot configure it (`options.ts:278,297`), so `disableSettingJwtHeader` is never set.
- **`set-cookie: session_data`** (and its chunks) when the cookie cache is on and the session is remembered. Only from a `b` with `k = "cc"`: an `"out"` body lacks the session fields `setCookieCache` keeps, so a request that needs `session_data` with such a `b` is `no-body`. A bearer request with no session cookie gets none, as on `/token` (D-b18), although Better Auth sets one for it. It is created from `{ session: b.s with the token, user: b.u, updatedAt: now, version }`:
  - in the static strategy and with the static `maxAge`, by b6's encoder (`reissueSessionData`, `worker-path.ts:545`), so its chunking expires the request's surplus chunks (b6-17);
  - `version` is the static `cookieCache.version` (a function turns the path off, G5);
  - the content equals what the DO set with this grant, so its digest is the grant's `cd`, and a later `/token` re-issues it (b6-14).

  With the cookie cache off, a request that carries `session_data` gets its chunks expired, as `session.mjs:45-48` does.
- **The grant's transport**, as `/token`'s Worker answer (`worker-path.ts:540-548`):
  - `set-auth-grant` with the derived grant;
  - for a cookie request, the grant cookie (b6-8), a browser-session cookie for a `dont_remember` session (b6-16);
  - the colo grant re-put by b6-4's rule.
- **No `set-auth-token`.** The bearer plugin sets it only when the answer sets the session cookie (`BA:plugins/bearer/index.mjs:50-67`), which only a slide does, and a slide is never served (G4).

**Byte equality.** Clients depend on:

- the body: Better Auth's `useSession`, the RN client's `getSession()` (`auth.ts:442-470`), the e2ee example (`examples/e2ee/web/src/App.tsx:41`);
- `set-auth-jwt`;
- the `session_data` content.

The differential (§6) compares:

- the body byte for byte;
- the header set, with the same names and multiplicity, except the one difference D-b18 already accepts for `/token`: a bearer request with no session cookie gets no `session_data` from the Worker;
- the `session_data` content decoded, minus `updatedAt` and the expiries, which are times;
- the JWT's header and payload modulo `iat`/`exp`, as b1's minter differential does.

### 1.4 Sliding and expiry

The grant's `slide` is when Better Auth next slides the session on a GET: `expiresAt − expiresIn + updateAge` (R: §2.2 step 4). It is 0 for a session Better Auth never slides on a GET, such as `dontRememberMe` or `disableSessionRefresh` (`session.mjs:172-185`). R: §2.3 check 5 sends a due slide to the DO (`slide-due`). The DO answers through Better Auth, which slides (`session.mjs:200-222`), and returns a new grant with the slid `exp`, `slide` and `b`.

- **Bound.** A slide is late by no more than one request: the first `/get-session` or `/token` at or after the due time (minus S) reaches the DO. With `updateAge: 0` every request is due, so every `/get-session` takes the DO path: today's cost, no gain.
- **An expired session** fails check 5 (`expired`). Better Auth deletes it and answers `null` (`session.mjs:156-166`); the Worker never answers `null` itself.
- **A slide made elsewhere.** Another DO endpoint can slide the session through `getSessionFromCtx`, which writes no feed row (R: D-b4). The grant's `exp`, `slide` and `b.s.expiresAt`/`updatedAt` then lag by at most one slide. They lag behind the truth, never ahead of it, so the Worker meets the old `slide` time first and the DO refreshes all three. Better Auth's own cookie-cache answer has the same lag (`session.mjs:57-153`).

### 1.5 Plugins, hooks and settings that turn the path off

The static settings carry `getSession: { on: boolean; why?: string }`, computed at build where Better Auth is importable. This is how the api-key headers are read today (`packages/auth/src/settings.ts:111-116`). Absent, or `on: false`, every `/get-session` takes one `handle` call with no admission, as today. The Worker logs `why` once per isolate, and `ember deploy` prints it.

| Condition | Why | Source |
|---|---|---|
| `ember.refresh.getSession: false`, or the mode is not `"worker"` | the app's choice (§4) | — |
| A plugin endpoint at `/get-session` (`customSession`) | it answers whatever the app's function returns | `BA:plugins/custom-session/index.mjs:21-46` |
| A plugin `before`/`after` hook whose matcher accepts `{ path: "/get-session" }`, other than the audited ones below | it can change the answer | probed like `apiKeyHeadersOf` (`settings.ts:111-116`) |
| `session.deferSessionRefresh` | GETs answer `needsRefresh`, and slides move to `POST` | `session.mjs:37-39,190-199` |
| `account.storeAccountCookie` | `setCookieCache` re-sets `account_data`, which the Worker cannot (b6: re-set only by DO answers); Better Auth turns it on only without a database | `BA:cookies/index.mjs:116-126`, `BA:context/create-context.mjs:55` |
| A function `cookieCache.version` (cookie cache on) | the Worker cannot compute the version of the `session_data` it must set | `BA:cookies/index.mjs:80-88`; b6-21 |
| The rate limiter applies to `/get-session` | a `consume` is a DO write per request (G6, §2) | `BA:api/rate-limiter/index.mjs:237-290` |

**Audited hooks** (they match every path, and are inert on a non-sliding `/get-session` or reproduced by the Worker):

- `jwt` (reproduced, §1.3);
- `bearer` (its before-hook is check 1; its after-hook acts only on a session cookie in the answer, `bearer/index.mjs:23-67`);
- `multi-session` (acts only with `ctx.context.newSession`, set by sign-ins, `BA:plugins/multi-session/index.mjs:161-190`);
- `last-login-method` (acts only when the answer sets the session cookie, `BA:plugins/last-login-method/index.mjs:61-72`);
- `api-key` (its before-hook answers a synthetic session for an api-key header, `@better-auth/api-key/dist/index.mjs:2466-2482`: check 1's `api-key`);
- Ember's own `ember-session`, `ember-profile-sync` and `ember-rate-limit-windows` (`options.ts:137-160,193-205`).

The differential (§6) runs each with and without the plugin, so a Better Auth upgrade that gives one of them a `/get-session` effect fails CI.

**The app's own `hooks.before`/`hooks.after`** run for every path (`BA:api/dispatch.mjs`, `matcher: () => true`), so a probe cannot tell whether they touch `/get-session`. They are treated as R: §2.6 treats them for `/token`: they run only on DO answers. The dev-time warning Ember logs for an app with hooks in `worker` mode (b5-5) names `/get-session` as well. Its contract item, in contracts.md "Auth", says: an app whose hooks change `/get-session`'s answer sets `getSession: false`. Turning the path off for every app with hooks would turn it off for most apps, since hooks commonly exist for sign-up. The alternative is in §9.

### 1.6 `cookie-cache-missing` on `/token` (G10)

b6-15 sends a cookie request that carries no `session_data` while the cookie cache is on to the DO once (`cookie-cache-missing`, `worker-path.ts:384-396`), because "the Worker cannot rebuild it": the grant held claims, not rows (R: §2.4). With `b` it can. b6-15 decides `cookie-cache-missing` in check 1, before the grant is read. Under G10 the decision moves to just after check 4:

- **Grant with a current `b`.** When the grant carries a `b` of the current `bv`, the request goes on through checks 5–10. The Worker's answer creates `session_data` from `b`, as in §1.3.
- **Otherwise.** The request is `cookie-cache-missing`, as before. Its admission class becomes 1 (keyed by the grant's `sid`), since check 4 has passed by then.

This applies to cookie requests and to bearer requests that carry the session cookie (b6-15's two cases).

This is the first `/token` of a browser tab woken after 300 s, and the same launch case as `/get-session`'s. Without it, a browser launch whose `/token` races ahead of `/get-session` would still cost one DO call. A grant without `b`, or of another `bv`, keeps b6's rule. Everything else in b6-14/b6-15 (a `cd` mismatch, a function `version`, `dont_remember`) is unchanged.

## 2. Every condition that sends `/get-session` to the DO

D-b20 and gotcha 10 hold: a request the Worker cannot serve costs the DO exactly one call. The only reads before it are the paced, single-flight ones `/token` already makes (b5-9, b5-18, b5-20, b6-6): a cold isolate's key fetch, a stale snapshot's refresh, a fill. `/get-session` adds no read of its own: no colo body entry, no session lookup.

**Static (the path is off, §1.5):** one `handle` call, as today, without admission.

**Per request,** one `handle` call through admission (R: §2.3; class 1 when the grant passed checks 3–4, keyed by `sid`, shared with `/token`'s one-per-10-s map), each counted:

| Reason | When |
|---|---|
| `query` (new) | any query string (§1.1) |
| every reason of R: §2.3 checks 1–10 | as for `/token`: `client-fresh`, `api-key`, `no-token`, `no-grant`, `bad-grant`, `token-mismatch`, `expired`, `slide-due`, `reconfirm`, `feed-stale`, `feed-epoch`, `feed-floor`, `spilled`, `claims-version`, `invalidated`, `iat-behind`, `no-key`, `no-issuer`, `do-disabled`, `error`. Not `cookie-cache` or `cookie-cache-missing`: `/get-session` never reads the carried `session_data` |
| `no-body` (new) | the grant has no `b`; `b` does not decrypt, inflate (capped at 64 KiB) or parse; or its ids do not match the grant (§1.3) |
| `body-version` (new) | `b`'s `bv` is not the static `bv`: a deploy changed the output schema (§3.2, herd in §5.3) |

**Why admission.** D-b11: every DO fallback of the Worker path goes through admission, whatever its reason. A real gap would otherwise send every launch's `/get-session` to the DO at once, beside the held `/token`s. A held `/get-session` waits up to 10 s plus jitter, as a `/token` does. The DO path answers it exactly as today, and no new status exists (D-b13).

**During `enable`'s pause** (C: §11.2 step 3):

- A Worker-served `/get-session` calls no DO, so it continues.
- A DO-path one is a read when nothing is due: the limiter is exempt, the session read and JWT signing write nothing, and the grant is built in memory.
- It writes when a slide is due (c7 skips the slide, as C already says) or when it deletes an expired session (`session.mjs:163`). c7's allowlist must treat that delete like the slide; this is noted for #332.

## 3. Security

### 3.1 Revocation

The Worker answers `/get-session` only after the decision `/token` makes, the same code on the same inputs:

- checks 3–10 on the grant and snapshot P;
- the effective point E;
- the re-read of `now − P.at ≤ A` and `now − E.at ≤ A` after the last await (b5-19).

R: §3.5's proof uses only that decision, not what the answer carries. So for a session-end or claim-column commit at DO time `c`, the last Worker 200 carrying that session's rows is at DO time ≤ `c + B`, with B = A + S = 11 s by default. After that the request reaches the DO, where Better Auth answers `null` and expires the session cookies (`session.mjs:156-166`).

The JWT in `set-auth-jwt` has `iat' = floor((E.at − S)/1000)` (R: §5). So a shard that recorded the session-end hook's `revokeSockets` refuses it, for the reasons R: §5 steps 2–5 give.

**What changes for apps.** Today `/get-session` is an exact read: the DO reads the row on every call (`strictSessionRequest`, `options.ts:161-176`). In `worker` mode it becomes as fresh as a Worker refresh. A session signed out on another device keeps getting 200s from `/get-session` for up to B. The client's own sign-out is immediate:

- `/sign-out` expires the session cookie and the grant cookie (`worker-path.ts:265`);
- the RN client drops its grant at sign-out (`setSession`, `auth.ts`);
- the DO's reset header deletes the colo grant (b6-22).

contracts.md "Auth" states it with `/token`'s bound. `getSession: false` keeps the exact read (§4).

### 3.2 Claims and rows drift

| Part of the answer | Fresh to | Why |
|---|---|---|
| JWT claims (`set-auth-jwt`) | B, or `reconfirmAfter` for what the triggers do not cover, or the `claimsVersion` rollout | `/token`'s rules, unchanged (R: §2.6, D-b4, D-b10) |
| `session`/`user` columns the feed triggers cover (all but those below) | B | a write to one is an `s:`/`u:` row, so check 8 fails (`invalidated`) |
| `ignoreColumns` | `reconfirmAfter` (24 h) | they write no row (R: §2.6). b6-23 already accepted this for `session_data`'s content. D-b4's contract grows: an ignored column must be one nothing reads from `/get-session`'s answer, or the app accepts that staleness |
| `session.expiresAt`/`updatedAt` | one slide made by another endpoint (§1.4); never ahead of the truth | slides write no row (R: D-b4) |
| `user.updatedAt` | a no-op user write | writes no row (b2's matrix) |
| The output schema (a column added, a plugin added, `hiddenUserFields`) | none: `body-version` | `bv` (§1.2) |
| `cookieCache.version` | as b6-21 | it folds into `cv` (b6-18); the created `session_data` carries the static version |

`cv` is not used for the body. A `claimsVersion` bump concerns the JWT, which check 7 already gates. Folding `bv` into `cv` would turn every schema deploy into a claims rollout for `/token` as well; §5.3 states the cost of not doing it.

### 3.3 The colo tier

The colo grant is the only colo entry `/get-session` reads, and it is MACed under `Kg`, with `b` inside the MAC and encrypted under `Kb`:

- **Planted or stale entries.** An entry planted by another Worker on the zone, by another project or by another Auth object (another `Kr`) does not open: `no-grant` (b6-7). An authentic entry of another session is `token-mismatch`. An old entry of this session is refused by the feed (checks 7–8), exactly as for `/token`.
- **Page copies.** These are MACed and checked as for `/token` (b6-9).
- **No new entry kind.** `/get-session` puts none (no body cache). Its DO answers put a colo grant by b6-4's rule, which Q12 extends from `/token` to `/get-session`: a DO answer to a request that sent no grant. An older SDK's next launch in that colo then finds one.
- **No readable rows in the cache.** `caches.default` holds `b` only encrypted.

### 3.4 `dont_remember` (gotcha 15)

- **No `session_data`.** For a session the user chose not to remember, Better Auth's `/get-session` sets none (`session.mjs:172-179`), and neither does the Worker.
- **Browser-session grant cookie.** The grant cookie is a browser-session cookie, with no `Max-Age` (b6-16, `worker-path.ts:321-341`), on Worker answers and on DO answers alike.
- **`b` dies with the browser session.** `b` lives in that cookie and is encrypted, so the rows persist neither on disk past the browser session nor readably anywhere.
- **No slide.** `slide` is 0 for such a session (R: §2.2 step 4), as Better Auth never slides it on a GET.

### 3.5 Cold isolates (gotcha 14)

A cold isolate serves `/get-session` after the same single-flight key wait as `/token` (≤ 500 ms, one `signingKey` call, paced, b5-20). The key answer is a snapshot by itself (R: §4.1). `Kb` comes from the grant key in that same answer, so every isolate that can check a grant can open its `b`. Q12 adds no cache invalidation:

- a reset deletes the colo grant by the `Kc(token)` the DO names (b6-22), whatever the route;
- there is no body entry to delete.

### 3.6 API keys and synthetic sessions (R8)

The api-key plugin answers `/get-session` with a synthetic session built from the key (`@better-auth/api-key/dist/index.mjs:2466-2482`). The Worker never serves it, for two reasons:

- **Check 1.** It sends any request carrying one of the plugin's headers to the DO (`api-key`), and every request when a `customAPIKeyGetter` exists (`worker-path.ts:364-368`).
- **R8.** No grant exists for a synthetic session: the DO issues one only for a `(id, token)` that is a row of `session`, checked by SQL as the answer leaves (R: §2.2 steps 3 and 6). So even a request the header check missed has no grant to match its token (`no-grant` or `token-mismatch`).

### 3.7 Cross-tenant and cross-host

| Key | Scoped by |
|---|---|
| `Kg`, `Kc`, `Kf`, `Kb` | HKDF with the project in `info`, over a `Kr` that is random per Auth object (R: §2.1, D-b6) |
| Colo keys | `<project>/<binding>/<instance>` and the static issuer's host, never the request's (b6-3) |

So a grant, a page or a `b` of another app, environment or Auth object never opens. Every hostname of one app shares one Auth object and one answer: Better Auth's own answer does not depend on the request's host, and the Worker resolves cookie names and attributes from the static issuer (b6-1).

`th` binds the grant to the token Better Auth would use, by its own precedence. A multi-session browser that switched sessions sends another session cookie, and gets `token-mismatch` until its grant follows (R: §6.1).

## 4. Compatibility and opt-in

**Setting.** `ember.refresh.getSession?: boolean`, default `true`, meaningful only in `"worker"` mode (refused by `assertEmberExtras` otherwise). It is embedded in the static settings with G5's checks. Why opt-out within the mode rather than a new opt-in:

- `mode: "worker"` is already the app's acceptance of B-bounded session answers for `/token`, its hooks running only on DO renewals, and `session_data` re-issued from the grant (R: D-b2, §2.6, b6). `/get-session` adds the same trade for the same session.
- A second switch would leave the lever of D-46 (§5) to apps that find it.
- Apps already in `"worker"` mode get Q12 on upgrade. The release note says so and names `getSession: false` (the exact read: for an app whose UI must see another device's sign-out at once, or whose hooks change the answer).

**Clients** (none breaks; each gains only when it sends a grant):

| Client | Today (b6) | With Q12 |
|---|---|---|
| Browser with Better Auth's client (cookies): launch, focus, cross-tab refetch (`BA:client/session-refresh.mjs:13,33-38`) | 1 DO call each | 0 while the grant cookie holds a grant within `reconfirmAfter` and before its slide; the launch also creates `session_data` (and G10 serves its `/token`) |
| `@better-auth/expo` (a cookie client that stores Ember's prefixed cookies, R: §6.4) | 1 each | as a browser |
| RN `EmberAuthClient` | 1 each (it sends the grant on `/token` only, `auth.ts:292`; the launch's `/get-session` brings one, `auth.ts:333`) | sends `x-ember-grant` on `/get-session` too (G9). With the default memory store (`auth.ts:93-100,191`) a cold launch has no grant: 1 call, as today; warm calls 0. A persistent store makes launches 0 (OQ2) |
| The examples' web clients (`examples/files-auth-jobs/web/src/auth.ts:53-73`, `examples/e2ee/web/src/auth.ts`) | 1 each | send the grant on `/get-session`, and keep it in the same storage as the session token, so a page load is served |
| `apps/example-expo` (`createEmberAuthClient`, `apps/example-expo/src/ember.ts:9`) | 1 each | follows the RN default (OQ2) |
| Older SDKs, `remoteAuth` satellites, any client with a query string | 1 each | 1 each (`no-grant`, `query`), unless a colo grant serves an older SDK on a custom domain |
| Older server (no Q12) with a new client | — | the grant sent on `/get-session` is ignored: 1 call, as today |

**Mixed versions.**

- A b5/b6 Worker with a Q12 DO: grants carry `b`, the old Worker keeps it (§1.2), and its `/get-session` goes to the DO as today.
- A Q12 Worker with a b6 DO: grants have no `b`, so `no-body`, one call, as today.
- A rollback in either direction: no herd beyond today's cost.

## 5. Costs

### 5.1 DO calls per `/get-session`

| Case | DO calls |
|---|---|
| Warm isolate, grant within `reconfirmAfter`, no slide due, `b` current | **0** |
| Cold isolate | 1 `signingKey` per isolate (paced), then 0 |
| An isolate idle longer than A | the refresh `/token` would make (colo first), then 0 (D-b20) |
| Reconfirmation or slide due (about once per session per day at the defaults) | 1, the DO renewal the session makes anyway (R: D-b22): it is counted in the reconfirmations, not here |
| No grant (a cold RN launch with the memory store, an older SDK, a first sign-in's tab), no `b`, `body-version`, a query string | 1, as today |

**Worker CPU per served `/get-session`** (estimate; the slice's local bench measures it) is `/token`'s Worker path plus the body:

- the bearer refresh as measured: 0.57–0.67 ms p50 (`docs/spikes/remote/auth-refresh.md`);
- opening `b` (inflate and AES-GCM over ≈ 1 KB, a few µs) and the JSON;
- creating `session_data`: +85 µs compact, +224 µs JWE on the laptop (b6's measure).

That gives ≈ 0.7–1.0 ms. It replaces t_gs = 3.14 ms of DO CPU plus the Worker's forwarding.

### 5.2 The knee with B1's numbers

Q2's budget (C: §21, the formula of "B1 as run") is:

`B(f) = 116 · t_r + 0.02 + f · (116 · t_gs + 11.6 · t_si + 1.2 · t_su + 116 · t_se)`

B1's 1M-user values are, in seconds of DO CPU:

| Term | Value |
|---|---|
| t_r | 0.00318 |
| t_si | 0.006854 (with the first grant) |
| t_su | 0.00836 (with the first grant) |
| t_se | 0.000321 |
| t_gs (DO path) | 0.00314 |
| One DO's capacity C | 0.614 CPU-s/s |

The base `116 · t_r + 0.02` is 0.389. The knee is where B(f) = C:

| `/get-session` | Per-f term | Knee: f where B(f) = C | B at f = 4 |
|---|---|---|---|
| On the DO (today) | 0.491 | **0.46** | 2.35 |
| In the Worker with a `consume` (D-46's wording; t_gs = 0.353 ms) | 0.168 | **1.34** | 1.06 |
| **In the Worker, no `consume` (this note, G6)** | 0.127 | **1.78** | 0.90 |

In §1's estimated unit (a budget of 1 DO-s/s, C: §1) the same levers read 1.4 → 3.8 → 4.8. B1's measured costs are 1.4–2.0× the estimates and C is 0.614, not 1, so every knee is lower. The order is the same: Q12 without a `consume` raises the N = 1 knee ≈ 3.9× over today and ≈ 1.3× over Q12 with one. Two caveats:

- **No f meets Q2's half budget.** C / 2 = 0.307 is below the base 0.389 at any f, as B1 found (D-64 chose (i) on it). Q12 does not change that verdict; it is the lever that helps at every N (C: §1).
- **The knee assumes every launch beyond the daily reconfirmation is served.** A share `s` of launches the Worker cannot serve (clients without a grant, mainly RN with the memory store) adds `s · 116 · t_gs = s · 0.364` per f. At s = 0.5 the knee falls to 0.73. This is why OQ2 matters.

### 5.3 Herds

| Event | Effect on `/get-session` |
|---|---|
| Deploy with no schema change | Exactly as `/token` (R: §6.3): each new isolate's key wait, no renewal. |
| **Deploy that changes the output schema** (a user or session column, a plugin with fields, `hiddenUserFields`) | Every session's first `/get-session` after it is `body-version`: one DO call, whose answer brings the new `b`. Peak DO load is today's `/get-session` load (as without Q12), decaying as sessions come back, held by admission; `/token` is unaffected. **Operator note** (docs, with R: §6.3's table): deploy schema changes off-peak. Spreading them over rollout turns, as `claimsVersion` does (R: D-b10), is a follow-up (§9). |
| A real gap (R: §6.3) | `/get-session` joins `/token`'s herd, held by the same admission. The DO's recovery (≈ 7.1 h at 10M, R: D-b14) counts renewals, and a `/get-session` renewal is one of them, so the time is unchanged. |
| `claimsVersion` bump, emergency rotation, mode off/on | As `/token`. |

### 5.4 Singleton guard (D16)

No new RPC and no new method on `AuthRpc`:

- the hot path makes **0** Auth calls;
- its waits make the existing `signingKey` and `invalidations` calls, paced, counted under `refreshKey`/`refreshFeed`;
- a fallback is one `handle`, counted under `refreshRenew` (R: §11 row 13).

`singletons.test.ts` gains a `getSession` scenario with exact counts (§6). `test/singleton-allowlist.ts` and D16's allowlist are unchanged; `lint:singletons` sees no new stub.

## 6. Tests and proof

| Kind | What |
|---|---|
| **Differential against Better Auth** (Node, real `betterAuth` with the DO SQLite adapter over `node:sqlite`, beside `refresh-bearer-differential.test.ts`) | The same request goes to Better Auth's `/get-session` (`?disableCookieCache=true`, the DO's view) and to the Worker path, with the grant the DO issued on the previous answer. Compared: the body byte for byte; the header set; the `session_data` content decoded, minus `updatedAt` and expiries; the JWT modulo `iat`/`exp`. **Shapes:** bearer; cookie; bearer plus cookies; compact and JWE; chunked `session_data` (a large user); cookie cache off, with and without a stale `session_data` sent (expired as `session.mjs:45-48`); `dont_remember`; a slide due (both sides end at Better Auth: the Worker's answer is the DO's); `updateAge: 0`; an expired session (`null`, the delete); session and user `additionalFields` with `returned: false`; `hiddenUserFields`; a plugin field on the session (`admin`'s `impersonatedBy`, `organization`'s `activeOrganizationId`). **Plugins:** `jwt`, `bearer`, `multi-session` (two sessions, a switch: `token-mismatch`), `last-login-method`, `anonymous`, `organization`, `admin` served with identical output; `customSession`, a plugin with a `/get-session` after-hook, `deferSessionRefresh`, `storeAccountCookie`, a function `cookieCache.version`, and a `customRules` key matching `/get-session` (exact, glob, function) each turn the path off. |
| **Worker path units** | Every reason of §2 in order, with `b` tampering (MAC), a `b` of another `sid`, another `bv`, one over the inflate cap; a query string; `POST`; admission shared with `/token` (one class-1 per `sid` per 10 s across both routes); a cold isolate (checks 1–2 first, then the key wait); `getSession: false`; G10 (a cookie `/token` without `session_data` served from `b`, still `cookie-cache-missing` without `b`). The DO side: `b` built from the `session_data` content and from the answer with the cookie cache off; `b` left out above 3,800 bytes; `bv` equal on both sides for the same config (the build and the DO compute it from one function). |
| **Model** (`packages/auth/test/refresh-model`) | The Worker's decision is shared with `/token`, so the conformance replay (b5) covers it. What is new is that the answer carries rows, so a facet `get-session` adds a ghost per session and user: the DO's row version and the time of each change. **I17 (body bound):** every Worker `/get-session` 200 at DO time `t` carries rows equal to the DO's at some time ≥ `t − B`, for the covered columns. Seeded bugs it must catch (gotcha 11): **38**, the Worker answers `/get-session` without check 8 (a body after a user write); **39**, `b` is not replaced on a DO renewal (the old rows after a write the renewal saw); **40**, a due slide is served (the ghost `expiresAt` passes the grant's `exp`). Each fails without its guard. |
| **Workerd e2e** (`examples/files-auth-jobs/test/singletons.test.ts`) | Scenario `getSession`, exact counts. Warm with a grant: `auth` 0. Cold: `signingKey` 1. Without a grant: `handle` 1. A launch shape: sign-in, idle past A, then `/get-session` with the grant, served (`invalidations` 1 when the colo copy is absent). With `getSession: false`: `handle` 1. A sign-out on another session: last Worker 200 within B (`feedMaxAge: "2s"`), then the DO's `null`. |
| **Local rates** (Miniflare, N = 1) | `/get-session` per second, Worker path and DO path, with a grant per session, beside b5's refresh numbers. Worker CPU per answer (bearer, cookie compact, cookie JWE). Results in this note's appendix when the slice lands. |
| **Remote proof** (waits for the account and the owner's go-ahead, PLAN §18) | B1's `gs` step with Q12 on, on an `ember-bench-*` deployment at N = 1 with 1k seeded users (≈ 12k rows) and the limiter on. 60/s for 10 min, each agent keeping its grant. **Expected:** DO CPU per served `/get-session` ≈ 0 (DO requests = first grants, key and feed reads); a sign-out phase as `auth-refresh.md` §12's (last 200 ≤ B). **Budget:** ≤ 100k Worker requests, ≈ 0 rows written by `/get-session`, ≈ $0.10. **Cap** $1. |

## 7. Slice

**One PR**, ≈ 1,050 non-test lines (tests, the model and docs excluded). Estimates are against the code each part touches:

| Part | Lines |
|---|---|
| DO: `b` and `bv` in `#grantFor` (`session_data` content or the answer, blank token, deflate, AES-GCM, size rule) | 140 |
| `grant.ts` (fields, `Kb`, open/seal of `b`) | 60 |
| Static settings: `getSession` (plugin and hook probe, limiter resolution with Better Auth's first-match rule, `deferSessionRefresh`, `storeAccountCookie`, `version`), `bv`, `sessionHidden`; the CLI's embedding and `ember deploy`'s print | 220 |
| Worker: route `/get-session` into the path, the decision shared with `/token` (`#refresh` split into a decision and two answers), the answer (body, headers, `session_data` creation, expiry with the cache off), G10 | 330 |
| Option `ember.refresh.getSession`, `assertEmberExtras`, counters (`getSessions`, `getSessionFallbacks` in `workerStats`), fallback reasons | 80 |
| RN client: the grant on `/get-session`; a persistent `GrantStore` helper (default per OQ2) | 90 |
| Examples: the grant on `/get-session`, kept beside the session token | 50 |
| contracts.md "Auth" (§3.1's freshness, §3.2's contract items, the hooks item), the release note, `auth-refresh.md`'s follow-up pointer, `auth-sharding.md` §1/§11.2/Q12 after OQ1 | docs |

Split only if review asks. RN and examples (≈ 140) can go first on their own: a grant sent on `/get-session` is ignored by today's server.

## 8. Owner questions

**OQ1. The limiter on `/get-session`.** D-46 and Q12 (C: §21) say Q12 keeps "the limiter's `consume`", and C: §1 counts one per launch (RC11: "dropping it would change behaviour"). There is none to keep:

- Ember exempts `/get-session`, `/token` and `/ok` by default (`RATE_LIMIT_EXEMPT_PATHS`, `packages/auth/src/options.ts:100-106`), appended after the app's own rules (`options.ts:116-118`).
- Better Auth takes the first `customRules` key that matches, and `false` skips the limiter (`BA:api/rate-limiter/index.mjs:262-277`).

This has been so since #287 (PR for #285, review round 1's R1). B1 found the same: "`/get-session` has no `consume` on `main`", and counted one anyway (C: Appendix B, "B1 as run", point 6).

- **Recommendation:** keep today's behaviour, which is no `consume`. The Worker path is used only while the exemption applies (G5, G6). An app that limits `/get-session` keeps the DO path and its `consume`.
- **Consequences:**
  - t_gs under Q12 is 0, and the knee with B1's numbers is f ≈ 1.78, not 1.34 (§5.2);
  - H6/U1 are settled: Worker-served `/get-session` continues during `enable`'s pause (§2);
  - C: §1's limiter row, its Q12 lever row and its "The limiter stays" paragraph, Q2's "t_gs the limiter's `consume` alone once Q12 is in", and §11.2 step 3's last sentence are corrected in the slice.
- **The other option:** add a `consume` to the Worker path. That is a behaviour change: `/get-session` becomes rate limited for the first time since #287, at a DO write per launch (≈ 5 rows, 0.353 ms, B1) and $ per launch. It is also a DO call on the hot path, which would make `/get-session` stop during the pause.

**OQ2. The RN client's default grant store.** R: §6.4 and §11 row 11 chose an in-memory default because "the launch's `/get-session` brings a grant". Under Q12 that launch is exactly what a grant would let the Worker serve, and a memory store never has one at launch. §5.2 shows the knee falls from 1.78 to 0.73 if half the launches come without a grant.

- **Recommendation:** default to a persistent store, AsyncStorage when the optional peer is installed, memory otherwise. Add an `asyncGrantStore()` helper, and use it in `apps/example-expo`.
- **Why the store need not be secure:** the grant is not a credential (it needs the session token, R: §2.1), and `b` is encrypted. What a persistent store keeps readable on the device is `p`, the claims the JWT already carries (email, name, org), next to the session token that SecureStore holds.
- **The other option:** keep memory by default and document the helper. RN launches then cost one DO call each, as today.

The Expo web build uses the same store, so `localStorage` holds the grant there, as it already holds the session token (`defaultTokenStore`, `packages/react-native/src/storage.ts:79-86`).

## 9. Follow-ups, not in this slice

- **Spreading a `bv` change** over rollout turns, as `claimsVersion` does (§5.3). Worth it only if schema deploys at scale prove to be a herd.
- **Serving `deferSessionRefresh` apps.** The Worker would answer the GET with `needsRefresh` computed from `b.s.expiresAt`; the POST stays at the DO.
- **App hooks.** An explicit `getSession: "hooks-checked"`, if a release shows apps decorating `/get-session` through `hooks.after`, instead of §1.5's contract item.
- **The lighter re-grant RPC** (R: §6.3). Still the lever for the 1-call cases of §5.1.
