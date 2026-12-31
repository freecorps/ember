// Admin API extensions for the Ember Dashboard (docs/design/contracts.md "Dashboard"). The Worker checks the admin
// token (`EMBER_ADMIN_TOKEN`) before handing a request here; everything below runs as the project's administrator.
//
// `GET /api/_ember/capabilities` tells the dashboard which admin endpoints this runtime has, so a newer dashboard in
// front of an older runtime shows "update the runtime" instead of failing on a 404. A runtime without this endpoint
// is level 1 (the endpoints listed in `LEGACY_ADMIN_FEATURES` of the dashboard).

import { compareCodePoints, DIR_PROTOCOL, EmberError, sha256Hex, E2EE_PLANNER_VERSION, isE2eeArmToken, checkReadOnlySql, errorCodesOf, BLOB_MAX_BYTES, fileKey, newImportKey, parseBlobKey, STUCK_PAGE_MAX, type StuckPage, SQL_PARAMS_MAX, SQL_ROWS_MAX, SQL_TEXT_MAX, type DashboardManifest, flattenFunctions, manifestProblem, type PreflightResult, replicatedTablesOf, REPLICATED_SOURCE, sourceMatches, type ActionStorage, type ForeignIds, type Identity, type ImportBatchResult, type ImportBodiesResult, type ImportBodiesTurn, type ImportBody, type ImportFileRow, type ImportFilesResult, type ImportFinishResult, type ColdMark, type ImportHashesPage, type ImportHashPage, type ImportLoad, type ImportLoadAnswer, type LoadClose, type ImportExportPage, type ImportMeta, blobHeaders, type BlobUsageDates, type UpgradeEstimate } from "@freecorps/ember-server";
import { resolvedCrons, type EmberConfig, type EmberEnv } from "./config.ts";
import { type FileRpc, readBody, ORPHAN_DELETE_MAX, ORPHAN_GRACE_MS, ORPHAN_PAGE_MAX, type OrphanDeleteResult, type OrphanSweepOptions, type OrphanSweepPage, type FileResult, type StuckCollectResult, putContent } from "./files.ts";
import { ADMIN_MODULE, schemaSummary } from "./admin-data.ts";
import { DUE_PARKED_PAGE, type DueListed, type DueParkedPage } from "./due.ts";
import type { ColdEraseAnswer, ColdEraseRequest, ColdRestoreAnswer, ColdRestoreRequest, ColdStatusAnswer, ColdVerifyAnswer, ImportColdAnswer } from "./cold.ts";
import type { SqlParam, SqlQueryInput, SqlQueryOutcome } from "./admin-sql.ts";
import type { ProfileResult, ReactivityReport } from "./reactivity.ts";
import { revokeMatchError, revokeMsOf, type RevokeMatch } from "./shard.ts";
import { STUCK_LISTED, type SkipAnswer, type StuckUser } from "./auth-inbox.ts";
import type { SessionSkipAnswer } from "./auth-session-inbox.ts";
import { handleIndexAdmin, INDEX_ADMIN_FEATURES } from "./index-admin.ts";
import { dirStub, hasSystemBinding, rootStub } from "./stubs.ts";
import { dirGenOf, dirLayoutOf, type DirAnswer, type DirBucketStatus, type DirLossesArgs, type DirOccupancyAnswer, type DirRootStatus, type DirState, type DirSum, type LegacyDirectoryPage } from "./directory.ts";
import { layoutOf } from "./replicated-publish.ts";
import { failingTargets } from "./pull-failures.ts";
import { invocationBudget, readCatalogPage, type CatalogPage, type CatalogRange } from "./directory-reader.ts";
import { deriveRevokeTargets, eachLimited, fromAuthKinds, knownClaims, REVOKE_IN_FLIGHT, type DerivedTargets, type RevokeCatalog } from "./revoke-targets.ts";
import type { CopyAnswer, CopyArgs, LegacyCatalog, LegacyStatus, OpenAnswer, StartAnswer, VerifyAnswer } from "./directory-legacy.ts";
import { singletonScopesAvailable } from "./singletons.ts";
import { readLimited, readLimitedText } from "./body.ts";
import { isUnmarkedFailure, READ_ONLY_CODES } from "./turn-guard.ts";
import { parse } from "./wire.ts";
import { BehindWait, callerVersion, codeVersionOf } from "./behind.ts";
import { validate, withDefaults } from "@freecorps/ember-values";

/** Bumped whenever an admin endpoint is added or changes shape. */
export const ADMIN_API_LEVEL = 53;

/** Issuer of the identities the dashboard runs functions as ("act as user"): functions can tell them apart. */
export const DASHBOARD_ISSUER = "ember-dashboard";

/** Admin endpoints (paths under `/api/_ember/`) this runtime serves. */
export const ADMIN_FEATURES = [
  "capabilities",
  "status",
  "data",
  "crons",
  "inspect",
  "bookmarks",
  "bookmark",
  "restore",
  "keys/rotate",
  "env/reveal",
  // level 3: schema and data editing through the engine (admin-data.ts)
  "schema",
  "data/list",
  "data/insert",
  "data/patch",
  "data/replace",
  "data/delete",
  // level 4: function runner (act as a user), reactivity
  "functions",
  "run",
  "reactivity",
  "reactivity/profile",
  // level 5: schedules and files
  "jobs/run",
  "jobs/cancel",
  "crons/run",
  "files/content",
  "files/upload",
  "files/delete",
  // level 6: settings and users
  "env",
  "auth/users",
  "auth/sessions",
  "auth/revoke",
  // level 7: cut an identity's sockets without a local Auth DO (an origin's session-end hook, L14)
  "auth/revoke-sockets",
  // level 8: import (`ember import convex`, contracts.md "Importing from Convex")
  "import/begin",
  "import/batch",
  "import/blob",
  "import/files",
  "import/finish",
  "import/hash",
  // level 9: `ember export` / `ember import ember`
  "import/meta",
  "import/export",
  // level 10: cross-shard replication (replication.ts): state and resync of replica tables
  "replicas",
  "replicas/resync",
  // level 11: `ember deploy --preflight`: what the migration planner would do with a schema not deployed yet
  "preflight",
  // level 12: objects of the files bucket that no `_files` row references (`ember files orphans`)
  "files/orphans",
  // level 13: declarative screens of the app and its components (`defineApp/defineComponent({ dashboard })`): the specs,
  // and running only the functions a spec names (queries apart from writes, so the dashboard's read role stays read-only)
  "dashboards",
  "dashboards/query",
  "dashboards/run",
  // level 14: guards for callers that act on an environment by name (`ember mcp`): `run` with `readOnly: true` (or
  // `POST run/read-only`, which older runtimes do not have) runs queries only, an `x-ember-env` header that is not this Worker's EMBER_ENV refuses any admin call, and `capabilities`
  // says which Worker version answered (`version`: the caller pins its next requests to it)
  "run/read-only",
  "env-check",
  // level 15: real-user latency (rum.ts). Public (no admin token: what clients post), listed so the dashboard knows the
  // runtime takes RUM batches and its shards report their colo.
  "rum",
  // level 16: the SQL Explorer (one read-only query per call, admin-sql.ts); `data/list` also takes `id` (a direct
  // get), range bounds on the next index field (`gt`/`gte`/`lt`/`lte`) and a full-text `search` through a searchIndex
  "sql",
  // level 17: an embed block's page (`{ kind: "embed", route }`): the route's response, fetched by the dashboard's
  // Worker (which serves it in a sandboxed iframe under its own CSP); only routes an embed block names
  "dashboards/embed",
  // level 18: the dashboard's Replication & Outbox screen and storage cleanup. `replicas` also answers, per source,
  // `outbox` (depth, parked rows, oldest waiting row, the source's seq) and `maxAttempts`, and per target `oldest_at`
  // (`replicas/lag` says so); deleting orphans an admin picked (each key checked again); `_files` rows stuck short of
  // `ready` (failed, abandoned pending) and queueing the unreferenced ones for the GC
  "replicas/lag",
  "files/orphans/delete",
  "files/stuck",
  "files/stuck/delete",
  // level 19 (#203): `ember deploy`'s `.e2ee()` guard. `GET shards` pages global:main's shard catalog over every shard
  // kind (the CLI unions it with the registry's list); `preflight` takes `arm` (the deploy's token: the shard records
  // it, and applies `EMBER_E2EE_ALLOW` only with that token) and answers `e2eePlannerVersion`, as `capabilities` does
  "shards",
  "preflight/arm",
  // level 20 (#221): not an endpoint. The execution data points carry the singleton RPCs of each operation (doubles
  // 10..12, metrics.ts, PLAN D16); points of an older runtime have no such doubles, which read as 0, so the dashboard
  // shows its "Singleton RPCs / 1k ops" only for a runtime that lists this ("not reported" otherwise)
  "metrics/singletons",
  // level 21 (#217): the auth key material's state (`ember keys status`): `{ grantKey, wrappedUnder }`; `keys/rotate`
  // also answers `wrappedUnder`
  "auth/status",
  // level 21 (#217): `POST keys/rotate-once` with `{ rotationId }` (required), applied once down to the Auth DO, so a
  // retry mints nothing; an older runtime answers 404 there (`ember keys rotate` retries), never a second key
  "keys/rotate-once",
  // level 22 (#218 slice 2): the bucketed catalog's migration status. A `global` environment answers
  // `layout: "global"`. Level 26 (#218 R) answers it without the legacy phase, the freeze and the copy's persisted
  // state; `shards/quarantine` (level 22 to 25) is gone, since `global:main` keeps no quarantine
  "shards-migration",
  // level 23 (#218 slice 3): `GET shards?kinds=all`, every kind the catalog holds (dropped ones included) by full shard
  // name with the shard name as cursor; `capabilities` answers `directory` (advisory, read with no RPC)
  "shards-kinds-all",
  "capabilities-directory",
  // level 24 (#217 b4): `POST keys/rotate-emergency` with `{ emergency: true }`: the JWT keys deleted (not only
  // retired), the grant key replaced and the refresh spill emptied (docs/design/auth-refresh.md §4.3); answers 502
  // `emergency_unconfirmed` when the auth package did not confirm it. `ember keys rotate --jwt --emergency` refuses a
  // runtime that does not list it
  "keys/rotate-emergency",
  // level 25 (#218 slice 4a1): `POST shards/migration { start, n, incarnation }` (catalog §9.1 step 2; level 26 takes
  // no fence). Advertised only where it is served: under the test flag until slice 6b′ set the bucket-support marker
  "shards-migration-start",
  // level 26 (#218 R): `POST shards/migration { copy, n, incarnation, after, end?, done? }`, one call of the CLI-driven
  // copy of the legacy table into the buckets. Advertised only where it is served, as `shards-migration-start`
  "shards-migration-copy",
  // level 27 (#220 slice 1): `GET replicas` answers, for source `global:main` in the pull layout, `publish: { layout,
  // lineage, seq, publishedAt, groups, lastError }` (docs/design/replicated-snapshots.md §11.4 row 6). Advertised only
  // where it is served: under the replicated tables' test flag until slice 3
  "replicas/publish",
  // level 28 (#218 slice 4b2′): `POST shards/migration { open, maxRowid, keepLegacy? } | { abort, incarnation } |
  // { dropLegacy }` and `GET shards/migration/verify` (`side=legacy&after=` or `side=buckets&from=`), the rest of the
  // CLI-driven migration (catalog §9.1, §15 row 54); `start` adopts the record in state `closed`. Advertised only where
  // it is served, as `shards-migration-start`
  "shards-migrate",
  // level 29 (#218 slice 5a′): `POST shards/losses { record | ack }` (a loss record or an ack, mirrored into the
  // directory root; catalog §4.4, §15 row 36), `GET shards?lossy=ok` (an unacknowledged loss answers 503
  // `directory_lossy` without it, and marks the page `lossy: true` with it) and `GET shards/migration`'s `losses`.
  // Advertised only where it is served, as `shards-migration-start`
  "shards-losses",
  // level 30 (#218 slice 6a′): `GET shards/buckets?from=&limit=&t0=`, per bucket (≤ 64 per call) its rows, rows at or
  // above its generation, legacy rows, database size and per-generation shed records (catalog §6.2, §15 row 37). Not
  // read-only (DD9): a scope bucket of an unacknowledged bump holding no shed row for its generation starts its
  // availability watch, and with `t0` a watch that stopped and started before it restarts (EE9). Advertised only where
  // it is served, as `shards-migration-start`
  "shards-buckets",
  // level 31 (#220 slice 3): `GET replicas/migration` (layout, pause, per-table and per-group sizes against the cap),
  // `POST replicas/migration { pause } | { resume, lineage? } | { abort }` and `POST replicas/migration/verify` (each
  // group's `{ rows, DocSetHash }` in R2 and in the tables): `ember replicas migrate` (replicated-snapshots.md §11.3,
  // D-73). `replicas/publish` is advertised from level 31 on: served wherever the layout is (no test flag)
  "replicas/migration",
  // level 32 (#218 slice 6b′): `GET shards/buckets?check=occupancy&from=&limit=`, the occupancy cross-check (catalog
  // §4.5, V1, §15 row 38): per bucket (≤ 64 per call) the (namespace, group) pairs it holds that the root's occupancy
  // lacks, inserted into it (insert-only). The #203 guard and the `--purge-audit` scrub are not complete while one is
  // found. From this level the catalog's migration features are served in every build (the bucket-support marker, II4),
  // and `GET shards/migration` answers `root: "pending"` while the root's boot check has not decided, `restoresLost`,
  // and the root's loss references not yet allocated (`losses.pending`). Named `shards-occupancy-cross-check`, never
  // `shards-occupancy-check`: the 4b2′–6a′ CLIs read that name's presence as "checked" without running the check, so
  // they keep their gap (and fail closed) against this runtime
  "shards-occupancy-cross-check",
  // level 33 (#218 slice 7a′1): `GET shards?fields=report`, each row with its last applied report (`schemaVersion`,
  // `dbSize`, `lastWrite`, `reportedAt`; null where none was applied, and always null in the `global` layout, whose
  // reports are the registry's) (catalog §6.2, §15 row 39)
  "shards-report",
  // level 34 (#218 slice 7a′2): `POST auth/revoke` also cuts the shards it derives per `fromAuth` kind from the Auth
  // DO's claims (memberships for `org`, the user row's `email` and `name`), each only once the catalog holds it, in
  // both layouts; the answer gains `derived` (per kind, the shards found), `underived` (the kinds whose claim the Auth
  // DO cannot know), and `failed`, `unresolved` and `lossy` when they apply (catalog §7.2, K19, W22, §15 row 40)
  "auth-revoke-derived",
  // level 35 (#217 c5c): `POST auth/events/skip { userId, kind: "profile", appShard?, force? }` skips a user's profile row that
  // keeps failing on an app shard's inbox (only once reported in its `status().authInbox.stuckProfileSync`), at N Auth
  // shards; without `appShard`, on every app shard the user's home sent its rows to (auth-sharding.md §5.2, §15 row 30).
  // Each answer names the skipped row's event; a stuck delete answers `needsForce` unless `force` is set
  "auth/events/skip",
  // level 36 (#217 c6a): `GET auth/status` at N Auth shards also answers `shards` (each shard's lines: users, directory,
  // queues, feed pages, `sensitive` rate, AUTH_BUSY count, profile sync's outbox), `missingShards` (a shard that did not
  // answer: `wrappedUnder` is then null), and `authInbox` summed over the app shards profile sync sends to, each asked
  // once, bounded and failing alone (`missingTargets`) (auth-sharding.md §9, §15 row 13). Answered as before at N = 1
  "auth/status-shards",
  // level 37 (#217 c6b): `GET auth/users` at N Auth shards takes the answer's opaque `cursor` and `shard` (one Auth
  // shard), and answers `shards`, `missingShards` (a shard that did not answer: its users come on a later page) and no
  // `total` while one is missing (auth-sharding.md §9, §15 row 14). Answered as before at N = 1
  "auth/users-cursor",
  // level 38 (#217 c6c): at N Auth shards `POST keys/rotate`, `keys/rotate-once`, `keys/rotate-emergency` and `GET
  // keys/rotate-emergency` run on every shard and answer `shards` (each one's line; `keys` every shard's, without one
  // order), or 503 `auth_shards_missing` naming the shards that failed, with the lines of the ones that answered (a failed
  // emergency's with their public keys, a missing shard's from the static set): never a partial answer read as done
  // (auth-sharding.md §7.3, §15 row 12). `POST keys/rotate-emergency` takes `{ emergency: true, shards: true }`, and at
  // N shards refuses one without `shards` (400 `cli_outdated`, nothing changed). Answered as before at N = 1
  "keys/rotate-shards",
  // level 39 (#247 slice 2): `POST due/arm { shard }` boots a shard and arms its alarm for its due rows (due-indexes.md
  // §6.1): what `ember deploy`'s arm walk calls on every shard
  "due/arm",
  // level 40 (#247 slice 3): `GET due?shard=` lists a shard's due indexes (next time, rows due now, retrying, leased,
  // parked, halted, deferred), `GET due/parked?shard=&table=&index=` the parked rows of one with their errors, and
  // `POST due/retry { shard, table, index, ids? }` delivers them again; `due/arm` also answers `parked`, the parked rows
  // per binding (due-indexes.md §10)
  "due",
  "due/parked",
  "due/retry",
  // level 41 (#493 slice 4): `POST partial-write/accept { shard, by }` brings back a shard stopped by `PartialWrite` with
  // its data as it is (restore.ts `handleAccept`); `status` answers `accepted`, who did it and when (partial-writes.md §5)
  "partial-write/accept",
  // level 42 (#235 slice 5): `POST auth/events/skip` takes `kind: "session"` too, at any N, where the app subscribes to
  // session events: the event a user reported in an app shard's `status().authSessions.stuckSessionEvents` fails on
  // (auth-commands.md §9.3); a stuck `delete` or `userGone` answers `needsForce` unless `force` is set
  "auth/events/skip-session",
  // level 43 (#248 slice 2c1): global indexes (docs/design/routing.md §3.7, index-admin.ts). `POST directory/arm { shard }`
  // wakes a shard and says which builds it is done with, `POST directory/buckets { from?, limit?, ops }` runs the CLI's
  // operations in a page of index buckets, and `POST directory/lookup { index, key, cursor? }` is `ctx.directory.lookup`;
  // level 44 (slice 2c3): `buckets` takes `inspect { index }` and `known { shard }`, and `GET inspect` says whether a global index has `rows`, for `ember index`;
  // level 45 (#249 slice B3): projections (docs/design/projections.md). `arm` answers for them too, `buckets` takes `projection: true` in `announce`
  // and `ready` and lists the version's `projections`, and `GET inspect` has `projections`, what the shard owes of each
  ...INDEX_ADMIN_FEATURES,
  // level 46 (#244 slice 3): the bodies of `v.blob()` fields. `PUT import/body` uploads one, `GET import/body` reads one, `POST import/bodies`
  // writes their rows and answers the ids it still needs; `GET import/export` has the table `_blobs`, and `import/meta`, `import/export` and
  // `import/begin` refuse a shard with such a field (409 `BlobsNotUnderstood`) unless the request says `blobs` (blob-fields.md §7)
  "import/body",
  "import/bodies",
  // level 47 (#244 slice 4): `GET blobs?shard=`, the bodies of `v.blob()` fields by table (number, bytes, of these in the shard, deleted ones
  // that wait), from the first 100,000 rows of `_files`; `GET blobs/body?shard=&id=`, one body, never rendered. `GET inspect` has `blobs`, what waits
  // for its copy, and `GET status` `blobBacklog` once that is over half of what may wait (blob-fields.md §9)
  "blobs",
  "blobs/body",
  // level 48 (#812): in the pull layout, `global:main`'s source in `GET replicas` has `failing`: the shards that cannot apply what it publishes,
  // from the objects they write to the replicas bucket (`pull-failures.ts`)
  "replicas/failing",
  // level 49 (#214): `POST storage/upgrade { shard, action: "plan" | "start" | "stop", tables? }`, the tables of a shard and the format of their index
  // keys, and their upgrade to that of new tables (docs/design/key-format-4.md §6)
  "storage/upgrade",
  // level 50 (#223): `POST import/load`, a request of an import's plan with several tables, which the shard writes once, and says what became of it
  // (docs/design/import-at-scale.md §3); `GET import/hash?shard=&tables=a,b,c`, one page over several tables
  "import/load",
  "import/hash/tables",
  // level 51 (#222): the archive of old rows (`.retain()`, docs/design/cold-tier.md §7.6): `GET cold?shard=`, what it has and why rows do not leave;
  // `GET cold/verify?shard=&after=`, the next files against R2; `POST cold/restore { shard, id | table + from + to, holdMs, after? }`, old rows back in the shard
  "cold",
  "cold/verify",
  "cold/restore",
  // level 52 (#222): `POST cold/erase { shard, id | table + from + to | all, after? }`, old rows deleted for good
  "cold/erase",
  // level 53 (#222): the archive in an export. `cold=1` in `GET import/meta`, `import/export` and `import/hash?tables=` holds its rows where they are, and
  // the answer's `cold.mark` is the `cold=` of the next page; `GET import/cold?shard=&cold=<mark>&after=` has the old rows (`hash=1`: their `DocSetHash` by table)
  "import/cold",
] as const;

