// `ember deploy [--env] [--gradual N] [--dry-run]`; `--preflight` is preflight.ts.

import { registryShards } from "../catalog.ts";
import { armDeployed, armedBefore, dueBindingKeys, forgetArmed, parkedIn, parkedLines, stampDeployed, type DueArmOutcome } from "../due.ts";
import type { AdminTarget } from "../shards.ts";
import { deployments, deploymentsWith, directoryLosses, latestVersion, type OwnDeployments, putLive, uploadedVersions } from "../directory-losses.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refuseAuthTodos } from "../auth-todo.ts";
import { deployOrigins, originsOf } from "../origins.ts";
import { embeddedJwksNote, embeddedJwksOf, type JwksAnswer } from "../auth-jwks.ts";
import { buildWorker, dueRuntimeProblem, globalRuntimeProblem, projectionRuntimeProblem, projectionsOf, retainRuntimeProblem, runtimeAdminHost, runtimeVersion, type WorkerBuild, type WorkerModule } from "../build.ts";
import { codegen, storesBlobs } from "../codegen/index.ts";
import { adminTokenOf, authSettings, isDerivedPreview, queuePartitions, resolveDirectory, resolveEnv, SESSION_LOOKUP_SECRET_DEFAULT, workerName, workersDevAdminOnly, workerSettings, type Project } from "../config.ts";
import { type CfCallOptions, CfClient, CloudflareApiError, listed, resolveToken, UnlistedError } from "./cf.ts";
import { createR2Credentials, ensureFilesResources, filesBucketName, filesQueueName, wireFilesQueue, type FilesState } from "./files.ts";
import { componentQueues, deleteComponentQueues, ensureComponentQueues, loadComponentQueueState, queueBindings, saveComponentQueueState, wireComponentQueues } from "./queues.ts";
import { ADMIN_HOST_VAR, buildMetadata, componentBindings, LOCAL_DEV_EFFECT, LOCAL_DEV_VAR, workerObservability, DEFAULT_METRICS_DATASET, NEW_VERSION, planDeploy, type MetadataInput, placementName, redactMetadata, type CurrentState, type DeployPlan, type FullObservability, type UploadLimits, type WorkerMetadata } from "./plan.ts";
import { badTokenNames, isTokenSecretName, newTokenSecret, notTokenNames, TOKEN_SECRET, tokenGenerations } from "../token-keys.ts";
import { MigrationRefusedError, waitForShards } from "./wait.ts";
import { interactive } from "../prompt.ts";
import { AUTH_SHARDS_VAR, decideAuthShards, handOverPlaceKey, liveAuthShards, PLACE_KEY_SECRET, releasePlaceKeyOut, type AuthShardsDecision, type PlaceKeyFile } from "./auth-shards.ts";
import { authShardsStatus } from "../auth-shards.ts";
import { activeVersionBindings, bindsPartitions, createPartitionQueues, desiredPartitionQueues, drainingValue, isPartitionReserved, prunePartitionQueues, QUEUE_PARTITIONS_VAR, readDeploymentGate, scanPartitionQueues, versionReader, wirePartitionQueues, type LiveBindings, type PartitionState, type PartitionSpec, type PruneResult } from "./partitions.ts";
import { ensureAiResources, namespaceWarnings, planAiResources, pruneAiResources, wireIndexingQueue, type AiResources, type AiState, type SchemaManifestLike } from "./ai.ts";
import { D1Registry, ensureFingerprint, findDatabase, gitRemote, noopRegistry, registryName, type ProjectRegistry } from "../registry.ts";
import { deployDirectory, openDirectoryDeploy, versionDirectoryReader, type DirectoryDeploy } from "./directory.ts";
import { DIRECTORY_SECRET, IndexDeployError, isComplete, planIndexDeploy, rebuildProblem, type IndexDeploy, type IndexDeployReport } from "./global-indexes.ts";
import { GIDX_VAR } from "../global-indexes.ts";
import { directoryStatus } from "../directory.ts";
import { checkSchemaHistory, SchemaRollbackError, schemaHistoryWarning, schemaRollbackLines, type SchemaHistoryCheck } from "./schema-history.ts";
import { linkedAt, parseAuthFrom, resolveAuthFrom, withAuthFrom, type SsoRegistry } from "../sso.ts";
import { E2EE_ALLOW_VAR, E2EE_PLANNER_VERSION, formatE2eeAllow, type AppOrigins, type ProjectionManifest, replicatedDeployNotes, type SchemaManifest, type TableManifest } from "@freecorps/ember-server";

/** Set on every upload once the app has used `.e2ee()` (see the deploy's vars); read by the runtime's capabilities. */
export const E2EE_SEEN_VAR = "EMBER_E2EE_SEEN";
import { E2eeCoverageError, e2eeDeployGuard, throwE2eeRefusals, type E2eeGuardReport } from "./preflight.ts";
import { claimsVersionWarnings, getSessionLines } from "./claims.ts";
import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { bareWorker } from "./bare-worker.ts";
import { decideReplicasLayout, ensureReplicasBucket, isReplicasReserved, readMigrationStep, readPreviousReplicated, readReplicasLayout, readReplicasPause, readReplicasStatus, replicasBucketName, ReplicasFloorError, type ReplicasDecision } from "./replicas.ts";

export * from "./plan.ts";
export { waitForShards, MigrationRefusedError, type WaitOptions, type ShardStatus } from "./wait.ts";
export {
  preflightDeploy,
  preflightSupport,
  formatOutcome,
  PREFLIGHT_FEATURE,
  e2eeDeployGuard,
  e2eeRefusals,
  e2eeHint,
  throwE2eeRefusals,
  E2eeDowngradeError,
  E2eeCoverageError,
  E2eeMigrationError,
  ALLOW_E2EE_MIGRATION_FLAG,
  ALLOW_E2EE_DOWNGRADE_FLAG,
  type E2eeAllowFlags,
  type E2eeGuardReport,
  type E2eeRefusalLine,
  type PreflightOptions,
  type PreflightOutcome,
  type PreflightReport,
  type ShardPreflight,
} from "./preflight.ts";
export { CfClient, CloudflareApiError, resolveToken } from "./cf.ts";
export * from "./schema-history.ts";
export * from "./files.ts";
export * from "./ai.ts";
export * from "./partitions.ts";
export * from "./replicas.ts";

export { D1Registry, noopRegistry, RegistryConflictError, type ProjectRegistry } from "../registry.ts";

export interface DeployOptions {
  env?: string;
  dryRun?: boolean;
  gradual?: number;
  /** The first deploy at `ember.shards` > 1 writes the generated `EMBER_AUTH_PLACE_KEY` here (0600; refused when the file exists). */
  placeKeyOut?: string;
  /** May it show that key on the terminal instead (default: `interactive()`), and how (default: stdout, never `log`). */
  interactive?: boolean;
  printSecret?: (line: string) => void;
  message?: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
  token?: string;
  accountId?: string;
  /**
   * Account registry. Default: the D1 database `registryName` (created when missing); `false` skips it (no
   * ownership check, no EMBER_REGISTRY binding).
   */
  registry?: ProjectRegistry | false;
  /** Registry database name (default EMBER_REGISTRY_NAME or `ember-registry`). */
  registryName?: string;
  log?: (line: string) => void;
  /**
   * Skip codegen + bundling (tests). `schema`: the manifest (external indexes); default none. `env`: the manifest's
   * declared env vars (`defineApp({ env })`), `projections`, `origins`: the app's; default none.
   */
  prebuilt?: { build: WorkerBuild; hasCrons: boolean; crons?: ReadonlyArray<{ schedule: string; tz?: string }>; schemaVersion: string; schema?: SchemaManifestLike; env?: ReadonlyArray<DeclaredEnv>; projections?: readonly ProjectionManifest[]; origins?: AppOrigins | undefined };
  sleep?: (ms: number) => Promise<void>;
  /**
   * Admin token: uploaded as the `EMBER_ADMIN_TOKEN` secret (enables `GET /api/_ember/status`) and used by
   * `wait`. Default: the `EMBER_ADMIN_TOKEN` environment variable.
   */
  adminToken?: string;
  /**
   * The Ember Dashboard's admin token for this Worker, uploaded as EMBER_ADMIN_TOKEN_DASHBOARD (dashboard-link.ts
   * generates it and gives the same value to the dashboard). Undefined keeps the one the Worker has.
   */
  dashboardAdminToken?: string;
  /** After deploying, poll the status of `global:main` + `shards` until migrated; throws on a refused migration. */
  wait?: { shards?: string[]; unlisted?: boolean; timeoutMs?: number; intervalMs?: number; url?: string } | boolean;
  /**
   * The arm walk of due indexes (due.ts, docs/design/due-indexes.md §6.1): by default, a deploy with `.due()` bindings
   * no walk has covered yet wakes every shard once it is live. `false` (`--no-due-arm`): they take effect at each
   * shard's next wake. `rate` (`--due-arm-rate`): shards per second, 50 by default.
   */
  dueArm?: false | { rate?: number };
  /** Runs before the arm walk, which can take minutes: what completes the deploy for its users (the dashboard's link). */
  beforeDueArm?: () => Promise<void>;
  /**
   * `--allow-stale-lookups` (deploy/global-indexes.ts): a version without a global index goes live although some index
   * buckets could not be told that the index is not complete any more.
   */
  allowStaleLookups?: boolean;
  /**
   * `--rebuild-index`: a new build of these global indexes (`table.index`) and projections (by name) with this deploy, whatever is known of the last one.
   * `deployExitCode` takes the names too: with the flag, a build that is not complete at the end is a failure.
   */
  rebuildIndexes?: readonly string[];
  /** How long the JWKS step waits for `<url>/api/auth/jwks` to answer after a deploy (default 90 s). */
  jwksTimeoutMs?: number;
  /**
   * R2 S3 credentials for presigned file URLs (`resources.files`). Default: EMBER_R2_ACCESS_KEY_ID /
   * EMBER_R2_SECRET_ACCESS_KEY from the environment; else kept from the Worker; else a bucket-scoped API token is
   * created when the Cloudflare token allows it; else files run in proxy mode (through the Worker).
   */
  r2Credentials?: { accessKeyId: string; secretAccessKey: string };
  /**
   * Deploy an app schema this environment already left for a newer one (`--allow-schema-rollback`). Without it such a
   * deploy throws SchemaRollbackError before anything is uploaded (schema-history.ts).
   */
  allowSchemaRollback?: boolean;
  /**
   * Deploy even when a var the app declares as required (`defineApp({ env })`) is neither a secret on the Worker nor a
   * var in ember.json (`--allow-missing-env`): actions reading it throw `EnvMissing` until it is set. Without it such a
   * redeploy throws `MissingEnvError` before anything is uploaded; a first deploy (no Worker yet, so no secrets can
   * exist) only warns.
   */
  allowMissingEnv?: boolean;
  /**
   * `--allow-e2ee-migration` (docs/design/e2ee.md §7.1): `.e2ee()` changes over sealed documents that the old
   * envelopes survive (the payload's encrypted fields, a blind index) are taken; then
   * `ember e2ee migrate --direction reshape-fields | rekey` re-seals them. Never a scope change nor the last file
   * field (no flag relaxes those). Sent to the shards as `EMBER_E2EE_ALLOW`, bound to this schema version.
   */
  allowE2eeMigration?: boolean;
  /**
   * `--allow-e2ee-downgrade`: "required" -> "optional" with encrypted documents, a mode dropped from `wkms`, or an
   * encrypted field moved out of `.e2ee()` into clear.
   */
  allowE2eeDowngrade?: boolean;
  /**
   * Where the `.e2ee()` guard asks the shards (`POST /api/_ember/preflight`) before the upload. Default: `wait.url`,
   * the auth URL, else the workers.dev URL. It receives the admin token (as `--wait` does). With `--allow-e2ee-*` its
   * answers count only when it answers as this Worker (one of the script's active versions, from the Cloudflare
   * API), and each shard is then asked pinned to that version; otherwise the deploy stops (`E2eeCoverageError`).
   */
  e2eeGuardUrl?: string;
  /**
   * `ember shards directory migrate`'s deploy of the layout secret (catalog §9.1 step 4): it runs under the directory
   * lock `holder` holds, refuses unless the bundle built here is `bundleHash` (the deployed version's, K16's fallback),
   * and re-checks around its deploy call that its upload is the latest and then the deployed one (§4.1 rule 2).
   * `secretsOnly`: `ember shards directory reregister --secrets-only`'s (§4.3, slice 4b3), the same deploy re-sending
   * the registry's instance in any layout.
   */
  directory?: { holder: string; bundleHash: string; secretsOnly?: true };
  /**
   * `ember replicas migrate`'s deploys (replicas-migrate.ts, §11.3): under the same registry lock (`dir_op`, operation
   * `replicas-migrate`) held by `holder`, of the deployed version's bundle (`bundleHash`), with the layout `migrating`
   * (step 4: the binding, the publisher beside push) or none (`--abort`: back to push).
   */
  replicas?: { holder: string; bundleHash: string; layout: "migrating" | null };
}

/**
 * `ember.json` `vars` names the bucketed catalog reserves (catalog §4.1, §15 row 12): `EMBER_DIR*` and
 * `EMBER_INSTANCE_ID` are secrets the CLI writes from the registry, and a plain var with a secret's name
 * deletes the secret.
 */
export const isDirectoryReserved = (name: string) => name.startsWith("EMBER_DIR") || name === "EMBER_INSTANCE_ID";

/** A var of `defineApp({ env })`, as the manifest lists it. */
export type DeclaredEnv = { name: string; optional: boolean };

/** A redeploy whose required env vars are not all set (`missing`, sorted). */
export class MissingEnvError extends Error {
  override readonly name = "MissingEnvError";
  readonly missing: string[];
  constructor(missing: string[], worker: string, env: string) {
    super(
      `${missing.length === 1 ? "env var" : "env vars"} declared in defineApp({ env }) but not set on ${worker}: ${missing.join(", ")}.\n` +
        `  Set ${missing.length === 1 ? "it" : "each"} as a secret (\`ember env set ${missing[0]} --env ${env}\`) or as a var in ember.json (\`ember env set ${missing[0]} <value> --var --env ${env}\`),\n` +
        `  or deploy anyway with --allow-missing-env (actions that read ${missing.length === 1 ? "it" : "them"} throw EnvMissing until then).`,
    );
    this.missing = missing;
  }
}

