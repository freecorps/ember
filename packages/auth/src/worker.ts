/**
 * Workerd side of `@freecorps/ember-auth`: the `Auth` Durable Object hosting Better Auth next to its SQLite,
 * the `/api/auth/*` fetch handler with Worker-side password hashing, and `verify(token)`.
 *
 *   // generated worker entry
 *   import authConfig from "../ember/auth.config.ts";
 *   const auth = emberAuth(authConfig, { project: "acme" });
 *   export const Auth = auth.Auth;
 *   export default createEmberWorker({ ..., auth });   // auth.verify(token)
 *   // and in fetch: (await auth.fetch(request, env)) ?? <ember routes>
 */
import { hiddenByInit, shownFields } from "./init-fields.ts";
import { AUTH_FIELDS, AUTH_HIDDEN_USER, AUTH_STOPPED, OWN_ALARM } from "./own-alarm.ts";
import { DurableObject, env as workerEnv } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { isAPIError } from "better-auth/api";
import { getAuthTables, parseSessionOutput, parseUserOutput } from "better-auth/db";
import type { JSONWebKeySet } from "jose";
import { guarded, type GuardedStorage } from "@freecorps/ember-server/turn-guard";
import { doSqliteAdapter, sqlStorageExecutor, storedForm, type SqlExecutor } from "./adapter.ts";
import { doubledMembers, inexact, maybeAnother, maybeTakenLine, refusedIds, rowToWrite } from "./import-members.ts";
import { activeOrgDDL } from "./active-org.ts";
import { organizationGuardDDL } from "./one-member.ts";
import { migrate, replicaJournalDDL, replicaJournalDropDDL, schemaFingerprint, ssoGuardDDL, ssoGuardDropDDL, tableSpecs, USER_JOURNAL_TABLE, userJournalDDL, userJournalDropDDL, usesNumericIds, type MigrateOptions } from "./ddl.ts";
import { bootIdFloors, idFloor, idFloorDDL } from "./id-floor.ts";
import { fetchTimeoutOf, resolveAuthConfig, type AuthEnv, type AuthSession, type EmberAuthConfig, type EmberAuthFactory } from "./define.ts";
import { appClaimsOf, type AppClaims } from "./app-claims.ts";
import { withFetchTimeout } from "./fetch-timeout.ts";
import { hiddenFieldsOf, hiddenUserFieldsOf, withoutHidden } from "./hidden.ts";
import { EMBER_SESSION_ENDPOINT, LOCAL_DEV_VAR, mintsRoute, ownDeleteUser, RATE_LIMIT_PROBE_PLUGIN, resolveAuthOptions, sessionClaims, sessionFromRow, signsIn, strictSessionRequest, userPasswordHooks, withoutCachedSession, withoutSession, type CapturedSession, type PasswordHooks, type UserChangeEvent } from "./options.ts";
import { authRoutePatterns, authRoutes, routerBasePath, type RouteTable } from "./routes.ts";
import { isDisabledAuthPath, workerRefreshOffReason } from "./disabled-paths.ts";
import { baseSecretOf, isAuthPath, isJwksRequest, jwksFromVerifier, makeVerifier, parseJwksEnv, rotatedSecretsOf, secretOf, staticIssuer, staticSettingsOfResolved, stringEnv, type AuthStaticSettings } from "./settings.ts";
import {
  assertPasswordRules,
  defaultHasher,
  LocalHashError,
  PASSWORD_RULES,
  precheckForStub,
  preparePasswordPlan,
  type CredentialHashResult,
  type CredentialLookup,
  type PasswordPlan,
  type PasswordRule,
  type RateLimitCheckResult,
  type RateLimitRequest,
  type SerializedResponse,
} from "./password.ts";
import { earlyRateLimitCheck, type EarlyRateLimitContext } from "./rate-limit-check.ts";
import {
  allKids,
  drainJwks,
  emergencyJwkRows,
  GrantKeyUnreadable,
  jwksBootWarnings,
  jwksGraceMs,
  jwksNames,
  jwksReadLimit,
  keyStatus,
  loadSigningKey,
  newGrantKey,
  readableGrantKey,
  readGrantKey,
  storeGrantKey,
  jwksTokenTtlMs,
  maintainJwks,
  missingKids,
  newestFirst,
  noteJwksRowid,
  jwksRowidFloor,
  RefreshDisabled,
  rewrapKeys,
  rotateJwkRows,
  rotateOnce,
  secretConfigOf,
  settleJwks,
  type AuthKeyStatus,
  type AuthSigningKey,
  type JwksNames,
  type OrderedJwks,
  type RotatedJwks,
  type SecretConfig,
  type SigningKeyMemo,
} from "./refresh/keys.ts";
import { forgetGeneration, Reencryption } from "./reencrypt.ts";
import { checkRotateOptions, confirmEmergency, type RotatedKeys } from "./refresh/emergency.ts";
import { refreshOnOf, refreshSettingsOf, rotationDelayForTests } from "./refresh/test-flag.ts";
import { outputSchemaOf, resolvedGetSessionOffReason, visibleNamesOf } from "./refresh/body-version.ts";
import { withoutBodyVersion } from "./refresh/body.ts";
import { MAX_GRANT_COOKIE } from "./refresh/cookie.ts";
import {
  buildPages,
  dropFeed,
  emptySpill,
  feedCurrent,
  feedDDL,
  feedGap,
  feedPagesOf,
  filterBytesOf,
  FeedIndex,
  feedHead,
  installFeed,
  pageOf,
  PRUNE_EVERY_MS,
  pruneFeed,
  FeedPointStale,
  readFeedPoint,
  recordClaimsVersion,
  readClaimsVersion,
  boundedLiveSessions,
  openUntil,
  ReconfirmRate,
  SUPPORTED_RECONFIRM_RATE,
  FEED_TABLE,
  SPILL_TABLE,
  SafePoint,
  WINDOW_PAGES,
  type AuthFeedPage,
  type AuthFeedSpill,
  type FeedPoint,
} from "./refresh/feed.ts";
import { grantSubkeys } from "./refresh/mint.ts";
import { buildSpillFilter } from "./refresh/spill.ts";
import { openGrant, signGrant, hash16, type GrantPayload } from "./refresh/grant.ts";
import { DRIFT_HEADER, kcOf, withoutInternalHeaders } from "./refresh/wire.ts";
import { emptyRefreshStats, shardedRefresh, sharedRefreshPath, type RefreshWorkerStats, type WaitUntil } from "./refresh/worker-path.ts";
import { mintsJwt, tellMinted, type Minted } from "./minted.ts";
import { answerIdentity, answerJwt, driftedClaims, GRANT_HEADER, grantBodyFor, noSessionAnswer, pFits, REFRESH_HEADER, requestCredential, RESET_HEADER, setCookieValue, setSessionData, SKEW_MS, slideOf } from "./refresh/issue.ts";
import { chunkedCookie, decodeSessionData, parseCookies, sessionDataDigest } from "./refresh/cookie.ts";
import { authShardIndexOf, authStub, uncountedAuthStub, type AuthShardAt } from "./stub.ts";
import {
  apiKeyShardOf,
  apiShard,
  AUTH_BAD_ROUTE_KEY,
  AUTH_MISROUTED,
  ORG_HOME_CALLS,
  AUTH_NOT_ROUTABLE,
  BODY_KEY_ROUTES,
  failureStatus,
  importPlaceKey,
  noRouteRedirect,
  notRoutable,
  ORG_SHARD_HEADER,
  parseRouteKey,
  place,
  queryShard,
  isSessionTokenShape,
  ROUTE_REDIRECT_HEADER,
  routeShard,
  shardOf,
  withoutRoutingHeaders,
  type AuthProbeKind,
  type AuthRouteBodyFields,
  type AuthRouteOptions,
  type PlaceKey,
} from "./routing.ts";
import { routedFetch, type RouteHost } from "./shards/route.ts";
import { ownsVerification } from "./shards/probe.ts";
import { busyAnswer, lazyConsume, routedRateLimit, type ConsumeAnswer, type ConsumeRpcAnswer, type RateLimitConsume, type RateLimitContext } from "./shards/rate-limit.ts";
import { bootLines, checkBootRecord, shardsChanged, type ShardsBootRecord, type ShardZero } from "./shards/boot.ts";
import { deployedMismatch, placeKeyIn, testShardsOf, withShardsOption, type RouteTrace } from "./shards/flag.ts";
import { createPlacement, type ShardHooks } from "./shards/placement.ts";
import { authReplicaSpec } from "./codegen.ts";
import { createRefs, REF_TABLES, refsDDL, repSpecOf, type RefAddAnswer, type RefAddMsg, type Refs, type RepState } from "./shards/refs.ts";
import { createMirror, mirrorDDL, type Mirror } from "./shards/mirror.ts";
import { APP_SYNC, appSyncHook, replicaFamilyHook, createAppSync, type AppSyncShard, type ReplicaFamily, type SyncRead } from "./shards/app-sync.ts";
import { SESSION_EVENTS, sessionEventsHook, sessionSubscriptionOf, type SessionEventsHook } from "./session-events.ts";
import { sessionJournalDDL, sessionJournalDropDDL, sessionSource, type SessionSource } from "./session-journal.ts";
import { dirHome, DIRECTORY_TABLES_DDL, directoryEntries, directoryPending, directoryTriggersDDL, keyOf, type QueryAnswer, type ReserveAnswer, type ReserveMsg } from "./shards/directory.ts";
import { QUEUE_DDL, queueDepth, stuckQueues, type QueuedMsg } from "./shards/queues.ts";
import { LIST_DEPTH, tierStatus, tierUsers, WindowRate, type AuthShardStatus } from "./shards/admin.ts";
import { needsShardsOptIn, tierJwks, tierRotate, withStaticFingerprint } from "./shards/keys.ts";
import { bodyKeys, createDirectory, type Directory } from "./shards/reservations.ts";
import { deferSends } from "./shards/sends.ts";
import { writeFirstOf } from "./shards/write-first.ts";
import { captureDatabaseHooks, type CapturedHooks } from "./plugin-hooks.ts";
import { sendCommands } from "./command-classes.ts";
import { createCommandApplier, type CommandApplierDeps, type AuthCommandIn, type AuthCommandOut, type AuthReadIn, type AuthReadOut, type CommandContext } from "./commands.ts";
import { AUTH_PARTIAL_COMMIT, AUTH_REMOTE_UNAVAILABLE, createRouter, homeUsersOnly, isRemoteRead, type RemoteAnswer, type RemoteOp, type Router } from "./shards/router.ts";
import { turnstileGate, type TurnstileSettings } from "./turnstile.ts";
import { authBasePath, type Identity } from "./types.ts";
import { toSessionInfo, type SessionInfo, type SessionQuery, type Verifier, type VerifyOptions, type VerifyResult } from "./verify.ts";
import { listSessions, listShardUsers, listUsers, revokeClaims, revokeSessions, type AdminAdapter, type AdminSession, type AdminUser, type ShardUsersPage, type UserList, type UserListQuery, type UserPosition, type UserQuery } from "./admin.ts";

export type { AuthEnv };

/** How long the status endpoint keeps its bounded live count (m3). */
const LIVE_COUNT_TTL_MS = 5 * 60_000;
/** How long a sign-in waits for the session that its browser had, on another Auth shard (`#withoutEndedSession`). */
const OPTIONAL_READ_MS = 500;

/**
 * Context handed to the profile-sync hook, inside the Auth DO. `shard`: on an Auth shard at N > 1, the consistent read
 * the profile row is taken from (#217 c5c, `shards/app-sync.ts`), set on every call there by the Auth class.
 */
export type UserChangeContext = { storage: DurableObjectStorage; env: AuthEnv; shard?: AppSyncShard };
export type ProfileSyncHook = (event: UserChangeEvent, user: Record<string, unknown>, ctx: UserChangeContext) => void | Promise<void>;

export interface EmberAuthSettings {
  /** Project name (`ember.json`): cookie prefix `<project>.session_token`. */
  project: string;
  /** DO namespace binding of the `Auth` class. Default "AUTH". */
  binding?: string;
  /** `idFromName` of the single Auth DO. Default "auth". */
  instance?: string;
  /** Public base URL (pins the JWT issuer). Default: env `EMBER_AUTH_URL`, then `baseURL` in the config. */
  baseURL?: string;
  /** Default: env `EMBER_AUTH_SECRET`, then `BETTER_AUTH_SECRET`. */
  secret?: string;
  /** The app's `defineApp({ origins })` (`app.origins`): Better Auth takes them as `trustedOrigins` too (#729). */
  origins?: { allowed(env: object): Iterable<string> } | undefined;
  /** Every verify does the authoritative DO lookup (path c). */
  sensitive?: boolean;
  /** Fail instead of hashing inside the DO when an endpoint was not prepared by the Worker. */
  strictHashing?: boolean;
  /**
   * Extra / overridden password-bearing endpoints (relative to basePath), over `PASSWORD_RULES` and the config's
   * `ember.passwordRules` (which is where an app declares them: the generated entry passes none).
   */
  passwordRules?: Record<string, PasswordRule>;
  /** Profile sync (PLAN §9): wire to the runtime outbox → `internal.users.sync`. */
  onUserChange?: ProfileSyncHook;
  /** Static JWKS embedded at deploy. Default: env `EMBER_AUTH_JWKS` (JSON). */
  jwks?: JSONWebKeySet;
  /** Env override (tests). Default: `env` from `cloudflare:workers`. */
  env?: AuthEnv;
  /**
   * Turnstile on sign-up / sign-in / password reset (ember.json `auth.turnstile`): siteverify as Better Auth's captcha
   * plugin does it (`turnstile.ts`), run in the Worker before any password work. Secret: env `TURNSTILE_SECRET_KEY`.
   */
  turnstile?: TurnstileSettings | true;
  /**
   * API keys as Ember identities (the api-key plugin with `enableSessionForAPIKeys: true`). Off by default: a client
   * exchanges its key for the usual JWT (`GET <basePath>/token` with the key header). On: a key sent as
   * `Authorization: Bearer <key>` verifies too, looked up in the Auth DO on every call (revoking the key ends it at
   * once; a bearer is routed by shape, so it costs one lookup either way, and a key shaped like a session token —
   * 32 alphanumerics, only possible with a `customKeyGenerator` — is not accepted as a bearer), and a `sensitive` check of a JWT minted from a key (its `sid` is the key id) finds the key by id instead of a
   * session. `header`: the plugin's `apiKeyHeaders` (default `x-api-key`).
   */
  apiKeys?: boolean | { header?: string };
}

/** RPC surface of the Auth DO used by the Worker (narrow on purpose: Better Auth types are huge). */
/**
 * `AuthRpc.handle`'s third argument (docs/design/auth-refresh.md §2.2, #217 b3): the Worker in `worker` mode passes it
 * on every auth request (an older Worker never does). With it, and only while the Auth DO serves the mode, the answer
 * may carry the internal headers `x-ember-refresh` (a grant) and `x-ember-grant-reset`, and a JWT-minting answer runs
 * the final check. `refresh`: the Worker asks for a grant (`/token`; `false` elsewhere). It is advisory: a 200 of
 * `/token` or of `/get-session` with `set-auth-jwt` carries a grant either way (§2.2 step 3), so a client that validates
 * its session through `/get-session` gets one too. `prev`: the grant the request carried (§2.5's claims drift check).
 */
export interface AuthHandleOptions {
  /** Worker refresh mode: advisory flag for `/token` (`false` elsewhere). Omit when not in `worker` refresh mode. */
  refresh?: boolean;
  prev?: string;
  /** Auth shards (§2.1): the shard index the Worker routed this request to. */
  shard?: number;
  /** Auth shards (§3): the directory key (`kind:key`, URI-encoded) the Worker routed by. */
  routeKey?: string;
  /** Auth shards (§3.1 step 4.3): whether the Worker routed by active organization. */
  activeOrg?: true;
  /** Auth shards (#250): raw pre-reservation fields parsed from the Worker's buffered JSON body. */
  bodyFields?: AuthRouteBodyFields;
}

export interface AuthRpc {
  handle(request: Request, plan?: PasswordPlan, opts?: AuthHandleOptions): Promise<Response>;
  /**
   * The stored password hash of the user a lookup names, or null. Auth shards (#217 c4a, §3.1 step 2): on the key's
   * directory shard, `{ home }` when another shard holds the user (the Worker asks there, and sends the request there).
   * With `rateLimit` (#288): checks Better Auth's rate limiter first and returns `{ response }` on refusal (429 / 404 /
   * 503 / 500), or `{ home, rateLimitChecked: true }` / `{ hash, rateLimitChecked: true }` when allowed (counted once).
   */
  credentialHash(lookup: CredentialLookup, rateLimit?: RateLimitRequest): Promise<CredentialHashResult>;
  /**
   * Early rate-limit check before Worker-side password hashing on hash-only password paths (#288). Runs Better Auth's
   * own limiter (same rules, IP resolution, storage, and shard routing at N > 1) and returns the serialized refusal
   * response (429 / 404 / 503 / 500) or null when allowed (counted once).
   */
  rateLimitCheck(request: RateLimitRequest): Promise<RateLimitCheckResult>;
  /** Auth shards (#217 c4a, §3.1 step 5): whether this shard holds a live verification row for a token-only link. */
  ownsVerification(kind: AuthProbeKind, token: string): Promise<boolean>;
  /**
   * Auth shards (#217 c4a, D-c9): one rate-limit consume on the shard `place("rl:" + key)` names; on another shard,
   * `{ misrouted }` (logged there), never a count.
   */
  consume(m: RateLimitConsume): Promise<ConsumeRpcAnswer>;
  lookupSession(q: SessionQuery): Promise<SessionInfo | null>;
  /** Newest first, marked `order: "newest-first"` (#298). */
  getJwks(): Promise<OrderedJwks>;
  stats(): Promise<AuthStats>;
  /** Current user row for profile sync (outbox recovery), or null. */
  userForSync(id: string): Promise<Record<string, unknown> | null>;
  /**
   * Retires the current JWT signing keys and mints a new one (key rotation), re-wraps the grant key under the newest
   * secret generation when it is older; answers the public JWKS and `wrappedUnder` (D-b12, `AuthKeyStatus`).
   * `rotationId` (`ember keys rotate`, one per run) makes it idempotent: an id already applied answers the recorded
   * answer (`replayed`) and mints nothing, so a retry never mints a second key (docs/design/auth-refresh.md §4.3).
   * `emergency` (no rotation id): also deletes every retired key (`/jwks` stops publishing them), replaces the grant key
   * and empties the spill, and answers `emergency: true` with `deletedKids` and `grantKid`; an answer without
   * `emergency: true` (an older Auth DO) is a failure for the caller.
   */
  rotateJwks(o?: { rotationId?: string; emergency?: boolean }): Promise<RotatedJwks>;
  /**
   * `rotateJwks({ rotationId })` with the id required: the method `keys/rotate-once` calls. An Auth DO of an older auth
   * package has no such method, so the call fails before anything is minted instead of rotating without the id.
   */
  rotateJwksOnce(rotationId: string): Promise<RotatedJwks>;
  /**
   * Internal (#217): the newest live JWT key, decrypted (minted first when none is live), and the grant key (generated at
   * the first call). Throws `RefreshDisabled` unless the Worker-side refresh is on (until b5, only under the internal test flag).
   */
  signingKey(): Promise<AuthSigningKey>;
  /**
   * Internal (#217 b2): the invalidation feed's pages `from`, `from + 1`, … up to `MAX_PAGES` (8) or up to the head's page, under one
   * safe point (docs/design/auth-refresh.md §3.3); `from` is clamped to the exact pages. `{ spill }` (b3): the current spill
   * filter (whatever `to` asks; the Worker pins it by its `(from, to)`), or null when nothing is folded.
   * Throws `RefreshDisabled` unless this Auth DO serves the Worker-side refresh (D-b8).
   */
  invalidations(q: { from: number } | { spill: number }): Promise<AuthFeedPage[] | AuthFeedSpill | null>;
  /** The grant key's state and the generation the key material is wrapped under (`GET /api/_ember/auth/status`). */
  authStatus(): Promise<AuthKeyStatus>;
  /**
   * Runs `auth.api[endpoint]` in the DO (a server-side call: no HTTP, no cookies set) and answers its result, or
   * `{ error }` with Better Auth's status and code when it throws. For the Worker's own code only: anything a plugin
   * marks server-only is reachable here. `home`, between Auth shards only (#589): the shard the caller's forwarded the
   * call to, since its organization lives there (`ORG_HOME_CALLS`).
   */
  api(endpoint: string, input?: AuthApiInput, home?: number): Promise<AuthApiResult>;
  /**
   * Inserts `user` and `account` rows as given (ids and password hashes kept), skipping ids already there
   * (`existing: "refuse"`: refusing the call instead), in one transaction. Answers why it imported nothing instead of throwing. (`importAuthTables` for the other tables.)
   */
  importUsers(rows: AuthImport): Promise<AuthImportResult>;
  /**
   * Inserts rows of any Better Auth table (`{ tables: { user, account, organization, member, ... } }`, by model key)
   * as given, parents before children, skipping ids already there (`existing: "refuse"`: refusing the call instead), in
   * one transaction. No hook runs; organization
   * data reaches the org shards through replication like any write (the triggers journal the inserts). Rows that would
   * make somebody a member of an organization twice are named in the refusal, and nothing is imported (#611).
   */
  importAuthTables(rows: AuthTablesImport): Promise<AuthTablesImportResult>;
  /** Dashboard: users (newest first; `q` matches email or name), without credentials. */
  adminUsers(q?: UserQuery): Promise<{ users: AdminUser[]; total: number; next: number | null }>;
  /** Dashboard at N Auth shards (§9): this shard's own users after `after`, for the Worker's merge (`tierUsers`). */
  adminUsersPage(o: { q?: string; limit: number; after: UserPosition | null }): Promise<ShardUsersPage>;
  /** Dashboard: a user's sessions, never their tokens. */
  adminSessions(userId: string): Promise<AdminSession[]>;
  /** Dashboard: ends one session or all of a user's; `claims`: what the runtime derives its revoke targets from (`revokeClaims`). */
  adminRevoke(o: { userId: string; sessionId?: string }): Promise<{ revoked: number; claims?: Record<string, string[]>; partial?: string[] }>;
  /**
   * Auth commands (#235, docs/design/auth-commands.md §4.4): the first rows of an app shard's pair, applied in order,
   * each once by `(source, id)`; one answer per command, up to the first `retry` (`commands.ts`).
   */
  applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]>;
  /**
   * The same, for every source but `global:main` (§7.1): an Auth DO of a version without the tenant checks does not have
   * it, so the call fails and the rows wait, where `applyCommands` would refuse them for good.
   */
  applyTenantCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]>;
  /** `ctx.authAdmin`'s reads (#235, §11): rows by the source's authority, public fields only (`commands.ts`). */
  readRows(source: string, query: AuthReadIn): Promise<AuthReadOut>;
  /** Auth shards (#217 c2, §5.2): D's answer to a reserve. Refused (`AuthNotRoutable`) where there is no directory. */
  reserve(m: ReserveMsg): Promise<ReserveAnswer>;
  /** Auth shards: the holder's answer to D's query about a key it may hold (§5.2 step 7). */
  queryKey(m: { kind: string; key: string; r: string }): Promise<QueryAnswer>;
  /** Auth shards: a delivery of `source`'s per-pair queue for this shard (D-c19); answers the acknowledged sequence. */
  deliver(m: { source: number; batch: QueuedMsg[] }): Promise<number>;
  /**
   * Auth shards (#217 c5a1, §6.2): an organization's shard registers with a user's home before it commits the first row
   * naming the user; answers the user's row, `deleted`, or `stale` (register again).
   */
  refAdd(m: RefAddMsg): Promise<RefAddAnswer>;
  /** Auth shards (#217 c5b2, re-check B): this shard's replica fingerprint and whether its backfill still runs. */
  repState(): Promise<RepState>;
  /** Internal (#217 c3a, §4.2): one adapter operation another Auth shard routed here; errors come back as data. */
  remote(m: RemoteOp): Promise<RemoteAnswer>;
}

/** What `api` passes to the endpoint: Better Auth's `{ body, query, headers }`. */
export type AuthApiInput = { body?: unknown; query?: Record<string, unknown>; headers?: [string, string][] };
export type AuthApiResult = { ok: true; value: unknown } | { ok: false; error: { status: number; code: string; message: string } };

/** Rows for `importUsers`: the `user` and `account` columns Better Auth stores; dates as `Date`, ISO text or ms. */
export type AuthImport = { users: Record<string, unknown>[]; accounts?: Record<string, unknown>[]; existing?: ImportExisting };
/**
 * What an import does with a row whose id is there already. `"skip"` (the default) leaves it out, whoever has the id.
 * `"refuse"`, for a first import, or one made again after a restore: nothing of the call is written unless each such row is
 * the same one, in every column given; that one is skipped. The error names the others by model and id. It looks at the rows
 * of the call alone: accounts or members whose user is not in the call are written, whoever has that user's id here.
 */
export type ImportExisting = "skip" | "refuse";
/**
 * With integer ids (#1145): of the rows skipped, the ids by model whose row here is not known to be made at the same time
 * and has another email, slug or other key. Maybe the same one, changed since. Maybe somebody else, who got the id after a restore: then the
 * accounts and memberships that the import has for it are theirs now: those that this call wrote are in `dependents`, by model.
 */