/** `POST storage/upgrade`. `working`: an upgrade, or the deletion of what one left, goes on. */
export type StorageUpgradeAnswer = { databaseSize: number; working: boolean; tables: UpgradeEstimate[] };

/** Header naming the environment an admin caller means: a Worker of another environment refuses the call. */
export const EXPECT_ENV_HEADER = "x-ember-env";

/**
 * The refusal of an admin call that names (`x-ember-env`) an environment other than this Worker's EMBER_ENV, or null.
 * A caller that resolved "staging" never acts on prod because a URL on disk points there.
 */
export function wrongEnvironment(request: Request, env: object, error: (status: number, code: string, message: string) => Response): Response | null {
  const want = request.headers.get(EXPECT_ENV_HEADER);
  if (want === null) return null;
  const name = (env as { EMBER_ENV?: unknown }).EMBER_ENV;
  const have = typeof name === "string" ? name : null;
  if (have === want) return null;
  return error(409, "wrong_environment", `this Worker serves the environment ${have === null ? "(unknown: no EMBER_ENV)" : JSON.stringify(have)}, not ${JSON.stringify(want)}: the URL recorded for ${JSON.stringify(want)} points at another deployment`);
}

/** Variables the reveal endpoint refuses besides EMBER_*: listed as managed. */
const MANAGED = new Set(["BETTER_AUTH_SECRET"]);

/** Largest upload through the admin endpoint (the dashboard's own limit is the same). */
export const ADMIN_UPLOAD_MAX = 25 * 1024 * 1024;

export type AdminFeature = (typeof ADMIN_FEATURES)[number];

/**
 * The features `capabilities` lists. Without AsyncLocalStorage (an embedded Worker with neither `nodejs_als` nor
 * `nodejs_compat`) nothing is counted and doubles 10..12 read 0: leaving `metrics/singletons` out makes the dashboard
 * say "not reported" rather than show a 0 nobody measured. (Worker entry points wait for AsyncLocalStorage to settle
 * before the handler runs, worker.ts.) The catalog's migration features (`shards-migration-start` to `shards-buckets`)
 * are served in every build since slice 6b′'s bucket-support marker (catalog II4; before it only under the catalog's
 * test flag), and `replicas/publish` since #220 slice 3 (the layout decides, not a test flag).
 */
export function advertisedFeatures(singletonScopes: boolean): AdminFeature[] {
  return ADMIN_FEATURES.filter(
    (f) =>
      f !== "metrics/singletons" || singletonScopes,
  );
}

export interface AdminCapabilities {
  ok: true;
  /** `ADMIN_API_LEVEL` of the runtime. */
  level: number;
  features: string[];
  /** Whether the deployment has a local Auth DO (users, sessions, key rotation). */
  auth: boolean;
  /** With remote auth (`remoteAuth`: SSO, or the backend the app is moving from): where users and sessions live. */
  authFrom?: string;
  /**
   * The shard catalog's directory as this version sees it (level 23, `capabilities-directory`, catalog §4.1): advisory,
   * read from the bundle and the secrets with no RPC. `protocol` is null until the runtime supports buckets.
   */
  directory?: DirectoryCapabilities;
  /** Whether files (R2) are bound. */
  files: boolean;
  /** Whether the system DO (crons, restore journal) is bound. */
  system: boolean;
  /**
   * Whether the deployed schema has an `.e2ee()` table, or an earlier one had (the `EMBER_E2EE_SEEN` secret, kept by
   * every upload since): `ember deploy` then asks every shard before a schema without `.e2ee()` (a shard not woken since may
   * still hold sealed documents: docs/design/e2ee.md §7.1, `remove`). Absent on older runtimes.
   */
  e2ee?: boolean;
  /**
   * The version of the `.e2ee()` planner rules (`E2EE_PLANNER_VERSION` of `@freecorps/ember-server`), level 19: `ember
   * deploy --allow-e2ee-*` trusts a preflight only from a runtime at the CLI's version (absent: older, refused).
   */
  e2eePlannerVersion?: number;
  /**
   * Id of the Worker version that answered (`version_metadata` EMBER_VERSION; null without it), level 14: a caller pins
   * its next requests to it (Cloudflare version affinity), so a gradual deployment's other version never serves them.
   */
  version: string | null;
}

/** The Shard RPCs these endpoints use (internal calls of the `_ember` functions). */
export interface AdminShardRpc {
  status(shard: string): Promise<{ authInbox?: { stuckProfileSync: StuckUser[]; stuck: number } }>;
  query(shard: string, fn: string, args: unknown, identity: Identity | null, internal: boolean, opts?: { codeVersion?: string }): Promise<AdminOutcome>;
  mutation(shard: string, fn: string, args: unknown, identity: Identity | null, internal: boolean, opts?: { codeVersion?: string }): Promise<AdminOutcome>;
  reactivity(shard: string): Promise<ReactivityReport>;
  profileQuery(shard: string, key: string): Promise<ProfileResult | null>;
  importBegin(shard: string, o: { foreignIds?: ForeignIds; tables: string[]; blobs?: boolean }): Promise<ImportOutcome<{ converted: string[] }>>;
  authInboxSkip(shard: string, userId: string, force?: boolean): Promise<SkipAnswer>;
  authSessionSkip(shard: string, userId: string, force?: boolean): Promise<SessionSkipAnswer>;
  importBatch(shard: string, o: { table: string; docs?: unknown[]; deletes?: string[]; strict?: boolean }): Promise<ImportOutcome<ImportBatchResult & { deleted: number }>>;
  importLoad(shard: string, o: ImportLoad & { blobs?: boolean }): Promise<ImportOutcome<ImportLoadAnswer>>;
  importClose(shard: string, o: LoadClose): Promise<ImportOutcome<ImportLoadAnswer>>;
  importFiles(shard: string, rows: ImportFileRow[], deleted?: string[]): Promise<ImportOutcome<ImportFilesResult>>;
  importBodies(shard: string, rows: ImportBody[], objects: ReadonlyMap<string, { size: number; uploaded: number }>, lost?: ReadonlySet<string>): Promise<ImportOutcome<ImportBodiesTurn>>;
  blobRead: FileRpc["blobRead"];
  blobUsage(shard: string): Promise<ImportOutcome<BlobUsageDates>>;
  importFinish(shard: string): Promise<ImportOutcome<ImportFinishResult>>;
  importHash(shard: string, table: string, after: number, limit: number, o?: { pull?: boolean }): Promise<ImportOutcome<ImportHashPage & { checked?: boolean }>>;
  importHashes(shard: string, tables: string[], after: string | null, limit: number, o?: { pull?: boolean; cold?: string }): Promise<ImportOutcome<ImportHashesPage & { checked?: boolean; cold?: ColdMark }>>;
  importMeta(shard: string, o?: { blobs?: boolean; cold?: string | null }): Promise<ImportOutcome<ImportMeta>>;
  importExport(shard: string, table: string, after: number, limit: number, o?: { blobs?: boolean; ids?: string[]; cold?: string | null }): Promise<ImportOutcome<ImportExportPage>>;
  importCold(shard: string, o: { cold: string; after: number; hash: boolean }): Promise<ImportOutcome<ImportColdAnswer>>;
  preflight(shard: string, schema: unknown, e2eeAllow?: { migration?: boolean; downgrade?: boolean }, arm?: string): Promise<ShardPreflight>;
  shardDirectory(kind: string, opts?: { cursor?: string | null; limit?: number }): Promise<LegacyDirectoryPage>;
  legacyPage(o?: { after?: string | null; limit?: number; p?: number }): Promise<LegacyDirectoryPage>;
  dirMigrationStatus(): Promise<LegacyStatus>;
  dirStart(a: { n: number; incarnation: string }): Promise<StartAnswer>;
  dirCopy(a: CopyArgs): Promise<CopyAnswer>;
  dirMigrateOpen(a: { incarnation: string; maxRowid: number; keepLegacy?: boolean }): Promise<OpenAnswer>;
  dirMigrateAbort(a: { incarnation: string; n: number; from?: number }): Promise<Awaited<ReturnType<LegacyCatalog["abort"]>>>;
  dirDropLegacy(): Promise<ReturnType<LegacyCatalog["dropLegacy"]>>;
  dirVerifyLegacy(a: { after: number }): Promise<VerifyAnswer>;
  sqlQuery(shard: string, input: SqlQueryInput): Promise<SqlQueryOutcome>;
  fileStuck(shard: string, o: { graceMs: number; cursor?: string | null; limit?: number }): Promise<FileResult<StuckPage>>;
  dueArm(shard: string): Promise<DueArmAnswer>;
  gidxArm(shard: string): Promise<GidxArmAnswer>;
  dueList(shard: string): Promise<FileResult<DueListed[]>>;
  dueParked(shard: string, o: { table: string; index: string; cursor: string | null; limit: number }): Promise<FileResult<DueParkedPage>>;
  dueRetry(shard: string, o: { table: string; index: string; ids: string[] | null }): Promise<FileResult<{ retried: number }>>;
  storageUpgrade(shard: string, o: { action: "plan" | "start" | "stop"; tables: string[] | null }): Promise<FileResult<StorageUpgradeAnswer>>;
  fileStuckCollect(shard: string, ids: string[], o: { graceMs: number }): Promise<FileResult<StuckCollectResult>>;
  coldStatus(shard: string): Promise<FileResult<ColdStatusAnswer>>;
  coldVerify(shard: string, after: number): Promise<FileResult<ColdVerifyAnswer>>;
  coldRestore(shard: string, o: ColdRestoreRequest): Promise<FileResult<ColdRestoreAnswer>>;
  coldErase(shard: string, o: ColdEraseRequest): Promise<FileResult<ColdEraseAnswer>>;
}

/**
 * `POST /api/_ember/due/arm`: one shard's answer (due-indexes.md §6.1). `bindings`: the due bindings the version that
 * answered has (`DueSpec.binding`), so the walk asks again a shard still on the version before the deploy; `armed`: the
 * shard's next due time, now when a row is already due (null: none will be); `refused`: it serves nothing, and armed
 * nothing; `parked` (level 40): the parked rows of each binding that has some.
 */
export type DueArmAnswer = { bindings: string[]; armed: number | null; refused: { code: string; message: string } | null; parked: Record<string, number> };

/**
 * A shard's answer to the walk of a global index's build: per index id, the build it is done with (0: not yet). `blocked`: why
 * it sends nothing until an operator or a registration changes that. `layout_secret`: `global:main` was opened under a
 * bucket layout, and its version has no EMBER_DIR_LAYOUT, so it records nothing either.
 */
export type GidxArmAnswer = { done: Record<string, number>; refused: { code: string; message: string } | null; blocked?: "layout_secret" | "directory_secret" | "not_open" };

/** `POST /api/_ember/preflight`: one shard's answer (the plan runs in the shard, against its data, and is rolled back). */
export type ShardPreflight = {
  shard: string;
  /** Schema version the shard has now (null: never migrated). */
  schemaVersion: string | null;
  /** The shard refuses the deployed schema right now (a refused migration): the deployed code is not serving it. */
  refused: { code: string; message: string } | null;
  result: PreflightResult;
  /** With `arm` (level 19): the shard recorded the deploy's token (its plan was `ok`), so it applies `EMBER_E2EE_ALLOW`. */
  armed?: boolean;
};

/** Largest schema manifest `POST /api/_ember/preflight` accepts. */
export const PREFLIGHT_BODY_MAX = 4 * 1024 * 1024;

type ImportOutcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** Largest blob through `import/blob` (the Worker's request body limit is the real one: 100 MB on most plans). */
export const IMPORT_BLOB_MAX = 500 * 1024 * 1024;

type AdminOutcome = { ok: true; value?: unknown } | { ok: false; error: { code: string; message: string; data?: unknown } };

export interface AdminDeps {
  config: EmberConfig;
  env: EmberEnv;
  json: (body: unknown, status?: number) => Response;
  error: (status: number, code: string, message: string) => Response;
  /** The shard's stub (only for valid shard names). */
  stub: (shard: string) => AdminShardRpc;
  validShard: (shard: string) => boolean;
  /** Test knob: ends one app shard's call in `auth/status`'s inbox fan-out (absent: `TARGET_CALL_MS`). */
  targetDeadline?: () => Promise<unknown>;
  /** Runs an action in this Worker (ActionRunner.run). */
  runAction: (fn: string, args: unknown, shard: string, identity: Identity | null) => Promise<AdminOutcome>;
  /** The shard's file storage (null without an EMBER_FILES bucket). */
  files: (shard: string) => ActionStorage | null;
  /** The files bucket (EMBER_FILES), for `import/blob`; null without one. */
  bucket?: () => R2Bucket | null;
  /** One page of the orphan sweep (files.ts `sweepOrphans`); null without an EMBER_FILES bucket. */
  orphans?: (o: OrphanSweepOptions) => Promise<OrphanSweepPage> | null;
  /** Deletes orphans an admin picked, each checked again (files.ts `deleteOrphanKeys`); null without a bucket. */
  deleteOrphans?: (keys: string[], o: { graceMs?: number }) => Promise<OrphanDeleteResult> | null;
  /**
   * Runs the app's GET route at `path` anonymously (no identity) and returns its Response, or null when no route of
   * the install `scope` (`[]`: the app's own) serves that path. For `dashboards/embed`.
   */
  embedRoute?: (path: string, scope: string[]) => Promise<Response | null>;
  /** Ends an identity's live sockets on a shard (`Shard.revokeSockets`). */
  revokeSockets: (shard: string, match: RevokeMatch, opts?: { forMs?: number; close?: boolean }) => Promise<{ sockets: number }>;
}

let fnCache: { config: EmberConfig; list: FunctionListing[] } | null = null;

export interface FunctionListing {
  name: string;
  type: "query" | "mutation" | "action";
  visibility: "public" | "internal";
  /** Args shape (`ObjectShape` of @freecorps/ember-values): the dashboard builds a form from it. */
  args: unknown;
  returns: unknown;
  shard: unknown;
  sensitive: boolean;
  authorize: boolean;
  errors: string[];
}

/** The app's functions (components included; not the dashboard's own `_ember` module, nor HTTP actions). */
export function functionListing(config: EmberConfig): FunctionListing[] {
  if (fnCache?.config === config) return fnCache.list;
  const list: FunctionListing[] = [];
  for (const [name, f] of flattenFunctions(config.functions)) {
    if (name.startsWith(`${ADMIN_MODULE}:`) || f.type === "httpAction") continue;
    const fn = f as unknown as { type: FunctionListing["type"]; visibility: FunctionListing["visibility"]; args: unknown; returns?: unknown; shard?: unknown; sensitive?: true; authorize?: unknown; errors?: ReadonlyArray<{ code?: string }> };
    list.push({
      name,
      type: fn.type,
      visibility: fn.visibility,
      args: fn.args,
      returns: fn.returns ?? null,
      shard: fn.shard ?? null,
      sensitive: fn.sensitive === true,
      authorize: typeof fn.authorize === "function",
      errors: errorCodesOf(fn),
    });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  fnCache = { config, list };
  return list;
}

/**
 * The identity a dashboard run uses: `{ subject }` plus the given claims, issuer `ember-dashboard`. Built here, in the
 * project's Worker, and handed to the function in-process: no token is minted, so nothing usable leaves the call.
 */
function actAs(raw: unknown): Identity | null | { error: string } {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "as must be { subject, claims? }" };
  const r = raw as { subject?: unknown; claims?: unknown };
  if (typeof r.subject !== "string" || !r.subject || r.subject.length > 200) return { error: "as.subject must be a non-empty string" };
  if (r.claims !== undefined && (typeof r.claims !== "object" || r.claims === null || Array.isArray(r.claims))) return { error: "as.claims must be an object" };
  const now = Math.floor(Date.now() / 1000);
  return { subject: r.subject, issuer: DASHBOARD_ISSUER, iat: now, exp: now + 60, ...(r.claims ? { claims: r.claims as Record<string, unknown> } : {}) };
}

/** The codes a refused shard answers with (`MigrationRefused`, a failing migration DDL, `StorageFormatTooNew`, or a read-only stop at boot). */
export const REFUSED_CODES: readonly string[] = ["MigrationRefused", "MigrationFailed", "StorageFormatTooNew", ...READ_ONLY_CODES];

/** `import/files` checks its rows' objects this many at a time. */
const IMPORT_HEAD_CONCURRENCY = 16;

/** HTTP status of an engine error from a dashboard data call. */
function statusOf(code: string): number {
  if (code === "NotFound" || code === "FunctionNotFound") return 404;
  if (code === "Forbidden" || code === "ReadOnlyTable") return 403;
  if (code === "ValidationError" || code === "QueryError" || code === "InvalidCursor" || code === "SchemaError" || code === "DocumentTooLarge" || code === "BlobTooLarge" || code === "BlobRefUnknown" || code === "WrongShard" || code === "ParentNotFound" || code === "ArchiveTooWide" || code.startsWith("TooMany")) return 400;
  if (code === "IndexNotReady" || code === "DocumentExists" || code === "ChildrenExist" || code === "RetainedRowImmutable" || code === "ArchivedDocument" || code === "ArchiveNotUnderstood" || code === "ArchiveChanged" || code === "E2eeBodyConflict" || REFUSED_CODES.includes(code)) return 409;
  return 500;
}

const DATA_WRITES: Record<string, string> = {
  "/api/_ember/data/insert": "dataInsert",
  "/api/_ember/data/patch": "dataPatch",
  "/api/_ember/data/replace": "dataReplace",
  "/api/_ember/data/delete": "dataDelete",
};

/** A function of the app in `shard`, asked again while the shard runs another version of the app, without it (behind.ts). */
function runInShard(deps: AdminDeps, kind: "query" | "mutation", shard: string, name: string, args: unknown, identity: Identity | null): Promise<AdminOutcome> {
  return new BehindWait().ask(() => deps.stub(shard)[kind](shard, name, args, identity, true, callerVersion(deps.env)), (o) => (o as { behind?: true }).behind === true);
}

/**
 * Handles the admin endpoints added for the dashboard; null hands the request back to the Worker (the older ones live
 * there and in restore.ts). The caller has checked the admin token.
 */
export async function handleAdminApi(request: Request, url: URL, deps: AdminDeps): Promise<Response | null> {
  if (url.pathname === "/api/_ember/capabilities") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const body: AdminCapabilities = {
      ok: true,
      level: ADMIN_API_LEVEL,
      features: advertisedFeatures(singletonScopesAvailable()),
      auth: !!deps.config.auth?.rotateKeys,
      ...(deps.config.auth?.remote ? { authFrom: deps.config.auth.remote.from } : {}),
      files: !!deps.env.EMBER_FILES,
      system: hasSystemBinding(deps.env),
      e2ee: (deps.env as unknown as Record<string, unknown>).EMBER_E2EE_SEEN === "1" || Object.values(deps.config.schema?.manifest?.tables ?? {}).some((t) => !!(t as { e2ee?: unknown }).e2ee),
      e2eePlannerVersion: E2EE_PLANNER_VERSION,
      version: codeVersionOf(deps.env),
      directory: directoryCapabilities(deps.env),
    };
    return deps.json(body);
  }
  if (url.pathname === "/api/_ember/shards") return handleShards(request, url, deps);
  if (url.pathname === "/api/_ember/shards/migration") return handleShardsMigration(request, deps);
  if (url.pathname === "/api/_ember/shards/migration/verify") return handleMigrationVerify(url, request, deps);
  if (url.pathname === "/api/_ember/shards/losses") return handleShardsLosses(request, deps);
  if (url.pathname === "/api/_ember/shards/buckets") return handleShardsBuckets(url, request, deps);
  if (url.pathname === "/api/_ember/schema") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    return deps.json({ ok: true, ...schemaSummary(deps.config.schema.manifest) });
  }
  const reply = (r: AdminOutcome) =>
    r.ok ? deps.json({ ok: true, value: r.value ?? null }) : deps.json({ ok: false, error: r.error }, statusOf(r.error.code));
  if (url.pathname === "/api/_ember/data/list") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const q = url.searchParams;
    const shard = q.get("shard") ?? "global:main";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    let eq: unknown;
    try {
      eq = q.has("eq") ? parse(q.get("eq")!) : undefined;
    } catch {
      return deps.error(400, "bad_request", "eq must be a JSON array");
    }
    if (eq !== undefined && !Array.isArray(eq)) return deps.error(400, "bad_request", "eq must be a JSON array");
    // Level 16: range bounds on the index field after the `eq` prefix (JSON values), a direct get, a full-text search.
    const bounds: Record<string, unknown> = {};
    for (const op of ["gt", "gte", "lt", "lte"] as const) {
      if (!q.has(op)) continue;
      try {
        bounds[op] = parse(q.get(op)!);
      } catch {
        return deps.error(400, "bad_request", `${op} must be a JSON value`);
      }
    }
    const order = q.get("order");
    const args = {
      table: q.get("table") ?? "",
      ...(q.get("index") ? { index: q.get("index")! } : {}),
      ...(eq !== undefined ? { eq } : {}),
      ...(Object.keys(bounds).length ? { range: bounds } : {}),
      // An empty `id` is still a get (it finds nothing), never the unfiltered page.
      ...(q.has("id") ? { id: q.get("id")! } : {}),
      ...(q.has("search") ? { search: q.get("search")! } : {}),
      ...(order === "asc" || order === "desc" ? { order } : {}),
      ...(q.get("cursor") ? { cursor: q.get("cursor")! } : {}),
      ...(q.has("limit") ? { limit: Number(q.get("limit")) || 50 } : {}),
    };
    return reply(await deps.stub(shard).query(shard, `${ADMIN_MODULE}:dataList`, args, null, true));
  }
  if (url.pathname === "/api/_ember/sql") return handleSql(request, deps);
  if (url.pathname === "/api/_ember/functions") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    return deps.json({ ok: true, functions: functionListing(deps.config) });
  }
  if (url.pathname === "/api/_ember/reactivity" || url.pathname === "/api/_ember/reactivity/profile") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const shard = url.searchParams.get("shard") ?? "global:main";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    if (url.pathname === "/api/_ember/reactivity") return deps.json({ ok: true, report: await deps.stub(shard).reactivity(shard) });
    const key = url.searchParams.get("key") ?? "";
    const r = await deps.stub(shard).profileQuery(shard, key);
    return r ? deps.json({ ok: true, profile: r }) : deps.error(404, "not_found_entry", "that query is no longer cached on the shard (no subscriber left)");
  }
  // `run/read-only`: `run` with readOnly forced. A caller that has not confirmed a write uses this path, so a runtime
  // older than the guard (which would ignore a readOnly in the body) has no such endpoint and runs nothing (404).
  if (url.pathname === "/api/_ember/run" || url.pathname === "/api/_ember/run/read-only") {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    let body: Record<string, unknown>;
    try {
      const b = parse(await request.text());
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
      body = b as Record<string, unknown>;
    } catch {
      return deps.error(400, "bad_request", "body must be a JSON object { fn, args, shard, as?, readOnly? }");
    }
    const name = typeof body.fn === "string" ? body.fn : "";
    const info = functionListing(deps.config).find((f) => f.name === name);
    if (!info) return deps.error(404, "FunctionNotFound", `Function ${JSON.stringify(name)} not found`);
    const shard = typeof body.shard === "string" ? body.shard : "global:main";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(body.shard)}`);
    const args = body.args ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) return deps.error(400, "bad_request", "args must be an object");
    if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") return deps.error(400, "bad_request", "readOnly must be a boolean");
    if (url.pathname === "/api/_ember/run/read-only") body.readOnly = true;
    // `readOnly`: the caller has not confirmed a write. The type that counts is this deployment's (the caller's local
    // code may call it a query while the deployed one is a mutation), checked here, where it runs.
    if (body.readOnly === true && info.type !== "query") return deps.error(403, "confirm_required", `${name} is a ${info.type} in this deployment: it changes data, and the caller has not confirmed a write (readOnly)`);
    const identity = actAs(body.as);
    if (identity && "error" in identity) return deps.error(400, "bad_request", identity.error);
    // A sensitive function checks the caller's live session on every call: there is none to check when acting.
    if (identity && info.sensitive) return deps.error(403, "sensitive_refused", `${name} is sensitive (it checks the user's live session): it cannot run as another user`);
    const t0 = performance.now();
    const out =
      info.type === "action"
        ? await deps.runAction(name, args, shard, identity)
        : await runInShard(deps, info.type === "query" ? "query" : "mutation", shard, name, args, identity);
    const ms = performance.now() - t0;
    const { metrics: _m, behind, ...reply } = out as AdminOutcome & { metrics?: unknown; behind?: true };
    // A shard that cannot run anything (refused migration, newer storage or runtime tables, index not ready) gives the
    // 409 the data calls give. Any other failure is the function's own (its code may be an app's `defineErrors` code
    // named like an engine one): 400, as before, so callers never read it as a 401/403/404 of the endpoint itself.
    const status = reply.ok ? 200 : behind ? 503 : statusOf(reply.error.code) === 409 ? 409 : 400;
    return deps.json({ ...reply, ms, type: info.type, as: identity ? identity.subject : null }, status);
  }
  if (url.pathname === "/api/_ember/dashboards" || url.pathname === "/api/_ember/dashboards/query" || url.pathname === "/api/_ember/dashboards/run") return handleDashboards(request, url, deps);
  if (url.pathname === "/api/_ember/dashboards/embed") return handleEmbed(request, url, deps);
  // Only these read the schema: every other endpoint answers without one.
  if (url.pathname.startsWith("/api/_ember/directory/")) {
    const indexes = await handleIndexAdmin(request, url, { env: deps.env, manifest: deps.config.schema.manifest, projections: deps.config.app?.projections ?? [], validShard: deps.validShard, arm: (s) => deps.stub(s).gidxArm(s), error: deps.error, json: deps.json });
    if (indexes) return indexes;
  }
  const ops = await handleOps(request, url, deps, reply);
  if (ops) return ops;
  if (url.pathname.startsWith("/api/_ember/import/")) return handleImport(request, url, deps);
  if (url.pathname === "/api/_ember/preflight") return handlePreflight(request, deps);
  const settings = await handleSettings(request, url, deps);
  if (settings) return settings;
  const fn = DATA_WRITES[url.pathname];
  if (fn) {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    let body: Record<string, unknown>;
    try {
      const b = parse(await request.text());
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
      body = b as Record<string, unknown>;
    } catch {
      return deps.error(400, "bad_request", "body must be a JSON object");
    }
    const shard = typeof body.shard === "string" ? body.shard : "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(body.shard)}`);
    const { shard: _s, ...args } = body;
    return reply(await deps.stub(shard).mutation(shard, `${ADMIN_MODULE}:${fn}`, args, null, true));
  }
  return null;
}

/**
 * The SQL Explorer (contracts.md "Dashboard"): `{ shard, sql, params?, explain?, limit? }` → one read-only query on the
 * shard (admin-sql.ts) → `{ columns, rows, rowsRead, rowsWritten: 0, truncated, ms, explain, plan? }`. The text is
 * checked here too, so a refused one never wakes the shard. Parameters: strings, numbers, null, booleans (1/0) and
 * `{"$bytes": ...}`.
 */
/** Largest body of `POST sql`: the text (up to SQL_TEXT_MAX characters, up to 4 bytes each in UTF-8) and its parameters. */
const SQL_BODY_MAX = SQL_TEXT_MAX * 4;
/** The Durable Object's largest SQL statement, in UTF-8 bytes (Cloudflare's limit: 100 KB). */
const SQL_STATEMENT_MAX_BYTES = 100_000;

async function handleSql(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const usage = "body must be { shard, sql, params?, explain?, limit? }";
  // The body is read with a cap whether or not it declares a content-length (a chunked one is bounded while read).
  const textBody = await readLimitedText(request, SQL_BODY_MAX);
  if (textBody === null) return deps.error(413, "too_large", `SQL up to ${SQL_TEXT_MAX} characters (body up to ${SQL_BODY_MAX} bytes)`);
  let b: Record<string, unknown> | null = null;
  try {
    const v = parse(textBody);
    if (v && typeof v === "object" && !Array.isArray(v)) b = v as Record<string, unknown>;
  } catch {
    // b stays null
  }
  if (!b) return deps.error(400, "bad_request", usage);
  const shard = typeof b.shard === "string" ? b.shard : "";
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b.shard)}`);
  if (typeof b.sql !== "string" || !b.sql.trim()) return deps.error(400, "bad_request", usage);
  if (b.sql.length > SQL_TEXT_MAX) return deps.error(413, "too_large", `SQL up to ${SQL_TEXT_MAX} characters`);
  if (b.explain !== undefined && typeof b.explain !== "boolean") return deps.error(400, "bad_request", "explain must be a boolean");
  if (b.limit !== undefined && (!Number.isInteger(b.limit) || (b.limit as number) < 1 || (b.limit as number) > SQL_ROWS_MAX)) return deps.error(400, "bad_request", `limit must be an integer in 1..${SQL_ROWS_MAX}`);
  const raw = b.params === undefined || b.params === null ? [] : b.params;
  if (!Array.isArray(raw) || raw.length > SQL_PARAMS_MAX) return deps.error(400, "bad_request", `params must be an array of at most ${SQL_PARAMS_MAX} values`);
  const params: SqlParam[] = [];
  for (const p of raw) {
    if (typeof p === "boolean") params.push(p ? 1 : 0);
    else if (p === null || typeof p === "string" || p instanceof Uint8Array || (typeof p === "number" && Number.isFinite(p))) params.push(p);
    else return deps.error(400, "bad_request", "params: strings, finite numbers, booleans, null or {\"$bytes\": ...}");
  }
  const check = checkReadOnlySql(b.sql);
  if (!check.ok) return deps.json({ ok: false, error: { code: "SqlRefused", message: check.message, data: { at: check.at } } }, 400);
  // What SQLite runs, in bytes (CJK text is 3 per character; an explain adds its prefix once).
  const statement = b.explain === true && !check.explain ? `EXPLAIN QUERY PLAN ${b.sql}` : b.sql;
  const statementBytes = new TextEncoder().encode(statement).byteLength;
  if (statementBytes > SQL_STATEMENT_MAX_BYTES) return deps.error(413, "too_large", `the statement is ${statementBytes} bytes in UTF-8 (at most ${SQL_STATEMENT_MAX_BYTES})`);
  const t0 = performance.now();
  const out = await deps.stub(shard).sqlQuery(shard, { sql: b.sql, params, ...(b.explain === true ? { explain: true } : {}), ...(b.limit !== undefined ? { limit: b.limit as number } : {}) });
  // workerd's clock only moves on I/O, so the shard's own reading is often 0: the round trip to it is the honest one.
  if (out.ok) return deps.json({ ok: true, value: { ...out.value, ms: Math.max(out.value.ms, performance.now() - t0) } });
  return deps.json({ ok: false, error: { code: out.code, message: out.message, ...(out.data ? { data: out.data } : {}) } }, out.code === "SqlWrote" ? 500 : 400);
}

/** Largest `args` of a dashboard query (JSON in the query string). */
const DASHBOARD_ARGS_MAX = 8192;

/**
 * Declarative screens (contracts.md "Declarative screens"). `GET dashboards`: the specs (app first, then each
 * install). `GET dashboards/query?dashboard&fn&shard&args` runs a query the spec names; `POST dashboards/run
 * {dashboard, fn, args, shard}` a mutation or action it names. Any other function is refused (even an internal one of
 * the same component), and so is a query through `run` or a write through `query`: the dashboard maps its read role to
 * `query` alone. Args are checked by the function's validators before it runs. A `global` spec runs on `global:main`.
 */
async function handleDashboards(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const specs = deps.config.dashboards ?? [];
  if (url.pathname === "/api/_ember/dashboards") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    return deps.json({ ok: true, dashboards: specs });
  }
  const isQuery = url.pathname.endsWith("/query");
  if (request.method !== (isQuery ? "GET" : "POST")) return deps.error(405, "method_not_allowed", `use ${isQuery ? "GET" : "POST"}`);
  let input: { dashboard: unknown; fn: unknown; shard: unknown; args: unknown; destructive?: unknown };
  if (isQuery) {
    const q = url.searchParams;
    const raw = q.get("args") ?? "{}";
    if (raw.length > DASHBOARD_ARGS_MAX) return deps.error(413, "too_large", `args up to ${DASHBOARD_ARGS_MAX} characters`);
    let args: unknown;
    try {
      args = parse(raw);
    } catch {
      return deps.error(400, "bad_request", "args must be a JSON object");
    }
    input = { dashboard: q.get("dashboard"), fn: q.get("fn"), shard: q.get("shard") ?? undefined, args };
  } else {
    const b = await jsonBody(request);
    if (!b) return deps.error(400, "bad_request", "body must be a JSON object { dashboard, fn, args, shard }");
    // Omitted args are `{}`; an explicit null is refused below like any other non-object.
    input = { dashboard: b.dashboard, fn: b.fn, shard: b.shard, args: b.args === undefined ? {} : b.args, destructive: b.destructive };
  }
  const args = input.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return deps.error(400, "bad_request", "args must be a JSON object");
  const spec: DashboardManifest | undefined = typeof input.dashboard === "string" ? specs.find((d) => d.key === input.dashboard) : undefined;
  if (!spec) return deps.error(404, "unknown_dashboard", `no dashboard ${JSON.stringify(input.dashboard)} (the app's is "", a component's is its install name)`);
  const name = typeof input.fn === "string" ? input.fn : "";
  const declared = Object.hasOwn(spec.functions, name) ? spec.functions[name]! : undefined;
  if (!declared) return deps.error(403, "not_in_dashboard", `${JSON.stringify(name)} is not a function the ${spec.key ? `${spec.key} ` : "app's "}dashboard runs`);
  if (isQuery !== (declared.type === "query")) {
    return deps.error(403, "not_in_dashboard", isQuery ? `${name} is a ${declared.type}: it runs through dashboards/run` : `${name} is a query: it runs through dashboards/query`);
  }
  // Omitted: global:main. Anything else must be a shard (a number or "" is refused, never read as global:main).
  if (input.shard !== undefined && (typeof input.shard !== "string" || !input.shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(input.shard)}`);
  let shard = typeof input.shard === "string" ? input.shard : "global:main";
  if (spec.scope === "global") {
    // A component may pin its screens to the shard its config keeps its tables in (`dashboardShard`).
    const fixed = spec.shard ?? "global:main";
    if (input.shard !== undefined && shard !== fixed) return deps.error(400, "bad_shard", `the ${spec.key || "app"} dashboard runs on ${fixed} only (scope "global")`);
    shard = fixed;
  }
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(input.shard)}`);
  // A destructive write runs only when the caller saw it as one (`destructive: true`): the dashboard decides the typed
  // confirmation from the spec it read, so a deploy that made the function destructive since then is refused here
  // instead of running unconfirmed (the dashboard reads the spec again on the next try).
  if (!isQuery && declared.destructive === true && input.destructive !== true) {
    return deps.error(409, "dashboard_changed", `${name} is destructive in this deployment's dashboard: confirm it again (send destructive: true)`);
  }
  // The function's own validators (ids as strings: the engine checks their table when it runs).
  const checked = validate(declared.args, withDefaults(declared.args, args));
  if (!checked.ok) return deps.json({ ok: false, error: { code: "ValidationError", message: `${name}: ${checked.message}${checked.path ? ` at ${checked.path}` : ""}` } }, 400);
  const t0 = performance.now();
  const out =
    declared.type === "action"
      ? await deps.runAction(name, args, shard, null)
      : await runInShard(deps, declared.type, shard, name, args, null);
  const ms = performance.now() - t0;
  const { metrics: _m, behind, ...reply } = out as AdminOutcome & { metrics?: unknown; behind?: true };
  // As `run`: a refused shard is a 409; any other failure is the function's own (400).
  const status = reply.ok ? 200 : behind ? 503 : statusOf(reply.error.code) === 409 ? 409 : 400;
  return deps.json({ ...reply, ms, type: declared.type, shard }, status);
}

