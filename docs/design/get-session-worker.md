# `/get-session` served in the Worker (#217 Q12)

> **Status:** accepted 2026-12-08 (D-67), revision 2; built (appendix "Q12 as built"). Q12 of [`auth-sharding.md`](auth-sharding.md) §21: D-67 replaces D-46's "first", so Q12 is built in parallel with #217's c1, inside #250, as about one PR. It builds on the Worker refresh of [`auth-refresh.md`](auth-refresh.md) (slices b1–b6 merged; remote proof `docs/spikes/remote/auth-refresh.md`) and implements that note's follow-up "`/get-session` returning a grant and its `set-auth-jwt` from the Worker". Code is cited at `origin/main` 174f7b96. `BA:` is `better-auth@1.7.28/dist/`. `R:` is `auth-refresh.md`, `C:` is `auth-sharding.md`. Revision 2 answers review A and the bot threads (appendix).
>
> **Why a separate note.** `auth-refresh.md` is converged (D-b15: later rounds fix only reported defects) and has 1,000 lines of review history. Q12 adds one route, one grant field and one option over its machinery, and it is reviewed on its own. `auth-refresh.md` gains a pointer from its follow-up list; nothing in it is rewritten.

**Goal.** A signed-in client's `GET <basePath>/get-session` is answered by the Worker, with 0 Auth DO calls, when the client holds a grant: the same answer Better Auth would give, with the freshness bound B of the Worker refresh. `/get-session` is today a full DO renewal at every app launch and on every focus of a Better Auth browser client. B1 measured it at t_gs = 3.14 ms of DO CPU at 1M users (C: Appendix B, "B1 as run").

**What it buys** (§5.2). The daily DO renewal every session makes stays. Q12 removes the DO calls a session makes beyond it. At C §1's input of one launch per session per day it changes the N = 1 knee by ≈ 0. A client that reaches the DO L times a day today gains ≈ L×: 1.7× at L = 2 and 3.2× at L = 4. Browsers with focus and cross-tab refetches are the main beneficiaries. Q12 also takes the DO hop out of those answers' latency, and keeps `/get-session` served during `enable`'s pause.

## 0. Decisions this note makes

G = get-session. The owner decided OQ1 and OQ3 and approved G8's and G9's defaults (D-67, §8).

| # | Decision |
|---|---|
| G1 | **The Worker serves `GET /get-session` with no query string** through the same checks as `/token` (R: §2.3 checks 1–10), in the same module, on the same snapshot, keys and admission. A check that fails sends the request to the DO path, through admission, where Better Auth answers it exactly as today (§2). **A request the Worker can never serve** is one plain `handle` call with no admission, as every other route: a query string, a `POST`, or the path statically off (G5). |
| G2 | **The rows come from the grant.** The DO puts an optional field `b` in every grant it issues. `b` holds the `session` and `user` of the `session_data` it set in that answer, or, with the cookie cache off, the session Better Auth answered with. `session.token` is blanked. `b` also holds the session fields the body drops and the `session_data` version, deflated and encrypted under a fresh key derived from a new subkey `Kb` (§1.2). The Worker never reads the rows from anywhere else. A grant without a usable `b` is `no-body`: the DO path. |
| G3 | **The answer matches Better Auth's non-sliding answer**: the same JSON body, byte for byte, and the same headers (`cache-control`, `pragma`, `set-auth-jwt` and its `access-control-expose-headers`, `session_data` created fresh), plus the grant's own transport. A differential test against Better Auth holds every shape (§1.3, §6). |
| G4 | **No slide in the Worker.** A grant whose `slide` is due goes to the DO (`slide-due`), which slides as Better Auth does. A session is never served past the slide its grant records. That time is computed under the session config in force when the grant was issued. A deploy that slides sooner applies to each grant at its next DO renewal (§1.4). |
| G5 | **The Worker path is off for `/get-session`** (every `/get-session` one plain `handle` call, as today, logged once and printed by `ember deploy`) when the app's config can change the answer in a way the Worker cannot reproduce (§1.5). The conditions: `/get-session` in `disabledPaths`; `customSession` or any endpoint override; any plugin `before`/`after` hook matching `/get-session`, or any plugin `onRequest`/`onResponse`, outside an audited list; a plugin router middleware whose path matches `/get-session`; `deferSessionRefresh`; `account.storeAccountCookie`; a function `cookieCache.version`; Better Auth's rate limiter applying to `/get-session`; the app's own `hooks` unless the app opts in (G8). The `disabledPaths` gap exists for `/token` in merged code too; it is #358, fixed on its own. |
| G6 | **No limiter call** (D-67, OQ1). `/get-session` has been exempt from Better Auth's limiter since #287, so "no `consume`" is "no behaviour change". The Worker path is used only while that exemption applies (G5) and adds none. A Worker-served `/get-session` writes nothing in the DO, so it continues during `enable`'s pause (C: §11.2 step 3, H6/U1). |
| G7 | **Revocation and claims bounds are the refresh's.** The decision is the same function as `/token`'s, on the same effective point E. So a session that ended at DO time `c` gets no Worker 200 after `c + B` (B = A + S = 11 s by default). The JWT in `set-auth-jwt` follows R: §5's `iat` rule (§3). |
| G8 | **On by default within `"worker"` mode, except for apps with their own hooks** (approved, D-67). `ember.refresh.getSession?: boolean`, with three values: **unset** means on, unless the app configures `hooks.before` or `hooks.after`, in which case it is off; **`true`** turns it on even with hooks, and is the app's statement that its hooks need not run on `/get-session` answers the Worker serves; **`false`** turns it off. `ember deploy` prints which applies and why. With hooks, it names the hooks that will not run (§1.5, §4). |
| G9 | **Clients send the grant on `/get-session` too.** The memory default is approved (D-67). The RN client and the examples send `x-ember-grant` on `/get-session` as on `/token`. The RN client keeps its in-memory grant store by default and gains an opt-in `asyncGrantStore()`, whose privacy cost §4 states. This is revisited once cold-launch rates are measured (§5.2). |
| G10 | **`/token`'s `cookie-cache-missing` is served from `b` as well.** A cookie request whose `session_data` lapsed (the tab slept more than 300 s) gets it created from the grant's `b` instead of a DO call. This changes b6-15's rule. It uses the code G3 adds and can be dropped from the slice on its own (§1.6). |
| G11 | **An output-schema change rolls out like a `claimsVersion` bump.** The DO folds the output schema's hash `bv` into `cv` (D-b10), as b7 folds `cookieCache.version`. A routine change (a field added, or shown again) then renews each session at its turn, adding at most 150 renewals/s (D-b19), and the Worker serves the old shape until that turn. **A change that hides or removes a field applies at once** (`cvW = 0`): it is a privacy change, and D-b9's spreading yields to it. Turning Q12 on is no rollout (§1.2, §5.3). |

## 1. What the Worker serves

### 1.1 Requests

`RefreshPath.send` routes only `GET /token` to the Worker path today. Every other route, `/get-session` included, is one `handle` call (`packages/auth/src/refresh/worker-path.ts:223-226`). Q12 adds `GET /get-session` with an empty query string, matched exactly as `/token` is (no trailing slash). The route test runs first, before any check or wait.

- **Query strings go to the DO,** in one plain `handle` with no admission. `getSessionQuerySchema` coerces both parameters with `z.coerce.boolean()` (`BA:cookies/session-store.mjs:175-182`), so `?disableRefresh=false` means true. This covers the two callers that use one:
  - `remoteAuth` satellites, which ask `get-session?disableCookieCache=true` for an exact read of an opaque token (`packages/auth/src/remote.ts:61`). This is server-to-server traffic, many users behind one address. It never could take the Worker path, so it does not wait in the fallback queue.
  - a client asking `disableRefresh`.

  Better Auth's browser client sends no query (`BA:client/session-atom.mjs:67-71`), and neither do the RN client (`packages/react-native/src/auth.ts:460`) nor the examples.
- **`POST /get-session`** exists only with `deferSessionRefresh` (`BA:api/routes/session.mjs:37-39`). It is one plain `handle`, as today.
- **Bearer and cookie requests** are told apart by R: §2.3 check 1, unchanged (`worker-path.ts:355-397`):
  - A bearer that verifies makes a bearer request.
  - Otherwise the signed session cookie, under its exact name, makes a cookie request.
  - An api-key header, or an app with a `customAPIKeyGetter`, is `api-key` (R8 below, §3.6).
- **`dont_remember`** is read from the request's cookies whatever the transport, as Better Auth reads it (`session.mjs:53,172-179`) and as b6 already does for `/token` (`worker-path.ts:387`).

The table lists what each request needs and what serves it.

