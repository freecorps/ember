import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runtimeCatalog, wholeCatalog } from "./catalog.ts";
import { join } from "node:path";
// `ember` entry: init | codegen | dev | deploy | run | logs.

import { parseArgs } from "node:util";
import { limitWarnings, queryFunctionStats } from "@freecorps/ember-dashboard/metrics-sql";
import { refuseAuthTodos } from "./auth-todo.ts";
import { codegen } from "./codegen/index.ts";
import { adminTokenOf, authSettings, envConfig, findProjectRoot, loadProject, previewEnvName, resolveDirectory, resolveEnv, targetEnv, tokenEnv, workerName, workersDevAdminOnly, type Project } from "./config.ts";
import { migrateCommand, readMigrateRecord } from "./directory-migrate.ts";
import { replicasMigrateCommand } from "./replicas-migrate.ts";
import { dueArmCommand, dueArmOne, dueLs, dueLsLines, dueParked, dueParkedLines, dueRetry, dueTime, type DueOne, environmentShards } from "./due.ts";
import { servedVersions } from "./global-indexes.ts";
import { indexForget, indexLookup, indexReady, indexStatus, keyOf, lookupLines, statusLines } from "./index-commands.ts";
import { versionDirectoryReader } from "./deploy/directory.ts";
import { ackLossCommand, activeVersionIds, cloudflareHistory, deployments, scrubFacts } from "./directory-losses.ts";
import { DEFAULT_DASHBOARD_NAME, deployDashboard } from "./dashboard.ts";
import { deployWithDashboard, destroyDashboard, revealOnce, rotateDashboardToken, type DashboardIo } from "./dashboard-link.ts";
import { interactive, terminalPrompter } from "./prompt.ts";
import { ensureAccessApp } from "./access.ts";
import { CfClient, resolveToken } from "./deploy/cf.ts";
import { DEFAULT_METRICS_DATASET } from "./deploy/plan.ts";
import { addDomain } from "./domains.ts";
import { streamLogs } from "./logs.ts";
import { D1Registry, registryName } from "./registry.ts";
import { deploy, deployExitCode, ensureReplicasBucket, fetchCurrentState, replicasBucketName } from "./deploy/index.ts";
import { pruneCommand, secretsOnlyCommand, type LiveWorker } from "./directory-instance.ts";
import { bumpProgress, reregisterCommand, shedRecords } from "./directory-reregister.ts";
import { preflightDeploy } from "./deploy/preflight.ts";
import { runtimeDirectoryProtocol, runtimeReplicasLayout, runtimeVersion } from "./build.ts";
import { dev } from "./dev.ts";
import { init } from "./init.ts";
import { resolveBaseUrl, run } from "./run.ts";
import { restoreCommand } from "./restore.ts";
import { expoChannel, expoList, expoPause, expoPublish, expoRollback, expoRollout, type ExpoOptions, type ExpoPlatform } from "./expo.ts";
import { cancelMigration, exitCode, migrationStatus, runMigration } from "./migrations.ts";
import { e2eeControl, e2eeExitCode, e2eeMigrate, e2eeStatus, type E2eeDirection } from "./e2ee.ts";
import { sentryPrefix, uploadSourceMaps } from "./sentry.ts";
import { parsePartition } from "./import-partition.ts";
import { importConvex, importLacks, movedText, verifyConvex, type ConvexImportReport } from "./import-convex.ts";
import { deltaKept, importConvexDeltas } from "./import-convex-delta.ts";
import { exportEmber, exportLacks, importEmber, invalidLack, refusedLack } from "./export.ts";
import { copiesLack } from "./import-copies.ts";
import { keysStatus, keysStatusExitCode, rotateKeys, type RotateKind } from "./keys.ts";
import { emberCommand } from "./ember-command.ts";
import { formatSkip, skipAuthEvents, skipExitCode } from "./auth-events.ts";
import { authShardsExitCode, authShardsStatus, formatAuthShards, restorePlaceKey } from "./auth-shards.ts";
import { PLACE_KEY_SECRET } from "./deploy/auth-shards.ts";
import { filesOrphans, parseDuration } from "./files.ts";
import { destroy } from "./destroy.ts";
import { catalogShards, formatShardReport, inspectShard } from "./shards.ts";
import { readDirectoryEnv } from "./directory-registry.ts";
import { acceptCommand } from "./shards-accept.ts";
import { upgradeCommand } from "./shards-upgrade.ts";
import { coldErase, coldRestore, coldStatus, coldVerify } from "./cold.ts";
import { formatShardListing, LOSSY_NOTE, shardListing, snapshotLabel, type ShardListing } from "./shards-ls.ts";
import { directoryStatus, formatDirectoryStatus } from "./directory.ts";
import { checkEnvArgs, DEV_VARS_FILE, envGet, envList, envRm, envSet, loadDevVars, readSecretValue, type EnvTarget } from "./env.ts";

