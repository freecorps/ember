// Actions (PLAN §3): run in the Worker (or, for scheduled action jobs without a queue, in the shard's alarm), may do
// I/O, and reach shards only through `ctx.runQuery/runMutation/scheduler` — each call is one RPC to the shard's
// Durable Object (its own transaction). Internal functions are callable from actions; clients only reach public ones.

import {
  actionRun,
  authAdminCtx,
  checkAccess,
  checkedEnv,
  checkShard,
  errorInfo,
  failApi,
  flattenFunctions,
  isForeignId,
  loadFunction,
  makeId,
  REPLICATED_SOURCE,
  resolveReference,
  scopesOf,
  type ActionBrowser,
  type ActionCtx,
  type AnyFunctionReference,
  type ComponentScopes,
  type HttpRoute,
  type Scope,
  type ActionScheduler,
  type AnyRegisteredFunction,
  type AuthCtx,
  type RegisteredHttpAction,
  type ShardHandle,
  type ListScheduledOptions,
  type ScheduledFunction,
  type WireData,
  type WireError,
  type FanOutResult,
  type ShardsApi,
  ownIdentity,
  answerOf,
  checkAnswer,
  sendableError,
  dropUndefined,
  handOver,
  actionTokens,
  type ActionTokens,
} from "@freecorps/ember-server";
import { validate, withDefaults } from "@freecorps/ember-values";
import { authAdminHost, type AuthAdminRun } from "./auth-admin.ts";
import { appEnv, indexEnv, isValidShardName, type EmberConfig, type EmberEnv } from "./config.ts";
import type { Identity } from "./engine-types.ts";
import { actionBlobs, actionImages, actionStorage, type FileRpc, type ImagesBindingLike } from "./files.ts";
import { indexReader } from "./index-reader.ts";
import { recordCall, recordExecution, recordTokenEvent } from "./metrics.ts";
import { reportFunctionError } from "./on-error.ts";
import type { aiSearch, ExternalIndexRpc, SearchDeps, vectorSearch } from "./ai-indexes.ts";
import type { JobInput, MutationOutcome } from "./shard.ts";
import { singletonScopesReady } from "./singletons.ts";
import { tokenKeysOf } from "./tokens.ts";
import { stringify } from "./wire.ts";
import { dirLayoutOf, type LegacyDirectoryPage } from "./directory.ts";
import { BehindWait, callerVersion } from "./behind.ts";
import type { RpcBudget } from "./directory-merge.ts";
import { invocationBudget, readCatalogPage, readerLimits } from "./directory-reader.ts";
import { refusedCommit } from "./turn-guard.ts";

/** What an action needs from a shard: the Shard DO's RPC surface (a stub, or the DO itself). */
export interface ShardApi extends FileRpc, ExternalIndexRpc {
  query(shard: string, fn: string, args: unknown, identity: Identity | null, internal?: boolean, opts?: { caller?: boolean; system?: boolean; codeVersion?: string }): Promise<MutationOutcome>;
  mutation(shard: string, fn: string, args: unknown, identity: Identity | null, internal?: boolean, opts?: { caller?: boolean; system?: boolean; dedupKey?: string; codeVersion?: string }): Promise<MutationOutcome>;
  /** Whether the shard holds anything of the app's (`Engine.occupied`): asked before an operator's action. */
  holdsRows(shard: string): Promise<boolean>;
  enqueueJob(shard: string, job: JobInput, codeVersion?: string): Promise<{ id: string | null; behind?: WireError }>;
  cancelJob(shard: string, id: string): Promise<boolean>;
  getScheduled(shard: string, id: string): Promise<ScheduledFunction | null>;
  listScheduled(shard: string, o?: ListScheduledOptions): Promise<ScheduledFunction[]>;
  /** `global:main` only: a page of the legacy shard catalog (replicated.ts), the `global` layout's catalog. */
  shardDirectory(kind: string, opts?: { cursor?: string | null; limit?: number }): Promise<LegacyDirectoryPage>;
  /** `global:main` only: the legacy catalog across kinds, by full shard name (catalog §6.1). */
  legacyPage(o?: { after?: string | null; limit?: number; p?: number }): Promise<LegacyDirectoryPage>;
}

/** The platform's refusal past its Durable Object RPC cap, word for word (docs/spikes/remote/catalog-r18.md). */
export const DO_RPC_CAP_ERROR = "Too many API requests by single Worker invocation.";

/**
 * Counts every call made through `api` against the invocation's Durable Object RPC budget (catalog §6.1, X-m6): each
 * one is an RPC, which the platform caps per invocation. Under the tests' `readerLimits.standIn`, a call past the cap
 * throws the platform's error, as Cloudflare does (and so does every later one).
 */
