# @freecorps/ember-workpool

Bounded parallelism for [Ember](https://github.com/freecorps/ember) apps: run expensive work (paid APIs, write-backs
to external systems) at most N at a time, with retries and a completion callback that runs in a transaction.

```ts
// ember/ember.config.ts
import { defineApp } from "@freecorps/ember-server";
import { workpool } from "@freecorps/ember-workpool";
export default defineApp().use(workpool, { name: "aiPool" }).use(workpool, { name: "emailPool" });

// ember/ai.ts
import { v } from "@freecorps/ember-server";
import { Workpool, vOnCompleteArgs } from "@freecorps/ember-workpool";
import { internal } from "./_generated/api";
import { components, internalMutation, mutation, query } from "./_generated/server";

const pool = new Workpool(components.aiPool, { maxParallelism: 4, retry: { maxAttempts: 5, initialBackoffMs: 1000, base: 2 } });

export const start = mutation({
  args: { id: v.id("docs") },
  handler: (ctx, a) => pool.enqueueAction(ctx, internal.ai.summarize, { docId: a.id }, { onComplete: internal.ai.saved, context: { docId: a.id } }),
});

export const saved = internalMutation({
  args: vOnCompleteArgs, // { workId, context, result: { kind: "success", returnValue } | { kind: "failed", error } | { kind: "canceled" } }
  handler: (ctx, { context, result }) => { /* same transaction that marks the item finished */ },
});

export const progress = query({ args: { workId: v.string() }, handler: (ctx, a) => pool.status(ctx, a.workId) }); // reactive
```

## What you get

- `enqueueAction` / `enqueueMutation` and their `...Batch` variants. In a mutation they are synchronous and atomic
  with it (the mutation fails, nothing is enqueued); in an action each call is its own transaction.
- At most `maxParallelism` items running per pool **per shard**. FIFO; `priority` (higher first) per item. Action
  items run in parallel through the actions Queue (`ember.json` `resources.actions`); without it the shard runs action
  jobs one at a time in its alarm, so the cap holds but a pool never runs more than one action at once.
- `onComplete` (a mutation) runs exactly once per item, in the transaction that records the result. If it throws,
  its writes are undone, the error is stored on the item (`onCompleteError`) and the item still finishes. When the
  item's job failed for good, or `cancelAll` had more than 200 items to cancel, it runs right after, in a job of its
  own.
- `status(ctx, id)`: `{ state: "pending", position }`, `{ state: "running", attempt, retryAt?, lastError? }` or
  `{ state: "finished", result }`; null once unknown. `stats(ctx)`: pending, running, finished by outcome, totals.
- `cancel(ctx, id)`, `cancelAll(ctx)`: `onComplete` gets `{ kind: "canceled" }`.
- `key`: an idempotency key; while an item with that key is retained, enqueueing again returns its id. Its index is
  sparse (0.10): items without a key cost no index row. In the `...Batch` variants `key` is a function,
  `(args, index) => string`, so each item gets its own key (`{ key: (a) => \`summarize:${a.docId}\` }`); a fixed
  string is a type error (and throws), since it would make the whole batch one item.
- `onComplete` is typed against the work: its `result.returnValue` must accept what the work function returns
  (`vOnCompleteArgs` takes anything; an args validator with a typed result is checked).

## Retries and delivery

- **Actions** run at least once. A run is a scheduled job (`lib:run`) under the scheduler's lease: if the Worker
  dies, the lease (15 minutes, the longest a Worker invocation may run) runs it again. Make the work idempotent, or
  safe to repeat (an idempotency key sent to the API you call).
- Retries are opt-in: `retry` on the pool (a behavior, or `true` for `DEFAULT_RETRY`) applies to every action item;
  `retry: false` or a behavior on an item overrides it. Delay `initialBackoffMs * base^(n-1)`, ±25% jitter. An item
  keeps its slot while it waits for a retry.
- **Mutations** run exactly once: the work, its result and `onComplete` commit together. They are not retried
  unless the item asks (`retry` on the item); a failing one is rolled back and reported as `failed`.
