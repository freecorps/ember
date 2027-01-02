import {
  createEngine as defaultCreateEngine,
  cronFunctionName,
  cronList,
  flattenFunctions,
  type AppDefinition,
  type AuthReadQuery,
  type CronsExport,
  type HttpRouter,
  type ReplicaTableSpec,
  type FileStoreOptions,
} from "@freecorps/ember-server";
import type { AuthCtx, CreateEngine, Identity, SchemaLike } from "./engine-types.ts";
import type { FilesConfig } from "./files.ts";
import { INDEX_BUILD_BUDGET } from "./index-budget.ts";
import type { AppSyncRead, AuditCursor, AuditPage } from "./auth-sync-out.ts";
import type { AuthCommandAnswer, AuthCommandSend } from "./auth-commands.ts";

export type { CronDef } from "@freecorps/ember-server";

/** A cron with its function resolved to a name and kind (what the System DO dispatches). */
export interface ResolvedCron {
  name: string;
  schedule: string;
  tz?: string;
  shard: string;
  fn: string;
  args?: unknown;
  kind: "mutation" | "action";
}

export interface ActionJobMessage {
  shard: string;
  /** The job's id (what `scheduler.runAfter/runAt` returned). */
  jobId: string;
  fn: string;
  /** Absent when `argsJson` carries them. */
  args?: unknown;
  /**
   * The args in Ember's wire JSON (int64 values tagged), set instead of `args` on a Queue message whose args hold an
   * int64: a `bigint` does not survive the Queue's JSON content type. The consumer reads it before `args`.
   */
  argsJson?: string;
  attempt: number;
  /**
   * The shard kept the job under a lease: the consumer claims it (`claimActionJob`) before running and reports the
   * outcome (`settleActionJob`); the shard owns retries. Absent on messages from older runtimes (ack/retry as before).
   */
  lease?: true;
}

/** Minimal Queue producer surface (Cloudflare `Queue` satisfies it). */
export interface ActionQueue {
  send(body: ActionJobMessage): Promise<unknown>;
  /** Queues have it (up to 100 messages): an alarm turn hands its due action jobs over in one call. */
  sendBatch?(messages: Iterable<{ body: ActionJobMessage }>): Promise<unknown>;
}

/** A C0 control character or DEL: in no credential, and never written to a log line as is. */
export const CREDENTIAL_CONTROL = /[\x00-\x1f\x7f]/;

export interface EmberAuthVerifyOptions {
  /** Authoritative session check (Auth DO): set for `sensitive` mutations and actions. */
  sensitive?: boolean;
  /**
   * `waitUntil` of the request being served (the Worker's `ExecutionContext`, or the Shard's `DurableObjectState`):
   * background work the hook starts (`@freecorps/ember-auth`: the JWKS refresh after its TTL) is handed to it, so
   * workerd does not cancel it when the response ends.
   */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Set when a socket's token is asked about again (`EmberAuthHook.renews`, or after a revocation): see {@link TokenRenewal}. */
  renewal?: TokenRenewal;
  /**
   * The address that the client connects from (Cloudflare's `cf-connecting-ip`), where it is known. A hook that checks no more tokens of it for now
   * throws an error with `status: 429` and `retryAfter` in seconds: an HTTP call answers that, a socket closes with 1013, and nobody is signed out.
   */
  client?: string;
}

/**
 * Whose the token was when its socket showed it: a hook may check that session, or API key, by its id. The shard asks on its
 * own, so such a check is no use of a key and, unless `used`, no sign that anybody is there (it does not extend a session).
 */
export interface TokenRenewal {
  subject: string;
  /** The identity's `sid`: the session, or the API key. */
  sid?: string;
  /** A client of this token sent something, on any of its sockets, since the last check that had an answer. */
  used: boolean;
}

/** `emberAuth(...)` / `remoteAuth(...)` from `@freecorps/ember-auth/worker` satisfy this. */
/**
 * N Auth shards (#217 c6c, auth-sharding.md §7.3, §15 row 12): each shard's line of a rotation or JWKS answer, in shard
 * order: its published `kids` (newest first with `order`), its generation, an emergency's deleted kids and grant key.
 */
export type AuthKeyShards = Array<{ shard: number; kids: string[]; order?: "newest-first"; wrappedUnder?: number | null; replayed?: true; deletedKids?: string[]; grantKid?: string; keys?: Array<Record<string, unknown>>; static?: true; staticJwks?: string | null }>;

