# Audit log, analytics, error tracking

| | Audit | Analytics | Sentry |
|---|---|---|---|
| Answers | who changed this row, and from what | how many did X, funnels, retention | what broke, where |
| Written | in the transaction of the change | by an action or a route, not in the database | by the SDK, over HTTP |
| Costs | one row per audited write | one Analytics Engine point per event | a Queue, R2, about one row per issue per batch |

For your own functions' logs and metrics there is no install: `ember logs`, `ember metrics` and the Ember Dashboard.

One app with the three. Install only what you use. All of them want `"resources": { "files": true }` in `ember.json`: audit moves
old rows to that bucket, and Sentry stores its events there.

<!-- app: components-observability -->

```ts
// ember/ember.config.ts
import { analytics } from "@freecorps/ember-analytics";
import { audit } from "@freecorps/ember-audit";
import { sentry, sentryErrorReporter } from "@freecorps/ember-sentry";
import { defineApp } from "@freecorps/ember-server";

export default defineApp({
  // Sentry: unhandled errors of your own functions. Application errors of `defineErrors` are not reported.
  onError: sentryErrorReporter({ project: "api" }),
})
  // `shardKinds`: the shards, besides global:main, whose old rows the daily cron archives.
  .use(audit, { config: { retainDays: 90, shardKinds: ["org"] } })
  .use(analytics, {
    config: {
      dimensions: ["plan"], // props that get a column of their own
      measures: ["amount"],
      rateLimit: { binding: "RL_ANALYTICS", limit: 600, period: 60 }, // the route is public: per IP
    },
  })
  .use(sentry, {
    config: {
      projects: [
        // The key is public (it is in the page). Make your own: 16 random hex digits.
        { id: "web", keys: ["d7f3a9c2e1d04b58"] },
        { id: "api", keys: ["b2c9e81f0a7d3364"] },
      ],
    },
  });
```

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    invoices: defineTable({ orgId: v.string(), amount: v.number(), status: v.string(), cardToken: v.string() }).shard("org", "orgId"),
  },
});
```

## Audit

```ts
// ember/triggers.ts
import { auditTriggers } from "@freecorps/ember-audit";
import { components, defineTriggers } from "./_generated/server";

export default defineTriggers({
  ...auditTriggers(components.audit, {
    tables: { invoices: { redact: ["cardToken"] } },
  }),
});
```

```ts
// ember/invoices.ts
import { Audit } from "@freecorps/ember-audit";
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { components, internalMutation, internalQuery } from "./_generated/server";

const auditLog = new Audit(components.audit);

export const create = internalMutation({
  shard: { org: "orgId" },
  args: { orgId: v.string(), amount: v.number(), cardToken: v.string() },
  handler: (ctx, args) => ctx.db.insert("invoices", { ...args, status: "draft" }),
});

export const send = internalMutation({
  shard: { org: "orgId" },
  args: { orgId: v.string(), invoiceId: v.id("invoices") },
  handler: (ctx, { invoiceId }) => {
    ctx.db.patch(invoiceId, { status: "sent" }); // the trigger writes the audit row
    auditLog.log(ctx, { action: "invoice.sent", target: invoiceId, data: { channel: "email" } }); // what no row shows
  },
});

export const history = internalQuery({
  shard: { org: "orgId" },
  args: { orgId: v.string(), invoiceId: v.id("invoices"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { invoiceId, paginationOpts }) => auditLog.list(ctx, { table: "invoices", docId: invoiceId, paginationOpts }),
});
```

```ts
// test/audit.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { internal } from "../ember/_generated/api";
import app from "../ember/ember.config";
import * as invoices from "../ember/invoices";
import schema from "../ember/schema";
import * as triggers from "../ember/triggers";

test("the change is recorded, without the secret", async () => {
  const t = emberTest({ schema, app, modules: { invoices, triggers } });
  const orgId = "acme";
  const invoiceId = await t.mutation(internal.invoices.create, { orgId, amount: 10, cardToken: "tok_1" });
  await t.mutation(internal.invoices.send, { orgId, invoiceId });
  const { page } = await t.query(internal.invoices.history, { orgId, invoiceId, paginationOpts: { numItems: 10, cursor: null } });
  expect(page.map((row) => row.op)).toEqual(["update", "insert"]);
  expect(page[0]?.diff).toEqual({ status: { from: "draft", to: "sent" } });
  expect(JSON.stringify(page)).not.toContain("tok_1");
});
```

- The actor is the identity's subject; jobs, crons and the dashboard are `"system"`.
- Each audited write is one more row with its index entries. Audit the tables that matter, not all.
- `emberTest` runs triggers only if `modules` has the triggers module.

## Analytics

Mutations cannot track: they do no I/O. Track in the browser, in an action, or in an action that the mutation schedules.

```ts
// ember/reports.ts
import { Analytics } from "@freecorps/ember-analytics";
import { v } from "@freecorps/ember-server";
import { components, internalAction } from "./_generated/server";

const analytics = new Analytics(components.analytics);

export const paid = internalAction({
  args: { amount: v.number(), userId: v.string() },
  handler: async (ctx, { amount, userId }) => {
    await analytics.track(ctx, "paid", { amount }, { userId });
  },
});

export const weekly = internalAction({
  handler: async (ctx) => ({
    funnel: await analytics.funnel(ctx, { steps: ["viewed_pricing", "paid"], windowHours: 24, days: 7 }),
    top: await analytics.topEvents(ctx, { sinceHours: 24 }),
  }),
});
```

```ts
// src/analytics.ts
import { createAnalytics } from "@freecorps/ember-analytics/client";

const analytics = createAnalytics({ url: window.location.origin });

export const viewedPricing = (plan: string) => analytics.track("viewed_pricing", { plan });
```

- Reading (`funnel`, `counts`, `topEvents`, `retention`) works only in actions of a deployed app, with the secret
  `EMBER_ANALYTICS_API_TOKEN` (a Cloudflare token with Account Analytics: Read) and `EMBER_ANALYTICS_ACCOUNT_ID`.
  Without them: `AnalyticsNotConfigured`. `ember dev` takes events and keeps none.
- The user comes from the token of the request, never from the body. The data stays for three months: `archive: true` keeps the raw events in R2.
- A page on another origin than Ember works too: the route answers the preflight. Behind a Vite proxy, add `/analytics` to it.

## Sentry-compatible error tracking

Your Ember is the server that Sentry's SDKs report to. If the user already pays for Sentry, keep Sentry: this replaces it.

```ts
// src/errors.ts
import { init } from "@freecorps/ember-sentry/client";

// The small SDK of the package. Those of Sentry (@sentry/react and so on) take the same `dsn`.
export const startErrorTracking = (host: string, release: string) => init({ dsn: `https://d7f3a9c2e1d04b58@${host}/sentry/web`, release });
```

- `ember deploy` makes a queue and an Analytics Engine binding.
- Source maps, from CI: `ember sentry sourcemaps upload --project web --release web@1.2.3 --env prod dist/`, with the secret `EMBER_SENTRY_UPLOAD_TOKEN`.
- Issues stay for ever unless `issueRetentionDays` is set. They can hold personal data.
- Errors are read in the Ember Dashboard, screen "Errors". There is no replay player.
