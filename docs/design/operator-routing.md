# Operator routing: `fromAuth(claim, { operator })`

Issue #249, first half. The second half is [projections](projections.md).

A platform's staff work on the data of tenants they do not belong to. A function declared `shard: { org: fromAuth("org") }`
refuses them, since their `org` claim, if any, names another shard. Until now each such function needed a second copy that
takes the shard from the caller and checks a role itself.

```ts
export const overview = query({
  shard: { org: fromAuth("org", { operator: { claim: "platformRole", in: ["admin", "support"] } }) },
  handler: (ctx) => ({ orders: ctx.db.query("orders").collect(), asOperator: ctx.auth.operator !== null }),
});

// The app, signed in to its organization: routed by the claim, as before.
client.query(api.orgs.overview, {});
// The console: names the tenant.
client.query(api.orgs.overview, {}, { shard: shards.org(orgId) });
```

`operator: "isStaff"` is short for `{ claim: "isStaff", in: [true] }`: only the boolean `true`. A claim of `"no"` or `1` makes nobody an operator.

## 1. The rule

Decided in the shard, on the verified identity, by `checkShard` (`packages/server/src/functions.ts`). The client's word is never used.

1. No identity: `Unauthenticated`.
2. The caller's claim names this shard: a **member**. `ctx.auth.operator` is `null` and nothing else changes, whatever other claims they have.
3. Otherwise the caller is an **operator** if all of these hold:
   - their claim has one of the listed values;
   - their token lives at most **one hour**, from its `iat` (or from now, if that is sooner or there is none) to its `exp` (§4);
   - the shard is **occupied** (§3).
4. Otherwise `WrongShard`, the same error for each reason. Somebody who is no operator is refused before the shard looks
   whether there is a tenant, so the answer does not tell them. An operator does learn it, which their work needs.

`ctx.auth.operator` is `{ claim, value }`. It is there in queries, mutations and actions, and is `null` in functions without the option.
Whoever is neither a member nor an operator never reaches a handler: `checkShard` gives the identity a function runs with, in every phase of a
query, and has no answer that is such a caller's own identity.
An `operator` that an auth hook, a client or a test puts on the identity is dropped (`outsideIdentity`).

## 2. What the function sees of an operator

An operator often belongs to an organization of their own. A function that checks `identity.claims.orgRole === "admin"` would take
the admin of *their* organization for an admin of *this* one. So in operator mode the identity is **rebuilt from a list of what may stay**:

| Stays | Goes |
|---|---|
| `subject`, `issuer`, `exp`, `iat`, `jti` and the other fields of the token itself | the claim that `fromAuth` names |
| about the person: `sid`, `email`, `name`, `emailVerified`, `act` | the role in the active organization, whatever the app calls it |
| the operator claim | every other claim of `ember.claims` |
| the claims listed in `keepClaims` | |

A list of what must go would need the runtime to know the name of the app's role claim. With this list an unknown name is absent, and a check on it fails closed.

`keepClaims: ["locale"]` keeps a claim that says something of the person. Codegen refuses the claim that `fromAuth` names and names that speak
of an organization or a role (`org…`, `organization…`, `team…`, `tenant…`, `workspace…`, `company…`, `customer…`, `member…`, `…role`, `…roles`, `permissions`, `scopes`,
`groups`, `admin`, `isAdmin`, `owner`), also behind `is`, `current`, `active` or `user` (`isOrgAdmin`, `currentOrgRole`). The same names cannot be the operator claim, except the ones that may be the platform's own
(`platformRole`, `role`, `isAdmin`, and its staff: `customerSupport`, `companyStaff`; §5).
**A role claim under a name that this list does not know (`level`, say) can still be kept: whoever adds it to `keepClaims` takes on
that every check on it, in every function they open, may be passed by an operator's own value.**

**A check that denies on a claim** (`if (claims.suspended) throw`) does not see that claim in operator mode, and passes. List such a claim in
`keepClaims`, or check `ctx.auth.operator` first.

### A member who is an operator too

They run as a member on their own organization: rule 2 comes first, so staff get no more rights there than their role gives. A console
that wants operator mode everywhere signs in with **no active organization** (`authClient.organization.setActive({ organizationId: null })`):
the token has no `org` claim, so every shard is somebody else's. There is no switch per call, since it would be the client's word.

## 3. An empty shard refuses an operator

Any name is a valid shard, and naming one creates its object. So the shard asks whether it holds a row: in one of the app's own tables, or in a
copy of Better Auth's (`auth:*`, with `ember.replicate`). Copies of `.replicated()` tables do not count, since every shard has them, nor do components' tables.