export interface EmberAuthHook {
  /**
   * Verify a bearer token. Return the identity, or null for an invalid token (expired, forged, an ended session,
   * unknown): the caller gets 401 `unauthenticated`. Throw only when the token could not be checked (the session
   * store, the origin or the signing keys out of reach): the Worker answers 503 `auth_unavailable` with `Retry-After`
   * and tells `onError`, never 401 (#424); a sensitive mutation over a socket is refused `auth_unavailable`. A socket whose
   * `hello` or `auth` token throws is told `auth_unavailable` and closed (1013): its client keeps the session and comes
   * back, again and again, until there is an answer. A hook that throws on a malformed or invalid token turns every such
   * request into a 503 and an `onError` report, and such a socket into one that never opens. An error with
   * `unreported: true` is answered the same, and neither logged nor told to `onError`: for what anyone can bring about.
   * Runs in the Worker (HTTP and WS upgrade) and in the Shard (`hello`/`auth`, sensitive mutations).
   */
  verify(token: string, opts?: EmberAuthVerifyOptions): Promise<Identity | null> | Identity | null;
  /**
   * Whether the `exp` of an opaque token's identity says how long that answer holds, not when the token ends (#651): a
   * socket on such a token has the shard call `verify` with it again around `exp` (docs/design/contracts.md "Renewal").
   * Absent or false: the token ends at `exp`, and its client is asked for another. A JWT is never asked about again.
   */
  renews?(): boolean;
  /**
   * The longest that a token which `verify` takes can live, in seconds: `Shard.revokeSockets` remembers a revocation for that long, and
   * a minute more, where its call does not say. Null: no limit is known, and it is remembered for the 24 hours that are the
   * most. Absent: 10 minutes. Only of tokens that say when they were issued; the others are checked against the session.
   */
  tokenTtl?(): number | null | Promise<number | null>;
  /**
   * Which of several Auth objects answers for `token` at such a renewal (#670), by any number: the shard counts the checks in
   * flight for each, so one that hangs does not hold up the tokens of the others. Asks nothing. Absent, undefined or a
   * throw: one count for all such tokens.
   */
  shardOf?(token: string, renewal: Omit<TokenRenewal, "used">): number | undefined;
  /**
   * Serves the auth routes (`/api/auth/*`); null/undefined for other paths. Tried before the 404. `ctx`: the request's,
   * for work that outlives the answer (`ember.refresh`'s background feed refreshes). `minted` (#243): call it, in
   * `ctx.waitUntil`, with the claims of a JWT that this answer hands out and the shard kinds to wake, each with its claim
   * (`{ org: "org" }`). The claims name the shard, and nobody verifies them again: pass those of the token in the
   * answer, never anything of the request. A wake gives no access and answers nothing.
   */
  fetch?(request: Request, env: EmberEnv, ctx?: { waitUntil(p: Promise<unknown>): void }, minted?: (claims: Record<string, unknown>, kinds: Readonly<Record<string, string>>) => void): Promise<Response | null | undefined> | Response | null | undefined;
  /**
   * Key rotation (`ember keys rotate --jwt`, admin `POST /api/_ember/keys/rotate`): retire the current JWT signing
   * key(s) and mint a new one; returns the new public JWKS (old keys stay published for their grace period) and
   * `wrappedUnder`, the auth secret generation the key material is now wrapped under (absent from older auth packages):
   * `ember keys rotate --auth-secret` deletes older generations only once it names the new one. `rotationId` (one per
   * CLI run) makes it idempotent: an id already applied answers the recorded answer (`replayed`) and mints nothing.
   *
   * `emergency` (`POST /api/_ember/keys/rotate-emergency`, docs/design/auth-refresh.md §4.3): also deletes the retired
   * keys, replaces the grant key and empties the refresh spill; the answer confirms it (`emergency: true`, `deletedKids`,
   * `grantKid`; `embeddedJwksStale`: the Worker's `EMBER_AUTH_JWKS` still lists them). An older auth package ignores
   * the option (a plain rotation) and answers without `emergency`: the endpoint and the CLI fail on that. `shards`
   * (#217 c6c): at N Auth shards an emergency needs it (the caller handles a shard that did not rotate); without it the
   * auth package throws `code: "cli_outdated"` before any change (the endpoint's 400). Ignored at N = 1.
   */
  rotateKeys?(
    env: EmberEnv,
    o?: { rotationId?: string; emergency?: boolean; shards?: boolean },
  ): Promise<{ keys: Array<Record<string, unknown>>; wrappedUnder?: number; replayed?: true; order?: "newest-first"; emergency?: true; deletedKids?: string[]; grantKid?: string; embeddedJwksStale?: true; shards?: AuthKeyShards }>;
  /**
   * `POST /api/_ember/keys/rotate-once` (`ember keys rotate`): `rotateKeys` with its rotation id required and applied
   * once, through an Auth DO method an older auth package lacks (so nothing is minted by a handler that would ignore the
   * id). Absent: that route answers 501.
   */
  rotateKeysOnce?(env: EmberEnv, rotationId: string): Promise<{ keys: Array<Record<string, unknown>>; wrappedUnder?: number; replayed?: true; order?: "newest-first"; shards?: AuthKeyShards }>;
  /**
   * `GET /api/_ember/auth/status` (`ember keys status`): the grant key's state and the generation the key material is
   * wrapped under (docs/design/auth-refresh.md §4.3).
   */
  status?(env: EmberEnv): Promise<{
    grantKey: "ok" | "unreadable" | "absent";
    wrappedUnder: number | null;
    /** Transactions of the Auth object found saved halfway (docs/design/partial-writes.md §4, #493). */
    savedHalfway?: { first: number; last: number; times: number };
    /** What Better Auth encrypted under another auth secret generation than the newest, by generation (#299). */
    encrypted?: object;
    /** `ember.refresh` mode "worker" (#217 b5, §11 row 10): the claims version record, live sessions, D-b22's rate. */
    claimsVersion?: object;
    sessions?: number;
    reconfirmRate?: number;
    beyondSupportedScale?: boolean;
    /** #217 Q12: whether the Auth DO issues grant bodies, and why not when its boot turned it off. */
    getSession?: { on: boolean; why?: string };
    /** N Auth shards (#217 c6, auth-sharding.md §9): each shard's lines, and the shards that did not answer. */
    shards?: Array<Record<string, unknown>>;
    /** N Auth shards (#217 c6c): the serving isolate's static JWKS fingerprint (SHA-256 of its sorted kids), null without one. */
    staticJwks?: string | null;
    staticSource?: "settings" | "env" | null;
    missingShards?: Array<{ shard: number; error: string }>;
  }>;
  /**
   * `GET /api/_ember/keys/rotate-emergency` (`ember keys rotate --jwt --emergency --resume`): the Auth DO's current
   * public JWKS, read from it, never from a cached copy (an isolate's, or a cache in front of `/api/auth/jwks`).
   */
  jwks?(env: EmberEnv): Promise<{ keys: Array<Record<string, unknown>>; order?: "newest-first"; shards?: AuthKeyShards }>;
  /**
   * Remote auth (`remoteAuth`: SSO, or the backend an app is moving from, PLAN §22 L14): where users, sessions and
   * signing keys live. The admin endpoints answer `no_local_auth` naming it, and the dashboard shows that.
   */
  remote?: { from: string };
  /**
   * Internal (#217 c5c, docs/design/auth-sharding.md §5.2): N Auth shards (under `@freecorps/ember-auth`'s internal
   * `testShards` flag). An app shard records their profile rows in its per-user inbox (`auth-inbox.ts`) and calls them
   * here: a user's current row from its home (a row older than 7 days), the users to re-send after a restore (each of
   * the `shards`), and the targets of a user's rows (`ember auth events skip`). Absent at N = 1: nothing changes.
   */
  appSync?: {
    shards: number;
    row(env: EmberEnv, userId: string): Promise<AppSyncRead>;
    targets(env: EmberEnv, userId: string): Promise<string[]>;
    /**
     * #396: the current state of a page of users (each from its home, one call per home), one answer per id in order (a
     * failure answers its ids `{ error }`). Absent (an older `@freecorps/ember-auth`): `row` per user.
     */
    rows?(env: EmberEnv, userIds: string[]): Promise<Array<AppSyncRead | { error: string }>>;
    /** #396: the Auth shard a user is homed on (its id's tag): a user applied before sources were recorded takes it. */
    home?(userId: string): number;
    /**
     * One page of the restore audit (M2): `cursor` from the previous page's `next`; `next` null once done. `epoch`
     * (#396): the lineage epoch the mark belongs to (null: none), so an Auth shard of another lineage audits from 0.
     */
    audit(env: EmberEnv, shard: number, target: string, mark: number, cursor?: AuditCursor, epoch?: string | null): Promise<AuditPage>;
    /**
     * The admin endpoints' `auth` replication source (#217 c5b2, D-95; with `authOutbox({ replicate })`): `at` reaches
     * a target's home Auth shard, the only one its replicas come from; `*All` ask every Auth shard, keyed by its source
     * name (`auth`, `auth:<k>`), each call bounded and failing alone.
     */
    replicas?: {
      at(env: EmberEnv, shard: string): ReplicationSourceRpc;
      resyncAll(env: EmberEnv): Promise<Record<string, ReplicaResyncResult>>;
      statusAll(env: EmberEnv): Promise<Record<string, unknown>>;
    };
  };
  /**
   * Session events (#235, docs/design/auth-commands.md §9), where the app subscribes to them (`ember.replicate.events`):
   * what an app shard asks of the Auth objects, `shards` of them. `resync` and `audit` are answered through the queue
   * (`Shard.authSessionEvents`): the first for each user named, the second, after a restore of the app shard, a page of
   * the users it was sent an event of above `mark` (every one when `epoch` is not the Auth object's). `targets`: the app
   * shards a user's events were sent to. Absent: no table, no read, and a delivery is refused.
   */
  sessionEvents?: {
    shards: number;
    resync(env: EmberEnv, source: number, target: string, users: Array<{ userId: string; reason: "gap" | "restore" }>): Promise<void>;
    audit(env: EmberEnv, source: number, target: string, mark: number, cursor: AuditCursor | undefined, epoch: string | null): Promise<AuditPage>;
    targets(env: EmberEnv, userId: string): Promise<string[]>;
  };
  /**
   * Auth commands (#235, docs/design/auth-commands.md §4.3): the Shard alarm's sender. `apply` sends one pair's batch
   * to Auth shard `target` (its `applyCommands`, through `authStub`: counted under the `authCommands` allowlist entry)
   * with the shard's own name as `source`, and answers one result per command, in order, up to the first `retry`.
   * Absent (`remoteAuth`, an `@freecorps/ember-auth` before it): the rows wait, and their pair is reported as stuck.
   * `shards` (default 1) is the app's number of Auth shards, by which a command is routed at insert; `resolve` answers
   * the directory shard of a key (§4.2 rule 3), at more than one.
   */
  commands?: {
    shards?: number;
    resolve?(env: EmberEnv, kind: string, key: string): Promise<number>;
    apply(env: EmberEnv, target: number, source: string, batch: AuthCommandSend[]): Promise<AuthCommandAnswer[]>;
    /** `ctx.authAdmin`'s reads (§11), answered by Auth shard `target` (its `readRows`). Absent: an `@freecorps/ember-auth` before them. */
    read?(env: EmberEnv, target: number, source: string, query: AuthReadQuery): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } } | { retry: string }>;
  };
  /**
   * Users and sessions for the dashboard's admin endpoints (`@freecorps/ember-auth` provides it): never credentials
   * nor session tokens.
   */
  admin?: {
    /**
     * At N Auth shards (#217 c6b, §9) with `partial` (D-105, what the runtime sends): `cursor` the opaque `next`, `shard`
     * one shard; `total` only when every shard answered. An `@freecorps/ember-auth` before it ignores `partial`.
     */
    users(
      env: EmberEnv,
      q?: { q?: string; cursor?: number | string; limit?: number; shard?: number; partial?: boolean },
    ): Promise<{ users: unknown[]; total?: number; next: number | string | null; shards?: number; missingShards?: Array<{ shard: number; error: string }> }>;
    sessions(env: EmberEnv, userId: string): Promise<unknown[]>;
    /**
     * `claims` (catalog §7.2, W22; absent from an older `@freecorps/ember-auth`, or when the user row is not found):
     * per claim name, the values the Auth DO knows that the user's tokens may carry, read before the sessions are
     * deleted. A claim it lists is known (an empty list: no value); one it does not list is not known. The runtime
     * derives the `fromAuth` shards to cut from it (`POST auth/revoke`). `partial`: the claims it lists whose values
     * came from a source it could read only in part (reported, never taken as complete).
     */
    revoke(env: EmberEnv, o: { userId: string; sessionId?: string }): Promise<{ revoked: number; claims?: Record<string, string[]>; partial?: string[] }>;
  };
}

