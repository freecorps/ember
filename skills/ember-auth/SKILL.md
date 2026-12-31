---
name: ember-auth
description: "Login and access control in an Ember app (ember.json, an ember/ folder, @freecorps/ember-* imports) with Better Auth: sign up, sign in, sign out, sessions, social login, organizations, teams, members, invitations, roles, 'who is the user', 'only members may see this'. Use for ember/auth.config.ts, defineAuth, ctx.auth, fromAuth, auth:member tables, EmberAuthProvider, sensitive functions, ctx.authCommands, and for the errors 'Not signed in', 'the token has no org claim', 'WrongShard', 'Invalid origin' or 'unauthenticated'. Not for schema, queries or shards without login (skill ember), not for creating the project (ember-setup), not for moving a Convex app's auth (ember-migrate-convex first)."
---

# Auth in Ember

`@freecorps/ember-auth` runs [Better Auth](https://www.better-auth.com) inside your backend. Better Auth's own docs hold for its options,
plugins and client; this file says what is different here.

## Mental model

- **One `Auth` object** (a Durable Object with its own database) holds users, sessions, accounts and organizations. Its HTTP
  API is `/api/auth/*`. Your functions cannot query it.
- **The page sends a JWT that lives 5 minutes.** Functions read it with no request to the `Auth` object: `ctx.auth.getUserIdentity()`
  is `{ subject, claims }` or null, `ctx.auth.require()` throws `Unauthenticated`. `subject` is the user's id.
  Synchronous in queries and mutations; in actions and HTTP actions, `await` it.
- **So the claims can be 5 minutes old.** `mutation({ sensitive: true, args, handler })` (also actions, never queries) asks the session at
  each call. Use it for payments, deletions and changes of roles.
- **An organization is a shard**: `org:<organizationId>`. `ember.replicate` keeps read-only copies of its Better Auth rows there
  (`auth:organization`, `auth:member`, `auth:user`, `auth:team`, `auth:teamMember`, `auth:invitation`), so a membership check is a local, synchronous read, and it is live:
  a member who is removed loses the open list at once.
- **`shard: { org: fromAuth("org") }`** runs a function in the shard of the caller's active organization. The page passes no organization.

## Which kind of login

| The app | Shard | Config |
|---|---|---|
| Nobody signs in | as the data needs | no `auth.config.ts` |
| Users, all in one shared space | `global:main` (no `shard`) | `emailAndPassword`; for a table of users, `npx ember init --auth` in a new project writes `users.sync`, which copies each user |
| Users with private data only | one per user: `shards: { user: defineShard({ key: v.string() }) }`, `shard: { user: fromAuth("user") }` | `ember: { claims: ({ user }) => ({ user: user.id }) }` |
| Teams, companies, workspaces | one per organization, as below | `organization()` and `ember.replicate` |

## What you would write by reflex

| Reflex | Why it fails here | Write |
|---|---|---|
| `database`, `secret`, `secondaryStorage` or `jwt()` in `defineAuth` | Ember sets them; yours are refused | leave them out |
| `await auth.api.getSession({ headers })` in a function | no `auth` object there | `ctx.auth.require()` |
| `ctx.db.query("user")`, a `users` or `members` table of your own | Better Auth's rows are elsewhere, and its names are reserved | `ctx.db.query("auth:member")` in the organization's shard |
| `orgId` as an argument, trusted | anyone can send any id | `fromAuth("org")`, and take `orgId` from the member's row |
| `fromAuth("org")` as the access check | it is routing: a token made before a removal still names the organization | also call `requireMember(ctx)`, below |
| `ctx.db.patch` on `auth:member` | the copies are read-only | the Better Auth client, or `ctx.authCommands` ([organizations](references/organizations.md)) |
| `auth: () => token` in `EmberClient`, tokens in `localStorage` | `EmberAuthProvider` does it, and follows sign-out | `new EmberClient` without `auth` |
| `session.activeOrganizationId` to decide whether to query | the token follows the session a moment later | `useClaim("org").value` |

## Backend

```sh
npm install @freecorps/ember-auth better-auth@~1.7.28
```

`better-auth` has to be the version that `@freecorps/ember-auth` depends on: `npm ls better-auth` must show one copy.

```ts
// ember/auth.config.ts
import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  // Where the page is served in development. Add the deployed page's origin.
  trustedOrigins: ["http://localhost:5173"],
  plugins: [organization()],
  // Copies each organization's rows into its shard, org:<organizationId>, as read-only auth:* tables.
  ember: { replicate: { organization: true } },
});
```

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  // One shard for each organization: org:<organizationId>.
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    tasks: defineTable({ orgId: v.string(), title: v.string(), done: v.boolean(), createdBy: v.string() })
      .shard("org", "orgId")
      .index("by_creator", ["createdBy"]),
  },
});
```

```ts
// ember/errors.ts
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotAMember: { message: "You are not a member of this organization.", status: 403 },
  NotAnAdmin: { message: "Only an owner or an admin can do this.", status: 403 },
});
```

```ts
// ember/access.ts
import type { QueryCtx } from "./_generated/server";
import { errors } from "./errors";