function counted<T extends object>(api: T, budget: RpcBudget): T {
  return new Proxy(api, {
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (readerLimits.standIn && budget.spent >= budget.cap) return Promise.reject(new Error(`${DO_RPC_CAP_ERROR} (ember test stand-in: ${budget.cap} calls)`));
        budget.spent++;
        // Reflect.apply, never `v.apply`: on an RPC stub's method, `apply` is a remote property like any other.
        return Reflect.apply(v as (...a: unknown[]) => unknown, target, args);
      };
    },
  });
}

/** `ctx.shards.fanOut`: default and highest concurrency. */
export const FANOUT_CONCURRENCY = 8;
export const FANOUT_MAX_CONCURRENCY = 32;

/** Thrown inside an action when a shard call fails; carries the shard's error code. */
export class ActionCallError extends Error {
  override readonly name = "ActionCallError";
  /** `"app"` for an application error (`defineErrors`) the callee threw: it reaches the client as such. */
  readonly kind: "app" | "system";
  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
    kind?: "app",
    /** HTTP status of an app error (typed routes answer with it). */
    readonly status?: number,
  ) {
    super(message);
    this.kind = kind ?? "system";
  }
}
/** The longest `key` of `callFromOutside`. */
const MAX_CALL_KEY = 512;

/** Rethrows a callee's failure with its code, payload and kind. */
const callError = (e: WireError) => new ActionCallError(e.code, e.message, e.data, e.kind, e.status);

type Fn = AnyRegisteredFunction | RegisteredHttpAction;
const registry = new WeakMap<EmberConfig, { fns: Map<string, Fn>; scopes: ComponentScopes; ephemeral?: ReadonlySet<string> }>();

function lookup(config: EmberConfig) {
  let r = registry.get(config);
  if (!r) {
    r = { fns: flattenFunctions(config.functions), scopes: scopesOf(config.schema) };
    registry.set(config, r);
  }
  return r;
}

/** The mutations and actions declared `retainMs: 0`: a finished scheduled run of them keeps no `_jobs` row. */
export function ephemeralJobs(config: EmberConfig): ReadonlySet<string> {
  const r = lookup(config);
  if (!r.ephemeral) {
    const out = new Set<string>();
    for (const [name, f] of r.fns) if (f.type !== "httpAction" && (f as AnyRegisteredFunction).retainMs === 0) out.add(name);
    r.ephemeral = out;
  }
  return r.ephemeral;
}

/**
 * `actionRun` once this isolate can tell which action is running: under `nodejs_als` alone, AsyncLocalStorage comes with a
 * dynamic import, and metrics may be off, so no entry point waited for it.
 */
export async function runHandler<R>(run: Parameters<typeof actionRun<R>>[0]): Promise<R> {
  const ready = singletonScopesReady();
  if (ready) await ready;
  return actionRun(run);
}

const fail = (code: string, message: string): MutationOutcome => ({ ok: false, error: { code, message } });
const failWith = (error: WireError): MutationOutcome => ({ ok: false, error });

/** How a scheduled run of `fn` is dispatched: its `action({ dispatch, leaseMs, atMostOnce })` options (nothing for others). */
export function actionDispatch(config: EmberConfig, fn: string): { dispatch?: "shard"; leaseMs?: number; atMostOnce?: true } {
  const f = lookup(config).fns.get(fn) as AnyRegisteredFunction | undefined;
  if (!f || f.type !== "action") return {};
  return { ...(f.dispatch ? { dispatch: f.dispatch } : {}), ...(f.leaseMs ? { leaseMs: f.leaseMs } : {}), ...(f.atMostOnce ? { atMostOnce: true } : {}) };
}

/**
 * The wire form of what an action threw. An `Unavailable` a callee answered (`ctx.runMutation` on a shard the catalog
 * gate refuses, catalog §5 step 4, X-M3) keeps its `data` (`{ reason, retryAfterMs? }`, §15 row 25), so an action that
 * does not catch it fails `POST /api/action` with 400 `Unavailable` and `reason: "registration"` (§10, BB4). The data
 * came off the wire. Other errors a callee answered keep today's form (code and message).
 */
const errInfo = (e: unknown): WireError => {
  const w = errorInfo(e, "Error");
  const refused = refusedCommit(w.message);
  // The reset fails every pending call of the shard, one whose transaction was saved in an earlier turn included.
  if (refused) w.message = `the shard ${refused}; the call may have run if it had finished before`;
  if (e instanceof ActionCallError && e.kind !== "app" && e.code === "Unavailable" && e.data !== undefined && w.data === undefined) w.data = e.data as WireData;
  return w;
};

