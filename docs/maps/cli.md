# `packages/cli`: a map of its code

The `ember` command. Which file decides what, and where its tests are. Paths are relative to `packages/cli`; another package's are written with its name. Each
file starts with a comment that says more. The codemods (`src/migrate/`, `src/migrate-client/`) have a map of their own: [design/codemod.md](../design/codemod.md).

**The published CLI is one file**: a static import of a package loads with every command. So nothing here imports the root of `@freecorps/ember-auth` statically. TypeScript is loaded by the first file that imports it (`scripts/bundle.ts`), so what every command loads may not import such a file statically: `codegen/index.ts` and `codegen/current.ts` do not, `returnTypes.ts`, `e2ee.ts`, `contracts.ts` and the codemods do. `bin/ember.js` lets Node keep the compiled code, only in a folder that nobody but the user can write to (`bin/compile-cache.js`: it runs as the user). `test/startup.test.ts` runs the bundle with its launcher and holds all three, and that a command never depends on what is kept.

The suite is large: run one or two files at a time. Shared worlds: `test/fake-account.ts` (a Cloudflare account), `test/index-world.ts` and `test/fake-index-buckets.ts` (global indexes), `test/suites.ts` (projects that run a Vitest of their own).
For the files of the codemod and codegen Node loads the sources that a test imports, as `bin/ember.js` does in the repository, and not Vite's module runner (`NATIVE` in `vitest.config.ts`, `test/native-sources.ts`), so a module mock would do nothing there: it throws. One that calls `vi.mock` is loaded by Vite, by its text, like every file outside these two (project `cli`); `test/native-sources.test.ts` names which is loaded which way, and why.

## Codegen

