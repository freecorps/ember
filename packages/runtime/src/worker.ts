import { addressKey, admitsShard, claimShardOf, outsideIdentity, componentQueueName, type AnyRegisteredFunction, type QueryCache, composeApp, appCrons, isRuntimeFunction, flattenFunctions, type FunctionErrorKind, hookShard, matchRoute, MAX_HTTP_BODY_BYTES as SERVER_MAX_HTTP_BODY_BYTES, projectionApplyFunction, replicaApplyFunction, replicatedTablesOf, REPLICATED_SOURCE, resolveTriggers, schemaInService, uniqueCrons, type ComposedQueue, type InboundEmailMessage, type ShardAdmission, type UnavailableData, type WireError } from "@freecorps/ember-server";
import { isEmbedPage, withEmbedPolicy } from "./embed-policy.ts";
import { unverifiedJwtPayload, type ShardSpec } from "@freecorps/ember-values";
import { actionDispatch, ActionRunner, DO_RPC_CAP_ERROR, runHandler, type ShardApi } from "./actions.ts";
import type { AdminShardRpc } from "./admin-api.ts";
import { ADMIN_MODULE, adminDataFunctions } from "./admin-data.ts";
import { appEnv, blobGraceOf, compactFormatOf, indexBuildBudgetOf, indexEnv, isValidShardName, resolvedCrons, setEmberConfig, type ActionJobMessage, type EmberAuthVerifyOptions, type EmberConfig, type EmberEnv, type ReplicationSourceRpc } from "./config.ts";
import type { Identity } from "./engine-types.ts";
import { actionStorage, r2BucketOf, isR2Event, type FileRpc, type R2EventMessage, type StorageDeps } from "./files.ts";
import { deliverIndexBatch, isIndexMessage, type ExternalIndexRpc, type IndexMessage } from "./ai-indexes.ts";
import { readLimited, readLimitedText } from "./body.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";
import { labelOf, messageOf, reportFunctionError } from "./on-error.ts";
import { notForAdminHost } from "./admin-host.ts";
import { fitsInvocation, INVOCATION_MS } from "./killed-jobs.ts";
import { withOrigins } from "./origins.ts";
import { AdmissionLimited, organizations } from "./organizations.ts";
import { metricsEnabled, recordCall, recordPrewarmEvent } from "./metrics.ts";
import type { RestoreRpc } from "./restore.ts";
import { MAX_LEASE_BATCH, MAX_QUERY_BATCH, revokeMatchError, type ActionJobClaim, type ActionJobOutcome, type MutationOutcome, type QueryBatchItem, type RevokeMatch, type SettleAnswer, type ShardStatus } from "./shard.ts";
import { installOutsideCalls } from "./outside.ts";
import { installSingletonHook, singletonScope, singletonScopesReady } from "./singletons.ts";
import { isKnownShard, knownShardKinds } from "./shard-name.ts";
import { refusedSocket, takeOffer, upgradeOffer, withoutOffer } from "./upgrade.ts";
import { hasSystemBinding, shardStub, singletonStub } from "./stubs.ts";
import type { RestoreJournalRow } from "./system.ts";
import { heldBack, unreported } from "./token-checks.ts";
import { CRON_HEARTBEAT_MINUTES, cronWakeDue } from "./cron.ts";
import { BehindWait, callerVersion, codeVersionOf } from "./behind.ts";
import { installModuleEnv, moduleEnv } from "./module-env.ts";
import { parse, stringify } from "./wire.ts";
import { isUnmarkedFailure, READ_ONLY_CODES, refusedCommit } from "./turn-guard.ts";

// The module-level `env` of the app's `./_generated/server` reads this isolate's env (module-env.ts).
installModuleEnv();

/** An action job message's args: `argsJson` (wire text, int64 tagged) when set, else `args`. */
const jobArgs = (job: ActionJobMessage): unknown => (typeof job.argsJson === "string" ? parse(job.argsJson) : job.args) ?? {};

// Cold paths load on first use (`import()`): the admin endpoints, point-in-time restore, the storage routes and R2
// events. In the split Worker build (`ember deploy`/`ember dev`) each is a chunk of its own, so an isolate that only
// serves sync traffic never evaluates them (nor compiles them, under `new_module_registry`). Shared code (`r2BucketOf`,
// the Shard's own imports) stays in the main module.
const adminApi = () => import("./admin-api.ts");
const adminShard = () => import("./admin-shard.ts");
const restoreApi = () => import("./restore.ts");
const filesApi = () => import("./files.ts");
const rumApi = () => import("./rum.ts");

export interface EmberWorker {
  fetch(request: Request, env: EmberEnv, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: EmberEnv, ctx: ExecutionContext): Promise<void>;
  /**
   * Queue consumer: action jobs (`EMBER_ACTIONS`), R2 event notifications of the files bucket (object-create
   * confirms uploads, PLAN §7) and external-index deliveries (`EMBER_INDEXING`, PLAN §6). Messages are told apart
   * by shape, not by queue name: a queue partition (`…-act-<i>` / `…-idx-<i>`, queue-partitions.ts) is handled like
   * partition 0. Only component queues are matched by their exact name.
   */
  queue(batch: MessageBatch<ActionJobMessage | R2EventMessage | IndexMessage>, env: EmberEnv, ctx: ExecutionContext): Promise<void>;
  /**
   * Email Routing (`email()` handler): handed to the first installed component whose `email` hook matches the
   * recipient (contracts.md "Components", hooks); no match → rejected.
   */
  email(message: InboundEmailMessage, env: EmberEnv, ctx: ExecutionContext): Promise<void>;
  /**
   * Ends access now for an identity on `shard` (an app's session-end hook): its sockets are told `authExpired` (or
   * closed), and for `forMs` a token issued before now is refused there. `Shard.revokeSockets`; contracts.md "Auth".
   */
  revokeSockets(env: EmberEnv, shard: string, match: RevokeMatch, opts?: { forMs?: number; close?: boolean }): Promise<{ sockets: number }>;
  /** Whether `request` is under the runtime's `basePath` (always true without one): hand it to `fetch`. */
  handles(request: Request): boolean;
}

/**
 * Runs a Worker entry point in a fresh singleton-counting scope. On an isolate whose AsyncLocalStorage still loads
 * (`nodejs_als` without `nodejs_compat`: a dynamic import), the entry point waits for it first, so its counts are
 * never dropped (in workerd it has settled before the first event; this only makes that a guarantee).
 */
function scoped<R>(fn: () => Promise<R>): Promise<R> {
  const ready = singletonScopesReady();
  return ready ? ready.then(() => singletonScope(fn, true)) : singletonScope(fn, true);
}

/**
 * `url` without the mount `basePath`. A clone with its path set, never a URL parsed from the rest: a rest starting
 * with `//` would parse as another host. The `pathname` setter keeps `%` escapes as they are.
 */
export function unmount(url: URL, basePath: string): URL {
  const out = new URL(url);
  out.pathname = url.pathname.slice(basePath.length) || "/";
  return out;
}

/** `"/ember"` from `"ember"`, `"/ember/"` or `"/ember"`; undefined for none or `"/"`. Throws on anything else. */
export function normalizeBasePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const p = `/${path.trim().replace(/^\/+|\/+$/g, "")}`;
  if (p === "/") return undefined;
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(p)) throw new Error(`createEmberWorker: basePath must be a URL path like "/ember", got ${JSON.stringify(path)}`);
  return p;
}

/** `GET /api/_ember/status` response. */
export interface StatusResponse {
  ok: true;
  expectedVersion: string;
  /** Id of the Worker version that answered (`EMBER_VERSION`); each shard says its own. Absent without the binding. */
  codeVersion?: string;
  shards: ShardStatus[];
  /** The names asked for that were not opened: of a kind that the app does not declare, and not in the shard catalog. Absent when there is none. */
  unknown?: string[];
  /**
   * Restores of these shards journaled in the System DO and not completed yet (restore.ts), with their undo bookmark
   * and last error: one the Worker is finishing, or one waiting for a runtime that understands the restored tables
   * (`restore_still_ahead`).
   */
  restores: RestoreJournalRow[];
}

const json = (body: unknown, status = 200) =>
  new Response(stringify(body), { status, headers: { "content-type": "application/json" } });

const error = (status: number, code: string, message: string) => json({ ok: false, error: { code, message } }, status);

/** `Retry-After` (seconds) of a 503 the platform caused (`unavailable`, `auth_unavailable`; #424). */
export const PLATFORM_RETRY_AFTER_S = 1;

/**
 * The call a platform failure interrupted, as `onError` hears of it and the log names it (never the URL's query: it
 * may carry `?token=`). `silent`: no function ran (a socket's upgrade): logged, not told to `onError`.
 */
type PlatformCall = { fn: string; kind: FunctionErrorKind; shard: string | null; silent?: true };

/**
 * The platform, not the caller, failed a request (#424): the auth hook threw while checking its token
 * (`auth_unavailable`: the Auth DO's session lookup failed, so the token was neither found valid nor invalid), or a
 * Durable Object stub's RPC threw (`unavailable`: an overloaded, reset or unreachable object). Thrown by `verify` and
 * `rpc`, answered by `fetch`'s catch: 503 with `Retry-After`, told to `onError`. Never an application error: those
 * are outcomes of the RPC, answered as before.
 */
class PlatformFailure extends Error {
  constructor(
    readonly code: "unavailable" | "auth_unavailable" | "internal",
    readonly call: PlatformCall,
    readonly thrown: unknown,
  ) {
    super(`${code}: ${messageOf(thrown)}`);
    this.name = "PlatformFailure";
  }
}

/**
 * Whether what a Durable Object stub threw is worth retrying: Cloudflare marked it (`retryable` / `overloaded`), or it
 * is one that Cloudflare does not mark: a commit the transaction guard had refused (turn-guard.ts, #493), or its own
 * internal error.
 */
const retryableThrow = (e: unknown): boolean => {
  if (isUnmarkedFailure(e)) return true;
  const x = e as { retryable?: unknown; overloaded?: unknown } | null;
  return typeof x === "object" && x !== null && (x.retryable === true || x.overloaded === true);
};

/**
 * What an exception out of a Durable Object stub's RPC is: `unavailable` (503, retry) when the platform raised it (the
 * stub marked it retryable or overloaded, it is a refused commit or the platform's own internal error, or it did not come from the object's own code: no `remote`), `internal`
 * (500) when the object's own code threw it without such a mark (a bug or a deliberate refusal: retrying cannot help).
 */
const stubFailure = (e: unknown): "unavailable" | "internal" => (retryableThrow(e) || (e as { remote?: unknown } | null)?.remote !== true ? "unavailable" : "internal");

/** `f()`, or a `PlatformFailure` when the Durable Object stub's RPC throws (#424; `stubFailure` says which). */
async function rpc<T>(call: PlatformCall, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw new PlatformFailure(stubFailure(e), call, e);
  }
}

/** `Retry-After` of an outcome that says how long to wait (`UnavailableData`): whole seconds, at least 1. */
const retryAfterOf = (out: MutationOutcome) => String(Math.max(1, Math.ceil((((out as { error?: WireError }).error?.data as Partial<UnavailableData> | undefined)?.retryAfterMs ?? 0) / 1000)));

/** 503 `{ ok: false, error: { code, message } }` with `Retry-After`: the same call may be sent again (#424). */
function retryLater(code: string, message: string, status = 503, afterS = PLATFORM_RETRY_AFTER_S): Response {
  const res = error(status, code, message);
  res.headers.set("retry-after", String(afterS));
  res.headers.set("cache-control", "no-store");
  return res;
}

/** When a caller over `admitShard`'s limit may try again (a Rate Limiting binding counts by 10 or 60 seconds). */
const ADMISSION_RETRY_S = 10;

/** The address that a request comes from: Cloudflare's to write, on every request over the internet. */
const addressOf = (request: Request): string | null => request.headers.get("cf-connecting-ip");

/** A C0 control character or DEL: in no credential, and never written to a log line as is. */
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;

/** A request's path for a log line (`failed`), never its query; "?" for a URL that does not parse. */
function pathOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "?";
  }
}

function bearer(request: Request, url: URL): string | null {
  const h = request.headers.get("authorization");
  if (h?.toLowerCase().startsWith("bearer ")) return h.slice(7).trim() || null;
  return url.searchParams.get("token");
}

/**
 * The shard a `shard: { kind: "argName" }` function derives from its arguments: `<kind>:<value>` for a string, number,
 * bigint or boolean value, undefined without the argument (or without `fromArg`), null for any other value (an object,
 * an array: never coerced, the caller gets a 400). Only consulted when no shard is named (`?shard=`, `x-ember-shard`).
 */
