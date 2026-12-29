# `packages/server`: a map of its code

Which file decides what, and where its tests are. Paths are relative to `packages/server`; another package's are written with its name. Pure TypeScript: no
Cloudflare and no Node-only API. Each file starts with a comment that says more.

## Schema

- **Union tables** (`defineTable(v.union(...))`, #245, [union-tables.md](../design/union-tables.md)): the merged document in `schema.ts` (`mergeVariants`), writes checked by `writeShapeOf` in `variants.ts`, the planner's row check in `migrate.ts`. Fields with another type per variant, and `textReadAsFile` in `files.ts`, which keeps file refcounts exact across variants and type changes: `test/union-fields.test.ts`, `test/union-fields.property.test.ts`.
- **Introspection** (`schema.doc`, `schema.id`, `table.export()`, #245) in `introspect.ts` (`test/introspect.test.ts`: a walker that erases one tenant's rows must visit every table).
- **DDL and the migration planner** in `ddl.ts`, `layout.ts` and `migrate.ts`. The keys a row holds, and their columns, come from `storedKeys` (`ddl.ts`) and `keyColumn` (`storage.ts`) for the storage of its table, never from a name (`lint:stored-keys`; [key-format-4.md](../design/key-format-4.md)). Scans of format 4, whose keys end at the last field, are `tieScan` in `query.ts`, and without the shard key that leads them (`TableStorage.own`, `_s_*` and `_own_*`) both that and `creationScan`; anything that touches them goes through the random model in `test/key-format-4.test.ts` against format 3 (`WALKS=600 SEED=n`), and through what workerd bills (`packages/runtime/test/format-4-rows.test.ts`). New indexes over few rows are built by the migration itself, in its transaction (`smallIndexes`; engine option `indexBuildBudget`, off without it; #503, `test/index-build.test.ts`).
- **`migrated`** in `engine.ts` follows the transaction that it was set in (`ifRolledBack` of the driver, `Undos` in `driver.ts`): set it only through `nowMigrated`. **Ember's own tables** follow the runtime and not the schema version: a new one that the engine makes goes into `OWN_DDL`, from which `ensureTables()` (a boot that did not migrate, was not refused, and is the first of the shard in its isolate) and `migrate()` make it (`test/migrate.test.ts` "Ember's own tables").
- **The schema that shards run** (app, components, replicas and projections) is `schemaInService` in `projection-target.ts`: the Worker, `emberTest` and the CLI all take the version from it (#502).
- **Types**: `DataModelFromSchema` stays a mapped type at its top, or `DataModel` loses its name and the checker walks every table per function (#725, `test/data-model.typecheck.ts`).
- **Where a row of a `.shard()` table may be** (#214, [shard-key.md](../design/shard-key.md)): one rule, `misplaced` in `shard-key.ts`, for the engine's writes, the import and the CLI's dry run (`test/shard-key.test.ts`). Keys without the shard field rely on it (`own`: only that very string), and groups that are never split will: a new way to write a row has to ask it.
- **Rows that stay with their parent** (`.within()`, #224, [within.md](../design/within.md)): `groups.ts` has the declaration's checks, a row's root and the planner of cuts; `engine.ts` has the parent's check (`checkParent`) and the deletes (`deleteChildren`) (`test/within.test.ts`).
- **Imported ids** in `foreignIds.ts`: a Convex id whose table number the shard does not know is accepted in the app's scope and has no document (#803, `test/foreign-unknown.test.ts`).

## Reads and writes

- **`ctx.db.get(table, id)`** and the writes with the table first (#662): one rule in `table-first.ts` for the engine and the local runs, told apart from `get(id)` as Convex does: the last argument is not `undefined` (`test/table-first.test.ts`).
- **Pagination** in `page.ts` (`Places`: a cursor is a tag, a digest of what orders the read, and the key; #682, `test/cursors.test.ts`). **`mergeStreams`** (#240, contracts.md "Merged streams") is `merge.ts`, over the index ranges of `QueryImpl.stream()` (`test/merge-streams.test.ts`, with an oracle and random seeds).
- **Search**: `.eq()` on a filter field stored as JSON compares by `jsonPath` (`layout.ts`) and checks again in JS (`test/search-filter-values.ts` is the table of values that Node and workerd share).
- **What a mutation answers** as it leaves is `answer.ts` (`answerText`, `sendableError`, `MAX_ANSWER_BYTES`), shared by the shard's group commit and `emberTest` (#520, `test/answers.test.ts`).
- **`syncValue`** (`sync-value.ts`): synchronous code that is given a Promise fails its run even when the error is caught; `syncRun` is around each query and mutation, `actionRun` around each action (`test/sync-value.test.ts`). `deepFreeze` (`deep-freeze.ts`), `runAll` (`run-all.ts`) and `keep` (`keep.ts`) are what the codemod writes for a constant that a module keeps, for a caught `Promise.all` and for a failed load that is kept. A `ctx` stops working when its function ends (`test/ended-ctx.test.ts`), and each call has a new one (`test/ctx-identity.test.ts`).
- **Transaction state** (#240, contracts.md "Transaction state"): `defineTxnState` and `TxnFrame` in `txn.ts`, one frame per mutation call, flushed in the engine's `mutateIn`; with `keep`, flushed once and there until the mutation ends (`test/txn-state.test.ts`, in a replica's delivery `test/replica-limits.test.ts`; every path of the runtime in runtime `test/triggers.test.ts`).
- **`notMigrated`** (`functions.ts`, `test/not-migrated.test.ts`): a builder whose functions refuse every call.
- **Limits** in `limits.ts`. `isTransactionLimit` is an error of the whole call's counters, never of one row of a replica page.
- **The upgrade of tables that exist** to key format 4 in `upgrade.ts` ([key-format-4.md](../design/key-format-4.md) §6): a copy of the new format beside the table, kept by SQLite triggers, verified, then given its name. `upgrade-state.ts` is what it leaves in the database and `stopUpgrade`: whatever changes a table in another way than by writing rows calls it first (`migrate.ts`, `toClassic`, `rebuild.ts`). `test/upgrade.test.ts`, and the walks of `test/key-format-4.test.ts` with an upgrade in the middle.
- **The transaction guard** of every object that is no app shard is `turn-guard.ts` (`guarded(storage, who)`, entry `/turn-guard`, imports nothing; #493, [partial-writes.md](../design/partial-writes.md) §4). `rebuild.ts` recounts what an operator accepted.
- No `;` in text that is part of a `SELECT`: the shard's driver takes it for a write. A function that a test gives to SQLite (`db.function`) must hold nothing of its database: it is never collected.

## Files and bodies

- **Stored files** in `files.ts`; `defineApp({ storage: { fileIds, unreferenced, deleteInUse } })` are its rules (contracts.md "Files"), and a component marks what it stores for itself (`collect`) (`test/files.test.ts`, `test/files-delete-in-use.test.ts`). `ctx.storage.open(id)` in actions: `OpenedFile` in `actionFiles.ts`.
- **`v.blob()`** (#244, [blob-fields.md](../design/blob-fields.md)): `blobs.ts` (the write, and `goneUpTo`, the one rule for when a body is gone), `blob-bodies.ts` (the copy to R2, the collection, `ctx.blobs`, the signed URLs, `backlogNow()` and `usage()` for an operator). `test/blobs.test.ts`.
- **Import and export**: `importer.ts` (bodies, `writtenHere`: an import writes no copy of a replicated table). `import-window.ts`: an import that is open, when no count of `_files` is to be relied on. Whatever deletes for want of a reference asks it (`files.ts`, `blob-bodies.ts`), and every full count (`recountFiles`) ends it; what 0.11 left after a rollback shows by the mark in `import_touched` (`leftByOlder`), and the shard hears of it from `engine.openImport()`; `test/import-window.test.ts`.
- **The engine against a JS model**, by random walks over values whose equality is easy to get wrong (`-0`, NaN): `test/random-model.test.ts` (`EMBER_WALK=41-2000` for more seeds). A stored key is found again only by its key: `Object.is`, `compareValues` or the encoding, never `===`.

## Routing, tokens and global indexes

- **Operator routing** (#249, [operator-routing.md](../design/operator-routing.md)): `checkShard` in `functions.ts` (what an operator's identity keeps: `PERSON_CLAIMS` and `keepClaims`, an allowlist), `Engine.occupied`. `test/operator.test.ts`, here and in runtime; the claim that codegen checks: auth `test/node/operator-claim.test.ts`, cli `test/codegen-operator.test.ts`.
- **Tokens** (`ctx.tokens`, #248, [routing.md](../design/routing.md) §2) in `tokens.ts`: synchronous both ways; the `et1_` format is pinned by `test/token-vectors.ts` (Node, Bun, workerd).
- **Global indexes** (#248, routing.md §3): the schema side in `global-index.ts`, both sides of the protocol in `gidx.ts` (`test/gidx.test.ts`), the checks of `ctx.directory` in `global-lookup.ts`, which `emberTest` shares. Its model is runtime `test/gidx-model/` (`test:model:gidx`): change both together.
- **Projections** (#249, [projections.md](../design/projections.md)): the definition `projection.ts`; both sides over SQL `projection-state.ts`; what they decide `projection-rules.ts`; pages of `ctx.directory.projection` `projection-read.ts`. The named target `to: "global:main"`: its decisions `projection-hop.ts`, the bucket's side `projection-feed.ts`, the table and its applier `projection-target.ts`. The model `test:model:projections` runs these functions.
  - The feed of a named target is written by SQLite triggers (`PROJECTION_FEED_DDL`): never write it from code.
  - A migration that creates, rebuilds or drops a projection's table calls `forgetTargetSql`.
  - Whatever walks every table of a schema has to treat a table with `manifest.projection` on purpose.
- **Queue and bucket placement**: `stableHash` and `partitionOf` in `hash.ts` (MurmurHash3 x86_32).
- **Origins** (`defineApp({ origins })`, #729) in `origins.ts`. **The runtime's names** `_ember:*` are refused to an app by `runtime-names.ts` (#817; runtime `test/runtime-functions.test.ts` has every way of naming one).

## Replicas, due indexes and Better Auth

- **Replica tables and their applier** in `replica.ts`. The replication applier alone has no per-call counters (`isGroupApplier`); the app's code it runs has the app's limits per row, and transaction states flush every `REPLICA_FLUSH` rows (#809, `test/replica-limits.test.ts`).
- **Due indexes** (#247, [due-indexes.md](../design/due-indexes.md)): `.index(...).due(...)` in `due.ts` (`DueSpec` in `TableManifest.due`, `dueArgs`; `test/due-schema.test.ts`, `test/due.typecheck.ts`; codegen's checks in cli `test/codegen-due.test.ts`), the delivery state's SQL in `due-state.ts` (`dueKeys`, `_ember_due`, `DueStore`; `test/due-state.test.ts`).
- **Auth commands** (`auth-commands.ts`, `auth-admin.ts`): [auth.md](auth.md).

## E2EE

- `e2ee.ts`: the manifest, the stored document, the write checks. `e2ee-envelope.ts`: the `_e2ee` contract, entry `/e2ee-envelope`, no crypto. `e2ee-bodies.ts`: what a write of sealed bodies must satisfy (`E2eeBodyConflict`); `e2ee-names.ts`: the form of their names (`test/blobs-e2ee.test.ts`). The deploy guard's rules are in `migrate.ts` (`E2EE_RELAXED_BY`, `E2EE_PLANNER_VERSION`).