/** Largest page an embed route may answer with (the dashboard's Worker has the same limit). */
export const DASHBOARD_EMBED_MAX = 1024 * 1024;

/**
 * `GET dashboards/embed?dashboard&route`: the page of an embed block (contracts.md "Dashboard", "Embeds"). Only a
 * route some embed block of that spec names, served by a route of that install (never another component's that would
 * happen to match the path), run anonymously as a plain GET (no headers of the caller's). The response keeps only
 * its status, `content-type` and body: the dashboard's Worker re-serves it under its own CSP and sandbox.
 */
async function handleEmbed(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
  const key = url.searchParams.get("dashboard");
  const route = url.searchParams.get("route") ?? "";
  const spec = typeof key === "string" ? (deps.config.dashboards ?? []).find((d) => d.key === key) : undefined;
  if (!spec) return deps.error(404, "unknown_dashboard", `no dashboard ${JSON.stringify(key)} (the app's is "", a component's is its install name)`);
  const block = spec.tabs.flatMap((t) => t.blocks).find((b): b is Extract<typeof b, { kind: "embed" }> => b.kind === "embed" && b.route === route);
  if (!block) return deps.error(404, "unknown_embed", `the ${spec.key ? `${spec.key} ` : "app's "}dashboard has no embed block for route ${JSON.stringify(route)}`);
  if (!deps.embedRoute) return deps.error(501, "not_supported", "this runtime cannot serve embed routes");
  const res = await deps.embedRoute(block.path ?? block.route, spec.key ? spec.key.split("/") : []);
  if (!res) return deps.error(404, "unknown_route", `no GET route serves ${block.path ?? block.route} (was it removed from the http router?)`);
  // The real size, not `content-length` (a route may stream without one): read up to the limit, then cancel.
  const len = Number(res.headers.get("content-length") ?? "0");
  const bytes = len > DASHBOARD_EMBED_MAX ? null : await readLimited(res.body, DASHBOARD_EMBED_MAX);
  if (!bytes) {
    await res.body?.cancel().catch(() => undefined);
    return deps.error(413, "too_large", `the embed page is over ${DASHBOARD_EMBED_MAX} bytes`);
  }
  // A null-body status (204, 205, 304) keeps its null body: a Response refuses one with a body, even an empty one.
  const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(nullBody ? null : (bytes as Uint8Array<ArrayBuffer>), {
    status: res.status,
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // Never rendered from here: the dashboard re-serves it with its own policy.
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

/**
 * `ember deploy --preflight` (contracts.md "Deploy"): `{ shard, schema }`, where `schema` is the manifest about to be
 * deployed. The shard plans its migration to it with this runtime's planner and index kinds, against its data, in a
 * transaction that is rolled back. Nothing is written; a malformed manifest is a 400.
 */
async function handlePreflight(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const tooLarge = () => deps.error(413, "too_large", `the schema manifest is larger than ${PREFLIGHT_BODY_MAX} bytes`);
  if (Number(request.headers.get("content-length") ?? "0") > PREFLIGHT_BODY_MAX) return tooLarge();
  // The header may be missing (a streamed body): the limit is enforced while reading too.
  const bytes = await readLimited(request.body, PREFLIGHT_BODY_MAX);
  if (!bytes) return tooLarge();
  let body: Record<string, unknown>;
  try {
    const b: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
    body = b as Record<string, unknown>;
  } catch {
    return deps.error(400, "bad_request", "body must be a JSON object {shard, schema}");
  }
  const shard = typeof body.shard === "string" ? body.shard : "";
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(body.shard)}`);
  const bad = manifestProblem(body.schema);
  if (bad) return deps.error(400, "bad_manifest", bad);
  // `e2eeAllow`: the deploy's `--allow-e2ee-*` flags (docs/design/e2ee.md §7.1), planned as the deploy would set them.
  const ea = body.e2eeAllow as Record<string, unknown> | undefined;
  if (ea !== undefined && (typeof ea !== "object" || ea === null || Array.isArray(ea) || Object.keys(ea).some((k) => (k !== "migration" && k !== "downgrade") || typeof ea[k] !== "boolean")))
    return deps.error(400, "bad_request", "e2eeAllow must be { migration?: boolean, downgrade?: boolean }");
  const e2eeAllow = ea ? { ...(ea.migration === true ? { migration: true } : {}), ...(ea.downgrade === true ? { downgrade: true } : {}) } : undefined;
  // `arm` (level 19, #203): the deploy's token, recorded by the shard when its plan with the flags is `ok`.
  if (body.arm !== undefined && (!isE2eeArmToken(body.arm) || !e2eeAllow || (!e2eeAllow.migration && !e2eeAllow.downgrade)))
    return deps.error(400, "bad_request", "arm must be 22 to 64 characters of base64url, with an e2eeAllow flag");
  const value = await deps.stub(shard).preflight(shard, body.schema, e2eeAllow, ...(typeof body.arm === "string" ? [body.arm] : []));
  const runtime = (deps.env as unknown as Record<string, unknown>).EMBER_RUNTIME_VERSION;
  return deps.json({ ok: true, value: { ...value, runtime: typeof runtime === "string" ? runtime : null, deployedVersion: deps.config.schema.manifest.version, e2eePlannerVersion: E2EE_PLANNER_VERSION } });
}

/** Largest page of `GET shards`. */
export const SHARDS_PAGE_MAX = 1000;

/**
 * `GET /api/_ember/shards?kind&cursor&limit` (level 19, #203): the shard catalog (where every shard registers; a shard
 * of a `.e2ee()` schema before its first mutation), a page at a time over every shard kind of the deployed schema (or
 * only `kind`). `next`: pass it as `cursor` (`<kind index>.<that kind's cursor>`); null at the end. What `ember
 * deploy`'s `.e2ee()` guard unions with the registry's list. `kinds=all` (level 23): every kind the catalog holds,
 * dropped ones included, by full shard name, the cursor being the last shard name (catalog §6.2). A reader that knows
 * the `buckets` layout merges the occupied buckets (catalog §6.1); a page that cannot be read answers 503
 * `directory_unavailable`, never a partial page.
 */
async function handleShards(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
  const all = url.searchParams.get("kinds");
  if (all !== null && (all !== "all" || url.searchParams.has("kind"))) return deps.error(400, "bad_request", "kinds takes only `all`, without kind");
  const only = url.searchParams.get("kind");
  const kinds = only !== null ? [only] : Object.keys(deps.config.schema.manifest.shards ?? {}).filter((k) => k !== "global").sort();
  if (only !== null && (only === "global" || !Object.hasOwn(deps.config.schema.manifest.shards ?? {}, only))) return deps.error(400, "bad_request", `unknown shard kind ${JSON.stringify(only)}`);
  const limitText = url.searchParams.get("limit");
  const limit = limitText === null ? SHARDS_PAGE_MAX : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SHARDS_PAGE_MAX) return deps.error(400, "bad_request", `limit must be 1..${SHARDS_PAGE_MAX}`);
  const cursor = url.searchParams.get("cursor");
  const lossyOk = url.searchParams.get("lossy");
  // Flag-gated with the feature: the build that ships ignores the parameter as it ignores any unknown one.
  if (lossyOk !== null && lossyOk !== "ok") return deps.error(400, "bad_request", "lossy takes only `ok`");
  // `fields=report` (level 33, catalog §6.2): each row with its last applied report.
  const fields = url.searchParams.get("fields");
  if (fields !== null && fields !== "report") return deps.error(400, "bad_request", "fields takes only `report`");
  const report = fields === "report";
  const budget = invocationBudget();
  const layout = dirLayoutOf(deps.env);
  // Only a reader that knows `buckets` asks the root for loss facts (catalog §4.4): the `global` layout has none.
  let lossy = false;
  let readAny = false;
  const read = async (range: CatalogRange, after: string | null, n: number) => {
    readAny = true;
    const page = await readCatalogPage(deps.env, layout, deps.stub(REPLICATED_SOURCE), range, { after, limit: n, budget, losses: true, ...(report ? { report: true } : {}) });
    if (page.lossy) lossy = true;
    return page;
  };
  // While lossy (§4.4): 503 `directory_lossy` unless `lossy=ok`, which marks the page; never a page that looks complete.
  const lossyRefusal = () => deps.error(503, "directory_lossy", "the shard catalog has an unacknowledged loss, so this listing may miss shards: pass lossy=ok to read it anyway (marked lossy), or see `ember shards directory status`");
  const mark = lossyOk !== null ? () => (lossy ? { lossy: true } : {}) : () => ({});
  try {
    if (all !== null) {
      // This mode's cursor is a shard name (`kind:key`); the kind-by-kind cursor (`<kind index>.<inner>`) starts with a
      // digit, so one mode's cursor handed to the other is refused, never read as a position.
      if (cursor && !/^[A-Za-z][A-Za-z0-9_]*:/.test(cursor)) return deps.error(400, "bad_request", "invalid cursor");
      const page = await read({ all: true }, cursor || null, limit);
      if (lossy && lossyOk === null) return lossyRefusal();
      return deps.json({ ok: true, shards: page.shards, next: page.next, ...mark() });
    }
    let at = 0;
    let inner: string | null = null;
    if (cursor) {
      const m = /^(\d{1,6})\.(.*)$/s.exec(cursor);
      if (!m || Number(m[1]) >= kinds.length) return deps.error(400, "bad_request", "invalid cursor");
      at = Number(m[1]);
      inner = m[2] || null;
    }
    const shards: Array<CatalogPage["shards"][number]> = [];
    while (at < kinds.length && shards.length < limit) {
      const page = await read({ kind: kinds[at]! }, inner, limit - shards.length);
      if (lossy && lossyOk === null) return lossyRefusal();
      shards.push(...page.shards);
      if (page.next) {
        // Forward progress or nothing: a cursor that does not move is an error (never a loop, never a skipped kind: the
        // `.e2ee()` deploy guard must not miss a shard), and an empty page with a new cursor ends this response there.
        if (page.next === inner) return deps.error(500, "internal", `the shard catalog did not advance past ${JSON.stringify(`${at}.${inner}`)}`);
        inner = page.next;
        if (!page.shards.length) break;
      } else {
        // Today's kind-boundary quirk, kept (catalog §6.1): a page that fills on a kind's last row still names the next kind.
        at++;
        inner = null;
      }
    }
    // A response that read no page (a schema without app kinds) still asks the root once, so an empty answer never
    // looks complete.
    if (!readAny && layout) {
      await read({ all: true }, null, 1);
      if (lossy && lossyOk === null) return lossyRefusal();
    }
    return deps.json({ ok: true, shards, next: at < kinds.length ? `${at}.${inner ?? ""}` : null, ...mark() });
  } catch (e) {
    if (e instanceof EmberError && e.code === "Unavailable") return deps.error(503, "directory_unavailable", e.message);
    throw e;
  }
}

/** `capabilities.directory` (catalog §4.1, §15 row 34): no RPC; the layout this version uses, not merely the secret's. */
export interface DirectoryCapabilities {
  layout: "global" | "buckets";
  n: number | null;
  /** The bundled directory protocol; null while this runtime does not support buckets (until slice 6b). */
  protocol: number | null;
  /** The highest generation `EMBER_DIR_GEN` carries (0 without a bump): the registry's `dir_gen` after its deploy. */
  gen: number;
  /**
   * Level 30 (slice 6a′): the generations per bucket, `need(b) = max(all, b[b] ?? 0)` (catalog §4.3), which `ack-loss`
   * checks for every bucket of a bump's scope. Absent from older runtimes (their single `gen` stands for every bucket).
   */
  gens?: { all: number; b: Record<string, number> };
  born: boolean;
  /** A hash of `EMBER_INSTANCE_ID` (the value itself is never exposed), or null without one. */
  instance: string | null;
}

function directoryCapabilities(env: EmberEnv): DirectoryCapabilities {
  const layout = dirLayoutOf(env);
  const raw = env as unknown as Record<string, unknown>;
  // `EMBER_DIR_GEN` is the JSON map of catalog §4.3 (slice 6a′; levels 23–29 read a bare integer, which no CLI wrote).
  const g = layout ? dirGenOf(env) : null;
  const all = g?.all?.[0] ?? 0;
  const b = Object.fromEntries([...(g?.b ?? new Map<number, readonly [number, number]>())].map(([k, v]) => [String(k), v[0]]));
  const gen = Math.max(all, ...Object.values(b));
  const instance = typeof raw.EMBER_INSTANCE_ID === "string" && raw.EMBER_INSTANCE_ID ? sha256Hex(`ember-instance:${raw.EMBER_INSTANCE_ID}`).slice(0, 32) : null;
  return { layout: layout ? "buckets" : "global", n: layout?.n ?? null, protocol: DIR_PROTOCOL, gen, ...(layout ? { gens: { all, b } } : {}), born: layout?.born ?? false, instance };
}

/**
 * `GET /shards/migration` (catalog §15 row 33): the layout as the directory root records it, and the legacy table's
 * highest rowid in `global:main`. A `global` environment answers `layout: "global"` (its root-only fields advisory); a
 * root that cannot be read makes `root` `unknown`, with a note (X-m1).
 */
async function handleShardsMigration(request: Request, deps: AdminDeps): Promise<Response> {
  // `POST { start | copy | open | abort | dropLegacy }` (catalog §9.1, §9.2): served since slice 6b′'s marker (II4).
  if (request.method === "POST") return handleMigrationPost(request, deps);
  if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
  let gm: LegacyStatus;
  try {
    gm = await deps.stub(REPLICATED_SOURCE).dirMigrationStatus();
  } catch (e) {
    return deps.error(503, "unavailable", `global:main could not be read: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
  }
  let root: DirRootStatus | null = null;
  try {
    const r = await (rootStub(deps.env) as unknown as { dirRootStatus(): Promise<DirAnswer<DirRootStatus>> }).dirRootStatus();
    if (r.ok) root = r;
  } catch {
    // unknown, below
  }
  // Never `global` for an environment that is bucketed (#348 N1; the #203 guard reads it): the layout secret bound (this
  // build routes app shards into buckets with it), the marker `open` wrote here, a decided root's record, or a mismatch
  // (§4.5: a bucketed root's reset that could not re-adopt its layout, whatever the secret says). With the root
  // unreadable, pending or not created yet ("none", which admin reads never decide), n and incarnation are the
  // secret's. A decided root without a record in a bucketed environment lost its layout (§4.5 m2: the first bucket
  // that remembers the older root re-adopts it): `rootLayout: false`, n and incarnation the secret's.
  const secret = dirLayoutOf(deps.env) ?? null;
  const decided = root?.root === "decided" ? root : null;
  const record = decided?.record ?? secret;
  const mismatch = root?.root === "pending" ? root.mismatch : undefined;
  const bucketed = Boolean(record || mismatch || gm.moved);
  const state: DirState | null = decided ? decided.state ?? (decided.record ? "open" : null) : null;
  return deps.json({
    ok: true,
    layout: bucketed ? "buckets" : "global",
    n: record?.n ?? null,
    incarnation: record?.incarnation ?? null,
    ...(decided && !decided.record && bucketed ? { rootLayout: false } : {}),
    root: root ? root.root : "unknown",
    dirDoId: root && root.root !== "none" ? root.dirDoId : null,
    maxRowid: gm.maxRowid,
    state,
    keepLegacy: gm.keepLegacy,
    moved: gm.moved,
    losses: root?.root === "decided" ? (root.losses ?? null) : null,
    ...(root?.root === "decided" ? { restoresLost: root.restoresLost === true } : {}),
    ...(root?.savedHalfway ? { savedHalfway: root.savedHalfway } : {}),
    ...(mismatch ? { mismatch } : {}),
    ...(root ? {} : { note: "the directory root could not be read: the layout is unknown (advisory in the global layout); retry" }),
    ...(root && dirLayoutOf(deps.env)?.born && !gm.moved && gm.maxRowid > 0 ? { note: "the layout secret says born bucketed, but global:main holds a legacy catalog: run `ember shards directory migrate`" } : {}),
  });
}

/** Buckets summed per verify call (§9.1 step 6): ≤ 32 RPCs, so a call fits Free's budget at any N. */
const VERIFY_BUCKETS = 32;

/**
 * `GET /shards/migration/verify` (catalog §9.1 step 6, §15 row 54): `side=legacy&after=<rowid>` is one page of
 * `global:main`'s `{ count, sum }` over the legacy table (`next`: the rowid to continue after, null when done);
 * `side=buckets&from=<b>` sums buckets `from..from+31` of the root's layout (`next`: the next bucket, null when done),
 * with the registrations they held while `closed`. The CLI adds the pages up (`DocSetHash` sums are additive) and
 * compares both sides. Read-only.
 */
async function handleMigrationVerify(url: URL, request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
  const side = url.searchParams.get("side");
  const at = Number(url.searchParams.get(side === "legacy" ? "after" : "from") ?? "0");
  if ((side !== "legacy" && side !== "buckets") || !Number.isSafeInteger(at) || at < 0) return deps.error(400, "bad_request", "verify takes side=legacy&after=<rowid> or side=buckets&from=<bucket>");
  try {
    if (side === "legacy") {
      const r = await deps.stub(REPLICATED_SOURCE).dirVerifyLegacy({ after: at });
      return r.ok ? deps.json(r) : deps.error(r.code === "bad_request" ? 400 : 503, r.code, r.message);
    }
    const st = await (rootStub(deps.env) as unknown as { dirRootStatus(): Promise<DirAnswer<DirRootStatus>> }).dirRootStatus();
    if (!st.ok) return deps.error(503, "directory_unavailable", `the directory root could not be read: ${st.code} (${st.reason}) ${st.message}; retry`);
    if (st.root !== "decided" || !st.record) return deps.error(409, "not_adopted", "the directory root holds no layout: run start first");
    const n = st.record.n;
    // The root's occupancy, once per page: every group a bucket holds must be in it, or the reader would skip the bucket (#351 m1).
    const occ = await (rootStub(deps.env) as unknown as { dirOccupancy(a: unknown): Promise<DirOccupancyAnswer> }).dirOccupancy({ p: DIR_PROTOCOL, record: st.record, ns: "shards" });
    if (!occ.ok) return deps.error(503, "directory_unavailable", `the directory root's occupancy could not be read: ${occ.code} (${occ.reason}) ${occ.message}; retry`);
    const occupied = new Set(occ.buckets.map(([, grp, b]) => `${b}\u0000${grp}`));
    let count = 0;
    let held = 0;
    let sum = 0n;
    const unoccupied: string[] = [];
    const end = Math.min(n, at + VERIFY_BUCKETS);
    for (let b = at; b < end; b++) {
      const r = await (dirStub(deps.env, b) as unknown as { dirSum(b: number): Promise<DirAnswer<DirSum>> }).dirSum(b);
      if (!r.ok) return deps.error(503, "directory_unavailable", `bucket ${b}: ${r.code} (${r.reason}) ${r.message}`);
      count += r.count;
      held += r.held;
      sum = (sum + BigInt(`0x${r.sum}`)) % (1n << 128n);
      for (const k of r.kinds) if (!occupied.has(`${b}\u0000${k}`)) unoccupied.push(`${k}@${b}`);
    }
    return deps.json({ ok: true, count, sum: sum.toString(16).padStart(32, "0"), held, unoccupied, next: end < n ? end : null, dirDoId: st.dirDoId, state: st.state });
  } catch (e) {
    return deps.error(503, "directory_unavailable", `the verify could not read the ${side === "legacy" ? "legacy table" : "buckets"}: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
  }
}

/** The HTTP status of a migration call's refusal code. */
const MIGRATION_STATUS: Record<string, number> = { bad_request: 400, directory_busy: 409, rowid_moved: 409, not_deployed: 409, directory_open: 409 };

/**
 * `POST /shards/migration`: `{ start: true, n, incarnation }` (§9.1 step 3: the lossy decision and the root's adoption
 * in state `closed`), `{ copy: true, n, incarnation, after, end?, done? }` (step 5: one call of the CLI-driven copy),
 * `{ open: true, incarnation, maxRowid, keepLegacy? }` (step 7), `{ abort: true, incarnation, n, from? }` ("Abort" steps 2–3) or
 * `{ dropLegacy: true }` (§9.2).
 */
async function handleMigrationPost(request: Request, deps: AdminDeps): Promise<Response> {
  const usage = "body must be { start: true, n, incarnation }, { copy: true, n, incarnation, after, end?, done? }, { open: true, incarnation, maxRowid, keepLegacy? }, { abort: true, incarnation, n, from? } or { dropLegacy: true }";
  const text = await readLimitedText(request, 4096);
  type Body = { start?: unknown; copy?: unknown; open?: unknown; abort?: unknown; dropLegacy?: unknown; from?: unknown; n?: unknown; incarnation?: unknown; after?: unknown; end?: unknown; done?: unknown; maxRowid?: unknown; keepLegacy?: unknown; cli?: unknown };
  let b: Body | null = null;
  try {
    b = text === null ? null : (parse(text) as Body | null);
  } catch {
    // b stays null
  }
  const ops = b ? [b.start, b.copy, b.open, b.abort, b.dropLegacy].filter((x) => x === true).length : 0;
  if (!b || ops !== 1) return deps.error(400, "bad_request", usage);
  if (b.open === true || b.abort === true || b.dropLegacy === true) {
    if (b.open === true && (typeof b.incarnation !== "string" || !Number.isSafeInteger(b.maxRowid) || (b.keepLegacy !== undefined && typeof b.keepLegacy !== "boolean"))) return deps.error(400, "bad_request", usage);
    if (b.abort === true && (typeof b.incarnation !== "string" || !Number.isSafeInteger(b.n) || (b.from !== undefined && !Number.isSafeInteger(b.from)))) return deps.error(400, "bad_request", usage);
    if (b.open === true && !migrateCliOk(b.cli)) return deps.error(409, "cli_too_old", MIGRATE_CLI_MESSAGE);
    const gm = deps.stub(REPLICATED_SOURCE);
    const what = b.open === true ? "open" : b.abort === true ? "abort" : "drop the legacy table";
    let r: OpenAnswer | Awaited<ReturnType<LegacyCatalog["abort"]>> | ReturnType<LegacyCatalog["dropLegacy"]>;
    try {
      if (b.open === true) r = await gm.dirMigrateOpen({ incarnation: b.incarnation as string, maxRowid: b.maxRowid as number, ...(b.keepLegacy === true ? { keepLegacy: true } : {}) });
      else if (b.abort === true) r = await gm.dirMigrateAbort({ incarnation: b.incarnation as string, n: b.n as number, ...(b.from !== undefined ? { from: b.from as number } : {}) });
      else r = await gm.dirDropLegacy();
    } catch (e) {
      return deps.error(503, "directory_unavailable", `global:main could not ${what}: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
    }
    if (!r.ok) return deps.error(MIGRATION_STATUS[r.code] ?? 503, r.code, r.message);
    return deps.json(r);
  }
  const int = (v: unknown) => v === undefined || Number.isSafeInteger(v);
  if (!Number.isSafeInteger(b.n) || typeof b.incarnation !== "string") return deps.error(400, "bad_request", usage);
  if (b.copy === true && !(Number.isSafeInteger(b.after) && int(b.end) && int(b.done))) return deps.error(400, "bad_request", usage);
  if (b.start === true && !migrateCliOk(b.cli)) return deps.error(409, "cli_too_old", MIGRATE_CLI_MESSAGE);
  const gm = deps.stub(REPLICATED_SOURCE);
  let r: StartAnswer | CopyAnswer;
  try {
    if (b.start === true) r = await gm.dirStart({ n: b.n as number, incarnation: b.incarnation });
    else {
      const a: CopyArgs = { n: b.n as number, incarnation: b.incarnation, after: b.after as number, ...(b.end !== undefined ? { end: b.end as number } : {}), ...(b.done !== undefined ? { done: b.done as number } : {}) };
      r = await gm.dirCopy(a);
    }
  } catch (e) {
    return deps.error(503, "directory_unavailable", `global:main could not ${b.start === true ? "start the migration" : "copy"}: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
  }
  if (!r.ok) return deps.error(r.code === "bad_request" ? 400 : r.code === "directory_busy" ? 409 : 503, r.code, r.message);
  return deps.json(r);
}

/**
 * `migrate`'s `start` and `open` carry `cli`, the admin API level the CLI was built for (review B on #379, nm4): a CLI
 * from before slice 6b′ (level 32) sends none, and would miss a root reset's lossy finish (H8) and the mismatch's
 * refusal, so this runtime refuses it before anything starts or opens (409 `cli_too_old`). `copy` and `abort` stay
 * open to it: an older CLI can still abort the run it holds.
 */
const MIGRATE_CLI_MIN = 32;
const MIGRATE_CLI_MESSAGE = `this runtime's shard catalog migration needs an ember CLI from admin API level ${MIGRATE_CLI_MIN} on (@freecorps/ember-cli with slice 6b′): an older one would miss a root reset's lossy finish and the mismatch's refusal; upgrade the CLI and run migrate again (an older CLI can still --abort)`;
const migrateCliOk = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= MIGRATE_CLI_MIN;

/** The HTTP status of a loss call's refusal reason (§4.4). */
const LOSS_STATUS: Record<string, [number, string]> = {
  bad_request: [400, "bad_request"],
  "not-adopted": [409, "not_adopted"],
  loss_conflict: [409, "loss_conflict"],
  loss_newer: [409, "loss_newer"],
  registry_allocates: [409, "registry_allocates"],
  pending: [503, "directory_pending"],
  mismatch: [409, "directory_mismatch"],
};

/**
 * `POST /shards/losses` (catalog §4.4, §15 row 36, slice 5a′; no fence, D-53): `{ record: { loss?, cause, kind, scope,
 * gen?, at?, deployedAt? } }` mirrors a loss into the directory root (the registry's number; without `EMBER_REGISTRY`
 * the root allocates it), `{ ack: { loss, fast? } }` an acknowledgement (the registry's, re-sent with its stored
 * `ack_fast`; without the registry, the root's own compare-and-set). Answers `{ loss?, since, acked }`.
 */
async function handleShardsLosses(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const usage = "body must be { record: { loss?, cause, kind, scope, gen?, at?, deployedAt? } } or { ack: { loss, fast? } }";
  const text = await readLimitedText(request, 4096);
  let b: unknown = null;
  try {
    b = text === null ? null : parse(text);
  } catch {
    // b stays null
  }
  const keys = b && typeof b === "object" && !Array.isArray(b) ? Object.keys(b) : [];
  if (keys.length !== 1 || (keys[0] !== "record" && keys[0] !== "ack") || typeof (b as Record<string, unknown>)[keys[0]!] !== "object") return deps.error(400, "bad_request", usage);
  let r: DirAnswer<{ loss?: number; since: number; acked: number }>;
  try {
    r = await (rootStub(deps.env) as unknown as { dirLosses(a: DirLossesArgs): Promise<typeof r> }).dirLosses(b as DirLossesArgs);
  } catch (e) {
    return deps.error(503, "directory_unavailable", `the directory root could not record it: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
  }
  if (r.ok) return deps.json(r);
  const [status, code] = LOSS_STATUS[r.reason] ?? [503, "directory_unavailable"];
  return deps.error(status, code, r.message);
}

/** Buckets read per `GET /shards/buckets` call (catalog §6.2): ≤ 64 bucket RPCs plus the root's status. */
const BUCKETS_PAGE_MAX = 64;

/**
 * `GET /shards/buckets?from=&limit=&t0=` (catalog §6.2, §15 row 37, slice 6a′): buckets `from..from+limit-1` of the
 * root's layout, each with its counts and per-generation shed records (`next`: the next bucket, null when done). Not
 * read-only (DD9, EE9): each bucket is told the unacknowledged `bump:` generations whose scope holds it (from the
 * root's losses), and starts the watch of one it holds no row for; `t0` (ms, `ack-loss`'s holding period start) also
 * restarts a stopped watch that started before it. A bucket that cannot be read answers `error` in its slot.
 */
async function handleShardsBuckets(url: URL, request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
  const num = (k: string, d: number) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : d);
  const from = num("from", 0);
  const limit = num("limit", BUCKETS_PAGE_MAX);
  const t0 = url.searchParams.has("t0") ? Number(url.searchParams.get("t0")) : null;
  const check = url.searchParams.get("check");
  if (![from, limit].every((x) => Number.isSafeInteger(x) && x >= 0) || limit < 1 || (t0 !== null && !(Number.isSafeInteger(t0) && t0 >= 0)) || (check !== null && (check !== "occupancy" || t0 !== null))) {
    return deps.error(400, "bad_request", `buckets takes from=<bucket>, limit=1..${BUCKETS_PAGE_MAX} and t0=<ms>, or check=occupancy with from and limit`);
  }
  let st: DirAnswer<DirRootStatus>;
  try {
    st = await (rootStub(deps.env) as unknown as { dirRootStatus(): Promise<DirAnswer<DirRootStatus>> }).dirRootStatus();
  } catch (e) {
    return deps.error(503, "directory_unavailable", `the directory root could not be read: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
  }
  if (!st.ok) return deps.error(503, "directory_unavailable", `the directory root could not be read: ${st.code} (${st.reason}) ${st.message}; retry`);
  if (st.root === "pending" && st.mismatch) return deps.error(409, "directory_mismatch", st.mismatch);
  if (st.root === "pending") return deps.error(503, "directory_pending", "the directory root's boot check has not decided yet; retry");
  if (st.root !== "decided" || !st.record) return deps.error(409, "not_adopted", "the directory root holds no buckets layout");
  const n = st.record.n;
  const end = Math.min(n, from + Math.min(limit, BUCKETS_PAGE_MAX));
  if (url.searchParams.get("check") === "occupancy") return occupancyCheck(from, end, n, deps);
  const losses = st.losses ?? null;
  // The unacknowledged bumps (§4.4): their generation and scope.
  const acked = losses?.acked ?? 0;
  const bumps = (losses?.rows ?? []).filter((r) => r.cause.startsWith("bump:") && r.loss > acked && r.gen !== null).map((r) => ({ gen: r.gen!, scope: r.scope === "all" ? null : new Set(r.scope.split(",").map(Number)) }));
  const buckets: Array<DirBucketStatus | { b: number; error: string }> = [];
  for (let b = from; b < end; b++) {
    const gens = bumps.filter((x) => x.scope === null || x.scope.has(b)).map((x) => x.gen);
    try {
      const r = await (dirStub(deps.env, b) as unknown as { dirBucketStatus(a: unknown): Promise<DirAnswer<{ status: DirBucketStatus }>> }).dirBucketStatus({ b, gens, t0 });
      buckets.push(r.ok ? r.status : { b, error: `${r.code} (${r.reason}) ${r.message}` });
    } catch (e) {
      buckets.push({ b, error: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  }
  return deps.json({ ok: true, n, buckets, next: end < n ? end : null });
}

/**
 * `GET /shards/buckets?check=occupancy&from=&limit=` (catalog §4.5 "Cross-check on admin paths", V1, §15 row 38; level
 * 32): `dirKinds(b)` of buckets `from..end-1`, then one root call that returns every pair the root's occupancy lacks
 * and inserts it (insert-only). Any `missing` pair, or a bucket that could not be read (`errors`), makes the caller's
 * run not complete; a re-run after the repair can be complete. ≤ 64 bucket RPCs and 1 root RPC per call.
 */
async function occupancyCheck(from: number, end: number, n: number, deps: AdminDeps): Promise<Response> {
  const items: Array<{ b: number; pairs: Array<[string, string]> }> = [];
  const errors: Array<{ b: number; error: string }> = [];
  for (let b = from; b < end; b++) {
    try {
      const r = await (dirStub(deps.env, b) as unknown as { dirKinds(b: number): Promise<DirAnswer<{ pairs: Array<[string, string]> }>> }).dirKinds(b);
      if (r.ok) items.push({ b, pairs: r.pairs });
      else errors.push({ b, error: `${r.code} (${r.reason}) ${r.message}` });
    } catch (e) {
      errors.push({ b, error: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  }
  let missing: Array<[string, string, number]> = [];
  if (items.some((x) => x.pairs.length > 0)) {
    let r: DirAnswer<{ missing: Array<[string, string, number]> }>;
    try {
      r = await (rootStub(deps.env) as unknown as { dirCheckOccupancy(items: unknown): Promise<typeof r> }).dirCheckOccupancy(items.filter((x) => x.pairs.length > 0));
    } catch (e) {
      return deps.error(503, "directory_unavailable", `the directory root could not be cross-checked: ${String((e as Error)?.message ?? e).slice(0, 300)}; retry`);
    }
    if (!r.ok) {
      // A mismatch (§4.5) lasts until an operator corrects the secret or the registry: 409, never "retry" (Mira on #379).
      if (r.reason === "mismatch") return deps.error(409, "directory_mismatch", r.message);
      if (r.reason === "pending") return deps.error(503, "directory_pending", r.message);
      return deps.error(503, "directory_unavailable", `the directory root could not be cross-checked: ${r.code} (${r.reason}) ${r.message}; retry`);
    }
    missing = r.missing;
  }
  return deps.json({ ok: true, n, check: "occupancy", missing, errors, next: end < n ? end : null });
}

/**
 * N Auth shards (#217 c6c, level 38): a key operation a shard failed (`@freecorps/ember-auth`'s `AuthRemoteUnavailable`
 * with its `missingShards`) is a 503 `auth_shards_missing` naming the shards, with the lines of the ones that answered
 * (an emergency's: what they deleted); null for any other error.
 */
export function authShardsMissing(e: unknown, json: (body: unknown, status: number) => Response): Response | null {
  const x = e as { code?: unknown; message?: unknown; missingShards?: unknown; shards?: unknown };
  if (x?.code !== "AuthRemoteUnavailable" || !Array.isArray(x.missingShards)) return null;
  const res = json({ ok: false, error: { code: "auth_shards_missing", message: String(x.message) }, missingShards: x.missingShards, shards: Array.isArray(x.shards) ? x.shards : [] }, 503);
  res.headers.set("retry-after", "1");
  return res;
}

/** The `no_local_auth` message: with remote auth it names where users, sessions and keys live. */
/**
 * `POST keys/rotate-emergency` (`ember keys rotate --jwt --emergency`, #217 b4, docs/design/auth-refresh.md §4.3): the
 * body is `{ emergency: true }` and nothing else. Never degrades silently to a plain rotation: an answer without
 * `emergency: true` (an older auth package ignores the option; a newer one throws when its Auth DO did not confirm) is
 * a 502, which tells the operator the old keys may still be published.
 */
async function rotateEmergencyEndpoint(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method === "GET") return currentJwksEndpoint(deps);
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST (GET: the Auth DO's current keys)");
  const auth = deps.config.auth;
  if (!auth?.rotateKeys || auth.remote) return deps.error(404, "no_local_auth", noLocalAuth(deps.config, "nothing to rotate"));
  const text = await readLimitedText(request, 1024);
  let body: unknown = null;
  try {
    body = text === null ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  // `shards: true` (level 38, #217 c6c, M-2 on #419): the caller handles a failure naming the Auth shards that did not
  // rotate. At N Auth shards the auth package refuses an emergency without it (`cli_outdated`, below), before any change.
  const shards = (body as { shards?: unknown } | null)?.shards === true;
  if (typeof body !== "object" || body === null || Array.isArray(body) || (body as { emergency?: unknown }).emergency !== true || Object.keys(body).length !== (shards ? 2 : 1)) {
    return deps.error(400, "bad_request", "the body must be { emergency: true } or { emergency: true, shards: true }");
  }
  const unconfirmed = (why: string) =>
    deps.error(502, "emergency_unconfirmed", `the emergency rotation was not confirmed (${why}): at most a plain rotation ran and the old keys may still be published; update @freecorps/ember-auth and redeploy`);
  let r: Awaited<ReturnType<NonNullable<EmberConfig["auth"]>["rotateKeys"] & {}>>;
  try {
    // Called on the hook (never detached): an implementation may read `this`.
    r = await auth.rotateKeys(deps.env, shards ? { emergency: true, shards: true } : { emergency: true });
  } catch (e) {
    // `@freecorps/ember-auth`'s `EmergencyUnconfirmed` (its `code`, never its message).
    if ((e as { code?: unknown }).code === "emergency_unconfirmed") return unconfirmed("the Auth DO answered without emergency: true");
    // A 400, which a CLI before level 38 reads as "nothing changed" (it was refused before any shard was asked).
    if ((e as { code?: unknown }).code === "cli_outdated") {
      return deps.error(400, "cli_outdated", "at N Auth shards an emergency rotation needs an ember CLI that handles a shard that did not rotate: update @freecorps/ember-cli; nothing was changed");
    }
    const missing = authShardsMissing(e, deps.json);
    if (missing) return missing;
    return deps.json({ ok: false, error: { code: (e as { code?: string }).code ?? "AuthError", message: (e as Error).message } }, 500);
  }
  if (r.emergency !== true || !Array.isArray(r.deletedKids)) return unconfirmed("this @freecorps/ember-auth ignores the option");
  return deps.json({
    ok: true,
    emergency: true,
    deletedKids: r.deletedKids,
    ...(typeof r.grantKid === "string" ? { grantKid: r.grantKid } : {}),
    kids: r.keys.map((k) => k.kid),
    keys: r.keys,
    ...(typeof r.wrappedUnder === "number" ? { wrappedUnder: r.wrappedUnder } : {}),
    ...(r.order === "newest-first" ? { order: "newest-first" } : {}),
    ...(Array.isArray(r.shards) ? { shards: r.shards } : {}),
  });
}

/**
 * `GET /api/_ember/keys/rotate-emergency` (same feature, `keys/rotate-emergency`): the Auth DO's current public JWKS
 * (`EmberAuthHook.jwks`), the source `ember keys rotate --jwt --emergency --resume` rewrites `EMBER_AUTH_JWKS` from.
 * Authenticated and `no-store`: never the public `/api/auth/jwks`, which an isolate answers from its copy and a cache
 * in front may keep for its `max-age`.
 */
async function currentJwksEndpoint(deps: AdminDeps): Promise<Response> {
  const auth = deps.config.auth;
  if (!auth || auth.remote || (!auth.rotateKeys && !auth.jwks)) return deps.error(404, "no_local_auth", noLocalAuth(deps.config, "no keys here"));
  if (!auth.jwks) return deps.error(501, "jwks_read_unsupported", "this @freecorps/ember-auth cannot read the Auth DO's current keys: update it and redeploy");
  let set: Awaited<ReturnType<NonNullable<EmberConfig["auth"]>["jwks"] & {}>>;
  try {
    // Called on the hook (never detached): an implementation may read `this`.
    set = await auth.jwks(deps.env);
  } catch (e) {
    const missing = authShardsMissing(e, deps.json);
    if (missing) return missing;
    return deps.json({ ok: false, error: { code: (e as { code?: string }).code ?? "AuthError", message: (e as Error).message } }, 500);
  }
  const res = deps.json({ ok: true, keys: set.keys, ...(set.order === "newest-first" ? { order: "newest-first" } : {}), ...(Array.isArray(set.shards) ? { shards: set.shards } : {}) });
  res.headers.set("cache-control", "no-store");
  return res;
}

export function noLocalAuth(config: EmberConfig, what: string): string {
  const from = config.auth?.remote?.from;
  return from
    ? `auth is handled by ${from}: users, sessions, revocation and key rotation live there (remote auth, no local Auth DO)`
    : `this deployment has no local Auth DO (no auth configured): ${what}`;
}

/**
 * `POST auth/revoke-sockets {match, shards, forMs?, close?}`: `Shard.revokeSockets` on each shard, with or without a
 * local Auth DO. With remote auth this is what the origin's session-end hook calls (sign-out, revoked session): the
 * identity's live sockets stop now instead of when its JWT expires, and its older tokens are refused for `forMs`.
 */
async function revokeSocketsEndpoint(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const b = await jsonBody(request);
  const usage = "body must be { match: { subject } | { claim, value }, shards: string[] (1-50), forMs?, close? }";
  if (!b || revokeMatchError(b.match)) return deps.error(400, "bad_request", usage);
  const shards = Array.isArray(b.shards) ? b.shards : [];
  if (!shards.length || shards.length > 50) return deps.error(400, "bad_request", usage);
  const bad = shards.find((s) => typeof s !== "string" || !deps.validShard(s));
  if (bad !== undefined) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(bad)}`);
  if (b.forMs !== undefined && (typeof b.forMs !== "number" || !Number.isFinite(b.forMs) || b.forMs < 0)) return deps.error(400, "bad_request", "forMs must be a number of milliseconds >= 0");
  if (b.close !== undefined && typeof b.close !== "boolean") return deps.error(400, "bad_request", "close must be a boolean");
  const m = b.match as Record<string, unknown>;
  const match: RevokeMatch = "subject" in m ? { subject: m.subject as string } : { claim: m.claim as string, value: m.value as string | number };
  const opts = { ...(b.forMs !== undefined ? { forMs: b.forMs as number } : {}), ...(b.close !== undefined ? { close: b.close as boolean } : {}) };
  let sockets = 0;
  const failed: string[] = [];
  const unique = [...new Set(shards as string[])];
  for (const s of unique) {
    try {
      sockets += (await deps.revokeSockets(s, match, opts)).sockets;
    } catch {
      failed.push(s);
    }
  }
  // No shard reached: a hook acting on the status alone must not believe the sockets were cut.
  if (unique.length && failed.length === unique.length) return deps.error(502, "unreachable", `no shard answered revoke-sockets: ${failed.join(", ")}`);
  return deps.json({ ok: true, value: { sockets, shards: unique.length, ...(failed.length ? { failed } : {}) } });
}

/**
 * `POST auth/events/skip { userId, kind, appShard? }` (#217 c5c, §5.2; `kind: "session"`: #235, auth-commands.md §9.3): the
 * last resort for a subscriber that keeps throwing. Each app shard skips only a user it reports stuck.
 */
async function eventsSkipEndpoint(request: Request, deps: AdminDeps): Promise<Response> {
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const b = await jsonBody(request);
  if (!b || typeof b.userId !== "string" || !b.userId || (b.appShard !== undefined && typeof b.appShard !== "string") || (b.force !== undefined && typeof b.force !== "boolean")) return deps.error(400, "bad_request", 'body must be { userId, kind: "profile" | "session", appShard?, force? }');
  if (b.kind !== "profile" && b.kind !== "session") return deps.error(400, "bad_kind", `kind ${JSON.stringify(b.kind)}: "profile" or "session"`);
  const session = b.kind === "session";
  const sync = session ? deps.config.auth?.sessionEvents : deps.config.auth?.appSync;
  if (!sync && session) return deps.error(404, "no_session_events", "the app subscribes to no session events (ember.replicate.events in auth.config.ts): nothing to skip");
  if (!sync) return deps.error(404, "no_app_sync", "profile rows reach an app shard's inbox only with N Auth shards: nothing to skip");
  if (b.appShard !== undefined && !deps.validShard(b.appShard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b.appShard)}`);
  const userId = b.userId;
  let shards: string[];
  try {
    shards = b.appShard !== undefined ? [b.appShard] : await sync.targets(deps.env, userId);
  } catch (e) {
    return deps.error(502, "unreachable", `the user's Auth shard did not answer its targets: ${e instanceof Error ? e.message : String(e)}`);
  }
  const results: Array<{ shard: string; error?: string } & Partial<Record<string, unknown>>> = [];
  for (const shard of shards) {
    try {
      // A stuck delete is skipped only with `force` (review A m2): the app keeps the deleted user's data.
      const stub = deps.stub(shard);
      results.push({ shard, ...(await (session ? stub.authSessionSkip(shard, userId, b.force === true) : stub.authInboxSkip(shard, userId, b.force === true))) });
    } catch (e) {
      results.push({ shard, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return deps.json({ ok: true, value: { userId, kind: b.kind, shards: results } });
}

/** `POST auth/revoke`'s catalog lookups (catalog §7.2): the layout this Worker knows, read as `GET shards` reads it. */
function revokeCatalog(deps: AdminDeps): RevokeCatalog {
  const layout = dirLayoutOf(deps.env);
  return {
    layout,
    async legacy(shards) {
      const r = await (deps.stub(REPLICATED_SOURCE) as unknown as { legacyHas(s: string[]): Promise<{ shards: string[] } | { moved: true }> }).legacyHas(shards);
      return "moved" in r ? "moved" : r.shards;
    },
    async bucket(b, shard) {
      const r = await (dirStub(deps.env, b) as unknown as { dirGet(a: { b: number; shard: string }): Promise<DirAnswer<{ row: unknown }>> }).dirGet({ b, shard });
      if (!r.ok) throw new Error(`bucket ${b} refused dirGet: ${r.code} (${r.reason})`);
      return r.row !== null;
    },
    async occupancy(grp) {
      const occ = await (rootStub(deps.env) as unknown as { dirOccupancy(a: unknown): Promise<DirOccupancyAnswer> }).dirOccupancy({ p: DIR_PROTOCOL, record: { layout: "buckets", n: layout!.n, incarnation: layout!.incarnation }, ns: "shards", grp, losses: true });
      if (!occ.ok) throw new Error(`the directory root refused: ${occ.code} (${occ.reason})`);
      return { lossy: occ.lossy === true, buckets: new Set(occ.buckets.filter(([, g]) => g === grp).map(([, , b]) => b)) };
    },
  };
}

/** The operator's view of a shard's due indexes (due-indexes.md §10): list them, page through the parked rows, retry those. */
async function dueEndpoint(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const op = url.pathname.slice("/api/_ember/due".length);
  const post = op === "/retry";
  if (request.method !== (post ? "POST" : "GET")) return deps.error(405, "method_not_allowed", `use ${post ? "POST" : "GET"}`);
  const b = post ? await jsonBody(request) : null;
  const q = url.searchParams;
  const field = (k: string): string => (post ? (typeof b?.[k] === "string" ? (b[k] as string) : "") : (q.get(k) ?? ""));
  const shard = field("shard");
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
  const reply = <T>(r: FileResult<T>) => (r.ok ? deps.json({ ok: true, value: r.value }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, statusOf(r.code)));
  if (op === "") return reply(await deps.stub(shard).dueList(shard));
  const table = field("table");
  const index = field("index");
  if (!table || !index) return deps.error(400, "bad_request", "table and index: the due index, as GET due lists it");
  if (!post) {
    const limit = q.get("limit") === null ? 100 : Number(q.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > DUE_PARKED_PAGE) return deps.error(400, "bad_request", `limit must be an integer in 1..${DUE_PARKED_PAGE}`);
    return reply(await deps.stub(shard).dueParked(shard, { table, index, cursor: q.get("cursor") || null, limit }));
  }
  // `ids` left out means every parked row, so a malformed one is refused, never read as absent.
  const ids = b?.ids;
  if (ids !== undefined && !(Array.isArray(ids) && ids.length > 0 && ids.length <= DUE_PARKED_PAGE && ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200))) {
    return deps.error(400, "bad_request", `ids: 1 to ${DUE_PARKED_PAGE} row ids (leave it out for every parked row)`);
  }
  return reply(await deps.stub(shard).dueRetry(shard, { table, index, ids: (ids as string[] | undefined) ?? null }));
}

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = parse(await request.text());
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Schedules (jobs, crons) and files. */
async function handleOps(request: Request, url: URL, deps: AdminDeps, reply: (r: AdminOutcome) => Response): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/api/_ember/jobs/run" || p === "/api/_ember/jobs/cancel") {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    if (!b) return deps.error(400, "bad_request", "body must be a JSON object");
    const shard = typeof b.shard === "string" ? b.shard : "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b.shard)}`);
    if (p.endsWith("/cancel")) {
      if (typeof b.id !== "string" || !b.id) return deps.error(400, "bad_request", "id: the job id");
      return reply(await deps.stub(shard).mutation(shard, `${ADMIN_MODULE}:jobCancel`, { id: b.id }, null, true));
    }
    const name = typeof b.fn === "string" ? b.fn : "";
    const info = functionListing(deps.config).find((f) => f.name === name);
    if (!info || info.type === "query") return deps.error(404, "FunctionNotFound", `${JSON.stringify(name)} is not a mutation or action of this app`);
    return reply(await deps.stub(shard).mutation(shard, `${ADMIN_MODULE}:jobRun`, { fn: name, args: b.args ?? {} }, null, true));
  }
  if (p === "/api/_ember/due/arm") {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    if (!b) return deps.error(400, "bad_request", "body must be a JSON object { shard }");
    const shard = typeof b.shard === "string" ? b.shard : "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b.shard)}`);
    return Response.json({ ok: true, shard, ...(await deps.stub(shard).dueArm(shard)) });
  }
  if (["", "/verify", "/restore", "/erase"].some((x) => p === `/api/_ember/cold${x}`)) return coldEndpoint(p.slice("/api/_ember/cold".length), request, url, deps);
  if (p === "/api/_ember/storage/upgrade") {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    const { action, tables } = b ?? {};
    if (action !== "plan" && action !== "start" && action !== "stop") return deps.error(400, "bad_request", 'body must be a JSON object { shard, action: "plan" | "start" | "stop", tables? }');
    const shard = typeof b?.shard === "string" ? b.shard : "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b?.shard)}`);
    // Left out it means every table, so a malformed one is refused, never read as absent.
    if (tables !== undefined && !(Array.isArray(tables) && tables.length > 0 && tables.every((t) => typeof t === "string"))) return deps.error(400, "bad_request", "tables: names of tables (leave it out for every table)");
    const r = await deps.stub(shard).storageUpgrade(shard, { action, tables: (tables as string[] | undefined) ?? null });
    return r.ok ? deps.json({ ok: true, value: r.value }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, statusOf(r.code));
  }
  if (p === "/api/_ember/due" || p === "/api/_ember/due/parked" || p === "/api/_ember/due/retry") return dueEndpoint(request, url, deps);
  if (p === "/api/_ember/crons/run") {
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    if (!b || typeof b.name !== "string" || !b.name) return deps.error(400, "bad_request", "body must be { name } (the cron's name)");
    const cron = resolvedCrons(deps.config).find((c) => c.name === b.name);
    if (!cron) return deps.error(404, "not_found", `no cron ${JSON.stringify(b.name)}`);
    // The same job the System DO would dispatch at its time, scheduled now on its shard.
    return reply(await deps.stub(cron.shard).mutation(cron.shard, `${ADMIN_MODULE}:jobRun`, { fn: cron.fn, args: cron.args ?? {} }, null, true));
  }
  if (p === "/api/_ember/blobs" || p === "/api/_ember/blobs/body") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const shard = url.searchParams.get("shard") ?? "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    const stub = deps.stub(shard);
    if (p.endsWith("/blobs")) {
      const r = await stub.blobUsage(shard);
      return r.ok ? deps.json({ ok: true, ...r.value }) : deps.error(statusOf(r.code), r.code, r.message);
    }
    const bucket = deps.bucket?.() ?? null;
    if (!bucket) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    const id = url.searchParams.get("id") ?? "";
    const row = await stub.blobRead(shard, id);
    // (An object that is not there: a copy, or an import, moved the body since.)
    const bytes = row && (row.bytes ?? (await readBody(bucket, stub, shard, id, row.key)));
    if (!bytes) return deps.error(404, "not_found", `${shard} has no body ${JSON.stringify(id)}`);
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: { ...blobHeaders({ id, text: false, name: "" }), "cache-control": "no-store", "x-ember-content-type": row.text ? "text/plain" : "application/octet-stream" },
    });
  }
  if (p === "/api/_ember/files/orphans") {
    // `{ cursor?, limit?, graceMs?, delete? }` → one page of the bucket (contracts.md "Files", orphan sweep).
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    if (!b) return deps.error(400, "bad_request", "body must be a JSON object");
    if (b.cursor !== undefined && b.cursor !== null && typeof b.cursor !== "string") return deps.error(400, "bad_request", "cursor must be a string");
    if (b.limit !== undefined && (!Number.isInteger(b.limit) || (b.limit as number) < 1 || (b.limit as number) > ORPHAN_PAGE_MAX)) return deps.error(400, "bad_request", `limit must be an integer in 1..${ORPHAN_PAGE_MAX}`);
    if (b.graceMs !== undefined && (!Number.isSafeInteger(b.graceMs) || (b.graceMs as number) < 0)) return deps.error(400, "bad_request", "graceMs must be a non-negative integer");
    if (b.delete !== undefined && typeof b.delete !== "boolean") return deps.error(400, "bad_request", "delete must be a boolean");
    const page = deps.orphans?.({
      ...(typeof b.cursor === "string" ? { cursor: b.cursor } : {}),
      ...(b.limit !== undefined ? { limit: b.limit as number } : {}),
      ...(b.graceMs !== undefined ? { graceMs: b.graceMs as number } : {}),
      delete: b.delete === true,
    });
    if (!page) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    return deps.json({ ok: true, value: await page });
  }
  if (p === "/api/_ember/files/orphans/delete") {
    // `{ keys: [...], graceMs? }`: the orphans an admin picked from a listing. Each key is checked again (files.ts).
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    const keys = Array.isArray(b?.keys) ? (b!.keys as unknown[]) : null;
    if (!keys || !keys.length || keys.length > ORPHAN_DELETE_MAX || !keys.every((k): k is string => typeof k === "string" && k.length > 0 && k.length <= 512)) return deps.error(400, "bad_request", `body must be { keys: [1..${ORPHAN_DELETE_MAX} object keys], graceMs? }`);
    if (b!.graceMs !== undefined && (!Number.isSafeInteger(b!.graceMs) || (b!.graceMs as number) < 0)) return deps.error(400, "bad_request", "graceMs must be a non-negative integer");
    const done = deps.deleteOrphans?.(keys, b!.graceMs !== undefined ? { graceMs: b!.graceMs as number } : {});
    if (!done) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    return deps.json({ ok: true, value: await done });
  }
  if (p === "/api/_ember/files/stuck" || p === "/api/_ember/files/stuck/delete") {
    // `GET ?shard&cursor&limit&graceMs`: a page of `_files` rows stuck short of `ready`; `POST { shard, ids, graceMs? }`:
    // queue the unreferenced ones for the shard's GC (re-checked in the shard's transaction).
    const list = p.endsWith("/stuck");
    if (request.method !== (list ? "GET" : "POST")) return deps.error(405, "method_not_allowed", `use ${list ? "GET" : "POST"}`);
    const b = list ? null : await jsonBody(request);
    const q = url.searchParams;
    const shard = list ? (q.get("shard") ?? "") : typeof b?.shard === "string" ? b.shard : "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    const graceRaw = list ? (q.get("graceMs") === null ? undefined : Number(q.get("graceMs"))) : b?.graceMs;
    if (graceRaw !== undefined && (!Number.isSafeInteger(graceRaw) || (graceRaw as number) < 0)) return deps.error(400, "bad_request", "graceMs must be a non-negative integer");
    const graceMs = (graceRaw as number | undefined) ?? ORPHAN_GRACE_MS;
    const stub = deps.stub(shard);
    if (list) {
      const limit = q.get("limit") === null ? undefined : Number(q.get("limit"));
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > STUCK_PAGE_MAX)) return deps.error(400, "bad_request", `limit must be an integer in 1..${STUCK_PAGE_MAX}`);
      const r = await stub.fileStuck(shard, { graceMs, ...(q.get("cursor") ? { cursor: q.get("cursor") } : {}), ...(limit !== undefined ? { limit } : {}) });
      return r.ok ? deps.json({ ok: true, value: { ...r.value, graceMs } }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, 409);
    }
    const ids = Array.isArray(b?.ids) ? (b!.ids as unknown[]) : null;
    if (!ids || !ids.length || ids.length > ORPHAN_DELETE_MAX || !ids.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)) return deps.error(400, "bad_request", `body must be { shard, ids: [1..${ORPHAN_DELETE_MAX} file ids], graceMs? }`);
    const r = await stub.fileStuckCollect(shard, ids, { graceMs });
    return r.ok ? deps.json({ ok: true, value: { ...r.value, graceMs } }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, 409);
  }
  if (p === "/api/_ember/files/content" || p === "/api/_ember/files/upload" || p === "/api/_ember/files/delete") {
    const shard = url.searchParams.get("shard") ?? "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    const storage = deps.files(shard);
    if (!storage) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    try {
      if (p.endsWith("/content")) {
        if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
        const f = await storage.get(url.searchParams.get("id") ?? "");
        if (!f) return deps.error(404, "FileNotFound", "no such ready file on this shard");
        // Never rendered by anyone: bytes as an attachment, the real type in a header the dashboard checks.
        return new Response(f.body, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment",
            "content-length": String(f.size),
            "x-ember-content-type": f.contentType ?? "",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      }
      if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
      if (p.endsWith("/delete")) {
        const id = url.searchParams.get("id") ?? "";
        // (Never one that a document names, whatever `deleteInUse` says: that is for the app's code.)
        await storage.delete(id, { inUse: "refuse" });
        return deps.json({ ok: true, value: { deleted: id } });
      }
      const declared = Number(request.headers.get("content-length") ?? "0");
      if (declared > ADMIN_UPLOAD_MAX) return deps.error(413, "too_large", `uploads through the admin endpoint are at most ${ADMIN_UPLOAD_MAX} bytes`);
      const bytes = await readLimited(request.body, ADMIN_UPLOAD_MAX);
      if (!bytes) return deps.error(413, "too_large", `uploads through the admin endpoint are at most ${ADMIN_UPLOAD_MAX} bytes`);
      const type = url.searchParams.get("contentType");
      const id = await storage.store(bytes, type ? { contentType: type } : {});
      return deps.json({ ok: true, value: { id, size: bytes.byteLength } });
    } catch (e) {
      if (isUnmarkedFailure(e)) throw e; // the Worker's `failed` answers it: 503, retry
      const code = (e as { code?: string }).code ?? "StorageError";
      return deps.json({ ok: false, error: { code, message: (e as Error).message } }, code === "FileInUse" || statusOf(code) === 409 ? 409 : code === "FileNotFound" ? 404 : 500);
    }
  }
  return null;
}

/** `ember cold`: old rows (`.retain()`) that left a shard for its archive. */
async function coldEndpoint(what: string, request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const done = (r: FileResult<unknown>) => (r.ok ? deps.json({ ok: true, value: r.value }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, r.code === "Unavailable" ? 503 : statusOf(r.code)));
  if (what !== "/restore" && what !== "/erase") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const shard = url.searchParams.get("shard") ?? "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    return done(what ? await deps.stub(shard).coldVerify(shard, Number(url.searchParams.get("after") ?? 0) || 0) : await deps.stub(shard).coldStatus(shard));
  }
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const b = await jsonBody(request);
  const shard = typeof b?.shard === "string" ? b.shard : "";
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b?.shard)}`);
  const { id, table, from, to, all, holdMs, after = 0 } = b!;
  const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  // One document, or a range with both its ends: what is left out is never taken for everything.
  const which = typeof id === "string" && id && table === undefined ? { id } : id === undefined && typeof table === "string" && table && finite(from) && finite(to) && from < to ? { table, from, to } : null;
  if (what === "/erase") {
    const whole = all === true && [id, table, from, to].every((x) => x === undefined) ? { all: true as const } : null;
    if ((all !== undefined && !whole) || !(whole ?? which) || !finite(after)) return deps.error(400, "bad_request", "body must be { shard, id }, { shard, table, from, to } or { shard, all: true }, with after: the next of the answer before");
    return done(await deps.stub(shard).coldErase(shard, { ...(whole ?? which)!, after }));
  }
  if (!which || !finite(holdMs) || holdMs < 0 || !finite(after)) return deps.error(400, "bad_request", "body must be { shard, id, holdMs } or { shard, table, from, to, holdMs }, with after: the next of the answer before");
  return done(await deps.stub(shard).coldRestore(shard, { ...which, holdMs, after }));
}

/**
 * `ember import` (contracts.md "Importing from Convex"): raw batched writes into one shard, files with their original
 * storage ids, and the verify hash. Everything here is the administrator's: no triggers, no rate limits, no limits
 * per transaction; documents are still validated against the schema.
 */
async function handleImport(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const p = url.pathname.slice("/api/_ember/import/".length);
  const done = <T>(r: ImportOutcome<T>) =>
    r.ok ? deps.json({ ok: true, value: r.value }) : deps.json({ ok: false, error: { code: r.code, message: r.message } }, r.code === "ValidationError" || r.code === "ImportNotBegun" ? 400 : r.code === "ReadOnlyTable" ? 403 : r.code === "ImportConflict" || r.code === "ImportReplaced" || r.code === "BlobsNotUnderstood" || statusOf(r.code) === 409 ? 409 : r.code === "StorageError" ? 503 : 500);
  if (p === "hash" || p === "meta" || p === "export" || p === "cold") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const q = url.searchParams;
    const shard = q.get("shard") ?? "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    const stub = deps.stub(shard);
    const blobs = q.get("blobs") === "1";
    const cold = q.get("cold");
    if (p === "meta") return done(await stub.importMeta(shard, { blobs, cold }));
    if (p === "cold") {
      if (!cold) return deps.error(400, "bad_request", "?cold= must be the cold.mark of import/meta");
      return done(await stub.importCold(shard, { cold, after: Number(q.get("after") ?? 0) || 0, hash: q.get("hash") === "1" }));
    }
    const tables = q.get("tables");
    if (p === "hash" && tables !== null) return done(await stub.importHashes(shard, tables.split(",").filter(Boolean), q.get("after"), Number(q.get("limit") ?? 1000) || 1000, { pull: q.get("pull") === "1", ...(cold ? { cold } : {}) }));
    const [table, after, limit] = [q.get("table") ?? "", Number(q.get("after") ?? 0) || 0, Number(q.get("limit") ?? 1000) || 1000];
    if (p === "hash") return done(await stub.importHash(shard, table, after, limit, { pull: q.get("pull") === "1" }));
    const ids = q.get("ids");
    return done(await stub.importExport(shard, table, after, limit, { blobs, cold, ...(ids === null ? {} : { ids: ids.split(",").filter(Boolean) }) }));
  }
  if (p === "body") return importBody(request, url, deps, done);
  if (p === "blob") {
    // Bytes of one imported file, at the shard's content-addressed key (R2 checks the sha256). Idempotent.
    if (request.method !== "PUT") return deps.error(405, "method_not_allowed", "use PUT");
    const shard = url.searchParams.get("shard") ?? "";
    if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
    const sha = url.searchParams.get("sha256") ?? "";
    if (!/^[0-9a-f]{64}$/.test(sha)) return deps.error(400, "bad_request", "?sha256= must be the hex SHA-256 of the body");
    const bucket = deps.bucket?.() ?? null;
    if (!bucket) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    // A refused shard takes no import: its rows would be refused next, so the bytes are not stored either.
    const state = await deps.stub(shard).importMeta(shard, { blobs: true });
    if (!state.ok && REFUSED_CODES.includes(state.code)) return done(state);
    const key = fileKey(shard, sha);
    if (await bucket.head(key)) return deps.json({ ok: true, value: { key, exists: true } });
    const declared = Number(request.headers.get("content-length") ?? "");
    if (!Number.isFinite(declared) || declared > IMPORT_BLOB_MAX) return deps.error(413, "too_large", `content-length required, at most ${IMPORT_BLOB_MAX} bytes`);
    const bytes = await readLimited(request.body, IMPORT_BLOB_MAX);
    if (!bytes) return deps.error(413, "too_large", `at most ${IMPORT_BLOB_MAX} bytes`);
    const type = url.searchParams.get("contentType");
    try {
      const put = await putContent(bucket, key, sha, null, async () => bytes, type ? { contentType: type } : {});
      // Sent by a client meanwhile.
      if (!put?.wrote) return deps.json({ ok: true, value: { key, exists: true } });
    } catch (e) {
      return putFailed(deps, bytes, sha, e);
    }
    return deps.json({ ok: true, value: { key, exists: false, size: bytes.byteLength } });
  }
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  const b = await jsonBody(request);
  if (!b) return deps.error(400, "bad_request", "body must be a JSON object");
  const shard = typeof b.shard === "string" ? b.shard : "";
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(b.shard)}`);
  const stub = deps.stub(shard);
  if (p === "begin") {
    const tables = Array.isArray(b.tables) ? b.tables.filter((t): t is string => typeof t === "string") : [];
    const foreign = b.foreignIds && typeof b.foreignIds === "object" && !Array.isArray(b.foreignIds) ? (b.foreignIds as ForeignIds) : undefined;
    return done(await stub.importBegin(shard, { tables, ...(b.blobs === true ? { blobs: true } : {}), ...(foreign ? { foreignIds: foreign } : {}) }));
  }
  if (p === "batch") {
    if (typeof b.table !== "string" || !b.table) return deps.error(400, "bad_request", "body must be { shard, table, docs?, deletes?, strict? }");
    const docs = Array.isArray(b.docs) ? b.docs : undefined;
    const deletes = Array.isArray(b.deletes) ? b.deletes.filter((x): x is string => typeof x === "string") : undefined;
    return done(await stub.importBatch(shard, { table: b.table, ...(docs ? { docs } : {}), ...(deletes ? { deletes } : {}), ...(b.strict === true ? { strict: true } : {}) }));
  }
  if (p === "load") {
    const ticket = { plan: b.plan as string, number: b.number as number, ...(b.replaces === undefined ? {} : { replaces: b.replaces as string[] }) };
    if (b.close === true) return done(await stub.importClose(shard, ticket));
    const foreign = b.foreignIds && typeof b.foreignIds === "object" && !Array.isArray(b.foreignIds) ? (b.foreignIds as ForeignIds) : undefined;
    return done(
      await stub.importLoad(shard, {
        ...ticket,
        tables: b.tables as ImportLoad["tables"],
        ...(b.blobs === true ? { blobs: true } : {}),
        ...(b.strict === true ? { strict: true } : {}),
        ...(foreign ? { foreignIds: foreign } : {}),
      }),
    );
  }
  if (p === "files") {
    if (!Array.isArray(b.rows)) return deps.error(400, "bad_request", "body must be { shard, rows: [{ id, sha256, size, contentType, createdAt }], deleted?: [ids of files that the source has deleted] }");
    const rows = b.rows as ImportFileRow[];
    const bucket = deps.bucket?.() ?? null;
    const shas = [...new Set(rows.map((r) => r?.sha256).filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)))];
    const missing = async (): Promise<Response | null> => {
      if (!bucket) return null;
      const gone: string[] = [];
      for (let i = 0; i < shas.length; i += IMPORT_HEAD_CONCURRENCY) {
        const part = shas.slice(i, i + IMPORT_HEAD_CONCURRENCY);
        const heads = await Promise.all(part.map((sha) => bucket.head(fileKey(shard, sha))));
        heads.forEach((h, k) => {
          if (!h) gone.push(part[k]!);
        });
      }
      if (!gone.length) return null;
      return deps.json(
        {
          ok: false,
          error: {
            code: "ImportBlobMissing",
            message: `${gone.length} file object(s) of ${shard} are not in the bucket (never uploaded, or deleted since import/blob, e.g. by \`ember files orphans --delete\`): upload them (import/blob) and repeat import/files; re-running the import does both`,
            data: { sha256: gone.slice(0, 100) },
          },
        },
        409,
      );
    };
    // Checked twice. Before: a batch with an object that is not there writes no row. After: an object that
    // `import/blob` found already in the bucket (and so did not write) may have been an orphan that a sweep deleted
    // between the first check and the rows, which from then on keep their objects from the GC and the sweep. In that
    // last case the rows stay (uploading the blobs again and repeating this call, an upsert, settles it).
    const before = await missing();
    if (before) return before;
    const out = await stub.importFiles(shard, rows, ...(Array.isArray(b.deleted) ? [b.deleted as string[]] : []));
    if (!out.ok) return done(out);
    return (await missing()) ?? done(out);
  }
  if (p === "bodies") {
    if (!Array.isArray(b.rows)) return deps.error(400, "bad_request", "body must be { shard, rows: [{ id, size, text, table, createdAt, bytes? | key? }] }");
    const rows = b.rows.map((r) => (r && typeof r === "object" ? r : {}) as ImportBody);
    const bucket = deps.bucket?.() ?? null;
    if (!bucket) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
    // What R2 has under the keys: the shard compares it, and asks again for a body whose object is not there or not new.
    const keys = rows.flatMap((r) => (typeof r.key === "string" ? [r.key] : []));
    const objects = new Map<string, { size: number; uploaded: number }>();
    await eachLimited(keys, IMPORT_HEAD_CONCURRENCY, async (key) => {
      const h = await bucket.head(key);
      if (h) objects.set(key, { size: h.size, uploaded: h.uploaded.getTime() });
    });
    const answer = ({ written, need }: ImportBodiesResult) => done({ ok: true, value: { written, need } });
    const out = await stub.importBodies(shard, rows, objects);
    if (!out.ok || !out.value.inR2.length) return out.ok ? answer(out.value) : done(out);
    // Those that the shard has already (the call came before): a body whose object is gone is taken again, under a new key.
    const lost = new Map<string, string>();
    await eachLimited(out.value.inR2, IMPORT_HEAD_CONCURRENCY, async ({ id, key }) => {
      if (!(await bucket.head(key))) lost.set(id, key);
    });
    if (!lost.size) return answer(out.value);
    const again = await stub.importBodies(shard, rows.filter((r) => lost.has(r.id)), objects, new Set(lost.values()));
    return again.ok ? answer({ written: out.value.written + again.value.written, need: [...out.value.need, ...again.value.need] }) : done(again);
  }
  if (p === "finish") return done(await stub.importFinish(shard));
  return deps.error(404, "not_found", "not found");
}

