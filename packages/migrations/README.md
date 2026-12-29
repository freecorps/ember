# @freecorps/ember-migrations

Data migrations for [Ember](https://github.com/freecorps/ember) apps, as a component: walk a table in batches, one
transaction per batch on the shard being migrated, with a persisted cursor, dry runs that are rolled back, reactive
status and serial chains. `ember migrations run|status|cancel` (in `@freecorps/ember-cli`) drives a migration across
every shard.

```sh
npm install @freecorps/ember-migrations
```

## Example

```ts
// ember/ember.config.ts
import { defineApp } from "@freecorps/ember-server";
import { migrations } from "@freecorps/ember-migrations";
export default defineApp().use(migrations);

// ember/migrations.ts
import { Migrations } from "@freecorps/ember-migrations";
import { components, type DataModel } from "./_generated/server";

export const m = new Migrations<DataModel>(components.migrations);
export const addPlan = m.define({
  table: "orgs",
  batchSize: 200,                                                                  // default 100, at most 4096
  migrateOne: (ctx, doc) => (doc.plan === undefined ? { plan: "free" } : undefined), // a patch, or write via ctx.db
});

// in a mutation or action: m.run(ctx, internal.migrations.addPlan, { dryRun?, reset?, batchSize? })
//                           m.runSerially(ctx, [internal.migrations.a, internal.migrations.b])
//                           m.cancel(ctx, internal.migrations.addPlan)
// in a query (reactive):    m.status(ctx, internal.migrations.addPlan), m.list(ctx)
```

Across shards, from the CLI (through the admin function runner, `EMBER_ADMIN_TOKEN`):

```sh
ember migrations run migrations:addPlan --all --wait        # or --shard org:acme; --kind org; --dry-run; --reset
ember migrations status migrations:addPlan --all            # exits 1 unless done on every shard
ember migrations cancel migrations:addPlan --all
```

## How it runs

- `define` returns an internal mutation of your app. It pages the table by `_creationTime` and applies the patch
  `migrateOne` returns (typed against the table, without `_id` / `_creationTime`); `migrateOne` may also write through
  `ctx.db`. The migration's name is the function's name (`migrations:addPlan`).
- Each scheduled mutation job runs batches while its budget lasts (500 documents, at most 16 batches: five batches of
  the default 100), each in a savepoint; their writes and the cursor commit together. A batch that throws is rolled
  back alone (the job's earlier batches commit) and the migration becomes `failed`; running it again resumes from
  that batch. A job over the shard's read/write limits is retried with one batch per job, then with half the batch
  size, down to one document. Status and cancel move per job.
- `dryRun`: one batch, rolled back; returns `processed`, `changed`, `isDone` and up to 10 `{ _id, before, after }`
  samples. Nothing is recorded or scheduled.
- Starting a running migration changes nothing, unless its job is over without it (canceled from outside, or failed for
  good): then it goes on from its cursor. A `done` one is a no-op unless `reset`. `runSerially` starts each
  migration when the previous one is `done`; a failure or cancel stops the chain.
- Inside a component, up to 0.11.0 the app's function of a migration's name ran, not the component's. What such a run left
  is not the component's: its function starts from the beginning once that run is over, a `done` one included, with
  nothing of the old cursor, batch size or chain. While it runs, it is left alone, and `runSerially` queues nothing after
  it: `run` and `runSerially` then answer a `note` with what to start when it is over. So a `done` in a component may be the
  app's function's. Before `if (status !== "done") run()`, compare the status's `fn`, or just call `run`: it takes an old
  row over, and does nothing for the component's own. The other way around, the app's function never changes the component's record: it is
  an error (`MigrationOfComponent`) to go on with it or to start it over. Any other change of a name's function, such as
  one with a `name` of its own that moved to another module, is the same migration: it goes on, or stays `done`.
- `MigrationStatus`: `status` (`running`, `done`, `failed`, `canceled`), `processed`, `changed`, `failed`, `batches`,
  `batchSize`, `cursor`, `fn` (the handle of the function that ran), `lastError?`, timestamps, `next`. `lastError` is a failure only when the status is `failed`. On a
  `done` one it says why the chain ended after it, and what to start then (the case above: a chain from before the upgrade
  that meets a migration of the component).

## Coming from Convex

`@freecorps/ember-migrations/convex` has the names, option shapes and types of `@convex-dev/migrations` **0.3.9**
([`bc9db22`](https://github.com/get-convex/migrations/tree/bc9db229a4ca8ec574fc879945e3e5ae40c9e5d1)) over the same
table, batches, dashboard and `ember migrations`: change the imports, install the component in `ember/ember.config.ts`,
and take `async` and `await` out of the migrations.

```ts
// ember/ember.config.ts                                   // was: convex/convex.config.ts
import { migrations } from "@freecorps/ember-migrations/convex";
export default defineApp().use(migrations);

// ember/migrations.ts
import { Migrations } from "@freecorps/ember-migrations/convex";
export const migrations = new Migrations(components.migrations, { internalMutation, schema });
export const setPlan = migrations.define({
  table: "orgs",
  customRange: (query) => query.withIndex("by_plan", (q) => q.eq("plan", undefined)),
  migrateOne: () => ({ plan: "free" }),
});
export const run = migrations.runner();                                    // { fn: "migrations:setPlan" }
export const runAll = migrations.runner([internal.migrations.setPlan, internal.migrations.setSeats]);
```

`define`, `runner` (of one, of a series, of none), `runOne`, `runSerially`, `getStatus`, `cancel`, `cancelAll`,
`runToCompletion`, and the types `MigrationFunctionReference`, `MigrationArgs` and `MigrationStatus`. As in Convex: the
first batch runs in the call that starts a migration; one that runs is left alone, with `reset` too; a done one is
skipped, unless with `reset` or a `cursor`; a failed or canceled one goes on from its cursor.

In a test, `import migrations from "@freecorps/ember-migrations/test"` is `@convex-dev/migrations/test`: `migrations.register(t, name?)`,
for the `convexTest` of [`@freecorps/ember-testing/convex-test`](https://github.com/freecorps/ember/tree/main/packages/testing#readme).

What is not as in Convex:

| | Convex 0.3.9 | Here |
|---|---|---|
| Where it runs | the deployment's one database | **the shard of the call**: every shard has its own rows and its own progress. All of them: `ember migrations run <name> --all` |
| In a query or a mutation | every call returns a Promise, and so may `migrateOne` | every call returns its value (Ember's are synchronous); in an action, a Promise. An async `migrateOne` fails the migration, and says why |
| After the first batch | one batch per scheduled job | several per job, up to 500 documents or 16 batches, each undone alone if it throws. `getStatus` moves, and `cancel` takes effect, between jobs |
| A scheduled batch over the transaction's limits | the migration has failed | it goes on with less per job: one batch, then half the batch size, down to one document. A **first** batch over them throws to the caller, and nothing is recorded |
| A shard that dies during a batch | the batch runs again | the same: its writes and its cursor commit together |
| `batchSize` | any positive number | an integer, up to 4096 |
| A patch that changes nothing | written | not written |
| `customRange` | needs the `schema` option for an index | does not; `schema` only types the tables |
| `parallelize` | the documents of a batch at the same time | accepted, no effect: one after the other |
| A migration called directly (from the dashboard, or `npx convex run`) | starts itself, as a `runner` of it would | refused, unless with `oneBatchOnly`: use `ember migrations run`, or a `runner` |
| A dry run of a migration that is done | fails with an internal error | refused with what to do: `reset: true` or a `cursor` |
| `next`, in a runner's args | names that do not exist fail the call | fail when their turn comes, with `state: "failed"` |
| What a runner answers | `npx convex` commands | `ember migrations` commands |
| A canceled migration's `next` | in `getStatus`, until the next run | only in what `cancel` answers |
| `runToCompletion` of one that runs | runs batches next to its job's | leaves it alone and answers with its status |
| `cancelAll` | 100 migrations per call, then a job | all in the call; the status of up to 100 |

Not here: `isNewFormatCursor`, `getFunctionMetadata` and `getTransactionMetrics` (Convex's own runtime), and the
component's `lib:clearAll`. A cursor of a Convex deployment is none of Ember's.

**Going back to a release without `/convex`:** the rows of both entries open as before, but for two: a series that is on
its way (or has failed), and a migration between two runs of `oneBatchOnly`. A shard that has one is refused by the earlier
release's schema check (`field chain was removed but documents still have it`, or `paused`). So first let them finish, or
`cancelAll` the series that run.

**Going back to 0.11.0 with migrations inside a component:** first let them finish. That release goes on with an unfinished
one with the app's function of its name, and after the next upgrade the component's starts from the beginning: rows that
were done get it twice.

## Limits

- State lives in the shard being migrated: every shard migrates on its own; the CLI fans out over the shard catalog.
- A new required field takes two deploys: ship it as `v.optional(...)` with every writer already setting it, and
  start the migration only once no older version still takes writes (with `ember deploy --gradual`, after the rollout
  reaches 100%). A document written without the field after its batch has passed is not migrated, and the status still
  says `done`. Run the migration on every shard until `ember migrations status <name> --all` exits 0, then make the
  field required (without the name, `status` lists only the migrations a shard already has a row for, so one that never
  started there does not show). A shard that still has documents without the field
  refuses the new schema at boot (`MigrationRefused`).
- That flow needs the field to keep its storage when it becomes required. An optional field that also accepts `null`
  (`v.optional(v.union(v.string(), v.null()))`) lives in the JSON column, and the required one gets a column of its
  own: the planner refuses that change on a table with data even when every document has the field.
- Rows that `.retain()` froze are migrated like any other, for as long as they are in the shard.
- Not to be confused with `ember migrate convex`, the codemod.

Contract: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md),
"Data migrations". Tests with usage: [`packages/migrations/test`](https://github.com/freecorps/ember/tree/main/packages/migrations/test).

License: MIT.
