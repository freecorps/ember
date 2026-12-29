# `packages/runtime`: a map of its code

Which file decides what, and where its tests are. Paths are relative to `packages/runtime`; another package's are written with its name. Each file starts with
a comment that says more.

## The tests

- The Vitest projects of `vitest.config.ts` are builds with other flags: `runtime` (the default), `due` (`__EMBER_DUE_TEST__`), `cut` (`__EMBER_CUT_TEST__`), `catalog` (`__EMBER_DIR_TEST__`) and `replicas` (`__EMBER_REPLICAS_TEST__`). A new file that needs a flag goes in that project's list there. The flags only hold test knobs and are folded away in `dist/`.
- The models are pure state machines in Node, with CI rows of their own (`test (gidx-model)` runs the one of projections too): `test/directory-model/` (`test:model`), `test/replicated-model/` (`test:model:replicated <job>|all`), `test/gidx-model/` (`test:model:gidx`), `test/projection-model/` (`test:model:projections`). `test/due-model/` runs in the suite.
- **No upper limit by the wall clock.** Assert the order, a count, or which alarm fired (`scheduledTime`). Where only the length of a wait tells two behaviours apart, count `turns()`; a wait for something that only has to happen takes `SOON` (`test/helpers.ts`).
- **Nothing in a test counts on how fast the machine is.** The platform's alarms run by themselves, and between two steps of a test any time can pass, so a test waits for the event and says which turn it looks at (`test/alarms.ts`): `runAlarm(stub)` in place of `runDurableObjectAlarm`, which answers false at once while the alarm that was due runs by itself; `byHand(stub, f)` when a test looks at what each turn does; `retire(stub)` for one that it leaves behind; `alarmOver(i)` inside an object. `soon(ok)` (`test/helpers.ts`) for what is done once a commit is durable. `catalogued(shard)` (`test/helpers.ts`) before a look at all that a shard stores: its registration ends in the background. A period that must not end during the test (a grace, a backoff) is made long or moved in the turn that writes it (`heldPeriods` in `test/catalog-gate-buckets.test.ts`), not taken to be longer than the test.
- `vitest.workerd-setup.mjs` (root; `workerdTest` in `vitest.shared.mjs`) answers what still reaches an object after a test file ended. Every config with `cloudflareTest` must spread `workerdTest` (testing `test/file-end`).
- `vitest.workerd-bundle.mjs` (root) builds the sources and their npm dependencies into one file for each run, and `vitest.config.ts` has workerd load it (`workerdBundle`, `bundleRule`). A source that a test imports by a computed path has to be named in `also`; `vi.mock` of a source, `vi.resetModules` and `vi.spyOn` of a namespace fail, since they would not reach the code under test (testing `test/workerd-bundle`).

## Transactions, and turns that are cut