/**
 * One body of a `v.blob()` field, for an export or an import. Not through `import/blob`, whose object is found by its content: a body's
 * is new for each upload, and an older runtime answers 404 here, where it would take a body for a file.
 */
async function importBody(request: Request, url: URL, deps: AdminDeps, done: (r: ImportOutcome<unknown>) => Response): Promise<Response> {
  if (request.method !== "PUT" && request.method !== "GET") return deps.error(405, "method_not_allowed", "use PUT or GET");
  const [shard, id, sha] = ["shard", "id", "sha256"].map((k) => url.searchParams.get(k) ?? "") as [string, string, string];
  if (!deps.validShard(shard)) return deps.error(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
  const bucket = deps.bucket?.() ?? null;
  if (!bucket) return deps.error(501, "files_unavailable", "this deployment has no files bucket (resources.files in ember.json)");
  const stub = deps.stub(shard);
  if (request.method === "GET") {
    const bytes = await readBody(bucket, stub, shard, id, null);
    return bytes ? new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }) : deps.error(404, "not_found", `${shard} has no body ${JSON.stringify(id)}`);
  }
  const key = newImportKey(shard, id);
  if (!parseBlobKey(key)) return deps.error(400, "bad_request", "?id= must be the id of a v.blob() body");
  if (!/^[0-9a-f]{64}$/.test(sha)) return deps.error(400, "bad_request", "?sha256= must be the hex SHA-256 of the body");
  const state = await stub.importMeta(shard, { blobs: true });
  if (!state.ok && REFUSED_CODES.includes(state.code)) return done(state);
  const bytes = await readLimited(request.body, BLOB_MAX_BYTES);
  if (!bytes) return deps.error(413, "too_large", `at most ${BLOB_MAX_BYTES} bytes`);
  try {
    await bucket.put(key, bytes, { sha256: sha });
  } catch (e) {
    return putFailed(deps, bytes, sha, e);
  }
  return deps.json({ ok: true, value: { key } });
}