export interface RunActionOptions {
  /** Allow internal actions (scheduler, other actions). Clients: false. */
  internal?: boolean;
  /**
   * A run the server started (a scheduled job, a cron): with no identity, `fromAuth` shards check no claim, here and
   * in the action's own `ctx.runQuery/runMutation/runAction`.
   */
  system?: boolean;
  /** `args` already went through `prepare` (defaults applied, validated): not done again. */
  prepared?: boolean;
  /** Its answer leaves as JSON (a client called it): one that has none fails, `ResultNotEncodable`. */
  asJson?: boolean;
  /** The id of the job that runs it (the same on each of the job's runs): `ctx.authAdmin`'s writes derive theirs from it. */
  job?: string;
  /** An HTTP action called it, itself or through others: it has no shard of its own to mint a token for. */
  http?: boolean;
  /**
   * Asked right before the handler runs, once its module has loaded and its arguments are good. False: it does not run
   * (`NotBegun`). Never throws.
   */
  begin?: () => boolean | Promise<boolean>;
}

/**
 * Runs actions against shards resolved by `shardApi`. One instance per request (or per alarm turn) is fine: the
 * function registry is cached per config.
 */
/**
 * `ctx.browser` without loading browser.ts until an action renders something: each method imports it on first call
 * (one chunk of the split Worker build), and `binding` reads the env as `actionBrowser`'s does.
 */
export function lazyBrowser(env: Record<string, unknown>, importBrowser: () => Promise<Pick<typeof import("./browser.ts"), "actionBrowser">> = () => import("./browser.ts")): ActionBrowser {
  let real: Promise<ActionBrowser> | undefined;
  // A rejected load is forgotten, so a transient failure is retried by the next call instead of poisoning the runner.
  const load = () => {
    if (!real) {
      const p = importBrowser().then((m) => m.actionBrowser(env));
      real = p;
      p.catch(() => {
        if (real === p) real = undefined;
      });
    }
    return real;
  };
  return {
    get binding() {
      return env.EMBER_BROWSER;
    },
    pdf: async (page, o) => (await load()).pdf(page, o),
    screenshot: async (page, o) => (await load()).screenshot(page, o),
    content: async (page, o) => (await load()).content(page, o),
  };
}

export class ActionRunner {
  /**
   * This invocation's Durable Object RPCs (catalog §6.1): every shard RPC below spends one, the catalog reader its own,
   * and the queue consumer its claim and settle (`count`).
   */
  private readonly budget: RpcBudget;
  private readonly shardApi: (shard: string) => ShardApi;
  /** Of the calls to shards on another version of the app: together they wait no longer than one would (behind.ts). */
  private readonly behind: BehindWait;

  constructor(
    private readonly config: EmberConfig,
    private readonly env: EmberEnv,
    /** Uncounted: the catalog reader spends the budget per call itself. */
    private readonly rawApi: (shard: string) => ShardApi,
    /**
     * `local`: the shard whose calls are not RPCs (an action job run by its own shard reaches it directly), so they
     * are not counted. `budget`, `behind`: an invocation's, shared by several runners (one alarm running several jobs).
     */
    private readonly o: { local?: string; budget?: RpcBudget; behind?: BehindWait; /** `local` is not the name of the object it runs in. */ misnamed?: boolean } = {},
  ) {
    this.budget = o.budget ?? invocationBudget();
    this.behind = o.behind ?? new BehindWait();
    this.shardApi = (shard) => (shard === o.local ? rawApi(shard) : counted(rawApi(shard), this.budget));
  }

  /** Whether more than half of this invocation's RPC budget is left. */
  get halfLeft(): boolean {
    return this.budget.spent < this.budget.cap / 2;
  }

  /** `api`'s calls counted against this invocation's RPC budget (the queue consumer's claim and settle). */
  count<T extends object>(api: T): T {
    return counted(api, this.budget);
  }

  /** Visibility/type check, same rules as queries and mutations (contracts.md). */
  check(fn: string, internal: boolean): { code: string; message: string } | null {
    const f = lookup(this.config).fns.get(fn);
    // Component functions (`@x/...`) are never client-callable; the app reaches them through ctx.run*.
    if (!f || (!internal && (fn.startsWith("@") || (f.type !== "httpAction" && f.visibility !== "public")))) return { code: "FunctionNotFound", message: `Function ${fn} not found` };
    if (f.type !== "action") return { code: "InvalidFunction", message: `${fn} is a ${f.type}, not an action` };
    return null;
  }