export type { AuthCommandAnswer, AuthCommandSend } from "./auth-commands.ts";

/** A user's state on its Auth shard (`EmberAuthHook.appSync.row`): its row and `uver`, or its delete. */
export type { AppSyncRead, AuditCursor, AuditPage } from "./auth-sync-out.ts";

export type ReplicaResyncResult = { ok: true; targets: number | null } | { ok: false; error: string };

/** A replication source as the admin endpoints reach it (the `Auth` class wrapped by `authOutbox().wrap`). */
export interface ReplicationSourceRpc {
  /** Resync one target shard from the source's current rows, or every target (`null`). */
  replicaResync(shard: string | null): Promise<ReplicaResyncResult>;
  /** Backlog and per-target state (`shard`: just that one). */
  replicaStatus(shard?: string): Promise<unknown>;
  /** `global:main` only (#220 slice 3): `ember replicas migrate`'s steps (`Shard.replicaMigration`). */
  replicaMigration?(op: { status: true } | { pause: true } | { resume: true; lineage?: [number, string] } | { abort: true } | { verify: true }): Promise<{ ok: true; [k: string]: unknown } | { ok: false; code: string; message: string }>;
}

/**
 * Replica tables (contracts.md "Cross-shard replication"): read-only tables in every shard, written by their sources'
 * deliveries. `authOutbox({ replicate }).replicas` gives both parts for Better Auth organizations (PLAN §22 L3).
 */