- It stops at the first row and remembers a yes in memory. A no is asked again. After an erase, the next boot asks anew.
- **An operator cannot write the first row.** Two ways out: replicate `auth:organization` into the shard, so that a tenant is there from its creation;
  or create the tenant through a function of its own that takes the shard as an argument (`shard: "org"`) and checks the role itself.
- A subscription refused on an empty shard does not come back by itself when the first row arrives. The console subscribes again.

The object that a wrong name creates stays, empty and in the catalog, as for any wrong name today.

An action runs in the Worker, so it asks the shard first: one more call per action of an operator, none for a member's.

## 4. How long an operator stays one

The role is in the token, so **who loses it keeps it until the token ends**: 5 minutes by default (`ember.jwtTtl`), one hour at most.

- **A token without `exp`, or that lives longer than one hour, opens nothing.** The caller gets `WrongShard`; the shard's log says why, once. Codegen refuses a longer `ember.jwtTtl` when an
  operator function exists.
- **A session token or the session cookie** opens the same shards as a JWT. Its session lasts for days, but what it said is good for `ember.jwtTtl` only (#651): the role is asked about at each call over HTTP, and on a socket the shard asks
  again before that time is over. With remote auth a session token is exchanged for a JWT at the origin's `/token` at each check, so the same holds; an origin without that route has nobody
  who is an operator by a session token: send the JWT.
- **With `ember.refresh` in mode `"worker"`, "one hour at most" holds only for a role in a column of the user or the session.** There the Worker makes new tokens from the claims of an earlier one for as long as the
  Auth object's feed shows no change of that user or session. The feed sees the columns of those two rows, less `ignoreColumns`. **A role from a list in the code of `ember.claims`, from another table, or from an ignored column can go into
  new tokens for up to `reconfirmAfter`, 24 hours by default, after it was taken away.** Codegen refuses an ignored column that it sees decide the claim, and warns when it sees no column decide it. If the role has to come from elsewhere,
  raise `ember.refresh.claimsVersion` in the deploy that changes it (`claimsRollout` says over how long it spreads), or lower `reconfirmAfter`.
- **An API key** of the user, with `enableSessionForAPIKeys`, opens the same shards and gets tokens with the same claims for as long as the key exists, and `auth/revoke` ends sessions, not keys. Sent as it is, the key is asked about at
  each call, so a role that is gone counts at once; a token that it got ends at its `exp`.
- **Impersonation** (the admin plugin): the session is the other user's, with their claims. Staff who act as a customer are no operator. Whoever acts as a member of staff is one, and `act` stays on the identity if `ember.claims` issues it.
- **A socket** ends at the `exp` of its token unless the client renews it (the shard, for a session token). A renewed token with other claims makes every subscription ask again.
- **`auth/revoke` does not cut an operator's sockets at once** (`POST /api/_ember/auth/revoke`, admin token). It finds the shards of a user by their claims, and an operator's shards are in none. The
  session ends, so no new token is issued, and the sockets end **at the latest at the token's `exp`**. With `ember.refresh` in mode `"worker"` a token can still be renewed for `feedMaxAge` + 1 s
  (11 s by default) after the revocation, so add that. An operator that must go now: also call `POST /api/_ember/auth/revoke-sockets` (admin token) with the shards you know of.
- **`sensitive: true`** on a mutation or an action asks for the live session at each call, and decides by **its** claims, not by the token's (#651): a role or a session that is gone counts at once.
  **Not with remote auth and a JWT:** the project has no `ember.claims` of its own to ask, so its `sessionLookup` says whether the session is alive, and the role is the token's until its `exp`. A session token is
  exchanged at each call for a JWT that the origin makes from the session as it is then, so its role is the one of now.

**Runbook: to take the role away from somebody**

1. Change the role. If it is not in a column of the user or the session and `ember.refresh` is in mode `"worker"`: raise `claimsVersion` and deploy with a short `claimsRollout`, or it can last up to `reconfirmAfter` (24 h).
2. Call `auth/revoke`. In the other order they can sign in again in between and get another token with the role.
3. Delete their API keys, if the app has any: a key outlives the sessions.

After that a `sensitive` call is refused at once, and the rest at the latest at `exp` (plus 11 s in mode `"worker"`).

## 5. Where the claim comes from

It has to be in the JWT, so `ember.claims` issues it, from a field that no user can write:

```ts
user: { additionalFields: { platformRole: { type: "string", required: false, input: false } } },
ember: { claims: ({ user }) => ({ platformRole: user.platformRole ?? null }), hiddenUserFields: ["platformRole"] },
```

`hiddenUserFields` keeps the role out of the `auth:user` rows of each organization's shard and out of `users.sync`, where every function of a member could read who works for the platform. Not `returned: false`: Better Auth
drops such a field before `ember.claims` runs, so the token would have no role.

Codegen refuses the project when:

- no `ember.claims` is there, or `ember.jwtTtl` is over an hour;
- `ember.claims` gives an operator's value to a user with nothing set, or to one whose **own** fields hold it. It runs `ember.claims` on
  made-up users in which the fields that Better Auth lets a user write (`input` not `false`, the name, the image, a field with `references`) hold one of the listed values: each field alone, then all of them.
  It asks about each of them with and without what a user brings about by themselves, since a condition on it may hide such a field: a verified email address or phone number, two-factor authentication, an anonymous sign-in, an organization of
  their own (active in the session). Every other field has its default, `role` of the `admin()` plugin the one that everybody gets. So `user.emailVerified ? user.platformRole : null` is refused when a user can write `platformRole`, and `user.emailVerified ? "admin" : null` always;
- the claim is `role`, `admin`, `isAdmin` or `userRole`, the app has organizations, and its users have no field of that name nor `role`: it would be the role in the organization, and every organization has its admins;
- `ember.refresh.ignoreColumns` has the column that decides the claim (§4).

It warns when `ember.claims` throws on such a user, when no column decides the claim in mode `"worker"` (§4), and with remote auth, whose issuer it cannot ask.

**What it cannot see:** a value made from another one. `platformRole: user.tier === "staff" ? "support" : null` gives nothing for a `tier` of `"support"`, so a `tier` that a user can write goes unnoticed. And a role by email address. `user.email.endsWith("@example.com")` makes an operator of anybody who signs up with such an address: check `user.emailVerified` as well.
And a row that a function of the app writes for a user. And a condition on one value of its own next to a field that a user writes: `session.activeOrganizationId === "org_staff" ? user.platformRole : null`.

`_generated/api.js` and `api.d.ts` name neither the claim nor its values.

## 6. What goes on from an operator's call

| From an operator's | Runs as |
|---|---|
| `ctx.runQuery` / `ctx.runMutation` in the shard | the operator, with the same rebuilt identity, in plain functions too. A nested `fromAuth` function without the option, or whose list lacks the value, refuses |
| scheduled job, or an action started by a mutation | the system, `ctx.auth.operator` is `null`. To keep who asked, pass it as an argument |
| action: `runQuery`, `runMutation`, `runAction`, `onShard`, `ctx.shards` | the operator, on every shard, the one of their own organization included |
| HTTP action | whatever its caller is; each function that it calls decides as in §1 |
| trigger | the operator. The audit component stores `operator: "platformRole=support"` beside the actor |
| offline client that replays a queued mutation | whatever the token says **at the replay**. A role lost meanwhile refuses it. What the client computes offline has no operator mode: `ctx.auth.operator` is `null` there |
| ephemeral channel | not touched: its own `authorize` decides, with the identity as it came. It must compare the organization's claim with the shard, for anybody, before it looks at a role |

## 7. Shared results and subscriptions

- **An operator's results are kept by token**, as is the check that lets them in, since it depends on how long the token lives: another token of the same session is asked again. Renewing the token runs an operator's subscriptions again.
- **A result is shared** only between callers with the same whole identity once a query reads who is calling. Reading `ctx.auth.operator` counts as that. A query that reads
  neither is shared between members and operators, and each caller passes §1 first.
- **A claim that is gone** from a renewed token: every subscription of the socket is asked again and ends with `WrongShard`.
- **A resumed subscription** passes §1 with the token it resumes with, before a value or "unchanged" is sent.
- **A deploy that takes a value out of the list** restarts the objects. The next time a subscription is computed, or asked for, it is refused. Until then the client
  keeps the last value it already had; nothing newer reaches it.

## 8. End-to-end encryption

An operator holds no keys. A function open to them returns the envelopes of an `.e2ee()` table, as it does to anybody, and the component gives them no keybox, since they are no member of the
organization's chain. They see the fields that are in clear. A write in plaintext is refused, as for anybody.

## 9. Cost

Nothing for a member. For an operator, one `SELECT 1 … LIMIT 1` per table until the first yes of an incarnation, and one call to the shard before an action. A shard that is empty is asked in full each time:
about 1.2 ms with 300 tables (SQLite in Node on a laptop), and only for somebody with an operator's claim.

**During a gradual deploy** a new Worker can meet an object that still runs the old version. It knows no operators: queries and mutations answer `WrongShard`, and an operator's action fails. Members notice nothing.
