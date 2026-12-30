# Workpool, workflows, migrations

| | Scheduler (`ctx.scheduler`) | Workpool | Workflow |
|---|---|---|---|
| For | one thing later, or right after the commit | many things, at most N at a time | one process of several steps |
| Retries | an action that fails runs again, up to 5 attempts | only with `retry` | only with `retry` on an action step |
| Tells you the end | no | `onComplete`, `status` | `onComplete`, `status`, `steps` |

One app with the three. Install only what you use.

<!-- app: components-jobs -->

```ts
// ember/ember.config.ts
import { migrations } from "@freecorps/ember-migrations";
import { defineApp } from "@freecorps/ember-server";
import { workflows } from "@freecorps/ember-workflows";
import { workpool } from "@freecorps/ember-workpool";

export default defineApp()
  // One install is one pool: give each its name.
  .use(workpool, { name: "aiPool" })
  // Without a retention, finished workflows stay until `cleanup`.
  .use(workflows, { config: { retentionMs: 7 * 86_400_000 } })
  .use(migrations);
```

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    docs: defineTable({ text: v.string(), summary: v.optional(v.string()), error: v.optional(v.string()) }),
    trials: defineTable({ email: v.string(), state: v.string(), plan: v.optional(v.string()) }),
  },
});
```

## Workpool

```ts
// ember/ai.ts
import { v } from "@freecorps/ember-server";
import { vOnCompleteArgs, Workpool } from "@freecorps/ember-workpool";
import { internal } from "./_generated/api";
import { components, internalAction, internalMutation, mutation, query } from "./_generated/server";

const pool = new Workpool(components.aiPool, {
  maxParallelism: 4,
  retry: { maxAttempts: 5, initialBackoffMs: 1000, base: 2 },
});

export const create = mutation({
  args: { text: v.string() },
  handler: (ctx, { text }) => {
    const docId = ctx.db.insert("docs", { text });
    // Commits with the insert. `key`: the same key twice is one item.
    const workId = pool.enqueueAction(
      ctx,
      internal.ai.summarize,
      { text },
      { key: `summarize:${docId}`, onComplete: internal.ai.saved, context: { docId } },
    );
    return { docId, workId };
  },
});

/** The slow work. It can run more than once: it only computes, and `saved` writes. */
export const summarize = internalAction({
  args: { text: v.string() },
  handler: async (_ctx, { text }) => text.slice(0, 5),
});

/** Runs once for each item, also for one that failed or was canceled. */
export const saved = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context, result }) => {
    const { docId } = context as { docId: string };
    const id = ctx.db.normalizeId("docs", docId);
    if (!id || !ctx.db.get(id)) return;
    if (result.kind === "success") ctx.db.patch(id, { summary: String(result.returnValue) });
    if (result.kind === "failed") ctx.db.patch(id, { error: result.error });
  },
});

/** Live: { state: "pending" | "running" | "finished", ... }, or null for an unknown id. */
export const progress = query({
  args: { workId: v.string() },
  handler: (ctx, { workId }) => pool.status(ctx, workId),
});
```

- Set `"resources": { "actions": true }` in `ember.json`. Without it a pool runs one action at a time, whatever
  `maxParallelism` says. `ember dev` has no such queue, so there it is always one at a time.
- The cap is per pool **and per shard**. For one cap in the whole app: `new Workpool(components.aiPool, { maxParallelism: 4, shard: "global:main" })`,
  which only actions can call; the package's README shows the pattern.
- A mutation as work (`enqueueMutation`) runs exactly once, and is not retried unless you ask.
- `cancel` does not stop an action that runs; its result is dropped.

## Workflows

```ts
// ember/trials.ts
import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import { internal } from "./_generated/api";
import { components, internalAction, internalMutation, mutation, query } from "./_generated/server";

const DAY = 86_400_000;
const workflow = new WorkflowManager(components.workflows);

export const trial = workflow.define({
  args: { trialId: v.id("trials"), email: v.string() },
  handler: async (step, { trialId, email }) => {
    await step.runAction(internal.trials.sendWelcome, { email }, { retry: { maxAttempts: 5 } });
    await step.sleep(14 * DAY);
    await step.runMutation(internal.trials.setState, { trialId, state: "ended" });
    const answer = await step.waitForEvent<{ plan: string }>("plan-chosen");
    await step.runMutation(internal.trials.setState, { trialId, state: "paying", plan: answer.plan });
    return answer.plan;
  },
});

