# @freecorps/ember-workflows

Durable multi-step functions for [Ember](https://github.com/freecorps/ember) apps, as a component on the shard
scheduler: journaled steps, durable sleeps (years are fine), events, retries for action steps and a completion
callback. Starting a workflow is atomic with the mutation that starts it, and its status is a reactive query.

```sh
npm install @freecorps/ember-workflows
```

## Example

```ts
// ember/ember.config.ts
import { defineApp } from "@freecorps/ember-server";
import { workflows } from "@freecorps/ember-workflows";
export default defineApp().use(workflows);

// ember/onboarding.ts
import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import { internal } from "./_generated/api";
import { components, mutation, query } from "./_generated/server";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const workflow = new WorkflowManager(components.workflows);

export const onboard = workflow.define({
  args: { domain: v.string() },
  handler: async (step, { domain }) => {
    const zone = await step.runAction(internal.domains.createZone, { domain }, { retry: { maxAttempts: 5 } });
    // Parallel steps: one batch in the journal; the handler goes on once both settled.
    await Promise.all([step.runAction(internal.dns.addRecords, { zone }), step.runAction(internal.email.notify, { domain })]);
    await step.sleep(10 * MINUTE);
    const dns = await step.waitForEvent<{ ok: boolean }>("dns-verified", { timeoutMs: DAY });
    await step.runMutation(internal.domains.activate, { zone, ok: dns.ok });
    return zone;
  },
});

export const start = mutation({
  args: { domain: v.string() },
  handler: (ctx, { domain }) => workflow.start(ctx, internal.onboarding.onboard, { domain }), // atomic with the mutation
});
export const progress = query({ args: { id: v.string() }, handler: (ctx, { id }) => workflow.status(ctx, id) }); // reactive
// elsewhere: workflow.sendEvent(ctx, id, "dns-verified", { ok: true })
```

## What you get

- `new WorkflowManager(components.workflows, { defaultRetry? })`; `define({ args, handler })` returns the driver, an
  internal action you export from an `ember/` module.
- Steps: `step.runQuery`, `step.runMutation`, `step.runAction` (each `(ref, args, { name?, retry? })`, with args and
  result typed by the reference; a `"mod:fn"` name or `unsafeRef` is untyped), `step.sleep(ms)`,
  `step.sleepUntil(time)`, `step.waitForEvent(event, { timeoutMs? })`.
- Parallel steps: steps started together (`Promise.all([...])`, or several branches) are one batch in the journal,
  numbered in call order; on replay, journaled results come back batch by batch, as they ran (so branches of
  different depths always get the same indexes). Each runs as it would alone (queries and mutations in one transaction, one job per action,
  sleep or event); the handler goes on once the whole batch settled (a `Promise.race` waits for all of them).
- `workflow.start(ctx, ref, args, { onComplete?, context? })`, `status` (`current` step; `parallel`: every step of a
  batch still running), `list(ctx, { status?, paginationOpts })` (newest first), `steps` (the journal), `sendEvent`
  (buffered if the workflow is not waiting yet), `cancel`, `cleanup`. In a mutation these are synchronous; in an
  action, Promises.
- Retention: `defineApp().use(workflows, { config: { retentionMs: 7 * DAY, failedRetentionMs: 30 * DAY } })` deletes a
  finished workflow (and its journal) that long after it finished, with one scheduled job per workflow. Default:
  kept until `cleanup`.
- `onComplete` is a mutation run in the transaction that finishes the workflow (`completed`, `failed` or
  `canceled`); if it throws, its writes are undone and the error is logged. When a job of the workflow failed for
  good (below), it runs right after, in a job of its own.
- `cleanup` removes the workflow at once (`status` → null); a journal of more than 200 rows is deleted by follow-up
  jobs, 200 rows each.

## Delivery and limits

- Query and mutation steps run **exactly once**, in the same transaction as their journal entry. Action steps run
  **at least once** and retry per `retry` (`{ maxAttempts, initialBackoffMs?, base? }`; default none, or
  `defaultRetry`).
- The handler must be deterministic: every effect goes through `step.*`. It is replayed on each step (O(n²) CPU in
  steps; `maxSteps` defaults to 1000). One drive run loads the journal once and runs up to 16 query, mutation and
  buffered-event steps in a row before it hands over to a new job. Each new job reloads the whole journal, so rows
  read are still O(n²) in steps, but the journal is reloaded once per 16 steps instead of once per step. An action
  step is one job: the job that runs the action reads the step and the journal once, then replays the handler and
  records the next step in the transaction that settles the action. A journal
  that no longer matches the code fails with `NonDeterminism`.
- When the scheduler gives up on a job of the workflow (its attempts used up by errors, or by kills when the code always
  exceeds a CPU or memory limit): an action step has failed one attempt, a sleep or an event step fails, and a job that
  was replaying the handler ends the workflow as `failed`. (One that had already started the next step changes nothing:
  that step carries the workflow on.) An `onComplete` that always exceeds a limit ends its workflow
  this way too, and only `onComplete`'s own job fails after that. An action step that succeeded stays done, whatever the
  code after it does.
- The workflow lives in the caller's shard; throughput is that shard's.
- Built on the shard scheduler rather than Cloudflare Workflows; contracts.md explains why.

Contract: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md),
"Components" → `workflows`. Tests with usage: [`packages/workflows/test`](https://github.com/freecorps/ember/tree/main/packages/workflows/test).

License: MIT.