  /**
   * The checks of `run` that need no shard and no identity (visibility, type, argument defaults and validation):
   * `POST /api/action` runs them before asking the shard about the identity, so a client mistake wakes no DO. A
   * failure is the outcome `run` would give (pass it to `run` to record it); else the args to pass with `prepared`.
   */
  prepare(fn: string, args: unknown, internal = false): { ok: true; args: unknown } | { ok: false } {
    if (this.check(fn, internal)) return { ok: false };
    const f = lookup(this.config).fns.get(fn) as AnyRegisteredFunction;
    if (!lookup(this.config).scopes.scopeOfFunction(fn)) return { ok: false };
    const ready = withDefaults(f.args, args ?? {});
    return this.validate(fn, f.args, ready, "arguments") ? { ok: false } : { ok: true, args: ready };
  }

  async run(fn: string, args: unknown, shard: string, identity: Identity | null, opts: RunActionOptions & { /** The run of the action that called it. */ run?: AuthAdminRun } = {}): Promise<MutationOutcome> {
    const t = performance.now();
    const out = await this.runInner(fn, args, shard, identity, opts);
    // Rows are counted by the shard calls the action makes (recorded as their own query/mutation points).
    recordExecution(this.env, {
      fn,
      kind: "action",
      shard,
      status: out.ok ? "ok" : "error",
      ...(out.ok ? {} : { errorCode: out.error.code }),
      durationMs: performance.now() - t,
      ...(out.ok ? { bytesOut: () => stringify(out.value ?? null).length } : {}),
      timing: "wall",
    });
    return out;
  }

  private async runInner(fn: string, args: unknown, shard: string, identity: Identity | null, opts: RunActionOptions & { run?: AuthAdminRun }): Promise<MutationOutcome> {
    const denied = this.check(fn, !!opts.internal);
    if (denied) return { ok: false, error: denied };
    const scope = lookup(this.config).scopes.scopeOfFunction(fn);
    if (!scope) return fail("FunctionNotFound", `Function ${fn} not found`);
    let f: AnyRegisteredFunction;
    try {
      // A lazy action (a module of actions only, `lazyActions`): its module is imported now, on first use.
      f = await loadFunction(lookup(this.config).fns.get(fn) as AnyRegisteredFunction);
    } catch (e) {
      // A module that cannot load fails every call: `onError` hears of it like a handler's throw.
      const info = errInfo(e);
      await reportFunctionError(this.config.app?.onError, this.env, { fn, kind: "action", shard, error: info, thrown: e });
      return failWith(info);
    }
    // `check` saw the stand-in; the loaded definition gets the same rule (`lazyActions` already refuses one that
    // differs from the build's metadata: this keeps the gate here even if that check changes).
    if (f.type !== "action" || (!opts.internal && f.visibility !== "public")) return fail("FunctionNotFound", `Function ${fn} not found`);
    if (!opts.prepared) {
      args = withDefaults(f.args, args ?? {});
      const bad = this.validate(fn, f.args, args, "arguments");
      if (bad) return bad;
    }
    try {
      const system = !!opts.system && identity === null;
      const auth: AuthCtx = system ? { identity: null, system: true } : { identity };
      const as = checkShard(fn, f.shard, shard, args, auth);
      if (as && as !== auth) {
        // An operator: only its shard knows whether there is a tenant there. The action and all it calls run in operator mode.
        const occupied = await this.shardApi(shard).holdsRows(shard);
        checkShard(fn, f.shard, shard, args, auth, { occupied: () => occupied });
        identity = as.identity;
      }
      const ctx = this.ctx(shard, identity, scope, system, opts.run ?? (opts.job === undefined ? undefined : { job: opts.job, writes: new Map() }), opts.http, f.visibility === "public" ? fn : null);
      if (opts.begin && !(await opts.begin())) return fail("NotBegun", `${fn} did not run: its job is no longer this run's`);
      const value = answerOf(await runHandler((own) => f.handler({ ...own(ctx), fail: failApi(f) }, args)));
      if (f.returns) {
        const r = this.validate(fn, f.returns, value, "return value");
        if (r) return r;
      }
      if (opts.asJson) checkAnswer(fn, value);
      return { ok: true, value, version: 0 };
    } catch (e) {
      const info = errInfo(e);
      // `defineApp({ onError })`: a failed shard call was reported by its shard (or was a refusal), not again here.
      if (!(e instanceof ActionCallError)) await reportFunctionError(this.config.app?.onError, this.env, { fn, kind: "action", shard, error: info, thrown: e });
      return failWith(opts.asJson ? sendableError(info, fn) : info);
    }
  }