- A run job that the scheduler gives up on (its attempts used up by errors, or by kills when the work or `onComplete`
  always exceeds a CPU or memory limit) counts as a failed attempt of its item at once. An action that succeeded is not
  one of them: if its `onComplete` is what fails the report, the item finishes as a success and only `onComplete` fails.
- A running item whose job is gone (it ended without reporting, or vanished) is reclaimed by
  the pool's periodic check (`reclaimIntervalMs`, default 5 min; a crashed run comes back sooner through its 15-minute
  scheduler lease): the attempt counts as failed, so the slot is never lost. The check is a scheduled job that runs
  only while the pool has running items. An idle pool keeps one job, for the retention GC of its oldest result, on a
  15-minute boundary (at most the retention), so results that expire in the same window are deleted in one wake.
- Cancelling a queued item, or one whose job has not started (a retry waiting), finishes it at once. An action already
  running cannot be stopped: it keeps its slot until it returns, and then finishes as `canceled` (its result is dropped).

## Per shard, and one cap for all shards

The pool's tables live in the shard of whoever calls it (like every Ember component), so the cap is per pool and per
shard: two org shards each run up to `maxParallelism`. For one cap across the whole app, pin the pool to a shard:

```ts
const globalPool = new Workpool(components.aiPool, { maxParallelism: 4, shard: "global:main" });

// from an action on any shard: the call goes through ctx.onShard("global:main")
export const summarize = action({ args: { docId: v.string() }, handler: (ctx, a) =>
  globalPool.enqueueAction(ctx, internal.ai.run, { docId: a.docId }, { onComplete: internal.ai.saved, key: `summarize:${a.docId}` }) });

// from a mutation: schedule that action (atomic with the mutation); it runs at least once, the key dedupes
ctx.scheduler.runAfter(0, internal.ai.summarize, { docId });
```

Trade-offs: enqueueing from a mutation is no longer atomic with it (the scheduled action is), all pinned work and its
`onComplete` run in `global:main` (to write back, take the caller's shard as an argument and use `ctx.onShard(shard)`
from an action, and write back every `result.kind`: `failed` carries the error, `canceled` nothing; see
`test/testing.test.ts`), work functions must be allowed to run there (no `shard:` of another kind), and every pinned call is
a round trip to that shard. Inside that shard (its queries, its `onComplete`), use `globalPool.here`.

## Settings

| Where | Settings |
|---|---|
| `new Workpool(components.x, options)` | `maxParallelism`, `retry`, `retentionMs`, `reclaimIntervalMs`, `shard`. The first four are sent with every enqueue and stored: the last enqueue wins. |
| `.use(workpool, { name, config })` | `maxParallelism` (default 10), `retentionMs` (default 1 day; 0 deletes an item right after `onComplete`), `reclaimIntervalMs` (default 5 min): used when no helper sent one. |

## Observability

`pool.stats(ctx)` (a reactive query) returns `{ pending, running, finished: { success, failed, canceled }, maxParallelism,
totals: { enqueued, succeeded, failed, canceled, retries, reclaimed } }`. In the dashboard, the pool is two read-only
component tables per shard, `<install>$work` (one row per item: status, attempts, lastError, result) and
`<install>$pool` (settings and totals), and its jobs appear as `@<install>/lib:run`, `lib:runMutation` and
`lib:tick` in the shard's jobs.

## Coming from Convex

`@freecorps/ember-workpool/convex` has the names, option shapes and types of `@convex-dev/workpool` **0.5.1** over the
same component: change the imports, and install the pools in `ember/ember.config.ts`, one per name.

```ts
// ember/ember.config.ts                                  // was: convex/convex.config.ts
import { workpool } from "@freecorps/ember-workpool/convex";
export default defineApp().use(workpool, { name: "emailPool" }).use(workpool, { name: "scrapePool" });

// ember/emails.ts
import { vOnCompleteArgs, vWorkId, Workpool } from "@freecorps/ember-workpool/convex";
const pool = new Workpool(components.emailPool, { maxParallelism: 10, retryActionsByDefault: true, defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 1000, base: 2 } });

pool.enqueueAction(ctx, internal.emails.send, { to }, { onComplete: internal.emails.sent, context: { to }, runAfter: 60_000 });
```

