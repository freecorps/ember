# Email, push, outgoing webhooks

All three queue the message **in your mutation** (it commits with your writes, or neither does) and send it from an action.

One app with the three. Install only what you use.

<!-- app: components-messaging -->

```ts
// ember/ember.config.ts
import { email } from "@freecorps/ember-email";
import { pushComponent } from "@freecorps/ember-push";
import { defineApp } from "@freecorps/ember-server";
import { webhooks } from "@freecorps/ember-webhooks";

export default defineApp()
  .use(email, { config: { rateLimit: { rate: 100, period: 60_000 } } })
  .use(pushComponent) // components.push
  .use(webhooks);
```

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    users: defineTable({ address: v.string(), name: v.string() }),
    messages: defineTable({ from: v.string(), to: v.string(), body: v.string() }),
    invoices: defineTable({ amount: v.number(), paid: v.boolean() }),
  },
});
```

## Email

Uses Cloudflare Email Service to send and Email Routing to receive. Before the first real send the user
needs a paid Workers plan and a domain that is a zone of the same Cloudflare account, onboarded for sending
(`syncDomain` of `@freecorps/ember-email/cloudflare`, or the dashboard). Ask; do not assume a domain.
In `ember.json`: `"resources": { "files": true }`, for attachments and received mail. `ember deploy` adds the `EMAIL` binding and a queue.

```ts
// ember/users.ts
import { Email } from "@freecorps/ember-email";
import { v } from "@freecorps/ember-server";
import { components, mutation, query } from "./_generated/server";

const email = new Email(components.email);

export const signUp = mutation({
  args: { address: v.string(), name: v.string() },
  handler: (ctx, { address, name }) => {
    const userId = ctx.db.insert("users", { address, name });
    const { id: emailId } = email.send(ctx, {
      from: "Acme <hello@acme.example>",
      to: address,
      subject: `Welcome, ${name}`,
      text: `Hello ${name}, your account is ready.`,
      // The same key again sends nothing and returns the first email.
      idempotencyKey: `welcome:${userId}`,
    });
    return { userId, emailId };
  },
});

/** Live: "queued", "scheduled", "sent", "delivered", "bounced" and so on. */
export const emailStatus = query({
  args: { emailId: v.string() },
  handler: (ctx, { emailId }) => email.status(ctx, emailId),
});
```

- **Everything of this component is in one shard** (`config.shard`, default `global:main`), so `send` must run there. From an
  `org:` shard, schedule an internal action with `ctx.scheduler.runAfter(0, internal.mail.forward, args)` that calls
  `ctx.onShard("global:main").runMutation(internal.mail.send, args)`. A `send` in an org shard goes out, but its
  delivery events never find it.
- A password reset or a sign-in code: `sensitive: true`, so the content is deleted when the send ends.
- An address that bounced for good or complained is suppressed: `send` answers with `status: "suppressed"`.
- Receiving: `config.domains`, a mailbox (`components.email.lib.upsertMailbox`) and `hooks.onInbound`, a mutation of yours. The
  inbox (threads, replies, tags, snooze, search) is in the package's README. A small app: `examples/email-lite` in Ember's repository.
- For the emails of Better Auth (verify, reset) see the skill `ember-auth`.

## Push to phones

Expo tokens need no setup on the server. Native APNs and FCM tokens need secrets (`APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID`,
`FCM_SERVICE_ACCOUNT`) and are the only ones that can be encrypted. The transport is chosen by the token that the device registered.

```ts
// ember/notify.ts
import { PushNotifications } from "@freecorps/ember-push";
import { v } from "@freecorps/ember-server";
import { components, mutation } from "./_generated/server";

const push = new PushNotifications(components.push);

/** The app calls it at each start, after sign-in, with what `registerForPush()` of ember-react-native gave. */
export const register = mutation({
  args: { token: v.string(), platform: v.optional(v.string()), environment: v.optional(v.string()) },
  handler: (ctx, device) => push.register(ctx, { userId: ctx.auth.require().subject, ...device }),
});

export const sendMessage = mutation({
  args: { to: v.string(), body: v.string() },
  handler: (ctx, { to, body }) => {
    const from = ctx.auth.require().subject;
    const messageId = ctx.db.insert("messages", { from, to, body });
    push.send(ctx, [to], { title: "New message", body, data: { messageId } });
    return messageId;
  },
});
```

- Devices are in the shard where `register` ran: `send` on another shard finds none, and returns `""`. Keep both in one shard.
- In `ember dev`, APNs cannot be reached (it needs HTTP/2); Expo and FCM can. Expo Go on Android has no remote push: use a development build.
- Dead tokens are removed by themselves. On the phone: `registerForPush` in the README of `@freecorps/ember-react-native`.

## Outgoing webhooks

For the user's own customers: signed (Standard Webhooks), retried for more than a day, with a circuit breaker and replays.

```ts
// ember/billing.ts
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { Webhooks } from "@freecorps/ember-webhooks";
import { components, internalMutation, internalQuery } from "./_generated/server";

const hooks = new Webhooks(components.webhooks);

/** Returns { endpointId, secret }: show the secret to the customer once. */
export const addEndpoint = internalMutation({
  args: { url: v.string() },
  handler: (ctx, { url }) => ctx.runMutation(components.webhooks.lib.createEndpoint, { url, events: ["invoice.*"] }),
});

export const markPaid = internalMutation({
  args: { invoiceId: v.id("invoices") },
  handler: (ctx, { invoiceId }) => {
    ctx.db.patch(invoiceId, { paid: true });
    hooks.send(ctx, "invoice.paid", { invoiceId });
  },
});

export const deliveries = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: (ctx, { paginationOpts }) => ctx.runQuery(components.webhooks.lib.listDeliveries, { paginationOpts }),
});
```

The one who receives them, in any runtime with WebCrypto:

```ts
// receiver/handler.ts
import { verifyWebhook } from "@freecorps/ember-webhooks/verify";

export async function handle(request: Request, secret: string): Promise<Response> {
  // The raw text, not parsed JSON. Throws when the signature is wrong or the time is too old.
  const event = await verifyWebhook(secret, request.headers, await request.text());
  console.log(request.headers.get("webhook-id"), event); // the id is the same on every retry: drop one already seen
  return new Response(null, { status: 204 });
}
```

- What a function **returns** from this component goes through `components.webhooks.lib.*`, as above: in 0.13.4 the types of the
  `Webhooks` helper say Promise also in a mutation or a query, where it returns the value, and the handler is refused.
- Endpoints are per shard: an org's endpoints are in its `org:` shard, and `send` there reaches only them.
- Only a 2xx is a success. A 4xx other than 408 and 429, or a redirect, ends the delivery at once as `dead`; `hooks.replay(ctx, deliveryId)` sends it again.
- Set `"resources": { "actions": true }` in `ember.json` so that deliveries go out in parallel.