const HELP = `ember <command> [options]

Commands:
  init [dir] [--project name] [--force] [--auth]
                                          Create ember.json and a sample app in ember/ (--auth: auth.config.ts
                                          with email + password and organizations, profile sync, sensitive mutation)
  codegen [--check] [--strict]            Generate ember/_generated (static client types + manifest). --check writes
                                          nothing and fails when the files are out of date (CI); --strict fails on
                                          \`any\`/\`unknown\` results and on errors a function throws without declaring
  types <module:fn>                       Print a function's contract (args, result, errors) as api.d.ts has it
  openapi [--out file] [--url URL]        OpenAPI 3.1 of the public functions (POST /api/<kind>/<fn>) and the typed
                                          routes of ember/http.ts (stdout without --out)
  migrate convex [--src convex] [--out ember | --in-place] [--dry-run] [--force] [--report file.md] [--json file.json] [--check] [--verify]
                 [--strict]
                                          Port a Convex functions folder: queries, mutations and their helpers become
                                          synchronous, imports/validators/ConvexError/crons/convex-helpers triggers are
                                          rewritten, and a report lists what needs a decision. --check fails while
                                          manual items remain (CI); --verify runs codegen + tsc --noEmit on the result;
                                          --json writes the manual items grouped by root cause.
                                          First checks the libraries the functions import (and package.json) against
                                          what runs in an Ember action (workerd + nodejs_compat) and warns; --strict
                                          fails, converting nothing, when a function imports one that does not run
  migrate convex-client [--src dir]... [--convex convex] [--ember ember] [--native] [--dry-run] [--check] [--force] [--report file.md] [--json file.json]
                                          After migrate convex and codegen: moves the clients' imports to
                                          @freecorps/ember-convex-compat and to the Ember functions folder, in
                                          place, and lists what it does not know. Without --src: everything here
                                          but the functions folders. --native goes on, now or later: names that
                                          Ember's own packages have the same come from there, and the report says
                                          what holds the others. Refuses files with uncommitted changes
                                          (--force). --check writes nothing and fails while anything is left
  mcp [--allow-env name ...] [--allow-run name ...]
                                          MCP server on stdio for coding agents: tools schema, functions, types,
                                          codegen (the code on disk), run, data, shards (the running \`ember dev\` by
                                          default), logs, metrics. --allow-env lets the read tools reach a deployed
                                          environment; --allow-run lets run execute there (each mutation/action also
                                          needs confirm: "<env>"). Admin calls use EMBER_ADMIN_TOKEN
  dev [--port 8787] [--no-persist] [--remote [--env dev]] [--dashboard [--dashboard-port 8788]]
                                          Run locally (Miniflare/workerd), rebuild on change. --remote binds the
                                          env's real Workers AI, Vectorize, Browser Rendering and Images (AI Search
                                          stays on the local fallback)
                                          (needs wrangler; billed; dev writes reach those indexes). --dashboard also
                                          serves the Ember Dashboard on http://127.0.0.1:8788 for this runtime: no
                                          login (this machine only), a local registry, no account
  deploy --preflight [--env prod | --url URL] [--shard kind:key ...] [--admin-token T] [--allow-schema-rollback]
                     [--allow-e2ee-migration] [--allow-e2ee-downgrade]
                                          Upload nothing: ask each live shard (the registry catalog, or --shard)
                                          what its migration planner would do with this schema (steps, staged
                                          backfills, storage conversions), against its data, writing nothing.
                                          Fails when any shard would refuse, cannot be checked, or the deployed
                                          runtime is too old to answer, or on a schema rollback (below)
  deploy [--env prod] [--gradual N] [--dry-run] [--message text]
         [--wait [--shard kind:key ...] [--wait-timeout s] [--url URL]] [--admin-token T]
         [--dashboard | --no-dashboard] [--allow-schema-rollback] [--allow-missing-env]
         [--allow-e2ee-migration] [--allow-e2ee-downgrade] [--place-key-out file]
         [--no-due-arm | --due-arm-rate N] [--allow-stale-lookups] [--rebuild-index name ...]
         [--require-indexes]
                                          Deploy ember-<project>-<env> through the Cloudflare API. --wait polls
                                          global:main (+ --shard) until they run the new code and have migrated;
                                          fails on a refused migration.
                                          Stops before uploading when the app schema is one this env already left
                                          for a newer one (registry deploy history) unless --allow-schema-rollback;
                                          --dry-run reports it and exits 1.
                                          Stops when a var declared in defineApp({ env }) is neither a secret on
                                          the Worker nor a var in ember.json, unless --allow-missing-env, and when
                                          an entry of defineApp({ origins }) is no exact origin (with that flag one
                                          whose var is not set is left out)
                                          With .e2ee() tables, every shard first plans the schema against its
                                          documents and the deploy stops on an .e2ee() refusal, with the count per
                                          shard: "required" -> "optional" over encrypted documents or a mode dropped
                                          from wkms, or an encrypted field moved out of .e2ee() into clear
                                          (E2eeDowngradeError) unless --allow-e2ee-downgrade; a change of the
                                          encrypted fields (dropped, retyped, made required) or a blind index over
                                          sealed documents unless --allow-e2ee-migration (then ember e2ee migrate).
                                          Never allowed: "required" over documents in clear, .e2ee() removed over
                                          encrypted ones (migrate --direction encrypt / decrypt first), a scope
                                          change (decrypt first, or another table) and the last v.file() dropped
                                          while _e2ee.files lists files (drop the references first)
                                          An --allow-e2ee-* flag needs every shard checked (its allowance holds
                                          for every shard on the version): one not checked stops the deploy, as
                                          do no shard catalog (registry off), a prebuilt input without its schema,
                                          a first deploy, and a --url that does not answer as this Worker (one of
                                          its active versions; each shard is then asked on that version)
                                          With .due() indexes no deploy armed the shards for yet, wakes every shard
                                          (50/s, --due-arm-rate) once live, so rows already due in idle ones are
                                          delivered; never fails the deploy (the next one, or ember due arm
                                          --resume, goes on with the shards left).
                                          --no-due-arm leaves each shard to its next wake
                                          A deploy that adds or rebuilds a { global: true } index, or a projection
                                          (also one whose version changed), goes live twice
                                          with the same code (the Durable Objects restart both times), then asks
                                          every shard for its rows: until that ends a lookup that finds nobody says
                                          complete: false. If it stops, the deploy warns and exits 0 (1 with
                                          --require-indexes), and ember index ready, or the next deploy, goes on
                                          where it stopped. It needs
                                          EMBER_ADMIN_TOKEN and refuses --gradual. One that removes an index stops
                                          when an index bucket does not answer; --allow-stale-lookups goes live all
                                          the same: for a while a lookup of it may say nobody has a key that
                                          somebody has, and the index is built again when it comes back.
                                          --rebuild-index builds an index again whatever is known of it, for one
                                          whose bucket lost its data (ember index status) or that is in doubt. Use
                                          it also after a rollback made outside the CLI whose deployment was then
                                          deleted from Cloudflare's list: nothing else finds that one. It deploys
                                          this checkout, as every deploy does, and exits 1 unless the index is
                                          complete at the end
                                          The first deploy in a terminal asks whether to add the Ember Dashboard
                                          and saves the answer ("dashboard" in ember.json); CI never asks.
                                          ember.json "limits": { "cpuMs" } and "placement": "smart" are in every
                                          version; a deploy that changes them goes live at 100%
                                          ember.json "workersDev": "admin": the workers.dev address answers only
                                          the operators' API (/api/_ember/*); clients need another address
                                          Refuses while a shard catalog directory operation holds its lock. A
                                          bucketed catalog's environment gets its directory secrets re-sent from
                                          the registry and checked after; it refuses a runtime without bucket
                                          support, and --gradual between versions unlike in bucket support.
                                          Reserves the Worker's EMBER_INSTANCE_ID secret at its first deploy, and
                                          refuses a Worker recreated outside this CLI that already holds data,
                                          naming the fix (a secret removed by hand is re-sent with a warning)
  deploy --preview <branch> [--destroy] [options]
                                          Ephemeral environment preview-<slug> (Worker ember-<project>-preview-<slug>)
                                          derived from environments.preview: its vars and settings, its own Durable
                                          Objects, bucket, queues and indexes. Same branch → same environment.
                                          --destroy deletes it. Other commands take --env preview-<slug>
  destroy [--env name | --preview branch] --yes
                                          Delete ember-<project>-<env>: its dashboard link, the Worker and its Durable Object data, this
                                          env's Vectorize indexes / AI Search instances / indexing queue, the files
                                          queue and (if empty) bucket; the registry's shard catalog of the
                                          env (its rows, directory and instance state; deploy history is kept);
                                          and the R2 bucket ember-<project>-<env>-replicas, emptied first when it
                                          holds only the copies of .replicated() tables, else kept with a warning
  run <fn> ['<json args>'] [--shard kind:key] [--env name | --url URL] [--token T] [--query|--mutation|--action]
                                          Call a query, mutation or action over HTTP (dev by default)
  logs [--env name] [--fn module:fn] [--shard kind[:key]] [--errors] [--json]
                                          Stream the Worker's logs (tail API). --fn/--shard filter per execution
                                          (needs the Worker var EMBER_TRACE=1; else they match log text)
  projects ls [--json]                    Projects and environments in the account registry (D1 ember-registry)
  shards ls [--env name] [--kind k] [--json] [--admin-token T]
                                          The environment's shards: size, schema version, last write. With the admin
                                          token on a bucketed environment, the live catalog (~ = approximate); else
                                          the registry's rows, labeled "registry snapshot" when no token is given
  shards inspect <kind:key> [--env name | --url URL] [--unlisted] [--json] [--admin-token T]
                                          One shard, live (admin endpoints): size, schema and commit version,
                                          tables with row counts, open jobs, subscriptions, files, outbox. Without
                                          --env/--url: the running \`ember dev\`
  shards accept <kind:key> --by <name> [--env name | --url URL] [--yes] [--json] [--admin-token T]
                                          Bring back a shard stopped by PartialWrite with its data as it is (the
                                          other way out is \`restore\`); the shard records who accepted
  <command> --shard kind:key --unlisted   The shard exists, though the app does not declare its kind and the shard
                                          catalog does not list it: open it (a name that has no shard makes one).
                                          For shards inspect and accept, restore, export, migrations, e2ee, auth
                                          events skip, and the --shard of deploy --wait and --preflight. --all needs
                                          none, and cold, due and shards upgrade have --force for it
  shards upgrade <kind:key> | --kind k | --all [--tables a,b] [--dry-run | --stop] [--rate N] [--yes] [--json]
         [--env name | --url URL] [--admin-token T] [--force]
                                          Store the tables of shards that exist in key format 4 (about a third to
                                          two thirds of the bytes), while they serve. --dry-run: what it would save
                                          and write; --stop: end the upgrades that have not switched yet
  cold status|verify <kind:key> | --kind k | --all [--rate N] [--json]
       [--env name | --url URL] [--admin-token T] [--force]
                                          The old rows that .retain() moved to R2: how many, from when, and why
                                          more do not leave. verify: read every file and compare it with the shard
  cold restore <kind:key> --id ID | --table T --from DATE --to DATE [--for 7d] [--yes] [--json]
       [--env name | --url URL] [--admin-token T] [--force]
                                          Put old rows back into their shard, with their group, for so long
  cold erase <kind:key> --id ID | --table T --from DATE --to DATE | --all [--yes] [--json]
       [--env name | --url URL] [--admin-token T] [--force]
                                          Delete old rows from R2 for good, whole groups. --all: a tenant's
  shards directory status [--env name | --url URL] [--json] [--quarantine]
                                          The bucketed shard catalog's layout (the directory root's record, the
                                          legacy catalog's extent; read-only); --quarantine: the names the migration
                                          could not copy (registry; --env only)
  shards directory migrate --env name [--yes] [--dry-run | --abort | --unlock | --drop-legacy]
                          [--accept-quarantined] [--keep-legacy]
                                          Bucket the environment's shard catalog under a short planned pause of
                                          shard registrations (resumable; no rollback after it opens)
  shards directory prune --previous-instance --env name --yes
                                          Confirm a Worker recreated outside this CLI and delete the registry rows of
                                          shards that last reported before the current Worker instance and that the
                                          live Worker does not list (audit_log)
  shards directory reregister [--bucket b]… --env name --yes
                                          Bump the directory generation (every bucket, or the ones named) and record a
                                          loss: active shards re-register within their bucket's window (resumable;
                                          one deploy to 100%: every Durable Object resets)
  shards directory reregister --secrets-only --env name --yes
                                          Re-deploy the deployed version (only a build the registry recorded) with
                                          the registry's directory secrets and EMBER_INSTANCE_ID (one deploy to
                                          100%: every Durable Object resets)
  shards directory ack-loss <L> --env name [--force]
                                          Acknowledge catalog loss L once it is recovered (every active version
                                          bucketed, its holding period over); --force waives the time conditions only
  auth events skip <userId> --kind profile|session [--app-shard S] [--force] [--env name | --url URL] [--json]
                                          Skip a user's profile row (status().authInbox.stuckProfileSync; N Auth shards
                                          only) or session event (status().authSessions.stuckSessionEvents) that an app
                                          shard's subscriber keeps refusing. Each app shard skips only a user it reports
                                          stuck; a stuck delete (the user's, or a session's) or userGone only with
                                          --force (the app keeps the data: remove it yourself)
  auth shards status [--inbox] [--env name | --url URL] [--json]
                                          Every Auth shard (N > 1): users, sessions, directory and pending entries,
                                          queues, rates, AUTH_BUSY count; --inbox: profile sync's stuck users over the
                                          app shards (wakes each one). Exits 1 on a partial answer (a shard or app
                                          shard missing or without an inbox, a sum that did not ask every app shard)
  auth shards restore-place-key --env name  Set EMBER_AUTH_PLACE_KEY again (read from stdin, or a hidden prompt), only
                                          when its fingerprint matches every Auth shard's boot record; else nothing
                                          is written. The first deploy at ember.shards > 1 generated it (--place-key-out)
  replicas migrate --env name [--yes] [--resume | --abort | --unlock | --dry-run]
                                          Move the environment's .replicated() tables from push to the pull layout
                                          (R2 bucket ember-<project>-<env>-replicas): a PITR bookmark of global:main,
                                          a short pause of replicated writes (Unavailable, maintenance; other writes
                                          and reads go on), one deploy to 100%, a verify of every group (rows and
                                          DocSetHash), then resume. Resumable; no way back to push after the resume.
                                          New environments start in the pull layout (ember deploy)
  due arm --env name [--resume] [--rate N] | due arm --shard kind:key [--env name | --url URL] [--force]
                                          Wake every shard (N per second, 50 by default), or one, so it arms its
                                          alarm for the rows of the deployed .due() indexes; --resume goes on with
                                          the walk a deploy or an earlier run left, from any machine (the registry
                                          has its progress). Run it after a rollback made outside this CLI. --shard
                                          refuses a shard the catalog does not have (--force arms, and creates, it)
  due ls --shard kind:key [--json]        The shard's .due() indexes: next time, rows due now, retrying, leased, parked,
                                          halted (--env name | --url URL, --force as above; also for the next two)
  due parked --shard kind:key [--index table.index] [--limit 100] [--json]
                                          The rows no longer delivered (their handler left them due, or threw, on
                                          every attempt), with the last error
  due retry --shard kind:key --index table.index (--all | --id ID [--id ID ...])
                                          Deliver parked rows again, with a new set of attempts: after a deploy that
                                          fixes the handler, which does not give them back by itself
  index status --env name [--json]        Global indexes and projections: which are complete, why one is not, and the
                                          command that goes on. Exits 1 when one is not complete
  index lookup <table.index> ('[key, ...]' | --stdin) [--env name | --url URL] [--cursor C] [--json]
                                          The shards with a row that has the key (a JSON array, a value per field).
                                          --stdin reads the key from there, so that no shell history or process
                                          list has it. Exits 1 when the answer is not complete
  index ready [name] --env name           Ask the shards that are not done yet, without a deploy, and mark the index
       [--accept-missing [--yes]]         complete. --accept-missing lists the shards that are not done; run again
                                          with --yes, it completes the index without those it listed: a lookup may
                                          then say nobody has a key that one of them has
  index forget <kind:key> [--env name | --url URL] --yes
                                          Every index bucket deletes the entries and the name of a shard that has no
                                          rows, or that cannot answer, and the command says when that ended
  domains add <host> [--env name] [--dry-run]
                                          Attach a Custom Domain after checking the zone's routes, custom domains and
                                          the registry for conflicts
  domains ls                              Domains in the registry
  metrics [--env name] [--hours 24] [--all] [--json] [--directory]
                                          p50/p95, error rate and rows per function (Analytics Engine SQL);
                                          --directory adds the shard catalog's directory objects (_dir)
  restore --shard kind:key --list [--env name]
                                          Bookmarks the shard recorded (per deploy, migration and active hour)
  restore --shard kind:key --mark <label>  Record a bookmark now (e.g. before a risky import)
  restore --shard kind:key --to <bookmark | deploy:<version> | ISO time | -2h> [--yes]
                                          Point-in-time restore (30-day window); prints the undo bookmark
                                          (an organization's shard also asks the Auth object for its auth:* rows
                                          again; the command waits for them, and warns when they did not come)
  restore --all --to <deploy:<version> | time> [--yes] [--concurrency 4]
                                          Every shard in the registry catalog back to a deploy point (or time)
  restore ... --discard-newer             Also restore shards refused by RuntimeSchemaTooNew (a newer runtime upgraded
                                          them and the Worker was rolled back) from this runtime: discards everything
                                          written after the bookmark, the newer runtime's writes included (use the
                                          deploy:<version> that brought the newer runtime; undo bookmark printed)
  restore ... --allow-catalog-rollback    Allow restoring global:main to before its shard catalog moved to buckets,
                                          or when that move's time cannot be read (brings back the legacy catalog
                                          table only; needs --yes)
  files orphans [--env name | --url URL] [--grace 24h] [--limit 500] [--delete [--yes]] [--json] [--admin-token T]
                                          Objects of the files bucket that no file row of their shard references
                                          (a failed registration, an upload never confirmed), older than --grace.
                                          Lists them (dry run) unless --delete; pages through the bucket. Exits 1
                                          when a shard could not answer
  import convex <snapshot.zip> [--env name | --url URL] [--admin-token T] [--dry-run] [--strict] [--only t1,t2] [--fresh]
         [--allow-missing] [--concurrency 64] [--plan] [--digest d] [--partition i/N]
                                          Import a Convex snapshot ZIP keeping its ids, _creationTime and storage ids,
                                          routed into shards by ember/import.config.ts (defineImport). Reads the ZIP
                                          once into a plan on disk (.ember/import/, about 1.3 times the uncompressed
                                          tables, deleted at the end), then sends to many shards at once
                                          (--concurrency). The same command goes on after a stop. A run whose route
                                          gives a document another shard than an earlier one stops; --fresh sends all
                                          again, and names the copies that stay in the old shards;
                                          --dry-run reads, routes and validates without uploading, and with --fresh
                                          counts those copies; it exits 1 when documents are invalid, which an import
                                          leaves out (--allow-missing accepts that). Dev by default.
                                          --plan makes the plan, prints it and its digest (which document and file goes
                                          to which shard), and sends nothing; the same command with --digest d instead sends it,
                                          and stops when its plan is another one. --partition 1/4 --digest d loads one
                                          of 4 parts of the shards: run 1/4 to 4/4 on 4 machines, each with the ZIP and
                                          the project, and to go on after a stop the same one on the same machine.
                                          (Another N on another machine is not noticed)
                                          Every import does all that it can, then exits 1 when the documents of a
                                          shard name files or v.blob() bodies that the shard does not have (a snapshot
                                          without its files); --allow-missing accepts that. The same command, or one
                                          with a ZIP that has the bytes, sends them later
  import convex --from-deployment <convex URL> --deploy-key-env VAR [--since cursor] [--watch [--interval 5]]
               [--env name | --url URL] [--strict] [--fresh [--delete-emptied-tables]] [--allow-missing]
                                          Same import from a live deployment (streaming export API: snapshot, then
                                          deltas with deletes; cursor kept in .ember/import/). --watch keeps tailing
                                          until Ctrl-C (cutover). Documents only: files come from a snapshot ZIP.
                                          --fresh reads a new snapshot, and deletes what earlier runs sent and it
                                          does not have, or has in another shard; first it says how many of each
                                          table. A table that would lose every document they sent, or that the
                                          deployment does not list, keeps them and the run exits 1;
                                          --delete-emptied-tables, then or in a later run, deletes them
  import ember <export.zip> [--env name | --url URL] [--strict] [--fresh] [--allow-missing]
                                          Load an \`ember export\` (refresh staging without Convex). Exits 1 as above,
                                          and when it leaves documents out, naming each: one that the schema or the
                                          table's .shard() does not allow, and a row of a .replicated() table that a
                                          shard's copy has and the export's global:main does not. The same for a whole
                                          shard whose kind the target does not declare: deploy there first.
                                          --allow-missing accepts all of that
  export --out <file.zip> (--shard kind:key ... | --all) [--allow-missing] [--env name | --url URL]
                                          Every document, file and v.blob() body of the shards, in Ember's export
                                          format. Exits 1, with the ZIP written, when a shard does not have the bytes
                                          of a file or body that its documents name, or has rows of a .replicated()
                                          table that global:main does not have; --allow-missing accepts that
  import verify convex <snapshot.zip> [--env name | --url URL] [--only t1,t2] [--concurrency 64]
                                          Count and hash (order-independent) the documents per table and shard, and
                                          compare with what the shards hold; exits 1 on a difference
  migrations run <name> [--shard kind:key | --all [--kind org]] [--dry-run] [--reset] [--batch-size N]
                 [--wait [--wait-timeout s]] [--concurrency 8] [--env name | --url URL] [--admin-token T]
                                          Start (or resume) a data migration (@freecorps/ember-migrations) on each
                                          shard (default global:main; --all: the registry catalog). --dry-run runs
                                          one batch per shard, rolled back, and shows what would change
  migrations status [name] [--shard kind:key | --all [--kind org]] [--json]
                                          Progress per shard (processed, changed, failed, last error); exits 1
                                          unless done on every shard (gate for making a field required)
  migrations cancel <name> [--shard kind:key | --all [--kind org]]
                                          Stop it after the current batch (run again to resume)
  e2ee migrate --table T --direction encrypt|decrypt|rekey|upgrade-pq|reshape-fields|reseal-scope
               [--shard kind:key | --all [--kind org]] [--batch-size N] [--restart] [--wait [--wait-timeout s]]
               [--key-file F [--witness URL | --no-kt] [--min-head G:S] [--pin-file P] [--accept-policy-change G:S:H]
                [--user-field f] [--policy-module m] [--all-documents] [--revoke gid|target]...
                [--drop-unreachable-grants T] [--as userId] [--concurrency-docs N] [--delay-ms N] [--yes]]
               [--module m] [--env name | --url URL] [--admin-token T]
                                          Data migration of an .e2ee() table (@freecorps/ember-e2ee/migrations; the
                                          app exports E2eeMigrations.functions() from an ember/ module). encrypt of
                                          a table accepting hpke-* runs on the SERVER (zero-access, workpool steps,
                                          CAS per document, R2 files re-encrypted): started per shard, --wait polls
                                          (--wait-timeout in seconds). Every other direction (and encrypt with
                                          --key-file, into scope-aes-gcm) runs HERE with the keys of --key-file (mode
                                          0600: scope secrets + the chain admin's signing key): decrypt (only where the
                                          org's signed policy leaves the table in clear), rekey (new epoch and DEK;
                                          grants that prove the old DEK re-encapsulated, the rest dropped, #k= links
                                          revoked), upgrade-pq, reshape-fields, reseal-scope (hpke-* ->
                                          scope-aes-gcm). The org chain is verified against the key file's pin (or
                                          --pin-file) or with the witness: never taken from the server alone.
                                          Neither proves it current: rekey, upgrade-pq and decrypt need --min-head
                                          G:S (the org head you know: after the removal and rotation to honor), also
                                          with --witness (the witness sees only the links the server maps into its
                                          log; with it the run also waits until the links served are covered). A
                                          revoked device's grants: --revoke user:<id> (a server can withhold the
                                          revoke_device from the user log too). Content from the
                                          server is published in a signed legacy_import and witnessed (--witness)
                                          before it is written; --no-kt only without a KT log (never for a strict
                                          org). --revoke: grants you revoked (gid, user:<id>, scope:<s>:<epoch>):
                                          always dropped (else the server's revocation list is trusted); only with
                                          rekey --all-documents (every document gets a new DEK). A grant
                                          whose recipient cannot be reached, or a device grant whose grantor's chain
                                          cannot be verified with --witness, stops the run (its gid in the job's
                                          error) unless --drop-unreachable-grants <table> (they lose access),
                                          or --drop-grant <gid> drops just that one (any client re-seal).
                                          --purge-audit redact|delete (encrypt): once done, the table's plaintext
                                          history leaves the app's audit log (E2eeMigrations({ audit })), shards
                                          then R2 archives (only with --all, no --kind: they hold every
                                          shard's history); the server side needs --wait. On a bucketed
                                          catalog the archives are refused after any catalog loss, a
                                          quarantined name or an unchecked one. --accept-directory-loss
                                          scrubs them anyway: a shard that the catalog misses keeps its
                                          plaintext in its own audit log, and out of R2 until it is purged
                                          (the run warns when the app's ember-audit is too old for that).
                                          --user-field: the field naming each document's user (scope "user").
                                          --policy-module: the app's policy module of the table (decrypt).
                                          --accept-policy-change: confirm the signed policy change the run printed.
                                          --all-documents (rekey): also documents already under the current epoch
                                          (--all selects shards). --witness verifies in strict mode.
                                          Done = a full pass over the table found nothing to do, as the shard
                                          reports it; migrate on a done job runs a fresh pass. Asks for the table
                                          name (or --yes)
  e2ee status [--table T --direction D] [--shard kind:key | --all [--kind org]] [--json]
                                          Jobs per shard (read, written, CAS retries, batches); with a table, exits
                                          1 unless done on every shard
  e2ee pause|resume|cancel --table T --direction D [--shard kind:key | --all [--kind org]]
                                          Between batches. resume continues a server-side job from its checkpoint;
                                          a client-side one continues when migrate runs again
  sentry sourcemaps upload --project <id> --release <r> [--dist d] [--url-prefix ~/] [--component sentry]
                           [--env name | --url URL] [--token T] [--dry-run] <dir>
                                          Source maps of a build (*.map under <dir>) to @freecorps/ember-sentry for
                                          that release, named after the scripts they map (~/assets/app.js) with their
                                          debug ids; stored once per content (sha256). Token: EMBER_SENTRY_UPLOAD_TOKEN
                                          (or EMBER_ADMIN_TOKEN). Outside an Ember project: --url and --prefix /sentry
  expo publish --branch <b> [--dir dist] [--message m] [--rollout 0-100] [--platform ios|android]
               [--runtime-version v] [--expo-config file] [--no-channel] [--env name | --url URL] [--admin-token T]
                                          Self-hosted EAS Update (@freecorps/ember-expo-updates): reads \`npx expo
                                          export\` (dist/metadata.json), uploads only the files the project lacks
                                          (SHA-256) and publishes one update per platform on the branch
  expo rollback --branch <b> [--platform p] [--runtime-version v] [--to-embedded]
                                          Take the branch's newest update out: clients get the previous one again
                                          (or the update embedded in the build)
  expo rollout <0-100> --branch <b> [--platform p] [--runtime-version v]
                                          Change the share of installs that get the update in a partial rollout
  expo kill|resume (--channel c | --branch b)
                                          Kill switch: clients get noUpdateAvailable and keep what they run
  expo channel <name> --branch <b> [--rollout-branch x --rollout-percent n | --no-rollout]
                                          Point a channel at a branch, optionally with a share on a second branch
  expo list [--json]                      Channels and branches
  env list [--env name] [--local] [--json]
                                          Secrets (on the Worker) and vars (ember.json) of an environment; values are
                                          never shown. --local: the names in .dev.vars (what \`ember dev\` loads)
  env set <NAME> [--env name]             Set a secret: value from stdin or a hidden prompt (never argv), or
          [--from-env VAR]                from an environment variable. Live at once (new Worker version); kept
                                          by every deploy
  env set <NAME> (<value> | --from-env VAR) --var [--env name]
                                          Plain var in ember.json (environments.<env>.vars); next deploy
  env get <NAME> [--env name] [--reveal [--url URL] [--admin-token T]]
                                          Whether NAME is set and where; --reveal prints the value (secrets are
                                          read through the Worker's admin endpoint: EMBER_ADMIN_TOKEN)
  env rm <NAME> [--env name] [--var]      Delete a secret (or, with --var / a var name, the ember.json var)
  keys rotate [--env name] [--jwt [--emergency --yes | --emergency --resume]] [--files] [--auth-secret --yes [--prune-old-generations]]
              [--tokens [--prune-old-generations --yes | --emergency --yes]]
                                          Rotate the JWT signing key (default; no sign-out), the files URL secret,
                                          the auth secret (signs everyone out), or the key of ctx.tokens; old
                                          generations keep verifying.
                                          --auth-secret keeps every older generation: they decrypt 2FA TOTP secrets
                                          and backup codes, and OAuth tokens under encryptOAuthTokens (#299).
                                          That data moves to the newest one a week after a rotation (keys status).
                                          --prune-old-generations deletes the ones older than the previous once the
                                          rotation is confirmed; refused while any of that data still needs one.
                                          Never run two rotations at once (--auth-secret refuses a generation that
                                          appeared meanwhile, and checks auth/status before any change).
                                          --emergency (an incident): delete the old JWT keys at once, replace the
                                          grant key, rewrite EMBER_AUTH_JWKS and check /api/auth/jwks;
                                          --emergency --resume: finish one that committed (no rotation: rewrite
                                          EMBER_AUTH_JWKS from the Auth DO's current keys, via the admin API)
                                          --tokens keeps every older key: links already sent go on working.
                                          --tokens --prune-old-generations deletes the ones older than the current;
                                          --tokens --emergency (a leaked key) deletes every one: all links sent stop.
  keys status [--env name]                The Auth DO's key material: grant key state, secret generation it is
                                          wrapped under, the generations bound, and how much is still encrypted
                                          under older ones (exits 1 when the grant key is unreadable)
  dashboard deploy [--name ember-dashboard] [--access --access-email you@x.com [--access-domain x.com]
                   [--access-team T.cloudflareaccess.com] [--host H]] | [--access-team T --access-aud A]
                   [--admin you@x.com|@x.com ...]
                                          Deploy the Ember Dashboard into the account (see docs). Access users
                                          are read-only unless --admin lists them (default: --access-email)
  dashboard token                         New dashboard token (the old one stops working), shown once
  dashboard destroy --yes                 Delete the dashboard Worker (registry, audit log and projects stay)

Shared: --registry <name> (or EMBER_REGISTRY_NAME) overrides the registry D1 database (default ember-registry);
--account <id> where no ember.json is at hand.

--env may be left out where ember.json has one environment. With more, a command that writes, deletes, downloads data or
reveals a secret (deploy, destroy, domains add, restore, env set|rm, env get --reveal, keys rotate, export --all) refuses to
run without it; one that only reads takes prod, else the first. Commands that also take --url act on the running
\`ember dev\` without either.

Environment: CLOUDFLARE_API_TOKEN (else \`npx wrangler auth token\`), CLOUDFLARE_ACCOUNT_ID,
EMBER_ADMIN_TOKEN (uploaded as a Worker secret by deploy; enables GET /api/_ember/status|data|crons and --wait),
EMBER_ADMIN_TOKEN__<ENV> (the same for one environment, before EMBER_ADMIN_TOKEN: its name in capitals, - as _, so
EMBER_ADMIN_TOKEN__PROD, or EMBER_ADMIN_TOKEN__PREVIEW_FEAT_X for preview-feat-x; \`ember dev\` reads EMBER_ADMIN_TOKEN alone),
EMBER_METRICS_DATASET (default ember_metrics), EMBER_ANALYTICS_TOKEN / EMBER_TAIL_TOKEN / EMBER_DASHBOARD_TOKEN (dashboard deploy).

Credentials and --url: commands that send the admin token (restore, import, export, migrations, expo, keys rotate|status,
env get --reveal, deploy --wait), \`run --token\` and \`import convex --from-deployment\` only talk to https:// URLs,
or to plain http:// on localhost, 127.0.0.1 and [::1] (\`ember dev\`); any other http:// URL is refused before a request
is made. EMBER_ALLOW_INSECURE_HTTP=1 allows it (a dev runtime on another machine of a trusted network) with a warning.`;