export type MaybeTaken = Record<string, string[]>;
/** Counts, or why nothing was imported (a row without an id, a row SQLite refused: the whole import is rolled back). */
export type AuthImportResult = { ok: true; users: number; accounts: number; skipped: number; maybeTaken?: MaybeTaken; dependents?: Record<string, string[]> } | { ok: false; error: string };
/** Rows for `importAuthTables`, by Better Auth model key; dates as `Date`, ISO text or ms; booleans as 0/1 or booleans. */
export type AuthTablesImport = { tables: Record<string, Record<string, unknown>[]>; existing?: ImportExisting };
/** Inserted rows per model, or why nothing was imported. */
export type AuthTablesImportResult = { ok: true; imported: Record<string, number>; skipped: number; maybeTaken?: MaybeTaken; dependents?: Record<string, string[]> } | { ok: false; error: string };

export type AuthStats = {
  localHashes: number;
  plannedHashes: number;
  plannedVerifies: number;
  migration: string[];
  /**
   * Refusals because the grant key was unreadable (a secret generation deleted or overwritten by hand, D-b12): one per
   * refused `signingKey()`, per boot and per rotation that could not re-wrap it. Status reads do not count.
   */
  grantKeyUnreadable: number;
  /** `/token` answers that wrote their own session's `s:`/`u:` row (§2.6: the signature of an unlisted hot column). */
  tokenSelfInvalidations: number;
  /** DO renewals whose signed claims differ from the grant they renewed, with no row or version bump to explain it (§2.5). */
  claimsDrift: number;
  /**
   * On an Auth shard (N > 1, #403): member → user joins read on the user's home, not its member-user copy: no copy row, a
   * partial one, or the caller with no session read on its home in the request (D-98: a cookie-cached session).
   */
  copyJoinFallbacks?: number;
};

export type { AuthFeedPage, AuthFeedSpill, AuthKeyStatus, AuthSigningKey, RotatedJwks };

type AuthInstance = {
  handler(request: Request): Promise<Response>;
  api: Record<string, (...args: any[]) => Promise<any>>;
  $context: Promise<any>;
};

const asHeaders = (h: [string, string][]) => new Headers(h);
const qi = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
/** Better Auth's email comparison in `findUserByEmail`. */
const nfcLower = (v: string) => v.normalize("NFC").toLowerCase();
type DirectTable = { name: string; col(field: string): string | undefined };
type DirectNames = { user: DirectTable; session: DirectTable; account: DirectTable };

export { isSessionTokenShape };

/** Instance of the Auth DO class (what `ctx.exports` / bindings see). */
export type AuthDurableObject = DurableObject<AuthEnv> & AuthRpc & { readonly options: BetterAuthOptions; [OWN_ALARM]?(): boolean };
export type AuthClass = new (ctx: DurableObjectState, env: AuthEnv) => AuthDurableObject;
/**
 * The same class, as `lazy.ts` constructs it inside its own `Auth` (which already holds `blockConcurrencyWhile`):
 * `deferBoot` leaves the boot (migration, journal triggers) to an explicit `boot()`.
 */
export type DeferredAuthClass = new (ctx: DurableObjectState, env: AuthEnv, opts: { deferBoot: true }) => AuthDurableObject & { boot(): Promise<void> };

export interface EmberAuth {
  basePath: string;
  /**
   * Internal (#217 c5c, under the `testShards` flag with N > 1): profile sync's calls from an app shard to the Auth
   * shards (`EmberAuthHook.appSync` of the runtime). Absent at N = 1.
   */
  appSync?: {
    shards: number;
    row(env: AuthEnv, userId: string): Promise<SyncRead>;
    /** #396: a page of users' current state, one call per home (`{ error }` for a user whose home failed). */
    rows(env: AuthEnv, userIds: string[]): Promise<Array<SyncRead | { error: string }>>;
    /** #396: the Auth shard a user is homed on (its id's tag). */
    home(userId: string): number;
    targets(env: AuthEnv, userId: string): Promise<string[]>;
    /** `epoch` (#396): the lineage epoch the app shard's mark belongs to (null: none); absent from a runtime before it. */
    audit(env: AuthEnv, shard: number, target: string, mark: number, cursor?: { after: number; until: number; all?: boolean }, epoch?: string | null): Promise<{ sent: number; next: { after: number; until: number; all?: boolean } | null }>;
    /** The admin endpoints' `auth` replication source (#217 c5b2, D-95): a target at its home, `*All` at each shard. */
    replicas?: ReplicaFamily<AuthEnv>;
  };
  /** The `Auth` Durable Object class: export it from the Worker entry under the binding's class name. */
  Auth: AuthClass;
  /**
   * Handle `<basePath>/*` (password work in the Worker); null for other paths. `ctx`: the Worker's `ExecutionContext`,
   * for the background feed refreshes of `ember.refresh` mode `"worker"` (without it they run inline). `minted`: told the
   * claims of the JWT that the answer hands out, in `ctx.waitUntil` (`ember.prewarm`, minted.ts).
   */
  fetch(request: Request, env?: AuthEnv, ctx?: WaitUntil, minted?: Minted): Promise<Response | null>;
  /**
   * `EmberAuthHook.verify`: JWT → cookie-cache value (of its session as it is now) → session token. Like every `verify*` here: null when the token is
   * invalid (forged, expired, ended, unknown, or not a credential at all: anything outside visible ASCII); throws an
   * error with `code: "AuthUnavailable"` when it could not be checked (the session store or the signing keys out of
   * reach, #424). A caller that is not the Ember Worker fails closed on that throw (a 500 unless it answers 503 itself).
   */
  verify(token: string, o?: VerifyOptions): Promise<Identity | null>;
  /** `EmberAuthHook.renews`: true with `ember.claims`, whose session identities end after `ember.jwtTtl` (#651). */
  renews(): boolean;
  /** `EmberAuthHook.tokenTtl`: how long a JWT lives, in seconds (`ember.jwtTtl`); null when that is no duration. */
  tokenTtl(): number | null;
  /** `EmberAuthHook.shardOf`: the Auth shard that a renewal of `token` asks; undefined without `ember.shards`. */
  shardOf(token: string, renewal: { sid?: string }): number | undefined;
  /** Always the authoritative DO lookup (revocation-exact). Null or `AuthUnavailable`, as `verify`. */
  verifySensitive(token: string): Promise<Identity | null>;
  /** The request's bearer, cookie cache (as old as `cookieCacheMaxAge`, unless `sensitive`) or session cookie. Null or `AuthUnavailable`, as `verify`. */
  verifyRequest(request: Request, o?: VerifyOptions): Promise<Identity | null>;
  /** `verify` with how the token was checked (`via`). Null or `AuthUnavailable`, as `verify`. */
  verifyDetailed(token: string, o?: VerifyOptions): Promise<VerifyResult | null>;
  /** `verifyRequest` with `via`. Null or `AuthUnavailable`, as `verify`. */
  verifyRequestDetailed(request: Request, o?: VerifyOptions): Promise<VerifyResult | null>;
  /**
   * Stub of the Auth DO (internal RPC): the real `DurableObjectStub`, so its direct calls are not counted as singleton
   * RPCs (PLAN D16); every call this package makes itself is.
   */
  stub(env?: AuthEnv): AuthRpc;
  api(endpoint: string, input?: AuthApiInput, env?: AuthEnv): Promise<AuthApiResult>;
  /**
   * Key rotation: retire the current JWT signing key(s) and mint a new one; returns the public JWKS and `wrappedUnder`,
   * the secret generation the key material is wrapped under (the CLI's confirmation before it deletes older ones).
   * `rotationId`: idempotent per id (`AuthRpc.rotateJwks`); `replayed` when the id was already applied. At N Auth shards
   * (#217 c6c) an emergency needs `shards: true`, the caller's word that it handles a failure naming the shards that did
   * not rotate (`AuthCliOutdated`, code `cli_outdated`, before any shard is asked, otherwise); ignored at N = 1.
   */
  rotateKeys(env?: AuthEnv, o?: { rotationId?: string; emergency?: boolean; shards?: boolean }): Promise<RotatedKeys>;
  /** `POST /api/_ember/keys/rotate-once`: `rotateKeys` with the id required, through `AuthRpc.rotateJwksOnce`. */
  rotateKeysOnce(env: AuthEnv, rotationId: string): Promise<RotatedKeys>;
  /** `GET /api/_ember/auth/status`: the grant key's state and `wrappedUnder`. */
  status(env?: AuthEnv): Promise<AuthKeyStatus>;
  /** `GET /api/_ember/keys/rotate-emergency`: the Auth DO's current public JWKS, read from it (`AuthRpc.getJwks`). */
  jwks(env?: AuthEnv): Promise<OrderedJwks>;
  /** `EmberAuthHook.sessionEvents` (#235): what app shards ask about session events; absent unless the config subscribes. */
  sessionEvents?: SessionEventsHook<AuthEnv>;
  /** `EmberAuthHook.commands` (#235): an app shard's alarm hands a pair's first rows to its Auth shard. */
  commands: {
    /** N > 1 only: the number of Auth shards, and the directory shard of a key (auth-commands.md §4.2). */
    shards?: number;
    resolve?(env: AuthEnv, kind: string, key: string): Promise<number>;
    apply(env: AuthEnv, target: number, source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]>;
    /** One read of `ctx.authAdmin` (§11). */
    read(env: AuthEnv, target: number, source: string, query: AuthReadIn): Promise<AuthReadOut>;
  };
  /** Users and sessions for the Ember Dashboard (never credentials or session tokens). */
  admin: {
    /**
     * Newest first. D-105: with `partial: true` the answer of every N (`UserList`: at N Auth shards §9's opaque cursor,
     * `shard`, `missingShards`, `total` only when every shard answered); without it N = 1's whole answer at every N
     * (an offset `next`, at N Auth shards within N × (offset + limit) ≤ 10,000 rows), a missing shard thrown
     * (`AuthRemoteUnavailable`).
     *
     * The types hold only for the query as written: never widen a `UserListQuery` to `UserQuery`, nor pass one through a
     * generic `T extends UserQuery`, since its `partial: true` would then take the partial path typed as the whole answer.
     */
    users(env: AuthEnv, q: UserQuery & { partial: false }): Promise<{ users: AdminUser[]; total: number; next: number | null }>;
    users(env: AuthEnv, q: UserQuery & { partial: true }): Promise<UserList>;
    users(env: AuthEnv, q: UserQuery & { partial: boolean }): Promise<UserList>;
    // Last: `ReturnType` and `Parameters` read it, so they keep N = 1's answer type (re-check B nit 1). `partial?: false`:
    // a query whose `partial` may be true (a `UserListQuery`) matches no overload, never this one (re-check C BL-C1).
    users(env: AuthEnv, q?: UserQuery & { partial?: false }): Promise<{ users: AdminUser[]; total: number; next: number | null }>;
    sessions(env: AuthEnv, userId: string): Promise<AdminSession[]>;
    revoke(env: AuthEnv, o: { userId: string; sessionId?: string }): Promise<{ revoked: number; claims?: Record<string, string[]>; partial?: string[] }>;
  };
  verifier(): Verifier;
  /** This isolate's counters: password work done in the Worker, and the `/token` refresh path (`ember.refresh`). */
  workerStats(): EmberAuthWorkerStats;
  /** What the Worker needs from the config without Better Auth (`lazy.ts` checks the CLI's copy against it). */
  staticSettings: AuthStaticSettings;
  /**
   * `fetch` for a request that already passed the Turnstile gate (`lazy.ts`, which gates without loading Better Auth):
   * the rest of the same handler. Tokens are single-use, so the gate must not run twice. `rateLimitChecked` carries
   * whether an early rate-limit check already consumed the request's slot before a lazy fallback (#288).
   */
  fetchGated(request: Request, env?: AuthEnv, ctx?: WaitUntil, rateLimitChecked?: boolean): Promise<Response | null>;
}

/** `EmberAuth.workerStats()`. */
export type EmberAuthWorkerStats = {
  workerHashes: number;
  workerVerifies: number;
  /** Auth shards only (N > 1, absent at N = 1): A18's timing pad lookups that failed and were dropped (c4a-11). */
  shardPadFailures?: number;
} & RefreshWorkerStats;

/**
 * #217 c4b (review A m2): the final check's rerun answer, with the reset a remote write of the first run answered (the
 * rerun runs outside the remote-reset scope, and its write already committed).
 */
function withReset(r: Response, reset: string | null | undefined): Response {
  if (!reset) return r;
  const headers = new Headers(r.headers);
  headers.set(RESET_HEADER, reset);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
}

/**
 * Whether the journal triggers in the database are exactly the ones `ddl` creates (same SQL text) and none it drops is
 * left: then the boot has nothing to re-create. A table rebuild (it drops its triggers), a changed column list or a
 * replication switch all show as a difference. So does a table `ddl` creates and the database lacks: its triggers alone
 * would fail every write they follow.
 */