function shardFromArg(spec: ShardSpec | undefined, args: Record<string, unknown>): string | undefined | null {
  if (spec?.fromArg === undefined) return undefined;
  const v = args[spec.fromArg];
  if (v === undefined) return undefined;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return `${spec.kind}:${String(v)}`;
  return null;
}
const badShardArg = (spec: ShardSpec) => error(400, "bad_shard", `argument ${spec.fromArg} names the shard: it must be a string or a number`);

/** Constant-time string comparison (admin token). */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const MAX_STATUS_SHARDS = 50;
/** Queue messages of one batch handled at once by `queue()`. */
const QUEUE_CONCURRENCY = 8;

/** A shard reached from this isolate this recently is taken as awake: no pre-warm (`prewarm` in the Worker). */
export const WARM_TTL_MS = 30_000;
const WARM_CACHE_MAX = 1024;
/** How long a pre-warm may hold the Worker's request open. */
const WAKE_MS = 10_000;
/** Bearer tokens look like this (JWT, session token, cookie cache value): anything else is not worth waking a shard for. */
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{8,8192}$/;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Whether verifying `token` likely goes over the network (so waking the shard meanwhile hides its boot): a
 * sensitive verify always asks the session store; a well-formed token that is not a JWT (a session token) is looked
 * up remotely. A JWT is checked locally against the cached JWKS. A malformed token wakes nothing.
 */
export function warmWorthIt(token: string, sensitive: boolean): boolean {
  if (!TOKEN_SHAPE.test(token)) return false;
  return sensitive || !JWT_SHAPE.test(token);
}
/** Secrets the reveal endpoint refuses besides EMBER_*: BETTER_AUTH_SECRET is the auth secret's legacy name (packages/auth). */
const NEVER_REVEALED = new Set(["BETTER_AUTH_SECRET"]);

/**
 * Build the Worker entry. Usage in the user's worker module:
 *
 *   export { Shard, System } from "@freecorps/ember-runtime";
 *   export default createEmberWorker({ schema, functions, crons });
 */
/**
 * The Shard DO's lease surface for action jobs: `claimActionJobs` / `settleActionJobs` (one RPC per shard and Queue
 * batch), and the one-job forms a shard instance of the runtime before them still has (mid-deploy).
 */
interface LeaseRpc {
  claimActionJob(shard: string, jobId: string): Promise<{ run: boolean }>;
  settleActionJob(shard: string, jobId: string, error: { code: string; message: string } | null): Promise<void>;
  claimActionJobs(shard: string, jobIds: string[], begins: true): Promise<ActionJobClaim[]>;
  beginActionJob(shard: string, jobId: string, leaseUntil: number): Promise<ActionJobClaim>;
  /** Nothing is answered by a shard of the runtime before #566. */
  settleActionJobs(shard: string, outcomes: ActionJobOutcome[]): Promise<SettleAnswer | undefined>;
}

/** A queued action job's run: a system one, as the job (`#<row>` names none: a shard's old row without an id). */
const jobRun = (job: ActionJobMessage) => ({ internal: true, system: true, ...(typeof job.jobId === "string" && !job.jobId.startsWith("#") ? { job: job.jobId } : {}) });

/**
 * One leased job on a shard of the runtime before the batch RPCs: claim, run, settle, as that runtime's consumer did.
 * A claim that fails retries the delivery; a settle that fails leaves the job to its lease (at least once). `owner`: a
 * new stub for each (`reportOutcomes`).
 */
async function legacyLeasedJob(
  owner: () => LeaseRpc,
  shard: string,
  msg: { ack(): void; retry(): void },
  job: ActionJobMessage,
  run: (job: ActionJobMessage) => Promise<{ code: string; message: string } | null>,
): Promise<void> {
  let claim: { run: boolean };
  try {
    claim = await owner().claimActionJob(shard, job.jobId);
  } catch (e) {
    console.error(`ember: could not claim action job ${job.jobId} (${job.fn}) on ${shard}: ${(e as Error).message}`);
    msg.retry();
    return;
  }
  if (!claim.run) {
    msg.ack(); // cancelled, already run by the shard, or claimed by another delivery
    return;
  }
  let error: { code: string; message: string } | null;
  try {
    error = await run(job);
  } catch (e) {
    error = { code: "internal", message: (e as Error)?.message ?? String(e) };
  }
  if (error) console.error(`ember: action job ${job.jobId} (${job.fn}) failed: ${error.code}: ${error.message}`);
  try {
    await owner().settleActionJob(shard, job.jobId, error);
  } catch (e) {
    console.error(`ember: could not report action job ${job.jobId} (${job.fn}): ${(e as Error).message}`);
  }
  msg.ack();
}

/** A shard instance of the runtime before the batch RPCs (mid-deploy) has no `name`: the error names the method. */
const missingRpc = (e: unknown, name: string) => new RegExp(name).test(String((e as Error | null)?.message ?? ""));

/**
 * The longest a settled outcome waits for the rest of its shard's jobs of the batch before it is reported on its own
 * (one slow action does not hold the others' rows `claimed` for its whole run).
 */
export const SETTLE_MAX_WAIT_MS = 5_000;

/**
 * When a claimed job's lease ends, as the consumer can tell: the shard's `leaseUntil` (its clock), kept within the
 * claim's round trip (`sentAt + leaseMs` .. `receivedAt + leaseMs`: the lease was granted in between), so neither the
 * claim's own latency nor a skewed clock moves it by more than that round trip. Without `leaseUntil` (a shard of the
 * runtime before it), from when the claim was sent: the earliest the lease can have started.
 */
export function leaseDeadline(c: { leaseMs: number; leaseUntil?: number | undefined }, sentAt: number, receivedAt: number): number {
  const lo = sentAt + c.leaseMs;
  if (typeof c.leaseUntil !== "number" || !Number.isFinite(c.leaseUntil)) return lo;
  return Math.min(Math.max(c.leaseUntil, lo), receivedAt + c.leaseMs);
}

/** The waits before each further try of a report that failed (±25 %), each on a new stub (#566). */
export const SETTLE_TRY_WAITS_MS: readonly number[] = [250, 1_000, 3_000];
/** No further try starts this long after its batch. */
const SETTLE_TRIES_UNTIL_MS = INVOCATION_MS - 60_000;

/** One claimed job's outcome on its way to its shard. `until`: when its lease ends, given only if the shard checks the claim. */
type Settling = { o: ActionJobOutcome; fn: string; msg: { ack(): void }; until?: number | undefined };
const jobsText = (items: readonly Settling[]) => items.map((i) => `${i.o.jobId} (${i.fn})`).join(", ");

/**
 * Whether sending a report again may help: not when the shard itself refused it (`EmberError`: read-only, half-saved),
 * nor once this invocation's Durable Object calls are spent.
 */
const reportAgain = (e: unknown) => (e as { name?: unknown } | null)?.name !== "EmberError" && !messageOf(e).includes(DO_RPC_CAP_ERROR);

/**
 * Reports outcomes to their shard, each try on a new stub: one whose object was killed fails every later call, though the
 * shard runs again (#566). A report that failed may have arrived, so it is sent again only for the jobs whose shard
 * checks the claim (`until`), while their lease lasts and `mayTry` allows it; of an answered one, only those that the
 * shard could not write (`failed`). An overloaded shard gets only the last try. Never throws: a job left unreported runs again when its lease runs out (at least once).
 */
async function reportOutcomes(owner: () => LeaseRpc, shard: string, items: Settling[], mayTry: (at: number) => boolean): Promise<void> {
  const say = (l: readonly Settling[], why: string) => console.error(`ember: could not report ${l.length} action job(s) on ${shard} (${jobsText(l)}): ${why}`);
  for (let tried = 0; ; ) {
    let thrown: unknown;
    try {
      const r = await owner().settleActionJobs(shard, items.map((i) => i.o));
      const stale = items.filter((i) => r?.stale.includes(i.o.jobId));
      if (stale.length) console.warn(`ember: ${stale.length} action job outcome(s) not taken by ${shard}: the claim is over (its lease ran out${tried ? ", or an earlier try of this report arrived" : ""}): ${jobsText(stale)}`);
      const why = new Map(r?.failed?.map((f) => [f.jobId, f]));
      if (!why.size) return;
      const refused = items.filter((i) => why.get(i.o.jobId)?.final);
      if (refused.length) say(refused, why.get(refused[0]!.o.jobId)!.message);
      items = items.filter((i) => why.has(i.o.jobId) && !refused.includes(i));
      if (!items.length) return;
      thrown = new Error(why.get(items[0]!.o.jobId)!.message);
    } catch (e) {
      thrown = e;
    }
    if (!tried && missingRpc(thrown, "settleActionJobs")) {
      // A shard of the runtime before it: one RPC each, every one tried (one refused does not leave the others
      // unreported). A released job stays `claimed` there (its lease brings it back).
      const each = await Promise.allSettled(items.map(({ o }) => ("error" in o ? owner().settleActionJob(shard, o.jobId, o.error) : undefined)));
      each.forEach((r, k) => {
        if (r.status === "rejected") console.error(`ember: could not report action job ${items[k]!.o.jobId} on ${shard}: ${messageOf(r.reason)}`);
      });
      return;
    }
    const waits = SETTLE_TRY_WAITS_MS.slice(tried, (thrown as { overloaded?: unknown } | null)?.overloaded === true ? undefined : tried + 1);
    const wait = waits.reduce((a, b) => a + b, 0) * (0.75 + Math.random() / 2);
    const at = Date.now() + wait;
    const again = waits.length && reportAgain(thrown) && mayTry(at) ? items.filter((i) => i.until !== undefined && at < i.until) : [];
    const left = items.filter((i) => !again.includes(i));
    if (left.length) say(left, messageOf(thrown));
    if (!again.length) return;
    items = again;
    tried += waits.length;
    await new Promise((r) => setTimeout(r, wait));
  }
}

/**
 * The outcomes of one shard's claimed jobs of a Queue batch, reported together: one `settleActionJobs` once all
 * `count` ran, or the ones waiting when the first of them has waited `SETTLE_MAX_WAIT_MS`, or sooner when an outcome
 * waiting must reach the shard before its lease ends (`reportBy`: a quarter of the lease before it; an outcome
 * without one goes at once). Each message is acked once its outcome was sent, reported or not (as with one job: an
 * unreported job runs again when its lease runs out, at least once). The reports, with their further tries, go into
 * `settles`, which the batch awaits at its end (`flush` sends what is left): no job waits for them.
 */
function settleGroup(report: (items: Settling[]) => Promise<void>, count: number, settles: Promise<void>[]) {
  let remaining = count;
  let pending: Settling[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushAt = Infinity;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    flushAt = Infinity;
    const items = pending;
    pending = [];
    if (!items.length) return;
    settles.push(
      report(items).then(() => {
        for (const i of items) i.msg.ack();
      }),
    );
  };
  return {
    flush,
    done(item: Settling, reportBy?: number) {
      const now = Date.now();
      pending.push(item);
      remaining--;
      const at = Math.min(flushAt, pending.length === 1 ? now + SETTLE_MAX_WAIT_MS : Infinity, reportBy ?? now);
      if (remaining === 0 || at <= now) return flush();
      if (at < flushAt) {
        if (timer) clearTimeout(timer);
        flushAt = at;
        timer = setTimeout(flush, at - now);
      }
    },
  };
}