`enqueueAction`, `enqueueMutation`, `enqueueQuery`, their `...Batch`, `cancel`, `cancelAll`, `status`, `statusBatch`,
`defineOnComplete`, `NonRetryableError`, and the validators and types. `defaultRetryBehavior` alone turns no retry on, as
in Convex: that is `retryActionsByDefault`, or `retry` in the call. A thrown `ConvexError` is an application error here
(`defineErrors`, `AppError`), and its payload is the result's `errorData`. So give an `onComplete` of a `/convex` pool the
validators of `/convex`: the main entry's `vOnCompleteArgs` has no such field and refuses it.

In a test, `import workpool from "@freecorps/ember-workpool/test"` is `@convex-dev/workpool/test`: `workpool.register(t, name?)`,
for the `convexTest` of [`@freecorps/ember-testing/convex-test`](https://github.com/freecorps/ember/tree/main/packages/testing#readme).

What is not as in Convex:

| | Convex 0.5.1 | Here |
|---|---|---|
| In a query or a mutation | every call returns a Promise | every call returns its value (Ember's are synchronous); in an action, a Promise |
| The cap | for the whole deployment | per pool **and per shard**; for one cap, see "one cap for all shards" above |
| `maxParallelism` | 0 to 200; 0 starts nothing | 1 to 1000; 0 is refused |
| A retry's delay | ±50% jitter | the same average, ±25% |
| While a retry waits | another item may take its slot | the item keeps its slot |
| `maxAttempts` or `base` below 1 | accepted | refused |
| `onComplete` of an action or a query | in the transaction that completes the item; if it throws, it is undone and runs once more in one of its own | the same; if that one throws too, the error is stored as `onCompleteError` |
| `onComplete` of a mutation | in a transaction after the mutation's | in the mutation's own; one that throws is undone, stored as `onCompleteError`, and leaves the mutation's writes |
| `cancel` | an item that has not started, or that waits for a retry, is `canceled`; an action that runs ends as it ends (`success`, `failed`), and is `canceled` only if it would have been retried | the same (the main entry's `cancel` drops the result of an action that runs) |
| An action whose worker died, or that ran out of time | that attempt has failed; it runs again only if it has a `retry` | the same: with `retry: false`, never twice. It is found when its lease ends, 15 minutes after it was handed out |
| An action that returns what cannot be sent (a `Date`) | a failed attempt | the item is `failed`, not retried: the work was done |
| `enqueue...Batch` from an action | one transaction, or several past 8 MB of arguments | several past 1,000 items: the first ones may be in when a later one fails. In a mutation, all or none in both |
| `runAt` more than 4 years ahead | becomes a year from now | kept as it is |
| `runAt` / `runAfter`, when due | joins the queue at its time | joins it at the place it was enqueued at: before what was enqueued later |
| A finished item's status | `finished`, for good | the same (an id nobody knows is `finished` in both); its row, which has no return value, goes after `retentionMs` |
| `logLevel`, `name`, `cancelAll`'s `limit` | logs, a label, a page size | accepted, no effect: see the dashboard; `cancelAll` cancels every item |
| `enqueueMutationBatch(ctx, fn, [])` | an empty list | the same, nothing is written |

**Going back to a release without `/convex`:** a pool that only the main entry used opens as before. One that has items
of `/convex`, finished ones too, is refused by the earlier release's schema check (`field convex was removed but documents
still have it`), and with it every shard that has such items. So first deploy a version that enqueues nothing through
`/convex`, let the pool finish (or `cancelAll`), and wait for `retentionMs` (1 day by default).

## Testing

`emberTest({ schema, modules, app })` from `@freecorps/ember-testing` composes the component in; `t.advance(ms)` runs
the item, its retries and `onComplete` on the test clock. See `test/testing.test.ts`.