/** R2 did not take `bytes`: the caller's mistake when they have another hash than it said, else R2's, and a client that repeats a 5xx tries again. */
async function putFailed(deps: AdminDeps, bytes: Uint8Array, sha256: string, e: unknown): Promise<Response> {
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (hash !== sha256) return deps.json({ ok: false, error: { code: "ChecksumMismatch", message: `the body does not hash to ${sha256}` } }, 400);
  return deps.json({ ok: false, error: { code: "StorageError", message: `the files bucket did not take the body, retry (${e instanceof Error ? e.message : String(e)})` } }, 503);
}

/** Environment variable names, and users / sessions of the Auth DO. */
async function handleSettings(request: Request, url: URL, deps: AdminDeps): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/api/_ember/env") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    // Names only: values are read one at a time through env/reveal (audited by the dashboard), never listed.
    const names = Object.keys(deps.env)
      .filter((k) => typeof (deps.env as Record<string, unknown>)[k] === "string")
      .sort()
      .map((name) => ({ name, managed: name.startsWith("EMBER_") || MANAGED.has(name) }));
    return deps.json({ ok: true, vars: names });
  }
  if (p === "/api/_ember/replicas" || p === "/api/_ember/replicas/resync") return replicasEndpoint(request, url, deps);
  if (p === "/api/_ember/replicas/migration" || p === "/api/_ember/replicas/migration/verify") return replicasMigrationEndpoint(request, url, deps);
  if (p === "/api/_ember/keys/rotate-emergency") return rotateEmergencyEndpoint(request, deps);
  if (!p.startsWith("/api/_ember/auth/")) return null;
  if (p === "/api/_ember/auth/revoke-sockets") return revokeSocketsEndpoint(request, deps);
  if (p === "/api/_ember/auth/events/skip") return eventsSkipEndpoint(request, deps);
  if (p === "/api/_ember/auth/status") {
    if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
    const auth = deps.config.auth;
    if (!auth?.status) {
      // A local Auth DO from an older `@freecorps/ember-auth`: it has keys, but cannot report them.
      if (auth?.rotateKeys && !auth.remote) return deps.error(501, "auth_status_unsupported", "this @freecorps/ember-auth does not report its key status: update it and redeploy");
      return deps.error(404, "no_local_auth", noLocalAuth(deps.config, "no auth keys here"));
    }
    try {
      // Called on the hook (never detached): an implementation may read `this`.
      const s = await auth.status(deps.env);
      // Worker refresh's fields (#217 b5), what `ember deploy` checks a claimsVersion bump against, and a transaction saved halfway (#493); nothing else.
      const refresh = {
        ...(typeof s.claimsVersion === "object" && s.claimsVersion !== null ? { claimsVersion: s.claimsVersion } : {}),
        ...(typeof s.savedHalfway === "object" && s.savedHalfway !== null ? { savedHalfway: s.savedHalfway } : {}),
        ...(typeof s.sessions === "number" ? { sessions: s.sessions } : {}),
        ...(typeof s.reconfirmRate === "number" ? { reconfirmRate: s.reconfirmRate } : {}),
        ...(typeof s.beyondSupportedScale === "boolean" ? { beyondSupportedScale: s.beyondSupportedScale } : {}),
        // #217 Q12: the DO's effective `/get-session` state, which its boot may turn off (a plugin's `init`).
        ...(typeof s.getSession === "object" && s.getSession !== null && typeof s.getSession.on === "boolean"
          ? { getSession: { on: s.getSession.on, ...(typeof s.getSession.why === "string" ? { why: s.getSession.why } : {}) } }
          : {}),
      };
      // The inbox sum asks app shards: only when asked for (`?inbox=1`, `ember auth shards status --inbox`), never for
      // the key and deploy checks that poll this endpoint (review A M-2 on #415).
      const tier = Array.isArray(s.shards) ? await authTierStatus({ shards: s.shards, missingShards: s.missingShards }, deps, url.searchParams.get("inbox") === "1") : {};
      // N Auth shards (#217 c6c, B-1 on #419): the serving isolate's static set's fingerprint, what `ember keys rotate`
      // waits for after writing EMBER_AUTH_JWKS and checks a partial emergency's static lines against.
      // Its source (C-2): `settings` when the app sets `jwks` in code, which EMBER_AUTH_JWKS does not change.
      const fingerprint = Array.isArray(s.shards)
        ? {
            ...(typeof s.staticJwks === "string" || s.staticJwks === null ? { staticJwks: s.staticJwks } : {}),
            ...(s.staticSource === "settings" || s.staticSource === "env" || s.staticSource === null ? { staticSource: s.staticSource } : {}),
          }
        : {};
      return deps.json({ ok: true, grantKey: s.grantKey, wrappedUnder: s.wrappedUnder, ...refresh, ...tier, ...fingerprint });
    } catch (e) {
      return deps.json({ ok: false, error: { code: (e as { code?: string }).code ?? "AuthError", message: (e as Error).message } }, 500);
    }
  }
  const admin = deps.config.auth?.admin;
  if (!admin) return deps.error(404, "no_local_auth", noLocalAuth(deps.config, "no users here"));
  try {
    if (p === "/api/_ember/auth/users") {
      if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
      const q = url.searchParams;
      // At N Auth shards (#217 c6b, §9, level 37) the cursor is the answer's opaque `next` and `shard` picks one shard
      // (the auth package checks it against N); `partial` (D-105): the answer names the shards missing, never fails whole.
      const [c, shard] = [q.get("cursor") ?? "", q.get("shard")];
      if (shard !== null && !/^\d{1,2}$/.test(shard)) return deps.error(400, "bad_request", "shard is an Auth shard's number (0 to N - 1)");
      try {
        const r = await admin.users(deps.env, {
          ...(q.get("q") ? { q: q.get("q")! } : {}),
          cursor: /^\d*$/.test(c) ? Number(c) || 0 : c,
          // As before (N = 1's page, re-check B BL-1): the auth package keeps it within 1 to 200.
          limit: Number(q.get("limit") ?? 50) || 50,
          ...(shard === null ? {} : { shard: Number(shard) }),
          partial: true,
        });
        return deps.json({ ok: true, ...r });
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "AuthBadCursor" || code === "AuthRemoteUnavailable") return deps.error(code === "AuthBadCursor" ? 400 : 503, code === "AuthBadCursor" ? "bad_request" : "auth_unavailable", (e as Error).message);
        throw e;
      }
    }
    if (p === "/api/_ember/auth/sessions") {
      if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
      const user = url.searchParams.get("user") ?? "";
      if (!user) return deps.error(400, "bad_request", "?user= required");
      return deps.json({ ok: true, sessions: await admin.sessions(deps.env, user) });
    }
    if (p === "/api/_ember/auth/revoke") {
      if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
      const b = await jsonBody(request);
      const userId = typeof b?.userId === "string" ? b.userId : "";
      if (!userId) return deps.error(400, "bad_request", "body must be { userId, sessionId?, shards? }");
      const given = b?.sessionId !== undefined && b?.sessionId !== null;
      if (given && (typeof b!.sessionId !== "string" || !b!.sessionId)) return deps.error(400, "bad_request", "sessionId, when given, must be a session id (absent = every session)");
      const sessionId = given ? (b!.sessionId as string) : undefined;
      const shards = Array.isArray(b?.shards) ? (b!.shards as unknown[]).filter((s): s is string => typeof s === "string" && deps.validShard(s)).slice(0, 50) : [];
      const r = await admin.revoke(deps.env, { userId, ...(sessionId ? { sessionId } : {}) });
      // JWTs already issued last a few minutes: cut the identity off the shards it may be connected to now. One
      // session: only when the delete (scoped by userId AND sessionId) found it, which proves the sid is this user's.
      // Every session: by subject, which is this user whatever the delete found.
      const match = sessionId ? ({ claim: "sid", value: sessionId } as const) : { subject: userId };
      const cut = sessionId ? r.revoked > 0 : true;
      if (!cut) return deps.json({ ok: true, value: { revoked: r.revoked, sockets: 0, shards: shards.length } });
      // Level 34 (`auth-revoke-derived`, catalog §7.2, W22): the caller's shards (first, so the derivation's lookups
      // never starve them) plus the ones the runtime derives from the Auth DO's claims and finds in the catalog, each
      // cut as soon as it is found, so the fan-out reaches every shard it can derive whatever list a dashboard sends.
      // What it cannot reach or check is reported, never dropped in silence.
      const budget = invocationBudget();
      // Said here, so that a shard on an older build (a deploy under way) remembers it for as long too.
      const forMs = await revokeMsOf(deps.config.auth);
      const tried = new Set<string>();
      let sockets = 0;
      const failed: string[] = [];
      const cutOne = async (s: string) => {
        if (tried.has(s)) return;
        tried.add(s);
        if (!budget.take()) return void failed.push(s);
        try {
          const n = (await deps.revokeSockets(s, match, { forMs })).sockets; // read after the await: concurrent cuts all count
          sockets += n;
        } catch {
          failed.push(s);
        }
      };
      await eachLimited(shards, REVOKE_IN_FLIGHT, cutOne);
      const kinds = fromAuthKinds(functionListing(deps.config));
      let d: DerivedTargets;
      try {
        d = await deriveRevokeTargets({ kinds, claims: knownClaims(r.claims), partial: Array.isArray(r.partial) ? r.partial : [], valid: deps.validShard, catalog: revokeCatalog(deps), budget, cut: cutOne });
      } catch {
        // Never expected (every catalog call is caught): what was cut stays cut, and nothing is claimed as derived.
        d = { shards: [], derived: {}, underived: [...new Set([...kinds.values()].flat())].sort(), partial: [], uncataloged: {}, unresolved: [] };
      }
      return deps.json({
        ok: true,
        value: {
          revoked: r.revoked,
          sockets,
          shards: tried.size,
          derived: d.derived,
          underived: d.underived,
          ...(d.partial.length ? { partial: d.partial } : {}),
          ...(Object.keys(d.uncataloged).length ? { uncataloged: d.uncataloged } : {}),
          ...(failed.length ? { failed: failed.sort(compareCodePoints) } : {}),
          ...(d.unresolved.length ? { unresolved: d.unresolved } : {}),
          ...(d.lossy ? { lossy: true } : {}),
        },
      });
    }
  } catch (e) {
    return deps.json({ ok: false, error: { code: (e as { code?: string }).code ?? "AuthError", message: (e as Error).message } }, 500);
  }
  return deps.error(404, "not_found", "not found");
}