  private validate(fn: string, shape: Parameters<typeof validate>[0], value: unknown, what: string): MutationOutcome | null {
    const { scopes } = lookup(this.config);
    const scope = scopes.scopeOfFunction(fn) ?? scopes.root;
    // The Worker has no shard's table-number map: a foreign id (an import kept it) passes here, the shard checks it.
    const r = validate(shape, value, { tableOfId: (id) => scopes.tableOfIdIn(scope, id), acceptId: isForeignId, ...(what === "return value" && { blobs: "reference" }) });
    return r.ok ? null : failWith({ code: "ValidationError", message: `Invalid ${what} of ${fn}: ${r.path}: ${r.message}`, data: { path: r.path, issues: [{ path: r.path, message: r.message }] } });
  }

  /** A reference called from `scope` → its absolute name (own scope, a direct child's public function, a handle). */
  private resolve(scope: Scope, ref: unknown, type: "query" | "mutation" | "action" | "schedulable"): { name: string; fn: AnyRegisteredFunction } {
    let name = "?";
    try {
      const r = resolveReference(scope.path, ref as AnyFunctionReference);
      name = r.name;
      const f = checkAccess(lookup(this.config).fns, r);
      if (f.type === "httpAction") throw new ActionCallError("InvalidFunction", `${name} is an httpAction`);
      const ok = type === "schedulable" ? f.type === "mutation" || f.type === "action" : f.type === type;
      if (!ok) {
        throw new ActionCallError("InvalidFunction", type === "schedulable" ? `Cannot schedule ${name}: only mutations and actions can be scheduled` : `${name} is a ${f.type}, not a ${type}`);
      }
      return { name, fn: f };
    } catch (e) {
      if (e instanceof ActionCallError) throw e;
      const { code, message } = errInfo(e);
      throw new ActionCallError(code, type === "schedulable" && code !== "Forbidden" ? `Cannot schedule ${name}: function not found` : message);
    }
  }

  /** An ActionCtx in a component's scope (queue consumers, `email()` hooks): `path` is the install path. */
  scopedCtx(path: readonly string[], shard: string): ActionCtx {
    const { scopes } = lookup(this.config);
    const scope = scopes.scope(path);
    if (!scope) throw new ActionCallError("FunctionNotFound", `Component ${path.join("/")} is not installed`);
    if (!isValidShardName(shard)) throw new ActionCallError("bad_shard", `Invalid shard ${JSON.stringify(shard)}`);
    return this.ctx(shard, null, scope, true);
  }

  /**
   * Runs an HTTP route's httpAction (ember/http.ts or a component's router) and returns its Response. A failure's
   * `onError` report goes to `waitUntil` (the 500 does not wait for it); without one it is awaited.
   */
  async runHttp(route: HttpRoute & { scope: string[] }, request: Request, identity: Identity | null, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
    const { scopes } = lookup(this.config);
    const scope = scopes.scope(route.scope) ?? scopes.root;
    const t = performance.now();
    const label = `http:${route.method} ${route.path ?? route.pathPrefix + "*"}`;
    let shard = "global:main";
    let status = 500;
    let errorCode: string | undefined;
    try {
      shard = typeof route.shard === "function" ? route.shard(request) : (route.shard ?? "global:main");
      if (!isValidShardName(shard)) throw new ActionCallError("bad_shard", `Invalid shard ${JSON.stringify(shard)} for ${label}`);
      const ctx = this.ctx(shard, identity, scope, false, undefined, true);
      const res = await runHandler((own) => route.handler.handler(own(ctx), request));
      if (!(res instanceof Response)) throw new Error(`${label} did not return a Response`);
      status = res.status;
      return res;
    } catch (e) {
      const info = errInfo(e);
      errorCode = info.code;
      console.error(`ember: ${label} failed: ${info.code}: ${info.message}`);
      const report = e instanceof ActionCallError ? undefined : reportFunctionError(this.config.app?.onError, this.env, { fn: label, kind: "http", shard, error: info, thrown: e });
      if (report) {
        if (waitUntil) waitUntil(report);
        else await report;
      }
      return new Response(stringify({ ok: false, error: { code: "Error", message: "internal error" } }), { status: 500, headers: { "content-type": "application/json" } });
    } finally {
      recordExecution(this.env, {
        fn: label,
        kind: "action",
        shard,
        status: errorCode || status >= 500 ? "error" : "ok",
        ...(errorCode ? { errorCode } : {}),
        durationMs: performance.now() - t,
        timing: "wall",
      });
    }
  }