export interface ReplicasConfig {
  tables: ReplicaTableSpec[];
  /** By source name (`auth`): how the admin endpoints reach it. */
  sources?: Record<string, (env: EmberEnv) => ReplicationSourceRpc>;
}

export interface EmberConfig {
  schema: SchemaLike;
  /** Replica tables and their sources (`authOutbox({ replicate }).replicas`), added to the schema of every shard. */
  replicas?: ReplicasConfig | undefined;
  functions: unknown;
  /**
   * Mount point when the runtime is embedded in an existing Worker (contracts.md "Embedding the runtime"): `"/ember"`
   * serves `/ember/ws`, `/ember/api/query`, `/ember/api/storage/*` and so on, and file URLs carry the prefix. The
   * Worker's `fetch` answers 404 for paths outside it; `worker.handles(request)` tells the host which requests to hand
   * over. Default: none (the runtime owns the whole Worker, as `ember deploy` sets it up).
   */
  basePath?: string;
  /**
   * Where a shard's Durable Object is created, by code (PLAN §5): a hint for `shard` (`"probe:ws_1:weur"`), or undefined
   * for the schema's `defineShard({ locationHint })` and then `EMBER_LOCATION_HINT`. Only used when the object is
   * first created.
   */
  locationHint?: (shard: string) => string | undefined;
  /**
   * `ember/ember.config.ts` (`defineApp().use(component, ...)`): installed components (PLAN §12). The Worker composes
   * them with `schema`/`functions` (`composeApp`) before anything runs.
   */
  app?: AppDefinition<any>;
  /** `ember/http.ts` (`httpRouter()`): the app's HTTP routes; components add theirs under their prefix. */
  http?: HttpRouter;
  /**
   * `ember/triggers.ts` (`defineTriggers({...})`): per-table triggers every shard's engine runs in the mutation's
   * transaction (`createEngine({ triggers })`). App tables only; `createEmberWorker` refuses anything else.
   */
  triggers?: import("@freecorps/ember-server").TriggersDefinition | Record<string, unknown>;
  /** Set by `createEmberWorker`: the composed routes (app + components), with the scope each one runs in. */
  routes?: import("@freecorps/ember-server").ComposedApp["routes"];
  /** Set by `createEmberWorker`: component queues (consumed by the Worker) and `email()` hooks. */
  componentQueues?: import("@freecorps/ember-server").ComposedQueue[];
  emailHooks?: import("@freecorps/ember-server").ComposedEmailHook[];
  /** Set by `createEmberWorker`: the dashboard screens of the app and its components (`GET /api/_ember/dashboards`). */
  dashboards?: import("@freecorps/ember-server").DashboardManifest[];
  /** Set by `createEmberWorker`: which function of a component hears of its failed jobs (`defineComponent({ jobFailed })`). */
  jobFailed?: import("@freecorps/ember-server").JobFailedHandlers;
  auth?: EmberAuthHook;
  /** Engine factory. Defaults to `createEngine` from `@freecorps/ember-server`. */
  createEngine?: CreateEngine;
  /**
   * The compact format of the tables every shard's migration creates from now on (`createEngine({ compactFormat })`,
   * contracts.md "Compact storage"). Default 4; 3 is the way back if format 4 shows a problem. Existing tables
   * keep their format (all of them stay readable), and neither 3 nor 4 skips a pending classic → compact
   * conversion. Same as `defineApp({ storage: { compactFormat } })`; set in both with different values,
   * `createEmberWorker` refuses.
   */
  compactFormat?: 2 | 3 | 4;
  /** Rows backfilled per alarm turn for staged indexes (default 500). */
  backfillChunk?: number;
  /**
   * New indexes over existing rows that a shard's migration may build itself, so that the request that wakes the shard finds
   * them ready: at most this many rows and bytes, over all of them together (default 2,000 rows and 2 MiB; `false`: none). What
   * a kind of index writes for a row counts: a plain index, twice the row's stored bytes. The others are staged: built in the
   * background, `IndexNotReady` until then.
   */
  indexBuildBudget?: { rows: number; bytes: number } | false;
  /** The `crons.ts` default export: `cronJobs()` or `CronDef[]` (fn by reference or name). */
  crons?: CronsExport;
  groupCommit?: { maxBatch?: number; windowMs?: number };
  /**
   * The Auth commands' sender (#235, docs/design/auth-commands.md §4.3): commands per call (32), a call's timeout
   * (10 s), and the backoff of a failed call or a `retry` (1 s doubling, capped at 5 minutes). Tuning, for tests.
   */
  authCommands?: { batch?: number; timeoutMs?: number; backoffBaseMs?: number; backoffMaxMs?: number };
  scheduler?: {
    maxAttempts?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    /**
     * How long an action job handed to the Queue may go unclaimed, or claimed and unfinished, before the shard runs it
     * itself in its alarm (default 5 minutes, at least 1 s; per action: `action({ leaseMs })`). Covers a Queue that accepts a
     * message and then stalls, and a consumer that dies mid-run.
     */
    actionLeaseMs?: number;
    /**
     * How long finished jobs (`success`, `failed`, `canceled`) stay in `_jobs` for `ctx.scheduler.get/list` and the
     * dashboard, before the hourly maintenance deletes them (default 7 days). 0: successful and cancelled jobs are
     * deleted when they finish (failed ones still wait for the next maintenance).
     */
    retainMs?: number;
  };
  reactivity?: {
    /**
     * Max staleness of a search subscription's order (bm25 depends on the whole table): a write to a searched table
     * that cannot change the result set re-runs it after this delay (default 2000; 0 = immediately). Writes that
     * can change the set (a result row, or text containing a query term) re-run it at once.
     */
    searchDebounceMs?: number;
  };
  /** Number of committed versions kept for `resume`. */
  changeLogVersions?: number;
  /**
   * Largest change-log entry (UTF-8 bytes of a commit's changes as JSON; default 128 KiB). A commit over it (a huge
   * document written) keeps only its version in the ring: a client resuming across it gets a full snapshot of its
   * queries instead of a resume (`unchanged`). Smaller commits are unaffected. 0: no changes are kept (every resume
   * across a write is a snapshot).
   */
  changeLogEntryMaxBytes?: number;
  /** Files (PLAN §7): GC grace, URL lifetime, Images binding override. */
  files?: FilesConfig;
  /**
   * External indexes (Vectorize / AI Search, PLAN §6). `env` overlays the bindings the indexer and
   * `ctx.vectorSearch`/`ctx.aiSearch` use (EMBER_VEC__*, EMBER_AIS__*, EMBER_AI, EMBER_INDEXING,
   * EMBER_AI_INDEXES): fakes in tests, or proxies to remote resources in development.
   */
  externalIndexes?: { env?: (env: EmberEnv) => Record<string, unknown> };
  /** Override action-job dispatch (default: `env.EMBER_ACTIONS.send`). */
  dispatchAction?: (env: EmberEnv, msg: ActionJobMessage) => Promise<void>;
}

