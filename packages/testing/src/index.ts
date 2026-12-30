// `@freecorps/ember-testing` (docs/design/dx.md §3.12): test an Ember app in Node, with the real engine over node:sqlite
// (no workerd, no network), typed through the generated `api`:
//
//   const t = emberTest({ schema, modules: { messages, rooms } });
//   const id = await t.mutation(api.messages.send, { roomId, body: "hi" });
//   expect(await t.query(api.messages.list, { roomId })).toHaveLength(1);
//   const e = await expectError(t.mutation(api.messages.send, { roomId, body: "" }), api.messages.send, "EmptyMessage");
//   await t.withIdentity({ subject: "ana" }).mutation(api.rooms.create, { name: "general" });
//   await t.finishScheduled();   // runs the jobs the mutations scheduled, in time order
//
// One shard per name (`<kind>:<key>`), created on first use: calls route like the client does (the function's routing
// argument or, for `fromAuth`, the claim of `withIdentity`'s identity, the `shard` option, else `defaultShard`). Actions run in-process with `ctx.runQuery` / `ctx.runMutation` /
// `ctx.runAction` / the scheduler / `ctx.env` / `ctx.storage` (in memory, storage.ts); Vectorize, AI Search, images and the
// browser are not emulated. Components: pass `app` (`ember/ember.config.ts`'s default export) and they are composed in,
// as the Worker does. `t.measure(fn)` / `t.lastStats()` give the engine's usage counters; `t.close()` (or `using t =
// emberTest(...)`) frees the SQLite databases.

import { AsyncLocalStorage } from "node:async_hooks";

import {
  authAdminCtx,
  actionRun,
  checkAccess,
  checkShard,
  outsideIdentity,
  composeApp,
  createEngine,
  directoryReader,
  jobFailedNotice,
  makeId,
  isRuntimeFunction,
  resolveReference,
  scopesOf,
  splitFunctionName,
  SYSTEM_AUTH,
  failApi,
  compareCodePoints,
  errorFromWire,
  answerCopy,
  checkAnswer,
  errorInfo,
  sendableError,
  type WireError,
  flattenFunctions,
  getFunctionName,
  answerOf,
  dropUndefined,
  handOver,
  isAppError,
  matchRoute,
  type HttpRouter,
  isTriggersDefinition,
  isUnsetUndefined,
  coalesceReplicaRows,
  readReplicaPull,
  replicaApplyFunction,
  receivesReplicated,
  replicatedGroupOf,
  replicatedSnapshot,
  seededRandom,
  outsideAction,
  ownIdentity,
  setActionScope,
  replicatedTablesOf,
  syncRun,
  REPLICATED_SOURCE,
  shardKindOf,
  schemaInService,
  type RowChange,
  type ReplicaRow,
  type AnyRegisteredFunction,
  type AppDefinition,
  type ReplicaTableSpec,
  type Engine,
  type Identity,
  type GenericShards,
  type GenericTables,
  type Job,
  type Limits,
  type MutationCtx,
  type ScheduledFunction,
  type ScheduledFunctionState,
  type ScheduledReader,
  type SchemaDefinition,
  type TriggersDefinition,
  type Usage,
  actionTokens,
  tokenKeys,
  type TokenVerifyOptions,
  type VerifiedToken,
} from "@freecorps/ember-server";
import { createNodeSqliteDriver, rememberManifestHashes } from "@freecorps/ember-server/testing";
import {
  FUNCTION_NAME,
  FUNCTION_SHARD,
  getFunctionShard,
  routeShard,
  withDefaults,
  validate,
  type AnyFunctionReference,
  type ArgsAndOptions,
  type ErrorSpec,
  type FunctionErrors,
  type FunctionReference,
  type ShardSpec,
  type Visibility,
} from "@freecorps/ember-values";
import { collectFiles, convexSigner, memoryBlobs, MemoryBucket, memoryStorage, serveStorage, STORAGE_ORIGIN, testBlobUrls, testSigner } from "./storage.ts";
import { harnessCatalog } from "./catalog-layout.ts";
import { harnessReplicas } from "./replicas-layout.ts";
import { HarnessDirectory } from "./directory.ts";
import { exported } from "./exported.ts";
import { activeEnv, openHarnessEnv } from "./harness-env.ts";
import { ALONE, APPLY_ROWS, AUTH_HOST, CALL_APP, type AuthHost, type AuthRun, blobsOf, CTX_CALLS, type CtxCalls, DUE, ENV_OPEN, FILE_RULES, type FileRules, type FileRulesDefault, HELD_WAIT, type HeldEnd, type HeldKind, type HeldRunner, HeldRuns, type OfAnyApp, RUN_ACTION, RUN_HELD, SHARD } from "./held-run.ts";
import { systemReader } from "./system-tables.ts";
import { fromTemplate, keepTemplate, templateKey, weightOf } from "./template.ts";
import { thrown } from "./thrown.ts";
import { HarnessDue, type DueRow } from "./due.ts";

export type { DueRow } from "./due.ts";

rememberManifestHashes();

/** Which action runs, for `syncValue`: the runtime's scope (singletons.ts there). A query or a mutation it calls is in none. */
setActionScope(new AsyncLocalStorage<object | undefined>());

type Ref<T extends "query" | "mutation" | "action"> = FunctionReference<T, Visibility, object, unknown, ErrorSpec, ShardSpec | null>;
type Options = { shard?: string };

export interface EmberTestOptions {
  schema: SchemaDefinition<GenericTables, GenericShards>;
  /** The app's modules by path (`{ messages, "chat/rooms": rooms }`), as `import * as messages from "../ember/messages"`. */
  modules: Record<string, object>;
  /**
   * `ember/triggers.ts`'s default export (`defineTriggers({...})`). Default: `modules.triggers.default` when
   * `modules` has the triggers module (`import * as triggers from "../ember/triggers"`).
   */
  triggers?: TriggersDefinition;
  /** Shard of calls that name none and do not route. Default `global:main`. */
  defaultShard?: string;
  /**
   * `ctx.env` of actions, and what the module-level `env` of `./_generated/server` reads once this harness is created
   * (it is one per process: the most recently opened harness given `env` that is still open wins, in whatever order
   * harnesses close; with none open, the source from before the first one, by default `process.env`).
   */
  env?: Record<string, unknown>;
  /**
   * `ember/ember.config.ts`'s default export (`defineApp().use(component, ...)`): its components are composed in, and
   * actions resolve references from their own scope (a component's `"lib:x"`, `components.x.lib.y`, handles).
   */
  app?: AppDefinition;
  /** Start of the test clock (ms). Default: a fixed instant, so `_creationTime`s are reproducible. */
  now?: number;
  /**
   * Project limits, as `defineApp({ limits })` (functions' own `limits` apply over them). Default: `app`'s
   * (`defineApp({ limits })`, as the Worker uses them); set both and these win, key by key.
   */
  limits?: Partial<Limits>;
  /**
   * An outside clock instead of the harness's own (`() => Date.now()`, so vitest fake timers drive it): `now` is
   * ignored and `advance` throws (move your clock, then `runScheduled`). Used by `convexTest`.
   */
  clock?: () => number;
  /** Called with each job a call schedules (after the call returns), e.g. to arm a timer for it. */
  onSchedule?: (job: Job & { shard: string }) => void;
  /** `ember/http.ts`'s default export (`httpRouter()`), for `fetch`. */
  http?: HttpRouter;
  /**
   * Replica tables (contracts.md "Cross-shard replication"), as the Worker adds them: `authReplicaTables(authConfig)` of
   * `@freecorps/ember-auth` for Better Auth organizations. Read-only for functions; fill them with `t.seedReplica`.
   */
  replicas?: ReplicaTableSpec[];
}

/**
 * What a run used, from the engine's own counters (the ones `limits` are checked against): SQLite rows read and
 * written, and documents read. Summed over every query and mutation the run executed (an action's `ctx.runQuery` /
 * `ctx.runMutation` included).
 */
export interface ExecutionStats {
  rowsRead: number;
  rowsWritten: number;
  documentsRead: number;
}

/** An application error of `F`, as a test sees it (code and typed data). */
export type AppErrorOf<S> = S extends ErrorSpec<infer C, infer D> ? Error & { readonly kind: "app"; readonly code: C; readonly data: D } : never;

/**
 * What the session store answers about a caller, for the `sensitive` mutations and actions, which ask it at every call.
 * `null`: the session ended (they are refused, `unauthenticated`). An identity: what differs now from the token, such as a
 * role that changed (they run with it; a claim that is not there is the token's, one that is `undefined` is gone). Every
 * other function goes on with what the token says.
 */
export type SessionNow = Partial<Identity> | null;