export const start = mutation({
  args: { email: v.string() },
  handler: (ctx, { email }) => {
    const trialId = ctx.db.insert("trials", { email, state: "running" });
    // By its name, "<module>:<export>": the reference `internal.trials.trial` runs too, but its type is refused here (0.13.4).
    const workflowId = workflow.start(ctx, "trials:trial", { trialId, email });
    return { trialId, workflowId };
  },
});

export const choosePlan = mutation({
  args: { workflowId: v.string(), plan: v.string() },
  handler: (ctx, { workflowId, plan }) => {
    workflow.sendEvent(ctx, workflowId, "plan-chosen", { plan });
  },
});

export const status = query({
  args: { workflowId: v.string() },
  handler: (ctx, { workflowId }) => workflow.status(ctx, workflowId)?.status ?? null,
});

export const sendWelcome = internalAction({
  args: { email: v.string() },
  handler: async (_ctx, { email }) => {
    console.log(`welcome ${email}`);
  },
});

export const setState = internalMutation({
  args: { trialId: v.id("trials"), state: v.string(), plan: v.optional(v.string()) },
  handler: (ctx, { trialId, ...patch }) => ctx.db.patch(trialId, patch),
});
```

- The workflow's handler is the one place that is `async` without being an action of yours. It is **replayed** from the start at
  every step, so it must be deterministic: no `Date.now()`, `Math.random()`, `fetch` or `ctx.db` in it. Every effect is a `step.*`.
- Steps started together with `Promise.all([...])` run in parallel.
- Changing the order of steps breaks the workflows that already run (`NonDeterminism`). Export a new workflow beside the old one.
- `choosePlan` above has no check of who calls. In an app, find the workflow through a row that the user owns.

## Migrations (backfill)

Needed when a field becomes required and rows are without it. Deploy it as `v.optional` first, run the migration, then deploy it as required.

```ts
// ember/migrations.ts
import { Migrations } from "@freecorps/ember-migrations";
import { components, type DataModel } from "./_generated/server";

const migrations = new Migrations<DataModel>(components.migrations);

export const addPlan = migrations.define({
  table: "trials",
  // A patch, or undefined to leave the row. Rows are done in batches, each a transaction that can be resumed.
  // For a field that is a union of literals, write `"free" as const`.
  migrateOne: (_ctx, doc) => (doc.plan === undefined ? { plan: "free" } : undefined),
});
```

```sh
npx ember migrations run migrations:addPlan --dry-run --env prod     # changes nothing, shows samples
npx ember migrations run migrations:addPlan --all --wait --env prod  # writes in every shard: ask the user first
npx ember migrations status migrations:addPlan --all --env prod      # exits 1 until it is done in every shard
```

These need `EMBER_ADMIN_TOKEN`, the one that the deploy had (skill `ember`, `references/deploy.md`). `--all` is for every shard and works
only with `--env`; without it only `global:main` is migrated. Against `ember dev`, leave out both,
and start it with a token of your choice: `EMBER_ADMIN_TOKEN=local npx ember dev`, and the same for `ember migrations`. A migration cannot be undone:
write the reverse one, or restore. `ember migrate convex` is another thing (a codemod).

## Test all of it

```ts
// test/jobs.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import * as ai from "../ember/ai";
import app from "../ember/ember.config";
import schema from "../ember/schema";
import * as trials from "../ember/trials";

const modules = { ai, trials };

test("the pool writes the summary", async () => {
  const t = emberTest({ schema, app, modules });
  const { docId, workId } = await t.mutation(api.ai.create, { text: "hello world" });
  // Not `finishScheduled()`: it also runs the pool's own cleanup, a day later, and the item is gone.
  await t.advance(1000);
  expect(await t.run((ctx) => ctx.db.get(docId))).toMatchObject({ summary: "hello" });
  expect(await t.query(api.ai.progress, { workId })).toMatchObject({ state: "finished" });
});

test("the trial ends after 14 days and waits for a plan", async () => {
  const t = emberTest({ schema, app, modules });
  const { trialId, workflowId } = await t.mutation(api.trials.start, { email: "ana@example.com" });
  await t.advance(15 * 86_400_000);
  expect(await t.run((ctx) => ctx.db.get(trialId))).toMatchObject({ state: "ended" });
  await t.mutation(api.trials.choosePlan, { workflowId, plan: "pro" });
  await t.advance(1000);
  expect(await t.run((ctx) => ctx.db.get(trialId))).toMatchObject({ state: "paying", plan: "pro" });
  expect(await t.query(api.trials.status, { workflowId })).toBe("completed");
});
```