  /**
   * `system`: a system run's ctx (no identity): its shard calls check no `fromAuth` claim. `http`: an HTTP action's, or
   * that of an action it runs. No `ctx.tokens.mint`: the shard is only the calls' target, `global:main` by default, where
   * no token should lead. `publicFn`: the public action it is for, whoever started it: it has no `ctx.directory`.
   */
  ctx(shard: string, identity: Identity | null, scope: Scope = lookup(this.config).scopes.root, system = false, run?: AuthAdminRun, http = false, publicFn: string | null = null): ActionCtx {
    system &&= identity === null;
    const handle = this.handle(shard, identity, scope, system);
    const storage = actionStorage(this.env, shard, () => this.shardApi(shard));
    const blobs = actionBlobs(this.env, shard, () => this.shardApi(shard));
    let seen: Identity | undefined;
    /** What the action gets: its own copy (its calls go on with `identity`), the same object for the whole run. */
    const me = () => identity && (seen ??= ownIdentity(identity));
    const images = actionImages(this.config.files?.images ?? (this.env.EMBER_IMAGES as ImagesBindingLike | undefined), storage);
    return {
      ...handle,
      storage,
      blobs,
      tokens: this.tokens(scope, http ? null : shard),
      directory: indexReader({ env: this.env, manifest: this.config.schema.manifest, tables: scope.tables, forbidden: publicFn, projections: scope.path.length ? [] : (this.config.app?.projections ?? []), budget: this.budget }),
      images,
      browser: lazyBrowser(this.env as Record<string, unknown>),
      auth: {
        operator: identity?.operator ?? null,
        getUserIdentity: async () => me(),
        require: async () => {
          const who = me();
          if (!who) throw new ActionCallError("Unauthenticated", "Not signed in");
          return who;
        },
      },
      runAction: async (ref: unknown, args?: unknown, o?: { /** `runActionAs`, from a component. */ runKey?: string }) => {
        const { name } = this.resolve(scope, ref, "action");
        const of = scope.path.length && o?.runKey !== undefined ? { job: JSON.stringify([...scope.path, o.runKey]), writes: new Map() } : run;
        // (Copies both ways, as over an RPC: it runs here, and neither side may see what the other changes.)
        const out = handOver(await this.run(name, handOver(args ?? {}), shard, identity, { internal: true, ...(system ? { system } : {}), ...(of ? { run: of } : {}), ...(http ? { http } : {}) })) as MutationOutcome;
        if (!out.ok) throw callError(out.error);
        return out.value;
      },
      onShard: (other: string) => {
        if (typeof other !== "string" || !isValidShardName(other)) throw new ActionCallError("bad_shard", `Invalid shard ${JSON.stringify(other)} (expected <kind>:<key>)`);
        return this.handle(other, identity, scope, system);
      },
      shards: this.shards(identity, scope, system),
      authAdmin: authAdminCtx(() => {
        if (scope.path.length) throw new ActionCallError("InvalidFunction", "ctx.authAdmin is not available in component functions (v1, docs/design/auth-commands.md §11)");
        // Its authority is the shard's name, which the shard learned from its callers (as `sendAuthCommands` checks it).
        if (this.o.misnamed) throw new ActionCallError("Unavailable", `authAdmin: this shard is not ${shard}, the name it holds`);
        return authAdminHost({ env: this.env, hook: this.config.auth?.commands, source: shard, run, spend: () => void this.budget.spent++ });
      }),
      env: checkedEnv(appEnv(this.env as Record<string, unknown>), this.config.app?.env),
      now: Date.now(),
      // External index search (ai-indexes.ts) loads on first use: most actions never search.
      vectorSearch: (table: string, index: string, query: Parameters<typeof vectorSearch>[4]) => {
        const deps = this.searchDeps(), phys = this.phys(scope, table);
        return import("./ai-indexes.ts").then((m) => m.vectorSearch(deps, shard, phys, index, query));
      },
      aiSearch: (table: string, index: string, query: Parameters<typeof aiSearch>[4]) => {
        const deps = this.searchDeps(), phys = this.phys(scope, table);
        return import("./ai-indexes.ts").then((m) => m.aiSearch(deps, shard, phys, index, query));
      },
      ...(scope.path.length ? { component: { name: scope.key, config: scope.config } } : {}),
    } as unknown as ActionCtx;
  }