/** The exit code of an export or import, 1 when it is not whole (`lacks`), unless `--allow-missing` accepts it. */
function exitWhole(lacks: string | null, allow = false): number {
  if (!lacks) return 0;
  console.error(`${allow ? "warning" : "error"}: ${lacks}${allow ? "" : "; --allow-missing accepts it"}`);
  return allow ? 0 : 1;
}

function printImportReport(r: ConvexImportReport): void {
  const rows = Object.entries(r.tables).map(([t, x]) => `  ${t.padEnd(24)} ${String(x.read).padStart(9)} read ${String(x.imported).padStart(9)} ${r.dryRun ? "valid" : "imported"} ${String(x.invalid).padStart(7)} invalid ${String(x.skipped + x.orphans).padStart(7)} skipped ${x.elsewhere === undefined ? "" : `${String(x.elsewhere).padStart(9)} of other machines `} ${Object.keys(x.shards).length} shard(s)`);
  console.log(`${r.dryRun ? "Dry run (nothing uploaded)" : r.planned !== undefined ? "Plan (nothing sent)" : "Import"}: ${r.shards.length} shard(s)\n${rows.join("\n")}`);
  const f = r.files;
  if (f.entries) console.log(`  _storage                 ${String(f.entries).padStart(9)} entries ${String(f.imported).padStart(6)} imported ${f.skipped} unreferenced, ${f.missingBytes} without bytes${f.elsewhere ? `, ${f.elsewhere} of other machines` : ""}${f.shaMismatch ? `, ${f.shaMismatch} sha256 mismatches` : ""}`);
  for (const x of r.invalid.slice(0, 10)) console.log(`  invalid ${x.table} ${x.id ?? "?"}${x.shard ? ` (${x.shard})` : ""}: ${x.message}`);
  if (r.invalidFile && Object.values(r.tables).some((t) => t.invalid)) console.log(`  every invalid document: ${r.invalidFile}`);
  const moved = movedText(r.moved ?? 0);
  if (moved) console.log(`  ${moved}`);
  if (r.planned !== undefined) console.log(`  ${r.planned} document(s) to send\n  digest: ${r.digest}\n  To send them: the same command with --digest ${r.digest} instead of --plan`);
  if (r.interrupted) console.log("  interrupted: run the same command again to resume");
}

function cliIo(): DashboardIo {
  return { interactive: interactive(), prompter: terminalPrompter, log: (l) => console.log(l), show: (l) => void process.stdout.write(`${l}\n`) };
}

function maybeProject(): Project | null {
  return findProjectRoot() ? loadProject() : null;
}

/** Cloudflare client for the project's (or --account / CLOUDFLARE_ACCOUNT_ID) account. */
function accountClient(project: Project | null, account?: string, env?: string): CfClient {
  const accountId =
    account ?? (project && env ? envConfig(project, env)?.account : undefined) ?? project?.config.account ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw new Error(`No Cloudflare account: pass --account, set "account" in ember.json or CLOUDFLARE_ACCOUNT_ID.`);
  return new CfClient({ accountId, token: resolveToken() });
}

type DirectoryFlags = {
  env?: string;
  url?: string;
  "admin-token"?: string;
  json?: boolean;
  registry?: string;
  yes?: boolean;
  "dry-run"?: boolean;
  abort?: boolean;
  unlock?: boolean;
  "accept-quarantined"?: boolean;
  "keep-legacy"?: boolean;
  "drop-legacy"?: boolean;
  quarantine?: boolean;
  "previous-instance"?: boolean;
  "secrets-only"?: boolean;
  bucket?: string[];
  force?: boolean;
};

const DIRECTORY_USAGE =
  "usage: ember shards directory status [--env name | --url URL] [--json] [--quarantine]\n" +
  "       ember shards directory migrate --env name [--yes] [--dry-run | --abort | --unlock | --drop-legacy] [--accept-quarantined] [--keep-legacy]\n" +
  "       ember shards directory prune --previous-instance --env name --yes\n" +
  "       ember shards directory reregister [--bucket b]… --env name --yes\n" +
  "       ember shards directory reregister --secrets-only --env name --yes\n" +
  "       ember shards directory ack-loss <L> --env name [--force]";

/**
 * `ember shards directory status | migrate | prune | reregister` (#218, catalog §9.1, §9.2, §7.3, §4.3): the admin
 * endpoints and the registry.
 */
async function shardsDirectory(project: Project, args: string[], values: DirectoryFlags): Promise<number> {
  const sub = args[0];
  if (sub === "ack-loss" ? args.length !== 2 : args.length !== 1 || (sub !== "status" && sub !== "migrate" && sub !== "prune" && sub !== "reregister")) throw new Error(DIRECTORY_USAGE);
  const registry = (env: string) => D1Registry.open(accountClient(project, undefined, env), registryName(values.registry), { create: false });
  if (sub === "status" && values.quarantine) {
    // The registry's `dir_migrate.quarantined` (§9.2 H3): names the copy could not hold.
    const env = resolveEnv(project, values.env).name;
    const reg = await registry(env);
    const rec = await readMigrateRecord((sql, ...p) => reg.exec(sql, ...p), project.config.project, env);
    const q = rec?.quarantined ?? [];
    console.log(values.json ? JSON.stringify(q, null, 2) : q.length ? q.map((x) => `${JSON.stringify(x.shard)}  rowid ${x.rowId}  registered ${new Date(x.registeredAt).toISOString()}`).join("\n") : "No quarantined names.");
    return 0;
  }
  const adminToken = adminTokenOf(values.env, values["admin-token"]);
  if (!adminToken) throw new Error("ember shards directory uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
  if (sub === "status") {
    const target = { url: resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(values.env ? { env: resolveEnv(project, values.env).name } : {}) }), adminToken };
    const s = await directoryStatus(target);
    // The bump progress of an unacknowledged `bump:` loss (catalog §4.3, slice 6a′), read from `/shards/buckets`.
    const progress = s?.layout === "buckets" ? await bumpProgress(target, s) : [];
    console.log(values.json ? JSON.stringify(s, null, 2) : [formatDirectoryStatus(s), ...progress].join("\n"));
    return 0;
  }
  if (!values.env || values.url) throw new Error(`${sub} acts on a deployed environment through the registry: pass --env (not --url)`);
  const env = resolveEnv(project, values.env).name;
  if (sub === "prune") {
    // Only `--previous-instance` exists (D-53 removed `--quarantined`).
    if (!values["previous-instance"]) throw new Error("usage: ember shards directory prune --previous-instance --env name --yes");
    const client = accountClient(project, undefined, env);
    const reg = await registry(env);
    const worker = workerName(project.config.project, env);
    const url = resolveBaseUrl(project, { env });
    await pruneCommand(
      {
        exec: (sql, ...p) => reg.exec(sql, ...p),
        project: project.config.project,
        env,
        worker,
        live: () => liveWorker(client, worker),
        readVersion: versionDirectoryReader({ worker, adminToken, url: async () => url }),
        migration: () => directoryStatus({ url, adminToken, headers: { "x-ember-env": env } }),
        liveShards: () => runtimeCatalog({ url, adminToken, headers: { "x-ember-env": env } }),
        actor: async () => {
          const u = await client.request<{ email?: string }>("GET", "/user");
          return u.success && typeof u.result?.email === "string" ? u.result.email : null;
        },
        log: (l) => console.log(l),
      },
      values.yes ? { yes: true } : {},
    );
    return 0;
  }
  if (sub === "ack-loss") {
    // §4.4, §15 row 4: acknowledges loss <L> once it is recovered (or with --force, its time conditions waived).
    if (!/^[1-9]\d{0,14}$/.test(args[1] ?? "")) throw new Error(`ack-loss takes a loss number ≥ 1 (see \`ember shards directory status\`)\n${DIRECTORY_USAGE}`);
    const L = Number(args[1]);
    const client = accountClient(project, undefined, env);
    const reg = await registry(env);
    const worker = workerName(project.config.project, env);
    const url = resolveBaseUrl(project, { env });
    const admin = { url, adminToken, headers: { "x-ember-env": env } };
    await ackLossCommand(
      {
        exec: (sql, ...p) => reg.exec(sql, ...p),
        project: project.config.project,
        env,
        admin,
        activeVersions: () => activeVersionIds(client, worker),
        readVersion: versionDirectoryReader({ worker, adminToken, url: async () => url }),
        history: () => cloudflareHistory(client, worker),
        // `/shards/buckets?t0=` (slice 6a′): starts the watch of a scope bucket with no record, restarts one stopped before t0.
        shed: (o) => shedRecords(admin, o),
        log: (l) => console.log(l),
      },
      L,
      values.force ? { force: true } : {},
    );
    return 0;
  }
  if (sub === "reregister") {
    await deployable(project);
    const client = accountClient(project, undefined, env);
    const reg = await registry(env);
    const worker = workerName(project.config.project, env);
    if (!values["secrets-only"]) {
      // The generation bump (§4.3, slice 6a′): `--bucket b` (repeatable) narrows its scope.
      const buckets = (values.bucket ?? []).map((b) => (/^(0|[1-9]\d{0,3})$/.test(b) ? Number(b) : NaN));
      if (buckets.some((b) => Number.isNaN(b))) throw new Error(`--bucket takes a bucket number\n${DIRECTORY_USAGE}`);
      const url = resolveBaseUrl(project, { env });
      await reregisterCommand(
        {
          exec: (sql, ...p) => reg.exec(sql, ...p),
          project: project.config.project,
          env,
          admin: { url, adminToken, headers: { "x-ember-env": env } },
          versions: () => workerVersions(client, worker),
          readVersion: versionDirectoryReader({ worker, adminToken, url: async () => url }),
          batch: (stmts) => reg.batch(stmts),
          deployBump: async ({ holder, bundleHash }) => {
            await deploy(project, { env, adminToken, directory: { holder, bundleHash }, ...(values.registry ? { registryName: values.registry } : {}) });
          },
          log: (l) => console.log(l),
        },
        { ...(values.yes ? { yes: true } : {}), ...(buckets.length ? { buckets } : {}) },
      );
      return 0;
    }
    if (values.bucket?.length) throw new Error(`--bucket goes with the generation bump, not --secrets-only\n${DIRECTORY_USAGE}`);
    await secretsOnlyCommand(
      {
        exec: (sql, ...p) => reg.exec(sql, ...p),
        project: project.config.project,
        env,
        versions: () => workerVersions(client, worker),
        deploySecrets: async ({ holder, bundleHash }) => {
          await deploy(project, { env, adminToken, directory: { holder, bundleHash, secretsOnly: true }, ...(values.registry ? { registryName: values.registry } : {}) });
        },
        log: (l) => console.log(l),
      },
      values.yes ? { yes: true } : {},
    );
    return 0;
  }
  const want = resolveDirectory(project, env);
  if (!values["dry-run"] && !values.abort && !values.unlock && !values["drop-legacy"]) await deployable(project);
  const client = accountClient(project, undefined, env);
  const reg = await registry(env);
  const worker = workerName(project.config.project, env);
  const url = resolveBaseUrl(project, { env });
  const readVersion = versionDirectoryReader({ worker, adminToken, url: async () => url });
  await migrateCommand(
    {
      exec: (sql, ...p) => reg.exec(sql, ...p),
      project: project.config.project,
      env,
      admin: { url, adminToken, headers: { "x-ember-env": env } },
      versions: () => workerVersions(client, worker),
      versionProtocol: async (id) => {
        const r = await readVersion(id);
        return "error" in r ? null : r.protocol;
      },
      bundleProtocol: () => runtimeDirectoryProtocol(project.dir),
      deploySecret: async ({ holder, bundleHash }) => {
        await deploy(project, { env, adminToken, directory: { holder, bundleHash }, ...(values.registry ? { registryName: values.registry } : {}) });
      },
      deployVersion: async (versionId) => {
        await client.call("POST", `/workers/scripts/${worker}/deployments`, { strategy: "percentage", versions: [{ version_id: versionId, percentage: 100 }], annotations: { "workers/message": "ember shards directory migrate --abort" } });
      },
      // R18: the account's plan cannot be read with the CLI's token (403), so it is unknown (catalog §2 W18).
      plan: async () => "unknown",
      schemaKinds: Object.keys(((await codegen(project, { check: true })).manifest.schema.shards ?? {}) as Record<string, unknown>),
      log: (l) => console.log(l),
    },
    {
      n: want.buckets ?? 32,
      paidPlan: want.paidPlan,
      ...(values.yes ? { yes: true } : {}),
      ...(values["dry-run"] ? { dryRun: true } : {}),
      ...(values.abort ? { abort: true } : {}),
      ...(values.unlock ? { unlock: true } : {}),
      ...(values["accept-quarantined"] ? { acceptQuarantined: true } : {}),
      ...(values["keep-legacy"] ? { keepLegacy: true } : {}),
      ...(values["drop-legacy"] ? { dropLegacy: true } : {}),
    },
  );
  return 0;
}

/**
 * Before a command that takes the environment's lock and then deploys: what `ember deploy` refuses of the project's own
 * files (`todo()` in ember/auth.config.ts), while nothing has been locked or written. It builds nothing, so a `todo()`
 * codegen does not reach (in a callback, behind a condition) is only refused by the deploy itself.
 */
async function deployable(project: Project): Promise<void> {
  refuseAuthTodos((await codegen(project, { check: true })).loaded.authTodos);
}

/** The Worker as the Cloudflare API lists it (the recreation check's inputs, catalog §7.3). */
async function liveWorker(client: CfClient, worker: string): Promise<LiveWorker> {
  const s = await fetchCurrentState(client, worker);
  return { exists: s.exists, secrets: s.secrets ?? [], shardNs: s.shardNamespace ?? null, activeVersions: s.activeVersions };
}