function triggersCurrent(sql: SqlStorage, ddl: string[]): boolean {
  const want = new Map<string, string>();
  const gone = new Set<string>();
  const tables = new Set<string>();
  for (const stmt of ddl) {
    const table = /^CREATE TABLE IF NOT EXISTS "([^"]+)"/.exec(stmt);
    if (table) tables.add(table[1]!);
    const created = /^CREATE TRIGGER "([^"]+)"/.exec(stmt);
    if (created) {
      want.set(created[1]!, stmt);
      gone.delete(created[1]!);
      continue;
    }
    const dropped = /^DROP TRIGGER IF EXISTS "([^"]+)"/.exec(stmt);
    if (dropped && !want.has(dropped[1]!)) gone.add(dropped[1]!);
  }
  const have = new Map(sql.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`).toArray().map((r) => [String(r.name), String(r.sql)] as const));
  for (const r of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray()) tables.delete(String(r.name));
  if (tables.size) return false;
  for (const [name, stmt] of want) if (have.get(name) !== stmt) return false;
  for (const name of gone) if (have.has(name)) return false;
  return true;
}

let tokenHooksWarned = false;

/** What a shard answers to a request named for another (`#misrouted`), whole: what `api` tells from an app's own error. */
const misroutedMessage = (routed: number | null, reached: number | null | undefined) => `${AUTH_MISROUTED}: routed to Auth shard ${routed ?? "?"}, reached ${reached ?? "an object that is no Auth shard"}`;

/**
 * The methods `#watchFields` holds back nothing of (#507): what the boot runs, and what one Auth shard asks another, which
 * never leaves the Auth objects (each of them refuses its own callers).
 */
const INSIDE: ReadonlySet<string> = new Set(["migrate", "alarm", "reserve", "queryKey", "deliver", "refAdd", "repState", "remote"]);

export function emberAuth(input: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, settings: EmberAuthSettings): EmberAuth {
  const getEnv = (): AuthEnv => settings.env ?? (workerEnv as unknown as AuthEnv);
  // The function form gets the Worker's env (`cloudflare:workers`, or `settings.env` in tests): the same bindings and
  // variables the `Auth` DO sees, so its hooks can write D1 or call another Durable Object.
  const config = resolveAuthConfig(input, getEnv());
  const bindingName = settings.binding ?? "AUTH";
  const instance = settings.instance ?? "auth";
  const basePath = authBasePath(config.basePath);
  const configRules = (config as { ember?: { passwordRules?: unknown } }).ember?.passwordRules;
  const rules: Record<string, PasswordRule> = {
    ...PASSWORD_RULES,
    ...(configRules !== undefined ? assertPasswordRules(configRules, "auth: ember.passwordRules") : {}),
    ...(settings.passwordRules ? assertPasswordRules(settings.passwordRules, "emberAuth: passwordRules") : {}),
  };
  const hasher: PasswordHooks = userPasswordHooks(config) ?? defaultHasher;
  const workerStats = { workerHashes: 0, workerVerifies: 0 };
  const rotationDelay = rotationDelayForTests(settings);
  if (settings.turnstile && (config.plugins ?? []).some((p) => p.id === "captcha")) {
    throw new Error("auth: auth.turnstile (ember.json) and a captcha() plugin in auth.config.ts are mutually exclusive: keep one");
  }
  const gate = settings.turnstile ? turnstileGate(settings.turnstile, { basePath, ...(config.advanced ? { advanced: config.advanced } : {}) }) : null;
  const countingHasher: PasswordHooks = {
    hash: (p) => (workerStats.workerHashes++, hasher.hash(p)),
    verify: (d) => (workerStats.workerVerifies++, hasher.verify(d)),
  };

  const staticSettings = staticSettingsOfResolved(config);
  const rotatedOf = (env: AuthEnv) => rotatedSecretsOf(settings, env);
  const baseURLOf = (env: AuthEnv) =>
    settings.baseURL ?? stringEnv(env, "EMBER_AUTH_URL") ?? (typeof config.baseURL === "string" ? config.baseURL : undefined);

  // Auth shards (#217 c1, c6d): `ember.shards` > 1 (or the internal `testShards` flag's N > 1); null otherwise, and then
  // every stub, option and hook below is exactly today's. The flag's refresh knobs apply at every N (tests only).
  const { layout, refreshKnobs } = withShardsOption(testShardsOf(settings), (config as { ember?: { shards?: number; locationHint?: string } }).ember);
  const at = (shard: number): AuthShardAt | undefined =>
    layout ? { shard, ...(layout.locationHint ? { locationHint: layout.locationHint } : {}), ...(layout.observeRpc ? { observe: (m: string) => layout.observeRpc!(shard, m) } : {}) } : undefined;
  const stubOf = (env: AuthEnv, shard = 0): AuthRpc => authStub<AuthRpc>(env, bindingName, instance, at(shard));
  const rawStubOf = (env: AuthEnv): AuthRpc => uncountedAuthStub<AuthRpc>(env, bindingName, instance);
  /** What the config lets out of the Auth object (#507): read here, before any object runs an `init` that may write in it. */
  const shown = shownFields(config, !!settings.onUserChange);
  let placeKey: Promise<PlaceKey> | null = null;
  // Imported once per isolate (the flag's key, else the `EMBER_AUTH_PLACE_KEY` secret); a failure is not cached (the
  // next create tries again).
  const placeKeyOf = (): Promise<PlaceKey> =>
    (placeKey ??= Promise.resolve()
      .then(() => importPlaceKey(placeKeyIn(layout!, getEnv())))
      .catch((e: unknown) => {
        placeKey = null;
        throw e;
      }));

  const apiKeyHeader = settings.apiKeys ? ((typeof settings.apiKeys === "object" ? settings.apiKeys.header : undefined) ?? "x-api-key").toLowerCase() : null;
  /** The shard a session lookup goes to (§3.1 step 1): 0 without shards. */
  const lookupShard = (q: SessionQuery | undefined): number => (layout && q ? queryShard(q, { n: layout.n, project: settings.project, apiKeyHeader }) : 0);
  /** The shard of a row owned by `id` (§9: per-user admin actions route by the user id's tag): 0 without shards. */
  const ownerShard = (id: unknown): number => (layout ? shardOf(id, layout.n) : 0);
  // D-94 (#217 c5b2), at N > 1 only: the replica spec's user columns (`rep`) and its fingerprint (the backfill's trigger).
  const repSpec = layout && (config as { ember?: { replicate?: { organization?: unknown } } }).ember?.replicate?.organization ? authReplicaSpec(config, { project: settings.project }) : null;
  const rep = repSpecOf(repSpec);
  /** #235: the app's subscription to session events, or null. */
  const sessionSub = sessionSubscriptionOf((config as { ember?: unknown }).ember, "auth");
  /** The shard of a server-side `api()` call (`apiShard`): 0 without shards. */
  const apiShardOf = (input: AuthApiInput): number => (layout ? apiShard(input, { n: layout.n, project: settings.project, apiKeyHeader }) : 0);
  /** The shard a request's API keys name (`apiKeyShardOf`, review A-1 on #374): the router answers a key's hash only there. */
  const keyShardOf = (headers: Headers, body?: unknown): { apiKeyShard?: number } => {
    const k = layout ? apiKeyShardOf({ headers, body, n: layout.n, apiKeyHeader }) : undefined;
    return k === undefined ? {} : { apiKeyShard: k };
  };
  /** The Worker's routing of `<basePath>/*` at N > 1 (`shards/route.ts`, shared with `emberAuthLazy`). */
  const routeHost: RouteHost | null = layout
    ? { n: layout.n, project: settings.project, apiKeyHeader, placeKey: placeKeyOf, secret: (env) => secretOf(settings, env as AuthEnv), stub: (env, k) => stubOf(env as AuthEnv, k), stats: { padFailures: 0 } }
    : null;

  const planStore = new AsyncLocalStorage<PasswordPlan | undefined>();
  /** Sentinel response for `storage: "memory"` early rate-limit probes (#288): stops `auth.handler` right after `onRequestRateLimit`. */
  const rateLimitProbeStore = new AsyncLocalStorage<Response>();
  /**
   * The sessions a JWT-minting answer used (§2.2): captured only from the hook runs of the request `#handleRefresh`
   * handed to Better Auth (`request`), never from a nested `auth.api` call made inside it (no `ctx.request`, or another
   * one). One entry per distinct session: two of them (an app hook forwarding `ctx.request` with other credentials)
   * issue no grant, and the final check runs on each. `synthetic` is decided as the capture runs (`classify`): no
   * `session` row, no `s:` row after `h0`, and every row since `h0` still kept.
   */
  type Captured = { c: CapturedSession; synthetic: boolean };
  type CaptureBox = { request: Request; classify: ((c: CapturedSession) => boolean) | null; sessions: Captured[] };
  const captureStore = new AsyncLocalStorage<CaptureBox>();
  /**
   * #217 c4b (§7.2, D-77, D-84): the caller's session token while a shard serves a refresh-path request for a session
   * another shard holds, and the reset a remote write answered for it (`Kc(token)` under the session's shard's key).
   */
  const remoteReset = new AsyncLocalStorage<{ token: string; reset: string | null }>();
  const captureInto = (c: CapturedSession, request: Request | undefined) => {
    const box = captureStore.getStore();
    if (!box || request !== box.request) return;
    const synthetic = box.classify?.(c) ?? false;
    const i = box.sessions.findIndex((x) => x.c.session.id === c.session.id && x.c.session.token === c.session.token);
    // The same session again (a slide): its latest capture, synthetic only if every capture said so.
    if (i >= 0) box.sessions[i] = { c, synthetic: box.sessions[i]!.synthetic && synthetic };
    else box.sessions.push({ c, synthetic });
  };
  // `ember.fetchTimeoutMs`: Better Auth's init and every call into it run in this scope (`fetch-timeout.ts`).
  const fetchTimeoutMs = fetchTimeoutOf(config);
  const bounded = <T>(fn: () => T): T => withFetchTimeout(fetchTimeoutMs, fn);
  /**
   * What a JWT minted from this session would carry, or null without `ember.claims` (the caller's own answer then, at no
   * cost). A claims function that throws (or runs out of time, `app-claims.ts`) throws here too: could not check (#424),
   * never an identity without its claims, which a deny check would let through.
   */
  const claimed = async (info: SessionInfo | null, session: unknown, mintClaims: ReturnType<typeof sessionClaims> | null): Promise<SessionInfo | null> => {
    if (!info || !mintClaims) return info;
    try {
      return { ...info, claims: await mintClaims(session as AuthSession) };
    } catch (e) {
      // Never as thrown: an `APIError` of the app's would read as Better Auth refusing the credential.
      const why = e instanceof Error ? e.message : String(e);
      // A function that checks a session of its own fails with that check: said once.
      throw new Error(why.startsWith("auth: ember.claims failed: ") ? why : `auth: ember.claims failed: ${why}`, { cause: e });
    }
  };

  class Auth extends DurableObject<AuthEnv> implements AuthRpc {
    readonly auth: AuthInstance;
    readonly options: BetterAuthOptions;
    /** The app's `ember.claims`, and what a JWT of now would carry (`claimed`); neither without it. */
    readonly #appClaims: AppClaims | undefined = appClaimsOf(config);
    readonly #mintClaims = this.#appClaims ? sessionClaims(config, undefined, this.#appClaims) : null;
    /** `user` fields that never leave the DO (`hidden.ts`). */
    private hiddenUser: ReadonlySet<string> = new Set();
    /** Better Auth's database hooks (`plugin-hooks.ts`): what the Auth commands write through (#235). */
    readonly #databaseHooks: CapturedHooks;
    private counters = { localHashes: 0, plannedHashes: 0, plannedVerifies: 0, grantKeyUnreadable: 0, tokenSelfInvalidations: 0, claimsDrift: 0 };
    /** Logged once per wake (§2.5, §2.6). */
    #driftLogged = false;
    #selfLogged = false;
    #noCaptureLogged = false;
    /** `signingKey()`'s decrypted material, by the stored ciphertexts it came from (§4.1). */
    #keyMemo: SigningKeyMemo | null = null;
    /** #358: the one read of Better Auth's resolved `disabledPaths` (`#tokenServed`), once it ran or while it runs. */
    #pathsRead: Promise<void> | null = null;
    #grantUnreadableLogged = false;
    /** D-b22: reconfirmation renewals over a rolling 10 minutes (loaded at boot), and its warning, once per wake. */
    readonly #reconfirm = new ReconfirmRate();
    /** The status endpoint's last bounded live count (m3): at most one per `LIVE_COUNT_TTL_MS`. */
    #liveCount: { at: number; n: number } | null = null;
    /** §9's status on an Auth shard (#217 c6): its user and directory counts (each a scan, at most one per `LIVE_COUNT_TTL_MS`), `sensitive` checks, 503s. */
    #counts: { at: number; users: number | undefined; entries: number } | null = null;
    readonly #sensitive = new WindowRate();
    #busy = 0;
    #scaleLogged = false;
    private applied: string[] = [];
    /**
     * Worker-side refresh (#217): the settings this object booted with (`ember.refresh` with `mode: "worker"`, or the
     * internal test flag), read at boot. `#serving`: the boot installed the feed (D-b8).
     */
    #refresh: ReturnType<typeof refreshSettingsOf> = null;
    #serving = false;
    readonly #safe = new SafePoint();
    readonly #index = new FeedIndex();
    /** Feed reads run one at a time (the in-memory index), and so does the prune between them. */
    #feedChain: Promise<unknown> = Promise.resolve();
    #prunedAt = -Infinity;
    #feedKey: { raw: string; kid: string; kf: CryptoKey; kg: CryptoKey; kc: CryptoKey; kb: CryptoKey } | null = null;
    /** Q12 (get-session-worker.md §1.2): the session fields `/get-session`'s body drops, while grants carry a body. */
    #body: { hidden: ReadonlySet<string> } | null = null;
    /** Why this DO's boot turned Q12 off although the static settings ask for it (`authStatus().getSession.why`). */
    #getSessionOff: string | null = null;
    /** The spill filter of `(ep, kid, from, to)`, built once per spill state (§3.3). */
    #filter: { id: string; value: Promise<AuthFeedSpill | null> } | null = null;
    /** Auth shards (§2.1): this object's index among the N, from its name (null: none of them); undefined at N = 1. */
    readonly #shard: number | null | undefined;
    /** A synchronous transaction of it is saved whole or not at all (docs/design/partial-writes.md §4; Better Auth's own, `storage.transaction`, is without it). */
    readonly #db: GuardedStorage<SqlStorage>;
    /** The uniqueness directory (§5, #217 c2): on an Auth shard only; null at N = 1. */
    #directory: Directory | null = null;
    /** The adapter's router (§4.1, #217 c3a): on an Auth shard only; null at N = 1. */
    #adapterRouter: Router | null = null;
    /** #235: the reads behind session events, when the app subscribes and this is an Auth object that holds users. */
    readonly #sessionSource: SessionSource | undefined;
    /** The boot record (§11.1, #217 c6d), and why this object serves nothing (its boot stopped before `migrate()`). */
    #bootRecord: ShardsBootRecord | null = null;
    #stop: { why: string } | null = null;
    /** #507: `AUTH_FIELDS`, and the error it rejects with once it did. */
    #fields: Promise<void> | null = null;
    #fieldHidden: Error | null = null;
    /**
     * With integer ids, until the boot has them ready (`#idFloors`): `betterAuth()` runs the plugins' `init` from the
     * constructor on, and what one creates waits for it. The boot waits for Better Auth's context nowhere before that.
     */
    #floors: { up: Promise<void>; open(): void; fail(e: unknown): void } | null = null;

    // #217 c6d: once the boot refused (`AuthShardsChanged`), every method serves nothing but the status, and the alarm
    // does nothing (no retry).
    static {
      const proto = Auth.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
      for (const m of Object.getOwnPropertyNames(Auth.prototype)) {
        const f = Object.getOwnPropertyDescriptor(Auth.prototype, m)?.value as unknown;
        if (typeof f !== "function" || ["constructor", "boot", "authStatus", "fetch"].includes(m)) continue;
        proto[m] = function (this: Auth, ...a: unknown[]) {
          const run = () => (f as (...a: unknown[]) => unknown).apply(this, a);
          if (!this.#stop) return this.#fields && !INSIDE.has(m) ? this.#fields.then(run, (e: unknown) => (this.#fieldHidden ? Promise.reject(e as Error) : run())) : run();
          return m === "alarm" ? Promise.resolve() : Promise.reject(shardsChanged(this.#stop.why));
        };
      }
    }

    constructor(ctx: DurableObjectState, env: AuthEnv, opts?: { deferBoot?: boolean }) {
      super(ctx, env);
      this.#db = guarded(ctx.storage, "the Auth object");
      this.#shard = layout ? authShardIndexOf(env, bindingName, instance, ctx.id, layout.n) : undefined;
      // The re-run's pinned ids (#217 c3b): read through the router, created below.
      const placement = layout
        ? createPlacement({
            n: layout.n,
            self: this.#shard ?? null,
            placeKey: placeKeyOf,
            pin: (model, v, draw) => (this.#adapterRouter ? this.#adapterRouter.pin(model, v, draw) : draw()),
            // §6.2 (#217 c5a1): the organization hooks' registration with a user's home, through the router.
            refAdd: (userId) => (this.#adapterRouter ? this.#adapterRouter.refAdd(userId) : Promise.reject(notRoutable("refAdd on an object that is no Auth shard"))),
            // #412: Better Auth's `deleteUser` routed by the user's home.
            deleteUser: (userId, own) => (this.#adapterRouter ? this.#adapterRouter.deleteUser(userId, own) : Promise.reject(notRoutable("deleteUser on an object that is no Auth shard"))),
          })
        : null;
      this.#placement = placement;
      // While the feed is served, the outermost transaction records its safe point (§3.2) as it opens, and drops it
      // once it has committed or rolled back.
      const transaction: SqlExecutor["transaction"] = async (fn) => {
        // Outside the transaction: the boot has its own (`#floors`).
        if (this.#floors) await this.#floors.up;
        if (!this.#serving) return ctx.storage.transaction(() => fn(executor));
        let open: { h: number; t: number } | undefined;
        const run = ctx.storage.transaction(() => {
          open = this.#safe.open(feedHead(this.#db.sql), this.#now());
          return fn(executor);
        });
        return run.finally(() => open && this.#safe.close(open));
      };
      const executor = sqlStorageExecutor(this.#db.sql, transaction);
      const password: PasswordHooks = {
        hash: async (pw) => {
          const hit = planStore.getStore()?.hashes.find(([p]) => p === pw);
          if (hit) {
            this.counters.plannedHashes++;
            return hit[1];
          }
          if (settings.strictHashing) throw new LocalHashError("password hash");
          this.counters.localHashes++;
          return hasher.hash(pw);
        },
        verify: async ({ hash, password: pw }) => {
          const hit = planStore.getStore()?.verdicts.find((v) => v.hash === hash && v.password === pw);
          if (hit) {
            this.counters.plannedVerifies++;
            return hit.ok;
          }
          if (settings.strictHashing) throw new LocalHashError("password verify");
          this.counters.localHashes++;
          return hasher.verify({ hash, password: pw });
        },
      };
      const onUserChange = settings.onUserChange;
      // Hidden user fields (`hidden.ts`: `returned: false`, `ember.hiddenUserFields`) never reach the profile sync. At
      // N > 1 every caller (a local write's hook, a routed write applied here) gets this shard's consistent read with it
      // (#217 c5c review A B1): the context is completed here, once, so no path can leave it out.
      const sync: ProfileSyncHook | undefined = onUserChange && ((event, user, c) => onUserChange(event, withoutHidden(user, this.hiddenUser), this.#appSync ? { ...c, shard: this.#appSync } : c));
      const self = this.#shard;
      let writeFirst: () => boolean = () => false;
      // Auth shards (#217 c3a): the adapter's router, and hook locality (§4.2): the profile sync runs on the user's home
      // only, which runs it as it applies a write another shard routed there.
      const router =
        layout && typeof self === "number"
          ? createRouter({
              n: layout.n,
              self,
              placeKey: placeKeyOf,
              sql: this.#db.sql,
              keys: () => this.#dir().keys,
              remote: async (k, op) => {
                // #217 c4b (§7.2, D-77): a write sent while this shard serves a refresh-path request for a session it
                // does not hold carries that session's token, to that session's shard only (its tag; legacy: shard 0); the
                // target answers the caller's reset, kept for the answer. A write that carried it and failed (refused, or
                // its answer lost: it may have committed) keeps `"1"` unless a value came (review A m2, fail-closed).
                const scope = remoteReset.getStore();
                const sent = !!scope && !isRemoteRead(op.op) && shardOf(scope.token, layout.n) === k;
                let a: RemoteAnswer;
                try {
                  a = await authStub<AuthRpc>(env, bindingName, instance, at(k)).remote(sent ? { ...op, reset: scope!.token } : op);
                } catch (e) {
                  if (sent) scope!.reset ??= "1";
                  throw e;
                }
                if (sent && !a.ok) scope!.reset ??= "1";
                if (!a.ok || !("value" in a) || a.reset === undefined) return a;
                const { reset, ...answer } = a;
                if (scope && typeof reset === "string" && (scope.reset === null || scope.reset === "1")) scope.reset = reset;
                return answer;
              },
              reserve: (wanted, fn, to) => this.#dir().withKeys(wanted, fn, to),
              // §6.2–§6.3 (#217 c5a1): the registration with a user's home, and this shard's references and copy.
              refAdd: (userId, command) => this.#ref().register(userId, command),
              // #412: Better Auth's own delete, unwrapped: a served `deleteUser` is never routed again.
              deleteUser: async (userId) => ownDeleteUser((await this.auth.$context).internalAdapter)!(userId),
              refs: {
                registered: (userId) => this.#ref().registered(userId),
                registerHere: (userId) => this.#ref().registerHere(userId),
                copied: (ids) => this.#ref().copied(ids),
                referencing: (u) => this.#ref().referencing(u),
              },
              // §6.4 (#217 c5b1): the membership mirror answers `member` and `teamMember where userId`.
              mirror: { rows: (kind, userId) => this.#mir().rows(kind, userId), shown: (v) => this.#mir().shown(v) },
              // #217 c5b4 (D-99): sso's reads by domain, from this shard's SSO domain index.
              sso: () => this.#dir().sso,
              ...(layout.deadline ? { deadline: layout.deadline } : {}),
              reserved: (kind, key) => this.#dir().reserved(kind, key),
              scoped: (fn) => this.#dir().scoped(fn),
              // D-77: an account create hook (the app's, or one a plugin's `init` returns) could change the row written
              // first after Better Auth checked it. Off until the options are watched below (fail-closed).
              writeFirst: () => writeFirst(),
              ...(layout.observeRoutes ? { onRoute: (t: RouteTrace) => layout.observeRoutes!(self, t) } : {}),
              ...(layout.observeTransactions ? { onTransaction: (t: { flow: string | undefined; runs: number; committed: boolean }) => layout.observeTransactions!(self, t) } : {}),
              ...(sync
                ? {
                    profileSync: {
                      read: async (id: string) => (await (await this.auth.$context).internalAdapter.findUserById(id)) as Record<string, unknown> | null,
                      written: (event: UserChangeEvent, user: Record<string, unknown>) => sync(event, user, { storage: ctx.storage, env }),
                    },
                  }
                : {}),
            })
          : null;
      this.#adapterRouter = router;
      const localSync = sync && layout && typeof self === "number" ? homeUsersOnly(layout.n, self, sync) : sync;
      const baseURL = baseURLOf(env);
      // The jwks names, set as soon as the options resolve: `onCreate` never reads `this.options` itself. Only an insert
      // calls it, through the adapter `betterAuth()` builds below, so it is set by then; were it not, the note is skipped
      // (a skipped note only keeps the front or the mark where they were, which keeps rows, never loses one).
      let jwksTable: JwksNames | null = null;
      /** With integer ids: the model of each physical table (`idFloor`). */
      let models: Map<string, string> | null = null;
      this.options = resolveAuthOptions(config, {
        project: settings.project,
        secret: baseSecretOf(settings, env),
        ...(this.#appClaims ? { appClaims: this.#appClaims } : {}),
        ...(rotatedOf(env).length ? { secrets: [...rotatedOf(env), { version: 0, value: baseSecretOf(settings, env) }] } : {}),
        ...(baseURL ? { baseURL } : {}),
        ...(settings.origins ? { origins: settings.origins.allowed(env) } : {}),
        // Every `jwks` key Ember inserts moves the front (first) or the mark (serial: appended) when it may (#298).
        database: doSqliteAdapter(executor, {
          onCreate: (table, row) => {
            const n = jwksTable;
            if (n && table === n.table) noteJwksRowid(this.#db.sql, n, row[n.id]);
          },
          rowidFloor: (table) => {
            const n = jwksTable;
            const model = models?.get(table);
            const floors = [n && table === n.table ? jwksRowidFloor(this.#db.sql, n) : null, model === undefined ? null : idFloor(this.#db.sql, model)];
            return floors.reduce((a, b) => (a === null ? b : Math.max(a, b ?? 0)));
          },
          ready: () => this.#floors?.up,
          ...(placement ? { placement } : {}),
          // Read when a write runs, after the directory exists (it needs the resolved options' tables).
          ...(placement ? { directory: { keyColumns: (t: string) => this.#dir().keyColumns(t), prepareWrite: (t: string, row: Record<string, unknown>, prev?: Record<string, unknown>, o?: { inTransaction?: boolean }) => this.#dir().prepareWrite(t, row, prev, o) } } : {}),
          ...(router ? { router } : {}),
          // D-c18 (#217 c5a2): a deleted user's meta tombstone stamped with this shard's clock, in the delete's transaction.
          // `#ref()` throws until the refs exist (they do before any request: both are built in this constructor), so a
          // delete can never skip its stamp: the adapter asks before it deletes, and the delete fails closed (Mira r4898984246).
          ...(placement ? { afterDelete: (t: string) => this.#ref().afterDelete(t) } : {}),
          // §6.4 (#217 c5b1): the queue rows a request's own writes append, which its flush sends.
          ...(placement ? { ownWrites: <R>(fn: () => R, stmt?: string) => (this.#directory ? this.#directory.own(fn, stmt) : fn()) } : {}),
        }),
        password,
        ...(localSync ? { onUserChange: (event, user) => localSync(event, user, { storage: ctx.storage, env }) } : {}),
        // Only `ember dev` sets it (never EMBER_ENV, which `ember deploy --env local` would also produce).
        ...(env[LOCAL_DEV_VAR] === "1" ? { local: true } : {}),
        routable: (request) => (planStore.getStore()?.rateLimitChecked ? false : this.#routable(request)),
        rateLimitProbe: () => rateLimitProbeStore.getStore(),
        // Only with the refresh on: an app without `ember.refresh` adds no hook.
        ...(refreshOnOf(settings, config) ? { captureSession: { wanted: () => captureStore.getStore() !== undefined, capture: captureInto } } : {}),
        ...(placement ? { shards: placement } : {}),
        // (Also at N = 1, for the bucket's key: `routePattern`.)
        rateLimitStorage:
          layout && typeof self === "number"
            ? routedRateLimit({
                n: layout.n,
                self,
                placeKey: placeKeyOf,
                local: (m) => this.#consumeLocal(m),
                remote: (k, m) => authStub<AuthRpc>(env, bindingName, instance, at(k)).consume(m),
              })
            : { consume: (key, rule) => this.#consumeLocal({ key, rule }) },
        routePattern: (path) => this.#routePattern(path),
      });
      jwksTable = jwksNames(this.options);
      if (usesNumericIds(this.options)) {
        models = new Map(tableSpecs(this.options).map((t) => [t.name, t.key]));
        let open!: () => void;
        let fail!: (e: unknown) => void;
        const up = new Promise<void>((resolve, reject) => ([open, fail] = [resolve, reject]));
        up.catch(() => undefined);
        this.#floors = { up, open, fail };
      }
      if (sessionSub && this.#shard !== null) this.#sessionSource = sessionSource({ sql: this.#db.sql, options: this.options, sub: sessionSub, self: this.#shard ?? 0 });
      if (layout && typeof self === "number") {
        this.#directory = createDirectory({
          n: layout.n,
          self,
          placeKey: placeKeyOf,
          sql: this.#db.sql,
          tx: this.#db.transaction,
          now: () => Date.now(),
          stub: (k) => authStub<AuthRpc>(env, bindingName, instance, at(k)),
          specs: tableSpecs(this.options),
          arm: (t) => this.#armAt(t),
          // The re-run (#217 c3b): a key a transaction writes without a grant is its need; no RPC inside a transaction.
          ...(router ? { need: (kind: string, key: string, owner: string) => router.needReservation(kind, key, owner), inTransaction: () => router.inTransaction() } : {}),
          // §6.2 (#217 c5a1): the references' queue kinds and their retention.
          apply: (msg) => this.#ref().apply(msg) || (this.#mirror?.apply(msg) ?? false),
          prune: (now) => this.#ref().prune(now),
          pruneDue: (now) => this.#ref().pruneDue(now),
          nextPrune: () => this.#ref().nextPrune(),
          // §6.4 (#217 c5b1): a request's membership changes reach their users' homes before it answers.
          flushTargets: (own) => this.#mir().flushTargets(own),
          // Tests only (the `testShards` flag's knob): the flush's deadline as a gate the test settles.
          ...(layout.deadline ? { flushDeadline: () => layout.deadline!("flush"), reserveDeadline: () => layout.deadline!("reserve") } : {}),
        });
        this.#mirror = createMirror({ sql: this.#db.sql, options: this.options });
        this.#refs = createRefs({
          n: layout.n,
          self,
          sql: this.#db.sql,
          tx: this.#db.transaction,
          now: () => Date.now(),
          stub: (k) => authStub<AuthRpc>(env, bindingName, instance, at(k)),
          specs: tableSpecs(this.options),
          rep: rep.columns,
          ...(layout.deadline ? { deadline: () => layout.deadline!("refAdd") } : {}),
        });
        this.#appSync = createAppSync({ sql: this.#db.sql, specs: tableSpecs(this.options), hidden: () => this.hiddenUser, self, n: layout.n, replicaUser: (id) => this.#ref().replicaUser(id), askHome: (k) => this.#ref().askHome(k) });
      }
      // RC17 (#217 c3b): a send callback called inside a transaction run waits for the run that commits. Wrapped in the
      // options themselves, before `betterAuth()` reads them, so its context holds the wrappers from the start (a throw
      // here fails the construction: never unwrapped senders at N > 1).
      if (router) deferSends(this.options);
      this.#databaseHooks = captureDatabaseHooks(this.options);
      if (router) writeFirst = writeFirstOf(this.#databaseHooks);
      // `betterAuth()` starts the init (every plugin's `init`) right here; its outbound fetch is bounded like a request's.
      this.auth = this.#databaseHooks.start(() => bounded(() => betterAuth(this.options))) as unknown as AuthInstance;
      this.#watchFields();
      const userFields = getAuthTables(this.options).user?.fields ?? {};
      this.hiddenUser = hiddenFieldsOf("user", userFields, hiddenUserFieldsOf(config));
      if (!opts?.deferBoot) void ctx.blockConcurrencyWhile(() => this.boot());
    }

    /**
     * #507 (`init-fields.ts`): compares what the config lets out (`shown`) with what is left of it once Better Auth's
     * context is there. Registered here, before anything else waits for the context, so whoever sees it finds the answer.
     * An `init` that fails may have hidden a field before it did, or another plugin's may have: nothing is sent, ever, by
     * this object (`#fields` rejects). Its calls go on as they did: Better Auth fails those that need its context.
     */
    #watchFields(): void {
      if (!shown) return;
      this.#fields = this.auth.$context.then((c) => {
        this.#fieldHidden = hiddenByInit(shown, (c as { options: BetterAuthOptions }).options);
        if (this.#fieldHidden) throw this.#fieldHidden;
        this.#fields = null;
      });
      this.#fields.catch((e: unknown) => console.error(`ember: auth ${e instanceof Error ? e.message : String(e)}`));
    }

    /** The bucket of each row created here (§2.2–§2.3), at N > 1. */
    #placement: ShardHooks | null = null;

    /** Read at each request, as the username plugin reads it (#497). */
    get #usernameNormalization(): false | ((u: string) => string) | undefined {
      const username = this.options.plugins?.find((p) => p.id === "username") as { options?: { usernameNormalization?: false | ((u: string) => string) } } | undefined;
      return username?.options?.usernameNormalization;
    }

    #dir(): Directory {
      if (!this.#directory) throw notRoutable("the uniqueness directory exists only on Auth shards (#217 c2)");
      return this.#directory;
    }

    /** Profile sync to app shards (§5.2, #217 c5c): on an Auth shard only. */
    #appSync: AppSyncShard | null = null;

    /** The organization tier's references (§6.2–§6.3, #217 c5a1): on an Auth shard only. */
    #refs: Refs | null = null;
    #ref(): Refs {
      if (!this.#refs) throw notRoutable("the organization tier's references exist only on Auth shards (#217 c5a1)");
      return this.#refs;
    }

    /** The membership mirror (§6.4, #217 c5b1): on an Auth shard only. */
    #mirror: Mirror | null = null;
    #mir(): Mirror {
      if (!this.#mirror) throw notRoutable("the membership mirror exists only on Auth shards (#217 c5b1)");
      return this.#mirror;
    }

    /** Moves the alarm to `at`, never later than one already set (the runtime's outbox shares it). */
    async #armAt(at: number): Promise<void> {
      const cur = await this.ctx.storage.getAlarm();
      // Inside the alarm handler `getAlarm()` names the running alarm until something sets another, and the running one
      // is cleared when the handler ends: only that value is stale. An alarm another step set meanwhile (the outbox's
      // drain, a hook) is kept when it is earlier (review A-2).
      const stale = this.#runningAlarm !== undefined && cur !== null && cur === this.#runningAlarm;
      // Never at the present millisecond, which may be the running alarm's: one set to it again comes up to 60 s late (#561).
      if (cur === null || stale || cur > at) await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1));
    }

    /**
     * While the alarm handler runs: the time of the alarm it runs for (undefined otherwise). The alarm's alone: set as it
     * starts, cleared as it ends. A hook that runs meanwhile (a user change's `onUserChange`) does not touch it: one that
     * sets no alarm must leave the running one recognisable, or the directory's re-arm is lost (Gitar r4853775695).
     */
    #runningAlarm: number | null | undefined = undefined;

    /** The keys a request's body names (§4.2's pre-reservation, c2-1), on an Auth shard only. */
    async #bodyKeys(request: Request, route: string): Promise<Array<{ kind: string; key: string }>> {
      return bodyKeys(route, await request.clone().json().catch(() => null), this.#usernameNormalization);
    }

    async reserve(m: ReserveMsg): Promise<ReserveAnswer> {
      return this.#dir().reserve(m);
    }

    async queryKey(m: { kind: string; key: string; r: string }): Promise<QueryAnswer> {
      return this.#dir().queryKey(m);
    }

    async deliver(m: { source: number; batch: QueuedMsg[] }): Promise<number> {
      return this.#dir().deliver(m);
    }

    async refAdd(m: RefAddMsg): Promise<RefAddAnswer> {
      return this.#ref().refAdd(m);
    }

    async repState(): Promise<RepState> {
      return this.#ref().repState();
    }

    async remote(m: RemoteOp): Promise<RemoteAnswer> {
      const router = this.#adapterRouter;
      if (!router) return { ok: false, error: { kind: "ember", code: AUTH_NOT_ROUTABLE, message: `${AUTH_NOT_ROUTABLE}: remote reached an object that is no Auth shard` } };
      // Errors are data on every path (the caller reads a `RemoteAnswer`): `serve` answers its own, and a context that
      // fails to resolve (the factory builds the router's base methods as it does) is this shard being unavailable.
      // #217 c4b (D-84): the caller's token is read here and goes no further: never served, logged or answered.
      try {
        const { reset: token, ...op } = m;
        await bounded(() => this.auth.$context);
        const watch = typeof token === "string" ? this.#resetWatch(token) : null;
        const a = await bounded(() => router.serve(op));
        if (!watch || !a.ok || !("value" in a)) return a;
        const reset = await watch();
        return reset ? { ...a, reset } : a;
      } catch (e) {
        return { ok: false, error: { kind: "ember", code: AUTH_REMOTE_UNAVAILABLE, message: `${AUTH_REMOTE_UNAVAILABLE}: Auth shard ${this.#shard} could not serve ${String(m?.op)}: ${e instanceof Error ? e.message : String(e)}` } };
      }
    }

    /**
     * #217 c4b (§7.2, D-77, D-84): before a remote write that carries the caller's token, the safe point and the live
     * session that token holds here, in one synchronous step; after it, `Kc(token)` under this shard's grant key when a
     * feed row of that session or its user committed since (`"1"` when the key is unreadable), else null. A token of no
     * live session here, or a write that wrote none of its rows, answers null: the same as no token. A read that fails
     * (the safe point, the session, the feed after the write) never fails the write and never drops the reset: `"1"`,
     * which the Worker turns into the caller's own `Kc(token)` when it holds the key (Mira 4862857179).
     */
    #resetWatch(token: string): () => Promise<string | null> {
      if (!this.#refresh || !this.#serving) return async () => null;
      let point: FeedPoint;
      let own: { sid: string; sub: string } | null;
      try {
        point = this.#point();
        own = this.#identityOf(token);
        if (own && !this.#liveSession(own.sid)) own = null;
      } catch {
        return async () => "1";
      }
      if (!own) return async () => null;
      const { sid, sub } = own;
      return async () => {
        try {
          if (!this.#wroteRow([`s:${sid}`, `u:${sub}`], point.head)) return null;
          return await kcOf((await this.#feed()).kc, token);
        } catch {
          // No readable feed or grant key: the Worker computes it when it holds the key, as at N = 1.
          return "1";
        }
      };
    }

    /**
     * Runs one request in the router's scope (#217 c3a): a refusal, a partial commit or an unavailable shard recorded in
     * it answers 500 with its code (a recorded AUTH_BUSY, 503), whatever Better Auth made of it (a `catch` that swallowed it, a fallback join that
     * logged it), given what `fn` answered when it answered. At N = 1, `fn` as is.
     */
    async #routed<R>(fn: () => Promise<R>, answer: (failure: Error, answered?: R) => R, routed: { apiKeyShard?: number | undefined; flow?: string | undefined } = {}): Promise<R> {
      if (!this.#adapterRouter) return fn();
      const out = await this.#adapterRouter.inRequest(fn, routed);
      if (out.failure) {
        console.error(`ember: auth ${out.failure.message}`);
        return answer(out.failure, "value" in out ? out.value : undefined);
      }
      if ("error" in out) throw out.error;
      return out.value;
    }

    /**
     * Whether `alarm` has work of its own (the directory, on an Auth shard; values to encrypt again): the runtime's outbox
     * wrap then tells it the running alarm's time. Symbol-keyed, so not an RPC method; false otherwise, and the wrap reads
     * nothing more.
     */
    [OWN_ALARM](): boolean {
      return this.#directory !== null || (this.#reencryption?.next(0) ?? null) !== null;
    }

    /** Why this shard serves nothing (§11.1, #217 c6d), or null: the runtime's outbox wrap refuses its own calls too. */
    [AUTH_STOPPED](): string | null {
      return this.#stop?.why ?? null;
    }

    /** What the runtime's outbox wrap waits for before it sends anything (#507). */
    [AUTH_FIELDS](): Promise<void> | null {
      return this.#fields;
    }

    /** What the runtime's outbox wrap takes out of the profile rows it sends (#507). */
    [AUTH_HIDDEN_USER](): ReadonlySet<string> {
      return this.hiddenUser;
    }

    /** The runtime's profile sync at N > 1 (#217 c5c): this shard's consistent read; undefined at N = 1. Not an RPC. */
    [APP_SYNC](): AppSyncShard | undefined {
      return this.#appSync ?? undefined;
    }

    /** The runtime's session events (#235): the app's subscription and this object's reads; undefined without one. Not an RPC. */
    [SESSION_EVENTS](): SessionSource | undefined {
      return this.#sessionSource;
    }

    /**
     * The directory's alarm (§5.2, §5.3) on an Auth shard, then a turn of the re-encryption (`reencrypt.ts`). The runtime's
     * outbox calls it from its own, after its drain, with `running`: the alarm's time as the handler began, or `null` when
     * the drain set the alarm since (then nothing stored is stale, even at the same millisecond).
     */
    override async alarm(_info?: AlarmInvocationInfo, running?: number | null): Promise<void> {
      if (!this[OWN_ALARM]()) return;
      this.#runningAlarm = running !== undefined ? running : await this.ctx.storage.getAlarm();
      try {
        await this.#directory?.alarm();
        await this.#reencrypt();
      } finally {
        this.#runningAlarm = undefined;
      }
    }

    /** The route table and what the router reads from the context, built once (`#routable`). */
    #router: Promise<RouteTable> | undefined;

    #routes(): Promise<RouteTable> {
      return (this.#router ??= (async () => {
        const ctx = (await this.auth.$context) as { baseURL?: string; options: BetterAuthOptions };
        return {
          routes: authRoutes(this.auth.api),
          pattern: authRoutePatterns(this.auth.api),
          basePath: routerBasePath(ctx.baseURL, ctx.options.basePath),
          skipTrailingSlashes: ctx.options.advanced?.skipTrailingSlashes ?? false,
        };
      })());
    }

    /** The limiter's bucket of a route with path parameters (#291); without the table, the path's own. */
    async #routePattern(path: string): Promise<string | undefined> {
      try {
        return (await this.#routes()).pattern(path);
      } catch {
        this.#router = undefined;
        return undefined;
      }
    }

    /**
     * Whether Better Auth's router serves this request (`routes.ts`), asked by the rate limiter's rules: a path no
     * endpoint serves writes no limiter row. Base path as the router derives it (`routerBasePath`). On any doubt, the
     * request is limited.
     */
    async #routable(request: Request): Promise<boolean> {
      try {
        const { routes, basePath, skipTrailingSlashes } = await this.#routes();
        return routes(request, basePath, skipTrailingSlashes);
      } catch {
        this.#router = undefined; // a failed init is not cached: the next request tries again
        return true;
      }
    }

    /** Before any event (the constructor's `blockConcurrencyWhile`, or the lazy `Auth` that wraps this one). */
    async boot(): Promise<void> {
      // §11.1 (#217 c6d): N, the index and K_place are sticky; read (and written at a shard's first boot) before anything else.
      // `placeKey` is read only at N > 1 (`checkBootRecord`), so `layout` is set where it runs. From `ember.shards` only, a
      // shard k > 0's first boot asks shard 0's record (m-B3 on #420; shard 0 never asks, so no cycle).
      const zero = layout?.record === undefined ? {} : { shardZero: () => stubOf(this.env, 0).authStatus() as unknown as Promise<ShardZero> };
      const b = await checkBootRecord(this.#db.sql, { n: layout?.n ?? 1, k: this.#shard, ...(layout?.locationHint ? { h: layout.locationHint } : {}), placeKey: () => placeKeyIn(layout!, getEnv()), deployed: deployedMismatch(layout, getEnv()), ...zero });
      this.#bootRecord = b.record;
      this.#stop = b.refused === null ? null : { why: b.refused };
      if (this.#stop) {
        this.#floors?.fail(shardsChanged(this.#stop.why));
        return console.error(`ember: auth ${shardsChanged(this.#stop.why).message}`);
      }
      this.#refresh = refreshSettingsOf(settings, config, this.options);
      this.#body = this.#refresh?.getSession ? { hidden: new Set(outputSchemaOf(this.options)[2]) } : null;
      // Q12 against Better Auth's resolved options (a plugin's `init`): decided in #358's one read (`#tokenServed`),
      // never here, and the claims version recorded only then (`#bootFeed`).
      this.#getSessionOff = null;
      this.#pathsRead = null;
      // §2.6: `/token` hooks run only on DO renewals. Under `ember dev` only: Better Auth runs `hooks.before`/`after` on
      // every path, so most apps with hooks never act on `/token`, and a production log would only be noise.
      const hooks = (config as { hooks?: { before?: unknown; after?: unknown } }).hooks;
      if (this.#refresh && this.env[LOCAL_DEV_VAR] === "1" && (hooks?.before || hooks?.after) && !tokenHooksWarned) {
        tokenHooksWarned = true;
        console.warn("ember: auth refresh mode \"worker\": the Worker renews most /token requests without the Auth DO, so hooks.before/after (and plugin hooks) on /token run only on DO renewals; if your hooks act on /token, do that work elsewhere");
      }
      // A real gap is read before `migrate()` (what earlier boots left) and again after it (what it did itself, below).
      let gap = true;
      let ddl: ReturnType<typeof feedDDL> | null = null;
      if (this.#refresh) {
        try {
          // A shard k > 0 at N > 16 keeps a window of P < 16 pages (#217 c4b, §7.2); every other feed keeps (b)'s 16.
          ddl = feedDDL(this.options, this.#refresh.ignoreColumns, this.#feedPages());
          gap = feedGap(this.#db.sql, ddl);
        } catch (e) {
          console.error(`ember: auth refresh feed (boot) failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // Auth shards (#217 c5a1, §6.2): the N > 1 DDL, without the organization tier's user references.
      try {
        await this.migrate(layout ? { shards: true } : {});
        if (usesNumericIds(this.options)) await this.#idFloors();
        this.#floors?.open();
        this.#floors = null;
      } catch (e) {
        this.#floors?.fail(e);
        throw e;
      }
      // A table `migrate()` dropped (its `destructive` rebuild: DROP + CREATE, no copy) took its rows without a feed row
      // and its triggers with it: a real gap too (b2, m2). Trigger bodies it made stale (an added column) are not one.
      if (ddl && !gap) {
        try {
          gap = feedGap(this.#db.sql, ddl);
        } catch (e) {
          gap = true;
          console.error(`ember: auth refresh feed (boot) failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // #298, before anything reads `jwks`: the keys no version ever published moved out (whenever another version
      // appended past the rows it reads); surplus live keys retired, the signing key moved to the lowest rowid (not under
      // `generateId: "serial"`, where the id is the rowid), a bounded batch of past-grace rows deleted.
      const kept = maintainJwks({
        sql: this.#db.sql,
        n: jwksNames(this.options),
        graceMs: jwksGraceMs(this.options),
        readLimit: jwksReadLimit(this.options),
        tokenTtlMs: jwksTokenTtlMs(this.options),
        transaction: this.#db.transaction,
      });
      for (const line of jwksBootWarnings(kept)) console.warn(line);
      if (kept.error !== undefined) console.error(`ember: auth jwks maintenance (boot) failed: ${kept.error}`);
      // The boot's own drain batch counts as this minute's (`#drainSome`).
      this.#undrained = kept.undrained === true || kept.error !== undefined;
      this.#drainedAt = Date.now();
      // The boot does not initialize Better Auth: the secret config is recomputed with Better Auth's rules, inside the
      // re-wrap's try (a malformed `BETTER_AUTH_SECRETS` is logged and the re-wrap skipped, never a failed boot).
      await this.#rewrapKeys("boot", () => secretConfigOf(this.options));
      await this.#startReencryption();
      await this.#bootFeed(ddl, gap);
      // Profile sync: journal user writes atomically (triggers), so a change whose after-hook never ran (the DO died
      // in between) is recovered by the outbox alarm. A table rebuild drops triggers and an added column or a kind
      // change must reach the delete trigger's body: they are re-created (atomically) unless sqlite_master already
      // holds exactly the triggers the DDL creates (one read on a wake instead of ~25–38 DROP/CREATE).
      // Organization replication (PLAN §22 L3): the same atomic journal for the organization tables; off → no
      // triggers (nothing would consume their journal). On again: the journal asks for a resync of every organization.
      const { sql, transaction } = this.#db;
      const replicate = (config as { ember?: { replicate?: { organization?: unknown; subscription?: unknown } } }).ember?.replicate;
      // Profile sync off: the user journal triggers of an earlier boot go (idempotent: nothing to do once they are gone).
      const user = settings.onUserChange ? userJournalDDL(this.options, this.hiddenUser) : userJournalDropDDL();
      const replica = replicate?.organization ? replicaJournalDDL(this.options, this.#directory ? REF_TABLES.copy : null, !!replicate.subscription) : replicaJournalDropDDL();
      // The directory (§5.1, #217 c2): its tables and commit triggers, on Auth shards only.
      if (this.#directory && typeof this.#shard === "number") {
        const dir = [...DIRECTORY_TABLES_DDL, ...QUEUE_DDL, ...directoryTriggersDDL(tableSpecs(this.options), this.#shard), ...refsDDL(tableSpecs(this.options), this.#shard, rep.columns), ...mirrorDDL(this.options, this.#shard), ...activeOrgDDL(this.options, true), ...(this.#directory.sso?.ddl() ?? [])];
        if (!triggersCurrent(sql, dir)) transaction(() => { for (const stmt of dir) sql.exec(stmt); });
        // D-94's backfill, when the replica spec changed: recorded here, run by the alarm (armed below).
        transaction(() => this.#ref().repVersion(rep.version));
        await this.#armAt(Date.now());
      }
      // sso (#408): a provider's accounts go with its row and a providerId in use is not taken again; N = 1 only.
      const sso = layout ? ssoGuardDropDDL() : ssoGuardDDL(this.options);
      // One `member` row per person and organization (#611), and no `team` moved to another one (#605), on every Auth shard:
      // each holds its organizations' rows.
      // `migrate()` made them with the tables; here for a database whose tables are older than they are.
      // And whoever stops being a member no longer has the organization active (`active-org.ts`); at N > 1 with the mirror, above.
      const guards = [...organizationGuardDDL(this.options), ...(this.#directory ? [] : activeOrgDDL(this.options, false))];
      // Session events (#235): the journal and its triggers only while the app subscribes (the runtime's outbox drops the
      // table of a subscription that ended).
      const session = this.#sessionSource && sessionSub ? sessionJournalDDL(this.options, sessionSub.kinds) : sessionJournalDropDDL();
      if (triggersCurrent(sql, [...user, ...replica, ...sso, ...guards, ...session])) return;
      transaction(() => { for (const stmt of session) sql.exec(stmt); });
      if (user.length) transaction(() => { for (const stmt of user) sql.exec(stmt); });
      transaction(() => { for (const stmt of replica) sql.exec(stmt); });
      transaction(() => { for (const stmt of sso) sql.exec(stmt); });
      if (!triggersCurrent(sql, guards)) transaction(() => { for (const stmt of guards) sql.exec(stmt); });
    }

    /** An integer id is never given twice (`id-floor.ts`): the floors, before the object numbers a row. */
    async #idFloors(): Promise<void> {
      const { sql, transaction } = this.#db;
      let field: string | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // (Nothing is served until this ends: 2 s for it, as in the runtime's `generationOf`.)
        const bookmark = await Promise.race([this.ctx.storage.getCurrentBookmark(), new Promise<null>((r) => (timer = setTimeout(() => r(null), 2_000)))]);
        field = /^([0-9a-f]+)-/i.exec(bookmark ?? "")?.[1] ?? null;
      } catch {
        // `null`: it cannot be read (`stepsOf`).
      } finally {
        clearTimeout(timer);
      }
      const skipped = transaction(() => bootIdFloors(sql, this.options, triggersCurrent(sql, idFloorDDL(this.options)), field, Date.now()));
      if (skipped) console.warn("ember: auth: this object may have been restored to an earlier time, so its integer ids go on after a gap: none that was given since is given again");
    }

    /**
     * The feed at boot (§3.2, D-b8). Mode off: one read, and the drop when anything of the feed is left (the only part of
     * the feed that runs in the shipped build). Mode on: the feed (re)created in one transaction unless it is current, a
     * new epoch only on a real gap; the grant key generated at the first install; the claims version recorded. A
     * failure is logged, drops what is left of the feed as a mode-off boot would (D-b8), and leaves the mode unserved
     * (every RPC refuses), never a failed boot.
     */
    async #bootFeed(ddl: ReturnType<typeof feedDDL> | null, gap: boolean): Promise<void> {
      const sql = this.#db.sql;
      const tx = this.#db.transaction;
      this.#serving = false;
      try {
        const r = this.#refresh;
        if (!r) {
          dropFeed(sql, tx);
          return;
        }
        if (!ddl) throw new Error("the feed's triggers could not be derived from the auth options");
        if (gap || !feedCurrent(sql, ddl)) tx(() => installFeed(sql, ddl, gap));
        if (!readGrantKey(sql)) storeGrantKey(sql, (await newGrantKey(secretConfigOf(this.options))).row);
        // With Q12 on, the claims version waits for the read of Better Auth's resolved options (`#tokenServed`, before
        // any key, page or grant), which may turn Q12 off and drop the `~b` suffix: recorded here first, it would flip
        // on every boot (Gitar on #364). Without Q12, as before.
        if (!r.getSession) this.#recordClaimsVersion(r);
        this.#serving = true;
      } catch (e) {
        console.error(`ember: auth refresh feed (boot) failed: ${e instanceof Error ? e.message : String(e)}`);
        // D-b8: a mode the boot could not install is off. Its epoch and triggers go with it, so the next boot that
        // installs the feed starts a new epoch (every write meanwhile has no feed row) instead of resuming a stale one.
        try {
          dropFeed(sql, tx);
        } catch (d) {
          console.error(`ember: auth refresh feed (drop) failed: ${d instanceof Error ? d.message : String(d)}`);
        }
      }
    }

    /** The claims version record of `r` (§2.6, G11), and its warnings logged. */
    #recordClaimsVersion(r: NonNullable<ReturnType<typeof refreshSettingsOf>>): void {
      const sql = this.#db.sql;
      let warnings: string[] = [];
      const visible = r.getSession ? visibleNamesOf(outputSchemaOf(this.options)) : null;
      this.#db.transaction(() => (warnings = recordClaimsVersion(sql, this.options, r, r.now(), visible).warnings));
      for (const w of warnings) console.warn(w);
    }

    #now(): number {
      return (this.#refresh?.now ?? Date.now)();
    }

    /** Runs `fn` after every feed read before it (the in-memory index and the prune are not shared between two at once). */
    #feedRead<T>(fn: () => Promise<T>): Promise<T> {
      const run = this.#feedChain.then(fn);
      this.#feedChain = run.catch(() => undefined);
      return run;
    }

    /** This feed's window in pages (§7.2, D-c15): 16 at N = 1 and on shard 0; P = min(16, 256 / N) on shard k > 0. */
    #feedPages(): number {
      return layout ? feedPagesOf(layout.n, this.#shard) : WINDOW_PAGES;
    }

    /** `Kf` of the current grant key (§2.1), derived once per stored key. */
    async #feed(): Promise<{ kid: string; kf: CryptoKey; kg: CryptoKey; kc: CryptoKey; kb: CryptoKey }> {
      const raw = readGrantKey(this.#db.sql)?.raw;
      if (this.#feedKey && this.#feedKey.raw === raw) return this.#feedKey;
      const { sql, c } = await this.#keyContext();
      let g: Awaited<ReturnType<typeof readableGrantKey>>;
      try {
        g = await readableGrantKey(sql, c);
      } catch (e) {
        if (e instanceof GrantKeyUnreadable) this.#noteGrantUnreadable();
        throw e;
      }
      if (!g) throw new Error("auth: no grant key");
      const sub = await grantSubkeys(g.key, settings.project);
      this.#feedKey = { raw: g.raw, kid: g.kid, kf: sub.feed, kg: sub.grant, kc: sub.cache, kb: sub.body };
      return this.#feedKey;
    }

    /** The safe point, floor, epoch and claims version, in one synchronous step. */
    #point(): FeedPoint {
      return readFeedPoint(this.#db.sql, this.#safe, this.#now());
    }

    async #pages(point: FeedPoint, from: number, max?: number): Promise<AuthFeedPage[]> {
      const { kid, kf } = await this.#feed();
      return buildPages({ sql: this.#db.sql, index: this.#index, kf, kid, point, from, ...(max === undefined ? {} : { max }) });
    }

    async invalidations(q: { from: number } | { spill: number }): Promise<AuthFeedPage[] | AuthFeedSpill | null> {
      await this.#tokenServed();
      return bounded(() => this.#invalidations(q));
    }

    async #invalidations(q: { from: number } | { spill: number }): Promise<AuthFeedPage[] | AuthFeedSpill | null> {
      const r = this.#refresh;
      if (!r || !this.#serving) throw new RefreshDisabled();
      const spill = typeof q === "object" && q !== null && "spill" in q;
      if (typeof q !== "object" || q === null || (!spill && !("from" in q))) throw new TypeError("invalidations: { from } or { spill }");
      const n = spill ? (q as { spill: number }).spill : (q as { from: number }).from;
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`invalidations: ${spill ? "spill" : "from"} must be a non-negative integer`);
      return this.#feedRead(async () => {
        // The prune (§3.3), at most once a minute, before this answer's safe point.
        if (this.#now() - this.#prunedAt >= PRUNE_EVERY_MS) {
          const now = this.#now();
          const sql = this.#db.sql;
          try {
            const head = this.#point().head;
            this.#db.transaction(() => void pruneFeed(sql, { head, retentionMs: r.feedRetentionMs, now }));
            // Only a prune that ran counts as this minute's: a failed one is retried by the next call.
            this.#prunedAt = now;
          } catch (e) {
            // Housekeeping: its failure (rolled back) is logged and costs this answer nothing.
            console.error(`ember: auth refresh feed (prune) failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // Folds move the floor too (the fold trigger, on any write): pages below it leave the index.
        const point = this.#point();
        this.#index.dropBelow(pageOf(point.floor));
        if (spill) return this.#spillFilter(point);
        // A fold during this answer's hashing awaits makes its point stale (`buildPages`): read a new one.
        for (let attempt = 0; ; attempt++) {
          try {
            return await this.#pages(attempt ? this.#point() : point, n);
          } catch (e) {
            if (!(e instanceof FeedPointStale) || attempt >= 2) throw e;
          }
        }
      });
    }

    /** The spill filter (§3.3), built once per `(ep, kid, from, to)`; null when nothing is folded. */
    async #spillFilter(point: FeedPoint): Promise<AuthFeedSpill | null> {
      if (!point.spill) return null;
      const { kid, kf } = await this.#feed();
      const idOf = (f: { ep: string; kid: string; from: number; to: number }) => `${f.ep} ${f.kid} ${f.from} ${f.to}`;
      const id = idOf({ ep: point.ep, kid, ...point.spill });
      if (this.#filter?.id === id) return this.#filter.value;
      const pages = this.#feedPages();
      const value = buildSpillFilter({ sql: this.#db.sql, kf, kid, safe: this.#safe, now: this.#now(), transaction: this.#db.transaction, ...(pages === WINDOW_PAGES ? {} : { bytes: filterBytesOf(pages) }) });
      this.#filter = { id, value };
      const built = await value.catch((e: unknown) => {
        this.#filter = null;
        throw e;
      });
      // Built for the state it read, which a fold during its awaits may have moved past `id`: cached under its own range.
      if (built && idOf(built) !== id) this.#filter = { id: idOf(built), value: Promise.resolve(built) };
      return built;
    }

    /**
     * Key rotation: every live signing key gets `expiresAt = now` (Better Auth stops signing with it but keeps
     * publishing it in /jwks for `jwks.gracePeriod`, 30 days by default, so tokens already issued — 5 min TTL —
     * keep verifying) and the keys past that grace period are deleted (#298), then one JWT is signed, which mints the
     * new key (encrypted with the current secret).
     */
    async rotateJwks(o: { rotationId?: string; emergency?: boolean } = {}): Promise<RotatedJwks> {
      const id = typeof o?.rotationId === "string" ? o.rotationId : undefined;
      const emergency = o?.emergency === true;
      // An emergency rotation is never replayed: a retry runs another one (a second herd), never a silent no-op.
      if (emergency && id !== undefined) throw new TypeError("rotateJwks: an emergency rotation takes no rotation id");
      // One rotation at a time per object: a retry with the same id (its first call's answer lost) waits for that call,
      // still in flight, then finds its key and mints nothing. Load-bearing as soon as a rotation yields to other events
      // (an async adapter, a `fetch`); `withRotationDelayForTests` makes it yield in the tests.
      const run = this.#rotations.then(() => bounded(() => this.#rotateJwks(id, emergency)));
      this.#rotations = run.catch(() => undefined);
      return run;
    }

    #rotations: Promise<unknown> = Promise.resolve();

    /** `rotateJwks({ rotationId })` with the id required (`keys/rotate-once`; an older Auth DO has no such method). */
    async rotateJwksOnce(rotationId: string): Promise<RotatedJwks> {
      if (typeof rotationId !== "string" || !rotationId) throw new TypeError("rotateJwksOnce: a rotation id is required");
      return this.rotateJwks({ rotationId });
    }

    async #rotateJwks(rotationId: string | undefined, emergency: boolean): Promise<RotatedJwks> {
      const ctx = await this.auth.$context;
      const sql = this.#db.sql;
      const n = jwksNames(this.options);
      const graceMs = jwksGraceMs(this.options);
      const c = ctx.secretConfig as SecretConfig;
      let urgent: { deletedKids: string[]; grantKid?: string } | null = null;
      const answer = await rotateOnce({
        sql,
        rotationId,
        kids: () => (n ? allKids(sql, n) : []),
        // Before every answer, the replayed one too: a rotation that minted but failed before its ordering step (#298).
        settle: () => settleJwks({ sql, n, transaction: this.#db.transaction }),
        rotate: async () => {
          if (rotationDelay) await new Promise((r) => setTimeout(r, rotationDelay));
          if (!n) throw new Error("auth: no jwks table");
          const mint = () => this.auth.api.signJWT!({ body: { payload: { sub: "ember:key-rotation" } } });
          if (emergency) {
            // §4.3: the key rows, the grant key and the spill (rows and folded pages) in one transaction. The new grant
            // key is wrapped first (async), under the newest generation.
            const grant = await newGrantKey(c);
            urgent = await emergencyJwkRows({ sql, n, grant, transaction: this.#db.transaction, mint, extra: () => emptySpill(sql) });
            console.warn(`ember: auth emergency key rotation: deleted ${urgent.deletedKids.length} JWT key(s)${urgent.grantKid ? ", replaced the grant key" : ""}, emptied the refresh spill (docs/design/auth-refresh.md §4.3)`);
            return;
          }
          // SQL, not `ctx.adapter.findMany` (#298): every live key, however many rows the table holds.
          await rotateJwkRows({
            sql,
            n,
            graceMs,
            transaction: this.#db.transaction,
            mint,
          });
        },
        answer: async () => {
          const jwks = await this.getJwks();
          // The CLI copies `keys` into EMBER_AUTH_JWKS: an answer lacking a key the table publishes is refused (#298).
          const missing = n ? missingKids(jwks, sql, n, graceMs) : [];
          if (missing.length) {
            const message = `auth: the JWKS lacks ${missing.length} published key(s) of the jwks table (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ", ..." : ""}); the rotation committed, its answer is refused`;
            console.error(`ember: ${message}`);
            throw new Error(message);
          }
          // D-b12 step 2: the new JWT key is minted under the newest generation; the grant key follows it here too.
          await this.#rewrapKeys("rotation", c);
          const { wrappedUnder } = await keyStatus(sql, n, c);
          const ordered: RotatedJwks = jwks;
          return wrappedUnder === null ? ordered : { ...ordered, wrappedUnder };
        },
      });
      const done = urgent as { deletedKids: string[]; grantKid?: string } | null;
      return done ? { ...answer, emergency: true, ...done } : answer;
    }

    /**
     * The `jwks` names and a secret config (the generations bound to this DO): Better Auth's own once it is initialized
     * (`$context.secretConfig`), the same rules recomputed at boot (`secretConfigOf`), which must not initialize it.
     */
    async #keyContext(c?: SecretConfig) {
      return { sql: this.#db.sql, n: jwksNames(this.options), c: c ?? ((await this.auth.$context).secretConfig as SecretConfig) };
    }

    #noteGrantUnreadable(): void {
      this.counters.grantKeyUnreadable++;
      if (this.#grantUnreadableLogged) return;
      this.#grantUnreadableLogged = true;
      console.error(
        "ember: auth grant key unreadable (its secret generation is no longer bound: never delete EMBER_AUTH_SECRET_R<n> by hand); " +
          "no grant is issued and every refresh takes the Auth DO path; it reads again only once the generation it is wrapped under is bound again with its old value (`ember keys status`)",
      );
    }

    /**
     * D-b12 step 1: the grant key and the newest live JWT key re-wrapped under the newest secret generation when theirs
     * is older (or bare hex once a versioned one is bound), in one transaction. At boot no other event runs meanwhile;
     * elsewhere each write applies only to the value it was planned from.
     */
    async #rewrapKeys(when: "boot" | "rotation", c: SecretConfig | (() => SecretConfig)): Promise<void> {
      const r = await rewrapKeys({ sql: this.#db.sql, n: jwksNames(this.options), c, transaction: this.#db.transaction });
      // Never a reason for the object not to start: Better Auth reads the keys as before.
      if (r.error !== undefined) console.error(`ember: auth key re-wrap (${when}) failed: ${r.error}`);
      if (r.grantUnreadable) this.#noteGrantUnreadable();
    }

    /** What Better Auth encrypted under older generations (#299, `reencrypt.ts`); null while only one secret is bound. */
    #reencryption: Reencryption | null = null;

    /** At boot: the first turn of the count, and the alarm for the rest. Never a reason for the object not to start. */
    async #startReencryption(): Promise<void> {
      try {
        const c = secretConfigOf(this.options);
        const { sql, transaction } = this.#db;
        if (typeof c === "string") return forgetGeneration(sql);
        const now = Date.now();
        const r = new Reencryption({ sql, transaction, options: this.options, c, now });
        await r.count(now);
        this.#reencryption = r;
        const next = r.next(Date.now());
        if (next !== null) await this.#armAt(next);
      } catch (e) {
        console.error(`ember: auth re-encryption (boot) failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    /** The alarm's turn of it. One that fails is tried again, and holds up nothing else that the alarm does. */
    async #reencrypt(): Promise<void> {
      const r = this.#reencryption;
      if (!r) return;
      let next: number | null;
      try {
        if (r.next(Date.now()) !== null) await r.turn(Date.now());
        next = r.next(Date.now());
      } catch (e) {
        console.error(`ember: auth re-encryption failed, tried again in 10 minutes: ${e instanceof Error ? e.message : String(e)}`);
        next = Date.now() + 600_000;
      }
      if (next !== null) await this.#armAt(next);
    }

    async signingKey(): Promise<AuthSigningKey> {
      await this.#tokenServed();
      return bounded(() => this.#signingKey());
    }

    async #signingKey(): Promise<AuthSigningKey> {
      const r = this.#refresh;
      if (!r || !this.#serving) throw new RefreshDisabled();
      const noPage = (e: unknown) => console.error(`ember: auth refresh feed (signingKey) failed: ${e instanceof Error ? e.message : String(e)}`);
      for (let attempt = 0; ; attempt++) {
        // The open page's safe point is read before the key (§4.1): it becomes the key's `(seq, at)`. A feed that
        // cannot be read costs the page, never the key: without one the Worker cannot use the key (it has no
        // `(seq, at)`) and takes the DO path (§3.6), as with a pre-feed Auth DO.
        let point: FeedPoint | null = null;
        try {
          point = this.#point();
        } catch (e) {
          noPage(e);
        }
        try {
          // None live: Better Auth's own path mints one (`resolveSigningKey`), under the newest generation. The grant
          // key is generated by the boot that installs the feed (b2-1; `loadSigningKey` still creates one if it is gone).
          this.#keyMemo = await loadSigningKey({ ...(await this.#keyContext()), mint: () => this.auth.api.signJWT!({ body: { payload: { sub: "ember:signing-key" } } }), memo: this.#keyMemo });
        } catch (e) {
          if (e instanceof GrantKeyUnreadable) this.#noteGrantUnreadable();
          throw e;
        }
        const answer = this.#keyMemo.answer;
        if (!point) return answer;
        const at = point;
        await r.beforeKeyPage?.();
        try {
          // On the feed queue, after any prune queued meanwhile: a prune that moved the floor past this point (its
          // page may be gone, and would be signed empty) makes the point stale, and the call starts over (b2, B1).
          const [page] = await this.#feedRead(() => this.#pages(at, pageOf(at.head), 1));
          return page ? { ...answer, page } : answer;
        } catch (e) {
          if (e instanceof FeedPointStale && attempt < 2) continue;
          noPage(e);
          return answer;
        }
      }
    }

    /**
     * Reports only: an unreadable grant key is counted where something is refused (`grantKeyUnreadable`). On an Auth
     * shard (N > 1) an `AuthShardStatus`: the key status and this shard's own lines (§9, #217 c6).
     */
    async authStatus(): Promise<AuthKeyStatus> {
      if (this.#fieldHidden) throw this.#fieldHidden;
      const half: Pick<AuthKeyStatus, "savedHalfway"> = this.#db.savedHalfway ? { savedHalfway: this.#db.savedHalfway } : {};
      // A refused shard (§11.1) answers why, its record's N and fingerprint, and a transaction found saved halfway (the
      // constructor looked), nothing else (its boot read nothing more).
      if (this.#stop) {
        if (typeof this.#shard !== "number") throw shardsChanged(this.#stop.why);
        const r = this.#bootRecord;
        return { grantKey: "unreadable", wrappedUnder: null, shard: this.#shard, shardsChanged: this.#stop.why, ...(r ? bootLines(r) : {}), ...half } as AuthKeyStatus;
      }
      const status = { ...(await this.#keyStatus()), ...half };
      // It waited for Better Auth's context: the answer that was not there yet above.
      if (this.#fieldHidden) throw this.#fieldHidden;
      if (typeof this.#shard !== "number") return status;
      const sql = this.#db.sql;
      const now = Date.now();
      // The two counts read every row of their tables' smallest index: kept for 5 minutes, as the live count below.
      if (!this.#counts || now - this.#counts.at >= LIVE_COUNT_TTL_MS) {
        const user = tableSpecs(this.options).find((t) => t.key === "user")?.name;
        this.#counts = { at: now, users: user === undefined ? undefined : Number(sql.exec(`SELECT COUNT(*) AS n FROM "${user.replaceAll('"', '""')}"`).one().n), entries: directoryEntries(sql) };
      }
      const shard: AuthShardStatus = {
        ...status,
        shard: this.#shard,
        objectId: this.ctx.id.toString(),
        ...(this.#counts.users === undefined ? {} : { users: this.#counts.users }),
        directoryEntries: this.#counts.entries,
        countedAt: this.#counts.at,
        directoryPending: directoryPending(sql, now),
        outboxDepth: queueDepth(sql),
        stuckQueues: stuckQueues(sql, now),
        ...(this.#refresh && this.#serving ? { feedPages: this.#feedPages() } : {}),
        sensitiveRate: this.#sensitive.rate(now),
        authBusy: this.#busy,
        ...(this.#bootRecord ? bootLines(this.#bootRecord) : {}),
      };
      return shard;
    }

    async #keyStatus(): Promise<AuthKeyStatus> {
      // With Q12 on, the effective state and the claims version come from the read of Better Auth's resolved options:
      // what `ember deploy` compares against. A read that fails reports what the boot knew.
      if (this.#refresh?.getSession) await this.#tokenServed().catch(() => undefined);
      const { sql, n, c } = await this.#keyContext();
      const encrypted = this.#reencryption?.status();
      const status = { ...(await keyStatus(sql, n, c)), ...(encrypted ? { encrypted } : {}) };
      const r = this.#refresh;
      if (!r || !this.#serving) return status;
      // §11 row 10 (b5): the claims version and its rollouts, the bounded live count `"auto"` reads, the rate of D-b22.
      const now = this.#now();
      const record = readClaimsVersion(sql);
      // The bounded count reads up to 150 · reconfirmAfter index entries (≈ 0.3 s at 12.96M, §2.6), inside the object:
      // kept for 5 minutes, so the CLI's polls (`ember keys rotate --auth-secret` reads this up to 20 times) and
      // dashboards do not stall renewals. A bump computes its own at boot (`recordClaimsVersion`).
      if (!this.#liveCount || now - this.#liveCount.at >= LIVE_COUNT_TTL_MS) this.#liveCount = { at: now, n: boundedLiveSessions(sql, this.options, now, r.reconfirmAfterMs).n };
      const rate = this.#reconfirm.rate(now, sql);
      return {
        ...status,
        ...(record ? { claimsVersion: { ...record, open: now < openUntil(record.cvAt, record.cvW, r.reconfirmAfterMs), previousOpen: record.cv2 !== null && now < openUntil(record.cvAt1, record.cvW1, r.reconfirmAfterMs) } } : {}),
        sessions: this.#liveCount.n,
        reconfirmRate: rate,
        beyondSupportedScale: rate > SUPPORTED_RECONFIRM_RATE,
        getSession: r.getSession ? { on: true } : { on: false, ...(this.#getSessionOff ? { why: this.#getSessionOff } : {}) },
      };
    }

    /** The user's current row for profile sync (outbox recovery of a lost hook), or null when it is gone. */
    async userForSync(id: string): Promise<Record<string, unknown> | null> {
      const ctx = await this.auth.$context;
      const user = (await ctx.internalAdapter.findUserById(id)) as Record<string, unknown> | null;
      return user ? withoutHidden(user, this.hiddenUser) : null;
    }

    /** Additive migration on boot; skipped when the schema fingerprint is unchanged. */
    protected async migrate(opts: MigrateOptions = {}) {
      const sql = this.#db.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
      const fp = await schemaFingerprint(this.options, opts);
      const row = sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'schema'`).toArray()[0];
      if (row?.value === fp) return;
      this.#db.transaction(() => {
        this.applied = migrate(sql, this.options, opts);
        // In the unit that makes (or rebuilds) `member` and `team`: no boot leaves those tables without them (#611).
        // At N = 1 the one that clears the active organization too; at N > 1 it comes with the mirror's tables.
        for (const stmt of [...organizationGuardDDL(this.options), ...(opts.shards ? [] : activeOrgDDL(this.options, false))]) sql.exec(stmt);
        sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('schema', ?)`, fp);
      });
    }

    override async fetch(request: Request) {
      return this.handle(request);
    }

    /**
     * The shard self-check (§2.1): on Auth shards, a request routed to another index (the Worker's
     * `opts.shard`), or any request to an object that is none of the N, is refused with `AuthMisrouted`, a 500
     * logged with both indexes. Null: this shard serves it.
     */
    #misrouted(routed: number | null, what: string | (() => string)): Error | null {
      if (this.#shard === undefined) return null;
      if (this.#shard !== null && (routed === null || routed === this.#shard)) return null;
      const label = typeof what === "function" ? what() : what;
      console.error(`ember: auth ${AUTH_MISROUTED}: ${label} routed to shard ${routed ?? "?"} reached shard ${this.#shard ?? "none (not one of the Auth shards)"}`);
      const e = new Error(misroutedMessage(routed, this.#shard));
      e.name = AUTH_MISROUTED;
      return e;
    }

    /**
     * #358: the routes Better Auth serves come from its resolved options, where a plugin's `init` may have added
     * `disabledPaths` (merged with `defu`) that the config alone does not show (the Worker's static settings read the
     * config). Read once, before this DO serves its first signing key, feed page or grant (each needs Better Auth's
     * context anyway), never in the boot: initializing Better Auth there would start a plugin's background I/O (a
     * genericOAuth discovery) under the boot. `/token` disabled there: the mode goes off as a mode-off boot turns it
     * off (D-b8): the feed dropped with its epoch, no grant, `signingKey()` and `invalidations()` refused, so no Worker
     * gets a key to mint with and a Worker that built its refresh path takes the DO path (Better Auth's 404), paced as
     * any `RefreshDisabled` answer. A read that fails is retried by the next caller; meanwhile the caller fails as
     * Better Auth's own init does.
     *
     * #217 Q12 in the same read (get-session-worker.md G5, Q12 as built, q12-16): when the resolved options disable
     * `/get-session` (`workerRefreshOffReason`) or give it another output schema than the config's, from which `bv` and
     * the body's guard were computed, Q12 is off at this DO: no grant body, and the claims version without its `~b<bv>`
     * suffix, under which no Worker serves a body, not even an older grant's (review A of #364, B2). Then, with Q12 on
     * in the static settings, the claims version is recorded (`#bootFeed` left it for this read): the same decision on
     * every boot, so a deploy that changes nothing changes no claims version.
     */
    #tokenServed(): Promise<void> {
      if (!this.#refresh) return Promise.resolve();
      return (this.#pathsRead ??= (async () => {
        const { options } = (await bounded(() => this.auth.$context)) as { options: BetterAuthOptions };
        const off = workerRefreshOffReason(options.disabledPaths, "/token");
        if (off !== null && this.#refresh) {
          console.warn(`ember: auth refresh mode "worker" is off (${off}): every /token goes to Better Auth, which issues no grant`);
          this.#refresh = null;
          this.#serving = false;
          dropFeed(this.#db.sql, this.#db.transaction);
          return;
        }
        const r = this.#refresh;
        if (!r?.getSession || !this.#serving) return;
        const why = resolvedGetSessionOffReason(options, this.options);
        let next = r;
        if (why) {
          this.#body = null;
          next = { ...r, getSession: false, claimsVersion: withoutBodyVersion(r.claimsVersion) };
          console.warn(`ember: auth refresh mode "worker": the Auth DO issues no /get-session body (${why}): every /get-session takes the Auth DO`);
        }
        this.#recordClaimsVersion(next);
        this.#getSessionOff = why;
        this.#refresh = next;
      })().catch((e: unknown) => {
        this.#pathsRead = null;
        throw e;
      }));
    }

    async handle(request: Request, plan?: PasswordPlan, opts?: AuthHandleOptions): Promise<Response> {
      const res = await this.#handle(request, plan, opts);
      // §9's status (#407): every 503 an Auth shard answers (AUTH_BUSY, AuthRemoteUnavailable) is counted.
      if (res.status === 503 && typeof this.#shard === "number") this.#busy++;
      // Better Auth leaves it out: a cache in front that goes by the URL would give one person's JWT to the next (#651).
      if (res.status !== 200 || !request.url.includes("/token") || new URL(request.url).pathname.replace(/\/+$/, "") !== `${basePath}/token` || res.headers.has("cache-control")) return res;
      const headers = new Headers(res.headers);
      headers.set("cache-control", "no-store");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    async #handle(request: Request, plan: PasswordPlan | undefined, opts: AuthHandleOptions | undefined): Promise<Response> {
      let activeOrg = false;
      let parsedPath: string | undefined;
      const pathname = () => (parsedPath ??= new URL(request.url).pathname);
      if (this.#shard !== undefined) {
        // The Worker says how it routed the request in `opts` (#250), never in a header.
        const routed = opts?.shard === undefined ? null : Number.isInteger(opts.shard) && opts.shard >= 0 ? opts.shard : -1;
        const refused = this.#misrouted(routed, () => `${request.method} ${pathname()}`);
        if (refused) return Response.json({ code: AUTH_MISROUTED, message: refused.message }, { status: 500 });
        const dirKey = opts?.routeKey === undefined ? null : typeof opts.routeKey === "string" ? opts.routeKey : "";
        activeOrg = opts?.activeOrg === true;
        request = withoutRoutingHeaders(request);
        // §3: the Worker routed a keyed request by its directory key to this shard, the key's directory shard; when
        // the key's active entry names another home, the answer is the redirect the Worker follows once.
        // A malformed key is refused before anything runs (nothing drained, reserved or served).
        const parsed = dirKey === null ? null : parseRouteKey(dirKey);
        if (dirKey !== null && parsed === null) return Response.json({ code: AUTH_BAD_ROUTE_KEY, message: `${AUTH_BAD_ROUTE_KEY}: a malformed route key` }, { status: 400 });
        // A lookup that fails is never "not found": the request is not served here by default (gotcha 23).
        let home: number | undefined;
        try {
          home = parsed ? await this.#homeOf(parsed.kind, parsed.key) : undefined;
        } catch (e) {
          console.error(`ember: auth the redirect check of ${parsed!.kind} failed: ${e instanceof Error ? e.message : String(e)}`);
          return Response.json({ code: "AuthRemoteUnavailable", message: "AuthRemoteUnavailable: the key's directory entry could not be read; try again" }, { status: 503, headers: { "retry-after": "1" } });
        }
        if (home !== undefined) return new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: String(home) } });
      }
      this.#drainSome();
      // Auth shards (§5.2): the request's reservations first, and fence-and-cancel of the unused ones at its end.
      if (this.#directory) {
        const path = pathname();
        const route = path.startsWith(basePath) ? path.slice(basePath.length).replace(/\/+$/, "") || "/" : null;
        const keys =
          request.method === "POST" && route !== null && BODY_KEY_ROUTES.has(route)
            ? opts?.bodyFields !== undefined
              ? bodyKeys(route, opts.bodyFields, this.#usernameNormalization)
              : await this.#bodyKeys(request, route)
            : [];
        return this.#routed(
          () => this.#directory!.inRequest(keys, () => this.#serveOrg(request, plan, opts, activeOrg, path), true),
          // A partial commit's answer keeps the reset the refresh path set (#217 c4b, review A m2: its writes committed).
          // A recorded AUTH_BUSY (#407): Better Auth's own 503 when it answered one (the throw reached it), else its answer,
          // with the reset too (re-check B m-1). The active organization's shard is dropped, as the 500's: the cookie only picks.
          (f, r) => withReset(!isAPIError(f) ? Response.json({ code: f.name, message: f.message }, { status: failureStatus(f) }) : r?.status === 503 ? r : busyAnswer(f), layout?.seeded?.() === "busy-no-reset" ? null : r?.headers.get(RESET_HEADER)),
          // The flow names the request in the re-run's logs (`AUTH_BUSY`, `AuthWriteFirstKept`, #217 c3b).
          { apiKeyShard: apiKeyShardOf({ headers: request.headers, n: layout!.n, apiKeyHeader }), flow: `${request.method} ${path}` },
        );
      }
      return this.#serve(request, plan, opts, parsedPath);
    }

    /**
     * #217 c5b3 (§3.1 step 4.3, §6.9 "active org"): a request the Worker routed by the session's active organization (the
     * `auth_org` cookie, else the session) is checked here first: the session, read as Better Auth reads it (its own
     * session lookup, whose remote reads `remember` keeps for Better Auth's read right after: no extra call), names its
     * active organization; homed on another shard, the answer is the one redirect there, and nothing runs here. The
     * cookie never decides: it only picks this shard. The redirect's re-send carries no check (the Worker leaves
     * `activeOrg` out), so a set-active that raced it is served here with remote reads, never redirected again. The answer names
     * the active organization's shard (`ORG_SHARD_HEADER`): the one the request's own session update set, else the one
     * checked here, for the Worker's cookie.
     */
    async #serveOrg(request: Request, plan: PasswordPlan | undefined, opts: AuthHandleOptions | undefined, check: boolean, path?: string): Promise<Response> {
      const router = this.#adapterRouter!;
      let checked: number | null | undefined;
      if (check && layout) {
        const own = await this.#ownSession(request);
        if (own !== undefined) {
          const a = own?.activeOrganizationId;
          checked = typeof a === "string" && a ? shardOf(a, layout.n) : null;
          if (checked !== null && checked !== this.#shard) return new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: String(checked) } });
        }
      }
      const res = await this.#serve(request, plan, opts, path);
      // Whatever the status: Better Auth's 403 for a non-member clears the active organization first (nit-1 on #401).
      const set = router.activeSet();
      const shard = set !== undefined ? (set === null ? null : shardOf(set, layout!.n)) : checked;
      if (shard === undefined) return res;
      const headers = new Headers(res.headers);
      headers.set(ORG_SHARD_HEADER, shard === null ? "" : String(shard));
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    /** The session a request's credential names, read as Better Auth will: the row on H, never the cookie cache. Null for none, undefined with no session token. */
    async #ownSession(request: Request): Promise<{ activeOrganizationId?: unknown } | null | undefined> {
      const token = await this.#ownToken(request);
      if (token === null) return undefined;
      const find = () => this.#sessionOf(token);
      return this.#adapterRouter ? this.#adapterRouter.remember(find) : find();
    }

    async #sessionOf(token: string): Promise<{ activeOrganizationId?: unknown; expiresAt?: unknown } | null> {
      const ctx = (await this.auth.$context) as unknown as { internalAdapter: { findSession(t: string): Promise<unknown> } };
      const s = await ctx.internalAdapter.findSession(token);
      return (s as { session?: { activeOrganizationId?: unknown; expiresAt?: unknown } } | null)?.session ?? null;
    }

    /** The cookie cache, where Better Auth reads one (with the cache off it only expires what a browser still has, by its value). */
    async #cookieCache(): Promise<{ name: string; token: string; strategy: "compact" | "jwe"; secret: string; secretConfig: SecretConfig } | null> {
      const ctx = (await this.auth.$context) as unknown as { secret: string; secretConfig: SecretConfig; authCookies: { sessionData: { name: string }; sessionToken: { name: string } }; options: BetterAuthOptions };
      const cc = ctx.options.session?.cookieCache;
      if (!cc?.enabled) return null;
      return { name: ctx.authCookies.sessionData.name, token: ctx.authCookies.sessionToken.name, strategy: cc.strategy === "jwe" ? "jwe" : "compact", secret: ctx.secret, secretConfig: ctx.secretConfig };
    }

    /** What `#fromRow` answered: a request that comes through it again (`#handleRefresh`, then `#authHandler`) is ready. */
    readonly #ready = new WeakSet<Request>();

    async #fromRow(request: Request): Promise<Request> {
      if (this.#ready.has(request)) return request;
      const cache = request.headers.has("cookie") ? await this.#cookieCache() : null;
      const own = await this.#withoutEndedSession(request);
      const ready = cache ? sessionFromRow(own, basePath, cache.name, cache.token) : strictSessionRequest(own, basePath);
      this.#ready.add(ready);
      return ready;
    }

    /**
     * A request that may sign in (`signsIn`), without the session that it came with when that one has ended: as from a
     * browser that has none. Better Auth expires "the" session's cookies when it reads one that ended, and a hook that reads
     * it after the sign-in (`anonymous()`'s, to link the one before; an app's own) would take the new session's cookies out
     * of the answer. The same object when there is nothing to take out.
     *
     * The sign-in does not depend on this read: with no answer from the session's home (`aside`), Better Auth gets the request
     * as it is, and reads that session only if a hook asks for it.
     */
    async #withoutEndedSession(request: Request): Promise<Request> {
      if (!signsIn(new URL(request.url), basePath)) return request;
      const own = await this.#ownCredential(request);
      if (!own) return request;
      const find = () => this.#sessionOf(own.token);
      const s = await (this.#adapterRouter ? this.#adapterRouter.aside(find, OPTIONAL_READ_MS) : find()).catch(() => undefined);
      if (s === undefined || (s && new Date(s.expiresAt as string).getTime() > Date.now())) return request;
      if (s === null && own.by === "unsigned") return request; // (no session's, as far as anyone knows: a key of the app's own)
      const ctx = (await this.auth.$context) as unknown as { authCookies: { sessionToken: { name: string } } };
      return new Request(request, { headers: withoutSession(request.headers, ctx.authCookies.sessionToken.name, own.by !== "cookie") });
    }

    /**
     * Better Auth's handler, for a request whose session is the row's (`sessionFromRow`); the routed limiter's `AUTH_BUSY`
     * (thrown in its `onRequest`, N > 1 only) answered. `sent`: the headers as the browser sent them.
     */
    #authHandler(request: Request, sent: Headers = request.headers): Promise<Response> {
      // Only the routed limiter (N > 1) throws what `busyAnswer` answers: at N = 1, Better Auth's handler as is.
      const answer = this.#fromRow(request).then(async (r) => this.#withoutRepeatedCache(await this.auth.handler(r), new URL(r.url), sent));
      return layout ? answer.catch(busyAnswer) : answer;
    }

    /**
     * An answer without the `session_data` that the browser has already. Better Auth writes the cache wherever it reads the
     * session's row, which every endpoint now does: one that only read it would write it back into a browser that signed out
     * meanwhile. Kept: another content than the one sent (or none was, or its time is over), what goes with a session cookie
     * (a sign-in, a change of the session or the user), and the routes that mint, which renew it.
     */
    async #withoutRepeatedCache(response: Response, url: URL, sent: Headers): Promise<Response> {
      const set = response.headers.getSetCookie();
      const cookie = sent.get("cookie");
      if (!set.length || !cookie || mintsRoute(url, basePath)) return response;
      const cache = await this.#cookieCache();
      if (!cache) return response;
      const names = (sc: string, name: string) => sc.startsWith(`${name}=`) || (sc.startsWith(`${name}.`) && /^\d+=/.test(sc.slice(name.length + 1)));
      if (set.some((sc) => sc.startsWith(`${cache.token}=`))) return response;
      const value = setCookieValue(set, cache.name);
      const had = value && chunkedCookie(parseCookies(cookie), cache.name);
      if (!had) return response;
      const written = await setSessionData(value, cache.strategy, cache.secretConfig);
      const held = written && (await decodeSessionData(had, { strategy: cache.strategy, secret: cache.secret, version: String(written.version ?? "1"), now: Date.now() }));
      if (!held || (await sessionDataDigest(held)) !== (await sessionDataDigest(written))) return response;
      const headers = new Headers(response.headers);
      headers.delete("set-cookie");
      for (const sc of set) if (!names(sc, cache.name)) headers.append("set-cookie", sc);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }

    async #serve(request: Request, plan: PasswordPlan | undefined, opts: AuthHandleOptions | undefined, knownPath?: string): Promise<Response> {
      // §2.2: only with the refresh option (an older Worker or a non-refresh caller passes no boolean `refresh`) and only while this DO serves the mode.
      if (typeof opts?.refresh === "boolean" && this.#refresh && this.#serving) {
        // A failed read leaves the mode as it is: the handler below fails the same way (Better Auth's init). With Q12 on,
        // no grant before the read has decided Q12 and recorded the claims version: Better Auth's own handler answers.
        const read = await this.#tokenServed().then(() => true, () => false);
        if (this.#refresh && this.#serving && (read || !this.#refresh.getSession)) return this.#handleRefresh(request, plan, opts, knownPath);
      }
      const response = await bounded(() => planStore.run(plan, () => this.#authHandler(request)));
      // Better Auth's own `<basePath>/jwks` (the Worker's cache could not answer): Better Auth answers it (its hooks and
      // headers), and its set comes in this DO's order, marked (#298).
      if (request.method === "GET" && (knownPath ?? new URL(request.url).pathname) === `${basePath}/jwks`) return this.#ordered(response);
      return response;
    }

    /**
     * The DO path in `worker` mode (§2.2, §5.1): the safe point `(h0, at0)` read before Better Auth runs; the endpoint
     * unchanged; on a JWT-minting 200 the grant built from the session the endpoint used; then, synchronously as the
     * answer leaves, the final check on that row, `x-ember-grant-reset` and the own-write count.
     */
    async #handleRefresh(request: Request, plan: PasswordPlan | undefined, opts: AuthHandleOptions, knownPath?: string): Promise<Response> {
      const path = knownPath ?? new URL(request.url).pathname;
      const route = path.startsWith(basePath) ? path.slice(basePath.length).replace(/\/+$/, "") : null;
      const mints = route === "/token" || route === "/get-session";
      // §5.1: the request's own session, resolved before the endpoint runs (a sign-out deletes its row).
      const ownToken = route !== "/token" ? await this.#ownToken(request) : null;
      const replay = mints ? request.clone() : null;
      // As Better Auth gets it: the capture knows it by this very object.
      const handled = await bounded(() => this.#fromRow(request));
      let point: FeedPoint | null = null;
      try {
        point = this.#point();
      } catch (e) {
        console.error(`ember: auth refresh feed (handle) failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Read in the same synchronous step as `h0`: the identity whose rows `(h0, head]` is checked for.
      const own = point && ownToken !== null ? this.#identityOf(ownToken) : null;
      const at = point;
      const box: CaptureBox = { request: handled, classify: at ? (c) => this.#syntheticAt(c, at) : null, sessions: [] };
      // #217 c4b (D-77, D-84): a session this shard does not hold (its home is another shard) gets its reset from the
      // remote writes the request sends there; on its own shard, the check below, as at N = 1.
      const scope = layout && point && ownToken !== null && !own ? { token: ownToken, reset: null as string | null } : null;
      let response = await bounded(() =>
        scope ? remoteReset.run(scope, () => captureStore.run(box, () => planStore.run(plan, () => this.#authHandler(handled, request.headers)))) : captureStore.run(box, () => planStore.run(plan, () => this.#authHandler(handled, request.headers))),
      );
      if (request.method === "GET" && route === "/jwks") response = await this.#ordered(response);
      const caps = mints && response.status === 200 ? box.sessions : [];
      // A grant only for one session; two (a conflict) block the grant, never the final check.
      const cap = caps.length === 1 ? caps[0]!.c : undefined;
      if (route === "/token" && response.status === 200 && caps.length === 0) this.#noteNoCapture();
      let grant: string | null = null;
      const drift = { drift: false };
      if (cap && point && route) {
        try {
          grant = await this.#grantFor(request, response, route, cap, point, opts.prev, drift);
        } catch (e) {
          // No grant is never an error: the next refresh takes the DO path again.
          console.error(`ember: auth refresh grant failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // #320: a JWT-minting 200 with no session captured (a plugin's `onRequest` replaced the `Request`): the session and
      // user its JWT names, read before the synchronous step.
      const uncaptured = !!point && !!route && caps.length === 0 && response.status === 200 && mintsJwt(route, response);
      const minted = uncaptured && route ? await answerIdentity(route, response) : null;
      // §5.1, b6-22: when the request's own rows were written already, the reset names the caller's colo grant
      // (`Kc(token)`), so any isolate deletes it, with or without the grant key. A write found only in the synchronous
      // step below sends `"1"`, as an older DO does.
      let ownKc: string | null = null;
      if (point && own && ownToken !== null && this.#wroteRow([`s:${own.sid}`, `u:${own.sub}`], point.head)) {
        try {
          ownKc = await kcOf((await this.#feed()).kc, ownToken);
        } catch {
          // No readable grant key: the Worker computes it when it can (`"1"`).
        }
      }
      // From here on, synchronous: no other event runs before the answer leaves (§2.2 step 6).
      const sql = this.#db.sql;
      const headers = new Headers(response.headers);
      // Only this code sets the internal headers: one an app or plugin hook set never passes through.
      headers.delete(REFRESH_HEADER);
      headers.delete(RESET_HEADER);
      headers.delete(DRIFT_HEADER);
      if (drift.drift) headers.set(DRIFT_HEADER, "1");
      if (caps.length > 0 && point) {
        // Every captured session that is not a row now and was not synthetic when captured ended during the request
        // (its `s:` row after `h0`, or rows since `h0` no longer kept: a prune or a new epoch during a long request):
        // Better Auth's answer now, none of this one's headers. A synthetic one (R8) keeps the first answer, no grant.
        for (const { c, synthetic } of caps) {
          if (!synthetic && !this.#live(c)) {
            void response.body?.cancel().catch(() => {});
            return withReset(await this.#rerun(replay!, route, point), scope?.reset);
          }
        }
        if (cap && grant && this.#live(cap)) headers.set(REFRESH_HEADER, grant);
        if (cap && route === "/token" && this.#wroteRow([`s:${cap.session.id}`, `u:${cap.session.userId}`], point.head)) this.#noteSelfInvalidation();
      }
      // #320: with no session captured, the final check looks for the `s:`/`u:` rows of the session and user the JWT names
      // (any such row when it names none) committed after `h0`, or rows since `h0` no longer all kept: then it is Better
      // Auth's answer again, as of now, so a sign-out during the request never lets its JWT leave. Another user's rows do
      // not rerun it (an api-key session's plugin would count its usage twice).
      if (uncaptured && point) {
        const ended = minted ? this.#wroteRow([`s:${minted.sid}`, `u:${minted.sub}`], point.head) : this.#identityRowSince(point.head);
        if (ended || !this.#keptSince(point)) {
          void response.body?.cancel().catch(() => {});
          return withReset(await this.#rerun(replay!, route, point), scope?.reset);
        }
      }
      if (point && own && this.#wroteRow([`s:${own.sid}`, `u:${own.sub}`], point.head)) headers.set(RESET_HEADER, ownKc ?? "1");
      else if (scope?.reset) headers.set(RESET_HEADER, scope.reset);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }

    /** #320: whether any `s:` or `u:` feed row (exact, or folded into the spill since) committed in `(after, head]`. */
    #identityRowSince(after: number): boolean {
      const sql = this.#db.sql;
      const head = feedHead(sql);
      if (head <= after) return false;
      const like = `(substr(k, 1, 2) = 's:' OR substr(k, 1, 2) = 'u:')`;
      return (
        sql.exec(`SELECT 1 AS x FROM ${qi(FEED_TABLE)} WHERE seq > ? AND seq <= ? AND ${like} LIMIT 1`, after, head).toArray().length > 0 ||
        sql.exec(`SELECT 1 AS x FROM ${qi(SPILL_TABLE)} WHERE seq > ? AND seq <= ? AND ${like} LIMIT 1`, after, head).toArray().length > 0
      );
    }

    /** The physical session table and the columns the row check reads. */
    #sessionTable(): { name: string; id: string; token: string } | null {
      const t = tableSpecs(this.options).find((x) => x.key === "session");
      const col = (f: string) => t?.columns.find((c) => c.field === f)?.name;
      const id = col("id");
      const token = col("token");
      return t && id && token ? { name: t.name, id, token } : null;
    }

    /** Whether the captured session is a row of `session` now (id and token). */
    #live(c: CapturedSession): boolean {
      const t = this.#sessionTable();
      return !!t && this.#db.sql.exec(`SELECT 1 AS x FROM ${qi(t.name)} WHERE ${qi(t.id)} = ? AND ${qi(t.token)} = ?`, c.session.id, c.session.token).toArray().length > 0;
    }

    /**
     * Decided as the capture runs, synchronously: a session that is no row of `session`, wrote no `s:` row after `h0`,
     * with every row since `h0` still kept, was never a row (R8: the api-key plugin's, any plugin's). A real session that
     * ended between Better Auth's read and the capture has its `s:` row after `h0`; with history no longer kept, it is
     * treated as ended. Deciding here keeps the final check from rerunning a synthetic session (its plugin's usage
     * counted twice).
     */
    #syntheticAt(c: CapturedSession, point: FeedPoint): boolean {
      return !this.#live(c) && !this.#wroteRow([`s:${c.session.id}`], point.head) && this.#keptSince(point);
    }

    /** Whether a feed row (exact, or folded into the spill since) for one of `keys` committed in `(after, head]`. */
    #wroteRow(keys: string[], after: number): boolean {
      const sql = this.#db.sql;
      const head = feedHead(sql);
      if (head <= after) return false;
      const list = JSON.stringify(keys);
      return (
        sql.exec(`SELECT 1 AS x FROM ${qi(FEED_TABLE)} WHERE seq > ? AND seq <= ? AND k IN (SELECT value FROM json_each(?)) LIMIT 1`, after, head, list).toArray().length > 0 ||
        sql.exec(`SELECT 1 AS x FROM ${qi(SPILL_TABLE)} WHERE seq > ? AND k IN (SELECT value FROM json_each(?)) LIMIT 1`, after, list).toArray().length > 0
      );
    }

    /** Whether session `sid` is here and not expired (#217 c4b, D-84: a remote reset only for a live session). */
    #liveSession(sid: string): boolean {
      const t = this.names()?.session;
      const exp = t?.col("expiresAt");
      if (!t || !exp) return false;
      const row = this.#db.sql.exec(`SELECT ${qi(exp)} AS e FROM ${qi(t.name)} WHERE ${qi(t.col("id")!)} = ? LIMIT 1`, sid).toArray()[0];
      return !!row && new Date(row.e as string).getTime() > this.#now();
    }

    /** §5.1: the `(sid, sub)` of the session row holding `token`, or null. One SQL read. */
    #identityOf(token: string): { sid: string; sub: string } | null {
      const t = this.names()?.session;
      const tok = t?.col("token");
      if (!t || !tok) return null;
      const row = this.#db.sql.exec(`SELECT ${qi(t.col("id")!)} AS sid, ${qi(t.col("userId")!)} AS sub FROM ${qi(t.name)} WHERE ${qi(tok)} = ? LIMIT 1`, token).toArray()[0];
      return row ? { sid: String(row.sid), sub: String(row.sub) } : null;
    }

    /**
     * Whether every feed row after `point.head` is still kept (in the exact pages or the spill) under the same epoch,
     * so a missing `s:` row means none was written. A prune or a new epoch during a long request makes it false.
     */
    #keptSince(point: FeedPoint): boolean {
      try {
        const p = readFeedPoint(this.#db.sql, this.#safe, this.#now());
        return p.ep === point.ep && (p.spill?.from ?? p.floor) <= point.head + 1;
      } catch {
        return false;
      }
    }

    /** The session token Better Auth would use for this request (bearer first, then the session cookie). */
    async #ownToken(request: Request): Promise<string | null> {
      return (await this.#ownCredential(request))?.token ?? null;
    }

    async #ownCredential(request: Request): ReturnType<typeof requestCredential> {
      try {
        const ctx = (await this.auth.$context) as { secret: string; authCookies: { sessionToken: { name: string } } };
        const bearer = (this.options.plugins ?? []).find((p) => p.id === "bearer") as { options?: { requireSignature?: boolean } } | undefined;
        return await requestCredential(request, { secret: ctx.secret, cookieName: ctx.authCookies.sessionToken.name, requireSignature: !!bearer?.options?.requireSignature });
      } catch {
        return null;
      }
    }

    /**
     * The final check's answer (§2.2 step 6): the request again through Better Auth, outside the capture, so the answer
     * is Better Auth's as of now: for a session that ended, its own no-session one (`/token`'s 401, `/get-session`'s
     * `null` with the session cookies expired by `deleteSessionCookie`); for a synthetic session whose history was no
     * longer kept when it was captured, Better Auth's answer again (its hooks, and a plugin's usage count, run twice).
     * Never a grant, and none of the first answer's headers (its `session_data`, a slid cookie).
     *
     * The rerun's own minting answer is checked once more, synchronously (Better Auth reads the session, then signs: a
     * sign-out between the two would let its JWT leave). When the `s:<sid>`/`u:<sub>` rows of the session and user its JWT
     * names committed during it (or history is not kept, or no point was read), the session row decides (D-42, b3's
     * `#live` criterion), and no new status is ever answered (D-b13):
     * - the row is there (a harmless race: another tab slid the session, the user's profile changed): the rerun's answer;
     * - the session was never a row (synthetic: an api-key session) and wrote no `s:` row since `first` with history kept:
     *   the rerun's answer too;
     * - otherwise it ended: Better Auth's own no-session answer (`#noSession`).
     */
    async #rerun(replay: Request, route: string | null, first: FeedPoint): Promise<Response> {
      let point: FeedPoint | null = null;
      try {
        point = this.#point();
      } catch {
        // No safe point: a minting answer below cannot be checked by its rows, so its session row decides.
      }
      const again = replay.clone();
      const r = await bounded(() => this.#authHandler(replay));
      const mints = !!route && r.status === 200 && mintsJwt(route, r);
      const id = mints && route ? await answerIdentity(route, r) : null;
      // Synchronous from here: no other event runs before the answer leaves.
      if (mints && (!point || (id ? this.#wroteRow([`s:${id.sid}`, `u:${id.sub}`], point.head) : this.#identityRowSince(point.head)) || !this.#keptSince(point))) {
        const stands = !!id && (this.#sessionRow(id.sid) || (!this.#wroteRow([`s:${id.sid}`], first.head) && this.#keptSince(first)));
        if (!stands) {
          void r.body?.cancel().catch(() => {});
          return this.#noSession(again, route!);
        }
      }
      return withoutInternalHeaders(r);
    }

    /**
     * Better Auth's no-session answer for a request whose session ended during it (D-42): the request once more, the
     * last run. The session its JWT named is no row and a deleted session never comes back, so Better Auth answers it as
     * it answers any request without a session (`/token`'s 401, `/get-session`'s `null` with the session cookies
     * expired). Should that run mint all the same, its answer never leaves: the no-session answer is built instead
     * (`noSessionAnswer`), without the cookie expiry.
     */
    async #noSession(replay: Request, route: string): Promise<Response> {
      const r = await bounded(() => this.#authHandler(replay));
      if (r.status === 200 && mintsJwt(route, r)) {
        void r.body?.cancel().catch(() => {});
        console.error(`ember: auth ${route} minted again for a session that ended during the request; answering Better Auth's no-session answer instead`);
        return noSessionAnswer(route);
      }
      return withoutInternalHeaders(r);
    }

    /** Whether `sid` is a row of `session` now. */
    #sessionRow(sid: string): boolean {
      const t = this.#sessionTable();
      return !!t && this.#db.sql.exec(`SELECT 1 AS x FROM ${qi(t.name)} WHERE ${qi(t.id)} = ? LIMIT 1`, sid).toArray().length > 0;
    }

    /**
     * The grant for a JWT-minting answer (§2.2 steps 3–4), or null: `sid`, `sub`, `th` from the captured session row,
     * `(seq, at)` = `conf` the safe point read before the endpoint, `cv` the current claims version, `p` from the JWT the
     * answer carries (none over `MAX_P_BYTES`), `iat` backdated by S (the JWT's own on `client-fresh`), `cd` from the
     * `session_data` it set. The row check is the caller's, as the answer leaves. Runs the claims drift check (§2.5).
     */
    async #grantFor(request: Request, response: Response, route: string, cap: CapturedSession, point: FeedPoint, prev: string | undefined, out: { drift: boolean }): Promise<string | null> {
      const jwt = await answerJwt(route, response);
      if (!jwt) return null;
      let keys: { kid: string; kg: CryptoKey; kb: CryptoKey };
      try {
        keys = await this.#feed();
      } catch (e) {
        // `#feed` counted and logged an unreadable grant key (b1-7: from b3, `handle` logs it too).
        if (e instanceof GrantKeyUnreadable) return null;
        throw e;
      }
      const th = await hash16(cap.session.token);
      const g = typeof prev === "string" ? ((await openGrant(prev, (kid) => (kid === keys.kid ? keys.kg : null)))?.payload ?? null) : null;
      if (g) out.drift = await this.#checkDrift(g, cap, th, jwt.p, point);
      // D-b22: a renewal of this session's grant that its age or its slide sent here (check 5 or 6).
      const r = this.#refresh;
      if (r && (route === "/token" || route === "/get-session") && g?.sid === cap.session.id && (point.at - g.conf > r.reconfirmAfterMs || (g.slide !== 0 && g.slide <= point.at + SKEW_MS))) {
        if (this.#reconfirm.note(this.#db.sql, point.at) > SUPPORTED_RECONFIRM_RATE && !this.#scaleLogged) {
          this.#scaleLogged = true;
          console.warn(
            `ember: auth reconfirmation renewals above ${SUPPORTED_RECONFIRM_RATE}/s over the last 10 minutes: beyond the supported scale of Worker refresh ` +
              "(docs/design/auth-refresh.md D-b22); raise ember.refresh.reconfirmAfter, or expect the Auth DO to saturate during a claimsVersion rollout",
          );
        }
      }
      if (!pFits(jwt.p)) return null;
      const fresh = request.headers.get(GRANT_HEADER) === "none";
      const secret = ((await this.auth.$context) as { secretConfig: SecretConfig }).secretConfig;
      const content = await setSessionData(setCookieValue(response.headers.getSetCookie(), cap.sessionDataCookie), cap.cookieStrategy, secret);
      const cd = content ? await sessionDataDigest(content) : undefined;
      const payload: GrantPayload = {
        v: 1,
        sid: cap.session.id,
        sub: cap.session.userId,
        th,
        ...(cd ? { cd } : {}),
        cv: point.record.cv,
        ep: point.ep,
        seq: point.head,
        at: point.at,
        iat: fresh ? jwt.iat : Math.floor((point.at - SKEW_MS) / 1000),
        exp: cap.session.expiresAt,
        slide: slideOf(cap, point.at),
        conf: point.at,
        p: jwt.p,
      };
      const plain = await signGrant(keys.kg, keys.kid, payload);
      const expected = this.#body ? (route === "/get-session" ? await response.clone().text() : JSON.stringify(cap.out)) : null;
      const b = this.#body && expected !== null ? await grantBodyFor({ cap, content, hidden: this.#body.hidden, expected, th, kb: keys.kb }) : null;
      if (!b) return plain;
      // A body never costs the grant its cookie (get-session-worker.md §1.2): left out past 3,800 bytes.
      const withBody = await signGrant(keys.kg, keys.kid, { ...payload, b: b.sealed, bk: b.k });
      return withBody.length <= MAX_GRANT_COOKIE ? withBody : plain;
    }

    /**
     * §2.5: `prev`, MAC-valid under the current grant key, for the same session row (`sid`, `th`), epoch and claims
     * version, at or above the floor and with no `s:`/`u:` row of its own in `(prev.seq, head]` (the head when `p` is
     * known, past `h0`: rows committed while the endpoint awaited explain a difference too), must carry the claims
     * just signed. A difference means `claims` read something the triggers do not cover, or its code changed without a
     * `claimsVersion` bump.
     */
    async #checkDrift(g: GrantPayload, cap: CapturedSession, th: string, p: Record<string, unknown>, point: FeedPoint): Promise<boolean> {
      if (g.sid !== cap.session.id || g.th !== th || g.ep !== point.ep || g.cv !== point.record.cv || g.seq < point.floor || g.seq > point.head) return false;
      const sql = this.#db.sql;
      // Rows up to the head now, not `h0`: `p` was computed after the session read, so a row committed while the
      // endpoint awaited (another tab's org switch, an admin's role change) explains a difference too.
      const head = feedHead(sql);
      const list = JSON.stringify([`s:${g.sid}`, `u:${g.sub}`]);
      const touched =
        sql.exec(`SELECT 1 AS x FROM ${qi(FEED_TABLE)} WHERE seq > ? AND seq <= ? AND k IN (SELECT value FROM json_each(?)) LIMIT 1`, g.seq, head, list).toArray().length > 0 ||
        sql.exec(`SELECT 1 AS x FROM ${qi(SPILL_TABLE)} WHERE seq > ? AND k IN (SELECT value FROM json_each(?)) LIMIT 1`, g.seq, list).toArray().length > 0;
      if (touched) return false;
      const changed = driftedClaims(g.p, p);
      if (!changed.length) return false;
      this.counters.claimsDrift++;
      const local = this.env[LOCAL_DEV_VAR] === "1";
      if (!local && this.#driftLogged) return true;
      this.#driftLogged = true;
      console.warn(
        `ember: auth claims changed at a DO renewal with no feed row and no claimsVersion bump (${changed.join(", ")}): ` +
          "`claims` reads something the refresh feed does not cover (only { session, user }, minus ignoreColumns), or its code changed: " +
          "bump ember.refresh.claimsVersion so tokens get the change before reconfirmAfter (docs/design/auth-refresh.md §2.5)",
      );
      return true;
    }

    /**
     * A `/token` 200 with no session captured from the request handed to Better Auth: a plugin's `onRequest` replaced
     * the `Request` (Better Auth's router hands the hooks that one), so no grant, and no final check on a session; the
     * answer is rerun instead when any `s:`/`u:` row committed during it (#320). Logged once per wake.
     */
    #noteNoCapture(): void {
      if (this.#noCaptureLogged) return;
      this.#noCaptureLogged = true;
      console.warn(
        "ember: auth a /token answer used no session the refresh capture saw (a plugin's onRequest replaced the request?): no grant, and it is rerun whenever a session or user row changed during it " +
          "(docs/design/auth-refresh.md §2.2)",
      );
    }

    #noteSelfInvalidation(): void {
      this.counters.tokenSelfInvalidations++;
      if (this.#selfLogged || this.env[LOCAL_DEV_VAR] !== "1") return;
      this.#selfLogged = true;
      console.warn(
        "ember: auth a /token answer wrote its own session's or user's row, which invalidates the grant it issues: a column a /token hook writes " +
          "should be in ember.refresh.ignoreColumns (docs/design/auth-refresh.md §2.6)",
      );
    }

    async #ordered(response: Response): Promise<Response> {
      const n = jwksNames(this.options);
      if (!n || !response.ok || !(response.headers.get("content-type") ?? "").includes("application/json")) return response;
      const body = (await response.clone().json().catch(() => null)) as JSONWebKeySet | null;
      if (!body || typeof body !== "object" || !Array.isArray(body.keys)) return response;
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(JSON.stringify(newestFirst(body, this.#db.sql, n)), { status: response.status, statusText: response.statusText, headers });
    }

    /** The recovery's unpublished table still holds rows (#298): `#drainSome` deletes the next batch. */
    #undrained = false;
    #drainedAt = 0;

    /**
     * One batch of the recovery's unpublished table (#298, `drainJwks`) on this object's own traffic, at most once a
     * minute, while rows are left: the table is gone after ⌈rows / JWKS_BATCH⌉ minutes of traffic (an idle object is
     * evicted, and its next boot drains). About 20 ms per batch; nothing at all once it is gone.
     */
    #drainSome(): void {
      if (!this.#undrained || Date.now() - this.#drainedAt < 60_000) return;
      this.#drainedAt = Date.now();
      const r = drainJwks({ sql: this.#db.sql, transaction: this.#db.transaction });
      if (r.error !== undefined) console.error(`ember: auth jwks drain failed: ${r.error}`);
      this.#undrained = r.left;
    }

    /** Physical table and column names of the models the direct reads below use (`tableSpecs`), or null. */
    private names(): DirectNames | null {
      if (this.#names !== undefined) return this.#names;
      const specs = tableSpecs(this.options);
      const table = (key: string) => {
        const t = specs.find((x) => x.key === key);
        if (!t) return null;
        const cols = new Map(t.columns.map((c) => [c.field, c.name]));
        return { name: t.name, col: (field: string) => cols.get(field) };
      };
      const user = table("user");
      const session = table("session");
      const account = table("account");
      const need = [user?.col("id"), user?.col("email"), user?.col("name"), user?.col("emailVerified"), session?.col("id"), session?.col("userId"), session?.col("expiresAt"), account?.col("userId"), account?.col("providerId"), account?.col("accountId"), account?.col("password")];
      this.#names = user && session && account && need.every((c) => c !== undefined) ? { user, session, account } : null;
      return this.#names;
    }
    #names: DirectNames | null | undefined;

    /**
     * Early rate-limit check before Worker-side password hashing (#288). Runs Better Auth's own rules and storage
     * (local SQLite at N = 1, `routedRateLimit` at N > 1, `secondary-storage`, `customStorage`, and Better Auth's
     * handler with `rateLimitProbe` for `storage: "memory"`). Returns the serialized refusal response (429, 404 from
     * `disabledPaths`, or 503 `AUTH_BUSY` / 500 `AuthMisrouted` at N > 1), or null when allowed (counted once).
     */
    async #checkRateLimit(rl: RateLimitRequest): Promise<SerializedResponse | null> {
      if (this.options.rateLimit?.enabled === false) return null;
      const req = new Request(rl.url, {
        method: rl.method,
        headers: rl.headers,
        ...(rl.body !== undefined && rl.method !== "GET" && rl.method !== "HEAD" ? { body: rl.body } : {}),
      });
      const serialize = async (res: Response): Promise<SerializedResponse> => {
        if (res.status === 503 && typeof this.#shard === "number") this.#busy++;
        return { status: res.status, statusText: res.statusText, headers: [...res.headers.entries()], body: await res.text() };
      };
      const ctx = (await this.auth.$context) as unknown as EarlyRateLimitContext;
      let checked: SerializedResponse | null | "memory";
      try {
        checked = await earlyRateLimitCheck(req, ctx, (key, rule) => this.#consumer(key, rule));
      } catch (e) {
        if (!layout) throw e;
        return serialize(busyAnswer(e));
      }
      if (checked !== "memory") return checked;
      // The probe plugin is what stops the handler right after the limiter: without it the run below would serve the
      // whole request. `resolveAuthOptions` installs it first whenever the DO passes `rateLimitProbe` (always); an
      // options object without it is a bug, refused rather than served twice (Mira 4933812998).
      if (this.options.plugins?.[0]?.id !== RATE_LIMIT_PROBE_PLUGIN) throw new Error("Auth: the rate-limit probe plugin is not Better Auth's first plugin (#288)");
      const sentinel = new Response(null, { status: 204 });
      const res = await rateLimitProbeStore.run(sentinel, () => this.#authHandler(req));
      if (res === sentinel) return null;
      return serialize(res);
    }

    async credentialHash(lookup: CredentialLookup, rateLimit?: RateLimitRequest): Promise<CredentialHashResult> {
      return bounded(async () => {
        if (rateLimit) {
          const refused = await this.#checkRateLimit(rateLimit);
          if (refused) return { response: refused };
          const h = await this.#credentialHash(lookup);
          if (h !== null && typeof h === "object") return { home: h.home, rateLimitChecked: true };
          return { hash: h, rateLimitChecked: true };
        }
        return this.#credentialHash(lookup);
      });
    }

    async rateLimitCheck(request: RateLimitRequest): Promise<RateLimitCheckResult> {
      // The Worker does not know: its build saw the config in Node, and this object's is the one that runs (#454).
      if (this.options.rateLimit?.enabled === false) return false;
      return bounded(() => this.#checkRateLimit(request));
    }

    /**
     * Auth shards (§3.1 step 2): the home of a directory key when this shard is its directory shard and its active
     * entry names another shard, the one the Worker re-sends a keyed request to; otherwise undefined (serve here).
     */
    async #homeOf(kind: string, key: string): Promise<number | undefined> {
      if (!layout || typeof this.#shard !== "number") return undefined;
      if ((await place(await placeKeyOf(), `${kind}:${key}`)) % layout.n !== this.#shard) return undefined;
      return dirHome(this.#db.sql, this.#shard, kind, key);
    }

    async #credentialHash(lookup: CredentialLookup): Promise<string | null | { home: number }> {
      const ctx = await this.auth.$context;
      let userId: string | undefined;
      if ("email" in lookup) {
        const email = lookup.email.toLowerCase();
        const home = await this.#homeOf("email", email);
        if (home !== undefined) return { home };
        const n = this.names();
        if (n) {
          // `findUserByEmail(email, { includeAccounts })` and the credential account among them, in one statement.
          const { user: u, account: a } = n;
          const row = this.#db.sql
            .exec(
              `SELECT u.${qi(u.col("email")!)} AS email, a.${qi(a.col("password")!)} AS password FROM ${qi(u.name)} u ` +
                `LEFT JOIN ${qi(a.name)} a ON a.${qi(a.col("userId")!)} = u.${qi(u.col("id")!)} AND a.${qi(a.col("providerId")!)} = 'credential' AND a.${qi(a.col("accountId")!)} = u.${qi(u.col("id")!)} ` +
                `WHERE u.${qi(u.col("email")!)} = ? ORDER BY a.rowid LIMIT 1`,
              email,
            )
            .toArray()[0];
          // Better Auth's check: the stored email is the one asked for, NFC-normalized.
          if (!row || typeof row.email !== "string" || nfcLower(row.email) !== nfcLower(email)) return null;
          return typeof row.password === "string" ? row.password : null;
        }
        const found = await ctx.internalAdapter.findUserByEmail(email, { includeAccounts: true });
        if (!found) return null;
        const acc = (found.accounts as { providerId: string; accountId: string; password?: string | null }[]).find(
          (a) => a.providerId === "credential" && a.accountId === found.user.id,
        );
        return acc?.password ?? null;
      }
      if ("username" in lookup || "phoneNumber" in lookup) {
        // What `/sign-in/username` and `/sign-in/phone-number` read: the user by that field (the username normalized
        // as the plugin does), then its credential account. No plugin (no such field): no hash.
        let where: { field: string; value: string } | null = null;
        if ("username" in lookup) {
          const plugin = (this.options.plugins ?? []).find((p) => p.id === "username");
          // The plugin's own normalizer (its `usernameNormalization`, `false`, or the default lowercase), which it
          // exposes as the field's input transform: the very function `/sign-in/username` looks the user up with.
          const normalize = plugin?.schema?.user?.fields?.username?.transform?.input;
          if (plugin && typeof lookup.username === "string") {
            // A normalizer that throws on a username its validator refuses: no hash here, and the endpoint (which
            // validates before it normalizes) answers its own 422.
            const value = normalize ? await Promise.resolve(lookup.username).then(normalize).catch(() => null) : lookup.username.toLowerCase();
            if (typeof value === "string") where = { field: "username", value };
          }
        } else if ((this.options.plugins ?? []).some((p) => p.id === "phone-number") && typeof lookup.phoneNumber === "string") {
          where = { field: "phoneNumber", value: lookup.phoneNumber };
        }
        if (!where) return null;
        const home = await this.#homeOf(where.field === "username" ? "username" : "phone", where.value);
        if (home !== undefined) return { home };
        const user = (await ctx.adapter.findOne({ model: "user", where: [where] })) as { id: string } | null;
        if (!user) return null;
        const acc = await ctx.internalAdapter.findCredentialAccount(user.id);
        return acc?.password ?? null;
      }
      const s = await this.session(asHeaders(lookup.headers ?? []));
      userId = s?.user?.id;
      if (!userId) return null;
      const acc = await ctx.internalAdapter.findCredentialAccount(userId);
      return acc?.password ?? null;
    }

    /**
     * Auth shards (§3.1 step 5): whether this shard holds a live verification row for a token-only link, the identifier
     * computed as the endpoint computes it (the plugins' `storeToken`, then `verification.storeIdentifier` inside
     * `findVerificationValue`). A probe reads, never consumes.
     */
    async ownsVerification(kind: AuthProbeKind, token: string): Promise<boolean> {
      if (typeof this.#shard !== "number") throw notRoutable("ownsVerification reached an object that is no Auth shard");
      return bounded(async () => ownsVerification((await this.auth.$context) as never, this.options.plugins ?? [], kind, token));
    }

    /** Auth shards (D-c9): one rate-limit consume, on the shard `place("rl:" + key) mod N` names (`shards/rate-limit.ts`). */
    async consume(m: RateLimitConsume): Promise<ConsumeRpcAnswer> {
      if (!layout || typeof this.#shard !== "number") throw notRoutable("consume reached an object that is no Auth shard");
      const refused = this.#misrouted((await place(await placeKeyOf(), `rl:${m.key}`)) % layout.n, "consume");
      // A value, not a throw: the caller tells it from an unreachable shard by its shape (`routedRateLimit`).
      if (refused) return { misrouted: refused.message };
      return bounded(() => this.#consumeLocal(m));
    }

    /** The limiter's rows on this shard (D-c9), built once: concurrent first calls share one build (`lazyConsume`). */
    readonly #consumer = lazyConsume(async () => (await this.auth.$context) as unknown as RateLimitContext);
    #consumeLocal(m: RateLimitConsume): Promise<ConsumeAnswer> {
      return this.#consumer(m.key, m.rule);
    }

    async lookupSession(q: SessionQuery): Promise<SessionInfo | null> {
      // Direct SQL fast path for `{ sessionId }` (#250): avoids the router's per-request ALS scope and fetch-timeout
      // wrapper when no adapter call is needed (the common `sensitive` check).
      if ("sessionId" in q) {
        const refused = this.#misrouted(lookupShard(q), "lookupSession");
        if (refused) throw refused;
        const extend = q.renewal?.extend;
        if (extend !== undefined && this.#hasSession(q.sessionId)) {
          const s = await this.lookupSession({ token: extend });
          return s?.sessionId === q.sessionId ? s : null;
        }
        // §9's status: a lookup by session id is a `sensitive` check (an Auth shard's rate, in memory).
        if (typeof this.#shard === "number") this.#sensitive.note(Date.now());
        // An app may read keys from the bearer by itself (`customAPIKeyGetter`), without `apiKeys`: such a key was accepted.
        const keys = apiKeyHeader !== null || (!!q.renewal && !!this.options.plugins?.some((p) => p.id === "api-key"));
        const n = this.#mintClaims ? null : this.names();
        if (n) {
          // The session row and its user in one statement (`adapter.findOne` + `findUserById`).
          const { session: s, user: u } = n;
          const org = s.col("activeOrganizationId");
          const row = this.#db.sql
            .exec(
              `SELECT s.${qi(s.col("id")!)} AS sid, s.${qi(s.col("expiresAt")!)} AS expiresAt${org ? `, s.${qi(org)} AS org` : ""}, ` +
                `u.${qi(u.col("id")!)} AS uid, u.${qi(u.col("email")!)} AS email, u.${qi(u.col("name")!)} AS name, u.${qi(u.col("emailVerified")!)} AS emailVerified ` +
                `FROM ${qi(s.name)} s LEFT JOIN ${qi(u.name)} u ON u.${qi(u.col("id")!)} = s.${qi(s.col("userId")!)} WHERE s.${qi(s.col("id")!)} = ? LIMIT 1`,
              q.sessionId,
            )
            .toArray()[0];
          if (!row) {
            if (!keys) return null;
            return bounded(() =>
              this.#routed(
                () => this.apiKeyById(q.sessionId),
                (f) => {
                  throw f;
                },
                {},
              ),
            );
          }
          if (new Date(row.expiresAt as string).getTime() <= Date.now()) return null;
          if (row.uid === null || row.uid === undefined) return null;
          return toSessionInfo({
            session: { id: String(row.sid), expiresAt: row.expiresAt, ...(org ? { activeOrganizationId: row.org } : {}) },
            user: { id: String(row.uid), email: row.email, name: row.name, emailVerified: row.emailVerified === 1 },
          });
        }
        return bounded(() =>
          this.#routed(
            async () => {
              const ctx = await this.auth.$context;
              const session = await ctx.adapter.findOne({ model: "session", where: [{ field: "id", value: q.sessionId }] });
              if (!session) return keys ? this.apiKeyById(q.sessionId) : null;
              if (new Date(session.expiresAt).getTime() <= Date.now()) return null;
              const user = await ctx.internalAdapter.findUserById(session.userId);
              if (!user) return null;
              // As `/token` hands them to `ember.claims`: without the fields that the schema never returns.
              return claimed(toSessionInfo({ session, user }), this.#mintClaims && { session: parseSessionOutput(ctx.options, session), user: parseUserOutput(ctx.options, user) }, this.#mintClaims);
            },
            (f) => {
              throw f;
            },
            {},
          ),
        );
      }
      // In the router's scope (#217 c3a): an API key's lookup by its hash is answered here only for a key naming this
      // shard (review A-1 on #374), and a router failure throws, never a silent null.
      let keys: Headers | null;
      try {
        keys = "token" in q ? (apiKeyHeader && !isSessionTokenShape(q.token) ? new Headers({ [apiKeyHeader]: q.token }) : null) : asHeaders(q.headers);
      } catch {
        // A value no header can carry (a newline, a NUL) is no credential: invalid, never "could not check" (#424).
        return null;
      }
      return bounded(() =>
        this.#routed(
          () => this.#lookupSession(q),
          (f) => {
            throw f;
          },
          keys ? keyShardOf(keys) : {},
        ),
      );
    }

    #hasSession(id: string): boolean {
      const t = this.names()?.session;
      return !!t && this.#db.sql.exec(`SELECT 1 FROM ${qi(t.name)} WHERE ${qi(t.col("id")!)} = ?`, id).toArray().length > 0;
    }

    async #lookupSession(q: Exclude<SessionQuery, { sessionId: string }>): Promise<SessionInfo | null> {
      const refused = this.#misrouted(lookupShard(q), "lookupSession");
      if (refused) throw refused;
      // One lookup per bearer, chosen by shape: a token that cannot be a session token goes to the API-key plugin
      // (which answers a session for its header and checks expiry, rate limits and remaining uses as for any
      // request), everything else to the bearer plugin. A miss is never retried the other way.
      let headers: Headers;
      try {
        headers =
          "token" in q
            ? new Headers(apiKeyHeader && !isSessionTokenShape(q.token) ? { [apiKeyHeader]: q.token } : { authorization: `Bearer ${q.token}` })
            : asHeaders(q.headers);
      } catch {
        // A value no header can carry (a newline, a NUL) is no credential: invalid, never "could not check" (#424).
        return null;
      }
      // Better Auth's refusal of the credential (an `APIError` below 500: an invalid or rate-limited API key) is no
      // session; anything else (storage, a 5xx) could not check it (#424): thrown, so the caller fails closed with a
      // 503, never a 401.
      // A lookup by cookies gives nobody the renewed cookie, so it does not extend the session either: the browser would
      // lose a cookie that is older than its session, and `/get-session` would see nothing to renew.
      const s = await this.session(headers, "headers" in q).catch((e: unknown) => {
        if (isAPIError(e) && e.statusCode < 500) return null;
        throw e;
      });
      return claimed(toSessionInfo(s), s, this.#mintClaims);
    }

    /**
     * The session the request headers carry (cookie, bearer token, API key), read from the database, as Better Auth
     * has it: never `auth.api.getSession`, which `customSession` reshapes to what the app answers clients. The query
     * flag is for the request hooks: an app `hooks.before` that calls `getSessionFromCtx(ctx)` resolves the session
     * first (with the cookie cache, unless the query says no) and the endpoint's own read returns what it found.
     * `asIs`: the read does not extend the session.
     */
    private async session(headers: Headers, asIs = false): Promise<{ user?: { id?: string } } | null> {
      return (await this.auth.api[EMBER_SESSION_ENDPOINT]!({ headers, query: { disableCookieCache: true, ...(asIs ? { disableRefresh: true } : {}) } })) as { user?: { id?: string } } | null;
    }

    /** A JWT minted from an API key carries the key id as `sid`: live while the key exists, is enabled and unexpired. */
    private async apiKeyById(id: string): Promise<SessionInfo | null> {
      const ctx = await this.auth.$context;
      const key = (await ctx.adapter.findOne({ model: "apikey", where: [{ field: "id", value: id }] }).catch(() => null)) as
        | { id: string; referenceId?: string; enabled?: boolean | null; expiresAt?: Date | string | null }
        | null;
      if (!key?.referenceId || key.enabled === false) return null;
      const exp = key.expiresAt ? new Date(key.expiresAt).getTime() : Infinity;
      if (exp <= Date.now()) return null;
      const user = await ctx.internalAdapter.findUserById(key.referenceId);
      if (!user) return null;
      // No session row: the identity is valid for one JWT lifetime past this check (or until the key expires).
      const info = toSessionInfo({ session: { id: key.id, expiresAt: Math.min(exp, Date.now() + 5 * 60_000) }, user });
      // The session that the api-key plugin makes up for the key, and the JWT is minted from. The key itself and the
      // request it came with are not known here.
      const now = new Date();
      const lasts = key.expiresAt ? new Date(exp) : new Date(now.getTime() + (ctx.options.session?.expiresIn || 604_800));
      return claimed(info, { user, session: { id: key.id, token: "", userId: key.referenceId, userAgent: null, ipAddress: null, createdAt: now, updatedAt: now, expiresAt: lasts } }, this.#mintClaims);
    }

    /**
     * Better Auth's JWKS, newest key first and marked so (`newestFirst`: the CLI keeps the newest that fit in
     * EMBER_AUTH_JWKS, whoever relays the set).
     */
    async getJwks(): Promise<OrderedJwks> {
      this.#drainSome();
      return bounded(async () => {
        const set = (await this.auth.api.getJwks!()) as JSONWebKeySet;
        const n = jwksNames(this.options);
        return n ? newestFirst(set, this.#db.sql, n) : set;
      });
    }

    async api(endpoint: string, input: AuthApiInput = {}, home?: number): Promise<AuthApiResult> {
      const to = home === undefined ? await bounded(() => this.#orgHome(endpoint, input)) : null;
      if (to !== null) {
        // Once, and never served here after a call that got no answer: it may have been applied.
        const a = await authStub<AuthRpc>(this.env, bindingName, instance, at(to)).api(endpoint, input, to);
        // A version before #589 ignores `home` and refuses the call before anything runs: served here, as that version does.
        // By its whole message: an app's hook may throw the same code, after the change was made.
        if (a.ok || a.error.code !== AUTH_MISROUTED || a.error.message !== misroutedMessage(this.#shard!, to)) return a;
      }
      return bounded(() =>
        this.#routed(
          () => this.#api(endpoint, input, home),
          (f, v) => (isAPIError(f) ? (v && !v.ok && v.error.status === 503 ? v : { ok: false, error: { status: f.statusCode, code: String((f.body as { code?: unknown } | undefined)?.code), message: f.message } }) : { ok: false, error: { status: failureStatus(f), code: f.name, message: f.message } }),
          // Built only on an Auth shard: `#routed` reads it only there (review A8 on #376).
          this.#adapterRouter ? { ...keyShardOf(new Headers(input.headers ?? []), input.body), flow: `api ${endpoint}` } : {},
        ),
      );
    }

    /**
     * #589, #604: the Auth shard that holds the organization of a server-side call Better Auth cannot run anywhere else
     * (`ORG_HOME_CALLS`), when it is not this one, the credential's; else null. With no session of its own the call stays
     * here, but for an `addMember` whose body names the organization, which needs none. So does a call with an API key:
     * its plugin looks the key up before any endpoint, and only the key's shard can answer.
     */
    async #orgHome(endpoint: string, input: AuthApiInput): Promise<number | null> {
      if (!layout || this.#shard === undefined || this.#shard === null) return null;
      const fn = Object.hasOwn(this.auth.api, endpoint) ? this.auth.api[endpoint] : undefined;
      if (!fn) return null;
      const path = (fn as { path?: unknown }).path;
      const by = ORG_HOME_CALLS.get(typeof path === "string" ? path : endpoint);
      if (!by || apiShardOf(input) !== this.#shard) return null;
      const body = (input.body ?? {}) as { organizationId?: unknown; invitationId?: unknown };
      const headers = new Headers(input.headers ?? []);
      if (apiKeyHeader && headers.get(apiKeyHeader)) return null;
      let named = by === "invitationId" ? body.invitationId : body.organizationId;
      if (typeof path === "string" || !named) {
        const session = await this.#ownSession(new Request("https://auth.invalid/", { headers }));
        if (!session) return null;
        if (by === "organizationId or active") named ||= session.activeOrganizationId;
      }
      if (typeof named !== "string" || !named) return null;
      const to = shardOf(named, layout.n);
      return to === this.#shard ? null : to;
    }

    /**
     * #604: an `addMember` into a team with an API key of another shard than the organization's, which runs on the key's
     * (`#orgHome`): refused before anything is written. Better Auth would write the member on the organization's shard, fail
     * to write the team's row, and fail again to take the member back.
     */
    #halfAdded(endpoint: string, input: AuthApiInput): Error | null {
      const { teamId, organizationId } = (input.body ?? {}) as { teamId?: unknown; organizationId?: unknown };
      if (endpoint !== "addMember" || !teamId || typeof organizationId !== "string" || !layout || shardOf(organizationId, layout.n) === this.#shard) return null;
      return apiKeyHeader && new Headers(input.headers ?? []).get(apiKeyHeader) ? notRoutable("addMember with a teamId and an API key, whose shard is not the organization's: call it without the key") : null;
    }

    async #api(endpoint: string, input: AuthApiInput, home?: number): Promise<AuthApiResult> {
      if (this.#shard !== undefined) {
        const refused = this.#misrouted(home ?? apiShardOf(input), `api ${endpoint}`) ?? this.#halfAdded(endpoint, input);
        if (refused) return { ok: false, error: { status: 500, code: refused.name, message: refused.message } };
      }
      const fn = Object.hasOwn(this.auth.api, endpoint) ? this.auth.api[endpoint] : undefined;
      if (typeof fn !== "function") return { ok: false, error: { status: 404, code: "UNKNOWN_ENDPOINT", message: `auth: no endpoint ${endpoint}` } };
      try {
        const cache = await this.#cookieCache();
        const headers = cache ? withoutCachedSession(asHeaders(input.headers ?? []), cache.name, cache.token) : asHeaders(input.headers ?? []);
        const call = () =>
          fn({
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.query ? { query: input.query } : {}),
            headers,
          });
        const path = (fn as { path?: unknown }).path;
        const value = this.#directory ? await this.#directory.inRequest(typeof path === "string" ? bodyKeys(path, input.body, this.#usernameNormalization) : [], call, true) : await call();
        // Over RPC: plain data only (a Response, should an endpoint answer one, is read as JSON).
        return { ok: true, value: value instanceof Response ? await value.json().catch(() => null) : value };
      } catch (e) {
        const err = e as { statusCode?: number; status?: unknown; body?: { code?: string; message?: string }; message?: string };
        if (typeof err.statusCode !== "number") throw e;
        return {
          ok: false,
          error: { status: err.statusCode, code: err.body?.code ?? String(err.status ?? "ERROR"), message: err.body?.message ?? err.message ?? "" },
        };
      }
    }

    async importUsers(rows: AuthImport): Promise<AuthImportResult> {
      const input = (typeof rows === "object" && rows !== null ? rows : {}) as Partial<AuthImport>;
      if (!Array.isArray(input.users)) return { ok: false, error: "users must be an array" };
      if (input.accounts !== undefined && !Array.isArray(input.accounts)) return { ok: false, error: "accounts must be an array" };
      const r = await this.importAuthTables({ tables: { user: input.users, account: input.accounts ?? [] }, ...(input.existing === undefined ? {} : { existing: input.existing }) });
      return r.ok ? { ok: true, users: r.imported.user ?? 0, accounts: r.imported.account ?? 0, skipped: r.skipped, ...(r.maybeTaken ? { maybeTaken: r.maybeTaken } : {}), ...(r.dependents ? { dependents: r.dependents } : {}) } : r;
    }

    async importAuthTables(rows: AuthTablesImport): Promise<AuthTablesImportResult> {
      const ctx = await this.auth.$context;
      const specs = tableSpecs(this.options);
      const byKey = new Map(specs.map((t) => [t.key, t]));
      const tables = (typeof rows === "object" && rows !== null ? (rows as Partial<AuthTablesImport>).tables : undefined) ?? null;
      if (!tables || typeof tables !== "object" || Array.isArray(tables)) return { ok: false, error: "tables must be an object of row arrays by model" };
      const { existing = "skip" } = rows;
      if (existing !== "skip" && existing !== "refuse") return { ok: false, error: `existing must be "skip" or "refuse"` };
      // Checked before anything is written, so malformed input answers why instead of throwing over RPC.
      const a = (model: string) => (/^[aeio]/i.test(model) ? `an ${model}` : `a ${model}`);
      for (const [model, list] of Object.entries(tables)) {
        if (!byKey.has(model)) return { ok: false, error: `unknown auth table ${JSON.stringify(model)} (one of ${specs.map((t) => t.key).join(", ")})` };
        if (!Array.isArray(list)) return { ok: false, error: `${model} must be an array` };
        for (const row of list as unknown[]) {
          if (typeof row !== "object" || row === null || Array.isArray(row)) return { ok: false, error: `${a(model)} row that is not an object` };
          const id = (row as Record<string, unknown>).id;
          if ((typeof id !== "string" || id === "") && typeof id !== "number") return { ok: false, error: `${a(model)} row without an id` };
          const lost = inexact(byKey.get(model)!.columns, row as Record<string, unknown>);
          if (lost) return { ok: false, error: `${a(model)} row (id ${JSON.stringify(String(id))}) whose ${lost} is a number that JavaScript cannot hold exactly (above 2^53): it is rounded already, so read it from the source as text` };
        }
      }
      // Parents before children (a member references its organization and its user), else Better Auth's order.
      const order: string[] = [];
      const visit = (key: string, path: Set<string>) => {
        if (order.includes(key) || path.has(key)) return;
        path.add(key);
        for (const c of byKey.get(key)!.columns) {
          const parent = c.references && specs.find((t) => t.name === c.references!.table)?.key;
          if (parent && parent !== key && parent in tables) visit(parent, path);
        }
        order.push(key);
      };
      for (const t of specs) if (t.key in tables) visit(t.key, new Set());
      // Each table's rows as they are handed to the adapter.
      const toWrite = new Map(order.map((model) => [model, tables[model]!.map((row) => rowToWrite(byKey.get(model)!.columns, row))]));
      const result = { ok: true as const, imported: {} as Record<string, number>, skipped: 0 };
      const journaled = this.#db.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, USER_JOURNAL_TABLE).toArray().length > 0;
      const importedUsers: string[] = [];
      // An integer id can go to somebody else after a restore; a text id cannot.
      const numeric = usesNumericIds(this.options);
      let taken: Record<string, string[]> = {};
      let dependents: Record<string, string[]> = {};
      const takenIn = new Map<string, Set<string>>(); // the same ids, by table
      const subscriptionsCopied = !!(config as EmberAuthConfig).ember?.replicate?.subscription;
      // Auth shards: the keys of every row are reserved before the transaction, owned by the row's id (§5.2).
      const wanted: Array<{ kind: string; key: string; owner: string }> = [];
      for (const [model, list] of toWrite) {
        const spec = byKey.get(model)!;
        for (const ks of this.#directory?.keys ?? []) {
          if (ks.table !== spec.name) continue;
          for (const row of list) {
            // The row as the import writes it, so the key is the one the commit trigger will compare.
            const key = keyOf(ks, Object.fromEntries(spec.columns.map((c) => [c.name, row[c.field]])));
            if (key !== null) wanted.push({ kind: ks.kind, key, owner: String(row.id) });
          }
        }
      }
      // Auth shards: `exact`, since a member somebody else made meanwhile is not the row the import was given (#611).
      const run = async (fn: () => Promise<void>): Promise<void> => {
        if (!this.#directory) return fn();
        const inKeys = () => this.#directory!.inRequest(wanted, fn);
        if (!this.#adapterRouter) return inKeys();
        const out = await this.#adapterRouter.inRequest(inKeys, { flow: "importAuthTables", exact: true });
        if ("error" in out) throw out.failure ?? out.error;
      };
      // One transaction: a failed row leaves nothing half imported.
      try {
        const doubled = await doubledMembers(ctx.adapter, toWrite.get("member") ?? []);
        if (doubled) return { ok: false, error: doubled };
        await run(() => ctx.adapter.transaction(async (tx: typeof ctx.adapter) => {
          // Auth shards run it again when a row needs another shard's answer: what an earlier run counted was rolled back.
          Object.assign(result, { imported: {}, skipped: 0 });
          importedUsers.length = 0;
          taken = {};
          dependents = {};
          takenIn.clear();
          const refused = existing === "refuse" ? await refusedIds(tx, storedForm(this.options), toWrite) : null;
          if (refused) throw new Error(refused);
          const given = new Map<string, Record<string, unknown>>(); // of this model: a row sent to another shard is not there to be read yet
          for (const [model, list] of toWrite) {
            const spec = byKey.get(model)!;
            given.clear();
            for (const row of list) {
              const id = String(row.id);
              const there = given.get(id) ?? ((await tx.findOne({ model, where: [{ field: "id", value: row.id as string }] })) as Record<string, unknown> | null);
              if (there) {
                if (numeric && maybeAnother(model, row, there)) {
                  (taken[model] ??= []).push(id);
                  takenIn.set(spec.name, (takenIn.get(spec.name) ?? new Set()).add(id));
                }
                result.skipped++;
                continue;
              }
              given.set(id, row);
              const twin = model === "user" ? "organization" : model === "organization" ? "user" : null;
              if (twin && subscriptionsCopied && (await tx.findOne({ model: twin, where: [{ field: "id", value: row.id as string }] }))) {
                throw new Error(`a user and an organization would both have the id ${JSON.stringify(row.id)}: with ember.replicate.subscription, a subscription's referenceId must say which one it is of. Give one of the two another id, in the rows that name it too, and import again`);
              }
              await tx.create({ model, data: { ...row }, forceAllowId: true });
              result.imported[model] = (result.imported[model] ?? 0) + 1;
              if (spec.columns.some((c) => c.references && takenIn.get(c.references.table)?.has(String(row[c.field])))) (dependents[model] ??= []).push(id);
              if (model === "user") importedUsers.push(id);
            }
          }
          // A copy, not a sign-up: the profile-sync trigger's journal rows go too, in the same transaction, so the
          // outbox alarm never recovers them as `create`s (no hook ran, none should). One statement for the whole
          // import (the journal has no index on user_id: one DELETE per user scanned it once per user).
          if (journaled && importedUsers.length) {
            this.#db.sql.exec(`DELETE FROM "${USER_JOURNAL_TABLE}" WHERE event = 'create' AND user_id IN (SELECT value FROM json_each(?))`, JSON.stringify(importedUsers));
          }
        }));
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { ok: false, error: e instanceof Error && e.name === AUTH_PARTIAL_COMMIT ? `${error}: the rows written before that stay; import again (rows that are there are skipped)` : error };
      }
      if (!Object.keys(taken).length) return result;
      console.warn(maybeTakenLine(taken, dependents));
      return { ...result, maybeTaken: taken, ...(Object.keys(dependents).length ? { dependents } : {}) };
    }

    async adminUsers(q: UserQuery = {}) {
      return listUsers((await this.auth.$context).adapter as unknown as AdminAdapter, q);
    }

    async adminUsersPage(o: { q?: string; limit: number; after: UserPosition | null }): Promise<ShardUsersPage> {
      const spec = tableSpecs(this.options).find((t) => t.key === "user");
      if (typeof this.#shard !== "number" || !spec) throw notRoutable(`adminUsersPage on ${typeof this.#shard === "number" ? "an Auth shard without a user table" : "no Auth shard"}`);
      const col = (f: string) => spec.columns.find((c) => c.field === f)?.name ?? f;
      return { shard: this.#shard, ...listShardUsers(this.#db.sql, { table: spec.name, col }, { q: o.q, limit: Math.max(1, Math.min(LIST_DEPTH, Math.floor(o.limit) || 50)), after: o.after }) };
    }

    async adminSessions(userId: string) {
      const refused = this.#misrouted(ownerShard(userId), "adminSessions");
      if (refused) throw refused;
      return listSessions((await this.auth.$context).adapter as unknown as AdminAdapter, userId);
    }

    async adminRevoke(o: { userId: string; sessionId?: string }) {
      const refused = this.#misrouted(ownerShard(o.userId), "adminRevoke") ?? (o.sessionId === undefined ? null : this.#misrouted(ownerShard(o.sessionId), "adminRevoke"));
      if (refused) throw refused;
      const adapter = (await this.auth.$context).adapter as unknown as AdminAdapter;
      // Read before the delete (catalog §7.2, W22): the values the user's tokens may carry, for the runtime's derived
      // revoke targets. `org` only on one Auth DO: at N > 1 a user's memberships live on their organizations' shards.
      // `ember.claims` runs over the same session rows, as the token mint runs it (an override is derived as minted).
      // With a count of its own: in the user's line, whoever is signed out could keep it from being answered.
      const appClaims = appClaimsOf(config);
      const known = await revokeClaims(adapter, o.userId, { orgs: !layout && (this.options.plugins ?? []).some((p) => p.id === "organization"), ...(appClaims ? { appClaims } : {}) });
      return { ...(await revokeSessions(adapter, o)), ...(known ? { claims: known.claims, ...(known.partial.length ? { partial: known.partial } : {}) } : {}) };
    }

    #commands: ReturnType<typeof createCommandApplier> | null = null;
    /** N > 1 (#235, auth-commands.md §4.4): one command in the request scopes of this shard's router and directory. */
    #commandShards(): NonNullable<CommandApplierDeps["shards"]> {
      const [self, router, placement] = [this.#shard, this.#adapterRouter, this.#placement];
      if (typeof self !== "number" || !router || !placement) throw notRoutable("applyCommands reached an object that is no Auth shard");
      return {
        self,
        // A command that failed fails for what the router recorded, whatever a hook made of it (a refusal it swallowed). One
        // that did not is committed: only an after hook's own write to another shard may have failed.
        run: async (fn, flushMs) => {
          const out = await router.inRequest(() => this.#dir().inRequest([], fn, { deletes: flushMs }, true), { flow: "an Auth command", command: true });
          if ("error" in out) throw out.failure ?? out.error;
          return out.value;
        },
        carrying: placement.carrying,
        read: async (fn) => {
          const out = await router.inRequest(fn, { flow: "ctx.authAdmin" });
          if ("error" in out) throw out.failure ?? out.error;
          return out.value;
        },
        n: layout!.n,
        namedBy: router.namedBy,
        isDirOf: (kind, key) => this.#dir().isDirOf(kind, key),
      };
    }
    #applier(): ReturnType<typeof createCommandApplier> {
      return (this.#commands ??= createCommandApplier({
        sql: this.#db.sql,
        transaction: this.#db.transaction,
        context: () => this.auth.$context as unknown as Promise<CommandContext>,
        hooks: this.#databaseHooks,
        hiddenUserFields: hiddenUserFieldsOf(config),
        ember: (config as EmberAuthConfig).ember,
        ...(layout ? { shards: this.#commandShards() } : {}),
      }));
    }
    async applyCommands(source: string, batch: AuthCommandIn[]) {
      const commands = this.#applier();
      return bounded(() => commands.apply(source, batch));
    }
    async readRows(source: string, query: AuthReadIn) {
      const commands = this.#applier();
      return bounded(() => commands.read(source, query));
    }

    applyTenantCommands(source: string, batch: AuthCommandIn[]) {
      return this.applyCommands(source, batch);
    }

    async stats(): Promise<AuthStats> {
      const router = this.#adapterRouter;
      return { ...this.counters, migration: this.applied, ...(router ? { copyJoinFallbacks: router.stats().copyFallbacks } : {}) };
    }
  }

  let verifier: Verifier | null = null;
  const getVerifier = () => {
    if (verifier) return verifier;
    verifier = makeVerifier({
      project: settings.project,
      settings,
      config: staticSettings,
      env: getEnv(),
      stub: (q) => stubOf(getEnv(), lookupShard(q)),
      ...(layout ? { shards: { n: layout.n, stub: (k: number) => stubOf(getEnv(), k) } } : {}),
    });
    return verifier;
  };

  /**
   * Handle `<basePath>/*`: returns null for other paths. Password work for known endpoints happens
   * here, in the Worker, before the request reaches the DO.
   */
  /** `ember.refresh` mode `"worker"` (static settings): `/token` tries the Worker first (`refresh/worker-path.ts`). */
  // At N > 1 one path per Auth shard (#217 c4b, §7.2); at N = 1 the one path below, as before. Both take the internal
  // `testShards` flag's refresh knobs (`refreshKnobs`, above: tests only, none in production).
  const shardedPaths =
    layout && staticSettings.refresh
      ? shardedRefresh({ binding: bindingName, instance }, layout.n, {
          project: settings.project,
          basePath,
          settings: staticSettings.refresh,
          issuer: (env) => staticIssuer({ baseURL: settings.baseURL, env, config: staticSettings }),
          secret: (env) => secretOf(settings, env),
          stub: (env, k) => stubOf(env, k),
          ...refreshKnobs,
        })
      : null;
  const refreshPath = staticSettings.refresh && !layout
    ? sharedRefreshPath(
        { binding: bindingName, instance },
        {
          project: settings.project,
          basePath,
          settings: staticSettings.refresh,
          issuer: (env) => staticIssuer({ baseURL: settings.baseURL, env, config: staticSettings }),
          secret: (env) => secretOf(settings, env),
          stub: (env) => stubOf(env),
          ...refreshKnobs,
        },
      )
    : null;

  async function fetchHandler(request: Request, env: AuthEnv = getEnv(), gated = false, ctx?: WaitUntil, rateLimitChecked = false): Promise<Response | null> {
    const url = new URL(request.url);
    if (!isAuthPath(url.pathname, staticSettings)) return null;
    // Never a client's routing headers, on any path (§2.1, review A-1).
    request = withoutRoutingHeaders(request);
    // #358: a path Better Auth's `disabledPaths` lists goes to the Auth DO as is, where Better Auth answers its own 404
    // before anything else runs: no JWKS from the Worker's cache, no captcha, no password work (`/token` has no Worker
    // refresh path at all then: `refreshStaticOf`). Routed as any request (§2.1): Better Auth answers alike in every shard.
    const route = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) || "/" : url.pathname;
    if (isDisabledAuthPath(url.pathname, staticSettings)) {
      const shard = layout ? routeShard({ route, headers: request.headers, project: settings.project, n: layout.n, apiKeyHeader }) : 0;
      return noRouteRedirect(withoutInternalHeaders(await stubOf(env, shard).handle(request, undefined, layout ? { shard } : undefined)));
    }
    // The JWKS from the verifier's cache (rotation drops it), without a round trip to the DO. Public keys are never
    // behind the captcha (an endpoint list like "/**" would otherwise break every verifier), also when the cache
    // cannot answer and the DO serves them.
    const jwks = await jwksFromVerifier(request, route, getVerifier);
    if (jwks) return jwks;
    // Captcha next: a rejected request costs no password hash and never reaches the DO.
    const rejected = gate && !gated && !isJwksRequest(request, route) ? await gate(request, env) : null;
    if (rejected) return rejected;
    // #288: check Better Auth's limiter before scrypt unless rate limiting is statically off (`rateLimit.enabled: false`,
    // or `ember dev` without an explicit `enabled: true`).
    const earlyRateLimit = config.rateLimit?.enabled === true || (config.rateLimit?.enabled !== false && env[LOCAL_DEV_VAR] !== "1");
    // Auth shards (§3): the shard the route names, passed via `AuthHandleOptions` so that shard can check it (§2.1).
    if (routeHost) {
      const deliver = shardedPaths ? (req: Request, k: number, plan: PasswordPlan | undefined, routing: AuthRouteOptions) => shardedPaths.send(req, k, env, ctx, plan, routing) : undefined;
      return routedFetch(routeHost, request, route, env, (req, lookup, precheck) => preparePasswordPlan(req, route, countingHasher, lookup, rules, precheck), deliver, { early: earlyRateLimit, alreadyChecked: rateLimitChecked });
    }
    const stub = stubOf(env);
    // At N = 1 no answer names a home (`credentialHash` answers `{ home }` only on an Auth shard).
    const precheck = earlyRateLimit || rateLimitChecked ? precheckForStub(stub, rateLimitChecked) : undefined;
    const { request: forward, plan, response } = await preparePasswordPlan(request, route, countingHasher, (by) => stub.credentialHash(by) as Promise<string | null>, rules, precheck);
    if (response) return withoutInternalHeaders(response);
    if (refreshPath) return refreshPath.send(forward, env, ctx, plan);
    return withoutInternalHeaders(await stub.handle(forward, plan));
  }

  return {
    basePath,
    /** The `Auth` Durable Object class: export it from the Worker entry under the binding's class name. */
    Auth,
    fetch: async (request: Request, env?: AuthEnv, ctx?: WaitUntil, minted?: Minted) => {
      const response = await fetchHandler(request, env, false, ctx);
      tellMinted(request, response, basePath, staticSettings.prewarm, ctx, minted);
      return response;
    },
    fetchGated: (request: Request, env?: AuthEnv, ctx?: WaitUntil, rateLimitChecked?: boolean) => fetchHandler(request, env, true, ctx, rateLimitChecked),
    /** `EmberAuthHook.verify`: JWT → cookie-cache value → session token. */
    verify: (token: string, o?: VerifyOptions): Promise<Identity | null> => getVerifier().verify(token, o),
    renews: () => staticSettings.appClaims !== false,
    tokenTtl: () => staticSettings.tokenTtl ?? null,
    // (As `verify` asks at a renewal, verify-core.ts.)
    shardOf: (token: string, { sid }: { sid?: string }) => (layout ? lookupShard(sid ? { sessionId: sid } : { token }) : undefined),
    verifySensitive: (token: string) => getVerifier().verify(token, { sensitive: true }),
    verifyRequest: (request: Request, o?: VerifyOptions) => getVerifier().verifyRequest(request, o),
    verifyDetailed: (token: string, o?: VerifyOptions): Promise<VerifyResult | null> => getVerifier().verifyDetailed(token, o),
    verifyRequestDetailed: (request: Request, o?: VerifyOptions) => getVerifier().verifyRequestDetailed(request, o),
    /** Stub of the Auth DO (internal RPC), uncounted (see `EmberAuth.stub`). */
    stub: (env: AuthEnv = getEnv()) => rawStubOf(env),
    /** `AuthRpc.api`: a server-side call into Better Auth, from the Worker's own code. */
    api: async (endpoint: string, input?: AuthApiInput, env: AuthEnv = getEnv()): Promise<AuthApiResult> => {
      return stubOf(env, apiShardOf(input ?? {})).api(endpoint, input);
    },
    /**
     * `EmberAuthHook.rotateKeys`: new JWT signing key; the Worker's verifier drops its cached keys. `emergency` (§4.3):
     * the answer must confirm it (`confirmEmergency`), and says `embeddedJwksStale`: this cannot rewrite the Worker's
     * `EMBER_AUTH_JWKS`, so run `ember keys rotate --jwt --emergency` (which does) or redeploy.
     */
    rotateKeys: async (env: AuthEnv = getEnv(), o: { rotationId?: string; emergency?: boolean; shards?: boolean } = {}): Promise<RotatedKeys> => {
      checkRotateOptions(o);
      // N Auth shards (§7.3): every shard rotates, or the call fails naming the ones that did not.
      if (layout) {
        if (o.emergency === true && o.shards !== true) throw needsShardsOptIn();
        const id = o.rotationId === undefined ? {} : { rotationId: o.rotationId };
        const staticJwks = () => settings.jwks ?? parseJwksEnv(env.EMBER_AUTH_JWKS);
        return tierRotate(layout, (k) => stubOf(env, k).rotateJwks(o.emergency === true ? { emergency: true } : id), { emergency: o.emergency === true, shardOfKid: ownerShard, staticJwks }).finally(() => (verifier = null));
      }
      if (o.emergency === true) {
        const r = await stubOf(env).rotateJwks({ emergency: true });
        verifier = null;
        return confirmEmergency(r);
      }
      const jwks = await stubOf(env).rotateJwks(o.rotationId === undefined ? {} : { rotationId: o.rotationId });
      verifier = null;
      return jwks as unknown as RotatedKeys;
    },
    /** `EmberAuthHook.rotateKeysOnce`: `rotateKeys` with the id required, applied once (`AuthRpc.rotateJwksOnce`). */
    rotateKeysOnce: async (env: AuthEnv, rotationId: string) => {
      if (layout) return tierRotate(layout, (k) => stubOf(env, k).rotateJwksOnce(rotationId), { emergency: false, shardOfKid: ownerShard }).finally(() => (verifier = null));
      const jwks = await stubOf(env).rotateJwksOnce(rotationId);
      verifier = null;
      return jwks as unknown as RotatedKeys;
    },
    /** `EmberAuthHook.status`; at N > 1 every shard's (§9, `ShardedAuthStatus`), each call bounded, the missing ones listed. */
    status: async (env: AuthEnv = getEnv()): Promise<AuthKeyStatus> => (layout ? withStaticFingerprint(tierStatus(layout, (k) => stubOf(env, k).authStatus()), settings.jwks, () => parseJwksEnv(env.EMBER_AUTH_JWKS)) : stubOf(env).authStatus()),
    jwks: async (env: AuthEnv = getEnv()) => (layout ? tierJwks(layout, (k) => stubOf(env, k).getJwks(), ownerShard) : stubOf(env).getJwks()),
    verifier: getVerifier,
    workerStats: (): EmberAuthWorkerStats => ({
      ...workerStats,
      ...structuredClone(refreshPath?.stats ?? shardedPaths?.stats() ?? emptyRefreshStats()),
      ...(routeHost?.stats ? { shardPadFailures: routeHost.stats.padFailures } : {}),
    }),
    staticSettings,
    /**
     * `EmberAuthHook.appSync` (#217 c5c, §5.2): an app shard's calls to the Auth shards about profile sync, at N > 1 only.
     * A user's row and targets come from its home (its id's tag); the audit after a restore asks each of the N shards.
     */
    ...(layout ? { appSync: { ...appSyncHook(layout.n, stubOf, ownerShard), replicas: replicaFamilyHook(layout.n, stubOf, ownerShard, layout.deadline && (() => layout.deadline!("replicas"))) } } : {}),
    ...(sessionSub ? { sessionEvents: sessionEventsHook(layout?.n ?? 1, stubOf, ownerShard) } : {}),
    /** `EmberAuthHook.admin`: users and sessions for the dashboard (admin endpoints). */
    admin: {
      users: ((env: AuthEnv, q?: UserListQuery) => (layout ? tierUsers(layout, q ?? {}, (k, o) => stubOf(env, k).adminUsersPage(o)) : stubOf(env).adminUsers(q))) as EmberAuth["admin"]["users"],
      // §9: per-user admin actions route by the user id's tag; the shard checks it again (`#misrouted`).
      sessions: (env: AuthEnv, userId: string) => stubOf(env, ownerShard(userId)).adminSessions(userId),
      revoke: async (env: AuthEnv, o: { userId: string; sessionId?: string }) => {
        if (o.sessionId !== undefined && ownerShard(o.sessionId) !== ownerShard(o.userId)) throw notRoutable("adminRevoke: the session is not on its user's Auth shard");
        return stubOf(env, ownerShard(o.userId)).adminRevoke(o);
      },
    },
    /** `EmberAuthHook.commands` (#235): an app shard's alarm sends a pair's first rows to its Auth shard. */
    commands: {
      ...(layout ? { shards: layout.n, resolve: async (_env: AuthEnv, kind: string, key: string) => (await place(await placeKeyOf(), `${kind}:${key}`)) % layout.n } : {}),
      apply: (env: AuthEnv, target: number, source: string, batch: AuthCommandIn[]) => sendCommands(stubOf(env, target), source, batch),
      read: (env: AuthEnv, target: number, source: string, query: AuthReadIn) => stubOf(env, target).readRows(source, query),
    },
  };
}

export { doSqliteAdapter, sqlStorageExecutor } from "./adapter.ts";
export type { SqlExecutor, SqlValue } from "./adapter.ts";
// SSO / remote auth: also its own light entry, `@freecorps/ember-auth/remote` (no Better Auth in the bundle).
export { remoteAuth } from "./remote.ts";
export type { SsoSettings } from "./remote.ts";
export { createSessionCheck, DEFAULT_SESSION_LOOKUP_TIMEOUT_MS } from "./remote-session.ts";
export type { SessionLookupClaims, SessionLookupFn, SessionLookupSettings } from "./remote-session.ts";
export { SESSION_LOOKUP_SECRET_ENV, signSessionLookup, verifySessionLookupRequest } from "./session-lookup.ts";
export type { SessionLookupAnswer, SessionLookupQuery, SessionLookupVerdict } from "./session-lookup.ts";
export { classifyToken, createVerifier } from "./verify.ts";
export type { AuthVia, SessionInfo, SessionQuery, Verifier, VerifierConfig, VerifyOptions, VerifyResult } from "./verify.ts";
export { turnstileGate, TURNSTILE_SECRET_ENV } from "./turnstile.ts";
export type { TurnstileSettings } from "./turnstile.ts";
export { assertPasswordRules, CREDENTIAL_KEYS, defaultHasher, LocalHashError, PASSWORD_RULES, preparePasswordPlan } from "./password.ts";
export type { CredentialKey, CredentialLookup, PasswordPlan, PasswordRule } from "./password.ts";
export type { Identity } from "./types.ts";