  /** `ctx.tokens` (#248): reads only this Worker's env, and makes no request. */
  private tokens(scope: Scope, shard: string | null): ActionTokens {
    return actionTokens({
      keys: () => tokenKeysOf(this.env as Record<string, unknown>),
      component: scope.path.join("/"),
      shard,
      isShard: isValidShardName,
      now: Date.now,
      onRefused: (why) => recordTokenEvent(this.env, why),
    });
  }

  /**
   * `ctx.shards` (PLAN §22 L5): the shard catalog and a bounded fan-out over it. A page reads `global:main`'s legacy
   * table, or, for a reader that knows the `buckets` layout, the merge of the occupied buckets (catalog §6.1). It is
   * retried within the invocation's Durable Object RPC budget, then throws `Unavailable` (`reason: "directory"` or
   * `"subrequests"`). `list("global")` is answered here, with no RPC.
   */
  private shards(identity: Identity | null, scope: Scope, system: boolean): ShardsApi {
    const list: ShardsApi["list"] = async (kind, o = {}) => {
      if (typeof kind !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(kind)) throw new ActionCallError("ValidationError", `ctx.shards.list: invalid shard kind ${JSON.stringify(kind)}`);
      const limit = o.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ActionCallError("ValidationError", "ctx.shards.list: limit must be an integer in 1..1000");
      if (kind === "global") return { shards: [{ shard: REPLICATED_SOURCE, kind: "global", key: "main", registeredAt: 0 }], next: null };
      // A failed page throws the reader's `Unavailable` as is: its `data.reason` reaches the caller (errorInfo).
      return readCatalogPage(this.env, dirLayoutOf(this.env), this.rawApi(REPLICATED_SOURCE), { kind }, { after: o.cursor ?? null, limit, budget: this.budget });
    };
    return {
      list,
      fanOut: (async (kind: string, ref: unknown, args: unknown, o: { concurrency?: number; limit?: number } = {}) => {
        const concurrency = o.concurrency ?? FANOUT_CONCURRENCY;
        if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > FANOUT_MAX_CONCURRENCY) {
          throw new ActionCallError("ValidationError", `ctx.shards.fanOut: concurrency must be an integer in 1..${FANOUT_MAX_CONCURRENCY}`);
        }
        if (o.limit !== undefined && (!Number.isInteger(o.limit) || o.limit < 1)) throw new ActionCallError("ValidationError", "ctx.shards.fanOut: limit must be a positive integer");
        const type = this.typeOf(scope, ref);
        const targets: string[] = [];
        for (let cursor: string | null = null; ; ) {
          // The remaining limit, not always 1000 (catalog §6.1): a smaller page reads fewer rows from each source.
          const page = await list(kind, { cursor, limit: o.limit === undefined ? 1000 : Math.min(1000, o.limit - targets.length) });
          for (const s of page.shards) if (o.limit === undefined || targets.length < o.limit) targets.push(s.shard);
          cursor = page.next;
          if (!cursor || (o.limit !== undefined && targets.length >= o.limit)) break;
        }
        const results: Array<FanOutResult<unknown>> = new Array(targets.length);
        let next = 0;
        const worker = async () => {
          for (let i = next++; i < targets.length; i = next++) {
            const shard = targets[i]!;
            const h = this.handle(shard, identity, scope, system);
            try {
              const run = (type === "query" ? h.runQuery : h.runMutation) as (fn: unknown, a: unknown) => Promise<unknown>;
              const value = await run(ref, args ?? {});
              results[i] = { shard, ok: true, value };
            } catch (e) {
              const err = e instanceof ActionCallError ? { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } : { code: errInfo(e).code, message: errInfo(e).message };
              results[i] = { shard, ok: false, error: err };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
        return results;
      }) as ShardsApi["fanOut"],
    };
  }

  /** Whether `ref` (from `scope`) is a query or a mutation (fan-out runs either). */
  private typeOf(scope: Scope, ref: unknown): "query" | "mutation" {
    try {
      const f = checkAccess(lookup(this.config).fns, resolveReference(scope.path, ref as AnyFunctionReference));
      if (f.type === "query" || f.type === "mutation") return f.type;
      throw new ActionCallError("InvalidFunction", `ctx.shards.fanOut runs a query or a mutation, not a ${f.type}`);
    } catch (e) {
      if (e instanceof ActionCallError) throw e;
      const { code, message } = errInfo(e);
      throw new ActionCallError(code, message);
    }
  }

  /** Logical table of `scope` → physical (unknown names pass through: the search reports them). */
  private phys(scope: Scope, table: string): string {
    return scope.tables.get(table) ?? (scope.path.length ? `${scope.prefix}${table}` : table);
  }

  private searchDeps(): SearchDeps {
    return { env: indexEnv(this.config, this.env), manifest: this.config.schema.manifest, rpc: (s) => this.shardApi(s) };
  }

  /**
   * A function of the app, called from outside its functions: a callback of Better Auth (`onShard` of `@freecorps/ember-auth`). As a
   * scheduled function calls it: with no identity, internal functions too. `key`: a mutation that succeeded under it before
   * answers what it answered then, and does not run again.
   */
  async callFromOutside(shard: string, kind: "query" | "mutation", ref: unknown, args: unknown, key?: string): Promise<unknown> {
    if (typeof shard !== "string" || !isValidShardName(shard)) throw new ActionCallError("bad_shard", `Invalid shard ${JSON.stringify(shard)} (expected <kind>:<key>)`);
    if (key !== undefined && (kind !== "mutation" || typeof key !== "string" || !key || key.length > MAX_CALL_KEY)) throw new ActionCallError("ValidationError", `key: only a mutation takes one, a string of 1 to ${MAX_CALL_KEY} characters`);
    const app = this.handle(shard, null, lookup(this.config).scopes.root, true, key);
    return ((kind === "query" ? app.runQuery : app.runMutation) as (ref: unknown, args: unknown) => Promise<unknown>)(ref, args);
  }

  private handle(shard: string, identity: Identity | null, scope: Scope, system = false, key?: string): ShardHandle {
    const api = () => this.shardApi(shard);
    // An action job that its own shard runs calls it with no RPC: without copies it would have the shard's cached results.
    const own = <T>(x: T): T => (shard === this.o.local ? (handOver(x) as T) : x);
    // (An RPC's clone keeps the members that are `undefined`: `{ ...defaults, ...row }` would not be what it is anywhere else.)
    const answered = (out: MutationOutcome): MutationOutcome => (shard === this.o.local ? own(out) : dropUndefined(out));
    const unwrap = (out: MutationOutcome) => {
      if (!out.ok) throw callError(out.error);
      return out.value;
    };
    const schedule = async (runAt: number, ref: unknown, args: unknown): Promise<string> => {
      const { name, fn: f } = this.resolve(scope, ref, "schedulable");
      const bad = this.validate(name, f.args, args ?? {}, "arguments");
      if (bad && !bad.ok) throw callError(bad.error);
      if (!Number.isFinite(runAt)) throw new ActionCallError("ValidationError", "Scheduled time must be a finite number");
      const jobId = makeId("job", Date.now(), Math.random);
      const job = { fn: name, args: own(args ?? {}), kind: f.type as "mutation" | "action", runAt, jobId };
      const r = await this.behind.ask(() => api().enqueueJob(shard, job, callerVersion(this.env).codeVersion), (x) => x.behind !== undefined);
      if (r.behind) throw callError(r.behind);
      return r.id ?? jobId;
    };
    const scheduler: ActionScheduler = {
      runAfter: (delayMs: number, ref: unknown, args?: unknown) => schedule(Date.now() + Math.max(0, delayMs), ref, args),
      runAt: (ts: number | Date, ref: unknown, args?: unknown) => schedule(ts instanceof Date ? ts.getTime() : ts, ref, args),
      cancel: (id: string) => api().cancelJob(shard, id),
      get: (id: string) => api().getScheduled(shard, id),
      list: (o?: ListScheduledOptions) => api().listScheduled(shard, o ?? {}),
    } as ActionScheduler;
    // Each call is recorded here with the wall time around the RPC (`timing: "rpc"`, metrics.ts).
    const call = async (kind: "query" | "mutation", ref: unknown, args: unknown, asGiven = false) => {
      const { name: fn } = this.resolve(scope, ref, kind);
      const t0 = performance.now();
      const given = own(args ?? {});
      const out = await this.behind.ask(
        () => api()[kind](shard, fn, given, identity, true, { caller: true, ...callerVersion(this.env), ...(system ? { system } : {}), ...(asGiven ? { asGiven } : {}), ...(key !== undefined ? { dedupKey: `outside:${fn}:${key}` } : {}) }),
        (o) => o.behind === true,
      );
      recordCall(this.env, kind, fn, shard, out, performance.now() - t0);
      return unwrap(answered(out));
    };
    return {
      shard,
      runQuery: ((ref: unknown, args?: unknown, o?: { /** `runQueryAsGiven`, from a component. */ asGiven?: true }) => call("query", ref, args, !!scope.path.length && o?.asGiven === true)) as ShardHandle["runQuery"],
      runMutation: ((ref: unknown, args?: unknown) => call("mutation", ref, args)) as ShardHandle["runMutation"],
      scheduler,
    };
  }
}