/**
 * `ember replicas migrate` (#220 slice 3, replicated-snapshots.md §11.3, D-73), answered by `global:main`:
 * `GET replicas/migration`, `POST replicas/migration { pause: true } | { resume: true, lineage? } | { abort: true }`,
 * `POST replicas/migration/verify`. A refusal answers 409 with its code.
 */
async function replicasMigrationEndpoint(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const gm = deps.config.replicas?.sources?.[REPLICATED_SOURCE]?.(deps.env);
  if (!gm?.replicaMigration) return deps.error(404, "no_replicated_tables", "this deployment has no .replicated() tables");
  try {
    let op: Parameters<NonNullable<typeof gm.replicaMigration>>[0];
    if (url.pathname.endsWith("/verify")) {
      if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
      op = { verify: true };
    } else if (request.method === "GET") op = { status: true };
    else if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use GET or POST");
    else {
      const b = await jsonBody(request);
      const tl = b?.lineage;
      const lineage = Array.isArray(tl) && tl.length === 2 && typeof tl[0] === "number" && typeof tl[1] === "string" ? (tl as [number, string]) : undefined;
      const which = (["pause", "resume", "abort"] as const).filter((k) => b?.[k] === true);
      if (which.length !== 1 || (tl !== undefined && (!lineage || which[0] !== "resume"))) return deps.error(400, "bad_request", "body must be { pause: true } | { resume: true, lineage? } | { abort: true }");
      op = which[0] === "pause" ? { pause: true } : which[0] === "abort" ? { abort: true } : { resume: true, ...(lineage ? { lineage } : {}) };
    }
    const r = await gm.replicaMigration(op);
    return r.ok ? deps.json(r) : deps.error(409, r.code, r.message);
  } catch (e) {
    if (isUnmarkedFailure(e)) throw e; // the Worker's `failed` answers it: 503, retry
    return deps.json({ ok: false, error: { code: "ReplicationError", message: (e as Error).message } }, 500);
  }
}