/** The caller's member row in this organization's shard. Throws when they are signed out, or no member. */
export function requireMember(ctx: QueryCtx) {
  const { subject } = ctx.auth.require();
  const member = ctx.db
    .query("auth:member")
    .withIndex("by_userId", (q) => q.eq("userId", subject))
    .first();
  if (!member) throw errors.NotAMember();
  return member;
}

export function requireAdmin(ctx: QueryCtx) {
  const member = requireMember(ctx);
  // Better Auth keeps several roles in one string: "admin,member".
  if (!member.role.split(",").some((role) => role === "owner" || role === "admin")) throw errors.NotAnAdmin();
  return member;
}
```

```ts
// ember/tasks.ts
import { v } from "@freecorps/ember-server";
import { requireAdmin, requireMember } from "./access";
import { fromAuth, mutation, query } from "./_generated/server";

export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  authorize: (ctx) => {
    requireMember(ctx);
  },
  handler: (ctx) => ctx.db.query("tasks").order("desc").take(100),
});

export const create = mutation({
  shard: { org: fromAuth("org") },
  args: { title: v.string() },
  handler: (ctx, { title }) => {
    const member = requireMember(ctx);
    return ctx.db.insert("tasks", { orgId: member.organizationId, title, done: false, createdBy: member.userId });
  },
});

export const remove = mutation({
  shard: { org: fromAuth("org") },
  args: { id: v.id("tasks") },
  handler: (ctx, { id }) => {
    requireAdmin(ctx);
    ctx.db.delete(id);
  },
});
```

- In a query the check goes in `authorize`, not in `handler`: the result is then computed once for all members.
- Every public function of an organization calls `requireMember` or `requireAdmin`. Without it, whoever left can go on for 5 minutes.
- To accept an organization that the caller names (a list of all their organizations), use `shard: "org"`; the page passes
  `{ shard: "org:<id>" }`, and `requireMember` decides.

## Page and test

The whole client (sign up, sign in, create and switch organizations, sign out) and a test with members: [references/client-and-test.md](references/client-and-test.md).
Copy from there; the provider's order and the `useClaim` check matter.

## Open when you need it

| Question | File |
|---|---|
| How do I build the page, and how do I test functions that need a user or a member? | [references/client-and-test.md](references/client-and-test.md) |
| Invitations, roles, mail from a Better Auth callback, writing members from a mutation, social login, secrets, other plugins | [references/organizations.md](references/organizations.md) |

Not covered: the README and types in `node_modules/@freecorps/ember-auth` (TanStack Start, single sign-on, session events, plugin list), and `ember/_generated/ai/guidelines.md` for this app.

## Errors

| Text or code | Cause | Fix |
|---|---|---|
| `Unauthenticated`: `Not signed in` | `ctx.auth.require()` without a user | sign in first; a job, a cron and a Better Auth callback have no user: pass the id as an argument |
| `Unauthenticated`: `tasks:list runs in the "org" shard of the caller's org claim: not signed in` | a `fromAuth` function called signed out | render it only when signed in |
| `no_shard`: `and the token has no org claim` | signed in, no active organization | `authClient.organization.setActive`, and show the query only when `useClaim("org").value` is set |
| `WrongShard`: `runs in the shard of the caller's org claim (org:a), not in org:b` | the call names another organization than the active one | drop `{ shard }`, or declare `shard: "org"` |
| `unauthenticated`: `invalid token` | not a token of this backend, or it ended | get a new one; in the page, let `EmberAuthProvider` do it |
| `INVALID_ORIGIN`: `Invalid origin` (403, `/api/auth`) | the page's origin is unknown | add it to `trustedOrigins` |
| `Table name(s) reserved for auth: member` | an own table has a Better Auth name | rename it |
| `Ember adds the jwt() plugin itself` | `jwt()` in `plugins` | remove it |
| type error on `"auth:member"` or `fromAuth("org")` | `ember.replicate` or `organization()` is missing, or codegen has not run | fix `auth.config.ts`, `npx ember codegen` |
| `AuthMigrationError` | a changed plugin or field could lose data in the `Auth` object | undo that change; new tables and columns are fine |
| 429 on sign-in after a deploy | 3 tries per 10 s, address and path; off in `ember dev` | `rateLimit` in `defineAuth`; the answer's `X-Retry-After` header says how many seconds to wait |

## What it does not have

- No hosted sign-in page, no ready-made components: you write the forms.
- No read of Better Auth's tables from a query, except the `auth:*` copies. Actions have `ctx.authAdmin`.
- No list of a user's organizations in a function: the page asks `authClient.useListOrganizations()`.
- No email by itself: verification, password reset and invitations need a sender ([organizations](references/organizations.md)).

## Done when

`npx ember codegen && npx tsc` prints no error, `npx vitest run` passes, and against `ember dev` a second user, not a member, gets `NotAMember`.
**Ask the user before you** deploy, rotate keys (`ember keys rotate --auth-secret`), or change `project` in `ember.json` (a new, empty `Auth` object). Email and password login needs the Workers Paid plan once deployed.