/** The version at 100% (null: a gradual split or none) and the latest uploaded one (`migrate`'s preconditions). */
async function workerVersions(client: CfClient, worker: string): Promise<{ deployed: string | null; latest: string | null }> {
  const d = await client.call<{ deployments?: Array<{ versions: Array<{ version_id: string; percentage: number }> }> }>("GET", `/workers/scripts/${worker}/deployments`);
  const head = d?.deployments?.[0]?.versions ?? [];
  const v = await client.call<{ items?: Array<{ id: string }> }>("GET", `/workers/scripts/${worker}/versions?per_page=1`);
  return { deployed: head.length === 1 && head[0]!.percentage === 100 ? head[0]!.version_id : null, latest: v?.items?.[0]?.id ?? null };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return 0;
  }
  switch (cmd) {
    case "init": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: "string" }, force: { type: "boolean" }, auth: { type: "boolean" } } });
      const r = init({
        ...(positionals[0] ? { dir: positionals[0] } : {}),
        ...(values.project ? { project: values.project } : {}),
        ...(values.force ? { force: true } : {}),
        ...(values.auth ? { auth: true } : {}),
      });
      console.log(
        `Created in ${r.root}:\n${r.created.map((f) => `  ${f}`).join("\n")}\nNext: install @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client${values.auth ? " @freecorps/ember-auth" : ""}, then \`ember dev\`.\nCoding agents learn Ember from its skills: \`npx skills add freecorps/ember\`.`,
      );
      return 0;
    }
    case "codegen": {
      const { values } = parseArgs({ args: rest, options: { check: { type: "boolean" }, strict: { type: "boolean" } } });
      const project = loadProject();
      const t = Date.now();
      const r = await codegen(project, { ...(values.check ? { check: true } : {}), ...(values.strict ? { strict: true } : {}) });
      for (const w of r.warnings) console.warn(`warning: ${w}`);
      for (const e of r.errors) console.error(`error: ${e}`);
      if (values.check && r.stale.length) {
        console.error(`codegen --check: ${r.stale.join(", ")} out of date in ${project.generatedDir}: run \`ember codegen\``);
        return 1;
      }
      if (r.errors.length) return 1;
      console.log(
        `codegen${values.check ? " --check" : ""}: ${r.manifest.functions.length} functions, ${Object.keys(r.manifest.schema.tables).length} tables${values.check ? " (up to date)" : ` → ${project.generatedDir}`} (${Date.now() - t} ms)`,
      );
      return 0;
    }
    case "openapi": {
      const { values } = parseArgs({ args: rest, options: { out: { type: "string" }, url: { type: "string" } } });
      const project = loadProject();
      // A current manifest.json (generated from the sources as they are) is enough: no need to evaluate the project.
      const { currentManifest } = await import("./codegen/current.ts");
      const manifest = currentManifest(project)?.manifest ?? (await codegen(project, { check: true })).manifest;
      const { openApi } = await import("./codegen/openapi.ts");
      const doc = JSON.stringify(openApi(manifest, { title: project.config.project, ...(values.url ? { url: values.url } : {}) }), null, 2) + "\n";
      if (values.out) {
        writeFileSync(values.out, doc);
        console.log(`openapi: ${values.out}`);
      } else process.stdout.write(doc);
      return 0;
    }
    case "types": {
      const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
      const name = positionals[0];
      if (!name) throw new Error("usage: ember types <module:fn>");
      const project = loadProject();
      // From a current manifest.json + api.d.ts when there is one; else codegen (in memory) works it out.
      const { currentManifest } = await import("./codegen/current.ts");
      const cur = currentManifest(project);
      const r = cur ? { manifest: cur.manifest, contracts: (await import("./codegen/contracts.ts")).contractsFromApiDts(cur.api) } : await codegen(project, { check: true });
      const fn = r.manifest.functions.find((f) => f.name === name || f.name === name.replace(/\.(?=[^.]*$)/, ":").replace(/\./g, "/"));
      const contract = fn && r.contracts.get(fn.name);
      if (!fn || !contract) throw new Error(`no function ${name} (known: ${r.manifest.functions.map((f) => f.name).join(", ")})`);
      console.log(`${fn.name} (${fn.visibility} ${fn.type}${fn.errors?.length ? `, throws ${fn.errors.join(" | ")}` : ""})\n${contract}`);
      return 0;
    }
    case "mcp": {
      const { values } = parseArgs({ args: rest, options: { "allow-env": { type: "string", multiple: true }, "allow-run": { type: "string", multiple: true } } });
      const project = loadProject();
      // Checked now (a typo fails at startup, not on the agent's first call).
      const allowEnv = (values["allow-env"] ?? []).map((e) => resolveEnv(project, e).name);
      const allowRun = (values["allow-run"] ?? []).map((e) => resolveEnv(project, e).name);
      const { mcpCommand } = await import("./mcp/index.ts");
      await mcpCommand(project, { allowEnv, allowRun });
      return 0;
    }
    case "migrate": {
      if (rest[0] === "convex-client") return (await import("./migrate-client/command.ts")).migrateClientCommand(rest);
      const { migrateCommand } = await import("./migrate/command.ts");
      return migrateCommand(rest);
    }
    case "dev": {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" }, "no-persist": { type: "boolean" }, remote: { type: "boolean" }, env: { type: "string" }, dashboard: { type: "boolean" }, "dashboard-port": { type: "string" } } });
      if (values.env && !values.remote) throw new Error("--env only applies with --remote (ember dev is local otherwise)");
      if (values["dashboard-port"] && !values.dashboard) throw new Error("--dashboard-port only applies with --dashboard");
      for (const flag of ["port", "dashboard-port"] as const) {
        const v = values[flag];
        if (v !== undefined && !(/^\d{1,5}$/.test(v) && Number(v) <= 65535)) throw new Error(`--${flag} must be a port number (0-65535), got ${JSON.stringify(v)}`);
      }
      const project = loadProject();
      const server = await dev(project, {
        ...(values.port ? { port: Number(values.port) } : {}),
        persist: !values["no-persist"],
        ...(values.remote ? { remote: { ...(values.env ? { env: values.env } : {}) } } : {}),
        ...(values.dashboard ? { dashboard: { ...(values["dashboard-port"] ? { port: Number(values["dashboard-port"]) } : {}) } } : {}),
      });
      await new Promise<void>((resolve) => {
        const stop = () => void server.close().then(resolve);
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }
    case "deploy": {
      const { values } = parseArgs({
        args: rest,
        options: {
          env: { type: "string" },
          gradual: { type: "string" },
          "dry-run": { type: "boolean" },
          message: { type: "string" },
          wait: { type: "boolean" },
          shard: { type: "string", multiple: true },
          unlisted: { type: "boolean" },
          "wait-timeout": { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          registry: { type: "string" },
          dashboard: { type: "boolean" },
          "no-dashboard": { type: "boolean" },
          preflight: { type: "boolean" },
          "allow-schema-rollback": { type: "boolean" },
          "allow-missing-env": { type: "boolean" },
          "allow-e2ee-migration": { type: "boolean" },
          "allow-e2ee-downgrade": { type: "boolean" },
          preview: { type: "string" },
          destroy: { type: "boolean" },
          "place-key-out": { type: "string" },
          "no-due-arm": { type: "boolean" },
          "due-arm-rate": { type: "string" },
          "allow-stale-lookups": { type: "boolean" },
          "rebuild-index": { type: "string", multiple: true },
          "require-indexes": { type: "boolean" },
        },
      });
      const allowSchemaRollback = !!values["allow-schema-rollback"];
      const e2eeAllow = { ...(values["allow-e2ee-migration"] ? { migration: true } : {}), ...(values["allow-e2ee-downgrade"] ? { downgrade: true } : {}) };
      if (values.destroy && values.preview === undefined) throw new Error("--destroy needs --preview <branch> (`ember destroy --env name --yes` deletes a declared environment)");
      if (values.preview !== undefined) {
        if (values.env) throw new Error("--preview <branch> names the environment itself (preview-<slug>): drop --env");
        if (values.preflight) throw new Error("--preview and --preflight are exclusive");
        const project = loadProject();
        const name = previewOf(project, values.preview);
        if (values.destroy) {
          const clash = (["dry-run", "wait", "gradual", "message", "wait-timeout", "dashboard", "no-dashboard", "allow-schema-rollback", "allow-missing-env", "allow-e2ee-migration", "allow-e2ee-downgrade", "url", "admin-token", "shard", "no-due-arm", "due-arm-rate", "allow-stale-lookups", "rebuild-index", "require-indexes"] as const).filter((k) => values[k] !== undefined);
          if (clash.length) throw new Error(`--destroy deletes the preview: it does not take ${clash.map((k) => `--${k}`).join(", ")}`);
          // --destroy is the explicit ask: a preview's data is disposable by definition (no --yes, CI runs it on branch delete).
          const r = await destroy(project, { env: name, yes: true, ...(values.registry ? { registryName: values.registry } : {}) });
          return r.warnings.length ? 1 : 0;
        }
        console.log(`preview: ${values.preview} → environment ${name} (${workerName(project.config.project, name)}, from environments.preview)`);
        values.env = name;
      }
      if (values.preflight && values["allow-missing-env"]) throw new Error("--preflight uploads nothing: it does not take --allow-missing-env");
      if (values.preflight) {
        const clash = (["dry-run", "wait", "gradual", "message", "wait-timeout", "dashboard", "no-dashboard", "no-due-arm", "due-arm-rate", "allow-stale-lookups", "rebuild-index", "require-indexes"] as const).filter((k) => values[k] !== undefined);
        if (clash.length) throw new Error(`--preflight uploads nothing: it does not take ${clash.map((k) => `--${k}`).join(", ")}`);
        const project = loadProject();
        // --url alone (e.g. `ember dev`) has no registry catalog: global:main and --shard only.
        const env = values.url && !values.env ? null : targetEnv(project, values.env, "deploy --preflight");
        const adminToken = adminTokenOf(env?.name, values["admin-token"]);
        if (!adminToken) throw new Error("--preflight needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
        const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
        // One registry for the catalog and the deploy history, opened on first use.
        let reg: Promise<D1Registry> | undefined;
        const registry = (envName: string) => (reg ??= D1Registry.open(accountClient(project, undefined, envName), registryName(values.registry), { create: false, ddl: false }));
        const gen = await codegen(project);
        for (const w of gen.warnings) console.log(`warning: ${w}`);
        refuseAuthTodos(gen.loaded.authTodos);
        const report = await preflightDeploy({
          url,
          adminToken,
          schema: gen.schema,
          localRuntime: runtimeVersion(project.dir),
          ...(values.shard?.length ? { shards: values.shard } : {}), ...(values.unlisted ? { unlisted: true } : {}),
          ...(allowSchemaRollback ? { allowSchemaRollback } : {}),
          ...(e2eeAllow.migration || e2eeAllow.downgrade ? { e2eeAllow } : {}),
          ...(env
            ? {
                env: env.name,
                catalog: async () => {
                  const reg = await registry(env.name);
                  return wholeCatalog({ exec: (sql, ...p) => reg.exec(sql, ...p), project: project.config.project, env: env.name, target: { url, adminToken } });
                },
                history: async () => (await registry(env.name)).deployHistory(project.config.project, env.name),
              }
            : {}),
        });
        return report.exitCode;
      }
      if (values["no-due-arm"] && values["due-arm-rate"] !== undefined) throw new Error("--no-due-arm and --due-arm-rate are exclusive");
      const dueArmRate = shardsPerSecond(values["due-arm-rate"], "--due-arm-rate");
      if (values.dashboard && values["no-dashboard"]) throw new Error("--dashboard and --no-dashboard are exclusive");
      let gradual: number | undefined;
      if (values.gradual !== undefined) {
        gradual = Number(values.gradual);
        if (!Number.isInteger(gradual) || gradual < 1 || gradual > 100) throw new Error("--gradual must be an integer percentage 1–100");
      }
      let timeoutMs: number | undefined;
      if (values["wait-timeout"] !== undefined) {
        timeoutMs = Number(values["wait-timeout"]) * 1000;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("--wait-timeout must be a positive number of seconds");
      }
      if (!values.wait && (values.shard?.length || values.unlisted || timeoutMs !== undefined)) throw new Error("--shard, --unlisted and --wait-timeout need --wait (or --preflight for the first two)");
      const project = loadProject();
      const env = targetEnv(project, values.env, "deploy");
      const dryRun = !!values["dry-run"];
      // The Ember Dashboard (dashboard-link.ts): decided before the upload, which carries this project's token for it.
      const io = cliIo();
      // A derived preview (by --preview or --env preview-<slug>) is not linked unless asked for (deployWithDashboard).
      const result = await deployWithDashboard(project, {
        flag: values.dashboard ? true : values["no-dashboard"] ? false : undefined,
        env: env.name,
        dryRun,
        io,
        client: () => accountClient(project, undefined, env.name),
        registry: (client) => D1Registry.open(client, registryName(values.registry), { log: io.log }),
        deploy: (dashboardAdminToken, finish) => deploy(project, {
          beforeDueArm: finish,
          ...(dashboardAdminToken ? { dashboardAdminToken } : {}),
          env: env.name,
          ...(gradual !== undefined ? { gradual } : {}),
          ...(values["no-due-arm"] ? { dueArm: false as const } : dueArmRate !== undefined ? { dueArm: { rate: dueArmRate } } : {}),
          ...(values["place-key-out"] !== undefined ? { placeKeyOut: values["place-key-out"] } : {}),
          ...(values.message ? { message: values.message } : {}),
          ...(values["admin-token"] ? { adminToken: values["admin-token"] } : {}),
          ...(values.registry ? { registryName: values.registry } : {}),
          ...(allowSchemaRollback ? { allowSchemaRollback } : {}),
          ...(values["allow-missing-env"] ? { allowMissingEnv: true } : {}),
          ...(e2eeAllow.migration ? { allowE2eeMigration: true } : {}),
          ...(e2eeAllow.downgrade ? { allowE2eeDowngrade: true } : {}),
          ...(values["allow-stale-lookups"] ? { allowStaleLookups: true } : {}),
          ...(values["rebuild-index"] ? { rebuildIndexes: values["rebuild-index"] } : {}),
          ...(values.url ? { e2eeGuardUrl: values.url } : {}),
          ...(values.wait
            ? {
                wait: {
                  ...(values.shard?.length ? { shards: values.shard } : {}), ...(values.unlisted ? { unlisted: true } : {}),
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(values.url ? { url: values.url } : {}),
                },
              }
            : {}),
          dryRun,
        }),
      });
      // A dry run prints its whole plan and the finding, then fails like the real deploy would.
      return deployExitCode(result, values["rebuild-index"], values["require-indexes"]);
    }
    case "run": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          shard: { type: "string" },
          env: { type: "string" },
          url: { type: "string" },
          token: { type: "string" },
          query: { type: "boolean" },
          mutation: { type: "boolean" },
          action: { type: "boolean" },
        },
      });
      const [fn, args] = positionals;
      if (!fn) throw new Error("usage: ember run <module:function> ['<json args>']");
      const r = await run(loadProject(), {
        fn,
        ...(args !== undefined ? { args } : {}),
        ...(values.shard ? { shard: values.shard } : {}),
        ...(values.env ? { env: values.env } : {}),
        ...(values.url ? { url: values.url } : {}),
        ...(values.token ? { token: values.token } : {}),
        ...(values.query ? { kind: "query" as const } : values.mutation ? { kind: "mutation" as const } : values.action ? { kind: "action" as const } : {}),
      });
      console.log(JSON.stringify(r.body, null, 2));
      return r.status < 400 ? 0 : 1;
    }
    case "destroy": {
      const { values } = parseArgs({ args: rest, options: { env: { type: "string" }, yes: { type: "boolean" }, registry: { type: "string" }, preview: { type: "string" } } });
      if (values.preview !== undefined && values.env) throw new Error("--preview <branch> names the environment itself: drop --env");
      const project = loadProject();
      const env = values.preview !== undefined ? previewOf(project, values.preview) : targetEnv(project, values.env, "destroy").name;
      // As `ember deploy --preview <branch> --destroy`: naming the branch is the confirmation (a preview's data is
      // disposable). A declared environment still needs --yes.
      const yes = !!values.yes || values.preview !== undefined;
      const r = await destroy(project, { env, ...(yes ? { yes: true } : {}), ...(values.registry ? { registryName: values.registry } : {}) });
      return r.warnings.length ? 1 : 0;
    }
    case "logs": {
      const { values } = parseArgs({
        args: rest,
        options: { env: { type: "string" }, fn: { type: "string" }, shard: { type: "string" }, errors: { type: "boolean" }, json: { type: "boolean" }, worker: { type: "string" } },
      });
      const project = loadProject();
      const env = resolveEnv(project, values.env);
      const worker = values.worker ?? workerName(project.config.project, env.name);
      await streamLogs(accountClient(project, undefined, env.name), worker, {
        filters: { ...(values.fn ? { fn: values.fn } : {}), ...(values.shard ? { shard: values.shard } : {}), ...(values.errors ? { errors: true } : {}) },
        ...(values.json ? { json: true } : {}),
      });
      return 0;
    }
    case "projects": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" }, registry: { type: "string" }, account: { type: "string" } } });
      if ((positionals[0] ?? "ls") !== "ls") throw new Error("usage: ember projects ls");
      const reg = await D1Registry.open(accountClient(maybeProject(), values.account), registryName(values.registry), { create: false });
      const ps = await reg.projects();
      if (values.json) console.log(JSON.stringify(ps, null, 2));
      else if (!ps.length) console.log("No projects in the registry yet.");
      else
        for (const p of ps) {
          console.log(`${p.name}${p.repo ? `  (${p.repo})` : ""}  fingerprint ${p.fingerprint.slice(0, 8)}…`);
          for (const e of p.envs) console.log(`  ${e.env.padEnd(10)} ${e.worker.padEnd(36)} ${e.url ?? "-"}  schema ${e.schemaVersion?.slice(0, 12) ?? "-"}  ${e.lastDeploy ? new Date(e.lastDeploy).toISOString() : ""}`);
        }
      return 0;
    }
    case "cold": {
      const flag = { type: "boolean" } as const;
      const text = { type: "string" } as const;
      const { values: v, positionals: at } = parseArgs({ args: rest, allowPositionals: true, options: { env: text, url: text, "admin-token": text, registry: text, json: flag, kind: text, all: flag, rate: text, force: flag, id: text, table: text, from: text, to: text, for: text, yes: flag } });
      const [sub, shard] = at;
      const [restore, erase] = [sub === "restore", sub === "erase"];
      const own: ReadonlyArray<keyof typeof v> = restore || erase ? ["id", "table", "from", "to", "yes", erase ? "all" : "for"] : ["kind", "all", "rate"];
      const usage = "usage: ember cold status|verify <kind:key> | --kind k | --all [--rate N] [--json] [--env name | --url URL] [--force] | ember cold restore <kind:key> --id ID | --table T --from DATE --to DATE [--for 7d] [--yes] [--json] [--env name | --url URL] [--force] | ember cold erase <kind:key> --id ID | --table T --from DATE --to DATE | --all [--yes] [--json] [--env name | --url URL] [--force]";
      const range = [v.table, v.from, v.to];
      if ((sub !== "status" && sub !== "verify" && !restore && !erase) || at.length > 2 || (["id", "table", "from", "to", "for", "yes", "kind", "all", "rate"] as const).some((k) => v[k] !== undefined && !own.includes(k)) || (v.force && !shard) || v.kind === "") throw new Error(usage);
      if (restore || erase ? !shard || (v.id || v.all ? (v.id && v.all) || range.some((x) => x !== undefined) : range.some((x) => !x)) : [shard !== undefined, v.kind !== undefined, !!v.all].filter(Boolean).length !== 1) throw new Error(usage);
      const date = (s: string, what: string) => {
        const t = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(s) ? Date.parse(s) : NaN;
        // (2026-02-31 parses, as 3 March.)
        const day = Date.parse(s.slice(0, 10));
        if (Number.isNaN(t) || Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== s.slice(0, 10)) throw new Error(`${what}: expected a day (2026-01-31, from 00:00 UTC) or a time with its zone (2026-01-31T12:00Z), got ${JSON.stringify(s)}`);
        return t;
      };
      const which = !(restore || erase) || v.all ? null : v.id ? { id: v.id } : { table: v.table!, from: date(v.from!, "--from"), to: date(v.to!, "--to") };
      if (which && which.from !== undefined && which.from >= which.to) throw new Error("--from has to be before --to, which is not in the range itself");
      const holdMs = v.for === undefined ? undefined : parseDuration(v.for, "--for");
      const rate = shardsPerSecond(v.rate, "--rate");
      const adminToken = adminTokenOf(v.env, v["admin-token"]);
      if (!adminToken) throw new Error("ember cold uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const project = loadProject();
      const env = v.env ? resolveEnv(project, v.env).name : undefined;
      const target = { url: resolveBaseUrl(project, { ...(v.url ? { url: v.url } : {}), ...(env !== undefined ? { env } : {}) }), adminToken, ...(env !== undefined ? { headers: { "x-ember-env": env } } : {}) };
      // Without --env there is no registry to ask what the catalog may miss: `ember dev`, or a URL.
      const reg = env !== undefined && !shard ? await D1Registry.open(accountClient(project, undefined, env), registryName(v.registry), { create: false }) : undefined;
      const o = {
        target,
        ...(reg ? environmentShards({ exec: (sql: string, ...p: unknown[]) => reg.exec(sql, ...p), project: project.config.project, env: env!, target }) : { catalog: () => runtimeCatalog(target) }),
        ...(rate !== undefined ? { rate } : {}), ...(v.force ? { force: true } : {}), ...(v.json ? { json: true } : {}),
      };
      if (erase) return (await coldErase({ ...o, shard: shard!, which: which ?? { all: true }, ...(v.yes ? { yes: true } : {}) })) ? 0 : 1;
      if (which) return (await coldRestore({ ...o, shard: shard!, which, ...(holdMs !== undefined ? { holdMs } : {}), ...(v.yes ? { yes: true } : {}) })) ? 0 : 1;
      return (await (sub === "verify" ? coldVerify : coldStatus)({ ...o, ...(shard ? { shard } : { kind: v.kind ?? null }) })) ? 0 : 1;
    }
    case "shards": {
      // `--kind` belongs to `shards ls` only: no directory command scopes by kind, so it refuses `--kind` rather than
      // ignore it (the subcommand is read first, leniently, so the flags may come before it).
      const sharedOptions = { env: { type: "string" }, url: { type: "string" }, "admin-token": { type: "string" }, json: { type: "boolean" }, registry: { type: "string" } } as const;
      const shardsOptions = { ...sharedOptions, kind: { type: "string" }, by: { type: "string" }, yes: { type: "boolean" }, unlisted: { type: "boolean" } } as const;
      const flag = { type: "boolean" } as const;
      const directoryOptions = { ...sharedOptions, yes: flag, "dry-run": flag, abort: flag, unlock: flag, "accept-quarantined": flag, "keep-legacy": flag, "drop-legacy": flag, quarantine: flag, "previous-instance": flag, "secrets-only": flag, bucket: { type: "string", multiple: true }, force: flag } as const;
      const upgradeOptions = { ...sharedOptions, kind: { type: "string" }, yes: flag, all: flag, tables: { type: "string" }, "dry-run": flag, stop: flag, rate: { type: "string" }, force: flag } as const;
      if (parseArgs({ args: rest, allowPositionals: true, strict: false, options: upgradeOptions }).positionals[0] === "upgrade") {
        const { values: v, positionals: at } = parseArgs({ args: rest, allowPositionals: true, options: upgradeOptions });
        const usage = "usage: ember shards upgrade <kind:key> | --kind k | --all [--tables a,b] [--dry-run | --stop] [--rate N] [--yes] [--json] [--env name | --url URL] [--force]";
        if (at.length > 2 || [at[1] !== undefined, v.kind !== undefined, !!v.all].filter(Boolean).length !== 1 || (v["dry-run"] && v.stop) || (v.force && !at[1]) || v.kind === "") throw new Error(usage);
        const tables = v.tables?.split(",").map((t) => t.trim()).filter(Boolean);
        if (tables && !tables.length) throw new Error(usage);
        const rate = shardsPerSecond(v.rate, "--rate");
        const adminToken = adminTokenOf(v.env, v["admin-token"]);
        if (!adminToken) throw new Error("shards upgrade uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
        const project = loadProject();
        const env = v.env ? resolveEnv(project, v.env).name : undefined;
        const target = { url: resolveBaseUrl(project, { ...(v.url ? { url: v.url } : {}), ...(env !== undefined ? { env } : {}) }), adminToken, ...(env !== undefined ? { headers: { "x-ember-env": env } } : {}) };
        // Without --env there is no registry to ask what the catalog may miss: `ember dev`, or a URL.
        const reg = env !== undefined && !at[1] ? await D1Registry.open(accountClient(project, undefined, env), registryName(v.registry), { create: false }) : undefined;
        const ok = await upgradeCommand({
          target,
          ...(at[1] ? { shard: at[1] } : { kind: v.kind ?? null }),
          ...(reg ? environmentShards({ exec: (sql: string, ...p: unknown[]) => reg.exec(sql, ...p), project: project.config.project, env: env!, target }) : { catalog: () => runtimeCatalog(target) }),
          ...(tables ? { tables } : {}),
          ...(rate !== undefined ? { rate } : {}),
          ...(v["dry-run"] ? { dryRun: true } : {}), ...(v.stop ? { stop: true } : {}), ...(v.force ? { force: true } : {}), ...(v.yes ? { yes: true } : {}), ...(v.json ? { json: true } : {}),
        });
        return ok ? 0 : 1;
      }
      const isDirectory = parseArgs({ args: rest, allowPositionals: true, strict: false, options: shardsOptions }).positionals[0] === "directory";
      const { values, positionals } = isDirectory
        ? parseArgs({ args: rest, allowPositionals: true, options: directoryOptions })
        : parseArgs({ args: rest, allowPositionals: true, options: shardsOptions });
      const [sub, shard] = positionals;
      if (sub === "directory") {
        // Each subcommand's own flags: `status` takes `--quarantine` only, `migrate` the rest (parseArgs' wording).
        const own: Record<string, string[]> = { status: ["quarantine"], migrate: ["yes", "dry-run", "abort", "unlock", "accept-quarantined", "keep-legacy", "drop-legacy"], prune: ["yes", "previous-instance"], reregister: ["yes", "secrets-only", "bucket"], "ack-loss": ["force"] };
        const mine = own[positionals[1] ?? ""] ?? [];
        const other = Object.keys(values).find((k) => k in directoryOptions && !(k in sharedOptions) && !mine.includes(k));
        if (other) throw new TypeError(`Unknown option '--${other}'`);
        // `--quarantine` reads the registry of an --env: a --url names no environment, so it is refused, never dropped.
        if ("quarantine" in values && values.quarantine && values.url) throw new Error("shards directory status --quarantine reads the registry of an environment: pass --env, not --url");
      }
      for (const k of ["by", "yes"] as const) if (sub !== "directory" && sub !== "accept" && k in values) throw new TypeError(`Unknown option '--${k}'`);
      if ((sub ?? "ls") === "ls" && "unlisted" in values) throw new TypeError("Unknown option '--unlisted'");
      const unlisted = "unlisted" in values && values.unlisted ? { unlisted: true } : {};
      const project = loadProject();
      if (sub === "directory") return await shardsDirectory(project, positionals.slice(1), values);
      if ((sub ?? "ls") === "ls") {
        if (values.url) throw new Error("shards ls reads the registry catalog of an environment: pass --env, not --url");
        const env = resolveEnv(project, values.env);
        const kind = "kind" in values && typeof values.kind === "string" && values.kind ? values.kind : undefined;
        const adminToken = adminTokenOf(env.name, values["admin-token"]);
        let listing: ShardListing;
        let opened: ReturnType<typeof D1Registry.open> | null = null;
        const open = () => (opened ??= D1Registry.open(accountClient(project, undefined, env.name), registryName(values.registry), { create: false, ddl: false }));
        try {
          // A bucketed environment's registry rows are a snapshot (catalog §7.2): with the admin token, the live catalog.
          listing = await shardListing({
            registry: () => catalogShards(open, project.config.project, env.name, { registry: registryName(values.registry), ...(kind ? { kind } : {}) }),
            registryLayout: async () => (await readDirectoryEnv(async (sql, ...p) => (await open()).exec(sql, ...p), project.config.project, env.name))?.layout ?? null,
            admin: adminToken ? () => ({ url: resolveBaseUrl(project, { env: env.name }), adminToken, headers: { "x-ember-env": env.name } }) : null,
            ...(kind ? { kind } : {}),
          });
        } catch (e) {
          console.error(`ember shards ls: ${(e as Error)?.message ?? String(e)}`);
          return 1;
        }
        if (values.json) {
          // The JSON stays an array of rows (`approx`, `source` per row); the labels go to stderr.
          if (listing.snapshot !== undefined) console.error(`ember shards ls: ${snapshotLabel(listing.snapshot)}`);
          if (listing.lossy) console.error(`ember shards ls: ${LOSSY_NOTE}`);
          console.log(JSON.stringify(listing.shards, null, 2));
        } else console.log(formatShardListing(listing));
        return 0;
      }
      if ((sub !== "inspect" && sub !== "accept") || !shard || positionals.length > 2) throw new Error("usage: ember shards ls [--env name] [--kind k] [--json] [--admin-token T] | ember shards inspect <kind:key> [--env name | --url URL] [--json] | ember shards accept <kind:key> --by <name> [--env name | --url URL] [--yes] [--json] | ember shards upgrade <kind:key> | --kind k | --all [--dry-run]");
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error(`shards ${sub} reads the shard through the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)`);
      // Without --env and --url: the local `ember dev`.
      const env = values.env ? resolveEnv(project, values.env).name : undefined;
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env !== undefined ? { env } : {}) });
      if (sub === "accept") {
        const by = "by" in values && typeof values.by === "string" ? values.by : undefined;
        const r = await acceptCommand({ url, adminToken, ...unlisted, ...(env !== undefined ? { headers: { "x-ember-env": env } } : {}) }, { shard, ...(by !== undefined ? { by } : {}), ...("yes" in values && values.yes ? { yes: true } : {}), ...(values.json ? { json: true } : {}) });
        return r && !r.refused ? 0 : 1; // declined: not accepted
      }
      const r = await inspectShard({ url, adminToken, ...unlisted }, shard);
      console.log(values.json ? JSON.stringify(r, null, 2) : formatShardReport(r));
      return 0;
    }
    case "auth": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { kind: { type: "string" }, "app-shard": { type: "string" }, unlisted: { type: "boolean" }, force: { type: "boolean" }, inbox: { type: "boolean" }, env: { type: "string" }, url: { type: "string" }, "admin-token": { type: "string" }, json: { type: "boolean" } } });
      const usage = "usage: ember auth events skip <userId> --kind profile|session [--app-shard S] [--force] [--env name | --url URL] [--json] | ember auth shards status [--inbox] [--env name | --url URL] [--json] | ember auth shards restore-place-key --env name";
      if (positionals[0] === "shards" && positionals[1] === "restore-place-key") {
        if (positionals.length !== 2 || !values.env || values.kind || values["app-shard"] || values.unlisted || values.force || values.inbox || values.json) throw new Error(usage);
        const project = loadProject();
        const adminToken = adminTokenOf(values.env, values["admin-token"]);
        if (!adminToken) throw new Error("ember auth shards restore-place-key reads the Auth shards' boot records through the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
        const env = resolveEnv(project, values.env).name;
        const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), env });
        const worker = workerName(project.config.project, env);
        const client = accountClient(project, undefined, env);
        const { placeKeyFingerprint } = await import("@freecorps/ember-auth");
        await restorePlaceKey({
          status: () => authShardsStatus({ url, adminToken, headers: { "x-ember-env": env } }),
          key: await readSecretValue(PLACE_KEY_SECRET),
          fingerprint: placeKeyFingerprint,
          put: (key) => client.call("PUT", `/workers/scripts/${worker}/secrets`, { name: PLACE_KEY_SECRET, text: key, type: "secret_text" }).then(() => undefined),
        });
        console.log(`${PLACE_KEY_SECRET} set again on ${worker}: its fingerprint matches Auth shard 0's boot record (the Auth shards restart with it)`);
        return 0;
      }
      if (positionals[0] === "shards") {
        if (positionals.length !== 2 || positionals[1] !== "status" || values.kind || values["app-shard"] || values.unlisted || values.force) throw new Error(usage);
        const project = loadProject();
        const adminToken = adminTokenOf(values.env, values["admin-token"]);
        if (!adminToken) throw new Error("ember auth shards status uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
        const env = values.env ? resolveEnv(project, values.env).name : undefined;
        const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env } : {}) });
        const s = await authShardsStatus({ url, adminToken, ...(env ? { headers: { "x-ember-env": env } } : {}) }, { inbox: values.inbox === true });
        console.log(values.json ? JSON.stringify(s, null, 2) : formatAuthShards(s));
        return authShardsExitCode(s);
      }
      if (positionals.length !== 3 || positionals[0] !== "events" || positionals[1] !== "skip" || !positionals[2] || values.inbox) throw new Error(usage);
      if (!values.kind) throw new Error(`ember auth events skip needs --kind\n${usage}`);
      const project = loadProject();
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("ember auth events skip uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const env = values.env ? resolveEnv(project, values.env).name : undefined;
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env } : {}) });
      const rows = await skipAuthEvents({ url, adminToken, ...(values.unlisted ? { unlisted: true } : {}), ...(env ? { headers: { "x-ember-env": env } } : {}) }, { userId: positionals[2], kind: values.kind, ...(values["app-shard"] ? { appShard: values["app-shard"] } : {}), ...(values.force ? { force: true } : {}) });
      console.log(values.json ? JSON.stringify(rows, null, 2) : formatSkip(positionals[2], rows, values.kind));
      return skipExitCode(rows);
    }
    case "replicas": {
      const flag = { type: "boolean" } as const;
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { env: { type: "string" }, "admin-token": { type: "string" }, registry: { type: "string" }, yes: flag, resume: flag, abort: flag, unlock: flag, "dry-run": flag } });
      const usage = "usage: ember replicas migrate --env name [--yes] [--resume | --abort | --unlock | --dry-run]";
      if (positionals.length !== 1 || positionals[0] !== "migrate") throw new Error(usage);
      if ([values.resume, values.abort, values.unlock, values["dry-run"]].filter(Boolean).length > 1) throw new Error(usage);
      if (!values.env) throw new Error(`ember replicas migrate needs --env\n${usage}`);
      const project = loadProject();
      const env = resolveEnv(project, values.env).name;
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("ember replicas migrate uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const client = accountClient(project, undefined, env);
      const reg = await D1Registry.open(client, registryName(values.registry), { create: false });
      const worker = workerName(project.config.project, env);
      const url = resolveBaseUrl(project, { env });
      await replicasMigrateCommand(
        {
          exec: (sql, ...p) => reg.exec(sql, ...p),
          project: project.config.project,
          env,
          admin: { url, adminToken, headers: { "x-ember-env": env } },
          versions: () => workerVersions(client, worker),
          bundleSupports: () => (runtimeReplicasLayout(project.dir) ?? 0) >= 1,
          deployable: () => deployable(project),
          bucket: () => ensureReplicasBucket(client, replicasBucketName(project.config.project, env)),
          deploy: async ({ holder, bundleHash }) => {
            await deploy(project, { env, adminToken, replicas: { holder, bundleHash, layout: "migrating" }, ...(values.registry ? { registryName: values.registry } : {}) });
          },
          deployVersion: async (versionId) => {
            await client.call("POST", `/workers/scripts/${worker}/deployments`, { strategy: "percentage", versions: [{ version_id: versionId, percentage: 100 }], annotations: { "workers/message": "ember replicas migrate --abort" } });
          },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          log: (l) => console.log(l),
        },
        { ...(values.yes ? { yes: true } : {}), ...(values.resume ? { resume: true } : {}), ...(values.abort ? { abort: true } : {}), ...(values.unlock ? { unlock: true } : {}), ...(values["dry-run"] ? { dryRun: true } : {}) },
      );
      return 0;
    }
    case "due": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { env: { type: "string" }, resume: { type: "boolean" }, rate: { type: "string" }, shard: { type: "string" }, force: { type: "boolean" }, index: { type: "string" }, id: { type: "string", multiple: true }, all: { type: "boolean" }, limit: { type: "string" }, json: { type: "boolean" }, url: { type: "string" }, "admin-token": { type: "string" }, registry: { type: "string" } },
      });
      const usage = "usage: ember due arm --env name [--resume] [--rate N] | ember due arm --shard kind:key [--env name | --url URL] [--force]\n       ember due ls --shard kind:key [--json] | ember due parked --shard kind:key [--index table.index] [--limit N] [--json]\n       ember due retry --shard kind:key --index table.index (--all | --id ID [--id ID ...])";
      const op = positionals[0];
      if (positionals.length !== 1 || (op !== "arm" && op !== "ls" && op !== "parked" && op !== "retry")) throw new Error(usage);
      const only = { arm: ["resume", "rate"], ls: ["json"], parked: ["index", "limit", "json"], retry: ["index", "id", "all"] }[op];
      for (const k of ["resume", "rate", "index", "id", "all", "limit", "json"] as const) if (values[k] !== undefined && !only.includes(k)) throw new Error(`ember due ${op} has no --${k}\n${usage}`);
      if (op === "arm" ? (values.shard !== undefined ? values.resume || values.rate !== undefined : values.force) : values.shard === undefined) throw new Error(usage);
      if (op === "retry" && (values.index === undefined || !values.all === !values.id)) throw new Error(`ember due retry takes --index and either --all or --id\n${usage}`);
      const limit = values.limit === undefined ? undefined : Number(values.limit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit: a positive integer");
      const rate = shardsPerSecond(values.rate, "--rate");
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("ember due uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const project = loadProject();
      const env = values.env ? resolveEnv(project, values.env).name : null;
      const target = () => ({ url: resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env } : {}) }), adminToken, ...(env ? { headers: { "x-ember-env": env } } : {}) });
      if (values.shard !== undefined) {
        const t = target();
        const one: DueOne = { target: t, shard: values.shard, known: () => runtimeCatalog(t), ...(values.force ? { force: true } : {}) };
        const print = (json: unknown, lines: string[]) => console.log(values.json ? JSON.stringify(json, null, 2) : lines.join("\n"));
        if (op === "ls") {
          const due = await dueLs(one);
          print(due, dueLsLines(values.shard, due));
          return 0;
        }
        if (op === "parked") {
          const lists = await dueParked({ ...one, ...(values.index !== undefined ? { index: values.index } : {}), ...(limit !== undefined ? { limit } : {}) });
          print(lists, dueParkedLines(values.shard, lists));
          return 0;
        }
        if (op === "retry") {
          const ids = values.id ? [...new Set(values.id)] : null;
          const k = await dueRetry({ ...one, index: values.index!, ids });
          console.log(`${values.shard}: ${k} parked row${k === 1 ? "" : "s"} of ${values.index} to deliver again${ids && k < ids.length ? ` (${ids.length - k} of the ids given ${ids.length - k === 1 ? "is" : "are"} not parked)` : ""}`);
          return 0;
        }
        const a = await dueArmOne(one);
        console.log(`${values.shard}: ${!a.bindings.length ? "the deployed schema has no .due() index" : a.armed === null ? "no row is or will be due" : `next due ${dueTime(a.armed)}`}`);
        return 0;
      }
      if (!env) throw new Error(`ember due arm walks an environment's shards: pass --env\n${usage}`);
      const client = accountClient(project, undefined, env);
      const reg = await D1Registry.open(client, registryName(values.registry), { create: false });
      const r = await dueArmCommand({
        exec: (sql: string, ...p: unknown[]) => reg.exec(sql, ...p),
        project: project.config.project,
        env,
        target: target(),
        active: async () => (await deployments(client, workerName(project.config.project, env)))[0],
        log: (l) => console.log(l),
        ...(values.resume ? { resume: true } : {}),
        ...(rate !== undefined ? { rate } : {}),
      });
      return r && (r.failed.length || r.incomplete) ? 1 : 0;
    }
    case "index": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { env: { type: "string" }, url: { type: "string" }, "admin-token": { type: "string" }, registry: { type: "string" }, json: { type: "boolean" }, cursor: { type: "string" }, stdin: { type: "boolean" }, "accept-missing": { type: "boolean" }, yes: { type: "boolean" } },
      });
      const usage = "usage: ember index status --env name [--json]\n       ember index lookup <table.index> ('[key, ...]' | --stdin) [--env name | --url URL] [--cursor C] [--json]\n       ember index ready [name] --env name [--accept-missing [--yes]]\n       ember index forget <kind:key> [--env name | --url URL] --yes";
      const [op, arg, key] = positionals;
      const args = { status: [0, 0], lookup: values.stdin ? [1, 1] : [2, 2], ready: [0, 1], forget: [1, 1] } as Record<string, [number, number]>;
      const span = args[op ?? ""];
      if (!span || positionals.length - 1 < span[0] || positionals.length - 1 > span[1]) throw new Error(usage);
      const only = { status: ["json"], lookup: ["json", "cursor", "stdin"], ready: ["accept-missing", "yes"], forget: ["yes"] }[op!]!;
      for (const k of ["json", "cursor", "stdin", "accept-missing", "yes"] as const) if (values[k] !== undefined && !only.includes(k)) throw new Error(`ember index ${op} has no --${k}\n${usage}`);
      const asked = op === "lookup" ? keyOf(values.stdin ? await readSecretValue("the key, a JSON array") : key!) : [];
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("ember index uses the admin endpoints: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const project = loadProject();
      const env = values.env ? resolveEnv(project, values.env).name : null;
      const target = { url: resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env } : {}) }), adminToken, ...(env ? { headers: { "x-ember-env": env } } : {}) };
      const log = (l: string) => console.log(l);
      if (op === "lookup") {
        const page = await indexLookup(target, arg!, asked, values.cursor ?? null);
        console.log(values.json ? JSON.stringify(page, null, 2) : lookupLines(page, env).join("\n"));
        return page.complete ? 0 : 1;
      }
      if (op === "forget") return (await indexForget({ target, log, env, known: () => runtimeCatalog(target) }, arg!, !!values.yes)) ? 0 : 1;
      if (!env) throw new Error(`ember index ${op} reads the registry of an environment: pass --env\n${usage}`);
      const client = accountClient(project, undefined, env);
      const reg = await D1Registry.open(client, registryName(values.registry), { create: false });
      const worker = workerName(project.config.project, env);
      const o = { exec: (sql: string, ...p: unknown[]) => reg.exec(sql, ...p), project: project.config.project, env, target, served: (since: readonly string[]) => servedVersions(client, worker, since), log };
      if (op === "status") {
        const s = await indexStatus(o);
        console.log(values.json ? JSON.stringify(s, null, 2) : statusLines(s, env).join("\n"));
        return s.warnings.length || s.indexes.some((i) => i.state === "building" || i.state === "incomplete") ? 1 : 0;
      }
      return (await indexReady({ ...o, ...(arg !== undefined ? { index: arg } : {}), acceptMissing: !!values["accept-missing"], yes: !!values.yes })) ? 0 : 1;
    }
    case "domains": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { env: { type: "string" }, "dry-run": { type: "boolean" }, registry: { type: "string" } },
      });
      const [sub, host] = positionals;
      const project = loadProject();
      const client = accountClient(project);
      if (sub === "ls") {
        const reg = await D1Registry.open(client, registryName(values.registry), { create: false });
        for (const d of await reg.domains()) console.log(`${String(d.host).padEnd(40)} ${d.project}/${d.env} (${d.kind})`);
        return 0;
      }
      if (sub !== "add" || !host) throw new Error("usage: ember domains add <host> [--env name] [--dry-run] | ember domains ls");
      const env = targetEnv(project, values.env, "domains add");
      const client2 = accountClient(project, undefined, env.name);
      const reg = await D1Registry.open(client2, registryName(values.registry));
      await addDomain(client2, reg, host, { project: project.config.project, env: env.name, worker: workerName(project.config.project, env.name) }, { dryRun: !!values["dry-run"], log: (l) => console.log(l) });
      return 0;
    }
    case "metrics": {
      const { values } = parseArgs({
        args: rest,
        options: { env: { type: "string" }, hours: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" }, dataset: { type: "string" }, account: { type: "string" }, directory: { type: "boolean" } },
      });
      const project = maybeProject();
      const env = project && !values.all ? resolveEnv(project, values.env) : null;
      const client = accountClient(project, values.account, env?.name);
      const stats = await queryFunctionStats({
        accountId: client.accountId,
        token: resolveToken(),
        dataset: values.dataset ?? project?.config.metrics?.dataset ?? process.env.EMBER_METRICS_DATASET ?? DEFAULT_METRICS_DATASET,
        ...(project && env ? { project: project.config.project, env: env.name } : {}),
        sinceHours: values.hours ? Number(values.hours) : 24,
        // The shard catalog's directory objects (`_dir`, catalog §7.1) are left out unless asked for.
        ...(values.directory ? { directory: true } : {}),
      });
      if (values.json) console.log(JSON.stringify(stats, null, 2));
      else if (!stats.length) console.log("No executions recorded in this window.");
      else {
        console.log(`${"function".padEnd(32)} ${"kind".padEnd(12)} ${"timing".padEnd(7)} ${"calls".padStart(8)} ${"err%".padStart(6)} ${"p50ms".padStart(8)} ${"p95ms".padStart(8)} ${"rows/call".padStart(10)}`);
        for (const f of stats)
          console.log(
            `${(values.all ? `${f.project}/${f.env} ${f.fn}` : f.fn).padEnd(32)} ${f.kind.padEnd(12)} ${(f.timing || "-").padEnd(7)} ${f.calls.toFixed(0).padStart(8)} ${(f.errorRate * 100).toFixed(1).padStart(6)} ${f.p50.toFixed(2).padStart(8)} ${f.p95.toFixed(2).padStart(8)} ${f.avgRowsRead.toFixed(1).padStart(10)}`,
          );
        console.log("\ntiming (wall time; the DO clock stands still during synchronous SQLite): rpc = Worker around the shard RPC, commit = DO receipt → durable write, wall = action, none/- = not measurable in production (0)");
        const label = (f: (typeof stats)[number]) => (values.all ? `${f.project}/${f.env} ${f.fn}` : f.fn);
        const near = stats.flatMap((f) => limitWarnings(f.limitPeaks ?? {}).map((w) => `  ${label(f)}: ${w.message}`));
        if (near.length) console.log(`\nnear a limit (70%+ of a per-transaction limit in one call):\n${[...new Set(near)].join("\n")}`);
      }
      return 0;
    }
    case "restore": {
      const { values } = parseArgs({
        args: rest,
        options: {
          env: { type: "string" },
          shard: { type: "string" },
          all: { type: "boolean" },
          list: { type: "boolean" },
          mark: { type: "string" },
          to: { type: "string" },
          yes: { type: "boolean" },
          "discard-newer": { type: "boolean" },
          "allow-catalog-rollback": { type: "boolean" },
          unlisted: { type: "boolean" },
          json: { type: "boolean" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          registry: { type: "string" },
          concurrency: { type: "string" },
        },
      });
      const project = loadProject();
      const env = values.list ? resolveEnv(project, values.env) : targetEnv(project, values.env, "restore");
      const adminToken = adminTokenOf(tokenEnv(values, env), values["admin-token"]);
      if (!adminToken) throw new Error("restore needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), env: env.name });
      let reg: Promise<D1Registry> | null = null;
      const registry = () => (reg ??= D1Registry.open(accountClient(project, undefined, env.name), registryName(values.registry), { create: false }));
      await restoreCommand({
        url,
        adminToken,
        project,
        ...(values.shard ? { shard: values.shard } : {}),
        ...(values.all ? { all: true } : {}),
        ...(values.list ? { list: true } : {}),
        ...(values.mark !== undefined ? { mark: values.mark || (true as const) } : {}),
        ...(values.to ? { to: values.to } : {}),
        ...(values.yes ? { yes: true } : {}),
        ...(values["discard-newer"] ? { discardNewer: true } : {}),
        ...(values["allow-catalog-rollback"] ? { allowCatalogRollback: true } : {}),
        ...(values.unlisted ? { unlisted: true } : {}),
        catalogOpenedAt: async () => {
          let rec: Awaited<ReturnType<typeof readMigrateRecord>>;
          try {
            const reg = await registry();
            rec = await readMigrateRecord((sql, ...p) => reg.exec(sql, ...p), project.config.project, env.name);
          } catch (e) {
            // No registry access: only a runtime that reports the global layout never moved its catalog. One that
            // predates the endpoint (404) cannot tell (it may be a rollback after the move): fail closed.
            const s = await directoryStatus({ url, adminToken }).catch(() => undefined);
            if (s && s.root !== "unknown" && s.layout === "global") return null;
            throw new Error(s === null ? "no registry access, and this runtime predates the migration endpoint: whether the shard catalog moved cannot be told" : (e as Error).message);
          }
          // `open` sent, its answer not recorded (#351 M1): the move's time is unknown, so every bookmark may be before it.
          if (rec?.step === "opening" && rec.openedAt === undefined) throw new Error("the migration's open was sent and may have run (finish it with `ember shards directory migrate --yes`)");
          return rec?.openedAt ?? null;
        },
        ...(values.json ? { json: true } : {}),
        ...(values.concurrency ? { concurrency: Math.max(1, Number(values.concurrency) || 4) } : {}),
        catalog: async () => {
          const reg = await registry();
          // Recovery after a runtime rollback: global:main may be runtime-ahead and refuse the catalog read, so
          // --discard-newer goes on with the registry's rows (CodeRabbit r4834972394); every other --all fails closed.
          const runtimeFallback = values["discard-newer"] ? (why: string) => console.error(`  warning: ${why}`) : undefined;
          return wholeCatalog({ exec: (sql, ...p) => reg.exec(sql, ...p), project: project.config.project, env: env.name, target: { url, adminToken }, ...(runtimeFallback ? { runtimeFallback } : {}) });
        },
        deployTime: async (prefix) => {
          const [row] = await (await registry()).exec(
            "SELECT MIN(at) AS at FROM deployments WHERE project = ? AND env = ? AND version_id LIKE ?",
            project.config.project, env.name, `${prefix}%`,
          );
          return row?.at === null || row?.at === undefined ? null : Number(row.at);
        },
      });
      return 0;
    }
    case "files": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          grace: { type: "string" },
          limit: { type: "string" },
          delete: { type: "boolean" },
          yes: { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      if (positionals[0] !== "orphans" || positionals.length > 1) throw new Error("usage: ember files orphans [--env name | --url URL] [--grace 24h] [--delete [--yes]] [--json]");
      const project = loadProject();
      const env = values.env ? resolveEnv(project, values.env) : null;
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("files orphans needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
      const limit = values.limit === undefined ? undefined : Number(values.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) throw new Error("--limit must be an integer in 1..1000");
      // Parsed before the confirmation: a bad --grace fails before anyone is asked to confirm a delete.
      const graceMs = values.grace === undefined ? undefined : parseDuration(values.grace);
      if (values.delete && !values.yes) {
        if (!interactive()) throw new Error("files orphans --delete removes objects for good: pass --yes (run without --delete first to see the list)");
        if (!(await terminalPrompter.yesNo(`Delete every orphan object of ${url} (older than ${values.grace ?? "24h"})? Run without --delete first to see the list.`, false))) return 1;
      }
      const sum = await filesOrphans({
        url,
        adminToken,
        ...(graceMs !== undefined ? { graceMs } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(values.delete ? { delete: true } : {}),
        ...(values.json ? { json: true } : {}),
      });
      return sum.skipped.length ? 1 : 0;
    }
    case "import": {
      const verify = rest[0] === "verify";
      const args = verify ? rest.slice(1) : rest;
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          "dry-run": { type: "boolean" },
          strict: { type: "boolean" },
          only: { type: "string" },
          fresh: { type: "boolean" },
          "allow-missing": { type: "boolean" },
          "delete-emptied-tables": { type: "boolean" },
          json: { type: "boolean" },
          "from-deployment": { type: "string" },
          "deploy-key-env": { type: "string" },
          since: { type: "string" },
          watch: { type: "boolean" },
          interval: { type: "string" },
          concurrency: { type: "string" },
          plan: { type: "boolean" },
          digest: { type: "string" },
          partition: { type: "string" },
        },
      });
      const [source, zip] = positionals;
      const project = loadProject();
      const only = values.only ? values.only.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
      const log = (l: string) => console.error(l);
      const snapshot = !verify && source === "convex" && !values["from-deployment"];
      for (const k of ["plan", "digest", "partition"] as const) if (values[k] !== undefined && !snapshot) throw new Error(`--${k} is of \`ember import convex <snapshot.zip>\` only`);
      if (values.digest !== undefined && !/^\d+-[0-9a-f]{16}$/.test(values.digest)) throw new Error(`--digest ${values.digest}: not a digest that \`ember import convex <snapshot.zip> --plan\` prints`);
      const partition = values.partition === undefined ? undefined : parsePartition(values.partition);
      const url = () => resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(values.env ? { env: values.env } : {}) });
      /** null: none is named, and no `ember dev` runs. */
      const begun = () => {
        try {
          return url();
        } catch (e) {
          if (values.url || values.env) throw e;
          return null;
        }
      };
      const target = () => {
        const adminToken = adminTokenOf(values.env, values["admin-token"]);
        if (!adminToken) throw new Error("ember import needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token; `ember dev` reads EMBER_ADMIN_TOKEN too)");
        return { url: url(), adminToken };
      };
      if (!verify && source === "ember") {
        if (!zip) throw new Error("usage: ember import ember <export.zip> [--env name | --url URL]");
        const r = await importEmber({ project, zip, target: target(), ...(values.fresh ? { fresh: true } : {}), ...(values.strict ? { strict: true } : {}), log });
        console.log(JSON.stringify(r, null, 2));
        const lacks = [importLacks(r.shards.filter((s) => s.missing).map((s) => s.name)), invalidLack(r.shards), refusedLack(r.shards), copiesLack(r.shards)].filter((x) => x !== null);
        return exitWhole(lacks.length ? lacks.join("; ") : null, values["allow-missing"]);
      }
      if (!verify && source === "convex" && values["from-deployment"]) {
        const keyVar = values["deploy-key-env"] ?? "CONVEX_DEPLOY_KEY";
        const deployKey = process.env[keyVar];
        if (!deployKey) throw new Error(`--from-deployment reads the Convex deploy key from the environment variable ${keyVar} (--deploy-key-env names another one); it is never passed on the command line`);
        const ac = new AbortController();
        process.once("SIGINT", () => ac.abort());
        const r = await importConvexDeltas({
          project, target: target(), deployment: values["from-deployment"], deployKey, log, signal: ac.signal,
          ...(values.since ? { since: values.since } : {}), ...(values.watch ? { watch: true } : {}), ...(values.interval ? { intervalMs: Math.max(1, Number(values.interval) || 5) * 1000 } : {}),
          ...(values.strict ? { strict: true } : {}), ...(values.fresh ? { fresh: true } : {}),
          ...(values["delete-emptied-tables"] ? { deleteEmptied: true } : {}),
        });
        console.log(JSON.stringify(r, null, 2));
        console.error(`next: --since ${r.cursor} (or run the same command again: the cursor is kept in ${r.stateFile})`);
        const lacks = [importLacks(r.missing ?? []), deltaKept(r)].filter((x) => x !== null);
        return exitWhole(lacks.length ? lacks.join("; ") : null, values["allow-missing"]);
      }
      if (source !== "convex" || !zip) throw new Error(`usage: ember import ${verify ? "verify " : ""}convex <snapshot.zip> [options] (see ember help)`);
      const concurrency = values.concurrency === undefined ? undefined : Number(values.concurrency);
      if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 1024)) throw new Error("--concurrency is a whole number from 1 to 1024: the requests under way at once");
      if (verify) {
        const r = await verifyConvex({ project, zip, target: target(), ...(only ? { only } : {}), ...(concurrency ? { concurrency } : {}), log });
        if (values.json) console.log(JSON.stringify(r, null, 2));
        return r.ok ? 0 : 1;
      }
      const dryRun = !!values["dry-run"];
      const r = await importConvex({ project, zip, ...(dryRun ? { dryRun } : {}),
        // (A dry run sends nothing: its target only says which import `--fresh` starts over.)
        ...(!dryRun ? { target: target() } : values.fresh && begun() ? { target: { url: begun()!, adminToken: "" } } : {}),
        ...(values.strict ? { strict: true } : {}), ...(values.fresh ? { fresh: true } : {}), ...(only ? { only } : {}), ...(concurrency ? { concurrency } : {}),
        ...(values.plan ? { plan: true } : {}), ...(values.digest === undefined ? {} : { digest: values.digest }), ...(partition ? { partition } : {}), log });
      if (values.json) console.log(JSON.stringify(r, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2));
      else printImportReport(r);
      // A dry run is asked what the import would do: one that leaves documents out is no pass (#1137).
      const invalid = dryRun ? Object.values(r.tables).reduce((n, t) => n + t.invalid, 0) : 0;
      const lacks = [importLacks(r.missing ?? []), invalid ? `${invalid} invalid document(s), which the import would leave out` : null].filter((x) => x !== null);
      return exitWhole(lacks.length ? lacks.join("; ") : null, values["allow-missing"]);
    }
    case "e2ee": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          shard: { type: "string" },
          unlisted: { type: "boolean" },
          all: { type: "boolean" },
          kind: { type: "string" },
          module: { type: "string" },
          table: { type: "string" },
          direction: { type: "string" },
          "batch-size": { type: "string" },
          restart: { type: "boolean" },
          wait: { type: "boolean" },
          "wait-timeout": { type: "string" },
          "key-file": { type: "string" },
          witness: { type: "string" },
          "no-kt": { type: "boolean" },
          "pin-file": { type: "string" },
          "accept-policy-change": { type: "string" },
          "policy-module": { type: "string" },
          "all-documents": { type: "boolean" },
          "min-head": { type: "string" },
          revoke: { type: "string", multiple: true },
          "drop-unreachable-grants": { type: "string" },
          "drop-grant": { type: "string", multiple: true },
          "purge-audit": { type: "string" },
          "accept-directory-loss": { type: "boolean" },
          "user-field": { type: "string" },
          as: { type: "string" },
          "concurrency-docs": { type: "string" },
          "delay-ms": { type: "string" },
          yes: { type: "boolean" },
          concurrency: { type: "string" },
          json: { type: "boolean" },
          registry: { type: "string" },
        },
      });
      const [sub] = positionals;
      if (sub !== "migrate" && sub !== "status" && sub !== "pause" && sub !== "resume" && sub !== "cancel") throw new Error("usage: ember e2ee migrate|status|pause|resume|cancel (see ember --help)");
      if (sub !== "status" && (!values.table || !values.direction)) throw new Error(`usage: ember e2ee ${sub} --table <table> --direction <direction>`);
      const project = loadProject();
      const env = values.env ? resolveEnv(project, values.env) : null;
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("e2ee needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token; for `ember dev`, start it with EMBER_ADMIN_TOKEN set)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
      let reg: Promise<D1Registry> | null = null;
      const registry = () => (reg ??= D1Registry.open(accountClient(project, undefined, env?.name), registryName(values.registry), { create: false }));
      const num = (k: "batch-size" | "concurrency-docs" | "delay-ms" | "concurrency") => (values[k] !== undefined ? Number(values[k]) : undefined);
      const o = {
        url,
        adminToken,
        project,
        ...(values.shard ? { shard: values.shard } : {}),
        ...(values.unlisted ? { unlisted: true } : {}),
        ...(values.all ? { all: true } : {}),
        ...(values.kind ? { kind: values.kind } : {}),
        ...(values.module ? { module: values.module } : {}),
        ...(values.json ? { json: true } : {}),
        ...(values.as ? { as: values.as } : {}),
        ...(values.concurrency ? { concurrency: Math.max(1, num("concurrency") || 8) } : {}),
        catalog: async () => {
          if (!env) throw new Error("--all needs --env (the registry catalog lists deployed shards)");
          const reg = await registry();
          return wholeCatalog({ exec: (sql, ...p) => reg.exec(sql, ...p), project: project.config.project, env: env.name, target: { url, adminToken } });
        },
      };
      const direction = values.direction as E2eeDirection;
      if (sub === "status") {
        const outs = await e2eeStatus({ ...o, ...(values.table ? { table: values.table } : {}), ...(values.direction ? { direction } : {}) });
        return values.table ? e2eeExitCode(outs, "status") : outs.some((x) => x.error) ? 1 : 0;
      }
      if (sub !== "migrate") return (await e2eeControl({ ...o, table: values.table!, direction }, sub)).some((x) => x.error) ? 1 : 0;
      const outs = await e2eeMigrate({
        ...o,
        table: values.table!,
        direction,
        ...(values["batch-size"] ? { batchSize: num("batch-size")! } : {}),
        ...(values.restart ? { restart: true } : {}),
        ...(values.wait ? { wait: true } : {}),
        ...(values["wait-timeout"] ? { waitTimeoutMs: Number(values["wait-timeout"]) * 1000 } : {}),
        // Present but empty is refused by e2eeMigrate (never read as "no key file": that would pick the server side).
        ...(values["key-file"] !== undefined ? { keyFile: values["key-file"] } : {}),
        ...(values.witness ? { witness: values.witness } : {}),
        ...(values["no-kt"] ? { noKt: true } : {}),
        ...(values["pin-file"] ? { pinFile: values["pin-file"] } : {}),
        ...(values["accept-policy-change"] ? { acceptPolicyChange: values["accept-policy-change"] } : {}),
        ...(values["policy-module"] ? { policyModule: values["policy-module"] } : {}),
        ...(values["all-documents"] ? { allDocuments: true } : {}),
        ...(values["min-head"] ? { minHead: values["min-head"] } : {}),
        // The operands as given: e2eeMigrate splits them and refuses one with an empty selector (`--revoke=,`).
        ...(values.revoke !== undefined ? { revoke: values.revoke } : {}),
        ...(values["drop-unreachable-grants"] !== undefined ? { dropUnreachableGrants: values["drop-unreachable-grants"] } : {}),
        ...(values["drop-grant"] !== undefined ? { dropGrant: values["drop-grant"] } : {}),
        ...(values["purge-audit"] !== undefined ? { purgeAudit: values["purge-audit"] as "redact" | "delete" } : {}),
        ...(values["accept-directory-loss"] ? { acceptDirectoryLoss: true } : {}),
        // The bucketed catalog's refusals (#218 slice 5a′): read from the registry and the root; a `global` environment reads neither.
        ...(env
          ? {
              directoryFacts: async () => {
                const reg = await registry();
                return scrubFacts((sql, ...p) => reg.exec(sql, ...p), project.config.project, env.name, { url, adminToken, headers: { "x-ember-env": env.name } });
              },
            }
          : {}),
        ...(values["user-field"] ? { userField: values["user-field"] } : {}),
        ...(values["concurrency-docs"] ? { clientConcurrency: Math.max(1, num("concurrency-docs") || 4) } : {}),
        ...(values["delay-ms"] ? { delayMs: Math.max(0, num("delay-ms") || 0) } : {}),
        ...(values.yes ? { yes: true } : {}),
      });
      return e2eeExitCode(outs, values.wait ? "wait" : "migrate");
    }
    case "migrations": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          shard: { type: "string" },
          unlisted: { type: "boolean" },
          all: { type: "boolean" },
          kind: { type: "string" },
          component: { type: "string" },
          "dry-run": { type: "boolean" },
          reset: { type: "boolean" },
          "batch-size": { type: "string" },
          wait: { type: "boolean" },
          "wait-timeout": { type: "string" },
          concurrency: { type: "string" },
          json: { type: "boolean" },
          registry: { type: "string" },
        },
      });
      const [sub, name] = positionals;
      if (sub !== "run" && sub !== "status" && sub !== "cancel") throw new Error("usage: ember migrations run|status|cancel <name> (see ember --help)");
      if (sub !== "status" && !name) throw new Error(`usage: ember migrations ${sub} <name>`);
      const project = loadProject();
      // Without --env and --url: the local `ember dev`.
      const env = values.env ? resolveEnv(project, values.env) : null;
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("migrations needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token; for `ember dev`, start it with EMBER_ADMIN_TOKEN set)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
      let reg: Promise<D1Registry> | null = null;
      const registry = () => (reg ??= D1Registry.open(accountClient(project, undefined, env?.name), registryName(values.registry), { create: false }));
      const o = {
        url,
        adminToken,
        project,
        ...(values.shard ? { shard: values.shard } : {}),
        ...(values.unlisted ? { unlisted: true } : {}),
        ...(values.all ? { all: true } : {}),
        ...(values.kind ? { kind: values.kind } : {}),
        ...(values.component ? { component: values.component } : {}),
        ...(values.json ? { json: true } : {}),
        ...(values.concurrency ? { concurrency: Math.max(1, Number(values.concurrency) || 8) } : {}),
        catalog: async () => {
          if (!env) throw new Error("--all needs --env (the registry catalog lists deployed shards)");
          const reg = await registry();
          return wholeCatalog({ exec: (sql, ...p) => reg.exec(sql, ...p), project: project.config.project, env: env.name, target: { url, adminToken } });
        },
      };
      if (sub === "cancel") {
        const outs = await cancelMigration(o, name!);
        return outs.some((x) => x.error) ? 1 : 0;
      }
      if (sub === "status") return exitCode(await migrationStatus(o, name), "status");
      const outs = await runMigration(
        {
          ...o,
          ...(values["dry-run"] ? { dryRun: true } : {}),
          ...(values.reset ? { reset: true } : {}),
          ...(values["batch-size"] ? { batchSize: Number(values["batch-size"]) } : {}),
          ...(values.wait ? { wait: true } : {}),
          // Validated by runMigration (a NaN deadline would never pass: it would wait forever).
          ...(values["wait-timeout"] ? { waitTimeoutMs: positiveSeconds(values["wait-timeout"], "--wait-timeout") * 1000 } : {}),
        },
        name!,
      );
      return exitCode(outs, values.wait && !values["dry-run"] ? "wait" : "run");
    }
    case "sentry": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          project: { type: "string" },
          release: { type: "string" },
          dist: { type: "string" },
          "url-prefix": { type: "string" },
          component: { type: "string" },
          prefix: { type: "string" },
          env: { type: "string" },
          url: { type: "string" },
          token: { type: "string" },
          "dry-run": { type: "boolean" },
        },
      });
      const [area, sub, dir] = positionals;
      const usage = "usage: ember sentry sourcemaps upload --project <id> --release <r> [--dist d] [--url-prefix ~/] <dir>";
      if (area !== "sourcemaps" || sub !== "upload" || !dir) throw new Error(usage);
      if (!values.project || !values.release) throw new Error(usage);
      // In an Ember project: the deployment's URL and the install's prefix from the manifest. In CI outside one: --url.
      let project: ReturnType<typeof loadProject> | null = null;
      try {
        project = loadProject();
      } catch (e) {
        if (!values.url) throw e;
      }
      let httpPrefix = values.prefix;
      if (!httpPrefix && project) {
        const m = join(project.generatedDir, "manifest.json");
        if (existsSync(m)) httpPrefix = sentryPrefix((JSON.parse(readFileSync(m, "utf8")) as { schema: { components?: Record<string, { component: string; httpPrefix: string }> } }).schema.components ?? {}, values.component);
      }
      const url = project ? resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(values.env ? { env: values.env } : {}) }) : values.url!;
      const token = values.token ?? process.env.EMBER_SENTRY_UPLOAD_TOKEN ?? adminTokenOf(values.env);
      if (!token && !values["dry-run"]) throw new Error("sentry sourcemaps upload needs a token: set EMBER_SENTRY_UPLOAD_TOKEN (or EMBER_ADMIN_TOKEN, or pass --token)");
      await uploadSourceMaps(dir, {
        url,
        token: token ?? "",
        project: values.project,
        release: values.release,
        ...(values.dist ? { dist: values.dist } : {}),
        ...(httpPrefix ? { httpPrefix } : {}),
        ...(values["url-prefix"] ? { urlPrefix: values["url-prefix"] } : {}),
        ...(values["dry-run"] ? { dryRun: true } : {}),
      });
      return 0;
    }
    case "expo": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          component: { type: "string" },
          dir: { type: "string" },
          branch: { type: "string" },
          channel: { type: "string" },
          message: { type: "string" },
          rollout: { type: "string" },
          platform: { type: "string" },
          "runtime-version": { type: "string" },
          "expo-config": { type: "string" },
          "no-channel": { type: "boolean" },
          "to-embedded": { type: "boolean" },
          "rollout-branch": { type: "string" },
          "rollout-percent": { type: "string" },
          "no-rollout": { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      const [sub, arg] = positionals;
      const subs = ["publish", "rollback", "rollout", "kill", "resume", "channel", "list"];
      if (!sub || !subs.includes(sub)) throw new Error(`usage: ember expo ${subs.join("|")} (see ember --help)`);
      const project = loadProject();
      const env = values.env ? resolveEnv(project, values.env) : null;
      const adminToken = adminTokenOf(values.env, values["admin-token"]);
      if (!adminToken) throw new Error("expo needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token; for `ember dev`, start it with EMBER_ADMIN_TOKEN set)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
      const o: ExpoOptions = { url, adminToken, project, ...(values.component ? { component: values.component } : {}), ...(values.json ? { json: true } : {}) };
      const platform = (): ExpoPlatform | undefined => {
        const p = values.platform;
        if (p === undefined || p === "all") return undefined;
        if (p !== "ios" && p !== "android") throw new Error("--platform must be ios, android or all");
        return p;
      };
      const percent = (s: string | undefined, what: string): number => {
        const n = Number(s);
        if (s === undefined || s === "" || !Number.isInteger(n) || n < 0 || n > 100) throw new Error(`${what} must be an integer in 0..100`);
        return n;
      };
      const branch = () => {
        if (!values.branch) throw new Error(`ember expo ${sub} needs --branch <name>`);
        return values.branch;
      };
      const pl = platform();
      const scope = { branch: "", ...(pl ? { platform: pl } : {}), ...(values["runtime-version"] ? { runtimeVersion: values["runtime-version"] } : {}) };
      switch (sub) {
        case "publish":
          await expoPublish(o, {
            dir: values.dir ?? "dist",
            branch: branch(),
            ...(values.message !== undefined ? { message: values.message } : {}),
            ...(values.rollout !== undefined ? { rollout: percent(values.rollout, "--rollout") } : {}),
            ...(pl ? { platforms: [pl] } : {}),
            ...(values["runtime-version"] ? { runtimeVersion: values["runtime-version"] } : {}),
            ...(values["expo-config"] ? { expoConfig: values["expo-config"] } : {}),
            ...(values["no-channel"] ? { createChannel: false } : {}),
          });
          return 0;
        case "rollback":
          await expoRollback(o, { ...scope, branch: branch(), ...(values["to-embedded"] ? { toEmbedded: true } : {}), ...(values.message ? { message: values.message } : {}) });
          return 0;
        case "rollout":
          await expoRollout(o, { ...scope, branch: branch(), percent: percent(arg, "the rollout percentage") });
          return 0;
        case "kill":
        case "resume":
          await expoPause(o, { ...(values.channel ? { channel: values.channel } : {}), ...(values.branch ? { branch: values.branch } : {}), paused: sub === "kill" });
          return 0;
        case "channel":
          if (!arg) throw new Error("usage: ember expo channel <name> --branch <b>");
          await expoChannel(o, {
            name: arg,
            branch: branch(),
            ...(values["no-rollout"] ? { rolloutBranch: null } : values["rollout-branch"] ? { rolloutBranch: values["rollout-branch"] } : {}),
            ...(values["rollout-percent"] !== undefined ? { rolloutPercent: percent(values["rollout-percent"], "--rollout-percent") } : {}),
          });
          return 0;
        default:
          await expoList(o);
          return 0;
      }
    }
    case "export": {
      const { values } = parseArgs({
        args: rest,
        options: { out: { type: "string" }, shard: { type: "string", multiple: true }, all: { type: "boolean" }, unlisted: { type: "boolean" }, env: { type: "string" }, url: { type: "string" }, "admin-token": { type: "string" }, registry: { type: "string" }, "allow-missing": { type: "boolean" } },
      });
      if (!values.out) throw new Error("usage: ember export --out <file.zip> (--shard kind:key ... | --all) [--allow-missing] [--env name | --url URL]");
      const project = loadProject();
      // `--all` asks the registry which shards there are, so it is of a deployed environment. Without it: the local `ember dev`.
      const env = values.all ? targetEnv(project, values.env, "export --all") : values.env ? resolveEnv(project, values.env) : null;
      const adminToken = adminTokenOf(env ? tokenEnv(values, env) : undefined, values["admin-token"]);
      if (!adminToken) throw new Error("ember export needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token)");
      const url = resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), ...(env ? { env: env.name } : {}) });
      let shards = values.shard ?? [];
      if (values.all && env) {
        const reg = await D1Registry.open(accountClient(project, undefined, env.name), registryName(values.registry), { create: false });
        shards = await wholeCatalog({ exec: (sql, ...p) => reg.exec(sql, ...p), project: project.config.project, env: env.name, target: { url, adminToken } });
      }
      const m = await exportEmber({ project, target: { url, adminToken, ...(values.all || values.unlisted ? { unlisted: true } : {}) }, shards, out: values.out, log: (l) => console.error(l) });
      console.log(`${values.out}: ${m.shards.length} shard(s)`);
      return exitWhole(exportLacks(m), values["allow-missing"]);
    }
    case "env": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          var: { type: "boolean" },
          local: { type: "boolean" },
          json: { type: "boolean" },
          reveal: { type: "boolean" },
          url: { type: "string" },
          "admin-token": { type: "string" },
          "from-env": { type: "string" },
        },
      });
      const [sub0, name, value] = positionals;
      const sub = checkEnvArgs(sub0, values, positionals.slice(1));
      const project = loadProject();
      if (sub === "list" && values.local) {
        const d = loadDevVars(project);
        for (const w of d.warnings) console.warn(`warning: ${w}`);
        const names = Object.keys(d.vars).sort();
        if (values.json) console.log(JSON.stringify({ file: d.file, names }, null, 2));
        else if (!d.file) console.log(`No ${DEV_VARS_FILE} next to ember.json (KEY=value lines; gitignored; read by \`ember dev\`).`);
        else for (const n of names) console.log(n);
        return 0;
      }
      const reads = sub === "list" || (sub === "get" && !values.reveal);
      const env = reads ? resolveEnv(project, values.env) : targetEnv(project, values.env, `env ${sub}${values.reveal ? " --reveal" : ""}`);
      const t: EnvTarget = { client: accountClient(project, undefined, env.name), project, env: env.name, worker: workerName(project.config.project, env.name) };
      switch (sub) {
        case "list": {
          const r = await envList(t);
          if (values.json) console.log(JSON.stringify({ worker: t.worker, ...r }, null, 2));
          else {
            if (!r.deployed) console.log(`(${t.worker} is not deployed: no secrets yet)`);
            for (const e of r.entries) console.log(`${e.name.padEnd(32)} ${e.kind}${e.managed ? " (managed by ember)" : ""}`);
            if (!r.entries.length) console.log("Nothing set.");
          }
          return 0;
        }
        case "set": {
          if (!name) throw new Error("usage: ember env set <NAME> [--env name] | ember env set <NAME> <value> --var");
          if (!values.var && value !== undefined) throw new Error("secret values are never taken from the command line (shell history): pipe them on stdin, type them at the prompt, or use --from-env VAR");
          let v: string;
          if (values["from-env"] !== undefined) {
            // Secrets and vars alike (a var from CI's environment, say).
            const x = process.env[values["from-env"]];
            if (x === undefined) throw new Error(`--from-env: ${values["from-env"]} is not set`);
            v = x;
          } else if (values.var) {
            if (value === undefined) throw new Error("usage: ember env set <NAME> <value> --var (or --from-env VAR)");
            v = value;
          } else v = await readSecretValue(name);
          const r = await envSet(t, name, v, { var: !!values.var });
          console.log(r.kind === "secret"
            ? `${name}: secret ${r.created ? "added to" : "updated on"} ${t.worker} (live now; kept across deploys)`
            : `${name}: var ${r.created ? "added to" : "updated in"} ember.json environments.${env.name}.vars (sent by the next \`ember deploy --env ${env.name}\`)`);
          return 0;
        }
        case "get": {
          if (!name) throw new Error("usage: ember env get <NAME> [--env name] [--reveal]");
          const adminToken = values.reveal ? adminTokenOf(tokenEnv(values, env), values["admin-token"]) : undefined;
          const r = await envGet(t, name, {
            ...(adminToken ? { adminToken } : {}),
            ...(values.reveal ? { reveal: true, url: resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), env: env.name }) } : {}),
          });
          if (!r) {
            console.log(`${name}: not set on ${env.name}`);
            return 1;
          }
          if (values.json) console.log(JSON.stringify(r, null, 2));
          else console.log(values.reveal ? r.value : `${name}: ${r.kind} on ${env.name}${r.managed ? " (managed by ember)" : ""} — value hidden (--reveal to print it)`);
          return 0;
        }
        case "rm": {
          if (!name) throw new Error("usage: ember env rm <NAME> [--env name] [--var]");
          const r = await envRm(t, name, { var: !!values.var });
          console.log(r ? `${name}: ${r} removed${r === "var" ? " from ember.json (next deploy)" : ` from ${t.worker}`}` : `${name}: not set on ${env.name}`);
          return r ? 0 : 1;
        }
        default:
          throw new Error("usage: ember env list|set|get|rm ... (ember help)");
      }
    }
    case "keys": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: "string" },
          jwt: { type: "boolean" },
          files: { type: "boolean" },
          "auth-secret": { type: "boolean" },
          tokens: { type: "boolean" },
          "prune-old-generations": { type: "boolean" },
          emergency: { type: "boolean" },
          resume: { type: "boolean" },
          yes: { type: "boolean" },
          url: { type: "string" },
          "admin-token": { type: "string" },
        },
      });
      if (positionals[0] !== "rotate" && positionals[0] !== "status") throw new Error("usage: ember keys rotate [--env name] [--jwt [--emergency --yes | --emergency --resume]] [--files] [--auth-secret --yes [--prune-old-generations]] [--tokens [--prune-old-generations --yes | --emergency --yes]] | ember keys status [--env name]");
      const asked = values.env ? { env: values.env, ...(values.url ? { url: values.url } : {}) } : undefined;
      if (values.emergency && (values.files || values["auth-secret"] || !values.jwt === !values.tokens)) throw new Error(`--emergency goes with --jwt alone (${emberCommand(asked, "keys rotate --jwt --emergency --yes")}) or with --tokens alone`);
      if (values.resume && positionals[0] === "rotate" && !(values.emergency && values.jwt)) throw new Error(`--resume finishes an emergency rotation: ${emberCommand(asked, "keys rotate --jwt --emergency --resume")}`);
      if (positionals[0] === "status") {
        const rotateOnly = (["jwt", "files", "auth-secret", "tokens", "prune-old-generations", "emergency", "resume", "yes"] as const).filter((k) => values[k]);
        if (rotateOnly.length) throw new Error(`keys status takes no ${rotateOnly.map((k) => `--${k}`).join(", ")} (those are \`keys rotate\` flags)`);
      }
      const project = loadProject();
      const env = positionals[0] === "status" ? resolveEnv(project, values.env) : targetEnv(project, values.env, "keys rotate");
      // `--tokens` alone only writes Worker secrets: it asks the deployment nothing.
      const tokensOnly = positionals[0] === "rotate" && values.tokens === true && !values.jwt && !values.files && !values["auth-secret"];
      const adminToken = adminTokenOf(tokenEnv(values, env), values["admin-token"]) ?? "";
      if (!adminToken && !tokensOnly) throw new Error(`keys ${positionals[0]} needs the project's admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token)`);
      const target = { env: env.name, ...(values.url ? { url: values.url } : {}) };
      if (positionals[0] === "status") {
        const worker = workerName(project.config.project, env.name);
        console.log(`auth keys of ${worker}`);
        // The Cloudflare account only adds the comparison with the bound generations: optional.
        let client: ReturnType<typeof accountClient> | undefined;
        try {
          client = accountClient(project, undefined, env.name);
        } catch {
          client = undefined;
        }
        const st = await keysStatus({
          target,
          ...(client ? { client } : {}),
          worker,
          url: resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), env: env.name }),
          adminToken,
        });
        return keysStatusExitCode(st);
      }
      const kinds: RotateKind[] = [...(values.jwt ? ["jwt" as const] : []), ...(values.files ? ["files" as const] : []), ...(values["auth-secret"] ? ["auth-secret" as const] : []), ...(values.tokens ? ["tokens" as const] : [])];
      const worker = workerName(project.config.project, env.name);
      console.log(values.resume ? `finishing the emergency rotation on ${worker} (no rotation)` : `rotating ${kinds.join(", ") || "jwt"} on ${worker}`);
      await rotateKeys({
        client: accountClient(project, undefined, env.name),
        worker,
        url: tokensOnly ? "" : resolveBaseUrl(project, { ...(values.url ? { url: values.url } : {}), env: env.name }),
        ...(workersDevAdminOnly(project, env.name) && authSettings(project, env.name).url ? { publicUrl: authSettings(project, env.name).url! } : {}),
        adminToken,
        kinds,
        ...(values.yes ? { yes: true } : {}),
        ...(values.emergency ? { emergency: true } : {}),
        ...(values.resume ? { resume: true } : {}),
        ...(values["prune-old-generations"] ? { pruneOldGenerations: true } : {}),
        target,
      });
      return 0;
    }
    case "dashboard": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          name: { type: "string" },
          "access-team": { type: "string" },
          "access-aud": { type: "string" },
          access: { type: "boolean" },
          "access-email": { type: "string", multiple: true },
          "access-domain": { type: "string", multiple: true },
          admin: { type: "string", multiple: true },
          host: { type: "string" },
          registry: { type: "string" },
          account: { type: "string" },
          dataset: { type: "string" },
          yes: { type: "boolean" },
        },
      });
      if (positionals[0] === "token") {
        const project = maybeProject();
        await rotateDashboardToken(accountClient(project, values.account), { ...(values.name ? { name: values.name } : {}), io: cliIo(), dir: project?.root ?? process.cwd() });
        return 0;
      }
      if (positionals[0] === "destroy") {
        await destroyDashboard(accountClient(maybeProject(), values.account), { ...(values.name ? { name: values.name } : {}), ...(values.yes ? { yes: true } : {}), log: (l) => console.log(l) });
        return 0;
      }
      if (positionals[0] !== "deploy") throw new Error("usage: ember dashboard deploy [--name ember-dashboard] [--access [--access-email e] [--access-domain d] [--access-team T]] | [--access-team T --access-aud A] [--admin email|@domain ...]");
      const client = accountClient(maybeProject(), values.account);
      const registry = await D1Registry.open(client, registryName(values.registry), { log: (l) => console.log(l) });
      const name = values.name ?? DEFAULT_DASHBOARD_NAME;
      let access: { team: string; aud: string } | null = values["access-team"] && values["access-aud"] ? { team: values["access-team"], aud: values["access-aud"] } : null;
      if (values.access) {
        // The host Access protects: --host (custom domain) or the dashboard's workers.dev address.
        const sub = (await client.call<{ subdomain?: string }>("GET", "/workers/subdomain"))?.subdomain;
        const host = values.host ?? (sub ? `${name}.${sub}.workers.dev` : null);
        if (!host) throw new Error("--access: no workers.dev subdomain on the account; pass --host <dashboard host>");
        const app = await ensureAccessApp(client, {
          host,
          name,
          ...(values["access-email"] ? { emails: values["access-email"] } : {}),
          ...(values["access-domain"] ? { emailDomains: values["access-domain"] } : {}),
          ...(values["access-team"] ? { team: values["access-team"] } : {}),
          log: (l) => console.log(l),
        });
        access = { team: app.team, aud: app.aud };
      }
      // Access users with the admin role: --admin, else the people --access lets in by email.
      const admins = values.admin ?? (values.access ? values["access-email"] : undefined);
      const r = await deployDashboard(client, {
        registry,
        name,
        ...(admins?.length ? { admins } : {}),
        ...(access ? { accessTeam: access.team, accessAud: access.aud } : {}),
        ...(values.dataset ? { dataset: values.dataset } : {}),
      });
      if (r.generatedToken) revealOnce("Dashboard token", r.generatedToken, { io: cliIo(), dir: maybeProject()?.root ?? process.cwd(), file: "dashboard-token" });
      return 0;
    }
    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      return 2;
  }
}

/** The preview environment of a branch (`preview-<slug>`), checked: needs `environments.preview`, never a declared name. */
function previewOf(project: Project, branch: string): string {
  if (!project.config.environments.preview) throw new Error(`--preview derives an environment from "environments.preview" in ember.json: add one (it may be {}), with the vars and settings every preview shares`);
  const name = previewEnvName(project.config.project, branch);
  if (Object.hasOwn(project.config.environments, name)) throw new Error(`${name} is declared in ember.json: --preview only deploys derived environments (use --env ${name})`);
  return name;
}

/** `--due-arm-rate` / `--rate`. */
function shardsPerSecond(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error(`${flag} must be an integer from 1 to 1000 (shards per second)`);
  return n;
}

/** A positive number of seconds from a CLI option, or a clear error (`Number("30m")` is NaN). */
function positiveSeconds(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive number of seconds, got ${JSON.stringify(raw)}`);
  return n;
}
