---
name: ember-components
description: "Official add-ons for an app on Ember (the backend with an ember.json file, an ember/ folder and @freecorps/ember-* packages). Use when the user asks for a rate limit, background jobs or a queue with limited parallelism and retries, a multi-step workflow with waits, email (send or receive), push notifications, outgoing webhooks, an AI agent or chat with streaming and tools, presence, typing or cursors, feature flags, an audit log, product analytics, error tracking (Sentry), a data backfill, offline support, reading an XLSX, end-to-end encryption or Expo OTA updates; when code has defineApp().use(...), components.x or ember.config.ts; or before you write one of these by hand. Says which package to take, or when plain Ember is enough. Not for tables, queries, crons or one scheduled job (skill ember), login (ember-auth), or a port from Convex (ember-migrate-convex). Not for projects without @freecorps/ember-*."
---

# Ember components

A component is an npm package with its own tables, functions, jobs, crons and routes. The app installs it in
`ember/ember.config.ts` and calls it through a small helper class. It runs in the app's own Worker and shards: there is no
service to sign up for, and in a mutation its writes commit or roll back with yours.

## Choose

| The user wants | Take | Plain Ember is enough when | Read |
|---|---|---|---|
| A limit per user, key or IP | `@freecorps/ember-rate-limit` | never write your own counter for it | below |
| At most N calls to a slow or paid API at a time, retries, a callback | `@freecorps/ember-workpool` | one job with no cap: `ctx.scheduler.runAfter(0, internal.x.y, args)` | [references/jobs.md](references/jobs.md) |
| Several steps with sleeps, events and retries between them | `@freecorps/ember-workflows` | two steps: the first schedules the second. A row that waits for a time: `.due()` on an index. Every night: `cronJobs` | [references/jobs.md](references/jobs.md) |
| Fill a field in old rows | `@freecorps/ember-migrations` | the table has a few hundred rows: one internal mutation | [references/jobs.md](references/jobs.md) |
| Send or receive email | `@freecorps/ember-email` | another provider: `fetch` in an action | [references/messaging.md](references/messaging.md) |
| Push to phones | `@freecorps/ember-push` | | [references/messaging.md](references/messaging.md) |
| Send webhooks to the user's customers | `@freecorps/ember-webhooks` | receiving one: `httpAction` in `ember/http.ts` | [references/messaging.md](references/messaging.md) |
| AI chat, tools, streamed answers | `@freecorps/ember-agent` | one model call with no thread: `fetch` in an action | [references/ai-agent.md](references/ai-agent.md) |
| Who is online, typing, cursors | `@freecorps/ember-presence` | never store cursors in a table | [references/realtime-and-flags.md](references/realtime-and-flags.md) |
| Feature flags, remote config, rollout by percent | `@freecorps/ember-flags` | one constant per environment: `env` in `defineApp` | [references/realtime-and-flags.md](references/realtime-and-flags.md) |
| Who changed what | `@freecorps/ember-audit` | | [references/observability.md](references/observability.md) |
| Product events, funnels, retention | `@freecorps/ember-analytics` | a counter shown in the app: `.aggregate()` on the table | [references/observability.md](references/observability.md) |
| Error tracking for Sentry's SDKs | `@freecorps/ember-sentry` | reading logs: `ember logs` | [references/observability.md](references/observability.md) |
| Offline app, XLSX import, E2EE, encrypted push, Expo updates, lint rules | see the page | | [references/more-packages.md](references/more-packages.md) |

A count per group, a unique name, a cron, a delayed job, file upload and full-text search are in Ember itself: no component.

## Install one: the same five steps for all

1. `npm install @freecorps/ember-rate-limit`. All `@freecorps/ember-*` packages of an app take the same version.
2. Add it to `ember/ember.config.ts`. If the file exists, add one `.use(...)` to it: there is one `defineApp` per app.
3. Run `npx ember codegen` (or keep `npx ember dev` running). `components.rateLimit` exists in `_generated/server` only after that.
4. Make the helper once, in a module, and call it from your functions.
5. Test it with `emberTest({ app })`. Without `app` the component's functions do not exist in the test.

```ts
// ember/ember.config.ts
import { rateLimit } from "@freecorps/ember-rate-limit";
import { defineApp } from "@freecorps/ember-server";

export default defineApp().use(rateLimit);
```