[partial-writes.md](../design/partial-writes.md) (#493) is the design.

- **The guard**: an app shard's is `turn-guard.ts`, called only by `DoSqlDriver.transaction` and the Shard's boot check. Every other object's (System, the catalog, Auth, the KT witness) is `guarded` in server `turn-guard.ts`. `scripts/check-turn-guard.ts` lists the files that still open a raw `transactionSync`.
- **A commit's guard** sits on its change-log slot, and the change record closes it (`Shard.committing`, `recordCommit`): every write of a commit goes before the record. One after it, or after `loneWrite`, throws in the suite (`__EMBER_GUARD_TEST__`). The alarm's arm inside a commit may write (partial-writes.md §2 has the list).
- **Tests**: `cut-test.ts` is the hook. `test/turn-guard.test.ts` stops every kind of write turn at every write, `test/turn-guard-shipped.test.ts` covers the build that ships, `test/turn-guard-objects.test.ts` the other objects, over `test/cut-objects.ts`. **A new kind of write turn, migration or group of runtime tables goes into `test/cut-turns.ts`.**
- **A shard that an older version left**, with the same schema, is not migrated by a deploy: its first boot in an isolate makes what is newer of Ember's own tables (`engine.ensureTables()`), before the alarm or a file operation can need it. If that fails, the shard boots without them, so that it can still be restored, and the next boot tries again. The isolate's mark (`verifiedInIsolate`) counts only while the stored `deploy_version` is the running one, and a boot that does not take it drops it. `test/older.test.ts` starts from what 0.11.2 left: `test/older-shard.ts` is the `sqlite_master` and rows that its own runtime wrote for the app in `test/older-app.ts`, and is not edited by hand. A store that makes its tables at first use probes for them, and its flag follows a rollback.
- **The upgrade of tables to key format 4** is one step for each turn of the alarm (`upgradeTurn` in `shard.ts`; meta `upgrade` while there is one), asked for by `POST storage/upgrade` (`storageUpgrade`). The steps are server `upgrade.ts` (`test/storage-upgrade.test.ts`).
- **A shard found half saved** stops (`readOnlyStop`, also the state of `RuntimeSchemaTooNew`). An operator accepts the data in `accept.ts`, over server `rebuild.ts`; the first start after it is a trial (`test/accept.test.ts`, `test/accept-sweep-*.test.ts`).
- **Group commit** closes at 8 MiB read and written (`GROUP_BYTES` in `shard.ts`; `test/group-limit.test.ts`, `test/group-commit.test.ts`, `scripts/bench-group-memory.ts`).
- **Jobs whose turn is killed** (#505) in `killed-jobs.ts` and `jobTurn` of `shard.ts`: a marker only after a sign of a kill, suspects alone, `JobKilled` (`test/killed-jobs.test.ts`). A subscriber that kills the shard is contained by the same markers (`SubscriberKills`, `test/killed-subscribers.test.ts`). A component is told when a job of its own fails for good (`defineComponent({ jobFailed })`; `tellJobFailed`, `test/job-failed.test.ts`).
- **The boot's budget for small indexes** and its mark, so that a build that kills the object is not tried again, in `index-budget.ts` (#503, `test/index-build-shard.test.ts`). `test/worker.ts` turns the budget off, so the other tests stage every index.

## Singletons and queues

- **Singleton guard** (PLAN D16): every stub of `global:main`, System or Auth comes from `singletonStub` or `shardStub` (`stubs.ts`; Auth's from `authStub` in auth `src/stub.ts`), whose calls `singletons.ts` counts per operation. `test/singleton-guard.test.ts` and `examples/files-auth-jobs/test/singletons.test.ts` (the real Auth DO) hold steady state at 0 against one allowlist (`test/singleton-allowlist.ts`, each entry with its issue; per layout: `global` in the `runtime` project, a born `buckets` environment, `ALLOWED_BUCKETS`, in `replicas`). `scripts/check-singletons.ts` (`lint:singletons`) rejects a stub or a binding read made elsewhere.
- **Queue partitions** (#219): `queue-partitions.ts` routes action jobs and index deliveries to `EMBER_ACTIONS_<i>` and `EMBER_INDEXING_<i>` by `partitionOf(shard, EMBER_QUEUE_PARTITIONS)`, partition 0 on a missing binding, which is counted (`test/queue-partitions.test.ts`).
- **Local only**: what the runtime allows only under `ember dev` asks `isLocalDev` (`local-dev.ts`), never `EMBER_ENV`, which a deployed environment named `local` has too.

## The shard catalog, global indexes and projections

- **The catalog** ([catalog.md](../design/catalog.md), #218) in `directory.ts` (the buckets, and the root `DirRoot`: its boot check, the reset path, the occupancy cross-check) and the `directory-*.ts` beside it. A build that ships serves it where `EMBER_DIR_LAYOUT` is bound; the marker `ember.directoryProtocol` of `package.json` is what `ember shards directory migrate` checks. Losses: `POST /shards/losses` and 503 `directory_lossy`. Tests: `test/directory-*.test.ts` (`directory-acceptance*` the acceptance criteria, `directory-root-loss.test.ts` and `directory-shipped.test.ts` the root and the build that ships, `directory-upsert-switch.test.ts` the D1 writes).
- **Global indexes** ([routing.md](../design/routing.md), #248): the shard's side `index-sender.ts` (when a batch leaves, its alarm, restore, import, builds; `test/index-sender.test.ts`, and `test/index-sender-open.test.ts`: nothing before the layout is open), the bucket `_dir:gidx:<b>` `index-bucket.ts` (`test/index-bucket.test.ts`), `ctx.directory` `index-reader.ts` (`test/index-reader.test.ts`), the operator's endpoints `index-admin.ts`.
- **Projections** ([projections.md](../design/projections.md), #249): the shard's alarm turns in `projection-sender.ts`, the rows in `index-bucket.ts` (`test/projections.test.ts`; what they cost, `test/projection-rows.test.ts`). For `to: "global:main"`, `projection-puller.ts` says who asks and when (`projPull` of a bucket, `projNotice` and `projErase` of `global:main`; `test/projection-target.test.ts`, `test/projection-puller.test.ts`). Due bindings and projections wait while an import runs (`Shard.holdForImport`).
- A restore of `global:main` is remembered per isolate (`restoredInIsolate` in `shard.ts`): each start until it is over empties the tables of projections with a named target.
- **Imports** (contracts.md "Importing from Convex"): `importBegin` to `importExport` in `shard.ts`, over server `importer.ts`. A call that writes goes through `importOp` (the epoch with the rows, then the sockets), and one that writes documents tells the same as a commit through `importChanges` (replicated log, due rules, global indexes, projections). `importLoad` does all of it in one transaction, and nothing for a request that comes again; `test/import.test.ts`.

## Replication

- **Cross-shard replication** in `replication.ts`; Better Auth organizations in `auth-replicas.ts`, which also has to load in plain Node (entry `/auth-replicas`, for auth's `/test` alone).
- **Copies that a shard asks for again** (`COPIES_OWED` and `askForCopies` in `shard.ts`): after a restore (`test/restore-copies.test.ts`; with real Auth objects, auth `test/plugins/auth-restore.test.ts`) and after accepted half-saved data (`test/accept.test.ts`).
- **Replicated tables** in `replicated.ts`: push, and what both layouts share. A target parked by a refusal of foreign ids is tried again every hour (#803).
- **The pull layout** (#220, [replicated-snapshots.md](../design/replicated-snapshots.md)): the publisher `replicated-publish.ts` (snapshots and deltas in the `EMBER_REPLICAS` bucket; `resyncAll` starts a new lineage, #811), the targets' pull `replicated-pull.ts`, and what a target keeps of its failures `pull-failures.ts` (#812). It is live once `EMBER_REPLICAS` is bound with `EMBER_REPLICAS_LAYOUT` `pull`, or `migrating` during `ember replicas migrate` (`test/replicated-migrate.test.ts`; `test/replicated-publish-inert.test.ts`: the binding without the var is push). The shards of an isolate share their reads and switches: one waits for another's only by a timer of its own (`joined`), as a shard that is reset runs nothing any more, not even a `finally`. The same holds for every promise that one object or request begins and another awaits.
- **An app shard that does not answer** an Auth object's sends (#597): `slow-sends.ts` (`test/slow-targets.test.ts`).
- **The Auth object's outbox** in `auth-outbox.ts`, and its lineage: the app shards that an announcement could not tell are rows of `_ember_auth_untold`, read and written only by `readAnnouncement`, `writeAnnouncement`, `dropAnnouncement` and `putUntold` (#593, `test/auth-outbox-lineage.test.ts`). A restored Auth object (#602): `noticeRestore`, `drainReplication` and `resyncRestored` (auth `test/plugins/auth-restore.test.ts`).
- **Session events** (#235, [auth-commands.md](../design/auth-commands.md) §9): the app shard's half is `auth-session-inbox.ts`, apart from profile sync's `auth-inbox.ts` (`test/auth-session-events.test.ts`); the Auth object's queue is `auth-session-out.ts`.

## Identity

- **`POST auth/revoke`**: its targets per `fromAuth` kind in `revoke-targets.ts` (`test/revoke-derived.test.ts`).
- **Checks of open sockets' tokens** (#670) in `token-checks.ts`: 16 at once per Auth object, 64 in all (`test/socket-renewal.test.ts`). What may wait behind a check, of a renewal, a `hello` or an `auth`, for a socket and for the whole object: `webSocketMessage` in `shard.ts` (the same tests).
- **A revocation while a token is checked, and how long one is remembered**: `Shard.verifyToken` and `revokeMsOf` in `shard.ts` (`test/revoke-meanwhile.test.ts`).
- **Pre-warm** (#243): `mintedFor` in `worker.ts` wakes a tenant's shard when its token is minted, never `global` (`test/prewarm.test.ts`).
- **CORS** of the functions' HTTP routes in `origins.ts` (#729, `test/origins.test.ts`). **The secrets of `ctx.tokens`** in `tokens.ts`.
- **Auth commands'** sender and `ctx.authAdmin`: [auth.md](auth.md).

## Files, bodies and due indexes

- **Files** in `files.ts`; `ctx.storage.open` reads ranges bound to the ETag (`FileChanged`). `filesGraceOf` and `blobGraceOf` in `config.ts`.
- **`v.blob()` bodies** ([blob-fields.md](../design/blob-fields.md), #244) in `blobs.ts` (`BlobMover`: the copy to R2 and the collector; the marks of a restore). `test/blobs.test.ts` kills it at each step; `test/blob-model.test.ts` runs random orders of writes, R2 answers, kills, restores, sweeps and imports.
- **Old rows on their way to R2** (`.retain()`, #222, [cold-tier.md](../design/cold-tier.md) §7.5) in `cold.ts` (`ColdMover`: when it wakes, the steps of a file, what makes it wait, and the files that nothing names; `COLD_MOVER.on` is false until queries read the archive) and `commitCold` of `shard.ts`. `test/cold.test.ts` kills it at each step.
- **Due indexes** ([due-indexes.md](../design/due-indexes.md), #247) in `due.ts` (the cached minimum, the alarm's candidates, the in-flight marker, suspects, deferrals) and `dueTurn` and `runDueBatch` of `shard.ts` (`test/due-indexes.test.ts`). `POST due/arm` is the call of the deploy's arm walk.

## Admin

- New endpoints go in `admin-api.ts` and its `ADMIN_FEATURES`; what the Data Browser edits is `admin-data.ts`. The levels and what each added: contracts.md "Admin / status".