export interface EmberEnv {
  SHARD: DurableObjectNamespace;
  SYSTEM?: DurableObjectNamespace;
  EMBER_ACTIONS?: ActionQueue;
  /** Files bucket (R2). With EMBER_R2_* S3 credentials URLs are presigned; otherwise they go through the Worker. */
  EMBER_FILES?: R2Bucket;
  /**
   * The replicated tables' bucket of the pull layout (#220, docs/design/replicated-snapshots.md D-r4). Read only by
   * `global:main`'s publisher and the targets' pulls, and only with `EMBER_REPLICAS_LAYOUT`. Never in app or component
   * code's `ctx.env` (`appEnv`, D-r18).
   */
  EMBER_REPLICAS?: R2Bucket;
  /**
   * The replicated layout `ember deploy` sends with the bucket (#220 slice 3, D-73): `"pull"` (a pull-layout
   * environment: `global:main` commits the layout at boot) or `"migrating"` (`ember replicas migrate`'s deploy: the
   * publisher runs beside push until the migration commits). Any other value, or none: today's push.
   */
  EMBER_REPLICAS_LAYOUT?: string;
  [k: string]: unknown;
}

const appEnvs = new WeakMap<object, Record<string, unknown>>();
const INTERNAL_BINDINGS: ReadonlySet<PropertyKey> = new Set(["EMBER_REPLICAS", "EMBER_REPLICAS_LAYOUT"]);
const hideInternal: ProxyHandler<Record<string, unknown>> = {
  get: (t, k, r) => (INTERNAL_BINDINGS.has(k) ? undefined : Reflect.get(t, k, r)),
  has: (t, k) => !INTERNAL_BINDINGS.has(k) && Reflect.has(t, k),
  ownKeys: (t) => Reflect.ownKeys(t).filter((k) => !INTERNAL_BINDINGS.has(k)),
  getOwnPropertyDescriptor: (t, k) => (INTERNAL_BINDINGS.has(k) ? undefined : Reflect.getOwnPropertyDescriptor(t, k)),
};