export interface EmberTest {
  query<Q extends Ref<"query">>(ref: Q, ...rest: ArgsAndOptions<Q, Options>): Promise<Q["_returnType"]>;
  mutation<M extends Ref<"mutation">>(ref: M, ...rest: ArgsAndOptions<M, Options>): Promise<M["_returnType"]>;
  action<A extends Ref<"action">>(ref: A, ...rest: ArgsAndOptions<A, Options>): Promise<A["_returnType"]>;
  /**
   * The same harness (same data and clock) calling as `identity`, which is what the caller's token says. `session`: what the
   * session store says at the same moment (`SessionNow`), which only a `sensitive` function asks.
   */
  withIdentity(identity: Identity | { subject: string; claims?: Record<string, unknown> }, now?: { session?: SessionNow | undefined }): EmberTest;
  /** Runs `fn` in a mutation on `shard` (default: the default shard): set up or inspect data directly. */
  run<R>(fn: (ctx: OfAnyApp<MutationCtx>) => R, opts?: Options): Promise<R>;
  /** Jobs scheduled and not run yet, soonest first. */
  scheduled(): ReadonlyArray<Job & { shard: string }>;
  /**
   * Advances the clock by `ms`, running on the way, in time order, the jobs due by then (and what they schedule, while
   * due) and the due turns of `.due()` indexes. Returns how many jobs ran.
   */
  advance(ms: number): Promise<number>;
  /**
   * Runs every scheduled job (the clock jumps to each), until none is left (at most `maxJobs`). Returns how many ran.
   * On the way it delivers the `.due()` rows due before each job, each at its own time (at a tie the job runs first), at
   * most `maxJobs` turns between two jobs. A row due after the last job stays: the clock goes there with `advance`.
   */
  finishScheduled(maxJobs?: number): Promise<number>;
  /** Runs the scheduled job `id` now, if it is still pending (false: unknown, cancelled or already run). */
  runScheduled(id: string): Promise<boolean>;
  /**
   * Calls the app's HTTP routes (`EmberTestOptions.http`) and its components' (mounted under `/<install>`, each in the
   * component's scope): `fetch("/webhook", { method: "POST", body })`. The path may carry a query string; the origin
   * is ignored. Runs the route's httpAction with this harness's identity.
   */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** The current test clock (ms). */
  now(): number;
  /** The engine of a shard (`migrate()`d), for anything else. */
  engine(shard?: string): Engine;
  /**
   * Writes rows into a replica table of a shard (default: the default shard) as its source's replication would:
   * `{ id, ...fields }` upserts by `id` (the source id), `{ id, delete: true }` removes. Reactive like a delivery.
   */
  seedReplica(table: string, rows: ReadonlyArray<Record<string, unknown> & { id: string | number }>, opts?: Options): Promise<void>;
  /**
   * Delivers what `global:main` wrote to its `.replicated()` tables to every other shard of the harness (a shard's
   * first sync is a full copy; until then it reads an empty table and `replicaStatus` says `pending`), as the runtime
   * does in the background. `finishScheduled` and `advance` sync first too. Returns the rows applied.
   */
  syncReplicas(): Promise<number>;
  /** Due indexes (`.index(...).due(field, handler)`): `advance` and `finishScheduled` run their turns too. */
  due: {
    /**
     * Runs the due turns of every shard the test has used until no row is due at the current clock (which does not
     * move). Returns how many batches ran. With an outside clock (`options.clock`), the only way to run them besides
     * `finishScheduled`.
     */
    run(): Promise<number>;
    /**
     * The rows a delivery left behind (of `shard`, default all): to be retried, parked after their last attempt, or
     * leased to a job. A due handler that throws does not fail `advance`: its error is `lastError` here.
     */
    rows(shard?: string): DueRow[];
  };
  /**
   * Runs `fn` and returns what it returned with the usage of every query and mutation it ran through this harness
   * (nested in actions, and scheduled jobs it ran with `finishScheduled`/`advance` too): `const { stats } = await
   * t.measure(() => t.query(api.messages.list, { roomId })); expect(stats.rowsRead).toBeLessThan(50)`. Concurrent
   * calls outside `fn` do not count.
   */
  measure<R>(fn: () => R | PromiseLike<R>): Promise<{ value: Awaited<R>; stats: ExecutionStats }>;
  /**
   * The usage of the last call that finished (`query`, `mutation`, `action`, `run`, `fetch`, or the last scheduled
   * job `finishScheduled`/`advance`/`runScheduled` ran), or null before any.
   */
  lastStats(): ExecutionStats | null;
  /** The shard catalog that `ctx.shards` reads (docs/design/catalog.md §9.6), and the global indexes of `ctx.directory`. */
  directory: {
    /**
     * From now on a mutation's changes to global indexes wait in their shard, as in the moments after a commit, and
     * `ctx.directory.lookup` does not see them. Without it, each lookup sees everything committed before.
     */
    hold(): void;
    /** Delivers every change that waits. After `hold()`, later ones wait for the next `deliver()`. */
    deliver(): Promise<void>;
    /**
     * The next `n` catalog reads (`ctx.shards.list` pages, `fanOut`'s listing; not `list("global")`, answered without
     * one) and `ctx.directory.lookup`s throw `Unavailable` with `data.reason` (default `"directory"`, a page whose buckets cannot be read;
     * `"subrequests"`, a page the invocation's subrequest budget stopped).
     */
    failNext(n: number, reason?: "directory" | "subrequests"): void;
    /**
     * The next `n` registrations of gated shards fail (catalog §5, W1): a shard's first mutation, or an attempt at the
     * end of its backoff period. The harness runs today's `global` layout: only a `.e2ee()` schema's shards are gated,
     * and the mutation fails with `Unavailable` (Z12). Under the bucketed layout (this repository's own tests only,
     * through an internal module), `t.mutation` stays pending (held, as a client's mutation is held and resent) until
     * `t.advance` reaches the end of the period (1 s, doubling up to 60 s; with `options.clock`, `t.runScheduled` or the
     * shard's next call once that clock passed it) and the attempt there succeeds, then commits
     * in call order; an action's `ctx.runMutation` throws `Unavailable` with `data: { reason: "registration",
     * retryAfterMs }`; a scheduled mutation waits 30 s.
     */
    failRegistration(n: number): void;
  };
  /** Routable tokens (`ctx.tokens`). The harness has a secret of its own; they expire by its clock (`advance`). */
  tokens: {
    /** `ctx.tokens.verify` of the app's own functions, from outside any function. */
    verify(token: unknown, options: TokenVerifyOptions): Promise<VerifiedToken>;
    /** A new key generation, as `ember keys rotate --tokens`: older tokens keep working. `emergency`: they stop. */
    rotate(o?: { emergency?: boolean }): void;
  };
  /**
   * Frees the harness: closes its SQLite databases, drops pending jobs and stored files. Later calls throw. Also
   * `using t = emberTest(...)`, or `await using` to wait for calls still running first.
   */
  close(): void;
  [Symbol.dispose](): void;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The due batches of one call, at one time: more have no end. */
const MAX_DUE_BATCHES = 10_000;
/** The runtime's `isValidShardName`. */
const isShardName = (s: string): boolean => /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/.test(s);

export function emberTest(options: EmberTestOptions): EmberTest {
  let own = options.now ?? 1_700_000_000_000;
  const external = options.clock;
  const now = (): number => (external ? external() : own);
  /** Moves the harness clock forward (no-op with an outside clock: it is the caller's). */
  const reach = (t: number) => {
    if (!external) own = Math.max(own, t);
  };
  const defaultShard = options.defaultShard ?? "global:main";
  const internals = options as { [ENV_OPEN]?: true; [CTX_CALLS]?: CtxCalls };
  // (Without `env`, and after a `convexTest` that is still open: that one's rule for a var that is not set is not this one's.)
  const restoreEnv = !internals[ENV_OPEN] && (options.env || isUnsetUndefined(activeEnv().source)) ? openHarnessEnv(options.env, false) : undefined;
  /** `ctx.env`: the same object in every action, as in a Worker's isolate. */
  const actionEnv = options.env ?? {};
  const engines = new Map<string, Engine>();
  /** `EMBER_TOKEN_SECRET`'s generations (`t.tokens.rotate`), the same in every run: nothing here is secret. */
  let tokenSecrets: Array<[number, string]> = [[0, "ember-testing-token-secret-generation-0"]];
  const tokensOf = (component: string, shard: string | null) => actionTokens({ keys: () => tokenKeys(tokenSecrets), component, shard, isShard: isShardName, now });
  /** Each shard's catalog `registeredAt`: the test clock's time of its first touch (deterministic, catalog W23). */
  const touched = new Map<string, number>();
  /** Catalog reads left to fail (`t.directory.failNext`). */
  let failReads = 0;
  let failReason: "directory" | "subrequests" = "directory";
  // The registration gate (catalog §5, §9.6): registered shards, runs left to fail, each shard's failure state (no
  // jitter: deterministic) and its held mutations, in call order.
  const layout = harnessCatalog.layout;
  const registered = new Set<string>();
  let failRegs = 0;
  const failing = new Map<string, { backoff: number; until: number }>();
  /** `convexTest`'s `t.run`, one transaction across its awaits: what reads or writes a shard waits for the open one. */
  const runs = new HeldRuns();
  /** Held client mutations per shard, in call order, each with the usage collector of the call that sent it. */
  const held = new Map<string, Array<{ run: () => unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void; usage: Collector | undefined }>>();
  /** One registration run (the in-shard attempts, or a period's attempt): true once registered. */
  const registerRun = (shard: string): boolean => {
    if (failRegs > 0) {
      failRegs--;
      if (layout === "buckets") {
        const prev = failing.get(shard)?.backoff ?? 0;
        const backoff = prev ? Math.min(prev * 2, 60_000) : 1_000;
        failing.set(shard, { backoff, until: now() + backoff });
      }
      return false;
    }
    registered.add(shard);
    failing.delete(shard);
    return true;
  };
  /** Whether `shard` may commit now: true, or the remaining period (ms; 0 in `global`, where a failure is final). */
  const admit = (shard: string): true | number => {
    if (registered.has(shard) || shard === REPLICATED_SOURCE || !shardKindOf(shard)) return true;
    if (layout === "global" && !Object.values(schema.manifest.tables).some((t) => (t as { e2ee?: unknown }).e2ee !== undefined)) return true;
    const f = failing.get(shard);
    if (f && now() < f.until) return f.until - now();
    return registerRun(shard) || Math.max(0, (failing.get(shard)?.until ?? now()) - now());
  };
  const gateError = (shard: string, wait: number) =>
    layout === "global"
      ? errorFromWire({ code: "Unavailable", message: `ember: ${shard} is not in ${REPLICATED_SOURCE}'s shard catalog yet (its registration failed); nothing was written, retry` })
      : errorFromWire({ code: "Unavailable", message: `ember: ${shard} is not registered in the shard catalog yet; nothing was written, retry`, data: { reason: "registration", retryAfterMs: wait } });
  /** A scheduled mutation the gate refused (it waits `CATALOG_JOB_RETRY_MS`, 30 s, as in the runtime). */
  class Deferred extends Error {}
  const hold = <T>(shard: string, run: () => T): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const q = held.get(shard) ?? [];
      q.push({ run, resolve: resolve as (v: unknown) => void, reject, usage: usageScope.getStore() });
      held.set(shard, q);
    });
  /**
   * What `shard` holds, released once its period is over and that period's one attempt registers it (never a second
   * registration for the same flush): the held mutations commit in call order, each counted in its own call's usage.
   * True when nothing is held any more.
   */
  const release = (shard: string): boolean => {
    const q = held.get(shard);
    if (!q) return true;
    if (!registered.has(shard)) {
      const f = failing.get(shard);
      if (f && now() < f.until) return false;
      if (!registerRun(shard)) return false;
    }
    held.delete(shard);
    for (const h of q) {
      try {
        h.resolve(h.usage ? usageScope.run(h.usage, h.run) : h.run());
      } catch (e) {
        h.reject(e);
      }
    }
    return true;
  };
  /**
   * Runs `run` through the gate as `caller` sees it: a client's mutation is held (`buckets`), the others refused. A
   * shard that holds mutations releases them first (call order): a later client mutation queues behind them, and any
   * other caller runs only once they are released.
   */
  const gated = <T>(shard: string, caller: "client" | "rpc" | "job", run: () => T): T | Promise<T> => {
    if (held.has(shard)) {
      if (caller === "client") {
        const p = hold(shard, run);
        release(shard);
        return p;
      }
      if (release(shard)) return run();
      if (caller === "job") throw new Deferred();
      throw gateError(shard, Math.max(0, (failing.get(shard)?.until ?? now()) - now()));
    }
    const ok = admit(shard);
    if (ok === true) return run();
    if (caller === "job") throw new Deferred();
    if (caller === "rpc" || layout === "global") throw gateError(shard, ok);
    return hold(shard, run);
  };
  /** The end of each holding shard's period: one attempt each; a success commits what it held, in order. */
  const gateTick = () => {
    for (const shard of [...held.keys()]) release(shard);
  };
  /** The earliest end of a holding shard's period, or Infinity. */
  const nextGateAt = (): number => {
    let t = Infinity;
    for (const shard of held.keys()) t = Math.min(t, failing.get(shard)?.until ?? now());
    return t;
  };
  const composed = options.app ? composeApp({ schema: options.schema, functions: options.modules, app: options.app, http: options.http ?? null }) : null;
  /**
   * App routes, then the components' under their mounts (each runs in its own scope), as the Worker matches them. Read
   * at each request: a route added to the app's router after `emberTest()` still matches, as before.
   */
  const componentRoutes = composed ? composed.routes.filter((r) => r.scope.length > 0) : [];
  const routesNow = () => [...(options.http?.routes ?? []).map((r) => ({ ...r, scope: [] as string[] })), ...componentRoutes];
  // Components first (their tables join the app's), then the replica tables, as the Worker builds it.
  const schema = schemaInService(composed?.schema ?? options.schema, { replicas: options.replicas, projections: options.app?.projections });
  const applier = replicaApplyFunction(() => schema.manifest);
  /** Seeds count as one source each, with their own increasing seq. */
  const seeded = new Map<string, number>();
  const functions: object = composed?.functions ?? options.modules;
  const fns = flattenFunctions(functions);
  /** A reference as an action in `scope` names it (own scope, a direct child's public function, a handle). */
  const resolve = (scope: readonly string[], ref: unknown): string => {
    const r = resolveReference(scope, ref as AnyFunctionReference | string);
    if (r.via === "child" || isRuntimeFunction(r.name)) checkAccess(fns, r);
    return r.name;
  };
  const drivers = new Map<string, ReturnType<typeof createNodeSqliteDriver>>();
  /** What the databases weigh, for V8 to see (template.ts). */
  const weights: ArrayBuffer[] = [];
  /** The R2 bucket of `ctx.storage` (storage.ts). */
  const bucket = new MemoryBucket();
  let closed = false;
  /** Top-level calls not settled yet (`await using` waits for them). */
  const inFlight = new Set<Promise<unknown>>();
  // Usage (`measure` / `lastStats`): each top-level call and each `measure` opens a collector in the async context;
  // an engine run adds its usage to every collector up the chain, so concurrent calls never mix.
  type Collector = ExecutionStats & { call: boolean; parent: Collector | undefined };
  const usageScope = new AsyncLocalStorage<Collector>();
  let last: ExecutionStats | null = null;
  const record = (u: Usage | undefined) => {
    if (!u) return;
    for (let c = usageScope.getStore(); c; c = c.parent) {
      c.rowsRead += u.rowsRead;
      c.rowsWritten += u.rowsWritten;
      c.documentsRead += u.documentsRead;
    }
  };
  const statsOf = (c: Collector): ExecutionStats => ({ rowsRead: c.rowsRead, rowsWritten: c.rowsWritten, documentsRead: c.documentsRead });
  // `parent` is explicit: a job whose walk found no `measure` above has none (a default would hand it the caller's).
  const collector = (call: boolean, parent: Collector | undefined): Collector => ({ rowsRead: 0, rowsWritten: 0, documentsRead: 0, call, parent });
  /**
   * A call from the test (not one nested in a running action): its own collector, `lastStats` when it settles.
   * `job`: a scheduled job, always a call of its own, even when its timer (convexTest) carries the async context of the
   * call that scheduled it; only the `measure`s around count it too.
   */
  const tracked = <R>(fn: () => Promise<R>, job = false): Promise<R> => {
    if (closed) return Promise.reject(new Error("emberTest: this harness is closed (t.close())"));
    let parent = usageScope.getStore();
    if (job) while (parent?.call) parent = parent.parent;
    else for (let c = parent; c; c = c.parent) if (c.call) return fn();
    const c = collector(true, parent);
    const p = usageScope.run(c, fn).finally(() => {
      last = statsOf(c);
      inFlight.delete(p);
    });
    inFlight.add(p);
    return p;
  };
  // `.replicated()` tables: global:main's changes, in order, and how far each other shard got.
  const replicated = new Set(replicatedTablesOf(schema.manifest));
  const bcast: ReplicaRow[] = [];
  const bcastAt = new Map<string, { scanned: number; delivered: number }>();
  /** What each `t.run` that goes on has written after its commit and is not logged yet. */
  const lateRuns = new Set<() => void>();
  /** Before anything else is logged, or reads the log: a row that both wrote ends as the last of them left it. */
  const logLate = () => {
    for (const log of lateRuns) log();
  };
  const logChanges = (shard: string, changes: readonly RowChange[]) => {
    logLate();
    logNow(shard, changes);
  };
  const logNow = (shard: string, changes: readonly RowChange[]) => {
    due.onChanges(shard, changes);
    globalIndexes.onChanges(shard, changes);
    logReplicated(shard, changes);
  };
  const logReplicated = (shard: string, changes: readonly RowChange[]) => {
    if (shard !== REPLICATED_SOURCE || !replicated.size) return;
    for (const c of changes) {
      if (!replicated.has(c.table)) continue;
      bcast.push({ seq: bcast.length + 1, table: c.table, id: c.id, op: c.after ? "upsert" : "delete", ...(c.after ? { doc: structuredClone(c.after) as Record<string, unknown> } : {}) });
    }
  };
  const globalIndexes = new HarnessDirectory(schema.manifest, now, options.app?.projections, logLate);
  const jobs: Array<Job & { shard: string }> = [];
  /** Every job scheduled so far and its state, for `ctx.scheduler.get/list` (kept for the whole test). */
  const history = new Map<string, ScheduledFunction & { shard: string }>();
  let seq = 0;
  const fromModules = exported(options.modules.triggers, "default");
  const triggers = options.triggers ?? (isTriggersDefinition(fromModules) ? fromModules : undefined);
  const setState = (id: string, state: ScheduledFunctionState) => {
    const h = history.get(id);
    if (!h) return;
    const done = state.kind === "success" || state.kind === "failed" || state.kind === "canceled";
    // An attempt is charged when it ends, as in the runtime: a job on its first run reads `attempts: 0`.
    const charged = h.state.kind === "inProgress" && (state.kind === "success" || state.kind === "failed");
    history.set(id, { ...h, state, ...(done ? { completedTime: now() } : {}), ...(charged ? { attempts: h.attempts + 1 } : {}) });
  };
  const readerOf = (shard: string): ScheduledReader => ({
    get: (id) => {
      const h = history.get(id);
      if (!h || h.shard !== shard) return null;
      const { shard: _s, ...job } = h;
      return structuredClone(job);
    },
    list: ({ state, limit }) =>
      [...history.values()]
        .filter((h) => h.shard === shard && (!state || h.state.kind === state))
        .slice(0, limit)
        .map(({ shard: _s, ...job }) => structuredClone(job)),
  });

  /** Held mutations wait on a period nothing ends once the harness closes: each rejects. */
  const rejectHeld = () => {
    for (const q of held.values()) for (const h of q) h.reject(new Error("emberTest: this harness is closed (t.close())"));
    held.clear();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    restoreEnv?.();
    jobs.length = 0;
    rejectHeld();
    for (const d of drivers.values()) {
      try {
        d.close();
      } catch {
        // already closed
      }
    }
    drivers.clear();
    weights.length = 0;
    globalIndexes.close();
    engines.clear();
    bucket.clear();
  };

  /** The app's limits (`defineApp({ limits })`), with `options.limits` over them. */
  // An `undefined` override does not erase the app's value (the engine would fall back to its default).
  const overrides = Object.fromEntries(Object.entries(options.limits ?? {}).filter(([, v]) => v !== undefined));
  const limits = options.app || options.limits ? { ...options.app?.limits, ...overrides } : undefined;

  const ownRules = options.app?.storage;
  const rulesDefault = (options as { [FILE_RULES]?: FileRulesDefault })[FILE_RULES];
  const fileIds = ownRules?.fileIds ?? rulesDefault?.fileIds ?? "shared";
  const fileRules: FileRules = {
    fileIds,
    unreferenced: ownRules?.unreferenced ?? rulesDefault?.unreferenced ?? "collect",
    // (Never with ids that several may hold, as `defineApp` says.)
    deleteInUse: ownRules?.deleteInUse ?? (fileIds === "unique" ? rulesDefault?.deleteInUse : undefined) ?? "refuse",
  };
  const known = ownRules?.knownUploads ? { knownUploads: ownRules.knownUploads } : {};
  const signer = rulesDefault?.signer ?? testSigner;
  const told = (rule: keyof FileRules) => void (ownRules?.[rule] ?? rulesDefault?.told(rule));
  const onDelete = (_id: string, found: "named" | "unnamed" | "none") => void (found !== "unnamed" && told("deleteInUse"));
  const collect = (shard: string) => collectFiles(drivers.get(shard)!, shard, bucket, now(), { ...fileRules, told, signer });

  const engineOf = (shard: string): Engine => {
    if (closed) throw new Error("emberTest: this harness is closed (t.close())");
    let e = engines.get(shard);
    if (!e) {
      const driver = createNodeSqliteDriver();
      drivers.set(shard, driver);
      e = createEngine({
        schema,
        functions,
        driver,
        now,
        random: seededRandom(++seq),
        shardName: () => shard,
        ...(triggers ? { triggers } : {}),
        scheduledFunctions: readerOf(shard),
        // `ctx.storage` of queries and mutations over the shard's `_files`, with the test deployment's URLs.
        storage: { shard: () => shard, signer, blobUrls: testBlobUrls, ...fileRules, ...known, onDelete },
        tokens: () => tokenKeys(tokenSecrets),
        ...(limits ? { limits } : {}),
        ...(authHost ? { authShards: authHost.shards } : {}),
        anyOperatorToken: true,
      });
      // (Migrated already, it only reads what it has.)
      const template = templateKey(schema, shard);
      const copied = fromTemplate(driver.db, template);
      e.migrate();
      if (!copied) keepTemplate(driver.db, template);
      weights.push(weightOf(driver.db));
      engines.set(shard, e);
      globalIndexes.opened(shard, driver, e);
      if (!touched.has(shard)) touched.set(shard, now());
    }
    return e;
  };

  const shardOf = (ref: AnyFunctionReference | string, args: unknown, explicit: string | undefined, identity: Identity | null): string => {
    const name = getFunctionName(ref);
    // A reference by name routes by the registered function's `fromAuth` claim too.
    const own = fns.get(name);
    const spec = (typeof ref === "string" ? undefined : getFunctionShard(ref)) ?? (own && own.type !== "httpAction" && own.shard?.fromClaim !== undefined ? own.shard : undefined);
    const s = routeShard({ [FUNCTION_NAME]: name, [FUNCTION_SHARD]: spec } as unknown as AnyFunctionReference, args, explicit, defaultShard, identity?.claims);
    if (!s) {
      if (spec?.fromClaim !== undefined) {
        if (!identity) throw errorFromWire({ code: "Unauthenticated", message: `${name} runs in the "${spec.kind}" shard of the caller's ${spec.fromClaim} claim: not signed in (withIdentity)` });
        throw errorFromWire({ code: "WrongShard", message: `${name} runs in the "${spec.kind}" shard of the caller's ${spec.fromClaim} claim, and the identity has none`, data: { expected: spec.kind, shard: null } });
      }
      throw new Error(`${name} runs in "${spec?.kind}" shards: pass { shard: "${spec?.kind}:<key>" }`);
    }
    return s;
  };

  /**
   * Rethrows an error of the function `fn` as it reaches who called it (code, data, kind): over JSON (a client, or
   * anyone for a mutation, whose outcome a shard keeps), or with `rpc` as an action gets it, whose `data` RPC copies.
   */
  const asClientError = (e: unknown, fn: string, rpc = false): never => {
    const info = errorInfo(e);
    let wire: WireError | undefined;
    if (rpc) {
      try {
        wire = structuredClone(info);
      } catch {
        // An object of an app's class, which RPC refuses: as JSON has it.
      }
    }
    const sent = errorFromWire(dropUndefined(wire ?? sendableError(info, fn)));
    thrown.set(sent, thrown.get(e as object) ?? e);
    throw sent;
  };

  /** Arguments as the function gets them: a copy, as over the wire. The test, or a job that is retried, uses its own again. */
  const sent = (args: unknown): unknown => handOver(args ?? {});
  /**
   * As in a shard: a mutation whose answer has no wire form fails and stores nothing (`ResultNotEncodable`), and a copy is answered,
   * without its members that are `undefined`.
   */
  const answer = (value: unknown): unknown => dropUndefined(answerCopy(value).value);

  const authHost = (options as { [AUTH_HOST]?: AuthHost })[AUTH_HOST];
  /** After each commit: the jobs it scheduled and cancelled. */
  const queue = (shard: string, scheduled: Job[], cancelled: string[]) => {
    for (const id of cancelled) {
      const i = jobs.findIndex((j) => j.id === id);
      if (i >= 0) {
        jobs.splice(i, 1);
        setState(id, { kind: "canceled" });
        due.jobEnded(shard, id);
      }
    }
    for (const j of scheduled) {
      jobs.push({ ...j, shard });
      history.set(j.id, { id: j.id, _creationTime: now(), name: j.fn, args: j.args, scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0, shard });
    }
    if (options.onSchedule) for (const j of scheduled) options.onSchedule({ ...j, shard });
    jobs.sort((a, b) => a.runAt - b.runAt);
    authHost?.committed(shard);
  };

  const due = new HarnessDue(schema.manifest, {
    now,
    shards: () => engines.keys(),
    engine: engineOf,
    driver: (shard) => {
      engineOf(shard);
      return drivers.get(shard)!;
    },
    admitted: (shard) => {
      try {
        gated(shard, "job", () => undefined);
        return true;
      } catch (e) {
        if (e instanceof Deferred) return false;
        throw e;
      }
    },
    committed: (shard, r) => {
      logLate();
      globalIndexes.onChanges(shard, r.changes);
      logReplicated(shard, r.changes);
      queue(shard, r.scheduled, r.cancelled);
    },
    used: record,
  });
  /** One due turn of `shard`: a call of its own for `lastStats`, as a job. Batches run. */
  const dueTurn = (shard: string): Promise<number> =>
    tracked(async () => {
      for (let w; (w = runs.wait("a due turn")); ) await w;
      return due.turn(shard);
    }, true);
  /** The due turns at the current clock whose time came before `before`, until none is left (at most `MAX_DUE_BATCHES` batches). */
  const runDue = async (before = Infinity): Promise<number> => {
    let n = 0;
    logLate();
    for (let d = due.next(); d && d.at <= now() && d.at < before; d = due.next()) {
      if (n >= MAX_DUE_BATCHES) throw new Error(`more than ${MAX_DUE_BATCHES} due batches at one time (a due handler that always leaves new rows due?)`);
      n += await dueTurn(d.shard);
      syncReplicated();
    }
    return n;
  };

  /** After the applier: what the triggers of the replicated tables wrote, scheduled and sent. */
  const applied = (shard: string, out: { changes: readonly RowChange[]; scheduled: Job[]; cancelled: string[] }): void => {
    logChanges(shard, out.changes);
    queue(shard, out.scheduled, out.cancelled);
  };
  /** The pull layout (`harnessReplicas`): one lineage, the snapshot then coalesced catch-ups through the pull applier. */
  const pullLayout = harnessReplicas.layout === "pull";
  const pullOne = (shard: string, kind: string): number => {
    const group = replicatedGroupOf(schema.manifest, kind);
    if (!group) return 0;
    const e = engineOf(shard);
    const exec = (sql: string, ...p: Array<string | number | null>) => drivers.get(shard)!.exec(sql, ...p).rows;
    const tl: [number, string] = [1, "harness"];
    const held = readReplicaPull(exec, REPLICATED_SOURCE);
    const cut = bcast.length;
    let pull: Parameters<typeof applierArgs>[0];
    if (!held || held.tl[0] !== tl[0] || held.tl[1] !== tl[1] || held.g !== group.g) {
      engineOf(REPLICATED_SOURCE);
      const src = drivers.get(REPLICATED_SOURCE)!;
      pull = { tl, g: group.g, snapshot: { seq: cut, rows: replicatedSnapshot((sql, ...p) => src.exec(sql, ...p).rows, schema.manifest, kind) }, prev: cut, rows: [] };
    } else {
      const rows = coalesceReplicaRows(bcast.slice(held.seq).filter((r) => receivesReplicated(schema.manifest.tables[r.table]!, kind)), held.seq);
      if (!rows.length) return 0;
      pull = { tl, g: group.g, prev: held.seq, rows };
    }
    const out = e.runMutation(applier as never, applierArgs(pull));
    applied(shard, out);
    return (out.value as { applied?: number } | null)?.applied ?? 0;
  };
  const applierArgs = (pull: { tl: [number, string]; g: string; snapshot?: { seq: number; rows: ReturnType<typeof replicatedSnapshot> }; prev: number; rows: ReplicaRow[] }) => ({ source: REPLICATED_SOURCE, pull });

  /** Delivers global:main's `.replicated()` changes to the other shards (a full copy first). Rows applied. */
  const syncReplicated = (): number => {
    logLate();
    if (!replicated.size) return 0;
    let count = 0;
    if (pullLayout) {
      for (const shard of [...engines.keys()]) if (shard !== REPLICATED_SOURCE) count += pullOne(shard, shardKindOf(shard));
      return count;
    }
    for (const shard of [...engines.keys()]) {
      if (shard === REPLICATED_SOURCE) continue;
      const kind = shardKindOf(shard);
      if (!replicatedTablesOf(schema.manifest, kind).length) continue;
      const e = engineOf(shard);
      /** A full copy cut at the log's end (first sync, or the shard answered a gap). */
      const copy = () => {
        engineOf(REPLICATED_SOURCE);
        const src = drivers.get(REPLICATED_SOURCE)!;
        const rows = replicatedSnapshot((sql, ...p) => src.exec(sql, ...p).rows, schema.manifest, kind);
        const cut = bcast.length;
        const at = { scanned: cut, delivered: cut };
        const out = e.runMutation(applier as never, { source: REPLICATED_SOURCE, snapshot: { id: `test-${shard}-${cut}`, first: true, rows, end: { cut } } });
        bcastAt.set(shard, at);
        applied(shard, out);
        count += rows.length;
        return at;
      };
      const at = bcastAt.get(shard) ?? copy();
      const rows = bcast.slice(at.scanned).filter((r) => receivesReplicated(schema.manifest.tables[r.table]!, kind));
      if (rows.length) {
        const out = e.runMutation(applier as never, { source: REPLICATED_SOURCE, prev: at.delivered, rows });
        // A gap (the shard's replica state changed behind the harness) applies nothing: copy it again, as the runtime.
        if ((out.value as { resync?: boolean } | null)?.resync) {
          copy();
          continue;
        }
        at.delivered = rows[rows.length - 1]!.seq;
        applied(shard, out);
        count += rows.length;
      }
      at.scanned = bcast.length;
    }
    return count;
  };

  const actionsOf = new WeakMap<EmberTest, (name: string, args: unknown, shard: string, http?: boolean, run?: AuthRun) => Promise<unknown>>();
  /** `system`: the harness's scheduled jobs, and what the app itself calls (no identity, no `fromAuth` claim check, as in the runtime). */
  const make = (identity: Identity | null, system: false | "job" | "rpc" = false, session?: Identity | null): EmberTest => {
    const auth = identity ? { identity } : system ? SYSTEM_AUTH : undefined;

    /** A client's call of a `sensitive` function: the harness of what its session says now. Undefined: this one. */
    const checked = (ref: AnyFunctionReference): EmberTest | undefined => {
      const fn = session === undefined ? undefined : fns.get(getFunctionName(ref));
      if (!fn || fn.type === "httpAction" || !fn.sensitive) return undefined;
      if (!session || session.subject !== identity!.subject) throw errorFromWire({ code: "unauthenticated", message: "the session is no longer valid" });
      return make(session);
    };

    /** A query or an action a client calls: its answer is refused when it has no JSON, as a shard and the Worker do. */
    const toCaller = async <T>(ref: AnyFunctionReference, run: () => T | Promise<T>): Promise<T> => {
      const name = getFunctionName(ref);
      try {
        const value = await run();
        checkAnswer(name, value);
        return value;
      } catch (e) {
        return asClientError(e, name);
      }
    };
    const runQuery = (name: AnyFunctionReference | string, args: unknown, shard: string, asGiven = false) => {
      try {
        const r = outsideAction(() => engineOf(shard).runQuery(name as never, args ?? {}, auth, asGiven ? { asGiven: true } : undefined));
        record(r.usage);
        return handOver(r.value);
      } catch (e) {
        return asClientError(e, getFunctionName(name), true);
      }
    };
    const runMutation = (name: AnyFunctionReference | string, args: unknown, shard: string) => {
      let r;
      try {
        r = outsideAction(() => engineOf(shard).runMutation(name as never, sent(args), auth, { answer }));
      } catch (e) {
        return asClientError(e, getFunctionName(name));
      }
      record(r.usage);
      logChanges(shard, r.changes);
      queue(shard, r.scheduled, r.cancelled);
      // The shard's alarm: the object of a file that the mutation deleted goes at once.
      if (r.files) collect(shard);
      return r.value;
    };
    /** Before anything runs in `global:main`: the tables of its projections, as `ctx.directory.projection` is brought up to date. */
    const filled = async (shard: string) => {
      engineOf(shard);
      await globalIndexes.deliver();
    };
    /** `http`: an HTTP action called it (the runtime's `RunActionOptions.http`): it mints no token. `run`: the job's, when one runs it. */
    const runAction = async (name: string, args: unknown, shard: string, http = false, run?: AuthRun): Promise<unknown> => {
      const f = fns.get(name) as AnyRegisteredFunction | undefined;
      if (!f || f.type !== "action") throw errorFromWire({ code: "FunctionNotFound", message: `Function ${name} not found` });
      const a = withDefaults(f.args, sent(args));
      const r = validate(f.args, a);
      if (!r.ok) throw errorFromWire({ code: "ValidationError", message: `Invalid arguments for ${name}: ${r.path}: ${r.message}`, data: { path: r.path, issues: [{ path: r.path, message: r.message }] } });
      internals[CTX_CALLS]?.heard();
      try {
        const as = checkShard(name, f.shard, shard, a, auth, { anyToken: true, occupied: () => engineOf(shard).occupied() });
        // An operator: the action and all that it calls run in operator mode.
        if (as && as !== auth) return await actionsOf.get(make(as.identity))!(name, args, shard, http, run);
        return handOver(answerOf(await actionRun((own) => f.handler({ ...own(actionCtx(shard, splitFunctionName(name).path, http, f.visibility === "public" ? name : null, run)), fail: failApi(f) }, a))));
      } catch (e) {
        return asClientError(e, name, true);
      } finally {
        internals[CTX_CALLS]?.heard();
      }
    };
    const schedule = (shard: string, scope: readonly string[], runAt: number, ref: unknown, args: unknown) => {
      const name = resolve(scope, ref);
      const f = fns.get(name);
      if (!f || (f.type !== "mutation" && f.type !== "action")) throw new Error(`Cannot schedule ${name}: not a mutation or action`);
      const id = `job_test_${++seq}`;
      queue(shard, [{ id, fn: name, args: sent(args), runAt, kind: f.type }], []);
      return id;
    };
    /** A catalog read or a lookup that `t.directory.failNext` makes fail. */
    const failRead = (what: string) => {
      if (failReads <= 0) return;
      failReads--;
      throw errorFromWire({ code: "Unavailable", message: `ember: ${what} (t.directory.failNext); retry`, data: { reason: failReason } });
    };
    /** `publicFn`: the public action it is for (the runtime's `ActionRunner.ctx`): it has no `ctx.directory`. */
    const actionCtx = (shard: string, scope: readonly string[] = [], http = false, publicFn: string | null = null, run?: AuthRun): Record<string, unknown> => {
      const watched = internals[CTX_CALLS]?.watched ?? (<A extends object>(api: A): A => api);
      const handle = (s: string) => watched({
        shard: s,
        runQuery: async (ref: AnyFunctionReference, args?: unknown, o?: { /** `runQueryAsGiven`, from a component. */ asGiven?: true }) => {
          if (globalIndexes.fills(s)) await filled(s);
          for (let w; (w = runs.wait("ctx.runQuery of an action")); ) await w;
          return runQuery(resolve(scope, ref), args, s, scope.length > 0 && o?.asGiven === true);
        },
        runMutation: async (ref: AnyFunctionReference, args?: unknown) => {
          if (globalIndexes.fills(s)) await filled(s);
          for (let w; (w = runs.wait("ctx.runMutation of an action")); ) await w;
          return gated(s, "rpc", () => runMutation(resolve(scope, ref), args, s));
        },
        scheduler: watched({
          runAfter: async (ms: number, ref: unknown, args?: unknown) => schedule(s, scope, now() + Math.max(0, ms), ref, args),
          runAt: async (ts: number | Date, ref: unknown, args?: unknown) => schedule(s, scope, ts instanceof Date ? ts.getTime() : ts, ref, args),
          cancel: async (id: string) => {
            const i = jobs.findIndex((j) => j.id === id && j.shard === s);
            if (i >= 0) {
              jobs.splice(i, 1);
              setState(id, { kind: "canceled" });
              due.jobEnded(s, id);
            }
            return i >= 0;
          },
          get: async (id: string) => readerOf(s).get(id),
          list: async (o: { state?: ScheduledFunctionState["kind"]; limit?: number } = {}) => readerOf(s).list({ ...(o.state ? { state: o.state } : {}), limit: o.limit ?? 100 }),
        }),
      });
      const list = async (kind: string, o: { cursor?: string | null; limit?: number } = {}) => {
        const limit = o.limit ?? 100;
        // The runtime's bounds (actions.ts `ctx.shards.list`).
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw errorFromWire({ code: "ValidationError", message: "ctx.shards.list: limit must be an integer in 1..1000" });
        return listPage(kind, o.cursor ?? null, limit);
      };
      const listPage = async (kind: string, cursor: string | null, limit: number) => {
        if (kind !== "global") failRead("the shard catalog could not be read");
        // Code-point order, as SQLite's BINARY collation gives the runtime's catalog (catalog §6.1).
        const all =
          kind === "global"
            ? [{ shard: REPLICATED_SOURCE, kind: "global", key: "main", registeredAt: 0 }]
            : [...engines.keys()]
                .filter((s) => shardKindOf(s) === kind)
                .map((s) => ({ shard: s, kind, key: s.slice(kind.length + 1), registeredAt: touched.get(s) ?? now() }))
                .sort((a, b) => compareCodePoints(a.key, b.key))
                .filter((x) => compareCodePoints(x.key, cursor ?? "") > 0);
        const page = all.slice(0, limit);
        const last = page.at(-1);
        return { shards: page, next: all.length > limit && last ? last.key : null };
      };
      const fanOut = async (kind: string, ref: AnyFunctionReference, args: unknown, o: { concurrency?: number; limit?: number } = {}) => {
        const f = fns.get(getFunctionName(ref));
        if (!f || (f.type !== "query" && f.type !== "mutation")) throw new Error(`ctx.shards.fanOut runs a query or a mutation: ${getFunctionName(ref)}`);
        let targets = (await listPage(kind, null, Number.MAX_SAFE_INTEGER)).shards.map((x) => x.shard);
        if (o.limit !== undefined) targets = targets.slice(0, o.limit);
        const out = [];
        for (const s of targets) {
          if (globalIndexes.fills(s)) await filled(s);
          for (let w; (w = runs.wait("ctx.shards.fanOut")); ) await w;
          try {
            out.push({ shard: s, ok: true as const, value: f.type === "query" ? runQuery(ref, args, s) : gated(s, "rpc", () => runMutation(ref, args, s)) });
          } catch (e) {
            const { code, message, data } = errorInfo(e);
            out.push({ shard: s, ok: false as const, error: { code, message, ...(data !== undefined ? { data } : {}) } });
          }
        }
        return out;
      };
      // As in the runtime: a copy of its own, the same object for the whole action.
      let seen: typeof identity;
      const me = () => identity && (seen ??= ownIdentity(identity));
      return {
        ...handle(shard),
        onShard: (s: string) => handle(s),
        shards: watched({ list, fanOut }),
        runAction: async (ref: AnyFunctionReference, args?: unknown, o?: { /** `runActionAs`, from a component. */ runKey?: string }) =>
          runAction(resolve(scope, ref), args, shard, http, scope.length && o?.runKey !== undefined ? { job: JSON.stringify([...scope, o.runKey]), writes: new Map() } : run),
        ...(scope.length ? { component: { name: scope.join("/"), config: scopesOf(schema).scope(scope)?.config } } : {}),
        auth: {
          operator: identity?.operator ?? null,
          getUserIdentity: async () => me(),
          require: async () => {
            if (!identity) throw errorFromWire({ code: "Unauthenticated", message: "Not signed in" });
            return me();
          },
        },
        env: actionEnv,
        now: now(),
        storage: watched(memoryStorage({
          shard,
          driver: () => {
            engineOf(shard);
            return drivers.get(shard)!;
          },
          bucket,
          now,
          wait: (what) => runs.wait(what),
          rules: { ...fileRules, ...known, told, signer },
        })),
        blobs: watched(memoryBlobs({
          driver: () => {
            engineOf(shard);
            return drivers.get(shard)!;
          },
          now,
          wait: (what) => runs.wait(what),
        })),
        tokens: tokensOf(scope.join("/"), http ? null : shard),
        directory: directoryReader({
          manifest: schema.manifest,
          tables: scopesOf(schema).scope(scope)?.tables ?? new Map(),
          forbidden: publicFn,
          digest: (index, key) => globalIndexes.digest(index, key),
          ask: async (index, key, dk, cursor) => {
            for (let w; (w = runs.wait("ctx.directory.lookup")); ) await w;
            failRead("the index bucket did not answer");
            return globalIndexes.ask(index, key, dk, cursor);
          },
          projections: {
            ...globalIndexes.reads,
            projections: scope.length ? [] : (options.app?.projections ?? []),
            ask: async (b, q) => {
              for (let w; (w = runs.wait("ctx.directory.projection")); ) await w;
              failRead("the index bucket did not answer");
              return globalIndexes.readRows(b, q);
            },
          },
        }),
        images: unsupported("ctx.images"),
        browser: unsupported("ctx.browser"),
        authAdmin: authHost
          ? authAdminCtx(() => {
              if (scope.length) throw errorFromWire({ code: "InvalidFunction", message: "ctx.authAdmin is not available in component functions (v1, docs/design/auth-commands.md §11)" });
              return watched(authHost.admin(shard, run));
            })
          : new Proxy({}, { get: (_t, m) => (typeof m === "string" && m !== "then" ? unsupported(`ctx.authAdmin.${m}`) : undefined) }),
        vectorSearch: () => Promise.reject(new Error("ctx.vectorSearch is not emulated by @freecorps/ember-testing")),
        aiSearch: () => Promise.reject(new Error("ctx.aiSearch is not emulated by @freecorps/ember-testing")),
      };
    };

    const split = (rest: unknown[]) => ({ args: (rest[0] ?? {}) as Record<string, unknown>, opts: rest[1] as Options | undefined });

    const runJob = async (j: Job & { shard: string }) => {
      const i = jobs.indexOf(j);
      if (i >= 0) jobs.splice(i, 1);
      reach(j.runAt);
      const system = make(null, "job");
      setState(j.id, { kind: "inProgress" });
      try {
        // A job is a call of its own for `lastStats` (inside `measure`, it counts there too).
        await tracked(async () => {
          if (j.kind === "mutation") await system.mutation(namedRef<"mutation">(j.fn), j.args as Record<string, unknown>, { shard: j.shard });
          else await (system as unknown as { _action(name: string, args: unknown, shard: string, run: AuthRun): Promise<unknown> })._action(j.fn, j.args, j.shard, { job: j.id, writes: new Map() });
        }, true);
      } catch (e) {
        if (e instanceof Deferred) {
          // Not run (no attempt counted): back in the queue 30 s later, as the runtime defers due mutation jobs.
          setState(j.id, { kind: "pending" });
          jobs.push({ ...j, runAt: now() + 30_000 });
          jobs.sort((a, b) => a.runAt - b.runAt);
          return;
        }
        const error = `${(e as { code?: string }).code ?? "Error"}: ${(e as Error)?.message ?? String(e)}`;
        setState(j.id, { kind: "failed", error });
        due.jobEnded(j.shard, j.id);
        // Its component is told, as the runtime tells it (`defineComponent({ jobFailed })`).
        const notice = jobFailedNotice(composed?.jobFailed, { jobId: j.id, fn: j.fn, error }, () => j.args);
        if (notice) queue(j.shard, [{ id: makeId("job", now(), Math.random), ...notice, kind: "mutation", runAt: now() }], []);
        throw e;
      }
      setState(j.id, { kind: "success" });
      due.jobEnded(j.shard, j.id);
    };

    const runInline = async <R>(fn: (ctx: OfAnyApp<MutationCtx>) => R, opts?: Options): Promise<R> => {
      const shard = opts?.shard ?? defaultShard;
      if (globalIndexes.fills(shard)) await filled(shard);
      for (let w; (w = runs.wait("t.run")); ) await w;
      // A callback that returns a Promise (`async (ctx) => { await ctx.db.insert(...) }`, as Convex tests write it):
      // what runs before its first real await is the mutation; the rest runs after the commit, each statement on
      // its own (fine for setup and inspection, not atomic). Jobs it schedules are queued once it settles; what it writes
      // reaches the other shards, the due indexes and the global ones as the rest does.
      let pending: PromiseLike<unknown> | undefined;
      const inline = {
        [Symbol.for("ember.function")]: true,
        type: "mutation",
        visibility: "internal",
        args: { kind: "object", fields: {} },
        handler: (ctx: MutationCtx) => {
          // A run of its own: when `syncValue` refused a Promise in it, it throws here, and there is nothing pending.
          const out = syncRun("mutation", "t.run", () => fn(ctx as OfAnyApp<MutationCtx>));
          if (out && typeof (out as { then?: unknown }).then === "function") {
            pending = out as unknown as PromiseLike<unknown>;
            return undefined;
          }
          return out;
        },
      };
      let r;
      try {
        r = engineOf(shard).runMutation(inline as never, {}, auth, { lateCtx: () => pending !== undefined });
      } catch (e) {
        // It failed after the callback handed its Promise back (a flush, a limit): what is left of the callback finds its ctx
        // ended, and this error is the one that tells.
        void Promise.resolve(pending).catch(() => {});
        throw e;
      }
      record(r.usage);
      // After its first await the callback's statements still add to the engine's usage object: count only what
      // they added, once it settles.
      const before = r.usage ? { rowsRead: r.usage.rowsRead, rowsWritten: r.usage.rowsWritten, documentsRead: r.usage.documentsRead } : undefined;
      logChanges(shard, r.changes);
      if (!pending) {
        queue(shard, r.scheduled, r.cancelled);
        return r.value as never;
      }
      const log = () => {
        const late = r.lateChanges?.() ?? [];
        if (late.length) logNow(shard, late);
      };
      lateRuns.add(log);
      try {
        return (await pending) as never;
      } finally {
        lateRuns.delete(log);
        log();
        // The engine hands back its own lists: what the callback scheduled after the commit is in them too.
        queue(shard, r.scheduled, r.cancelled);
        if (r.usage && before) {
          record({
            ...r.usage,
            rowsRead: r.usage.rowsRead - before.rowsRead,
            rowsWritten: r.usage.rowsWritten - before.rowsWritten,
            documentsRead: r.usage.documentsRead - before.documentsRead,
          });
        }
      }
    };

    /** The answer of a function that the test wrote in the call, as one of the app's gets it: encoded, or refused. */
    const inlineAnswer = (what: string, value: unknown): unknown => {
      try {
        return answer(value);
      } catch (e) {
        throw new Error(`The result of the function given to ${what} cannot be encoded: ${errorInfo(e).message}`);
      }
    };
    /**
     * `convexTest`'s `t.run` and the functions given to its `t.mutation` and `t.query`: `fn` and what it awaits are one
     * mutation (held-run.ts). A query's ctx has nothing that writes.
     */
    const runHeld = (kind: HeldKind, fn: (ctx: never, args: never) => unknown, args: unknown, opts?: Options & { end?: HeldEnd }): Promise<unknown> =>
      runs.alone(`t.${kind}`, async () => {
        const shard = opts?.shard ?? defaultShard;
        if (globalIndexes.fills(shard)) await filled(shard);
        const engine = engineOf(shard);
        const db = drivers.get(shard)!.db;
        let open = true;
        /** Objects this run put in the bucket: they go with it when it rolls back. */
        const added: string[] = [];
        const files = memoryStorage({
          shard,
          driver: () => {
            if (!open) throw new Error("t.run has ended: await ctx.storage.store(...) inside its callback");
            return drivers.get(shard)!;
          },
          bucket,
          now,
          rules: { ...fileRules, ...known, told, signer },
          added: (key) => void added.push(key),
        });
        const inline = {
          [Symbol.for("ember.function")]: true,
          type: "mutation",
          visibility: "internal",
          args: { kind: "object", fields: {} },
          handler: (ctx: MutationCtx, given: unknown) => {
            const system = systemReader({ scheduler: ctx.scheduler, driver: drivers.get(shard)! });
            const { auth, now, meta, runQuery, scheduler, storage } = ctx;
            const { get, query, normalizeId, aggregate, replicaStatus, sql } = ctx.db;
            const own = {
              run: () => ({ ...ctx, db: { ...ctx.db, system }, storage: { ...storage, store: files.store, get: blobsOf(files.get, storage.getMetadata) } }),
              mutation: () => ({ ...ctx, db: { ...ctx.db, system } }),
              query: () => ({
                db: { get, query, normalizeId, aggregate, replicaStatus, sql, system },
                auth,
                now,
                meta,
                runQuery,
                scheduler: { get: scheduler.get, list: scheduler.list },
                storage: { getUrl: storage.getUrl, getMetadata: storage.getMetadata },
              }),
            }[kind]();
            return fn(own as never, given as never);
          },
        };
        db.exec("SAVEPOINT ember_run");
        try {
          const r = await engine.runMutationHeld(inline as never, sent(args), auth);
          const value = kind === "run" ? handOver(r.value) : inlineAnswer(`t.${kind}`, r.value);
          open = false;
          if (closed) throw new Error("emberTest: this harness was closed (t.close()) before t.run ended: nothing of the run was kept");
          db.exec("RELEASE ember_run");
          record(r.usage);
          if (kind === "query") return value;
          logChanges(shard, r.changes);
          queue(shard, r.scheduled, r.cancelled);
          // As after an action's `ctx.storage.delete`: the shard's GC turn takes the object of a file the run deleted.
          if (r.files) collect(shard);
          opts?.end?.commit();
          return value;
        } catch (e) {
          if (open && !closed) {
            db.exec("ROLLBACK TO ember_run");
            db.exec("RELEASE ember_run");
            for (const key of added) bucket.objects.delete(key);
            opts?.end?.rollback();
          }
          throw e;
        } finally {
          open = false;
        }
      }, true);

    /** The next rows of `source` for `shard`: one transaction, with the triggers of the tables. */
    const applyRows: HeldRunner[typeof APPLY_ROWS] = (shard, source, rows) => {
      const key = `${shard}\u0000${source}`;
      let s = seeded.get(key) ?? 0;
      const prev = s;
      let out;
      try {
        out = engineOf(shard).runMutation(applier as never, { source, prev, rows: rows.map((r) => ({ seq: ++s, ...r })) });
      } catch (e) {
        return asClientError(e, "seedReplica");
      }
      // A gap would silently apply nothing: say so instead (the shard's replica state was changed behind the harness).
      if ((out.value as { resync?: boolean } | null)?.resync) throw new Error(`seedReplica: ${shard} is behind on ${source} (its replica state changed outside seedReplica)`);
      // Only once applied: a refused seed must not leave the counter ahead of the shard (later seeds would be a gap).
      seeded.set(key, s);
      logChanges(shard, out.changes);
      queue(shard, out.scheduled, out.cancelled);
    };

    /** A function given to `convexTest`'s `t.action`: with an internal action's ctx. */
    const runGivenAction = async (fn: (ctx: never, args: never) => unknown, args: unknown, opts?: Options): Promise<unknown> => {
      for (let w; (w = runs.wait("t.action")); ) await w;
      const shard = opts?.shard ?? defaultShard;
      return inlineAnswer("t.action", answerOf(await actionRun(async (own) => fn(own(actionCtx(shard)) as never, sent(args) as never))));
    };

    const fetchRoute = async (path: string, init?: RequestInit): Promise<Response> => {
      for (let w; (w = runs.wait("t.fetch")); ) await w;
      const url = new URL(path, STORAGE_ORIGIN);
      if (identity) {
        // A route for operators is signed out, whoever calls it: as the Worker does.
        const ops = matchRoute(routesNow(), init?.method ?? "GET", url.pathname);
        if (ops && "route" in ops && ops.route.adminHost === true) return make(null).fetch(path, init);
      }
      const request = new Request(url, init);
      // The URLs `ctx.storage` hands out (downloads, proxy uploads) are the test deployment's: served here.
      const stored = await serveStorage(request, url, { bucket, byHash: signer === convexSigner, driverOf: (s) => drivers.get(s) ?? null, now, collect });
      if (stored) return stored;
      // An explicit router with no routes still answers (404); only no router at all is a setup error.
      const routes = routesNow();
      if (!options.http && !routes.length) throw new Error("fetch(): pass the app's http router (emberTest({ http }) / convexTest's `http` module), or an app whose components have routes");
      const hit = matchRoute(routes, request.method, url.pathname);
      if (!hit) return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
      if ("methodMismatch" in hit) return new Response(JSON.stringify({ ok: false, error: { code: "method_not_allowed", message: `${request.method} is not allowed on ${url.pathname}` } }), { status: 405 });
      const route = hit.route;
      const shard = typeof route.shard === "function" ? route.shard(request) : (route.shard ?? defaultShard);
      const res = await actionRun((own) => route.handler.handler(own(actionCtx(shard, route.scope, true)) as never, request));
      if (!(res instanceof Response)) throw new Error(`fetch(): ${route.method} ${url.pathname} did not return a Response`);
      return res;
    };

    const t: EmberTest & HeldRunner & { _action(name: string, args: unknown, shard: string, run: AuthRun): Promise<unknown> } = {
      query: (ref, ...rest) =>
        tracked(async () => {
          const { args, opts } = split(rest);
          const shard = shardOf(ref, args, opts?.shard, identity);
          if (globalIndexes.fills(shard)) await filled(shard);
          for (let w; (w = runs.wait("t.query")); ) await w;
          return toCaller(ref, () => runQuery(ref, args, shard));
        }),
      mutation: (ref, ...rest) =>
        tracked(async () => {
          const { args, opts } = split(rest);
          const as = checked(ref);
          // (The shard is the one that the client chose, with its token.)
          const shard = shardOf(ref, args, opts?.shard, identity);
          if (as) return (as.mutation as (...a: unknown[]) => Promise<never>)(ref, args, { shard });
          if (globalIndexes.fills(shard)) await filled(shard);
          for (let w; (w = runs.wait("t.mutation")); ) await w;
          return gated(shard, system || "client", () => runMutation(ref, args, shard));
        }),
      action: (ref, ...rest) =>
        tracked(async () => {
          const { args, opts } = split(rest);
          const as = checked(ref);
          if (as) return (as.action as (...a: unknown[]) => Promise<never>)(ref, args, opts);
          for (let w; (w = runs.wait("t.action")); ) await w;
          const shard = shardOf(ref, args, opts?.shard, identity);
          return toCaller(ref, () => runAction(getFunctionName(ref), args, shard));
        }),
      _action: (name, args, shard, run) => runAction(name, args, shard, false, run),
      withIdentity: (id, { session: said } = {}) => make(outsideIdentity({ ...id } as Identity), false, said && outsideIdentity({ ...id, ...said, claims: { ...id.claims, ...said.claims } })),
      run: (fn, opts) => tracked(() => runInline(fn, opts)),
      [RUN_HELD]: (kind, fn, args, opts) => tracked(() => runHeld(kind, fn, args, opts)),
      [RUN_ACTION]: (fn, args, opts) => tracked(() => runGivenAction(fn, args, opts)),
      [CALL_APP]: (kind, ref, args, shard) => {
        const app = make(null, "rpc");
        return (app[kind] as (ref: unknown, args: unknown, opts: Options) => Promise<unknown>)(ref, args, { shard });
      },
      [HELD_WAIT]: async (what) => {
        for (let w; (w = runs.wait(what)); ) await w;
      },
      [ALONE]: (what, fn) => runs.alone(what, fn),
      [SHARD]: (shard) => {
        engineOf(shard);
        return { driver: drivers.get(shard)!, queue: (added) => queue(shard, added, []) };
      },
      [DUE]: {
        waits: () => (due.next()?.at ?? Infinity) <= now(),
        before: async (at) => void (await runDue(at)),
      },
      [APPLY_ROWS]: (shard, source, rows) => {
        // The triggers read the `.replicated()` tables: convexTest has no `syncReplicas` for a test to call before it.
        engineOf(shard);
        syncReplicated();
        applyRows(shard, source, rows);
      },
      scheduled: () => [...jobs],
      async advance(ms) {
        if (external) throw new Error("advance(): this harness reads an outside clock (options.clock): move it, then runScheduled(id)");
        const until = own + ms;
        for (let w; (w = runs.wait("t.advance")); ) await w;
        syncReplicated();
        let n = 0;
        // Jobs, due turns and the ends of the gate's periods, in time order (at a tie a period's end first, then the
        // jobs, as a shard's alarm): the mutations a period's attempt releases run before a job due at that moment, and
        // the jobs they schedule run in this call.
        for (;;) {
          const gateAt = nextGateAt();
          const jobAt = jobs.length ? jobs[0]!.runAt : Infinity;
          const d = due.next();
          const dueAt = d?.at ?? Infinity;
          if (Math.min(gateAt, jobAt, dueAt) > until) break;
          if (d && dueAt < gateAt && dueAt < jobAt) {
            reach(dueAt);
            await dueTurn(d.shard);
            syncReplicated();
            continue;
          }
          if (gateAt <= jobAt) {
            reach(gateAt);
            gateTick();
            await Promise.resolve();
            syncReplicated();
            continue;
          }
          await runJob(jobs[0]!);
          // As finishScheduled: the next job (and the test, after) reads `.replicated()` tables as delivered so far.
          syncReplicated();
          n++;
        }
        reach(until);
        // The shards' file GC runs on their alarm: files stored and never referenced go after the grace period.
        for (const shard of drivers.keys()) collect(shard);
        return n;
      },
      async finishScheduled(maxJobs = 1000) {
        let n = 0;
        let turns = 0;
        for (let w; (w = runs.wait("t.finishScheduled")); ) await w;
        syncReplicated();
        for (;;) {
          // As `advance`: what is due before the next job runs before it, each at its own time; at a tie the job first.
          const d = due.next();
          if (d && (jobs.length ? d.at < jobs[0]!.runAt && (!external || d.at <= now()) : d.at <= now())) {
            if (turns++ >= maxJobs) throw new Error(`finishScheduled: more than ${maxJobs} due turns before the next job (a due handler that always leaves rows due, or reschedules them often?)`);
            reach(d.at);
            await dueTurn(d.shard);
            syncReplicated();
            continue;
          }
          if (!jobs.length) {
            // As `advance`: the clock may have passed the grace period of a file on its way to a job.
            for (const shard of drivers.keys()) collect(shard);
            return n;
          }
          if (n >= maxJobs) throw new Error(`finishScheduled: more than ${maxJobs} jobs (a job that always reschedules itself?)`);
          await runJob(jobs[0]!);
          syncReplicated();
          n++;
          turns = 0;
        }
      },
      syncReplicas: async () => {
        for (let w; (w = runs.wait("t.syncReplicas")); ) await w;
        return syncReplicated();
      },
      due: { run: () => runDue(), rows: (shard) => (logLate(), due.rows(shard)) },
      async runScheduled(id) {
        for (let w; (w = runs.wait("t.runScheduled")); ) await w;
        // An outside clock (convexTest) moves time without `advance`: a period it carried past releases here.
        gateTick();
        const j = jobs.find((x) => x.id === id);
        if (!j) return false;
        await runJob(j);
        return true;
      },
      fetch: (path, init) => tracked(() => fetchRoute(path, init)),
      now,
      engine: (shard = defaultShard) => engineOf(shard),
      async seedReplica(table, rows, opts) {
        const shard = opts?.shard ?? defaultShard;
        const t = schema.manifest.tables[table];
        if (!t?.replica) throw new Error(`seedReplica: ${table} is not a replica table (pass emberTest({ replicas }))`);
        const source = t.replica.source;
        for (let w; (w = runs.wait("t.seedReplica")); ) await w;
        applyRows(
          shard,
          source,
          rows.map((r) => {
            const { id, delete: del, ...doc } = r as Record<string, unknown> & { id: string | number; delete?: boolean };
            return del === true ? { table, id, op: "delete" } : { table, id, op: "upsert", doc };
          }),
        );
      },
      async measure(fn) {
        if (closed) throw new Error("emberTest: this harness is closed (t.close())");
        const c = collector(false, usageScope.getStore());
        const value = await usageScope.run(c, async () => fn());
        return { value, stats: statsOf(c) };
      },
      lastStats: () => (last ? { ...last } : null),
      tokens: {
        verify: (token, o) => tokensOf("", null).verify(token, o),
        rotate: (o = {}) => {
          const gen = tokenSecrets[0]![0] + 1;
          tokenSecrets = [[gen, `ember-testing-token-secret-generation-${gen}`], ...(o.emergency ? [] : tokenSecrets)];
        },
      },
      directory: {
        hold: () => void (globalIndexes.held = true),
        deliver: () => globalIndexes.deliver(),
        failNext(n: number, reason: "directory" | "subrequests" = "directory") {
          if (!Number.isInteger(n) || n < 0) throw new Error("t.directory.failNext: n must be a non-negative integer");
          if (reason !== "directory" && reason !== "subrequests") throw new Error('t.directory.failNext: reason must be "directory" or "subrequests"');
          failReads = n;
          failReason = reason;
        },
        failRegistration(n: number) {
          if (!Number.isInteger(n) || n < 0) throw new Error("t.directory.failRegistration: n must be a non-negative integer");
          failRegs = n;
        },
      },
      close,
      [Symbol.dispose]: close,
      async [Symbol.asyncDispose]() {
        // A held mutation is in flight until a period's end releases it, which no call will reach any more: rejected
        // first, so the wait below ends.
        rejectHeld();
        while (inFlight.size) await Promise.allSettled([...inFlight]);
        close();
      },
    };
    actionsOf.set(t, runAction);
    return t;
  };

  return make(null);
}