export function createEmberWorker(input: EmberConfig): EmberWorker {
  // Components (PLAN §12): one composed schema + function map; the Shard, System and actions only see this.
  const composed = composeApp({ schema: input.schema, functions: input.functions, app: input.app ?? null, http: input.http ?? null });
  const reserved = Object.keys(composed.functions).find(isRuntimeFunction);
  if (reserved !== undefined) throw new Error(`createEmberWorker: ${reserved}: the module name ${ADMIN_MODULE} is reserved for Ember's own functions`);
  // Replica tables (`auth:member`, ...): in every shard's schema, written only by `_ember:replicaApply`.
  const schema = schemaInService(composed.schema, { replicas: input.replicas?.tables, projections: input.app?.projections });
  // Checked here, not first at a shard's boot: triggers only on the app's own tables (replica tables included: the
  // applier's writes fire them).
  if (input.triggers !== undefined) resolveTriggers(schema.manifest, input.triggers);
  // The app's (`appCrons` refuses one that names a function of the runtime), and those of its components.
  const crons = uniqueCrons([...appCrons(input.crons), ...composed.crons]);
  // Also checked here, not first at a shard's boot: a bad value, or the config and the app disagreeing.
  compactFormatOf(input);
  indexBuildBudgetOf(input);
  blobGraceOf(input, moduleEnv());
  const basePath = normalizeBasePath(input.basePath);
  const { basePath: _given, ...rest } = input;
  // `.replicated()` tables (replicated.ts): global:main is their source; the admin endpoints reach it like the others.
  const replicas: EmberConfig["replicas"] = replicatedTablesOf(schema.manifest).length
    ? {
        tables: input.replicas?.tables ?? [],
        sources: { ...input.replicas?.sources, [REPLICATED_SOURCE]: (env: EmberEnv) => singletonStub(env, "global", schema.manifest) as unknown as ReplicationSourceRpc },
      }
    : input.replicas;
  const config: EmberConfig = {
    ...rest,
    // Normalized, or absent: `"/"` means none, everywhere (the Worker's routing and the Shard's file URLs).
    ...(basePath ? { basePath } : {}),
    schema,
    ...(replicas ? { replicas } : {}),
    // `_ember`: the dashboard's data functions (admin-data.ts), internal, called only through the admin endpoints,
    // and the replication applier (called by the replication sources).
    functions: { ...composed.functions, [ADMIN_MODULE]: { ...adminDataFunctions(() => schema.manifest), replicaApply: replicaApplyFunction(() => schema.manifest), projectionApply: projectionApplyFunction(() => input.app?.projections ?? []) } },
    routes: composed.routes,
    // Crons declared by components run next to the app's (System DO, one Cron Trigger).
    ...(composed.crons.length ? { crons } : {}),
    componentQueues: composed.queues,
    emailHooks: composed.email,
    dashboards: composed.dashboards,
    jobFailed: composed.jobFailed,
  };
  setEmberConfig(config);
  installSingletonHook();
  const kinds = knownShardKinds(config.schema.manifest);
  const manifest = config.schema.manifest;

  const checkShard = (shard: unknown): string | null => {
    return typeof shard === "string" && isValidShardName(shard) && isKnownShard(kinds, shard) ? shard : null;
  };

  const stub = (env: EmberEnv, shard: string) => shardStub(env, manifest, shard);
  const actions = (env: EmberEnv) => new ActionRunner(config, env, (shard) => stub(env, shard) as unknown as ShardApi);
  installOutsideCalls(actions);
  /** An admin run as an identity obeys the shard's refusal, as `POST /api/action` does: no app code runs on a refused shard. */
  const runAdminAction = async (env: EmberEnv, fn: string, args: unknown, shard: string, identity: Identity | null) => {
    if (identity) {
      const refused = await (stub(env, shard) as unknown as { checkIdentity(shard: string, identity: Identity): Promise<{ code: string; message: string } | null> }).checkIdentity(shard, identity);
      if (refused) return { ok: false as const, error: refused };
    }
    return actions(env).run(fn, args, shard, identity, { internal: true, asJson: true });
  };
  const storageDeps = (env: EmberEnv): StorageDeps => ({ env, checkShard, rpc: (shard) => stub(env, shard) as unknown as FileRpc, signedTickets: !!config.app?.admitShard, ...(basePath ? { basePath } : {}) });
  /** Whether `pathname` is under the mount point (always, without one). */
  const mounted = (pathname: string) => !basePath || pathname === basePath || pathname.startsWith(`${basePath}/`);

  /**
   * undefined = no token; null = invalid token (or, with `sensitive`, a session that is gone). `ctx`: the request's,
   * whose `waitUntil` keeps the hook's background work (the JWKS refresh after its TTL) alive past the response.
   * A hook that throws could not check the token (the Auth DO's session lookup failed): never taken as invalid, it
   * throws `PlatformFailure` `auth_unavailable` for `call` (#424), so the request fails closed with a 503, not a 401.
   * `client`: the address to count the token under (`addressOf`), so the hook may hold it back: a 429 (#674).
   */
  const verify = async (client: string | null, token: string | null, sensitive: boolean, ctx: ExecutionContext, call: PlatformCall): Promise<Identity | null | undefined> => {
    if (!token) return undefined;
    if (!config.auth) return null;
    // A control character (a newline or NUL in `?token=`; no header carries one) is in no credential: invalid, before
    // any hook, so a caller's malformed token is a 401, never a lookup that throws (503 + `onError`; #424).
    if (CONTROL_CHAR.test(token)) return null;
    const opts: EmberAuthVerifyOptions = sensitive ? { sensitive: true } : {};
    if (typeof ctx?.waitUntil === "function") opts.waitUntil = (p) => ctx.waitUntil(p);
    if (client) opts.client = client;
    try {
      const identity = (await config.auth.verify(token, opts)) ?? null;
      return identity && outsideIdentity(identity);
    } catch (e) {
      throw new PlatformFailure("auth_unavailable", call, e);
    }
  };

  /**
   * What `fetch` answers for an exception that reached it. A `PlatformFailure` (#424): 503 with `Retry-After`,
   * `auth_unavailable` or `unavailable`, or 500 `internal` for a stub's permanent failure (`stubFailure`), told to
   * `onError` with the platform's message and stack (the caller gets a fixed message). Anything else escaped by
   * mistake (defence in depth: never Cloudflare's bare 1101): 503 `unavailable` when it is worth retrying
   * (`retryableThrow`), else 500 `internal`; told to `onError` as the request's (`kind: "http"`). The log names the call (method
   * and path, the shard), never the URL's query.
   */
  const failed = (request: Request, env: EmberEnv, ctx: ExecutionContext, e: unknown): Response => {
    const known = e instanceof PlatformFailure ? e : null;
    const thrown = known ? known.thrown : e;
    const code = known?.code ?? (retryableThrow(e) ? "unavailable" : "internal");
    // The hook holds this client's tokens back for now (#674): no failure, and as many as the client sends, so neither logged nor told to `onError`.
    const held = code === "auth_unavailable" ? heldBack(thrown) : null;
    if (held !== null) return retryLater(code, `too many session tokens from this address were refused: retry in ${held} s`, 429, held);
    if (code === "auth_unavailable" && unreported(thrown)) return retryLater(code, "the session could not be checked: retry");
    const { silent, ...call }: PlatformCall = known ? known.call : { fn: `${labelOf(request.method, 16)} ${labelOf(pathOf(request))}`, kind: "http", shard: null };
    // Names a request chose (the function, the shard) escaped and bounded, as `reportFunctionError` reports them.
    console.error(`ember: ${call.kind} ${labelOf(call.fn)}${call.shard ? ` on ${labelOf(call.shard)}` : ""}: ${code}: ${labelOf(messageOf(thrown), 300)}`);
    const report = silent ? undefined : reportFunctionError(config.app?.onError, env, { ...call, error: { code, message: messageOf(thrown) }, thrown });
    if (report && typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
    if (code === "internal") return error(500, code, "internal error");
    if (code === "auth_unavailable") return retryLater(code, "the session could not be checked: retry");
    const where = call.shard ?? "the shard";
    // Over HTTP a mutation carries no id the shard deduplicates: one that failed on the way may have committed. The
    // reset fails every pending call, one whose own transaction was saved in an earlier turn included.
    const refused = refusedCommit(messageOf(thrown));
    if (refused) return retryLater(code, call.kind === "mutation" ? `${where} ${refused}; this mutation may have run if it had finished before: retry` : `${where} ${refused}: retry`);
    return retryLater(code, call.kind === "mutation" ? `${where} did not answer; the mutation may have run: retry` : `${where} could not be reached: retry`);
  };
  const componentQueueFor = (name: string, env: EmberEnv): ComposedQueue | undefined => {
    if (!config.componentQueues?.length) return undefined;
    const project = typeof env.EMBER_PROJECT === "string" ? env.EMBER_PROJECT : "";
    const envName = typeof env.EMBER_ENV === "string" ? env.EMBER_ENV : "";
    return config.componentQueues.find((q) => componentQueueName(project, envName, q.queue) === name);
  };

  const admit = config.app?.admitShard;
  const organizationsOf = organizations(config.auth?.commands);
  /** Whether the app keeps this caller from the shard (`defineApp({ admitShard })`): asked before the shard is reached, which makes it. */
  const keptOut = async (by: { request: Request; env: EmberEnv; ctx: ExecutionContext }, identity: Identity | null | undefined, shard: string, via: ShardAdmission["via"], call: PlatformCall): Promise<{ code: "shard_refused" | "shard_rate_limited"; message: string } | null> => {
    if (!admit) return null;
    const { request, env, ctx } = by;
    try {
      const organizationExists = organizationsOf({ env, ctx, origin: new URL(request.url).origin });
      if (await admitsShard(admit, identity ?? null, { shard, via, env: appEnv(env) as ShardAdmission["env"], ip: addressOf(request), ipKey: addressKey(addressOf(request)), organizationExists })) return null;
    } catch (e) {
      if (e instanceof AdmissionLimited) return { code: "shard_rate_limited", message: `too many shards that are not known here were asked for: retry in ${ADMISSION_RETRY_S} s` };
      // (Of a socket's upgrade too, which is `silent` otherwise: it is the app's function that failed.)
      const { silent: _, ...told } = call;
      throw new PlatformFailure("unavailable", told, e);
    }
    return { code: "shard_refused", message: `the app does not let this caller reach ${shard} (defineApp({ admitShard }))` };
  };
  const refusal = async (...a: Parameters<typeof keptOut>): Promise<Response | null> => {
    const no = await keptOut(...a);
    if (no?.code === "shard_rate_limited") return retryLater(no.code, no.message, 429, ADMISSION_RETRY_S);
    return no && error(403, no.code, no.message);
  };

  /**
   * Pre-warm a shard while the token is verified, only when that pays: the verify goes over the network (a
   * `sensitive` call, or a token that is not a JWT: a session token is looked up in the Auth DO) and the shard was not
   * reached from this isolate in the last `WARM_TTL_MS` (it is awake then). A JWT verifies locally in under a
   * millisecond, so warming would only bill a second DO request (and wake a shard for a token about to be refused).
   */
  const contacted = new Map<string, number>();
  const prewarm = (env: EmberEnv, ctx: ExecutionContext, shard: string, tok: string | null, sensitive: boolean) => {
    // With `admitShard`, nobody reaches a shard before the app has said so.
    if (admit || !tok || !config.auth || !warmWorthIt(tok, sensitive)) return;
    const now = Date.now();
    const at = contacted.get(shard);
    if (at !== undefined && now - at < WARM_TTL_MS) return;
    if (contacted.size >= WARM_CACHE_MAX) contacted.clear();
    contacted.set(shard, now);
    // Whoever sent the token chose the shard's name: a wake that fails leaves it nowhere.
    ctx.waitUntil(stub(env, shard).warm(shard).catch(() => undefined));
  };
  /** Wakes the shard of a JWT handed out. Never throws and never waits past `WAKE_MS`: a wake that failed or hangs is counted (`recordPrewarmEvent`). */
  const wake = async (env: EmberEnv, shard: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<"timeout">((ok) => (timer = setTimeout(() => ok("timeout"), WAKE_MS)));
      if ((await Promise.race([stub(env, shard).warm(shard), late])) === "timeout") recordPrewarmEvent(env, shard, "timeout");
    } catch {
      recordPrewarmEvent(env, shard, "failed");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  /** The kinds a shard of this app can have: the schema's or, when it declares none, those its functions name. */
  let ownKinds: ReadonlySet<string> | null = null;
  const unknownKinds = new Set<string>();
  /**
   * #243: an auth answer hands out a JWT with these claims, so the tenant's shard is woken before the client asks for it:
   * `kinds` (`ember.prewarm`) says which. The claims are those of the token in the answer, read and not verified. `global` is not among them (D16).
   */
  const mintedFor = (env: EmberEnv, ctx: ExecutionContext) => (claims: Record<string, unknown>, wanted: Readonly<Record<string, string>>): void => {
    ownKinds ??= kinds ?? new Set([...(fns ??= flattenFunctions(config.functions)).values()].flatMap((f) => ("shard" in f && f.shard ? [f.shard.kind] : [])));
    for (const [kind, claim] of Object.entries(wanted)) {
      if (kind === "global") continue;
      if (!ownKinds.has(kind)) {
        // The default (`org`) in an app without organizations' shards is no mistake; a kind of its own is.
        if (kind !== "org" && !unknownKinds.has(kind)) console.error(`ember: ember.prewarm names the shard kind ${labelOf(kind)}, which this app does not have`);
        unknownKinds.add(kind);
        continue;
      }
      const shard = checkShard(claimShardOf({ kind, fromClaim: claim }, { subject: "", claims }));
      if (!shard) continue;
      const at = contacted.get(shard);
      if (at !== undefined && Date.now() - at < WARM_TTL_MS) continue;
      reached(shard);
      ctx.waitUntil(wake(env, shard));
    }
  };
  /** The shard was just reached (a call, a socket): no pre-warm for a while. */
  const reached = (shard: string) => {
    if (contacted.size >= WARM_CACHE_MAX && !contacted.has(shard)) contacted.clear();
    contacted.set(shard, Date.now());
  };

  let fns: ReturnType<typeof flattenFunctions> | null = null;
  /** `sensitive: true` mutations/actions verify against the Auth DO (PLAN §9: revocation is immediate). */
  const isSensitive = (fn: string) => {
    fns ??= flattenFunctions(config.functions);
    const f = fns.get(fn);
    return !!f && f.type !== "httpAction" && f.sensitive === true;
  };

  /** Whether a client may call `fn` as a `kind` in this Worker's version of the app. */
  const callable = (fn: string, kind: "query" | "mutation") => {
    const f = (fns ??= flattenFunctions(config.functions)).get(fn);
    return !!f && f.type === kind && f.visibility === "public" && !fn.startsWith("@");
  };
  /** An answer of a shard on another version of the app (behind.ts) for a function that this version does not have either: it is not there. */
  const settledBehind = (fn: string, kind: "query" | "mutation", out: MutationOutcome): MutationOutcome => {
    if (!out.behind || callable(fn, kind)) return out;
    const { behind: _b, ...rest } = out;
    return { ...rest, ok: false, error: { code: "FunctionNotFound", message: `Function ${fn} not found` } };
  };
  /**
   * A client's call, asked again while its shard runs another version of the app, without the function (behind.ts). Null: the token of
   * `identity`, which was checked before, ended meanwhile, and nothing ran (401).
   */
  const ask = (fn: string, kind: "query" | "mutation", identity: Identity | null | undefined, call: () => Promise<MutationOutcome>): Promise<MutationOutcome | null> => {
    let asked = false;
    return new BehindWait().ask(async () => {
      if (asked && identity?.exp !== undefined && identity.exp * 1000 <= Date.now()) return null;
      asked = true;
      return settledBehind(fn, kind, await call());
    }, (o) => o?.behind === true);
  };

  /**
   * `POST /api/query/batch` with `{shard, queries: [{fn, args, resume?, warm?}]}` (at most `MAX_QUERY_BATCH`, the body
   * at most `MAX_QUERY_BATCH_BYTES`): the queries of one shard in one request and one `Shard.queryBatch` RPC (the
   * client's `httpFirst` of a turn). One bearer token, verified once, as `POST /api/query` verifies it (invalid: 401
   * for the whole request; nothing runs); every query then gets exactly the checks a `POST /api/query` gets in the
   * shard (public function, revocation, `authorize`, args), with its own outcome in `results` (same order): one
   * failing query never fails the others. The shard is named, never derived from a `fromAuth` claim (a query routed
   * by claim refuses a shard that is not its caller's, `WrongShard`).
   */
  const queryBatch = async (request: Request, url: URL, env: EmberEnv, ctx: ExecutionContext): Promise<Response> => {
    if (request.method !== "POST") return error(405, "method_not_allowed", "use POST");
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MAX_QUERY_BATCH_BYTES) return error(413, "too_large", `a query batch is at most ${MAX_QUERY_BATCH_BYTES} bytes`);
    let body: Record<string, unknown>;
    try {
      // The header may be missing (a streamed body): the limit is enforced on the bytes while reading too.
      const bytes = await readLimited(request.body, MAX_QUERY_BATCH_BYTES);
      if (!bytes) return error(413, "too_large", `a query batch is at most ${MAX_QUERY_BATCH_BYTES} bytes`);
      const b = parse(new TextDecoder().decode(bytes));
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
      body = b as Record<string, unknown>;
    } catch {
      return error(400, "bad_request", "body must be a JSON object {shard, queries: [{fn, args}]}");
    }
    const shard = checkShard(body.shard ?? url.searchParams.get("shard"));
    if (!shard) return error(400, "bad_shard", "shard must be <kind>:<key>");
    const list = body.queries;
    if (!Array.isArray(list) || !list.length) return error(400, "bad_request", "queries must be a non-empty array");
    if (list.length > MAX_QUERY_BATCH) return error(413, "too_large", `at most ${MAX_QUERY_BATCH} queries per batch`);
    const items: QueryBatchItem[] = [];
    for (const q of list as unknown[]) {
      const { fn, args = {}, resume, warm } = (q && typeof q === "object" && !Array.isArray(q) ? q : {}) as Record<string, unknown>;
      if (typeof fn !== "string" || !fn) return error(400, "bad_request", "every query needs fn: string");
      if (typeof args !== "object" || args === null || Array.isArray(args)) return error(400, "bad_request", "args must be an object");
      items.push({ fn, args, ...(resumeOf(resume) ?? {}), ...(warm === true ? { warm: true } : {}) });
    }
    const tok = bearer(request, url);
    const s = stub(env, shard);
    prewarm(env, ctx, shard, tok, false);
    // One report for the request: its functions, as one label (escaped and bounded where it is logged or reported).
    const call: PlatformCall = { fn: [...new Set(items.map((i) => i.fn))].join(", "), kind: "query", shard };
    // Queries are never `sensitive` (as in `POST /api/query`).
    const identity = await verify(addressOf(request), tok, false, ctx, call);
    if (identity === null) return error(401, "unauthenticated", "invalid token");
    const no = await refusal({ request, env, ctx }, identity, shard, "http", call);
    if (no) return no;
    reached(shard);
    const t0 = performance.now();
    let outs: MutationOutcome[];
    try {
      const { codeVersion } = callerVersion(env);
      outs = await (s as unknown as { queryBatch(shard: string, items: QueryBatchItem[], identity: Identity | null, codeVersion?: string): Promise<MutationOutcome[]> }).queryBatch(shard, items, identity ?? null, codeVersion);
      // (One that the shard's version of the app lacks is not asked for again here, as `ask` does: the others would wait for it.)
      outs = outs.map((o, i) => settledBehind(items[i]!.fn, "query", o));
    } catch (e) {
      // A shard instance of the runtime before this endpoint (mid-deploy) has no `queryBatch`: one RPC per query.
      if (!/queryBatch/.test(String((e as Error | null)?.message ?? ""))) throw new PlatformFailure(stubFailure(e), call, e);
      // Every query is sent, and settles, before the request answers: with `Promise.all` it answered at the first
      // failure, while the other queries had not all been sent, or still ran on the shard.
      outs = await rpc(call, async () => {
        const all = await Promise.allSettled(items.map(({ fn, args, ...o }) => s.query(shard, fn, args, identity ?? null, false, { caller: true, ...o })));
        const lost = all.find((r) => r.status === "rejected");
        if (lost) throw lost.reason;
        return all.map((r) => (r as PromiseFulfilledResult<MutationOutcome>).value);
      });
    }
    // One RPC for all: each point gets its share of the wall time.
    const ms = (performance.now() - t0) / items.length;
    const results = outs.map((out, i) => {
      recordCall(env, "query", items[i]!.fn, shard, out, ms);
      const { metrics: _m, behind: _b, ...reply } = out;
      return reply;
    });
    return json({ ok: true, results });
  };

  /** Edge copies being refreshed from this isolate (a stale hit starts one refresh per key, not one per hit). */
  const refreshing = new Set<string>();
  /** Cache-key version when `EMBER_VERSION` is absent: this isolate's (made on first use: no random at startup). */
  let isolateVersion: string | undefined;

  /**
   * `GET /api/query/<module:fn>?args=<JSON>&shard=<shard>` (contracts.md "Cacheable HTTP queries"): only for public
   * queries declared with `cache: { maxAge, swr? }` (any other function: 405, as before). `args`: the arguments as
   * wire JSON (int64/bytes tagged), URL-encoded; absent = `{}`. The shard as in `POST /api/query/<fn>`.
   *
   * Anonymous calls (no bearer token, no session cookie) get `Cache-Control: public, max-age, stale-while-revalidate`
   * and go through `caches.default`: the key is the function, the shard, the canonical args (keys sorted) and the
   * Worker version (`EMBER_VERSION.id`, else a key of the isolate), so a deploy starts from an empty cache. A copy
   * younger than `maxAge` answers without waking the shard; one younger than `maxAge + swr` answers stale while one
   * refresh runs in the background (`waitUntil`). Only `ok: true` answers are stored. Signed-in calls are never cached
   * (`Cache-Control: private, no-store`) and run exactly as `POST /api/query/<fn>` does.
   */
  const getQuery = async (request: Request, url: URL, env: EmberEnv, ctx: ExecutionContext, rawFn: string): Promise<Response> => {
    let fnName: string;
    try {
      fnName = decodeURIComponent(rawFn);
    } catch {
      return error(400, "bad_request", "malformed percent-encoding in the function name");
    }
    fns ??= flattenFunctions(config.functions);
    const f = fns.get(fnName) as AnyRegisteredFunction | undefined;
    const cache = f && f.type === "query" && f.visibility === "public" ? f.cache : undefined;
    // Not revealing whether the function exists: the same answer as any GET before this route.
    if (!cache) return error(405, "method_not_allowed", "use POST (GET is only for queries declared with cache)");
    const raw = url.searchParams.get("args");
    if (raw !== null && raw.length > MAX_GET_ARGS_CHARS) return error(414, "too_large", `args in the URL are at most ${MAX_GET_ARGS_CHARS} characters: use POST`);
    let args: unknown = {};
    try {
      if (raw !== null && raw !== "") args = parse(raw);
    } catch {
      return error(400, "bad_request", "args must be URL-encoded JSON (an object)");
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) return error(400, "bad_request", "args must be an object");
    const spec = f!.shard;
    // A named shard first; the argument only without one (and never coerced from an object).
    const named = url.searchParams.get("shard") ?? request.headers.get("x-ember-shard");
    const routed = named === null ? shardFromArg(spec, args as Record<string, unknown>) : undefined;
    if (routed === null) return badShardArg(spec!);
    const shard = checkShard(named ?? routed ?? "global:main");
    if (!shard) return error(400, "bad_shard", "shard must be <kind>:<key>");
    const tok = bearer(request, url);
    const call: PlatformCall = { fn: fnName, kind: "query", shard };
    const run = async (identity: Identity | null) => {
      reached(shard);
      const t0 = performance.now();
      const out = await rpc<MutationOutcome | null>(call, () => ask(fnName, "query", identity, () => stub(env, shard).query(shard, fnName, args, identity, false, { caller: true, until: true, ...callerVersion(env) })));
      if (!out) return null;
      recordCall(env, "query", fnName, shard, out, performance.now() - t0);
      const { metrics: _m, behind, until, ...reply } = out;
      return { ok: out.ok, body: stringify(reply), again: behind ? retryAfterOf(out) : null, cache: until === undefined ? cache : cacheUntil(cache, until - Date.now()) };
    };
    const send = (body: string, ok: boolean, headers: Record<string, string>, again: string | null = null) =>
      new Response(body, { status: ok ? 200 : again ? 503 : 400, headers: { "content-type": "application/json", ...(again ? { "retry-after": again } : {}), ...headers } });

    // Anonymous = no `Authorization` header (of any scheme), no `?token=` and no session cookie.
    if (tok || request.headers.has("authorization") || SESSION_COOKIE.test(request.headers.get("cookie") ?? "")) {
      // Signed in (or claiming to be): never cached, anywhere; the same checks as POST (revocation in the shard). A
      // session cookie or another scheme only takes the call off the cache: the identity comes from a bearer token.
      prewarm(env, ctx, shard, tok, false);
      const identity = await verify(addressOf(request), tok, false, ctx, call);
      const unauthenticated = () => new Response(stringify({ ok: false, error: { code: "unauthenticated", message: "invalid token" } }), { status: 401, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
      if (identity === null) return unauthenticated();
      const no = await refusal({ request, env, ctx }, identity, shard, "http", call);
      if (no) return no;
      const r = await run(identity ?? null);
      if (!r) return unauthenticated();
      return send(r.body, r.ok, { "cache-control": "private, no-store" }, r.again);
    }

    const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    // Without the version binding (a deploy not made by `ember deploy`, `wrangler dev`), the code version is unknown: a
    // key of this isolate, so no copy written by other code is ever served (fewer hits, never stale code).
    const version = codeVersionOf(env) ?? (isolateVersion ??= `isolate-${manifest.version}-${crypto.randomUUID()}`);
    const key = new Request(`${url.origin}/__ember/query-cache/${encodeURIComponent(fnName)}?shard=${encodeURIComponent(shard)}&args=${encodeURIComponent(stringify(canonical(args)))}&v=${encodeURIComponent(version)}`);
    /** Writes the copy, for the time that it is good for (`of`); the promise settles (never rejects) once the cache has it (or refused it). */
    const store = (body: string, of: QueryCache): Promise<void> => {
      const seconds = of.maxAge + (of.swr ?? 0);
      if (!edge || !seconds) return Promise.resolve();
      const copy = new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${seconds}`, [CACHED_AT]: String(Date.now()), ...(of === cache ? {} : { [CACHED_FOR]: String(seconds) }) } });
      return edge.put(key, copy).catch(() => undefined);
    };
    const answer = (body: string, state: "HIT" | "STALE" | "MISS", ageS: number, of: QueryCache) =>
      send(body, true, { "cache-control": publicCacheControl(of), vary: QUERY_CACHE_VARY, "x-ember-cache": state, age: String(Math.max(0, Math.floor(ageS))) });
    if (edge) {
      const hit = await edge.match(key).catch(() => undefined);
      if (hit) {
        const age = (Date.now() - Number(hit.headers.get(CACHED_AT) ?? 0)) / 1000;
        const seconds = hit.headers.get(CACHED_FOR);
        const of = seconds === null ? cache : cacheUntil(cache, Number(seconds) * 1000);
        if (age < of.maxAge) return answer(await hit.text(), "HIT", age, of);
        if (age < of.maxAge + (of.swr ?? 0)) {
          if (!refreshing.has(key.url)) {
            refreshing.add(key.url);
            // The mark stays until the new copy is in the cache (a stale hit meanwhile starts no second refresh), and
            // goes on failure too (a later stale hit retries).
            ctx.waitUntil(
              // (Or, the shard admitted no more, no copy: the next one that asks is refused.)
              keptOut({ request, env, ctx }, null, shard, "http", call)
                .then(
                  async (no) => {
                    // (Too many asked: the copy stays for the next one to refresh.)
                    if (no) return void (no.code === "shard_refused" && (await edge.delete(key)));
                    const r = (await run(null))!;
                    if (r.ok) await store(r.body, r.cache);
                  },
                  // (The app's own function threw: told, though this caller has an answer. The shard's failures stay silent.)
                  (e: unknown) => void failed(request, env, ctx, e),
                )
                .catch(() => undefined)
                .finally(() => refreshing.delete(key.url)),
            );
          }
          return answer(await hit.text(), "STALE", age, of);
        }
      }
    }
    // (A copy that the cache has is of a shard that was admitted: asked again when it is refreshed.)
    const no = await refusal({ request, env, ctx }, null, shard, "http", call);
    if (no) return no;
    const r = (await run(null))!;
    if (!r.ok) return send(r.body, false, { "cache-control": "no-store" }, r.again);
    ctx.waitUntil(store(r.body, r.cache));
    return answer(r.body, "MISS", 0, r.cache);
  };

  const worker: EmberWorker = {
    handles(request) {
      return mounted(new URL(request.url).pathname);
    },

    async revokeSockets(env, shard, match, opts) {
      if (!checkShard(shard)) throw Object.assign(new Error(`revokeSockets: invalid shard ${JSON.stringify(shard)}`), { code: "InvalidArgument" });
      const invalid = revokeMatchError(match);
      if (invalid) throw Object.assign(new Error(invalid), { code: "InvalidArgument" });
      const owner = stub(env, shard) as unknown as { revokeSockets(shard: string, match: RevokeMatch, opts?: { forMs?: number; close?: boolean }): Promise<{ sockets: number }> };
      return owner.revokeSockets(shard, match, opts ?? {});
    },

    async fetch(request, env, ctx) {
      let url = new URL(request.url);
      // The auth hook sees the request as the browser sent it: Better Auth's callbacks, redirects and cookie paths
      // need the public URL, mount included (the auth component's `basePath` is `${mount}/api/auth`).
      const original = request;
      if (basePath) {
        // Embedded: only paths under the mount point are ours; the rest of the runtime sees them without it.
        if (!mounted(url.pathname)) return error(404, "not_found", "not found");
        url = unmount(url, basePath);
        // Auth goes to its hook untouched: rewriting the request would move its body (a sign-in POST) into the copy.
        if (url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/")) {
          const authResponse = config.auth?.fetch ? await config.auth.fetch(original, env, ctx, mintedFor(env, ctx)) : null;
          return authResponse ?? error(404, "not_found", "not found");
        }
        // A WebSocket upgrade is left as it came (the `/ws` branch builds its own request for the shard): workerd
        // may refuse to copy an incoming upgrade. Everything else is rebuilt on the unmounted URL, so HTTP actions
        // and the handlers below see the path without the mount.
        if (url.pathname !== "/ws") request = new Request(url, request);
      }
      if (url.pathname === "/health") return json({ ok: true });

      if (url.pathname === "/ws") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return error(426, "upgrade_required", "expected websocket");
        const shard = checkShard(url.searchParams.get("shard"));
        if (!shard) return error(400, "bad_shard", "expected ?shard=<kind>:<key>");
        const s = stub(env, shard);
        // Pre-warm: with a token in the upgrade that is verified over the network, wake the shard (cold wake ~60 ms,
        // R8) meanwhile. Not awaited: the upgrade queues behind the boot anyway, so waiting would only add a Worker→DO
        // round trip. (Clients send the token in `hello`: the upgrade itself is what wakes the shard, in parallel with
        // the client's token fetch — see EmberClientOptions.pipelineConnect.)
        const tok = bearer(request, url);
        prewarm(env, ctx, shard, tok, false);
        // No function runs yet: a platform failure here is answered and logged (never the URL: it may carry the
        // token), not told to `onError`.
        const upgrade: PlatformCall = { fn: "GET /ws", kind: "http", shard, silent: true };
        const identity = await verify(addressOf(request), tok, false, ctx, upgrade);
        if (identity === null) return error(401, "unauthenticated", "invalid token");
        // The token that a client offers with the upgrade is for `admitShard` alone: `hello` says who the socket is, an invalid one's too.
        const offer = upgradeOffer(request.headers);
        if (admit) {
          const who = identity ?? (await verify(addressOf(request), offer?.token ?? null, false, ctx, upgrade));
          const no = await keptOut({ request, env, ctx }, who, shard, "socket", upgrade);
          // A token that is no longer good is said to be, as `hello` would: the client may have a newer one.
          if (no?.code === "shard_rate_limited") return takeOffer(refusedSocket([{ ...no, retryAfterMs: ADMISSION_RETRY_S * 1000 }], 1013), offer);
          if (no) return takeOffer(refusedSocket([...(who === null ? [{ code: "unauthenticated", message: "invalid token", offered: true as const }] : []), { code: "shard_refused", message: who || offer?.token ? no.message : `${no.message}: a socket is anonymous there unless its client has tokenInUpgrade: true, and a JWT` }]), offer);
        }
        const headers = new Headers(request.headers);
        withoutOffer(headers);
        for (const k of [...headers.keys()]) if (k.startsWith("x-ember-")) headers.delete(k);
        headers.set("x-ember-shard", shard);
        const { codeVersion } = callerVersion(env);
        if (codeVersion) headers.set("x-ember-version", codeVersion);
        if (identity) {
          headers.set("x-ember-identity", JSON.stringify(identity));
          // The Shard keeps the token to re-check the session for `sensitive` mutations.
          headers.set("x-ember-token", bearer(request, url)!);
        }
        reached(shard);
        return takeOffer(await rpc(upgrade, () => s.fetch(new Request(url, { headers }))), offer);
      }

      if (url.pathname.startsWith("/api/storage/")) return (await (await filesApi()).handleStorageRequest(request, url, storageDeps(env)))!;

      // Real-user latency batches (rum.ts): public, no token, Analytics Engine only (no Durable Object).
      if (url.pathname === "/api/_ember/rum") return (await rumApi()).handleRum(request, env);

      if (url.pathname.startsWith("/api/_ember/")) {
        // EMBER_ADMIN_TOKEN (the operator's, `ember deploy --admin-token`) or EMBER_ADMIN_TOKEN_DASHBOARD (generated by
        // `ember deploy` for the Ember Dashboard, never shown): either opens the admin endpoints.
        const admins = [env.EMBER_ADMIN_TOKEN, env.EMBER_ADMIN_TOKEN_DASHBOARD].filter((t): t is string => typeof t === "string" && t.length > 0);
        if (!admins.length) return error(403, "admin_disabled", "set the EMBER_ADMIN_TOKEN secret on the Worker to enable admin endpoints");
        const token = request.headers.get("authorization")?.replace(/^bearer\s+/i, "").trim() ?? "";
        // Every token compared (no early exit): which one matched does not show in the timing.
        const matched = admins.map((a) => !!token && sameSecret(token, a)).some(Boolean);
        if (!matched) return error(401, "unauthenticated", "invalid admin token");
        try {
          const [{ handleRestoreRequest }, { authShardsMissing, handleAdminApi, noLocalAuth, REFUSED_CODES, wrongEnvironment }, { sweepOrphans, deleteOrphanKeys }, { inCatalog, shardCatalog, shardRefusals, UNLISTED_PARAM }] = await Promise.all([restoreApi(), adminApi(), filesApi(), adminShard()]);
          // A caller that names its environment (`x-ember-env`, `ember mcp`) is refused by a Worker of another one.
          const elsewhere = wrongEnvironment(request, env, error);
          if (elsewhere) return elsewhere;
          const catalog = shardCatalog(env, () => stub(env, REPLICATED_SOURCE));
          // `?unlisted=1`: the caller says that the shard exists though the catalog does not list it.
          const unlisted = url.searchParams.get(UNLISTED_PARAM) === "1";
          const refuseShards = async (names: string[]): Promise<Map<string, string>> => (unlisted && names.every(isValidShardName) ? new Map() : shardRefusals(kinds, catalog, names));
          const refuseShard = async (s: string, given: unknown = s) => {
            if (!isValidShardName(s)) return error(400, "bad_shard", `invalid shard ${JSON.stringify(given)}`);
            const why = (await refuseShards([s])).get(s);
            return why === undefined ? null : error(400, "bad_shard", why);
          };
          // Point-in-time recovery: list / record bookmarks, restore (restore.ts).
          const pitr = await handleRestoreRequest(request, url, (s) => stub(env, s) as unknown as RestoreRpc, refuseShard, singletonStub(env, "system"));
          if (pitr) return pitr;
          // Endpoints added for the dashboard (admin-api.ts: capabilities, ...).
          const extra = await handleAdminApi(request, url, { config, env, json, error, stub: (s) => stub(env, s) as unknown as AdminShardRpc, validShard: (s) => !!checkShard(s), refuseShard, shardExists: async (s) => ({ declared: isKnownShard(kinds, s), exists: s === REPLICATED_SOURCE ? true : ((await inCatalog(catalog, [s])).get(s) ?? null) }), runAction: (fn, args, s, identity) => runAdminAction(env, fn, args, s, identity), files: (s) => (r2BucketOf(env) ? actionStorage(env, s, () => stub(env, s) as unknown as FileRpc) : null), bucket: () => r2BucketOf(env), orphans: (o) => { const b = r2BucketOf(env); return b ? sweepOrphans(b, (s) => stub(env, s) as unknown as FileRpc, (s) => !!checkShard(s), o) : null; }, deleteOrphans: (keys, o) => { const b = r2BucketOf(env); return b ? deleteOrphanKeys(b, (s) => stub(env, s) as unknown as FileRpc, (s) => !!checkShard(s), keys, o) : null; }, revokeSockets: (s, match, o) => (stub(env, s) as unknown as { revokeSockets(shard: string, m: RevokeMatch, o: object): Promise<{ sockets: number }> }).revokeSockets(s, match, o ?? {}), embedRoute: async (path, scope) => {
            // Only that install's routes compete (another scope's route at the same path never shadows it), and never
            // an auth path (as for ingress below). `path` is mount-relative, like `config.routes` and `url` here
            // (a `basePath` is already gone): the handler sees the request as ingress would hand it.
            if (path.startsWith("/api/auth/")) return null;
            const own = (config.routes ?? []).filter((r) => r.scope.join("/") === scope.join("/"));
            const hit = matchRoute(own, "GET", path);
            if (!hit || "methodMismatch" in hit) return null;
            return actions(env).runHttp(hit.route, new Request(new URL(path, url.origin), { headers: { accept: "text/html" } }), null, (p) => ctx.waitUntil(p));
          } });
          if (extra) return extra;
          if (url.pathname === "/api/_ember/keys/rotate" || url.pathname === "/api/_ember/keys/rotate-once") {
            // `keys/rotate`: `{ rotationId }` optional (the dashboard sends `{}`, older CLIs no body). `keys/rotate-once`
            // (the CLI's): the id required, applied once down to the Auth DO (`rotateKeysOnce` → `rotateJwksOnce`), so a
            // retry mints nothing; a runtime without the route answers 404 and an auth package without the hook 501,
            // neither minting: whichever version serves a retry, it is safe (docs/design/auth-refresh.md §4.3).
            const once = url.pathname === "/api/_ember/keys/rotate-once";
            if (request.method !== "POST") return error(405, "method_not_allowed", "use POST");
            if (!config.auth?.rotateKeys) return error(404, "no_local_auth", noLocalAuth(config, "nothing to rotate"));
            if (once && !config.auth.rotateKeysOnce) return error(501, "rotate_once_unsupported", "this @freecorps/ember-auth cannot apply rotation ids: update it and redeploy; nothing was rotated");
            const text = await readLimitedText(request, MAX_HTTP_BODY_BYTES);
            if (text === null) return tooLarge();
            // Only no body, `{}` or `{ rotationId }`: anything else (not JSON, not an object, another key such as a
            // misspelled id) is a 400, never a rotation that silently ignores it.
            let body: unknown;
            try {
              body = text.trim() ? JSON.parse(text) : {};
            } catch {
              return error(400, "bad_request", "the body must be JSON");
            }
            if (typeof body !== "object" || body === null || Array.isArray(body)) return error(400, "bad_request", "the body must be an object: {} or { rotationId }");
            const extra = Object.keys(body).filter((k) => k !== "rotationId");
            if (extra.length) return error(400, "bad_request", `unknown field(s) ${extra.join(", ")}: the body is {} or { rotationId }`);
            const rotationId: unknown = (body as { rotationId?: unknown }).rotationId;
            if (rotationId !== undefined && (typeof rotationId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(rotationId))) {
              return error(400, "bad_request", "rotationId must be 16 to 128 characters of [A-Za-z0-9_-]");
            }
            if (once && rotationId === undefined) return error(400, "bad_request", "keys/rotate-once needs { rotationId }");
            let jwks: Awaited<ReturnType<NonNullable<typeof config.auth.rotateKeysOnce>>>;
            try {
              jwks = await (once
                ? config.auth.rotateKeysOnce!(env, rotationId as string)
                : rotationId === undefined
                  ? config.auth.rotateKeys(env)
                  : config.auth.rotateKeys(env, { rotationId }));
            } catch (e) {
              // N Auth shards (#217 c6c): a shard that did not rotate is a 503 naming it, never a 500 or a success.
              const missing = authShardsMissing(e, json);
              if (missing) return missing;
              throw e;
            }
            // `wrappedUnder`: the CLI's confirmation before it deletes older auth secret generations (absent from an
            // older auth package, which the CLI refuses to go on with). `keys`: the Auth DO's own JWKS, which the CLI
            // copies into EMBER_AUTH_JWKS (the public /api/auth/jwks is the serving isolate's cached copy). `rotationId`
            // echoed: the handler that answered applied it (an older runtime ignores it and echoes nothing).
            return json({
              ok: true,
              kids: jwks.keys.map((k) => k.kid),
              keys: jwks.keys,
              ...(typeof jwks.wrappedUnder === "number" ? { wrappedUnder: jwks.wrappedUnder } : {}),
              ...(jwks.replayed === true ? { replayed: true } : {}),
              // The keys come newest first (an auth package with #298): the CLI keeps the newest that fit in EMBER_AUTH_JWKS.
              ...(jwks.order === "newest-first" ? { order: "newest-first" } : {}),
              // N Auth shards: each shard's line; `ember keys rotate` merges EMBER_AUTH_JWKS by them.
              ...(Array.isArray(jwks.shards) ? { shards: jwks.shards } : {}),
              ...(rotationId === undefined ? {} : { rotationId }),
            });
          }
          if (url.pathname === "/api/_ember/env/reveal") {
            // `ember env get NAME --reveal`: Worker secrets are write-only in the API, so the Worker reads its own
            // binding. Only user names (never EMBER_*: auth secret, admin token, storage keys; nor BETTER_AUTH_SECRET,
            // the legacy name the auth secret is still read from), never cached.
            if (request.method !== "POST") return error(405, "method_not_allowed", "use POST");
            let name: unknown;
            try {
              const text = await readLimitedText(request, MAX_HTTP_BODY_BYTES);
              if (text === null) return tooLarge();
              name = (parse(text) as { name?: unknown } | null)?.name;
            } catch {
              name = undefined;
            }
            if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return error(400, "bad_request", "body must be { name }");
            if (name.startsWith("EMBER_") || NEVER_REVEALED.has(name)) return error(403, "managed", `${name} is managed by ember and is never revealed`);
            const value = env[name];
            if (typeof value !== "string") return error(404, "not_found", `${name} is not set on this Worker`);
            return new Response(JSON.stringify({ ok: true, name, value }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
          }
          if (request.method !== "GET") return error(405, "method_not_allowed", "use GET");
          if (url.pathname === "/api/_ember/data") {
            // Read-only data browser: no `table` lists tables; `cursor` pages by row id (admin.ts).
            const shard = url.searchParams.get("shard") ?? "global:main";
            const closed = await refuseShard(shard);
            if (closed) return closed;
            const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined;
            const jobs = url.searchParams.get("jobs");
            const r = await stub(env, shard).browse(shard, url.searchParams.get("table"), url.searchParams.get("cursor"), limit, jobs === "open" || jobs === "done" ? { jobs } : {});
            // A refused shard's code is a 409, as in the data calls; any other failure stays a 400.
            const refused = !r.ok && REFUSED_CODES.includes(r.error.code);
            return json(r, r.ok ? 200 : r.error.code === "not_found" ? 404 : refused ? 409 : 400);
          }
          if (url.pathname === "/api/_ember/crons") {
            const system = singletonStub(env, "system");
            const state = system ? await system.state() : [];
            const byName = new Map(state.map((c) => [c.name, c]));
            return json({ ok: true, crons: resolvedCrons(config).map((c) => ({ ...c, state: byName.get(c.name) ?? null })) });
          }
          if (url.pathname === "/api/_ember/inspect") {
            // One shard's live counters (`Shard.inspect()`: batches, re-runs, SQL statements by kind, subscriptions).
            const shard = url.searchParams.get("shard") ?? "global:main";
            const closed = await refuseShard(shard);
            if (closed) return closed;
            return json({ ok: true, shard: await stub(env, shard).inspect() });
          }
          if (url.pathname !== "/api/_ember/status") return error(404, "not_found", "not found");
          const names = url.searchParams.getAll("shard");
          if (!names.length) names.push("global:main");
          if (names.length > MAX_STATUS_SHARDS) return error(400, "bad_request", `at most ${MAX_STATUS_SHARDS} shards per call`);
          for (const n of names) if (!isValidShardName(n)) return error(400, "bad_shard", `invalid shard ${JSON.stringify(n)}`);
          // One that is not opened does not hold back the others: `ember deploy --wait` asks for a sample in one call, and polls until it is answered.
          const asked = new Set(names);
          const refused = await refuseShards([...asked]);
          const unknown = [...refused.keys()];
          for (const n of unknown) asked.delete(n);
          if (!asked.size) return error(400, "bad_shard", refused.get(unknown[0]!)!);
          const shards = await Promise.all([...asked].map((n) => stub(env, n).status(n)));
          const journal = singletonStub(env, "system");
          const restores = journal ? (await journal.restores()).filter((r) => asked.has(r.shard)) : [];
          const codeVersion = codeVersionOf(env);
          const body: StatusResponse = { ok: true, expectedVersion: manifest.version, ...(codeVersion ? { codeVersion } : {}), shards, ...(unknown.length ? { unknown } : {}), restores };
          return json(body);
        } catch (e) {
          // A shard that stopped at boot and only reads answers admin RPCs by throwing: the same 409 the data calls give.
          const code = (e as { code?: unknown } | null)?.code;
          if (typeof code === "string" && READ_ONLY_CODES.includes(code)) return error(409, code, (e as Error).message);
          throw e;
        }
      }

      // A function named plain "batch" (no module: only a hand-built function map) keeps its `/api/query/<fn>` form.
      if (url.pathname === "/api/query/batch" && !(fns ??= flattenFunctions(config.functions)).has("batch")) return queryBatch(request, url, env, ctx);

      // `POST /api/<kind>` with `{fn, args, shard}`, or `POST /api/<kind>/<module:fn>` with the args as the body (the
      // shard from `?shard=`, the function's routing argument, or global:main): the form OpenAPI describes.
      const perFn = /^\/api\/(query|mutation|action)\/(.+)$/.exec(url.pathname);
      if (url.pathname === "/api/query" || url.pathname === "/api/mutation" || url.pathname === "/api/action" || perFn) {
        // `GET /api/query/<fn>?args=`: queries declared with `cache` (edge-cached when anonymous); POST for the rest.
        if (request.method === "GET" && perFn?.[1] === "query") return getQuery(request, url, env, ctx, perFn[2]!);
        if (request.method !== "POST") return error(405, "method_not_allowed", "use POST");
        let body: Record<string, unknown>;
        try {
          // Read before the token is checked (the body may name the shard): bounded, so no caller, signed in or not,
          // makes the Worker buffer more than `MAX_HTTP_BODY_BYTES` (a `content-length` over it is refused unread).
          const text = await readLimitedText(request, MAX_HTTP_BODY_BYTES);
          if (text === null) return tooLarge();
          const b = text || !perFn ? parse(text) : {};
          if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
          body = b as Record<string, unknown>;
        } catch {
          return error(400, "bad_request", perFn ? "body must be a JSON object (the arguments)" : "body must be a JSON object {fn, args, shard}");
        }
        fns ??= flattenFunctions(config.functions);
        const specOf = (fn: unknown) => (typeof fn === "string" ? (fns!.get(fn) as { shard?: ShardSpec } | undefined)?.shard : undefined);
        if (perFn) {
          let fn: string;
          try {
            fn = decodeURIComponent(perFn[2]!);
          } catch {
            return error(400, "bad_request", "malformed percent-encoding in the function name");
          }
          const spec = specOf(fn);
          const explicit = url.searchParams.get("shard") ?? request.headers.get("x-ember-shard");
          const routed = explicit === null ? shardFromArg(spec, body) : undefined;
          if (routed === null) return badShardArg(spec!);
          const named = explicit ?? routed;
          // A `fromAuth` function without a named shard goes to its caller's claim (below, once the token is verified).
          body = { fn, args: body, ...(named !== undefined || spec?.fromClaim === undefined ? { shard: named ?? "global:main" } : {}) };
        }
        const kindPath = perFn ? `/api/${perFn[1]}` : url.pathname;
        if (typeof body.fn !== "string" || !body.fn) return error(400, "bad_request", "fn must be a string");
        const fnName = body.fn;
        const sensitive = kindPath !== "/api/query" && isSensitive(fnName);
        const tok = bearer(request, url);
        const spec = specOf(fnName);
        const callKind = kindPath === "/api/query" ? "query" : kindPath === "/api/action" ? "action" : "mutation";
        // `shard: { org: fromAuth("org") }` and no shard named: the shard of the verified identity's claim. A named
        // shard that disagrees still reaches the function, which refuses it (`WrongShard`).
        let verified: { identity: Identity | undefined } | undefined;
        if (body.shard === undefined && spec?.fromClaim !== undefined) {
          // Pre-warm the claim's shard while the token is verified (an unverified hint: the routing below uses the verified claim).
          const hint = kindPath === "/api/action" ? undefined : claimShardOf(spec, tok ? { subject: "", claims: unverifiedJwtPayload(tok) ?? {} } : null);
          if (hint && checkShard(hint)) prewarm(env, ctx, hint, tok, sensitive);
          const identity = await verify(addressOf(request), tok, sensitive, ctx, { fn: fnName, kind: callKind, shard: null });
          if (identity === null) return error(401, "unauthenticated", "invalid token");
          if (!identity) return error(400, "Unauthenticated", `${fnName} runs in the "${spec.kind}" shard of the caller's ${spec.fromClaim} claim: not signed in`);
          const routed = claimShardOf(spec, identity);
          if (!routed) {
            return json({ ok: false, error: { code: "WrongShard", message: `${fnName} runs in the "${spec.kind}" shard of the caller's ${spec.fromClaim} claim, and the identity has none`, data: { expected: spec.kind, shard: null } } }, 400);
          }
          body.shard = routed;
          verified = { identity };
        }
        const shard = checkShard(body.shard);
        if (!shard) return error(400, "bad_shard", "shard must be <kind>:<key>");
        const args = body.args ?? {};
        if (typeof args !== "object" || args === null || Array.isArray(args)) return error(400, "bad_request", "args must be an object");
        // A platform failure from here on (the token's check, the shard's RPC) is answered by `failed` (#424).
        const call: PlatformCall = { fn: fnName, kind: callKind, shard };

        if (kindPath === "/api/action") {
          // Actions run here, in the Worker; they reach shards through ctx.runQuery/runMutation (RPC).
          const identity = verified ? verified.identity : await verify(addressOf(request), tok, sensitive, ctx, call);
          if (identity === null) return error(401, "unauthenticated", "invalid token");
          const runner = actions(env);
          // An unknown or invalid call fails here, before the shard is asked about the identity: it wakes no DO.
          const ready = runner.prepare(fnName, args);
          if (!ready.ok) {
            const out = await runner.run(fnName, args, shard, identity ?? null, { asJson: true });
            return out.ok ? json({ ok: true, value: out.value }) : json(out, 400);
          }
          const no = await refusal({ request, env, ctx }, identity, shard, "http", call);
          if (no) return no;
          // The shard may hold this identity as revoked (`revokeSockets`): the action never starts with it.
          if (identity) {
            const refused = await rpc(call, () => (stub(env, shard) as unknown as { checkIdentity(shard: string, identity: Identity): Promise<{ code: string; message: string; revoked?: true } | null> }).checkIdentity(shard, identity));
            // `revoked` (#217 b4) passes through: the client retries with a fresh token.
            if (refused) return json({ ok: false, error: { code: refused.code, message: refused.message, ...(refused.revoked === true ? { revoked: true } : {}) } }, 401);
            reached(shard);
          }
          const out = await runner.run(fnName, ready.args, shard, identity ?? null, { prepared: true, asJson: true });
          return out.ok ? json({ ok: true, value: out.value }) : json(out, 400);
        }

        // Pre-warm while the token is verified (not awaited: the call below queues behind the boot).
        if (!verified) prewarm(env, ctx, shard, tok, sensitive);
        const identity = verified ? verified.identity : await verify(addressOf(request), tok, sensitive, ctx, call);
        if (identity === null) return error(401, "unauthenticated", "invalid token");
        const no = await refusal({ request, env, ctx }, identity, shard, "http", call);
        if (no) return no;
        reached(shard);
        // Wall time around the RPC (the DO's own clock does not advance during synchronous SQLite work): metrics.ts.
        const kind = kindPath === "/api/query" ? "query" : "mutation";
        const t0 = performance.now();
        const out = await rpc<MutationOutcome | null>(call, () =>
          ask(fnName, kind, identity, () => {
            const s = stub(env, shard);
            return kind === "query"
              ? s.query(shard, fnName, args, identity ?? null, false, { caller: true, ...callerVersion(env), ...(resumeOf(body.resume) ?? {}), ...(body.warm === true ? { warm: true } : {}) })
              : s.mutation(shard, fnName, args, identity ?? null, false, { caller: true, gate: true, ...callerVersion(env) });
          }),
        );
        if (!out) return error(401, "unauthenticated", "invalid token");
        recordCall(env, kind, fnName, shard, out, performance.now() - t0);
        // `gate` (catalog §5 step 4, BB4): the `buckets` layout's registration gate refused it; asked for only here, and
        // stripped here like `metrics`. 503 + `Retry-After` (the remaining period, whole seconds, at least 1).
        // `behind` (a shard on another version of the app, behind.ts) is answered the same way.
        const { metrics: _m, gate, behind, ...reply } = out;
        if (gate || behind) {
          const res = json(reply, 503);
          res.headers.set("retry-after", retryAfterOf(out));
          return res;
        }
        return json(reply, out.ok ? 200 : 400);
      }

      // HTTP routes (ember/http.ts and components), after Ember's own endpoints; auth paths are reserved.
      if (config.routes?.length && !url.pathname.startsWith("/api/auth/")) {
        const hit = matchRoute(config.routes, request.method, url.pathname);
        if (hit && "methodMismatch" in hit) return error(405, "method_not_allowed", `${request.method} is not allowed on ${url.pathname}`);
        if (hit) {
          // Optional auth: a valid bearer token sets ctx.auth; a missing or invalid one runs anonymous (webhooks). One
          // that cannot be checked (#424) is a 503: never run anonymous for a caller who may be signed in. No address: the bearer
          // of a webhook is often a secret of its sender's, which no auth hook knows, and many of them are no reason to refuse the next (#674).
          const label = `http:${hit.route.method} ${hit.route.path ?? hit.route.pathPrefix + "*"}`;
          // Of a route for operators the bearer is a token of its own, never a user's session: asking whose it is would let
          // anybody wake the Auth object at an address that is closed but for them.
          const identity = hit.route.adminHost === true ? null : ((await verify(null, bearer(request, url), false, ctx, { fn: label, kind: "http", shard: null })) ?? null);
          const res = await actions(env).runHttp(hit.route, request, identity, (p) => ctx.waitUntil(p));
          return isEmbedPage(config.dashboards, hit.route, url.pathname) ? withEmbedPolicy(res) : res;
        }
      }

      // Auth routes (`/api/auth/*` with @freecorps/ember-auth): the hook returns null for paths it does not own.
      const authResponse = config.auth?.fetch ? await config.auth.fetch(original, env, ctx, mintedFor(env, ctx)) : null;
      if (authResponse) return authResponse;

      return error(404, "not_found", "not found");
    },

    async scheduled(controller, env, ctx) {
      const crons = resolvedCrons(config);
      if (!crons.length || !hasSystemBinding(env)) return;
      // The trigger (`cronTriggers`: the minutes some cron may match, plus their heartbeat, or every minute) may tick more
      // often than needed; `System` is woken only on a minute some cron matches (plus a catch-up heartbeat).
      if (!cronWakeDue(crons, controller.scheduledTime, CRON_HEARTBEAT_MINUTES)) return;
      const system = singletonStub(env, "system");
      if (system) ctx.waitUntil(system.tick(controller.scheduledTime));
    },

    async queue(batch, env) {
      const runner = actions(env);
      // A component's own queue (`ember-<project>-<env>-<install>-<name>`): the whole batch goes to its handler.
      const own = componentQueueFor(batch.queue, env);
      if (own) {
        try {
          const ctx = runner.scopedCtx(own.scope, hookShard(own.def.shard, own.config));
          await runHandler((mine) => own.def.handler(mine(ctx) as never, batch as never));
        } catch (e) {
          console.error(`ember: queue ${batch.queue} (component ${own.scope.join("/")}) failed: ${(e as Error).message}`);
          batch.retryAll();
        }
        return;
      }
      const handle = async (msg: Message<ActionJobMessage | R2EventMessage | IndexMessage>): Promise<void> => {
      if (isIndexMessage(msg.body)) {
        const body = msg.body;
        if (!isValidShardName(body.shard)) {
          msg.ack();
          return;
        }
        try {
          const t0 = Date.now();
          const r = await deliverIndexBatch({ env: indexEnv(config, env), rpc: (shard) => stub(env, shard) as unknown as ExternalIndexRpc }, body, {
            retried: msg.attempts > 1,
          });
          msg.ack();
          // EMBER_TRACE: queue delay (message age when delivered) vs. time spent writing to the service.
          if (env.EMBER_TRACE === "1") {
            console.log(`ember:index ${JSON.stringify({ shard: body.shard, index: `${body.table}.${body.index}`, ...r, attempt: msg.attempts, queuedMs: t0 - msg.timestamp.getTime(), deliverMs: Date.now() - t0 })}`);
          }
        } catch (e) {
          console.error(`ember: indexing ${body.table}.${body.index} (${body.ids.length} docs, ${body.shard}) failed: ${(e as Error).message}`);
          msg.retry({ delaySeconds: Math.min(300, 5 * 2 ** Math.min(6, msg.attempts - 1)) });
        }
        return;
      }
      if (isR2Event(msg.body)) {
        try {
          await (await filesApi()).handleR2Event(msg.body, storageDeps(env));
          msg.ack();
        } catch (e) {
          console.error(`ember: R2 event for ${msg.body.object.key} failed: ${(e as Error).message}`);
          // (Five times, over some minutes: a shard that refuses now may be repaired by the next deploy.)
          msg.retry({ delaySeconds: Math.min(300, 10 * 2 ** Math.min(6, msg.attempts - 1)) });
        }
        return;
      }
      const job = msg.body as ActionJobMessage;
      if (!job || typeof job.fn !== "string" || typeof job.shard !== "string" || !isValidShardName(job.shard)) {
        msg.ack(); // malformed: retrying cannot help
        return;
      }
      const out = await runner.run(job.fn, jobArgs(job), job.shard, null, jobRun(job));
      if (out.ok) msg.ack();
      else {
        console.error(`ember: action job ${job.jobId} (${job.fn}) failed: ${out.error.code}: ${out.error.message}`);
        msg.retry();
      }
      };
      // Leased action jobs (`lease: true`) are claimed and settled per shard: one `claimActionJobs` RPC for the batch's
      // jobs of a shard, one `settleActionJobs` once they ran (or sooner: `SETTLE_MAX_WAIT_MS`, or before a lease ends).
      // The rest go one by one.
      const msgs = [...batch.messages];
      const byShard = new Map<string, Array<{ msg: (typeof msgs)[number]; job: ActionJobMessage }>>();
      const tasks: Array<() => Promise<void>> = [];
      const runJob = async (j: ActionJobMessage): Promise<{ code: string; message: string } | null> => {
        const out = await runner.run(j.fn, jobArgs(j), j.shard, null, jobRun(j));
        return out.ok ? null : { code: out.error.code, message: out.error.message };
      };
      for (const msg of msgs) {
        const job = msg.body as ActionJobMessage;
        const leased = !!job && typeof job === "object" && !isIndexMessage(msg.body) && !isR2Event(msg.body) && job.lease === true && typeof job.jobId === "string" && typeof job.fn === "string" && typeof job.shard === "string" && isValidShardName(job.shard);
        if (!leased) {
          tasks.push(async () => {
            try {
              await handle(msg);
            } catch (e) {
              console.error(`ember: queue message failed: ${(e as Error).message}`);
              msg.retry();
            }
          });
          continue;
        }
        let l = byShard.get(job.shard);
        if (!l) byShard.set(job.shard, (l = []));
        l.push({ msg, job });
      }
      const settles: Promise<void>[] = [];
      // The further tries of failed reports leave the batch's jobs their calls (half the invocation's), and itself its time.
      const batchAt = Date.now();
      const triesUntil = batchAt + SETTLE_TRIES_UNTIL_MS;
      const mayTry = (at: number) => at < triesUntil && runner.halfLeft;
      const settlers: Array<{ flush(): void }> = [];
      await Promise.all(
        [...byShard].map(async ([shard, all]) => {
          for (let i = 0; i < all.length; i += MAX_LEASE_BATCH) {
            const group = all.slice(i, i + MAX_LEASE_BATCH);
            // Counted: the claim and the settles are RPCs of this invocation, under the cap its actions share (catalog
            // §6.1; R18 measured them in the 1,000). A new stub for each: one whose object was killed stays broken (#566).
            const owner = () => runner.count(stub(env, shard) as unknown as LeaseRpc);
            const sentAt = Date.now();
            // null: that job's claim failed (one RPC each, a shard of the runtime before the batch): its delivery is
            // tried again on its own, and the claims granted next to it run.
            let claims: Array<ActionJobClaim | null>;
            try {
              const ids = group.map((g) => g.job.jobId);
              try {
                claims = await owner().claimActionJobs(shard, ids, true);
              } catch (e) {
                if (!missingRpc(e, "claimActionJobs")) throw e;
                // A shard of the runtime before the batch RPCs (mid-deploy): as before them, each job is claimed when
                // its turn comes, run right after its own claim (its lease is unknown here, so no other shard's claim
                // may delay its start) and settled on its own.
                for (const g of group) tasks.push(() => legacyLeasedJob(owner, shard, g.msg, g.job, runJob));
                continue;
              }
            } catch (e) {
              // The shard is out of reach: try the deliveries again (the lease brings a job back if it never comes).
              console.error(`ember: could not claim ${group.length} action job(s) on ${shard}: ${(e as Error).message}`);
              for (const g of group) g.msg.retry();
              continue;
            }
            const receivedAt = Date.now();
            const run = group.filter((g, k) => {
              if (claims[k] === null) {
                g.msg.retry();
                return false;
              }
              if (claims[k]?.run === true) return true;
              g.msg.ack(); // cancelled, already run by the shard, or claimed by another delivery
              return false;
            });
            if (!run.length) continue;
            const settler = settleGroup((items) => reportOutcomes(owner, shard, items, mayTry), run.length, settles);
            settlers.push(settler);
            run.forEach((g) => {
              const claim = claims[group.indexOf(g)]!;
              const leaseMs = typeof claim.leaseMs === "number" && Number.isFinite(claim.leaseMs) ? claim.leaseMs : undefined;
              // Unknown lease (a shard before `leaseMs`): no start check, and its outcome is reported at once.
              const deadline = leaseMs !== undefined ? leaseDeadline({ leaseMs, leaseUntil: claim.leaseUntil }, sentAt, receivedAt) : undefined;
              // The settle must reach the shard before the lease ends: from the earliest that can be (`sentAt +
              // leaseMs`, never after the real end), so the quarter lease is all left for the settle's own transit.
              const reportBy = leaseMs !== undefined ? sentAt + leaseMs - leaseMs / 4 : undefined;
              // The claim an outcome is of, and whether this shard checks it (then its report may be sent again).
              const leaseUntil = typeof claim.leaseUntil === "number" ? claim.leaseUntil : undefined;
              const named = leaseUntil !== undefined ? { leaseUntil } : {};
              const until = claim.checked === true && leaseUntil !== undefined ? deadline : undefined;
              // An `atMostOnce` one, by the shard's version of the app or by this one's: its run begins on the shard's word.
              const begins = leaseUntil !== undefined && claim.begin !== undefined && (claim.begin || actionDispatch(config, g.job.fn).atMostOnce === true);
              tasks.push(async () => {
                const { msg, job } = g;
                // Claimed with the batch, not reached before half its lease went by (a long batch): left to the shard
                // now rather than started this close to the end of the lease.
                if (deadline !== undefined && Date.now() > deadline - leaseMs! / 2) {
                  console.warn(`ember: action job ${job.jobId} (${job.fn}) not started within half its lease; released to the shard`);
                  settler.done({ o: { jobId: job.jobId, released: true, ...named }, fn: job.fn, msg, until }, reportBy);
                  return;
                }
                // Cut off with its invocation, a run that began is lost for good: one that waited so long that its lease
                // may not fit in what is left is the shard's too.
                if (begins && !fitsInvocation(batchAt, leaseMs ?? 0)) {
                  console.warn(`ember: action job ${job.jobId} (${job.fn}) waited too long in its batch for an atMostOnce run; released to the shard`);
                  settler.done({ o: { jobId: job.jobId, released: true, ...named }, fn: job.fn, msg, until }, reportBy);
                  return;
                }
                // Of the run, once it began: its own lease.
                let run = { named, until, reportBy };
                let refused = false;
                const begin = async (): Promise<boolean> => {
                  const at = Date.now();
                  try {
                    const b = await owner().beginActionJob(shard, job.jobId, leaseUntil!);
                    if (b.run) {
                      run = { named: { leaseUntil: b.leaseUntil! }, until: leaseDeadline({ leaseMs: b.leaseMs!, leaseUntil: b.leaseUntil }, at, Date.now()), reportBy: at + (b.leaseMs! * 3) / 4 };
                      return true;
                    }
                  } catch (e) {
                    // It may have reached the shard, where the job then ends as lost: nobody knows, so it does not run.
                    console.error(`ember: could not begin action job ${job.jobId} (${job.fn}) on ${shard}: ${messageOf(e)}`);
                  }
                  refused = true;
                  return false;
                };
                let error: { code: string; message: string } | null;
                try {
                  const out = await runner.run(job.fn, jobArgs(job), job.shard, null, { ...jobRun(job), ...(begins ? { begin } : {}) });
                  error = out.ok ? null : { code: out.error.code, message: out.error.message };
                } catch (e) {
                  error = { code: "internal", message: (e as Error)?.message ?? String(e) };
                }
                if (refused) {
                  settler.done({ o: { jobId: job.jobId, released: true, ...named }, fn: job.fn, msg, until }, reportBy);
                  return;
                }
                if (error) console.error(`ember: action job ${job.jobId} (${job.fn}) failed: ${error.code}: ${error.message}`);
                settler.done({ o: { jobId: job.jobId, error, ...run.named }, fn: job.fn, msg, until: run.until }, run.reportBy);
              });
            });
          }
        }),
      );
      // Messages are independent (each one runs, confirms or indexes on its own): a bounded number at a time, not
      // one after the other.
      let next = 0;
      const scoped = metricsEnabled(env);
      const lane = async () => {
        // One singleton-counting scope per message (singletons.ts).
        while (next < tasks.length) await singletonScope(tasks[next++]!, true, scoped);
      };
      await Promise.all(Array.from({ length: Math.min(QUEUE_CONCURRENCY, tasks.length) }, lane));
      // Every settle sent and finished before the batch returns: what still waits goes now (each group's last outcome
      // already sent its own; this is the backstop), and a send pushed while awaiting is awaited too.
      for (const g of settlers) g.flush();
      while (settles.length) await Promise.all(settles.splice(0));
    },

    async email(message, env) {
      const to = String(message.to ?? "").toLowerCase();
      const hook = (config.emailHooks ?? []).find((h) => !h.def.match || h.def.match(to, h.config));
      if (!hook) {
        message.setReject("Address not found");
        return;
      }
      const ctx = actions(env).scopedCtx(hook.scope, hookShard(hook.def.shard, hook.config));
      try {
        await runHandler((own) => hook.def.handler(own(ctx) as never, message));
      } catch (e) {
        // Thrown out of email(): Email Routing does not accept the message (the sender's server sees a failure).
        console.error(`ember: email() for ${to} (component ${hook.scope.join("/")}) failed: ${(e as Error).message}`);
        throw e;
      }
    },
  };
  // Singleton guard (PLAN D16, singletons.ts): with metrics on, each entry point counts its singleton RPCs in a scope
  // of its own (a queue message gets its own inside the batch's, see `queue`). Metrics off: no scope.
  const { fetch: serve, scheduled: onScheduled, queue: onQueue, email: onEmail } = worker;
  // Nothing leaves `fetch` as an exception (#424): a platform failure, or anything else, is answered in JSON (`failed`).
  const onFetch: EmberWorker["fetch"] = (request, env, ctx) =>
    serve(request, env, ctx).catch((e: unknown) => {
      try {
        return failed(request, env, ctx, e);
      } catch (again) {
        // The answer to a failure failed too (defence in depth): still JSON, never Cloudflare's bare 1101; logged
        // without the request (escaped and bounded, as every line `failed` writes).
        console.error(`ember: answering a failed request failed: ${labelOf(messageOf(again), 300)}`);
        return error(500, "internal", "internal error");
      }
    });
  // Pages on another origin (`defineApp({ origins })`, origins.ts): around all of `fetch`, so a failure has the headers too.
  const { origins } = config.app ?? {};
  const unmountedPath = (url: URL) => (mounted(url.pathname) ? (basePath ? unmount(url, basePath) : url).pathname : "");
  const answer: EmberWorker["fetch"] = (request, env, ctx) => {
    if (notForAdminHost(request, env, unmountedPath, config.routes)) return Promise.resolve(error(404, "not_found", 'this address answers only the operators\' API ("workersDev": "admin" in ember.json)'));
    return origins ? withOrigins(origins, request, env, unmountedPath(new URL(request.url)), () => onFetch(request, env, ctx)) : onFetch(request, env, ctx);
  };
  worker.fetch = (request, env, ctx) => (metricsEnabled(env) ? scoped(() => answer(request, env, ctx)) : answer(request, env, ctx));
  worker.scheduled = (controller, env, ctx) => (metricsEnabled(env) ? scoped(() => onScheduled(controller, env, ctx)) : onScheduled(controller, env, ctx));
  worker.queue = (batch, env, ctx) => (metricsEnabled(env) ? scoped(() => onQueue(batch, env, ctx)) : onQueue(batch, env, ctx));
  worker.email = (message, env, ctx) => (metricsEnabled(env) ? scoped(() => onEmail(message, env, ctx)) : onEmail(message, env, ctx));
  return worker;
}

/**
 * Largest body in bytes of `POST /api/query`, `/api/mutation`, `/api/action` (and `/api/<kind>/<fn>`) and of the
 * storage JSON calls: the WebSocket frame limit (`MAX_FRAME_BYTES`, 1 MiB), so whatever a client can send over the
 * socket also fits over HTTP. A `content-length` above it is refused before reading (413 `too_large`); without one
 * (or with a wrong one), while reading, which stops and cancels the stream as soon as the bytes pass it. The same
 * constant as `@freecorps/ember-server`'s, which typed HTTP routes read their bodies with.
 */
export const MAX_HTTP_BODY_BYTES: number = SERVER_MAX_HTTP_BODY_BYTES;

/** Largest `POST /api/query/batch` body in bytes (a `content-length` above it is refused before reading; without one, while reading). */
export const MAX_QUERY_BATCH_BYTES = MAX_FRAME_BYTES;

const tooLarge = () => error(413, "too_large", `the request body is at most ${MAX_HTTP_BODY_BYTES} bytes`);

/** Longest `args` (characters of the URL-decoded JSON) of `GET /api/query/<fn>`: past it, 414 (use POST). */
export const MAX_GET_ARGS_CHARS = 8 * 1024;

/**
 * A cookie whose name says it is a session (`<prefix>.session_token`, `session_data`, `__Secure-…`): the call is not
 * anonymous for the edge cache of `GET /api/query/<fn>`, even though queries authenticate by bearer token only.
 */
const SESSION_COOKIE = /(?:^|;)\s*[^=;]*session[^=;]*=/i;

/** `v` with every plain object's keys sorted: two spellings of the same args share one cache entry. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v === null || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return v;
  const out: Record<string, unknown> = {};
  // Own data properties, `__proto__` included (the wire decoder keeps it as one): never the inherited setter, which
  // would drop it and give `{ __proto__: "x" }` the key of `{}`.
  for (const k of Object.keys(v).sort()) Object.defineProperty(out, k, { value: canonical((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
  return out;
}

/**
 * `Vary` of a cacheable query's anonymous answer: the headers that change it for the same URL (who calls, and the
 * shard when it comes from `x-ember-shard`), so a cache in front never answers one shard's call with another's copy.
 */
const QUERY_CACHE_VARY = "authorization, cookie, x-ember-shard";

/** The `Cache-Control` a cacheable query's anonymous answer carries (`swr` only when set). */
const publicCacheControl = (c: QueryCache) => `public, max-age=${c.maxAge}${c.swr ? `, stale-while-revalidate=${c.swr}` : ""}`;
/** Header of the edge copy: when it was computed (ms), for its age (the Cache API keeps it `maxAge + swr`). */
const CACHED_AT = "x-ember-cached-at";
/** Header of an edge copy with signed URLs that end before `maxAge + swr`: for how many seconds it is good. */
const CACHED_FOR = "x-ember-cached-for";
/** `c`, for a value that is good for `ms` more: no copy is fresh or stale for longer (#1155). */
function cacheUntil(c: QueryCache, ms: number): QueryCache {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (c.maxAge + (c.swr ?? 0) <= seconds) return c;
  const maxAge = Math.min(c.maxAge, seconds);
  const swr = seconds - maxAge;
  return { maxAge, ...(swr ? { swr } : {}) };
}

/** `resume` of a `POST /api/query` body (the value the caller holds): `{ version, epoch, ik }`, else ignored. */
function resumeOf(r: unknown): { resume: { version: number; epoch: string; ik: string } } | undefined {
  if (!r || typeof r !== "object") return undefined;
  const { version, epoch, ik } = r as Record<string, unknown>;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || typeof epoch !== "string" || typeof ik !== "string" || epoch.length > 128 || ik.length > 64) return undefined;
  return { resume: { version, epoch, ik } };
}