/**
 * The env app and component code sees (`ctx.env`, `onError`'s): the runtime's internal bindings (`EMBER_REPLICAS`, and
 * since #220 slice 3 `EMBER_REPLICAS_LAYOUT`, D-73) left out. One `put` of
 * `EMBER_REPLICAS`' head would rewrite every target's replicated tables, so no action may hold it (D-r18, m6). Always a
 * live view over `env` (memoized per object), never `env` itself: a binding set or changed on it later is seen, and the
 * internal one never, even one bound after the view was handed out.
 */
export function appEnv(env: Record<string, unknown>): Record<string, unknown> {
  let out = appEnvs.get(env);
  if (!out) appEnvs.set(env, (out = new Proxy(env, hideInternal)));
  return out;
}

/** `EMBER_REPLICAS_LAYOUT` read (D-73): `"pull"`, `"migrating"`, or null (push). */
export function replicasLayoutOf(env: object): "pull" | "migrating" | null {
  const v = (env as { EMBER_REPLICAS_LAYOUT?: unknown }).EMBER_REPLICAS_LAYOUT;
  return v === "pull" || v === "migrating" ? v : null;
}

let current: EmberConfig | null = null;

export function setEmberConfig(c: EmberConfig): void {
  current = c;
}

export const DEFAULT_CREATE_ENGINE: CreateEngine = defaultCreateEngine;