/**
 * Replication (contracts.md "Cross-shard replication"). `GET /api/_ember/replicas[?source=auth][&shard=org:x]`: each
 * source's backlog and targets (N Auth shards: without `shard`, each Auth shard under its own source name). `POST /api/_ember/replicas/resync { shard } | { all: true }` (and `source?`, default
 * every source): the source re-reads the rows the shard should hold and replaces them there.
 */
async function replicasEndpoint(request: Request, url: URL, deps: AdminDeps): Promise<Response> {
  const sources = deps.config.replicas?.sources ?? {};
  // N Auth shards (#217 c5b2, D-95): `auth` is a family, a target reached at its home, `all` at each (`auth`, `auth:<k>`).
  const family = (name: string) => (name === "auth" ? deps.config.auth?.appSync?.replicas : undefined);
  const pick = (name: string | null): string[] | null => (name === null ? Object.keys(sources) : Object.hasOwn(sources, name) ? [name] : null);
  // One answer per source name: a configured source named like an Auth shard's (`auth:1`) is refused before any call
  // (re-check B nit-1), never overwritten by the family's answer nor overwriting it.
  const clash = family("auth") && Object.hasOwn(sources, "auth") ? Object.keys(sources).find((k) => k !== "auth" && sourceMatches("auth", k)) : undefined;
  if (clash !== undefined) return deps.json({ ok: false, error: { code: "ReplicationError", message: `replication source ${clash} is named like an Auth shard's (auth:<k>): refused before any call` } }, 500);
  const put = (into: Record<string, unknown>, k: string, v: unknown) => void (into[k] = v);
  try {
    if (url.pathname === "/api/_ember/replicas") {
      if (request.method !== "GET") return deps.error(405, "method_not_allowed", "use GET");
      const names = pick(url.searchParams.get("source"));
      if (!names) return deps.error(404, "unknown_source", "no such replication source");
      const shard = url.searchParams.get("shard") ?? undefined;
      if (shard !== undefined && !deps.validShard(shard)) return deps.error(400, "bad_request", "invalid shard name");
      const out: Record<string, unknown> = {};
      for (const n of names) {
        const f = family(n);
        if (f && shard === undefined) for (const [k, v] of Object.entries(await f.statusAll(deps.env))) put(out, k, v);
        else if (f && shard !== undefined) put(out, n, await f.at(deps.env, shard).replicaStatus(shard));
        else {
          const s = (await sources[n]!(deps.env).replicaStatus(shard)) as object;
          // Level 48 (#812): in the pull layout `global:main` does not know who applied what. The shards that cannot say so in the bucket.
          const bucket = n === REPLICATED_SOURCE && layoutOf(deps.env) !== null ? (deps.env as EmberEnv).EMBER_REPLICAS : undefined;
          put(out, n, bucket ? { ...s, failing: await failingTargets(bucket, deps.config.schema.manifest, shard) } : s);
        }
      }
      const replicated = replicatedTablesOf(deps.config.schema.manifest).map((name) => ({ name, source: REPLICATED_SOURCE }));
      return deps.json({ ok: true, tables: [...(deps.config.replicas?.tables ?? []).map((t) => ({ name: t.name, source: t.source })), ...replicated], sources: out });
    }
    if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
    const b = await jsonBody(request);
    const all = b?.all === true;
    const shard = typeof b?.shard === "string" ? b.shard : null;
    if (all === (shard !== null) || (shard !== null && !deps.validShard(shard))) return deps.error(400, "bad_request", "body must be { shard, source? } or { all: true, source? }");
    const names = pick(typeof b?.source === "string" ? b.source : null);
    if (!names || !names.length) return deps.error(404, "unknown_source", "no such replication source (no replica tables in this deployment?)");
    const results: Record<string, unknown> = {};
    for (const n of names) {
      const f = family(n);
      if (f && shard === null) for (const [k, v] of Object.entries(await f.resyncAll(deps.env))) put(results, k, v);
      else if (f && shard !== null) put(results, n, await f.at(deps.env, shard).replicaResync(shard));
      else put(results, n, await sources[n]!(deps.env).replicaResync(shard));
    }
    return deps.json({ ok: true, value: results });
  } catch (e) {
    if (isUnmarkedFailure(e)) throw e; // the Worker's `failed` answers it: 503, retry
    return deps.json({ ok: false, error: { code: "ReplicationError", message: (e as Error).message } }, 500);
  }
}

type TierStatus = { shards: Array<Record<string, unknown>>; missingShards?: unknown };
/** One app shard's `status()` call in `auth/status`'s inbox fan-out: a shard that does not answer is reported, never waited on. */
const TARGET_CALL_MS = 2_000;

/**
 * `GET auth/status` at N Auth shards (level 36, auth-sharding.md §9): each shard's lines as it answered (its profile
 * sync targets kept here), the shards that did not answer, and with `inbox`, `authInbox` over the app shards the shards
 * send profile rows to: `stuck` summed, the first `STUCK_LISTED` users with their app shard, `missingTargets` for the
 * ones that did not answer and `notSyncing` for the ones that answered without an inbox (neither counted as 0 stuck),
 * `truncated` when not every app shard was asked, with each cause in `truncatedBy`: a shard listed only part of its
 * targets (`targets-listed`), named an invalid one (`invalid-target`) or none while others did (`no-targets`), an Auth
 * shard did not answer (`auth-shard-missing`), or the invocation's Durable Object RPC budget ran out (`budget`,
 * `notAsked` of them).
 */
async function authTierStatus(s: TierStatus, deps: AdminDeps, inbox: boolean) {
  const targets = new Set<string>();
  // Why not every app shard was asked (each cause named once): the sum then never reads as complete.
  const why = new Set<string>();
  let synced = false;
  let unsynced = false;
  const shards = s.shards.map(({ syncTargets, ...line }) => {
    const t = syncTargets as { shards?: unknown; truncated?: unknown } | undefined;
    if (!t || !Array.isArray(t.shards)) unsynced = true;
    else {
      synced = true;
      for (const x of t.shards) {
        if (typeof x === "string" && deps.validShard(x)) targets.add(x);
        else why.add("invalid-target");
      }
      if (t.truncated === true) why.add("targets-listed");
    }
    return line;
  });
  const missing = Array.isArray(s.missingShards) ? { missingShards: s.missingShards } : {};
  if (!synced || !inbox) return { shards, ...missing };
  // An answering shard naming no target while others do (a partial rollout), or an Auth shard that did not answer
  // (gotcha 40): their app shards are unknown, so the sum cannot claim them.
  if (unsynced) why.add("no-targets");
  if (Array.isArray(s.missingShards) && s.missingShards.length) why.add("auth-shard-missing");
  let stuck = 0;
  const users: Array<StuckUser & { shard: string }> = [];
  const missingTargets: Array<{ shard: string; error: string }> = [];
  const notSyncing: string[] = [];
  const sorted = [...targets].sort(compareCodePoints);
  // This invocation's DO RPCs (catalog §6.1): one per Auth shard asked already, one per app shard here, the reserve kept.
  const budget = invocationBudget();
  budget.spent = s.shards.length + (Array.isArray(s.missingShards) ? s.missingShards.length : 0);
  let notAsked = 0;
  await eachLimited(sorted, REVOKE_IN_FLIGHT, async (shard) => {
    if (!budget.take()) return void notAsked++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gate = deps.targetDeadline?.() ?? new Promise((r) => (timer = setTimeout(r, TARGET_CALL_MS)));
    const late = gate.then(() => Promise.reject(new Error(`app shard ${shard} did not answer in time`)));
    late.catch(() => undefined);
    try {
      const answer = (await Promise.race([deps.stub(shard).status(shard), late])).authInbox;
      if (!answer) notSyncing.push(shard);
      else {
        stuck += answer.stuck;
        users.push(...answer.stuckProfileSync.map((u) => ({ shard, ...u })));
      }
    } catch (e) {
      missingTargets.push({ shard, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });
  users.sort((a, b) => compareCodePoints(a.shard, b.shard) || compareCodePoints(a.userId, b.userId));
  missingTargets.sort((a, b) => compareCodePoints(a.shard, b.shard));
  notSyncing.sort(compareCodePoints);
  if (notAsked) why.add("budget");
  const sum = {
    stuck,
    stuckProfileSync: users.slice(0, STUCK_LISTED),
    targets: sorted.length,
    ...(why.size ? { truncated: true, truncatedBy: [...why].sort() } : {}),
    ...(notAsked ? { notAsked } : {}),
    ...(missingTargets.length ? { missingTargets } : {}),
    ...(notSyncing.length ? { notSyncing } : {}),
  };
  return { shards, ...missing, authInbox: sum };
}