```ts
// ember/limits.ts
import { MINUTE, RateLimiter } from "@freecorps/ember-rate-limit";
import { components } from "./_generated/server";

export const limiter = new RateLimiter(components.rateLimit, {
  // 10 a minute on average, at most 3 at once.
  sendMessage: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 3 },
});
```

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: { messages: defineTable({ author: v.string(), body: v.string() }) },
});
```

```ts
// ember/messages.ts
import { rateLimitErrors } from "@freecorps/ember-rate-limit";
import { v } from "@freecorps/ember-server";
import { mutation } from "./_generated/server";
import { limiter } from "./limits";

export const send = mutation({
  args: { body: v.string() },
  errors: [rateLimitErrors.RateLimited], // so that the page can match it; a list names every error that the function throws
  handler: (ctx, { body }) => {
    const { subject } = ctx.auth.require();
    // No await. A refusal throws the app error RateLimited ({ name, retryAfter }); without `throws` it returns { ok, retryAfter }.
    limiter.limit(ctx, "sendMessage", { key: subject, throws: true });
    return ctx.db.insert("messages", { author: subject, body });
  },
});
```

```ts
// test/messages.test.ts
import { rateLimitErrors } from "@freecorps/ember-rate-limit";
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import app from "../ember/ember.config";
import * as messages from "../ember/messages";
import schema from "../ember/schema";

test("the fourth message at once is refused, and a minute later it is not", async () => {
  const t = emberTest({ schema, app, modules: { messages } });
  const ana = t.withIdentity({ subject: "ana" });
  for (const body of ["1", "2", "3"]) await ana.mutation(api.messages.send, { body });
  const refused = await ana.mutation(api.messages.send, { body: "4" }).catch((e: unknown) => e);
  expect(rateLimitErrors.RateLimited.is(refused)).toBe(true);
  await t.advance(60_000);
  await ana.mutation(api.messages.send, { body: "4" });
});
```

```tsx
// src/Send.tsx
import { isError } from "@freecorps/ember-client";
import { useMutationState } from "@freecorps/ember-react";
import { api } from "../ember/_generated/api";

export function Send({ body }: { body: string }) {
  const send = useMutationState(api.messages.send);
  // By the code, which `errors: [...]` declared. Do not import `rateLimitErrors` here: it brings server code into the page.
  const refused = isError(send.error, api.messages.send, "RateLimited") ? Math.ceil(send.error.data.retryAfter / 1000) : 0;
  return (
    <>
      <button disabled={send.isPending} onClick={() => void send.mutate({ body })}>Send</button>
      {refused > 0 && <p>Too fast. Try again in {refused} s.</p>}
    </>
  );
}
```

## Rules for all of them

| By reflex | What happens | Do |
|---|---|---|
| `await limiter.limit(ctx, ...)` in a mutation | A handler with `await` is refused | In a query or mutation the helpers return the value. In an action the same call returns a Promise: await it |
| Call a component's function from the browser | `FunctionNotFound`: clients never reach a component | Export a function of your own that checks the user, then calls the helper |
| Expect one limit, pool or list for the whole app | Its tables are in the shard of the caller: `org:a` and `org:b` have one each | Usually what you want. For one in all, call it on one shard from an action: `ctx.onShard("global:main")`. Email is always one shard |
| Read a component's table with `ctx.db.query` | The app does not see it | Use the helper (`status`, `list`, `get`) |
| Send HTTP from a mutation | Mutations do no I/O | The helpers only queue there; an action of the component sends |
| Trust that an action ran once | Actions run at least once | Send an idempotency key to the API that you call |
| `components.workpool` after `.use(workpool, { name: "aiPool" })` | A type error | It is `components.aiPool`: `name` is the key, and the prefix of its routes |

- A function in a config is a reference: `config: { hooks: { onInbound: internal.support.onInbound } }`.
- Routes of a component are under its name: `/sentry/...`, `/analytics/track`.
- Secrets: `npx ember env set NAME --env prod` (the value comes from stdin), and `.dev.vars` for `ember dev`. Never in the config or in git.
- Some components make a queue, a binding or use a bucket at the next `ember deploy`. A deploy changes the user's Cloudflare
  account: ask first. Each page says what costs money.
- Moving from Convex: agent, rate-limit, workpool and migrations have an entry with the names of Convex's component, for example
  `@freecorps/ember-rate-limit/convex`. Its README lists each difference.

## What there is not

- No component for payments, SMS, in-app notifications, comments, or search beyond `searchIndex`. Write tables and functions.
- Components of Convex (`@convex-dev/*`) do not run on Ember.
- No page of the installed version? The truth is `node_modules/@freecorps/ember-<name>/README.md` and its types in `dist/`.