const resolved = new WeakMap<EmberConfig, ResolvedCron[]>();

/** `config.crons` as a list, each fn resolved to its name and kind (mutation unless the function is an action). */
export function resolvedCrons(config: EmberConfig): ResolvedCron[] {
  let r = resolved.get(config);
  if (!r) {
    const fns = flattenFunctions(config.functions);
    r = cronList(config.crons).map((c) => {
      const fn = cronFunctionName(c);
      const kind = c.kind ?? (fns.get(fn)?.type === "action" ? "action" : "mutation");
      return { name: c.name, schedule: c.schedule, shard: c.shard, fn, kind, ...(c.tz ? { tz: c.tz } : {}), ...(c.args !== undefined ? { args: c.args } : {}) };
    });
    resolved.set(config, r);
  }
  return r;
}

/** The env external indexes see: the Worker's bindings plus `config.externalIndexes.env` (ai-indexes.ts). */
export function indexEnv(config: EmberConfig, env: EmberEnv): Record<string, unknown> {
  const extra = indexOverlay(config, env);
  const app = appEnv(env);
  return extra ? { ...app, ...extra } : app;
}

/** `config.externalIndexes.env`'s overlay alone (undefined without one): what `indexEnv` lays over the bindings. */
export function indexOverlay(config: EmberConfig, env: EmberEnv): Record<string, unknown> | undefined {
  // App code: it sees the app's env, never the runtime's internal bindings (D-r18).
  return config.externalIndexes?.env?.(appEnv(env) as EmberEnv);
}

export function getEmberConfig(): EmberConfig {
  if (!current) throw new Error("Ember: createEmberWorker(...) must be called in the Worker entry module before Shard/System run");
  return current;
}

export const ANON: AuthCtx = { identity: null };
/** A run the server started (scheduled jobs, crons, component hooks): no identity and no `fromAuth` claim check. */
export const SYSTEM: AuthCtx = { identity: null, system: true };

export function identityKey(identity: Identity | null): string {
  if (!identity) return "anon";
  return identity.issuer ? `${identity.issuer}|${identity.subject}` : identity.subject;
}

export { isValidShardName } from "./shard-name.ts";

/** A config value for an error message (`JSON.stringify` throws on a BigInt, and gives undefined for a symbol or function). */
function shown(x: unknown): string {
  try {
    return JSON.stringify(x) ?? String(x);
  } catch {
    return String(x);
  }
}

/**
 * The compact format the shards' engines create tables in: `compactFormat` of the config, else the app's
 * `defineApp({ storage: { compactFormat } })`, else undefined (the engine's default, 4). Throws on a value other than 2,
 * 3 or 4, and when both are set and differ.
 */