| Request | Grant from | Rows from | `session_data` in the answer |
|---|---|---|---|
| Bearer (RN `EmberAuthClient`, the examples), with or without cookies | `x-ember-grant`, else the colo grant `Kc(token)` (custom domain only) | `b` | created from `b` when the request carries the session cookie and the cookie cache is on, as Better Auth's DB path sets it; else none (D-b18) |
| Cookie (a browser with Better Auth's client, `@better-auth/expo`) | the grant cookie, else the colo grant | `b` | created from `b` (cookie cache on), whether or not the request carried one |
| Either, carrying a valid `dont_remember` cookie | as above | `b` | none: Better Auth returns before `setCookieCache` and before any slide (`session.mjs:172-179`) |

The rows never come from a `session_data` the request carries. That cookie lapses after `cookieCacheMaxAge` (300 s), which is exactly the idle period before an app launch, so it would leave out the launches Q12 is for (§5). `b` is in the grant, which the client keeps as long as the session. So the carried `session_data` is neither decoded nor checked on `/get-session`. The answer overwrites it with content the grant authenticates, as Better Auth's DB path overwrites it with the row (`session.mjs:224`).

### 1.2 The body field `b` and the body version `bv`

**Issuing (the DO).** `#handleRefresh` already builds the grant on a 200 of `/token` and of `/get-session` with `set-auth-jwt` (`packages/auth/src/worker.ts:1001-1004`). It already decodes the `session_data` the answer set, to compute `cd` (`packages/auth/src/refresh/issue.ts:108-120`, `worker.ts:1264`). Q12 adds two fields to the grant payload (`packages/auth/src/refresh/grant.ts:8-35`): `b`, and `bk`, a copy of `b`'s `k` in the clear (no rows), so the Worker can decide `no-body` before any wait and decrypt only on a pass (§2).

`b` = base64url of `salt ‖ AES-256-GCM(Kb', nonce = 0¹², deflate-raw(JSON.stringify({ k, s, u, h, v })), AAD)`, where `salt` is 16 random bytes and `Kb' = HKDF-SHA256(Kb, salt, "ember/refresh-body/v1")`. The parts:

| Part | Meaning |
|---|---|
| `k` | `"cc"` when the answer set `session_data`: `s` and `u` are its content's `session` and `user`, as `setCookieCache` filtered them (`BA:cookies/index.mjs:76-94`). `"out"` when it set none (the cookie cache off, or a `dont_remember` request, `session.mjs:172-179`): `s` and `u` are the session Better Auth answered with. On `/token` that is `ctx.context.session`, which `getSessionFromCtx` fills with `/get-session`'s own output (`session.mjs:249-278`). On `/get-session` it is the answer itself (`packages/auth/src/options.ts:227-237`). In both, `s.token` is `""`, which keeps its key position. |
| `h` | for `k = "cc"`: the session fields in `s` that the body drops. `setCookieCache` filters the session only by `session.additionalFields`' `returned: false` (`BA:cookies/index.mjs:78`). The body uses `parseSessionOutput`, which also drops a plugin's `returned: false` session fields (`BA:db/schema.mjs:6-22,53-56`). `[]` for `"out"`. |
| `v` | for `k = "cc"`: the `version` of the `session_data` content the DO set. `cd`'s digest covers it (`packages/auth/src/refresh/cookie.ts:131`), so the `session_data` the Worker creates from `b` digests to the grant's `cd` whatever the current config (§1.3). |
| AAD | `"eb1." + sid + "." + th`. `eb1` is the body's own domain tag ("ember body, version 1"), distinct by design from the grant's `eg1`. It binds the ciphertext to the session and token the grant names. The keys are already separate; the tag keeps the two formats from being read as each other if a future format shares a key. |

The key, the size and the transport:

- **`Kb`** = HKDF-SHA256(`Kr`, `"ember"`, `"ember/refresh-body/v1/" + project`), derived beside `Kg`, `Kc` and `Kf` (R: §2.1), once per isolate per `kid`.
- **One key per `b`.** `Kr` lives until an emergency rotation (D-b6), and the DO encrypts a `b` at every issuance: ≈ 150–400/s at the #217 target. Random 96-bit nonces under one key would reach NIST SP 800-38D's 2³² invocations in months. A nonce collision would leak the XOR of two users' rows to whoever holds both grants. The per-`b` key `Kb'` has no nonce budget to track: each key encrypts once, so the fixed nonce is safe. The cost is one HKDF per seal and per open, tens of µs in WebCrypto.
- **Size.** `b` is left out when the grant with it would exceed 3,800 bytes: a `b` never costs the grant its cookie (R: §2.4).
- **Older Workers keep `b`.** The payload check accepts extra fields (`grant.ts:73-91`), and a Worker refresh copies them (`{ ...g, seq: E.head, at: E.at, iat }`, `worker-path.ts:540`). So a b5/b6 Worker carries `b` through `/token` refreshes unchanged.
- **Session and user rows change only with a feed row.** A Worker refresh never changes `b`. The feed proves the rows behind it unchanged up to E (§3.2).

**Why encrypted.** The grant is not encrypted (R: §2.1) because it holds only the JWT's claims. `b` adds the whole session and user rows: `ipAddress`, `userAgent`, `image`, the app's columns. These would otherwise sit readable:

- in the grant cookie, which persists until the session expires;
- in an RN grant store;
- in `caches.default` (the colo grant).

Better Auth's default compact `session_data` holds the same rows unencrypted, but only for 300 s. The grant's MAC already authenticates `b`, so the encryption is for confidentiality at rest. A key-committing AEAD is not needed for the same reason: only `Kb` holders produce or accept `b`.

**`ember.hiddenUserFields`** does not change Better Auth's output: `/get-session` and `session_data` return those fields today, and Ember keeps them only out of replicas and the profile sync. So they are in `b` too, encrypted, for the grant's lifetime: in the grant cookie, RN stores and `caches.default`. Better Auth's `session_data` holds them readable for 300 s. The Worker does not filter them, which would break G3. The release note states it.

**The body version `bv`** (G11) is the first 16 bytes of SHA-256 of the output schema, as JSON `[sessionFields, userFields, sessionHidden, sessionCcHidden, userHidden]`:

- the field names Better Auth outputs, in order (`getFields(options, model, "output")`, `BA:db/schema.mjs:6-22`), which include the `returned: false` ones;
- the names each output drops:
  - `sessionHidden`, `userHidden`: every `returned: false` field of the model, as `parseSessionOutput`/`parseUserOutput` drop them (`@better-auth/core/dist/utils/db.mjs:6-13`);
  - `sessionCcHidden`: `session.additionalFields`' `returned: false` ones, as `setCookieCache` drops them.

Flipping `returned` on any field changes `bv`, for the user as for the session. The DO computes `bv` from its Better Auth context and appends it to the claims version it records: `cv = <claimsVersion>[:<cookieCacheVersion>]~b<bv>` (`claimsVersionOf`, `packages/auth/src/refresh/options.ts:145-159`). A change is then a `claimsVersion` bump, recorded at boot by `recordClaimsVersion` (`packages/auth/src/refresh/feed.ts:426-463`), with three rules:

- **A routine change** (a field added, or a `returned: false` removed) takes `claimsRollout`'s window: `"auto"` gives `W = n / 150 s⁻¹` (D-b19). A grant on the previous `cv` passes check 7 until its turn (`worker-path.ts:907-914`), and the Worker serves its `b` in the old shape until then. This is the fidelity exception `claimsVersion` already has for claims.
- **A hide or a removal** applies at once. The DO records the visible names (each list minus its hidden names) beside the record. When any old visible name is missing from the new lists, the bump takes `cvW = 0`. Every grant on the old `cv` then fails check 7 at once, and its session's next request takes the DO path. That herd is admitted (D-b11) but not spread: a field the app stopped exposing must not be served for the length of a rollout. The DO logs the hidden or removed names and the herd at boot, as it logs a rollout.
- **Turning Q12 on is no rollout.** When the stored record's `cv` is the new one without its `~b` suffix (a pre-Q12 DO), the DO records the new `cv` with `cvW: null`, as `"auto"` does past its live-count limit. Old grants then pass check 7 until their own reconfirmation, at the steady rate, and they have no `b` anyway (`no-body`).

The Worker never compares `bv`. The grant's `cv` is the check, and `h` and `v` make each `b` self-describing in the shape it was issued in. `bv` cannot see a change to a field's `transform.output` or to a plugin's output code. That is a contract item, as D-b10 has for `claims` code: bump `claimsVersion` when such a change must reach `/get-session` answers before `reconfirmAfter`.

**Size.** Ember's default schema has:

- a session of 9 columns, ≈ 450 bytes of JSON with a browser `userAgent`;
- a user of 7 columns, ≈ 300 bytes.

Deflated (≈ 2×) and encrypted, `b` adds ≈ 0.5–0.7 KB to the payload, ≈ 0.7–1 KB after the grant's own base64url. A grant grows from ≈ 575 bytes to ≈ 1.3–1.6 KB. An app with large user rows (a long `image` data URL, many columns) goes past 3,800 bytes. Its grants then carry no `b`, and its `/get-session` stays a DO call (`no-body`), counted. These are estimates; the slice measures them on the examples' schemas.

### 1.3 The answer

On a pass, the Worker answers what Better Auth's DB path answers for a session that does not slide (`session.mjs:155-157,167,180-185,224-230`):

- **Status** 200.
- **Body.** `JSON.stringify({ session, user })`:
  - `session` is `b.s` with `token` set to the request's token, minus the fields in `b.h`;
  - `user` is `b.u`.

  The order of keys is the decoded JSON's, which is Better Auth's (`filterOutputFields` keeps insertion order, `@better-auth/core/dist/utils/db.mjs:6-13`). Dates are the ISO strings `JSON.stringify` makes of Better Auth's `Date`s. Before answering, the Worker checks `b.s.id = g.sid` and `b.s.userId = b.u.id = g.sub` (check 4 has already checked `hash16(token) = g.th`). A mismatch is `no-body`.
- **`cache-control: no-store`, `pragma: no-cache`** (`session.mjs:34-35`).
- **`set-auth-jwt`** with the JWT minted from `g.p` (R: §4.4, the same minter as `/token`), and **`access-control-expose-headers: set-auth-jwt`**. The JWT plugin's after-hook sets both (`BA:plugins/jwt/index.mjs:193-206`). Ember adds `jwt()` itself and an app cannot configure it (`options.ts:278,297`), so `disableSettingJwtHeader` is never set.
  - **The claims are the issuing route's.** `g.p` was computed by the DO answer that issued the grant. Better Auth's `/get-session` signs from `ctx.context.session`, the raw `findSession` row with its `returned: false` fields (`session.mjs:167`). Its `/token` signs from `getSessionFromCtx`'s parsed output. An app `claims` that reads a `returned: false` field therefore gives different claims depending on the route that issued the grant. This is already so for `/token`'s Worker answers. D-b4's contract item grows by one line: `claims` reads no `returned: false` field, or the app accepts the difference.
- **`set-cookie: session_data`** (and its chunks) when the cookie cache is on and the request carries no `dont_remember`:
  - **Source.** It is created only from a `b` with `k = "cc"`. An `"out"` body lacks the session fields `setCookieCache` keeps, so a request that needs `session_data` with such a `b` is `no-body`. A bearer request with no session cookie gets none, as on `/token` (D-b18), although Better Auth sets one for it.
  - **Content.** `{ session: b.s with the token, user: b.u, updatedAt: now, version: b.v }`. This is the content the DO set with this grant, so its digest is the grant's `cd`, and a later `/token` re-issues it (b6-14).
  - **Encoding.** It uses the static strategy and the static `maxAge`, through b6's encoder (`reissueSessionData`, `worker-path.ts:545`), so its chunking expires the request's surplus chunks (b6-17).
  - **During a `cookieCache.version` change**, a grant whose turn has not come creates content with the old `v`. Better Auth's reader expires a `session_data` of another version and reads the database (`session.mjs:57-77`), as b6 does with the `session_data` it re-issues on `/token` in the same window (b6-21). A function `version` turns the path off (G5).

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
- the header set, with the same names and multiplicity. The one exception is the difference D-b18 already accepts for `/token`: a bearer request with no session cookie gets no `session_data` from the Worker;
- the `session_data` content decoded, minus `updatedAt` and the expiries, which are times;
- the JWT's header and payload modulo `iat`/`exp`, as b1's minter differential does, for a grant issued by the same route. A grant issued by the other route differs only in what reads a `returned: false` field (above).

### 1.4 Sliding and expiry

The grant's `slide` is when Better Auth next slides the session on a GET: `expiresAt − expiresIn + updateAge` (R: §2.2 step 4). It is 0 for a session Better Auth never slides on a GET, such as `dontRememberMe` or `disableSessionRefresh` (`session.mjs:172-185`). R: §2.3 check 5 sends a due slide to the DO (`slide-due`). The DO answers through Better Auth, which slides (`session.mjs:200-222`), and returns a new grant with the slid `exp`, `slide` and `b`.

- **Bound.** A slide is late by no more than one request: the first `/get-session` or `/token` at or after the due time (minus S) reaches the DO. With `updateAge: 0` every request is due, so every `/get-session` takes the DO path: today's cost, no gain.
- **Config at issuance.** `slide` is computed from `expiresIn`, `updateAge` and `disableSessionRefresh` as the DO had them when it issued the grant. A deploy that lowers `updateAge`, or turns `disableSessionRefresh` off, leaves older grants due later than Better Auth's new rule, until each grant's next DO renewal (≤ `reconfirmAfter`). The session never outlives the grant's `exp`, so this is a delay of the slide, not an extension of the session.
- **An expired session** fails check 5 (`expired`). Better Auth deletes it and answers `null` (`session.mjs:156-166`). The Worker never answers `null` itself.
- **A slide made elsewhere.** Another DO endpoint can slide the session through `getSessionFromCtx`, which writes no feed row (R: D-b4). The grant's `exp`, `slide` and `b.s.expiresAt`/`updatedAt` then lag by at most one slide. They lag behind the truth, never ahead of it. So the Worker meets the old `slide` time first, and the DO refreshes all three. Better Auth's own cookie-cache answer has the same lag (`session.mjs:57-153`).

### 1.5 Conditions that turn the path off

The static settings carry `getSession: { on: boolean; why?: string; hooks?: string[] }`, computed at build where Better Auth is importable. This is how the api-key headers are read today (`packages/auth/src/settings.ts:111-116`). When the field is absent, or `on` is false, every `/get-session` takes one plain `handle` call with no admission, as today. The Worker logs `why` once per isolate, and `ember deploy` prints the state and `why` for every deploy in `"worker"` mode.

| Condition | Why | Source |
|---|---|---|
| `ember.refresh.getSession: false`, or the mode is not `"worker"` | the app's choice (§4) | — |
| `/get-session` in `disabledPaths`, compared as Better Auth normalizes the path | Better Auth answers 404 before anything else runs; the Worker would serve the rows. #358 is the same gap for `/token` | `BA:api/index.mjs:168-171` |
| A plugin endpoint at `/get-session` (`customSession`) | it answers whatever the app's function returns | `BA:plugins/custom-session/index.mjs:21-46` |
| A plugin `before`/`after` hook whose matcher accepts `{ path: "/get-session" }`, outside the audited list | it can change the answer | probed like `apiKeyHeadersOf` (`settings.ts:111-116`) |
| A plugin `onRequest` or `onResponse`, outside the audited list | they run for every path and can answer or replace the request or the answer | `BA:api/index.mjs:168-191` |
| A plugin router middleware (`plugin.middlewares`) whose path matches `/get-session` | it runs before the endpoint | `BA:api/index.mjs:94-114,160-165` |
| The app's own `hooks.before`/`hooks.after`, unless `getSession: true` | they run for every path, so a probe cannot tell what they do on `/get-session` (below) | `BA:api/dispatch.mjs` |
| `session.deferSessionRefresh` | GETs answer `needsRefresh`, and slides move to `POST` | `session.mjs:37-39,190-199` |
| `account.storeAccountCookie` | `setCookieCache` re-sets `account_data`, which the Worker cannot (b6: re-set only by DO answers). Better Auth turns it on only without a database | `BA:cookies/index.mjs:116-126`, `BA:context/create-context.mjs:55` |
| A function `cookieCache.version` (cookie cache on) | the version of the `session_data` to set is computed per session (b6-21) | `BA:cookies/index.mjs:80-88` |
| The rate limiter applies to `/get-session` | a `consume` is a DO write per request (G6, D-67). The probe resolves Better Auth's first-match `customRules` on the app's raw rules, and treats a function rule as applying | `BA:api/rate-limiter/index.mjs:237-290` |

`cookieCache.strategy: "jwt"` needs no row: Ember refuses it in `"worker"` mode (`options.ts:319-321`).

**Audited hooks and plugins.** Each matches every path, or runs for every request, and is inert on a non-sliding `GET /get-session` or reproduced by the Worker:

| Plugin | Surface | Why it is inert or reproduced |
|---|---|---|
| `jwt` | after-hook | reproduced (§1.3) |
| `bearer` | before- and after-hook | the before-hook is check 1; the after-hook acts only on a session cookie in the answer (`BA:plugins/bearer/index.mjs:23-67`) |
| `multi-session` | after-hook | acts only with `ctx.context.newSession`, which sign-ins set (`BA:plugins/multi-session/index.mjs:161-190`) |
| `one-time-token` | after-hook, `matcher: () => true` | acts only with `ctx.context.newSession` (`BA:plugins/one-time-token/index.mjs:89-97`) |
| `last-login-method` | after-hook | acts only when the answer sets the session cookie (`BA:plugins/last-login-method/index.mjs:61-72`) |
| `api-key` | before-hook | answers a synthetic session for an api-key header (`@better-auth/api-key/dist/index.mjs:2466-2482`), which check 1 sends to the DO (`api-key`) |
| `expo` | `onRequest` | copies `expo-origin` into `origin` and nothing else (`@better-auth/expo/dist/index.js:76-92`); the origin check skips GET (`BA:api/middlewares/origin-check.mjs:43-44`) |
| `captcha` | `onRequest` | acts only on its resolved `endpoints` (`BA:plugins/captcha/index.mjs:23-29`), by default sign-up, sign-in and password reset (`BA:plugins/captcha/constants.mjs:9-13`). The probe resolves the list as the plugin does (exact or wildcard): one matching `/get-session` turns the path off |
| Ember's `ember-session`, `ember-profile-sync`, `ember-rate-limit-windows` | hooks | Ember's own (`options.ts:137-160,193-205`) |

Better Auth's other plugins have path-specific matchers (`anonymous`, `two-factor`, `username`, `email-otp`, `phone-number`, `oauth-proxy`, `oauth-popup`, `admin` on `/list-sessions`), so the probe passes them without a list entry. The differential (§6) runs each audited plugin, and those, with and without the plugin. A Better Auth upgrade that gives one of them a `/get-session` effect then fails CI.

**The app's own `hooks.before`/`hooks.after`** run for every path (`BA:api/dispatch.mjs`, `matcher: () => true`). `/get-session` is where apps decorate the session for the UI, or gate it: an `after` hook that edits `ctx.context.returned`, or a `before` hook that throws for a tenant suspended in another table. The Worker would skip both. So an app with hooks gets the Worker path only through `getSession: true` (G8). `ember deploy` prints, in that case, that the hooks run only on DO answers of `/get-session`, as R: §2.6 has them for `/token`. Without the opt-in it prints that the path is off because of the hooks, and how to turn it on.

### 1.6 `cookie-cache-missing` on `/token` (G10)

b6-15 sends a cookie request that carries no `session_data` while the cookie cache is on to the DO once (`cookie-cache-missing`, `worker-path.ts:384-396`), because "the Worker cannot rebuild it": the grant held claims, not rows (R: §2.4). With `b` it can. b6-15 decides `cookie-cache-missing` in check 1, before the grant is read. Under G10 the decision moves to just after check 4, when the grant has been read and authenticated:

- **Grant with a `k = "cc"` `b`.** The request goes on through checks 5–10. The Worker's answer creates `session_data` from `b`, as in §1.3.
- **Otherwise** (no `b`, or `k = "out"`). The request is `cookie-cache-missing`, as before. It now takes admission class 1, keyed by the grant's `sid`, as every reason decided after check 4 does (§2).

This applies to cookie requests and to bearer requests that carry the session cookie (b6-15's two cases).

This is the first `/token` of a browser tab woken after 300 s, the same launch case as `/get-session`'s. Without it, a browser launch whose `/token` races ahead of `/get-session` would still cost one DO call. Everything else in b6-14/b6-15 (a `cd` mismatch, a function `version`, `dont_remember`) is unchanged.

## 2. Every condition that sends `/get-session` to the DO

D-b20 and gotcha 10 hold: a request the Worker cannot serve costs the DO exactly one call. The only reads before it are the paced, single-flight ones `/token` already makes (b5-9, b5-18, b5-20, b6-6): a cold isolate's key fetch, a stale snapshot's refresh, a fill. `/get-session` adds no read of its own: no colo body entry, no session lookup.

**Never servable, decided before the path: one plain `handle` call, no admission,** as today and as every other route. These are a query string (`query`), a `POST`, and the path statically off (§1.5). None of them was ever a Worker answer, so none of them is part of a herd the Worker path creates; D-b11's reason for admission does not cover them. They are counted.

**Per request, decided in the path: one `handle` call through admission** (R: §2.3), each counted. The class follows `/token`'s rule. A reason decided before the grant is authenticated (checks 1–2) is class 2. A reason decided after check 4 is class 1, keyed by the grant's `sid`, and shares `/token`'s one-per-10-s map.

| Reason | Where it is decided |
|---|---|
| every reason of R: §2.3 checks 1–10 (`client-fresh`, `api-key`, `no-token`, `no-grant`, `bad-grant`, `token-mismatch`, `expired`, `slide-due`, `reconfirm`, `feed-stale`, `feed-epoch`, `feed-floor`, `spilled`, `claims-version`, `invalidated`, `iat-behind`, `no-key`, `no-issuer`, `do-disabled`, `error`) | as for `/token`. Not `cookie-cache` or `cookie-cache-missing`: `/get-session` never reads the carried `session_data` |
| `no-body` (new), structural | right after check 4, before the key, feed and fill waits: the grant has no `b`, or its `b` is `k = "out"` on a request that needs `session_data`. Both are readable then from the MACed payload: `b`'s presence and `bk`, the clear copy of its `k` (§1.2) |
| `no-body` (new), on open | after check 10, the only time `b` is decrypted: `b` does not decrypt, inflate (capped at 64 KiB) or parse, or its ids do not match the grant (§1.3). This is never expected, since the grant's MAC covers `b` |

A `bv` change is no reason of its own: it is a `claims-version` (G11).

**Why admission for the rest.** D-b11: every DO fallback of the Worker path goes through admission, whatever its reason. A real gap would otherwise send every launch's `/get-session` to the DO at once, beside the held `/token`s. A held `/get-session` waits up to 10 s plus jitter, as a `/token` does. The DO path answers it exactly as today, and no new status exists (D-b13).

**During `enable`'s pause** (C: §11.2 step 3):

- A Worker-served `/get-session` calls no DO, so it continues.
- A DO-path one is a read when nothing is due: the limiter is exempt, the session read and JWT signing write nothing, and the grant is built in memory.
- It writes when a slide is due (c7 skips the slide, as C already says) or when it deletes an expired session (`session.mjs:163`). c7's allowlist must treat that delete like the slide. This is noted for #332.

## 3. Security

### 3.1 Revocation

The Worker answers `/get-session` only after the decision `/token` makes, the same code on the same inputs:

- checks 3–10 on the grant and snapshot P;
- the effective point E;
- the re-read of `now − P.at ≤ A` and `now − E.at ≤ A` after the last await (b5-19).

R: §3.5's proof uses only that decision, not what the answer carries. So for a session-end or claim-column commit at DO time `c`, the last Worker 200 carrying that session's rows is at DO time ≤ `c + B`, with B = A + S = 11 s by default. After that the request reaches the DO, where Better Auth answers `null` and expires the session cookies (`session.mjs:156-166`).

The JWT in `set-auth-jwt` has `iat' = floor((E.at − S)/1000)` (R: §5). So a shard that recorded the session-end hook's `revokeSockets` refuses it, for the reasons R: §5 steps 2–5 give.

**The `session_data` window.** G3 and G10 *create* a `session_data`, where b6 only re-issued one. A `session_data` created up to `c + B` is honoured by readers of the cookie cache for its `maxAge`, so a reader that trusts it sees the session until `c + B + cookieCacheMaxAge` (300 s by default). b6 states this window for `/token`'s re-issue; Q12 extends it to the cookies it creates.

**What changes for apps.** Today `/get-session` is an exact read: the DO reads the row on every call (`strictSessionRequest`, `options.ts:171-176`). In `worker` mode it becomes as fresh as a Worker refresh. A session signed out on another device keeps getting 200s from `/get-session` for up to B. The client's own sign-out is immediate:

- `/sign-out` expires the session cookie and the grant cookie (`worker-path.ts:265`);
- the RN client drops its grant at sign-out (`setSession`, `packages/react-native/src/auth.ts`);
- the DO's reset header deletes the colo grant (b6-22).

contracts.md "Auth" states it with `/token`'s bound. `getSession: false` keeps the exact read (§4).

### 3.2 Claims and rows drift

| Part of the answer | Fresh to | Why |
|---|---|---|
| JWT claims (`set-auth-jwt`) | B, or `reconfirmAfter` for what the triggers do not cover, or the `claimsVersion` rollout | `/token`'s rules, unchanged (R: §2.6, D-b4, D-b10) |
| `session`/`user` columns the feed triggers cover (all but those below) | B | a write to one is an `s:`/`u:` row, so check 8 fails (`invalidated`) |
| `ignoreColumns` | `reconfirmAfter` (24 h) | they write no row (R: §2.6). b6-23 accepted this for `session_data`, which UIs rarely read; `/get-session`'s body is what `useSession` and the RN client render. The release note says so, and `ember deploy` prints the ignored columns for an app with Q12 on. D-b4's contract grows: an ignored column is one nothing reads from `/get-session`'s answer, or the app accepts that staleness |
| `session.expiresAt`/`updatedAt` | one slide made by another endpoint (§1.4); never ahead of the truth | slides write no row (R: D-b4) |
| `user.updatedAt` | a no-op user write | writes no row (b2's matrix) |
| The output schema: a field added, a plugin with fields, `returned` flipped | the `claimsVersion` rollout (≤ W, then B) | `bv` is in `cv` (G11) |
| A field hidden or removed | B | the bump takes `cvW = 0` (G11) |
| A field's `transform.output`, a plugin's output code | `reconfirmAfter`, or a `claimsVersion` bump | not hashable: a contract item (§1.2) |
| `cookieCache.version` | as b6-21 | it folds into `cv` (b7); the created `session_data` carries `b.v` (§1.3) |

### 3.3 The colo tier

The colo grant is the only colo entry `/get-session` reads. It is MACed under `Kg`, with `b` inside the MAC and encrypted under a key derived from `Kb`:

- **Planted or stale entries.** An entry planted by another Worker on the zone, by another project or by another Auth object (another `Kr`) does not open: `no-grant` (b6-7). An authentic entry of another session is `token-mismatch`. An old entry of this session is refused by the feed (checks 7–8), exactly as for `/token`.
- **Page copies.** These are MACed and checked as for `/token` (b6-9).
- **No new entry kind.** `/get-session` puts none (no body cache). Its DO answers put a colo grant by b6-4's rule, which Q12 extends from `/token` to `/get-session`: a DO answer to a request that sent no grant. An older SDK's next launch in that colo then finds one.
- **No readable rows in the cache.** `caches.default` holds `b` only encrypted.

### 3.4 `dont_remember` (gotcha 15)

- **No `session_data`.** For a request carrying a valid `dont_remember` cookie, Better Auth's `/get-session` sets none (`session.mjs:172-179`), and neither does the Worker, whatever the transport.
- **Browser-session grant cookie.** The grant cookie is a browser-session cookie, with no `Max-Age` (b6-16, `worker-path.ts:326-341`), on Worker answers and on DO answers alike.
- **`b` dies with the browser session.** `b` lives in that cookie and is encrypted, so the rows persist neither on disk past the browser session nor readably anywhere.
- **No slide.** `slide` is 0 for such a session (R: §2.2 step 4), as Better Auth never slides it on a GET.

### 3.5 Cold isolates (gotcha 14)

A cold isolate serves `/get-session` after the same single-flight key wait as `/token` (≤ 500 ms, one `signingKey` call, paced, b5-20). The key answer is a snapshot by itself (R: §4.1). `Kb` comes from the grant key in that same answer, so every isolate that can check a grant can open its `b`. Q12 adds no cache invalidation:

- a reset deletes the colo grant by the `Kc(token)` the DO names (b6-22), whatever the route;
- there is no body entry to delete.

### 3.6 API keys and synthetic sessions (R8)

The api-key plugin answers `/get-session` with a synthetic session built from the key (`@better-auth/api-key/dist/index.mjs:2466-2482`). The Worker never serves it, for two reasons:

- **Check 1.** It sends any request carrying one of the plugin's headers to the DO (`api-key`), and every request when a `customAPIKeyGetter` exists (`worker-path.ts:364-368`).
- **R8.** No grant exists for a synthetic session. The DO issues one only for an `(id, token)` that is a row of `session`, checked by SQL as the answer leaves (R: §2.2 steps 3 and 6). So even a request the header check missed has no grant to match its token (`no-grant` or `token-mismatch`).

### 3.7 Cross-tenant and cross-host

| Key | Scoped by |
|---|---|
| `Kg`, `Kc`, `Kf`, `Kb` (and each `Kb'`) | HKDF with the project in `info`, over a `Kr` that is random per Auth object (R: §2.1, D-b6) |
| Colo keys | `<project>/<binding>/<instance>` and the static issuer's host, never the request's (b6-3) |

So a grant, a page or a `b` of another app, environment or Auth object never opens. Every hostname of one app shares one Auth object and one answer: Better Auth's own answer does not depend on the request's host, and the Worker resolves cookie names and attributes from the static issuer (b6-1).

`th` binds the grant to the token Better Auth would use, by its own precedence. A multi-session browser that switched sessions sends another session cookie, and gets `token-mismatch` until its grant follows (R: §6.1).

## 4. Compatibility and opt-in

**Setting.** `ember.refresh.getSession?: boolean`, meaningful only in `"worker"` mode (refused by `assertEmberExtras` otherwise). It is embedded in the static settings with G5's checks.

| Value | App without `hooks` | App with `hooks.before`/`hooks.after` |
|---|---|---|
| unset | on | **off**; `ember deploy` prints why and how to opt in |
| `true` | on | on; `ember deploy` prints that the hooks run only on DO answers of `/get-session` |
| `false` | off | off |

Why on by default for apps without hooks:

- `mode: "worker"` is already the app's acceptance of B-bounded session answers for `/token`, and of `session_data` re-issued from the grant (R: D-b2, §2.6, b6). `/get-session` adds the same trade for the same session.
- A second switch would leave D-46's lever (§5) to apps that find it.
- Apps already in `"worker"` mode without hooks get Q12 on upgrade. The release note says so, with its effects:
  - B-bounded `/get-session`;
  - `ignoreColumns` and `hiddenUserFields` (§1.2, §3.2);
  - `getSession: false` for an app whose UI must see another device's sign-out at once.

Why off by default for apps with hooks: a hook that gates `/get-session` would be bypassed silently. Turning the path on is a statement only the app can make (§1.5).

**Clients** (none breaks; each gains only when it sends a grant):

| Client | Today (b6) | With Q12 |
|---|---|---|
| Browser with Better Auth's client (cookies): launch, focus, cross-tab refetch (`BA:client/session-refresh.mjs:13,33-38`) | 1 DO call each | 0 while the grant cookie holds a grant within `reconfirmAfter` and before its slide. The launch also creates `session_data` (and G10 serves its `/token`) |
| `@better-auth/expo` (a cookie client that stores Ember's prefixed cookies, R: §6.4) | 1 each | as a browser |
| RN `EmberAuthClient`, default memory store | 1 each (it sends the grant on `/token` only, `auth.ts:292`; the launch's `/get-session` brings one, `auth.ts:333`) | sends `x-ember-grant` on `/get-session` too (G9). A cold launch has no grant (`auth.ts:93-100,191`): 1 call, as today. Calls in a running app: 0 |
| RN `EmberAuthClient` with `grantStore: asyncGrantStore()` | as above | cold launches 0 too |
| The examples' web clients (`examples/files-auth-jobs/web/src/auth.ts:53-73`, `examples/e2ee/web/src/auth.ts`) | 1 each | send the grant on `/get-session`, kept in the same storage as the session token, so a page load is served |
| `apps/example-expo` (`createEmberAuthClient`, `apps/example-expo/src/ember.ts:9`) | 1 each | the RN default |
| Older SDKs, `remoteAuth` satellites, any client with a query string | 1 each | 1 each (`no-grant`, `query`), unless a colo grant serves an older SDK on a custom domain |
| Older server (no Q12) with a new client | — | the grant sent on `/get-session` is ignored: 1 call, as today |

**The RN grant store (G9).** R: §6.4 and §11 row 11 chose an in-memory default. It stays the default; `asyncGrantStore()` (AsyncStorage, the optional peer) is opt-in. A persisted grant is not a credential: without the session token, check 4 (`th`) refuses it, and `b` is opaque without `Kb`. What it keeps readable at rest is new, though:

- **Contents:** `p`, every claim the app's `ember.claims` returns (email, name, roles, plan, tenant ids), plus `sid`, `sub` and the session's timing (`iat`, `at`, `conf`, `exp`, `slide`).
- **Storage:** AsyncStorage is unencrypted and is in device backups by default (Android Auto Backup unless excluded, iOS backups).
- **Today:** nothing of `p` is at rest on RN. The JWT is cached in memory, and the token is in SecureStore.
- **Not SecureStore:** Expo documents that values over 2,048 bytes may be refused, and `b` puts grants at 1.3–3.8 KB.

The helper's documentation states all of this, and how to exclude its key from backups. The Expo web build's `localStorage` already holds the session token (`defaultTokenStore`, `packages/react-native/src/storage.ts:79-86`), so the helper there adds only `p`. The default is revisited when the remote proof measures cold launches per session per day (§5.2, §6). Sealing `p` inside `b`'s AEAD (grant `v: 2`, since b5/b6 Workers mint from a plaintext `g.p`) would make a persisted grant fully opaque. That is a follow-up (§9).

**Mixed versions.**

- A b5/b6 Worker with a Q12 DO: grants carry `b`, and the old Worker keeps it (§1.2). Its `/get-session` goes to the DO as today. The `cv` with its `~b` suffix is an opaque string to it.
- A Q12 Worker with a b6 DO: grants have no `b`, so `no-body`, one call, as today.
- Turning Q12 on is no rollout (G11). Rolling the DO back to a pre-Q12 version records the `cv` without its suffix as an ordinary bump: one rollout, spread by `"auto"` (D-b19), as any `claimsVersion` change.

## 5. Costs

### 5.1 DO calls per `/get-session`

| Case | DO calls |
|---|---|
| Warm isolate, grant within `reconfirmAfter`, no slide due, a usable `b` | **0** |
| Cold isolate | 1 `signingKey` per isolate (paced), then 0 |
| An isolate idle longer than A | the refresh `/token` would make (colo first), then 0 (D-b20) |
| Reconfirmation or slide due (about once per session per day at the defaults) | 1, the DO renewal the session makes anyway (R: D-b22) |
| No grant (a cold RN launch with the memory store, an older SDK, a first sign-in's tab), no usable `b`, a query string | 1, as today |

**Worker CPU per served `/get-session`** (estimate; the slice's local bench measures it) is `/token`'s Worker path plus the body:

- the bearer refresh as measured: 0.57–0.67 ms p50 (`docs/spikes/remote/auth-refresh.md`);
- opening `b`: one HKDF, inflate and AES-GCM over ≈ 1 KB (tens of µs), and the JSON;
- creating `session_data`: +85 µs compact, +224 µs JWE on the laptop (b6's measure).

That gives ≈ 0.7–1.0 ms. It replaces t_gs = 3.14 ms of DO CPU plus the Worker's forwarding.

### 5.2 The knee with B1's numbers

**Revision 1's model was wrong.** It took C §1's base term `116 · t_r` (the daily renewals, "spread over the day") as independent of the peak factor f. C could call that term conservative because it also counted every launch, and every launch already reconfirms; Q12 removes that double count. A renewal happens at the session's first request after its mark, and that request is activity: a launch, or a refresh during that day's use. So renewals follow the diurnal curve and scale with f.

B1's 1M-user values, in seconds of DO CPU:

| Term | Value |
|---|---|
| t_r (a DO renewal) | 0.00318 |
| t_gs (a DO `/get-session`, which also renews) | 0.00314 |
| t_si | 0.006854 (with the first grant) |
| t_su | 0.00836 (with the first grant) |
| t_se | 0.000321 |
| One DO's capacity C | 0.614 CPU-s/s |

Write R = 11.6 · t_si + 1.2 · t_su + 116 · t_se = 0.127 for the other per-f terms of Q2's formula. Write L for the `/get-session`s per session per day that reach the DO today (launches, focus and cross-tab refetches, cold starts), with L ≥ 1. Each of them is also that session's renewal for the day, since its grant's `conf` is at most a day old.

- **Today (b6):** B(f) = 0.02 + f · (116 · L · t_gs + R).
- **With Q12:** B(f) = 0.02 + f · (116 · (t_r + L_n · t_gs) + R). Here L_n is the `/get-session`s per session per day the Worker cannot serve beyond the renewal: 0 for a client that keeps its grant, c − 1 for an RN client with the memory store and c cold launches a day.

The knee is where B(f) = C:

| L | Today: per-f term | Today: knee | Q12, L_n = 0: per-f term | Q12: knee | Gain |
|---|---|---|---|---|---|
| 1 | 0.491 | **1.21** | 0.496 | **1.20** | ≈ 1.0× |
| 2 | 0.855 | **0.69** | 0.496 | **1.20** | 1.7× |
| 4 | 1.584 | **0.38** | 0.496 | **1.20** | 3.2× |

**What Q12 buys at the note's own assumption.** At C §1's input, one launch per session per day (L = 1), Q12 changes the knee by ≈ 0: the launch is the day's renewal with or without it. The gain is ≈ L×, for clients that reach the DO more than once a day:

- **Browsers** with focus and cross-tab refetches have L ≫ 1, and gain the most.
- **RN** gains only from refetches in a running app while the memory store is the default. Its cold launches stay at the DO: with c cold launches a day, L_n = c − 1, and Q12's knee for those clients is today's knee at L = c. A persistent store makes L_n = 0; that is the measurement G9 waits for.

A `consume` on each served `/get-session` (OQ1's rejected option, 0.353 ms each) would have grown the Q12 column by (L − 1) · 116 · 0.000353 = (L − 1) · 0.041: a knee of 1.11 at L = 2 and 0.96 at L = 4.

**For `auth-sharding.md`.** C §1's lever table, Q2's "with Q12" variant and D-64's B = 1.06 use the same unscaled base. D-64's verdict (i) does not change: with renewals scaled by f, Q12's B is 0.52 at f = 1 and 2.0 at f = 4, against C / 2 = 0.307. Revision 1's "Q12 raises the knee ≈ 3.9×" is withdrawn and should not be repeated. This PR corrects C §1's lever rows and Q12's row to say so, and drops the `consume` (D-67); Q2's formula and D-64's B are kept as B1's recorded decision rule.

### 5.3 Herds

| Event | Effect on `/get-session` |
|---|---|
| Deploy with no output-schema change | exactly as `/token` (R: §6.3): each new isolate's key wait, no renewal |
| **Deploy that changes the output schema routinely** (a field added, a plugin with fields, a `returned: false` removed) | a `claimsVersion` rollout (G11): each session renews once, at its turn, for `/token` and `/get-session` alike. With `"auto"`, at most 150 renewals/s on top of the steady reconfirmations (D-b19), within D-b22's supported scale. At 1M live sessions W ≈ 1.9 h; at 10M, ≈ 18.5 h. D-b9 holds |
| **Deploy that hides or removes a field** | immediate (`cvW = 0`): every grant on the old `cv` takes the DO path on its session's next request, held by admission as a real gap's herd (D-b11). This is a stated exception to D-b9, because it is a privacy change. The DO logs it at boot, and the operator note (with R: §6.3's table) says to ship such a change off-peak |
| A real gap (R: §6.3) | `/get-session` joins `/token`'s herd, held by the same admission. The DO's recovery (≈ 7.1 h at 10M, R: D-b14) counts renewals, and a `/get-session` renewal is one of them, so the time is unchanged |
| `claimsVersion` bump, emergency rotation, mode off/on | as `/token` |

### 5.4 Singleton guard (D16)

No new RPC and no new method on `AuthRpc`:

- the hot path makes **0** Auth calls;
- its waits make the existing `signingKey` and `invalidations` calls, paced, counted under `refreshKey`/`refreshFeed`;
- a fallback is one `handle`, counted under `refreshRenew` (R: §11 row 13).

`singletons.test.ts` gains a `getSession` scenario with exact counts (§6). `test/singleton-allowlist.ts` and D16's allowlist are unchanged, and `lint:singletons` sees no new stub.

## 6. Tests and proof

| Kind | What |
|---|---|
| **Differential against Better Auth** (Node, real `betterAuth` with the DO SQLite adapter over `node:sqlite`, beside `refresh-bearer-differential.test.ts`) | The same request goes to Better Auth's `/get-session` (`?disableCookieCache=true`, the DO's view) and to the Worker path, with the grant the DO issued on the previous answer. **Compared:** the body byte for byte; the header set; the `session_data` content decoded, minus `updatedAt` and expiries; the JWT modulo `iat`/`exp`. **Shapes:** bearer; cookie; bearer plus cookies; `dont_remember` on a cookie request and on a bearer request with cookies; compact and JWE; chunked `session_data` (a large user); cookie cache off, with and without a stale `session_data` sent (expired as `session.mjs:45-48`); a slide due (both sides end at Better Auth: the Worker's answer is the DO's); `updateAge: 0`; an expired session (`null`, the delete); session and user `additionalFields` with `returned: false`; a plugin session field with `returned: false` (`h`); `hiddenUserFields`; a plugin field on the session (`admin`'s `impersonatedBy`, `organization`'s `activeOrganizationId`); a grant issued by `/token` and one issued by `/get-session`, with a `claims` that reads a `returned: false` field (the claims differ by route, §1.3). **Plugins served with identical output:** `jwt`, `bearer`, `multi-session` (two sessions, a switch: `token-mismatch`), `one-time-token`, `last-login-method`, `expo`, `captcha` with its default endpoints, `anonymous`, `two-factor`, `username`, `email-otp`, `phone-number`, `organization`, `admin`. **Each turns the path off:** `disabledPaths: ["/get-session"]`, `customSession`, a plugin with a `/get-session` after-hook, a plugin `onRequest` and one `onResponse` outside the list, a plugin middleware on `/**`, `captcha` with `endpoints: ["/get-session"]` and with `["/*"]`, app `hooks` without `getSession: true`, `deferSessionRefresh`, `storeAccountCookie`, a function `cookieCache.version`, and a `customRules` key matching `/get-session` (exact, glob, function). |
| **The body version** | `bv` changes when `returned` flips on a session field, on a user field and on a plugin field; when a field is added or removed; not when nothing output-relevant changes. Over a real DO restart: a field added gives a bump with `"auto"`'s W, and the Worker serves the old `b` before the session's turn and `claims-version` after it; a user field set `returned: false` gives `cvW = 0`, and the next `/get-session` of every old grant takes the DO path and omits the field; a pre-Q12 record gives `cvW: null` (no rollout). |
| **Worker path units** | Every reason of §2 in order and where it is decided, with `b` tampering (MAC), a `b` of another `sid`, a `k = "out"` `b` on a request that needs `session_data` (decided before any wait), one over the inflate cap. A query string and a `POST` as a plain `handle` with no admission, also while the 4 slots are full. Admission shared with `/token` (one class-1 per `sid` per 10 s across both routes). A cold isolate (checks 1–2 first, then the key wait). `getSession: false`. G10 (a cookie `/token` without `session_data` served from a `"cc"` `b`, still `cookie-cache-missing` without one, in class 1). The `session_data` created during a `version` change carries `b.v` and digests to `cd`. **The DO side:** `b` built from the `session_data` content and from the answer with the cookie cache off; `b` left out above 3,800 bytes; two `b`s of the same rows differ (fresh salt). |
| **Model** (`packages/auth/test/refresh-model`) | The Worker's decision is shared with `/token`, so the conformance replay (b5) covers it. What is new is that the answer carries rows, so a facet `get-session` adds a ghost per session and user: the DO's row version and the time of each change, and the output config with its visible names. **I17 (body bound):** every Worker `/get-session` 200 at DO time `t` carries rows equal to the DO's at some time ≥ `t − B`, for the covered columns, and no name outside the visible names in force at `t − B`. Seeded bugs it must catch (gotcha 11): **38**, the Worker answers `/get-session` without check 8 (a body after a user write); **39**, `b` is not replaced on a DO renewal (the old rows after a write the renewal saw); **40**, a due slide is served (the ghost `expiresAt` passes the grant's `exp`); **41**, a hide is recorded with the rollout's W instead of 0 (a hidden name served after the DO's boot). Each fails without its guard. |
| **Workerd e2e** (`examples/files-auth-jobs/test/singletons.test.ts`) | Scenario `getSession`, exact counts per isolate state (gotcha 13). Warm, with a grant: `auth` 0. Cold, with a grant: `signingKey` 1. Warm, without a grant: `handle` 1. Cold, without a grant, on a host with a colo cache (b6-6's colo grant lookup needs `Kc`): `signingKey` 1 + `handle` 1. Cold, without a grant, on `workers.dev`: `handle` 1. A query string, any state: `handle` 1. A launch shape: sign-in, idle past A, then `/get-session` with the grant, served (`invalidations` 1 when the colo copy is absent). With `getSession: false`: `handle` 1. A sign-out on another session: last Worker 200 within B (`feedMaxAge: "2s"`), then the DO's `null`. |
| **Local rates** (Miniflare, N = 1) | `/get-session` per second, Worker path and DO path, with a grant per session, beside b5's refresh numbers. Worker CPU per answer (bearer, cookie compact, cookie JWE). Results in this note's appendix when the slice lands. |
| **Remote proof** (waits for the account and the owner's go-ahead, PLAN §18) | B1's `gs` step with Q12 on, on an `ember-bench-*` deployment at N = 1 with 1k seeded users (≈ 12k rows) and the limiter on. 60/s for 10 min, each agent keeping its grant, in two arrival patterns: one `/get-session` per session per renewal period (L = 1) and four (L = 4). The run reports L and the DO CPU per session per day for both. **Expected:** DO CPU per served `/get-session` ≈ 0 (DO requests = first grants, renewals, key and feed reads); a sign-out phase as `auth-refresh.md` §12's (last 200 ≤ B). **Budget:** ≤ 100k Worker requests, ≈ 0 rows written by `/get-session`, ≈ $0.10. **Cap** $1. |

## 7. Slice

**One PR**, ≈ 1,090 non-test lines (tests, the model and docs excluded): 150 + 80 + 60 + 250 + 330 + 80 + 90 + 50 = 1,090, the rows below. Estimates are against the code each part touches:

| Part | Lines |
|---|---|
| DO: `b` in `#grantFor` (`session_data` content or the answer, blank token, `h`, `v`, `bk`, deflate, per-`b` key, AES-GCM, size rule) | 150 |
| DO: `bv` in `cv` (`claimsVersionOf`'s suffix from `getFields`, the visible names beside the record, `cvW = 0` on a hide or removal, `cvW: null` on the first Q12 record, the boot log) | 80 |
| `grant.ts` (fields, `Kb`, `Kb'`, open/seal of `b`) | 60 |
| Static settings: `getSession` (`disabledPaths`, plugin hooks, `onRequest`/`onResponse` and middleware probes with the audited list, `captcha`'s endpoints, app hooks, limiter resolution with Better Auth's first-match rule, `deferSessionRefresh`, `storeAccountCookie`, `version`); the CLI's embedding and `ember deploy`'s print (state, why, skipped hooks, ignored columns) | 250 |
| Worker: route `/get-session` (query, `POST` and static-off as a plain `handle` before the path), the decision shared with `/token` (`#refresh` split into a decision and two answers), `no-body` after check 4, the answer (body, headers, `session_data` creation, expiry with the cache off), G10 | 330 |
| Option `ember.refresh.getSession`, `assertEmberExtras`, counters (`getSessions`, `getSessionFallbacks` in `workerStats`), fallback reasons | 80 |
| RN client: the grant on `/get-session`; `asyncGrantStore()` with its privacy documentation | 90 |
| Examples: the grant on `/get-session`, kept beside the session token | 50 |
| contracts.md "Auth" (§3.1's freshness and `session_data` window, §1.2's and §3.2's contract items, the hooks opt-in), the release note, `auth-refresh.md`'s follow-up pointer (`auth-sharding.md`'s corrections for D-67 land with this note) | docs |

Split only if review asks. RN and examples (≈ 140) can go first on their own: a grant sent on `/get-session` is ignored by today's server. #358 (`disabledPaths` on `/token`) lands on its own, before or after.

## 8. Owner decisions (D-67)

The owner answered on #250, 2026-12-08, and the manager recorded it as D-67.

**OQ1. The limiter on `/get-session`: (a), no `consume`.** A Worker-served `/get-session` makes no limiter `consume`. It keeps the exemption #287 introduced, makes zero Auth DO writes, and keeps working during `enable`'s write pause (G6).

The question was a premise correction. D-46 and Q12 (C: §21) worded Q12 as "keeping the limiter's `consume`", and C: §1 counted one per launch (RC11: "dropping it would change behaviour"). The premise came from C §1's limiter row, which counted `consume` for "every `/api/auth/*` request Better Auth's limiter covers, `/get-session` included (#285/#287)". #287 is exactly the change that exempted it:

- Ember exempts `/get-session`, `/token` and `/ok` by default (`RATE_LIMIT_EXEMPT_PATHS`, `packages/auth/src/options.ts:100-106`), appended after the app's own rules (`options.ts:116-118`). Commit a5841121, "fix(auth): enforce Better Auth rate limits in deployed apps (#285) (#287)", added that list (review round 1's R1).
- Better Auth takes the first `customRules` key that matches, and `false` skips the limiter (`BA:api/rate-limiter/index.mjs:262-277`).
- B1 found the same: "`/get-session` has no `consume` on `main`", and counted one anyway (C: Appendix B, "B1 as run", point 6).

So there was no `consume` to keep, and RC11's intent, no behaviour change, is exactly "no `consume`". An app that limits `/get-session` keeps the DO path and its `consume`, and `ember deploy` prints that Q12 is off for it (G5).

What follows, in this PR:
- no `consume` term in Q12's cost (§5.2);
- H6/U1 settled: a Worker-served `/get-session` continues during `enable`'s pause (§2);
- `auth-sharding.md` corrected: §1's limiter and `/get-session` rows, its Q12 lever rows and its "The limiter stays" paragraph; Q2's "t_gs the limiter's `consume` alone once Q12 is in"; §11.2 step 3; §13's limiter row; Q12's row; H6/U1; D-67 in §21.

**OQ3. The order of Q12 and c1: (a), in parallel.** c1 starts now, and Q12 is built in parallel inside #250, as about one PR (§7). It no longer gates #217(c). §5.2's revised knee is the reason: at one launch per session per day Q12's gain on the N = 1 knee is ≈ 0, so it is not a precondition for c1. `auth-sharding.md` §17's "Order", D-c13, Q1 and Q12 say so.

**D-70 (review A of #364, B1 and B2).** A `b` issued under one effective Q12 state must never be served after that state changes. Every change of Q12's effective state is a hide-class change: it changes the claims version and applies at once (q12-2, q12-16).

**Defaults approved** with D-67:
- **The RN grant store** stays in memory, with `asyncGrantStore()` as the opt-in persistent store (G9, §4).
- **App hooks:** the Worker path is off for an app with Better Auth `hooks`, unless it sets `getSession: true` (G8, §1.5).

## 9. Follow-ups, not in this slice

- **Serving `deferSessionRefresh` apps.** The Worker would answer the GET with `needsRefresh` computed from `b.s.expiresAt`; the POST stays at the DO.
- **Sealing `p` with `b`** (grant `v: 2`): a grant fully opaque at rest, for a persistent RN default (§4).
- **The RN default store**, revisited with the remote proof's cold-launch rates (G9).
- **The lighter re-grant RPC** (R: §6.3). Still the lever for the 1-call cases of §5.1.

## Appendix: review resolutions (revision 2)

| Finding | Resolution | Where |
|---|---|---|
| A-B1: `bv` misses the user's hidden set | `bv` hashes every hidden set (session body, session `session_data`, user); a hide applies at once; tested | §1.2, §3.2, §6 |
| A-B2: `disabledPaths` | in G5; the `/token` half is #358 | G5, §1.5 |
| A-B3: the daily renewal unscaled by f | §5.2 redone with renewals scaled by f, knees for L = 1, 2, 4; the gain is ≈ L×, ≈ 0 at L = 1 | §5.2, intro |
| A-M1: app hooks on by default | off by default with hooks; `getSession: true` opts in; `ember deploy` prints the state | G8, §1.5, §4 |
| A-M2: router surfaces | `onRequest`/`onResponse`, middlewares, the audited list with sources; `strategy: "jwt"` already refused | G5, §1.5 |
| A-M3: `query` through admission | query, `POST` and static-off are a plain `handle` before the path | G1, §1.1, §2 |
| A-M4: schema deploys herd | `bv` folded into `cv`, rolled out by `claimsRollout`; a hide or removal is immediate | G11, §1.2, §5.3 |
| A-m1: AES-GCM nonce budget | one key per `b` (`Kb'` with a random salt) | §1.2 |
| A-m2, OQ2 | decided: memory default, opt-in `asyncGrantStore()`, privacy documented, revisited after measurement | G9, §4 |
| A-m3: G4 and config changes | qualified to the config at issuance | G4, §1.4 |
| A-m4: where `no-body` is decided | after check 4 (structural), after check 10 (on open) | §2 |
| A-m5: `hiddenUserFields` | stated: in `b`, encrypted | §1.2 |
| A-m6: claims by issuing route | documented, contract line, differential shape | §1.3, §6 |
| A-m7: bearer with `dont_remember` | stated and tested | §1.1, §3.4, §6 |
| A-m8: exact counts | per isolate state | §6 |
| A-m9: `ignoreColumns` in the UI | release note and `ember deploy` print | §3.2, §4 |
| A-n1: the cookie window | `c + B + cookieCacheMaxAge` | §3.1 |
| A-n2: RC11's source | C §1's row quoted | §8 |
| Mira, `session_data` version vs `cd` | `b` carries the version it was set with (`v`), so the created content digests to `cd` | §1.2, §1.3 |
| Mira, `cookie-cache-missing` class | class 1 after check 4, as §2's rule | §1.6, §2 |
| Mira, `eb1` vs `eg1` | a deliberate, distinct domain tag | §1.2 |
| Mira, #287 | verified: commit a5841121 added `RATE_LIMIT_EXEMPT_PATHS` | §8 |
| Mira, the knee formula | spelled out with L and L_n | §5.2 |

## Appendix: Q12 as built

One PR, as §7 planned (branch `feat/217-get-session-worker`). Where the note was silent, how the slice settled it, and where it departs. Each row is covered by a test, named in the last column.

| ID | Point | Resolution | Test |
|---|---|---|---|
| q12-1 | What guarantees G3 for a shape the differential does not enumerate | The DO seals `b` only when the answer rebuilt from it equals, byte for byte, what Better Auth answered: the `/get-session` body, or `/token`'s captured session output (`grantBodyFor`, `refresh/issue.ts`). A `b` that would answer differently is left out, so the Worker says `no-body` and the DO answers. The guard costs one `JSON.stringify` per issuance | `get-session-units.test.ts` "the body's seal" |
| q12-2 | Q12 turned off, and on again (D-70, review A of #364, B1) | Every change of Q12's effective state is a hide-class change, decided at the Auth DO's boot (`recordClaimsVersion`). **Off** (a static G5 condition, or one only the DO sees, q12-16) records the claims version without its `~b<bv>` suffix, with `cvW: null`. The old grants stay valid for `/token`, but the Worker uses no body under a suffix-less claims version (`no-body`, or `cookie-cache-missing` for G10), so no body issued while Q12 was on is served once it is off, whatever the grant's claims version. **On again** while grants of the last on-era can still pass check 7 (the stored `cv` suffix-less, `cv1` suffixed and still open) bumps an epoch: `_ember_auth_meta('body_epoch')`, and the suffix becomes `~b<bv>.<N>`. It takes `cvW: 0`, so every grant from before renews at the Auth DO at once, with a warning. That herd is bounded by the sessions active within `reconfirmAfter` of the off. **A hide** is checked first: `cvW: 0` whether or not Q12 was toggled, and the warning names the fields. **Otherwise** turning on is a toggle, `cvW: null`: no grant carries a body yet, so there is nothing to retire. **Decided (D-70, the manager on #364):** both `cvW: null` cases stand. Turning Q12 off needs no rollout, since no body is served once it is off. Turning it on with no grant from an earlier on-era still valid has no body to retire. `ember deploy` compares claims versions without the epoch, and its "turned on" line says when the change applies at once. The first version of this slice checked the toggle rule before the hide rule, so a field hidden while Q12 was off reached the Worker's answers for up to `reconfirmAfter` (B1) | `get-session-units.test.ts` "the claims-version record with bv", `get-session-review-a.test.ts` (P1), `get-session-disabled.test.ts` (workerd, D-70), the model's `get-session-q12` facet (q12-12), `packages/cli/test/deploy-claims.test.ts` |
| q12-3 | Where the visible names live | `_ember_auth_meta('body_visible')`, JSON `[session, sessionCc, user]`, written at boot with the claims-version record, and only when the record is written, or when there are none yet. A boot that changed only the names never stores them ahead of the record (Mira on #364), so the next boot still compares the names of the last schema served. `body_epoch` lives beside them (q12-2) | same |
| q12-4 | §2's "counted" for the reasons decided before the path | `getSessionFallbacks` has `/token`'s reasons plus `no-body`, `off`, `method` and `query` (`GET_SESSION_FALLBACK_REASONS`). The off reason is logged once per isolate with `why` | `get-session-worker-path.test.ts` (M3) |
| q12-5 | A `/get-session` carrying the session cookie when the static settings have no `cookie` (an option that is not plain data, b6-1) | `no-body`: without the cookie names the Worker can create neither `session_data` nor the grant cookie | `get-session-worker-path.test.ts` |
| q12-6 | G10 and b6-15's other cases | Only the "no `session_data`" case moved after check 4. A function `cookieCache.version` stays `cookie-cache` at check 1. With Q12 on, a cookie `/token` with no grant at all is `no-grant`, decided at check 2, where b6 said `cookie-cache-missing`. With Q12 off, G10 can never serve (no grant carries a body), so the request stays at b6's check-1 `cookie-cache-missing`, as on main (review A, m3) | `refresh-cookie.test.ts`, `get-session-differential.test.ts` (G10) |
| q12-7 | #358's helpers | #358's fix is #360, merged before this slice. This slice keeps no copy of its helpers: `/get-session` is decided by `workerRefreshOffReason(value, "/get-session")` (`disabled-paths.ts`), in the static probe (the config's `disabledPaths`) and in the Auth DO (the resolved options'), with #360's reading of the value: an array is compared verbatim, a string by substring (Better Auth's `.includes`), any other truthy value is unreadable and turns the path off. An earlier version of this slice turned Q12 off for every non-array value; with #360's rule a string that does not contain `/get-session` leaves it on, as Better Auth serves the path then | `get-session-units.test.ts` "the static probe", "/get-session's disabledPaths" |
| q12-8 | `bv`'s SHA-256 in synchronous code | `claimsVersionOf` runs where WebCrypto's async digest cannot (the options the DO and `authRefreshOptions` build synchronously). `@noble/hashes` (2.4.0, the version `@freecorps/ember-e2ee` pins) is a new dependency of `@freecorps/ember-auth` | `refresh-options.test.ts` (the golden `bv`) |
| q12-9 | The claims of a grant by issuing route (§1.3) | With Better Auth 1.7.28, both routes' `claims` saw the session without its `returned: false` fields, so the difference §1.3 predicts was not observed. The differential compares the Worker's JWT with Better Auth's `/token` claims for a `/token`-issued grant and with `/get-session`'s for its own, so the contract item stands whichever way a later Better Auth goes | `get-session-differential.test.ts` "the claims are the issuing route's" |
| q12-10 | A bare `?` | `URL.search` is `""` for it, and Better Auth reads no query: served, not `query` | `get-session-worker-path.test.ts` |
| q12-11 | A `/get-session` 200 without a grant (the session ended, or the path answered by a DO with Q12 off) | The RN client and the examples drop the grant they hold, as on `/token` | `packages/react-native/test/auth-grant.test.ts`, the examples' web-auth tests |
| q12-12 | Model size (§6, "Model") | One facet blew up (690k states, incomplete). Split in two: `get-session` (maxWrites 2, horizon 10, actions token, refresh, gs, signOut, userUpdate; 118,250 states, 19.6 s on the dev laptop) and `get-session-hide` (maxWrites 1, horizon 10, actions token, gs, hide; 16,494 states, 1.4 s). Slides bounded the grants enough to hide bug 41, so `updateAge` became a facet setting (30 ticks in the hide facet). Bug 38 is first caught as I3 in the bearer facets (its breaks list I17, I1 and I3). A third facet, `get-session-q12` (review A, B1; maxWrites 3, horizon 10, Δ 3, `updateAge` 30, actions token, gs, hide, q12; 8,797 states, 0.7 s), toggles Q12 off and on around a hide. Its ghost records each on-era (`era`), and the history of superseded records (`cvh`) that I2 reads. I17 then requires that a body served under era e be from era e and show no field hidden since. Seeded bugs 42 (on again with no new epoch and `cvW: null`), 43 (a body served under a suffix-less claims version) and 44 (off keeps the suffix) are each caught as I17 | `test/refresh-model`, CI job `get-session` |
| q12-13 | `ember deploy`'s print | Every deploy in mode `"worker"`: `auth /get-session: served in the Worker` (with the hooks an opt-in skips), or `answered by the Auth DO, one call each (<why>)`, and, when on, the `ignoreColumns` that can be stale in its answer. The claims check says when a `cv` change is only Q12 turned on or off (no rollout warning; turning it on says when it still applies at once, q12-2), compares without the epoch (`.<N>`), matches a `~b` suffix of exactly 22 characters, and flags an output change (a hidden field is not spread). `authRefreshOptions` answers `getSession` and `ignoreColumns` | `packages/cli/test/deploy-claims.test.ts` |
| q12-14 | The colo grant on a `/get-session` DO answer (§3.3) | As b6-4 for `/token`: put when the request sent no grant | workerd e2e (scenario getSession) |
| q12-15 | Grant size (§1.2's estimate ≈ 1.3–1.6 KB) | Measured with the default schema and a browser-less client: 1,131–1,202 bytes with `b`, every cache strategy, in the committed bench (the first measure, with shorter emails, which the body holds twice, gave 1,051–1,095) | the local measure below |
| q12-16 | A plugin's `init` adding `/get-session` to `disabledPaths`, a `disabledPaths` that is not an array, or an `init` that changes the output schema (#360's review, B1 and m1, applied to `/get-session`; review A of #364, B2) | Better Auth merges `init`'s options into its context, which the static probe cannot see. The Auth DO reads Better Auth's resolved options in #360's one bounded read (`#tokenServed`, lazy, before the first signing key, feed page, grant or status, never at boot, where a hung IdP would hold it; `resolvedGetSessionOffReason`, `refresh/body-version.ts`): `disabledPaths` disables `/get-session` (`workerRefreshOffReason`, shared with the probe, q12-7), or the output schema differs from the config's, from which `bv` and the body guard were computed. Q12 is then off at the DO: it issues no grant body, logs why, and records its claims version without the suffix (q12-2). So grants issued before the deploy, whose bodies the Worker would otherwise still serve, are not served either (B2). The Worker finds no body it may use (`no-body`), and the request gets Better Auth's own 404 after one paced call. With Q12 on in the static settings, the boot does not record the claims version: that read records it, after deciding Q12, so no boot records the suffixed version that the read would then drop. A `/token` or `/get-session` with a grant asked while that read fails gets Better Auth's own handler and no grant. The decision is the same on every boot, so the record does not change from one deploy to the next. `authStatus().getSession` reports it (`{ on: false, why }`), and `ember deploy` compares the config's claims version without the suffix and prints "Q12 requested; the Auth DO turns it off: <why>" rather than "turned on" on every deploy (Gitar on #364). `/token` is #360's | `get-session-disabled.test.ts` (workerd: the plugin, its control, a grant from before the plugin, back on), `get-session-review-a.test.ts` (P2), `get-session-units.test.ts`, `get-session-differential.test.ts` (no reason for the plugins it serves) |
| q12-17 | §6's "Local rates" on Miniflare, N = 1 | Measured in Node instead (the table below): `RefreshPath.send` over the fake DO, and Better Auth's handler in process. Workerd's clock is frozen between I/O, so a Worker-side rate on Miniflare measures the loopback and the RPC, not the path; per-answer CPU on the real platform is the remote proof's (`docs/spikes/remote/auth-q12.md`, written, not run). The script is `packages/auth/bench/get-session.ts` (`bun run bench:get-session`; review A, m4). The fake DO hides feed and key reads, so these are steady-state numbers | the local measure below |
| q12-18 | `/get-session` requests the Worker can never serve (review A, M1) | An api-key header (`apiKeyHeaders`), an app with a `customAPIKeyGetter`, and a static settings with no issuer (a function `baseURL` without `EMBER_AUTH_URL`) are decided before the path, as `never` reasons: `api-key` or `no-issuer`, counted and logged once. They are one plain DO call each, as on main, and never wait in admission. Their synthetic sessions (§3.6) have no grant. `/token` is unchanged | `get-session-review-a.test.ts` (M1: the 4 slots held, exact DO counts) |
| q12-19 | D-b22's reconfirmation rate (review A, m2) | A `/get-session` that reaches the Auth DO with its grant as `prev` (`reconfirm`, `slide-due`) is a renewal, and counts in `authStatus().reconfirmRate` as a `/token` renewal does | `get-session-disabled.test.ts` (workerd, m2) |
| q12-20 | A plugin session field with `returned: false` (`h`, review A, m1) | With Better Auth 1.7.28 no answer path carries one: `findSession` applies `parseSessionOutput`, which drops every `returned: false` field, a plugin's included, before `setCookieCache`. So `session_data` lacks it too, and `h` is `[]` on every real path. The differential now writes the field into the row (`databaseHooks.session.create.before`), checks that the row holds it, and pins `h: []` and the field's absence from the body and the answer. If a later Better Auth keeps it in `session_data`, that assertion fails first. `h` itself stays covered by the hand-built body in `get-session-worker-path.test.ts`. The review asked for `h` equal to `["pluginSecret"]`, which Better Auth 1.7.28 cannot produce | `get-session-differential.test.ts` "hidden fields" |
| q12-21 | Audited plugins by id (review A, n1); a function `cookieCache.version` (n2) | The id is trusted, as Better Auth treats it as a plugin's identity (`hasPlugin`, `getPlugin`). A plugin's own `/get-session` endpoint is refused whatever its id. n2: the probe's `enabled !== false` is right for Ember, which turns the cache on when `enabled` is absent (`resolveAuthOptions`) | `get-session-units.test.ts` "the static probe" |

**Hot path, measured** (Node 24 on the dev laptop; `RefreshPath.send` over the fake DO for the Worker, and Better Auth's handler in process over `node:sqlite` with `?disableCookieCache=true`, the DO's own read without its RPC; median of 5 rounds of 1,000 after 200 warm-up requests; every Worker request served; `packages/auth/bench/get-session.ts`, `bun run bench:get-session`, run under the heavy lock):

| Cookie cache | Request | Worker `/get-session` | Worker `/token` | Better Auth `/get-session` | Grant |
|---|---|---|---|---|---|
| off | bearer | 250 µs | 153 µs | 422 µs | 1,147 B |
| off | cookie | 237 µs | 150 µs | 379 µs | 1,131 B |
| compact | bearer | 238 µs | 154 µs | 471 µs | 1,202 B |
| compact | cookie | 265 µs | 214 µs | 434 µs | 1,202 B |
| JWE | bearer | 236 µs | 151 µs | 511 µs | 1,185 B |
| JWE | cookie | 317 µs | 335 µs | 476 µs | 1,194 B |

A served `/get-session` costs ≈ 85–100 µs more than a served `/token`: one HKDF, the AES-GCM open, the inflate and the body's JSON. On a cookie request with the cache on, `/token` also re-issues `session_data`, so the gap narrows (≈ 50 µs with compact, none with JWE), and `/get-session` creates `session_data` instead. It stays under Better Auth's own handler, before the Auth DO's RPC and its single-threaded queue.

**Release note** (`@freecorps/ember-auth`, apps with `ember.refresh.mode: "worker"`):

- `/get-session` is answered by the Worker when the client holds a grant, with no Auth DO call. This is on by default in mode `"worker"`, except for apps with `hooks.before`/`hooks.after`, which opt in with `ember.refresh.getSession: true`. `ember.refresh.getSession: false` keeps every `/get-session` at the Auth DO. `ember deploy` prints which applies and why.
- **Freshness.** A session ended on another device keeps getting 200s from `/get-session` for up to B (11 s by default), as `/token` already does. Columns in `ember.refresh.ignoreColumns` can be stale in its answer for up to `reconfirmAfter` (24 h): list only columns nothing reads from `/get-session`, or accept that. A change to a field's `transform.output` or to a plugin's output code reaches answers within `reconfirmAfter`, or at once with a `claimsVersion` bump.
- **Privacy.** The session and user rows travel encrypted inside the grant (`b`), in the grant cookie, RN grant stores and the colo cache, for the grant's lifetime. `ember.hiddenUserFields` are among them, as they are in Better Auth's own `/get-session` and `session_data`.
- **Upgrading.** The claims version gains a `~b<bv>` suffix. Turning the feature on, or off, takes no rollout: once it is off, the Worker serves no session answer from any grant. If you turn it back on within `reconfirmAfter` of turning it off, every grant renews at the Auth DO at once, so no answer issued before is served (a burst of DO calls, bounded by the sessions active in that window; `ember deploy` says so). An output-schema change rolls out like a `claimsVersion` bump, except that hiding or removing a field applies at once.
- **Clients.** The RN `EmberAuthClient` sends its grant on `/get-session` too. `grantStore: asyncGrantStore()` keeps the grant across launches. AsyncStorage is unencrypted and included in backups, so read its JSDoc first. The examples' web clients keep the grant beside the session.