/**
 * Awaits `p`, expects it to reject with the application error `code` of `fn`, and returns it typed:
 * `const e = await expectError(t.mutation(api.x.y, args), api.x.y, "TooLong"); e.data.max`.
 */
export async function expectError<F extends AnyFunctionReference, const C extends FunctionErrors<F>["code"]>(
  p: Promise<unknown>,
  _fn: F,
  code: C,
): Promise<AppErrorOf<Extract<FunctionErrors<F>, { code: C }>>> {
  let value: unknown;
  try {
    value = await p;
  } catch (e) {
    if (isAppError(e) && e.code === code) return e as never;
    const got = isAppError(e) ? `application error ${e.code}` : `${(e as { code?: string })?.code ?? "error"}: ${(e as Error)?.message ?? String(e)}`;
    throw new Error(`expected application error ${code}, got ${got}`);
  }
  throw new Error(`expected application error ${code}, but the call returned ${JSON.stringify(value)}`);
}

function namedRef<T extends "query" | "mutation" | "action">(name: string): FunctionReference<T, Visibility, Record<string, unknown>, unknown> {
  return { [Symbol.for("ember.functionName")]: name } as unknown as FunctionReference<T, Visibility, Record<string, unknown>, unknown>;
}

function unsupported(what: string) {
  return new Proxy({}, { get: () => () => Promise.reject(new Error(`${what} is not emulated by @freecorps/ember-testing (use the workerd tests for it)`)) });
}
