# @freecorps/ember-auth

[Better Auth](https://www.better-auth.com) for [Ember](https://github.com/freecorps/ember), running in a dedicated
`Auth` Durable Object next to its own SQLite. Ember adds the database, the secret and the `bearer()` and `jwt()`
plugins; your functions see the signed-in user through `ctx.auth`, verified from short-lived JWTs (5 minutes) without
a round trip to the `Auth` object.

```sh
npm install @freecorps/ember-auth
```

`npx @freecorps/ember-cli init --auth` writes a starting `ember/auth.config.ts`; the CLI finds that file and wires the
`Auth` Durable Object, `/api/auth/*` and token verification into the Worker it builds.

## Example

From [`examples/files-auth-jobs`](https://github.com/freecorps/ember/tree/main/examples/files-auth-jobs):

```ts
// ember/auth.config.ts
import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "better-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  trustedOrigins: ["http://localhost:5173"],
  plugins: [organization({ teams: { enabled: true }, async sendInvitationEmail() {} })],
  ember: {
    // each organization's Better Auth rows are copied into the shard org:<organizationId> as read-only auth:* tables
    replicate: { organization: true },
  },
});
```

`replicate` also takes the app's own indexes on those tables, compound ones included: `replicate: { organization: true, member: { indexes: { by_user_created: ["userId", "createdAt"] } } }` (contracts.md "Indexes of the app's own": the limits, and what a shard answers while it builds one).

```ts
// in a function
const me = ctx.auth.getUserIdentity();   // { subject, ... } or null (in actions: await it)
const user = ctx.auth.require();         // throws Unauthenticated when signed out
// a function keyed by the active organization: shard: { org: fromAuth("org") } (routing: check membership in the shard)
// a mutation that rechecks the live session: mutation({ sensitive: true, ... })
```

The claims are typed from this file: `ember codegen` prints `ClaimsOf<typeof authConfig>` in
`ember/_generated/claims.d.ts`, and `./_generated/server` types `ctx.auth` and `fromAuth` with it. They are Better
Auth's (`sid`, `email`, `name`, `emailVerified`), `org?` with the `organization()` plugin, and what `ember.claims`
returns, optional. They are the same whichever credential the caller sent (a JWT, a session token, the session cookie,
an API key):

```ts
export default defineAuth({
  plugins: [organization()],
  ember: { claims: ({ user }) => ({ role: user.role === "admin" ? ("admin" as const) : ("member" as const) }) },
});
// ctx.auth.require().claims?.role: "admin" | "member" | undefined; fromAuth("tenant"): a type error
```

`ember.claims` runs in the `Auth` object: when a JWT is minted, and in every check of a session (a call with a session
token, a cookie or an API key, and each `sensitive` one). A JWT keeps what it was minted with until it expires (5 minutes
by default); a check of the session gives the claims of now. When the function throws, no JWT is minted and a check
answers 503 `auth_unavailable`: a caller never runs without the claims. An `APIError` of your own is no exception (only
`/token` answers with it): to keep a user out, end the session or ban the user, or return a claim that your functions
refuse. The function has `ember.fetchTimeoutMs` as a whole (10 s by default), then it counts as a throw. What it returns
is JSON, as in a JWT: a `Date` becomes a string, a function or a `bigint` is a throw. In an app with `ember.claims` a request with
only cookies costs one `Auth` call, since Better Auth's cookie cache does not have them; send the JWT to save it. A
WebSocket has the claims of its token until that token's next one, and one opened with a session token or an API key
has its shard ask for them again before `ember.jwtTtl` is over: either way a changed claim counts within `jwtTtl`
(`sensitive` mutations go by the claims of now). That costs an `Auth` call per token and shard each `jwtTtl` while the
socket has traffic. It is no use of an API key, and it extends a session only when the client itself sent something
since the last time: a tab that only listens does not keep its session alive (one that sends a JWT does, since it asks
`/token` for the next one). A custom `verify` hook around this one has to pass its second argument on, and `renews` too (and `shardOf` with
several Auth shards, so that one which does not answer holds back only its own tokens):
without `renews` a socket opened with a session token ends after `jwtTtl`, and its client has no other token to send. While the `Auth` object cannot answer, such a socket goes on
until its claims are too old, holds everything for up to 30 s, and then reconnects. With `remoteAuth`, a session
token is exchanged for a JWT at the origin's `/token` at each check, so it has the claims of the origin's JWTs.
An API key that the api-key plugin keeps in its own `customStorage` cannot be asked about by its id: its socket ends
after `jwtTtl` with `auth_expired`. Exchange such a key for JWTs at `/token` and connect with those.

**`ember.claims` must not call this app with the session it is given** (`session.token`, its cookie). That call needs the
very claims the function is making, so each waits for the other, until the time above is over: nobody gets a token. Read
what you need from the user or the session (`user.additionalFields`, which a function writes through
`ctx.authCommands` or `ctx.authAdmin`), or call an HTTP route of the app that takes a secret of its own instead of the
session.

A custom claim that reuses a built-in name (`email`) replaces it (`ember.claims` is spread last), so that
name is typed as either value (`string | number` for `email: 123`).
Registered JWT names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`) returned by `ember.claims` are dropped: Ember
sets them itself (under `ember dev` it says so once).

On the client, any Better Auth client works against `/api/auth/*`; `@freecorps/ember-react-native` has
`createEmberAuthClient` (session in SecureStore, JWTs for Ember).

## Entry points

| Import | What it is |
|---|---|
| `@freecorps/ember-auth` | `defineAuth` (value or `(env) => options` form) for `auth.config.ts`, `onShard` (the app's functions from its callbacks, [below](#calling-the-app-from-a-callback-onshard)), plus the config and codegen helpers the CLI uses |
| `@freecorps/ember-auth/worker` | `emberAuth` (the `Auth` Durable Object and the verify hook), `remoteAuth({ from })` (verify against another project's auth: SSO), `createVerifier`, `turnstileGate`, `doSqliteAdapter` |
| `@freecorps/ember-auth/lazy` | `emberAuthLazy`: what the generated Worker uses, so Better Auth and `auth.config.ts` load only in the `Auth` object and on `/api/auth/*` |
| `@freecorps/ember-auth/remote` | `remoteAuth` alone, with no Better Auth in its import graph: what the generated Worker uses for SSO (`auth.from`) |
| `@freecorps/ember-auth/plugins` | re-export of `better-auth/plugins` |
| `@freecorps/ember-auth/react-start` | `emberAuthReactStart`, `keepTokenPrivate`: a TanStack Start app's server ([below](#tanstack-start)) |
| `@freecorps/ember-auth/react` | `EmberAuthProvider`, `useBetterAuthToken`: the browser's tokens from a Better Auth React client |
| `@freecorps/ember-auth/reserved-tables` | `RESERVED_AUTH_TABLES`, `isReservedAuthTable`: the table names an app may not use with auth, with no Better Auth in its import graph: what `ember codegen` and `ember migrate convex` share |
| `@freecorps/ember-auth/session-lookup` | `signSessionLookup` / `verifySessionLookupRequest`: the origin side of the signed session check a backend you are moving away from answers |
| `@freecorps/ember-auth/test` | `register(t)`: Better Auth's rows in a `convexTest` ([below](#testing-a-suite-that-comes-from-convex)) |

## TanStack Start

Pages rendered on the server as their visitor, and live in the browser without a second download. The whole app is
[`examples/tanstack-start`](https://github.com/freecorps/ember/tree/main/examples/tanstack-start); its four pieces are:

```ts
// src/lib/auth-server.ts
import { emberAuthReactStart } from "@freecorps/ember-auth/react-start";
export const { getToken, handler } = emberAuthReactStart({
  url: process.env.EMBER_URL!, // Ember's Worker
  fetch: (request) => env.EMBER.fetch(request), // on Cloudflare: a service binding to it (see "The visitor's address")
});

// src/routes/api/auth/$.ts: the web app's own /api/auth/*, sent on to Ember
export const Route = createFileRoute("/api/auth/$")({ server: { handlers: { ANY: ({ request }) => handler(request) } } });

// src/start.ts: required. If you have one, add the first line to its list, as the first (see "src/start.ts")
export const startInstance = createStart(() => ({
  requestMiddleware: [
    createMiddleware().server(keepTokenPrivate),
    createCsrfMiddleware({ filter: (c) => c.handlerType === "serverFn" }),
  ],
}));

// src/routes/__root.tsx
const getAuth = createServerFn({ method: "GET" }).handler(async () => (await getToken()) ?? null);
// beforeLoad: const token = await getAuth(); on the server, ember.setAuth(() => token); return { token }
// component:  <EmberProvider client={ember}><EmberAuthProvider client={ember} authClient={authClient} initialToken={token}>
```

- **`getToken()`** gives the token of the page's visitor, `undefined` when nobody is signed in. It sends the page's
  cookie (and a bearer) to Ember's `/token`, once for each page. When Ember cannot say who the visitor is (out of reach, a
  5xx, no answer within 10 s), it throws: a signed-in visitor is not sent to the sign-in page by a network error.
- **`handler`** sends what is below `basePath` to Ember, and nothing else. Cookies and redirects come back as they are, and
  Better Auth checks the `Origin` of each call as it does without the web app in between.
- **`EmberAuthProvider`** starts from the page's token, so the socket opens as the visitor that the page was rendered for
  and the values in it are not downloaded again. After that it asks `/token` itself. `EmberClient` must be made without
  `auth`, and `EmberQueryClient` without `subscribeTo: "cached"`, which would subscribe before the token is there.
  `initialToken={null}` says that the server found nobody signed in: the page goes on as nobody. With no `initialToken` (an
  app with no server render) what the children call waits until Better Auth has said who is signed in: queries are loading,
  and a mutation runs as that user. Only an answer (a session, none, or a 401) says who is signed in. When
  `/get-session` fails (no network, a 5xx), that is still not known: `isLoading` stays `true`, nobody is signed out, and it
  is asked again, after 250 ms at first and at most 30 s later (also after a sign-in whose question fails). A question for the token that waits 10 s for all this
  fails (`auth_failed` in `onError`), and the client asks again. When the session says something new (another active
  organization, a new name), what is on the screen stays: calls wait for the new token, and only what its claims change
  starts over.
  It need not be on every page: after the last one for a client has left, a sign-out still ends what the client shows, and
  somebody else's sign-in makes it theirs, from another tab too. A sign-in after that sign-out waits for a
  provider to be on the page again, and something new in the session (another active organization) for that or for the
  next token. Call `close()` on a client that you drop: one that is still followed stays in memory while the user is
  signed in.

**Redirects.** `/token`, as `EmberAuthProvider` asks for it, follows none. The rest of Better Auth's client is yours, and it
does: a 307 or a 308 in front of your auth address would take a sign-in's password to where it points. Turn that off for
the whole client:

```ts
export const authClient = createAuthClient({ fetchOptions: { redirect: "manual" } });
```

Sign-in works as before, and a redirect is an `error` of the call. That goes also for a call that Better Auth itself answers
with one, such as `verifyEmail` with a `callbackURL`: the server has done its part, and the client reports an error. React
Native's own `fetch` ignores the option.

**Which address is whose.** Visitors only see the web app's address. Put it in `trustedOrigins`, and in `ember.json` as
`"auth": { "url": "https://app.example.com" }`: links in mails and OAuth callbacks are made from it, and their cookies
have to be set there. (`ember deploy` then reads the JWT keys through the web app. If that is not up yet, it warns, and the
next deploy does it.)

**`src/start.ts`.** Start refuses calls of server functions that come from another site, but does it by itself only while
the app has no `src/start.ts`. An app that adds the file has to add that check too, or another site can call its server
functions with the visitor's cookie: `createCsrfMiddleware` above, from `@tanstack/react-start`. If your app already has
the file, keep its list, put `createMiddleware().server(keepTokenPrivate)` first, and look whether `createCsrfMiddleware` is
in it.

**Caches.** The visitor's token is in the page, so a cache that keeps the page gives one visitor's session to another. A
page (or a server function's answer) with a token leaves with `Cache-Control: private, no-store`, and says the same in
the headers that a CDN reads before it: `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Netlify-CDN-Cache-Control`,
`Vercel-CDN-Cache-Control`, `Surrogate-Control` and `X-Accel-Expires`. `keepTokenPrivate` writes them
last, over any `s-maxage` of a route, a loader or a middleware after it. Without it `getToken()` throws, and so it does once
the page's headers are sent (a deferred loader); with `NODE_ENV=production` each is one warning instead, and the token is
given. Do not cache pages by a rule of the CDN that ignores these headers. A page without a token keeps its own headers.

**The token's life.** 5 minutes (`ember.jwtTtl`), wherever it is. A page that was being rendered when its visitor signed
out in another tab still has a token that works until it ends, as every token of that session does; `sensitive` functions
refuse it at once.

A sign-out in the page itself ends at once what the page uses. If Better Auth cannot say afterwards who is signed in (a
5xx), its `useSession()` keeps the session it had, and so does `isAuthenticated`; the page asks `/token` again, whose 401
ends the client's token. Only when `/token` does not answer either is this not known, and the client then has no token.

**The session's life.** Better Auth extends a session when it is used and a day has passed since the last time
(`session.updateAge`), with a new cookie. `getToken()` never does, since that cookie would not reach the browser. The
browser's own `/get-session` does (`authClient.useSession()`, which `EmberAuthProvider` uses), on the first page of the day.

**The visitor's address** is what Better Auth's rate limits count by, and what `session.ipAddress` and Turnstile get.

- Over a service binding (`fetch` above), the handler sends on the `cf-connecting-ip` that Cloudflare's edge wrote on the
  visitor's request, and no address that the visitor could have written. Cloudflare's documentation says nothing of this
  header over a service binding; it does arrive on Miniflare. Check `session.ipAddress` once after your first deploy.
- In every other case the handler sends no address: without `fetch`, and on a web server that is not behind Cloudflare's
  edge itself (Node, say, where a request has no `cf`). Ember then sees one address for all visitors: over the internet,
  that of the web app's server (for a Worker in another zone, by Cloudflare's docs, a fixed one of Cloudflare's), and over
  a binding none. So **all visitors share one bucket per path**: 3 sign-ins per 10 s for everybody together, and one
  visitor who keeps trying locks the others out. `session.ipAddress` and Turnstile's `remoteip` are not the visitor's
  either. See "Server-to-server callers" in [Better Auth plugins](#better-auth-plugins) for the ways out, and
  [#723](https://github.com/freecorps/ember/issues/723).
- A rate-limit rule of your own for every path (`"/**"` in `rateLimit.customRules`) counts `/token` and
  `/get-session` too. In the shared bucket one visitor could then make `getToken()` throw for all: leave both out, with
  `"/token": false, "/get-session": false` before that rule.
- If your `fetch` goes over the internet instead of a binding, the header is Cloudflare's to write ([its
  rules](https://developers.cloudflare.com/fundamentals/reference/http-headers/)): expect the shared bucket too.
- The handler drops `x-real-ip`, `x-forwarded-*`, `forwarded` and every other `cf-*` header always. Inside one zone
  Cloudflare makes a Worker's `cf-connecting-ip` out of the `x-real-ip` it sends, which would be the visitor's to choose.

## Better Auth's data in your functions

Better Auth's tables live in the `Auth` object. Your functions reach them in four ways:

| You want to | Use | Where |
|---|---|---|
| read an organization's members, teams, invitations or subscriptions | the `auth:*` tables (`ember.replicate`) | queries and mutations of the organization's shard |
| write Better Auth's rows together with your own | `ctx.authCommands` | mutations |
| read or write them and have the result at once | `ctx.authAdmin` | actions |
| run code when one changes | triggers on `auth:*` tables, session events | mutations Ember runs for you |

### Writing from a mutation: `ctx.authCommands`

The mutation commits, then its shard sends the write to the `Auth` object, which applies it once through Better Auth's
adapter and your database hooks. If the mutation throws, nothing is sent.

```ts
// ember/members.ts
import { authCommandResult, fromAuth, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalMutation, mutation } from "./_generated/server";
import { errors } from "./errors"; // yours: defineErrors({ NotOwner: ... })

/** Makes the user who accepts an invite link a member. The link decides the organization, so this is internal. */
export const join = internalMutation({
  shard: "org",
  args: { userId: v.string(), organizationId: v.string() },
  handler: (ctx, { userId, organizationId }) => {
    ctx.authCommands.member.create(
      { organizationId, userId, role: "member", createdAt: ctx.now },
      { onComplete: internal.members.joined },
    );
  },
});

export const joined = internalMutation({
  shard: "org",
  args: authCommandResult,
  handler: (_ctx, result) => {
    if (!result.ok) console.warn("join failed", result.error?.code); // "Conflict", "USER_NOT_FOUND", ...
  },
});

export const rename = mutation({
  shard: { org: fromAuth("org") }, // the caller's active organization, never one they name
  args: { name: v.string() },
  handler: (ctx, { name }) => {
    const { subject } = ctx.auth.require();
    const me = ctx.db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", subject)).first();
    if (me?.role !== "owner") throw errors.NotOwner();
    ctx.authCommands.organization.update([{ field: "id", value: me.organizationId }], { name });
  },
});
```

- **The write is not there yet when the mutation returns.** `create` answers the new row's id (`rowId`) at once; the
  row reaches the `auth:*` tables moments later. What it came to is `onComplete`'s to say; without one, a failure is
  logged.
- **The shard decides what may be written**, and the `Auth` object checks it. `global:main` writes any row. An
  organization's shard (`org:<id>`) writes that organization's rows, and another's answer `NotFound`. A user's shard
  writes that user's, once you name its kind in `ember.commands.userShard`. Every other shard is refused.
- **Check the caller yourself.** A command has its shard's authority, not the caller's.
- **An id is text**, here and in the `auth:*` tables, also with Better Auth's integer ids (`generateId: "serial"`): `"5"`,
  never `5`. With those the database draws the id, so neither this nor `ctx.authAdmin` can `create`: use Better Auth's API.
- **It is a raw write.** `member.delete` leaves the user's `teamMember` rows, which Better Auth's own endpoint also
  deletes: delete those too, or the user is back in their teams if they are added again.

### Reading and writing from an action: `ctx.authAdmin`

```ts
// ember/support.ts
import { v } from "@freecorps/ember-server";
import { internalAction } from "./_generated/server";

export const userByEmail = internalAction({
  shard: "global",
  args: { email: v.string() },
  handler: async (ctx, { email }) => ctx.authAdmin.user.findOne([{ field: "email", value: email }], { select: ["id", "name"] }),
});
```

- `findOne`, `findMany` (100 rows by default, at most 1000) and `count` read; `create`, `update`, `delete` and
  `deleteMany` write and answer the result.
- It follows the same rule: the action's shard decides. **An action without a `shard`, and one an HTTP route calls, can
  run on `global:main`, which reads every row.** Make it internal, check the caller, or take the shard from their token.
- Secret fields (session tokens, password hashes, provider tokens) never leave the `Auth` object.

### Calling the app from a callback: `onShard`

A callback or a hook of `auth.config.ts` runs in the `Auth` object, where there is no `ctx`. `onShard(env, shard)` calls
the app's queries and mutations, internal ones too, on the shard you name:

```ts
// ember/auth.config.ts
import { defineAuth, onShard } from "@freecorps/ember-auth";
import { internal } from "./_generated/api";

export default defineAuth((env) => ({
  emailAndPassword: {
    enabled: true,
    sendResetPassword: async ({ user, url, token }) => {
      await onShard(env, "global:main").runMutation(internal.mails.queueReset, { to: user.email, url }, { key: token });
    },
  },
}));
```

- **Give a `key` to what must happen once.** Better Auth may run a callback again, and a call whose answer was lost may
  have run. With the same key on the same shard the mutation runs once, and later calls get its first answer. The shard
  remembers a key for at least 7 days. A call that threw changed nothing, and runs again.
- Each call is a transaction of its own, not part of Better Auth's: a sign-up that fails later does not undo it.
- The function has no identity (`ctx.auth.getUserIdentity()` is `null`). Pass what it needs as arguments, and make it
  internal: nobody checked who asks.
- The shard is a full name, `global:main` or `` `org:${id}` ``. There is no `runAction`: a mutation schedules one, with
  `ctx.scheduler.runAfter(0, …)`.
- **Better Auth may answer success when an email could not go out.** It only logs what `sendResetPassword`, and the
  verification email of a sign-up or a sign-in, reject with. That is one more reason to queue the email in a mutation:
  the job that sends it can try again, and the app can see that it failed.
- In a `convexTest` it calls the test's own app, with the same rules.

### When an organization's rows change

`ember.replicate.organization` copies an organization's rows into its shard, where `defineTriggers` sees each change.
With `@better-auth/stripe`, `subscription: true` adds its subscriptions:

```ts
// ember/auth.config.ts
ember: { replicate: { organization: true, subscription: true } },
```

```ts
// ember/triggers.ts
import { defineTriggers } from "./_generated/server";

export default defineTriggers({
  "auth:subscription": (ctx, change) => {
    if (change.newDoc?.status === "past_due") console.warn("past due", change.newDoc.referenceId);
  },
});
```

- The trigger runs after Better Auth's write, so it cannot undo it. Two quick changes may arrive as one.
- Only an organization's subscriptions are copied. Read a user's with `ctx.authAdmin.subscription` on `global:main`.
- The row carries Stripe's ids (`stripeCustomerId`, `stripeSubscriptionId`, `stripeScheduleId`): return the fields a
  page needs, not the whole row.

### When a user signs in or out: session events

```ts
// ember/auth.config.ts (with: import { internal } from "./_generated/api")
ember: { replicate: { events: { session: { to: (s) => `user:${s.userId}`, fn: internal.sessions.onEvent } } } },
```

```ts
// ember/sessions.ts
import { authSessionEvent } from "@freecorps/ember-server";
import { internalMutation } from "./_generated/server";

export const onEvent = internalMutation({
  shard: "user",
  args: authSessionEvent,
  handler: (ctx, event) => {
    switch (event.kind) {
      case "create": // event.session: id, userId, createdAt, expiresAt, ipAddress, userAgent, ...
      case "update": // only with kinds: ["create", "update", "delete"]
      case "delete":
        break;
      case "sessionsResync": // some events were lost: event.sessions are the user's sessions now
        break;
      case "userGone": // the user's last event
        break;
    }
  },
});
```

- One user's events come in order, each applied once. The session's token is never in one.
- Handle `sessionsResync`: replace the sessions you hold for the user with its list (add only, if it says `truncated`).
- A handler that throws is tried again and holds back that user's events only. `ember auth events skip <userId> --kind
  session` passes one that can never succeed.

The complete rules, error codes and limits are in contracts.md: "Auth commands", "Session events", "`ctx.authAdmin`" and
"Organizations in the org shard".

## Origins

`defineApp({ origins })` lists the other origins whose pages may call the app's functions over HTTP. Better Auth gets the
same origins, after the ones of your `trustedOrigins`; what you write in `trustedOrigins` is not added to `origins`. So a
listed origin may also do what Better Auth 1.7 lets a trusted one do. List only origins whose pages you control, and put
each whole origin in one variable (`env.WEB_URL`), not a part of it: without the part, a name is left that somebody else may
own. A part that is not set, or empty, makes its entry an error.

- **Send requests with the visitor's session cookie** to `/api/auth/*`: they pass the check of the `Origin`. The browser
  decides whether the cookie goes along. It is `SameSite=Lax` by default, so it goes from another subdomain of the same
  site and not from another site. The page cannot read the answers: `/api/auth/*` sends no CORS header. That also stops
  a call with a JSON body, whose preflight is not answered. A call without a body goes through (`/sign-out`,
  `/revoke-other-sessions`), and so does a sign-in sent as a form. So a listed subdomain that somebody else takes over can
  sign your visitors out, or in to another account.
- **Be redirected to** after a sign-in, a sign-up or a mail's link: `callbackURL`, `errorCallbackURL`,
  `newUserCallbackURL` and `redirectTo`. Some of these addresses get a token in the URL (a password reset's).
- **With the plugin:** `oauthPopup` opens for its pages and hands them the outcome, the session's token included;
  `oAuthProxy` takes it for the address where a sign-in ends; `@better-auth/passkey` accepts a passkey used on its pages;
  `@better-auth/sso` accepts it as a place to go to after SAML, and as an identity provider's address even when that is on a
  private network; `@better-auth/oauth-provider` accepts a client's keys (`jwks_uri`) from it; `@better-auth/stripe` sends
  the visitor there after a checkout or the billing portal (`successUrl`, `cancelUrl`, `returnUrl`).

What a cookie is made with does not change. An app whose sign-in is another project's (`auth.from`) has no Better Auth of its
own: list the origin at that project too, if its pages go there to sign in. In a Worker of your own, give it to
`emberAuth(config, { origins: app.origins })`.

## Better Auth plugins

Ember pins Better Auth to a minor version (`~1.7.28`; tested with 1.7.28). Plugins go in `plugins` as in any Better
Auth app:

```ts
// ember/auth.config.ts
import { defineAuth } from "@freecorps/ember-auth";
import { twoFactor, username } from "@freecorps/ember-auth/plugins"; // = better-auth/plugins, at Ember's version
import { passkey } from "@better-auth/passkey";                        // npm install @better-auth/passkey@~1.7.28

export default defineAuth({
  emailAndPassword: { enabled: true },
  plugins: [twoFactor(), username(), passkey({ rpID: "example.com", rpName: "Example" })],
});
```

- **Versions.** Install `@better-auth/*` packages at the same `~1.7.x` as Ember's `better-auth`. They declare
  `better-auth ^1.7.<patch>` as a peer, and two copies of Better Auth or `better-call` in one bundle break the plugin's
  errors and schema checks.
- **Tables are automatic.** A plugin's tables and fields come from Better Auth's own schema. `ember codegen` types them
  as read-only `auth:<model>` tables (`Doc<"auth:passkey">`), and the `Auth` object creates them on its first boot
  after the deploy. You do not run a migration step. Changes are additive: new tables, new columns and indexes. A
  change that could lose data stops the boot with `AuthMigrationError` and changes nothing. That covers a column's
  type, a removed `NOT NULL` column, a new required column on a non-empty table, and a changed foreign key.
- **What Ember sets, and refuses from you:**
  - `database`, `secret` and `secondaryStorage` are Ember's. Setting one in `auth.config.ts` is an error. Rate limits
    are stored in the `Auth` object's SQLite.
  - **Rate limiting is on in a deployed app** (`ember deploy`, or a Worker that embeds the runtime) and off under
    `ember dev`, whatever `NODE_ENV` says. Only `ember dev` sets the var that turns it off (`EMBER_LOCAL_DEV=1`);
    `EMBER_ENV` plays no part. Change it in `auth.config.ts`: `rateLimit: { enabled: false }` turns it off everywhere,
    `rateLimit: { enabled: true }` turns it on in `ember dev` too, and `window`, `max` and `customRules` tune it.
    - **The rules** are Better Auth's: 3 requests on sign-in (`/sign-in/*`, the anonymous plugin's
      `/sign-in/anonymous` included), sign-up, password change and email change; 3 on password reset and verification
      emails with a 60 s window; 100 on every other endpoint, with a 10 s window. "3 per 10 s" is shorthand: a bucket
      counts requests per client IP and path, and starts over only once a whole window has passed since the last
      request it let through, so steady traffic just under the window is refused too. Many people behind one address
      share a bucket: office, school or event Wi-Fi, carrier NAT. A refused request answers 429 with
      `X-Retry-After` (seconds, a non-standard header). It signs nobody out: where `/token` is limited too, the client
      asks for a token again when that time is over. In a sign-in form, Better Auth's client gives `error.status` 429.
    - **Not limited:** `/get-session`, `/token` and `/ok`. The first two already need a valid session token, and are
      what every client, SSR proxy and `remoteAuth` satellite calls to refresh its JWT; `/ok` is the health check.
      Ember sets them as `customRules: { <path>: false }`, and a `customRules` key of yours that matches the path wins:
      a `/**` rule of yours also covers `/token`, `/get-session` and `/ok`, so name them `false` before it if they
      should stay exempt. Requests no endpoint serves (unknown paths, CORS preflights) never reach the limiter: they
      answer 404 and write nothing. Server-side calls (`auth.api`) are never limited.
    - **Routes with a path parameter.** Better Auth counts each value apart, so made-up values were never refused. Here
      these have one bucket per address for all values that have the same limit: `/reset-password/:token`,
      `/callback/:id`, `/callback/:id/oauth-proxy`, and of the SSO plugin `/sso/callback/:providerId`,
      `/sso/saml2/sp/acs/:providerId`, `/sso/saml2/sp/slo/:providerId` and `/sso/saml2/logout/:providerId`. Every other
      route keeps a bucket for each value: `/scim/v2/*`, where an identity provider sends many users from one address, and
      the endpoints of your own plugins (`/x/:id`; limit those where they run, if a value there is a guess).
      A rule of yours matches the path as it came: `/callback/github` has a bucket of its own then, and what
      `/callback/g*` matches is counted apart from the rest. With `storage: "memory"` or `"secondary-storage"` each value
      has a bucket of its own on every route.
    - **The client IP** is Cloudflare's `cf-connecting-ip`, never the client-chosen `x-forwarded-for`.
      `advanced.ipAddress.ipAddressHeaders` replaces it (an empty list counts as unset here, where Better Auth would
      fall back to `x-forwarded-for`). The same option decides `session.ipAddress` and the api-key plugin's request
      logs, which now come from `cf-connecting-ip` too, and the Turnstile gate's `remoteip`. A request without that
      header (a service binding, say) counts against one bucket per path shared by all such requests.
    - **Server-to-server callers** are keyed on their own address: an SSR or BFF backend calling `/api/auth/*` for its
      users, an OAuth relying party, a SCIM client. Per Cloudflare's documentation (not verified here), a Worker
      calling another zone's Worker carries a fixed Cloudflare IPv6 address in `cf-connecting-ip`, which Better Auth
      groups by /64, so every such caller would share one bucket. Opt such paths out with `customRules`, point
      `ipAddressHeaders` at a header your backend sets and the edge cannot forge, or set `enabled: false`.
    - **Cost:** every limited request reads its bucket in the `Auth` object; one it lets through also writes the row,
      and a refused one writes nothing. Expired buckets are pruned when a window starts over, over an index
      (`rateLimit(lastRequest)`). A refused sign-in or sign-up still costs its password work: the Worker fetches the
      stored hash and runs scrypt before the `Auth` object refuses the request (#288).
  - Ember adds `jwt()` (5-minute tokens verified in the Worker), so adding your own `jwt()` is an error. Ember also adds
    `bearer()` when you leave it out (yours is kept).
  - `session.cookieCache.strategy: "jwt"` is refused. Use `"compact"` (the default) or `"jwe"`.
    `advanced.cookiePrefix` is the project name.
  - `captcha()` and `ember.json` `auth.turnstile` are mutually exclusive. Prefer `auth.turnstile`: it runs Turnstile in
    the Worker before any password work, with the plugin's routes and responses.

### Compatibility

Every plugin below is tested end to end in workerd. Each test goes through the Ember Worker to a real `Auth` object
with `strictHashing` on, and ends as an Ember identity in `ctx.auth`. The flows and notes for the plugins of
`packages/auth/test/plugins` are in contracts.md,
["Better Auth plugins: tested flows"](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md#better-auth-plugins-tested-flows-l3).

| Plugin | Verdict | What to know |
|---|---|---|
| `@better-auth/api-key` | ✅ | With `enableSessionForAPIKeys: true`, a client trades the key for an Ember JWT at `<basePath>/token` |
| `@better-auth/passkey` | ✅ | |
| `@better-auth/sso` (OIDC, SAML) | ✅ | The IdP's endpoints must be in `trustedOrigins`. `samlify` is CommonJS (see below) |
| `@better-auth/oauth-provider` | ✅ | The project as an OAuth 2.1 / OIDC provider. Its tokens do not open `ctx.auth` (`aud` is the client) |
| `@better-auth/scim` | ✅ | Map groups to org roles in `projection.reconcileUser` |
| `@better-auth/stripe` | ✅ | `Stripe.createFetchHttpClient()`; the webhook secret comes from `env` (function form of `defineAuth`) |
| `@better-auth/expo` | ✅ | The app scheme goes in `trustedOrigins` |
| organization, twoFactor, username, phoneNumber, magicLink, emailOTP | ✅ | In `test/flows.test.ts` and `test/passwords.test.ts`. Their password endpoints are hashed in the Worker. Organizations can be copied into org shards (`ember.replicate`) |
| anonymous, admin, multiSession, oneTimeToken, customSession, lastLoginMethod, deviceAuthorization, openAPI, oneTap | ✅ | `customSession` does not affect Ember's own session checks |
| haveIBeenPwned | ✅ | The range API is called from the `Auth` object (outbound `fetch`); a rejected password still costs one hash in the Worker |
| siwe | ✅ | You supply `verifyMessage` (for example with viem). The tests use a fake wallet, so secp256k1 on workerd is not exercised |
| genericOAuth | ✅ | With `discoveryUrl`, discovery no longer holds the `Auth` object at boot: it runs in the background, other auth requests are served at once, and a sign-in through that provider waits for it (up to the shorter of the plugin's own 10 s retry timeout and `ember.fetchTimeoutMs`, then a 502 `OAUTH_DISCOVERY_FAILED`; the next sign-in tries again), as do sign-out, `account-info`, `get-access-token` and `refresh-token` of an account of that provider (at most `ember.fetchTimeoutMs` in total). Setting `authorizationUrl`, `tokenUrl` and `userInfoUrl` instead still works and needs no discovery at all (the id_token is then not checked against the IdP's JWKS) |

### Third-party plugins

- **Password endpoints.** Ember hashes and verifies the passwords of the endpoints it knows (`PASSWORD_RULES`, checked
  against the installed Better Auth by a test). A plugin endpoint that takes a password must be declared, or it hashes
  inside the single `Auth` object (slow, and it serializes every auth request):

  ```ts
  ember: {
    passwordRules: {
      // hash: body fields holding new passwords
      "/my-plugin/set-pin": { hash: ["pin"] },
      // verify: the body field to check, and how the Worker finds the stored hash:
      // by "email" | "username" | "phoneNumber" (read from that body field, or from keyField) | "session"
      "/my-plugin/sign-in": { verify: { field: "secret", by: "email" } },
      "/my-plugin/confirm": { verify: { field: "currentPassword", by: "session" } },
    },
  }
  ```

  A rule for a path Ember already knows replaces the built-in one. `defineAuth` checks the shape and names the bad
  rule.
- **Secret fields on `user`.** Fields marked `returned: false` never leave the `Auth` object. If a plugin keeps a
  secret on the user row without that flag, list it in `ember: { hiddenUserFields: ["myPluginSecret"] }`. It is then
  kept out of the profile sync (`users.sync`) and of the `auth:user` tables (replicas and generated types). Codegen
  rejects a name that is not a field of `user`.
  A plugin that hides a field only as it starts (in its `init`) must be matched in `auth.config.ts`: with the profile sync
  or the replicas on, the `Auth` object refuses every call with `AuthFieldHidden`, which names the field, until it is.
  A field hidden in a later deploy is not sent from then on; what your tables already hold stays until you remove it.
- **Runtime.** The `Auth` object is a Durable Object on workerd with `nodejs_compat`, so a plugin must not need
  Node-only APIs beyond that (native addons, `fs`, raw TCP database drivers). Outbound calls use `fetch`. CommonJS
  dependencies are fine in a deploy, because `ember deploy` bundles the Worker with esbuild. A test runner may still
  need them pre-bundled: `packages/auth/vitest.config.ts` bundles `samlify` (the SAML library of `@better-auth/sso`)
  with esbuild for `@cloudflare/vitest-plugin`.
- **Table names.** App tables may not use the `auth:` prefix or a Better Auth model name (`user`, `session`,
  `organization`, `passkey`, `oauthClient`, `scimUser`… see `RESERVED_AUTH_TABLES`). That holds whether or not the
  plugin is enabled, so enabling one later never collides. A plugin's custom `modelName` is reserved too. Extend users
  with `user.additionalFields`.

### `strictHashing`

`emberAuth(config, { strictHashing: true })` makes the `Auth` object throw `LocalHashError` instead of hashing or
verifying a password itself. Turn it on in tests: if a flow passes, every password in it was hashed in the Worker,
which also catches a plugin endpoint that needs a `passwordRules` entry. Without it, such an endpoint still works but
runs scrypt in the `Auth` object, which shows up in `stats().localHashes`.

### Checking a plugin

Use [`packages/auth/test/plugins`](https://github.com/freecorps/ember/tree/main/packages/auth/test/plugins) as the
pattern. It has a Worker wired like the generated entry (`worker.ts`, with `strictHashing`), one `auth.config.ts`
holding every plugin, fakes for the third parties in the same isolate (`fakes.ts`, intercepting `fetch`, no network),
and tests that drive HTTP as a browser would. Each test ends by checking the Ember JWT in a shard (`ctx.auth`) and
what reached the profile outbox. `schema.test.ts` checks that the tables codegen sees are the ones the `Auth` object
migrated, and that secret fields are hidden.

## Testing: a suite that comes from Convex

`@freecorps/ember-auth/test` has the names of `@convex-dev/better-auth/test` (0.13.1), for the `convexTest` of
[`@freecorps/ember-testing/convex-test`](https://github.com/freecorps/ember/tree/main/packages/testing#readme):

```ts
import { register } from "@freecorps/ember-auth/test";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import schema from "../ember/schema";

const t = convexTest(schema, import.meta.glob("../ember/**/*.ts"));
const { adapter } = register(t); // before the first call of t
const now = Date.now();
const user = await t.run((ctx) =>
  ctx.runMutation(adapter.create, { input: { model: "user", data: { name: "Ana", email: "ana@gym.test", emailVerified: true, createdAt: now, updatedAt: now } } }),
);
```

`ember migrate convex` writes this in a Convex suite, in place of its `t.registerComponent("betterAuth", ...)`
([what it does](https://github.com/freecorps/ember/blob/main/docs/migrate-from-convex.md#tests)). A row is an `AuthDoc`, whose
fields are `unknown`; `BetterAuthTestApi<any>` is the type of an adapter that answers `any`, as Convex's.

It opens an auth database for the test, with the tables of the `ember/auth.config.ts` among the modules. It runs in
Node, and needs `@freecorps/ember-runtime` installed (`bun add @freecorps/ember-runtime`).

- **The calls** are `create`, `findOne`, `findMany`, `updateOne`, `updateMany`, `deleteOne`, `deleteMany`, `consumeOne`
  and `incrementOne`, with Convex's arguments and documents: `_id` and `_creationTime`, no `id`, dates as numbers. As in
  Convex's adapter, no default, transform or database hook of Better Auth runs, so give every required field.
- **Secret fields are answered** (`token`, `password`), as on Convex. `ctx.authAdmin`, the `auth:*` tables and the
  triggers never have them, in a test either.
- **Only the test's own code may call it**: `t.query`, `t.mutation`, `t.run`, and a function given to `t.query`,
  `t.mutation` or `t.action`. The app's functions have `ctx.authCommands` and `ctx.authAdmin` instead.
- **An organization's rows are in its shard when the call ends** (`ember.replicate`), and the app's triggers have run
  there. Within a `t.run` the shard gets them when the run ends. If the suite also calls the trigger's function by hand,
  it runs twice: remove that call.
- **`t.withIdentity({ subject, sessionId })`** of a session that the test wrote has the claims of Ember's token: `org`
  (the active organization), `sid`, `email` and those of `ember.claims`. A claim you give wins, also `org: undefined`.

**`ctx.authCommands` and `ctx.authAdmin`** work in the app's functions, through Better Auth itself, with your plugins and
database hooks:

```ts
await t.mutation(internal.members.join, { userId, organizationId }); // calls ctx.authCommands.member.create
await t.finishAllScheduledFunctions(vi.runAllTimers); // applies the command, then runs its onComplete
```

- A command is applied as a function scheduled for now is: by `finishAllScheduledFunctions`, or by
  `finishInProgressScheduledFunctions` once a timer has fired. The rows are in the organization's shard, and its triggers
  have run, before `onComplete` runs and before a write of `ctx.authAdmin` answers. In production they come a moment later,
  in no fixed order: do not count on it.
- A command that is tried again (a hook of yours threw, or took too long) says why on the console, once. With fake timers
  its waits pass at once, and it ends as `HookFailed`, as in production after ten tries and ten minutes. `ctx.authAdmin`
  answers `Unavailable` at the first.
- **The limits of time are production's**: 8 s for each try of a command with its hooks, 2 s for a call of `ctx.authAdmin`.
  With fake timers (`vi.useFakeTimers()`) what is late fails as there. What counts is what your hooks wait for with
  `setTimeout` and `setInterval`: neither how far the test moves its clock, nor work without a timer. A hook that waits for
  nothing and does not end within 2 s of real time fails too, once the clock gets to the limit. With real timers nothing
  fails, since a slow machine is no failure: the console says so once, as it does when a test fakes or restores the timers
  while a call runs. Not followed, so that a hook may be late without a word: what `node:timers`, `timers/promises` and
  `promisify(setTimeout)` give (they run in real time, where only the 2 s count), timers that a call finds real, then
  faked, then real again, and an interval or several waits beside a longer timer once `vi.runAllTimers()` passed the limit.
- **After `Unavailable` the hook goes on**, as in production, and the test's next call waits for its end. If it waits for a
  timer, the test has to move the clock there (`vi.runAllTimers()`, `vi.advanceTimersByTime(ms)`); the console says so
  after 2 s.
- A trigger that throws on such a row is printed, since no call is there to reject: the row waits for the next auth write.
- **`ember.shards`** of your config counts, and `convexTest`'s option `authShards` sets another number. With more than one,
  what a command, a read or a hook of yours may ask of the other shards is decided by the Auth object's own router
  (`CommandNotRoutable`, and more than 8 answers of other shards for one command is the hook's failure). A hook that needs one
  of those answers runs again from its start, as there.
- **What a test does not simulate** of several shards:
  - a shard that is down, slow or restarts, and two shards that race for one key, one user or one row;
  - rows that arrive late: a user's copy, a membership and a deleted user are known to every shard at once;
  - reads of SSO providers by their domain, in a hook or a command: refused here, also where production answers them;
  - rows of `verification`, `rateLimit` and `jwks` that the test wrote itself: each shard has its own of those, so a hook sees
    the ones that its own shard's hooks wrote, and the test's only by an id of that shard.
- **Two things do not run after a write**, and the console says so once: the profile sync (`users.sync`) and session events
  (`ember.replicate.events`). Call their functions yourself in a test that needs them.

### Before every option is ported

A suite runs while `ember/auth.config.ts` still has `todo("…")`s, as `ember migrate convex` leaves them. `register(t)` reads the
file as `ember codegen` does, and the console names what is missing, once per test file. The calls of the adapter, the copies in
the organizations' shards, the triggers and `t.withIdentity` work. What a missing option would decide is an error with its name:

- **Better Auth itself does not start**, since what is missing may be the hook that refuses: a command of `ctx.authCommands` and
  a call of `ctx.authAdmin` fail. If the app catches that error, the test's call fails all the same, or the next one does.
- **A model, a field or a copied table (`auth:*`) that is not there** is refused, and so is a claim that `ember.claims` makes of a
  field that is not there. Two things cannot be told apart, and the console says so: a function that reads such a field of a
  copied row (`user.plan`) finds it absent, and nothing checks that a row the test writes has a required one, or a unique one once.
- **An option of `ember` that says who has what** (`shards`, `replicate`, `claims`, `commands`, `hiddenUserFields`) as a `todo` fails
  the first call of `t`. One inside a function (`claims: () => todo("…")`) throws when it runs, as every `todo` in a callback.
- Outside this reading a `todo` throws as the file loads, so a test that imports `ember/auth.config.ts` itself fails until all are
  ported. A module of the app that imports it finds `undefined` for an option that is missing.

### "Directory import … is not supported"

If Vitest stops with this error at `@opentelemetry/semantic-conventions`, two things came together: a `@better-auth/core` up to
1.7.10, which imports that package, and a config that adds the `module` condition (`resolve.conditions`,
`ssr.resolve.externalConditions`), under which Node is given a build that it cannot load. The versions of Better Auth that Ember
works with do not import it: look for the old one with `npm ls @better-auth/core`, and update what brings it. Until then:

```ts
// vitest.config.ts
export default defineConfig({ test: { server: { deps: { inline: [/better-auth/, /@opentelemetry/] } } } });
```

### What differs from Convex

- **A trigger that throws does not undo the write.** The call rejects with the trigger's error, and says that the auth row
  was kept: on Ember the trigger runs after the write, in another object. The row then holds back the organization's
  later ones, whose calls reject too, until the test does one of two things: change the row (`updateOne`) to one that the
  trigger takes, or delete it (`deleteOne`). The shard gets the row as it is then, not the versions that it refused.
- **A user who is in no organization reaches no shard**, so a trigger on `auth:user` does not run for them until they
  become a member. The console says so, once per test.
- **The tables have references.** A `member` of a user that does not exist is refused, and deleting a user deletes their
  sessions, accounts and memberships. A second `member` row of one person in one organization is refused too, as in
  production.
- **`onCreateHandle`, `onUpdateHandle` and `onDeleteHandle` are refused**: triggers are in `ember/triggers.ts`.
- **The order of rows.** Without `sortBy` they come in the order they were written; Convex's may come in the order of an
  index. With a `sortBy` that no index of the component serves they come sorted; Convex's come unsorted, with
  `unservedSort` in the answer.
- **A row whose sorted field changes between two pages** of a `sortBy` may come again in Convex, and does not here.
- **A page has `numItems` rows while there are as many.** Convex's may have fewer, or none, when a filter that no index
  serves reads more than 200 rows for it: go on until `isDone`, as there.
- **A field set to `null` is absent** in the document that comes back, and `gte null` and `lte null`, which on Convex tell
  the two apart, are refused. So is a date with a fraction of a millisecond, which Ember's tables do not hold.
- `updateOne` that finds no row answers `null`, as 0.13.1 does; versions up to 0.12.7 threw.

## Worth knowing

- `ember.json` `auth.from` points a project at another project's auth (SSO): no `Auth` object there, tokens are
  verified through the issuer's JWKS.
  A session token needs the origin's `/api/auth/token`, where it is exchanged for a JWT. An origin that has JWTs of its
  own making and no such route: its session tokens are refused (401). Serve the route or send the JWT, or set
  `auth.sessionsWithoutClaims: true` if no function goes by a claim that only the JWTs have.
  - **An issuer of its own** (`jwt.issuer`, or another hostname than `auth.from`'s): set `auth.issuer` in `ember.json` to
    the `iss` of its JWTs.
  - **Rate limits at the origin.** Every check of a session token is a request to its `/token` from a few of Cloudflare's
    addresses, so a limit per address counts all users as one. An Ember origin exempts `/token` and `/get-session`. A
    plain Better Auth one needs `rateLimit: { customRules: { "/token": false, "/get-session": false } }`.
  - **A limit here**: after 120 session tokens of one client address (IPv6: of one /64) that the origin refused within a
    minute, no more of that address are asked about until the minute is over: HTTP 429 with `Retry-After`, and nobody is
    signed out. Tokens that were good within the last 10 minutes are not held back. Each isolate counts for itself, so it is
    a brake and not a guarantee. `auth.refusedChecksPerMinute` in `ember.json` is another number, or `false` for no limit.
    - **Change it if a server of yours calls Ember for its visitors** (SSR on Node or Vercel, a backend for the page, a
      reverse proxy outside Cloudflare) with their session tokens. All of them then come from that server's address: one
      visitor's 120 bad tokens within a minute answer 429 to every visitor whose token is new to that isolate. Set `false`,
      or a number that all of them together do not reach, and limit by visitor in that server. A Worker that calls over a
      service binding and sends on the visitor's `cf-connecting-ip` needs no change.
    - **A proxy Worker of the same zone** must drop the `x-real-ip` that a visitor sends (`x-forwarded-*` too): Cloudflare
      makes `cf-connecting-ip` out of it there, so a visitor could escape the count or use up another's.
    - **The same token counts each time.** A tab that keeps asking with a session that ended can hold back others behind its
      address, while their tokens are new to that isolate.
    - **Not counted:** the bearers of your own HTTP routes (`ember/http.ts`), about each of which the origin is asked, and
      what the origin or a firewall answers with 400, 403 or 431, which is no refusal of a session.
    - A burst can pass the limit, and with shards a client that can name them has a count in each isolate. An older
      `@freecorps/ember-runtime` or `@freecorps/ember-auth` ignores the setting and says nothing.
  - **Redirects**: one is followed, to the same scheme, host and port (a slash at the end). To another address none is,
    but for `/jwks`: `auth.from` is the address that answers, not one that leads there.
  - **Time**: a check of a session token has 8 s, whatever it asks of the origin; then it could not be made (503).
- **An integer id is never given twice** (`advanced.database.generateId: "serial"`), not even the newest one once its row
  is deleted, so ids can have gaps. What Ember does not know: on an `Auth` object from before this version, an id whose
  row was deleted then and that nothing in the object names any more; and a row that your own SQL replaces (`REPLACE`).
  After a restore of the object to an earlier time the ids go on after a gap. Ember sees a restore by a change of the
  object's bookmark, which Cloudflare does not document as a mark of one, and which also changes without one, at nearly
  every start after 80 s or more without activity. So there are two gaps:
  - **By the time**, at such a start: 1,000 ids for each second since the last change (4,000 for sessions and
    verifications), at least a minute's and at most a whole gap. One object creates fewer than that. However many the
    starts are, that is up to 86 million ids a day, and 2^31 after some 25 days (6 for sessions and verifications).
  - **A whole gap**, 16.7 million (2^24), and 4.3 billion (2^32) for sessions and verifications, for each change since the
    first, when the time does not say enough: after a restore to before the last change, a clock that went back, a bookmark
    that cannot be read or does not come within 2 s (once, until it can be read again), and the first change after a
    rollback to a version that did not keep the time. Then the ids go up at once by all that the short gaps left out.

  So do not keep these ids in a 32-bit column. Once they have passed 32 bits, make the column wider: ids never come down
  again. Text ids, the default, are not affected. An id could still be given twice after a restore that erases more rows
  than such a gap: a loop of your own code can create that many in a few seconds.
  **After a restore that erased an import** (`importUsers`, `importAuthTables`), the next sign-up can get an id that an
  imported person had. Imported rows keep their ids, so one row can be further away than any gap (it is the distance
  between the ids that counts, not how many rows there are), and the restored object cannot know of it. **So before
  sign-ups open again, import again**, or import into each table one row with an id above every id that table had: new
  ids go on above it, also once you delete it. **Make that import, and any first one, with `existing: "refuse"`**
  (`importAuthTables({ tables, existing: "refuse" })`, and the same in `importUsers`): if a row of the call has an id that
  is there already on another row, nothing of the call is written, and the error names the tables and ids.
  - A row that is there with the same values, in every column you give, is the same row and is skipped. So a call whose
    answer was lost can be made again as it was. Values are compared as they are read back, so it does not matter that
    Better Auth stores some in another form (a username in lower case, a date as text). One kind of column can never be the
    same: your own with a `transform.input` that gives another value each time and no `transform.output` that undoes it,
    such as a salted hash. Leave that column out when you call again.
  - A row that changed here since (a new email, a renewed session) is refused too, as nothing tells it from another
    person's. Look at the ones named, leave out those that are the same, and call again.
  - A number that an earlier version stored in a text column is there as `12345.0` (below), and is named too.
  - Each call stands alone: what earlier calls wrote stays. Send users and organizations first, and stop at the first
    refusal: a later call with only accounts cannot know that their user was refused.

  Without the option, if somebody signed up before that and has an imported person's id, the import skips that person, as
  any row whose id is there, and **their accounts and memberships go to the one who has the id now**, who can then be
  signed in to with the old password. The answer names such ids in `maybeTaken`, by table, and the rows of the same call
  that went to them in `dependents`, and so does a warning in the log (users, accounts, sessions, organizations and members; a team, an invitation or a
  verification has no key to tell it by). An id there can also be the same person, with an email changed since. Read it
  before you let anybody in.
  **Numbers in text columns:** a number that an import gives for a text column, such as the `accountId` of a GitHub
  account, is stored as that text. Before, it was stored as `12345.0`, and that person's sign-in did not find the account.
  An id above 2^53 has to come as text: as a number it is refused, since JavaScript has rounded it. This finds the rows
  of an earlier import, in the `Auth` object's SQLite:

  ```sql
  SELECT "id", "userId", "providerId", "accountId" FROM "account"
  WHERE "accountId" GLOB '[0-9]*.0' OR "accountId" GLOB '[0-9]*e+[0-9]*';
  ```

  This corrects those that end in `.0`, but for the ones whose person has signed in since and got a second account:

  ```sql
  UPDATE "account" SET "accountId" = substr("accountId", 1, length("accountId") - 2)
  WHERE "accountId" GLOB '[0-9]*.0' AND "accountId" NOT GLOB '*[^0-9.]*' AND NOT EXISTS (
    SELECT 1 FROM "account" AS other WHERE other."providerId" = "account"."providerId"
      AND other."accountId" = substr("account"."accountId", 1, length("account"."accountId") - 2));
  ```

  What the first query still finds needs you: with an `e+` the last digits are lost, so take the id from the old database;
  with a second account, decide which of the two users stays, and delete the other account's row.
  **Before the upgrade of an app with integer ids** from a version without this rule, check the columns and the code that
  keep one in 32 bits: at the first start after it, the ids can go up by a large number at once (a bookmark's field above
  100 is some 2 billion).
- **An `Auth` object restored to an earlier time** (with Cloudflare's own point-in-time restore: Ember has no command for
  this object) sends every organization's shard its rows again, at its next start. Members who joined after that time leave
  the shard, and changes made since the restore arrive. Three things need you:
  - **A restore from before this version, or to a time before its first start, needs one resync by hand:**
    `POST /api/_ember/replicas/resync` with `{ "all": true, "source": "auth" }` and the admin token. Until then a member who
    is removed can keep their access in the organization's shard.
  - An organization that was created after that time is gone from the `Auth` object, and its shard keeps its rows.
  - Ember sees a restore by a change of the object's bookmark, which changes without one too, at nearly every start
    after 80 s or more in which nothing ran in the object. Measured on Cloudflare: an object called every two minutes
    changed at each of 67 calls, and one that also had an alarm every 30 s at none of 332. So while an `Auth` object
    with organizations to keep up to date is in use, Ember sets it an alarm every 30 s, until 10 to 15 minutes after the
    last call. That costs $0.2 to $0.35 a month for an object in use all the time by Cloudflare's prices, however many
    organizations there are ($0.5 to $0.65 for each of several Auth shards), nothing for one that nobody uses, and there
    is none in `ember dev`. **What is left is the first call after a longer pause**: then each organization's shard is
    sent its rows once more. Where nothing was wrong **no copied row changes and no trigger on one runs**, but it is not
    free:
    - One delivery for each organization (a few for a large one), which wakes its shard: 1 with one organization, 2,000
      with 2,000.
    - In each shard, a live query runs again when it calls `ctx.db.replicaStatus` or reads a whole table copied from the
      `Auth` object. One that reads certain rows, by id or by an index with `eq`, does not. Subscribers get nothing when
      the result is the same; a query that returns the `updatedAt` of `replicaStatus` is pushed.
    - An organization with more than 200 copied rows also writes, and then deletes, one small row for each of them.
    - **With session events**, every app shard that ever got one is told too. It asks for the sessions of every user it
      holds, and your subscriber runs once for each of them with `sessionsResync`, also when nothing changed.

    Each time logs `the bookmark generation went from … to …` with the number of organizations.
- **The organization's shard is woken for the user.** When the Worker hands out a JWT (`/token`, `/get-session`), it
  wakes the shard of the active organization, so the first query after a sign-in or a change of organization finds it
  awake. It costs one request to that shard, at most once per 30 s in each Worker isolate, and never delays the answer.
  A tab that stays open renews its JWT every `jwtTtl` (5 minutes by default), and each time is one such request.
  Set `ember: { prewarm: { tenant: "tenantId" } }` (shard kind: claim) when your tenant is not the `org` claim in the
  `org` shard, or `ember: { prewarm: false }` to turn it off.
- **`fromAuth("org")` is routing, not a proof of membership.** It takes the caller to the organization that was active
  when their token was made. Somebody who is removed loses the active organization on all their sessions, so what is
  made from the session after that has no `org`. What was made before still has it: a token until it expires (5 minutes by
  default), and a request with cookies only while the cookie cache holds the session (`session_data`, 5 minutes by default).
  With `ember.refresh` mode `"worker"` one more token with it can be made for up to `feedMaxAge` + 1 s (11 s by default).
  In a function that only members may use, read the caller's `auth:member` row, as `rename` does above; to end their
  access at once, use `revokeSockets`.
- **To sign out somebody the organization's shard has just removed**, name their sessions by `userId`
  (`ctx.authCommands.session.deleteMany`): it ends those that had the organization active, also after the member's row is
  gone. Code outside that shard which looks for sessions by `activeOrganizationId` after a removal finds none.
- **After `ember restore` of an organization's shard**, its `auth:*` rows are those of the bookmark until the `Auth` object
  has sent them again, normally moments later. The command waits for them, and warns when they did not come.
- **How long a revocation holds.** A shard that was told of one (`auth/revoke`, `revokeSockets`) refuses the tokens issued
  before it for `ember.jwtTtl` and a minute more, 10 minutes at least and 24 hours at most, so an older JWT is not good
  again before it ends. Your own `forMs` in `revokeSockets` goes first: give at least `jwtTtl`. Keep `jwtTtl` to minutes;
  over 24 hours (or a number, an absolute time) a JWT can outlive the revocation, and `ember codegen` warns. With
  `remoteAuth` Ember does not know how long the origin's JWTs live, and holds a revocation for 10 minutes: an origin with
  longer ones gives `forMs` with each call. A hook of your own around `emberAuth`'s passes
  `tokenTtl: () => auth.tokenTtl()` on.
- A **`session_data` value** (Better Auth's cookie cache) sent as a token is checked against its session, one `Auth` call
  each time, so it ends with the session. `verifyRequest`, in code of your own, still answers a request's *cookies* from
  that cache, as Better Auth does, for up to `ember.cookieCacheMaxAge` (5 minutes by default) after the session ended,
  by a revocation too: pass `{ sensitive: true }` where a session that ended must be refused. Two cases take a little
  longer: in refresh mode `"worker"` the time counts from when the Worker sees the revocation (`feedMaxAge` and a second,
  about 11 s by default), and with the `jwe` strategy a session that is not remembered has 300 s whatever the setting,
  and 15 s are allowed for clocks. Better Auth's own routes
  (`/api/auth/*`) and `auth.api` do not use the cache: they read the session, and refuse one that ended at once.
- **Operators** (`fromAuth("org", { operator })`): the claim that makes one comes from `ember.claims`, from a field with
  `input: false`; `ember codegen` refuses one that a user can write (not a value made from another one:
  `user.tier === "staff" ? "support" : null` is not seen, so make sure that no user can write `tier`). The role is in
  the token, so who loses it keeps it until the token ends (at most one hour, 5 minutes by default), and `auth/revoke`
  does not cut their sockets at once. Change the role first, then revoke: `sensitive` calls are refused from then on,
  the rest at the latest when the token ends. With `ember.refresh` in mode `"worker"`, a role that is not in a column
  of the user or the session (a list in the code, another table) can go into new tokens for up to `reconfirmAfter`
  (24 h): raise `claimsVersion` when it changes
  ([`operator-routing.md`](https://github.com/freecorps/ember/blob/main/docs/design/operator-routing.md)).
- `sensitive: true` mutations and actions recheck the session in the `Auth` object, so a signed-out session is refused
  even with a JWT that has not expired. They run with the claims of now, over HTTP and on a socket alike. With
  `remoteAuth({ sessionLookup })` and a JWT only the session is checked: the claims are the JWT's, as old as it is. A
  session token goes by the claims of now there too.
- `verify`, `verifySensitive`, `verifyRequest` and their `*Detailed` forms (of `emberAuth`, `emberAuthLazy` and
  `remoteAuth`) answer null for an invalid token and **throw** (`code: "AuthUnavailable"`) when the token could not be
  checked: the `Auth` object, the origin or the signing keys out of reach. The Ember Worker answers that 503
  `auth_unavailable`; code of your own that calls them (an HTTP action) fails closed on the throw, or answers 503
  itself.
- Passwords are hashed and verified in the Worker, not in the single `Auth` object (scrypt there would serialize every
  sign-in of the app). See [Password endpoints](#third-party-plugins) for plugins Ember does not know.
- Outbound `fetch` from the `Auth` object (IdP discovery, token and JWKS calls, Stripe, haveIBeenPwned) is cut after
  `ember: { fetchTimeoutMs }` in `defineAuth` (default 10000 ms; `0` or `false` turns it off), so a hung third party
  fails that one request with a `TimeoutError` instead of holding it. It is a ceiling: a plugin's own shorter timeout
  still applies, a longer one (the Stripe SDK's 80 s default) is capped. A client that keeps the global `fetch` it finds
  when built (`Stripe.createFetchHttpClient()`) gets the bound when built in `auth.config.ts` after importing
  `defineAuth`; built in a module evaluated earlier, give it `(input, init) => fetch(input, init)`. Only Better Auth's
  calls in the `Auth` object are affected, not your actions or the rest of the Worker.
- `todo("emailAndPassword (auth.ts:12)")` stands for an option still to write (`ember migrate convex` leaves them).
  `ember codegen` warns about them and goes on, and `ember deploy` refuses while one is left, inside a callback too. In
  place of an option it throws as the file loads, so auth answers 500. Inside a callback it throws when Better Auth calls
  it, which does not close what the callback guards: an `after` hook runs once the user is stored, and the error of an
  `async` `sendVerificationEmail` is only logged (the command leaves it without `async`, so Better Auth answers 500). A test goes on without them ([how](#before-every-option-is-ported)). `todo("…", "plugin")` takes the place of an element of `plugins`.
- Turnstile on sign-up / sign-in: `ember.json` `auth.turnstile`. Rotating keys: `ember keys rotate`. After
  `--auth-secret`, what Better Auth encrypted under the older secret (2FA secrets and backup codes, tokens under
  `encryptOAuthTokens`, encrypted client secrets of `oauthProvider`) moves to the new one by itself, a week later:
  until then a rollback to before the rotation still reads it. `ember keys status` says how much is left, and how old
  that count is (a day at most, as a rule). What your own code or another plugin encrypts with the auth secret does not
  move, and needs the older generation. With `account.storeAccountCookie` and `encryptOAuthTokens` the browsers have
  encrypted tokens too, so older generations cannot be pruned while both are on.

Contracts: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md):
"Auth", "Auth commands", "Session events", "Turnstile in auth", "Key rotation". Examples:
[`examples/files-auth-jobs`](https://github.com/freecorps/ember/tree/main/examples/files-auth-jobs),
[`apps/example-expo`](https://github.com/freecorps/ember/tree/main/apps/example-expo).

License: MIT.