- `src/codegen/index.ts`, and `returnTypes.ts` for the types that functions return. A type error comes from the program that inferred the module, after the files are written (`typeErrorsLater` for `ember dev`; #725, `test/codegen-type-errors.test.ts`). Printed types have no symbol-keyed members (#859, `test/codegen-symbol-keys.test.ts`).
- An error of the evaluated app is mapped to its file and line in `src/eval-error.ts` (`test/eval-error.test.ts`); a crash of TypeScript itself is one function's warning (`isTypeScriptCrash`, `test/codegen-ts-crash.test.ts`) (#245).
- `src/modules.ts` says what is a module of functions: a file with two dots in its name is none (`test/modules.test.ts`). `src/not-migrated.ts` warns about builders that refuse every call.
- `todo()` in ember/auth.config.ts (#238) is recorded, warned about and refused by the deploy in `src/auth-todo.ts`; one that codegen does not reach, by its marker in the built Worker (`test/auth-todo.test.ts`, `test/auth-todo-worker.test.ts`).
- The table of a projection with a named target is in the project's manifest (`withProjectionTables`) and typed in `dataModel.d.ts` (`test/codegen-projections.test.ts`).
- What `ember dev` and `ember deploy` refuse of `defineApp({ origins })` is in `src/origins.ts`.

## Deploy

- `src/deploy/index.ts`; the checks before anything is uploaded in `src/deploy/preflight.ts` (also the `.e2ee()` guard, `e2eeDeployGuard`). `src/deploy/bare-worker.ts` decides whether an existing Worker is one that Ember never deployed to.
- **What the Cloudflare API answers** goes through `src/deploy/cf.ts`. A list that decides what is made, replaced or deleted is read with `listed`: an answer without it stops the command (`test/unlisted.test.ts`).
- **`limits`, `placement`, `observability`**: `src/deploy/plan.ts` (`settingsChanges`, `logsDiffer`); what a version inherits (secrets only) and what the script holds, modelled in `test/fake-account.ts` (`VERSION_FIELDS`, `SCRIPT_FIELDS`); `test/deploy-settings.test.ts`.
- **Queues and their partitions** (`queues.partitions`: create, consume, drain and then delete on a shrink) in `src/deploy/partitions.ts` (`test/deploy-partitions.test.ts`).
- **The shard catalog** (#218, [catalog.md](../design/catalog.md)): the registry's columns and the lock `DirectoryLock` in `src/directory-registry.ts`; what a deploy does with it (new environments start bucketed, `bornStep`; the secrets, the `--gradual` rule, the verification) in `src/deploy/directory.ts` (`test/directory-deploy.test.ts`); `ember shards directory migrate` in `src/directory-migrate.ts` (`test/directory-migrate.test.ts`); losses, `ack-loss` and the scrub in `src/directory-losses.ts` (`test/directory-losses.test.ts`); `ember dev`'s layout in `src/dev-directory.ts` (`test/dev-directory.test.ts`).
- **Replicated tables' pull layout** (#220): a deploy's side `src/deploy/replicas.ts` (`test/replicas-deploy.test.ts`), `ember replicas migrate` `src/replicas-migrate.ts` (`test/replicas-migrate.test.ts`).
- **Due indexes** (#247): the arm walk after a deploy, the parked notice and `ember due arm|ls|parked|retry` in `src/due.ts` (`test/due-arm.test.ts`, `test/due-ops.test.ts`, `test/dev-due.test.ts`).
- **Global indexes and projections** (#248, #249, [routing.md](../design/routing.md) §3.7), both over the registry's `gidx_builds` and `proj_versions`: which builds a version names `src/deploy/global-indexes.ts` (`test/deploy-global-indexes.test.ts`); the registry's numbers, the calls to the buckets and the walk to `ready` `src/global-indexes.ts` (`test/global-indexes.test.ts`); `ember dev` `src/dev-indexes.ts` (`test/dev-indexes.test.ts`, `test/dev-projections.test.ts`); `ember index status|lookup|ready|forget` `src/index-commands.ts` (`test/index-commands.test.ts`, `test/index-projections.test.ts`). The lock of a deploy's last step is `src/deploy-lease.ts`, which ends by itself; the paced walk that `src/due.ts` shares is `src/shard-walk.ts`.
- **Auth shards** (#217: the record `EMBER_AUTH_SHARDS`, the `EMBER_AUTH_PLACE_KEY` generated once) in `src/deploy/auth-shards.ts`, `ember auth shards restore-place-key` in `src/auth-shards.ts` (`test/deploy-auth-shards.test.ts`). **The key of `ctx.tokens`** (`ember keys rotate --tokens`) in `src/token-keys.ts` (`test/token-keys.test.ts`).

## Data

- **`ember import convex`** (contracts.md "Importing from Convex", [import-at-scale.md](../design/import-at-scale.md)): `src/import-convex.ts` has the snapshot, the routes, the one pass over the ZIP (`passOver`), the command and verify; `src/import-convex-delta.ts` is `--from-deployment`. An import copies no row of a replicated table to another shard (`isCopy`).
  - Its stages: `src/import-plan.ts` (the documents still to be sent, in files by shard, each sorted when it is read), `src/import-load.ts` (`Window`: one request a shard, many shards at once; `loadParts`: which documents make a request), `src/import-log.ts` (each request on disk before it is sent, and its answer after).
  - What a run knows of those before it: `src/import-state.ts`. Two sets that must not be mixed: the lines *known to be sent* (only an answer adds to it, and it alone leaves a document out) and where each document *may be* (`src/import-record.ts`, everything that was tried; it alone is compared). `settle` writes both when a plan ends, the state file last. The lock of a run and the flushed replacement of a file are `src/import-files.ts`.
  - **Anything that changes the order of these writes goes through `test/import-model.test.ts`**: the command's own code at random, killed at any write or request, with power cuts, lost answers, other configs and options, and the state of the CLI before plans. A failure prints its seed (`SEED=n`); run some thousands (`WALKS=5000`, `FROM=n`) before the pull request. `test/import-plan.test.ts` has the parts on their own; `test/import-convex-stops.test.ts` and `test/import-convex-delta-stops.test.ts` stop a run at every request; `test/import-kill.test.ts` kills the process against a real runtime.
- **The bodies of `v.blob()`** in an import and an export: `src/import-bodies.ts` (`test/import-bodies.test.ts`). `ember export` says what its documents name and it did not write, and exits 1 (`--allow-missing`).
- `ember migrations run|status|cancel` in `src/migrations.ts` drives the migrations component across shards; `ember migrate convex` is the unrelated codemod.
- Going back to the last release over the official components' tables: `test/component-rollback.test.ts`, with the release's tables from `scripts/component-schemas.ts` (docs/RELEASING.md "After a release").
- `ember e2ee migrate|status|pause|resume|cancel` in `src/e2ee.ts`, over the app's `E2eeMigrations` functions; the client side loads `@freecorps/ember-e2ee` from the project (`test/e2ee.test.ts`).

## Operating

- `ember shards upgrade` ([key-format-4.md](../design/key-format-4.md) §6) in `src/shards-upgrade.ts`, over the walk of `src/shard-walk.ts` (`test/shards-upgrade.test.ts`).
- `ember shards ls` (the live catalog with the admin token, else a "registry snapshot") in `src/shards-ls.ts` (`test/shards-ls.test.ts`), `ember shards accept` (#493) in `src/shards-accept.ts` (`test/shards-accept.test.ts`).
- `ember dev --dashboard` in `src/dev-dashboard.ts`, `ember expo` in `src/expo.ts`, `ember sentry` in `src/sentry.ts`.