export function compactFormatOf(cfg: Pick<EmberConfig, "compactFormat" | "app">): 2 | 3 | 4 | undefined {
  const own = cfg.compactFormat;
  if (own !== undefined && own !== 2 && own !== 3 && own !== 4) throw new Error(`compactFormat must be 2, 3 or 4 (got ${shown(own)})`);
  // `storage` is optional here: an app defined by an older @freecorps/ember-server has none.
  const fromApp = (cfg.app as { storage?: { compactFormat?: unknown } } | undefined)?.storage?.compactFormat;
  if (fromApp !== undefined && fromApp !== 2 && fromApp !== 3 && fromApp !== 4) throw new Error(`defineApp({ storage }): compactFormat must be 2, 3 or 4 (got ${shown(fromApp)})`);
  if (own !== undefined && fromApp !== undefined && own !== fromApp) {
    throw new Error(`compactFormat ${own} differs from the app's defineApp({ storage: { compactFormat: ${fromApp} } }): set it in one place`);
  }
  return own ?? fromApp;
}

/** What `defineApp({ storage })` says of files. (An app defined by an older @freecorps/ember-server has no `storage`.) */
export function fileRulesOf(cfg: Pick<EmberConfig, "app">): Pick<FileStoreOptions, "fileIds" | "unreferenced" | "deleteInUse" | "knownUploads"> {
  const { fileIds, unreferenced, deleteInUse, knownUploads } = (cfg.app as { storage?: Pick<FileStoreOptions, "fileIds" | "unreferenced" | "deleteInUse" | "knownUploads"> } | undefined)?.storage ?? {};
  return { ...(fileIds ? { fileIds } : {}), ...(unreferenced ? { unreferenced } : {}), ...(deleteInUse ? { deleteInUse } : {}), ...(knownUploads ? { knownUploads } : {}) };
}

/** A Worker variable as a number. An empty one is none: `Number("")` is 0. */
const numberOf = (raw: unknown): unknown => (typeof raw === "string" ? (raw.trim() ? Number(raw) : Number.NaN) : raw);

/** How long an unreferenced file stays: `files.gcGraceMs`, else `EMBER_FILES_GC_GRACE_MS` where it is a number of 0 or more, else undefined (24 h). */
export function filesGraceOf(cfg: Pick<EmberConfig, "files">, env: Record<string, unknown>): number | undefined {
  if (cfg.files?.gcGraceMs !== undefined) return cfg.files.gcGraceMs;
  const ms = numberOf(env.EMBER_FILES_GC_GRACE_MS);
  return typeof ms === "number" && ms >= 0 ? ms : undefined;
}

/**
 * How long a body of a `v.blob()` field stays once no document holds it: `files.blobGraceMs`, else `EMBER_BLOB_GRACE_MS`, else undefined
 * (31 days). Throws on one that is no number of 0 or more, the empty variable too: bodies would go at once, or never.
 */
export function blobGraceOf(cfg: Pick<EmberConfig, "files">, env: Record<string, unknown>): number | undefined {
  const own: unknown = cfg.files?.blobGraceMs;
  const raw = own === undefined ? env.EMBER_BLOB_GRACE_MS : own;
  if (raw === undefined) return undefined;
  const ms = own === undefined ? numberOf(raw) : own;
  if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) return ms;
  throw new Error(`${own === undefined ? "EMBER_BLOB_GRACE_MS" : "EmberConfig.files.blobGraceMs"}: expected milliseconds, 0 or more, got ${typeof raw === "string" ? JSON.stringify(raw) : String(raw)}`);
}

/**
 * What a shard's migration may index itself: `indexBuildBudget` of the config, else the default; undefined: nothing. Throws
 * on anything but two whole numbers from 0: SQLite refuses the rest as a `LIMIT`, and a missing one would be no limit.
 */
export function indexBuildBudgetOf(cfg: Pick<EmberConfig, "indexBuildBudget">): { rows: number; bytes: number } | undefined {
  const own: unknown = cfg.indexBuildBudget;
  if (own === undefined) return INDEX_BUILD_BUDGET;
  if (own === false) return undefined;
  const { rows, bytes } = (own ?? {}) as Record<string, unknown>;
  const whole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  if (!whole(rows) || !whole(bytes)) {
    throw new Error(`createEmberWorker: indexBuildBudget must be false or { rows, bytes }, both whole numbers from 0 (got ${typeof own === "object" && own ? `{ rows: ${String(rows)}, bytes: ${String(bytes)} }` : shown(own)})`);
  }
  return { rows, bytes };
}
