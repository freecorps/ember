# Organizations, mail, social login, plugins

## Which way to write Better Auth's data

| You want to | Use |
|---|---|
| Let a user create, rename, invite, change a role, remove, leave | the page's `authClient.organization.*`: Better Auth checks the caller's role itself |
| Change it in one commit with your own rows | `ctx.authCommands.<model>` in a mutation (below) |
| Read or write it and have the result at once | `await ctx.authAdmin.<model>.findOne(...)` in an internal action |
| Run code when a member joins or leaves | `defineTriggers({ "auth:member": (ctx, change) => { } })` in `ember/triggers.ts`, in the organization's shard |

Calls of the page, each answering `{ data, error }`:

```text
authClient.organization.inviteMember({ email, role: "member" })
authClient.organization.acceptInvitation({ invitationId })          signed in with the invited address; the organization becomes active
authClient.organization.updateMemberRole({ memberId, role: "admin" })
authClient.organization.removeMember({ memberIdOrEmail })
authClient.requestPasswordReset({ email })
authClient.resetPassword({ newPassword, token })
```

Roles are `owner` (who created it), `admin` and `member`. An invitation lives 48 hours, and works without `sendInvitationEmail`: `inviteMember` answers its `id`, for a link of yours. `listUserInvitations` answers 403
`EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION` to a user whose address is not verified; accepting one by its id works.

## Members in your functions

This file goes with those of SKILL.md.

```ts
// ember/members.ts
import { v } from "@freecorps/ember-server";
import { requireAdmin, requireMember } from "./access";
import { fromAuth, mutation, query } from "./_generated/server";

export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  authorize: (ctx) => {
    requireMember(ctx);
  },
  handler: (ctx) => {
    const users = new Map(ctx.db.query("auth:user").collect().map((user) => [user.id, user]));
    return ctx.db
      .query("auth:member")
      .collect()
      .map((member) => ({ id: member.id, role: member.role, name: users.get(member.userId)?.name ?? "" }));
  },
});

/** Takes the tasks of somebody out of the organization with them: one commit for the tasks and the command. */
export const remove = mutation({
  shard: { org: fromAuth("org") },
  sensitive: true,
  args: { userId: v.string() },
  handler: (ctx, { userId }) => {
    const admin = requireAdmin(ctx);
    const tasks = ctx.db.query("tasks").withIndex("by_creator", (q) => q.eq("createdBy", userId)).take(1000);
    for (const task of tasks) ctx.db.patch(task._id, { createdBy: admin.userId });
    ctx.authCommands.member.deleteMany([
      { field: "organizationId", value: admin.organizationId },
      { field: "userId", value: userId },
    ]);
  },
});
```

- A command is sent after the mutation commits. The row is not there yet when it returns; the `auth:*` copy follows a moment later. If the mutation throws, nothing is sent.
- **It has the shard's authority, not the caller's.** Check the caller first, as here. An organization's shard can write only its own rows.
- To know how it ended, pass `{ onComplete: internal.members.done }`, an internal mutation with `args: authCommandResult`. Without it a failure is only logged.
- With `teams`, delete the user's `teamMember` rows too: `member.deleteMany` leaves them.
- In a table of your own store the user's id (`subject`) as `v.string()`. There is no `v.id("user")`. Names come from `auth:user`, which has the organization's members only.

## Mail and social login

Better Auth calls you back to send a mail. The callback runs in the `Auth` object: no `ctx`. Hand the mail to a mutation with
`onShard`; the email component (`npm install @freecorps/ember-email`, skill `ember-components`) sends it with retries.

<!-- app: ember-auth-mail -->

```ts
// ember/auth.config.ts
import { defineAuth, onShard } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";
import { internal } from "./_generated/api";

export default defineAuth((env) => {
  // `ember codegen` calls this with an empty env, so every value needs a default.
  const page = String(env.APP_URL ?? "http://localhost:5173");
  return {
    trustedOrigins: [page],
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ user, token }) => {
        // This runs in the Auth object, where there is no ctx. The key makes a second call do nothing.
        await onShard(env, "global:main").runMutation(internal.mails.send, { to: user.email, subject: "Reset your password", text: `${page}/reset?token=${token}` }, { key: `reset:${token}` });
      },
    },
    socialProviders: {
      google: {
        clientId: String(env.GOOGLE_CLIENT_ID ?? ""),
        clientSecret: String(env.GOOGLE_CLIENT_SECRET ?? ""),
        // Back to the page's origin, where the cookie of the sign-in is. Give Google this address.
        redirectURI: `${page}/api/auth/callback/google`,
      },
    },
    plugins: [
      organization({
        sendInvitationEmail: async ({ id, email, organization, inviter }) => {
          const subject = `${inviter.user.name} invites you to ${organization.name}`;
          await onShard(env, "global:main").runMutation(internal.mails.send, { to: email, subject, text: `${page}/?invitation=${id}` }, { key: `invitation:${id}` });
        },
      }),
    ],
    ember: { replicate: { organization: true } },
  };
});
```

```ts
// ember/ember.config.ts
import { email } from "@freecorps/ember-email";
import { defineApp } from "@freecorps/ember-server";

export default defineApp().use(email);
```

```ts
// ember/mails.ts
import { Email } from "@freecorps/ember-email";
import { v } from "@freecorps/ember-server";
import { components, internalMutation } from "./_generated/server";

const email = new Email(components.email);

export const send = internalMutation({
  args: { to: v.string(), subject: v.string(), text: v.string() },
  handler: (ctx, { to, subject, text }) => {
    // `sensitive`: the link opens an account, so the text is deleted once it is sent.
    email.send(ctx, { from: "Task board <hello@example.com>", to, subject, text, sensitive: true });
  },
});
```

```ts
// ember/schema.ts
import { defineSchema, defineShard, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {},
});
```

- **Values:** for `ember dev` in `.dev.vars` (never committed), one `NAME=value` per line. Deployed: `npx ember env set GOOGLE_CLIENT_SECRET --env prod`
  asks for the value; `npx ember env set APP_URL https://app.example.com --var --env prod` is a plain one. Setting a value changes a deployed backend: ask the user.
- **The address of the backend.** In `ember dev` Better Auth takes itself to be at `http://127.0.0.1:8787`, whatever the page's
  address is. So build links from `page` as here, not from the `url` that callbacks get, and set `redirectURI` for each provider.
  Or put `EMBER_AUTH_URL=http://localhost:5173` in `.dev.vars` (CLI 0.14 and later): both then have the page's address by themselves.
  Deployed, set `"auth": { "url": "https://app.example.com" }` in `ember.json` to the address that the page's visitors use.
- `ember dev` sends no real mail. The sender's domain has to be set up at Cloudflare before a deployed app can send.
- **Better Auth may answer success when a mail failed.** So queue it in a mutation, as here, and never send with `fetch` in the callback.

## Other plugins and custom claims

- Import Better Auth's plugins from `@freecorps/ember-auth/plugins` (two-factor, username, magic link, email code, admin, ...). Packages
  `@better-auth/*` (passkey, SSO, Stripe) at the same `~1.7` version as `better-auth`. Their tables are made by themselves: no migration to run.
- A claim of your own: `ember: { claims: ({ user }) => ({ plan: (user as { plan?: string }).plan ?? "free" }) }`, then `ctx.auth.require().claims?.plan`. Keep it small. A user must not be able to
  write what a right depends on: `user: { additionalFields: { plan: { type: "string", input: false } } }`.
- A changed claim counts when the next token is made, within 5 minutes; at once in `sensitive` functions.