/** Required declared vars that are neither a Worker secret, nor a var or secret this deploy sends (sorted). */
export function missingEnv(declared: ReadonlyArray<DeclaredEnv>, configured: Iterable<string>): string[] {
  const have = new Set(configured);
  return declared.filter((e) => !e.optional && !have.has(e.name)).map((e) => e.name).sort();
}

export interface DeployResult {
  plan: DeployPlan;
  versionId: string | null;
  url: string | null;
  dryRun: boolean;
  /** Present with `wait`. */
  shards?: Awaited<ReturnType<typeof waitForShards>>;
  /** Due indexes: the bindings this deploy armed the shards for, or why not; absent when none was new. */
  dueArm?: DueArmOutcome;
  /** Local auth: what the deploy did with the auth secrets (names only, never values). */
  auth?: { url: string; generatedSecret: boolean; jwks: "embedded" | "kept" | "failed" | "skipped" };
  /** `resources.files`: where presigned credentials came from (never values) and the provisioned names. */
  files?: { bucket: string; queue: string; mode: "s3" | "proxy"; credentials: "provided" | "kept" | "created" | "none" };
  /** External indexes (PLAN §6): the resources the schema needs, and what this deploy created / deleted. */
  ai?: { resources: AiResources; created: string[]; deleted: string[] };
  /** The schema rollback check against the registry's deploy history; absent when there is no registry. */
  schemaHistory?: SchemaHistoryCheck;
  /** The `.e2ee()` guard (present when it ran: an `.e2ee()` schema, or a flag, on an existing Worker). */
  e2ee?: E2eeGuardReport;
  /**
   * Action / indexing queues (deploy/partitions.ts), when the deploy managed them: P, the queues created, the
   * consumers added, and the removed partitions deleted or kept (still draining).
   */
  queues?: { partitions: number; created: string[]; consumers: string[]; deleted: string[]; kept: PruneResult["kept"] };
  /** Global indexes: the builds the version names, what was removed, and how the walk ended; absent without any. */
  indexes?: IndexDeployReport;
  /** `.replicated()` tables (D-73): the layout this deploy sent (null: push) and why, and the bucket when bound. */
  replicas?: { layout: "pull" | "migrating" | null; reason: string; note?: string; bucket?: string; created?: boolean };
}

/**
 * `ember deploy`'s exit code: 1 for a dry run that found a schema rollback without --allow-schema-rollback, and for a deploy
 * whose `--rebuild-index` (`rebuilt`) did not end with every one of those indexes built and complete, or did not learn it.
 * `requireIndexes` (`--require-indexes`): also for one that ended with any global index or projection not complete.
 */
export function deployExitCode(r: Pick<DeployResult, "schemaHistory" | "indexes" | "dryRun">, rebuilt: readonly string[] = [], requireIndexes = false): 0 | 1 {
  if (r.schemaHistory?.status === "rollback" && !r.schemaHistory.allowed) return 1;
  if (r.dryRun) return 0;
  const { outcome, built = [], open } = r.indexes ?? {};
  if (requireIndexes && open?.length) return 1;
  return rebuilt.every((name) => outcome && isComplete(outcome, name) && (outcome.state !== "ready" || built.some((b) => b.name === name))) ? 0 : 1;
}

/**
 * The multipart upload of a Worker script or version. `map`: the code's source map, sent as `<main_module>.map` (the
 * name the code's `sourceMappingURL` gives). `modules`: the other ES modules of a split build (`WorkerBuild.modules`),
 * each a part named as the main module imports it (`chunk-<hash>.js`, relative to it), with its own `<name>.map`.
 */
export function workerForm(metadata: WorkerMetadata & { logpush?: boolean; tail_consumers?: unknown[] }, code: string, map?: string, modules: readonly WorkerModule[] = []): FormData {
  const fd = new FormData();
  fd.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  const parts = new Set(["metadata"]);
  const add = (name: string, body: string, type: string) => {
    if (parts.has(name)) throw new Error(`workerForm: two parts named ${name}`);
    parts.add(name);
    fd.append(name, new Blob([body], { type }), name);
  };
  add(metadata.main_module, code, "application/javascript+module");
  if (map !== undefined) add(`${metadata.main_module}.map`, map, "application/source-map");
  for (const m of modules) {
    // A relative module name without `..`: what `import("./chunk-<hash>.js")` in the main module resolves to.
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.js$/.test(m.name)) throw new Error(`workerForm: invalid module name ${JSON.stringify(m.name)}`);
    add(m.name, m.code, "application/javascript+module");
    if (m.map !== undefined) add(`${m.name}.map`, m.map, "application/source-map");
  }
  return fd;
}

/**
 * The version that a Script PUT made and put in service: the `deployment_id` of its answer, which is that version's id without the hyphens
 * (docs/spikes/remote/evidence/r1-exports.json; wrangler reads it so too). Null when the answer has none.
 */
function versionOfPut(answer: { deployment_id?: unknown } | null | undefined): string | null {
  const m = /^([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/.exec(String(answer?.deployment_id));
  return m ? m.slice(1).join("-") : null;
}
/** How long the version may be looked up where that answer has none, retries included. */
const READ_BACK_MS = 15_000;

/** The version an unsplit deployment serves (one GET); null when it cannot tell. */
async function activeVersion(client: CfClient, worker: string, o: CfCallOptions = {}): Promise<string | null> {
  const d = await client.request<{ deployments: Array<{ versions: Array<{ version_id: string; percentage: number }> }> }>("GET", `/workers/scripts/${worker}/deployments`, undefined, o);
  const versions = d.success ? (d.result?.deployments?.[0]?.versions ?? []) : [];
  return versions.length === 1 ? versions[0]!.version_id : null;
}

/** The answer to a version upload: with the limits that the version has. */
type UploadedVersion = { id: string; number?: number; resources?: { script_runtime?: { limits?: UploadLimits } } };

const NAMESPACES_PAGE = 1000;

/**
 * The Worker as it is now. `versionsOnly`: existence and active versions only (one GET; a dry run reads nothing else).
 * Otherwise the deployments, DO namespaces, secrets and workers.dev route are read at once (they do not depend on each
 * other); a Worker that turns out not to exist ignores the other three. `settings`: also its `limits`, `placement` and
 * `observability` (`GET .../settings`, best effort).
 */
export async function fetchCurrentState(client: CfClient, worker: string, o: { versionsOnly?: boolean; settings?: boolean } = {}): Promise<CurrentState> {
  const deployments = client.request<{ deployments: Array<{ versions: Array<{ version_id: string; percentage: number }> }> }>("GET", `/workers/scripts/${worker}/deployments`);
  if (o.versionsOnly) {
    const d = await deployments;
    if (d.status === 404 || d.errors.some((e) => e.code === 10007)) return { exists: false, provisionedClasses: [], activeVersions: [] };
    if (!d.success) throw new CloudflareApiError(`GET /workers/scripts/${worker}/deployments`, d.status, d.errors);
    return { exists: true, provisionedClasses: [], activeVersions: listed(d.result?.deployments, `GET /workers/scripts/${worker}/deployments`)[0]?.versions ?? [] };
  }
  const [d, ns, secrets, sub, set] = await Promise.all([
    deployments,
    client.request<Array<{ id?: string; script?: string; class?: string }>>("GET", `/workers/durable_objects/namespaces?per_page=${NAMESPACES_PAGE}`),
    client.request<Array<{ name: string; type: string }>>("GET", `/workers/scripts/${worker}/secrets`),
    // Best effort: unreadable → the deploy sets the route as always.
    client.request<{ enabled?: boolean; previews_enabled?: boolean }>("GET", `/workers/scripts/${worker}/subdomain`).catch(() => null),
    // Best effort too: unreadable → ember.json's settings count as changed and go up with a Script PUT.
    o.settings ? client.request<WorkerSettings>("GET", `/workers/scripts/${worker}/settings`).catch(() => null) : null,
  ]);
  if (d.status === 404 || d.errors.some((e) => e.code === 10007)) return { exists: false, provisionedClasses: [], activeVersions: [] };
  if (!d.success) throw new CloudflareApiError(`GET /workers/scripts/${worker}/deployments`, d.status, d.errors);
  if (!ns.success) throw new CloudflareApiError("GET /workers/durable_objects/namespaces?per_page=1000", ns.status, ns.errors);
  if (!secrets.success) throw new CloudflareApiError(`GET /workers/scripts/${worker}/secrets`, secrets.status, secrets.errors);
  const history = listed(d.result?.deployments, `GET /workers/scripts/${worker}/deployments`);
  const namespaces = listed(ns.result, "GET /workers/durable_objects/namespaces");
  const secretList = listed(secrets.result, `GET /workers/scripts/${worker}/secrets`);
  // A list that may go on after its answer shows what the Worker has, not what it has not.
  const unlisted = namespaces.length >= NAMESPACES_PAGE ? "the account's list of Durable Object namespaces is longer than one answer" : null;
  const provisionedClasses = namespaces.filter((n) => n.script === worker && n.class).map((n) => n.class!);
  const shardNs = shardNamespaceOf(namespaces, worker);
  const s = sub?.success ? sub.result : null;
  const st = set?.success ? set.result : null;
  return {
    exists: true,
    provisionedClasses,
    activeVersions: history[0]?.versions ?? [],
    secrets: secretList.map((x) => x.name),
    shardNamespace: shardNs,
    ...(unlisted ? { unlisted } : {}),
    ...(s && typeof s.enabled === "boolean" ? { subdomain: { enabled: s.enabled, previews_enabled: s.previews_enabled === true } } : {}),
    ...(st ? { settings: settingsOf(st) } : {}),
  };
}

type WorkerSettings = { limits?: Record<string, unknown> | null; placement?: Record<string, unknown> | null; observability?: FullObservability | null; logpush?: boolean; tail_consumers?: unknown[] | null };

/** The fields of `GET .../settings` that an upload can send back (a placement's `status` and `last_analyzed_at` are read-only). */
function settingsOf(st: WorkerSettings): NonNullable<CurrentState["settings"]> {
  const some = (from: Record<string, unknown> | null | undefined, keys: string[]) => {
    const set = Object.fromEntries(keys.flatMap((k) => (from?.[k] ? [[k, from[k]]] : [])));
    return Object.keys(set).length ? set : undefined;
  };
  const limits = some(st.limits, ["cpu_ms", "subrequests"]);
  const placement = some(st.placement, ["mode", "region", "hostname", "host", "target"]);
  return { ...(limits ? { limits } : {}), ...(placement ? { placement } : {}), ...(st.observability ? { observability: st.observability } : {}), ...(st.logpush ? { logpush: true } : {}), ...(st.tail_consumers?.length ? { tail_consumers: st.tail_consumers } : {}) };
}

/** The id of `worker`'s `Shard` Durable Object namespace in a namespaces listing (catalog §7.3, m4), or null. */
const shardNamespaceOf = (list: ReadonlyArray<{ id?: string; script?: string; class?: string }>, worker: string): string | null =>
  list.find((n) => n.script === worker && n.class === "Shard" && typeof n.id === "string" && n.id)?.id ?? null;

/** The `Shard` namespace id of `worker` as listed now (a Worker this deploy created is listed only after its upload). */
async function listShardNamespace(client: CfClient, worker: string): Promise<string | null> {
  const r = await client.request<Array<{ id?: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  return r.success ? shardNamespaceOf(r.result ?? [], worker) : null;
}

export async function deploy(project: Project, opts: DeployOptions = {}): Promise<DeployResult> {
  // `--place-key-out`'s file, created at the Auth shards' decision: removed (while empty) when the deploy ends before writing it.
  const held: { file?: PlaceKeyFile } = {};
  try {
    return await deployOnce(project, opts, held);
  } finally {
    releasePlaceKeyOut(held.file);
  }
}

async function deployOnce(project: Project, opts: DeployOptions, held: { file?: PlaceKeyFile }): Promise<DeployResult> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const env = resolveEnv(project, opts.env);
  const c = project.config;
  const worker = workerName(c.project, env.name);

  // SSO by project name (sso.ts): resolve to the identity project's URL before building.
  const ssoName = parseAuthFrom(authSettings(project, env.name).from ?? "https://-");
  let ssoLink: { project: string; env: string; url: string } | null = null;
  if (ssoName) {
    if (opts.dryRun) project = withAuthFrom(project, env.name, `https://${ssoName.project}.resolved-from-registry.invalid`);
    else {
      const reg: SsoRegistry =
        opts.registry && opts.registry !== noopRegistry && "exec" in opts.registry
          ? (opts.registry as unknown as SsoRegistry)
          : await D1Registry.open(
              new CfClient({ accountId: opts.accountId ?? env.config.account ?? c.account ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? "", token: opts.token ?? resolveToken(), ...(opts.fetch ? { fetch: opts.fetch } : {}) }),
              registryName(opts.registryName),
              { create: false },
            );
      ssoLink = await resolveAuthFrom(reg, ssoName, env.name);
      project = withAuthFrom(project, env.name, ssoLink.url);
      log(`  auth: SSO from ${ssoLink.project}/${ssoLink.env} → ${ssoLink.url} (registry)`);
    }
  }

  let prepared = opts.prebuilt;
  if (!prepared) {
    const gen = await codegen(project);
    for (const w of gen.warnings) log(`warning: ${w}`);
    refuseAuthTodos(gen.loaded.authTodos);
    const build = await buildWorker(project, { outDir: join(project.stateDir, "build", env.name), env: env.name, loaded: gen.loaded, minify: true });
    prepared = { build, hasCrons: gen.manifest.crons.length > 0, crons: gen.manifest.crons, schemaVersion: gen.schema.version, schema: gen.schema as unknown as SchemaManifestLike, env: gen.manifest.env ?? [], projections: projectionsOf(gen.loaded), origins: originsOf(gen.loaded.app) };
  }
  const { build, hasCrons, schemaVersion } = prepared;
  // `todo()` left in ember/auth.config.ts (#238), one codegen did not reach too, before anything is written to the account.
  refuseAuthTodos(build.authTodos, build.authTodosLeft);
  // `.due()` (#247), `{ global: true }` (#248), projections (#249) or `.retain()` (#222) on a runtime without support for it: refused before anything is uploaded.
  const tables = prepared.schema as { tables?: Record<string, unknown> } | undefined;
  const unsupported = dueRuntimeProblem(tables, build.dueIndexes) ?? globalRuntimeProblem(tables, build.globalIndexes) ?? projectionRuntimeProblem(prepared.projections ?? [], build.projections) ?? retainRuntimeProblem(tables, build.coldRows) ?? rebuildProblem((tables as SchemaManifest | undefined) ?? null, opts.rebuildIndexes ?? [], prepared.projections);
  if (unsupported) throw new Error(unsupported);
  const adminOnly = workersDevAdminOnly(project, env.name);
  if (adminOnly && !runtimeAdminHost(project.dir)) throw new Error(`ember.json "workersDev": "admin" needs a newer @freecorps/ember-runtime (its package.json has no "ember": { "adminHost" }): on this one the workers.dev address would answer everything; nothing was uploaded`);
  // A `--prebuilt` deploy runs no codegen: the build's own copy of its auth refresh warnings (#358).
  if (opts.prebuilt) for (const w of build.authRefreshNotes ?? []) log(`warning: ${w}`);
  // External indexes: resources derived from the schema; prune when this env had (or has) some.
  const ai = planAiResources(prepared.schema ?? { tables: {} }, c.project, env.name);
  const hasAi = ai.vectorize.length + ai.aiSearch.length > 0;
  const aiPrune = hasAi || loadAiState(project, env.name).length > 0;
  const adminToken = adminTokenOf(env.name, opts.adminToken);
  const wait = opts.wait === true ? {} : opts.wait || undefined;
  if (wait && !adminToken && !opts.dryRun) throw new Error("--wait needs an admin token: set EMBER_ADMIN_TOKEN (or pass --admin-token).");
  // An explicit --url for --wait is checked before the upload, not after it. A dry run sends nothing.
  if (wait?.url && !opts.dryRun) checkCredentialUrl(wait.url);
  const message = opts.message ?? `ember deploy (schema ${schemaVersion.slice(0, 12)})`;
  const e2eeFlags = { ...(opts.allowE2eeMigration ? { migration: true } : {}), ...(opts.allowE2eeDowngrade ? { downgrade: true } : {}) };
  // #203: with a relaxing flag, a fresh token per deploy. The guard's preflight makes each checked shard record it, and
  // `EMBER_E2EE_ALLOW` carries it: a shard the guard never asked does not apply the allowance.
  const e2eeArmToken = e2eeFlags.migration || e2eeFlags.downgrade ? randomBytes(16).toString("base64url") : undefined;
  // EMBER_E2EE_ALLOW is the deploy's own (`--allow-e2ee-*`, bound to this schema): never a var of ember.json.
  if (env.config.vars && Object.hasOwn(env.config.vars, "EMBER_WORKERS_PLAN")) throw new Error("ember.json vars: EMBER_WORKERS_PLAN is set by ember deploy from ember.json's directory.paidPlan; remove it");
  if (env.config.vars && Object.hasOwn(env.config.vars, E2EE_ALLOW_VAR)) throw new Error(`ember.json vars: ${E2EE_ALLOW_VAR} is set by ember deploy from --allow-e2ee-migration / --allow-e2ee-downgrade; remove it`);
  if (env.config.vars && Object.hasOwn(env.config.vars, E2EE_SEEN_VAR)) throw new Error(`ember.json vars: ${E2EE_SEEN_VAR} is set by ember deploy (the app has used .e2ee()); remove it`);
  // EMBER_LOCAL_DEV marks `ember dev` (`LOCAL_DEV_EFFECT`): never on a deployed Worker.
  if (env.config.vars && Object.hasOwn(env.config.vars, LOCAL_DEV_VAR)) throw new Error(`ember.json vars: ${LOCAL_DEV_VAR} marks the Worker \`ember dev\` runs (${LOCAL_DEV_EFFECT}); remove it`);
  // A var is plain text in a committed file: whoever reads it could mint tokens. The message offers no command that
  // sets a secret: with the wrong name it would replace a generation, and end every link that one signed.
  const tokenVars = Object.keys(env.config.vars ?? {}).filter(isTokenSecretName);
  if (tokenVars.length) {
    const { bad } = tokenGenerations(tokenVars);
    throw new Error(
      `ember.json vars: ${tokenVars.join(", ")} would hold a key of ctx.tokens in a committed file; remove ${tokenVars.length === 1 ? "it" : "them"} and do not reuse the value. ` +
        `ember deploy generates ${TOKEN_SECRET} as a secret when the Worker has none, and \`ember keys rotate --tokens\` adds the next generation` +
        (bad.length ? `. ${notTokenNames(bad)}` : ""),
    );
  }
  for (const name of [AUTH_SHARDS_VAR, PLACE_KEY_SECRET]) if (env.config.vars && Object.hasOwn(env.config.vars, name)) throw new Error(`ember.json vars: ${name} is set by ember deploy from ember.shards (auth.config.ts); remove it`);
  if (env.config.vars && Object.hasOwn(env.config.vars, QUEUE_PARTITIONS_VAR)) throw new Error(`ember.json vars: ${QUEUE_PARTITIONS_VAR} is set by ember deploy from "queues.partitions"; remove it`);
  // EMBER_ACTIONS_<i> / EMBER_INDEXING_<i> / EMBER_QUEUE_DRAINING: the queue partitions' bindings, before any Cloudflare call.
  const dirVars = Object.keys(env.config.vars ?? {}).filter(isDirectoryReserved);
  if (dirVars.length) throw new Error(`ember.json vars: ${dirVars.join(", ")} ${dirVars.length === 1 ? "is a name" : "are names"} the shard catalog reserves (the EMBER_DIR prefix and EMBER_INSTANCE_ID are reserved for the secrets ember deploy writes; a var with a secret's name deletes the secret); rename or remove ${dirVars.length === 1 ? "it" : "them"}`);
  if (env.config.vars && Object.hasOwn(env.config.vars, GIDX_VAR)) throw new Error(`ember.json vars: ${GIDX_VAR} is set by ember deploy (the builds of the global indexes); remove it`);
  const partVars = Object.keys(env.config.vars ?? {}).filter(isPartitionReserved);
  if (partVars.length) throw new Error(`ember.json vars: ${partVars.join(", ")} ${partVars.length === 1 ? "is a name" : "are names"} ember deploy reserves for the queue partitions ("queues.partitions"); rename or remove ${partVars.length === 1 ? "it" : "them"}`);
  const repVars = Object.keys(env.config.vars ?? {}).filter(isReplicasReserved);
  if (repVars.length) throw new Error(`ember.json vars: ${repVars.join(", ")} ${repVars.length === 1 ? "is a name" : "are names"} ember deploy sets for .replicated() tables' pull layout (the bucket and the layout); remove ${repVars.length === 1 ? "it" : "them"}`);
  if (opts.directory && opts.replicas) throw new Error("internal: a deploy runs for one locked operation at most");
  const schemaHasE2ee = Object.values(((prepared.schema as { tables?: Record<string, { e2ee?: unknown }> } | undefined)?.tables ?? {})).some((t) => !!t.e2ee);
  const localAuth = build.auth?.kind === "local";
  const authCfg = authSettings(project, env.name);
  // Clients sign in at `auth.url`, the issuer of their tokens, so it has to be an address that answers them.
  const authElsewhere = `ember.json "workersDev": "admin" leaves nobody to sign in at the workers.dev address: ${isDerivedPreview(project, env.name) ? 'a preview has no other: set environments.preview.workersDev to "public"' : `set auth.url to the address clients use (or environments.${env.name}.workersDev to "public")`}`;
  if (adminOnly && localAuth && !authCfg.url) throw new Error(authElsewhere);
  const accountId = opts.accountId ?? env.config.account ?? c.account ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const filesOn = !!c.resources?.files;
  if (!filesOn && storesBlobs(prepared.schema as { tables?: Record<string, unknown> } | undefined)) {
    throw new Error('the schema has v.blob() fields, whose bodies go to the files bucket, and this project has none: every body above 16 KB would stay in its shard until the shard refuses more. Set "resources": { "files": true } in ember.json, or make the fields v.string() / v.bytes()');
  }
  const metricsOn = c.metrics?.enabled !== false;
  const metrics = metricsOn
    ? { dataset: c.metrics?.dataset ?? process.env.EMBER_METRICS_DATASET ?? DEFAULT_METRICS_DATASET, ...(c.metrics?.sample !== undefined ? { sample: c.metrics.sample } : {}) }
    : undefined;
  // Bindings installed components asked for (PLAN §12), e.g. the rateLimit component's Rate Limiting binding.
  const compManifest = (prepared.schema as { components?: Parameters<typeof componentBindings>[0] & Parameters<typeof componentQueues>[0] } | undefined)?.components;
  // Queues owned by components (hooks): created before the upload, bound as producers, consumed by this Worker.
  const compQueues = componentQueues(compManifest, c.project, env.name);
  const staleQueues = loadComponentQueueState(project, env.name).filter((n) => !compQueues.some((q) => q.queue === n));
  const plainBindings = componentBindings(compManifest, c.project, env.name);
  const compBindings = [...plainBindings, ...queueBindings(compQueues, plainBindings)];
  const queuePlan = compQueues.length || staleQueues.length ? { componentQueues: { current: compQueues.map((q) => q.queue), stale: staleQueues } } : {};
  const filesNames = filesOn ? { bucket: filesBucketName(c.project, env.name), queue: filesQueueName(c.project, env.name) } : undefined;
  // Action / indexing queues (deploy/partitions.ts): managed with `resources.actions`, with P > 1, or when this env has
  // (or had) external indexes, so a removed partition is found and deleted once empty. Other envs make no call here.
  const partitions = queuePartitions(project, env.name);
  const partSpec: PartitionSpec = { partitions, actions: !!c.resources?.actions, indexing: hasAi };
  const partStep = { queuePartitions: { partitions, queues: desiredPartitionQueues(c.project, env.name, partSpec).map((q) => q.name) } };
  let partPlan: { queuePartitions?: typeof partStep.queuePartitions } = partSpec.actions || partitions > 1 || aiPrune ? partStep : {};
  if (partitions > 1 && !partSpec.actions && !hasAi) log(`  note: queues.partitions is ${partitions} but this environment has no actions queue (resources.actions) nor external indexes: nothing to partition`);
  // ember.json `limits` / `placement`. The Worker's own are read too: what ember.json does not set is sent back as it is.
  const settings = workerSettings(project, env.name);
  const metaInput = {
    ...(accountId ? { accountId } : {}),
    project: c.project,
    env: env.name,
    compatibilityDate: c.compatibilityDate,
    ...(c.compatibilityFlags ? { compatibilityFlags: c.compatibilityFlags } : {}),
    ...(c.locationHint ? { locationHint: c.locationHint } : {}),
    // EMBER_RUNTIME_VERSION: the Ember release the Worker runs (apps show it); ember.json vars may override it.
    ...(() => {
      const version = runtimeVersion(project.dir);
      // `--allow-e2ee-*`: bound to this schema version (the shards apply it only while migrating to it) and to the
      // shards the guard checked (#203: each recorded this deploy's arm token in its preflight).
      const allow = formatE2eeAllow(schemaVersion, e2eeFlags, e2eeArmToken);
      // EMBER_WORKERS_PLAN (reserved, after ember.json's vars): the bucketed catalog's page caps (#351, 4b2-1).
      const paid = resolveDirectory(project, env.name).paidPlan ? { EMBER_WORKERS_PLAN: "paid" } : {};
      const vars = { ...(version ? { EMBER_RUNTIME_VERSION: version } : {}), ...(env.config.vars ?? {}), ...paid, ...(allow ? { [E2EE_ALLOW_VAR]: allow } : {}) };
      return Object.keys(vars).length ? { vars } : {};
    })(),
    ...(c.resources ? { resources: c.resources } : {}),
    // EMBER_E2EE_SEEN: sticky once a schema had `.e2ee()` (a shard not woken since may still hold sealed documents
    // after `.e2ee()` left the schema). A SECRET, not a var: uploads keep secrets (`keep_bindings`) whatever this one
    // sends, and the deploy reads their names without the admin API; the runtime's capabilities then say `e2ee`.
    ...(adminToken || opts.dashboardAdminToken || schemaHasE2ee
      ? { secrets: { ...(adminToken ? { EMBER_ADMIN_TOKEN: adminToken } : {}), ...(opts.dashboardAdminToken ? { EMBER_ADMIN_TOKEN_DASHBOARD: opts.dashboardAdminToken } : {}), ...(schemaHasE2ee ? { [E2EE_SEEN_VAR]: "1" } : {}) } }
      : {}),
    ...(localAuth ? { auth: true } : {}),
    ...(metrics ? { metrics } : {}),
    observability: workerObservability(c.observability),
    ...settings,
    ...(build.modules?.length ? { splitModules: true } : {}),
    ...(hasAi ? { aiIndexes: ai } : {}),
    ...(partitions > 1 ? { queuePartitions: partitions } : {}),
    ...(compBindings.length ? { componentBindings: compBindings } : {}),
  } as Omit<MetadataInput, "provisionedClasses">;
  /**
   * Local auth (PLAN §9): EMBER_AUTH_SECRET is generated on the first deploy and then only kept (`keep_bindings`):
   * re-sending it would log everybody out. EMBER_AUTH_URL (issuer / baseURL) is a plain var sent every time.
   */
  const withAuth = (input: typeof metaInput, current: CurrentState, url: string, shards: AuthShardsDecision = { vars: {} }) => {
    if (!localAuth) return { input, generated: false };
    const vars = { ...(input.vars ?? {}), ...shards.vars };
    vars.EMBER_AUTH_URL ??= url;
    const secrets: Record<string, string> = { ...("secrets" in input ? input.secrets : {}), ...(shards.placeKey ? { [PLACE_KEY_SECRET]: shards.placeKey } : {}) };
    const generated = !(current.secrets ?? []).includes("EMBER_AUTH_SECRET");
    if (generated) secrets.EMBER_AUTH_SECRET = randomBytes(32).toString("base64url");
    return { input: { ...input, vars, ...(Object.keys(secrets).length ? { secrets } : {}) }, generated };
  };

  /**
   * Files (PLAN §7): EMBER_STORAGE_SECRET (proxy download signatures) is generated once and kept; S3 credentials
   * enable presigned URLs (see `r2Credentials`). EMBER_PUBLIC_URL makes proxy URLs absolute.
   */
  type FilesCreds = NonNullable<DeployResult["files"]>["credentials"];
  const withFiles = async <T extends { vars?: Record<string, string>; secrets?: Record<string, string> }>(input: T, current: CurrentState, publicUrl: string | null, client: CfClient | null): Promise<{ input: T; credentials: FilesCreds }> => {
    if (!filesOn) return { input, credentials: "none" };
    const secrets: Record<string, string> = { ...(input.secrets ?? {}) };
    const vars = { ...(input.vars ?? {}) };
    if (publicUrl) vars.EMBER_PUBLIC_URL ??= publicUrl;
    const has = (n: string) => (current.secrets ?? []).includes(n);
    // Any generation counts (`ember keys rotate --files` adds EMBER_STORAGE_SECRET_R<n> and may drop generation 0).
    if (!(current.secrets ?? []).some((n) => /^EMBER_STORAGE_SECRET(_R\d+)?$/.test(n))) secrets.EMBER_STORAGE_SECRET = randomBytes(32).toString("base64url");
    let credentials: FilesCreds = "none";
    // `EMBER_FILES_MODE: "proxy"` in the environment's `vars`: the Worker signs with no credential, so none is made, nor sent from the shell
    // (#1076). One it already has stays as it is, for a deploy without the variable; an environment that never had one gets it then.
    const proxied = vars.EMBER_FILES_MODE === "proxy";
    const envKey = process.env.EMBER_R2_ACCESS_KEY_ID;
    const envSecret = process.env.EMBER_R2_SECRET_ACCESS_KEY;
    let creds = proxied ? undefined : (opts.r2Credentials ?? (envKey && envSecret ? { accessKeyId: envKey, secretAccessKey: envSecret } : undefined));
    if (creds) credentials = "provided";
    else if (has("EMBER_R2_ACCESS_KEY_ID") && has("EMBER_R2_SECRET_ACCESS_KEY")) credentials = "kept";
    else if (client && !proxied) {
      creds = (await createR2Credentials(client, filesNames!.bucket, worker)) ?? undefined;
      if (creds) credentials = "created";
    }
    if (creds) {
      secrets.EMBER_R2_ACCESS_KEY_ID = creds.accessKeyId;
      secrets.EMBER_R2_SECRET_ACCESS_KEY = creds.secretAccessKey;
    }
    return { input: { ...input, vars, ...(Object.keys(secrets).length ? { secrets } : {}) }, credentials };
  };

  /**
   * `ctx.tokens` (docs/design/routing.md §2.4): `EMBER_TOKEN_SECRET` is generated when the Worker has no generation of
   * it, whether the app mints tokens yet or not, and then only kept: another one would end every link already sent.
   */
  const withTokens = <T extends { secrets?: Record<string, string> }>(input: T, current: CurrentState): T =>
    (current.secrets ?? []).some(isTokenSecretName) ? input : { ...input, secrets: { ...(input.secrets ?? {}), [TOKEN_SECRET]: newTokenSecret() } };

  const adminHost = <T extends { vars?: Record<string, string> }>(input: T, host: string): T => (adminOnly ? { ...input, vars: { ...input.vars, [ADMIN_HOST_VAR]: host } } : input);

  /**
   * Schema rollback check (schema-history.ts). No registry history: nothing to check (as before the check existed).
   * No Worker: a first deploy (or one after `ember destroy`, which deletes the shards), so no shard can roll back.
   */
  const schemaCheck = async (registry: ProjectRegistry, worker: { exists: boolean; split: boolean }): Promise<SchemaHistoryCheck | undefined> => {
    if (!registry.deployHistory) return undefined;
    if (!worker.exists) return { status: "ok", reason: "first-deploy" };
    return checkSchemaHistory(() => registry.deployHistory!(c.project, env.name), schemaVersion, { allowed: !!opts.allowSchemaRollback, split: worker.split });
  };
  const reportSchemaHistory = (check: SchemaHistoryCheck | undefined, dryRun: boolean) => {
    if (check?.status === "unchecked") log(`  ${schemaHistoryWarning(check.reason)}`);
    if (check?.status !== "rollback") return;
    if (!check.allowed && !dryRun) throw new SchemaRollbackError(check, env.name);
    for (const l of schemaRollbackLines(check.rollback, { env: env.name, allowed: check.allowed, dryRun })) log(`  ${l}`);
  };
  /**
   * A dry run uploads nothing and needs no credentials. It reads the deploy history (read-only: no registry DDL,
   * nothing created) only with a token at hand (option or CLOUDFLARE_API_TOKEN / CF_API_TOKEN; it never runs wrangler).
   */
  const dryRunSchemaHistory = async (): Promise<SchemaHistoryCheck | undefined> => {
    if (opts.registry === false) return undefined;
    const token = opts.token ?? process.env.CLOUDFLARE_API_TOKEN ?? process.env.CF_API_TOKEN;
    const client = accountId && token ? new CfClient({ accountId, token, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}) }) : null;
    let registry = opts.registry;
    if (!registry) {
      if (!client) return { status: "unchecked", reason: "a dry run reads the registry's deploy history only with CLOUDFLARE_API_TOKEN (or CF_API_TOKEN) and an account set" };
      try {
        const name = registryName(opts.registryName);
        // No registry yet: no deploy was ever recorded in this account.
        if (!(await findDatabase(client, name))) return undefined;
        registry = await D1Registry.open(client, name, { create: false, ddl: false });
      } catch (e) {
        return { status: "unchecked", reason: `the registry could not be opened (${(e as Error).message})` };
      }
    }
    let worker = { exists: true, split: false };
    if (client) {
      try {
        const live = await fetchCurrentState(client, workerName(c.project, env.name), { versionsOnly: true });
        worker = { exists: live.exists, split: live.activeVersions.length > 1 };
      } catch (e) {
        // Not "no such Worker" (that is `exists: false`): a token that cannot read Workers, an outage. Without knowing
        // whether the Worker exists, a first deploy would be reported as a rollback, so nothing is concluded.
        return { status: "unchecked", reason: `the Worker's current deployment could not be read (${(e as Error).message})` };
      }
    }
    return schemaCheck(registry, worker);
  };

  const schemaTables = ((prepared.schema as { tables?: Record<string, TableManifest> } | undefined)?.tables ?? {}) as Record<string, TableManifest>;
  const schemaReplicated = Object.values(schemaTables).some((t) => t.replicated);

  if (opts.dryRun) {
    // No API calls: the plan assumes the Worker does not exist yet (the real run fetches the current state).
    const none: CurrentState = { exists: false, provisionedClasses: [], activeVersions: [], secrets: [] };
    const { input: authed } = withAuth(metaInput, none, authCfg.url ?? `https://${worker}.<subdomain>.workers.dev`);
    const { input } = await withFiles(withTokens(adminHost(authed, `${worker}.<subdomain>.workers.dev`), none), none, adminOnly ? null : `https://${worker}.<subdomain>.workers.dev`, null);
    const { metadata, createdClasses } = buildMetadata({ ...input, provisionedClasses: [] });
    const plan = planDeploy({ worker, current: none, metadata, createdClasses, hasCrons, ...(prepared.crons ? { crons: prepared.crons } : {}), authJwks: localAuth, ...(filesNames ? { files: filesNames } : {}), ...(hasAi ? { ai } : {}), aiPrune, ...queuePlan, ...partPlan, ...(opts.gradual !== undefined ? { gradual: opts.gradual } : {}) });
    printPlan(plan, build, log, true);
    const notVars = missingEnv(prepared.env ?? [], Object.keys(metaInput.vars ?? {}));
    if (notVars.length) log(`  env: ${notVars.join(", ")} (defineApp({ env })) not in ember.json vars; a real deploy checks the Worker's secrets for ${notVars.length === 1 ? "it" : "them"}`);
    // (Which secrets the Worker has is not known here: a var that ember.json does not set may be one.)
    for (const w of deployOrigins(prepared.origins, metaInput.vars ?? {}, notVars, { env: env.name, allowMissing: opts.allowMissingEnv })) log(`  origins: ${w}`);
    // `.replicated()` tables: the layout, its bucket and the floor need global:main's status and R2, which a dry run does
    // not touch: the real deploy decides them (and refuses there, before uploading, when the floor says so).
    if (schemaReplicated) log("  replicas: the layout is decided by the real deploy (it reads the registry and global:main, and creates the R2 bucket)");
    if (Object.values(schemaTables).some((t) => t.global?.length)) log("  global indexes: their builds are decided by the real deploy (it reads the registry and the versions in service; one that adds or rebuilds an index goes live twice)");
    if (build.authShards) log(`  auth shards: ember.shards ${build.authShards.n}${build.authShards.locationHint ? ` (${build.authShards.locationHint})` : ""} is checked by the real deploy (it reads the Worker; the first deploy at N > 1 generates EMBER_AUTH_PLACE_KEY)`);
    const schemaHistory = await dryRunSchemaHistory();
    reportSchemaHistory(schemaHistory, true);
    return { plan: { ...plan, metadata: redactMetadata(plan.metadata) }, versionId: null, url: null, dryRun: true, ...(schemaHistory ? { schemaHistory } : {}) };
  }

  if (!accountId) throw new Error(`No Cloudflare account: set "account" in ember.json or CLOUDFLARE_ACCOUNT_ID.`);
  const client = new CfClient({
    accountId,
    token: opts.token ?? resolveToken(),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  });

  const registry = opts.registry === false ? noopRegistry : (opts.registry ?? (await D1Registry.open(client, registryName(opts.registryName), { log })));
  if (registry !== noopRegistry) await registry.claim({ project: c.project, env: env.name, worker, fingerprint: ensureFingerprint(project), repo: gitRemote(project.root) });
  if (registry.databaseId) metaInput.registryId = registry.databaseId;
  // Vectorize namespace headroom (PLAN §6): shards per kind from the catalog vs 50k namespaces per index.
  if (ai.vectorize.some((v) => v.shardIsolation === "namespace") && "exec" in registry) {
    try {
      const rows = await (registry as unknown as SsoRegistry).exec("SELECT kind, COUNT(*) AS n FROM shards WHERE project = ? AND env = ? GROUP BY kind", c.project, env.name);
      const tables = (prepared.schema as { tables: Record<string, { shard?: { name: string } }> } | undefined)?.tables ?? {};
      const kinds = Object.fromEntries(Object.entries(tables).map(([t, x]) => [t, x.shard?.name ?? "global"]));
      for (const w of namespaceWarnings(ai, kinds, Object.fromEntries(rows.map((r) => [String(r.kind), Number(r.n)])))) log(`  warning: ${w}`);
    } catch {
      // the catalog is advisory here
    }
  }


  let current = await fetchCurrentState(client, worker, { settings: true }).catch((e: unknown) => {
    if (e instanceof UnlistedError) e.message = `${worker} was not deployed, and no secret of it was made or changed. ${e.message}`;
    throw e;
  });
  if (current.exists && !current.settings) log("  warning: the Worker's settings could not be read: what was set outside ember.json (a CPU or subrequest limit, a placement, Logpush, tail consumers, traces) may be reset by this deploy");
  const readVersion = versionReader(client, worker);
  // One that Ember was never deployed to (bare-worker.ts) is no Worker for every step below: its secrets are all that stays.
  if (current.exists && !opts.directory && !opts.replicas && "exec" in registry) {
    const reg = registry as unknown as SsoRegistry;
    const found = await bareWorker({ current, worker, project: c.project, env: env.name, exec: (sql, ...p) => reg.exec(sql, ...p), readVersion });
    const secrets = current.secrets ?? [];
    if (found.bare) {
      log(`  ${worker} exists, without Ember on it: a new environment${secrets.length ? `, which keeps its secret${secrets.length === 1 ? "" : "s"} ${secrets.join(", ")}` : ""}`);
      current = { exists: false, provisionedClasses: [], activeVersions: [], secrets };
    } else if (found.doubt !== undefined) {
      log(`  warning: ${worker} exists without Ember on it as far as can be told, but it may have been deployed before (${found.doubt}), so it is taken for an old environment, on the global shard layout. If it is a new one, move it with \`ember shards directory migrate --env ${env.name} --yes\` once this deploy is done`);
    }
  }
  // `ember env`: a name is a secret (on the Worker) or a var (ember.json), never both.
  const clash = Object.keys(env.config.vars ?? {}).filter((n) => (current.secrets ?? []).includes(n));
  if (clash.length) throw new Error(`${clash.join(", ")}: set both as a secret on ${worker} and as a var in ember.json (environments.${env.name}.vars); remove one (\`ember env rm <name>\` or \`ember env rm <name> --var\`)`);
  // Uploads keep the Worker's secrets (`keep_bindings`), so one set outside ember (wrangler, the dashboard) would turn
  // the rate limiter off in this version too. Before anything is created or uploaded.
  if ((current.secrets ?? []).includes(LOCAL_DEV_VAR)) {
    throw new Error(`${worker} has a secret ${LOCAL_DEV_VAR}, which marks the Worker \`ember dev\` runs (${LOCAL_DEV_EFFECT}) and every upload keeps; delete it (\`wrangler secret delete ${LOCAL_DEV_VAR} --name ${worker}\`) and deploy again`);
  }
  // Declared env vars (`defineApp({ env })`): a Worker secret, an ember.json var or one this deploy sends. Checked before
  // anything is created or uploaded. A first deploy cannot have secrets yet (they live on the Worker): it warns.
  const unset = missingEnv(prepared.env ?? [], [...(current.secrets ?? []), ...Object.keys(metaInput.vars ?? {}), ...Object.keys(("secrets" in metaInput ? metaInput.secrets : undefined) ?? {})]);
  if (unset.length) {
    if (current.exists && !opts.allowMissingEnv) throw new MissingEnvError(unset, worker, env.name);
    log(
      `  warning: ${unset.join(", ")} (defineApp({ env })) ${unset.length === 1 ? "is" : "are"} not set on ${worker}${current.exists ? " (--allow-missing-env)" : " (a first deploy: set them right after it with `ember env set <NAME> --env " + env.name + "`)"}; actions reading ${unset.length === 1 ? "it" : "them"} throw EnvMissing`,
    );
  }
  // `defineApp({ origins })`: every entry an exact origin, as far as it can be known here.
  const sent = ("secrets" in metaInput ? metaInput.secrets : undefined) ?? {};
  for (const w of deployOrigins(prepared.origins, metaInput.vars ?? {}, [...(current.secrets ?? []), ...Object.keys(sent)], { env: env.name, allowMissing: opts.allowMissingEnv })) log(`  warning: defineApp({ origins }): ${w}`);
  // Before anything is created or uploaded (R2 credentials, queues, the Worker): a schema rollback stops here.
  const schemaHistory = await schemaCheck(registry, { exists: current.exists, split: current.activeVersions.length > 1 });
  reportSchemaHistory(schemaHistory, false);
  let workersDev: string | null = null;
  const subdomain = async () => {
    const sub = await client.request<{ subdomain?: string }>("GET", "/workers/subdomain");
    return sub.success && sub.result?.subdomain ? `https://${worker}.${sub.result.subdomain}.workers.dev` : null;
  };
  /**
   * Where the deploy asks the Worker in service. With `workersDev: "admin"` that is the workers.dev address, which is there for it, rather
   * than `auth.url`, where the app's own server may stand and pass on only what clients call; unless the address is still off.
   */
  const inService = async (): Promise<string | null> => opts.e2eeGuardUrl ?? wait?.url ?? (adminOnly && workersDevOn ? workersDev : null) ?? authCfg.url ?? (workersDev ??= await subdomain());
  let workersDevOn = current.subdomain?.enabled !== false;
  if (adminOnly) {
    workersDev = await subdomain();
    // Never deployed as if the setting were not there: the address would answer everything.
    if (!workersDev) throw new Error(`"workersDev": "admin": the account's workers.dev subdomain could not be read, or it has none; nothing was uploaded`);
    if (localAuth && new URL(authCfg.url!).hostname.replace(/\.$/, "") === new URL(workersDev).hostname) throw new Error(authElsewhere);
    if (localAuth && "exec" in registry) {
      const there = await linkedAt(registry as unknown as SsoRegistry, `${c.project}/${env.name}`, workersDev);
      if (there.length) throw new Error(`"workersDev": "admin" would end the sign-in of ${there.join(", ")}: ${there.length === 1 ? "its" : "their"} auth.from names this project, and was resolved to ${workersDev}. Set auth.from to ${authCfg.url} there and deploy ${there.length === 1 ? "it" : "them"} first; nothing was uploaded`);
    }
  }
  // Auth shards (#217 c6d, deploy/auth-shards.ts): N sticky, the place key generated once; refused here, before any write.
  const authShards = localAuth
    ? await decideAuthShards({
        want: build.authShards,
        exists: current.exists,
        secrets: current.secrets ?? [],
        live: () => liveAuthShards(client, worker, current.activeVersions.map((v) => v.version_id)),
        gradual: opts.gradual !== undefined,
        ...(opts.placeKeyOut !== undefined ? { placeKeyOut: opts.placeKeyOut } : {}),
        interactive: opts.interactive ?? interactive(),
        env: env.name,
        ...(adminToken
          ? {
              records: async () => {
                const url = await inService();
                if (!url) throw new Error("auth: no deployment URL to read the Auth shards' boot records: pass --url; nothing was uploaded");
                return authShardsStatus({ url, adminToken, headers: { "x-ember-env": env.name }, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
              },
            }
          : {}),
      })
    : { vars: {} };
  if (authShards.placeKeyFile) held.file = authShards.placeKeyFile;
  if (build.authShards && build.auth?.kind === "local" && build.auth.profileSync !== false && build.auth.syncShard === "global:main") {
    log(`  warning: profile sync delivers every user change to global:main, one mutation each (≈ 1,000/s, shared with all it serves): with ${build.authShards.n} Auth shards, sign-ups above that queue there (D-c16); set auth.syncShard in ember.json to another shard`);
  }
  // `.e2ee()` guards (docs/design/e2ee.md §7.1), also before anything is created or uploaded: every shard of the
  // catalog plans this schema (with the flags) against its documents. Apps without `.e2ee()` (and no flag) skip it.
  let e2eeReport: E2eeGuardReport | undefined;
  const e2eeSchema = Object.values(schemaTables).some((t) => t.e2ee) || !!e2eeFlags.migration || !!e2eeFlags.downgrade;
  // A schema without `.e2ee()` is checked too when the Worker carries the marker (the app used `.e2ee()`: dropping it
  // over sealed documents is `remove`), and the guard runs (and warns) as for an `.e2ee()` schema. An app with neither
  // makes no call at all (no capabilities, no workers.dev lookup). A Worker that had `.e2ee()` before the marker
  // existed gets it on its next deploy with `.e2ee()`; until then each shard still refuses `remove` when it wakes.
  const seenBefore = (current.secrets ?? []).includes(E2EE_SEEN_VAR);
  // A relaxing flag needs every shard checked: its allowance (`EMBER_E2EE_ALLOW`) applies to every shard on this
  // schema version, so an unchecked one would take the relaxed change (a downgrade, a reshape) unasked. Without a
  // flag an unchecked shard is only a warning: it refuses a refused change itself when it wakes (MigrationRefused).
  const relaxing = [e2eeFlags.migration ? "--allow-e2ee-migration" : "", e2eeFlags.downgrade ? "--allow-e2ee-downgrade" : ""].filter(Boolean);
  // Set only when the guard asked every shard of the registry catalog, through the Worker being deployed, and none
  // refused: the one way an allowance is uploaded (checked below, before anything is created or uploaded).
  let e2eeCovered = false;
  if (current.exists && (e2eeSchema || seenBefore) && prepared.schema) {
    const notChecked = (why: string) => {
      if (relaxing.length) throw new E2eeCoverageError(relaxing, [{ shard: "*", error: why }], env.name);
      log(`  warning: e2ee deploy guard not checked (${why}); without --allow-e2ee-* a shard still refuses an .e2ee() change over its documents when it wakes (MigrationRefused), and \`ember deploy --preflight\` asks them`);
    };
    const base = await inService();
    if (!adminToken) notChecked("no EMBER_ADMIN_TOKEN");
    else if (!base) notChecked("no deployment URL: pass --url");
    else {
      const reg = "exec" in registry ? (registry as unknown as SsoRegistry) : null;
      e2eeReport = await e2eeDeployGuard({
        url: base,
        adminToken,
        schema: prepared.schema as unknown as { version: string },
        e2eeAllow: e2eeFlags,
        // The registry's rows (keyset pages, sentinels dropped, catalog §6.2); the guard adds global:main and the
        // runtime's `kinds=all` stream itself, on the pinned version, warning (or failing closed) when it cannot be read.
        ...(reg ? { catalog: () => registryShards((sql, ...p) => reg.exec(sql, ...p), c.project, env.name) } : {}),
        // A bucketed environment's registry losses, merged with the root's (§4.4; review A on #365, m3).
        ...(reg
          ? {
              registryLosses: () => directoryLosses((sql, ...p) => reg.exec(sql, ...p), c.project, env.name),
            }
          : {}),
        // With a flag, the plans must come from this Worker (the URL can be any `--url`): the capabilities call must
        // answer as one of the script's active versions (Cloudflare API) and each shard is asked on that version.
        ...(relaxing.length ? { bind: { worker, versions: current.activeVersions.map((v) => v.version_id) } } : {}),
        // #203: the arm token the checked shards record (the allowance binds to them), the planner this CLI's rules
        // need, and global:main's own catalog unioned with the registry's (fail closed with a flag when unreadable).
        ...(e2eeArmToken ? { arm: e2eeArmToken } : {}),
        plannerVersion: E2EE_PLANNER_VERSION,
        directory: true,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        log,
      });
      if (e2eeReport.tooOld) notChecked("the deployed runtime has no preflight endpoint");
      throwE2eeRefusals(e2eeReport, env.name);
      if (relaxing.length && e2eeReport.unchecked.length) throw new E2eeCoverageError(relaxing, e2eeReport.unchecked, env.name);
      // No catalog (`registry: false`): only global:main was asked, so the other shards are unknown, not checked.
      if (relaxing.length && !e2eeReport.complete) {
        throw new E2eeCoverageError(relaxing, [{ shard: "+", error: "no shard catalog for this environment (the registry is off: registry: false), so only global:main was asked" }], env.name, "Deploy with the registry (its shard catalog lists every shard), or without the flag.");
      }
      e2eeCovered = relaxing.length > 0 && e2eeReport.complete;
      for (const u of e2eeReport.unchecked) log(u.shard === "*" ? `  warning: e2ee deploy guard not checked (${u.error}); each shard still refuses an .e2ee() change over its documents when it wakes` : `  warning: e2ee deploy guard: ${u.shard} not checked: ${u.error}`);
      // Without a relaxing flag, incomplete coverage does not stop the deploy (an unreachable shard would block every
      // deploy), but it is said loudly: those shards fail closed, refusing a refused change when they wake
      // (MigrationRefused, out of service until a deploy that fixes it), never running it over their documents.
      const missed = e2eeReport.unchecked.filter((u) => u.shard !== "*");
      // `shards`: those asked; a shard outside the registry catalog was not asked (still listed as not checked).
      const total = e2eeReport.shards + missed.filter((u) => u.error === "not in the registry catalog").length;
      const accepted = total - missed.length;
      if (missed.length) {
        log(`  WARNING: e2ee deploy guard checked ${accepted} of ${total} shard(s); ${missed.length} not checked (above). Deploying anyway (no --allow-e2ee-* flag, so no allowance is sent): a shard among them whose documents refuse the .e2ee() change stops with MigrationRefused when it wakes, until a deploy that fixes it. Ask them with \`ember deploy --preflight --env ${env.name}\` once they answer.`);
      }
      if (!e2eeReport.tooOld && accepted > 0) log(`  e2ee: ${accepted} shard(s) accept the .e2ee() changes${e2eeFlags.migration || e2eeFlags.downgrade ? ` (${[e2eeFlags.migration ? "--allow-e2ee-migration" : "", e2eeFlags.downgrade ? "--allow-e2ee-downgrade" : ""].filter(Boolean).join(" ")})` : ""}`);
    }
  }
  // §2.6, D-b22: a changed claimsVersion, read against the deployed Auth DO before anything is uploaded (warnings only).
  // `ember.refresh` mode "worker": the claims version the build carries (a `--prebuilt` one too).
  const refreshOpts = build.authRefresh;
  // get-session-worker.md G8, §4: whether the Worker answers /get-session, for every deploy in mode "worker".
  if (refreshOpts) for (const line of getSessionLines(refreshOpts)) log(`  ${line}`);
  if (refreshOpts === undefined && build.auth?.kind === "local" && current.exists) {
    // What to do about it depends on why the build has none (a build from an older CLI says neither).
    const why =
      build.authRefreshMissing === "auth-package"
        ? "the project's @freecorps/ember-auth has no authRefreshOptions: upgrade it to the CLI's version"
        : build.authRefreshMissing === "not-evaluated"
          ? "the build did not evaluate ember/auth.config.ts: pass codegen's `loaded` to buildWorker"
          : "the build carries no refresh options: rebuild it with this CLI's buildWorker";
    log(`  warning: auth claimsVersion not checked (${why})`);
  } else if (refreshOpts && current.exists) {
    const base = await inService();
    if (!adminToken || !base) log(`  warning: auth claimsVersion not checked (${!adminToken ? "no EMBER_ADMIN_TOKEN" : "no deployment URL: pass --url"})`);
    else for (const w of await claimsVersionWarnings({ url: base, adminToken, refresh: refreshOpts, env: env.name, ...(opts.fetch ? { fetch: opts.fetch } : {}) })) log(`  ${w}`);
  }
  // The allowance is never built for an upload the guard did not fully check (CodeRabbit advisory a, round 7): a
  // schema-less prebuilt input (nothing to plan), a first deploy (no Worker to ask), or any path above that did not
  // set `e2eeCovered`.
  if (relaxing.length && !e2eeCovered) {
    const why = !current.exists
      ? { error: `${worker} is not deployed yet, so there is no shard to ask (and no sealed document for the allowance to relax)`, hint: "Deploy without the flag." }
      : !prepared.schema
        ? { error: "the prebuilt input has no schema manifest, so the shards cannot plan it", hint: "Pass the prebuilt input's schema (ember codegen's manifest), or deploy without the flag." }
        : { error: "the deploy guard did not run", hint: "Deploy without the flag." };
    throw new E2eeCoverageError(relaxing, [{ shard: "*", error: why.error }], env.name, why.hint);
  }
  // Action / indexing queues: the bindings of the versions serving traffic (read once, when needed): a removed partition
  // one of them binds is not deleted, and an env that manages no queue now still looks for its partitions while a
  // live version binds them (or EMBER_QUEUE_DRAINING says removed ones remain). Unreadable there: the step runs anyway,
  // so the scan keeps every removed partition (unknown = still bound) and the new version keeps EMBER_QUEUE_DRAINING;
  // skipping it would drop the marker and orphan them.
  let liveRead: Promise<LiveBindings | null> | undefined;
  const liveBindings = () => (liveRead ??= current.exists ? activeVersionBindings(readVersion, worker, current.activeVersions.map((v) => v.version_id)) : Promise.resolve(null));
  if (!partPlan.queuePartitions && current.exists) {
    try {
      const b = await liveBindings();
      if (b && bindsPartitions(b)) {
        partPlan = partStep;
        log(`  queues: a live version of ${worker} binds queue partitions (or removed ones still drain); looking for them`);
      }
    } catch (e) {
      partPlan = partStep;
      log(`  warning: the live version of ${worker} could not be read (${(e as Error).message}); looking for queue partitions anyway (any removed one is kept)`);
    }
  }
  // Reads only, before the metadata: refuses above the account's queue limit or over a partition another script
  // consumes before any queue is created or the Worker uploaded.
  const partState: PartitionState | null = partPlan.queuePartitions
    ? await scanPartitionQueues(client, c.project, env.name, partSpec, { worker, liveQueues: () => liveBindings().then((b) => b?.queues ?? null), log })
    : null;
  const draining = partState?.removed.length ? { queueDraining: drainingValue(c.project, env.name, partState.removed) } : {};
  let authUrl: string | null = null;
  if (localAuth) {
    authUrl = authCfg.url ?? (workersDev ??= await subdomain());
    if (!authUrl) throw new Error(`auth: no public URL for ${worker} (no workers.dev subdomain): set "auth": { "url": ... } in ember.json`);
    authUrl = authUrl.replace(/\/+$/, "");
  }
  // `.replicated()` tables (D-73, §11): the layout this deploy sends, decided before anything is created or uploaded
  // (the floor refuses here); then the bucket, and the cost notes (PLAN §22 L5) for the layout it runs.
  const repReg = "exec" in registry ? (registry as unknown as SsoRegistry) : null;
  const rexec = repReg ? (sql: string, ...p: unknown[]) => repReg.exec(sql, ...p) : null;
  let replicas: ReplicasDecision & { bucket?: string; created?: boolean } = { layout: null, reason: "no .replicated() tables" };
  if (schemaReplicated || opts.replicas || rexec) {
    const registryLayout = rexec ? await readReplicasLayout(rexec, c.project, env.name) : null;
    if (schemaReplicated || opts.replicas || registryLayout) {
      const previous = rexec ? await readPreviousReplicated(rexec, c.project, env.name, current.exists) : current.exists ? null : false;
      // An `ember replicas migrate` on record (its own deploys aside): unfinished (its lock broken with --unlock), its
      // `rep_layout` (written before the resume, review A-M2) cannot tell whether the resume committed, so only
      // global:main's answer decides; ended, a pause a restore brought back is reported (review A-m6).
      const migration = rexec && !opts.replicas ? await readMigrationStep(rexec, c.project, env.name) : null;
      const unfinished = migration !== null && migration !== "done" && migration !== "aborted" ? migration : null;
      // global:main's status on an existing Worker unless the registry records the committed layout (with no migration
      // left unfinished) or that no deploy had replicated tables: it reports a commit the registry missed (the floor)
      // and tells an older CLI's deploys.
      const readStatus = current.exists && (unfinished !== null || (registryLayout !== "pull" && (previous !== false || !rexec)));
      const statusUrl = (readStatus || migration !== null) && adminToken ? await inService() : null;
      const status = readStatus && statusUrl && adminToken ? await readReplicasStatus({ url: statusUrl, adminToken, env: env.name, ...(opts.fetch ? { fetch: opts.fetch } : {}) }) : null;
      if (unfinished) {
        if (status?.layout !== "pull") throw new ReplicasFloorError(`${env.name}: ember replicas migrate did not finish (step ${unfinished}) and global:main ${status ? `reports the ${status.layout ?? "push"} layout` : "could not be read"}: finish it with \`ember replicas migrate --env ${env.name} --yes\` or undo it with \`--abort --yes\` before deploying; nothing was uploaded`);
        log(`  warning: ember replicas migrate did not record its end (step ${unfinished}), and global:main reports the pull layout committed: this deploy keeps pull; run \`ember replicas migrate --env ${env.name} --yes\` to record it (it clears the pause if one is left)`);
      } else if (migration !== null && statusUrl && adminToken) {
        const paused = await readReplicasPause({ url: statusUrl, adminToken, env: env.name, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
        if (paused) log(`  warning: replicated writes in ${env.name} are paused (since ${new Date(paused.at).toISOString()}, ${paused.refused} commit attempt(s) refused) although ember replicas migrate ${migration === "done" ? "finished" : "was aborted"} (a restore of global:main into its window?): ${migration === "done" ? "global:main clears it at boot when R2's marked head is of the lineage the migration verified; otherwise verify, then resume: POST /api/_ember/replicas/migration/verify, then POST /api/_ember/replicas/migration { resume: true }" : `clear it with \`ember replicas migrate --env ${env.name} --abort --yes\``}`);
      }
      replicas = decideReplicasLayout({ schemaReplicated, registryLayout, runtimeSupports: (build.replicasLayout ?? 0) >= 1, ...(opts.replicas ? { migrate: { layout: opts.replicas.layout } } : {}), previous, status, workerExists: current.exists }, env.name);
      if (replicas.layout) {
        const bucket = replicasBucketName(c.project, env.name);
        const got = await ensureReplicasBucket(client, bucket);
        if (typeof got === "object") {
          // A new environment without R2 stays on push (D-73 Q3); a committed layout or migrate's deploy cannot.
          if (replicas.fresh) {
            log(`  warning: R2 is not available to this token (${got.unavailable}): .replicated() tables stay on push; enable R2 and run \`ember replicas migrate --env ${env.name} --yes\``);
            replicas = { layout: null, reason: "push (no R2)" };
          } else throw new Error(`the R2 bucket ${bucket} (.replicated() tables, ${replicas.reason}) could not be created: ${got.unavailable}; nothing was uploaded`);
        } else {
          replicas = { ...replicas, bucket, created: got === "created" };
          log(`  replicas: ${replicas.layout} layout (${replicas.reason}); bucket ${bucket}${got === "created" ? " (created)" : ""}`);
        }
      }
      if (replicas.note) log(`  note: ${replicas.note}`);
    }
  }
  if (schemaReplicated) {
    let byKind: Record<string, number> = {};
    if (repReg) {
      try {
        const rows = await repReg.exec("SELECT kind, COUNT(*) AS n FROM shards WHERE project = ? AND env = ? GROUP BY kind", c.project, env.name);
        byKind = Object.fromEntries(rows.map((r) => [String(r.kind), Number(r.n)]));
      } catch {
        // the catalog is advisory here
      }
    }
    for (const n of replicatedDeployNotes({ tables: schemaTables }, byKind, replicas.layout === "pull" ? "pull" : "push")) log(`  ${n.warning ? "warning" : "note"}: ${n.text}`);
  }
  const { input: authed, generated } = withAuth(metaInput, current, authUrl ?? "", authShards);
  if (filesOn && !workersDev) workersDev = await subdomain();
  // Without EMBER_PUBLIC_URL the proxy's URLs are relative: the client joins them to the address it uses.
  const { input, credentials: filesCreds } = await withFiles(withTokens(adminHost(authed, workersDev ? new URL(workersDev).hostname : ""), current), current, adminOnly ? null : workersDev, client);
  const badTokens = tokenGenerations(current.secrets ?? []).bad;
  if (badTokens.length) log(`  warning: ${badTokenNames(badTokens, worker)}`);
  const authJwks = localAuth && !(current.secrets ?? []).includes("EMBER_AUTH_JWKS");
  const { metadata, createdClasses } = buildMetadata({ ...input, ...draining, ...(replicas.layout ? { replicas: replicas.layout } : {}), provisionedClasses: current.provisionedClasses, ...(current.settings ? { settings: current.settings } : {}) });
  const plan = planDeploy({ worker, managesLogs: c.observability !== undefined, current, metadata, createdClasses, hasCrons, ...(prepared.crons ? { crons: prepared.crons } : {}), authJwks, ...(filesNames ? { files: filesNames } : {}), ...(hasAi ? { ai } : {}), aiPrune, ...queuePlan, ...partPlan, ...(opts.gradual !== undefined ? { gradual: opts.gradual } : {}) });
  // Whether the deploy leaves the new version sharing traffic (a gradual split), not merely whether `--gradual` was
  // passed: `planDeploy` deploys at 100% when it ignores the flag (a first deploy, an exports change, `--gradual 100`).
  let shownPlan = plan;
  /** A version whose answer shows another CPU limit than was sent would run with that one: said, never assumed. */
  const checkLimits = (v: UploadedVersion) => {
    const sent = metadata.limits?.cpu_ms, runtime = v.resources?.script_runtime;
    if (sent !== undefined && runtime && runtime.limits?.cpu_ms !== sent) log(`  warning: version ${v.id} was made with limits.cpu_ms ${runtime.limits?.cpu_ms ?? "unset"}, not ${sent}: requests of the Worker have that CPU limit until a deploy sets it`);
  };
  const splitDeploy = () => plan.steps.some((x) => x.kind === "deploy" && x.versions.length > 1);
  printPlan(plan, build, log, false);
  if (localAuth) log(`  auth: ${authUrl} (EMBER_AUTH_SECRET ${generated ? "generated now" : "kept from the previous deploy"})`);
  if (build.auth?.kind === "local" && build.auth.turnstile && !(current.secrets ?? []).includes("TURNSTILE_SECRET_KEY")) {
    log(`  warning: auth.turnstile is on but ${worker} has no TURNSTILE_SECRET_KEY: sign-up/sign-in answer 500 until \`ember env set TURNSTILE_SECRET_KEY --env ${env.name}\``);
  }
  if (build.auth?.kind === "remote") {
    const lookup = build.auth.sessionLookup;
    log(`  auth: remote (${build.auth.from}); users, sessions and keys live there${lookup ? `; sensitive calls check the session at ${lookup.url}` : "; sensitive functions are refused for its JWTs (no auth.sessionLookup)"}`);
    const secret = lookup?.secretEnv ?? SESSION_LOOKUP_SECRET_DEFAULT;
    if (lookup && !(current.secrets ?? []).includes(secret)) {
      log(`  warning: auth.sessionLookup is on but ${worker} has no ${secret}: sensitive calls are refused until \`ember env set ${secret} --env ${env.name}\``);
    }
  }
  const filesProxied = input.vars?.EMBER_FILES_MODE === "proxy";
  const filesMode: "s3" | "proxy" = filesProxied || filesCreds === "none" ? "proxy" : "s3";
  if (filesOn) {
    log(`  files: ${filesMode === "s3" ? `presigned R2 URLs (S3 credentials ${filesCreds})` : filesProxied ? `proxy mode (EMBER_FILES_MODE in ember.json; S3 credentials ${filesCreds}${filesCreds === "none" ? "" : ", not used"})` : "proxy mode (no S3 credentials: set EMBER_R2_ACCESS_KEY_ID/EMBER_R2_SECRET_ACCESS_KEY for presigned URLs)"}`);
  }
  let filesState: FilesState | null = null;
  let aiState: AiState | null = null;
  let aiDeleted: string[] = [];
  let queueIds = new Map<string, string>();
  let partReport: NonNullable<DeployResult["queues"]> | undefined;

  let versionId: string | null = null;
  let url: string | null = null;
  let jwks: NonNullable<DeployResult["auth"]>["jwks"] = localAuth ? "kept" : "skipped";
  // The new code serving requests (`live`) and its row in the registry's deploy history (`recorded`) are steps apart:
  // when a step in between fails, the schema that went live is still recorded (best effort), so the next deploy's
  // schema rollback check (schema-history.ts) compares against what the shards really ran.
  let live = false;
  let recorded = false;
  // Due indexes: what the running version's shards are armed for, read before another version runs (due.ts).
  const dueKeys = dueBindingKeys(prepared.schema as { tables?: Record<string, unknown> } | undefined);
  const dueExec = "exec" in registry ? (sql: string, ...p: unknown[]) => (registry as unknown as SsoRegistry).exec(sql, ...p) : null;
  const dueEnv = { project: c.project, env: env.name, log };
  const dueBefore = dueExec && dueKeys.length && current.exists ? await armedBefore({ ...dueEnv, exec: dueExec, active: async () => (await deployments(client, worker))[0] }) : null;
  /** The deployments this deploy made after its version's: a secret written alone makes one. */
  const own: Array<OwnDeployments[number]> = [];
  // The bucketed catalog (deploy/directory.ts): the registry row read (and the directory lock checked) before any
  // step runs, a bucketed environment's secrets added to the upload, and the post-deploy verification once code is
  // live, whatever a later step did.
  let dir: DirectoryDeploy | null = null;
  // Global indexes (deploy/global-indexes.ts, #248): null in an environment that has none and never had.
  let idx: IndexDeploy | null = null;
  /** The call that puts a version in service. */
  const goLive = (method: string, path: string, body: unknown) => (idx ? idx.goLive((withinMs) => client.call(method, path, body, { withinMs })) : client.call(method, path, body));
  const record = (id: string | null) => registry.recordDeploy({ project: c.project, env: env.name, worker, url, versionId: id, schemaVersion, message, strategy: plan.strategy, bundleHash: build.sha256, replicated: schemaReplicated, ...(replicas.layout === "pull" ? { replicasLayout: "pull" as const } : {}) });
  /** The versions in service before this deploy. */
  const wasLive = current.activeVersions.map((v) => v.version_id);
  // A migration's deploy (the directory's or the replicated tables'): the lock it runs under and the bundle it ships.
  const locked = opts.directory ?? opts.replicas;
  const verifyDir = () => (live ? dir?.verify() : undefined);
  try {
    if ("exec" in registry) {
      const reg = registry as unknown as SsoRegistry;
      // The Worker's URL for the directory's admin reads: the one this deploy was given, else the one the registry
      // recorded for the environment (no Cloudflare call), else its workers.dev route.
      let recordedUrl: Promise<string | null> | undefined;
      const registryUrl = () =>
        (recordedUrl ??= reg
          .exec("SELECT url FROM environments WHERE project = ? AND env = ?", c.project, env.name)
          .then((r) => (typeof r[0]?.url === "string" && r[0].url ? r[0].url : null))
          .catch(() => null));
      const dirUrl = async () => (adminOnly ? inService() : opts.e2eeGuardUrl ?? wait?.url ?? authCfg.url ?? (await registryUrl()) ?? (workersDev ??= await subdomain()));
      dir = await openDirectoryDeploy({
        exec: (sql, ...p) => reg.exec(sql, ...p),
        client,
        project: c.project,
        env: env.name,
        worker,
        bundleProtocol: build.directoryProtocol ?? null,
        gradual: opts.gradual !== undefined,
        ...(locked ? { holder: locked.holder } : {}),
        want: await deployDirectory(project, env.name, (sql, ...p) => reg.exec(sql, ...p)),
        schemaKinds: Object.keys((prepared.schema as { shards?: Record<string, unknown> } | undefined)?.shards ?? {}),
        readVersion: versionDirectoryReader({ worker, adminToken, url: dirUrl, ...(opts.fetch ? { fetch: opts.fetch } : {}) }),
        // The recreation check (catalog §7.3, slice 4b3): the Worker as read above; its data flags only when needed.
        live: { exists: current.exists, secrets: current.secrets ?? [], shardNs: current.shardNamespace ?? null, activeVersions: current.activeVersions },
        migration: async () => {
          const base = await dirUrl();
          if (!adminToken || !base) throw new Error(!adminToken ? "no admin token" : "no deployment URL");
          return directoryStatus({ url: base, adminToken, headers: { "x-ember-env": env.name }, ...(opts.fetch ? { fetch: opts.fetch } : {}) }, opts.sleep ? { sleep: opts.sleep } : {});
        },
        shardNamespace: () => listShardNamespace(client, worker),
        admin: async () => {
          const base = await dirUrl();
          return adminToken && base ? { url: base, adminToken, headers: { "x-ember-env": env.name }, ...(opts.fetch ? { fetch: opts.fetch } : {}) } : null;
        },
        ...(opts.directory?.secretsOnly ? { secretsOnly: true } : {}),
        log,
      });
      for (const [name, text] of Object.entries(dir.secrets)) metadata.bindings.push({ type: "secret_text", name, text });
    }
    if (locked) {
      if (!("exec" in registry)) throw new Error("internal: a migration's deploy needs the registry");
      if (opts.gradual !== undefined) throw new Error("internal: a migration deploys to 100%");
      if (build.sha256 !== locked.bundleHash) throw new Error(`the bundle built here (${build.sha256.slice(0, 12)}) is not the deployed version's (${locked.bundleHash.slice(0, 12)}); nothing was uploaded`);
    }
    idx = await planIndexDeploy({
      client, project: c.project, env: env.name, worker, exec: dueExec, schema: (prepared.schema as unknown as SchemaManifest | undefined) ?? null, projections: prepared.projections ?? [],
      exists: current.exists, secrets: current.secrets ?? [], bucketed: dir?.secrets.EMBER_DIR_LAYOUT !== undefined,
      admin: async () => {
        const base = await inService();
        return adminToken && base ? { url: base, adminToken, headers: { "x-ember-env": env.name }, ...(opts.fetch ? { fetch: opts.fetch } : {}) } : null;
      },
      gradual: opts.gradual !== undefined, migration: locked !== undefined, allowStale: !!opts.allowStaleLookups, ...(opts.rebuildIndexes ? { rebuild: opts.rebuildIndexes } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}), log,
    });
    if (idx?.var) metadata.bindings.push({ type: "plain_text", name: GIDX_VAR, text: idx.var });
    if (idx?.secret) metadata.bindings.push({ type: "secret_text", name: DIRECTORY_SECRET, text: idx.secret });
    // The result carries no secret value (callers keep results as evidence: P-1 on #420); the upload below sends them.
    shownPlan = { ...plan, metadata: redactMetadata(plan.metadata) };
    if (authShards.placeKey) handOverPlaceKey(authShards.placeKey, { ...(authShards.placeKeyFile ? { placeKeyFile: authShards.placeKeyFile } : {}), print: opts.printSecret ?? ((l) => void process.stdout.write(`${l}\n`)), log });
    for (const step of plan.steps) {
      switch (step.kind) {
        case "upload-script": {
          // A Script PUT resets the script's settings that it does not name (measured: `logpush`). Ember manages neither of these.
          const { logpush, tail_consumers } = current.settings ?? {};
          const answer = await goLive(step.method, step.path, workerForm({ ...metadata, ...(logpush ? { logpush } : {}), ...(tail_consumers ? { tail_consumers } : {}) }, build.code, build.map, build.modules));
          log(`  uploaded ${worker} (${plan.strategy === "settings-change" ? plan.settings.join(", ") : `created ${createdClasses.join(", ") || "no classes"}`})`);
          if (plan.strategy === "exports-change" || plan.strategy === "settings-change" || dueKeys.length || idx) {
            // The Script PUT already deployed it at 100%, and its answer has the version. An answer without it: the active one, unless the
            // list still has the one from before; best effort, a failed lookup leaves the id unknown, never fails a deploy that went out.
            versionId = versionOfPut(answer);
            if (!versionId) {
              const active = await activeVersion(client, worker, { withinMs: READ_BACK_MS }).catch(() => null);
              versionId = wasLive.includes(active ?? "") ? null : active;
            }
            log(`  deployed ${versionId ? `${versionId.slice(0, 8)}@100%` : "at 100% (version id not read back)"}`);
          }
          // A Script PUT serves the new code at once (a new Worker, or new exported classes).
          live = true;
          break;
        }
        case "upload-version": {
          // Annotations are proven on version uploads (R2); the Script PUT path does not send them.
          const meta = { ...metadata, annotations: { "workers/message": message.slice(0, 100) } };
          const r = await client.call<UploadedVersion>(step.method, step.path, workerForm(meta, build.code, build.map, build.modules));
          checkLimits(r);
          versionId = r.id;
          log(`  uploaded version ${r.id}${r.number !== undefined ? ` (#${r.number})` : ""}`);
          break;
        }
        case "deploy": {
          if (!versionId) throw new Error("internal: no version to deploy");
          const versions = step.versions.map((v) => ({ ...v, version_id: v.version_id === NEW_VERSION ? versionId! : v.version_id }));
          // A migration's stale-upload re-check (catalog §4.1 rule 2), right before each of its deploy calls: another
          // upload since this one aborts the deploy. It fails closed: an unreadable list stops it too (migrate resumes
          // on a re-run), each with its own message. `again`: before the post-deploy re-send.
          const stillLatest = async (again: boolean) => {
            const latest = await latestVersion(client, worker);
            const before = `the migration's deploy stops before deploying it${again ? " again" : ""}; re-run migrate`;
            if (latest === null) throw new Error(`cannot read the Worker's latest version to check ${versionId} is still the latest upload: ${before}`);
            if (latest !== versionId) throw new Error(`another version was uploaded after ${versionId}: ${before}`);
          };
          if (locked) await stillLatest(false);
          const body = { strategy: "percentage", versions, annotations: { "workers/message": message.slice(0, 100) } };
          await goLive(step.method, step.path, body);
          log(`  deployed ${versions.map((v) => `${v.version_id.slice(0, 8)}@${v.percentage}%`).join(" + ")}`);
          live = true;
          // ... and after it: its version must be the deployed one; once more (re-checked first, so a newer upload
          // another tool deployed meanwhile is never overwritten), then stop and report. Null (an unreadable list, or a
          // split another deploy made) is sent again too: re-deploying the same version is harmless, and it undoes a
          // split. Still null after it: its own message, never "another deploy ran".
          if (locked) {
            let active = await activeVersion(client, worker);
            if (active !== versionId) {
              await stillLatest(true);
              await client.call(step.method, step.path, body);
              active = await activeVersion(client, worker);
            }
            const statusCmd = opts.replicas ? `ember replicas migrate --env ${env.name} --dry-run` : "ember shards directory status";
            if (active === null) throw new Error(`cannot tell which single version is deployed after deploying ${versionId} twice (the deployments list is unreadable or split): the migration stops; check \`${statusCmd}\` and re-run migrate`);
            if (active !== versionId) throw new Error(`${versionId} is not the deployed version after deploying it twice (another deploy ran meanwhile): the migration stops; check \`${statusCmd}\` and re-run migrate`);
          }
          break;
        }
        case "script-settings": {
          // The version is live by now: a refusal is reported, and the next deploy compares again.
          const r = await client.request(step.method, step.path, step.body).catch((e: unknown) => ({ success: false, errors: [{ message: (e as Error).message }] }));
          const { enabled, head_sampling_rate: rate = 1 } = step.body.observability;
          log(r.success ? `  Workers Logs: ${enabled ? `on, sampling rate ${rate}` : "off"}` : `  warning: ember.json's "observability" was not applied (${r.errors.map((e) => e.message).join("; ")}): the next deploy tries again`);
          break;
        }
        case "schedules":
          await client.call(step.method, step.path, step.body);
          log(`  cron triggers: ${step.body.map((s) => s.cron).join(", ") || "none"}`);
          // R15 (docs/spikes/remote/ops-e2e.md): a new Worker's trigger first fired ~11 min after it was set.
          if (step.body.length && plan.strategy === "create") log("  note: a new Worker's Cron Trigger can take ~10+ minutes to fire for the first time; crons.ts starts after that");
          break;
        case "subdomain": {
          // A redeploy whose workers.dev route already is what this step sets skips the POST.
          const same = current.subdomain?.enabled === step.body.enabled && current.subdomain.previews_enabled === step.body.previews_enabled;
          if (!same) await client.call(step.method, step.path, step.body);
          workersDevOn = true;
          url = workersDev ?? (await subdomain());
          if (adminOnly) log(`  workers.dev: ${url} answers only /api/_ember/* and the routes with adminHost: true ("workersDev": "admin" in ember.json)${splitDeploy() ? "; the version before this one, which still takes traffic, answers as it was deployed" : ""}`);
          break;
        }
        case "auth-jwks": {
          const fetched = await fetchJwks(`${authUrl}/api/auth/jwks`, {
            fetch: opts.fetch ?? fetch,
            timeoutMs: opts.jwksTimeoutMs ?? 90_000,
            ...(opts.sleep ? { sleep: opts.sleep } : {}),
            // `auth.url` may not lead here yet (no DNS, or still another app, whose keys must not be taken): the Worker's own address does.
            ...(adminToken && url && url !== authUrl ? { admin: { url, adminToken, env: env.name } } : {}),
          });
          // Only the newest keys that fit in a secret (5 KB): the Worker verifies the others through the Auth DO.
          // The set says its order (`order: "newest-first"`, from the Auth DO that ordered it) or is read order-agnostically.
          const fit = fetched ? embeddedJwksOf(fetched) : null;
          const note = fit && embeddedJwksNote(fit);
          if (!fit?.text) {
            jwks = "failed";
            log(fit ? `  warning: ${note}` : `  warning: the auth keys could not be read (${authUrl}/api/auth/jwks did not answer); EMBER_AUTH_JWKS not set (the next deploy retries; verify falls back to the Auth DO)`);
            break;
          }
          await client.call(step.method, step.path, { name: "EMBER_AUTH_JWKS", text: fit.text, type: "secret_text" });
          // Which of the deployments that is, for whoever has to tell it from another's (due.ts, global-indexes.ts).
          if (idx || (dueExec && dueKeys.length)) {
            const all = await deploymentsWith(client, worker, (x) => putLive(x, versionId) > own.length, opts.sleep).catch(() => []);
            own.push(putLive(all, versionId) === own.length + 1 ? all[0]!.id : null);
          }
          jwks = "embedded";
          log(`  auth: embedded the JWKS (${fit.kept} key${fit.kept === 1 ? "" : "s"}) as EMBER_AUTH_JWKS`);
          if (note) log(`  warning: ${note}`);
          break;
        }
        case "files-resources":
          filesState = await ensureFilesResources(client, c.project, env.name, log);
          break;
        case "files-wire":
          if (!filesState) throw new Error("internal: files resources were not provisioned");
          await wireFilesQueue(client, worker, filesState, log);
          break;
        case "ai-resources":
          aiState = await ensureAiResources(client, ai, log);
          saveAiState(project, env.name, step.names);
          break;
        case "ai-wire":
          if (!aiState) throw new Error("internal: ai resources were not provisioned");
          await wireIndexingQueue(client, worker, aiState, log);
          break;
        case "ai-prune":
          // After the new version is live: never delete what the running code still binds.
          if (plan.steps.some((x) => x.kind === "deploy" && x.versions.length > 1)) {
            log("  ai indexes: prune skipped (gradual deployment: the previous version is still live; the next 100% deploy prunes)");
            break;
          }
          try {
            aiDeleted = await pruneAiResources(client, c.project, env.name, worker, hasAi ? ai : null, log);
            if (!hasAi) saveAiState(project, env.name, []);
          } catch (e) {
            log(`  warning: could not prune unused AI index resources (${(e as Error).message}); the next deploy retries`);
          }
          break;
        case "component-queues":
          queueIds = await ensureComponentQueues(client, compQueues, log);
          saveComponentQueueState(project, env.name, [...new Set([...loadComponentQueueState(project, env.name), ...step.queues])]);
          break;
        case "component-queues-wire":
          await wireComponentQueues(client, worker, compQueues, queueIds, log);
          break;
        case "component-queues-prune":
          if (plan.steps.some((x) => x.kind === "deploy" && x.versions.length > 1)) {
            log("  component queues: prune skipped (gradual deployment: the previous version still binds them)");
            break;
          }
          try {
            for (const d of await deleteComponentQueues(client, worker, step.queues, log)) log(`  deleted ${d}`);
            saveComponentQueueState(project, env.name, compQueues.map((q) => q.queue));
          } catch (e) {
            log(`  warning: could not delete unused component queues (${(e as Error).message}); the next deploy retries`);
          }
          break;
        case "queue-partitions":
          if (!partState) throw new Error("internal: partition queues were not scanned");
          partReport = { partitions, created: await createPartitionQueues(client, partState, partSpec, log), consumers: [], deleted: [], kept: [] };
          break;
        case "queue-partitions-wire":
          if (!partState || !partReport) throw new Error("internal: partition queues were not provisioned");
          partReport.consumers = await wirePartitionQueues(client, worker, partState, log);
          break;
        case "queue-partitions-prune": {
          if (!partState || !partReport) throw new Error("internal: partition queues were not provisioned");
          // A split deployment (this one, or the one it replaced) may keep an older version producing to a removed one.
          const gradual = plan.steps.some((x) => x.kind === "deploy" && x.versions.length > 1) || current.activeVersions.length > 1;
          try {
            // After this deploy went live: the live deployment must still be this version at 100%, and the ages come
            // from Cloudflare's created_on timestamps (readDeploymentGate), never the local clock.
            const r = await prunePartitionQueues(client, worker, partState, { gradual, gate: () => readDeploymentGate(client, worker, versionId, readVersion) }, log);
            partReport.deleted = r.deleted;
            partReport.kept = r.kept;
          } catch (e) {
            partReport.kept = partState.removed.filter((q) => !partReport!.deleted.includes(q.name)).map((q) => ({ queue: q.name, reason: (e as Error).message }));
            log(`  warning: could not delete removed queue partitions (${(e as Error).message}); the next deploy retries`);
          }
          break;
        }
        case "registry":
          await record(versionId);
          // One whose `auth.from` became a URL is linked by name no more.
          if (!ssoLink && "exec" in registry) await (registry as unknown as SsoRegistry).exec("DELETE FROM auth_links WHERE project = ? AND env = ?", c.project, env.name);
          if (ssoLink && "exec" in registry) {
            await (registry as unknown as SsoRegistry).exec(
              "INSERT INTO auth_links (project, env, identity_project, identity_url, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project, env) DO UPDATE SET identity_project = excluded.identity_project, identity_url = excluded.identity_url",
              c.project, env.name, `${ssoLink.project}/${ssoLink.env}`, ssoLink.url, Date.now(),
            );
          }
          if (registry.databaseId) log(`  registry: recorded ${c.project}/${env.name}`);
          recorded = true;
          // The namespace the instance went to (catalog §7.3, m4); a failure leaves it for the next deploy to record.
          await dir?.delivered().catch((err: unknown) => log(`  warning: the Worker's Shard namespace was not recorded (${(err as Error).message}); the next deploy records it`));
          // A bucketed environment: the version's `dir_deployments` row and the root's loss re-send (#218 slice 5a′, BB5).
          await dir?.recorded(versionId, { split: splitDeploy() });
          await idx?.recorded(splitDeploy(), versionId, own);
          break;
      }
    }
    await verifyDir();
  } catch (e) {
    await verifyDir();
    if (live && !recorded) {
      await record(versionId)
        .then(() => registry.databaseId && log(`  registry: recorded ${c.project}/${env.name} (the new version is live; a later step failed)`))
        // The live version's `dir_deployments` row too (review A on #365, m4): it anchors a loss's holding period.
        .then(() => dir?.recorded(versionId, { split: splitDeploy() }))
        .catch((err: unknown) => log(`  warning: the new version is live but the registry could not record it (${(err as Error).message}); the next deploy's schema rollback check will not know this schema`));
    }
    throw e;
  } finally {
    await idx?.close();
  }
  if (url) log(`\n${worker} → ${url}`);
  saveDeployment(project, env.name, { worker, url, versionId, at: new Date().toISOString() });
  // Before anything that may fail or take long: the version is live, and what was armed holds for it too.
  if (dueExec && !prepared.schema) await forgetArmed({ ...dueEnv, exec: dueExec });
  const stampDue = async (o: Pick<Parameters<typeof stampDeployed>[0], "before" | "fresh"> & { own: OwnDeployments }): ReturnType<typeof stampDeployed> =>
    dueExec && dueKeys.length
      ? stampDeployed({ ...dueEnv, ...o, exec: dueExec, versionId, keys: dueKeys, history: () => deploymentsWith(client, worker, (all) => putLive(all, versionId) >= o.own.length, opts.sleep) })
      : { had: { armed: [], walk: null, deployment: null }, upTo: null };
  let due = await stampDue({ before: dueBefore, fresh: !current.exists, own });
  let walking: Promise<void> | undefined;
  const beforeWalk = opts.beforeDueArm && (() => (walking ??= opts.beforeDueArm!()));
  /** `failed`: the error `--wait` ended with. */
  const armDue = async (failed?: unknown) => {
    const base = opts.e2eeGuardUrl ?? wait?.url ?? url;
    const target: AdminTarget | string = !adminToken ? "no EMBER_ADMIN_TOKEN" : !base ? "no deployment URL: pass --url" : { url: base, adminToken, headers: { "x-ember-env": env.name }, ...(opts.fetch ? { fetch: opts.fetch } : {}) };
    const skip = opts.dueArm === false ? "--no-due-arm" : splitDeploy() ? "a gradual deployment: the previous version still answers" : locked ? "a migration's deploy" : failed instanceof MigrationRefusedError ? "shards refuse this deploy's migration: fix it and deploy again" : undefined;
    /** The shards this deploy talks to anyway: their parked rows are counted whichever shards the walk asks (§6.2). */
    const near = ["global:main", ...(wait?.shards ?? [])];
    const armed = await armDeployed({
      countParked: near,
      ...dueEnv, keys: dueKeys, had: due.had, exec: dueExec, versionId, target, fresh: !current.exists && (!dueExec || dueKeys.every((k) => due.had.armed.includes(k))),
      ...(skip ? { skip } : {}),
      ...(opts.dueArm && opts.dueArm.rate !== undefined ? { rate: opts.dueArm.rate } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(beforeWalk && failed === undefined ? { before: beforeWalk } : {}),
    });
    // A walk's report has the parked rows. Without one, those of the shards this deploy talks to.
    if (dueKeys.length && current.exists && typeof target !== "string" && (skip === undefined || opts.dueArm === false) && !(armed && "report" in armed)) {
      for (const l of parkedLines(await parkedIn(target, near), env.name)) log(l);
    }
    return armed ? { dueArm: armed } : {};
  };
  /** The versions uploaded after this deploy's (where its id is not known: after those from before it). */
  const laterVersions = async (withinMs: number) => {
    const all = await uploadedVersions(client, worker, { withinMs });
    const floor = Math.max(...(versionId ? [versionId] : wasLive).flatMap((id) => all.get(id) ?? []));
    return new Set(Number.isFinite(floor) ? [...all].flatMap(([id, n]) => (n > floor ? id : [])) : []);
  };
  const waitShards = async () => {
    if (!wait) return undefined;
    const base = wait.url ?? url;
    if (!base) throw new Error("--wait: no deployment URL known (workers.dev disabled?); pass --url");
    log(`waiting for shards to migrate (schema ${schemaVersion.slice(0, 12)})...`);
    // A split keeps shards on the version before it, and a new Worker has none: nothing to compare.
    return waitForShards({
      ...(!splitDeploy() && (versionId || wasLive.length) ? { code: { version: versionId, later: laterVersions } } : {}),
      url: base,
      adminToken: adminToken!,
      expectedVersion: schemaVersion,
      log,
      ...(wait.shards ? { shards: wait.shards } : {}),
      ...(wait.unlisted ? { unlisted: true } : {}),
      ...(wait.timeoutMs !== undefined ? { timeoutMs: wait.timeoutMs } : {}),
      ...(wait.intervalMs !== undefined ? { intervalMs: wait.intervalMs } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  };
  let shards: DeployResult["shards"];
  try {
    shards = await waitShards();
    // The second version of a deploy that builds a global index: the same code and settings, with the builds named. The
    // checks of the first one ran, and run again for it.
    if (idx?.twice) {
      await idx.second(async (gidx) => {
        const bindings = [...metadata.bindings.filter((b) => b.name !== GIDX_VAR && b.type !== "secret_text"), { type: "plain_text", name: GIDX_VAR, text: gidx } as (typeof metadata.bindings)[number]];
        const note = { "workers/message": message.slice(0, 100) };
        const v = await client.call<UploadedVersion>("POST", `/workers/scripts/${worker}/versions`, workerForm({ ...metadata, bindings, annotations: note }, build.code, build.map, build.modules));
        checkLimits(v);
        await goLive("POST", `/workers/scripts/${worker}/deployments`, { strategy: "percentage", versions: [{ version_id: v.id, percentage: 100 }], annotations: note });
        versionId = v.id;
        log(`  deployed ${v.id.slice(0, 8)}@100% (the second of this deploy, with the builds it began)`);
        await record(versionId);
        await dir?.recorded(versionId, { split: false });
        saveDeployment(project, env.name, { worker, url, versionId, at: new Date().toISOString() });
        due = await stampDue({ before: { ...due.had, deployment: due.upTo }, fresh: false, own: [] });
        return v.id;
      });
      await dir?.verify();
      shards = await waitShards();
    }
  } catch (e) {
    // The walk runs all the same (a version with this schema is live either way), but not over a refused migration.
    await armDue(e);
    if (!(e instanceof IndexDeployError)) await idx?.finish(undefined, e instanceof MigrationRefusedError ? "shards refuse this deploy's migration: fix it and deploy again" : undefined);
    throw e;
  }
  const dueArm = await armDue();
  await idx?.finish(beforeWalk);
  return { plan: shownPlan, versionId, url, dryRun: false, ...(shards ? { shards } : {}), ...dueArm, ...(idx ? { indexes: idx.report } : {}), ...(schemaHistory ? { schemaHistory } : {}), ...(e2eeReport ? { e2ee: e2eeReport } : {}), ...(localAuth ? { auth: { url: authUrl!, generatedSecret: generated, jwks } } : {}), ...(filesNames ? { files: { ...filesNames, mode: filesMode, credentials: filesCreds } } : {}), ...(aiPrune ? { ai: { resources: ai, created: aiState?.created ?? [], deleted: aiDeleted } } : {}), ...(partReport ? { queues: partReport } : {}), ...(schemaReplicated || replicas.layout || opts.replicas ? { replicas } : {}) };
}


/**
 * The Auth DO's JWKS, retrying while a fresh workers.dev route propagates: through `admin` (`GET keys/rotate-emergency`, the Auth DO's own
 * answer) when it is given, else through the public URL, which is also the last try of an `admin` that never answered.
 */
async function fetchJwks(
  publicUrl: string,
  o: { fetch: typeof fetch; timeoutMs: number; sleep?: (ms: number) => Promise<void>; admin?: { url: string; adminToken: string; env: string } },
): Promise<(JwksAnswer & { shards?: unknown }) | null> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  type Body = { keys?: unknown; order?: unknown; shards?: unknown; error?: { code?: unknown } } | null;
  const read = async (url: string, headers: Record<string, string>): Promise<{ set: (JwksAnswer & { shards?: unknown }) | null; without: boolean }> => {
    try {
      const res = await o.fetch(url, { headers });
      const body = (await res.json().catch(() => null)) as Body;
      if (res.ok && Array.isArray(body?.keys) && body.keys.length) return { set: { keys: body.keys as JwksAnswer["keys"], order: body.order, ...(body.shards !== undefined ? { shards: body.shards } : {}) }, without: false };
      // The runtime itself says so (a route that is not there yet answers 404 too, but not in its words): it has no such read.
      return { set: null, without: (res.status === 404 || res.status === 501) && typeof body?.error?.code === "string" };
    } catch {
      return { set: null, without: false }; // not reachable yet
    }
  };
  const open = () => read(publicUrl, { accept: "application/json" });
  let admin = o.admin;
  const end = Date.now() + o.timeoutMs;
  for (let i = 0; ; i++) {
    if (admin) {
      const { set, without } = await read(apiUrl(checkCredentialUrl(admin.url), "/api/_ember/keys/rotate-emergency").href, { authorization: `Bearer ${admin.adminToken}`, "x-ember-env": admin.env, "cache-control": "no-cache" });
      if (set) return set;
      if (without) admin = undefined;
    }
    const late = Date.now() >= end;
    if (!admin || late) {
      const { set } = await open();
      if (set || late) return set;
    }
    await sleep(Math.min(5000, 500 * 2 ** i));
  }
}

function printPlan(plan: DeployPlan, build: WorkerBuild, log: (l: string) => void, dry: boolean) {
  log(`${dry ? "[dry run] " : ""}deploy ${plan.worker}: ${plan.strategy}${plan.createdClasses.length ? ` (new DO classes: ${plan.createdClasses.join(", ")})` : ""}`);
  const chunks = build.modules?.length ?? 0;
  log(`  bundle ${(build.bytes / 1024).toFixed(1)} KiB${chunks ? ` (main module ${(Buffer.byteLength(build.code) / 1024).toFixed(1)} KiB + ${chunks} chunk${chunks === 1 ? "" : "s"})` : ""} sha256 ${build.sha256.slice(0, 12)}`);
  for (const w of plan.warnings) log(`  warning: ${w}`);
  const m = plan.metadata;
  if (m.limits || m.placement) {
    const what = [...Object.entries(m.limits ?? {}).map(([k, v]) => `limits.${k} ${v}`), ...(m.placement ? [`placement ${placementName(m.placement)}`] : [])].join(", ");
    log(`  worker settings: ${what}${dry ? "" : plan.settings.length ? ` (changed: ${plan.settings.join(", ")})` : plan.strategy === "create" ? "" : " (unchanged)"}`);
  }
  if (dry) {
    log(`  (dry run uploads nothing and plans as for a first deploy; a real run fetches the current deployment and DO namespaces)`);
    log(`  metadata: ${JSON.stringify(redactMetadata(plan.metadata), null, 2).split("\n").join("\n  ")}`);
    for (const s of plan.steps) {
      if (s.kind === "registry") log(`  - ${s.note}`);
      else if (s.kind === "files-resources") log(`  - ensure R2 bucket ${s.bucket} (CORS, lifecycle) and queue ${s.queue}`);
      else if (s.kind === "files-wire") log(`  - ${s.queue}: Worker consumer + R2 event notifications (f/, t/)`);
      else if (s.kind === "ai-resources") log(`  - ensure external index resources: ${s.names.join(", ")}`);
      else if (s.kind === "ai-wire") log(`  - ${s.queue}: Worker consumer (external index delivery)`);
      else if (s.kind === "ai-prune") log(`  - delete this env's Vectorize indexes / AI Search instances the schema no longer uses`);
      else if (s.kind === "component-queues") log(`  - ensure component queues: ${s.queues.join(", ")}`);
      else if (s.kind === "component-queues-wire") log(`  - component queues: Worker consumer (${s.queues.join(", ")})`);
      else if (s.kind === "component-queues-prune") log(`  - delete component queues no longer declared: ${s.queues.join(", ")}`);
      else if (s.kind === "queue-partitions") log(`  - ensure job queues (partitions ${s.partitions}): ${s.queues.join(", ") || "none"} (refused above the account's default queue limit)`);
      else if (s.kind === "queue-partitions-wire") log(`  - job queues: Worker consumer (and removed partitions still draining)`);
      else if (s.kind === "queue-partitions-prune") log(`  - delete removed queue partitions no live version binds, an hour after the deployment that stopped binding them went live, once they are empty`);
      else log(`  - ${s.method} /accounts/:account${s.path}${"body" in s ? ` ${JSON.stringify(s.body)}` : ""}${"versions" in s ? ` ${JSON.stringify(s.versions)}` : ""}`);
    }
    // A dry run reads nothing: a live version that binds partitions (or EMBER_QUEUE_DRAINING) makes a real deploy run
    // the queue step even when this plan has none.
    if (!plan.steps.some((s) => s.kind === "queue-partitions")) log(`  - a real deploy may also manage removed partitions a live version binds`);
  }
}

export interface DeploymentRecord {
  worker: string;
  url: string | null;
  versionId: string | null;
  at: string;
}

const deploymentsFile = (project: Project) => join(project.stateDir, "deployments.json");
const aiStateFile = (project: Project) => join(project.stateDir, "ai-resources.json");

/** External index resources last provisioned per env (a hint for pruning after they leave the schema). */
export function loadAiState(project: Project, env: string): string[] {
  try {
    return (JSON.parse(readFileSync(aiStateFile(project), "utf8")) as Record<string, string[]>)[env] ?? [];
  } catch {
    return [];
  }
}

/** Forgets an env's external index resources (ember destroy). */
export function clearAiState(project: Project, env: string): void {
  saveAiState(project, env, []);
}

function saveAiState(project: Project, env: string, names: string[]) {
  mkdirSync(project.stateDir, { recursive: true });
  let all: Record<string, string[]> = {};
  try {
    all = JSON.parse(readFileSync(aiStateFile(project), "utf8"));
  } catch {
    // first time
  }
  if (names.length) all[env] = names;
  else delete all[env];
  writeFileSync(aiStateFile(project), JSON.stringify(all, null, 2) + "\n");
}

export function loadDeployments(project: Project): Record<string, DeploymentRecord> {
  const p = deploymentsFile(project);
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function saveDeployment(project: Project, env: string, rec: DeploymentRecord) {
  mkdirSync(project.stateDir, { recursive: true });
  const all = loadDeployments(project);
  all[env] = rec;
  writeFileSync(deploymentsFile(project), JSON.stringify(all, null, 2) + "\n");
}
